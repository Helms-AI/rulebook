/** @import * as C from './contracts.mjs' */
// Domain optimizer: `optimize_hubs`
// Analyzes centralized Rulebook hubs, hub-to-hub inheritance opportunities, pack hygiene,
// subscription mistakes (e.g. pack name placed in `include[]`), behind-upstream drift,
// and multi-repo local rule -> hub promotion candidates using the machine registry.

import fs from 'node:fs';
import path from 'node:path';
import {
  configPath,
  globalConfigPath,
  isHubRuleRelPath,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  loadConfig,
  loadGlobalConfig,
  toPosix,
} from '../config.mjs';
import { loadHubManifest, pullHubRules, resolvePackRules } from '../hub.mjs';
import {
  buildActionId,
  buildPacketId,
  computeDomainScore,
  createSimilarityScorer,
  estimateTokens,
  normalizeRuleText,
  sha256Text,
} from './types.mjs';

import {decodePack} from '../hub-decode.mjs';
/** @param {string} hubDir @returns {Map<string,C.IndexedPack>} */
function loadRawHubPacksMap(hubDir) {
  const packsDir = path.join(hubDir, 'packs');
  /** @type {Map<string,C.IndexedPack>} */
  const map = new Map();
  if (!fs.existsSync(packsDir)) return map;
  for (const ent of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
    const abs = path.join(packsDir, ent.name);
    try {
      const pack=decodePack(ent.name,fs.readFileSync(abs,'utf8'));
      map.set(pack.name,{...pack,absPath:abs,relFile:pack.file});
    } catch {
      // ignore malformed pack JSON (caught by hubcheck)
    }
  }
  return map;
}

/** @param {string} needle @param {string[]} candidates @returns {string|null} */
function closestMatch(needle, candidates) {
  const clean = String(needle || '').toLowerCase().replace(/\.md$/i, '');
  for (const c of candidates) {
    const cc = String(c).toLowerCase().replace(/\.md$/i, '');
    if (cc === clean || cc.endsWith(`/${clean}`) || clean.endsWith(`/${cc}`)) return c;
  }
  return null;
}

/**
 * Run centralized hub, subscription, inheritance, and promotion analysis.
 *
 * @param {{
 *   targets: import('../registry.mjs').ResolvedOptimizationTargets,
 *   env?: NodeJS.ProcessEnv,
 * }} context
 * @param {ReadonlyMap<string,import('../config-contracts.mjs').CanonicalRule[]>} [localHubRules]
 * @returns {import('./types.mjs').DomainOptimizationResult}
 */
