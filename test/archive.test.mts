import assert from 'node:assert/strict';
import test from 'node:test';
import { createTarArchive, createZipArchive, extractAutoArchive, extractTarEntries, extractZipEntries,
  isHubRelevantRelPath, normalizeVirtualRelPath } from '../lib/transports/archive.mjs';

function tarEntry(type: string, body: string): Buffer {
  const archive=createTarArchive({'rules/source.md':body},{mtimeSeconds:0});
  archive[156]=type.charCodeAt(0);
  return archive.subarray(0,archive.length-1024);
}

function pax(value: string): string {
  let result='0 '+value+'\n';
  while (Number(result.split(' ')[0])!==Buffer.byteLength(result)) result=Buffer.byteLength(result)+' '+value+'\n';
  return result;
}

test('multiple PAX entries count UTF-8 bytes and preserve subsequent paths and revision',()=>{
  const commit='f'.repeat(40);
  const tar=Buffer.concat([
    tarEntry('g',pax('comment='+commit)),
    tarEntry('x',pax('custom=🍎')+pax('path=rules/日本語.md')),
    tarEntry('0','first'),
    tarEntry('L','rules/long.md\0'),
    tarEntry('7','second'),
    tarEntry('5','skip'),
    tarEntry('g',pax('comment=not-a-commit')),
    tarEntry('x','unfinished'),
    tarEntry('x','0 empty'),
    tarEntry('x','abc invalid'),
    tarEntry('x','100 oversized'),
    tarEntry('x',pax('no pair')),
    tarEntry('x',pax('path=../outside')),
    tarEntry('0','bad'),
  ]);
  const result=extractTarEntries(tar);
  assert.equal(result.paxCommitSha,commit);
  assert.deepEqual([...result.files],[['rules/日本語.md','first'],['rules/long.md','second']]);
});

test('tar handles legacy numeric representations, empty values and prefixes',()=>{
  const tar=tarEntry('\0','text');
  tar.fill(0,124,136);
  tar[124]=128;
  tar[135]=4;
  tar.write('folder',345);
  assert.equal(extractTarEntries(tar,{filterHubFiles:false}).files.get('folder/rules/source.md'),'text');
  for(const size of ['','invalid']){
    const empty=tarEntry('0','');
    empty.fill(0,124,136);
    empty.write(size,124);
    assert.equal(extractTarEntries(empty).files.get('rules/source.md'),'');
  }
});

test('archives round trip Unicode and normalized files deterministically with root selection',()=>{
  const entries=new Map([['root/pack/rules/á.md','élève'],['root/pack/packs/z.json','{}'],['root/misc/file','skip'],
    ['root/pack/other','extra'],['root/pack/policies/p.json','{}'],['../bad','excluded']]);
  const reverse=Object.fromEntries([...entries].reverse());
  const options={stripFirstComponent:'auto',subpath:'/pack/'} as const;
  const tar=createTarArchive(entries,{gzip:true,mtimeSeconds:0});
  const zip=createZipArchive(entries);
  assert.deepEqual(tar,createTarArchive(reverse,{gzip:true,mtimeSeconds:0}));
  assert.deepEqual(zip,createZipArchive(reverse));
  for(const archive of [tar,zip]) {
    const result=extractAutoArchive(new Uint8Array(archive),options);
    assert.equal(result.format,archive===tar?'tar':'zip');
    assert.deepEqual(Object.fromEntries(result.files),{'rules/á.md':'élève','packs/z.json':'{}','policies/p.json':'{}'});
    assert.equal(extractAutoArchive(archive,{...options,filterHubFiles:false}).files.size,4);
  }
  assert.equal(extractZipEntries(new Uint8Array(zip),options).files.size,3);
  const long='rules/'+'🍎'.repeat(55)+'.md';
  assert.equal(extractTarEntries(new Uint8Array(createTarArchive({[long]:'long'}))).files.get(long),'long');
  assert.equal(extractTarEntries(createTarArchive({'top':'x'}),{stripFirstComponent:true}).files.size,0);
  for(const path of ['','a//b','a/./b','.git/index','../path']) assert.equal(normalizeVirtualRelPath(path),null);
  assert.equal(normalizeVirtualRelPath('/rules\\test.md/'),'rules/test.md');
  assert.equal(isHubRelevantRelPath('rulebook-hub.json'),true);
});

test('ZIP reader handles stored files, directories, missing headers and unsupported methods',()=>{
  const zip=createZipArchive({'rules/z.md':'value'});
  const central=zip.readUInt32LE(zip.length-6);
  assert.throws(()=>extractZipEntries(Buffer.alloc(22)),/signature/);
  const stored=Buffer.from(zip);
  stored.writeUInt16LE(0,central+10);
  stored.writeUInt32LE(5,central+20);
  stored.write('value',30+stored.readUInt16LE(26));
  assert.equal(extractZipEntries(stored,{stripFirstComponent:false}).files.get('rules/z.md'),'value');
  for(const name of ['rules/dir/','../outside']) {
    const copy=Buffer.from(zip);
    copy.write(name,central+46);
    assert.equal(extractZipEntries(copy).files.size,0);
  }
  const bad=Buffer.from(zip);
  bad[0]=0;
  assert.throws(()=>extractZipEntries(bad),/local header/);
  bad.writeUInt32LE(bad.length,central+42);
  assert.throws(()=>extractZipEntries(bad),/local header/);
  const unsupported=Buffer.from(zip);
  unsupported.writeUInt16LE(99,central+10);
  assert.throws(()=>extractZipEntries(unsupported),/compression method/);
  zip[central]=0;
  assert.equal(extractZipEntries(zip).files.size,0);
});

test('root files survive automatic filtering, including blank hub metadata',()=>{
  assert.equal(normalizeVirtualRelPath(null),null);
  const files={'rulebook-hub.json':'{}','README.md':null,'rules/example.md':'body'};
  assert.deepEqual(Object.fromEntries(extractZipEntries(createZipArchive(files)).files),{...files,'README.md':''});
  assert.equal(extractTarEntries(createTarArchive(null)).files.size,0);
  assert.equal(extractTarEntries(createTarArchive({README:'note'}),{stripFirstComponent:'auto'}).files.size,0);
});

test('single canonical directories are not mistaken for wrappers in ZIP and TAR',()=>{
  for(const name of ['rules/a.md','policies/check.json','packs/base.json']){
    const files={[name]:'sample'};
    for(const archive of [createZipArchive(files),createTarArchive(files)]){
      assert.equal(extractAutoArchive(archive,{stripFirstComponent:'auto'}).files.get(name),'sample');
    }
  }
});
