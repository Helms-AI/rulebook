// Centralized rulebook hub repository engine (v3):
// - 1-to-many ordered hub subscriptions (project & global scopes)
// - Hub-to-hub inheritance (`extends`) with transitive remote auto-resolution & diamond deduplication
// - Cross-hub pack composition (`<parent-hub>:<pack>`) with cycle detection
// - Strict policy locks (`locked: true` + hub `requiredPacks`)
// - SHA-256 lockfile v2 (`resolvedOrder`, per-hub commits, file provenance)
// - Effective-rule provenance & per-hub budget inspection (`explainRules`)

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseFrontmatter,
  serializeFrontmatter,
  validateRuleFrontmatter,
} from './frontmatter.mjs';
import { analyzeClaudePaths } from './globs.mjs';
import { applySync, planProjections, removeEmptyParentDirs } from './compiler.mjs';
import { planGlobalProjections, syncGlobal } from './global.mjs';
import { detectActiveHarnesses } from './spi-port.mjs';
import { createBackupSnapshot, readLastNotice } from './adopt.mjs';
import {
  POLICY_SCHEMA_VERSION,
  loadCanonicalPolicies,
  normalizeDecision,
  removePolicy,
  validatePolicyDocument,
} from './policy.mjs';
import { loadMachineRegistry, recordHub, recordWorkspace, saveMachineRegistry } from './registry.mjs';
import {
  buildVirtualHubSnapshot,
  getSnapshotByVirtualUri,
  isStreamableRemote,
  listSupportedTransports,
  parseHubLocator,
  pushHubChangesSync,
  streamHubSnapshotSync,
} from './transports/index.mjs';

export { listSupportedTransports, parseHubLocator };
import {
  auditHubSourceConfig,
  describeIgnoredHubSources,
  disabledHubSourceError,
  resolveHubSourcePolicy,
  streamingEnv,
  streamingTransportHint,
} from './hub-source-policy.mjs';
import { resolveHubSyncSettings } from './hub-sync-settings.mjs';
import {
  CONFIG_VERSION,
  HUB_LOCK_VERSION,
  HUB_SUBDIR_NAME,
  PLUGIN_VERSION,
  RULES_DIR_NAME,
  configPath,
  extractHubNameFromRelPath,
  globalCacheDir,
  globalConfigPath,
  globalHubLockPath,
  globalRulesDir,
  hubLockPath,
  isHubRuleRelPath,
  loadCanonicalRules,
  loadCanonicalRulesFromDir,
  loadConfig,
  loadGlobalConfig,
  loadProjectLocalConfig,
  normalizeHubSubscription,
  normalizeRuleRelPath,
  readHubLockAt,
  resolveGlobalHome,
  resolveInside,
  rulesDir,
  saveGlobalConfig,
  saveProjectConfig,
  saveProjectLocalConfig,
  toPosix,
} from './config.mjs';

export const HUB_MANIFEST_FILE = 'rulebook-hub.json';
export const HUB_MANIFEST_VERSION = 2;

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeBodyForComparison(text) {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function collectGlobalLockedBodyHashes(env = process.env) {
  const hashes = new Set();
  try {
    const gLoaded = loadGlobalConfig(env);
    if (!gLoaded.config.global?.installed || gLoaded.needsMigration) return hashes;
    const gPlan = planGlobalProjections(env);
    for (const r of gPlan.validRules || []) {
      if (r.locked === true && r.body) {
        hashes.add(sha256(normalizeBodyForComparison(r.body)));
      }
    }
  } catch {
    // non-fatal fallback
  }
  return hashes;
}

function isAbsoluteOrHomePath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  return path.isAbsolute(p) || p.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(p);
}

function sanitizeHubName(name) {
  const cleaned = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) throw new Error('Hub name must contain at least one alphanumeric character');
  return cleaned;
}

function isGitRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

