// @ts-check
/** @import {HarnessAdapter, HarnessRegistry} from './adapter-contracts.mjs' */

/**
 * Snapshot trusted strategies once. A request's configuration only selects identifiers.
 * @param {readonly HarnessAdapter[]} bindings
 * @returns {HarnessRegistry}
 */
export function createHarnessRegistry(bindings) {
  /** @type {Set<string>} */
  const names = new Set();
  const adapters = bindings.map(binding => {
    if (!binding.id.trim() || names.has(binding.id)) throw new Error('Invalid or duplicate adapter: ' + binding.id);
    names.add(binding.id);
    return Object.freeze({ ...binding });
  });
  /** @type {HarnessRegistry} */
  const registry = {
    ids: Object.freeze([...names]),
    project(context) {
      const selected = adapters.filter(adapter => context.enabled.includes(adapter.id));
      for (const adapter of selected) adapter.begin?.(context);
      const modular = selected.filter(adapter => adapter.project)
        .sort((a, b) => (a.projectOrder ?? 0) - (b.projectOrder ?? 0));
      for (const rule of context.validRules) {
        if (rule.frontmatter.mode === 'always') continue;
        const targets = rule.frontmatter.harnesses;
        for (const adapter of modular) {
          if (targets?.length && !targets.includes(adapter.id)) continue;
          adapter.project?.(context, rule);
        }
      }
      for (const adapter of selected) adapter.finish?.(context);
    },
    global(context) {
      for (const adapter of adapters) {
        if (context.enabled.includes(adapter.id)) adapter.global(context);
      }
    },
  };
  return Object.freeze(registry);
}
