// Rulebook Live Filesystem Watch Bus (Observer + Publish-Subscribe Channel + Debounced Aggregator).
// Drives both standalone Browser Server-Sent Events (`GET /api/events`) and Antigravity SEP-1865
// MCP App reactive updates (`rulebook_dashboard_watch`) whenever any Rulebook-affecting file changes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadGlobalConfig, resolveGlobalHome, resolveHarnessHomes, resolveRepoRoot } from './config.mjs';
/** @import {WatchBus, WatchOptions, WatchRoots, SnapshotContent, Listener} from './watch-contracts.mjs' */
import { loadMachineRegistry } from './registry.mjs';

const DEFAULT_DEBOUNCE_MS = 160;

const IGNORED_BASENAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'last-notice.json',
  'index.lock',
  'HEAD.lock',
  'config.lock',
]);

const TOP_LEVEL_REPO_FILES = new Set([
  'AGENTS.md',
  'AGENTS.override.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'GEMINI.md',
  '.rules',
  '.claude',
  '.agents',
  '.codex',
  '.cursor',
  '.windsurf',
  '.github',
]);

/**
 * Compute a deterministic 12-hex content revision over a dashboard snapshot
 * (excluding volatile `generatedAt` timestamps so no-op touches never trigger spurious redraws).
 *
 * @param {SnapshotContent} snapshot
 * @returns {string}
 */
export function computeSnapshotRevision(snapshot) {
  const hash = crypto.createHash('sha256');
  hash.update(
    JSON.stringify({
      metrics: snapshot.metrics,
      optimization: snapshot.optimization,
      hubs: snapshot.hubs,
      rules: snapshot.rules,
      policies: snapshot.policies,
      workspaces: snapshot.workspaces,
      graph: snapshot.graph,
    }),
  );
  return `rev-${hash.digest('hex').slice(0, 12)}`;
}

/**
 * @param {string} relOrBase
 * @returns {boolean}
 */
