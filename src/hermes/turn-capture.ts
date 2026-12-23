/**
 * Hermes Agent turn capture pipeline (`episodes` + conditional `worklog(turn)`).
 *
 * Consumes whitelisted turn summaries from `post_llm_call`, filters out
 * subagent/cron/interrupted/transient noise, enforces effective workspace
 * boundaries, deduplicates via `session_cursors`, redacts secrets, and writes
 * episodes and optional turn worklogs under the domain write lock.
 * @module memloom/hermes/turn-capture
 */
import path from 'node:path'
import type { AgySessionStateStore } from '../agy/session-state.ts'
import { CapacityPolicy } from '../core/capacity.ts'
import { isInterruptedTurnOutcome, isTransientToolFailure } from '../core/capture-filter.ts'
import type { ResolvedMemoryConfig } from '../core/config.ts'
import type { MemoryEngine } from '../core/engine.ts'
import { OperationRunner } from '../core/operations.ts'
import { redactSecrets } from '../core/redact.ts'
import type { SyncableMemoryDomain } from '../core/storage-contract.ts'
import { MemoryStore } from '../core/store.ts'
import {
  buildWorklogContent,
  createTurnWorklog,
  shouldCreateWorklog,
  type CaptureEpisodeInput,
} from '../core/worklog.ts'
import {
  botScopeKey,
  normalizeBotKey,
  normalizeWorkspaceKey,
  type BotIdentity,
} from '../core/workspace.ts'
import type { EpisodeRecord, MemoryScope } from '../shared/types.ts'
import { isEffectiveWorkspacePath, resolveHermesDataPaths } from './paths.ts'

/** Whitelisted summary of a single non-memloom tool invocation within a turn. */
export interface HermesToolEventSummary {
  readonly toolName: string
  readonly ok: boolean
  readonly errorCode?: string
  readonly errorText?: string
  readonly touchedFiles?: readonly string[]
}

/** Input payload for capturing one completed Hermes conversation turn. */
export interface HermesTurnCaptureInput {
  readonly sessionId: string
  readonly turnId: string
  readonly workspaceRoot?: string
  readonly userMessage: string
  readonly assistantResponse: string
  readonly toolEvents?: readonly HermesToolEventSummary[]
  readonly interrupted?: boolean
  readonly outcome?: string
  readonly subagent?: boolean
  readonly isCron?: boolean
}

/** Result report returned by {@link captureHermesTurn}. */
export interface HermesTurnCaptureReport {
  readonly skipped: boolean
  readonly reason?: string
  readonly episodesWritten: number
  readonly worklogWritten: boolean
  readonly pendingEpisodesCount: number
}

/** Dependencies required by {@link captureHermesTurn}. */
export interface HermesTurnCaptureDeps {
  readonly domain: SyncableMemoryDomain
  readonly engine: MemoryEngine
  readonly sessionStore: AgySessionStateStore
  readonly config: ResolvedMemoryConfig
  readonly bot?: BotIdentity | null
  readonly hermesHome?: string
  readonly hermesRoot?: string
  readonly now?: () => Date
}

const CORRECTION_PATTERN =
  /(?:不对|不是这样|不要用|别用|应该用|改用|错了|纠正|更正|记住以后|以后不要|don't use|do not use|instead use|actually,|no,\s+use|wrong approach)/i

const MEMLOOM_TOOL_PREFIX = 'mcp__memloom__'
const MAX_PROMPT_CHARS = 2000
const MAX_ASSISTANT_CHARS = 3000
const MAX_ERROR_CHARS = 300

function sanitizeText(raw: string, maxChars: number, redact: boolean): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const processed = redact ? redactSecrets(trimmed) : trimmed
  return processed.length <= maxChars ? processed : `${processed.slice(0, maxChars - 1)}…`
}

