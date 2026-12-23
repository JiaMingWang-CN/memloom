/**
 * Unified AGY Hook CLI entrypoint handling `PreInvocation`, `PreToolUse`, and `Stop`.
 *
 * Verified AGY PreToolUse / `overwrite` / `transcript.jsonl` contract (Spec §5.3):
 * - Common stdin camelCase fields: `conversationId`, `workspacePaths`, `transcriptPath`,
 *   `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`,
 *   plus `toolCall: { id, name, args }` and `stepIdx` on `PreToolUse`.
 * - Direct/eager MCP calls arrive as `toolCall.name = "mcp_<server>_<tool>"` (or
 *   `dsh-memory_memory_*` / `memory_*`) with top-level parameters in `toolCall.args`.
 *   `overwrite: { __agyHostContext: ... }` shallow-merges into `toolCall.args`.
 * - Wrapped/lazy `call_mcp_tool` calls arrive as `toolCall.name = "call_mcp_tool"`
 *   with `toolCall.args = { ServerName, ToolName, Arguments }` (or lowercase variants).
 *   Because AGY `overwrite` performs a top-level shallow merge on `toolCall.args`
 *   (nested objects are replaced wholesale, not deep-merged), injecting host context
 *   for `call_mcp_tool` MUST replace the entire wrapper arguments key:
 *   `overwrite: { [wrapperArgsKey]: { ...innerArgs, __agyHostContext } }`.
 * - `hooks.json` `PreToolUse` matcher `".*memory_.*|call_mcp_tool"` matches both forms.
 *
 * Failure policy (Spec §5.7):
 * - `PreInvocation` & `Stop`: fail-open (`{}`), logging redacted diagnostics to
 *   `${PLUGIN_DATA}/logs/hook-errors.log` (size-rotated). `Stop` NEVER returns `continue`.
 * - `PreToolUse` on any memory tool: fail-closed (`decision: "force_ask"`).
 * @module memloom/agy/hook-cli
 */
import { realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { dreamCutoff, eligibleEpisode } from '../core/dream-eligibility.ts'
import { MemoryEngine } from '../core/engine.ts'
import {
  foldIndexSources,
  foldRawIndexSources,
  planIndexRefresh,
  resetInvalidations,
} from '../core/index-protocol.ts'
import {
  DEFAULT_INDEX_MAX_BYTES,
  PROTOCOL_VERSION,
  baselineIdOf,
  entryOf,
  composeMemoryIndex,
  fitReset,
  renderBaseline,
  type MemoryIndexSourceService,
} from '../core/indexing.ts'
import { OperationError } from '../core/operations.ts'
import { redactSecrets } from '../core/redact.ts'
import { isGlobalMemoryType } from '../core/storage-contract.ts'
import {
  isProgressQuery,
  isPureAcknowledgement,
  selectTurn,
  turnMatchedIds,
} from '../core/turn-recall.ts'
import { normalizeWorkspaceKey } from '../core/workspace.ts'
import { MemoryId, MEMORY_INDEX_SOURCE_KIND, type MemoryIndexSource } from '../shared/types.ts'
import { readRecallEpoch, rotateRecallEpoch } from '../shared/recall-epoch.ts'
import { recordHealthStageSafe } from '../shared/health-cache.ts'
import { loadSummarySnapshot, saveSummaryCandidates } from '../shared/summary-cache.ts'
import { AgyConfigStore } from './config-store.ts'
import { resolveAgyDataPaths } from './paths.ts'
import { beginDelivery, finishDelivery, type BeginDeliveryOptions } from './session-delivery.ts'
import {
  AgyDreamReminderStore,
  AgySessionStateStore,
  type AgySessionState,
  type SessionStorageFault,
} from './session-state.ts'
import { FileMemoryDomain } from './storage.ts'
import { REGULAR_TOOL_NAMES, SENSITIVE_TOOL_NAMES } from './tools.ts'
import { captureAgyTranscript, extractUserRequestText } from './transcript-capture.ts'
import {
  TURN_MAX_DISTINCT_IDS,
  TURN_QUERY_SOFT_TIMEOUT_MS,
  activeSuppressionVisible,
  canRepeat,
  countDistinctGroupIds,
  createTurnWindow,
  hashRequestFingerprint,
  isRequestReentry,
  recordTurnShown,
  type TurnWindow,
} from './turn-window.ts'
import {
  HOST_CONTEXT_ARG_KEY,
  createHostContextNonce,
  type HostContextPayload,
} from './workspace-resolver.ts'

const MAX_LOG_BYTES = 256 * 1024

const REGULAR_TOOL_SET = new Set<string>(REGULAR_TOOL_NAMES)
const SENSITIVE_TOOL_SET = new Set<string>(SENSITIVE_TOOL_NAMES)
const ALL_KNOWN_TOOLS: readonly string[] = [...REGULAR_TOOL_NAMES, ...SENSITIVE_TOOL_NAMES].sort(
  (left, right) => right.length - left.length,
)

/** Resolved memory tool target from an AGY `PreToolUse` `toolCall` payload. */
export interface ResolvedHookTargetTool {
  toolName: string
  toolArgs: Record<string, unknown>
  wrapped: boolean
  wrapperArgsKey?: 'Arguments' | 'arguments'
}

interface InternalTargetResolution {
  target?: ResolvedHookTargetTool
  isMemoryTool: boolean
  memoryToolName?: string
  malformedArgs: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAbsoluteWorkspacePath(rawPath: string): boolean {
  return path.win32.isAbsolute(rawPath) || path.posix.isAbsolute(rawPath)
}

function canonicalMemoryToolName(rawName: string): string | undefined {
  const trimmed = rawName.trim()
  for (const known of ALL_KNOWN_TOOLS) {
    if (
      trimmed === known ||
      trimmed.endsWith(`_${known}`) ||
      trimmed.endsWith(`:${known}`) ||
      trimmed.endsWith(`/${known}`) ||
      trimmed.endsWith(`.${known}`)
    ) {
      return known
    }
  }
  return undefined
}

function parseObjectOrJson(raw: unknown): {
  ok: boolean
  value: Record<string, unknown>
} {
  if (raw === undefined) return { ok: true, value: {} }
  if (isPlainObject(raw)) return { ok: true, value: raw }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return { ok: true, value: {} }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isPlainObject(parsed)) return { ok: true, value: parsed }
    } catch {
      return { ok: false, value: {} }
    }
  }
  return { ok: false, value: {} }
}

function unwrapToolNameString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'string' && parsed.trim().length > 0) {
      return parsed.trim()
    }
  } catch {
    // Plain string value.
  }
  return trimmed
}

function isMemoryServerName(serverName: string | undefined): boolean {
  if (serverName === undefined) return true
  const trimmed = serverName.trim()
  if (trimmed.length === 0) return true
  return (
    /^(?:(?:memloom|dsh-memory)[_:-])?memory$/i.test(trimmed) || /memloom|dsh-memory/i.test(trimmed)
  )
}

function resolveTargetDetailed(
  toolCall: { name?: unknown; args?: unknown } | undefined,
): InternalTargetResolution {
  if (toolCall === undefined || typeof toolCall.name !== 'string') {
    return { isMemoryTool: false, malformedArgs: false }
  }
  const rawName = toolCall.name.trim()
  if (rawName.length === 0) {
    return { isMemoryTool: false, malformedArgs: false }
  }

  // Direct MCP memory tool call
  const directCanonical = canonicalMemoryToolName(rawName)
  if (directCanonical !== undefined) {
    const parsedArgs = parseObjectOrJson(toolCall.args)
    return {
      isMemoryTool: true,
      memoryToolName: directCanonical,
      malformedArgs: !parsedArgs.ok,
      target: {
        toolName: directCanonical,
        toolArgs: parsedArgs.value,
        wrapped: false,
      },
    }
  }

  // Wrapped lazy `call_mcp_tool`
  if (rawName === 'call_mcp_tool' || rawName.endsWith('_call_mcp_tool')) {
    const outerParsed = parseObjectOrJson(toolCall.args)
    if (!outerParsed.ok) {
      const rawHint = typeof toolCall.args === 'string' ? toolCall.args : ''
      if (/memory_/i.test(rawHint) && !/ServerName/i.test(rawHint)) {
        return { isMemoryTool: true, memoryToolName: 'call_mcp_tool', malformedArgs: true }
      }
      if (/memloom|dsh-memory/i.test(rawHint)) {
        return { isMemoryTool: true, memoryToolName: 'call_mcp_tool', malformedArgs: true }
      }
      return { isMemoryTool: false, malformedArgs: false }
    }

    const outer = outerParsed.value
    const serverName =
      unwrapToolNameString(outer.ServerName) ?? unwrapToolNameString(outer.serverName)
    if (!isMemoryServerName(serverName)) {
      return { isMemoryTool: false, malformedArgs: false }
    }
    const innerRawName =
      unwrapToolNameString(outer.ToolName) ?? unwrapToolNameString(outer.toolName)
    if (innerRawName === undefined) {
      return { isMemoryTool: false, malformedArgs: false }
    }

    const wrappedCanonical = canonicalMemoryToolName(innerRawName)
    if (wrappedCanonical === undefined) {
      return { isMemoryTool: false, malformedArgs: false }
    }

    const wrapperArgsKey: 'Arguments' | 'arguments' =
      'Arguments' in outer ? 'Arguments' : 'arguments' in outer ? 'arguments' : 'Arguments'
    const innerParsed = parseObjectOrJson(outer[wrapperArgsKey])

    return {
      isMemoryTool: true,
      memoryToolName: wrappedCanonical,
      malformedArgs: !innerParsed.ok,
      target: {
        toolName: wrappedCanonical,
        toolArgs: innerParsed.value,
        wrapped: true,
        wrapperArgsKey,
      },
    }
  }

  return { isMemoryTool: false, malformedArgs: false }
}

