// Non-project machine registry (~/.config/rulebook/registry.json) and intelligent target resolver.
// Automatically tracks Rulebook workspaces and centralized hubs known on this machine so `optimize*`
// knows every local hub and subscriber without blind filesystem scans, while also supporting
// 1..N `--repo <path-or-name>` and 1..N `--directory <dir>` recursive discovery.

import fs from 'node:fs';
import { commitFiles } from './transaction.mjs';
/** @import { HubSummary, HubTargetInput, HubRecordOptions, WorkspaceOptions, ScanOptions, ScanResult, TargetOptions, LoadOptions } from './registry-contracts.mjs' */
import os from 'node:os';
import path from 'node:path';
import {
  RULES_DIR_NAME,
  CONFIG_FILE_NAME,
  globalCacheDir,
  globalRegistryPath,
  loadCanonicalRules,
  loadConfig,
  loadGlobalConfig,
  loadProjectLocalConfig,
  resolveRepoRoot,
} from './config.mjs';

export const REGISTRY_VERSION = 1;
export const HUB_MANIFEST_NAME = 'rulebook-hub.json';

const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.rules',
  '.claude',
  '.agents',
  '.codex',
  '.cursor',
  '.windsurf',
  '.github',
  '.worktrees',
  '.wrangler',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  'target',
]);

/**
 * @typedef {object} TrackedWorkspaceEntry
 * @property {string} repoRoot
 * @property {string} name
 * @property {string[]} subscribedHubs
 * @property {string[]} harnesses
 * @property {number} ruleCount
 * @property {string | null} pluginVersion
 * @property {string} lastSeenAt
 */

/**
 * @typedef {object} TrackedHubEntry
 * @property {string} name
 * @property {string | null} path
 * @property {string | null} remote
 * @property {string} defaultBranch
 * @property {string[]} extends
 * @property {string[]} requiredPacks
 * @property {string[]} subscribers
 * @property {string} lastSeenAt
 */

/**
 * @typedef {object} MachineRegistry
 * @property {number} version
 * @property {string} updatedAt
 * @property {Record<string, TrackedWorkspaceEntry>} workspaces
 * @property {Record<string, TrackedHubEntry>} hubs
 */

/**
 * @typedef {object} ResolvedHubTarget
 * @property {string} name
 * @property {string | null} dir
 * @property {string | null} remote
 * @property {string} source
 * @property {boolean} existsLocally
 * @property {string[]} subscribers
 */

/**
 * @typedef {object} ResolvedOptimizationTargets
 * @property {boolean} ok
 * @property {'default-cwd' | 'explicit-targets' | 'global-only'} mode
 * @property {boolean} includeGlobal
 * @property {string | null} primaryRepo
 * @property {string | null} primaryHub
 * @property {string[]} projects
 * @property {ResolvedHubTarget[]} hubs
 * @property {string[]} warnings
 * @property {MachineRegistry} registry
 */

/** @param {unknown} input @returns {input is string[]} */
function registryNames(input) {
  return Array.isArray(input) && input.every(name => typeof name === 'string');
}

/** @param {unknown} value @returns {value is TrackedWorkspaceEntry} */
function workspaceEntry(value) {
  return !!value && typeof value === 'object' &&
    'repoRoot' in value && typeof value.repoRoot === 'string' &&
    'name' in value && typeof value.name === 'string' &&
    'subscribedHubs' in value && registryNames(value.subscribedHubs) &&
    'harnesses' in value && registryNames(value.harnesses) &&
    'ruleCount' in value && typeof value.ruleCount === 'number' &&
    'pluginVersion' in value && (value.pluginVersion === null || typeof value.pluginVersion === 'string') &&
    'lastSeenAt' in value && typeof value.lastSeenAt === 'string';
}

