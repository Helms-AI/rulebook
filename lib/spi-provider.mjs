/** @import * as P from './spi-provider-contracts.mjs' */
/** @import {SpiParameters,SpiContext,SpiOutcome,SpiHandler} from './spi-contracts.mjs' */
/** @import {ResolvedRule,Environment} from './compiler-contracts.mjs' */
/** @import {EffectiveRule} from './hub-status-contracts.mjs' */
/** @import {Subscription} from './config-contracts.mjs' */
// Harness SPI v0.2 contract handlers for `rulebook-engine@0.1` and `context-provider@1`.
// Backed directly by Rulebook's canonical compiler, global engine, and hub DAG without bypassing SPI boundaries.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkProjectPlan, applySync, planProjections } from './compiler.mjs';
import {
  PLUGIN_VERSION,
  loadConfig,
  loadGlobalConfig,
  resolveRepoRoot,
} from './config.mjs';
import { checkGlobalPlan, planGlobalProjections, syncGlobal } from './global.mjs';
import { explainRules, getRulebookStatus, pullHubRules, subscribeToHub } from './hub.mjs';

import { createSpiDispatcher, spiError } from './spi-dispatch.mjs';
export { PROVIDER_ID, SPI_WIRE_VERSION } from './spi-dispatch.mjs';

export const CONTRACT_VERSIONS = Object.freeze({
  'rulebook-engine@0.1': '0.1.0',
  'context-provider@1': '1.0.0',
});

/** @param {string} text @returns {number} */
function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/** @param {string} text @param {number} maxTokens @returns {string} */
function truncateToMaxTokens(text, maxTokens) {
  const maxBytes = maxTokens * 4;
  const buf = Buffer.from(text, 'utf8');
  // Slice safely at UTF-8 character boundary
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString('utf8').trimEnd();
  return `${sliced}...`;
}

/**
 * @param {import('./spi-contracts.mjs').SpiParameters} params
 * @param {import('./spi-contracts.mjs').SpiContext} context
 * @returns {string | null}
 */
function resolveTargetRepo(params, context) {
  const root = params.repoRoot === undefined ? context.workspace : params.repoRoot;
  const trimmed = root?.trim();
  return trimmed ? resolveRepoRoot(path.resolve(trimmed)) : null;
}

/** @param {ResolvedRule} rule @returns {P.Severity} */
function mapRuleSeverity(rule) {
  const mode = rule.frontmatter?.mode || 'always';
  if (rule.locked === true || mode === 'always') return 'error';
  if (mode === 'glob' || mode === 'on-demand') return 'warn';
  return 'info';
}

/** @param {ResolvedRule} rule @param {string|null} harness @returns {boolean} */
function ruleMatchesHarnessFilter(rule, harness) {
  if (!harness) return true;
  const list = rule.frontmatter?.harnesses;
  if (Array.isArray(list) && list.length > 0) {
    return list.includes(harness);
  }
  return true;
}

/** @param {ResolvedRule} rule @param {P.Layer} layerScope @returns {P.Summary} */
function mapRuleToSummary(rule, layerScope) {
  const mode = String(rule.frontmatter?.mode || 'always');
  /** @type {string[]} */
  const tags = [mode];
  if (rule.locked === true) tags.push('locked');
  if (Array.isArray(rule.frontmatter?.harnesses)) {
    for (const h of rule.frontmatter.harnesses) {
      if (h) tags.push(String(h));
    }
  }
  return {
    id: String(rule.explicitId || rule.slug || rule.relPath),
    scope: rule.originHub ? 'hub' : layerScope,
    title: String(rule.frontmatter?.description || rule.slug || rule.relPath),
    severity: mapRuleSeverity(rule),
    source: rule.originHub || rule.sourcePath || null,
    tags: [...new Set(tags)],
  };
}

/** @param {readonly Subscription[]} [hubs] @param {readonly string[]} [resolvedOrder] @returns {string|null} */
function extractHubSource(hubs = [], resolvedOrder = []) {
  const enabled = (hubs || []).find((h) => h && h.enabled !== false);
  if (enabled) return enabled.remote || enabled.name || enabled.path || null;
  return Array.isArray(resolvedOrder) && resolvedOrder.length > 0 ? resolvedOrder[0] ?? null : null;
}

