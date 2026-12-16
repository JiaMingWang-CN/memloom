# Hermes Agent 适配指南

> 当前处于 **0.x 开发版本**阶段。本文仅记录已在当前仓库实现并通过自动化测试验证的 Hermes Agent 一期适配能力；二期原生 `MemoryProvider` 迁移仍处于后续评估阶段，不属于当前功能。

## 架构概览

memloom 的 Hermes Agent 适配采用「薄原生插件 + 复用共享内核 Stdio MCP Server」架构：

- **共享内核零漂移**：存储、BM25 检索、脱敏与强密钥拒写、操作日志恢复与两阶段 Dream 状态机全部复用 `src/core/`，与 DSH / AGY 保持 100% 导出格式兼容。
- **不抢占 `memory.provider` 槽位**：一期以通用插件形式运行，可与 Hermes 内置 `MEMORY.md` / `USER.md` 或其它外部记忆插件共存。
- **纯标准库插件层**：`.hermes-plugin/` 仅使用 Python 3.11+ 标准库（零第三方 pip 依赖），负责注册生命周期钩子、安全门禁、`/memloom` 斜杠命令、`hermes memloom` CLI 命令、共享 Skills 与 `memloom_dream` 辅助任务槽位。

## 多 Profile 数据隔离

Hermes 支持多 Profile（Bots）隔离运行。memloom 采用双域存储策略：

- **全局偏好共享**：`<HERMES_ROOT>/memloom/global.json` 存放跨 Profile 共享的全局 `preference` 记录。
- **工作区记忆隔离**：每个 Profile 独立拥有 `<PROFILE_HERMES_HOME>/memloom/memloom.json`，存放该 Profile 的 `workspace` 记忆、`episodes`、`dreams`、`audit`、`operations` 与 `session_cursors`。
- **双域锁序与防串写**：跨进程写锁严格按「先 `global`、后 `profile`」顺序加锁并逆序释放；MCP Server 启动时会校验每次调用注入的 `profileDataDir`，若因 `hermes profile create --clone` 导致配置指向旧 Profile，将 fail-closed 拒写并提示重新运行 `hermes -p <name> memloom setup`。
- **无有效工作区降级**：当会话没有 `cwd` 或 `cwd` 等于/位于 `$HERMES_HOME` 内部时（如部分 Gateway 聊天会话），自动降级为仅 `global` 偏好可见，绝不污染无关工作区；用户可通过 `/memloom workspace <abs-path>` 为当前会话显式绑定工作区。

## 安装与启用

### 1. 构建 Hermes 插件产物

在仓库根目录执行（需 Node.js `>= 24.9.0` 与 Python `>= 3.11`）：

```bash
pnpm install
pnpm run build:hermes
pnpm run pack:hermes:check
```

构建产物输出至 `dist/hermes-plugin/`（包含 `bin/mcp-server.mjs`、`bin/hermes-hook.mjs` 与 3 个共享 Skills）。

### 2. 挂载插件目录并启用

将仓库根目录挂载至 `<HERMES_HOME>/plugins/memloom`：

- **Windows（Junction，无需管理员权限）**：
  ```cmd
  mklink /J "%LOCALAPPDATA%\hermes\plugins\memloom" "<path-to-memloom-repo>"
  ```
- **macOS / Linux（符号链接）**：
  ```bash
  ln -s "<path-to-memloom-repo>" "$HOME/.hermes/plugins/memloom"
  ```

随后在 Hermes 中启用插件：

```bash
hermes plugins enable memloom/.hermes-plugin
```

### 3. 配置当前 Profile 的 MCP Server

使用非交互式配置命令写入 `<HERMES_HOME>/config.yaml` 中的 `mcp_servers.memloom`（自动保留其余配置并生成备份）：

```bash
# 默认 Profile
hermes memloom setup

# 指定命名 Profile（Bot）
hermes -p <profile-name> memloom setup

# 查看配置与存储路径诊断状态
hermes memloom status
```

> 若通过 `hermes profile create --clone` 克隆了新 Profile，请务必对新 Profile 重新执行 `hermes -p <new-profile> memloom setup`，以更新 `MEMLOOM_DATA_DIR` 防止串写原 Profile 数据。

