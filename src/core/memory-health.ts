/**
 * Scoped health diagnostics across connection, capture, dream, recall, and backup.
 *
 * Strictly scoped to the caller's authorized domain: never includes filesystem
 * paths, credentials, memory bodies, or counts from other workspaces or bots.
 * Reuses `checkDreamHealth`, `readOutcome`, and the discardable health cache.
 * @module memloom/core/memory-health
 */
import { checkDreamHealth, isBacklogOverdue, oldestPendingEpisodeAt } from './dream-health.ts'
import type { MemoryStore } from './store.ts'
import { botScopeKey } from './workspace.ts'
import { readOutcome, type Outcome } from '../shared/dream-outcomes.ts'
import { readHealthCache, type HealthCacheEntry } from '../shared/health-cache.ts'
import type { DreamRun, MemoryScope } from '../shared/types.ts'

/** Diagnostic snapshot for one pipeline stage. */
export type Stage = {
  code: string
  at: string | null
  count: number | null
}

/** Five-stage scoped health summary returned as optional `health` field. */
export type Health = Record<'connection' | 'capture' | 'dream' | 'recall' | 'backup', Stage> & {
  outcome?: Outcome
  overdue: boolean
  scopeCounts: Record<string, number>
  lastSuccessAt: string | null
  sentBytes: number | null
}

/** Minimal config subset needed for health classification. */
export interface HealthConfigSlice {
  enabled?: boolean
  autoDream?: boolean
  autoCaptureEpisodes?: boolean
  dreamCooldownMs?: number
  autoDreamMinIntervalMs?: number
  dreamLookbackDays?: number
  dreamMinEpisodes?: number
  recallMode?: 'baseline' | 'turn'
}

/** Host variant used to describe default export scope differences. */
export type HealthHost = 'dsh' | 'agy' | 'hermes'

/** Inputs for synchronous health computation. */
export interface BuildMemoryHealthInput {
  store: MemoryStore
  scope: MemoryScope
  config?: HealthConfigSlice
  now?: number | Date
  cache?: HealthCacheEntry | undefined
  outcome?: Outcome | undefined
  host?: HealthHost
  connectionCode?: string
  backupCode?: string
}

/** Inputs for async health computation including optional cache & outcome reads. */
export interface ComputeHealthForScopeInput extends Omit<
  BuildMemoryHealthInput,
  'cache' | 'outcome'
> {
  cacheRoot?: string
  latestDreamId?: string | null
}

const UNKNOWN_STAGE: Stage = { code: 'unknown', at: null, count: null }

/** Canonical cache key for one scope inside the discardable health cache. */
export function healthCacheScopeKey(scope: MemoryScope): string {
  if (scope.kind === 'workspace') return `ws:${scope.key}`
  if (scope.kind === 'bot') return `bot:${scope.key}`
  return 'global'
}

/** Scope key string matching `DreamRun.scopeKey` and `writeOutcomeSafe`. */
export function dreamScopeKeyOf(scope: MemoryScope): string {
  if (scope.kind === 'workspace') return scope.key
  if (scope.kind === 'bot') return botScopeKey(scope.key)
  return 'global'
}

/** Describe default export scope without exposing paths or expanding scope. */
export function describeBackupScope(host: HealthHost | undefined, scope: MemoryScope): string {
  if (scope.kind === 'workspace') return 'workspace_and_global'
  if (scope.kind === 'bot') return 'bot_only'
  if (host === 'agy') return 'global_only'
  if (host === 'hermes') return 'bot_only'
  return 'global_only'
}

function resolveNowMs(now: number | Date | undefined): number {
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (now instanceof Date) return now.getTime()
  return Date.now()
}

function findLatestDreamInScope(store: MemoryStore, scope: MemoryScope): DreamRun | null {
  if (!store.isReady) return null
  const target = dreamScopeKeyOf(scope)
  const runs = store.dreamList()
  for (const run of runs) {
    if (run.trigger === 'organize') continue
    if (run.status === 'queued' || run.status === 'cancelled') continue
    if (run.status === 'completed' && run.episodes === 0) continue
    if (run.scopeKey === target) return run
  }
  return null
}

/**
 * Compute scoped health diagnostics synchronously from authoritative store state,
 * optional config slice, optional cache entry, and optional outcome breakdown.
 * Never includes filesystem paths, secrets, memory bodies, or other-workspace counts.
 */
