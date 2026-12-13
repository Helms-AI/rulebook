---
type: Guide
title: Global Scope & Brownfield Migration
description: Manage user-level cross-harness rules under ~/.config/rulebook/ and safely import legacy AGENTS.md, CLAUDE.md, GEMINI.md, .claude/rules/, .agents/rules/, and .cursor/rules/ files.
status: stable
tags: [global, migration, brownfield, cursor, execpolicy]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# Global Scope & Brownfield Migration

Rulebook supports both **user-level global rules** applied across every repository on your machine and **brownfield migration** from legacy per-harness rule files into canonical `.rules/`.

## Legacy migration recovery

Applying a migration first recovers an interrupted import. Rulebook then journals the new configuration, canonical rules and any source deletions as one batch. If a source scheduled for deletion changes during the import, Rulebook keeps that edit and rolls back the batch. Projection sync follows as a separate transaction. Preview leaves pending recovery and workspace files untouched.

## Backup verification

Adoption keeps invalid or conflicting policy sources in place. Before restoring a snapshot, Rulebook checks every listed file against its recorded byte count and SHA-256 digest. A missing or altered file stops the whole restore before any destination changes. Restore the original backup contents or choose another complete snapshot before retrying.

Restores preserve bytes, including non-UTF-8 data. The recovery journal supports both earlier text transactions and binary restores interrupted by process termination.

## Global Scope (`~/.config/rulebook/`)

Global canonical rules live in `~/.config/rulebook/rules/` and canonical executable policies live in `~/.config/rulebook/policies/` (relocatable via `RULEBOOK_HOME`, or `$XDG_CONFIG_HOME/rulebook`), with timestamped backups stored in `~/.config/rulebook/backups/`.

