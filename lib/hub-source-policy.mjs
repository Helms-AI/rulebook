// Hub source policy and configuration guard.
//
// Streaming is the only enabled way to read or write a hub. The older sources (a local hub
// checkout named by an explicit path, a `.rules/local.json` binding, a registry path, a relative
// subscription path, and the git clone cache) are still in the code but are switched off.
// `RULEBOOK_HUB_SOURCES=all` switches them back on for one process.
//
// The guard half of this module reports every repository whose hub configuration differs from
// that standard, so one repository cannot quietly read a hub from somewhere else.

import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_FILE_NAME,
  LOCAL_CONFIG_FILE_NAME,
  RULES_DIR_NAME,
  loadConfig,
  loadGlobalConfig,
  loadProjectLocalConfig,
  saveProjectConfig,
  saveProjectLocalConfig,
} from './config.mjs';
import { loadMachineRegistry } from './registry.mjs';
import { isStreamableRemote, parseHubLocator } from './transports/index.mjs';

/** @typedef {'stream-only' | 'all'} HubSourceMode */

/**
 * @typedef {'explicit-path' | 'local-binding' | 'registry-path' | 'relative-path' | 'git-clone'} DisabledHubSourceKind
 */

/**
 * @typedef {Object} HubSourcePolicy
 * @property {HubSourceMode} mode
 * @property {boolean} streamOnly  true when every non-streaming hub source is switched off
 * @property {'default' | 'env'} decidedBy
 */

/**
 * @typedef {Object} IgnoredHubSource
 * @property {DisabledHubSourceKind} kind
 * @property {string} location  the path or remote that was skipped
 * @property {string} declaredIn  the file or flag that named it
 */

/**
 * @typedef {'local_binding' | 'unused_local_binding' | 'subscription_path' | 'non_stream_transport'
 *   | 'missing_remote' | 'unstreamable_remote' | 'remote_mismatch' | 'registry_path'
 *   | 'transport_env_override'} HubSourceFindingCode
 */

/**
 * @typedef {Object} HubSourceFinding
 * @property {HubSourceFindingCode} code
 * @property {'error' | 'warning'} severity
 * @property {string} hub  hub name the finding is about
 * @property {string} file  file that holds the non-standard setting
 * @property {string} message  what differs and what Rulebook does about it
 * @property {string} fix  the change that removes the finding
 * @property {boolean} fixable  true when `fixHubSourceConfig` can make that change
 */

/**
 * @typedef {Object} HubSourceAudit
 * @property {boolean} ok  true when no finding has severity "error"
 * @property {string} repoRoot
 * @property {HubSourcePolicy} policy
 * @property {HubSourceFinding[]} findings
 */

/**
 * @typedef {Object} HubSourceFixResult
 * @property {boolean} ok
 * @property {string} repoRoot
 * @property {HubSourceFindingCode[]} fixed
 * @property {HubSourceFinding[]} remaining
 * @property {string[]} filesChanged
 */

/**
 * @typedef {Object} HubSourceFleetAudit
 * @property {boolean} ok
 * @property {HubSourcePolicy} policy
 * @property {number} repoCount
 * @property {number} nonStandardCount
 * @property {HubSourceAudit[]} repos  only repositories with at least one finding
 */

export const HUB_SOURCES_ENV = 'RULEBOOK_HUB_SOURCES';
export const HUB_SOURCE_DISABLED_CODE = 'hub_source_disabled';

const NON_STREAM_TRANSPORTS = new Set(['git', 'local']);

/**
 * Read the hub source policy for one process.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {HubSourcePolicy}
 */
export function resolveHubSourcePolicy(env = process.env) {
  const raw = String(env?.[HUB_SOURCES_ENV] ?? '').trim().toLowerCase();
  if (raw === 'all') return { mode: 'all', streamOnly: false, decidedBy: 'env' };
  return { mode: 'stream-only', streamOnly: true, decidedBy: raw ? 'env' : 'default' };
}

