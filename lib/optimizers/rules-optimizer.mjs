/** @import * as C from './contracts.mjs' */
// Domain optimizer: `optimize_rules`
// Detects cross-scope & intra-scope duplicates, section-level overlap, near-duplicate rules,
// no-op hub overrides, dead/overbroad globs, oversized `always` rules, weak `on-demand` descriptions,
// and formatting drift (UTF-8 BOM / CRLF), producing deterministic fixes + semantic review packets.

import {LIFECYCLE_FIELDS} from '../governance.mjs';
import path from 'node:path';
import { planProjections } from '../compiler.mjs';
import {
  RULES_DIR_NAME,
  globalRulesDir,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  loadConfig,
  loadGlobalConfig,
} from '../config.mjs';
import { planGlobalProjections } from '../global.mjs';
import {
  buildActionId,
  buildPacketId,
  computeDomainScore,
  createSimilarityScorer,
  countFilesMatchingGlobs,
  estimateTokens,
  extractMarkdownSections,
  isOverbroadGlob,
  listRepoRelativeFiles,
  normalizeRuleText,
  sha256Text,
} from './types.mjs';

/** @param {import('../frontmatter-contracts.mjs').YamlValue} [a] @param {import('../frontmatter-contracts.mjs').YamlValue} [b] @returns {boolean} */
function samePaths(a = [], b = []) {
  const normA = [...new Set((Array.isArray(a)?a:[]).map(String))].sort();
  const normB = [...new Set((Array.isArray(b)?b:[]).map(String))].sort();
  if (normA.length !== normB.length) return false;
  return normA.every((val, i) => val === normB[i]);
}

/**
 * Body equality alone does not guarantee equivalent activation or dependencies.
 * @param {import('../compiler-contracts.mjs').ResolvedRule} left
 * @param {import('../compiler-contracts.mjs').ResolvedRule} right
 * @returns {boolean}
 */
function equivalentScope(left,right) {
  const a=left.frontmatter;
  const b=right.frontmatter;
  return a.mode===b.mode && (a.mode==='always' || a.description===b.description)
    && samePaths(a.paths,b.paths) && samePaths(a.harnesses,b.harnesses)
    && left.explicitId===right.explicitId && a.overrides===b.overrides
    && LIFECYCLE_FIELDS.every(field=>JSON.stringify(a[field])===JSON.stringify(b[field]));
}

