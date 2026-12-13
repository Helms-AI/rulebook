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
  const refusal={code:'locked',file:'file.md',message:'protected'};
  const absorbed={action:'update',source:'native',targetRel:'one.md'};
  write(lastNoticePath(repoRoot),JSON.stringify({...notice,absorbed:[absorbed],lockedRefusals:[refusal]}));
  assert.deepEqual(readLastNotice(opts)?.lockedRefusals,[refusal]);
  for(const raw of ['{','{}',JSON.stringify({...notice,absorbed:[{...absorbed,targetRel:2}]}),
    JSON.stringify({...notice,lockedRefusals:[{...refusal,message:1}]}),JSON.stringify({...notice,absorbed:[{}]}),JSON.stringify({...notice,lockedRefusals:[{}]})]){
    write(lastNoticePath(repoRoot),raw);
    assert.equal(readLastNotice(opts),null);
  }
});

import {initRepo,applySync} from '../lib/compiler.mjs';
import {upsertPolicy} from '../lib/policy.mjs';

test('adoption classifies provider triggers, ignores symlinks and skips provider readmes',t=>{
  const repoRoot=home(t);
  const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'state'),HARNESS_SPI_HOME:join(repoRoot,'spi')};
  for(const [file,fields] of [
    ['.gemini/config/rules/glob.md','trigger: glob\nglob: src/**'],
    ['.gemini/config/rules/choice.md','trigger: model_decision'],
    ['.gemini/config/rules/fallback.md','trigger: glob'],
    ['.gemini/config/rules/README.md','trigger: manual'],
    ['.cursor/rules/core.mdc','alwaysApply: true'],
    ['.cursor/rules/desc.mdc','description: Optional'],
    ['.windsurf/rules/site.md','trigger: glob\nglobs: ["site/**","web/**"]'],
    ['.windsurf/rules/base.md','trigger: always_on'],
    ['.github/instructions/top.instructions.md','description: all'],
    ['.agents/rules/README.md','trigger: always_on'],
    ['.claude/rules/.ignore.md','paths: docs/**'],
  ] as const)write(join(repoRoot,file),'---\n'+fields+'\n---\n'+file);
  fs.symlinkSync(join(repoRoot,'.cursor/rules/core.mdc'),join(repoRoot,'CLAUDE.md'));
  const discovered=discoverUnmanagedScopeFiles({env,scope:'global'});
  assert.deepEqual(discovered.rules.map(r=>r.mode).sort(),['always','glob','on-demand','on-demand','on-demand']);
  const project=discoverUnmanagedScopeFiles({env,repoRoot});
  assert.ok(project.skipped.some(s=>s.reason==='symlink'));
  assert.ok(project.rules.some(r=>r.harness==='windsurf' && r.mode==='glob'));
  assert.ok(project.rules.some(r=>r.harness==='copilot' && r.mode==='always'));
  assert.ok(!project.rules.some(r=>r.absPath.includes('README')||r.absPath.includes('.ignore')));
  const global=adoptScope({env,scope:'global',harnesses:['cursor','antigravity']});
  assert.ok(global.ok,JSON.stringify(global).slice(0,300));
});

test('absorption preserves locked policies, skips invalid input and targets an unambiguous canonical rule',t=>{
  const repoRoot=home(t);
  const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'state'),HARNESS_SPI_HOME:join(repoRoot,'spi')};
  const options={env,repoRoot,dryRun:true};
  assert.ok(initRepo(repoRoot,{harnesses:['codex'],embedSync:false}).ok);
  const agents=join(repoRoot,'AGENTS.md');
  fs.appendFileSync(agents,'\nLocal addition\n');
  const preview=absorbHarnessChanges({...options,targetFiles:[agents]});
  assert.ok(preview.ok && preview.absorbed[0]?.targetRel==='core.md',JSON.stringify(preview));
  const dir=join(repoRoot,'.codex/rules');
  const invalid=join(dir,'invalid.rules');
  write(invalid,"prefix_rule(pattern=['bad']");
  const skipped=absorbHarnessChanges({...options,targetFiles:[invalid]});
  assert.ok(skipped.ok && skipped.absorbedCount===0);
  for(const locked of [true,false]){
    const policy=upsertPolicy({env,repoRoot,id:'test',locked,rules:[{kind:'command',pattern:['demo'],decision:'prompt'}]});
    assert.ok(policy.ok);
    assert.ok(applySync(repoRoot).ok);
    const file=join(dir,'rulebook-test.rules');
    fs.appendFileSync(file,"\nprefix_rule(pattern=['added'])\n");
    const result=absorbHarnessChanges({...options,targetFiles:[file]});
    assert.ok('absorbed' in result);
    assert.equal(result.ok,!locked,JSON.stringify(result));
    if(locked)assert.equal(result.lockedRefusals[0]?.code,'locked_rule_tampered');
    else assert.equal(result.absorbed[0]?.policyId,'test');
    assert.doesNotMatch(fs.readFileSync(policy.file,'utf8'),/added/);
  }
});