/**
 * Resolve a `PreToolUse` `toolCall` into a canonical `dsh-memory` tool target.
 * Supports both direct MCP tool names (`*memory_<known>`) and wrapped
 * `call_mcp_tool` payloads (`ToolName`/`toolName` + `Arguments`/`arguments`).
 */
export function resolveHookTargetTool(
  toolCall: { name?: unknown; args?: unknown } | undefined,
): ResolvedHookTargetTool | undefined {
  const detail = resolveTargetDetailed(toolCall)
  if (!detail.isMemoryTool || detail.target === undefined) return undefined
  return detail.target
}

function extractWorkspaceRoot(payload: Record<string, unknown>): string | undefined {
  if (Array.isArray(payload.workspacePaths)) {
    for (const entry of payload.workspacePaths) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        return entry.trim()
      }
    }
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim().length > 0) {
    return payload.cwd.trim()
  }
  return undefined
}

function extractConversationId(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.conversationId === 'string' && payload.conversationId.trim().length > 0) {
    return payload.conversationId.trim()
  }
  return undefined
}

function extractRequestId(payload: Record<string, unknown>): string | undefined {
  for (const key of ['requestId', 'turnId']) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return undefined
}

function preserveTurnFields(
  current: AgySessionState | undefined,
  fallback?: AgySessionState | undefined,
): Partial<AgySessionState> {
  const turnWindow = current?.turnWindow ?? fallback?.turnWindow
  const lastRequestFingerprint = current?.lastRequestFingerprint ?? fallback?.lastRequestFingerprint
  const lastRequestId = current?.lastRequestId ?? fallback?.lastRequestId
  const lastRequestAt = current?.lastRequestAt ?? fallback?.lastRequestAt
  const lastRequestStopped = current?.lastRequestStopped ?? fallback?.lastRequestStopped
  const storageFault = current?.storageFault ?? fallback?.storageFault
  const lastQueryTimeoutAt = current?.lastQueryTimeoutAt ?? fallback?.lastQueryTimeoutAt
  return {
    ...(turnWindow !== undefined ? { turnWindow } : {}),
    ...(lastRequestFingerprint !== undefined ? { lastRequestFingerprint } : {}),
    ...(lastRequestId !== undefined ? { lastRequestId } : {}),
    ...(lastRequestAt !== undefined ? { lastRequestAt } : {}),
    ...(lastRequestStopped !== undefined ? { lastRequestStopped } : {}),
    ...(storageFault !== undefined ? { storageFault } : {}),
    ...(lastQueryTimeoutAt !== undefined ? { lastQueryTimeoutAt } : {}),
  }
}

function isSubagentPayload(payload: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  if (payload.subagent === true || payload.isSubagent === true || payload.isSubAgent === true) {
    return true
  }
  if (typeof payload.delegationDepth === 'number' && payload.delegationDepth > 0) return true
  if (
    typeof payload.parentConversationId === 'string' &&
    payload.parentConversationId.trim().length > 0
  ) {
    return true
  }
  if (typeof payload.parentId === 'string' && payload.parentId.trim().length > 0) {
    return true
  }
  const envFlag = env.AGY_SUBAGENT?.trim().toLowerCase()
  return envFlag === '1' || envFlag === 'true'
}

function parseLockTimeoutOverride(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env.MEMLOOM_LOCK_TIMEOUT_MS?.trim() || env.DSH_MEMORY_LOCK_TIMEOUT_MS?.trim()
  if (raw === undefined || raw.length === 0) return undefined
  const parsed = Number(raw)
  if (Number.isInteger(parsed) && parsed > 0) return parsed
  return undefined
}

async function logHookError(logPath: string, eventName: string, error: unknown): Promise<void> {
  try {
    await fs.mkdir(path.dirname(logPath), { recursive: true })
    const stat = await fs.stat(logPath).catch(() => null)
    if (stat !== null && stat.size >= MAX_LOG_BYTES) {
      await fs.rename(logPath, `${logPath}.1`).catch(() => {})
    }
    const rawMsg = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const redacted = redactSecrets(rawMsg).replace(/\r?\n/g, ' ')
    const line = `[${new Date().toISOString()}] [${eventName}] ${redacted}\n`
    await fs.appendFile(logPath, line, 'utf8')
  } catch {
    // Diagnostic logging must never throw or block a hook.
  }
}

function describeScopeLabel(args: Record<string, unknown>): string {
  const scope = args.scope ?? args.targetScope
  const ws = typeof args.workspaceRoot === 'string' ? args.workspaceRoot : undefined
  if (scope === 'all') return '全部工作区 (all)'
  if (ws !== undefined) return `工作区 ${ws}`
  if (scope === 'global') return '全局 (global)'
  if (scope === 'workspace') return '当前工作区 (workspace)'
  return '当前作用域'
}

function requestsScopeOverride(
  toolArgs: Record<string, unknown>,
  currentWorkspaceKey: string | null,
): { escalated: boolean; reasons: string[] } {
  const reasons: string[] = []
  const scope = toolArgs.scope ?? toolArgs.targetScope
  if (scope === 'all') {
    reasons.push('跨全部工作区范围（scope="all"）')
  } else if (scope !== undefined && typeof scope !== 'string') {
    reasons.push('scope 参数格式异常')
  }

  if (toolArgs.workspaceRoot !== undefined) {
    if (typeof toolArgs.workspaceRoot !== 'string' || toolArgs.workspaceRoot.trim().length === 0) {
      reasons.push('workspaceRoot 参数格式异常')
    } else {
      const targetRoot = toolArgs.workspaceRoot.trim()
      const targetKey = isAbsoluteWorkspacePath(targetRoot)
        ? normalizeWorkspaceKey(targetRoot)
        : null
      if (targetKey === null || currentWorkspaceKey === null || targetKey !== currentWorkspaceKey) {
        reasons.push(`跨工作区访问（workspaceRoot="${targetRoot}"）`)
      }
    }
  }

  if (isPlainObject(toolArgs.mapping)) {
    for (const target of Object.values(toolArgs.mapping)) {
      if (isPlainObject(target) && typeof target.key === 'string') {
        const targetKey = normalizeWorkspaceKey(target.key)
        if (currentWorkspaceKey === null || targetKey !== currentWorkspaceKey) {
          reasons.push(`跨工作区导入映射（${target.key}）`)
          break
        }
      }
    }
  }

  return { escalated: reasons.length > 0, reasons }
}