/** @param {string} body @param {number} [maxChars] @returns {string} */
function summarizeExcerpt(body, maxChars = 220) {
  const flat = normalizeRuleText(body).replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars - 3)}...`;
}

/**
 * Run rule-level optimization analysis across global scope and resolved target projects.
 *
 * @param {{
 *   targets: import('../registry.mjs').ResolvedOptimizationTargets,
 *   env?: NodeJS.ProcessEnv,
 * }} context
 * @returns {import('./types.mjs').DomainOptimizationResult}
 */
export function optimizeRules({ targets, env = process.env }) {
  /** @type {import('./types.mjs').OptimizationAction[]} */
  const actions = [];
  const similarity=createSimilarityScorer();
  /** @type {import('./types.mjs').SemanticReviewPacket[]} */
  const semanticPackets = [];

  const globalLoaded = loadGlobalConfig(env);
  const globalPlan = globalLoaded.config.global.installed ? planGlobalProjections(env) : null;
  const globalValidRules = globalPlan ? globalPlan.validRules : [];
  const globalAllRules = globalPlan
    ? globalPlan.rules
    : loadCanonicalRulesFromDir(globalRulesDir(env), globalRulesDir(env));

  let analyzedRuleCount = 0;
  let duplicateRuleCount = 0;
  let deadGlobCount = 0;
  let oversizedAlwaysCount = 0;

  // Index global active rules by normalized bodyHash and by top-level H1/H2 section bodyHash
  /** @type {Map<string,import('../compiler-contracts.mjs').ResolvedRule>} */
  const globalByBodyHash = new Map();
  /** @type {Map<string,C.SectionHit>} */
  const globalSectionMap = new Map(); // sectionHash -> { rule, section }
  for (const gRule of globalValidRules) {
    const normBody = normalizeRuleText(gRule.body);
    if (!normBody) continue;
    const h = sha256Text(normBody);
    if (!globalByBodyHash.has(h)) globalByBodyHash.set(h, gRule);
    for (const sec of extractMarkdownSections(gRule.body)) {
      if (sec.bytes >= 180 && !globalSectionMap.has(sec.bodyHash)) {
        globalSectionMap.set(sec.bodyHash, { rule: gRule, section: sec });
      }
    }
  }

  // Helper to inspect intra-scope issues (duplicates, near-duplicates, formatting, overrides, descriptions, oversized)
  /** @param {C.RuleSet} input */
  const analyzeScopeRules = ({ scope, repoRoot, plan, allRules, repoFiles }) => {
    const validRules = plan.validRules;
    analyzedRuleCount += validRules.length;
    const scopeLabel = scope === 'global' ? 'global' : path.basename(repoRoot);

    // 1. Formatting hygiene (UTF-8 BOM or CRLF on non-hub local rules)
    for (const rule of allRules) {
      if (rule.fromHub) continue;
      const hasCrlf = /\r\n/.test(rule.raw);
      if (rule.hadBom || hasCrlf) {
        const key = `${scope}:${repoRoot || 'global'}:${rule.relPath}`;
        actions.push({
          id: buildActionId('rules', 'normalize_formatting', key),
          domain: 'rules',
          code: 'unnormalized_rule_formatting',
          severity: 'info',
          risk: 'low',
          confidence: 'high',
          title: `Normalize BOM/line-endings in ${rule.sourcePath}`,
          summary: `${rule.sourcePath} contains ${[rule.hadBom ? 'a UTF-8 BOM' : null, hasCrlf ? 'CRLF line endings' : null].filter(Boolean).join(' and ')}.`,
          scope,
          targetPath: rule.absPath,
          autoFixable: true,
          estimatedBytesSaved: (rule.hadBom ? 3 : 0) + (hasCrlf ? rule.lines : 0),
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'normalize_rule_file',
            scope,
            repoRoot: repoRoot || null,
            touchFiles: [rule.absPath],
            payload: { absPath: rule.absPath },
          },
        });
      }
    }

    // 2. No-op local hub overrides (local rule overrides a hub rule with identical body, mode & paths)
    const rawByRel = new Map(allRules.map((r) => [r.relPath, r]));
    const bySource=new Map(allRules.map(rule=>[rule.sourcePath,rule]));
    for (const ov of plan.overrides) {
      const winner = bySource.get(ov.by);
      const loser = bySource.get(ov.overridden) || rawByRel.get(ov.overridden);
      if (!winner || !loser || winner.fromHub || winner.locked) continue;
      if (
        normalizeRuleText(winner.body) === normalizeRuleText(loser.body) &&
        winner.frontmatter.mode === loser.frontmatter.mode &&
        samePaths(winner.frontmatter.paths, loser.frontmatter.paths) &&
        samePaths(winner.frontmatter.harnesses, loser.frontmatter.harnesses) &&
        winner.frontmatter.description === loser.frontmatter.description &&
        winner.frontmatter.priority === loser.frontmatter.priority &&
        winner.explicitId === loser.explicitId &&
        LIFECYCLE_FIELDS.every(field=>JSON.stringify(winner.frontmatter[field])===JSON.stringify(loser.frontmatter[field]))
      ) {
        const bytes = Buffer.byteLength(winner.raw, 'utf8');
        actions.push({
          id: buildActionId('rules', 'noop_override', `${scope}:${repoRoot || 'global'}:${winner.relPath}`),
          domain: 'rules',
          code: 'noop_hub_override',
          severity: 'warning',
          risk: 'low',
          confidence: 'high',
          title: `Remove redundant no-op override ${winner.sourcePath}`,
          summary: `${winner.sourcePath} overrides "${ov.overridden}" with identical content, mode, and paths.`,
          scope,
          targetPath: winner.absPath,
          autoFixable: true,
          estimatedBytesSaved: bytes,
          estimatedTokensSaved: 0,
          applySpec: {
            kind: 'remove_canonical_rule',
            scope,
            repoRoot: repoRoot || null,
            touchFiles: [winner.absPath],
            payload: { relPath: winner.relPath },
          },
        });
      }
    }

    // 3. Intra-scope exact duplicates & near-duplicates
    /** @type {Map<string,import('../compiler-contracts.mjs').ResolvedRule>} */
    const seenBodyMap=new Map();
    const indexed=validRules.map(rule=>{
      const norm=normalizeRuleText(rule.body);
      return {rule,norm,hash:sha256Text(norm)};
    });
    for(const [i,{rule:ruleA,norm:normA,hash:hashA}] of indexed.entries()){
      if(!normA) continue;
      const first=seenBodyMap.get(hashA);
      if(first){
        duplicateRuleCount += 1;
        // Prefer removing non-hub unlocked duplicate
        const removable = !equivalentScope(first,ruleA) ? null : !ruleA.fromHub && !ruleA.locked ? ruleA : !first.fromHub && !first.locked ? first : null;
        const kept = removable === first ? ruleA : first;
        const dupBytes = Buffer.byteLength(normA, 'utf8');
        const dupTokens = (removable || ruleA).frontmatter.mode === 'always' ? estimateTokens(dupBytes) : 0;
        actions.push({
          id: buildActionId('rules', 'intra_duplicate', `${scope}:${repoRoot || 'global'}:${first.relPath}:${ruleA.relPath}`),
          domain: 'rules',
          code: 'intra_scope_duplicate_rule',
          severity: 'warning',
          risk: removable ? 'low' : 'medium',
          confidence: 'high',
          title: `Deduplicate identical rules in ${scopeLabel} (${ruleA.relPath} == ${first.relPath})`,
          summary: `"${ruleA.sourcePath}" and "${first.sourcePath}" have identical rule bodies in ${scopeLabel} scope.`,
          scope,
          targetPath: (removable || ruleA).absPath,
          autoFixable: Boolean(removable),
          estimatedBytesSaved: dupBytes,
          estimatedTokensSaved: dupTokens,
          applySpec: removable
            ? {
                kind: 'remove_canonical_rule',
                scope,
                repoRoot: repoRoot || null,
                touchFiles: [removable.absPath],
                payload: { relPath: removable.relPath, keptSource: kept.sourcePath },
              }
            : null,
        });
        continue;
      }
      seenBodyMap.set(hashA, ruleA);

      for (let j = i + 1; j < validRules.length; j += 1) {
        const other=indexed[j];
        if(!other?.norm || other.hash===hashA) continue;
        const {rule:ruleB,norm:normB}=other;
        const sim = similarity(normA, normB);
        if (sim >= 0.55) {
          const smallerBytes = Math.min(Buffer.byteLength(normA, 'utf8'), Buffer.byteLength(normB, 'utf8'));
          const tokensAtStake = estimateTokens(Math.round(smallerBytes * sim));
          semanticPackets.push({
            id: buildPacketId('rules', 'near_duplicate', `${scope}:${repoRoot || 'global'}:${ruleA.relPath}:${ruleB.relPath}`),
            domain: 'rules',
            kind: 'near_duplicate_rules',
            title: `Consolidate overlapping rules (${Math.round(sim * 100)}% overlap): ${ruleA.relPath} & ${ruleB.relPath}`,
            promptHint: `Compare "${ruleA.sourcePath}" and "${ruleB.sourcePath}" in ${scopeLabel} scope (${Math.round(sim * 100)}% 3-gram overlap). Merge shared guidance into one canonical rule and remove or narrow the redundant file.`,
            candidateFiles: [ruleA.absPath, ruleB.absPath],
            similarityScore: sim,
            estimatedTokensAtStake: tokensAtStake,
            excerpts: [
              `${ruleA.sourcePath}: ${summarizeExcerpt(ruleA.body)}`,
              `${ruleB.sourcePath}: ${summarizeExcerpt(ruleB.body)}`,
            ],
            suggestedTool: 'rules_upsert',
            suggestedArgs: { scope, ...(repoRoot ? { repo_path: repoRoot } : {}) },
          });
        }
      }
    }

    // 3b. Intra-scope identical `#` / `##` section blocks shared across >=2 local non-hub rules
    /** @type {Map<string,C.SectionHit[]>} */
    const sectionOccurrences = new Map(); // sectionBodyHash -> Array<{ rule, section }>
    for (const rule of validRules) {
      if (rule.fromHub || rule.locked) continue;
      for (const sec of extractMarkdownSections(rule.body)) {
        if (sec.bytes < 240) continue;
        if (!sectionOccurrences.has(sec.bodyHash)) sectionOccurrences.set(sec.bodyHash, []);
        const list = sectionOccurrences.get(sec.bodyHash);
        if (list && !list.some((item) => item.rule.relPath === rule.relPath)) {
          list.push({ rule, section: sec });
        }
      }
    }
    const reserved=new Set(allRules.map(rule=>rule.relPath));
    for (const [secHash, hits] of sectionOccurrences.entries()) {
      if (hits.length < 2 || !hits[0]) continue;
      // Skip if the two files were already flagged as 100% whole-file identical
      const distinctBodies = new Set(hits.map((h) => sha256Text(normalizeRuleText(h.rule.body))));
      if (distinctBodies.size < 2) continue;

      duplicateRuleCount += 1;
      const sampleSec = hits[0].section;
      const savedBytes = sampleSec.bytes * (hits.length - 1);
      /** @type {string[]} */
      const unionHarnesses = [];
      let anyUnrestrictedHarness = false;
      for (const h of hits) {
        const hs = h.rule.frontmatter.harnesses;
        if (!Array.isArray(hs) || hs.length === 0) {
          anyUnrestrictedHarness = true;
        } else {
          for (const name of hs) {
            if (!unionHarnesses.includes(name)) unionHarnesses.push(name);
          }
        }
      }
      const targetHarnesses = anyUnrestrictedHarness ? [] : unionHarnesses;
      const markerMatch = sampleSec.rawBlock.match(/^<!--\s*([A-Z0-9_]+)_START\s*-->/i);
      const baseSlug = markerMatch?.[1]
        ? markerMatch[1].toLowerCase().replace(/_/g, '-')
        : sampleSec.slug || 'shared-section';
      let sharedRuleName = `${baseSlug}.md`;
      for(let n=2;reserved.has(sharedRuleName);n++) sharedRuleName=`${baseSlug}-${n}.md`;
      reserved.add(sharedRuleName);
      const extractable=hits.every(({rule})=>rule.frontmatter.mode==='always'
        && !rule.hasExplicitId && !rule.frontmatter.overrides
        && LIFECYCLE_FIELDS.every(field=>rule.frontmatter[field]===undefined));
      const fileNames = hits.map((h) => h.rule.relPath).join(', ');

      actions.push({
        id: buildActionId('rules', 'intra_shared_section', `${scope}:${repoRoot || 'global'}:${secHash}`),
        domain: 'rules',
        code: 'intra_scope_duplicate_sections',
        severity: 'warning',
        risk: 'medium',
        confidence: 'high',
        title: `Extract duplicated section "${sampleSec.heading}" shared across [${fileNames}] in ${scopeLabel}`,
        summary: `Section "${sampleSec.heading}" (${sampleSec.bytes} B) is duplicated verbatim across [${fileNames}] in ${scopeLabel} scope.`,
        scope,
        targetPath: hits[0].rule.absPath,
        autoFixable: extractable,
        estimatedBytesSaved: savedBytes,
        estimatedTokensSaved: 0,
        applySpec: extractable ? {
          kind: 'extract_shared_section',
          scope,
          repoRoot: repoRoot || null,
          touchFiles: hits.map((h) => h.rule.absPath),
          payload: {
            sharedRuleName,
            heading: sampleSec.heading,
            sectionBodyHash: secHash,
            sharedBlock: sampleSec.rawBlock,
            mode: hits[0].rule.frontmatter.mode || 'always',
            priority: Math.min(...hits.map((h) => h.rule.frontmatter.priority ?? 20)),
            harnesses: targetHarnesses,
            sourceFiles: hits.map((h) => ({ relPath: h.rule.relPath, absPath: h.rule.absPath })),
          },
        } : null,
      });
    }

    // 4. Per-rule checks: dead globs, overbroad globs, weak on-demand descriptions, oversized `always` rules
    for (const rule of validRules) {
      const mode = rule.frontmatter.mode;
      const bodyBytes = Buffer.byteLength(rule.body || '', 'utf8');
      const bodyLines = rule.body ? rule.body.split(/\r?\n/).length : 0;

      if (mode === 'glob' && Array.isArray(rule.frontmatter.paths) && rule.frontmatter.paths.length > 0) {
        if (rule.frontmatter.paths.some(isOverbroadGlob)) {
          actions.push({
            id: buildActionId('rules', 'overbroad_glob', `${scope}:${repoRoot || 'global'}:${rule.relPath}`),
            domain: 'rules',
            code: 'overbroad_glob_rule',
            severity: 'warning',
            risk: 'medium',
            confidence: 'high',
            title: `Tighten over-broad glob in ${rule.sourcePath}`,
            summary: `${rule.sourcePath} uses "${rule.frontmatter.paths.join(', ')}" in mode: glob, matching every file like mode: always. Narrow paths or switch explicitly to mode: always.`,
            scope,
            targetPath: rule.absPath,
            autoFixable: false,
            estimatedBytesSaved: 0,
            estimatedTokensSaved: 0,
            applySpec: null,
          });
        } else if (scope === 'project' && repoFiles && repoFiles.length > 0) {
          const matchCount = countFilesMatchingGlobs(repoFiles, rule.frontmatter.paths.map(String));
          if (matchCount === 0) {
            deadGlobCount += 1;
            const code = rule.fromHub ? 'unused_hub_glob_in_repo' : 'local_dead_glob';
            actions.push({
              id: buildActionId('rules', code, `${repoRoot}:${rule.relPath}`),
              domain: 'rules',
              code,
              severity: rule.fromHub ? 'info' : 'warning',
              risk: 'medium',
              confidence: 'high',
              title: rule.fromHub
                ? `Subscribed hub glob rule ${rule.relPath} matches 0 files in ${scopeLabel}`
                : `Dead glob rule ${rule.sourcePath} matches 0 files in ${scopeLabel}`,
              summary: rule.fromHub
                ? `${rule.sourcePath} (${rule.frontmatter.paths.join(', ')}) matches 0 files in ${scopeLabel}. Consider excluding it in .rules/config.json if this stack is unused (saves Codex index tokens).`
                : `${rule.sourcePath} (${rule.frontmatter.paths.join(', ')}) matches 0 files in ${scopeLabel}. Update stale paths, switch to mode: on-demand, or remove the rule.`,
              scope: 'project',
              targetPath: rule.absPath,
              autoFixable: false,
              estimatedBytesSaved: rule.fromHub ? 120 : bodyBytes,
              estimatedTokensSaved: rule.fromHub ? 30 : estimateTokens(bodyBytes),
              applySpec: null,
            });
          }
        }
      }

      if ((mode === 'on-demand' || mode === 'manual') && String(rule.frontmatter.description || '').trim().length < 20) {
        actions.push({
          id: buildActionId('rules', 'weak_description', `${scope}:${repoRoot || 'global'}:${rule.relPath}`),
          domain: 'rules',
          code: 'weak_on_demand_description',
          severity: 'warning',
          risk: 'low',
          confidence: 'high',
          title: `Expand trigger description on ${mode} rule ${rule.sourcePath}`,
          summary: `${rule.sourcePath} has a short description ("${rule.frontmatter.description || ''}"). Harnesses rely on descriptive trigger summaries to activate ${mode} rules accurately.`,
          scope,
          targetPath: rule.absPath,
          autoFixable: false,
          estimatedBytesSaved: 0,
          estimatedTokensSaved: 0,
          applySpec: null,
        });
      }

      if (mode === 'always' && (bodyLines > 90 || bodyBytes > 5000)) {
        oversizedAlwaysCount += 1;
        const potentialSavedBytes = Math.round(bodyBytes * 0.6);
        semanticPackets.push({
          id: buildPacketId('rules', 'oversized_always', `${scope}:${repoRoot || 'global'}:${rule.relPath}`),
          domain: 'rules',
          kind: 'oversized_always_rule',
          title: `Slim or split large always-on rule ${rule.sourcePath} (${bodyLines} lines, ${bodyBytes} B)`,
          promptHint: `"${rule.sourcePath}" injects ${bodyLines} lines (~${estimateTokens(bodyBytes)} tokens) into every prompt across all harnesses. Review whether domain-specific sections can move to mode: glob / mode: on-demand, or multi-step workflows to a Skill.`,
          candidateFiles: [rule.absPath],
          similarityScore: null,
          estimatedTokensAtStake: estimateTokens(potentialSavedBytes),
          excerpts: [summarizeExcerpt(rule.body, 280)],
          suggestedTool: 'rules_upsert',
          suggestedArgs: { scope, ...(repoRoot ? { repo_path: repoRoot } : {}), name: rule.relPath },
        });
      }
    }
  };

  if (targets.includeGlobal && globalPlan) {
    analyzeScopeRules({
      scope: 'global',
      repoRoot: null,
      plan: globalPlan,
      allRules: globalAllRules,
      repoFiles: null,
    });
  }

  for (const repoRoot of targets.projects) {
    const cfgLoaded = loadConfig(repoRoot);
    if (!cfgLoaded.exists) continue;
    const projPlan = planProjections(repoRoot);
    const allProjRules = loadCanonicalRules(repoRoot);
    const repoFiles = listRepoRelativeFiles(repoRoot);

    analyzeScopeRules({
      scope: 'project',
      repoRoot,
      plan: projPlan,
      allRules: allProjRules,
      repoFiles,
    });

    // 5. Cross-scope duplication (`global` <-> `project` active rules!)
    if (globalValidRules.length > 0) {
      for (const pRule of projPlan.validRules) {
        const normP = normalizeRuleText(pRule.body);
        if (!normP) continue;
        const hashP = sha256Text(normP);

        // 5a. Exact whole-rule duplicate between global & project
        const gRule = globalByBodyHash.get(hashP);
        if (gRule) {
          duplicateRuleCount += 1;
          const dupBytes = Buffer.byteLength(normP, 'utf8');
          const dupTokens =
            gRule.frontmatter.mode === 'always' || pRule.frontmatter.mode === 'always'
              ? estimateTokens(dupBytes)
              : 0;

          // Decide safe auto-fix:
          // - If project copy is an unlocked local rule, removing the project duplicate keeps global coverage everywhere.
          // - If project copy is from a subscribed hub and global copy is an unlocked local rule, removing global duplicate
          //   OR excluding the hub rule depends on whether user wants it globally; if project rule is local, auto-fix is safe!
          const compatible=equivalentScope(pRule,gRule);
          const projectLocalRemovable = compatible && !pRule.fromHub && !pRule.locked;
          const canExcludeInProjectHub =
            compatible && pRule.fromHub && Boolean(pRule.hubName) && (!pRule.locked || gRule.locked === true);
          const directSubName =
            projPlan.config.hubs.find((h) => h && h.enabled !== false && h.name === pRule.hubName)?.name ||
            projPlan.config.hubs.find((h) => h && h.enabled !== false)?.name ||
            pRule.hubName;
          actions.push({
            id: buildActionId('rules', 'cross_scope_dup', `${repoRoot}:${pRule.relPath}:${gRule.relPath}`),
            domain: 'rules',
            code: 'cross_scope_duplicate_rule',
            severity: 'warning',
            risk: projectLocalRemovable ? 'low' : 'medium',
            confidence: 'high',
            title: `Duplicate rule loaded in both global and ${path.basename(repoRoot)} (${pRule.relPath})`,
            summary: `Project rule "${pRule.sourcePath}" is identical to global rule "~/.config/rulebook/rules/${gRule.relPath}", double-loading ${dupBytes} B (~${dupTokens} tokens) in every session.`,
            scope: 'cross-scope',
            targetPath: pRule.absPath,
            autoFixable: projectLocalRemovable || canExcludeInProjectHub,
            estimatedBytesSaved: dupBytes,
            estimatedTokensSaved: dupTokens,
            applySpec: projectLocalRemovable
              ? {
                  kind: 'remove_canonical_rule',
                  scope: 'project',
                  repoRoot,
                  touchFiles: [pRule.absPath],
                  payload: { relPath: pRule.relPath, keptSource: `global:${gRule.relPath}` },
                }
              : canExcludeInProjectHub && directSubName
                ? {
                    kind: 'exclude_hub_rule_in_subscription',
                    scope: 'project',
                    repoRoot,
                    hubName: directSubName,
                    touchFiles: [path.join(repoRoot, RULES_DIR_NAME, 'config.json')],
                    payload: {
                      hubName: directSubName,
                      ruleRelInHub:
                        directSubName === pRule.hubName
                          ? pRule.relPath.replace(/^hub\/[^/]+\//, '')
                          : `${pRule.hubName}/${pRule.relPath.replace(/^hub\/[^/]+\//, '')}`,
                    },
                  }
                : null,
          });
          continue;
        }

        // 5b. Section-level duplicate across global & project (e.g., global rule shares `# Strict Typing...` with a multi-section hub/project rule)
        const pSections = extractMarkdownSections(pRule.body);
        const sharedSections = [];
        for (const sec of pSections) {
          const shared=globalSectionMap.get(sec.bodyHash);
          if (sec.bytes >= 180 && shared) {
            sharedSections.push({
              heading: sec.heading,
              bytes: sec.bytes,
              globalRule: shared.rule,
            });
          }
        }
        if (sharedSections.length > 0) {
          duplicateRuleCount += 1;
          const dupBytes = sharedSections.reduce((sum, s) => sum + s.bytes, 0);
          const dupTokens = estimateTokens(dupBytes);
          const gSources = [...new Set(sharedSections.map((s) => s.globalRule.relPath))];
          const headingsList = sharedSections.map((s) => `"${s.heading}"`).join(', ');

          actions.push({
            id: buildActionId('rules', 'cross_scope_section_dup', `${repoRoot}:${pRule.relPath}:${gSources.join(',')}`),
            domain: 'rules',
            code: 'cross_scope_duplicate_sections',
            severity: 'warning',
            risk: 'medium',
            confidence: 'high',
            title: `Duplicate section(s) ${headingsList} loaded in both global and ${path.basename(repoRoot)}`,
            summary: `Section(s) ${headingsList} appear verbatim in both global rules (${gSources.join(', ')}) and project "${pRule.sourcePath}", wasting ${dupBytes} B (~${dupTokens} always-on tokens) per turn.`,
            scope: 'cross-scope',
            targetPath: pRule.absPath,
            autoFixable: false,
            estimatedBytesSaved: dupBytes,
            estimatedTokensSaved: dupTokens,
            applySpec: null,
          });

          semanticPackets.push({
            id: buildPacketId('rules', 'cross_scope_section_dup', `${repoRoot}:${pRule.relPath}`),
            domain: 'rules',
            kind: 'cross_scope_duplicate_sections',
            title: `Eliminate double-loaded section(s) ${headingsList} across global & project`,
            promptHint: `Section(s) ${headingsList} (~${dupTokens} tokens) are injected twice: once from global "~/.config/rulebook/rules/${gSources[0]}" and once from "${pRule.sourcePath}" in ${path.basename(repoRoot)}. Decide whether those invariants belong purely in global scope (remove from hub/project) or purely in the shared hub (remove from global personal rules so non-hub repos stay clean).`,
            candidateFiles: [
              ...sharedSections.map((s) => s.globalRule.absPath),
              pRule.absPath,
            ],
            similarityScore: 1,
            estimatedTokensAtStake: dupTokens,
            excerpts: sharedSections.map((s) => `Shared heading "# ${s.heading}" (${s.bytes} B)`),
            suggestedTool: 'rules_remove',
            suggestedArgs: { scope: 'global', ...(gSources[0]?{name:gSources[0]}:{}) },
          });
        }
      }
    }

    // 6. Aggregate `AGENTS.md` budget pressure check
    const agentsMd = projPlan.projections.get('AGENTS.md')?.content || '';
    const agentsBytes = Buffer.byteLength(agentsMd, 'utf8');
    const agentsLines = agentsMd ? agentsMd.split(/\r?\n/).length : 0;
    const budgets = projPlan.config.budgets;
    if (
      agentsBytes > Math.floor(budgets.agentsMdMaxBytes * 0.75) ||
      agentsLines > Math.floor(budgets.claudeRecommendedLines * 0.85)
    ) {
      actions.push({
        id: buildActionId('rules', 'budget_pressure', repoRoot),
        domain: 'rules',
        code: 'always_budget_pressure',
        severity: agentsBytes > budgets.agentsMdMaxBytes || agentsLines > budgets.claudeRecommendedLines ? 'warning' : 'info',
        risk: 'medium',
        confidence: 'high',
        title: `Reduce always-on AGENTS.md footprint in ${path.basename(repoRoot)} (${agentsLines} lines, ${agentsBytes} B)`,
        summary: `Compiled AGENTS.md is ${agentsLines} lines / ${agentsBytes} B (Claude target: <${budgets.claudeRecommendedLines} lines, Antigravity cap: ${budgets.agentsMdMaxBytes} B). Move path-specific sections to mode: glob or topic guidance to mode: on-demand.`,
        scope: 'project',
        targetPath: path.join(repoRoot, 'AGENTS.md'),
        autoFixable: false,
        estimatedBytesSaved: Math.max(0, agentsBytes - Math.floor(budgets.agentsMdMaxBytes * 0.5)),
        estimatedTokensSaved: estimateTokens(Math.max(0, agentsBytes - Math.floor(budgets.agentsMdMaxBytes * 0.5))),
        applySpec: null,
      });
    }
  }

  const estimatedBytesSaved = actions.reduce((s, a) => s + a.estimatedBytesSaved, 0);
  const estimatedTokensSaved = actions.reduce((s, a) => s + a.estimatedTokensSaved, 0);

  return {
    domain: 'rules',
    score: computeDomainScore(actions, semanticPackets),
    estimatedBytesSaved,
    estimatedTokensSaved,
    actions,
    semanticPackets,
    metrics: {
      analyzedRuleCount,
      duplicateRuleCount,
      deadGlobCount,
      oversizedAlwaysCount,
    },
  };
}
