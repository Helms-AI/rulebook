// Unified Rulebook Optimization Pipeline & Safe Backup-First Executor (`lib/optimizer.mjs`).
// Orchestrates Strategy analyzers (`rules`, `storage`, `hubs`, `policies`), builds the 0-100
// Rulebook Health Scorecard + 3-tier Wizard plan, and executes approved auto-fixes safely.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptScope, createBackupSnapshot } from './adopt.mjs';
import { auditGlobalRepo, auditRepo } from './auditor.mjs';
import {
  applySync,
  buildEmbeddedSyncScript,
  removeEmptyParentDirs,
  removeRule,
} from './compiler.mjs';
import {
  HUB_SUBDIR_NAME,
  PLUGIN_VERSION,
  ensureRulesGitignore,
  globalRulesDir,
  loadConfig,
  loadGlobalConfig,
  migrateConfig,
  rulesDir,
  saveGlobalConfig,
  saveProjectConfig,
} from './config.mjs';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.mjs';
import { removeGlobalRule, syncGlobal } from './global.mjs';
import { pullHubRules, refactorHubInheritance, unregisterHub } from './hub.mjs';
import {readDocument} from './hub-decode.mjs';
import {validatePolicyDocument} from './policy.mjs';
/** @import * as O from './optimizers/contracts.mjs' */
/** @import {OptimizationAction} from './optimizers/types.mjs' */
import { resolveOptimizationTargets } from './registry.mjs';
import { optimizeHubs } from './optimizers/hubs-optimizer.mjs';
import { buildOptimizationQuestions } from './optimizers/interview.mjs';
import { optimizePolicies } from './optimizers/policies-optimizer.mjs';
import { optimizeRules } from './optimizers/rules-optimizer.mjs';
import { optimizeRuleStorage } from './optimizers/storage-optimizer.mjs';
import {extractSharedSection} from './optimizers/extraction.mjs';
import { scoreToGrade } from './optimizers/types.mjs';

/** @param {import('./frontmatter-contracts.mjs').ParsedFields} fields @returns {fields is import('./frontmatter-contracts.mjs').ParsedFields & import('./frontmatter-contracts.mjs').SerializedFields} */
function canSerialize(fields){
  return Object.values(fields).every(value=>!Array.isArray(value) || !value.some(Array.isArray));
}

const LIB_DIR = fileURLToPath(new URL('.', import.meta.url));

/** @type {ReadonlyArray<import('./optimizers/types.mjs').OptimizationDomain>} */
export const ALL_OPTIMIZATION_DOMAINS = Object.freeze(['rules', 'storage', 'hubs', 'policies']);

/** @type {Record<import('./optimizers/types.mjs').OptimizationDomain, import('./optimizers/types.mjs').OptimizerStrategy<O.AnalysisContext>>} */
const STRATEGIES = Object.freeze({
  rules: { domain: 'rules', analyze: (ctx) => optimizeRules(ctx) },
  storage: { domain: 'storage', analyze: (ctx) => optimizeRuleStorage(ctx) },
  hubs: { domain: 'hubs', analyze: (ctx) => optimizeHubs(ctx) },
  policies: { domain: 'policies', analyze: (ctx) => optimizePolicies(ctx) },
});

/**
 * Run one or more optimization domains across intelligently resolved targets.
 *
 * @param {O.AnalysisOptions} [options] @param {O.Strategies} [strategies] @returns {O.Report}
 */
