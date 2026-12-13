import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {Policy,Permissions} from '../lib/policy-contracts.mjs';
import {compileCodexStarlarkPolicy, computeClaudeSettingsPermissions, evaluateCommandAgainstPolicies,
  evaluateNetworkAgainstPolicies, evaluateFileWriteAgainstPolicies, loadCanonicalPolicies,
  mergeClaudeSettingsPermissions, parseStarlarkPolicy, planPolicyProjections, removePolicy,
  splitCompoundShellCommands, upsertPolicy, validatePolicyDocument} from '../lib/policy.mjs';

const sample:Policy = {id:'demo',rules:[
  {kind:'command',pattern:['format',['one','two']],decision:'prompt',match:['format two'],not_match:['format three'],justification:'confirm'},
  {kind:'network',host:'*.example.org',protocol:'https',decision:'deny',justification:'offline'},
  {kind:'host_executable',name:'format',paths:['/bin/format']},
]};

test('Starlark preserves typed policies and diagnoses unrecognized decisions',()=>{
  const text = compileCodexStarlarkPolicy(sample,'demo.json');
  assert.deepEqual(parseStarlarkPolicy(text),{ok:true,errors:[],rules:sample.rules});
  const result = parseStarlarkPolicy("prefix_rule network_rule(decision='other') prefix_rule(decision='other')");
  assert.equal(result.errors.length,3);
  assert.deepEqual(parseStarlarkPolicy("other(a=True) prefix_rule(pattern=['a'], justification='ok\\n\\t', extra=[False, True, None, literal])").rules,
    [{kind:'command',pattern:['a'],decision:'allow',justification:'ok\n\t'}]);
  assert.deepEqual(splitCompoundShellCommands(['sh','-c','format one && format three']),[['format','one'],['format','three']]);
  assert.equal(evaluateCommandAgainstPolicies('format one',[sample]).decision,'prompt');
  assert.equal(evaluateNetworkAgainstPolicies('https://assets.example.org',[sample]).decision,'deny');
  assert.equal(evaluateNetworkAgainstPolicies('http://assets.example.org',[sample]).decision,'default');
  assert.equal(evaluateNetworkAgainstPolicies('example.com',[sample]).decision,'default');
});

