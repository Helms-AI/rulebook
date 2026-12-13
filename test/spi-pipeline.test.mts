import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  evaluatePolicyGuardPipeline as evaluate, explainPolicyGuardPipeline as explain, POLICY_GUARD_CONTRACT,
  registerPolicyGuardProvider, registerContextProvider, registerRulebookEngineProvider,
  registerDiscoverySubscription, writeDiscoverySuppression, checkSpiRegistrationIsolation,
} from '../lib/spi-port.mjs';
import { spiContractDir } from '../lib/spi-directory.mjs';
import type { Provider } from '../lib/guard-contracts.d.mts';

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'rb-guard-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  return root;
}

test('programmatic stages are synchronous, ordered, and return a typed receipt for each executed provider', () => {
  const seen: string[] = [];
  const provider = (id:string, decision:string): Provider => ({
    id, invoke(op, params) {
      seen.push(id);
      assert.equal(op, 'evaluate-command');
      assert.equal(params.command, 'demo');
      return {decision, justification:id, ruleId:id + '-rule'};
    },
  });
  const providers = [provider('one','allow'),provider('two','prompt'),provider('three','forbidden'),provider('late','allow')];
  const receipt = evaluate({providers, params:{command:'demo'}});
  assert.deepEqual(seen,['one','two','three']);
  assert.deepEqual(receipt.verdict, {decision:'deny', failClosed:false, provider:'three', reason:'three', ruleId:'three-rule'});
  assert.equal(receipt.shortCircuited,true);
  assert.equal(evaluate({providers:providers.slice(0,2),params:{command:'demo'}}).verdict.decision,'ask');
  assert.equal(evaluate({providers:{'evaluate-command':()=>({decision:'unknown'})}}).failClosed,true);
  assert.equal(evaluate({providers:{invoke(){throw Error('unavailable')}}}).stages[0]?.ok,false);
  assert.equal(evaluate({providers:{}}).verdict.decision,'deny');
  assert.equal(evaluate({providers:[], failMode:'fail-open'}).verdict.decision,'allow');
  assert.equal(evaluate({providers:[]}).failClosed,true);
  assert.equal(evaluate({op:'unsupported'}).tier,'validation');
  const plan = explain({op:'evaluate-network',providers:[{contractVersion:'2.0.0'}, {features:[]}, {}]});
  assert.deepEqual(plan.candidates.map(c=>c.reason), ['version-mismatch','missing-feature',undefined]);
  assert.equal(plan.stages.length,1);
});

test('provider output errors remain visible and prevent a normal successful result', t => {
  const root = workspace(t);
  const env = {HARNESS_SPI_HOME:root};
  const folder = join(spiContractDir(POLICY_GUARD_CONTRACT,env),'providers');
  mkdirSync(folder,{recursive:true});
  for (const [body,code] of [
    ['', 'SCHEMA_MISMATCH'], ['not json','SCHEMA_MISMATCH'], ['[]','SCHEMA_MISMATCH'],
    ['{"ok":false}', 'INTERNAL'], ['{"ok":false,"error":{"code":"DEMO","message":"reported"}}','DEMO'],
    ['{"ok":true}', 'SCHEMA_MISMATCH'], ['{"ok":true,"result":{"decision":"unknown"}}','SCHEMA_MISMATCH'],
  ] as const) {
    writeFileSync(join(folder,'demo.json'),JSON.stringify({
      id:'demo', contract:POLICY_GUARD_CONTRACT, transport:'exec',
      exec:{command:process.execPath,args:['-e','process.stdout.write(' + JSON.stringify(body) + ')']},
    }), {mode:0o600});
    const result = evaluate({env,includeLocalFallback:false});
    const first = result.stages[0];
    assert.ok(first && !first.ok);
    assert.equal(first.error.code,code);
    assert.equal(result.failClosed,true);
  }
});

