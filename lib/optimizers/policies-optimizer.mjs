/** @import * as C from './contracts.mjs' */
// Domain optimizer: `optimize_policies`
// Analyzes canonical executable security policies (.rules/policies/*.json & ~/.config/rulebook/policies/*.json):
// - Duplicate policy rules within a file, across files, or duplicated across global & project scopes
// - Contradictory decisions on identical command/network patterns
// - Shadowed / unreachable command rules (where a shorter prefix with a stricter decision always wins)
// - Prose-to-policy graduation candidates (imperative CLI prohibitions in Markdown rules not yet enforced by policy-guard@1).

import path from 'node:path';
import { planProjections } from '../compiler.mjs';
import { loadConfig, loadGlobalConfig } from '../config.mjs';
import { planGlobalProjections } from '../global.mjs';
import {
  evaluateCommandAgainstPolicies,
  loadCanonicalPolicies,
  loadEffectivePolicies,
  matchPatternTokens,
  normalizeDecision,
  tokenizeCommand,
} from '../policy.mjs';
import { buildActionId, buildPacketId, computeDomainScore, estimateTokens } from './types.mjs';

const DECISION_RANK = Object.freeze({ allow: 1, prompt: 2, deny: 3 });

const KNOWN_CLI_BINARIES = new Set([
  'git',
  'rm',
  'sudo',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'bun',
  'node',
  'python',
  'python3',
  'pip',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'helm',
  'terraform',
  'wrangler',
  'cf',
  'gh',
  'curl',
  'wget',
  'chmod',
  'chown',
  'kill',
  'pkill',
  'ssh',
  'scp',
  'rsync',
  'aws',
  'gcloud',
  'az',
]);

/** @param {import('../policy-contracts.mjs').Rule} rule @returns {string} */
function rulePatternSignature(rule) {
  if (rule.kind === 'command') {
    return `command:${JSON.stringify(rule.pattern || [])}`;
  }
  if (rule.kind === 'network') {
    return `network:${String(rule.protocol || 'any').toLowerCase()}:${String(rule.host || '').toLowerCase()}`;
  }
  if (rule.kind === 'host_executable') {
    return `exec:${rule.name || ''}:${JSON.stringify([...(rule.paths || [])].sort())}`;
  }
  return `${rule.kind}:${JSON.stringify(rule)}`;
}

/** @param {import('../policy-contracts.mjs').Pattern} pattern @returns {string[]} */
function sampleArgvFromPattern(pattern) {
  return (pattern || []).map((tok) => (Array.isArray(tok) ? String(tok[0] ?? '') : tok === '*' ? '__any__' : String(tok)));
}

