import test from 'node:test';
import assert from 'node:assert/strict';
import { createSpiDispatcher } from '../lib/spi-dispatch.mjs';
import type { ProviderBinding, SpiHandler } from '../lib/spi-contracts.d.mts';

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SpiParameters } from '../lib/spi-contracts.d.mts';

interface Reply { readonly source: string }
const contract = 'rulebook-engine@0.1';
const version = '0.1.0';
const op = 'status';
const baseline: SpiHandler<Reply> = (params, context, env) => ({
  ok: true, result: { source: params.repoRoot ?? context.workspace ?? env['HOME'] ?? 'none' },
});
function binding(handler: SpiHandler<Reply>): ProviderBinding<Reply> {
  return { contract, version, operations: new Map([[op, handler]]) };
}

test('provider substitution preserves correlation, metadata, and isolated registration', () => {
  const table = new Map([[op, baseline]]);
  const first = createSpiDispatcher([{ contract, version, operations: table }], 'fixture');
  table.set(op, () => ({ ok: true, result: { source: 'second' } }));
  const second = createSpiDispatcher([{ contract, version, operations: table }], 'fixture');
  const request = { id: 'call', contract, op, params: { repoRoot: 'first' } };
  const expected = {
    spi: '0.2', provider: 'rulebook', id: 'call', contract, contractVersion: version,
    metadata: { version: 'fixture' }, ok: true,
  };
  assert.deepEqual(first(request, {}), { ...expected, result: { source: 'first' } });
  assert.deepEqual(second(request, {}), { ...expected, result: { source: 'second' } });
  assert.throws(() => createSpiDispatcher([binding(baseline), binding(baseline)], 'fixture'), /Duplicate/);
});

test('dispatch validates envelopes, errors, and unrecognized operations', () => {
  const dispatch = createSpiDispatcher([binding(baseline)], 'fixture');
  for (const input of [null, [], 42, '', false]) {
    const response = dispatch(input, {});
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'INVALID_REQUEST');
  }
  for (const input of [{}, { op: 'missing' }, { op, contract: 'other' }, { op, contract: 'other', contractVersion: '1.0' }]) {
    const response = dispatch(input, {});
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'UNSUPPORTED_OP');
  }
  const pong = dispatch({ op: 'spi.ping', id: ' ' }, {});
  assert.equal(pong.ok, true);
  assert.deepEqual(pong.result, { pong: true });
  assert.equal(pong.id, 'req');
  for (const exception of [new Error('failed'), 'failed']) {
    const throwing = createSpiDispatcher([binding(() => { throw exception; })], 'fixture');
    const response = throwing({ op }, {});
    assert.equal(response.ok, false);
    assert.deepEqual(response.error, { code: 'INTERNAL', retryable: false, message: 'failed' });
  }
});

test('invalid wire arguments never reach the provider', () => {
  let calls = 0;
  const dispatch = createSpiDispatcher([binding((...args) => {
    calls++;
    return baseline(...args);
  })], 'fixture');
  for (const params of [[], false, { repoRoot: 1 }, { scope: [] }, { harness: true }, { fetch: 0 },
    { dryRun: 'no' }, { checkOnly: null }, { ruleId: 4 }, { source: 7 }, { rules: 'x' }, { rules: [2] }, { maxTokens: 0.5 }]) {
    const response = dispatch({ op, params }, {});
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'INVALID_PARAMS');
  }
  for (const context of [[], { workspace: true }]) assert.equal(dispatch({ op, context }, {}).ok, false);
  assert.equal(calls, 0);
  assert.ok(dispatch({ op, params: { rules: ['a'], repoRoot: null, maxTokens: 10 }, context: { workspace: 'a' } }, {}).ok);
  assert.equal(calls, 1);
});

interface ExecRequest {
  readonly contract: string;
  readonly op: string;
  readonly params: SpiParameters;
}

test('exec provider reports invalid, uninitialized, and global-only outcomes', t => {
  const home = mkdtempSync(join(tmpdir(), 'rulebook-spi-exec-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env['PATH'], NODE_V8_COVERAGE: process.env['NODE_V8_COVERAGE'], RULEBOOK_HOME: join(home, 'settings') };
  function request(input: string | ExecRequest): string {
    const proc = spawnSync(process.execPath, [resolve('scripts/spi-provider.mjs')], {
      encoding: 'utf8', cwd: home, env, input: typeof input === 'string' ? input : JSON.stringify(input),
    });
    assert.equal(proc.status, 0, proc.stderr);
    return proc.stdout;
  }
  function engine(op: string, params: SpiParameters): string {
    return request({ contract, op, params });
  }
  function collect(maxTokens: number): string {
    return request({ contract: 'context-provider@1', op: 'collect', params: { maxTokens } });
  }
  assert.match(request('{'), /INVALID_REQUEST/);
  assert.match(request(''), /UNSUPPORTED_OP/);
  assert.match(engine('effective-rules', { scope: 'missing' }), /INVALID_PARAMS/);
  assert.match(engine('explain', { ruleId: '' }), /INVALID_PARAMS/);
  assert.match(engine('sync', { checkOnly: true }), /"synced":false/);
  assert.match(engine('sync', {}), /UNAVAILABLE/);
  assert.match(engine('subscribe', { source: 'fixture' }), /UNAVAILABLE/);
  assert.match(collect(-1), /INVALID_PARAMS/);
  assert.match(collect(0), /"items":\[\]/);
  assert.match(collect(300), /"items":\[\]/);
  const init = spawnSync(process.execPath, [resolve('scripts/rulebook.mjs'), 'init', '--global', '--harnesses', 'codex'],
    { cwd: home, env, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  assert.match(engine('sync', { checkOnly: true }), /"synced":true/);
  assert.match(engine('subscribe', { source: 'fixture', dryRun: true }), /"subscribed":true/);
  assert.match(engine('status', { repoRoot: null }), /"initialized":true/);
  assert.match(engine('explain', { ruleId: 'CORE' }), /"found":true/);
  assert.match(collect(1), /"tokens":1/);
  assert.match(collect(300), /rulebook-effective-rules/);
});

test('dispatcher validates mixed rule lists and retains wire error details for unsupported operations',()=>{
  const dispatch=createSpiDispatcher([binding(baseline)],'fixture');
  const params:SpiParameters={rules:[],fetch:false,dryRun:true,checkOnly:false,ruleId:'sample',source:'local'};
  assert.equal(dispatch({op,params},{}).ok,true);
  const malformed=dispatch({op,params:{rules:['a',1]}},{});
  assert.equal(malformed.ok,false);
  assert.equal(malformed.error.message,'Invalid SPI operation parameters or context');
  const invalid=dispatch(null,{});
  assert.equal(invalid.ok,false);
  assert.equal(invalid.error.message,'Request envelope must be a JSON object');
  for (const contractVersion of ['1.0.0',1,null]) {
    const missing=dispatch({op,contract:'other',contractVersion},{});
    assert.equal(missing.ok,false);
    assert.equal(missing.error.message,'Unsupported contract "other"');
    assert.equal(missing.contractVersion,typeof contractVersion==='string'?contractVersion:undefined);
  }
  const nonString=dispatch({op:4},{});
  assert.equal(nonString.ok,false);
  assert.equal(nonString.error.message,'Unsupported operation "" for '+contract);
});
