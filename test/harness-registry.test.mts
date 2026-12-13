import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import type { GlobalPlanContext, HarnessAdapter, ProjectPlanContext } from '../lib/adapter-contracts.mjs';
import type { Mode, Rule } from '../lib/simulation.mts';
import { builtInAdapters, classifyHarnessFile, compileExtraGlobalAdapters, compileExtraProjectAdapters,
  defaultHarnessRegistry } from '../lib/adapters.mjs';
import { createHarnessRegistry } from '../lib/harness-registry.mjs';

function fixture(mode: Mode, harnesses?: string[]): Rule {
  return { slug:mode,relPath:mode+'.md',sourcePath:'.rules/'+mode+'.md',body:'Body',originHub:null,locked:false,
    frontmatter:{mode,...(harnesses ? {harnesses}:{}),...(mode==='glob'?{paths:['src/**']}:{} )} };
}

function project(enabled: readonly string[], validRules: Rule[]): ProjectPlanContext {
  const alwaysRules = validRules.filter(rule => rule.frontmatter.mode==='always');
  return { enabled,validRules,alwaysRules,sharedRules:alwaysRules,root:tmpdir(),
    config:{codexIndex:true,agentsMdMode:'generated',claudeShim:'root',claudeManual:'skill',claudeOnDemand:'skill'},
    projections:new Map(),ruleProjections:new Map(validRules.map(rule=>[rule.relPath,[]])),
    generatedBanner:source=>source,renderManagedBlock:(_existing,inner)=>inner,
    shimPath:'shim',shimImport:'import',errors:[],warnings:[] };
}

function globalPlan(context: ProjectPlanContext): GlobalPlanContext {
  const base = join(tmpdir(),'rulebook-registry-fixture');
  return {...context,globalCfg:{...context.config,rootFileMode:'generated'},rulesRoot:base,
    harnessHomes:{claude:base,codex:base,antigravity:base,cursor:base,copilot:base,windsurf:base},
    renderGlobalRootFile:(_path,inner)=>inner,buildCodexIndex:()=>''};
}

test('registry snapshots handlers, orders phases, filters targets and rejects ambiguous identifiers', () => {
  const calls:string[]=[];
  const adapter = {id:'new',begin:()=>{calls.push('start')},project:(_context:ProjectPlanContext,rule:Rule)=>{calls.push(rule.slug)},
    finish:()=>{calls.push('end')},global:()=>{calls.push('global')}};
  assert.throws(()=>createHarnessRegistry([adapter,adapter]),/duplicate/);
  assert.throws(()=>createHarnessRegistry([{...adapter,id:' '}]),/Invalid/);
  const registry = createHarnessRegistry([...builtInAdapters,adapter]);
  adapter.project=()=>{throw Error('mutated')};
  const context=project(['new'],[fixture('always'),fixture('glob',['new']),fixture('manual',['other'])]);
  registry.project(context);
  registry.global(globalPlan(context));
  assert.deepEqual(calls,['start','glob','end','global']);
  assert.equal(defaultHarnessRegistry.ids.includes('new'),false);
  assert.ok(Object.isFrozen(registry.ids));
});

test('all combinations preserve per-rule routing and legacy adapter entry points', () => {
  const ids=defaultHarnessRegistry.ids;
  assert.equal(ids.length,6);
  const rules=[fixture('always'),fixture('glob'),fixture('manual'),fixture('on-demand')];
  for(let mask=0;mask<64;mask++){
    const enabled=ids.filter((_,i)=>mask & (1<<i));
    const current=project(enabled,rules);
    defaultHarnessRegistry.project(current);
    const extra=project(enabled,rules);
    compileExtraProjectAdapters(extra);
    const global=globalPlan(project(enabled,rules));
    defaultHarnessRegistry.global(global);
    const legacy=globalPlan(project(enabled,rules));
    compileExtraGlobalAdapters(legacy);
    for(const [full,partial] of [[current,extra],[global,legacy]] as const){
      for(const [key,value] of partial.projections) assert.deepEqual(full.projections.get(key),value);
      for(const value of full.projections.values()) assert.ok(enabled.includes(value.harness));
      assert.deepEqual(full.errors,[]);
    }
    assert.deepEqual(current.ruleProjections.get('glob.md'),[
      ['claude','.claude/rules/glob.md'],['antigravity','.agents/rules/glob.md'],
      ['codex','AGENTS.md#modular-rules-index'],['cursor','.cursor/rules/rulebook-glob.mdc'],
      ['copilot','.github/instructions/rulebook-glob.instructions.md'],['windsurf','.windsurf/rules/rulebook-glob.md'],
    ].filter(([id])=>id && enabled.includes(id)).map(([,file])=>file));
  }
  const missing=project(['cursor'],rules);
  missing.ruleProjections.clear();
  assert.throws(()=>defaultHarnessRegistry.project(missing),/Missing rule/);
});

