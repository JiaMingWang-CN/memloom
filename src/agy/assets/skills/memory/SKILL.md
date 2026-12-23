---
name: memory
description: >-
  长期记忆对话式管理入口。当用户需要查看记忆状态、搜索或浏览记忆、显式记录或更新规则偏好、
  软遗忘或恢复条目、查询审计日志、导出或导入记忆快照、调整插件配置或重建派生数据时使用。
---

# 长期记忆管理（Memory）

本技能提供与 Memloom MCP 工具配合使用的标准管理流程：在 AGY 命名空间下通常呈现为 `memory_*` 或 `memloom_memory_*`，在 Hermes Agent 下通常呈现为 `mcp__memloom__memory_*`。

## 1. 常用操作路由

| 用户意图 | 对应工具 | 说明 |
| :--- | :--- | :--- |
| 查看计数、最近恢复与配置 | `memory_status` | 只读概览，可先定位问题与统计 |
| 按关键词检索记忆 | `memory_search` → `memory_read` | `search` 仅返回摘要并计入匹配次数；按需 `read` 才读取正文与引用 |
| 分页浏览记忆 | `memory_list` | 支持按 `status`、`type`、`tags`、`query` 筛选；`scope: "all"` 或跨工作区需弹窗确认 |
| 新增或更新长期记忆 | `memory_write` | 立即 `active`（`ownership: "user"`）；更新时必传 `id` 与 `expectedContentRevision` |
| 软遗忘（归档） | `memory_forget` | 将 `active` 转为 `archived`，可恢复 |
| 恢复已归档记忆 | `memory_restore` | 敏感操作，受 AGY `PreToolUse` `force_ask` 或 Hermes `pre_tool_call` 门禁保护 |
| 永久物理删除 | `memory_delete` | 敏感操作，需 `id` 与 `expectedContentRevision`，不可恢复；Hermes 在 `approvals.mode: off` / `--yolo` 下会硬阻断并引导使用 `/memloom delete` |
| 查看审计历史 | `memory_audit` | 可按 `memoryId`、`dreamId`、`limit` 过滤 |
| 导出记忆快照 | `memory_export` | 纯只读，绝不自动清空归档；指定 `outputPath` 或跨工作区时触发确认门禁，且不覆盖既有文件 |
| 导入记忆快照 | `memory_import` | 敏感操作；支持 `merge` / `replace`，`replace` 会覆盖作用域内已有记录（Hermes 在 `approvals.mode: off` / `--yolo` 下会硬阻断并引导使用 `/memloom import`） |
| 修改运行配置 | `memory_config` | 敏感操作；修改后即时热生效，仅允许当前宿主开放的可编辑配置字段（AGY 24 项，Hermes 30 项含后台 Dream 模型配置），拒绝未知字段 |
| 重建派生记忆 | `memory_rebuild` | 敏感操作；清理未审阅且未置顶的派生记忆，重置作用域内的片段和游标，保留 `user` 记忆，不自动回放历史 |
| 清空存储 | `memory_purge` | 敏感操作；不可逆清空指定作用域或全部记忆（Hermes 在 `approvals.mode: off` / `--yolo` 下会硬阻断并引导使用 `/memloom purge`） |

## 2. 执行规范

1. **写入前先检索**：创建前先用 `memory_search` 确认无重复；发现旧记录需修正时，先 `memory_read` 读取最新 `contentRevision` 再调用 `memory_write` 更新。
2. **严守内容边界**：不写入密钥、文件源码、命令输出或已自动加载的仓库文档；若遇密钥，仅记录配置位置。
3. **尊重作用域与门禁**：`type: "profile"`（用户画像）固定归属 `global`；`global` 仅允许 `profile` 与 `preference`。DSH/AGY 未绑定有效工作区时仅允许读写 `global`（`profile`/`preference`）；Hermes 支持 `global`、`bot`（当前 Bot 专属记忆，无工作区时默认归属）与 `workspace`（跨 Bot 共享项目记忆，可通过 `/memloom workspace <abs-path>` 按物理 `session_id` 显式绑定）。Hermes 动态召回支持 `recallMode`（默认 `turn`，CLI 可经 `hermes memloom config set --recall-mode baseline` 回退）。`/memloom import-user-md` 会把 `USER.md` 全文直接写为共享的全局画像，源文件不变。提醒用户先检查内容是否适合跨 Bot 共享。切勿伪造路径或尝试绕过 AGY `PreToolUse` / Hermes `pre_tool_call` 确认门禁。当 Hermes 处于 `approvals.mode: off` 或 `--yolo` 并拦截高危操作时，直接提示用户改用 `/memloom` 人工命令。
4. **整理与审阅跳转**：若用户希望从近期会话提炼提案或合并重复记忆，切换至 `memory-dream` 技能；若要逐条审阅 `pending` 提案，切换至 `memory-review` 技能。
