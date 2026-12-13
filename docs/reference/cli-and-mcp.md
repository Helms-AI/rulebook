---
type: Reference
title: CLI & MCP Reference
description: Complete catalog of Rulebook's 37 zero-dependency stdio MCP tools, 17 MCP resources (including the SEP-1865 Network Dashboard UI), CLI commands, and environment variables.
status: stable
tags: [reference, cli, mcp, tools, resources, dashboard, mcp-apps, sse, env, spi, policies, optimize]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# CLI & MCP Reference

Rulebook exposes both a **CLI** (`node scripts/rulebook.mjs <command>`) and a zero-dependency **stdio JSON-RPC 2.0 MCP server** (`node scripts/rulebook.mjs mcp [--no-hot-reload]`, supporting MCP protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`, with a 2 MiB max frame size and built-in zero-drop hot-reload supervision via `lib/hot-reload.mjs`).

Most `rules_*` and `hub_subscribe` / `hub_sync` tools accept `scope: "project" | "global"` (default `"project"`) and optional `repo_path` (CLI equivalents: `--global` or `--repo <dir>`).

## Input validation

Explicit policy guard order uses the first occurrence of each provider ID. The environment order takes priority over workspace and user orders. Eligible providers outside the explicit list follow in discovery order.

Each MCP command uses its advertised input schema for handler types and validation. Missing required arguments, wrong value types and unsupported enum values return JSON-RPC error `-32602`. The MCP server validates policy entries before calling the handler. Use `tools/list` to check which inputs each tool accepts.

CLI and MCP commands share an option filter that preserves explicit false, zero and empty values while omitting absent fields. Policy imports validate the entire recognized Starlark input before saving. Incomplete strings, lists or calls, missing separators and repeated keyword arguments stop the import and leave the previous policy unchanged. JSON policy files supply policy fields only. The command determines the destination and environment.

CLI switches can precede positional arguments. Set a switch explicitly with `=true`, `=false`, `=1` or `=0`. Options that require a value reject missing values. Use `--` to end option parsing. Optimization accepts repeated repository selectors. Other commands take a single `--repo`.

The dashboard reports UTF-8 bytes for planned project `AGENTS.md` content and actual file sizes for local policy documents. Standalone `POST /api/action` accepts `sync` or `optimize_safe` in the JSON `action` field. Invalid actions return HTTP 400 before any mutation.

## Provider Reference Tools (4)

| MCP Tool | CLI Command | Key Arguments & Behavior |
| :--- | :--- | :--- |
| `docs_list` | `docs list [--provider <p>]` | List bundled official provider reference docs; optional `provider` filter (`claude`, `codex`, `antigravity`, `cross-provider`) |
| `docs_read` | `docs read [--uri <u> \| --provider <p> --topic <t>]` | Read one bundled reference doc in full (with official source URLs) by `uri` or `provider` + `topic` |
| `docs_search` | `docs search <query> [--provider <p>] [--limit <n>]` | Keyword/tag search across all 16 bundled docs (`limit` default `6`, max `20`) |
| `docs_matrix` | `docs matrix [<topic>]` | Return targeted cross-provider authoring guidance for `always`, `glob`, `on-demand`, `manual`, `monorepo`, `symlinks`, `budgets`, `execpolicy`, `plugins`, `global`, `hub`, or `all` (default). The CLI also accepts `overview` for all topics. |

## Bundled MCP Resources (17)

Served via `resources/list` and `resources/read`:

- **SEP-1865 MCP App UI (1):** `ui://rulebook/dashboard.html` (`mimeType: text/html;profile=mcp-app`) — Interactive Rulebook Network Dashboard (`assets/dashboard.html`), drawn in the Helms design system. Both `resources/list` and `resources/read` return `_meta.ui` with `prefersBorder: false` and `csp.resourceDomains: ["https://fonts.googleapis.com", "https://fonts.gstatic.com"]`, so the host iframe may load Geist, Geist Mono and Space Grotesk. If the host blocks those origins, the studio falls back to system fonts.
- **Cross-provider (1):** `rulebook://docs/index`
- **Claude Code (5):** `rulebook://docs/claude/{rules-discovery,modular-rules,imports-and-symlinks,budgets-and-auditing,plugins}`
- **OpenAI Codex (5):** `rulebook://docs/codex/{agents-md,modular-and-skills,execpolicy-rules,budgets-and-limits,plugins}`
- **Google Antigravity (5):** `rulebook://docs/antigravity/{rules-discovery,modular-rules,manifests-and-includes,budgets-and-limits,plugins}`

## Rule, Provenance, Bootstrap, Policy & Migration Tools (18)

| MCP Tool | CLI Command | Key Arguments & Behavior |
| :--- | :--- | :--- |
| `rules_bootstrap` | `bootstrap [--global \| --repo <dir>] [--personal-remote <url>] [--personal-hub <name>] [--personal-packs <a,b>] [--auto] [--dry-run]` | Idempotently initialize/absorb global & project rules using any Harness SPI `harness-discovery@1` provider (or built-in fallback), optionally onboard a dedicated personal GitHub rules/policies repo globally via `personal_remote`, and register `policy-guard@1` |
| `rules_adopt` | `adopt [--global \| --repo <dir>] [--apply]` | Idempotently discover, backup, deduplicate, and consolidate unmanaged native harness instructions, modular rules, and `.codex/rules/*.rules` policies |
| `rules_absorb` | `absorb [--global \| --repo <dir>] [--from-spi-event] [--dry-run]` | Auto-absorb direct native harness edits back into canonical rules/policies, notify the user, re-project all active harnesses, and refuse tampered `locked: true` hub rules |
| `rules_restore` | `restore [<backup-id>] [--global \| --repo <dir>]` | List timestamped pre-adoption/pre-absorption backup snapshots or restore a snapshot back to its original native paths |
| `policy_manage` | `policy <list\|upsert\|remove\|import\|check> [--global \| --repo <dir>]` | Manage canonical executable security policies (`.rules/policies/*.json`), import Starlark `.rules`, compile across Codex/Claude/hooks, and evaluate commands or URLs |
| `rules_status` | `status [--repo <dir>]` | Inspect `pluginVersion`, `pluginRoot`, project + global initialization/sync/multi-hub state, `budgetByOrigin`, and registered hubs |
| `rules_init` | `init [--global \| --repo <dir>] [--harnesses ...] [--agents-md-mode generated\|managed-section] [--embed-sync] [--dry-run] [--force]` | Initialize `.rules/` (project, v3) or `~/.config/rulebook/` (global, v3), write starter `core.md` if empty, optionally embed `.rules/sync.mjs`, and compile projections |
| `rules_list` | `list [--global \| --repo <dir>]` | List all canonical rules (local + pulled hub) with `mode`, `description`, `paths`, `overrides`, `harnesses`, `priority`, metrics, and projected targets |
| `rules_read` | `read <name> [--global \| --repo <dir>]` | Read one canonical rule (by name or relative path, e.g. `api`, `frontend/react.md`, `hub/<hub>/<rel>`) plus exact compiled projection previews |
| `rules_upsert` | `upsert <name> --mode <mode> [--description ...] [--path <glob>...] [--overrides <hub/rel>] [--locked] [--harness <h>...] [--priority <n>] [--id <slug>] [--body <text> \| --body-stdin] [--no-sync] [--force]` | Validate frontmatter & Claude brace budgets, write canonical rule, auto-sync projections, and return current `budgets` + `auditFindings` (MCP) |
| `rules_remove` | `remove <name> [--global \| --repo <dir>] [--no-sync]` | Delete a canonical rule and prune its generated harness projections |
| `rules_sync` | `sync [--global \| --repo <dir>] [--check] [--force]` (alias: `check`) | Compile projections from canonical rules or verify zero drift (`check: true`), enforcing hub layer order and strict `locked: true` policy locks |
| `rules_audit` | `audit [--global \| --repo <dir>]` | Run deterministic cross-harness validation (budgets + `budgetByOrigin`, frontmatter, globs/braces, drift, v3 config migration, policy lock violations, hub DAG cycles/ref conflicts/freshness/absolute-path leaks, `CLAUDE.local.md`, `.codex/rules/*.md`, unmanaged `.agents/rules/`, symlinks) |
| `rules_simulate` | `simulate --harness <id> [--file <path>...] [--task <text>] [--rule <slug>] [--global]` | Estimate rule applicability. Pass MCP arrays `files` and `requested` and optional string `task`. |
| `rules_impact` | `impact --hub <name> [--rule <slug-or-path>] [--repo <dir>]` | Find consumers of a hub rule from local snapshots. MCP arguments are `hub`, optional `rule` and `repo_path`. |
| `rules_explain` | `explain [--global \| --repo <dir>] [--rule <filter>]` | Inspect effective rules, resolved multi-hub inheritance DAG & topological layer order, override provenance chain, policy lock violations, and per-origin `budgetByOrigin` breakdown |
| `rules_migrate_config` | `config migrate [--global \| --repo <dir>] [--apply]` | Preview (`dry_run: true`, default) or migrate legacy v1/v2 `config.json` (singular `hub` -> `hubs[]`), `.rules/local.json` (`hubLocalPath` -> `hubLocalPaths`), and `hub-lock.json` (v1 -> v2) to v3 |
| `rules_migrate` | `migrate [--repo <dir>] [--apply] [--remove-legacy] [--harnesses ...]` | Preview (`dry_run: true`, default) or import `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `GEMINI.md`, `.claude/rules/`, `.agents/rules/`, and `.cursor/rules/*.mdc` into `.rules/` while preserving `CLAUDE.local.md` and `.codex/rules/*.rules` |

The `rules_upsert` and `hub_store` tools also accept [lifecycle and relationship fields](canonical-schema.md#lifecycle-and-relationships).

## Previewing rule changes

Run `node scripts/rulebook.mjs simulate --harness codex --file site/src/App.tsx --task "Update the dashboard"` from a checkout. Paths are relative to the repository. The simulator reads the current compilation plan. It reports unsupported destinations, explicit requests, overrides and matches against canonical paths. On-demand rules with a shared keyword are candidates. A harness may make a different selection. The estimate counts matched body bytes only, excluding indexes, headers, candidates and any other scope. Use `audit` for projection budgets.

Run `node scripts/rulebook.mjs impact --hub rulebook-global-hub --rule global/security-no-secrets` to inspect local copies. The report covers the current or specified repository, registered projects and installed global scope. It shows replacements and destinations for each matching copy. Unreadable workspaces produce errors. A missing rule in local snapshots does not establish that there are no remote subscribers. Neither command fetches updates or writes projections.

## Centralized Hub Tools (7)

| MCP Tool | CLI Command | Key Arguments & Behavior |
| :--- | :--- | :--- |
| `hub_init` | `hub init <dir> ...` / `hub export-personal [<dir> \| --remote <uri>] [--transport <id>]` | Scaffold `rulebook-hub.json` v2, `rules/`, `policies/`, `packs/`, and `README.md` (or export personal `~/.config/rulebook/{rules,policies}` locally or directly to a cloneless remote like `github:owner/repo` / `gist:<id>` / `ssh://...` / `gdrive:<id>` / `s3://...` / `r2://...` when `from_global: true`) |
| `hub_extend` | `hub extend [--hub <n> \| --hub-path <dir>] --parent <p> [--remote <url>] [--parent-path <rel>] [--ref <ref>] [--packs <a,b>] [--include <r>...] [--exclude <r>...] [--remove] [--required-packs <a,b>] [--no-commit]` | MCP `action: "add" \| "remove" \| "set-required-packs"` to manage hub-to-hub `extends` inheritance and `requiredPacks` in `rulebook-hub.json` (locally or via cloneless stream write) |
| `hub_register` | `hub list` / `hub transports` / `hub register [--name <n>] [--hub-path <dir>] [--remote <uri>] [--transport <id>] [--set-default]` / `hub unregister <name>` | MCP `action: "list" \| "register" \| "unregister" \| "transports"` to manage registered hubs in `~/.config/rulebook/config.json` and inspect supported cloneless streaming transports |
| `hub_browse` | `hub browse` / `hub search <query>` / `hub read <rule-path>` (each accepts `[--hub <n>] [--hub-path <dir>] [--remote <uri>] [--transport <id>] [--ref <ref>] [--fetch]`) | MCP `action: "catalog" \| "search" \| "read"` to inspect hub packs, search rules, or read one hub rule directly in memory without cloning |
| `hub_store` | `hub store [<name>] [--remote <uri>] ...` / `hub store-policy [<policy.json>] [--remote <uri>] [--from-policy <id>] [--global] [--pack <p>] [--locked]` | Store or promote a Markdown rule (`from_repo_rule`) OR an executable security policy (`policy_id` / `from_policy_id` + `policy_rules`) into a local or cloneless remote hub, updating `packs/<pack>.json` and `README.md` |
| `hub_subscribe` | `hub subscribe [--global \| --repo <dir>] [--hub <n>] [--hub-path <dir>] [--remote <uri>] [--transport <id>] [--packs a,b] [--include <r>...] [--exclude <r>...] [--ref <ref>] [--replace] [--before <h> \| --after <h> \| --position <n>] [--no-pull] [--force] [--fetch]` / `hub unsubscribe <name>` / `hub reorder <h1,h2,...>` | MCP `action: "subscribe" \| "unsubscribe" \| "reorder"` to manage 1-to-many ordered hub subscriptions (streaming remote hubs directly into `.rules/hub/<origin-hub>/` without local git clones), write `hub-lock.json` v2, and sync projections |
| `hub_sync` | `hub sync\|check [--global \| --repo <dir>] [--check] [--fetch] [--force]` / `hub push [--hub <n>] [--dry-run]` | Resolve the multi-hub + inheritance DAG, materialize subscribed `rules/` and `policies/` into `hub/<origin-hub>/` with SHA-256 tamper protection, compile projections, or push committed local hub updates to GitHub (`push: true`) |

## Optimization, Visual Network Dashboard & Harness Wizard Tools (8)

| MCP Tool | CLI Command | Key Arguments & Behavior |
| :--- | :--- | :--- |
| `rulebook_open_dashboard` | `dashboard [--port <n>] [--tab network\|hubs\|rules\|workspaces] [--hub <name>] [--no-open] [--json]` | Open the interactive **Rulebook Network Dashboard** (`ui://rulebook/dashboard.html` SEP-1865 MCP App in Antigravity side-pane & **Plugins > Rulebook** sidebar, plus live local `http://127.0.0.1` browser view with automatic `GET /api/events` SSE streaming for Claude Code, Codex, and CLI) visualizing all hubs, packs, inheritance edges, canonical rules, executable policies, workspaces, and harness projections |
| `rulebook_dashboard_watch` | *(SEP-1865 app-only)* | App-only (`visibility: ["app"]`) OS `fs.watch` live-update stream for the embedded SEP-1865 Studio (`since_revision`, `timeout_ms`); wakes automatically with a fresh snapshot whenever any Rulebook config, hub, pack, rule, policy, or projection file changes on disk. An outstanding watch completes even when the caller finishes writing to stdin. |
| `optimize` | `optimize [--global] [--repo <r>...] [--directory <d>...] [--hub <h>...] [--staged] [--check]` | Unified wizard analyzer across `rules`, `storage`, `hubs`, and `policies`; automatically consults `~/.config/rulebook/registry.json`, defaults to `cwd`, supports 1..N `repos` (paths or logical names) and recursive `directories`, and returns a 0–100 scorecard, token/byte savings, Quick Wins, structural choices, and semantic review packets |
| `optimize_rules` | `optimize rules [--global] [--repo <r>...] [--directory <d>...]` | Detect cross-scope (`global` ↔ `project`) & intra-scope exact duplicates, shared `# Heading` section double-loading, near-duplicates, no-op hub overrides, dead/over-broad globs, oversized `always` rules, weak `on-demand` descriptions, and BOM/CRLF drift |
| `optimize_rule_storage` | `optimize storage [--global] [--repo <r>...] [--directory <d>...] [--keep-backups <n>] [--max-age-days <d>]` | Prune old backup snapshots, orphaned remote git hub clones (`cache/`), untracked `rules/hub/` files, stale `.manifest.json` entries, outdated embedded `.rules/sync.mjs`, incomplete `.rules/.gitignore`, legacy v1/v2 configs, unmanaged native files, and `config.harnesses` vs `harness-discovery@1` drift |
| `optimize_hubs` | `optimize hubs [--global] [--repo <r>...] [--directory <d>...] [--hub <h>...]` | Detect pack names placed in `include[]` instead of `packs[]`, broken pack/rule refs, redundant includes, cross-hub rule duplication without `extends` inheritance, orphan hub rules, pack hygiene issues, upstream updates, and multi-repo local rule → hub promotion candidates |
| `optimize_policies` | `optimize policies [--global] [--repo <r>...] [--directory <d>...]` | Detect duplicate/contradictory/shadowed `prefix_rule` patterns across global & project `policies/*.json` and imperative CLI prohibitions in Markdown rules ready to graduate into deterministic `policy-guard@1` enforcement |
| `optimize_apply` | `optimize apply [--safe-only \| --action <id>...] [--domain <d>...] [--dry-run]` | Snapshot touched files via `createBackupSnapshot`, execute selected deterministic actions (or all low-risk Quick Wins with `safe_only: true`), re-sync projections, verify with `rules_audit`, and return before/after scorecard deltas |

## Standalone Embedded Script, Claude Code Mod & Dev Scripts

- **Claude Code Mod (`hooks/register.tsx`):** Slash commands `/rulebook`, `/rb-sync`, `/rb-optimize [--apply]`, and `/rb-dashboard`, interactive four-view terminal/desktop `Pane` (`01 // topology`, `02 // hubs`, `03 // rules`, `04 // scopes`; summary strip `hubs: N · packs: N · rules: N · policies: N · hygiene: N/100`; buttons `Sync projections`, `Refresh`, `Open topology in browser`, and `Apply N quick wins` when any are ready), `AbovePrompt` quick-win band, and sandbox-safe `Bash` policy guard (`npm run test:claude`).
- **Specialist Subagent (`rulebook-curator`):** Shipped for both Antigravity (`agents/rulebook-curator.md`) and Claude Code (`claude-agents/rulebook-curator.md`).
- **Embedded CI sync:** `node .rules/sync.mjs [--check] [--force]` (written by `init --embed-sync`; zero dependencies, Node 18+). Unknown flags fail before writing. Refresh subscriptions with `node scripts/rulebook.mjs hub sync` from the checkout. The embedded compiler reads the local snapshot only.
- **Zero-install local dev:** `npm run dev:check`, `npm run dev:claude`, `npm run dev:codex`, `npm run dev:antigravity` (implemented in `tools/dev.mjs`). See [Local Development & Zero-Install Testing](../workflows/local-development.md).

## Environment Variables

| Variable | Purpose |
| :--- | :--- |
| `RULEBOOK_HOME` | Override global rulebook home directory (takes precedence over `XDG_CONFIG_HOME/rulebook` and `~/.config/rulebook`) |
| `XDG_CONFIG_HOME` | Base config directory when `RULEBOOK_HOME` is unset (`$XDG_CONFIG_HOME/rulebook`) |
| `RULEBOOK_PLUGIN_ROOT` | Explicit absolute path to the Rulebook plugin root used by `.mcp.json`'s inline launcher |
| `CLAUDE_CONFIG_DIR` | Override Claude Code global directory (default `~/.claude`) |
| `CODEX_HOME` | Override OpenAI Codex global directory (default `~/.codex`) |
| `GEMINI_CONFIG_DIR` | Override Google Antigravity global directory (default `~/.gemini/config`) |
| `RULEBOOK_NO_OPTIMIZE_HINTS` | Set to `1` to suppress lifecycle optimization nudges in hooks, MCP responses, and pre-commit |
| `RULEBOOK_NO_HOT_RELOAD` | Set to `1` (or pass `--no-hot-reload`) to bypass the built-in zero-drop `mcp` / `dashboard` hot-reload supervisor and run in a single worker process |
| `RULEBOOK_HUB_TRANSPORT` | Optional default hub transport override (`auto` \| `stream` \| `github` \| `gist` \| `gitlab` \| `ssh` \| `gdrive` \| `s3` \| `r2` \| `https` \| `git`) |
| `RULEBOOK_GITHUB_TOKEN` | Token for cloneless GitHub / Gist streaming (falls back to `GITHUB_TOKEN`, `GH_TOKEN`, `gh auth token`, `git credential fill`, or anonymous `codeload`) |
| `RULEBOOK_GITLAB_TOKEN` | Token for cloneless GitLab streaming (falls back to `GITLAB_TOKEN`, `GL_TOKEN`, or `git credential fill`) |
| `RULEBOOK_GDRIVE_TOKEN` | OAuth Bearer token for Google Drive v3 folder/file streaming & writes (falls back to `GOOGLE_OAUTH_ACCESS_TOKEN`, `GOOGLE_API_KEY`, `gcloud auth`, or zero-auth shared archive links) |
| `AWS_ACCESS_KEY_ID` / `R2_ACCESS_KEY_ID` | SigV4 credentials for `s3://` and Cloudflare `r2://` (`R2_ACCOUNT_ID`) cloneless streaming |

## Related Documentation

- [Rulebook Overview](../getting-started/overview.md) — Architecture and projection matrix
- [Quickstart](../getting-started/quickstart.md) — Step-by-step installation and usage examples
- [Canonical Schema & Frontmatter](canonical-schema.md) — Complete frontmatter and JSON config schemas
- [Centralized Hubs & Packs](../workflows/hub-and-packs.md) — Hub workflows, pack inheritance, and overrides
- [Optimization, Machine Registry & Lifecycle Nudges](../workflows/optimization-and-hygiene.md) — Multi-target optimization wizard, safe auto-fixes, and dirty/staged rule nudges
- [Projections, Budgets & CI](../workflows/projections-and-ci.md) — Budget limits and static audit hazard codes
- [Global Scope & Brownfield Migration](../workflows/global-and-migration.md) — Global projections and legacy import mapping
- [Local Development & Zero-Install Testing](../workflows/local-development.md) — Live dev harness and pre-commit checks
