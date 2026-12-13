// @ts-check
/** @import {HarnessAdapter, ProjectContext, GlobalContext, ProjectPlanContext, GlobalPlanContext, Banner, ManagedBlock, ClassificationOptions, Classification} from './adapter-contracts.mjs' */
/** @import {Rule} from './simulation.mts' */
import { createHarnessRegistry } from './harness-registry.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serializeFrontmatter } from './frontmatter.mjs';
import { toAntigravityGlobs } from './globs.mjs';

/** @param {string} p @returns {string} */
function toPosixPath(p) {
  return String(p).split(path.sep).join('/');
}

/** @param {Rule} rule @param {string} harness @param {readonly string[]} enabledHarnesses @returns {boolean} */
function adapterTargetsHarness(rule, harness, enabledHarnesses) {
  const list = rule.frontmatter.harnesses ?? enabledHarnesses;
  return enabledHarnesses.includes(harness) && list.includes(harness);
}

/** @param {string | null} existingContent @param {string} inner @param {string} mode @param {string} sourceLabel @param {Banner} generatedBanner @param {ManagedBlock} renderManagedBlock @returns {string} */
function renderManagedOrGeneratedRoot(existingContent, inner, mode, sourceLabel, generatedBanner, renderManagedBlock) {
  if (mode === 'managed-section') {
    return renderManagedBlock(existingContent, inner, sourceLabel);
  }
  const lines = [generatedBanner(sourceLabel)];
  if (inner) lines.push('', inner);
  return `${lines.join('\n')}\n`;
}

export const EXTRA_ADAPTER_IDS = ['cursor', 'copilot', 'windsurf'];

/** @param {Map<string, string[]>} index @param {string} source @param {string} destination @returns {void} */
function recordDestination(index, source, destination) {
  const targets = index.get(source);
  if (!targets) throw new Error('Missing rule projection index: ' + source);
  targets.push(destination);
}

/** @param {ProjectPlanContext} context @returns {void} */
function beginClaude({ enabled, config, projections, ruleProjections, sharedRules, shimPath, shimImport }) {
  const asRule = config.claudeShim === 'rules';
  const shim = asRule ? shimPath : 'CLAUDE.md';
  projections.set(shim, {
    content: asRule ? shimImport : '@AGENTS.md\n',
    sourcePath: '.rules/',
    harness: 'claude',
    mode: 'always',
  });
  for (const r of sharedRules) {
    if (adapterTargetsHarness(r, 'claude', enabled)) {
      recordDestination(ruleProjections, r.relPath, shim);
    }
  }
}

/**
 * Global and project scopes share native rule formats. Only destinations and ownership differ.
 * @param {ProjectPlanContext | GlobalPlanContext} context
 * @param {Rule} rule
 * @param {'claude' | 'antigravity'} harness
 * @param {string} dest
 * @param {string} header
 * @returns {void}
 */