function git(dir, args, env = process.env) {
  return execFileSync('git', args, {
    cwd: dir,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryGit(dir, args, env = process.env) {
  try {
    return git(dir, args, env);
  } catch {
    return null;
  }
}

function gitAutoCommit(hubDir, relFiles, message, env = process.env) {
  if (!isGitRepo(hubDir)) {
    return { committed: false, reason: 'hub is not a git repository' };
  }
  const existingOrTracked = relFiles.filter((rel) => {
    const abs = resolveInside(hubDir, rel);
    return fs.existsSync(abs) || tryGit(hubDir, ['ls-files', '--error-unmatch', rel], env) !== null;
  });
  if (existingOrTracked.length === 0) {
    return { committed: false, reason: 'no files to stage' };
  }
  try {
    git(hubDir, ['add', '--', ...existingOrTracked], env);
  } catch (err) {
    return { committed: false, warning: `git add failed: ${err.stderr?.toString().trim() || err.message}` };
  }

  try {
    execFileSync('git', ['diff', '--cached', '--quiet'], { cwd: hubDir, env, stdio: 'ignore' });
    return { committed: false, reason: 'no changes to commit' };
  } catch {
    // Staged changes exist — proceed to commit
  }

  try {
    git(hubDir, ['commit', '-m', message], env);
    const sha = tryGit(hubDir, ['rev-parse', '--short', 'HEAD'], env);
    return { committed: true, commit: sha, message };
  } catch (err) {
    return {
      committed: false,
      warning: `git commit failed (configure git user.name/user.email if needed): ${err.stderr?.toString().trim() || err.message}`,
    };
  }
}

export function normalizeHubExtendEntry(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const colon = trimmed.indexOf(':');
    if (colon > 0) {
      const name = sanitizeHubName(trimmed.slice(0, colon));
      const packs = trimmed
        .slice(colon + 1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return { name, packs, include: [], exclude: [], hasExplicitSelection: true };
    }
    return { name: sanitizeHubName(trimmed), include: [], exclude: [], hasExplicitSelection: false };
  }
  if (!raw || typeof raw !== 'object') return null;
  const name = raw.name ? sanitizeHubName(raw.name) : null;
  if (!name) return null;
  const hasExplicitPacks = Array.isArray(raw.packs);
  const hasExplicitInclude = Array.isArray(raw.include) && raw.include.length > 0;
  const entry = {
    name,
    ...(raw.remote ? { remote: String(raw.remote) } : {}),
    ...(raw.path ? { path: String(raw.path) } : {}),
    ...(raw.ref ? { ref: String(raw.ref) } : {}),
    ...(hasExplicitPacks ? { packs: [...new Set(raw.packs.map(String))] } : {}),
    include: Array.isArray(raw.include)
      ? [...new Set(raw.include.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
      : [],
    exclude: Array.isArray(raw.exclude)
      ? [...new Set(raw.exclude.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
      : [],
    hasExplicitSelection: hasExplicitPacks || hasExplicitInclude,
  };
  return entry;
}

function serializeExtendEntry(entry) {
  const out = { name: entry.name };
  if (entry.remote) out.remote = entry.remote;
  if (entry.path) out.path = entry.path;
  if (entry.ref) out.ref = entry.ref;
  if (Array.isArray(entry.packs)) out.packs = entry.packs;
  if (Array.isArray(entry.include) && entry.include.length > 0) out.include = entry.include;
  if (Array.isArray(entry.exclude) && entry.exclude.length > 0) out.exclude = entry.exclude;
  return out;
}

export function loadHubManifest(hubDir) {
  const file = path.join(path.resolve(hubDir), HUB_MANIFEST_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const rawExtends = Array.isArray(parsed.extends) ? parsed.extends : [];
    return {
      ...parsed,
      version: parsed.version ?? 1,
      defaultPacks: Array.isArray(parsed.defaultPacks) ? parsed.defaultPacks.map(String) : ['base'],
      requiredPacks: Array.isArray(parsed.requiredPacks) ? [...new Set(parsed.requiredPacks.map(String))] : [],
      extends: rawExtends.map(normalizeHubExtendEntry).filter(Boolean),
      subscribers: normalizeHubSubscriberList(parsed.subscribers),
    };
  } catch {
    return null;
  }
}

// Repositories ("owner/name") a hub delivers its changes to when the change is made away from
// the machines that have those repositories checked out.
export function normalizeHubSubscriberList(raw) {
  if (!Array.isArray(raw)) return [];
  const clean = raw
    .map((entry) => String(entry ?? '').trim().replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, ''))
    .filter((entry) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry));
  return [...new Set(clean)].sort((a, b) => a.localeCompare(b));
}

function formatHubManifestObject(manifest) {
  return {
    version: HUB_MANIFEST_VERSION,
    name: manifest.name,
    description: manifest.description || '',
    initialized: true,
    initializedAt: manifest.initializedAt || new Date().toISOString(),
    pluginVersion: PLUGIN_VERSION,
    defaultPacks: Array.isArray(manifest.defaultPacks) ? manifest.defaultPacks : ['base'],
    requiredPacks: Array.isArray(manifest.requiredPacks) ? [...new Set(manifest.requiredPacks)] : [],
    extends: (manifest.extends || []).map(serializeExtendEntry),
    ...(normalizeHubSubscriberList(manifest.subscribers).length > 0
      ? { subscribers: normalizeHubSubscriberList(manifest.subscribers) }
      : {}),
  };
}

function writeHubManifest(hubDir, manifest) {
  const clean = formatHubManifestObject(manifest);
  fs.writeFileSync(path.join(path.resolve(hubDir), HUB_MANIFEST_FILE), `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  return clean;
}

function openHubTarget(target, { fetch = false, env = process.env } = {}) {
  if (typeof target === 'string' && target.startsWith('stream://')) {
    const entry = getSnapshotByVirtualUri(target);
    if (!entry) {
      return { ok: false, error: `Streamed hub snapshot "${target}" expired or was not found` };
    }
    const snap = entry.snapshot;
    return {
      ok: true,
      kind: 'stream',
      hubDir: snap.virtualUri,
      transport: snap.transport,
      remote: snap.remote,
      commit: snap.revision,
      manifest: snap.manifest,
      rules: snap.rules,
      policies: snap.policies,
      packsMap: snap.packsMap,
      snapshot: snap,
      locator: entry.locator,
    };
  }
  const streamEnv = streamingEnv(env);
  if (typeof target === 'string' && isStreamableRemote(target, { env: streamEnv })) {
    try {
      const locator = parseHubLocator(target, { env: streamEnv });
      const snap = streamHubSnapshotSync(locator, { fetch, env: streamEnv });
      return {
        ok: true,
        kind: 'stream',
        hubDir: snap.virtualUri,
        transport: snap.transport,
        remote: snap.remote,
        commit: snap.revision,
        manifest: snap.manifest,
        rules: snap.rules,
        policies: snap.policies,
        packsMap: snap.packsMap,
        snapshot: snap,
        locator,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const absHub = path.resolve(String(target));
  if (resolveHubSourcePolicy(env).streamOnly) {
    return disabledHubSourceError('explicit-path', absHub);
  }
  const manifest = loadHubManifest(absHub);
  if (!manifest) {
    return { ok: false, error: `${absHub} is not an initialized rulebook hub (${HUB_MANIFEST_FILE} missing)` };
  }
  return {
    ok: true,
    kind: 'local',
    hubDir: absHub,
    transport: 'local',
    remote: tryGit(absHub, ['remote', 'get-url', 'origin'], env),
    commit: tryGit(absHub, ['rev-parse', 'HEAD'], env),
    manifest,
    rules: loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules'),
    policies: loadHubPoliciesFromDir(absHub),
    packsMap: loadRawPacks(absHub),
    snapshot: null,
    locator: null,
  };
}

function loadRawPacks(hubDir) {
  const packsDir = path.join(path.resolve(hubDir), 'packs');
  const packs = new Map();
  if (!fs.existsSync(packsDir)) return packs;
  const entries = fs.readdirSync(packsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
    const abs = path.join(packsDir, entry.name);
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const name = parsed.name || entry.name.replace(/\.json$/i, '');
    packs.set(name, {
      name,
      file: `packs/${entry.name}`,
      description: String(parsed.description || ''),
      extends: Array.isArray(parsed.extends) ? parsed.extends.map(String) : [],
      rules: Array.isArray(parsed.rules) ? parsed.rules.map((r) => toPosix(String(r)).replace(/^rules\//, '')) : [],
      policies: Array.isArray(parsed.policies)
        ? parsed.policies.map((p) => {
            const clean = toPosix(String(p)).replace(/^policies\//, '');
            return clean.endsWith('.json') ? clean : `${clean}.json`;
          })
        : [],
    });
  }
  return packs;
}

function loadHubPoliciesFromDir(hubDir) {
  const polDir = path.join(path.resolve(hubDir), 'policies');
  if (!fs.existsSync(polDir)) return [];
  const entries = fs.readdirSync(polDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.json')) continue;
    const abs = path.join(polDir, ent.name);
    const raw = fs.readFileSync(abs, 'utf8');
    try {
      const parsed = JSON.parse(raw);
      const check = validatePolicyDocument(parsed, `policies/${ent.name}`);
      out.push({
        relPath: ent.name,
        sourcePath: `policies/${ent.name}`,
        absPath: abs,
        id: parsed.id || ent.name.replace(/\.json$/i, ''),
        description: String(parsed.description || ''),
        locked: parsed.locked === true,
        harnesses: Array.isArray(parsed.harnesses) ? parsed.harnesses : null,
        rules: Array.isArray(parsed.rules) ? parsed.rules : [],
        raw,
        bytes: Buffer.byteLength(raw, 'utf8'),
        valid: check.ok,
        errors: check.errors,
      });
    } catch (err) {
      out.push({
        relPath: ent.name,
        sourcePath: `policies/${ent.name}`,
        absPath: abs,
        id: ent.name.replace(/\.json$/i, ''),
        description: '',
        locked: false,
        harnesses: null,
        rules: [],
        raw,
        bytes: Buffer.byteLength(raw, 'utf8'),
        valid: false,
        errors: [`Failed to parse policies/${ent.name}: ${err.message}`],
      });
    }
  }
  return out;
}

export function resolvePackPolicies(packsMap, packName, stack = []) {
  if (stack.includes(packName)) {
    throw new Error(`Circular pack inheritance detected: ${[...stack, packName].join(' -> ')}`);
  }
  const pack = packsMap.get(packName);
  if (!pack) throw new Error(`Unknown hub pack "${packName}"`);
  const resolved = [];
  const seen = new Set();
  for (const parent of pack.extends) {
    if (parent.includes(':')) continue;
    for (const p of resolvePackPolicies(packsMap, parent, [...stack, packName])) {
      if (!seen.has(p)) {
        seen.add(p);
        resolved.push(p);
      }
    }
  }
  for (const p of pack.policies || []) {
    const clean = toPosix(p).replace(/^policies\//, '');
    const norm = clean.endsWith('.json') ? clean : `${clean}.json`;
    if (!seen.has(norm)) {
      seen.add(norm);
      resolved.push(norm);
    }
  }
  return resolved;
}

export function resolvePackPoliciesAcrossGraph(nodesMap, hubName, packName, stack = []) {
  const key = `${hubName}:${packName}`;
  if (stack.includes(key)) {
    throw new Error(`Circular pack inheritance detected: ${[...stack, key].join(' -> ')}`);
  }
  const node = nodesMap.get(hubName);
  if (!node) throw new Error(`Unknown hub "${hubName}" referenced by pack "${packName}"`);
  const pack = node.packsMap.get(packName);
  if (!pack) throw new Error(`Unknown hub pack "${packName}" in hub "${hubName}"`);

  const resolved = [];
  const seen = new Set();
  const pushPol = (originHub, relPath) => {
    const k = `${originHub}::${relPath}`;
    if (!seen.has(k)) {
      seen.add(k);
      resolved.push({ hubName: originHub, relPath });
    }
  };

  for (const parentRef of pack.extends) {
    const colon = parentRef.indexOf(':');
    if (colon > 0) {
      const targetHub = sanitizeHubName(parentRef.slice(0, colon));
      const targetPack = parentRef.slice(colon + 1).trim();
      if (!nodesMap.has(targetHub)) {
        throw new Error(
          `Pack "${packName}" in hub "${hubName}" extends "${parentRef}", but hub "${targetHub}" is not declared in "${hubName}"'s extends (or subscribed hubs)`,
        );
      }
      for (const item of resolvePackPoliciesAcrossGraph(nodesMap, targetHub, targetPack, [...stack, key])) {
        pushPol(item.hubName, item.relPath);
      }
    } else {
      for (const item of resolvePackPoliciesAcrossGraph(nodesMap, hubName, parentRef, [...stack, key])) {
        pushPol(item.hubName, item.relPath);
      }
    }
  }
  for (const p of pack.policies || []) {
    const clean = toPosix(p).replace(/^policies\//, '');
    pushPol(hubName, clean.endsWith('.json') ? clean : `${clean}.json`);
  }
  return resolved;
}

// Intra-hub pack resolver (supports single-hub catalog inspection when no cross-hub refs exist).
export function resolvePackRules(packsMap, packName, stack = []) {
  if (stack.includes(packName)) {
    throw new Error(`Circular pack inheritance detected: ${[...stack, packName].join(' -> ')}`);
  }
  const pack = packsMap.get(packName);
  if (!pack) {
    throw new Error(`Unknown hub pack "${packName}"`);
  }
  const resolved = [];
  const seen = new Set();
  for (const parent of pack.extends) {
    if (parent.includes(':')) {
      // Cross-hub pack reference; handled by resolvePackRulesAcrossGraph during full graph resolution
      continue;
    }
    for (const r of resolvePackRules(packsMap, parent, [...stack, packName])) {
      if (!seen.has(r)) {
        seen.add(r);
        resolved.push(r);
      }
    }
  }
  for (const r of pack.rules) {
    const clean = toPosix(r).replace(/^rules\//, '');
    if (!seen.has(clean)) {
      seen.add(clean);
      resolved.push(clean);
    }
  }
  return resolved;
}

// Cross-hub pack resolver: resolves local packs ("base") and cross-hub packs ("org-base:security")
// returning ordered `{ hubName, relPath }` entries with full cycle detection.
export function resolvePackRulesAcrossGraph(nodesMap, hubName, packName, stack = []) {
  const key = `${hubName}:${packName}`;
  if (stack.includes(key)) {
    throw new Error(`Circular pack inheritance detected: ${[...stack, key].join(' -> ')}`);
  }
  const node = nodesMap.get(hubName);
  if (!node) {
    throw new Error(`Unknown hub "${hubName}" referenced by pack "${packName}"`);
  }
  const pack = node.packsMap.get(packName);
  if (!pack) {
    throw new Error(`Unknown hub pack "${packName}" in hub "${hubName}"`);
  }

  const resolved = [];
  const seen = new Set();
  const pushRule = (originHub, relPath) => {
    const k = `${originHub}::${relPath}`;
    if (!seen.has(k)) {
      seen.add(k);
      resolved.push({ hubName: originHub, relPath });
    }
  };

  for (const parentRef of pack.extends) {
    const colon = parentRef.indexOf(':');
    if (colon > 0) {
      const targetHub = sanitizeHubName(parentRef.slice(0, colon));
      const targetPack = parentRef.slice(colon + 1).trim();
      if (!nodesMap.has(targetHub)) {
        throw new Error(
          `Pack "${packName}" in hub "${hubName}" extends "${parentRef}", but hub "${targetHub}" is not declared in "${hubName}"'s extends (or subscribed hubs)`,
        );
      }
      for (const item of resolvePackRulesAcrossGraph(nodesMap, targetHub, targetPack, [...stack, key])) {
        pushRule(item.hubName, item.relPath);
      }
    } else {
      for (const item of resolvePackRulesAcrossGraph(nodesMap, hubName, parentRef, [...stack, key])) {
        pushRule(item.hubName, item.relPath);
      }
    }
  }

  for (const r of pack.rules) {
    pushRule(hubName, toPosix(r).replace(/^rules\//, ''));
  }

  return resolved;
}

function renderHubReadme(manifest, packsMap, rules, policies = []) {
  const extendsList = manifest.extends || [];
  const requiredPacks = manifest.requiredPacks || [];

  const packLines = [...packsMap.values()].map((p) => {
    let count = p.rules.length;
    let polCount = (p.policies || []).length;
    try {
      count = resolvePackRules(packsMap, p.name).length;
      polCount = resolvePackPolicies(packsMap, p.name).length;
    } catch {
      // Keep direct count on cycle
    }
    const ext = p.extends.length > 0 ? ` (extends: ${p.extends.join(', ')})` : '';
    const req = requiredPacks.includes(p.name) ? ' **[required]**' : '';
    const polNote = polCount > 0 ? `, ${polCount} policies` : '';
    return `- **\`${p.name}\`**${req} — ${p.description || 'Rule pack'}${ext} (${count} local rules${polNote})`;
  });

  const parentLines = extendsList.map((e) => {
    const packsText = Array.isArray(e.packs) ? ` packs: [${e.packs.join(', ')}]` : ' (default packs)';
    const refText = e.ref ? `@${e.ref}` : '';
    const remoteText = e.remote ? ` — \`${e.remote}\`` : '';
    return `- **\`${e.name}${refText}\`**${packsText}${remoteText}`;
  });

  const ruleRows = rules.map((r) => {
    const mode = r.frontmatter.mode || 'unknown';
    const flags = [
      r.frontmatter.locked ? 'locked' : null,
      r.frontmatter.overrides ? `overrides \`${r.frontmatter.overrides}\`` : null,
    ]
      .filter(Boolean)
      .join(', ') || '—';
    const desc = String(r.frontmatter.description || '').replace(/\|/g, '\\|');
    const paths = Array.isArray(r.frontmatter.paths) && r.frontmatter.paths.length > 0
      ? r.frontmatter.paths.map((p) => `\`${p}\``).join(', ')
      : '—';
    return `| \`rules/${r.relPath}\` | \`${mode}\` | ${paths} | ${flags} | ${desc} |`;
  });

  const lines = [
    `# ${manifest.name} (Rulebook Hub)`,
    '',
    manifest.description || 'Centralized canonical rulebook repository for Claude Code, OpenAI Codex, and Google Antigravity.',
    '',
  ];

  if (parentLines.length > 0) {
    lines.push('## Inherits From (Parent Hubs)', '', ...parentLines, '');
  }

  if (requiredPacks.length > 0) {
    lines.push('## Required Packs', '', `Always applied whenever this hub is used: ${requiredPacks.map((p) => `\`${p}\``).join(', ')}`, '');
  }

  const policyRows = (policies || []).map((pol) => {
    const flags = pol.locked ? 'locked' : '—';
    const desc = String(pol.description || '').replace(/\|/g, '\\|');
    return `| \`policies/${pol.relPath}\` | \`${pol.id}\` | ${pol.rules.length} | ${flags} | ${desc} |`;
  });

  lines.push(
    '## Packs',
    '',
    ...(packLines.length > 0 ? packLines : ['_No packs defined yet._']),
    '',
    '## Rules Catalog',
    '',
    ...(ruleRows.length > 0
      ? [
          '| Rule | Mode | Paths | Policy | Description |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...ruleRows,
        ]
      : ['_No rules stored yet._']),
    '',
    ...(policyRows.length > 0
      ? [
          '## Executable Policies Catalog',
          '',
          '| File | Policy ID | Rules | Lock | Description |',
          '| :--- | :--- | :--- | :--- | :--- |',
          ...policyRows,
          '',
        ]
      : []),
    '## Subscribe from a Project or Globally',
    '',
    '```bash',
    `rulebook hub subscribe --hub ${manifest.name} --packs ${(manifest.defaultPacks || ['base']).join(',')}`,
    `rulebook hub subscribe --global --hub ${manifest.name} --packs ${(manifest.defaultPacks || ['base']).join(',')}`,
    '```',
    '',
  );

  return lines.join('\n');
}

// Initialize a centralized rulebook hub repository in a user-selected directory (rulebook-hub.json v2).
export function initHub(
  hubDir,
  {
    name,
    description = 'Centralized canonical rulebook repository for Claude Code, OpenAI Codex, and Google Antigravity.',
    remote,
    defaultBranch = 'main',
    extendsHubs = [],
    requiredPacks = [],
    gitInit = true,
    commit = true,
    register = true,
    setDefault = false,
    env = process.env,
  } = {},
) {
  const absHub = path.resolve(hubDir);
  const hubName = sanitizeHubName(name || path.basename(absHub));
  fs.mkdirSync(absHub, { recursive: true });

  let didGitInit = false;
  if (gitInit && !isGitRepo(absHub)) {
    try {
      git(absHub, ['init', '-b', defaultBranch], env);
    } catch {
      git(absHub, ['init'], env);
    }
    didGitInit = true;
  }

  const existingManifest = loadHubManifest(absHub);
  const now = new Date().toISOString();
  const normalizedExtends = (extendsHubs || []).map(normalizeHubExtendEntry).filter(Boolean);
  const mergedExtends = existingManifest?.extends?.length && normalizedExtends.length === 0
    ? existingManifest.extends
    : normalizedExtends;
  const mergedRequiredPacks = [...new Set([...(existingManifest?.requiredPacks || []), ...(requiredPacks || []).map(String)])];

  const manifest = writeHubManifest(absHub, {
    name: hubName,
    description: existingManifest?.description || description,
    initializedAt: existingManifest?.initializedAt || now,
    defaultPacks: existingManifest?.defaultPacks || ['base'],
    requiredPacks: mergedRequiredPacks,
    extends: mergedExtends,
  });

  const rulesRoot = path.join(absHub, 'rules');
  const packsRoot = path.join(absHub, 'packs');
  const policiesRoot = path.join(absHub, 'policies');
  fs.mkdirSync(path.join(rulesRoot, 'global'), { recursive: true });
  fs.mkdirSync(path.join(rulesRoot, 'stacks'), { recursive: true });
  fs.mkdirSync(path.join(rulesRoot, 'workflows'), { recursive: true });
  fs.mkdirSync(packsRoot, { recursive: true });
  fs.mkdirSync(policiesRoot, { recursive: true });

  const touched = [HUB_MANIFEST_FILE, 'README.md'];

  const existingRules = loadCanonicalRulesFromDir(rulesRoot, 'rules');
  const starterRel = 'global/core.md';
  const starterAbs = path.join(rulesRoot, starterRel);
  let createdStarter = false;
  if (existingRules.length === 0 && !fs.existsSync(starterAbs)) {
    const starter = [
      '---',
      'description: "Shared baseline engineering invariants across repositories"',
      'mode: always',
      'priority: 20',
      '---',
      '',
      '# Shared Baseline Rules',
      '',
      'Add organization- or personal-wide invariants here. Subscribe projects via `packs: ["base"]`.',
      '',
    ].join('\n');
    fs.writeFileSync(starterAbs, starter, 'utf8');
    touched.push(`rules/${starterRel}`);
    createdStarter = true;
  }

  const basePackAbs = path.join(packsRoot, 'base.json');
  if (!fs.existsSync(basePackAbs)) {
    const basePack = {
      name: 'base',
      description: 'Baseline shared rules for any repository',
      extends: [],
      rules: createdStarter ? [starterRel] : [],
    };
    fs.writeFileSync(basePackAbs, `${JSON.stringify(basePack, null, 2)}\n`, 'utf8');
    touched.push('packs/base.json');
  }

  const rules = loadCanonicalRulesFromDir(rulesRoot, 'rules');
  const policies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(manifest, packsMap, rules, policies), 'utf8');

  const commitResult = commit
    ? gitAutoCommit(absHub, touched, `feat(hub): initialize rulebook hub ${hubName}`, env)
    : { committed: false, reason: 'commit disabled' };

  const detectedRemote = remote || tryGit(absHub, ['remote', 'get-url', 'origin'], env) || undefined;
  const detectedBranch = tryGit(absHub, ['symbolic-ref', '--short', 'HEAD'], env) || defaultBranch;

  let registration = null;
  if (register) {
    registration = registerHub({
      name: hubName,
      hubPath: absHub,
      remote: detectedRemote,
      defaultBranch: detectedBranch,
      setDefault,
      env,
    });
  } else {
    recordHub({ name: hubName, hubDir: absHub, remote: detectedRemote || null, env });
  }

  return {
    ok: true,
    hubName,
    hubDir: absHub,
    manifest,
    didGitInit,
    createdStarter,
    commit: commitResult,
    registered: Boolean(registration?.ok),
    isDefaultHub: registration?.defaultHub === hubName,
  };
}

// Configure a hub's parent `extends` entries and/or `requiredPacks` in rulebook-hub.json.
export function configureHubInheritance(
  hubDir,
  {
    action = 'add', // 'add' | 'remove' | 'set-required-packs'
    parentName = null,
    remote = null,
    parentPath = null,
    ref = null,
    packs = undefined,
    include = undefined,
    exclude = undefined,
    requiredPacks = undefined,
    commit = true,
    commitMessage = null,
    env = process.env,
  } = {},
) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;

  let nextExtends = [...(manifest.extends || [])];
  let nextRequiredPacks = [...(manifest.requiredPacks || [])];
  let defaultCommitMsg = `chore(hub): update inheritance in ${manifest.name}`;

  if (action === 'add' || action === 'upsert') {
    if (!parentName) {
      return { ok: false, error: 'parentName is required when adding/updating a hub extends entry' };
    }
    const cleanParent = sanitizeHubName(parentName);
    if (cleanParent === manifest.name) {
      return { ok: false, error: `Hub "${manifest.name}" cannot extend itself` };
    }
    const entry = normalizeHubExtendEntry({
      name: cleanParent,
      ...(remote ? { remote } : {}),
      ...(parentPath ? { path: parentPath } : {}),
      ...(ref ? { ref } : {}),
      ...(Array.isArray(packs) ? { packs } : {}),
      ...(Array.isArray(include) ? { include } : {}),
      ...(Array.isArray(exclude) ? { exclude } : {}),
    });
    const idx = nextExtends.findIndex((e) => e.name === cleanParent);
    if (idx >= 0) nextExtends[idx] = entry;
    else nextExtends.push(entry);
    defaultCommitMsg = `feat(hub): extend parent hub ${cleanParent}`;
  } else if (action === 'remove') {
    if (!parentName) {
      return { ok: false, error: 'parentName is required when removing a hub extends entry' };
    }
    const cleanParent = sanitizeHubName(parentName);
    const before = nextExtends.length;
    nextExtends = nextExtends.filter((e) => e.name !== cleanParent);
    if (nextExtends.length === before) {
      return { ok: false, error: `Hub "${manifest.name}" does not extend "${cleanParent}"` };
    }
    defaultCommitMsg = `chore(hub): remove parent hub ${cleanParent}`;
  } else if (action !== 'set-required-packs') {
    return { ok: false, error: `Unknown inheritance action "${action}" (expected "add", "remove", or "set-required-packs")` };
  }

  if (Array.isArray(requiredPacks)) {
    nextRequiredPacks = [...new Set(requiredPacks.map(String))];
    if (action === 'set-required-packs') {
      defaultCommitMsg = `feat(hub): set requiredPacks [${nextRequiredPacks.join(', ')}]`;
    }
  }

  if (opened.kind === 'stream') {
    const clean = formatHubManifestObject({
      ...manifest,
      extends: nextExtends,
      requiredPacks: nextRequiredPacks,
    });
    const nextReadme = renderHubReadme(clean, opened.packsMap, opened.rules, opened.policies);
    const pushRes = pushHubChangesSync(
      opened.locator,
      {
        upserts: {
          [HUB_MANIFEST_FILE]: `${JSON.stringify(clean, null, 2)}\n`,
          'README.md': nextReadme,
        },
        message: commitMessage || defaultCommitMsg,
      },
      { currentSnapshot: opened.snapshot, env },
    );
    if (!pushRes.ok) return pushRes;
    return {
      ok: true,
      hubName: clean.name,
      hubDir: opened.hubDir,
      transport: opened.transport,
      streamedWrite: true,
      manifest: clean,
      commit: { committed: true, commit: pushRes.revision, message: commitMessage || defaultCommitMsg, url: pushRes.url },
    };
  }

  const absHub = opened.hubDir;
  const saved = writeHubManifest(absHub, {
    ...manifest,
    extends: nextExtends,
    requiredPacks: nextRequiredPacks,
  });

  const rules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(saved, packsMap, rules), 'utf8');

  const commitResult = commit
    ? gitAutoCommit(absHub, [HUB_MANIFEST_FILE, 'README.md'], commitMessage || defaultCommitMsg, env)
    : { committed: false, reason: 'commit disabled' };

  return {
    ok: true,
    hubName: saved.name,
    hubDir: absHub,
    manifest: saved,
    commit: commitResult,
  };
}

/**
 * Refactor a child hub repository to inherit shared rules and packs from a parent hub:
 * - Configures `extends: [{ name: parentName, remote?, packs: [] }]` in child `rulebook-hub.json` (v2)
 * - Deletes byte/semantically identical duplicate rules from `childHubDir/rules/` when covered by parent packs
 * - Stamps `overrides: "<parentName>/<relPath>"` onto refined same-path rules in `childHubDir/rules/`
 * - Rewires `childHubDir/packs/*.json` with `<parentName>:<pack>` extends so every pack resolves identically
 * - Regenerates `README.md` and auto-commits locally (never auto-pushes).
 */
export function refactorHubInheritance({
  childHubDir,
  parentHubDir,
  parentName = null,
  parentRemote = null,
  commit = true,
  commitMessage = null,
  dryRun = false,
  env = process.env,
}) {
  const absChild = path.resolve(childHubDir);
  const absParent = path.resolve(parentHubDir);
  const childManifest = loadHubManifest(absChild);
  const parentManifest = loadHubManifest(absParent);
  if (!childManifest) {
    return { ok: false, error: `Child hub "${absChild}" is missing ${HUB_MANIFEST_FILE}` };
  }
  if (!parentManifest) {
    return { ok: false, error: `Parent hub "${absParent}" is missing ${HUB_MANIFEST_FILE}` };
  }
  const pName = sanitizeHubName(parentName || parentManifest.name);
  if (pName === childManifest.name) {
    return { ok: false, error: `Hub "${pName}" cannot extend itself` };
  }

  const parentRules = loadCanonicalRulesFromDir(path.join(absParent, 'rules'), 'rules');
  const childRules = loadCanonicalRulesFromDir(path.join(absChild, 'rules'), 'rules');
  const parentPacksMap = loadRawPacks(absParent);
  const childPacksMap = loadRawPacks(absChild);

  const parentByRel = new Map(parentRules.map((r) => [r.relPath, r]));
  const identicalCandidates = new Set();
  const overrideTargets = [];

  for (const cRule of childRules) {
    const pRule = parentByRel.get(cRule.relPath);
    if (!pRule) continue;
    const sameBody = normalizeBodyForComparison(cRule.body) === normalizeBodyForComparison(pRule.body);
    const sameMode = cRule.frontmatter.mode === pRule.frontmatter.mode;
    const pathsC = JSON.stringify([...(cRule.frontmatter.paths || [])].sort());
    const pathsP = JSON.stringify([...(pRule.frontmatter.paths || [])].sort());
    if (sameBody && sameMode && pathsC === pathsP) {
      identicalCandidates.add(cRule.relPath);
    } else if (!pRule.locked) {
      overrideTargets.push(cRule);
    }
  }

  // Precompute resolved rule sets for every pack before rewiring
  const oldChildPackResolved = new Map();
  for (const cPack of childPacksMap.values()) {
    try {
      oldChildPackResolved.set(cPack.name, new Set(resolvePackRules(childPacksMap, cPack.name)));
    } catch {
      oldChildPackResolved.set(cPack.name, new Set(cPack.rules));
    }
  }

  const parentPackResolved = new Map();
  for (const pPack of parentPacksMap.values()) {
    try {
      parentPackResolved.set(pPack.name, new Set(resolvePackRules(parentPacksMap, pPack.name)));
    } catch {
      parentPackResolved.set(pPack.name, new Set(pPack.rules));
    }
  }

  // Plan pack rewrites ensuring 100% lossless rule coverage
  const packUpdates = new Map(); // packName -> { extends: string[], rules: string[] }
  const retainedIdenticalRules = new Set();

  for (const cPack of childPacksMap.values()) {
    const desiredSet = oldChildPackResolved.get(cPack.name) || new Set();
    const directInherited = cPack.rules.filter((r) => identicalCandidates.has(r));

    // Rules already covered by intra-hub child packs that `cPack` extends
    const coveredByChildExtends = new Set();
    for (const ext of cPack.extends) {
      if (!ext.includes(':') && oldChildPackResolved.has(ext)) {
        for (const r of oldChildPackResolved.get(ext)) coveredByChildExtends.add(r);
      }
    }

    const uncoveredInherited = new Set(directInherited.filter((r) => !coveredByChildExtends.has(r)));
    const addedParentExtends = [];

    if (uncoveredInherited.size > 0 || (parentPackResolved.has(cPack.name) && [...(parentPackResolved.get(cPack.name) || [])].every((r) => desiredSet.has(r)))) {
      // Eligible parent packs whose rules are strictly a subset of `cPack`'s desired rules
      const eligibleParentPacks = [...parentPacksMap.values()]
        .map((pp) => ({
          name: pp.name,
          rules: parentPackResolved.get(pp.name) || new Set(),
        }))
        .filter((pp) => pp.rules.size > 0 && [...pp.rules].every((r) => desiredSet.has(r)));

      // Prefer exact same-named pack first, then greedy cover of uncoveredInherited
      eligibleParentPacks.sort((a, b) => {
        if (a.name === cPack.name) return -1;
        if (b.name === cPack.name) return 1;
        return b.rules.size - a.rules.size;
      });

      for (const cand of eligibleParentPacks) {
        const hits = [...cand.rules].filter((r) => uncoveredInherited.has(r));
        if (hits.length > 0 || (cand.name === cPack.name && uncoveredInherited.size > 0)) {
          addedParentExtends.push(`${pName}:${cand.name}`);
          for (const h of hits) uncoveredInherited.delete(h);
        }
        if (uncoveredInherited.size === 0) break;
      }
    }

    // Any inherited rule still not covered by any parent pack is retained locally so the pack never loses a rule
    for (const leftover of uncoveredInherited) {
      retainedIdenticalRules.add(leftover);
    }

    const nextExtends = [...new Set([...cPack.extends, ...addedParentExtends])];
    const nextRules = cPack.rules.filter((r) => !identicalCandidates.has(r) || retainedIdenticalRules.has(r));
    packUpdates.set(cPack.name, { extends: nextExtends, rules: nextRules });
  }

  // Never delete a rule from childHub/rules/ if it was orphaned (in no pack) unless parent has it in defaultPacks
  const allChildPackRules = new Set([...childPacksMap.values()].flatMap((p) => p.rules));
  for (const rel of identicalCandidates) {
    if (!allChildPackRules.has(rel)) {
      retainedIdenticalRules.add(rel);
    }
  }

  const rulesToDelete = [...identicalCandidates].filter((r) => !retainedIdenticalRules.has(r)).sort();
  const effectiveRemote =
    parentRemote ||
    tryGit(absParent, ['remote', 'get-url', 'origin'], env) ||
    loadGlobalConfig(env).config.hubs?.[pName]?.remote ||
    null;

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      childHub: childManifest.name,
      parentHub: pName,
      parentRemote: effectiveRemote,
      wouldRemoveIdenticalRules: rulesToDelete,
      wouldStampOverrides: overrideTargets.map((r) => r.relPath),
      packUpdates: Object.fromEntries(packUpdates),
    };
  }

  const touched = [HUB_MANIFEST_FILE, 'README.md'];

  // 1. Delete covered byte-identical duplicate rules from child hub
  const childRulesRoot = path.join(absChild, 'rules');
  for (const rel of rulesToDelete) {
    const absFile = path.join(childRulesRoot, rel);
    if (fs.existsSync(absFile)) {
      fs.unlinkSync(absFile);
      removeEmptyParentDirs(path.dirname(absFile), [absChild, childRulesRoot]);
      touched.push(`rules/${rel}`);
    }
  }

  // 2. Stamp `overrides: "<parentHub>/<relPath>"` onto refined child rules
  const stampedOverrides = [];
  for (const cRule of overrideTargets) {
    const expectedOverride = `${pName}/${cRule.relPath}`;
    if (cRule.frontmatter.overrides === expectedOverride) continue;
    const nextFm = {
      ...cRule.frontmatter,
      overrides: expectedOverride,
    };
    const fmStr = serializeFrontmatter(nextFm, {
      keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
      alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
    });
    fs.writeFileSync(cRule.absPath, `${fmStr}\n${cRule.body.trim()}\n`, 'utf8');
    touched.push(`rules/${cRule.relPath}`);
    stampedOverrides.push(cRule.relPath);
  }

  // 3. Write updated child packs
  for (const [packName, nextPack] of packUpdates.entries()) {
    const rawPack = childPacksMap.get(packName);
    const packAbs = path.join(absChild, rawPack.file);
    const doc = {
      name: rawPack.name,
      description: rawPack.description,
      extends: nextPack.extends,
      rules: nextPack.rules,
    };
    fs.writeFileSync(packAbs, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    touched.push(rawPack.file);
  }

  // 4. Update child rulebook-hub.json (v2) extends + refresh README.md
  const nextManifestExtends = [...(childManifest.extends || [])];
  const extEntry = normalizeHubExtendEntry({
    name: pName,
    ...(effectiveRemote ? { remote: effectiveRemote } : {}),
    packs: [],
  });
  const extIdx = nextManifestExtends.findIndex((e) => e.name === pName);
  if (extIdx >= 0) nextManifestExtends[extIdx] = extEntry;
  else nextManifestExtends.push(extEntry);

  const savedManifest = writeHubManifest(absChild, {
    ...childManifest,
    extends: nextManifestExtends,
  });

  const refreshedRules = loadCanonicalRulesFromDir(childRulesRoot, 'rules');
  const refreshedPacks = loadRawPacks(absChild);
  fs.writeFileSync(path.join(absChild, 'README.md'), renderHubReadme(savedManifest, refreshedPacks, refreshedRules), 'utf8');

  // Upgrade legacy v1 `scripts/validate-hub.mjs` if present so hub CI validates v2 manifests & cross-hub `<parent>:<pack>` extends
  const validateScript = path.join(absChild, 'scripts', 'validate-hub.mjs');
  if (fs.existsSync(validateScript)) {
    const rawVal = fs.readFileSync(validateScript, 'utf8');
    if (rawVal.includes('manifest.version !== 1') || !rawVal.includes("includes(':')")) {
      const upgradedValidator = [
        '#!/usr/bin/env node',
        '// Validates rulebook-hub.json (v1/v2), pack inheritance (including cross-hub <parent>:<pack>), rule existence, and frontmatter.',
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        '',
        "const ROOT = path.resolve(import.meta.dirname, '..');",
        "const VALID_MODES = new Set(['always', 'glob', 'on-demand', 'manual']);",
        'const errors = [];',
        '',
        "const manifestPath = path.join(ROOT, 'rulebook-hub.json');",
        'if (!fs.existsSync(manifestPath)) {',
        "  console.error('Missing rulebook-hub.json');",
        '  process.exit(1);',
        '}',
        "const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));",
        'if (!manifest.name || ![1, 2].includes(manifest.version)) {',
        "  errors.push('rulebook-hub.json must specify version: 1 or 2 and a non-empty name');",
        '}',
        'const declaredParents = new Set(',
        '  (manifest.extends ?? []).map((e) => (typeof e === "string" ? e.split(":")[0] : e?.name)).filter(Boolean),',
        ');',
        '',
        "function walkRules(dir, prefix = '') {",
        '  const out = [];',
        '  if (!fs.existsSync(dir)) return out;',
        '  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {',
        '    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;',
        '    const abs = path.join(dir, ent.name);',
        '    if (ent.isDirectory()) out.push(...walkRules(abs, rel));',
        "    else if (ent.isFile() && ent.name.endsWith('.md')) out.push({ rel, abs });",
        '  }',
        '  return out;',
        '}',
        '',
        "const ruleFiles = walkRules(path.join(ROOT, 'rules'));",
        'const ruleSet = new Set(ruleFiles.map((r) => r.rel));',
        '',
        'for (const r of ruleFiles) {',
        "  const raw = fs.readFileSync(r.abs, 'utf8');",
        '  const m = raw.match(/^---\\n([\\s\\S]*?)\\n---/);',
        '  if (!m) {',
        '    errors.push(`rules/${r.rel}: missing YAML frontmatter`);',
        '    continue;',
        '  }',
        '  const fm = m[1];',
        '  const modeMatch = fm.match(/^mode:\\s*([^\\s#]+)/m);',
        '  const descMatch = fm.match(/^description:\\s*(.+)/m);',
        "  if (!modeMatch || !VALID_MODES.has(modeMatch[1].replace(/^['\"]|['\"]$/g, ''))) {",
        '    errors.push(`rules/${r.rel}: missing or invalid mode`);',
        '  }',
        '  if (!descMatch) {',
        '    errors.push(`rules/${r.rel}: missing description`);',
        '  }',
        "  if (modeMatch?.[1] === 'glob' && !/^paths:/m.test(fm)) {",
        '    errors.push(`rules/${r.rel}: mode=glob requires paths`);',
        '  }',
        '}',
        '',
        'const packs = new Map();',
        "for (const f of fs.readdirSync(path.join(ROOT, 'packs')).filter((n) => n.endsWith('.json')).sort()) {",
        "  const obj = JSON.parse(fs.readFileSync(path.join(ROOT, 'packs', f), 'utf8'));",
        "  const name = obj.name || f.replace(/\\.json$/, '');",
        '  packs.set(name, obj);',
        '  for (const rel of obj.rules ?? []) {',
        '    if (!ruleSet.has(rel)) errors.push(`packs/${f}: referenced rule "rules/${rel}" does not exist`);',
        '  }',
        '}',
        '',
        'function resolvePack(name, stack = []) {',
        '  if (stack.includes(name)) {',
        "    errors.push(`Circular pack extends: ${[...stack, name].join(' -> ')}`);",
        '    return [];',
        '  }',
        '  const p = packs.get(name);',
        '  if (!p) {',
        '    errors.push(`Unknown parent pack "${name}" referenced from ${stack.at(-1)}`);',
        '    return [];',
        '  }',
        '  const out = new Set();',
        '  for (const parent of p.extends ?? []) {',
        "    if (parent.includes(':')) {",
        "      const parentHub = parent.split(':')[0];",
        '      if (!declaredParents.has(parentHub)) {',
        '        errors.push(`Cross-hub pack "${parent}" references undeclared parent hub "${parentHub}"`);',
        '      }',
        '      continue;',
        '    }',
        '    for (const r of resolvePack(parent, [...stack, name])) out.add(r);',
        '  }',
        '  for (const r of p.rules ?? []) out.add(r);',
        '  return [...out];',
        '}',
        '',
        'for (const name of packs.keys()) resolvePack(name);',
        '',
        'if (errors.length > 0) {',
        "  console.error('Hub validation failed:\\n' + errors.map((e) => `  - ${e}`).join('\\n'));",
        '  process.exit(1);',
        '}',
        'console.log(`Hub "${manifest.name}" (v${manifest.version}) valid: ${ruleFiles.length} local rules across ${packs.size} packs (extends: ${[...declaredParents].join(", ") || "none"}).`);',
        '',
      ].join('\n');
      fs.writeFileSync(validateScript, upgradedValidator, { encoding: 'utf8', mode: 0o755 });
      touched.push('scripts/validate-hub.mjs');
    }
  }

  const commitResult = commit
    ? gitAutoCommit(
        absChild,
        [...new Set(touched)],
        commitMessage || `feat(hub): inherit shared rules from ${pName} and deduplicate packs`,
        env,
      )
    : { committed: false, reason: 'commit disabled' };

  recordHub({ name: savedManifest.name, hubDir: absChild, env });

  return {
    ok: true,
    dryRun: false,
    childHub: savedManifest.name,
    parentHub: pName,
    parentRemote: effectiveRemote,
    removedIdenticalRules: rulesToDelete,
    stampedOverrides,
    remainingChildRuleCount: refreshedRules.length,
    commit: commitResult,
  };
}

