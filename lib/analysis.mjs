// The marketplace includes compiled ESM. Development checkouts can load native TS directly.
import { planProjections } from './compiler.mjs';
import { planGlobalProjections } from './global.mjs';
import { loadMachineRegistry } from './registry.mjs';
import { loadGlobalConfig } from './config.mjs';

/** @returns {Promise<typeof import('./simulation.mts')>} */
function analysisEngine() {
  return process.features.typescript ? import('./simulation.mts') : import('./compiled/simulation.mjs');
}

/** @param {string | null} root @param {NodeJS.ProcessEnv} env @returns {import('./simulation.mts').WorkspacePlan} */
function snapshot(root, env) {
  const plan = root === null ? planGlobalProjections(env) : planProjections(root);
  const initialized = 'installed' in plan ? plan.installed : plan.configExists;
  return {
    enabled: 'enabledHarnesses' in plan ? plan.enabledHarnesses : plan.config.harnesses,
    rules: plan.validRules, inventory: plan.rules,
    errors: initialized ? plan.errors : [...plan.errors, 'Scope is not initialized'],
    overrides: plan.overrides, projections: plan.projections, destinations: plan.ruleProjections,
  };
}

/**
 * @param {string | null} root
 * @param {import('./simulation.mts').Scenario} input
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<import('./simulation.mts').Simulation>}
 */
export async function simulateRules(root, input, env = process.env) {
  const { simulate } = await analysisEngine();
  return simulate(snapshot(root, env), input);
}

/**
 * @param {string} root
 * @param {import('./simulation.mts').ImpactFilter} filter
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<import('./simulation.mts').ImpactReport>}
 */
export async function inspectImpact(root, filter, env = process.env) {
  const { assessImpact } = await analysisEngine();
  const roots = Object.keys(loadMachineRegistry(env, { pruneMissing: false }).workspaces);
  roots.push(root);
  if (loadGlobalConfig(env).config.global.installed) roots.push('global');
  return assessImpact(filter, roots, key => snapshot(key === 'global' ? null : key, env));
}
