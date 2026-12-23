# 记忆模型

本文描述当前开发版本（0.x）已实现的五类记忆、三层作用域与所有权规则。

## 五类记忆

| 类型 | 内容 | 允许作用域 | 典型来源 |
| --- | --- | --- | --- |
| `profile` | 用户身份、角色、专业背景、稳定客观事实（跨项目/跨 Bot 画像） | `global` | 用户显式写入、dreaming 提取、`USER.md` 导入 |
| `preference` | 用户沟通偏好、工作习惯、长期目标与交互风格 | `global`、`workspace`、`bot` | 用户显式要求、整理提案 |
| `lesson` | 触发条件、错误、正确做法、可复用规则 | `workspace`、`bot` | 用户纠正、工具失败后改对、dreaming |
| `worklog` | 一次有实际产出或明确完成结果的工作摘要 | `workspace`、`bot` | 满足条件的 turn、dreaming 日汇总 |
| `wiki` | 项目架构、约定、命令、关键决策，Markdown 正文可互链 | `workspace`、`bot` | dreaming 归并、显式写入 |

`worklog` 有 `worklogKind`：

- `turn`：单个 turn 的轻量摘要，默认**不进入**常驻索引；当没有足够的 `worklog(daily)` 时，作为索引“最近工作”的兜底进入（最近 7 天窗口、总数不超过 3 条）；仅当同作用域内 `daily.sourceEpisodeIds` 完整覆盖非空来源集合，或双方具备完全一致的非空完整来源坐标集合（`sessionId + eventSeq` 或 `sessionId + turn`，坐标类型须一致）时抑制重复展示，纯寒暄不占名额；由满足条件的 `turn/end` 确定性生成（`origin='system'`、`ownership='derived'`、`active`），不调用 LLM。DSH 子代理轮次可写入片段，但不生成 `worklog(turn)`。Hermes 捕获会过滤子代理轮次。
- `daily`：dreaming 将多个 turn episode 汇总成的日工作日志，是索引“最近工作”的首选来源，产物默认为 `pending`。

### 索引摘要规则

索引条目使用本地安全摘要提取，不修改原文、统计字段或 `memory_search` 返回片段，也不为摘要额外调用模型：

- 含中日韩文字时上限为 **120** 个 Unicode 码点，其余文本上限为 **240** 个 Unicode 码点；超长时不截断受保护句子，退回标题与 `memory_read` 读取指引。
- 先执行脱敏，拒绝强密钥、危险标记（如 `</system-reminder>`）及空值。
- 对含阿拉伯数字、版本号、百分比、比较符或否定/禁令/前置条件/待审状态（如 `不`、`禁止`、`不得`、`仅`、`除非`、`待批准`、`not`、`never`、`only`、`unless`）的句子，优先完整保留原句；候选中引入原文没有的受保护信息或将“待批准”反转为“已批准”时直接拒绝并回退到本地提取。
- 工作日志标题与摘要去除独立的“明白”“已收到”等应答前缀及重复日期，无依据时不猜测下一步。
- 摘要指纹基于实际输出计算，统计字段变化不触发无效刷新。

每条记忆包含：`id`、`type`、`worklogKind`、`scope`、`origin`、`ownership`、`pinned`、`title`、`body`（Markdown）、`tags`、`status`、`confidence`、`importance`、`contentRevision`、`statsRevision`、`sourceRefs`、`sourceEpisodeIds`、`supersedes`、`proposalKey`、`reviewedByUserAt`、`createdAt`、`updatedAt`、`lastMatchedAt`、`matchCount`、`lastUsedAt`、`useCount`、`contentHash`、可选 `expiresAt`。

状态 `status`：

- `active`：可检索、可注入。
- `pending` 是待审提案，不参与常规检索或索引。可通过 DSH 设置页、Desktop、AGY/Hermes 的 `memory_list` 或 Hermes 的 `/memloom pending` 查看。
- `archived`：软遗忘或过期归档；不参与检索与注入，可在管理页恢复。

## 作用域

