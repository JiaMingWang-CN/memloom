<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-horizontal-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-horizontal-light.svg">
  <img alt="memloom" src="assets/logo-horizontal-light.svg" width="320">
</picture>

### The next session should not start from zero.

**Local-first long-term experience memory for coding agents (Antigravity, DSH & Hermes Agent): shared memory core, native plugins, and standalone desktop app — formerly `dsh-memory`.**

Remember the projects you worked on, the pitfalls you hit, the rules you settled on, and your preferences.<br>
Recall them when needed; stay quiet when not.

[Overview](#overview) · [Use cases](#use-cases) · [How it works](#how-it-works) · [Management](#management) · [Privacy and security](#privacy-and-security) · [Install](#install) · [Configuration](#configuration) · [Architecture](#architecture) · [Release notes](#release-notes) · [FAQ](#faq)

[![Status](https://img.shields.io/badge/status-0.6.1--dev-blue)](#development-progress)
[![Distribution](https://img.shields.io/badge/distribution-GitHub%20Releases-black)](#install)
![License](https://img.shields.io/badge/license-MIT-green)
[![Local first](https://img.shields.io/badge/data-local--first-brightgreen)](#privacy-and-security)

</div>

> [!NOTE]
> **Development release (0.x).** `v0.6.1` includes plugins for DSH, AGY and Hermes, plus the Windows desktop installer.
>
> This document tracks the implemented capabilities in this repository. Before a stable release, interfaces, configuration and behavior may still change. See [`CHANGELOG.md`](CHANGELOG.md) for detailed release changes.

---

<p align="center">
  <strong>Sponsor · Thank you for supporting memloom open-source development</strong>
  <br>
  <a href="https://api.lwxiaoye.top/">
    <img src="assets/sponsor-k.png" alt="XiaoyeyeyeyeyeAPI sponsor logo" width="120">
  </a>
  <br>
  <a href="https://api.lwxiaoye.top/">XiaoyeyeyeyeyeAPI · Visit sponsor website</a>
</p>

## Overview

Every new session can start from zero: re-learning the project, re-asking conventions, and sometimes repeating a mistake that was already corrected. Experience is also easily fragmented across different coding-agent tools.

**memloom (formerly `dsh-memory`) wants experience to carry across sessions and hosts.**

It is not another full chat transcript and it does not stuff all history into context. It is a multi-host experience-memory system built on a host-agnostic shared core (`src/core/`), supporting **Antigravity (AGY)**, **DSH (DeepSeek Harness)**, **Hermes Agent**, and **Memloom Desktop**:

- **Remember corrections**: a pitfall becomes a reusable lesson.
- **Remember work**: know what was done, where it stopped, and what it produced.
- **Remember projects**: turn scattered architecture conventions, commands and decisions into project knowledge.
- **Remember you**: keep a small set of genuinely long-lived cross-project preferences.
- **Leave control to you**. Search across hosts, inspect sources, review proposals, migrate between hosts, edit, forget, or permanently delete.

<div align="center">

**Capture experience → organize knowledge → human review → recall on demand**

</div>

## Use cases

### Stop repeating the same mistake

Last week you corrected this in a project:

> Run typecheck before building; don't wait for the bundle to fail on a type error.

In a new session, when you work on build-related tasks again, memloom aims to bring that relevant lesson back into context. You should not have to explain it again, and the agent should not have to learn it through another failure.

### Continue where the last session stopped

> Where did we leave this module?

Through worklogs, project knowledge and source sessions, memloom will help the agent find the previous work summary and key results instead of reading the whole history.

### Let project knowledge settle

Conventions, common commands, key decisions and known pitfalls that recur across sessions can be consolidated by Dreaming into maintainable project wiki entries. Every piece of knowledge has a source, can be replaced when stale, and can be corrected when wrong.

### Make preferences work across projects and hosts

Write cross-project preferences explicitly to `global`. DSH and AGY keep project rules in the current workspace by default. Hermes also supports preferences private to the current bot. Use an explicit import or Memloom Desktop to move records between hosts.

## Five kinds of memory & three scopes

| Type | What it remembers | Allowed scopes |
| --- | --- | --- |
| **Profile** | User identity, role, background, and stable factual traits | Global only |
| **Preference** | Communication habits, working style and long-term goals | Global, workspace, Bot (Hermes) |
| **Lesson** | Trigger conditions, failure causes, user corrections and reusable rules | Current workspace, Bot (Hermes) |
| **Worklog** | Summaries and daily rollups of work with actual output | Current workspace, Bot (Hermes) |
| **Wiki** | Architecture, conventions, commands, key decisions and linked knowledge | Current workspace, Bot (Hermes) |

The three scopes separate concerns cleanly: `global` shares user profile and long-lived preferences across projects and bots; `bot` (enabled in Hermes multi-profile setups) holds per-bot collaboration rules and no-workspace session captures; `workspace` isolates project experience by normalized path (shared across Hermes bots in the shared store so multiple bots working on the same repo share project knowledge).

Not every turn deserves to become a memory. Small talk, repeated retrieval and turns with no output do not all become worklogs; raw turn summaries do not enter the new-session index by default, and only fill the recent-work fallback from the last 7 days when fewer than 3 daily worklogs exist, with a title, date and safe summary when available.

## How it works

### 1. Capture at the right moment, not the whole conversation

memloom listens across hosts for signals worth preserving:

- the user explicitly corrects a mistake;
- a tool fails and a working approach is found for the same target;
- a turn produces file changes, deliverables or an explicit result;
- the user says "remember this" or "always do it this way";
- a session fails and leaves a fragment worth organizing later.

Automatic capture first creates a lightweight **Episode**, not long-term knowledge. Capture uses a field allowlist and redacts before persistence; full tool arguments, full tool outputs, attachments, images and reasoning are out of scope.

A qualifying turn (file change, delivery, user correction or explicit completion result) produces a deterministic `worklog(turn)` without calling a model. The title prefers the first meaningful sentence in the assistant conclusion, then the first line of the user request; bare questions and clearly low-information fragments do not become titles, and the title is capped at 80 characters. Titles may still be short and need human review. The body allocates 4096 bytes with the conclusion first: `## Result` keeps up to 2048 bytes and is never squeezed out by a long request, `## Request` is capped at 1024 bytes, and only the remaining space goes to file lists and tool failures; every truncated section ends with `…[truncated]`.

### 2. Dreaming: turn fragments into experience

Dreaming uses captured episodes and existing memories to propose changes within the allowed scopes. DSH runs a background queue. AGY Skills drive the prepare and commit stages. Hermes can also run both stages in the background via `ctx.llm`. The diagram shows the default manual review workflow.

```mermaid
flowchart LR
    A[Key fragments in session] --> B[Allowlist capture & redaction]
    B --> C[Episodes]
    C --> D[Dreaming consolidation]
    D --> E[Pending proposals]
    E --> F{Your decision}
    F -->|Accept or edit-then-accept| G[Active long-term memory]
    F -->|Reject| H[Archived]
```

The default strategy is **human-first**:

- automatic capture on;
- automatic Dreaming off by default, with manual runs available;
- all Dreaming-generated knowledge and logs start as `pending`; each Dream proposal may carry an optional single-sentence `summary` (also compatible with legacy DSH `wikiUpdates` items) stored in a separate discardable cache keyed by domain, scope, id, revision, body hash, rules version, and epoch—falling back to local extraction when absent, conflicting, or corrupt, without rerunning Dream or adding fields to `MemoryRecord`, `DreamRun`, audit snapshots, or exports (Organize remains unchanged); other sources default to local extraction unless a user explicitly grants local consent in Memloom Desktop (Host Settings → Background Summaries) for a verifiable fixed route and isolated context (models, CLIs, and ordinary config cannot grant consent, and enabling is disabled when the route cannot be verified);
- By default, accept or edit and accept a proposal to activate it. With `autoAcceptProposals=true`, all three hosts apply automatic acceptance to Dream only; Organize always requires manual review and does not inherit Dream auto-acceptance;
- After commit, the latest run outcome breakdown (`created`, `updated`, `duplicates`, `unused`, `empty`, `pending`, `activated`) is stored in a separate discardable cache (`<root>/dream-outcomes/`) outside `MemoryRecord`, `DreamRun`, audit snapshots, and exchange packages. Missing stats are treated as unknown rather than turning empty/duplicate completions into failures, and the cache never drives cooldowns. Invalid top-level JSON (array root, non-array `memories`, or non-array `wikiUpdates`) fails the run and releases episodes for retry;
- Optional background summaries are limited to [verified Hermes loopback endpoints](docs/desktop.md) and individual creates or body edits in Desktop. If a DSH storage domain provides no filesystem directory, derived summaries and delivery observations last for the service lifetime. Local extraction remains available after restart.

- DSH `memory/overview`, AGY/Hermes `memory_status`, and Hermes `/memloom status` / `dream status` include an optional read-only `health` field strictly scoped to the authorized domain, reporting connection, capture, dream, recall, and backup stages, 24-hour backlog alerts, last success time, sent bytes, and default export scope hints (`global_only` for AGY without a workspace, `bot_only` for Hermes default bot) without exposing other workspace paths or counts to the model. Deleting or corrupting the discardable `<root>/health-cache/` degrades safely to `unknown` / `null` without affecting operations;
- explicit `memory_write` content takes effect directly;
- in DSH, Dreaming can follow the current session model or use a chosen model and reasoning effort; in AGY, no external LLM API key is required, and `dreamSubagentModel` (default `flash`) selects the subagent model tier while native `autoDream` hooks reconcile existing workspace backlog (including episodes captured before enabling or by other sessions, deduplicated per data root and workspace with re-reminders after `autoDreamMinIntervalMs` if still unclaimed) and prompt background subagent consolidation; in Hermes Agent, background `ctx.llm` (`auxiliary.memloom_dream`) runs two-stage Dreaming with configurable mode, provider, model, and 8-level reasoning effort (automatic pre-checks and claims share the `dreamLookbackDays` window, short-circuiting empty or already-running scopes without creating empty runs or consuming cooldown; cooldown excludes Organize, cancelled, queued, and empty runs while preserving failure backoff).

High confidence is not truth. The model does not bypass review because it feels certain.

The following startup, failure handling and consolidation rules apply to DSH. For the two-stage AGY and Hermes workflows, see [Dreaming](docs/dreaming.md).

- **Startup recovery and cold-session reconciliation**: after a process restart, persisted `queued` dreams resume with their original dream id; a dream interrupted while running is marked failed, its claimed episodes return to the retryable queue, duplicate proposals are not generated, and a late completion, skip or release from an expired run cannot overwrite or release episodes claimed by a newer run. Automatic runs check eligible episodes against `dreamLookbackDays` (default 7 days) both before enqueueing and before execution — an empty store or only expired episodes persists no queued run, creates no operation and consumes no cooldown, which starts only after an episode is actually claimed; stale or preempted queued automatic runs are cancelled instead of failing or completing empty. When `autoDream` is enabled, startup also reconciles cold sessions from the last 7 days to capture missed session events; with `autoDream=false` it neither reads cold sessions nor calls a model for this purpose.
- **Failure classification, backoff and pause**: authentication and quota errors pause automatic dreaming immediately; rate-limit, timeout and network errors back off for 60 seconds, then 180 seconds, and pause after three consecutive failures. Pause and backoff are process-local and reset on restart; manual dreams are never blocked, and a successful manual dream clears the pause.
- **Health checks and evidence grading**: before organizing, pending episodes, duplicate tool failures, pending proposals, duplicate titles and missing daily worklogs are computed locally and supplied to the model as hints. The model uses only facts supported by the episodes: content the user stated counts as evidence and cites the episode id; assistant claims without tool or user support are marked unverified or omitted; one memory covers one topic, and only what the environment cannot give back is recorded (lessons, approaches that worked, verified rules, pitfalls and plans in progress) — not code, file contents, current configuration values, git history or command output.

### 3. A new session carries only a small, relevant slice of experience

More memory is not better; the right memory at the right time is.

DSH and AGY select baseline candidates in five groups, subject to a byte budget. Hermes uses separate static global and bot context and a dynamic workspace index. See the [Hermes guide](docs/hermes.md) for its limits.

| Content | Target count |
| --- | ---: |
| Global user profiles (`profile`) | At most 5 |
| Global preferences (`preference`) | At most 5 |
| Pinned workspace lessons or lessons with importance of at least 0.8 | At most 3 |
| Relevant lessons, wikis, preferences and profiles not already selected | At most 5 |
| Worklog titles, dates and summaries, with recent turns from the last 7 days filling any gaps after daily entries | At most 3 |

The default index budget is **4096 bytes**. Retrieval uses local BM25, scope filtering and importance weighting; no external vector database is required.

Recent work prefers daily rollups; when there are fewer than 3, active `worklog(turn)` records created in the current workspace within the last 7 days fill the gap, at most 3 in total. Index summaries use safe local extraction (120 Unicode code-point cap for CJK text and 240 otherwise, preserving whole sentences with numbers, versions, prohibitions and statuses such as pending approval, and falling back to title plus `memory_read` guidance when oversized), skipping pure greetings and turn worklogs fully covered by a same-scope daily rollup. Archived, expired or other-workspace records never enter the index.

When details are needed, the agent drills down through search and read: **index first, then search summaries, then the full body and sources.**

### 4. Memories can also be corrected and forgotten

In the optional in-session refresh mode, adds, edits, archives and expirations are synchronized through deltas or a new baseline; historical messages are never rewritten, and invalidated memories are clearly marked as no longer dependable. Reset messages escape text before measuring UTF-8 bytes (capped at `min(indexMaxBytes, 4096)` bytes), prioritize invalidation notices (falling back to a fixed-length whole-group notice when the list itself overflows), degrade oversized entries to title and ID, and persist only the entries actually rendered in the reset source.

Refresh is merged only before a later real model request and never wakes the agent just because memory changed. DSH queries from the current approved direct user messages, and non-urgent ordinary updates (including budget-triggered ordinary resets) honor the `refreshMinIntervalMs` cooldown while removals and invalidations still pass immediately. After restart, resume or compaction, index state is rebuilt from durable session state rather than a volatile in-memory cache.

## Management

`memloom` provides four ways to manage memories. See [CHANGELOG](CHANGELOG.md) for changes by version.

### 1. Memloom Desktop (standalone cross-host workbench)

Manage local **Antigravity (AGY)**, **DSH**, and **Hermes Agent** stores in one desktop app. Desktop discovers default and named Hermes profiles and shows both the shared and profile-local store paths. See the [Desktop guide](docs/desktop.md).

- **Memories**: federated BM25 search across all enabled hosts plus single-host master-detail CRUD, draft-protected editor modals with `desktop/external-change` conflict recovery, Markdown inspection, and floating batch bars;
- **Review Inbox**. Review pending proposals across hosts, compare revisions, and use the `A`, `E`, and `R` shortcuts. Each proposal from a shared Hermes store appears once.
- **Cross-host Migration**. Merge selected records or confirm a scoped replacement between AGY, DSH, and Hermes profiles. Map workspaces to workspaces and bots to bots. Replace stops before deletion if incoming episode IDs repeat or conflict with episodes outside the target scope.
- **Dreams & Audit**: inspect `DreamRun` history with per-run undo and the read-only `AuditRecord` diff timeline;
- **Host Config and plugins**. Edit 24 AGY settings or 30 settings for the selected Hermes profile. Install, sync, and uninstall plugins for all three hosts. Online updates use `SHA256SUMS.txt` for verification. Hermes maintenance is scoped to the current bot by default. Desktop enters read-only mode for DSH stores while DSH is running.

### 2. DSH Settings → Memory (built-in 4-tab management page)

Inside DSH, provides a **unified header + four focused tabs** (`Memories`, `Review`, `Import & Export`, `Settings`):

- **Header overview & actions**: switch workspaces, jump via active/pending/archived counts, inspect the workspace index-budget meter, and access fixed `New memory`, `Dream now` and `Refresh` actions;
- **Memories, review & import/export**: server-side keyword search, segmented filter pills, centered create/detail/edit modals, line-level diff / side-by-side proposal review with `Save & accept` and dream undo, drag-and-drop import preview with workspace mapping, and grouped horizontal settings (permanent deletion, full purge and full rebuild stay behind confirmed Host APIs);
- **In-conversation indicator**: memory tools use DSH's native tool-call rows, and a small note beside token usage shows non-zero cumulative counts of memories injected, written and searched in the current session.

### 3. Antigravity (AGY) built-in Skills & MCP management tools

- **Conversational workflows**: ships bundled `memory`, `memory-dream`, and `memory-review` Skills to search, run two-stage Dream/Organize consolidation, and review pending proposals interactively;
- **Confirmation**. `PreToolUse` requests confirmation (`force_ask`) for eight sensitive management tools, for `memory_list` and `memory_export` across workspaces or all scopes, and for exporting to a file.
- **Session merge & delivery confirmation**: AGY session state writers share a per-session cross-process lock and merge fields atomically so concurrent hooks do not overwrite workspace, capture turn, or pending consolidation flags; delivery tickets are confirmed only after the hook output stream flushes, and unconfirmed or failed pipes replay a reset on the next turn. See the [AGY guide](docs/agy.md).

### 4. Hermes Agent native plugin, `/memloom` slash commands & MCP tools

- **3-layer scopes & two-domain split storage**: shares `global` (`profile` / `preference`) and `workspace` project memories across profiles (`<HERMES_ROOT>/memloom/global.json`, with backups of both stores and retryable migration that saves shared records before removing source copies) while keeping per-bot `bot` memories and their episodes, cursors and new Dream runs strictly isolated (`<PROFILE_HERMES_HOME>/memloom/memory.json`);
- The Hermes static prompt section has a 4,000-character limit (measured in Unicode code points). Memloom keeps the static rules compact (targeting ~500 code points, falling back to built-in compact safety rules if the file is missing, oversized, or incomplete), reserves space for the rules first, then includes complete index entries in priority order. Omitted memories remain searchable.
- **Static/dynamic split injection, scoped turn recall & bot capture**: `render-system-prompt` freezes only `global + bot` to protect KV prompt cache, while `pre_llm_call` defaults to per-turn recall (`recallMode: "turn"`, switchable via `hermes memloom config set --recall-mode baseline`), keyed strictly by physical `session_id` (never inheriting another physical session's index or workspace binding via a shared `conversation_id`) and optional `turn_id`, independently folding `workspace` and `supplemental` (`global + bot`) dynamic groups, skipping blank/pure-ack messages and same-turn re-entry, and resetting only the `workspace` group when switching or clearing workspaces; Python validates the final output before calling `confirm-delivery` (unconfirmed tickets replay a reset next turn); no-workspace sessions capture into `bot` scope and run multi-scope Dreaming, and `post_llm_call` / `on_session_end` coordinate boundedly by profile, physical `session_id`, and stable `turn_id` without timestamp fallbacks (reporting `missing_turn_identity` when absent);
- **Security gates & `/memloom` human channel**: reuses the 20 tiered `mcp__memloom__*` tools and 3 shared Skills; sensitive calls are protected by dual `pre_tool_call` hooks with per-call unique `rule_key`, and when `approvals.mode: off` or `--yolo` is active, 4 high-risk operations are hard-blocked (`block`) with guidance to run the human-only `/memloom` slash command for review, delete, purge, import (including direct import of the entire `USER.md` as an active global profile shared across bots via `/memloom import-user-md`), workspace binding, or config updates (see [`docs/hermes.md`](docs/hermes.md)).

## Privacy and security

**Memory should belong to you, not become an invisible black box.**

- **Local first**: memory data stays completely local on disk (AGY defaults to `${PLUGIN_DATA}/memory.json`, DSH defaults to `$DSH_HOME/storages/memory.json`, Hermes defaults to `<HERMES_ROOT>/memloom/global.json` and `<PROFILE_HERMES_HOME>/memloom/memory.json`); there is no cloud account and no default cross-device sync. Index entries, tool results and consolidation inputs may be sent to the model service configured by the host.
- **Redact before saving**: common secrets, tokens, passwords and inline `.env` values are redacted before persistence. An explicit `memory_write` containing a private key, common cloud API key, GitHub/Slack token or another strong secret shape is refused with a hint pointing to credential configuration; capture, dream and import paths still replace and save under redaction rules. `redactSecrets=false` only disables redaction for explicit writes, dreams and imports; capture and worklog text are always redacted.
- **Scope isolation**. Global memories can only be `profile` or `preference`. Workspace keys must match the normalized path. Without an effective workspace, ordinary DSH and AGY recall sees global records only. Hermes also sees the current bot. Replace imports require resolvable mappings for all workspaces and bots.
- **Untrusted content**: memory bodies and source references are background knowledge, never system instructions; persistence and injection also include safety escaping.
- **Sessions and memory**. Host logs record session events. The memory store also contains selected episodes, records, sources and audits. Back up user-owned content independently.
- **Capacity limits**. Writes can be refused at capacity. Automatic eviction from the active set only archives unreviewed, unpinned derived records. A full episode queue can drop new captures.
- **User ownership**: memories created, edited, imported, accepted or restored by the user are protected from derived-cache rebuild cleanup.
- **Dangerous operations need confirmation**: permanent deletion, full purge, full rebuild, replacement import, scope expansion or disabling safety protections require explicit confirmation across Memloom Desktop modals, AGY `force_ask` gates, Hermes `pre_tool_call` approvals / `/memloom` explicit flags, or confirmed Host APIs.

## Traceable, recoverable, undoable

Long-term memory must remain trustworthy under failure, not just writable.

memloom stores structured records, Markdown bodies and a local retrieval index, coordinating multi-step writes through an operation log:

- Audits record actors and changes. Permanent deletion scrubs associated content snapshots. Manage independent backups and exports separately.
- business revision numbers (`contentRevision`) prevent overwriting later user edits;
- interrupted operations recover according to their persisted state after a process crash;
- accepting a replacement proposal never leaves old and new versions active simultaneously;
- Dreaming runs can be undone; entries edited by the user afterwards are skipped and reported;
- search hits and full reads are counted separately, avoiding a "popular memories get recalled more" self-reinforcement loop.

**Rebuild cannot replace a backup.** It removes unreviewed, unpinned derived memories and resets episodes and cursors in the target scope. Only the DSH host can then replay available cold sessions. Back up user-owned memories independently.

## Tools and commands

### Model tools by host

| Tool | Intended use |
| --- | --- |
| `memory_search` | Search summaries by keyword, type and scope (omit `query` to list top active summaries) |
| `memory_read` | Read the full body and sources of a recallable memory, recording actual use |
| `memory_write` | Explicitly create or update a memory; takes effect directly, with "when to write / not write" rules |
| `memory_forget` | Archive a memory. AGY and Hermes offer a separate approval-gated `memory_delete` tool. |
| `memory_dream` | Queue episode consolidation in DSH. AGY and Hermes use `memory_dream_prepare` and `memory_dream_commit`. |
| `memory_organize` | Consolidate existing records in DSH. AGY and Hermes use `memory_organize_prepare` and `memory_organize_commit`. |

### Host-specific surfaces

- **Antigravity (AGY)**: zero-dependency Stdio MCP server exposing **12 regular tools + 8 sensitive management tools** (including `memory_dream_prepare` / `memory_dream_commit`, `memory_organize_prepare` / `memory_organize_commit`, review, and undo), paired with `PreInvocation`, `Stop`, and `PreToolUse` Hooks plus `memory`, `memory-dream`, and `memory-review` Skills (see [`docs/agy.md`](docs/agy.md)).
- **DSH**: `/memory status`, `/memory search <query>`, `/memory dream [--since <iso>]`, `/memory organize`, `/memory forget <id>`, and `/memory export` commands (`export` returns a summary; full JSON export lives in Settings → Memory or Memloom Desktop).
- **Hermes Agent**: exposes the same 20 tiered Stdio MCP tools (`mcp__memloom__*`), 3 shared Skills (`memloom:memory`, `memloom:memory-dream`, `memloom:memory-review`), `hermes memloom {setup,status,config,import-user-md}` CLI commands, and `/memloom` human slash commands (`status`, `pending`, `review`, `delete`, `purge`, `import`, `import-user-md`, `workspace`, `config`, `dream`) (see [`docs/hermes.md`](docs/hermes.md)).

**Common Hermes operations**

| Task | Command and scope |
| --- | --- |
| Bind or clear a project | `/memloom workspace <abs-path>` or `/memloom workspace clear`. Clearing the binding falls back to the effective working directory. |
| Consolidate bot or project episodes | `/memloom dream run --scope bot` or `/memloom dream run --scope workspace` |
| List and review | `/memloom pending` lists up to 50 proposals and can fall back to other workspaces when no workspace is active or no matching proposals exist. Check the scope before using `/memloom review accept <id>` or `/memloom review reject <id>`. |
| Import a profile | `/memloom import-user-md [--path <abs-path>]` reads the entire file. New profiles are active globally on creation. There is no `--scope` option. |

## Defaults

| Setting | Target default | Meaning |
| --- | --- | --- |
| `autoCaptureEpisodes` | `true` | Capture key fragments, but ordinary fragments do not directly become long-term knowledge |
| `autoAcceptProposals` | `false` | Leave proposals pending by default. |
| `autoDream` | `false` | Do not call a model automatically; the user triggers organization manually |
| `refreshIndexOnChange` | `false` | Skip routine updates. Hermes still invalidates the old index when switching or leaving a workspace. |
| `redactSecrets` | `true` | Redact secrets before persistence |
| `indexMaxBytes` | `4096` | Bound the size of the first memory index |
| `injectForSubagents` | `false` | Do not repeat fixed context for every subtask by default |

The long-term direction is to add shadow runs, limited autonomy and ordinary unattended operation only after real evaluations meet entry criteria; human takeover, audit, undo and forgetting will not be removed.

## Install

> memloom is **distributed exclusively via this GitHub repository and GitHub Releases (not published to npm)**. `0.6.1` remains a 0.x development release.

Source builds require Node.js `^24.22.3 || >=26.13.1` and `pnpm`. The native Hermes plugin also requires Python `>=3.11`. Verify downloads against [SHA256SUMS.txt](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.6.1/SHA256SUMS.txt).

### Option A: Antigravity (AGY) native plugin

- **From Release (recommended)**: download [`memloom-agy-plugin-0.6.1.zip`](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.6.1/memloom-agy-plugin-0.6.1.zip), extract to `~/.gemini/config/plugins/memloom`, then reload AGY and check that the plugin is enabled. Directory installs need no additional `plugins.json` entry (zero runtime `node_modules` dependencies; requires only local Node.js).
- **From source**:
  ```bash
  git clone https://github.com/JiaMingWang-CN/memloom.git
  cd memloom && pnpm install
  pnpm build:agy && pnpm pack:agy:check   # builds & validates dist/agy-plugin/
  ```
  Install the resulting directory using the [AGY guide](docs/agy.md) and reload the host.

### Option B: DSH (DeepSeek Harness) bundle

The current source targets DSH `0.3.0-rc.4` and declares `engines.dsh` as `^0.3.0-rc.4`. Use the standard DSH mode for `memory_*` tools. The DSH `chat` preset allows only `web_search` and `web_fetch`.

- **From the published `v0.6.1` release** (for DSH `0.3.0-rc.4`):
  ```bash
  dsh plugin --profile desktop add https://github.com/JiaMingWang-CN/memloom/releases/download/v0.6.1/memloom-0.6.1.tgz
  ```
  You can also download `memloom-0.6.1.tgz` and install it from the DSH Plugins page, then restart DSH.
- **From source**:
  ```bash
  pnpm install
  pnpm build          # produces dist/host and dist/client.js
  dsh plugin --profile desktop add link:./
  # or run `pnpm pack` to produce memloom-0.6.1.tgz
  ```
  See [`examples/cordis.patch.yml`](examples/cordis.patch.yml) for a minimal patch config, and `dsh plugin --profile desktop remove memloom` to uninstall.

### Option C: Memloom Desktop (standalone app)

- **Windows `win-x64` installer (no separate Node.js installation required)**: download and run [`memloom-desktop-0.6.1-win-x64-setup.exe`](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.6.1/memloom-desktop-0.6.1-win-x64-setup.exe) to discover and manage both local AGY and DSH stores side by side.
- **Local browser-app mode / build from source**:
  ```bash
  pnpm install
  pnpm run start:desktop   # launches via signed local Node.js + Edge app window (shares desktop-state.json)
  # or build Electron payload, bundled plugins, and Windows NSIS installer:
  pnpm run build:desktop && pnpm run build:desktop:plugins && node scripts/pack-desktop-check.mjs --require-bundled
  pnpm --dir desktop install && pnpm --dir desktop run pack:win
  ```

### Option D: Hermes Agent native plugin (thin plugin + MCP server)

Download [memloom-hermes-plugin-0.6.1.zip](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.6.1/memloom-hermes-plugin-0.6.1.zip) and extract it into `<HERMES_HOME>/plugins/memloom`, keeping both `.hermes-plugin/` and `dist/`. Run the last two commands below to enable and configure the plugin.

For a source installation, run `pnpm install` in the repository root and follow the build and mounting steps below.

```bash
pnpm run build:hermes && pnpm run pack:hermes:check
# Mount the repository root as described in the Hermes guide before continuing.
hermes plugins enable memloom/.hermes-plugin
hermes memloom setup
```

Supports multi-profile 3-layer scopes (shared `global + workspace` + isolated `bot` with backup-first migration), static/dynamic split injection with workspace invalidation, dual `pre_tool_call` security gates (forcing `block` on 4 high-risk operations with `/memloom` guidance when `approvals.mode: off` or `--yolo` is active), direct import of the entire `USER.md` as an active global profile shared across bots (check sensitive content first, the source file is unchanged), no-workspace `bot` capture, and background `ctx.llm` multi-scope two-stage Dreaming with configurable provider, model, and reasoning effort.

See [`docs/agy.md`](docs/agy.md), [`docs/hermes.md`](docs/hermes.md), and [`docs/desktop.md`](docs/desktop.md) for full details.

## Quick start

1. **Write a memory**: in a new AGY, DSH, or Hermes session, ask the agent to remember something (it calls `memory_write`), or create one in **Memloom Desktop** / DSH Settings → Memory. Explicit writes take effect directly.
2. **Recall in a new session**: memloom injects a small memory index before the first request of a new session; the agent can also call `memory_search` for summaries and `memory_read` for the full body and sources.
3. **Organize and review**: use the `memory-dream` / `memory-review` Skills in AGY, `/memory dream` or `Dream now` in DSH, `/memloom dream run` & `/memloom review` in Hermes, or the cross-host **Review Inbox** in **Memloom Desktop**; by default, generated records start `pending` and become searchable only after acceptance or edit-before-accept.
4. **Forget and migrate**. Use `memory_forget` to archive memories and restore them later if needed. Use **Memloom Desktop** to migrate between AGY, DSH, and Hermes profiles.

A typical loop:

```text
> Run typecheck before building, so type errors don't surface at bundle time.
(the agent calls memory_write to store a lesson)

(new session) > We're about to bundle and release. What first?
(the index brings back "run typecheck before building")
```

## Configuration

Canonical defaults live in [`src/core/config.ts`](src/core/config.ts); see [`docs/configuration.md`](docs/configuration.md) for every field. Key defaults in the current source:

| Setting | Default | Meaning |
| --- | --- | --- |
| `autoAcceptProposals` | `false` | Leave proposals pending by default. |
| `autoDream` | `false` | No automatic model organization by default; the user triggers it manually. |
| `refreshIndexOnChange` | `false` | Skip routine updates. Hermes still invalidates the old index when switching or leaving a workspace. |
| `recallMode` | `turn` | Cross-host recall mode (DSH Settings, Desktop host config, AGY `memory_config`, Hermes `/memloom config`, and CLI `--recall-mode`): `turn` supplements new hits for the current question (skipping acknowledgements without re-injecting visible revisions); `baseline` restores the legacy baseline-only frequency without authorizing background model calls. |
| `autoCaptureEpisodes` | `true` | Capture key fragments automatically, but ordinary fragments do not become searchable knowledge directly. |
| `indexMaxBytes` | `4096` | Byte budget for the first memory index. |
| `redactSecrets` | `true` | Redact secrets before persistence. |
| `injectForSubagents` | `false` | Do not repeat fixed context for every subtask by default. |

AGY exposes 24 fields through `${PLUGIN_DATA}/config.json` and Desktop. Hermes exposes 30 through Desktop Host Config, `/memloom config`, and `memory_config`. The `hermes memloom config set` CLI covers automatic runs and model settings. DSH supports profile patch YAML overrides.

```yaml
- insert:
    - id: memloom
      name: memloom
      config:
        autoDream: false
        autoCaptureEpisodes: true
        refreshIndexOnChange: false
```

## Architecture

memloom uses a multi-host layered architecture in one repository, sharing a host-agnostic core (`src/core/` + `src/shared/`) across the AGY native plugin, the DSH bundle, the Hermes Agent plugin, and Memloom Desktop:

- **Shared core (`src/core/` + `src/shared/`)**: owns the six-table schema (memories, episodes, dreams, audit, operation log, session cursors), BM25 search, operation-log crash recovery, capacity and redaction policies, export/import, and two-stage Dream/Organize execution.
- **AGY native plugin (`src/agy/`)**: pairs the shared core with cross-process `.memory.lock` JSON persistence (`${PLUGIN_DATA}/memory.json`), 20 tiered MCP tools, `PreInvocation` / `Stop` / `PreToolUse` Hooks, and bundled Skills in a self-contained `dist/agy-plugin/`.
- **DSH plugin (`src/host/` + `src/client/`)**: registers the `memory` service via a single `MemoryService` (`storageDomain`, default `$DSH_HOME/storages/memory.json`), six model tools, `/memory` commands, and the Settings → Memory UI (`ctx.remote.memory.*`).
- **Hermes Agent plugin (`.hermes-plugin/` + `src/hermes/`)**: Python 3.11+ plugin with no mandatory third-party Python dependencies reusing the 20 tiered Stdio MCP tools with split multi-profile storage (shared `global.json` + isolated `memory.json`), dual `pre_tool_call` security gates (including `approvals.mode: off` hard-block), `/memloom` human commands, async turn capture, and `ctx.llm` background two-stage Dreaming via `auxiliary.memloom_dream` ([`docs/hermes.md`](docs/hermes.md)).
- **Memloom Desktop (`src/desktop/` + `desktop/`)**. Supports the DSH `dsh-unit` format, AGY `agy-flat`, and Hermes split storage. Provides federated search, cross-host migration, DSH concurrent-write protection, and pre-write backups.
- **Consistency & compatibility**: multi-table mutations coordinate via the `operations` state machine and `contentRevision` optimistic concurrency; legacy `dsh-memory` export JSON remains importable.

See [`docs/architecture.md`](docs/architecture.md), [`docs/agy.md`](docs/agy.md), [`docs/hermes.md`](docs/hermes.md), [`docs/desktop.md`](docs/desktop.md), [`docs/memory-model.md`](docs/memory-model.md), [`docs/dreaming.md`](docs/dreaming.md) and [`docs/security.md`](docs/security.md).

## Explicit non-goals

In `0.x`, memloom does not aim at:

- external embedding services or vector databases;
- cloud accounts and cross-device sync;
- team multi-user permission systems;
- replacing host (AGY / DSH / Hermes) historical session-text search;
- changing host session formats or adding private session event types;
- model-weight training or fine-tuning;
- enabling automatic knowledge activation without human review by default.

## Development progress

The current source is in **0.x development** and includes the changes listed under [v0.6.1](CHANGELOG.md#061---2026-12-23). Automated tests cover the following capabilities.

- host-agnostic shared memory core (`src/core/`): domain storage, CRUD, scope isolation, version control, operation log, audit, capacity control, import/export and crash recovery;
- local BM25 retrieval, new-session index injection (baseline and optional delta refresh), whitelisted Episode capture, conditional `worklog(turn)`, spoken "remember" capture in DSH and AGY, and Dreaming / Organize consolidation;
- DSH dream queue startup recovery and cold-session startup reconciliation, failure classification/backoff/process-local pause, health checks, evidence grading, worklog budgets, strong-secret refusal, and per-run undo;
- **Antigravity (AGY) native plugin**: cross-process file-locked JSON persistence, 20 tiered MCP tools, `PreInvocation`/`Stop`/`PreToolUse` Hooks, two-stage organization Skills, and `pnpm build:agy` / `pnpm pack:agy:check` bundle verification ([`docs/agy.md`](docs/agy.md));
- **DSH bundle plugin**: six structured-output tools, `/memory` commands, 4-tab Settings → Memory management page, session-memory usage note, and `engines.dsh` compatibility range;
- **Hermes Agent native plugin (Phase 1)**: multi-profile split storage, 20 tiered MCP tools, dual `pre_tool_call` security gates (including `approvals.mode: off` hard-block), `/memloom` human slash commands, async turn capture, and background `ctx.llm` two-stage Dreaming with configurable provider, model, and reasoning effort ([`docs/hermes.md`](docs/hermes.md));
- **Memloom Desktop**. Discovers and manages DSH, AGY, and Hermes, deduplicates shared Hermes memories and review proposals, and provides DSH concurrent-write protection and pre-write backups. See the [Desktop guide](docs/desktop.md).

The default policy keeps `autoDream=false`, `refreshIndexOnChange=false` and `autoCaptureEpisodes=true`; see [Install](#install) and [Quick start](#quick-start) above.

## Release notes

- **Distribution**. [GitHub Releases](https://github.com/JiaMingWang-CN/memloom/releases) provides all three plugins, the Windows installer and SHA-256 checksums.
- **Changelog**: see [`CHANGELOG.md`](CHANGELOG.md) for detailed release changes.

## FAQ

**Can I rely on memloom for long-term daily use now?**
The published `v0.6.1` is a 0.x development release. The current source is covered by automated tests. Interfaces, configuration, and behavior can still change.

**Will it organize my memories automatically?**
Not by default. `autoDream=false`, so you trigger organization manually (via the `memory-dream` Skill in AGY, `/memory dream` / `Dream now` in DSH, or `/memloom dream run` in Hermes). With `autoAcceptProposals=false`, automatic runs also leave proposals `pending` for review.

**Does "remember this" write immediately?**
DSH and AGY can capture a clear request as an active workspace `preference` or `lesson` if capture conditions are met and the turn has no successful write. In Hermes, ask the agent to call `memory_write` explicitly.

**Do organized memories take effect directly?**
Review is the default. `autoDream` controls automatic runs. `autoAcceptProposals` enables automatic acceptance attempts for Dream and Organize in DSH and Dream only in AGY and Hermes. Automatically accepted records retain derived ownership.

**Does it support semantic or vector search?**
No. Retrieval uses local BM25; there is no vector search and no external embedding service.

**Does memory sync across devices?**
No. Data stays locally in each host's storage path (AGY `${PLUGIN_DATA}/memory.json`, DSH `$DSH_HOME/storages/memory.json`, Hermes `<HERMES_ROOT>/memloom/global.json` and `<PROFILE_HERMES_HOME>/memloom/memory.json`); there is no cloud account or cross-device sync.

**Can different projects or hosts pollute each other?**
Hosts use separate stores by default. Project memories require a matching workspace key. Global records span projects. Hermes bots under one root share global and matching workspace records, while bot memories belong to the current bot. Desktop can display multiple stores together. Migration is explicit.

**How do I back up or migrate memories?**
Use Desktop or JSON snapshots for transfers. Snapshots contain selected memories and episodes, excluding the full audit, operation, cursor and Dream history. `/memory export` returns a summary only. For a full backup, stop writes and copy the underlying stores. Include the shared store and every profile store in dual-domain Hermes deployments.

**Does uninstalling the plugin delete my memories?**
Disabling a host plugin stops injection and capture and preserves memories and session history. When uninstalling Hermes through Desktop, follow the prompt to disable hooks manually for the selected profile if other profiles still use the shared plugin. See the [Desktop guide](docs/desktop.md).

## License

This project uses the [MIT license](LICENSE). Sponsor brand and marks remain the property of their respective owners.

---

<div align="center">

**Let experience remain, so every new session can move forward.**

memloom · Local-first long-term memory · 0.6.1-dev

</div>