export function optimizeHubs({ targets, env = process.env }, localHubRules) {
  /** @type {import('./types.mjs').OptimizationAction[]} */
  const actions = [];
  const similarity=createSimilarityScorer();
  /** @type {import('./types.mjs').SemanticReviewPacket[]} */
  const semanticPackets = [];

  // 1. Inspect each known hub repository
  /** @type {Map<string,C.HubInventory>} */
  const localHubData = new Map(); // hubName -> { target, manifest, rules, packsMap, catalog }
  const gLoaded = loadGlobalConfig(env);

  for (const hubTarget of targets.hubs) {
    const regCfgEntry = gLoaded.config.hubs?.[hubTarget.name];
    if (regCfgEntry?.path && !fs.existsSync(regCfgEntry.path)) {
      actions.push({
        id: buildActionId('hubs', 'missing_local_checkout', `${hubTarget.name}:${regCfgEntry.path}`),
        domain: 'hubs',
        code: 'hub_missing_local_checkout',
        severity: 'warning',
        risk: 'medium',
        confidence: 'high',
        title: `Registered hub "${hubTarget.name}" path is missing on disk`,
        summary: `~/.config/rulebook/config.json points hub "${hubTarget.name}" to "${regCfgEntry.path}", which no longer exists.`,
        scope: 'global',
        targetPath: globalConfigPath(env),
        autoFixable: !regCfgEntry.remote,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: !regCfgEntry.remote
          ? {
              kind: 'unregister_dead_hub',
              scope: 'global',
              hubName: hubTarget.name,
              touchFiles: [globalConfigPath(env)],
              payload: { hubName: hubTarget.name },
            }
          : null,
      });
    }

    if (!hubTarget.existsLocally || !hubTarget.dir) continue;
    const manifest = loadHubManifest(hubTarget.dir);
    if (!manifest) continue;

    const rulesRoot = path.join(hubTarget.dir, 'rules');
    const rules = localHubRules?.get(hubTarget.dir) ?? loadCanonicalRulesFromDir(rulesRoot, 'rules');
    const packsMap = loadRawHubPacksMap(hubTarget.dir);

    localHubData.set(hubTarget.name, {
      target: {name:hubTarget.name,dir:hubTarget.dir},
      manifest,
      rules,
      packsMap,
    });

    const ruleSet = new Set(rules.map((r) => r.relPath));
    const referencedByPacks = new Set();

    // 1a. Pack hygiene: duplicate entries, missing rule references, empty packs
    for (const pack of packsMap.values()) {
      for (const r of pack.rules) referencedByPacks.add(r);
      const uniqueRules = [...new Set(pack.rules)];
      const existingRules = uniqueRules.filter((r) => ruleSet.has(r));
      const missingInPack = uniqueRules.filter((r) => !ruleSet.has(r));
      const hasDupEntries = uniqueRules.length < pack.rules.length;

      if (hasDupEntries || missingInPack.length > 0) {
        actions.push({
          id: buildActionId('hubs', 'clean_pack_rules', `${hubTarget.name}:${pack.name}`),
          domain: 'hubs',
          code: 'hub_pack_hygiene',
          severity: missingInPack.length > 0 ? 'error' : 'warning',
          risk: 'low',
          confidence: 'high',
          title: `Clean pack "${pack.name}" in hub "${hubTarget.name}"`,
          summary: [
            hasDupEntries ? `${pack.rules.length - uniqueRules.length} duplicate rule entry/entries` : null,
            missingInPack.length > 0 ? `missing rule file(s): [${missingInPack.join(', ')}]` : null,
          ]
            .filter(Boolean)
            .join('; '),
          scope: 'hub',
          targetPath: pack.absPath,
          autoFixable: true,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'clean_hub_pack',
            scope: 'hub',
            hubDir: hubTarget.dir,
            hubName: hubTarget.name,
            touchFiles: [pack.absPath],
            payload: { packFile: pack.absPath, cleanRules: existingRules },
          },
        });
      }

      if (pack.rules.length === 0 && pack.policies.length===0 && pack.extends.length === 0) {
        actions.push({
          id: buildActionId('hubs', 'empty_pack', `${hubTarget.name}:${pack.name}`),
          domain: 'hubs',
          code: 'hub_empty_pack',
          severity: 'info',
          risk: 'low',
          confidence: 'high',
          title: `Pack "${pack.name}" in hub "${hubTarget.name}" is empty`,
          summary: `${pack.relFile} defines 0 rules and 0 extends.`,
          scope: 'hub',
          targetPath: pack.absPath,
          autoFixable: false,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: null,
        });
      }
    }

    // 1b. Orphan hub rules (present in rules/ but not included in any pack)
    const orphanRules = rules.filter((r) => !referencedByPacks.has(r.relPath));
    if (orphanRules.length > 0) {
      actions.push({
        id: buildActionId('hubs', 'orphan_hub_rules', hubTarget.name),
        domain: 'hubs',
        code: 'hub_orphan_rules',
        severity: 'info',
        risk: 'medium',
        confidence: 'high',
        title: `${orphanRules.length} unreferenced rule(s) in hub "${hubTarget.name}" belong to no pack`,
        summary: `Rule(s) [${orphanRules.map((r) => r.relPath).join(', ')}] in hub "${hubTarget.name}" are not listed in any packs/*.json and can only be pulled via explicit include[].`,
        scope: 'hub',
        targetPath: rulesRoot,
        autoFixable: false,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: null,
      });
    }
  }

  // 2. Inspect hub subscriptions across global scope and target projects
  /** @param {C.SubscriptionSet} input */
  const inspectSubscriptions = ({ scope, repoRoot, subs, cfgFile }) => {
    const scopeLabel = scope === 'global' ? 'global (~/.config/rulebook/config.json)' : path.basename(repoRoot);
    const enabledSubs = (subs || []).filter((s) => s && s.enabled !== false);
    if (enabledSubs.length === 0) return;

    for (const sub of enabledSubs) {
      const hubInfo = sub.name ? localHubData.get(sub.name) : null;
      if (!hubInfo || !sub.name) continue;

      const ruleRelSet = new Set(hubInfo.rules.map((r) => r.relPath));
      const packNameSet = new Set(hubInfo.packsMap.keys());

      // Resolve all rules already covered by subscribed packs + requiredPacks
      const effectivePacks =
        (sub.packs?.length || 0) > 0 || (sub.include?.length || 0) > 0
          ? [...new Set([...(hubInfo.manifest.requiredPacks || []), ...(sub.packs || [])])]
          : [...new Set([...(hubInfo.manifest.requiredPacks || []), ...(hubInfo.manifest.defaultPacks || ['base'])])];

      const coveredByPacks = new Set();
      for (const pName of effectivePacks) {
        if (!packNameSet.has(pName)) {
          const hint = closestMatch(pName, [...packNameSet]);
          actions.push({
            id: buildActionId('hubs', 'unknown_pack_sub', `${scope}:${repoRoot || 'global'}:${sub.name}:${pName}`),
            domain: 'hubs',
            code: 'hub_broken_subscription_ref',
            severity: 'error',
            risk: 'medium',
            confidence: 'high',
            title: `Unknown pack "${pName}" in ${scopeLabel} subscription to "${sub.name}"`,
            summary: `Pack "${pName}" does not exist in hub "${sub.name}" (available packs: [${[...packNameSet].join(', ')}]${hint ? `; did you mean "${hint}"?` : ''}).`,
            scope: scope === 'global' ? 'global' : 'project',
            targetPath: cfgFile,
            autoFixable: false,
            estimatedBytesSaved: 0,
            estimatedTokensSaved: 0,
            applySpec: null,
          });
          continue;
        }
        try {
          for (const r of resolvePackRules(hubInfo.packsMap, pName)) {
            coveredByPacks.add(r);
          }
        } catch {
          // ignore cycle here (auditor reports cycles)
        }
      }

      for (const rawInc of sub.include || []) {
        const cleanInc = toPosix(String(rawInc)).replace(/^rules\//, '');
        const withMd = cleanInc.endsWith('.md') ? cleanInc : `${cleanInc}.md`;
        const strippedStem = cleanInc.replace(/^packs\//, '').replace(/\.(md|json)$/i, '');

        if (ruleRelSet.has(cleanInc) || ruleRelSet.has(withMd)) {
          const matchedRule = ruleRelSet.has(cleanInc) ? cleanInc : withMd;
          if (coveredByPacks.has(matchedRule)) {
            actions.push({
              id: buildActionId('hubs', 'redundant_include', `${scope}:${repoRoot || 'global'}:${sub.name}:${rawInc}`),
              domain: 'hubs',
              code: 'hub_redundant_include',
              severity: 'info',
              risk: 'low',
              confidence: 'high',
              title: `Remove redundant include "${rawInc}" in ${scopeLabel} (${sub.name})`,
              summary: `"${matchedRule}" is already pulled via subscribed pack(s) [${effectivePacks.join(', ')}].`,
              scope: scope === 'global' ? 'global' : 'project',
              targetPath: cfgFile,
              autoFixable: true,
              estimatedBytesSaved: 0,
              estimatedTokensSaved: 0,
              applySpec: {
                kind: 'remove_redundant_hub_include',
                scope,
                repoRoot: repoRoot || null,
                hubName: sub.name,
                touchFiles: [cfgFile],
                payload: { hubName: sub.name, includeEntry: rawInc },
              },
            });
          }
          continue;
        }

        // Misclassified pack name placed inside `include[]` instead of `packs[]`!
        if (packNameSet.has(strippedStem)) {
          const isGlobalScopeAmbiguous =
            scope === 'global' &&
            strippedStem !== 'base' &&
            strippedStem !== 'engineering-standards' &&
            (packNameSet.has('engineering-standards') || packNameSet.has('base'));
          actions.push({
            id: buildActionId('hubs', 'pack_in_include', `${scope}:${repoRoot || 'global'}:${sub.name}:${rawInc}`),
            domain: 'hubs',
            code: 'hub_pack_in_include',
            severity: 'error',
            risk: isGlobalScopeAmbiguous ? 'medium' : 'low',
            confidence: 'high',
            title: `Move pack "${strippedStem}" from include[] to packs[] in ${scopeLabel} (${sub.name})`,
            summary: `Subscription to "${sub.name}" lists "${rawInc}" under "include", which fails because "${strippedStem}" is a hub pack, not a rule file.`,
            scope: scope === 'global' ? 'global' : 'project',
            targetPath: cfgFile,
            autoFixable: true,
            estimatedBytesSaved: 0,
            estimatedTokensSaved: 0,
            applySpec: {
              kind: 'fix_hub_pack_in_include',
              scope,
              repoRoot: repoRoot || null,
              hubName: sub.name,
              touchFiles: [cfgFile],
              payload: {
                hubName: sub.name,
                includeEntry: rawInc,
                packName: strippedStem,
                availablePacks: [...packNameSet],
              },
            },
          });
        } else {
          const hint = closestMatch(cleanInc, [...ruleRelSet]);
          actions.push({
            id: buildActionId('hubs', 'missing_include_rule', `${scope}:${repoRoot || 'global'}:${sub.name}:${rawInc}`),
            domain: 'hubs',
            code: 'hub_broken_subscription_ref',
            severity: 'error',
            risk: 'medium',
            confidence: 'high',
            title: `Missing hub rule "${rawInc}" in ${scopeLabel} subscription to "${sub.name}"`,
            summary: `Rule "${rawInc}" does not exist in hub "${sub.name}"${hint ? ` (closest match: "${hint}")` : ''}.`,
            scope: scope === 'global' ? 'global' : 'project',
            targetPath: cfgFile,
            autoFixable: false,
            estimatedBytesSaved: 0,
            estimatedTokensSaved: 0,
            applySpec: null,
          });
        }
      }
    }

    // Check if hub subscription has upstream updates ready to pull
    const hubCheck = pullHubRules({ repoRoot, scope, check: true, env });
    // A completed check returns ok:false for ordinary drift. Conflict and
    // resolution failures never include the completed check's sync field.
    if ('sync' in hubCheck && !hubCheck.inSync && !hubCheck.errors.length && !hubCheck.conflicts.length) {
      actions.push({
        id: buildActionId('hubs', 'pull_updates', `${scope}:${repoRoot || 'global'}`),
        domain: 'hubs',
        code: 'hub_updates_available',
        severity: 'warning',
        risk: 'low',
        confidence: 'high',
        title: `Pull upstream hub updates into ${scopeLabel}`,
        summary: `Subscribed hub(s) have ${hubCheck.added.length} added, ${hubCheck.updated.length} updated, and ${hubCheck.pruned.length} pruned rule(s).`,
        scope: scope === 'global' ? 'global' : 'project',
        targetPath: cfgFile,
        autoFixable: true,
        estimatedBytesSaved: 0,
        estimatedTokensSaved: 0,
        applySpec: {
          kind: 'pull_hub_updates',
          scope,
          repoRoot: repoRoot || null,
        },
      });
    }
  };

  if (targets.includeGlobal && gLoaded.config.global.installed && !gLoaded.needsMigration) {
    inspectSubscriptions({
      scope: 'global',
      repoRoot: null,
      subs: gLoaded.config.global.hubs || [],
      cfgFile: globalConfigPath(env),
    });
  }

  for (const repoRoot of targets.projects) {
    const pLoaded = loadConfig(repoRoot);
    if (!pLoaded.exists || pLoaded.needsMigration) continue;
    inspectSubscriptions({
      scope: 'project',
      repoRoot,
      subs: pLoaded.config.hubs || [],
      cfgFile: configPath(repoRoot),
    });
  }

  // 3. Cross-hub rule duplication without inheritance (`extends`)
  const hubEntries=[...localHubData.values()].map(hub=>{
    const indexed=hub.rules.map(rule=>{
      const norm=normalizeRuleText(rule.body);
      return {rule,norm,hash:sha256Text(norm)};
    }).filter(entry=>entry.norm);
    return {...hub,indexed,byHash:new Map(indexed.map(entry=>[entry.hash,entry]))};
  });
  let crossHubDuplicatePairs=0;
  /** @type {Map<string,Set<string>>} */
  const ancestors=new Map();
  /** @param {string} name @returns {Set<string>} */
  function parents(name){
    const cached=ancestors.get(name);
    if(cached) return cached;
    /** @type {Set<string>} */
    const found=new Set();
    const pending=[name];
    while(pending.length){
      const current=pending.pop();
      if(current===undefined) break;
      for(const ext of localHubData.get(current)?.manifest.extends ?? []){
        if(found.has(ext.name)) continue;
        found.add(ext.name);
        pending.push(ext.name);
      }
    }
    ancestors.set(name,found);
    return found;
  }

  for (let i = 0; i < hubEntries.length; i += 1) {
    for (let j = i + 1; j < hubEntries.length; j += 1) {
      const hubA = hubEntries[i];
      const hubB = hubEntries[j];
      if(!hubA || !hubB) continue;
      const nameA = hubA.target.name;
      const nameB = hubB.target.name;
      if (parents(nameA).has(nameB) || parents(nameB).has(nameA)) continue;

      const exactMatches = [];
      const nearMatches = [];
      let duplicateBytes = 0;

      const mapA=hubA.byHash;
      for(const {rule:rB,norm:normB,hash:hashB} of hubB.indexed){
        const rA=mapA.get(hashB)?.rule;
        if(rA){
          const bytes = Buffer.byteLength(normB, 'utf8');
          exactMatches.push({ ruleA: rA.relPath, ruleB: rB.relPath, bytes });
          duplicateBytes += bytes;
        } else {
          for (const { rule: rA, norm: normA } of mapA.values()) {
            const sim = similarity(normA, normB);
            if (sim >= 0.72) {
              const bytes = Math.min(Buffer.byteLength(normA, 'utf8'), Buffer.byteLength(normB, 'utf8'));
              nearMatches.push({ ruleA: rA.relPath, ruleB: rB.relPath, sim, bytes });
              duplicateBytes += Math.round(bytes * sim);
            }
          }
        }
      }

      if (exactMatches.length > 0 || nearMatches.length >= 2) {
        crossHubDuplicatePairs += 1;
        // Suggest larger/more-specialized hub extending smaller/base hub
        const [parentHub, childHub] =
          hubA.rules.length <= hubB.rules.length ? [hubA, hubB] : [hubB, hubA];
        const summaryParts = [
          exactMatches.length > 0 ? `${exactMatches.length} identical rule(s)` : null,
          nearMatches.length > 0 ? `${nearMatches.length} near-identical rule(s)` : null,
        ].filter(Boolean);

        actions.push({
          id: buildActionId('hubs', 'cross_hub_overlap', `${nameA}:${nameB}`),
          domain: 'hubs',
          code: 'cross_hub_duplicate_rules',
          severity: 'warning',
          risk: 'medium',
          confidence: 'high',
          title: `Hubs "${nameA}" and "${nameB}" share ${summaryParts.join(' and ')} without inheritance`,
          summary: `"${childHub.target.name}" and "${parentHub.target.name}" duplicate ${duplicateBytes} B of rules without an "extends" relationship. Configure "${childHub.target.name}" to extend "${parentHub.target.name}" (or extract a shared base hub) to eliminate drift.`,
          scope: 'hub',
          targetPath: childHub.target.dir,
          autoFixable: Boolean(childHub.target.dir && parentHub.target.dir),
          estimatedBytesSaved: duplicateBytes,
          estimatedTokensSaved: estimateTokens(duplicateBytes),
          applySpec:
            childHub.target.dir && parentHub.target.dir
              ? {
                  kind: 'refactor_hub_inheritance',
                  scope: 'hub',
                  hubDir: childHub.target.dir,
                  hubName: childHub.target.name,
                  payload: {
                    childHubDir: childHub.target.dir,
                    parentHubDir: parentHub.target.dir,
                    childHubName: childHub.target.name,
                    parentHubName: parentHub.target.name,
                  },
                }
              : null,
        });

        semanticPackets.push({
          id: buildPacketId('hubs', 'cross_hub_inheritance', `${nameA}:${nameB}`),
          domain: 'hubs',
          kind: 'hub_inheritance_refactor',
          title: `Refactor "${childHub.target.name}" to extend "${parentHub.target.name}"`,
          promptHint: `Hubs "${nameA}" (${hubA.rules.length} rules) and "${nameB}" (${hubB.rules.length} rules) share ${summaryParts.join(' and ')}. Propose running hub_extend so "${childHub.target.name}" inherits from "${parentHub.target.name}" (or a shared org-base hub), then remove redundant copies from "${childHub.target.name}".`,
          candidateFiles: [
            path.join(hubA.target.dir, 'rulebook-hub.json'),
            path.join(hubB.target.dir, 'rulebook-hub.json'),
          ],
          similarityScore: exactMatches.length > 0 ? 1 : nearMatches[0]?.sim ?? null,
          estimatedTokensAtStake: estimateTokens(duplicateBytes),
          excerpts: [
            ...exactMatches.slice(0, 5).map((m) => `Exact match: ${nameA}/${m.ruleA} == ${nameB}/${m.ruleB}`),
            ...nearMatches.slice(0, 5).map((m) => `Near match (${Math.round(m.sim * 100)}%): ${nameA}/${m.ruleA} ~ ${nameB}/${m.ruleB}`),
          ],
          suggestedTool: 'hub_extend',
          suggestedArgs: {
            action: 'add',
            hub_name: childHub.target.name,
            parent_name: parentHub.target.name,
          },
        });
      }
    }
  }

  // 4. Multi-repo local rule -> centralized hub promotion candidates (powered by machine registry + targets)
  const candidateProjects = [...new Set([...targets.projects, ...Object.keys(targets.registry.workspaces || {})])]
    .filter((p) => fs.existsSync(p) && loadConfig(p).exists);

  let promotionCandidateCount = 0;
  if (candidateProjects.length >= 2) {
    /** @type {Map<string, Array<{ repoRoot: string, rule: import("../config-contracts.mjs").CanonicalRule }>>} */
    const localRulesByHash = new Map();
    for (const proj of candidateProjects) {
      const localRules = loadCanonicalRules(proj).filter((r) => !isHubRuleRelPath(r.relPath));
      for (const r of localRules) {
        const norm = normalizeRuleText(r.body);
        // Skip untouched starter core.md boilerplate
        if (!norm || norm.includes('Add repository-wide invariants, build/test commands')) continue;
        const h = sha256Text(norm);
        if (!localRulesByHash.has(h)) localRulesByHash.set(h, []);
        localRulesByHash.get(h)?.push({ repoRoot: proj, rule: r });
      }
    }

    const targetProjectSet = new Set(targets.projects);
    for (const [hash, occurrences] of localRulesByHash.entries()) {
      const uniqueRepos = [...new Set(occurrences.map((o) => o.repoRoot))];
      if (uniqueRepos.length < 2) continue;
      // Only report if at least one occurrence belongs to the active optimization targets (or if global/hub mode)
      if (targets.projects.length > 0 && !uniqueRepos.some((r) => targetProjectSet.has(r))) continue;

      promotionCandidateCount += 1;
      const sample = occurrences[0];
      if(!sample) continue;
      const bytesPerCopy = Buffer.byteLength(sample.rule.body || '', 'utf8');
      const totalSaved = bytesPerCopy * (uniqueRepos.length - 1);
      const repoNames = uniqueRepos.map((r) => path.basename(r)).join(', ');
      const defaultHub = gLoaded.config.defaultHub || targets.hubs[0]?.name || null;

      actions.push({
        id: buildActionId('hubs', 'promote_shared_rule', hash),
        domain: 'hubs',
        code: 'multi_repo_hub_promotion_candidate',
        severity: 'info',
        risk: 'medium',
        confidence: 'high',
        title: `Promote local rule "${sample.rule.relPath}" shared across ${uniqueRepos.length} repositories to a hub`,
        summary: `Identical local rule "${sample.rule.relPath}" exists in [${repoNames}]. Promoting it to ${defaultHub ? `hub "${defaultHub}"` : 'a centralized hub'} eliminates ${uniqueRepos.length - 1} duplicate local copies.`,
        scope: 'hub',
        targetPath: sample.rule.absPath,
        autoFixable: false,
        estimatedBytesSaved: totalSaved,
        estimatedTokensSaved: 0,
        applySpec: null,
      });

      semanticPackets.push({
        id: buildPacketId('hubs', 'promote_to_hub', hash),
        domain: 'hubs',
        kind: 'promote_local_rule_to_hub',
        title: `Promote "${sample.rule.relPath}" (${repoNames}) into ${defaultHub || 'a centralized hub'}`,
        promptHint: `Local rule "${sample.rule.relPath}" is duplicated verbatim across [${repoNames}]. Ask the user which hub & pack it belongs in, then call hub_store with from_repo_rule and link_local: true.`,
        candidateFiles: occurrences.map((o) => o.rule.absPath),
        similarityScore: 1,
        estimatedTokensAtStake: estimateTokens(totalSaved),
        excerpts: [`Repos: ${repoNames} | Rule: ${sample.rule.relPath} (${bytesPerCopy} B)`],
        suggestedTool: 'hub_store',
        suggestedArgs: {
          ...(defaultHub ? { hub_name: defaultHub } : {}),
          repo_path: sample.repoRoot,
          from_repo_rule: sample.rule.relPath,
          link_local: true,
        },
      });
    }
  }

  const estimatedBytesSaved = actions.reduce((s, a) => s + a.estimatedBytesSaved, 0);
  const estimatedTokensSaved = actions.reduce((s, a) => s + a.estimatedTokensSaved, 0);

  return {
    domain: 'hubs',
    score: computeDomainScore(actions, semanticPackets),
    estimatedBytesSaved,
    estimatedTokensSaved,
    actions,
    semanticPackets,
    metrics: {
      knownHubCount: targets.hubs.length,
      localHubCount: localHubData.size,
      crossHubDuplicatePairs,
      promotionCandidateCount,
    },
  };
}
