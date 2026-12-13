import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {resolveHubGraph,normalizeBodyForComparison} from '../lib/hub-graph.mjs';
import {globalRulesDir,saveGlobalConfig} from '../lib/config.mjs';
import type {Selection,HubGraph} from '../lib/hub-graph-contracts.mjs';

interface Fixture {
  root:string;
  env:NodeJS.ProcessEnv;
  put:(file:string,text:string)=>void;
  graph:(...subscriptions:Selection[])=>HubGraph;
}
function setup(t:TestContext):Fixture {
  const root=mkdtempSync(join(tmpdir(),'rb-selection-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={HOME:root,RULEBOOK_HOME:join(root,'config')};
  const put=(file:string,text:string)=>writeFileSync(join(root,file),text);
  const graph=(...subscriptions:Selection[])=>resolveHubGraph({repoRoot:root,env,subscriptions});
  for (const folder of ['rules','policies','packs']) mkdirSync(join(root,'org',folder),{recursive:true});
  put('org/rulebook-hub.json',JSON.stringify({name:'org',requiredPacks:['base']}));
  put('org/packs/base.json',JSON.stringify({rules:['a.md','b.md'],policies:['team','other']}));
  put('org/rules/a.md','---\nmode: always\nlocked: true\n---\nImportant\n');
  put('org/rules/b.md','---\nmode: always\n---\nExtra\n');
  for(const id of ['team','other']) put('org/policies/'+id+'.json',JSON.stringify({
    id,locked:id==='team',rules:[{kind:'command',pattern:['format']}],
  }));
  return {root,env,put,graph};
}
const org={name:'org',path:'org'};
test('include selection normalizes paths, detects invalid members and preserves provenance',t=>{
  const {put,graph}=setup(t);
  const include=['rules/a.md','policies/team','other.json','skip.md'];
  const result=graph({...org,include,exclude:['skip.md']});
  assert.ok(result.ok,result.errors.join());
  assert.equal(result.desiredFiles.size,4);
  assert.deepEqual([...result.nodes.get('org')?.requestedInclude ?? []],['a.md','policies/team','other.json','skip.md']);
  put('org/policies/broken.json','{');
  const invalid=graph({...org,include:['missing.md','missing.json','broken.json']});
  assert.match(invalid.errors.join(),/missing.md/);
  assert.match(invalid.errors.join(),/missing.json/);
  assert.match(invalid.errors.join(),/Failed to parse/);
  put('org/rulebook-hub.json',JSON.stringify({name:'org',requiredPacks:['gone']}));
  const missing=graph({...org,packs:['wrong']});
  assert.match(missing.errors.join(),/gone/);
  assert.match(missing.errors.join(),/wrong/);
  assert.equal(graph({name:'unknown'}).ok,false);
  assert.match(graph({_absPath:join(t.name,'missing')}).errors.join(),/does not exist/);
});

test('required pack selection respects qualified optional exclusions and reports locked policy conflicts',t=>{
  const {graph}=setup(t);
  const result=graph({...org,exclude:['org/b.md','org/policies/other.json']});
  assert.ok(result.ok,result.errors.join());
  assert.deepEqual([...result.desiredFiles.keys()],['hub/org/a.md','hub/org/policies/team.json']);
  const bad=graph({...org,exclude:['org/a.md','policies/team.json']});
  assert.match(bad.errors.join(),/locked rule/);
  assert.match(bad.errors.join(),/locked policy/);
});

test('multiple parents retain each contribution and honor explicit direct pins',t=>{
  const {root,put,graph}=setup(t);
  for(const child of ['left','right']){
    mkdirSync(join(root,child,'packs'),{recursive:true});
    put(child+'/rulebook-hub.json',JSON.stringify({name:child,extends:[{name:'org',path:'../org',ref:child}],requiredPacks:['child']}));
    put(child+'/packs/child.json',JSON.stringify({extends:['org:base']}));
  }
  const left={name:'left',path:'left',packs:['child']};
  const right={name:'right',path:'right',packs:['child']};
  assert.match(graph(left,right).errors.join(),/conflicting transitive ref/);
  const pinned=graph(left,right,{...org,ref:'stable'});
  assert.ok(pinned.ok,pinned.errors.join());
  for(const item of pinned.desiredFiles.values()) assert.deepEqual([...item.viaHubs],['left','right']);
  const conflict=graph({...left,exclude:['a.md','policies/team.json']});
  assert.match(conflict.errors.join(),/locked policy/);
  assert.match(conflict.errors.join(),/locked rule/);
  assert.equal(graph(org,left).nodes.get('org')?.requestedRef,'left');
  put('left/rulebook-hub.json',JSON.stringify({name:'left',extends:[{name:'org',path:'../org',exclude:['a.md']}]}));
  assert.match(graph(left).errors.join(),/child hub "left"/);
  rmSync(join(root,'org/rulebook-hub.json'));
  assert.match(graph({path:'org'}).errors.join(),/not initialized/);
});

test('only an active global locked body can satisfy a direct exclusion',t=>{
  const {env,root}=setup(t);
  const run=()=>resolveHubGraph({env,repoRoot:root,allowGlobalLockedExcludes:true,subscriptions:[{...org,exclude:['a.md']}]});
  assert.equal(run().ok,false);
  saveGlobalConfig({global:{installed:true,harnesses:['codex']}},env);
  const rules=globalRulesDir(env);
  mkdirSync(rules,{recursive:true});
  const file=join(rules,'note.md');
  writeFileSync(file,'---\nmode: always\n---\nImportant');
  assert.equal(run().ok,false);
  writeFileSync(file,'---\nmode: always\nlocked: true\n---\nImportant  \r\n');
  const result=run();
  assert.ok(result.ok,result.errors.join());
  assert.equal(result.desiredFiles.has('hub/org/a.md'),false);
  assert.equal(normalizeBodyForComparison(''),'');
});

test('required-only locked policies cannot be dropped by qualified direct exclusions',t=>{
  const {graph}=setup(t);
  const result=graph({...org,packs:[],hasExplicitSelection:true,exclude:['org/policies/team.json']});
  assert.equal(result.ok,false);
  assert.match(result.errors.join(),/locked policy/);
});

test('an unreadable global rule inventory cannot satisfy an exclusion',t=>{
  const {env,root}=setup(t);
  saveGlobalConfig({global:{installed:true}},env);
  writeFileSync(globalRulesDir(env),'not a directory');
  const result=resolveHubGraph({env,repoRoot:root,allowGlobalLockedExcludes:true,subscriptions:[{...org,exclude:['a.md']}]});
  assert.equal(result.ok,false);
  assert.match(result.errors.join(),/locked rule/);
});
