// Cross-harness static auditor: validates budgets, drift, frontmatter, globs,
// symlinks, and harness-specific hazards, linking every finding to bundled reference docs.

import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.mjs';
import {
  GENERATED_PREFIX,
  checkProjectPlan,
  planProjections,
} from './compiler.mjs';
import { pullHubRules } from './hub-pull.mjs';
/** @import {AuditOptions,AuditPaths,ProjectAudit,FileEntry,PullResult} from './hub-pull-contracts.mjs' */
/** @import {Finding,GlobalAudit} from './compiler-contracts.mjs' */
import { auditGlobal } from './global.mjs';
import { RULES_DIR_NAME, globalConfigPath, globalHubLockPath, loadGlobalConfig, toPosix } from './config.mjs';

const VALID_ANTIGRAVITY_TRIGGERS = new Set(['always_on', 'model_decision', 'glob', 'manual']);

/** @param {number} bytes @returns {number} */
function estimateTokens(bytes) {
  return Math.ceil(bytes / 4);
}

/** @param {string} dir @param {{skipDirs?:Set<string>,names?:ReadonlySet<string>|null}} [options] @param {FileEntry[]} [acc] @returns {FileEntry[]} */
function walkFiles(dir, { skipDirs = new Set(['.git', 'node_modules', '.rules']), names = null } = {}, acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (names && !entry.isDirectory() && !names.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      acc.push({ full, isSymlink: true, name: entry.name });
      continue;
    }
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      walkFiles(full, { skipDirs,names }, acc);
    } else if (entry.isFile()) {
      acc.push({ full, isSymlink: false, name: entry.name });
    }
  }
  return acc;
}

/** @param {string} repoRoot @param {string} fullPath @param {string} relPath @param {string} harness @param {Finding[]} findings @returns {void} */
function checkSymlinkTarget(repoRoot, fullPath, relPath, harness, findings) {
  let target;
  try {
    target = fs.realpathSync(fullPath);
  } catch {
    findings.push({
      severity: 'error',
      code: 'broken_symlink',
      provider: harness,
      file: relPath,
      message: `Broken or circular symlink at ${relPath}`,
      docUri:
        harness === 'claude'
          ? 'rulebook://docs/claude/imports-and-symlinks'
          : 'rulebook://docs/antigravity/rules-discovery',
    });
    return;
  }

  const rootReal = fs.realpathSync(repoRoot);
  const insideRepo = target === rootReal || target.startsWith(rootReal + path.sep);
  if (harness === 'claude' && !insideRepo && relPath.startsWith('.claude/rules/')) {
    const raw = fs.statSync(target).isFile() ? fs.readFileSync(target, 'utf8') : '';
    const parsed = parseFrontmatter(raw);
    if (parsed.data.paths) {
      findings.push({
        severity: 'error',
        code: 'claude_external_symlink_paths_dropped',
        provider: 'claude',
        file: relPath,
        message: `External symlink "${relPath}" has a "paths" field — Claude Code drops path-scoped rules symlinked from outside the working directory even after approval`,
        docUri: 'rulebook://docs/claude/imports-and-symlinks',
      });
    } else {
      findings.push({
        severity: 'warning',
        code: 'claude_external_symlink_approval',
        provider: 'claude',
        file: relPath,
        message: `External symlink "${relPath}" requires interactive approval per project and is skipped in desktop Cowork sessions`,
        docUri: 'rulebook://docs/claude/imports-and-symlinks',
      });
    }
  }
}