function buildSensitiveReason(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case 'memory_review': {
      if (Array.isArray(args.items)) {
        const acceptCount = args.items.filter(
          (item) => isPlainObject(item) && item.action === 'accept',
        ).length
        const rejectCount = args.items.filter(
          (item) => isPlainObject(item) && item.action === 'reject',
        ).length
        return `批量审阅 ${args.items.length} 条待审核记忆提案（批准 ${acceptCount} 条，拒绝 ${rejectCount} 条）；批准后将归档被替代旧记忆并提升为用户拥有。`
      }
      const actionLabel = args.action === 'reject' ? '拒绝' : '批准'
      const idLabel = typeof args.id === 'string' ? args.id : '<未指定>'
      return `${actionLabel}待审核记忆提案 ${idLabel}；批准后将归档被替代旧记忆并提升为用户拥有。`
    }
    case 'memory_restore': {
      const idLabel = typeof args.id === 'string' ? args.id : '<未指定>'
      return `恢复已归档记忆 ${idLabel} 为活跃状态并提升为用户拥有。`
    }
    case 'memory_delete': {
      const idLabel = typeof args.id === 'string' ? args.id : '<未指定>'
      const revLabel =
        typeof args.expectedContentRevision === 'number'
          ? `（rev=${args.expectedContentRevision}）`
          : ''
      return `【高风险·不可逆】永久物理删除记忆 ${idLabel}${revLabel}，并清除历史审计正文快照。`
    }
    case 'memory_undo_dream': {
      const dreamId = typeof args.dreamId === 'string' ? args.dreamId : '<未指定>'
      return `撤销整理任务 ${dreamId} 提交的记忆变更。`
    }
    case 'memory_import': {
      const mode = args.mode === 'replace' ? 'replace' : 'merge'
      const scopeLabel = describeScopeLabel(args)
      const pathHint = typeof args.inputPath === 'string' ? `（文件：${args.inputPath}）` : ''
      if (mode === 'replace') {
        return `【高风险·清空覆盖】以 replace 模式导入记忆${pathHint}，目标作用域：${scopeLabel}，将清空该作用域内现有记忆！`
      }
      return `以 merge 模式导入记忆数据${pathHint}。`
    }
    case 'memory_rebuild': {
      return `重建${describeScopeLabel(args)}的派生记忆与缓存（保留用户拥有记忆，重置片段与会话游标）。`
    }
    case 'memory_purge': {
      const confirmHint =
        typeof args.confirmText === 'string' ? `，确认口令：${args.confirmText}` : ''
      return `【高风险·不可逆】永久清空${describeScopeLabel(args)}内的全部记忆、片段与会话游标${confirmHint}。`
    }
    case 'memory_config': {
      const keys = Object.keys(args).filter((k) => k !== HOST_CONTEXT_ARG_KEY)
      const risks: string[] = []
      if (args.redactSecrets === false) {
        risks.push('关闭密钥自动脱敏 redactSecrets')
      }
      if (args.autoAcceptProposals === true) {
        risks.push('开启自动批准提案 autoAcceptProposals（跳过人工审阅）')
      }
      if (args.injectForSubagents === true) {
        risks.push('开启子代理记忆注入 injectForSubagents')
      }
      if (typeof args.dreamSubagentModel === 'string') {
        risks.push(`设置整理子代理模型档位 dreamSubagentModel=${args.dreamSubagentModel}`)
      }
      if (keys.some((k) => k.startsWith('max'))) {
        risks.push('调整存储容量上限')
      }
      const keySummary = keys.length > 0 ? keys.join(', ') : '无字段'
      const riskPrefix = risks.length > 0 ? `【安全风险：${risks.join('；')}】` : ''
      return `${riskPrefix}修改记忆插件运行配置（${keySummary}）并立即热生效。`
    }
    default:
      return `执行敏感记忆管理操作 ${toolName}，请确认后放行。`
  }
}

function buildOverwrite(
  target: ResolvedHookTargetTool,
  hostContext: HostContextPayload,
): Record<string, unknown> {
  if (target.wrapped) {
    const key = target.wrapperArgsKey ?? 'Arguments'
    return {
      [key]: {
        ...target.toolArgs,
        [HOST_CONTEXT_ARG_KEY]: hostContext,
      },
    }
  }
  return {
    [HOST_CONTEXT_ARG_KEY]: hostContext,
  }
}

function buildAutoDreamReminder(pendingEpisodesCount: number, modelTier: string): string {
  return [
    '<system-reminder>',
    `[Memloom autoDream] 当前工作区有 ${pendingEpisodesCount} 条待整理的会话片段（episodes）。`,
    `请在不打断或阻塞用户当前任务的前提下，调用 invoke_subagent 派生后台子代理（Model 设为 "${modelTier}"，建议 TypeName="self" 或启用记忆 MCP 工具的后台代理）执行 memory-dream 两阶段整理：`,
    '1. 调用 memory_dream_prepare 认领待整理片段并获取提示词；',
    '2. 按高门槛证据规则提炼长期知识（常规操作/瞬时报错/重复提案直接输出空数组 memories: []）；',
    '3. 调用 memory_dream_commit 提交提案（或传 memories: [] 将片段标为 skipped）。',
    '</system-reminder>',
  ].join('\n')
}

interface HookDispatchResult {
  response: Record<string, unknown>
  confirmDelivery?: () => Promise<boolean>
}

