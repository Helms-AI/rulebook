import test from 'node:test';
import assert from 'node:assert/strict';
import { validateLifecycle, checkRelationships, LIFECYCLE_FIELDS } from '../lib/governance.mjs';
import type { DependencyRule, Lifecycle } from '../lib/governance-contracts.d.mts';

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

test('wire field names and validation errors identify the exact rejected field',()=>{
  assert.deepEqual(LIFECYCLE_FIELDS,['owner','rationale','status','review_after','expires_at','requires','conflicts_with','supersedes']);
  for(const status of ['active','deprecated']) assert.deepEqual(validateLifecycle({status},'example'),[]);
  for(const field of ['owner','rationale','status']) {
    for(const invalid of [false,'']) assert.deepEqual(validateLifecycle({[field]:invalid},'example'),['example: invalid '+field]);
  }
  for(const field of ['review_after','expires_at']) {
    for(const invalid of [['2024-01-01'],'+012345-01','+012345-01-01','2024-02-31','2024-01-01T10:00:00Z',' 2024-01-01','2024-01-01 ']) {
      assert.deepEqual(validateLifecycle({[field]:invalid},'example'),['example: '+field+' must be a valid YYYY-MM-DD date']);
    }
  }
  for(const field of ['requires','conflicts_with','supersedes']) {
    for(const invalid of [false,['valid',1],['valid','no spaces']]) {
      assert.deepEqual(validateLifecycle({[field]:invalid},'example'),['example: '+field+' must list canonical rule IDs']);
    }
  }
});

test('due dates, expiry precedence and replacement notices attach to their source',()=>{
  const graph=[rule('old',{status:'deprecated',expires_at:'2026-01-01',review_after:'2025-01-01'}),
    rule('current',{supersedes:['old'],review_after:'2026-02-01'}),
    rule('future',{expires_at:'2026-12-01',review_after:'2026-11-01'})];
  assert.deepEqual(checkRelationships(graph,'2026-03-01').warnings,[
    'old.md: deprecated rule is still active','old.md: expired 2026-01-01, review before removal',
    'current.md: superseded rule old is still active','current.md: review due 2026-02-01',
  ]);
});
