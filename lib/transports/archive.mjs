// @ts-check
/** @import {ExtractOptions, PackOptions, TarHeader, ArchiveFiles, ArchivePair, ArchiveEntries, TarEntries, DetectedArchive, PaxMetadata} from './archive-contracts.mjs' */
// Zero-dependency in-memory archive codecs (.tar, .tar.gz, .tgz, .zip) for cloneless hub streaming.
// Supports POSIX USTAR, PAX extended headers ('x' path= & 'g' comment=), GNU LongLink ('L'),
// and ZIP Central Directory (Store + Deflate).

import zlib from 'node:zlib';

const HUB_MANIFEST_NAME = 'rulebook-hub.json';

/**
 * Normalize and validate an archive-relative POSIX path, returning `null` if unsafe (`..`, empty, hidden git metadata).
 *
 * @param {unknown} rawPath
 * @returns {string | null}
 */
export function normalizeVirtualRelPath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const posix = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!posix) return null;
  const parts = posix.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg === '.git') return null;
  }
  return parts.join('/');
}

/**
 * Return true when `relPath` belongs to a Rulebook hub's runtime surface.
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isHubRelevantRelPath(relPath) {
  if (relPath === HUB_MANIFEST_NAME || relPath === 'README.md') return true;
  if (relPath.startsWith('packs/') && relPath.toLowerCase().endsWith('.json')) return true;
  if (relPath.startsWith('rules/') && relPath.toLowerCase().endsWith('.md')) return true;
  if (relPath.startsWith('policies/') && relPath.toLowerCase().endsWith('.json')) return true;
  return false;
}

/** @param {Buffer} buf @param {number} start @param {number} end @returns {string} */
function readNullTerminatedString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return buf.subarray(start, stop).toString('utf8');
}

/** @param {Buffer} buf @param {number} start @param {number} end @returns {number} */
function parseTarOctal(buf, start, end) {
  // Handle binary base-256 size extension (high bit set) if ever encountered
  if ((buf.readUInt8(start) & 0x80) !== 0) {
    let val = 0;
    for (let i = start + 1; i < end; i += 1) {
      val = val * 256 + buf.readUInt8(i);
    }
    return val;
  }
  const str = readNullTerminatedString(buf, start, end).trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** @param {Buffer} buf @returns {PaxMetadata} */
function parsePaxRecords(buf) {
  /** @type {PaxMetadata} */
  const records = {};
  // PAX records are byte-counted, including the length prefix and newline.
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(buf.toString('ascii', offset, space));
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end <= space || end > buf.length) break;
    const pair = buf.toString('utf8', space + 1, end).replace(/\n$/, '');
    const separator = pair.indexOf('=');
    const key = pair.slice(0, separator);
    if (separator > 0 && (key === 'path' || key === 'comment')) records[key] = pair.slice(separator + 1);
    offset = end;
  }
  return records;
}

/** @param {ReadonlyMap<string,string>} entries @param {ExtractOptions} [options] @returns {Map<string,string>} */
function applyRootAndSubpathFilter(entries, { stripFirstComponent = false, subpath = '', filterHubFiles = true } = {}) {
  const cleanSub = subpath ? subpath.replace(/^\/+|\/+$/g, '') : '';
  let effectiveStrip = stripFirstComponent === true;

  if (stripFirstComponent === 'auto') {
    const firstSegs = new Set();
    let hasTopLevelManifest = false;
    for (const rawKey of entries.keys()) {
      if (rawKey === HUB_MANIFEST_NAME) hasTopLevelManifest = true;
      const slash = rawKey.indexOf('/');
      if (slash > 0) firstSegs.add(rawKey.slice(0, slash));
      else firstSegs.add('');
    }
    // A rules-only or policy-only hub already starts at the canonical root.
    const canonicalRoot=['rules','policies','packs'].some(dir=>firstSegs.has(dir));
    effectiveStrip = !hasTopLevelManifest && !canonicalRoot && firstSegs.size === 1 && !firstSegs.has('');
  }

  /** @type {Map<string, string>} */
  const out = new Map();
  for (const [rawPath, content] of entries.entries()) {
    let rel = rawPath;
    if (effectiveStrip) {
      const slash = rel.indexOf('/');
      if (slash === -1) continue;
      rel = rel.slice(slash + 1);
    }
    if (cleanSub) {
      if (!rel.startsWith(`${cleanSub}/`)) continue;
      rel = rel.slice(cleanSub.length + 1);
    }
    // Keys were normalized before insertion. Here we only remove complete path components.
    if (filterHubFiles && !isHubRelevantRelPath(rel)) continue;
    out.set(rel, content);
  }
  return out;
}