async function handlePreInvocation(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<HookDispatchResult> {
  const paths = resolveAgyDataPaths(env)
  try {
    const configStore = new AgyConfigStore(paths.configPath)
    const config = await configStore.load()
    if (config.enabled === false) return { response: {} }
    const isSubagent = isSubagentPayload(payload, env)
    if (isSubagent && config.injectForSubagents !== true) return { response: {} }

    const conversationId = extractConversationId(payload)
    const workspaceRoot = extractWorkspaceRoot(payload)
    const workspaceKey =
      workspaceRoot !== undefined && isAbsoluteWorkspacePath(workspaceRoot)
        ? normalizeWorkspaceKey(workspaceRoot)
        : null
    const scopeKey = workspaceKey ?? ''
    const now = new Date()
    const lockTimeoutMs = parseLockTimeoutOverride(env)
    const sessionLockOptions = lockTimeoutMs === undefined ? undefined : { lockTimeoutMs }

    const isTurnMode = config.recallMode !== 'baseline'
    const rawUserInput = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : ''
    const queryText = rawUserInput.length > 0 ? extractUserRequestText(rawUserInput) : ''
    const requestId = extractRequestId(payload)
    const requestFingerprint = queryText.length > 0 ? hashRequestFingerprint(queryText) : undefined
    const isAck = queryText.length === 0 || isPureAcknowledgement(queryText)
    const nowIso = now.toISOString()

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const reminderStore = new AgyDreamReminderStore(path.join(paths.dataDir, 'dream-reminders'))
    const existingState =
      conversationId !== undefined ? await sessionStore.read(conversationId) : undefined
    const hasPendingDelivery = existingState?.pendingDelivery !== undefined
    const existingScopeKey = existingState?.scopeKey
    const scopeChanged = existingScopeKey !== undefined && existingScopeKey !== scopeKey
    const existingFault = existingState?.storageFault
    const needsRecovery = existingFault !== undefined
    const existingRecallEpoch = await readRecallEpoch(paths.dataDir)
    const activeRecallEpoch = existingRecallEpoch ?? (await rotateRecallEpoch(paths.dataDir))
    const expectedBaselineId = `${baselineIdOf(scopeKey, config.indexMaxBytes)}@${activeRecallEpoch}`
    const folded =
      existingState !== undefined && !hasPendingDelivery && !scopeChanged
        ? foldIndexSources(existingState.indexSources, scopeKey, expectedBaselineId)
        : undefined
    const needsReset = folded === undefined || hasPendingDelivery || scopeChanged || needsRecovery
    const isReentry =
      isTurnMode &&
      !needsReset &&
      requestFingerprint !== undefined &&
      isRequestReentry({
        requestId,
        fingerprint: requestFingerprint,
        nowMs: now.getTime(),
        lastRequestId: existingState?.lastRequestId,
        lastRequestFingerprint: existingState?.lastRequestFingerprint,
        lastRequestAt: existingState?.lastRequestAt,
        lastRequestStopped: existingState?.lastRequestStopped,
        lastStopAt: existingState?.lastStopAt,
      })

    const autoDreamEligible = config.autoDream === true && !isSubagent && workspaceKey !== null
    const domainReminder =
      autoDreamEligible && workspaceKey !== null
        ? await reminderStore.read(workspaceKey)
        : undefined
    const nowMs = now.getTime()
    const domainLastPromptMs =
      domainReminder?.lastPromptAt !== undefined ? Date.parse(domainReminder.lastPromptAt) : NaN
    const domainPromptCooldownActive =
      Number.isFinite(domainLastPromptMs) &&
      nowMs - domainLastPromptMs < config.autoDreamMinIntervalMs
    const needsAutoDreamCheck = autoDreamEligible && !domainPromptCooldownActive

    // Ignore unrelated capture metadata, but never supersede a newer delivery.
    const stamp = (state: AgySessionState | undefined) =>
      JSON.stringify([
        state?.scopeKey,
        state?.indexSources,
        state?.pendingDelivery?.nonce,
        state?.lastRequestId,
      ])
    const priorStamp = stamp(existingState)
    const isStaleScopeSwitch = (current: AgySessionState | undefined) =>
      stamp(current) !== priorStamp

    // FAST-SKIP PATH (Review Focus #5): when a baseline for the same scopeKey &
    // baselineId is already recorded with no visible entries, no delivery is unconfirmed, no recovery is
    // pending, refreshIndexOnChange is false, and no autoDream check is pending,
    // return {} WITHOUT opening memory.json. In turn mode, only fast-skip on
    // same-turn re-entries or pure acknowledgements / blank inputs.
    const canFastSkip =
      folded?.entries.size === 0 &&
      !needsReset &&
      config.refreshIndexOnChange !== true &&
      !needsAutoDreamCheck &&
      (!isTurnMode || isReentry || isAck)
    if (canFastSkip) {
      if (conversationId !== undefined && existingState !== undefined) {
        if (existingState.workspaceRoot !== workspaceRoot) {
          await sessionStore.update(
            conversationId,
            (current) => {
              if (isStaleScopeSwitch(current)) return undefined
              return {
                conversationId,
                ...(workspaceRoot === undefined
                  ? current?.workspaceRoot === undefined
                    ? {}
                    : { workspaceRoot: current.workspaceRoot }
                  : { workspaceRoot }),
                scopeKey,
                indexSources: current?.indexSources ?? existingState.indexSources,
                ...(current?.staticIndexSources !== undefined
                  ? { staticIndexSources: current.staticIndexSources }
                  : {}),
                ...(current?.pendingDelivery !== undefined
                  ? { pendingDelivery: current.pendingDelivery }
                  : {}),
                captureTurn: current?.captureTurn ?? existingState.captureTurn,
                ...(current?.previousAssistantText !== undefined
                  ? { previousAssistantText: current.previousAssistantText }
                  : existingState.previousAssistantText !== undefined
                    ? { previousAssistantText: existingState.previousAssistantText }
                    : {}),
                ...(current?.pendingAutoDreamCheck !== undefined
                  ? { pendingAutoDreamCheck: current.pendingAutoDreamCheck }
                  : existingState.pendingAutoDreamCheck !== undefined
                    ? { pendingAutoDreamCheck: existingState.pendingAutoDreamCheck }
                    : {}),
                ...(current?.lastAutoDreamPromptAt !== undefined
                  ? { lastAutoDreamPromptAt: current.lastAutoDreamPromptAt }
                  : existingState.lastAutoDreamPromptAt !== undefined
                    ? { lastAutoDreamPromptAt: existingState.lastAutoDreamPromptAt }
                    : {}),
                ...(current?.lastStopAt !== undefined
                  ? { lastStopAt: current.lastStopAt }
                  : existingState.lastStopAt !== undefined
                    ? { lastStopAt: existingState.lastStopAt }
                    : {}),
                ...preserveTurnFields(current, existingState),
                updatedAt: nowIso,
              }
            },
            sessionLockOptions,
          )
        }
      }
      return { response: {} }
    }

    const buildInjectResponse = (
      primaryText?: string,
      reminderText?: string,
    ): Record<string, unknown> => {
      const steps: { systemMessage: { systemMessage: string } }[] = []
      if (primaryText !== undefined && primaryText.length > 0) {
        steps.push({ systemMessage: { systemMessage: primaryText } })
      }
      if (reminderText !== undefined && reminderText.length > 0) {
        steps.push({ systemMessage: { systemMessage: reminderText } })
      }
      return steps.length === 0 ? {} : { injectSteps: steps }
    }

    let domain: FileMemoryDomain
    try {
      domain = await FileMemoryDomain.open({
        storePath: paths.storePath,
        lockPath: paths.lockPath,
        backupsDir: paths.backupsDir,
        onWarn: (msg) => void logHookError(paths.logPath, 'storage', msg),
        ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
      })
    } catch (openError) {
      await logHookError(paths.logPath, 'PreInvocation:open', openError)
      const faultEpoch = scopeKey
      const alreadyInvalidated =
        !scopeChanged && existingFault?.epoch === faultEpoch && existingFault.invalidated === true
      if (alreadyInvalidated) {
        return { response: {} }
      }
      const prevVisible =
        existingState !== undefined
          ? foldRawIndexSources(existingState.indexSources.map((source) => ({ source })))
          : undefined
      const emptyTarget = { baselineId: expectedBaselineId, scopeKey, entries: [] }
      const invalidations =
        prevVisible === undefined ? [] : resetInvalidations(prevVisible, emptyTarget)
      const hasAffectedGroup = (prevVisible?.entries.size ?? 0) > 0 || scopeChanged
      if (!hasAffectedGroup) {
        return { response: {} }
      }
      const resetMaxBytes = Math.min(config.indexMaxBytes, DEFAULT_INDEX_MAX_BYTES)
      const fitted = fitReset(emptyTarget, resetMaxBytes, invalidations, 'all')
      const faultRecord: SessionStorageFault = {
        epoch: faultEpoch,
        reason: 'store_error',
        invalidated: true,
        updatedAt: nowIso,
      }
      const resetSource: MemoryIndexSource = {
        kind: MEMORY_INDEX_SOURCE_KIND,
        form: 'memory-index',
        mode: 'reset',
        protocolVersion: PROTOCOL_VERSION,
        baselineId: expectedBaselineId,
        scopeKey,
        changes: [],
        invalidations,
        refreshBytes: 0,
        refreshedAt: nowIso,
      }
      const noticeText =
        fitted.text.length > 0 && (invalidations.length > 0 || scopeChanged)
          ? fitted.text
          : [
              '<system-reminder>',
              '[memloom] 当前记忆库暂不可用或已切换作用域，旧记忆索引已停用，待恢复后重建。',
              '</system-reminder>',
            ].join('\n')
      if (conversationId === undefined) {
        return { response: buildInjectResponse(noticeText) }
      }
      const epoch = `${scopeKey}:${expectedBaselineId}:${nowIso}`
      let confirmDelivery: (() => Promise<boolean>) | undefined
      let stale = false
      await sessionStore.withLock(
        conversationId,
        async () => {
          const current = await sessionStore.read(conversationId)
          if (isStaleScopeSwitch(current)) {
            stale = true
            return
          }
          const baseIndexSources = current?.indexSources ?? existingState?.indexSources ?? []
          await sessionStore.write({
            conversationId,
            ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
            scopeKey,
            indexSources: baseIndexSources,
            ...(current?.staticIndexSources !== undefined
              ? { staticIndexSources: current.staticIndexSources }
              : {}),
            ...(current?.supplementalIndexSources !== undefined
              ? { supplementalIndexSources: current.supplementalIndexSources }
              : {}),
            captureTurn: current?.captureTurn ?? existingState?.captureTurn ?? 0,
            ...(current?.previousAssistantText !== undefined
              ? { previousAssistantText: current.previousAssistantText }
              : existingState?.previousAssistantText !== undefined
                ? { previousAssistantText: existingState.previousAssistantText }
                : {}),
            ...(current?.pendingAutoDreamCheck !== undefined
              ? { pendingAutoDreamCheck: current.pendingAutoDreamCheck }
              : existingState?.pendingAutoDreamCheck !== undefined
                ? { pendingAutoDreamCheck: existingState.pendingAutoDreamCheck }
                : {}),
            ...(current?.lastAutoDreamPromptAt !== undefined
              ? { lastAutoDreamPromptAt: current.lastAutoDreamPromptAt }
              : existingState?.lastAutoDreamPromptAt !== undefined
                ? { lastAutoDreamPromptAt: existingState.lastAutoDreamPromptAt }
                : {}),
            ...(current?.lastStopAt !== undefined
              ? { lastStopAt: current.lastStopAt }
              : existingState?.lastStopAt !== undefined
                ? { lastStopAt: existingState.lastStopAt }
                : {}),
            ...preserveTurnFields(current, existingState),
            updatedAt: nowIso,
          })
          const ticket = await beginDelivery(
            paths.sessionsDir,
            conversationId,
            epoch,
            resetSource,
            {
              group: 'workspace',
              scopeKey,
              ...(workspaceRoot === undefined ? { clearWorkspaceRoot: true } : { workspaceRoot }),
              storageFault: faultRecord,
            },
          )
          confirmDelivery = () => finishDelivery(paths.sessionsDir, ticket)
        },
        sessionLockOptions,
      )
      if (stale) return { response: {} }
      return {
        response: buildInjectResponse(noticeText),
        ...(confirmDelivery === undefined ? {} : { confirmDelivery }),
      }
    }
    const engine = new MemoryEngine({
      domain,
      config,
      now: () => now,
      onSummaryCandidates: async (candidates) => {
        const verified = candidates.filter((candidate) => {
          const current = domain.table('memories').get(MemoryId(candidate.id))
          return (
            current !== undefined &&
            current.status !== 'archived' &&
            current.contentRevision === candidate.revision &&
            current.contentHash === candidate.hash
          )
        })
        if (verified.length > 0) {
          await saveSummaryCandidates(path.dirname(paths.storePath), 'agy', verified)
        }
      },
    })

    let autoDreamReminderText: string | undefined
    let nextPendingAutoDreamCheck = existingState?.pendingAutoDreamCheck
    let nextLastAutoDreamPromptAt = existingState?.lastAutoDreamPromptAt

    if (needsAutoDreamCheck && workspaceKey !== null) {
      const cutoffIso = dreamCutoff(now, config.dreamLookbackDays)
      const minIntervalMs = config.autoDreamMinIntervalMs

      const dreams = [...domain.table('dreams').entries()].map(([, run]) => run)
      const hasActiveRunningDream = dreams.some(
        (run) =>
          run.scopeKey === workspaceKey &&
          run.status === 'running' &&
          nowMs - Date.parse(run.startedAt) < config.dreamProcessingTimeoutMs,
      )
      const latestRunMs = dreams
        .filter((run) => {
          if (run.scopeKey !== workspaceKey) return false
          if (run.trigger === 'organize') return false
          if (run.status === 'queued' || run.status === 'cancelled') return false
          if (run.status === 'completed' && run.episodes === 0) return false
          return true
        })
        .reduce((max, run) => {
          const ts = Date.parse(run.finishedAt ?? run.startedAt)
          return Number.isFinite(ts) ? Math.max(max, ts) : max
        }, 0)
      const dreamCooldownActive = latestRunMs > 0 && nowMs - latestRunMs < minIntervalMs

      const pendingEpisodesCount = [...domain.table('episodes').entries()].filter(([, ep]) =>
        eligibleEpisode(ep, workspaceKey, cutoffIso),
      ).length

      if (pendingEpisodesCount === 0) {
        nextPendingAutoDreamCheck = false
        if (domainReminder?.pendingCheck === true) {
          await reminderStore.update(
            workspaceKey,
            (current) => ({
              scopeKey: workspaceKey,
              pendingCheck: false,
              ...(current?.lastPromptAt !== undefined
                ? { lastPromptAt: current.lastPromptAt }
                : {}),
              updatedAt: now.toISOString(),
            }),
            sessionLockOptions,
          )
        }
      } else if (!hasActiveRunningDream && !domainPromptCooldownActive && !dreamCooldownActive) {
        let claimedReminder = false
        await reminderStore.update(
          workspaceKey,
          (current) => {
            const currentLastPromptMs =
              current?.lastPromptAt !== undefined ? Date.parse(current.lastPromptAt) : NaN
            if (
              Number.isFinite(currentLastPromptMs) &&
              nowMs - currentLastPromptMs < minIntervalMs
            ) {
              return undefined
            }
            claimedReminder = true
            return {
              scopeKey: workspaceKey,
              pendingCheck: true,
              lastPromptAt: now.toISOString(),
              updatedAt: now.toISOString(),
            }
          },
          sessionLockOptions,
        )
        if (claimedReminder) {
          autoDreamReminderText = buildAutoDreamReminder(
            pendingEpisodesCount,
            config.dreamSubagentModel,
          )
          // Keep pendingAutoDreamCheck true until the queue is actually empty/claimed.
          nextPendingAutoDreamCheck = true
          nextLastAutoDreamPromptAt = now.toISOString()
        }
      }
    }

    const readOnlyIndexService: MemoryIndexSourceService = {
      activeInScope: (targetWorkspaceKey) => engine.activeInScope(targetWorkspaceKey),
      search: (request) => engine.search(request),
      read: (id, targetWorkspaceKey) => {
        const record = domain.table('memories').get(MemoryId(id))
        if (record === undefined || record.status !== 'active') {
          throw new OperationError('MEMORY_NOT_FOUND', `memory '${id}' not found`)
        }
        const visible =
          record.scope.kind === 'global'
            ? isGlobalMemoryType(record.type)
            : targetWorkspaceKey !== null && record.scope.key === targetWorkspaceKey
        if (!visible) {
          throw new OperationError(
            'MEMORY_FORBIDDEN_SCOPE',
            `memory '${id}' is not visible in the current scope`,
          )
        }
        return structuredClone(record)
      },
    }

    const mergeMetadata = (
      current: Awaited<ReturnType<AgySessionStateStore['read']>>,
      indexSources: MemoryIndexSource[],
      overrides?: Partial<AgySessionState>,
      clearStorageFault?: boolean,
    ) => {
      const mergedPendingAutoDream =
        autoDreamReminderText !== undefined
          ? nextPendingAutoDreamCheck
          : needsAutoDreamCheck && nextPendingAutoDreamCheck === false
            ? current?.pendingAutoDreamCheck === true &&
              existingState?.pendingAutoDreamCheck !== true
              ? true
              : false
            : (current?.pendingAutoDreamCheck ?? nextPendingAutoDreamCheck)
      const mergedLastPromptAt =
        autoDreamReminderText !== undefined
          ? nextLastAutoDreamPromptAt
          : (current?.lastAutoDreamPromptAt ?? nextLastAutoDreamPromptAt)
      const mergedCaptureTurn = Math.max(current?.captureTurn ?? 0, existingState?.captureTurn ?? 0)
      const mergedPrevAssistant =
        current?.previousAssistantText ?? existingState?.previousAssistantText
      const base: AgySessionState = {
        conversationId: conversationId!,
        ...(workspaceRoot === undefined
          ? current?.workspaceRoot === undefined
            ? {}
            : { workspaceRoot: current.workspaceRoot }
          : { workspaceRoot }),
        scopeKey,
        indexSources,
        ...(current?.staticIndexSources !== undefined
          ? { staticIndexSources: current.staticIndexSources }
          : {}),
        ...(current?.supplementalIndexSources !== undefined
          ? { supplementalIndexSources: current.supplementalIndexSources }
          : {}),
        ...(current?.pendingDelivery !== undefined
          ? { pendingDelivery: current.pendingDelivery }
          : {}),
        captureTurn: mergedCaptureTurn,
        ...(mergedPrevAssistant === undefined
          ? {}
          : { previousAssistantText: mergedPrevAssistant }),
        ...(mergedPendingAutoDream !== undefined
          ? { pendingAutoDreamCheck: mergedPendingAutoDream }
          : {}),
        ...(mergedLastPromptAt !== undefined ? { lastAutoDreamPromptAt: mergedLastPromptAt } : {}),
        ...(current?.lastStopAt !== undefined
          ? { lastStopAt: current.lastStopAt }
          : existingState?.lastStopAt !== undefined
            ? { lastStopAt: existingState.lastStopAt }
            : {}),
        ...preserveTurnFields(current, existingState),
        updatedAt: nowIso,
      }
      if (overrides === undefined && clearStorageFault !== true) return base
      const merged = overrides === undefined ? base : { ...base, ...overrides }
      if (clearStorageFault === true) {
        delete merged.storageFault
      }
      return merged
    }

    const saveState = async (
      indexSources: MemoryIndexSource[],
      overrides?: Partial<AgySessionState>,
      clearStorageFault?: boolean,
    ): Promise<boolean> => {
      if (conversationId === undefined) return true
      let applied = false
      await sessionStore.update(
        conversationId,
        (current) => {
          if (isStaleScopeSwitch(current)) return undefined
          applied = true
          return mergeMetadata(current, indexSources, overrides, clearStorageFault)
        },
        sessionLockOptions,
      )
      return applied
    }

    const stageDelivery = async (
      source: MemoryIndexSource,
      primaryText: string | undefined,
      deliveryOptions?: BeginDeliveryOptions,
      metadataOverrides?: Partial<AgySessionState>,
    ): Promise<HookDispatchResult> => {
      if (conversationId === undefined || primaryText === undefined || primaryText.length === 0) {
        const applied = await saveState(
          source.mode === 'baseline' || source.mode === 'reset'
            ? [source]
            : [...(existingState?.indexSources ?? []), source],
          metadataOverrides,
        )
        return { response: applied ? buildInjectResponse(primaryText, autoDreamReminderText) : {} }
      }

      const epoch = `${scopeKey}:${source.baselineId}:${nowIso}`
      let confirmDelivery: (() => Promise<boolean>) | undefined
      let stale = false

      await sessionStore.withLock(
        conversationId,
        async () => {
          const current = await sessionStore.read(conversationId)
          if (isStaleScopeSwitch(current)) {
            stale = true
            return
          }
          // Merge non-index metadata first while keeping confirmed indexSources untouched.
          const baseIndexSources = current?.indexSources ?? existingState?.indexSources ?? []
          await sessionStore.write(mergeMetadata(current, baseIndexSources, metadataOverrides))
          const ticket = await beginDelivery(
            paths.sessionsDir,
            conversationId,
            epoch,
            source,
            deliveryOptions,
          )
          confirmDelivery = async () => {
            const confirmed = await finishDelivery(paths.sessionsDir, ticket)
            if (confirmed)
              await recordHealthStageSafe(
                paths.dataDir,
                workspaceKey === null ? 'global' : 'ws:' + workspaceKey,
                'recall',
                {
                  code: 'ok',
                  count: source.changes.filter((c) => c.action !== 'remove').length,
                  sentBytes: Buffer.byteLength(primaryText),
                  lastSuccessAt: nowIso,
                },
              )
            return confirmed
          }
        },
        sessionLockOptions,
      )

      if (stale) {
        return { response: {} }
      }
      return {
        response: buildInjectResponse(primaryText, autoDreamReminderText),
        ...(confirmDelivery === undefined ? {} : { confirmDelivery }),
      }
    }

    // Already-visible records must still be checked on skipped queries.
    const verificationOnly =
      !needsReset && !config.refreshIndexOnChange && (!isTurnMode || isReentry || isAck)
    if (
      folded?.entries.size === 0 &&
      !needsReset &&
      config.refreshIndexOnChange !== true &&
      (!isTurnMode || isReentry || isAck)
    ) {
      const applied = await saveState(existingState!.indexSources)
      return { response: applied ? buildInjectResponse(undefined, autoDreamReminderText) : {} }
    }

    const epochKey = `${scopeKey}:${expectedBaselineId}`
    const currentTurnWindow: TurnWindow =
      !needsReset && existingState?.turnWindow?.epoch === epochKey
        ? existingState.turnWindow
        : createTurnWindow(epochKey)
    const shouldAdvanceTurn = isTurnMode && !isReentry && !isAck
    const nextTurnNumber = shouldAdvanceTurn ? currentTurnWindow.turn + 1 : currentTurnWindow.turn
    const queryRequestMeta: BeginDeliveryOptions =
      isTurnMode && requestFingerprint !== undefined && !isReentry && !isAck
        ? {
            requestFingerprint,
            ...(requestId === undefined ? {} : { requestId }),
            requestAt: nowIso,
          }
        : {}

    const forceGroupReset =
      isTurnMode &&
      !needsReset &&
      countDistinctGroupIds(folded, currentTurnWindow) > TURN_MAX_DISTINCT_IDS

    // Post-open soft query budget (500ms): covers only candidate search and ranking.
    // Cold startup (FileMemoryDomain.open) is intentionally excluded.
    const summarySnapshot = await loadSummarySnapshot(
      path.dirname(paths.storePath),
      'agy',
      readOnlyIndexService.activeInScope(workspaceKey),
    )
    const queryStartMs = Date.now()
    let snapshot: ReturnType<typeof composeMemoryIndex>
    const reEligibleMatches = new Set<string>()
    let hasNewTurnMatch = false
    if (verificationOnly && folded) {
      const active = new Map(readOnlyIndexService.activeInScope(workspaceKey).map((r) => [r.id, r]))
      snapshot = {
        scopeKey,
        baselineId: expectedBaselineId,
        entries: [...folded.entries.keys()].flatMap((id) => {
          const r = active.get(MemoryId(id))
          return !r || (r.expiresAt && Date.parse(r.expiresAt) <= now.getTime())
            ? []
            : [entryOf(r, 60, summarySnapshot)]
        }),
      }
    } else if (isTurnMode) {
      const effectiveVisible =
        folded === undefined || needsReset || forceGroupReset ? new Map() : folded.entries
      const suppressedVisible =
        folded === undefined || needsReset || forceGroupReset
          ? new Map()
          : activeSuppressionVisible(folded, currentTurnWindow, nextTurnNumber)
      const progress = isProgressQuery(queryText)
      snapshot = selectTurn({
        service: readOnlyIndexService,
        workspaceKey,
        botKey: null,
        queryText: isReentry || isAck ? '' : queryText,
        indexMaxBytes: config.indexMaxBytes,
        now: () => now,
        visible: effectiveVisible,
        progress,
        summaries: summarySnapshot,
      })
      if (!isReentry && !isAck && folded !== undefined && !needsReset && !forceGroupReset) {
        const matched = turnMatchedIds({
          service: readOnlyIndexService,
          workspaceKey,
          botKey: null,
          queryText,
          progress,
          visible: suppressedVisible,
          now: () => now,
        })
        if (matched.size > 0) {
          hasNewTurnMatch = true
          for (const id of matched) {
            const last = currentTurnWindow.lastSeen[id]
            if (folded.entries.has(id) && last !== undefined && canRepeat(last, nextTurnNumber)) {
              reEligibleMatches.add(id)
            }
          }
        }
      }
    } else {
      snapshot = composeMemoryIndex({
        service: readOnlyIndexService,
        workspaceKey,
        queryText,
        indexMaxBytes: config.indexMaxBytes,
        now: () => now,
        summaries: summarySnapshot,
      })
    }
    const queryElapsedMs = Date.now() - queryStartMs
    snapshot = { ...snapshot, baselineId: expectedBaselineId }
    if (
      isTurnMode &&
      !needsReset &&
      !forceGroupReset &&
      queryElapsedMs > TURN_QUERY_SOFT_TIMEOUT_MS
    ) {
      await logHookError(
        paths.logPath,
        'PreInvocation:query-timeout',
        `query exceeded soft budget (${queryElapsedMs}ms > ${TURN_QUERY_SOFT_TIMEOUT_MS}ms)`,
      )
      await saveState(existingState!.indexSources, { lastQueryTimeoutAt: nowIso })
      return { response: buildInjectResponse(undefined, autoDreamReminderText) }
    }

    // Case 1: First baseline injection for this conversation
    if (
      !hasPendingDelivery &&
      !needsRecovery &&
      !scopeChanged &&
      (existingState === undefined || existingState.indexSources.length === 0)
    ) {
      const baselineSource: MemoryIndexSource = {
        kind: MEMORY_INDEX_SOURCE_KIND,
        form: 'memory-index',
        mode: 'baseline',
        protocolVersion: PROTOCOL_VERSION,
        baselineId: snapshot.baselineId,
        scopeKey: snapshot.scopeKey,
        changes: snapshot.entries.map((entry) => ({
          action: 'add' as const,
          memoryId: entry.memoryId,
          contentRevision: entry.contentRevision,
          digest: entry.digest,
        })),
        invalidations: [],
      }
      const nextWindow = isTurnMode
        ? recordTurnShown(
            currentTurnWindow,
            snapshot.entries.map((entry) => entry.memoryId),
            nextTurnNumber,
          )
        : undefined
      if (snapshot.entries.length === 0) {
        const applied = await saveState([baselineSource], {
          ...(nextWindow === undefined ? {} : { turnWindow: nextWindow }),
          ...(queryRequestMeta.requestFingerprint === undefined
            ? {}
            : {
                lastRequestFingerprint: queryRequestMeta.requestFingerprint,
                lastRequestAt: nowIso,
                lastRequestStopped: false,
              }),
          ...(queryRequestMeta.requestId === undefined
            ? {}
            : { lastRequestId: queryRequestMeta.requestId }),
        })
        return { response: applied ? buildInjectResponse(undefined, autoDreamReminderText) : {} }
      }
      const renderedText = renderBaseline(snapshot, config.indexMaxBytes)
      return await stageDelivery(baselineSource, renderedText, {
        group: 'workspace',
        scopeKey,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...(nextWindow === undefined ? {} : { turnWindow: nextWindow }),
        ...queryRequestMeta,
      })
    }

    // Case 2: Scope/baseline changed, recovery after fault, >64 IDs, OR unconfirmed delivery -> full reset
    if (needsReset || forceGroupReset) {
      const prevVisible =
        existingState !== undefined
          ? foldRawIndexSources(existingState.indexSources.map((source) => ({ source })))
          : undefined
      const invalidations =
        prevVisible === undefined ? [] : resetInvalidations(prevVisible, snapshot)
      const resetMaxBytes = Math.min(config.indexMaxBytes, DEFAULT_INDEX_MAX_BYTES)
      const fitted = fitReset(snapshot, resetMaxBytes, invalidations, 'all')
      const resetSource: MemoryIndexSource = {
        kind: MEMORY_INDEX_SOURCE_KIND,
        form: 'memory-index',
        mode: 'reset',
        protocolVersion: PROTOCOL_VERSION,
        baselineId: fitted.kept.baselineId,
        scopeKey: fitted.kept.scopeKey,
        changes: fitted.kept.entries.map((entry) => ({
          action: 'add' as const,
          memoryId: entry.memoryId,
          contentRevision: entry.contentRevision,
          digest: entry.digest,
        })),
        invalidations,
        refreshBytes: 0,
        refreshedAt: nowIso,
      }
      const nextWindow = isTurnMode
        ? recordTurnShown(
            createTurnWindow(epochKey),
            fitted.kept.entries.map((entry) => entry.memoryId),
            nextTurnNumber,
          )
        : undefined
      if (fitted.kept.entries.length === 0 && invalidations.length === 0) {
        const applied = await saveState(
          [resetSource],
          {
            ...(nextWindow === undefined ? {} : { turnWindow: nextWindow }),
            ...(queryRequestMeta.requestFingerprint === undefined
              ? {}
              : {
                  lastRequestFingerprint: queryRequestMeta.requestFingerprint,
                  lastRequestAt: nowIso,
                  lastRequestStopped: false,
                }),
            ...(queryRequestMeta.requestId === undefined
              ? {}
              : { lastRequestId: queryRequestMeta.requestId }),
          },
          true,
        )
        return { response: applied ? buildInjectResponse(undefined, autoDreamReminderText) : {} }
      }
      return await stageDelivery(resetSource, fitted.text, {
        group: 'workspace',
        scopeKey,
        ...(workspaceRoot === undefined ? { clearWorkspaceRoot: true } : { workspaceRoot }),
        ...(nextWindow === undefined ? {} : { turnWindow: nextWindow }),
        ...queryRequestMeta,
        ...(needsRecovery ? { clearStorageFault: true } : {}),
      })
    }

    // Case 3: refreshIndexOnChange === true OR turn-mode per-turn query recall -> plan delta or reset
    let planVisible = folded!
    if (reEligibleMatches.size > 0) {
      const nextEntries = new Map(folded!.entries)
      for (const id of reEligibleMatches) {
        nextEntries.delete(id)
      }
      planVisible = { ...folded!, entries: nextEntries }
    }
    const plan = planIndexRefresh({
      visible: planVisible,
      target: snapshot,
      budget: {
        refreshMaxBytes: config.refreshMaxBytes,
        refreshResetBytes: config.refreshResetBytes,
        refreshMinIntervalMs: config.refreshMinIntervalMs,
      },
      now,
      indexMaxBytes: config.indexMaxBytes,
      group: 'all',
    })

    const suppressByInterval =
      !plan.urgent && plan.withinInterval && !(isTurnMode && hasNewTurnMatch)
    if (plan.mode === 'none' || plan.source === undefined || suppressByInterval) {
      const advancedWindow: TurnWindow | undefined = isTurnMode
        ? {
            epoch: currentTurnWindow.epoch,
            turn: nextTurnNumber,
            lastSeen: currentTurnWindow.lastSeen,
          }
        : undefined
      const applied = await saveState(existingState!.indexSources, {
        ...(advancedWindow === undefined ? {} : { turnWindow: advancedWindow }),
        ...(queryRequestMeta.requestFingerprint === undefined
          ? {}
          : {
              lastRequestFingerprint: queryRequestMeta.requestFingerprint,
              lastRequestAt: nowIso,
              lastRequestStopped: false,
            }),
        ...(queryRequestMeta.requestId === undefined
          ? {}
          : { lastRequestId: queryRequestMeta.requestId }),
      })
      return { response: applied ? buildInjectResponse(undefined, autoDreamReminderText) : {} }
    }

    const shownIds = plan.source.changes
      .filter((change) => change.action === 'add' || change.action === 'replace')
      .map((change) => change.memoryId)
    const nextWindow = isTurnMode
      ? recordTurnShown(
          plan.reset ? createTurnWindow(epochKey) : currentTurnWindow,
          shownIds,
          nextTurnNumber,
        )
      : undefined

    return await stageDelivery(plan.source, plan.renderedText, {
      group: 'workspace',
      scopeKey,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(nextWindow === undefined ? {} : { turnWindow: nextWindow }),
      ...queryRequestMeta,
    })
  } catch (error) {
    await logHookError(paths.logPath, 'PreInvocation', error)
    return { response: {} }
  }
}

async function handlePreToolUse(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const rawToolCall = isPlainObject(payload.toolCall)
    ? (payload.toolCall as { name?: unknown; args?: unknown })
    : undefined

  const detail = resolveTargetDetailed(rawToolCall)
  if (!detail.isMemoryTool) {
    return {}
  }

  const paths = resolveAgyDataPaths(env)
  try {
    if (detail.malformedArgs || detail.target === undefined) {
      return {
        decision: 'force_ask',
        reason: `记忆工具 ${detail.memoryToolName ?? 'memory'} 参数格式异常，已按安全默认触发人工确认，请核对调用参数。`,
      }
    }

    const target = detail.target
    const workspaceRoot = extractWorkspaceRoot(payload)
    const currentWorkspaceKey =
      workspaceRoot !== undefined ? normalizeWorkspaceKey(workspaceRoot) : null
    const conversationId = extractConversationId(payload)
    const nonce = await createHostContextNonce(paths.dataDir)

    const scopeCheck = requestsScopeOverride(target.toolArgs, currentWorkspaceKey)

    // 8 sensitive management tools: ALWAYS force_ask
    if (SENSITIVE_TOOL_SET.has(target.toolName)) {
      const hostContext: HostContextPayload = {
        nonce,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(scopeCheck.escalated ? { approvedScopeOverride: true } : {}),
      }
      return {
        decision: 'force_ask',
        reason: buildSensitiveReason(target.toolName, target.toolArgs),
        overwrite: buildOverwrite(target, hostContext),
      }
    }

    // 12 regular tools: conditional escalation on memory_list / memory_export
    if (REGULAR_TOOL_SET.has(target.toolName)) {
      const escalationReasons: string[] = []
      if (target.toolName === 'memory_list' || target.toolName === 'memory_export') {
        escalationReasons.push(...scopeCheck.reasons)
      }
      if (target.toolName === 'memory_export' && target.toolArgs.outputPath !== undefined) {
        const outStr =
          typeof target.toolArgs.outputPath === 'string'
            ? target.toolArgs.outputPath
            : String(target.toolArgs.outputPath)
        escalationReasons.push(`导出写入本地文件（outputPath="${outStr}"）`)
      }

      const escalated = escalationReasons.length > 0
      const hostContext: HostContextPayload = {
        nonce,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(escalated ? { approvedScopeOverride: true } : {}),
      }
      const overwrite = buildOverwrite(target, hostContext)

      if (escalated) {
        return {
          decision: 'force_ask',
          reason: `调用 ${target.toolName} 触发安全升级：${escalationReasons.join('；')}，请确认后放行。`,
          overwrite,
        }
      }

      return {
        decision: 'allow',
        overwrite,
      }
    }

    // Unknown memory-prefixed tool -> fail-closed
    return {
      decision: 'force_ask',
      reason: `未知记忆工具 ${target.toolName}，已按 fail-closed 策略触发人工确认。`,
    }
  } catch (error) {
    await logHookError(paths.logPath, 'PreToolUse', error)
    return {
      decision: 'force_ask',
      reason: `记忆工具 ${detail.memoryToolName ?? 'memory'} 安全门禁校验异常，已按 fail-closed 策略触发人工确认。`,
    }
  }
}

async function handleStop(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const paths = resolveAgyDataPaths(env)
  try {
    const configStore = new AgyConfigStore(paths.configPath)
    const config = await configStore.load()
    if (config.enabled === false) {
      return {}
    }

    const transcriptPath =
      typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : ''
    const conversationId = extractConversationId(payload)
    const workspaceRoot = extractWorkspaceRoot(payload)
    const lockTimeoutMs = parseLockTimeoutOverride(env)
    const sessionLockOptions = lockTimeoutMs === undefined ? undefined : { lockTimeoutMs }
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    // Record turn completion before capture/path early-returns whenever the plugin is enabled.
    if (conversationId !== undefined) {
      const stopIso = new Date().toISOString()
      await sessionStore.update(
        conversationId,
        (current) => ({
          conversationId,
          ...(current?.workspaceRoot !== undefined
            ? { workspaceRoot: current.workspaceRoot }
            : workspaceRoot !== undefined
              ? { workspaceRoot }
              : {}),
          ...(current?.scopeKey !== undefined
            ? { scopeKey: current.scopeKey }
            : workspaceRoot !== undefined && isAbsoluteWorkspacePath(workspaceRoot)
              ? { scopeKey: normalizeWorkspaceKey(workspaceRoot) }
              : {}),
          indexSources: current?.indexSources ?? [],
          ...(current?.staticIndexSources !== undefined
            ? { staticIndexSources: current.staticIndexSources }
            : {}),
          ...(current?.supplementalIndexSources !== undefined
            ? { supplementalIndexSources: current.supplementalIndexSources }
            : {}),
          ...(current?.pendingDelivery !== undefined
            ? { pendingDelivery: current.pendingDelivery }
            : {}),
          captureTurn: current?.captureTurn ?? 0,
          ...(current?.previousAssistantText === undefined
            ? {}
            : { previousAssistantText: current.previousAssistantText }),
          ...(current?.pendingAutoDreamCheck === undefined
            ? {}
            : { pendingAutoDreamCheck: current.pendingAutoDreamCheck }),
          ...(current?.lastAutoDreamPromptAt === undefined
            ? {}
            : { lastAutoDreamPromptAt: current.lastAutoDreamPromptAt }),
          ...preserveTurnFields(current),
          lastStopAt: stopIso,
          lastRequestStopped: true,
          updatedAt: stopIso,
        }),
        sessionLockOptions,
      )
    }

    if (
      config.autoCaptureEpisodes === false ||
      transcriptPath.length === 0 ||
      conversationId === undefined ||
      workspaceRoot === undefined
    ) {
      return {}
    }

    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
      onWarn: (msg) => void logHookError(paths.logPath, 'storage', msg),
      ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
    })

    const engine = new MemoryEngine({
      domain,
      config,
      onSummaryCandidates: async (candidates) => {
        const verified = candidates.filter((candidate) => {
          const current = domain.table('memories').get(MemoryId(candidate.id))
          return (
            current !== undefined &&
            current.status !== 'archived' &&
            current.contentRevision === candidate.revision &&
            current.contentHash === candidate.hash
          )
        })
        if (verified.length > 0) {
          await saveSummaryCandidates(path.dirname(paths.storePath), 'agy', verified)
        }
      },
    })
    const terminationReason =
      typeof payload.terminationReason === 'string' ? payload.terminationReason : undefined
    const error = typeof payload.error === 'string' ? payload.error : undefined
    const subagent = isSubagentPayload(payload, env)

    // Capture runs its own memory store write lock and releases it before acquiring the session lock.
    const report = await captureAgyTranscript({
      transcriptPath,
      conversationId,
      workspaceRoot,
      ...(terminationReason === undefined ? {} : { terminationReason }),
      ...(error === undefined ? {} : { error }),
      ...(subagent ? { subagent: true } : {}),
      domain,
      engine,
      sessionStore,
      config,
    })
    const captureEpisodesCreated = report.episodesCreated
    const captureDetectedSubagent = subagent || report.detectedSubagent === true
    if (!captureDetectedSubagent && captureEpisodesCreated > 0)
      await recordHealthStageSafe(
        paths.dataDir,
        'ws:' + normalizeWorkspaceKey(workspaceRoot),
        'capture',
        { code: 'ok', count: captureEpisodesCreated, lastSuccessAt: new Date().toISOString() },
      )
    if (config.autoDream === true && !captureDetectedSubagent && captureEpisodesCreated > 0) {
      const workspaceKey = normalizeWorkspaceKey(workspaceRoot)
      const nowIso = new Date().toISOString()
      await sessionStore.update(
        conversationId,
        (current) => ({
          conversationId,
          workspaceRoot: current?.workspaceRoot ?? workspaceRoot,
          scopeKey: current?.scopeKey ?? workspaceKey,
          indexSources: current?.indexSources ?? [],
          ...(current?.staticIndexSources !== undefined
            ? { staticIndexSources: current.staticIndexSources }
            : {}),
          ...(current?.pendingDelivery !== undefined
            ? { pendingDelivery: current.pendingDelivery }
            : {}),
          captureTurn: current?.captureTurn ?? 0,
          ...(current?.previousAssistantText === undefined
            ? {}
            : { previousAssistantText: current.previousAssistantText }),
          pendingAutoDreamCheck: true,
          ...(current?.lastAutoDreamPromptAt === undefined
            ? {}
            : { lastAutoDreamPromptAt: current.lastAutoDreamPromptAt }),
          ...(current?.lastStopAt === undefined ? {} : { lastStopAt: current.lastStopAt }),
          ...preserveTurnFields(current),
          updatedAt: nowIso,
        }),
        sessionLockOptions,
      )
      const reminderStore = new AgyDreamReminderStore(path.join(paths.dataDir, 'dream-reminders'))
      await reminderStore.update(
        workspaceKey,
        (current) => ({
          scopeKey: workspaceKey,
          pendingCheck: true,
          ...(current?.lastPromptAt === undefined ? {} : { lastPromptAt: current.lastPromptAt }),
          updatedAt: nowIso,
        }),
        sessionLockOptions,
      )
    }
    return {}
  } catch (error) {
    await logHookError(paths.logPath, 'Stop', error)
    return {}
  }
}

