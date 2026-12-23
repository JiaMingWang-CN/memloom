# Hermes Agent 适配指南

> 当前处于 **0.x 开发版本**阶段。本文仅记录已在当前仓库实现并通过自动化测试验证的 Hermes Agent 一期适配能力；二期原生 `MemoryProvider` 迁移仍处于后续评估阶段，不属于当前功能。

## 架构概览

memloom 的 Hermes Agent 适配采用「薄原生插件 + 复用共享内核 Stdio MCP Server」架构：

- **共享内核**。各宿主复用 `src/core/` 的存储契约、检索、脱敏、操作恢复和导入导出格式。目标宿主仍需支持对应作用域或提供映射。
- **不抢占 `memory.provider` 槽位**：一期以通用插件形式运行，可与 Hermes 内置 `MEMORY.md` / `USER.md` 或其它外部记忆插件共存。
- **Python 插件层**：`.hermes-plugin/` 基于 Python 3.11+，无必装的第三方 pip 依赖（配置流程优先使用已安装的 PyYAML，缺失时使用标准库回退），负责注册生命周期钩子、安全门禁、`/memloom` 斜杠命令、`hermes memloom` CLI 命令、共享 Skills 与 `memloom_dream` 辅助任务槽位。

Hermes 对单个静态提示词区段设有 4000 字符上限。Memloom 先为规则和分隔符预留空间，再按优先级保留同时满足剩余字符数及 `indexMaxBytes` 字节限制的完整索引条目。若没有条目能放入，则只注入规则。省略的记忆仍可通过 `memory_search` 检索。

## 多 Profile（Bot）三层作用域与双域存储

Hermes 支持多 Profile（Bots）并行协作。memloom 在 Hermes 上提供 `global` / `bot` / `workspace` 三层作用域，并采用两库双域存储策略：

- **共享域（`<HERMES_ROOT>/memloom/global.json`）**保存 `global` 和 `workspace` 记忆。同一根目录下的 Bot 共享画像与全局偏好。工作区记录可跨 Bot 使用，但常规召回要求工作区键匹配。
- **Bot 独享域（`<PROFILE_HERMES_HOME>/memloom/memory.json`）**：存放当前 Bot 独享的 `bot` 作用域记忆（支持四类：`preference`、`lesson`、`wiki`、`worklog`）以及会话片段、会话游标和新建的 Dream 记录。Bot 记忆与 Dream 的审计和操作记录写入独享域，共享记忆的审计和操作记录写入共享域。
- **备份前置幂等迁移**：从早期版本（`workspace` 存放在各 Profile 私有库）升级启动时，`SplitFileMemoryDomain` 会先为共享库与 Profile 库分别创建带时间戳的本地快照备份，再将 Profile 库中的历史 `workspace` 和 `global` 记忆幂等迁入共享库（按 ID 匹配，以内容修订号和更新时间处理冲突。共享库写入成功后才清理源记录，失败时保留备份，下次启动重试）。
- **双域锁序与防串写**：跨进程写锁严格按「先共享库 `global`、后 Bot 库 `profile`」顺序加锁并逆序释放；MCP Server 启动时会校验每次调用注入的 `profileDataDir`，若因 `hermes profile create --clone` 导致配置指向旧 Profile，将 fail-closed 拒写并提示重新运行 `hermes -p <name> memloom setup`。

缺少 `cwd`、路径为相对路径，或路径位于 Hermes 主目录或共享根目录内时，不将其作为项目工作区。无有效工作区时可召回全局和当前 Bot 记忆，片段捕获归入当前 Bot。可用 `/memloom workspace <abs-path>` 绑定项目目录。

默认 Profile 以 `HERMES_HOME` 为根目录。路径形如 `<root>/profiles/<name>` 时，`<root>` 是共享根目录，`<name>` 用作 Bot 标识。未设置 `HERMES_HOME` 时，Windows 优先使用 `%LOCALAPPDATA%\hermes`，其他情况使用 `~/.hermes`。

`MEMLOOM_DATA_DIR` 可覆盖 Profile 数据目录，`MEMLOOM_GLOBAL_STORE_PATH` 可覆盖共享文件。`MEMLOOM_STORE_PATH` 优先于目录设置，单独指定会切换为单文件模式，不再使用上述双域迁移。要同时自定义两个文件，需分别设置两个路径并指向不同文件。

## 安装与启用

### 通过 Memloom Desktop 安装