/** @param {PullResult} hubCheck @param {Finding[]} findings @param {AuditPaths} paths @returns {void} */
export function appendHubCheckFindings(hubCheck, findings, { configFile, lockFile, syncCmd }) {
  if ('error' in hubCheck) {
    findings.push({severity:'error',code:'hub_unresolved',provider:'cross-provider',file:configFile,
      message:hubCheck.error,docUri:'rulebook://docs/index'});
    return;
  }
  const tampered='lockedTampered' in hubCheck ? hubCheck.lockedTampered : undefined;
  if (tampered?.length) {
    for (const msg of tampered) {
      findings.push({
        severity: 'error',
        code: 'locked_rule_tampered',
        provider: 'cross-provider',
        file: msg.split(':',1).join(''),
        message: msg,
        docUri: 'rulebook://docs/index',
      });
    }
  }

  if ('conflicts' in hubCheck && hubCheck.conflicts.length) {
    for (const c of hubCheck.conflicts) {
      if (tampered?.includes(c)) continue;
      findings.push({
        severity: 'warning',
        code: 'hub_local_modification',
        provider: 'cross-provider',
        file: c.split(':',1).join(''),
        message: c,
        docUri: 'rulebook://docs/index',
      });
    }
    return;
  }

  if (!hubCheck.ok && hubCheck.errors?.length > 0) {
    for (const e of hubCheck.errors) {
      const isLockedExcluded = e.startsWith('locked_rule_excluded:');
      const isCycle = /Circular (hub|pack) inheritance/i.test(e);
      const isRefConflict = /conflicting transitive ref pins/i.test(e);
      const isMigration = /requires v3 migration/i.test(e);
      const isHardError = isLockedExcluded || isCycle || isRefConflict || isMigration;
      const code = isLockedExcluded
        ? 'locked_rule_excluded'
        : isCycle
          ? 'hub_inheritance_cycle'
          : isRefConflict
            ? 'hub_ref_conflict'
            : isMigration
              ? 'config_migration_required'
              : 'hub_unresolved';
      findings.push({
        severity: isHardError ? 'error' : 'warning',
        code,
        provider: 'cross-provider',
        file: configFile,
        message: e,
        docUri: 'rulebook://docs/index',
      });
    }
    return;
  }

  if (!hubCheck.inSync && hubCheck.resolvedOrder) {
    const hubNames = hubCheck.resolvedOrder?.length > 0
      ? hubCheck.resolvedOrder.join(', ')
      : 'centralized hubs';
    findings.push({
      severity: 'warning',
      code: 'hub_behind_upstream',
      provider: 'cross-provider',
      file: lockFile,
      message: `Centralized hub(s) [${hubNames}] have updates (${hubCheck.added.length} added, ${hubCheck.updated.length} updated, ${hubCheck.pruned.length} pruned). Run ${syncCmd}.`,
      docUri: 'rulebook://docs/index',
    });
  }
}

// Keep a trailing empty line in nonempty documents to match the CLI budget report.
/** @param {string} content @returns {number} */
export function documentLineCount(content) {
  return content ? content.split(/\r?\n/).length : 0;
}

// An explicit projection takes precedence, including an intentionally empty document.
/** @param {string} root @param {string|undefined} projected @returns {string} */
export function auditRootContent(root,projected) {
  if (projected !== undefined) return projected;
  const file=path.join(root,'AGENTS.md');
  return fs.existsSync(file) ? fs.readFileSync(file,'utf8') : '';
}

/**
 * @param {string} repoRoot @param {AuditOptions} [options] @returns {ProjectAudit}
 * Run a full deterministic cross-harness audit on `repoRoot`.
 */
