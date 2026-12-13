// Brownfield migrator: discovers existing Claude Code, Codex, Antigravity, and Cursor
// rules and imports them cleanly into `.rules/`, leaving `.codex/rules/*.rules` untouched.

import { journalLocation, recoverFiles, commitDurably } from './journal.mjs';
/** @import { MigrationFields, MigrationPlan, MigrationResult, MigrationOptions } from './migration-contracts.mjs' */
/** @import { Mode } from './simulation.mts' */
/** @import { YamlValue } from './frontmatter-contracts.mjs' */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.mjs';
import { fromCommaGlobs } from './globs.mjs';
import { GENERATED_PREFIX, applySync } from './compiler.mjs';
import {
  DEFAULT_CONFIG,
  RULES_DIR_NAME,
  configPath,
  normalizeConfig,
  resolveInside,
  rulesDir,
  slugFromRelPath,
  toPosix,
} from './config.mjs';

/** @param {string} dir @param {string[]} extensions @param {string[]} [acc] @returns {string[]} */
function walkDir(dir, extensions, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(full, extensions, acc);
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if (extensions.some((ext) => lower.endsWith(ext))) {
        acc.push(full);
      }
    }
  }
  return acc;
}

/** @param {string} baseRel @param {Set<string>} usedTargets @returns {string} */
function uniqueTargetRel(baseRel, usedTargets) {
  let candidate = toPosix(baseRel);
  if (!usedTargets.has(candidate)) {
    usedTargets.add(candidate);
    return candidate;
  }
  const ext = path.extname(candidate);
  const stem = candidate.slice(0, -ext.length);
  let idx = 2;
  while (usedTargets.has(`${stem}-${idx}${ext}`)) idx += 1;
  candidate = `${stem}-${idx}${ext}`;
  usedTargets.add(candidate);
  return candidate;
}

/** @param {string} body @param {string} fallbackLabel @returns {string} */
function inferDescription(body, fallbackLabel) {
  const heading = body.match(/^#\s+(.+)$/m);
  if (heading?.[1]) return heading[1].trim();
  const firstLine = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('<!--'));
  if (firstLine) return firstLine.slice(0, 140);
  return `Migrated rules from ${fallbackLabel}`;
}

/** @param {YamlValue|undefined} value @returns {string|string[]} */
function legacyGlobs(value) {
  return Array.isArray(value) ? value.map(String) : String(value ?? '');
}

/**
 * @param {string} repoRoot
 * @param {Map<string,string|null>} [originals]
 * @returns {MigrationPlan}
 * Discover existing harness-specific rule files and build a deterministic migration plan.
 */
