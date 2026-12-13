import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {existsSync,mkdirSync,mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {initHub,storeHubRule,storeHubPolicy,subscribeToHub,pullHubRules,explainRules,getRulebookStatus} from '../lib/hub.mjs';
import {saveProjectConfig,rulesDir} from '../lib/config.mjs';
import {upsertPolicy} from '../lib/policy.mjs';

interface Fixture {repoRoot:string;hubPath:string;env:NodeJS.ProcessEnv;source:string;original:string}
function fixture(t:TestContext):Fixture {
  const root=mkdtempSync(join(tmpdir(),'promote-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repoRoot=join(root,'project');
  const hubPath=join(root,'example');
  const env={HOME:root,RULEBOOK_HOME:join(root,'config'),HARNESS_SPI_HOME:join(root,'spi')};
  initHub(hubPath,{env,gitInit:false,commit:false});
  mkdirSync(rulesDir(repoRoot),{recursive:true});
  const source=join(rulesDir(repoRoot),'local.md');
  const original='---\nmode: always\nid: stable\n---\nRetain me\n';
  writeFileSync(source,original);
  return {repoRoot,hubPath,env,source,original};
}

test('a failed subscription or unexpected remote content never consumes the local source',t=>{
  const {repoRoot,hubPath,env,source,original}=fixture(t);
  const options={fromRepoRoot:repoRoot,fromRepoRule:'local',linkLocal:true,env,commit:false};
  const promoted=storeHubRule(hubPath,options);
  assert.ok(promoted.ok && 'linkedLocal' in promoted && promoted.linkedLocal?.ok===false);
  assert.equal(readFileSync(source,'utf8'),original);
  saveProjectConfig(repoRoot,{});
  assert.ok(subscribeToHub({repoRoot,hubPath,env,include:['local.md'],pull:false}).ok);
  const mismatch=pullHubRules({repoRoot,env},[{source,original,target:'hub/example/local.md',content:'different'}]);
  assert.ok(!mismatch.ok && mismatch.errors?.some(message=>message.includes('Promotion')));
  assert.equal(readFileSync(source,'utf8'),original);
  assert.ok(storeHubRule(hubPath,options).ok);
  assert.equal(existsSync(source),false);
  assert.equal(explainRules({repoRoot,ruleFilter:'stable'}).effectiveRules[0]?.originHub,'example');
  assert.equal(explainRules({repoRoot,ruleFilter:'unknown'}).effectiveRuleCount,0);
  assert.equal(getRulebookStatus(repoRoot,env).project?.hubInSync,true);
});

test('promotion preserves a locked policy unless a caller explicitly changes the lock',t=>{
  const {repoRoot,hubPath,env}=fixture(t);
  saveProjectConfig(repoRoot,{});
  const created=upsertPolicy({repoRoot,env,id:'shared',locked:true,rules:[{kind:'network',host:'example.com',decision:'prompt'}]});
  assert.ok(created.ok);
  const options={fromRepoRoot:repoRoot,fromPolicyId:'shared',commit:false,env,pack:'policy'};
  const preview=storeHubPolicy(hubPath,{...options,dryRun:true,locked:false});
  assert.ok(preview.ok && 'policy' in preview && preview.policy.locked===false);
  const promoted=storeHubPolicy(hubPath,{...options,linkLocal:true});
  assert.ok(promoted.ok && 'linkedLocal' in promoted && promoted.linkedLocal?.ok && promoted.locked,JSON.stringify(promoted));
  assert.equal(existsSync(created.file),false);
  assert.equal(readFileSync(join(rulesDir(repoRoot),'hub/example/policies/shared.json'),'utf8'),readFileSync(join(hubPath,'policies/shared.json'),'utf8'));
});

import {GLOBAL_STARTER} from '../lib/global.mjs';
import {globalRulesDir} from '../lib/config.mjs';
import {exportGlobalToHub} from '../lib/hub.mjs';

test('personal exports keep customized starter files, existing hub content and colliding local sources',t=>{
  const {env,hubPath}=fixture(t);
  const root=globalRulesDir(env);
  mkdirSync(join(root,'personal'),{recursive:true});
  const customized=GLOBAL_STARTER+'\nMy additions\n';
  writeFileSync(join(root,'core.md'),customized);
  writeFileSync(join(root,'second.md'),GLOBAL_STARTER);
  const options={env,commit:false,linkGlobal:false};
  const result=exportGlobalToHub(hubPath,options);
  assert.ok(result.ok && !result.dryRun);
  assert.ok(result.exportedRules.includes('rules/personal/core.md'));
  assert.match(readFileSync(join(hubPath,'rules/personal/core.md'),'utf8'),/My additions/);
  assert.ok(existsSync(join(hubPath,'packs/base.json')));
  writeFileSync(join(root,'personal/core.md'),GLOBAL_STARTER);
  const collision=exportGlobalToHub(hubPath,{...options,linkGlobal:true});
  assert.equal(collision.ok,false);
  assert.equal(readFileSync(join(root,'core.md'),'utf8'),customized);
  assert.equal(readFileSync(join(root,'personal/core.md'),'utf8'),GLOBAL_STARTER);
});