function createWorklogStore(
  domain: SyncableMemoryDomain,
  config: ResolvedMemoryConfig,
  now: () => Date,
): MemoryStore {
  const capacity = new CapacityPolicy({
    maxActiveMemories: config.maxActiveMemories,
    maxArchivedMemories: config.maxArchivedMemories,
    maxStoredMemories: config.maxStoredMemories,
    maxQueuedEpisodes: config.maxQueuedEpisodes,
  })
  const runner = new OperationRunner(domain, {
    now,
    requestDedupeTtlMs: config.requestDedupeTtlMs,
    maxOperationRecords: config.maxOperationRecords,
    maxAuditRecords: config.maxAuditRecords,
  })
  const store = new MemoryStore(domain, runner, {
    now,
    capacity,
    searchLimit: config.searchLimit,
    worklogRetentionDays: config.worklogRetentionDays,
    episodeRetentionDays: config.episodeRetentionDays,
    archivePurgePolicy: config.archivePurgePolicy,
    archiveRetentionDays: config.archiveRetentionDays,
  })
  return store
}

function countPendingEpisodes(domain: SyncableMemoryDomain, workspaceKey: string): number {
  let count = 0
  for (const [, episode] of domain.table('episodes').entries()) {
    if (episode.workspaceKey === workspaceKey && episode.processedAt === undefined) {
      count += 1
    }
  }
  return count
}

function makeTurnCursorKey(sessionId: string, turnId: string): string {
  return `${sessionId}::turn::${turnId}`
}

/**
 * Capture one Hermes conversation turn into `episodes` and conditional `worklog(turn)`.
 */
