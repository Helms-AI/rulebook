import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test,{type TestContext} from 'node:test';
import {adoptScope,absorbHarnessChanges,createBackupSnapshot,listBackupSnapshots,restoreBackupSnapshot,
  readLastNotice,discoverUnmanagedScopeFiles} from '../lib/adopt.mjs';
import {backupsDir,lastNoticePath} from '../lib/config.mjs';

function home(t:TestContext):string {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'rb-adopt-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function write(path:string,body:string):void {
  fs.mkdirSync(dirname(path),{recursive:true});
  fs.writeFileSync(path,body);
}

test('restore verifies every backup entry before writing, including binary content',t=>{
  const repoRoot=home(t);
  const options={repoRoot};
  assert.equal(createBackupSnapshot(options),null);
  assert.deepEqual(listBackupSnapshots(options),[]);
  assert.equal(restoreBackupSnapshot('missing',options).ok,false);
  const one=join(repoRoot,'first.md');
  const two=join(repoRoot,'second.md');
  const bytes=Buffer.from([255,0,128]);
  write(one,'first');
  fs.writeFileSync(two,bytes);
  const backup=createBackupSnapshot({...options,files:[one,two,one]});
  assert.ok(backup);
  const dir=join(backupsDir(repoRoot),backup.backupId);
  assert.equal(backup.files.length,2);
  const second=backup.files[1];
  assert.ok(second);
  const copy=join(dir,second.storedRel);
  const restore=()=>restoreBackupSnapshot(backup.backupId,options);
  write(one,'new');
  write(two,'changed');
  for(const corrupted of ['X','abc',null]){
    if(corrupted===null) fs.unlinkSync(copy);
    else write(copy,corrupted);
    assert.equal(restore().ok,false);
    assert.equal(fs.readFileSync(one,'utf8'),'new');
    assert.equal(fs.readFileSync(two,'utf8'),'changed');
  }
  fs.writeFileSync(copy,bytes);
  assert.deepEqual(restore(),{ok:true,backupId:backup.backupId,scope:'project',restored:[one,two]});
  assert.deepEqual(fs.readFileSync(two),bytes);
  const manifest=join(dir,'manifest.json');
  for(const raw of ['{','null','{}',JSON.stringify({...backup,files:[{}]}),JSON.stringify({...backup,files:[{...second,storedRel:'../../bad'}]})]){
    write(manifest,raw);
    assert.equal(restore().ok,false);
  }
  write(manifest,'{}');
  write(join(backupsDir(repoRoot),'ignored','manifest.json'),'{');
  write(join(backupsDir(repoRoot),'other'),'');
  fs.mkdirSync(join(backupsDir(repoRoot),'empty'));
  assert.deepEqual(listBackupSnapshots(options),[]);
});

test('native adoption previews provider metadata and preserves mixed or duplicate policies',t=>{
  const repoRoot=home(t);
  const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'state'),HARNESS_SPI_HOME:join(repoRoot,'spi')};
  const options={env,repoRoot,embedSync:false,harnesses:['codex']};
  const instruction='# Existing instructions';
  for(const path of ['AGENTS.md','CLAUDE.md']) write(join(repoRoot,path),instruction);
  write(join(repoRoot,'CLAUDE.local.md'),'personal');
  write(join(repoRoot,'.claude/rules/empty.md'),' ');
  write(join(repoRoot,'.claude/rules/core.md'),'---\npaths: src/**\n---\nClaude');
  write(join(repoRoot,'.cursor/rules/core.mdc'),'---\nglobs: "**/src/*.ts"\n---\nCursor');
  write(join(repoRoot,'.cursor/rules/other.mdc'),'Text');
  write(join(repoRoot,'.github/instructions/check.instructions.md'),'---\napplyTo: docs/**\n---\nDocumentation');
  write(join(repoRoot,'.agents/rules/test.md'),'---\ntrigger: manual\n---\nManual');
  const dir=join(repoRoot,'.codex/rules');
  const valid='prefix_rule(pattern=["format"],decision="prompt")';
  const mixed=valid+'\nnetwork_rule(host="example.org",decision="unknown")';
  write(join(dir,'mixed.rules'),mixed);
  write(join(dir,'test.rules'),valid);
  write(join(dir,'TEST!.rules'),valid);
  write(join(dir,'test+.rules'),valid);
  write(join(dir,'empty.rules'),'# notes');
  const discovered=discoverUnmanagedScopeFiles(options);
  assert.ok(discovered.rules.some(item=>item.mode==='glob'));
  assert.ok(discovered.rules.some(item=>item.mode==='manual'));
  const preview=adoptScope({...options,dryRun:true});
  assert.ok(preview.dryRun);
  assert.ok(preview.plannedRules.some(rule=>rule.sources.length===2));
  assert.ok(preview.preserved.some(item=>item.reason.includes('invalid network')));
  assert.ok(preview.preserved.some(item=>item.reason.includes('already exists')));
  assert.ok(!fs.existsSync(join(repoRoot,'.rules')));
  const applied=adoptScope(options);
  assert.ok(!applied.dryRun);
  assert.ok(applied.ok);
  assert.equal(fs.readFileSync(join(dir,'mixed.rules'),'utf8'),mixed);
  assert.equal(readLastNotice(options)?.action,'adopt');
  assert.equal(fs.existsSync(join(dir,'test.rules')),false);
});

test('event absorption respects scope, reports changes and validates notices',t=>{
  const repoRoot=home(t);
  const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'state'),HARNESS_SPI_HOME:join(repoRoot,'spi')};
  assert.equal(absorbHarnessChanges({env}).ok,false);
  assert.throws(()=>discoverUnmanagedScopeFiles(),/repoRoot/);
  const opts={env,repoRoot};
  assert.equal(readLastNotice(opts),null);
  assert.ok(adoptScope({...opts,embedSync:false,harnesses:['codex']}).ok);
  const file=join(repoRoot,'.codex/rules/demo.rules');
  write(file,'prefix_rule(pattern=["format"],decision="prompt")');
  const event={fromEvent:true,env,spiEvent:{data:{workspace:repoRoot,file}}};
  const preview=absorbHarnessChanges({...event,dryRun:true});
  assert.ok(preview.ok);
  assert.equal(preview.absorbedCount,1);
  assert.equal(fs.existsSync(file),true);
  const applied=absorbHarnessChanges({...opts,fromEvent:true,env:{...env,HARNESS_SPI_SUBJECT:file}});
  assert.ok(applied.ok);
  assert.equal(applied.absorbedCount,1);
  const notice=readLastNotice(opts);
  assert.equal(notice?.action,'absorb');
  assert.equal(notice?.absorbed?.[0]?.policyId,'demo');
  for(const raw of ['{','{}',JSON.stringify({...notice,absorbed:[{}]}),JSON.stringify({...notice,lockedRefusals:[{}]})]){
    write(lastNoticePath(repoRoot),raw);
    assert.equal(readLastNotice(opts),null);
  }
});
