#!/usr/bin/env node
// rulebook-sync-version: 0.11.1
// Self-contained rulebook sync script (zero dependencies, Node 18+).
// Usage: node .rules/sync.mjs [--check] [--force]
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
// @ts-check


/** @import {Replacement, StoragePort, FileStorage, FileBody, FileChange, FileBatch} from './transaction-contracts.mjs' */

/**
 * Each replace must be atomic for one key. Never overwrite a concurrent edit during recovery.
 * @template K,V
 * @param {StoragePort<K,V>} store
 * @param {readonly Replacement<K,V>[]} changes
 * @param {(change: Replacement<K,V>) => void} [onWrite]
 * @returns {void}
 */
function applyReplacements(store, changes, onWrite) {
  /** @type {Replacement<K,V>[]} */
  const applied = [];
  try {
    for (const change of changes) {
      const { key, before, after } = change;
      if (store.equal(before, after)) continue;
      if (!store.equal(before, store.read(key))) throw new Error('Concurrent edit before write: ' + String(key));
      store.replace(key, after);
      applied.push(change);
      onWrite?.(change);
    }
    for (const { key, after } of applied) {
      if (!store.equal(after, store.read(key))) throw new Error('Verification failed: ' + String(key));
    }
  } catch (cause) {
    const failures = [];
    for (const { key, before, after } of applied.reverse()) {
      try {
        if (!store.equal(after, store.read(key))) throw new Error('Concurrent edit during recovery: ' + String(key));
        store.replace(key, before);
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) throw new AggregateError([cause, ...failures], 'Incomplete rollback: ' + failures.join(', '));
    throw cause;
  }
}

/** @param {ReadonlyMap<string, number>} modes @param {'utf8'|'base64'} [encoding] @returns {FileStorage} */
function createFileStorage(modes,encoding='utf8') {
  return {
    read(file) {
      return fs.existsSync(file) ? fs.readFileSync(file, encoding) : null;
    },
    equal: (left, right) => left === right,
    replace(file, content) {
      if (content === null) {
        fs.unlinkSync(file);
        return;
      }
      const parent = path.dirname(file);
      fs.mkdirSync(parent, { recursive: true });
      const stage = fs.mkdtempSync(path.join(parent, '.rulebook-stage-'));
      const temp = path.join(stage, 'replacement');
      try {
        const fd = fs.openSync(temp, 'wx');
        try {
          fs.writeFileSync(fd, content, encoding);
          const mode = modes.get(file);
          if (mode !== undefined) fs.fchmodSync(fd, mode);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    },
  };
}

/**
 * @param {ReadonlyMap<string, FileBody>} desired
 * @param {ReadonlyMap<string, FileBody>} originals
 * @param {'utf8'|'base64'} [encoding]
 * @returns {FileBatch}
 */
function prepareFileBatch(desired, originals, encoding='utf8') {
  /** @type {FileChange[]} */
  const changes = [];
  /** @type {Map<string, number>} */
  const modes = new Map();
  const fileStorage = createFileStorage(modes,encoding);
  for (const [key, after] of desired) {
    if (fs.existsSync(key)) modes.set(key, fs.statSync(key).mode & 0o777);
    const original = originals.get(key);
    const before = original === undefined ? fileStorage.read(key) : original;
    changes.push({ key, before, after });
  }
  return { fileStorage, modes, changes };
}

/**
 * @param {ReadonlyMap<string, FileBody>} desired
 * @param {ReadonlyMap<string, FileBody>} originals
 * @returns {void}
 */
function commitFiles(desired, originals) {
  const { fileStorage, changes } = prepareFileBatch(desired, originals);
  applyReplacements(fileStorage, changes);
}


// @ts-check





/** @import {Journal, JournalLocation, RecoveryEntry, WriteObserver} from './journal-contracts.mjs' */
/** @import {FileBody, FileChange} from './transaction-contracts.mjs' */

/** @param {FileBody} body @returns {string} */
function fileDigest(body) {
  return body === null ? 'absent' : createHash('sha256').update(body).digest('hex');
}

/**
 * A checkout cannot supply a journal. Keep local recovery data in private user state.
 * @param {string} directory
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {JournalLocation}
 */
function journalLocation(directory, env = process.env) {
  let ancestor = path.resolve(directory);
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const scope = path.join(fs.realpathSync(ancestor), path.relative(ancestor, path.resolve(directory)));
  const state = path.join(env['HOME'] || env['USERPROFILE'] || os.homedir(), '.local', 'state', 'rulebook', 'transactions');
  return { scope, file: path.join(state, fileDigest(scope) + '.json') };
}

/** @param {unknown} value @returns {value is RecoveryEntry} */
function isRecoveryEntry(value) {
  return typeof value === 'object' && value !== null &&
    'key' in value && typeof value.key === 'string' && path.isAbsolute(value.key) &&
    'before' in value && (typeof value.before === 'string' || value.before === null) &&
    'afterDigest' in value && typeof value.afterDigest === 'string' && /^(absent|[a-f0-9]{64})$/.test(value.afterDigest) &&
    'mode' in value && (value.mode === null || (typeof value.mode === 'number' &&
      Number.isInteger(value.mode) && value.mode >= 0 && value.mode <= 0o777));
}

/** @param {unknown} value @param {string} scope @returns {value is Journal} */
function isJournal(value, scope) {
  return typeof value === 'object' && value !== null && 'scope' in value && value.scope === scope &&
    'version' in value && (value.version === 1 || (value.version === 2 && 'encoding' in value && value.encoding === 'base64')) &&
    'id' in value && typeof value.id === 'string' && /^[0-9a-f-]{36}$/.test(value.id) &&
    'pid' in value && typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && value.pid > 0 &&
    'entries' in value && Array.isArray(value.entries) && value.entries.every(isRecoveryEntry);
}

/** @param {JournalLocation} location @returns {Journal} */
function readJournal({ scope, file }) {
  /** @type {unknown} */
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isJournal(data, scope)) throw new Error('Invalid recovery journal: ' + file);
  return data;
}

/** @param {string} file @param {Journal} journal @returns {void} */
function publishJournal(file, journal) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staging = path.join(dir, journal.id + '.tmp');
  const fd = fs.openSync(staging, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(journal));
    fs.fsyncSync(fd);
    // Linking publishes a complete record without overwriting another live writer.
    fs.linkSync(staging, file);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(staging);
  }
}

/** @param {number} pid @returns {boolean} */
function writerRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * Claim recovery for a specific journal generation. A second crash leaves a stale claim,
 * so a new worker follows the claim chain and takes the next exclusive link.
 * @param {JournalLocation} location
 * @param {Journal} original
 * @returns {string[]}
 */
function claimRecovery(location, original) {
  /** @type {string[]} */
  const claims = [];
  let owner = original;
  while (true) {
    if (writerRunning(owner.pid)) throw new Error('Rulebook transaction in progress: ' + location.scope);
    const file = location.file + '.' + owner.id;
    if (claims.includes(file)) throw new Error('Cyclic recovery claims: ' + location.file);
    claims.push(file);
    if (!fs.existsSync(file)) {
      publishJournal(file, { ...original, entries: [], id: randomUUID(), pid: process.pid });
      return claims;
    }
    owner = readJournal({ file, scope: location.scope });
  }
}

/**
 * @param {JournalLocation} location
 * @param {boolean} [check]
 * @returns {void}
 */
function recoverFiles(location, check = false) {
  if (!fs.existsSync(location.file)) return;
  if (check) throw new Error('Pending Rulebook transaction. Run sync to recover: ' + location.scope);
  const journal = readJournal(location);
  const claims = claimRecovery(location, journal);
  try {
    if (readJournal(location).id !== journal.id) throw new Error('Transaction changed during recovery');
    /** @type {Map<string, number>} */
    const modes = new Map();
    const storage = createFileStorage(modes,journal.version === 2 ? journal.encoding : 'utf8');
    /** @type {FileChange[]} */
    const undo = [];
    for (const { key, before, afterDigest, mode } of [...journal.entries].reverse()) {
      const current = storage.read(key);
      if (current === before) continue;
      if (fileDigest(current) !== afterDigest) throw new Error('Concurrent edit during recovery: ' + key);
      if (mode !== null) modes.set(key, mode);
      undo.push({ key, before: current, after: before });
    }
    applyReplacements(storage, undo);
    fs.unlinkSync(location.file);
  } finally {
    for (const file of claims.reverse()) fs.rmSync(file, { force: true });
  }
}

/**
 * @param {JournalLocation} location
 * @param {ReadonlyMap<string, FileBody>} desired
 * @param {ReadonlyMap<string, FileBody>} originals
 * @param {WriteObserver} [onWrite]
 * @param {'utf8'|'base64'} [encoding]
 * @returns {void}
 */
function commitDurably(location, desired, originals, onWrite, encoding='utf8') {
  const { changes, modes, fileStorage } = prepareFileBatch(desired, originals, encoding);
  const pending = changes.filter(change => change.before !== change.after);
  if (!pending.length) return;
  const entries = pending.map(({key, before, after}) => ({
    key, before, afterDigest: fileDigest(after), mode: modes.get(key) ?? null,
  }));
  const record = {scope:location.scope, id:randomUUID(), pid:process.pid, entries};
  publishJournal(location.file, encoding === 'base64'
    ? {...record,version:2,encoding}
    : {...record,version:1});
  try {
    applyReplacements(fileStorage, pending, onWrite);
  } catch (error) {
    if (!(error instanceof AggregateError)) fs.unlinkSync(location.file);
    throw error;
  }
  fs.unlinkSync(location.file);
}


// @ts-check
/** @import {Candidate} from './frontmatter-contracts.mjs' */
/** @import {Lifecycle, DependencyRule, RuleChecks} from './governance-contracts.mjs' */
/** @type {readonly (keyof Lifecycle)[]} */
const LIFECYCLE_FIELDS = [
  'owner', 'rationale', 'status', 'review_after', 'expires_at', 'requires', 'conflicts_with', 'supersedes',
];

/** @param {Lifecycle | Candidate<Lifecycle>} meta @param {string} source @returns {string[]} */
function validateLifecycle(meta, source) {
  const errors = [];
  for (const [key, value] of [['owner', meta.owner], ['rationale', meta.rationale]]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) errors.push(`${source}: invalid ${key}`);
  }
  if (meta.status !== undefined && meta.status !== 'active' && meta.status !== 'deprecated') errors.push(`${source}: invalid status`);
  for (const [key, value] of [['review_after', meta.review_after], ['expires_at', meta.expires_at]]) {
    if (value === undefined) continue;
    const timestamp = typeof value === 'string' && value.length === 10 ? Date.parse(value) : NaN;
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value + 'T00:00:00.000Z') {
      errors.push(`${source}: ${key} must be a valid YYYY-MM-DD date`);
    }
  }
  for (const [key, refs] of Object.entries({ requires: meta.requires, conflicts_with: meta.conflicts_with, supersedes: meta.supersedes })) {
    if (refs === undefined) continue;
    if (!Array.isArray(refs) || !refs.length || refs.some(ref => typeof ref !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(ref))) {
      errors.push(`${source}: ${key} must list canonical rule IDs`);
    }
  }
  return errors;
}

/**
 * Validate the resolved graph, so replaced rules cannot introduce phantom dependencies.
 * @param {readonly DependencyRule[]} rules
 * @param {string} [today]
 * @returns {RuleChecks}
 */
function checkRelationships(rules, today = new Date().toISOString().slice(0, 10)) {
  /** @type {string[]} */
  const errors = [];
  const warnings = [];
  const active = new Map(rules.map(rule => [rule.slug, rule]));
  /** @type {Set<string>} */
  const done = new Set();
  /** @type {Set<string>} */
  const visiting = new Set();
  /** @param {DependencyRule} start @returns {void} */
  function visit(start) {
    // Explicit enter and leave frames keep deep dependency chains off the JS call stack.
    const frames = [{ rule: start, leave: false }];
    for (let frame = frames.pop(); frame; frame = frames.pop()) {
      const { rule, leave } = frame;
      if (leave) {
        visiting.delete(rule.slug);
        done.add(rule.slug);
        continue;
      }
      if (done.has(rule.slug)) continue;
      if (visiting.has(rule.slug)) {
        errors.push(`${rule.sourcePath}: cyclic requires chain through ${rule.slug}`);
        continue;
      }
      visiting.add(rule.slug);
      frames.push({ rule, leave: true });
      for (const id of rule.frontmatter.requires ?? []) {
        const other = active.get(id);
        if (!other) errors.push(`${rule.sourcePath}: missing required rule ${id}`);
        else frames.push({ rule: other, leave: false });
      }
    }
  }
  for (const rule of rules) {
    visit(rule);
    const meta = rule.frontmatter;
    for (const id of meta.conflicts_with ?? []) {
      if (active.has(id)) errors.push(`${rule.sourcePath}: conflicts with active rule ${id}`);
    }
    for (const id of meta.supersedes ?? []) {
      if (active.has(id)) warnings.push(`${rule.sourcePath}: superseded rule ${id} is still active`);
    }
    if (meta.status === 'deprecated') warnings.push(`${rule.sourcePath}: deprecated rule is still active`);
    if (meta.expires_at && meta.expires_at <= today) warnings.push(`${rule.sourcePath}: expired ${meta.expires_at}, review before removal`);
    else if (meta.review_after && meta.review_after <= today) warnings.push(`${rule.sourcePath}: review due ${meta.review_after}`);
  }
  return { errors, warnings };
}


// @ts-check
/** @import {YamlValue, ParsedFields, MarkdownDocument, QuoteOptions, SerializeOptions, SerializedFields, Scalar} from './frontmatter-contracts.mjs' */
/** @import {RuleChecks} from './governance-contracts.mjs' */
// Zero-dependency strict YAML frontmatter parser and serializer for rulebook.


const VALID_MODES = ['always', 'glob', 'on-demand', 'manual'];
const CORE_HARNESSES = ['claude', 'codex', 'antigravity'];
const VALID_HARNESSES = ['claude', 'codex', 'antigravity', 'cursor', 'copilot', 'windsurf'];
const ALLOWED_RULE_KEYS = new Set([
  'id',
  'description',
  'mode',
  'paths',
  'harnesses',
  'priority',
  'overrides',
  'locked',
  'invariants',
  ...LIFECYCLE_FIELDS,
]);

/** @param {string} raw @returns {string} */
function stripInlineComment(raw) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && quote === '"') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw.charAt(i - 1)))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

/** @param {string} raw @param {number} lineNo @param {string[]} errors @returns {YamlValue} */
function parseScalar(raw, lineNo, errors) {
  const value = stripInlineComment(raw).trim();
  if (value === '') return '';

  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      errors.push(`Line ${lineNo}: unclosed double-quoted string`);
      return value.slice(1);
    }
    /** @type {unknown} */
    let decoded;
    try {
      decoded = JSON.parse(value);
    } catch {
      // Report invalid escapes with the original line number below.
    }
    if (typeof decoded === 'string') return decoded;
    errors.push(`Line ${lineNo}: invalid escape sequence in double-quoted string`);
    return value.slice(1, -1);
  }

  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      errors.push(`Line ${lineNo}: unclosed single-quoted string`);
      return value.slice(1);
    }
    return value.slice(1, -1).replaceAll("''", "'");
  }

  if (value.startsWith('[') && value.endsWith(']')) {
    return parseInlineArray(value.slice(1, -1), lineNo, errors);
  }
  if (value.startsWith('[') || value.startsWith('{')) {
    errors.push(`Line ${lineNo}: unclosed or unsupported inline YAML collection`);
    return value;
  }

  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10);

  if (value.startsWith('*')) {
    errors.push(`Line ${lineNo}: unquoted value starting with '*' is invalid YAML (quote it, e.g. "${value}")`);
  }

  return value;
}

/** @param {string} inner @param {number} lineNo @param {string[]} errors @returns {YamlValue[]} */
function parseInlineArray(inner, lineNo, errors) {
  const trimmed = inner.trim();
  if (!trimmed) return [];
  const items = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let braceDepth = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
      continue;
    }
    if (ch === ',' && braceDepth === 0) {
      items.push(parseScalar(current, lineNo, errors));
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) {
    errors.push(`Line ${lineNo}: unclosed quote inside inline array`);
  }
  if (current.trim() !== '') {
    items.push(parseScalar(current, lineNo, errors));
  }
  return items;
}

/**
 * Parse optional YAML frontmatter from a Markdown document.
 * Handles UTF-8 BOM and CRLF line endings cleanly.
 * @param {string} input @returns {MarkdownDocument}
 */