function emitModular(context, rule, harness, dest, header) {
  context.projections.set(dest, {
    content: `${header}${context.generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
    sourcePath: rule.sourcePath,
    harness,
    mode: rule.frontmatter.mode,
    ...('globalCfg' in context ? { isRootManaged: false } : {}),
  });
  recordDestination(context.ruleProjections, rule.relPath, dest);
}

/** @param {ProjectPlanContext | GlobalPlanContext} context @param {Rule} rule @returns {void} */
function projectClaude(context, rule) {
  const { mode, paths, description } = rule.frontmatter;
  const global = 'globalCfg' in context;
  const config = global ? context.globalCfg : context.config;
  if (mode === 'glob') {
    const dest = global
      ? path.join(context.harnessHomes.claude, 'rules', 'rulebook', rule.relPath)
      : `.claude/rules/${rule.relPath}`;
    if (!global && context.config.claudeShim === 'rules' && dest.toLowerCase() === context.shimPath) {
      context.errors.push(`${rule.sourcePath}: Claude rule collides with ${context.shimPath}`);
      return;
    }
    const header = serializeFrontmatter({ paths }, { keyOrder: ['paths'], alwaysQuoteKeys: new Set(['paths']) });
    emitModular(context, rule, 'claude', dest, header);
  } else if ((mode === 'on-demand' && config.claudeOnDemand === 'skill') ||
             (mode === 'manual' && config.claudeManual === 'skill')) {
    const name = `rule-${rule.slug}`;
    const dest = global
      ? path.join(context.harnessHomes.claude, 'skills', name, 'SKILL.md')
      : `.claude/skills/${name}/SKILL.md`;
    const flag = mode === 'manual' ? 'disable-model-invocation' : 'user-invocable';
    const header = serializeFrontmatter({ name, description, [flag]: mode === 'manual' },
      { keyOrder: ['name', 'description', flag], alwaysQuoteKeys: new Set(['description']) });
    emitModular(context, rule, 'claude', dest, header);
  }
}

/** @param {ProjectPlanContext | GlobalPlanContext} context @param {Rule} rule @returns {void} */
function projectAntigravity(context, rule) {
  const { mode, paths = [], description } = rule.frontmatter;
  const dest = 'globalCfg' in context
    ? path.join(context.harnessHomes.antigravity, 'rules', `rulebook--${rule.slug}.md`)
    : `.agents/rules/${rule.slug}.md`;
  if (mode === 'glob') {
    const converted = toAntigravityGlobs(paths);
    for (const e of converted.errors) context.errors.push(`${rule.sourcePath}: ${e}`);
    for (const w of converted.warnings) context.warnings.push(`${rule.sourcePath}: ${w}`);
    const desc = description?.trim() || `Apply rules for ${paths.join(', ')}`;
    const header = serializeFrontmatter(
      { trigger: 'glob', description: desc, globs: converted.globsString },
      { keyOrder: ['trigger', 'description', 'globs'], alwaysQuoteKeys: new Set(['description', 'globs']) },
    );
    emitModular(context, rule, 'antigravity', dest, header);
  } else {
    const trigger = mode === 'on-demand' ? 'model_decision' : 'manual';
    const header = serializeFrontmatter({ trigger, description },
      { keyOrder: ['trigger', 'description'], alwaysQuoteKeys: new Set(['description']) });
    emitModular(context, rule, 'antigravity', dest, header);
  }
}

/** @param {ProjectPlanContext} context @param {Rule} rule @returns {void} */
function projectCodex({ config, ruleProjections }, rule) {
  if (config.codexIndex) {
    recordDestination(ruleProjections, rule.relPath, 'AGENTS.md#modular-rules-index');
  }
}

/** @param {GlobalPlanContext} context @returns {void} */
function globalClaude(context) {
  const { enabled, validRules, alwaysRules, projections, ruleProjections, harnessHomes, rulesRoot, globalCfg, renderGlobalRootFile } = context;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const claudeAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'claude', enabled));
  const claudeAlwaysInner = claudeAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
  const claudeRootFile = path.join(harnessHomes.claude, 'CLAUDE.md');
  projections.set(claudeRootFile, {
    content: renderGlobalRootFile(claudeRootFile, claudeAlwaysInner, rootMode, rulesRoot),
    sourcePath: rulesRoot,
    harness: 'claude',
    mode: 'always',
    isRootManaged: rootMode === 'managed-section',
  });
  for (const r of claudeAlways) recordDestination(ruleProjections, r.relPath, claudeRootFile);

  for (const rule of validRules) {
    const mode = rule.frontmatter.mode;
    if (mode === 'always' || !adapterTargetsHarness(rule, 'claude', enabled)) continue;
    projectClaude(context, rule);
  }
}

/** @param {GlobalPlanContext} context @returns {void} */
function globalCodex({ enabled, validRules, alwaysRules, projections, ruleProjections, harnessHomes, rulesRoot, globalCfg, renderGlobalRootFile, buildCodexIndex }) {
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const codexAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'codex', enabled));
  const codexModular = validRules
    .filter((r) => r.frontmatter.mode !== 'always' && adapterTargetsHarness(r, 'codex', enabled))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  const codexInner = buildCodexIndex(codexAlways, codexModular);
  const codexRootFile = path.join(harnessHomes.codex, 'AGENTS.md');
  projections.set(codexRootFile, {
    content: renderGlobalRootFile(codexRootFile, codexInner, rootMode, rulesRoot),
    sourcePath: rulesRoot,
    harness: 'codex',
    mode: 'always',
    isRootManaged: rootMode === 'managed-section',
  });
  for (const r of codexAlways) recordDestination(ruleProjections, r.relPath, codexRootFile);
  for (const r of codexModular) recordDestination(ruleProjections, r.relPath, `${codexRootFile}#modular-rules-index`);
}

/** @param {GlobalPlanContext} context @returns {void} */
function globalAntigravity(context) {
  const { enabled, validRules, alwaysRules, projections, ruleProjections, harnessHomes, rulesRoot, globalCfg, renderGlobalRootFile } = context;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const agAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'antigravity', enabled));
  const agAlwaysInner = agAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
  const agRootFile = path.join(harnessHomes.antigravity, 'AGENTS.md');
  projections.set(agRootFile, {
    content: renderGlobalRootFile(agRootFile, agAlwaysInner, rootMode, rulesRoot),
    sourcePath: rulesRoot,
    harness: 'antigravity',
    mode: 'always',
    isRootManaged: rootMode === 'managed-section',
  });
  for (const r of agAlways) recordDestination(ruleProjections, r.relPath, agRootFile);

  for (const rule of validRules) {
    const mode = rule.frontmatter.mode;
    if (mode === 'always' || !adapterTargetsHarness(rule, 'antigravity', enabled)) continue;
    projectAntigravity(context, rule);
  }
}

