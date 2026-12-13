/** @import * as C from './contracts.mjs' */
// Domain optimizer: `optimize_rule_storage`
// Keeps ~/.config/rulebook/ and project .rules/ storage lean, current, and drift-free:
// - Backup snapshot retention pruning (global & project .backups/)
// - Orphaned remote git hub clones in ~/.config/rulebook/cache/
// - Orphaned materialized hub files under rules/hub/ not tracked in hub-lock.json
// - Stale .manifest.json entries & projection drift
// - Embedded .rules/sync.mjs & config.json pluginVersion drift
// - .rules/.gitignore completeness, legacy v1/v2 config migration, unmanaged native files,
//   and config.harnesses alignment with live harness-discovery@1 (SPI).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverUnmanagedScopeFiles } from '../adopt.mjs';
import { applySync, buildEmbeddedSyncScript, planProjections } from '../compiler.mjs';
import {
  HUB_SUBDIR_NAME,
  PLUGIN_VERSION,
  backupsDir,
  configPath,
  globalBackupsDir,
  globalCacheDir,
  globalConfigPath,
  globalHubLockPath,
  globalManifestPath,
  globalRulesDir,
  hubLockPath,
  loadConfig,
  loadGlobalConfig,
  manifestPath,
  readHubLockAt,
  readManifestAt,
  rulesDir,
  toPosix,
} from '../config.mjs';
import { syncGlobal } from '../global.mjs';
import { detectActiveHarnesses } from '../spi-discovery.mjs';
import { buildActionId, buildPacketId, computeDomainScore, estimateTokens } from './types.mjs';

const LIB_DIR = fileURLToPath(new URL('..', import.meta.url));

/** @param {string} dirPath @returns {number} */
function dirSizeBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      total += dirSizeBytes(full);
    } else if (ent.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // ignore race
      }
    }
  }
  return total;
}

/** @param {string} baseDir @param {string} [currentDir] @param {string[]} [acc] @returns {string[]} */
function walkFilesRel(baseDir, currentDir = baseDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, ent.name);
    if (ent.isDirectory()) walkFilesRel(baseDir, full, acc);
    else if (ent.isFile()) acc.push(toPosix(path.relative(baseDir, full)));
  }
  return acc;
}

/** @param {string} baseDir @param {C.Retention} [options] @returns {C.Pruning} */
function inspectBackupPruning(baseDir, { keepBackups = 5, maxAgeDays = 30, minKeep = 2 } = {}) {
  if (!fs.existsSync(baseDir)) return { totalSnapshots: 0, pruneDirs: [], reclaimBytes: 0 };
  const entries = fs
    .readdirSync(baseDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const full = path.join(baseDir, e.name);
      const mFile = path.join(full, 'manifest.json');
      let createdMs = 0;
      try {
        if (fs.existsSync(mFile)) {
          /** @type {unknown} */
          const m = JSON.parse(fs.readFileSync(mFile, 'utf8'));
          if(m && typeof m==='object' && 'createdAt' in m && typeof m.createdAt==='string') createdMs=Date.parse(m.createdAt) || 0;
        }
        if (!createdMs) createdMs = fs.statSync(full).mtimeMs;
      } catch {
        createdMs = 0;
      }
      return { name: e.name, full, createdMs, bytes: dirSizeBytes(full) };
    })
    .sort((a, b) => b.createdMs - a.createdMs || b.name.localeCompare(a.name));

  const cutoffMs = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const pruneDirs = [];
  let reclaimBytes = 0;

  for (const [idx,snap] of entries.entries()) {
    if (idx < minKeep) continue;
    const overCount = idx >= keepBackups;
    const overAge = snap.createdMs > 0 && snap.createdMs < cutoffMs;
    if (overCount || overAge) {
      pruneDirs.push(snap.full);
      reclaimBytes += snap.bytes;
    }
  }

  return { totalSnapshots: entries.length, pruneDirs, reclaimBytes };
}

