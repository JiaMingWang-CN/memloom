# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The project is in 0.x development and has not published a stable release.

## [Unreleased]

## [0.6.1] - 2026-12-23

### Fixed

- 修复 Hermes 有工作区会话中 `memory_status` 计数（`counts` 与 `health.scopeCounts`）漏计当前 `bot` 作用域记忆的问题：`buildMemoryHealth` 与 `engine.healthForScope` 透传可选 `botKey`，使活跃/待审/归档计数与 `memory_list` 保持一致，同时保持待整理片段（`episodes`）与 Dream 队列诊断仍按主作用域独立计算。

## [0.6.0] - 2026-12-23

本版为 0.x 开发版本。DSH、AGY 和 Hermes 默认按当前用户问题召回记忆。升级后如需恢复原有召回频率，可将 `recallMode` 设置为 `baseline`。现有记忆库无需重建。额外模型调用默认关闭。

### Added

- Hermes 支持精简静态安全规则与按域轮次召回（`recallMode`，默认 `turn`，CLI 支持 `hermes memloom config set --recall-mode <turn|baseline>`）：压缩 `MEMORY_RULES.md` 并保留全部关键安全语义（不可信数据与冲突处理、授权原文读取、主动检索与显式写入、脱敏、三层作用域、审批门禁及 `/memloom` 人工边界），文件缺失、超 4000 码点或缺少安全语义时回退内置精简安全规则（不机械截断）；`pre-llm` 接受可选 `turnId` 并在 `turn` 模式下按 `global`、当前 `bot` 与精确 `workspace` 动态召回（跳过纯确认与同轮重入，受 500 ms 查询软预算与 5 轮补发/64 ID 组重置约束，静态回调不永久压制动态命中）；会话状态与工作区绑定严格按物理 `session_id` 隔离，不再仅凭共享 `conversation_id` 继承其他物理会话索引或绑定。
- AGY 支持按轮召回模式（`recallMode`，默认 `turn`，可经 `memory_config` 切换回 `baseline`）：使用规范化请求指纹（不保存用户原文）、`Stop` 完成标记与 30 秒重入窗口区分新请求与同轮重入，按轮差达到 5 允许再次命中补发，超过 64 个不同 ID 按组重置；就绪后的候选查询与排序受 500 ms 软预算约束（冷启动打开记忆库不计入超时），超时丢弃慢返回并单独记录而不作废已有可见组；读库损坏或校验失败时同代仅作废一次并在恢复后重建一次，换区时即使新库不可用也会优先失效旧组，且保留独立 `autoDream` 提醒。
- DSH 支持按轮召回模式（`recallMode`，默认 `turn`，可回退为 `baseline`）：保留仍有效的历史可见条目，仅按本轮获准的直接用户文本执行本地 BM25 检索（先过滤作用域/有效期再取前 20 候选，最多补 5 条新命中），跳过空白与纯确认输入且不重复注入同一修订；`refreshIndexOnChange=false` 时仍响应新问题命中、压缩恢复与紧急失效，而不触发无关库变更刷新，同时普通冷却不拦截新问题命中。普通增量预算上限收敛为 `min(indexMaxBytes, refreshMaxBytes)`，并在 `visible.refreshBytes + deltaBytes >= refreshResetBytes`（含 0 阈值与相等边界）时触发完整重置。

### Changed

- 三端作用域健康诊断：在 DSH `memory/overview`、AGY/Hermes `memory_status` 与 Hermes `/memloom status`、`dream status` 中新增可选只读 `health` 字段，按授权域输出接入、捕获、整理、召回与备份五阶段状态码、最后成功时间（`lastSuccessAt`）、实际输出字节（`sentBytes`）、当前域计数（`scopeCounts`）、24 小时积压告警（`overdue`）及最近整理细分统计（`outcome`），无观测证据时统一返回 `unknown` / 空映射 / `null`，且不向模型端暴露其他项目路径或统计；同步区分默认导出范围（AGY 无工作区为 `global_only`，Hermes 默认 Bot 为 `bot_only`）。诊断缓存独立存放于可丢弃的 `<root>/health-cache/`，损坏或清理不影响业务与严格存储格式。

- 整理结果细分统计与边界收紧：在独立的可丢弃缓存 `<root>/dream-outcomes/` 中按域保存最近一次整理的新建、更新、重复、未引用、空提案、待审与已激活计数（严格在业务提交后写入，不修改 `MemoryRecord`、`DreamRun`、审计快照或交换格式；丢失或损坏时显示未知，不驱动冷却）。同时收紧 DSH `Organize` 边界使其不借用 Dream 的 `autoAcceptProposals`，在 Dream 提示词中明确禁止将项目约束、临时进展、寒暄或第三方引用写入 `profile`，并拒绝数组根节点及非数组 `memories` / `wikiUpdates` 的非法顶层响应（缺字段与旧 `wikiUpdates` 入口仍保持兼容）。

- Desktop 人工授权与单条后台摘要门禁：新增独立本地授权记录与单条后台摘要任务队列，仅允许 Memloom Desktop 本地可信窗口变更授权（拒绝模型、CLI、MCP 与普通配置入口），并绑定规范化宿主、Profile、数据根、固定供应商、模型与不含认证信息的实际接收端点及代理链。默认关闭；仅授权后新发生的单条写入与正文编辑可派发，批量导入、合并与自动捕获始终本地提取。派发前与回写前均复核授权代次与作用域代次，按 Profile 串行去重，单次超时后回退本地且不自动重试；无法核实固定路由或隔离上下文时（含 AGY 档位提示）禁用开启并仅本地提取。

- Dream 同次派生摘要与可丢弃缓存：Dream 提案请求（含 DSH `wikiUpdates` 兼容项与严格 MCP `memory_dream_commit`）支持每条可选的 `summary` 字段；Organize 保持不变（严格 MCP 继续拒绝额外字段）。候选摘要经本地安全校验后写入独立于 `MemoryRecord`、`DreamRun`、审计快照与交换格式的 `<root>/summary-cache/` 缓存，按 `domain`/`scope`/`id`/`revision`/`hash`/`rules`/`epoch` 精确匹配；编辑、拒绝、撤销、删除、清空或全量失效时原子轮换代次并丢弃迟到写入，缺失、冲突或缓存损坏时自动回退本地安全摘要提取，不为摘要额外重跑模型。

- 本地安全摘要与工作日志去重：索引摘要按本地规则提取并校验（含中日韩 120 码点、其余 240 码点上限，先脱敏并拒绝危险标记与未在原文出现的受保护信息，优先完整保留含数字/版本/百分比/比较符/否定禁令/“待批准”状态的原句，超长退回标题与 `memory_read` 读取指引）；摘要指纹基于实际输出计算，统计与搜索片段保持不变；工作日志去除独立应答前缀（如“明白”“已收到”）与重复日期、跳过纯寒暄，并仅在同作用域 `daily.sourceEpisodeIds` 完整覆盖或双方非空完整来源坐标集合完全一致时抑制重复 `turn` 展示。

