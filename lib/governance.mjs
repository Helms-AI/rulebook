// @ts-check
/** @import {Candidate} from './frontmatter-contracts.mjs' */
/** @import {Lifecycle, DependencyRule, RuleChecks} from './governance-contracts.mjs' */
/** @type {readonly (keyof Lifecycle)[]} */
export const LIFECYCLE_FIELDS = [
  'owner', 'rationale', 'status', 'review_after', 'expires_at', 'requires', 'conflicts_with', 'supersedes',
];

/** @param {Lifecycle | Candidate<Lifecycle>} meta @param {string} source @returns {string[]} */
export function validateLifecycle(meta, source) {
  const errors = [];
  for (const [key, value] of [['owner', meta.owner], ['rationale', meta.rationale]]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) errors.push(`${source}: invalid ${key}`);
  }
  if (meta.status !== undefined && meta.status !== 'active' && meta.status !== 'deprecated') errors.push(`${source}: invalid status`);
  for (const [key, value] of [['review_after', meta.review_after], ['expires_at', meta.expires_at]]) {
    if (value === undefined) continue;
    const timestamp = typeof value === 'string' && value.length === 10 ? Date.parse(value) : NaN;
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value + 'T00:00:00.000Z') {
      errors.push(`${source}: ${key} must be a valid YYYY-MM-DD date`);
    }
  }
  for (const [key, refs] of Object.entries({ requires: meta.requires, conflicts_with: meta.conflicts_with, supersedes: meta.supersedes })) {
    if (refs === undefined) continue;
    if (!Array.isArray(refs) || !refs.length || refs.some(ref => typeof ref !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(ref))) {
      errors.push(`${source}: ${key} must list canonical rule IDs`);
    }
  }
  return errors;
}

/**
 * Validate the resolved graph, so replaced rules cannot introduce phantom dependencies.
 * @param {readonly DependencyRule[]} rules
 * @param {string} [today]
 * @returns {RuleChecks}
 */
export function checkRelationships(rules, today = new Date().toISOString().slice(0, 10)) {
  /** @type {string[]} */
  const errors = [];
  const warnings = [];
  const active = new Map(rules.map(rule => [rule.slug, rule]));
  /** @type {Set<string>} */
  const done = new Set();
  /** @type {Set<string>} */
  const visiting = new Set();
  /** @param {DependencyRule} start @returns {void} */
  function visit(start) {
    // Explicit enter and leave frames keep deep dependency chains off the JS call stack.
    const frames = [{ rule: start, leave: false }];
    for (let frame = frames.pop(); frame; frame = frames.pop()) {
      const { rule, leave } = frame;
      if (leave) {
        visiting.delete(rule.slug);
        done.add(rule.slug);
        continue;
      }
      if (done.has(rule.slug)) continue;
      if (visiting.has(rule.slug)) {
        errors.push(`${rule.sourcePath}: cyclic requires chain through ${rule.slug}`);
        continue;
      }
      visiting.add(rule.slug);
      frames.push({ rule, leave: true });
      for (const id of rule.frontmatter.requires ?? []) {
        const other = active.get(id);
        if (!other) errors.push(`${rule.sourcePath}: missing required rule ${id}`);
        else frames.push({ rule: other, leave: false });
      }
    }
  }
  for (const rule of rules) {
    visit(rule);
    const meta = rule.frontmatter;
    for (const id of meta.conflicts_with ?? []) {
      if (active.has(id)) errors.push(`${rule.sourcePath}: conflicts with active rule ${id}`);
    }
    for (const id of meta.supersedes ?? []) {
      if (active.has(id)) warnings.push(`${rule.sourcePath}: superseded rule ${id} is still active`);
    }
    if (meta.status === 'deprecated') warnings.push(`${rule.sourcePath}: deprecated rule is still active`);
    if (meta.expires_at && meta.expires_at <= today) warnings.push(`${rule.sourcePath}: expired ${meta.expires_at}, review before removal`);
    else if (meta.review_after && meta.review_after <= today) warnings.push(`${rule.sourcePath}: review due ${meta.review_after}`);
  }
  return { errors, warnings };
}
