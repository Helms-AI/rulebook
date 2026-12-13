// Repository & global config (v3), canonical rule discovery, v2->v3 config migration, and safe path utilities.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter, VALID_HARNESSES } from './frontmatter.mjs';
import { resolveHarnessHomesFromSpi } from './spi-discovery.mjs';

export const RULES_DIR_NAME = '.rules';
export const CONFIG_FILE_NAME = 'config.json';
export const LOCAL_CONFIG_FILE_NAME = 'local.json';
export const MANIFEST_FILE_NAME = '.manifest.json';
export const HUB_LOCK_FILE_NAME = 'hub-lock.json';
export const HUB_SUBDIR_NAME = 'hub';
export const POLICIES_SUBDIR_NAME = 'policies';
export const BACKUPS_SUBDIR_NAME = '.backups';
export const LAST_NOTICE_FILE_NAME = '.last-notice.json';
export const REGISTRY_FILE_NAME = 'registry.json';
export const NUDGE_STATE_FILE_NAME = '.nudge-state.json';
export const CONFIG_VERSION = 3;
export const HUB_LOCK_VERSION = 2;

export const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.3.0';
  } catch {
    return '0.3.0';
  }
})();

export const DEFAULT_BUDGETS = Object.freeze({
  agentsMdMaxBytes: 24000,
  codexCombinedMaxBytes: 32768,
  claudeRecommendedLines: 200,
  antigravityRuleMaxBytes: 24000,
  antigravityAlwaysMaxTokens: 20000,
});

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  initialized: true,
  scope: 'project',
  harnesses: ['claude', 'codex', 'antigravity'],
  agentsMdMode: 'generated', // 'generated' | 'managed-section'
  claudeShim: 'root', // 'root' | 'rules' (project only)
  claudeOnDemand: 'skill', // 'skill' | 'index-only'
  claudeManual: 'skill', // 'skill' | 'index-only'
  codexIndex: true,
  budgets: DEFAULT_BUDGETS,
  hubs: [],
});

export const DEFAULT_AUTO_INIT = Object.freeze({
  enabled: true,
  global: true,
  project: true,
  autoAbsorb: true,
  optimizeHints: true,
  excludePaths: [],
  allowedOrgs: [],
});

export const DEFAULT_GLOBAL_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  initialized: false,
  defaultHarnesses: ['claude', 'codex', 'antigravity'],
  autoInit: DEFAULT_AUTO_INIT,
  global: {
    installed: false,
    harnesses: ['claude', 'codex', 'antigravity'],
    rootFileMode: 'managed-section', // 'managed-section' | 'generated'
    claudeOnDemand: 'skill',
    claudeManual: 'skill',
    codexIndex: true,
    budgets: DEFAULT_BUDGETS,
    hubs: [],
  },
  hubs: {},
  defaultHub: null,
});

export function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

export function isHubRuleRelPath(relPath) {
  return toPosix(relPath).startsWith(`${HUB_SUBDIR_NAME}/`);
}

export function extractHubNameFromRelPath(relPath) {
  const posix = toPosix(relPath);
  if (!posix.startsWith(`${HUB_SUBDIR_NAME}/`)) return null;
  const rest = posix.slice(HUB_SUBDIR_NAME.length + 1);
  const slash = rest.indexOf('/');
  return slash === -1 ? null : rest.slice(0, slash);
}