/** @param {unknown} value @returns {value is TrackedHubEntry} */
function hubEntry(value) {
  return !!value && typeof value === 'object' &&
    'name' in value && typeof value.name === 'string' &&
    'path' in value && (value.path === null || typeof value.path === 'string') &&
    'remote' in value && (value.remote === null || typeof value.remote === 'string') &&
    'defaultBranch' in value && typeof value.defaultBranch === 'string' &&
    'extends' in value && registryNames(value.extends) &&
    'requiredPacks' in value && registryNames(value.requiredPacks) &&
    'subscribers' in value && registryNames(value.subscribers) &&
    'lastSeenAt' in value && typeof value.lastSeenAt === 'string';
}

/** @template T @param {unknown} input @param {(entry:unknown) => entry is T} check @returns {Record<string,T>} */
function validEntries(input, check) {
  /** @type {Record<string,T>} */
  const result = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
  for (const key of Object.keys(input)) {
    const entry = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(input,key)?.value);
    if (check(entry)) result[key] = entry;
  }
  return result;
}

/** @param {string} rawPath @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function expandHomePath(rawPath, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const trimmed = rawPath.trim();
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/** @param {string} targetPath @returns {string} */
function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/** @param {string} absPath @param {NodeJS.ProcessEnv} [env] @returns {boolean} */
function isEphemeralTempPath(absPath, env = process.env) {
  // If RULEBOOK_HOME is explicitly set, allow registry writes for isolated tests.
  if (env['RULEBOOK_HOME']) return false;
  const tmp = safeRealpath(os.tmpdir());
  const home = safeRealpath(env['HOME'] || env['USERPROFILE'] || os.homedir());
  const resolved = safeRealpath(absPath);
  const worktreesDir = path.join(home, '.worktrees');
  if (resolved === worktreesDir || resolved.startsWith(worktreesDir + path.sep)) {
    return true;
  }
  if (home.startsWith(tmp + path.sep) && resolved.startsWith(home + path.sep)) {
    return false;
  }
  return (
    resolved === tmp ||
    resolved.startsWith(tmp + path.sep) ||
    resolved.startsWith('/tmp/') ||
    resolved.startsWith('/private/tmp/')
  );
}

/**  @returns {MachineRegistry} */
function emptyRegistry() {
  return {
    version: REGISTRY_VERSION,
    updatedAt: new Date().toISOString(),
    workspaces: {},
    hubs: {},
  };
}

/** @param {string} hubDir @returns {HubSummary|null} */
function readHubManifestLite(hubDir) {
  const file = path.join(hubDir, HUB_MANIFEST_NAME);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const parents = 'extends' in parsed && Array.isArray(parsed.extends) ? parsed.extends : [];
    const extendsNames = parents.map((/** @type {unknown} */ entry) => {
      if (typeof entry === 'string') return entry.split(':',1)[0]?.trim() ?? '';
      return entry && typeof entry === 'object' && 'name' in entry && entry.name ? String(entry.name).trim() : '';
    }).filter(Boolean);
    return {
      name: 'name' in parsed && parsed.name ? String(parsed.name) : path.basename(hubDir),
      defaultBranch: 'defaultBranch' in parsed && parsed.defaultBranch ? String(parsed.defaultBranch) : 'main',
      extends: extendsNames,
      requiredPacks: 'requiredPacks' in parsed && Array.isArray(parsed.requiredPacks) ? parsed.requiredPacks.map(String) : [],
    };
  } catch {
    return null;
  }
}

/** @param {string} dirPath @returns {boolean} */
export function isHubDirectory(dirPath) {
  if (!dirPath) return false;
  return fs.existsSync(path.join(path.resolve(dirPath), HUB_MANIFEST_NAME));
}

