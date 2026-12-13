import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyReplacements, commitFiles } from '../lib/transaction.mjs';
import type { Replacement, StoragePort } from '../lib/transaction-contracts.d.mts';

const changes: Replacement<number, string>[] = [0, 1, 2, 3].map(key => ({ key, before: 'original', after: 'new' }));
test('every injected failure rolls back earlier replacements in reverse order', () => {
  for (const failure of changes) {
    const values = new Map(changes.map(change => [change.key, change.before]));
    const restored: number[] = [];
    const store: StoragePort<number, string> = {
      read: key => values.get(key) ?? '',
      equal: Object.is,
      replace(key, value) {
        if (failure.key === key) throw new Error('injected failure');
        if (value === 'original') restored.push(key);
        values.set(key, value);
      },
    };
    assert.throws(() => applyReplacements(store, changes), /injected failure/);
    assert.deepEqual(restored, changes.slice(0, failure.key).reverse().map(change => change.key));
    assert.deepEqual([...values.values()], changes.map(change => change.before));
  }
});

test('verification and recovery respect concurrent edits', () => {
  const values = new Map(changes.map(change => [change.key, change.before]));
  const store: StoragePort<number, string> = {
    read: key => values.get(key) ?? '',
    equal: Object.is,
    replace(key, value) {
      values.set(key, value);
      if (key === 3 && value === 'new') values.set(0, 'concurrent edit');
    },
  };
  assert.throws(() => applyReplacements(store, changes), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.match(String(error.errors[0]), /Verification failed/);
    assert.match(error.message, /Concurrent edit during recovery/);
    return true;
  });
  assert.equal(values.get(0), 'concurrent edit');
  assert.equal(values.get(1), 'original');
  assert.throws(() => applyReplacements(store, changes), /Concurrent edit before write/);
});

test('filesystem batch preserves mode, skips equal content and removes staging files', t => {
  const root = mkdtempSync(join(tmpdir(), 'rb-transaction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'document');
  assert.equal(existsSync(file), false);
  commitFiles(new Map([[file, 'before']]), new Map());
  chmodSync(file, 0o600);
  const original = statSync(file);
  commitFiles(new Map([[file, 'before']]), new Map());
  assert.equal(statSync(file).ino, original.ino);
  commitFiles(new Map([[file, 'after']]), new Map([[file, 'before']]));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(root), ['document']);
  const blocked = join(file, 'child');
  const created = join(root, 'new');
  assert.throws(() => commitFiles(new Map([[created, 'a'], [file, 'next'], [blocked, 'b']]), new Map()));
  assert.equal(readFileSync(file, 'utf8'), 'after');
  assert.deepEqual(readdirSync(root), ['document']);
  const invalid = join(root, 'new', 'invalid');
  assert.throws(() => commitFiles(new Map([[file, null], [created, 'block'], [invalid, 'b']]), new Map()));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), 'after');
  commitFiles(new Map([[file, null]]), new Map());
  assert.deepEqual(readdirSync(root), []);
});