/**
 * Under the stream-only policy, drop a `RULEBOOK_HUB_TRANSPORT=git|local` override so it cannot
 * push a streamable remote back onto the clone path.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function streamingEnv(env = process.env) {
  if (!resolveHubSourcePolicy(env).streamOnly) return env;
  const forced = String(env?.RULEBOOK_HUB_TRANSPORT ?? '').trim().toLowerCase();
  if (!NON_STREAM_TRANSPORTS.has(forced)) return env;
  const next = { ...env };
  delete next.RULEBOOK_HUB_TRANSPORT;
  return next;
}

/**
 * Under the stream-only policy a `git`, `local` or `auto` transport value carries no information:
 * the remote decides which streaming transport applies.
 *
 * @param {string | null | undefined} transport
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function streamingTransportHint(transport, env = process.env) {
  if (!transport || transport === 'stream' || transport === 'auto') return null;
  if (resolveHubSourcePolicy(env).streamOnly && NON_STREAM_TRANSPORTS.has(transport)) return null;
  return transport;
}

/**
 * Build the refusal returned when a disabled hub source is asked for.
 *
 * @param {DisabledHubSourceKind} kind
 * @param {string} location
 * @returns {{ ok: false, code: string, error: string }}
 */
export function disabledHubSourceError(kind, location) {
  const what = {
    'explicit-path': `the local hub directory "${location}"`,
    'local-binding': `the local hub checkout "${location}" bound in ${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}`,
    'registry-path': `the local hub checkout "${location}" from the machine registry`,
    'relative-path': `the relative hub path "${location}" in ${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`,
    'git-clone': `a git clone of "${location}"`,
  }[kind];
  return {
    ok: false,
    code: HUB_SOURCE_DISABLED_CODE,
    error:
      `Rulebook reads and writes hubs by streaming only, so it did not use ${what}. ` +
      'Give the hub a streamable remote such as "github:owner/repo". ' +
      `Set ${HUB_SOURCES_ENV}=all to switch the older sources back on for one command.`,
  };
}

/**
 * Describe each local source `resolveHub` skipped, as warnings a caller can show.
 *
 * @param {string} hubName
 * @param {IgnoredHubSource[]} ignored
 * @returns {string[]}
 */
export function describeIgnoredHubSources(hubName, ignored) {
  return ignored.map(
    (item) =>
      `hub "${hubName}": ignored ${item.kind} "${item.location}" from ${item.declaredIn} (streaming is the only enabled hub source; run "rulebook hub doctor --fix")`,
  );
}

function canonicalRemote(remote, env) {
  if (!remote) return null;
  const locator = parseHubLocator(remote, { env: streamingEnv(env) });
  return locator ? locator.canonical.toLowerCase().replace(/\.git$/, '') : String(remote).trim().toLowerCase();
}

/**
 * Report every way one repository's hub configuration differs from the streaming standard.
 * Reads files only; makes no network call and changes nothing.
 *
 * @param {{ repoRoot: string, env?: NodeJS.ProcessEnv }} params
 * @returns {HubSourceAudit}
 */
