---
type: Playbook
title: Local Development & Zero-Install Testing
description: Test, validate, and debug Rulebook directly from a local git checkout across Claude Code, OpenAI Codex, and Google Antigravity without installing a cached copy.
status: stable
tags: [development, testing, mcp, hot-reload, packaging, pre-commit, hooks, website]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# Local Development & Zero-Install Testing

## Typed regression tests

Use Node 24 and run `npm ci` in the repository root for development. Run `npm run build:runtime` to compile the typed analysis module to ESM for environments without native TypeScript support. Vendoring, strict checks, typed tests and coverage build the runtime and its declarations automatically. Only the simulation entry point needs compilation. Node 24 can run the source directly. Run `npm run typecheck` for strict checking of all TypeScript and JavaScript source under `lib/` and `scripts/` and `npm run test:typed` for the CLI regression suite. Run `npm run coverage` to exercise both the existing JavaScript tests and the TypeScript tests and measure all source modules in `lib/` and `scripts/`, including unexecuted files. The coverage run limits concurrency to four test files to reduce contention during MCP startup. Runtime coverage excludes compiled duplicates and declaration-only `*.d.mts` files. TypeScript checks all declarations. CI checks the raw covered and total counts for each metric. Exactly 95% fails. Branch coverage must exceed 95%, lines and statements must each reach at least 96%, and functions must reach at least 99%. The analysis entry point, CLI option parser, shared filesystem watcher and workspace scan, configuration decoders, reference search and matrix, optimizer utilities, shared-section extraction and interviews, archive codecs, worker bridge, listing pagination, provider decoders, the policy guard handler, streamed snapshots, hub locators, cross-harness audits, bootstrap, subscription operations and storage, hub pulls, catalog search, hub graph traversal and selection, hub resolution, local manifests, shared hub decoders, registration, Git operations, hub targets, pack resolution, hub materialization, legacy migration, shared harness home resolution, harness registry, adapters, frontmatter, glob conversion, governance, transactions, recovery journal, simulation, SPI version matching, descriptor decoding and dispatch must reach 100% on every metric. Inspect `coverage/lcov.info` for uncovered branches. These floors protect the current baseline as coverage grows. The website, host hooks, and Studio need separate checks. Studio and the runtime share the vendored declarations in `lib/dashboard-views.d.mts`. Runtime installations require no development dependencies.

Standalone sync and Harness SPI share the same home resolver. Explicit per-harness environment settings take priority over provider paths, followed by the platform defaults. Standalone sync works without a provider.

The dashboard uses one hub snapshot for the catalog, rule bodies, policy details and local hub overlap analysis. Subscription freshness is checked independently. A reconnect with an outdated UI revision requests a reload before replaying data changes.

Both the dashboard and plugin source watcher use the same directory subscription adapter. It falls back to non-recursive subscriptions through four levels of child directories if the platform lacks recursive watching. Callers supply separate file filters. Closing one subscription releases all its handles. Both consumers use the same two-level workspace scan under `~/GitHub` when `RULEBOOK_HOME` is unset.

### Architecture checks

The strict type check also runs `tools/check-architecture.mts`. It resolves relative imports under `lib/` and `scripts/`, including declaration and JSDoc references. It rejects cycles in the runtime graph and direct imports of the compiler, dashboard, MCP server or hub coordinator from designated lower-level modules. Generated duplicates are outside this graph.

The December 2026 Harness SPI Architect review reported no cycles or prohibited imports in its scanned graph. Its inventory was incomplete because of protected targets, skipped files and unresolved imports. The TypeScript resolver supplements the runtime review. Neither check can infer arbitrary dynamic module names or dependencies hidden inside generated assets.

## Mutation testing

