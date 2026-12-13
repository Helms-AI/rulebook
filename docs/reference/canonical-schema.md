---
type: Specification
title: Canonical Schema & Frontmatter
description: Authoritative specification for .rules/*.md YAML frontmatter, .rules/config.json v3, global ~/.config/rulebook/config.json v3, hub-lock.json v2, rulebook-hub.json v2, slug flattening, and cross-harness glob normalization.
status: stable
tags: [schema, frontmatter, config, globs, specification]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# Canonical Schema & Frontmatter

Every canonical rule is a UTF-8 Markdown file (without BOM) stored under `.rules/**/*.md` (project scope) or `~/.config/rulebook/rules/**/*.md` (global scope). Root `README.md` and dotfiles/dot-directories inside `.rules/` are ignored during rule discovery.

## Shared project instructions

Project `AGENTS.md` is shared by enabled Claude, Codex and Antigravity readers. An `always` rule targeting only an extra adapter such as Copilot stays out of that file. When the target list includes some but not all enabled shared readers, compilation reports an error. Use a native modular rule or select all shared readers. Global instruction files have independent targets.

Managed sections preserve text outside their markers. Repair incomplete or repeated markers before syncing. Removing the last managed Copilot rule retains surrounding notes. Synchronized rule edits and removals check the proposed rule set and projection conflicts before writing. With `--no-sync`, you are responsible for checking the complete set after editing.

## Canonical Rule Frontmatter (`lib/frontmatter.mjs`)

Parsing returns a Markdown document with unvalidated YAML fields and line diagnostics. Check both the parser errors and the canonical validation result before using the fields as rule metadata. Rulebook enforces a strict allowlist of 17 YAML frontmatter keys (`ALLOWED_RULE_KEYS`). Unknown keys fail validation and block `sync`.

| Key | Type | Required | Constraints & Behavior |
| :--- | :--- | :--- | :--- |
| `mode` | `string` | **Yes** | One of `"always"`, `"glob"`, `"on-demand"`, `"manual"` |
| `description` | `string` | Required for `on-demand` & `manual`; recommended for `glob` | Used in Antigravity `description:`, Claude skill `description:`, and Codex `## Modular Rules Index` |
| `paths` | `string[]` | **Required for `mode: glob`** | Non-empty list of repo-relative glob patterns (ignored with a warning on other modes) |
| `id` | `string` | Optional | Matches `/^[a-z0-9][a-z0-9._-]*$/`; overrides the path-derived flat slug and enables explicit cross-layer replacement |
| `harnesses` | `string[]` | Optional | Non-empty subset of `["claude", "codex", "antigravity", "cursor", "copilot", "windsurf"]`; defaults to all enabled harnesses in config |
| `priority` | `integer` | Optional | Sort order for `mode: always` rules in `AGENTS.md` (default `50`, ascending; tie-broken alphabetically by `relPath`) |
| `overrides` | `string` | Optional | Target hub rule replaced by this higher-precedence rule: `"hub/<hub>/<relPath>"` (repo local or later hub) or `"<parent-hub>/<relPath>"` (child hub shorthand) |
| `locked` | `boolean` | Optional | Policy lock (default `false`); blocks downstream child hubs and repositories from excluding (`locked_rule_excluded`), overriding (`locked_rule_override_attempt`), or locally modifying (`locked_rule_tampered`) the rule |

### Lifecycle and relationships

All eight fields are optional. The same names are accepted by `rules_upsert` and `hub_store`. In the CLI use `upsert` or `hub store` with the flags below. Existing metadata survives edits that omit these fields. To remove a field, edit the canonical file and synchronize.

| Frontmatter | CLI flag | Meaning |
| --- | --- | --- |
| `owner` | `--owner` | Person or team responsible for reviews |
| `rationale` | `--rationale` | Reason for the rule |
| `status` | `--status` | `active` or `deprecated` |
| `review_after` | `--review-after` | Review date, YYYY-MM-DD in UTC |
| `expires_at` | `--expires-at` | Expiration date, YYYY-MM-DD in UTC |
| `requires` | `--requires` | IDs that must be present in the resolved scope |
| `conflicts_with` | `--conflicts-with` | IDs that cannot coexist in the resolved scope |
| `supersedes` | `--supersedes` | Older IDs that should be reviewed if still active |

Use arrays for IDs in Markdown and MCP, or comma-separated IDs in CLI flags. Relationships use the explicit ID or flattened slug. The compiler checks the active set after hub overrides, separately for each scope, before harness filtering. Missing dependencies, cycles and declared conflicts prevent sync. Relationships do not change trigger modes or automatically load a dependency. An overdue review, expiration, deprecation or still-active superseded rule raises a warning and keeps the rule in effect. Use explicit hub overrides for replacement.

Refresh any older embedded compiler with `init --embed-sync` before adding these fields.

### Example Canonical Rule