export function auditHubSourceConfig({ repoRoot, env = process.env }) {
  const policy = resolveHubSourcePolicy(env);
  /** @type {HubSourceFinding[]} */
  const findings = [];
  const absRepo = path.resolve(repoRoot);
  const configFile = `${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`;
  const localFile = `${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}`;

  const loaded = loadConfig(absRepo);
  if (!loaded.exists) return { ok: true, repoRoot: absRepo, policy, findings };

  const subs = (loaded.config.hubs || []).filter((sub) => sub && sub.enabled !== false);
  const subNames = new Set(subs.map((sub) => sub.name).filter(Boolean));
  const globalHubs = loadGlobalConfig(env).config.hubs || {};
  const local = loadProjectLocalConfig(absRepo);
  const bindings = local.data.hubLocalPaths || {};

  for (const [hubName, boundPath] of Object.entries(bindings)) {
    const inUse = subNames.has(hubName);
    findings.push({
      code: inUse ? 'local_binding' : 'unused_local_binding',
      severity: inUse ? 'error' : 'warning',
      hub: hubName,
      file: localFile,
      message: inUse
        ? `hub "${hubName}" is bound to the local checkout "${boundPath}". Rulebook ignores the binding and streams the hub's remote.`
        : `hub "${hubName}" has a local checkout binding ("${boundPath}") but this repository does not subscribe to it.`,
      fix: `Remove "hubLocalPaths.${hubName}" from ${localFile}.`,
      fixable: true,
    });
  }

  for (const sub of subs) {
    const hubName = sub.name || sub.remote || sub.path || '(unnamed)';
    const registryEntry = sub.name ? globalHubs[sub.name] : null;
    const remote = sub.remote || registryEntry?.remote || null;

    if (sub.path) {
      findings.push({
        code: 'subscription_path',
        severity: 'error',
        hub: hubName,
        file: configFile,
        message: `hub "${hubName}" names the local path "${sub.path}". Rulebook ignores the path and streams the hub's remote.`,
        fix: `Remove "path" from the "${hubName}" subscription in ${configFile}.`,
        fixable: Boolean(remote),
      });
    }

    if (sub.transport && NON_STREAM_TRANSPORTS.has(sub.transport)) {
      findings.push({
        code: 'non_stream_transport',
        severity: 'error',
        hub: hubName,
        file: configFile,
        message: `hub "${hubName}" sets transport "${sub.transport}", which is switched off. Rulebook streams the remote instead.`,
        fix: `Remove "transport" from the "${hubName}" subscription in ${configFile}.`,
        fixable: true,
      });
    }

    if (!remote) {
      findings.push({
        code: 'missing_remote',
        severity: 'error',
        hub: hubName,
        file: configFile,
        message: `hub "${hubName}" has no remote, so Rulebook cannot stream it.`,
        fix: `Add "remote": "github:owner/repo" to the "${hubName}" subscription in ${configFile}.`,
        fixable: false,
      });
      continue;
    }

    if (!isStreamableRemote(remote, { env: streamingEnv(env) })) {
      findings.push({
        code: 'unstreamable_remote',
        severity: 'error',
        hub: hubName,
        file: configFile,
        message: `hub "${hubName}" uses the remote "${remote}", which no streaming transport can read.`,
        fix: `Point "${hubName}" at a streamable remote such as "github:owner/repo".`,
        fixable: false,
      });
    }

    if (sub.remote && registryEntry?.remote) {
      const here = canonicalRemote(sub.remote, env);
      const standard = canonicalRemote(registryEntry.remote, env);
      if (here && standard && here !== standard) {
        findings.push({
          code: 'remote_mismatch',
          severity: 'warning',
          hub: hubName,
          file: configFile,
          message: `hub "${hubName}" is read from "${sub.remote}" here, but this machine registers it as "${registryEntry.remote}".`,
          fix: `Use one remote for "${hubName}" in ${configFile} and in the machine hub registry.`,
          fixable: false,
        });
      }
    }

    if (registryEntry?.path) {
      findings.push({
        code: 'registry_path',
        severity: 'warning',
        hub: hubName,
        file: 'machine hub registry',
        message: `the machine registry gives hub "${hubName}" the local path "${registryEntry.path}". Rulebook ignores it and streams the remote.`,
        fix: `Run "rulebook hub register --name ${hubName} --remote ${registryEntry.remote || remote}" to keep the remote only.`,
        fixable: false,
      });
    }
  }

  const forcedTransport = String(env?.RULEBOOK_HUB_TRANSPORT ?? '').trim().toLowerCase();
  if (NON_STREAM_TRANSPORTS.has(forcedTransport)) {
    findings.push({
      code: 'transport_env_override',
      severity: 'warning',
      hub: '*',
      file: 'environment',
      message: `RULEBOOK_HUB_TRANSPORT=${forcedTransport} is set. Rulebook ignores it and streams every hub.`,
      fix: 'Unset RULEBOOK_HUB_TRANSPORT.',
      fixable: false,
    });
  }

  // While the old sources are switched back on, nothing is ignored: report, but do not fail.
  const reported = policy.streamOnly
    ? findings
    : findings.map((finding) => ({
        ...finding,
        severity: /** @type {'warning'} */ ('warning'),
        message: `${finding.message.replace(/ Rulebook ignores .*$/, '')} In use while ${HUB_SOURCES_ENV}=all is set.`,
      }));

  return {
    ok: !reported.some((finding) => finding.severity === 'error'),
    repoRoot: absRepo,
    policy,
    findings: reported,
  };
}