/**
 * Extract UTF-8 text files from an in-memory `.tar` or `.tar.gz` / `.tgz` buffer.
 *
 * @param {Buffer | Uint8Array} input
 * @param {ExtractOptions} [options]
 * @returns {TarEntries}
 */
export function extractTarEntries(
  input,
  { stripFirstComponent = false, subpath = '', filterHubFiles = true } = {},
) {
  const rawBuf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const tarBuf =
    rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b
      ? zlib.gunzipSync(rawBuf)
      : rawBuf;

  /** @type {Map<string, string>} */
  const rawEntries = new Map();
  let paxCommitSha = null;
  let nextPaxPath = null;
  let nextLongLinkPath = null;

  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // Two zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const size = parseTarOctal(header, 124, 136);
    const typeFlagByte = header.readUInt8(156);
    const typeFlag = typeFlagByte === 0 ? '0' : String.fromCharCode(typeFlagByte);
    const dataEnd = Math.min(tarBuf.length, offset + size);
    const payload = tarBuf.subarray(offset, dataEnd);
    const paddedBlocks = Math.ceil(size / 512) * 512;
    offset += paddedBlocks;

    if (typeFlag === 'g') {
      const globalPax = parsePaxRecords(payload);
      if (globalPax.comment && /^[0-9a-f]{40}$/i.test(globalPax.comment.trim())) {
        paxCommitSha = globalPax.comment.trim();
      }
      continue;
    }

    if (typeFlag === 'x') {
      const pax = parsePaxRecords(payload);
      if (pax.path) nextPaxPath = pax.path;
      continue;
    }

    if (typeFlag === 'L') {
      nextLongLinkPath = readNullTerminatedString(payload, 0, payload.length);
      continue;
    }

    const nameField = readNullTerminatedString(header, 0, 100);
    const prefixField = readNullTerminatedString(header, 345, 500);
    const combinedName = nextPaxPath || nextLongLinkPath || (prefixField ? `${prefixField}/${nameField}` : nameField);
    nextPaxPath = null;
    nextLongLinkPath = null;

    // Regular file ('0' or '\0' or '7' contiguous)
    if (typeFlag !== '0' && typeFlag !== '7') continue;
    const norm = normalizeVirtualRelPath(combinedName);
    if (!norm) continue;
    rawEntries.set(norm, payload.toString('utf8'));
  }

  return {
    files: applyRootAndSubpathFilter(rawEntries, { stripFirstComponent, subpath, filterHubFiles }),
    paxCommitSha,
  };
}

/** @param {Buffer} buf @param {number} offset @param {number} length @param {number} value @returns {void} */
function writeOctalField(buf, offset, length, value) {
  const oct = Math.max(0, Number(value) || 0).toString(8);
  const padded = oct.padStart(length - 1, '0');
  buf.write(padded, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

/** @param {ArchiveFiles} input @returns {ArchivePair[]} */
function sortedArchiveEntries(input) {
  const entries = input instanceof Map ? input : Object.entries(input ?? {});
  /** @type {ArchivePair[]} */
  const sorted = [];
  for (const [key, content] of entries) {
    const name = normalizeVirtualRelPath(key);
    if (name) sorted.push([name, String(content ?? '')]);
  }
  return sorted.sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Pack a map/record of `{ [relPath]: utf8Content }` into an in-memory POSIX USTAR `.tar` (or `.tar.gz`).
 *
 * @param {ArchiveFiles} filesInput
 * @param {PackOptions} [options]
 * @returns {Buffer<ArrayBuffer>}
 */
export function createTarArchive(filesInput, { gzip = false, mtimeSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const sorted = sortedArchiveEntries(filesInput);

  /** @type {Buffer[]} */
  const chunks = [];

  for (const [relPath, text] of sorted) {
    const contentBuf = Buffer.from(text, 'utf8');
    let name = relPath;

    // If path > 100 bytes, emit a PAX 'x' extended header so arbitrarily deep paths stay lossless
    if (Buffer.byteLength(name, 'utf8') > 100) {
      const kv = `path=${name}\n`;
      // Compute total decimal record length including length prefix + space
      let recLen = Buffer.byteLength(kv, 'utf8') + 3;
      let recStr = `${recLen} ${kv}`;
      while (Buffer.byteLength(recStr, 'utf8') !== recLen) {
        recLen = Buffer.byteLength(recStr, 'utf8');
        recStr = `${recLen} ${kv}`;
      }
      const paxPayload = Buffer.from(recStr, 'utf8');
      const paxHeader = buildTarHeaderBlock({
        name: `PaxHeader/${name.slice(-60)}`,
        size: paxPayload.length,
        mtimeSeconds,
        typeFlag: 'x',
        mode: 0o644,
      });
      chunks.push(paxHeader, paxPayload);
      const rem = paxPayload.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem));
      name = name.slice(-99);
    }

    const header = buildTarHeaderBlock({
      name,
      size: contentBuf.length,
      mtimeSeconds,
      typeFlag: '0',
      mode: 0o644,
    });
    chunks.push(header, contentBuf);
    const rem = contentBuf.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem));
  }

  // Two 512-byte zero blocks at EOF
  chunks.push(Buffer.alloc(1024));
  const tar = Buffer.concat(chunks);
  return gzip ? zlib.gzipSync(tar) : tar;
}

