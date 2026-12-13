// Idempotent manual + automatic earliest-possible post-install bootstrapper for rulebook.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { absorbHarnessChanges, adoptScope } from './adopt.mjs';
import { subscribeToHub } from './hub-subscriptions.mjs';
import { recordWorkspace } from './registry.mjs';
import {
  loadConfig,
  loadGlobalConfig,
  migrateConfig,
  resolveGlobalHome,
} from './config.mjs';
import { detectActiveHarnesses } from './spi-discovery.mjs';
import {
  registerContextProvider,
  registerDiscoverySubscription,
  registerPolicyGuardProvider,
  registerRulebookEngineProvider,
} from './spi-registration.mjs';

/** @import {BootstrapOptions,BootstrapResult,Eligibility,Preferences,GlobalResult,ProjectResult} from './bootstrap-contracts.mjs' */

/** @param {string} repoRoot @returns {string|null} */
function extractOriginOrg(repoRoot) {
  const gitCfg = path.join(repoRoot, '.git', 'config');
  if (!fs.existsSync(gitCfg)) return null;
  try {
    const raw = fs.readFileSync(gitCfg, 'utf8');
    const urlMatch = raw.split(/^[ \t]*(?=\[)/m)
      .find(section=>/^\[remote "origin"\]/.test(section.trimStart()))
      ?.match(/^[ \t]*url[ \t]*=[ \t]*([^\r\n]+)/m);
    if (!urlMatch?.[1]) return null;
    const url = urlMatch[1].trim();
    const m =
      url.match(/[:/]([^/:]+)\/[^/]+?(?:\.git)?$/) ||
      url.match(/^https?:\/\/[^/]+\/([^/]+)\/[^/]+/);
    return m?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** @param {string|null|undefined} repoRoot @param {Preferences|null|undefined} globalCfg @param {NodeJS.ProcessEnv} [env] @returns {Eligibility} */
export function shouldAutoInitProject(repoRoot, globalCfg, env = process.env) {
  if (!repoRoot) return { eligible: false, reason: 'no workspace path provided' };
  const autoCfg = globalCfg?.autoInit || {};
  if (autoCfg.enabled === false || autoCfg.project === false) {
    return { eligible: false, reason: 'autoInit.project is disabled in global config' };
  }

  const abs = path.resolve(repoRoot);
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  const tmp = path.resolve(os.tmpdir());

  if (abs === path.parse(abs).root) return { eligible: false, reason: 'filesystem root skipped' };
  if (abs === home) return { eligible: false, reason: 'home directory root skipped' };
  const inSandboxHome = home.startsWith(tmp + path.sep) && abs.startsWith(home + path.sep);
  if (
    !inSandboxHome &&
    (abs === tmp || abs.startsWith(tmp + path.sep) || abs === '/tmp' || abs.startsWith('/tmp/') || abs.startsWith('/private/tmp/'))
  ) {
    return { eligible: false, reason: 'temporary directory skipped' };
  }
  if (!fs.existsSync(path.join(abs, '.git'))) {
    return { eligible: false, reason: 'not a git repository' };
  }
  if (fs.existsSync(path.join(abs, '.rulebookignore'))) {
    return { eligible: false, reason: '.rulebookignore opt-out present' };
  }
  for (const excl of autoCfg.excludePaths || []) {
    const absExcl = excl.startsWith('~/') ? path.join(home, excl.slice(2)) : path.resolve(excl);
    if (abs === absExcl || abs.startsWith(absExcl + path.sep)) {
      return { eligible: false, reason: `excluded by autoInit.excludePaths (${excl})` };
    }
  }
  if (Array.isArray(autoCfg.allowedOrgs) && autoCfg.allowedOrgs.length > 0) {
    const org = extractOriginOrg(abs);
    if (org && !autoCfg.allowedOrgs.map((o) => o.toLowerCase()).includes(org)) {
      return { eligible: false, reason: `origin org "${org}" not in autoInit.allowedOrgs` };
    }
  }
  return { eligible: true, reason: null };
}

// Run idempotent bootstrap across global and/or project scopes (safe to call on every SessionStart,
// MCP startup, or manually via `rulebook bootstrap`).
/** @param {BootstrapOptions} [options] @returns {BootstrapResult} */
export function bootstrapRulebook({
  scope = 'both', // 'both' | 'global' | 'project'
  repoRoot = null,
  auto = false,
  dryRun = false,
  embedSync = true,
  personalRemote = null,
  personalHubName = null,
  personalPacks = [],
  env = process.env,
} = {}) {
  const notices = [];
  /** @type {GlobalResult|null} */
  let globalResult = null;
  let personalHubResult = null;
  /** @type {ProjectResult|null} */
  let projectResult = null;
  let subscriberResult = null;

  const globalLoaded = loadGlobalConfig(env);
  const autoCfg = globalLoaded.config.autoInit;

  if (auto && autoCfg.enabled === false) {
    return {
      ok: true,
      skipped: true,
      reason: 'autoInit.enabled is false',
      notices: [],
    };
  }

  // 1. Global scope bootstrap / absorb
  if ((scope === 'both' || scope === 'global') && (!auto || autoCfg.global !== false)) {
    if (globalLoaded.exists && globalLoaded.needsMigration && !dryRun) {
      migrateConfig({ scope: 'global', dryRun: false, env });
    }
    const refreshed = loadGlobalConfig(env);
    if (!refreshed.config.global.installed) {
      globalResult = adoptScope({
        scope: 'global',
        harnesses: 'auto',
        dryRun,
        env,
      });
      if ('notification' in globalResult && globalResult.notification) notices.push(globalResult.notification);
    } else if (autoCfg.autoAbsorb !== false) {
      globalResult = absorbHarnessChanges({
        scope: 'global',
        dryRun,
        env,
      });
      if ('notification' in globalResult && globalResult.notification) notices.push(globalResult.notification);
    } else {
      globalResult = { ok: true, scope: 'global', alreadyInitialized: true };
    }

    if (!dryRun) {
      subscriberResult = registerDiscoverySubscription({ env });
      for (const registerFn of [registerPolicyGuardProvider, registerRulebookEngineProvider, registerContextProvider]) {
        try {
          registerFn({ env });
        } catch {
          // non-fatal if SPI home is read-only
        }
      }
      if (personalRemote) {
        personalHubResult = subscribeToHub({
          scope: 'global',
          hubName: personalHubName || null,
          hubRemote: personalRemote,
          packs: Array.isArray(personalPacks) ? personalPacks : [],
          pull: true,
          fetch: true,
          env,
        });
        if (personalHubResult.ok) {
          notices.push(
            `Subscribed global Rulebook to personal repository "${personalHubResult.subscription.name}" (${personalRemote}).`,
          );
        }
      }
    }
  }

  // 2. Project scope bootstrap / absorb
  if ((scope === 'both' || scope === 'project') && repoRoot) {
    const absRepo = path.resolve(repoRoot);
    /** @type {Eligibility} */
    const gate = auto ? shouldAutoInitProject(absRepo, loadGlobalConfig(env).config, env) : { eligible: true, reason:null };
    if (!gate.eligible) {
      projectResult = { ok: true, skipped: true, repoRoot: absRepo, reason: gate.reason };
    } else {
      const projLoaded = loadConfig(absRepo);
      if (projLoaded.exists && projLoaded.needsMigration) {
        notices.push(
          `Repository "${path.basename(absRepo)}" uses legacy Rulebook v1/v2 config — run \`rulebook config migrate --repo . --apply\` to upgrade to v3.`,
        );
        projectResult = { ok: false, needsMigration: true, repoRoot: absRepo };
      } else if (!projLoaded.exists) {
        const detected = detectActiveHarnesses({ scope: 'project', repoRoot: absRepo, env }).harnesses;
        projectResult = adoptScope({
          scope: 'project',
          repoRoot: absRepo,
          harnesses: detected,
          embedSync,
          dryRun,
          env,
        });
        if ('notification' in projectResult && projectResult.notification) notices.push(projectResult.notification);
      } else if (autoCfg.autoAbsorb !== false) {
        projectResult = absorbHarnessChanges({
          scope: 'project',
          repoRoot: absRepo,
          dryRun,
          env,
        });
        if ('notification' in projectResult && projectResult.notification) notices.push(projectResult.notification);
      } else {
        projectResult = { ok: true, scope: 'project', repoRoot: absRepo, alreadyInitialized: true };
      }
      if (!dryRun && loadConfig(absRepo).exists) {
        recordWorkspace(absRepo, { env });
      }
    }
  }

  const ok =
    (globalResult ? globalResult.ok !== false : true) &&
    (personalHubResult ? personalHubResult.ok !== false : true) &&
    (projectResult ? projectResult.ok !== false : true);

  return {
    ok,
    auto,
    dryRun,
    globalHome: resolveGlobalHome(env),
    global: globalResult,
    ...(personalHubResult ? { personalHub: personalHubResult } : {}),
    project: projectResult,
    subscriber: subscriberResult,
    notices,
    notification: notices.length > 0 ? notices.join('\n') : null,
  };
}
