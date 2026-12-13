// Built-in Zero-Dependency Plugin Hot-Reload Supervisor & Source Watcher.
//
// 1. Watches Rulebook's own runtime source (`lib/`, `scripts/`, `references/`, `capabilities.json`,
//    `package.json`), syntax-checks edited `.mjs`/`.js` files via `node --check` before swapping,
//    and performs a blue/green worker hot-swap inside `rulebook.mjs mcp` WITHOUT dropping the
//    parent host's stdio MCP connection (replaying `initialize`, re-dispatching active
//    `rulebook_dashboard_watch` long-polls, draining in-flight calls, and emitting MCP
//    `notifications/tools/list_changed` + `notifications/resources/list_changed`).
// 2. Watches `studio/*.ts`, `studio/styles.css`, `studio/build-dashboard.mjs`, and `assets/logo.svg`
//    when `studio/` exists, automatically rebuilding `assets/dashboard.html` in the background when
//    `esbuild` is available, and notifies connected Browser SSE / SEP-1865 Studio views whenever
//    `assets/dashboard.html` updates on disk.
// 3. Supervises `rulebook.mjs dashboard` with port-preserving worker restarts on backend edits.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** @import { SyntaxResult, BundleRevision, WatchOptions, WatchHandle, McpOptions, DashboardOptions, WorkerProcess, RpcFrame, PendingCall } from './hot-reload-contracts.mjs' */

/** @param {string} line @returns {RpcFrame | null} */
function readFrame(line) {
  const value = /** @type {unknown} */ (JSON.parse(line));
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = 'id' in value ? value.id : null;
  return {
    ...(typeof id === 'string' || typeof id === 'number' ? { id } : {}),
    ...('method' in value && typeof value.method === 'string' ? { method: value.method } : {}),
    ...('params' in value && value.params && typeof value.params === 'object' ? { params: value.params } : {}),
    ...('result' in value ? { result: value.result } : {}),
    ...('error' in value ? { error: value.error } : {}),
  };
}

export const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const DEFAULT_SOURCE_DEBOUNCE_MS = 160;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const SYNTHETIC_INIT_ID = '__rulebook_hot_reload_init__';

/**
 * @param {string} relOrBase
 * @returns {boolean}
 */
function isIgnoredSourceNoise(relOrBase) {
  if (!relOrBase) return false;
  const norm = relOrBase.replace(/\\/g, '/');
  const base = path.posix.basename(norm);
  if (
    base === '.DS_Store' ||
    base.endsWith('.swp') ||
    base.endsWith('.swo') ||
    base.endsWith('~') ||
    base.startsWith('.#') ||
    /\.tmp-\d+(?:-[a-z0-9]+)?$/i.test(base)
  ) {
    return true;
  }
  const segs = norm.split('/').filter(Boolean);
  return segs.some((s) => s === 'node_modules' || s === 'dist' || s === '.git' || s === '.wrangler');
}

/**
 * Run `node --check <absPath>` on an edited JS/ESM file so mid-save syntax errors
 * never tear down the currently serving worker.
 *
 * @param {string} absPath
 * @returns {Promise<SyntaxResult>}
 */
export function verifyModuleSyntax(absPath) {
  if (!absPath || !/\.(?:mts|mjs|cjs|js)$/i.test(absPath) || !fs.existsSync(absPath)) {
    return Promise.resolve({ ok: true, error: null });
  }
  return new Promise((resolve) => {
    execFile(process.execPath, ['--check', absPath], { timeout: 5000 }, (err, _stdout, stderr) => {
      if (!err) {
        resolve({ ok: true, error: null });
        return;
      }
      resolve({
        ok: false,
        error: String(stderr || err.message || 'syntax check failed').trim(),
      });
    });
  });
}

/**
 * Compute deterministic revisions and extract the inline `<style>` sheet from `assets/dashboard.html`
 * so CSS-only updates can hot-swap live in-DOM without reloading the iframe or browser page.
 *
 * @param {string} html
 * @returns {BundleRevision}
 */
