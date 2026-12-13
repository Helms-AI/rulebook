import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = path.join(PLUGIN_ROOT, 'scripts', 'rulebook.mjs');
const MCP_JSON = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.mcp.json'), 'utf8'));

function runMcpSession(command, args, env, cwd, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let stderr = '';
    let buf = '';

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, responses, stderr }));

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

test('MCP stdio server serves initialize, resources, docs_* tools, and full rules_* workflow', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-mcp-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const env = {
    ...process.env,
    RULEBOOK_NO_AUTO_BOOTSTRAP: '1',
    RULEBOOK_HOME: path.join(base, 'rulebook-home'),
    HARNESS_SPI_HOME: path.join(base, 'spi-home'),
    CLAUDE_CONFIG_DIR: path.join(base, 'claude'),
    CODEX_HOME: path.join(base, 'codex'),
    GEMINI_CONFIG_DIR: path.join(base, 'gemini-config'),
  };
  try {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'resources/list' },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'rulebook://docs/antigravity/modular-rules' } },
      { jsonrpc: '2.0', id: 4, method: 'tools/list' },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'docs_matrix', arguments: { topic: 'glob' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'rules_init', arguments: { repo_path: repo } } },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'rules_upsert',
          arguments: {
            repo_path: repo,
            name: 'api',
            mode: 'glob',
            description: 'REST API handler validation rules',
            paths: ['src/api/**/*.{ts,tsx}'],
            body: '# API Rules\n\nValidate every request payload.',
          },
        },
      },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'rules_audit', arguments: { repo_path: repo } } },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'rules_sync', arguments: { repo_path: repo, check: true } } },
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'policy_manage',
          arguments: {
            action: 'upsert',
            repo_path: repo,
            id: 'safety',
            description: 'Block destructive force pushes',
            rules: [
              {
                kind: 'command',
                pattern: ['git', 'push', ['--force', '-f']],
                decision: 'forbidden',
                justification: 'Never force push shared branches.',
              },
            ],
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'policy_manage',
          arguments: { action: 'check', repo_path: repo, command: 'git push --force origin main' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'rules_restore', arguments: { repo_path: repo } },
      },
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'optimize', arguments: { repo_path: repo } },
      },
      { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'rules_simulate', arguments: { repo_path: repo, harness: 'codex' } } },
      { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'rules_impact', arguments: { repo_path: repo, hub: 'unknown' } } },
    ];

    const { code, responses, stderr } = await runMcpSession(process.execPath, [CLI, 'mcp'], env, repo, requests);
    assert.equal(code, 0, stderr);
    const byId = new Map(responses.map((r) => [r.id, r]));

    assert.equal(JSON.parse(byId.get(14).result.content[0].text).harness, 'codex');
    assert.deepEqual(JSON.parse(byId.get(15).result.content[0].text).workspaces, []);
    assert.equal(byId.get(1).result.serverInfo.name, 'rulebook');
    assert.equal(byId.get(2).result.resources.length, 17);
    assert.match(byId.get(3).result.contents[0].text, /trigger: glob/);
    assert.equal(byId.get(4).result.tools.length, 37);
    const toolNames = new Set(byId.get(4).result.tools.map((t) => t.name));
    const reference = fs.readFileSync(path.join(PLUGIN_ROOT, 'docs/reference/cli-and-mcp.md'), 'utf8');
    const documented = [...reference.matchAll(/^\| `([a-z_]+)`/gm)].map(match => match[1]);
    assert.deepEqual(documented.sort(), [...toolNames].sort(), 'MCP reference must match the live registry');
    for (const expected of [
      'rules_simulate',
      'rules_impact',
      'rulebook_open_dashboard',
      'rulebook_dashboard_watch',
      'rules_bootstrap',
      'rules_adopt',
      'rules_absorb',
      'rules_restore',
      'policy_manage',
      'optimize',
      'optimize_rules',
      'optimize_rule_storage',
      'optimize_hubs',
      'optimize_policies',
      'optimize_apply',
    ]) {
      assert.ok(toolNames.has(expected), `missing MCP tool: ${expected}`);
    }

    const matrix = JSON.parse(byId.get(5).result.content[0].text);
    assert.equal(matrix.ok, true);
    assert.ok(matrix.providers.claude && matrix.providers.codex && matrix.providers.antigravity);

    const initOut = JSON.parse(byId.get(6).result.content[0].text);
    assert.equal(initOut.ok, true);

    const upsertOut = JSON.parse(byId.get(7).result.content[0].text);
    assert.equal(upsertOut.ok, true);
    assert.equal(upsertOut.action, 'created');

    const auditOut = JSON.parse(byId.get(8).result.content[0].text);
    assert.equal(auditOut.ok, true);
    assert.equal(auditOut.inSync, true);

    const checkOut = JSON.parse(byId.get(9).result.content[0].text);
    assert.equal(checkOut.ok, true);
    assert.equal(checkOut.inSync, true);

    const policyUpsert = JSON.parse(byId.get(10).result.content[0].text);
    assert.equal(policyUpsert.ok, true);
    assert.equal(policyUpsert.sync.ok, true);

    const policyCheck = JSON.parse(byId.get(11).result.content[0].text);
    assert.equal(policyCheck.ok, true);
    assert.equal(policyCheck.decision, 'deny');

    const restoreList = JSON.parse(byId.get(12).result.content[0].text);
    assert.equal(restoreList.ok, true);
    assert.ok(Array.isArray(restoreList.backups));

    const optReport = JSON.parse(byId.get(13).result.content[0].text);
    assert.equal(optReport.ok, true);
    assert.equal(typeof optReport.scorecard.overallScore, 'number');
    assert.deepEqual(optReport.domains, ['rules', 'storage', 'hubs', 'policies']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('.mcp.json inline launcher starts server even when ${CLAUDE_PLUGIN_ROOT} is passed literally (Codex behavior)', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-launcher-'));
  try {
    const serverCfg = MCP_JSON.mcpServers.rulebook;
    const env = { ...process.env, RULEBOOK_PLUGIN_ROOT: PLUGIN_ROOT, RULEBOOK_NO_AUTO_BOOTSTRAP: '1' };
    const { code, responses, stderr } = await runMcpSession(
      serverCfg.command,
      serverCfg.args,
      env,
      repo,
      [{ jsonrpc: '2.0', id: 1, method: 'ping' }],
    );
    assert.equal(code, 0, stderr);
    assert.deepEqual(responses[0], { jsonrpc: '2.0', id: 1, result: {} });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('MCP stdio server handles global scope, rules_status, and end-to-end hub_* workflow', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-mcp-hub-'));
  const repo = path.join(base, 'repo');
  const hubDir = path.join(base, 'hub');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const env = {
    ...process.env,
    RULEBOOK_NO_AUTO_BOOTSTRAP: '1',
    RULEBOOK_HOME: path.join(base, 'rulebook-home'),
    HARNESS_SPI_HOME: path.join(base, 'spi-home'),
    CLAUDE_CONFIG_DIR: path.join(base, 'claude'),
    CODEX_HOME: path.join(base, 'codex'),
    GEMINI_CONFIG_DIR: path.join(base, 'gemini-config'),
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  try {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rules_init', arguments: { scope: 'global' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rules_init', arguments: { scope: 'project', repo_path: repo } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hub_init', arguments: { hub_path: hubDir, name: 'central' } } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'hub_store',
          arguments: {
            hub_name: 'central',
            name: 'stacks/go.md',
            mode: 'glob',
            description: 'Go conventions',
            paths: ['**/*.go'],
            body: '# Go\n\nAlways handle errors.',
            pack: 'go',
          },
        },
      },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'hub_browse', arguments: { hub_name: 'central', action: 'catalog' } } },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'hub_subscribe', arguments: { scope: 'project', repo_path: repo, hub_name: 'central', packs: ['base', 'go'] } },
      },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'hub_sync', arguments: { scope: 'project', repo_path: repo, check: true } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'rules_status', arguments: { repo_path: repo } } },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'rules_explain', arguments: { scope: 'project', repo_path: repo } } },
    ];

    const { code, responses, stderr } = await runMcpSession(process.execPath, [CLI, 'mcp'], env, repo, requests);
    assert.equal(code, 0, stderr);
    const byId = new Map(responses.map((r) => [r.id, JSON.parse(r.result.content[0].text)]));

    assert.equal(byId.get(1).ok, true);
    assert.equal(byId.get(2).ok, true);
    assert.equal(byId.get(3).commit.committed, true);
    assert.equal(byId.get(4).commit.committed, true);
    assert.equal(byId.get(5).packs.length, 2);
    assert.equal(byId.get(6).ok, true);
    assert.equal(byId.get(7).inSync, true);
    assert.equal(byId.get(8).global.installed, true);
    assert.equal(byId.get(8).project.initialized, true);
    assert.equal(byId.get(8).project.hubInSync, true);
    assert.equal(byId.get(8).hubs.hubs[0].name, 'central');
    assert.equal(byId.get(9).ok, true);
    assert.deepEqual(byId.get(9).resolvedHubOrder, ['central']);
    assert.ok(byId.get(9).budgetByOrigin.central);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
