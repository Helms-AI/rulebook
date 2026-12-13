import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {subscribeToHub,unsubscribeFromHub,reorderHubSubscriptions} from '../lib/hub-subscriptions.mjs';
import {saveProjectConfig,loadConfig,globalConfigPath,configPath,localConfigPath,loadProjectLocalConfig} from '../lib/config.mjs';
import {journalLocation,recoverFiles} from '../lib/journal.mjs';

interface Fixture {
  env:NodeJS.ProcessEnv;
  repoRoot:string;
  hubPath:string;
  pull:false;
}
function setup(t:TestContext):Fixture {
  const root=mkdtempSync(join(tmpdir(),'rb-sub-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repoRoot=join(root,'project');
  const hubPath=join(root,'hub');
  for(const dir of [repoRoot,join(hubPath,'rules'),join(hubPath,'packs')]) mkdirSync(dir,{recursive:true});
  writeFileSync(join(hubPath,'rulebook-hub.json'),'{"name":"example"}');
  writeFileSync(join(hubPath,'packs','base.json'),'{"rules":["a.md"]}');
  writeFileSync(join(hubPath,'packs','cycle.json'),'{"extends":["cycle"]}');
  for(const name of ['a','b']) writeFileSync(join(hubPath,'rules',name+'.md'),'---\nmode: always\n---\n'+name);
  return {repoRoot,hubPath,env:{HOME:root,RULEBOOK_HOME:join(root,'config')},pull:false};
}

test('reject invalid targets before registering hubs or changing legacy configuration',t=>{
  const options=setup(t);
  const {env,repoRoot}=options;
  assert.equal(subscribeToHub().ok,false);
  assert.equal(unsubscribeFromHub().ok,false);
  assert.equal(reorderHubSubscriptions().ok,false);
  for(const scope of ['project','global'] as const){
    const file=scope==='project'?configPath(repoRoot):globalConfigPath(env);
    if(scope==='project'){
      assert.equal(subscribeToHub(options).ok,false);
      assert.equal(unsubscribeFromHub({...options,hubName:'missing'}).ok,false);
      assert.equal(reorderHubSubscriptions(options).ok,false);
      assert.equal(existsSync(globalConfigPath(env)),false);
    }
    mkdirSync(join(file,'..'),{recursive:true});
    const text='{"version":1}';
    writeFileSync(file,text);
    for(const op of [subscribeToHub,unsubscribeFromHub,reorderHubSubscriptions]){
      assert.equal(op({...options,scope,hubName:'missing'}).ok,false);
      assert.equal(readFileSync(file,'utf8'),text);
    }
  }
});

test('project config, ignore file and local path recover together after SIGKILL at each write',t=>{
  for(const step of [1,2,3]){
    const options=setup(t);
    const {env,repoRoot,hubPath}=options;
    saveProjectConfig(repoRoot,{});
    const before=readFileSync(configPath(repoRoot),'utf8');
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import {subscribeToHub} from './lib/hub-subscriptions.mjs';
      let writes=0;
      subscribeToHub({repoRoot:process.argv[1],hubPath:process.argv[2],pull:false,onWrite(){
        if(++writes===Number(process.argv[3])) process.kill(process.pid,'SIGKILL');
      }});
    `,repoRoot,hubPath,String(step)],{env,encoding:'utf8'});
    assert.equal(child.signal,'SIGKILL',child.stderr);
    const dir=join(repoRoot,'.rules');
    const location=journalLocation(dir,env);
    assert.equal(existsSync(location.file),true);
    recoverFiles(location);
    assert.equal(readFileSync(configPath(repoRoot),'utf8'),before);
    assert.equal(existsSync(localConfigPath(repoRoot)),false);
    assert.equal(existsSync(join(dir,'.gitignore')),false);
    const result=subscribeToHub(options);
    assert.ok(result.ok);
    assert.equal(loadProjectLocalConfig(repoRoot).data.hubLocalPaths['example'],hubPath);
    assert.equal(readFileSync(configPath(repoRoot),'utf8').includes(hubPath),false);
    assert.ok(unsubscribeFromHub({...options,hubName:'example'}).ok);
    assert.deepEqual(loadProjectLocalConfig(repoRoot).data.hubLocalPaths,{});
  }
});

test('ordering is deterministic and pack promotion removes redundant includes in either order',t=>{
  const options=setup(t);
  const {env,repoRoot}=options;
  saveProjectConfig(repoRoot,{});
  assert.equal(subscribeToHub({repoRoot,env,hubName:'missing'}).ok,false);
  for(const include of [['a.md','base','b.md'],['packs/base.json','a','rules/b.md']]){
    const result=subscribeToHub({...options,hubName:'a',include});
    assert.ok(result.ok);
    assert.deepEqual(result.subscription.packs,['base']);
    assert.deepEqual(result.subscription.include,['b.md']);
  }
  const names=()=>loadConfig(repoRoot).config.hubs.map(h=>h.name);
  subscribeToHub({...options,hubName:'b',before:'a'});
  subscribeToHub({...options,hubName:'c',after:'b'});
  assert.deepEqual(names(),['b','c','a']);
  subscribeToHub({...options,hubName:'a',position:0,before:'missing',after:'missing'});
  assert.deepEqual(names(),['a','b','c']);
  subscribeToHub({...options,hubName:'a',position:99,packs:['missing','cycle']});
  assert.deepEqual(names(),['b','c','a']);
  for(const order of [['a'],['a','b','missing'],['a','b','b']]){
    assert.equal(reorderHubSubscriptions({...options,order}).ok,false);
  }
  assert.ok(reorderHubSubscriptions({...options,order:['a','b','c']}).ok);
  assert.deepEqual(names(),['a','b','c']);
  for(const scope of ['global','project'] as const){
    assert.equal(unsubscribeFromHub({...options,scope,hubName:'missing'}).ok,false);
  }
});
