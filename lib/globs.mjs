// @ts-check
/** @import {BraceGroup, ExpansionLimits, Expansion, GlobDiagnostics, PathAnalysis, NormalizedGlob, AntigravityGlobs, GlobImportOptions, GlobInput, CanonicalPaths} from './glob-contracts.d.mts' */
// Glob validation, brace expansion (respecting Claude Code's DoS budget),
// and Antigravity glob normalization (`**/` prefixing, no braces, comma-string).

export const CLAUDE_BRACE_MAX_PATTERNS = 1000;
export const CLAUDE_BRACE_MAX_BYTES = 4 * 1024 * 1024;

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
export function validateGlobSyntax(pattern) {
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
export function expandBraces(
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
export function analyzeClaudePaths(paths) {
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
export function normalizeSingleAntigravityGlob(pattern) {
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
export function toAntigravityGlobs(paths) {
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
export function fromCommaGlobs(rawGlobs, { stripLeadingGlobstar = false } = {}) {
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
