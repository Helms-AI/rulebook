import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bootstrapRulebook } from '../lib/bootstrap.mjs';
import { initRepo, upsertRule } from '../lib/compiler.mjs';
import { initGlobal, upsertGlobalRule } from '../lib/global.mjs';
import { initHub, storeHubRule } from '../lib/hub.mjs';
import {
  checkSpiRegistrationIsolation,
  registerContextProvider,
  registerDiscoverySubscription,
  registerPolicyGuardProvider,
  registerRulebookEngineProvider,
} from '../lib/spi-port.mjs';
import { dispatchSpiRequest } from '../lib/spi-provider.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SPI_PROVIDER_SCRIPT = path.join(ROOT, 'scripts', 'spi-provider.mjs');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function invokeExecProvider(contract, op, params = {}, env = process.env, context = {}) {
  const res = spawnSync(process.execPath, [SPI_PROVIDER_SCRIPT], {
    env,
    input: `${JSON.stringify({ spi: '0.2', id: 'test-req', contract, op, params, context })}\n`,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `spi-provider exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

test('rulebook-engine@0.1 exec provider supports spi.ping, status, effective-rules, sync, subscribe, explain, and structured errors', () => {
  const tmp = makeTmpDir('rb-spi-engine-');
  const home = path.join(tmp, 'home');
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  const repo = path.join(tmp, 'repo');
  const hubDir = path.join(tmp, 'hub');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RULEBOOK_HOME: rbHome,
    HARNESS_SPI_HOME: spiHome,
  };

  try {
    // Uninitialized status check
    const uninit = invokeExecProvider('rulebook-engine@0.1', 'status', { repoRoot: repo }, env);
    assert.equal(uninit.ok, true);
    assert.equal(uninit.spi, '0.2');
    assert.equal(uninit.provider, 'rulebook');
    assert.equal(uninit.result.initialized, false);
    assert.equal(uninit.result.inSync, false);
    assert.equal(uninit.result.ruleCount, 0);

    // Ping
    const ping = invokeExecProvider('rulebook-engine@0.1', 'spi.ping', {}, env);
    assert.equal(ping.ok, true);
    assert.deepEqual(ping.result, { pong: true });

    // Initialize global + project rules
    assert.equal(initGlobal({ harnesses: ['claude', 'codex'], env }).ok, true);
    assert.equal(
      upsertGlobalRule({
        name: 'global-style',
        mode: 'always',
        description: 'Global engineering clarity',
        body: '# Global Style\n\nKeep code explicit.',
        env,
      }).ok,
      true,
    );

    assert.equal(initRepo(repo, { harnesses: ['claude', 'codex', 'antigravity'] }).ok, true);
    assert.equal(
      upsertRule(repo, {
        name: 'strict-ts',
        id: 'strict-typescript',
        mode: 'glob',
        description: 'Strict TypeScript invariants',
        paths: ['src/**/*.ts'],
        harnesses: ['claude'],
        body: '# Strict TS\n\nNever use any.',
      }).ok,
      true,
    );

    // Status for initialized repo
    const st = invokeExecProvider('rulebook-engine@0.1', 'status', { repoRoot: repo }, env);
    assert.equal(st.ok, true);
    assert.equal(st.result.initialized, true);
    assert.equal(st.result.inSync, true);
    assert.ok(st.result.ruleCount >= 2);
    assert.ok(st.result.configPath.endsWith(path.join('.rules', 'config.json')));

    // effective-rules (merged, project, global, and harness filter)
    const merged = invokeExecProvider('rulebook-engine@0.1', 'effective-rules', { repoRoot: repo, scope: 'merged' }, env);
    assert.equal(merged.ok, true);
    assert.equal(merged.result.scope, 'merged');
    assert.ok(merged.result.rules.some((r) => r.id === 'strict-typescript' && r.severity === 'warn'));
    assert.ok(merged.result.rules.some((r) => r.id === 'global-style' && r.severity === 'error'));
    assert.match(merged.result.hash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(merged.result.renderedMarkdown.includes('strict-typescript'));

    const codexOnly = invokeExecProvider(
      'rulebook-engine@0.1',
      'effective-rules',
      { repoRoot: repo, scope: 'project', harness: 'codex' },
      env,
    );
    assert.equal(codexOnly.ok, true);
    assert.equal(codexOnly.result.harness, 'codex');
    assert.equal(codexOnly.result.rules.some((r) => r.id === 'strict-typescript'), false);

    // sync checkOnly + apply
    fs.unlinkSync(path.join(repo, 'AGENTS.md'));
    const driftCheck = invokeExecProvider('rulebook-engine@0.1', 'sync', { repoRoot: repo, checkOnly: true }, env);
    assert.equal(driftCheck.ok, true);
    assert.equal(driftCheck.result.synced, false);
    assert.ok(driftCheck.result.updatedFiles.includes('AGENTS.md'));

    const applyRes = invokeExecProvider('rulebook-engine@0.1', 'sync', { repoRoot: repo, checkOnly: false }, env);
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.result.synced, true);
    assert.ok(fs.existsSync(path.join(repo, 'AGENTS.md')));

    // subscribe to a local hub
    assert.equal(initHub(hubDir, { name: 'team-hub', gitInit: true, commit: true, env }).ok, true);
    assert.equal(
      storeHubRule(hubDir, {
        name: 'security/no-secrets',
        id: 'no-secrets',
        mode: 'always',
        locked: true,
        description: 'Never commit secrets',
        body: '# Secrets\n\nNever commit credentials.',
        pack: 'base',
        env,
      }).ok,
      true,
    );

    const badSub = invokeExecProvider('rulebook-engine@0.1', 'subscribe', { repoRoot: repo }, env);
    assert.equal(badSub.ok, false);
    assert.equal(badSub.error.code, 'INVALID_PARAMS');

    const subProbe = invokeExecProvider('rulebook-engine@0.1', 'subscribe', { repoRoot: repo, source: '__tck_probe__' }, env);
    assert.equal(subProbe.ok, true);
    assert.equal(subProbe.result.subscribed, true);
    assert.equal(subProbe.result.source, '__tck_probe__');
    assert.deepEqual(subProbe.result.addedRules, []);

    const subRes = invokeExecProvider('rulebook-engine@0.1', 'subscribe', { repoRoot: repo, source: hubDir }, env);
    assert.equal(subRes.ok, true);
    assert.equal(subRes.result.subscribed, true);
    assert.equal(subRes.result.source, hubDir);
    assert.ok(subRes.result.addedRules.some((r) => r.includes('no-secrets')));

    // explain rule provenance
    const expFound = invokeExecProvider('rulebook-engine@0.1', 'explain', { repoRoot: repo, ruleId: 'no-secrets' }, env);
    assert.equal(expFound.ok, true);
    assert.equal(expFound.result.found, true);
    assert.equal(expFound.result.source, 'team-hub');
    assert.ok(expFound.result.precedence.includes('team-hub'));
    assert.match(expFound.result.reason, /Locked/i);

    const expMissing = invokeExecProvider('rulebook-engine@0.1', 'explain', { repoRoot: repo, ruleId: 'does-not-exist' }, env);
    assert.equal(expMissing.ok, true);
    assert.equal(expMissing.result.found, false);

    // unknown op returns UNSUPPORTED_OP
    const unk = invokeExecProvider('rulebook-engine@0.1', '__tck_nonexistent_op__', {}, env);
    assert.equal(unk.ok, false);
    assert.equal(unk.error.code, 'UNSUPPORTED_OP');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('context-provider@1 collect enforces maxTokens budget, harness filtering, and empty-repo safety', () => {
  const tmp = makeTmpDir('rb-spi-ctx-');
  const home = path.join(tmp, 'home');
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    RULEBOOK_HOME: rbHome,
    HARNESS_SPI_HOME: spiHome,
  };

  try {
    const ping = invokeExecProvider('context-provider@1', 'spi.ping', {}, env);
    assert.equal(ping.ok, true);
    assert.deepEqual(ping.result, { pong: true });

    // Empty workspace/global returns items: []
    const empty = invokeExecProvider('context-provider@1', 'collect', { repoRoot: repo, maxTokens: 500 }, env);
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.result.items, []);

    assert.equal(initRepo(repo, { harnesses: ['claude', 'codex'] }).ok, true);
    for (let i = 1; i <= 8; i += 1) {
      assert.equal(
        upsertRule(repo, {
          name: `rule-${i}`,
          mode: i <= 3 ? 'always' : 'glob',
          ...(i > 3 ? { paths: [`src/mod${i}/**/*.ts`] } : {}),
          description: `Enforce invariant number ${i} across repository modules and tests`,
          body: `# Rule ${i}\n\nKeep invariant ${i} satisfied.`,
        }).ok,
        true,
      );
    }

    const full = invokeExecProvider('context-provider@1', 'collect', { repoRoot: repo, harness: 'claude', maxTokens: 2000 }, env);
    assert.equal(full.ok, true);
    assert.equal(full.result.items.length, 1);
    assert.equal(full.result.items[0].id, 'rulebook-effective-rules');
    assert.ok(full.result.items[0].tokens <= 2000);
    assert.ok(full.result.items[0].markdown.includes('Rulebook'));

    // Tight token budget truncates cleanly without exceeding maxTokens
    const tightBudget = 45;
    const tight = invokeExecProvider('context-provider@1', 'collect', { repoRoot: repo, maxTokens: tightBudget }, env);
    assert.equal(tight.ok, true);
    assert.equal(tight.result.items.length, 1);
    assert.ok(tight.result.items[0].tokens <= tightBudget, `expected tokens <= ${tightBudget}, got ${tight.result.items[0].tokens}`);
    assert.ok(Math.ceil(Buffer.byteLength(tight.result.items[0].markdown, 'utf8') / 4) <= tightBudget);

    // Zero budget returns empty items
    const zero = invokeExecProvider('context-provider@1', 'collect', { repoRoot: repo, maxTokens: 0 }, env);
    assert.equal(zero.ok, true);
    assert.deepEqual(zero.result.items, []);

    // Invalid maxTokens fails with INVALID_PARAMS
    const bad = dispatchSpiRequest({
      spi: '0.2',
      id: 'bad-max',
      contract: 'context-provider@1',
      op: 'collect',
      params: { repoRoot: repo, maxTokens: -5 },
    }, { env });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'INVALID_PARAMS');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SPI registration isolation prevents RULEBOOK_HOME / HOME overrides without HARNESS_SPI_HOME from clobbering global ~/.config/harness-spi/', () => {
  const tmp = makeTmpDir('rb-spi-isolation-');
  const home = path.join(tmp, 'home');
  const rbHome = path.join(tmp, 'rb-home');
  const spiHome = path.join(tmp, 'spi-home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

  const sentinelFile = path.join(home, '.config', 'harness-spi', 'contracts', 'rulebook-engine@0.1', 'providers', 'rulebook.json');
  const sentinelPayload = `${JSON.stringify({ sentinel: 'do-not-clobber' }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(sentinelFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sentinelFile, sentinelPayload, { mode: 0o600 });

  const baseEnv = { ...process.env };
  delete baseEnv.HARNESS_SPI_HOME;
  delete baseEnv.RULEBOOK_HOME;
  delete baseEnv.XDG_CONFIG_HOME;
  delete baseEnv.RULEBOOK_FORCE_SPI_REGISTER;

  try {
    // 1. Custom RULEBOOK_HOME without HARNESS_SPI_HOME skips SPI registration
    const isolatedEnv = {
      ...baseEnv,
      HOME: home,
      USERPROFILE: home,
      RULEBOOK_HOME: rbHome,
    };
    assert.equal(checkSpiRegistrationIsolation(isolatedEnv).isolated, true);
    assert.equal(registerRulebookEngineProvider({ env: isolatedEnv }).skipped, true);
    assert.equal(registerContextProvider({ env: isolatedEnv }).skipped, true);
    assert.equal(registerPolicyGuardProvider({ env: isolatedEnv }).skipped, true);
    assert.equal(registerDiscoverySubscription({ env: isolatedEnv }).skipped, true);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), sentinelPayload);

    // 2. Custom HOME with XDG_CONFIG_HOME pointing to real user ~/.config also skips
    const realSpiXdg = path.join(os.homedir(), '.config');
    const xdgLeakEnv = {
      ...baseEnv,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: realSpiXdg,
    };
    assert.equal(checkSpiRegistrationIsolation(xdgLeakEnv).isolated, true);
    assert.equal(registerRulebookEngineProvider({ env: xdgLeakEnv }).skipped, true);

    // 3. Explicit HARNESS_SPI_HOME registers all 3 providers + subscription cleanly in isolated SPI home
    const fullSpiEnv = {
      ...isolatedEnv,
      HARNESS_SPI_HOME: spiHome,
    };
    assert.equal(checkSpiRegistrationIsolation(fullSpiEnv).isolated, false);
    const boot = bootstrapRulebook({ scope: 'global', auto: false, env: fullSpiEnv });
    assert.equal(boot.ok, true);
    assert.ok(fs.existsSync(path.join(spiHome, 'contracts', 'rulebook-engine@0.1', 'providers', 'rulebook.json')));
    assert.ok(fs.existsSync(path.join(spiHome, 'contracts', 'context-provider@1', 'providers', 'rulebook.json')));
    assert.ok(fs.existsSync(path.join(spiHome, 'contracts', 'policy-guard@1', 'providers', 'rulebook-execpolicy.json')));
    assert.ok(fs.existsSync(path.join(spiHome, 'contracts', 'harness-discovery@1', 'subscriptions', 'rulebook.json')));
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), sentinelPayload);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('merged contexts prioritize project IDs and preserve UTF-8 budgets for every truncation point', (t) => {
  const root = makeTmpDir('rb-merged-context-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const env = {
    HOME: root,
    RULEBOOK_HOME: path.join(root, 'global'),
    HARNESS_SPI_HOME: path.join(root, 'spi'),
    CODEX_HOME: path.join(root, 'codex'),
  };
  assert.equal(initGlobal({ env, harnesses: ['codex'] }).ok, true);
  assert.equal(initRepo(repo, { harnesses: ['codex'] }).ok, true);
  const rule = { name: 'core', id: 'same-id', mode: 'always', body: 'Fixture', priority: 20 };
  assert.equal(upsertGlobalRule({ ...rule, env, description: 'Global' }).ok, true);
  assert.equal(upsertRule(repo, { ...rule, description: 'Project ✨' }).ok, true);
  assert.equal(upsertRule(repo, { name: 'guide', mode: 'manual', description: 'Guide 🎨', body: 'Example' }).ok, true);
  assert.equal(upsertRule(repo, { name: 'optional', mode: 'on-demand', description: 'Optional', body: 'Example' }).ok, true);
  const context = { workspace: repo };
  const effective = dispatchSpiRequest({ op: 'effective-rules', context }, { env });
  assert.equal(effective.ok, true);
  assert.deepEqual(effective.result.rules.filter((r) => r.id === rule.id).map((r) => r.title), ['Project ✨']);
  const global = dispatchSpiRequest({ op: 'effective-rules', context, params: { repoRoot: null } }, { env });
  assert.equal(global.result.rules[0].title, 'Global');
  let sawFooter = false;
  for (let maxTokens = 1; maxTokens <= 100; maxTokens++) {
    const result = dispatchSpiRequest({ contract: 'context-provider@1', op: 'collect', context, params: { maxTokens } }, { env });
    assert.equal(result.ok, true);
    const [item] = result.result.items;
    assert.ok(item.tokens <= maxTokens);
    assert.equal(item.tokens, Math.ceil(Buffer.byteLength(item.markdown) / 4));
    assert.doesNotMatch(item.markdown, /\uFFFD/);
    if (item.markdown.includes('omitted')) sawFooter = true;
  }
  assert.ok(sawFooter);
});
