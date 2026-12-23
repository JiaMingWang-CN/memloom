# Dreaming

Dreaming 从会话片段提炼记忆。DSH 在宿主内调用模型，AGY 和 Hermes 使用准备与提交两阶段协议。Hermes 后台运行时由 `ctx.llm` 完成提炼。整理输入可能发送到所选模型服务。

## 触发方式

- **手动**：DSH 中通过 `/memory dream` 命令或 `memory_dream` 工具立即入队；AGY 中通过 `memory-dream` Skill 驱动 `memory_dream_prepare` / `memory_dream_commit` 两阶段工具；Hermes 中通过 `/memloom dream run` 或 MCP 两阶段工具触发。Hermes 还可用 `/memloom dream run --scope bot` 整理当前 Bot 的片段。DSH 手动整理可处理当前工作区中 `status` 为 `new`、`failed-retryable` 或 `skipped` 的 episode，`since` 可选，且只按 episode 创建时间过滤（`createdAt >= since`）。
- **自动（默认关闭）**：只有当用户显式设置 `autoDream = true` 时才启用。在 DSH 中，`turn/end` 后 `dreamIdleDelayMs`（默认 30 秒）防抖，期间有新 `turn/start` 则取消并重新计时；入队前与执行前均按 `dreamLookbackDays`（默认 7 天，含边界时刻，显式 `since` 取较晚者）核验 `new`/`failed-retryable` 合格片段，空批不持久化 `queued` 记录、不创建运行操作也不占用冷却，实际认领片段后才起算 `autoDreamMinIntervalMs`（默认 5 分钟）并在失败终态保留实领 `episodes` 计数；队列全局并发 1，排队后失去候选或认领竞争输家直接取消并结清运行操作。在 AGY 中，`Stop` 捕获到新片段后标记待整理状态，并在满足 `autoDreamMinIntervalMs` 后于下次 `PreInvocation` 注入提醒，由主代理按 `dreamSubagentModel`（默认 `flash`）派生后台子代理执行两阶段整理。在 Hermes 中，正常结束的主会话（`on_session_end`）按 `(hermes_home, scope_key)` 单飞锁在后台通过 `ctx.llm`（`auxiliary.memloom_dream`）异步执行两阶段整理。
- **冷会话回填（随 autoDream 开启）**：`sessionCursors` 按 `sessionId` 记录 `lastProcessedSeq`，只扫描最近 `dreamLookbackDays`（默认 7 天）内、属于本工作区的会话，从游标之后读取以避免重复提炼，每次最多 `dreamMaxSessionsPerRun`（默认 10）个会话。

`autoDream` 只决定是否自动发起整理。`autoAcceptProposals` 默认关闭，开启后三端仅对 Dream 尝试自动接受；Organize 在 DSH、AGY 与 Hermes 上均保留人工审阅，不借用 Dream 的自动接受规则。

## 整理已有记忆（organize）

Organize 从单一目标作用域选取最多 60 条 `active` 记忆，不消费片段队列。按重要度降序、更新时间升序选取，每条提供 ID、类型、作用域、重要度、标题和最多 512 字节正文。工作区整理不混入全局记忆。DSH 使用 `/memory organize` 或 `memory_organize`，AGY 与 Hermes 使用 `memory_organize_prepare` 和 `memory_organize_commit`。

- 模型输出仍为 `{"memories":[...]}`；每条必须带非空 `supersedes`，引用本次输入中真实存在的记忆 id；`sourceEpisodeIds` 可为空。
- 产物默认为 `pending`、`origin='dream'`、`ownership='derived'`；`proposalKey` 仍按 type、scope、规范化标题、正文 hash 与排序后的来源计算（来源为空）。
- 接受一条 organize 提案时，服务端先把它 `supersedes` 中所有仍为 active 的记录逐条归档（每条走独立的 `memory.archive` 操作并留审计），再在 `memory.accept` 中激活新记录；不会出现两条 active。
- 被归档的旧记录不属于 dream run 的撤销范围（归档以用户身份记录），需要恢复时用管理页 Restore。
- 作用域内没有 active 记忆时，organize 直接以 `completed` 结束、不调用模型。

## 启动恢复与冷会话对账（DSH）