function isIgnoredNoisePath(relOrBase) {
  if (!relOrBase) return false;
  const normalized = relOrBase.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  if (IGNORED_BASENAMES.has(base)) return true;
  if (base.endsWith('.swp') || base.endsWith('.swo') || base.endsWith('~') || base.startsWith('.#')) return true;
  // Atomic write temp files (`foo.json.tmp-1234`); the subsequent rename to `foo.json` fires its own event.
  if (/\.tmp-\d+(?:-[a-z0-9]+)?$/i.test(base)) return true;
  const parts = normalized.split('/').filter(Boolean);
  for (const seg of parts) {
    if (
      seg === 'node_modules' ||
      seg === 'dist' ||
      seg === '.wrangler' ||
      seg === 'backups' ||
      seg === 'objects' ||
      seg === 'logs'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @typedef {Object} WatchSpec
 * @property {string} key
 * @property {string} dir
 * @property {boolean} recursive
 * @property {string} label
 * @property {((filename: string) => boolean) | null} filter
 */

/**
 * Discover all bounded filesystem directories whose changes can affect the Rulebook UI.
 * Avoids broad recursive watches on home caches or repo source trees (`src/`, `node_modules/`).
 *
 * @param {WatchRoots} [options]
 * @returns {WatchSpec[]}
 */
export function collectUiWatchSpecs({ defaultCwd = process.cwd(), scanDirs = [], env = process.env } = {}) {
  /** @type {Map<string, WatchSpec>} */
  const specs = new Map();

  /**
   * @param {string} dir
   * @param {boolean} recursive
   * @param {string} label
   * @param {((filename: string) => boolean) | null} [filter]
   */
  const addDir = (dir, recursive, label, filter = null) => {
    if (!dir) return;
    let resolved = path.resolve(dir);
    if (!fs.existsSync(resolved)) return;
    try {
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) return;
      resolved = fs.realpathSync(resolved);
    } catch {
      return;
    }
    const key = `${resolved}::${recursive ? 'r' : '1'}`;
    if (!specs.has(key)) {
      specs.set(key, { key, dir: resolved, recursive, label, filter });
    }
  };

  // 1. Global Rulebook Home (`~/.config/rulebook`) — or its parent when not yet created
  const globalHome = resolveGlobalHome(env);
  if (fs.existsSync(globalHome)) {
    addDir(globalHome, true, 'global');
  } else {
    addDir(path.dirname(globalHome), false, 'global-parent', (f) => path.basename(f) === path.basename(globalHome));
  }

  // 2. Targeted Global Harness Projection files/folders (never recursive on ~/.claude or ~/.gemini roots)
  try {
    const homes = resolveHarnessHomes(env);
    if (homes.claude) {
      addDir(homes.claude, false, 'claude-global', (f) => {
        const b = path.basename(f);
        return b === 'CLAUDE.md' || b === 'settings.json' || b === 'rules';
      });
      addDir(path.join(homes.claude, 'rules', 'rulebook'), true, 'claude-global-rules');
    }
    if (homes.codex) {
      addDir(homes.codex, false, 'codex-global', (f) => {
        const b = path.basename(f);
        return b === 'AGENTS.md' || b === 'rules';
      });
      addDir(path.join(homes.codex, 'rules'), true, 'codex-global-rules');
    }
    if (homes.antigravity) {
      addDir(homes.antigravity, false, 'antigravity-global', (f) => {
        const b = path.basename(f);
        return b === 'AGENTS.md' || b === 'plugins.json' || b === 'rules';
      });
      addDir(path.join(homes.antigravity, 'rules'), true, 'antigravity-global-rules');
    }
  } catch {
    // ignore harness home discovery errors
  }

  // 3. Registered Local Hub Repositories
  try {
    // Watch discovery needs only local paths. Avoid opening manifests or running Git for every event.
    const { hubs } = loadGlobalConfig(env).config;
    for (const [name, h] of Object.entries(hubs).sort(([a],[b])=>a.localeCompare(b))) {
      if (!h.path || !fs.existsSync(h.path)) continue;
      addDir(h.path, false, `hub:${name}`, (f) => {
        const b = path.basename(f);
        return b === 'rulebook-hub.json' || b === 'README.md' || b === 'packs' || b === 'rules' || b === 'policies';
      });
      addDir(path.join(h.path, 'packs'), true, `hub:${name}/packs`);
      addDir(path.join(h.path, 'rules'), true, `hub:${name}/rules`);
      addDir(path.join(h.path, 'policies'), true, `hub:${name}/policies`);
      addDir(path.join(h.path, '.git'), false, `hub:${name}/.git`, (f) => {
        const b = path.basename(f);
        return b === 'HEAD' || b === 'packed-refs';
      });
      addDir(path.join(h.path, '.git', 'refs', 'heads'), true, `hub:${name}/refs`);
    }
  } catch {
    // ignore hub listing errors
  }

  // 4. Registered & Active Workspaces (`.rules/` recursive + root projection targets only)
  /** @type {Set<string>} */
  const workspaces = new Set();
  const activeRepo = resolveRepoRoot(defaultCwd);
  if (activeRepo) workspaces.add(path.resolve(activeRepo));
  try {
    const reg = loadMachineRegistry(env, { pruneMissing: false });
    for (const ws of Object.values(reg.workspaces || {})) {
      if (ws?.repoRoot) workspaces.add(path.resolve(ws.repoRoot));
    }
  } catch {
    // ignore
  }
  for (const d of scanDirs || []) {
    if (d) workspaces.add(path.resolve(d));
  }
  if (!env['RULEBOOK_HOME']) {
    const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
    const ghRoot = path.join(home, 'GitHub');
    if (fs.existsSync(ghRoot)) {
      try {
        for (const l1 of fs.readdirSync(ghRoot, { withFileTypes: true })) {
          if (!l1.isDirectory() || l1.name.startsWith('.')) continue;
          const p1 = path.join(ghRoot, l1.name);
          if (fs.existsSync(path.join(p1, '.rules', 'config.json'))) workspaces.add(p1);
          try {
            for (const l2 of fs.readdirSync(p1, { withFileTypes: true })) {
              if (!l2.isDirectory() || l2.name.startsWith('.')) continue;
              const p2 = path.join(p1, l2.name);
              if (fs.existsSync(path.join(p2, '.rules', 'config.json'))) workspaces.add(p2);
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }
  }

  for (const repoPath of workspaces) {
    if (!fs.existsSync(repoPath)) continue;
    addDir(repoPath, false, `ws:${path.basename(repoPath)}`, (f) => TOP_LEVEL_REPO_FILES.has(path.basename(f)));
    addDir(path.join(repoPath, '.rules'), true, `ws:${path.basename(repoPath)}/.rules`);
    addDir(path.join(repoPath, '.claude', 'rules'), true, `ws:${path.basename(repoPath)}/.claude/rules`);
    addDir(path.join(repoPath, '.claude'), false, `ws:${path.basename(repoPath)}/.claude`, (f) => path.basename(f) === 'settings.json');
    addDir(path.join(repoPath, '.agents', 'rules'), true, `ws:${path.basename(repoPath)}/.agents/rules`);
    addDir(path.join(repoPath, '.codex', 'rules'), true, `ws:${path.basename(repoPath)}/.codex/rules`);
    addDir(path.join(repoPath, '.cursor', 'rules'), true, `ws:${path.basename(repoPath)}/.cursor/rules`);
    addDir(path.join(repoPath, '.windsurf', 'rules'), true, `ws:${path.basename(repoPath)}/.windsurf/rules`);
    addDir(path.join(repoPath, '.github', 'instructions'), true, `ws:${path.basename(repoPath)}/.github/instructions`);
  }

  return [...specs.values()];
}

/**
 * Attach an `fs.watch` handle with automatic child-directory fallback on platforms
 * where `{ recursive: true }` throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`.
 *
 * @param {WatchSpec} spec
 * @param {(relFile: string) => void} onHit
 * @returns {() => void}
 */
function openSpecWatcher(spec, onHit) {
  /** @type {fs.FSWatcher[]} */
  const handles = [];

  /** @param {string} dir @param {boolean} recursive @param {string} [prefix] @returns {boolean} */
  const bindDir = (dir, recursive, prefix = '') => {
    try {
      const w = fs.watch(dir, { persistent: false, recursive }, (_eventType, filename) => {
        const raw = typeof filename === 'string' ? filename : filename ? String(filename) : '';
        const rel = prefix ? (raw ? `${prefix}/${raw}` : prefix) : raw;
        if (isIgnoredNoisePath(rel)) return;
        if (spec.filter && rel && !spec.filter(rel)) return;
        onHit(rel || path.basename(dir));
      });
      w.on('error', () => {});
      if (typeof w.unref === 'function') w.unref();
      handles.push(w);
      return true;
    } catch (err) {
      if (recursive && err instanceof Error && 'code' in err && err.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
        return false;
      }
      return true;
    }
  };

  if (!bindDir(spec.dir, spec.recursive)) {
    // Non-recursive fallback walk (bounded depth <= 4) for Linux kernels without recursive fs.watch
    /** @param {string} dir @param {string} relPrefix @param {number} depth @returns {void} */
    const walk = (dir, relPrefix, depth) => {
      if (depth > 4) return;
      bindDir(dir, false, relPrefix);
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || isIgnoredNoisePath(ent.name)) continue;
        const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        walk(path.join(dir, ent.name), childRel, depth + 1);
      }
    };
    walk(spec.dir, '', 0);
  }

  return () => {
    for (const h of handles) {
      try {
        h.close();
      } catch {
        // ignore
      }
    }
    handles.length = 0;
  };
}

/**
 * Create a live Publish-Subscribe watch bus over all Rulebook UI-affecting files.
 * Coalesces multi-file bursts, re-binds watched directories when hubs/workspaces change,
 * and deduplicates emissions by canonical snapshot content revision.
 *
 * @template {SnapshotContent} T
 * @param {WatchOptions<T>} options
 * @returns {WatchBus<T>}
 */
export function createRulebookWatchBus({
  buildSnapshot,
  defaultCwd = process.cwd(),
  scanDirs = [],
  debounceMs = DEFAULT_DEBOUNCE_MS,
  env = process.env,
}) {
  /** @type {Map<string, () => void>} */
  const activeWatchers = new Map();
  /** @type {Set<Listener<T>>} */
  const subscribers = new Set();

  /** @type {Set<()=>void>} */
  const waits = new Set();
  let closed = false;
  let lastRevision = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let debounceTimer = null;
  let pendingFile = '';
  let pendingScope = '';

  const syncWatchRoots = () => {
    if (closed) return;
    const nextSpecs = collectUiWatchSpecs({ defaultCwd, scanDirs, env });
    const nextKeys = new Set(nextSpecs.map((s) => s.key));

    for (const [key, closeFn] of activeWatchers.entries()) {
      if (!nextKeys.has(key)) {
        closeFn();
        activeWatchers.delete(key);
      }
    }

    for (const spec of nextSpecs) {
      if (!activeWatchers.has(spec.key)) {
        const closeFn = openSpecWatcher(spec, (relFile) => {
          scheduleFlush(relFile, spec.label);
        });
        activeWatchers.set(spec.key, closeFn);
      }
    }
  };

  const flushChange = () => {
    debounceTimer = null;
    if (closed) return;
    const changedFile = pendingFile;
    const changedScope = pendingScope;
    pendingFile = '';
    pendingScope = '';

    // Re-sync watched directories whenever config, registry, or hub structure mutates
    syncWatchRoots();

    let snapshot;
    try {
      snapshot = buildSnapshot();
    } catch {
      return;
    }
    const revision = typeof snapshot.revision === 'string' ? snapshot.revision : computeSnapshotRevision(snapshot);
    if (revision === lastRevision) return;
    lastRevision = revision;

    const payload = {
      revision,
      changedFile: changedFile ? path.basename(changedFile.replace(/\\/g, '/')) : 'rulebook',
      changedScope,
      snapshot: { ...snapshot, revision },
    };

    for (const fn of [...subscribers]) {
      try {
        fn(payload);
      } catch {
        // isolate subscriber errors
      }
    }
  };

  /**
   * @param {string} relFile
   * @param {string} scopeLabel
   */
  const scheduleFlush = (relFile, scopeLabel) => {
    if (closed) return;
    pendingFile = relFile || pendingFile;
    pendingScope = scopeLabel || pendingScope;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flushChange, debounceMs);
    if (typeof debounceTimer.unref === 'function') debounceTimer.unref();
  };

  const ensureStarted = () => {
    if (closed) return;
    if (activeWatchers.size === 0) {
      syncWatchRoots();
      if (!lastRevision) {
        try {
          const initial = buildSnapshot();
          lastRevision = typeof initial.revision === 'string' ? initial.revision : computeSnapshotRevision(initial);
        } catch {
          // ignore initial error
        }
      }
    }
  };

  return {
    /**
     * Subscribe to live snapshot mutations. Starts OS watchers lazily on first subscriber.
     *
     */
    subscribe(listener) {
      ensureStarted();
      if (!closed) subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },

    /**
     * Wait for the next snapshot whose revision differs from `sinceRevision`, or resolve
     * `{ changed: false, revision }` after `timeoutMs`. Zero disk polling — wakes immediately on OS `fs.watch`.
     *
     */
    waitForChange({ sinceRevision = null, timeoutMs = 25000 } = {}) {
      ensureStarted();
      const currentSnap = buildSnapshot();
      const currentRev =
        typeof currentSnap.revision === 'string' ? currentSnap.revision : computeSnapshotRevision(currentSnap);
      // A new waiter must not acknowledge a pending change for existing subscribers.
      if (!subscribers.size) lastRevision = currentRev;

      if (sinceRevision && sinceRevision !== currentRev) {
        return Promise.resolve({
          ok: true,
          changed: true,
          revision: currentRev,
          changedFile: 'rulebook',
          changedScope: 'sync',
          snapshot: { ...currentSnap, revision: currentRev },
        });
      }

      const clampedMs = Math.max(50, Math.min(55000, Number(timeoutMs) || 25000));
      return new Promise((resolve) => {
        let settled = false;
        /** @type {() => void} */
        let unsub = () => {};
        const finish = () => {
          clearTimeout(timer);
          waits.delete(finish);
          if (settled) return;
          settled = true;
          unsub();
          resolve({
            ok: true,
            changed: false,
            revision: lastRevision || currentRev,
            changedFile: null,
            changedScope: null,
            snapshot: null,
          });
        };
        const timer = setTimeout(finish, clampedMs);
        if (closed) return finish();
        waits.add(finish);
        // Keep the process alive until an outstanding MCP request receives its reply.

        unsub = this.subscribe((payload) => {
          if (settled) return;
          if (sinceRevision && payload.revision === sinceRevision) return;
          settled = true;
          clearTimeout(timer);
          waits.delete(finish);
          unsub();
          resolve({
            ok: true,
            changed: true,
            revision: payload.revision,
            changedFile: payload.changedFile,
            changedScope: payload.changedScope,
            snapshot: payload.snapshot,
          });
        });
      });
    },

    /** Force a watch-root resync and revision check (e.g., right after an API/MCP mutation). */
    notifyManualMutation(label = 'action') {
      if (activeWatchers.size > 0 || subscribers.size > 0) {
        scheduleFlush(label, 'mutation');
      }
    },

    getWatchedDirCount() {
      ensureStarted();
      return activeWatchers.size;
    },

    close() {
      closed = true;
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      for (const closeFn of activeWatchers.values()) closeFn();
      activeWatchers.clear();
      for (const finish of waits) finish();
      subscribers.clear();
    },
  };
}
