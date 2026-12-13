import './helpers/legacy-hub-sources.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bootstrapRulebook } from '../lib/bootstrap.mjs';
import { initRepo } from '../lib/compiler.mjs';
import { initGlobal, upsertGlobalRule } from '../lib/global.mjs';
import {
  exportGlobalToHub,
  initHub,
  pullHubRules,
  pushHub,
  storeHubPolicy,
  storeHubRule,
  subscribeToHub,
} from '../lib/hub.mjs';
import {
  evaluateCommandAgainstPolicies,
  evaluateNetworkAgainstPolicies,
  loadEffectivePolicies,
  upsertPolicy,
} from '../lib/policy.mjs';
import { optimizeAll } from '../lib/optimizer.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LIB_DIR = path.join(PLUGIN_ROOT, 'lib');

function makeMachineEnv(machineDir) {
  fs.mkdirSync(machineDir, { recursive: true });
  return {
    ...process.env,
    HOME: machineDir,
    RULEBOOK_NO_AUTO_BOOTSTRAP: '1',
    RULEBOOK_HOME: path.join(machineDir, '.config', 'rulebook'),
    HARNESS_SPI_HOME: path.join(machineDir, '.config', 'harness-spi'),
    CLAUDE_CONFIG_DIR: path.join(machineDir, '.claude'),
    CODEX_HOME: path.join(machineDir, '.codex'),
    GEMINI_CONFIG_DIR: path.join(machineDir, '.gemini', 'config'),
    CURSOR_CONFIG_DIR: path.join(machineDir, '.cursor'),
    COPILOT_CONFIG_DIR: path.join(machineDir, '.copilot'),
    WINDSURF_CONFIG_DIR: path.join(machineDir, '.codeium', 'windsurf'),
    GIT_AUTHOR_NAME: 'PoC Engineer',
    GIT_AUTHOR_EMAIL: 'poc@example.com',
    GIT_COMMITTER_NAME: 'PoC Engineer',
    GIT_COMMITTER_EMAIL: 'poc@example.com',
  };
}

function createBareGitRemote(remotesRoot, slug) {
  const bareDir = path.join(remotesRoot, `${slug}.git`);
  fs.mkdirSync(bareDir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, stdio: 'ignore' });
  return `file://${bareDir}`;
}