- 设置面板与启停代次：在 DSH 设置面板、Memloom Desktop 宿主配置页、AGY `memory_config`、Hermes `/memloom config set recallMode` 及 CLI `--recall-mode` 统一暴露 `recallMode`（`turn` / `baseline`，默认 `turn`，下轮生效，并提示切回 `baseline` 不会自动授权后台模型调用）；通过数据根下独立 `.recall-epoch.json` 状态文件与变更中标志在 `enabled` 切换时轮换启停代次，确保禁用期间无 Hook 运行或写入中断时重新启用后仍保守重建会话基线，禁用期 Hook 零写入。

### Fixed

- 修复 AGY 与 Hermes 的 `memory_status` 跨工作区元数据泄露。同域已有 Dream 运行时再次准备返回 `MEMORY_CONFLICT`，其他域不受影响。
- 修复 Hermes 补充条目超限误登记、失效遗漏及换区旧请求回写，修复 DSH 与 AGY 跳过失效核验的问题。补充真实捕获与召回诊断。
- 接通 Dream 摘要写入、审阅和召回，拒绝否定对象及数值条件被交换的摘要。Desktop 后台摘要限明确授权的 Hermes 本机固定端点，以及通过 Desktop 发起的单条新建和正文编辑。
- 修复性能测试继承用户数据目录、Hermes 请求未命中及计时口径问题。回退测试使用冻结的 0.5.0 契约，可在浅克隆和源码归档中执行。
- 修复旧 Dream 认领在超时回收或重新认领后迟到结算可能覆盖新任务归属的问题：在标记片段为 `processed` / `skipped` 或释放回 `failed-retryable` 时均校验当前状态仍为 `processing` 且 `dreamId` 匹配当前任务，并统一让两阶段空提案提交复用同一守卫；同时补齐三端写失败游标回退、同文不同轮、同轮重放、并发认领抢占取消、无有效工作区不伪造成功及 DSH 防抖取消/卸载后不再入队的回归测试。
- 修复 AGY 开启 `autoDream` 后无法发现开启前或其他会话已捕获积压的问题：提醒时间与待检查标志改为按数据根与工作区独立持久化并跨进程串行认领（不与记忆库锁或会话锁嵌套），提醒本身不清空队列，未认领且跨过 `autoDreamMinIntervalMs` 后下一次符合条件的 `PreInvocation` 会重新提醒一次；资格判定复用统一 `dreamLookbackDays` 时间窗，冷却排除 `organize`、`queued`、`cancelled` 及 `episodes === 0` 的完成运行。同时保持 `enabled=false` 时 `Stop` 完全早退不写状态，`enabled=true` 但关闭捕获时仍记录轮次完成标志，并保留 AGY 无工作区门禁。
- 修复 DSH 自动 Dream 空预检占用冷却与持久化空队列项的问题：将自动候选核验（统一使用 `dreamLookbackDays`，默认 7 天，有显式 `since` 时取较晚者）前移至入队与写冷却之前，并在启动积压检查与实际执行时复用同一时间窗；空批不再持久化 `queued` 记录、不再创建运行操作也不推进冷却，冷却仅在实际认领片段后起算并保留实领 `episodes`（含失败终态）。排队后失去候选或重启恢复的过期自动 `queued` 项直接取消且不调用模型，认领竞争输家结清运行操作并取消，不遗留 `planned` 记录；手动、rebuild 与冷回填原范围保持不变。
- 统一 Hermes 自动 Dream 的回看窗口、认领与冷却判定：预检与认领共用 `dreamLookbackDays`（默认 7 天，含边界时刻 `createdAt === cutoff`），仅计入同域 `new`/`failed-retryable` 片段且先过滤再截断批量上限；自动请求传入更早的 `since` 时收敛到窗口起点，公开 MCP `trigger=auto` 的空批次兼容返回保持不变。Hermes 内部自动 `dream-prepare` 在域锁内复核同域运行中任务与有效候选，无候选或已有运行任务时直接返回 `{ ok: true, reason: "no_candidates" | "already_running" }`，Python 端在读取 `dreamId` 前识别并跳过空提交与模型调用；冷却计算排除 `organize`、`queued`、`cancelled` 及 `episodes === 0` 的完成运行，保留失败退避。
- 修复 Hermes 双组投递与捕获结束汇合问题：静态、项目与非项目补充索引在会话状态中分别维护，切换工作区仅重置 `workspace` 组；`render-system-prompt` 与 `pre-llm` 先登记待投递意图并返回票据，仅在 Python 最外层校验最终输出后调用 `confirm-delivery` 确认（失败或未确认时下轮重放重置）；`post_llm_call` 与 `on_session_end` 优先按物理 `session_id`（不以可继承的 `conversation_id` 替代）、Profile 与 `turn_id` 有界汇合且支持乱序/重复去重，缺少稳定轮次标识时跳过捕获并记录 `missing_turn_identity`（不再以时间戳兜底）；`turn-capture` 改用跨进程会话锁按字段合并写入。
- 修复 AGY 短进程并发写入会话状态时相互覆盖工作区、捕获轮次或待整理标志的问题：按会话加跨进程互斥锁并原子合并更新（不与记忆库锁嵌套），并改为在 Hook 输出流成功刷新后才确认本次投递票据；旧票据会被拒绝，未确认或管道写入失败时下一轮自动按重置重建。
- 修复 DSH 在 `pre-step` 中使用历史首问而非本轮获准直接用户文本检索的问题，避免旧话题遮住当前查询且空批不再复活旧查询。
- 修复 AGY 索引候选二次读取拒绝合法 `global/profile` 记录的问题，统一按共享全局类型校验与工作区隔离检查。
- 修复 Hermes 普通增量刷新忽略 `refreshMinIntervalMs` 冷却，以及普通预算重置将 `urgent` 固定为 `true` 并在折叠时丢失 `refreshedAt` 导致绕过冷却间隔的问题。
- 修复 DSH、AGY 和 Hermes 在索引重置时可能超出字节预算或把被裁剪条目误记为已可见的问题。重置渲染现在先转义再计量 UTF-8 字节（上限 `min(indexMaxBytes, 4096)`），优先保留失效信息并在清单超限时改用按组标识的整组失效声明，单条过长退化为标题与 ID，持久化来源仅记录实际交付的条目。
- 修复 Hermes 在静态提示词超过 4000 个字符时跳过整段规则和记忆索引的问题。会话只记录预算内的完整索引条目。

## [0.5.0] - 2026-12-18

### Added