async function dispatchHookEvent(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookDispatchResult> {
  const eventName = typeof payload.hookEventName === 'string' ? payload.hookEventName : undefined

  if (eventName === 'PreInvocation') {
    return await handlePreInvocation(payload, env)
  }
  if (eventName === 'PreToolUse') {
    return { response: await handlePreToolUse(payload, env) }
  }
  if (eventName === 'Stop') {
    return { response: await handleStop(payload, env) }
  }

  // Fallback shape detection when hookEventName is absent
  if (payload.toolCall !== undefined) {
    return { response: await handlePreToolUse(payload, env) }
  }
  if ('terminationReason' in payload || 'continuationActive' in payload || 'fullyIdle' in payload) {
    return { response: await handleStop(payload, env) }
  }
  if ('lastUserInput' in payload || 'workspacePaths' in payload) {
    return await handlePreInvocation(payload, env)
  }

  return { response: {} }
}

/**
 * Dispatch an AGY Hook JSON payload to `PreInvocation`, `PreToolUse`, or `Stop`.
 *
 * Direct programmatic callers explicitly simulate successful output flush so
 * any pending delivery ticket is confirmed immediately before returning.
 */
export async function handleHookEvent(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  const result = await dispatchHookEvent(payload, env)
  if (result.confirmDelivery !== undefined) {
    await result.confirmDelivery()
  }
  return result.response
}

function writeAndFlush(stream: NodeJS.WritableStream, chunk: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (ok) stream.removeListener('error', onError)
      resolve(ok)
    }
    const onError = (): void => finish(false)
    stream.once('error', onError)
    try {
      stream.write(chunk, 'utf8', (err) => {
        finish(!err)
      })
    } catch {
      finish(false)
    }
  })
}

