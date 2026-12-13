// Config files can contain extension fields. Check known fields and retain unknown keys on round trips.
/** @import { Decoder, FieldChecks, ProjectSource, GlobalSource, LocalSource, ManifestSource, HubLock, Subscription, Budget } from './config-contracts.mjs' */

/** @param {unknown} value @returns {value is string} */
export const configText = value => typeof value === 'string';
/** @param {unknown} value @returns {value is number} */
const configNumber = value => typeof value === 'number' && Number.isFinite(value);
/** @param {unknown} value @returns {value is boolean} */
export const configFlag = value => typeof value === 'boolean';
/** @param {unknown} value @returns {value is string | null} */
const nullableText = value => value === null || configText(value);
/** @param {unknown} value @returns {value is object} */
const configObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** @template T @param {Decoder<T>} check @returns {Decoder<T[]>} */
export function configList(check) {
  return value => Array.isArray(value) && value.every(check);
}
/** @template T @param {Decoder<T>} check @returns {Decoder<Record<string,T>>} */
export function configMap(check) {
  /** @param {unknown} value @returns {value is Record<string,T>} */
  function matches(value) {
    return configObject(value) && Object.values(value).every(check);
  }
  return matches;
}
/** @template {object} T @param {FieldChecks<T>} checks @returns {Decoder<Partial<T>>} */
export function configShape(checks) {
  /** @param {unknown} value @returns {value is Partial<T>} */
  function matches(value) {
    if (!configObject(value)) return false;
    for (const key in checks) {
      if (!Object.hasOwn(value,key)) continue;
      const input = /** @type {unknown} */ (Object.getOwnPropertyDescriptor(value,key)?.value);
      if (!checks[key](input)) return false;
    }
    return true;
  }
  return matches;
}
const configTexts = configList(configText);
const hubLocationFields = {name:configText, remote:configText, path:configText, transport:configText, ref:configText};
/** @type {Decoder<Partial<Subscription>>} */
const subscriptionData = configShape({
  ...hubLocationFields, enabled:configFlag, packs:configTexts, include:configTexts, exclude:configTexts,
});
/** @type {Decoder<Partial<Budget>>} */
const budgetData = configShape({
  agentsMdMaxBytes:configNumber, codexCombinedMaxBytes:configNumber, claudeRecommendedLines:configNumber,
  antigravityRuleMaxBytes:configNumber, antigravityAlwaysMaxTokens:configNumber,
});
const versionFields = {version:configNumber,initialized:configFlag,initializedAt:configText,pluginVersion:configText};
const commonFields = {
  claudeOnDemand:configText,claudeManual:configText,codexIndex:configFlag,claudeShim:configText,
  budgets:budgetData,hubs:configList(subscriptionData),hub:subscriptionData,
};
/** @type {Decoder<ProjectSource>} */
export const projectSource = configShape({
  ...versionFields,...commonFields,scope:configText,harnesses:configTexts,agentsMdMode:configText,
});
/** @type {Decoder<GlobalSource>} */
export const globalSource = configShape({
  ...versionFields,defaultHarnesses:configTexts,claudeShim:configText,defaultHub:nullableText,
  autoInit:configShape({enabled:configFlag,global:configFlag,project:configFlag,autoAbsorb:configFlag,
    optimizeHints:configFlag,excludePaths:configTexts,allowedOrgs:configTexts}),
  global:configShape({...commonFields,installed:configFlag,initializedAt:configText,rootFileMode:configText,
    harnesses: value => value === 'auto' || configTexts(value)}),
  hubs:configMap(configShape({...hubLocationFields,defaultBranch:configText,registeredAt:configText})),
});
/** @type {Decoder<LocalSource>} */
export const localSource = configShape({hubLocalPath:configText,hubLocalPaths:configMap(configText)});
/** @type {Decoder<ManifestSource>} */
export const manifestSource = configShape({
  version:configNumber, files:configTexts,claudeShim: value => value === 'rules' || value === 'root',
  managedSettingsEntries:configMap(configShape({allow:configTexts,ask:configTexts,deny:configTexts})),
});
/** @type {Decoder<HubLock>} */
export const lockSource = configShape({
  version:configNumber, hub:configText, remote:configText, ref:configText, commit:nullableText,
  pulledAt:configText,resolvedOrder:configTexts,
  files:configMap(configShape({source:configText,sha256:configText,locked:configFlag,hub:nullableText,viaHubs:configTexts})),
  hubs:configMap(configShape({direct:configFlag,via:configTexts,parents:configTexts,remote:configText,ref:configText,
    commit:nullableText,packs:configTexts,requiredPacks:configTexts,include:configTexts,exclude:configTexts})),
});

/** @template T @param {string} text @param {Decoder<T>} check @returns {T} */
export function decodeConfig(text, check) {
  const input = /** @type {unknown} */ (JSON.parse(text));
  if (!check(input)) throw new Error('Unexpected field types in configuration document');
  return input;
}