- Memloom Desktop discovers the default and named Hermes profiles, opens each profile's shared and local stores together, and supports memory management, review, audit, and migration with DSH and AGY.
- Desktop manages Hermes plugin installation, updates, and removal for the selected profile, and edits its 30 settings with Dream model settings synchronized to Hermes YAML. The release includes a standalone Hermes ZIP alongside the AGY ZIP, DSH bundle, Windows x64 installer and SHA256SUMS.txt.

### Changed

- Desktop counts each shared Hermes record once across search, workspace totals, overview, and review. Rebuild and purge default to the selected bot, with explicit confirmation required to include the shared store.
- Updated the DSH compatibility baseline to `^0.3.0-rc.4` and the repository Node.js requirement to `^24.22.3 || >=26.13.1`. Use the published `v0.4.0` bundle with DSH `0.2.2-rc.5` if you need the previous host baseline.

## [0.4.0] - 2026-12-18

### Added

- Unified 3-layer scope (`global` / `bot` / `workspace`) × 5-type (`profile` / `preference` / `lesson` / `wiki` / `worklog`) memory model across shared core (`src/shared/`, `src/core/`):
  - Enforced the 3×5 scope-type compatibility rules (`global`: `profile`/`preference`; `bot`: all except `profile`; `workspace`: rejects `profile`, defaults `preference` to `bot` in Hermes while keeping DSH/AGY and legacy `workspace + preference` records fully readable, editable, searchable, and exportable).
  - Added high-priority `profile` section to memory index composition (`INDEX_RULES_VERSION = 3`, up to 5 `profile` entries) plus static/workspace split index composers (`composeStaticMemoryIndex`, `composeWorkspaceMemoryIndex`) and unconditional workspace-exit invalidation (`renderReset(..., { exitedWorkspace })`).
  - Extended exchange export/import (`botMapping`), multi-scope Dreaming (`bot` + `workspace` routing and `global` / `bot` proposal targets), and `MemoryEngine` scope visibility and authorization checks.
- Hermes Agent 3-layer Bot & Workspace memory upgrade (`src/hermes/`, `.hermes-plugin/`):
  - Upgraded `SplitFileMemoryDomain` to store both `global` and shared `workspace` memories in `<HERMES_ROOT>/memloom/global.json` while isolating `bot` memories, episodes, cursors and new Dream runs in `<PROFILE_HERMES_HOME>/memloom/memory.json`, with backup-first idempotent upgrade migration. Audit and operation records follow the owning domain.
  - Implemented static/dynamic split context injection (`render-system-prompt` freezing only `global + bot` for KV prompt cache stability; `pre_llm_call` managing dynamic workspace context and unconditional invalidation on workspace switch or `/memloom workspace clear` even when `refreshIndexOnChange=false`).
  - Enabled no-workspace session turn capture into `bot` scope and multi-scope background Dreaming (`dream-check`/`dream-prepare`/`dream-commit`) with per-`(hermes_home, scope_key)` single-flight locks and cooldown isolation.
  - Added `/memloom import-user-md` and `hermes memloom import-user-md`. Both read the full file without changing it and write a single global `profile` memory. New records are active immediately and shared across bots.
- DSH, AGY, and Memloom Desktop compatibility (`src/host/`, `src/client/`, `src/agy/`, `src/desktop/`):
  - Enabled `profile` type across DSH tools/UI, AGY MCP tools, and Memloom Desktop (with `bot` scope hidden by default in DSH/AGY and viewable/filterable/migratable in Memloom Desktop).

### Fixed

- Reject duplicate episode IDs and conflicts with episodes outside the replace scope before deleting target data.
- Persist shared Hermes memories before removing legacy profile copies so interrupted migrations can retry safely.
- Map Desktop bot memories and episodes to bots in merge and replace migrations. Exclude the global-only profile type when editing bot memories.

## [0.3.0] - 2026-12-16

### Added

- Hermes Agent Phase 1 adapter (`src/hermes/`, `.hermes-plugin/`, `scripts/build-hermes.mjs`, `scripts/pack-hermes-check.mjs`, `docs/hermes.md`):
  - Multi-profile split storage (`SplitFileMemoryDomain`) sharing global `preference` records (`<HERMES_ROOT>/memloom/global.json`) while isolating per-profile workspace data (`<PROFILE_HERMES_HOME>/memloom/memory.json`) with deadlock-free lock ordering (`global` before `profile`) and clone-drift `profileDataDir` verification.
  - Reused 20-tool Stdio MCP Server (`dist/hermes-plugin/bin/mcp-server.mjs`), 3 shared Skills (`memory`, `memory-dream`, `memory-review`), non-interactive `hermes memloom {setup,status,config}` CLI commands, and bundle/injection-scanner validation (`pnpm build:hermes`, `pnpm pack:hermes:check`).
  - Session prompt baseline injection (`register_system_prompt_section`) and optional incremental `pre_llm_call` index refresh with zero-Node fast-skips for subagents, cron jobs, and non-first turns when refresh is disabled.
  - Dual `pre_tool_call` security gates: pure-Python atomic `.runtime-nonce` host context injection (`__hermesHostContext`) followed by fail-closed approval gating with per-call unique `rule_key` (`memloom:<tool>:<12hex>`) and mandatory `block` downgrade for `memory_review`, `memory_delete`, `memory_purge`, and `memory_import(mode="replace")` when `approvals.mode == "off"` or `--yolo` is active, paired with the human-only `/memloom` slash command (`status`, `pending`, `review`, `delete`, `purge`, `import`, `workspace`, `config`, `dream`).
  - Non-blocking background `post_llm_call` turn capture (`src/hermes/turn-capture.ts`, `capture-turn`) with strict field whitelisting, `mcp__memloom__*` self-tool filtering, secret redaction, `(sessionId, turnId)` cursor deduplication, and conditional `worklog(turn)` creation.
  - Background `ctx.llm` two-stage Dreaming (`.hermes-plugin/dream_runner.py`, `memloom_dream` auxiliary task slot, `on_session_end` single-flight trigger, and `dream-check`/`dream-prepare`/`dream-commit`/`dream-fail`/`config-sync` CLI commands) with configurable `dreamModelMode`, `dreamProvider`, `dreamModel`, and 8-level `dreamReasoningEffort` synced to `auxiliary.memloom_dream` and strict `pending` proposal staging.

## [0.2.4] - 2026-12-06

### Changed

- Aligned Dream and Organize system prompts (`src/core/dream-prompt.ts`) with the primary language of the user's episodes/memories (while preserving verbatim code identifiers, file paths, commands, error codes, and proper nouns, and encouraging bilingual search tags when helpful) to prevent Chinese BM25 recall misses caused by English-language drift.
- Kept `zod` aligned with the DSH packages (`4.6.6`) instead of overriding via `pnpm-workspace.yaml`, fenced Dependabot's `zod` ignore rule to version updates only (keeping security alerts enabled), and documented the `zod`/DSH alignment rule in `CONTRIBUTING.md` and `src/remote-spec.ts`.

