import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {commitHubChanges,planHubChanges} from '../lib/hub-materialization.mjs';
import {journalLocation,recoverFiles} from '../lib/journal.mjs';
import type {MaterializedFile} from '../lib/hub-materialization-contracts.mjs';

function temp(t:TestContext):string {
  const home=fs.mkdtempSync(join(tmpdir(),'rb-hub-txn-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}

test('interrupted rule, policy, removal and lock publication recover together for both scopes',t=>{
  for(const global of [false,true]){
    for(const count of [1,2,3,4]){
      const home=temp(t);
      const root=join(home,global?'rules':'.rules');
      const lockFile=join(global?home:root,'hub-lock.json');
      fs.mkdirSync(root);
      fs.writeFileSync(join(root,'one.md'),'initial\r\n');
      fs.writeFileSync(join(root,'old.md'),'obsolete');
      fs.writeFileSync(lockFile,'original');
      const env={HOME:home,NODE_V8_COVERAGE:process.env['NODE_V8_COVERAGE']};
      const run=spawnSync(process.execPath,['--experimental-strip-types',resolve('test/fixtures/interrupted-hub.mts'),root,lockFile,String(count)],{env,encoding:'utf8'});
      assert.equal(run.signal,'SIGKILL',run.stderr);
      const location=journalLocation(root,env);
      assert.throws(()=>recoverFiles(location,true),/Pending/);
      recoverFiles(location);
      recoverFiles(location);
      assert.equal(fs.readFileSync(join(root,'one.md'),'utf8'),'initial\r\n');
      assert.equal(fs.readFileSync(join(root,'old.md'),'utf8'),'obsolete');
      assert.equal(fs.existsSync(join(root,'policies','new.json')),false);
      assert.equal(fs.readFileSync(lockFile,'utf8'),'original');
    }
  }
});

test('locked and unlocked conflicts block the batch, and concurrent changes roll it back',t=>{
  const root=temp(t);
  const location=journalLocation(root,{HOME:root});
  const lockFile=join(root,'hub-lock.json');
  const entry:MaterializedFile={originHub:'demo',kind:'rule',hubRel:'test.md',locked:false,viaHubs:new Set(),content:'next',sha:'different'};
  const files=['before','after','edited','pruned','unchanged'];
  for(const file of files) fs.writeFileSync(join(root,file),'now\r\n');
  const input={targetRulesRoot:root,force:false,prevFilesMap:{before:{locked:true,sha256:'previous'},after:{sha256:'previous'},edited:{sha256:'previous'},pruned:{sha256:'previous'},gone:{}},
    desiredFiles:new Map([['before',entry],['after',{...entry,locked:true}],['edited',entry],['unchanged',{...entry,sha:createHash('sha256').update('now\n').digest('hex')}]])};
  const blocked=planHubChanges(input);
  assert.equal(blocked.lockedTampered.length,2);
  assert.equal(blocked.conflicts.length,4);
  assert.deepEqual(blocked.unchanged,['unchanged']);
  assert.throws(()=>commitHubChanges({location,diff:blocked,lockFile,before:null,after:null}),/modified locally/);
  const diff=planHubChanges({...input,force:true});
  assert.deepEqual(diff.updated,['before','after','edited']);
  assert.deepEqual(diff.pruned,['pruned']);
  fs.writeFileSync(lockFile,'concurrent');
  assert.throws(()=>commitHubChanges({location,diff,lockFile,before:null,after:'new'}),/Concurrent edit/);
  for(const file of files) assert.equal(fs.readFileSync(join(root,file),'utf8'),'now\r\n');
  commitHubChanges({location,diff,lockFile,before:'concurrent',after:'concurrent'});
  assert.equal(fs.readFileSync(lockFile,'utf8'),'concurrent');
  assert.equal(fs.existsSync(join(root,'pruned')),false);
});
