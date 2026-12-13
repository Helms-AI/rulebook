import path from 'node:path';
import fs from 'node:fs';
import {HUB_LOCK_VERSION,globalRulesDir,globalHubLockPath,hubLockPath,loadConfig,loadGlobalConfig,readHubLockAt,resolveInside,rulesDir} from './config.mjs';
import {journalLocation,recoverFiles} from './journal.mjs';
import {resolveHubGraph} from './hub-graph.mjs';
import {planHubChanges,commitHubChanges} from './hub-materialization.mjs';
import {syncGlobal} from './global.mjs';
import {applySync,removeEmptyParentDirs} from './compiler.mjs';
/** @import {PullOptions,PullResult,HubReport} from './hub-pull-contracts.mjs' */
/** @import {LockedFile,LockedHub,Subscription} from './config-contracts.mjs' */
/** @import {HubGraph} from './hub-graph-contracts.mjs' */

// Resolve all subscribed + inherited hubs, verify SHA-256 lockfile v2 & policy locks,
// materialize into `<rulesRoot>/hub/<originHub>/...`, prune obsolete files, and re-sync projections.
/** @param {PullOptions} [options] @param {readonly import("./hub-pull-contracts.mjs").Promotion[]} [promotions] @returns {PullResult} */
export function pullHubRules({
  repoRoot = null,
  scope = 'project',
  check = false,
  force = false,
  fetch = false,
  env = process.env,
} = {}, promotions=[]) {
  const isGlobal = scope === 'global';
  /** @type {Subscription[]} */
  let subs = [];
  if (!isGlobal && !repoRoot) return { ok: false, error: 'repoRoot is required for project scope' };
  const project = repoRoot ?? process.cwd();
  const targetRulesRoot = isGlobal ? globalRulesDir(env) : rulesDir(project);
  const lockFile = isGlobal ? globalHubLockPath(env) : hubLockPath(project);
  const location = journalLocation(targetRulesRoot, env);
  recoverFiles(location, check);

  if (isGlobal) {
    const loaded = loadGlobalConfig(env);
    if (loaded.needsMigration) {
      return {
        ok: false,
        scope: 'global',
        hubEnabled: true,
        inSync: false,
        errors: ['Global config requires v3 migration. Run "rulebook config migrate --global --apply".'],
      };
    }
    subs = loaded.config.global.hubs;
  } else {
    const loaded = loadConfig(project);
    if (!loaded.exists) {
      return { ok: false, error: 'Project is not initialized (.rules/config.json missing).' };
    }
    if (loaded.needsMigration) {
      return {
        ok: false,
        scope: 'project',
        hubEnabled: true,
        inSync: false,
        errors: ['Project config requires v3 migration. Run "rulebook config migrate --apply".'],
      };
    }
    subs = loaded.config.hubs;
  }

  const enabledSubs = subs.filter((s) => s && s.enabled !== false);
  const lockBefore = fs.existsSync(lockFile) ? fs.readFileSync(lockFile,'utf8') : null;
  const prevLock = readHubLockAt(lockFile);
  const prevFilesMap = prevLock?.files && typeof prevLock.files === 'object' ? prevLock.files : {};

  // If no hubs are enabled now, still prune any previously locked hub files cleanly!
  /** @type {HubGraph} */
  let graph;
  if (enabledSubs.length === 0) {
    if (Object.keys(prevFilesMap).length === 0 && !prevLock) {
      return {
        ok: true,
        scope,
        hubEnabled: false,
        inSync: true,
        resolvedOrder: [],
        hubs: {},
        message: 'No centralized hub subscriptions configured.',
        added: [],
        updated: [],
        unchanged: [],
        pruned: [],
        conflicts: [],
        warnings: [],
      };
    }
    graph = { ok: true, errors: [], warnings: [], resolvedOrder: [], nodes: new Map(), desiredFiles: new Map() };
  } else {
    graph = resolveHubGraph({
      subscriptions: enabledSubs,
      repoRoot: isGlobal ? null : repoRoot,
      allowGlobalLockedExcludes: !isGlobal,
      fetch,
      env,
    });
  }

  if (!graph.ok) {
    return {
      ok: false,
      scope,
      hubEnabled: true,
      inSync: false,
      resolvedOrder: graph.resolvedOrder,
      errors: graph.errors,
      warnings: graph.warnings,
      added: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  const desiredFiles = graph.desiredFiles;
  const diff = planHubChanges({targetRulesRoot, desiredFiles, prevFilesMap, force});
  const {added, updated, unchanged, pruned, conflicts, lockedTampered} = diff;

  // The originating file is removed in the same transaction as its verified replacement.
  for(const {source,original,target,content} of promotions){
    if(desiredFiles.get(target)?.content!==content.replace(/\r\n/g,'\n')){
      conflicts.push('Promotion did not materialize the expected content at '+target);
      continue;
    }
    diff.originals.set(source,original);
    diff.changes.set(source,null);
  }
  if (conflicts.length > 0) {
    return {
      ok: false,
      scope,
      hubEnabled: enabledSubs.length > 0,
      resolvedOrder: graph.resolvedOrder,
      inSync: false,
      errors: conflicts,
      warnings: graph.warnings,
      lockedTampered,
      added,
      updated,
      unchanged,
      pruned,
      conflicts,
    };
  }

  /** @type {Record<string,LockedFile & {kind:"rule"|"policy"}>} */
  const nextFilesRecord = {};
  for (const [matRel,item] of [...desiredFiles].sort(([a],[b]) => a < b ? -1 : 1)) {
    nextFilesRecord[matRel] = {
      hub: item.originHub,
      source: item.kind === 'policy' ? `policies/${item.hubRel}` : `rules/${item.hubRel}`,
      kind: item.kind,
      sha256: item.sha,
      locked: Boolean(item.locked),
      viaHubs: [...item.viaHubs].sort(),
    };
  }

  const {nextHubsRecord,reports}=describeHubs(graph);
  const filesChanged = added.length > 0 || updated.length > 0 || pruned.length > 0;
  const lockShapeChanged =
    !prevLock ||
    prevLock.version !== HUB_LOCK_VERSION ||
    JSON.stringify(prevLock.resolvedOrder || []) !== JSON.stringify(graph.resolvedOrder) ||
    JSON.stringify(prevLock.hubs || {}) !== JSON.stringify(nextHubsRecord) ||
    JSON.stringify(prevFilesMap) !== JSON.stringify(nextFilesRecord);
  const removeLock = enabledSubs.length === 0 && desiredFiles.size === 0;
  const lockChanged = filesChanged || lockShapeChanged || removeLock;

  const nextLock = {
    version: HUB_LOCK_VERSION,
    resolvedOrder: graph.resolvedOrder,
    pulledAt: lockChanged ? new Date().toISOString() : prevLock.pulledAt,
    hubs: nextHubsRecord,
    files: nextFilesRecord,
  };

  let syncResult = null;
  if (!check) {
    const after = removeLock
      ? null : lockChanged ? `${JSON.stringify(nextLock, null, 2)}\n` : lockBefore;
    commitHubChanges({location, diff, lockFile, before:lockBefore, after});
    for (const rel of pruned) {
      removeEmptyParentDirs(path.dirname(resolveInside(targetRulesRoot,rel)),[targetRulesRoot]);
    }
    syncResult = isGlobal
      ? syncGlobal({ check: false, force, env })
      : applySync(project, { check: false, force });
  }

  return {
    ok: syncResult ? syncResult.ok : !filesChanged && !lockChanged,
    scope,
    hubEnabled: enabledSubs.length > 0,
    hubName: graph.resolvedOrder.at(-1) ?? null,
    resolvedOrder: graph.resolvedOrder,
    hubs: Object.fromEntries(reports),
    inSync: !filesChanged && !lockChanged,
    check,
    added,
    updated,
    unchanged,
    pruned,
    conflicts: [],
    warnings: [...graph.warnings, ...(syncResult?.warnings ?? [])],
    errors: syncResult && !syncResult.ok ? syncResult.errors : [],
    sync: syncResult,
  };
}


/** @param {Pick<HubGraph,'nodes'|'resolvedOrder'>} graph @returns {import('./hub-pull-contracts.mjs').HubRecords} */
export function describeHubs(graph) {
  /** @type {Map<string,LockedHub>} */
  const records = new Map();
  /** @type {Map<string,HubReport>} */
  const reports = new Map();
  for (const name of graph.resolvedOrder) {
    const node = graph.nodes.get(name);
    if (!node) throw new Error("Missing hub in resolution order: "+name);
    const portableEntry = {
      direct: Boolean(node.direct),
      via: [...node.via].sort(),
      parents: [...node.parents],
      ...(node.remote ? { remote: node.remote } : {}),
      ...(node.ref ? { ref: node.ref } : {}),
      commit: node.commit,
      packs: [...node.requestedPacks].sort(),
      requiredPacks: [...node.requiredPacks].sort(),
      include: [...node.requestedInclude].sort(),
      exclude: [...node.requestedExclude].sort(),
    };
    records.set(name,portableEntry);
    reports.set(name,{
      ...portableEntry,
      sourceType: node.sourceType,
      transport: node.transport,
    });
  }

  const nextHubsRecord=Object.fromEntries(records);
  return {nextHubsRecord,reports};
}
