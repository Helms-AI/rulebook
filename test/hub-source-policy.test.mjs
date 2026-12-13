// The stream-only hub source policy and the guard that reports repositories configured differently.
// These tests run with the default policy: they must not switch the older sources back on.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initRepo } from '../lib/compiler.mjs';
import { initHub, pullHubRules, resolveHub, subscribeToHub } from '../lib/hub.mjs';
import {
  HUB_SOURCE_DISABLED_CODE,
  auditFleetHubSources,
  auditHubSourceConfig,
  fixHubSourceConfig,
  resolveHubSourcePolicy,
  streamingEnv,
  streamingTransportHint,
} from '../lib/hub-source-policy.mjs';
import { collectTerminalNotices } from '../lib/hub-notices.mjs';
import { HUB_NAME, HUB_REPO, TESTING_RULE, hubFiles, makeSandbox, makeSubscriberCheckout, startMockGitHub } from './helpers/mock-github.mjs';

const CLI = fileURLToPath(new URL('../scripts/rulebook.mjs', import.meta.url));

async function makeWorld(t) {
  const github = await startMockGitHub();
  t.after(() => github.stop());
  const sandbox = makeSandbox(github);
  t.after(() => fs.rmSync(sandbox.base, { recursive: true, force: true }));
  await github.seed({ [HUB_REPO]: { files: hubFiles() } });
  return { github, sandbox, env: sandbox.env };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const codes = (findings) => findings.map((finding) => `${finding.code}:${finding.hub}:${finding.severity}`);

test('streaming is the default and the only enabled hub source', () => {
  assert.deepEqual(resolveHubSourcePolicy({}), { mode: 'stream-only', streamOnly: true, decidedBy: 'default' });
  assert.deepEqual(resolveHubSourcePolicy({ RULEBOOK_HUB_SOURCES: 'stream' }), { mode: 'stream-only', streamOnly: true, decidedBy: 'env' });
  assert.deepEqual(resolveHubSourcePolicy({ RULEBOOK_HUB_SOURCES: 'everything' }).streamOnly, true, 'an unknown value does not switch anything on');
  assert.deepEqual(resolveHubSourcePolicy({ RULEBOOK_HUB_SOURCES: 'ALL' }), { mode: 'all', streamOnly: false, decidedBy: 'env' });

  // A transport override cannot push a streamable remote back onto the clone path.
  assert.equal('RULEBOOK_HUB_TRANSPORT' in streamingEnv({ RULEBOOK_HUB_TRANSPORT: 'git' }), false);
  assert.equal(streamingEnv({ RULEBOOK_HUB_TRANSPORT: 'git', RULEBOOK_HUB_SOURCES: 'all' }).RULEBOOK_HUB_TRANSPORT, 'git');
  assert.equal(streamingTransportHint('git', {}), null);
  assert.equal(streamingTransportHint('local', {}), null);
  assert.equal(streamingTransportHint('git', { RULEBOOK_HUB_SOURCES: 'all' }), 'git');
});

test('a local hub directory is refused with a reason, and still works when the older sources are switched on', async (t) => {
  const { sandbox, env } = await makeWorld(t);
  const hubDir = path.join(sandbox.base, 'local-hub');
  assert.equal(initHub(hubDir, { name: 'local-hub', register: false, env }).ok, true);
  const repo = path.join(sandbox.base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(initRepo(repo, { harnesses: ['claude'] }).ok, true);

  const refused = resolveHub({ hubPath: hubDir, env });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, HUB_SOURCE_DISABLED_CODE);
  assert.match(refused.error, /streaming only/);
  assert.match(refused.error, /RULEBOOK_HUB_SOURCES=all/);
  assert.equal(subscribeToHub({ repoRoot: repo, scope: 'project', hubPath: hubDir, pull: false, env }).code, HUB_SOURCE_DISABLED_CODE);

  // The older source is disabled, not removed.
  const legacy = resolveHub({ hubPath: hubDir, env: { ...env, RULEBOOK_HUB_SOURCES: 'all' } });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.transport, 'local');
});