```markdown
---
id: frontend-react
description: "React component authoring and accessibility standards"
mode: glob
paths:
  - "src/web/**/*.{ts,tsx}"
harnesses:
  - claude
  - codex
  - antigravity
---

# React Components

Use semantic landmarks and design-system tokens instead of hardcoded colors.
```

### Slug Flattening (`slugFromRelPath`)

Because Antigravity scans `.agents/rules/` only 1 level deep (and Claude skills require flat directory names), nested canonical paths are flattened deterministically with `--` separators when `id` is omitted:

- `.rules/frontend/react.md` -> slug `frontend--react` -> `.agents/rules/frontend--react.md` and `.claude/skills/rule-frontend--react/SKILL.md`
- `.rules/hub/rulebook-global-hub/stacks/plugin-authoring.md` -> slug `hub--rulebook-global-hub--stacks--plugin-authoring`

Duplicate slugs within local rules (or within non-overridden hub rules) are rejected during planning.

## Glob Validation & Antigravity Normalization (`lib/globs.mjs`)

The standalone and plugin engines share the same strictly checked glob implementation. Expansion limits count UTF-8 bytes and preserve the original pattern on overflow.

Write standard repo-relative globs in `paths:` (e.g. `src/api/**/*.{ts,tsx}`):

- **Syntax validation:** Unclosed `[` brackets and unmatched `{` / `}` braces produce errors (escape literal `[` as `\[`); leading `./` and Windows backslashes produce warnings.
- **Claude Code brace budget:** All `{a,b}` brace groups across a rule's `paths:` share a hard limit of **`1,000` expanded patterns** and **`4 MiB`** (`4,194,304` bytes). Exceeding this limit fails `upsert` / `sync` / `audit` because Claude leaves over-budget braces literal.
- **Antigravity translation (`toAntigravityGlobs`):** Automatically expands `{a,b}` brace groups into separate comma-separated entries, strips leading `./`, prefixes workspace-relative paths containing `/` with `**/` (Antigravity matches against absolute paths and bare filenames), warns when normalizing root-anchored `/...` Claude globs, and deduplicates preserving order into a single double-quoted `globs: "..."` string.

## Executable policy documents

Rulebook validates each JSON document in `.rules/policies/` and the global policies directory before loading it. A policy has a lowercase `id` and a nonempty `rules` array. The four supported rule kinds are `command`, `network`, `host_executable` and `file_write`. Optional command samples in `match` and `not_match` accept arrays of command strings or argument vectors. Rulebook reports malformed fields alongside valid sibling policies.

Policy writes replace a single file atomically. Claude settings merges preserve existing user-owned permissions, including entries identical to a requested permission. Invalid permissions stop the merge. File evaluations rank the built-in `forbidden` decision alongside `deny`, above `prompt` and `allow`.

## Project Configuration (`.rules/config.json` v3)

Rulebook v0.3.0 makes a clean break to **config v3** (`"version": 3` with an ordered `"hubs": [...]` array). Legacy v1/v2 configs or singular `"hub"` fields are rejected with `config_migration_required` — upgrade explicitly with `node scripts/rulebook.mjs config migrate --apply` (or MCP `rules_migrate_config`).

```json
{
  "version": 3,
  "initialized": true,
  "scope": "project",
  "harnesses": ["claude", "codex", "antigravity"],
  "agentsMdMode": "generated",
  "claudeShim": "root",
  "claudeOnDemand": "skill",
  "claudeManual": "skill",
  "codexIndex": true,
  "budgets": {
    "agentsMdMaxBytes": 24000,
    "codexCombinedMaxBytes": 32768,
    "claudeRecommendedLines": 200,
    "antigravityRuleMaxBytes": 24000,
    "antigravityAlwaysMaxTokens": 20000
  },
  "hubs": [
    {
      "enabled": true,
      "name": "rulebook-global-hub",
      "remote": "https://github.com/ryanhelms/rulebook-global-hub.git",
      "packs": ["plugin-full"],
      "include": [],
      "exclude": []
    }
  ]
}
```

### Claude project instructions

With the Claude harness enabled, `claudeShim` selects where Rulebook imports the shared `AGENTS.md`. Only project configuration accepts this option.

| Value | Generated file | Import |
| --- | --- | --- |
| `"root"` (default) | `CLAUDE.md` | `@AGENTS.md` |
| `"rules"` | `.claude/rules/rulebook-agent-instructions.md` | `@../../AGENTS.md` |

Plugin authors can set `"claudeShim": "rules"` in `.rules/config.json` to keep project instructions out of the plugin root. The generated rule has no `paths` filter. Keep it in the repository alongside the other projections and leave it out of the shipped plugin.

Use Rulebook 0.8.0 or later for every writer. To replace an older embedded compiler, run the following commands in the plugin repository with `RULEBOOK_DIR` set to the Rulebook checkout or installation directory.

```sh
node "$RULEBOOK_DIR/scripts/rulebook.mjs" init --repo . --embed-sync
node .rules/sync.mjs --check
claude plugin validate --strict .
```