export function inspectDashboardBundleHtml(html) {
  const safeHtml = typeof html === 'string' ? html : '';
  const styleMatch = safeHtml.match(/<style>([\s\S]*?)<\/style>/i);
  const scriptMatch = safeHtml.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
  const cssText = styleMatch?.[1] ?? '';
  const jsText = scriptMatch?.[1] ?? '';
  /** @param {string} prefix @param {string} content */
  const digest = (prefix, content) =>
    `${prefix}-${crypto.createHash('sha256').update(content).digest('hex').slice(0, 12)}`;
  return {
    uiRevision: digest('ui', safeHtml),
    cssRevision: digest('css', cssText),
    jsRevision: digest('js', jsText),
    cssText,
  };
}

/**
 * Attach an `fs.watch` handle with automatic child-directory walk fallback on Linux kernels
 * where `{ recursive: true }` is unavailable.
 *
 * @param {string} dir
 * @param {boolean} recursive
 * @param {(relPath: string) => void} onEvent
 * @returns {() => void}
 */
function watchDirectorySafe(dir, recursive, onEvent) {
  if (!dir || !fs.existsSync(dir)) return () => {};
  /** @type {fs.FSWatcher[]} */
  const handles = [];

  /** @param {string} targetDir @param {boolean} rec @param {string} [prefix] */
  const bind = (targetDir, rec, prefix = '') => {
    try {
      const w = fs.watch(targetDir, { persistent: false, recursive: rec }, (_evt, filename) => {
        const raw = typeof filename === 'string' ? filename : filename ? String(filename) : '';
        const rel = prefix ? (raw ? `${prefix}/${raw}` : prefix) : raw;
        if (isIgnoredSourceNoise(rel)) return;
        onEvent(rel || path.basename(targetDir));
      });
      w.on('error', () => {});
      if (typeof w.unref === 'function') w.unref();
      handles.push(w);
      return true;
    } catch (err) {
      if (rec && err instanceof Error && 'code' in err && err.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
        return false;
      }
      return true;
    }
  };

  if (!bind(dir, recursive)) {
    /** @param {string} cur @param {string} relPrefix @param {number} depth */
    const walk = (cur, relPrefix, depth) => {
      if (depth > 4) return;
      bind(cur, false, relPrefix);
      let entries = [];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (!ent.isDirectory() || isIgnoredSourceNoise(ent.name)) continue;
        walk(path.join(cur, ent.name), relPrefix ? `${relPrefix}/${ent.name}` : ent.name, depth + 1);
      }
    };
    walk(dir, '', 0);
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
 * Watch Rulebook's own plugin source tree:
 * - Backend runtime (`lib/`, `scripts/`, `references/`, `capabilities.json`, `package.json`) -> `onBackendReload`
 * - Studio source (`studio/*`, `assets/logo.svg`) -> automatic background `studio/build-dashboard.mjs` run
 * - Compiled UI bundle (`assets/dashboard.html`) -> `onUiBundleChange`
 *
 * @param {WatchOptions} [options]
 * @returns {WatchHandle}
 */
export function createPluginSourceWatcher({
  pluginRoot = PLUGIN_ROOT,
  debounceMs = DEFAULT_SOURCE_DEBOUNCE_MS,
  autoRebuildStudio = true,
  onBackendReload = null,
  onUiBundleChange = null,
  onDiagnostic = null,
  env = process.env,
} = {}) {
  const root = path.resolve(pluginRoot);
  /** @type {Array<() => void>} */
  const closers = [];
  let closed = false;

  /** @type {ReturnType<typeof setTimeout> | null} */
  let backendTimer = null;
  let pendingBackendRel = '';
  let pendingBackendAbs = '';

  /** @type {ReturnType<typeof setTimeout> | null} */
  let studioTimer = null;
  let rebuildInFlight = false;
  let rebuildQueued = false;

  /** @type {ReturnType<typeof setTimeout> | null} */
  let uiBundleTimer = null;

  /** @param {string} msg */
  const logDiag = (msg) => {
    if (onDiagnostic) onDiagnostic(msg);
    else if (env['RULEBOOK_HOT_RELOAD_VERBOSE'] === '1') process.stderr.write(`[rulebook:hot-reload] ${msg}\n`);
  };

  /** @param {string} relPath @param {string} absPath */
  const scheduleBackend = (relPath, absPath) => {
    if (closed || !onBackendReload) return;
    pendingBackendRel = relPath;
    pendingBackendAbs = absPath;
    if (backendTimer !== null) clearTimeout(backendTimer);
    backendTimer = setTimeout(async () => {
      backendTimer = null;
      if (closed) return;
      const targetRel = pendingBackendRel;
      const targetAbs = pendingBackendAbs;
      const check = await verifyModuleSyntax(targetAbs);
      if (!check.ok) {
        logDiag(`skipping reload — syntax error in ${targetRel}: ${check.error}`);
        return;
      }
      if (!closed && onBackendReload) {
        onBackendReload({ relPath: targetRel, absPath: targetAbs });
      }
    }, debounceMs);
    if (typeof backendTimer.unref === 'function') backendTimer.unref();
  };

  const runStudioRebuild = () => {
    if (closed || !autoRebuildStudio) return;
    const buildScript = path.join(root, 'studio', 'build-dashboard.mjs');
    if (!fs.existsSync(buildScript)) return;
    if (rebuildInFlight) {
      rebuildQueued = true;
      return;
    }
    rebuildInFlight = true;
    execFile(process.execPath, [buildScript], { cwd: root, env, timeout: 25000 }, (err, _stdout, stderr) => {
      rebuildInFlight = false;
      if (err) {
        logDiag(`studio rebuild skipped/failed: ${String(stderr || err.message).trim()}`);
      } else {
        logDiag('rebuilt assets/dashboard.html from studio/');
      }
      if (rebuildQueued && !closed) {
        rebuildQueued = false;
        runStudioRebuild();
      }
    });
  };

  const scheduleStudioRebuild = () => {
    if (closed || !autoRebuildStudio) return;
    if (studioTimer !== null) clearTimeout(studioTimer);
    studioTimer = setTimeout(() => {
      studioTimer = null;
      runStudioRebuild();
    }, debounceMs);
    if (typeof studioTimer.unref === 'function') studioTimer.unref();
  };

  /** @param {string} relPath @param {string} absPath */
  const scheduleUiBundle = (relPath, absPath) => {
    if (closed || !onUiBundleChange) return;
    if (uiBundleTimer !== null) clearTimeout(uiBundleTimer);
    uiBundleTimer = setTimeout(() => {
      uiBundleTimer = null;
      if (!closed && onUiBundleChange) {
        onUiBundleChange({ relPath, absPath });
      }
    }, Math.max(60, Math.floor(debounceMs / 2)));
    if (typeof uiBundleTimer.unref === 'function') uiBundleTimer.unref();
  };

  // 1. Backend directories (`lib/`, `scripts/`, `references/`, plus root manifests)
  if (onBackendReload) {
    for (const sub of ['lib', 'scripts', 'references']) {
      const subDir = path.join(root, sub);
      if (!fs.existsSync(subDir)) continue;
      closers.push(
        watchDirectorySafe(subDir, true, (rel) => {
          if (sub === 'references' && !rel.endsWith('.md')) return;
          if ((sub === 'lib' || sub === 'scripts') && !/\.(?:mts|mjs|cjs|js|json)$/i.test(rel)) return;
          scheduleBackend(`${sub}/${rel}`, path.join(subDir, rel));
        }),
      );
    }
    closers.push(
      watchDirectorySafe(root, false, (rel) => {
        const base = path.basename(rel);
        if (base === 'capabilities.json' || base === 'package.json') {
          scheduleBackend(base, path.join(root, base));
        }
      }),
    );
  }

  // 2. Studio UI source (`studio/*`) -> auto-rebuild `assets/dashboard.html`
  const studioDir = path.join(root, 'studio');
  if (autoRebuildStudio && fs.existsSync(studioDir)) {
    closers.push(
      watchDirectorySafe(studioDir, true, (rel) => {
        if (/\.(?:ts|tsx|css|mjs|json)$/i.test(rel)) {
          scheduleStudioRebuild();
        }
      }),
    );
  }

  // 3. `assets/` (`logo.svg` triggers Studio rebuild so inlined favicon updates; `dashboard.html` notifies UI)
  const assetsDir = path.join(root, 'assets');
  const customHtmlPath = env['RULEBOOK_DASHBOARD_HTML'] ? path.resolve(env['RULEBOOK_DASHBOARD_HTML']) : null;
  if (fs.existsSync(assetsDir) && (autoRebuildStudio || onUiBundleChange)) {
    closers.push(
      watchDirectorySafe(assetsDir, false, (rel) => {
        const base = path.basename(rel);
        if (base === 'logo.svg' && autoRebuildStudio && fs.existsSync(studioDir)) {
          scheduleStudioRebuild();
        } else if (base === 'dashboard.html' && onUiBundleChange) {
          scheduleUiBundle('assets/dashboard.html', path.join(assetsDir, 'dashboard.html'));
        } else if (customHtmlPath && path.join(assetsDir, base) === customHtmlPath) {
          scheduleUiBundle(base, customHtmlPath);
        }
      }),
    );
  }
  if (customHtmlPath && onUiBundleChange && fs.existsSync(path.dirname(customHtmlPath))) {
    const customDir = path.dirname(customHtmlPath);
    const customBase = path.basename(customHtmlPath);
    if (!fs.existsSync(assetsDir) || path.resolve(customDir) !== path.resolve(assetsDir)) {
      closers.push(
        watchDirectorySafe(customDir, false, (rel) => {
          if (path.basename(rel) === customBase) {
            scheduleUiBundle(customBase, customHtmlPath);
          }
        }),
      );
    }
  }

  return {
    close() {
      closed = true;
      if (backendTimer !== null) clearTimeout(backendTimer);
      if (studioTimer !== null) clearTimeout(studioTimer);
      if (uiBundleTimer !== null) clearTimeout(uiBundleTimer);
      for (const close of closers) close();
      closers.length = 0;
    },
  };
}

/**
 * Run a zero-drop stdio JSON-RPC hot-reload proxy supervisor for `rulebook.mjs mcp`.
 * Keeps the parent MCP host's stdin/stdout pipes open permanently while hot-swapping
 * child Node ESM worker processes whenever `lib/`, `scripts/`, or `references/` change.
 *
 * @param {McpOptions} [options]
 * @returns {Promise<void>}
 */
export function runHotReloadMcpSupervisor({
  entryScript = path.join(PLUGIN_ROOT, 'scripts', 'rulebook.mjs'),
  pluginRoot = PLUGIN_ROOT,
  debounceMs = DEFAULT_SOURCE_DEBOUNCE_MS,
  input = process.stdin,
  output = process.stdout,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  return new Promise((resolve) => {
    let generation = 0;
    let shuttingDown = false;
    let hostStdinEnded = false;
    let swapInFlight = false;
    let swapQueued = false;

    /** @type {object | null} */
    let recordedInitParams = null;
    let sawInitializedNotification = false;

    /**
     * @typedef {Object} ManagedWorker
     * @property {number} gen
     * @property {WorkerProcess} proc
     * @property {Map<string | number, PendingCall>} pending
     * @property {((ready: boolean) => void) | null} onSyntheticInit
     * @property {boolean} retiring
     * @property {Promise<number | null>} exited
     */

    /** @type {ManagedWorker | null} */
    let activeWorker = null;
    /** @type {Set<ManagedWorker>} */
    const allWorkers = new Set();

    /** @param {string} line */
    const writeToHost = (line) => {
      if (!shuttingDown) output.write(`${line}\n`);
    };

    /**
     * @param {boolean} isReload
     * @returns {ManagedWorker}
     */
    const spawnWorker = (isReload) => {
      generation += 1;
      const gen = generation;
      const proc = spawn(process.execPath, [entryScript, 'mcp'], {
        cwd,
        env: {
          ...env,
          RULEBOOK_MCP_WORKER: '1',
          ...(isReload ? { RULEBOOK_NO_AUTO_BOOTSTRAP: '1' } : {}),
        },
        stdio: ['pipe', 'pipe', 'inherit'],
        windowsHide: true,
      });

      /** @type {ManagedWorker} */
      const worker = {
        gen,
        proc,
        pending: new Map(),
        onSyntheticInit: null,
        retiring: false,
        exited: Promise.resolve(0),
      };

      worker.exited = new Promise((doneExit) => {
        proc.once('close', (code) => {
          worker.onSyntheticInit?.(false);
          allWorkers.delete(worker);
          // Fail any non-muted orphaned requests cleanly if a worker crashed unexpectedly
          for (const [reqId, entry] of worker.pending.entries()) {
            if (entry.muted) continue;
            writeToHost(
              JSON.stringify({
                jsonrpc: '2.0',
                id: reqId,
                error: { code: -32603, message: `Rulebook MCP worker exited unexpectedly (code ${code ?? 'null'})` },
              }),
            );
          }
          worker.pending.clear();
          doneExit(code);
          checkCanFinish();
        });
      });

      let outBuf = Buffer.alloc(0);
      proc.stdout.on('data', (chunk) => {
        outBuf = Buffer.concat([outBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
        let nl;
        while ((nl = outBuf.indexOf(0x0a)) !== -1) {
          const line = outBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
          outBuf = outBuf.subarray(nl + 1);
          if (!line.trim()) continue;
          let msg = null;
          try {
            msg = readFrame(line);
          } catch {
            writeToHost(line);
            continue;
          }
          if (msg && msg.id === SYNTHETIC_INIT_ID && worker.onSyntheticInit) {
            const cb = worker.onSyntheticInit;
            worker.onSyntheticInit = null;
            cb('result' in msg && !('error' in msg));
            continue;
          }
          if (msg && msg.id !== undefined && msg.id !== null) {
            const tracked = worker.pending.get(msg.id);
            worker.pending.delete(msg.id);
            if (tracked?.muted) {
              maybeRetireComplete(worker);
              continue;
            }
            writeToHost(line);
            maybeRetireComplete(worker);
            continue;
          }
          writeToHost(line);
        }
      });

      allWorkers.add(worker);
      return worker;
    };

    /**
     * @param {ManagedWorker} worker
     */
    const maybeRetireComplete = (worker) => {
      if (!worker.retiring) return;
      let unmutedRemaining = 0;
      for (const ent of worker.pending.values()) {
        if (!ent.muted) unmutedRemaining += 1;
      }
      if (unmutedRemaining === 0) {
        try {
          worker.proc.stdin.end();
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          if (!worker.proc.killed) worker.proc.kill('SIGTERM');
        }, 400);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    /**
     * @param {ManagedWorker} worker
     * @param {string} rawLine
     * @param {RpcFrame | null} parsed
     */
    const sendToWorker = (worker, rawLine, parsed) => {
      if (parsed && parsed.id !== undefined && parsed.id !== null) {
        const isLongPollWatch =
          parsed.method === 'tools/call' &&
          typeof parsed.params === 'object' &&
          parsed.params !== null &&
          'name' in parsed.params && parsed.params.name === 'rulebook_dashboard_watch';
        worker.pending.set(parsed.id, {
          rawLine,
          parsed,
          isLongPollWatch,
          muted: false,
        });
      }
      worker.proc.stdin.write(`${rawLine}\n`);
    };

    const hotSwapWorker = async () => {
      if (shuttingDown || hostStdinEnded) return;
      if (swapInFlight) {
        swapQueued = true;
        return;
      }
      swapInFlight = true;
      try {
        const next = spawnWorker(true);
        if (recordedInitParams !== null) {
          const ready = await new Promise((doneInit) => {
            const timeout = setTimeout(() => doneInit(false), 3000);
            if (typeof timeout.unref === 'function') timeout.unref();
            next.onSyntheticInit = (accepted) => {
              clearTimeout(timeout);
              doneInit(accepted);
            };
            next.proc.stdin.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: SYNTHETIC_INIT_ID,
                method: 'initialize',
                params: recordedInitParams,
              })}\n`,
            );
          });
          if (!ready || shuttingDown || !allWorkers.has(next)) {
            next.onSyntheticInit = null;
            if (allWorkers.has(next)) next.proc.kill('SIGKILL');
            return;
          }
          if (sawInitializedNotification) {
            next.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          }
        }

        const prev = activeWorker;
        activeWorker = next;

        // Migrate any parked `rulebook_dashboard_watch` long-polls immediately to the new worker
        // and gracefully drain any normal in-flight tool calls on the previous worker.
        if (prev) {
          prev.retiring = true;
          for (const [, entry] of prev.pending.entries()) {
            if (entry.isLongPollWatch && !entry.muted) {
              entry.muted = true;
              sendToWorker(next, entry.rawLine, entry.parsed);
            }
          }
          maybeRetireComplete(prev);
          const forceRetireTimer = setTimeout(() => {
            if (!prev.proc.killed) prev.proc.kill('SIGTERM');
          }, 5000);
          if (typeof forceRetireTimer.unref === 'function') forceRetireTimer.unref();
        }

        if (recordedInitParams !== null && !shuttingDown && !hostStdinEnded) {
          writeToHost(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
          writeToHost(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' }));
        }
      } finally {
        swapInFlight = false;
        if (swapQueued && !shuttingDown && !hostStdinEnded) {
          swapQueued = false;
          void hotSwapWorker();
        } else if (hostStdinEnded && activeWorker) {
          try {
            activeWorker.proc.stdin.end();
          } catch {
            // ignore
          }
        }
      }
    };

    const sourceWatcher = createPluginSourceWatcher({
      pluginRoot,
      debounceMs,
      autoRebuildStudio: true,
      onBackendReload: () => {
        void hotSwapWorker();
      },
      env,
    });

    activeWorker = spawnWorker(false);

    const checkCanFinish = () => {
      if (hostStdinEnded && allWorkers.size === 0) {
        cleanupAndResolve();
      }
    };

    const cleanupAndResolve = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      sourceWatcher.close();
      process.off('SIGINT', cleanupAndResolve);
      process.off('SIGTERM', cleanupAndResolve);
      for (const w of allWorkers) {
        if (!w.proc.killed) w.proc.kill('SIGTERM');
      }
      resolve();
    };

    let inBuf = Buffer.alloc(0);
    input.on('data', (chunk) => {
      inBuf = Buffer.concat([inBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (inBuf.length > MAX_FRAME_BYTES && inBuf.indexOf(0x0a) === -1) {
        inBuf = Buffer.alloc(0);
        writeToHost(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `Frame exceeds maximum size (${MAX_FRAME_BYTES} bytes)` },
          }),
        );
        return;
      }
      let nl;
      while ((nl = inBuf.indexOf(0x0a)) !== -1) {
        const line = inBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        inBuf = inBuf.subarray(nl + 1);
        if (!line.trim()) continue;
        let parsed = null;
        try {
          parsed = readFrame(line);
        } catch {
          // Forward malformed JSON to worker so standard JSON-RPC -32700 parse error is returned
        }
        if (parsed && parsed.method === 'initialize') {
          recordedInitParams =
            typeof parsed.params === 'object' && parsed.params !== null
              ? parsed.params
              : {};
        } else if (parsed && parsed.method === 'notifications/initialized') {
          sawInitializedNotification = true;
        }
        if (activeWorker) {
          sendToWorker(activeWorker, line, parsed);
        }
      }
    });

    input.on('end', () => {
      hostStdinEnded = true;
      sourceWatcher.close();
      if (!swapInFlight && activeWorker) {
        try {
          activeWorker.proc.stdin.end();
        } catch {
          // ignore
        }
      }
      checkCanFinish();
    });

    for (const sig of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
      process.once(sig, cleanupAndResolve);
    }
  });
}

/**
 * Supervise `rulebook.mjs dashboard` so editing `lib/*.mjs` or `scripts/*.mjs` automatically
 * hot-restarts the HTTP + SSE dashboard server on the EXACT same bound TCP port without opening
 * duplicate browser tabs.
 *
 * @param {DashboardOptions} [options]
 * @returns {Promise<void>}
 */
export function runHotReloadDashboardSupervisor({
  entryScript = path.join(PLUGIN_ROOT, 'scripts', 'rulebook.mjs'),
  pluginRoot = PLUGIN_ROOT,
  port = 0,
  openBrowser = true,
  initialTab = 'network',
  focusHub = null,
  debounceMs = DEFAULT_SOURCE_DEBOUNCE_MS,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  return new Promise((resolve, reject) => {
    let boundPort = port;
    let printedStartup = false;
    let shuttingDown = false;
    let restarting = false;
    let restartQueued = false;
    /** @type {import('node:child_process').ChildProcess | null} */
    let activeProc = null;

    /** @param {boolean} isFirstBoot */
    const buildWorkerArgs = (isFirstBoot) => {
      const args = [entryScript, 'dashboard', '--port', String(boundPort), '--tab', initialTab];
      if (focusHub) args.push('--hub', focusHub);
      if (!isFirstBoot || !openBrowser) args.push('--no-open');
      return args;
    };

    /** @param {boolean} isFirstBoot */
    const spawnDashboardWorker = (isFirstBoot) =>
      new Promise((doneSpawn, failSpawn) => {
        const child = spawn(process.execPath, buildWorkerArgs(isFirstBoot), {
          cwd,
          env: { ...env, RULEBOOK_DASHBOARD_WORKER: '1' },
          stdio: ['ignore', 'pipe', 'inherit'],
          windowsHide: true,
        });
        activeProc = child;

        let buf = '';
        let resolvedReady = false;
        child.stdout.on('data', (chunk) => {
          if (!resolvedReady) {
            buf += chunk.toString('utf8');
            try {
              const parsed = /** @type {unknown} */ (JSON.parse(buf.trim()));
              if (parsed && typeof parsed === 'object' && 'port' in parsed && typeof parsed.port === 'number') {
                resolvedReady = true;
                boundPort = parsed.port;
                if (!printedStartup) {
                  printedStartup = true;
                  process.stdout.write(`${JSON.stringify({ ...parsed, hotReload: true }, null, 2)}\n`);
                }
                doneSpawn(child);
              }
            } catch {
              // wait for complete JSON block
            }
          }
        });

        child.once('error', (err) => {
          if (!resolvedReady) failSpawn(err);
        });

        child.once('close', (code) => {
          if (!resolvedReady) {
            failSpawn(new Error(`Dashboard worker exited before binding port (code ${code ?? 'null'})`));
          }
        });
      });

    /** @param {import('node:child_process').ChildProcess | null} child @returns {Promise<void>} */
    const stopWorker = async (child) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((stopped) => {
        const deadline = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 2000);
        deadline.unref();
        child.once('close', () => {
          clearTimeout(deadline);
          stopped(undefined);
        });
        if (!child.killed) child.kill('SIGTERM');
      });
    };

    const restartWorker = async () => {
      if (shuttingDown) return;
      if (restarting) {
        restartQueued = true;
        return;
      }
      restarting = true;
      try {
        await stopWorker(activeProc);
        if (!shuttingDown) {
          await spawnDashboardWorker(false);
        }
      } catch {
        // Keep supervisor alive on transient port reuse race; next save retries cleanly
      } finally {
        restarting = false;
        if (restartQueued && !shuttingDown) {
          restartQueued = false;
          void restartWorker();
        }
      }
    };

    const sourceWatcher = createPluginSourceWatcher({
      pluginRoot,
      debounceMs,
      autoRebuildStudio: true,
      onBackendReload: () => {
        void restartWorker();
      },
      env,
    });

    const dispose = () => {
      sourceWatcher.close();
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
    };

    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      dispose();
      void stopWorker(activeProc).then(resolve, reject);
    };

    for (const sig of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
      process.once(sig, shutdown);
    }

    spawnDashboardWorker(true).catch((err) => {
      dispose();
      reject(err);
    });
  });
}
