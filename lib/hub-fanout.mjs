// Hub change fan-out: when a hub rule changes, bring every affected repository up to date.
//
// Enterprise Integration Patterns in use:
// - Canonical event (`HubChangeEvent`): every hub write, and every hub change found by the
//   lifecycle check, becomes the same event.
// - Recipient List (`listFanoutSubscribers`): the repositories that subscribe to the changed hub,
//   from this machine's registry, the hub's own subscriber list, and any named explicitly.
// - Message Filter (`precheckRepo`): one batched GitHub read tells which repositories hold files
//   that would change. A repository whose files would not change is left alone, whatever the
//   hub's commit is.
// - Pipes and Filters (`planRepoUpdate`): stream the repository, pull the hub rules into a
//   throwaway copy, and keep the files that differ.
// - Chain of Responsibility (`deliverRepoUpdate`): commit to the default branch; if the branch
//   refuses, open a pull request and merge it; if that must wait for checks, turn on auto-merge;
//   otherwise leave the pull request for a person.
// - Idempotent Receiver: one rolling branch per repository, and a repository that is already
//   current produces no request beyond the batched read.
//
// Nothing here reads or writes a local checkout, except the optional safe fast-forward at the end.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_VERSION,
  hubLockPath,
  normalizeConfig,
  readHubLockAt,
  resolveGlobalHome,
} from './config.mjs';
import { pullHubRules, resolveHub, resolveHubGraph } from './hub.mjs';
import {
  acquireRefreshLease,
  collectTerminalNotices,
  defaultTerminalId,
  publishHubNotices,
  readPendingCheckState,
  writePendingCheckState,
} from './hub-notices.mjs';
import {
  deliveryForRepo,
  resolveHubFanoutRunMode,
  resolveHubSyncSettings,
} from './hub-sync-settings.mjs';
import { loadMachineRegistry } from './registry.mjs';
import { extractTarEntries } from './transports/archive.mjs';
import { GitHubClient, GitHubRateLimitError, parseGitHubRepo } from './transports/github-repo.mjs';
import { parseHubLocator } from './transports/index.mjs';

/** @typedef {import('./hub-sync-settings.mjs').HubSyncDelivery} HubSyncDelivery */
/** @typedef {import('./hub-sync-settings.mjs').HubSyncSettings} HubSyncSettings */
/** @typedef {import('./transports/github-repo.mjs').GitHubRepoState} GitHubRepoState */

/**
 * @typedef {Object} HubChangeEvent
 * @property {string} hubName
 * @property {string | null} remote
 * @property {string | null} revision  the hub commit the change produced, when known
 * @property {string[]} changedPaths  hub paths that changed, for example "rules/stacks/go.md"
 * @property {string} origin  what raised the event: "hub_store", "cli", "lifecycle", "workflow"
 * @property {string[]} [subscribers]  the hub manifest's own subscriber list ("owner/name")
 * @property {string} at
 */

/**
 * @typedef {Object} FanoutSubscriber
 * @property {string} repo  "owner/name"
 * @property {string[]} workspaces  local checkouts of that repository on this machine
 * @property {('registry' | 'manifest' | 'explicit')[]} sources
 */

/**
 * @typedef {'committed' | 'pr-merged' | 'pr-auto-merge' | 'pr-open' | 'notified' | 'would-update'
 *   | 'unchanged' | 'skipped' | 'failed'} FanoutRepoStatus
 */

/**
 * @typedef {Object} LocalPullResult
 * @property {string} root
 * @property {boolean} pulled
 * @property {string} reason
 */

/**
 * @typedef {Object} FanoutRepoResult
 * @property {string} repo
 * @property {FanoutRepoStatus} status
 * @property {string} reason  why the repository was skipped, failed, or left waiting; empty otherwise
 * @property {HubSyncDelivery | null} delivery
 * @property {string[]} ruleFiles  hub rule files that change in the repository
 * @property {string[]} files  every repository path the update writes or deletes
 * @property {string | null} commit
 * @property {{ number: number, url: string } | null} pullRequest
 * @property {string | null} url
 * @property {LocalPullResult[]} localPulls
 */

/**
 * @typedef {Object} FanoutRunResult
 * @property {boolean} ok  true when no repository failed and the run was not cut short
 * @property {string} runId
 * @property {string} origin
 * @property {boolean} dryRun
 * @property {string} startedAt
 * @property {string} finishedAt
 * @property {HubChangeEvent[]} events
 * @property {FanoutRepoResult[]} results
 * @property {Partial<Record<FanoutRepoStatus, number>>} counts
 * @property {number} requests  GitHub requests this run sent
 * @property {string} [error]
 */

/**
 * @typedef {Object} FanoutOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {boolean} [dryRun]  report what would change and write nothing
 * @property {HubSyncDelivery | null} [delivery]  force one delivery mode for this run
 * @property {string[]} [repos]  extra "owner/name" repositories to include
 * @property {boolean} [onlyRepos]  deliver to `repos` only, ignoring the registry and the manifest
 * @property {string} [origin]
 * @property {GitHubClient} [client]
 * @property {string} [runId]
 * @property {Partial<HubSyncSettings>} [settings]  values that replace the configured ones for this run
 */

/**
 * @typedef {Object} HubFanoutTrigger
 * @property {boolean} started
 * @property {import('./hub-sync-settings.mjs').HubFanoutRunMode} mode
 * @property {string} reason  why nothing started; empty when it did
 * @property {string} [runId]
 * @property {number} [subscribers]
 * @property {string} [log]
 * @property {FanoutRunResult} [result]  present for an inline run
 */

/**
 * @typedef {Object} LifecycleUpdate
 * @property {string} point  the lifecycle event that asked
 * @property {string[]} lines  one line per update this terminal has not shown yet
 * @property {{ started: boolean, reason: string }} refresh  whether a remote check was started
 */

/**
 * @typedef {Object} PendingRefreshResult
 * @property {boolean} ok
 * @property {string} reason
 * @property {number} hubsChecked
 * @property {string[]} hubsChanged
 * @property {FanoutRunResult | null} run
 */

const RULEBOOK_ENTRY = fileURLToPath(new URL('../scripts/rulebook.mjs', import.meta.url));
const CONFIG_REL = '.rules/config.json';
const LOCK_REL = '.rules/hub-lock.json';
const MACHINE_LOCAL_RELS = ['.rules/local.json', '.rules/.last-notice.json', '.rules/.backups/'];
const MAX_STAGED_FILE_CHARS = 1024 * 1024;
const MAX_REFRESH_ATTEMPTS = 3;
const RUN_LOG_KEEP = 100;