export async function captureHermesTurn(
  input: HermesTurnCaptureInput,
  deps: HermesTurnCaptureDeps,
): Promise<HermesTurnCaptureReport> {
  const now = deps.now ?? (() => new Date())
  const { domain, engine, sessionStore, config } = deps

  if (config.enabled === false || config.autoCaptureEpisodes === false) {
    return {
      skipped: true,
      reason: 'capture_disabled',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: 0,
    }
  }

  if (input.subagent === true) {
    return {
      skipped: true,
      reason: 'subagent_turn',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: 0,
    }
  }

  if (input.isCron === true) {
    return {
      skipped: true,
      reason: 'cron_turn',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: 0,
    }
  }

  if (input.interrupted === true || isInterruptedTurnOutcome(input.outcome)) {
    return {
      skipped: true,
      reason: 'interrupted_turn',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: 0,
    }
  }

  const sessionId = input.sessionId.trim()
  const turnId = input.turnId.trim()
  if (sessionId.length === 0) {
    return {
      skipped: true,
      reason: 'missing_session_or_turn_id',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: 0,
    }
  }
  if (turnId.length === 0) {
    return {
      skipped: true,
      reason: 'missing_turn_identity',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: 0,
    }
  }

  const fallbackPaths =
    deps.hermesHome === undefined || deps.hermesRoot === undefined
      ? resolveHermesDataPaths()
      : undefined
  const hermesHome = deps.hermesHome ?? fallbackPaths!.hermesHome
  const hermesRoot = deps.hermesRoot ?? fallbackPaths!.hermesRoot

  const existingSession = await sessionStore.read(sessionId)
  const resolvedRawWorkspace = isEffectiveWorkspacePath(input.workspaceRoot, hermesHome, hermesRoot)
    ? input.workspaceRoot!
    : isEffectiveWorkspacePath(existingSession?.workspaceRoot, hermesHome, hermesRoot)
      ? existingSession!.workspaceRoot!
      : undefined

  let scopeKind: 'workspace' | 'bot'
  let workspaceRoot: string
  let workspaceKey: string
  let memoryScope: MemoryScope

  if (resolvedRawWorkspace !== undefined) {
    workspaceRoot = path.resolve(resolvedRawWorkspace)
    workspaceKey = normalizeWorkspaceKey(workspaceRoot)
    if (workspaceKey.length === 0) {
      return {
        skipped: true,
        reason: 'no_effective_workspace',
        episodesWritten: 0,
        worklogWritten: false,
        pendingEpisodesCount: 0,
      }
    }
    scopeKind = 'workspace'
    memoryScope = { kind: 'workspace', key: workspaceKey, root: workspaceRoot }
  } else {
    const normalizedBotKey =
      deps.bot !== undefined && deps.bot !== null ? normalizeBotKey(deps.bot.key) : ''
    if (normalizedBotKey.length === 0) {
      return {
        skipped: true,
        reason: 'no_effective_workspace',
        episodesWritten: 0,
        worklogWritten: false,
        pendingEpisodesCount: 0,
      }
    }
    scopeKind = 'bot'
    workspaceKey = botScopeKey(normalizedBotKey)
    workspaceRoot = workspaceKey
    const botName = deps.bot?.name?.trim()
    memoryScope =
      botName !== undefined && botName.length > 0
        ? { kind: 'bot', key: normalizedBotKey, name: botName }
        : { kind: 'bot', key: normalizedBotKey }
  }

  const shouldRedact = config.redactSecrets !== false
  const prompt = sanitizeText(input.userMessage, MAX_PROMPT_CHARS, shouldRedact)
  const assistantFinal = sanitizeText(input.assistantResponse, MAX_ASSISTANT_CHARS, shouldRedact)
  const isCorrection = prompt !== undefined && CORRECTION_PATTERN.test(prompt)

  // Filter out memloom self-tool calls to prevent feedback loops.
  const rawTools = (input.toolEvents ?? []).filter(
    (ev) => !ev.toolName.startsWith(MEMLOOM_TOOL_PREFIX),
  )

  const touchedFilesSet = new Set<string>()
  const nonTransientFailures: Array<{ toolName: string; summary: string }> = []
  let sawAnyTransientFailure = false

  for (const ev of rawTools) {
    for (const file of ev.touchedFiles ?? []) {
      const cleaned = file.trim()
      if (cleaned.length > 0) touchedFilesSet.add(cleaned)
    }
    if (!ev.ok) {
      const code = (ev.errorCode ?? 'TOOL_ERROR').trim()
      const errText = ev.errorText ? sanitizeText(ev.errorText, MAX_ERROR_CHARS, shouldRedact) : ''
      if (isTransientToolFailure(code, errText)) {
        sawAnyTransientFailure = true
        continue
      }
      const summary = errText ? `${ev.toolName}: ${code} - ${errText}` : `${ev.toolName}: ${code}`
      nonTransientFailures.push({ toolName: ev.toolName, summary })
    }
  }

  const touchedFiles = [...touchedFilesSet]
  const hasMeaningfulContent =
    prompt !== undefined ||
    assistantFinal !== undefined ||
    touchedFiles.length > 0 ||
    nonTransientFailures.length > 0

  if (!hasMeaningfulContent) {
    return {
      skipped: true,
      reason: sawAnyTransientFailure ? 'transient_tool_failure_only' : 'empty_turn',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount: countPendingEpisodes(domain, workspaceKey),
    }
  }

  const turnCursorKey = makeTurnCursorKey(sessionId, turnId)

  let skippedDuplicate = false
  let episodesWritten = 0
  let worklogWritten = false
  let pendingEpisodesCount = 0
  let nextTurnNumber = (existingSession?.captureTurn ?? 0) + 1

  await domain.withWriteLock(async () => {
    const existingTurnCursor = domain.table('session_cursors').get(turnCursorKey)
    if (existingTurnCursor !== undefined) {
      skippedDuplicate = true
      pendingEpisodesCount = countPendingEpisodes(domain, workspaceKey)
      return
    }

    const sessionCursor = domain.table('session_cursors').get(sessionId)
    if (sessionCursor !== undefined && sessionCursor.lastProcessedSeq >= nextTurnNumber) {
      nextTurnNumber = sessionCursor.lastProcessedSeq + 1
    }

    const outcome = input.outcome ?? 'completed'
    const episodeInput: CaptureEpisodeInput = {
      kind: 'turn',
      sessionId,
      workspaceKey,
      workspaceRoot,
      scope: memoryScope,
      turn: nextTurnNumber,
      sourceSeqs: [nextTurnNumber],
      files: touchedFiles,
      outcome,
      ...(prompt === undefined ? {} : { prompt }),
      ...(assistantFinal === undefined ? {} : { assistantFinal }),
      ...(isCorrection && prompt !== undefined ? { correction: true, correctionText: prompt } : {}),
      ...(nonTransientFailures.length > 0
        ? { toolFailures: nonTransientFailures.map((f) => f.summary) }
        : {}),
    }

    const persistedTurnEpisode: EpisodeRecord | undefined = await engine.appendEpisode({
      sessionId,
      scopeKind,
      workspaceKey,
      workspaceRoot,
      kind: 'turn',
      turn: nextTurnNumber,
      sourceSeqs: [nextTurnNumber],
      files: touchedFiles,
      outcome,
      ...(prompt === undefined ? {} : { prompt }),
      ...(assistantFinal === undefined ? {} : { assistantFinal }),
      ...(isCorrection && prompt !== undefined ? { correctionText: prompt } : {}),
    })
    if (persistedTurnEpisode !== undefined) {
      episodesWritten += 1
    }

    if (isCorrection && prompt !== undefined) {
      const corrRecord = await engine.appendEpisode({
        sessionId,
        scopeKind,
        workspaceKey,
        workspaceRoot,
        kind: 'user-correction',
        turn: nextTurnNumber,
        sourceSeqs: [nextTurnNumber],
        files: touchedFiles,
        prompt,
        correctionText: prompt,
      })
      if (corrRecord !== undefined) {
        episodesWritten += 1
      }
    }

    for (const failure of nonTransientFailures) {
      const failRecord = await engine.appendEpisode({
        sessionId,
        scopeKind,
        workspaceKey,
        workspaceRoot,
        kind: 'tool-failure',
        turn: nextTurnNumber,
        sourceSeqs: [nextTurnNumber],
        files: touchedFiles,
        toolName: failure.toolName,
        toolError: failure.summary,
      })
      if (failRecord !== undefined) {
        episodesWritten += 1
      }
    }

    if (shouldCreateWorklog(episodeInput)) {
      const preview = buildWorklogContent(episodeInput)
      if (preview.body.length > 0) {
        const worklogStore = createWorklogStore(domain, config, now)
        await worklogStore.initialize()
        const created = await createTurnWorklog(
          worklogStore,
          config,
          episodeInput,
          persistedTurnEpisode,
        )
        if (created !== undefined) {
          worklogWritten = true
          engine.syncSearchIndex()
        }
      }
    }

    const nowIso = now().toISOString()
    await domain.table('session_cursors').put(turnCursorKey, {
      sessionId,
      workspaceKey,
      lastProcessedSeq: nextTurnNumber,
      lastProcessedAt: nowIso,
    })
    await domain.table('session_cursors').put(sessionId, {
      sessionId,
      workspaceKey,
      lastProcessedSeq: nextTurnNumber,
      lastProcessedAt: nowIso,
    })

    pendingEpisodesCount = countPendingEpisodes(domain, workspaceKey)
  })

  if (skippedDuplicate) {
    return {
      skipped: true,
      reason: 'duplicate_turn',
      episodesWritten: 0,
      worklogWritten: false,
      pendingEpisodesCount,
    }
  }

  await sessionStore.update(sessionId, (current) => {
    const mergedWorkspaceRoot =
      scopeKind === 'workspace' ? (current?.workspaceRoot ?? workspaceRoot) : current?.workspaceRoot
    const mergedPreviousAssistant =
      assistantFinal !== undefined ? assistantFinal : current?.previousAssistantText
    return {
      conversationId: sessionId,
      ...(mergedWorkspaceRoot === undefined ? {} : { workspaceRoot: mergedWorkspaceRoot }),
      scopeKey: current?.scopeKey ?? workspaceKey,
      indexSources: current?.indexSources ?? [],
      ...(current?.staticIndexSources === undefined
        ? {}
        : { staticIndexSources: current.staticIndexSources }),
      ...(current?.supplementalIndexSources === undefined
        ? {}
        : { supplementalIndexSources: current.supplementalIndexSources }),
      ...(current?.pendingDelivery === undefined
        ? {}
        : { pendingDelivery: current.pendingDelivery }),
      captureTurn: Math.max(current?.captureTurn ?? 0, nextTurnNumber),
      ...(mergedPreviousAssistant === undefined
        ? {}
        : { previousAssistantText: mergedPreviousAssistant }),
      pendingAutoDreamCheck: true,
      ...(current?.lastAutoDreamPromptAt === undefined
        ? {}
        : { lastAutoDreamPromptAt: current.lastAutoDreamPromptAt }),
      updatedAt: now().toISOString(),
    }
  })

  return {
    skipped: false,
    episodesWritten,
    worklogWritten,
    pendingEpisodesCount,
  }
}
