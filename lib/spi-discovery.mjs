import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_HARNESSES, VALID_HARNESSES } from './frontmatter.mjs';
import { resolveSpiHome, expandTilde, readJsonSafe, getTransportCfg, discoverContractCandidates } from './spi-directory.mjs';
import { discoveryResult } from './spi-decode.mjs';
/** @import { DiscoveryOptions, DetectOptions, DiscoveryPlan, DiscoveryParams, DiscoveryOp, DiscoveryResult, DiscoveryRequest, Winner, Invocation, ResolvedHomes, Detection, Explanation, HarnessRecord } from './spi-directory-contracts.mjs' */

export const RULEBOOK_PLUGIN_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = readJsonSafe(path.join(RULEBOOK_PLUGIN_ROOT, 'package.json'));
if (!pkg || typeof pkg !== 'object' || !('version' in pkg) || typeof pkg.version !== 'string') {
  throw new Error('Missing Rulebook package version');
}
export const RULEBOOK_PKG = { version: pkg.version };

export const SPI_VERSION = '0.2';
export const HARNESS_DISCOVERY_CONTRACT = 'harness-discovery@1';
export const HARNESS_DISCOVERY_CONTRACT_RANGE = '^1.0.0';
const BIND_ENV_VAR = 'HARNESS_SPI_BIND_HARNESS_DISCOVERY_V1';

/** @param {DiscoveryResult} result @param {NodeJS.ProcessEnv} env @returns {DiscoveryResult} */
function expandDiscovery(result, env) {
  const homes = Object.fromEntries(Object.entries(result.homes ?? {}).map(([id, home]) => [id, expandTilde(home, env)]));
  /** @type {Record<string, HarnessRecord>} */
  const harnesses = {};
  for (const [id, record] of Object.entries(result.harnesses ?? {})) {
    harnesses[id] = record.configDir ? { ...record, configDir: expandTilde(record.configDir, env) } : record;
  }
  return { ...result, homes, harnesses };
}

/** @param {DiscoveryOptions} [options] @returns {DiscoveryPlan} */
function resolveDiscoveryCandidate({ env = process.env, workspaceRoot = null, provider = null, contractRange = HARNESS_DISCOVERY_CONTRACT_RANGE } = {}) {
  // Tier 1: Programmatic Constructor DI
  if (provider && typeof provider === 'object') {
    const ver = provider.contractVersion || '1.0.0';
    return {
      tier: 'injected',
      directive: provider.id || 'injected-provider',
      winner: { kind: 'injected', id: provider.id || 'injected-provider', contractVersion: ver, provider },
      candidates: [{ id: provider.id || 'injected-provider', status: 'selected', tier: 'injected', contractVersion: ver, transport: 'injected' }],
    };
  }

  // Tier 2: Environment override directive
  const envRaw = env[BIND_ENV_VAR] ? String(env[BIND_ENV_VAR]).trim() : null;
  if (envRaw === 'builtin' || envRaw === 'disabled') {
    return { tier: 'env', directive: envRaw, winner: null, candidates: [{ id: envRaw, status: 'directive', tier: 'env' }] };
  }

  const { envVal, wsBind, userBind, eligible, candidates } = discoverContractCandidates({
    contractId: HARNESS_DISCOVERY_CONTRACT,
    env,
    workspaceRoot,
    contractRange,
    bindEnvVar: BIND_ENV_VAR,
    requireSyncDiscoveryTransport: true,
  });

  if (envVal) {
    const hit = eligible.find((e) => e.id === envVal);
    if (hit) return { tier: 'env', directive: envVal, winner: hit, candidates };
  }
  if (wsBind) {
    const pref = Array.isArray(wsBind.preferred) ? wsBind.preferred : wsBind.provider ? [wsBind.provider] : [];
    for (const id of pref) {
      if (id === 'builtin' || id === 'disabled') return { tier: 'workspace', directive: id, winner: null, candidates };
      const hit = eligible.find((e) => e.id === id);
      if (hit) return { tier: 'workspace', directive: id, winner: hit, candidates };
    }
  }
  if (userBind?.provider) {
    if (userBind.provider === 'builtin' || userBind.provider === 'disabled') {
      return { tier: 'user-binding', directive: userBind.provider, winner: null, candidates };
    }
    const hit = eligible.find((e) => e.id === userBind.provider);
    if (hit) return { tier: 'user-binding', directive: userBind.provider, winner: hit, candidates };
  }
  if (eligible[0]) {
    return { tier: 'auto-priority', directive: eligible[0].id, winner: eligible[0], candidates };
  }
  return { tier: 'fallback', directive: 'builtin', winner: null, candidates };
}

/** @param {Winner | null} winner @param {DiscoveryOp} op @param {DiscoveryParams} params
 * @param {NodeJS.ProcessEnv} env @returns {Invocation | null} */
