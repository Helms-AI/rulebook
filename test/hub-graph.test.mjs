import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applySync, initRepo, upsertRule } from '../lib/compiler.mjs';
import { initGlobal } from '../lib/global.mjs';
import { auditGlobalRepo, auditRepo } from '../lib/auditor.mjs';
import { migrateConfig } from '../lib/config.mjs';
import {
  configureHubInheritance,
  explainRules,
  initHub,
  listHubCatalog,
  pullHubRules,
  reorderHubSubscriptions,
  storeHubRule,
  subscribeToHub,
  unsubscribeFromHub,
} from '../lib/hub.mjs';

const LIB_DIR = fileURLToPath(new URL('../lib', import.meta.url));

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-v3-graph-'));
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

test('1-to-many subscriptions (project & global): upsert, sibling precedence, generic filename coexistence, reorder, and unsubscribe', () => {
  const { base, env } = makeSandbox();
  try {
    const hubA = path.join(base, 'hub-a');
    const hubB = path.join(base, 'hub-b');
    const projectDir = path.join(base, 'repo');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    // Both hubs have default global/core.md (no explicit id:) -> MUST coexist cleanly without clobbering
    assert.equal(initHub(hubA, { name: 'hub-a', env }).ok, true);
    assert.equal(initHub(hubB, { name: 'hub-b', env }).ok, true);

    // Customize global/core.md bodies distinctly so we can assert both appear in AGENTS.md
    assert.equal(
      storeHubRule(hubA, {
        name: 'global/core.md',
        mode: 'always',
        description: 'Hub A core',
        body: '# Hub A Core\n\nRule from Hub A.',
        pack: 'base',
        env,
      }).ok,
      true,
    );
    assert.equal(
      storeHubRule(hubB, {
        name: 'global/core.md',
        mode: 'always',
        description: 'Hub B core',
        body: '# Hub B Core\n\nRule from Hub B.',
        pack: 'base',
        env,
      }).ok,
      true,
    );

    // Both hubs share an explicit id `ci-policy` -> later subscribed hub wins
    assert.equal(
      storeHubRule(hubA, {
        name: 'workflows/ci.md',
        id: 'ci-policy',
        mode: 'always',
        description: 'CI policy A',
        body: '# CI Policy\n\nFrom Hub A.',
        pack: 'base',
        env,
      }).ok,
      true,
    );
    assert.equal(
      storeHubRule(hubB, {
        name: 'workflows/ci.md',
        id: 'ci-policy',
        mode: 'always',
        description: 'CI policy B',
        body: '# CI Policy\n\nFrom Hub B.',
        pack: 'base',
        env,
      }).ok,
      true,
    );

    assert.equal(initRepo(projectDir).ok, true);
    assert.equal(subscribeToHub({ repoRoot: projectDir, hubName: 'hub-a', packs: ['base'], env }).ok, true);
    // Second subscribe upserts hub-b without removing hub-a
    const subB = subscribeToHub({ repoRoot: projectDir, hubName: 'hub-b', packs: ['base'], env });
    assert.equal(subB.ok, true);
    assert.equal(subB.hubs.length, 2);
    assert.deepEqual(subB.pull.resolvedOrder, ['hub-a', 'hub-b']);

    // Both generic global/core.md files coexist; explicit id ci-policy comes from hub-b
    let agentsMd = fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /Rule from Hub A\./);
    assert.match(agentsMd, /Rule from Hub B\./);
    assert.match(agentsMd, /From Hub B\./);
    assert.doesNotMatch(agentsMd, /From Hub A\./);

    // Reorder [hub-b, hub-a] -> now hub-a wins for ci-policy
    const reordered = reorderHubSubscriptions({ repoRoot: projectDir, order: ['hub-b', 'hub-a'], env });
    assert.equal(reordered.ok, true);
    assert.deepEqual(reordered.pull.resolvedOrder, ['hub-b', 'hub-a']);
    agentsMd = fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /From Hub A\./);
    assert.doesNotMatch(agentsMd, /From Hub B\./);

    // Unsubscribe hub-b prunes .rules/hub/hub-b/ cleanly
    const unsub = unsubscribeFromHub({ repoRoot: projectDir, hubName: 'hub-b', env });
    assert.equal(unsub.ok, true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'hub-b')), false);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'hub-a', 'global', 'core.md')), true);

    // Global scope also supports 1-to-many subscriptions
    assert.equal(initGlobal({ env }).ok, true);
    assert.equal(subscribeToHub({ scope: 'global', hubName: 'hub-a', packs: ['base'], env }).ok, true);
    const gSubB = subscribeToHub({ scope: 'global', hubName: 'hub-b', packs: ['base'], env });
    assert.equal(gSubB.ok, true);
    assert.deepEqual(gSubB.pull.resolvedOrder, ['hub-a', 'hub-b']);
    const globalCodex = fs.readFileSync(path.join(env.CODEX_HOME, 'AGENTS.md'), 'utf8');
    assert.match(globalCodex, /Rule from Hub A\./);
    assert.match(globalCodex, /Rule from Hub B\./);
    assert.match(globalCodex, /From Hub B\./);
    const gAudit = auditGlobalRepo(env);
    assert.equal(gAudit.ok, true, JSON.stringify(gAudit.findings, null, 2));
    assert.ok(gAudit.budgetByOrigin['hub-a']);
    assert.ok(gAudit.budgetByOrigin['hub-b']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('multi-level hub inheritance (org-base -> plugins-hub -> plugin-sites-hub), cross-hub packs, child overrides, requiredPacks, and explainRules', () => {
  const { base, env } = makeSandbox();
  try {
    const baseHub = path.join(base, 'org-base');
    const pluginsHub = path.join(base, 'plugins-hub');
    const sitesHub = path.join(base, 'plugin-sites-hub');
    const projectDir = path.join(base, 'demo-site');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    // Level 0: org-base with requiredPacks: ["security"]
    assert.equal(initHub(baseHub, { name: 'org-base', requiredPacks: ['security'], env }).ok, true);
    assert.equal(
      storeHubRule(baseHub, {
        name: 'global/security.md',
        mode: 'always',
        description: 'Mandatory security invariant',
        locked: true,
        body: '# Security Invariant\n\nNever commit secrets.',
        pack: 'security',
        env,
      }).ok,
      true,
    );
    assert.equal(
      storeHubRule(baseHub, {
        name: 'global/testing.md',
        mode: 'always',
        description: 'Base testing standard',
        body: '# Testing\n\nRun unit tests.',
        pack: 'base',
        env,
      }).ok,
      true,
    );
    assert.equal(
      storeHubRule(baseHub, {
        name: 'stacks/ts.md',
        mode: 'glob',
        description: 'Base TypeScript conventions',
        paths: ['**/*.ts'],
        body: '# Base TS\n\nUse strict mode.',
        pack: 'typescript',
        env,
      }).ok,
      true,
    );

    // Level 1: plugins-hub extends org-base and overrides org-base/global/testing.md
    assert.equal(initHub(pluginsHub, { name: 'plugins-hub', extendsHubs: ['org-base'], env }).ok, true);
    assert.equal(
      storeHubRule(pluginsHub, {
        name: 'global/plugin-testing.md',
        mode: 'always',
        description: 'Plugin testing standard',
        overrides: 'org-base/global/testing.md',
        body: '# Plugin Testing\n\nRun unit tests and claude plugin validate --strict.',
        pack: 'plugin',
        packExtends: ['org-base:typescript'], // Cross-hub pack extends!
        env,
      }).ok,
      true,
    );

    // Level 2: plugin-sites-hub extends plugins-hub (explicitly selecting pack `plugin`)
    assert.equal(initHub(sitesHub, { name: 'plugin-sites-hub', env }).ok, true);
    const extRes = configureHubInheritance(sitesHub, {
      action: 'add',
      parentName: 'plugins-hub',
      packs: ['plugin'],
      env,
    });
    assert.equal(extRes.ok, true);
    assert.equal(
      storeHubRule(sitesHub, {
        name: 'stacks/workers.md',
        mode: 'glob',
        description: 'Cloudflare Workers rules',
        paths: ['src/**/*.ts'],
        body: '# Workers\n\nUse Web Standard APIs.',
        pack: 'site',
        env,
      }).ok,
      true,
    );

    // Verify catalog exposes extends + resolved cross-hub packs
    const cat = listHubCatalog(pluginsHub, { includeInherited: true, env });
    assert.equal(cat.ok, true);
    assert.deepEqual(cat.resolvedOrder, ['org-base', 'plugins-hub']);
    const pluginPack = cat.packs.find((p) => p.name === 'plugin');
    assert.ok(pluginPack.resolvedRules.includes('org-base:stacks/ts.md'));

    // Project subscribes ONLY to leaf hub `plugin-sites-hub` (pack `site`)
    assert.equal(initRepo(projectDir).ok, true);
    const sub = subscribeToHub({ repoRoot: projectDir, hubName: 'plugin-sites-hub', packs: ['site'], env });
    assert.equal(sub.ok, true, JSON.stringify(sub, null, 2));
    assert.deepEqual(sub.pull.resolvedOrder, ['org-base', 'plugins-hub', 'plugin-sites-hub']);

    // Materialized strictly by originating hub
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'org-base', 'global', 'security.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'org-base', 'stacks', 'ts.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'plugins-hub', 'global', 'plugin-testing.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'plugin-sites-hub', 'stacks', 'workers.md')), true);

    // Child hub override replaced org-base/global/testing.md cleanly; requiredPack security.md was auto-included
    const agentsMd = fs.readFileSync(path.join(projectDir, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /Never commit secrets\./);
    assert.match(agentsMd, /claude plugin validate --strict/);
    assert.doesNotMatch(agentsMd, /Run unit tests\.\n/);

    // Verify explainRules provenance & per-hub budget breakdown
    const exp = explainRules({ repoRoot: projectDir, scope: 'project', env });
    assert.equal(exp.ok, true);
    assert.deepEqual(exp.resolvedHubOrder, ['org-base', 'plugins-hub', 'plugin-sites-hub']);
    assert.equal(exp.overrides.length, 1);
    assert.equal(exp.overrides[0].overriddenHub, 'org-base');
    assert.equal(exp.overrides[0].byHub, 'plugins-hub');
    assert.ok(exp.budgetByOrigin['org-base']);
    assert.ok(exp.budgetByOrigin['plugins-hub']);
    assert.ok(exp.budgetByOrigin['plugin-sites-hub']);
    assert.ok(exp.budgetByOrigin.local);
    const secRule = exp.effectiveRules.find((r) => r.relPath === 'hub/org-base/global/security.md');
    assert.equal(secRule.locked, true);
    assert.equal(secRule.originHub, 'org-base');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('diamond inheritance deduplication, ref conflict detection, and explicit repo ref pin resolution', () => {
  const { base, env } = makeSandbox();
  try {
    const baseHub = path.join(base, 'org-base');
    const bareBase = path.join(base, 'org-base.git');
    const hubLeft = path.join(base, 'hub-left');
    const hubRight = path.join(base, 'hub-right');
    const projectDir = path.join(base, 'diamond-repo');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    execFileSync('git', ['init', '--bare', bareBase], { env, stdio: 'ignore' });
    assert.equal(initHub(baseHub, { name: 'org-base', register: false, env }).ok, true);
    assert.equal(
      storeHubRule(baseHub, {
        name: 'stacks/pack-a.md',
        mode: 'on-demand',
        description: 'Pack A rule',
        body: '# Pack A',
        pack: 'pack-a',
        env,
      }).ok,
      true,
    );
    assert.equal(
      storeHubRule(baseHub, {
        name: 'stacks/pack-b.md',
        mode: 'on-demand',
        description: 'Pack B rule',
        body: '# Pack B',
        pack: 'pack-b',
        env,
      }).ok,
      true,
    );
    execFileSync('git', ['remote', 'add', 'origin', bareBase], { cwd: baseHub, env, stdio: 'ignore' });
    const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: baseHub, env, encoding: 'utf8' }).trim();
    execFileSync('git', ['tag', 'v1'], { cwd: baseHub, env, stdio: 'ignore' });
    execFileSync('git', ['push', '-u', 'origin', branch, '--tags'], { cwd: baseHub, env, stdio: 'ignore' });

    // Create v2 tag on org-base
    assert.equal(
      storeHubRule(baseHub, {
        name: 'global/v2-note.md',
        mode: 'always',
        description: 'v2 rule',
        body: '# V2 Note\n\nAdded in v2.',
        pack: 'base',
        env,
      }).ok,
      true,
    );
    execFileSync('git', ['tag', 'v2'], { cwd: baseHub, env, stdio: 'ignore' });
    execFileSync('git', ['push', 'origin', branch, '--tags'], { cwd: baseHub, env, stdio: 'ignore' });

    // Notice org-base is NOT registered globally — child hubs declare its git remote URL directly!
    assert.equal(initHub(hubLeft, { name: 'hub-left', env }).ok, true);
    assert.equal(
      configureHubInheritance(hubLeft, {
        action: 'add',
        parentName: 'org-base',
        remote: `file://${bareBase}`,
        ref: 'v1',
        packs: ['base', 'pack-a'],
        env,
      }).ok,
      true,
    );

    assert.equal(initHub(hubRight, { name: 'hub-right', env }).ok, true);
    assert.equal(
      configureHubInheritance(hubRight, {
        action: 'add',
        parentName: 'org-base',
        remote: `file://${bareBase}`,
        ref: 'v2',
        packs: ['base', 'pack-b'],
        env,
      }).ok,
      true,
    );

    assert.equal(initRepo(projectDir).ok, true);
    // Subscribe hub-left first (pulls org-base@v1 transitively from remote cache!)
    const subL = subscribeToHub({ repoRoot: projectDir, hubName: 'hub-left', packs: ['base'], env });
    assert.equal(subL.ok, true, JSON.stringify(subL, null, 2));
    assert.equal(subL.pull.hubs['org-base'].sourceType, 'cache');
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'org-base', 'stacks', 'pack-a.md')), true);

    // Subscribe hub-right (requests org-base@v2 -> triggers conflicting transitive ref error!)
    const subR = subscribeToHub({ repoRoot: projectDir, hubName: 'hub-right', packs: ['base'], env });
    assert.equal(subR.ok, false);
    assert.ok(subR.pull.errors.some((e) => e.includes('conflicting transitive ref pins')));

    // Audit surfaces hub_ref_conflict as an error
    const conflictAudit = auditRepo(projectDir, { env });
    assert.equal(conflictAudit.ok, false);
    assert.ok(conflictAudit.findings.some((f) => f.code === 'hub_ref_conflict'));

    // Explicitly pinning org-base@v2 in the repo resolves the ref conflict AND unions pack-a + pack-b!
    const pinRes = subscribeToHub({
      repoRoot: projectDir,
      hubName: 'org-base',
      hubRemote: `file://${bareBase}`,
      ref: 'v2',
      packs: ['base'],
      fetch: true,
      env,
    });
    assert.equal(pinRes.ok, true, JSON.stringify(pinRes, null, 2));
    assert.deepEqual(pinRes.pull.resolvedOrder, ['org-base', 'hub-left', 'hub-right']);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'org-base', 'stacks', 'pack-a.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'org-base', 'stacks', 'pack-b.md')), true);
    assert.equal(fs.existsSync(path.join(projectDir, '.rules', 'hub', 'org-base', 'global', 'v2-note.md')), true);
    // Diamond provenance records both viaHubs
    const lock = JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'hub-lock.json'), 'utf8'));
    assert.equal(lock.version, 2);
    assert.deepEqual(lock.hubs['org-base'].via, ['hub-left', 'hub-right']);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('hub inheritance cycle detection and cross-hub pack cycle detection', () => {
  const { base, env } = makeSandbox();
  try {
    const hubA = path.join(base, 'cycle-a');
    const hubB = path.join(base, 'cycle-b');
    const projectDir = path.join(base, 'cycle-repo');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    assert.equal(initHub(hubA, { name: 'cycle-a', env }).ok, true);
    assert.equal(initHub(hubB, { name: 'cycle-b', env }).ok, true);
    assert.equal(configureHubInheritance(hubA, { action: 'add', parentName: 'cycle-b', env }).ok, true);
    assert.equal(configureHubInheritance(hubB, { action: 'add', parentName: 'cycle-a', env }).ok, true);

    assert.equal(initRepo(projectDir).ok, true);
    const sub = subscribeToHub({ repoRoot: projectDir, hubName: 'cycle-a', packs: ['base'], env });
    assert.equal(sub.ok, false);
    assert.ok(sub.pull.errors.some((e) => e.includes('Circular hub inheritance')));

    const audit = auditRepo(projectDir, { env });
    assert.equal(audit.ok, false);
    assert.ok(audit.findings.some((f) => f.code === 'hub_inheritance_cycle'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('strict policy locks (locked: true) block exclude, child/local overrides, local tampering, and hold in offline .rules/sync.mjs', () => {
  const { base, env } = makeSandbox();
  try {
    const baseHub = path.join(base, 'org-base');
    const childHub = path.join(base, 'child-hub');
    const projectDir = path.join(base, 'locked-repo');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });

    assert.equal(initHub(baseHub, { name: 'org-base', env }).ok, true);
    assert.equal(
      storeHubRule(baseHub, {
        name: 'global/secrets.md',
        id: 'org-secrets',
        mode: 'always',
        description: 'Mandatory secret hygiene',
        locked: true,
        body: '# Secrets Policy\n\nNever hardcode credentials.',
        pack: 'base',
        env,
      }).ok,
      true,
    );

    assert.equal(initHub(childHub, { name: 'child-hub', extendsHubs: ['org-base'], env }).ok, true);
    assert.equal(initRepo(projectDir, { embedSync: true, libDir: LIB_DIR }).ok, true);

    // 1. Attempting to exclude locked rule from repo subscription fails hard
    const badExclude = subscribeToHub({
      repoRoot: projectDir,
      hubName: 'org-base',
      packs: ['base'],
      exclude: ['global/secrets.md'],
      env,
    });
    assert.equal(badExclude.ok, false);
    assert.ok(badExclude.pull.errors.some((e) => e.startsWith('locked_rule_excluded:')));
    const excludeAudit = auditRepo(projectDir, { env });
    assert.ok(excludeAudit.findings.some((f) => f.code === 'locked_rule_excluded'));

    // Subscribe cleanly without excluding locked rule
    const goodSub = subscribeToHub({ repoRoot: projectDir, hubName: 'child-hub', packs: ['base'], replace: true, env });
    assert.equal(goodSub.ok, true, JSON.stringify(goodSub, null, 2));

    // 2. Attempting to override locked rule from a local project rule fails sync & audit (and offline .rules/sync.mjs!)
    const badOverride = upsertRule(projectDir, {
      name: 'override-secrets',
      mode: 'always',
      description: 'Try to weaken secrets rule',
      overrides: 'hub/org-base/global/secrets.md',
      body: '# Weakened\n\nIgnored.',
    });
    assert.equal(badOverride.ok, false);
    assert.ok(badOverride.errors.some((e) => e.includes('cannot override locked rule')));
    const rejectedPath = path.join(projectDir, '.rules', 'override-secrets.md');
    assert.equal(fs.existsSync(rejectedPath), false);
    // A manual edit must still be detected by audit and the standalone compiler.
    fs.writeFileSync(rejectedPath, '---\nmode: always\noverrides: "hub/org-base/global/secrets.md"\n---\nIgnored.\n');
    const ovAudit = auditRepo(projectDir, { env });
    assert.equal(ovAudit.ok, false);
    assert.ok(ovAudit.findings.some((f) => f.code === 'locked_rule_override_attempt'));

    // Embedded offline .rules/sync.mjs ALSO enforces locked: true & resolvedOrder without hub.mjs!
    let offlineFailed = false;
    try {
      execFileSync(process.execPath, [path.join(projectDir, '.rules', 'sync.mjs'), '--check'], {
        cwd: projectDir,
        stdio: 'pipe',
      });
    } catch (err) {
      offlineFailed = true;
      assert.match(err.stderr.toString('utf8'), /cannot override locked rule/);
    }
    assert.equal(offlineFailed, true);

    // Remove illegal override and confirm clean sync + offline sync.mjs pass
    fs.unlinkSync(path.join(projectDir, '.rules', 'override-secrets.md'));
    assert.equal(applySync(projectDir).ok, true);
    execFileSync(process.execPath, [path.join(projectDir, '.rules', 'sync.mjs'), '--check'], {
      cwd: projectDir,
      stdio: 'pipe',
    });

    // 3. Attempting to tamper with the materialized locked file on disk flags locked_rule_tampered error
    const matLocked = path.join(projectDir, '.rules', 'hub', 'org-base', 'global', 'secrets.md');
    fs.appendFileSync(matLocked, '\nTampered locally.\n');
    const tamperAudit = auditRepo(projectDir, { env });
    assert.equal(tamperAudit.ok, false);
    assert.ok(tamperAudit.findings.some((f) => f.code === 'locked_rule_tampered'));

    // Force-pull restores the locked rule cleanly
    assert.equal(pullHubRules({ repoRoot: projectDir, force: true, env }).ok, true);
    assert.equal(auditRepo(projectDir, { env }).ok, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('clean break v2 -> v3 config migration for project, local.json, hub-lock.json, and global scope', () => {
  const { base, env } = makeSandbox();
  try {
    const hubDir = path.join(base, 'legacy-hub');
    const projectDir = path.join(base, 'legacy-repo');
    fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    assert.equal(initHub(hubDir, { name: 'legacy-hub', env }).ok, true);

    // Manually plant a legacy v2 project config, local.json, and hub-lock.json v1
    fs.mkdirSync(path.join(projectDir, '.rules', 'hub', 'legacy-hub', 'global'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.rules', 'config.json'),
      JSON.stringify(
        {
          version: 2,
          initialized: true,
          scope: 'project',
          harnesses: ['claude', 'codex', 'antigravity'],
          agentsMdMode: 'generated',
          claudeOnDemand: 'skill',
          claudeManual: 'skill',
          codexIndex: true,
          hub: { enabled: true, name: 'legacy-hub', packs: ['base'], include: [], exclude: [] },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(projectDir, '.rules', 'local.json'),
      JSON.stringify({ hubLocalPath: hubDir }, null, 2),
    );
    fs.writeFileSync(
      path.join(projectDir, '.rules', 'hub-lock.json'),
      JSON.stringify({ version: 1, hub: 'legacy-hub', commit: 'abc1234', pulledAt: '2026-01-01T00:00:00Z', files: {} }, null, 2),
    );

    // Audit and sync reject v2 cleanly with config_migration_required
    const preAudit = auditRepo(projectDir, { env });
    assert.equal(preAudit.ok, false);
    assert.ok(preAudit.findings.some((f) => f.code === 'config_migration_required'));
    const preSync = applySync(projectDir);
    assert.equal(preSync.ok, false);
    assert.ok(preSync.errors.some((e) => e.includes('rulebook config migrate --apply')));

    // Dry-run previews all 3 upgrades without mutating disk
    const preview = migrateConfig({ repoRoot: projectDir, scope: 'project', dryRun: true, env });
    assert.equal(preview.ok, true);
    assert.equal(preview.alreadyCurrent, false);
    assert.equal(preview.changes.length, 3);
    assert.equal(JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'config.json'), 'utf8')).version, 2);

    // Apply migration
    const applied = migrateConfig({ repoRoot: projectDir, scope: 'project', dryRun: false, env });
    assert.equal(applied.ok, true);
    const v3Cfg = JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'config.json'), 'utf8'));
    assert.equal(v3Cfg.version, 3);
    assert.equal(v3Cfg.hub, undefined);
    assert.equal(v3Cfg.hubs.length, 1);
    assert.equal(v3Cfg.hubs[0].name, 'legacy-hub');

    const v3Local = JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'local.json'), 'utf8'));
    assert.equal(v3Local.hubLocalPath, undefined);
    assert.equal(v3Local.hubLocalPaths['legacy-hub'], hubDir);

    const v2Lock = JSON.parse(fs.readFileSync(path.join(projectDir, '.rules', 'hub-lock.json'), 'utf8'));
    assert.equal(v2Lock.version, 2);
    assert.deepEqual(v2Lock.resolvedOrder, ['legacy-hub']);

    // Idempotent second call reports alreadyCurrent
    assert.equal(migrateConfig({ repoRoot: projectDir, scope: 'project', dryRun: false, env }).alreadyCurrent, true);

    // Pull & audit succeed cleanly after migration
    assert.equal(pullHubRules({ repoRoot: projectDir, scope: 'project', env }).ok, true);
    assert.equal(auditRepo(projectDir, { env }).ok, true);

    // Also test global v2 -> v3 migration
    const gCfgFile = path.join(env.RULEBOOK_HOME, 'config.json');
    const curG = JSON.parse(fs.readFileSync(gCfgFile, 'utf8'));
    curG.version = 2;
    curG.global.installed = true;
    curG.global.hub = { enabled: true, name: 'legacy-hub', packs: ['base'], include: [], exclude: [] };
    delete curG.global.hubs;
    fs.writeFileSync(gCfgFile, JSON.stringify(curG, null, 2));

    const gMig = migrateConfig({ scope: 'global', dryRun: false, env });
    assert.equal(gMig.ok, true);
    const nextG = JSON.parse(fs.readFileSync(gCfgFile, 'utf8'));
    assert.equal(nextG.version, 3);
    assert.equal(nextG.global.hub, undefined);
    assert.equal(nextG.global.hubs[0].name, 'legacy-hub');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
