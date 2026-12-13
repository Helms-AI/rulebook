import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test, {type TestContext} from 'node:test';
import {initRepo, plannedOutput, prepareRuleDraft, upsertRule, removeRule, planProjections} from '../lib/compiler.mjs';
import {auditGlobal,initGlobal,planGlobalProjections,removeGlobalRule,syncGlobal,upsertGlobalRule} from '../lib/global.mjs';
import {saveGlobalConfig} from '../lib/config.mjs';

function isolated(t:TestContext):NodeJS.ProcessEnv & {HOME:string} {
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'rb-compiler-')));
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  return {HOME:home,RULEBOOK_HOME:join(home,'state'),HARNESS_SPI_HOME:join(home,'spi')};
}

test('both scopes serialize the same draft, preserve lifecycle lists and reject invalid edits',t=>{
  const env=isolated(t);
  const repo=join(env.HOME,'repo');
  const options={harnesses:['claude','codex']};
  assert.equal(initRepo(repo,{...options,dryRun:true,embedSync:true}).dryRun,true);
  assert.equal(initGlobal({...options,env,dryRun:true}).dryRun,true);
  assert.equal(fs.existsSync(repo),false);
  assert.ok(initRepo(repo,options).ok);
  assert.ok(initGlobal({...options,env}).ok);
  const first={mode:'glob',name:'format',paths:['./src/**','src/**'],body:'First',sync:false};
  for(const input of [{...first,lifecycle:{owner:'team',requires:['core']}},{...first,body:'Second'}]){
    const project=upsertRule(repo,input);
    const global=upsertGlobalRule({...input,env});
    assert.ok(project.action && global.action);
    const text=fs.readFileSync(project.absPath,'utf8');
    assert.equal(fs.readFileSync(global.absPath,'utf8'),text);
    assert.match(text,/requires:\s+- core/);
    assert.match(text,/owner: team/);
  }
  assert.equal(upsertGlobalRule({...first,env,paths:[]}).ok,false);
  assert.equal(upsertRule(repo,{...first,paths:[]}).ok,false);
  assert.equal(removeGlobalRule(first.name,{env,sync:false}).ok,true);
  assert.equal(removeRule(repo,first.name,{sync:false}).ok,true);
  assert.equal(removeGlobalRule(first.name,{env}).ok,false);
  assert.equal(removeRule(repo,first.name).ok,false);
  assert.throws(()=>plannedOutput(new Map<string,string>(),'missing'),/Missing planned/);
  assert.equal(prepareRuleDraft(first,'---\nrequires: [[list]]\n---\n','nested').ok,false);
});

test('global audits report caps, unmanaged files, drift and invalid rules',t=>{
  const env=isolated(t);
  assert.equal(syncGlobal({env}).ok,false);
  assert.equal(auditGlobal(env).initialized,false);
  assert.ok(initGlobal({env,harnesses:['claude','codex','antigravity']}).ok);
  const plan=planGlobalProjections(env);
  Object.assign(plan.config.global.budgets,{claudeRecommendedLines:1,codexCombinedMaxBytes:1,agentsMdMaxBytes:1});
  saveGlobalConfig(plan.config,env);
  for(const [root,file] of [[plan.harnessHomes.codex,'ignored.md'],[plan.harnessHomes.antigravity,'bad.md'],
    [plan.harnessHomes.antigravity,'README.md'],[plan.harnessHomes.antigravity,'valid.md']] as const){
    fs.mkdirSync(join(root,'rules'),{recursive:true});
    fs.writeFileSync(join(root,'rules',file),file==='valid.md'?'---\ntrigger: glob\n---\n':'Note');
  }
  const report=auditGlobal(env);
  const codes=report.findings.map(f=>f.code);
  for(const expected of ['antigravity_global_agents_md_cap','codex_global_agents_md_large',
    'claude_global_lines','codex_global_rules_markdown_ignored','antigravity_global_missing_trigger']){
    assert.ok(codes.includes(expected),JSON.stringify(codes));
  }
  assert.equal(codes.filter(code=>code==='antigravity_global_missing_trigger').length,1);
  fs.writeFileSync(join(plan.rulesRoot,'add.md'),'---\nmode: always\n---\nMore');
  assert.equal(auditGlobal(env).inSync,false);
  fs.writeFileSync(join(plan.rulesRoot,'add.md'),'broken');
  assert.equal(syncGlobal({env}).ok,false);
  assert.ok(auditGlobal(env).findings.some(f=>f.code==='invalid_global_rule'));
});

test('hub budgets keep inherited property names as independent origins',t=>{
  const env=isolated(t);
  const repo=join(env.HOME,'repo');
  const dir=join(repo,'.rules','hub','constructor');
  fs.mkdirSync(dir,{recursive:true});
  for(const name of ['test','second']) fs.writeFileSync(join(dir,name+'.md'),'---\nmode: always\n---\nHello');
  const plan=planProjections(repo);
  assert.equal(plan.budgetByOrigin['constructor']?.ruleCount,2);
  assert.equal(plan.budgetByOrigin['constructor']?.alwaysBytes,10);
});

test('analysis agrees across native and compiled entry points and includes installed global scope',async t=>{
  const env=isolated(t);
  const repo=join(env.HOME,'repo');
  const {inspectImpact,simulateRules}=await import('../lib/analysis.mjs');
  const {execFileSync}=await import('node:child_process');
  const scenario={harness:'codex',files:[],task:'',requested:[]};
  assert.ok((await simulateRules(null,scenario,env)).errors.includes('Scope is not initialized'));
  assert.equal((await inspectImpact(repo,{hub:'team'},env)).scanned,1);
  assert.ok(initGlobal({env,harnesses:['codex']}).ok);
  assert.ok(initRepo(repo,{harnesses:['codex']}).ok);
  assert.equal((await inspectImpact(repo,{hub:'team'},env)).scanned,2);
  const native=await simulateRules(null,scenario,env);
  assert.equal(native.ok,true);
  assert.ok((await simulateRules(repo,scenario,env)).ok);
  const output=execFileSync(process.execPath,['--no-experimental-strip-types','--input-type=module','-e',
    "import {simulateRules} from './lib/analysis.mjs'; console.log(JSON.stringify(await simulateRules(null,JSON.parse(process.argv[1]),process.env)))",JSON.stringify(scenario)],
    {env:{...process.env,...env},encoding:'utf8'});
  assert.deepEqual(JSON.parse(output),native);
});