test('a trusted adapter can add project and global plans without reconfiguring defaults', async t=>{
  const home=mkdtempSync(join(tmpdir(),'registry-planner-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,RULEBOOK_HOME:join(home,'global'),HARNESS_SPI_HOME:join(home,'spi')};
  for(const dir of [join(home,'.rules'),join(home,'global','rules')]){
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'sample.md'),'---\nmode: glob\npaths: ["src/**"]\nharnesses: [seventh]\n---\nSample');
  }
  const config={version:3,initialized:true,harnesses:['seventh']};
  writeFileSync(join(home,'.rules/config.json'),JSON.stringify(config));
  writeFileSync(join(home,'global/config.json'),JSON.stringify({...config,global:{...config,installed:true}}));
  const adapter:HarnessAdapter={id:'seventh',
    project:(context,rule)=>context.warnings.push('project '+rule.body),
    global:context=>context.warnings.push('global '+context.validRules.length)};
  const registry=createHarnessRegistry([...builtInAdapters,adapter]);
  const plannerPath=resolve('lib/compiler.mjs');
  const globalPath=resolve('lib/global.mjs');
  interface PlanResult { readonly warnings: readonly string[]; readonly errors: readonly string[] }
  interface Planner<T> { (root:T,change:null,bindings?:typeof registry):PlanResult }
  const {planProjections}: {planProjections:Planner<string>} = await import(plannerPath);
  const {planGlobalProjections}: {planGlobalProjections:Planner<NodeJS.ProcessEnv>} = await import(globalPath);
  const local=planProjections(home,null,registry);
  const shared=planGlobalProjections(env,null,registry);
  assert.deepEqual(local.errors,[]);
  assert.deepEqual(shared.errors,[]);
  assert.ok(local.warnings.includes('project Sample'));
  assert.ok(shared.warnings.includes('global 1'));
  assert.match(planProjections(home,null).errors.join(' '),/Unsupported harness/);
  assert.match(planGlobalProjections(env,null).errors.join(' '),/unsupported harness/);
  const cli=spawnSync(process.execPath,[resolve('scripts/rulebook.mjs'),'check'],{cwd:home,env,encoding:'utf8'});
  assert.equal(cli.status,1);
});

test('classification distinguishes all project and global native surfaces',()=>{
  const home=resolve(tmpdir(),'rulebook-classification');
  const repoRoot=join(home,'repo');
  const projectFiles=['CLAUDE.md','.claude/CLAUDE.md','.claude/rules/x.md','AGENTS.md','AGENTS.override.md',
    '.codex/rules/x.rules','GEMINI.md','.agents/AGENTS.md','.agents/GEMINI.md','.agents/rules/x.md',
    '.cursorrules','.cursor/rules/x.mdc','.github/copilot-instructions.md','.github/instructions/x.instructions.md',
    '.windsurfrules','.windsurf/rules/x.md'];
  const globalFiles=['.claude/CLAUDE.md','.claude/rules/x.md','.codex/AGENTS.md','.codex/AGENTS.override.md',
    '.codex/rules/x.rules','.gemini/config/AGENTS.md','.gemini/config/GEMINI.md','.gemini/config/rules/x.md',
    '.gemini/AGENTS.md','.gemini/GEMINI.md','.cursor/rules/x.mdc','.copilot/copilot-instructions.md',
    '.codeium/windsurf/memories/global_rules.md'];
  for(const file of projectFiles) assert.equal(classifyHarnessFile(join(repoRoot,file),{repoRoot})?.scope,'project',file);
  for(const file of globalFiles) assert.equal(classifyHarnessFile(join(home,file),{repoRoot,env:{USERPROFILE:home}})?.scope,'global',file);
  assert.equal(classifyHarnessFile(join(repoRoot,'README.md'),{repoRoot,env:{}}),null);
  assert.equal(classifyHarnessFile(join(home,'unrelated')),null);
});

