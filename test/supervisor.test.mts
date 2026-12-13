import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPluginSourceWatcher, runHotReloadDashboardSupervisor, runHotReloadMcpSupervisor } from '../lib/hot-reload.mjs';

const fixture = (name: string): string => join(import.meta.dirname, 'fixtures', name);
function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'rb-supervisor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for ' + predicate);
    await delay(20);
  }
}
function events(root: string): string {
  const file = join(root, 'events');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

test('MCP keeps a healthy worker after rejected initialization and moves parked requests once', async t => {
  const root = workspace(t);
  const input = new PassThrough();
  const output = new PassThrough();
  let trace = '';
  output.setEncoding('utf8').on('data', (chunk: string) => { trace += chunk; });
  const before = process.listenerCount('SIGTERM');
  const supervisor = runHotReloadMcpSupervisor({
    pluginRoot: root, cwd: root, entryScript: fixture('reload-worker.mts'), input, output, debounceMs: 40,
  });
  try {
    input.write('\ninvalid\n{"id":1,"method":"initialize","params":{}}\n{"method":"notifications/initialized"}\n');
    await until(() => trace.includes('"id":1'));
    assert.match(trace, /^invalid\n/);
    const first = trace.match(/"result":(\d+)/)?.[1];
    assert.ok(first);
    writeFileSync(join(root, 'reject'), '');
    writeFileSync(join(root, 'package.json'), '{}');
    await until(() => events(root).includes('rejected'));
    await delay(100);
    input.write('{"id":2,"method":"ping"}\n{"id":"park","method":"tools/call","params":{"name":"rulebook_dashboard_watch"}}\n');
    await until(() => events(root).includes('parked'));
    await until(() => trace.includes('"id":2'));
    assert.ok(trace.includes('"id":2,"result":' + first + '}'));
    assert.doesNotMatch(trace, /list_changed/);
    rmSync(join(root, 'reject'));
    writeFileSync(join(root, 'release'), '');
    writeFileSync(join(root, 'package.json'), '{ }');
    await until(() => trace.includes('"id":"park"'));
    assert.match(trace, /notifications\/tools\/list_changed/);
    assert.match(trace, /notifications\/resources\/list_changed/);
    assert.equal(trace.match(/"id":"park"/g)?.length, 1);
    assert.doesNotMatch(trace, /hot_reload_init/);
    assert.notEqual(trace.match(/"id":"park","result":(\d+)/)?.[1], first);
  } finally {
    input.end();
    await supervisor;
  }
  assert.equal(process.listenerCount('SIGTERM'), before);
});

test('dashboard releases a busy port even when the original worker ignores SIGTERM', async t => {
  const root = workspace(t);
  const child = spawn(process.execPath, [fixture('reload-dashboard.mts')], { cwd: root });
  const closed = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  try {
    await until(() => output.includes('"hotReload": true'));
    const port = output.match(/"port": (\d+)/)?.[1];
    assert.ok(port);
    writeFileSync(join(root, 'capabilities.json'), '{}');
    await until(() => events(root).includes('--no-open'));
    assert.equal(events(root), '--port 0 --tab network --hub demo\nstopping\n--port ' + port + ' --tab network --hub demo --no-open\n');
    assert.equal(output.match(/hotReload/g)?.length, 1);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
});

test('dashboard reports worker startup failure and removes signal handlers', async t => {
  const root = workspace(t);
  const before = process.listenerCount('SIGINT');
  const entryScript = join(root, 'empty.mjs');
  writeFileSync(entryScript, '');
  await assert.rejects(runHotReloadDashboardSupervisor({ pluginRoot: root, entryScript }), /before binding/);
  assert.equal(process.listenerCount('SIGINT'), before);
});

test('source watcher checks syntax, ignores editor noise, and rebuilds Studio after a failed build', async t => {
  const root = workspace(t);
  for (const sub of ['lib', 'references', 'assets', 'studio']) mkdirSync(join(root, sub));
  const backend: string[] = [];
  const diagnostics: string[] = [];
  const html: string[] = [];
  const custom = join(root, 'assets', 'preview.html');
  const build = join(root, 'studio', 'build-dashboard.mjs');
  writeFileSync(build, 'throw Error("build interrupted")');
  const source = join(root, 'lib', 'code.mjs');
  const watcher = createPluginSourceWatcher({
    pluginRoot: root, debounceMs: 40, env: { RULEBOOK_DASHBOARD_HTML: custom },
    onBackendReload: change => backend.push(change.relPath),
    onDiagnostic: message => diagnostics.push(message),
    onUiBundleChange: change => html.push(change.absPath),
  });
  try {
    // Some recursive watches arm asynchronously. Repeat the invalid save until
    // a syntax diagnostic confirms the watcher has received it.
    const pulse = setInterval(() => writeFileSync(source, 'const ='), 500);
    try {
      await until(() => diagnostics.some(msg => msg.includes('syntax error')));
    } finally {
      clearInterval(pulse);
    }
    writeFileSync(join(root, 'lib', 'notes.txt'), '');
    writeFileSync(join(root, 'lib', 'file.swp'), '');
    writeFileSync(join(root, 'references', 'data.txt'), '');
    assert.equal(backend.length, 0);
    writeFileSync(source, 'export const ok = true;');
    await until(() => backend.includes('lib/code.mjs'));
    writeFileSync(join(root, 'references', 'guide.md'), 'hello');
    await until(() => backend.includes('references/guide.md'));
    const dashboard = join(root, 'assets', 'dashboard.html');
    writeFileSync(dashboard, 'default');
    await until(() => html.includes(dashboard));
    writeFileSync(custom, 'preview');
    await until(() => html.includes(custom));
    writeFileSync(join(root, 'assets', 'logo.svg'), '<svg/>');
    await until(() => diagnostics.some(msg => msg.includes('build interrupted')));
    writeFileSync(build, '');
    await until(() => diagnostics.some(msg => msg.includes('rebuilt assets')));
  } finally {
    watcher.close();
  }
  const count = html.length;
  writeFileSync(custom, 'closed');
  await delay(120);
  assert.equal(html.length, count);
});

import {inspectDashboardBundleHtml} from '../lib/hot-reload.mjs';

test('bare dashboard markup shares the empty CSS and JS revisions',()=>{
  const empty=inspectDashboardBundleHtml('');
  const bare=inspectDashboardBundleHtml('<main>Preview</main>');
  assert.equal(bare.cssText,'');
  assert.equal(bare.cssRevision,empty.cssRevision);
  assert.equal(bare.jsRevision,empty.jsRevision);
});

test('supervisor recovers from oversized input and reports orphaned requests once',async t=>{
  const root=workspace(t);
  const input=new PassThrough();
  const output=new PassThrough();
  let trace='';
  input.setEncoding('utf8');
  output.setEncoding('utf8').on('data',(chunk:string)=>{trace+=chunk;});
  const entryScript=join(root,'worker.mjs');
  writeFileSync(entryScript,`process.stdin.once('data',()=>{
    console.log('');
    console.log(JSON.stringify({method:'ready'}));
    process.exitCode=3;
    process.stdin.destroy();
  });`);
  const done=runHotReloadMcpSupervisor({pluginRoot:root,cwd:root,entryScript,input,output});
  try {
    input.write('x'.repeat(2*1024*1024+1));
    await until(()=>trace.includes('Frame exceeds maximum'));
    input.write('[]\n{"id":17,"method":"initialize"}\n');
    await until(()=>trace.includes('exited unexpectedly'));
    assert.match(trace,/"method":"ready"/);
    assert.match(trace,/code 3/);
    assert.equal(trace.match(/"id":17/g)?.length,1);
  } finally {
    input.end();
    await done;
  }
});
