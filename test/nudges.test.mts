import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {classifyRulebookSurface,evaluateLifecycleNudge,inspectDirtyRuleSurfaces,isGitRuleRelevantCommand} from '../lib/nudges.mjs';
import {globalNudgeStatePath,globalConfigPath,saveProjectConfig,rulesDir} from '../lib/config.mjs';
import {git} from '../lib/hub-git.mjs';

interface Fixture {repoRoot:string;env:NodeJS.ProcessEnv;home:string;global:string}
function setup(t:TestContext):Fixture {
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'nudges-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const repoRoot=join(home,'project');
  const global=join(home,'config');
  fs.mkdirSync(repoRoot);
  fs.mkdirSync(global);
  return {home,repoRoot,global,env:{HOME:home,RULEBOOK_HOME:global,HARNESS_SPI_HOME:join(home,'spi')}};
}

test('edit routing skips generated bookkeeping and distinguishes global, native, project and hub assets',t=>{
  const f=setup(t);
  const {home,repoRoot,global,env}=f;
  const classify=(file:string)=>classifyRulebookSurface(file,f)?.kind;
  const hub=join(home,'hub');
  fs.mkdirSync(hub);
  fs.writeFileSync(join(hub,'rulebook-hub.json'),'{}');
  for(const path of ['rulebook-hub.json','rules/a.md','packs/a.json','policies/a.json'])assert.equal(classify(join(hub,path)),'hub-asset');
  for(const path of ['',join(global,'.manifest.json'),join(repoRoot,'.rules/.backups/x'),join(hub,'other.txt')])assert.equal(classify(path),undefined);
  assert.equal(classify(global),'canonical-global');
  assert.equal(classify(join(global,'rules/a.md')),'canonical-global');
  assert.equal(classify(rulesDir(repoRoot)),'canonical-project');
  assert.equal(classify(join(repoRoot,'.rules/a.md')),'canonical-project');
  assert.equal(classify(join(home,'.codex/AGENTS.md')),'native-projection');
  assert.equal(classify(join(repoRoot,'AGENTS.md')),'native-projection');
  assert.equal(inspectDirtyRuleSurfaces('',env).isGitRepo,false);
  assert.equal(inspectDirtyRuleSurfaces(repoRoot,env).isGitRepo,false);
  git(hub,['init'],env);
  const dirty=inspectDirtyRuleSurfaces(hub,env);
  assert.ok(dirty.isHubRepo && dirty.untracked.includes('rulebook-hub.json'));
});

test('quiet triggers avoid scans and malformed or oversized cooldown state recovers',t=>{
  const f=setup(t);
  const {repoRoot,env}=f;
  assert.equal(isGitRuleRelevantCommand(null),false);
  assert.equal(evaluateLifecycleNudge({...f,point:'post-edit',editedFile:'other.txt'}).shouldNudge,false);
  for(const command of ['git status','node --version'])assert.equal(evaluateLifecycleNudge({...f,point:'post-git-command',command}).shouldNudge,false);
  for(const point of ['pre-commit-staged','session-start'] as const)assert.equal(evaluateLifecycleNudge({...f,point}).shouldNudge,false);
  saveProjectConfig(repoRoot,{initialized:true,harnesses:['codex']});
  const editedFile=join(rulesDir(repoRoot),'first.md');
  for(const name of ['first','second'])fs.writeFileSync(join(rulesDir(repoRoot),name+'.md'),'---\nmode: always\n---\nKeep the same conventions across packages.');
  const nudge=()=>evaluateLifecycleNudge({...f,point:'post-edit',editedFile});
  fs.writeFileSync(globalConfigPath(env),'{"autoInit":{"optimizeHints":false}}');
  assert.equal(nudge().shouldNudge,false);
  fs.rmSync(globalConfigPath(env));
  const state=globalNudgeStatePath(env);
  const entries=Object.fromEntries(Array.from({length:61},(_,i)=>['old'+i,{fingerprint:'old',emittedAt:'',emittedAtMs:i}]));
  for(const content of ['{','null','{"entries":{"a":false}}',JSON.stringify({entries})]){
    fs.writeFileSync(state,content);
    assert.ok(nudge().shouldNudge);
    assert.equal(nudge().shouldNudge,false);
  }
  const raw=fs.readFileSync(state,'utf8');
  assert.equal(raw.match(/"fingerprint"/g)?.length,60);
  assert.doesNotMatch(raw,/"old[01]"/);
  assert.match(raw,/"old2"/);
  fs.rmSync(state);
  fs.mkdirSync(state);
  assert.ok(nudge().shouldNudge);
});