test('managed roots use existing files and preserve scope-specific defaults', t=>{
  const home=mkdtempSync(join(tmpdir(),'rulebook-managed-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  for(const file of ['.github/copilot-instructions.md','copilot-instructions.md','memories/global_rules.md']){
    const target=join(home,file);
    mkdirSync(resolve(target,'..'),{recursive:true});
    writeFileSync(target,'Existing');
  }
  const rules=[fixture('always'),fixture('manual',['claude'])];
  const enabled=defaultHarnessRegistry.ids;
  const base=project(enabled,rules);
  const renderManagedBlock:ProjectPlanContext['renderManagedBlock']=(original,inner)=>original+' '+inner;
  const local={...base,root:home,config:{...base.config,agentsMdMode:'managed-section'},renderManagedBlock};
  defaultHarnessRegistry.project(local);
  assert.equal(local.projections.get('.github/copilot-instructions.md')?.content,'Existing Body');
  const shared=globalPlan(project(enabled,rules));
  const context={...shared,renderManagedBlock,globalCfg:{...shared.globalCfg,rootFileMode:''},
    harnessHomes:{...shared.harnessHomes,copilot:home,windsurf:home}};
  defaultHarnessRegistry.global(context);
  for(const file of ['copilot-instructions.md','memories/global_rules.md']){
    assert.equal(context.projections.get(join(home,file))?.content,'Existing Body');
  }
  const absent=globalPlan(project(enabled,rules));
  compileExtraGlobalAdapters({...absent,harnessHomes:{...absent.harnessHomes,cursor:'',copilot:'',windsurf:''}});
  assert.equal(absent.projections.size,0);
});

test('adapters diagnose shim collisions and propagate expansion warnings and limits',()=>{
  const rule=fixture('glob');
  const collision=project(['claude'],[rule]);
  defaultHarnessRegistry.project({...collision,config:{...collision.config,claudeShim:'rules'},shimPath:'.claude/rules/glob.md'});
  assert.match(collision.errors.join(' '),/collides/);
  assert.equal(collision.projections.get('.claude/rules/glob.md')?.content,'import');
  const custom: Rule={...rule,frontmatter:{mode:'glob',description:'Target',paths:['/src/**','{a,b}'.repeat(10)]}};
  const diagnostics=project(defaultHarnessRegistry.ids,[custom]);
  defaultHarnessRegistry.project(diagnostics);
  assert.match(diagnostics.warnings.join(' '),/Root-anchored/);
  assert.match(diagnostics.errors.join(' '),/Cannot expand/);
  assert.match(diagnostics.projections.get('.agents/rules/glob.md')?.content??'',/Target/);
  const empty:Rule={...rule,frontmatter:{mode:'glob'}};
  const fallback=project(defaultHarnessRegistry.ids,[empty]);
  defaultHarnessRegistry.project(fallback);
  assert.match(fallback.projections.get('.cursor/rules/rulebook-glob.mdc')?.content??'',/globs: ""/);
  const shared=globalPlan(project(defaultHarnessRegistry.ids,[empty]));
  defaultHarnessRegistry.global(shared);
  assert.match(shared.projections.get(join(shared.harnessHomes.cursor,'rules/rulebook-glob.mdc'))?.content??'',/globs: ""/);
});