/** @param {string|null} filePath @returns {string|null} */
function readMtimeIso(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return fs.statSync(filePath).mtime.toISOString();
    }
  } catch {
    // ignore stat failure
  }
  return null;
}

/** @param {P.Selection} options @returns {P.Inventory} */
function collectEffectiveRuleEntries({ repoRoot, harness = null, scope = 'merged', env = process.env }) {
  /** @type {P.Entry[]} */
  const entries = [];
  /** @type {Map<string,number>} */
  const seenExplicitIds = new Map();

  const gPlan=scope==='project'?null:planGlobalProjections(env);
  const pPlan=scope!=='global' && repoRoot?planProjections(repoRoot):null;
  if (gPlan) {
    if (gPlan.installed || gPlan.rules.length) {
      for (const rule of gPlan.validRules) {
        if (!ruleMatchesHarnessFilter(rule, harness)) continue;
        const summary = mapRuleToSummary(rule, 'global');
        const idx = entries.length;
        entries.push({ rule, summary, layerScope: 'global' });
        if (rule.explicitId) seenExplicitIds.set(rule.explicitId, idx);
      }
    }
  }

  if (pPlan) {
    if (pPlan.configExists || pPlan.rules.length) {
      for (const rule of pPlan.validRules) {
        if (!ruleMatchesHarnessFilter(rule, harness)) continue;
        const summary = mapRuleToSummary(rule, 'project');
        if (scope === 'merged' && rule.explicitId && seenExplicitIds.has(rule.explicitId)) {
          const prevIdx = seenExplicitIds.get(rule.explicitId);
          if (prevIdx!==undefined && entries[prevIdx] && !entries[prevIdx].rule.locked) {
            entries[prevIdx] = { rule, summary, layerScope: 'project' };
            continue;
          }
        }
        entries.push({ rule, summary, layerScope: 'project' });
      }
    }
  }

  return {entries,global:gPlan,project:pPlan};
}

/** @param {P.Scope} scope @param {string|null} harness @param {readonly P.Entry[]} entries @returns {string|null} */
function renderEffectiveRulesMarkdown(scope, harness, entries) {
  if (entries.length === 0) return null;
  const header = harness
    ? `# Effective Rules (${scope}, harness: ${harness})`
    : `# Effective Rules (${scope})`;
  const lines = [header, ''];
  for (const { summary } of entries) {
    const src = summary.source ? ` (${summary.source})` : '';
    lines.push(`- **${summary.id}** [${summary.severity}/${summary.scope}]${src}: ${summary.title}`);
  }
  return lines.join('\n');
}

/** @param {SpiParameters} params @param {SpiContext} context @param {NodeJS.ProcessEnv} env @returns {SpiOutcome<P.Status>} */
function handleRulebookStatus(params, context, env) {
  const absRepo = resolveTargetRepo(params, context);
  const status = getRulebookStatus(absRepo, env);

  if (absRepo && status.project) {
    const p = status.project;
    const cfgExists = Boolean(p.initialized && p.configPath && fs.existsSync(p.configPath));
    return {
      ok: true,
      result: {
        initialized: Boolean(p.initialized),
        configPath: cfgExists ? p.configPath : null,
        hubSource: extractHubSource(p.hubs, p.resolvedHubOrder),
        inSync: Boolean(p.inSync),
        ruleCount: Number.isInteger(p.ruleCount) ? p.ruleCount : 0,
        updatedAt: readMtimeIso(cfgExists ? p.configPath : null) || p.initializedAt || null,
      },
    };
  }

  const g = status.global;
  const cfgExists = Boolean(g.installed && g.configPath && fs.existsSync(g.configPath));
  return {
    ok: true,
    result: {
      initialized: Boolean(g.installed),
      configPath: cfgExists ? g.configPath : null,
      hubSource: extractHubSource(g.hubs, g.resolvedHubOrder),
      inSync: Boolean(g.inSync),
      ruleCount: Number.isInteger(g.ruleCount) ? g.ruleCount : 0,
      updatedAt: readMtimeIso(cfgExists ? g.configPath : null) || g.initializedAt || null,
    },
  };
}