Sync prunes the previous import only if it was tracked and is still intact. Migration stops on local edits, linked paths or a conflicting scoped rule, even with `--force`. Review any untracked root `CLAUDE.md` separately. Existing `.claude/CLAUDE.md` notes, scoped rules and skills stay in place. To switch back, set `"claudeShim": "root"` and run `node .rules/sync.mjs`.

If someone edits a generated import, `rulebook absorb` stops before writing canonical rules. This also applies while switching destinations or disabling Claude. Copy the intended instructions into a canonical rule, restore the original import and rerun sync.

### Supporting Files Under `.rules/`

| File | Committed? | Purpose |
| :--- | :--- | :--- |
| `.rules/config.json` | Yes | Portable project v3 config (`version: 3`; ordered `hubs[]` array where each entry carries `enabled`, `name`, optional `remote`, optional relative `path`, optional `ref`, `packs`, `include`, `exclude`) |
| `.rules/.manifest.json` | Yes | Deterministic list of rulebook-owned projection paths used for safe orphan pruning |
| `.rules/hub-lock.json` | Yes (when using hubs) | Lockfile v2 (`version: 2`) recording `resolvedOrder` (topological hub layer order for offline `.rules/sync.mjs`), per-hub `hubs.<name>` (`remote`, `ref`, `commit`, `pulledAt`, `requiredPacks`, `extendedBy`), and per-file `files.<relPath>` (`originHub`, `source`, `sha256`, `locked`) |
| `.rules/sync.mjs` | Optional (`--embed-sync`) | Self-contained zero-dependency Node 18+ sync/check script bundled from `frontmatter.mjs`, `globs.mjs`, `config.mjs`, and `compiler.mjs`; reads `hub-lock.json` v2 offline to enforce precedence and policy locks |
| `.rules/.gitignore` | Yes | Ensures `local.json` is never committed |
| `.rules/local.json` | **No (gitignored)** | Machine-local checkout overrides under `hubLocalPaths` (`{ "<hub-name>": "/abs/path" }`) |

## Hub Manifest (`rulebook-hub.json` v2)

The public `rulebook-global-hub` has no parent hubs or mandatory packs. The following example shows how a separate team hub can specify both in `rulebook-hub.json`.

```json
{
  "version": 2,
  "name": "team-plugin-hub",
  "description": "Shared standards for plugin repositories and docs portals",
  "defaultPacks": ["plugin-core"],
  "requiredPacks": ["security-baseline"],
  "extends": [
    {
      "name": "org-base-hub",
      "remote": "https://github.com/example-org/org-base-hub.git",
      "packs": ["base"]
    }
  ]
}
```

- `extends`: ordered array of parent hub descriptors (`name`, optional `remote` for transitive auto-resolution, optional relative `path`, optional `ref`, optional `packs`/`include`/`exclude`).
- `requiredPacks`: pack names always included whenever this hub is subscribed directly or inherited transitively (cannot be opted out).
- Pack manifests (`packs/<name>.json`) also support cross-hub `extends` entries formatted as `"<parent-hub>:<pack>"`.

## Global Configuration (`~/.config/rulebook/config.json` v3)

```json
{
  "version": 3,
  "initialized": true,
  "defaultHarnesses": ["claude", "codex", "antigravity"],
  "global": {
    "installed": true,
    "harnesses": ["claude", "codex", "antigravity"],
    "rootFileMode": "managed-section",
    "claudeOnDemand": "skill",
    "claudeManual": "skill",
    "codexIndex": true,
    "budgets": {
      "agentsMdMaxBytes": 24000,
      "codexCombinedMaxBytes": 32768,
      "claudeRecommendedLines": 200,
      "antigravityRuleMaxBytes": 24000,
      "antigravityAlwaysMaxTokens": 20000
    },
    "hubs": [
      {
        "enabled": true,
        "name": "personal-hub",
        "packs": ["base"],
        "include": [],
        "exclude": []
      }
    ]
  },
  "hubs": {
    "rulebook-global-hub": {
      "path": "/Users/you/GitHub/ryanhelms/rulebook-global-hub",
      "remote": "https://github.com/ryanhelms/rulebook-global-hub.git",
      "defaultBranch": "main"
    }
  },
  "defaultHub": "rulebook-global-hub"
}
```

## Related Documentation

- [Rulebook Overview](../getting-started/overview.md) — How canonical modes project into each harness
- [Quickstart](../getting-started/quickstart.md) — Authoring and syncing your first rule
- [Centralized Hubs & Packs](../workflows/hub-and-packs.md) — Hub layout, pack inheritance, lockfiles, and `overrides`
- [Projections, Budgets & CI](../workflows/projections-and-ci.md) — Budget thresholds and audit finding codes
- [Global Scope & Brownfield Migration](../workflows/global-and-migration.md) — Global paths and legacy frontmatter migration
- [Local Development & Zero-Install Testing](../workflows/local-development.md) — Testing schema changes locally
- [CLI & MCP Reference](cli-and-mcp.md) — Every CLI flag and MCP tool schema
