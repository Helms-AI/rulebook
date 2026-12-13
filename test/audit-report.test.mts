import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {auditRepo,appendHubCheckFindings,auditGlobalRepo} from '../lib/auditor.mjs';
import {pullHubRules} from '../lib/hub-pull.mjs';
import {saveProjectConfig,saveGlobalConfig,globalConfigPath,configPath,hubLockPath} from '../lib/config.mjs';
import type {Finding} from '../lib/compiler-contracts.mjs';
import {initRepo} from '../lib/compiler.mjs';

interface AuditFixture {
  env:NodeJS.ProcessEnv;
  repoRoot:string;
  home:string;
  put:(file:string,body:string)=>string;
  link:(file:string,target:string)=>void;
}
function setup(t:TestContext):AuditFixture {
  const home=mkdtempSync(join(tmpdir(),'rb-audit-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const repoRoot=join(home,'project');
  mkdirSync(repoRoot);
  const env={HOME:home,RULEBOOK_HOME:join(home,'config')};
  function put(file:string,body:string):string {
    const target=join(repoRoot,file);
    mkdirSync(dirname(target),{recursive:true});
    writeFileSync(target,body);
    return target;
  }
  return {home,env,repoRoot,put,link(file,target){
    const dest=join(repoRoot,file);
    mkdirSync(dirname(dest),{recursive:true});
    symlinkSync(target,dest);
  }};
}

test('audit handles broken symlinks, external rule directories and nested Codex overrides',t=>{
  const {env,repoRoot,put,link,home}=setup(t);
  assert.ok(auditRepo(repoRoot,{env}).findings.some(f=>f.code==='not_initialized'));
  initRepo(repoRoot);
  link('.claude/rules/plain.md',put('../plain.md','plain'));
  link('.claude/rules/paths.md',put('../paths.md','---\npaths: ["src/**"]\n---\nScope'));
  link('.claude/rules/directory',home);
  link('.claude/rules/broken.md','nonexistent');
  link('.agents/rules/broken.md','missing');
  link('.codex/rules/example.rules','missing');
  link('other/AGENTS.md','missing');
  put('AGENTS.override.md','root');
  put('a/b/AGENTS.md','a'.repeat(800));
  put('a/b/AGENTS.override.md','é');
  put('a/b/c/AGENTS.md','nested');
  put('a/d/AGENTS.md','peer');
  put('node_modules/AGENTS.md','x'.repeat(9999));
  const result=auditRepo(repoRoot,{env});
  const codes=result.findings.map(f=>f.code);
  assert.equal(codes.filter(code=>code==='broken_symlink').length,2);
  assert.ok(codes.includes('claude_external_symlink_paths_dropped'));
  assert.ok(codes.includes('claude_external_symlink_approval'));
  assert.ok(codes.includes('codex_execpolicy_symlink_ignored'));
  assert.equal(result.budgets.codexCombinedAgentsMd.bytes,12);
});

test('audit covers legacy trigger syntax and per-file and aggregate budgets',t=>{
  const {env,repoRoot,put}=setup(t);
  saveProjectConfig(repoRoot,{budgets:{antigravityRuleMaxBytes:10,antigravityAlwaysMaxTokens:10}});
  put('.rules/code.md','---\nmode: glob\npaths: ["src/**"]\ndescription: Code\n---\nBody');
  for(const [name,metadata] of Object.entries({always:'trigger: always_on',bad:'trigger: 123',
    valid:'trigger: manual',invalid:'trigger: typo',array:'trigger: glob\nglobs: ["*.go"]',
    brace:'trigger: glob\nglob: "*.{ts,js}"',normal:'trigger: glob\nglobs: "src/**"'})){
    put('.agents/rules/'+name+'.md','---\n'+metadata+'\n---\n'+'note '.repeat(100));
  }
  const result=auditRepo(repoRoot,{env});
  const codes=result.findings.map(f=>f.code);
  for(const code of ['antigravity_rule_file_cap','antigravity_globs_array','antigravity_globs_braces','antigravity_always_token_budget']){
    assert.ok(codes.includes(code),codes.join());
  }
  assert.equal(codes.filter(code=>code==='antigravity_missing_trigger').length,2);
  assert.ok(result.budgets.antigravityAlwaysOn.bytes>500);
});

test('pull diagnostics distinguish absent, legacy and disabled hub configurations',t=>{
  const {env,repoRoot,put}=setup(t);
  const findings:Finding[]=[];
  const paths={configFile:'config',lockFile:'lock',syncCmd:'sync'};
  const options={repoRoot,env,check:true};
  assert.equal(pullHubRules().ok,false);
  appendHubCheckFindings(pullHubRules(options),findings,paths);
  assert.equal(findings[0]?.code,'hub_unresolved');
  saveGlobalConfig({},env);
  writeFileSync(globalConfigPath(env),'{"version":1}');
  put('.rules/config.json','{"version":1}');
  for(const scope of ['global','project'] as const){
    const result=pullHubRules({...options,scope});
    assert.equal(result.ok,false);
    appendHubCheckFindings(result,findings,paths);
    assert.equal(findings.at(-1)?.code,'config_migration_required');
  }
  assert.ok(auditRepo(repoRoot,{env}).findings.some(f=>f.code==='config_migration_required'));
  saveProjectConfig(repoRoot,{});
  assert.equal(pullHubRules(options).ok,true);
  const lock=hubLockPath(repoRoot);
  writeFileSync(lock,'{"version":2,"resolvedOrder":[],"files":{},"hubs":{}}');
  const stale=pullHubRules(options);
  assert.equal(stale.ok,false);
  assert.ok(existsSync(lock));
  appendHubCheckFindings(stale,findings,paths);
  assert.equal(findings.at(-1)?.code,'hub_behind_upstream');
  assert.equal(pullHubRules({...options,check:false}).ok,true);
  assert.equal(existsSync(lock),false);
  assert.ok(existsSync(configPath(repoRoot)));
});

test('a stable pull does not rewrite the lock and an invalid local rule reports downstream sync failure',t=>{
  const {repoRoot,env,put}=setup(t);
  const request={repoRoot,env};
  put('team/rulebook-hub.json','{"name":"team"}');
  put('team/packs/base.json','{"rules":["one.md"]}');
  put('team/rules/one.md','---\nmode: always\n---\nOne');
  saveProjectConfig(repoRoot,{hubs:[{name:'team',path:'team'}]});
  const preview=auditRepo(repoRoot,{env});
  assert.ok(preview.findings.some(f=>f.code==='hub_behind_upstream'));
  assert.equal(pullHubRules(request).ok,true);
  const lock=hubLockPath(repoRoot);
  const before=readFileSync(lock,'utf8');
  assert.equal(pullHubRules(request).ok,true);
  assert.equal(readFileSync(lock,'utf8'),before);
  put('.rules/invalid.md','---\nmode: missing\n---\ninvalid');
  const invalid=pullHubRules(request);
  assert.equal(invalid.ok,false);
  assert.ok(invalid.errors?.length);
  saveGlobalConfig({global:{installed:true,hubs:[{name:'unknown'}]}},env);
  const global=auditGlobalRepo(env);
  assert.ok(global.findings.some(f=>f.code==='hub_unresolved'));
});

import {auditRootContent,documentLineCount} from '../lib/auditor.mjs';
import {describeHubs} from '../lib/hub-pull.mjs';
test('incomplete locks and inconsistent node orders fail checks without changing files',t=>{
  const {env,repoRoot,put}=setup(t);
  assert.throws(()=>describeHubs({resolvedOrder:['missing'],nodes:new Map()}),/Missing hub/);
  saveProjectConfig(repoRoot,{});
  const text='{"version":2}';
  const file=put('.rules/hub-lock.json',text);
  const result=pullHubRules({repoRoot,env,check:true});
  assert.equal(result.ok,false);
  assert.equal(readFileSync(file,'utf8'),text);
});

test('root content respects empty projections, missing files and local overrides',t=>{
  const {repoRoot,env,put,link}=setup(t);
  assert.equal(documentLineCount(''),0);
  assert.equal(documentLineCount('first\r\nsecond\n'),3);
  assert.equal(auditRootContent(repoRoot,undefined),'');
  put('AGENTS.md','Manual');
  assert.equal(auditRootContent(repoRoot,undefined),'Manual');
  assert.equal(auditRootContent(repoRoot,''),'');
  saveProjectConfig(repoRoot,{});
  const audit=auditRepo(repoRoot,{env});
  assert.ok(audit.findings.some(f=>f.code==='unmanaged_projection_conflict'));
  rmSync(join(repoRoot,'AGENTS.md'));
  link('AGENTS.md','absent');
  link('CLAUDE.md','missing');
  const broken=auditRepo(repoRoot,{env});
  assert.equal(broken.findings.filter(f=>f.code==='broken_symlink').length,2);
  const noRoot=auditRepo(join(repoRoot,'missing'),{env});
  assert.equal(noRoot.initialized,false);
});

test('audit identifies portable paths, near-cap projections, invalid modes and glob diagnostics',t=>{
  const {repoRoot,env,put}=setup(t);
  initRepo(repoRoot);
  const before=auditRepo(repoRoot,{env});
  saveProjectConfig(repoRoot,{budgets:{agentsMdMaxBytes:before.budgets.agentsMd.bytes+1}});
  const close=auditRepo(repoRoot,{env});
  assert.ok(close.findings.some(f=>f.code==='antigravity_agents_md_near_cap'));
  saveProjectConfig(repoRoot,{hubs:[{path:'~/local',enabled:false},{name:'team',path:'/team',enabled:false}]});
  put('.rules/invalid.md','---\nmode: what\n---\nInvalid');
  put('.rules/paths.md','---\nmode: glob\npaths: ["[invalid"]\n---\nBad pattern');
  put('.rules/brace.md','---\nmode: glob\npaths: ["'+ '{x,y}'.repeat(11) +'"]\n---\nToo many');
  put('.rules/normalize.md','\uFEFF---\nmode: glob\npaths: ["/src/**","./note"]\n---\nAn example');
  const codes=auditRepo(repoRoot,{env}).findings.map(f=>f.code);
  for(const code of ['invalid_canonical_rule','invalid_glob','claude_brace_budget','canonical_rule_warning','antigravity_glob_normalization']){
    assert.ok(codes.includes(code),codes.join());
  }
  assert.equal(codes.filter(code=>code==='hub_absolute_path_in_config').length,2);
});

test('manifest-only drift identifies the metadata file without listing unchanged projections',t=>{
  const {repoRoot,env}=setup(t);
  assert.ok(initRepo(repoRoot).ok);
  const file=join(repoRoot,'.rules/.manifest.json');
  writeFileSync(file,readFileSync(file,'utf8')+'\n');
  const report=auditRepo(repoRoot,{env});
  assert.equal(report.findings.find(f=>f.code==='projection_drift')?.file,'.rules/.manifest.json');
});