### Fixed

- Fixed AGY default data-path resolution and Memloom Desktop store discovery (`src/agy/paths.ts`, `src/desktop/platform/win32.ts`, `src/desktop/registry.ts`, `src/desktop/plugin-manager.ts`) to use the real Antigravity `plugin_data` locations (`~/.gemini/antigravity/plugin_data/memloom`, plus automatic discovery of existing `antigravity-cli` and `antigravity-ide` stores) while preserving backward-compatible fallback for legacy `~/.gemini/config/plugin-data/memloom`.
- Unified aborted/cancelled/interrupted turn filtering in `src/core/capture-filter.ts` (`isInterruptedTurnOutcome`) and wired it into DSH `src/host/capture.ts` and AGY `src/agy/transcript-capture.ts`, fixing DSH `outcome: "aborted"` turns leaking into the episode queue without user corrections.
- Hardened AGY `transcript.jsonl` capture and `Stop` hook (`src/agy/transcript-capture.ts`, `src/agy/hook-cli.ts`) to suppress dream/organize subagent self-capture (even when reporting back via `send_message`), skip empty-prompt noise turns without file edits/failures/corrections, advance `turn` numbers monotonically across multi-stop continuations, and avoid setting `pendingAutoDreamCheck` on inferred subagent sessions.
- Bounded hung CI workflow steps with explicit job/step timeouts and cancelled superseded pull-request runs in `.github/workflows/ci.yml`.
- Invoked `pnpm pack` via `spawnSync` shell matching `pack-check` on Windows CI runners in `scripts/build-desktop-plugins.mjs`, and skipped private local design-spec assertions in `tests/unit/docs-consistency.test.ts` when `docs/specs/` is absent.

## [0.2.3] - 2026-11-28

### Added

- Memloom Desktop bundled plugin pipeline (`scripts/build-desktop-plugins.mjs`, `src/desktop/bundled-plugins.ts`, `extraResources` isolation, and NSIS pre-extract cleanup) delivering same-version AGY plugin files and DSH `.tgz` tarball alongside the desktop build with `--require-bundled` version-lock verification.
- Cross-host plugin lifecycle manager (`src/desktop/plugin-manager.ts`): one-click install, SemVer sync, and uninstall for AGY (atomic staging/backup swap, symlink protection, selective `plugins.json` pruning, fail-closed corrupt JSON handling) and DSH (multi-profile selector, fail-closed running process gate, allowlisted `dshCliPath`, safe Node 24 Windows `.cmd` invocation, legacy `dsh-memory` migration) while strictly preserving `memory.json` and user data.
- In-app GitHub Releases updater & post-restart plugin sync coordinator (`src/desktop/updater.ts`, `UpdateModal.tsx`, global sync retry banner): mandatory fail-closed `SHA256SUMS.txt` verification, cancellable streaming download with `.part` cleanup, installer spawn-confirmation rollback, single-instance lock (`app.requestSingleInstanceLock()`), Electron-only `pendingPluginSync` reconciliation (strictly read-only ignored in `local-bridge` mode), and online plugin updates for `start:desktop`.

## [0.2.2] - 2026-11-27

### Added

- Shared transient-noise capture filter (`src/core/capture-filter.ts`): filters out transient/generic tool errors (`UNKNOWN`, `UNKNOWN_TOOL`, `FS_NOT_FOUND`, `FS_EDIT_NOT_FOUND`, `SEARCH_FAILED`, `WEB_PROVIDER_ERROR`, timeouts, rate limits) and interrupted/cancelled turns without user corrections in both DSH capture and AGY `transcript.jsonl` capture.
- Host plugin installation & enabled status probing in Memloom Desktop (`probeDshPluginStatus` and `probeAgyPluginStatus`), persisted on `RegisteredClient.pluginStatus` and displayed in the left host rail and Host Config header card.
- AGY subagent model tier configuration (`dreamSubagentModel`, default `'flash'`, across `flash_lite` / `flash` / `pro` / `inherit`) editable via `memory_config` (24 fields) and Memloom Desktop's AGY Host Settings segmented control, returned as `recommendedSubagentModel` by `memory_dream_prepare` / `memory_organize_prepare`, and recorded on `DreamRun.model`.
- AGY native Hook-driven `autoDream`: when `autoDream: true`, `Stop` flags `pendingAutoDreamCheck` after capturing episodes and `PreInvocation` injects a `[Memloom autoDream]` reminder to spawn a background subagent with the configured `dreamSubagentModel` once `autoDreamMinIntervalMs` elapses (preserving zero-read fast-skip otherwise).

### Changed

- Tightened Dream quality and deduplication across DSH and core engines: Dream runs now allow empty `{"memories":[],"wikiUpdates":[]}` outputs, mark unreferenced or empty-run episodes as `skipped` instead of `failed-retryable`, enforce `worklogCapture: 'off'` in Dream system prompts/schemas/validation, include existing `pending` proposals in `collectRelated` (`|pending`), and instruct models to skip transient errors, aborted tasks, one-off status snapshots, and unverified guesses.

## [0.2.1] - 2026-11-26

### Fixed

- Fixed Memloom Desktop showing empty lists and flashing pending review badge when memories live in workspace scope (`0.2.1`): `MultiClientService.list()` now defaults omitted `workspaceKey` to `'all'`; `ReviewView` explicitly passes `workspaceKey: 'all'`, sums `res.total`, and guards `onPendingCountChange` against transient host failures; `MemoriesView` defaults `statusFilter` to `'all'` with inline status pills; `DesktopApp` displays `ov.counts.stored` in the host rail; responsive `theme.css` breakpoints prevent narrow-viewport list/search squeezing; `HostLogo` uses crisp `<clipPath>` + radial gradients for AGY color vibrancy; and `buildEdgeLaunchArgs()` passes `--disable-extensions` to keep browser extension scripts out of the app console.

## [0.2.0] - 2026-11-26

### Added

