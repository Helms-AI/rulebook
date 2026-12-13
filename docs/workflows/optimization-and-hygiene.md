---
type: Guide
title: Optimization, Machine Registry & Lifecycle Nudges
description: Automate Rulebook tidiness across rules, storage, centralized hubs, and executable policies using the non-project machine registry, multi-target optimization wizard, and delta-fingerprinted lifecycle nudges.
status: stable
tags: [optimize, wizard, hygiene, registry, hubs, storage, policies, nudges]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# Optimization, Machine Registry & Lifecycle Nudges

While `rules_audit` enforces correctness and hard provider limits, the **Optimization Suite** (`optimize`, `optimize_rules`, `optimize_rule_storage`, `optimize_hubs`, `optimize_policies`, `optimize_apply`, and the `rulebook-optimize` skill) continuously eliminates cross-scope double-loading, broken hub subscriptions, unfactored hub overlap, stale storage artifacts, and unguarded prose prohibitions.

## How optimization decisions work

Each optimizer command has a typed payload tied to its action kind. If an apply request includes an unknown action ID, Rulebook rejects the entire selection before writing files. Refresh the report and select current IDs. Rule formatting, pack cleanup and policy deduplication replace each file atomically.

The second argument to `optimizeAll` accepts per-call strategies for rules, storage, hubs and policies. Each strategy supplies a domain and an `analyze` method. The aggregator checks both the declared domain and the domain in the result. Unspecified domains keep their built-in strategies. Rule comparisons reuse token and shingle indexes within a single analysis.

Matching rule bodies can still have different triggers, harness lists or lifecycle metadata. Review those differences before removing a copy. Automatic section extraction is limited to simple always-on rules. Approved extractions check each source and reserve a new filename before writing. The shared rule and edits to the sources use one recovery journal. An interrupted write is rolled back on recovery unless a file changed independently. Review and resolve such conflicts before retrying.

## Non-Project Machine Registry (`~/.config/rulebook/registry.json`)

Rulebook automatically maintains a local, non-project machine registry at `~/.config/rulebook/registry.json` (respecting `RULEBOOK_HOME` and `XDG_CONFIG_HOME`) alongside `~/.config/rulebook/config.json`:

- **Tracked Workspaces (`workspaces`):** Automatically recorded whenever `bootstrap`, `init`, `sync`, `adopt`, `audit`, `status`, `hub subscribe`, or `optimize` runs on an initialized project.
- **Tracked Centralized Hubs (`hubs`):** Merged with `~/.config/rulebook/config.json` `hubs` and auto-recorded whenever hubs are initialized, registered, subscribed, or discovered—including reverse `subscribers[]` links back to local workspaces and `global`.
- **Zero-Scan Default Intelligence:** Running `rulebook optimize` (or MCP `optimize`) with no flags defaults to the current directory **and** automatically cross-references every hub and subscriber tracked on the machine without scanning your filesystem.

Each directory scan batches discoveries into one atomic registry replacement. Malformed entries are skipped individually. Refreshing a workspace removes its reverse links to disabled or removed subscriptions while retaining other subscribers. Logical names match case-insensitively and can select several workspaces with the same basename.

## Intelligent Target Selection (`cwd`, `--repo`, `--directory`)

Every `optimize` CLI command and `optimize*` MCP tool accepts composable target selectors:

```bash
# Default: inspect current workspace/hub + global scope + machine-tracked hubs
node scripts/rulebook.mjs optimize

# Target 1-to-many repositories by path OR logical name from registry.json
node scripts/rulebook.mjs optimize --repo rulebook --repo rulebook-global-hub

# Recursively discover all Rulebook projects & hubs under 1-to-many directories
node scripts/rulebook.mjs optimize --directory ~/GitHub/my-org --directory ~/work

# Focused domain analyzers
node scripts/rulebook.mjs optimize rules
node scripts/rulebook.mjs optimize storage --keep-backups 5 --max-age-days 30
node scripts/rulebook.mjs optimize hubs
node scripts/rulebook.mjs optimize policies

# Apply all low-risk Quick Wins (automatically backed up first via createBackupSnapshot)
node scripts/rulebook.mjs optimize apply --safe-only
```