## 工具与 Skills

- **20 个分层 MCP 工具**（工具前缀为 `mcp__memloom__<tool>`）：
  - 12 个常规工具：`memory_search`、`memory_read`、`memory_write`、`memory_forget`、`memory_list`、`memory_status`、`memory_audit`、`memory_export`、`memory_dream_prepare`、`memory_dream_commit`、`memory_organize_prepare`、`memory_organize_commit`。
  - 8 个敏感管理工具：`memory_review`、`memory_restore`、`memory_delete`、`memory_undo_dream`、`memory_import`、`memory_rebuild`、`memory_purge`、`memory_config`。
- **3 个共享 Skills**：自动注册为 `memloom:memory`、`memloom:memory-dream`、`memloom:memory-review`。

## 安全门禁与 `approvals.mode: off` 退守

memloom 在 Hermes 中按严格顺序注册了两个 `pre_tool_call` 钩子（对非 `mcp__memloom__*` 工具零文件/进程开销直接放行）：

1. **钩子 #1（权威上下文注入）**：纯 Python 原子创建/复用 `${profileDataDir}/.runtime-nonce`（`0o600`），解析当前会话权威工作区（`/memloom workspace` 绑定 > 有效 `cwd` > `global-only`），通过 `modify` 注入 `__hermesHostContext`。
2. **钩子 #2（审批与阻断门禁）**：
   - 常规审批模式下，8 个敏感工具及 `memory_list`/`memory_export` 的越权调用（`scope="all"`、跨工作区 `workspaceRoot`、`outputPath` 本地写盘）均返回 `action: "approve"`，且每次生成唯一 `rule_key`（`memloom:<tool>:<12hex>`），防止审批弹窗的 `[a]lways` 造成永久放行。
   - **`approvals.mode: off` 或 `--yolo` 强制降级 `block`**：当宿主审批被关闭时，以下 4 类高危调用会被**强制硬阻断**（`action: "block"`），并在提示中引导用户改用纯人工触发的 `/memloom` 斜杠命令：
     - `mcp__memloom__memory_review` → 改用 `/memloom review accept|reject <id>`
     - `mcp__memloom__memory_delete` → 改用 `/memloom delete <id> --rev <n> --confirm`
     - `mcp__memloom__memory_purge` → 改用 `/memloom purge <workspace|global|all> --confirm-text "PURGE <scopeKey>"`
     - `mcp__memloom__memory_import`（`mode="replace"`）→ 改用 `/memloom import <path> --replace --scope <scope> --confirm`
   - **Fail-closed 兜底**：参数畸形（非对象）、未知 `mcp__memloom__*` 工具、nonce 读取失败或门禁内部任意异常一律返回 `block`。

## `/memloom` 人工斜杠命令速查

`/memloom` 为跨通道（CLI / TUI / Desktop / Gateway）纯人工操作入口，即使在 `approvals.mode: off` 下也可安全执行审阅与管理操作（仍受 `confirmText`、`expectedContentRevision` 与强密钥拒写校验保护）：

| 命令 | 说明 |
| --- | --- |
| `/memloom status` | 查看当前 Profile、数据路径、有效工作区与记录/待审统计 |
| `/memloom pending` | 列出当前待审阅的 `pending` 提案 |
| `/memloom review accept <id> [--title ...] [--body ...]` | 人工批准提案（可先编辑标题或正文） |
| `/memloom review reject <id>` | 人工拒绝提案 |
| `/memloom delete <id> --rev <n> --confirm` | 人工永久物理删除指定版本记忆 |
| `/memloom purge <workspace\|global\|all> --confirm-text "PURGE <scopeKey>"` | 人工清空指定作用域的全部记忆与片段 |
| `/memloom import <path> [--replace --scope <scope> --confirm]` | 人工导入兼容 JSON 快照（`--replace` 必须显式附带 `--confirm`） |
| `/memloom workspace [<abs-path>\|clear]` | 为当前会话绑定或清除有效工作区（按 `session_key` 隔离） |
| `/memloom config [show \| set <key> <value>]` | 查看或更新运行配置（修改 Dream 三元组时自动同步 `auxiliary.memloom_dream`） |
| `/memloom dream [status \| run]` | 查看最近 Dream 状态或手动触发一次后台两阶段 Dream |