/** @param {ProjectContext} context @returns {void} */
function projectCursor({ enabled, validRules, projections, ruleProjections, generatedBanner }) {
  for (const rule of validRules) {
    if (!adapterTargetsHarness(rule, 'cursor', enabled)) continue;
    const mode = rule.frontmatter.mode;
    const dest = `.cursor/rules/rulebook-${rule.slug}.mdc`;
    const fmData = {
      description: rule.frontmatter.description || `Canonical rule: ${rule.slug}`,
      ...(mode === 'glob' ? { globs: (rule.frontmatter.paths || []).join(', ') } : {}),
      alwaysApply: mode === 'always',
    };
    const fm = serializeFrontmatter(fmData, {
      keyOrder: ['description', 'globs', 'alwaysApply'],
      alwaysQuoteKeys: new Set(['description', 'globs']),
    });
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'cursor',
      mode,
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {GlobalContext} context @returns {void} */
function globalCursor({ enabled, validRules, projections, ruleProjections, generatedBanner, harnessHomes }) {
  if (!harnessHomes.cursor) return;
  for (const rule of validRules) {
    if (!adapterTargetsHarness(rule, 'cursor', enabled)) continue;
    const mode = rule.frontmatter.mode;
    const dest = path.join(harnessHomes.cursor, 'rules', `rulebook-${rule.slug}.mdc`);
    const fmData = {
      description: rule.frontmatter.description || `Global rule: ${rule.slug}`,
      ...(mode === 'glob' ? { globs: (rule.frontmatter.paths || []).join(', ') } : {}),
      alwaysApply: mode === 'always',
    };
    const fm = serializeFrontmatter(fmData, {
      keyOrder: ['description', 'globs', 'alwaysApply'],
      alwaysQuoteKeys: new Set(['description', 'globs']),
    });
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'cursor',
      mode,
      isRootManaged: false,
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {ProjectContext} context @returns {void} */
function projectCopilot({ enabled, root, config, validRules, alwaysRules, projections, ruleProjections, generatedBanner, renderManagedBlock }) {
  const copilotAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'copilot', enabled));
  if (copilotAlways.length > 0) {
    const inner = copilotAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const dest = '.github/copilot-instructions.md';
    const abs = path.join(root, dest);
    const existing = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    projections.set(dest, {
      content: renderManagedOrGeneratedRoot(
        existing,
        inner,
        config.agentsMdMode,
        '.rules/',
        generatedBanner,
        renderManagedBlock,
      ),
      sourcePath: '.rules/',
      harness: 'copilot',
      mode: 'always',
    });
    for (const r of copilotAlways) recordDestination(ruleProjections, r.relPath, dest);
  }

  for (const rule of validRules) {
    if (rule.frontmatter.mode !== 'glob' || !adapterTargetsHarness(rule, 'copilot', enabled)) continue;
    const dest = `.github/instructions/rulebook-${rule.slug}.instructions.md`;
    const fm = serializeFrontmatter(
      {
        applyTo: (rule.frontmatter.paths || []).join(','),
        description: rule.frontmatter.description || `Apply to ${(rule.frontmatter.paths || []).join(', ')}`,
      },
      {
        keyOrder: ['applyTo', 'description'],
        alwaysQuoteKeys: new Set(['applyTo', 'description']),
      },
    );
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'copilot',
      mode: 'glob',
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {GlobalContext} context @returns {void} */
function globalCopilot({ enabled, alwaysRules, projections, ruleProjections, generatedBanner, renderManagedBlock, harnessHomes, rulesRoot, globalCfg }) {
  if (!harnessHomes.copilot) return;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const copilotAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'copilot', enabled));
  if (copilotAlways.length > 0) {
    const inner = copilotAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const dest = path.join(harnessHomes.copilot, 'copilot-instructions.md');
    const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    projections.set(dest, {
      content: renderManagedOrGeneratedRoot(existing, inner, rootMode, rulesRoot, generatedBanner, renderManagedBlock),
      sourcePath: rulesRoot,
      harness: 'copilot',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of copilotAlways) recordDestination(ruleProjections, r.relPath, dest);
  }
}

/** @param {ProjectContext} context @returns {void} */
function projectWindsurf({ enabled, validRules, projections, ruleProjections, generatedBanner }) {
  for (const rule of validRules) {
    if (!adapterTargetsHarness(rule, 'windsurf', enabled)) continue;
    const mode = rule.frontmatter.mode;
    const dest = `.windsurf/rules/rulebook-${rule.slug}.md`;
    const triggers = { always: 'always_on', glob: 'glob', 'on-demand': 'model_decision', manual: 'manual' };
    const fmData = {
      trigger: triggers[mode],
      ...(mode === 'glob' ? { globs: toAntigravityGlobs(rule.frontmatter.paths || []).globsString } : {}),
      ...(rule.frontmatter.description ? { description: rule.frontmatter.description } : {}),
    };
    const fm = serializeFrontmatter(fmData, {
      keyOrder: ['trigger', 'description', 'globs'],
      alwaysQuoteKeys: new Set(['description', 'globs']),
    });
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'windsurf',
      mode,
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {GlobalContext} context @returns {void} */
function globalWindsurf({ enabled, alwaysRules, projections, ruleProjections, generatedBanner, renderManagedBlock, harnessHomes, rulesRoot, globalCfg }) {
  if (!harnessHomes.windsurf) return;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const wsAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'windsurf', enabled));
  if (wsAlways.length > 0) {
    const inner = wsAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const dest = path.join(harnessHomes.windsurf, 'memories', 'global_rules.md');
    const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    projections.set(dest, {
      content: renderManagedOrGeneratedRoot(existing, inner, rootMode, rulesRoot, generatedBanner, renderManagedBlock),
      sourcePath: rulesRoot,
      harness: 'windsurf',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of wsAlways) recordDestination(ruleProjections, r.relPath, dest);
  }
}


/** @type {readonly HarnessAdapter[]} */
export const builtInAdapters = Object.freeze([
  { id: 'claude', begin: beginClaude, project: projectClaude, global: globalClaude },
  { id: 'codex', project: projectCodex, global: globalCodex, projectOrder: 1 },
  { id: 'antigravity', project: projectAntigravity, global: globalAntigravity },
  { id: 'cursor', finish: projectCursor, global: globalCursor },
  { id: 'copilot', finish: projectCopilot, global: globalCopilot },
  { id: 'windsurf', finish: projectWindsurf, global: globalWindsurf },
].map(binding => Object.freeze(binding)));

export const defaultHarnessRegistry = createHarnessRegistry(builtInAdapters);

/** @param {ProjectContext} context @returns {void} */
export function compileExtraProjectAdapters(context) {
  if (context.enabled.includes('cursor')) projectCursor(context);
  if (context.enabled.includes('copilot')) projectCopilot(context);
  if (context.enabled.includes('windsurf')) projectWindsurf(context);
}

/** @param {GlobalContext} context @returns {void} */
export function compileExtraGlobalAdapters(context) {
  if (context.enabled.includes('cursor')) globalCursor(context);
  if (context.enabled.includes('copilot')) globalCopilot(context);
  if (context.enabled.includes('windsurf')) globalWindsurf(context);
}

// Identify whether an absolute or relative path belongs to a native harness rule/instruction/policy surface.
/** @param {string} filePath @param {ClassificationOptions} [options] @returns {Classification | null} */
export function classifyHarnessFile(filePath, { repoRoot = null, harnessHomes = null, env = process.env } = {}) {
  const abs = path.resolve(filePath);
  const posixAbs = toPosixPath(abs);

  // Project-scope check
  if (repoRoot) {
    const absRepo = path.resolve(repoRoot);
    if (abs.startsWith(absRepo + path.sep)) {
      const rel = toPosixPath(path.relative(absRepo, abs));
      if (rel === 'CLAUDE.md' || rel === '.claude/CLAUDE.md') return { scope: 'project', harness: 'claude', kind: 'instruction', rel };
      if (rel.startsWith('.claude/rules/') && rel.endsWith('.md')) return { scope: 'project', harness: 'claude', kind: 'rule', rel };
      if (rel === 'AGENTS.md' || rel === 'AGENTS.override.md') return { scope: 'project', harness: 'shared', kind: 'instruction', rel };
      if (rel.startsWith('.codex/rules/') && rel.endsWith('.rules')) return { scope: 'project', harness: 'codex', kind: 'policy', rel };
      if (rel === 'GEMINI.md' || rel === '.agents/AGENTS.md' || rel === '.agents/GEMINI.md') return { scope: 'project', harness: 'antigravity', kind: 'instruction', rel };
      if (rel.startsWith('.agents/rules/') && rel.endsWith('.md')) return { scope: 'project', harness: 'antigravity', kind: 'rule', rel };
      if (rel === '.cursorrules' || (rel.startsWith('.cursor/rules/') && rel.endsWith('.mdc'))) return { scope: 'project', harness: 'cursor', kind: rel === '.cursorrules' ? 'instruction' : 'rule', rel };
      if (rel === '.github/copilot-instructions.md') return { scope: 'project', harness: 'copilot', kind: 'instruction', rel };
      if (rel.startsWith('.github/instructions/') && rel.endsWith('.instructions.md')) return { scope: 'project', harness: 'copilot', kind: 'rule', rel };
      if (rel === '.windsurfrules' || (rel.startsWith('.windsurf/rules/') && rel.endsWith('.md'))) return { scope: 'project', harness: 'windsurf', kind: rel === '.windsurfrules' ? 'instruction' : 'rule', rel };
    }
  }

  // Global-scope check
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  const homes = harnessHomes || {
    claude: path.resolve(env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude')),
    codex: path.resolve(env['CODEX_HOME'] || path.join(home, '.codex')),
    antigravity: path.resolve(env['GEMINI_CONFIG_DIR'] || path.join(home, '.gemini', 'config')),
    cursor: path.resolve(env['CURSOR_CONFIG_DIR'] || path.join(home, '.cursor')),
    copilot: path.resolve(env['COPILOT_CONFIG_DIR'] || path.join(home, '.copilot')),
    windsurf: path.resolve(env['WINDSURF_CONFIG_DIR'] || path.join(home, '.codeium', 'windsurf')),
  };

  /** @param {string} base @param {(relative: string) => boolean} relCheck @returns {string | null} */
  const under = (base, relCheck) => {
    const absBase = path.resolve(base);
    if (!abs.startsWith(absBase + path.sep)) return null;
    const rel = toPosixPath(path.relative(absBase, abs));
    return relCheck(rel) ? rel : null;
  };

  let r;
  if ((r = under(homes.claude, (rel) => rel === 'CLAUDE.md'))) return { scope: 'global', harness: 'claude', kind: 'instruction', rel: r };
  if ((r = under(homes.claude, (rel) => rel.startsWith('rules/') && rel.endsWith('.md')))) return { scope: 'global', harness: 'claude', kind: 'rule', rel: r };
  if ((r = under(homes.codex, (rel) => rel === 'AGENTS.md' || rel === 'AGENTS.override.md'))) return { scope: 'global', harness: 'codex', kind: 'instruction', rel: r };
  if ((r = under(homes.codex, (rel) => rel.startsWith('rules/') && rel.endsWith('.rules')))) return { scope: 'global', harness: 'codex', kind: 'policy', rel: r };
  if ((r = under(homes.antigravity, (rel) => rel === 'AGENTS.md' || rel === 'GEMINI.md'))) return { scope: 'global', harness: 'antigravity', kind: 'instruction', rel: r };
  if ((r = under(homes.antigravity, (rel) => rel.startsWith('rules/') && rel.endsWith('.md')))) return { scope: 'global', harness: 'antigravity', kind: 'rule', rel: r };
  if (posixAbs === toPosixPath(path.join(home, '.gemini', 'AGENTS.md')) || posixAbs === toPosixPath(path.join(home, '.gemini', 'GEMINI.md'))) {
    return { scope: 'global', harness: 'antigravity', kind: 'instruction', rel: path.basename(abs) };
  }
  if ((r = under(homes.cursor, (rel) => rel.startsWith('rules/') && rel.endsWith('.mdc')))) return { scope: 'global', harness: 'cursor', kind: 'rule', rel: r };
  if ((r = under(homes.copilot, (rel) => rel === 'copilot-instructions.md'))) return { scope: 'global', harness: 'copilot', kind: 'instruction', rel: r };
  if ((r = under(homes.windsurf, (rel) => rel === 'memories/global_rules.md'))) return { scope: 'global', harness: 'windsurf', kind: 'instruction', rel: r };

  return null;
}
