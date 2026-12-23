/**
 * Single-record optional background summary worker.
 *
 * Enforces Spec §5.3:
 * - Only single `'write'` / `'edit'` sources may dispatch remotely.
 * - Requires a verifiable fixed route, isolated context, and matching local consent.
 * - Serializes per profile and deduplicates identical revision keys.
 * - Re-checks consent before dispatch and before cache writeback.
 * - Cancels queued/in-flight work immediately on revocation.
 * - Single attempt with timeout and no automatic retries.
 * @module memloom/shared/summary-worker
 */
import { detectStrongSecret, redactText } from '../core/redact.ts'
import { summarize } from '../core/summary.ts'
import {
  DEFAULT_SUMMARY_EPOCH,
  putSummary,
  readSummaryEpoch,
  type SummaryKey,
} from './summary-cache.ts'
import {
  getActiveConsent,
  profileKeyForRoute,
  registerConsentRevokeListener,
  verifyRoute,
  type Route,
} from './summary-consent.ts'
import type { MemoryRecord } from './types.ts'

export type SummaryJobResult = 'local' | 'saved' | 'discarded'
export type SummaryJobSource = 'write' | 'edit' | 'import' | 'merge' | 'batch' | 'capture'

export interface SummaryDispatchPayload {
  readonly title: string
  readonly body: string
  readonly instruction: string
  readonly route: Route
  readonly signal: AbortSignal
}

export interface SummaryJobDeps {
  readonly root: string
  readonly record: MemoryRecord
  readonly source: SummaryJobSource
  readonly consentRoot?: string
  readonly isolatedContext?: boolean
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly dispatch?: (payload: SummaryDispatchPayload) => Promise<string | null | undefined>
  readonly isCurrentRecord?: () => Promise<boolean>
  readonly commitIfCurrent?: (save: () => Promise<boolean>) => Promise<boolean>
}

const FIXED_SUMMARY_INSTRUCTION =
  'Summarize the single redacted memory record into one concise sentence. Preserve all numbers, versions, conditions, and prohibitions verbatim. Output only the summary text.'
const DEFAULT_SUMMARY_TIMEOUT_MS = 10_000
const ALLOWED_REMOTE_SOURCES = new Set<SummaryJobSource>(['write', 'edit'])

interface ProfileQueueState {
  chain: Promise<void>
  seenKeys: Set<string>
  activeControllers: Set<AbortController>
  revokedEpoch: number
}

const profileQueues = new Map<string, ProfileQueueState>()

function getQueueState(profileKey: string): ProfileQueueState {
  let state = profileQueues.get(profileKey)
  if (state === undefined) {
    state = {
      chain: Promise.resolve(),
      seenKeys: new Set<string>(),
      activeControllers: new Set<AbortController>(),
      revokedEpoch: 0,
    }
    profileQueues.set(profileKey, state)
  }
  return state
}

function dedupeKeyFor(key: SummaryKey): string {
  return `${key.domain}::${key.scope}::${key.id}::${key.revision}::${key.hash}::${key.rules}::${key.epoch}`
}

registerConsentRevokeListener((profileKey) => {
  const state = profileQueues.get(profileKey)
  if (state === undefined) return
  state.revokedEpoch += 1
  state.seenKeys.clear()
  for (const controller of state.activeControllers) {
    controller.abort()
  }
  state.activeControllers.clear()
})

/**
 * Execute one optional background summary job for a single record revision.
 *
 * Returns:
 * - `'local'`: stayed on local extraction (no consent, batch source, unverifiable route, or dispatch timeout/failure).
 * - `'saved'`: validated model summary persisted to the revision-bound summary cache.
 * - `'discarded'`: skipped due to duplicate revision, revocation race, stale record, or epoch rotation.
 */
