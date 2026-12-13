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

import {git} from '../lib/hub-git.mjs';
import {pushHub} from '../lib/hub.mjs';
import {initGlobal} from '../lib/global.mjs';

test('rule promotions validate metadata and report previews without changing sources',t=>{
  const {env,repoRoot,hubPath,source,original}=fixture(t);
  const base={env,commit:false,fromRepoRoot:repoRoot,fromRepoRule:'local'};
  assert.equal(storeHubRule(repoRoot,base).ok,false);
  assert.equal(storeHubRule(hubPath).ok,false);
  assert.equal(storeHubRule(hubPath,{...base,fromRepoRule:'absent'}).ok,false);
  writeFileSync(source,'---\nmode: always\nmode: manual\n---\ninvalid');
  assert.equal(storeHubRule(hubPath,base).ok,false);
  writeFileSync(source,original);
  const settings={name:'rules/new',mode:'glob',paths:['src/**/*.ts'],description:'Code',priority:20,
    id:'replacement',locked:true,harnesses:['claude'],overrides:'hub/team/file.md',
    lifecycle:{owner:'Reviewers',requires:['stable']},body:'Revised\r\nbody'};
  assert.equal(storeHubRule(hubPath,{...settings,paths:[]}).ok,false);
  const create=storeHubRule(hubPath,{...settings,dryRun:true});
  assert.ok(create.ok && create.action==='create' && !create.wouldLinkLocal);
  const file=join(hubPath,'rules/new.md');
  assert.ok(!existsSync(file));
  const saved=storeHubRule(hubPath,{...base,...settings});
  assert.ok(saved.ok && saved.action==='created' && saved.locked,JSON.stringify(saved));
  const text=readFileSync(file,'utf8');
  for(const field of ['Revised\nbody','replacement','Reviewers','stable','claude','hub/team/file.md','20'])assert.ok(text.includes(field),text);
  const update=storeHubRule(hubPath,{...base,name:'new',overrides:'',dryRun:true,linkLocal:true});
  assert.ok(update.ok && update.action==='update' && update.wouldLinkLocal && !update.wouldCommit);
  assert.equal(readFileSync(file,'utf8'),text);
  assert.equal(readFileSync(source,'utf8'),original);
});

test('global policy promotions support renaming, selective exports and unpacked links',t=>{
  const {env,repoRoot,hubPath}=fixture(t);
  assert.ok(initGlobal({env}).ok);
  const rule={kind:'host_executable',name:'test',paths:['/bin/test']} as const;
  const rules=[{...rule,paths:[...rule.paths]}];
  const base={env,commit:false,fromScope:'global',fromPolicyId:'local'} as const;
  assert.equal(storeHubPolicy(repoRoot,base).ok,false);
  assert.equal(storeHubPolicy(hubPath,base).ok,false);
  assert.equal(storeHubPolicy(hubPath,{id:'missing-rules',env}).ok,false);
  const policy=upsertPolicy({scope:'global',env,id:'local',harnesses:['codex'],rules});
  assert.ok(policy.ok);
  const preview=storeHubPolicy(hubPath,{...base,dryRun:true});
  assert.ok(preview.ok && preview.action==='create');
  assert.deepEqual(preview.policy.harnesses,['codex']);
  const direct={id:'copy',env,commit:false,rules:[...rules,...rules],harnesses:['codex','codex']};
  assert.ok(storeHubPolicy(hubPath,direct).ok);
  const update=storeHubPolicy(hubPath,{...base,...direct,description:'Copy',rules,dryRun:true});
  assert.ok(update.ok && update.action==='update');
  assert.deepEqual(update.policy.harnesses,['codex']);
  assert.equal(update.policy.description,'Copy');
  const copied=storeHubPolicy(hubPath,direct);
  assert.ok(copied.ok && copied.action==='updated');
  assert.equal(exportGlobalToHub(null,{env}).ok,false);
  for(const includePolicies of [false,true]){
    const plan=exportGlobalToHub(hubPath,{env,includePolicies,policyIds:['local'],dryRun:true});
    assert.ok(plan.ok && plan.dryRun);
    assert.equal(plan.plannedPolicyCount,Number(includePolicies));
  }
  for(const policyIds of [['local'],['absent']]){
    const result=exportGlobalToHub(hubPath,{env,policyIds,commit:false,linkGlobal:false});
    assert.ok(result.ok,JSON.stringify(result));
    assert.ok(existsSync(join(hubPath,'policies/local.json')));
  }
  const linked=storeHubPolicy(hubPath,{...base,linkLocal:true});
  assert.ok(linked.ok && 'linkedLocal' in linked && linked.linkedLocal?.ok,JSON.stringify(linked));
  assert.ok(!existsSync(policy.file));
});