export function buildMemoryHealth(input: BuildMemoryHealthInput): Health {
  const { store, scope, config, cache, outcome, host } = input
  const nowMs = resolveNowMs(input.now)

  if (!store.isReady) {
    return {
      connection: { code: input.connectionCode ?? 'disconnected', at: null, count: null },
      capture: cache?.stages.capture ?? { ...UNKNOWN_STAGE },
      dream: cache?.stages.dream ?? { ...UNKNOWN_STAGE },
      recall: cache?.stages.recall ?? { ...UNKNOWN_STAGE },
      backup: { code: input.backupCode ?? describeBackupScope(host, scope), at: null, count: null },
      overdue: false,
      scopeCounts: {},
      lastSuccessAt: cache?.lastSuccessAt ?? null,
      sentBytes: cache?.sentBytes ?? null,
      ...(outcome === undefined ? {} : { outcome }),
    }
  }

  const dreamHealth = checkDreamHealth(store, scope)
  const scoped = store.scopedCounts(
    scope.kind === 'workspace' ? scope.key : null,
    scope.kind === 'bot' ? scope.key : null,
  )
  const activeCount = Object.values(dreamHealth.activeByType).reduce((sum, n) => sum + n, 0)
  const visibleTotal = activeCount + dreamHealth.pendingProposals + scoped.archived

  const oldestPendingAt = oldestPendingEpisodeAt(store, scope)
  const overdue = isBacklogOverdue(oldestPendingAt, nowMs)

  const latestDream = findLatestDreamInScope(store, scope)
  const runningDream = store
    .dreamList()
    .find((run) => run.status === 'running' && run.scopeKey === dreamScopeKeyOf(scope))

  const lastRunMs =
    latestDream?.finishedAt !== undefined
      ? Date.parse(latestDream.finishedAt)
      : latestDream?.startedAt !== undefined
        ? Date.parse(latestDream.startedAt)
        : Number.NaN
  const cooldownMs = config?.dreamCooldownMs ?? config?.autoDreamMinIntervalMs ?? 0
  const inCooldown =
    cooldownMs > 0 &&
    Number.isFinite(lastRunMs) &&
    nowMs - lastRunMs >= 0 &&
    nowMs - lastRunMs < cooldownMs

  // 1. connection
  const connection: Stage =
    input.connectionCode !== undefined
      ? { code: input.connectionCode, at: null, count: visibleTotal }
      : config?.enabled === false
        ? { code: 'disabled', at: null, count: null }
        : visibleTotal === 0 && dreamHealth.pendingEpisodes === 0
          ? { code: 'empty_store', at: null, count: 0 }
          : { code: 'ok', at: null, count: visibleTotal }

  // 2. capture
  const capture: Stage =
    cache?.stages.capture !== undefined
      ? { ...cache.stages.capture }
      : config?.autoCaptureEpisodes === false
        ? { code: 'disabled', at: null, count: null }
        : { ...UNKNOWN_STAGE }

  // 3. dream
  let dreamCode = 'unknown'
  let dreamAt: string | null =
    latestDream?.finishedAt ??
    latestDream?.startedAt ??
    oldestPendingAt ??
    cache?.stages.dream?.at ??
    null
  let dreamCount: number | null =
    dreamHealth.pendingEpisodes > 0
      ? dreamHealth.pendingEpisodes
      : dreamHealth.pendingProposals > 0
        ? dreamHealth.pendingProposals
        : null

  const threshold = config?.dreamMinEpisodes ?? (host === 'hermes' && !latestDream ? 3 : 1)
  if (config?.autoDream === false) {
    dreamCode = 'disabled'
  } else if (runningDream !== undefined) {
    dreamCode = 'running'
    dreamAt = runningDream.startedAt
    dreamCount = runningDream.episodes
  } else if (inCooldown) {
    dreamCode = 'cooldown'
  } else if (dreamHealth.pendingProposals > 0 && dreamHealth.pendingEpisodes === 0) {
    dreamCode = 'pending_review'
  } else if (dreamHealth.pendingEpisodes > 0 && dreamHealth.pendingEpisodes < threshold) {
    dreamCode = 'below_threshold'
  } else if (dreamHealth.pendingEpisodes > 0 && overdue) {
    dreamCode = 'overdue'
  } else if (dreamHealth.pendingEpisodes > 0) {
    dreamCode = 'pending'
  } else if (dreamHealth.pendingProposals > 0) {
    dreamCode = 'pending_review'
  } else if (latestDream?.status === 'failed') {
    dreamCode = 'failed_retryable'
  } else if (latestDream?.status === 'completed') {
    dreamCode = 'completed'
  } else if (cache?.stages.dream !== undefined) {
    dreamCode = cache.stages.dream.code
    dreamAt = cache.stages.dream.at
    dreamCount = cache.stages.dream.count
  }

  const dream: Stage = { code: dreamCode, at: dreamAt, count: dreamCount }

  // 4. recall
  const recall: Stage =
    cache?.stages.recall !== undefined
      ? { ...cache.stages.recall }
      : activeCount === 0
        ? { code: 'no_candidates', at: null, count: 0 }
        : { code: 'unknown', at: null, count: activeCount }

  // 5. backup
  const backup: Stage = {
    code: input.backupCode ?? describeBackupScope(host, scope),
    at: cache?.stages.backup?.at ?? null,
    count: cache?.stages.backup?.count ?? null,
  }

  const lastSuccessAt =
    cache?.lastSuccessAt ??
    (latestDream?.status === 'completed' ? (latestDream.finishedAt ?? latestDream.startedAt) : null)

  const scopeCounts: Record<string, number> = {
    active: activeCount,
    pending: dreamHealth.pendingProposals,
    archived: scoped.archived,
    episodes: dreamHealth.pendingEpisodes,
  }

  return {
    connection,
    capture,
    dream,
    recall,
    backup,
    overdue,
    scopeCounts,
    lastSuccessAt,
    sentBytes: cache?.sentBytes ?? null,
    ...(outcome === undefined ? {} : { outcome }),
  }
}

/**
 * Compute scoped health diagnostics asynchronously, reading the discardable
 * health cache and Task 16 outcome cache when `cacheRoot` is supplied.
 * Corrupt or unreadable cache files degrade cleanly to `undefined` / `null`.
 */
export async function computeHealthForScope(input: ComputeHealthForScopeInput): Promise<Health> {
  let cache: HealthCacheEntry | undefined
  let outcome: Outcome | undefined

  if (input.cacheRoot !== undefined) {
    try {
      cache = await readHealthCache(input.cacheRoot, healthCacheScopeKey(input.scope))
    } catch {
      cache = undefined
    }
    const dreamId =
      input.latestDreamId ?? findLatestDreamInScope(input.store, input.scope)?.id ?? null
    if (dreamId !== null && dreamId.length > 0) {
      try {
        outcome = await readOutcome(input.cacheRoot, dreamScopeKeyOf(input.scope), dreamId)
      } catch {
        outcome = undefined
      }
    }
  }

  return buildMemoryHealth({
    ...input,
    cache,
    outcome,
  })
}
