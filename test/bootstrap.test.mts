import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {parse,join,dirname} from 'node:path';
import {bootstrapRulebook,shouldAutoInitProject} from '../lib/bootstrap.mjs';
import {saveGlobalConfig,saveProjectConfig,configPath,globalConfigPath} from '../lib/config.mjs';
import {git} from '../lib/hub-git.mjs';

interface Fixture {repoRoot:string;env:NodeJS.ProcessEnv;home:string}
function fixture(t:TestContext):Fixture {
  const home=mkdtempSync(join(tmpdir(),'bootstrap-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const repoRoot=join(home,'org','repo');
  mkdirSync(join(repoRoot,'.git'),{recursive:true});
  const env={HOME:home,RULEBOOK_HOME:join(home,'config'),HARNESS_SPI_HOME:join(home,'spi'),
    PATH:process.env['PATH'],GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.com',
    GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.com'};
  return {repoRoot,home,env};
}

test('bootstrap preferences distinguish excluded workspaces from disabled automatic initialization',t=>{
  const {repoRoot,env,home}=fixture(t);
  assert.equal(shouldAutoInitProject(null,null).eligible,false);
  assert.equal(shouldAutoInitProject(parse(home).root,null,{}).eligible,false);
  assert.equal(shouldAutoInitProject(homedir(),null,{}).eligible,false);
  assert.equal(shouldAutoInitProject(home,null,{USERPROFILE:home}).eligible,false);
  for(const autoInit of [{enabled:false},{project:false},{excludePaths:['~/org']},{excludePaths:[repoRoot]}]){
    assert.equal(shouldAutoInitProject(repoRoot,{autoInit},env).eligible,false);
  }
  const settings={autoInit:{allowedOrgs:['TEAM'],excludePaths:['~/unrelated']}};
  const file=join(repoRoot,'.git','config');
  assert.ok(shouldAutoInitProject(repoRoot,settings,env).eligible);
  for(const text of ['','[remote "origin"]\n[remote "other"]\nurl = git@example.com:other/project.git','[remote "origin"]\nurl = local','[remote "origin"]\nurl = git@example.com:team/project.git']){
    writeFileSync(file,text);
    assert.ok(shouldAutoInitProject(repoRoot,settings,env).eligible);
  }
  rmSync(file);
  mkdirSync(file);
  assert.ok(shouldAutoInitProject(repoRoot,settings,env).eligible);
  saveGlobalConfig({autoInit:{enabled:false}},env);
  const disabled=bootstrapRulebook({repoRoot,env,auto:true});
  assert.ok('skipped' in disabled && disabled.skipped);
  saveGlobalConfig({autoInit:{global:false,project:false}},env);
  const skipped=bootstrapRulebook({repoRoot,env,auto:true});
  assert.ok('project' in skipped && skipped.project && 'skipped' in skipped.project);
  assert.equal(existsSync(configPath(repoRoot)),false);
});

test('legacy project is reported, global migration applies only outside preview and auto-absorb can be disabled',t=>{
  const {repoRoot,env}=fixture(t);
  for(const file of [configPath(repoRoot),globalConfigPath(env)]){
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,'{"version":1}');
  }
  const preview=bootstrapRulebook({repoRoot,env,dryRun:true});
  assert.ok('project' in preview && !preview.ok);
  assert.match(preview.notification ?? '',/legacy/);
  const applied=bootstrapRulebook({env,scope:'global'});
  assert.ok(applied.ok);
  saveGlobalConfig({global:{installed:true},autoInit:{autoAbsorb:false}},env);
  saveProjectConfig(repoRoot,{});
  const stable=bootstrapRulebook({repoRoot,env});
  assert.ok('project' in stable && stable.project && 'alreadyInitialized' in stable.project);
  assert.ok(stable.global && 'alreadyInitialized' in stable.global);
  assert.equal(stable.notification,null);
});

test('manual bootstrap can subscribe to a local personal Git hub and reports a failed pull',t=>{
  const {home,env}=fixture(t);
  const hub=join(home,'personal');
  mkdirSync(join(hub,'packs'),{recursive:true});
  writeFileSync(join(hub,'rulebook-hub.json'),'{"name":"personal"}');
  writeFileSync(join(hub,'packs','base.json'),'{"rules":[]}');
  git(hub,['init','-b','main'],env);
  git(hub,['add','.'],env);
  git(hub,['commit','-m','initial'],env);
  const options={env,personalRemote:hub,personalHubName:'personal'};
  const result=bootstrapRulebook({env,personalRemote:hub,personalPacks:null});
  assert.ok('personalHub' in result && result.personalHub?.ok);
  assert.match(result.notification ?? '',/Subscribed global/);
  const failed=bootstrapRulebook({...options,personalPacks:['missing']});
  assert.ok('personalHub' in failed && failed.personalHub && !failed.personalHub.ok);
  assert.equal(failed.ok,false);
});

import {spiContractDir} from '../lib/spi-directory.mjs';
import {POLICY_GUARD_CONTRACT} from '../lib/spi-registration.mjs';

test('automatic bootstrap adopts once and absorbs later edits even if one provider cannot register',t=>{
  const {repoRoot,home,env}=fixture(t);
  for(const location of [tmpdir(),'/tmp','/tmp/project','/private/tmp/project']){
    assert.equal(shouldAutoInitProject(location,null,{HOME:join(home,'other')}).eligible,false);
  }
  writeFileSync(join(repoRoot,'AGENTS.md'),'# Project\nUse typed interfaces.\n');
  const providers=join(spiContractDir(POLICY_GUARD_CONTRACT,env),'providers');
  mkdirSync(dirname(providers),{recursive:true});
  writeFileSync(providers,'unavailable');
  const options={repoRoot,env,auto:true};
  const initial=bootstrapRulebook(options);
  assert.ok('project' in initial && initial.ok && initial.project?.ok);
  assert.match(initial.notification ?? '',/adopted.*project/);
  for(const root of [repoRoot,home]){
    const rules=join(root,'.claude','rules');
    mkdirSync(rules,{recursive:true});
    writeFileSync(join(rules,'new.md'),'# Added\nCheck '+root+' before writing.\n');
  }
  const updated=bootstrapRulebook(options);
  assert.ok('project' in updated && updated.ok);
  assert.match(updated.notification ?? '',/auto-absorbed.*project/);
  assert.match(updated.notification ?? '',/auto-absorbed.*global/);
});
