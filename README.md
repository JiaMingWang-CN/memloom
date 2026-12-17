<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-horizontal-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-horizontal-light.svg">
  <img alt="memloom" src="assets/logo-horizontal-light.svg" width="320">
</picture>

### 下一个会话，不必从零开始。

**面向多编码 Agent（Antigravity、DSH & Hermes Agent）的本地优先长期记忆系统：跨宿主共享记忆内核、原生插件与独立桌面客户端（原 `dsh-memory`）。**

记住做过的项目、踩过的坑、形成的规则与你的偏好。<br>
在需要的时候想起，在不需要的时候安静。

[项目简介](#项目简介) · [使用场景](#使用场景) · [工作方式](#工作方式) · [管理体验](#管理体验) · [隐私与安全](#隐私与安全) · [安装](#安装) · [配置](#配置) · [架构说明](#架构说明) · [发布说明](#发布说明) · [FAQ](#faq)

[![Status](https://img.shields.io/badge/status-0.3.0--dev-blue)](#开发进度)
[![Distribution](https://img.shields.io/badge/distribution-GitHub%20Releases-black)](#安装)
[![License](https://img.shields.io/badge/license-MIT-green)](#许可证)
[![Local first](https://img.shields.io/badge/data-local--first-brightgreen)](#隐私与安全)

</div>

> [!NOTE]
> **当前为 0.x 开发版本。** 源码包版本为 `0.3.0`，包含 [尚未发布的变更](CHANGELOG.md#unreleased)。GitHub Releases 提供 AGY、DSH 和 Desktop 产物，Hermes 从源码构建。不发布 npm 包。
>
> 本文描述的能力与当前仓库实现保持同步；在达到正式稳定版前，界面、配置与行为仍可能调整。详细版本变更见 [`CHANGELOG.md`](CHANGELOG.md)。

---

<p align="center">
  <strong>赞助商 · 感谢支持 memloom 开源开发</strong>
  <br>
  <a href="https://api.lwxiaoye.top/">
    <img src="assets/sponsor-k.png" alt="XiaoyeyeyeyeyeAPI 赞助商 Logo" width="120">
  </a>
  <br>
  <a href="https://api.lwxiaoye.top/">XiaoyeyeyeyeyeAPI · 访问赞助商网站</a>
</p>

## 项目简介

每个新会话，编程 Agent 都可能从零开始：重新理解项目，重新询问约定，甚至再次犯下已经被纠正过的错误；不同工具之间，经验也往往彼此割裂。

**memloom（原 `dsh-memory`）想让经验跨会话、跨宿主留下来。**

它不是另一份完整聊天记录，也不是把全部历史塞进上下文，而是一套基于零宿主依赖核心引擎（`src/core/`）的多宿主经验记忆系统，同时支持 **Antigravity（AGY）**、**DSH（DeepSeek Harness）**、**Hermes Agent** 与 **Memloom Desktop**：

- **记住纠正**：一次踩坑，沉淀为以后可以复用的教训。
- **记住工作**：知道上次做了什么、做到哪里、留下了什么结果。
- **记住项目**：把散落的架构约定、命令和关键决策整理成项目知识。
- **记住你**：保存少量真正长期有效的跨项目偏好。
- **把控制权留给你**：跨宿主统一检索、查看来源、审阅提案、跨端迁移、修改内容、遗忘或永久删除。

<div align="center">

**捕获经验 → 整理知识 → 人工审阅 → 按需召回**

</div>

## 使用场景

### 不再重复同一个错误

上周，你在项目里纠正过：

> 构建前先运行 typecheck，不要等到打包时才发现类型错误。

在新的会话中，当你再次处理构建相关任务，memloom 的目标是把这条与当前请求相关的教训带回上下文。你不必重新解释，Agent 也不必用一次失败来重新学习。

### 接着上次的工作继续

> 上次我们把这个模块改到哪里了？

通过工作日志、项目知识与来源会话，memloom 将帮助 Agent 找到之前的工作摘要和关键结果，而不是从头阅读全部历史对话。

### 让项目知识自己沉淀

多次会话中反复出现的架构约定、常用命令、关键决策和已知陷阱，可以通过 Dreaming 归并为可维护的项目 Wiki。每条知识都有来源，过时可以替换，错误可以纠正。

### 让偏好跨项目与跨宿主生效

“用中文回复”等跨项目偏好可以显式写入 `global`。DSH 与 AGY 默认按工作区保存项目约定。Hermes 还支持只对当前 Bot 生效的偏好。跨宿主迁移需显式导入或使用 Memloom Desktop。

## 五种记忆与三层作用域

| 类型 | 记住什么 | 允许作用域 |
| --- | --- | --- |
| **Profile · 用户画像** | 用户身份、角色、专业背景与稳定客观事实 | 仅全局 |
| **Preference · 用户偏好** | 沟通习惯、工作方式与长期目标 | 全局、工作区、Bot（Hermes） |
| **Lesson · 教训** | 触发条件、失败原因、用户纠正与可复用规则 | 当前工作区、Bot（Hermes） |
| **Worklog · 工作日志** | 有实际产出的工作摘要与日汇总 | 当前工作区、Bot（Hermes） |
| **Wiki · 项目知识** | 架构、约定、命令、关键决策及相互链接的知识 | 当前工作区、Bot（Hermes） |

三层作用域各司其职：`global` 跨项目与跨 Bot 共享用户画像和长期偏好；`bot`（Hermes 多 Profile 启用）承载单个 Bot 独享的协作记忆与无工作区会话沉淀；`workspace` 按规范化路径隔离项目经验（在 Hermes 中跨 Bot 共享于同一共享库，确保多 Bot 协作同一代码仓时共享项目知识）。

不是每一轮对话都值得成为记忆。普通寒暄、重复检索和无产出的过程不会全部写入工作日志；原始 turn 摘要默认不进入新会话索引，只在日工作日志不足 3 条时按最近 7 天兜底进入，且只取标题与日期。

## 工作方式

### 1. 在关键时刻捕获，而不是复制整场对话

memloom 跨宿主监听真正值得沉淀的信号：

- 用户明确纠正了一个错误；
- 工具失败后，在同一目标上找到了有效做法；
- 一轮工作产生了文件变更、交付物或明确结果；
- 用户主动说“记住这个”“以后都这样做”；
- 会话失败，留下了值得后续整理的片段。

自动捕获首先生成轻量的 **Episode**，不是直接生成长期知识。保存内容采用字段白名单，并在持久化前脱敏；完整工具参数、完整工具输出、附件、图片和推理过程不在捕获范围内。

满足条件的一轮工作（文件变更、交付物、用户纠正或明确完成结果）会生成确定性的 `worklog(turn)`，不调用模型。标题优先取助手结论中的第一句有效内容，其次取用户请求的第一行；问句与明显低信息片段不会成为标题，最长 80 字符；标题仍可能偏短，需人工审阅。正文按“结论优先”分配 4096 字节：`## Result` 先保留最多 2048 字节且不会被长请求挤掉，`## Request` 最多 1024 字节，剩余空间才给文件清单与工具失败；被裁剪的段落以 `…[truncated]` 标记。

### 2. Dreaming：把片段整理成经验

Dreaming 从片段和已有记忆中提炼符合目标作用域的提案。DSH 使用后台队列，AGY 通过 Skill 驱动准备和提交，Hermes 还可通过 `ctx.llm` 在后台运行。下图展示默认的人工审阅流程。

```mermaid
flowchart LR
    A[会话中的关键片段] --> B[白名单捕获与脱敏]
    B --> C[Episodes]
    C --> D[Dreaming 整理]
    D --> E[Pending 待审阅提案]
    E --> F{你来决定}
    F -->|接受或修改后接受| G[Active 长期记忆]
    F -->|拒绝| H[归档]
```

默认采用**人工优先**策略：

- 自动捕获开启；
- 自动 Dreaming 默认关闭，可手动运行；
- 所有 Dreaming 生成的知识与日志先进入 `pending`；
- 默认由用户接受或修改后接受。`autoAcceptProposals=true` 时，DSH 的 Dream 和 Organize、AGY 与 Hermes 的 Dream 会尝试自动接受。AGY 与 Hermes 的 Organize 仍需人工审阅；
- 显式写入（`memory_write`）的内容可直接生效；
- 在 DSH 中 Dreaming 可以跟随当前会话模型或指定模型与思考强度；在 AGY 中无需额外外部模型 API Key，可通过 `dreamSubagentModel`（默认 `flash`）指定整理子代理模型档位，并在开启 `autoDream` 后由 Hook 提醒派生后台子代理自动整理；在 Hermes Agent 中可通过 `ctx.llm`（`auxiliary.memloom_dream`）在后台执行两阶段整理，并独立配置模式、提供商、模型与 8 档思考强度。

高置信度不等于事实。模型不会因为“很有把握”而绕过审阅。

DSH 的启动恢复、失败处理和整理规则如下。AGY 与 Hermes 使用各自的两阶段流程，详见 [Dreaming](docs/dreaming.md)。

- **启动恢复与冷会话对账**：进程重启后，已持久化的 `queued` dream 会按原 dream id 重新排队；中断在运行中的 dream 会被标记失败，已领取的 episode 回到可重试队列，不会重复生成提案。开启 `autoDream` 时，启动还会对最近 7 天的冷会话做一次对账，补捕遗漏的会话事件；`autoDream=false` 时既不读取冷会话，也不因此调用模型。
- **失败分类、退避与暂停**：鉴权、额度类错误会立即暂停自动 dream；限流、超时、网络类错误按 60 秒、180 秒退避，连续三次后暂停。暂停与退避只存在于当前进程，重启后自动恢复；手动 dream 不受暂停影响，成功的手动 dream 会解除暂停。
- **健康检查与证据分级**：每次整理前，先在本地计算待处理 episode、重复工具失败、待审阅提案、重复标题与缺失日汇总，并作为提示交给模型。模型只使用 episode 中有依据的内容：用户明确说过的算证据并引用 episode id；缺少工具结果或用户陈述支持的助手断言标为未验证或省略；一条记忆只讲一个主题，只记录环境给不回来的东西（教训、做通的路子、验证过的规则、坑与进行中的计划），不记录代码、文件内容、当前配置值、git 历史或命令输出。

### 3. 新会话只带少量、相关的经验

不是记住得越多越好，而是在正确的时候想起正确的事。

DSH 与 AGY 的基线索引按下面五组选择候选，最终条数受字节预算限制。Hermes 分开注入全局与 Bot 静态索引和动态工作区索引，数量上限见 [Hermes 指南](docs/hermes.md)。

| 内容 | 目标数量 |
| --- | ---: |
| 全局用户画像（`profile`） | 最多 5 条 |
| 全局偏好（`preference`） | 最多 5 条 |
| 置顶或重要度至少 0.8 的工作区 Lesson | 最多 3 条 |
| 与请求相关且未选中的 Lesson、Wiki、Preference、Profile | 最多 5 条 |
| 最近的日工作日志标题与日期；不足 3 条时用最近 7 天内的工作日志标题兜底 | 最多 3 条 |

默认索引预算为 **4096 字节**。检索采用本地 BM25、作用域过滤与重要性加权，不依赖外部向量数据库。

“最近工作”优先使用日汇总；没有足够日汇总时，当前工作区内最近 7 天创建的 `worklog(turn)` 会补足，最多 3 条，只带标题与日期，不注入正文。归档、过期或其他工作区的记录不会进入。

需要细节时，Agent 再通过搜索和读取逐步下钻：**先看索引，再搜索摘要，最后才读取完整正文与来源。**

### 4. 记忆变化，也能被纠正和遗忘

在可选的会话内刷新模式下，新增、修改、归档与过期将通过差异或新基线同步；历史消息不会被篡改，失效记忆会明确标记为不应继续依赖。

刷新只会在后续真实模型请求前合入，不会因为记忆变化而主动唤醒 Agent。重启、恢复和压缩后，索引状态将依据会话中的持久消息或持久化状态重建，而不是依赖易失内存缓存。

## 管理体验

当前源码提供四种管理方式。使用 v0.3.0 发布包时，请以 [CHANGELOG](CHANGELOG.md) 的对应版本说明为准。

### 1. Memloom Desktop（跨宿主独立桌面客户端）

面向 **Antigravity（AGY）** 与 **DSH** 的统一可视化工作台（`--ml-*` 双层纸墨浮岛设计系统，零原生表单控件，支持浅色 / 深色 / 跟随系统与中 / 英文切换，详见 [`docs/desktop.md`](docs/desktop.md)）：

- **全部记忆**：支持跨全宿主联邦聚合 BM25 检索与单宿主主从双栏管理、新建记忆与编辑（草稿保护 + 外部变更冲突恢复）、Markdown 排版检视与悬浮批量操作条；
- **待审阅提案**：跨宿主汇总全部 `pending` 提案，提供 `supersedes` 版本对比与 `A`（批准）/ `E`（编辑后接受）/ `R`（拒绝）快捷键；
- **跨端迁移**：经纬桥接器支持在 AGY 与 DSH 之间执行单条/多选 `merge` 迁移及带风险确认的 `replace` 迁移。工作区映射到工作区，Bot 映射到 Bot。若待替换的片段 ID 重复或与目标范围外的片段冲突，系统会在删除前中止；
- **整理与审计**：按宿主查看 `DreamRun` 整理历史（支持按运行批次撤销）与只读 `AuditRecord` Diff 时间线；
- **宿主配置、插件生命周期与写保护**：AGY 宿主可直接编辑 24 项配置（含 `dreamSubagentModel`）并执行备份重建；支持一键安装、版本同步与卸载 AGY / DSH（多 profile）插件（绝不删除 `memory.json`，DSH 操作强校验未运行）；支持应用内检查 GitHub Releases 更新（强校验 `SHA256SUMS.txt`）并在安装新版重启后自动同步已安装端插件；DSH 宿主运行期间自动进入只读保护态（`WriteGuard`），写前执行 SHA-256 外部变更检测与自动快照备份；全局支持 `Ctrl/⌘K` 命令面板。

### 2. DSH Settings → Memory（内置 4-Tab 管理页）

在 DSH 宿主内提供**统一顶栏 + 4 个 Tab 分区**（`记忆库`、`待审阅`、`导入与导出`、`设置`）：

- **顶栏概览与导航**：切换工作区、点击计数跳转、查看索引容量占用条，并固定提供「新建记忆」「立即整理（`Dream now`）」「刷新」操作；
- **记忆库、待审阅与批量整理**：关键词搜索与类型/状态筛选、居中 Modal 详情编辑、提案行级 Diff / 并排对比与「保存并接受」、查看并撤销最近 Dream 批次；
- **导入导出与分组设置**：导入前文件摘要预览与逐工作区路径映射、「自动整理 / 索引与注入 / 数据保留 / 隐私与安全」4 组设置及未保存确认；永久删除、全部清空与全量重建不在此页直接暴露；
- **会话指示**：记忆工具沿用 DSH 原生工具调用行，回答下方用量/时间旁仅以小字展示非零的本会话注入、写入与搜索累计次数。

### 3. Antigravity（AGY）内置 Skills 与 MCP 管理工具

- **对话工作流**：内置 `memory`、`memory-dream` 与 `memory-review` 三项 Skill，可直接通过自然语言或命令驱动两阶段整理与逐条提案审阅；
- **操作确认**。`PreToolUse` 对 8 个敏感管理工具强制请求确认（`force_ask`）。`memory_list` 和 `memory_export` 访问全部范围或跨工作区时，以及导出到文件时，也会请求确认。详见 [AGY 指南](docs/agy.md)。

### 4. Hermes Agent 原生插件、`/memloom` 人工命令与 MCP 管理工具

- **三层作用域与两库双域存储**：跨 Profile（Bot）共享 `global`（`profile` / `preference`）与 `workspace` 项目记忆（`<HERMES_ROOT>/memloom/global.json`，升级时先备份两库，共享库写入成功后才清理源记录，可中断重试），同时严格隔离各 Bot 独享的 `bot` 记忆与会话片段、游标和新建 Dream 记录（`<PROFILE_HERMES_HOME>/memloom/memory.json`）；
- **动静分离注入与无工作区捕获**：`render-system-prompt` 仅冻结 `global + bot` 保护 KV Prompt Cache，`pre_llm_call` 专责动态工作区注入并在换区/离区时无条件输出作废清单；无工作区会话自动落入 `bot` 作用域捕获与多作用域 Dream 整理；
- **安全门禁与 `/memloom` 人工通道**：复用 20 个分级 `mcp__memloom__*` 工具与 3 个共享 Skills；敏感操作由双 `pre_tool_call` 钩子加每次唯一 `rule_key` 保护，当环境处于 `approvals.mode: off`（或 `--yolo`）时 4 类高危操作会被强制硬阻断（`block`），并引导通过纯人工触发的 `/memloom` 斜杠命令完成审阅、删除、清空、导入（`/memloom import-user-md` 将整份文件直接写为共享的全局画像）、工作区绑定与配置（详见 [`docs/hermes.md`](docs/hermes.md)）。

## 隐私与安全

**记忆应该属于你，而不是成为一个不可见的黑盒。**

- **本地优先**：数据默认完全保存在本机（AGY 默认在 `${PLUGIN_DATA}/memory.json`，DSH 默认在 `$DSH_HOME/storages/memory.json`，Hermes 默认在 `<HERMES_ROOT>/memloom/global.json` 与 `<PROFILE_HERMES_HOME>/memloom/memory.json`），不建立云端账户，不做默认跨设备同步。索引、工具结果和整理输入可能随请求发给宿主配置的模型服务。
- **先脱敏，后保存**：针对常见密钥、令牌、密码与 `.env` 行内值进行脱敏，不先保存原文再清理。显式 `memory_write` 命中私钥、常见云服务 API key、GitHub/Slack token 等强特征密钥时会直接拒写，并提示记录凭据的配置位置；捕获、dream 与导入路径仍按脱敏规则替换后保存。`redactSecrets=false` 只关闭显式写入、dream 与导入的脱敏，捕获与 worklog 文本始终脱敏。
- **作用域隔离**。全局仅允许 `profile` 和 `preference`。工作区按规范化路径精确匹配。无有效工作区时，DSH 与 AGY 的常规召回仅含全局记忆，Hermes 还可召回当前 Bot 的记忆。`replace` 导入前必须能解析所有工作区和 Bot 映射。
- **不可信内容**：记忆正文与来源引用只作为背景知识，不会被当作系统指令；持久化与注入还包含安全转义。
- **会话与记忆**。宿主日志记录会话事实。记忆库另存白名单片段、记忆、来源和审计等信息，用户拥有的内容需要独立备份。
- **容量限制**。记忆容量不足时可拒绝新增，自动腾出活跃容量只归档未审阅、未置顶的派生记录。片段队列满时可能丢弃新捕获的片段。
- **用户拥有权**：用户创建、编辑、导入、接受或恢复的记忆受到保护，不能被派生缓存重建流程当作垃圾清理。
- **危险操作需确认**：永久删除、全部清空、全量重建、替换导入、扩大作用域或关闭安全保护，均需明确确认（桌面端/管理页弹窗、AGY `force_ask` 门禁、Hermes `pre_tool_call` 审批或 `/memloom` 显式确认参数，以及 Host API 确认参数）；导出文件包含个人记忆，界面会提示妥善保管。

## 可追溯、可恢复、可撤销

长期记忆不仅要“能写”，还要在异常情况下保持可信。

memloom 以结构化记录、Markdown 正文和本地检索索引组成记忆库，通过操作日志协调多步写入：

- 审计记录操作者和变更。永久删除会清理相关正文快照，独立备份和导出文件仍需另行管理；
- 使用业务版本号（`contentRevision`）避免覆盖用户的后续编辑；
- 进程崩溃后按操作状态恢复未完成步骤；
- 接受替代提案时，避免出现新旧版本同时生效；
- Dreaming 运行可以撤销，已被用户后续修改的条目会跳过并报告；
- 搜索命中与实际读取分别统计，避免“越热门越容易被召回”的自增强循环。

**重建不能替代备份。** 重建会清理未审阅、未置顶的派生记忆并重置目标范围内的会话片段和游标。只有 DSH 宿主可进一步回放可用的冷会话。用户拥有的记忆需要独立保护、迁移和备份。

## 工具与命令

### 模型工具对照

| 工具 | 目标用途 |
| --- | --- |
| `memory_search` | 按关键词、类型和作用域搜索摘要（省略 `query` 时列举高优摘要） |
| `memory_read` | 读取一条可召回记忆的完整正文与来源，并记录实际使用 |
| `memory_write` | 显式新建或更新记忆，直接 `active`；工具描述内含“何时写/何时不写”的准则 |
| `memory_forget` | 归档记忆。AGY 和 Hermes 另有受审批保护的 `memory_delete` |
| `memory_dream` | DSH 将片段整理任务入队。AGY 和 Hermes 使用 `memory_dream_prepare` 与 `memory_dream_commit` |
| `memory_organize` | DSH 整理已有记忆。AGY 和 Hermes 使用 `memory_organize_prepare` 与 `memory_organize_commit` |

### 宿主专属交互

- **Antigravity（AGY）**：通过 zero-dependency Stdio MCP Server 暴露 **12 个常规工具 + 8 个敏感管理工具**（含 `memory_dream_prepare` / `memory_dream_commit`、`memory_organize_prepare` / `memory_organize_commit`、提案审阅与撤销工具等），配合 `PreInvocation`、`Stop` 与 `PreToolUse` Hooks 及 `memory` / `memory-dream` / `memory-review` 3 个内置 Skills（完整清单见 [`docs/agy.md`](docs/agy.md)）。
- **DSH**：提供 `/memory status`、`/memory search <query>`、`/memory dream [--since <iso>]`、`/memory organize`、`/memory forget <id>` 与 `/memory export` 命令（`export` 返回摘要，完整 JSON 导出在 Settings → Memory 或 Memloom Desktop 中完成）。
- **Hermes Agent**：通过同套 20 个 Stdio MCP 工具（`mcp__memloom__*`）、`memloom:{memory,memory-dream,memory-review}` 共享 Skills、`hermes memloom {setup,status,config,import-user-md}` CLI 以及 `/memloom` 人工斜杠命令（`status` / `pending` / `review` / `delete` / `purge` / `import` / `import-user-md` / `workspace` / `config` / `dream`）协作管理（完整清单见 [`docs/hermes.md`](docs/hermes.md)）。

**Hermes 常用操作**

| 目的 | 命令与范围 |
| --- | --- |
| 绑定或清除项目 | `/memloom workspace <abs-path>` 或 `/memloom workspace clear`。清除后重新判断有效工作目录 |
| 整理当前 Bot 或项目 | `/memloom dream run --scope bot` 或 `/memloom dream run --scope workspace` |
| 查看和审阅 | `/memloom pending` 最多列出 50 条，无工作区或当前结果为空时可返回其他工作区的提案。核对范围后使用 `/memloom review accept <id>` 或 `/memloom review reject <id>` |
| 导入画像 | `/memloom import-user-md [--path <abs-path>]` 读取整个文件，成功新增的画像立即全局生效。无 `--scope` 选项 |

## 默认行为

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `autoCaptureEpisodes` | `true` | 捕获关键片段，但普通片段不直接成为长期知识 |
| `autoAcceptProposals` | `false` | 默认保留待审提案 |
| `autoDream` | `false` | 不自动调用模型整理，由用户手动触发 |
| `refreshIndexOnChange` | `false` | 关闭普通增量刷新。Hermes 切换或离开工作区时仍会作废旧索引 |
| `redactSecrets` | `true` | 持久化前执行秘密脱敏 |
| `indexMaxBytes` | `4096` | 控制首次记忆索引的大小 |
| `injectForSubagents` | `false` | 默认不给每个子任务重复注入固定上下文 |

长期方向是在真实评估达到准入标准后，逐步支持影子运行、有限自治与常规无人值守；人工接管、审计、撤销和遗忘不会被取消。

## 安装

> memloom **仅通过 GitHub 仓库与 GitHub Releases 分发（不发布 npm 包）**。`0.3.0` 仍处于 0.x 开发阶段。

**插件与源码构建环境**：Node.js `>=24.9.0`（从源码构建需额外准备 `pnpm`；Hermes Agent 插件额外需 Python `>=3.11`）。AGY、DSH 与 Desktop 产物从 [GitHub Releases v0.3.0](https://github.com/JiaMingWang-CN/memloom/releases/tag/v0.3.0) 获取或本地构建，Hermes 插件随源码仓构建挂载，各端产物互不混用且隔离校验：

### 方式 A：Antigravity（AGY）原生插件

- **从 Release 安装（推荐）**：下载 [`memloom-agy-plugin-0.3.0.zip`](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.3.0/memloom-agy-plugin-0.3.0.zip)，解压至 `~/.gemini/config/plugins/memloom`，重新加载 AGY 并检查插件未被禁用。采用目录安装时无需重复登记 `plugins.json`（零外部 `node_modules` 依赖，仅需本机 Node.js）。
- **从源码构建**：
  ```bash
  git clone https://github.com/JiaMingWang-CN/memloom.git
  cd memloom && pnpm install
  pnpm build:agy && pnpm pack:agy:check   # 生成并校验 dist/agy-plugin/
  ```
  按 [AGY 安装指南](docs/agy.md) 将构建目录挂载到宿主并重载。

### 方式 B：DSH（DeepSeek Harness）Bundle 插件

要求本机安装版 DSH `0.2.2-rc.5`（`package.json` 的 `engines.dsh` 声明兼容范围 `^0.2.2-rc.5`）：

- **从 Release 安装（推荐）**：
  ```bash
  dsh plugin --profile desktop add https://github.com/JiaMingWang-CN/memloom/releases/download/v0.3.0/memloom-0.3.0.tgz
  ```
  也可下载 `memloom-0.3.0.tgz` 后在 DSH 的 Plugins 页面手动安装，完成后重启 DSH。
- **从源码构建与调试**：
  ```bash
  pnpm install
  pnpm build          # 产出 dist/host 与 dist/client.js
  dsh plugin --profile desktop add link:./
  # 或执行 pnpm pack 生成 memloom-0.3.0.tgz
  ```
  最小 patch 配置示例见 [`examples/cordis.patch.yml`](examples/cordis.patch.yml)，卸载可执行 `dsh plugin --profile desktop remove memloom`。

### 方式 C：Memloom Desktop（独立桌面客户端）

- **Windows `win-x64` 安装程序（无需另装 Node.js）**：下载 Release 中的 [`memloom-desktop-0.3.0-win-x64-setup.exe`](https://github.com/JiaMingWang-CN/memloom/releases/download/v0.3.0/memloom-desktop-0.3.0-win-x64-setup.exe) 安装运行（支持同时发现并管理本机 AGY 与 DSH 记忆库）。
- **本地浏览器应用模式 / 源码打包**：
  ```bash
  pnpm install
  pnpm run start:desktop   # 通过已签名 Node.js + Edge App 窗口启动（绕过未签名 .exe 拦截，共享 desktop-state.json）
  # 或构建 Electron 产物、内置插件产物与 Windows NSIS 安装程序：
  pnpm run build:desktop && pnpm run build:desktop:plugins && node scripts/pack-desktop-check.mjs --require-bundled
  pnpm --dir desktop install && pnpm --dir desktop run pack:win
  ```

### 方式 D：Hermes Agent 原生插件（薄插件 + MCP Server）

先在源码根目录运行 `pnpm install`，构建后将包含 `.hermes-plugin/` 和构建产物的仓库根目录挂载至 `<HERMES_HOME>/plugins/memloom`，启用插件后执行非交互式 `setup`：

```bash
pnpm run build:hermes && pnpm run pack:hermes:check
# 按 Hermes 指南挂载仓库根目录，再执行以下命令
hermes plugins enable memloom/.hermes-plugin
hermes memloom setup
```

支持多 Profile 三层作用域（共享 `global + workspace` + 隔离 `bot` 与备份前置迁移）、动静分离注入与换区作废、双 `pre_tool_call` 安全门禁（`approvals.mode: off` / `--yolo` 下 4 类高危操作强制 `block` 并引导 `/memloom`）、`USER.md` 全文导入（源文件不变，成功新增的全局画像立即生效并跨 Bot 共享，导入前请检查敏感信息）、无工作区 `bot` 捕获与可配置模型/提供商/思考强度的 `ctx.llm` 多作用域两阶段 Dreaming。

详见 [`docs/agy.md`](docs/agy.md)、[`docs/hermes.md`](docs/hermes.md) 与 [`docs/desktop.md`](docs/desktop.md)。

## 快速开始

1. **写入一条记忆**：在 AGY、DSH 或 Hermes 新会话中让 Agent 记住一条经验（模型调用 `memory_write`），或在 **Memloom Desktop** / DSH Settings → Memory 中新建。显式写入直接生效。
2. **在新会话召回**：开启新会话时，memloom 会在第一次请求前注入一份小型记忆索引；Agent 也可以调用 `memory_search` 搜索摘要，再用 `memory_read` 读取完整正文与来源。
3. **整理与审阅**：在 AGY 中通过 `memory-dream` / `memory-review` Skill，在 DSH 中运行 `/memory dream` / 点击 `Dream now`，在 Hermes 中通过 `/memloom dream run` 与 `/memloom review`，也可直接在 **Memloom Desktop**「待审阅提案」中集中审阅；默认情况下，整理产物先进入 `pending`，确认后才转为可检索的长期记忆。
4. **遗忘与跨端迁移**：使用 `memory_forget` 软遗忘（必要时可恢复），或通过 **Memloom Desktop** 迁移桥在 AGY 与 DSH 之间 `merge` / `replace` 迁移（Hermes 可通过 `memory_export` 与 `/memloom import` 互通兼容 JSON）。

一个典型闭环：

```text
> 构建前先跑 typecheck，避免打包时才发现类型错误。
（Agent 调用 memory_write 写入一条 lesson）

（新会话）> 这次要打包发布，先做什么？
（索引中带回了“构建前先跑 typecheck”的教训）
```

## 配置

共享内核配置默认值由 [`src/core/config.ts`](src/core/config.ts) 统一定义，完整字段见 [`docs/configuration.md`](docs/configuration.md)。当前源码的关键默认行为：

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `autoAcceptProposals` | `false` | 默认保留待审提案 |
| `autoDream` | `false` | 默认不自动调用模型整理，由用户手动触发。 |
| `refreshIndexOnChange` | `false` | 关闭普通增量刷新。Hermes 切换或离开工作区时仍会作废旧索引。 |
| `autoCaptureEpisodes` | `true` | 自动捕获关键片段，但普通片段不直接成为可检索知识。 |
| `indexMaxBytes` | `4096` | 首次记忆索引的字节预算。 |
| `redactSecrets` | `true` | 持久化前执行秘密脱敏。 |
| `injectForSubagents` | `false` | 默认不给每个子任务注入固定上下文。 |

AGY 可在 `${PLUGIN_DATA}/config.json` 或 Desktop 编辑 24 项配置。Hermes 的 `/memloom config` 和 `memory_config` 可编辑 30 项，`hermes memloom config set` 提供自动整理及模型相关选项。DSH 可通过 profile patch YAML 覆盖默认值。

```yaml
- insert:
    - id: memloom
      name: memloom
      config:
        autoDream: false
        autoCaptureEpisodes: true
        refreshIndexOnChange: false
```

## 架构说明

memloom 采用同仓共享内核的多宿主分层架构，核心记忆引擎（`src/core/`）零宿主依赖，统一支撑 AGY 原生插件、DSH Bundle、Hermes Agent 插件与 Memloom Desktop：

- **Shared Core（`src/core/` + `src/shared/`）**：承载 6 表领域模型（记忆、episode、dream、审计、操作日志、会话游标）、BM25 检索、操作日志崩溃恢复、容量与脱敏策略、导入导出与两阶段 Dream/Organize 引擎。
- **AGY 原生插件（`src/agy/`）**：以跨进程 `.memory.lock` 文件锁 JSON 存储（`${PLUGIN_DATA}/memory.json`）、20 个分级 MCP 工具、统一 Hooks（`PreInvocation` / `Stop` / `PreToolUse`）及内置 Skills 打包为自包含目录 `dist/agy-plugin/`。
- **DSH 插件（`src/host/` + `src/client/`）**：以单一 `MemoryService` 注册 `memory` 服务（持久化至 `storageDomain`，默认 `$DSH_HOME/storages/memory.json`），提供 6 个原生工具、`/memory` 命令与 Settings → Memory 管理页（`ctx.remote.memory.*`）。
- **Hermes Agent 插件（`.hermes-plugin/` + `src/hermes/`）**：以无强制第三方 Python 依赖的 Python 3.11+ 薄插件复用 20 个 Stdio MCP 工具，实现多 Profile 双域存储（共享 `global.json` + 隔离 `memory.json`）、双 `pre_tool_call` 安全门禁（含 `approvals.mode: off` 强制 `block`）、`/memloom` 人工通道、异步轮次捕获与可配置 `auxiliary.memloom_dream` 的 `ctx.llm` 后台两阶段 Dreaming（[`docs/hermes.md`](docs/hermes.md)）。
- **Memloom Desktop（`src/desktop/` + `desktop/`）**：采用独立桌面设计系统（`--ml-*` 双主题浮岛工作台、自定义精工控件与官方 DSH / AGY 宿主标识），以无损双格式读写（`dsh-unit` 与 `agy-flat`）、DSH 运行态只读写保护（`WriteGuard`）、写前自动快照备份、跨端聚合检索与跨库迁移桥构建 Electron 桌面客户端。
- **一致性与兼容性**：记忆变更通过 `operations` 状态机与 `contentRevision` 乐观并发控制实现崩溃恢复；兼容导入旧版 `dsh-memory` 导出 JSON。

详见 [`docs/architecture.md`](docs/architecture.md)、[`docs/agy.md`](docs/agy.md)、[`docs/hermes.md`](docs/hermes.md)、[`docs/desktop.md`](docs/desktop.md)、[`docs/memory-model.md`](docs/memory-model.md)、[`docs/dreaming.md`](docs/dreaming.md) 与 [`docs/security.md`](docs/security.md)。

## 明确不做什么

memloom 的 `0.x` 阶段不以以下能力为目标：

- 外部 Embedding 服务或向量数据库；
- 云端账户与跨设备同步；
- 团队多人权限系统；
- 替代宿主（AGY / DSH / Hermes）的历史会话原文搜索；
- 修改宿主会话格式或增加私有会话事件类型；
- 模型权重训练或微调；
- 默认启用未经人工审阅的自动知识激活。

## 开发进度

仓库当前处于 **`0.3.0` 开发版本（0.x）**，已实现并完成自动化测试的范围包括：

- 零宿主依赖共享核心（`src/core/`）：领域存储、CRUD、作用域隔离、版本控制、操作日志、审计、容量控制、导入导出与崩溃恢复；
- 本地 BM25 检索、新会话记忆索引注入（基线与可选增量刷新）、Episode 白名单捕获、条件 `worklog(turn)`、DSH 与 AGY 的口头“记住”捕获与 Dreaming / Organize 整理闭环；
- DSH Dream 队列启动恢复与冷会话启动对账、失败分类/退避/进程内暂停、健康检查、证据分级、worklog 预算、强密钥拒写与按批撤销；
- **Antigravity（AGY）原生插件**：跨进程文件锁持久化、20 个分级 MCP 工具、`PreInvocation`/`Stop`/`PreToolUse` Hooks、两阶段整理 Skills 与自包含构建校验（[`docs/agy.md`](docs/agy.md)）；
- **DSH 插件 Bundle**：6 个结构化原生工具、`/memory` 命令、Settings → Memory 4-Tab 管理页、会话用量小字与 `engines.dsh` 兼容声明；
- **Hermes Agent 原生插件（一期）**：多 Profile 双域存储、20 个分级 MCP 工具、双 `pre_tool_call` 安全门禁（含 `approvals.mode: off` 强制 `block`）、`/memloom` 人工命令、异步轮次捕获与可配置模型/提供商/思考强度的 `ctx.llm` 后台两阶段 Dreaming（[`docs/hermes.md`](docs/hermes.md)）；
- **Memloom Desktop（独立桌面工作台）**：`--ml-*` 浮岛工作台与零原生控件、官方 DSH / AGY 矢量 Logo、五大核心视图（全部记忆、待审阅提案、跨端迁移桥、整理与审计、宿主配置）、DSH `WriteGuard` 并发写保护、写前 20 份自动备份与 Windows `win-x64` NSIS 安装程序（[`docs/desktop.md`](docs/desktop.md)）。

当前默认策略保持 `autoDream=false`、`refreshIndexOnChange=false`、`autoCaptureEpisodes=true`；安装与使用见上文[安装](#安装)与[快速开始](#快速开始)。

## 发布说明

- **分发渠道**：本项目仅通过 [GitHub Releases](https://github.com/JiaMingWang-CN/memloom/releases) 分发 **`memloom-<version>.tgz`**（DSH Bundle）、**`memloom-agy-plugin-<version>.zip`**（AGY 原生插件）与 **`memloom-desktop-<version>-win-x64-setup.exe`**（Windows 桌面端）以及仓库源码（含 Hermes 原生插件构建目标），**不发布 npm 包**。
- **变更记录**：详细变更与各端交付说明见 [`CHANGELOG.md`](CHANGELOG.md)。

## FAQ

**memloom 现在可以用来长期使用吗？**
仓库处于 `0.3.0` 开发版本（0.x），尚未发布稳定版。功能可用且有自动化测试覆盖，但接口、配置与界面仍可能调整。

**会自动整理我的记忆吗？**
默认不会。`autoDream=false`，由你手动触发（AGY 可通过 `memory-dream` Skill，DSH 可运行 `/memory dream` 或点击 `Dream now`，Hermes 可运行 `/memloom dream run`）。保持 `autoAcceptProposals=false` 时，自动整理生成的提案也会保留在 `pending` 待审。

**我说“记住”会直接写入吗？**
DSH 与 AGY 在满足捕获条件、识别到明确请求且本轮没有成功写入时，可直接在当前工作区保存 `preference` 或 `lesson`。Hermes 请明确调用 `memory_write`，不要依赖口头请求自动落库。

**整理出来的记忆会直接生效吗？**
默认需要审阅。`autoDream` 控制是否自动发起整理，`autoAcceptProposals` 控制是否尝试自动接受。后者适用于 DSH 的 Dream 和 Organize，以及 AGY、Hermes 的 Dream。自动接受的条目仍归为派生数据。

**支持语义搜索或向量检索吗？**
不支持。检索使用本地 BM25，不做向量检索，也不依赖外部 embedding 服务。

**记忆会跨设备同步吗？**
不会。数据完全保存在本机各自宿主目录（AGY `${PLUGIN_DATA}/memory.json`、DSH `$DSH_HOME/storages/memory.json`、Hermes `<HERMES_ROOT>/memloom/global.json` 与 `<PROFILE_HERMES_HOME>/memloom/memory.json`），没有云端账户或跨设备同步。

**不同项目或不同宿主的记忆会互相污染吗？**
各宿主默认分库存储，项目记忆按工作区键匹配。全局记忆跨项目可见。Hermes 同一根目录下的 Bot 共享全局和同工作区记忆，Bot 私有记忆仅归当前 Bot。Desktop 可聚合显示多个库，迁移需显式执行。

**如何备份或跨端迁移记忆？**
跨端迁移可用 Desktop 或 JSON 快照。快照只包含选定记忆与会话片段，不含完整审计、操作、游标和 Dream 历史。`/memory export` 只返回摘要。完整备份请在停止写入后保存原库，Hermes 双域模式需同时保存共享库和各 Profile 库。

**卸载插件会删除我的记忆吗？**
禁用或卸载 AGY / DSH / Hermes 插件后会停止注入与捕获，历史会话保留；记忆数据保留在各自本地目录中，可按需手动清理。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。赞助商品牌及标识的权利归其各自所有者。

---

<div align="center">

**让经验留下来，让每个新会话接着前进。**

memloom · Local-first long-term memory · 0.3.0-dev

</div>
