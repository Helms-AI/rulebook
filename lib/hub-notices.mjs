// Hub update notices: one line per update, shown once in every terminal the update affects.
//
// Publish-Subscribe over files under `<rulebook home>/notices/`:
// - `journal.ndjson` is the channel. Whoever delivers a hub update appends one notice per
//   affected repository checkout.
// - `terminals/<id>.<channel>.json` is one subscriber's cursor. Each terminal writes only its
//   own file, so many sessions can read the journal at once without a lock.
// - `pending-check.json` is the machine-wide state of the throttled "has a hub changed?" check,
//   and `refresh.lock` is the lease that lets only one process run that check.
//
// Reading notices never touches the network.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configPath, globalConfigPath, hubLockPath, readHubLockAt, resolveGlobalHome, rulesDir } from './config.mjs';
import { auditHubSourceConfig } from './hub-source-policy.mjs';

/** @typedef {'user' | 'model'} NoticeChannel */

/**
 * @typedef {'committed' | 'pr-merged' | 'pr-auto-merge' | 'pr-open' | 'update-available' | 'local-pulled'} HubNoticeKind
 */

/**
 * @typedef {Object} HubNoticeInput
 * @property {HubNoticeKind} kind
 * @property {string} repoRoot  local checkout the notice is for
 * @property {string} repo  "owner/name"
 * @property {string} hub
 * @property {string | null} revision  hub commit the update came from
 * @property {string} text  the one line to show
 * @property {string | null} [url]  commit or pull request URL
 */

/**
 * @typedef {HubNoticeInput & { id: string, atMs: number, at: string }} HubNotice
 */

/**
 * @typedef {Object} TerminalNoticeRequest
 * @property {string | null} repoRoot
 * @property {string} [terminalId]
 * @property {NoticeChannel} [channel]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {number} [nowMs]
 */

/**
 * @typedef {Object} TerminalNoticeResult
 * @property {string[]} lines  one line per notice, ready to print
 * @property {HubNotice[]} notices  the journal notices behind the first lines
 */

/**
 * @typedef {Object} PendingHubState
 * @property {string | null} etag
 * @property {string | null} revision  last head GitHub reported
 * @property {string | null} processedRevision  last head whose subscribers were brought up to date
 * @property {number} checkedAtMs
 * @property {number} attempts  failed deliveries of `revision` so far
 */

/**
 * @typedef {Object} PendingCheckState
 * @property {number} nextCheckAtMs  no process starts a remote check before this time
 * @property {Record<string, PendingHubState>} hubs  keyed by canonical hub remote
 * @property {import('./transports/github-repo.mjs').GitHubRateState} rate
 */

/**
 * @typedef {Object} RefreshLease
 * @property {boolean} acquired
 * @property {() => void} release
 */

const JOURNAL_MAX_BYTES = 256 * 1024;
const JOURNAL_KEEP_LINES = 200;
const TERMINAL_STATE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const NOTICE_LINE_MAX = 220;

export function noticesDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'notices');
}

function journalPath(env) {
  return path.join(noticesDir(env), 'journal.ndjson');
}

