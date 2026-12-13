import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { journalLocation, commitDurably, recoverFiles } from '../lib/journal.mjs';
import type { JournalLocation } from '../lib/journal-contracts.mjs';

interface Sandbox {
  readonly home: string;
  readonly directory: string;
  readonly location: JournalLocation;
  readonly env: NodeJS.ProcessEnv;
  kill(count: number): void;
  assertRestored(): void;
}

function workspace(t: TestContext, global=false): Sandbox {
  const home = mkdtempSync(join(tmpdir(), 'rb-crash-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const directory=join(home,global?'config/rules':'.rules');
  const env={ HOME: home, RULEBOOK_HOME: join(home,'config'), HARNESS_SPI_HOME:join(home,'spi'),
    NODE_V8_COVERAGE:process.env['NODE_V8_COVERAGE'] };
  const location=journalLocation(directory,env);
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,'one.md'),'first',{mode:0o600});
  writeFileSync(join(directory,'two.md'),'second',{mode:0o640});
  return { home, directory, location, env,
    kill(count) {
      const result=spawnSync(process.execPath,['--experimental-strip-types',resolve('test/fixtures/interrupted-write.mts'),directory,String(count)],{env,encoding:'utf8'});
      assert.equal(result.signal,'SIGKILL',result.stderr);
      assert.equal(statSync(location.file).mode & 0o777,0o600);
    },
    assertRestored() {
      assert.equal(readFileSync(join(directory,'one.md'),'utf8'),'first');
      assert.equal(readFileSync(join(directory,'two.md'),'utf8'),'second');
      assert.equal(statSync(join(directory,'one.md')).mode & 0o777,0o600);
      assert.equal(existsSync(join(directory,'three.md')),false);
      assert.deepEqual(readdirSync(dirname(location.file)),[]);
    },
  };
}

test('restore after SIGKILL at each write boundary, including before journal retirement', t=>{
  for (const count of [1,2,3]) {
    const scope=workspace(t);
    scope.kill(count);
    assert.throws(()=>recoverFiles(scope.location,true), /Pending Rulebook/);
    assert.equal(readFileSync(join(scope.directory,'one.md'),'utf8'),'replacement');
    recoverFiles(scope.location);
    recoverFiles(scope.location);
    scope.assertRestored();
  }
});

test('recovery checks every destination before modifying any of them and preserves concurrent edits', t=>{
  const scope=workspace(t);
  scope.kill(3);
  const first=join(scope.directory,'one.md');
  writeFileSync(first,'independent change');
  assert.throws(()=>recoverFiles(scope.location),/Concurrent edit/);
  assert.equal(readFileSync(first,'utf8'),'independent change');
  assert.equal(readFileSync(join(scope.directory,'three.md'),'utf8'),'created');
  writeFileSync(first,'replacement');
  recoverFiles(scope.location);
  scope.assertRestored();
});

test('concurrent writers cannot publish a second record or recover a live writer', t=>{
  const scope=workspace(t);
  const desired=new Map([[join(scope.directory,'one.md'),'after']]);
  commitDurably(scope.location,desired,new Map(),()=>{
    assert.throws(()=>recoverFiles(scope.location),/in progress/);
    assert.throws(()=>commitDurably(scope.location,new Map([[join(scope.directory,'other'),'new']]),new Map()),/EEXIST/);
  });
  commitDurably(scope.location,desired,new Map());
  assert.equal(existsSync(scope.location.file),false);
  assert.throws(()=>commitDurably(scope.location,new Map([[join(scope.directory,'one.md'),'next']]),new Map(),()=>{
    throw new Error('cancelled');
  }),/cancelled/);
  assert.equal(readFileSync(join(scope.directory,'one.md'),'utf8'),'after');
  assert.deepEqual(readdirSync(dirname(scope.location.file)),[]);
});

test('malformed or mismatched journals cannot change files',t=>{
  const scope=workspace(t);
  mkdirSync(dirname(scope.location.file),{recursive:true});
  const valid={scope:scope.location.scope,version:1,id:'a'.repeat(36),pid:process.pid,entries:[]};
  const entry={key:join(scope.directory,'one.md'),before:'first',afterDigest:'absent',mode:null};
  for(const record of [null,{}, {...valid,scope:'elsewhere'}, {...valid,version:2},{...valid,id:'short'},
    {...valid,pid:-1},{...valid,entries:{}}, ...[null,{}, {...entry,key:'relative'}, {...entry,before:2},
      {...entry,afterDigest:'bad'}, {...entry,mode:0o1000}, {...entry,mode:-1}].map(value=>({...valid,entries:[value]}))]){
    writeFileSync(scope.location.file,JSON.stringify(record));
    assert.throws(()=>recoverFiles(scope.location),/Invalid recovery journal/);
  }
  assert.equal(readFileSync(join(scope.directory,'one.md'),'utf8'),'first');
});

