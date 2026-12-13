import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function member(input: unknown, key: string): unknown {
  assert.ok(typeof input === 'object' && input !== null && Object.hasOwn(input, key), key);
  return Object.getOwnPropertyDescriptor(input, key)?.value;
}

test('MCP exercises every advertised tool over stdio, preserving request ids and response shape', t => {
  const home = mkdtempSync(join(tmpdir(), 'rulebook-rpc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'workspace');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const hub = join(home, 'local');
  const calls = [
    ['docs_list', {}], ['docs_read', {uri:'rulebook://docs/codex/agents-md'}],
    ['docs_search', {query:'agents'}], ['docs_matrix', {}],
    ['rules_init',{harnesses:['codex']}], ['rules_status',{}],
    ['rules_upsert',{name:'example',mode:'always',body:'Example content'}],
    ['rules_list',{}], ['rules_read',{name:'example'}], ['rules_sync',{check:true}],
    ['rules_audit',{}], ['rules_explain',{rule:'example'}],
    ['rules_simulate',{harness:'codex'}], ['rules_impact',{hub:'local'}],
    ['rules_migrate_config',{dry_run:true}], ['rules_migrate',{dry_run:true}],
    ['rules_adopt',{dry_run:true}], ['rules_bootstrap',{dry_run:true}],
    ['rules_absorb',{dry_run:true}], ['rules_restore',{}],
    ['hub_init',{name:'local',hub_path:hub,git_init:false,commit:false,register:true}],
    ['hub_register',{action:'list'}],
    ['hub_store',{hub_path:hub,name:'shared',mode:'always',body:'Shared',pack:'base',commit:false}],
    ['hub_extend',{hub_path:hub,action:'set-required-packs',required_packs:['base'],commit:false}],
    ['hub_browse',{hub_path:hub,fetch:false}],
    ['hub_subscribe',{hub_name:'local',hub_path:hub,packs:['base'],pull:false}],
    ['hub_sync',{fetch:false,dry_run:true}],
    ['policy_manage',{action:'list'}], ['optimize',{}], ['optimize_rules',{}],
    ['optimize_rule_storage',{}], ['optimize_hubs',{}], ['optimize_policies',{}],
    ['optimize_apply',{safe_only:true,dry_run:true}],
    ['rulebook_open_dashboard',{open_browser:false}], ['rulebook_dashboard_watch',{timeout_ms:50}],
    ['rules_remove',{name:'example'}],
  ] as const;
  const input = [{method:'tools/list',id:0}, ...calls.map(([name,args],i) =>
    ({method:'tools/call',id:i+1,params:{name,arguments:args}}))].map(req => JSON.stringify({jsonrpc:'2.0',...req})).join('\n')+'\n';
  const run = spawnSync(process.execPath,[resolve('scripts/rulebook.mjs'),'mcp','--no-hot-reload'], {
    input, encoding:'utf8', cwd:repo, timeout:30000, maxBuffer:8*1024*1024,
    env:{HOME:home, PATH:process.env['PATH'], NODE_V8_COVERAGE:process.env['NODE_V8_COVERAGE'],
      RULEBOOK_NO_AUTO_BOOTSTRAP:'1',RULEBOOK_HOME:join(home,'config'), HARNESS_SPI_HOME:join(home,'spi')},
  });
  assert.equal(run.status,0,run.stderr);
  const replies: unknown[] = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length,calls.length+1);
  const tools = member(member(replies[0],'result'),'tools');
  assert.ok(Array.isArray(tools));
  assert.deepEqual(tools.map((tool:unknown)=>member(tool,'name')).sort(),calls.map(([name])=>name).sort());
  for (const [index,[name]] of calls.entries()) {
    const reply = replies[index+1];
    const details = name+' '+JSON.stringify(reply).slice(0,300);
    assert.equal(member(reply,'id'),index+1,details);
    assert.equal(member(reply,'jsonrpc'),'2.0');
    assert.ok(typeof reply === 'object' && reply !== null && 'result' in reply, details);
    const result = reply.result;
    assert.equal(member(result,'isError'),false,details);
    const content = member(result,'content');
    assert.ok(Array.isArray(content) && content.length>0, details);
    const body = member(content[0],'text');
    assert.equal(typeof body,'string',details);
    if (name==='rules_read') assert.match(String(body), /Example content/);
    if (name==='hub_browse') assert.match(String(body), /shared/);
  }
});
