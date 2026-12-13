/** @import * as A from './adopt-contracts.mjs' */
/** @import {CanonicalRule,GlobalConfig} from './config-contracts.mjs' */
/** @import {ParsedFields,YamlValue,SerializedFields} from './frontmatter-contracts.mjs' */
// Idempotent multi-harness adoption, timestamped backup/restore, and auto-absorb with user notifications.
import {commitDurably,journalLocation,recoverFiles} from './journal.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyHarnessFile } from './adapters.mjs';
import {
  GENERATED_PREFIX,
  MANAGED_BEGIN,
  MANAGED_END,
  applySync,
  buildEmbeddedSyncScript,
  claudeShimConflicts,
  planProjections,
} from './compiler.mjs';
import {
  CONFIG_VERSION,
  PLUGIN_VERSION,
  backupsDir,
  ensureRulesGitignore,
  globalBackupsDir,
  globalLastNoticePath,
  globalRulesDir,
  lastNoticePath,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  loadConfig,
  loadGlobalConfig,
  normalizeConfig,
  readManifest,
  resolveHarnessHomes,
  resolveInside,
  rulesDir,
  saveGlobalConfig,
  saveProjectConfig,
  slugFromRelPath,
  toPosix,
} from './config.mjs';
import { VALID_HARNESSES, parseFrontmatter, serializeFrontmatter } from './frontmatter.mjs';
import { planGlobalProjections, syncGlobal } from './global.mjs';
import { fromCommaGlobs } from './globs.mjs';
import { detectActiveHarnesses } from './spi-discovery.mjs';
import { writeDiscoverySuppression } from './spi-registration.mjs';
import { recordWorkspace } from './registry.mjs';
import {
  POLICY_GENERATED_PREFIX,
  loadCanonicalPolicies,
  parseStarlarkPolicy,
  upsertPolicy,
  validatePolicyDocument,
} from './policy.mjs';

/** @param {string|null} root @returns {string} */
function projectDirectory(root) {
  if(!root) throw new Error('Project scope requires repoRoot');
  return path.resolve(root);
}

/** @param {unknown} value @returns {value is A.BackupEntry} */
function isBackupEntry(value) {
  return !!value && typeof value==='object' &&
    'originalPath' in value && typeof value.originalPath==='string' && path.isAbsolute(value.originalPath) &&
    'storedRel' in value && typeof value.storedRel==='string' &&
    'sha256' in value && typeof value.sha256==='string' &&
    'bytes' in value && typeof value.bytes==='number';
}

/** @param {unknown} value @returns {value is A.Backup} */
function isBackup(value) {
  return !!value && typeof value==='object' &&
    'version' in value && value.version===1 &&
    'backupId' in value && typeof value.backupId==='string' &&
    'scope' in value && (value.scope==='global'||value.scope==='project') &&
    'repoRoot' in value && (value.repoRoot===null || typeof value.repoRoot==='string') &&
    'reason' in value && typeof value.reason==='string' &&
    'createdAt' in value && typeof value.createdAt==='string' &&
    'files' in value && Array.isArray(value.files) && value.files.every(isBackupEntry);
}

/** @param {unknown} value @returns {value is A.Notice} */
function isNotice(value) {
  return !!value && typeof value==='object' &&
    'timestamp' in value && typeof value.timestamp==='string' &&
    'scope' in value && (value.scope==='global'||value.scope==='project') &&
    'action' in value && (value.action==='adopt'||value.action==='absorb') &&
    'message' in value && typeof value.message==='string' &&
    'backupId' in value && (value.backupId===null||typeof value.backupId==='string') &&
    (!('absorbed' in value) || (Array.isArray(value.absorbed) && value.absorbed.every(isAbsorbed))) &&
    (!('lockedRefusals' in value) || (Array.isArray(value.lockedRefusals) && value.lockedRefusals.every(isRefusal)));
}

/** @param {unknown} value @returns {value is A.Absorbed} */
function isAbsorbed(value) {
  return !!value && typeof value==='object' &&
    'action' in value && typeof value.action==='string' && 'source' in value && typeof value.source==='string' &&
    (!('targetRel' in value) || typeof value.targetRel==='string') &&
    (!('policyId' in value) || typeof value.policyId==='string');
}

/** @param {unknown} value @returns {value is A.Refusal} */
function isRefusal(value) {
  return !!value && typeof value==='object' &&
    'code' in value && typeof value.code==='string' && 'file' in value && typeof value.file==='string' &&
    'message' in value && typeof value.message==='string';
}

/** @param {YamlValue|undefined} value @returns {string|string[]} */
function nativeGlob(value) {
  return Array.isArray(value) ? value.map(String) : String(value ?? '');
}

/** @param {ParsedFields} fields @returns {fields is ParsedFields & SerializedFields} */
function serializable(fields) {
  return Object.values(fields).every(value=>!Array.isArray(value) || !value.some(Array.isArray));
}

const LIB_DIR = fileURLToPath(new URL('.', import.meta.url));

/** @param {string} str @returns {string} */
function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

/** @param {string} text @returns {string} */
function normalizeBodyForHash(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/** @param {string} raw @returns {string} */
function stripManagedBlock(raw) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n');
  const start = normalized.indexOf(MANAGED_BEGIN);
  const end = normalized.indexOf(MANAGED_END);
  if (start === -1 || end === -1 || end < start) return normalized;
  const before = normalized.slice(0, start).trim();
  const after = normalized.slice(end + MANAGED_END.length).trim();
  return [before, after].filter(Boolean).join('\n\n');
}

/** @param {string} raw @returns {A.Stripped} */
function stripGeneratedBannerAndIndex(raw) {
  const parsed = parseFrontmatter(String(raw || ''));
  let body = parsed.body.replace(/\r\n/g, '\n');
  body = body.replace(/^<!--\s*Generated by rulebook[^\n]*-->\s*\n?/gm, '');
  const idxMarker = body.indexOf('\n## Modular Rules Index\n');
  if (idxMarker !== -1) body = body.slice(0, idxMarker);
  return { frontmatter: parsed.data, body: body.trim() };
}

