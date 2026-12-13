// Global-scope installation, projection compiler, rule CRUD, and auditor
// anchored at ~/.config/rulebook/ (RULEBOOK_HOME / XDG_CONFIG_HOME/rulebook).

import fs from 'node:fs';
import { commitFiles } from './transaction.mjs';
import { LIFECYCLE_FIELDS } from './governance.mjs';
import path from 'node:path';
import {
  parseFrontmatter,
  serializeFrontmatter,
  validateRuleFrontmatter,
  VALID_HARNESSES,
} from './frontmatter.mjs';
import { analyzeClaudePaths, toAntigravityGlobs } from './globs.mjs';
import { compileExtraGlobalAdapters } from './adapters.mjs';
import { detectActiveHarnesses } from './spi-port.mjs';
import {
  POLICY_GENERATED_PREFIX,
  loadCanonicalPolicies,
  planPolicyProjections,
} from './policy.mjs';
import {
  GENERATED_PREFIX,
  buildAgentsMdInner,
  commitCanonicalChange,
  generatedBanner,
  removeEmptyParentDirs,
  renderManagedBlock,
  retireManagedBlock,
  resolveValidRulesWithOverrides,
  ruleTargetsHarness,
} from './compiler.mjs';
import {
  CONFIG_VERSION,
  DEFAULT_GLOBAL_CONFIG,
  PLUGIN_VERSION,
  globalConfigPath,
  globalHubLockPath,
  globalManifestPath,
  globalRulesDir,
  loadCanonicalRulesFromDir,
  loadGlobalConfig,
  normalizeRuleRelPath,
  readHubLockAt,
  readManifestAt,
  resolveGlobalHome,
  resolveHarnessHomes,
  resolveInside,
  saveGlobalConfig,
} from './config.mjs';

const VALID_ANTIGRAVITY_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual']);

function estimateTokens(bytes) {
  return Math.ceil(bytes / 4);
}

function renderGlobalRootFile(absFile, inner, rootFileMode, sourceLabel) {
  if (rootFileMode === 'managed-section') {
    const current = fs.existsSync(absFile) ? fs.readFileSync(absFile, 'utf8') : null;
    return renderManagedBlock(current, inner, sourceLabel);
  }
  const lines = [generatedBanner(sourceLabel)];
  if (inner) lines.push('', inner);
  return `${lines.join('\n')}\n`;
}