/** @param {string} startDir @returns {string|null} */
export function findNearestHubRoot(startDir) {
  if (!startDir) return null;
  let cur = path.resolve(startDir);
  for (;;) {
    if (isHubDirectory(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** @param {string} dirPath @returns {boolean} */
export function hasHarnessRuleMarkers(dirPath) {
  const root = path.resolve(dirPath);
  const candidates = [
    path.join(root, RULES_DIR_NAME, CONFIG_FILE_NAME),
    path.join(root, 'AGENTS.md'),
    path.join(root, 'CLAUDE.md'),
    path.join(root, 'GEMINI.md'),
    path.join(root, '.cursorrules'),
    path.join(root, '.windsurfrules'),
    path.join(root, '.github', 'copilot-instructions.md'),
    path.join(root, '.claude', 'rules'),
    path.join(root, '.agents', 'rules'),
    path.join(root, '.cursor', 'rules'),
    path.join(root, '.codex', 'rules'),
    path.join(root, '.windsurf', 'rules'),
  ];
  return candidates.some((c) => fs.existsSync(c));
}

/**
 * Load the non-project machine registry (`~/.config/rulebook/registry.json`), merged with
 * global `config.json` `hubs` and cached remote hub clones.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {LoadOptions} [options]
 * @returns {MachineRegistry}
 */
export function loadMachineRegistry(env = process.env, { pruneMissing = true } = {}) {
  const regFile = globalRegistryPath(env);
  /** @type {MachineRegistry} */
  let reg = emptyRegistry();
  if (fs.existsSync(regFile)) {
    try {
      const parsed = /** @type {unknown} */ (JSON.parse(fs.readFileSync(regFile, 'utf8')));
      if (parsed && typeof parsed === 'object') {
        if ('updatedAt' in parsed && typeof parsed.updatedAt === 'string') reg.updatedAt = parsed.updatedAt;
        if ('workspaces' in parsed) reg.workspaces = validEntries(parsed.workspaces, workspaceEntry);
        if ('hubs' in parsed) reg.hubs = validEntries(parsed.hubs, hubEntry);
      }
    } catch {
      reg = emptyRegistry();
    }
  }

  if (pruneMissing) {
    for (const key of Object.keys(reg.workspaces)) {
      if (!fs.existsSync(key) || isEphemeralTempPath(key, env)) {
        delete reg.workspaces[key];
      }
    }
  }

  // Merge registered hubs from ~/.config/rulebook/config.json so config.json & registry.json never diverge
  const globalLoaded = loadGlobalConfig(env);
  const cfgHubs = globalLoaded.config.hubs || {};
  for (const [hubName, meta] of Object.entries(cfgHubs)) {
    if (!meta || typeof meta !== 'object') continue;
    const rawHubPath = meta.path ? expandHomePath(meta.path, env) : null;
    const hubPath = rawHubPath && fs.existsSync(rawHubPath) ? safeRealpath(rawHubPath) : rawHubPath;
    const existing = reg.hubs[hubName];
    const manifest = hubPath && fs.existsSync(hubPath) ? readHubManifestLite(hubPath) : null;
    reg.hubs[hubName] = {
      name: hubName,
      path: hubPath || existing?.path || null,
      remote: meta.remote ? String(meta.remote) : existing?.remote || null,
      defaultBranch: meta.defaultBranch ? String(meta.defaultBranch) : manifest?.defaultBranch || existing?.defaultBranch || 'main',
      extends: manifest?.extends || existing?.extends || [],
      requiredPacks: manifest?.requiredPacks || existing?.requiredPacks || [],
      subscribers: Array.isArray(existing?.subscribers) ? [...new Set(existing.subscribers)] : [],
      lastSeenAt: existing?.lastSeenAt || globalLoaded.config.initializedAt || reg.updatedAt,
    };
  }

  // Reconcile subscriber lists from tracked workspaces + global subscriptions
  /** @type {Map<string, Set<string>>} */
  const subscriberMap = new Map();
  /** @param {string} hubName @param {string} subLabel */
  const addSub = (hubName, subLabel) => {
    if (!hubName) return;
    if (!subscriberMap.has(hubName)) subscriberMap.set(hubName, new Set());
    subscriberMap.get(hubName)?.add(subLabel);
  };
  for (const sub of globalLoaded.config.global?.hubs || []) {
    if (sub && sub.enabled !== false && sub.name) addSub(sub.name, 'global');
  }
  for (const ws of Object.values(reg.workspaces)) {
    if (!ws || !Array.isArray(ws.subscribedHubs)) continue;
    for (const h of ws.subscribedHubs) addSub(h, ws.repoRoot);
  }
  for (const [name, hub] of Object.entries(reg.hubs)) {
    const active = subscriberMap.get(name);
    hub.subscribers = [...new Set([...hub.subscribers, ...(active ?? [])])]
      .filter(root => root === 'global' || (Object.hasOwn(reg.workspaces, root)
        ? active?.has(root)
        : !pruneMissing || fs.existsSync(root)));
  }

  return reg;
}

/** @param {MachineRegistry} registry @param {NodeJS.ProcessEnv} [env] @returns {boolean} */
export function saveMachineRegistry(registry, env = process.env) {
  const regFile = globalRegistryPath(env);
  try {
    fs.mkdirSync(path.dirname(regFile), { recursive: true });
    const next = {
      version: REGISTRY_VERSION,
      updatedAt: new Date().toISOString(),
      workspaces: registry.workspaces || {},
      hubs: registry.hubs || {},
    };
    commitFiles(new Map([[regFile, JSON.stringify(next, null, 2) + '\n']]), new Map());
    return true;
  } catch {
    return false;
  }
}

/**
 * Record or refresh a Rulebook project workspace in `~/.config/rulebook/registry.json`.
 *
 * @param {string} repoRoot
 * @param {WorkspaceOptions} [options]
 * @returns {TrackedWorkspaceEntry | null}
 */
export function recordWorkspace(repoRoot, { env = process.env } = {}) {
  const registry = loadMachineRegistry(env);
  const entry = trackWorkspace(repoRoot, registry, env);
  if (entry) saveMachineRegistry(registry, env);
  return entry;
}

/** @param {string} repoRoot @param {MachineRegistry} reg @param {NodeJS.ProcessEnv} env @returns {TrackedWorkspaceEntry|null} */
function trackWorkspace(repoRoot, reg, env) {
  if (!repoRoot) return null;
  const absRepo = safeRealpath(repoRoot);
  if (isEphemeralTempPath(absRepo, env)) return null;
  const cfgLoaded = loadConfig(absRepo);
  if (!cfgLoaded.exists) return null;

  const rules = loadCanonicalRules(absRepo);
  const subscribedHubs = (cfgLoaded.config.hubs || [])
    .filter((h) => h && h.enabled !== false && h.name)
    .map((h) => String(h.name));

  /** @type {TrackedWorkspaceEntry} */
  const entry = {
    repoRoot: absRepo,
    name: path.basename(absRepo),
    subscribedHubs,
    harnesses: Array.isArray(cfgLoaded.config.harnesses) ? [...cfgLoaded.config.harnesses] : [],
    ruleCount: rules.length,
    pluginVersion: cfgLoaded.raw?.pluginVersion ? String(cfgLoaded.raw.pluginVersion) : null,
    lastSeenAt: new Date().toISOString(),
  };

  for (const previous of reg.workspaces[absRepo]?.subscribedHubs ?? []) {
    const hub = reg.hubs[previous];
    if (hub && !subscribedHubs.includes(previous)) {
      hub.subscribers = hub.subscribers.filter(root => root !== absRepo);
    }
  }
  reg.workspaces[absRepo] = entry;

  // Also record any local hub paths referenced via .rules/local.json or hubs[]
  const localCfg = loadProjectLocalConfig(absRepo);
  for (const sub of cfgLoaded.config.hubs || []) {
    if (!sub || !sub.name || sub.enabled === false) continue;
    const localOverride = localCfg.data.hubLocalPaths?.[sub.name];
    const candidatePath = localOverride
      ? path.resolve(absRepo, localOverride)
      : sub.path
        ? path.resolve(absRepo, expandHomePath(sub.path, env))
        : null;
    const existingHub = reg.hubs[sub.name];
    const validLocalHub = candidatePath && isHubDirectory(candidatePath) ? safeRealpath(candidatePath) : null;
    const manifest = validLocalHub ? readHubManifestLite(validLocalHub) : null;
    reg.hubs[sub.name] = {
      name: sub.name,
      path: validLocalHub || existingHub?.path || null,
      remote: sub.remote || existingHub?.remote || null,
      defaultBranch: manifest?.defaultBranch || existingHub?.defaultBranch || 'main',
      extends: manifest?.extends || existingHub?.extends || [],
      requiredPacks: manifest?.requiredPacks || existingHub?.requiredPacks || [],
      subscribers: [...new Set([...(existingHub?.subscribers || []), absRepo])].filter(
        (s) => s === 'global' || fs.existsSync(s),
      ),
      lastSeenAt: new Date().toISOString(),
    };
  }

  return entry;
}

/**
 * Record or refresh a centralized Rulebook hub repository in `~/.config/rulebook/registry.json`.
 *
 * @param {HubRecordOptions} [options]
 * @returns {TrackedHubEntry | null}
 */
export function recordHub(options = {}) {
  const registry = loadMachineRegistry(options.env);
  const entry = trackHub(options, registry);
  if (entry) saveMachineRegistry(registry, options.env);
  return entry;
}

/** @param {HubRecordOptions} options @param {MachineRegistry} reg @returns {TrackedHubEntry|null} */
function trackHub({ name, hubDir = null, remote = null, subscriber = null, env = process.env }, reg) {
  const isStreamUri = typeof hubDir === 'string' && hubDir.startsWith('stream://');
  const resolvedDir = hubDir && !isStreamUri && fs.existsSync(hubDir) ? safeRealpath(hubDir) : null;
  if (resolvedDir && isEphemeralTempPath(resolvedDir, env)) return null;
  if (subscriber && subscriber !== 'global' && isEphemeralTempPath(subscriber, env)) return null;

  const manifest = resolvedDir ? readHubManifestLite(resolvedDir) : null;
  const hubName = String(name || manifest?.name || (resolvedDir ? path.basename(resolvedDir) : '')).trim();
  if (!hubName) return null;

  // Do not store `~/.config/rulebook/cache/<hub>` as the user's primary editable hub checkout path
  const cacheRoot = safeRealpath(globalCacheDir(env));
  const isCacheClone = Boolean(resolvedDir && (resolvedDir === cacheRoot || resolvedDir.startsWith(cacheRoot + path.sep)));

  const existing = reg.hubs[hubName];
  const nextSubscribers = new Set(existing?.subscribers || []);
  if (subscriber) {
    nextSubscribers.add(subscriber === 'global' ? 'global' : safeRealpath(subscriber));
  }

  /** @type {TrackedHubEntry} */
  const entry = {
    name: hubName,
    path: !isCacheClone && resolvedDir ? resolvedDir : existing?.path || null,
    remote: remote ? String(remote) : existing?.remote || null,
    defaultBranch: manifest?.defaultBranch || existing?.defaultBranch || 'main',
    extends: manifest?.extends || existing?.extends || [],
    requiredPacks: manifest?.requiredPacks || existing?.requiredPacks || [],
    subscribers: [...nextSubscribers].filter((s) => s === 'global' || fs.existsSync(s)),
    lastSeenAt: new Date().toISOString(),
  };

  reg.hubs[hubName] = entry;
  return entry;
}

/**
 * Recursively discover Rulebook project repositories and centralized hub repositories inside `rootDir`.
 *
 * @param {string} rootDir
 * @param {ScanOptions} [options]
 * @returns {ScanResult}
 */
export function discoverRulebookReposInDirectory(rootDir, { maxDepth = 6, env = process.env } = {}) {
  const start = expandHomePath(rootDir, env);
  const registry = loadMachineRegistry(env);
  let changed = false;
  /** @type {Set<string>} */
  const projects = new Set();
  /** @type {Set<string>} */
  const hubs = new Set();
  if (!start || !fs.existsSync(start)) {
    return { projects: [], hubs: [] };
  }

  /** @param {string} currentDir @param {number} depth */
  const walk = (currentDir, depth) => {
    let stat;
    try {
      stat = fs.statSync(currentDir);
    } catch {
      return;
    }
    if (!stat.isDirectory()) return;

    if (isHubDirectory(currentDir)) {
      const real = safeRealpath(currentDir);
      hubs.add(real);
      if (trackHub({hubDir:real,env}, registry)) changed = true;
      return;
    }

    const hasRulesCfg = fs.existsSync(path.join(currentDir, RULES_DIR_NAME, CONFIG_FILE_NAME));
    const isGit = fs.existsSync(path.join(currentDir, '.git'));
    if (hasRulesCfg || (isGit && hasHarnessRuleMarkers(currentDir))) {
      const real = safeRealpath(currentDir);
      projects.add(real);
      if (hasRulesCfg && trackWorkspace(real, registry, env)) changed = true;
      // Once inside a git repository, stop recursing into its source tree
      if (isGit) return;
    } else if (isGit) {
      // Plain git repo without rulebook/harness markers — do not crawl deep source tree
      return;
    }

    if (depth >= maxDepth) return;

    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_SCAN_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('.')) continue;
      if (ent.isDirectory()) {
        walk(path.join(currentDir, ent.name), depth + 1);
      }
    }
  };

  walk(start, 0);
  if (changed) saveMachineRegistry(registry, env);
  return {
    projects: [...projects].sort(),
    hubs: [...hubs].sort(),
  };
}

/** @param {string} hubName @param {NodeJS.ProcessEnv} [env] @returns {string|null} */
function resolveCachedHubDir(hubName, env = process.env) {
  const candidate = path.join(globalCacheDir(env), hubName);
  return isHubDirectory(candidate) ? safeRealpath(candidate) : null;
}

/**
 * Resolve target projects, centralized hubs, and global scope intelligently:
 * - Defaults to `cwd` + machine-tracked hubs in `~/.config/rulebook/{config,registry}.json`
 * - Supports 1..N `repos` (paths or logical workspace/hub names)
 * - Supports 1..N `directories` (recursive workspace/hub discovery)
 *
 * @param {TargetOptions} [options]
 * @returns {ResolvedOptimizationTargets}
 */
export function resolveOptimizationTargets({
  cwd = process.cwd(),
  scope = 'auto',
  repoPath = null,
  repos = [],
  directories = [],
  hubNames = [],
  maxDepth = 6,
  env = process.env,
} = {}) {
  const warnings = [];
  /** @type {Set<string>} */
  const projectSet = new Set();
  /** @type {Map<string, ResolvedHubTarget>} */
  const hubMap = new Map();
  let primaryRepo = null;
  let primaryHub = null;

  /** @param {string} name @param {HubTargetInput} [options] */
  const upsertHubTarget = (name, { dir = null, remote = null, source = 'registry', subscribers = [] } = {}) => {
    if (!name) return;
    const cleanDir = dir && fs.existsSync(dir) ? safeRealpath(dir) : resolveCachedHubDir(name, env);
    const prev = hubMap.get(name);
    const mergedSubs = [...new Set([...(prev?.subscribers || []), ...subscribers])];
    hubMap.set(name, {
      name,
      dir: cleanDir || prev?.dir || (dir ? path.resolve(dir) : null),
      remote: remote || prev?.remote || null,
      source: prev?.source === 'explicit' ? 'explicit' : source,
      existsLocally: Boolean((cleanDir && isHubDirectory(cleanDir)) || prev?.existsLocally),
      subscribers: mergedSubs,
    });
  };

  const explicitRepos = [
    ...(repoPath ? [repoPath] : []),
    ...(Array.isArray(repos) ? repos.filter(Boolean) : []),
  ];
  const explicitDirs = Array.isArray(directories) ? directories.filter(Boolean) : [];
  const explicitHubs = Array.isArray(hubNames) ? hubNames.filter(Boolean) : [];
  const hasExplicitTargets = explicitRepos.length > 0 || explicitDirs.length > 0;

  // 1. Recursive `--directory` discovery
  for (const rawDir of explicitDirs) {
    const absDir = expandHomePath(rawDir, env);
    if (!fs.existsSync(absDir)) {
      warnings.push(`Directory "${rawDir}" does not exist`);
      continue;
    }
    const found = discoverRulebookReposInDirectory(absDir, { maxDepth, env });
    for (const p of found.projects) projectSet.add(p);
    for (const hDir of found.hubs) {
      const m = readHubManifestLite(hDir);
      const hName = m?.name || path.basename(hDir);
      upsertHubTarget(hName, { dir: hDir, source: 'directory-scan' });
    }
    if (found.projects.length === 0 && found.hubs.length === 0) {
      warnings.push(`No Rulebook projects or hubs found under directory "${rawDir}"`);
    }
  }

  let registry = loadMachineRegistry(env, { pruneMissing: true });

  /** @type {Map<string,TrackedWorkspaceEntry[]>} */
  const workspaceIndex = new Map();
  for (const workspace of Object.values(registry.workspaces)) {
    for (const key of new Set([workspace.name.toLowerCase(), path.basename(workspace.repoRoot).toLowerCase()])) {
      const matching = workspaceIndex.get(key) ?? [];
      matching.push(workspace);
      workspaceIndex.set(key, matching);
    }
  }
  /** @type {Map<string, TrackedHubEntry>} */
  const hubIndex = new Map();
  for (const hub of Object.values(registry.hubs)) {
    const key = hub.name.toLowerCase();
    if (!hubIndex.has(key)) hubIndex.set(key, hub);
  }

  // 2. Explicit `--repo` resolution (path OR machine-registered workspace/hub name)
  for (const spec of explicitRepos) {
    const expanded = spec.startsWith('~')
      ? expandHomePath(spec, env)
      : path.resolve(cwd, spec);

    if (fs.existsSync(expanded)) {
      const nearHub = findNearestHubRoot(expanded);
      if (nearHub) {
        const m = readHubManifestLite(nearHub);
        const hName = m?.name || path.basename(nearHub);
        recordHub({ name: hName, hubDir: nearHub, env });
        upsertHubTarget(hName, {
          dir: nearHub,
          source: 'explicit',
          subscribers: registry.hubs[hName]?.subscribers || [],
        });
        if (!primaryHub) primaryHub = nearHub;
        continue;
      }
      const root = safeRealpath(resolveRepoRoot(expanded));
      projectSet.add(root);
      if (fs.existsSync(path.join(root, RULES_DIR_NAME, CONFIG_FILE_NAME))) {
        recordWorkspace(root, { env });
      }
      if (!primaryRepo) primaryRepo = root;
      continue;
    }

    // Lookup by logical name across tracked workspaces and hubs
    const needle = String(spec).trim().toLowerCase();
    const matchedHub = hubIndex.get(needle);
    const matchedWorkspaces = workspaceIndex.get(needle) ?? [];

    if (matchedHub) {
      upsertHubTarget(matchedHub.name, {
        dir: matchedHub.path,
        remote: matchedHub.remote,
        source: 'explicit',
        subscribers: matchedHub.subscribers,
      });
      if (!primaryHub && matchedHub.path) {
        primaryHub = fs.existsSync(matchedHub.path) ? safeRealpath(matchedHub.path) : matchedHub.path;
      }
    }
    for (const ws of matchedWorkspaces) {
      if (fs.existsSync(ws.repoRoot)) {
        projectSet.add(ws.repoRoot);
        if (!primaryRepo) primaryRepo = ws.repoRoot;
      }
    }
    if (!matchedHub && matchedWorkspaces.length === 0) {
      warnings.push(`Repository or hub "${spec}" was not found on disk or in ~/.config/rulebook/registry.json`);
    }
  }

  // 3. Default to `cwd` when neither `--repo` nor `--directory` was passed
  /** @type {ResolvedOptimizationTargets['mode']} */
  let mode = 'explicit-targets';
  if (scope === 'global' && !hasExplicitTargets) {
    mode = 'global-only';
  } else if (!hasExplicitTargets) {
    mode = 'default-cwd';
    const nearHub = findNearestHubRoot(cwd);
    if (nearHub) {
      primaryHub = safeRealpath(nearHub);
      const m = readHubManifestLite(primaryHub);
      const hName = m?.name || path.basename(primaryHub);
      const tracked = recordHub({ name: hName, hubDir: primaryHub, env }) || registry.hubs[hName];
      upsertHubTarget(hName, {
        dir: primaryHub,
        remote: tracked?.remote || null,
        source: 'cwd-hub',
        subscribers: tracked?.subscribers || [],
      });
      // Include local machine subscribers of this hub so impact/promotion checks work automatically
      for (const sub of tracked?.subscribers || []) {
        if (sub !== 'global' && fs.existsSync(sub)) {
          projectSet.add(safeRealpath(sub));
        }
      }
    } else {
      const candidateRoot = safeRealpath(resolveRepoRoot(cwd));
      const hasProjectContext =
        fs.existsSync(path.join(candidateRoot, RULES_DIR_NAME, CONFIG_FILE_NAME)) ||
        fs.existsSync(path.join(candidateRoot, '.git')) ||
        hasHarnessRuleMarkers(candidateRoot);
      if (hasProjectContext) {
        primaryRepo = candidateRoot;
        projectSet.add(candidateRoot);
        if (fs.existsSync(path.join(candidateRoot, RULES_DIR_NAME, CONFIG_FILE_NAME))) {
          recordWorkspace(candidateRoot, { env });
        }
      }
    }
  }

  // Refresh registry view after any cwd/explicit recording
  registry = loadMachineRegistry(env, { pruneMissing: true });

  // 4. Attach all hubs known on the machine (or filtered by explicit `hubNames` if provided)
  for (const h of Object.values(registry.hubs)) {
    if (explicitHubs.length > 0 && !explicitHubs.includes(h.name)) continue;
    upsertHubTarget(h.name, {
      dir: h.path,
      remote: h.remote,
      source: 'registry',
      subscribers: h.subscribers,
    });
  }

  // Also include any hubs referenced in target projects' `.rules/config.json` (even if not yet globally registered)
  for (const projRoot of projectSet) {
    const cfg = loadConfig(projRoot);
    const localCfg = loadProjectLocalConfig(projRoot);
    for (const sub of cfg.config.hubs || []) {
      if (!sub || !sub.name) continue;
      if (explicitHubs.length > 0 && !explicitHubs.includes(sub.name)) continue;
      const localOverride = localCfg.data.hubLocalPaths[sub.name];
      const localPath = localOverride
        ? path.resolve(projRoot, localOverride)
        : sub.path
          ? path.resolve(projRoot, expandHomePath(sub.path, env))
          : null;
      upsertHubTarget(sub.name, {
        dir: localPath,
        remote: sub.remote || null,
        source: 'project-subscription',
        subscribers: [projRoot],
      });
    }
  }

  for (const hName of explicitHubs) {
    if (!hubMap.has(hName)) {
      const asPath = expandHomePath(hName, env);
      if (isHubDirectory(asPath)) {
        const m = readHubManifestLite(asPath);
        upsertHubTarget(m?.name || path.basename(asPath), { dir: asPath, source: 'explicit' });
      } else {
        warnings.push(`Hub "${hName}" is not registered in ~/.config/rulebook/`);
      }
    }
  }

  const projects = [...projectSet].sort();
  if (!primaryRepo && projects.length === 1) primaryRepo = projects[0] ?? null;

  const includeGlobal =
    scope === 'global' ||
    scope === 'both' ||
    (scope === 'auto' && !hasExplicitTargets);

  return {
    ok: true,
    mode,
    includeGlobal,
    primaryRepo,
    primaryHub,
    projects,
    hubs: [...hubMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    warnings,
    registry,
  };
}
