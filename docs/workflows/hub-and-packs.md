---
type: Guide
title: Centralized Hubs & Packs
description: Compose 1-to-many ordered hubs, cloneless streaming transports (GitHub, Gist, GitLab, SSH, Google Drive, S3, Cloudflare R2, HTTPS), single-user personal and team-shared hubs (rules + executable policies), hub-to-hub inheritance, cross-hub pack extends, strict policy locks, SHA-256 lockfiles, and local overrides.
status: stable
tags: [hub, streaming, github, gist, gitlab, ssh, gdrive, s3, r2, multi-hub, personal, team, policies, inheritance, packs, policy-locks]
generated:
  by: rulebook/0.10.0
  at: "2026-12-13T23:15:26Z"
stale_after: "2027-06-11T23:15:26Z"
---

# Centralized Hubs & Packs

Rulebook works standalone per project without any hub. For multi-repo organizations or layered personal/team standards, any project (`.rules/config.json` v3 `hubs[]`) or global scope (`~/.config/rulebook/config.json` v3 `global.hubs[]`) can compose **1 to many ordered git-backed hubs**, and hubs themselves can **inherit from parent hubs** (`rulebook-hub.json` v2 `extends`) and reference **cross-hub packs** (`<parent-hub>:<pack>`).

## Hub Repository Layout

Initializing a hub with `hub_init` (or `node scripts/rulebook.mjs hub init <dir>`) scaffolds `rulebook-hub.json` v2 (with optional `extends` and `requiredPacks`), `rules/{global,stacks,workflows}/`, `policies/`, `packs/base.json`, and an auto-maintained `README.md` catalog, auto-commits locally (never auto-pushes), and registers the hub in `~/.config/rulebook/config.json`.