/**
 * Apply the safe fixes for one repository: remove local checkout bindings, subscription paths
 * that have a remote to fall back on, and non-streaming transport values.
 *
 * @param {{ repoRoot: string, dryRun?: boolean, env?: NodeJS.ProcessEnv }} params
 * @returns {HubSourceFixResult}
 */
export function fixHubSourceConfig({ repoRoot, dryRun = false, env = process.env }) {
  const before = auditHubSourceConfig({ repoRoot, env });
  const absRepo = before.repoRoot;
  /** @type {Set<HubSourceFindingCode>} */
  const fixed = new Set();
  /** @type {Set<HubSourceFinding>} */
  const fixedFindings = new Set();
  const filesChanged = [];

  const bindingFindings = before.findings.filter(
    (finding) => finding.code === 'local_binding' || finding.code === 'unused_local_binding',
  );
  if (bindingFindings.length > 0) {
    const local = loadProjectLocalConfig(absRepo);
    const nextBindings = { ...(local.data.hubLocalPaths || {}) };
    for (const finding of bindingFindings) {
      delete nextBindings[finding.hub];
      fixed.add(finding.code);
      fixedFindings.add(finding);
    }
    if (!dryRun) saveProjectLocalConfig(absRepo, { ...local.data, hubLocalPaths: nextBindings });
    filesChanged.push(`${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}`);
  }

  const subscriptionFindings = before.findings.filter(
    (finding) => finding.fixable && (finding.code === 'subscription_path' || finding.code === 'non_stream_transport'),
  );
  if (subscriptionFindings.length > 0) {
    const loaded = loadConfig(absRepo);
    const globalHubs = loadGlobalConfig(env).config.hubs || {};
    const nextHubs = (loaded.config.hubs || []).map((sub) => {
      const next = { ...sub };
      const hubName = sub.name || sub.remote || sub.path || '(unnamed)';
      for (const finding of subscriptionFindings) {
        if (finding.hub !== hubName) continue;
        if (finding.code === 'subscription_path') {
          // Keep the hub streamable: copy the registry remote in before the path goes.
          if (!next.remote && sub.name && globalHubs[sub.name]?.remote) next.remote = globalHubs[sub.name].remote;
          delete next.path;
        }
        if (finding.code === 'non_stream_transport') delete next.transport;
        fixed.add(finding.code);
        fixedFindings.add(finding);
      }
      return next;
    });
    if (!dryRun) saveProjectConfig(absRepo, { ...loaded.raw, ...loaded.config, hubs: nextHubs });
    filesChanged.push(`${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`);
  }

  const after = dryRun ? before : auditHubSourceConfig({ repoRoot: absRepo, env });
  const remaining = dryRun ? before.findings.filter((finding) => !fixedFindings.has(finding)) : after.findings;
  return {
    ok: !remaining.some((finding) => finding.severity === 'error'),
    repoRoot: absRepo,
    fixed: [...fixed],
    remaining,
    filesChanged,
  };
}

/**
 * Audit every repository this machine has registered.
 *
 * @param {{ env?: NodeJS.ProcessEnv }} [params]
 * @returns {HubSourceFleetAudit}
 */
export function auditFleetHubSources({ env = process.env } = {}) {
  const registry = loadMachineRegistry(env, { pruneMissing: false });
  const roots = Object.keys(registry.workspaces || {}).filter((root) => fs.existsSync(root));
  const audits = roots.map((root) => auditHubSourceConfig({ repoRoot: root, env }));
  const nonStandard = audits.filter((audit) => audit.findings.length > 0);
  return {
    ok: nonStandard.every((audit) => audit.ok),
    policy: resolveHubSourcePolicy(env),
    repoCount: roots.length,
    nonStandardCount: nonStandard.length,
    repos: nonStandard,
  };
}
