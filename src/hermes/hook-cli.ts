/**
 * Short-lived CLI entrypoint for Hermes Agent plugin hooks.
 *
 * Reads a JSON payload from stdin, dispatches by subcommand
 * (`render-system-prompt`, `pre-llm`, ...), and writes a JSON response to stdout.
 * @module memloom/hermes/hook-cli
 */
import { realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AgyConfigStore } from '../agy/config-store.ts'
import { AgySessionStateStore } from '../agy/session-state.ts'
import { FileMemoryDomain, readFileWithRetry } from '../agy/storage.ts'
import { createHostContextNonce } from '../agy/workspace-resolver.ts'
import {
  HERMES_EDITABLE_CONFIG_FIELDS,
  validateMemoryConfigPatch,
  type MemoryConfig,
} from '../core/config.ts'
import { MemoryEngine, type RawDreamProposalInput } from '../core/engine.ts'
import type { ExportScope, ImportOptions, MemoryExport } from '../core/exchange.ts'
import {
  foldIndexSources,
  foldRawIndexSources,
  planIndexRefresh,
  resetInvalidations,
} from '../core/index-protocol.ts'
import {
  PROTOCOL_VERSION,
  baselineIdOf,
  composeMemoryIndex,
  renderBaseline,
  renderReset,
  type MemoryIndexSourceService,
} from '../core/indexing.ts'
import { OperationError } from '../core/operations.ts'
import type { SyncableMemoryDomain } from '../core/storage-contract.ts'
import { normalizeWorkspaceKey } from '../core/workspace.ts'
import {
  DreamId,
  MEMORY_INDEX_SOURCE_KIND,
  MemoryId,
  type MemoryIndexSource,
  type MemoryScope,
} from '../shared/types.ts'
import { isEffectiveWorkspacePath, resolveHermesDataPaths, type HermesDataPaths } from './paths.ts'
import { SplitFileMemoryDomain } from './split-storage.ts'
import { captureHermesTurn, type HermesToolEventSummary } from './turn-capture.ts'

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveSessionKey(payload: Record<string, unknown>): string | undefined {
  return nonEmptyString(payload.conversationId) ?? nonEmptyString(payload.sessionId)
}

function resolveEffectiveWorkspace(
  rawCwd: unknown,
  paths: HermesDataPaths,
): { workspaceRoot: string | undefined; workspaceKey: string | null } {
  const cwd = nonEmptyString(rawCwd)
  if (!isEffectiveWorkspacePath(cwd, paths.hermesHome, paths.hermesRoot)) {
    return { workspaceRoot: undefined, workspaceKey: null }
  }
  const workspaceRoot = path.resolve(cwd!)
  const workspaceKey = normalizeWorkspaceKey(workspaceRoot)
  return workspaceKey.length > 0
    ? { workspaceRoot, workspaceKey }
    : { workspaceRoot: undefined, workspaceKey: null }
}

async function openHermesDomain(paths: HermesDataPaths): Promise<SyncableMemoryDomain> {
  if (paths.singleFileMode) {
    return await FileMemoryDomain.open({
      storePath: paths.profileStorePath,
      lockPath: paths.profileLockPath,
      backupsDir: paths.backupsDir,
    })
  }
  return await SplitFileMemoryDomain.open({
    profileStorePath: paths.profileStorePath,
    profileLockPath: paths.profileLockPath,
    globalStorePath: paths.globalStorePath,
    globalLockPath: paths.globalLockPath,
    backupsDir: paths.backupsDir,
  })
}

