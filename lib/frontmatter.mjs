// @ts-check
/** @import {YamlValue, ParsedFields, MarkdownDocument, QuoteOptions, SerializeOptions, SerializedFields, Scalar} from './frontmatter-contracts.mjs' */
/** @import {RuleChecks} from './governance-contracts.mts' */
// Zero-dependency strict YAML frontmatter parser and serializer for rulebook.

import { LIFECYCLE_FIELDS, validateLifecycle } from './governance.mjs';

export const VALID_MODES = ['always', 'glob', 'on-demand', 'manual'];
export const CORE_HARNESSES = ['claude', 'codex', 'antigravity'];
export const VALID_HARNESSES = ['claude', 'codex', 'antigravity', 'cursor', 'copilot', 'windsurf'];
export const ALLOWED_RULE_KEYS = new Set([
  'id',
  'description',
  'mode',
  'paths',
  'harnesses',
  'priority',
  'overrides',
  'locked',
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
export function parseFrontmatter(input) {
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
    const rawLine = String(fmLines[i]);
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
export function quoteYamlString(value, { alwaysQuote = false } = {}) {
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
export function serializeFrontmatter(data, { keyOrder = [], alwaysQuoteKeys = new Set() } = {}) {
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
export function validateRuleFrontmatter(data, relPath = '<rule>', supported = VALID_HARNESSES) {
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

  if (data.locked !== undefined && typeof data.locked !== 'boolean') {
    errors.push(`${relPath}: "locked" must be a boolean (true or false)`);
  }

  return { errors, warnings };
}
