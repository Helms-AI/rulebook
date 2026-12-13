---
name: rulebook-hub
description: Initialize, register, extend, browse, store/promote rules into, subscribe 1-to-many hubs, and sync centralized rulebook hub repositories (including hub inheritance, cross-hub packs, and policy locks) across project and global scopes.
---

# Manage Centralized Rulebook Hubs (`rulebook-hub`)

Use this skill when the user wants centralized multi-repo rule sharing via dedicated hub git repositories, multi-hub layering (`hubs: [...]`), or hub-to-hub inheritance (`extends` in `rulebook-hub.json`).

## Workflows

### 1. Initialize a New Centralized Hub Repository
1. Ask the user for the target repository directory (e.g., `~/GitHub/<org>/org-rules`), optional logical hub `name`, optional `remote`, optional parent `extends` hubs, and optional `required_packs`.
2. Call `hub_init` with `hub_path`, `name`, `remote`, `extends`, `required_packs`, `git_init: true`, `commit: true` (auto-commits locally by default; never auto-pushes), and `register: true`.
3. Report the created `rulebook-hub.json` (v2), `rules/`, `packs/base.json`, `README.md`, local commit hash, and global registration in `~/.config/rulebook/config.json`.

### 2. Configure Hub Inheritance & Required Packs (`hub_extend`)
- To make a specialized hub (e.g., `plugins-hub`) inherit from a base hub (e.g., `org-base`), call `hub_extend` with `action: "add"`, `hub_name` (or `hub_path`), `parent_name`, optional `parent_remote` (for transitive remote auto-resolution), `parent_ref`, and `packs` (omit `packs` to inherit parent `defaultPacks`).
- To remove a parent hub: `hub_extend(action: "remove", hub_name, parent_name)`.
- To set mandatory packs always pulled whenever a hub is used: `hub_extend(action: "set-required-packs", hub_name, required_packs: ["security"])`.

### 3. Register, Browse, Search, or Read Hub Rules (Cloneless Streaming Supported)
- Remote hubs stream directly into memory **without `git clone`** across 8 URI schemes: `github:owner/repo[@ref][#subpath]` (`https://github.com/...`), `gist:<gistId>`, `gitlab:group/repo`, `ssh://[user@]host[:port]/path`, `gdrive:<folder-or-file-id>` (`https://drive.google.com/...`), `s3://bucket/key`, `r2://bucket/key`, and `https://.../hub.tar.gz|.zip|rulebook-hub.json`. Inspect supported transports anytime via `hub_register(action: "transports")`.
- Call `hub_register` with `action: "register"` / `"list"` / `"unregister"` / `"transports"`.
- Call `hub_browse` with `action: "catalog"` (shows `extends`, `requiredPacks`, and cross-hub packs), `"search"` + `query`, or `"read"` + `rule_path` (passing `hub_remote` to browse any remote hub directly in memory without cloning).

### 4. Store or Promote Rules & Executable Policies (or Cloneless Personal Global Setup)
1. **Markdown rules**: consult `docs_matrix` for `mode`, then call `hub_store` (`locked: true` for base invariants, `overrides: "<parent-hub>/<relPath>"` in child hubs, `pack` + `pack_extends`, `from_repo_rule` + `link_local: true`, or `hub_remote` for cloneless remote commits).
2. **Executable security policies (`policies/*.json`)**: call `hub_store` with `policy_id` + `policy_rules` (or promote an existing policy via `from_policy_id` + `from_scope` + `link_local: true`) and `pack` so `hub_sync` distributes deterministic `PreToolUse` / Codex Starlark policies across teammates or machines.
3. **Dedicated Single-User Personal Hub (Cloneless or Local)**: call `hub_init(from_global: true, remote: "github:<user>/personal-rulebook-hub", name: "<user>-personal")` (or `gist:<id>`, `ssh://...`, `gdrive:<id>`, `s3://...`, `r2://...`, or a local `hub_path`) to export `~/.config/rulebook/{rules,policies}` and link `global.hubs[]` with zero local clone required; onboard new machines in one call via `rules_bootstrap(scope: "global", personal_remote: "github:<user>/personal-rulebook-hub")`.

### 5. Subscribe 1-to-Many Hubs (Project or Global Scope)
- Call `hub_subscribe(action: "subscribe", scope, hub_name, packs, include, exclude)` — **upserts by hub name** by default without disturbing other subscribed hubs.
- Control sibling layer precedence (later overrides earlier): pass `before`, `after`, `position`, or `action: "reorder"` with `order: [...]`, or `replace: true` to replace the entire `hubs[]` list.
- Remove a hub cleanly (and prune its materialized files): `hub_subscribe(action: "unsubscribe", scope, hub_name)`.
- Rules materialize by originating hub under `hub/<origin-hub>/<relPath>` (deduplicating diamonds) with `resolvedOrder` pinned in `hub-lock.json` v2.

### 6. Pull, Explain Provenance, Auto-Optimize & Migrate v2 Configs
- Pull/check all direct and transitive hubs: `hub_sync(scope, check: true|false, fetch: true)`.
- Inspect resolved DAG, effective rules, override chains, and per-hub budget breakdown: `rules_explain(scope, rule?)`.
- When `hub_subscribe` or `optimize_hubs` returns `optimizationQuestions` / `questions` (such as cross-hub rule duplication ready for `refactor_hub_inheritance`, global pack scope conflicts, or cross-scope duplicates), **interview the user** via `AskUserQuestion` / `ask_question` and execute the chosen `optimize_apply(action_ids: [...])` or `toolCall`.
- Upgrade legacy v1/v2 configs (`.rules/config.json` / `~/.config/rulebook/config.json`) to config v3 (`hubs: [...]`) and `hub-lock.json` v2: preview via `rules_migrate_config(scope, dry_run: true)` then apply with `dry_run: false`.

### 7. Keep Subscribers Up To Date After a Hub Change

- A hub write made with `hub_store`, `hub_extend`, `hub_sync` push, or `hub_init(from_global: true)` starts delivery to every subscribing GitHub repository by itself. The tool result reports it under `fanout`.
- To preview or run a delivery by hand, call `hub_fanout` with `action: "run"`. It defaults to `dry_run: true`; pass `dry_run: false` only when the user asks to deliver. `action: "subscribers"` lists the repositories and `action: "runs"` lists recent deliveries.
- Delivery commits to each repository's default branch, or opens a pull request and merges it as soon as the repository allows. It writes nothing to a repository whose files do not change.
- When a tool result carries `hubNotices`, pass each line on to the user once.

### 8. Check Hub Settings Against the Streaming Standard

- Streaming is the only enabled hub source. A `hub_path`, a `.rules/local.json` binding, or `transport: "git"` is refused or ignored.
- Call `hub_doctor` to report a repository's non-standard hub settings (`all: true` for every registered repository). Pass `fix: true` to remove the ones that are safe to remove, and tell the user which findings still need a person.
