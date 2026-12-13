import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,existsSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {initRepo} from '../lib/compiler.mjs';
import {initGlobal} from '../lib/global.mjs';
import {resolveOptimizationTargets,type ResolvedOptimizationTargets} from '../lib/registry.mjs';
import {optimizeRuleStorage} from '../lib/optimizers/storage-optimizer.mjs';
import {optimizePolicies} from '../lib/optimizers/policies-optimizer.mjs';
import {optimizeHubs} from '../lib/optimizers/hubs-optimizer.mjs';
import {optimizeRules} from '../lib/optimizers/rules-optimizer.mjs';
import {backupsDir,globalBackupsDir,globalConfigPath,configPath,globalRulesDir,globalPoliciesDir,globalCacheDir,globalManifestPath,PLUGIN_VERSION} from '../lib/config.mjs';

interface Fixture {env:NodeJS.ProcessEnv;root:string;repo:string;targets:ResolvedOptimizationTargets}
function put(file:string,text:string):void{
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,text);
}
function setup(t:TestContext):Fixture{
  const root=mkdtempSync(join(tmpdir(),'domains-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const repo=join(root,'service');
  const env={HOME:root,RULEBOOK_HOME:join(root,'config'),CLAUDE_CONFIG_DIR:join(root,'.claude'),CODEX_HOME:join(root,'.codex'),HARNESS_SPI_HOME:join(root,'spi')};
  mkdirSync(join(repo,'.git'),{recursive:true});
  const targets={...resolveOptimizationTargets({cwd:repo,env}),includeGlobal:true,projects:[repo]};
  return {root,repo,env,targets};
}
test('storage analysis separates legacy, uninitialized and drifted workspaces',t=>{
  const ctx=setup(t);
  const {repo,env,root,targets}=ctx;
  const plain=join(root,'plain');
  put(join(plain,'CLAUDE.md'),'Personal notes');
  targets.projects.push(plain);
  put(globalConfigPath(env),'{"version":2}');
  put(configPath(repo),'{"version":2}');
  let report=optimizeRuleStorage(ctx);
  assert.deepEqual(report.actions.filter(a=>a.code==='legacy_config_schema').map(a=>a.scope).sort(),['global','project']);
  assert.ok(report.actions.some(a=>a.code==='uninitialized_repo_with_rules'));
  put(globalConfigPath(env),JSON.stringify({version:3,global:{installed:true,harnesses:['codex']}}));
  put(globalManifestPath(env),JSON.stringify({files:[join(root,'missing')]}));
  put(join(root,'.claude','rules','unmanaged.md'),'Personal');
  put(join(repo,'.claude','rules','unmanaged.md'),'Project');
  put(join(globalRulesDir(env),'hub','old','stray.md'),'Stale');
  put(configPath(repo),JSON.stringify({version:3,initialized:true,harnesses:['codex']}));
  put(join(repo,'.rules','hub','old','stray.md'),'Stale');
  put(join(globalCacheDir(env),'unused','nested','content'),'cache');
  put(join(globalCacheDir(env),'note'),'keep');
  for(const dir of [backupsDir(repo),globalBackupsDir(env)]){
    for(const [index,content] of ['{','null','{}','{"createdAt":"bad"}','{"createdAt":"2000-01-01"}','{"createdAt":"2000-01-01"}'].entries()){
      put(join(dir,String(index),'manifest.json'),content);
      put(join(dir,String(index),'files','saved'),'Original data');
    }
    put(join(dir,'missing','saved'),'No manifest');
  }
  report=optimizeRuleStorage({...ctx,keepBackups:2});
  for(const code of ['backup_retention_bloat','unmanaged_native_files','orphaned_materialized_hub_files']){
    assert.deepEqual(report.actions.filter(a=>a.code===code).map(a=>a.scope).sort(),['global','project'],code);
  }
  for(const code of ['stale_config_plugin_version','orphaned_hub_cache','incomplete_rules_gitignore','stale_manifest_or_drift','harness_discovery_mismatch']){
    assert.ok(report.actions.some(a=>a.code===code),code);
  }
  assert.ok(report.semanticPackets.some(p=>p.kind==='harness_alignment_choice'));
  assert.equal(readFileSync(join(globalCacheDir(env),'note'),'utf8'),'keep');
  assert.ok(existsSync(join(backupsDir(repo),'0','manifest.json')));
  put(join(repo,'.rules','sync.mjs'),'old');
  put(configPath(repo),JSON.stringify({version:3,initialized:true,pluginVersion:PLUGIN_VERSION,harnesses:['codex']}));
  assert.ok(optimizeRuleStorage(ctx).actions.some(a=>a.code==='stale_embedded_sync_script'));
});

test('policy analysis distinguishes global redundancy, local contradictions, prose and shadows',t=>{
  const ctx=setup(t);
  const {repo,env}=ctx;
  initGlobal({env,harnesses:['codex']});
  initRepo(repo);
  const prose=['Never use `unknown task`.','Never use `node`.','Do not use `git <args>`.','Never run `npm publish --dry-run --quiet`.','Never run `npm publish --dry-run --quiet`.','Never use `git push`.'];
  put(join(globalRulesDir(env),'commands.md'),'---\nmode: always\n---\n'+prose.join('\n'));
  const network={kind:'network',host:'example.org',decision:'deny'};
  const command={kind:'command',pattern:['git'],decision:'deny'};
  put(join(globalPoliciesDir(env),'guard.json'),JSON.stringify({id:'guard',rules:[
    network,{...network,decision:'allow'},command,{...command,pattern:['git','push']},
    {kind:'host_executable',name:'git',paths:['/usr/bin/git']},{kind:'file_write',paths:['tmp/**'],decision:'deny'},
  ]}));
  put(join(repo,'.rules','policies','service.json'),JSON.stringify({id:'service',rules:[{...network,decision:'allow'},network]}));
  const report=optimizePolicies(ctx);
  assert.ok(report.actions.some(a=>a.code==='shadowed_policy_rule'));
  assert.equal(report.actions.filter(a=>a.code==='contradictory_policy_rule').length,2);
  assert.ok(report.actions.some(a=>a.code==='duplicate_policy_rule' && !a.autoFixable));
  assert.equal(report.semanticPackets.filter(p=>p.kind==='graduate_prose_to_policy').length,1);
  assert.match(report.semanticPackets[0]?.title ?? '',/npm publish/);
});

test('hub hygiene distinguishes policy-only packs and reports dead checkouts and invalid references',t=>{
  const ctx=setup(t);
  const {root,repo,env,targets}=ctx;
  const hub=join(root,'team');
  const absent=join(root,'gone');
  put(join(hub,'rulebook-hub.json'),JSON.stringify({version:2,name:'team',defaultPacks:['base']}));
  put(join(hub,'rules','main.md'),'---\nmode: always\n---\nMain');
  put(join(hub,'rules','other.md'),'---\nmode: always\n---\nOther');
  for(const [name,fields] of Object.entries({base:{rules:['main.md','main.md','missing.md']},duplicates:{rules:['main.md','main.md']},missing:{rules:['other-missing.md']},empty:{},policies:{policies:['check.json']},cycle:{extends:['cycle']}})){
    put(join(hub,'packs',name+'.json'),JSON.stringify({name,...fields}));
  }
  const hubs=[{name:'team',packs:['base','bas','cycle'],include:['main','policies','unknown.md']}];
  put(globalConfigPath(env),JSON.stringify({version:3,hubs:{gone:{path:absent},team:{path:hub}},global:{installed:true,hubs}}));
  put(configPath(repo),JSON.stringify({version:3,initialized:true,hubs}));
  targets.hubs=[{name:'team',dir:hub,remote:null,source:'test',existsLocally:true,subscribers:[]},
    {name:'gone',dir:absent,remote:null,source:'test',existsLocally:false,subscribers:[]}];
  const report=optimizeHubs(ctx);
  for(const code of ['hub_missing_local_checkout','hub_pack_hygiene','hub_empty_pack','hub_orphan_rules','hub_broken_subscription_ref','hub_redundant_include','hub_pack_in_include']){
    assert.ok(report.actions.some(a=>a.code===code),code);
  }
  assert.equal(report.actions.filter(a=>a.code==='hub_empty_pack').length,1);
  assert.deepEqual(report.actions.filter(a=>a.code==='hub_pack_hygiene').map(a=>a.severity).sort(),['error','error','warning']);
});

test('rule overlap across scopes includes headings, manual review and stale globs',t=>{
  const ctx=setup(t);
  const {repo,env}=ctx;
  initRepo(repo);
  initGlobal({env,harnesses:['codex']});
  const common='## Testing\n\n'+'Cover the error paths before merging. '.repeat(11);
  put(join(globalRulesDir(env),'global.md'),'---\nmode: always\n---\n'+common+'\n\n## Global\nGlobal only.');
  put(join(repo,'.rules','project.md'),'---\nmode: always\n---\n'+common+'\n\n## Project\nProject only.');
  put(join(repo,'.rules','project-copy.md'),'---\nmode: always\n---\n'+common+'\n\n## Project\nProject only.');
  put(join(repo,'.rules','stale.md'),'---\nmode: glob\npaths: ["missing/**"]\n---\nStale');
  put(join(repo,'.rules','broad.md'),'---\nmode: glob\npaths: ["**/*"]\n---\nBroad');
  put(join(repo,'.rules','large.md'),'---\nmode: always\n---\n'+'Sample '.repeat(5000));
  put(join(repo,'.rules','short.md'),'---\nmode: on-demand\ndescription: abc\n---\nExample');
  const report=optimizeRules(ctx);
  assert.ok(report.actions.some(a=>a.code==='intra_scope_duplicate_rule' && a.autoFixable));
  assert.ok(report.actions.some(a=>a.code.includes('glob')));
  assert.ok(report.semanticPackets.some(p=>p.title.includes('Testing')||p.promptHint.includes('Testing')));
});

test('overlap suggestions distinguish unrelated hubs, transitive parents and promotion targets',t=>{
  const ctx=setup(t);
  const {root,repo,targets}=ctx;
  const common='Keep reviews focused and include a regression test for every change to the documented runtime behavior. ';
  const extra=join(root,'extra');
  for(const dir of [repo,extra]){
    put(configPath(dir),'{"version":3,"initialized":true}');
    put(join(dir,'.rules','shared.md'),common);
    put(join(dir,'.rules','core.md'),'Add repository-wide invariants, build/test commands');
    put(join(dir,'.rules','unique.md'),dir);
  }
  targets.projects.push(extra);
  const unassigned=optimizeHubs(ctx);
  assert.ok(unassigned.actions.some(a=>a.summary.includes('to a centralized hub')));
  assert.ok(unassigned.semanticPackets.some(p=>p.title.includes('a centralized hub')));
  for(const name of ['large','small','child','leaf']){
    const dir=join(root,name);
    const parents=name==='child'?['small']:name==='leaf'?['child','small']:[];
    put(join(dir,'rulebook-hub.json'),JSON.stringify({name,version:2,extends:parents}));
    for(const id of ['a','b'])put(join(dir,'rules',id+'.md'),common.repeat(2)+id+name);
    if(name==='large'){
      put(join(dir,'rules','shared.md'),common);
      put(join(dir,'packs','invalid.json'),'{');
      put(join(dir,'packs','ignore.txt'),'not a pack');
    }
    targets.hubs.push({dir,name,remote:null,source:'test',existsLocally:true,subscribers:[]});
  }
  const report=optimizeHubs(ctx);
  assert.equal(report.actions.filter(a=>a.code==='multi_repo_hub_promotion_candidate').length,1);
  const suggestions=report.semanticPackets.filter(p=>p.kind==='hub_inheritance_refactor');
  assert.equal(suggestions.length,3);
  for(const packet of suggestions){
    assert.match(packet.title,/large/);
    assert.match(packet.excerpts[0]??'',/Near match/);
  }
  put(join(root,'small','rules','shared.md'),common);
  const exact=optimizeHubs(ctx).semanticPackets.find(p=>p.kind==='hub_inheritance_refactor' && p.title.includes('small'));
  assert.equal(exact?.similarityScore,1);
});

import {applyOptimizations,optimizeAll} from '../lib/optimizer.mjs';
test('mixed stale action IDs do not partially apply, and normalization preserves scoped backups',t=>{
  const {repo,env}=setup(t);
  initRepo(repo);
  initGlobal({env,harnesses:['codex']});
  const project=join(repo,'.rules','project.md');
  const global=join(globalRulesDir(env),'shared.md');
  const body='---\nmode: always\n---\nLocal text\n';
  put(project,body.replaceAll('\n','\r\n'));
  put(global,'\uFEFF'+body.replace('Local','Global'));
  const options={env,cwd:repo,domains:['rules'],scope:'both'} as const;
  const report=optimizeAll(options);
  const actionIds=report.actions.filter(a=>a.code==='unnormalized_rule_formatting').map(a=>a.id);
  assert.equal(actionIds.length,2);
  const empty=applyOptimizations(options);
  assert.ok('message' in empty && empty.message.includes('action_ids'));
  for(const dryRun of [true,false]){
    const stale=applyOptimizations({...options,dryRun,actionIds:[...actionIds,'stale']});
    assert.ok(!stale.ok && 'message' in stale);
    assert.deepEqual(stale.unknownActionIds,['stale']);
    assert.match(readFileSync(project,'utf8'),/\r\n/);
    assert.match(readFileSync(global,'utf8'),/^\uFEFF/);
  }
  const dry=applyOptimizations({...options,actionIds,dryRun:true});
  assert.ok('selectedCount' in dry && dry.selectedCount===2);
  const response=applyOptimizations({...options,actionIds});
  assert.ok('appliedCount' in response && response.appliedCount===2);
  assert.equal(response.failedCount,0);
  assert.deepEqual(response.backups.map(b=>b.scope).sort(),['global','project']);
  assert.doesNotMatch(readFileSync(project,'utf8'),/\r/);
  assert.doesNotMatch(readFileSync(global,'utf8'),/^\uFEFF/);
});

test('storage actions migrate and refresh versioned tooling in an isolated project',t=>{
  const {repo,env}=setup(t);
  const options={env,cwd:repo,domains:['storage'],scope:'project'} as const;
  put(configPath(repo),'{"version":2,"initialized":true,"harnesses":["codex"]}');
  const apply=(code:string):void=>{
    const report=optimizeAll(options);
    const action=report.actions.find(a=>a.code===code);
    assert.ok(action?.autoFixable,code+' '+report.actions.map(a=>a.code));
    const response=applyOptimizations({...options,actionIds:[action.id]});
    assert.ok('applied' in response && response.applied[0]?.ok,code);
  };
  apply('legacy_config_schema');
  assert.match(readFileSync(configPath(repo),'utf8'),/"version": 3/);
  put(configPath(repo),'{"version":3,"initialized":true,"harnesses":["codex"]}');
  put(join(repo,'.rules/sync.mjs'),'old');
  apply('stale_embedded_sync_script');
  assert.ok(readFileSync(configPath(repo),'utf8').includes(PLUGIN_VERSION));
  assert.notEqual(readFileSync(join(repo,'.rules/sync.mjs'),'utf8'),'old');
  put(join(repo,'.rules/.gitignore'),'custom\n');
  apply('incomplete_rules_gitignore');
  assert.match(readFileSync(join(repo,'.rules/.gitignore'),'utf8'),/^custom\n/);
});

test('global rules reserve section names and preserve unrestricted activation',t=>{
  const ctx=setup(t);
  const {env}=ctx;
  initGlobal({env,harnesses:['codex']});
  const root=globalRulesDir(env);
  const section='## Testing\n\n'+'Cover the error paths before merging. '.repeat(11);
  put(join(root,'testing.md'),'---\nmode: always\n---\nExisting');
  put(join(root,'first.md'),'---\nmode: always\n---\n'+section+'\n\n## First\nOne');
  put(join(root,'second.md'),'---\nmode: always\nharnesses: ["codex"]\n---\n'+section+'\n\n## Second\nTwo');
  put(join(root,'manual.md'),'---\nmode: manual\ndescription: brief\n---\nManual');
  put(join(root,'glob.md'),'---\nmode: glob\npaths: ["**/*"]\n---\nGlob');
  put(join(root,'big.md'),'---\nmode: always\n---\n'+'Sample '.repeat(1000));
  put(join(root,'copy.md'),'---\nmode: always\n---\nExisting');
  const report=optimizeRules(ctx);
  const spec=report.actions.find(a=>a.code==='intra_scope_duplicate_sections')?.applySpec;
  assert.ok(spec?.kind==='extract_shared_section');
  assert.equal(spec.payload.sharedRuleName,'testing-2.md');
  assert.deepEqual(spec.payload.harnesses,[]);
  for(const code of ['intra_scope_duplicate_rule','weak_on_demand_description','overbroad_glob_rule']){
    assert.ok(report.actions.some(a=>a.scope==='global' && a.code===code),code);
  }
  assert.ok(report.semanticPackets.some(p=>p.kind==='oversized_always_rule' && p.suggestedArgs && 'scope' in p.suggestedArgs && p.suggestedArgs.scope==='global'));
});

test('a hub override is redundant only when activation metadata is unchanged',t=>{
  const ctx=setup(t);
  const {repo}=ctx;
  initRepo(repo);
  const rules=join(repo,'.rules');
  put(join(rules,'hub/team/base.md'),'---\nmode: always\n---\nShared');
  function redundant(fields:string):boolean {
    put(join(rules,'local.md'),'---\nmode: always\noverrides: "hub/team/base.md"\n'+fields+'---\nShared');
    return optimizeRules(ctx).actions.some(a=>a.code==='noop_hub_override' && a.autoFixable);
  }
  assert.ok(redundant(''));
  for(const field of ['harnesses: ["codex"]','priority: 1','description: different','id: local']){
    assert.equal(redundant(field+'\n'),false,field);
  }
});

import {loadConfig,loadGlobalConfig,loadCanonicalRules} from '../lib/config.mjs';

test('storage commands align discovered harnesses and adopt personal rules',t=>{
  const {repo,env}=setup(t);
  initRepo(repo,{harnesses:['codex']});
  put(join(repo,'.claude/rules/local.md'),'# Local convention\n\nRun all checks.');
  const options={env,cwd:repo,scope:'project',domains:['storage']} as const;
  for(const code of ['harness_discovery_mismatch','unmanaged_native_files']){
    const action=optimizeAll(options).actions.find(a=>a.code===code);
    assert.ok(action?.autoFixable,code);
    const response=applyOptimizations({...options,actionIds:[action.id]});
    assert.ok('applied' in response && response.applied[0]?.ok,code);
  }
  assert.ok(loadConfig(repo).config.harnesses.includes('claude'));
  assert.ok(loadCanonicalRules(repo).some(r=>r.body.includes('Run all checks')));
});

test('hub repairs unregister missing checkouts and preserve pack metadata',t=>{
  const {root,repo,env}=setup(t);
  const hub=join(root,'team');
  const pack=join(hub,'packs/base.json');
  const registered={gone:{path:join(root,'absent')},team:{path:hub}};
  put(join(hub,'rulebook-hub.json'),JSON.stringify({version:2,name:'team',defaultPacks:['base']}));
  put(join(hub,'rules','main.md'),'---\nmode: always\n---\nMain');
  put(pack,JSON.stringify({name:'base',rules:['main.md','main.md','missing.md'],description:'retain'}));
  const hubs=[{name:'team',packs:['base'],include:['main.md']},{name:'other',enabled:false}];
  put(globalConfigPath(env),JSON.stringify({version:3,hubs:registered,global:{installed:true,hubs}}));
  put(configPath(repo),JSON.stringify({version:3,initialized:true,hubs}));
  const options={env,cwd:repo,scope:'both',domains:['hubs']} as const;
  for(const code of ['hub_missing_local_checkout','hub_pack_hygiene','hub_redundant_include']){
    const report=optimizeAll(options);
    const actionIds=report.actions.filter(a=>a.code===code && a.autoFixable).map(a=>a.id);
    assert.ok(actionIds.length,code+' '+report.actions.map(a=>a.code));
    const result=applyOptimizations({...options,actionIds});
    assert.ok('applied' in result && result.applied.every(a=>a.ok),code);
  }
  assert.equal(loadGlobalConfig(env).config.hubs['gone'],undefined);
  assert.deepEqual(loadConfig(repo).config.hubs[0]?.include,[]);
  assert.deepEqual(loadGlobalConfig(env).config.global.hubs[0]?.include,[]);
  assert.deepEqual(JSON.parse(readFileSync(pack,'utf8')),{name:'base',rules:['main.md'],description:'retain'});
});

test('global duplicate removal leaves a single canonical copy',t=>{
  const {repo,env}=setup(t);
  initGlobal({env,harnesses:['codex']});
  const paths=['a.md','b.md'].map(name=>join(globalRulesDir(env),name));
  for(const file of paths)put(file,'---\nmode: always\n---\nShared rule\n');
  const options={env,cwd:repo,scope:'global',domains:['rules']} as const;
  const action=optimizeAll(options).actions.find(a=>a.code==='intra_scope_duplicate_rule');
  assert.ok(action?.autoFixable);
  const result=applyOptimizations({...options,actionIds:[action.id]});
  assert.ok('appliedCount' in result && result.appliedCount===1);
  assert.equal(paths.filter(file=>existsSync(file)).length,1);
});

test('locked and scoped duplicates cannot silently change rule activation',t=>{
  const ctx=setup(t);
  const {repo,env}=ctx;
  initRepo(repo,{harnesses:['codex']});
  initGlobal({env,harnesses:['codex']});
  const project=join(repo,'.rules');
  const global=globalRulesDir(env);
  const pair=(dir:string,a:string,b:string,body:string):void=>{
    for(const [name,fields] of [['first',a],['second',b]] as const){
      put(join(dir,name+'.md'),'---\n'+fields+'\n---\n'+body);
    }
  };
  const glob='mode: glob\npaths: ["src/**"]';
  pair(project,glob,glob+'\nlocked: true','Only source');
  pair(global,'mode: always\nlocked: true','mode: always\nlocked: true','Both locked');
  const report=optimizeRules(ctx);
  const projectCopy=report.actions.find(a=>a.scope==='project' && a.code==='intra_scope_duplicate_rule');
  assert.ok(projectCopy?.autoFixable && projectCopy.targetPath?.endsWith('first.md'));
  const globalCopy=report.actions.find(a=>a.scope==='global' && a.code==='intra_scope_duplicate_rule');
  assert.equal(globalCopy?.autoFixable,false);
  pair(project,glob,glob+'\ndescription: specific','Only source');
  const distinct=optimizeRules(ctx);
  assert.equal(distinct.actions.find(a=>a.scope==='project' && a.code==='intra_scope_duplicate_rule')?.autoFixable,false);
  const overlap='Always cover both normal and unusual inputs with meaningful tests before publishing';
  put(join(project,'one.md'),'---\nmode: always\n---\n'+overlap+' locally');
  put(join(project,'two.md'),'---\nmode: always\n---\n'+overlap+' globally');
  assert.ok(optimizeRules(ctx).semanticPackets.some(p=>p.kind==='near_duplicate_rules' && p.excerpts.every(e=>e.includes(overlap))));
});

test('global policy deduplication keeps one rule per decision and pattern',t=>{
  const {env,repo}=setup(t);
  initGlobal({env,harnesses:['codex']});
  const file=join(globalPoliciesDir(env),'demo.json');
  const entry={kind:'command',pattern:['format',['src','test'],'*'],decision:'prompt'};
  const sibling={kind:'command',pattern:['format','docs','*'],decision:'deny'};
  put(file,JSON.stringify({id:'demo',rules:[entry,sibling,entry]}));
  const options={env,cwd:repo,scope:'global',domains:['policies']} as const;
  const action=optimizeAll(options).actions.find(a=>a.applySpec?.kind==='dedupe_policy_file');
  assert.ok(action?.autoFixable);
  const response=applyOptimizations({...options,actionIds:[action.id]});
  assert.ok('appliedCount' in response && response.appliedCount===1);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{id:'demo',rules:[entry,sibling]});
});