The `plugin-full` pack in [ryanhelms/rulebook-global-hub](https://github.com/ryanhelms/rulebook-global-hub) resolves entirely within the public hub. The tree below shows the packs involved and the 16 rules and one policy they provide.

```text
rulebook-global-hub/
├── rulebook-hub.json
├── README.md
├── packs/
│   ├── base.json
│   ├── engineering-standards.json
│   ├── git-workflow.json
│   ├── plugin-core.json
│   ├── plugin-site.json
│   ├── plugin-site-full.json
│   └── plugin-full.json
├── policies/
│   └── git-guardrails.json
└── rules/
    ├── global/
    │   ├── core.md
    │   ├── docs-code-parity.md
    │   ├── documentation-standard.md
    │   ├── git-worktrees.md
    │   ├── security-no-secrets.md
    │   └── strict-typing-and-design-patterns.md
    ├── stacks/
    │   ├── helms-console-ui.md
    │   ├── plugin-authoring.md
    │   └── react-vite-plugin-site.md
    └── workflows/
        ├── cloudflare-static-deploy.md
        ├── git-branching.md
        ├── marketplace-vendoring.md
        ├── okf-documentation.md
        ├── pre-commit-docs-sync.md
        ├── release-and-versioning.md
        └── rulebook-sync-ci.md
```

### Composable Pack & Hub Inheritance

The examples below use separate hubs named `team-plugin-hub` and `org-base-hub`. Substitute hubs you maintain when editing inheritance or promoting a rule.

1. **1-to-many ordered hub subscriptions (`hubs: [...]`):** Subscribe a project or global scope to multiple hubs in order. `hub_subscribe` upserts by hub name by default, supports `--before` / `--after` / `--position` / `--replace`, and pairs with `hub unsubscribe <name>` and `hub reorder <h1,h2,...>`.
2. **Hub-to-hub inheritance (`rulebook-hub.json` v2 `extends`):** A specialized hub (such as `team-plugin-hub`) can extend one or more parent hubs (such as `org-base-hub`) using `hub_extend` / `node scripts/rulebook.mjs hub extend --hub <child> --parent <base> --remote <url> --packs base`.
3. **Intra-hub and cross-hub pack extends (`packs/<name>.json`):** Each pack declares `extends` (supporting local packs like `"base"` and cross-hub packs like `"org-base-hub:security"`) and `rules`. `resolvePackRulesAcrossGraph()` flattens packs deterministically, deduplicates rule paths, and rejects circular inheritance.

```bash
# Configure hub-to-hub inheritance and mandatory packs
node scripts/rulebook.mjs hub extend \
  --hub team-plugin-hub \
  --parent org-base-hub \
  --remote https://github.com/example-org/org-base-hub.git \
  --packs base \
  --required-packs plugin-core

# Subscribe a repository to multiple hubs in order
node scripts/rulebook.mjs hub subscribe --hub org-base-hub --packs base
node scripts/rulebook.mjs hub subscribe --hub team-plugin-hub --packs plugin-full --after org-base-hub
```

### Diamond Deduplication & Transitive Remote Resolution

- **Origin-hub materialization:** Pulled rules are always materialized under `.rules/hub/<origin-hub>/<relPath>` (or `~/.config/rulebook/rules/hub/<origin-hub>/<relPath>` globally). If two subscribed child hubs both inherit from `org-base-hub`, `org-base-hub` is resolved once, its packs are unioned, and its files are materialized once under `.rules/hub/org-base-hub/`.
- **Transitive remote caching:** When a child hub declares a parent's git `remote` URL inside `rulebook-hub.json` `extends`, consumers automatically clone/fetch the parent into `~/.config/rulebook/cache/<parent-hub>` without manually pre-registering every ancestor hub.
- **Ref conflict protection:** If two paths in the hub DAG pin the same ancestor hub to different git `ref` values, `resolveHubGraph` fails fast with `hub_ref_conflict` unless the consuming repo adds an explicit direct subscription pinning the winning `ref`.
- **Cycle detection:** Cycles in `rulebook-hub.json` `extends` fail fast with `hub_inheritance_cycle`.

## Hub Resolution Order

When `hub_browse`, `hub_store`, `hub_subscribe`, `hub_extend`, or `hub_sync` resolves a hub directory (`resolveHub` in `lib/hub.mjs`), it checks sources in strict priority order:

1. **Explicit `hub_path`** passed to the tool or `--hub-path` CLI flag.
2. **Machine-local project binding** in gitignored `.rules/local.json` under `hubLocalPaths.<hubName>`.
3. **Global hub registry** in `~/.config/rulebook/config.json` under `hubs.<name>.path` (honoring `RULEBOOK_HOME` / `XDG_CONFIG_HOME`).
4. **Relative `path`** declared on the hub entry in `.rules/config.json` or parent `extends` (only non-absolute paths).
5. **Cloneless Remote Stream (`lib/transports/`)** — streams `rulebook-hub.json`, `packs/*.json`, `rules/**/*.md`, and `policies/*.json` directly into memory (`sourceType: "stream"`) with **zero `git clone`** on disk across 8 remote schemes (`github`, `gist`, `gitlab`, `ssh`, `gdrive`, `s3`, `r2`, `https`), falling back to `~/.config/rulebook/cache/<hub>` only for `file://` or explicit `--transport git` remotes.

## Local hub commits

Automatic commits use literal paths for the files touched by Rulebook. Unrelated staged changes remain staged, including during the first commit and when removing tracked files. An unchanged hub operation leaves the current commit intact.

## Shared hub decoding

Local and streamed hubs use the same parser for policy files, pack documents and parent selection. The hub target adapter accepts a snapshot source for live reads and virtual URI lookups. Local names retain suffixes such as `.git`, while streaming uses transport naming conventions. Rewriting a local manifest retains parent transport hints and distinguishes explicit empty pack lists from omitted selections.

## Dependency traversal and policy selection

Each traversal reads configuration once and reuses identical hub requests for that traversal. An explicit stack visits parents before their children. Shared parents contribute every requested selection and retain provenance for each child. A new traversal reads fresh configuration. Explicit local paths beginning with `~/` resolve under the user home.

A direct exclusion such as `org/policies/optional.json` applies even when the policy also arrives through a required pack. Excluding a locked policy reports a conflict. Catalog search evaluates the same snapshot it opened and accepts legacy string paths alongside arrays.

## Pack resolution and pull recovery

When all subscriptions are disabled, a remaining hub lock is drift even if it lists no files. Checking leaves the lock intact. Applying the pull removes it. Repeating an unchanged pull with active subscriptions preserves the lock timestamp.

The same iterative traversal resolves policy and rule membership. It visits parents before the child in declared order and keeps the first occurrence per originating hub. Shared ancestors are expanded once per traversal. Cycles report the inheritance path.

A project or global pull journals rule and policy replacements, removals and the hub lockfile as one batch. An interrupted batch blocks a read-only check. Run the pull again to restore original files and retry. Recovery stops if it finds conflicting local edits. This covers process interruption during local materialization. Projection sync follows as a separate recoverable transaction. Remote writes are outside both transactions.

## Cloneless Multi-Provider Streaming Transports

Provider adapters validate response fields before creating snapshots or continuing writes. The synchronous worker bridge gives each operation a private reply channel, checks its reply and closes the channel even after a timeout. A timeout leaves the remote outcome uncertain. Check remote state before repeating a write.

A failed Gist file download aborts the snapshot. Drive and S3/R2 listings follow pagination and stop on repeated tokens. A truncated bucket listing without a continuation token fails before object downloads begin. Bucket scans fetch up to eight objects at a time. Drive folder writes support upserts and reject a batch containing deletions before changing any file. Archive writes can include deletions. S3 and R2 prefix writes report failed deletes. Inspect the destination before retrying a batch because earlier object updates may have succeeded.

Automatic ZIP and TAR root detection preserves a top-level `rules/`, `policies/` or `packs/` directory even when it is the only directory present.

The snapshot builder checks JSON document shapes before normalizing a hub. It preserves policy diagnostics alongside valid entries. The snapshot includes indexes for packs, rules and policies. Rulebook can rebuild these indexes from serialized entries when crossing worker boundaries. Without a provider revision, the same file paths and contents yield the same revision regardless of arrival order.

The locator parser requires a nonempty identifier after a Google Drive file or folder prefix. For archived hubs, ZIP and TAR share deterministic path ordering. TAR reads PAX metadata by UTF-8 byte offset, including multiple records with non-ASCII values.

Remote hubs do **not** require a local `git clone` or even a `git` binary. Rulebook includes zero-dependency in-memory `.tar` / `.tar.gz` (POSIX USTAR + PAX) and `.zip` (Store + Deflate) streaming codecs plus an AWS SigV4 request signer (`node:crypto`) so you can browse, subscribe, sync, and even **write/publish** rules and executable policies directly over remote APIs (`node scripts/rulebook.mjs hub transports` / `hub_register(action: "transports")`):

| Transport | URI / Shorthand Schemes | Auth Chain (Zero-Config) | Cloneless Write (`store` / `export-personal`) |
| :--- | :--- | :--- | :--- |
| **GitHub** (`github`) | `github:owner/repo[@ref][#subpath]`, `gh:owner/repo`, `https://github.com/owner/repo` | `RULEBOOK_GITHUB_TOKEN` -> `GITHUB_TOKEN` -> `gh auth token` -> `git credential fill` -> anonymous (`codeload`) | Atomic multi-file commit via Git Data Trees/Commits API |
| **GitHub Gist** (`gist`) | `gist:<gistId>[@rev]`, `https://gist.github.com/<user>/<gistId>` | Same GitHub token chain -> anonymous (public/secret Gist URL) | Single-request `PATCH /gists/{id}` (`/` encoded as `__`; synthesizes virtual `base` pack if manifest omitted) |
| **GitLab** (`gitlab`) | `gitlab:group/repo[@ref][#subpath]`, `gl:group/repo`, `https://gitlab.com/group/repo` | `RULEBOOK_GITLAB_TOKEN` -> `GITLAB_TOKEN` -> `git credential fill` -> anonymous | Atomic multi-file commit via `/api/v4/projects/{id}/repository/commits` |
| **OpenSSH** (`ssh`) | `ssh://[user@]host[:port]/path[@ref][#subpath]`, `ssh:[user@]host:/path`, `user@host:repo.git` | `ssh-agent` / `~/.ssh/config` (`BatchMode=yes` streaming `git archive` or `tar -cf -`) | Streams USTAR tar over `ssh` stdin (`tar -xf -` + auto `git commit` if remote `.git` exists) |
| **Google Drive** (`gdrive`) | `gdrive:<id>`, `gdrive://folder/<id>`, `https://drive.google.com/drive/folders/<id>`, `.../file/d/<id>/view` | `RULEBOOK_GDRIVE_TOKEN` -> `GOOGLE_OAUTH_ACCESS_TOKEN` -> `GOOGLE_API_KEY` -> `gcloud auth` -> zero-auth shared `.tar.gz`/`.zip` link | Drive v3 folder file multipart upsert or archive bundle `PATCH` |
| **AWS S3** (`s3`) | `s3://bucket/hub.tar.gz`, `s3://bucket/prefix/[#subpath]` | `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` (SigV4) -> anonymous public bucket | SigV4 `PUT` bundle or per-file prefix objects |
| **Cloudflare R2** (`r2`) | `r2://bucket/hub.tar.gz`, `r2://bucket/prefix/?account_id=<id>` | `R2_ACCESS_KEY_ID` + `R2_SECRET_ACCESS_KEY` + `R2_ACCOUNT_ID` (SigV4) | SigV4 `PUT` bundle or per-file prefix objects |
| **HTTPS** (`https`) | `https://example.com/hub.tar.gz`, `.../hub.zip`, `.../rulebook-hub.json` | `RULEBOOK_HTTP_BEARER_TOKEN` -> anonymous | Read-only CDN / Cloudflare Pages / Workers stream |

```bash
# Stream a private personal GitHub hub on a new machine with zero git clone
node scripts/rulebook.mjs bootstrap --global --personal-remote github:example-user/personal-rulebook-hub

# Export local ~/.config/rulebook/{rules,policies} directly to GitHub or a secret Gist without creating a local clone
node scripts/rulebook.mjs hub export-personal --remote github:example-user/personal-rulebook-hub --name example-user-personal

# Browse or subscribe to SSH, Google Drive, Cloudflare R2, or GitLab hubs in memory
node scripts/rulebook.mjs hub browse --remote ssh://user@rules.example.com/srv/rulebook-hub
node scripts/rulebook.mjs hub subscribe --remote gdrive://folder/1AbCdEfGhIjKlMn --packs base
node scripts/rulebook.mjs hub subscribe --remote r2://helms-rules/org-hub.tar.gz --packs engineering-standards
```

## Portable Subscription & Lockfile v2

- Committed `.rules/config.json` v3 stores only portable hub subscription fields inside `hubs[]` (`enabled`, `name`, optional `remote`, optional relative `path`, optional `ref`, `packs`, `include`, `exclude`) — **never** machine-specific absolute or `~/` paths. When you pass `--hub-path` / `hub_path`, `hub_subscribe` registers that local checkout in `~/.config/rulebook/config.json` and records `hubLocalPaths.<hubName>` in gitignored `.rules/local.json`.
- `rules_audit` reports an error (`hub_absolute_path_in_config`) if an absolute, `~/`, or Windows drive path is ever committed into `.rules/config.json`.
- `hub_sync` (and `hub_subscribe` with default `pull: true`) resolves the full hub DAG, writes `.rules/hub-lock.json` **v2** (storing `resolvedOrder`, per-hub metadata/commits, and per-file `originHub`, `source`, `sha256`, and `locked` flags), prunes unsubscribed hub files, and immediately compiles all harness projections.
- Because `resolvedOrder` and `locked` metadata are persisted in `hub-lock.json` v2, standalone `.rules/sync.mjs --check` enforces identical layer precedence and policy locks completely offline in CI without network access or git checkouts.

## Storing & Promoting Rules (`hub_store`)

You can write new rules directly to your own hub or promote an existing project rule from `.rules/`.

```bash
# Promote a local project rule into the hub, add to a pack, and link locally
node scripts/rulebook.mjs hub store \
  --hub team-plugin-hub \
  --from-repo-rule stacks/react-vite-plugin-site.md \
  --pack plugin-site \
  --link-local
```

`hub_store` validates frontmatter and Claude brace budgets, supports `--locked` (policy locks), `--overrides <parent-hub>/<relPath>` (child hub overrides), and `--pack-extends <parent-hub>:<pack>` (cross-hub pack extends), strips repo-local `hub/...` overrides during promotion, updates `packs/<pack>.json` and hub `README.md`, and **auto-commits locally by default** (`commit: true`, never auto-pushes). Passing `--link-local` (`link_local: true`) deletes the promoted local file, adds the rule to that hub's `include`, and pulls it back via `.rules/hub/<hub>/`.

## Layer Precedence, Policy Locks & Overrides

### Deterministic Precedence & Coexistence

Rulebook resolves layers in strict ascending precedence recorded in `hub-lock.json` v2 `resolvedOrder`:

```text
parent hub  <  child hub  <  later subscribed hub  <  repo local (.rules/)
```

- **Generic filenames coexist across hubs:** Two different hubs can both ship `global/core.md` without colliding — both are projected cleanly with distinct flat slugs (`hub--hub-a--global--core` vs `hub--hub-b--global--core`).
- **Explicit replacement only:** A higher-precedence rule replaces a lower-precedence hub rule only when it declares `overrides: "hub/<hub>/<relPath>"` (or child-hub shorthand `"<parent-hub>/<relPath>"`) **or** shares the same explicit frontmatter `id:`.

### Strict Policy Locks (`locked: true` & `requiredPacks`)

- **`locked: true` frontmatter:** Any rule marked `locked: true` in a hub cannot be bypassed downstream:
  - Excluding it via `exclude` in a child hub or repo subscription fails sync/audit with `locked_rule_excluded`.
  - Targeting it via `overrides` or matching `id:` fails sync/audit with `locked_rule_override_attempt` (including offline in `.rules/sync.mjs`).
  - Hand-editing the materialized file under `.rules/hub/<hub>/` fails with `locked_rule_tampered` (even with `--force`).
- **`requiredPacks` in `rulebook-hub.json`:** Packs listed under `requiredPacks` are always pulled whenever a hub is subscribed directly or inherited through `extends`.

### Provenance & Per-Origin Budgets (`rules_explain`)

Inspect the resolved hub DAG, exact layer order, override chains, policy lock checks, and per-origin byte/line/token contribution (`budgetByOrigin`) at any time:

```bash
node scripts/rulebook.mjs explain --repo .
node scripts/rulebook.mjs explain --repo . --rule core
```

### Safe Local Overrides & Conflict Protection

**Never edit materialized files under `.rules/hub/<origin-hub>/` directly.** If a pulled file's SHA-256 differs from `hub-lock.json`, `hub_sync` refuses to overwrite or delete it unless `--force` (`force: true`) is passed (and refuses even with `--force` if `locked: true`), and `rules_audit` flags `hub_local_modification` or `locked_rule_tampered`.

To customize a non-locked hub rule for one repository (or in a child hub), create a higher-precedence canonical rule that either:

1. Declares `overrides: "hub/<origin-hub>/<relPath>"` (repo local) or `overrides: "<parent-hub>/<relPath>"` (child hub), or
2. Uses the same explicit frontmatter `id:` as the target rule.

During compilation (`resolveValidRulesWithOverrides`), the higher-precedence rule replaces the target rule across every harness while `hub_sync` continues tracking upstream updates without conflict.

## Dedicated Single-User Personal & Team-Shared GitHub Repositories

Hub repositories distribute **both** Markdown rules (`rules/**/*.md`) and executable security policies (`policies/*.json` listed in `packs/<pack>.json` `policies: [...]`), enabling clean separation between personal preferences and shared team standards:

1. **Single-User Personal GitHub Repository (`hub export-personal` & `bootstrap --personal-remote`):**
   - Export your local `~/.config/rulebook/{rules,policies}` into a dedicated private GitHub repository and link `global.hubs[]` automatically (with timestamped backup and zero double-loading):
     ```bash
     # Machine A: export global personal rules/policies & push to your private GitHub repo
     node scripts/rulebook.mjs hub export-personal ~/GitHub/<user>/personal-rulebook --name personal --remote git@github.com:<user>/personal-rulebook.git
     node scripts/rulebook.mjs hub push --hub personal

     # Machine B: 1-command onboarding on a fresh laptop or cloud devbox
     node scripts/rulebook.mjs bootstrap --global --personal-remote git@github.com:<user>/personal-rulebook.git
     ```
   - Personal rules and policies compile into your global harness homes (`~/.claude/`, `~/.codex/`, `~/.gemini/config/`, `~/.copilot/`) without touching any shared repository's `.rules/config.json` or `AGENTS.md`.
2. **Team & Org Shared GitHub Repositories (`hub store-policy` & Layered `extends`):**
   - Store shared rules (`hub_store`) and executable `PreToolUse` / Codex Starlark policies (`hub_store` with `policy_id` / `from_policy_id`, or CLI `rulebook hub store-policy`) into a team or org GitHub repo, optionally marking mandatory policies `locked: true`.
   - When an engineer works inside a team project, **Org locked policies + Team rules/policies + Personal global rules/policies** evaluate together seamlessly while keeping committed repo files 100% team-clean.

## Related Documentation

- [Canonical Schema & Frontmatter](../reference/canonical-schema.md) — Exact `hub` subscription object, `hub-lock.json`, and `overrides` frontmatter specification
- [Optimization, Machine Registry & Lifecycle Nudges](optimization-and-hygiene.md) — Automated `refactorHubInheritance`, cross-scope deduplication, and multi-target wizard
- [Projections, Budgets & CI](projections-and-ci.md) — Hub freshness checks inside `rules_audit` and CI drift gates
- [Global Scope & Brownfield Migration](global-and-migration.md) — Subscribing `~/.config/rulebook/` global scope to a centralized hub
- [Quickstart](../getting-started/quickstart.md) — End-to-end subscribe, pull, and audit walkthrough
- [CLI & MCP Reference](../reference/cli-and-mcp.md) — Full parameters for `hub_init`, `hub_extend`, `hub_register`, `hub_browse`, `hub_store`, `hub_subscribe`, `hub_sync`, and `rules_explain`

## Subscription recovery

Subscribe, unsubscribe and reorder share a typed store. Project configuration, local hub paths and the ignore file participate in one journaled update. A later subscription operation recovers interrupted writes before loading the configuration. Global changes use a separate journal. Registration and pulling follow the subscription commit. If pulling fails, correct the selection or remote and retry the pull. A rule already provided by a selected pack is removed from explicit includes regardless of input order.

## Promotion and personal exports

Rule and policy promotions with local linking verify the content selected by the pull. If the hub cannot be resolved, the selection omits a promoted file or its contents differ, the original stays in place. A successful pull journals source removal together with the materialized files and lock. Projection synchronization follows that transaction. The upstream write and subscription can remain even if a later step fails. Inspect the linked result before retrying. Policy promotion preserves the source lock unless explicitly changed.

Local and streamed personal exports share one rendering step. Only the exact generated global starter is skipped when other rules exist. Edited starters remain eligible for export. Conflicting destinations stop export before any source is removed.

## Inheritance recovery

Rulebook compares both normalized text and parsed metadata before removing a duplicate child rule. A rule with a different priority, lifecycle or harness selection stays local. Pack rewrites retain policy references and extension fields. The child rules, packs, manifest, README and legacy validator are written under one recovery journal. After an interrupted write, rerun the refactor with the same home and child path. Even a preview first restores interrupted changes. Git commits and registry updates follow the file transaction.

The hub facade delegates rule explanations and installation status to a separate reporting module. Both use the same typed projection plans as synchronization. An explanation without a project path defaults to the current directory.