/** @param {string} raw @returns {string|null} */
function extractSourceFromBanner(raw) {
  const m =
    String(raw || '').match(/<!--\s*Generated by rulebook from ([^—\n]+?)\s*—/) ||
    String(raw || '').match(/#\s*Generated by rulebook from ([^—\n]+?)\s*—/);
  return m?.[1]?.trim() ?? null;
}

/** @param {string} body @param {string} fallback @returns {string} */
function inferDescription(body, fallback) {
  const heading = String(body || '').match(/^#\s+(.+)$/m);
  if (heading?.[1]) return heading[1].trim().slice(0, 140);
  const first = String(body || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('<!--'));
  return first ? first.slice(0, 140) : `Adopted instructions from ${fallback}`;
}

/** @param {string} dir @param {string[]} exts @param {string[]} [acc] @returns {string[]} */
function walkFilesWithExt(dir, exts, acc = []) {
  if (!dir || !fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFilesWithExt(full, exts, acc);
    else if (ent.isFile() && exts.some((ext) => ent.name.toLowerCase().endsWith(ext))) acc.push(full);
  }
  return acc;
}

/** @param {string} baseRel @param {Set<string>} usedSet @returns {string} */
function uniqueRelTarget(baseRel, usedSet) {
  let candidate = toPosix(baseRel);
  if (!usedSet.has(candidate)) {
    usedSet.add(candidate);
    return candidate;
  }
  const ext = path.extname(candidate);
  const stem = candidate.slice(0, -ext.length);
  let i = 2;
  while (usedSet.has(`${stem}-${i}${ext}`)) i += 1;
  candidate = `${stem}-${i}${ext}`;
  usedSet.add(candidate);
  return candidate;
}

// --- Timestamped Backup & Restore ---

/** @param {A.BackupOptions} [options] @returns {A.Backup|null} */
export function createBackupSnapshot({ scope = 'project', repoRoot = null, files = [], reason = 'adopt', env = process.env } = {}) {
  const existingFiles = [...new Set(files.map((f) => path.resolve(f)))].filter((f) => fs.existsSync(f));
  if (existingFiles.length === 0) return null;

  const baseDir = scope === 'global' ? globalBackupsDir(env) : backupsDir(projectDirectory(repoRoot));
  if (scope === 'project' && repoRoot) ensureRulesGitignore(repoRoot);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupId = `${ts}-${reason}-${crypto.randomBytes(2).toString('hex')}`;
  const snapDir = path.join(baseDir, backupId);
  fs.mkdirSync(snapDir, { recursive: true });

  const entries = [];
  for (const [i,orig] of existingFiles.entries()) {
    const raw = fs.readFileSync(orig);
    const storedRel = `files/${String(i).padStart(3, '0')}-${path.basename(orig)}`;
    const dest = path.join(snapDir, storedRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, raw);
    entries.push({
      originalPath: orig,
      storedRel,
      sha256: crypto.createHash('sha256').update(raw).digest('hex'),
      bytes: raw.length,
    });
  }

  /** @type {A.Backup} */
  const manifest = {
    version: 1,
    backupId,
    scope,
    repoRoot: repoRoot ? path.resolve(repoRoot) : null,
    reason,
    createdAt: new Date().toISOString(),
    files: entries,
  };
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** @param {A.Options} [options] @returns {A.Summary[]} */
export function listBackupSnapshots({ scope = 'project', repoRoot = null, env = process.env } = {}) {
  const baseDir = scope === 'global' ? globalBackupsDir(env) : backupsDir(projectDirectory(repoRoot));
  if (!fs.existsSync(baseDir)) return [];
  const list = [];
  for (const ent of fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name))) {
    if (!ent.isDirectory()) continue;
    const mFile = path.join(baseDir, ent.name, 'manifest.json');
    if (!fs.existsSync(mFile)) continue;
    try {
      const m = /** @type {unknown} */ (JSON.parse(fs.readFileSync(mFile, 'utf8')));
      if (!isBackup(m)) continue;
      list.push({
        backupId: m.backupId || ent.name,
        createdAt: m.createdAt,
        reason: m.reason,
        fileCount: Array.isArray(m.files) ? m.files.length : 0,
      });
    } catch {
      // skip corrupt manifest
    }
  }
  return list;
}

/** @param {string} backupId @param {A.Options} [options] @returns {A.Restored} */
export function restoreBackupSnapshot(backupId, { scope = 'project', repoRoot = null, env = process.env } = {}) {
  const baseDir = scope === 'global' ? globalBackupsDir(env) : backupsDir(projectDirectory(repoRoot));
  const snapDir = resolveInside(baseDir, String(backupId || ''));
  const mFile = path.join(snapDir, 'manifest.json');
  if (!fs.existsSync(mFile)) {
    return { ok: false, error: `Backup snapshot "${backupId}" not found in ${baseDir}` };
  }
  try {
    const manifest = /** @type {unknown} */ (JSON.parse(fs.readFileSync(mFile, 'utf8')));
    if (!isBackup(manifest) || manifest.scope !== scope || manifest.backupId !== backupId) {
      return {ok:false,error:'Invalid backup manifest: ' + backupId};
    }
    // Read and verify the entire snapshot before replacing a single original.
    const files = manifest.files.map(entry=>{
      const src = resolveInside(snapDir,entry.storedRel);
      const content = fs.readFileSync(src);
      if (entry.bytes !== content.length || crypto.createHash('sha256').update(content).digest('hex') !== entry.sha256) {
        throw new Error('Backup checksum mismatch: '+entry.storedRel);
      }
      return {destination:entry.originalPath,content};
    });
    const desired = new Map(files.map(({destination,content}) => [destination,content.toString('base64')]));
    const location = journalLocation(scope === 'global' ? globalRulesDir(env) : rulesDir(projectDirectory(repoRoot)),env);
    recoverFiles(location);
    commitDurably(location,desired,new Map(),undefined,'base64');
    const restored = [...desired.keys()];
    return { ok: true, backupId: manifest.backupId, scope, restored };
  } catch (error) {
    return {ok:false,error:error instanceof Error ? error.message : String(error)};
  }
}

/** @param {A.NoticeInput} options @returns {string} */
function writeNotice({ scope, repoRoot, notice, env }) {
  const file = scope === 'global' ? globalLastNoticePath(env) : lastNoticePath(projectDirectory(repoRoot));
  if (scope === 'project' && repoRoot) ensureRulesGitignore(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(notice, null, 2)}\n`, 'utf8');
  return file;
}

/** @param {A.Options} [options] @returns {A.Notice|null} */
export function readLastNotice({ scope = 'project', repoRoot = null, env = process.env } = {}) {
  const file = scope === 'global' ? globalLastNoticePath(env) : lastNoticePath(projectDirectory(repoRoot));
  if (!fs.existsSync(file)) return null;
  try {
    const value = /** @type {unknown} */ (JSON.parse(fs.readFileSync(file, 'utf8')));
    return isNotice(value) ? value : null;
  } catch {
    return null;
  }
}

// --- Native Harness File Parser (Markdown/MDC/Instructions -> canonical rule item) ---

/** @param {string} absPath @param {string} harness @param {string} relDisplay @param {string} kind @returns {A.Parsed} */
function parseNativeRuleFile(absPath, harness, relDisplay, kind) {
  const raw = fs.readFileSync(absPath, 'utf8');
  if (raw.includes(GENERATED_PREFIX) && !raw.includes(MANAGED_BEGIN)) {
    return { managed: true };
  }
  if (harness === 'claude' && kind === 'instruction' && raw.trim() === '@AGENTS.md') {
    return { managed: true };
  }

  let effectiveRaw = raw;
  if (raw.includes(MANAGED_BEGIN) && raw.includes(MANAGED_END)) {
    effectiveRaw = stripManagedBlock(raw);
    if (!effectiveRaw.trim()) return { managed: true };
  }

  const parsed = parseFrontmatter(effectiveRaw);
  const body = parsed.body.trim();
  if (!body) return { empty: true };

  /** @type {import('./simulation.mts').Mode} */
  let mode = 'always';
  /** @type {readonly string[]} */
  let paths = [];
  if (kind === 'rule') {
    if (harness === 'claude') {
      const rp = parsed.data.paths;
      paths = rp ? (Array.isArray(rp) ? rp.map(String) : fromCommaGlobs(nativeGlob(rp))) : [];
      mode = paths.length > 0 ? 'glob' : 'always';
    } else if (harness === 'antigravity' || harness === 'windsurf') {
      const trig = parsed.data['trigger'];
      if (trig === 'glob') {
        mode = 'glob';
        paths = fromCommaGlobs(nativeGlob(parsed.data['globs'] ?? parsed.data['glob']), { stripLeadingGlobstar: true });
        if (paths.length === 0) mode = 'on-demand';
      } else if (trig === 'model_decision') {
        mode = 'on-demand';
      } else if (trig === 'manual') {
        mode = 'manual';
      } else {
        mode = 'always';
      }
    } else if (harness === 'cursor') {
      paths = fromCommaGlobs(nativeGlob(parsed.data['globs']), { stripLeadingGlobstar: true });
      if (parsed.data['alwaysApply'] === true) mode = 'always';
      else if (paths.length > 0) mode = 'glob';
      else if (String(parsed.data.description || '').trim()) mode = 'on-demand';
      else mode = 'manual';
    } else if (harness === 'copilot') {
      paths = fromCommaGlobs(nativeGlob(parsed.data['applyTo']), { stripLeadingGlobstar: true });
      mode = paths.length > 0 ? 'glob' : 'always';
    }
  }

  return {
    managed: false,
    empty: false,
    absPath,
    relDisplay,
    harness,
    kind,
    mode,
    paths,
    description: String(parsed.data.description || '').trim() || inferDescription(body, relDisplay),
    body,
    bodyHash: sha256(normalizeBodyForHash(body)),
  };
}

// --- Discovery across ALL legitimate global or project harness surfaces ---

/** @param {A.Options} [options] @returns {A.Discovery} */
export function discoverUnmanagedScopeFiles({ scope = 'project', repoRoot = null, env = process.env } = {}) {
  /** @type {A.Discovered[]} */
  const instructions = [];
  /** @type {A.Discovered[]} */
  const rules = [];
  /** @type {A.PolicySource[]} */
  const policies = [];
  /** @type {A.Skip[]} */
  const preserved = [];
  /** @type {A.Skip[]} */
  const skipped = [];

  const homes = resolveHarnessHomes(env);
  const home = path.dirname(homes.claude);

  /** @param {string} absPath @param {string} harness @param {string} relDisplay @param {string} kind @param {boolean} superseded */
  const inspectMd = (absPath, harness, relDisplay, kind, superseded) => {
    if (!fs.existsSync(absPath)) return;
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink()) {
      skipped.push({ path: relDisplay, reason: 'symlink' });
      return;
    }
    const res = parseNativeRuleFile(absPath, harness, relDisplay, kind);
    if (res.managed) {
      skipped.push({ path: relDisplay, reason: 'already managed by rulebook' });
      return;
    }
    if (res.empty) {
      skipped.push({ path: relDisplay, reason: 'empty file' });
      return;
    }
    const item = { ...res, superseded };
    if (kind === 'instruction') instructions.push(item);
    else rules.push(item);
  };

  /** @param {string} dirPath @param {string} labelPrefix */
  const inspectPolicyDir = (dirPath, labelPrefix) => {
    for (const full of walkFilesWithExt(dirPath, ['.rules'])) {
      const rel = `${labelPrefix}/${path.basename(full)}`;
      const raw = fs.readFileSync(full, 'utf8');
      if (raw.includes(POLICY_GENERATED_PREFIX)) {
        skipped.push({ path: rel, reason: 'already managed policy' });
        continue;
      }
      const parsed = parseStarlarkPolicy(raw, rel);
      if (parsed.rules.length === 0) {
        skipped.push({ path: rel, reason: 'no Starlark policy rules found' });
        continue;
      }
      policies.push({
        absPath: full,
        relDisplay: rel,
        id: path.basename(full, '.rules').toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
        rules: parsed.rules,
        errors: parsed.errors,
      });
    }
  };

  if (scope === 'global') {
    inspectMd(path.join(homes.claude, 'CLAUDE.md'), 'claude', '~/.claude/CLAUDE.md', 'instruction', false);
    for (const f of walkFilesWithExt(path.join(homes.claude, 'rules'), ['.md'])) {
      inspectMd(f, 'claude', `~/.claude/rules/${toPosix(path.relative(path.join(homes.claude, 'rules'), f))}`, 'rule', true);
    }
    inspectMd(path.join(homes.codex, 'AGENTS.md'), 'codex', '~/.codex/AGENTS.md', 'instruction', false);
    inspectMd(path.join(homes.codex, 'AGENTS.override.md'), 'codex', '~/.codex/AGENTS.override.md', 'instruction', true);
    inspectPolicyDir(path.join(homes.codex, 'rules'), '~/.codex/rules');

    inspectMd(path.join(homes.antigravity, 'AGENTS.md'), 'antigravity', '~/.gemini/config/AGENTS.md', 'instruction', false);
    inspectMd(path.join(homes.antigravity, 'GEMINI.md'), 'antigravity', '~/.gemini/config/GEMINI.md', 'instruction', true);
    inspectMd(path.join(home, '.gemini', 'AGENTS.md'), 'antigravity', '~/.gemini/AGENTS.md', 'instruction', true);
    inspectMd(path.join(home, '.gemini', 'GEMINI.md'), 'antigravity', '~/.gemini/GEMINI.md', 'instruction', true);
    for (const f of walkFilesWithExt(path.join(homes.antigravity, 'rules'), ['.md'])) {
      if (path.basename(f).toLowerCase() === 'readme.md') continue;
      inspectMd(f, 'antigravity', `~/.gemini/config/rules/${path.basename(f)}`, 'rule', true);
    }
    for (const f of walkFilesWithExt(path.join(homes.cursor, 'rules'), ['.mdc'])) {
      inspectMd(f, 'cursor', `~/.cursor/rules/${path.basename(f)}`, 'rule', true);
    }
    inspectMd(path.join(homes.copilot, 'copilot-instructions.md'), 'copilot', '~/.copilot/copilot-instructions.md', 'instruction', false);
    inspectMd(path.join(homes.windsurf, 'memories', 'global_rules.md'), 'windsurf', '~/.codeium/windsurf/memories/global_rules.md', 'instruction', false);
  } else {
    const root = projectDirectory(repoRoot);
    inspectMd(path.join(root, 'AGENTS.md'), 'shared', 'AGENTS.md', 'instruction', false);
    inspectMd(path.join(root, 'AGENTS.override.md'), 'codex', 'AGENTS.override.md', 'instruction', true);
    inspectMd(path.join(root, 'CLAUDE.md'), 'claude', 'CLAUDE.md', 'instruction', false);
    inspectMd(path.join(root, '.claude', 'CLAUDE.md'), 'claude', '.claude/CLAUDE.md', 'instruction', true);
    inspectMd(path.join(root, 'GEMINI.md'), 'antigravity', 'GEMINI.md', 'instruction', true);
    inspectMd(path.join(root, '.agents', 'AGENTS.md'), 'antigravity', '.agents/AGENTS.md', 'instruction', true);
    inspectMd(path.join(root, '.agents', 'GEMINI.md'), 'antigravity', '.agents/GEMINI.md', 'instruction', true);
    inspectMd(path.join(root, '.cursorrules'), 'cursor', '.cursorrules', 'instruction', true);
    inspectMd(path.join(root, '.github', 'copilot-instructions.md'), 'copilot', '.github/copilot-instructions.md', 'instruction', false);
    inspectMd(path.join(root, '.windsurfrules'), 'windsurf', '.windsurfrules', 'instruction', true);

    if (fs.existsSync(path.join(root, 'CLAUDE.local.md'))) {
      preserved.push({ path: 'CLAUDE.local.md', reason: 'Personal gitignored Claude local instructions' });
    }

    for (const f of walkFilesWithExt(path.join(root, '.claude', 'rules'), ['.md'])) {
      inspectMd(f, 'claude', toPosix(path.relative(root, f)), 'rule', true);
    }
    for (const f of walkFilesWithExt(path.join(root, '.agents', 'rules'), ['.md'])) {
      if (path.basename(f).toLowerCase() === 'readme.md') continue;
      inspectMd(f, 'antigravity', toPosix(path.relative(root, f)), 'rule', true);
    }
    for (const f of walkFilesWithExt(path.join(root, '.cursor', 'rules'), ['.mdc'])) {
      inspectMd(f, 'cursor', toPosix(path.relative(root, f)), 'rule', true);
    }
    for (const f of walkFilesWithExt(path.join(root, '.github', 'instructions'), ['.instructions.md'])) {
      inspectMd(f, 'copilot', toPosix(path.relative(root, f)), 'rule', true);
    }
    for (const f of walkFilesWithExt(path.join(root, '.windsurf', 'rules'), ['.md'])) {
      inspectMd(f, 'windsurf', toPosix(path.relative(root, f)), 'rule', true);
    }
    inspectPolicyDir(path.join(root, '.codex', 'rules'), '.codex/rules');
  }

  return { instructions, rules, policies, preserved, skipped };
}

// --- Idempotent Full Consolidation & Adoption ---

/** @param {A.AdoptOptions} [options] @returns {A.Adoption} */
export function adoptScope({
  scope = 'project',
  repoRoot = null,
  harnesses = null,
  embedSync = true,
  dryRun = false,
  env = process.env,
} = {}) {
  const isGlobal = scope === 'global';
  const root = isGlobal ? null : projectDirectory(repoRoot);
  const targetRulesDir = isGlobal ? globalRulesDir(env) : rulesDir(projectDirectory(root));
  const discovered = discoverUnmanagedScopeFiles({ scope, repoRoot: root, env });

  const existingCanonical = isGlobal
    ? loadCanonicalRulesFromDir(targetRulesDir, targetRulesDir)
    : loadCanonicalRules(projectDirectory(root));
  const existingBodyHashes = new Set(existingCanonical.map((r) => sha256(normalizeBodyForHash(r.body))));
  const usedTargets = new Set(existingCanonical.map((r) => r.relPath));

  // Group instruction items by body hash to deduplicate identical content across harnesses
  /** @type {Map<string,A.Group>} */
  const instByHash = new Map();
  for (const item of discovered.instructions) {
    if (existingBodyHashes.has(item.bodyHash)) continue;
    const grp = instByHash.get(item.bodyHash);
    if (!grp) {
      instByHash.set(item.bodyHash, { item, harnesses: new Set([item.harness]), sources: [item.relDisplay] });
    } else {
      grp.harnesses.add(item.harness);
      grp.sources.push(item.relDisplay);
    }
  }

  /** @type {A.RuleDraft[]} */
  const plannedRules = [];
  let hasCore = usedTargets.has('core.md');
  const multiDistinctInstructions = instByHash.size > 1;

  for (const grp of instByHash.values()) {
    const isShared = grp.harnesses.has('shared') || grp.harnesses.size > 1 || (!multiDistinctInstructions && !hasCore);
    const singleHarness = [...grp.harnesses].find((h) => h !== 'shared');
    const desiredName = isShared
      ? (!hasCore ? 'core.md' : 'shared-instructions.md')
      : `${singleHarness || 'custom'}-instructions.md`;
    if (desiredName === 'core.md') hasCore = true;
    const targetRel = uniqueRelTarget(desiredName, usedTargets);

    /** @type {A.RuleFields} */
    const fm = {
      description: grp.item.description,
      mode: 'always',
      priority: targetRel === 'core.md' ? 10 : 20,
    };
    if (!isShared && singleHarness && VALID_HARNESSES.includes(singleHarness)) {
      fm.harnesses = [singleHarness];
    }
    plannedRules.push({
      sources: grp.sources,
      targetRel,
      frontmatter: fm,
      body: grp.item.body,
    });
  }

  // Modular rules (deduplicated by bodyHash)
  const seenModHashes = new Set(existingBodyHashes);
  for (const item of discovered.rules) {
    if (seenModHashes.has(item.bodyHash)) continue;
    seenModHashes.add(item.bodyHash);
    const baseStem = slugFromRelPath(
      path.basename(item.absPath).replace(/\.(instructions\.md|mdc|md)$/i, ''),
    );
    const targetRel = uniqueRelTarget(`${baseStem}.md`, usedTargets);
    /** @type {A.RuleFields} */
    const fm = {
      description: item.description,
      mode: item.mode,
      ...(item.mode === 'glob' ? { paths: item.paths } : {}),
    };
    plannedRules.push({
      sources: [item.relDisplay],
      targetRel,
      frontmatter: fm,
      body: item.body,
    });
  }

  // Policies
  const existingPolicies = loadCanonicalPolicies({ scope, repoRoot: root, env }).policies;
  const existingPolIds = new Set(existingPolicies.map((p) => p.id));
  const plannedPolicies = discovered.policies.filter(policy => {
    const errors = [...policy.errors, ...validatePolicyDocument(policy,policy.relDisplay).errors];
    if (errors.length || existingPolIds.has(policy.id)) {
      discovered.preserved.push({path:policy.relDisplay, reason:errors.join('\n') || 'Policy id already exists'});
      return false;
    }
    existingPolIds.add(policy.id);
    return true;
  });

  const filesToBackup = [
    ...discovered.instructions.map((i) => i.absPath),
    ...discovered.rules.map((r) => r.absPath),
    ...plannedPolicies.map((p) => p.absPath),
  ];

  const configAlreadyReady = isGlobal
    ? Boolean(loadGlobalConfig(env).config.global.installed)
    : loadConfig(projectDirectory(root)).exists;
  const alreadyAdopted =
    configAlreadyReady && plannedRules.length === 0 && plannedPolicies.length === 0 && filesToBackup.length === 0;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      scope,
      repoRoot: root,
      alreadyAdopted,
      plannedRules: plannedRules.map((r) => ({
        sources: r.sources,
        targetRel: r.targetRel,
        mode: r.frontmatter.mode,
        harnesses: r.frontmatter.harnesses || 'all',
      })),
      plannedPolicies: plannedPolicies.map((p) => ({
        source: p.relDisplay,
        id: p.id,
        ruleCount: p.rules.length,
      })),
      wouldBackupFiles: filesToBackup,
      preserved: discovered.preserved,
      skipped: discovered.skipped,
    };
  }

  // 1. Timestamped backup BEFORE mutating any native harness file
  const backup = createBackupSnapshot({
    scope,
    repoRoot: root,
    files: filesToBackup,
    reason: 'adopt',
    env,
  });

  // 2. Write consolidated canonical rules
  fs.mkdirSync(targetRulesDir, { recursive: true });
  for (const r of plannedRules) {
    const destAbs = resolveInside(targetRulesDir, r.targetRel);
    fs.mkdirSync(path.dirname(destAbs), { recursive: true });
    const fm = serializeFrontmatter(r.frontmatter, {
      keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
      alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
    });
    fs.writeFileSync(destAbs, `${fm}\n${r.body}\n`, 'utf8');
  }

  // 3. Write canonical policies
  /** @type {A.AdoptedPolicy[]} */
  const adoptedPolicies = [];
  for (const pol of plannedPolicies) {
    const res = upsertPolicy({
      scope,
      repoRoot: root,
      id: pol.id,
      description: `Adopted executable policy from ${pol.relDisplay}`,
      rules: pol.rules,
      env,
    });
    if (!res.ok) throw new Error(res.errors.join('\n'));
    adoptedPolicies.push({ id: pol.id, source: pol.relDisplay, file: res.file, ruleCount: pol.rules.length });
  }

  // 4. Remove superseded unmanaged native files (now safely backed up!)
  const removedSuperseded = [];
  for (const item of [...discovered.instructions, ...discovered.rules]) {
    if (item.superseded && fs.existsSync(item.absPath)) {
      fs.unlinkSync(item.absPath);
      removedSuperseded.push(item.absPath);
    }
  }
  for (const pol of plannedPolicies) {
    if (fs.existsSync(pol.absPath)) {
      fs.unlinkSync(pol.absPath);
      removedSuperseded.push(pol.absPath);
    }
  }

  // 5. Ensure config is initialized (v3) with detected harnesses
  const detectedHarnesses =
    Array.isArray(harnesses) ? harnesses : detectActiveHarnesses({ scope, repoRoot: root, env }).harnesses;

  let syncResult;
  if (isGlobal) {
    const loaded = loadGlobalConfig(env);
    const rootFileMode = plannedRules.length > 0 || discovered.instructions.length > 0
      ? 'generated'
      : loaded.config.global.rootFileMode || 'managed-section';
    /** @type {GlobalConfig} */
    const nextCfg = {
      ...loaded.config,
      version: CONFIG_VERSION,
      initialized: true,
      initializedAt: loaded.config.initializedAt || new Date().toISOString(),
      pluginVersion: PLUGIN_VERSION,
      global: {
        ...loaded.config.global,
        installed: true,
        initializedAt: loaded.config.global.initializedAt || new Date().toISOString(),
        harnesses: harnesses === 'auto' ? 'auto' : detectedHarnesses,
        rootFileMode,
      },
    };
    saveGlobalConfig(nextCfg, env);
    const plan = planGlobalProjections(env);
    writeDiscoverySuppression([...plan.projections.keys()], { env });
    syncResult = syncGlobal({ check: false, force: filesToBackup.length > 0, env });
  } else {
    const project = projectDirectory(root);
    ensureRulesGitignore(project);
    if (!loadConfig(project).exists) {
      saveProjectConfig(
        project,
        normalizeConfig({
          version: CONFIG_VERSION,
          initialized: true,
          initializedAt: new Date().toISOString(),
          pluginVersion: PLUGIN_VERSION,
          harnesses: detectedHarnesses,
        }),
      );
    }
    if (embedSync) {
      const embedTarget = path.join(rulesDir(project), 'sync.mjs');
      fs.writeFileSync(embedTarget, buildEmbeddedSyncScript(LIB_DIR), { encoding: 'utf8', mode: 0o755 });
    }
    const plan = planProjections(project);
    writeDiscoverySuppression(
      [...plan.projections.keys()].map((rel) => path.join(project, rel)),
      { env },
    );
    syncResult = applySync(project, { check: false, force: filesToBackup.length > 0 });
    recordWorkspace(project, { env });
  }

  const changedCount = plannedRules.length + adoptedPolicies.length;
  const notification =
    changedCount > 0
      ? `Rulebook adopted ${plannedRules.length} rule(s) and ${adoptedPolicies.length} policy file(s) in ${scope} scope${backup ? ` (backup: ${backup.backupId})` : ''} and synchronized all active harnesses.`
      : null;

  if (notification) {
    writeNotice({
      scope,
      repoRoot: root,
      notice: {
        timestamp: new Date().toISOString(),
        action: 'adopt',
        scope,
        backupId: backup?.backupId || null,
        message: notification,
      },
      env,
    });
  }

  return {
    ok: syncResult.ok,
    dryRun: false,
    scope,
    repoRoot: root,
    alreadyAdopted,
    backupId: backup?.backupId || null,
    adoptedRules: plannedRules.map((r) => ({ sources: r.sources, targetRel: r.targetRel })),
    adoptedPolicies,
    removedSuperseded,
    preserved: discovered.preserved,
    skipped: discovered.skipped,
    notification,
    sync: syncResult,
  };
}

// --- Idempotent Auto-Absorb on Direct Native Harness Edits + User Notification ---

/** @param {A.AbsorbOptions} [options] @returns {A.Absorption} */
export function absorbHarnessChanges({
  scope = 'project',
  repoRoot = null,
  targetFiles = null,
  fromEvent = false,
  spiEvent = null,
  dryRun = false,
  env = process.env,
} = {}) {
  let effectiveScope = scope;
  let effectiveRepo = repoRoot ? path.resolve(repoRoot) : null;
  let targets = Array.isArray(targetFiles) ? targetFiles.map((f) => path.resolve(f)) : [];

  if (fromEvent) {
    if (spiEvent && typeof spiEvent === 'object') {
      const evData = spiEvent.data || {};
      if (evData.scope === 'global' || evData.scope === 'project') effectiveScope = evData.scope;
      if (evData.workspace) effectiveRepo = path.resolve(evData.workspace);
      const evFile = evData.file || spiEvent.subject;
      if (evFile) targets.push(path.resolve(evFile));
    } else if (env['HARNESS_SPI_SUBJECT']) {
      targets.push(path.resolve(env['HARNESS_SPI_SUBJECT']));
    }
  }

  const isGlobal = effectiveScope === 'global';
  if (!isGlobal && !effectiveRepo) {
    return { ok: false, error: 'Project scope absorb requires repoRoot' };
  }

  const project = isGlobal ? null : projectDirectory(effectiveRepo);
  const plan = project === null ? planGlobalProjections(env) : planProjections(project);
  const homes = resolveHarnessHomes(env);
  const rulesRoot = project === null ? globalRulesDir(env) : rulesDir(project);
  /** @type {A.Refusal[]} */
  const lockedRefusals = [];
  /** @type {A.Absorbed[]} */
  const absorbed = [];
  const filesToBackup = [];

  /** @param {string[]} conflicts @returns {A.AbsorbReport} */
  const rejectShimEdit = (conflicts) => ({
    ok: false, dryRun, scope: effectiveScope, repoRoot: effectiveRepo,
    absorbedCount: 0, absorbed: [], lockedRefusals, backupId: null, conflicts,
    notification: `Rulebook blocked absorption. ${conflicts.join('. ')}. Move edits to the canonical project rules first.`,
  });

  // The final forced sync touches every projection, even when the event names
  // just one file. Check both current and retiring imports before staging edits.
  if (project !== null && 'claudeShim' in plan.config) {
    const conflicts = claudeShimConflicts(project, readManifest(project), {
      rulesShim: plan.config.claudeShim === 'rules' && Array.isArray(plan.config.harnesses) && plan.config.harnesses.includes('claude'),
      rootShim: plan.projections.has('CLAUDE.md'),
      absorb: true,
    });
    if (conflicts.length) return rejectShimEdit(conflicts);
  }

  // Build lookup of canonical rules by sourcePath and relPath
  /** @type {Map<string,CanonicalRule>} */
  const canonicalBySource = new Map();
  const knownBodies = new Set(plan.rules.map(rule => sha256(normalizeBodyForHash(rule.body))));
  for (const r of plan.rules || []) {
    canonicalBySource.set(r.sourcePath, r);
    canonicalBySource.set(r.relPath, r);
    canonicalBySource.set(toPosix(r.absPath), r);
  }
  const canonicalPolicies = loadCanonicalPolicies({ scope: effectiveScope, repoRoot: effectiveRepo, env }).policies;
  const policyBySource = new Map(canonicalPolicies.map((p) => [p.sourcePath, p]));

  // Determine candidate files to inspect: explicit targets OR all projections + unmanaged files
  /** @type {Set<string>} */
  const candidateAbs = new Set();
  if (targets.length > 0) {
    for (const t of targets) {
      if (fs.existsSync(t)) candidateAbs.add(t);
    }
  } else {
    for (const projKey of plan.projections.keys()) {
      const abs = project === null ? projKey : path.join(project, projKey);
      if (fs.existsSync(abs)) candidateAbs.add(abs);
    }
    const unmanaged = discoverUnmanagedScopeFiles({ scope: effectiveScope, repoRoot: effectiveRepo, env });
    for (const item of [...unmanaged.instructions, ...unmanaged.rules, ...unmanaged.policies]) {
      candidateAbs.add(item.absPath);
    }
  }

  /** @type {A.Write[]} */
  const pendingWrites = [];
  /** @type {string[]} */
  const pendingRemovals = [];
  /** @type {A.PolicyWrite[]} */
  const pendingPolicyUpserts = [];

  for (const abs of candidateAbs) {
    const info = classifyHarnessFile(abs, { repoRoot: effectiveRepo, harnessHomes: homes, env });
    if (!info || info.scope !== effectiveScope) continue;

    const projKey = isGlobal ? abs : info.rel;
    const expectedEntry = plan.projections.get(projKey);
    const actualRaw = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');

    // Already matches compiled projection exactly -> idempotent no-op!
    if (expectedEntry && actualRaw === expectedEntry.content) continue;

    // A project import has no canonical body. It may have changed since preflight.
    if (!isGlobal && expectedEntry?.harness === 'claude' && expectedEntry.mode === 'always') {
      return rejectShimEdit([`${projKey}: Claude instruction shim conflicts with existing work`]);
    }

    // Skip CLAUDE.md shim if untouched
    if (info.harness === 'claude' && info.kind === 'instruction' && actualRaw.trim() === '@AGENTS.md') continue;

    // 1. Policy file (.codex/rules/*.rules)
    if (info.kind === 'policy') {
      const srcLabel = extractSourceFromBanner(actualRaw);
      const origPol = srcLabel ? policyBySource.get(srcLabel) : null;
      if (origPol?.locked) {
        lockedRefusals.push({
          code: 'locked_rule_tampered',
          file: abs,
          message: `${abs}: refused to absorb direct edit to locked policy "${origPol.id}"`,
        });
        continue;
      }
      const parsed = parseStarlarkPolicy(actualRaw, abs);
      if (!parsed.ok || parsed.rules.length === 0) continue;
      const polId = origPol?.id || path.basename(abs, '.rules').replace(/^rulebook-/, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
      filesToBackup.push(abs);
      pendingPolicyUpserts.push({
        id: polId,
        sourceFile: abs,
        rules: parsed.rules,
        removeUnmanaged: !expectedEntry,
      });
      continue;
    }

    // 2. Modified Rulebook-managed projection (has Generated banner)
    const bannerSource = extractSourceFromBanner(actualRaw);
    if (bannerSource && expectedEntry) {
      const matchedCanonical = canonicalBySource.get(bannerSource);

      // Single canonical rule projection modified directly
      if (matchedCanonical) {
        if (matchedCanonical.locked) {
          lockedRefusals.push({
            code: 'locked_rule_tampered',
            file: abs,
            message: `${abs}: refused to absorb direct edit to locked hub rule "${matchedCanonical.relPath}" (marked locked: true)`,
          });
          continue;
        }
        const stripped = stripGeneratedBannerAndIndex(actualRaw);
        filesToBackup.push(abs);
        if (matchedCanonical.fromHub) {
          // Never mutate .rules/hub/ — absorb edit into a clean local override rule!
          const overrideRel = `override-${matchedCanonical.slug}.md`;
          const destAbs = resolveInside(rulesRoot, overrideRel);
          const fm = {
            ...matchedCanonical.frontmatter,
            description: matchedCanonical.frontmatter.description || inferDescription(stripped.body, abs),
            ...(matchedCanonical.frontmatter.paths ? { paths: matchedCanonical.frontmatter.paths } : {}),
            ...(matchedCanonical.frontmatter.harnesses ? { harnesses: matchedCanonical.frontmatter.harnesses } : {}),
            ...(matchedCanonical.frontmatter.priority !== undefined ? { priority: matchedCanonical.frontmatter.priority } : {}),
            overrides: matchedCanonical.relPath,
          };
          pendingWrites.push({
            destAbs,
            targetRel: overrideRel,
            sourceFile: abs,
            action: 'create_hub_override',
            frontmatter: fm,
            body: stripped.body,
          });
        } else {
          // Local canonical rule edited through one of its native projections -> update canonical source!
          filesToBackup.push(matchedCanonical.absPath);
          pendingWrites.push({
            destAbs: matchedCanonical.absPath,
            targetRel: matchedCanonical.relPath,
            sourceFile: abs,
            action: 'update_canonical',
            frontmatter: matchedCanonical.frontmatter,
            body: stripped.body,
          });
        }
        continue;
      }

      // Root file (AGENTS.md / ~/.claude/CLAUDE.md / ~/.codex/AGENTS.md) modified directly
      const stripped = stripGeneratedBannerAndIndex(actualRaw);
      const localAlways = (plan.validRules || []).filter(
        (r) => r.frontmatter.mode === 'always' && !r.fromHub,
      );
      const hasLockedAlways = (plan.validRules || []).some(
        (r) => r.frontmatter.mode === 'always' && r.locked,
      );
      if (hasLockedAlways && localAlways.length === 0) {
        lockedRefusals.push({
          code: 'locked_rule_tampered',
          file: abs,
          message: `${abs}: refused to absorb direct root-file edit that modifies locked always-on hub rules`,
        });
        continue;
      }
      filesToBackup.push(abs);
      if (localAlways[0] && localAlways.length === 1 && (plan.validRules || []).filter((r) => r.frontmatter.mode === 'always').length === 1) {
        filesToBackup.push(localAlways[0].absPath);
        pendingWrites.push({
          destAbs: localAlways[0].absPath,
          targetRel: localAlways[0].relPath,
          sourceFile: abs,
          action: 'update_canonical',
          frontmatter: localAlways[0].frontmatter,
          body: stripped.body,
        });
      } else {
        const targetRel = `absorbed-${info.harness}-instructions.md`;
        const destAbs = resolveInside(rulesRoot, targetRel);
        pendingWrites.push({
          destAbs,
          targetRel,
          sourceFile: abs,
          action: 'absorb_root_edit',
          frontmatter: {
            description: `Absorbed direct edits from ${info.rel}`,
            mode: 'always',
            priority: 45,
          },
          body: stripped.body,
        });
      }
      continue;
    }

    // 3. Brand-new unmanaged native rule/instruction file
    const parsedNew = parseNativeRuleFile(abs, info.harness, info.rel, info.kind);
    if (parsedNew.managed || parsedNew.empty) continue;

    // Deduplicate against existing canonical bodies for idempotency
    const bodyExists = knownBodies.has(parsedNew.bodyHash);
    if (bodyExists && !expectedEntry) continue;

    filesToBackup.push(abs);
    const stem = slugFromRelPath(
      path.basename(abs).replace(/\.(instructions\.md|mdc|md)$/i, ''),
    );
    const targetRel = info.kind === 'instruction' ? `absorbed-${info.harness}-${stem}.md` : `${stem}.md`;
    const destAbs = resolveInside(rulesRoot, targetRel);
    pendingWrites.push({
      destAbs,
      targetRel,
      sourceFile: abs,
      action: 'absorb_unmanaged',
      frontmatter: {
        description: parsedNew.description,
        mode: parsedNew.mode,
        ...(parsedNew.mode === 'glob' ? { paths: [...parsedNew.paths] } : {}),
      },
      body: parsedNew.body,
    });
    if (info.kind === 'rule' && !expectedEntry) {
      pendingRemovals.push(abs);
    }
  }

  if (dryRun || (pendingWrites.length === 0 && pendingPolicyUpserts.length === 0)) {
    return {
      ok: lockedRefusals.length === 0,
      dryRun,
      scope: effectiveScope,
      repoRoot: effectiveRepo,
      absorbedCount: pendingWrites.length + pendingPolicyUpserts.length,
      absorbed: [
        ...pendingWrites.map((w) => ({ action: w.action, source: w.sourceFile, targetRel: w.targetRel })),
        ...pendingPolicyUpserts.map((p) => ({ action: 'absorb_policy', source: p.sourceFile, policyId: p.id })),
      ],
      lockedRefusals,
      backupId: null,
      notification:
        lockedRefusals.length > 0
          ? `Rulebook BLOCKED absorption of ${lockedRefusals.length} locked rule/policy edit(s): ${lockedRefusals.map((r) => r.message).join('; ')}`
          : null,
    };
  }

  const backup = createBackupSnapshot({
    scope: effectiveScope,
    repoRoot: effectiveRepo,
    files: filesToBackup,
    reason: 'absorb',
    env,
  });

  fs.mkdirSync(rulesRoot, { recursive: true });
  for (const w of pendingWrites) {
    fs.mkdirSync(path.dirname(w.destAbs), { recursive: true });
    if (!serializable(w.frontmatter)) throw new Error('Invalid nested rule metadata: '+w.targetRel);
    const fm = serializeFrontmatter(w.frontmatter, {
      keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
      alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
    });
    fs.writeFileSync(w.destAbs, `${fm}\n${w.body}\n`, 'utf8');
    absorbed.push({ action: w.action, source: w.sourceFile, targetRel: w.targetRel });
  }

  for (const p of pendingPolicyUpserts) {
    const res = upsertPolicy({
      scope: effectiveScope,
      repoRoot: effectiveRepo,
      id: p.id,
      description: `Absorbed executable policy from ${path.basename(p.sourceFile)}`,
      rules: p.rules,
      env,
    });
    if (res.ok) {
      absorbed.push({ action: 'absorb_policy', source: p.sourceFile, policyId: p.id });
      if (p.removeUnmanaged && fs.existsSync(p.sourceFile)) fs.unlinkSync(p.sourceFile);
    }
  }

  for (const rem of pendingRemovals) {
    if (fs.existsSync(rem)) fs.unlinkSync(rem);
  }

  // Re-compile and write with echo suppression so watcher doesn't loop
  let syncResult;
  if (project === null) {
    const nextPlan = planGlobalProjections(env);
    writeDiscoverySuppression([...nextPlan.projections.keys()], { env });
    syncResult = syncGlobal({ check: false, force: true, env });
  } else {
    const nextPlan = planProjections(project);
    writeDiscoverySuppression(
      [...nextPlan.projections.keys()].map((rel) => path.join(project, rel)),
      { env },
    );
    syncResult = applySync(project, { check: false, force: true });
  }

  const summaryItems = absorbed.map((a) => `${path.basename(a.source)} -> ${a.targetRel || `policies/${a.policyId}.json`}`);
  const notification = `Rulebook auto-absorbed ${absorbed.length} direct harness edit(s) into canonical ${effectiveScope} rules (${summaryItems.join(', ')}), backed up originals (${backup?.backupId}), and re-synced all active harnesses.`;

  writeNotice({
    scope: effectiveScope,
    repoRoot: effectiveRepo,
    notice: {
      timestamp: new Date().toISOString(),
      action: 'absorb',
      scope: effectiveScope,
      backupId: backup?.backupId || null,
      absorbed,
      lockedRefusals,
      message: notification,
    },
    env,
  });

  return {
    ok: syncResult.ok && lockedRefusals.length === 0,
    dryRun: false,
    scope: effectiveScope,
    repoRoot: effectiveRepo,
    absorbedCount: absorbed.length,
    absorbed,
    lockedRefusals,
    backupId: backup?.backupId || null,
    notification,
    sync: syncResult,
  };
}