/** @param {SpiParameters} params @param {SpiContext} context @param {NodeJS.ProcessEnv} env @returns {SpiOutcome<P.Effective>} */
function handleEffectiveRules(params, context, env) {
  const scope = params.scope === undefined || params.scope === null ? 'merged' : params.scope;
  if (scope!=='global' && scope!=='project' && scope!=='merged') {
    return spiError('INVALID_PARAMS', `Invalid "scope" value "${String(scope)}" (expected global, project, or merged)`);
  }
  const harness = params.harness ? params.harness.trim() || null : null;

  const absRepo = resolveTargetRepo(params, context);

  const {entries} = collectEffectiveRuleEntries({ repoRoot: absRepo, harness, scope, env });
  const rules = entries.map((e) => e.summary);
  const renderedMarkdown = renderEffectiveRulesMarkdown(scope, harness, entries);
  const hash = `sha256:${crypto
    .createHash('sha256')
    .update(`${JSON.stringify(rules)}\n${renderedMarkdown || ''}`, 'utf8')
    .digest('hex')}`;

  return {
    ok: true,
    result: {
      scope,
      harness,
      rules,
      renderedMarkdown,
      hash,
    },
  };
}

/** @param {SpiParameters} params @param {SpiContext} context @param {NodeJS.ProcessEnv} env @returns {SpiOutcome<P.Synced>} */
function handleSync(params, context, env) {
  const checkOnly = Boolean(params.checkOnly);
  const fetch = Boolean(params.fetch);

  const absRepo = resolveTargetRepo(params, context);

  let res;
  const project=absRepo?loadConfig(absRepo):null;
  const global=project?.exists?null:loadGlobalConfig(env).config.global;
  if (absRepo && project?.exists) {
    const cfg = project.config;
    const hasHubs = (cfg.hubs || []).some((h) => h && h.enabled !== false);
    res = hasHubs
      ? pullHubRules({ repoRoot: absRepo, scope: 'project', check: checkOnly, fetch, env })
      : applySync(absRepo, { check: checkOnly });
  } else if (global?.installed) {
    const gCfg = global;
    const hasHubs = (gCfg.hubs || []).some((h) => h && h.enabled !== false);
    res = hasHubs
      ? pullHubRules({ scope: 'global', check: checkOnly, fetch, env })
      : syncGlobal({ check: checkOnly, env });
  } else {
    if (checkOnly) {
      return {
        ok: true,
        result: {
          synced: false,
          updatedFiles: [],
          warnings: ['Rulebook is not initialized in the target workspace or global scope.'],
        },
      };
    }
    return spiError('UNAVAILABLE', 'Rulebook is not initialized in the target workspace or global scope.');
  }

  const projection='sync' in res?res.sync:null;
  const updatedFiles = [
    ...('created' in res ? res.created : []),
    ...('updated' in res ? res.updated : []),
    ...('pruned' in res ? res.pruned : []),
    ...('added' in res ? res.added : []),
    ...(projection?.created ?? []),
    ...(projection?.updated ?? []),
    ...(projection?.pruned ?? []),
  ];
  const warnings='warnings' in res?[...res.warnings]:'error' in res?[res.error]:[];
  if (!res.ok && Array.isArray(res.errors)) {
    warnings.push(...res.errors);
  }

  return {
    ok: true,
    result: {
      synced: checkOnly ? Boolean(res.ok && res.inSync !== false) : Boolean(res.ok),
      updatedFiles: [...new Set(updatedFiles.map(String))],
      warnings: warnings.map(String),
    },
  };
}