test('registration honors isolated roots and returns written descriptors and subscription', t => {
  const root = workspace(t);
  const env = {HARNESS_SPI_HOME:root};
  const isolated = {RULEBOOK_HOME:join(root,'isolated')};
  assert.equal(checkSpiRegistrationIsolation(isolated).isolated,true);
  assert.equal(checkSpiRegistrationIsolation({...isolated, RULEBOOK_FORCE_SPI_REGISTER:'1'}).isolated,false);
  for (const register of [registerPolicyGuardProvider,registerContextProvider,registerRulebookEngineProvider]) {
    assert.ok('skipped' in register({env:isolated}));
    const res = register({env,enabled:false});
    assert.ok('file' in res);
    assert.equal(res.descriptor.enabled,false);
    assert.equal(res.descriptor.exec.command,process.execPath);
  }
  assert.ok('skipped' in registerDiscoverySubscription({env:isolated}));
  const registered = registerDiscoverySubscription({env});
  assert.ok('file' in registered);
  assert.deepEqual(registered.subscription.events,['instruction.changed','policy.changed']);
  assert.equal(writeDiscoverySuppression([],{env:isolated}),false);
  assert.equal(writeDiscoverySuppression([root],{env}),true);
  assert.equal(writeDiscoverySuppression([],{env:{HARNESS_SPI_HOME:registered.file}}),false);
});

test('explicit binding choices preserve the selected tier and local evaluation behavior', t => {
  const root = workspace(t);
  const env: NodeJS.ProcessEnv = {HARNESS_SPI_HOME:root};
  const key = 'HARNESS_SPI_BIND_POLICY_GUARD_V1';
  const config = {env,workspaceRoot:root};
  env[key] = 'disabled';
  assert.equal(evaluate(config).disabled,true);
  env[key] = 'builtin';
  assert.equal(evaluate({...config,localEvaluator:()=>({decision:'default'})}).verdict.decision,'allow');
  assert.equal(evaluate({...config,localEvaluator:()=>({decision:'invalid'})}).failClosed,true);
  assert.equal(evaluate({...config,localEvaluator(){ throw Error('test failure'); }}).failClosed,true);
  assert.equal(explain({...config,includeLocalFallback:false}).stages.length,0);
  delete env[key];
  for (const [file,field,tier] of [['bindings.json','contracts','user-binding'],['.harness-spi.json','bindings','workspace']] as const) {
    for (const provider of ['disabled','builtin']) {
      writeFileSync(join(root,file),JSON.stringify({[field]:{[POLICY_GUARD_CONTRACT]:{provider}}}));
      const plan = explain(config);
      assert.equal(plan.winningTier,tier);
      assert.equal(plan.directive,provider);
      assert.equal(plan.disabled,provider === 'disabled');
      assert.equal(explain({...config,includeLocalFallback:false}).stages.length,0);
    }
    rmSync(join(root,file));
  }
  const folder = join(spiContractDir(POLICY_GUARD_CONTRACT,env),'providers');
  mkdirSync(folder,{recursive:true});
  for (const transport of ['ipc','exec']) {
    writeFileSync(join(folder,'test.json'),JSON.stringify({id:'test',contract:POLICY_GUARD_CONTRACT,transport}), {mode:0o600});
    const result = evaluate({...config, failMode:'fail-open', localEvaluator:()=>({decision:'allow'})});
    assert.equal(result.failClosed,false);
    assert.equal(result.stages.length,2);
    const first = result.stages[0];
    assert.ok(first && !first.ok);
    assert.equal(first.error.code,'UNAVAILABLE');
  }
});

test('explicit pipeline ordering follows environment, workspace and user precedence once per provider',t=>{
  const root=workspace(t);
  const env:NodeJS.ProcessEnv={HARNESS_SPI_HOME:root};
  const folder=join(spiContractDir(POLICY_GUARD_CONTRACT,env),'providers');
  mkdirSync(folder,{recursive:true});
  const config={env,workspaceRoot:root,includeLocalFallback:false};
  assert.equal(explain(config).directive,'none');
  for(const id of ['one','two','three']){
    writeFileSync(join(folder,id+'.json'),JSON.stringify({id,contract:POLICY_GUARD_CONTRACT,transport:'hybrid',
      features:['evaluate-command'],exec:{command:process.execPath,args:['-e','console.log(1)']}}),{mode:0o600});
  }
  writeFileSync(join(root,'bindings.json'),JSON.stringify({contracts:{[POLICY_GUARD_CONTRACT]:{order:['two','one','three']}}}));
  assert.equal(explain(config).winningTier,'user-binding');
  assert.equal(explain(config).directive,'two,one,three');
  writeFileSync(join(root,'.harness-spi.json'),JSON.stringify({bindings:{[POLICY_GUARD_CONTRACT]:{order:['one','two','three']}}}));
  assert.equal(explain(config).winningTier,'workspace');
  assert.equal(explain(config).directive,'one,two,three');
  env['HARNESS_SPI_BIND_POLICY_GUARD_V1']='three, missing, two,three';
  assert.equal(explain(config).winningTier,'env');
  assert.equal(explain(config).directive,'three,two,one');
});

