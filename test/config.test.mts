import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, {type TestContext} from 'node:test';
import { globalConfigPath, globalHubLockPath, globalRulesDir, loadConfig, loadGlobalConfig, loadProjectLocalConfig,
  migrateConfig, readHubLockAt, readManifestAt, rulesDir } from '../lib/config.mjs';
import { journalLocation, recoverFiles } from '../lib/journal.mjs';

function workspace(t:TestContext): string {
  const root = mkdtempSync(join(tmpdir(),'rb-config-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('invalid source files never overwrite a project during migration', t => {
  const root = workspace(t);
  const env = {HOME:root,RULEBOOK_HOME:join(root,'global')};
  assert.equal(migrateConfig({}).ok,false);
  assert.equal(migrateConfig({repoRoot:root,env}).ok,false);
  assert.equal(migrateConfig({scope:'global',env}).ok,false);
  mkdirSync(rulesDir(root));
  mkdirSync(env.RULEBOOK_HOME);
  const file = join(rulesDir(root),'config.json');
  const invalid = '{"version":2,"hubs":[false]}';
  writeFileSync(file,invalid);
  writeFileSync(globalConfigPath(env),'{"global":{"harnesses":1}}');
  assert.ok(loadConfig(root).errors.length);
  assert.ok(loadGlobalConfig(env).errors.length);
  assert.throws(()=>migrateConfig({repoRoot:root,dryRun:false,env}),/Unexpected/);
  assert.equal(readFileSync(file,'utf8'),invalid);
  writeFileSync(file,'{"version":2}');
  writeFileSync(join(rulesDir(root),'local.json'),'{');
  const lock = join(rulesDir(root),'hub-lock.json');
  writeFileSync(lock,'{');
  const result = migrateConfig({repoRoot:root,env});
  assert.ok(result.ok);
  assert.equal(result.warnings.length,2);
  assert.equal(readHubLockAt(lock),null);
  assert.deepEqual(readManifestAt(lock).files,[]);
  assert.deepEqual(loadProjectLocalConfig(root).data.hubLocalPaths,{});
});

for (const scope of ['project','global'] as const) {
  test('migration restores original ' + scope + ' files after interruption at each write', t => {
    const root = workspace(t);
    const env = {...process.env, HOME:root, RULEBOOK_HOME:join(root,'global')};
    const global = scope === 'global';
    const base = global ? globalRulesDir(env) : rulesDir(root);
    mkdirSync(base,{recursive:true});
    const hub = {name:'demo',packs:['base']};
    const source = JSON.stringify({version:2,...(global ? {global:{hub}} : {hub})});
    const config = global ? globalConfigPath(env) : join(base,'config.json');
    const lock = global ? globalHubLockPath(env) : join(base,'hub-lock.json');
    const local = join(base,'local.json');
    const ignore = join(base,'.gitignore');
    const oldLock = JSON.stringify({version:1,hub:'demo',files:{'hub/demo/a.md':{source:'a.md',sha256:'123'}}});
    const oldLocal = JSON.stringify({hubLocalPath:root});
    writeFileSync(config,source);
    writeFileSync(lock,oldLock);
    if (!global) writeFileSync(local,oldLocal);
    const location = journalLocation(base,env);
    const options = {scope,repoRoot:root,env};
    assert.equal(migrateConfig(options).ok,true);
    assert.equal(readFileSync(config,'utf8'),source);
    for (let n=1; n<=(global ? 2 : 4); n++) {
      const child = spawnSync(process.execPath,['--experimental-strip-types',join(import.meta.dirname,'fixtures','interrupted-migration.mts'),root,scope,String(n)],{env,encoding:'utf8'});
      assert.equal(child.signal,'SIGKILL',child.stderr);
      assert.throws(()=>migrateConfig(options),/Pending Rulebook transaction/);
      recoverFiles(location);
      assert.equal(readFileSync(config,'utf8'),source);
      assert.equal(readFileSync(lock,'utf8'),oldLock);
      assert.equal(existsSync(ignore),false);
      if (!global) assert.equal(readFileSync(local,'utf8'),oldLocal);
    }
    const applied = migrateConfig({...options,dryRun:false});
    assert.ok(applied.ok);
    assert.equal(applied.changes.length,global ? 2 : 3);
    assert.equal(readHubLockAt(lock)?.version,2);
    if (!global) assert.equal(loadProjectLocalConfig(root).data.hubLocalPaths['demo'],root);
    const again = migrateConfig({...options,dryRun:false});
    assert.ok(again.ok && again.alreadyCurrent);
  });
}

import {resolveGlobalHome,loadCanonicalRules,validateGlobalConfig,normalizeGlobalConfig} from '../lib/config.mjs';
import os from 'node:os';

test('home precedence, reserved filenames and incomplete local manifests',t=>{
  const root=workspace(t);
  assert.equal(resolveGlobalHome({XDG_CONFIG_HOME:root}),join(root,'rulebook'));
  assert.equal(resolveGlobalHome({USERPROFILE:root}),join(root,'.config/rulebook'));
  assert.equal(resolveGlobalHome({}),join(os.homedir(),'.config/rulebook'));
  mkdirSync(rulesDir(root));
  writeFileSync(join(rulesDir(root),'README.md'),'not a rule');
  assert.deepEqual(loadCanonicalRules(root),[]);
  const local=join(rulesDir(root),'local.json');
  writeFileSync(local,'{}');
  assert.deepEqual(loadProjectLocalConfig(root).data.hubLocalPaths,{});
  assert.deepEqual(readManifestAt(local).files,[]);
  assert.deepEqual(validateGlobalConfig(normalizeGlobalConfig({})),[]);
});

test('legacy locks preserve source identities, select hub fallbacks and merge local paths',t=>{
  for(const name of ['team','']){
    const repoRoot=workspace(t);
    const env={HOME:repoRoot,RULEBOOK_HOME:join(repoRoot,'global')};
    const sub={name,packs:['b','a'],include:['file'],exclude:['skip']};
    const hubs=name?[sub]:[];
    const legacy={remote:'local',ref:'feature',commit:'abc',files:{
      'hub/parent/rule.md':{source:'rule.md',sha256:'sample'},'hub/partial':{},'local.md':{},
    }};
    const dir=rulesDir(repoRoot);
    mkdirSync(dir);
    mkdirSync(env.RULEBOOK_HOME);
    writeFileSync(join(dir,'config.json'),JSON.stringify({hubs}));
    writeFileSync(join(dir,'.gitignore'),'custom\n');
    writeFileSync(join(dir,'local.json'),JSON.stringify({hubLocalPath:'/projects/local',hubLocalPaths:{other:'existing'}}));
    writeFileSync(join(dir,'hub-lock.json'),JSON.stringify(legacy));
    writeFileSync(globalConfigPath(env),JSON.stringify({global:{hubs}}));
    writeFileSync(globalHubLockPath(env),JSON.stringify(name?{hub:name}:{}));
    for(const scope of ['project','global'] as const){
      const result=migrateConfig({scope,repoRoot,env,dryRun:false});
      assert.ok(result.ok,JSON.stringify(result));
      const lock=readHubLockAt(scope==='project'?join(dir,'hub-lock.json'):globalHubLockPath(env));
      assert.equal(lock?.version,2);
      assert.deepEqual(lock.resolvedOrder,name?[name]:[]);
      if(name)assert.deepEqual(lock.hubs?.[name]?.packs,['a','b']);
      if(scope==='project'){
        assert.equal(lock.files?.['hub/parent/rule.md']?.hub,'parent');
        assert.equal(lock.files?.['local.md']?.hub,name||null);
      }
    }
    assert.deepEqual(loadProjectLocalConfig(repoRoot).data.hubLocalPaths,{other:'existing',[name||'local']:'/projects/local'});
    assert.match(readFileSync(join(dir,'.gitignore'),'utf8'),/^custom/);
  }
});

import {resolveLocalHomes} from '../lib/harness-homes.mjs';
import {homedir} from 'node:os';

test('standalone and provider home resolution share override precedence for all harnesses',t=>{
  const root=workspace(t);
  assert.equal(resolveLocalHomes({}).claude,join(homedir(),'.claude'));
  assert.deepEqual(resolveLocalHomes({USERPROFILE:root}),{
    claude:join(root,'.claude'),codex:join(root,'.codex'),antigravity:join(root,'.gemini/config'),
    cursor:join(root,'.cursor'),copilot:join(root,'.copilot'),windsurf:join(root,'.codeium/windsurf'),
  });
  const explicit={CLAUDE_CONFIG_DIR:root,CODEX_HOME:root,GEMINI_CONFIG_DIR:root,CURSOR_CONFIG_DIR:root,COPILOT_CONFIG_DIR:root,WINDSURF_CONFIG_DIR:root};
  assert.deepEqual(Object.values(resolveLocalHomes(explicit,()=>assert.fail('provider should be bypassed'))),Array(6).fill(root));
  for(const [id,dir] of Object.entries(resolveLocalHomes({HOME:root},key=>join(root,key)))) assert.equal(dir,join(root,id));
});

import {initGlobal,auditGlobal,syncGlobal,upsertGlobalRule,planGlobalProjections} from '../lib/global.mjs';
import {symlinkSync} from 'node:fs';

test('global projection conflicts preserve personal files and symlink targets',t=>{
  const root=workspace(t);
  const env={HOME:root,RULEBOOK_HOME:join(root,'global')};
  const options={env,harnesses:['claude']};
  const preview=initGlobal({...options,dryRun:true});
  assert.ok('wouldCreate' in preview && preview.wouldCreate.length===2);
  assert.ok(initGlobal(options).ok);
  const repeat=initGlobal({...options,dryRun:true});
  assert.ok('wouldCreate' in repeat && repeat.wouldCreate.length===1);
  assert.ok(upsertGlobalRule({env,name:'sample',mode:'glob',paths:['src/**'],body:'Sample',sync:false}).ok);
  const file=[...planGlobalProjections(env).projections.keys()].find(p=>p.includes('sample'));
  assert.ok(file);
  mkdirSync(join(file,'..'),{recursive:true});
  writeFileSync(file,'personal');
  assert.ok(auditGlobal(env).findings.some(f=>f.code==='global_conflict'));
  assert.equal(syncGlobal({env}).ok,false);
  assert.equal(readFileSync(file,'utf8'),'personal');
  rmSync(file);
  const outside=join(root,'notes');
  writeFileSync(outside,'notes');
  symlinkSync(outside,file);
  assert.ok(auditGlobal(env).findings.some(f=>f.message.includes('symlink')));
  assert.equal(readFileSync(outside,'utf8'),'notes');
});

test('global audit names legacy settings and reports locked overrides once',t=>{
  const root=workspace(t);
  const env={HOME:root,RULEBOOK_HOME:join(root,'global')};
  mkdirSync(env.RULEBOOK_HOME);
  writeFileSync(globalConfigPath(env),'{"version":2,"global":{"installed":true}}');
  assert.ok(auditGlobal(env).findings.some(f=>f.code==='config_migration_required'));
  rmSync(globalConfigPath(env));
  assert.ok(initGlobal({env,harnesses:['codex']}).ok);
  const rules=globalRulesDir(env);
  mkdirSync(join(rules,'hub/team'),{recursive:true});
  writeFileSync(join(rules,'hub/team/locked.md'),'---\nmode: always\nlocked: true\n---\nLocked');
  writeFileSync(join(rules,'override.md'),'---\nmode: always\noverrides: "hub/team/locked.md"\n---\nOverride');
  const findings=auditGlobal(env).findings.filter(f=>f.message.includes('cannot override locked'));
  assert.deepEqual(findings.map(f=>f.code),['locked_rule_override_attempt']);
});
