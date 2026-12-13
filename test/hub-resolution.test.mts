import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHubResolver,resolveHub,isAbsoluteOrHomePath} from '../lib/hub-resolution.mjs';
import {saveProjectConfig,saveProjectLocalConfig,saveGlobalConfig} from '../lib/config.mjs';
import {git} from '../lib/hub-git.mjs';

interface Fixture {
  env:NodeJS.ProcessEnv;
  root:string;
  directory:(name:string)=>string;
}
function setup(t:TestContext):Fixture {
  const root=mkdtempSync(join(tmpdir(),'rb-resolution-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={HOME:root,RULEBOOK_HOME:join(root,'config'),PATH:process.env['PATH'],
    GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com'};
  return {root,env,directory(name){
    const dir=join(root,name);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'rulebook-hub.json'),JSON.stringify({name}));
    return dir;
  }};
}

test('one traversal sees one configuration snapshot and explicit paths have highest precedence',t=>{
  const {env,directory}=setup(t);
  const repoRoot=directory('project');
  const relative=directory('project/relative');
  const registered=directory('registered');
  const override=directory('override');
  const explicit=directory('explicit');
  const context={repoRoot,env};
  saveProjectConfig(repoRoot,{hubs:[{name:'team',path:'relative'}]});
  const project=createHubResolver(context);
  saveGlobalConfig({hubs:{team:{path:registered}}},env);
  const registry=createHubResolver(context);
  saveProjectLocalConfig(repoRoot,{hubLocalPaths:{team:override}});
  const local=createHubResolver(context);
  saveProjectLocalConfig(repoRoot,{hubLocalPaths:{}});
  for(const [resolve,dir] of [[project,relative],[registry,registered],[local,override]] as const){
    const result=resolve({});
    assert.ok(result.ok);
    assert.equal(result.dir,dir);
    assert.equal(result.name,'team');
  }
  for(const hubPath of [explicit,'~/explicit','../explicit']){
    const result=local({hubPath});
    assert.ok(result.ok);
    assert.equal(result.dir,explicit);
  }
  assert.deepEqual(resolveHub(context),registry({}));
  assert.equal(local({hubPath:'stream://expired'}).ok,false);
  assert.equal(local({hubPath:'missing'}).ok,false);
  assert.equal(local({hubName:'constructor'}).ok,false);
  assert.equal(isAbsoluteOrHomePath(''),false);
  assert.equal(isAbsoluteOrHomePath('C:\\hubs'),true);
  assert.equal(resolveHub({env}).ok,false);
});

test('Git cache resolves branch, pinned commit and tag revisions against a local repository',t=>{
  const {env,directory}=setup(t);
  const remote=directory('source');
  git(remote,['init','-b','main'],env);
  git(remote,['add','rulebook-hub.json'],env);
  git(remote,['commit','-m','initial'],env);
  const sha=git(remote,['rev-parse','HEAD'],env);
  const request={env,hubRemote:remote,transport:'git'};
  const first=resolveHub(request);
  assert.ok(first.ok && first.sourceType==='cache');
  assert.equal(first.commit,sha);
  const bySha=resolveHub({...request,hubName:'pinned',ref:sha});
  assert.ok(bySha.ok);
  assert.equal(bySha.commit,sha);
  writeFileSync(join(remote,'notes'),'update');
  git(remote,['add','notes'],env);
  git(remote,['commit','-m','next'],env);
  git(remote,['tag','v2'],env);
  const latest=git(remote,['rev-parse','HEAD'],env);
  for(const options of [{},{fetch:true},{ref:'main'},{ref:'v2'},{ref:sha}]){
    const result=resolveHub({...request,...options});
    assert.ok(result.ok);
    assert.equal(result.commit,!options.fetch && !options.ref || options.ref===sha ? sha : latest);
  }
  git(remote,['branch','new-branch'],env);
  git(first.dir,['config','remote.origin.fetch','+refs/heads/*:refs/remotes/origin/*'],env);
  const branch=resolveHub({...request,ref:'new-branch'});
  assert.ok(branch.ok);
  assert.equal(branch.commit,latest);
  assert.throws(()=>resolveHub({...request,ref:'missing'}));
});