test('push previews distinguish streamed hubs, missing remotes and local git failures',t=>{
  const {env,hubPath}=fixture(t);
  assert.ok(pushHub('stream://team',{env}).ok);
  assert.equal(pushHub(hubPath,{env}).ok,false);
  git(hubPath,['init','-b','main'],env);
  assert.equal(pushHub(hubPath,{env}).ok,false);
  git(hubPath,['remote','add','origin',join(hubPath,'absent')],env);
  for(const setUpstream of [true,false]){
    const result=pushHub(hubPath,{env,setUpstream,dryRun:true});
    assert.ok(result.ok && 'command' in result);
    assert.equal(result.command,setUpstream?'git push -u origin main':'git push origin main');
  }
  assert.equal(pushHub(hubPath,{env,branch:'other'}).ok,false);
});

import fs from 'node:fs';
import {buildRulebookDashboardSnapshot} from '../lib/dashboard.mjs';
import {registerHub} from '../lib/hub-registration.mjs';
import {loadGlobalConfig,saveGlobalConfig} from '../lib/config.mjs';

test('dashboard reuses hub contents for all rules, including overrides and pack relationships',t=>{
  const {env,hubPath,repoRoot}=fixture(t);
  assert.ok(initGlobal({env}).ok);
  assert.ok(registerHub({env,hubPath,remote:'github:sample/example'}).ok);
  const options={mode:'always',commit:false,env};
  for(const name of ['one','two','three']){
    assert.ok(storeHubRule(hubPath,{...options,name,body:name,pack:'more',packExtends:['base'],
      overrides:'hub/example/one.md',locked:true,harnesses:['claude']}).ok);
  }
  const config=loadGlobalConfig(env).config;
  config.global.hubs=[
    {name:'example',enabled:true,packs:[],include:['one.md'],exclude:[]},
    {name:'offline',enabled:false,path:join(hubPath,'gone'),packs:[],include:[],exclude:[]},
  ];
  const reads=t.mock.method(fs,'readFileSync');
  const snap=buildRulebookDashboardSnapshot({defaultCwd:repoRoot,env});
  reads.mock.restore();
  const hub=snap.hubs.find(item=>item.name==='example');
  assert.equal(hub?.org,'sample');

  assert.ok(snap.graph.edges.some(e=>e.kind==='pack-extends'));
  assert.ok(snap.graph.edges.some(e=>e.kind==='overrides'));
  saveGlobalConfig(config,env);
  const subscribed=buildRulebookDashboardSnapshot({defaultCwd:repoRoot,env});
  assert.ok(subscribed.hubs.some(item=>item.name==='offline'&&!item.ok));
  assert.ok(subscribed.graph.edges.some(e=>e.label==='1 includes'));
  for(const name of ['one','two','three']){
    const path=join(hubPath,'rules',name+'.md');
    const rule:import("../lib/dashboard-views.mjs").RuleView|undefined=hub.rules.find(r=>r.sourceUri===path);
    assert.equal(rule?.body,name);
    assert.deepEqual(rule.harnesses,['claude']);
    const count=reads.mock.calls.filter(c=>c.arguments[0]===path).length;
    assert.equal(count,1,path);
  }
});

import {optimizeAll,applyOptimizations} from '../lib/optimizer.mjs';
test('hub update actions only apply a clean pending diff and disappear after sync',t=>{
  const {env,hubPath,repoRoot}=fixture(t);
  saveProjectConfig(repoRoot,{initialized:true,harnesses:['codex']});
  const store=(body:string)=>storeHubRule(hubPath,{name:'news',mode:'always',body,commit:false,env});
  assert.ok(store('Initial').ok);
  assert.ok(subscribeToHub({repoRoot,hubPath,env,include:['news.md'],pull:true}).ok);
  const file=join(rulesDir(repoRoot),'hub/example/news.md');
  const options={cwd:repoRoot,env,domains:['hubs'],scope:'project'} as const;
  const updates=()=>optimizeAll(options).actions.filter(a=>a.code==='hub_updates_available');
  assert.equal(updates().length,0);
  assert.ok(store('Updated').ok);
  const action=updates()[0];
  assert.ok(action?.autoFixable);
  assert.match(action.summary,/1 updated/);
  assert.match(readFileSync(file,'utf8'),/Initial/);
  const result=applyOptimizations({...options,actionIds:[action.id]});
  assert.ok(result.ok,JSON.stringify(result).slice(0,500));
  assert.match(readFileSync(file,'utf8'),/Updated/);
  assert.equal(updates().length,0);
  writeFileSync(file,'Local');
  assert.ok(store('Upstream').ok);
  assert.equal(updates().length,0);
  assert.equal(readFileSync(file,'utf8'),'Local');
});