安装 Memloom Desktop 0.6.1 后，在「宿主配置」选择 Hermes 默认或命名 Profile，再选择「安装」。Desktop 将插件本体安装到 `<HERMES_ROOT>/plugins/memloom`，并在选中的 Profile 中配置 MCP。若 Hermes CLI 无法精确定位 Profile，或只搜索 Profile 自己的插件目录而找不到共享插件，请根据操作提示核对所选 Profile 的钩子和 `/memloom` 命令是否已启用。MCP 配置仍可写入。

使用 Desktop 管理旧版 Hermes 库前，先在对应 Hermes Profile 启动双域版本的 memloom 完成备份和迁移。逐个处理仍使用旧库存储的 Profile。Desktop 显示的是自动发现的双域文件，请先与 Hermes 实际使用的路径核对。已发布的 `v0.4.0` 缺少独立 Hermes ZIP，Desktop 的在线批量更新会跳过该目标。详见 [桌面端指南](desktop.md)。

### 1. 下载或构建 Hermes 插件产物

下载 [memloom-hermes-plugin-0.6.1.zip](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.6.1/memloom-hermes-plugin-0.6.1.zip)，将压缩包中的 `.hermes-plugin/` 和 `dist/` 解压到目标 Profile 的 `plugins/memloom/` 下，即可跳过源码构建和目录挂载，继续启用和配置插件。

手动安装时，先在仓库根目录执行以下命令。当前源码构建需要 Node.js `^24.22.3 || >=26.13.1`，Hermes 原生插件运行需要 Python `>=3.11`。

```bash
pnpm install
pnpm run build:hermes
pnpm run pack:hermes:check
```

构建产物输出至 `dist/hermes-plugin/`（包含 `bin/mcp-server.mjs`、`bin/hermes-hook.mjs` 与 3 个共享 Skills）。

### 2. 挂载插件目录并启用

将仓库根目录挂载至 Hermes 为目标 Profile 搜索的插件目录。以下是默认 Profile 的路径示例。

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

可先用 `hermes memloom setup --dry-run` 预览变更。使用非交互式配置命令写入 `<HERMES_HOME>/config.yaml` 中的 `mcp_servers.memloom`（自动保留其余配置并生成备份）：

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

1. **钩子 #1（权威上下文注入）**：纯 Python 原子创建/复用 `${profileDataDir}/.runtime-nonce`（`0o600`），解析当前会话权威工作区（`/memloom workspace` 绑定 > 有效 `cwd` > `global + bot`），通过 `modify` 注入 `__hermesHostContext`。
2. **钩子 #2（审批与阻断门禁）**：
   - 常规审批模式下，8 个敏感工具及 `memory_list`/`memory_export` 的越权调用（`scope="all"`、跨工作区 `workspaceRoot`、`outputPath` 本地写盘）均返回 `action: "approve"`，且每次生成唯一 `rule_key`（`memloom:<tool>:<12hex>`），防止审批弹窗的 `[a]lways` 造成永久放行。
   - **`approvals.mode: off` 或 `--yolo` 强制降级 `block`**：当宿主审批被关闭时，以下 4 类高危调用会被**强制硬阻断**（`action: "block"`），并在提示中引导用户改用纯人工触发的 `/memloom` 斜杠命令：
     - `mcp__memloom__memory_review` → 改用 `/memloom review accept|reject <id>`
     - `mcp__memloom__memory_delete` → 改用 `/memloom delete <id> --rev <n> --confirm`
     - `mcp__memloom__memory_purge` → 改用 `/memloom purge <workspace|bot|global|all> --confirm-text "PURGE <scopeKey>"`
     - `mcp__memloom__memory_import`（`mode="replace"`）→ 改用 `/memloom import <path> --replace --scope <scope> --confirm`
   - **Fail-closed 兜底**：参数畸形（非对象）、未知 `mcp__memloom__*` 工具、nonce 读取失败或门禁内部任意异常一律返回 `block`。

## `/memloom` 人工斜杠命令速查

`/memloom` 为跨通道（CLI / TUI / Desktop / Gateway）纯人工操作入口，即使在 `approvals.mode: off` 下也可安全执行审阅与管理操作（仍受 `confirmText`、`expectedContentRevision` 与强密钥拒写校验保护）：

