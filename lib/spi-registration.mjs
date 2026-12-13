import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSpiHome, spiContractDir } from './spi-directory.mjs';
import { VALID_HARNESSES } from './frontmatter.mjs';
import { RULEBOOK_PLUGIN_ROOT, RULEBOOK_PKG, SPI_VERSION, HARNESS_DISCOVERY_CONTRACT } from './spi-discovery.mjs';
/** @import { Isolation, RegistrationSpec, RegisterOptions, SuppressionOptions, Registered, Subscribed, RegisteredDescriptor, EchoSuppression, Subscription } from './spi-registration-contracts.mjs' */

export const POLICY_GUARD_CONTRACT = 'policy-guard@1';
export const POLICY_GUARD_CONTRACT_VERSION = '1.0.0';
export const POLICY_GUARD_CONTRACT_RANGE = '^1.0.0';
export const RULEBOOK_ENGINE_CONTRACT = 'rulebook-engine@0.1';
export const RULEBOOK_ENGINE_CONTRACT_VERSION = '0.1.0';
export const CONTEXT_PROVIDER_CONTRACT = 'context-provider@1';
export const CONTEXT_PROVIDER_CONTRACT_VERSION = '1.0.0';

/** @template {RegisteredDescriptor | Subscription | EchoSuppression} T
 * @param {string} file @param {T} payload @returns {string} */
function writeJsonAtomic(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // ignore
    }
  }
  return file;
}

/** @param {NodeJS.ProcessEnv} [env] @returns {Isolation} */
export function checkSpiRegistrationIsolation(env = process.env) {
  if (env['RULEBOOK_FORCE_SPI_REGISTER'] === '1') {
    return { isolated: false, reason: null };
  }
  const hasCustomSpiHome = Boolean(env['HARNESS_SPI_HOME'] && String(env['HARNESS_SPI_HOME']).trim());
  if (hasCustomSpiHome) {
    return { isolated: false, reason: null };
  }

  const realHome = path.resolve(os.homedir());
  const realRulebookHome = path.join(realHome, '.config', 'rulebook');
  const realSpiHome = path.join(realHome, '.config', 'harness-spi');
  const targetSpiHome = resolveSpiHome(env);

  const rawRbHome = env['RULEBOOK_HOME'] ? String(env['RULEBOOK_HOME']).trim() : '';
  if (rawRbHome && path.resolve(rawRbHome) !== realRulebookHome) {
    return { isolated: true, reason: 'isolated-rulebook-home-without-spi-home' };
  }

  const rawHome = env['HOME'] ? String(env['HOME']).trim() : '';
  const rawUserProfile = env['USERPROFILE'] ? String(env['USERPROFILE']).trim() : '';
  const effectiveEnvHome = rawHome || rawUserProfile;
  if (effectiveEnvHome && path.resolve(effectiveEnvHome) !== realHome && targetSpiHome === realSpiHome) {
    return { isolated: true, reason: 'isolated-home-resolving-to-global-spi-home' };
  }

  return { isolated: false, reason: null };
}

/** @param {RegistrationSpec} spec @returns {Registered} */
function registerExecProviderDescriptor({
  contract,
  contractVersion,
  id,
  name,
  priority = 100,
  stage = 'default',
  features,
  scriptRelPath,
  timeoutMs = 5000,
  env = process.env,
  enabled = true,
}) {
  const isolation = checkSpiRegistrationIsolation(env);
  if (isolation.isolated) {
    return { ok: true, skipped: true, reason: isolation.reason };
  }
  const file = path.join(spiContractDir(contract, env), 'providers', `${id}.json`);
  const scriptPath = path.join(RULEBOOK_PLUGIN_ROOT, ...scriptRelPath);
  /** @type {RegisteredDescriptor} */
  const descriptor = {
    spiVersion: SPI_VERSION,
    contract,
    contractVersion,
    id,
    name,
    version: RULEBOOK_PKG.version,
    enabled: Boolean(enabled),
    priority,
    stage,
    features,
    transport: 'exec',
    exec: {
      command: process.execPath,
      args: [scriptPath],
      timeoutMs,
    },
    health: {
      mode: 'file-exists',
      path: scriptPath,
    },
    metadata: {
      registeredBy: `ryanhelms/rulebook@${RULEBOOK_PKG.version}`,
      registeredAt: new Date().toISOString(),
    },
  };
  writeJsonAtomic(file, descriptor);
  return { ok: true, file, descriptor };
}