- 服务启动时先打开存储并完成 `operations.recover()`；该步骤失败会使服务不 ready。随后执行 dreamer 的 `failInterruptedRuns()` 与 `resumeQueued()`，这两个恢复步骤失败只记录警告，不阻断服务 ready；最后才构建检索索引与注册工具。
- **`queued` dream 恢复**：持久化的 `queued` dream 会按原 dream id 重新排队，不新建 dream；排序上手动请求优先于自动请求，自动请求优先于 rebuild；已在调度队列中的 id 会跳过，因此重复调用恢复不会生成重复 dream 或重复提案。该恢复不受 `autoDream` 影响，显式排队的手动 dream 在默认关闭自动整理时也会恢复。
- **运行中断处理**：没有留下可恢复 operation 的 `running` dream 会被标记为 `failed`，错误信息说明运行被重启中断；其名下仍为 `processing` 的 episode 会回到 `failed-retryable`，`attempts` 加 1。片段的完成、跳过与释放均校验当前仍为 `processing` 且 `dreamId` 匹配本轮认领，超时回收后的迟到提交或释放不会覆盖新任务认领的片段。
- **冷会话启动对账**：仅当 `autoDream = true` 且冷会话数据源可用时执行。启动会列出会话并按规范化工作区分组，只处理 `createdAt` 在最近 `dreamLookbackDays`（默认 7 天）内的冷会话，逐个工作区串行回填，避免并发写同一存储域；某工作区失败只记录警告，不影响其他工作区。对账异步执行，不阻塞插件加载。`autoDream = false` 时启动既不读取冷会话，也不因冷回填调用 LLM。
- `sessionCursors` 只在对应 dream `completed` 后推进；`failed` / `cancelled` 不推进，避免下次启动跳过未整理的内容。

## 失败分类、退避与暂停（DSH）

Dream 失败会先归入 `fatal` / `transient` / `other` 三类，再决定重试与暂停策略：

- **`fatal`**：401 / 402 / 403、鉴权失败、无效或缺失凭据、额度与计费不足等。自动 dream 立即暂停，后续自动触发不再入队；手动 dream 仍可执行。错误信息会写成可读原因并脱敏。
- **`transient`**：408 / 425 / 429 / 5xx、限流、超时、网络连接失败、`fetch failed`、服务暂时不可用等。连续第 1 次失败后至少等待 60 秒，第 2 次后至少等待 180 秒，第 3 次起暂停自动 dream；成功运行会清零连续计数并清除退避。
- **`other`**：模型输出不是合法 JSON、条目字段非法等无法归类的失败。episode 保持 `failed-retryable`，不会标为 `processed`；同一个 episode 连续 3 次 `other` 失败后会被标记 `skipped`，dream 错误信息包含 `skipped after 3 attempts`，后续自动 dream 不再领取该 episode；手动 dream 仍可通过 `since` 或重试策略重新纳入。
- **暂停状态**：fatal 失败或手动 dream 失败都会暂停自动 dream；手动 dream 成功会清除暂停与退避。失败计数、退避截止时间与暂停原因只保存在当前进程内，不写入 storage；**重启后暂停与退避状态重置**，自动 dream 从正常状态重新开始。该机制没有新增配置字段，也不修改 `autoDream` 用户配置。

## 模型模式（DSH）

`dreamModelMode = 'follow-session' | 'fixed'`，默认 `follow-session`：

- **`follow-session`**：自动 dream 使用该工作区最近活跃会话的 `modelSelection` 投影（`next ?? lastUsed`）；会话已冷时读取其日志中最后一个 `model/selection` 事件；手动 dream 使用发起命令/工具的 agent 当前选择；无会话上下文时退回 `agentDefaultModel.currentSelection()`。
- **`fixed`**：使用配置的 `dreamProvider` + `dreamModel`；缺失时退回默认模型并在 dream 状态中记录警告。
- `dreamReasoningEffort` 可选；设置后在两种模式下都覆盖思考强度。未设置时，`follow-session` 沿用会话的 reasoningEffort，`fixed` 使用模型适配器默认值。