/** @param {TarHeader} options @returns {Buffer} */
function buildTarHeaderBlock({ name, size, mtimeSeconds, typeFlag, mode }) {
  const header = Buffer.alloc(512);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, mtimeSeconds);
  header.fill(0x20, 148, 156); // spaces while computing checksum
  header.write(typeFlag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header.readUInt8(i);
  const chkOct = sum.toString(8).padStart(6, '0');
  header.write(chkOct, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

// --- Zero-dependency ZIP reader & writer (Central Directory + Store/Deflate) ---

const CRC32_TABLE = (() => {
  const table = Buffer.alloc(256 * 4);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.writeUInt32LE(c >>> 0, n * 4);
  }
  return table;
})();

/** @param {Buffer} buf @returns {number} */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE.readUInt32LE(((c ^ buf.readUInt8(i)) & 0xff) * 4) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Extract UTF-8 text files from an in-memory `.zip` buffer.
 *
 * @param {Buffer | Uint8Array} input
 * @param {ExtractOptions} [options]
 * @returns {ArchiveEntries}
 */
export function extractZipEntries(
  input,
  { stripFirstComponent = 'auto', subpath = '', filterHubFiles = true } = {},
) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 65557 bytes
  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: End of Central Directory signature not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  /** @type {Map<string, string>} */
  const rawEntries = new Map();
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries && ptr + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const fileNameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf.subarray(ptr + 46, ptr + 46 + fileNameLen).toString('utf8');
    ptr += 46 + fileNameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue; // directory entry
    const norm = normalizeVirtualRelPath(rawName);
    if (!norm) continue;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for "${rawName}"`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compData = buf.subarray(dataStart, dataStart + compressedSize);

    let uncompressed;
    if (compressionMethod === 0) {
      uncompressed = compData;
    } else if (compressionMethod === 8) {
      uncompressed = zlib.inflateRawSync(compData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${rawName}"`);
    }
    rawEntries.set(norm, uncompressed.toString('utf8'));
  }

  return {
    files: applyRootAndSubpathFilter(rawEntries, { stripFirstComponent, subpath, filterHubFiles }),
  };
}

/**
 * Create an in-memory `.zip` archive (Deflate method 8) from `{ [relPath]: utf8Content }`.
 *
 * @param {ArchiveFiles} filesInput
 * @returns {Buffer<ArrayBuffer>}
 */
export function createZipArchive(filesInput) {
  const sorted = sortedArchiveEntries(filesInput);

  /** @type {Buffer[]} */
  const localChunks = [];
  /** @type {Buffer[]} */
  const centralChunks = [];
  let offset = 0;

  for (const [relPath, text] of sorted) {
    const nameBuf = Buffer.from(relPath, 'utf8');
    const rawBuf = Buffer.from(text, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const checksum = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localChunks.push(local, compBuf);
    centralChunks.push(central);
    offset += local.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

/**
 * Auto-detect `.zip` vs `.tar` / `.tar.gz` from magic bytes and extract hub files in memory.
 *
 * @param {Buffer | Uint8Array} input
 * @param {ExtractOptions} [options]
 * @returns {DetectedArchive}
 */
export function extractAutoArchive(input, options = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
    const res = extractZipEntries(buf, options);
    return { format: 'zip', files: res.files, paxCommitSha: null };
  }
  const res = extractTarEntries(buf, options);
  return { format: 'tar', files: res.files, paxCommitSha: res.paxCommitSha };
}