function buildReadOnlyIndexService(
  domain: SyncableMemoryDomain,
  engine: MemoryEngine,
): MemoryIndexSourceService {
  return {
    activeInScope: (targetWorkspaceKey) => engine.activeInScope(targetWorkspaceKey),
    search: (request) => engine.search(request),
    read: (id, targetWorkspaceKey) => {
      const record = domain.table('memories').get(MemoryId(id))
      if (record === undefined || record.status !== 'active') {
        throw new OperationError('MEMORY_NOT_FOUND', `memory '${id}' not found`)
      }
      const visible =
        record.scope.kind === 'global'
          ? record.type === 'preference'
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
}

async function readStaticRulesText(): Promise<string> {
  const thisDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(thisDir, '../../.hermes-plugin/rules/MEMORY_RULES.md'),
    path.resolve(thisDir, '../../../.hermes-plugin/rules/MEMORY_RULES.md'),
  ]
  for (const candidate of candidates) {
    try {
      return (await fs.readFile(candidate, 'utf8')).trim()
    } catch {
      // Try next candidate path.
    }
  }
  return ''
}

function makeBaselineSource(snapshot: ReturnType<typeof composeMemoryIndex>): MemoryIndexSource {
  return {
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
}

async function handleRenderSystemPrompt(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()

  if (config.enabled === false) {
    return {
      ok: true,
      enabled: false,
      rulesText: '',
      indexText: '',
      workspaceKey: null,
    }
  }

  const rulesText = await readStaticRulesText()
  const { workspaceRoot, workspaceKey } = resolveEffectiveWorkspace(payload.cwd, paths)
  const scopeKey = workspaceKey ?? ''
  const queryText = nonEmptyString(payload.queryText) ?? ''
  const sessionKey = resolveSessionKey(payload)
  const now = new Date()

  const domain = await openHermesDomain(paths)
  try {
    const engine = new MemoryEngine({ domain, config, now: () => now })
    const service = buildReadOnlyIndexService(domain, engine)
    const snapshot = composeMemoryIndex({
      service,
      workspaceKey,
      queryText,
      indexMaxBytes: config.indexMaxBytes,
      now: () => now,
    })

    if (sessionKey !== undefined) {
      const sessionStore = new AgySessionStateStore(paths.sessionsDir)
      const existing = await sessionStore.read(sessionKey)
      await sessionStore.write({
        conversationId: sessionKey,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        scopeKey,
        indexSources: [makeBaselineSource(snapshot)],
        captureTurn: existing?.captureTurn ?? 0,
        ...(existing?.previousAssistantText === undefined
          ? {}
          : { previousAssistantText: existing.previousAssistantText }),
        updatedAt: now.toISOString(),
      })
    }

    const indexText =
      snapshot.entries.length > 0 ? renderBaseline(snapshot, config.indexMaxBytes) : ''

    return {
      ok: true,
      enabled: true,
      rulesText,
      indexText,
      workspaceKey,
    }
  } finally {
    await domain.close()
  }
}

async function handlePreLlm(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()

  if (config.enabled === false) {
    return { ok: true }
  }

  const parentSessionId = nonEmptyString(payload.parentSessionId)
  if (parentSessionId !== undefined && config.injectForSubagents !== true) {
    return { ok: true }
  }

  const isFirstTurn = payload.isFirstTurn === true
  if (!isFirstTurn && config.refreshIndexOnChange !== true) {
    return { ok: true }
  }

  const sessionKey = resolveSessionKey(payload)
  const now = new Date()

  const sessionStore = new AgySessionStateStore(paths.sessionsDir)
  const existingState = sessionKey !== undefined ? await sessionStore.read(sessionKey) : undefined
  const directWorkspace = resolveEffectiveWorkspace(payload.cwd, paths)
  const { workspaceRoot, workspaceKey } =
    directWorkspace.workspaceRoot !== undefined
      ? directWorkspace
      : resolveEffectiveWorkspace(existingState?.workspaceRoot, paths)
  const scopeKey = workspaceKey ?? ''
  const expectedBaselineId = baselineIdOf(scopeKey, config.indexMaxBytes)
  const folded =
    existingState !== undefined
      ? foldIndexSources(existingState.indexSources, scopeKey, expectedBaselineId)
      : undefined

  // Fast skip when baseline is already recorded and refresh is disabled
  if (folded !== undefined && config.refreshIndexOnChange !== true) {
    return { ok: true }
  }

  const domain = await openHermesDomain(paths)
  try {
    const engine = new MemoryEngine({ domain, config, now: () => now })
    const service = buildReadOnlyIndexService(domain, engine)
    const queryText = nonEmptyString(payload.userMessage) ?? ''
    const snapshot = composeMemoryIndex({
      service,
      workspaceKey,
      queryText,
      indexMaxBytes: config.indexMaxBytes,
      now: () => now,
    })

    const saveSources = async (indexSources: MemoryIndexSource[]): Promise<void> => {
      if (sessionKey === undefined) return
      await sessionStore.write({
        conversationId: sessionKey,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        scopeKey,
        indexSources,
        captureTurn: existingState?.captureTurn ?? 0,
        ...(existingState?.previousAssistantText === undefined
          ? {}
          : { previousAssistantText: existingState.previousAssistantText }),
        updatedAt: now.toISOString(),
      })
    }

    // Case 1: First baseline injection (e.g. if system prompt section did not run)
    if (existingState === undefined || existingState.indexSources.length === 0) {
      await saveSources([makeBaselineSource(snapshot)])
      if (snapshot.entries.length === 0) {
        return { ok: true }
      }
      return {
        ok: true,
        context: renderBaseline(snapshot, config.indexMaxBytes),
      }
    }

    // Case 2: Scope or baseline identity changed -> full reset
    if (folded === undefined) {
      const prevVisible = foldRawIndexSources(
        existingState.indexSources.map((source) => ({ source })),
      )
      const invalidations =
        prevVisible !== undefined ? resetInvalidations(prevVisible, snapshot) : []
      const rendered = renderReset(snapshot, config.indexMaxBytes, invalidations)
      const resetSource: MemoryIndexSource = {
        kind: MEMORY_INDEX_SOURCE_KIND,
        form: 'memory-index',
        mode: 'reset',
        protocolVersion: PROTOCOL_VERSION,
        baselineId: snapshot.baselineId,
        scopeKey: snapshot.scopeKey,
        changes: snapshot.entries.map((entry) => ({
          action: 'add' as const,
          memoryId: entry.memoryId,
          contentRevision: entry.contentRevision,
          digest: entry.digest,
        })),
        invalidations,
        refreshBytes: Buffer.byteLength(rendered, 'utf8'),
        refreshedAt: now.toISOString(),
      }
      await saveSources([resetSource])
      return {
        ok: true,
        context: rendered,
      }
    }

    // Case 3: Incremental delta / reset refresh when refreshIndexOnChange is enabled
    const planned = planIndexRefresh({
      visible: folded,
      target: snapshot,
      budget: {
        refreshMinIntervalMs: config.refreshMinIntervalMs,
        refreshMaxBytes: config.refreshMaxBytes,
        refreshResetBytes: config.refreshResetBytes,
      },
      now,
    })

    if (
      planned.mode === 'none' ||
      planned.renderedText.length === 0 ||
      planned.source === undefined
    ) {
      return { ok: true }
    }

    const nextSources =
      planned.mode === 'reset' ? [planned.source] : [...existingState.indexSources, planned.source]
    await saveSources(nextSources)
    return {
      ok: true,
      context: planned.renderedText,
    }
  } finally {
    await domain.close()
  }
}

const HERMES_EDITABLE_CONFIG_SET = new Set<string>(HERMES_EDITABLE_CONFIG_FIELDS)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveCliExportScope(
  rawScope: unknown,
  rawWorkspaceRoot: unknown,
  workspaceKey: string | null,
): ExportScope {
  if (rawScope === 'all') return 'all'
  if (rawScope === 'global') return 'global'
  if (typeof rawWorkspaceRoot === 'string' && rawWorkspaceRoot.trim().length > 0) {
    const key = normalizeWorkspaceKey(path.resolve(rawWorkspaceRoot.trim()))
    if (key.length > 0) return { workspaceKey: key }
  }
  if (rawScope === 'workspace' || rawScope === undefined) {
    if (workspaceKey === null) {
      throw new OperationError(
        'MEMORY_FORBIDDEN_SCOPE',
        'workspace scope requested but no effective workspace is bound; bind one with /memloom workspace <path> or specify global/all',
      )
    }
    return { workspaceKey }
  }
  throw new OperationError('MEMORY_INVALID_QUERY', `invalid scope: ${String(rawScope)}`)
}

async function handleEnsureNonce(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const nonce = await createHostContextNonce(paths.profileDataDir)
  return {
    ok: true,
    nonce,
    noncePath: path.join(paths.profileDataDir, '.runtime-nonce'),
    profileDataDir: paths.profileDataDir,
  }
}

async function handleCliCmd(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  if (payload.approvedByHuman !== true) {
    throw new OperationError(
      'MEMORY_FORBIDDEN_SCOPE',
      'cli-cmd requires approvedByHuman: true (human /memloom slash command channel only)',
    )
  }

  const action = nonEmptyString(payload.action)
  if (action === undefined) {
    throw new OperationError('MEMORY_INVALID_QUERY', 'cli-cmd requires a non-empty action')
  }
  const args: Record<string, unknown> = isPlainObject(payload.args) ? payload.args : {}

  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()
  const { workspaceRoot, workspaceKey } = resolveEffectiveWorkspace(payload.cwd, paths)

  const domain = await openHermesDomain(paths)
  try {
    const engine = new MemoryEngine({ domain, config })
    await domain.withWriteLock(async () => {
      await engine.recover()
    })

    switch (action) {
      case 'status': {
        return {
          ok: true,
          profileName: paths.profileName,
          profileDataDir: paths.profileDataDir,
          globalStorePath: paths.globalStorePath,
          workspaceRoot: workspaceRoot ?? null,
          workspaceKey,
          status: engine.status(),
        }
      }

      case 'pending': {
        const limit =
          typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 200) : 50
        const listed = engine.list({
          status: 'pending',
          workspaceKey: workspaceKey ?? 'all',
          management: true,
          limit,
        })
        const allPending =
          listed.items.length > 0
            ? listed.items
            : engine.list({ status: 'pending', workspaceKey: 'all', management: true, limit }).items
        return {
          ok: true,
          items: allPending.map((rec) => ({
            id: rec.id,
            type: rec.type,
            scope: rec.scope,
            title: rec.title,
            body: rec.body,
            contentRevision: rec.contentRevision,
          })),
        }
      }

      case 'review': {
        const id = nonEmptyString(args.id)
        const decision = args.action
        if (id === undefined || (decision !== 'accept' && decision !== 'reject')) {
          throw new OperationError(
            'MEMORY_INVALID_QUERY',
            'review requires id and action ("accept" | "reject")',
          )
        }
        const title = nonEmptyString(args.title)
        const body = nonEmptyString(args.body)
        const importance = typeof args.importance === 'number' ? args.importance : undefined
        const tags = Array.isArray(args.tags)
          ? args.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : undefined

        const record = await domain.withWriteLock(() =>
          engine.review({
            id,
            action: decision,
            workspaceKey: 'all',
            ...(title === undefined ? {} : { title }),
            ...(body === undefined ? {} : { body }),
            ...(tags === undefined ? {} : { tags }),
            ...(importance === undefined ? {} : { importance }),
          }),
        )
        return { ok: true, result: { record } }
      }

      case 'delete': {
        const id = nonEmptyString(args.id)
        const rev = args.expectedContentRevision
        if (id === undefined || typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0) {
          throw new OperationError(
            'MEMORY_INVALID_QUERY',
            'delete requires id and integer expectedContentRevision',
          )
        }
        if (args.confirm !== true) {
          throw new OperationError(
            'MEMORY_INVALID_QUERY',
            'permanent delete requires confirm: true',
          )
        }
        const result = await domain.withWriteLock(() =>
          engine.delete({
            id,
            expectedContentRevision: rev,
            permanent: true,
            confirm: true,
            workspaceKey: 'all',
          }),
        )
        return { ok: true, result }
      }

      case 'purge': {
        const confirmText = nonEmptyString(args.confirmText)
        if (confirmText === undefined) {
          throw new OperationError('MEMORY_INVALID_QUERY', 'purge requires confirmText')
        }
        const scope = resolveCliExportScope(args.scope, args.workspaceRoot, workspaceKey)
        const result = await domain.withWriteLock(() =>
          engine.purgeAll({
            scope,
            confirmText,
          }),
        )
        return { ok: true, result }
      }

      case 'import': {
        const inputPath = nonEmptyString(args.inputPath)
        if (inputPath === undefined) {
          throw new OperationError('MEMORY_INVALID_CONTENT', 'import requires inputPath')
        }
        const resolvedPath = path.isAbsolute(inputPath)
          ? inputPath
          : workspaceRoot !== undefined
            ? path.resolve(workspaceRoot, inputPath)
            : path.resolve(inputPath)

        let parsedPayload: unknown
        try {
          const raw = await readFileWithRetry(resolvedPath)
          parsedPayload = JSON.parse(raw.toString('utf8'))
        } catch (err) {
          throw new OperationError(
            'MEMORY_INVALID_CONTENT',
            `failed to read or parse import file ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }

        const mode = args.mode === 'replace' ? 'replace' : 'merge'
        const targetScope =
          mode === 'replace' || args.targetScope !== undefined || args.workspaceRoot !== undefined
            ? resolveCliExportScope(args.targetScope, args.workspaceRoot, workspaceKey)
            : undefined
        const mapping =
          workspaceKey !== null && workspaceRoot !== undefined
            ? { [workspaceKey]: { key: workspaceKey, root: workspaceRoot } }
            : undefined

        const options: ImportOptions = {
          mode,
          ...(mapping === undefined ? {} : { mapping }),
          ...(targetScope === undefined ? {} : { targetScope }),
          ...(args.confirm === true ? { confirm: true } : {}),
        }
        const result = await domain.withWriteLock(() =>
          engine.import(parsedPayload as MemoryExport, options),
        )
        return { ok: true, result }
      }

      case 'config': {
        const op = nonEmptyString(args.op) ?? (isPlainObject(args.patch) ? 'set' : 'show')
        if (op === 'show') {
          return {
            ok: true,
            config: engine.getConfig(),
            editableFields: HERMES_EDITABLE_CONFIG_FIELDS,
          }
        }
        if (op !== 'set' || !isPlainObject(args.patch)) {
          throw new OperationError('MEMORY_INVALID_CONFIG', 'config set requires a patch object')
        }
        const disallowed = Object.keys(args.patch).filter((k) => !HERMES_EDITABLE_CONFIG_SET.has(k))
        if (disallowed.length > 0) {
          throw new OperationError(
            'MEMORY_INVALID_CONFIG',
            `config field(s) not editable in Hermes: ${disallowed.join(', ')}`,
          )
        }
        const cleanPatch = validateMemoryConfigPatch(args.patch as Partial<MemoryConfig>)
        const applied = await domain.withWriteLock(async () => {
          const saved = await configStore.savePatch(cleanPatch)
          return engine.updateConfig(saved)
        })
        return {
          ok: true,
          updated: Object.keys(cleanPatch),
          config: applied,
        }
      }

      case 'dream-status': {
        const st = engine.status()
        return {
          ok: true,
          recentDream: st.recentDream,
          episodes: st.counts.queuedEpisodes,
          pending: st.counts.pending,
        }
      }

      default:
        throw new OperationError('MEMORY_INVALID_QUERY', `unknown cli-cmd action: ${action}`)
    }
  } finally {
    await domain.close()
  }
}

function parseToolEvents(raw: unknown): HermesToolEventSummary[] {
  if (!Array.isArray(raw)) return []
  const events: HermesToolEventSummary[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const toolName = nonEmptyString(item.toolName)
    if (toolName === undefined) continue
    const ok = item.ok !== false
    const errorCode = nonEmptyString(item.errorCode)
    const errorText = nonEmptyString(item.errorText)
    const touchedFiles = Array.isArray(item.touchedFiles)
      ? item.touchedFiles
          .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
          .map((f) => f.trim())
      : undefined
    events.push({
      toolName,
      ok,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(errorText === undefined ? {} : { errorText }),
      ...(touchedFiles === undefined || touchedFiles.length === 0 ? {} : { touchedFiles }),
    })
  }
  return events
}

async function handleCaptureTurn(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()
  const sessionStore = new AgySessionStateStore(paths.sessionsDir)

  const sessionId =
    nonEmptyString(payload.sessionId) ?? nonEmptyString(payload.conversationId) ?? ''
  const turnId = nonEmptyString(payload.turnId) ?? ''
  const workspaceRoot = nonEmptyString(payload.workspaceRoot) ?? nonEmptyString(payload.cwd)
  const userMessage = typeof payload.userMessage === 'string' ? payload.userMessage : ''
  const assistantResponse =
    typeof payload.assistantResponse === 'string' ? payload.assistantResponse : ''
  const outcome = nonEmptyString(payload.outcome)
  const toolEvents = parseToolEvents(payload.toolEvents)

  const domain = await openHermesDomain(paths)
  try {
    const engine = new MemoryEngine({ domain, config })
    await domain.withWriteLock(async () => {
      await engine.recover()
    })

    const report = await captureHermesTurn(
      {
        sessionId,
        turnId,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        userMessage,
        assistantResponse,
        ...(toolEvents.length === 0 ? {} : { toolEvents }),
        ...(payload.interrupted === true ? { interrupted: true } : {}),
        ...(outcome === undefined ? {} : { outcome }),
        ...(payload.subagent === true ? { subagent: true } : {}),
        ...(payload.isCron === true ? { isCron: true } : {}),
      },
      {
        domain,
        engine,
        sessionStore,
        config,
        hermesHome: paths.hermesHome,
        hermesRoot: paths.hermesRoot,
      },
    )

    return {
      ok: true,
      ...report,
    }
  } finally {
    await domain.close()
  }
}

const DEFAULT_DREAM_EPISODE_THRESHOLD = 3

async function handleDreamCheck(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()
  const force = payload.force === true

  const { workspaceRoot, workspaceKey } = resolveEffectiveWorkspace(
    payload.cwd ?? payload.workspaceRoot,
    paths,
  )
  const scope: MemoryScope | null =
    workspaceKey !== null && workspaceRoot !== undefined
      ? { kind: 'workspace', key: workspaceKey, root: workspaceRoot }
      : null

  const dreamConfig = {
    autoDream: config.autoDream,
    dreamModelMode: config.dreamModelMode,
    ...(config.dreamProvider === undefined ? {} : { dreamProvider: config.dreamProvider }),
    ...(config.dreamModel === undefined ? {} : { dreamModel: config.dreamModel }),
    ...(config.dreamReasoningEffort === undefined
      ? {}
      : { dreamReasoningEffort: config.dreamReasoningEffort }),
    dreamMaxTokens: config.dreamMaxTokens,
    dreamMaxEpisodes: config.dreamMaxEpisodes,
  }

  if (config.enabled === false) {
    return {
      ok: true,
      shouldRun: false,
      reason: 'plugin_disabled',
      pendingEpisodesCount: 0,
      scope,
      dreamConfig,
    }
  }

  if (!force && config.autoDream !== true) {
    return {
      ok: true,
      shouldRun: false,
      reason: 'auto_dream_disabled',
      pendingEpisodesCount: 0,
      scope,
      dreamConfig,
    }
  }

  if (scope === null || scope.kind !== 'workspace') {
    return {
      ok: true,
      shouldRun: false,
      reason: 'no_effective_workspace',
      pendingEpisodesCount: 0,
      scope: null,
      dreamConfig,
    }
  }

  const domain = await openHermesDomain(paths)
  try {
    let pendingEpisodesCount = 0
    for (const [, ep] of domain.table('episodes').entries()) {
      if (
        ep.workspaceKey === scope.key &&
        (ep.status === 'new' || ep.status === 'failed-retryable')
      ) {
        pendingEpisodesCount += 1
      }
    }

    if (pendingEpisodesCount === 0) {
      return {
        ok: true,
        shouldRun: false,
        reason: 'no_pending_episodes',
        pendingEpisodesCount: 0,
        scope,
        dreamConfig,
      }
    }

    if (force) {
      return {
        ok: true,
        shouldRun: true,
        reason: 'manual_force',
        pendingEpisodesCount,
        scope,
        dreamConfig,
      }
    }

    // Check cooldown against the latest dream run in this workspace
    const nowMs = Date.now()
    let latestRunMs: number | undefined
    for (const [, run] of domain.table('dreams').entries()) {
      if (run.scopeKey !== scope.key) continue
      const ts = Date.parse(run.finishedAt ?? run.startedAt)
      if (!Number.isNaN(ts) && (latestRunMs === undefined || ts > latestRunMs)) {
        latestRunMs = ts
      }
    }

    const elapsedMs = latestRunMs === undefined ? Infinity : nowMs - latestRunMs
    if (elapsedMs < config.autoDreamMinIntervalMs) {
      return {
        ok: true,
        shouldRun: false,
        reason: 'cooldown_active',
        pendingEpisodesCount,
        scope,
        dreamConfig,
      }
    }

    const meetsThreshold =
      pendingEpisodesCount >= DEFAULT_DREAM_EPISODE_THRESHOLD ||
      (latestRunMs !== undefined && elapsedMs >= config.autoDreamMinIntervalMs)

    return {
      ok: true,
      shouldRun: meetsThreshold,
      reason: meetsThreshold ? 'threshold_reached' : 'below_episode_threshold',
      pendingEpisodesCount,
      scope,
      dreamConfig,
    }
  } finally {
    await domain.close()
  }
}

async function handleDreamPrepare(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()

  const { workspaceRoot, workspaceKey } = resolveEffectiveWorkspace(
    payload.workspaceRoot ?? payload.cwd,
    paths,
  )
  if (workspaceKey === null || workspaceRoot === undefined) {
    throw new OperationError(
      'MEMORY_FORBIDDEN_SCOPE',
      'dream-prepare requires a valid workspaceRoot outside HERMES_HOME',
    )
  }

  const trigger = payload.trigger === 'auto' ? 'auto' : 'manual'
  const maxEpisodes =
    typeof payload.maxEpisodes === 'number' && Number.isInteger(payload.maxEpisodes)
      ? payload.maxEpisodes
      : undefined
  const model = nonEmptyString(payload.model)

  const domain = await openHermesDomain(paths)
  try {
    const engine = new MemoryEngine({ domain, config })
    const prepared = await domain.withWriteLock(async () => {
      await engine.recover()
      return await engine.prepareDream({
        scope: { kind: 'workspace', key: workspaceKey, root: workspaceRoot },
        trigger,
        provider: 'hermes',
        ...(maxEpisodes === undefined ? {} : { maxEpisodes }),
        ...(model === undefined ? {} : { model }),
      })
    })
    return {
      ok: true,
      ...prepared,
    }
  } finally {
    await domain.close()
  }
}

async function handleDreamCommit(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const dreamId = nonEmptyString(payload.dreamId)
  if (dreamId === undefined) {
    throw new OperationError('MEMORY_INVALID_QUERY', 'dream-commit requires dreamId')
  }
  if (!Array.isArray(payload.memories)) {
    throw new OperationError('MEMORY_INVALID_CONTENT', 'dream-commit requires memories array')
  }

  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()

  const domain = await openHermesDomain(paths)
  try {
    const engine = new MemoryEngine({ domain, config })
    const committed = await domain.withWriteLock(async () => {
      await engine.recover()
      return await engine.commitDream({
        dreamId,
        memories: payload.memories as RawDreamProposalInput[],
        actor: 'model',
      })
    })
    return {
      ok: true,
      ...committed,
    }
  } finally {
    await domain.close()
  }
}

async function handleDreamFail(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const dreamId = nonEmptyString(payload.dreamId)
  if (dreamId === undefined) {
    throw new OperationError('MEMORY_INVALID_QUERY', 'dream-fail requires dreamId')
  }
  const reason = nonEmptyString(payload.reason) ?? 'dream execution failed'

  const paths = resolveHermesDataPaths(env)
  const domain = await openHermesDomain(paths)
  try {
    let releasedEpisodes = 0
    await domain.withWriteLock(async () => {
      const id = DreamId(dreamId)
      const dream = domain.table('dreams').get(id)
      if (dream === undefined) {
        throw new OperationError('MEMORY_NOT_FOUND', `dream '${dreamId}' not found`)
      }
      if (dream.status === 'running') {
        await domain.table('dreams').put(id, {
          ...dream,
          status: 'failed',
          finishedAt: new Date().toISOString(),
          error: reason,
        })
      }
      for (const [epId, ep] of domain.table('episodes').entries()) {
        if (ep.dreamId === dreamId && ep.status === 'processing') {
          await domain.table('episodes').put(epId, {
            ...ep,
            status: 'failed-retryable',
            dreamId,
            lastError: reason,
          })
          releasedEpisodes += 1
        }
      }
    })
    return {
      ok: true,
      dreamId,
      status: 'failed',
      releasedEpisodes,
    }
  } finally {
    await domain.close()
  }
}

async function handleConfigSync(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  const paths = resolveHermesDataPaths(env)
  const configStore = new AgyConfigStore(paths.configPath)
  const config = await configStore.load()
  return {
    ok: true,
    configPath: paths.configPath,
    dreamConfig: {
      autoDream: config.autoDream,
      dreamModelMode: config.dreamModelMode,
      ...(config.dreamProvider === undefined ? {} : { dreamProvider: config.dreamProvider }),
      ...(config.dreamModel === undefined ? {} : { dreamModel: config.dreamModel }),
      ...(config.dreamReasoningEffort === undefined
        ? {}
        : { dreamReasoningEffort: config.dreamReasoningEffort }),
      dreamMaxTokens: config.dreamMaxTokens,
      dreamMaxEpisodes: config.dreamMaxEpisodes,
    },
  }
}

/**
 * Dispatch a Hermes hook CLI subcommand and return its JSON-serializable result.
 */
export async function runHermesHookCommand(
  subcommand: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown>> {
  switch (subcommand) {
    case 'render-system-prompt':
      return await handleRenderSystemPrompt(payload, env)
    case 'pre-llm':
      return await handlePreLlm(payload, env)
    case 'ensure-nonce':
      return await handleEnsureNonce(env)
    case 'cli-cmd':
      return await handleCliCmd(payload, env)
    case 'capture-turn':
      return await handleCaptureTurn(payload, env)
    case 'dream-check':
      return await handleDreamCheck(payload, env)
    case 'dream-prepare':
      return await handleDreamPrepare(payload, env)
    case 'dream-commit':
      return await handleDreamCommit(payload, env)
    case 'dream-fail':
      return await handleDreamFail(payload, env)
    case 'config-sync':
      return await handleConfigSync(env)
    default:
      throw new OperationError(
        'MEMORY_INVALID_QUERY',
        `unknown hermes-hook subcommand: ${subcommand}`,
      )
  }
}

async function readStdinJson(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw.length === 0) return {}
  const parsed: unknown = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('stdin payload must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function sameFileUrl(candidatePath: string, moduleUrl: string): boolean {
  const candidateUrl = pathToFileURL(candidatePath).href
  if (candidateUrl === moduleUrl) return true
  if (process.platform === 'win32' && candidateUrl.toLowerCase() === moduleUrl.toLowerCase()) {
    return true
  }
  return false
}

function isDirectEntrypoint(): boolean {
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

if (isDirectEntrypoint()) {
  const subcommand = process.argv[2] ?? ''
  void readStdinJson()
    .then((payload) => runHermesHookCommand(subcommand, payload))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[memloom-hermes-hook] ${message}\n`)
      process.exit(1)
    })
}
