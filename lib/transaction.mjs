// @ts-check
import fs from 'node:fs';
import path from 'node:path';
/** @import {Replacement, StoragePort, FileStorage, FileBody, FileChange} from './transaction-contracts.mts' */

/**
 * Each replace must be atomic for one key. Never overwrite a concurrent edit during recovery.
 * @template K,V
 * @param {StoragePort<K,V>} store
 * @param {readonly Replacement<K,V>[]} changes
 * @returns {void}
 */
export function applyReplacements(store, changes) {
  /** @type {Replacement<K,V>[]} */
  const applied = [];
  try {
    for (const change of changes) {
      const { key, before, after } = change;
      if (store.equal(before, after)) continue;
      if (!store.equal(before, store.read(key))) throw new Error('Concurrent edit before write: ' + String(key));
      store.replace(key, after);
      applied.push(change);
    }
    for (const { key, after } of applied) {
      if (!store.equal(after, store.read(key))) throw new Error('Verification failed: ' + String(key));
    }
  } catch (cause) {
    const failures = [];
    for (const { key, before, after } of applied.reverse()) {
      try {
        if (!store.equal(after, store.read(key))) throw new Error('Concurrent edit during recovery: ' + String(key));
        store.replace(key, before);
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) throw new AggregateError([cause, ...failures], 'Incomplete rollback: ' + failures.join(', '));
    throw cause;
  }
}

/** @param {ReadonlyMap<string, number>} modes @returns {FileStorage} */
function createFileStorage(modes) {
  return {
    read(file) {
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    },
    equal: (left, right) => left === right,
    replace(file, content) {
      if (content === null) {
        fs.unlinkSync(file);
        return;
      }
      const parent = path.dirname(file);
      fs.mkdirSync(parent, { recursive: true });
      const stage = fs.mkdtempSync(path.join(parent, '.rulebook-stage-'));
      const temp = path.join(stage, 'replacement');
      try {
        fs.writeFileSync(temp, content, 'utf8');
        const mode = modes.get(file);
        if (mode !== undefined) fs.chmodSync(temp, mode);
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    },
  };
}

/**
 * @param {ReadonlyMap<string, FileBody>} desired
 * @param {ReadonlyMap<string, FileBody>} originals
 * @returns {void}
 */
export function commitFiles(desired, originals) {
  /** @type {FileChange[]} */
  const changes = [];
  /** @type {Map<string, number>} */
  const modes = new Map();
  const fileStorage = createFileStorage(modes);
  for (const [key, after] of desired) {
    if (fs.existsSync(key)) modes.set(key, fs.statSync(key).mode & 0o777);
    const original = originals.get(key);
    const before = original === undefined ? fileStorage.read(key) : original;
    changes.push({ key, before, after });
  }
  applyReplacements(fileStorage, changes);
}