import {buildVirtualHubSnapshot,parseHubLocator} from '../lib/transports/index.mjs';
import {listHubCatalog,readHubRule,searchHubRules} from '../lib/hub-catalog.mjs';
test('stream resolution and search use a single coherent source, including legacy scalar paths',t=>{
  const {env}=setup(t);
  const locator=parseHubLocator('github:org/central');
  assert.ok(locator);
  const snapshot=buildVirtualHubSnapshot({locator,files:{'rules/code.md':'---\nmode: glob\npaths: "src/*.ts"\n---\nUseful'}});
  let reads=0;
  const source={lookup:()=>({snapshot,locator}),read:()=>{reads++;return snapshot}};
  const options={env,source};
  const viaPath=resolveHub({...options,hubPath:locator.raw});
  assert.ok(viaPath.ok && viaPath.sourceType==='stream');
  assert.equal(viaPath.snapshot,snapshot);
  assert.deepEqual(resolveHub({...options,hubRemote:locator.raw,transport:'stream'}),viaPath);
  const cached=resolveHub({...options,hubPath:snapshot.virtualUri});
  assert.ok(cached.ok && cached.snapshot===snapshot);
  for (const err of ['offline',new Error('offline')]) {
    assert.deepEqual(resolveHub({...options,hubRemote:locator.raw,source:{...source,read(){throw err;}}}),{ok:false,error:'offline'});
  }
  reads=0;
  const result=searchHubRules(locator.raw,'src',options);
  assert.ok(result.ok);
  assert.equal(result.results[0]?.relPath,'code.md');
  assert.equal(reads,1);
  assert.equal(listHubCatalog(locator.raw,options).ok,true);
  assert.equal(readHubRule(locator.raw,'other',options).ok,false);
  assert.equal(readHubRule(locator.raw,'code',options).ok,true);
});

test('local resolution follows user home, manifest and directory name defaults',t=>{
  const {env,root,directory}=setup(t);
  const path=directory('example');
  const named=resolveHub({env:{USERPROFILE:root},hubPath:'~/example'});
  assert.ok(named.ok);
  assert.equal(named.name,'example');
  const projectWithManifest=directory('manifest-test');
  saveProjectConfig(projectWithManifest,{hubs:[{path:'../example'}]});
  const fromManifest=resolveHub({env,repoRoot:projectWithManifest});
  assert.ok(fromManifest.ok);
  assert.equal(fromManifest.name,'example');
  rmSync(join(path,'rulebook-hub.json'));
  const fallback=resolveHub({env,hubPath:path});
  assert.ok(fallback.ok);
  assert.equal(fallback.name,'example');
  assert.equal(resolveHub({env:{RULEBOOK_HOME:join(root,'config')},hubPath:'~/missing-rulebook-fixture'}).ok,false);
  const repoRoot=directory('other');
  saveProjectConfig(repoRoot,{hubs:[{path:'../example'}]});
  const project=resolveHub({env,repoRoot});
  assert.ok(project.ok);
  assert.equal(project.name,'example');
  assert.equal(resolveHub({env,hubName:'example',hubPath:path,transport:'local'}).ok,true);
});

import {resolveHubGraph} from '../lib/hub-graph.mjs';
import type {HubLocator,VirtualHubSnapshot} from '../lib/transports/types.mjs';
import type {HubParent} from '../lib/transports/snapshot-contracts.mjs';

