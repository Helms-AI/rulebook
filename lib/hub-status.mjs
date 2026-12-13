import path from 'node:path';
import {listHubs} from './hub-registration.mjs';
import {pullHubRules} from './hub-pull.mjs';
import {applySync,planProjections} from './compiler.mjs';
import {planGlobalProjections,syncGlobal} from './global.mjs';
import {detectActiveHarnesses,RULEBOOK_PLUGIN_ROOT as PLUGIN_ROOT} from './spi-discovery.mjs';
import {readLastNotice} from './adopt.mjs';
import {recordWorkspace} from './registry.mjs';
import {
  PLUGIN_VERSION,configPath,globalConfigPath,globalHubLockPath,globalRulesDir,
  hubLockPath,isHubRuleRelPath,loadCanonicalRules,loadCanonicalRulesFromDir,
  loadConfig,loadGlobalConfig,readHubLockAt,resolveGlobalHome
} from './config.mjs';
/** @import {ExplainOptions,Explanation,Status} from './hub-status-contracts.mjs' */
/** @import {ResolvedRule} from './compiler-contracts.mjs' */

// Effective-rule provenance, hub DAG, override chain, and per-origin budget inspection.
/** @param {ExplainOptions} [options] @returns {Explanation} */
export function explainRules({
  repoRoot = null,
  scope = 'project',
  ruleFilter = null,
  env = process.env,
} = {}) {

  const plan = scope === 'global' ? planGlobalProjections(env) : planProjections(path.resolve(repoRoot ?? '.'));
  const lock = plan.lock;
  const settings = 'global' in plan.config ? plan.config.global : plan.config;
  const {budgets} = settings;
  const filterNorm = ruleFilter ? String(ruleFilter).trim().toLowerCase() : null;

  /** @param {ResolvedRule} rule */
  const matchesFilter = (rule) => {
    if (!filterNorm) return true;
    return (
      rule.relPath.toLowerCase().includes(filterNorm) ||
      rule.sourcePath.toLowerCase().includes(filterNorm) ||
      rule.slug.toLowerCase().includes(filterNorm) ||
      (rule.explicitId && rule.explicitId.toLowerCase().includes(filterNorm)) ||
      (rule.originHub && rule.originHub.toLowerCase().includes(filterNorm))
    );
  };

  const effectiveRules = plan.validRules
    .filter(matchesFilter)
    .map(/** @returns {import('./hub-status-contracts.mjs').EffectiveRule} */ (r) => ({
      relPath: r.relPath,
      sourcePath: r.sourcePath,
      slug: r.slug,
      explicitId: r.explicitId,
      originHub: r.originHub,
      layerRank: Number.isFinite(r.layerRank) ? r.layerRank : 'local',
      viaHubs: r.viaHubs,
      locked: r.locked,
      mode: r.frontmatter.mode,
      description: r.frontmatter.description ?? '',
      paths: r.frontmatter.paths ?? [],
      priority: r.frontmatter.priority ?? 50,
      bytes: r.bytes,
      lines: r.lines,
      projections: plan.ruleProjections.get(r.relPath) ?? [],
      overriddenRules: r.overriddenRules,
    }));

  const agentsMdContent = 'globalHome' in plan
    ? (plan.projections.get(path.join(plan.harnessHomes.antigravity, 'AGENTS.md'))?.content ?? '')
    : (plan.projections.get('AGENTS.md')?.content ?? '');
  const agentsMdBytes = Buffer.byteLength(agentsMdContent, 'utf8');
  const agentsMdLines = agentsMdContent ? agentsMdContent.split(/\r?\n/).length : 0;

  return {
    ok: plan.errors.length === 0,
    scope,
    ...('globalHome' in plan ? { globalHome: plan.globalHome } : { repoRoot: path.resolve(repoRoot ?? '.') }),
    configVersion: plan.config.version,
    needsMigration: Boolean(plan.needsMigration),
    resolvedHubOrder: plan.resolvedHubOrder,
    subscribedHubs: settings.hubs,
    hubGraph: lock?.hubs ?? {},
    effectiveRuleCount: effectiveRules.length,
    effectiveRules,
    overrides: plan.overrides,
    lockedViolations: plan.lockedViolations,
    budgetByOrigin: plan.budgetByOrigin,
    budgetSummary: {
      agentsMdBytes,
      agentsMdLines,
      agentsMdEstimatedTokens: Math.ceil(agentsMdBytes / 4),
      caps: {
        antigravityPerFileBytes: budgets.agentsMdMaxBytes,
        codexCombinedBytes: budgets.codexCombinedMaxBytes,
        claudeRecommendedLines: budgets.claudeRecommendedLines,
        antigravityAlwaysTokens: budgets.antigravityAlwaysMaxTokens,
      },
    },
    errors: plan.errors,
    warnings: plan.warnings,
  };
}

