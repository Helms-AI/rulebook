import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {initHub} from '../lib/hub.mjs';
import {saveGlobalConfig,saveProjectConfig} from '../lib/config.mjs';
import {dispatchSpiRequest} from '../lib/spi-provider.mjs';
import type {Response} from '../lib/spi-provider-contracts.mjs';
import type {SpiParameters} from '../lib/spi-contracts.mjs';

test('SPI subscription conveys resolution and pull errors, and sync reports both hub and projected changes',t=>{
  const home=mkdtempSync(join(tmpdir(),'spi-actions-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,RULEBOOK_HOME:join(home,'config'),HARNESS_SPI_HOME:join(home,'spi')};
  const repo=join(home,'project');
  mkdirSync(repo);
  const hub=join(home,'base');
  const call=(op:string,params:SpiParameters):Response=>dispatchSpiRequest({op,params,id:'op'},{env});
  const empty=call('effective-rules',{scope:'project',harness:' '});
  assert.ok(empty.ok && 'rules' in empty.result && empty.result.renderedMarkdown===null);
  saveProjectConfig(repo,{});
  saveGlobalConfig({global:{installed:true}},env);
  initHub(hub,{gitInit:false,commit:false,env});
  for(const repoRoot of [repo,null]){
    const absent=call('subscribe',{repoRoot,source:'missing'});
    assert.ok(!absent.ok && absent.error.code==='UNAVAILABLE');
    const invalid=call('subscribe',{repoRoot,source:hub,rules:['missing.md']});
    assert.ok(!invalid.ok && invalid.error.message.includes('missing.md'),JSON.stringify(invalid));
    const drift=call('sync',{repoRoot,checkOnly:true});
    assert.ok(drift.ok && 'synced' in drift.result && !drift.result.synced && drift.result.warnings.length);
    const linked=call('subscribe',{repoRoot,source:'base',rules:['global/core.md']});
    assert.ok(linked.ok && 'addedRules' in linked.result,JSON.stringify(linked));
    const synced=call('sync',{repoRoot});
    assert.ok(synced.ok && 'synced' in synced.result && synced.result.synced,JSON.stringify(synced));
    const status=call('status',{repoRoot});
    assert.ok(status.ok && 'hubSource' in status.result && status.result.hubSource==='base');
    const listed=call('effective-rules',{repoRoot});
    assert.ok(listed.ok && 'rules' in listed.result && listed.result.rules.some(rule=>rule.scope==='hub' && rule.source==='base'));
  }
});

import {existsSync} from 'node:fs';
import {globalRegistryPath} from '../lib/config.mjs';
import {upsertRule} from '../lib/compiler.mjs';

test('collect checks the current plan without registering the workspace or returning stale content',t=>{
  const home=mkdtempSync(join(tmpdir(),'spi-inventory-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,RULEBOOK_HOME:join(home,'config'),HARNESS_SPI_HOME:join(home,'spi')};
  const repoRoot=join(home,'project');
  mkdirSync(repoRoot);
  saveProjectConfig(repoRoot,{initialized:true,harnesses:['codex']});
  const collect=():string=>{
    const reply=dispatchSpiRequest({contract:'context-provider@1',op:'collect',params:{repoRoot}},{env});
    assert.ok(reply.ok && 'items' in reply.result);
    const item=reply.result.items[0];
    assert.ok(item);
    return item.markdown;
  };
  const options={name:'sample',mode:'always',body:'One',description:'First'};
  assert.ok(upsertRule(repoRoot,options).ok);
  assert.match(collect(),/project\(in-sync\).*First/s);
  assert.ok(upsertRule(repoRoot,{...options,body:'Two',description:'Second',sync:false}).ok);
  assert.match(collect(),/project\(drift\).*Second/s);
  assert.equal(existsSync(globalRegistryPath(env)),false);
});

import {upsertGlobalRule} from '../lib/global.mjs';

test('context collection filters global rules, labels locked rules and detects drift',t=>{
  const home=mkdtempSync(join(tmpdir(),'spi-global-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,RULEBOOK_HOME:join(home,'config'),HARNESS_SPI_HOME:join(home,'spi')};
  saveGlobalConfig({global:{installed:true}},env);
  const collect=(harness:string,maxTokens=500):string[]=>{
    const reply=dispatchSpiRequest({contract:'context-provider@1',op:'collect',params:{harness,maxTokens}},{env});
    assert.ok(reply.ok && 'items' in reply.result,JSON.stringify(reply));
    return reply.result.items.map(item=>item.markdown);
  };
  const options={env,name:'shared',description:'Shared rule',mode:'always',locked:true,harnesses:['codex'],body:'Shared'};
  assert.ok(upsertGlobalRule({...options,sync:false}).ok);
  assert.deepEqual(collect('claude'),[]);
  assert.match(collect('codex').join(''),/global\(drift\).*always, locked/s);
  assert.ok(upsertGlobalRule(options).ok);
  assert.match(collect(' ').join(''),/global\(in-sync\)/);
  for(const limit of [1,2,8,9,10]){
    const [text]=collect('codex',limit);
    assert.ok(text && Buffer.byteLength(text)<=4*limit && !text.includes('�'));
  }
});
