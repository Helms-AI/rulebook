import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {evaluateGuardRequest} from '../lib/guard-provider.mjs';
import {upsertPolicy} from '../lib/policy.mjs';
import {policiesDir} from '../lib/config.mjs';

test('guard decodes the envelope before operation arguments and correlates each error',()=>{
  for(const [raw,code,id] of [
    ['{','INVALID_REQUEST','req'],['null','INVALID_REQUEST','req'],['','UNSUPPORTED_OP','req'],
    ['{"id":"one","op":"unknown"}','UNSUPPORTED_OP','one'],
    ['{"id":"two","params":{"command":1}}','INVALID_PARAMS','two'],
    ['{"op":"evaluate-command"}','INVALID_PARAMS','req'],
    ['{"op":"evaluate-file-write","params":{"path":" "}}','INVALID_PARAMS','req'],
    ['{"op":"evaluate-network"}','INVALID_PARAMS','req'],
  ] as const){
    const response=evaluateGuardRequest(raw,{});
    assert.ok(!response.ok);
    assert.equal(response.error.code,code);
    assert.equal(response.error.retryable,false);
    assert.equal(response.id,id);
  }
  assert.deepEqual(evaluateGuardRequest('{"op":"spi.ping"}'),{id:'req',ok:true,result:{pong:true}});
});

test('guard applies workspace policies and reports invalid policy files',t=>{
  const root=mkdtempSync(join(tmpdir(),'rb-guard-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={HOME:root,RULEBOOK_HOME:join(root,'config')};
  const repoRoot=join(root,'project');
  mkdirSync(repoRoot);
  const cases=[
    {op:'evaluate-command',params:{command:'git status'}},
    {op:'evaluate-network',params:{url:'https://example.com'}},
    {op:'evaluate-file-write',params:{path:join(repoRoot,'README.md'),cwd:repoRoot}},
  ];
  for(const item of cases){
    const reply=evaluateGuardRequest(JSON.stringify(item),env);
    assert.ok(reply.ok && 'decision' in reply.result && reply.result.decision==='allow');
  }
  assert.ok(upsertPolicy({repoRoot,env,id:'review',rules:[
    {kind:'command',pattern:['git','status'],decision:'prompt',justification:'Check first'},
    {kind:'network',host:'example.com',decision:'deny'},
  ]}).ok);
  for(const [index,item] of cases.entries()){
    const response=evaluateGuardRequest(JSON.stringify({...item,context:{workspace:repoRoot}}),env);
    assert.ok(response.ok && 'decision' in response.result);
    assert.equal(response.result.decision,['ask','deny','allow'][index]);
  }
  writeFileSync(join(policiesDir(repoRoot),'invalid.json'),'{');
  writeFileSync(join(policiesDir(repoRoot),'second.json'),'{');
  const bad=evaluateGuardRequest(JSON.stringify({...cases[0],context:{workspace:repoRoot}}),env);
  assert.ok(!bad.ok && bad.error.code==='INTERNAL' && bad.error.message.includes('; '));
  rmSync(policiesDir(repoRoot),{recursive:true});
  writeFileSync(policiesDir(repoRoot),'not a directory');
  const unavailable=evaluateGuardRequest(JSON.stringify({...cases[0],context:{workspace:repoRoot}}),env);
  assert.ok(!unavailable.ok && unavailable.error.code==='INTERNAL');
});

test('guard returns exact default verdicts and selects the reason for the strongest decision',t=>{
  const root=mkdtempSync(join(tmpdir(),'rb-guard-contract-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={HOME:root,RULEBOOK_HOME:join(root,'config')};
  const call=(op:string,params:import('../lib/guard-contracts.mjs').WireParams):import('../lib/guard-contracts.mjs').WireReply=>
    evaluateGuardRequest(JSON.stringify({id:'trace',op,params,context:{workspace:null}}),env);
  const base={provider:'rulebook-execpolicy',failClosed:true};
  for(const [op,params,reason,ruleId] of [
    ['evaluate-command',{command:'git status'},'Allowed by Rulebook policy engine.','rulebook-execpolicy-allow'],
    ['evaluate-network',{url:'https://example.com'},'Allowed by Rulebook network policy engine.','rulebook-execpolicy-network-allow'],
    ['evaluate-file-write',{path:'test.md'},'File write target complies with canonical Rulebook policies.','rulebook-file-write-clean'],
  ] as const){
    assert.deepEqual(call(op,params),{id:'trace',ok:true,result:{...base,decision:'allow',reason,ruleId}});
  }
  assert.ok(upsertPolicy({repoRoot:root,env,id:'review',rules:[
    {kind:'command',pattern:['git'],decision:'allow',justification:'First'},
    {kind:'command',pattern:['git','status'],decision:'prompt',justification:'Check first'},
  ]}).ok);
  assert.deepEqual(call('evaluate-command',{command:'git status',cwd:root}),{
    id:'trace',ok:true,result:{...base,decision:'ask',reason:'Check first',ruleId:'review'},
  });
  const projection=call('evaluate-file-write',{path:join(root,'AGENTS.md'),cwd:root});
  assert.ok(projection.ok && 'decision' in projection.result && projection.result.decision==='ask');
  const blocked=call('evaluate-file-write',{path:join(root,'.git/config'),cwd:root});
  assert.ok(blocked.ok && 'decision' in blocked.result && blocked.result.decision==='deny');
});

test('guard preserves format and diagnostics on bad inputs',()=>{
  for(const [input,message] of [
    ['{','SyntaxError'],['null','Invalid policy guard request'],['{"context":{"workspace":1}}','Invalid policy guard request'],
    ['{"params":{"cwd":4}}','Invalid policy guard parameters'],['','Unsupported op ""'],
    ['{"op":"missing"}','Unsupported op "missing"'],
    ['{"op":"evaluate-command"}','Missing string param "command"'],
    ['{"op":"evaluate-network","params":{"url":" "}}','Missing string param "url"'],
    ['{"op":"evaluate-file-write"}','Missing string param "path"'],
  ] as const){
    const response=evaluateGuardRequest(input,{});
    assert.ok(!response.ok && response.error.message.includes(message),JSON.stringify(response));
  }
});
