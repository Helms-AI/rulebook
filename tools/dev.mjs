#!/usr/bin/env node
// Cross-harness zero-install plugin development & debugging helper.
//
// Uses each harness's official live-dev mechanism first and bridges gaps cleanly:
//   - Claude Code:  `claude --plugin-dir <repo>` (overrides installed copy, live `/reload-plugins`)
//   - Antigravity:  `.agents/plugins.json` (workspace auto-load) + `~/.gemini/config/plugins.json` (global live-load)
//   - OpenAI Codex: `-c mcp_servers.<name>...` (zero-install live MCP) + optional clean staged local marketplace
//                   (`--sync-plugin`, copying only vendor.json outputs without `.git/`)
//
// Zero external dependencies; reads plugin metadata dynamically from manifests so the
// same script can be adopted across all ryanhelms/* plugin repositories.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function commandExists(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    stdio: 'ignore',
  });
  return res.status === 0;
}

function loadPluginMeta(repoRoot = REPO_ROOT) {
  const claude = readJson(path.join(repoRoot, '.claude-plugin', 'plugin.json'));
  const codex = readJson(path.join(repoRoot, '.codex-plugin', 'plugin.json'));
  const cursor = readJson(path.join(repoRoot, '.cursor-plugin', 'plugin.json'));
  const antigravity = readJson(path.join(repoRoot, '.antigravity-plugin', 'plugin.json'));
  const pkg = readJson(path.join(repoRoot, 'package.json'));
  const sitePkg = readJson(path.join(repoRoot, 'site', 'package.json'));
  const siteMeta = readJson(path.join(repoRoot, 'site', 'plugin.site.json'));
  const vendor = readJson(path.join(repoRoot, 'vendor.json'));
  const mcpConfig = readJson(path.join(repoRoot, 'mcp_config.json'));
  const claudeMcp = readJson(path.join(repoRoot, '.mcp.json'));
  const name = claude?.name || antigravity?.name || codex?.name || pkg?.name || path.basename(repoRoot);
  const envPrefix = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return {
    name,
    envPrefix,
    pluginRootEnvVar: `${envPrefix}_PLUGIN_ROOT`,
    version: claude?.version || pkg?.version || antigravity?.version || codex?.version || null,
    manifests: {
      'package.json': pkg,
      '.claude-plugin/plugin.json': claude,
      '.codex-plugin/plugin.json': codex,
      '.cursor-plugin/plugin.json': cursor,
      '.antigravity-plugin/plugin.json': antigravity,
      'site/package.json': sitePkg,
      'site/plugin.site.json': siteMeta,
    },
    vendor,
    mcpConfig,
    claudeMcp,
  };
}

function expandPluginRoot(str, repoRoot) {
  return String(str)
    .replace(/\$\{PLUGIN_ROOT\}/g, repoRoot)
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, repoRoot);
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function tomlStringArray(values) {
  return `[${values.map(tomlString).join(', ')}]`;
}

function resolveGeminiConfigDir(env = process.env) {
  return path.resolve(env.GEMINI_CONFIG_DIR || path.join(os.homedir(), '.gemini', 'config'));
}