function parseFrontmatter(input) {
  const hadBom = input.startsWith('\uFEFF');
  const normalized = (hadBom ? input.slice(1) : input).replace(/\r\n/g, '\n');
  /** @type {string[]} */
  const errors = [];

  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return {
      hasFrontmatter: false,
      hadBom,
      data: {},
      body: normalized,
      rawFrontmatter: '',
      errors,
    };
  }

  const lines = normalized.split('\n');
  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      endIndex = i;
      break;
    }
  }

  if (endIndex === -1) {
    errors.push('Unclosed YAML frontmatter block (missing closing "---")');
    return {
      hasFrontmatter: true,
      hadBom,
      data: {},
      body: normalized,
      rawFrontmatter: '',
      errors,
    };
  }

  const fmLines = lines.slice(1, endIndex);
  const body = lines.slice(endIndex + 1).join('\n').replace(/^\n/, '');
  /** @type {ParsedFields} */
  const data = {};
  /** @type {YamlValue[] | null} */
  let activeList = null;

  for (let i = 0; i < fmLines.length; i += 1) {
    const lineNo = i + 2;
    // The versioned comment form lets older standalone compilers ignore hub metadata.
    const rawLine = String(fmLines[i]).replace(/^# rulebook:v1 (?=invariants:)/, '');
    const trimmed = rawLine.trim();

    if (!trimmed || trimmed.startsWith('#')) continue;

    // Block list item under an active key
    const listMatch = rawLine.match(/^\s+-\s+(.*)$/) || (activeList && rawLine.match(/^-\s+(.*)$/));
    if (listMatch) {
      if (!activeList) {
        errors.push(`Line ${lineNo}: list item without parent key`);
        continue;
      }
      activeList.push(parseScalar(listMatch[0].trimStart().slice(1).trimStart(), lineNo, errors));
      continue;
    }

    activeList = null;
    const kvMatch = rawLine.match(/^[A-Za-z_][A-Za-z0-9_-]*\s*:/);
    if (!kvMatch) {
      errors.push(`Line ${lineNo}: unrecognized YAML line "${trimmed}"`);
      continue;
    }

    const separator = rawLine.indexOf(':');
    const key = rawLine.slice(0, separator).trimEnd();
    const rest = rawLine.slice(separator + 1);
    const restNoComment = stripInlineComment(rest).trim();

    if (key === 'invariants') {
      if (data.invariants !== undefined) errors.push('Line '+lineNo+': duplicate invariants');
      if (restNoComment.startsWith('{')) {
        // A deliberately small YAML subset. Accept a flat map of quoted strings.
        const pairs = [];
        const pair = /\s*([a-z][a-z0-9_.-]*)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*([,}])/y;
        pair.lastIndex = 1;
        for (;;) {
          const match = pair.exec(restNoComment);
          if (!match) { errors.push('Line '+lineNo+': invalid invariant map'); break; }
          pairs.push(match[1]+'='+parseScalar(String(match[2]),lineNo,errors));
          if (match[3] === '}') {
            if (pair.lastIndex !== restNoComment.length) errors.push('Line '+lineNo+': trailing invariant data');
            break;
          }
        }
        data.invariants = pairs;
        continue;
      }
    }

    // Multiline block scalar (> or |)
    if (restNoComment === '>' || restNoComment === '|') {
      const folded = restNoComment === '>';
      const blockLines = [];
      let baseIndent = null;
      while (i + 1 < fmLines.length) {
        const nextLine = String(fmLines[i + 1]);
        if (nextLine.trim() === '') {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        if (baseIndent === null) baseIndent = indentMatch[0].length;
        if (indentMatch[0].length < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i += 1;
      }
      data[key] = folded
        ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trimEnd();
      continue;
    }

    if (restNoComment === '') {
      activeList = [];
      data[key] = activeList;
      continue;
    }

    data[key] = parseScalar(rest, lineNo, errors);
  }

  return {
    hasFrontmatter: true,
    hadBom,
    data,
    body,
    rawFrontmatter: fmLines.join('\n'),
    errors,
  };
}

/**
 * Safely quote a YAML string scalar.
 * When `alwaysQuote` is true, always outputs a double-quoted JSON-escaped string.
 * @param {Scalar} value @param {QuoteOptions} [options] @returns {string}
 */
function quoteYamlString(value, { alwaysQuote = false } = {}) {
  const str = String(value ?? '');
  const needsQuote =
    alwaysQuote ||
    str === '' ||
    /^\s|\s$/.test(str) ||
    /^[*&!|>%@`#?-]/.test(str) ||
    /[:{}[\],#"'\\\n\r\t]/.test(str) ||
    /^(true|false|null|yes|no|on|off|~|-?\d+(\.\d+)?)$/i.test(str);
  return needsQuote ? JSON.stringify(str) : str;
}

/**
 * Serialize a frontmatter object deterministically to a `--- ... ---` block.
 * @param {SerializedFields} data @param {SerializeOptions} [options] @returns {string}
 */
function serializeFrontmatter(data, { keyOrder = [], alwaysQuoteKeys = new Set() } = {}) {
  const keys = [
    ...keyOrder.filter((k) => Object.prototype.hasOwnProperty.call(data, k) && data[k] !== undefined),
    ...Object.keys(data).filter((k) => !keyOrder.includes(k) && data[k] !== undefined),
  ];

  const lines = ['---'];
  for (const key of keys) {
    const val = data[key];
    if (val === undefined || val === null) continue;
    const forceQuote = alwaysQuoteKeys.has(key);

    if (typeof val === 'object') {
      if (val.length === 0) continue;
      lines.push(`${key}:`);
      for (const item of val) {
        lines.push(`  - ${quoteYamlString(item, { alwaysQuote: forceQuote })}`);
      }
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      lines.push(`${key}: ${val}`);
    } else {
      lines.push(`${key}: ${quoteYamlString(val, { alwaysQuote: forceQuote })}`);
    }
  }
  lines.push('---');
  return `${lines.join('\n')}\n`;
}

/**
 * Validate a parsed canonical rule's frontmatter object.
 * @param {ParsedFields} data @param {string} [relPath] @param {readonly string[]} [supported] @returns {RuleChecks}
 */
function validateRuleFrontmatter(data, relPath = '<rule>', supported = VALID_HARNESSES) {
  /** @type {string[]} */
  const errors = [];
  const warnings = [];

  errors.push(...validateLifecycle(data, relPath));
  for (const key of Object.keys(data)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      errors.push(`${relPath}: unknown frontmatter key "${key}" (allowed: ${[...ALLOWED_RULE_KEYS].join(', ')})`);
    }
  }

  if (!data.mode || typeof data.mode !== 'string') {
    errors.push(`${relPath}: missing required frontmatter key "mode" (one of: ${VALID_MODES.join(', ')})`);
  } else if (!VALID_MODES.includes(data.mode)) {
    errors.push(`${relPath}: invalid mode "${data.mode}" (must be one of: ${VALID_MODES.join(', ')})`);
  }

  if (data.id !== undefined) {
    if (typeof data.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(data.id)) {
      errors.push(`${relPath}: "id" must be lowercase alphanumeric/hyphen/underscore/dot`);
    }
  }

  if (data.description !== undefined && typeof data.description !== 'string') {
    errors.push(`${relPath}: "description" must be a string`);
  }

  if ((data.mode === 'on-demand' || data.mode === 'manual') && !String(data.description ?? '').trim()) {
    errors.push(`${relPath}: mode "${data.mode}" requires a non-empty "description"`);
  } else if (data.mode === 'glob' && !String(data.description ?? '').trim()) {
    warnings.push(`${relPath}: "description" is recommended for mode "glob" (used in Codex index and Antigravity fallback pointers)`);
  }

  if (data.mode === 'glob') {
    if (!Array.isArray(data.paths) || data.paths.length === 0) {
      errors.push(`${relPath}: mode "glob" requires a non-empty "paths" list`);
    } else {
      for (const p of data.paths) {
        if (typeof p !== 'string' || !p.trim()) {
          errors.push(`${relPath}: every entry in "paths" must be a non-empty string`);
        }
      }
    }
  } else if (data.paths !== undefined && Array.isArray(data.paths) && data.paths.length > 0) {
    warnings.push(`${relPath}: "paths" is ignored when mode is "${data.mode}" (change mode to "glob" or remove "paths")`);
  }

  if (data.harnesses !== undefined) {
    if (!Array.isArray(data.harnesses) || data.harnesses.length === 0) {
      errors.push(`${relPath}: "harnesses" must be a non-empty list of: ${supported.join(', ')}`);
    } else {
      for (const h of data.harnesses) {
        if (typeof h !== 'string' || !supported.includes(h)) {
          errors.push(`${relPath}: unsupported harness "${h}" (allowed: ${supported.join(', ')})`);
        }
      }
    }
  }

  if (data.priority !== undefined) {
    if (typeof data.priority !== 'number' || !Number.isInteger(data.priority)) {
      errors.push(`${relPath}: "priority" must be an integer`);
    }
  }

  if (data.overrides !== undefined) {
    if (typeof data.overrides !== 'string' || !data.overrides.trim()) {
      errors.push(`${relPath}: "overrides" must be a non-empty relative path to a hub rule`);
    } else if (data.overrides.split(/[\\/]/).includes('..')) {
      errors.push(`${relPath}: "overrides" path cannot contain ".." traversal segments`);
    }
  }

  if (data.invariants !== undefined) {
    const keys = new Set();
    if (!Array.isArray(data.invariants) || !data.invariants.length || data.mode !== 'always') {
      errors.push(relPath + ': invariants require a non-empty list or map on an always rule');
    } else for (const item of data.invariants) {
      const match = typeof item === 'string' && /^([a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+)=(\S[^\r\n]*)$/.exec(item);
      if (!match || keys.has(match[1])) errors.push(relPath + ': invalid or duplicate invariant');
      else keys.add(match[1]);
    }
  }

  if (data.locked !== undefined && typeof data.locked !== 'boolean') {
    errors.push(`${relPath}: "locked" must be a boolean (true or false)`);
  }

  return { errors, warnings };
}


// @ts-check
/** @import {BraceGroup, ExpansionLimits, Expansion, GlobDiagnostics, PathAnalysis, NormalizedGlob, AntigravityGlobs, GlobImportOptions, GlobInput, CanonicalPaths} from './glob-contracts.d.mts' */
// Glob validation, brace expansion (respecting Claude Code's DoS budget),
// and Antigravity glob normalization (`**/` prefixing, no braces, comma-string).

const CLAUDE_BRACE_MAX_PATTERNS = 1000;
const CLAUDE_BRACE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Find the first top-level `{a,b}` brace group in a pattern, respecting backslash escapes.
 * Returns null if no unescaped comma-containing brace group exists.
 * @param {string} pattern @returns {BraceGroup | null}
 */
function findBraceGroup(pattern) {
  let depth = 0;
  let start = -1;
  let hasTopComma = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) {
        start = i;
        hasTopComma = false;
      }
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          if (hasTopComma) {
            return { start, end: i };
          }
          start = -1;
        }
      }
    } else if (ch === ',' && depth === 1) {
      hasTopComma = true;
    }
  }
  return null;
}

/** @param {string} content @returns {string[]} */
function splitTopLevelCommas(content) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '\\') {
      current += ch + (content[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Validate glob syntax for cross-harness hazards (unclosed `[` brackets, unclosed `{` braces, empty patterns).
 * @param {unknown} pattern @returns {GlobDiagnostics}
 */
function validateGlobSyntax(pattern) {
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  if (typeof pattern !== 'string' || !pattern.trim()) {
    errors.push('Glob pattern must be a non-empty string');
    return { errors, warnings };
  }

  let inBracket = false;
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inBracket) {
      if (ch === ']') inBracket = false;
      continue;
    }
    if (ch === '[') {
      inBracket = true;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) {
        errors.push(`Unmatched '}' in glob "${pattern}"`);
        braceDepth = 0;
      }
    }
  }

  if (inBracket) {
    errors.push(
      `Unclosed '[' bracket class in glob "${pattern}" (Claude Code matches nothing for invalid brackets; escape literal '[' as '\\[')`,
    );
  }
  if (braceDepth > 0) {
    errors.push(`Unclosed '{' brace group in glob "${pattern}"`);
  }
  if (pattern.startsWith('./')) {
    warnings.push(`Glob "${pattern}" has a leading "./" — omit "./" for cleaner cross-harness matching`);
  }
  if (pattern.includes('\\') && !/\\[[{}*?[\]\\]/.test(pattern)) {
    warnings.push(`Glob "${pattern}" contains backslashes — use forward slashes "/" across platforms`);
  }

  return { errors, warnings };
}

/**
 * Expand `{a,b}` brace groups in a single pattern with strict pattern/byte limits.
 * @param {string} pattern @param {ExpansionLimits} [limits] @returns {Expansion}
 */
function expandBraces(
  pattern,
  { maxPatterns = CLAUDE_BRACE_MAX_PATTERNS, maxBytes = CLAUDE_BRACE_MAX_BYTES } = {},
) {
  const initialGroup = findBraceGroup(pattern);
  if (!initialGroup) {
    return {
      patterns: [pattern],
      hasBraces: false,
      expandedCount: 1,
      totalBytes: Buffer.byteLength(pattern, 'utf8'),
      exceededBudget: false,
    };
  }

  const queue = [pattern];
  const expanded = [];
  let totalBytes = 0;
  let exceededBudget = false;

  while (true) {
    const current = queue.shift();
    if (current === undefined) break;
    const group = findBraceGroup(current);
    if (!group) {
      expanded.push(current);
      totalBytes += Buffer.byteLength(current, 'utf8');
      if (expanded.length > maxPatterns || totalBytes > maxBytes) {
        exceededBudget = true;
        break;
      }
      continue;
    }

    const prefix = current.slice(0, group.start);
    const suffix = current.slice(group.end + 1);
    const options = splitTopLevelCommas(current.slice(group.start + 1, group.end));
    if (expanded.length + queue.length + options.length > maxPatterns) {
      exceededBudget = true;
      break;
    }
    for (const opt of options) {
      queue.push(`${prefix}${opt}${suffix}`);
    }
  }

  if (exceededBudget) {
    return {
      patterns: [pattern],
      hasBraces: true,
      expandedCount: maxPatterns + 1,
      totalBytes,
      exceededBudget: true,
    };
  }

  return {
    patterns: expanded,
    hasBraces: true,
    expandedCount: expanded.length,
    totalBytes,
    exceededBudget: false,
  };
}

/**
 * Analyze a full `paths` array against Claude Code's combined brace-expansion budget
 * (1,000 expanded patterns and 4 MiB shared across all brace-containing patterns in one rule).
 * @param {CanonicalPaths} paths @returns {PathAnalysis}
 */
function analyzeClaudePaths(paths) {
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  let braceExpandedPatterns = 0;
  let braceExpandedBytes = 0;
  let exceededBudget = false;

  for (const raw of paths) {
    const syntax = validateGlobSyntax(raw);
    errors.push(...syntax.errors);
    warnings.push(...syntax.warnings);
    if (syntax.errors.length > 0) continue;

    const exp = expandBraces(raw);
    if (!exp.hasBraces) continue;
    if (exp.exceededBudget) {
      exceededBudget = true;
      errors.push(
        `Glob "${raw}" exceeds Claude Code's brace expansion budget (${CLAUDE_BRACE_MAX_PATTERNS} patterns / 4 MiB); Claude leaves over-budget braces unexpanded so they match nothing`,
      );
      continue;
    }
    braceExpandedPatterns += exp.expandedCount;
    braceExpandedBytes += exp.totalBytes;
  }

  if (!exceededBudget && (braceExpandedPatterns > CLAUDE_BRACE_MAX_PATTERNS || braceExpandedBytes > CLAUDE_BRACE_MAX_BYTES)) {
    exceededBudget = true;
    errors.push(
      `Combined brace expansions across rule paths (${braceExpandedPatterns} patterns, ${braceExpandedBytes} bytes) exceed Claude Code's shared budget (${CLAUDE_BRACE_MAX_PATTERNS} patterns / 4 MiB)`,
    );
  }

  return {
    errors,
    warnings,
    braceExpandedPatterns,
    braceExpandedBytes,
    exceededBudget,
  };
}

// Normalize a single non-brace pattern for Antigravity's `globs:` string:
// - Antigravity matches against absolute paths and bare file names.
// - Strip leading `./`
// - Strip leading `/` (root-anchored Claude syntax; warn that Antigravity matches against absolute paths)
// - Prefix workspace-relative directory paths (containing `/`) with `**/` unless already starting with `**/`.
// - Keep bare filename globs like `*.ts` or `Makefile` untouched.
/** @param {string} pattern @returns {NormalizedGlob} */
function normalizeSingleAntigravityGlob(pattern) {
  /** @type {string[]} */
  const warnings = [];
  let p = pattern.trim();
  if (p.startsWith('./')) p = p.slice(2);
  if (p.startsWith('/')) {
    warnings.push(
      `Root-anchored Claude glob "${pattern}" normalized to "**/${p.slice(1)}" for Antigravity (Antigravity matches globs against absolute paths and filenames, not repo-root anchors)`,
    );
    p = `**/${p.slice(1)}`;
  } else if (p.includes('/') && !p.startsWith('**/')) {
    p = `**/${p}`;
  }
  return { pattern: p, warnings };
}

// Convert canonical `paths` array into Antigravity's required comma-separated `globs` string:
// - Expands `{a,b}` braces into separate patterns
// - Prefixes workspace-relative directory paths with `**/`
// - Deduplicates patterns preserving order
/** @param {CanonicalPaths} paths @returns {AntigravityGlobs} */
function toAntigravityGlobs(paths) {
  const result = [];
  const seen = new Set();
  /** @type {string[]} */
  const warnings = [];
  const errors = [];

  for (const raw of paths) {
    const exp = expandBraces(raw);
    if (exp.exceededBudget) {
      errors.push(`Cannot expand braces in "${raw}" for Antigravity globs (exceeded expansion limit)`);
      continue;
    }
    for (const expanded of exp.patterns) {
      const normalized = normalizeSingleAntigravityGlob(expanded);
      warnings.push(...normalized.warnings);
      if (!seen.has(normalized.pattern)) {
        seen.add(normalized.pattern);
        result.push(normalized.pattern);
      }
    }
  }

  return {
    globsString: result.join(', '),
    patterns: result,
    warnings,
    errors,
  };
}

// Parse a comma-separated Antigravity/Cursor glob string into a canonical paths array,
// stripping redundant leading `**/` on multi-segment workspace paths when migrating.
/** @param {GlobInput} rawGlobs @param {GlobImportOptions} [options] @returns {CanonicalPaths} */
function fromCommaGlobs(rawGlobs, { stripLeadingGlobstar = false } = {}) {
  const list = Array.isArray(rawGlobs)
    ? rawGlobs.flatMap((item) => splitTopLevelCommas(String(item)))
    : splitTopLevelCommas(String(rawGlobs ?? ''));

  const out = [];
  const seen = new Set();
  for (const entry of list) {
    let p = entry.trim();
    if (!p) continue;
    if (stripLeadingGlobstar && p.startsWith('**/') && p.slice(3).includes('/')) {
      p = p.slice(3);
    }
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}


// Config files can contain extension fields. Check known fields and retain unknown keys on round trips.
/** @import { Decoder, FieldChecks, ProjectSource, GlobalSource, LocalSource, ManifestSource, HubLock, Subscription, Budget } from './config-contracts.mjs' */

/** @param {unknown} value @returns {value is string} */
const configText = value => typeof value === 'string';
/** @param {unknown} value @returns {value is number} */
const configNumber = value => typeof value === 'number' && Number.isFinite(value);
/** @param {unknown} value @returns {value is boolean} */
const configFlag = value => typeof value === 'boolean';
/** @param {unknown} value @returns {value is string | null} */
const nullableText = value => value === null || configText(value);
/** @param {unknown} value @returns {value is object} */
const configObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** @template T @param {Decoder<T>} check @returns {Decoder<T[]>} */
function configList(check) {
  return value => Array.isArray(value) && value.every(check);
}
/** @template T @param {Decoder<T>} check @returns {Decoder<Record<string,T>>} */
function configMap(check) {
  /** @param {unknown} value @returns {value is Record<string,T>} */
  function matches(value) {
    return configObject(value) && Object.values(value).every(check);
  }
  return matches;
}
/** @template {object} T @param {FieldChecks<T>} checks @returns {Decoder<Partial<T>>} */
function configShape(checks) {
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
const projectSource = configShape({
  ...versionFields,...commonFields,enabled:configFlag,scope:configText,harnesses:configTexts,agentsMdMode:configText,
});
/** @type {Decoder<GlobalSource>} */
const globalSource = configShape({
  ...versionFields,defaultHarnesses:configTexts,claudeShim:configText,defaultHub:nullableText,
  autoInit:configShape({enabled:configFlag,global:configFlag,project:configFlag,autoAbsorb:configFlag,
    optimizeHints:configFlag,excludePaths:configTexts,allowedOrgs:configTexts}),
  global:configShape({...commonFields,installed:configFlag,initializedAt:configText,rootFileMode:configText,
    harnesses: value => value === 'auto' || configTexts(value)}),
  hubs:configMap(configShape({...hubLocationFields,defaultBranch:configText,registeredAt:configText})),
});
/** @type {Decoder<LocalSource>} */
const localSource = configShape({hubLocalPath:configText,hubLocalPaths:configMap(configText)});
/** @type {Decoder<ManifestSource>} */
const manifestSource = configShape({
  version:configNumber, files:configTexts,claudeShim: value => value === 'rules' || value === 'root',
  managedSettingsEntries:configMap(configShape({allow:configTexts,ask:configTexts,deny:configTexts})),
});
/** @type {Decoder<HubLock>} */
const lockSource = configShape({
  version:configNumber, hub:configText, remote:configText, ref:configText, commit:nullableText,
  pulledAt:configText,resolvedOrder:configTexts,
  files:configMap(configShape({source:configText,sha256:configText,locked:configFlag,hub:nullableText,viaHubs:configTexts})),
  hubs:configMap(configShape({direct:configFlag,via:configTexts,parents:configTexts,remote:configText,ref:configText,
    commit:nullableText,packs:configTexts,requiredPacks:configTexts,include:configTexts,exclude:configTexts})),
});

/** @template T @param {string} text @param {Decoder<T>} check @returns {T} */
function decodeConfig(text, check) {
  const input = /** @type {unknown} */ (JSON.parse(text));
  if (!check(input)) throw new Error('Unexpected field types in configuration document');
  return input;
}




/** @import {Homes} from './config-contracts.mjs' */

/** Explicit overrides take precedence over provider paths and platform defaults.
 * @param {NodeJS.ProcessEnv} env
 * @param {(id:keyof Homes)=>string|null} [fromSpi]
 * @returns {Homes}
 */
function resolveLocalHomes(env, fromSpi = () => null) {
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  return {
    claude: path.resolve(env['CLAUDE_CONFIG_DIR'] || fromSpi('claude') || path.join(home, '.claude')),
    codex: path.resolve(env['CODEX_HOME'] || fromSpi('codex') || path.join(home, '.codex')),
    antigravity: path.resolve(env['GEMINI_CONFIG_DIR'] || fromSpi('antigravity') || path.join(home, '.gemini', 'config')),
    cursor: path.resolve(env['CURSOR_CONFIG_DIR'] || fromSpi('cursor') || path.join(home, '.cursor')),
    copilot: path.resolve(env['COPILOT_CONFIG_DIR'] || fromSpi('copilot') || path.join(home, '.copilot')),
    windsurf: path.resolve(env['WINDSURF_CONFIG_DIR'] || fromSpi('windsurf') || path.join(home, '.codeium', 'windsurf')),
  };
}


// Repository & global config (v3), canonical rule discovery, v2->v3 config migration, and safe path utilities.




/** @import { ProjectConfig, ProjectSource, GlobalConfig, GlobalSource, GlobalOptions, Subscription, Homes, LoadedProject, LoadedGlobal, LocalSource, LoadedLocal, CanonicalRule, RuleChange, Manifest, HubLock, LockedFile, LockedHub, MigrationOptions, MigrationChange, Migration } from './config-contracts.mjs' */





const RULES_DIR_NAME = '.rules';
const CONFIG_FILE_NAME = 'config.json';
const LOCAL_CONFIG_FILE_NAME = 'local.json';
const MANIFEST_FILE_NAME = '.manifest.json';
const HUB_LOCK_FILE_NAME = 'hub-lock.json';
const HUB_SUBDIR_NAME = 'hub';
const POLICIES_SUBDIR_NAME = 'policies';
const BACKUPS_SUBDIR_NAME = '.backups';
const LAST_NOTICE_FILE_NAME = '.last-notice.json';
const REGISTRY_FILE_NAME = 'registry.json';
const NUDGE_STATE_FILE_NAME = '.nudge-state.json';
const CONFIG_VERSION = 3;
const HUB_LOCK_VERSION = 2;

const PLUGIN_VERSION = (() => {
  try {
    const pkg = /** @type {unknown} */ (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')));
    if (pkg && typeof pkg === 'object' && 'version' in pkg && typeof pkg.version === 'string' && pkg.version) return pkg.version;
    return '0.3.0';
  } catch {
    return '0.3.0';
  }
})();

const DEFAULT_BUDGETS = Object.freeze({
  agentsMdMaxBytes: 24000,
  codexCombinedMaxBytes: 32768,
  claudeRecommendedLines: 200,
  antigravityRuleMaxBytes: 24000,
  antigravityAlwaysMaxTokens: 20000,
});

const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  initialized: true,
  scope: 'project',
  harnesses: ['claude', 'codex', 'antigravity'],
  agentsMdMode: 'generated', // 'generated' | 'managed-section'
  claudeShim: 'root', // 'root' | 'rules' (project only)
  claudeOnDemand: 'skill', // 'skill' | 'index-only'
  claudeManual: 'skill', // 'skill' | 'index-only'
  codexIndex: true,
  budgets: DEFAULT_BUDGETS,
  hubs: [],
});

const DEFAULT_AUTO_INIT = Object.freeze({
  enabled: true,
  global: true,
  project: true,
  autoAbsorb: true,
  optimizeHints: true,
  excludePaths: [],
  allowedOrgs: [],
});

const DEFAULT_GLOBAL_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  initialized: false,
  defaultHarnesses: ['claude', 'codex', 'antigravity'],
  autoInit: DEFAULT_AUTO_INIT,
  global: {
    installed: false,
    harnesses: ['claude', 'codex', 'antigravity'],
    rootFileMode: 'managed-section', // 'managed-section' | 'generated'
    claudeOnDemand: 'skill',
    claudeManual: 'skill',
    codexIndex: true,
    budgets: DEFAULT_BUDGETS,
    hubs: [],
  },
  hubs: {},
  defaultHub: null,
});

/** @param {string} filePath @returns {string} */
function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

/** @param {string} relPath @returns {boolean} */
function isHubRuleRelPath(relPath) {
  return toPosix(relPath).startsWith(`${HUB_SUBDIR_NAME}/`);
}

/** @param {string} relPath @returns {string|null} */
function extractHubNameFromRelPath(relPath) {
  const posix = toPosix(relPath);
  if (!posix.startsWith(`${HUB_SUBDIR_NAME}/`)) return null;
  const rest = posix.slice(HUB_SUBDIR_NAME.length + 1);
  const slash = rest.indexOf('/');
  return slash === -1 ? null : rest.slice(0, slash);
}

