/** @typedef {{ major: number, minor: number, patch: number, pre: readonly string[] }} ContractVersion */

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** @param {string} v @returns {ContractVersion | null} */
export function parseSemverLite(v) {
  const m = String(v || '').trim().match(SEMVER_RE);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

/** @param {ContractVersion} a @param {ContractVersion} b @returns {number} */
export function cmpSemverLite(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const left = a.pre[i];
    const right = b.pre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const an = /^\d+$/.test(left);
    const bn = /^\d+$/.test(right);
    if (an && bn) return Number(left) - Number(right);
    if (an) return -1;
    if (bn) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

/** @param {ContractVersion | string} version @param {string} range @returns {boolean} */
export function satisfiesRangeLite(version, range) {
  if (!range || range === '*') return true;
  const sv = typeof version === 'string' ? parseSemverLite(version) : version;
  if (!sv) return false;
  for (const branch of String(range).split('||')) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    let ok = true;
    let preMatch = false;
    for (const tok of tokens) {
      if (tok === '*' || tok === 'x' || tok === 'X') continue;
      const prefix = tok.match(/^(?:<=|>=|<|>|=|\^|~)/)?.[0] ?? '';
      const op = prefix || '=';
      const tv = parseSemverLite(tok.slice(prefix.length));
      if (!tv) { ok = false; break; }
      if (tv.pre.length > 0 && tv.major === sv.major && tv.minor === sv.minor && tv.patch === sv.patch) preMatch = true;
      if (op === '^') {
        const upper = tv.major > 0 ? { major: tv.major + 1, minor: 0, patch: 0, pre: [] } : tv.minor > 0 ? { major: 0, minor: tv.minor + 1, patch: 0, pre: [] } : { major: 0, minor: 0, patch: tv.patch + 1, pre: [] };
        if (cmpSemverLite(sv, tv) < 0 || cmpSemverLite(sv, upper) >= 0) ok = false;
      } else if (op === '~') {
        const upper = { major: tv.major, minor: tv.minor + 1, patch: 0, pre: [] };
        if (cmpSemverLite(sv, tv) < 0 || cmpSemverLite(sv, upper) >= 0) ok = false;
      } else {
        const cmp = cmpSemverLite(sv, tv);
        if ((op === '=' && cmp !== 0) || (op === '>' && cmp <= 0) || (op === '>=' && cmp < 0) || (op === '<' && cmp >= 0) || (op === '<=' && cmp > 0)) ok = false;
      }
      if (!ok) break;
    }
    if (ok && (sv.pre.length === 0 || preMatch)) return true;
  }
  return false;
}
