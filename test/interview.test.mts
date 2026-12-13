import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOptimizationQuestions } from '../lib/optimizers/interview.mjs';
import type { OptimizationAction, SemanticReviewPacket } from '../lib/optimizers/types.mjs';
import type { ApplySpec } from '../lib/optimizers/contracts.d.mts';

function action(code: string, applySpec: ApplySpec|null=null): OptimizationAction {
  return {
    id: code, code, scope: 'global', domain: 'rules', severity: 'info', risk: 'medium', confidence: 'high',
    title: 'Sample', summary: 'Consider changes', targetPath: null, estimatedBytesSaved: 0,
    estimatedTokensSaved: 0, autoFixable: Boolean(applySpec),
    applySpec,
  };
}

test('interview routes only eligible findings and only attaches authorized choices to each question', () => {
  assert.deepEqual(buildOptimizationQuestions({}), []);
  const pack = action('hub_pack_in_include', {scope:'global',kind:'fix_hub_pack_in_include',payload:{includeEntry:'example', hubName: 'public', packName: 'extended', availablePacks: ['base','engineering-standards'] }});
  const questions = buildOptimizationQuestions({actions: [
    pack, {...pack, scope:'project'}, action('cross_scope_duplicate_sections'),
    {...action('cross_scope_duplicate_rule', {scope:'global',kind:'remove_canonical_rule',payload:{relPath:'guide.md'}}), targetPath:'abc/guide.md', estimatedTokensSaved: 27},
    action('intra_scope_duplicate_sections', {scope:'global',kind:'extract_shared_section',payload:{
      sharedRuleName: 'shared.md', heading: 'Common', sectionBodyHash: '123', sharedBlock: 'rule',
      mode: 'always', priority: 10, harnesses: ['codex'], sourceFiles: [],
    }}),
    action('cross_hub_duplicate_rules', {scope:'global',kind:'refactor_hub_inheritance',payload:{ childHubDir:'child', parentHubDir:'parent', childHubName:'team', parentHubName:'org' }}),
    action('harness_discovery_mismatch', {scope:'global',kind:'align_project_harnesses',payload:{harnesses:['codex','claude']}}),
  ]});
  assert.deepEqual(questions.map(q => q.conflictCode), ['global_hub_pack_scope','cross_scope_duplicate_resolution',
    'intra_scope_shared_section','cross_hub_inheritance_choice','harness_alignment_choice']);
  assert.deepEqual(questions[0]?.options[0]?.toolCall, {tool:'hub_subscribe', arguments: {
    scope: 'global', hub_name:'public', packs:['engineering-standards'], include:[], replace:false,
  }});
  assert.deepEqual(questions[0]?.options[2]?.toolCall?.arguments, {scope:'global', action:'unsubscribe', hub_name:'public'});
  assert.deepEqual(questions[1]?.options[0]?.actionIds, ['cross_scope_duplicate_rule']);
  assert.match(questions[1]?.question ?? '', /Sample, guide.md.*27 duplicate/);
  assert.match(questions[2]?.options[0]?.label ?? '', /shared.md.*codex/);
  assert.match(questions[3]?.question ?? '', /team.*org/);
  assert.deepEqual(questions[3]?.options[0]?.actionIds, ['cross_hub_duplicate_rules']);
  assert.match(questions[4]?.question ?? '', /codex, claude/);
});

test('interview retains manual fallback choices without optional apply payloads', () => {
  const questions = buildOptimizationQuestions({ actions: [
    action('hub_pack_in_include'), action('hub_pack_in_include', {scope:'global',kind:'fix_hub_pack_in_include',payload:{includeEntry:'example',hubName:'default',packName:'base',availablePacks:['base']}}),
    action('cross_scope_duplicate_rule'), action('intra_scope_duplicate_sections'),
    action('cross_hub_duplicate_rules'), action('harness_discovery_mismatch'),
  ]});
  assert.equal(questions.length, 6);
  const [mismatch] = buildOptimizationQuestions({actions:[action('harness_discovery_mismatch', {scope:'global',kind:'extract_shared_section',payload:{
    sharedRuleName:'shared.md', heading:'Title', sectionBodyHash:'123', sharedBlock:'sample',
    mode:'always', priority:10, harnesses:null, sourceFiles:[],
  }})]});
  assert.match(mismatch?.question ?? '', /\[\]/);
  assert.equal(questions[0]?.options.length, 2);
  assert.match(questions[1]?.options[0]?.label ?? '', /Recommended/);
  assert.equal(questions[2]?.options.length, 2);
  assert.match(questions[3]?.question ?? '', /shared-section.md/);
  assert.deepEqual(questions[4]?.options[0]?.actionIds, []);
  assert.match(questions[5]?.question ?? '', /\[\]/);
});

test('policy interview derives independent variants and rejects unrelated suggestions', () => {
  const packet: SemanticReviewPacket = {
    id:'policy', kind:'graduate_prose_to_policy', domain:'policies', title:'Review', promptHint:'', candidateFiles:[],
    similarityScore:null, estimatedTokensAtStake:10, excerpts:[], suggestedTool:'policy_manage',
  };
  const semanticPackets: SemanticReviewPacket[] = [packet, {...packet, suggestedArgs:{scope:'project'}}, {
    ...packet, excerpts:['review'], suggestedArgs: { action:'upsert', scope:'project', id:'demo',
      rules:[{kind:'command', pattern:['demo'], decision:'forbidden', justification:'sample'}] },
  }];
  const questions = buildOptimizationQuestions({semanticPackets});
  for (const question of questions.slice(0,2)) {
    assert.deepEqual(question.options.slice(0,2).map(option => option.toolCall), [null,null]);
  }
  assert.deepEqual(questions[2]?.options.slice(0,2).map(option => {
    const call = option.toolCall;
    return call?.tool === 'policy_manage' && call.arguments.rules[0]?.decision;
  }), ['forbidden','prompt']);
});