import {renderManagedBlock,retireManagedBlock,planProjections,resolveValidRulesWithOverrides} from '../lib/compiler.mjs';
import {loadCanonicalRules,saveProjectConfig} from '../lib/config.mjs';

test('initialization previews distinguish embedded tooling and existing projects',t=>{
  const root=home(t);
  assert.match(applySync(root).errors.join(' '),/not initialized/);
  const initial=initRepo(root,{dryRun:true,embedSync:true});
  assert.ok('wouldCreate' in initial && initial.wouldCreate.length===3);
  assert.equal(fs.existsSync(join(root,'.rules')),false);
  initRepo(root,{embedSync:false});
  const existing=initRepo(root,{dryRun:true,embedSync:false});
  assert.ok('wouldCreate' in existing && existing.wouldCreate.length===0);
  assert.equal(retireManagedBlock('notes'),null);
  const managed=renderManagedBlock('notes','body','sample');
  assert.match(managed,/^notes\n/);
  assert.equal(retireManagedBlock(managed),'notes\n');
  const agents=join(root,'AGENTS.md');
  fs.rmSync(agents);
  write(join(root,'notes'),'user content');
  fs.symlinkSync(join(root,'notes'),agents);
  assert.match(applySync(root).conflicts.join(' '),/symlink/);
  assert.equal(fs.readFileSync(agents,'utf8'),'user content');
});

test('explicit identity conflicts respect locks, layers and removed IDs',t=>{
  const root=home(t);
  const put=(name:string,fields:string):void=>write(join(root,'.rules',name+'.md'),'---\nmode: always\n'+fields+'\n---\n'+name);
  put('hub/base/one','id: secure\nlocked: true');
  put('secure','description: local');
  put('hub/base/two','id: old');
  put('replace','overrides: hub/base/two.md');
  put('old','description: reused');
  put('missing','overrides: hub/base/absent.md');
  put('hub/base/three','overrides: hub/base/one.md');
  put('hub/base/four','id: old');
  put('broken','paths: [');
  const plan=resolveValidRulesWithOverrides(loadCanonicalRules(root),{hubOrder:['base']});
  assert.match(plan.errors.join(' '),/via matching id/);
  assert.match(plan.errors.join(' '),/not in a lower-precedence/);
  assert.match(plan.errors.join(' '),/collides/);
  assert.match(plan.warnings.join(' '),/does not match/);
  assert.ok(plan.errors.some(e=>e.includes('broken.md')));
});

test('edits to a modular hub projection create an override without touching its source',t=>{
  const repoRoot=home(t);
  const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'state')};
  saveProjectConfig(repoRoot,{harnesses:['claude']});
  const source=join(repoRoot,'.rules/hub/team/style.md');
  const text='---\nmode: glob\npaths: ["src/**"]\nharnesses: ["claude"]\npriority: 12\n---\nOriginal\n';
  write(source,text);
  assert.ok(applySync(repoRoot).ok);
  const key=[...planProjections(repoRoot).projections.keys()].find(p=>p.includes('style'));
  assert.ok(key);
  const file=join(repoRoot,key);
  fs.appendFileSync(file,'\nLocal addition\n');
  const result=absorbHarnessChanges({repoRoot,env,targetFiles:[file]});
  assert.ok('absorbed' in result && result.absorbed[0]?.action==='create_hub_override',JSON.stringify(result));
  assert.equal(fs.readFileSync(source,'utf8'),text);
  const local=loadCanonicalRules(repoRoot).find(r=>!r.fromHub);
  assert.equal(local?.frontmatter.overrides,'hub/team/style.md');
  assert.match(local?.body??'',/Local addition/);
});

test('combined root edits are separated from canonical rules and refused for locked-only roots',t=>{
  const repoRoot=home(t);
  const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'state')};
  saveProjectConfig(repoRoot,{harnesses:['codex']});
  write(join(repoRoot,'.rules/hub/base/main.md'),'---\nmode: always\nlocked: true\n---\nLocked');
  const file=join(repoRoot,'AGENTS.md');
  const preview=()=>{
    assert.ok(applySync(repoRoot).ok);
    fs.appendFileSync(file,'\nEdited\n');
    return absorbHarnessChanges({repoRoot,env,dryRun:true,targetFiles:[file]});
  };
  const locked=preview();
  assert.ok('lockedRefusals' in locked && locked.lockedRefusals[0]?.code==='locked_rule_tampered');
  write(join(repoRoot,'.rules/local.md'),'---\nmode: always\n---\nLocal');
  const combined=preview();
  assert.ok('absorbed' in combined && combined.absorbed[0]?.action==='absorb_root_edit');
});