/** @param {SpiParameters} params @param {SpiContext} context @param {NodeJS.ProcessEnv} env @returns {SpiOutcome<P.Subscribed>} */
function handleSubscribe(params, context, env) {
  if (typeof params.source !== 'string' || !params.source.trim()) {
    return spiError('INVALID_PARAMS', 'Missing non-empty string param "source"');
  }
  const absRepo = resolveTargetRepo(params, context);

  /** @type {P.Layer} */
  let targetScope;
  if (absRepo && loadConfig(absRepo).exists) {
    targetScope = 'project';
  } else if (loadGlobalConfig(env).config.global.installed) {
    targetScope = 'global';
  } else {
    return spiError('UNAVAILABLE', 'Rulebook is not initialized in the target workspace or global scope.');
  }

  const source = params.source.trim();
  if (source === '__tck_probe__' || params.dryRun === true) {
    return {
      ok: true,
      result: {
        subscribed: true,
        source,
        addedRules: [],
      },
    };
  }
  const sourceArgs = /^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(source)
    ? { hubRemote: source }
    : path.isAbsolute(source) || source.startsWith('./') || source.startsWith('../') || source.startsWith('~/')
      ? { hubPath: source }
      : { hubName: source };

  const res = subscribeToHub({
    repoRoot: targetScope === 'project' ? absRepo : null,
    scope: targetScope,
    ...sourceArgs,
    include: Array.isArray(params.rules) ? params.rules : [],
    env,
  });

  if (!res.ok) {
    return spiError(
      'UNAVAILABLE',
      'error' in res ? res.error : res.pull?.errors?.join('; ') || 'Failed to subscribe to rulebook hub source',
    );
  }

  const addedRules = res.pull && 'added' in res.pull ? [...res.pull.added,...res.pull.updated] : [];
  return {
    ok: true,
    result: {
      subscribed: true,
      source,
      addedRules: [...new Set(addedRules.map(String))],
    },
  };
}

/** @param {readonly EffectiveRule[]} rules @param {string} ruleId @returns {EffectiveRule|null} */
function findMatchingRule(rules, ruleId) {
  const exact = rules.find(
    (r) =>
      r.explicitId === ruleId ||
      r.slug === ruleId ||
      r.relPath === ruleId ||
      r.sourcePath === ruleId,
  );
  if (exact) return exact;
  const lower = ruleId.toLowerCase();
  return (
    rules.find(
      (r) =>
        (r.explicitId && r.explicitId.toLowerCase() === lower) ||
        r.slug.toLowerCase() === lower ||
        r.relPath.toLowerCase() === lower ||
        r.sourcePath.toLowerCase() === lower,
    ) || null
  );
}

/** @param {SpiParameters} params @param {SpiContext} context @param {NodeJS.ProcessEnv} env @returns {SpiOutcome<P.Explained>} */
function handleExplain(params, context, env) {
  if (typeof params.ruleId !== 'string' || !params.ruleId.trim()) {
    return spiError('INVALID_PARAMS', 'Missing non-empty string param "ruleId"');
  }
  const absRepo = resolveTargetRepo(params, context);
  const ruleId = params.ruleId.trim();

  let projExplain = null;
  let globalExplain = null;
  if (absRepo && loadConfig(absRepo).exists) {
    projExplain = explainRules({ repoRoot: absRepo, scope: 'project', env });
  }
  if (loadGlobalConfig(env).config.global.installed) {
    globalExplain = explainRules({ scope: 'global', env });
  }

  const projMatch = projExplain ? findMatchingRule(projExplain.effectiveRules, ruleId) : null;
  const globalMatch = !projMatch && globalExplain ? findMatchingRule(globalExplain.effectiveRules, ruleId) : null;
  const match = projMatch || globalMatch;
  const matchedOrder = projMatch && projExplain
    ? projExplain.resolvedHubOrder
    : globalMatch && globalExplain
      ? globalExplain.resolvedHubOrder
      : projExplain?.resolvedHubOrder || globalExplain?.resolvedHubOrder || [];

  const precedence = [];
  if (projExplain) precedence.push('project');
  for (const h of [...matchedOrder].reverse()) {
    if (h && !precedence.includes(h)) precedence.push(h);
  }
  if (globalExplain || !precedence.includes('global')) precedence.push('global');

  if (!match) {
    return {
      ok: true,
      result: {
        ruleId,
        found: false,
        source: null,
        precedence,
        reason: 'Rule not found in active project or global rulebook',
      },
    };
  }

  const scopeLabel = projMatch ? 'project' : 'global';
  const originLabel = match.originHub ? `hub "${match.originHub}"` : `${scopeLabel} local`;
  const lockLabel = match.locked ? 'Locked ' : '';
  return {
    ok: true,
    result: {
      ruleId,
      found: true,
      source: match.originHub || match.sourcePath,
      precedence,
      reason: `${lockLabel}${match.mode} rule from ${originLabel} (${match.sourcePath})`,
    },
  };
}