- Host-agnostic shared memory core (`src/core/`) with abstract storage contracts, canonical configuration validation, pure index folding/refresh protocol, and `MemoryEngine` supporting two-stage Dreaming and Organize (`prepare` / `commit`).
- Antigravity (AGY) native plugin adapter (`src/agy/`): cross-process file-locked JSON persistence (`${PLUGIN_DATA}/memory.json` with atomic writes, corruption-tier backups, and mtime/hash reload), hot-reloaded `config.json`, and 30-day expiring session state cache.
- Authoritative AGY workspace resolver (verified `PreToolUse` host context nonce, MCP `roots/list`, and session anchor with strict global-only degradation) and 20 tiered MCP memory tools (12 regular + 8 sensitive management tools) served over a zero-dependency Stdio JSON-RPC 2.0 MCP server.
- Unified AGY Hook CLI for `PreInvocation` (baseline index injection with fast-skip and optional delta refresh), `Stop` (whitelisted incremental capture from `transcript.jsonl`), and `PreToolUse` (`force_ask` confirmation gate for sensitive tools and cross-workspace/`scope: 'all'`/`outputPath` escalations, fail-closed on errors).
- Self-contained AGY plugin build (`pnpm build:agy` -> `dist/agy-plugin/` with `plugin.json`, `mcp_config.json`, `hooks.json`, bundled `bin/mcp-server.mjs` and `bin/hook.mjs`, rules, and `memory` / `memory-dream` / `memory-review` skills), bundle validator (`pnpm pack:agy:check`), and AGY plugin guide (`docs/agy.md`).
- Shared core management extensions (`src/core/`): `openReadOnly()`, management-mode `ManagementSearchIndex`, and `MemoryEngine` management methods (`overview`, `view`, `manageCreate`, `manageUpdate`, `manageDelete`, `manageRestore`, `manageReview`, `searchManagement`, `listWorkspaces`) preserving full DSH/AGY backward compatibility.
- Memloom Desktop (`src/desktop/`): lossless `dsh-unit` (`{ unit, global, tables }`) and `agy-flat` storage envelopes, `DshFileDomain` with pre-write SHA-256 external-change checks and 20-snapshot automatic backups, `PlatformAdapter` with fail-closed Windows DSH process detection, `WriteGuard` concurrency state machine (`writable` / `readonly-dsh-running` / `force-unlocked`), `ClientRegistry`, and `MultiClientService` (single-store management, fault-isolated aggregate read-only search, and direct/wizard cross-client migration).
- Hardened Electron Main/Preload/Renderer shell (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, `zod`-validated IPC, native-dialog `AuthorizedPathBook`, light/dark/system themes, and zh/en locales) reusing `src/client/` components.
- Isolated Windows `win-x64` NSIS installer `.exe` packaging (`scripts/build-desktop.mjs`, `scripts/pack-desktop-check.mjs`, `desktop/package.json`, `desktop/electron-builder.yml`, and `docs/desktop.md`), with strict DSH/AGY/Desktop artifact boundary checks in `scripts/pack-check.mjs`.

### Changed

- Redesigned Memloom Desktop renderer UI (`src/desktop/renderer/`) with an independent `--ml-*` paper-and-ink light/dark dual-theme floating-island workbench, zero native form/dialog controls (`Dropdown`, `Checkbox`, `Switch`, `DetentedSlider`, `NumericStepper`, `SegmentedControl`, `Modal`, `ToastHost`), five rebuilt workflows (`Memories`, `Review`, `Migrate`, `Dreams & Audit`, `Host Config`), `Ctrl+K` command palette, equal first-class DSH and Antigravity (AGY) host treatment with official vector DSH whale and AGY color logos (`HostLogo` / `HostTag`), and bumped package/plugin/desktop release version to `0.2.0`.
- Replaced the temporary gradient brain logo with the new `Warp & Weft M` brand identity (`#182430` Loom Indigo + `#C85A28` / `#E57A44` Weft Amber/Copper): updated root `icon.svg` (used by DSH bundle and `dist/agy-plugin/assets/logo.svg`), monochrome `currentColor` `MemoryIcon`, Desktop top-bar `BrandLogo`, pure-Node `256x256` PNG-in-ICO desktop icon generator in `scripts/build-desktop.mjs`, and theme-adaptive light/dark horizontal header marks in `README.md` and `README.en.md` (`assets/logo-horizontal-light.svg`, `assets/logo-horizontal-dark.svg`).
- Renamed the project from `dsh-memory` to `memloom` (Memloom) to reflect multi-host support across DSH and Antigravity, while keeping backward compatibility for legacy `dsh-memory` export JSON, session index sources, local-storage keys, and `DSH_MEMORY_*` environment variables.
- Extracted host-agnostic memory logic from `src/host/` into `src/core/` with ESLint import boundaries forbidding `@deepseek-ai/*` in `src/shared/`, `src/core/`, and `src/agy/`, while preserving `src/host/` exports, DSH behavior, and strict DSH `.tgz` bundle isolation in `scripts/pack-check.mjs`.

### Fixed

- AGY `roots/list` `file:` URIs are parsed host-independently in the workspace resolver instead of via `fileURLToPath`, so Windows drive roots (`file:///C:/ws`) resolve to the lowercase drive key on every host (previously `/c:/ws` on POSIX, breaking CI and workspace scoping on non-Windows hosts); UNC roots (`file://server/share`) keep `//server/share` semantics.

## [0.1.3] - 2026-11-24

### Changed

- Tightened `memory_write` tool description and dreaming system prompt rules to forbid copying or summarizing already auto-loaded docs (`AGENTS.md`, `CLAUDE.md`, `README`, or injected skills lists), keep each memory concise on a single independent topic, and avoid filling the store when given a broad memory request with no new findings.
- Made `memory_search` parameter `query` optional: omitting `query` or passing whitespace lists visible active, unexpired memories ordered by `pinned`, `importance` descending, and `updatedAt` descending without incrementing `matchCount` or `useCount`, and marked `memory_search` and `memory_read` concurrency-safe (`isConcurrencySafe`).

### Fixed

- Upgraded all six memory model tools (`memory_search`, `memory_read`, `memory_write`, `memory_forget`, `memory_dream`, `memory_organize`) from raw JSON string output schemas to strict DSH structured object schemas (`additionalProperties: false`) with JSON text rendering in `output.render`, preventing `TypeError` when PTC (`run_code`) callers access result properties directly.
- Filtered `memory_*` tool failures/recoveries and `run_code` wrapper errors out of episode capture, added PTC sub-dispatch (`tool/ptc-dispatch`) capture for real business file edits, deliveries, completions, failures and recoveries with whitelisted-key redaction, and skipped `turn` episodes on pure memory-maintenance turns.

## [0.1.2] - 2026-11-22

### Fixed

- Added `autoAcceptProposals` and `dreamIdleDelayMs` to `EDITABLE_CONFIG_FIELDS` in `MemoryService.updateConfig` so saving Settings changes no longer fails with `memory/invalid`, and removed the inline secondary confirmation when enabling `autoAcceptProposals`.

## [0.1.1] - 2026-11-22

### Added

- Added an opt-in `autoAcceptProposals` setting (default `false`) so dream/organize proposals can be applied immediately while keeping `ownership='derived'`, superseding archive order, redaction, and per-run undo; exposed `dreamIdleDelayMs` and `autoDreamMinIntervalMs` in seconds in the Settings UI.

## [0.1.0] - 2026-11-22

### Added