export function registerHub({
  name,
  hubPath,
  remote,
  transport = null,
  defaultBranch = 'main',
  setDefault = false,
  env = process.env,
}) {
  if (!hubPath && !remote) {
    throw new Error('registerHub requires at least one of "hubPath" or "remote"');
  }
  const absPath = hubPath && !isStreamableRemote(hubPath, { transportHint: transport, env }) ? path.resolve(hubPath) : undefined;
  const effectiveRemote = remote || (!absPath && hubPath ? hubPath : undefined);
  const manifest = absPath ? loadHubManifest(absPath) : null;
  const locatorHint = effectiveRemote ? parseHubLocator(String(effectiveRemote), { transportHint: transport, env }) : null;
  const hubName = sanitizeHubName(
    name || manifest?.name || (absPath ? path.basename(absPath) : locatorHint?.hubNameHint || 'hub'),
  );

  const loaded = loadGlobalConfig(env);
  const cfg = loaded.config;
  const now = new Date().toISOString();

  cfg.version = CONFIG_VERSION;
  cfg.initialized = true;
  cfg.initializedAt = cfg.initializedAt || now;
  cfg.pluginVersion = PLUGIN_VERSION;
  cfg.hubs[hubName] = {
    ...(cfg.hubs[hubName] || {}),
    ...(absPath ? { path: absPath } : {}),
    ...(effectiveRemote ? { remote: String(effectiveRemote) } : {}),
    ...(transport ? { transport: String(transport) } : {}),
    defaultBranch: String(defaultBranch || 'main'),
    registeredAt: cfg.hubs[hubName]?.registeredAt || now,
  };
  if (setDefault || !cfg.defaultHub) {
    cfg.defaultHub = hubName;
  }

  const savedPath = saveGlobalConfig(cfg, env);
  recordHub({ name: hubName, hubDir: absPath || null, remote: effectiveRemote || null, env });
  return {
    ok: true,
    name: hubName,
    entry: cfg.hubs[hubName],
    defaultHub: cfg.defaultHub,
    configPath: savedPath,
  };
}

export function unregisterHub(name, { env = process.env } = {}) {
  const hubName = sanitizeHubName(name);
  const loaded = loadGlobalConfig(env);
  const cfg = loaded.config;
  if (!cfg.hubs[hubName]) {
    return { ok: false, error: `Hub "${hubName}" is not registered` };
  }
  delete cfg.hubs[hubName];
  if (cfg.defaultHub === hubName) {
    cfg.defaultHub = Object.keys(cfg.hubs).sort()[0] ?? null;
  }
  saveGlobalConfig(cfg, env);
  const reg = loadMachineRegistry(env, { pruneMissing: true });
  if (reg.hubs[hubName]) {
    delete reg.hubs[hubName];
    saveMachineRegistry(reg, env);
  }
  return { ok: true, removed: hubName, defaultHub: cfg.defaultHub };
}

export function listHubs(env = process.env) {
  const loaded = loadGlobalConfig(env);
  const hubs = Object.entries(loaded.config.hubs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, info]) => {
      const existsLocally = Boolean(info.path && fs.existsSync(info.path));
      const manifest = existsLocally ? loadHubManifest(info.path) : null;
      const inferredTransport = info.transport
        || (info.remote ? parseHubLocator(info.remote, { env })?.transport || 'git' : 'local');
      return {
        name,
        isDefault: loaded.config.defaultHub === name,
        path: info.path ?? null,
        remote: info.remote ?? null,
        transport: inferredTransport,
        streamable: Boolean(info.remote && isStreamableRemote(info.remote, { transportHint: info.transport, env })),
        defaultBranch: info.defaultBranch ?? 'main',
        existsLocally,
        initialized: Boolean(manifest?.initialized),
        extends: manifest?.extends?.map((e) => e.name) ?? [],
        requiredPacks: manifest?.requiredPacks ?? [],
        commit: existsLocally ? tryGit(info.path, ['rev-parse', '--short', 'HEAD'], env) : null,
      };
    });
  return {
    ok: true,
    configPath: globalConfigPath(env),
    defaultHub: loaded.config.defaultHub,
    hubs,
    supportedTransports: listSupportedTransports(),
  };
}