/** @param {string} baseRulesDir @param {string} lockFile @returns {C.Orphans} */
function collectOrphanedMaterializedHubFiles(baseRulesDir, lockFile) {
  const hubDir = path.join(baseRulesDir, HUB_SUBDIR_NAME);
  if (!fs.existsSync(hubDir)) return { files: [], bytes: 0 };
  const lock = readHubLockAt(lockFile);
  const trackedSet = new Set(Object.keys(lock?.files || {}).map(toPosix));
  const allHubRel = walkFilesRel(baseRulesDir, hubDir);
  const orphans = [];
  let bytes = 0;
  for (const rel of allHubRel) {
    if (!trackedSet.has(rel)) {
      const abs = path.join(baseRulesDir, rel);
      orphans.push(abs);
      try {
        bytes += fs.statSync(abs).size;
      } catch {
        // ignore
      }
    }
  }
  return { files: orphans, bytes };
}

/**
 * Run storage, cache, manifest, version, and harness alignment optimization analysis.
 *
 * @param {{
 *   targets: import('../registry.mjs').ResolvedOptimizationTargets,
 *   keepBackups?: number,
 *   maxBackupAgeDays?: number,
 *   env?: NodeJS.ProcessEnv,
 * }} context
 * @returns {import('./types.mjs').DomainOptimizationResult}
 */