- Installable DSH Host bundle with a single `MemoryService` and `memory` service registration.
- Memory domain: six storage tables, zod record schemas and `contentDigest`.
- `MemoryStore` CRUD, `contentRevision` optimistic concurrency, scope isolation and audit.
- Crash-recoverable `OperationRunner` with the design's operation matrix, request dedupe and `dream.undo` continuation.
- Capacity rules, retention, secret redaction, export/import, `rebuild` and `PURGE <scopeKey>`.
- Minimal audit records for permanent delete, purge and rebuild so deleted content is not retained.
- Plugin-internal tokenizer (Latin words plus CJK unigram/bigram) and a BM25 retrieval index that only covers `active`, non-expired memories in the current workspace or global `preference`.
- Explicit model tools `memory_search`, `memory_read`, `memory_write` and `memory_forget`, registered through `defineTool` on the Host tool registry and disposed with the service.
- `MemoryService` retrieval API (`search` / `read` / `write` / `forget` / `restore`) with workspace identity derived from `ctx.workingDirectory.ensure(agent)`.
- Explicit writes redact secrets in title, body, tags and source-reference quotes before persistence; `scope='global'` is limited to `preference`.
- Search hits increment `matchCount` only; `memory_read` increments `useCount`, keeping statistics separate from content revisions.
- Recall index injection: a new session receives one durable, replayable baseline (global preferences, high-priority workspace lessons, request-relevant BM25 candidates and recent daily work) rendered inside `indexMaxBytes`, with memory text escaped and marked as untrusted background knowledge.
- Optional `refreshIndexOnChange` delta refresh using the persistent `add` / `replace` / `remove` / `reset` source protocol; removes are preserved, an over-budget or accumulated delta becomes a full reset, and non-urgent updates wait in the inbox without waking the agent.
- Index state is rebuilt from the durable session surface across resume, compaction and workspace switches; an incompatible scope, protocol or budget identity produces a reset rather than guessing the old state.
- Episode capture over `session/event` and `tools/result`: whitelisted, redacted turn/tool-failure/tool-recovery/user-correction episodes; `autoCaptureEpisodes=false` disables every automatic write.
- Conditional `worklog(turn)` generation for completed turns with a file change, delivery, correction or explicit completion result; system-derived, active, and not part of the initial resident index (recent turn worklogs may still fill the recent-work slot).
- Dreaming engine: serial queue, fixed or follow-session model selection with reasoning override, one repair retry, strict JSON validation, and all lesson/wiki/worklog(daily) outputs written as `pending` derived records.
- Stable `proposalKey` dedupe plus semantic duplicate linking (update an existing pending proposal, never overwrite active/archived) and body-hash/Jaccard ordinary merge.
- Manual `memory_dream` tool and `/memory` command (`status`, `search`, `dream`, `forget`, `export`), plus per-dream undo that skips user-edited records and stats-only changes.
- Automatic dreaming behind `autoDream=true`: per-workspace debounce and minimum interval on a global serial queue, plus cold-session cursor backfill that advances only after a completed dream.
- Settings → Memory management page with `settings.section` and `settings.section.icon`: list/filter by type and status, paging, detail/edit, accept/reject/edit-before-accept review, a new-memory dialog, `Dream now`, run status with cancel/undo, export/import with workspace mapping and a visible import report, and a config sub-page, with zh/en copy and theme tokens only.
- `memoryUsage` read-only session projection (`stateVersion=1`), surfaced as a small session-memory note in `conversation.chat.assistant-actions` beside the token-usage/time metadata. The memory tools keep DSH's native tool-call rows (like `memory_read`) instead of custom `tool.call.toolview` cards.
- `memory/undoDream` Remote endpoint so the management page can undo one dream run through the same `dream.undo` operation the Host already used.
- DSH compatibility declared through `engines.dsh` (`^0.2.2-rc.5`) with range peers, a `prepack` build hook and a `pack:check` CI step.
- Full-store organization (`memory_organize` and `/memory organize`): reads up to 60 active memories in the current scope, asks the model for merge/replacement proposals that must cite a non-empty `supersedes` list of supplied ids, writes every output as `pending`, and archives every superseded active record when the proposal is accepted.
- Spoken "remember" requests: when the user explicitly asks the agent to remember something and the model did not call `memory_write` in that turn, capture now writes an `active` memory directly (`preference` for stable-preference wording, `lesson` otherwise), reuses an existing active record with the same title, and ignores negated forms such as "不要记住".
- CI on Windows, macOS and Ubuntu with Node 24.x; MIT license and repository documentation.

### Changed

- Reorganized the Settings → Memory UI into a four-tab layout (`Memories`, `Review`, `Import & Export`, `Settings`) with a stable header action bar, clickable overview counts and an index-budget meter; added server-side keyword search (`ListRequest.query`), pill filters, user-tag display, unified centered modals with pinned footers and inline unsaved-change confirmation, line-level proposal diff comparison with sequential review and save-and-accept, drag-and-drop import preview, grouped horizontal settings with minute/KB units, boundary-aware `Select` popovers, and non-zero session memory usage notes.
- Standardized distribution as a GitHub plugin (GitHub repository and GitHub Releases carrying the packed `.tgz` bundle) with no npm package publication (`private: true` retained in `package.json`).
- Retarget the plugin to DSH `0.2.2-rc.5`: the peer range is `^0.2.2-rc.5`, `engines.dsh` declares the same range, and the development dependencies pin that release. The suite, typecheck, lint and build pass on it, and a fresh `remove_bundle` → `install_bundle` cycle loads the Host service and every Client registration.
- Dreaming prompts now apply evidence grading and recording rules: user-stated content is evidence with an episode citation, unsupported assistant claims are marked unverified or omitted, one memory covers one topic, and only what the environment cannot give back is recorded. Pre-computed health checks (pending episodes, duplicate tool failures, pending proposals, duplicate titles, missing daily worklogs) are included as prompt hints without changing the output JSON.
- The recent-work index now prefers daily worklogs and, when fewer than three exist, fills the remainder with recent turn worklog records (`worklog(turn)`) created in the current workspace within the last 7 days, at most three entries in total, titles and dates only (approved design D1, v2.4).
- The `memory_write` tool description now states when to write: only durable knowledge the environment cannot give back, never task progress or code/config values, and search first then update an existing memory instead of duplicating it.
- Dream related memories are now ranked by BM25 over the claimed batch, falling back to the visible active set only when the batch has no text, and rendered with their ids and importance so `supersedes` can reference real records.
- The Settings page resolves its initial workspace from the last explicit choice (persisted in browser storage), then the most recently active session's workspace (the current project, via a new `memory/activeWorkspace` Remote call), then the registry's most recently updated row; stale choices fall back to the next candidate.
- Active-capacity overflow archives the lowest-importance non-pinned **derived** record first, breaking ties by the oldest `updatedAt`; user-owned and pinned records are never archived automatically, so a full active set refuses the write instead of demoting user data.
- The management page filters by type and status, pages the list, loads pending proposals independently of the visible page, and maps file workspaces to local workspaces before a replace import.
- Remote management failures now use stable `memory/conflict`, `memory/not-found`, `memory/invalid`, `memory/forbidden`, `memory/capacity` and `memory/unavailable` codes with the domain code in `details.code`, so the Client can localize them and detect concurrent edits.
- `rebuild` now replays the scope's recent cold sessions within `rebuildLookbackDays` (or `since`) after resetting derived data, and queues a `rebuild` dream when it captured anything.
- `redactSecrets` now names its exact scope: explicit writes, dreaming and import honour it, while capture and worklog text are always redacted.
- The recent-work index takes at most 5 global preferences and 3 high-priority workspace lessons, matching the implementation.
- Search applies type weights: preferences outrank lessons and wiki entries, and worklogs rank below durable knowledge at equal BM25 relevance.
- Time-based retention also runs every six hours while the service stays loaded, not only at startup.

