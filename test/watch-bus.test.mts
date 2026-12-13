import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {collectUiWatchSpecs,computeSnapshotRevision,createRulebookWatchBus} from '../lib/watcher.mjs';

interface WatchFixture {
  defaultCwd:string;
  env:{HOME:string;RULEBOOK_HOME:string};
  debounceMs:number;
}
function setup(t:TestContext):WatchFixture {
  const root=mkdtempSync(join(tmpdir(),'rb-watch-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {defaultCwd:root,env:{HOME:root,RULEBOOK_HOME:join(root,'home')},debounceMs:5};
}

test('fresh waiters do not acknowledge a pending revision for other subscribers',async t=>{
  const options=setup(t);
  let revision='one';
  const bus=createRulebookWatchBus({...options,buildSnapshot:()=>({revision,metrics:{count:2}})});
  t.after(()=>bus.close());
  bus.subscribe(()=>{throw new Error('observer failed')});
  const pending=bus.waitForChange({sinceRevision:revision,timeoutMs:1000});
  revision='two';
  bus.notifyManualMutation('sub/update');
  const immediate=await bus.waitForChange({sinceRevision:'one'});
  assert.ok(immediate.changed);
  assert.equal(immediate.changedScope,'sync');
  const event=await pending;
  assert.ok(event.changed);
  assert.equal(event.changedFile,'update');
  assert.equal(event.snapshot.metrics.count,2);
  assert.equal(event.revision,'two');
});

test('disposing a bus settles outstanding waits and never reopens watchers',{timeout:1500},async t=>{
  const options=setup(t);
  const bus=createRulebookWatchBus({...options,buildSnapshot:()=>({rules:['a']})});
  const pending=bus.waitForChange();
  assert.ok(bus.getWatchedDirCount()>0);
  bus.notifyManualMutation();
  bus.close();
  bus.close();
  assert.equal(bus.getWatchedDirCount(),0);
  const result=await pending;
  assert.equal(result.changed,false);
  assert.equal(result.revision,computeSnapshotRevision({rules:['a']}));
  assert.deepEqual(await bus.waitForChange(),result);
});

test('watch discovery reads registered paths even with an unreadable hub manifest',t=>{
  const options=setup(t);
  const {HOME:root,RULEBOOK_HOME:home}=options.env;
  const hub=join(root,'repo');
  for(const sub of ['rules','packs','policies','.git/refs/heads']) mkdirSync(join(hub,sub),{recursive:true});
  mkdirSync(home);
  writeFileSync(join(home,'config.json'),JSON.stringify({hubs:{team:{path:hub},absent:{path:join(root,'missing')}}}));
  writeFileSync(join(hub,'rulebook-hub.json'),'{');
  const specs=collectUiWatchSpecs(options);
  const accepts=(name:string,file:string)=>specs.find(s=>s.label==='hub:team'+name)?.filter?.(file);
  for(const filename of ['rulebook-hub.json','README.md','packs','rules','policies']) assert.equal(accepts('',filename),true);
  assert.equal(accepts('','other'),false);
  assert.equal(accepts('/.git','HEAD'),true);
  assert.equal(accepts('/.git','packed-refs'),true);
  assert.equal(accepts('/.git','index'),false);
  assert.equal(specs.filter(s=>s.label.startsWith('hub:team')).length,6);
});