export function optimizeAll({
  domains = ALL_OPTIMIZATION_DOMAINS,
  cwd = process.cwd(),
  scope = 'auto',
  repoPath = null,
  repos = [],
  directories = [],
  hubNames = [],
  keepBackups = 5,
  maxBackupAgeDays = 30,
  env = process.env,
 } = {}, strategies={}) {
  const activeDomains = domains.filter((d) => Object.prototype.hasOwnProperty.call(STRATEGIES, d));
  const targets = resolveOptimizationTargets({
    cwd,
    scope,
    repoPath,
    repos,
    directories,
    hubNames,
    env,
  });

  /** @type {Record<string, import('./optimizers/types.mjs').DomainOptimizationResult>} */
  const domainResults = {};
  /** @type {import('./optimizers/types.mjs').OptimizationAction[]} */
  const allActions = [];
  /** @type {import('./optimizers/types.mjs').SemanticReviewPacket[]} */
  const allSemanticPackets = [];

  const ctx = {
    targets,
    keepBackups,
    maxBackupAgeDays,
    env,
  };

  /** @type {Partial<Record<import('./optimizers/types.mjs').OptimizationDomain,number>>} */
  const domainScores={};
  let totalScore=0;
  for (const dom of activeDomains) {
    const strategy=strategies[dom] ?? STRATEGIES[dom];
    if(strategy.domain!==dom) throw new Error('Strategy registered under the wrong domain: '+dom);
    const res=strategy.analyze(ctx);
    if(res.domain!==dom) throw new Error('Strategy returned the wrong domain: '+dom);
    domainResults[dom] = res;
    domainScores[dom]=res.score;
    totalScore+=res.score;
    allActions.push(...res.actions);
    allSemanticPackets.push(...res.semanticPackets);
  }

  const overallScore =
    activeDomains.length > 0
      ? Math.round(totalScore / activeDomains.length)
      : 100;

  const totalEstimatedBytesSaved = allActions.reduce((s, a) => s + a.estimatedBytesSaved, 0);
  const totalEstimatedTokensSaved = allActions.reduce((s, a) => s + a.estimatedTokensSaved, 0);
  const semanticTokensAtStake = allSemanticPackets.reduce((s, p) => s + (p.estimatedTokensAtStake || 0), 0);

  // Categorize into 3 Wizard Tiers + structured user-interview questions for conflicted choices
  const quickWins = allActions.filter((a) => a.autoFixable && a.risk === 'low');
  const structuralChoices = allActions.filter((a) => !a.autoFixable || a.risk !== 'low');
  const questions = buildOptimizationQuestions({
    actions: allActions,
    semanticPackets: allSemanticPackets,
  });

  const summary = {
    totalActions: allActions.length,
    autoFixableCount: allActions.filter((a) => a.autoFixable).length,
    quickWinCount: quickWins.length,
    structuralChoiceCount: structuralChoices.length,
    semanticPacketCount: allSemanticPackets.length,
    questionCount: questions.length,
    errors: allActions.filter((a) => a.severity === 'error').length,
    warnings: allActions.filter((a) => a.severity === 'warning').length,
    info: allActions.filter((a) => a.severity === 'info').length,
    totalEstimatedBytesSaved,
    totalEstimatedTokensSaved,
    semanticTokensAtStake,
  };

  return {
    ok: summary.errors === 0,
    pluginVersion: PLUGIN_VERSION,
    domains: activeDomains,
    targets: {
      mode: targets.mode,
      includeGlobal: targets.includeGlobal,
      primaryRepo: targets.primaryRepo,
      primaryHub: targets.primaryHub,
      projects: targets.projects,
      hubs: targets.hubs.map((h) => ({
        name: h.name,
        dir: h.dir,
        remote: h.remote,
        source: h.source,
        existsLocally: h.existsLocally,
        subscriberCount: h.subscribers.length,
      })),
      trackedWorkspaceCount: Object.keys(targets.registry.workspaces || {}).length,
      trackedHubCount: Object.keys(targets.registry.hubs || {}).length,
      warnings: targets.warnings,
    },
    scorecard: {
      overallScore,
      grade: scoreToGrade(overallScore),
      domains: domainScores,
    },
    summary,
    wizard: {
      quickWins,
      structuralChoices,
      semanticPolish: allSemanticPackets,
      questions,
      recommendedNextStep:
        quickWins.length > 0 && questions.length > 0
          ? `Apply ${quickWins.length} unconflicted Quick Win(s) via optimize_apply (safe_only: true) and interview the user on ${questions.length} conflicted decision(s) in questions[].`
          : quickWins.length > 0
            ? `Apply ${quickWins.length} safe low-risk Quick Win(s) via optimize_apply (safe_only: true).`
            : questions.length > 0
              ? `Interview the user on ${questions.length} conflicted decision(s) in questions[] before mutating.`
              : structuralChoices.length > 0 || allSemanticPackets.length > 0
                ? `Review ${structuralChoices.length} structural choice(s) and ${allSemanticPackets.length} semantic packet(s) interactively.`
                : 'Rulebook installation, hubs, rules, and policies are clean and optimized.',
    },
    questions,
    domainResults,
    actions: allActions,
    semanticPackets: allSemanticPackets,
  };
}

 /** @param {OptimizationAction} action @param {O.Execution} execution @returns {O.Outcome} */
