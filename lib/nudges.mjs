// Intelligent, delta-fingerprinted lifecycle nudges across all Rulebook surfaces:
// - SessionStart (dirty/staged rules + high-value optimization summary, 7-day cooldown unless fingerprint changes)
// - PostToolUse on file edits (.rules/**, rulebook-hub.json, <hub>/{rules,packs}/**, ~/.config/rulebook/**, absorbed files)
// - PostToolUse on git status / git add / git diff / git commit commands when rule files are dirty or staged
// - MCP tool piggyback hints (gives Codex, Cursor, Copilot, and Windsurf full parity without hooks)
// - Git pre-commit staged rule advisories (`rulebook optimize --staged`).

/** @import * as N from './hook-contracts.mjs' */
import {configMap} from './config-decode.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { classifyHarnessFile } from './adapters.mjs';
import {
  RULES_DIR_NAME,
  globalNudgeStatePath,
  loadConfig,
  loadGlobalConfig,
  resolveGlobalHome,
  resolveHarnessHomes,
  toPosix,
} from './config.mjs';
import { optimizeAll } from './optimizer.mjs';
import { sha256Text } from './optimizers/types.mjs';
import { findNearestHubRoot, isHubDirectory } from './registry.mjs';

const SESSION_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000; // 7 days when fingerprint unchanged
const EDIT_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes when exact same edit finding repeats

const GIT_RULE_NUDGE_CMD_RE = /\bgit\s+(?:status|add|commit|diff|stage)\b/;

/**
 * @typedef {object} DirtyRuleSurfaces
 * @property {boolean} isGitRepo
 * @property {boolean} isHubRepo
 * @property {boolean} hasDirtyRules
 * @property {string[]} staged
 * @property {string[]} unstaged
 * @property {string[]} untracked
 */

/**
 * Inspect git index & worktree for dirty or staged rulebook / hub / projection files.
 * Scoped strictly to rule paths with a 1.5s timeout so large monorepos finish in <15ms.
 *
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {DirtyRuleSurfaces}
 */
export function inspectDirtyRuleSurfaces(repoRoot, env = process.env) {
  const empty = {
    isGitRepo: false,
    isHubRepo: false,
    hasDirtyRules: false,
    staged: [],
    unstaged: [],
    untracked: [],
  };
  if (!repoRoot) return empty;
  const root = path.resolve(repoRoot);
  if (!fs.existsSync(path.join(root, '.git'))) return empty;

  const isHub = isHubDirectory(root);
  const pathspecs = [
    RULES_DIR_NAME,
    'AGENTS.md',
    'AGENTS.override.md',
    'CLAUDE.md',
    'GEMINI.md',
    '.claude/rules',
    '.agents/rules',
    '.cursor/rules',
    '.codex/rules',
    '.github/copilot-instructions.md',
    '.github/instructions',
    '.windsurf/rules',
    ...(isHub ? ['rulebook-hub.json', 'packs', 'rules'] : []),
  ];

  const res = spawnSync('git', ['status', '--porcelain', '-uall', '--', ...pathspecs], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 1500,
  });
  if (res.status !== 0 || !res.stdout) {
    return { ...empty, isGitRepo: true, isHubRepo: isHub };
  }

  const staged = [];
  const unstaged = [];
  const untracked = [];

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    let rel = rawLine.slice(3).trim();
    const arrowIdx = rel.indexOf(' -> ');
    if (arrowIdx !== -1) rel = rel.slice(arrowIdx + 4).trim();
    rel = rel.replace(/^"|"$/g, '');
    if (!rel) continue;

    if (x === '?' && y === '?') {
      untracked.push(rel);
      continue;
    }
    if (x !== ' ' && x !== '?') staged.push(rel);
    if (y !== ' ' && y !== '?') unstaged.push(rel);
  }

  return {
    isGitRepo: true,
    isHubRepo: isHub,
    hasDirtyRules: staged.length > 0 || unstaged.length > 0 || untracked.length > 0,
    staged,
    unstaged,
    untracked,
  };
}

