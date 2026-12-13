import {validatePolicyDocument} from './policy.mjs';
import {toPosix} from './config.mjs';
/** @import {HubParent, HubPack, SnapshotPolicy, SourceDocument, JsonValue} from './transports/snapshot-contracts.mjs' */

// JSON.parse guarantees JSON values. Check the document shape before accessing optional fields.
/** @param {string} text @returns {SourceDocument} */
export function readDocument(text) {
  const value = /** @type {unknown} */ (JSON.parse(text));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
  return value;
}

/** @param {JsonValue|undefined} value @returns {readonly JsonValue[]} */
export function snapshotList(value) {
  return Array.isArray(value) ? value : [];
}

/** @param {JsonValue} value @returns {value is JsonValue & SourceDocument} */
function parentObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {JsonValue} raw @param {(value:string)=>string} normalize @returns {HubParent|null} */
export function decodeParent(raw, normalize) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const colon = trimmed.indexOf(':');
    if (colon > 0) {
      const name = normalize(trimmed.slice(0, colon));
      const packs = trimmed
        .slice(colon + 1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return { name, packs, include: [], exclude: [], hasExplicitSelection: true };
    }
    return { name: normalize(trimmed), include: [], exclude: [], hasExplicitSelection: false };
  }
  if (!parentObject(raw)) return null;
  const name = raw.name ? normalize(String(raw.name)) : null;
  if (!name) return null;
  const hasExplicitPacks = Array.isArray(raw.packs);
  const hasExplicitInclude = Array.isArray(raw.include) && raw.include.length > 0;
  return {
    name,
    ...(raw.remote ? { remote: String(raw.remote) } : {}),
    ...(raw.path ? { path: String(raw.path) } : {}),
    ...(raw.ref ? { ref: String(raw.ref) } : {}),
    ...(raw.transport ? { transport: String(raw.transport) } : {}),
    ...(hasExplicitPacks ? { packs: [...new Set(snapshotList(raw.packs).map(String))] } : {}),
    include: Array.isArray(raw.include)
      ? [...new Set(raw.include.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
      : [],
    exclude: Array.isArray(raw.exclude)
      ? [...new Set(raw.exclude.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
      : [],
    hasExplicitSelection: hasExplicitPacks || hasExplicitInclude,
  };
}

/** @param {string} fileName @param {string} raw @returns {HubPack} */
export function decodePack(fileName,raw) {
    const parsed = readDocument(raw);
    const name = typeof parsed.name === 'string' && parsed.name || fileName.replace(/\.json$/i, '');
    return {
      name,
      file: `packs/${fileName}`,
      description: String(parsed.description || ''),
      extends: Array.isArray(parsed.extends) ? parsed.extends.map(String) : [],
      rules: Array.isArray(parsed.rules) ? parsed.rules.map((r) => toPosix(String(r)).replace(/^rules\//, '')) : [],
      policies: Array.isArray(parsed.policies)
        ? parsed.policies.map((p) => {
            const clean = toPosix(String(p)).replace(/^policies\//, '');
            return clean.endsWith('.json') ? clean : `${clean}.json`;
          })
        : [],
    };
}

/** @param {string} fileName @param {string} raw @param {string} absPath @returns {SnapshotPolicy} */
export function decodeHubPolicy(fileName,raw,absPath) {
    try {
      const parsed = readDocument(raw);
      const check = validatePolicyDocument(parsed, `policies/${fileName}`);
      return {
        relPath: fileName,
        sourcePath: `policies/${fileName}`,
        absPath,
        id: typeof parsed.id === 'string' && parsed.id || fileName.replace(/\.json$/i, ''),
        description: String(parsed.description || ''),
        locked: parsed.locked === true,
        harnesses: Array.isArray(parsed.harnesses) ? parsed.harnesses.map(String) : null,
        rules: Array.isArray(parsed.rules) ? parsed.rules : [],
        raw,
        bytes: Buffer.byteLength(raw, 'utf8'),
        valid: check.ok,
        errors: check.errors,
      };
    } catch (err) {
      return {
        relPath: fileName,
        sourcePath: `policies/${fileName}`,
        absPath,
        id: fileName.replace(/\.json$/i, ''),
        description: '',
        locked: false,
        harnesses: null,
        rules: [],
        raw,
        bytes: Buffer.byteLength(raw, 'utf8'),
        valid: false,
        errors: [`Failed to parse policies/${fileName}: ${String(err).replace(/^(?:Syntax)?Error: /, '')}`],
      };
    }
}