// Register Rulebook's event subscription directly under the neutral contract directory (provider-independent!).
/** @param {RegisterOptions} [options] @returns {Subscribed} */
export function registerDiscoverySubscription({ env = process.env, enabled = true } = {}) {
  const isolation = checkSpiRegistrationIsolation(env);
  if (isolation.isolated) {
    return { ok: true, skipped: true, reason: isolation.reason };
  }
  const subFile = path.join(spiContractDir(HARNESS_DISCOVERY_CONTRACT, env), 'subscriptions', 'rulebook.json');
  const entryScript = path.join(RULEBOOK_PLUGIN_ROOT, 'scripts', 'rulebook.mjs');
  /** @type {Subscription} */
  const payload = {
    spiVersion: SPI_VERSION,
    id: 'rulebook',
    contract: HARNESS_DISCOVERY_CONTRACT,
    enabled: Boolean(enabled),
    description: 'Auto-absorb external edits to native harness instruction/rule/policy files into canonical Rulebook',
    events: ['instruction.changed', 'policy.changed'],
    filter: {
      scopes: ['global', 'project'],
      harnesses: VALID_HARNESSES,
    },
    delivery: {
      transport: 'exec',
      command: process.execPath,
      args: [entryScript, 'absorb', '--from-spi-event'],
      timeoutMs: 15000,
    },
    debounceMs: 500,
    cooldownMs: 2000,
    registeredAt: new Date().toISOString(),
  };
  writeJsonAtomic(subFile, payload);
  return { ok: true, file: subFile, subscription: payload };
}

// Write a contract-scoped echo-loop suppression token BEFORE Rulebook projects native harness files.
/** @param {readonly string[]} [paths] @param {SuppressionOptions} [options] @returns {boolean} */
export function writeDiscoverySuppression(paths = [], { ttlMs = 3500, env = process.env } = {}) {
  try {
    if (checkSpiRegistrationIsolation(env).isolated) return false;
    const file = path.join(spiContractDir(HARNESS_DISCOVERY_CONTRACT, env), 'suppressions', 'rulebook.json');
    const now = Date.now();
    /** @type {EchoSuppression} */
    const payload = {
      spiVersion: SPI_VERSION,
      contract: HARNESS_DISCOVERY_CONTRACT,
      owner: 'rulebook',
      createdAt: now,
      expiresAt: now + Math.max(500, Number(ttlMs) || 3500),
      eventTypes: ['instruction.changed', 'policy.changed'],
      subjects: paths.map((p) => path.resolve(p)),
    };
    writeJsonAtomic(file, payload);
    return true;
  } catch {
    return false;
  }
}

// Register Rulebook itself as a policy-guard@1 SPI pipeline provider so sibling plugins/hooks can compose it!
/** @param {RegisterOptions} [options] @returns {Registered} */
export function registerPolicyGuardProvider({ env = process.env, enabled = true } = {}) {
  return registerExecProviderDescriptor({
    contract: POLICY_GUARD_CONTRACT,
    contractVersion: POLICY_GUARD_CONTRACT_VERSION,
    id: 'rulebook-execpolicy',
    name: 'Rulebook Canonical Policy Guard',
    priority: 100,
    stage: 'policy',
    features: ['evaluate-command', 'evaluate-network', 'evaluate-file-write', 'compound-shell'],
    scriptRelPath: ['scripts', 'spi-policy-guard.mjs'],
    timeoutMs: 2500,
    env,
    enabled,
  });
}

// Register Rulebook as the canonical rulebook-engine@0.1 SPI provider.
/** @param {RegisterOptions} [options] @returns {Registered} */
export function registerRulebookEngineProvider({ env = process.env, enabled = true } = {}) {
  return registerExecProviderDescriptor({
    contract: RULEBOOK_ENGINE_CONTRACT,
    contractVersion: RULEBOOK_ENGINE_CONTRACT_VERSION,
    id: 'rulebook',
    name: 'Rulebook Canonical Engine',
    priority: 100,
    stage: 'default',
    features: ['status', 'effective-rules', 'sync', 'subscribe', 'explain'],
    scriptRelPath: ['scripts', 'spi-provider.mjs'],
    timeoutMs: 10000,
    env,
    enabled,
  });
}

// Register Rulebook as a context-provider@1 SPI collection contributor.
/** @param {RegisterOptions} [options] @returns {Registered} */
export function registerContextProvider({ env = process.env, enabled = true } = {}) {
  return registerExecProviderDescriptor({
    contract: CONTEXT_PROVIDER_CONTRACT,
    contractVersion: CONTEXT_PROVIDER_CONTRACT_VERSION,
    id: 'rulebook',
    name: 'Rulebook Effective Rules Context',
    priority: 85,
    stage: 'default',
    features: ['collect', 'budget-aware'],
    scriptRelPath: ['scripts', 'spi-provider.mjs'],
    timeoutMs: 3000,
    env,
    enabled,
  });
}
