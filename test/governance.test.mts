import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLifecycle, checkRelationships } from '../lib/governance.mjs';
import type { DependencyRule, Lifecycle } from '../lib/governance-contracts.mts';

function rule(slug: string, frontmatter: Lifecycle = {}): DependencyRule {
  return { slug, frontmatter, sourcePath: slug + '.md' };
}

test('lifecycle fields validate calendar dates, attribution, and ID lists', () => {
  assert.deepEqual(validateLifecycle({ owner: 'Team', status: 'active', rationale: 'Required',
    expires_at: '2028-02-29', requires: ['abc-1'] }, 'test'), []);
  for (const input of [{ owner: '  ' }, { rationale: '' }, { review_after: '2027-02-29' },
    { expires_at: 'April' }, { expires_at: '2027-13-22' }, { supersedes: [] }, { conflicts_with: ['not valid'] }]) {
    assert.equal(validateLifecycle(input, 'test').length, 1);
  }
});

test('resolved graph enforces conflicts, missing references, and cycles only once', () => {
  const rules = [rule('a', { requires: ['b'] }), rule('b', { requires: ['a'] }),
    rule('c', { requires: ['missing'], conflicts_with: ['a', 'inactive'] })];
  const { errors } = checkRelationships(rules);
  assert.equal(errors.length, 3);
  assert.match(errors.join(' '), /cyclic requires/);
  assert.match(errors.join(' '), /missing required rule/);
  assert.match(errors.join(' '), /conflicts with active/);
  assert.deepEqual(checkRelationships([rule('a'), rule('b', { requires: ['a'] })]).errors, []);
});

test('calendar advisories never automatically remove a rule', () => {
  const today = '2026-12-13';
  const { errors, warnings } = checkRelationships([
    rule('a', { status: 'deprecated', review_after: today }),
    rule('b', { expires_at: today, supersedes: ['a', 'absent'] }),
    rule('c', { review_after: '2028-01-01', expires_at: '2030-01-01' }),
  ], today);
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 4);
});

test('a chain of 25,000 prerequisites validates without recursive stack growth', () => {
  const rules = Array.from({ length: 25000 }, (_, i) =>
    rule(String(i), i === 24999 ? {} : { requires: [String(i + 1)] }));
  assert.deepEqual(checkRelationships(rules), { errors: [], warnings: [] });
});