function resolveClaudeConfigDir(env = process.env) {
  return path.resolve(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
}

function resolveCodexHome(env = process.env) {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function parseFlagArgs(argv) {
  const flags = {};
  const positional = [];
  const passthrough = [];
  let inPassthrough = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (inPassthrough) {
      passthrough.push(arg);
      continue;
    }
    if (arg === '--') {
      inPassthrough = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          next !== undefined &&
          !next.startsWith('-') &&
          ['cwd', 'stage-dir', 'marketplace'].includes(key)
        ) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional, passthrough };
}

export function buildClaudeCommand(repoRoot, { cwd = process.cwd(), debug = false, extraArgs = [] } = {}) {
  const meta = loadPluginMeta(repoRoot);
  const args = ['--plugin-dir', repoRoot];
  if (debug) args.push('--debug');
  args.push(...extraArgs);
  const env = {
    ...process.env,
    [meta.pluginRootEnvVar]: repoRoot,
  };
  return { command: 'claude', args, cwd: path.resolve(cwd), env, meta };
}

export function buildCodexCommand(
  repoRoot,
  { cwd = process.cwd(), extraArgs = [], env = process.env } = {},
) {
  const meta = loadPluginMeta(repoRoot);
  const args = [];
  const servers = meta.mcpConfig?.mcpServers ?? {};
  for (const [serverName, cfg] of Object.entries(servers)) {
    if (!cfg || !cfg.command) continue;
    const cmd = expandPluginRoot(cfg.command, repoRoot);
    const serverArgs = Array.isArray(cfg.args)
      ? cfg.args.map((a) => expandPluginRoot(a, repoRoot))
      : [];
    args.push('-c', `mcp_servers.${serverName}.command=${tomlString(cmd)}`);
    args.push('-c', `mcp_servers.${serverName}.args=${tomlStringArray(serverArgs)}`);
    if (cfg.env && typeof cfg.env === 'object') {
      for (const [k, v] of Object.entries(cfg.env)) {
        args.push('-c', `mcp_servers.${serverName}.env.${k}=${tomlString(expandPluginRoot(v, repoRoot))}`);
      }
    }
  }
  args.push(...extraArgs);
  return {
    command: 'codex',
    args,
    cwd: path.resolve(cwd),
    env: {
      ...env,
      [meta.pluginRootEnvVar]: repoRoot,
    },
    meta,
  };
}

export function stageCodexLocalMarketplace(repoRoot, { stageRoot, marketplaceName } = {}) {
  const meta = loadPluginMeta(repoRoot);
  const mpName = marketplaceName || `${meta.name}-dev`;
  const baseDir = path.resolve(
    stageRoot || path.join(os.tmpdir(), 'ryanhelms-codex-dev', meta.name),
  );
  const pluginDest = path.join(baseDir, 'plugins', meta.name);
  const outputs = meta.vendor?.output ?? [
    '.claude-plugin',
    '.codex-plugin',
    '.antigravity-plugin',
    '.mcp.json',
    'mcp_config.json',
    'lib',
    'references',
    'scripts',
    'skills',
    'package.json',
    'README.md',
    'LICENSE',
  ];

  fs.rmSync(baseDir, { recursive: true, force: true });
  fs.mkdirSync(pluginDest, { recursive: true });
  const copied = [];
  for (const rel of outputs) {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(pluginDest, rel), {
      recursive: true,
      filter: (f) => !f.endsWith('.gitkeep'),
    });
    copied.push(rel);
  }

  const catalogPath = path.join(baseDir, '.agents', 'plugins', 'marketplace.json');
  writeJson(catalogPath, {
    name: mpName,
    interface: {
      displayName: `${meta.name} (Local Dev)`,
    },
    plugins: [
      {
        name: meta.name,
        source: {
          source: 'local',
          path: `./plugins/${meta.name}`,
        },
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',
        },
        category: 'Development',
      },
    ],
  });

  return { stageDir: baseDir, marketplaceName: mpName, pluginName: meta.name, copied, catalogPath };
}

export function manageAntigravityGlobal(repoRoot, action = 'status', env = process.env) {
  const meta = loadPluginMeta(repoRoot);
  const geminiDir = resolveGeminiConfigDir(env);
  const manifestPath = path.join(geminiDir, 'plugins.json');
  const installedCopyDir = path.join(geminiDir, 'plugins', meta.name);
  const workspaceManifestPath = path.join(repoRoot, '.agents', 'plugins.json');
  const resolvedRepo = path.resolve(repoRoot);

  const raw = readJson(manifestPath);
  const manifest = raw && typeof raw === 'object' ? { ...raw } : {};
  const entries = Array.isArray(manifest.entries) ? [...manifest.entries] : [];
  const matchesRepo = (entry) =>
    entry &&
    typeof entry === 'object' &&
    typeof entry.path === 'string' &&
    path.resolve(geminiDir, entry.path) === resolvedRepo;

  const wasLinked = entries.some(matchesRepo);
  let changed = false;

  if (action === 'on') {
    if (!wasLinked) {
      entries.push({ path: resolvedRepo });
      manifest.entries = entries;
      writeJson(manifestPath, manifest);
      changed = true;
    }
  } else if (action === 'off') {
    if (wasLinked) {
      manifest.entries = entries.filter((e) => !matchesRepo(e));
      writeJson(manifestPath, manifest);
      changed = true;
    }
  } else if (action !== 'status') {
    throw new Error(`Unknown antigravity action "${action}". Expected status | on | off.`);
  }

  const linked = action === 'on' ? true : action === 'off' ? false : wasLinked;
  const installedShadowExists = fs.existsSync(installedCopyDir);
  return {
    ok: true,
    action,
    changed,
    plugin: meta.name,
    repoRoot: resolvedRepo,
    workspaceAutoLoad: fs.existsSync(workspaceManifestPath),
    workspaceManifestPath,
    globalManifestPath: manifestPath,
    globalLinked: linked,
    installedShadowExists,
    installedCopyDir,
    warning: installedShadowExists
      ? `${installedCopyDir} exists and takes precedence over global ${manifestPath}. Remove or disable it if you want Antigravity to load live from ${resolvedRepo} globally.`
      : null,
  };
}

