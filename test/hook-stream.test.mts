import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('hook waits for the complete event and reports malformed JSON only for pre-tool', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'rulebook-event-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  for (const event of ['pre-tool', 'post-tool']) {
    const child = spawn(process.execPath, [resolve('scripts/hook.mjs'), event], {
      cwd: home, signal: t.signal, env: { HOME: home, NODE_V8_COVERAGE: process.env['NODE_V8_COVERAGE'] },
    });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (data: string) => { output += data; });
    child.stdin.write('{"tool_name":');
    await delay(100);
    child.stdin.end('invalid}');
    assert.equal((await closed)[0], 0);
    if (event === 'pre-tool') {
      assert.match(output, /Invalid hook JSON payload/);
      assert.match(output, /"permissionDecision":"deny"/);
    } else assert.equal(output, '');
  }
});

import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import type {Event} from '../lib/hook-contracts.mjs';

test('hook event aliases preserve decisions, notifications and quiet paths in both output formats',t=>{
  const home=mkdtempSync(join(tmpdir(),'hook-profiles-'));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const repo=join(home,'repo');
  mkdirSync(repo);
  const env={HOME:home,PATH:process.env['PATH'],NODE_V8_COVERAGE:process.env['NODE_V8_COVERAGE'],
    RULEBOOK_HOME:join(home,'state'),HARNESS_SPI_HOME:join(home,'spi'),HARNESS_SPI_BIND_POLICY_GUARD_V1:'builtin'};
  function hook(name:string,event:Event|string,harness='codex'):string {
    const result=spawnSync(process.execPath,[resolve('scripts/hook.mjs'),name,'--harness',harness],{
      cwd:repo,env,encoding:'utf8',input:typeof event==='string'?event:JSON.stringify(event),
    });
    assert.equal(result.status,0,result.stderr);
    return result.stdout;
  }
  assert.equal(hook('pre-tool',''),'');
  assert.match(hook('pre-tool','{"input":{"command":42}}'),/Unexpected hook fields/);
  assert.equal(hook('pre-tool',{tool:'Shell',input:{CommandLine:'format'}}),'');
  assert.equal(hook('post-tool',{tool:'Command',input:{CommandLine:'format'}}),'');
  assert.equal(hook('post-tool',{input:{command:'git status'}}),'');
  assert.equal(hook('post-tool',{tool:'Edit',input:{command:'edit'}}),'');
  hook('session-start',{});
  mkdirSync(join(repo,'.git'));
  const policy=join(repo,'.rules/policies');
  mkdirSync(policy,{recursive:true});
  const file=join(policy,'demo.json');
  writeFileSync(file,JSON.stringify({id:'demo',rules:[
    {kind:'command',pattern:['format'],decision:'prompt'},
    {kind:'network',host:'example.org',decision:'deny',justification:'Review first'},
  ]}));
  for(const tool of ['Command','Shell',''])assert.match(hook('pre-tool',{tool,input:{command:'format'}}),/"decision":"ask"/);
  for(const tool of ['Web','Url','Fetch'])assert.match(hook('pre-tool',{tool,input:{Url:'https://example.org',method:'GET'}},'claude'),/Review first/);
  assert.equal(hook('pre-tool',{tool:'Other',input:{url:'https://example.org'}}),'');
  writeFileSync(file,'{');
  assert.match(hook('pre-tool',{input:{command:'format'}}),/Failed to load canonical policies/);
  for(const name of ['first','second'])writeFileSync(join(repo,'.rules',name+'.md'),'---\nmode: always\n---\nDuplicate local recommendation.');
  writeFileSync(join(repo,'.rules/config.json'),'{"version":3,"initialized":true,"harnesses":["codex"]}');
  assert.match(hook('session-start',{}),/rulebook/i);
  hook('post-tool',{input:{TargetFile:join(home,'.codex/AGENTS.md')}});
});