| 命令 | 说明 |
| --- | --- |
| `/memloom status` | 查看当前 Profile、数据路径、有效工作区与记录/待审统计 |
| `/memloom pending` | 默认最多列出 50 条。先查当前可见提案，无工作区或结果为空时查询全部可访问工作区。审阅前请核对作用域。 |
| `/memloom review accept <id> [--title ...] [--body ...]` | 人工批准提案（可先编辑标题或正文） |
| `/memloom review reject <id>` | 人工拒绝提案 |
| `/memloom delete <id> --rev <n> --confirm` | 人工永久物理删除指定版本记忆 |
| `/memloom purge <workspace\|bot\|global\|all> --confirm-text "PURGE <scopeKey>"` | 永久清除所选范围的记忆、片段和游标。`scopeKey` 分别为规范化工作区键、`bot:<key>`、`global` 或 `all` |
| `/memloom import <path> [--replace --scope <workspace\|bot\|global\|all> --confirm]` | 默认合并。替换需要 `--confirm`，省略范围时按工作区解析，无工作区时应明确指定范围。Bot 数据映射到当前 Bot，工作区仅自动映射当前同键工作区。未映射记录在合并时跳过，替换时中止。 |
| `/memloom import-user-md [--path <abs-path>]` | 默认读取 `<HERMES_HOME>/memories/USER.md`，去除首尾空白后将全文作为一条全局 `profile` 写入。不会修改源文件。 |
| `/memloom workspace [<abs-path>\|clear]` | 为当前会话绑定或清除有效工作区（按 `session_key` 隔离） |
| `/memloom config [show \| set <key> <value>]` | 查看或更新运行配置（修改 Dream 三元组时自动同步 `auxiliary.memloom_dream`） |
| `/memloom dream [status \| run [--scope bot\|workspace]]` | 查看最近整理状态，或在后台整理当前 Bot 或工作区的片段。 |

> **导入前检查共享范围**。命令行等价用法为 `hermes memloom import-user-md [--path <abs-path>]`。两个入口均不接受 `--scope`。新记录标题固定为 `User Profile (USER.md)`，成功写入后立即生效，同一共享库中的其他 Bot 也可召回。文件不会被拆成待审提案。重复执行可能返回已有记录，不会持续同步源文件。

模型调用 `memory_status` 仅获得当前域的计数和脱敏状态。人工诊断与模型响应分开。自动整理在同一作用域已有运行任务时不重复认领。动态补充索引只登记实际放入预算的条目，在纯确认或没有新增命中的轮次也检查旧条目失效。

## 动静分离注入、异步捕获与多作用域后台 `autoDream`

- **动静分离注入与双组投递确认（保护 KV Prompt Cache）**：
  - **静态层**。`register_system_prompt_section` 调用 `render-system-prompt`，使用精简安全规则（目标约 500 码点；文件缺失、超 4000 码点或缺少安全语义时回退内置精简安全规则，不机械截断），并冻结全局画像与偏好（各最多 5 条）、当前 Bot 的高优规则（最多 4 条）、相关记忆（最多 4 条）和最近工作（最多 2 条）。条数按 Unicode 码点与 `indexMaxBytes` 双重预算约束；仅当最终拼接内容未超过 4000 码点且包含索引时，Python 侧才调用 `confirm-delivery` 确认静态票据。
  - **动态层**。`pre_llm_call` 默认使用按轮召回（`recallMode: "turn"`，可通过 `hermes memloom config set --recall-mode baseline` 切换回旧触发频率），接受可选 `turn_id` / `turnId`，严格按物理 `session_id`（不凭共享 `conversation_id` 继承其他物理会话的索引或工作区绑定）隔离会话状态。静态、项目（`workspace`）与非项目补充（`supplemental`，含动态命中的 `global` 与当前 `bot`）三组独立保存与折叠：纯确认、空白消息和同轮重入跳过普通查询，受 500 ms 软查询预算、5 轮补发与单组 64 ID 重置约束，静态回调不永久压制当轮动态命中；切换或离开工作区时，即使 `refreshIndexOnChange=false` 也仅作废 `workspace` 组而不重写静态层或补充组。重置按 `min(indexMaxBytes, 4096)` 字节上限先转义再计量，优先保留失效信息（超限时改用 `workspace` 组整体失效声明），单条过长退化为标题与 ID；仅在 Python 校验输出非空后调用 `confirm-delivery` 确认，失败或未确认时下轮重放重置。
