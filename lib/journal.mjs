// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { applyReplacements, createFileStorage, prepareFileBatch } from './transaction.mjs';
/** @import {Journal, JournalLocation, RecoveryEntry, WriteObserver} from './journal-contracts.mjs' */
/** @import {FileBody, FileChange} from './transaction-contracts.mjs' */

/** @param {FileBody} body @returns {string} */
function fileDigest(body) {
  return body === null ? 'absent' : createHash('sha256').update(body).digest('hex');
}

/**
 * A checkout cannot supply a journal. Keep local recovery data in private user state.
 * @param {string} directory
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {JournalLocation}
 */
export function journalLocation(directory, env = process.env) {
  let ancestor = path.resolve(directory);
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const scope = path.join(fs.realpathSync(ancestor), path.relative(ancestor, path.resolve(directory)));
  const state = path.join(env['HOME'] || env['USERPROFILE'] || os.homedir(), '.local', 'state', 'rulebook', 'transactions');
  return { scope, file: path.join(state, fileDigest(scope) + '.json') };
}

/** @param {unknown} value @returns {value is RecoveryEntry} */
function isRecoveryEntry(value) {
  return typeof value === 'object' && value !== null &&
    'key' in value && typeof value.key === 'string' && path.isAbsolute(value.key) &&
    'before' in value && (typeof value.before === 'string' || value.before === null) &&
    'afterDigest' in value && typeof value.afterDigest === 'string' && /^(absent|[a-f0-9]{64})$/.test(value.afterDigest) &&
    'mode' in value && (value.mode === null || (typeof value.mode === 'number' &&
      Number.isInteger(value.mode) && value.mode >= 0 && value.mode <= 0o777));
}

/** @param {unknown} value @param {string} scope @returns {value is Journal} */
function isJournal(value, scope) {
  return typeof value === 'object' && value !== null && 'scope' in value && value.scope === scope &&
    'version' in value && (value.version === 1 || (value.version === 2 && 'encoding' in value && value.encoding === 'base64')) &&
    'id' in value && typeof value.id === 'string' && /^[0-9a-f-]{36}$/.test(value.id) &&
    'pid' in value && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0 &&
    'entries' in value && Array.isArray(value.entries) && value.entries.every(isRecoveryEntry);
}

/** @param {JournalLocation} location @returns {Journal} */
function readJournal({ scope, file }) {
  /** @type {unknown} */
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isJournal(data, scope)) throw new Error('Invalid recovery journal: ' + file);
  return data;
}

/** @param {string} file @param {Journal} journal @returns {void} */
function publishJournal(file, journal) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staging = path.join(dir, journal.id + '.tmp');
  const fd = fs.openSync(staging, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(journal));
    fs.fsyncSync(fd);
    // Linking publishes a complete record without overwriting another live writer.
    fs.linkSync(staging, file);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(staging);
  }
}

/** @param {number} pid @returns {boolean} */
function writerRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * Claim recovery for a specific journal generation. A second crash leaves a stale claim,
 * so a new worker follows the claim chain and takes the next exclusive link.
 * @param {JournalLocation} location
 * @param {Journal} original
 * @returns {string[]}
 */
function claimRecovery(location, original) {
  /** @type {string[]} */
  const claims = [];
  let owner = original;
  while (true) {
    if (writerRunning(owner.pid)) throw new Error('Rulebook transaction in progress: ' + location.scope);
    const file = location.file + '.' + owner.id;
    if (claims.includes(file)) throw new Error('Cyclic recovery claims: ' + location.file);
    claims.push(file);
    if (!fs.existsSync(file)) {
      publishJournal(file, { ...original, entries: [], id: randomUUID(), pid: process.pid });
      return claims;
    }
    owner = readJournal({ file, scope: location.scope });
  }
}

/**
 * @param {JournalLocation} location
 * @param {boolean} [check]
 * @returns {void}
 */
export function recoverFiles(location, check = false) {
  if (!fs.existsSync(location.file)) return;
  if (check) throw new Error('Pending Rulebook transaction. Run sync to recover: ' + location.scope);
  const journal = readJournal(location);
  const claims = claimRecovery(location, journal);
  try {
    if (readJournal(location).id !== journal.id) throw new Error('Transaction changed during recovery');
    /** @type {Map<string, number>} */
    const modes = new Map();
    const storage = createFileStorage(modes,journal.version === 2 ? journal.encoding : 'utf8');
    /** @type {FileChange[]} */
    const undo = [];
    for (const { key, before, afterDigest, mode } of [...journal.entries].reverse()) {
      const current = storage.read(key);
      if (current === before) continue;
      if (fileDigest(current) !== afterDigest) throw new Error('Concurrent edit during recovery: ' + key);
      if (mode !== null) modes.set(key, mode);
      undo.push({ key, before: current, after: before });
    }
    applyReplacements(storage, undo);
    fs.unlinkSync(location.file);
  } finally {
    for (const file of claims.reverse()) fs.rmSync(file, { force: true });
  }
}

/**
 * @param {JournalLocation} location
 * @param {ReadonlyMap<string, FileBody>} desired
 * @param {ReadonlyMap<string, FileBody>} originals
 * @param {WriteObserver} [onWrite]
 * @param {'utf8'|'base64'} [encoding]
 * @returns {void}
 */
export function commitDurably(location, desired, originals, onWrite, encoding='utf8') {
  const { changes, modes, fileStorage } = prepareFileBatch(desired, originals, encoding);
  const pending = changes.filter(change => change.before !== change.after);
  if (!pending.length) return;
  const entries = pending.map(({key, before, after}) => ({
    key, before, afterDigest: fileDigest(after), mode: modes.get(key) ?? null,
  }));
  const record = {scope:location.scope, id:randomUUID(), pid:process.pid, entries};
  publishJournal(location.file, encoding === 'base64'
    ? {...record,version:2,encoding}
    : {...record,version:1});
  try {
    applyReplacements(fileStorage, pending, onWrite);
  } catch (error) {
    if (!(error instanceof AggregateError)) fs.unlinkSync(location.file);
    throw error;
  }
  fs.unlinkSync(location.file);
}