function realPathOf(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

// One cursor per terminal, channel and repository, so the file's own age is its watermark.
function terminalStatePath(terminalId, channel, repoRoot, env) {
  const safeId = String(terminalId).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 96) || 'terminal';
  const repoKey = crypto.createHash('sha256').update(realPathOf(repoRoot)).digest('hex').slice(0, 10);
  return path.join(noticesDir(env), 'terminals', `${safeId}.${channel}.${repoKey}.json`);
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

// The files a notice can come from. When none is newer than the terminal's cursor file,
// there is nothing new to say, and the check costs a handful of stat calls.
function noticeSourcesChangedSince(watermarkMs, repoRoot, env) {
  const rules = rulesDir(repoRoot);
  const sources = [
    journalPath(env),
    rules,
    hubLockPath(repoRoot),
    configPath(repoRoot),
    path.join(rules, 'local.json'),
    globalConfigPath(env),
  ];
  return sources.some((file) => mtimeOf(file) >= watermarkMs);
}

function pendingStatePath(env) {
  return path.join(noticesDir(env), 'pending-check.json');
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonFileAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function samePath(a, b) {
  if (!a || !b) return false;
  return realPathOf(a) === realPathOf(b);
}

/**
 * The id a long-lived process uses for "this terminal". A harness starts one Rulebook MCP server
 * per session, so the parent process id names the session.
 *
 * @returns {string}
 */
export function defaultTerminalId() {
  return `pid-${process.ppid}`;
}

/**
 * Trim a notice to one printable line.
 *
 * @param {string} text
 * @returns {string}
 */
export function oneLine(text) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  return clean.length <= NOTICE_LINE_MAX ? clean : `${clean.slice(0, NOTICE_LINE_MAX - 1)}…`;
}

// What makes two notices the same news: the same thing said about the same hub commit in the
// same checkout. A delivery that runs twice for one hub commit then tells each terminal once.
function noticeKey(notice) {
  return [realPathOf(notice.repoRoot), notice.kind, notice.revision ?? '', notice.text].join('\u0000');
}

/**
 * Append notices to the journal. Never throws: a notice is advisory.
 *
 * A notice the journal already holds is not written again (Idempotent Receiver). Journal times
 * never run backwards, whatever the clock does, so a terminal's cursor cannot skip a notice.
 *
 * @param {HubNoticeInput[]} inputs
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number} [nowMs]
 * @returns {HubNotice[]}  the notices written
 */
export function publishHubNotices(inputs, env = process.env, nowMs = Date.now()) {
  if (!Array.isArray(inputs) || inputs.length === 0) return [];
  const existing = readHubNotices({ env });
  const known = new Set(existing.map(noticeKey));
  const atMs = existing.reduce((max, notice) => Math.max(max, notice.atMs), nowMs);
  /** @type {HubNotice[]} */
  const notices = [];
  for (const input of inputs) {
    const candidate = { ...input, text: oneLine(input.text) };
    const key = noticeKey(candidate);
    if (known.has(key)) continue;
    known.add(key);
    notices.push({ ...candidate, id: crypto.randomBytes(6).toString('hex'), atMs, at: new Date(atMs).toISOString() });
  }
  if (notices.length === 0) return [];
  try {
    const file = journalPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, notices.map((notice) => `${JSON.stringify(notice)}\n`).join(''), 'utf8');
    if (fs.statSync(file).size > JOURNAL_MAX_BYTES) {
      const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-JOURNAL_KEEP_LINES);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${kept.join('\n')}\n`, 'utf8');
      fs.renameSync(tmp, file);
    }
  } catch {
    // The update itself already landed; a missing notice must not fail it.
  }
  return notices;
}

/**
 * Read journal notices newer than a cursor. `seenIds` names the notices at exactly `sinceMs`
 * the caller has already handled, so two notices written in the same millisecond are both read.
 *
 * @param {{ sinceMs?: number, seenIds?: string[] | null, repoRoot?: string | null, env?: NodeJS.ProcessEnv }} [params]
 * @returns {HubNotice[]}
 */
export function readHubNotices({ sinceMs = 0, seenIds = null, repoRoot = null, env = process.env } = {}) {
  const seen = seenIds ? new Set(seenIds) : null;
  let raw;
  try {
    raw = fs.readFileSync(journalPath(env), 'utf8');
  } catch {
    return [];
  }
  /** @type {HubNotice[]} */
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const notice = JSON.parse(line);
      if (!notice || typeof notice.atMs !== 'number') continue;
      if (seen ? notice.atMs < sinceMs || (notice.atMs === sinceMs && seen.has(notice.id)) : notice.atMs <= sinceMs) continue;
      if (repoRoot && !samePath(notice.repoRoot, repoRoot)) continue;
      out.push(notice);
    } catch {
      // Skip a torn line; later lines are still valid.
    }
  }
  return out;
}

function lockFileShas(repoRoot) {
  const lock = readHubLockAt(hubLockPath(repoRoot));
  /** @type {Record<string, { sha: string, hub: string }>} */
  const out = {};
  for (const [matRel, entry] of Object.entries(lock?.files || {})) {
    out[matRel] = { sha: String(entry?.sha256 ?? ''), hub: String(entry?.hub ?? '') };
  }
  return out;
}

function describeLockDiff(before, after) {
  const added = Object.keys(after).filter((rel) => !(rel in before));
  const removed = Object.keys(before).filter((rel) => !(rel in after));
  const changed = Object.keys(after).filter((rel) => rel in before && before[rel].sha !== after[rel].sha);
  if (added.length + removed.length + changed.length === 0) return null;
  const hubs = [...new Set([...added, ...changed].map((rel) => after[rel].hub).concat(removed.map((rel) => before[rel].hub)))].filter(Boolean);
  const parts = [];
  if (changed.length > 0) parts.push(`${changed.length} changed`);
  if (added.length > 0) parts.push(`${added.length} added`);
  if (removed.length > 0) parts.push(`${removed.length} removed`);
  const names = [...changed, ...added, ...removed].map((rel) => rel.replace(/^hub\/[^/]+\//, '')).slice(0, 3);
  const more = changed.length + added.length + removed.length - names.length;
  return oneLine(
    `rulebook: rules updated here · ${parts.join(', ')}${hubs.length > 0 ? ` from ${hubs.join(', ')}` : ''} · ${names.join(', ')}${more > 0 ? ` +${more} more` : ''}`,
  );
}

function pruneOldTerminalStates(env, nowMs) {
  const dir = path.join(noticesDir(env), 'terminals');
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (nowMs - fs.statSync(file).mtimeMs > TERMINAL_STATE_MAX_AGE_MS) fs.unlinkSync(file);
    }
  } catch {
    // Nothing to prune.
  }
}

/**
 * Return the lines this terminal has not shown yet, and move its cursor past them.
 *
 * Three sources, all local:
 * 1. journal notices published for this repository since the terminal's cursor;
 * 2. a change in the hub rule files this checkout holds (a pull, a merge, a sync elsewhere);
 * 3. hub configuration that differs from the streaming standard, once per distinct finding set.
 *
 * The first call for a terminal sets its starting point and reports only source 3.
 *
 * @param {TerminalNoticeRequest} request
 * @returns {TerminalNoticeResult}
 */
export function collectTerminalNotices({
  repoRoot,
  terminalId = defaultTerminalId(),
  channel = 'user',
  env = process.env,
  nowMs = Date.now(),
}) {
  if (!repoRoot) return { lines: [], notices: [] };
  const file = terminalStatePath(terminalId, channel, repoRoot, env);
  const watermarkMs = mtimeOf(file);
  if (watermarkMs > 0 && !noticeSourcesChangedSince(watermarkMs, repoRoot, env)) {
    return { lines: [], notices: [] };
  }
  const prev = readJsonFile(file, null);
  const sameRepo = Boolean(prev);
  const currentShas = lockFileShas(repoRoot);

  /** @type {string[]} */
  const lines = [];
  /** @type {HubNotice[]} */
  const notices = [];
  // The cursor is the newest journal time this terminal has handled, plus the notices at that time.
  let cursorMs = 0;
  /** @type {string[]} */
  let seenIds = [];

  if (sameRepo) {
    cursorMs = Number(prev.cursorMs) || 0;
    seenIds = Array.isArray(prev.seenIds) ? prev.seenIds.map(String) : [];
    for (const notice of readHubNotices({ sinceMs: cursorMs, seenIds, repoRoot, env })) {
      notices.push(notice);
      lines.push(notice.text);
      if (notice.atMs > cursorMs) {
        cursorMs = notice.atMs;
        seenIds = [];
      }
      seenIds.push(notice.id);
    }
    // A "pulled here" notice already reports the same change of files.
    const diffLine = describeLockDiff(prev.lockShas || {}, currentShas);
    if (diffLine && !notices.some((notice) => notice.kind === 'local-pulled')) lines.push(diffLine);
  } else {
    // First look: everything the journal holds now is old news for this terminal.
    for (const notice of readHubNotices({ env })) {
      if (notice.atMs > cursorMs) {
        cursorMs = notice.atMs;
        seenIds = [];
      }
      if (notice.atMs === cursorMs) seenIds.push(notice.id);
    }
  }

  let guardFingerprint = sameRepo ? prev.guardFingerprint || '' : '';
  try {
    const audit = auditHubSourceConfig({ repoRoot, env });
    const fingerprint = audit.findings.map((finding) => `${finding.code}:${finding.hub}`).sort().join('|');
    if (fingerprint && fingerprint !== guardFingerprint && audit.policy.streamOnly) {
      const errors = audit.findings.filter((finding) => finding.severity === 'error').length;
      lines.push(
        oneLine(
          `rulebook: hub config here differs from the standard · ${audit.findings.length} finding${audit.findings.length === 1 ? '' : 's'}${errors > 0 ? `, ${errors} ignored by the engine` : ''} · run rulebook hub doctor --fix`,
        ),
      );
    }
    guardFingerprint = fingerprint;
  } catch {
    // The guard is advisory here.
  }

  const next = { repoRoot, cursorMs, seenIds, lockShas: currentShas, guardFingerprint, updatedAtMs: nowMs };
  const unchanged =
    sameRepo &&
    notices.length === 0 &&
    prev.cursorMs === next.cursorMs &&
    prev.guardFingerprint === next.guardFingerprint &&
    JSON.stringify(prev.lockShas || {}) === JSON.stringify(currentShas);
  try {
    if (!unchanged) {
      writeJsonFileAtomic(file, next);
      if (!prev) pruneOldTerminalStates(env, nowMs);
    }
    // The watermark is the moment this look began, not the moment it was saved: a notice that
    // arrives in between is newer than the watermark, so the next look still finds it.
    const stamp = new Date(nowMs);
    fs.utimesSync(file, stamp, stamp);
  } catch {
    // A read-only home only means the same line may show twice.
  }
  return { lines, notices };
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {PendingCheckState}
 */
export function readPendingCheckState(env = process.env) {
  const raw = readJsonFile(pendingStatePath(env), null);
  return {
    nextCheckAtMs: Number(raw?.nextCheckAtMs) || 0,
    hubs: raw?.hubs && typeof raw.hubs === 'object' ? raw.hubs : {},
    rate: {
      remaining: typeof raw?.rate?.remaining === 'number' ? raw.rate.remaining : null,
      resetAtMs: typeof raw?.rate?.resetAtMs === 'number' ? raw.rate.resetAtMs : null,
      backoffUntilMs: Number(raw?.rate?.backoffUntilMs) || 0,
    },
  };
}

/**
 * @param {PendingCheckState} state
 * @param {NodeJS.ProcessEnv} [env]
 */
export function writePendingCheckState(state, env = process.env) {
  try {
    writeJsonFileAtomic(pendingStatePath(env), state);
  } catch {
    // Without the state file every process falls back to "check is due"; the lease still limits it to one.
  }
}

/**
 * Take the machine-wide lease for the remote check. Only one process holds it at a time;
 * a lease older than `ttlMs` is treated as abandoned.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ ttlMs?: number, nowMs?: number }} [options]
 * @returns {RefreshLease}
 */
export function acquireRefreshLease(env = process.env, { ttlMs = 10 * 60 * 1000, nowMs = Date.now() } = {}) {
  const file = path.join(noticesDir(env), 'refresh.lock');
  const release = () => {
    try {
      fs.unlinkSync(file);
    } catch {
      // Already gone.
    }
  };
  const tryCreate = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, expiresAtMs: nowMs + ttlMs }), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  if (tryCreate()) return { acquired: true, release };
  const held = readJsonFile(file, null);
  if (!held || Number(held.expiresAtMs) <= nowMs) {
    release();
    if (tryCreate()) return { acquired: true, release };
  }
  return { acquired: false, release: () => {} };
}
