// Structured Conflict Interview Engine (`lib/optimizers/interview.mjs`).
// Converts ambiguous / multi-direction optimization findings and write-time conflicts into
// strongly typed `OptimizationQuestion` descriptors ready for harness interview tools
// (`AskUserQuestion` in Claude Code, `ask_question` in Antigravity, or interactive CLI/chat prompts).

import path from 'node:path';
/** @import { InterviewInput, InterviewCall } from './contracts.mjs' */
import { buildPacketId } from './types.mjs';

/**
 * @typedef {object} OptimizationQuestionOption
 * @property {string} id
 * @property {string} label
 * @property {string} rationale
 * @property {string[]} [actionIds]
 * @property {InterviewCall | null} [toolCall]
 */

/**
 * @typedef {object} OptimizationQuestion
 * @property {string} id
 * @property {'rules' | 'storage' | 'hubs' | 'policies'} domain
 * @property {string} conflictCode
 * @property {string} question
 * @property {boolean} isMultiSelect
 * @property {OptimizationQuestionOption[]} options
 */

/**
 * Build structured user-interview questions for every conflicted or architectural decision
 * in an `optimizeAll` report (while leaving unambiguous low-risk Quick Wins for automatic execution).
 *
 * @param {InterviewInput} reportInput
 * @returns {OptimizationQuestion[]}
 */
