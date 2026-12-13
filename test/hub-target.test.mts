import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {git,gitAutoCommit} from '../lib/hub-git.mjs';
import {openHubTarget} from '../lib/hub-target.mjs';

function workspace(t:TestContext):string {
  const root=mkdtempSync(join(tmpdir(),'rb-hub-git-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
test('hub commits retain unrelated staged files, including the initial commit and tracked deletes',t=>{
  const root=workspace(t);
  const file=join(root,'changed.md');
  const env={...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com',GIT_CONFIG_GLOBAL:join(root,'none')};
  const commit=()=>gitAutoCommit(root,['changed.md'],'hub update',env);
  assert.deepEqual(commit(),{committed:false,reason:'hub is not a git repository'});
  git(root,['init'],env);
  assert.deepEqual(commit(),{committed:false,reason:'no files to stage'});
  writeFileSync(join(root,'unrelated.md'),'pending');
  git(root,['add','--','unrelated.md'],env);
  writeFileSync(file,'new');
  const result=commit();
  assert.ok(result.committed);
  assert.equal(result.commit,git(root,['rev-parse','--short','HEAD'],env));
  assert.equal(git(root,['ls-tree','--name-only','HEAD'],env),'changed.md');
  assert.deepEqual(commit(),{committed:false,reason:'no changes to commit'});
  rmSync(file);
  assert.ok(commit().committed);
  assert.equal(git(root,['ls-tree','--name-only','HEAD'],env),'');
  assert.equal(git(root,['diff','--cached','--name-only'],env),'unrelated.md');
  writeFileSync(join(root,'.gitignore'),'changed.md\n');
  writeFileSync(file,'ignored');
  const ignored=commit();
  assert.ok('warning' in ignored);
  assert.match(ignored.warning,/git add failed/);
  rmSync(join(root,'.gitignore'));
  const invalid=gitAutoCommit(root,['changed.md'],'',env);
  assert.ok('warning' in invalid);
  assert.match(invalid.warning,/git commit failed/);
});

test('typed targets handle stale stream handles and report local policy errors alongside valid files',t=>{
  const root=workspace(t);
  assert.equal(openHubTarget('stream://expired').ok,false);
  assert.equal(openHubTarget(root).ok,false);
  writeFileSync(join(root,'rulebook-hub.json'),'{"name":"local"}');
  const empty=openHubTarget(root);
  assert.ok(empty.ok && empty.kind==='local');
  assert.deepEqual(empty.policies,[]);
  const policies=join(root,'policies');
  mkdirSync(policies);
  mkdirSync(join(policies,'folder.json'));
  writeFileSync(join(policies,'notes.txt'),'notes');
  writeFileSync(join(policies,'broken.json'),'{');
  writeFileSync(join(policies,'data.json'),'{"id":"sample","rules":[]}');
  const target=openHubTarget(root);
  assert.ok(target.ok);
  assert.deepEqual(target.policies.map(policy=>policy.id),['broken','sample']);
  assert.match(target.policies[0]?.errors.join()??'',/Failed to parse policies\/broken.json/);
});

import {listHubs,registerHub,unregisterHub} from '../lib/hub-registration.mjs';
test('registrations preserve original timestamps and switch defaults deterministically',t=>{
  const root=workspace(t);
  const env={HOME:root,RULEBOOK_HOME:join(root,'home')};
  assert.throws(()=>registerHub({env}),/requires/);
  assert.equal(unregisterHub('constructor',{env}).ok,false);
  const first=registerHub({hubPath:'github:org/central',env});
  assert.equal(first.defaultHub,'central');
  const updated=registerHub({name:'central',remote:'github:org/new',transport:'github',env});
  assert.equal(updated.entry.registeredAt,first.entry.registeredAt);
  const local=join(root,'local');
  mkdirSync(local);
  writeFileSync(join(local,'rulebook-hub.json'),JSON.stringify({name:'local',initialized:true,extends:['central'],requiredPacks:['team']}));
  const next=registerHub({hubPath:local,setDefault:true,env});
  assert.equal(next.defaultHub,'local');
  registerHub({hubPath:join(root,'absent'),defaultBranch:null,env});
  registerHub({remote:'github:org/other',env});
  const result=listHubs(env);
  assert.deepEqual(result.hubs.map(h=>[h.name,h.streamable,h.isDefault]),[
    ['absent',false,false],['central',true,false],['local',false,true],['other',true,false],
  ]);
  assert.deepEqual(result.hubs[2]?.extends,['central']);
  assert.deepEqual(result.hubs[2]?.requiredPacks,['team']);
  assert.equal(result.hubs[2]?.initialized,true);
  assert.deepEqual(unregisterHub('central',{env}),{ok:true,removed:'central',defaultHub:'local'});
  assert.deepEqual(unregisterHub('local',{env}),{ok:true,removed:'local',defaultHub:'absent'});
  unregisterHub('absent',{env});
  assert.deepEqual(unregisterHub('other',{env}),{ok:true,removed:'other',defaultHub:null});
});

test('hub commits use literal paths for filenames with square brackets',t=>{
  const root=workspace(t);
  const env={...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com',GIT_CONFIG_GLOBAL:join(root,'none')};
  git(root,['init'],env);
  for(const name of ['[x].md','x.md']) writeFileSync(join(root,name),name);
  const result=gitAutoCommit(root,['[x].md'],'first',env);
  assert.ok(result.committed);
  assert.equal(git(root,['ls-tree','--name-only','HEAD'],env),'[x].md');
});

import {gitFailure} from '../lib/hub-git.mjs';
import {buildVirtualHubSnapshot,parseHubLocator} from '../lib/transports/index.mjs';
import {saveGlobalConfig,loadGlobalConfig} from '../lib/config.mjs';

test('stream strategies handle indexed snapshots, live reads, and failures without using a network',t=>{
  const locator=parseHubLocator('github:org/repo');
  assert.ok(locator);
  const snapshot=buildVirtualHubSnapshot({locator,files:{'rules/sample.md':'# Example'}});
  const source={lookup:()=>({locator,snapshot}),read:()=>snapshot};
  const indexed=openHubTarget(snapshot.virtualUri,{source});
  assert.ok(indexed.ok && indexed.kind==='stream');
  assert.equal(indexed.snapshot,snapshot);
  assert.deepEqual(openHubTarget(locator.raw,{source}),indexed);
  for(const failure of [new Error('offline'),'offline']){
    const broken={...source,read:()=>{throw failure}};
    assert.deepEqual(openHubTarget(locator.raw,{source:broken}),{ok:false,error:'offline'});
    assert.equal(gitFailure(failure),'offline');
  }
  assert.equal(gitFailure(Object.assign(new Error('fallback'),{stderr:' '})),'fallback');
  const root=workspace(t);
  assert.equal(openHubTarget(root,{env:{RULEBOOK_HUB_TRANSPORT:'local'}}).ok,false);
});

test('legacy remote registrations without a default branch use main',t=>{
  const root=workspace(t);
  const env={HOME:root,RULEBOOK_HOME:join(root,'home')};
  const registration=registerHub({remote:'unrecognized',env});
  assert.equal(registration.name,'hub');
  const config=loadGlobalConfig(env).config;
  config.hubs={legacy:{remote:'unrecognized'}};
  saveGlobalConfig(config,env);
  const [entry]=listHubs(env).hubs;
  assert.equal(entry?.transport,'git');
  assert.equal(entry?.defaultBranch,'main');
});
