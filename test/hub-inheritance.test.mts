import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {refactorHubInheritance} from '../lib/hub-inheritance.mjs';
import {loadRawPacks} from '../lib/hub-manifest.mjs';

interface Fixture {childHubDir:string;parentHubDir:string;env:NodeJS.ProcessEnv;commit:false}
function fixture(t:TestContext):Fixture {
  const root=mkdtempSync(join(tmpdir(),'inherit-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const childHubDir=join(root,'child');
  const parentHubDir=join(root,'parent');
  for(const name of ['parent','child']){
    const put=(file:string,text:string):void=>{
      const target=join(root,name,file);
      mkdirSync(dirname(target),{recursive:true});
      writeFileSync(target,text);
    };
    put('rulebook-hub.json',JSON.stringify({name}));
    put('rules/same.md','---\nmode: always\n---\nIdentical\n');
    put('rules/change.md','\uFEFF---\r\nmode: always\r\npriority: '+(name==='parent'?30:40)+'\r\n---\r\n\r\nSame text\r\n');
    put('packs/base.json',JSON.stringify({rules:['same.md','change.md'],custom:'retain',policies:name==='child'?['test.json']:[]}));
    put('README.md','old');
    put('scripts/validate-hub.mjs','// manifest.version !== 1');
  }
  return {childHubDir,parentHubDir,env:{HOME:root,RULEBOOK_HOME:join(root,'config')},commit:false};
}

test('inheritance preserves policy references, extension data and meaningful metadata',t=>{
  const options=fixture(t);
  const {childHubDir}=options;
  const result=refactorHubInheritance(options);
  assert.ok(result.ok && !result.dryRun);
  assert.deepEqual(result.removedIdenticalRules,['same.md']);
  assert.deepEqual(result.stampedOverrides,['change.md']);
  const pack=loadRawPacks(childHubDir).get('base');
  assert.deepEqual(pack?.policies,['test.json']);
  assert.deepEqual(pack?.extends,['parent:base']);
  assert.match(readFileSync(join(childHubDir,'packs/base.json'),'utf8'),/"custom": "retain"/);
  assert.equal(readFileSync(join(childHubDir,'rules/change.md'),'utf8'),'\uFEFF---\r\nmode: always\r\npriority: 40\r\noverrides: "parent/change.md"\r\n---\r\n\r\nSame text\r\n');
  assert.equal(existsSync(join(childHubDir,'rules/same.md')),false);
  assert.ok(refactorHubInheritance(options).ok);
});

test('each interrupted child write rolls back before the next refactor preview',t=>{
  const files=['rules/same.md','rules/change.md','packs/base.json','rulebook-hub.json','README.md','scripts/validate-hub.mjs'];
  const options=fixture(t);
  const {childHubDir,parentHubDir,env}=options;
  const snapshot=():Buffer[]=>files.map(file=>readFileSync(join(childHubDir,file)));
  const original=snapshot();
  for(let step=1;step<=files.length;step++){
    const run=spawnSync(process.execPath,['--input-type=module','-e',`
      import {refactorHubInheritance} from './lib/hub-inheritance.mjs';
      let writes=0;
      refactorHubInheritance({childHubDir:process.argv[1],parentHubDir:process.argv[2],commit:false,
        onWrite(){if(++writes===Number(process.argv[3])) process.kill(process.pid,'SIGKILL')}});
    `,childHubDir,parentHubDir,String(step)],{env,encoding:'utf8'});
    assert.equal(run.signal,'SIGKILL',run.stderr);
    assert.ok(refactorHubInheritance({...options,dryRun:true}).ok);
    assert.deepEqual(snapshot(),original);
  }
});

import {configureHubInheritance,initHub} from '../lib/hub-inheritance.mjs';

test('inheritance changes validate names and revise parent selections without duplicates',t=>{
  const f=fixture(t);
  const {childHubDir:child,parentHubDir:parent,env}=f;
  const opts={env,commit:false};
  const missing=join(child,'missing');
  assert.equal(configureHubInheritance(missing,opts).ok,false);
  for(const action of ['add','remove'] as const){
    for(const parentName of [null,'child'])assert.equal(configureHubInheritance(child,{...opts,action,parentName}).ok,false);
  }
  const config={...opts,gitInit:false,register:false};
  initHub(child,{...config,extendsHubs:['parent',{name:'second'}],requiredPacks:['base']});
  const retained=initHub(child,config);
  assert.equal(retained.manifest.extends.length,2);
  const update=configureHubInheritance(child,{...opts,action:'upsert',parentName:'parent',parentPath:parent,
    remote:'github:demo/test',ref:'next',packs:['base'],include:['same.md'],exclude:['other.md']});
  assert.ok(update.ok);
  assert.equal(update.manifest.extends.length,2);
  assert.equal(update.manifest.extends[0]?.ref,'next');
  const removed=configureHubInheritance(child,{...opts,action:'remove',parentName:'second'});
  assert.ok(removed.ok);
  assert.equal(removed.manifest.extends.length,1);
  assert.equal(configureHubInheritance(child,{...opts,action:'remove',parentName:'second'}).ok,false);
  for(const patch of [{childHubDir:missing},{parentHubDir:missing},{parentName:'child'}]){
    assert.equal(refactorHubInheritance({...f,...patch}).ok,false);
  }
});

test('refactor retains unreferenced and uncovered children, including pack dependencies',t=>{
  const f=fixture(t);
  const {childHubDir:child,parentHubDir:parent}=f;
  for(const dir of [child,parent]){
    for(const file of ['orphan','uncovered','pair'])writeFileSync(join(dir,'rules',file+'.md'),file);
    writeFileSync(join(dir,'packs','loop.json'),JSON.stringify({extends:['loop'],rules:[]}));
  }
  writeFileSync(join(child,'rules/local.md'),'child only');
  writeFileSync(join(child,'packs/extra.json'),JSON.stringify({extends:['base'],rules:['same.md','uncovered.md','pair.md']}));
  for(const name of ['extra','other','alt'])writeFileSync(join(parent,'packs',name+'.json'),JSON.stringify({rules:['pair.md']}));
  const preview=refactorHubInheritance({...f,dryRun:true});
  assert.ok(preview.ok && preview.dryRun);
  assert.deepEqual(preview.wouldRemoveIdenticalRules,['pair.md','same.md']);
  assert.deepEqual(preview.packUpdates['extra']?.extends,['base','parent:extra']);
  assert.deepEqual(preview.packUpdates['extra']?.rules,['uncovered.md']);
  writeFileSync(join(child,'rules/pair.md'),'---\nmode: always\ninvalid key\n---\ninvalid');
  assert.equal(refactorHubInheritance(f).ok,false);
  assert.equal(readFileSync(join(child,'rules/orphan.md'),'utf8'),'orphan');
  assert.ok(existsSync(join(child,'rules/same.md')));
});