function executeSingleAction(action, { scopesToSync, env }) {
  const spec = action.applySpec;
  if (!spec) {
    return { id: action.id, ok: false, error: 'Action has no deterministic applySpec' };
  }
  const payload = spec.payload;
  const root=spec.repoRoot;
  const project=()=>{
    if(!root) throw new Error('Missing project directory');
    return root;
  };

  try {
    switch (spec.kind) {
      case 'normalize_rule_file': {
        if(!payload || !('absPath' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const absPath = String(payload.absPath);
        if (!fs.existsSync(absPath)) return { id: action.id, ok: true, skipped: 'file already absent' };
        const raw = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
        const parsed = parseFrontmatter(raw);
        if (parsed.hasFrontmatter && parsed.errors.length === 0) {
          if(!canSerialize(parsed.data)) throw new Error('Cannot rewrite nested metadata');
          const fm = serializeFrontmatter(parsed.data, {
            keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
            alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
          });
          fs.writeFileSync(absPath, `${fm}\n${parsed.body.trim()}\n`, 'utf8');
        } else {
          fs.writeFileSync(absPath, raw, 'utf8');
        }
        scopesToSync.add(spec.scope === 'global' ? 'global' : `project:${spec.repoRoot}`);
        return { id: action.id, ok: true, kind: spec.kind, targetPath: absPath };
      }

      case 'remove_canonical_rule': {
        if(!payload || !('relPath' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const relPath = String(payload.relPath);
        const res =
          spec.scope === 'global'
            ? removeGlobalRule(relPath, { sync: false, env })
            : removeRule(project(), relPath, { sync: false });
        scopesToSync.add(spec.scope === 'global' ? 'global' : `project:${spec.repoRoot}`);
        return { id: action.id, ok: res.ok, kind: spec.kind, removed: relPath, errors: res.errors };
      }

      case 'exclude_hub_rule_in_subscription': {
        if(!payload || !('ruleRelInHub' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const loaded = loadConfig(project());
        const hubName = String(payload.hubName);
        const ruleRel = String(payload.ruleRelInHub);
        const nextHubs = (loaded.config.hubs || []).map((h) => {
          if (h.name !== hubName) return h;
          const exclude = [...new Set([...(h.exclude || []), ruleRel])];
          return { ...h, exclude };
        });
        saveProjectConfig(project(), { ...loaded.config, hubs: nextHubs });
        const pull = pullHubRules({ repoRoot: project(), scope: 'project', check: false, env });
        return { id: action.id, ok: pull.ok, kind: spec.kind, hubName, excluded: ruleRel };
      }

      case 'migrate_config_v3': {
        const res = migrateConfig({
          scope: spec.scope === 'global' ? 'global' : 'project',
          repoRoot: spec.repoRoot || null,
          dryRun: false,
          env,
        });
        return { id: action.id, ok: res.ok, kind: spec.kind,  ...('changes' in res?{changes:res.changes}:{error:res.error}) };
      }

      case 'remove_directories': {
        if(!payload || !('dirs' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const dirs = Array.isArray(payload.dirs) ? payload.dirs : [];
        let removedCount = 0;
        for (const d of dirs) {
          if (typeof d === 'string' && fs.existsSync(d)) {
            fs.rmSync(d, { recursive: true, force: true });
            removedCount += 1;
          }
        }
        return { id: action.id, ok: true, kind: spec.kind, removedDirectories: removedCount };
      }

      case 'remove_files_and_sync': {
        if(!payload || !('files' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const files = Array.isArray(payload.files) ? payload.files : [];
        const baseRoot = spec.scope === 'global' ? globalRulesDir(env) : rulesDir(project());
        let removedCount = 0;
        for (const f of files) {
          if (typeof f === 'string' && fs.existsSync(f)) {
            fs.unlinkSync(f);
            removeEmptyParentDirs(path.dirname(f), [baseRoot, path.join(baseRoot, HUB_SUBDIR_NAME)]);
            removedCount += 1;
          }
        }
        scopesToSync.add(spec.scope === 'global' ? 'global' : `project:${spec.repoRoot}`);
        return { id: action.id, ok: true, kind: spec.kind, removedFiles: removedCount };
      }

      case 'resync_scope': {
        scopesToSync.add(spec.scope === 'global' ? 'global' : `project:${spec.repoRoot}`);
        return { id: action.id, ok: true, kind: spec.kind };
      }

      case 'adopt_scope': {
        const res = adoptScope({
          scope: spec.scope === 'global' ? 'global' : 'project',
          repoRoot: spec.repoRoot || null,
          dryRun: false,
          env,
        });
        return { id: action.id, ok: res.ok, kind: spec.kind, ...('adoptedRules' in res?{adoptedRules:res.adoptedRules,backupId:res.backupId}:{}) };
      }

      case 'refresh_project_tooling': {
        if(!payload || !('refreshEmbeddedSync' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        if (payload.refreshEmbeddedSync) {
          const syncTarget = path.join(rulesDir(project()), 'sync.mjs');
          fs.writeFileSync(syncTarget, buildEmbeddedSyncScript(LIB_DIR), { encoding: 'utf8', mode: 0o755 });
        }
        if (payload.updateConfigVersion) {
          const loaded = loadConfig(project());
          if (loaded.exists) {
            saveProjectConfig(project(), { ...loaded.config, pluginVersion: PLUGIN_VERSION });
          }
        }
        return { id: action.id, ok: true, kind: spec.kind, pluginVersion: PLUGIN_VERSION };
      }

      case 'repair_rules_gitignore': {
        const changed = ensureRulesGitignore(project());
        return { id: action.id, ok: true, kind: spec.kind, updated: changed };
      }

      case 'align_project_harnesses': {
        if(!payload || !('harnesses' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const loaded = loadConfig(project());
        const harnesses = Array.isArray(payload.harnesses) ? payload.harnesses : loaded.config.harnesses;
        saveProjectConfig(project(), { ...loaded.config, harnesses, pluginVersion: PLUGIN_VERSION });
        scopesToSync.add(`project:${spec.repoRoot}`);
        return { id: action.id, ok: true, kind: spec.kind, harnesses };
      }

      case 'unregister_dead_hub': {
        if(!payload || !('hubName' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const res = unregisterHub(String(payload.hubName), { env });
        return { id: action.id, ok: res.ok, kind: spec.kind, removed: payload.hubName };
      }

      case 'clean_hub_pack': {
        if(!payload || !('packFile' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const packFile = String(payload.packFile);
        const raw = readDocument(fs.readFileSync(packFile, 'utf8'));
        raw.rules = Array.isArray(payload.cleanRules) ? payload.cleanRules : [];
        fs.writeFileSync(packFile, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
        return { id: action.id, ok: true, kind: spec.kind, packFile };
      }

      case 'remove_redundant_hub_include': {
        if(!payload || !('includeEntry' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const hubName = String(payload.hubName);
        const includeEntry = String(payload.includeEntry);
        if (spec.scope === 'global') {
          const g = loadGlobalConfig(env);
          g.config.global.hubs = (g.config.global.hubs || []).map((h) =>
            h.name === hubName ? { ...h, include: (h.include || []).filter((x) => x !== includeEntry) } : h,
          );
          saveGlobalConfig(g.config, env);
        } else {
          const p = loadConfig(project());
          const nextHubs = (p.config.hubs || []).map((h) =>
            h.name === hubName ? { ...h, include: (h.include || []).filter((x) => x !== includeEntry) } : h,
          );
          saveProjectConfig(project(), { ...p.config, hubs: nextHubs });
        }
        return { id: action.id, ok: true, kind: spec.kind, removedInclude: includeEntry };
      }

      case 'fix_hub_pack_in_include': {
        if(!payload || !('packName' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const hubName = String(payload.hubName);
        const includeEntry = String(payload.includeEntry);
        const packName = String(payload.packName);
        if (spec.scope === 'global') {
          const g = loadGlobalConfig(env);
          g.config.global.hubs = (g.config.global.hubs || []).map((h) => {
            if (h.name !== hubName) return h;
            return {
              ...h,
              packs: [...new Set([...(h.packs || []), packName])],
              include: (h.include || []).filter((x) => x !== includeEntry),
            };
          });
          saveGlobalConfig(g.config, env);
          const pull = pullHubRules({ scope: 'global', check: false, env });
          return { id: action.id, ok: pull.ok, kind: spec.kind, hubName, movedToPacks: packName, pull };
        }
        const p = loadConfig(project());
        const nextHubs = (p.config.hubs || []).map((h) => {
          if (h.name !== hubName) return h;
          return {
            ...h,
            packs: [...new Set([...(h.packs || []), packName])],
            include: (h.include || []).filter((x) => x !== includeEntry),
          };
        });
        saveProjectConfig(project(), { ...p.config, hubs: nextHubs });
        const pull = pullHubRules({ repoRoot: project(), scope: 'project', check: false, env });
        return { id: action.id, ok: pull.ok, kind: spec.kind, hubName, movedToPacks: packName, pull };
      }

      case 'pull_hub_updates': {
        const pull = pullHubRules({
          repoRoot: spec.repoRoot || null,
          scope: spec.scope === 'global' ? 'global' : 'project',
          check: false,
          env,
        });
        return { id: action.id, ok: pull.ok, kind: spec.kind, pull };
      }

      case 'dedupe_policy_file': {
        if(!payload || !('filePath' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const filePath = String(payload.filePath);
        const raw=readDocument(fs.readFileSync(filePath,'utf8'));
        const validation=validatePolicyDocument(raw,filePath);
        if(!validation.ok || !Array.isArray(raw.rules)) throw new Error('Invalid policy file '+filePath);
        /** @type {Set<string>} */
        const seen=new Set();
        const deduped=[];
        for(const rule of raw.rules){
          const signature=JSON.stringify(rule);
          if(seen.has(signature)) continue;
          seen.add(signature);
          deduped.push(rule);
        }
        raw.rules = deduped;
        fs.writeFileSync(filePath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
        scopesToSync.add(spec.scope === 'global' ? 'global' : `project:${spec.repoRoot}`);
        return { id: action.id, ok: true, kind: spec.kind, remainingRuleCount: deduped.length };
      }

      case 'extract_shared_section': {
        if(!payload || !('sharedRuleName' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const root=spec.scope==='global'?globalRulesDir(env):rulesDir(project());
        const result=extractSharedSection(payload,{root,env});
        scopesToSync.add(spec.scope==='global'?'global':'project:'+project());
        return {id:action.id,ok:true,kind:spec.kind,...result};
      }

      case 'refactor_hub_inheritance': {
        if(!payload || !('childHubDir' in payload)) throw new Error('Invalid '+spec.kind+' payload');
        const res = refactorHubInheritance({
          childHubDir: String(payload.childHubDir),
          parentHubDir: String(payload.parentHubDir),
          parentName: payload.parentHubName ? String(payload.parentHubName) : null,
          commit: true,
          env,
        });
        return { id: action.id, kind: spec.kind, ...res };
      }

      default:
        return { id: action.id, ok: false, error: `Unsupported optimization applySpec kind "${spec.kind}"` };
    }
  } catch (err) {
    return { id: action.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Safely execute selected deterministic optimization actions:
 * 1. Analyses targets to resolve candidate actions
 * 2. Creates timestamped backup snapshots (`createBackupSnapshot`) for every touched file
 * 3. Applies selected mutations (`actionIds` or `safeOnly: true`)
 * 4. Re-syncs affected scopes and runs post-apply `rules_audit` + `optimizeAll` verification.
 *
 * @param {O.ApplyOptions} [options] @returns {O.Applied}
 */
export function applyOptimizations({
  actionIds = [],
  safeOnly = false,
  domains = ALL_OPTIMIZATION_DOMAINS,
  cwd = process.cwd(),
  scope = 'auto',
  repoPath = null,
  repos = [],
  directories = [],
  hubNames = [],
  keepBackups = 5,
  maxBackupAgeDays = 30,
  dryRun = false,
  env = process.env,
} = {}) {
  const beforeReport = optimizeAll({
    domains,
    cwd,
    scope,
    repoPath,
    repos,
    directories,
    hubNames,
    keepBackups,
    maxBackupAgeDays,
    env,
  });

  const requestedIds = new Set((actionIds || []).filter(Boolean));
  const selected = beforeReport.actions.filter((act) => {
    if (!act.autoFixable || !act.applySpec) return false;
    if (requestedIds.size > 0) return requestedIds.has(act.id);
    if (safeOnly) return act.risk === 'low';
    return false;
  });

  const unknownActionIds = [...requestedIds].filter((id) => !beforeReport.actions.some((a) => a.id === id));

  if (dryRun || selected.length === 0) {
    return {
      ok: unknownActionIds.length === 0,
      dryRun: Boolean(dryRun),
      selectedCount: selected.length,
      selectedActions: selected,
      unknownActionIds,
      beforeScorecard: beforeReport.scorecard,
      message:
        selected.length === 0
          ? requestedIds.size === 0 && !safeOnly
            ? 'Pass action_ids: [...] or safe_only: true to select optimization actions to apply.'
            : 'No matching auto-fixable actions to apply.'
          : `Dry-run: would apply ${selected.length} optimization action(s).`,
    };
  }

  // Group files to back up by scope BEFORE mutating anything
  const globalBackupFiles = [];
  /** @type {Map<string, string[]>} */
  const projectBackupFiles = new Map();

  for (const act of selected) {
    const touch = act.applySpec?.touchFiles || [];
    if (!act.applySpec || touch.length === 0) continue;
    if (act.applySpec.scope === 'project' && act.applySpec.repoRoot) {
      const list = projectBackupFiles.get(act.applySpec.repoRoot) || [];
      list.push(...touch);
      projectBackupFiles.set(act.applySpec.repoRoot, list);
    } else {
      globalBackupFiles.push(...touch);
    }
  }

  const backups = [];
  if (globalBackupFiles.length > 0) {
    const snap = createBackupSnapshot({
      scope: 'global',
      files: globalBackupFiles,
      reason: 'optimize',
      env,
    });
    if (snap) backups.push({ scope: 'global', backupId: snap.backupId, fileCount: snap.files.length });
  }
  for (const [projRoot, files] of projectBackupFiles.entries()) {
    const snap = createBackupSnapshot({
      scope: 'project',
      repoRoot: projRoot,
      files,
      reason: 'optimize',
      env,
    });
    if (snap) backups.push({ scope: 'project', repoRoot: projRoot, backupId: snap.backupId, fileCount: snap.files.length });
  }

  /** @type {Set<string>} */
  const scopesToSync = new Set();
  const applied = [];
  for (const act of selected) {
    applied.push(executeSingleAction(act, { scopesToSync, env }));
  }

  // Re-sync affected scopes
  /** @type {Record<string,import('./compiler-contracts.mjs').Sync>} */
  const syncResults = {};
  for (const key of scopesToSync) {
    if (key === 'global') {
      syncResults['global'] = syncGlobal({ check: false, env });
    } else if (key.startsWith('project:')) {
      const projRoot = key.slice('project:'.length);
      syncResults[projRoot] = applySync(projRoot, { check: false });
    }
  }

  // Post-apply audit & after-scorecard
  /** @type {Record<string,import('./compiler-contracts.mjs').Summary>} */
  const audits = {};
  if (beforeReport.targets.includeGlobal && loadGlobalConfig(env).config.global.installed) {
    audits['global'] = auditGlobalRepo(env).summary;
  }
  for (const projRoot of beforeReport.targets.projects) {
    if (loadConfig(projRoot).exists) {
      audits[projRoot] = auditRepo(projRoot, { env }).summary;
    }
  }

  const afterReport = optimizeAll({
    domains,
    cwd,
    scope,
    repoPath,
    repos,
    directories,
    hubNames,
    keepBackups,
    maxBackupAgeDays,
    env,
  });

  const allAppliedOk = applied.every((r) => r.ok) && unknownActionIds.length === 0 &&
    Object.values(syncResults).every((result) => result.ok) &&
    Object.values(audits).every((summary) => summary.errors === 0);
  return {
    ok: allAppliedOk,
    dryRun: false,
    appliedCount: applied.filter((r) => r.ok).length,
    failedCount: applied.filter((r) => !r.ok).length,
    unknownActionIds,
    backups,
    applied,
    syncResults,
    audits,
    delta: {
      beforeScore: beforeReport.scorecard.overallScore,
      afterScore: afterReport.scorecard.overallScore,
      beforeGrade: beforeReport.scorecard.grade,
      afterGrade: afterReport.scorecard.grade,
      bytesReclaimed: Math.max(0, beforeReport.summary.totalEstimatedBytesSaved - afterReport.summary.totalEstimatedBytesSaved),
      tokensReclaimed: Math.max(0, beforeReport.summary.totalEstimatedTokensSaved - afterReport.summary.totalEstimatedTokensSaved),
      remainingActions: afterReport.summary.totalActions,
      remainingSemanticPackets: afterReport.summary.semanticPacketCount,
    },
  };
}