export function scanLegacyRules(repoRoot, originals = new Map()) {
  /** @param {string} file @returns {string} */
  function readSource(file) {
    const raw = fs.readFileSync(file, 'utf8');
    originals.set(file, raw);
    return raw;
  }
  const root = path.resolve(repoRoot);
  /** @type {MigrationPlan['items']} */
  const items = [];
  const preserved = [];
  const skipped = [];
  const usedTargets = new Set();

  // Reserve any existing canonical rules so migration never clobbers them
  if (fs.existsSync(rulesDir(root))) {
    for (const full of walkDir(rulesDir(root), ['.md'])) {
      usedTargets.add(toPosix(path.relative(rulesDir(root), full)));
    }
  }

  // 1. Standalone root files: AGENTS.md, CLAUDE.md, .claude/CLAUDE.md, GEMINI.md
  const rootCandidates = [
    { rel: 'AGENTS.md', sourceHarness: 'shared', target: 'core.md', priority: 10 },
    { rel: 'CLAUDE.md', sourceHarness: 'claude', target: 'claude-core.md', priority: 20 },
    { rel: '.claude/CLAUDE.md', sourceHarness: 'claude', target: 'claude-core.md', priority: 25 },
    { rel: 'GEMINI.md', sourceHarness: 'antigravity', target: 'gemini-core.md', priority: 30 },
  ];

  let hasCore = usedTargets.has('core.md');
  for (const cand of rootCandidates) {
    const abs = path.join(root, cand.rel);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      skipped.push({ source: cand.rel, reason: 'symlink (avoid duplicating target)' });
      continue;
    }
    const raw = readSource(abs);
    if (raw.includes(GENERATED_PREFIX)) {
      skipped.push({ source: cand.rel, reason: 'already managed by rulebook' });
      continue;
    }
    if (cand.rel === 'CLAUDE.md' && raw.trim() === '@AGENTS.md') {
      skipped.push({ source: cand.rel, reason: 'already an @AGENTS.md shim' });
      continue;
    }
    const parsed = parseFrontmatter(raw);
    const body = parsed.body.trim();
    if (!body) {
      skipped.push({ source: cand.rel, reason: 'empty file' });
      continue;
    }

    const desiredTarget = !hasCore ? 'core.md' : cand.target;
    if (desiredTarget === 'core.md') hasCore = true;
    const targetRel = uniqueTargetRel(desiredTarget, usedTargets);

    items.push({
      source: cand.rel,
      sourceHarness: cand.sourceHarness,
      targetRel,
      targetPath: `${RULES_DIR_NAME}/${targetRel}`,
      frontmatter: {
        description: String(parsed.data.description || '') || inferDescription(body, cand.rel),
        mode: 'always',
        priority: cand.priority,
      },
      body,
      supersededOnSync: cand.rel === 'AGENTS.md' || cand.rel === 'CLAUDE.md',
    });
  }

  // 2. .claude/rules/**/*.md
  const claudeDir = path.join(root, '.claude', 'rules');
  for (const full of walkDir(claudeDir, ['.md'])) {
    const relFromRepo = toPosix(path.relative(root, full));
    const raw = readSource(full);
    if (raw.includes(GENERATED_PREFIX)) {
      skipped.push({ source: relFromRepo, reason: 'already managed by rulebook' });
      continue;
    }
    const parsed = parseFrontmatter(raw);
    const body = parsed.body.trim();
    if (!body) {
      skipped.push({ source: relFromRepo, reason: 'empty file' });
      continue;
    }

    const relInside = toPosix(path.relative(claudeDir, full));
    const rawPaths = parsed.data.paths;
    const paths = rawPaths
      ? (Array.isArray(rawPaths) ? rawPaths.map(String) : fromCommaGlobs(String(rawPaths)))
      : [];
    const mode = paths.length > 0 ? 'glob' : 'always';
    const targetRel = uniqueTargetRel(relInside, usedTargets);
    /** @type {MigrationFields} */
    const fm = {
      description: String(parsed.data.description || '') || inferDescription(body, relFromRepo),
      mode,
    };
    if (mode === 'glob') fm.paths = paths;

    items.push({
      source: relFromRepo,
      sourceHarness: 'claude',
      targetRel,
      targetPath: `${RULES_DIR_NAME}/${targetRel}`,
      frontmatter: fm,
      body,
      supersededOnSync: true,
    });
  }

  // 3. .agents/rules/**/*.md
  const agDir = path.join(root, '.agents', 'rules');
  for (const full of walkDir(agDir, ['.md'])) {
    const relFromRepo = toPosix(path.relative(root, full));
    if (path.basename(full).toLowerCase() === 'readme.md') continue;
    const raw = readSource(full);
    if (raw.includes(GENERATED_PREFIX)) {
      skipped.push({ source: relFromRepo, reason: 'already managed by rulebook' });
      continue;
    }
    const parsed = parseFrontmatter(raw);
    const body = parsed.body.trim();
    if (!body) {
      skipped.push({ source: relFromRepo, reason: 'empty file' });
      continue;
    }

    const relInside = toPosix(path.relative(agDir, full));
    const trigger = parsed.data['trigger'];
    /** @type {Mode} */
    let mode = 'always';
    /** @type {readonly string[]} */
    let paths = [];
    if (trigger === 'glob') {
      mode = 'glob';
      paths = fromCommaGlobs(legacyGlobs(parsed.data['globs'] ?? parsed.data['glob']), { stripLeadingGlobstar: true });
    } else if (trigger === 'model_decision') {
      mode = 'on-demand';
    } else if (trigger === 'manual') {
      mode = 'manual';
    }

    if (mode === 'glob' && paths.length === 0) {
      mode = 'on-demand';
    }

    const targetRel = uniqueTargetRel(relInside, usedTargets);
    /** @type {MigrationFields} */
    const fm = {
      description: String(parsed.data.description || '') || inferDescription(body, relFromRepo),
      mode,
    };
    if (mode === 'glob') fm.paths = paths;

    items.push({
      source: relFromRepo,
      sourceHarness: 'antigravity',
      targetRel,
      targetPath: `${RULES_DIR_NAME}/${targetRel}`,
      frontmatter: fm,
      body,
      supersededOnSync: true,
    });
  }

  // 4. .cursor/rules/**/*.mdc
  const cursorDir = path.join(root, '.cursor', 'rules');
  for (const full of walkDir(cursorDir, ['.mdc'])) {
    const relFromRepo = toPosix(path.relative(root, full));
    const raw = readSource(full);
    const parsed = parseFrontmatter(raw);
    const body = parsed.body.trim();
    if (!body) {
      skipped.push({ source: relFromRepo, reason: 'empty file' });
      continue;
    }

    const paths = fromCommaGlobs(legacyGlobs(parsed.data['globs']), { stripLeadingGlobstar: true });
    /** @type {Mode} */
    let mode = 'manual';
    if (parsed.data['alwaysApply'] === true) mode = 'always';
    else if (paths.length > 0) mode = 'glob';
    else if (String(parsed.data.description || '').trim()) mode = 'on-demand';

    const stem = slugFromRelPath(toPosix(path.relative(cursorDir, full)).replace(/\.mdc$/i, ''));
    const targetRel = uniqueTargetRel(`${stem}.md`, usedTargets);
    /** @type {MigrationFields} */
    const fm = {
      description: String(parsed.data.description || '') || inferDescription(body, relFromRepo),
      mode,
    };
    if (mode === 'glob') fm.paths = paths;

    items.push({
      source: relFromRepo,
      sourceHarness: 'cursor',
      targetRel,
      targetPath: `${RULES_DIR_NAME}/${targetRel}`,
      frontmatter: fm,
      body,
      supersededOnSync: false,
    });
  }

  // 5. Explicitly preserve local & execpolicy files (never migrate as markdown prompt rules)
  if (fs.existsSync(path.join(root, 'CLAUDE.local.md'))) {
    preserved.push({
      path: 'CLAUDE.local.md',
      kind: 'claude-local',
      reason: 'Personal gitignored Claude Code instructions (preserved untouched)',
    });
  }
  const codexRulesDir = path.join(root, '.codex', 'rules');
  for (const full of walkDir(codexRulesDir, ['.rules'])) {
    preserved.push({
      path: toPosix(path.relative(root, full)),
      kind: 'codex-execpolicy',
      reason: 'Starlark command execution policy (not Markdown prompt rules; preserved untouched)',
    });
  }

  return {
    repoRoot: root,
    items,
    preserved,
    skipped,
  };
}