export function auditRepo(repoRoot, { env = process.env } = {}) {
  const root = path.resolve(repoRoot);
  /** @type {Finding[]} */
  const findings = [];
  const plan = planProjections(root);
  const budgets = plan.config.budgets;

  if (!plan.configExists) {
    findings.push({
      severity: 'error',
      code: 'not_initialized',
      provider: 'cross-provider',
      file: `${RULES_DIR_NAME}/config.json`,
      message: 'Canonical rulebook is not initialized (.rules/config.json missing). Run rulebook init or migrate.',
      docUri: 'rulebook://docs/index',
    });
  }

  if (plan.needsMigration) {
    findings.push({
      severity: 'error',
      code: 'config_migration_required',
      provider: 'cross-provider',
      file: `${RULES_DIR_NAME}/config.json`,
      message: 'Project config uses legacy v1/v2 schema. Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).',
      docUri: 'rulebook://docs/index',
    });
  }

  // Check for personal absolute paths leaked into committed .rules/config.json hub subscriptions
  for (const sub of plan.config.hubs) {
    const rawHubPath = sub?.path;
    if (typeof rawHubPath === 'string' && (path.isAbsolute(rawHubPath) || rawHubPath.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(rawHubPath))) {
      findings.push({
        severity: 'error',
        code: 'hub_absolute_path_in_config',
        provider: 'cross-provider',
        file: `${RULES_DIR_NAME}/config.json`,
        message: `Committed .rules/config.json contains machine-specific hubs[].path "${rawHubPath}" for hub "${sub.name || '<unnamed>'}". Register local hubs in ~/.config/rulebook/config.json or .rules/local.json and reference by name instead.`,
        docUri: 'rulebook://docs/index',
      });
    }
  }

  // Check multi-hub freshness, lock tampering, cycles, and ref conflicts when any hub subscription is enabled
  const enabledHubs = (plan.config.hubs).filter((h) => h && h.enabled !== false);
  if (plan.configExists && !plan.needsMigration && enabledHubs.length > 0) {
    const hubCheck = pullHubRules({ repoRoot: root, scope: 'project', check: true, env });
    appendHubCheckFindings(hubCheck, findings, {
      configFile: `${RULES_DIR_NAME}/config.json`,
      lockFile: `${RULES_DIR_NAME}/hub-lock.json`,
      syncCmd: 'rulebook hub sync',
    });
  }

  for (const lv of plan.lockedViolations) {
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
    if (plan.needsMigration && /config version|Legacy singular/i.test(err)) continue;
    // A mode diagnostic lists 'glob' among the allowed values. Classify the diagnostic,
    // independent of its filename and the list of suggested modes.
    const detail=err.replace(/^.*?\.md: /i,'');
    const isBrace = /brace (?:expansion|budget)|expand braces/i.test(detail);
    const isGlob = !/^(?:invalid mode|missing required frontmatter)/i.test(detail) && /glob|bracket/i.test(detail);
    findings.push({
      severity: 'error',
      code: isBrace ? 'claude_brace_budget' : isGlob ? 'invalid_glob' : 'invalid_canonical_rule',
      provider: isBrace ? 'claude' : 'cross-provider',
      file: RULES_DIR_NAME,
      message: err,
      docUri: isBrace || isGlob ? 'rulebook://docs/claude/modular-rules' : 'rulebook://docs/index',
    });
  }

  for (const warn of plan.warnings) {
    const isAntigravity = /antigravity/i.test(warn);
    findings.push({
      severity: 'warning',
      code: isAntigravity ? 'antigravity_glob_normalization' : 'canonical_rule_warning',
      provider: isAntigravity ? 'antigravity' : 'cross-provider',
      file: RULES_DIR_NAME,
      message: warn,
      docUri: isAntigravity ? 'rulebook://docs/antigravity/modular-rules' : 'rulebook://docs/index',
    });
  }

  // 1. Drift check against generated projections
  let drift = null;
  if (plan.configExists && plan.errors.length === 0) {
    drift = checkProjectPlan(root, plan);
    for (const c of drift.conflicts) {
      findings.push({
        severity: 'error',
        code: 'unmanaged_projection_conflict',
        provider: 'cross-provider',
        file: c.split(':',1).join(''),
        message: c,
        docUri: 'rulebook://docs/index',
      });
    }
    if (!drift.inSync && drift.conflicts.length === 0) {
      const changed = [...drift.created, ...drift.updated, ...drift.pruned];
      findings.push({
        severity: 'warning',
        code: 'projection_drift',
        provider: 'cross-provider',
        file: changed.join(', ') || '.rules/.manifest.json',
        message: `Generated harness projections are out of sync with .rules/ (${drift.created.length} to create, ${drift.updated.length} to update, ${drift.pruned.length} to prune). Run rulebook sync.`,
        docUri: 'rulebook://docs/index',
      });
    }
  }

  // 2. Budget calculations (AGENTS.md, Codex combined AGENTS.md, Antigravity per-file & aggregate tokens, Claude lines)
  const agentsMdContent = auditRootContent(root,plan.projections.get('AGENTS.md')?.content);
  const agentsMdBytes = Buffer.byteLength(agentsMdContent, 'utf8');
  const agentsMdLines = documentLineCount(agentsMdContent);

  // Find nested AGENTS.md files for Codex combined 32 KiB budget
  const nestedAgentsFiles = walkFiles(root,{names:new Set(['AGENTS.md','AGENTS.override.md'])})
    .filter((f) => !f.isSymlink)
    .map((f) => toPosix(path.relative(root, f.full)))
    .filter((rel) => rel !== 'AGENTS.md');

  // Select one document per directory. Sibling subtrees never share a Codex context.
  /** @type {Map<string,number>} */
  const selected = new Map();
  let rootBytes=agentsMdBytes;
  for (const rel of nestedAgentsFiles) {
    const dir = path.posix.dirname(rel);
    if (dir === '.') {
      rootBytes=fs.statSync(path.join(root,rel)).size;
    } else if (!selected.has(dir) || path.posix.basename(rel) === 'AGENTS.override.md') {
      selected.set(dir, fs.statSync(path.join(root, rel)).size);
    }
  }
  let codexCombinedBytes = rootBytes;
  for (const dir of selected.keys()) {
    let bytes = rootBytes;
    for (let parent = dir; parent !== '.'; parent = path.posix.dirname(parent)) {
      bytes += selected.get(parent) ?? 0;
    }
    codexCombinedBytes = Math.max(codexCombinedBytes, bytes);
  }

  if (agentsMdBytes > budgets.agentsMdMaxBytes) {
    findings.push({
      severity: 'error',
      code: 'antigravity_agents_md_cap',
      provider: 'antigravity',
      file: 'AGENTS.md',
      message: `AGENTS.md is ${agentsMdBytes} bytes, exceeding Antigravity's ${budgets.agentsMdMaxBytes}-byte per-file truncation cap`,
      docUri: 'rulebook://docs/antigravity/budgets-and-limits',
    });
  } else if (agentsMdBytes > Math.floor(budgets.agentsMdMaxBytes * 0.85)) {
    findings.push({
      severity: 'warning',
      code: 'antigravity_agents_md_near_cap',
      provider: 'antigravity',
      file: 'AGENTS.md',
      message: `AGENTS.md is ${agentsMdBytes} bytes (${Math.round((agentsMdBytes / budgets.agentsMdMaxBytes) * 100)}% of Antigravity's ${budgets.agentsMdMaxBytes}-byte cap)`,
      docUri: 'rulebook://docs/antigravity/budgets-and-limits',
    });
  }

  if (codexCombinedBytes > budgets.codexCombinedMaxBytes) {
    findings.push({
      severity: 'error',
      code: 'codex_combined_agents_md_cap',
      provider: 'codex',
      file: 'AGENTS.md',
      message: `Largest project instruction chain totals ${codexCombinedBytes} bytes, exceeding Codex's default ${budgets.codexCombinedMaxBytes}-byte project_doc_max_bytes cap (deeper files will be truncated or dropped)`,
      docUri: 'rulebook://docs/codex/budgets-and-limits',
    });
  }

  if (agentsMdLines > budgets.claudeRecommendedLines) {
    findings.push({
      severity: 'warning',
      code: 'claude_agents_md_lines',
      provider: 'claude',
      file: 'AGENTS.md',
      message: `AGENTS.md has ${agentsMdLines} lines (Claude Code recommends < ${budgets.claudeRecommendedLines} lines for optimal adherence; move domain rules to mode: glob or on-demand)`,
      docUri: 'rulebook://docs/claude/budgets-and-auditing',
    });
  }

  // Check per-file Antigravity 24 KB cap on projected modular rules
  let antigravityAlwaysBytes = agentsMdBytes;
  for (const [rel, proj] of plan.projections.entries()) {
    if (!rel.startsWith('.agents/rules/')) continue;
    const bytes = Buffer.byteLength(proj.content, 'utf8');
    if (bytes > budgets.antigravityRuleMaxBytes) {
      findings.push({
        severity: 'error',
        code: 'antigravity_rule_file_cap',
        provider: 'antigravity',
        file: rel,
        message: `${rel} is ${bytes} bytes, exceeding Antigravity's ${budgets.antigravityRuleMaxBytes}-byte per-file truncation cap`,
        docUri: 'rulebook://docs/antigravity/budgets-and-limits',
      });
    }
  }

  // 3. A local file can suppress native discovery, but not an explicit project rule import.
  const hasClaudeRuleImport = plan.config.claudeShim === 'rules' && drift?.unchanged.some((rel) => {
    const projection = plan.projections.get(rel);
    return projection?.harness === 'claude' && projection.mode === 'always' && rel.startsWith('.claude/rules/');
  });
  if (!hasClaudeRuleImport && fs.existsSync(path.join(root, 'CLAUDE.local.md')) && !fs.existsSync(path.join(root, 'CLAUDE.md'))) {
    findings.push({
      severity: 'warning',
      code: 'claude_local_shadows_agents_md',
      provider: 'claude',
      file: 'CLAUDE.local.md',
      message: 'CLAUDE.local.md exists without a root CLAUDE.md — under Claude Code default instructionFiles ("claude-md-or-agents-md"), CLAUDE.local.md silently suppresses root AGENTS.md',
      docUri: 'rulebook://docs/claude/rules-discovery',
    });
  }

  // 4. Hazard: Markdown files mistakenly placed inside .codex/rules/
  const codexRulesDir = path.join(root, '.codex', 'rules');
  if (fs.existsSync(codexRulesDir)) {
    const codexEntries = walkFiles(codexRulesDir, { skipDirs: new Set() });
    for (const entry of codexEntries) {
      const rel = toPosix(path.relative(root, entry.full));
      if (entry.name.toLowerCase().endsWith('.md')) {
        findings.push({
          severity: 'error',
          code: 'codex_rules_markdown_ignored',
          provider: 'codex',
          file: rel,
          message: `${rel} is ignored by Codex — .codex/rules/ ONLY loads Starlark *.rules execpolicy files, never Markdown prompt rules`,
          docUri: 'rulebook://docs/codex/execpolicy-rules',
        });
      }
      if (entry.isSymlink && entry.name.toLowerCase().endsWith('.rules')) {
        findings.push({
          severity: 'warning',
          code: 'codex_execpolicy_symlink_ignored',
          provider: 'codex',
          file: rel,
          message: `${rel} is a symlink — Codex execpolicy collection checks DirEntry::file_type().is_file() and does not follow symlinks`,
          docUri: 'rulebook://docs/codex/execpolicy-rules',
        });
      }
    }
  }

  // 5. Hazard: Unmanaged Antigravity rules without valid trigger, nested subdirs, or array globs
  const agRulesDir = path.join(root, '.agents', 'rules');
  const agRulesJson = path.join(root, '.agents', 'rules.json');
  if (fs.existsSync(agRulesDir)) {
    const entries = fs.readdirSync(agRulesDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(agRulesDir, entry.name);
      const rel = toPosix(path.relative(root, full));
      if (entry.isSymbolicLink()) {
        checkSymlinkTarget(root, full, rel, 'antigravity', findings);
        continue;
      }
      if (entry.isDirectory()) {
        if (!fs.existsSync(agRulesJson)) {
          findings.push({
            severity: 'warning',
            code: 'antigravity_nested_rules_ignored',
            provider: 'antigravity',
            file: rel,
            message: `Nested directory "${rel}" under .agents/rules/ is ignored by Antigravity unless registered in .agents/rules.json (rulebook flattens generated rules automatically)`,
            docUri: 'rulebook://docs/antigravity/modular-rules',
          });
        }
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.md') && entry.name.toLowerCase() !== 'readme.md') {
        const raw = fs.readFileSync(full, 'utf8');
        if (raw.includes(GENERATED_PREFIX)) continue;
        const parsed = parseFrontmatter(raw);
        const trigger = parsed.data['trigger'];
        if (!parsed.hasFrontmatter || typeof trigger !== 'string' || !VALID_ANTIGRAVITY_TRIGGERS.has(trigger)) {
          findings.push({
            severity: 'error',
            code: 'antigravity_missing_trigger',
            provider: 'antigravity',
            file: rel,
            message: `Unmanaged Antigravity rule "${rel}" is missing a valid snake_case "trigger" (always_on | model_decision | glob | manual) and will be silently discarded`,
            docUri: 'rulebook://docs/antigravity/modular-rules',
          });
        } else {
          if (trigger === 'always_on') {
            antigravityAlwaysBytes += Buffer.byteLength(raw, 'utf8');
          }
          if (trigger === 'glob') {
            const g = parsed.data['globs'] ?? parsed.data['glob'];
            if (Array.isArray(g)) {
              findings.push({
                severity: 'error',
                code: 'antigravity_globs_array',
                provider: 'antigravity',
                file: rel,
                message: `Unmanaged Antigravity rule "${rel}" uses a YAML array for "globs" — Antigravity requires a single comma-separated string`,
                docUri: 'rulebook://docs/antigravity/modular-rules',
              });
            } else if (typeof g === 'string' && /\{[^}]+,[^}]+\}/.test(g)) {
              findings.push({
                severity: 'warning',
                code: 'antigravity_globs_braces',
                provider: 'antigravity',
                file: rel,
                message: `Unmanaged Antigravity rule "${rel}" uses brace syntax in "globs" — Antigravity does not expand braces; split into comma-separated patterns`,
                docUri: 'rulebook://docs/antigravity/modular-rules',
              });
            }
          }
        }
      }
    }
  }

  // 6. Antigravity aggregate always-on token budget estimate (~20,000 tokens)
  const antigravityAlwaysTokens = estimateTokens(antigravityAlwaysBytes);
  if (antigravityAlwaysTokens > budgets.antigravityAlwaysMaxTokens) {
    findings.push({
      severity: 'warning',
      code: 'antigravity_always_token_budget',
      provider: 'antigravity',
      file: 'AGENTS.md',
      message: `Estimated always-on rules (~${antigravityAlwaysTokens} tokens) exceed Antigravity's ${budgets.antigravityAlwaysMaxTokens}-token aggregate budget (largest rules will be demoted to pointers)`,
      docUri: 'rulebook://docs/antigravity/budgets-and-limits',
    });
  }

  // 7. Symlink checks in .claude/rules/ and root CLAUDE.md / AGENTS.md
  for (const rootFile of ['CLAUDE.md', 'AGENTS.md']) {
    const abs = path.join(root, rootFile);
    if (fs.existsSync(abs) || fs.lstatSync(abs, { throwIfNoEntry: false })) {
      const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        checkSymlinkTarget(root, abs, rootFile, rootFile === 'CLAUDE.md' ? 'claude' : 'antigravity', findings);
      }
    }
  }
  const claudeRulesDir = path.join(root, '.claude', 'rules');
  if (fs.existsSync(claudeRulesDir)) {
    const claudeEntries = walkFiles(claudeRulesDir, { skipDirs: new Set() });
    for (const entry of claudeEntries) {
      if (entry.isSymlink) {
        checkSymlinkTarget(root, entry.full, toPosix(path.relative(root, entry.full)), 'claude', findings);
      }
    }
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    ok: errorCount === 0,
    repoRoot: root,
    initialized: plan.configExists,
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
      agentsMd: {
        bytes: agentsMdBytes,
        lines: agentsMdLines,
        estimatedTokens: estimateTokens(agentsMdBytes),
        antigravityCapBytes: budgets.agentsMdMaxBytes,
        claudeRecommendedLines: budgets.claudeRecommendedLines,
      },
      codexCombinedAgentsMd: {
        bytes: codexCombinedBytes,
        nestedFiles: nestedAgentsFiles,
        capBytes: budgets.codexCombinedMaxBytes,
      },
      antigravityAlwaysOn: {
        bytes: antigravityAlwaysBytes,
        estimatedTokens: antigravityAlwaysTokens,
        capTokens: budgets.antigravityAlwaysMaxTokens,
      },
    },
    findings,
  };
}

// Global audit augmented with multi-hub freshness, lock tampering, and inheritance checks.
/** @param {NodeJS.ProcessEnv} [env] @returns {GlobalAudit} */
export function auditGlobalRepo(env = process.env) {
  const base = auditGlobal(env);
  const loaded = loadGlobalConfig(env);
  const enabledHubs = (loaded.config.global.hubs).filter((h) => h && h.enabled !== false);
  if (loaded.config.global.installed && !loaded.needsMigration && enabledHubs.length > 0) {
    const hubCheck = pullHubRules({ scope: 'global', check: true, env });
    appendHubCheckFindings(hubCheck, base.findings, {
      configFile: globalConfigPath(env),
      lockFile: globalHubLockPath(env),
      syncCmd: 'rulebook hub sync --global',
    });
    const errorCount = base.findings.filter((f) => f.severity === 'error').length;
    const warningCount = base.findings.filter((f) => f.severity === 'warning').length;
    base.summary = {
      errors: errorCount,
      warnings: warningCount,
      info: base.findings.filter((f) => f.severity === 'info').length,
    };
    base.ok = errorCount === 0;
  }
  return base;
}