test('guard execution reports process failures, invalid decisions and alternate reason fields',t=>{
  const env={HARNESS_SPI_HOME:workspace(t)};
  const folder=join(spiContractDir(POLICY_GUARD_CONTRACT,env),'providers');
  mkdirSync(folder,{recursive:true});
  function run(script:string,timeoutMs=5000){
    const exec={command:process.execPath,args:['-e',script],timeoutMs};
    writeFileSync(join(folder,'demo.json'),JSON.stringify({id:'demo',contract:POLICY_GUARD_CONTRACT,transport:'exec',exec}),{mode:0o600});
    return evaluate({env,includeLocalFallback:false});
  }
  for(const [script,code] of [
    ['process.exit(2)','INTERNAL'],['console.error("detail");process.exit(2)','INTERNAL'],
    ['process.kill(process.pid,"SIGTERM")','TIMEOUT'],['process.kill(process.pid,"SIGKILL")','INTERNAL'],
    ['console.log(JSON.stringify({ok:true,result:{}}))','SCHEMA_MISMATCH'],
    ['console.log(JSON.stringify({ok:true,result:{decision:2}}))','SCHEMA_MISMATCH'],
    ['setTimeout(()=>{},5000)','TIMEOUT'],
  ] as const){
    const first=run(script,script.startsWith('setTimeout')?100:5000).stages[0];
    assert.ok(first&&!first.ok);
    assert.equal(first.error.code,code,script);
    if(script.includes('detail'))assert.match(first.error.message,/detail/);
  }
  const result=run('console.log(JSON.stringify({ok:true,result:{decision:"deny",justification:"detail",ruleId:"check"}}))');
  assert.equal(result.verdict.ruleId,'check');
  assert.equal(result.verdict.reason,'detail');
  const bare=run('console.log(JSON.stringify({ok:true,result:{decision:"deny"}}))');
  assert.match(bare.verdict.reason??'',/Denied by demo/);
  const broken=evaluate({providers:{invoke(){throw 'offline';}}});
  assert.match(broken.verdict.reason??'',/offline/);
  assert.equal(evaluate({providers:{features:['evaluate-command'],invoke(){return {decision:'deny',reason:'fixed'};}}}).verdict.reason,'fixed');
});

test('provider errors distinguish missing executable from malformed protocol output',t=>{
  const env={HARNESS_SPI_HOME:workspace(t)};
  const folder=join(spiContractDir(POLICY_GUARD_CONTRACT,env),'providers');
  mkdirSync(folder,{recursive:true});
  for(const [code,exec] of [
    ['UNAVAILABLE',{command:join(folder,'absent'),timeoutMs:0}],
    ['SCHEMA_MISMATCH',{command:process.execPath,args:['-e','console.log("not json")']}],
  ] as const){
    writeFileSync(join(folder,'worker.json'),JSON.stringify({id:'worker',contract:POLICY_GUARD_CONTRACT,transport:'exec',exec}),{mode:0o600});
    const first=evaluate({env,includeLocalFallback:false}).stages[0];
    assert.ok(first && !first.ok);
    assert.equal(first.error.code,code);
  }
  const asyncResult=evaluate({providers:{invoke:()=>Object.assign(Promise.resolve(),{decision:'allow'})}});
  const stage=asyncResult.stages[0];
  assert.ok(stage && !stage.ok);
  assert.match(stage.error.message,/async Promise/);
});