Run `npm run test:mutation` on Node 24. Stryker changes one expression at a time in an isolated copy. CI requires a mutation score of at least 95% separately for `directory-watch`, `workspace-scan`, `harness-registry`, `config-decode`, `guard-provider`, `hub-packs`, `simulation`, `governance`, `spi-dispatch`, `spi-version` and `optimizer-core` (the shared utilities in `lib/optimizers/types.mjs`). These scores describe the eleven tested modules. The command runs focused unit tests for each module. The full coverage job also runs integration and subprocess tests.

Use `npm run test:mutation -- simulation` for a single module. Review the JSON results in `reports/mutation/` for surviving changes and timeouts. A survivor may reveal missing assertions even when every line runs.

Rulebook ships a zero-dependency local development harness (`tools/dev.mjs`) and dual MCP manifests so you can develop, test, and smoke-check live repository code across all three agent harnesses without overwriting an installed marketplace copy.

## Full Verification Suite (`npm run dev:check`)

Run all manifest, unit test, plugin validator, live MCP smoke, and harness shadowing checks in one command:

```bash
npm run dev:check
# JSON output or skip unit tests during quick iteration:
node tools/dev.mjs check --json --skip-test
```

`runCheck` verifies:

1. **Manifest version parity** across `package.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.antigravity-plugin/plugin.json`, `site/package.json`, and `site/plugin.site.json` (matching `.github/workflows/ci.yml`).
2. **Antigravity workspace auto-discovery** (`.agents/plugins.json`) and isolation from `vendor.json` `output[]` (ensuring `.agents/` and `tools/` never ship in marketplace bundles).
3. **Root unit tests** (`npm test` running `node --test test/*.test.mjs`).
4. **Strict plugin validation**: `claude plugin validate --strict` against a clean `vendor.json`-staged directory (when `claude` CLI is installed) and `agy plugin validate --json` (when `agy` CLI is installed).
5. **Live stdio MCP smoke tests** for both `mcp_config.json` (direct `${PLUGIN_ROOT}` expansion) and `.mcp.json` (the inline self-locating launcher simulating Codex's literal `${CLAUDE_PLUGIN_ROOT}`), asserting `rules_status` returns `pluginRoot` equal to the live repo checkout.
6. **Shadowing inspection** across `~/.claude/plugins/installed_plugins.json`, `~/.codex/plugins/cache/`, and `~/.gemini/config/plugins/rulebook`.

## Zero-Install Live Sessions per Harness

### Claude Code

Uses official `--plugin-dir`, which overrides any installed marketplace copy for that session and supports live `/reload-plugins`:

```bash
npm run dev:claude -- --cwd /path/to/test-repo
# Or directly:
claude --plugin-dir /path/to/rulebook
```

### Google Antigravity

- **Inside the Rulebook repo:** `.agents/plugins.json` auto-loads the live checkout with zero setup.
- **Across other workspaces:** toggle global live registration in `~/.gemini/config/plugins.json`:

```bash
npm run dev:antigravity -- on
npm run dev:antigravity -- status
npm run dev:antigravity -- off
```

Note that an installed copy at `~/.gemini/config/plugins/rulebook` takes precedence over global `~/.gemini/config/plugins.json`; `dev:antigravity -- status` warns if a shadow copy exists.

### OpenAI Codex

Launches Codex with live repo MCP overrides via `-c mcp_servers.rulebook...` and `RULEBOOK_PLUGIN_ROOT`:

```bash
npm run dev:codex -- --cwd /path/to/test-repo

# Stage a clean vendor.json bundle (no .git/) into a local dev marketplace for full skill testing:
npm run dev:codex -- --sync-plugin --cwd /path/to/test-repo
npm run dev:codex -- --clean-plugin
```

## Dual MCP Manifests & `pluginRoot` Verification

- `mcp_config.json` (Antigravity native): runs `node ${PLUGIN_ROOT}/scripts/rulebook.mjs mcp`.
- `.mcp.json` (Claude Code + Codex): uses a short inline Node launcher that keeps `cwd` bound to the caller's workspace while resolving the installed plugin root in priority order: `${CLAUDE_PLUGIN_ROOT}` arg -> `RULEBOOK_PLUGIN_ROOT` -> harness `*_PLUGIN_ROOT` env vars -> `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `GEMINI_CONFIG_DIR` direct or cached plugin folders.

At any time inside an active session, call `rules_status` (or `node scripts/rulebook.mjs status`) and check `pluginRoot` to confirm your local checkout is executing rather than a cached install.

## Built-In Zero-Drop Plugin & Studio Hot-Reload (`lib/hot-reload.mjs`)

The dashboard watch bus reads local hub paths directly from registration settings. It avoids opening hub manifests or running Git to discover watch roots. A new long poll can read the latest revision while existing listeners still receive their pending update. Closing the bus releases watchers and resolves outstanding waits immediately with `changed: false`.

Both `node scripts/rulebook.mjs mcp` and `node scripts/rulebook.mjs dashboard` run under Rulebook's built-in zero-dependency hot-reload supervisor by default (disable anytime with `--no-hot-reload` or `RULEBOOK_NO_HOT_RELOAD=1`):

1. **Zero-Drop Stdio MCP Hot-Swap**: Keeps the parent MCP host's (`Antigravity`, `Claude Code`, `Codex`, `Cursor`) `stdin`/`stdout` pipes permanently connected while watching `lib/`, `scripts/`, `references/`, `capabilities.json`, and `package.json`. Edited JS/ESM files are syntax-checked via `node --check` before swapping (so mid-save syntax errors never crash the active worker), the `initialize` handshake is replayed silently to the new worker, parked `rulebook_dashboard_watch` long-polls migrate seamlessly, in-flight tool calls drain cleanly, and MCP `notifications/tools/list_changed` + `notifications/resources/list_changed` fire automatically.
2. **Automatic `studio/*` Rebuild & Live CSS/Bundle Hot-Reload**: When `studio/*.ts`, `studio/styles.css`, `studio/build-dashboard.mjs`, or `assets/logo.svg` changes and `esbuild` is available, the supervisor automatically rebuilds `assets/dashboard.html` in the background. Stylesheet-only changes hot-swap `<style>` live in-DOM (`ui-css` over SSE and `uiCss` over SEP-1865 `rulebook_dashboard_watch`) with zero page or pane reload; script changes trigger automatic `ui-reload` in browser tabs and a rebuild toast in SEP-1865 panes.
3. **Port-Preserving `rulebook dashboard` Supervisor**: Restarts the local HTTP + SSE server on the exact same bound TCP port whenever `lib/*.mjs` or `scripts/*.mjs` changes, without opening duplicate browser tabs.

The supervisor keeps the active MCP worker when the replacement rejects initialization, exits during initialization or misses the three-second handshake deadline. On dashboard restart or shutdown it waits for the old worker to exit, forcing termination after two seconds if necessary. Changes to a custom `RULEBOOK_DASHBOARD_HTML` file also trigger a UI refresh when that file shares the bundled dashboard directory.

## Website development

Use [Helms-AI/rulebook](https://github.com/Helms-AI/rulebook) as the repository in both `site/plugin.site.json` and `site/deploy.config.json`. The shared packages use the `@helms-ai` scope.

The Rulebook site uses the shared Helms design tokens and components from `@helms-ai/tokens` and `@helms-ai/ui`. The build serves Space Grotesk, Geist and Geist Mono locally with their Open Font Licenses. The default landing page reads `site/plugin.site.json` and uses `@helms-ai/docs` for `/docs`. To add local guide pages, pass a `GuideExtension` to `<App extension={extension} />` with navigation links, search entries and a page renderer. Rulebook leaves this extension disabled by default.

From the repository root, preview shared package updates without editing manifests or lockfiles.

```bash
npm --prefix site run sync:deps -- --dry-run
```

In `site/deploy.config.json`, `orgDeps.dirs` limits the preview to `site/package.json`. The dry run leaves the manifest and lockfile unchanged. When applying updates, the synchronizer resolves every eligible package before writing the manifest. If a lookup fails or returns an invalid version, check GitHub Packages read access and retry.

Helms AI Site Sync uses the `HELMS_SITE_APP_PRIVATE_KEY` Actions secret to request a token for this repository only. When adding a site, grant the repository access to both the app installation and the organization secret.

Dependabot checks the root package on npmjs.org and uses GitHub Packages for `/site` only.

The `sync-ryanhelms-deps` workflow checks `site/` on package notifications, daily at 07:00 UTC and on manual runs. Regenerating the workflow preserves `orgDeps.dirs` and `orgDeps.commitMode` from `site/deploy.config.json`.

With `orgDeps.commitMode` set to `direct`, the workflow pushes updates to `main` only if installation, type checking, tests and the build all pass and GitHub issues an App token. If verification fails or the token is unavailable, the workflow opens or updates a pull request for review.

## Pre-Commit Docs-Sync & Hygiene Hook

This repository ships a tracked `.githooks/pre-commit` hook backed by `site/scripts/check-docs-precommit.mjs`. Activate it once per clone:

```bash
cd site && npm run hooks:install
```

On Node 24, the hook runs `scripts/check-lifecycle.mts` first. When you stage a manifest, package file, lockfile, site metadata or Forge record, the helper checks version consistency and validates the four JSON records in `.forge/` against the Git index. If it fails, correct the staged files and retry.

The read-only **Plugin Forge check** workflow runs on pull requests, on manual dispatch and every Monday at 08:17 UTC. It uses Plugin Forge 0.14.0 to compare the checkout with the adoption baseline. Review reported differences before updating the baseline. No Forge installation is needed for the hook.

The existing documentation hook then runs four checks:

1. **Rulebook projection drift** (`.rules/sync.mjs --check`) when `.rules/` or generated rule files are staged.
2. **OKF 0.2 conformance & loose-doc hygiene** (`site/scripts/validate-deploy-config.mjs`) when `docs/`, `*.md`, `deploy.config.json`, `plugin.site.json`, or `vendor.json` are staged.
3. **Version parity** between `.claude-plugin/plugin.json` and `site/plugin.site.json` when either is staged.
4. **Staged code-to-docs parity**: blocks commits modifying public plugin surfaces (`src/`, `lib/`, `cmd/`, `internal/`, `mcp/`, `server/`, `bin/`, `skills/`, `commands/`, `agents/`, `hooks/`, `.claude-plugin/plugin.json`, `package.json`, `vendor.json`) without staged `docs/` or `site/plugin.site.json` updates (pure internal refactors with zero doc impact may explicitly acknowledge via `DOCS_SYNC_OK=1 git commit ...`; never use `--no-verify`).

## Marketplace Vendoring (`vendor.json`)

Whenever the version in `.claude-plugin/plugin.json` changes on `main`, `.github/workflows/vendor.yml` triggers vendoring into `Helms-AI/marketplace` (`plugins/rulebook/`). Only runtime paths listed in `vendor.json` `output[]` are shipped (`.claude-plugin`, `.codex-plugin`, `.antigravity-plugin`, `.mcp.json`, `mcp_config.json`, `lib`, `references`, `scripts`, `skills`, `package.json`, `README.md`, `LICENSE`) — excluding `test/`, `tools/`, `site/`, `.rules/`, and `.agents/`.

## Related Documentation

- [Rulebook Overview](../getting-started/overview.md) — Repository capabilities and architecture
- [Projections, Budgets & CI](projections-and-ci.md) — Rulebook sync checks and static audit rules
- [Canonical Schema & Frontmatter](../reference/canonical-schema.md) — Canonical `.rules/` file layout and config schema
- [CLI & MCP Reference](../reference/cli-and-mcp.md) — MCP transport details, environment variables, and `rules_status`