function smokeTestMcpServer(command, args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let stderr = '';
    let buf = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ ok: false, error: 'MCP smoke test timed out after 15s', stderr });
    }, 15000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          responses.push(JSON.parse(line));
        } catch {
          // ignore non-JSON debug lines
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const byId = new Map(responses.map((r) => [r.id, r]));
      const initRes = byId.get(1)?.result;
      const pingRes = byId.get(2)?.result;
      const statusRaw = byId.get(3)?.result?.content?.[0]?.text;
      let statusJson = null;
      if (statusRaw) {
        try {
          statusJson = JSON.parse(statusRaw);
        } catch {
          // optional
        }
      }
      resolve({
        ok: code === 0 && Boolean(initRes?.serverInfo?.name) && pingRes !== undefined,
        exitCode: code,
        serverInfo: initRes?.serverInfo ?? null,
        pluginRoot: statusJson?.pluginRoot ?? null,
        stderr: stderr.trim() || null,
      });
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'rules_status', arguments: {} } },
    ];
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

function inspectShadowing(repoRoot, env = process.env) {
  const meta = loadPluginMeta(repoRoot);
  const claudeInstalledFile = path.join(resolveClaudeConfigDir(env), 'plugins', 'installed_plugins.json');
  const claudeInstalled = readJson(claudeInstalledFile);
  const claudeMatches = [];
  if (claudeInstalled?.plugins && typeof claudeInstalled.plugins === 'object') {
    for (const key of Object.keys(claudeInstalled.plugins)) {
      if (key === meta.name || key.startsWith(`${meta.name}@`)) {
        claudeMatches.push(key);
      }
    }
  }

  const codexCacheDir = path.join(resolveCodexHome(env), 'plugins', 'cache');
  const codexCached = [];
  if (fs.existsSync(codexCacheDir)) {
    for (const mp of fs.readdirSync(codexCacheDir, { withFileTypes: true })) {
      if (!mp.isDirectory()) continue;
      const pluginDir = path.join(codexCacheDir, mp.name, meta.name);
      if (fs.existsSync(pluginDir)) codexCached.push(`${meta.name}@${mp.name}`);
    }
  }

  const agy = manageAntigravityGlobal(repoRoot, 'status', env);

  return {
    claude: {
      installedCopies: claudeMatches,
      note: claudeMatches.length > 0
        ? '--plugin-dir silently overrides installed marketplace copies while active.'
        : 'No installed marketplace copy; --plugin-dir loads cleanly.',
    },
    codex: {
      cachedCopies: codexCached,
      note: `${meta.pluginRootEnvVar}=${repoRoot} redirects cached .mcp.json launchers to live repo code; default dev:codex uses -c mcp_servers without installing.`,
    },
    antigravity: {
      workspaceAutoLoad: agy.workspaceAutoLoad,
      globalLinked: agy.globalLinked,
      installedShadowExists: agy.installedShadowExists,
      warning: agy.warning,
    },
  };
}

