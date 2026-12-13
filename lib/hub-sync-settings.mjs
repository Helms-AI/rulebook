// Settings for how a hub change reaches the repositories that subscribe to it.
//
// Machine-wide defaults live under "hubSync" in the global Rulebook config. One repository can
// override the delivery mode with "hubSync": { "delivery": ... } in its own .rules/config.json.

import { loadGlobalConfig } from './config.mjs';

/**
 * - `auto`: commit to the default branch; when the branch is protected, open a pull request that
 *   merges itself once its checks pass.
 * - `pr`: open a pull request and leave the merge to a person.
 * - `notify`: change nothing; tell the affected terminals an update is available.
 * - `off`: do nothing.
 *
 * @typedef {'auto' | 'pr' | 'notify' | 'off'} HubSyncDelivery
 */

/**
 * @typedef {Object} HubSyncSettings
 * @property {HubSyncDelivery} onChange  delivery mode for repositories that do not set their own
 * @property {'safe' | 'off'} localPull  "safe" fast-forwards a clean checkout on the default branch
 * @property {number} checkIntervalSeconds  least time between two remote "has a hub changed?" checks
 * @property {string} branch  branch used for pull requests
 * @property {number} rateLimitReserve  GitHub requests always left unused in a rate-limit window
 */

/** @typedef {'background' | 'inline' | 'off'} HubFanoutRunMode */

export const HUB_SYNC_DELIVERIES = Object.freeze(/** @type {HubSyncDelivery[]} */ (['auto', 'pr', 'notify', 'off']));

export const DEFAULT_HUB_SYNC = Object.freeze(
  /** @type {HubSyncSettings} */ ({
    onChange: 'auto',
    localPull: 'safe',
    checkIntervalSeconds: 300,
    branch: 'rulebook/hub-sync',
    rateLimitReserve: 200,
  }),
);

/**
 * @param {unknown} value
 * @returns {value is HubSyncDelivery}
 */
export function isHubSyncDelivery(value) {
  return typeof value === 'string' && HUB_SYNC_DELIVERIES.includes(/** @type {HubSyncDelivery} */ (value));
}

/**
 * @param {unknown} raw  the "hubSync" object from the global config
 * @returns {HubSyncSettings}
 */
export function normalizeHubSync(raw) {
  const source = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  const interval = Number.parseInt(String(source.checkIntervalSeconds ?? ''), 10);
  const reserve = Number.parseInt(String(source.rateLimitReserve ?? ''), 10);
  const branch = typeof source.branch === 'string' ? source.branch : '';
  return {
    onChange: isHubSyncDelivery(source.onChange) ? source.onChange : DEFAULT_HUB_SYNC.onChange,
    localPull: source.localPull === 'off' ? 'off' : DEFAULT_HUB_SYNC.localPull,
    checkIntervalSeconds: Number.isFinite(interval) ? Math.max(60, interval) : DEFAULT_HUB_SYNC.checkIntervalSeconds,
    branch: /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.includes('..') ? branch : DEFAULT_HUB_SYNC.branch,
    rateLimitReserve: Number.isFinite(reserve) ? Math.max(0, reserve) : DEFAULT_HUB_SYNC.rateLimitReserve,
  };
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {HubSyncSettings}
 */
export function resolveHubSyncSettings(env = process.env) {
  return normalizeHubSync(loadGlobalConfig(env).config.hubSync);
}

/**
 * How automatic delivery runs in this process. `RULEBOOK_HUB_FANOUT` overrides the default:
 * `off` never starts it, `inline` runs it before the triggering command returns, and
 * `background` runs it in a detached process.
 *
 * Inside a Node test runner the default is `off`, so a test suite never leaves detached
 * processes behind; a test that wants delivery asks for `inline`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {HubFanoutRunMode}
 */
export function resolveHubFanoutRunMode(env = process.env) {
  const raw = String(env?.RULEBOOK_HUB_FANOUT ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'inline' || raw === 'background') return raw;
  return env?.NODE_TEST_CONTEXT ? 'off' : 'background';
}

/**
 * Pick the delivery mode for one repository: its own setting, else the machine default.
 *
 * @param {unknown} repoConfig  parsed .rules/config.json of the repository
 * @param {HubSyncSettings} settings
 * @param {HubSyncDelivery | null} [override]  a mode forced for this run
 * @returns {HubSyncDelivery}
 */
export function deliveryForRepo(repoConfig, settings, override = null) {
  if (override) return override;
  const own = /** @type {{ hubSync?: { delivery?: unknown } } | null} */ (repoConfig)?.hubSync?.delivery;
  return isHubSyncDelivery(own) ? own : settings.onChange;
}