// Normalize an `overrides:` frontmatter target from either project form ("hub/<hub>/<rel>" or ".rules/hub/<hub>/<rel>")
// or child-hub form ("<hub>/<rel>") into canonical materialized relPath ("hub/<hub>/<rel>").
/** @param {unknown} rawTarget @returns {string|null} */
function normalizeOverrideTarget(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return null;
  let cleaned = toPosix(rawTarget.trim()).replace(/^\/+/, '');
  if (cleaned.startsWith(`${RULES_DIR_NAME}/`)) {
    cleaned = cleaned.slice(RULES_DIR_NAME.length + 1);
  }
  if (!cleaned.startsWith(`${HUB_SUBDIR_NAME}/`)) {
    // Child-hub shorthand: "<hubName>/<relPath>" (optional "rules/" after hubName stripped)
    const slash = cleaned.indexOf('/');
    if (slash > 0) {
      const hubPart = cleaned.slice(0, slash);
      const rest = cleaned.slice(slash + 1).replace(/^rules\//, '');
      cleaned = `${HUB_SUBDIR_NAME}/${hubPart}/${rest}`;
    } else {
      cleaned = `${HUB_SUBDIR_NAME}/${cleaned}`;
    }
  } else {
    // Strip accidental "rules/" after hub/<name>/
    const afterHub = cleaned.slice(HUB_SUBDIR_NAME.length + 1);
    const slash = afterHub.indexOf('/');
    if (slash > 0) {
      const hubPart = afterHub.slice(0, slash);
      const rest = afterHub.slice(slash + 1).replace(/^rules\//, '');
      cleaned = `${HUB_SUBDIR_NAME}/${hubPart}/${rest}`;
    }
  }
  if (!cleaned.endsWith('.md')) cleaned += '.md';
  return cleaned;
}

// Resolve a relative path safely inside a base root (prevents path traversal).
/** @param {string} baseDir @param {string} relPath @returns {string} */
function resolveInside(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path "${relPath}" escapes root "${resolvedBase}"`);
  }
  return resolvedTarget;
}

// Find the repository root from a starting directory (nearest ancestor with `.rules` or `.git`, else startDir).
/** @param {string} [startDir] @returns {string} */
function resolveRepoRoot(startDir = process.cwd()) {
  const absStart = path.resolve(startDir);
  let cur = absStart;
  for (;;) {
    if (fs.existsSync(path.join(cur, RULES_DIR_NAME, CONFIG_FILE_NAME))) return cur;
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return absStart;
    cur = parent;
  }
}

/** @param {string} repoRoot @returns {string} */
function rulesDir(repoRoot) {
  return path.join(path.resolve(repoRoot), RULES_DIR_NAME);
}

/** @param {string} repoRoot @returns {string} */
function configPath(repoRoot) {
  return path.join(rulesDir(repoRoot), CONFIG_FILE_NAME);
}

/** @param {string} repoRoot @returns {string} */
function localConfigPath(repoRoot) {
  return path.join(rulesDir(repoRoot), LOCAL_CONFIG_FILE_NAME);
}

/** @param {string} repoRoot @returns {string} */
function manifestPath(repoRoot) {
  return path.join(rulesDir(repoRoot), MANIFEST_FILE_NAME);
}

/** @param {string} repoRoot @returns {string} */
function hubLockPath(repoRoot) {
  return path.join(rulesDir(repoRoot), HUB_LOCK_FILE_NAME);
}

/** @param {string} repoRoot @returns {string} */
function policiesDir(repoRoot) {
  return path.join(rulesDir(repoRoot), POLICIES_SUBDIR_NAME);
}

/** @param {string} repoRoot @returns {string} */
function backupsDir(repoRoot) {
  return path.join(rulesDir(repoRoot), BACKUPS_SUBDIR_NAME);
}

/** @param {string} repoRoot @returns {string} */
function lastNoticePath(repoRoot) {
  return path.join(rulesDir(repoRoot), LAST_NOTICE_FILE_NAME);
}

/** @param {string} repoRoot @returns {boolean} */
function isInitialized(repoRoot) {
  return fs.existsSync(configPath(repoRoot));
}

// Global home & harness directories (respecting env overrides for portability & isolated tests).
/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function resolveGlobalHome(env = process.env) {
  if (env['RULEBOOK_HOME']) return path.resolve(env['RULEBOOK_HOME']);
  if (env['XDG_CONFIG_HOME']) return path.join(path.resolve(env['XDG_CONFIG_HOME']), 'rulebook');
  const home = env['HOME'] || env['USERPROFILE'] || os.homedir();
  return path.join(path.resolve(home), '.config', 'rulebook');
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalConfigPath(env = process.env) {
  return path.join(resolveGlobalHome(env), CONFIG_FILE_NAME);
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalRulesDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'rules');
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalManifestPath(env = process.env) {
  return path.join(resolveGlobalHome(env), MANIFEST_FILE_NAME);
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalHubLockPath(env = process.env) {
  return path.join(resolveGlobalHome(env), HUB_LOCK_FILE_NAME);
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalCacheDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'cache');
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalPoliciesDir(env = process.env) {
  return path.join(resolveGlobalHome(env), POLICIES_SUBDIR_NAME);
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalBackupsDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'backups');
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalLastNoticePath(env = process.env) {
  return path.join(resolveGlobalHome(env), 'last-notice.json');
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalRegistryPath(env = process.env) {
  return path.join(resolveGlobalHome(env), REGISTRY_FILE_NAME);
}

/** @param {NodeJS.ProcessEnv} [env] @returns {string} */
function globalNudgeStatePath(env = process.env) {
  return path.join(resolveGlobalHome(env), NUDGE_STATE_FILE_NAME);
}

/** @param {NodeJS.ProcessEnv} [env] @returns {Homes} */
function resolveHarnessHomes(env = process.env) {
  // Guard with typeof so standalone `.rules/sync.mjs` (which strips imports) still evaluates safely.
  if (typeof resolveHarnessHomesFromSpi === 'function') {
    const res = resolveHarnessHomesFromSpi({ env });
    return {
      claude: res.claude,
      codex: res.codex,
      antigravity: res.antigravity,
      cursor: res.cursor,
      copilot: res.copilot,
      windsurf: res.windsurf,
    };
  }
  return resolveLocalHomes(env);
}

/** @param {Partial<Subscription>|null} raw @returns {Subscription|undefined} */
function normalizeHubSubscription(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  /** @type {Subscription} */
  const sub = {
    enabled: raw.enabled !== false, packs: [], include: [], exclude: [],
  };
  if (raw.name) sub.name = String(raw.name);
  if (raw.remote) sub.remote = String(raw.remote);
  if (raw.path) sub.path = String(raw.path);
  if (raw.ref) sub.ref = String(raw.ref);
  if (raw.transport) sub.transport = String(raw.transport);
  sub.packs = Array.isArray(raw.packs) ? [...new Set(raw.packs.map(String))] : [];
  sub.include = Array.isArray(raw.include)
    ? [...new Set(raw.include.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
    : [];
  sub.exclude = Array.isArray(raw.exclude)
    ? [...new Set(raw.exclude.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
    : [];
  return sub;
}

/** @param {Partial<Subscription>[]|undefined} rawHubs @returns {Subscription[]} */
function normalizeHubSubscriptions(rawHubs) {
  if (!Array.isArray(rawHubs)) return [];
  return rawHubs
    .map(normalizeHubSubscription)
    .filter(entry => entry !== undefined);
}

/** @param {ProjectSource} [raw] @returns {ProjectConfig} */
function normalizeConfig(raw = {}) {
  const cleanRaw = { ...raw };
  delete cleanRaw.hub; // v3 uses hubs[] only; legacy raw.hub is checked during validation
  const merged = {
    ...DEFAULT_CONFIG,
    ...cleanRaw,
    version: raw.version ?? CONFIG_VERSION,
    initialized: raw.initialized !== false,
    scope: raw.scope || 'project',
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(raw.budgets && typeof raw.budgets === 'object' ? raw.budgets : {}),
    },
    hubs: normalizeHubSubscriptions(raw.hubs),
  };
  return merged;
}

/** @param {ProjectConfig} cfg @param {ProjectSource|null} [raw] @param {readonly string[]} [supported] @returns {string[]} */
function validateConfig(cfg, raw = null, supported = VALID_HARNESSES) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') {
    return ['Config must be a JSON object'];
  }
  /** @type {ProjectSource} */
  const source = raw && typeof raw === 'object' ? raw : cfg;

  if (cfg.version !== CONFIG_VERSION) {
    errors.push(
      `Unsupported config version "${cfg.version}" (rulebook v3 requires version ${CONFIG_VERSION} with "hubs: [...]"). Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).`,
    );
  }
  if (source.hub !== undefined) {
    errors.push(
      'Legacy singular "hub" field is not supported in config v3 (replaced by ordered "hubs: [...]"). Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).',
    );
  }
  if (!Array.isArray(cfg.harnesses) || cfg.harnesses.length === 0) {
    errors.push(`"harnesses" must be a non-empty array of: ${supported.join(', ')}`);
  } else {
    for (const h of cfg.harnesses) {
      if (!supported.includes(h)) {
        errors.push(`Unsupported harness "${h}" in config.json`);
      }
    }
  }
  if (!['generated', 'managed-section'].includes(cfg.agentsMdMode)) {
    errors.push(`Invalid agentsMdMode "${cfg.agentsMdMode}" (expected "generated" or "managed-section")`);
  }
  if (!['root', 'rules'].includes(cfg.claudeShim)) {
    errors.push('Invalid claudeShim (expected "root" or "rules")');
  }
  if (source.claudeShim !== undefined && cfg.scope !== 'project') {
    errors.push('claudeShim is a project-only option');
  }
  if (!['skill', 'index-only'].includes(cfg.claudeOnDemand)) {
    errors.push(`Invalid claudeOnDemand "${cfg.claudeOnDemand}" (expected "skill" or "index-only")`);
  }
  if (!['skill', 'index-only'].includes(cfg.claudeManual)) {
    errors.push(`Invalid claudeManual "${cfg.claudeManual}" (expected "skill" or "index-only")`);
  }
  if (typeof cfg.codexIndex !== 'boolean') {
    errors.push('"codexIndex" must be a boolean');
  }
  if (source.hubs !== undefined && !Array.isArray(source.hubs)) {
    errors.push('"hubs" must be an array of hub subscription objects');
  } else if (Array.isArray(cfg.hubs)) {
    const seenNames = new Set();
    for (let i = 0; i < cfg.hubs.length; i += 1) {
      const sub = cfg.hubs[i];
      if (!sub || typeof sub !== 'object') {
        errors.push(`"hubs[${i}]" must be an object`);
        continue;
      }
      if (sub.enabled !== false && !sub.name && !sub.path && !sub.remote) {
        errors.push(`"hubs[${i}]" requires at least one of "name", "path", or "remote"`);
      }
      if (sub.name) {
        if (seenNames.has(sub.name)) {
          errors.push(`Duplicate hub subscription "${sub.name}" in "hubs[]"`);
        }
        seenNames.add(sub.name);
      }
    }
  }
  return errors;
}

/** @param {string} repoRoot @param {readonly string[]} [supported] @returns {LoadedProject} */
function loadConfig(repoRoot, supported = VALID_HARNESSES) {
  const file = configPath(repoRoot);
  if (!fs.existsSync(file)) {
    return { exists: false, config: normalizeConfig({ initialized: false }), raw: null, needsMigration: false, errors: [] };
  }
  try {
    const parsed = decodeConfig(fs.readFileSync(file, 'utf8'), projectSource);
    const config = normalizeConfig(parsed);
    const errors = validateConfig(config, parsed, supported);
    const needsMigration = parsed.version !== CONFIG_VERSION || parsed.hub !== undefined;
    return { exists: true, config, raw: parsed, needsMigration, errors };
  } catch (err) {
    return {
      exists: true,
      config: normalizeConfig({ initialized: false }),
      raw: null,
      needsMigration: false,
      errors: [`Failed to parse ${RULES_DIR_NAME}/${CONFIG_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

/** Only an explicit, local project config enrolls a checkout. Never infer consent
 * from normalized defaults, a parent repository, user settings or harness files.
 * @param {string|null|undefined} root @param {string|null} [harness] @returns {boolean}
 */
function projectEnabled(root, harness = null) {
  if (!root || fs.existsSync(path.join(root, '.rulebookignore'))) return false;
  try {
    if (!fs.lstatSync(rulesDir(root)).isDirectory() || !fs.lstatSync(configPath(root)).isFile()) return false;
    const loaded = loadConfig(root);
    return loaded.raw?.initialized === true && loaded.raw.enabled !== false &&
      !loaded.needsMigration && !loaded.errors.length && loaded.config.scope === 'project' &&
      (!harness || loaded.config.harnesses.includes(harness));
  } catch {
    return false;
  }
}

/** @param {string} repoRoot @param {ProjectSource} cfg @returns {void} */
function saveProjectConfig(repoRoot, cfg) {
  const file = configPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeConfig({ ...cfg, version: CONFIG_VERSION });
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
}

/** @param {string} repoRoot @returns {boolean} */
function ensureRulesGitignore(repoRoot) {
  const giFile = path.join(rulesDir(repoRoot), '.gitignore');
  const original = fs.existsSync(giFile) ? fs.readFileSync(giFile,'utf8') : null;
  const next = rulesIgnoreContent(original);
  if (next === original) return false;
  fs.mkdirSync(path.dirname(giFile), { recursive: true });
  fs.writeFileSync(giFile, next, 'utf8');
  return true;
}

/** @param {string|null} original @returns {string} */
function rulesIgnoreContent(original) {
  const required = [LOCAL_CONFIG_FILE_NAME, BACKUPS_SUBDIR_NAME + '/', LAST_NOTICE_FILE_NAME];
  if (original === null) return required.join('\n') + '\n';
  const lines = new Set(original.split(/\r?\n/).map(line => line.trim()));
  const missing = required.filter(entry => !lines.has(entry));
  return missing.length ? original.trimEnd() + '\n' + missing.join('\n') + '\n' : original;
}

/** @param {string} repoRoot @returns {LoadedLocal} */
function loadProjectLocalConfig(repoRoot) {
  const file = localConfigPath(repoRoot);
  if (!fs.existsSync(file)) return { exists: false, data: { hubLocalPaths: {} } };
  try {
    const parsed = decodeConfig(fs.readFileSync(file, 'utf8'), localSource);
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    const hubLocalPaths = raw.hubLocalPaths && typeof raw.hubLocalPaths === 'object' ? { ...raw.hubLocalPaths } : {};
    return {
      exists: true,
      data: {
        ...raw,
        hubLocalPaths,
      },
    };
  } catch {
    return { exists: true, data: { hubLocalPaths: {} } };
  }
}

/** @param {string} repoRoot @param {LocalSource} data @returns {void} */
function saveProjectLocalConfig(repoRoot, data) {
  ensureRulesGitignore(repoRoot);
  const file = localConfigPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = { ...data };
  delete clean.hubLocalPath; // v3 uses hubLocalPaths map
  fs.writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
}

/** @param {GlobalSource} [raw] @param {readonly string[]} [supported] @returns {GlobalConfig} */
function normalizeGlobalConfig(raw = {}, supported = VALID_HARNESSES) {
  const rawGlobal = raw.global && typeof raw.global === 'object' ? raw.global : {};
  const cleanGlobal = { ...rawGlobal };
  delete cleanGlobal.hub;
  /** @type {GlobalOptions} */
  const globalSection = {
    ...DEFAULT_GLOBAL_CONFIG.global,
    ...cleanGlobal,
    harnesses:
      cleanGlobal.harnesses === 'auto'
        ? 'auto'
        : Array.isArray(cleanGlobal.harnesses)
          ? cleanGlobal.harnesses.filter((h) => supported.includes(h))
          : [...DEFAULT_GLOBAL_CONFIG.global.harnesses],
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(rawGlobal.budgets && typeof rawGlobal.budgets === 'object' ? rawGlobal.budgets : {}),
    },
    hubs: normalizeHubSubscriptions(rawGlobal.hubs),
  };
  const rawAuto = raw.autoInit && typeof raw.autoInit === 'object' ? raw.autoInit : {};
  const autoInit = {
    enabled: rawAuto.enabled !== false,
    global: rawAuto.global !== false,
    project: rawAuto.project !== false,
    autoAbsorb: rawAuto.autoAbsorb !== false,
    optimizeHints: rawAuto.optimizeHints !== false,
    excludePaths: Array.isArray(rawAuto.excludePaths) ? rawAuto.excludePaths.map(String) : [],
    allowedOrgs: Array.isArray(rawAuto.allowedOrgs) ? rawAuto.allowedOrgs.map(String) : [],
  };
  return {
    version: raw.version ?? CONFIG_VERSION,
    initialized: Boolean(raw.initialized),
    ...(raw.initializedAt ? { initializedAt: raw.initializedAt } : {}),
    ...(raw.pluginVersion ? { pluginVersion: raw.pluginVersion } : {}),
    defaultHarnesses: Array.isArray(raw.defaultHarnesses)
      ? raw.defaultHarnesses.filter((h) => VALID_HARNESSES.includes(h))
      : [...DEFAULT_GLOBAL_CONFIG.defaultHarnesses],
    autoInit,
    global: globalSection,
    hubs: raw.hubs && typeof raw.hubs === 'object' && !Array.isArray(raw.hubs) ? { ...raw.hubs } : {},
    defaultHub: raw.defaultHub ?? null,
  };
}

/** @param {GlobalConfig} cfg @param {GlobalSource|null} [raw] @returns {string[]} */
function validateGlobalConfig(cfg, raw = null) {
  const errors = [];
  /** @type {GlobalSource} */
  const source = raw && typeof raw === 'object' ? raw : cfg;
  if (source?.claudeShim !== undefined || source?.global?.claudeShim !== undefined) {
    errors.push('claudeShim is a project-only option');
  }
  if (cfg.version !== CONFIG_VERSION) {
    errors.push(
      `Unsupported global config version "${cfg.version}" (rulebook v3 requires version ${CONFIG_VERSION} with "global.hubs: [...]"). Run "rulebook config migrate --global --apply" (or MCP tool rules_migrate_config with scope="global").`,
    );
  }
  if (source?.global?.hub !== undefined) {
    errors.push(
      'Legacy singular "global.hub" field is not supported in config v3 (replaced by "global.hubs: [...]"). Run "rulebook config migrate --global --apply".',
    );
  }
  if (source?.global?.hubs !== undefined && !Array.isArray(source.global.hubs)) {
    errors.push('"global.hubs" must be an array of hub subscription objects');
  } else if (Array.isArray(cfg.global?.hubs)) {
    const seenNames = new Set();
    for (let i = 0; i < cfg.global.hubs.length; i += 1) {
      const sub = cfg.global.hubs[i];
      if (!sub || typeof sub !== 'object') {
        errors.push(`"global.hubs[${i}]" must be an object`);
        continue;
      }
      if (sub.enabled !== false && !sub.name && !sub.path && !sub.remote) {
        errors.push(`"global.hubs[${i}]" requires at least one of "name", "path", or "remote"`);
      }
      if (sub.name) {
        if (seenNames.has(sub.name)) {
          errors.push(`Duplicate hub subscription "${sub.name}" in "global.hubs[]"`);
        }
        seenNames.add(sub.name);
      }
    }
  }
  return errors;
}

/** @param {NodeJS.ProcessEnv} [env] @param {readonly string[]} [supported] @returns {LoadedGlobal} */
function loadGlobalConfig(env = process.env, supported = VALID_HARNESSES) {
  const file = globalConfigPath(env);
  if (!fs.existsSync(file)) {
    return { exists: false, path: file, config: normalizeGlobalConfig({}), raw: null, needsMigration: false, errors: [] };
  }
  try {
    const parsed = decodeConfig(fs.readFileSync(file, 'utf8'), globalSource);
    const config = normalizeGlobalConfig(parsed, supported);
    const errors = validateGlobalConfig(config, parsed);
    const needsMigration = parsed.version !== CONFIG_VERSION || parsed.global?.hub !== undefined;
    return { exists: true, path: file, config, raw: parsed, needsMigration, errors };
  } catch (err) {
    return {
      exists: true,
      path: file,
      config: normalizeGlobalConfig({}),
      raw: null,
      needsMigration: false,
      errors: [`Failed to parse ${file}: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

/** @param {GlobalSource} cfg @param {NodeJS.ProcessEnv} [env] @returns {string} */
function saveGlobalConfig(cfg, env = process.env) {
  const file = globalConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeGlobalConfig({ ...cfg, version: CONFIG_VERSION });
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return file;
}

// Convert a canonical relative path (e.g. "frontend/react.md") to a flat, collision-free slug
// ("frontend--react") safe for Antigravity flat `.agents/rules/<slug>.md` and Claude skills.
/** @param {string} relPath @returns {string} */
function slugFromRelPath(relPath) {
  const posix = toPosix(relPath).replace(/\.md$/i, '');
  const parts = posix
    .split('/')
    .filter(Boolean)
    .map((seg) =>
      seg
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, ''),
    )
    .filter(Boolean);
  return parts.join('--');
}

// Normalize a user-provided rule name or relative path into a safe `.rules/`-relative `.md` path.
/** @param {string} nameOrPath @returns {string} */
function normalizeRuleRelPath(nameOrPath) {
  if (typeof nameOrPath !== 'string' || !nameOrPath.trim()) {
    throw new Error('Rule name must be a non-empty string');
  }
  let cleaned = toPosix(nameOrPath.trim()).replace(/^\/+/, '');
  if (cleaned.startsWith(`${RULES_DIR_NAME}/`)) {
    cleaned = cleaned.slice(RULES_DIR_NAME.length + 1);
  }
  if (!cleaned.endsWith('.md')) cleaned += '.md';

  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error(`Invalid rule path segment "${seg}" in "${nameOrPath}"`);
    }
  }
  if (cleaned.toLowerCase() === 'readme.md') {
    throw new Error('Rule path cannot be README.md');
  }
  return cleaned;
}

/** @param {string} baseDir @param {string} [currentDir] @param {string[]} [acc] @returns {string[]} */
function walkMarkdownFiles(baseDir, currentDir = baseDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (currentDir === baseDir && entry.name === POLICIES_SUBDIR_NAME) continue;
      walkMarkdownFiles(baseDir, full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      if (currentDir === baseDir && entry.name.toLowerCase() === 'readme.md') continue;
      acc.push(toPosix(path.relative(baseDir, full)));
    }
  }
  return acc;
}

// Discover and parse all canonical rule files under any base rules directory.
/** @param {string} baseDir @param {string} [sourcePrefix] @param {RuleChange|null} [change] @returns {CanonicalRule[]} */
function loadCanonicalRulesFromDir(baseDir, sourcePrefix = RULES_DIR_NAME, change = null) {
  const relPaths = walkMarkdownFiles(baseDir);
  if (change) {
    const index = relPaths.indexOf(change.relPath);
    if (change.content === null) {
      if (index !== -1) relPaths.splice(index, 1);
    } else if (index === -1) {
      relPaths.push(change.relPath);
      relPaths.sort((a, b) => a.localeCompare(b));
    }
  }
  return relPaths.map((relPath) => {
    const absPath = path.join(baseDir, relPath);
    const raw = change && change.relPath === relPath && change.content !== null ? change.content : fs.readFileSync(absPath, 'utf8');
    const parsed = parseFrontmatter(raw);
    const explicitId = typeof parsed.data.id === 'string' && parsed.data.id.trim() ? parsed.data.id : null;
    const hasExplicitId = explicitId !== null;
    const slug = explicitId ?? slugFromRelPath(relPath);
    const hubName = extractHubNameFromRelPath(relPath);
    return {
      relPath,
      sourcePath: `${sourcePrefix}/${relPath}`,
      absPath,
      slug,
      explicitId,
      hasExplicitId,
      hubName,
      fromHub: Boolean(hubName),
      locked: parsed.data.locked === true,
      raw,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: raw.split(/\r?\n/).length,
      hasFrontmatter: parsed.hasFrontmatter,
      hadBom: parsed.hadBom,
      parseErrors: parsed.errors,
      frontmatter: parsed.data,
      body: parsed.body.trim(),
    };
  });
}

// Discover and parse all canonical rule files under `<repoRoot>/.rules/` recursively.
/** @param {string} repoRoot @param {RuleChange|null} [change] @returns {CanonicalRule[]} */
function loadCanonicalRules(repoRoot, change = null) {
  return loadCanonicalRulesFromDir(rulesDir(repoRoot), RULES_DIR_NAME, change);
}

/** @param {string} file @returns {Manifest} */
function readManifestAt(file) {
  if (!fs.existsSync(file)) return { version: 1, files: [], managedSettingsEntries: {} };
  try {
    const parsed = decodeConfig(fs.readFileSync(file, 'utf8'), manifestSource);
    return {
      version: parsed.version ?? 1,
      files: Array.isArray(parsed.files) ? parsed.files.map(toPosix) : [],
      ...(parsed.claudeShim === 'rules' ? { claudeShim: 'rules' } : {}),
      managedSettingsEntries:
        parsed.managedSettingsEntries && typeof parsed.managedSettingsEntries === 'object'
          ? parsed.managedSettingsEntries
          : {},
    };
  } catch {
    return { version: 1, files: [], managedSettingsEntries: {} };
  }
}

/** @param {string} repoRoot @returns {Manifest} */
function readManifest(repoRoot) {
  return readManifestAt(manifestPath(repoRoot));
}

/** @param {string} file @returns {HubLock|null} */
function readHubLockAt(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return decodeConfig(fs.readFileSync(file, 'utf8'), lockSource);
  } catch {
    return null;
  }
}

/** @param {HubLock|null} lock @param {Subscription|null|undefined} legacy @param {Subscription[]} subscriptions @returns {HubLock|null} */
function upgradeHubLockV1ToV2(lock, legacy, subscriptions) {
  if (!lock || typeof lock !== 'object' || lock.version === HUB_LOCK_VERSION) return null;
  // A lock can outlive migration of the config from hub to hubs. Never guess
  // from array order when multiple subscriptions could own the old files.
  const fallbackSub = lock.hub
    ? subscriptions.find(sub => sub.name === lock.hub)
    : legacy ?? (subscriptions.length === 1 ? subscriptions[0] : null);
  const hubName = lock.hub || fallbackSub?.name || null;
  /** @type {Record<string,LockedFile>} */
  const nextFiles = {};
  const prevFiles = lock.files && typeof lock.files === 'object' ? lock.files : {};
  for (const [matRel, meta] of Object.entries(prevFiles)) {
    const fileHub = extractHubNameFromRelPath(matRel) || hubName;
    nextFiles[matRel] = {
      hub: fileHub,
      ...(meta.source !== undefined ? {source:meta.source} : {}),
      ...(meta.sha256 !== undefined ? {sha256:meta.sha256} : {}),
      locked: Boolean(meta.locked),
      viaHubs: [],
    };
  }
  /** @type {Record<string,LockedHub>} */
  const hubs = {};
  if (hubName) {
    hubs[hubName] = {
      direct: true,
      via: [],
      parents: [],
      ...(lock.remote ? { remote: lock.remote } : {}),
      ...(lock.ref ? { ref: lock.ref } : {}),
      commit: lock.commit ?? null,
      packs: Array.isArray(fallbackSub?.packs) ? [...fallbackSub.packs].sort() : [],
      requiredPacks: [],
      include: Array.isArray(fallbackSub?.include) ? [...fallbackSub.include].sort() : [],
      exclude: Array.isArray(fallbackSub?.exclude) ? [...fallbackSub.exclude].sort() : [],
    };
  }
  return {
    version: HUB_LOCK_VERSION,
    resolvedOrder: hubName ? [hubName] : [],
    pulledAt: lock.pulledAt || new Date().toISOString(),
    hubs,
    files: nextFiles,
  };
}

// Explicit v1/v2 -> v3 migration for project or global config, local.json, and hub-lock.json.
/** @param {MigrationOptions} [options] @returns {Migration} */
function migrateConfig({
  repoRoot = null,
  scope = 'project',
  dryRun = true,
  env = process.env,
} = {}) {
  const isGlobal = scope === 'global';
  /** @type {MigrationChange[]} */
  const changes = [];
  /** @type {string[]} */
  const warnings = [];

  if (!isGlobal && !repoRoot) {
    return { ok: false, scope: 'project', dryRun, error: 'repoRoot is required for project config migration' };
  }
  const root = path.resolve(repoRoot ?? '.');
  const location = isGlobal ? journalLocation(globalRulesDir(env), env) : journalLocation(rulesDir(root), env);
  recoverFiles(location, dryRun);
  /** @type {Map<string,string|null>} */
  const originals = new Map();
  /** @type {Map<string,string>} */
  const desired = new Map();
  /** @param {string} file @returns {string} */
  function readOriginal(file) {
    const text = fs.readFileSync(file, 'utf8');
    originals.set(file, text);
    return text;
  }
  /** @param {string} file @returns {HubLock|null} */
  function migrationLock(file) {
    if (!fs.existsSync(file)) return null;
    try {
      return decodeConfig(readOriginal(file), lockSource);
    } catch {
      warnings.push('Could not parse ' + file + ', left unchanged');
      return null;
    }
  }
  /** @param {string} file @param {ProjectConfig | GlobalConfig | HubLock | LocalSource} value */
  function stage(file, value) {
    desired.set(file, JSON.stringify(value, null, 2) + '\n');
  }

  if (isGlobal) {
    const cfgFile = globalConfigPath(env);
    const lockFile = globalHubLockPath(env);
    if (!fs.existsSync(cfgFile)) {
      return {
        ok: false,
        scope: 'global',
        dryRun,
        error: `Global config "${cfgFile}" does not exist. Run rulebook init --global first.`,
      };
    }

    const rawCfg = decodeConfig(readOriginal(cfgFile), globalSource);
    const legacyHub = rawCfg.global?.hub ? normalizeHubSubscription(rawCfg.global.hub) : null;
    const existingHubs = normalizeHubSubscriptions(rawCfg.global?.hubs);
    const mergedHubs = [...existingHubs];
    if (legacyHub && !mergedHubs.some((h) => h.name && h.name === legacyHub.name)) {
      mergedHubs.push(legacyHub);
    }

    const cfgNeedsUpdate = rawCfg.version !== CONFIG_VERSION || rawCfg.global?.hub !== undefined;
    const nextCfg = normalizeGlobalConfig({
      ...rawCfg,
      version: CONFIG_VERSION,
      pluginVersion: PLUGIN_VERSION,
      global: {
        ...(rawCfg.global || {}),
        hubs: mergedHubs,
      },
    });

    if (cfgNeedsUpdate) {
      changes.push({
        file: cfgFile,
        action: 'migrate_config_v3',
        fromVersion: rawCfg.version ?? 1,
        toVersion: CONFIG_VERSION,
        migratedHubCount: mergedHubs.length,
      });
    }

    const rawLock = migrationLock(lockFile);
    const nextLock = upgradeHubLockV1ToV2(rawLock, legacyHub, mergedHubs);
    if (nextLock) {
      changes.push({
        file: lockFile,
        action: 'migrate_hub_lock_v2',
        fromVersion: rawLock?.version ?? 1,
        toVersion: HUB_LOCK_VERSION,
      });
    }

    if (!dryRun) {
      if (cfgNeedsUpdate) stage(cfgFile, nextCfg);
      if (nextLock) stage(lockFile, nextLock);
      commitDurably(location, desired, originals);
    }

    return {
      ok: true,
      scope: 'global',
      dryRun,
      alreadyCurrent: changes.length === 0,
      changes,
      warnings,
      config: nextCfg,
    };
  }

  const cfgFile = configPath(root);
  const locFile = localConfigPath(root);
  const lockFile = hubLockPath(root);

  if (!fs.existsSync(cfgFile)) {
    return {
      ok: false,
      scope: 'project',
      repoRoot: root,
      dryRun,
      error: `Project config "${cfgFile}" does not exist. Run rulebook init first.`,
    };
  }

  const rawCfg = decodeConfig(readOriginal(cfgFile), projectSource);
  const legacyHub = rawCfg.hub ? normalizeHubSubscription(rawCfg.hub) : null;
  const existingHubs = normalizeHubSubscriptions(rawCfg.hubs);
  const mergedHubs = [...existingHubs];
  if (legacyHub && !mergedHubs.some((h) => h.name && h.name === legacyHub.name)) {
    mergedHubs.push(legacyHub);
  }

  const cfgNeedsUpdate = rawCfg.version !== CONFIG_VERSION || rawCfg.hub !== undefined;
  const nextCfg = normalizeConfig({
    ...rawCfg,
    version: CONFIG_VERSION,
    pluginVersion: PLUGIN_VERSION,
    hubs: mergedHubs,
  });

  if (cfgNeedsUpdate) {
    changes.push({
      file: `${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`,
      action: 'migrate_config_v3',
      fromVersion: rawCfg.version ?? 1,
      toVersion: CONFIG_VERSION,
      migratedHubCount: mergedHubs.length,
    });
  }

  // Migrate .rules/local.json hubLocalPath -> hubLocalPaths
  let nextLocal = null;
  if (fs.existsSync(locFile)) {
    try {
      const rawLocal = decodeConfig(readOriginal(locFile), localSource);
      if (rawLocal && typeof rawLocal === 'object' && typeof rawLocal.hubLocalPath === 'string') {
        const hubName = legacyHub?.name || mergedHubs[0]?.name || path.basename(rawLocal.hubLocalPath);
        const hubLocalPaths = {
          ...(rawLocal.hubLocalPaths && typeof rawLocal.hubLocalPaths === 'object' ? rawLocal.hubLocalPaths : {}),
          [hubName]: rawLocal.hubLocalPath,
        };
        const rest = { ...rawLocal };
        delete rest.hubLocalPath;
        nextLocal = { ...rest, hubLocalPaths };
        changes.push({
          file: `${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}`,
          action: 'migrate_local_paths',
          hubName,
        });
      }
    } catch {
      warnings.push(`Could not parse ${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}; left unchanged`);
    }
  }

  const rawLock = migrationLock(lockFile);
  const nextLock = upgradeHubLockV1ToV2(rawLock, legacyHub, mergedHubs);
  if (nextLock) {
    changes.push({
      file: `${RULES_DIR_NAME}/${HUB_LOCK_FILE_NAME}`,
      action: 'migrate_hub_lock_v2',
      fromVersion: rawLock?.version ?? 1,
      toVersion: HUB_LOCK_VERSION,
    });
  }

  if (!dryRun) {
    if (cfgNeedsUpdate) stage(cfgFile, nextCfg);
    if (nextLocal) {
      const ignoreFile = path.join(rulesDir(root), '.gitignore');
      const ignore = fs.existsSync(ignoreFile) ? readOriginal(ignoreFile) : null;
      originals.set(ignoreFile, ignore);
      desired.set(ignoreFile, rulesIgnoreContent(ignore));
      stage(locFile, nextLocal);
    }
    if (nextLock) stage(lockFile, nextLock);
    commitDurably(location, desired, originals);
  }

  return {
    ok: true,
    scope: 'project',
    repoRoot: root,
    dryRun,
    alreadyCurrent: changes.length === 0,
    changes,
    warnings,
    config: nextCfg,
  };
}


// @ts-check
/** @import {HarnessAdapter, HarnessRegistry} from './adapter-contracts.mjs' */

/**
 * Snapshot trusted strategies once. A request's configuration only selects identifiers.
 * @param {readonly HarnessAdapter[]} bindings
 * @returns {HarnessRegistry}
 */
function createHarnessRegistry(bindings) {
  /** @type {Set<string>} */
  const names = new Set();
  const adapters = bindings.map(binding => {
    if (!binding.id.trim() || names.has(binding.id)) throw new Error('Invalid or duplicate adapter: ' + binding.id);
    names.add(binding.id);
    return Object.freeze({ ...binding });
  });
  /** @type {HarnessRegistry} */
  const registry = {
    ids: Object.freeze([...names]),
    project(context) {
      const selected = adapters.filter(adapter => context.enabled.includes(adapter.id));
      for (const adapter of selected) adapter.begin?.(context);
      const modular = [...selected]
        .sort((a, b) => (a.projectOrder ?? 0) - (b.projectOrder ?? 0));
      for (const rule of context.validRules) {
        if (rule.frontmatter.mode === 'always') continue;
        const targets = rule.frontmatter.harnesses;
        for (const adapter of modular) {
          if (targets?.length && !targets.includes(adapter.id)) continue;
          adapter.project?.(context, rule);
        }
      }
      for (const adapter of selected) adapter.finish?.(context);
    },
    global(context) {
      for (const adapter of adapters) {
        if (context.enabled.includes(adapter.id)) adapter.global(context);
      }
    },
  };
  return Object.freeze(registry);
}


// @ts-check
/** @import {HarnessAdapter, ProjectContext, GlobalContext, ProjectPlanContext, GlobalPlanContext, Banner, ManagedBlock, ClassificationOptions, Classification} from './adapter-contracts.mjs' */
/** @import {Rule} from './simulation.mts' */






/** @param {string} p @returns {string} */
function toPosixPath(p) {
  return String(p).split(path.sep).join('/');
}

/** @param {Rule} rule @param {string} harness @param {readonly string[]} enabledHarnesses @returns {boolean} */
function adapterTargetsHarness(rule, harness, enabledHarnesses) {
  const list = rule.frontmatter.harnesses ?? enabledHarnesses;
  return enabledHarnesses.includes(harness) && list.includes(harness);
}

/** @param {string | null} existingContent @param {string} inner @param {string} mode @param {string} sourceLabel @param {Banner} generatedBanner @param {ManagedBlock} renderManagedBlock @returns {string} */
function renderManagedOrGeneratedRoot(existingContent, inner, mode, sourceLabel, generatedBanner, renderManagedBlock) {
  if (mode === 'managed-section') {
    return renderManagedBlock(existingContent, inner, sourceLabel);
  }
  const lines = [generatedBanner(sourceLabel)];
  if (inner) lines.push('', inner);
  return `${lines.join('\n')}\n`;
}

const EXTRA_ADAPTER_IDS = ['cursor', 'copilot', 'windsurf'];

/** @param {Map<string, string[]>} index @param {string} source @param {string} destination @returns {void} */
function recordDestination(index, source, destination) {
  const targets = index.get(source);
  if (!targets) throw new Error('Missing rule projection index: ' + source);
  targets.push(destination);
}

/** @param {ProjectPlanContext} context @returns {void} */
function beginClaude({ enabled, config, projections, ruleProjections, sharedRules, shimPath, shimImport }) {
  const asRule = config.claudeShim === 'rules';
  const shim = asRule ? shimPath : 'CLAUDE.md';
  projections.set(shim, {
    content: asRule ? shimImport : '@AGENTS.md\n',
    sourcePath: '.rules/',
    harness: 'claude',
    mode: 'always',
  });
  for (const r of sharedRules) {
    if (adapterTargetsHarness(r, 'claude', enabled)) {
      recordDestination(ruleProjections, r.relPath, shim);
    }
  }
}

/**
 * Global and project scopes share native rule formats. Only destinations and ownership differ.
 * @param {ProjectPlanContext | GlobalPlanContext} context
 * @param {Rule} rule
 * @param {'claude' | 'antigravity'} harness
 * @param {string} dest
 * @param {string} header
 * @returns {void}
 */
function emitModular(context, rule, harness, dest, header) {
  context.projections.set(dest, {
    content: `${header}${context.generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
    sourcePath: rule.sourcePath,
    harness,
    mode: rule.frontmatter.mode,
    ...('globalCfg' in context ? { isRootManaged: false } : {}),
  });
  recordDestination(context.ruleProjections, rule.relPath, dest);
}

/** @param {ProjectPlanContext | GlobalPlanContext} context @param {Rule} rule @returns {void} */
function projectClaude(context, rule) {
  const { mode, paths, description } = rule.frontmatter;
  const global = 'globalCfg' in context;
  const config = global ? context.globalCfg : context.config;
  if (mode === 'glob') {
    const dest = global
      ? path.join(context.harnessHomes.claude, 'rules', 'rulebook', rule.relPath)
      : `.claude/rules/${rule.relPath}`;
    if (!global && context.config.claudeShim === 'rules' && dest.toLowerCase() === context.shimPath) {
      context.errors.push(`${rule.sourcePath}: Claude rule collides with ${context.shimPath}`);
      return;
    }
    const header = serializeFrontmatter({ paths }, { keyOrder: ['paths'], alwaysQuoteKeys: new Set(['paths']) });
    emitModular(context, rule, 'claude', dest, header);
  } else if ((mode === 'on-demand' && config.claudeOnDemand === 'skill') ||
             (mode === 'manual' && config.claudeManual === 'skill')) {
    const name = `rule-${rule.slug}`;
    const dest = global
      ? path.join(context.harnessHomes.claude, 'skills', name, 'SKILL.md')
      : `.claude/skills/${name}/SKILL.md`;
    const flag = mode === 'manual' ? 'disable-model-invocation' : 'user-invocable';
    const header = serializeFrontmatter({ name, description, [flag]: mode === 'manual' },
      { keyOrder: ['name', 'description', flag], alwaysQuoteKeys: new Set(['description']) });
    emitModular(context, rule, 'claude', dest, header);
  }
}

/** @param {ProjectPlanContext | GlobalPlanContext} context @param {Rule} rule @returns {void} */
function projectAntigravity(context, rule) {
  const { mode, paths = [], description } = rule.frontmatter;
  const dest = 'globalCfg' in context
    ? path.join(context.harnessHomes.antigravity, 'rules', `rulebook--${rule.slug}.md`)
    : `.agents/rules/${rule.slug}.md`;
  if (mode === 'glob') {
    const converted = toAntigravityGlobs(paths);
    for (const e of converted.errors) context.errors.push(`${rule.sourcePath}: ${e}`);
    for (const w of converted.warnings) context.warnings.push(`${rule.sourcePath}: ${w}`);
    const desc = description?.trim() || `Apply rules for ${paths.join(', ')}`;
    const header = serializeFrontmatter(
      { trigger: 'glob', description: desc, globs: converted.globsString },
      { keyOrder: ['trigger', 'description', 'globs'], alwaysQuoteKeys: new Set(['description', 'globs']) },
    );
    emitModular(context, rule, 'antigravity', dest, header);
  } else {
    const trigger = mode === 'on-demand' ? 'model_decision' : 'manual';
    const header = serializeFrontmatter({ trigger, description },
      { keyOrder: ['trigger', 'description'], alwaysQuoteKeys: new Set(['description']) });
    emitModular(context, rule, 'antigravity', dest, header);
  }
}

/** @param {ProjectPlanContext} context @param {Rule} rule @returns {void} */
function projectCodex({ config, ruleProjections }, rule) {
  if (config.codexIndex) {
    recordDestination(ruleProjections, rule.relPath, 'AGENTS.md#modular-rules-index');
  }
}

/** @param {GlobalPlanContext} context @returns {void} */
function globalClaude(context) {
  const { enabled, validRules, alwaysRules, projections, ruleProjections, harnessHomes, rulesRoot, globalCfg, renderGlobalRootFile } = context;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const claudeAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'claude', enabled));
  const claudeAlwaysInner = claudeAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
  const claudeRootFile = path.join(harnessHomes.claude, 'CLAUDE.md');
  projections.set(claudeRootFile, {
    content: renderGlobalRootFile(claudeRootFile, claudeAlwaysInner, rootMode, rulesRoot),
    sourcePath: rulesRoot,
    harness: 'claude',
    mode: 'always',
    isRootManaged: rootMode === 'managed-section',
  });
  for (const r of claudeAlways) recordDestination(ruleProjections, r.relPath, claudeRootFile);

  for (const rule of validRules) {
    const mode = rule.frontmatter.mode;
    if (mode === 'always' || !adapterTargetsHarness(rule, 'claude', enabled)) continue;
    projectClaude(context, rule);
  }
}

/** @param {GlobalPlanContext} context @returns {void} */
function globalCodex({ enabled, validRules, alwaysRules, projections, ruleProjections, harnessHomes, rulesRoot, globalCfg, renderGlobalRootFile, buildCodexIndex }) {
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const codexAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'codex', enabled));
  const codexModular = validRules
    .filter((r) => r.frontmatter.mode !== 'always' && adapterTargetsHarness(r, 'codex', enabled))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
  const codexInner = buildCodexIndex(codexAlways, codexModular);
  const codexRootFile = path.join(harnessHomes.codex, 'AGENTS.md');
  projections.set(codexRootFile, {
    content: renderGlobalRootFile(codexRootFile, codexInner, rootMode, rulesRoot),
    sourcePath: rulesRoot,
    harness: 'codex',
    mode: 'always',
    isRootManaged: rootMode === 'managed-section',
  });
  for (const r of codexAlways) recordDestination(ruleProjections, r.relPath, codexRootFile);
  for (const r of codexModular) recordDestination(ruleProjections, r.relPath, `${codexRootFile}#modular-rules-index`);
}

/** @param {GlobalPlanContext} context @returns {void} */
function globalAntigravity(context) {
  const { enabled, validRules, alwaysRules, projections, ruleProjections, harnessHomes, rulesRoot, globalCfg, renderGlobalRootFile } = context;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const agAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'antigravity', enabled));
  const agAlwaysInner = agAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
  const agRootFile = path.join(harnessHomes.antigravity, 'AGENTS.md');
  projections.set(agRootFile, {
    content: renderGlobalRootFile(agRootFile, agAlwaysInner, rootMode, rulesRoot),
    sourcePath: rulesRoot,
    harness: 'antigravity',
    mode: 'always',
    isRootManaged: rootMode === 'managed-section',
  });
  for (const r of agAlways) recordDestination(ruleProjections, r.relPath, agRootFile);

  for (const rule of validRules) {
    const mode = rule.frontmatter.mode;
    if (mode === 'always' || !adapterTargetsHarness(rule, 'antigravity', enabled)) continue;
    projectAntigravity(context, rule);
  }
}

