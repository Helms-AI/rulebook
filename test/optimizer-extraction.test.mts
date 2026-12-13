import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {extractSharedSection} from '../lib/optimizers/extraction.mjs';
import {extractMarkdownSections} from '../lib/optimizers/types.mjs';
import type {SharedSection,ExtractionOptions,AnalysisOptions} from '../lib/optimizers/contracts.mjs';
import {journalLocation,recoverFiles} from '../lib/journal.mjs';
import {optimizeAll} from '../lib/optimizer.mjs';
import {initRepo,upsertRule} from '../lib/compiler.mjs';
import {optimizeRules} from '../lib/optimizers/rules-optimizer.mjs';

interface Setup extends ExtractionOptions {section:SharedSection;originals:Map<string,string>;target:string}
function setup(t:TestContext):Setup{
  const root=mkdtempSync(join(tmpdir(),'shared-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const sharedBlock='## Shared\n\nKeep both sources consistent.';
  const [part]=extractMarkdownSections(sharedBlock);
  assert.ok(part);
  const originals=new Map([
    ['a.md',('\uFEFF---\nmode: always\n---\n\n# Local\n\nA\n\n'+sharedBlock+'\n').replaceAll('\n','\r\n')],
    ['b.md',sharedBlock+'\n'],
    ['c.md',sharedBlock.replace('\n\n','\n')+'\n\n## Other\nC\n'],
  ]);
  const sourceFiles=Array.from(originals,([relPath,raw])=>{
    const absPath=join(root,relPath);
    writeFileSync(absPath,raw);
    return {relPath,absPath};
  });
  return {root,env:{HOME:root},target:join(root,'shared.md'),originals,section:{
    sharedRuleName:'shared.md',heading:part.heading,sectionBodyHash:part.bodyHash,
    sharedBlock,mode:'always',priority:10,harnesses:null,sourceFiles,
  }};
}

test('each interrupted section extraction restores sources and removes the unfinished destination',t=>{
  const {root,env,target,originals,section}=setup(t);
  for(let step=1;step<=4;step++){
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import {extractSharedSection} from './lib/optimizers/extraction.mjs';
      const {root,section,step}=JSON.parse(process.argv[1]);
      let n=0;
      extractSharedSection(section,{root,env:process.env,onWrite(){
        if(++n===step) process.kill(process.pid,'SIGKILL');
      }});
    `,JSON.stringify({root,section,step})],{env,encoding:'utf8'});
    assert.equal(child.signal,'SIGKILL',child.stderr);
    recoverFiles(journalLocation(root,env));
    assert.equal(existsSync(target),false);
    for(const [name,raw] of originals) assert.equal(readFileSync(join(root,name),'utf8'),raw);
  }
  const result=extractSharedSection(section,{root,env});
  assert.deepEqual(result.updatedSources.map(s=>s.action),['stripped_section','removed_empty','stripped_section']);
  assert.match(readFileSync(target,'utf8'),/Keep both sources consistent/);
  assert.equal(readFileSync(join(root,'a.md'),'utf8'),'\uFEFF---\r\nmode: always\r\n---\r\n\r\n# Local\r\n\r\nA\r\n');
  assert.equal(readFileSync(join(root,'c.md'),'utf8'),'## Other\nC\n');
  assert.equal(existsSync(join(root,'b.md')),false);
  assert.throws(()=>extractSharedSection(section,{root,env}),/already exists/);
});

test('invalid drafts, repeated files and changed sources fail before any write',t=>{
  const options=setup(t);
  const {section,root,target}=options;
  assert.throws(()=>extractSharedSection({...section,mode:'bad'},options),/mode/);
  const sources=section.sourceFiles;
  assert.throws(()=>extractSharedSection({...section,sourceFiles:[...sources,...sources]},options),/Unexpected/);
  assert.throws(()=>extractSharedSection({...section,sourceFiles:[{relPath:'a.md',absPath:target}]},options),/Unexpected/);
  for(const raw of ['---\nmode: [\n', 'changed',section.sharedBlock.replace('Shared','Shared  ')]){
    writeFileSync(join(root,'c.md'),raw);
    assert.throws(()=>extractSharedSection(section,options),/changed/);
    assert.equal(existsSync(target),false);
    assert.ok(existsSync(join(root,'b.md')));
  }
});

test('optimizer strategies are scoped to one invocation and must match the domain',t=>{
  const {root,env}=setup(t);
  let calls=0;
  const options:AnalysisOptions={cwd:root,env,domains:['rules']};
  const report=optimizeAll(options,{rules:{domain:'rules',analyze(ctx){calls++;return optimizeRules(ctx);}}});
  assert.equal(calls,1);
  assert.deepEqual(report.actions,optimizeAll(options).actions);
  assert.equal(calls,1);
  assert.throws(()=>optimizeAll(options,{rules:{domain:'storage',analyze:optimizeRules}}),/registered/);
  assert.throws(()=>optimizeAll(options,{rules:{domain:'rules',analyze(ctx){return {...optimizeRules(ctx),domain:'storage'};}}}),/returned/);
});

test('identical text with different activation remains a manual decision',t=>{
  const {root,env}=setup(t);
  initRepo(root);
  const body='# Guidance\n\nKeep this rule in its original scope.';
  for(const harness of ['claude','codex']){
    assert.ok(upsertRule(root,{name:'guide-'+harness,description:'Guide',mode:'always',sync:false,harnesses:[harness],body}).ok);
  }
  const result=optimizeAll({cwd:root,env,domains:['rules'],scope:'project'});
  const duplicate=result.actions.find(a=>a.code==='intra_scope_duplicate_rule');
  assert.equal(duplicate?.autoFixable,false);
  assert.equal(duplicate.applySpec,null);
});