function invokeDiscoverySync(winner, op, params, env) {
  if (!winner) return null;
  if (winner.kind === 'injected') {
    const provider = winner.provider;
    const result = provider.invoke ? provider.invoke(op, params) : provider[op]?.(params);
    if (!discoveryResult(result)) return null;
    return { ok: true, provider: winner.id, transport: 'injected', result };
  }

  const desc = winner.descriptor;
  const route =
    desc.transport === 'hybrid'
      ? desc.opRouting?.[op] || Object.keys(desc.transports || {})
      : [desc.transport];

  for (const kind of route) {
    if (kind === 'state') {
      const cfg = getTransportCfg(desc, 'state');
      const regFile = cfg?.registryFile ? expandTilde(cfg.registryFile, env) : null;
      const reg = regFile ? readJsonSafe(regFile) : null;
      if (!cfg || !discoveryResult(reg)) continue;
      const harnesses = expandDiscovery(reg, env).harnesses ?? {};
      if (op === 'detect') {
        const detected = new Set(Array.isArray(reg.detectedIds) ? reg.detectedIds : []);
        if (params.scope === 'project' && params.repoRoot && cfg.workspacesDir) {
          const h = crypto.createHash('sha256').update(path.resolve(params.repoRoot), 'utf8').digest('hex').slice(0, 12);
          const ws = readJsonSafe(path.join(expandTilde(cfg.workspacesDir, env), `${h}.json`));
          if (discoveryResult(ws) && Array.isArray(ws.detectedIds)) {
            for (const id of ws.detectedIds) detected.add(id);
            for (const [k, v] of Object.entries(expandDiscovery(ws, env).harnesses || {})) {
              harnesses[k] = { ...(harnesses[k] || {}), ...v };
            }
          }
        }
        return { ok: true, provider: desc.id, transport: 'state', result: { detectedIds: [...detected], harnesses, updatedAt: reg.updatedAt || null } };
      }
      if (op === 'resolve-homes') {
        /** @type {Record<string, string>} */
        const homes = {};
        for (const [k, v] of Object.entries(harnesses)) {
          if (v?.configDir) homes[k] = expandTilde(v.configDir, env);
        }
        return { ok: true, provider: desc.id, transport: 'state', result: { homes, updatedAt: reg.updatedAt || null } };
      }
    }

    if (kind === 'static') {
      const cfg = getTransportCfg(desc, 'static');
      if (!cfg) continue;
      const exp = cfg;
      if (op === 'detect' && exp.detect) {
        return { ok: true, provider: desc.id, transport: 'static', result: expandDiscovery(exp.detect, env) };
      }
      if (op === 'resolve-homes') {
        if (exp['resolve-homes']) return { ok: true, provider: desc.id, transport: 'static', result: expandDiscovery(exp['resolve-homes'], env) };
        /** @type {Record<string, string>} */
        const homes = {};
        for (const [k, v] of Object.entries(exp.detect?.harnesses || {})) {
          if (v?.configDir) homes[k] = expandTilde(v.configDir, env);
        }
        return { ok: true, provider: desc.id, transport: 'static', result: { homes } };
      }
    }

    if (kind === 'exec') {
      const cfg = getTransportCfg(desc, 'exec');
      if (!cfg?.command) continue;
      /** @type {DiscoveryRequest} */
      const req = {
        spi: SPI_VERSION,
        id: `rb_${crypto.randomBytes(4).toString('hex')}`,
        contract: HARNESS_DISCOVERY_CONTRACT,
        contractVersion: winner.contractVersion || '1.0.0',
        op,
        params,
        context: { caller: `rulebook@${RULEBOOK_PKG.version}` },
      };
      const out = spawnSync(cfg.command, Array.isArray(cfg.args) ? cfg.args : [], {
        env: { ...env, ...(cfg.env || {}), HARNESS_SPI_VERSION: SPI_VERSION },
        input: `${JSON.stringify(req)}\n`,
        encoding: 'utf8',
        timeout: Math.max(250, Number(cfg.timeoutMs) || 3000),
        shell: false,
      });
      if (out.status === 0 && !out.error && out.stdout) {
        try {
          const lines = out.stdout.trim().split('\n').filter(Boolean);
          const parsed = /** @type {unknown} */ (JSON.parse(lines.at(-1) ?? ''));
          if (parsed && typeof parsed === 'object' && 'ok' in parsed && parsed.ok === true &&
              'result' in parsed && discoveryResult(parsed.result)) {
            return { ok: true, provider: desc.id, transport: 'exec', result: expandDiscovery(parsed.result, env) };
          }
        } catch {
          // fall through to next transport or built-in fallback
        }
      }
    }
  }
  return null;
}