export function buildOptimizationQuestions({ actions = [], semanticPackets = [] }) {
  /** @type {OptimizationQuestion[]} */
  const questions = [];

  // 1. Global hub pack-in-include / global hub scope ambiguity
  for (const act of actions.filter((a) => a.code === 'hub_pack_in_include' && a.scope === 'global')) {
    const data = act.applySpec?.payload;
    const payload = data && 'hubName' in data ? data : undefined;
    const hubName = String(payload?.hubName || 'hub');
    const packName = String(payload?.packName || 'base');
    const availablePacks = Array.isArray(payload?.availablePacks) ? payload?.availablePacks : [];
    const baselinePack =
      availablePacks.find((p) => p === 'engineering-standards') ||
      availablePacks.find((p) => p === 'base') ||
      null;

    /** @type {OptimizationQuestionOption[]} */
    const options = [];
    if (baselinePack && baselinePack !== packName) {
      options.push({
        id: 'use-baseline-pack-globally',
        label: `(Recommended) Subscribe global to "${baselinePack}" pack instead of "${packName}"`,
        rationale: `Keeps universal baseline invariants across all non-hub repos without polluting non-plugin workspaces or double-loading all "${packName}" rules.`,
        toolCall: {
          tool: 'hub_subscribe',
          arguments: {
            scope: 'global',
            hub_name: hubName,
            packs: [baselinePack],
            include: [],
            replace: false,
          },
        },
      });
    }
    options.push({
      id: 'move-pack-to-global-packs',
      label: `${options.length === 0 ? '(Recommended) ' : ''}Move "${packName}" from include[] to global packs[]`,
      rationale: `Fixes the broken subscription syntax and applies all rules in "${packName}" globally to every workspace on this machine.`,
      actionIds: [act.id],
      toolCall: null,
    });
    options.push({
      id: 'unsubscribe-global-hub',
      label: `Unsubscribe global scope from "${hubName}"`,
      rationale: 'Relies solely on per-repository hub subscriptions so global and project scopes never overlap.',
      toolCall: {
        tool: 'hub_subscribe',
        arguments: {
          action: 'unsubscribe',
          scope: 'global',
          hub_name: hubName,
        },
      },
    });

    questions.push({
      id: buildPacketId('hubs', 'q_global_pack_scope', `${hubName}:${packName}`),
      domain: 'hubs',
      conflictCode: 'global_hub_pack_scope',
      question: `Global ~/.config/rulebook/config.json puts pack "${packName}" in include[] for "${hubName}" (causing a pull error). Which global hub strategy do you want?`,
      isMultiSelect: false,
      options,
    });
  }

  // 2. Cross-scope duplicate rules (`global` <-> `project`)
  const crossDups = actions.filter(
    (a) => a.code === 'cross_scope_duplicate_rule' || a.code === 'cross_scope_duplicate_sections',
  );
  if (crossDups.length > 0) {
    const totalTokens = crossDups.reduce((s, a) => s + (a.estimatedTokensSaved || 0), 0);
    const fixableIds = crossDups.filter((a) => a.autoFixable).map((a) => a.id);
    const names = crossDups.map((a) => (a.targetPath ? path.basename(a.targetPath) : a.title)).slice(0, 4).join(', ');
    questions.push({
      id: buildPacketId('rules', 'q_cross_scope_dups', names),
      domain: 'rules',
      conflictCode: 'cross_scope_duplicate_resolution',
      question: `${crossDups.length} rule(s) (${names}) are loaded identically in both global and project scope (~${totalTokens} duplicate tokens/turn). Where should they live?`,
      isMultiSelect: false,
      options: [
        ...(fixableIds.length > 0
          ? [
              {
                id: 'keep-global-exclude-in-project',
                label: '(Recommended) Keep in global scope (covers all non-hub repos) and exclude/remove duplicate in project scope',
                rationale: `Saves ~${totalTokens} tokens per turn while keeping global enforcement active across every workspace on this machine.`,
                actionIds: fixableIds,
                toolCall: null,
              },
            ]
          : []),
        {
          id: 'keep-project-remove-global',
          label: `${fixableIds.length === 0 ? '(Recommended) ' : ''}Keep in project/hub scope and remove from global ~/.config/rulebook/`,
          rationale: 'Keeps committed repository projections self-contained for teammates and CI while stopping local double-loading.',
          toolCall: null,
        },
        {
          id: 'keep-both-portable',
          label: 'Keep in both scopes intentionally',
          rationale: 'Accepts duplicate context tokens so both non-hub folders and standalone repo clones carry the full text.',
          toolCall: null,
        },
      ],
    });
  }

  // 3. Intra-scope shared section duplication (e.g. identical `## Heading` block across claude & codex rules)
  for (const act of actions.filter((a) => a.code === 'intra_scope_duplicate_sections')) {
    const data = act.applySpec?.payload;
    const payload = data && 'sharedRuleName' in data ? data : undefined;
    questions.push({
      id: buildPacketId('rules', 'q_shared_section', act.id),
      domain: 'rules',
      conflictCode: 'intra_scope_shared_section',
      question: `${act.summary} Extract into one shared rule (${payload?.sharedRuleName || 'shared-section.md'})?`,
      isMultiSelect: false,
      options: [
        {
          id: 'extract-shared-always',
          label: `(Recommended) Extract into shared "${payload?.sharedRuleName || 'shared.md'}" targeting [${(payload?.harnesses || []).join(', ')}] and strip duplicate blocks`,
          rationale: `Eliminates ${act.estimatedBytesSaved} B of duplicated rule maintenance across sibling files.`,
          actionIds: [act.id],
          toolCall: null,
        },
        {
          id: 'keep-separate-files',
          label: 'Keep separate copies in each harness file',
          rationale: 'Allows diverging edits per harness later at the cost of manual sync.',
          toolCall: null,
        },
      ],
    });
  }

  // 4. Cross-hub rule duplication without inheritance (`extends`)
  for (const act of actions.filter((a) => a.code === 'cross_hub_duplicate_rules')) {
    const data = act.applySpec?.payload;
    const payload = data && 'childHubName' in data ? data : undefined;
    const childName = String(payload?.childHubName || 'child-hub');
    const parentName = String(payload?.parentHubName || 'parent-hub');
    questions.push({
      id: buildPacketId('hubs', 'q_hub_inheritance', `${parentName}->${childName}`),
      domain: 'hubs',
      conflictCode: 'cross_hub_inheritance_choice',
      question: `${act.summary} How should "${childName}" and "${parentName}" be structured?`,
      isMultiSelect: false,
      options: [
        {
          id: 'refactor-hub-extends',
          label: `(Recommended) Refactor "${childName}" to extend "${parentName}", prune identical duplicates, and stamp overrides on refined rules`,
          rationale: `Eliminates ${act.estimatedBytesSaved} B of cross-hub rule drift and auto-commits cleanly locally without pushing.`,
          actionIds: act.autoFixable ? [act.id] : [],
          toolCall: null,
        },
        {
          id: 'keep-hubs-independent',
          label: 'Keep both hub repositories independent',
          rationale: 'Avoids coupling child hub releases to parent hub commits.',
          toolCall: null,
        },
      ],
    });
  }

  // 5. Newly detected harnesses via Harness SPI (`harness-discovery@1`)
  for (const act of actions.filter((a) => a.code === 'harness_discovery_mismatch')) {
    const payload = act.applySpec?.payload;
    const harnesses = payload && 'harnesses' in payload ? payload.harnesses ?? [] : [];
    questions.push({
      id: buildPacketId('storage', 'q_align_harnesses', act.id),
      domain: 'storage',
      conflictCode: 'harness_alignment_choice',
      question: `${act.title}. Enable projections for [${harnesses.join(', ')}] in this repository?`,
      isMultiSelect: false,
      options: [
        {
          id: 'enable-detected-harnesses',
          label: `(Recommended) Enable [${harnesses.join(', ')}] and compile native projections`,
          rationale: 'Keeps every AI coding harness detected on this machine synchronized from canonical .rules/.',
          actionIds: [act.id],
          toolCall: null,
        },
        {
          id: 'keep-current-harnesses',
          label: 'Keep repository restricted to currently configured harnesses',
          rationale: 'Avoids committing additional harness projection files (such as .github/copilot-instructions.md) to git.',
          toolCall: null,
        },
      ],
    });
  }

  // 6. Prose CLI prohibitions ready to graduate into deterministic executable policies
  const prosePackets = semanticPackets.filter((p) => p.kind === 'graduate_prose_to_policy');
  for (const pkt of prosePackets) {
    const suggestion = pkt.suggestedArgs && 'rules' in pkt.suggestedArgs ? pkt.suggestedArgs : null;
    questions.push({
      id: buildPacketId('policies', 'q_graduate_policy', pkt.id),
      domain: 'policies',
      conflictCode: 'prose_to_policy_graduation',
      question: `${pkt.title}: "${pkt.excerpts[0] || ''}" is currently soft Markdown advice. Enforce it deterministically via policy-guard@1 & Codex Starlark?`,
      isMultiSelect: false,
      options: [
        {
          id: 'enforce-forbidden',
          label: '(Recommended) Enforce as a deterministic "forbidden" executable policy',
          rationale: 'Blocks unsafe commands in PreToolUse hooks, Claude permissions, and Codex .codex/rules/*.rules.',
          toolCall: suggestion
            ? { tool: 'policy_manage', arguments: suggestion }
            : null,
        },
        {
          id: 'enforce-prompt',
          label: 'Enforce as an interactive "prompt" (ask) policy instead of hard deny',
          rationale: 'Prompts the user for confirmation before executing the command.',
          toolCall: suggestion
            ? {
                tool: 'policy_manage',
                arguments: {
                  ...suggestion,
                  rules: suggestion.rules.map((r) => ({ ...r, decision: 'prompt' })),
                },
              }
            : null,
        },
        {
          id: 'keep-prose-only',
          label: 'Keep as Markdown prose guidance only',
          rationale: 'Relies on model adherence without hard hook blocking.',
          toolCall: null,
        },
      ],
    });
  }

  return questions;
}