test('policy decoder rejects invalid fields with diagnostics',()=>{
  for (const doc of [null,[],{}, {id:'Demo',rules:[]}, ...[
    {version:3},{locked:0},{description:[]},{harnesses:[]},{harnesses:['missing']},
  ].map(fields=>({...sample,...fields}))]) assert.equal(validatePolicyDocument(doc).ok,false);
  for (const rule of [null,{}, {kind:'command',pattern:[]},
    ...[[''],[null],[[]],[[1]]].map(pattern=>({kind:'command',pattern})),
    ...[{match:42},{not_match:true},{match:['incorrect']},{not_match:['demo']},{decision:'bad'},{justification:1}]
      .map(fields=>({kind:'command',pattern:['demo'],...fields})),
    {kind:'network',host:'',decision:'invalid',protocol:42},{kind:'host_executable',name:'',paths:[5]},
    {kind:'file_write',paths:[''],decision:'invalid'},{kind:'file_write',paths:['test'],decision:['allow']},
  ]) {
    const result = validatePolicyDocument({id:'bad',rules:[rule]});
    assert.equal(result.ok,false,JSON.stringify(rule));
    assert.match(result.errors.join(' '),/#rules\[0\]/);
  }
  assert.equal(validatePolicyDocument(sample).ok,true);
});

test('file decisions retain the strictest match and normalize paths',()=>{
  const policy:Policy = {id:'local',rules:[
    {kind:'file_write',paths:['*'],decision:'allow'},
    {kind:'file_write',paths:['reports/**'],decision:'prompt'},
    {kind:'file_write',paths:['*.csv'],decision:'deny'},
  ]};
  assert.equal(evaluateFileWriteAgainstPolicies('reports/note',[policy]).decision,'prompt');
  assert.equal(evaluateFileWriteAgainstPolicies('reports/data.csv',[policy]).decision,'deny');
  assert.equal(evaluateFileWriteAgainstPolicies('notes.txt',[policy]).decision,'allow');
  assert.equal(evaluateFileWriteAgainstPolicies('demo.key',[policy]).decision,'forbidden');
});

test('settings merge preserves unrelated settings and rejects malformed permissions',()=>{
  const desired = computeClaudeSettingsPermissions([sample]);
  assert.deepEqual(desired,{allow:[],ask:['Bash(format one*)','Bash(format two*)'],deny:[]});
  for (const raw of ['{','null','[]','{"permissions":false}','{"permissions":{"deny":[0]}}']) {
    assert.equal(mergeClaudeSettingsPermissions(raw,desired).ok,false);
  }
  const empty:Permissions = {allow:[],ask:[],deny:[]};
  const raw = JSON.stringify({theme:'light',permissions:{allow:['mine'],ask:['previous'],other:true}});
  const result = mergeClaudeSettingsPermissions(raw,desired,{ask:['previous']});
  assert.ok(result.ok && !result.skipWrite);
  assert.deepEqual(JSON.parse(result.content),{theme:'light',permissions:{allow:['mine'],ask:desired.ask,other:true}});
  const cleared = mergeClaudeSettingsPermissions(JSON.stringify({permissions:desired}),empty,desired);
  assert.ok(cleared.ok && !cleared.skipWrite);
  assert.equal(cleared.content,'{}\n');
});

test('policy storage, override checks and projection planning preserve valid siblings',t=>{
  const repoRoot = fs.mkdtempSync(join(tmpdir(),'rb-policy-'));
  t.after(()=>fs.rmSync(repoRoot,{recursive:true,force:true}));
  assert.throws(()=>loadCanonicalPolicies(),/directory/);
  const request = {...sample,repoRoot,rules:[...sample.rules,...sample.rules]};
  const created = upsertPolicy(request);
  assert.ok(created.ok && created.autoOptimized?.length);
  const updated = upsertPolicy(request);
  assert.ok(updated.ok && updated.action === 'updated');
  assert.equal(upsertPolicy({repoRoot,id:'bad'}).ok,false);
  const dir = join(repoRoot,'.rules','hub','team','policies','nested');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(join(dir,'locked.json'),JSON.stringify({...sample,locked:true}));
  fs.writeFileSync(join(dir,'oops.json'),'{');
  fs.writeFileSync(join(dir,'other.json'),'{}');
  fs.writeFileSync(join(dir,'.ignored.json'),'{');
  const loaded = loadCanonicalPolicies({repoRoot});
  assert.equal(loaded.policies.length,1);
  assert.equal(loaded.policies[0]?.originHub,'team');
  assert.match(loaded.errors.join(' '),/locked_rule_override_attempt/);
  assert.match(loaded.errors.join(' '),/failed to parse/);
  assert.doesNotMatch(loaded.errors.join(' '),/ignored/);
  const options = {root:repoRoot,enabled:['claude','codex'],policies:loaded.policies};
  assert.equal(planPolicyProjections(options).projections.size,2);
  fs.mkdirSync(join(repoRoot,'.claude'));
  fs.writeFileSync(join(repoRoot,'.claude','settings.json'),'{');
  assert.equal(planPolicyProjections(options).errors.length,1);
  assert.equal(removePolicy(sample.id,{repoRoot}).ok,true);
  assert.equal(removePolicy(sample.id,{repoRoot}).ok,false);
});

test('removing a policy leaves pre-existing duplicate permissions untouched',()=>{
  const original = {permissions:{ask:['mine']}};
  const merged = mergeClaudeSettingsPermissions(JSON.stringify(original),{allow:[],ask:['mine','managed'],deny:[]});
  assert.ok(merged.ok && !merged.skipWrite);
  assert.deepEqual(merged.managedEntries.ask,['managed']);
  const removed = mergeClaudeSettingsPermissions(merged.content,{allow:[],ask:[],deny:[]},merged.managedEntries);
  assert.ok(removed.ok && !removed.skipWrite);
  assert.deepEqual(JSON.parse(removed.content),original);
});

test('shell parsing respects quotes, empty segments, wrapper flags and recursion limits',()=>{
  for(const input of ['', '   ', [], '""', '&& ;']) assert.deepEqual(splitCompoundShellCommands(input),[]);
  assert.deepEqual(splitCompoundShellCommands(['']),[['']]);
  assert.deepEqual(splitCompoundShellCommands(['bash']),[['bash']]);
  assert.deepEqual(splitCompoundShellCommands(['sh','-x','a && b']),[['sh','-x','a && b']]);
  assert.deepEqual(splitCompoundShellCommands('zsh -lc "one && two" ; dash -x three'),[['one'],['two'],['dash','-x','three']]);
  assert.deepEqual(splitCompoundShellCommands('sh -c "a && b"',5),[['sh','-c','a && b']]);
  assert.deepEqual(splitCompoundShellCommands([],5),[]);
});

test('Starlark defaults are inspectable before validation',()=>{
  const parsed=parseStarlarkPolicy("prefix_rule(pattern=True) network_rule(justification='ask\\!') host_executable()");
  assert.deepEqual(parsed.rules,[
    {kind:'command',pattern:[],decision:'allow'},
    {kind:'network',host:'',protocol:'any',decision:'prompt',justification:'ask!'},
    {kind:'host_executable',name:'',paths:[]},
  ]);
  assert.equal(validatePolicyDocument({id:'invalid',rules:parsed.rules}).ok,false);
});

test('policy evaluation falls back by rule kind and skips empty targets',()=>{
  const policy:Policy={id:'defaults',rules:[
    {kind:'command',pattern:[]},{kind:'command',pattern:['tool']},
    {kind:'network',host:''},{kind:'network',host:'*',decision:'invalid'},
    {kind:'file_write',paths:['','README.md'],decision:'invalid'},
  ]};
  assert.equal(evaluateCommandAgainstPolicies('tool',[policy]).decision,'allow');
  assert.equal(evaluateNetworkAgainstPolicies('host',[{id:'default',rules:[{kind:'network',host:'*'}]}]).decision,'allow');
  assert.equal(evaluateNetworkAgainstPolicies('',[policy]).matched,false);
  assert.equal(evaluateNetworkAgainstPolicies('example.org',[policy]).decision,'prompt');
  assert.equal(evaluateFileWriteAgainstPolicies('README.md',[policy]).decision,'prompt');
  assert.equal(evaluateFileWriteAgainstPolicies('',[policy]).matches[0]?.policyId,'rulebook-file-write-clean');
});

test('static prefixes respect exclusions and the expansion limit',()=>{
  const variants=Array.from({length:16},(_,i)=>String(i));
  const rules:Policy['rules']=[
    {kind:'command',pattern:['tool','*','extra'],decision:'prompt'},
    {kind:'command',pattern:['limited'],not_match:['limited write'],decision:'allow'},
    {kind:'command',pattern:['large',[...variants,'overflow']],decision:'allow'},
    {kind:'command',pattern:['exact',variants],decision:'deny'},
  ];
  assert.deepEqual(computeClaudeSettingsPermissions([{id:'bounds',rules}]),{
    allow:[],ask:['Bash(tool*)'],deny:variants.map(x=>'Bash(exact '+x+'*)').sort(),
  });
});