/** @param {import('../compiler-contracts.mjs').ResolvedRule[]} validRules @param {import('../policy-contracts.mjs').Policy[]} effectivePolicies */
function scanProseCommandProhibitions(validRules, effectivePolicies) {
  const candidates = [];
  const seenCommands = new Set();
  const prohibitionLineRe = /\b(?:never|do\s+not|don't|must\s+not|forbidden\s+to|prohibited\s+from)\b[^.\n]*`([^`\n]{4,100})`/gi;

  for (const rule of validRules) {
    const body = String(rule.body || '');
    let match;
    prohibitionLineRe.lastIndex = 0;
    while ((match = prohibitionLineRe.exec(body)) !== null) {
      const rawSnippet = (match[1] ?? '').trim();
      const tokens = tokenizeCommand(rawSnippet);
      if (tokens.length < 2 || !tokens[0]) continue;
      const bin = path.basename(tokens[0]);
      if (!KNOWN_CLI_BINARIES.has(bin)) continue;
      // Ignore placeholders like `<path>` in the leading 2 prefix tokens
      const prefix = [];
      for (const tok of tokens) {
        if (/^[<{[]/.test(tok) || tok === '...') break;
        prefix.push(tok);
        if (prefix.length >= 4) break;
      }
      if (prefix.length < 2) continue;

      const sig = prefix.join(' ');
      if (seenCommands.has(sig)) continue;
      seenCommands.add(sig);

      const checkRes = evaluateCommandAgainstPolicies(prefix.join(' '), effectivePolicies);
      if (checkRes.decision === 'deny' || checkRes.decision === 'prompt') continue;

      candidates.push({
        rule,
        lineContext: match[0].replace(/\s+/g, ' ').trim(),
        commandText: rawSnippet,
        suggestedPattern: prefix,
      });
    }
  }
  return candidates;
}

/**
 * Run executable policy optimization and prose-to-policy graduation analysis.
 *
 * @param {{
 *   targets: import('../registry.mjs').ResolvedOptimizationTargets,
 *   env?: NodeJS.ProcessEnv,
 * }} context
 * @returns {import('./types.mjs').DomainOptimizationResult}
 */
export function optimizePolicies({ targets, env = process.env }) {
  /** @type {import('./types.mjs').OptimizationAction[]} */
  const actions = [];
  /** @type {import('./types.mjs').SemanticReviewPacket[]} */
  const semanticPackets = [];

  const globalPolLoaded = loadCanonicalPolicies({ scope: 'global', env });
  const globalPolicies = globalPolLoaded.policies || [];
  let analyzedPolicyCount = 0;
  let proseCandidateCount = 0;

  // Map global policy rules by signature -> max decision rank
  /** @type {Map<string,C.DecisionEntry>} */
  const globalRuleDecisions = new Map();
  for (const pol of globalPolicies) {
    for (const r of pol.rules || []) {
      const sig = rulePatternSignature(r);
      const dec = normalizeDecision('decision' in r?r.decision:undefined) || 'allow';
      const prev = globalRuleDecisions.get(sig);
      if (!prev || DECISION_RANK[dec] > DECISION_RANK[prev.decision]) {
        globalRuleDecisions.set(sig, { decision: dec, policyId: pol.id });
      }
    }
  }

  /** @param {C.PolicySet} input */
  const analyzePolicySet = ({ scope, repoRoot, policies }) => {
    analyzedPolicyCount += policies.length;
    const scopeLabel = scope === 'global' ? 'global' : path.basename(repoRoot);
    /** @type {Map<string,C.DecisionEntry>} */
    const seenPatternDecisions = new Map(); // sig -> { decision, policyId, absPath }
    const commandRules = [];

    for (const pol of policies) {
      const seenInsideFile = new Set();
      let hasIntraFileDup = false;
      let hasGlobalRedundant = false;

      for (const r of pol.rules || []) {
        const sig = rulePatternSignature(r);
        const dec = normalizeDecision('decision' in r?r.decision:undefined) || 'allow';
        const fullSig = `${sig}::${dec}`;

        if (seenInsideFile.has(fullSig)) {
          hasIntraFileDup = true;
        }
        seenInsideFile.add(fullSig);

        if (scope === 'project' && !pol.locked && globalRuleDecisions.has(sig)) {
          const gEntry = globalRuleDecisions.get(sig);
          if (gEntry?.decision === dec) {
            hasGlobalRedundant = true;
          }
        }

        const prev = seenPatternDecisions.get(sig);
        if (prev) {
          if (prev.decision !== dec) {
            actions.push({
              id: buildActionId('policies', 'contradiction', `${scope}:${repoRoot || 'global'}:${pol.id}:${sig}`),
              domain: 'policies',
              code: 'contradictory_policy_rule',
              severity: 'warning',
              risk: 'medium',
              confidence: 'high',
              title: `Contradictory policy decisions for ${sig} in ${scopeLabel}`,
              summary: `Policy "${pol.id}" specifies "${dec}" while "${prev.policyId}" specifies "${prev.decision}" for the exact same pattern (${DECISION_RANK[dec] > DECISION_RANK[prev.decision] ? dec : prev.decision} will always win).`,
              scope,
              targetPath: pol.absPath || null,
              autoFixable: false,
              estimatedBytesSaved: 0,
              estimatedTokensSaved: 0,
              applySpec: null,
            });
          }
        } else {
          seenPatternDecisions.set(sig, { decision: dec, policyId: pol.id });
        }

        if (r.kind === 'command' && Array.isArray(r.pattern) && r.pattern.length > 0) {
          commandRules.push({ policy: pol, rule: r, decision: dec });
        }
      }

      if ((hasIntraFileDup || hasGlobalRedundant) && !pol.locked && pol.absPath) {
        actions.push({
          id: buildActionId('policies', 'dedupe_policy', `${scope}:${repoRoot || 'global'}:${pol.id}`),
          domain: 'policies',
          code: 'duplicate_policy_rule',
          severity: 'info',
          risk: 'low',
          confidence: 'high',
          title: `Deduplicate redundant rule entries in ${scopeLabel} policy "${pol.id}"`,
          summary: hasGlobalRedundant
            ? `Policy "${pol.id}" in ${scopeLabel} repeats rule(s) already enforced identically in global ~/.config/rulebook/policies/.`
            : `Policy "${pol.id}" contains duplicate rule entries.`,
          scope,
          targetPath: pol.absPath,
          autoFixable: hasIntraFileDup,
          estimatedBytesSaved: 120,
          estimatedTokensSaved: 0,
          applySpec: hasIntraFileDup
            ? {
                kind: 'dedupe_policy_file',
                scope,
                repoRoot: repoRoot || null,
                touchFiles: [pol.absPath],
                payload: { filePath: pol.absPath, policyId: pol.id },
              }
            : null,
        });
      }
    }

    // Shadowed command prefix rules (shorter prefix has >= decision rank than longer prefix)
    for (let i = 0; i < commandRules.length; i += 1) {
      for (let j = 0; j < commandRules.length; j += 1) {
        if (i === j) continue;
        const broader = commandRules[i];
        const narrower = commandRules[j];
        if(!broader || !narrower) continue;
        if (broader.rule.pattern.length >= narrower.rule.pattern.length) continue;
        const sample = sampleArgvFromPattern(narrower.rule.pattern);
        if (!matchPatternTokens(broader.rule.pattern, sample)) continue;
        if (DECISION_RANK[broader.decision] >= DECISION_RANK[narrower.decision]) {
          actions.push({
            id: buildActionId(
              'policies',
              'shadowed_rule',
              `${scope}:${repoRoot || 'global'}:${broader.policy.id}:${narrower.policy.id}:${JSON.stringify(narrower.rule.pattern)}`,
            ),
            domain: 'policies',
            code: 'shadowed_policy_rule',
            severity: 'warning',
            risk: 'medium',
            confidence: 'high',
            title: `Unreachable "${narrower.decision}" policy rule shadowed by broader "${broader.decision}" prefix`,
            summary: `Pattern ${JSON.stringify(narrower.rule.pattern)} (${narrower.decision} in "${narrower.policy.id}") is shadowed by shorter prefix ${JSON.stringify(broader.rule.pattern)} (${broader.decision} in "${broader.policy.id}") because strictness precedence (deny > prompt > allow) always selects "${broader.decision}".`,
            scope,
            targetPath: narrower.policy.absPath || null,
            autoFixable: false,
            estimatedBytesSaved: 0,
            estimatedTokensSaved: 0,
            applySpec: null,
          });
        }
      }
    }
  };

  if (targets.includeGlobal) {
    analyzePolicySet({ scope: 'global', repoRoot: null, policies: globalPolicies });
    const gLoaded = loadGlobalConfig(env);
    if (gLoaded.config.global.installed) {
      const gPlan = planGlobalProjections(env);
      const prose = scanProseCommandProhibitions(gPlan.validRules, globalPolicies);
      for (const cand of prose) {
        proseCandidateCount += 1;
        semanticPackets.push({
          id: buildPacketId('policies', 'prose_graduation', `global:${cand.rule.relPath}:${cand.suggestedPattern.join(' ')}`),
          domain: 'policies',
          kind: 'graduate_prose_to_policy',
          title: `Graduate prose guardrail \`${cand.suggestedPattern.join(' ')}\` to an executable policy`,
          promptHint: `Global rule "${cand.rule.relPath}" prohibits \`${cand.commandText}\` in prose ("${cand.lineContext}"), but no executable policy blocks it in PreToolUse / Codex Starlark. Ask the user if they want to enforce it deterministically via policy_manage.`,
          candidateFiles: [cand.rule.absPath],
          similarityScore: null,
          estimatedTokensAtStake: estimateTokens(cand.lineContext.length),
          excerpts: [cand.lineContext],
          suggestedTool: 'policy_manage',
          suggestedArgs: {
            action: 'upsert',
            scope: 'global',
            id: 'guardrails',
            rules: [
              {
                kind: 'command',
                pattern: cand.suggestedPattern,
                decision: 'forbidden',
                justification: cand.lineContext,
              },
            ],
          },
        });
      }
    }
  }

  for (const repoRoot of targets.projects) {
    const pLoaded = loadConfig(repoRoot);
    if (!pLoaded.exists) continue;
    const pPol = loadCanonicalPolicies({ scope: 'project', repoRoot, env }).policies || [];
    analyzePolicySet({ scope: 'project', repoRoot, policies: pPol });

    const effective = loadEffectivePolicies({ repoRoot, env }).policies || [];
    const pPlan = planProjections(repoRoot);
    const prose = scanProseCommandProhibitions(pPlan.validRules, effective);
    for (const cand of prose) {
      proseCandidateCount += 1;
      semanticPackets.push({
        id: buildPacketId('policies', 'prose_graduation', `${repoRoot}:${cand.rule.relPath}:${cand.suggestedPattern.join(' ')}`),
        domain: 'policies',
        kind: 'graduate_prose_to_policy',
        title: `Enforce \`${cand.suggestedPattern.join(' ')}\` in ${path.basename(repoRoot)} via executable policy`,
        promptHint: `Rule "${cand.rule.sourcePath}" states: "${cand.lineContext}", which is currently soft Markdown advice rather than a deterministic PreToolUse / Codex Starlark policy. Offer to add a forbidden/prompt rule via policy_manage.`,
        candidateFiles: [cand.rule.absPath],
        similarityScore: null,
        estimatedTokensAtStake: estimateTokens(cand.lineContext.length),
        excerpts: [cand.lineContext],
        suggestedTool: 'policy_manage',
        suggestedArgs: {
          action: 'upsert',
          scope: 'project',
          repo_path: repoRoot,
          id: 'guardrails',
          rules: [
            {
              kind: 'command',
              pattern: cand.suggestedPattern,
              decision: 'forbidden',
              justification: cand.lineContext,
            },
          ],
        },
      });
    }
  }

  const estimatedBytesSaved = actions.reduce((s, a) => s + a.estimatedBytesSaved, 0);
  const estimatedTokensSaved = actions.reduce((s, a) => s + a.estimatedTokensSaved, 0);

  return {
    domain: 'policies',
    score: computeDomainScore(actions, semanticPackets),
    estimatedBytesSaved,
    estimatedTokensSaved,
    actions,
    semanticPackets,
    metrics: {
      analyzedPolicyCount,
      proseCandidateCount,
    },
  };
}