Resolve a relative subscription path from the subscribing project. Relative directory and explicit hub selectors use the requested working directory. Home-relative paths use the selected user home.

## Domain Analyzers & Safe Auto-Fixes

The hub optimizer offers a pull when a completed freshness check finds pending changes. It leaves unresolved hubs and local conflicts for review. A successful pull removes the suggestion on the next scan.

Each domain returns a typed scorecard. Scores start at 100. Each error costs 18 points, each warning costs 8 and each informational action costs 3. Semantic review packets cost 4 points each up to a combined 18. Scores stop at zero. Grades A, B, C and D start at 92, 82, 70 and 55 respectively. Lower scores receive F.

| Domain | MCP Tool / CLI | Deterministic Checks & Auto-Fixes | Harness Semantic Review Packets |
| :--- | :--- | :--- | :--- |
| **Rules** | `optimize_rules` / `optimize rules` | Cross-scope (`global` ↔ `project`) & intra-scope exact duplicate rules, shared `# Heading` section double-loading, no-op local hub overrides, dead globs (`0` matching repo files), over-broad `**/*` globs, weak `on-demand` descriptions, and BOM/CRLF normalization | Near-duplicate consolidation (3-gram Jaccard similarity), cross-scope section deduplication, and splitting oversized `always` rules (>90 lines / >5 KB) into `mode: glob`, `mode: on-demand`, or Skills |
| **Storage** | `optimize_rule_storage` / `optimize storage` | Backup snapshot retention pruning (`backups/` & `.rules/.backups/`, preserving newest snapshots), orphaned remote hub clones (`cache/`), untracked `rules/hub/` remnants, stale `.manifest.json` / drift, outdated embedded `.rules/sync.mjs`, `.rules/.gitignore` repair, v1/v2 → v3 config migration, unmanaged native files, and `config.harnesses` vs `harness-discovery@1` alignment | Confirming whether newly detected machine harnesses should be added to committed project `.rules/config.json` |
| **Hubs** | `optimize_hubs` / `optimize hubs` | Pack names mistakenly placed in `include[]` instead of `packs[]` (auto-moved to `packs[]`), unknown pack/rule references with fuzzy hints, redundant `include[]` entries already covered by packs, upstream hub updates, pack duplicate/missing rule cleanup, orphan hub rules, and cross-repo shared local rules | Refactoring overlapping hubs with `hub_extend` inheritance (`extends`) and promoting duplicated local rules across ≥2 tracked repos via `hub_store` |
| **Policies** | `optimize_policies` / `optimize policies` | Duplicate rule entries inside `policies/*.json`, project rules redundant with global policies, contradictory decisions on identical patterns, and shadowed/unreachable command prefix rules (where a shorter stricter prefix always wins) | Graduating imperative CLI prohibitions in Markdown prose (e.g. ``Never run `git commit --no-verify` ``) into deterministic `policy-guard@1` / Codex Starlark rules via `policy_manage` |

Before suggesting removal of a local hub override, Rulebook compares the normalized text, mode, paths, harness selection, description, priority, explicit ID and lifecycle metadata. An override that changes any of those settings stays in place.

## Auto-Optimization vs. Structured Conflict Interviews (`questions[]`)

Rulebook enforces a strict two-mode optimization contract across both explicit `optimize*` runs and write-time MCP tools (`rules_upsert`, `hub_store`, `hub_subscribe`, `policy_manage`):

1. **Write-Time & Mechanical Auto-Optimization (Unconflicted):**
   - `rules_upsert` and `hub_store` automatically strip UTF-8 BOMs, normalize CRLF to LF, deduplicate `paths[]` / `harnesses[]`, and trim redundant leading `./` glob prefixes.
   - `hub_subscribe` automatically strips redundant `include[]` rules already covered by requested `packs[]`, and in project scope auto-moves pack names placed inside `include[]` into `packs[]`.
   - `policy_manage(action: "upsert")` automatically deduplicates identical `(kind, pattern/host, decision)` entries on write.
   - `optimize_apply(safe_only: true)` executes all unconflicted low-risk Quick Wins after taking a timestamped `createBackupSnapshot`.
