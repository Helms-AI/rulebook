import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';

import {
  MCP_APP_MIME,
  RULEBOOK_DASHBOARD_URI,
  buildRulebookDashboardSnapshot,
  startDashboardServer,
} from '../lib/dashboard.mjs';
import { handleRpc } from '../lib/mcp.mjs';
import { initRepo } from '../lib/compiler.mjs';
import { initGlobal } from '../lib/global.mjs';
import {
  configureHubInheritance,
  initHub,
  storeHubPolicy,
  storeHubRule,
  subscribeToHub,
} from '../lib/hub.mjs';

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-dashboard-test-'));
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RULEBOOK_HOME: path.join(home, '.config', 'rulebook'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    GEMINI_CONFIG_DIR: path.join(home, '.gemini', 'config'),
    HARNESS_SPI_HOME: path.join(home, '.config', 'harness-spi'),
    GIT_AUTHOR_NAME: 'Rulebook Dashboard Test',
    GIT_AUTHOR_EMAIL: 'dashboard@example.com',
    GIT_COMMITTER_NAME: 'Rulebook Dashboard Test',
    GIT_COMMITTER_EMAIL: 'dashboard@example.com',
  };
  return { base, home, env };
}

test('Rulebook Network Dashboard builds full DAG, serves SEP-1865 MCP App resource + structuredContent, and runs local HTTP server', async () => {
  const { base, env } = makeSandbox();
  try {
    // 1. Seed parent hub + child extending hub + rule override + executable policy + global + project workspace
    const baseHubDir = path.join(base, 'base-hub');
    const orgHubDir = path.join(base, 'org-hub');
    assert.equal(initHub(baseHubDir, { name: 'global-core', env }).ok, true);
    assert.equal(
      storeHubRule(baseHubDir, {
        name: 'global/typing.md',
        mode: 'always',
        locked: true,
        description: 'Strict static typing',
        body: 'Never use any.',
        pack: 'base',
        env,
      }).ok,
      true,
    );
    assert.equal(
      storeHubPolicy(baseHubDir, {
        id: 'guardrails',
        description: 'Deny --no-verify',
        pack: 'base',
        rules: [{ kind: 'command', pattern: ['git', 'commit', '--no-verify'], decision: 'forbidden' }],
        env,
      }).ok,
      true,
    );

    assert.equal(initHub(orgHubDir, { name: 'org-hub', env }).ok, true);
    assert.equal(
      configureHubInheritance(orgHubDir, {
        action: 'add',
        parentName: 'global-core',
        packs: ['base'],
        env,
      }).ok,
      true,
    );

    assert.equal(initGlobal({ harnesses: ['claude', 'codex', 'antigravity'], env }).ok, true);
    assert.equal(
      subscribeToHub({
        scope: 'global',
        hubName: 'global-core',
        packs: ['base'],
        pull: true,
        env,
      }).ok,
      true,
    );

    const repoDir = path.join(base, 'sample-service');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env, stdio: 'ignore' });
    assert.equal(initRepo(repoDir, { harnesses: ['claude', 'codex', 'antigravity'] }).ok, true);
    assert.equal(
      subscribeToHub({
        scope: 'project',
        repoRoot: repoDir,
        hubName: 'org-hub',
        packs: ['base'],
        pull: true,
        env,
      }).ok,
      true,
    );

    // 2. Verify graph snapshot contains hub, pack, rule, policy, scope, and harness nodes + inheritance/subscription edges
    const snap = buildRulebookDashboardSnapshot({ defaultCwd: repoDir, env });
    assert.equal(snap.ok, true);
    assert.equal(snap.metrics.hubCount, 2);
    assert.ok(snap.metrics.ruleCount >= 2);
    assert.equal(snap.metrics.policyCount, 1);
    assert.equal(snap.metrics.workspaceCount, 2); // global + sample-service
    assert.ok(snap.graph.edges.some((e) => e.kind === 'hub-extends' && e.from === 'hub:global-core' && e.to === 'hub:org-hub'));
    assert.ok(snap.graph.edges.some((e) => e.kind === 'subscribes' && e.to === 'scope:global'));
    assert.ok(snap.graph.edges.some((e) => e.kind === 'projects-to' && e.to === 'harness:antigravity'));

    // 3. Verify SEP-1865 MCP App resource (`ui://rulebook/dashboard.html`) and `rulebook_open_dashboard` tool metadata/result
    const listRes = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, { defaultCwd: repoDir, env });
    const appRes = listRes.result.resources.find((r) => r.uri === RULEBOOK_DASHBOARD_URI);
    assert.ok(appRes);
    assert.equal(appRes.mimeType, MCP_APP_MIME);
    const fontOrigins = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];
    assert.equal(appRes._meta.ui.prefersBorder, false);
    assert.deepEqual(appRes._meta.ui.csp.resourceDomains, fontOrigins);

    const readRes = await handleRpc(
      { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: RULEBOOK_DASHBOARD_URI } },
      { defaultCwd: repoDir, env },
    );
    assert.equal(readRes.result.contents[0].mimeType, MCP_APP_MIME);
    assert.ok(readRes.result.contents[0].text.includes('Rulebook Network Dashboard'));
    assert.equal(readRes.result.contents[0]._meta.ui.prefersBorder, false);
    assert.deepEqual(readRes.result.contents[0]._meta.ui.csp.resourceDomains, fontOrigins);

    const toolsRes = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { defaultCwd: repoDir, env });
    const dashTool = toolsRes.result.tools.find((t) => t.name === 'rulebook_open_dashboard');
    assert.ok(dashTool);
    assert.equal(dashTool._meta.ui.resourceUri, RULEBOOK_DASHBOARD_URI);
    assert.equal(dashTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);

    const callRes = await handleRpc(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rulebook_open_dashboard', arguments: {} } },
      { defaultCwd: repoDir, env },
    );
    assert.equal(callRes.result.isError, false);
    assert.ok(callRes.result.structuredContent);
    assert.equal(callRes.result.structuredContent.metrics.hubCount, 2);

    // 4. Verify standalone local HTTP browser server (`/`, `/api/dashboard`, `POST /api/action`)
    const srv = await startDashboardServer({ defaultCwd: repoDir, openBrowser: false, env });
    try {
      const htmlResp = await fetch(srv.url);
      assert.equal(htmlResp.status, 200);
      assert.ok((await htmlResp.text()).includes('<!doctype html>'));

      const apiResp = await fetch(`${srv.url}/api/dashboard`);
      assert.equal(apiResp.status, 200);
      const apiJson = await apiResp.json();
      assert.equal(apiJson.metrics.hubCount, 2);

      const actResp = await fetch(`${srv.url}/api/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'sync' }),
      });
      assert.equal(actResp.status, 200);
      const actJson = await actResp.json();
      assert.equal(actJson.ok, true);
      for (const name of ['first', 'second']) {
        fs.writeFileSync(path.join(repoDir, '.rules', name + '.md'), '---\nmode: always\nid: duplicate\n---\nExample');
      }
      const failed = await fetch(`${srv.url}/api/action`, {
        method: 'POST',
        body: JSON.stringify({ action: 'sync' }),
      });
      const failure = await failed.json();
      assert.equal(failure.ok, false);
      assert.match(failure.message, /collides/);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Rulebook Dashboard streams automatic live updates via SSE (/api/events) and SEP-1865 rulebook_dashboard_watch when Rulebook files change', async () => {
  const { base, env } = makeSandbox();
  try {
    const hubDir = path.join(base, 'live-hub');
    assert.equal(initHub(hubDir, { name: 'live-hub', env }).ok, true);
    assert.equal(
      storeHubRule(hubDir, {
        name: 'global/initial.md',
        mode: 'always',
        description: 'Initial rule',
        body: 'Initial rule content.',
        pack: 'base',
        env,
      }).ok,
      true,
    );

    const repoDir = path.join(base, 'live-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env, stdio: 'ignore' });
    assert.equal(initRepo(repoDir, { harnesses: ['claude', 'codex', 'antigravity'] }).ok, true);

    const initialSnap = buildRulebookDashboardSnapshot({ defaultCwd: repoDir, env });
    assert.match(initialSnap.revision, /^rev-[0-9a-f]{12}$/);
    const repeatSnap = buildRulebookDashboardSnapshot({ defaultCwd: repoDir, env });
    assert.equal(repeatSnap.revision, initialSnap.revision);

    // 1. Verify Server-Sent Events (`GET /api/events`) emits `ready` and pushes `snapshot` automatically when a hub rule changes
    const srv = await startDashboardServer({ defaultCwd: repoDir, openBrowser: false, debounceMs: 50, env });
    try {
      const ac = new AbortController();
      const sseRes = await fetch(`${srv.url}/api/events`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
      assert.ok(sseRes.body);

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const readNextEvent = async (expectedEvent, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const idx = buffer.indexOf('\n\n');
          if (idx !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const lines = block.split('\n');
            const evLine = lines.find((l) => l.startsWith('event: '));
            const dataLine = lines.find((l) => l.startsWith('data: '));
            if (evLine && dataLine) {
              const evName = evLine.slice('event: '.length).trim();
              if (evName === expectedEvent) {
                return JSON.parse(dataLine.slice('data: '.length));
              }
            }
            continue;
          }
          const chunk = await Promise.race([
            reader.read(),
            new Promise((_, reject) => setTimeout(() => reject(new Error(`SSE timeout waiting for ${expectedEvent}`)), Math.max(50, deadline - Date.now()))),
          ]);
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        throw new Error(`Did not receive SSE event "${expectedEvent}"`);
      };

      const readyPayload = await readNextEvent('ready');
      assert.equal(readyPayload.revision, initialSnap.revision);
      assert.ok(readyPayload.watchedDirs >= 2);

      // Mutate a hub rule file on disk while SSE stream is open
      assert.equal(
        storeHubRule(hubDir, {
          name: 'global/live-added.md',
          mode: 'always',
          description: 'Added live while dashboard open',
          body: 'Live SSE rule update.',
          pack: 'base',
          env,
        }).ok,
        true,
      );

      const livePayload = await readNextEvent('snapshot');
      assert.notEqual(livePayload.revision, initialSnap.revision);
      assert.ok(livePayload.snapshot);
      assert.ok(livePayload.snapshot.rules.some((r) => r.relPath === 'global/live-added.md'));

      ac.abort();
    } finally {
      await srv.close();
    }

    // 2. Verify SEP-1865 app-only `rulebook_dashboard_watch` MCP tool (stale immediate return, live fs.watch wakeup, and idle timeout)
    const toolsRes = await handleRpc({ jsonrpc: '2.0', id: 10, method: 'tools/list' }, { defaultCwd: repoDir, env });
    const watchTool = toolsRes.result.tools.find((t) => t.name === 'rulebook_dashboard_watch');
    assert.ok(watchTool);
    assert.deepEqual(watchTool._meta.ui.visibility, ['app']);

    // 2a. Stale revision returns immediately with `changed: true`
    const staleWatch = await handleRpc(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'rulebook_dashboard_watch', arguments: { since_revision: 'rev-000000000000', timeout_ms: 500 } },
      },
      { defaultCwd: repoDir, env },
    );
    assert.equal(staleWatch.result.isError, false);
    assert.equal(staleWatch.result.structuredContent.changed, true);
    const revBeforeEdit = staleWatch.result.structuredContent.revision;
    assert.ok(revBeforeEdit);

    // 2b. Matching revision blocks until a workspace `.rules/*.md` file changes on disk, then wakes immediately
    const pendingWatch = handleRpc(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'rulebook_dashboard_watch', arguments: { since_revision: revBeforeEdit, timeout_ms: 4000 } },
      },
      { defaultCwd: repoDir, env },
    );

    await new Promise((r) => setTimeout(r, 120));
    fs.writeFileSync(
      path.join(repoDir, '.rules', 'live-local.md'),
      '---\ndescription: "Live workspace rule"\nmode: always\n---\n\n# Live Workspace Rule\n',
      'utf8',
    );

    const wokenWatch = await pendingWatch;
    assert.equal(wokenWatch.result.isError, false);
    assert.equal(wokenWatch.result.structuredContent.changed, true);
    assert.notEqual(wokenWatch.result.structuredContent.revision, revBeforeEdit);
    assert.ok(
      wokenWatch.result.structuredContent.snapshot.rules.some((r) => r.relPath === 'live-local.md'),
    );

    // 2c. Idle timeout resolves cleanly with `changed: false`
    const latestRev = wokenWatch.result.structuredContent.revision;
    const idleWatch = await handleRpc(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'rulebook_dashboard_watch', arguments: { since_revision: latestRev, timeout_ms: 90 } },
      },
      { defaultCwd: repoDir, env },
    );
    assert.equal(idleWatch.result.isError, false);
    assert.equal(idleWatch.result.structuredContent.changed, false);
    assert.equal(idleWatch.result.structuredContent.revision, latestRev);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