test('project, global and embedded sync recover before reading canonical files, checks leave state untouched',t=>{
  for(const target of ['project','global','embedded']){
    const scope=workspace(t,target==='global');
    const cli=resolve('scripts/rulebook.mjs');
    const args=target==='global'?['--global']:[];
    const options={cwd:scope.home,env:scope.env,encoding:'utf8'} as const;
    rmSync(scope.directory,{recursive:true});
    const init=spawnSync(process.execPath,[cli,'init',...args,...(target==='embedded'?['--embed-sync']:[])],options);
    assert.equal(init.status,0,init.stdout+init.stderr);
    writeFileSync(join(scope.directory,'one.md'),'---\nmode: always\n---\nOne');
    writeFileSync(join(scope.directory,'two.md'),'---\nmode: always\n---\nTwo');
    scope.kill(2);
    const run=target==='embedded'?[join(scope.directory,'sync.mjs')]:[cli,'sync',...args];
    const check=spawnSync(process.execPath,[...run,'--check'],options);
    assert.notEqual(check.status,0);
    assert.match(check.stdout+check.stderr,/Pending Rulebook/);
    assert.equal(existsSync(join(scope.directory,'two.md')),false);
    const recovery=spawnSync(process.execPath,run,options);
    assert.equal(recovery.status,0,recovery.stdout+recovery.stderr);
    assert.match(readFileSync(join(scope.directory,'two.md'),'utf8'),/Two/);
    assert.equal(existsSync(scope.location.file),false);
  }
});

test('recovery follows stale ownership, rejects cycles and notices generation changes',t=>{
  const {location,directory}=workspace(t);
  assert.equal(journalLocation(directory,{}).scope,location.scope);
  assert.equal(journalLocation(directory,{USERPROFILE:'profile'}).scope,location.scope);
  mkdirSync(dirname(location.file),{recursive:true});
  const record={scope:location.scope,version:1,id:'a'.repeat(36),pid:123456,entries:[]};
  const claim=location.file+'.'+record.id;
  const next={...record,id:'b'.repeat(36)};
  const missing=Object.assign(new Error('missing'),{code:'ESRCH'});
  const probe=t.mock.method(process,'kill',()=>{throw missing});
  writeFileSync(location.file,JSON.stringify(record));
  writeFileSync(claim,JSON.stringify(record));
  assert.throws(()=>recoverFiles(location),/Cyclic/);
  writeFileSync(claim,JSON.stringify(next));
  recoverFiles(location);
  assert.deepEqual(readdirSync(dirname(location.file)),[]);
  writeFileSync(location.file,JSON.stringify(record));
  probe.mock.mockImplementation(()=>{throw new Error('indeterminate')});
  assert.throws(()=>recoverFiles(location),/indeterminate/);
  probe.mock.mockImplementation(()=>{
    writeFileSync(location.file,JSON.stringify(next));
    throw missing;
  });
  assert.throws(()=>recoverFiles(location),/changed during recovery/);
  assert.equal(readFileSync(location.file,'utf8'),JSON.stringify(next));
});

test('incomplete in-process restoration retains the recovery record',t=>{
  const {directory,location}=workspace(t);
  const file=join(directory,'one.md');
  assert.throws(()=>commitDurably(location,new Map([[file,'next']]),new Map(),()=>{
    writeFileSync(file,'concurrent edit');
    throw new Error('cancelled');
  }), AggregateError);
  assert.ok(existsSync(location.file));
  assert.equal(readFileSync(file,'utf8'),'concurrent edit');
});

test('interrupted byte restores preserve non-UTF8 originals and normal text journals stay readable',t=>{
  const {directory,env,location}=workspace(t);
  const target=join(directory,'raw.bin');
  const original=Buffer.from([0,128,255,99]);
  writeFileSync(target,original);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {journalLocation,commitDurably} from './lib/journal.mjs';
    const [root,file]=process.argv.slice(1);
    commitDurably(journalLocation(root),new Map([[file,'YWJj']]),new Map(),()=>process.kill(process.pid,'SIGKILL'),'base64');
  `,directory,target],{env,encoding:'utf8'});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  assert.equal(readFileSync(target,'utf8'),'abc');
  recoverFiles(location);
  assert.deepEqual(readFileSync(target),original);
});