export async function runSummaryJob(
  key: SummaryKey,
  route: Route,
  deps?: SummaryJobDeps,
): Promise<SummaryJobResult> {
  if (deps === undefined || deps.dispatch === undefined) return 'local'
  if (!ALLOWED_REMOTE_SOURCES.has(deps.source)) return 'local'
  if (deps.isolatedContext !== true || deps.record.status !== 'active') return 'local'
  const input = deps.record.title + '\n' + deps.record.body
  if (
    detectStrongSecret(input) ||
    redactText(input) !== input ||
    /(?:[a-z]:[\\/]|\\\\|(?:^|\s)\/[^\s]+|\[REDACTED\])/i.test(input)
  )
    return 'local'

  const verified = verifyRoute(route)
  if (!verified.ok) return 'local'
  const normalizedRoute = verified.normalized

  const initialConsent = await getActiveConsent(normalizedRoute, {
    ...(deps.consentRoot !== undefined ? { consentRoot: deps.consentRoot } : {}),
  })
  if (initialConsent === undefined) return 'local'

  const profileKey = profileKeyForRoute(normalizedRoute)
  const state = getQueueState(profileKey)
  const dedupeKey = dedupeKeyFor(key)
  if (state.seenKeys.has(dedupeKey)) {
    return 'discarded'
  }
  state.seenKeys.add(dedupeKey)
  const enqueuedRevokedEpoch = state.revokedEpoch

  let resolveResult!: (value: SummaryJobResult) => void
  const resultPromise = new Promise<SummaryJobResult>((resolve) => {
    resolveResult = resolve
  })

  const runTask = async (): Promise<void> => {
    if (state.revokedEpoch !== enqueuedRevokedEpoch || deps.signal?.aborted) {
      state.seenKeys.delete(dedupeKey)
      resolveResult('discarded')
      return
    }

    if (deps.isCurrentRecord && !(await deps.isCurrentRecord())) {
      resolveResult('discarded')
      return
    }
    const consentBeforeDispatch = await getActiveConsent(normalizedRoute, {
      ...(deps.consentRoot !== undefined ? { consentRoot: deps.consentRoot } : {}),
    })
    if (
      consentBeforeDispatch === undefined ||
      consentBeforeDispatch.generation !== initialConsent.generation
    ) {
      state.seenKeys.delete(dedupeKey)
      resolveResult('discarded')
      return
    }

    const controller = new AbortController()
    state.activeControllers.add(controller)
    const onExternalAbort = (): void => controller.abort()
    deps.signal?.addEventListener('abort', onExternalAbort, { once: true })

    const timeoutMs = deps.timeoutMs ?? DEFAULT_SUMMARY_TIMEOUT_MS
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    let candidate: string | null | undefined
    try {
      const payload: SummaryDispatchPayload = {
        title: redactText(deps.record.title),
        body: redactText(deps.record.body),
        instruction: FIXED_SUMMARY_INSTRUCTION,
        route: normalizedRoute,
        signal: controller.signal,
      }
      candidate = await Promise.race([
        deps.dispatch!(payload),
        new Promise<null>((resolve) => {
          controller.signal.addEventListener('abort', () => resolve(null), { once: true })
        }),
      ])
    } catch {
      clearTimeout(timer)
      deps.signal?.removeEventListener('abort', onExternalAbort)
      state.activeControllers.delete(controller)
      if (state.revokedEpoch !== enqueuedRevokedEpoch) {
        state.seenKeys.delete(dedupeKey)
        resolveResult('discarded')
        return
      }
      if (timedOut) {
        state.seenKeys.delete(dedupeKey)
      }
      resolveResult('local')
      return
    } finally {
      clearTimeout(timer)
      deps.signal?.removeEventListener('abort', onExternalAbort)
      state.activeControllers.delete(controller)
    }

    if (timedOut) {
      resolveResult('local')
      return
    }
    if (state.revokedEpoch !== enqueuedRevokedEpoch || deps.signal?.aborted) {
      state.seenKeys.delete(dedupeKey)
      resolveResult('discarded')
      return
    }

    const consentBeforeWrite = await getActiveConsent(normalizedRoute, {
      ...(deps.consentRoot !== undefined ? { consentRoot: deps.consentRoot } : {}),
    })
    if (
      consentBeforeWrite === undefined ||
      consentBeforeWrite.generation !== initialConsent.generation
    ) {
      state.seenKeys.delete(dedupeKey)
      resolveResult('discarded')
      return
    }

    if (deps.isCurrentRecord !== undefined && !(await deps.isCurrentRecord())) {
      state.seenKeys.delete(dedupeKey)
      resolveResult('discarded')
      return
    }

    const currentEpoch = await readSummaryEpoch(deps.root, key.scope)
    if (currentEpoch !== DEFAULT_SUMMARY_EPOCH && key.epoch !== currentEpoch) {
      state.seenKeys.delete(dedupeKey)
      resolveResult('discarded')
      return
    }

    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      resolveResult('local')
      return
    }

    const normalized = candidate.replace(/\s+/g, ' ').trim()
    const validated = summarize(deps.record, candidate)
    if (validated.trim().length === 0) {
      resolveResult('discarded')
      return
    }
    if (validated !== normalized) {
      resolveResult('local')
      return
    }

    const commit = async () => {
      const active = await getActiveConsent(normalizedRoute, {
        ...(deps.consentRoot !== undefined ? { consentRoot: deps.consentRoot } : {}),
      })
      if (
        active?.generation !== initialConsent.generation ||
        state.revokedEpoch !== enqueuedRevokedEpoch ||
        deps.signal?.aborted
      )
        return false
      return putSummary(deps.root, key, validated)
    }
    const saved = await (deps.commitIfCurrent ? deps.commitIfCurrent(commit) : commit())
    resolveResult(saved ? 'saved' : 'discarded')
  }

  state.chain = state.chain.then(runTask, runTask).catch(() => resolveResult('local'))
  return resultPromise
}