// Normalize an `overrides:` frontmatter target from either project form ("hub/<hub>/<rel>" or ".rules/hub/<hub>/<rel>")
// or child-hub form ("<hub>/<rel>") into canonical materialized relPath ("hub/<hub>/<rel>").
export function normalizeOverrideTarget(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return null;
  let cleaned = toPosix(rawTarget.trim()).replace(/^\/+/, '');
  if (cleaned.startsWith(`${RULES_DIR_NAME}/`)) {
    cleaned = cleaned.slice(RULES_DIR_NAME.length + 1);
  }
  if (!cleaned.startsWith(`${HUB_SUBDIR_NAME}/`)) {
    // Child-hub shorthand: "<hubName>/<relPath>" (optional "rules/" after hubName stripped)
    const slash = cleaned.indexOf('/');
    if (slash > 0) {
      const hubPart = cleaned.slice(0, slash);
      const rest = cleaned.slice(slash + 1).replace(/^rules\//, '');
      cleaned = `${HUB_SUBDIR_NAME}/${hubPart}/${rest}`;
    } else {
      cleaned = `${HUB_SUBDIR_NAME}/${cleaned}`;
    }
  } else {
    // Strip accidental "rules/" after hub/<name>/
    const afterHub = cleaned.slice(HUB_SUBDIR_NAME.length + 1);
    const slash = afterHub.indexOf('/');
    if (slash > 0) {
      const hubPart = afterHub.slice(0, slash);
      const rest = afterHub.slice(slash + 1).replace(/^rules\//, '');
      cleaned = `${HUB_SUBDIR_NAME}/${hubPart}/${rest}`;
    }
  }
  if (!cleaned.endsWith('.md')) cleaned += '.md';
  return cleaned;
}

// Resolve a relative path safely inside a base root (prevents path traversal).
export function resolveInside(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path "${relPath}" escapes root "${resolvedBase}"`);
  }
  return resolvedTarget;
}

// Find the repository root from a starting directory (nearest ancestor with `.rules` or `.git`, else startDir).
export function resolveRepoRoot(startDir = process.cwd()) {
  const absStart = path.resolve(startDir);
  let cur = absStart;
  for (;;) {
    if (fs.existsSync(path.join(cur, RULES_DIR_NAME, CONFIG_FILE_NAME))) return cur;
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return absStart;
    cur = parent;
  }
}

export function rulesDir(repoRoot) {
  return path.join(path.resolve(repoRoot), RULES_DIR_NAME);
}

export function configPath(repoRoot) {
  return path.join(rulesDir(repoRoot), CONFIG_FILE_NAME);
}

export function localConfigPath(repoRoot) {
  return path.join(rulesDir(repoRoot), LOCAL_CONFIG_FILE_NAME);
}

export function manifestPath(repoRoot) {
  return path.join(rulesDir(repoRoot), MANIFEST_FILE_NAME);
}

export function hubLockPath(repoRoot) {
  return path.join(rulesDir(repoRoot), HUB_LOCK_FILE_NAME);
}

export function policiesDir(repoRoot) {
  return path.join(rulesDir(repoRoot), POLICIES_SUBDIR_NAME);
}

export function backupsDir(repoRoot) {
  return path.join(rulesDir(repoRoot), BACKUPS_SUBDIR_NAME);
}

export function lastNoticePath(repoRoot) {
  return path.join(rulesDir(repoRoot), LAST_NOTICE_FILE_NAME);
}

export function isInitialized(repoRoot) {
  return fs.existsSync(configPath(repoRoot));
}

// Global home & harness directories (respecting env overrides for portability & isolated tests).
export function resolveGlobalHome(env = process.env) {
  if (env.RULEBOOK_HOME) return path.resolve(env.RULEBOOK_HOME);
  if (env.XDG_CONFIG_HOME) return path.join(path.resolve(env.XDG_CONFIG_HOME), 'rulebook');
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(path.resolve(home), '.config', 'rulebook');
}

export function globalConfigPath(env = process.env) {
  return path.join(resolveGlobalHome(env), CONFIG_FILE_NAME);
}

export function globalRulesDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'rules');
}

export function globalManifestPath(env = process.env) {
  return path.join(resolveGlobalHome(env), MANIFEST_FILE_NAME);
}

export function globalHubLockPath(env = process.env) {
  return path.join(resolveGlobalHome(env), HUB_LOCK_FILE_NAME);
}

export function globalCacheDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'cache');
}

export function globalPoliciesDir(env = process.env) {
  return path.join(resolveGlobalHome(env), POLICIES_SUBDIR_NAME);
}

export function globalBackupsDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'backups');
}

export function globalLastNoticePath(env = process.env) {
  return path.join(resolveGlobalHome(env), 'last-notice.json');
}

export function globalRegistryPath(env = process.env) {
  return path.join(resolveGlobalHome(env), REGISTRY_FILE_NAME);
}

export function globalNudgeStatePath(env = process.env) {
  return path.join(resolveGlobalHome(env), NUDGE_STATE_FILE_NAME);
}

export function resolveHarnessHomes(env = process.env) {
  // Guard with typeof so standalone `.rules/sync.mjs` (which strips imports) still evaluates safely.
  if (typeof resolveHarnessHomesFromSpi === 'function') {
    const res = resolveHarnessHomesFromSpi({ env });
    return {
      claude: res.claude,
      codex: res.codex,
      antigravity: res.antigravity,
      cursor: res.cursor,
      copilot: res.copilot,
      windsurf: res.windsurf,
    };
  }
  const home = path.resolve(env.HOME || env.USERPROFILE || os.homedir());
  return {
    claude: env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude'),
    codex: env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex'),
    antigravity: env.GEMINI_CONFIG_DIR
      ? path.resolve(env.GEMINI_CONFIG_DIR)
      : path.join(home, '.gemini', 'config'),
    cursor: env.CURSOR_CONFIG_DIR ? path.resolve(env.CURSOR_CONFIG_DIR) : path.join(home, '.cursor'),
    copilot: env.COPILOT_CONFIG_DIR ? path.resolve(env.COPILOT_CONFIG_DIR) : path.join(home, '.copilot'),
    windsurf: env.WINDSURF_CONFIG_DIR
      ? path.resolve(env.WINDSURF_CONFIG_DIR)
      : path.join(home, '.codeium', 'windsurf'),
  };
}

export function normalizeHubSubscription(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const sub = {
    enabled: raw.enabled !== false,
  };
  if (raw.name) sub.name = String(raw.name);
  if (raw.remote) sub.remote = String(raw.remote);
  if (raw.path) sub.path = String(raw.path);
  if (raw.ref) sub.ref = String(raw.ref);
  if (raw.transport) sub.transport = String(raw.transport);
  sub.packs = Array.isArray(raw.packs) ? [...new Set(raw.packs.map(String))] : [];
  sub.include = Array.isArray(raw.include)
    ? [...new Set(raw.include.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
    : [];
  sub.exclude = Array.isArray(raw.exclude)
    ? [...new Set(raw.exclude.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
    : [];
  return sub;
}

export function normalizeHubSubscriptions(rawHubs) {
  if (!Array.isArray(rawHubs)) return [];
  return rawHubs
    .map((entry) => normalizeHubSubscription(entry))
    .filter(Boolean);
}

export function normalizeConfig(raw = {}) {
  const cleanRaw = { ...raw };
  delete cleanRaw.hub; // v3 uses hubs[] only; legacy raw.hub is checked during validation
  const merged = {
    ...DEFAULT_CONFIG,
    ...cleanRaw,
    version: raw.version ?? CONFIG_VERSION,
    initialized: raw.initialized !== false,
    scope: raw.scope || 'project',
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(raw.budgets && typeof raw.budgets === 'object' ? raw.budgets : {}),
    },
    hubs: normalizeHubSubscriptions(raw.hubs),
  };
  return merged;
}

export function validateConfig(cfg, raw = null, supported = VALID_HARNESSES) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') {
    return ['Config must be a JSON object'];
  }
  const source = raw && typeof raw === 'object' ? raw : cfg;

  if (cfg.version !== CONFIG_VERSION) {
    errors.push(
      `Unsupported config version "${cfg.version}" (rulebook v3 requires version ${CONFIG_VERSION} with "hubs: [...]"). Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).`,
    );
  }
  if (source.hub !== undefined) {
    errors.push(
      'Legacy singular "hub" field is not supported in config v3 (replaced by ordered "hubs: [...]"). Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).',
    );
  }
  if (!Array.isArray(cfg.harnesses) || cfg.harnesses.length === 0) {
    errors.push(`"harnesses" must be a non-empty array of: ${supported.join(', ')}`);
  } else {
    for (const h of cfg.harnesses) {
      if (!supported.includes(h)) {
        errors.push(`Unsupported harness "${h}" in config.json`);
      }
    }
  }
  if (!['generated', 'managed-section'].includes(cfg.agentsMdMode)) {
    errors.push(`Invalid agentsMdMode "${cfg.agentsMdMode}" (expected "generated" or "managed-section")`);
  }
  if (!['root', 'rules'].includes(cfg.claudeShim)) {
    errors.push('Invalid claudeShim (expected "root" or "rules")');
  }
  if (source.claudeShim !== undefined && cfg.scope !== 'project') {
    errors.push('claudeShim is a project-only option');
  }
  if (!['skill', 'index-only'].includes(cfg.claudeOnDemand)) {
    errors.push(`Invalid claudeOnDemand "${cfg.claudeOnDemand}" (expected "skill" or "index-only")`);
  }
  if (!['skill', 'index-only'].includes(cfg.claudeManual)) {
    errors.push(`Invalid claudeManual "${cfg.claudeManual}" (expected "skill" or "index-only")`);
  }
  if (typeof cfg.codexIndex !== 'boolean') {
    errors.push('"codexIndex" must be a boolean');
  }
  if (source.hubs !== undefined && !Array.isArray(source.hubs)) {
    errors.push('"hubs" must be an array of hub subscription objects');
  } else if (Array.isArray(cfg.hubs)) {
    const seenNames = new Set();
    for (let i = 0; i < cfg.hubs.length; i += 1) {
      const sub = cfg.hubs[i];
      if (!sub || typeof sub !== 'object') {
        errors.push(`"hubs[${i}]" must be an object`);
        continue;
      }
      if (sub.enabled !== false && !sub.name && !sub.path && !sub.remote) {
        errors.push(`"hubs[${i}]" requires at least one of "name", "path", or "remote"`);
      }
      if (sub.name) {
        if (seenNames.has(sub.name)) {
          errors.push(`Duplicate hub subscription "${sub.name}" in "hubs[]"`);
        }
        seenNames.add(sub.name);
      }
    }
  }
  return errors;
}

export function loadConfig(repoRoot, supported = VALID_HARNESSES) {
  const file = configPath(repoRoot);
  if (!fs.existsSync(file)) {
    return { exists: false, config: normalizeConfig({ initialized: false }), raw: null, needsMigration: false, errors: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const config = normalizeConfig(parsed);
    const errors = validateConfig(config, parsed, supported);
    const needsMigration = parsed.version !== CONFIG_VERSION || parsed.hub !== undefined;
    return { exists: true, config, raw: parsed, needsMigration, errors };
  } catch (err) {
    return {
      exists: true,
      config: normalizeConfig({ initialized: false }),
      raw: null,
      needsMigration: false,
      errors: [`Failed to parse ${RULES_DIR_NAME}/${CONFIG_FILE_NAME}: ${err.message}`],
    };
  }
}

export function saveProjectConfig(repoRoot, cfg) {
  const file = configPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeConfig({ ...cfg, version: CONFIG_VERSION });
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
}

export function ensureRulesGitignore(repoRoot) {
  const giFile = path.join(rulesDir(repoRoot), '.gitignore');
  const required = [LOCAL_CONFIG_FILE_NAME, `${BACKUPS_SUBDIR_NAME}/`, LAST_NOTICE_FILE_NAME];
  if (!fs.existsSync(giFile)) {
    fs.mkdirSync(path.dirname(giFile), { recursive: true });
    fs.writeFileSync(giFile, `${required.join('\n')}\n`, 'utf8');
    return true;
  }
  const existing = fs.readFileSync(giFile, 'utf8');
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  const missing = required.filter((entry) => !lines.includes(entry));
  if (missing.length > 0) {
    const next = `${existing.trimEnd()}\n${missing.join('\n')}\n`;
    fs.writeFileSync(giFile, next, 'utf8');
    return true;
  }
  return false;
}

export function loadProjectLocalConfig(repoRoot) {
  const file = localConfigPath(repoRoot);
  if (!fs.existsSync(file)) return { exists: false, data: { hubLocalPaths: {} } };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    const hubLocalPaths = raw.hubLocalPaths && typeof raw.hubLocalPaths === 'object' ? { ...raw.hubLocalPaths } : {};
    return {
      exists: true,
      data: {
        ...raw,
        hubLocalPaths,
      },
    };
  } catch {
    return { exists: true, data: { hubLocalPaths: {} } };
  }
}

export function saveProjectLocalConfig(repoRoot, data) {
  ensureRulesGitignore(repoRoot);
  const file = localConfigPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = { ...data };
  delete clean.hubLocalPath; // v3 uses hubLocalPaths map
  fs.writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
}

export function normalizeGlobalConfig(raw = {}, supported = VALID_HARNESSES) {
  const rawGlobal = raw.global && typeof raw.global === 'object' ? raw.global : {};
  const cleanGlobal = { ...rawGlobal };
  delete cleanGlobal.hub;
  const globalSection = {
    ...DEFAULT_GLOBAL_CONFIG.global,
    ...cleanGlobal,
    harnesses:
      cleanGlobal.harnesses === 'auto'
        ? 'auto'
        : Array.isArray(cleanGlobal.harnesses)
          ? cleanGlobal.harnesses.filter((h) => supported.includes(h))
          : [...DEFAULT_GLOBAL_CONFIG.global.harnesses],
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(rawGlobal.budgets && typeof rawGlobal.budgets === 'object' ? rawGlobal.budgets : {}),
    },
    hubs: normalizeHubSubscriptions(rawGlobal.hubs),
  };
  const rawAuto = raw.autoInit && typeof raw.autoInit === 'object' ? raw.autoInit : {};
  const autoInit = {
    enabled: rawAuto.enabled !== false,
    global: rawAuto.global !== false,
    project: rawAuto.project !== false,
    autoAbsorb: rawAuto.autoAbsorb !== false,
    optimizeHints: rawAuto.optimizeHints !== false,
    excludePaths: Array.isArray(rawAuto.excludePaths) ? rawAuto.excludePaths.map(String) : [],
    allowedOrgs: Array.isArray(rawAuto.allowedOrgs) ? rawAuto.allowedOrgs.map(String) : [],
  };
  return {
    version: raw.version ?? CONFIG_VERSION,
    initialized: Boolean(raw.initialized),
    ...(raw.initializedAt ? { initializedAt: raw.initializedAt } : {}),
    ...(raw.pluginVersion ? { pluginVersion: raw.pluginVersion } : {}),
    defaultHarnesses: Array.isArray(raw.defaultHarnesses)
      ? raw.defaultHarnesses.filter((h) => VALID_HARNESSES.includes(h))
      : [...DEFAULT_GLOBAL_CONFIG.defaultHarnesses],
    autoInit,
    global: globalSection,
    hubs: raw.hubs && typeof raw.hubs === 'object' && !Array.isArray(raw.hubs) ? { ...raw.hubs } : {},
    defaultHub: raw.defaultHub ?? null,
  };
}

export function validateGlobalConfig(cfg, raw = null) {
  const errors = [];
  const source = raw && typeof raw === 'object' ? raw : cfg;
  if (source?.claudeShim !== undefined || source?.global?.claudeShim !== undefined) {
    errors.push('claudeShim is a project-only option');
  }
  if (cfg.version !== CONFIG_VERSION) {
    errors.push(
      `Unsupported global config version "${cfg.version}" (rulebook v3 requires version ${CONFIG_VERSION} with "global.hubs: [...]"). Run "rulebook config migrate --global --apply" (or MCP tool rules_migrate_config with scope="global").`,
    );
  }
  if (source?.global?.hub !== undefined) {
    errors.push(
      'Legacy singular "global.hub" field is not supported in config v3 (replaced by "global.hubs: [...]"). Run "rulebook config migrate --global --apply".',
    );
  }
  if (source?.global?.hubs !== undefined && !Array.isArray(source.global.hubs)) {
    errors.push('"global.hubs" must be an array of hub subscription objects');
  } else if (Array.isArray(cfg.global?.hubs)) {
    const seenNames = new Set();
    for (let i = 0; i < cfg.global.hubs.length; i += 1) {
      const sub = cfg.global.hubs[i];
      if (!sub || typeof sub !== 'object') {
        errors.push(`"global.hubs[${i}]" must be an object`);
        continue;
      }
      if (sub.enabled !== false && !sub.name && !sub.path && !sub.remote) {
        errors.push(`"global.hubs[${i}]" requires at least one of "name", "path", or "remote"`);
      }
      if (sub.name) {
        if (seenNames.has(sub.name)) {
          errors.push(`Duplicate hub subscription "${sub.name}" in "global.hubs[]"`);
        }
        seenNames.add(sub.name);
      }
    }
  }
  return errors;
}

export function loadGlobalConfig(env = process.env, supported = VALID_HARNESSES) {
  const file = globalConfigPath(env);
  if (!fs.existsSync(file)) {
    return { exists: false, path: file, config: normalizeGlobalConfig({}), raw: null, needsMigration: false, errors: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const config = normalizeGlobalConfig(parsed, supported);
    const errors = validateGlobalConfig(config, parsed);
    const needsMigration = parsed.version !== CONFIG_VERSION || parsed.global?.hub !== undefined;
    return { exists: true, path: file, config, raw: parsed, needsMigration, errors };
  } catch (err) {
    return {
      exists: true,
      path: file,
      config: normalizeGlobalConfig({}),
      raw: null,
      needsMigration: false,
      errors: [`Failed to parse ${file}: ${err.message}`],
    };
  }
}

export function saveGlobalConfig(cfg, env = process.env) {
  const file = globalConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeGlobalConfig({ ...cfg, version: CONFIG_VERSION });
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return file;
}

// Convert a canonical relative path (e.g. "frontend/react.md") to a flat, collision-free slug
// ("frontend--react") safe for Antigravity flat `.agents/rules/<slug>.md` and Claude skills.
export function slugFromRelPath(relPath) {
  const posix = toPosix(relPath).replace(/\.md$/i, '');
  const parts = posix
    .split('/')
    .filter(Boolean)
    .map((seg) =>
      seg
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, ''),
    )
    .filter(Boolean);
  return parts.join('--');
}

// Normalize a user-provided rule name or relative path into a safe `.rules/`-relative `.md` path.
export function normalizeRuleRelPath(nameOrPath) {
  if (typeof nameOrPath !== 'string' || !nameOrPath.trim()) {
    throw new Error('Rule name must be a non-empty string');
  }
  let cleaned = toPosix(nameOrPath.trim()).replace(/^\/+/, '');
  if (cleaned.startsWith(`${RULES_DIR_NAME}/`)) {
    cleaned = cleaned.slice(RULES_DIR_NAME.length + 1);
  }
  if (!cleaned.endsWith('.md')) cleaned += '.md';

  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error(`Invalid rule path segment "${seg}" in "${nameOrPath}"`);
    }
  }
  if (cleaned.toLowerCase() === 'readme.md') {
    throw new Error('Rule path cannot be README.md');
  }
  return cleaned;
}

function walkMarkdownFiles(baseDir, currentDir = baseDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (currentDir === baseDir && entry.name === POLICIES_SUBDIR_NAME) continue;
      walkMarkdownFiles(baseDir, full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      if (currentDir === baseDir && entry.name.toLowerCase() === 'readme.md') continue;
      acc.push(toPosix(path.relative(baseDir, full)));
    }
  }
  return acc;
}

// Discover and parse all canonical rule files under any base rules directory.
export function loadCanonicalRulesFromDir(baseDir, sourcePrefix = RULES_DIR_NAME, change = null) {
  const relPaths = walkMarkdownFiles(baseDir);
  if (change) {
    const index = relPaths.indexOf(change.relPath);
    if (change.content === null) {
      if (index !== -1) relPaths.splice(index, 1);
    } else if (index === -1) {
      relPaths.push(change.relPath);
      relPaths.sort((a, b) => a.localeCompare(b));
    }
  }
  return relPaths.map((relPath) => {
    const absPath = path.join(baseDir, relPath);
    const raw = change?.relPath === relPath ? change.content : fs.readFileSync(absPath, 'utf8');
    const parsed = parseFrontmatter(raw);
    const hasExplicitId = typeof parsed.data.id === 'string' && parsed.data.id.trim() !== '';
    const slug = hasExplicitId ? parsed.data.id : slugFromRelPath(relPath);
    const hubName = extractHubNameFromRelPath(relPath);
    return {
      relPath,
      sourcePath: `${sourcePrefix}/${relPath}`,
      absPath,
      slug,
      explicitId: hasExplicitId ? parsed.data.id : null,
      hasExplicitId,
      hubName,
      fromHub: Boolean(hubName),
      locked: parsed.data.locked === true,
      raw,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: raw.split(/\r?\n/).length,
      hasFrontmatter: parsed.hasFrontmatter,
      hadBom: parsed.hadBom,
      parseErrors: parsed.errors,
      frontmatter: parsed.data,
      body: parsed.body.trim(),
    };
  });
}

// Discover and parse all canonical rule files under `<repoRoot>/.rules/` recursively.
export function loadCanonicalRules(repoRoot, change = null) {
  return loadCanonicalRulesFromDir(rulesDir(repoRoot), RULES_DIR_NAME, change);
}

export function readManifestAt(file) {
  if (!fs.existsSync(file)) return { version: 1, files: [], managedSettingsEntries: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      version: parsed.version ?? 1,
      files: Array.isArray(parsed.files) ? parsed.files.map(toPosix) : [],
      ...(parsed.claudeShim === 'rules' ? { claudeShim: 'rules' } : {}),
      managedSettingsEntries:
        parsed.managedSettingsEntries && typeof parsed.managedSettingsEntries === 'object'
          ? parsed.managedSettingsEntries
          : {},
    };
  } catch {
    return { version: 1, files: [], managedSettingsEntries: {} };
  }
}

export function readManifest(repoRoot) {
  return readManifestAt(manifestPath(repoRoot));
}

export function readHubLockAt(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function upgradeHubLockV1ToV2(lock, fallbackSub = null) {
  if (!lock || typeof lock !== 'object' || lock.version === HUB_LOCK_VERSION) return null;
  const hubName = lock.hub || fallbackSub?.name || null;
  const nextFiles = {};
  const prevFiles = lock.files && typeof lock.files === 'object' ? lock.files : {};
  for (const [matRel, meta] of Object.entries(prevFiles)) {
    const fileHub = extractHubNameFromRelPath(matRel) || hubName;
    nextFiles[matRel] = {
      hub: fileHub,
      source: meta.source,
      sha256: meta.sha256,
      locked: Boolean(meta.locked),
      viaHubs: [],
    };
  }
  const hubs = {};
  if (hubName) {
    hubs[hubName] = {
      direct: true,
      via: [],
      parents: [],
      ...(lock.remote ? { remote: lock.remote } : {}),
      ...(lock.ref ? { ref: lock.ref } : {}),
      commit: lock.commit ?? null,
      packs: Array.isArray(fallbackSub?.packs) ? [...fallbackSub.packs].sort() : [],
      requiredPacks: [],
      include: Array.isArray(fallbackSub?.include) ? [...fallbackSub.include].sort() : [],
      exclude: Array.isArray(fallbackSub?.exclude) ? [...fallbackSub.exclude].sort() : [],
    };
  }
  return {
    version: HUB_LOCK_VERSION,
    resolvedOrder: hubName ? [hubName] : [],
    pulledAt: lock.pulledAt || new Date().toISOString(),
    hubs,
    files: nextFiles,
  };
}

// Explicit v1/v2 -> v3 migration for project or global config, local.json, and hub-lock.json.
export function migrateConfig({
  repoRoot = null,
  scope = 'project',
  dryRun = true,
  env = process.env,
} = {}) {
  const isGlobal = scope === 'global';
  const changes = [];
  const warnings = [];

  if (isGlobal) {
    const cfgFile = globalConfigPath(env);
    const lockFile = globalHubLockPath(env);
    if (!fs.existsSync(cfgFile)) {
      return {
        ok: false,
        scope: 'global',
        dryRun,
        error: `Global config "${cfgFile}" does not exist. Run rulebook init --global first.`,
      };
    }

    const rawCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const legacyHub = rawCfg.global?.hub ? normalizeHubSubscription(rawCfg.global.hub) : null;
    const existingHubs = normalizeHubSubscriptions(rawCfg.global?.hubs);
    const mergedHubs = [...existingHubs];
    if (legacyHub && !mergedHubs.some((h) => h.name && h.name === legacyHub.name)) {
      mergedHubs.push(legacyHub);
    }

    const cfgNeedsUpdate = rawCfg.version !== CONFIG_VERSION || rawCfg.global?.hub !== undefined;
    const nextCfg = normalizeGlobalConfig({
      ...rawCfg,
      version: CONFIG_VERSION,
      pluginVersion: PLUGIN_VERSION,
      global: {
        ...(rawCfg.global || {}),
        hubs: mergedHubs,
      },
    });

    if (cfgNeedsUpdate) {
      changes.push({
        file: cfgFile,
        action: 'migrate_config_v3',
        fromVersion: rawCfg.version ?? 1,
        toVersion: CONFIG_VERSION,
        migratedHubCount: mergedHubs.length,
      });
    }

    const rawLock = readHubLockAt(lockFile);
    const nextLock = upgradeHubLockV1ToV2(rawLock, legacyHub);
    if (nextLock) {
      changes.push({
        file: lockFile,
        action: 'migrate_hub_lock_v2',
        fromVersion: rawLock.version ?? 1,
        toVersion: HUB_LOCK_VERSION,
      });
    }

    if (!dryRun) {
      if (cfgNeedsUpdate) saveGlobalConfig(nextCfg, env);
      if (nextLock) fs.writeFileSync(lockFile, `${JSON.stringify(nextLock, null, 2)}\n`, 'utf8');
    }

    return {
      ok: true,
      scope: 'global',
      dryRun,
      alreadyCurrent: changes.length === 0,
      changes,
      warnings,
      config: nextCfg,
    };
  }

  if (!repoRoot) {
    return { ok: false, scope: 'project', dryRun, error: 'repoRoot is required for project config migration' };
  }

  const root = path.resolve(repoRoot);
  const cfgFile = configPath(root);
  const locFile = localConfigPath(root);
  const lockFile = hubLockPath(root);

  if (!fs.existsSync(cfgFile)) {
    return {
      ok: false,
      scope: 'project',
      repoRoot: root,
      dryRun,
      error: `Project config "${cfgFile}" does not exist. Run rulebook init first.`,
    };
  }

  const rawCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const legacyHub = rawCfg.hub ? normalizeHubSubscription(rawCfg.hub) : null;
  const existingHubs = normalizeHubSubscriptions(rawCfg.hubs);
  const mergedHubs = [...existingHubs];
  if (legacyHub && !mergedHubs.some((h) => h.name && h.name === legacyHub.name)) {
    mergedHubs.push(legacyHub);
  }

  const cfgNeedsUpdate = rawCfg.version !== CONFIG_VERSION || rawCfg.hub !== undefined;
  const nextCfg = normalizeConfig({
    ...rawCfg,
    version: CONFIG_VERSION,
    pluginVersion: PLUGIN_VERSION,
    hubs: mergedHubs,
  });

  if (cfgNeedsUpdate) {
    changes.push({
      file: `${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`,
      action: 'migrate_config_v3',
      fromVersion: rawCfg.version ?? 1,
      toVersion: CONFIG_VERSION,
      migratedHubCount: mergedHubs.length,
    });
  }

  // Migrate .rules/local.json hubLocalPath -> hubLocalPaths
  let nextLocal = null;
  if (fs.existsSync(locFile)) {
    try {
      const rawLocal = JSON.parse(fs.readFileSync(locFile, 'utf8'));
      if (rawLocal && typeof rawLocal === 'object' && typeof rawLocal.hubLocalPath === 'string') {
        const hubName = legacyHub?.name || mergedHubs[0]?.name || path.basename(rawLocal.hubLocalPath);
        const hubLocalPaths = {
          ...(rawLocal.hubLocalPaths && typeof rawLocal.hubLocalPaths === 'object' ? rawLocal.hubLocalPaths : {}),
          [hubName]: rawLocal.hubLocalPath,
        };
        const rest = { ...rawLocal };
        delete rest.hubLocalPath;
        nextLocal = { ...rest, hubLocalPaths };
        changes.push({
          file: `${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}`,
          action: 'migrate_local_paths',
          hubName,
        });
      }
    } catch {
      warnings.push(`Could not parse ${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}; left unchanged`);
    }
  }

  const rawLock = readHubLockAt(lockFile);
  const nextLock = upgradeHubLockV1ToV2(rawLock, legacyHub);
  if (nextLock) {
    changes.push({
      file: `${RULES_DIR_NAME}/${HUB_LOCK_FILE_NAME}`,
      action: 'migrate_hub_lock_v2',
      fromVersion: rawLock.version ?? 1,
      toVersion: HUB_LOCK_VERSION,
    });
  }

  if (!dryRun) {
    if (cfgNeedsUpdate) saveProjectConfig(root, nextCfg);
    if (nextLocal) saveProjectLocalConfig(root, nextLocal);
    if (nextLock) fs.writeFileSync(lockFile, `${JSON.stringify(nextLock, null, 2)}\n`, 'utf8');
  }

  return {
    ok: true,
    scope: 'project',
    repoRoot: root,
    dryRun,
    alreadyCurrent: changes.length === 0,
    changes,
    warnings,
    config: nextCfg,
  };
}