export async function runCheck(repoRoot = REPO_ROOT, { skipTest = false, env = process.env } = {}) {
  const meta = loadPluginMeta(repoRoot);
  const checks = [];

  // 1. Manifest version parity
  const versionEntries = Object.entries(meta.manifests)
    .filter(([, obj]) => obj !== null)
    .map(([file, obj]) => [file, obj.version]);
  const uniqueVersions = new Set(versionEntries.map(([, v]) => v));
  const versionsOk = versionEntries.length > 0 && uniqueVersions.size === 1 && !uniqueVersions.has(undefined);
  checks.push({
    name: 'manifest-versions',
    ok: versionsOk,
    details: Object.fromEntries(versionEntries),
  });

  // 2. Workspace Antigravity auto-discovery & vendor.json isolation
  const wsManifestPath = path.join(repoRoot, '.agents', 'plugins.json');
  const wsManifest = readJson(wsManifestPath);
  const wsOk = Boolean(
    wsManifest?.entries?.some((e) => e && typeof e.path === 'string' && path.resolve(repoRoot, e.path) === path.resolve(repoRoot)),
  );
  const vendorExcludesDev = !(meta.vendor?.output ?? []).some(
    (p) => p === '.agents' || p.startsWith('.agents/') || p === 'tools' || p.startsWith('tools/'),
  );
  checks.push({
    name: 'antigravity-workspace-manifest',
    ok: wsOk && vendorExcludesDev,
    details: { workspacePluginsJson: wsOk, excludedFromVendorOutput: vendorExcludesDev },
  });

  // 3. Unit tests
  if (!skipTest) {
    const testRes = spawnSync('npm', ['test'], { cwd: repoRoot, env, encoding: 'utf8' });
    checks.push({
      name: 'npm-test',
      ok: testRes.status === 0,
      exitCode: testRes.status,
      error: testRes.status === 0 ? null : (testRes.stderr || testRes.stdout).trim(),
    });
  }

  // 4. Claude strict validation (stages vendor.json output when present so repo-level CLAUDE.md
  //    from project rulebook projections does not trigger a false plugin-root warning)
  if (commandExists('claude')) {
    let targetDir = repoRoot;
    let stageRoot = null;
    try {
      if (Array.isArray(meta.vendor?.output) && meta.vendor.output.length > 0) {
        stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebook-claude-validate-'));
        targetDir = path.join(stageRoot, meta.name);
        fs.mkdirSync(targetDir, { recursive: true });
        for (const rel of meta.vendor.output) {
          const src = path.join(repoRoot, rel);
          if (fs.existsSync(src)) fs.cpSync(src, path.join(targetDir, rel), { recursive: true });
        }
      }
      const res = spawnSync('claude', ['plugin', 'validate', '--strict', targetDir], {
        cwd: repoRoot,
        env,
        encoding: 'utf8',
      });
      checks.push({
        name: 'claude-validate',
        ok: res.status === 0,
        staged: Boolean(stageRoot),
        exitCode: res.status,
        error: res.status === 0 ? null : (res.stderr || res.stdout).trim(),
      });
      if (fs.existsSync(path.join(repoRoot, 'hooks', 'register.tsx'))) {
        const modTestRes = spawnSync('claude', ['plugin', 'test', repoRoot], {
          cwd: repoRoot,
          env,
          encoding: 'utf8',
        });
        checks.push({
          name: 'claude-mod-test',
          ok: modTestRes.status === 0,
          exitCode: modTestRes.status,
          error: modTestRes.status === 0 ? null : (modTestRes.stderr || modTestRes.stdout).trim(),
        });
      }
    } finally {
      if (stageRoot) fs.rmSync(stageRoot, { recursive: true, force: true });
    }
  } else {
    checks.push({ name: 'claude-validate', ok: true, skipped: true, reason: 'claude CLI not found' });
  }

  // 5. Antigravity validation (multi-tool filtered per Antigravity CI docs)
  if (commandExists('agy')) {
    const res = spawnSync('agy', ['plugin', 'validate', '--json', repoRoot], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    });
    let agyOk = res.status === 0;
    let findings = [];
    try {
      const parsed = JSON.parse(res.stdout);
      const manifest = parsed.manifest;
      findings = (parsed.findings ?? []).filter(
        (f) =>
          f.severity === 'error' ||
          (f.severity === 'warning' &&
            !['.mcp.json', 'mcp.json', 'AGENTS.md'].includes(f.file) &&
            (f.file !== 'plugin.json' || manifest === 'plugin.json')),
      );
      agyOk = findings.length === 0;
    } catch {
      // fall back to exit code
    }
    checks.push({ name: 'antigravity-validate', ok: agyOk, findings });
  } else {
    checks.push({ name: 'antigravity-validate', ok: true, skipped: true, reason: 'agy CLI not found' });
  }

  // 6. Direct MCP smoke test (mcp_config.json with ${PLUGIN_ROOT} -> repoRoot)
  const directServers = meta.mcpConfig?.mcpServers ?? {};
  for (const [serverName, cfg] of Object.entries(directServers)) {
    if (!cfg?.command) continue;
    const cmd = expandPluginRoot(cfg.command, repoRoot);
    const args = (cfg.args ?? []).map((a) => expandPluginRoot(a, repoRoot));
    const res = await smokeTestMcpServer(cmd, args, { ...env, RULEBOOK_NO_AUTO_BOOTSTRAP: '1', [meta.pluginRootEnvVar]: repoRoot }, repoRoot);
    const rootOk = !res.pluginRoot || path.resolve(res.pluginRoot) === path.resolve(repoRoot);
    checks.push({
      name: `mcp-direct:${serverName}`,
      ok: res.ok && rootOk,
      serverInfo: res.serverInfo,
      pluginRoot: res.pluginRoot,
      error: res.ok && rootOk ? null : res.error || `pluginRoot mismatch: ${res.pluginRoot}`,
    });
  }

  // 7. Inline launcher MCP smoke test (.mcp.json simulating Codex literal ${CLAUDE_PLUGIN_ROOT})
  const claudeServers = meta.claudeMcp?.mcpServers ?? {};
  for (const [serverName, cfg] of Object.entries(claudeServers)) {
    if (!cfg?.command) continue;
    const res = await smokeTestMcpServer(
      cfg.command,
      cfg.args ?? [],
      { ...env, RULEBOOK_NO_AUTO_BOOTSTRAP: '1', [meta.pluginRootEnvVar]: repoRoot },
      repoRoot,
    );
    const rootOk = !res.pluginRoot || path.resolve(res.pluginRoot) === path.resolve(repoRoot);
    checks.push({
      name: `mcp-launcher:${serverName}`,
      ok: res.ok && rootOk,
      serverInfo: res.serverInfo,
      pluginRoot: res.pluginRoot,
      error: res.ok && rootOk ? null : res.error || `pluginRoot mismatch: ${res.pluginRoot}`,
    });
  }

  const shadowing = inspectShadowing(repoRoot, env);
  return {
    ok: checks.every((c) => c.ok),
    plugin: meta.name,
    version: meta.version,
    repoRoot,
    checks,
    shadowing,
  };
}

