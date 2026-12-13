import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  formatHubManifestObject,loadHubManifest,loadRawPacks,HUB_MANIFEST_FILE,writeHubManifest,
} from '../lib/hub-manifest.mjs';

test('local manifests preserve transport, pack selection and original initialization across a rewrite',t=>{
  const root=mkdtempSync(join(tmpdir(),'rb-manifest-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,HUB_MANIFEST_FILE);
  assert.equal(loadHubManifest(root),null);
  for(const bad of ['{','[]','null','{}','{"name":" "}',...['version','description','initializedAt'].map(key=>JSON.stringify({name:'test',[key]:[]}))]){
    writeFileSync(file,bad);
    assert.equal(loadHubManifest(root),null);
  }
  writeFileSync(file,'{"name":"legacy"}');
  const legacy=loadHubManifest(root);
  assert.ok(legacy);
  assert.equal(legacy.version,1);
  assert.deepEqual(legacy.defaultPacks,['base']);
  assert.deepEqual(legacy.requiredPacks,[]);
  const saved=formatHubManifestObject({name:'local'});
  assert.deepEqual(saved.extends,[]);
  assert.deepEqual(saved.defaultPacks,['base']);
  assert.deepEqual(saved.requiredPacks,[]);
  const parent={name:'a.git',transport:'git',path:'../a',remote:'example',ref:'main',include:['notes.md'],exclude:['old.md'],packs:[]};
  writeFileSync(file,JSON.stringify({...saved,description:'Local',requiredPacks:['one','one'],synthesized:false,
    extends:[null,'team',parent]}));
  const loaded=loadHubManifest(root);
  assert.ok(loaded);
  assert.equal(loaded.synthesized,false);
  assert.equal(loaded.extends[1]?.hasExplicitSelection,true);
  const written=writeHubManifest(root,loaded);
  assert.equal(written.initializedAt,saved.initializedAt);
  assert.deepEqual(written.extends,[{name:'team'},parent]);
  assert.deepEqual(written.requiredPacks,['one']);
  assert.deepEqual(loadHubManifest(root)?.extends,loaded.extends);
});

test('local packs use the snapshot decoder and ignore nested directories and non-JSON files',t=>{
  const root=mkdtempSync(join(tmpdir(),'rb-packs-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.equal(loadRawPacks(root).size,0);
  const packs=join(root,'packs');
  mkdirSync(join(packs,'folder.json'),{recursive:true});
  writeFileSync(join(packs,'readme.md'),'not JSON');
  writeFileSync(join(packs,'base.JSON'),'{}');
  writeFileSync(join(packs,'ext.json'),JSON.stringify({name:'other',description:'Example',
    rules:['rules/a.md'],policies:['policies/p','q.json'],extends:['base']}));
  const result=loadRawPacks(root);
  assert.deepEqual([...result.keys()],['base','other']);
  assert.deepEqual(result.get('other'),{name:'other',file:'packs/ext.json',description:'Example',
    rules:['a.md'],policies:['p.json','q.json'],extends:['base']});
});