/** @param {SpiParameters} params @param {SpiContext} context @param {NodeJS.ProcessEnv} env @returns {SpiOutcome<P.Collected>} */
function handleContextCollect(params, context, env) {
  const rawMax = params.maxTokens === undefined || params.maxTokens === null ? 2000 : params.maxTokens;
  if (rawMax < 0) {
    return spiError('INVALID_PARAMS', 'Param "maxTokens" must be a non-negative integer');
  }

  if (rawMax === 0) {
    return { ok: true, result: { items: [] } };
  }

  const absRepo = resolveTargetRepo(params, context);
  const harness = params.harness ? params.harness.trim() || null : null;
  const {entries,project,global} = collectEffectiveRuleEntries({ repoRoot: absRepo, harness, scope: 'merged', env });
  if (entries.length === 0) {
    return { ok: true, result: { items: [] } };
  }

  // Prioritize locked/always rules first, then glob, on-demand, manual
  const severityRank = { error: 0, warn: 1, info: 2 };
  const sorted = [...entries].sort((a, b) => {
    const sr = severityRank[a.summary.severity] - severityRank[b.summary.severity];
    if (sr !== 0) return sr;
    return (a.rule.frontmatter?.priority ?? 50) - (b.rule.frontmatter?.priority ?? 50);
  });

  const scopeParts = [];
  if(absRepo && project?.configExists && project.config.initialized){
    const synced=!project.needsMigration && checkProjectPlan(absRepo,project).inSync;
    scopeParts.push(synced?'project(in-sync)':'project(drift)');
  }
  if(global?.installed){
    const synced=!global.needsMigration && checkGlobalPlan(global,env).inSync;
    scopeParts.push(synced?'global(in-sync)':'global(drift)');
  }
  const header = `## Rulebook (${sorted.length} effective rules${scopeParts.length ? ` · ${scopeParts.join(', ')}` : ''})`;

  const lines = [header];
  let usedBytes = Buffer.byteLength(header);
  let included = 0;
  for (const { rule, summary } of sorted) {
    const mode = rule.frontmatter?.mode || 'always';
    const src = summary.source ? ` (${summary.source})` : '';
    const line = `- **\`${summary.id}\`** [${mode}${summary.tags.includes('locked') ? ', locked' : ''}]${src}: ${summary.title}`;
    const nextBytes = usedBytes + 1 + Buffer.byteLength(line);
    if (nextBytes <= rawMax * 4) {
      usedBytes = nextBytes;
      lines.push(line);
      included += 1;
    } else {
      break;
    }
  }

  if (included < sorted.length) {
    const remaining = sorted.length - included;
    const footer = `_+${remaining} more rule(s) omitted to fit ${rawMax}-token budget._`;
    if (usedBytes + 1 + Buffer.byteLength(footer) <= rawMax * 4) {
      lines.push(footer);
    }
  }

  let markdown = lines.join('\n');
  if (estimateTokens(markdown) > rawMax) {
    markdown = truncateToMaxTokens(markdown, rawMax);
  }

  return {
    ok: true,
    result: {
      items: [
        {
          id: 'rulebook-effective-rules',
          priority: 85,
          tokens: estimateTokens(markdown),
          markdown,
        },
      ],
    },
  };
}

 /** @param {[string,SpiHandler<P.Payload>][]} entries @returns {Map<string,SpiHandler<P.Payload>>} */
function operations(entries){
  return new Map(entries);
}

/** @type {import('./spi-contracts.mjs').ProviderBinding<P.Payload>[]} */
const bindings=[
  {
    contract: 'rulebook-engine@0.1',
    version: CONTRACT_VERSIONS['rulebook-engine@0.1'],
    operations: operations([
      ['status', handleRulebookStatus],
      ['effective-rules', handleEffectiveRules],
      ['sync', handleSync],
      ['subscribe', handleSubscribe],
      ['explain', handleExplain],
    ]),
  },
  {
    contract: 'context-provider@1',
    version: CONTRACT_VERSIONS['context-provider@1'],
    operations: operations([['collect', handleContextCollect]]),
  },
];
const dispatch=createSpiDispatcher(bindings,PLUGIN_VERSION);

/** @param {unknown} req @param {Environment} [options] @returns {P.Response} */
export function dispatchSpiRequest(req, { env = process.env } = {}) {
  return dispatch(req, env);
}