function fanoutDir(env) {
  return path.join(resolveGlobalHome(env), 'fanout');
}

function compareVersions(a, b) {
  const parse = (v) => String(v ?? '').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i += 1) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  }
  return 0;
}

function git(root, args, env) {
  const res = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: res.status === 0, out: String(res.stdout ?? '').trim(), err: String(res.stderr ?? '').trim() };
}

const ORIGIN_CACHE = new Map();

function githubRepoOfCheckout(root, env) {
  if (ORIGIN_CACHE.has(root)) return ORIGIN_CACHE.get(root);
  const res = git(root, ['config', '--get', 'remote.origin.url'], env);
  const parsed = res.ok ? parseGitHubRepo(res.out) : null;
  ORIGIN_CACHE.set(root, parsed);
  return parsed;
}

/**
 * Read a hub manifest's subscriber list from whatever `resolveHub` returned.
 *
 * @param {{ manifest?: { subscribers?: unknown } | null, snapshot?: { files?: Record<string, string> } | null }} resolved
 * @returns {string[]}
 */
export function manifestSubscribersOf(resolved) {
  /** @type {unknown} */
  let raw = null;
  const manifestText = resolved?.snapshot?.files?.['rulebook-hub.json'];
  if (manifestText) {
    try {
      raw = JSON.parse(manifestText).subscribers;
    } catch {
      raw = null;
    }
  }
  if (!Array.isArray(raw)) raw = resolved?.manifest?.subscribers;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((entry) => parseGitHubRepo(String(entry))?.repo).filter(Boolean))];
}

/**
 * Turn the result of a hub write into the canonical change event.
 * Returns null for a dry run, a failed write, or a write that did not reach the remote.
 *
 * @param {{ ok?: boolean, dryRun?: boolean, streamedWrite?: boolean, hubName?: string, targetPath?: string, commit?: { commit?: string | null } | null }} writeResult
 * @param {{ remote?: string | null, origin: string, subscribers?: string[] }} context
 * @returns {HubChangeEvent | null}
 */
export function hubChangeEventFromWrite(writeResult, { remote = null, origin, subscribers = [] }) {
  if (!writeResult || writeResult.ok !== true || writeResult.dryRun || !writeResult.streamedWrite || !writeResult.hubName) {
    return null;
  }
  return {
    hubName: writeResult.hubName,
    remote,
    revision: writeResult.commit?.commit ?? null,
    changedPaths: writeResult.targetPath ? [writeResult.targetPath] : [],
    origin,
    subscribers,
    at: new Date().toISOString(),
  };
}

/**
 * Validate change events that crossed a process boundary (a queue file, an MCP argument).
 * Anything that is not a well-formed event is dropped.
 *
 * @param {unknown} raw
 * @returns {HubChangeEvent[]}
 */
export function parseHubChangeEvents(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {HubChangeEvent[]} */
  const events = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = /** @type {Record<string, unknown>} */ (item);
    if (typeof candidate.hubName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(candidate.hubName)) continue;
    const strings = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []);
    events.push({
      hubName: candidate.hubName,
      remote: typeof candidate.remote === 'string' ? candidate.remote : null,
      revision: typeof candidate.revision === 'string' && /^[0-9a-f]{7,64}$/i.test(candidate.revision) ? candidate.revision : null,
      changedPaths: strings(candidate.changedPaths),
      origin: typeof candidate.origin === 'string' ? candidate.origin.slice(0, 40) : 'unknown',
      subscribers: strings(candidate.subscribers).map((entry) => parseGitHubRepo(entry)?.repo).filter(Boolean),
      at: typeof candidate.at === 'string' ? candidate.at : new Date().toISOString(),
    });
  }
  return events;
}

/**
 * Recipient List: every repository that should hear about a change to these hubs.
 *
 * @param {{ hubNames: string[], manifestRepos?: string[], extraRepos?: string[], onlyRepos?: boolean, env?: NodeJS.ProcessEnv }} params
 * @returns {FanoutSubscriber[]}
 */