## 会话注入、异步捕获与后台 `autoDream`

- **会话注入**：通过 `register_system_prompt_section` 注入精简记忆使用规则与基线索引；`pre_llm_call` 默认在首轮或开启 `refreshIndexOnChange` 时按需刷新（子代理与定时任务默认跳过）。
- **后台异步捕获**：`post_llm_call` 在守护线程中异步捕获主会话轮次并脱敏写入 `episodes` 与条件 `worklog(turn)`；严格白名单提取工具名/成败/错误码/涉及文件（绝不提取 `thinking` 或原始工具大文本），过滤 `mcp__memloom__*` 自身调用、子代理、cron、中断轮次与纯瞬态报错，并通过 `session_cursors` 按 `(sessionId, turnId)` 幂等去重。
- **后台两阶段 Dream（`ctx.llm` + `auxiliary.memloom_dream`）**：
  - 插件注册自有辅助任务槽位 `memloom_dream`，由 `on_session_end`（仅 `completed && !failed && !interrupted` 的主会话）或 `/memloom dream run` 在后台线程异步执行。
  - 按 `(hermes_home, scope_key)` 持有非阻塞单飞锁，防止同作用域并发重入。
  - 所有 Dream 产物一律进入 `pending` 状态待人工经 `/memloom review` 审阅；若后台 LLM 超时、抛错或返回非结构化结果，自动执行 `dream-fail` 将已认领的 `processing` episodes 立即归还为 `failed-retryable`，绝不伪造空结果跳过片段。

### 配置后台 Dream 的模型、提供商与思考强度

可通过 CLI、`/memloom config` 或 MCP `memory_config` 任意入口配置（后台每次调用 `ctx.llm` 前会自动检测 `config.json` 与 `config.yaml` 的差异并同步）：

```bash
# 查看当前 Dream 与 auxiliary.memloom_dream 配置
hermes memloom config show

# 固定使用指定提供商、模型与思考强度并开启 autoDream
hermes memloom config set \
  --auto-dream on \
  --dream-mode fixed \
  --dream-provider openai \
  --dream-model gpt-5-mini \
  --dream-reasoning-effort low

# 切回跟随主会话模型（清空 provider/model，保留思考强度）
hermes memloom config set --dream-mode follow-session --dream-reasoning-effort minimal
```

合法的 `dreamReasoningEffort` / `reasoning_effort` 共 8 档：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`。

## 故障排查与卸载

- **克隆 Profile 后提示 `profileDataDir` 不匹配**：对新 Profile 执行 `hermes -p <profile-name> memloom setup` 更新 `config.yaml` 中的 `MEMLOOM_DATA_DIR`。
- **Gateway 聊天会话看不到工作区记忆**：Gateway 无项目 `cwd` 时按安全策略降级为仅 `global` 偏好；发送 `/memloom workspace <项目绝对路径>` 即可为当前会话绑定工作区。
- **卸载插件（保留用户记忆数据）**：
  1. 执行 `hermes plugins disable memloom/.hermes-plugin`；
  2. 从 `<HERMES_HOME>/config.yaml` 移除 `mcp_servers.memloom` 与 `auxiliary.memloom_dream`；
  3. 删除挂载点（Windows 使用 `rmdir "%LOCALAPPDATA%\hermes\plugins\memloom"`，仅移除 Junction 不影响源码与数据；POSIX 使用 `rm "$HOME/.hermes/plugins/memloom"`）。
  4. 用户记忆数据保留在 `<HERMES_ROOT>/memloom/global.json` 与 `<PROFILE_HERMES_HOME>/memloom/memloom.json`，如需清理请先导出备份再手动删除。

## 后续评估方向（非当前功能）

二期将评估把 memloom 作为可选原生 `MemoryProvider` 接入 Hermes（提供每轮动态 `prefetch` 与无前缀一级工具名）。该方向依赖用户明确停用其它互斥的 `memory.provider`，目前仅保留架构扩展面，尚未纳入当前交付范围。
