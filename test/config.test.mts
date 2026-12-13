import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, {type TestContext} from 'node:test';
import { globalConfigPath, globalHubLockPath, globalRulesDir, loadConfig, loadGlobalConfig, loadProjectLocalConfig,
  migrateConfig, readHubLockAt, readManifestAt, rulesDir } from '../lib/config.mjs';
import { decodeConfig, projectSource, globalSource, manifestSource, lockSource, localSource } from '../lib/config-decode.mjs';
import { journalLocation, recoverFiles } from '../lib/journal.mjs';

function workspace(t:TestContext): string {
  const root = mkdtempSync(join(tmpdir(),'rb-config-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('decoders preserve additional settings while rejecting invalid nested fields and malformed JSON', () => {
  const valid = {scope:'project', custom:{editor:true}, hubs:[{name:'demo',enabled:false,packs:['base']}],budgets:{agentsMdMaxBytes:1}};
  assert.deepEqual(decodeConfig(JSON.stringify(valid),projectSource),valid);
  for (const invalid of [null, [], {hubs:[null]}, {hubs:[{packs:[2]}]}, {harnesses:'auto'}, {codexIndex:'no'},
    {version:'3'}, {budgets:{agentsMdMaxBytes:Infinity}}, {scope:1}]) assert.equal(projectSource(invalid),false);
  assert.throws(()=>decodeConfig('{',globalSource), SyntaxError);
  assert.throws(()=>decodeConfig('[]',globalSource), /Unexpected/);
  assert.equal(globalSource({defaultHub:null,global:{harnesses:'auto'},hubs:{demo:{registeredAt:'2026'}}}),true);
  assert.equal(globalSource({defaultHub:'demo',global:{harnesses:['codex']}}),true);
  assert.equal(globalSource({global:{harnesses:'unknown'}}),false);
  assert.equal(globalSource({hubs:[]}),false);
  assert.equal(localSource({hubLocalPaths:{local:1}}),false);
  assert.equal(lockSource({files:{one:{locked:'yes'}}}),false);
  assert.equal(lockSource({commit:'abc',files:{one:{hub:null}},hubs:{base:{direct:true,via:[]}}}),true);
  assert.equal(manifestSource({claudeShim:'rules',files:[]}),true);
  assert.equal(manifestSource({claudeShim:'root',files:['AGENTS.md']}),true);
  assert.equal(manifestSource({claudeShim:'other'}),false);
  assert.equal(manifestSource({managedSettingsEntries:{test:{allow:[1]}}}),false);
});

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