/** @param {DiscoveryOptions} [options] @returns {ResolvedHomes} */
export function resolveHarnessHomesFromSpi({ env = process.env, workspaceRoot = null, provider = null } = {}) {
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  const plan = resolveDiscoveryCandidate({ env, workspaceRoot, provider });
  const invoked = invokeDiscoverySync(plan.winner, 'resolve-homes', {}, env);
  const spiHomes = invoked?.ok ? invoked.result?.homes || {} : {};
  /** @param {string} id */
  const fromSpi = (id) => (spiHomes?.[id] ? path.resolve(expandTilde(spiHomes[id], env)) : null);

  return {
    claude: path.resolve(env['CLAUDE_CONFIG_DIR'] || fromSpi('claude') || path.join(home, '.claude')),
    codex: path.resolve(env['CODEX_HOME'] || fromSpi('codex') || path.join(home, '.codex')),
    antigravity: path.resolve(env['GEMINI_CONFIG_DIR'] || fromSpi('antigravity') || path.join(home, '.gemini', 'config')),
    cursor: path.resolve(env['CURSOR_CONFIG_DIR'] || fromSpi('cursor') || path.join(home, '.cursor')),
    copilot: path.resolve(env['COPILOT_CONFIG_DIR'] || fromSpi('copilot') || path.join(home, '.copilot')),
    windsurf: path.resolve(env['WINDSURF_CONFIG_DIR'] || fromSpi('windsurf') || path.join(home, '.codeium', 'windsurf')),
    provider: invoked?.ok ? invoked.provider : 'builtin-marker-discovery',
    tier: invoked?.ok ? plan.tier : 'fallback',
    transport: invoked?.ok ? invoked.transport : 'builtin',
    updatedAt: invoked?.result?.updatedAt || null,
  };
}

// Contract-bound harness discovery consumer with built-in fallback (zero concrete provider coupling).
/** @param {DetectOptions} [options] @returns {Detection} */
export function detectActiveHarnesses({ scope = 'global', repoRoot = null, env = process.env, provider = null } = {}) {
  const plan = resolveDiscoveryCandidate({ env, workspaceRoot: repoRoot, provider });
  /** @type {Set<string>} */
  const detected = new Set();
  const sources = [];
  let activeProvider = 'builtin-marker-discovery';
  let activeTransport = 'builtin';
  let updatedAt = null;

  const invoked = invokeDiscoverySync(plan.winner, 'detect', { scope, repoRoot: repoRoot ? path.resolve(repoRoot) : null }, env);
  if (invoked?.ok && invoked.result) {
    activeProvider = invoked.provider;
    activeTransport = invoked.transport;
    updatedAt = invoked.result.updatedAt || null;
    sources.push(`spi:${invoked.provider}:${invoked.transport}`);
    const harnessesMap = invoked.result.harnesses || {};
    for (const id of invoked.result.detectedIds || []) {
      const h = harnessesMap[id];
      const adapter = h?.adapter || h?.rulebookAdapter || id;
      if (VALID_HARNESSES.includes(adapter)) detected.add(adapter);
    }
  } else {
    sources.push('builtin-marker-discovery');
    const homes = resolveHarnessHomesFromSpi({ env, workspaceRoot: repoRoot, provider: null });
    for (const [id, dir] of Object.entries(homes)) {
      if (VALID_HARNESSES.includes(id) && dir && fs.existsSync(dir)) detected.add(id);
    }
  }

  // Always augment project scope with direct repo markers so fresh clones work deterministically
  if (scope === 'project' && repoRoot) {
    const absRepo = path.resolve(repoRoot);
    /** @type {[string, string[]][]} */
    const markerChecks = [
      ['claude', ['CLAUDE.md', '.claude']],
      ['codex', ['AGENTS.md', '.codex']],
      ['antigravity', ['.agents', 'GEMINI.md']],
      ['cursor', ['.cursor', '.cursorrules']],
      ['copilot', ['.github/copilot-instructions.md', '.github/instructions']],
      ['windsurf', ['.windsurf', '.windsurfrules']],
    ];
    for (const [id, markers] of markerChecks) {
      if (markers.some((m) => fs.existsSync(path.join(absRepo, m)))) detected.add(id);
    }
  }

  if (detected.size === 0) {
    for (const h of CORE_HARNESSES) detected.add(h);
  }

  const ordered = VALID_HARNESSES.filter((h) => detected.has(h));
  return {
    ok: true,
    scope,
    harnesses: ordered,
    sources,
    contract: HARNESS_DISCOVERY_CONTRACT,
    provider: activeProvider,
    tier: invoked?.ok ? plan.tier : 'fallback',
    transport: activeTransport,
    providerAvailable: Boolean(invoked?.ok),
    updatedAt,
    candidates: plan.candidates,
  };
}

/** @param {DiscoveryOptions} [options] @returns {Explanation} */
export function explainHarnessDiscovery({ env = process.env, workspaceRoot = null, provider = null, contractRange = HARNESS_DISCOVERY_CONTRACT_RANGE } = {}) {
  const plan = resolveDiscoveryCandidate({ env, workspaceRoot, provider, contractRange });
  return {
    ok: true,
    contract: HARNESS_DISCOVERY_CONTRACT,
    contractRange,
    spiHome: resolveSpiHome(env),
    winningTier: plan.tier,
    directive: plan.directive,
    winner: plan.winner
      ? {
          id: plan.winner.id,
          contractVersion: plan.winner.contractVersion || '1.0.0',
          transport: plan.winner.kind === 'injected' ? 'injected' : plan.winner.descriptor.transport,
          features: plan.winner.kind === 'injected' ? plan.winner.provider.features || [] : plan.winner.descriptor.features || [],
        }
      : { id: 'builtin-marker-discovery', contractVersion: '1.0.0', transport: 'builtin', features: ['detect', 'resolve-homes'] },
    candidates: plan.candidates,
  };
}