test('PoC: dedicated Single-User Personal GitHub repo + layered Org/Team Shared GitHub repos sync rules & executable policies across Machine A -> GitHub -> Machine B', () => {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-github-poc-'));
  try {
    const githubRemotes = path.join(world, 'github-remotes');
    const orgRemoteUrl = createBareGitRemote(githubRemotes, 'acme-org-security');
    const teamRemoteUrl = createBareGitRemote(githubRemotes, 'acme-team-platform');
    const personalRemoteUrl = createBareGitRemote(githubRemotes, 'alice-personal-rulebook');

    // =========================================================================
    // PHASE 1: Team & Org Shared GitHub Repositories (Rules + Locked Policies)
    // =========================================================================
    const maintainerEnv = makeMachineEnv(path.join(world, 'machine-org-maintainer'));
    const orgCheckout = path.join(world, 'work-org-hub');
    const teamCheckout = path.join(world, 'work-team-hub');

    initHub(orgCheckout, {
      name: 'acme-org-security',
      description: 'Organization-wide security rules and locked executable policies',
      remote: orgRemoteUrl,
      requiredPacks: ['security-floor'],
      env: maintainerEnv,
    });
    execFileSync('git', ['remote', 'add', 'origin', orgRemoteUrl], { cwd: orgCheckout });

    storeHubRule(orgCheckout, {
      name: 'global/zero-secrets.md',
      mode: 'always',
      locked: true,
      description: 'Never commit secrets or cloud tokens',
      body: '# Org Security Floor\n\nNever commit plaintext API keys, private keys, or cloud account credentials.',
      pack: 'security-floor',
      env: maintainerEnv,
    });
    storeHubPolicy(orgCheckout, {
      id: 'org-guardrails',
      description: 'Org-wide locked command and SSRF network blocks',
      locked: true,
      pack: 'security-floor',
      rules: [
        {
          kind: 'command',
          pattern: ['git', 'push', ['--force', '-f']],
          decision: 'forbidden',
          justification: 'Org policy forbids force-pushing shared branches.',
        },
        {
          kind: 'network',
          host: '169.254.169.254',
          decision: 'forbidden',
          justification: 'Block cloud metadata IMDS access.',
        },
      ],
      env: maintainerEnv,
    });
    const orgPush = pushHub(orgCheckout, { env: maintainerEnv });
    assert.equal(orgPush.ok, true);

    // Team hub inherits from Org hub via remote GitHub URL (`extends`) and adds team rules + policies
    initHub(teamCheckout, {
      name: 'acme-team-platform',
      description: 'Platform engineering team shared rules and policies',
      remote: teamRemoteUrl,
      env: maintainerEnv,
    });
    execFileSync('git', ['remote', 'add', 'origin', teamRemoteUrl], { cwd: teamCheckout });
    // Configure team hub to extend org hub with its remote URL so teammates resolve org hub transitively!
    const teamManifestFile = path.join(teamCheckout, 'rulebook-hub.json');
    const teamManifest = JSON.parse(fs.readFileSync(teamManifestFile, 'utf8'));
    teamManifest.extends = [{ name: 'acme-org-security', remote: orgRemoteUrl, packs: [] }];
    fs.writeFileSync(teamManifestFile, `${JSON.stringify(teamManifest, null, 2)}\n`, 'utf8');
    execFileSync('git', ['add', 'rulebook-hub.json'], { cwd: teamCheckout });
    execFileSync('git', ['commit', '-m', 'feat(hub): extend acme-org-security'], { cwd: teamCheckout, env: maintainerEnv });

    storeHubRule(teamCheckout, {
      name: 'stacks/typescript-api.md',
      mode: 'glob',
      description: 'Platform TypeScript service conventions',
      paths: ['src/**/*.ts'],
      body: '# Platform TS Services\n\nValidate every RPC boundary with explicit named contracts.',
      pack: 'backend',
      packExtends: ['acme-org-security:security-floor'],
      env: maintainerEnv,
    });
    storeHubPolicy(teamCheckout, {
      id: 'team-git-hygiene',
      description: 'Platform team pre-commit enforcement',
      locked: false,
      pack: 'backend',
      rules: [
        {
          kind: 'command',
          pattern: ['git', 'commit', '--no-verify'],
          decision: 'forbidden',
          justification: 'Platform team requires pre-commit checks on every commit.',
        },
      ],
      env: maintainerEnv,
    });
    const teamPush = pushHub(teamCheckout, { env: maintainerEnv });
    assert.equal(teamPush.ok, true);

    // =========================================================================
    // PHASE 2: Machine A — Single User Exports Personal Global Rules & Policies
    // =========================================================================
    const machineAEnv = makeMachineEnv(path.join(world, 'machine-a-laptop'));
    initGlobal({ harnesses: ['claude', 'codex', 'antigravity'], env: machineAEnv });

    upsertGlobalRule({
      name: 'communication-style',
      mode: 'always',
      description: 'Personal ISO 24495-1 concise communication preference',
      body: '# Personal Style\n\nLead with the conclusion first and keep replies concise.',
      env: machineAEnv,
    });
    upsertGlobalRule({
      name: 'claude-dialogs',
      mode: 'always',
      harnesses: ['claude'],
      description: 'Use AskUserQuestion for decisions',
      body: '# Claude Dialog Preference\n\nAlways interview me via AskUserQuestion on ambiguous choices.',
      env: machineAEnv,
    });
    upsertPolicy({
      scope: 'global',
      id: 'personal-safety',
      description: 'Prompt before recursive rm in any workspace',
      rules: [
        {
          kind: 'command',
          pattern: ['rm', '-rf'],
          decision: 'prompt',
          justification: 'Confirm recursive deletions interactively.',
        },
      ],
      env: machineAEnv,
    });

    const alicePersonalHubCheckout = path.join(world, 'machine-a-personal-repo');
    const exportPreview = exportGlobalToHub(alicePersonalHubCheckout, {
      name: 'alice-personal',
      remote: personalRemoteUrl,
      dryRun: true,
      env: machineAEnv,
    });
    assert.equal(exportPreview.ok, true);
    assert.equal(exportPreview.plannedRuleCount, 2);
    assert.equal(exportPreview.plannedPolicyCount, 1);

    const exportApplied = exportGlobalToHub(alicePersonalHubCheckout, {
      name: 'alice-personal',
      remote: personalRemoteUrl,
      dryRun: false,
      env: machineAEnv,
    });
    assert.equal(exportApplied.ok, true);
    assert.equal(exportApplied.exportedRules.length, 2);
    assert.equal(exportApplied.exportedPolicies.length, 1);
    assert.ok(exportApplied.backupId, 'must snapshot local global rules before linking');

    const personalPush = pushHub(alicePersonalHubCheckout, { env: machineAEnv });
    assert.equal(personalPush.ok, true);

    // =========================================================================
    // PHASE 3: Machine B — Brand-New Machine 1-Command Personal + Team Sync
    // =========================================================================
    const machineBDir = path.join(world, 'machine-b-devbox');
    const machineBEnv = makeMachineEnv(machineBDir);

    // 1-command onboarding pulls Alice's personal rules & policies from GitHub remote!
    const bootB = bootstrapRulebook({
      scope: 'global',
      personalRemote: personalRemoteUrl,
      personalHubName: 'alice-personal',
      env: machineBEnv,
    });
    assert.equal(bootB.ok, true);
    assert.equal(bootB.personalHub.ok, true);

    // Verify Alice's personal projections AND personal Starlark/Claude policies exist on Machine B
    assert.match(fs.readFileSync(path.join(machineBEnv.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), 'utf8'), /Personal Style/);
    assert.match(fs.readFileSync(path.join(machineBEnv.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), 'utf8'), /AskUserQuestion/);
    assert.doesNotMatch(
      fs.readFileSync(path.join(machineBEnv.CODEX_HOME, 'AGENTS.md'), 'utf8'),
      /AskUserQuestion/,
      'claude-only rule stays scoped to Claude on Machine B',
    );
    assert.equal(
      fs.existsSync(path.join(machineBEnv.CODEX_HOME, 'rules', 'rulebook-personal-safety.rules')),
      true,
      'personal executable policy compiled to Codex Starlark on Machine B',
    );

    // Machine B opens a shared team repository (`payments-service`) subscribed to `acme-team-platform`
    const teamServiceRepo = path.join(machineBDir, 'payments-service');
    fs.mkdirSync(path.join(teamServiceRepo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(teamServiceRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(teamServiceRepo, 'src', 'handler.ts'), 'export const handler = () => {};\n');
    initRepo(teamServiceRepo, { embedSync: true, libDir: LIB_DIR });

    const teamSub = subscribeToHub({
      scope: 'project',
      repoRoot: teamServiceRepo,
      hubName: 'acme-team-platform',
      hubRemote: teamRemoteUrl,
      packs: ['backend'],
      env: machineBEnv,
    });
    assert.equal(teamSub.ok, true);
    assert.deepEqual(teamSub.pull.resolvedOrder, ['acme-org-security', 'acme-team-platform']);

    // Verify ZERO personal rules leaked into the shared team repository's committed files!
    const teamAgentsMd = fs.readFileSync(path.join(teamServiceRepo, 'AGENTS.md'), 'utf8');
    assert.match(teamAgentsMd, /Org Security Floor/);
    assert.doesNotMatch(teamAgentsMd, /Personal Style/);
    const teamConfigRaw = fs.readFileSync(path.join(teamServiceRepo, '.rules', 'config.json'), 'utf8');
    assert.doesNotMatch(teamConfigRaw, /alice-personal/);

    // Verify ALL 3 layers of executable security policies (Org locked + Team + Personal global) evaluate live together!
    const effectiveB = loadEffectivePolicies({ repoRoot: teamServiceRepo, env: machineBEnv });
    assert.equal(
      evaluateCommandAgainstPolicies('git push --force origin main', effectiveB.policies).decision,
      'deny',
      'Org hub locked policy enforced',
    );
    assert.equal(
      evaluateNetworkAgainstPolicies('http://169.254.169.254/latest/meta-data', effectiveB.policies).decision,
      'deny',
      'Org hub SSRF network policy enforced',
    );
    assert.equal(
      evaluateCommandAgainstPolicies('git commit --no-verify -m wip', effectiveB.policies).decision,
      'deny',
      'Team hub policy enforced',
    );
    assert.equal(
      evaluateCommandAgainstPolicies('rm -rf ./dist', effectiveB.policies).decision,
      'prompt',
      'Alice personal GitHub policy enforced alongside team policies',
    );

    // Verify org's `locked: true` hub policy CANNOT be excluded by a rogue project config!
    const badSub = subscribeToHub({
      scope: 'project',
      repoRoot: teamServiceRepo,
      hubName: 'acme-team-platform',
      hubRemote: teamRemoteUrl,
      packs: ['backend'],
      exclude: ['acme-org-security/policies/org-guardrails.json'],
      env: machineBEnv,
    });
    assert.equal(badSub.ok, false);
    assert.ok(badSub.pull.errors.some((e) => e.includes('locked_rule_excluded')));

    // Restore clean team subscription and verify 100/100 Optimizer Scorecard on Machine B!
    subscribeToHub({
      scope: 'project',
      repoRoot: teamServiceRepo,
      hubName: 'acme-team-platform',
      hubRemote: teamRemoteUrl,
      packs: ['backend'],
      exclude: [],
      env: machineBEnv,
    });
    const optB = optimizeAll({ cwd: teamServiceRepo, env: machineBEnv });
    assert.equal(optB.scorecard.overallScore, 100);
    assert.equal(optB.scorecard.grade, 'A');
  } finally {
    fs.rmSync(world, { recursive: true, force: true });
  }
});