/**
 * @param {string} repoRoot
 * @param {MigrationOptions} [options]
 * @returns {MigrationResult}
 * Preview or execute migration of legacy harness rules into canonical `.rules/`.
 */
export function migrateRepo(
  repoRoot,
  {
    dryRun = true,
    harnesses = DEFAULT_CONFIG.harnesses,
    removeLegacy = false,
    onWrite,
  } = {},
) {
  const root = path.resolve(repoRoot);
  const baseDir = rulesDir(root);
  const location = journalLocation(baseDir);
  if (!dryRun) recoverFiles(location);
  /** @type {Map<string,string|null>} */
  const originals = new Map();
  const scan = scanLegacyRules(root, originals);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      repoRoot: root,
      planned: scan.items.map((item) => ({
        source: item.source,
        sourceHarness: item.sourceHarness,
        targetPath: item.targetPath,
        mode: item.frontmatter.mode,
        paths: item.frontmatter.paths ?? [],
        description: item.frontmatter.description,
      })),
      preserved: scan.preserved,
      skipped: scan.skipped,
    };
  }

  /** @type {Map<string,string|null>} */
  const desired = new Map();
  const cfgFile = configPath(root);
  if (!fs.existsSync(cfgFile)) {
    const cfg = normalizeConfig({ harnesses });
    originals.set(cfgFile, null);
    desired.set(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`);
  }

  const migrated = [];
  const removedLegacy = [];

  for (const item of scan.items) {
    const destAbs = resolveInside(baseDir, item.targetRel);
    originals.set(destAbs, null);
    const fm = serializeFrontmatter(item.frontmatter, {
      keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority'],
      alwaysQuoteKeys: new Set(['description', 'paths']),
    });
    desired.set(destAbs, `${fm}\n${item.body}\n`);
    migrated.push({
      source: item.source,
      targetPath: item.targetPath,
      mode: item.frontmatter.mode,
    });

    // Remove legacy .claude/rules or .agents/rules source files that have been imported
    // so they don't linger unmanaged or conflict with sync projections.
    const shouldDelete =
      (item.supersededOnSync && item.source !== 'AGENTS.md' && item.source !== 'CLAUDE.md') ||
      (removeLegacy && !['AGENTS.md', 'CLAUDE.md'].includes(item.source));
    if (shouldDelete) {
      const srcAbs = resolveInside(root, item.source);
      desired.set(srcAbs, null);
      removedLegacy.push(item.source);
    }
  }

  commitDurably(location, desired, originals, onWrite);

  // Force-sync AGENTS.md and CLAUDE.md when we just migrated them into .rules/
  const migratedRoot = scan.items.some((i) => i.source === 'AGENTS.md' || i.source === 'CLAUDE.md');
  const sync = applySync(root, { check: false, force: migratedRoot });

  return {
    ok: sync.ok,
    dryRun: false,
    repoRoot: root,
    migrated,
    removedLegacy,
    preserved: scan.preserved,
    skipped: scan.skipped,
    sync,
  };
}
