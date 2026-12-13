import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getCrossProviderMatrix, listDocs, loadReferenceDocs, MATRIX_TOPICS, readDoc, searchDocs } from '../lib/docs.mjs';

test('reference index and provider metadata support independent directories', t => {
  const referencesDir = mkdtempSync(join(tmpdir(), 'reference-'));
  t.after(() => rmSync(referencesDir, { recursive: true, force: true }));
  const scope = { referencesDir };
  assert.deepEqual(loadReferenceDocs(join(referencesDir, 'missing')), []);
  mkdirSync(join(referencesDir, 'alt'));
  writeFileSync(join(referencesDir, '.skip.md'), 'noise');
  writeFileSync(join(referencesDir, 'ignore.txt'), 'noise');
  writeFileSync(join(referencesDir, 'index.md'), 'Index');
  writeFileSync(join(referencesDir, 'alt', 'one.md'), '---\ntitle: Apples\nsummary: Fruit\ntags: [pear]\nsources: [manual]\nverified: current\n---\nPreface\n\nApples ' + 'x'.repeat(400) + '\n\nEnd');
  writeFileSync(join(referencesDir, 'alt', 'two.md'), '---\nprovider: alt\ntopic: renamed\n---\n');
  assert.equal(listDocs(scope).length, 3);
  assert.equal(listDocs({ ...scope, provider: 'alt' }).length, 2);
  assert.equal(readDoc({ ...scope, topic: 'index' })?.content, 'Index');
  assert.equal(readDoc({ ...scope, provider: 'cross-provider' })?.uri, 'rulebook://docs/index');
  assert.equal(readDoc({ ...scope, provider: 'alt', topic: 'one' })?.verified, 'current');
  assert.deepEqual(readDoc({ ...scope, uri: 'rulebook://docs/alt/one' })?.sources, ['manual']);
  assert.equal(readDoc(scope), null);
  assert.equal(readDoc({ ...scope, topic: 'missing', provider: 'alt' }), null);
  assert.deepEqual(searchDocs(null), []);
  assert.deepEqual(searchDocs('alt', scope), []);
  for (const query of [' ', 'a', 'absent']) assert.deepEqual(searchDocs(query, scope), []);
  const hits = searchDocs('apples', { ...scope, provider: 'alt' });
  assert.equal(hits[0]?.snippet, 'Apples ' + 'x'.repeat(350) + '...');
  assert.equal(hits[0]?.score, 26.5);
  assert.equal(searchDocs('fruit', scope)[0]?.score, 16);
  assert.equal(searchDocs('pear', scope)[0]?.score, 6);
  assert.equal(searchDocs('renamed', scope)[0]?.snippet, '');
  writeFileSync(join(referencesDir, 'alt', 'z.md'), 'shared');
  writeFileSync(join(referencesDir, 'alt', 'a.md'), 'shared');
  assert.deepEqual(searchDocs('shared', scope).map(hit => hit.topic), ['a', 'z']);
  assert.equal(searchDocs('index apples', { ...scope, limit: 0 }).length, 1);
});

test('matrix maps all documented topics and ignores inherited property names', () => {
  const data = getCrossProviderMatrix();
  assert.ok(data && 'matrix' in data);
  assert.deepEqual(data.topics, MATRIX_TOPICS);
  assert.deepEqual(getCrossProviderMatrix('overview'), data);
  assert.deepEqual(getCrossProviderMatrix('all'), data);
  for (const topic of MATRIX_TOPICS) {
    assert.equal(getCrossProviderMatrix(' ' + topic.toUpperCase()), data.matrix[topic]);
    assert.equal(data.matrix[topic].topic, topic);
  }
  for (const invalid of ['constructor', '__proto__', 'absent']) assert.equal(getCrossProviderMatrix(invalid), null);
});