export function listFanoutSubscribers({ hubNames, manifestRepos = [], extraRepos = [], onlyRepos = false, env = process.env }) {
  /** @type {Map<string, FanoutSubscriber>} */
  const byRepo = new Map();
  const add = (repo, source, workspace = null) => {
    const key = repo.toLowerCase();
    const entry = byRepo.get(key) ?? { repo, workspaces: [], sources: [] };
    if (!entry.sources.includes(source)) entry.sources.push(source);
    if (workspace && !entry.workspaces.includes(workspace)) entry.workspaces.push(workspace);
    byRepo.set(key, entry);
  };

  const wanted = new Set(hubNames);
  const registry = loadMachineRegistry(env, { pruneMissing: false });
  for (const [root, workspace] of Object.entries(registry.workspaces || {})) {
    if (!fs.existsSync(root)) continue;
    const repo = githubRepoOfCheckout(root, env);
    if (!repo) continue;
    const lockHubs = Object.keys(readHubLockAt(hubLockPath(root))?.hubs || {});
    const subscribed = [...(workspace.subscribedHubs || []), ...lockHubs];
    const affected = wanted.size === 0 ? subscribed.length > 0 : subscribed.some((name) => wanted.has(name));
    if (onlyRepos) {
      // Still attach local checkouts to explicitly named repositories, so their terminals hear about it.
      if (extraRepos.some((extra) => parseGitHubRepo(extra)?.repo.toLowerCase() === repo.repo.toLowerCase())) {
        add(repo.repo, 'explicit', root);
      }
      continue;
    }
    if (affected) add(repo.repo, 'registry', root);
  }

  if (!onlyRepos) {
    for (const raw of manifestRepos) {
      const repo = parseGitHubRepo(raw);
      if (repo) add(repo.repo, 'manifest');
    }
  }
  for (const raw of extraRepos) {
    const repo = parseGitHubRepo(raw);
    if (repo) add(repo.repo, 'explicit');
  }
  return [...byRepo.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}

/**
 * Message Filter: decide from the batched read alone whether a repository needs an update.
 *
 * @param {GitHubRepoState} state
 * @param {{ hubNames: string[], settings: HubSyncSettings, delivery: HubSyncDelivery | null, env: NodeJS.ProcessEnv }} context
 * @returns {{ proceed: false, status: FanoutRepoStatus, reason: string, delivery: HubSyncDelivery | null }
 *   | { proceed: true, delivery: HubSyncDelivery, ruleFiles: string[] }}
 */
function precheckRepo(state, { hubNames, settings, delivery: override, env }) {
  if (state.archived) return { proceed: false, status: 'skipped', reason: 'the repository is archived', delivery: null };
  const configText = state.files[CONFIG_REL];
  if (!configText) {
    return { proceed: false, status: 'skipped', reason: `no ${CONFIG_REL} on ${state.defaultBranch}`, delivery: null };
  }
  let rawConfig;
  try {
    rawConfig = JSON.parse(configText);
  } catch {
    return { proceed: false, status: 'failed', reason: `${CONFIG_REL} is not valid JSON`, delivery: null };
  }
  const delivery = deliveryForRepo(rawConfig, settings, override);
  if (delivery === 'off') {
    return { proceed: false, status: 'skipped', reason: 'hub sync is switched off for this repository', delivery };
  }
  if (rawConfig.pluginVersion && compareVersions(rawConfig.pluginVersion, PLUGIN_VERSION) > 0) {
    return {
      proceed: false,
      status: 'skipped',
      reason: `the repository was last synced by Rulebook ${rawConfig.pluginVersion}, newer than this ${PLUGIN_VERSION}; update Rulebook here first`,
      delivery,
    };
  }

  const config = normalizeConfig(rawConfig);
  const subscriptions = (config.hubs || []).filter((sub) => sub && sub.enabled !== false);
  if (subscriptions.length === 0) {
    return { proceed: false, status: 'skipped', reason: 'the repository subscribes to no hub', delivery };
  }
  const graph = resolveHubGraph({ subscriptions, repoRoot: null, allowGlobalLockedExcludes: true, fetch: false, env });
  if (!graph.ok) {
    return { proceed: false, status: 'failed', reason: graph.errors.join('; ') || 'the hub graph did not resolve', delivery };
  }
  if (hubNames.length > 0 && !graph.resolvedOrder.some((name) => hubNames.includes(name))) {
    return { proceed: false, status: 'skipped', reason: 'the repository does not subscribe to the changed hub', delivery };
  }

  let lockFiles = {};
  try {
    lockFiles = JSON.parse(state.files[LOCK_REL] ?? '{}')?.files ?? {};
  } catch {
    lockFiles = {};
  }
  const ruleFiles = [];
  for (const [matRel, item] of graph.desiredFiles.entries()) {
    if (lockFiles[matRel]?.sha256 !== item.sha) ruleFiles.push(matRel);
  }
  for (const matRel of Object.keys(lockFiles)) {
    if (!graph.desiredFiles.has(matRel)) ruleFiles.push(matRel);
  }
  if (ruleFiles.length === 0) {
    return { proceed: false, status: 'unchanged', reason: '', delivery };
  }
  if (!state.canPush && delivery !== 'notify') {
    return { proceed: false, status: 'skipped', reason: 'this GitHub token cannot write to the repository', delivery };
  }
  return { proceed: true, delivery, ruleFiles: ruleFiles.sort() };
}

function walkFiles(dir, base = dir, out = new Map()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' && dir === base) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, base, out);
    else if (entry.isFile()) out.set(path.relative(base, abs).split(path.sep).join('/'), abs);
  }
  return out;
}

/**
 * Of the files the sync created, return those the repository's own .gitignore files exclude.
 * A local sync leaves such files uncommitted, so the update must leave them out too.
 * Uses a bare `git init` in the throwaway copy: no remote, no commit, no user configuration.
 *
 * @param {string} staging
 * @param {string[]} newFiles  repository-relative paths
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ ok: true, ignored: Set<string> } | { ok: false, reason: string }}
 */
function ignoredNewFiles(staging, newFiles, env) {
  if (newFiles.length === 0) return { ok: true, ignored: new Set() };
  const gitEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0' };
  const init = spawnSync('git', ['init', '--quiet', '--template=', staging], { encoding: 'utf8', env: gitEnv });
  if (init.status !== 0) return { ok: false, reason: 'git is needed to read the repository ignore rules, and "git init" failed' };
  const check = spawnSync('git', ['-C', staging, 'check-ignore', '--stdin', '-z'], {
    encoding: 'utf8',
    env: gitEnv,
    input: `${newFiles.join('\0')}\0`,
  });
  // Exit status 1 means "none of these is ignored".
  if (check.status !== 0 && check.status !== 1) {
    return { ok: false, reason: `git could not read the repository ignore rules: ${String(check.stderr ?? '').trim()}` };
  }
  return { ok: true, ignored: new Set(String(check.stdout ?? '').split('\0').filter(Boolean)) };
}

/**
 * Name one update: the commit it builds on plus the hub file versions it brings. Two plans with
 * the same fingerprint make the same change, even though the lock they write carries a new
 * timestamp. It goes into the commit message, so a later run can recognise its own work.
 *
 * @param {string} baseSha
 * @param {string | undefined} lockText  the hub lock the update writes
 * @param {string[]} ruleFiles
 * @returns {string}
 */
function updateFingerprint(baseSha, lockText, ruleFiles) {
  /** @type {[string, string][]} */
  let versions = ruleFiles.map((rel) => [rel, '']);
  try {
    const lockFiles = JSON.parse(lockText ?? '{}')?.files ?? {};
    versions = Object.keys(lockFiles).sort().map((rel) => [rel, String(lockFiles[rel]?.sha256 ?? '')]);
  } catch {
    // Fall back to the list of changed files.
  }
  return crypto.createHash('sha256').update(JSON.stringify([baseSha, versions])).digest('hex').slice(0, 20);
}

const FINGERPRINT_TRAILER = 'Rulebook-Sync';

/**
 * Pipes and Filters: stream the repository, pull the hub rules into a throwaway copy, and return
 * the files that differ. The copy lives in the system temp directory and is removed before return.
 *
 * @param {GitHubClient} client
 * @param {GitHubRepoState} state
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<{ ok: true, upserts: Record<string, string>, deletes: string[], ruleFiles: string[], fingerprint: string }
 *   | { ok: false, unchanged: boolean, reason: string }>}
 */