function parent(name:string):HubParent {
  return {name,remote:'github:team/'+name,packs:[],include:[],exclude:[],hasExplicitSelection:true};
}
test('a deep streamed graph visits every ancestor once and preserves parent-first order',t=>{
  const {env}=setup(t);
  const locator=parseHubLocator('github:team/seed');
  assert.ok(locator);
  const seed=buildVirtualHubSnapshot({locator,files:{'one.md':'hello'}});
  let reads=0;
  const source={lookup:()=>null,read(key:HubLocator):VirtualHubSnapshot {
    reads++;
    const name=key.hubNameHint;
    const index=Number(name.slice(1));
    return {...seed,hubName:name,manifest:{...seed.manifest,name,extends:index?[parent('n'+(index-1))]:[]}};
  }};
  const result=resolveHubGraph({env,source,subscriptions:[parent('n4999'),parent('n10')]});
  assert.ok(result.ok,result.errors.join());
  assert.equal(result.resolvedOrder.length,5000);
  assert.equal(result.resolvedOrder[0],'n0');
  assert.equal(result.resolvedOrder.at(-1),'n4999');
  assert.equal(reads,5000);
  assert.equal(result.warnings.length,1);
  assert.equal(result.nodes.get('n10')?.direct,true);
  assert.equal(result.desiredFiles.size,0);
});

test('local catalog reports malformed packs, missing rules and invalid hub directories',t=>{
  const {root,env,directory}=setup(t);
  const dir=directory('ruleset');
  mkdirSync(join(dir,'rules'));
  mkdirSync(join(dir,'packs'));
  writeFileSync(join(dir,'rules','one.md'),'---\ndescription: One\npriority: 12\n---\nBody');
  writeFileSync(join(dir,'rules','two.md'),'Body');
  const result=readHubRule(dir,'rules/one.md');
  assert.ok(result.ok);
  assert.equal(result.body,'Body');
  assert.equal(readHubRule(dir,'missing').ok,false);
  for(const entry of [listHubCatalog(root),searchHubRules(root,'query'),readHubRule(root,'rule')]) assert.equal(entry.ok,false);
  const found=searchHubRules(dir,'one');
  assert.ok(found.ok);
  assert.equal(found.results[0]?.score,23);
  const empty=searchHubRules(dir,'');
  assert.ok(empty.ok);
  assert.equal(empty.results.length,0);
  writeFileSync(join(dir,'packs','broken.json'),'{"extends":["broken"]}');
  const failed=searchHubRules(dir,'one');
  assert.ok(!failed.ok && 'packErrors' in failed);
  assert.match(failed.packErrors.join(),/Circular/);
  writeFileSync(join(dir,'rulebook-hub.json'),'{"name":"ruleset","extends":["missing"]}');
  const catalog=listHubCatalog(dir,{env});
  assert.ok(!catalog.ok && 'inheritanceErrors' in catalog);
  assert.match(catalog.inheritanceErrors.join(),/missing/);
});

test('a streamed catalog expands inherited packs using the same source and direct registration',t=>{
  const {env,root}=setup(t);
  const make=(name:string,parents:HubParent[]):VirtualHubSnapshot=>{
    const locator=parseHubLocator('github:team/'+name);
    assert.ok(locator);
    return buildVirtualHubSnapshot({locator,files:{
      'rulebook-hub.json':JSON.stringify({name,extends:parents}),
      'packs/base.json':JSON.stringify({extends:parents.map(p=>p.name+':base'),rules:['one.md']}),
      'rules/one.md':'Example',
    }});
  };
  const team=make('team',[parent('org')]);
  const org=make('org',[]);
  const source={lookup:()=>null,read:(key:HubLocator)=>key.hubNameHint==='team'?team:org};
  const result=listHubCatalog('github:team/team',{source,env});
  assert.ok(result.ok);
  assert.deepEqual(result.resolvedOrder,['org','team']);
  assert.deepEqual(result.packs[0]?.resolvedRules,['org:one.md','one.md']);
  const missingQuery=searchHubRules('github:team/team',null,{source,env});
  assert.ok(missingQuery.ok);
  assert.deepEqual(missingQuery.results,[]);
  saveProjectConfig(root,{hubs:[{remote:'github:team/org'}]});
  const project=resolveHub({repoRoot:root,env,source});
  assert.ok(project.ok);
  assert.equal(project.name,'org');
});
