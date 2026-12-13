import fs from 'node:fs';
import path from 'node:path';
import {PLUGIN_VERSION} from './config.mjs';
import {sanitizeHubName} from './hub-packs.mjs';
import {readDocument,decodeParent,decodePack} from './hub-decode.mjs';
/** @import {HubParent,HubPack,JsonValue} from './transports/snapshot-contracts.mjs' */
/** @import {LocalManifest,ManifestDraft,SavedManifest,SavedParent} from './hub-manifest-contracts.mjs' */

export const HUB_MANIFEST_FILE = 'rulebook-hub.json';
export const HUB_MANIFEST_VERSION = 2;

/** @param {JsonValue} raw @returns {HubParent|null} */
export function normalizeHubExtendEntry(raw) {
  return decodeParent(raw, sanitizeHubName);
}

/** @param {HubParent} entry @returns {SavedParent} */
export function serializeExtendEntry(entry) {
  /** @type {SavedParent} */
  const out = { name: entry.name };
  if (entry.transport) out.transport = entry.transport;
  if (entry.remote) out.remote = entry.remote;
  if (entry.path) out.path = entry.path;
  if (entry.ref) out.ref = entry.ref;
  if (Array.isArray(entry.packs)) out.packs = entry.packs;
  if (Array.isArray(entry.include) && entry.include.length > 0) out.include = entry.include;
  if (Array.isArray(entry.exclude) && entry.exclude.length > 0) out.exclude = entry.exclude;
  return out;
}

/** @param {string} hubDir @returns {LocalManifest|null} */
export function loadHubManifest(hubDir) {
  const file = path.join(path.resolve(hubDir), HUB_MANIFEST_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = readDocument(fs.readFileSync(file, 'utf8'));
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) return null;
    if (parsed.version != null && typeof parsed.version !== 'number') return null;
    if (parsed.description != null && typeof parsed.description !== 'string') return null;
    if (parsed.initializedAt != null && typeof parsed.initializedAt !== 'string') return null;
    const {synthesized,...fields} = parsed;
    const rawExtends = Array.isArray(parsed.extends) ? parsed.extends : [];
    return {
      ...fields,
      ...(typeof synthesized === 'boolean' ? {synthesized} : {}),
      name: parsed.name,
      description: parsed.description ?? '',
      initialized: parsed.initialized === true,
      initializedAt: parsed.initializedAt ?? '',
      version: parsed.version ?? 1,
      defaultPacks: Array.isArray(parsed.defaultPacks) ? parsed.defaultPacks.map(String) : ['base'],
      requiredPacks: Array.isArray(parsed.requiredPacks) ? [...new Set(parsed.requiredPacks.map(String))] : [],
      extends: rawExtends.map(normalizeHubExtendEntry).filter(parent => parent !== null),
    };
  } catch {
    return null;
  }
}

/** @param {ManifestDraft} manifest @returns {SavedManifest} */
export function formatHubManifestObject(manifest) {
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
  };
}

/** @param {string} hubDir @param {ManifestDraft} manifest @returns {SavedManifest} */
export function writeHubManifest(hubDir, manifest) {
  const clean = formatHubManifestObject(manifest);
  fs.writeFileSync(path.join(path.resolve(hubDir), HUB_MANIFEST_FILE), `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  return clean;
}

/** @param {string} hubDir @returns {Map<string,HubPack>} */
export function loadRawPacks(hubDir) {
  const packsDir = path.join(path.resolve(hubDir), 'packs');
  /** @type {Map<string,HubPack>} */
  const packs = new Map();
  if (!fs.existsSync(packsDir)) return packs;
  const entries = fs.readdirSync(packsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
    const abs = path.join(packsDir, entry.name);
    const pack = decodePack(entry.name, fs.readFileSync(abs,'utf8'));
    packs.set(pack.name,pack);
  }
  return packs;
}