function ensureRemoteHubCache(hubName, remote, ref, { fetch = false, env = process.env } = {}) {
  const cacheDir = resolveInside(globalCacheDir(env), sanitizeHubName(hubName));
  fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
  if (!fs.existsSync(path.join(cacheDir, '.git'))) {
    const cloneArgs = ['clone', '--depth', '1'];
    if (ref) cloneArgs.push('--branch', ref);
    cloneArgs.push(remote, cacheDir);
    try {
      execFileSync('git', cloneArgs, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      // Fallback when ref is a commit SHA rather than a branch/tag
      execFileSync('git', ['clone', remote, cacheDir], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (ref) git(cacheDir, ['checkout', ref], env);
    }
  } else if (fetch || ref) {
    if (fetch) {
      git(cacheDir, ['fetch', '--all', '--tags', '--prune'], env);
    }
    if (ref) {
      const target = tryGit(cacheDir, ['rev-parse', '--verify', `origin/${ref}`], env)
        ? `origin/${ref}`
        : tryGit(cacheDir, ['rev-parse', '--verify', ref], env)
          ? ref
          : null;
      if (target) {
        git(cacheDir, ['checkout', '--detach', target], env);
      } else {
        git(cacheDir, ['fetch', '--all', '--tags', '--prune'], env);
        const retryTarget = tryGit(cacheDir, ['rev-parse', '--verify', `origin/${ref}`], env) ? `origin/${ref}` : ref;
        git(cacheDir, ['checkout', '--detach', retryTarget], env);
      }
    } else if (fetch) {
      tryGit(cacheDir, ['pull', '--ff-only'], env);
    }
  }
  return cacheDir;
}

// Resolve one hub. Streaming is the only enabled source: a `stream://` URI or a streamable remote.
// The older sources (explicit local path, .rules/local.json binding, registry path, relative path,
// git clone cache) stay in the code and run only when RULEBOOK_HUB_SOURCES=all.
export function resolveHub({
  repoRoot = null,
  relativeBaseDir = null,
  hubName = null,
  hubPath = null,
  hubRemote = null,
  transport = null,
  preferStream = false,
  ref = null,
  fetch = false,
  env: callerEnv = process.env,
} = {}) {
  const streamOnly = resolveHubSourcePolicy(callerEnv).streamOnly;
  const env = streamingEnv(callerEnv);
  /** @type {import('./hub-source-policy.mjs').IgnoredHubSource[]} */
  const ignoredLocalSources = [];
  const globalCfg = loadGlobalConfig(env).config;
  const projectCfg = repoRoot ? loadConfig(repoRoot).config : null;
  const projectLocal = repoRoot ? loadProjectLocalConfig(repoRoot).data : { hubLocalPaths: {} };

  const projectSub = hubName
    ? (projectCfg?.hubs || []).find((h) => h.name === hubName)
    : (projectCfg?.hubs || []).find((h) => h.enabled !== false) || null;

  const chosenName = hubName || projectSub?.name || globalCfg.defaultHub || null;
  const registryEntry = chosenName ? globalCfg.hubs[chosenName] : null;
  const effectiveRef = ref || projectSub?.ref || registryEntry?.defaultBranch || null;
  const effectiveTransport = streamOnly
    ? streamingTransportHint(transport || projectSub?.transport || registryEntry?.transport || null, env)
    : transport || projectSub?.transport || registryEntry?.transport || null;
  const forceRemoteStream =
    streamOnly ||
    preferStream ||
    (effectiveTransport && !['local', 'git', 'auto'].includes(effectiveTransport)) ||
    effectiveTransport === 'stream' ||
    Boolean(hubRemote && !hubName && !hubPath);

  // 1. Explicit path (or stream:// URI / streamable remote locator passed as hubPath)
  if (hubPath) {
    if (typeof hubPath === 'string' && hubPath.startsWith('stream://')) {
      const cached = getSnapshotByVirtualUri(hubPath);
      if (!cached) return { ok: false, error: `Streamed hub snapshot "${hubPath}" not found` };
      return {
        ok: true,
        name: chosenName || cached.snapshot.hubName,
        dir: cached.snapshot.virtualUri,
        virtualUri: cached.snapshot.virtualUri,
        sourceType: 'stream',
        transport: cached.snapshot.transport,
        remote: cached.snapshot.remote,
        commit: cached.snapshot.revision,
        manifest: cached.snapshot.manifest,
        snapshot: cached.snapshot,
      };
    }
    if (isStreamableRemote(hubPath, { transportHint: effectiveTransport, env })) {
      try {
        const snap = streamHubSnapshotSync(hubPath, {
          ref: effectiveRef,
          transportHint: effectiveTransport,
          fetch,
          hubNameOverride: chosenName,
          env,
        });
        return {
          ok: true,
          name: chosenName || snap.hubName,
          dir: snap.virtualUri,
          virtualUri: snap.virtualUri,
          sourceType: 'stream',
          transport: snap.transport,
          remote: hubPath,
          commit: snap.revision,
          manifest: snap.manifest,
          snapshot: snap,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    const baseForRel =
      relativeBaseDir && !String(relativeBaseDir).startsWith('stream://')
        ? relativeBaseDir
        : repoRoot || process.cwd();
    const abs = isAbsoluteOrHomePath(hubPath)
      ? path.resolve(hubPath)
      : path.resolve(baseForRel, hubPath);
    if (streamOnly) return disabledHubSourceError('explicit-path', abs);
    if (!fs.existsSync(abs)) return { ok: false, error: `Hub directory "${abs}" does not exist` };
    const manifest = loadHubManifest(abs);
    const name = chosenName || manifest?.name || sanitizeHubName(path.basename(abs));
    return {
      ok: true,
      name,
      dir: abs,
      sourceType: 'local',
      transport: 'local',
      remote: tryGit(abs, ['remote', 'get-url', 'origin'], env) || registryEntry?.remote || null,
      commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
      manifest,
      snapshot: null,
    };
  }

  if (streamOnly) {
    // Name every local source this hub has configured, so callers can report what was skipped.
    const boundPath = chosenName ? projectLocal.hubLocalPaths?.[chosenName] : null;
    if (boundPath) {
      ignoredLocalSources.push({ kind: 'local-binding', location: String(boundPath), declaredIn: '.rules/local.json' });
    }
    if (registryEntry?.path) {
      ignoredLocalSources.push({ kind: 'registry-path', location: String(registryEntry.path), declaredIn: 'machine hub registry' });
    }
    if (projectSub?.path) {
      ignoredLocalSources.push({ kind: 'relative-path', location: String(projectSub.path), declaredIn: '.rules/config.json' });
    }
  }

  if (!forceRemoteStream) {
    // 2. Machine-local project override (.rules/local.json hubLocalPaths[chosenName])
    const localOverridePath = chosenName ? projectLocal.hubLocalPaths?.[chosenName] : null;
    if (localOverridePath && fs.existsSync(localOverridePath)) {
      const abs = path.resolve(localOverridePath);
      const manifest = loadHubManifest(abs);
      return {
        ok: true,
        name: chosenName || manifest?.name || sanitizeHubName(path.basename(abs)),
        dir: abs,
        sourceType: 'local',
        transport: 'local',
        remote: projectSub?.remote || registryEntry?.remote || null,
        commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
        manifest,
        snapshot: null,
      };
    }

    // 3. Global hub registry local path
    if (registryEntry?.path && fs.existsSync(registryEntry.path)) {
      const abs = path.resolve(registryEntry.path);
      const manifest = loadHubManifest(abs);
      return {
        ok: true,
        name: chosenName,
        dir: abs,
        sourceType: 'local',
        transport: 'local',
        remote: registryEntry.remote || tryGit(abs, ['remote', 'get-url', 'origin'], env) || null,
        commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
        manifest,
        snapshot: null,
      };
    }

    // 4. Relative path inside project .rules/config.json subscription
    if (repoRoot && projectSub?.path && !isAbsoluteOrHomePath(projectSub.path)) {
      const abs = path.resolve(repoRoot, projectSub.path);
      if (fs.existsSync(abs)) {
        const manifest = loadHubManifest(abs);
        return {
          ok: true,
          name: chosenName || manifest?.name || sanitizeHubName(path.basename(abs)),
          dir: abs,
          sourceType: 'local',
          transport: 'local',
          remote: projectSub.remote || tryGit(abs, ['remote', 'get-url', 'origin'], env) || null,
          commit: tryGit(abs, ['rev-parse', 'HEAD'], env),
          manifest,
          snapshot: null,
        };
      }
    }
  }

  // 5. Cloneless remote stream (GitHub, Gist, GitLab, SSH, Google Drive, S3/R2, HTTPS) OR git clone fallback
  const effectiveRemote = hubRemote || projectSub?.remote || registryEntry?.remote || null;
  if (effectiveRemote) {
    const hint = effectiveTransport === 'stream' ? null : effectiveTransport;
    if (isStreamableRemote(effectiveRemote, { transportHint: hint, env })) {
      try {
        const snap = streamHubSnapshotSync(effectiveRemote, {
          ref: effectiveRef,
          transportHint: hint,
          fetch,
          hubNameOverride: chosenName,
          env,
        });
        return {
          ok: true,
          name: chosenName || snap.hubName,
          dir: snap.virtualUri,
          virtualUri: snap.virtualUri,
          sourceType: 'stream',
          transport: snap.transport,
          remote: effectiveRemote,
          commit: snap.revision,
          manifest: snap.manifest,
          snapshot: snap,
          ...(ignoredLocalSources.length > 0 ? { ignoredLocalSources } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (streamOnly) return disabledHubSourceError('git-clone', effectiveRemote);

    const name = chosenName || sanitizeHubName(path.basename(effectiveRemote, '.git'));
    const cacheDir = ensureRemoteHubCache(name, effectiveRemote, effectiveRef, { fetch, env });
    const manifest = loadHubManifest(cacheDir);
    return {
      ok: true,
      name,
      dir: cacheDir,
      sourceType: 'cache',
      transport: 'git',
      remote: effectiveRemote,
      commit: tryGit(cacheDir, ['rev-parse', 'HEAD'], env),
      manifest,
      snapshot: null,
    };
  }

  if (streamOnly && ignoredLocalSources.length > 0) {
    const first = ignoredLocalSources[0];
    return {
      ...disabledHubSourceError(first.kind, first.location),
      error:
        `Hub "${chosenName}" has no remote, only the local checkout "${first.location}" from ${first.declaredIn}. ` +
        'Rulebook reads hubs by streaming only. Add the hub\'s remote, for example "rulebook hub register --name ' +
        `${chosenName} --remote github:owner/repo".`,
    };
  }

  return {
    ok: false,
    error: chosenName
      ? `Hub "${chosenName}" could not be resolved (not registered locally and no remote URL configured). Register it via hub_register or declare its remote URL.`
      : 'No centralized rulebook hub configured or registered. Run hub_init or hub_register first.',
  };
}

// Resolve a full ordered list of subscriptions plus all transitive `rulebook-hub.json` `extends` hubs.
// Performs cycle detection, diamond deduplication, ref-conflict checks, cross-hub pack expansion,
// `requiredPacks` inclusion, and strict `locked: true` exclusion guards.
export function resolveHubGraph({
  subscriptions = [],
  repoRoot = null,
  allowGlobalLockedExcludes = false,
  fetch = false,
  env = process.env,
} = {}) {
  const enabledSubs = (subscriptions || []).filter((s) => s && s.enabled !== false);
  const globalLockedHashes = allowGlobalLockedExcludes ? collectGlobalLockedBodyHashes(env) : new Set();
  const nodes = new Map(); // hubName -> node metadata
  const errors = [];
  const warnings = [];

  // Record explicit direct refs so a consumer's direct subscription can pin a transitive diamond ref
  const directPins = new Map();
  for (const sub of enabledSubs) {
    if (sub.name && sub.ref) {
      directPins.set(sanitizeHubName(sub.name), String(sub.ref));
    }
  }

  // Edge requests accumulated during traversal so diamond dependencies union packs/includes cleanly
  // Each request: { hubName, viaHub, packs, include, exclude, isDirect }
  const edgeRequests = [];
  const postOrder = [];
  const finished = new Set();

  function visit(spec, stack = [], viaHub = null, relativeBaseDir = repoRoot) {
    const rawName = spec.name ? sanitizeHubName(spec.name) : null;
    const pinnedRef = rawName && directPins.has(rawName) ? directPins.get(rawName) : spec.ref || null;

    // Under the stream-only policy a subscription's local path is skipped, not followed.
    const declaredPath = spec._absPath || (spec.path && !isAbsoluteOrHomePath(spec.path) ? spec.path : null);
    const pathIsStream =
      typeof declaredPath === 'string' &&
      (declaredPath.startsWith('stream://') || isStreamableRemote(declaredPath, { env: streamingEnv(env) }));
    const skipDeclaredPath = Boolean(declaredPath) && !pathIsStream && resolveHubSourcePolicy(env).streamOnly;

    const resolved = resolveHub({
      repoRoot,
      relativeBaseDir,
      hubName: rawName,
      hubPath: skipDeclaredPath ? null : declaredPath,
      hubRemote: spec.remote || null,
      transport: spec.transport || null,
      ref: pinnedRef,
      fetch,
      env,
    });
    if (!resolved.ok) {
      errors.push(viaHub ? `Parent hub "${rawName || spec.remote}" extended by "${viaHub}": ${resolved.error}` : resolved.error);
      return null;
    }

    const name = resolved.name;
    if (stack.includes(name)) {
      errors.push(`Circular hub inheritance detected: ${[...stack, name].join(' -> ')}`);
      return null;
    }

    const skippedSources = [
      ...(resolved.ignoredLocalSources || []),
      ...(skipDeclaredPath && !(resolved.ignoredLocalSources || []).some((item) => item.location === String(declaredPath))
        ? [{ kind: 'relative-path', location: String(declaredPath), declaredIn: viaHub ? `hub "${viaHub}" extends` : '.rules/config.json' }]
        : []),
    ];
    for (const warning of describeIgnoredHubSources(name, skippedSources)) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }

    if (!resolved.manifest) {
      errors.push(`Hub "${name}" at "${resolved.dir}" is not initialized (${HUB_MANIFEST_FILE} missing)`);
      return null;
    }

    // Diamond ref-conflict check (when no direct pin overrides)
    if (nodes.has(name)) {
      const existing = nodes.get(name);
      if (viaHub) existing.via.add(viaHub);
      if (!viaHub) existing.direct = true;

      if (!directPins.has(name) && spec.ref && existing.requestedRef && spec.ref !== existing.requestedRef) {
        errors.push(
          `Hub "${name}" has conflicting transitive ref pins: "${existing.requestedRef}" (via ${existing.requestedRefBy}) vs "${spec.ref}" (via ${viaHub || 'direct subscription'}). Pin "${name}" explicitly with a ref in config.json "hubs[]".`,
        );
      } else if (spec.ref && !existing.requestedRef) {
        existing.requestedRef = spec.ref;
        existing.requestedRefBy = viaHub || 'direct subscription';
      }
    } else {
      const allRules = resolved.snapshot
        ? resolved.snapshot.rules
        : loadCanonicalRulesFromDir(path.join(resolved.dir, 'rules'), 'rules');
      const rulesByRel = resolved.snapshot
        ? resolved.snapshot.rulesByRel
        : new Map(allRules.map((r) => [r.relPath, r]));
      const allPolicies = resolved.snapshot
        ? resolved.snapshot.policies
        : loadHubPoliciesFromDir(resolved.dir);
      const policiesByRel = resolved.snapshot
        ? resolved.snapshot.policiesByRel
        : new Map(allPolicies.map((p) => [p.relPath, p]));
      const packsMap = resolved.snapshot
        ? resolved.snapshot.packsMap
        : loadRawPacks(resolved.dir);

      nodes.set(name, {
        name,
        dir: resolved.dir,
        remote: resolved.remote || spec.remote || null,
        ref: pinnedRef,
        requestedRef: spec.ref || null,
        requestedRefBy: viaHub || 'direct subscription',
        commit: resolved.commit ?? null,
        sourceType: resolved.sourceType,
        transport: resolved.transport || (resolved.sourceType === 'local' ? 'local' : 'git'),
        manifest: resolved.manifest,
        direct: !viaHub,
        via: new Set(viaHub ? [viaHub] : []),
        parents: resolved.manifest.extends.map((e) => e.name),
        packsMap,
        rulesByRel,
        policiesByRel,
        requestedPacks: new Set(),
        requiredPacks: new Set(resolved.manifest.requiredPacks || []),
        requestedInclude: new Set(),
        requestedExclude: new Set(),
      });
    }

    const node = nodes.get(name);

    // Traverse parent hubs FIRST so post-order always puts parents strictly before children
    if (!finished.has(name)) {
      const nextStack = [...stack, name];
      const nextBaseDir = node.sourceType === 'stream' ? repoRoot : node.dir;
      for (const ext of node.manifest.extends) {
        visit(ext, nextStack, name, nextBaseDir);
      }
      if (!finished.has(name)) {
        finished.add(name);
        postOrder.push(name);
      }
    }

    // Determine effective packs for this edge
    const hasExplicitSelection = spec.hasExplicitSelection !== undefined
      ? spec.hasExplicitSelection
      : (Array.isArray(spec.packs) && spec.packs.length > 0) || (Array.isArray(spec.include) && spec.include.length > 0);
    const edgePacks = hasExplicitSelection
      ? [...(spec.packs || [])]
      : [...(node.manifest.defaultPacks || ['base'])];

    for (const p of edgePacks) node.requestedPacks.add(p);
    for (const inc of spec.include || []) node.requestedInclude.add(toPosix(inc).replace(/^rules\//, ''));
    for (const exc of spec.exclude || []) node.requestedExclude.add(toPosix(exc).replace(/^rules\//, ''));

    edgeRequests.push({
      hubName: name,
      viaHub,
      isDirect: !viaHub,
      packs: edgePacks,
      include: (spec.include || []).map((p) => toPosix(p).replace(/^rules\//, '')),
      exclude: (spec.exclude || []).map((p) => toPosix(p).replace(/^rules\//, '')),
    });

    return name;
  }

  const directOrder = [];
  for (const sub of enabledSubs) {
    const resolvedName = visit(
      {
        ...sub,
        hasExplicitSelection: sub.hasExplicitSelection !== undefined
          ? sub.hasExplicitSelection
          : (sub.packs?.length > 0) || (sub.include?.length > 0),
      },
      [],
      null,
      repoRoot,
    );
    if (resolvedName) directOrder.push(resolvedName);
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, resolvedOrder: postOrder, nodes, desiredFiles: new Map() };
  }

  // Warn if direct subscription order had a child listed before its parent (topological order took precedence)
  const postIdx = new Map(postOrder.map((n, i) => [n, i]));
  for (let i = 0; i < directOrder.length; i += 1) {
    for (let j = i + 1; j < directOrder.length; j += 1) {
      if (postIdx.get(directOrder[i]) > postIdx.get(directOrder[j])) {
        warnings.push(
          `Subscription order adjusted so parent hub "${directOrder[j]}" precedes child hub "${directOrder[i]}"`,
        );
      }
    }
  }

  // Collect desired rules per originating hub across all edges + each hub's `requiredPacks`
  // Map: materialized relPath ("hub/<originHub>/<relPath>") -> { originHub, hubRel, content, sha, locked, viaHubs: Set() }
  const desiredFiles = new Map();
  const addRuleToDesired = (originHub, hubRel, viaHub) => {
    const originNode = nodes.get(originHub);
    if (!originNode) {
      errors.push(`Origin hub "${originHub}" could not be resolved for rule "${hubRel}"`);
      return;
    }
    const ruleObj = originNode.rulesByRel.get(hubRel);
    if (!ruleObj) {
      errors.push(`Subscribed hub rule "rules/${hubRel}" does not exist in hub "${originHub}"`);
      return;
    }
    const content = ruleObj.raw.replace(/\r\n/g, '\n');
    const matRel = `${HUB_SUBDIR_NAME}/${originHub}/${hubRel}`;
    if (!desiredFiles.has(matRel)) {
      desiredFiles.set(matRel, {
        kind: 'rule',
        originHub,
        hubRel,
        content,
        sha: sha256(content),
        locked: ruleObj.locked === true,
        viaHubs: new Set(viaHub ? [viaHub] : []),
      });
    } else if (viaHub) {
      desiredFiles.get(matRel).viaHubs.add(viaHub);
    }
  };

  const addPolicyToDesired = (originHub, polRelRaw, viaHub) => {
    const originNode = nodes.get(originHub);
    const polRel = toPosix(polRelRaw).replace(/^policies\//, '');
    const normRel = polRel.endsWith('.json') ? polRel : `${polRel}.json`;
    if (!originNode) {
      errors.push(`Origin hub "${originHub}" could not be resolved for policy "${normRel}"`);
      return;
    }
    const polObj = originNode.policiesByRel.get(normRel);
    if (!polObj) {
      errors.push(`Subscribed hub policy "policies/${normRel}" does not exist in hub "${originHub}"`);
      return;
    }
    if (!polObj.valid) {
      for (const e of polObj.errors || []) errors.push(`Hub "${originHub}" ${e}`);
      return;
    }
    const content = polObj.raw.replace(/\r\n/g, '\n');
    const matRel = `${HUB_SUBDIR_NAME}/${originHub}/policies/${normRel}`;
    if (!desiredFiles.has(matRel)) {
      desiredFiles.set(matRel, {
        kind: 'policy',
        originHub,
        hubRel: normRel,
        content,
        sha: sha256(content),
        locked: polObj.locked === true,
        viaHubs: new Set(viaHub ? [viaHub] : []),
      });
    } else if (viaHub) {
      desiredFiles.get(matRel).viaHubs.add(viaHub);
    }
  };

  // First: every hub in the resolved graph ALWAYS contributes its own `requiredPacks` (rules + policies)
  for (const hubName of postOrder) {
    const node = nodes.get(hubName);
    for (const reqPack of node.requiredPacks) {
      try {
        for (const item of resolvePackRulesAcrossGraph(nodes, hubName, reqPack)) {
          addRuleToDesired(item.hubName, item.relPath, item.hubName === hubName ? null : hubName);
        }
        for (const item of resolvePackPoliciesAcrossGraph(nodes, hubName, reqPack)) {
          addPolicyToDesired(item.hubName, item.relPath, item.hubName === hubName ? null : hubName);
        }
      } catch (err) {
        errors.push(err.message);
      }
    }
  }

  // Second: expand each edge's packs & includes, honoring edge-level excludes while blocking locked-rule excludes
  // (unless a direct project subscription excludes a rule whose exact normalized body is already locked & active globally).
  const isLockedRuleSatisfiedGlobally = (ruleObj, req) => {
    if (!allowGlobalLockedExcludes || !req.isDirect || req.viaHub || !ruleObj?.body) return false;
    return globalLockedHashes.has(sha256(normalizeBodyForComparison(ruleObj.body)));
  };

  const edgeMatchesExclude = (edgeExcludeSet, reqHubName, itemHubName, itemRelPath) => {
    if (edgeExcludeSet.has(itemRelPath) && itemHubName === reqHubName) return true;
    if (edgeExcludeSet.has(`${itemHubName}/${itemRelPath}`)) return true;
    return false;
  };

  const directExcludesByHub = new Map(); // hubName -> Set<relPath>
  const directGlobalExcludes = new Set(); // bare relPath or "<originHub>/<relPath>" from direct subscriptions
  for (const req of edgeRequests) {
    const node = nodes.get(req.hubName);
    if (!node) continue;
    const edgeExcludeSet = new Set(req.exclude);
    if (req.isDirect) {
      if (!directExcludesByHub.has(req.hubName)) directExcludesByHub.set(req.hubName, new Set());
      for (const e of edgeExcludeSet) {
        directExcludesByHub.get(req.hubName).add(e);
        directGlobalExcludes.add(e);
      }
    }

    // Strict locked-rule exclusion guard: no edge (child hub or direct repo) may exclude a `locked: true` rule
    // unless allowGlobalLockedExcludes is true on a direct project subscription and global already locks identical content.
    for (const excRel of edgeExcludeSet) {
      const slash = excRel.indexOf('/');
      const prefixedNode = slash > 0 && nodes.has(excRel.slice(0, slash)) ? nodes.get(excRel.slice(0, slash)) : null;
      const targetNode = prefixedNode || node;
      const lookupRel = prefixedNode ? excRel.slice(slash + 1) : excRel;
      const targetRule = targetNode.rulesByRel.get(lookupRel);
      if (targetRule?.locked && !isLockedRuleSatisfiedGlobally(targetRule, req)) {
        errors.push(
          `locked_rule_excluded: Cannot exclude locked rule "rules/${lookupRel}" from hub "${targetNode.name}" (requested by ${req.viaHub ? `child hub "${req.viaHub}"` : 'repository subscription'})`,
        );
      }
    }

    for (const packName of req.packs) {
      try {
        for (const item of resolvePackRulesAcrossGraph(nodes, req.hubName, packName)) {
          const isExcludedByEdge =
            edgeMatchesExclude(edgeExcludeSet, req.hubName, item.hubName, item.relPath) ||
            (req.isDirect && edgeExcludeSet.has(item.relPath));
          if (isExcludedByEdge) {
            const originRule = nodes.get(item.hubName)?.rulesByRel.get(item.relPath);
            if (originRule?.locked && !isLockedRuleSatisfiedGlobally(originRule, req)) {
              const msg = `locked_rule_excluded: Cannot exclude locked rule "rules/${item.relPath}" from hub "${item.hubName}" (requested by ${req.viaHub ? `child hub "${req.viaHub}"` : 'repository subscription'})`;
              if (!errors.includes(msg)) errors.push(msg);
              continue;
            }
            continue;
          }
          const via = req.viaHub || (item.hubName !== req.hubName ? req.hubName : null);
          addRuleToDesired(item.hubName, item.relPath, via);
        }
        for (const polItem of resolvePackPoliciesAcrossGraph(nodes, req.hubName, packName)) {
          const polKey = `policies/${polItem.relPath}`;
          const isExcludedPol =
            edgeMatchesExclude(edgeExcludeSet, req.hubName, polItem.hubName, polKey) ||
            (req.isDirect && edgeExcludeSet.has(polKey));
          if (isExcludedPol) {
            const originPol = nodes.get(polItem.hubName)?.policiesByRel.get(polItem.relPath);
            if (originPol?.locked) {
              const msg = `locked_rule_excluded: Cannot exclude locked policy "policies/${polItem.relPath}" from hub "${polItem.hubName}"`;
              if (!errors.includes(msg)) errors.push(msg);
            }
            continue;
          }
          const via = req.viaHub || (polItem.hubName !== req.hubName ? req.hubName : null);
          addPolicyToDesired(polItem.hubName, polItem.relPath, via);
        }
      } catch (err) {
        errors.push(err.message);
      }
    }

    for (const incRel of req.include) {
      if (edgeExcludeSet.has(incRel)) continue;
      if (incRel.startsWith('policies/') || incRel.toLowerCase().endsWith('.json')) {
        addPolicyToDesired(req.hubName, incRel, req.viaHub);
      } else {
        addRuleToDesired(req.hubName, incRel, req.viaHub);
      }
    }
  }

  // Direct consumer exclude on an unlocked (or globally-satisfied locked) rule even if another pack brought it in.
  for (const [matRel, existing] of [...desiredFiles.entries()]) {
    const hubRelKey = `${existing.originHub}/${existing.hubRel}`;
    const matchedDirect =
      directExcludesByHub.get(existing.originHub)?.has(existing.hubRel) ||
      directGlobalExcludes.has(hubRelKey) ||
      directGlobalExcludes.has(existing.hubRel);
    if (!matchedDirect) continue;
    const originRule = nodes.get(existing.originHub)?.rulesByRel.get(existing.hubRel);
    if (existing.locked && !isLockedRuleSatisfiedGlobally(originRule, { isDirect: true, viaHub: null })) {
      const msg = `locked_rule_excluded: Cannot exclude locked rule "rules/${existing.hubRel}" from hub "${existing.originHub}"`;
      if (!errors.includes(msg)) errors.push(msg);
    } else {
      desiredFiles.delete(matRel);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings, resolvedOrder: postOrder, nodes, desiredFiles };
  }

  return {
    ok: true,
    errors: [],
    warnings,
    resolvedOrder: postOrder,
    nodes,
    desiredFiles,
  };
}

export function listHubCatalog(hubDir, { includeInherited = true, repoRoot = null, fetch = false, env = process.env } = {}) {
  const opened = openHubTarget(hubDir, { fetch, env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;
  const rules = opened.rules;
  const policies = opened.policies;
  const packsMap = opened.packsMap;
  const packs = [];
  const packErrors = [];

  // Optionally resolve full inheritance graph so cross-hub pack extends and parent hubs are visible
  let graph = null;
  if (includeInherited && manifest.extends.length > 0) {
    const selfSub =
      opened.kind === 'stream'
        ? { enabled: true, name: manifest.name, remote: opened.remote, packs: [], hasExplicitSelection: true }
        : { enabled: true, name: manifest.name, _absPath: opened.hubDir, packs: [], hasExplicitSelection: true };
    graph = resolveHubGraph({
      subscriptions: [selfSub],
      repoRoot: opened.kind === 'stream' ? repoRoot : opened.hubDir,
      fetch,
      env,
    });
  }

  for (const p of packsMap.values()) {
    try {
      let resolvedRules;
      let resolvedPolicies;
      if (graph?.ok) {
        resolvedRules = resolvePackRulesAcrossGraph(graph.nodes, manifest.name, p.name).map((item) =>
          item.hubName === manifest.name ? item.relPath : `${item.hubName}:${item.relPath}`,
        );
        resolvedPolicies = resolvePackPoliciesAcrossGraph(graph.nodes, manifest.name, p.name).map((item) =>
          item.hubName === manifest.name ? item.relPath : `${item.hubName}:${item.relPath}`,
        );
      } else {
        resolvedRules = resolvePackRules(packsMap, p.name);
        resolvedPolicies = resolvePackPolicies(packsMap, p.name);
      }
      packs.push({
        name: p.name,
        description: p.description,
        required: manifest.requiredPacks.includes(p.name),
        extends: p.extends,
        directRules: p.rules,
        resolvedRules,
        directPolicies: p.policies || [],
        resolvedPolicies,
      });
    } catch (err) {
      packErrors.push(err.message);
    }
  }

  return {
    ok: packErrors.length === 0 && (!graph || graph.ok),
    hubDir: opened.hubDir,
    transport: opened.transport,
    sourceType: opened.kind,
    manifest,
    commit: opened.commit,
    extends: manifest.extends.map(serializeExtendEntry),
    requiredPacks: manifest.requiredPacks,
    resolvedOrder: graph?.resolvedOrder ?? [manifest.name],
    inheritanceErrors: graph && !graph.ok ? graph.errors : [],
    packs,
    packErrors,
    policies: policies.map((pol) => ({
      relPath: pol.relPath,
      sourcePath: pol.sourcePath,
      id: pol.id,
      description: pol.description,
      locked: pol.locked,
      ruleCount: pol.rules.length,
      bytes: pol.bytes,
      valid: pol.valid,
    })),
    rules: rules.map((r) => ({
      relPath: r.relPath,
      sourcePath: r.sourcePath,
      slug: r.slug,
      explicitId: r.explicitId,
      mode: r.frontmatter.mode ?? null,
      locked: r.locked,
      overrides: r.frontmatter.overrides ?? null,
      description: r.frontmatter.description ?? '',
      paths: r.frontmatter.paths ?? [],
      priority: r.frontmatter.priority ?? 50,
      bytes: r.bytes,
      lines: r.lines,
    })),
  };
}

export function readHubRule(hubDir, rulePath, { env = process.env } = {}) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const cleaned = toPosix(String(rulePath || '')).replace(/^rules\//, '');
  const relPath = normalizeRuleRelPath(cleaned);
  if (opened.kind === 'stream') {
    const r = opened.snapshot.rulesByRel.get(relPath);
    if (!r) {
      return { ok: false, error: `Hub rule "rules/${relPath}" not found in ${opened.hubDir}` };
    }
    return {
      ok: true,
      relPath,
      sourcePath: `rules/${relPath}`,
      transport: opened.transport,
      frontmatter: r.frontmatter,
      locked: r.locked,
      body: r.body,
      sha256: sha256(r.raw),
      bytes: r.bytes,
    };
  }
  const abs = resolveInside(path.join(opened.hubDir, 'rules'), relPath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: `Hub rule "rules/${relPath}" not found in ${opened.hubDir}` };
  }
  const raw = fs.readFileSync(abs, 'utf8');
  const parsed = parseFrontmatter(raw);
  return {
    ok: true,
    relPath,
    sourcePath: `rules/${relPath}`,
    transport: 'local',
    frontmatter: parsed.data,
    locked: parsed.data.locked === true,
    body: parsed.body.trim(),
    sha256: sha256(raw),
    bytes: Buffer.byteLength(raw, 'utf8'),
  };
}

export function searchHubRules(hubDir, query, { includeInherited = false, env = process.env } = {}) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const catalog = listHubCatalog(hubDir, { includeInherited, env });
  if (!catalog.ok) return catalog;
  const q = String(query ?? '').trim().toLowerCase();
  const terms = [...new Set(q.split(/[^a-z0-9._-]+/).filter((t) => t.length >= 2))];
  const all = opened.rules;

  const matches = [];
  for (const r of all) {
    const hay = `${r.relPath} ${r.slug} ${r.frontmatter.description ?? ''} ${(r.frontmatter.paths ?? []).join(' ')} ${r.body}`.toLowerCase();
    let score = 0;
    if (q && hay.includes(q)) score += 10;
    for (const t of terms) {
      if (r.relPath.toLowerCase().includes(t)) score += 6;
      if (String(r.frontmatter.description ?? '').toLowerCase().includes(t)) score += 5;
      if (hay.includes(t)) score += 2;
    }
    if (score > 0) {
      matches.push({
        relPath: r.relPath,
        sourcePath: r.sourcePath,
        mode: r.frontmatter.mode ?? null,
        locked: r.locked,
        overrides: r.frontmatter.overrides ?? null,
        description: r.frontmatter.description ?? '',
        paths: r.frontmatter.paths ?? [],
        score,
      });
    }
  }

  return {
    ok: true,
    hubDir: catalog.hubDir,
    query,
    results: matches.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath)),
  };
}

// Store a rule directly into a centralized hub (or promote an existing project rule)
// with auto-commit enabled by default (commit: true).
export function storeHubRule(
  hubDir,
  {
    name,
    mode,
    description,
    paths,
    harnesses,
    priority,
    id,
    overrides,
    locked,
    body,
    pack = null,
    packDescription = '',
    packExtends = null,
    fromRepoRoot = null,
    fromRepoRule = null,
    linkLocal = false,
    commit = true,
    commitMessage = null,
    dryRun = false,
    env = process.env,
  } = {},
) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;

  let ruleRel;
  let fmData = {};
  let cleanBody = '';

  if (fromRepoRoot && fromRepoRule) {
    const srcRel = normalizeRuleRelPath(fromRepoRule);
    const srcAbs = resolveInside(rulesDir(fromRepoRoot), srcRel);
    if (!fs.existsSync(srcAbs)) {
      return { ok: false, error: `Source project rule ".rules/${srcRel}" does not exist` };
    }
    const parsed = parseFrontmatter(fs.readFileSync(srcAbs, 'utf8'));
    fmData = { ...parsed.data };
    delete fmData.overrides; // Strip project-specific override metadata unless explicitly provided
    if (mode) fmData.mode = mode;
    if (description !== undefined) fmData.description = description;
    if (paths !== undefined) fmData.paths = paths;
    if (harnesses !== undefined) fmData.harnesses = harnesses;
    if (priority !== undefined) fmData.priority = priority;
    if (id !== undefined) fmData.id = id;
    if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
    if (locked !== undefined) fmData.locked = Boolean(locked);
    cleanBody = body !== undefined ? String(body).replace(/\r\n/g, '\n').trim() : parsed.body.trim();
    ruleRel = normalizeRuleRelPath(toPosix(name || srcRel).replace(/^rules\//, ''));
  } else {
    if (!name || !mode) {
      return { ok: false, error: 'storeHubRule requires "name" and "mode" (or "fromRepoRoot" + "fromRepoRule")' };
    }
    ruleRel = normalizeRuleRelPath(toPosix(name).replace(/^rules\//, ''));
    if (id !== undefined && id !== '') fmData.id = id;
    if (description !== undefined && description !== '') fmData.description = description;
    fmData.mode = mode;
    if (Array.isArray(paths) && paths.length > 0) fmData.paths = paths;
    if (Array.isArray(harnesses) && harnesses.length > 0) fmData.harnesses = harnesses;
    if (priority !== undefined && priority !== null) fmData.priority = priority;
    if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
    if (locked !== undefined) fmData.locked = Boolean(locked);
    cleanBody = String(body ?? '').replace(/\r\n/g, '\n').trim();
  }

  const validation = validateRuleFrontmatter(fmData, `rules/${ruleRel}`);
  const globErrors = fmData.mode === 'glob' && Array.isArray(fmData.paths)
    ? analyzeClaudePaths(fmData.paths).errors
    : [];
  if (validation.errors.length > 0 || globErrors.length > 0) {
    return {
      ok: false,
      errors: [...validation.errors, ...globErrors],
      warnings: validation.warnings,
    };
  }

  const fm = serializeFrontmatter(fmData, {
    keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
    alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
  });
  const renderedRule = `${fm}\n${cleanBody}\n`;

  if (opened.kind === 'stream') {
    const existed = opened.snapshot.rulesByRel.has(ruleRel);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: existed ? 'update' : 'create',
        hubName: manifest.name,
        hubDir: opened.hubDir,
        transport: opened.transport,
        targetPath: `rules/${ruleRel}`,
        pack,
        locked: Boolean(fmData.locked),
        overrides: fmData.overrides ?? null,
        wouldCommit: true,
        wouldLinkLocal: Boolean(linkLocal && fromRepoRoot && fromRepoRule),
      };
    }

    /** @type {Record<string, string>} */
    const upserts = { [`rules/${ruleRel}`]: renderedRule };
    let updatedPack = null;
    if (pack) {
      const packSlug = sanitizeHubName(pack);
      const packRel = `packs/${packSlug}.json`;
      const existingRaw = opened.snapshot.files[packRel];
      const packObj = existingRaw
        ? JSON.parse(existingRaw)
        : {
            name: packSlug,
            description: packDescription || `Rules pack: ${packSlug}`,
            extends: [],
            rules: [],
          };
      if (Array.isArray(packExtends)) {
        packObj.extends = [...new Set(packExtends.map(String))];
      }
      const rulesList = Array.isArray(packObj.rules) ? packObj.rules.map(toPosix) : [];
      if (!rulesList.includes(ruleRel)) {
        rulesList.push(ruleRel);
        rulesList.sort();
      }
      packObj.rules = rulesList;
      upserts[packRel] = `${JSON.stringify(packObj, null, 2)}\n`;
      updatedPack = packSlug;
    }

    const nextSnap = buildVirtualHubSnapshot({
      files: { ...opened.snapshot.files, ...upserts },
      locator: opened.locator,
      hubNameHint: manifest.name,
    });
    upserts['README.md'] = renderHubReadme(manifest, nextSnap.packsMap, nextSnap.rules, nextSnap.policies);

    const defaultMsg = existed ? `fix(rules): update ${ruleRel}` : `feat(rules): add ${ruleRel}`;
    const pushRes = pushHubChangesSync(
      opened.locator,
      { upserts, message: commitMessage || defaultMsg },
      { currentSnapshot: opened.snapshot, env },
    );
    if (!pushRes.ok) return pushRes;

    let linkedResult = null;
    if (linkLocal && fromRepoRoot && fromRepoRule) {
      const srcRel = normalizeRuleRelPath(fromRepoRule);
      const srcAbs = resolveInside(rulesDir(fromRepoRoot), srcRel);
      if (fs.existsSync(srcAbs)) fs.unlinkSync(srcAbs);

      const projLoaded = loadConfig(fromRepoRoot);
      const existingSub = (projLoaded.config.hubs || []).find((h) => h.name === manifest.name) || {};
      const nextInclude = [...new Set([...(existingSub.include || []), ruleRel])].sort();
      linkedResult = subscribeToHub({
        repoRoot: fromRepoRoot,
        scope: 'project',
        hubName: manifest.name,
        hubRemote: opened.remote,
        packs: existingSub.packs || [],
        include: nextInclude,
        exclude: (existingSub.exclude || []).filter((e) => e !== ruleRel),
        pull: true,
        fetch: true,
        env,
      });
    }

    return {
      ok: true,
      action: existed ? 'updated' : 'created',
      hubName: manifest.name,
      hubDir: opened.hubDir,
      transport: opened.transport,
      streamedWrite: true,
      targetPath: `rules/${ruleRel}`,
      relPath: ruleRel,
      pack: updatedPack,
      locked: Boolean(fmData.locked),
      overrides: fmData.overrides ?? null,
      commit: { committed: true, commit: pushRes.revision, message: commitMessage || defaultMsg, url: pushRes.url },
      linkedLocal: linkedResult,
    };
  }

  const absHub = opened.hubDir;
  const destAbs = resolveInside(path.join(absHub, 'rules'), ruleRel);
  const existed = fs.existsSync(destAbs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: existed ? 'update' : 'create',
      hubName: manifest.name,
      targetPath: `rules/${ruleRel}`,
      pack,
      locked: Boolean(fmData.locked),
      overrides: fmData.overrides ?? null,
      wouldCommit: Boolean(commit),
      wouldLinkLocal: Boolean(linkLocal && fromRepoRoot && fromRepoRule),
    };
  }

  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.writeFileSync(destAbs, renderedRule, 'utf8');

  const touched = [`rules/${ruleRel}`, 'README.md'];

  let updatedPack = null;
  if (pack) {
    const packSlug = sanitizeHubName(pack);
    const packRel = `packs/${packSlug}.json`;
    const packAbs = resolveInside(absHub, packRel);
    let packObj;
    if (fs.existsSync(packAbs)) {
      packObj = JSON.parse(fs.readFileSync(packAbs, 'utf8'));
    } else {
      packObj = {
        name: packSlug,
        description: packDescription || `Rules pack: ${packSlug}`,
        extends: [],
        rules: [],
      };
    }
    if (Array.isArray(packExtends)) {
      packObj.extends = [...new Set(packExtends.map(String))];
    }
    const rulesList = Array.isArray(packObj.rules) ? packObj.rules.map(toPosix) : [];
    if (!rulesList.includes(ruleRel)) {
      rulesList.push(ruleRel);
      rulesList.sort();
    }
    packObj.rules = rulesList;
    fs.mkdirSync(path.dirname(packAbs), { recursive: true });
    fs.writeFileSync(packAbs, `${JSON.stringify(packObj, null, 2)}\n`, 'utf8');
    touched.push(packRel);
    updatedPack = packSlug;
  }

  const allRules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const allPolicies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(manifest, packsMap, allRules, allPolicies), 'utf8');

  const defaultMsg = existed ? `fix(rules): update ${ruleRel}` : `feat(rules): add ${ruleRel}`;
  const commitResult = commit
    ? gitAutoCommit(absHub, touched, commitMessage || defaultMsg, env)
    : { committed: false, reason: 'commit disabled' };

  // Optionally link the promoted project rule into that hub's subscription in config.hubs[]
  let linkedResult = null;
  if (linkLocal && fromRepoRoot && fromRepoRule) {
    const srcRel = normalizeRuleRelPath(fromRepoRule);
    const srcAbs = resolveInside(rulesDir(fromRepoRoot), srcRel);
    if (fs.existsSync(srcAbs)) fs.unlinkSync(srcAbs);

    const projLoaded = loadConfig(fromRepoRoot);
    const existingSub = (projLoaded.config.hubs || []).find((h) => h.name === manifest.name) || {};
    const nextInclude = [...new Set([...(existingSub.include || []), ruleRel])].sort();
    linkedResult = subscribeToHub({
      repoRoot: fromRepoRoot,
      scope: 'project',
      hubName: manifest.name,
      hubPath: absHub,
      packs: existingSub.packs || [],
      include: nextInclude,
      exclude: (existingSub.exclude || []).filter((e) => e !== ruleRel),
      pull: true,
      env,
    });
  }

  return {
    ok: true,
    action: existed ? 'updated' : 'created',
    hubName: manifest.name,
    hubDir: absHub,
    targetPath: `rules/${ruleRel}`,
    relPath: ruleRel,
    pack: updatedPack,
    locked: Boolean(fmData.locked),
    overrides: fmData.overrides ?? null,
    commit: commitResult,
    linkedLocal: linkedResult,
  };
}

/**
 * Store or promote a canonical executable security policy (`policies/<id>.json`) into a centralized
 * team or personal hub repository, assign it to an optional pack, refresh `README.md`, and auto-commit locally.
 */
export function storeHubPolicy(
  hubDir,
  {
    id,
    description = '',
    locked = false,
    harnesses = null,
    rules = [],
    pack = null,
    packDescription = '',
    packExtends = null,
    fromScope = 'project',
    fromRepoRoot = null,
    fromPolicyId = null,
    linkLocal = false,
    commit = true,
    commitMessage = null,
    dryRun = false,
    env = process.env,
  } = {},
) {
  const opened = openHubTarget(hubDir, { env });
  if (!opened.ok) return opened;
  const manifest = opened.manifest;

  let polDoc;
  if (fromPolicyId) {
    const loaded = loadCanonicalPolicies({
      scope: fromScope,
      repoRoot: fromScope === 'project' ? fromRepoRoot : null,
      env,
    });
    const srcPol = (loaded.policies || []).find((p) => p.id === fromPolicyId && !p.fromHub);
    if (!srcPol) {
      return { ok: false, error: `Local ${fromScope} policy "${fromPolicyId}" not found` };
    }
    polDoc = {
      version: POLICY_SCHEMA_VERSION,
      id: sanitizeHubName(id || srcPol.id),
      description: description || srcPol.description || '',
      locked: locked !== undefined ? Boolean(locked) : Boolean(srcPol.locked),
      ...(Array.isArray(harnesses) && harnesses.length > 0
        ? { harnesses: [...new Set(harnesses)] }
        : Array.isArray(srcPol.harnesses) && srcPol.harnesses.length > 0
          ? { harnesses: [...new Set(srcPol.harnesses)] }
          : {}),
      rules: Array.isArray(rules) && rules.length > 0 ? rules : srcPol.rules,
    };
  } else {
    const cleanId = sanitizeHubName(id || '');
    const seen = new Set();
    const dedupedRules = [];
    for (const r of Array.isArray(rules) ? rules : []) {
      const dec = (r && (normalizeDecision(r.decision) || r.decision)) || 'allow';
      const sig = JSON.stringify({
        kind: r?.kind,
        pattern: r?.pattern,
        host: r?.host,
        protocol: r?.protocol,
        name: r?.name,
        paths: r?.paths,
        decision: dec,
      });
      if (seen.has(sig)) continue;
      seen.add(sig);
      dedupedRules.push(r);
    }
    polDoc = {
      version: POLICY_SCHEMA_VERSION,
      id: cleanId,
      description: String(description || ''),
      locked: Boolean(locked),
      ...(Array.isArray(harnesses) && harnesses.length > 0 ? { harnesses: [...new Set(harnesses)] } : {}),
      rules: dedupedRules,
    };
  }

  const polRel = `${polDoc.id}.json`;
  const check = validatePolicyDocument(polDoc, `policies/${polRel}`);
  if (!check.ok) {
    return { ok: false, errors: check.errors, warnings: check.warnings };
  }

  if (opened.kind === 'stream') {
    const existed = opened.snapshot.policiesByRel.has(polRel);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: existed ? 'update' : 'create',
        hubName: manifest.name,
        hubDir: opened.hubDir,
        transport: opened.transport,
        targetPath: `policies/${polRel}`,
        policy: polDoc,
        pack,
      };
    }

    /** @type {Record<string, string>} */
    const upserts = { [`policies/${polRel}`]: `${JSON.stringify(polDoc, null, 2)}\n` };
    let updatedPack = null;
    if (pack) {
      const packSlug = sanitizeHubName(pack);
      const packRel = `packs/${packSlug}.json`;
      const existingRaw = opened.snapshot.files[packRel];
      const packObj = existingRaw
        ? JSON.parse(existingRaw)
        : {
            name: packSlug,
            description: packDescription || `Rules & policies pack: ${packSlug}`,
            extends: [],
            rules: [],
            policies: [],
          };
      if (Array.isArray(packExtends)) {
        packObj.extends = [...new Set(packExtends.map(String))];
      }
      const polList = Array.isArray(packObj.policies) ? packObj.policies.map(String) : [];
      if (!polList.includes(polRel)) {
        polList.push(polRel);
        polList.sort();
      }
      packObj.policies = polList;
      upserts[packRel] = `${JSON.stringify(packObj, null, 2)}\n`;
      updatedPack = packSlug;
    }

    const nextSnap = buildVirtualHubSnapshot({
      files: { ...opened.snapshot.files, ...upserts },
      locator: opened.locator,
      hubNameHint: manifest.name,
    });
    upserts['README.md'] = renderHubReadme(manifest, nextSnap.packsMap, nextSnap.rules, nextSnap.policies);

    const defaultMsg = existed ? `fix(policies): update ${polRel}` : `feat(policies): add ${polRel}`;
    const pushRes = pushHubChangesSync(
      opened.locator,
      { upserts, message: commitMessage || defaultMsg },
      { currentSnapshot: opened.snapshot, env },
    );
    if (!pushRes.ok) return pushRes;

    let linkedResult = null;
    if (linkLocal && fromPolicyId) {
      removePolicy(fromPolicyId, {
        scope: fromScope,
        repoRoot: fromScope === 'project' ? fromRepoRoot : null,
        env,
      });
      const isGlobalScope = fromScope === 'global';
      const loadedCfg = isGlobalScope ? loadGlobalConfig(env) : loadConfig(fromRepoRoot);
      const subs = isGlobalScope ? loadedCfg.config.global.hubs || [] : loadedCfg.config.hubs || [];
      const existingSub = subs.find((h) => h.name === manifest.name) || {};
      const nextPacks = updatedPack
        ? [...new Set([...(existingSub.packs || []), updatedPack])]
        : existingSub.packs || [];
      const nextInclude = !updatedPack
        ? [...new Set([...(existingSub.include || []), `policies/${polRel}`])]
        : existingSub.include || [];
      linkedResult = subscribeToHub({
        repoRoot: isGlobalScope ? null : fromRepoRoot,
        scope: fromScope,
        hubName: manifest.name,
        hubRemote: opened.remote,
        packs: nextPacks,
        include: nextInclude,
        exclude: existingSub.exclude || [],
        pull: true,
        fetch: true,
        env,
      });
    }

    return {
      ok: true,
      action: existed ? 'updated' : 'created',
      hubName: manifest.name,
      hubDir: opened.hubDir,
      transport: opened.transport,
      streamedWrite: true,
      targetPath: `policies/${polRel}`,
      policyId: polDoc.id,
      pack: updatedPack,
      locked: polDoc.locked,
      commit: { committed: true, commit: pushRes.revision, message: commitMessage || defaultMsg, url: pushRes.url },
      linkedLocal: linkedResult,
    };
  }

  const absHub = opened.hubDir;
  const destAbs = resolveInside(path.join(absHub, 'policies'), polRel);
  const existed = fs.existsSync(destAbs);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: existed ? 'update' : 'create',
      hubName: manifest.name,
      hubDir: absHub,
      targetPath: `policies/${polRel}`,
      policy: polDoc,
      pack,
    };
  }

  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  fs.writeFileSync(destAbs, `${JSON.stringify(polDoc, null, 2)}\n`, 'utf8');
  const touched = [`policies/${polRel}`, 'README.md'];

  let updatedPack = null;
  if (pack) {
    const packSlug = sanitizeHubName(pack);
    const packRel = `packs/${packSlug}.json`;
    const packAbs = resolveInside(absHub, packRel);
    const packObj = fs.existsSync(packAbs)
      ? JSON.parse(fs.readFileSync(packAbs, 'utf8'))
      : {
          name: packSlug,
          description: packDescription || `Rules & policies pack: ${packSlug}`,
          extends: [],
          rules: [],
          policies: [],
        };
    if (Array.isArray(packExtends)) {
      packObj.extends = [...new Set(packExtends.map(String))];
    }
    const polList = Array.isArray(packObj.policies) ? packObj.policies.map(String) : [];
    if (!polList.includes(polRel)) {
      polList.push(polRel);
      polList.sort();
    }
    packObj.policies = polList;
    fs.mkdirSync(path.dirname(packAbs), { recursive: true });
    fs.writeFileSync(packAbs, `${JSON.stringify(packObj, null, 2)}\n`, 'utf8');
    touched.push(packRel);
    updatedPack = packSlug;
  }

  const allRules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const allPolicies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(manifest, packsMap, allRules, allPolicies), 'utf8');

  const defaultMsg = existed ? `fix(policies): update ${polRel}` : `feat(policies): add ${polRel}`;
  const commitResult = commit
    ? gitAutoCommit(absHub, touched, commitMessage || defaultMsg, env)
    : { committed: false, reason: 'commit disabled' };

  let linkedResult = null;
  if (linkLocal && fromPolicyId) {
    removePolicy(fromPolicyId, {
      scope: fromScope,
      repoRoot: fromScope === 'project' ? fromRepoRoot : null,
      env,
    });
    const isGlobalScope = fromScope === 'global';
    const loadedCfg = isGlobalScope ? loadGlobalConfig(env) : loadConfig(fromRepoRoot);
    const subs = isGlobalScope ? loadedCfg.config.global.hubs || [] : loadedCfg.config.hubs || [];
    const existingSub = subs.find((h) => h.name === manifest.name) || {};
    const nextPacks = updatedPack
      ? [...new Set([...(existingSub.packs || []), updatedPack])]
      : existingSub.packs || [];
    const nextInclude = !updatedPack
      ? [...new Set([...(existingSub.include || []), `policies/${polRel}`])]
      : existingSub.include || [];
    linkedResult = subscribeToHub({
      repoRoot: isGlobalScope ? null : fromRepoRoot,
      scope: fromScope,
      hubName: manifest.name,
      hubPath: absHub,
      packs: nextPacks,
      include: nextInclude,
      exclude: existingSub.exclude || [],
      pull: true,
      env,
    });
  }

  return {
    ok: true,
    action: existed ? 'updated' : 'created',
    hubName: manifest.name,
    hubDir: absHub,
    targetPath: `policies/${polRel}`,
    policyId: polDoc.id,
    pack: updatedPack,
    locked: polDoc.locked,
    commit: commitResult,
    linkedLocal: linkedResult,
  };
}

/**
 * Export a single user's personal global rules (`~/.config/rulebook/rules/`) and optional executable
 * policies (`~/.config/rulebook/policies/`) into a dedicated personal GitHub hub repository,
 * auto-commit locally, back up global files, and link `global.hubs[]` for multi-machine sync.
 */
export function exportGlobalToHub(
  hubDir,
  {
    name = null,
    description = 'Personal cross-harness rules and security policies synced across machines via Rulebook.',
    remote = null,
    transport = null,
    defaultBranch = 'main',
    pack = 'personal',
    includePolicies = true,
    policyIds = null,
    linkGlobal = true,
    commit = true,
    dryRun = false,
    env = process.env,
  } = {},
) {
  const streamTarget =
    (!hubDir && remote && isStreamableRemote(remote, { transportHint: transport, env }) ? remote : null) ||
    (hubDir && isStreamableRemote(hubDir, { transportHint: transport, env }) ? hubDir : null);
  const streamLocator = streamTarget ? parseHubLocator(streamTarget, { ref: defaultBranch, transportHint: transport, env }) : null;
  const absHub = streamLocator ? null : path.resolve(hubDir);
  const hubName = sanitizeHubName(name || (absHub ? path.basename(absHub) : streamLocator?.hubNameHint || 'personal-hub'));
  const packSlug = sanitizeHubName(pack || 'personal');

  const gRulesDir = globalRulesDir(env);
  const allLocalGlobalRules = loadCanonicalRulesFromDir(gRulesDir, gRulesDir).filter((r) => !r.fromHub);
  const isUntouchedStarter = (r) =>
    r.relPath === 'core.md' &&
    r.body.includes("Keep global always-on instructions concise — they share Antigravity's 20,000-token rules budget");
  const hasCustomRules = allLocalGlobalRules.some((r) => !isUntouchedStarter(r));
  const localGlobalRules = hasCustomRules
    ? allLocalGlobalRules.filter((r) => !isUntouchedStarter(r))
    : allLocalGlobalRules;
  const untouchedStarterRules = hasCustomRules ? allLocalGlobalRules.filter(isUntouchedStarter) : [];
  const gPolicies = includePolicies
    ? (loadCanonicalPolicies({ scope: 'global', env }).policies || []).filter(
        (p) => !p.fromHub && (!Array.isArray(policyIds) || policyIds.includes(p.id)),
      )
    : [];

  const plannedRules = localGlobalRules.map((r) => ({
    sourceAbs: r.absPath,
    sourceRel: r.relPath,
    hubRel: r.relPath.includes('/') ? r.relPath : `personal/${r.relPath}`,
    mode: r.frontmatter.mode || 'always',
    harnesses: r.frontmatter.harnesses || null,
    bytes: r.bytes,
    frontmatter: r.frontmatter,
    body: r.body,
  }));

  const plannedPolicies = gPolicies.map((p) => ({
    sourceAbs: p.absPath,
    id: p.id,
    hubRel: `${p.id}.json`,
    ruleCount: p.rules.length,
    locked: p.locked,
    description: p.description,
    harnesses: p.harnesses,
    rules: p.rules,
  }));

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      hubName,
      hubDir: absHub || streamLocator?.canonical || null,
      transport: streamLocator?.transport || 'local',
      remote: remote || streamTarget,
      pack: packSlug,
      plannedRuleCount: plannedRules.length,
      plannedPolicyCount: plannedPolicies.length,
      plannedRules: plannedRules.map((r) => ({
        from: r.sourceRel,
        to: `rules/${r.hubRel}`,
        mode: r.mode,
        harnesses: r.harnesses,
        bytes: r.bytes,
      })),
      plannedPolicies: plannedPolicies.map((p) => ({
        from: `${p.id}.json`,
        to: `policies/${p.hubRel}`,
        ruleCount: p.ruleCount,
      })),
      wouldLinkGlobal: Boolean(linkGlobal),
    };
  }

  // Cloneless streaming export directly to GitHub / Gist / GitLab / SSH / Google Drive / S3 / R2 without creating any local clone
  if (streamLocator) {
    /** @type {Record<string, string>} */
    const upserts = {};
    const packRuleRels = [];
    for (const r of plannedRules) {
      const cleanFm = { ...r.frontmatter };
      delete cleanFm.overrides;
      const fm = serializeFrontmatter(cleanFm, {
        keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
        alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
      });
      upserts[`rules/${r.hubRel}`] = `${fm}\n${r.body}\n`;
      packRuleRels.push(r.hubRel);
    }

    const packPolicyRels = [];
    for (const p of plannedPolicies) {
      const doc = {
        version: POLICY_SCHEMA_VERSION,
        id: p.id,
        description: p.description,
        locked: Boolean(p.locked),
        ...(Array.isArray(p.harnesses) && p.harnesses.length > 0 ? { harnesses: p.harnesses } : {}),
        rules: p.rules,
      };
      upserts[`policies/${p.hubRel}`] = `${JSON.stringify(doc, null, 2)}\n`;
      packPolicyRels.push(p.hubRel);
    }

    const manifestObj = formatHubManifestObject({
      name: hubName,
      description,
      defaultPacks: [packSlug],
      requiredPacks: [],
      extends: [],
    });
    upserts[HUB_MANIFEST_FILE] = `${JSON.stringify(manifestObj, null, 2)}\n`;
    upserts[`packs/${packSlug}.json`] = `${JSON.stringify(
      {
        name: packSlug,
        description: `Personal shared rules and policies (${hubName})`,
        extends: [],
        rules: [...new Set(packRuleRels)].sort(),
        ...(packPolicyRels.length > 0 ? { policies: [...new Set(packPolicyRels)].sort() } : {}),
      },
      null,
      2,
    )}\n`;

    const virtualSnap = buildVirtualHubSnapshot({
      files: upserts,
      locator: streamLocator,
      hubNameHint: hubName,
    });
    upserts['README.md'] = renderHubReadme(manifestObj, virtualSnap.packsMap, virtualSnap.rules, virtualSnap.policies);

    const pushRes = pushHubChangesSync(
      streamLocator,
      {
        upserts,
        message: `feat(personal): sync global rules and policies into ${hubName}`,
        branch: defaultBranch,
      },
      { env },
    );
    if (!pushRes.ok) return pushRes;

    registerHub({
      name: hubName,
      remote: streamTarget,
      transport: streamLocator.transport,
      defaultBranch,
      env,
    });

    let backup = null;
    let subscription = null;
    if (linkGlobal) {
      const filesToBackup = [
        ...plannedRules.map((r) => r.sourceAbs),
        ...plannedPolicies.map((p) => p.sourceAbs),
      ].filter(Boolean);
      backup = createBackupSnapshot({
        scope: 'global',
        files: filesToBackup,
        reason: 'export-personal-hub-stream',
        env,
      });
      for (const r of plannedRules) {
        if (fs.existsSync(r.sourceAbs)) {
          fs.unlinkSync(r.sourceAbs);
          removeEmptyParentDirs(path.dirname(r.sourceAbs), [gRulesDir]);
        }
      }
      for (const st of untouchedStarterRules) {
        if (fs.existsSync(st.absPath)) fs.unlinkSync(st.absPath);
      }
      for (const p of plannedPolicies) {
        if (p.sourceAbs && fs.existsSync(p.sourceAbs)) {
          fs.unlinkSync(p.sourceAbs);
        }
      }
      subscription = subscribeToHub({
        scope: 'global',
        hubName,
        hubRemote: streamTarget,
        transport: streamLocator.transport,
        packs: [packSlug],
        pull: true,
        fetch: true,
        env,
      });
    }

    return {
      ok: subscription ? subscription.ok : true,
      dryRun: false,
      hubName,
      hubDir: streamLocator.canonical,
      transport: streamLocator.transport,
      streamedWrite: true,
      pack: packSlug,
      exportedRules: plannedRules.map((r) => `rules/${r.hubRel}`),
      exportedPolicies: plannedPolicies.map((p) => `policies/${p.hubRel}`),
      commit: { committed: true, commit: pushRes.revision, url: pushRes.url },
      backupId: backup?.backupId || null,
      linkedGlobal: subscription,
    };
  }

  // 1. Initialize or load the personal hub repository
  initHub(absHub, {
    name: hubName,
    description,
    remote: remote || undefined,
    defaultBranch,
    gitInit: true,
    commit: false,
    register: true,
    env,
  });

  if (remote && isGitRepo(absHub)) {
    const curOrigin = tryGit(absHub, ['remote', 'get-url', 'origin'], env);
    if (!curOrigin) {
      tryGit(absHub, ['remote', 'add', 'origin', remote], env);
    } else if (curOrigin !== remote) {
      tryGit(absHub, ['remote', 'set-url', 'origin', remote], env);
    }
    registerHub({ name: hubName, hubPath: absHub, remote, defaultBranch, env });
  }

  const touched = [HUB_MANIFEST_FILE, 'README.md', `packs/${packSlug}.json`];

  // Remove starter global/core.md if initHub just created placeholder boilerplate and we have real personal rules
  const starterCore = path.join(absHub, 'rules', 'global', 'core.md');
  if (plannedRules.length > 0 && fs.existsSync(starterCore)) {
    const rawCore = fs.readFileSync(starterCore, 'utf8');
    if (rawCore.includes('Add organization- or personal-wide invariants here.')) {
      fs.unlinkSync(starterCore);
      const basePackFile = path.join(absHub, 'packs', 'base.json');
      if (fs.existsSync(basePackFile)) {
        fs.unlinkSync(basePackFile);
        touched.push('packs/base.json');
      }
      touched.push('rules/global/core.md');
    }
  }

  // 2. Write personal rules & policies into the hub
  const packRuleRels = [];
  for (const r of plannedRules) {
    const dest = resolveInside(path.join(absHub, 'rules'), r.hubRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const cleanFm = { ...r.frontmatter };
    delete cleanFm.overrides;
    const fm = serializeFrontmatter(cleanFm, {
      keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
      alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
    });
    fs.writeFileSync(dest, `${fm}\n${r.body}\n`, 'utf8');
    packRuleRels.push(r.hubRel);
    touched.push(`rules/${r.hubRel}`);
  }

  const packPolicyRels = [];
  for (const p of plannedPolicies) {
    const dest = resolveInside(path.join(absHub, 'policies'), p.hubRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const doc = {
      version: POLICY_SCHEMA_VERSION,
      id: p.id,
      description: p.description,
      locked: Boolean(p.locked),
      ...(Array.isArray(p.harnesses) && p.harnesses.length > 0 ? { harnesses: p.harnesses } : {}),
      rules: p.rules,
    };
    fs.writeFileSync(dest, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    packPolicyRels.push(p.hubRel);
    touched.push(`policies/${p.hubRel}`);
  }

  // 3. Write personal pack & update defaultPacks in rulebook-hub.json
  const packFile = path.join(absHub, 'packs', `${packSlug}.json`);
  const existingPack = fs.existsSync(packFile) ? JSON.parse(fs.readFileSync(packFile, 'utf8')) : null;
  const mergedRules = [...new Set([...(existingPack?.rules || []), ...packRuleRels])].sort();
  const mergedPolicies = [...new Set([...(existingPack?.policies || []), ...packPolicyRels])].sort();
  fs.mkdirSync(path.dirname(packFile), { recursive: true });
  fs.writeFileSync(
    packFile,
    `${JSON.stringify(
      {
        name: packSlug,
        description: existingPack?.description || `Personal shared rules and policies (${hubName})`,
        extends: existingPack?.extends || [],
        rules: mergedRules,
        ...(mergedPolicies.length > 0 ? { policies: mergedPolicies } : {}),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const curManifest = loadHubManifest(absHub);
  const savedManifest = writeHubManifest(absHub, {
    ...curManifest,
    description: curManifest?.description || description,
    defaultPacks: [packSlug],
  });

  const allRules = loadCanonicalRulesFromDir(path.join(absHub, 'rules'), 'rules');
  const allPolicies = loadHubPoliciesFromDir(absHub);
  const packsMap = loadRawPacks(absHub);
  fs.writeFileSync(path.join(absHub, 'README.md'), renderHubReadme(savedManifest, packsMap, allRules, allPolicies), 'utf8');

  const commitResult = commit
    ? gitAutoCommit(absHub, [...new Set(touched)], `feat(personal): sync global rules and policies into ${hubName}`, env)
    : { committed: false, reason: 'commit disabled' };

  // 4. Snapshot global local files, remove promoted copies, and subscribe global.hubs[] to personal hub
  let backup = null;
  let subscription = null;
  if (linkGlobal) {
    const filesToBackup = [
      ...plannedRules.map((r) => r.sourceAbs),
      ...plannedPolicies.map((p) => p.sourceAbs),
    ].filter(Boolean);
    backup = createBackupSnapshot({
      scope: 'global',
      files: filesToBackup,
      reason: 'export-personal-hub',
      env,
    });
    for (const r of plannedRules) {
      if (fs.existsSync(r.sourceAbs)) {
        fs.unlinkSync(r.sourceAbs);
        removeEmptyParentDirs(path.dirname(r.sourceAbs), [gRulesDir]);
      }
    }
    for (const st of untouchedStarterRules) {
      if (fs.existsSync(st.absPath)) fs.unlinkSync(st.absPath);
    }
    for (const p of plannedPolicies) {
      if (p.sourceAbs && fs.existsSync(p.sourceAbs)) {
        fs.unlinkSync(p.sourceAbs);
      }
    }
    subscription = subscribeToHub({
      scope: 'global',
      hubName,
      hubPath: absHub,
      hubRemote: remote || tryGit(absHub, ['remote', 'get-url', 'origin'], env) || null,
      packs: [packSlug],
      pull: true,
      env,
    });
  }

  return {
    ok: subscription ? subscription.ok : true,
    dryRun: false,
    hubName,
    hubDir: absHub,
    pack: packSlug,
    exportedRules: plannedRules.map((r) => `rules/${r.hubRel}`),
    exportedPolicies: plannedPolicies.map((p) => `policies/${p.hubRel}`),
    commit: commitResult,
    backupId: backup?.backupId || null,
    linkedGlobal: subscription,
  };
}

/**
 * Push committed changes in a local personal or team Rulebook hub repository to its git remote.
 */
export function pushHub(
  hubDir,
  { remoteName = 'origin', branch = null, setUpstream = true, dryRun = false, env = process.env } = {},
) {
  if (typeof hubDir === 'string' && (hubDir.startsWith('stream://') || isStreamableRemote(hubDir, { env }))) {
    return {
      ok: true,
      alreadyPushed: true,
      streamedWrite: true,
      hubDir,
      message: 'Cloneless streamed hubs commit directly to the remote transport on store/export; no separate git push is needed.',
    };
  }
  const absHub = path.resolve(hubDir);
  if (!isGitRepo(absHub)) {
    return { ok: false, error: `Hub directory "${absHub}" is not a git repository` };
  }
  const remoteUrl = tryGit(absHub, ['remote', 'get-url', remoteName], env);
  if (!remoteUrl) {
    return {
      ok: false,
      error: `Hub "${absHub}" has no git remote "${remoteName}" configured. Add a GitHub remote URL first.`,
    };
  }
  const activeBranch = branch || tryGit(absHub, ['symbolic-ref', '--short', 'HEAD'], env) || 'main';
  const commit = tryGit(absHub, ['rev-parse', '--short', 'HEAD'], env);
  const args = ['push', ...(setUpstream ? ['-u'] : []), remoteName, activeBranch];

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      hubDir: absHub,
      remote: remoteUrl,
      branch: activeBranch,
      commit,
      command: `git ${args.join(' ')}`,
    };
  }

  try {
    git(absHub, args, env);
    return {
      ok: true,
      dryRun: false,
      hubDir: absHub,
      remote: remoteUrl,
      branch: activeBranch,
      commit,
    };
  } catch (err) {
    return {
      ok: false,
      hubDir: absHub,
      remote: remoteUrl,
      branch: activeBranch,
      error: err.stderr?.toString().trim() || err.message,
    };
  }
}

function upsertHubListEntry(currentList, sub, { replace = false, before = null, after = null, position = null } = {}) {
  if (replace) return [sub];
  const list = [...(currentList || [])];
  const existingIdx = list.findIndex((h) => h.name === sub.name);
  if (existingIdx >= 0) {
    list.splice(existingIdx, 1);
  }

  if (before) {
    const idx = list.findIndex((h) => h.name === sanitizeHubName(before));
    if (idx >= 0) {
      list.splice(idx, 0, sub);
      return list;
    }
  }
  if (after) {
    const idx = list.findIndex((h) => h.name === sanitizeHubName(after));
    if (idx >= 0) {
      list.splice(idx + 1, 0, sub);
      return list;
    }
  }
  if (typeof position === 'number' && Number.isInteger(position) && position >= 0) {
    const clamped = Math.min(position, list.length);
    list.splice(clamped, 0, sub);
    return list;
  }
  if (existingIdx >= 0) {
    list.splice(existingIdx, 0, sub);
    return list;
  }
  list.push(sub);
  return list;
}

// Upsert (or replace/position) a hub subscription in project `.rules/config.json` or global `~/.config/rulebook/config.json`.
export function subscribeToHub({
  repoRoot = null,
  scope = 'project',
  hubName = null,
  hubPath = null,
  hubRemote = null,
  transport = null,
  ref = null,
  packs = [],
  include = [],
  exclude = [],
  replace = false,
  before = null,
  after = null,
  position = null,
  pull = true,
  force = false,
  fetch = false,
  env = process.env,
} = {}) {
  const resolved = resolveHub({ repoRoot, hubName, hubPath, hubRemote, transport, ref, fetch, env });
  if (!resolved.ok) return resolved;

  if (hubPath && resolved.sourceType === 'local') {
    registerHub({
      name: resolved.name,
      hubPath: resolved.dir,
      remote: resolved.remote || undefined,
      env,
    });
  } else if (resolved.sourceType === 'stream' && resolved.remote) {
    registerHub({
      name: resolved.name,
      remote: resolved.remote,
      transport: transport || undefined,
      env,
    });
  }

  // Write-time auto-optimization: move unequivocal pack names mistakenly placed in `include[]` (project scope)
  // and strip redundant `include[]` entries already covered by requested `packs[]`.
  const autoOptimized = [];
  const nextPacks = [...new Set((packs || []).map(String))];
  const nextIncludes = [];
  const rawPacks = resolved.snapshot
    ? resolved.snapshot.packsMap
    : resolved.dir && fs.existsSync(resolved.dir)
      ? loadRawPacks(resolved.dir)
      : null;
  const hubRules = resolved.snapshot
    ? resolved.snapshot.rules
    : resolved.dir && fs.existsSync(resolved.dir)
      ? loadCanonicalRulesFromDir(path.join(resolved.dir, 'rules'), 'rules')
      : null;
  if (rawPacks && hubRules) {
    const ruleRelSet = new Set(hubRules.map((r) => r.relPath));
    const coveredByPacks = new Set();
    for (const pName of nextPacks) {
      if (!rawPacks.has(pName)) continue;
      try {
        for (const r of resolvePackRules(rawPacks, pName)) coveredByPacks.add(r);
      } catch {
        // handled by pullHubRules
      }
    }
    for (const rawInc of include || []) {
      const cleanInc = toPosix(String(rawInc)).replace(/^rules\//, '');
      const withMd = cleanInc.endsWith('.md') ? cleanInc : `${cleanInc}.md`;
      const stem = cleanInc.replace(/^packs\//, '').replace(/\.(md|json)$/i, '');
      if (ruleRelSet.has(cleanInc) || ruleRelSet.has(withMd)) {
        const matched = ruleRelSet.has(cleanInc) ? cleanInc : withMd;
        if (coveredByPacks.has(matched)) {
          autoOptimized.push(`Dropped redundant include "${rawInc}" (already covered by packs [${nextPacks.join(', ')}])`);
          continue;
        }
        nextIncludes.push(cleanInc);
      } else if (scope === 'project' && rawPacks.has(stem)) {
        if (!nextPacks.includes(stem)) nextPacks.push(stem);
        autoOptimized.push(`Auto-moved hub pack "${stem}" from include[] to packs[]`);
      } else {
        nextIncludes.push(cleanInc);
      }
    }
  } else {
    for (const rawInc of include || []) {
      nextIncludes.push(toPosix(String(rawInc)).replace(/^rules\//, ''));
    }
  }

  const sub = normalizeHubSubscription({
    enabled: true,
    name: resolved.name,
    ...(resolved.remote ? { remote: resolved.remote } : {}),
    ...(transport ? { transport } : {}),
    ...(ref ? { ref } : {}),
    packs: nextPacks,
    include: nextIncludes,
    exclude: exclude.map((p) => toPosix(p).replace(/^rules\//, '')),
  });

  let nextHubs;
  if (scope === 'global') {
    const loaded = loadGlobalConfig(env);
    if (loaded.needsMigration) {
      return {
        ok: false,
        scope: 'global',
        error: 'Global config uses legacy v1/v2 format. Run "rulebook config migrate --global --apply" first.',
      };
    }
    nextHubs = upsertHubListEntry(loaded.config.global.hubs, sub, { replace, before, after, position });
    loaded.config.global.hubs = nextHubs;
    saveGlobalConfig(loaded.config, env);
  } else {
    if (!repoRoot) return { ok: false, error: 'repoRoot is required for project scope' };
    const loaded = loadConfig(repoRoot);
    if (!loaded.exists) {
      return { ok: false, error: 'Project is not initialized (.rules/config.json missing). Run rulebook init first.' };
    }
    if (loaded.needsMigration) {
      return {
        ok: false,
        scope: 'project',
        error: 'Project config uses legacy v1/v2 format. Run "rulebook config migrate --apply" first.',
      };
    }
    nextHubs = upsertHubListEntry(loaded.config.hubs, sub, { replace, before, after, position });
    saveProjectConfig(repoRoot, { ...loaded.config, hubs: nextHubs });

    if (hubPath && isAbsoluteOrHomePath(hubPath) && resolved.sourceType === 'local') {
      const local = loadProjectLocalConfig(repoRoot).data;
      const nextLocalPaths = { ...(local.hubLocalPaths || {}), [resolved.name]: resolved.dir };
      saveProjectLocalConfig(repoRoot, { ...local, hubLocalPaths: nextLocalPaths });
    }
  }

  const pullResult = pull
    ? pullHubRules({ repoRoot, scope, check: false, force, fetch: false, env })
    : null;

  recordHub({
    name: resolved.name,
    hubDir: resolved.dir,
    remote: sub.remote || null,
    subscriber: scope === 'global' ? 'global' : repoRoot,
    env,
  });
  if (scope !== 'global' && repoRoot) {
    recordWorkspace(repoRoot, { env });
  }

  return {
    ok: pullResult ? pullResult.ok : true,
    scope,
    subscription: sub,
    hubs: nextHubs,
    hubDir: resolved.dir,
    ...(autoOptimized.length > 0 ? { autoOptimized } : {}),
    pull: pullResult,
  };
}

// Remove a hub subscription by name and prune its materialized files via pullHubRules.
export function unsubscribeFromHub({
  repoRoot = null,
  scope = 'project',
  hubName,
  pull = true,
  force = false,
  env = process.env,
} = {}) {
  if (!hubName) return { ok: false, error: 'hubName is required to unsubscribe' };
  const cleanName = sanitizeHubName(hubName);

  let nextHubs;
  if (scope === 'global') {
    const loaded = loadGlobalConfig(env);
    if (loaded.needsMigration) {
      return { ok: false, scope: 'global', error: 'Global config requires v3 migration first.' };
    }
    const beforeLen = loaded.config.global.hubs.length;
    nextHubs = loaded.config.global.hubs.filter((h) => h.name !== cleanName);
    if (nextHubs.length === beforeLen) {
      return { ok: false, scope: 'global', error: `Global scope is not subscribed to hub "${cleanName}"` };
    }
    loaded.config.global.hubs = nextHubs;
    saveGlobalConfig(loaded.config, env);
  } else {
    if (!repoRoot) return { ok: false, error: 'repoRoot is required for project scope' };
    const loaded = loadConfig(repoRoot);
    if (!loaded.exists) return { ok: false, error: 'Project is not initialized (.rules/config.json missing).' };
    if (loaded.needsMigration) {
      return { ok: false, scope: 'project', error: 'Project config requires v3 migration first.' };
    }
    const beforeLen = loaded.config.hubs.length;
    nextHubs = loaded.config.hubs.filter((h) => h.name !== cleanName);
    if (nextHubs.length === beforeLen) {
      return { ok: false, scope: 'project', error: `Project is not subscribed to hub "${cleanName}"` };
    }
    saveProjectConfig(repoRoot, { ...loaded.config, hubs: nextHubs });
    const local = loadProjectLocalConfig(repoRoot);
    if (local.exists && local.data.hubLocalPaths?.[cleanName]) {
      const nextLocalPaths = { ...local.data.hubLocalPaths };
      delete nextLocalPaths[cleanName];
      saveProjectLocalConfig(repoRoot, { ...local.data, hubLocalPaths: nextLocalPaths });
    }
  }

  const pullResult = pull ? pullHubRules({ repoRoot, scope, check: false, force, fetch: false, env }) : null;
  return {
    ok: pullResult ? pullResult.ok : true,
    scope,
    removed: cleanName,
    hubs: nextHubs,
    pull: pullResult,
  };
}

// Reorder subscribed hubs cleanly to control sibling layer precedence (later overrides earlier).
export function reorderHubSubscriptions({
  repoRoot = null,
  scope = 'project',
  order = [],
  pull = true,
  force = false,
  env = process.env,
} = {}) {
  const cleanOrder = (order || []).map(sanitizeHubName);
  const isGlobal = scope === 'global';
  const loaded = isGlobal ? loadGlobalConfig(env) : loadConfig(repoRoot);
  if (!isGlobal && !loaded.exists) return { ok: false, error: 'Project is not initialized.' };
  if (loaded.needsMigration) return { ok: false, error: 'Config requires v3 migration first.' };

  const current = isGlobal ? loaded.config.global.hubs : loaded.config.hubs;
  const byName = new Map(current.map((h) => [h.name, h]));
  if (cleanOrder.length !== current.length || cleanOrder.some((n) => !byName.has(n)) || new Set(cleanOrder).size !== cleanOrder.length) {
    return {
      ok: false,
      error: `Reorder list [${cleanOrder.join(', ')}] must contain each currently subscribed hub exactly once: [${current.map((h) => h.name).join(', ')}]`,
    };
  }

  const reordered = cleanOrder.map((n) => byName.get(n));
  if (isGlobal) {
    loaded.config.global.hubs = reordered;
    saveGlobalConfig(loaded.config, env);
  } else {
    saveProjectConfig(repoRoot, { ...loaded.config, hubs: reordered });
  }

  const pullResult = pull ? pullHubRules({ repoRoot, scope, check: false, force, fetch: false, env }) : null;
  return {
    ok: pullResult ? pullResult.ok : true,
    scope,
    hubs: reordered,
    pull: pullResult,
  };
}

// Resolve all subscribed + inherited hubs, verify SHA-256 lockfile v2 & policy locks,
// materialize into `<rulesRoot>/hub/<originHub>/...`, prune obsolete files, and re-sync projections.
export function pullHubRules({
  repoRoot = null,
  scope = 'project',
  check = false,
  force = false,
  fetch = false,
  env = process.env,
} = {}) {
  const isGlobal = scope === 'global';
  let subs = [];
  let targetRulesRoot;
  let lockFile;

  if (isGlobal) {
    const loaded = loadGlobalConfig(env);
    if (loaded.needsMigration) {
      return {
        ok: false,
        scope: 'global',
        hubEnabled: true,
        inSync: false,
        errors: ['Global config requires v3 migration. Run "rulebook config migrate --global --apply".'],
      };
    }
    subs = loaded.config.global.hubs || [];
    targetRulesRoot = globalRulesDir(env);
    lockFile = globalHubLockPath(env);
  } else {
    if (!repoRoot) return { ok: false, error: 'repoRoot is required for project scope' };
    const loaded = loadConfig(repoRoot);
    if (!loaded.exists) {
      return { ok: false, error: 'Project is not initialized (.rules/config.json missing).' };
    }
    if (loaded.needsMigration) {
      return {
        ok: false,
        scope: 'project',
        hubEnabled: true,
        inSync: false,
        errors: ['Project config requires v3 migration. Run "rulebook config migrate --apply".'],
      };
    }
    subs = loaded.config.hubs || [];
    targetRulesRoot = rulesDir(repoRoot);
    lockFile = hubLockPath(repoRoot);
  }

  const enabledSubs = subs.filter((s) => s && s.enabled !== false);
  const prevLock = readHubLockAt(lockFile);
  const prevFilesMap = prevLock?.files && typeof prevLock.files === 'object' ? prevLock.files : {};

  // If no hubs are enabled now, still prune any previously locked hub files cleanly!
  let graph;
  if (enabledSubs.length === 0) {
    if (Object.keys(prevFilesMap).length === 0 && !prevLock) {
      return {
        ok: true,
        scope,
        hubEnabled: false,
        inSync: true,
        resolvedOrder: [],
        hubs: {},
        message: 'No centralized hub subscriptions configured.',
        added: [],
        updated: [],
        unchanged: [],
        pruned: [],
        conflicts: [],
        warnings: [],
      };
    }
    graph = { ok: true, errors: [], warnings: [], resolvedOrder: [], nodes: new Map(), desiredFiles: new Map() };
  } else {
    graph = resolveHubGraph({
      subscriptions: enabledSubs,
      repoRoot: isGlobal ? null : repoRoot,
      allowGlobalLockedExcludes: !isGlobal,
      fetch,
      env,
    });
  }

  if (!graph.ok) {
    return {
      ok: false,
      scope,
      hubEnabled: true,
      inSync: false,
      resolvedOrder: graph.resolvedOrder,
      errors: graph.errors,
      warnings: graph.warnings,
      added: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  const desiredFiles = graph.desiredFiles;
  const added = [];
  const updated = [];
  const unchanged = [];
  const pruned = [];
  const conflicts = [];
  const lockedTampered = [];

  for (const [matRel, item] of desiredFiles.entries()) {
    const abs = resolveInside(targetRulesRoot, matRel);
    if (!fs.existsSync(abs)) {
      added.push(matRel);
      continue;
    }
    const existing = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    const existingSha = sha256(existing);
    if (existingSha === item.sha) {
      unchanged.push(matRel);
      continue;
    }
    const prevEntry = prevFilesMap[matRel];
    const lockedSha = prevEntry?.sha256;
    if (lockedSha && existingSha !== lockedSha) {
      if (item.locked || prevEntry?.locked) {
        const msg = `${matRel}: locked hub rule was modified locally (marked locked: true in hub "${item.originHub}"; pass --force to restore from hub)`;
        lockedTampered.push(msg);
        if (!force) {
          conflicts.push(msg);
          continue;
        }
      } else if (!force) {
        conflicts.push(
          `${matRel}: pulled hub rule was edited locally (push upstream via hub_store or move customization into a local override rule with "overrides: ${matRel}", or pass --force)`,
        );
        continue;
      }
    }
    updated.push(matRel);
  }

  // Prune previously locked files that are no longer subscribed/inherited
  for (const oldMatRel of Object.keys(prevFilesMap)) {
    if (desiredFiles.has(oldMatRel)) continue;
    const abs = resolveInside(targetRulesRoot, oldMatRel);
    if (!fs.existsSync(abs)) continue;
    const existingSha = sha256(fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'));
    const lockedSha = prevFilesMap[oldMatRel]?.sha256;
    if (lockedSha && existingSha !== lockedSha && !force) {
      conflicts.push(
        `${oldMatRel}: unsubscribed hub rule has local edits (refusing to delete without --force)`,
      );
      continue;
    }
    pruned.push(oldMatRel);
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      scope,
      hubEnabled: enabledSubs.length > 0,
      resolvedOrder: graph.resolvedOrder,
      inSync: false,
      errors: conflicts,
      warnings: graph.warnings,
      lockedTampered,
      added,
      updated,
      unchanged,
      pruned,
      conflicts,
    };
  }

  const nextFilesRecord = {};
  for (const matRel of [...desiredFiles.keys()].sort()) {
    const item = desiredFiles.get(matRel);
    nextFilesRecord[matRel] = {
      hub: item.originHub,
      source: item.kind === 'policy' ? `policies/${item.hubRel}` : `rules/${item.hubRel}`,
      kind: item.kind || 'rule',
      sha256: item.sha,
      locked: Boolean(item.locked),
      viaHubs: [...item.viaHubs].sort(),
    };
  }

  const nextHubsRecord = {};
  const nextHubsReport = {};
  for (const name of graph.resolvedOrder) {
    const node = graph.nodes.get(name);
    const portableEntry = {
      direct: Boolean(node.direct),
      via: [...node.via].sort(),
      parents: [...node.parents],
      ...(node.remote ? { remote: node.remote } : {}),
      ...(node.ref ? { ref: node.ref } : {}),
      commit: node.commit ?? null,
      packs: [...node.requestedPacks].sort(),
      requiredPacks: [...node.requiredPacks].sort(),
      include: [...node.requestedInclude].sort(),
      exclude: [...node.requestedExclude].sort(),
    };
    nextHubsRecord[name] = portableEntry;
    nextHubsReport[name] = {
      ...portableEntry,
      sourceType: node.sourceType,
      transport: node.transport || (node.sourceType === 'local' ? 'local' : 'git'),
    };
  }

  const filesChanged = added.length > 0 || updated.length > 0 || pruned.length > 0;
  // A hub commit that changes none of this scope's files is not a change: the lock keeps the
  // commit its files came from, so a hub edit elsewhere never dirties this repository.
  const withoutCommits = (hubsRecord) =>
    Object.fromEntries(
      Object.entries(hubsRecord || {}).map(([hubName, entry]) => {
        const { commit: _commit, ...rest } = entry || {};
        return [hubName, rest];
      }),
    );
  const hubCommitsAhead = {};
  for (const [hubName, entry] of Object.entries(nextHubsRecord)) {
    const lockedCommit = prevLock?.hubs?.[hubName]?.commit ?? null;
    if (lockedCommit && entry.commit && lockedCommit !== entry.commit) {
      hubCommitsAhead[hubName] = { locked: lockedCommit, current: entry.commit };
    }
  }
  const lockShapeChanged =
    !prevLock ||
    prevLock.version !== HUB_LOCK_VERSION ||
    JSON.stringify(prevLock.resolvedOrder || []) !== JSON.stringify(graph.resolvedOrder) ||
    JSON.stringify(withoutCommits(prevLock.hubs)) !== JSON.stringify(withoutCommits(nextHubsRecord)) ||
    JSON.stringify(prevFilesMap) !== JSON.stringify(nextFilesRecord);
  const lockChanged = filesChanged || lockShapeChanged;

  // When nothing but hub commits moved, keep the pinned commits exactly as they were.
  const lockHubsRecord = lockChanged
    ? nextHubsRecord
    : Object.fromEntries(
        Object.entries(nextHubsRecord).map(([hubName, entry]) => [
          hubName,
          { ...entry, commit: prevLock?.hubs?.[hubName]?.commit ?? entry.commit },
        ]),
      );

  const nextLock = {
    version: HUB_LOCK_VERSION,
    resolvedOrder: graph.resolvedOrder,
    pulledAt: lockChanged ? new Date().toISOString() : prevLock.pulledAt,
    hubs: lockHubsRecord,
    files: nextFilesRecord,
  };

  let syncResult = null;
  if (!check) {
    for (const matRel of [...added, ...updated]) {
      const abs = resolveInside(targetRulesRoot, matRel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, desiredFiles.get(matRel).content, 'utf8');
    }
    for (const oldMatRel of pruned) {
      const abs = resolveInside(targetRulesRoot, oldMatRel);
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        removeEmptyParentDirs(path.dirname(abs), [targetRulesRoot]);
      }
    }
    if (enabledSubs.length === 0 && Object.keys(nextFilesRecord).length === 0) {
      if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
    } else if (lockChanged) {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, `${JSON.stringify(nextLock, null, 2)}\n`, 'utf8');
    }
    syncResult = isGlobal
      ? syncGlobal({ check: false, force, env })
      : applySync(repoRoot, { check: false, force });
  }

  return {
    ok: check ? !filesChanged && !lockChanged : Boolean(syncResult?.ok ?? true),
    scope,
    hubEnabled: enabledSubs.length > 0,
    hubName: graph.resolvedOrder.at(-1) ?? null,
    resolvedOrder: graph.resolvedOrder,
    hubs: nextHubsReport,
    inSync: !filesChanged && !lockChanged,
    filesChanged,
    lockChanged,
    hubCommitsAhead,
    check,
    added,
    updated,
    unchanged,
    pruned,
    conflicts: [],
    warnings: [...graph.warnings, ...(syncResult?.warnings ?? [])],
    errors: syncResult && !syncResult.ok ? syncResult.errors : [],
    sync: syncResult,
  };
}

// Effective-rule provenance, hub DAG, override chain, and per-origin budget inspection.
export function explainRules({
  repoRoot = null,
  scope = 'project',
  ruleFilter = null,
  env = process.env,
} = {}) {
  const isGlobal = scope === 'global';
  const plan = isGlobal ? planGlobalProjections(env) : planProjections(path.resolve(repoRoot));
  const lock = plan.lock;
  const budgets = isGlobal ? plan.config.global.budgets : plan.config.budgets;
  const filterNorm = ruleFilter ? String(ruleFilter).trim().toLowerCase() : null;

  const matchesFilter = (rule) => {
    if (!filterNorm) return true;
    return (
      rule.relPath.toLowerCase().includes(filterNorm) ||
      rule.sourcePath.toLowerCase().includes(filterNorm) ||
      rule.slug.toLowerCase().includes(filterNorm) ||
      (rule.explicitId && rule.explicitId.toLowerCase().includes(filterNorm)) ||
      (rule.originHub && rule.originHub.toLowerCase().includes(filterNorm))
    );
  };

  const effectiveRules = plan.validRules
    .filter(matchesFilter)
    .map((r) => ({
      relPath: r.relPath,
      sourcePath: r.sourcePath,
      slug: r.slug,
      explicitId: r.explicitId,
      originHub: r.originHub,
      layerRank: Number.isFinite(r.layerRank) ? r.layerRank : 'local',
      viaHubs: r.viaHubs,
      locked: r.locked,
      mode: r.frontmatter.mode,
      description: r.frontmatter.description ?? '',
      paths: r.frontmatter.paths ?? [],
      priority: r.frontmatter.priority ?? 50,
      bytes: r.bytes,
      lines: r.lines,
      projections: plan.ruleProjections.get(r.relPath) ?? [],
      overriddenRules: r.overriddenRules,
    }));

  const agentsMdContent = isGlobal
    ? (plan.projections.get(path.join(plan.harnessHomes.antigravity, 'AGENTS.md'))?.content ?? '')
    : (plan.projections.get('AGENTS.md')?.content ?? '');
  const agentsMdBytes = Buffer.byteLength(agentsMdContent, 'utf8');
  const agentsMdLines = agentsMdContent ? agentsMdContent.split(/\r?\n/).length : 0;

  return {
    ok: plan.errors.length === 0,
    scope,
    ...(isGlobal ? { globalHome: plan.globalHome } : { repoRoot: path.resolve(repoRoot) }),
    configVersion: plan.config.version,
    needsMigration: Boolean(plan.needsMigration),
    resolvedHubOrder: plan.resolvedHubOrder,
    subscribedHubs: isGlobal ? plan.config.global.hubs : plan.config.hubs,
    hubGraph: lock?.hubs ?? {},
    effectiveRuleCount: effectiveRules.length,
    effectiveRules,
    overrides: plan.overrides,
    lockedViolations: plan.lockedViolations,
    budgetByOrigin: plan.budgetByOrigin,
    budgetSummary: {
      agentsMdBytes,
      agentsMdLines,
      agentsMdEstimatedTokens: Math.ceil(agentsMdBytes / 4),
      caps: {
        antigravityPerFileBytes: budgets.agentsMdMaxBytes,
        codexCombinedBytes: budgets.codexCombinedMaxBytes,
        claudeRecommendedLines: budgets.claudeRecommendedLines,
        antigravityAlwaysTokens: budgets.antigravityAlwaysMaxTokens,
      },
    },
    errors: plan.errors,
    warnings: plan.warnings,
  };
}

// Unified status snapshot across global installation, active project, and registered hubs.
export function getRulebookStatus(repoRoot = null, env = process.env) {
  const globalHome = resolveGlobalHome(env);
  const globalLoaded = loadGlobalConfig(env);
  const globalInstalled = Boolean(globalLoaded.config.global.installed);
  const globalRules = loadCanonicalRulesFromDir(globalRulesDir(env), globalRulesDir(env));
  const globalSync = globalInstalled && !globalLoaded.needsMigration ? syncGlobal({ check: true, env }) : null;
  const globalEnabledHubs = (globalLoaded.config.global.hubs || []).filter((h) => h.enabled !== false);
  const globalHubCheck = globalInstalled && !globalLoaded.needsMigration && globalEnabledHubs.length > 0
    ? pullHubRules({ scope: 'global', check: true, env })
    : null;
  const globalLock = readHubLockAt(globalHubLockPath(env));

  let project = null;
  if (repoRoot) {
    const absRepo = path.resolve(repoRoot);
    const projLoaded = loadConfig(absRepo);
    const projRules = loadCanonicalRules(absRepo);
    const projSync = projLoaded.exists && !projLoaded.needsMigration ? applySync(absRepo, { check: true }) : null;
    const projEnabledHubs = (projLoaded.config.hubs || []).filter((h) => h.enabled !== false);
    const projHubCheck = projLoaded.exists && !projLoaded.needsMigration && projEnabledHubs.length > 0
      ? pullHubRules({ repoRoot: absRepo, scope: 'project', check: true, env })
      : null;
    const projLock = readHubLockAt(hubLockPath(absRepo));

    if (projLoaded.exists && projLoaded.config.initialized !== false) {
      recordWorkspace(absRepo, { env });
    }

    project = {
      repoRoot: absRepo,
      configPath: configPath(absRepo),
      configVersion: projLoaded.config.version,
      needsMigration: projLoaded.needsMigration,
      initialized: projLoaded.exists && projLoaded.config.initialized !== false,
      initializedAt: projLoaded.config.initializedAt ?? null,
      pluginVersion: projLoaded.config.pluginVersion ?? null,
      harnesses: projLoaded.config.harnesses,
      agentsMdMode: projLoaded.config.agentsMdMode,
      ruleCount: projRules.length,
      localRuleCount: projRules.filter((r) => !isHubRuleRelPath(r.relPath)).length,
      hubRuleCount: projRules.filter((r) => isHubRuleRelPath(r.relPath)).length,
      inSync: projSync ? projSync.inSync : false,
      hubs: projLoaded.config.hubs ?? [],
      resolvedHubOrder: projHubCheck?.resolvedOrder ?? projLock?.resolvedOrder ?? [],
      hubInSync: projHubCheck ? projHubCheck.inSync : null,
      hubError: projHubCheck && !projHubCheck.ok && projHubCheck.errors ? projHubCheck.errors[0] : null,
      // Hub settings that differ from the streaming standard (see "rulebook hub doctor").
      hubSources: projLoaded.exists ? auditHubSourceConfig({ repoRoot: absRepo, env }) : null,
    };
  }

  const spiGlobal = detectActiveHarnesses({ scope: 'global', env });
  const spiProject = repoRoot ? detectActiveHarnesses({ scope: 'project', repoRoot, env }) : null;

  return {
    ok: true,
    pluginVersion: PLUGIN_VERSION,
    hubSourcePolicy: resolveHubSourcePolicy(env),
    hubSync: resolveHubSyncSettings(env),
    pluginRoot: PLUGIN_ROOT,
    spi: {
      harnessDiscovery: {
        contract: spiGlobal.contract,
        provider: spiGlobal.provider,
        tier: spiGlobal.tier,
        transport: spiGlobal.transport,
        providerAvailable: spiGlobal.providerAvailable,
        updatedAt: spiGlobal.updatedAt,
        globalDetected: spiGlobal.harnesses,
        projectDetected: spiProject ? spiProject.harnesses : null,
        candidates: spiGlobal.candidates,
      },
    },
    global: {
      home: globalHome,
      configPath: globalConfigPath(env),
      configVersion: globalLoaded.config.version,
      needsMigration: globalLoaded.needsMigration,
      initialized: globalLoaded.config.initialized,
      installed: globalInstalled,
      initializedAt: globalLoaded.config.global.initializedAt ?? null,
      harnesses: globalLoaded.config.global.harnesses,
      rootFileMode: globalLoaded.config.global.rootFileMode,
      ruleCount: globalRules.length,
      inSync: globalSync ? globalSync.inSync : false,
      hubs: globalLoaded.config.global.hubs ?? [],
      resolvedHubOrder: globalHubCheck?.resolvedOrder ?? globalLock?.resolvedOrder ?? [],
      hubInSync: globalHubCheck ? globalHubCheck.inSync : null,
      hubError: globalHubCheck && !globalHubCheck.ok && globalHubCheck.errors ? globalHubCheck.errors[0] : null,
      lastNotice: readLastNotice({ scope: 'global', env }),
    },
    project: project
      ? {
          ...project,
          lastNotice: readLastNotice({ scope: 'project', repoRoot, env }),
        }
      : null,
    hubs: listHubs(env),
  };
}