// Unified status snapshot across global installation, active project, and registered hubs.
/** @param {string|null} [repoRoot] @param {NodeJS.ProcessEnv} [env] @returns {Status} */
export function getRulebookStatus(repoRoot = null, env = process.env) {
  const globalHome = resolveGlobalHome(env);
  const globalLoaded = loadGlobalConfig(env);
  const globalInstalled = Boolean(globalLoaded.config.global.installed);
  const globalRules = loadCanonicalRulesFromDir(globalRulesDir(env), globalRulesDir(env));
  const globalSync = globalInstalled && !globalLoaded.needsMigration ? syncGlobal({ check: true, env }) : null;
  const globalEnabledHubs = (globalLoaded.config.global.hubs || []).filter((h) => h.enabled !== false);
  const globalHubCheck = globalInstalled && !globalLoaded.needsMigration && globalEnabledHubs.length > 0
    ? pullHubRules({ scope: 'global', check: true, env })
    : null;
  const globalLock = readHubLockAt(globalHubLockPath(env));

  let project = null;
  if (repoRoot) {
    const absRepo = path.resolve(repoRoot);
    const projLoaded = loadConfig(absRepo);
    const projRules = loadCanonicalRules(absRepo);
    const projSync = projLoaded.exists && !projLoaded.needsMigration ? applySync(absRepo, { check: true }) : null;
    const projEnabledHubs = (projLoaded.config.hubs || []).filter((h) => h.enabled !== false);
    const projHubCheck = projLoaded.exists && !projLoaded.needsMigration && projEnabledHubs.length > 0
      ? pullHubRules({ repoRoot: absRepo, scope: 'project', check: true, env })
      : null;
    const projLock = readHubLockAt(hubLockPath(absRepo));

    if (projLoaded.exists && projLoaded.config.initialized !== false) {
      recordWorkspace(absRepo, { env });
    }

    project = {
      repoRoot: absRepo,
      configPath: configPath(absRepo),
      configVersion: projLoaded.config.version,
      needsMigration: projLoaded.needsMigration,
      initialized: projLoaded.exists && projLoaded.config.initialized !== false,
      initializedAt: projLoaded.config.initializedAt ?? null,
      pluginVersion: projLoaded.config.pluginVersion ?? null,
      harnesses: projLoaded.config.harnesses,
      agentsMdMode: projLoaded.config.agentsMdMode,
      ruleCount: projRules.length,
      localRuleCount: projRules.filter((r) => !isHubRuleRelPath(r.relPath)).length,
      hubRuleCount: projRules.filter((r) => isHubRuleRelPath(r.relPath)).length,
      inSync: projSync ? projSync.inSync : false,
      hubs: projLoaded.config.hubs ?? [],
      resolvedHubOrder: projHubCheck?.resolvedOrder ?? projLock?.resolvedOrder ?? [],
      hubInSync: projHubCheck ? projHubCheck.inSync : null,
      hubError: projHubCheck && !projHubCheck.ok && projHubCheck.errors ? projHubCheck.errors[0] : null,
    };
  }

  const spiGlobal = detectActiveHarnesses({ scope: 'global', env });
  const spiProject = repoRoot ? detectActiveHarnesses({ scope: 'project', repoRoot, env }) : null;

  return {
    ok: true,
    pluginVersion: PLUGIN_VERSION,
    pluginRoot: PLUGIN_ROOT,
    spi: {
      harnessDiscovery: {
        contract: spiGlobal.contract,
        provider: spiGlobal.provider,
        tier: spiGlobal.tier,
        transport: spiGlobal.transport,
        providerAvailable: spiGlobal.providerAvailable,
        updatedAt: spiGlobal.updatedAt,
        globalDetected: spiGlobal.harnesses,
        projectDetected: spiProject ? spiProject.harnesses : null,
        candidates: spiGlobal.candidates,
      },
    },
    global: {
      home: globalHome,
      configPath: globalConfigPath(env),
      configVersion: globalLoaded.config.version,
      needsMigration: globalLoaded.needsMigration,
      initialized: globalLoaded.config.initialized,
      installed: globalInstalled,
      initializedAt: globalLoaded.config.global.initializedAt ?? null,
      harnesses: globalLoaded.config.global.harnesses,
      rootFileMode: globalLoaded.config.global.rootFileMode,
      ruleCount: globalRules.length,
      inSync: globalSync ? globalSync.inSync : false,
      hubs: globalLoaded.config.global.hubs ?? [],
      resolvedHubOrder: globalHubCheck?.resolvedOrder ?? globalLock?.resolvedOrder ?? [],
      hubInSync: globalHubCheck ? globalHubCheck.inSync : null,
      hubError: globalHubCheck && !globalHubCheck.ok && globalHubCheck.errors ? globalHubCheck.errors[0] : null,
      lastNotice: readLastNotice({ scope: 'global', env }),
    },
    project: project
      ? {
          ...project,
          lastNotice: readLastNotice({ scope: 'project', repoRoot, env }),
        }
      : null,
    hubs: listHubs(env),
  };
}