async function readAllUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Execute the Hook CLI over stdin/stdout streams: reads full JSON from `input`,
 * emits a single-line JSON decision to `output`, and confirms any pending
 * delivery ticket only after the output stream flushes successfully.
 */
export async function runHookCli(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const raw = await readAllUtf8(input)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const paths = resolveAgyDataPaths(env)
    await logHookError(paths.logPath, 'stdin', error)
    const isPreToolUseMemory =
      /"hookEventName"\s*:\s*"PreToolUse"/i.test(raw) && /(?:memory_|call_mcp_tool)/i.test(raw)
    const fallback = isPreToolUseMemory
      ? {
          decision: 'force_ask',
          reason: 'PreToolUse Hook 输入 JSON 解析失败，已按 fail-closed 策略触发人工确认。',
        }
      : {}
    await writeAndFlush(output, `${JSON.stringify(fallback)}\n`)
    return
  }

  if (!isPlainObject(parsed)) {
    await writeAndFlush(output, '{}\n')
    return
  }

  const result = await dispatchHookEvent(parsed, env)
  const flushed = await writeAndFlush(output, `${JSON.stringify(result.response)}\n`)
  if (flushed && result.confirmDelivery !== undefined) {
    await result.confirmDelivery()
  }
}

function sameFileUrl(candidatePath: string, moduleUrl: string): boolean {
  const candidateUrl = pathToFileURL(candidatePath).href
  if (candidateUrl === moduleUrl) return true
  if (process.platform === 'win32' && candidateUrl.toLowerCase() === moduleUrl.toLowerCase()) {
    return true
  }
  return false
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry.length === 0) return false
  try {
    const resolved = path.resolve(entry)
    if (sameFileUrl(resolved, import.meta.url)) return true
    const real = realpathSync(resolved)
    return sameFileUrl(real, import.meta.url)
  } catch {
    return false
  }
}

if (isMainModule()) {
  void runHookCli().catch(() => {
    process.stdout.write('{}\n')
  })
}