test('the guard reports each non-standard setting, and --fix removes the ones it safely can', async (t) => {
  const { sandbox, env } = await makeWorld(t);
  const repo = path.join(sandbox.base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(initRepo(repo, { harnesses: ['claude'] }).ok, true);
  assert.deepEqual(auditHubSourceConfig({ repoRoot: repo, env }).findings, []);

  const configFile = path.join(repo, '.rules', 'config.json');
  const localFile = path.join(repo, '.rules', 'local.json');
  writeJson(configFile, {
    ...readJson(configFile),
    hubs: [
      { name: HUB_NAME, remote: `github:${HUB_REPO}`, transport: 'git', packs: ['base'] },
      { name: 'old-hub', path: '../old-hub' },
    ],
  });
  writeJson(localFile, { hubLocalPaths: { [HUB_NAME]: path.join(sandbox.base, 'somewhere'), 'gone-hub': '/nowhere' } });

  const audit = auditHubSourceConfig({ repoRoot: repo, env });
  assert.equal(audit.ok, false);
  assert.deepEqual(codes(audit.findings), [
    `local_binding:${HUB_NAME}:error`,
    'unused_local_binding:gone-hub:warning',
    `non_stream_transport:${HUB_NAME}:error`,
    'subscription_path:old-hub:error',
    'missing_remote:old-hub:error',
  ]);
  for (const finding of audit.findings) {
    assert.ok(finding.message.length > 0 && finding.fix.length > 0, 'every finding says what differs and how to fix it');
  }

  // A dry run reports the same result and writes nothing.
  const before = [fs.readFileSync(configFile, 'utf8'), fs.readFileSync(localFile, 'utf8')];
  const dry = fixHubSourceConfig({ repoRoot: repo, dryRun: true, env });
  assert.deepEqual(dry.fixed, ['local_binding', 'unused_local_binding', 'non_stream_transport']);
  assert.deepEqual(dry.remaining.map((finding) => finding.code), ['subscription_path', 'missing_remote']);
  assert.deepEqual([fs.readFileSync(configFile, 'utf8'), fs.readFileSync(localFile, 'utf8')], before);

  const fix = fixHubSourceConfig({ repoRoot: repo, env });
  assert.equal(fix.ok, false, 'a hub with no remote needs a person');
  assert.deepEqual(fix.filesChanged, ['.rules/local.json', '.rules/config.json']);
  assert.deepEqual(codes(fix.remaining), ['subscription_path:old-hub:error', 'missing_remote:old-hub:error']);
  assert.deepEqual(readJson(localFile).hubLocalPaths, {});
  const hubs = readJson(configFile).hubs;
  assert.equal('transport' in hubs.find((hub) => hub.name === HUB_NAME), false);
  assert.equal(hubs.find((hub) => hub.name === 'old-hub').path, '../old-hub', 'a path with no remote to replace it is left for a person');

  // With the older sources switched on, the same settings are in use, so they are warnings.
  const legacy = auditHubSourceConfig({ repoRoot: repo, env: { ...env, RULEBOOK_HUB_SOURCES: 'all' } });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.findings.every((finding) => finding.severity === 'warning'), true);
});

test('a repository bound to a local hub copy still gets the streamed hub, and is told once', async (t) => {
  const { sandbox, env } = await makeWorld(t);
  const { root } = makeSubscriberCheckout(sandbox, 'acme/app-one');

  // A stale local copy of the hub with different rule text, bound the way older setups did it.
  const staleHub = path.join(sandbox.base, 'stale-hub');
  for (const [rel, content] of Object.entries(hubFiles())) {
    fs.mkdirSync(path.dirname(path.join(staleHub, rel)), { recursive: true });
    fs.writeFileSync(path.join(staleHub, rel), content.replace('every bug fix', 'STALE LOCAL COPY'), 'utf8');
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: staleHub, env, stdio: 'ignore' });
  writeJson(path.join(root, '.rules', 'local.json'), { hubLocalPaths: { [HUB_NAME]: staleHub } });

  const pulled = pullHubRules({ repoRoot: root, scope: 'project', fetch: true, env });
  assert.equal(pulled.ok, true, JSON.stringify(pulled.errors ?? pulled.error ?? null));
  assert.equal(fs.readFileSync(path.join(root, '.rules', 'hub', HUB_NAME, 'global', 'testing.md'), 'utf8'), TESTING_RULE);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /STALE LOCAL COPY/);
  assert.ok((pulled.warnings ?? []).some((warning) => /ignored local-binding/.test(warning)), JSON.stringify(pulled.warnings));

  // The fleet view names the repository; a terminal there shows one line, once.
  const fleet = auditFleetHubSources({ env });
  assert.equal(fleet.ok, false);
  assert.equal(fleet.nonStandardCount, 1);
  assert.equal(fleet.repos[0].repoRoot, root);
  const first = collectTerminalNotices({ repoRoot: root, terminalId: 't1', env });
  assert.equal(first.lines.length, 1);
  assert.match(first.lines[0], /^rulebook: hub config here differs from the standard · 1 finding, 1 ignored by the engine/);
  assert.deepEqual(collectTerminalNotices({ repoRoot: root, terminalId: 't1', env }).lines, []);

  // The command line reports it with a failing exit code, and fixes it on request.
  const run = (...args) => spawnSync(process.execPath, [CLI, 'hub', ...args, '--repo', root], { env, encoding: 'utf8' });
  const doctor = run('doctor');
  assert.equal(doctor.status, 1);
  assert.equal(JSON.parse(doctor.stdout).findings[0].code, 'local_binding');
  const fixed = run('doctor', '--fix');
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.deepEqual(JSON.parse(fixed.stdout).fixed, ['local_binding']);
  assert.equal(run('doctor').status, 0);
  assert.equal(auditFleetHubSources({ env }).ok, true);
});