Run `rulebook adopt --global` (dry-run preview) and `rulebook bootstrap --global` (idempotent apply) to back up existing global harness files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.codex/rules/*.rules`, Cursor/Copilot/Windsurf), consolidate them into canonical storage, register contract-scoped Harness SPI `harness-discovery@1` subscriptions and `policy-guard@1`, and project across every detected harness. Use `rulebook restore <backup-id> --global` to roll back cleanly at any time.

### Global Projection Targets

Rulebook respects each harness's environment override (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GEMINI_CONFIG_DIR`) and isolates generated modular rules from your unmanaged personal files:

| Harness | Global Root File (`always`) | Global Modular Rules (`glob`, `on-demand`, `manual`) |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/CLAUDE.md` | `~/.claude/rules/rulebook/<relPath>` (`glob`); `~/.claude/skills/rule-<slug>/SKILL.md` (`on-demand` / `manual`) |
| **OpenAI Codex** | `~/.codex/AGENTS.md` (with `## Modular Rules Index`) | Indexed rows pointing to `~/.config/rulebook/rules/<relPath>` (never writes `.md` to `~/.codex/rules/`) |
| **Google Antigravity** | `~/.gemini/config/AGENTS.md` | Flat `~/.gemini/config/rules/rulebook--<slug>.md` (`trigger: glob \| model_decision \| manual`) |

### Global Safety Defaults

- **Default `rootFileMode: "managed-section"`:** Global root files are updated only inside `<!-- rulebook:begin -->` … `<!-- rulebook:end -->` so existing personal notes in `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or `~/.gemini/config/AGENTS.md` are never clobbered.
- **Root files are never pruned:** Even if all global rules are removed, `syncGlobal` never deletes global root instruction files.
- **Keep global `always` rules concise:** Antigravity shares its 20,000-token aggregate always-on budget between global and project rules.

### Global CLI & MCP Commands

Every rule and hub sync command accepts `--global` (CLI) or `scope: "global"` (MCP):

```bash
node scripts/rulebook.mjs init --global
node scripts/rulebook.mjs upsert personal-style --global --mode always --body "# Personal Defaults\n\nPrefer concise diffs."
node scripts/rulebook.mjs hub subscribe --global --hub personal --packs base
node scripts/rulebook.mjs sync --global --check
node scripts/rulebook.mjs audit --global
```

`auditGlobalRepo` validates global budgets (`budgetByOrigin`), multi-hub inheritance & policy locks, drift, unmanaged `~/.gemini/config/rules/*.md` missing valid `trigger:`, and stray `.md` files placed inside `~/.codex/rules/`.

## Config v1/v2 to v3 Migration (`rules_migrate_config`)

Rulebook v0.3.0 upgrades project (`.rules/config.json`) and global (`~/.config/rulebook/config.json`) schemas to **version 3** with ordered `hubs: [...]` arrays and **lockfile v2** (`hub-lock.json`). Legacy v1/v2 configs fail validation with `config_migration_required` until explicitly migrated:

```bash
# Preview project or global v3 config migration (read-only)
node scripts/rulebook.mjs config migrate --repo .
node scripts/rulebook.mjs config migrate --global

# Apply migration (converts singular hub -> hubs[], hubLocalPath -> hubLocalPaths, hub-lock.json v1 -> v2)
node scripts/rulebook.mjs config migrate --repo . --apply
node scripts/rulebook.mjs config migrate --global --apply
```

When converting a v1 lock, Rulebook matches the named hub to its subscription. If the lock has no hub name, Rulebook uses the legacy singular subscription or the only subscription in the list. With multiple candidates, it leaves the association unspecified.

Rulebook validates known configuration fields before planning a migration. A project migration commits the configuration, local path map, ignore entries and lockfile in one recoverable batch. Global migration groups its configuration and lockfile. Malformed local overrides or locks are left unchanged with a warning. After an interrupted write, previews report a pending transaction. Run the same apply command again to restore the original files before retrying. Recovery stops if it detects a conflicting edit. See [sync recovery](projections-and-ci.md#applying-a-change).

After migrating a repository that uses an embedded `.rules/sync.mjs`, re-run `node scripts/rulebook.mjs init --repo . --embed-sync` (or regenerate `.rules/sync.mjs`) and `node .rules/sync.mjs --check` so CI uses the v3 offline compiler.

## Brownfield Migration (`rules_migrate`)

When adopting Rulebook in an existing repository, always **preview first** (`dry_run: true`, default in both CLI and MCP) before writing:

```bash
# Dry-run preview (read-only)
node scripts/rulebook.mjs migrate --repo .

# Execute migration, compile projections, and optionally remove legacy files
node scripts/rulebook.mjs migrate --repo . --apply
node scripts/rulebook.mjs migrate --repo . --apply --remove-legacy
```

### Source Mapping Rules

`scanLegacyRules` in `lib/migrator.mjs` discovers and converts legacy rule files without clobbering existing `.rules/*.md` targets:

| Legacy Source | Mapped Canonical Mode | Target & Notes |
| :--- | :--- | :--- |
| `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `GEMINI.md` | `always` | First root file becomes `.rules/core.md` (`priority: 10`), additional root files map to `claude-core.md` / `gemini-core.md` (`priority: 20/25/30`); skips symlinks, `@AGENTS.md` shims, and already-managed files |
| `.claude/rules/**/*.md` | `glob` (if `paths:` present) else `always` | Preserves relative subpath under `.rules/`; removes superseded unmanaged source file on apply |
| `.agents/rules/**/*.md` | `glob` (`trigger: glob`), `on-demand` (`model_decision`), `manual` (`manual`), else `always` | Converts comma-separated `globs:` (stripping redundant leading `**/` on multi-segment paths); removes superseded source file on apply |
| `.cursor/rules/**/*.mdc` | `always` (`alwaysApply: true`), `glob` (if `globs:` present), `on-demand` (if `description:` present), else `manual` | Converted to `.rules/<slug>.md`; original `.mdc` removed only if `--remove-legacy` / `remove_legacy: true` is passed |

### Files Explicitly Preserved Untouched

`rules_migrate` **never** converts or deletes:

- `CLAUDE.local.md` — Personal gitignored Claude Code instructions.
- `.codex/rules/*.rules` — Codex Starlark execution policy files (`prefix_rule`, `network_rule`, `host_executable`), which are deterministic security policy rather than Markdown prompt rules.

## Related Documentation

- [Quickstart](../getting-started/quickstart.md) — Installing Rulebook and running your first init or migrate
- [Rulebook Overview](../getting-started/overview.md) — Project-scope projection matrix and architecture
- [Canonical Schema & Frontmatter](../reference/canonical-schema.md) — Global config JSON structure and frontmatter fields
- [Centralized Hubs & Packs](hub-and-packs.md) — Connecting global or project scope to a shared hub
- [Projections, Budgets & CI](projections-and-ci.md) — `managed-section` blocks, budgets, and static audit checks
- [CLI & MCP Reference](../reference/cli-and-mcp.md) — `rules_init`, `rules_migrate`, `rules_audit`, and environment variables

## Automatic bootstrap

Automatic initialization checks workspace exclusions and the organization of the origin remote. A different remote does not supply a missing origin URL. Existing installations can absorb direct edits in both scopes. A failed optional provider registration does not prevent other providers or the project from initializing.
