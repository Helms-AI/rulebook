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
