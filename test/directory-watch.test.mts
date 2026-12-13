import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {EventEmitter} from 'node:events';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {watchDirectory} from '../lib/directory-watch.mjs';

type Hit=(event:string,name:string|Buffer|null)=>void;
interface Settings {recursive:boolean;persistent:boolean}
test('fallback watches four levels, skips noise, applies filters and closes every handle once',t=>{
  const root=fs.mkdtempSync(join(tmpdir(),'watch-tree-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(join(root,'a','b','c','d','e'),{recursive:true});
  fs.mkdirSync(join(root,'skip'));
  fs.mkdirSync(join(root,'race'));
  fs.writeFileSync(join(root,'document.md'),'hello');
  const hits=new Map<string,Hit>();
  const closed:string[]=[];
  const events:string[]=[];
  t.mock.method(fs,'watch',(dir:string,settings:Settings,hit:Hit)=>{
    assert.equal(settings.persistent,false);
    if(settings.recursive)throw Object.assign(new Error('unsupported'),{code:'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'});
    if(dir.endsWith('race'))fs.rmdirSync(dir);
    hits.set(dir,hit);
    const emitter=new EventEmitter();
    return Object.assign(emitter,{
      unref(){emitter.emit('error',new Error('gone'));},
      close(){closed.push(dir);if(dir===root)throw new Error('already closed');},
    });
  });
  const stop=watchDirectory(root,true,name=>name.includes('skip'),name=>events.push(name),name=>!name.endsWith('.tmp'));
  assert.equal(hits.size,6);
  assert.ok(!hits.has(join(root,'skip')));
  assert.ok(!hits.has(join(root,'a','b','c','d','e')));
  const first=hits.get(root);
  const nested=hits.get(join(root,'a','b'));
  assert.ok(first && nested);
  first('change',null);
  first('change','file.tmp');
  nested('change',Buffer.from('item.md'));
  nested('change','skip.md');
  nested('change',null);
  assert.deepEqual(events,[root.split('/').at(-1),'a/b/item.md','a/b']);
  stop();
  stop();
  assert.deepEqual(closed,[...hits.keys()]);
});

test('native subscriptions avoid fallback on unrelated failures',t=>{
  const events:string[]=[];
  let attempts=0;
  let released=0;
  t.mock.method(fs,'watch',(dir:string,settings:Settings,hit:Hit)=>{
    attempts++;
    if(dir==='flat')throw Object.assign(new Error('flat'),{code:'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'});
    if(dir==='other')throw new Error('unavailable');
    if(dir==='non-error')throw 'failed';
    if(dir==='denied')throw Object.assign(new Error('denied'),{code:'EACCES'});
    assert.equal(settings.recursive,true);
    hit('change','demo');
    return Object.assign(new EventEmitter(),{unref(){released++;},close(){}});
  });
  for(const dir of ['other','non-error','denied','native'])watchDirectory(dir,true,()=>false,name=>events.push(name))();
  assert.deepEqual(events,['demo']);
  watchDirectory('flat',false,()=>false,()=>{})();
  assert.equal(attempts,5);
  assert.equal(released,1);
});
