import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import { descriptor, discoveryResult, readBinding } from '../lib/spi-decode.mjs';
import { discoverContractCandidates, expandTilde, readJsonSafe, resolveSpiHome, spiContractDir } from '../lib/spi-directory.mjs';
import { detectActiveHarnesses, explainHarnessDiscovery, resolveHarnessHomesFromSpi, HARNESS_DISCOVERY_CONTRACT as contract } from '../lib/spi-discovery.mjs';
import type { Descriptor } from '../lib/spi-directory-contracts.d.mts';

interface Directory {
  root: string;
  env: NodeJS.ProcessEnv;
  add(entry: Descriptor): void;
}
function directory(t: TestContext): Directory {
  const root = mkdtempSync(join(tmpdir(), 'rb-directory-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const env = {HOME:root, HARNESS_SPI_HOME:root};
  const folder = join(spiContractDir(contract,env), 'providers');
  mkdirSync(folder, {recursive:true});
  return {root,env,add(entry) {
    writeFileSync(join(folder, entry.id + '.json'), JSON.stringify(entry), {mode:0o600});
  }};
}

test('SPI decoders require typed binding, provider and discovery fields', () => {
  const entry = {contract, id:'sample', transport:'hybrid'};
  assert.equal(descriptor(entry), true);
  for (const invalid of [null, [], {}, {...entry,id:1}, {...entry,contract:1}, {...entry,transport:0},
    ...[{enabled:'yes'}, {priority:'two'}, {features:[1]}, {opRouting:[]}, {opRouting:{detect:1}},
      {transports:null}, {state:[]}, {state:{registryFile:1}}, {static:null}, {static:{detect:{detectedIds:[1]}}},
      {exec:null}, {exec:{command:4}}, {exec:{args:'a'}}, {exec:{env:[]}}, {exec:{env:{A:5}}},
      {exec:{timeoutMs:'x'}}, {stage:1}].map(extra => ({...entry,...extra})),
  ]) assert.equal(descriptor(invalid),false,JSON.stringify(invalid));
  assert.ok(descriptor({...entry,enabled:true, priority:25,features:['detect'],opRouting:{detect:['exec','state']},
    transports:{exec:{command:'sample',args:['x'],timeoutMs:2000,env:{MODE:'dev'}},state:{registryFile:'~'},
      static:{detect:{detectedIds:[],harnesses:{}},'resolve-homes':{homes:{codex:'~'}}}}}));
  for (const invalid of [null, [], {updatedAt:42}, {homes:[]}, {homes:{key:1}}, {harnesses:1}, {harnesses:{key:[]}},
    {harnesses:{key:{adapter:4}}}]) assert.equal(discoveryResult(invalid),false);
  assert.ok(discoveryResult({updatedAt:null,harnesses:{demo:{rulebookAdapter:'claude'}}}));
  assert.equal(readBinding({contracts:{test:{disabled:'bad'}}}, 'contracts','test'), null);
  assert.deepEqual(readBinding({bindings:{test:{preferred:['one']}}}, 'bindings','test'), {preferred:['one']});
});

test('provider eligibility reports incompatibilities and orders equal priorities by version and id', t => {
  const {root,env,add} = directory(t);
  const base = {contract, transport:'static', static:{detect:{detectedIds:['cursor']}}};
  for (const id of ['b','a']) add({...base,id,contractVersion:'1.4.0'});
  add({...base,id:'low'});
  add({...base,id:'high',priority:150});
  add({...base,id:'other',contractVersion:'2.0.0'});
  add({...base,id:'obsolete',contractVersion:'1.5.0'});
  add({...base,id:'unsupported',transport:'ipc'});
  add({...base,id:'disabled',enabled:false});
  add({...base,id:'blocked'});
  add({...base,id:'incomplete',features:[]});
  add({...base,id:'partial',features:['detect']});
  add({contract,id:'stale',transport:'state',state:{registryFile:'~/absent'}});
  writeFileSync(join(root,'bindings.json'),JSON.stringify({contracts:{[contract]:{disabled:['blocked'],contractRange:'<1.5.0'}}}));
  const result = discoverContractCandidates({contractId:contract,env,requiredFeatures:['detect'],optionalFeatureCheck:'resolve-homes',requireSyncDiscoveryTransport:true});
  assert.deepEqual(result.eligible.map(e=>e.id),['high','a','b','low']);
  assert.deepEqual(result.candidates.filter(c=>c.status==='skipped').map(c=>[c.id,c.reason]), [
    ['blocked','disabled-by-binding'],['disabled','disabled-in-descriptor'],['incomplete','missing-feature'],
    ['obsolete','version-mismatch'],['other','invalid-contract-version'],['partial','missing-feature'],['stale','stale'],
    ['unsupported','unsupported-sync-transport'],
  ]);
  assert.equal(readJsonSafe(''), null);
  writeFileSync(join(root,'bad'),'{');
  assert.equal(readJsonSafe(join(root,'bad')),null);
  assert.equal(resolveSpiHome({XDG_CONFIG_HOME:root}),join(root,'harness-spi'));
  assert.equal(resolveSpiHome({USERPROFILE:root}),join(root,'.config','harness-spi'));
  assert.equal(expandTilde('~',env),root);
  assert.equal(expandTilde('~\\local',env),join(root,'local'));
  assert.equal(expandTilde('relative',env),'relative');
});

test('discovery honors DI, environment, workspace, user and priority tiers in order', t => {
  const {root,env,add} = directory(t);
  const opts = {env,workspaceRoot:root};
  const bind = 'HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1';
  const workspace = join(root,'.harness-spi.json');
  const user = join(root,'bindings.json');
  assert.equal(explainHarnessDiscovery(opts).winningTier,'fallback');
  for (const id of ['one','two']) add({id,contract,transport:'static',static:{detect:{
    detectedIds:['editor','extra'],harnesses:{editor:{adapter:'cursor',configDir:'~/test'}, extra:{rulebookAdapter:'codex'}},
  }}});
  assert.equal(explainHarnessDiscovery(opts).winner.id,'one');
  writeFileSync(user,JSON.stringify({contracts:{[contract]:{provider:'two'}}}));
  assert.equal(explainHarnessDiscovery(opts).winner.id,'two');
  writeFileSync(workspace,JSON.stringify({bindings:{[contract]:{preferred:['absent','one']}}}));
  assert.equal(explainHarnessDiscovery(opts).winningTier,'workspace');
  env[bind]='two';
  assert.equal(explainHarnessDiscovery(opts).winningTier,'env');
  assert.deepEqual(detectActiveHarnesses({env}).harnesses,['codex','cursor']);
  assert.equal(explainHarnessDiscovery({...opts,provider:{}}).winner.transport,'injected');
  assert.equal(resolveHarnessHomesFromSpi({...opts,provider:{}}).tier,'fallback');
  assert.equal(resolveHarnessHomesFromSpi({...opts,provider:{'resolve-homes':()=>({homes:{codex:'~/custom'}})}}).codex,join(root,'custom'));
  env[bind]='builtin';
  assert.equal(explainHarnessDiscovery(opts).winner.transport,'builtin');
  env[bind]='missing';
  writeFileSync(workspace,JSON.stringify({bindings:{[contract]:{provider:'disabled'}}}));
  assert.equal(explainHarnessDiscovery(opts).directive,'disabled');
  rmSync(workspace);
  writeFileSync(user,JSON.stringify({contracts:{[contract]:{provider:'builtin'}}}));
  assert.equal(explainHarnessDiscovery(opts).winningTier,'user-binding');
});

test('hybrid discovery tries the next transport on invalid worker results', t => {
  const {env,add,root} = directory(t);
  for (const output of ['bad json', '{"ok":true,"result":{"detectedIds":[1]}}']) {
    add({id:'mixed',contract,transport:'hybrid',opRouting:{detect:['state','exec','static']},transports:{
      state:{registryFile:'~/missing'},
      exec:{command:process.execPath,args:['-e','console.log(' + JSON.stringify(output) + ')']},
      static:{detect:{detectedIds:['windsurf']},'resolve-homes':{homes:{windsurf:'~/custom'}}},
    }});
    assert.deepEqual(detectActiveHarnesses({env}).harnesses,['windsurf']);
    assert.equal(resolveHarnessHomesFromSpi({env}).windsurf,join(root,'custom'));
  }
});

test('state detection merges workspace records and preserves explicit home paths', async t => {
  const {createHash} = await import('node:crypto');
  const {env,root,add} = directory(t);
  const repoRoot = join(root,'work');
  mkdirSync(repoRoot);
  const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0,12);
  add({id:'state',contract,transport:'state',state:{registryFile:'~/registry.json',workspacesDir:'~'}});
  writeFileSync(join(root,'registry.json'),JSON.stringify({
    detectedIds:['claude'], harnesses:{claude:{configDir:'~/global'},alt:{adapter:'cursor'}},
  }));
  writeFileSync(join(root,hash + '.json'),JSON.stringify({
    detectedIds:['alt','new'], harnesses:{alt:{configDir:'~/alt'},new:{adapter:'windsurf'}},
  }));
  assert.deepEqual(detectActiveHarnesses({env,repoRoot,scope:'project'}).harnesses,['claude','cursor','windsurf']);
  assert.equal(resolveHarnessHomesFromSpi({env}).claude,join(root,'global'));
  add({id:'state',contract,transport:'static',static:{detect:{harnesses:{codex:{configDir:'~/custom'}}}}});
  assert.equal(resolveHarnessHomesFromSpi({env}).codex,join(root,'custom'));
  assert.equal(resolveHarnessHomesFromSpi({env:{...env,CODEX_HOME:root}}).codex,root);
});

test('missing hybrid configuration falls through to builtins while empty provider results stay valid',t=>{
  const {root,env,add}=directory(t);
  const opts={env,workspaceRoot:root};
  writeFileSync(join(root,'.harness-spi.json'),JSON.stringify({bindings:{[contract]:{provider:'absent'}}}));
  add({id:'mixed',contract,transport:'hybrid',opRouting:{detect:['state','static','exec']},transports:{state:{},exec:{}}});
  assert.equal(resolveHarnessHomesFromSpi(opts).tier,'fallback');
  assert.equal(detectActiveHarnesses({env}).provider,'builtin-marker-discovery');
  add({id:'mixed',contract,transport:'static',static:{}});
  assert.equal(resolveHarnessHomesFromSpi(opts).claude,join(root,'.claude'));
  add({id:'mixed',contract,transport:'state',state:{registryFile:'~/state.json'}});
  writeFileSync(join(root,'state.json'),'{}');
  assert.equal(detectActiveHarnesses({env}).transport,'state');
  assert.equal(resolveHarnessHomesFromSpi({...opts,provider:{invoke:()=>({})}}).codex,join(root,'.codex'));
  assert.equal(detectActiveHarnesses({env,provider:{detect:()=>({})}}).transport,'injected');
});

test('discovery ignores empty process output and unavailable executables',t=>{
  const {root,env,add}=directory(t);
  for(const exec of [{command:join(root,'missing')},{command:process.execPath,args:['-e','console.log("  ")']}]){
    add({id:'broken',contract,transport:'exec',exec});
    assert.equal(resolveHarnessHomesFromSpi({env}).tier,'fallback');
  }
});