export function optimizeRuleStorage({
  targets,
  keepBackups = 5,
  maxBackupAgeDays = 30,
  env = process.env,
}) {
  /** @type {import('./types.mjs').OptimizationAction[]} */
  const actions = [];
  /** @type {import('./types.mjs').SemanticReviewPacket[]} */
  const semanticPackets = [];

  let totalBackupsInspected = 0;
  let prunableBackupCount = 0;
  let orphanedCacheCount = 0;

  // 1. Global storage checks (~/.config/rulebook/)
  if (targets.includeGlobal) {
    const gLoaded = loadGlobalConfig(env);

    if (gLoaded.exists && gLoaded.needsMigration) {
      actions.push({
        id: buildActionId('storage', 'migrate_global_v3', globalConfigPath(env)),
        domain: 'storage',
        code: 'legacy_config_schema',
        severity: 'error',
        risk: 'low',
        confidence: 'high',
        title: 'Upgrade global ~/.config/rulebook/config.json to v3 schema',
        summary: 'Global config uses legacy v1/v2 singular hub fields. Migrate to v3 ordered hubs[] and hub-lock v2.',
        scope: 'global',
        targetPath: globalConfigPath(env),
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'migrate_config_v3',
          scope: 'global',
          touchFiles: [globalConfigPath(env)],
        },
      });
    }

    // 1a. Global backups retention
    const gBackupInfo = inspectBackupPruning(globalBackupsDir(env), {
      keepBackups,
      maxAgeDays: maxBackupAgeDays,
    });
    totalBackupsInspected += gBackupInfo.totalSnapshots;
    if (gBackupInfo.pruneDirs.length > 0) {
      prunableBackupCount += gBackupInfo.pruneDirs.length;
      actions.push({
        id: buildActionId('storage', 'prune_global_backups', globalBackupsDir(env)),
        domain: 'storage',
        code: 'backup_retention_bloat',
        severity: 'info',
        risk: 'low',
        confidence: 'high',
        title: `Prune ${gBackupInfo.pruneDirs.length} old global backup snapshot(s)`,
        summary: `~/.config/rulebook/backups/ holds ${gBackupInfo.totalSnapshots} snapshots; pruning ${gBackupInfo.pruneDirs.length} older snapshot(s) reclaims ${gBackupInfo.reclaimBytes} B while keeping the newest ${Math.max(2, keepBackups)}.`,
        scope: 'global',
        targetPath: globalBackupsDir(env),
        autoFixable: true,
        estimatedBytesSaved: gBackupInfo.reclaimBytes,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'remove_directories',
          scope: 'global',
          payload: { dirs: gBackupInfo.pruneDirs },
        },
      });
    }

    // 1b. Orphaned remote git hub clones in ~/.config/rulebook/cache/
    const cacheDir = globalCacheDir(env);
    if (fs.existsSync(cacheDir)) {
      const activeHubNames = new Set([
        ...Object.keys(gLoaded.config.hubs || {}),
        ...Object.keys(targets.registry.hubs || {}),
        ...(gLoaded.config.global.hubs || []).map((h) => h?.name).filter(Boolean),
        ...(readHubLockAt(globalHubLockPath(env))?.resolvedOrder || []),
      ]);
      for (const proj of targets.projects) {
        for (const h of loadConfig(proj).config.hubs || []) {
          if (h?.name) activeHubNames.add(h.name);
        }
        for (const h of readHubLockAt(hubLockPath(proj))?.resolvedOrder || []) {
          activeHubNames.add(h);
        }
      }

      const orphanCaches = [];
      let cacheBytes = 0;
      for (const ent of fs.readdirSync(cacheDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (!activeHubNames.has(ent.name)) {
          const full = path.join(cacheDir, ent.name);
          orphanCaches.push(full);
          cacheBytes += dirSizeBytes(full);
        }
      }
      if (orphanCaches.length > 0) {
        orphanedCacheCount += orphanCaches.length;
        actions.push({
          id: buildActionId('storage', 'prune_orphan_caches', cacheDir),
          domain: 'storage',
          code: 'orphaned_hub_cache',
          severity: 'info',
          risk: 'low',
          confidence: 'high',
          title: `Remove ${orphanCaches.length} orphaned remote hub cache clone(s)`,
          summary: `~/.config/rulebook/cache/ contains ${orphanCaches.length} cached git clone(s) for hubs no longer registered or subscribed (${cacheBytes} B).`,
          scope: 'global',
          targetPath: cacheDir,
          autoFixable: true,
          estimatedBytesSaved: cacheBytes,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'remove_directories',
            scope: 'global',
            payload: { dirs: orphanCaches },
          },
        });
      }
    }

    // 1c. Global orphaned materialized hub files & drift
    if (gLoaded.config.global.installed && !gLoaded.needsMigration) {
      const gOrphans = collectOrphanedMaterializedHubFiles(globalRulesDir(env), globalHubLockPath(env));
      if (gOrphans.files.length > 0) {
        actions.push({
          id: buildActionId('storage', 'global_orphan_hub_files', globalRulesDir(env)),
          domain: 'storage',
          code: 'orphaned_materialized_hub_files',
          severity: 'warning',
          risk: 'low',
          confidence: 'high',
          title: `Clean ${gOrphans.files.length} untracked file(s) in global rules/hub/`,
          summary: `Found ${gOrphans.files.length} materialized hub file(s) under ~/.config/rulebook/rules/hub/ not tracked by hub-lock.json.`,
          scope: 'global',
          targetPath: path.join(globalRulesDir(env), HUB_SUBDIR_NAME),
          autoFixable: true,
          estimatedBytesSaved: gOrphans.bytes,
          estimatedTokensSaved: estimateTokens(gOrphans.bytes),
          applySpec: {
            kind: 'remove_files_and_sync',
            scope: 'global',
            touchFiles: gOrphans.files,
            payload: { files: gOrphans.files },
          },
        });
      }

      const gDrift = syncGlobal({ check: true, env });
      const gManifest = readManifestAt(globalManifestPath(env));
      const missingTracked = gManifest.files.filter((f) => !fs.existsSync(f));
      if ((!gDrift.inSync && gDrift.conflicts.length === 0) || missingTracked.length > 0) {
        actions.push({
          id: buildActionId('storage', 'resync_global', globalManifestPath(env)),
          domain: 'storage',
          code: 'stale_manifest_or_drift',
          severity: 'warning',
          risk: 'low',
          confidence: 'high',
          title: 'Re-synchronize global harness projections and .manifest.json',
          summary: `Global projections have drift (${gDrift.created.length} to create, ${gDrift.updated.length} to update, ${gDrift.pruned.length} to prune, ${missingTracked.length} missing tracked file(s)).`,
          scope: 'global',
          targetPath: globalManifestPath(env),
          autoFixable: true,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'resync_scope',
            scope: 'global',
          },
        });
      }

      const unmanagedGlobal = discoverUnmanagedScopeFiles({ scope: 'global', env });
      const unmanagedCount =
        unmanagedGlobal.instructions.length + unmanagedGlobal.rules.length + unmanagedGlobal.policies.length;
      if (unmanagedCount > 0) {
        actions.push({
          id: buildActionId('storage', 'adopt_global_unmanaged', globalRulesDir(env)),
          domain: 'storage',
          code: 'unmanaged_native_files',
          severity: 'warning',
          risk: 'medium',
          confidence: 'high',
          title: `Consolidate ${unmanagedCount} unmanaged global harness file(s) into Rulebook`,
          summary: `Found ${unmanagedCount} unmanaged native global instruction/rule/policy file(s) outside ~/.config/rulebook/. Adopting backs them up and deduplicates projections.`,
          scope: 'global',
          targetPath: globalRulesDir(env),
          autoFixable: true,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'adopt_scope',
            scope: 'global',
          },
        });
      }
    }
  }

  // 2. Per-project storage checks (.rules/)
  const expectedEmbeddedSync = buildEmbeddedSyncScript(LIB_DIR);

  for (const repoRoot of targets.projects) {
    const pLoaded = loadConfig(repoRoot);
    const repoLabel = path.basename(repoRoot);

    if (!pLoaded.exists) {
      const unmanaged = discoverUnmanagedScopeFiles({ scope: 'project', repoRoot, env });
      const count = unmanaged.instructions.length + unmanaged.rules.length + unmanaged.policies.length;
      if (count > 0) {
        actions.push({
          id: buildActionId('storage', 'adopt_uninitialized_project', repoRoot),
          domain: 'storage',
          code: 'uninitialized_repo_with_rules',
          severity: 'info',
          risk: 'medium',
          confidence: 'high',
          title: `Adopt ${count} native rule/instruction file(s) in ${repoLabel} into .rules/`,
          summary: `${repoLabel} has ${count} native harness instruction/rule/policy file(s) without canonical .rules/ management.`,
          scope: 'project',
          targetPath: repoRoot,
          autoFixable: true,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'adopt_scope',
            scope: 'project',
            repoRoot,
          },
        });
      }
      continue;
    }

    if (pLoaded.needsMigration) {
      actions.push({
        id: buildActionId('storage', 'migrate_project_v3', repoRoot),
        domain: 'storage',
        code: 'legacy_config_schema',
        severity: 'error',
        risk: 'low',
        confidence: 'high',
        title: `Upgrade ${repoLabel}/.rules/config.json to v3 schema`,
        summary: `${repoLabel} uses legacy v1/v2 config. Migrate to v3 ordered hubs[] and hub-lock v2.`,
        scope: 'project',
        targetPath: configPath(repoRoot),
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'migrate_config_v3',
          scope: 'project',
          repoRoot,
          touchFiles: [configPath(repoRoot)],
        },
      });
      continue;
    }

    // 2a. Project backups retention (.rules/.backups/)
    const pBackups = inspectBackupPruning(backupsDir(repoRoot), {
      keepBackups,
      maxAgeDays: maxBackupAgeDays,
    });
    totalBackupsInspected += pBackups.totalSnapshots;
    if (pBackups.pruneDirs.length > 0) {
      prunableBackupCount += pBackups.pruneDirs.length;
      actions.push({
        id: buildActionId('storage', 'prune_project_backups', repoRoot),
        domain: 'storage',
        code: 'backup_retention_bloat',
        severity: 'info',
        risk: 'low',
        confidence: 'high',
        title: `Prune ${pBackups.pruneDirs.length} old backup snapshot(s) in ${repoLabel}/.rules/.backups/`,
        summary: `Reclaims ${pBackups.reclaimBytes} B while retaining the newest ${Math.max(2, keepBackups)} snapshots.`,
        scope: 'project',
        targetPath: backupsDir(repoRoot),
        autoFixable: true,
        estimatedBytesSaved: pBackups.reclaimBytes,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'remove_directories',
          scope: 'project',
          repoRoot,
          payload: { dirs: pBackups.pruneDirs },
        },
      });
    }

    // 2b. Embedded .rules/sync.mjs & config.json pluginVersion drift
    const syncScriptPath = path.join(rulesDir(repoRoot), 'sync.mjs');
    const hasEmbeddedSync = fs.existsSync(syncScriptPath);
    const currentSyncRaw = hasEmbeddedSync ? fs.readFileSync(syncScriptPath, 'utf8') : null;
    const syncOutdated = hasEmbeddedSync && currentSyncRaw !== expectedEmbeddedSync;
    const cfgVersion = pLoaded.raw?.pluginVersion || null;
    const versionOutdated = cfgVersion !== PLUGIN_VERSION;

    if (syncOutdated || versionOutdated) {
      const touchFiles = [
        ...(syncOutdated ? [syncScriptPath] : []),
        ...(versionOutdated ? [configPath(repoRoot)] : []),
      ];
      actions.push({
        id: buildActionId('storage', 'refresh_sync_and_version', repoRoot),
        domain: 'storage',
        code: syncOutdated ? 'stale_embedded_sync_script' : 'stale_config_plugin_version',
        severity: syncOutdated ? 'warning' : 'info',
        risk: 'low',
        confidence: 'high',
        title: syncOutdated
          ? `Refresh outdated embedded .rules/sync.mjs in ${repoLabel} (${cfgVersion || 'legacy'} -> ${PLUGIN_VERSION})`
          : `Stamp current pluginVersion (${PLUGIN_VERSION}) in ${repoLabel}/.rules/config.json`,
        summary: syncOutdated
          ? `${repoLabel}/.rules/sync.mjs is out of date with Rulebook v${PLUGIN_VERSION}. Refreshing keeps offline CI drift checks identical to the live compiler.`
          : `${repoLabel}/.rules/config.json records pluginVersion "${cfgVersion || 'unset'}" instead of "${PLUGIN_VERSION}".`,
        scope: 'project',
        targetPath: syncOutdated ? syncScriptPath : configPath(repoRoot),
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'refresh_project_tooling',
          scope: 'project',
          repoRoot,
          touchFiles,
          payload: { refreshEmbeddedSync: syncOutdated, updateConfigVersion: versionOutdated },
        },
      });
    }

    // 2c. .rules/.gitignore completeness
    const giFile = path.join(rulesDir(repoRoot), '.gitignore');
    const giRaw = fs.existsSync(giFile) ? fs.readFileSync(giFile, 'utf8') : '';
    const giLines = giRaw.split(/\r?\n/).map((l) => l.trim());
    const missingGi = ['local.json', '.backups/', '.last-notice.json'].filter((req) => !giLines.includes(req));
    if (missingGi.length > 0) {
      actions.push({
        id: buildActionId('storage', 'repair_gitignore', repoRoot),
        domain: 'storage',
        code: 'incomplete_rules_gitignore',
        severity: 'warning',
        risk: 'low',
        confidence: 'high',
        title: `Repair ${repoLabel}/.rules/.gitignore (${missingGi.join(', ')})`,
        summary: `${repoLabel}/.rules/.gitignore is missing [${missingGi.join(', ')}], risking accidental git commits of local paths or backup snapshots.`,
        scope: 'project',
        targetPath: giFile,
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'repair_rules_gitignore',
          scope: 'project',
          repoRoot,
          touchFiles: fs.existsSync(giFile) ? [giFile] : [],
        },
      });
    }

    // 2d. Orphaned materialized files under .rules/hub/
    const pOrphans = collectOrphanedMaterializedHubFiles(rulesDir(repoRoot), hubLockPath(repoRoot));
    if (pOrphans.files.length > 0) {
      actions.push({
        id: buildActionId('storage', 'project_orphan_hub_files', repoRoot),
        domain: 'storage',
        code: 'orphaned_materialized_hub_files',
        severity: 'warning',
        risk: 'low',
        confidence: 'high',
        title: `Remove ${pOrphans.files.length} orphaned file(s) under ${repoLabel}/.rules/hub/`,
        summary: `Found ${pOrphans.files.length} file(s) in ${repoLabel}/.rules/hub/ not present in hub-lock.json (${pOrphans.bytes} B).`,
        scope: 'project',
        targetPath: path.join(rulesDir(repoRoot), HUB_SUBDIR_NAME),
        autoFixable: true,
        estimatedBytesSaved: pOrphans.bytes,
        estimatedTokensSaved: estimateTokens(pOrphans.bytes),
        applySpec: {
          kind: 'remove_files_and_sync',
          scope: 'project',
          repoRoot,
          touchFiles: pOrphans.files,
          payload: { files: pOrphans.files },
        },
      });
    }

    // 2e. Projection drift & stale .manifest.json entries
    const pPlan = planProjections(repoRoot);
    if (pPlan.errors.length === 0) {
      const pDrift = applySync(repoRoot, { check: true });
      const pManifest = readManifestAt(manifestPath(repoRoot));
      const missingTracked = pManifest.files.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
      if ((!pDrift.inSync && pDrift.conflicts.length === 0) || missingTracked.length > 0) {
        actions.push({
          id: buildActionId('storage', 'resync_project', repoRoot),
          domain: 'storage',
          code: 'stale_manifest_or_drift',
          severity: 'warning',
          risk: 'low',
          confidence: 'high',
          title: `Sync drifted harness projections in ${repoLabel}`,
          summary: `${repoLabel} projections are out of sync with .rules/ (${pDrift.created.length} to create, ${pDrift.updated.length} to update, ${pDrift.pruned.length} to prune).`,
          scope: 'project',
          targetPath: manifestPath(repoRoot),
          autoFixable: true,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'resync_scope',
            scope: 'project',
            repoRoot,
          },
        });
      }
    }

    // 2f. Unmanaged native harness files alongside .rules/
    const unmanagedProj = discoverUnmanagedScopeFiles({ scope: 'project', repoRoot, env });
    const unmanagedCount =
      unmanagedProj.instructions.length + unmanagedProj.rules.length + unmanagedProj.policies.length;
    if (unmanagedCount > 0) {
      actions.push({
        id: buildActionId('storage', 'adopt_project_unmanaged', repoRoot),
        domain: 'storage',
        code: 'unmanaged_native_files',
        severity: 'warning',
        risk: 'medium',
        confidence: 'high',
        title: `Absorb ${unmanagedCount} unmanaged native rule/policy file(s) in ${repoLabel}`,
        summary: `Found ${unmanagedCount} unmanaged harness file(s) in ${repoLabel} alongside .rules/. Adopting backs them up and consolidates into canonical storage.`,
        scope: 'project',
        targetPath: rulesDir(repoRoot),
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'adopt_scope',
          scope: 'project',
          repoRoot,
        },
      });
    }

    // 2g. Configured `harnesses` vs live `harness-discovery@1` SPI detection
    const spiDetected = detectActiveHarnesses({ scope: 'project', repoRoot, env });
    const configured = pLoaded.config.harnesses || [];
    const missingDetected = spiDetected.harnesses.filter((h) => !configured.includes(h));
    if (missingDetected.length > 0) {
      const mergedHarnesses = [...new Set([...configured, ...missingDetected])];
      actions.push({
        id: buildActionId('storage', 'align_harnesses', repoRoot),
        domain: 'storage',
        code: 'harness_discovery_mismatch',
        severity: 'info',
        risk: 'medium',
        confidence: 'medium',
        title: `Detected active harness(es) [${missingDetected.join(', ')}] not enabled in ${repoLabel}/.rules/config.json`,
        summary: `Harness discovery (${spiDetected.provider}) detected [${spiDetected.harnesses.join(', ')}], while ${repoLabel} only compiles projections for [${configured.join(', ')}].`,
        scope: 'project',
        targetPath: configPath(repoRoot),
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'align_project_harnesses',
          scope: 'project',
          repoRoot,
          touchFiles: [configPath(repoRoot)],
          payload: { harnesses: mergedHarnesses },
        },
      });
      semanticPackets.push({
        id: buildPacketId('storage', 'align_harnesses', repoRoot),
        domain: 'storage',
        kind: 'harness_alignment_choice',
        title: `Confirm whether ${repoLabel} should commit projections for [${missingDetected.join(', ')}]`,
        promptHint: `Live harness discovery detected [${missingDetected.join(', ')}] on this machine, but "${repoLabel}/.rules/config.json" currently enables [${configured.join(', ')}]. Ask the user if they want "${repoLabel}" to generate projections for [${missingDetected.join(', ')}] in git or keep the repo limited to its current harnesses.`,
        candidateFiles: [configPath(repoRoot)],
        similarityScore: null,
        estimatedTokensAtStake: 0,
        excerpts: [`Configured: ${configured.join(', ')} | Detected: ${spiDetected.harnesses.join(', ')}`],
        suggestedTool: 'optimize_apply',
      });
    }
  }

  const estimatedBytesSaved = actions.reduce((s, a) => s + a.estimatedBytesSaved, 0);
  const estimatedTokensSaved = actions.reduce((s, a) => s + a.estimatedTokensSaved, 0);

  return {
    domain: 'storage',
    score: computeDomainScore(actions, semanticPackets),
    estimatedBytesSaved,
    estimatedTokensSaved,
    actions,
    semanticPackets,
    metrics: {
      totalBackupsInspected,
      prunableBackupCount,
      orphanedCacheCount,
    },
  };
}