async function planRepoUpdate(client, state, env) {
  const tarball = await client.downloadTarball(state.owner, state.name, state.headSha);
  const { files } = extractTarEntries(tarball, { stripFirstComponent: true, filterHubFiles: false });
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-fanout-'));
  try {
    /** @type {Map<string, string>} */
    const before = new Map();
    for (const [rel, content] of files.entries()) {
      if (content.length > MAX_STAGED_FILE_CHARS && !rel.startsWith('.rules/')) continue;
      const abs = path.join(staging, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      before.set(rel, content);
    }

    const pull = pullHubRules({ repoRoot: staging, scope: 'project', fetch: false, env });
    if (!pull.ok) {
      const reason = [...(pull.errors || []), pull.error].filter(Boolean).join('; ') || 'the hub pull failed';
      return { ok: false, unchanged: false, reason };
    }
    const ruleFiles = [...(pull.added || []), ...(pull.updated || []), ...(pull.pruned || [])].sort();
    if (ruleFiles.length === 0) return { ok: false, unchanged: true, reason: '' };

    /** @type {Record<string, string>} */
    const upserts = {};
    /** @type {Record<string, string>} */
    const created = {};
    const after = walkFiles(staging);
    for (const [rel, abs] of after.entries()) {
      if (MACHINE_LOCAL_RELS.some((local) => rel === local || rel.startsWith(local))) continue;
      // A file left out of the copy for its size is not the sync's to rewrite.
      if (files.has(rel) && !before.has(rel)) continue;
      const content = fs.readFileSync(abs, 'utf8');
      if (!before.has(rel)) created[rel] = content;
      else if (before.get(rel) !== content) upserts[rel] = content;
    }
    const ignore = ignoredNewFiles(staging, Object.keys(created), env);
    if (!ignore.ok) return { ok: false, unchanged: false, reason: ignore.reason };
    for (const [rel, content] of Object.entries(created)) {
      if (!ignore.ignored.has(rel)) upserts[rel] = content;
    }
    const deletes = [...before.keys()].filter((rel) => !after.has(rel));
    return { ok: true, upserts, deletes, ruleFiles, fingerprint: updateFingerprint(state.headSha, upserts[LOCK_REL], ruleFiles) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function describeChange(events, ruleFiles) {
  const hubs = [...new Set(events.map((event) => event.hubName))];
  const hubList = hubs.length > 0 ? hubs.join(', ') : 'hub';
  const sources = events
    .map((event) => `${event.hubName}${event.revision ? `@${event.revision.slice(0, 7)}` : ''}${event.remote ? ` (${event.remote})` : ''}`)
    .join('\n- ');
  const title = `chore(rules): sync ${hubList} rule updates`;
  const body = [
    `Rulebook brought this repository up to date with ${hubList}.`,
    '',
    `Hub rule files that changed (${ruleFiles.length}):`,
    ...ruleFiles.map((rel) => `- .rules/${rel}`),
    '',
    'The generated rule files and the hub lock are updated to match.',
    ...(sources ? ['', 'Source:', `- ${sources}`] : []),
  ].join('\n');
  return { title, body, hubList };
}

/**
 * Chain of Responsibility: the fastest delivery the repository allows.
 *
 * @param {GitHubClient} client
 * @param {GitHubRepoState} state
 * @param {{ upserts: Record<string, string>, deletes: string[], fingerprint: string }} plan
 * @param {{ delivery: HubSyncDelivery, settings: HubSyncSettings, title: string, body: string }} context
 * @returns {Promise<{ status: FanoutRepoStatus | 'retry', reason: string, commit: string | null,
 *   pullRequest: { number: number, url: string } | null, url: string | null }>}
 */
async function deliverRepoUpdate(client, state, plan, { delivery, settings, title, body }) {
  const { owner, name } = state;
  const trailer = `${FINGERPRINT_TRAILER}: ${plan.fingerprint}`;
  const message = `${title}\n\n${body}\n\n${trailer}`;
  const modes = await client.getTreeModes(owner, name, state.headTreeSha);
  const treeSha = await client.createTree(owner, name, {
    baseTreeSha: state.headTreeSha,
    upserts: plan.upserts,
    deletes: plan.deletes,
    modes,
  });
  if (treeSha === state.headTreeSha) {
    return { status: 'unchanged', reason: '', commit: null, pullRequest: null, url: null };
  }
  const commitUrl = (sha) => `https://github.com/${state.repo}/commit/${sha}`;

  // 1. Straight to the default branch, when the repository allows it.
  let commitSha = '';
  let refusal = '';
  if (delivery === 'auto') {
    commitSha = await client.createCommit(owner, name, { message, treeSha, parentSha: state.headSha });
    const direct = await client.updateBranch(owner, name, state.defaultBranch, commitSha);
    if (direct.ok) {
      return { status: 'committed', reason: '', commit: commitSha, pullRequest: null, url: commitUrl(commitSha) };
    }
    if (/fast[- ]forward/i.test(direct.message)) {
      return { status: 'retry', reason: direct.message, commit: null, pullRequest: null, url: null };
    }
    refusal = direct.message;
  }

  // 2. One rolling pull request per repository. A branch that already holds exactly this
  //    change is left alone, so a second run does not restart the pull request's checks.
  const branch = settings.branch;
  const existing = await client.getBranchSha(owner, name, branch);
  const existingCommit = existing ? await client.getCommit(owner, name, existing) : null;
  const alreadyThere =
    existingCommit !== null && existingCommit.parentShas[0] === state.headSha && existingCommit.message.includes(trailer);
  if (alreadyThere) {
    commitSha = existingCommit.sha;
  } else {
    if (!commitSha) commitSha = await client.createCommit(owner, name, { message, treeSha, parentSha: state.headSha });
    const moved = existing
      ? await client.updateBranch(owner, name, branch, commitSha, { force: true })
      : await client.createBranch(owner, name, branch, commitSha);
    if (!moved.ok) {
      return {
        status: 'failed',
        reason: `could not write branch "${branch}": ${moved.message}${refusal ? ` (the default branch refused a direct commit: ${refusal})` : ''}`,
        commit: null,
        pullRequest: null,
        url: null,
      };
    }
  }
  let pull = await client.findOpenPullRequest(owner, name, branch, state.defaultBranch);
  if (!pull) pull = await client.createPullRequest(owner, name, { title, head: branch, base: state.defaultBranch, body });
  else if (!alreadyThere) await client.updatePullRequest(owner, name, pull.number, { title, body });
  const pullRequest = { number: pull.number, url: pull.url };

  if (delivery === 'pr') {
    return { status: 'pr-open', reason: 'delivery mode is "pr"', commit: commitSha, pullRequest, url: pull.url };
  }

  // 3. Merge now; 4. or let GitHub merge once the required checks pass.
  const method = state.mergeMethods[0] ?? 'squash';
  let merged = await client.mergePullRequest(owner, name, pull.number, { method, sha: commitSha, title });
  if (!merged.ok && /not mergeable|try again|base branch was modified/i.test(merged.message)) {
    // GitHub works out mergeability a moment after the pull request opens.
    await client.sleep(client.mutationDelayMs > 0 ? 2000 : 0);
    merged = await client.mergePullRequest(owner, name, pull.number, { method, sha: commitSha, title });
  }
  if (merged.ok) {
    await client.deleteBranch(owner, name, branch).catch(() => undefined);
    return { status: 'pr-merged', reason: '', commit: commitSha, pullRequest, url: pull.url };
  }
  if (state.autoMergeAllowed) {
    const auto = await client.enableAutoMerge(pull.nodeId, method);
    if (auto.ok) {
      return { status: 'pr-auto-merge', reason: merged.message, commit: commitSha, pullRequest, url: pull.url };
    }
  }
  return { status: 'pr-open', reason: merged.message, commit: commitSha, pullRequest, url: pull.url };
}

/**
 * Fast-forward a local checkout, only when that cannot disturb work in progress:
 * the checkout is on the default branch and has no uncommitted change.
 *
 * @param {string} root
 * @param {string} defaultBranch
 * @param {NodeJS.ProcessEnv} env
 * @returns {LocalPullResult}
 */
export function safeLocalPull(root, defaultBranch, env = process.env) {
  if (!git(root, ['rev-parse', '--git-dir'], env).ok) return { root, pulled: false, reason: 'not a git checkout' };
  // symbolic-ref also names the branch of a checkout that has no commit yet.
  const branch = git(root, ['symbolic-ref', '--short', '-q', 'HEAD'], env);
  if (!branch.ok) return { root, pulled: false, reason: 'no branch is checked out' };
  if (branch.out !== defaultBranch) return { root, pulled: false, reason: `on branch ${branch.out}` };
  const status = git(root, ['status', '--porcelain'], env);
  if (!status.ok || status.out !== '') return { root, pulled: false, reason: 'uncommitted changes' };
  const fetched = git(root, ['fetch', '--quiet', 'origin', defaultBranch], env);
  if (!fetched.ok) return { root, pulled: false, reason: 'git fetch failed' };
  const merged = git(root, ['merge', '--ff-only', '--quiet', 'FETCH_HEAD'], env);
  return merged.ok ? { root, pulled: true, reason: '' } : { root, pulled: false, reason: 'the branch cannot fast-forward' };
}

function noticeFor(result, { hubList, defaultBranch, pulledHere, waitReason }) {
  const count = result.ruleFiles.length;
  const what = `${count} rule file${count === 1 ? '' : 's'}`;
  const short = result.commit ? result.commit.slice(0, 7) : '';
  if (result.status === 'committed' || result.status === 'pr-merged') {
    const where = result.status === 'pr-merged' ? `merged PR #${result.pullRequest.number} into ${defaultBranch}` : `committed to ${defaultBranch} ${short}`;
    return {
      kind: pulledHere ? 'local-pulled' : result.status,
      text: pulledHere
        ? `rulebook: ${what} updated from ${hubList} · ${where} · pulled here`
        : `rulebook: ${what} updated from ${hubList} · ${where} · run git pull here${waitReason ? ` (not pulled: ${waitReason})` : ''}`,
    };
  }
  if (result.status === 'pr-auto-merge') {
    return { kind: 'pr-auto-merge', text: `rulebook: ${what} from ${hubList} waiting · PR #${result.pullRequest.number} merges itself when checks pass` };
  }
  if (result.status === 'pr-open') {
    return { kind: 'pr-open', text: `rulebook: ${what} from ${hubList} waiting · PR #${result.pullRequest.number} needs a person: ${result.pullRequest.url}` };
  }
  return { kind: 'update-available', text: `rulebook: ${what} from ${hubList} available · run rulebook hub sync` };
}

function appendRunLog(run, env) {
  try {
    const file = path.join(fanoutDir(env), 'runs.ndjson');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const prior = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    const kept = [...prior, JSON.stringify(run)].slice(-RUN_LOG_KEEP);
    fs.writeFileSync(file, `${kept.join('\n')}\n`, 'utf8');
  } catch {
    // The run already happened; its record is advisory.
  }
}

/**
 * @param {{ limit?: number, env?: NodeJS.ProcessEnv }} [params]
 * @returns {FanoutRunResult[]}  most recent first
 */
export function readFanoutRuns({ limit = 5, env = process.env } = {}) {
  try {
    const lines = fs.readFileSync(path.join(fanoutDir(env), 'runs.ndjson'), 'utf8').split('\n').filter(Boolean);
    return lines.slice(-limit).reverse().map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function hubStateKey(remote, env) {
  const locator = remote ? parseHubLocator(remote, { env }) : null;
  return locator ? locator.canonical.toLowerCase() : null;
}

/**
 * Bring every repository affected by these hub changes up to date.
 *
 * @param {HubChangeEvent[]} events
 * @param {FanoutOptions} [options]
 * @returns {Promise<FanoutRunResult>}
 */
export async function fanOutHubChange(events, options = {}) {
  const {
    env = process.env,
    dryRun = false,
    delivery: deliveryOverride = null,
    repos = [],
    onlyRepos = false,
    origin = events[0]?.origin ?? 'cli',
    runId = crypto.randomBytes(5).toString('hex'),
  } = options;
  const settings = { ...resolveHubSyncSettings(env), ...(options.settings ?? {}) };
  const startedAt = new Date().toISOString();
  const hubNames = [...new Set(events.map((event) => event.hubName))];
  /** @type {FanoutRepoResult[]} */
  const results = [];
  const blank = (repo) => ({
    repo,
    status: /** @type {FanoutRepoStatus} */ ('skipped'),
    reason: '',
    delivery: /** @type {HubSyncDelivery | null} */ (null),
    ruleFiles: [],
    files: [],
    commit: null,
    pullRequest: null,
    url: null,
    localPulls: [],
  });
  const finish = (client, error) => {
    /** @type {Partial<Record<FanoutRepoStatus, number>>} */
    const counts = {};
    for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
    /** @type {FanoutRunResult} */
    const run = {
      ok: !error && !results.some((result) => result.status === 'failed'),
      runId,
      origin,
      dryRun,
      startedAt,
      finishedAt: new Date().toISOString(),
      events,
      results,
      counts,
      requests: client?.requestCount ?? 0,
      ...(error ? { error } : {}),
    };
    if (client) {
      const pending = readPendingCheckState(env);
      pending.rate = client.rateState();
      // A hub revision this run handled needs no second look from the lifecycle check.
      if (run.ok && !dryRun && !onlyRepos) {
        for (const event of events) {
          const key = hubStateKey(event.remote, env);
          if (!key || !event.revision) continue;
          const prior = pending.hubs[key] ?? { etag: null, revision: null, processedRevision: null, checkedAtMs: 0, attempts: 0 };
          pending.hubs[key] = { ...prior, revision: prior.revision ?? event.revision, processedRevision: event.revision, attempts: 0 };
        }
      }
      writePendingCheckState(pending, env);
    }
    if (!dryRun) appendRunLog(run, env);
    return run;
  };

  const overrideOff = deliveryOverride === 'off' || (!deliveryOverride && settings.onChange === 'off' && repos.length === 0);
  if (overrideOff) return finish(null, 'hub sync is switched off (hubSync.onChange is "off")');

  const manifestRepos = [...new Set(events.flatMap((event) => event.subscribers || []))];
  const subscribers = listFanoutSubscribers({ hubNames, manifestRepos, extraRepos: repos, onlyRepos, env });
  if (subscribers.length === 0) return finish(null, undefined);

  const client = options.client ?? new GitHubClient({ env, rate: readPendingCheckState(env).rate });
  if (!client.hasToken) {
    return finish(client, 'no GitHub token: set GITHUB_TOKEN or run "gh auth login", then run "rulebook hub fanout"');
  }

  try {
    // Refresh each changed hub once; every repository below reuses that snapshot from memory.
    for (const event of events) {
      resolveHub({ hubName: event.hubName, hubRemote: event.remote, fetch: true, env });
    }
    client.assertBudget(settings.rateLimitReserve);
    let states = await client.readRepoStates(subscribers.map((sub) => sub.repo), { files: [CONFIG_REL, LOCK_REL] });

    for (const subscriber of subscribers) {
      const result = blank(subscriber.repo);
      results.push(result);
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const state = states.get(subscriber.repo.toLowerCase());
          if (!state || 'error' in state) {
            result.status = 'skipped';
            result.reason = state && 'error' in state ? state.error : 'the repository could not be read';
            break;
          }
          const check = precheckRepo(state, { hubNames, settings, delivery: deliveryOverride, env });
          result.delivery = check.delivery;
          if (!check.proceed) {
            result.status = check.status;
            result.reason = check.reason;
            break;
          }
          result.ruleFiles = check.ruleFiles;
          const { title, body, hubList } = describeChange(events, check.ruleFiles);

          if (dryRun) {
            result.status = 'would-update';
            break;
          }
          if (check.delivery === 'notify') {
            result.status = 'notified';
            publishHubNotices(
              subscriber.workspaces.map((root) => ({
                ...noticeFor(result, { hubList, defaultBranch: state.defaultBranch, pulledHere: false, waitReason: '' }),
                repoRoot: root,
                repo: state.repo,
                hub: hubList,
                revision: events[0]?.revision ?? null,
                url: null,
              })),
              env,
            );
            break;
          }

          client.assertBudget(settings.rateLimitReserve);
          const plan = await planRepoUpdate(client, state, env);
          if (!plan.ok) {
            result.status = plan.unchanged ? 'unchanged' : 'failed';
            result.reason = plan.reason;
            result.ruleFiles = plan.unchanged ? [] : result.ruleFiles;
            break;
          }
          result.ruleFiles = plan.ruleFiles;
          result.files = [...Object.keys(plan.upserts), ...plan.deletes].sort();
          const described = describeChange(events, plan.ruleFiles);
          const delivered = await deliverRepoUpdate(client, state, plan, {
            delivery: check.delivery,
            settings,
            title: described.title,
            body: described.body,
          });
          if (delivered.status === 'retry' && attempt === 0) {
            // The default branch moved under us. Read it again and plan once more.
            states = new Map([...states, ...(await client.readRepoStates([subscriber.repo], { files: [CONFIG_REL, LOCK_REL] }))]);
            continue;
          }
          result.status = delivered.status === 'retry' ? 'failed' : delivered.status;
          result.reason = delivered.status === 'retry' ? 'the default branch kept moving; run "rulebook hub fanout" again' : delivered.reason;
          if (result.status === 'unchanged') {
            result.ruleFiles = [];
            result.files = [];
          }
          result.commit = delivered.commit;
          result.pullRequest = delivered.pullRequest;
          result.url = delivered.url;

          const landed = result.status === 'committed' || result.status === 'pr-merged';
          if (landed && settings.localPull === 'safe') {
            result.localPulls = subscriber.workspaces.map((root) => safeLocalPull(root, state.defaultBranch, env));
          }
          if (['committed', 'pr-merged', 'pr-auto-merge', 'pr-open'].includes(result.status)) {
            publishHubNotices(
              subscriber.workspaces.map((root) => {
                const local = result.localPulls.find((pull) => pull.root === root);
                return {
                  ...noticeFor(result, {
                    hubList: described.hubList,
                    defaultBranch: state.defaultBranch,
                    pulledHere: Boolean(local?.pulled),
                    waitReason: local && !local.pulled ? local.reason : '',
                  }),
                  repoRoot: root,
                  repo: state.repo,
                  hub: described.hubList,
                  revision: events[0]?.revision ?? null,
                  url: result.url,
                };
              }),
              env,
            );
          }
          break;
        }
      } catch (err) {
        if (err instanceof GitHubRateLimitError) throw err;
        result.status = 'failed';
        result.reason = err instanceof Error ? err.message : String(err);
      }
    }
    return finish(client, undefined);
  } catch (err) {
    if (err instanceof GitHubRateLimitError) {
      const until = new Date(err.backoffUntilMs).toISOString();
      for (const subscriber of subscribers) {
        if (!results.some((result) => result.repo === subscriber.repo)) {
          results.push({ ...blank(subscriber.repo), reason: `GitHub rate limit: waiting until ${until}` });
        }
      }
      for (const result of results) {
        if (result.status === 'skipped' && result.reason === '') result.reason = `GitHub rate limit: waiting until ${until}`;
      }
      return finish(client, `stopped at the GitHub rate limit; no request is sent before ${until}`);
    }
    return finish(client, err instanceof Error ? err.message : String(err));
  }
}

function spawnDetached(args, env, logName) {
  const dir = fanoutDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, logName);
  const fd = fs.openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [RULEBOOK_ENTRY, ...args], { detached: true, stdio: ['ignore', fd, fd], env });
    child.unref();
  } finally {
    fs.closeSync(fd);
  }
  return logFile;
}

/**
 * Build change events for hubs by name, reading each hub's current head. Used when a person
 * asks for a delivery run by hand, and by a hub's own workflow.
 *
 * @param {{ hubNames?: string[], remote?: string | null, origin: string, env?: NodeJS.ProcessEnv }} params
 *   `remote` names where to read the hub from when exactly one hub is given and this machine
 *   has not registered it, as in a hub's own workflow.
 * @returns {{ events: HubChangeEvent[], errors: string[] }}
 */
export function collectHubChangeEvents({ hubNames = [], remote = null, origin, env = process.env }) {
  const registry = loadMachineRegistry(env, { pruneMissing: false });
  const names = hubNames.length > 0 ? hubNames : listCheckableHubs(env).map((hub) => hub.name);
  /** @type {HubChangeEvent[]} */
  const events = [];
  /** @type {string[]} */
  const errors = [];
  if (remote && names.length !== 1) {
    return { events, errors: ['--remote needs exactly one --hub name.'] };
  }
  for (const hubName of [...new Set(names)]) {
    const hubRemote = remote ?? registry.hubs?.[hubName]?.remote ?? null;
    const resolved = resolveHub({ hubName, hubRemote, fetch: true, env });
    if (!resolved.ok) {
      errors.push(`${hubName}: ${resolved.error}`);
      continue;
    }
    events.push({
      hubName: resolved.name || hubName,
      remote: resolved.remote ?? null,
      revision: resolved.commit ?? null,
      changedPaths: [],
      origin,
      subscribers: manifestSubscribersOf(resolved),
      at: new Date().toISOString(),
    });
  }
  return { events, errors };
}

/**
 * The one call every hub write makes when it finishes: turn the write into a change event and
 * start delivery. Never throws, so a delivery problem cannot fail the write that already landed.
 *
 * @param {Parameters<typeof hubChangeEventFromWrite>[0]} writeResult
 * @param {{ remote?: string | null, manifest?: { subscribers?: unknown } | null, snapshot?: { files?: Record<string, string> } | null } | null} resolvedHub
 * @param {{ origin: string, env?: NodeJS.ProcessEnv }} context
 * @returns {Promise<HubFanoutTrigger>}
 */
export async function afterHubWrite(writeResult, resolvedHub, { origin, env = process.env }) {
  try {
    const event = hubChangeEventFromWrite(writeResult, {
      remote: resolvedHub?.remote ?? null,
      origin,
      subscribers: resolvedHub ? manifestSubscribersOf(resolvedHub) : [],
    });
    return await triggerHubFanout([event], { env });
  } catch (err) {
    return { started: false, mode: resolveHubFanoutRunMode(env), reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Start delivery for hub changes this process just made. By default it runs in a detached
 * process so the command that changed the hub returns at once.
 *
 * @param {(HubChangeEvent | null)[]} maybeEvents
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<HubFanoutTrigger>}
 */
export async function triggerHubFanout(maybeEvents, { env = process.env } = {}) {
  const events = maybeEvents.filter((event) => event !== null);
  const mode = resolveHubFanoutRunMode(env);
  if (events.length === 0) return { started: false, mode, reason: 'the hub did not change' };
  if (mode === 'off') return { started: false, mode, reason: 'RULEBOOK_HUB_FANOUT=off' };
  if (resolveHubSyncSettings(env).onChange === 'off') return { started: false, mode, reason: 'hubSync.onChange is "off"' };

  const subscribers = listFanoutSubscribers({
    hubNames: [...new Set(events.map((event) => event.hubName))],
    manifestRepos: events.flatMap((event) => event.subscribers || []),
    env,
  });
  if (subscribers.length === 0) return { started: false, mode, reason: 'no repository subscribes to the changed hub' };

  const runId = crypto.randomBytes(5).toString('hex');
  if (mode === 'inline') {
    const result = await fanOutHubChange(events, { env, runId });
    return { started: true, mode, reason: '', runId, subscribers: subscribers.length, result };
  }
  const queueFile = path.join(fanoutDir(env), 'queue', `${runId}.json`);
  fs.mkdirSync(path.dirname(queueFile), { recursive: true });
  fs.writeFileSync(queueFile, JSON.stringify({ runId, events }), 'utf8');
  const log = spawnDetached(['hub', 'fanout', '--events-file', queueFile], env, 'fanout.log');
  return { started: true, mode, reason: '', runId, subscribers: subscribers.length, log };
}

/**
 * The GitHub hubs this machine's repositories subscribe to: the only hubs worth a remote check.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ name: string, remote: string, owner: string, repo: string, ref: string | null, key: string }[]}
 */
function listCheckableHubs(env) {
  const registry = loadMachineRegistry(env, { pruneMissing: false });
  const subscribed = new Set(Object.values(registry.workspaces || {}).flatMap((workspace) => workspace.subscribedHubs || []));
  const out = [];
  for (const [name, hub] of Object.entries(registry.hubs || {})) {
    if (!hub?.remote || !subscribed.has(name)) continue;
    const locator = parseHubLocator(hub.remote, { env });
    if (!locator || locator.transport !== 'github' || !locator.owner || !locator.repo) continue;
    out.push({ name, remote: hub.remote, owner: locator.owner, repo: locator.repo, ref: locator.ref ?? null, key: locator.canonical.toLowerCase() });
  }
  return out;
}

let lastRefreshLookAtMs = 0;

/**
 * Start the machine-wide remote check when it is due. Costs one small file read, and nothing
 * at all within 10 seconds of the previous look in the same process.
 *
 * @param {{ env?: NodeJS.ProcessEnv, nowMs?: number }} [params]
 * @returns {{ started: boolean, reason: string }}
 */
export function maybeStartPendingRefresh({ env = process.env, nowMs = Date.now() } = {}) {
  if (resolveHubFanoutRunMode(env) === 'off') return { started: false, reason: 'RULEBOOK_HUB_FANOUT=off' };
  if (nowMs - lastRefreshLookAtMs < 10_000) return { started: false, reason: 'looked a moment ago' };
  lastRefreshLookAtMs = nowMs;

  const state = readPendingCheckState(env);
  if (nowMs < state.nextCheckAtMs) return { started: false, reason: 'not due yet' };
  if (state.rate.backoffUntilMs > nowMs) return { started: false, reason: 'waiting for the GitHub rate limit' };
  const settings = resolveHubSyncSettings(env);
  if (settings.onChange === 'off') return { started: false, reason: 'hubSync.onChange is "off"' };

  // Claim the next slot first, so the many sessions that look at the same moment start one check.
  state.nextCheckAtMs = nowMs + settings.checkIntervalSeconds * 1000;
  writePendingCheckState(state, env);
  if (listCheckableHubs(env).length === 0) return { started: false, reason: 'no GitHub hub is subscribed here' };
  spawnDetached(['hub', 'refresh'], env, 'refresh.log');
  return { started: true, reason: '' };
}

/**
 * The remote check itself: one conditional request per hub, then delivery for hubs that moved.
 * Only one process on the machine runs it at a time.
 *
 * @param {{ env?: NodeJS.ProcessEnv, client?: GitHubClient, nowMs?: number }} [params]
 * @returns {Promise<PendingRefreshResult>}
 */
export async function runPendingRefresh({ env = process.env, client: injected, nowMs = Date.now() } = {}) {
  const lease = acquireRefreshLease(env, { nowMs });
  if (!lease.acquired) return { ok: true, reason: 'another process is already checking', hubsChecked: 0, hubsChanged: [], run: null };
  try {
    const settings = resolveHubSyncSettings(env);
    const state = readPendingCheckState(env);
    const client = injected ?? new GitHubClient({ env, rate: state.rate });
    // Without a token GitHub allows 60 requests an hour, so look far less often.
    const intervalMs = (client.hasToken ? settings.checkIntervalSeconds : Math.max(1800, settings.checkIntervalSeconds)) * 1000;
    state.nextCheckAtMs = nowMs + intervalMs;

    const hubs = listCheckableHubs(env);
    const changed = [];
    let checked = 0;
    let stoppedBy = '';
    for (const hub of hubs) {
      const prior = state.hubs[hub.key] ?? { etag: null, revision: null, processedRevision: null, checkedAtMs: 0, attempts: 0 };
      try {
        const head = await client.headRevision(hub.owner, hub.repo, hub.ref, prior.etag);
        checked += 1;
        if (!head.notModified) {
          if (head.revision !== prior.revision) prior.attempts = 0;
          prior.revision = head.revision;
          prior.etag = head.etag;
        }
        prior.checkedAtMs = nowMs;
      } catch (err) {
        if (err instanceof GitHubRateLimitError) {
          stoppedBy = 'GitHub rate limit';
          break;
        }
      }
      state.hubs[hub.key] = prior;
      if (prior.revision && prior.revision !== prior.processedRevision && prior.attempts < MAX_REFRESH_ATTEMPTS) {
        changed.push({ hub, prior });
      }
    }
    state.rate = client.rateState();
    writePendingCheckState(state, env);
    if (stoppedBy || changed.length === 0 || !client.hasToken) {
      const reason = stoppedBy || (changed.length > 0 ? 'hubs changed, but no GitHub token is available to deliver' : '');
      return { ok: !stoppedBy, reason, hubsChecked: checked, hubsChanged: changed.map((item) => item.hub.name), run: null };
    }

    /** @type {HubChangeEvent[]} */
    const events = changed.map(({ hub, prior }) => ({
      hubName: hub.name,
      remote: hub.remote,
      revision: prior.revision,
      changedPaths: [],
      origin: 'lifecycle',
      at: new Date(nowMs).toISOString(),
    }));
    const run = await fanOutHubChange(events, { env, client, origin: 'lifecycle' });

    const after = readPendingCheckState(env);
    for (const { hub, prior } of changed) {
      const entry = after.hubs[hub.key] ?? prior;
      if (run.ok) {
        entry.processedRevision = prior.revision;
        entry.attempts = 0;
      } else {
        entry.attempts = (entry.attempts || 0) + 1;
      }
      after.hubs[hub.key] = { ...prior, ...entry };
    }
    after.nextCheckAtMs = Math.max(after.nextCheckAtMs, state.nextCheckAtMs);
    after.rate = client.rateState();
    writePendingCheckState(after, env);
    return { ok: run.ok, reason: run.error ?? '', hubsChecked: checked, hubsChanged: changed.map((item) => item.hub.name), run };
  } finally {
    lease.release();
  }
}

const LAST_COLLECT = new Map();

/**
 * The one call every harness lifecycle event makes. It returns the update lines this terminal
 * has not shown yet, and starts the shared remote check when that is due.
 *
 * It reads a few small local files and never waits on the network, so it is safe to call from
 * a session start, after every tool call, and on a timer.
 *
 * @param {{ point: string, repoRoot: string | null, terminalId?: string, channel?: import('./hub-notices.mjs').NoticeChannel,
 *   env?: NodeJS.ProcessEnv, nowMs?: number, minIntervalMs?: number }} params
 * @returns {LifecycleUpdate}
 */
export function onLifecycleEvent({
  point,
  repoRoot,
  terminalId = defaultTerminalId(),
  channel = 'user',
  env = process.env,
  nowMs = Date.now(),
  minIntervalMs = 0,
}) {
  /** @type {string[]} */
  let lines = [];
  const key = `${terminalId}:${channel}:${repoRoot ?? ''}`;
  if (nowMs - (LAST_COLLECT.get(key) ?? 0) >= minIntervalMs) {
    LAST_COLLECT.set(key, nowMs);
    try {
      lines = collectTerminalNotices({ repoRoot, terminalId, channel, env, nowMs }).lines;
    } catch {
      lines = [];
    }
  }
  let refresh = { started: false, reason: '' };
  try {
    refresh = maybeStartPendingRefresh({ env, nowMs });
  } catch (err) {
    refresh = { started: false, reason: err instanceof Error ? err.message : String(err) };
  }
  return { point, lines, refresh };
}
