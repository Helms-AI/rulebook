import assert from 'node:assert/strict';
import test from 'node:test';
import { assessImpact, createStrategies, simulate } from '../lib/simulation.mts';
import type { Mode, Rule, Scenario, WorkspacePlan } from '../lib/simulation.mts';

function rule(mode: Mode): Rule {
  return { slug: mode, originHub: 'shared', locked: false, body: '🍎', relPath: 'hub/shared/' + mode + '.md',
    sourcePath: '.rules/hub/shared/' + mode + '.md', frontmatter: { mode } };
}
const always = rule('always');
const manual = rule('manual');
const glob: Rule = { ...rule('glob'), frontmatter: { mode: 'glob', paths: ['./src/**/*.{ts,tsx}'] } };
const topic: Rule = { ...rule('on-demand'), frontmatter: { mode: 'on-demand', description: 'Database migrations' } };
const rules = [always, manual, glob, topic];
const scenario: Scenario = { harness: 'codex', files: ['src/view.tsx'], task: 'DATABASE schema', requested: [] };
const plan: WorkspacePlan = {
  enabled: ['codex', 'claude', 'cursor'], errors: [], rules, overrides: [], inventory: rules,
  destinations: new Map(rules.map(r => [r.relPath, r === always ? ['AGENTS.md'] : ['AGENTS.md#modular-rules-index']])),
  projections: new Map([['AGENTS.md', { harness: 'shared' }]]),
};

test('only matched rule bodies enter the estimate', () => {
  const result = simulate(plan, scenario);
  assert.deepEqual(result.rules.map(r => r.relevance), ['included', 'excluded', 'included', 'candidate']);
  assert.equal(result.includedBodyBytes, 8);
  assert.equal(result.estimatedBodyTokens, 2);
  assert.equal(result.rules[2]?.reason, 'path matches ./src/**/*.{ts,tsx}');
  const explicit = simulate(plan, { ...scenario, task: '', requested: ['manual'], files: ['docs/index.md'] });
  assert.deepEqual(explicit.rules.map(r => r.relevance), ['included', 'included', 'excluded', 'excluded']);
  const custom = createStrategies({ matches: () => false });
  assert.equal(simulate(plan, scenario, custom).rules[2]?.relevance, 'excluded');
});

test('disabled, untargeted and unsupported rules stay out of the budget', () => {
  const disabled = simulate(plan, { ...scenario, harness: 'unknown' });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.includedBodyBytes, 0);
  const other: Rule = { ...always, frontmatter: { mode: 'always', harnesses: ['copilot'] } };
  assert.equal(simulate({ ...plan, rules: [other] }, scenario).rules[0]?.reason, 'different harness');
  assert.equal(simulate({ ...plan, destinations: new Map() }, scenario).includedBodyBytes, 0);
  assert.equal(simulate({ ...plan, rules: [rule('glob'), rule('on-demand')] }, scenario).includedBodyBytes, 0);
  assert.equal(simulate(plan, { ...scenario, harness: 'cursor' }).includedBodyBytes, 0);
});

test('a seventh harness can use its own projection and applicability strategy', () => {
  const synthetic: WorkspacePlan = {
    ...plan, enabled: ['fixture'], rules: [always], projections: new Map([['notes', { harness: 'fixture' }]]),
    destinations: new Map([[always.relPath, ['notes']]]),
  };
  const request = { ...scenario, harness: 'fixture' };
  assert.equal(simulate(synthetic, request).includedBodyBytes, 4);
  assert.equal(simulate(synthetic, request, { ...createStrategies(),
    always: () => ({ relevance: 'excluded', reason: 'fixture disabled' }),
  }).includedBodyBytes, 0);
});

test('impact uses local snapshots, respects overrides, and keeps workspace failures visible', () => {
  const report = assessImpact({ hub: 'shared', rule: 'always' }, ['z', 'a', 'z', 'gone'], root => {
    if (root === 'gone') throw new Error('missing workspace');
    if (root === 'a') return plan;
    return { ...plan, rules: [], destinations: new Map(),
      overrides: [{ overridden: always.sourcePath, by: 'local', reason: 'explicit' }] };
  });
  assert.equal(report.ok, false);
  assert.equal(report.scanned, 3);
  assert.deepEqual(report.workspaces[0]?.rules[0]?.harnesses, ['codex', 'claude']);
  assert.deepEqual(report.workspaces[1]?.errors, ['missing workspace']);
  assert.equal(report.workspaces[2]?.rules[0]?.replacedBy, 'local');
  assert.deepEqual(report.workspaces[2]?.rules[0]?.projections, []);
  assert.deepEqual(assessImpact({ hub: 'other' }, ['a'], () => plan).workspaces, []);
  assert.equal(assessImpact({ hub: 'shared' }, ['a'], () => plan).workspaces[0]?.rules.length, 4);
  assert.equal(assessImpact({ hub: 'shared' }, ['a'], () => { throw 'unavailable'; }).ok, false);
  assert.throws(() => assessImpact({ hub: ' ' }, [], () => plan), /required/);
});
