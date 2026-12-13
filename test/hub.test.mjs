import './helpers/legacy-hub-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initRepo, upsertRule } from '../lib/compiler.mjs';
import { initGlobal } from '../lib/global.mjs';
import { auditRepo } from '../lib/auditor.mjs';
import {
  getRulebookStatus,
  initHub,
  listHubCatalog,
  pullHubRules,
  registerHub,
  resolveHub,
  searchHubRules,
  storeHubRule,
  subscribeToHub,
} from '../lib/hub.mjs';

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-hub-'));
  const env = {
    ...process.env,
    RULEBOOK_HOME: path.join(base, 'rulebook-home'),
    CLAUDE_CONFIG_DIR: path.join(base, 'claude'),
    CODEX_HOME: path.join(base, 'codex'),
    GEMINI_CONFIG_DIR: path.join(base, 'gemini-config'),
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  return { base, env };
}

test('hub init auto-commits, store/promote works, project & global subscribe/pull, local overrides, and conflict guard', () => {
  const { base, env } = makeSandbox();
  try {
    const hubDir = path.join(base, 'my-rulebook-hub');
    const projectDir = path.join(base, 'demo-project');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    // 1. Initialize hub in user-selected directory (auto-commits locally by default)
    const hubInit = initHub(hubDir, { name: 'personal', env });
    assert.equal(hubInit.ok, true);
    assert.equal(hubInit.didGitInit, true);
    assert.equal(hubInit.commit.committed, true, JSON.stringify(hubInit.commit));
    assert.equal(hubInit.registered, true);
    assert.equal(hubInit.isDefaultHub, true);

    // 2. Store a new rule into the hub inside a pack (auto-commits locally)
    const stored = storeHubRule(hubDir, {
      name: 'stacks/node-esm.md',
      mode: 'glob',
      description: 'Node ESM zero-dep conventions',
      paths: ['**/*.mjs'],
      body: '# Node ESM\n\nPrefer node: built-ins.',
      pack: 'node-esm',
      env,
    });
    assert.equal(stored.ok, true);
    assert.equal(stored.commit.committed, true, JSON.stringify(stored.commit));
    assert.equal(stored.pack, 'node-esm');

    // Make packs/node-esm.json extend base
    const packFile = path.join(hubDir, 'packs', 'node-esm.json');
    const packJson = JSON.parse(fs.readFileSync(packFile, 'utf8'));
    packJson.extends = ['base'];
    fs.writeFileSync(packFile, `${JSON.stringify(packJson, null, 2)}\n`);

    const catalog = listHubCatalog(hubDir);
    assert.equal(catalog.ok, true);
    const nodePack = catalog.packs.find((p) => p.name === 'node-esm');
    assert.deepEqual(nodePack.resolvedRules, ['global/core.md', 'stacks/node-esm.md']);

    const search = searchHubRules(hubDir, 'built-ins');
    assert.equal(search.results.length, 1);
    assert.equal(search.results[0].relPath, 'stacks/node-esm.md');

    // 3. Initialize project standalone, then subscribe to hub pack `node-esm`
    assert.equal(initRepo(projectDir).ok, true);
    const sub = subscribeToHub({
      repoRoot: projectDir,
      scope: 'project',
      hubName: 'personal',
      packs: ['node-esm'],
      env,
    });
    assert.equal(sub.ok, true);
    assert.equal(sub.pull.inSync, false);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'personal', 'global', 'core.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'personal', 'stacks', 'node-esm.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub-lock.json')), true);

    // Committed .rules/config.json must stay portable (no absolute hub path!)
    const projCfg = JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'config.json'), 'utf8'));
    assert.equal(projCfg.version, 3);
    assert.equal(projCfg.hubs.length, 1);
    assert.equal(projCfg.hubs[0].name, 'personal');
    assert.equal(projCfg.hubs[0].path, undefined);

    // Pulled hub rules compiled into Claude & Antigravity projections cleanly
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'rules', 'hub', 'personal', 'stacks', 'node-esm.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.agents', 'rules', 'hub--personal--stacks--node-esm.md')), true);
    assert.match(fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8'), /# Shared Baseline Rules/);

    // 4. Local override cleanly replaces pulled hub rule without collision
    const overrideRes = upsertRule(projectDir, {
      name: 'node-esm-local',
      mode: 'glob',
      description: 'Project-specific Node ESM rules',
      paths: ['**/*.mjs'],
      overrides: 'hub/personal/stacks/node-esm.md',
      body: '# Local Override ESM\n\nCustom project rule.',
    });
    assert.equal(overrideRes.ok, true);
    assert.equal(overrideRes.sync.overrides.length, 1);
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'rules', 'hub', 'personal', 'stacks', 'node-esm.md')), false);
    assert.equal(fs.existsSync(path.join(projectDir, '.claude', 'rules', 'node-esm-local.md')), true);

    // 5. Promote a project rule into the hub with linkLocal: true
    assert.equal(
      upsertRule(projectDir, {
        name: 'sql-safety',
        mode: 'on-demand',
        description: 'SQL query parameterization rules',
        body: '# SQL Safety\n\nAlways parameterize queries.',
      }).ok,
      true,
    );
    const promoted = storeHubRule(hubDir, {
      fromRepoRoot: projectDir,
      fromRepoRule: 'sql-safety.md',
      name: 'workflows/sql-safety.md',
      pack: 'node-esm',
      linkLocal: true,
      env,
    });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.commit.committed, true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'sql-safety.md')), false);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'personal', 'workflows', 'sql-safety.md')), true);

    // 6. Local edit conflict guard: editing a pulled hub file directly blocks overwrite without force
    const pulledFile = path.join(projectDir, '.rules', 'hub', 'personal', 'global', 'core.md');
    fs.appendFileSync(pulledFile, '\nAccidental local tweak.\n');
    const conflictPull = pullHubRules({ repoRoot: projectDir, scope: 'project', check: false, env });
    assert.equal(conflictPull.ok, false);
    assert.ok(conflictPull.conflicts.some((c) => c.includes('edited locally')));

    // Auditor flags local modification too
    const modAudit = auditRepo(projectDir, { env });
    assert.ok(modAudit.findings.some((f) => f.code === 'hub_local_modification'));

    // Force-pull restores clean state
    assert.equal(pullHubRules({ repoRoot: projectDir, scope: 'project', force: true, env }).ok, true);
    const cleanAudit = auditRepo(projectDir, { env });
    assert.equal(cleanAudit.ok, true, JSON.stringify(cleanAudit.findings, null, 2));

    // 7. Global scope can also subscribe to the same hub
    assert.equal(initGlobal({ env }).ok, true);
    const gSub = subscribeToHub({
      scope: 'global',
      hubName: 'personal',
      packs: ['base'],
      env,
    });
    assert.equal(gSub.ok, true);
    assert.match(fs.readFileSync(path.join(env.CODEX_HOME, 'AGENTS.md'), 'utf8'), /# Shared Baseline Rules/);

    // 8. Unified status snapshot accurately reflects project, global, and hub state
    const status = getRulebookStatus(projectDir, env);
    assert.equal(status.project.initialized, true);
    assert.equal(status.project.inSync, true);
    assert.equal(status.project.hubInSync, true);
    assert.equal(status.global.installed, true);
    assert.equal(status.global.inSync, true);
    assert.equal(status.hubs.hubs.length, 1);

    // 9. Auditor flags absolute hub path leaked into committed .rules/config.json
    const leakyCfg = JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'config.json'), 'utf8'));
    leakyCfg.hubs[0].path = hubDir;
    fs.writeFileSync(path.join(projectDir, '.rules', 'config.json'), `${JSON.stringify(leakyCfg, null, 2)}\n`);
    const leakAudit = auditRepo(projectDir, { env });
    assert.equal(leakAudit.ok, false);
    assert.ok(leakAudit.findings.some((f) => f.code === 'hub_absolute_path_in_config'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('hub remote git URL resolves via ~/.config/rulebook/cache/ and detects circular pack extends', () => {
  const { base, env } = makeSandbox();
  try {
    // Create a local hub and push it to a bare git repo acting as remote
    const srcHub = path.join(base, 'src-hub');
    const bareRemote = path.join(base, 'remote-hub.git');
    execFileSync('git', ['init', '--bare', bareRemote], { env, stdio: 'ignore' });
    assert.equal(initHub(srcHub, { name: 'team', register: false, env }).ok, true);
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: srcHub, env, stdio: 'ignore' });
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: srcHub, env, encoding: 'utf8' }).trim();
    execFileSync('git', ['push', '-u', 'origin', branch], { cwd: srcHub, env, stdio: 'ignore' });

    // Register remote-only hub and resolve it into cache
    registerHub({ name: 'team-remote', remote: `file://${bareRemote}`, defaultBranch: branch, env });
    const resolved = resolveHub({ hubName: 'team-remote', fetch: false, env });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.sourceType, 'cache');
    assert.equal(fs.existsSync(path.join(resolved.dir, 'rulebook-hub.json')), true);

    // Circular pack inheritance detection
    fs.writeFileSync(
      path.join(srcHub, 'packs', 'a.json'),
      JSON.stringify({ name: 'a', extends: ['b'], rules: [] }),
    );
    fs.writeFileSync(
      path.join(srcHub, 'packs', 'b.json'),
      JSON.stringify({ name: 'b', extends: ['a'], rules: [] }),
    );
    const badCat = listHubCatalog(srcHub);
    assert.equal(badCat.ok, false);
    assert.ok(badCat.packErrors.some((e) => e.includes('Circular pack inheritance')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