### Fixed

- Preserved `this` binding when invoking host `locale.subscribe` and `ctx.effect` in the Client bundle, preventing slot crashes against class-backed DSH host services.
- Hid the Archive action and confirmation bar in `MemoryDetail` when inspecting an already archived memory, leaving only Restore.
- A failed permanent-delete operation strips its content snapshots, so an aborted delete cannot retain the body it was removing.
- Pending and archived creates no longer consume an active-capacity slot, and an Accept checks the freed superseded records before archiving anything, so a failed Accept leaves no partial side effects.
- The Host declares the `typert` registry in its inject set, so the Remote descriptor registration has an explicit dependency instead of silently skipping a service that is not ready yet.
- Plugin warnings (dropped captures, failed spoken-memory writes, failed worklogs) go through the Host logger when one is available, and the Client bundle id is read from `package.json`.
- A replace import refuses to run when any file entry is unmapped or when it would delete a scope without writing a replacement, restores rows it already deleted if a later step fails, and reports per-item failures instead of committing over an emptied scope.
- A failed or cancelled dream marks its `dream.run` operation `failed` instead of leaving a permanent `planned` row that a restart would misreport as an interrupted process.
- Audit pruning keeps a 30-day undo window, so a recent dream run stays reversible even above `maxAuditRecords`.
- Imported `supersedes` ids are limited to the record's own scope and an Accept only archives same-scope records, so one imported proposal cannot archive another workspace's memory.
- Imported episodes are stored under an `import:` session namespace with no sequence positions, so a foreign row cannot move the cold-backfill cursor past real events.
- Recovery fails one damaged operation row and continues instead of leaving the whole service unready.
- `restore`, Accept and an explicit status change refuse to exceed the active cap, and purge resets the scope's session cursors so a cleared scope can still be regenerated from session history.
- `archivePurgePolicy='after-export'` purges the just-exported scope (pinned records excluded) instead of never running.
- A retried tool call reuses its `callId` to replay the committed result, and a reused `requestId` must name the same memory.
- The management page no longer sticks on the loading skeleton after a silent refresh, keeps a typed tag comma, ignores stale detail responses, and confirms a close with unsaved edits.
- `rebuild()`, `purgeAll()` and `remoteImport()` now always rebuild the in-memory `SearchIndex` after completing (including rollback), so deleted records never stay searchable.
- `replace` import now runs preflight, deletion, creation and rollback atomically inside a single serialized store batch; on failure it removes partially inserted rows and restores original snapshots directly (preserving `contentRevision`, timestamps and stats without triggering capacity eviction).
- Retrying `create` with a `requestId` whose operation was scrubbed by permanent delete now fails with `MEMORY_CONFLICT` instead of creating a ghost record, and permanent delete with `requestId` is now idempotent while rejecting mismatched target ids.
- Scope matching in `findActiveByTitle`, `findSemanticProposal` and `findSimilarProposal` now compares workspaces by key (`sameScope`) rather than raw `JSON.stringify(scope)`, preventing duplicate records when workspace roots differ.
- `remoteImport` now honours `redactSecrets` consistently with explicit writes and dreaming; `merge` import deduplicates on post-redaction digests; imported episodes redact `failureMessage`, `outcome`, `lastError` and `files` and reset `processing` status to `new`.
- `validateCreateBatch` now checks post-batch totals without off-by-one rejection and only checks `maxArchivedMemories` when archived records are added; `store.update` enforces field length/count bounds; malformed `ZodError` and non-object RPC payloads map cleanly to `memory/invalid`.
- `acceptProposal` deduplicates `supersedes` before checking active capacity; `contentDigest` covers `type`, `confidence` and `sourceRefs`; `pruneAudit` also prunes old `undone` audit rows outside the 30-day undo window.
- `memory_dream` and `enqueueDream` validate `maxEpisodes >= 1` and ISO `since` timestamps; `MemoryService` cleans up all resources on startup failure and immediately closes external entry points on shutdown.
- `MemoryService.write()` rejects modifying `archived`/`pending` records and serializes `requestId` replay + title dedupe atomically; mid-turn compaction (`step > 1`) recovers the memory index even when `refreshIndexOnChange=false`; `memoryUsage` deduplicates `totalInjected` across turns and clears `writeCalls` on error; `/memory status` and `/memory search` catch service errors; index rendering escapes `</system-reminder >` whitespace variants and collapses multiline titles.
- Dreaming and organize strictly enforce global preference scope isolation, never expose global preferences to workspace `organize`, prevent cancelled dreams from being resurrected by `startDream`, fail `DreamRun` on pre-execution throws, trigger 1-shot repair retry on malformed organize JSON, include `supersedes` in `proposalKey` and `update-pending`, pause cold backfill while auto-dream is paused, and advance cursors on 0-episode scans.
- Capture now wires `explicitCompletion` for worklog eligibility, suppresses spoken "remember" after `memory_write` during cold replay, expands negated remember phrases, and skips tool results without a workspace `cwd`; worklog redacts before title splitting, places list truncation on its own line, and emits the first episode-overflow warning on low synthetic clocks.
- Settings UI fixes: numeric inputs allow typing freely before blur/commit, silent refresh never leaves the list stuck loading, `Escape` inside `Select` no longer closes parent `Modal`, `Modal` focus trap skips disabled/hidden elements and captures outside focus, `TransferPanel` guards async file reads and resets stale replace confirmations, create dialog prompts on unsaved drafts, review modal fetches and displays superseded memories for old-vs-new comparison, disabling `redactSecrets` requires explicit in-UI confirmation, client `$mount` disposer and live `locale.subscribe` updates are wired properly, workspace fallback re-resolves once workspaces load, Refresh retries failed config/catalog loads, `MemoryDetail` keeps drafts when conflict reload fails, `rpc()` and `Select` clear timers cleanly, and ESLint covers `.tsx` files.
- Concurrent-edit conflicts are detected from the `memory/conflict` Remote failure, keep the draft, and offer a reload action instead of a generic save failure.
- Client locale and slot registrations are fiber-owned, so a hot replacement or same-page re-enable no longer fails on a duplicate namespace.
- The dead `memory/changed` subscription was removed: DSH does not forward that event to the Client, and the page refreshes on a visible-page interval instead.
- The memory page uses theme tokens for the modal backdrop and shadow, restores focus rings, traps focus in dialogs, and keeps the file picker keyboard reachable.
- Row dates are rendered in the local timezone, long tags ellipsize, and the usage note is labelled as session totals rather than "this turn".
- Memory activity no longer renders as a bespoke card: the memory tools use DSH's native tool-call rows (matching `memory_read`, no custom `tool.call.toolview` views), and the usage summary is a small note in the assistant action row after the token-usage and time metadata.
- Queued dreams persisted before a process restart are resumed with their original dream id instead of remaining queued forever; interrupted running dreams are finalized as failed with their claimed episodes returned to the retryable pool, and startup reconciles recent cold sessions when `autoDream=true` without blocking plugin readiness.
- Worklog titles now prefer the first meaningful sentence of the assistant conclusion over the user prompt, reject bare questions and clearly low-information fragments, and are capped at 80 characters; titles may still be short and need human review. Worklog bodies use a conclusion-first 4096-byte budget that never lets a long request squeeze out `## Result`, bounds request, file and tool-failure sections, and marks every truncated section.
- Explicit `memory_write` calls restore literal `\n` sequences to real newlines only when the text has no real newline, contains at least 3 literal `\n` sequences and at least two `## ` headings, and contains no drive-letter path, code fence or other backslash context; otherwise the text is kept byte-for-byte unchanged.
- Explicit `memory_write` calls refuse private keys, common API keys and tokens that match strong secret shapes, with a fixed message that points to the credential configuration instead of echoing the secret; capture, dream and import paths keep their existing redaction behavior.
- Dream failures are classified as fatal, transient or other: fatal authentication/quota errors pause automatic dreaming immediately, transient rate-limit/timeout/network errors back off for 60 seconds then 180 seconds and pause after three consecutive failures, and other failures skip an episode after three attempts. Pause and backoff are process-local and reset on restart; manual dreams remain available and a successful manual dream clears the pause.
- Replace import now validates every planned record against the store's business rules, identity conflicts and projected capacity before deleting the target scope; a schema-valid but business-invalid document can no longer erase existing memories.
- Permanent delete scrubs its own operation snapshot through a durable `scrub` step, so a crash between the memory delete and operation commit is completed safely on recovery; audit cleanup now follows `before`/`after` snapshots as well as the primary `memoryId`.
- Dreaming output title, body and tags are redacted before persistence and audit, and captured file paths are redacted before entering episodes, worklogs or dream prompts.
- Dreaming cancellation is a commit barrier: a late model answer cannot overwrite a cancelled run as completed, and aborted/claimed episodes are released instead of remaining `processing`.
- Dream undo walks each memory's audit chain in reverse, so a create followed by an in-dream update is fully rolled back.
- `memory_write` now records the calling session as a source reference when it creates a memory; updates keep the record's existing sources instead of replacing them.
- A subagent turn keeps its episode but no longer creates a `worklog(turn)`.
- A failed turn stores the redacted, length-bounded `failureCode` and `failureMessage` from the structured error.
- Explicit `memory_write` with an existing scope, type and normalized title returns the existing record with `duplicate: true` instead of creating a twin; callers that need to change it must pass the id and revision.
- Reaching `maxQueuedEpisodes` now logs a rate-limited warning when a capture is dropped instead of silently discarding it.
- Memory details and pending proposals now open in a focused modal (backdrop click or Escape closes it) instead of a cramped side pane; the list spans the page and proposal cards clamp their preview to two lines.
- Accepting a pending proposal archives every active record named in its `supersedes` list, not only the first.
- Transient storage write failures leave an operation `applying` and recoverable instead of permanently marking already-applied business changes `failed`.
- `autoDream` now wires cold-session backfill into turn start and supplies a real workspace-idle check; scheduler shutdown cancels every dream it enqueued, not only the last one.
- `memory_read` no longer returns archived or expired memories through the model-facing tool; management reads remain available.
- Capture snapshots the turn before queued episode writes, so correction/tool-failure/tool-recovery episodes no longer record turn 0 after a turn reset.
- Import dedupe computes content digests with the mapped local scope, so the same content imported across machines is still recognised after workspace mapping.
- `pinned` memories are excluded from automatic turn-worklog archiving and from `age` / `after-export` archive purging.
- `memory_write` can no longer change an existing memory's scope; widening a workspace memory to global requires an explicit user management action.
- Secret redaction also covers JSON credential pairs (`"password":"..."`), env-prefixed names (`DATABASE_PASSWORD`, `OPENAI_API_KEY`) and quoted values that contain spaces.
- Creating a second record with an existing id but different content now fails with `MEMORY_CONFLICT` instead of reporting success while keeping the old body.
- `memory_search` with `scope='workspace'` no longer returns global records, and snippet windows also consider the final legal window at the end of a body.
- Index injection now recovers from an orphaned delta by folding a later reset, composes the current index for a missing-baseline reset, and persists refresh byte/time accounting in the source so resume keeps the same budget and interval.
- Workspace switches invalidate the previous index even when `refreshIndexOnChange` is disabled; non-urgent refreshes wait for a later pre-step instead of entering a waking inbox or forcing another model step.
- Index refresh anchors BM25 candidates to the first human request across tool continuations, skips an emptied first decision, and never emits a baseline for a request another listener consumed.
- Index rendering escapes `memoryId` in baseline, reset and delta output, and daily worklogs expose only their title and date rather than their body summary.

[Unreleased]: https://github.com/JiaMingWang-CN/memloom/compare/v0.6.1...HEAD
[0.6.1]: https://github.com/JiaMingWang-CN/memloom/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/JiaMingWang-CN/memloom/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/JiaMingWang-CN/memloom/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/JiaMingWang-CN/memloom/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/JiaMingWang-CN/memloom/compare/v0.2.4...v0.3.0
[0.2.4]: https://github.com/JiaMingWang-CN/memloom/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/JiaMingWang-CN/memloom/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/JiaMingWang-CN/memloom/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/JiaMingWang-CN/memloom/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/JiaMingWang-CN/memloom/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/JiaMingWang-CN/memloom/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/JiaMingWang-CN/memloom/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/JiaMingWang-CN/memloom/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/JiaMingWang-CN/memloom/releases/tag/v0.1.0