/** @param {ProjectContext} context @returns {void} */
function projectCursor({ enabled, validRules, projections, ruleProjections, generatedBanner }) {
  for (const rule of validRules) {
    if (!adapterTargetsHarness(rule, 'cursor', enabled)) continue;
    const mode = rule.frontmatter.mode;
    const dest = `.cursor/rules/rulebook-${rule.slug}.mdc`;
    const fmData = {
      description: rule.frontmatter.description || `Canonical rule: ${rule.slug}`,
      ...(mode === 'glob' ? { globs: (rule.frontmatter.paths || []).join(', ') } : {}),
      alwaysApply: mode === 'always',
    };
    const fm = serializeFrontmatter(fmData, {
      keyOrder: ['description', 'globs', 'alwaysApply'],
      alwaysQuoteKeys: new Set(['description', 'globs']),
    });
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'cursor',
      mode,
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {GlobalContext} context @returns {void} */
function globalCursor({ enabled, validRules, projections, ruleProjections, generatedBanner, harnessHomes }) {
  if (!harnessHomes.cursor) return;
  for (const rule of validRules) {
    if (!adapterTargetsHarness(rule, 'cursor', enabled)) continue;
    const mode = rule.frontmatter.mode;
    const dest = path.join(harnessHomes.cursor, 'rules', `rulebook-${rule.slug}.mdc`);
    const fmData = {
      description: rule.frontmatter.description || `Global rule: ${rule.slug}`,
      ...(mode === 'glob' ? { globs: (rule.frontmatter.paths || []).join(', ') } : {}),
      alwaysApply: mode === 'always',
    };
    const fm = serializeFrontmatter(fmData, {
      keyOrder: ['description', 'globs', 'alwaysApply'],
      alwaysQuoteKeys: new Set(['description', 'globs']),
    });
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'cursor',
      mode,
      isRootManaged: false,
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {ProjectContext} context @returns {void} */
function projectCopilot({ enabled, root, config, validRules, alwaysRules, projections, ruleProjections, generatedBanner, renderManagedBlock }) {
  const copilotAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'copilot', enabled));
  if (copilotAlways.length > 0) {
    const inner = copilotAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const dest = '.github/copilot-instructions.md';
    const abs = path.join(root, dest);
    const existing = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    projections.set(dest, {
      content: renderManagedOrGeneratedRoot(
        existing,
        inner,
        config.agentsMdMode,
        '.rules/',
        generatedBanner,
        renderManagedBlock,
      ),
      sourcePath: '.rules/',
      harness: 'copilot',
      mode: 'always',
    });
    for (const r of copilotAlways) recordDestination(ruleProjections, r.relPath, dest);
  }

  for (const rule of validRules) {
    if (rule.frontmatter.mode !== 'glob' || !adapterTargetsHarness(rule, 'copilot', enabled)) continue;
    const dest = `.github/instructions/rulebook-${rule.slug}.instructions.md`;
    const fm = serializeFrontmatter(
      {
        applyTo: (rule.frontmatter.paths || []).join(','),
        description: rule.frontmatter.description || `Apply to ${(rule.frontmatter.paths || []).join(', ')}`,
      },
      {
        keyOrder: ['applyTo', 'description'],
        alwaysQuoteKeys: new Set(['applyTo', 'description']),
      },
    );
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'copilot',
      mode: 'glob',
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {GlobalContext} context @returns {void} */
function globalCopilot({ enabled, alwaysRules, projections, ruleProjections, generatedBanner, renderManagedBlock, harnessHomes, rulesRoot, globalCfg }) {
  if (!harnessHomes.copilot) return;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const copilotAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'copilot', enabled));
  if (copilotAlways.length > 0) {
    const inner = copilotAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const dest = path.join(harnessHomes.copilot, 'copilot-instructions.md');
    const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    projections.set(dest, {
      content: renderManagedOrGeneratedRoot(existing, inner, rootMode, rulesRoot, generatedBanner, renderManagedBlock),
      sourcePath: rulesRoot,
      harness: 'copilot',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of copilotAlways) recordDestination(ruleProjections, r.relPath, dest);
  }
}

/** @param {ProjectContext} context @returns {void} */
function projectWindsurf({ enabled, validRules, projections, ruleProjections, generatedBanner }) {
  for (const rule of validRules) {
    if (!adapterTargetsHarness(rule, 'windsurf', enabled)) continue;
    const mode = rule.frontmatter.mode;
    const dest = `.windsurf/rules/rulebook-${rule.slug}.md`;
    const triggers = { always: 'always_on', glob: 'glob', 'on-demand': 'model_decision', manual: 'manual' };
    const fmData = {
      trigger: triggers[mode],
      ...(mode === 'glob' ? { globs: toAntigravityGlobs(rule.frontmatter.paths || []).globsString } : {}),
      ...(rule.frontmatter.description ? { description: rule.frontmatter.description } : {}),
    };
    const fm = serializeFrontmatter(fmData, {
      keyOrder: ['trigger', 'description', 'globs'],
      alwaysQuoteKeys: new Set(['description', 'globs']),
    });
    projections.set(dest, {
      content: `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`,
      sourcePath: rule.sourcePath,
      harness: 'windsurf',
      mode,
    });
    recordDestination(ruleProjections, rule.relPath, dest);
  }
}

/** @param {GlobalContext} context @returns {void} */
function globalWindsurf({ enabled, alwaysRules, projections, ruleProjections, generatedBanner, renderManagedBlock, harnessHomes, rulesRoot, globalCfg }) {
  if (!harnessHomes.windsurf) return;
  const rootMode = globalCfg.rootFileMode || 'managed-section';
  const wsAlways = alwaysRules.filter((r) => adapterTargetsHarness(r, 'windsurf', enabled));
  if (wsAlways.length > 0) {
    const inner = wsAlways.map((r) => r.body).filter(Boolean).join('\n\n').trim();
    const dest = path.join(harnessHomes.windsurf, 'memories', 'global_rules.md');
    const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    projections.set(dest, {
      content: renderManagedOrGeneratedRoot(existing, inner, rootMode, rulesRoot, generatedBanner, renderManagedBlock),
      sourcePath: rulesRoot,
      harness: 'windsurf',
      mode: 'always',
      isRootManaged: rootMode === 'managed-section',
    });
    for (const r of wsAlways) recordDestination(ruleProjections, r.relPath, dest);
  }
}


/** @type {readonly HarnessAdapter[]} */
const builtInAdapters = Object.freeze([
  { id: 'claude', begin: beginClaude, project: projectClaude, global: globalClaude },
  { id: 'codex', project: projectCodex, global: globalCodex, projectOrder: 1 },
  { id: 'antigravity', project: projectAntigravity, global: globalAntigravity },
  { id: 'cursor', finish: projectCursor, global: globalCursor },
  { id: 'copilot', finish: projectCopilot, global: globalCopilot },
  { id: 'windsurf', finish: projectWindsurf, global: globalWindsurf },
].map(binding => Object.freeze(binding)));

const defaultHarnessRegistry = createHarnessRegistry(builtInAdapters);

/** @param {ProjectContext} context @returns {void} */
function compileExtraProjectAdapters(context) {
  if (context.enabled.includes('cursor')) projectCursor(context);
  if (context.enabled.includes('copilot')) projectCopilot(context);
  if (context.enabled.includes('windsurf')) projectWindsurf(context);
}

/** @param {GlobalContext} context @returns {void} */
function compileExtraGlobalAdapters(context) {
  if (context.enabled.includes('cursor')) globalCursor(context);
  if (context.enabled.includes('copilot')) globalCopilot(context);
  if (context.enabled.includes('windsurf')) globalWindsurf(context);
}

// Identify whether an absolute or relative path belongs to a native harness rule/instruction/policy surface.
/** @param {string} filePath @param {ClassificationOptions} [options] @returns {Classification | null} */
function classifyHarnessFile(filePath, { repoRoot = null, harnessHomes = null, env = process.env } = {}) {
  const abs = path.resolve(filePath);
  const posixAbs = toPosixPath(abs);

  // Project-scope check
  if (repoRoot) {
    const absRepo = path.resolve(repoRoot);
    if (abs.startsWith(absRepo + path.sep)) {
      const rel = toPosixPath(path.relative(absRepo, abs));
      if (rel === 'CLAUDE.md' || rel === '.claude/CLAUDE.md') return { scope: 'project', harness: 'claude', kind: 'instruction', rel };
      if (rel.startsWith('.claude/rules/') && rel.endsWith('.md')) return { scope: 'project', harness: 'claude', kind: 'rule', rel };
      if (rel === 'AGENTS.md' || rel === 'AGENTS.override.md') return { scope: 'project', harness: 'shared', kind: 'instruction', rel };
      if (rel.startsWith('.codex/rules/') && rel.endsWith('.rules')) return { scope: 'project', harness: 'codex', kind: 'policy', rel };
      if (rel === 'GEMINI.md' || rel === '.agents/AGENTS.md' || rel === '.agents/GEMINI.md') return { scope: 'project', harness: 'antigravity', kind: 'instruction', rel };
      if (rel.startsWith('.agents/rules/') && rel.endsWith('.md')) return { scope: 'project', harness: 'antigravity', kind: 'rule', rel };
      if (rel === '.cursorrules' || (rel.startsWith('.cursor/rules/') && rel.endsWith('.mdc'))) return { scope: 'project', harness: 'cursor', kind: rel === '.cursorrules' ? 'instruction' : 'rule', rel };
      if (rel === '.github/copilot-instructions.md') return { scope: 'project', harness: 'copilot', kind: 'instruction', rel };
      if (rel.startsWith('.github/instructions/') && rel.endsWith('.instructions.md')) return { scope: 'project', harness: 'copilot', kind: 'rule', rel };
      if (rel === '.windsurfrules' || (rel.startsWith('.windsurf/rules/') && rel.endsWith('.md'))) return { scope: 'project', harness: 'windsurf', kind: rel === '.windsurfrules' ? 'instruction' : 'rule', rel };
    }
  }

  // Global-scope check
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  const homes = harnessHomes || {
    claude: path.resolve(env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude')),
    codex: path.resolve(env['CODEX_HOME'] || path.join(home, '.codex')),
    antigravity: path.resolve(env['GEMINI_CONFIG_DIR'] || path.join(home, '.gemini', 'config')),
    cursor: path.resolve(env['CURSOR_CONFIG_DIR'] || path.join(home, '.cursor')),
    copilot: path.resolve(env['COPILOT_CONFIG_DIR'] || path.join(home, '.copilot')),
    windsurf: path.resolve(env['WINDSURF_CONFIG_DIR'] || path.join(home, '.codeium', 'windsurf')),
  };

  /** @param {string} base @param {(relative: string) => boolean} relCheck @returns {string | null} */
  const under = (base, relCheck) => {
    const absBase = path.resolve(base);
    if (!abs.startsWith(absBase + path.sep)) return null;
    const rel = toPosixPath(path.relative(absBase, abs));
    return relCheck(rel) ? rel : null;
  };

  let r;
  if ((r = under(homes.claude, (rel) => rel === 'CLAUDE.md'))) return { scope: 'global', harness: 'claude', kind: 'instruction', rel: r };
  if ((r = under(homes.claude, (rel) => rel.startsWith('rules/') && rel.endsWith('.md')))) return { scope: 'global', harness: 'claude', kind: 'rule', rel: r };
  if ((r = under(homes.codex, (rel) => rel === 'AGENTS.md' || rel === 'AGENTS.override.md'))) return { scope: 'global', harness: 'codex', kind: 'instruction', rel: r };
  if ((r = under(homes.codex, (rel) => rel.startsWith('rules/') && rel.endsWith('.rules')))) return { scope: 'global', harness: 'codex', kind: 'policy', rel: r };
  if ((r = under(homes.antigravity, (rel) => rel === 'AGENTS.md' || rel === 'GEMINI.md'))) return { scope: 'global', harness: 'antigravity', kind: 'instruction', rel: r };
  if ((r = under(homes.antigravity, (rel) => rel.startsWith('rules/') && rel.endsWith('.md')))) return { scope: 'global', harness: 'antigravity', kind: 'rule', rel: r };
  if (posixAbs === toPosixPath(path.join(home, '.gemini', 'AGENTS.md')) || posixAbs === toPosixPath(path.join(home, '.gemini', 'GEMINI.md'))) {
    return { scope: 'global', harness: 'antigravity', kind: 'instruction', rel: path.basename(abs) };
  }
  if ((r = under(homes.cursor, (rel) => rel.startsWith('rules/') && rel.endsWith('.mdc')))) return { scope: 'global', harness: 'cursor', kind: 'rule', rel: r };
  if ((r = under(homes.copilot, (rel) => rel === 'copilot-instructions.md'))) return { scope: 'global', harness: 'copilot', kind: 'instruction', rel: r };
  if ((r = under(homes.windsurf, (rel) => rel === 'memories/global_rules.md'))) return { scope: 'global', harness: 'windsurf', kind: 'instruction', rel: r };

  return null;
}





/** @import {GitTarget} from './policy-contracts.mjs' */

const WORKTREE_TEMPLATE = '~/.worktrees/{repo}/{task}-{desc}';

/** @param {string} raw @param {string} base @param {string} home @returns {string} */
function shellPath(raw,base,home) {
  return path.resolve(base, raw.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/,()=>home));
}

/** The destination follows Git options and is independent of branch and start point.
 * @param {string[]} argv @param {string} cwd @param {string} home @returns {GitTarget|null}
 */
function gitTarget(argv,cwd,home) {
  let i = 0;
  while (argv[i] === 'env' || /^[A-Za-z_]\w*=/.test(argv[i] ?? '')) i++;
  if (path.basename(argv[i++] ?? '') !== 'git') return null;
  let base = cwd;
  let ambiguous = false;
  while (argv[i]?.startsWith('-')) {
    const flag = argv[i++];
    if (flag === '-C') base = shellPath(argv[i++] ?? '',base,home);
    else if (flag === '-c') i++;
    else if (flag === '--git-dir' || flag === '--work-tree') { ambiguous = true; i++; }
    else if (flag?.startsWith('--git-dir=') || flag?.startsWith('--work-tree=')) ambiguous = true;
  }
  if (argv[i++] !== 'worktree' || argv[i++] !== 'add') return null;
  while (argv[i]?.startsWith('-')) {
    const flag = argv[i++];
    if (flag === '--') break;
    if (flag === '-b' || flag === '-B' || flag === '--reason') i++;
  }
  const raw = argv[i];
  return {base,target:!raw || ambiguous ? '' : shellPath(raw,base,home)};
}

/** @param {string} root @returns {string} */
function repositoryName(root) {
  const dot = path.join(root,'.git');
  if (fs.lstatSync(dot,{throwIfNoEntry:false})?.isFile()) {
    const ref = fs.readFileSync(dot,'utf8').trim().replace(/^gitdir:\s*/,'');
    const common = path.resolve(root,ref,'../..');
    if (path.basename(common)==='.git') return path.basename(path.dirname(common));
  }
  return path.basename(root);
}

/** @param {string} dir @param {string} candidate @returns {boolean} */
function withinDirectory(dir,candidate) {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  const rel = path.relative(dir,candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let cursor = candidate;
  for (;;) {
    if (fs.lstatSync(cursor,{throwIfNoEntry:false})?.isSymbolicLink()) return false;
    if (cursor === dir) return true;
    if (cursor === path.dirname(cursor)) return false;
    cursor = path.dirname(cursor);
  }
}

/** @param {GitTarget} git @param {string} home @param {string} template @returns {boolean} */
function canonicalTarget(git,home,template) {
  const root = path.resolve(home,'.worktrees');
  if (template !== WORKTREE_TEMPLATE || !withinDirectory(root,git.target)) return false;
  const repo = repositoryName(resolveRepoRoot(git.base));
  return path.dirname(git.target) === path.join(root,repo) &&
    /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(path.basename(git.target));
}




// Canonical executable security Policies engine (.rules/policies/*.json & ~/.config/rulebook/policies/*.json).
// Pure { fs, os, path } so standalone embedded `.rules/sync.mjs` can bundle it cleanly.
// Compiles to Codex Starlark (.codex/rules/rulebook-*.rules), non-destructive Claude settings.json
// permissions, and deterministic PreToolUse hook evaluation (Claude & Antigravity) with full parity.



/** @import * as P from './policy-contracts.mjs' */



const POLICY_SCHEMA_VERSION = 1;
const POLICY_GENERATED_PREFIX = '# Generated by rulebook from ';
const DECISION_RANK = Object.freeze({ allow: 1, prompt: 2, deny: 3, forbidden: 3 });

/** @param {unknown} raw @returns {P.Decision|null} */
function normalizeDecision(raw) {
  const s = String(raw || 'allow').trim().toLowerCase();
  if (s === 'forbidden' || s === 'deny' || s === 'block') return 'deny';
  if (s === 'prompt' || s === 'ask') return 'prompt';
  if (s === 'allow') return 'allow';
  return null;
}

/** @param {string|undefined} decision @returns {'forbidden'|'allow'|'prompt'} */
function toCodexDecision(decision) {
  if (decision === 'deny') return 'forbidden';
  if (decision === 'prompt') return 'prompt';
  return 'allow';
}

// --- Shell tokenization & compound command splitting (matches Codex execpolicy semantics) ---

/** @param {P.Command} cmd @param {boolean} [preserveLiteralHome] @returns {string[]} */
function tokenizeCommand(cmd, preserveLiteralHome = false) {
  if (Array.isArray(cmd)) return cmd.map(String).filter((t) => t.length > 0);
  const str = String(cmd || '').trim();
  if (!str) return [];
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charAt(i);
    // Keep a quoted tilde or literal dollar relative when resolving shell paths.
    if (preserveLiteralHome && !cur && ((ch==='~' && (escaped || quote)) ||
        (ch==='$' && (escaped || quote==="'")))) cur='./';
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < str.length && ['"', '\\', '$', '`'].includes(str.charAt(i + 1))) {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/** @param {string} rawCmd @returns {string[]} */
function splitLinearShellString(rawCmd) {
  const str = String(rawCmd || '').trim();
  if (!str) return [];
  const parts = [];
  let cur = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charAt(i);
    const next = str.charAt(i + 1);
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      cur += ch;
      quote = ch;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// Split shell wrapper commands (`bash -lc "..."`, `zsh -c "..."`, `sh -c "..."`) and linear chains (`&&`, `||`, `;`, `|`).
/** @param {P.Command} cmdOrArgv @param {number} [depth] @returns {string[][]} */
function splitCompoundShellCommands(cmdOrArgv, depth = 0) {
  if (depth > 4) return [tokenizeCommand(cmdOrArgv)].filter((a) => a.length > 0);
  if (Array.isArray(cmdOrArgv)) {
    const argv = cmdOrArgv.map(String);
    if (argv.length >= 3) {
      const bin = path.basename(argv[0] ?? '');
      if (['bash', 'sh', 'zsh', 'dash'].includes(bin) && /^-[a-z]*c[a-z]*$/.test(argv[1] ?? '')) {
        return splitCompoundShellCommands(argv[2] ?? '', depth + 1);
      }
    }
    return argv.length > 0 ? [argv] : [];
  }
  const chunks = splitLinearShellString(cmdOrArgv);
  const out = [];
  for (const chunk of chunks) {
    const argv = tokenizeCommand(chunk,true);
    if (argv.length === 0) continue;
    const bin = path.basename(argv[0] ?? '');
    if (argv.length >= 3 && ['bash', 'sh', 'zsh', 'dash'].includes(bin) && /^-[a-z]*c[a-z]*$/.test(argv[1] ?? '')) {
      out.push(...splitCompoundShellCommands(argv[2] ?? '', depth + 1));
    } else {
      out.push(argv);
    }
  }
  return out;
}

/** @param {P.Pattern} pattern @param {string[]} argv @returns {boolean} */
function matchPatternTokens(pattern, argv) {
  if (!Array.isArray(pattern) || pattern.length === 0) return false;
  if (!Array.isArray(argv) || argv.length < pattern.length) return false;
  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i];
    const actual = argv[i];
    if (Array.isArray(expected)) {
      if (actual === undefined || !expected.includes(actual)) return false;
    } else if (expected !== '*' && expected !== actual) {
      return false;
    }
  }
  return true;
}

// --- Starlark (.codex/rules/*.rules) parser & compiler ---

/** @param {string} input @returns {P.Token[]} */
function tokenizeStarlark(input) {
  /** @type {P.Token[]} */
  const tokens = [];
  const src = String(input || '').replace(/\r\n/g, '\n');
  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src.charAt(i) !== '\n') i += 1;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === ',' || ch === '=') {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < src.length && src.charAt(i) !== quote) {
        if (src.charAt(i) === '\\' && i + 1 < src.length) {
          const esc = src.charAt(i + 1);
          val += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
          i += 2;
        } else {
          val += src.charAt(i);
          i += 1;
        }
      }
      if (i === src.length) {
        tokens.push({type:'invalid', value:'unterminated string'});
      } else {
        i += 1;
        tokens.push({type:'string', value:val});
      }
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = '';
      while (i < src.length && /[A-Za-z0-9_]/.test(src.charAt(i))) {
        ident += src.charAt(i);
        i += 1;
      }
      tokens.push({ type: 'ident', value: ident });
      continue;
    }
    tokens.push({type:'invalid', value:'unexpected character ' + ch});
    i += 1;
  }
  return tokens;
}

