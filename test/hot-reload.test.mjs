import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { startDashboardServer } from '../lib/dashboard.mjs';
import { handleRpc } from '../lib/mcp.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeTempEnv(base) {
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RULEBOOK_NO_AUTO_BOOTSTRAP: '1',
    RULEBOOK_HOME: path.join(home, '.config', 'rulebook'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    GEMINI_CONFIG_DIR: path.join(home, '.gemini', 'config'),
    HARNESS_SPI_HOME: path.join(home, '.config', 'harness-spi'),
  };
}

test('Built-in MCP hot-reload supervisor survives mid-save syntax errors, hot-swaps modified lib/*.mjs without dropping stdio, and migrates parked watch calls', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-hot-reload-'));
  const pluginCopy = path.join(base, 'plugin-copy');
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(pluginCopy, { recursive: true });
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });

  for (const entry of ['lib', 'scripts', 'references', 'package.json', 'capabilities.json']) {
    fs.cpSync(path.join(REPO_ROOT, entry), path.join(pluginCopy, entry), { recursive: true });
  }
  fs.mkdirSync(path.join(pluginCopy, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginCopy, 'assets', 'dashboard.html'),
    '<!doctype html><html><head><style>body{color:#fff}</style></head><body><script type="module">console.log(1)</script></body></html>',
    'utf8',
  );

  const env = makeTempEnv(base);
  const child = spawn(process.execPath, [path.join(pluginCopy, 'scripts', 'rulebook.mjs'), 'mcp'], {
    cwd: workspace,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  /** @type {Array<Record<string, any>>} */
  const messages = [];
  /** @type {Array<() => void>} */
  const waiters = [];
  let buf = '';

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      messages.push(JSON.parse(line));
      for (const w of waiters.splice(0, waiters.length)) w();
    }
  });

  const waitForMessage = async (predicate, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = messages.find(predicate);
      if (hit) return hit;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(200, Math.max(20, deadline - Date.now())));
        waiters.push(() => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
    }
    throw new Error(`Timed out waiting for MCP message. Seen: ${JSON.stringify(messages.map((m) => m.id ?? m.method))}`);
  };

  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

  try {
    // 1. Standard MCP handshake + initial rules_status
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    const initReply = await waitForMessage((m) => m.id === 1);
    assert.equal(initReply.result.capabilities.tools.listChanged, true);
    assert.equal(initReply.result.capabilities.resources.listChanged, true);

    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rules_status', arguments: {} } });
    const statusBefore = await waitForMessage((m) => m.id === 2);
    const parsedBefore = JSON.parse(statusBefore.result.content[0].text);
    assert.equal(parsedBefore.pluginVersion, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version);

    // Prime revision and park a long-running `rulebook_dashboard_watch` call across the upcoming hot-swap
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'rulebook_dashboard_watch', arguments: { since_revision: 'rev-000000000000', timeout_ms: 500 } },
    });
    const primeWatch = await waitForMessage((m) => m.id === 3);
    const currentRev = primeWatch.result.structuredContent.revision;

    send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'rulebook_dashboard_watch', arguments: { since_revision: currentRev, timeout_ms: 800 } },
    });

    // 2. Write a broken syntax error into `lib/config.mjs` — syntax gate must keep the active worker alive!
    const configMjsPath = path.join(pluginCopy, 'lib', 'config.mjs');
    const originalConfigMjs = fs.readFileSync(configMjsPath, 'utf8');
    fs.writeFileSync(configMjsPath, `${originalConfigMjs}\nexport const BROKEN_SYNTAX = {{{;\n`, 'utf8');
    await new Promise((r) => setTimeout(r, 320));

    send({ jsonrpc: '2.0', id: 5, method: 'ping' });
    const pingDuringSyntaxError = await waitForMessage((m) => m.id === 5);
    assert.deepEqual(pingDuringSyntaxError.result, {});

    // 3. Save valid updated `lib/config.mjs` changing `PLUGIN_VERSION` -> supervisor must hot-swap without dropping stdio!
    const updatedConfigMjs = originalConfigMjs.replace(
      'export const PLUGIN_VERSION = (() => {',
      "export const PLUGIN_VERSION = '0.7.99-hot' || (() => {",
    );
    assert.notEqual(updatedConfigMjs, originalConfigMjs);
    fs.writeFileSync(configMjsPath, updatedConfigMjs, 'utf8');

    await waitForMessage((m) => m.method === 'notifications/tools/list_changed');
    await waitForMessage((m) => m.method === 'notifications/resources/list_changed');

    // Parked `rulebook_dashboard_watch` (id: 4) resolves cleanly after migrating onto the new worker
    const migratedWatch = await waitForMessage((m) => m.id === 4);
    assert.equal(migratedWatch.result.isError, false);

    // Subsequent call on the SAME stdio connection sees the newly loaded ESM module (`0.7.99-hot`)!
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'rules_status', arguments: {} } });
    const statusAfter = await waitForMessage((m) => m.id === 6);
    const parsedAfter = JSON.parse(statusAfter.result.content[0].text);
    assert.equal(parsedAfter.pluginVersion, '0.7.99-hot');
  } finally {
    child.stdin.end();
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        if (!child.killed) child.kill('SIGTERM');
        resolve(undefined);
      }, 2000);
      child.once('close', () => {
        clearTimeout(killTimer);
        resolve(undefined);
      });
    });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('UI bundle hot-reload streams zero-reload ui-css on stylesheet edits and ui-reload on script edits across SSE and SEP-1865 watch', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-ui-hot-'));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  const htmlPath = path.join(base, 'dashboard.html');
  const writeBundle = (css, js) => {
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html data-theme="dark"><head><style>${css}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`,
      'utf8',
    );
  };
  writeBundle('body { background: #080f20; }', 'console.log("v1");');

  const env = {
    ...makeTempEnv(base),
    RULEBOOK_DASHBOARD_HTML: htmlPath,
  };

  const srv = await startDashboardServer({ defaultCwd: workspace, openBrowser: false, debounceMs: 50, env });
  const ac = new AbortController();
  try {
    const sseRes = await fetch(`${srv.url}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readSseEvent = async (expectedEvent, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const idx = buffer.indexOf('\n\n');
        if (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const lines = block.split('\n');
          const evLine = lines.find((l) => l.startsWith('event: '));
          const dataLine = lines.find((l) => l.startsWith('data: '));
          if (evLine && dataLine && evLine.slice('event: '.length).trim() === expectedEvent) {
            return JSON.parse(dataLine.slice('data: '.length));
          }
          continue;
        }
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`SSE timeout waiting for ${expectedEvent}`)), Math.max(50, deadline - Date.now())),
          ),
        ]);
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      throw new Error(`Did not receive SSE event "${expectedEvent}"`);
    };

    const ready = await readSseEvent('ready');
    assert.match(ready.uiRevision, /^ui-[0-9a-f]{12}$/);
    assert.match(ready.cssRevision, /^css-[0-9a-f]{12}$/);
    assert.match(ready.jsRevision, /^js-[0-9a-f]{12}$/);

    // 1. Start SEP-1865 watch simultaneously, then mutate CSS ONLY -> expect `ui-css` over SSE and `uiCss` over MCP watch!
    const mcpCssWatchPromise = handleRpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'rulebook_dashboard_watch',
          arguments: {
            since_revision: ready.revision,
            since_ui_revision: ready.uiRevision,
            since_css_revision: ready.cssRevision,
            since_js_revision: ready.jsRevision,
            timeout_ms: 4000,
          },
        },
      },
      { defaultCwd: workspace, env },
    );

    await new Promise((r) => setTimeout(r, 90));
    writeBundle('body { background: #0c1630; color: #f3f8ff; }', 'console.log("v1");');

    const cssFrame = await readSseEvent('ui-css');
    assert.notEqual(cssFrame.cssRevision, ready.cssRevision);
    assert.match(cssFrame.css, /#0c1630/);

    const mcpCssWatch = await mcpCssWatchPromise;
    assert.equal(mcpCssWatch.result.structuredContent.uiChanged, true);
    assert.equal(mcpCssWatch.result.structuredContent.cssChanged, true);
    assert.equal(mcpCssWatch.result.structuredContent.jsChanged, false);
    assert.match(mcpCssWatch.result.structuredContent.uiCss, /#0c1630/);

    // 2. Mutate inline `<script>` -> expect `ui-reload` over SSE!
    writeBundle('body { background: #0c1630; color: #f3f8ff; }', 'console.log("v2");');
    const reloadFrame = await readSseEvent('ui-reload');
    assert.notEqual(reloadFrame.jsRevision, ready.jsRevision);
  } finally {
    ac.abort();
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
