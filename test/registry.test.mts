import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test, {type TestContext} from 'node:test';
import {globalRegistryPath, saveProjectConfig, saveProjectLocalConfig} from '../lib/config.mjs';
import {discoverRulebookReposInDirectory, expandHomePath, findNearestHubRoot, hasHarnessRuleMarkers,
  loadMachineRegistry, recordHub, recordWorkspace, resolveOptimizationTargets, saveMachineRegistry} from '../lib/registry.mjs';

function temp(t:TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'rb-machine-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}

test('directory scan batches workspaces and hubs into one atomic registry update', t=>{
  const root = temp(t);
  const env = {HOME:root,RULEBOOK_HOME:join(root,'state')};
  const scan = join(root,'scan');
  const hub = join(scan,'shared');
  fs.mkdirSync(hub,{recursive:true});
  fs.writeFileSync(join(hub,'rulebook-hub.json'),JSON.stringify({
    name:'Team',defaultBranch:'next',extends:['base:common',{name:'global'},null],requiredPacks:['base'],
  }));
  const projects = ['a','b','c'].map(name=>join(scan,name,'app'));
  for (const repo of projects) {
    saveProjectConfig(repo,{hubs:[{name:'Team'}]});
    saveProjectLocalConfig(repo,{hubLocalPaths:{Team:hub}});
    fs.writeFileSync(join(repo,'.rules','main.md'),'# One');
  }
  for (const hidden of ['node_modules','.temp']) saveProjectConfig(join(scan,hidden),{});
  fs.mkdirSync(join(scan,'plain','.git'),{recursive:true});
  saveProjectConfig(join(scan,'plain','nested'),{});
  const rename = t.mock.method(fs,'renameSync');
  const found = discoverRulebookReposInDirectory(scan,{env});
  assert.equal(rename.mock.callCount(),1);
  assert.deepEqual(found,{projects,hubs:[hub]});
  const reg = loadMachineRegistry(env);
  assert.deepEqual(Object.keys(reg.workspaces).sort(),projects);
  for (const repo of projects) assert.equal(reg.workspaces[repo]?.ruleCount,1);
  assert.deepEqual(reg.hubs['Team']?.extends,['base','global']);
  assert.equal(reg.hubs['Team']?.defaultBranch,'next');
  assert.deepEqual(reg.hubs['Team']?.subscribers.slice().sort(),projects);
  assert.deepEqual(resolveOptimizationTargets({env,cwd:root,repos:['APP','app','TEAM']}).projects,projects);
  assert.equal(resolveOptimizationTargets({env,cwd:root,repos:['team']}).primaryHub,hub);
  assert.equal(findNearestHubRoot(join(hub,'sub')),hub);
  assert.deepEqual(resolveOptimizationTargets({env,cwd:hub}).projects,projects);
  assert.equal(resolveOptimizationTargets({env,cwd:root,scope:'global'}).mode,'global-only');
});

test('registry preserves healthy entries beside malformed records and prunes missing roots only when requested',t=>{
  const root = temp(t);
  const env = {HOME:root,RULEBOOK_HOME:join(root,'state')};
  const repo = join(root,'example');
  assert.equal(recordWorkspace('',{env}),null);
  assert.equal(recordWorkspace(repo,{env}),null);
  assert.equal(recordHub({env}),null);
  saveProjectConfig(repo,{});
  const entry = recordWorkspace(repo,{env});
  assert.ok(entry);
  const hub = recordHub({env,name:'remote',remote:'example',subscriber:'global'});
  assert.ok(hub);
  const file = globalRegistryPath(env);
  fs.writeFileSync(file,JSON.stringify({
    workspaces:{[repo]:entry,invalid:{repoRoot:1}}, hubs:{remote:hub,broken:{name:false}},
  }));
  const reg = loadMachineRegistry(env);
  assert.deepEqual(reg.workspaces,{[repo]:entry});
  assert.deepEqual(reg.hubs,{remote:hub});
  fs.rmSync(repo,{recursive:true});
  assert.equal(Object.keys(loadMachineRegistry(env).workspaces).length,0);
  assert.deepEqual(loadMachineRegistry(env,{pruneMissing:false}).workspaces,reg.workspaces);
  fs.writeFileSync(file,'{');
  assert.deepEqual(loadMachineRegistry(env).workspaces,{});
  assert.equal(saveMachineRegistry(reg,{RULEBOOK_HOME:file}),false);
  assert.equal(fs.readFileSync(file,'utf8'),'{');
});

test('target resolution reports missing directories and names, and honors traversal bounds',t=>{
  const root = temp(t);
  const env = {HOME:root,RULEBOOK_HOME:join(root,'state')};
  const repo = join(root,'nested');
  fs.mkdirSync(join(repo,'.git'),{recursive:true});
  fs.writeFileSync(join(repo,'AGENTS.md'),'hello');
  assert.equal(hasHarnessRuleMarkers(repo),true);
  assert.equal(expandHomePath('~',env),root);
  assert.equal(expandHomePath('~/nested',env),repo);
  assert.equal(expandHomePath('~\\nested',env),repo);
  assert.equal(expandHomePath('  ',env),'');
  assert.deepEqual(discoverRulebookReposInDirectory('',{env}).projects,[]);
  assert.deepEqual(discoverRulebookReposInDirectory(root,{env,maxDepth:0}).projects,[]);
  assert.deepEqual(discoverRulebookReposInDirectory(root,{env,maxDepth:1}).projects,[repo]);
  const result = resolveOptimizationTargets({env,cwd:root,repos:['absent'],hubNames:['unknown'],directories:[join(root,'missing'),root],maxDepth:0});
  assert.equal(result.warnings.length,4);
  assert.deepEqual(resolveOptimizationTargets({env,cwd:root,repos:['~/nested']}).projects,[repo]);
});

test('refresh removes disabled and removed subscribers while keeping independent records',t=>{
  const root = temp(t);
  const env = {HOME:root,RULEBOOK_HOME:join(root,'state')};
  const repo = join(root,'repo');
  const other = join(root,'manual');
  fs.mkdirSync(other);
  recordHub({env,name:'a',subscriber:other});
  saveProjectConfig(repo,{hubs:[{name:'a'},{name:'b'}]});
  recordWorkspace(repo,{env});
  assert.deepEqual(loadMachineRegistry(env).hubs['a']?.subscribers,[other,repo]);
  saveProjectConfig(repo,{hubs:[{name:'a',enabled:false}]});
  recordWorkspace(repo,{env});
  const reg = loadMachineRegistry(env);
  assert.deepEqual(reg.hubs['a']?.subscribers,[other]);
  assert.deepEqual(reg.hubs['b']?.subscribers,[]);
  fs.rmSync(other,{recursive:true});
  assert.deepEqual(loadMachineRegistry(env).hubs['a']?.subscribers,[]);
});