- `global`：所有工作区与 Bot/Profile 可见；允许 `preference` 与 `profile` 两类记忆，用于“回复用中文”“不要自动提交”等跨项目偏好及用户长期画像。
- `bot`：绑定单个 Bot / Profile（`scope: { kind: 'bot', key, name? }`），允许四类记忆（`preference`、`lesson`、`wiki`、`worklog`）。当前在 Hermes 多 Profile（Bot）场景启用，用于承载某个 Bot 独享的协作约定、无工作区会话的轮次捕获与 Dream 整理；DSH 与 AGY 默认不暴露 `bot` 作用域写入，Memloom Desktop 支持查看、筛选与迁移已有的 `bot` 作用域记忆。
- `workspace` 按规范化路径保存 `lesson`、`wiki`、`worklog` 和 `preference`。未指定作用域时，DSH 与 AGY 有工作区就将偏好写入工作区，无工作区时写入全局。Hermes 的偏好默认写入当前 Bot。用户画像始终属于全局。
- 未指定工作区（无 `cwd` 的会话）：在 DSH 与 AGY 中降级为仅可见 `global` 记忆、不写工作区记忆；在 Hermes 中自动可见 `global + bot` 记忆，并将无工作区轮次捕获与 Dream 整理落入当前 `bot` 作用域。
- 子代理：默认继承其 `cwd` 对应的工作区记忆；`injectForSubagents` 默认 `false`（不给每个子任务增加固定上下文），子代理的 episode 照常捕获，但不生成 `worklog(turn)`。
- 常规检索按当前上下文过滤。DSH 与 AGY 可见当前工作区和全局，Hermes 还可见当前 Bot。管理界面的跨库或全范围视图可显示其他工作区。Hermes 同一根目录下的 Bot 共享全局及同一工作区记忆，独立保存 Bot 记忆、会话片段、游标和新建的 Dream 记录。

`memory_write` 不能改变已有记忆的作用域；把工作区记忆扩大为全局必须通过显式用户管理动作。

## 所有权

`autoAcceptProposals` 默认关闭。自动接受会激活提案但保留 `derived` 所有权。人工接受会将所有权转为 `user`。Hermes 的 `import-user-md` 直接创建全局 `profile`，不会拆分成偏好提案。

- `ownership = 'user'`：显式创建/编辑/导入的记忆，以及用户执行 Accept、Edit before accept、Restore 后的提案。`rebuild` 永不删除。
- `ownership = 'derived'`：dreaming 生成、且从未经过人工确认或编辑的记忆。未置顶且未经审阅时，`rebuild` 可删除。
- `reviewedByUserAt`：用户执行 Accept / Edit before accept / Restore 时写入；即使 `origin = 'dream'`，`ownership` 也转为 `user`，并记录审核操作。这样用户审阅通过的长期知识不会在 rebuild 时消失。
- `pinned = true`：用户显式保护，任何自动清理、归档、rebuild 都不得删除；仍可由用户手动永久删除。

**Rebuild 不是备份恢复。**它删除选定范围内未审阅且未置顶的派生记忆，同时重置该范围的片段与游标。`since` 可限制待删除记忆的更新时间，但不缩小片段或游标的重置范围。只有 DSH 宿主可进一步按 `rebuildLookbackDays` 或 `since` 回放可用的冷会话。`user` 拥有的记忆、导入内容与用户编辑过的条目一律保留，但不保证能从 session log 精确恢复。

**容量保护。**`maxActiveMemories` 溢出时只会自动归档未审阅的 `derived`、非 pinned 记录；用户拥有的记录与 pinned 记录不会被自动归档，容量不足时新增/恢复/接受提案会以 `MEMORY_CAPACITY` 拒绝。

## 统计与版本

- `matchCount` / `lastMatchedAt`：`memory_search` 命中时更新，仅用于诊断与排序辅助，不做自增强。
- `useCount` / `lastUsedAt`：只有当模型调用 `memory_read` 读取完整正文时更新；搜索命中不算使用。
- `contentRevision` 只随业务字段（标题、正文、标签、作用域、状态、importance、pinned 等）变化递增；`statsRevision` 只随统计字段变化递增。撤销与 CAS 只比较 `contentRevision`。
- `supersedes`：dreaming 纠错时在新版本中列出被替代的旧条目 id；新版本 `pending` 时旧条目保持 `active`，Accept 时按操作日志先归档旧条目再激活新条目，绝不出现新旧同时 `active`。