调用使用 `ctx.llm.stream({ provider, model, reasoningEffort, system, messages, maxTokens, signal })`，受 `dreamMaxTokens`（默认 4096）与 `dreamMaxEpisodes`（默认 40）限制；输出 JSON 校验失败时追加一次修复提示重试，仍失败则按上述失败分类处理，领取的 episode 回到 `failed-retryable`（连续 `other` 失败达到阈值时标记 `skipped`）。

## 健康检查、证据分级与记录原则

### 健康检查

每次需要调用模型的 dream 前都会在代码中机械计算当前作用域的健康状态，并把有问题的项渲染成英文短句放进 prompt 的 `## Health checks already computed` 段落：

- 待处理 episode 数（`new` + `failed-retryable`）；
- 相同 `toolName + toolError` 签名的重复工具失败数；
- 待审阅提案数；
- 与 active 或 pending 记录重复的规范化标题；
- 当前工作区是否缺少 active `worklog(daily)`。

健康检查还会统计各类型 active 记忆数量供内部检查使用，但只有上述有问题的项进入 prompt。健康检查只输出计数与标题，不读取或输出正文全文，也不改变 dream 输出的 JSON 结构。它只是提示模型优先处理积压与重复，不替代人工审阅。

### 证据分级

- 只使用提供的 episode 事实，不引入外部知识，不编造细节。
- 用户明确说过的内容视为证据，按“用户陈述”记录并引用提供该内容的 episode id；不因为没有工具输出佐证而降级。
- 助手没有工具结果或用户陈述支持的断言标为 `unverified`，或在正文中省略。
- 每条输出必须带至少一个 `sourceEpisodeIds`，引用实际提供的 episode，不得缩短 episode id。

### 记录与噪声过滤原则

- **捕获期过滤**：自动捕获阶段会跳过常见瞬时/通用工具失败（如 `UNKNOWN`、`UNKNOWN_TOOL`、`FS_NOT_FOUND`、`FS_EDIT_NOT_FOUND`、`SEARCH_FAILED`、`WEB_PROVIDER_ERROR`、`TIMEOUT` / `RATE_LIMIT` 等），以及未包含用户纠正的中止/取消轮次（`interrupted` / `cancelled` / `aborted`），避免低价值噪声进入 `episodes` 队列。
- **宁缺毋滥与空输出收敛**：当批次片段仅包含常规执行、一次性状态快照、未验证猜测或与现有记录重复的信息时，模型应直接返回空数组 `{"memories":[]}`；空输出与本次未被任何提案引用的已认领片段会标记为 `skipped`（不再退回 `failed-retryable` 循环重跑）。
- **尊重 `worklogCapture: "off"`**：当关闭工作日志捕获时，Dream 系统提示词、输出 schema 与提交校验均会禁止输出 `worklog` 类型。
- **纳入已有 `pending` 去重上下文**：Assemble `## Related memories` 时同时纳入当前作用域的 `active` 与 `pending` 提案（标注 `|pending`），避免对未审阅队列中的同类主题重复提案。
- **一条一主题**：一条记忆只讲一个主题，混合主题时拆开。
- **记录持久规则**：记录长期有效的规则，而不是一次性事件。
- **只记环境给不回来的东西**：教训、做通的路子、验证过的规则、坑与进行中的计划值得记录；代码、文件内容、当前配置值、git 历史与命令输出不记录。
- 跳过工具定义已经写明的参数约束（必填参数、参数格式与返回结构）。
- 绝不将项目约束、仓库约定、临时进展、单次寒暄、引用的第三方文字或猜测写入 `profile`；个人偏好、项目约束与 Bot 约定必须分开。
- 绝不写入 API key、token、密码或私钥等密钥，只记录凭据配置的位置。

## Pending 语义