2. **Structured User Interviews (`questions[]` & `optimizationQuestions[]`) When Conflicted:**
   - Whenever an optimization or write has multiple valid architectural directions (cross-scope `global` vs `project` duplicates, global hub pack scope ambiguity, cross-hub rule overlap needing `refactor_hub_inheritance`, intra-scope shared `#`/`##` sections across sibling files, newly detected SPI harnesses, or prose CLI prohibitions ready for `policy_manage`), Rulebook emits strongly typed `OptimizationQuestion` descriptors (`question`, `isMultiSelect`, and `(Recommended)`-first `options[]` mapped directly to `actionIds` or `toolCall`).
   - All Rulebook skills (`rulebook-optimize`, `rulebook-manage`, `rulebook-hub`) instruct harnesses to interview the user via `AskUserQuestion` / `ask_question` rather than guessing silently.
   - When `global` scope actively locks an identical SHA-256 `locked: true` hub rule across the machine, project hub subscriptions are permitted to `exclude` that duplicate rule without violating `locked_rule_excluded`.

## Interactive Harness Wizard (`rulebook-optimize`)

Invoke the `rulebook-optimize` skill in Claude Code, OpenAI Codex, or Google Antigravity to run a 4-step guided cleanup:

1. **Scorecard (`0–100`, Grade `A–F`):** Summarizes per-domain health and total reclaimable always-on tokens and bytes.
2. **Tier 1 (Quick Wins):** Low-risk deterministic fixes applied in one backed-up batch via `optimize_apply(safe_only: true)` (reversible anytime via `rules_restore`).
3. **Tier 2 & Tier 3 (Structural & Semantic Polish):** Walks through pre-filtered `semanticPackets` so the harness drafts targeted merges, hub inheritance updates, mode demotions, and executable policy graduations with your approval.
4. **Post-Apply Verification:** Runs `rules_audit` and reports the before → after scorecard delta.

## Intelligent Multi-Point Lifecycle Nudges

Rulebook surfaces concise, non-blocking optimization hints at every active lifecycle boundary, deduplicated by content fingerprint in `~/.config/rulebook/.nudge-state.json` so unchanged findings never spam sessions:

- **`SessionStart` Hook:** Checks dirty/staged git rule surfaces and high-signal optimization findings (7-day cooldown while the finding fingerprint is unchanged; immediate wakeup when rules become dirty or new issues appear).
- **`PostToolUse` File Edit Hook:** Triggers whenever `.rules/**`, `rulebook-hub.json`, `<hub>/{rules,packs}/**`, `~/.config/rulebook/**`, or native harness projections are edited, immediately flagging newly introduced duplicates, dead globs, or broken hub subscriptions.
- **`PostToolUse` Git Command Hook:** Emits an advisory hint on `git status`, `git add`, `git diff`, or `git commit` when rule or hub files are dirty or staged and carry unresolved optimization findings.
- **MCP Tool Piggyback Hints (`optimizationHints`):** Attached automatically to `rules_status`, `rules_upsert`, `rules_sync`, and `policy_manage` responses so MCP-only harnesses (such as Codex, Cursor, Copilot, and Windsurf) receive identical nudges.
- **Pre-Commit Advisory (`rulebook optimize --staged`):** Runs automatically inside pre-commit checks when `.rules/` files are staged.

Disable nudges globally by setting `"autoInit": { "optimizeHints": false }` in `~/.config/rulebook/config.json` or `RULEBOOK_NO_OPTIMIZE_HINTS=1` in CI.

## Related Documentation

- [CLI & MCP Reference](../reference/cli-and-mcp.md) — Complete schemas for `optimize`, `optimize_rules`, `optimize_rule_storage`, `optimize_hubs`, `optimize_policies`, and `optimize_apply`
- [Centralized Hubs & Packs](hub-and-packs.md) — Multi-hub composition, `extends` inheritance, and `hub_store` promotion
- [Projections, Budgets & CI](projections-and-ci.md) — Harness token/byte caps and static audit checks
- [Global Scope & Brownfield Migration](global-and-migration.md) — Global `~/.config/rulebook/` installation and native harness absorption