// Pure planning step for global-scope rules under ~/.config/rulebook/rules/.
export function planGlobalProjections(env = process.env, change = null) {
  const globalHome = resolveGlobalHome(env);
  const rulesRoot = globalRulesDir(env);
  const harnessHomes = resolveHarnessHomes(env);
  const loaded = loadGlobalConfig(env);
  const globalCfg = loaded.config.global;
  const lock = readHubLockAt(globalHubLockPath(env));
  const hubOrder = Array.isArray(lock?.resolvedOrder) && lock.resolvedOrder.length > 0
    ? lock.resolvedOrder
    : (globalCfg.hubs || []).map((h) => h.name).filter(Boolean);
  const rules = loadCanonicalRulesFromDir(rulesRoot, rulesRoot, change);
  const resolved = resolveValidRulesWithOverrides(rules, { hubOrder, lock });

  const errors = [...loaded.errors, ...resolved.errors];
  const warnings = [...resolved.warnings];
  const validRules = resolved.validRules;
  const projections = new Map(); // absolute path -> { content, sourcePath, harness, mode, isRootManaged }
  const ruleProjections = new Map();
  for (const r of rules) ruleProjections.set(r.relPath, []);

  const enabled = globalCfg.harnesses === 'auto'
    ? detectActiveHarnesses({ scope: 'global', env }).harnesses
    : globalCfg.harnesses;
  const rootMode = globalCfg.rootFileMode || 'managed-section';

  const alwaysRules = validRules
    .filter((r) => r.frontmatter.mode === 'always')
    .sort((a, b) => {
      const pa = a.frontmatter.priority ?? 50;
      const pb = b.frontmatter.priority ?? 50;
      if (pa !== pb) return pa - pb;
      if (a.layerRank !== b.layerRank) return a.layerRank - b.layerRank;
      return a.relPath.localeCompare(b.relPath);
    });

  // 1. Claude Code global projections (~/.claude)
  if (enabled.includes('claude')) {
    const claudeAlways = alwaysRules.filter((r) => ruleTargetsHarness(r, 'claude', enabled));
    const claudeAlwaysInner = claudeAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const claudeRootFile = path.join(harnessHomes.claude, 'CLAUDE.md');
    projections.set(claudeRootFile, {
      content: renderGlobalRootFile(claudeRootFile, claudeAlwaysInner, rootMode, rulesRoot),
      sourcePath: rulesRoot,
      harness: 'claude',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of claudeAlways) ruleProjections.get(r.relPath).push(claudeRootFile);

    for (const rule of validRules) {
      const mode = rule.frontmatter.mode;
      if (mode === 'always' || !ruleTargetsHarness(rule, 'claude', enabled)) continue;

      if (mode === 'glob') {
        const dest = path.join(harnessHomes.claude, 'rules', 'rulebook', rule.relPath);
        const fm = serializeFrontmatter(
          { paths: rule.frontmatter.paths },
          { keyOrder: ['paths'], alwaysQuoteKeys: new Set(['paths']) },
        );
        projections.set(dest, {
          content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
          sourcePath: rule.sourcePath,
          harness: 'claude',
          mode,
          isRootManaged: false,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'on-demand' && globalCfg.claudeOnDemand === 'skill') {
        const skillName = `rule-${rule.slug}`;
        const dest = path.join(harnessHomes.claude, 'skills', skillName, 'SKILL.md');
        const fm = serializeFrontmatter(
          { name: skillName, description: rule.frontmatter.description, 'user-invocable': false },
          { keyOrder: ['name', 'description', 'user-invocable'], alwaysQuoteKeys: new Set(['description']) },
        );
        projections.set(dest, {
          content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
          sourcePath: rule.sourcePath,
          harness: 'claude',
          mode,
          isRootManaged: false,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'manual' && globalCfg.claudeManual === 'skill') {
        const skillName = `rule-${rule.slug}`;
        const dest = path.join(harnessHomes.claude, 'skills', skillName, 'SKILL.md');
        const fm = serializeFrontmatter(
          { name: skillName, description: rule.frontmatter.description, 'disable-model-invocation': true },
          { keyOrder: ['name', 'description', 'disable-model-invocation'], alwaysQuoteKeys: new Set(['description']) },
        );
        projections.set(dest, {
          content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
          sourcePath: rule.sourcePath,
          harness: 'claude',
          mode,
          isRootManaged: false,
        });
        ruleProjections.get(rule.relPath).push(dest);
      }
    }
  }

  // 2. OpenAI Codex global projections (~/.codex/AGENTS.md)
  if (enabled.includes('codex')) {
    const codexAlways = alwaysRules.filter((r) => ruleTargetsHarness(r, 'codex', enabled));
    const codexModular = validRules
      .filter((r) => r.frontmatter.mode !== 'always' && ruleTargetsHarness(r, 'codex', enabled))
      .sort((a, b) => a.relPath.localeCompare(b.relPath));
    const codexInner = buildAgentsMdInner(codexAlways, codexModular, { ...globalCfg, harnesses: enabled }, {
      indexLocationLabel: rulesRoot,
    });
    const codexRootFile = path.join(harnessHomes.codex, 'AGENTS.md');
    projections.set(codexRootFile, {
      content: renderGlobalRootFile(codexRootFile, codexInner, rootMode, rulesRoot),
      sourcePath: rulesRoot,
      harness: 'codex',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of codexAlways) ruleProjections.get(r.relPath).push(codexRootFile);
    for (const r of codexModular) ruleProjections.get(r.relPath).push(`${codexRootFile}#modular-rules-index`);
  }

  // 3. Google Antigravity global projections (~/.gemini/config/AGENTS.md + rules/rulebook--*.md)
  if (enabled.includes('antigravity')) {
    const agAlways = alwaysRules.filter((r) => ruleTargetsHarness(r, 'antigravity', enabled));
    const agAlwaysInner = agAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const agRootFile = path.join(harnessHomes.antigravity, 'AGENTS.md');
    projections.set(agRootFile, {
      content: renderGlobalRootFile(agRootFile, agAlwaysInner, rootMode, rulesRoot),
      sourcePath: rulesRoot,
      harness: 'antigravity',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of agAlways) ruleProjections.get(r.relPath).push(agRootFile);

    for (const rule of validRules) {
      const mode = rule.frontmatter.mode;
      if (mode === 'always' || !ruleTargetsHarness(rule, 'antigravity', enabled)) continue;
      const dest = path.join(harnessHomes.antigravity, 'rules', `rulebook--${rule.slug}.md`);

      if (mode === 'glob') {
        const converted = toAntigravityGlobs(rule.frontmatter.paths);
        for (const e of converted.errors) errors.push(`${rule.sourcePath}: ${e}`);
        for (const w of converted.warnings) warnings.push(`${rule.sourcePath}: ${w}`);
        const desc =
          String(rule.frontmatter.description || '').trim() ||
          `Apply rules for ${rule.frontmatter.paths.join(', ')}`;
        const fm = serializeFrontmatter(
          { trigger: 'glob', description: desc, globs: converted.globsString },
          { keyOrder: ['trigger', 'description', 'globs'], alwaysQuoteKeys: new Set(['description', 'globs']) },
        );
        projections.set(dest, {
          content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
          sourcePath: rule.sourcePath,
          harness: 'antigravity',
          mode,
          isRootManaged: false,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'on-demand' || mode === 'manual') {
        const trigger = mode === 'on-demand' ? 'model_decision' : 'manual';
        const fm = serializeFrontmatter(
          { trigger, description: rule.frontmatter.description },
          { keyOrder: ['trigger', 'description'], alwaysQuoteKeys: new Set(['description']) },
        );
        projections.set(dest, {
          content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
          sourcePath: rule.sourcePath,
          harness: 'antigravity',
          mode,
          isRootManaged: false,
        });
        ruleProjections.get(rule.relPath).push(dest);
      }
    }
  }

  // 4. Extra harness global adapters (cursor, copilot, windsurf)
  compileExtraGlobalAdapters({
    harnessHomes,
    rulesRoot,
    globalCfg,
    enabled,
    validRules,
    alwaysRules,
    projections,
    ruleProjections,
    generatedBanner,
    renderManagedBlock,
  });

  // 5. Global canonical policies (~/.config/rulebook/policies/*.json -> ~/.codex/rules/ + ~/.claude/settings.json)
  const prevGlobalManifest = readManifestAt(globalManifestPath(env));
  const loadedPolicies = loadCanonicalPolicies({ scope: 'global', env });
  errors.push(...loadedPolicies.errors);
  warnings.push(...loadedPolicies.warnings);
  const policyPlan = planPolicyProjections({
    scope: 'global',
    harnessHomes,
    enabled,
    policies: loadedPolicies.policies,
    prevManagedSettings: prevGlobalManifest.managedSettingsEntries || {},
  });
  errors.push(...policyPlan.errors);
  for (const [dest, entry] of policyPlan.projections.entries()) {
    projections.set(dest, entry);
  }

  return {
    globalHome,
    rulesRoot,
    harnessHomes,
    enabledHarnesses: enabled,
    configExists: loaded.exists,
    needsMigration: loaded.needsMigration,
    installed: Boolean(loaded.config.global.installed),
    config: loaded.config,
    lock,
    resolvedHubOrder: resolved.resolvedHubOrder,
    rules,
    validRules,
    policies: loadedPolicies.policies,
    managedSettingsEntries: policyPlan.nextManagedSettings,
    overrides: resolved.overrides,
    lockedViolations: resolved.lockedViolations,
    budgetByOrigin: resolved.budgetByOrigin,
    projections,
    ruleProjections,
    errors,
    warnings,
  };
}

// Sync (or check drift for) global-scope projections.
export function syncGlobal({ check = false, force = false, env = process.env } = {}) {
  return synchronizeGlobal(planGlobalProjections(env), { check, force, env });
}

function synchronizeGlobal(plan, { check = false, force = false, env, change = null }) {

  if (!plan.installed) {
    return {
      ok: false,
      scope: 'global',
      inSync: false,
      check,
      errors: [
        `Global rulebook is not initialized (${globalConfigPath(env)}). Run rulebook init --global first.`,
      ],
      warnings: plan.warnings,
      overrides: [],
      created: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  if (plan.errors.length > 0) {
    return {
      ok: false,
      scope: 'global',
      inSync: false,
      check,
      errors: plan.errors,
      warnings: plan.warnings,
      overrides: plan.overrides,
      created: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  const manifestFile = globalManifestPath(env);
  const prevManifest = readManifestAt(manifestFile);
  const prevSet = new Set(prevManifest.files.map((p) => path.resolve(p)));
  const desiredFiles = [...plan.projections.keys()].map((p) => path.resolve(p)).sort();
  const desiredSet = new Set(desiredFiles);
  const originals = new Map();

  const created = [];
  const updated = [];
  const unchanged = [];
  const pruned = [];
  const conflicts = [];

  for (const abs of desiredFiles) {
    const entry = plan.projections.get(abs);
    if (!fs.existsSync(abs)) {
      originals.set(abs, null);
      created.push(abs);
      continue;
    }
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() && !force) {
      conflicts.push(`${abs}: existing global file is a symlink (refusing to overwrite without --force)`);
      continue;
    }
    const raw = fs.readFileSync(abs, 'utf8');
    originals.set(abs, raw);
    const existing = raw.replace(/\r\n/g, '\n');
    if (existing === entry.content.replace(/\r\n/g, '\n')) {
      unchanged.push(abs);
      continue;
    }
    const owned =
      entry.isRootManaged ||
      prevSet.has(abs) ||
      existing.includes(GENERATED_PREFIX) ||
      existing.includes(POLICY_GENERATED_PREFIX);
    if (!force && !owned) {
      conflicts.push(
        `${abs}: hand-authored global file exists without rulebook sentinel (use managed-section mode or pass --force)`,
      );
      continue;
    }
    updated.push(abs);
  }

  // Prune obsolete non-root global projections that belong to rulebook
  const retired = new Map();
  const rootFiles = new Set([
    path.join(plan.harnessHomes.claude, 'CLAUDE.md'),
    path.join(plan.harnessHomes.claude, 'settings.json'),
    path.join(plan.harnessHomes.codex, 'AGENTS.md'),
    path.join(plan.harnessHomes.antigravity, 'AGENTS.md'),
    path.join(plan.harnessHomes.copilot, 'copilot-instructions.md'),
    path.join(plan.harnessHomes.windsurf, 'memories', 'global_rules.md'),
  ]);
  for (const oldAbs of prevManifest.files.map((p) => path.resolve(p))) {
    if (desiredSet.has(oldAbs)) continue;
    if (!fs.existsSync(oldAbs)) continue;
    const stat = fs.lstatSync(oldAbs);
    if (stat.isSymbolicLink()) continue;
    const existing = fs.readFileSync(oldAbs, 'utf8');
    originals.set(oldAbs, existing);
    if (rootFiles.has(oldAbs)) {
      if (oldAbs.endsWith('.md')) {
        const remaining = retireManagedBlock(existing);
        if (remaining !== null) {
          retired.set(oldAbs, remaining);
          updated.push(oldAbs);
        }
      }
      continue;
    }
    if (force || existing.includes(GENERATED_PREFIX) || existing.includes(POLICY_GENERATED_PREFIX)) {
      pruned.push(oldAbs);
    }
  }

  const nextManifestObj = {
    version: 1,
    files: desiredFiles,
    ...(plan.managedSettingsEntries && Object.keys(plan.managedSettingsEntries).length > 0
      ? { managedSettingsEntries: plan.managedSettingsEntries }
      : {}),
  };
  const nextManifestContent = `${JSON.stringify(nextManifestObj, null, 2)}\n`;
  const manifestBefore = fs.existsSync(manifestFile) ? fs.readFileSync(manifestFile, 'utf8') : null;
  originals.set(manifestFile, manifestBefore);
  const manifestChanged = manifestBefore !== nextManifestContent;
  const hasChanges = created.length > 0 || updated.length > 0 || pruned.length > 0 || manifestChanged;

  if (conflicts.length > 0) {
    return {
      ok: false,
      scope: 'global',
      inSync: false,
      check,
      errors: conflicts,
      warnings: plan.warnings,
      overrides: plan.overrides,
      created,
      updated,
      unchanged,
      pruned,
      conflicts,
    };
  }

  if (!check) {
    const desired = new Map();
    const base = globalRulesDir(env);
    if (change) {
      const file = resolveInside(base, change.relPath);
      originals.set(file, change.before);
      desired.set(file, change.content);
    }
    for (const dest of [...created, ...updated]) {
      desired.set(dest, retired.get(dest) ?? plan.projections.get(dest).content);
    }
    for (const dest of pruned) desired.set(dest, null);
    if (manifestChanged) desired.set(manifestFile, nextManifestContent);
    commitFiles(desired, originals);
    const boundaries = [...Object.values(plan.harnessHomes),
      path.join(plan.harnessHomes.claude, 'rules'), path.join(plan.harnessHomes.claude, 'skills'),
      path.join(plan.harnessHomes.antigravity, 'rules')];
    for (const dest of pruned) removeEmptyParentDirs(path.dirname(dest), boundaries);
    if (change?.content === null) removeEmptyParentDirs(path.dirname(resolveInside(base, change.relPath)), [base]);
  }

  return {
    ok: check ? !hasChanges : true,
    scope: 'global',
    globalHome: plan.globalHome,
    inSync: !hasChanges,
    check,
    errors: [],
    warnings: plan.warnings,
    overrides: plan.overrides,
    created,
    updated,
    unchanged,
    pruned,
    conflicts,
  };
}

// Initialize global rulebook under ~/.config/rulebook/ (default managed-section on harness root files).
export function initGlobal({
  harnesses = DEFAULT_GLOBAL_CONFIG.global.harnesses,
  rootFileMode = DEFAULT_GLOBAL_CONFIG.global.rootFileMode,
  claudeOnDemand = DEFAULT_GLOBAL_CONFIG.global.claudeOnDemand,
  claudeManual = DEFAULT_GLOBAL_CONFIG.global.claudeManual,
  codexIndex = DEFAULT_GLOBAL_CONFIG.global.codexIndex,
  force = false,
  dryRun = false,
  env = process.env,
} = {}) {
  const globalHome = resolveGlobalHome(env);
  const rulesRoot = globalRulesDir(env);
  const loaded = loadGlobalConfig(env);
  const now = new Date().toISOString();

  const nextCfg = {
    ...loaded.config,
    version: CONFIG_VERSION,
    initialized: true,
    initializedAt: loaded.config.initializedAt || now,
    pluginVersion: PLUGIN_VERSION,
    global: {
      ...loaded.config.global,
      installed: true,
      initializedAt: loaded.config.global.initializedAt || now,
      harnesses: harnesses === 'auto' ? 'auto' : harnesses.filter((h) => VALID_HARNESSES.includes(h)),
      rootFileMode,
      claudeOnDemand,
      claudeManual,
      codexIndex,
    },
  };

  const existingRules = loadCanonicalRulesFromDir(rulesRoot, rulesRoot);
  const starterFile = path.join(rulesRoot, 'core.md');
  const shouldWriteStarter = existingRules.length === 0 && !fs.existsSync(starterFile);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      scope: 'global',
      globalHome,
      configPath: globalConfigPath(env),
      rulesRoot,
      config: nextCfg,
      wouldCreate: [
        globalConfigPath(env),
        ...(shouldWriteStarter ? [starterFile] : []),
      ],
    };
  }

  fs.mkdirSync(rulesRoot, { recursive: true });
  saveGlobalConfig(nextCfg, env);

  if (shouldWriteStarter) {
    const starter = [
      '---',
      'description: "Global personal engineering guidelines applied across all repositories"',
      'mode: always',
      'priority: 10',
      '---',
      '',
      '# Global Rules',
      '',
      'Keep global always-on instructions concise — they share Antigravity\'s 20,000-token rules budget with every project.',
      '',
    ].join('\n');
    fs.writeFileSync(starterFile, starter, 'utf8');
  }

  const sync = syncGlobal({ check: false, force, env });
  return {
    ok: sync.ok,
    dryRun: false,
    scope: 'global',
    globalHome,
    configPath: globalConfigPath(env),
    rulesRoot,
    config: nextCfg,
    createdStarter: shouldWriteStarter,
    sync,
  };
}

export function upsertGlobalRule({
  name,
  mode,
  description,
  paths,
  harnesses,
  priority,
  id,
  overrides,
  locked,
  lifecycle,
  body,
  sync = true,
  force = false,
  env = process.env,
}) {
  const rulesRoot = globalRulesDir(env);
  const relPath = normalizeRuleRelPath(name);
  const absPath = resolveInside(rulesRoot, relPath);

  const cleanPaths = Array.isArray(paths)
    ? [...new Set(paths.map((p) => String(p).trim().replace(/^\.\//, '')).filter(Boolean))]
    : [];
  const cleanHarnesses = Array.isArray(harnesses) ? [...new Set(harnesses.map(String))] : [];

  const fmData = {};
  const before = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : null;
  const previous = before === null ? {} : parseFrontmatter(before).data;
  for (const field of LIFECYCLE_FIELDS) {
    const value = lifecycle?.[field] ?? previous[field];
    if (value !== undefined) fmData[field] = value;
  }
  if (id !== undefined && id !== '') fmData.id = id;
  if (description !== undefined && description !== '') fmData.description = description;
  fmData.mode = mode;
  if (cleanPaths.length > 0) fmData.paths = cleanPaths;
  if (cleanHarnesses.length > 0) fmData.harnesses = cleanHarnesses;
  if (priority !== undefined && priority !== null) fmData.priority = priority;
  if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
  if (locked !== undefined) fmData.locked = Boolean(locked);

  const validation = validateRuleFrontmatter(fmData, `${rulesRoot}/${relPath}`);
  const globErrors = [];
  if (mode === 'glob' && cleanPaths.length > 0) {
    const analysis = analyzeClaudePaths(cleanPaths);
    globErrors.push(...analysis.errors);
  }
  if (validation.errors.length > 0 || globErrors.length > 0) {
    return {
      ok: false,
      scope: 'global',
      sourcePath: absPath,
      errors: [...validation.errors, ...globErrors],
      warnings: validation.warnings,
    };
  }

  const fm = serializeFrontmatter(fmData, {
    keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
    alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
  });
  const cleanBody = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const existed = before !== null;
  const change = { relPath, before, content: `${fm}\n${cleanBody}\n` };
  const syncResult = sync ? synchronizeGlobal(planGlobalProjections(env, change), { force, env, change }) : null;
  if (!sync) commitCanonicalChange(globalRulesDir(env), change);
  return {
    ok: syncResult ? syncResult.ok : true,
    scope: 'global',
    action: existed ? 'updated' : 'created',
    relPath,
    absPath,
    sourcePath: absPath,
    warnings: [...validation.warnings, ...(syncResult?.warnings ?? [])],
    errors: syncResult?.errors ?? [],
    sync: syncResult,
  };
}

export function removeGlobalRule(name, { sync = true, env = process.env } = {}) {
  const rulesRoot = globalRulesDir(env);
  const relPath = normalizeRuleRelPath(name);
  const absPath = resolveInside(rulesRoot, relPath);

  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      scope: 'global',
      errors: [`Global rule "${absPath}" does not exist`],
    };
  }

  const change = { relPath, before: fs.readFileSync(absPath, 'utf8'), content: null };
  const syncResult = sync ? synchronizeGlobal(planGlobalProjections(env, change), { env, change }) : null;
  if (!sync) commitCanonicalChange(rulesRoot, change);
  return {
    ok: syncResult ? syncResult.ok : true,
    scope: 'global',
    removed: absPath,
    errors: syncResult?.errors ?? [],
    warnings: syncResult?.warnings ?? [],
    sync: syncResult,
  };
}

export function auditGlobal(env = process.env) {
  const plan = planGlobalProjections(env);
  const budgets = plan.config.global.budgets;
  const findings = [];

  if (!plan.installed) {
    findings.push({
      severity: 'error',
      code: 'global_not_initialized',
      provider: 'cross-provider',
      file: globalConfigPath(env),
      message: 'Global rulebook is not initialized. Run rulebook init --global.',
      docUri: 'rulebook://docs/index',
    });
  }

  if (plan.needsMigration) {
    findings.push({
      severity: 'error',
      code: 'config_migration_required',
      provider: 'cross-provider',
      file: globalConfigPath(env),
      message: 'Global config uses legacy v1/v2 format. Run "rulebook config migrate --global --apply" (or rules_migrate_config with scope="global").',
      docUri: 'rulebook://docs/index',
    });
  }

  for (const lv of plan.lockedViolations || []) {
    findings.push({
      severity: 'error',
      code: lv.code,
      provider: 'cross-provider',
      file: lv.file,
      message: lv.message,
      docUri: 'rulebook://docs/index',
    });
  }

  for (const err of plan.errors) {
    if (plan.lockedViolations?.some((lv) => lv.message === err)) continue;
    findings.push({
      severity: 'error',
      code: /config version|Legacy singular/i.test(err) ? 'config_migration_required' : 'invalid_global_rule',
      provider: 'cross-provider',
      file: plan.rulesRoot,
      message: err,
      docUri: 'rulebook://docs/index',
    });
  }
  for (const warn of plan.warnings) {
    findings.push({
      severity: 'warning',
      code: 'global_rule_warning',
      provider: 'cross-provider',
      file: plan.rulesRoot,
      message: warn,
      docUri: 'rulebook://docs/index',
    });
  }

  let drift = null;
  if (plan.installed && plan.errors.length === 0) {
    drift = synchronizeGlobal(plan, { check: true, env });
    if (!drift.inSync && drift.conflicts.length === 0) {
      findings.push({
        severity: 'warning',
        code: 'global_projection_drift',
        provider: 'cross-provider',
        file: plan.globalHome,
        message: `Global harness projections are out of sync (${drift.created.length} to create, ${drift.updated.length} to update, ${drift.pruned.length} to prune). Run rulebook sync --global.`,
        docUri: 'rulebook://docs/index',
      });
    }
    for (const c of drift.conflicts) {
      findings.push({
        severity: 'error',
        code: 'global_conflict',
        provider: 'cross-provider',
        file: c.split(':')[0],
        message: c,
        docUri: 'rulebook://docs/index',
      });
    }
  }

  // Check global file size caps
  const agRoot = path.join(plan.harnessHomes.antigravity, 'AGENTS.md');
  const codexRoot = path.join(plan.harnessHomes.codex, 'AGENTS.md');
  const claudeRoot = path.join(plan.harnessHomes.claude, 'CLAUDE.md');

  const agBytes = Buffer.byteLength(plan.projections.get(agRoot)?.content ?? '', 'utf8');
  const codexBytes = Buffer.byteLength(plan.projections.get(codexRoot)?.content ?? '', 'utf8');
  const claudeContent = plan.projections.get(claudeRoot)?.content ?? '';
  const claudeLines = claudeContent ? claudeContent.split(/\r?\n/).length : 0;

  if (agBytes > budgets.agentsMdMaxBytes) {
    findings.push({
      severity: 'error',
      code: 'antigravity_global_agents_md_cap',
      provider: 'antigravity',
      file: agRoot,
      message: `Global Antigravity AGENTS.md is ${agBytes} bytes (exceeds ${budgets.agentsMdMaxBytes}-byte cap)`,
      docUri: 'rulebook://docs/antigravity/budgets-and-limits',
    });
  }
  if (codexBytes > budgets.codexCombinedMaxBytes) {
    findings.push({
      severity: 'warning',
      code: 'codex_global_agents_md_large',
      provider: 'codex',
      file: codexRoot,
      message: `Global Codex AGENTS.md is ${codexBytes} bytes (exceeds Codex's ${budgets.codexCombinedMaxBytes}-byte warning threshold)`,
      docUri: 'rulebook://docs/codex/budgets-and-limits',
    });
  }
  if (claudeLines > budgets.claudeRecommendedLines) {
    findings.push({
      severity: 'warning',
      code: 'claude_global_lines',
      provider: 'claude',
      file: claudeRoot,
      message: `Global Claude CLAUDE.md has ${claudeLines} lines (recommended < ${budgets.claudeRecommendedLines})`,
      docUri: 'rulebook://docs/claude/budgets-and-auditing',
    });
  }

  // Check stray .md files in ~/.codex/rules/
  const codexRulesDir = path.join(plan.harnessHomes.codex, 'rules');
  if (fs.existsSync(codexRulesDir)) {
    for (const entry of fs.readdirSync(codexRulesDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        findings.push({
          severity: 'error',
          code: 'codex_global_rules_markdown_ignored',
          provider: 'codex',
          file: path.join(codexRulesDir, entry.name),
          message: `Global ${entry.name} inside ~/.codex/rules/ is ignored by Codex (only Starlark *.rules execpolicy files load there)`,
          docUri: 'rulebook://docs/codex/execpolicy-rules',
        });
      }
    }
  }

  // Check unmanaged Antigravity global rules missing valid trigger
  const agRulesDir = path.join(plan.harnessHomes.antigravity, 'rules');
  if (fs.existsSync(agRulesDir)) {
    for (const entry of fs.readdirSync(agRulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md') || entry.name.toLowerCase() === 'readme.md') {
        continue;
      }
      const full = path.join(agRulesDir, entry.name);
      const raw = fs.readFileSync(full, 'utf8');
      if (raw.includes(GENERATED_PREFIX)) continue;
      const parsed = parseFrontmatter(raw);
      if (!parsed.hasFrontmatter || !VALID_ANTIGRAVITY_TRIGGERS.has(parsed.data.trigger)) {
        findings.push({
          severity: 'error',
          code: 'antigravity_global_missing_trigger',
          provider: 'antigravity',
          file: full,
          message: `Unmanaged global Antigravity rule "${full}" is missing a valid trigger and will be silently discarded`,
          docUri: 'rulebook://docs/antigravity/modular-rules',
        });
      }
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    ok: errorCount === 0,
    scope: 'global',
    globalHome: plan.globalHome,
    initialized: plan.installed,
    ruleCount: plan.rules.length,
    inSync: drift ? drift.inSync : false,
    summary: {
      errors: errorCount,
      warnings: warningCount,
      info: findings.filter((f) => f.severity === 'info').length,
    },
    resolvedHubOrder: plan.resolvedHubOrder,
    budgetByOrigin: plan.budgetByOrigin,
    budgets: {
      claudeGlobalMd: { path: claudeRoot, bytes: Buffer.byteLength(claudeContent, 'utf8'), lines: claudeLines },
      codexGlobalMd: { path: codexRoot, bytes: codexBytes, warningThresholdBytes: budgets.codexCombinedMaxBytes },
      antigravityGlobalMd: {
        path: agRoot,
        bytes: agBytes,
        estimatedTokens: estimateTokens(agBytes),
        capBytes: budgets.agentsMdMaxBytes,
        aggregateCapTokens: budgets.antigravityAlwaysMaxTokens,
      },
    },
    findings,
  };
}