function execInteractive(command, args, { cwd, env }) {
  const res = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (res.error) {
    console.error(`dev: failed to run ${command}: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 0);
}

function usage() {
  console.log(`Usage: node tools/dev.mjs <command> [options]

Commands:
  check [--skip-test] [--json]
      Validate manifests, run tests, smoke-test live MCP servers from this repo,
      and inspect Claude/Codex/Antigravity shadowing.

  claude [--cwd <dir>] [--debug] [--dry-run] [-- <claude args...>]
      Launch Claude Code directly from this repo with --plugin-dir (zero install,
      overrides installed marketplace copy, supports /reload-plugins).

  codex [--cwd <dir>] [--sync-plugin [--no-launch]] [--clean-plugin] [--dry-run] [-- <codex args...>]
      Default: launch Codex with live repo MCP via -c mcp_servers (zero install).
      --sync-plugin: stage clean vendor.json output (no .git/) into a local Codex
                     dev marketplace, refresh install, and keep MCP pointed live at repo.
      --clean-plugin: remove the local dev Codex plugin & marketplace cleanly.

  antigravity [status | on | off] [--json]
      Manage global live-loading of this repo in ~/.gemini/config/plugins.json
      (workspace auto-load is already active via .agents/plugins.json).
`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    usage();
    return;
  }

  const { flags, positional, passthrough } = parseFlagArgs(rest);

  if (cmd === 'check') {
    const result = await runCheck(REPO_ROOT, { skipTest: Boolean(flags['skip-test']) });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Plugin: ${result.plugin} ${result.version} (${result.repoRoot})`);
      for (const c of result.checks) {
        const tag = c.skipped ? 'SKIP' : c.ok ? 'PASS' : 'FAIL';
        const extra = c.skipped
          ? ` (${c.reason})`
          : c.pluginRoot
            ? ` (pluginRoot=${c.pluginRoot})`
            : c.error
              ? ` — ${c.error}`
              : '';
        console.log(`  [${tag}] ${c.name}${extra}`);
      }
      console.log('\nHarness dev status:');
      console.log(`  Claude Code:  ${result.shadowing.claude.note}`);
      console.log(`  OpenAI Codex: ${result.shadowing.codex.note}`);
      console.log(
        `  Antigravity:  workspace .agents/plugins.json=${result.shadowing.antigravity.workspaceAutoLoad}, global plugins.json=${result.shadowing.antigravity.globalLinked}`,
      );
      if (result.shadowing.antigravity.warning) {
        console.log(`  WARNING:      ${result.shadowing.antigravity.warning}`);
      }
    }
    if (!result.ok) process.exit(1);
    return;
  }

  if (cmd === 'claude') {
    const targetCwd = flags.cwd || positional[0] || process.cwd();
    const extraArgs = [...(flags.cwd ? positional : positional.slice(1)), ...passthrough];
    const spec = buildClaudeCommand(REPO_ROOT, {
      cwd: targetCwd,
      debug: Boolean(flags.debug),
      extraArgs,
    });
    if (flags['dry-run']) {
      console.log(
        JSON.stringify(
          {
            command: spec.command,
            args: spec.args,
            cwd: spec.cwd,
            envOverrides: { [spec.meta.pluginRootEnvVar]: REPO_ROOT },
          },
          null,
          2,
        ),
      );
      return;
    }
    execInteractive(spec.command, spec.args, spec);
    return;
  }

  if (cmd === 'codex') {
    const meta = loadPluginMeta(REPO_ROOT);
    const mpName = flags.marketplace || `${meta.name}-dev`;
    const selector = `${meta.name}@${mpName}`;
    const stageDir = path.resolve(
      flags['stage-dir'] || path.join(os.tmpdir(), 'ryanhelms-codex-dev', meta.name),
    );

    if (flags['clean-plugin']) {
      if (flags['dry-run']) {
        console.log(JSON.stringify({ removePlugin: selector, removeMarketplace: mpName, stageDir }, null, 2));
        return;
      }
      spawnSync('codex', ['plugin', 'remove', selector], { stdio: 'inherit' });
      spawnSync('codex', ['plugin', 'marketplace', 'remove', mpName], { stdio: 'inherit' });
      fs.rmSync(stageDir, { recursive: true, force: true });
      console.log(`Removed Codex dev plugin ${selector} and staging dir ${stageDir}`);
      return;
    }

    const targetCwd = flags.cwd || positional[0] || process.cwd();
    const extraArgs = [...(flags.cwd ? positional : positional.slice(1)), ...passthrough];

    if (flags['sync-plugin']) {
      const staged = stageCodexLocalMarketplace(REPO_ROOT, {
        stageRoot: stageDir,
        marketplaceName: mpName,
      });
      if (flags['dry-run']) {
        console.log(JSON.stringify({ mode: 'sync-plugin', staged, selector, cwd: path.resolve(targetCwd) }, null, 2));
        return;
      }
      spawnSync('codex', ['plugin', 'remove', selector], { stdio: 'ignore' });
      spawnSync('codex', ['plugin', 'marketplace', 'remove', mpName], { stdio: 'ignore' });
      execFileSync('codex', ['plugin', 'marketplace', 'add', staged.stageDir], { stdio: 'inherit' });
      execFileSync('codex', ['plugin', 'add', selector], { stdio: 'inherit' });
      console.log(
        `Synced clean Codex dev plugin ${selector} (MCP still runs live from ${REPO_ROOT} via ${meta.pluginRootEnvVar}).`,
      );
      if (flags['no-launch']) return;
      execInteractive('codex', extraArgs, {
        cwd: path.resolve(targetCwd),
        env: { ...process.env, [meta.pluginRootEnvVar]: REPO_ROOT },
      });
      return;
    }

    const spec = buildCodexCommand(REPO_ROOT, { cwd: targetCwd, extraArgs });
    if (flags['dry-run']) {
      console.log(
        JSON.stringify(
          {
            command: spec.command,
            args: spec.args,
            cwd: spec.cwd,
            envOverrides: { [spec.meta.pluginRootEnvVar]: REPO_ROOT },
          },
          null,
          2,
        ),
      );
      return;
    }
    execInteractive(spec.command, spec.args, spec);
    return;
  }

  if (cmd === 'antigravity') {
    const action = positional[0] || 'status';
    const result = manageAntigravityGlobal(REPO_ROOT, action);
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Antigravity live dev (${result.plugin}):`);
      console.log(`  Workspace auto-load (.agents/plugins.json): ${result.workspaceAutoLoad ? 'active' : 'missing'}`);
      console.log(`  Global live-load (${result.globalManifestPath}): ${result.globalLinked ? 'enabled' : 'disabled'}${result.changed ? ' (updated)' : ''}`);
      if (result.warning) console.log(`  WARNING: ${result.warning}`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
