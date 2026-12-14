# rulebook

A zero-dependency cross-harness rules, execution policy, and provider reference MCP server for **Claude Code**, **OpenAI Codex**, **Google Antigravity**, **Cursor**, **Windsurf**, and **GitHub Copilot**.

**Documentation:** [rulebook.helms.ai/docs](https://rulebook.helms.ai/docs) · [Knowledge Graph](https://rulebook.helms.ai/docs/graph) · [`/llms.txt`](https://rulebook.helms.ai/llms.txt)

Rulebook acts on a checkout after you initialize it. Opening a project, installing a plugin, or creating a Git worktree does not enroll it. Use `rulebook init` to enroll the current project. See [worktree enforcement](docs/reference/cli-and-mcp.md#worktree-enforcement) for the supported hooks and optional Worktrees adapter.

Author repository rules and command execution policies once in `.rules/` (project scope) or `~/.config/rulebook/rules/` (global scope), automatically and idempotently absorb existing per-harness files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules/`, `.codex/rules/*.rules`, and more) with timestamped backups, optionally share rules across **1-to-many inheriting hubs**, and integrate cleanly over the open **[Harness SPI](https://harness-spi.helms.ai)** IoC service registry (`harness-discovery@1` consumer + `policy-guard@1`, `rulebook-engine@0.1`, and `context-provider@1` provider).

## Why `.rules/` + Compiled Projections?

| Harness | Project Root / Global Root | Modular Folder | Key Constraints |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `CLAUDE.md` or an unconditional project rule / `~/.claude/CLAUDE.md` | `.claude/rules/**/*.md` / `~/.claude/rules/rulebook/` | Ignores `trigger`/`globs` (missing `paths:` = always-on); 1,000-pattern brace budget; `CLAUDE.local.md` suppresses bare `AGENTS.md` |
| **OpenAI Codex** | `AGENTS.md` / `~/.codex/AGENTS.md` | **None** (`.codex/rules/*.rules` is Starlark execpolicy only) | 32 KiB combined `project_doc_max_bytes` cap; raw verbatim injection (no frontmatter stripping, no `@` includes) |
| **Google Antigravity** | `AGENTS.md` / `~/.gemini/config/AGENTS.md` | `.agents/rules/*.md` / `~/.gemini/config/rules/rulebook--*.md` | Mandatory `trigger:` (`always_on` \| `model_decision` \| `glob` \| `manual`); `globs:` comma-string with no braces and `**/` prefix; 24 KB per-file cap; 20k-token aggregate always-on cap |

Because no harness auto-scans `.rules/` or `~/.config/rulebook/rules/`, rulebook projects each canonical mode cleanly with **zero double-loading**:

- `mode: always` -> `AGENTS.md` (Claude imports it from `CLAUDE.md` by default or [a project rule](docs/reference/canonical-schema.md#claude-project-instructions) with `"claudeShim": "rules"`), plus Cursor (`.cursor/rules/*.mdc`), Windsurf (`.windsurf/rules/*.md`), and GitHub Copilot (`.github/copilot-instructions.md` & `.github/instructions/*.instructions.md`) adapters when detected or configured.
- `mode: glob` -> `.claude/rules/<relPath>` (`paths:` YAML list) + flat `.agents/rules/<slug>.md` (`trigger: glob`, braces expanded, `**/` prefixed) + compact Codex index row in `AGENTS.md`.
- `mode: on-demand` -> flat `.agents/rules/<slug>.md` (`trigger: model_decision`) + `.claude/skills/rule-<slug>/SKILL.md` (`user-invocable: false`) + compact Codex index row in `AGENTS.md`.
- `mode: manual` -> flat `.agents/rules/<slug>.md` (`trigger: manual`) + `.claude/skills/rule-<slug>/SKILL.md` (`disable-model-invocation: true`) + compact Codex index row in `AGENTS.md`.
- **Canonical Execution Policies (`policies/*.json`)** -> compiled directly to Codex Starlark `.codex/rules/*.rules` (`prefix_rule(...)`) and evaluated live through the `policy-guard@1` Harness SPI contract.

## Idempotent Bootstrap, Absorption & Harness SPI IoC (v0.4)

- **Idempotent `bootstrap` / `adopt` / `absorb` / `restore`**: Safe to re-run manually or via session hooks (`hooks.json`). Always takes a timestamped backup under `~/.config/rulebook/backups/` before modifying any existing harness instruction or Starlark policy file; re-running when already converged is a zero-diff no-op.
- **Zero-Coupling Harness SPI Integration**: Consumes `harness-discovery@1` via 6-tier DI precedence (`~/.config/harness-spi/` with built-in zero-dependency fallback when no external provider is installed), subscribes to contract-scoped CloudEvents with self-echo suppression, and registers itself as `policy-guard@1`, `rulebook-engine@0.1`, and `context-provider@1` providers (`capabilities.json`). Inspect active bindings anytime with `node scripts/rulebook.mjs providers`.

## Optional Multi-Hub Layering & Hub Inheritance (Config v3)

Rulebook works standalone per project without any hub. For teams or multi-repo personal setups, compose rules across **1-to-many hubs** and **hub-to-hub inheritance chains** (e.g., `org-base` -> `plugins-hub` / `plugin-sites-hub` -> repo local overrides):

- **Hub repositories (`rulebook-hub.json` v2)** scaffold `rules/{global,stacks,workflows}/`, composable `packs/*.json` (supporting intra-hub `extends` and cross-hub `"<parent-hub>:<pack>"`), optional `extends` (parent hubs with transitive git remote auto-resolution), optional `requiredPacks` (always included whenever the hub is used), and an auto-maintained `README.md` catalog.
- **Cloneless multi-provider streaming (`lib/transports/`)**: browse, subscribe, sync, and publish rules + executable policies (`policies/*.json`) directly in memory **without `git clone`** across **GitHub** (`github:owner/repo`), **GitHub Gists** (`gist:<id>`), **GitLab** (`gitlab:group/repo`), **OpenSSH** (`ssh://host/path`), **Google Drive** (`gdrive:<id>` or shared link), **AWS S3** (`s3://bucket/key`), **Cloudflare R2** (`r2://bucket/key`), and **HTTPS** static archives/manifests (`rulebook hub transports`).
- **1-to-many subscriptions (`hubs: [...]`)** work in both project (`.rules/config.json` v3) and global (`~/.config/rulebook/config.json` v3) scopes. `hub_subscribe` upserts by hub name (preserving existing hubs), with ordering (`before` / `after` / `position` / `reorder`) and clean `unsubscribe`.
- **Origin-namespaced materialization & diamond deduplication**: pulled rules materialize under `.rules/hub/<origin-hub>/<relPath>` with SHA-256 locking and topological `resolvedOrder` in `hub-lock.json` v2 — keeping committed `.rules/config.json` portable and offline `.rules/sync.mjs` deterministic.
- **Layer precedence & strict policy locks**: `parent hub < child hub < later subscribed hub < repo local`. Generic filenames across hubs (like `global/core.md`) coexist cleanly unless rules share an explicit frontmatter `id:` or declare `overrides: "<hub>/<rel>"`. Base rules marked `locked: true` cannot be excluded or overridden downstream.
- **Provenance & migration**: `rulebook explain` / `rules_explain` traces the resolved hub DAG, override chain, and per-origin byte/line/token budgets. Upgrade legacy v1/v2 configs explicitly via `rulebook config migrate --apply` (or `rules_migrate_config`).

## Install

### Claude Code

```bash
/plugin install rulebook --marketplace Helms-AI/marketplace
```

Or via the CLI:

```bash
claude plugin marketplace add Helms-AI/marketplace
claude plugin install rulebook@helms-ai
```

### OpenAI Codex

```bash
codex plugin marketplace add https://github.com/Helms-AI/marketplace
# Then enable rulebook@helms-ai via /plugins
```

### Google Antigravity

Clone this repository (or copy `plugins/rulebook` from `Helms-AI/marketplace`) into `~/.gemini/config/plugins/rulebook`, or register it via `.agents/plugins.json`. Native `.antigravity-plugin/plugin.json` and `mcp_config.json` are included at the plugin root.

## Skills

- **`rulebook-init`** — Initialize canonical rules at project (`.rules/`) or global (`~/.config/rulebook/`) scope, with optional migration, hub subscription, and standalone `.rules/sync.mjs` (`--embed-sync`).
- **`rulebook-manage`** — Create, update, override hub rules, re-scope, or delete canonical rules grounded in provider docs and auto-sync projections.
- **`rulebook-sync`** — Compile projections (project or global), check drift (`--check`), pull hub updates, prune stale files, and inspect budgets.
- **`rulebook-audit`** — Static lint/budget/hub-freshness/hazard audit + semantic contradiction/bloat review.
- **`rulebook-optimize`** — Interactive wizard & automated optimizer across rules, storage, machine-tracked hubs, and executable policies (with backup-first Quick Wins and semantic polish).
- **`rulebook-dashboard`** — Open the interactive **Rulebook Network Dashboard** (`rulebook_open_dashboard` SEP-1865 MCP App side-pane / global view in Antigravity, `/rulebook` Mod pane in Claude Code, or `node scripts/rulebook.mjs dashboard` in any browser) visualizing your entire network of hubs, packs, inheritance chains, rules, policies, workspaces, and harness projections.
- **`rulebook-curator` (Agent)** — Specialist subagent (`agents/rulebook-curator.md` + `claude-agents/rulebook-curator.md`) for auditing, optimizing, and synchronizing Rulebook hubs and rules.
- **`rulebook-migrate`** — Preview and import existing `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.claude/rules/`, `.agents/rules/`, and `.cursor/rules/` into `.rules/` (leaving `.codex/rules/*.rules` untouched).
- **`rulebook-hub`** — Initialize a centralized rulebook hub in a user-selected repo, register/browse hubs & packs, store/promote rules (with auto-commit), subscribe projects or global scope, and pull updates.

## MCP Server (`rulebook`)

Zero external dependencies, launched over stdio (`node scripts/rulebook.mjs mcp`):

- **Resources (`17`, including `ui://rulebook/dashboard.html`)**: `rulebook://docs/index` and `rulebook://docs/{claude,codex,antigravity}/<topic>` backed by `references/`.
- **37 MCP Tools**:
  - **Dashboard tools**: `rulebook_open_dashboard`, `rulebook_dashboard_watch`.
  - **Reference tools**: `docs_list`, `docs_read`, `docs_search`, `docs_matrix`.
  - **Rule, provenance, bootstrap & migration tools** (project + global scopes): `rules_status`, `rules_init`, `rules_list`, `rules_read`, `rules_upsert`, `rules_remove`, `rules_sync`, `rules_audit`, `rules_simulate`, `rules_impact`, `rules_explain`, `rules_migrate`, `rules_migrate_config`, `rules_bootstrap`, `rules_adopt`, `rules_absorb`, `rules_restore`.
  - **Policy tools**: `policy_manage`.
  - **Multi-hub & inheritance tools**: `hub_init`, `hub_extend`, `hub_register`, `hub_browse`, `hub_store`, `hub_subscribe`, `hub_sync`.
  - **Optimization & wizard tools**: `optimize`, `optimize_rules`, `optimize_rule_storage`, `optimize_hubs`, `optimize_policies`, `optimize_apply`.

## CLI Usage

```bash
node scripts/rulebook.mjs status
node scripts/rulebook.mjs bootstrap --global
node scripts/rulebook.mjs adopt --global --dry-run
node scripts/rulebook.mjs providers
node scripts/rulebook.mjs init --embed-sync
node scripts/rulebook.mjs init --global
node scripts/rulebook.mjs hub init ~/GitHub/my-org/org-rules --name org-base --required-packs security
node scripts/rulebook.mjs hub init ~/GitHub/my-org/plugins-rules --name plugins-hub --extends org-base
node scripts/rulebook.mjs hub subscribe --hub plugins-hub --packs base
node scripts/rulebook.mjs hub subscribe --hub web-hub --packs cloudflare
node scripts/rulebook.mjs explain
node scripts/rulebook.mjs simulate --harness codex --file site/src/App.tsx
node scripts/rulebook.mjs impact --hub org-base
node scripts/rulebook.mjs config migrate --apply
node scripts/rulebook.mjs sync --check
node scripts/rulebook.mjs audit
node scripts/rulebook.mjs optimize
node scripts/rulebook.mjs optimize --directory ~/GitHub/my-org
node scripts/rulebook.mjs optimize apply --safe-only
```

## Development & Zero-Install Local Testing

Test and debug `rulebook` directly from your local git checkout without installing it:

```bash
# Run manifest parity checks, unit tests, strict plugin validation,
# live MCP smoke tests (verifying pluginRoot), and harness shadowing checks
npm run dev:check

# Claude Code (official --plugin-dir: overrides any installed copy, supports /reload-plugins)
npm run dev:claude -- --cwd /path/to/test-repo
# Or directly:
claude --plugin-dir /path/to/rulebook

# Google Antigravity
# - Inside this repo: auto-loads live via .agents/plugins.json (no install needed)
# - Across all other workspaces (live via ~/.gemini/config/plugins.json):
npm run dev:antigravity -- on
npm run dev:antigravity -- status
npm run dev:antigravity -- off

# OpenAI Codex (zero-install live MCP via -c mcp_servers + RULEBOOK_PLUGIN_ROOT)
npm run dev:codex -- --cwd /path/to/test-repo
# Full Codex plugin bundle test (.codex-plugin/ + skills/ staged cleanly without .git/):
npm run dev:codex -- --sync-plugin --cwd /path/to/test-repo
npm run dev:codex -- --clean-plugin
```

`rules_status` (MCP) and `node scripts/rulebook.mjs status` report `pluginRoot`, so you can confirm at any time inside a session that the live repository checkout is executing rather than a cached install.

Releases are vendored automatically into [Helms-AI/marketplace](https://github.com/Helms-AI/marketplace) via `.github/workflows/vendor.yml` whenever the version in `.claude-plugin/plugin.json` changes. `.agents/` and `tools/` are excluded from `vendor.json` so dev tooling never ships in the marketplace bundle.

## License

[MIT](LICENSE)