- Dream 和 Organize 新建的提案初始为 `pending`，来源为 `dream`，所有权为 `derived`。启用自动接受且适用于本次整理时，成功接受的条目转为 `active`，保留派生所有权。
- `pending` 不参与常规检索与索引。可在 DSH 设置页、Desktop 待审阅视图、AGY/Hermes 的 `memory-review` Skill 或 Hermes 的 `/memloom pending` 中查看。
- 人工接受或编辑后接受时，状态转为 `active`，所有权转为 `user` 并写入 `reviewedByUserAt`。
- 高置信度不等于事实：模型不会因为“很有把握”而绕过审阅，`confidence` 不作为自动置为 `active` 的依据。
- **可选同次派生摘要与可丢弃缓存**：Dream 输出的每条 `memories` 项（及 DSH 历史 `wikiUpdates` 项）可附带可选 `summary` 字符串；Organize 不请求也不消费模型摘要（严格 MCP `memory_organize_commit` 继续拒绝额外字段）。摘要先经过本地安全规则校验（脱敏、危险标记、长度上限与数字/比较符/否定禁令保真），仅在通过校验时写入独立的可丢弃缓存（按 `domain`、`scope`、`id`、`revision`、`hash`、`rules`、`epoch` 精确匹配）；不给 `MemoryRecord`、`DreamRun`、审计快照或导出格式新增任何字段。编辑正文、拒绝、撤销、删除、替换或清空会立即使旧摘要失效并丢弃迟到写入，缺失、冲突或缓存损坏时自动回退本地提取。
- **整理结果细分统计**：业务提交完成后，会将最近一次运行的新建、更新、重复、未引用、空提案、待审与已激活计数写入独立的可丢弃缓存 `<root>/dream-outcomes/`。该缓存不改变 `MemoryRecord`、`DreamRun`、审计快照或交换格式；删除或损坏后仅报告未知，不影响冷却与后续认领。“完成但无新建”会按空提案、重复、更新与未引用分别区分，不一律判为失败。非法顶层 JSON（如数组根节点、非数组 `memories` 或 `wikiUpdates`）会判定失败并释放已认领片段，保留缺字段与 DSH 历史 `wikiUpdates` 数组的兼容性。
- 例外：`worklog(turn)` 是确定性写入，不调用 LLM，即使 `autoDream = false` 也按条件生成。

## proposalKey 与重复提案

- 服务端为每条 dream 输出计算稳定 `proposalKey = sha256(type | scope | normalizedTitle | contentHash | sorted(sourceEpisodeIds))`，写入 `MemoryRecord.proposalKey`。
- **完全重复**：任何状态（`pending` / `active` / `archived`）命中同一 `proposalKey` 时跳过创建，并把对应 episode 标记 `processed`。
- **换措辞的重复提案**：`proposalKey` 只识别完全重复。对同 scope + type + 规范化标题且 `sourceEpisodeIds` 有交集的输出，不新建 pending：已有 pending 则把新正文、来源与 confidence 作为该 pending 的新候选版本（经 `memory.update` 留审计）；已有 active / archived 则只保留现有记录并记录“重复提案已跳过”，不静默覆盖。
- **普通归并**：内容 hash 相同直接跳过；高相似度（Jaccard ≥ 0.85）按既有规则合并；`wiki` 按标题 upsert。

## 撤销

- dream 产生的每个变更都写入审计表，审计保留变更前/后的结构化快照，并按 dream run 归组。
- Settings 页可按 dream run 撤销（`dream.undo`），管理页的最近运行动作卡直接调用 `memory/undoDream`。撤销只回滚该 run 产生的变更；若某条记忆在 run 之后被用户手工编辑过（`contentRevision` 已变化），跳过该条并报告“已被后续编辑，未回滚”。
- 统计字段（`matchCount` / `useCount`）的变化不会阻止撤销。
- 部分撤销如实报告“已撤销 N 条、跳过 M 条”，不假装全部成功。

## 当前限制

- DSH 每批通常请求模型一次，结构校验失败时可再尝试一次修复。整理使用片段摘要和相关记忆，不提供转录检索工具。AGY 与 Hermes 的模型调用由执行两阶段协议的代理或后台任务负责。
- Organize 每次最多读取 60 条同作用域记录，不跨工作区合并。
- 最近工作索引最多 3 条：优先 dream 产出的 active `worklog(daily)`，不足时用最近 7 天内 active `worklog(turn)` 补足，只取标题与日期。
- `dreamMaxEpisodes`（默认 40）、`dreamMaxTokens`（默认 4096）以及 episode 摘要预算与相关记忆条数都是默认预算；健康检查与证据分级不会扩大这些预算。
- 自动整理默认关闭。DSH 的自动冷会话回填受 `autoDream` 控制，人工审阅策略由独立的 `autoAcceptProposals` 决定。