/**
 * Determine whether `targetFile` is a canonical Rulebook file, centralized Hub rule/pack/manifest,
 * or native harness instruction/rule/policy file.
 *
 * @param {string|null} targetFile
 * @param {N.Location} [options] @returns {N.Surface|null}
 */
export function classifyRulebookSurface(targetFile, { repoRoot = null, env = process.env } = {}) {
  if (!targetFile || typeof targetFile !== 'string') return null;
  const abs = path.resolve(targetFile);
  const globalHome = path.resolve(resolveGlobalHome(env));

  if (abs === globalHome || abs.startsWith(globalHome + path.sep)) {
    const rel = toPosix(path.relative(globalHome, abs));
    if (rel.startsWith('.')) return null; // skip .nudge-state.json / .manifest.json
    return { kind: 'canonical-global', scope: 'global', absPath: abs, rel };
  }

  if (repoRoot) {
    const root = path.resolve(repoRoot);
    const rulesBase = path.join(root, RULES_DIR_NAME);
    if (abs === rulesBase || abs.startsWith(rulesBase + path.sep)) {
      const rel = toPosix(path.relative(rulesBase, abs));
      if (rel.startsWith('.')) return null; // skip .manifest.json / .backups / .last-notice.json
      return { kind: 'canonical-project', scope: 'project', repoRoot: root, absPath: abs, rel };
    }
  }

  const hubRoot = findNearestHubRoot(path.dirname(abs));
  if (hubRoot) {
    const rel = toPosix(path.relative(hubRoot, abs));
    if (rel === 'rulebook-hub.json' || rel.startsWith('rules/') || rel.startsWith('packs/') || rel.startsWith('policies/')) {
      return { kind: 'hub-asset', scope: 'hub', hubRoot, absPath: abs, rel };
    }
  }

  const homes = resolveHarnessHomes(env);
  const nativeInfo = classifyHarnessFile(abs, { repoRoot, harnessHomes: homes, env });
  if (nativeInfo) {
    return {
      kind: 'native-projection',
      scope: nativeInfo.scope,
      repoRoot: nativeInfo.scope === 'project' ? repoRoot : null,
      absPath: abs,
      rel: nativeInfo.rel,
      harness: nativeInfo.harness,
    };
  }

  return null;
}

/** @param {string|null} command @returns {boolean} */
export function isGitRuleRelevantCommand(command) {
  if (!command || typeof command !== 'string') return false;
  return GIT_RULE_NUDGE_CMD_RE.test(command);
}

const validEntries=configMap(
  /** @param {unknown} item @returns {item is N.StateEntry} */
  item=>!!item && typeof item==='object' && 'fingerprint' in item && typeof item.fingerprint==='string' &&
    'emittedAtMs' in item && typeof item.emittedAtMs==='number' && 'emittedAt' in item && typeof item.emittedAt==='string'
);

/** @param {NodeJS.ProcessEnv} [env] @returns {N.State} */
function readNudgeState(env = process.env) {
  const file = globalNudgeStatePath(env);
  if (!fs.existsSync(file)) return { entries: {} };
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed==='object' && 'entries' in parsed && validEntries(parsed.entries) ? {entries:parsed.entries} : {entries:{}};
  } catch {
    return { entries: {} };
  }
}