/** @param {string} rawText @param {string} [sourceLabel] @returns {P.Parsed} */
function parseStarlarkPolicy(rawText, sourceLabel = '<policy.rules>') {
  const tokens = tokenizeStarlark(rawText);
  let pos = 0;
  /** @type {P.Rule[]} */
  const rules = [];
  const errors = [];

  /** @param {string} mark @returns {boolean} */
  function consume(mark) {
    const token = tokens[pos];
    if (token?.type !== 'punct' || token.value !== mark) return false;
    pos++;
    return true;
  }

  /** @param {string} end @param {()=>void} item @returns {void} */
  function sequence(end, item) {
    while (!consume(end)) {
      if (!tokens[pos]) throw new SyntaxError('expected ' + end);
      item();
      if (consume(end)) return;
      if (!consume(',')) throw new SyntaxError('expected comma or ' + end);
    }
  }

  /** @returns {P.Literal} */
  function parseValue() {
    if (consume('[')) {
      /** @type {P.Literal[]} */
      const values = [];
      sequence(']', () => { values.push(parseValue()); });
      return values;
    }
    const token = tokens[pos++];
    if (!token || token.type === 'punct') throw new SyntaxError('expected value');
    if (token.type === 'invalid') throw new SyntaxError(token.value);
    if (token.type === 'ident') {
      if (token.value === 'True') return true;
      if (token.value === 'False') return false;
      if (token.value === 'None') return null;
    }
    return token.value;
  }

  while (pos < tokens.length) {
    const tok = tokens[pos++];
    if (tok?.type !== 'ident' || !['prefix_rule', 'network_rule', 'host_executable'].includes(tok.value)) continue;
    if (!consume('(')) {
      errors.push(`${sourceLabel}: expected "(" after ${tok.value}`);
      continue;
    }
    /** @type {Record<string,P.Literal>} */
    const kwargs = Object.create(null);
    try {
      sequence(')', () => {
        const key = tokens[pos++];
        if (key?.type !== 'ident' || !consume('=')) throw new SyntaxError('expected named argument');
        if (Object.hasOwn(kwargs, key.value)) throw new SyntaxError('duplicate argument ' + key.value);
        kwargs[key.value] = parseValue();
      });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      errors.push(`${sourceLabel}: ${tok.value}: ${error.message}`);
      break;
    }

    if (tok.value === 'prefix_rule') {
      const decision = normalizeDecision(kwargs['decision'] ?? 'allow');
      if (!decision) {
        errors.push(`${sourceLabel}: invalid prefix_rule decision "${kwargs['decision']}"`);
        continue;
      }
      rules.push({
        kind: 'command',
        pattern: isPolicyPattern(kwargs['pattern']) ? kwargs['pattern'] : [],
        decision,
        ...(kwargs['justification'] ? { justification: String(kwargs['justification']) } : {}),
        ...(Array.isArray(kwargs['match']) && kwargs['match'].length > 0 ? { match: kwargs['match'].map(String) } : {}),
        ...(Array.isArray(kwargs['not_match']) && kwargs['not_match'].length > 0
          ? { not_match: kwargs['not_match'].map(String) }
          : {}),
      });
    } else if (tok.value === 'network_rule') {
      const decision = normalizeDecision(kwargs['decision'] ?? 'prompt');
      if (!decision) {
        errors.push(`${sourceLabel}: invalid network_rule decision "${kwargs['decision']}"`);
        continue;
      }
      rules.push({
        kind: 'network',
        host: String(kwargs['host'] || ''),
        protocol: String(kwargs['protocol'] || 'any'),
        decision,
        ...(kwargs['justification'] ? { justification: String(kwargs['justification']) } : {}),
      });
    } else if (tok.value === 'host_executable') {
      rules.push({
        kind: 'host_executable',
        name: String(kwargs['name'] || ''),
        paths: Array.isArray(kwargs['paths']) ? kwargs['paths'].map(String) : [],
      });
    }
  }

  return { ok: errors.length === 0, rules, errors };
}

/** @param {P.Literal} val @returns {string} */
function starlarkLiteral(val) {
  if (Array.isArray(val)) return `[${val.map(starlarkLiteral).join(', ')}]`;
  return JSON.stringify(String(val));
}