- **后台异步捕获与单次汇合（支持无工作区 `bot` 捕获）**：`post_llm_call` 在后台线程中异步捕获主会话轮次并脱敏写入 `episodes` 与条件 `worklog(turn)`；存在有效工作区时写入 `workspace` 作用域，无工作区会话自动写入当前 `bot` 作用域；严格白名单提取工具名/成败/错误码/涉及文件（绝不提取 `thinking` 或原始工具大文本），过滤 `mcp__memloom__*` 自身调用、子代理、cron、中断轮次与纯瞬态报错，并通过 `session_cursors` 按 `(sessionId, turnId)` 去重。轮次标识仅接受 `turn_id`/`turnId` 或稳定的 `message_id`/`source_seq`/`event_seq`（不再使用时间戳兜底或单独依赖 `task_id`），缺失时跳过捕获并记录 `missing_turn_identity`。`post_llm_call` 与 `on_session_end` 按规范化 Profile、物理 `session_id`（不优先使用可继承的 `conversation_id`）和 `turn_id` 有界汇合且支持乱序到达、重复去重；无 `turn_id` 的中断/失败关停不配对触发，合格的仅会话结束事件只等待该会话已登记的在途捕获后核对持久积压。会话元数据通过跨进程会话锁按字段合并写入。
- **后台两阶段多作用域 Dream（`ctx.llm` + `auxiliary.memloom_dream`）**：
  - 插件注册自有辅助任务槽位 `memloom_dream`，由 `on_session_end`（仅 `completed && !failed && !interrupted` 的主会话）或 `/memloom dream run` 在后台线程异步执行。
  - `dream-check` / `dream-prepare` / `dream-commit` 支持同时分流 `bot` 与 `workspace` 作用域，画像只写入 `global`，偏好可写入 `global` 或 `bot`，并按 `(hermes_home, scope_key)` 持有非阻塞单飞锁与独立冷却窗口，防止同作用域并发重入或跨 Bot 互相阻塞。
  - 自动整理预检与认领共用 `dreamLookbackDays`（默认 7 天，含 `createdAt === cutoff` 边界）与 `new`/`failed-retryable` 资格谓词，先过滤再按批量上限截取，首批默认阈值 3 条。内部自动 `dream-prepare` 在域锁内复核同域运行中任务与候选，无候选或已有运行中任务时直接返回 `no_candidates` / `already_running`，Python 端在读取 `dreamId` 前短路跳过空提交与模型调用；公开 MCP `trigger=auto` 的空批次兼容约定保持不变。冷却计算排除 `organize`、`queued`、`cancelled` 及 `episodes === 0` 的完成空运行，并保留失败退避。
  - Dream 默认生成待审提案。开启 `autoAcceptProposals` 时会尝试自动接受，仍处于 `pending` 的记录可用 `/memloom review` 审阅。MCP Organize 仍需人工审阅。后台模型调用失败时会尝试通过 `dream-fail` 释放认领的片段。

### 配置后台 Dream 的模型、提供商与思考强度

`hermes memloom config set` 接受 `--auto-dream`、`--dream-mode`、`--dream-provider`、`--dream-model`、`--dream-reasoning-effort` 和 `--recall-mode`（`turn` / `baseline`）。其他可编辑项使用 `/memloom config set <key> <value>` 或 MCP `memory_config`（后台每次调用 `ctx.llm` 前会自动检测 `config.json` 与 `config.yaml` 的差异并同步）：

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
- **状态显示 `<global + bot>`**：表示当前会话未绑定有效工作区，常规召回与捕获使用全局记忆与当前 Bot 记忆。
- **Gateway 聊天会话看不到工作区记忆**：Gateway 无项目 `cwd` 时自动使用 `global + bot` 记忆（不会污染无关代码仓）；发送 `/memloom workspace <项目绝对路径>` 即可为当前会话绑定项目工作区，使用 `/memloom workspace clear` 清除绑定后会重新按有效 `cwd` 判断工作区。切换或离开工作区时作废旧索引。
- **从 Desktop 卸载**。只清除选中 Profile 的 memloom MCP 与 Dream 配置，并保留两库、运行配置和备份。如果 Desktop 提示其他 Profile 可能仍在使用共享插件，请在选中 Profile 的 `config.yaml` 中将 `memloom/.hermes-plugin` 加入 `plugins.disabled`，以停止其钩子。
- **卸载手动挂载的插件（保留用户记忆数据）**：
  1. 执行 `hermes plugins disable memloom/.hermes-plugin`；
  2. 从 `<HERMES_HOME>/config.yaml` 移除 `mcp_servers.memloom` 与 `auxiliary.memloom_dream`；
  3. 确认没有其他 Profile 使用此挂载点后再移除链接。默认 Profile 在 Windows 上可执行 `rmdir "%LOCALAPPDATA%\hermes\plugins\memloom"` 移除 Junction，POSIX 上可执行 `rm "$HOME/.hermes/plugins/memloom"` 移除符号链接。
  4. 用户记忆数据保留在 `<HERMES_ROOT>/memloom/global.json` 与 `<PROFILE_HERMES_HOME>/memloom/memory.json`，如需清理请先导出备份再手动删除。

## 后续评估方向（非当前功能）

二期将评估把 memloom 作为可选原生 `MemoryProvider` 接入 Hermes（提供每轮动态 `prefetch` 与无前缀一级工具名）。该方向依赖用户明确停用其它互斥的 `memory.provider`，目前仅保留架构扩展面，尚未纳入当前交付范围。