/** @param {N.State} state @param {NodeJS.ProcessEnv} [env] */
function writeNudgeState(state, env = process.env) {
  const file = globalNudgeStatePath(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch {
    // non-fatal on read-only environments
  }
}

/** @param {string} bucketKey @param {string} fingerprint @param {number} cooldownMs @param {N.Emission} [options] @returns {boolean} */
function shouldEmitAndRecordFingerprint(bucketKey, fingerprint, cooldownMs, { forceEmit = false, env = process.env } = {}) {
  if (forceEmit) return true;
  const state = readNudgeState(env);
  const prev = state.entries[bucketKey];
  const now = Date.now();
  if (prev && prev.fingerprint === fingerprint && now - (prev.emittedAtMs || 0) < cooldownMs) {
    return false;
  }
  state.entries[bucketKey] = {
    fingerprint,
    emittedAtMs: now,
    emittedAt: new Date(now).toISOString(),
  };
  // Cap state size to 60 entries
  const keys = Object.keys(state.entries);
  if (keys.length > 60) {
    keys
      .sort((a, b) => (state.entries[a]?.emittedAtMs || 0) - (state.entries[b]?.emittedAtMs || 0))
      .slice(0, keys.length - 60)
      .forEach((k) => {
        delete state.entries[k];
      });
  }
  writeNudgeState(state, env);
  return true;
}

/** @param {import('./optimizers/types.mjs').OptimizationAction} act @returns {boolean} */
function isHighSignalAction(act) {
  if (act.severity === 'error') return true;
  const highSignalCodes = new Set([
    'cross_scope_duplicate_rule',
    'cross_scope_duplicate_sections',
    'intra_scope_duplicate_rule',
    'noop_hub_override',
    'local_dead_glob',
    'overbroad_glob_rule',
    'stale_manifest_or_drift',
    'stale_embedded_sync_script',
    'hub_pack_in_include',
    'hub_broken_subscription_ref',
    'cross_hub_duplicate_rules',
    'shadowed_policy_rule',
    'contradictory_policy_rule',
  ]);
  return highSignalCodes.has(act.code);
}

/**
 * Evaluate context-aware optimization nudges at any lifecycle point.
 *
 * @param {N.Trigger} params @returns {N.Nudge}
 */
export function evaluateLifecycleNudge({
  point,
  repoRoot = null,
  editedFile = null,
  command = null,
  forceEmit = false,
  env = process.env,
}) {
  const emptyDirty = {
    isGitRepo: false,
    isHubRepo: false,
    hasDirtyRules: false,
    staged: [],
    unstaged: [],
    untracked: [],
  };

  if (env['RULEBOOK_NO_OPTIMIZE_HINTS'] === '1') {
    return { shouldNudge: false, text: null, hints: [], dirty: emptyDirty, topActions: [] };
  }

  const gLoaded = loadGlobalConfig(env);
  if (gLoaded.config.autoInit?.optimizeHints === false && !forceEmit) {
    return { shouldNudge: false, text: null, hints: [], dirty: emptyDirty, topActions: [] };
  }

  if (point === 'post-git-command' && !isGitRuleRelevantCommand(command)) {
    return { shouldNudge: false, text: null, hints: [], dirty: emptyDirty, topActions: [] };
  }

  let surface = null;
  if (point === 'post-edit') {
    surface = classifyRulebookSurface(editedFile, { repoRoot, env });
    if (!surface) {
      return { shouldNudge: false, text: null, hints: [], dirty: emptyDirty, topActions: [] };
    }
  }

  const targetDir = surface?.hubRoot || repoRoot || process.cwd();
  const dirty = repoRoot || surface?.hubRoot ? inspectDirtyRuleSurfaces(targetDir, env) : emptyDirty;

  // On git commands or pre-commit-staged, only run optimizer when rule/hub surfaces are actually dirty or staged!
  if (point === 'post-git-command' && !dirty.hasDirtyRules) {
    return { shouldNudge: false, text: null, hints: [], dirty, topActions: [] };
  }
  if (point === 'pre-commit-staged' && dirty.staged.length === 0) {
    return { shouldNudge: false, text: null, hints: [], dirty, topActions: [] };
  }

  // Skip completely uninitialized non-hub repos on passive session-start unless rules are dirty
  if (
    point === 'session-start' &&
    repoRoot &&
    !loadConfig(repoRoot).exists &&
    !isHubDirectory(repoRoot) &&
    !dirty.hasDirtyRules &&
    !gLoaded.config.global.installed
  ) {
    return { shouldNudge: false, text: null, hints: [], dirty, topActions: [] };
  }

  const report = optimizeAll({
    cwd: targetDir,
    scope: surface?.scope === 'global' ? 'global' : 'auto',
    repoPath: surface?.hubRoot || repoRoot || null,
    env,
  });

  let relevantActions = report.actions.filter(isHighSignalAction);
  let relevantPackets = report.semanticPackets;

  // When triggered by a specific file edit, prioritize findings directly touching that file
  if (point === 'post-edit' && surface?.absPath) {
    const absEdited = path.resolve(surface.absPath);
    const directActions = report.actions.filter(
      (a) => a.targetPath && path.resolve(a.targetPath) === absEdited,
    );
    const directPackets = report.semanticPackets.filter((p) =>
      (p.candidateFiles || []).some((f) => path.resolve(f) === absEdited),
    );
    if (directActions.length > 0 || directPackets.length > 0) {
      relevantActions = [...directActions, ...relevantActions.filter((a) => !directActions.includes(a))];
      relevantPackets = [...directPackets, ...relevantPackets.filter((p) => !directPackets.includes(p))];
    }
  }

  const hints = [];
  if (dirty.staged.length > 0) {
    hints.push(`${dirty.staged.length} rule/hub file(s) staged (${dirty.staged.slice(0, 3).join(', ')})`);
  } else if (dirty.unstaged.length > 0 || dirty.untracked.length > 0) {
    const dirtyAll = [...dirty.unstaged, ...dirty.untracked];
    hints.push(`${dirtyAll.length} modified/untracked rule file(s) (${dirtyAll.slice(0, 3).join(', ')})`);
  }

  for (const act of relevantActions.slice(0, 3)) {
    hints.push(`[${act.domain}/${act.severity}] ${act.title}${act.autoFixable ? ' (auto-fixable)' : ''}`);
  }
  if (relevantActions.length === 0 && relevantPackets.length > 0) {
    for (const pkt of relevantPackets.slice(0, 2)) {
      hints.push(`[${pkt.domain}/review] ${pkt.title}`);
    }
  }

  // Nothing actionable to nudge about!
  if (relevantActions.length === 0 && (point !== 'post-edit' || relevantPackets.length === 0)) {
    return { shouldNudge: false, text: null, hints: [], dirty, topActions: [] };
  }

  const fingerprintPayload = JSON.stringify({
    point,
    staged: dirty.staged,
    unstaged: dirty.unstaged,
    actions: relevantActions.slice(0, 5).map((a) => a.id),
    packets: point === 'post-edit' ? relevantPackets.slice(0, 3).map((p) => p.id) : [],
  });
  const fingerprint = sha256Text(fingerprintPayload);
  const bucketKey = `${point}:${targetDir}`;
  const cooldown = point === 'session-start' ? SESSION_COOLDOWN_MS : EDIT_COOLDOWN_MS;

  if (
    point !== 'mcp-tool' &&
    !shouldEmitAndRecordFingerprint(bucketKey, fingerprint, cooldown, {
      forceEmit: forceEmit || point === 'pre-commit-staged',
      env,
    })
  ) {
    return { shouldNudge: false, text: null, hints, dirty, topActions: relevantActions.slice(0, 3) };
  }

  const tokenNote =
    report.summary.totalEstimatedTokensSaved > 0
      ? ` (~${report.summary.totalEstimatedTokensSaved} reclaimable always-on tokens)`
      : '';
  const quickWinNote =
    report.summary.quickWinCount > 0
      ? ` Run \`rulebook optimize\` (or MCP \`optimize\` / \`rulebook-optimize\` skill) to review & apply ${report.summary.quickWinCount} Quick Win(s).`
      : ' Run `rulebook optimize` (or `rulebook-optimize` skill) to review.';

  const text = `[rulebook optimize · score ${report.scorecard.overallScore}/100 (${report.scorecard.grade})${tokenNote}] ${hints.join(' · ')}.${quickWinNote}`;

  return {
    shouldNudge: true,
    text,
    hints,
    dirty,
    topActions: relevantActions.slice(0, 3),
  };
}