/** @param {P.Policy} policyDoc @param {string} sourceLabel @returns {string} */
function compileCodexStarlarkPolicy(policyDoc, sourceLabel) {
  const lines = [
    `${POLICY_GENERATED_PREFIX}${sourceLabel} — edit canonical policy JSON and run rulebook sync`,
    '',
  ];
  for (const rule of policyDoc.rules || []) {
    if (rule.kind === 'command') {
      if (rule.path_args) continue;
      lines.push('prefix_rule(');
      lines.push(`    pattern = ${starlarkLiteral(rule.pattern)},`);
      lines.push(`    decision = ${starlarkLiteral(toCodexDecision(rule.decision))},`);
      if (rule.justification) lines.push(`    justification = ${starlarkLiteral(rule.justification)},`);
      if (Array.isArray(rule.match) && rule.match.length > 0) {
        lines.push(`    match = ${starlarkLiteral(rule.match)},`);
      }
      if (Array.isArray(rule.not_match) && rule.not_match.length > 0) {
        lines.push(`    not_match = ${starlarkLiteral(rule.not_match)},`);
      }
      lines.push(')', '');
    } else if (rule.kind === 'network') {
      lines.push('network_rule(');
      lines.push(`    host = ${starlarkLiteral(rule.host)},`);
      lines.push(`    protocol = ${starlarkLiteral(rule.protocol || 'any')},`);
      lines.push(`    decision = ${starlarkLiteral(toCodexDecision(rule.decision))},`);
      if (rule.justification) lines.push(`    justification = ${starlarkLiteral(rule.justification)},`);
      lines.push(')', '');
    } else if (rule.kind === 'host_executable') {
      lines.push('host_executable(');
      lines.push(`    name = ${starlarkLiteral(rule.name)},`);
      lines.push(`    paths = ${starlarkLiteral(rule.paths || [])},`);
      lines.push(')', '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** @param {string|null|undefined} root @returns {string} */
function policyRoot(root) {
  if (root == null) throw new TypeError('Policy directory is required');
  return root;
}

/** @param {unknown} value @returns {value is string[]} */
function policyStrings(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** @param {unknown} value @returns {value is P.Pattern} */
function isPolicyPattern(value) {
  return Array.isArray(value) && value.every(item => typeof item === 'string' || policyStrings(item));
}

/** @param {unknown} value @returns {value is P.RawFields} */
function policyFields(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** @type {(keyof P.Permissions)[]} */
const policyBuckets = ['allow','ask','deny'];

/** @param {unknown} value @returns {value is Partial<P.Permissions>} */
function validClaudePermissions(value) {
  if (!policyFields(value)) return false;
  return policyBuckets.every(key => !Object.hasOwn(value,key) || policyStrings(Reflect.get(value,key)));
}

// --- Validation (including load-time match/not_match verification!) ---

/** @param {unknown} doc @param {string} [sourceLabel] @returns {P.Validation} */
function validatePolicyDocument(doc, sourceLabel = '<policy>') {
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  if (!policyFields(doc)) {
    return { ok: false, errors: [`${sourceLabel}: policy must be a JSON object`], warnings };
  }
  if (doc.version !== undefined && doc.version !== POLICY_SCHEMA_VERSION) {
    errors.push(`${sourceLabel}: unsupported policy version "${doc.version}" (expected ${POLICY_SCHEMA_VERSION})`);
  }
  if (!doc.id || typeof doc.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(doc.id)) {
    errors.push(`${sourceLabel}: "id" must be lowercase alphanumeric/hyphen/underscore/dot`);
  }
  if (doc.description !== undefined && typeof doc.description !== 'string') {
    errors.push(`${sourceLabel}: "description" must be a string`);
  }
  if (doc.locked !== undefined && typeof doc.locked !== 'boolean') {
    errors.push(`${sourceLabel}: "locked" must be a boolean`);
  }
  if (doc.harnesses !== undefined) {
    if (!Array.isArray(doc.harnesses) || doc.harnesses.length === 0) {
      errors.push(`${sourceLabel}: "harnesses" must be a non-empty array`);
    } else {
      for (const h of doc.harnesses) {
        if (!VALID_HARNESSES.includes(h)) {
          errors.push(`${sourceLabel}: unsupported harness "${h}"`);
        }
      }
    }
  }
  if (!Array.isArray(doc.rules) || doc.rules.length === 0) {
    errors.push(`${sourceLabel}: "rules" must be a non-empty array`);
    return { ok: false, errors, warnings };
  }

  for (let i = 0; i < doc.rules.length; i += 1) {
    const r = /** @type {unknown} */ (doc.rules[i]);
    const label = `${sourceLabel}#rules[${i}]`;
    if (!policyFields(r)) {
      errors.push(`${label}: rule must be an object`);
      continue;
    }
    if (r.decision !== undefined && typeof r.decision !== 'string') errors.push(`${label}: decision must be a string`);
    if (r.justification !== undefined && typeof r.justification !== 'string') errors.push(`${label}: justification must be a string`);
    if (r.kind === 'command') {
      if (r.path_args !== undefined) {
        const args = r.path_args;
        if (!policyFields(args) || !policyStrings(args.allow_under) || !args.allow_under.length ||
            args.allow_under.some(dir=>!dir.endsWith('/**') || !(dir.startsWith('~/') || path.isAbsolute(dir))) ||
            JSON.stringify(r.pattern)!=='["git","worktree","add"]' || normalizeDecision(r.decision)!=='allow') {
          errors.push(label + ': path_args requires git worktree add with allow and absolute or ~/ directories ending /**');
        }
      }
      if (!Array.isArray(r.pattern) || r.pattern.length === 0) {
        errors.push(`${label}: command rule requires non-empty "pattern" array`);
        continue;
      }
      for (const seg of r.pattern) {
        if (typeof seg === 'string') {
          if (!seg.trim()) errors.push(`${label}: empty string token in "pattern"`);
        } else if (Array.isArray(seg)) {
          if (seg.length === 0 || seg.some((/** @type {unknown} */ s) => typeof s !== 'string' || !s.trim())) {
            errors.push(`${label}: alternation in "pattern" must be a non-empty string[]`);
          }
        } else {
          errors.push(`${label}: pattern elements must be string or string[]`);
        }
      }
      const dec = normalizeDecision(r.decision);
      if (!dec) errors.push(`${label}: invalid decision "${r.decision}" (allow | prompt | deny)`);

      if (!isPolicyPattern(r.pattern)) continue;
      const pattern = r.pattern;
      if ((r.match !== undefined && !isPolicyPattern(r.match)) ||
          (r.not_match !== undefined && !isPolicyPattern(r.not_match))) {
        errors.push(`${label}: match and not_match require command arrays`);
        continue;
      }
      // Validate match[] and not_match[] assertions deterministically (mirrors Codex load-time checks)
      for (const sample of r.match || []) {
        const subCmds = splitCompoundShellCommands(sample);
        if (!subCmds.some((argv) => matchPatternTokens(pattern, argv))) {
          errors.push(`${label}: match test case "${sample}" did not match pattern ${JSON.stringify(r.pattern)}`);
        }
      }
      for (const sample of r.not_match || []) {
        const subCmds = splitCompoundShellCommands(sample);
        if (subCmds.some((argv) => matchPatternTokens(pattern, argv))) {
          errors.push(`${label}: not_match test case "${sample}" unexpectedly matched pattern ${JSON.stringify(r.pattern)}`);
        }
      }
    } else if (r.kind === 'network') {
      if (r.protocol !== undefined && typeof r.protocol !== 'string') errors.push(`${label}: protocol must be a string`);
      if (typeof r.host !== 'string' || !r.host.trim()) {
        errors.push(`${label}: network rule requires non-empty "host"`);
      }
      const dec = normalizeDecision(r.decision);
      if (!dec) errors.push(`${label}: invalid network decision "${r.decision}"`);
    } else if (r.kind === 'host_executable') {
      if (typeof r.name !== 'string' || !r.name.trim()) {
        errors.push(`${label}: host_executable rule requires non-empty "name"`);
      }
      if (!policyStrings(r.paths) || r.paths.length === 0) {
        errors.push(`${label}: host_executable rule requires non-empty "paths" array`);
      }
    } else if (r.kind === 'file_write') {
      if (!Array.isArray(r.paths) || r.paths.length === 0 || r.paths.some((/** @type {unknown} */ p) => typeof p !== 'string' || !p.trim())) {
        errors.push(`${label}: file_write rule requires non-empty string[] "paths"`);
      }
      const dec = normalizeDecision(r.decision);
      if (!dec) errors.push(`${label}: invalid file_write decision "${r.decision}"`);
    } else {
      errors.push(`${label}: unknown rule kind "${r.kind}" (expected command | network | host_executable | file_write)`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** @param {unknown} value @param {string} source @param {string[]} errors @param {string[]} warnings @returns {value is P.Policy} */
function readPolicyDocument(value, source, errors, warnings) {
  const result = validatePolicyDocument(value, source);
  errors.push(...result.errors);
  warnings.push(...result.warnings);
  return result.ok;
}

// --- Runtime Policy Evaluator (strictest decision wins across compound subcommands) ---

/** @param {P.Command} cmdOrArgv @param {P.Policy[]} [policies] @param {P.CommandContext} [context] @returns {P.CommandResult} */
function evaluateCommandAgainstPolicies(cmdOrArgv, policies = [], context = {}) {
  const subcommands = splitCompoundShellCommands(cmdOrArgv);
  /** @type {P.Decision|null} */
  let decision = null;
  const matched = [];

  let cwd = context.cwd ?? process.cwd();
  const home = context.home ?? os.homedir();
  for (const argv of subcommands) {
    if (argv[0]==='cd' && argv[1]) cwd = shellPath(argv[1],cwd,home);
    const git = gitTarget(argv,cwd,home);
    if (git && context.workspace && resolveRepoRoot(git.base)!==context.workspace &&
        !projectEnabled(resolveRepoRoot(git.base))) continue;
    if (git && context.lockedTemplate && !canonicalTarget(git,home,context.lockedTemplate)) {
      decision = 'deny';
      matched.push({policyId:'worktree.root',sourcePath:null,decision,pattern:['git','worktree','add'],
        justification:'Use the locked path '+context.lockedTemplate,subcommand:argv.join(' ')});
    }
    for (const pol of policies) {
      for (const rule of pol.rules || []) {
        if (rule.kind !== 'command') continue;
        if (rule.path_args ? !git : !matchPatternTokens(rule.pattern, argv)) continue;
        const inside = !rule.path_args || (git && rule.path_args.allow_under.some(dir=>
          dir === '~/.worktrees/**' ? canonicalTarget(git,home,WORKTREE_TEMPLATE)
            : withinDirectory(shellPath(dir.slice(0,-3),cwd,home),git.target)));
        const ruleDec = inside ? normalizeDecision(rule.decision) || 'allow' : 'deny';
        matched.push({
          policyId: pol.id,
          sourcePath: pol.sourcePath || null,
          decision: ruleDec,
          pattern: rule.pattern,
          justification: rule.justification || '',
          subcommand: argv.join(' '),
        });
        if (!decision || DECISION_RANK[ruleDec] > DECISION_RANK[decision]) {
          decision = ruleDec;
        }
      }
    }
  }

  return {
    matched: matched.length > 0,
    decision: decision || 'default',
    subcommands,
    matches: matched,
  };
}

/** @param {string} patternHost @param {string} actualHost @returns {boolean} */
function hostMatches(patternHost, actualHost) {
  const pat = String(patternHost || '').trim().toLowerCase();
  const act = String(actualHost || '').trim().toLowerCase();
  if (!pat || !act) return false;
  if (pat === '*') return true;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(1); // ".example.com"
    return act.endsWith(suffix) && act.length > suffix.length;
  }
  return pat === act;
}

/** @param {string} urlOrHost @param {P.Policy[]} [policies] @returns {P.NetworkResult} */
function evaluateNetworkAgainstPolicies(urlOrHost, policies = []) {
  let host = String(urlOrHost || '').trim();
  let protocol = 'any';
  try {
    if (/^[a-z]+:\/\//i.test(host)) {
      const u = new URL(host);
      host = u.hostname;
      protocol = u.protocol.replace(/:$/, '').toLowerCase();
    }
  } catch {
    // treat as raw hostname
  }

  /** @type {P.Decision|null} */
  let decision = null;
  const matched = [];
  for (const pol of policies) {
    for (const rule of pol.rules || []) {
      if (rule.kind !== 'network') continue;
      const protoOk = !rule.protocol || rule.protocol === 'any' || rule.protocol.toLowerCase() === protocol;
      if (!protoOk || !hostMatches(rule.host, host)) continue;
      const ruleDec = normalizeDecision(rule.decision) || 'prompt';
      matched.push({
        policyId: pol.id,
        sourcePath: pol.sourcePath || null,
        decision: ruleDec,
        host: rule.host,
        protocol: rule.protocol || 'any',
        justification: rule.justification || '',
      });
      if (!decision || DECISION_RANK[ruleDec] > DECISION_RANK[decision]) {
        decision = ruleDec;
      }
    }
  }
  return {
    matched: matched.length > 0,
    decision: decision || 'default',
    host,
    protocol,
    matches: matched,
  };
}

/** @param {string} rawPath @returns {string} */
function normalizePosixPath(rawPath) {
  return String(rawPath || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
}

/** @param {string} pattern @param {string} normalizedTarget @returns {boolean} */
function fileWritePatternMatches(pattern, normalizedTarget) {
  const pat = normalizePosixPath(pattern).replace(/^\.\//, '').toLowerCase();
  const target = normalizedTarget.replace(/^\.\//, '').toLowerCase();
  if (!pat || !target) return false;
  if (pat === '*' || pat === '**') return true;
  if (pat.endsWith('/**')) {
    const prefix = pat.slice(0, -3);
    return target === prefix || target.startsWith(`${prefix}/`);
  }
  const escaped = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`).test(target) || new RegExp(`(?:^|/)${escaped}$`).test(target);
}

const SENSITIVE_WRITE_BASENAMES = new Set([
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.env',
  'credentials.json',
  'authorized_keys',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

/** @param {string} targetPath @param {P.Policy[]} [policies] @param {P.Location} [options] @returns {P.FileResult} */
function evaluateFileWriteAgainstPolicies(targetPath, policies = [], { repoRoot = null } = {}) {
  const normalized = normalizePosixPath(targetPath);
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(base);

  /** @type {P.FileDecision|null} */
  let decision = null;
  /** @type {P.FileMatch[]} */
  const matched = [];
  /** @param {P.FileMatch} matchEntry */
  const recordMatch = (matchEntry) => {
    matched.push(matchEntry);
    if (!decision || DECISION_RANK[matchEntry.decision] > DECISION_RANK[decision]) {
      decision = matchEntry.decision;
    }
  };

  for (const pol of policies) {
    for (const rule of pol.rules || []) {
      if (rule.kind !== 'file_write') continue;
      if (!(rule.paths || []).some((p) => fileWritePatternMatches(p, normalized))) continue;
      const ruleDec = normalizeDecision(rule.decision) || 'prompt';
      recordMatch({
        policyId: pol.id,
        sourcePath: pol.sourcePath || null,
        decision: ruleDec,
        path: normalized,
        justification: rule.justification || `Matched rulebook file_write policy "${pol.id}".`,
      });
    }
  }

  if (
    lower.includes('/.ssh/') ||
    lower.startsWith('.ssh/') ||
    lower.includes('/.aws/credentials') ||
    lower.startsWith('.aws/credentials') ||
    lower.includes('/.git/hooks/') ||
    lower.startsWith('.git/hooks/') ||
    lower === '.git/config' ||
    lower.endsWith('/.git/config') ||
    SENSITIVE_WRITE_BASENAMES.has(base) ||
    base.startsWith('.env.') ||
    ext === '.pem' ||
    ext === '.key' ||
    ext === '.p12' ||
    ext === '.pfx'
  ) {
    recordMatch({
      policyId: 'rulebook-sensitive-file-write',
      sourcePath: null,
      decision: 'forbidden',
      path: normalized,
      justification: `Writing to sensitive credential/hook file "${base || normalized}" is blocked by Rulebook policy guard.`,
    });
  }

  const relFromRepo = repoRoot && path.isAbsolute(normalized)
    ? normalizePosixPath(path.relative(repoRoot, normalized))
    : normalized.replace(/^\.\//, '');
  const isGeneratedProjection =
    relFromRepo === 'AGENTS.md' ||
    relFromRepo === 'CLAUDE.md' ||
    relFromRepo === 'GEMINI.md' ||
    relFromRepo.startsWith('.claude/rules/') ||
    relFromRepo.startsWith('.agents/rules/') ||
    relFromRepo.startsWith('.agent/rules/') ||
    relFromRepo.startsWith('.gemini/rules/') ||
    relFromRepo.startsWith('.codex/rules/');
  const hasCanonicalRules = Boolean(repoRoot && fs.existsSync(path.join(repoRoot, '.rules')));

  if (isGeneratedProjection && hasCanonicalRules) {
    recordMatch({
      policyId: 'rulebook-generated-projection-guard',
      sourcePath: null,
      decision: 'prompt',
      path: relFromRepo,
      justification: `Target "${relFromRepo}" is a generated Rulebook projection; edit canonical .rules/ and run rulebook sync instead.`,
    });
  }

  if (matched.length === 0) {
    matched.push({
      policyId: 'rulebook-file-write-clean',
      sourcePath: null,
      decision: 'allow',
      path: normalized,
      justification: 'File write target complies with canonical Rulebook policies.',
    });
    decision = 'allow';
  }

  return {
    matched: true,
    decision: decision || 'allow',
    path: normalized,
    matches: matched,
  };
}

// --- Claude Code settings.json non-destructive permission merger ---

/** @param {P.Pattern} pattern @param {number} [limit] @returns {string[]} */
function expandCommandPatternPrefixes(pattern, limit = 16) {
  /** @type {string[][]} */
  let combos = [[]];
  for (const seg of pattern) {
    if (seg === '*') break;
    const choices = Array.isArray(seg) ? seg : [seg];
    const next = [];
    for (const prefix of combos) {
      for (const c of choices) {
        next.push([...prefix, c]);
        if (next.length > limit) return [];
      }
    }
    combos = next;
  }
  return combos.map((tokens) => `Bash(${tokens.join(' ')}*)`);
}

/** @param {P.Policy[]} [policies] @returns {P.Permissions} */
function computeClaudeSettingsPermissions(policies = []) {
  const allow = new Set();
  const ask = new Set();
  const deny = new Set();

  for (const pol of policies) {
    if (Array.isArray(pol.harnesses) && !pol.harnesses.includes('claude')) continue;
    for (const rule of pol.rules || []) {
      if (rule.kind !== 'command') continue;
      if (rule.path_args) continue;
      // If a rule has not_match exclusions and decision is allow, leave it solely to PreToolUse hook
      // so static Claude prefix matching cannot accidentally over-allow excluded variants.
      const dec = normalizeDecision(rule.decision);
      if (dec === 'allow' && Array.isArray(rule.not_match) && rule.not_match.length > 0) continue;
      const entries = expandCommandPatternPrefixes(rule.pattern);
      for (const entry of entries) {
        if (dec === 'deny') deny.add(entry);
        else if (dec === 'prompt') ask.add(entry);
        else if (dec === 'allow') allow.add(entry);
      }
    }
  }

  return {
    allow: [...allow].sort(),
    ask: [...ask].sort(),
    deny: [...deny].sort(),
  };
}

/** @param {string|null} existingRaw @param {P.Permissions} desiredPerms @param {Partial<P.Permissions>} [prevManagedPerms] @returns {P.MergeResult} */
function mergeClaudeSettingsPermissions(existingRaw, desiredPerms, prevManagedPerms = {}) {
  /** @type {P.ClaudeSettings} */
  let settings = {};
  if (existingRaw && existingRaw.trim()) {
    try {
      const parsed = /** @type {unknown} */ (JSON.parse(existingRaw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if ('permissions' in parsed && !validClaudePermissions(parsed.permissions)) {
          return { ok: false, error: 'Invalid Claude permissions in settings.json' };
        }
        settings = { ...parsed };
      } else {
        return { ok: false, error: 'Expected an object in Claude settings.json' };
      }
    } catch {
      return { ok: false, error: 'Existing Claude settings.json is not valid JSON' };
    }
  }

  const prev = {
    allow: new Set(Array.isArray(prevManagedPerms?.allow) ? prevManagedPerms.allow : []),
    ask: new Set(Array.isArray(prevManagedPerms?.ask) ? prevManagedPerms.ask : []),
    deny: new Set(Array.isArray(prevManagedPerms?.deny) ? prevManagedPerms.deny : []),
  };

  const hasDesired = desiredPerms.allow.length > 0 || desiredPerms.ask.length > 0 || desiredPerms.deny.length > 0;
  const hasPrev = prev.allow.size > 0 || prev.ask.size > 0 || prev.deny.size > 0;
  if (!hasDesired && !hasPrev) {
    return { ok: true, skipWrite: true, content: existingRaw || null, managedEntries: { allow: [], ask: [], deny: [] } };
  }

  if (!settings.permissions || typeof settings.permissions !== 'object') {
    settings.permissions = {};
  }

  /** @type {P.Permissions} */
  const managedEntries = {allow:[],ask:[],deny:[]};
  for (const bucket of policyBuckets) {
    const existingList = Array.isArray(settings.permissions[bucket]) ? settings.permissions[bucket] : [];
    const userOwned = existingList.filter((item) => !prev[bucket].has(item));
    const merged = [...userOwned];
    for (const entry of desiredPerms[bucket]) {
      if (!merged.includes(entry)) {
        merged.push(entry);
        managedEntries[bucket].push(entry);
      }
    }
    if (merged.length > 0) {
      settings.permissions[bucket] = merged;
    } else {
      delete settings.permissions[bucket];
    }
  }
  if (Object.keys(settings.permissions).length === 0) {
    delete settings.permissions;
  }

  return {
    ok: true,
    skipWrite: false,
    content: `${JSON.stringify(settings, null, 2)}\n`,
    managedEntries,
  };
}

// --- Loading & Planning Canonical Policies ---

/** @param {string} dir @param {string[]} [acc] @returns {string[]} */
function walkPolicyJsonFiles(dir, acc = []) {
  if (!dir || !fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkPolicyJsonFiles(full, acc);
    else if (ent.isFile() && ent.name.endsWith('.json')) acc.push(full);
  }
  return acc;
}

/** @param {P.Location} [options] @returns {P.LoadResult} */
function loadCanonicalPolicies({ scope = 'project', repoRoot = null, env = process.env } = {}) {
  const isGlobal = scope === 'global';
  const basePoliciesDir = isGlobal ? globalPoliciesDir(env) : policiesDir(policyRoot(repoRoot));
  const baseHubDir = path.join(isGlobal ? globalRulesDir(env) : rulesDir(policyRoot(repoRoot)), HUB_SUBDIR_NAME);
  const files = [];

  // 1. Hub-materialized policies (if any hub ships policies/*.json)
  if (fs.existsSync(baseHubDir)) {
    for (const ent of fs.readdirSync(baseHubDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory()) continue;
      const hubPolDir = path.join(baseHubDir, ent.name, POLICIES_SUBDIR_NAME);
      for (const f of walkPolicyJsonFiles(hubPolDir)) {
        files.push({ file: f, fromHub: true, originHub: ent.name });
      }
    }
  }

  // 2. Local policies
  for (const f of walkPolicyJsonFiles(basePoliciesDir)) {
    files.push({ file: f, fromHub: false, originHub: null });
  }

  const policies = [];
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {Map<string,P.LoadedPolicy>} */
  const byId = new Map();

  for (const item of files) {
    const sourcePath = isGlobal
      ? item.file
      : toPosix(path.relative(path.resolve(policyRoot(repoRoot)), item.file));
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(item.file, 'utf8'));
    } catch (err) {
      errors.push(`${sourcePath}: failed to parse policy JSON: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!readPolicyDocument(parsed, sourcePath, errors, warnings)) continue;

    /** @type {P.LoadedPolicy} */
    const cleanDoc = {
      version: POLICY_SCHEMA_VERSION,
      id: parsed.id,
      description: String(parsed.description || ''),
      locked: parsed.locked === true,
      harnesses: Array.isArray(parsed.harnesses) ? parsed.harnesses : [...VALID_HARNESSES],
      rules: parsed.rules.map((r) =>
        r.kind === 'command' || r.kind === 'network'
          ? { ...r, decision: normalizeDecision(r.decision) ?? 'allow' }
          : { ...r },
      ),
      fromHub: item.fromHub,
      originHub: item.originHub,
      sourcePath,
      absPath: item.file,
    };

    if (byId.has(cleanDoc.id)) {
      const prev = byId.get(cleanDoc.id);
      if (prev?.locked) {
        errors.push(`locked_rule_override_attempt: policy "${cleanDoc.id}" (${sourcePath}) cannot override locked hub policy from "${prev.originHub}"`);
        continue;
      }
    }
    byId.set(cleanDoc.id, cleanDoc);
  }

  for (const pol of byId.values()) policies.push(pol);
  policies.sort((a, b) => a.id.localeCompare(b.id));
  return { ok: errors.length === 0, policies, errors, warnings };
}

/** @param {P.Location} [options] @returns {P.Effective} */
function loadEffectivePolicies({ repoRoot = null, env = process.env } = {}) {
  if (repoRoot && !projectEnabled(repoRoot)) {
    return {policies:[],globalPolicies:[],projectPolicies:[],errors:[],warnings:[]};
  }
  const globalRes = loadCanonicalPolicies({ scope: 'global', env });
  const projectRes = repoRoot ? loadCanonicalPolicies({ scope: 'project', repoRoot, env }) : { policies: [], errors: [], warnings: [] };
  return {
    policies: [...globalRes.policies, ...projectRes.policies],
    globalPolicies: globalRes.policies,
    projectPolicies: projectRes.policies,
    errors: [...globalRes.errors, ...projectRes.errors],
    warnings: [...globalRes.warnings, ...projectRes.warnings],
  };
}

/** @param {P.PlanInput} options @returns {P.Plan} */
function planPolicyProjections({
  scope = 'project',
  root = null,
  harnessHomes = null,
  enabled = [],
  policies = [],
  prevManagedSettings = {},
}) {
  /** @type {Map<string,P.Projection>} */
  const projections = new Map();
  const errors = [];
  /** @type {P.Managed} */
  const nextManagedSettings = {};

  // 1. Codex Starlark .rules compilation
  if (enabled.includes('codex')) {
    const codexRulesBase = scope === 'global'
      ? path.join(policyRoot(harnessHomes?.codex), 'rules')
      : '.codex/rules';
    for (const pol of policies) {
      if (Array.isArray(pol.harnesses) && !pol.harnesses.includes('codex')) continue;
      const dest = scope === 'global'
        ? path.join(codexRulesBase, `rulebook-${pol.id}.rules`)
        : `${codexRulesBase}/rulebook-${pol.id}.rules`;
      projections.set(dest, {
        content: compileCodexStarlarkPolicy(pol, pol.sourcePath),
        sourcePath: pol.sourcePath,
        harness: 'codex',
        mode: 'policy',
        isRootManaged: false,
      });
    }
  }

  // 2. Claude Code non-destructive settings.json managed permissions
  if (enabled.includes('claude')) {
    const settingsDest = scope === 'global'
      ? path.join(policyRoot(harnessHomes?.claude), 'settings.json')
      : '.claude/settings.json';
    const absSettings = scope === 'global' ? settingsDest : path.join(policyRoot(root), settingsDest);
    const desired = computeClaudeSettingsPermissions(policies);
    const prevEntries = prevManagedSettings[settingsDest] || {};
    const existingRaw = fs.existsSync(absSettings) ? fs.readFileSync(absSettings, 'utf8') : null;
    const merged = mergeClaudeSettingsPermissions(existingRaw, desired, prevEntries);
    if (!merged.ok) {
      errors.push(`${settingsDest}: ${merged.error}`);
    } else if (!merged.skipWrite) {
      projections.set(settingsDest, {
        content: merged.content,
        sourcePath: scope === 'global' ? '~/.config/rulebook/policies/' : '.rules/policies/',
        harness: 'claude',
        mode: 'policy',
        isRootManaged: true, // Always safe non-destructive JSON merge
      });
      nextManagedSettings[settingsDest] = merged.managedEntries;
    }
  }

  return { projections, nextManagedSettings, errors };
}

/** @param {P.Upsert} options @returns {P.Saved} */
function upsertPolicy({
  scope = 'project',
  repoRoot = null,
  id,
  description = '',
  locked = false,
  harnesses = null,
  rules = [],
  env = process.env,
}) {
  const dir = scope === 'global' ? globalPoliciesDir(env) : policiesDir(policyRoot(repoRoot));
  if (scope === 'project' && !projectEnabled(repoRoot)) return {ok:false,errors:['Project is not initialized or disabled'],warnings:[]};
  // Write-time auto-deduplication of identical policy rules
  const seenSigs = new Set();
  const dedupedRules = [];
  for (const r of Array.isArray(rules) ? rules : []) {
    const decision = r?.kind === 'host_executable' ? 'allow' : normalizeDecision(r?.decision) || r?.decision;
    const sig = JSON.stringify({
      kind: r?.kind,
      path_args: r?.kind === 'command' ? r.path_args : undefined,
      pattern: r?.kind === 'command' ? r.pattern : undefined,
      host: r?.kind === 'network' ? r.host : undefined,
      protocol: r?.kind === 'network' ? r.protocol : undefined,
      name: r?.kind === 'host_executable' ? r.name : undefined,
      paths: r?.kind === 'file_write' || r?.kind === 'host_executable' ? r.paths : undefined,
      decision,
    });
    if (seenSigs.has(sig)) continue;
    seenSigs.add(sig);
    dedupedRules.push(r);
  }
  const autoDeduplicated = Array.isArray(rules) ? rules.length - dedupedRules.length : 0;

  const doc = {
    version: POLICY_SCHEMA_VERSION,
    id: String(id || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
    description: String(description || ''),
    locked: Boolean(locked),
    ...(Array.isArray(harnesses) && harnesses.length > 0 ? { harnesses: [...new Set(harnesses)] } : {}),
    rules: dedupedRules,
  };
  const check = validatePolicyDocument(doc, `${doc.id}.json`);
  if (!check.ok) return { ok: false, errors: check.errors, warnings: check.warnings };

  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${doc.id}.json`);
  const existed = fs.existsSync(file);
  commitFiles(new Map([[file, `${JSON.stringify(doc, null, 2)}\n`]]), new Map());
  return {
    ok: true,
    action: existed ? 'updated' : 'created',
    id: doc.id,
    file,
    policy: doc,
    ...(autoDeduplicated > 0 ? { autoOptimized: [`Removed ${autoDeduplicated} duplicate policy rule(s) on write`] } : {}),
  };
}

/** @param {string} id @param {P.Location} [options] @returns {P.Removed} */
function removePolicy(id, { scope = 'project', repoRoot = null, env = process.env } = {}) {
  if (scope === 'project' && !projectEnabled(repoRoot)) return {ok:false,error:'Project is not initialized or disabled'};
  const cleanId = String(id || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  const dir = scope === 'global' ? globalPoliciesDir(env) : policiesDir(policyRoot(repoRoot));
  const file = path.join(dir, `${cleanId}.json`);
  if (!fs.existsSync(file)) return { ok: false, error: `Policy "${cleanId}" not found` };
  fs.unlinkSync(file);
  return { ok: true, id: cleanId, removed: file };
}


/** @import * as C from './compiler-contracts.mjs' */
/** @import {CanonicalRule, ProjectConfig, RuleChange} from './config-contracts.mjs' */
/** @import {HarnessRegistry} from './adapter-contracts.mjs' */
/** @import {Rule} from './simulation.mts' */
// Deterministic cross-harness projection compiler for rulebook.










const GENERATED_PREFIX = '<!-- Generated by rulebook';
const MANAGED_BEGIN = '<!-- rulebook:begin -->';
const MANAGED_END = '<!-- rulebook:end -->';
const CLAUDE_RULE_SHIM = '.claude/rules/rulebook-agent-instructions.md';
const CLAUDE_RULE_IMPORT = `${generatedBanner('.rules/')}\n\n@../../AGENTS.md\n`;

/** @param {string} sourcePath @returns {string} */
function generatedBanner(sourcePath) {
  return `<!-- Generated by rulebook from ${sourcePath} — edit canonical source and run rulebook sync -->`;
}

/** @param {string} str @returns {string} */
function escapeTableCell(str) {
  return String(str ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/** @param {Rule} rule @param {string} harness @param {readonly string[]} enabledHarnesses @returns {boolean} */
function ruleTargetsHarness(rule, harness, enabledHarnesses) {
  if (!enabledHarnesses.includes(harness)) return false;
  if (Array.isArray(rule.frontmatter.harnesses) && rule.frontmatter.harnesses.length > 0) {
    return rule.frontmatter.harnesses.includes(harness);
  }
  return true;
}

/** @param {string|null} existingContent @param {string} inner @param {string} sourceLabel @returns {string} */
function renderManagedBlock(existingContent, inner, sourceLabel) {
  const block = [
    MANAGED_BEGIN,
    generatedBanner(sourceLabel),
    '',
    inner || '_No canonical rules configured yet._',
    MANAGED_END,
  ].join('\n');

  const current = existingContent ?? '';
  const range = managedRange(current);
  if (range) return current.slice(0, range.start) + block + current.slice(range.end);
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  return current + separator + block + '\n';
}

/** @typedef {{start: number, end: number}} ManagedRange */
/** @param {string} current @returns {ManagedRange | null} */
function managedRange(current) {
  const start = current.indexOf(MANAGED_BEGIN);
  const end = current.indexOf(MANAGED_END);
  if (start < 0 && end < 0) return null;
  if (start < 0 || end < start || start !== current.lastIndexOf(MANAGED_BEGIN) || end !== current.lastIndexOf(MANAGED_END)) {
    throw new Error('Ambiguous Rulebook managed section. Repair the begin/end markers before syncing.');
  }
  return { start, end: end + MANAGED_END.length };
}

/** @param {string} current @returns {string | null} */
function retireManagedBlock(current) {
  const range = managedRange(current);
  if (!range) return null;
  return current.slice(0, range.start) + current.slice(range.end).replace(/^\r?\n/, '');
}

/** @param {string} relPath @param {string} content @param {ReadonlySet<string>} manifestFiles @param {ProjectConfig} config @param {C.Output|null} [projectionEntry] @returns {boolean} */
function isRulebookOwned(relPath, content, manifestFiles, config, projectionEntry = null) {
  const posix = toPosix(relPath);
  if (projectionEntry?.isRootManaged) return true;
  if (manifestFiles.has(posix)) return true;
  if (content.includes(GENERATED_PREFIX) || content.includes(POLICY_GENERATED_PREFIX)) return true;
  if (posix === 'CLAUDE.md' && content.trim() === '@AGENTS.md') return true;
  if ((posix === 'AGENTS.md' || posix === '.github/copilot-instructions.md') && config.agentsMdMode === 'managed-section') return true;
  return false;
}

/** @param {readonly Rule[]} alwaysRules @param {readonly Rule[]} modularRules @param {C.IndexConfig} config @param {C.IndexOptions} [options] @returns {string} */
function buildAgentsMdInner(alwaysRules, modularRules, config, { indexLocationLabel = '.rules/' } = {}) {
  const sections = [];

  for (const rule of alwaysRules) {
    if (rule.body) sections.push(rule.body);
  }

  if (config.codexIndex && config.harnesses.includes('codex') && modularRules.length > 0) {
    const rows = modularRules.map((rule) => {
      const mode = rule.frontmatter.mode;
      const desc = escapeTableCell(rule.frontmatter.description || '');
      let triggerLabel = 'Topic match';
      let scopeText = desc;
      if (mode === 'glob') {
        triggerLabel = 'Path match';
        const globs = (rule.frontmatter.paths || []).map((p) => `\`${escapeTableCell(p)}\``).join(', ');
        scopeText = desc ? `${globs} — ${desc}` : globs;
      } else if (mode === 'manual') {
        triggerLabel = 'Explicit request';
      }
      return `| \`${rule.sourcePath}\` | ${triggerLabel} | ${scopeText} |`;
    });

    sections.push(
      [
        '## Modular Rules Index',
        '',
        `For harnesses without native path or topic rule loading (such as Codex), read the relevant file in \`${indexLocationLabel}\` before working on matching paths or topics:`,
        '',
        '| Rule | Trigger | Scope / Topic |',
        '| :--- | :--- | :--- |',
        ...rows,
      ].join('\n'),
    );
  }

  return sections.join('\n\n').trim();
}

/** @param {string} repoRoot @param {Rule[]} alwaysRules @param {Rule[]} modularRules @param {ProjectConfig} config @returns {string} */
function renderAgentsMd(repoRoot, alwaysRules, modularRules, config) {
  const inner = buildAgentsMdInner(alwaysRules, modularRules, config);

  if (config.agentsMdMode === 'managed-section') {
    const existingFile = path.join(repoRoot, 'AGENTS.md');
    const current = fs.existsSync(existingFile) ? fs.readFileSync(existingFile, 'utf8') : null;
    return renderManagedBlock(current, inner, `${RULES_DIR_NAME}/`);
  }

  const lines = [generatedBanner(`${RULES_DIR_NAME}/`)];
  if (inner) {
    lines.push('', inner);
  }
  return `${lines.join('\n')}\n`;
}

/** @param {readonly CanonicalRule[]} validRules @returns {C.Budgets} */
function computeBudgetByOrigin(validRules) {
  /** @type {Map<string,C.Budget>} */
  const byOrigin = new Map();
  for (const rule of validRules) {
    const origin = rule.hubName || 'local';
    const bucket = byOrigin.get(origin);
    const totals = bucket ?? {
        origin,
        isHub: Boolean(rule.hubName),
        ruleCount: 0,
        alwaysRuleCount: 0,
        modularRuleCount: 0,
        alwaysBytes: 0,
        alwaysLines: 0,
        alwaysEstimatedTokens: 0,
        totalBytes: 0,
        totalLines: 0,
    };
    if (!bucket) byOrigin.set(origin, totals);
    totals.ruleCount += 1;
    totals.totalBytes += rule.bytes;
    totals.totalLines += rule.lines;
    if (rule.frontmatter.mode === 'always') {
      const bodyBytes = Buffer.byteLength(rule.body || '', 'utf8');
      const bodyLines = rule.body ? rule.body.split(/\r?\n/).length : 0;
      totals.alwaysRuleCount += 1;
      totals.alwaysBytes += bodyBytes;
      totals.alwaysLines += bodyLines;
      totals.alwaysEstimatedTokens = Math.ceil(totals.alwaysBytes / 4);
    } else {
      totals.modularRuleCount += 1;
    }
  }
  return Object.fromEntries(byOrigin);
}

/**
 * Validate a list of parsed rules and resolve layered overrides across hubs and local rules.
 *
 * Precedence order (lowest -> highest):
 *   parent hub < child hub < later subscribed hub < repo local
 *
 * Coexistence & override semantics:
 *   - Rules from different hubs with generic filenames (e.g. global/core.md) coexist cleanly
 *     unless they share an explicit frontmatter `id:` or declare `overrides: "<hub>/<rel>"`.
 *   - Rules marked `locked: true` cannot be overridden by any higher-precedence hub or local rule.
 */
/** @param {CanonicalRule} rule @param {readonly string[]} supported @param {string[]} errors @param {string[]} warnings @returns {rule is C.ValidatedRule} */
function validateCompilerRule(rule, supported, errors, warnings) {
  const validation = validateRuleFrontmatter(rule.frontmatter, rule.sourcePath, supported);
  errors.push(...validation.errors);
  warnings.push(...validation.warnings);
  return validation.errors.length === 0;
}

/** @param {readonly CanonicalRule[]} rules @param {C.ResolutionOptions} [options] @returns {C.Resolution} */
function resolveValidRulesWithOverrides(rules, { hubOrder = [], lock = null, supported = VALID_HARNESSES } = {}) {
  const errors = [];
  const warnings = [];
  const lockedViolations = [];
  /** @type {C.ValidatedRule[]} */
  const parsedValid = [];

  for (const rule of rules) {
    if (rule.hadBom) {
      warnings.push(`${rule.sourcePath}: contains a UTF-8 BOM (strip BOM to avoid parser issues on Windows)`);
    }
    if (!rule.hasFrontmatter) {
      errors.push(`${rule.sourcePath}: missing YAML frontmatter (must declare at least "mode")`);
      continue;
    }
    if (rule.parseErrors.length > 0) {
      for (const e of rule.parseErrors) errors.push(`${rule.sourcePath}: ${e}`);
      continue;
    }

    const valid = validateCompilerRule(rule, supported, errors, warnings);

    if (rule.frontmatter.mode === 'glob' && Array.isArray(rule.frontmatter.paths) && rule.frontmatter.paths.every(p => typeof p === 'string')) {
      const claudeAnalysis = analyzeClaudePaths(rule.frontmatter.paths);
      for (const e of claudeAnalysis.errors) errors.push(`${rule.sourcePath}: ${e}`);
      for (const w of claudeAnalysis.warnings) warnings.push(`${rule.sourcePath}: ${w}`);
    }

    if (valid) {
      parsedValid.push(rule);
    }
  }

  // Build deterministic hub precedence ranks from lockfile resolvedOrder (or provided hubOrder)
  const effectiveHubOrder = [];
  const seenHubs = new Set();
  for (const h of hubOrder) {
    if (h && !seenHubs.has(h)) {
      seenHubs.add(h);
      effectiveHubOrder.push(h);
    }
  }
  const extraHubs = [...new Set(parsedValid.map((r) => r.hubName).filter(h => h !== null).filter(h => h && !seenHubs.has(h)))].sort();
  for (const h of extraHubs) {
    seenHubs.add(h);
    effectiveHubOrder.push(h);
  }

  const hubRankMap = new Map(effectiveHubOrder.map((h, idx) => [h, idx]));
  const lockFiles = lock?.files && typeof lock.files === 'object' ? lock.files : {};

  // Annotate every valid rule with its layer rank, effective locked state, and viaHubs
  /** @type {C.ResolvedRule[]} */
  const annotated = parsedValid.map((rule) => {
    const layerRank = rule.hubName ? (hubRankMap.get(rule.hubName) ?? effectiveHubOrder.length) : Infinity;
    const lockMeta = lockFiles[rule.relPath] || null;
    const isLocked = rule.locked === true || lockMeta?.locked === true;
    return {
      ...rule,
      layerRank,
      originHub: rule.hubName || null,
      viaHubs: Array.isArray(lockMeta?.viaHubs) ? [...lockMeta.viaHubs] : [],
      locked: isLocked,
      overriddenRules: [],
    };
  });

  // Process rules strictly from lowest precedence layer (base hubs) to highest (repo local)
  annotated.sort((a, b) => {
    if (a.layerRank !== b.layerRank) return a.layerRank - b.layerRank;
    return a.relPath.localeCompare(b.relPath);
  });

  /** @type {Map<string,C.ResolvedRule>} */
  const activeByRelPath = new Map(); // relPath -> annotated rule
  /** @type {Map<string,C.ResolvedRule>} */
  const activeByExplicitId = new Map(); // explicitId -> annotated rule
  /** @type {Map<string,string>} */
  const seenSameLayerSlug = new Map(); // "<hubName|__local__>:<slug>" -> sourcePath
  /** @type {Map<string,C.ResolvedRule>} */
  const allSeenRelPaths = new Map(); // relPath -> annotated rule (including already-overridden rules)
  const overrides = [];

  for (const rule of annotated) {
    const layerKey = `${rule.hubName || '__local__'}:${rule.slug}`;
    if (seenSameLayerSlug.has(layerKey)) {
      errors.push(
        `${rule.sourcePath}: slug "${rule.slug}" collides with ${seenSameLayerSlug.get(layerKey)} within the same ${rule.hubName ? `hub "${rule.hubName}"` : 'local scope'} (set a unique "id" or rename the file)`,
      );
      continue;
    }
    seenSameLayerSlug.set(layerKey, rule.sourcePath);
    allSeenRelPaths.set(rule.relPath, rule);

    let blockedByLock = false;

    // 1. Explicit `overrides:` target
    if (typeof rule.frontmatter.overrides === 'string' && rule.frontmatter.overrides.trim()) {
      const targetRel = normalizeOverrideTarget(rule.frontmatter.overrides);
      const target = targetRel ? activeByRelPath.get(targetRel) : null;
      if (target) {
        if (target.layerRank >= rule.layerRank) {
          errors.push(
            `${rule.sourcePath}: "overrides" target "${targetRel}" is not in a lower-precedence layer than "${rule.sourcePath}"`,
          );
          continue;
        }
        if (target.locked) {
          const msg = `${rule.sourcePath}: cannot override locked rule "${target.sourcePath}" (marked locked: true in hub "${target.hubName}")`;
          errors.push(msg);
          lockedViolations.push({
            code: 'locked_rule_override_attempt',
            file: rule.sourcePath,
            target: target.sourcePath,
            hub: target.hubName,
            message: msg,
          });
          blockedByLock = true;
        } else {
          activeByRelPath.delete(target.relPath);
          if (target.explicitId && activeByExplicitId.get(target.explicitId) === target) {
            activeByExplicitId.delete(target.explicitId);
          }
          const rec = {
            overridden: target.sourcePath,
            overriddenRelPath: target.relPath,
            overriddenHub: target.hubName,
            by: rule.sourcePath,
            byRelPath: rule.relPath,
            byHub: rule.hubName,
            reason: 'explicit overrides',
          };
          overrides.push(rec);
          rule.overriddenRules.push(rec);
        }
      } else if (targetRel && !allSeenRelPaths.has(targetRel)) {
        warnings.push(`${rule.sourcePath}: "overrides" target "${targetRel}" does not match any pulled hub rule`);
      }
    }

    if (blockedByLock) continue;

    // 2. Explicit `id:` replacement across layers (or local file slug matching a lower hub's explicit `id:`)
    const idLookupKey = rule.hasExplicitId ? rule.explicitId : (!rule.fromHub ? rule.slug : null);
    if (idLookupKey) {
      const existing = activeByExplicitId.get(idLookupKey);
      if (existing && existing.layerRank < rule.layerRank) {
        if (existing.locked) {
          const msg = `${rule.sourcePath}: cannot override locked rule "${existing.sourcePath}" via matching id "${idLookupKey}" (marked locked: true in hub "${existing.hubName}")`;
          errors.push(msg);
          lockedViolations.push({
            code: 'locked_rule_override_attempt',
            file: rule.sourcePath,
            target: existing.sourcePath,
            hub: existing.hubName,
            message: msg,
          });
          blockedByLock = true;
        } else {
          activeByRelPath.delete(existing.relPath);
          activeByExplicitId.delete(idLookupKey);
          const rec = {
            overridden: existing.sourcePath,
            overriddenRelPath: existing.relPath,
            overriddenHub: existing.hubName,
            by: rule.sourcePath,
            byRelPath: rule.relPath,
            byHub: rule.hubName,
            reason: rule.hasExplicitId ? 'matching explicit id' : 'matching hub explicit id',
          };
          overrides.push(rec);
          rule.overriddenRules.push(rec);
        }
      }
    }

    if (blockedByLock) continue;

    activeByRelPath.set(rule.relPath, rule);
    if (rule.hasExplicitId && rule.explicitId) {
      activeByExplicitId.set(rule.explicitId, rule);
    }
  }

  // Final check: ensure no two active rules collide on flat output slug (for .agents/rules/<slug>.md & Claude skills)
  /** @type {Map<string,string>} */
  const finalSlugMap = new Map();
  const validRules = [];
  for (const rule of activeByRelPath.values()) {
    if (finalSlugMap.has(rule.slug)) {
      errors.push(
        `${rule.sourcePath}: output slug "${rule.slug}" collides with ${finalSlugMap.get(rule.slug)} (assign unique "id" values)`,
      );
      continue;
    }
    finalSlugMap.set(rule.slug, rule.sourcePath);
    validRules.push(rule);
  }

  const conflicts = invariantConflicts(validRules);
  lockedViolations.push(...conflicts);
  errors.push(...conflicts.map(issue=>issue.message));
  const checks = checkRelationships(validRules);
  errors.push(...checks.errors);
  warnings.push(...checks.warnings);
  return {
    validRules,
    resolvedHubOrder: effectiveHubOrder,
    overrides,
    lockedViolations,
    budgetByOrigin: computeBudgetByOrigin(validRules),
    errors,
    warnings,
  };
}

/** @param {readonly C.ResolvedRule[]} rules @returns {C.Invariant[]} */
function declarations(rules) {
  return rules.flatMap(rule => (rule.frontmatter.invariants ?? []).map(item => {
    const separator = item.indexOf('=');
    return {key:item.slice(0,separator), value:item.slice(separator+1), file:rule.sourcePath,
      locked:rule.locked, hub:rule.originHub, harnesses:rule.frontmatter.harnesses ?? VALID_HARNESSES};
  }));
}

/** @param {readonly C.ResolvedRule[]} rules @returns {C.Violation[]} */
function invariantConflicts(rules) {
  const entries = declarations(rules);
  const issues = [];
  for (const [index,item] of entries.entries()) {
    const lock = entries.find((other,i)=> other.locked && (!item.locked || i < index) &&
      other.key === item.key && other.value !== item.value &&
      other.harnesses.some(h=>item.harnesses.includes(h)));
    if (lock) issues.push(invariantViolation(lock,item.file,item.value));
  }
  return issues;
}

/** @param {C.Invariant} lock @param {string} file @param {string} actual @param {number} [line] @returns {C.Violation} */
function invariantViolation(lock,file,actual,line) {
  return {code:'locked_invariant_conflict',file,target:lock.file,hub:lock.hub,key:lock.key,expected:lock.value,actual,
    ...(line ? {line} : {}),
    message:file+(line ? ':'+line : '')+': '+lock.key+' = '+actual+' conflicts with '+lock.value+' locked by '+lock.file};
}

// Pure planning step: compute every desired output projection from `.rules/` without touching disk.
/** @param {string} repoRoot @param {RuleChange|null} [change] @param {HarnessRegistry} [registry] @returns {C.Plan} */
function planProjections(repoRoot, change = null, registry = defaultHarnessRegistry) {
  const root = path.resolve(repoRoot);
  const { exists: configExists, config, needsMigration, errors: configErrors } = loadConfig(root, registry.ids);
  const lock = readHubLockAt(hubLockPath(root));
  const hubOrder = Array.isArray(lock?.resolvedOrder) && lock.resolvedOrder.length > 0
    ? lock.resolvedOrder
    : config.hubs.map((h) => h.name).filter(name => name !== undefined).filter(Boolean);
  const rules = loadCanonicalRules(root, change);
  const resolved = resolveValidRulesWithOverrides(rules, { hubOrder, lock, supported: registry.ids });
  const errors = [...configErrors, ...resolved.errors];
  const warnings = [...resolved.warnings];
  const validRules = resolved.validRules;
  /** @type {Map<string,C.Output>} */
  const projections = new Map(); // posix relPath -> { content, sourcePath, harness, mode }
  /** @type {Map<string,string[]>} */
  const ruleProjections = new Map(); // rule.relPath -> string[]

  for (const r of rules) ruleProjections.set(r.relPath, []);

  const enabled = config.harnesses;
  const alwaysRules = validRules
    .filter((r) => r.frontmatter.mode === 'always')
    .sort((a, b) => {
      const pa = a.frontmatter.priority ?? 50;
      const pb = b.frontmatter.priority ?? 50;
      if (pa !== pb) return pa - pb;
      if (a.layerRank !== b.layerRank) return a.layerRank - b.layerRank;
      return a.relPath.localeCompare(b.relPath);
    });

  const modularCodexRules = validRules
    .filter((r) => r.frontmatter.mode !== 'always' && ruleTargetsHarness(r, 'codex', enabled))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));

  // 1. AGENTS.md (consumed by Codex, Antigravity, and Claude via a relative import)
  const readers = ['claude', 'codex', 'antigravity'].filter((id) => enabled.includes(id));
  const sharedRules = alwaysRules.filter((rule) => {
    const targets = readers.filter((id) => ruleTargetsHarness(rule, id, enabled));
    if (targets.length === 0) return false;
    if (targets.length !== readers.length) {
      errors.push(`${rule.sourcePath}: AGENTS.md is shared by ${readers.join(', ')}. Use a native modular rule or target all shared readers.`);
      return false;
    }
    return true;
  });
  const agentsMdContent = renderAgentsMd(root, sharedRules, modularCodexRules, config);
  projections.set('AGENTS.md', {
    content: agentsMdContent,
    sourcePath: `${RULES_DIR_NAME}/`,
    harness: 'shared',
    mode: 'always',
  });
  for (const r of sharedRules) {
    ruleProjections.get(r.relPath)?.push('AGENTS.md');
  }

  registry.project({
    root, config, enabled, validRules, alwaysRules, sharedRules, projections, ruleProjections,
    generatedBanner, renderManagedBlock, errors, warnings,
    shimPath: CLAUDE_RULE_SHIM, shimImport: CLAUDE_RULE_IMPORT,
  });

  // 5. Canonical executable policies (.rules/policies/*.json & hub policies -> Codex .rules + Claude settings.json)
  const prevManifest = readManifest(root);
  const loadedPolicies = loadCanonicalPolicies({ scope: 'project', repoRoot: root });
  errors.push(...loadedPolicies.errors);
  warnings.push(...loadedPolicies.warnings);
  const policyPlan = planPolicyProjections({
    scope: 'project',
    root,
    enabled,
    policies: loadedPolicies.policies,
    prevManagedSettings: prevManifest.managedSettingsEntries,
  });
  errors.push(...policyPlan.errors);
  for (const [dest, entry] of policyPlan.projections.entries()) {
    projections.set(dest, entry);
  }

  return {
    configExists,
    needsMigration,
    config,
    lock,
    resolvedHubOrder: resolved.resolvedHubOrder,
    rules,
    validRules,
    policies: loadedPolicies.policies,
    managedSettingsEntries: policyPlan.nextManagedSettings,
    overrides: resolved.overrides,
    lockedViolations: resolved.lockedViolations,
    budgetByOrigin: resolved.budgetByOrigin,
    projections,
    ruleProjections,
    errors,
    warnings,
  };
}

/**
 * @typedef {{relPath: string, before: string | null, content: string | null}} CanonicalChange
 * @param {string} base
 * @param {CanonicalChange} change
 * @returns {void}
 */
function commitCanonicalChange(base, change, env = process.env) {
  const file = resolveInside(base, change.relPath);
  commitDurably(journalLocation(base, env), new Map([[file, change.content]]), new Map([[file, change.before]]));
  if (change.content === null) removeEmptyParentDirs(path.dirname(file), [base]);
}

/** @param {string} startDir @param {string[]} stopAtDirs @returns {void} */
function removeEmptyParentDirs(startDir, stopAtDirs) {
  const stopSet = new Set(stopAtDirs.map((d) => path.resolve(d)));
  let cur = path.resolve(startDir);
  while (!stopSet.has(cur)) {
    if (!fs.existsSync(cur)) break;
    const entries = fs.readdirSync(cur);
    if (entries.length > 0) break;
    fs.rmdirSync(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/** @typedef {{files: string[], claudeShim?: string}} ClaudeShimManifest */
/** @typedef {{rulesShim: boolean, rootShim: boolean, absorb?: boolean}} ClaudeShimTargets */

/**
 * Reject ambiguous destinations before writing any projection. A manifest or
 * generated banner alone cannot prove that a user left an old shim intact.
 * @param {string} root
 * @param {ClaudeShimManifest} previous
 * @param {ClaudeShimTargets} targets
 * @returns {string[]}
 */
function claudeShimConflicts(root, previous, { rulesShim, rootShim, absorb = false }) {
  const conflicts = [];
  const shims = new Map();
  const checkRules = rulesShim || previous.claudeShim === 'rules' || previous.files.includes(CLAUDE_RULE_SHIM);
  if (checkRules) {
    for (const parent of ['.claude', '.claude/rules']) {
      const stat = fs.lstatSync(path.join(root, parent), { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) {
        return [`${parent}: expected a directory for Claude project instructions`];
      }
    }
    shims.set(CLAUDE_RULE_SHIM, CLAUDE_RULE_IMPORT);
  }
  if ((rootShim || previous.files.includes('CLAUDE.md')) && (absorb || checkRules || !rootShim)) {
    shims.set('CLAUDE.md', '@AGENTS.md\n');
  }
  for (const [rel, expected] of shims) {
    const file = path.join(root, rel);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    // Legacy scoped rules may be larger than an import. Bound those by Claude's file limit.
    const legacyRule = rel === CLAUDE_RULE_SHIM && !rulesShim && previous.claudeShim !== 'rules';
    if (stat.isFile() && stat.nlink === 1 && stat.size <= (legacyRule ? 4 * 1024 * 1024 : 512)) {
      const content = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      if (content === expected) continue;
      if (legacyRule && content.startsWith('---\npaths:') &&
          content.includes(generatedBanner(`.rules/${path.basename(rel)}`))) continue;
    }
    conflicts.push(`${rel}: Claude instruction shim conflicts with existing work`);
  }
  return conflicts;
}

// Compile and write (or check) all projections for a repository.
/** @param {string} repoRoot @param {C.SyncOptions} [options] @returns {C.Sync} */
function applySync(repoRoot, { check = false, force = false } = {}) {
  const root = path.resolve(repoRoot);
  if (projectEnabled(root)) recoverFiles(journalLocation(rulesDir(root)), check);
  return synchronizeProject(root, planProjections(root), { check, force });
}

/** @param {string} root @param {C.Plan} plan @returns {C.Sync} */
function checkProjectPlan(root, plan) {
  recoverFiles(journalLocation(rulesDir(root)), true);
  return synchronizeProject(root, plan, { check: true });
}

/**
 * @template T
 * @param {ReadonlyMap<string,T>} projections
 * @param {string} dest
 * @returns {T}
 */
function plannedOutput(projections, dest) {
  const projection = projections.get(dest);
  if (projection === undefined) throw new Error('Missing planned projection: ' + dest);
  return projection;
}

/** @param {string} root @param {C.Plan} plan @param {C.SyncOptions} [options] @returns {C.Sync} */
function synchronizeProject(root, plan, { check = false, force = false, change = null } = {}) {

  if (!plan.configExists || (!plan.errors.length && !projectEnabled(root))) {
    return {
      ok: false,
      inSync: false,
      check,
      errors: [`Repository is not initialized (${RULES_DIR_NAME}/${CONFIG_FILE_NAME} missing or disabled). Run rulebook init first.`],
      warnings: plan.warnings,
      overrides: [],
      created: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  if (plan.errors.length > 0) {
    return {
      ok: false,
      inSync: false,
      check,
      errors: plan.errors,
      warnings: plan.warnings,
      overrides: plan.overrides,
      created: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  const prevManifest = readManifest(root);
  const prevSet = new Set(prevManifest.files);
  const desiredFiles = [...plan.projections.keys()].sort();
  const desiredSet = new Set(desiredFiles);
  /** @type {Map<string,string|null>} */
  const originals = new Map();

  /** @type {string[]} */
  const created = [];
  /** @type {string[]} */
  const updated = [];
  /** @type {string[]} */
  const unchanged = [];
  /** @type {string[]} */
  const pruned = [];
  /** @type {Map<string,string>} */
  const retired = new Map();
  const rulesShim = plan.config.claudeShim === 'rules' && plan.config.harnesses.includes('claude');
  const conflicts = claudeShimConflicts(root, prevManifest, { rulesShim, rootShim: desiredSet.has('CLAUDE.md') });
  if (conflicts.length) {
    return {
      ok: false, inSync: false, check, errors: conflicts, warnings: plan.warnings,
      overrides: plan.overrides, created, updated, unchanged, pruned, conflicts,
    };
  }

  for (const rel of desiredFiles) {
    const abs = resolveInside(root, rel);
    const nextContent = plannedOutput(plan.projections,rel).content;
    if (!fs.existsSync(abs)) {
      originals.set(abs, null);
      created.push(rel);
      continue;
    }
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() && !force) {
      conflicts.push(`${rel}: existing file is a symlink (refusing to overwrite without --force)`);
      continue;
    }
    const raw = fs.readFileSync(abs, 'utf8');
    originals.set(abs, raw);
    const existing = raw.replace(/\r\n/g, '\n');
    if (existing === nextContent.replace(/\r\n/g, '\n')) {
      unchanged.push(rel);
      continue;
    }
    if (!force && !isRulebookOwned(rel, existing, prevSet, plan.config, plan.projections.get(rel))) {
      conflicts.push(
        `${rel}: hand-authored file exists without rulebook ownership marker (run rulebook migrate first, or pass --force)`,
      );
      continue;
    }
    updated.push(rel);
  }

  for (const oldRel of prevManifest.files) {
    if (desiredSet.has(oldRel)) continue;
    if (oldRel === '.claude/settings.json') continue; // Never delete user's settings.json
    const abs = resolveInside(root, oldRel);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) continue;
    const existing = fs.readFileSync(abs, 'utf8');
    originals.set(abs, existing);
    if (oldRel === '.github/copilot-instructions.md') {
      const remaining = retireManagedBlock(existing);
      if (remaining !== null && remaining.length > 0) {
        retired.set(oldRel, remaining);
        updated.push(oldRel);
        continue;
      }
    }
    if (
      force ||
      existing.includes(GENERATED_PREFIX) ||
      existing.includes(POLICY_GENERATED_PREFIX) ||
      (oldRel === 'CLAUDE.md' && existing.trim() === '@AGENTS.md')
    ) {
      pruned.push(oldRel);
    }
  }

  const nextManifestObj = {
    version: 1,
    files: desiredFiles,
    ...(rulesShim ? { claudeShim: 'rules' } : {}),
    ...(plan.managedSettingsEntries && Object.keys(plan.managedSettingsEntries).length > 0
      ? { managedSettingsEntries: plan.managedSettingsEntries }
      : {}),
  };
  const nextManifestContent = `${JSON.stringify(nextManifestObj, null, 2)}\n`;
  const manifestFile = manifestPath(root);
  const manifestBefore = fs.existsSync(manifestFile) ? fs.readFileSync(manifestFile, 'utf8') : null;
  originals.set(manifestFile, manifestBefore);
  const manifestChanged = manifestBefore !== nextManifestContent;

  const hasChanges = created.length > 0 || updated.length > 0 || pruned.length > 0 || manifestChanged;

  if (conflicts.length > 0) {
    return {
      ok: false,
      inSync: false,
      check,
      errors: conflicts,
      warnings: plan.warnings,
      overrides: plan.overrides,
      created,
      updated,
      unchanged,
      pruned,
      conflicts,
    };
  }

  if (!check) {
    /** @type {Map<string,string|null>} */
    const desired = new Map();
    const base = rulesDir(root);
    if (change) {
      const file = resolveInside(base, change.relPath);
      originals.set(file, change.before);
      desired.set(file, change.content);
    }
    for (const dest of [...created, ...updated]) {
      desired.set(resolveInside(root, dest), retired.get(dest) ?? plannedOutput(plan.projections,dest).content);
    }
    for (const dest of pruned) desired.set(resolveInside(root, dest), null);
    if (manifestChanged) desired.set(manifestFile, nextManifestContent);
    commitDurably(journalLocation(base), desired, originals);
    const boundaries = [root, ...['.claude', '.agents', '.codex', '.cursor', '.github', '.windsurf'].map(d => path.join(root, d))];
    for (const dest of pruned) removeEmptyParentDirs(path.dirname(resolveInside(root, dest)), boundaries);
    if (change?.content === null) removeEmptyParentDirs(path.dirname(resolveInside(base, change.relPath)), [base]);
  }

  return {
    ok: check ? !hasChanges : true,
    inSync: !hasChanges,
    check,
    errors: [],
    warnings: plan.warnings,
    overrides: plan.overrides,
    created,
    updated,
    unchanged,
    pruned,
    conflicts,
  };
}

// Build a self-contained zero-dependency `.rules/sync.mjs` script by bundling the core pure ESM files.
/** @param {string} libDir @returns {string} */
function buildEmbeddedSyncScript(libDir) {
  const files = ['transaction.mjs', 'journal.mjs', 'governance.mjs', 'frontmatter.mjs', 'globs.mjs', 'config-decode.mjs', 'harness-homes.mjs', 'config.mjs', 'harness-registry.mjs', 'adapters.mjs', 'worktree-path.mjs', 'policy.mjs', 'compiler.mjs'];
  const header = [
    '#!/usr/bin/env node',
    `// rulebook-sync-version: ${PLUGIN_VERSION}`,
    '// Self-contained rulebook sync script (zero dependencies, Node 18+).',
    '// Usage: node .rules/sync.mjs [--check] [--force]',
    "import fs from 'node:fs';",
    "import { createHash, randomUUID } from 'node:crypto';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    '',
  ].join('\n');

  const chunks = files.map((file) => {
    const src = fs.readFileSync(path.join(libDir, file), 'utf8');
    return src
      .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
      .replace(/^export\s+(?=(const|let|var|function|async function|class)\b)/gm, '');
  });

  const footer = `
const args = new Set(process.argv.slice(2));
for (const arg of args) {
  if (arg === '--check' || arg === '--force') continue;
  console.error('Unsupported embedded sync argument: ' + arg +
    (arg === '--pull' ? '. Use rulebook hub sync to refresh subscriptions.' : '. Expected --check or --force.'));
  process.exit(1);
}
const check = args.has('--check');
const force = args.has('--force');
const repoRoot = resolveRepoRoot(process.cwd());
const result = applySync(repoRoot, { check, force });
if (result.warnings.length > 0) {
  for (const w of result.warnings) console.warn('WARN:', w);
}
if (!result.ok) {
  for (const e of result.errors) console.error('ERROR:', e);
  if (check && result.errors.length === 0) {
    console.error(
      'DRIFT: projections out of sync',
      JSON.stringify({ created: result.created, updated: result.updated, pruned: result.pruned }),
    );
  }
  process.exit(1);
}
console.log(
  JSON.stringify(
    { ok: result.ok, inSync: result.inSync, created: result.created, updated: result.updated, pruned: result.pruned },
    null,
    2,
  ),
);
`;

  return `${header}${chunks.join('\n\n')}\n${footer}`;
}

// Initialize `.rules/` in a repository with v3 config & starter core rule (if none exist), then sync.
/** @param {string} repoRoot @param {C.InitOptions} [options] @returns {C.Init} */
function initRepo(
  repoRoot,
  {
    harnesses = DEFAULT_CONFIG.harnesses,
    agentsMdMode = DEFAULT_CONFIG.agentsMdMode,
    claudeOnDemand = DEFAULT_CONFIG.claudeOnDemand,
    claudeManual = DEFAULT_CONFIG.claudeManual,
    codexIndex = DEFAULT_CONFIG.codexIndex,
    embedSync = false,
    force = false,
    dryRun = false,
    libDir = null,
  } = {},
) {
  const root = path.resolve(repoRoot);
  recoverFiles(journalLocation(rulesDir(root)), dryRun);
  const existingCfg = loadConfig(root);
  const now = new Date().toISOString();
  const cfg = normalizeConfig({
    ...(existingCfg.exists && !force ? existingCfg.config : {}),
    version: CONFIG_VERSION,
    initialized: true,
    initializedAt: existingCfg.exists && existingCfg.config.initializedAt ? existingCfg.config.initializedAt : now,
    pluginVersion: PLUGIN_VERSION,
    scope: 'project',
    harnesses: harnesses.filter((h) => VALID_HARNESSES.includes(h)),
    agentsMdMode,
    claudeOnDemand,
    claudeManual,
    codexIndex,
  });

  const baseDir = rulesDir(root);
  const cfgFile = configPath(root);
  const existingRules = loadCanonicalRules(root);
  const starterFile = path.join(baseDir, 'core.md');
  const shouldWriteStarter = existingRules.length === 0 && !fs.existsSync(starterFile);
  const embedTarget = path.join(baseDir, 'sync.mjs');

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      scope: 'project',
      repoRoot: root,
      config: cfg,
      wouldCreate: [
        ...(!fs.existsSync(cfgFile) || force ? [`${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`] : []),
        ...(shouldWriteStarter ? [`${RULES_DIR_NAME}/core.md`] : []),
        ...(embedSync ? [`${RULES_DIR_NAME}/sync.mjs`] : []),
      ],
      existingRuleCount: existingRules.length,
    };
  }

  fs.mkdirSync(baseDir, { recursive: true });
  ensureRulesGitignore(root);
  if (!fs.existsSync(cfgFile) || force) {
    fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  }

  if (shouldWriteStarter) {
    const starter = [
      '---',
      'description: "Core repository invariants, build/test commands, and conventions"',
      'mode: always',
      'priority: 10',
      '---',
      '',
      '# Project Rules',
      '',
      'Add repository-wide invariants, build/test commands, and architectural boundaries here.',
      'Keep `always` rules concise (under 200 lines / 24 KB total across `AGENTS.md`). Move file-specific constraints to `mode: glob` rules and multi-step procedures to skills.',
      '',
    ].join('\n');
    fs.writeFileSync(starterFile, starter, 'utf8');
  }

  if (embedSync && libDir) {
    const script = buildEmbeddedSyncScript(libDir);
    fs.writeFileSync(embedTarget, script, { encoding: 'utf8', mode: 0o755 });
  }

  const sync = applySync(root, { check: false, force });
  return {
    ok: sync.ok,
    dryRun: false,
    scope: 'project',
    repoRoot: root,
    config: cfg,
    createdStarter: shouldWriteStarter,
    embeddedSync: Boolean(embedSync && libDir),
    sync,
  };
}

/** @param {C.Upsert} input @param {string|null} before @param {string} sourcePath @returns {C.Draft} */
function prepareRuleDraft(input, before, sourcePath) {
  const { mode, description, paths, harnesses, priority, id, overrides, locked, lifecycle, body } = input;
  const cleanPaths = Array.isArray(paths)
    ? [...new Set(paths.map((p) => String(p).trim().replace(/^\.\//, '')).filter(Boolean))]
    : [];
  const cleanHarnesses = Array.isArray(harnesses) ? [...new Set(harnesses.map(String))] : [];

  /** @type {C.WritableFields} */
  const fmData = {};
  /** @type {import('./frontmatter-contracts.mjs').ParsedFields} */
  const previous = before === null ? {} : parseFrontmatter(before).data;
  const invariants = input.invariants ?? previous.invariants;
  if (Array.isArray(invariants)) {
    fmData['invariants'] = invariants.map(String);
    if (previous.invariants && locked === undefined && previous.locked === true) fmData.locked = true;
  }
  for (const field of LIFECYCLE_FIELDS) {
    const value = lifecycle?.[field] ?? previous[field];
    if (value === undefined) continue;
    if (typeof value === 'object' && value !== null) {
      const items = [];
      for (const item of value) {
        if (Array.isArray(item)) return {ok:false,errors:[sourcePath + ': invalid ' + field],warnings:[]};
        items.push(item);
      }
      fmData[field] = items;
    } else fmData[field] = value;
  }
  if (id !== undefined && id !== '') fmData.id = id;
  if (description !== undefined && description !== '') fmData.description = description;
  fmData.mode = mode;
  if (cleanPaths.length > 0) fmData.paths = cleanPaths;
  if (cleanHarnesses.length > 0) fmData.harnesses = cleanHarnesses;
  if (priority !== undefined && priority !== null) fmData.priority = priority;
  if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
  if (locked !== undefined) fmData.locked = Boolean(locked);

  const validation = validateRuleFrontmatter(fmData, sourcePath);
  const globErrors = [];
  if (mode === 'glob' && cleanPaths.length > 0) {
    const analysis = analyzeClaudePaths(cleanPaths);
    globErrors.push(...analysis.errors);
  }
  if (validation.errors.length > 0 || globErrors.length > 0) {
    return {
      ok: false,
      errors: [...validation.errors, ...globErrors],
      warnings: [...validation.warnings],
    };
  }

  const fm = serializeFrontmatter(fmData, {
    keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
    alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
  });
  const cleanBody = String(body ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  const content = `${fm}\n${cleanBody}\n`;
  return {ok:true,content,errors:[],warnings:[...validation.warnings]};
}

// Create or update a canonical rule under `.rules/` and immediately sync projections.
/** @param {string} repoRoot @param {C.Upsert} input @returns {C.Saved} */
function upsertRule(
  repoRoot,
  input,
) {
  const {name, sync = true, force = false} = input;
  const root = path.resolve(repoRoot);
  if (!projectEnabled(root)) return {ok:false,sourcePath:name,errors:['Project is not initialized or disabled'],warnings:[]};
  recoverFiles(journalLocation(rulesDir(root)));
  const relPath = normalizeRuleRelPath(name);
  const absPath = resolveInside(rulesDir(root), relPath);

  const before = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : null;
  const sourcePath = `${RULES_DIR_NAME}/${relPath}`;
  const draft = prepareRuleDraft(input, before, sourcePath);
  if (!draft.ok) return {...draft,sourcePath};
  const {content} = draft;
  const existed = before !== null;
  const change = { relPath, before, content };
  const syncResult = sync ? synchronizeProject(root, planProjections(root, change), { force, change }) : null;
  if (!sync) commitCanonicalChange(rulesDir(root), change);
  return {
    ok: syncResult ? syncResult.ok : true,
    action: existed ? 'updated' : 'created',
    relPath,
    absPath,
    sourcePath: `${RULES_DIR_NAME}/${relPath}`,
    warnings: [...draft.warnings, ...(syncResult?.warnings ?? [])],
    errors: syncResult?.errors ?? [],
    sync: syncResult,
  };
}

// Remove a canonical rule from `.rules/` and prune its generated projections via sync.
/** @param {string} repoRoot @param {string} name @param {C.EditOptions} [options] @returns {C.Removed} */
function removeRule(repoRoot, name, { sync = true } = {}) {
  const root = path.resolve(repoRoot);
  if (!projectEnabled(root)) return {ok:false,errors:['Project is not initialized or disabled']};
  recoverFiles(journalLocation(rulesDir(root)));
  const relPath = normalizeRuleRelPath(name);
  const absPath = resolveInside(rulesDir(root), relPath);

  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      errors: [`Rule "${RULES_DIR_NAME}/${relPath}" does not exist`],
    };
  }

  const change = { relPath, before: fs.readFileSync(absPath, 'utf8'), content: null };
  const syncResult = sync ? synchronizeProject(root, planProjections(root, change), { change }) : null;
  if (!sync) commitCanonicalChange(rulesDir(root), change);
  return {
    ok: syncResult ? syncResult.ok : true,
    removed: `${RULES_DIR_NAME}/${relPath}`,
    errors: syncResult?.errors ?? [],
    warnings: syncResult?.warnings ?? [],
    sync: syncResult,
  };
}


const args = new Set(process.argv.slice(2));
for (const arg of args) {
  if (arg === '--check' || arg === '--force') continue;
  console.error('Unsupported embedded sync argument: ' + arg +
    (arg === '--pull' ? '. Use rulebook hub sync to refresh subscriptions.' : '. Expected --check or --force.'));
  process.exit(1);
}
const check = args.has('--check');
const force = args.has('--force');
const repoRoot = resolveRepoRoot(process.cwd());
const result = applySync(repoRoot, { check, force });
if (result.warnings.length > 0) {
  for (const w of result.warnings) console.warn('WARN:', w);
}
if (!result.ok) {
  for (const e of result.errors) console.error('ERROR:', e);
  if (check && result.errors.length === 0) {
    console.error(
      'DRIFT: projections out of sync',
      JSON.stringify({ created: result.created, updated: result.updated, pruned: result.pruned }),
    );
  }
  process.exit(1);
}
console.log(
  JSON.stringify(
    { ok: result.ok, inSync: result.inSync, created: result.created, updated: result.updated, pruned: result.pruned },
    null,
    2,
  ),
);
