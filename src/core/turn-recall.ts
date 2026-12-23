/**
 * Host-agnostic per-turn recall selection over durable visible state.
 *
 * Keeps stable baseline rules and still-valid visible entries intact across
 * topic switches, adds at most {@link RELATED_LIMIT} new BM25 hits per turn
 * (after scope/active/expiry filtering and top-20 cap), and skips ordinary
 * queries for blank or pure-acknowledgement messages.
 * @module memloom/core/turn-recall
 */
import type { MemoryRecord, MemoryType } from '../shared/types.ts'
import type { VisibleEntry } from './index-protocol.ts'
import {
  DEFAULT_INDEX_MAX_BYTES,
  HIGH_LESSON_LIMIT,
  HIGH_PREFERENCE_LIMIT,
  HIGH_PROFILE_LIMIT,
  RECENT_TURN_LIMIT,
  RELATED_LIMIT,
  baselineIdOf,
  byPreference,
  dropLowestPriorityEntry,
  entryOf,
  isCurrentWorkspace,
  renderBaseline,
  selectRecentWorklogs,
  type ComposeMemoryIndexInput,
  type IndexEntry,
  type MemoryIndexSnapshot,
} from './indexing.ts'

/** Index recall mode controlling per-turn topic recall versus legacy baseline-only mode. */
export type RecallMode = 'turn' | 'baseline'

/** Input accepted by {@link selectTurn}. */
export interface SelectTurnInput extends ComposeMemoryIndexInput {
  botKey: string | null
  visible: ReadonlyMap<string, VisibleEntry>
  progress: boolean
}

const PURE_ACK_SET = new Set([
  'ok',
  'okay',
  'k',
  'kk',
  'yes',
  'yep',
  'yeah',
  'sure',
  'fine',
  'good',
  'great',
  'nice',
  'cool',
  'thanks',
  'thank you',
  'thx',
  'ty',
  'got it',
  'understood',
  'noted',
  'continue',
  'proceed',
  'go ahead',
  'lgtm',
  '好的',
  '好',
  '好啊',
  '好滴',
  '行',
  '可以',
  '收到',
  '明白',
  '明白了',
  '知道了',
  '了解',
  '嗯',
  '嗯嗯',
  '哦',
  '谢谢',
  '感谢',
  '多谢',
  '确认',
  '没问题',
  '继续',
  '同意',
  '可以的',
])

const PROGRESS_PATTERNS: readonly RegExp[] = [
  /进度|进展|复盘|回顾|总结.*工作|做到哪|上次|之前做到|继续任务|接着做|工作日志/i,
  /\b(progress|status|recap|resume|where did we leave|last session|worklog|what did we do|continue the task)\b/i,
]

const NON_WORKLOG_TYPES: MemoryType[] = ['profile', 'preference', 'lesson', 'wiki']
const PROGRESS_SEARCH_TYPES: MemoryType[] = ['profile', 'preference', 'lesson', 'wiki', 'worklog']
const SEARCH_CANDIDATE_CAP = 20

/**
 * Whether user input is blank or a pure acknowledgement with no technical query.
 * Short technical terms and error codes (e.g. `404`, `npm`, `ECONNRESET`, `layout`)
 * return `false`.
 */
export function isPureAcknowledgement(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (normalized === '') return true
  return PURE_ACK_SET.has(normalized)
}

/** Whether user input explicitly asks about progress, resuming a task, or a recap. */
export function isProgressQuery(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return false
  return PROGRESS_PATTERNS.some((pattern) => pattern.test(trimmed))
}

function isRecordAllowedInScope(
  record: MemoryRecord,
  workspaceKey: string | null,
  botKey: string | null,
  nowMs: number,
): boolean {
  if (record.status !== 'active') return false
  if (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= nowMs) return false
  if (record.scope.kind === 'global') return true
  if (record.scope.kind === 'bot') return botKey !== null && record.scope.key === botKey
  return workspaceKey !== null && record.scope.key === workspaceKey
}

function searchRelatedCandidates(input: {
  service: ComposeMemoryIndexInput['service']
  workspaceKey: string | null
  botKey: string | null
  query: string
  progress: boolean
  nowMs: number
  activeById: ReadonlyMap<string, MemoryRecord>
}): MemoryRecord[] {
  const types = input.progress ? PROGRESS_SEARCH_TYPES : NON_WORKLOG_TYPES
  const hits = input.service.search({
    query: input.query,
    workspaceKey: input.workspaceKey,
    ...(input.botKey === null ? {} : { botKey: input.botKey }),
    types,
    limit: SEARCH_CANDIDATE_CAP,
  })
  const results: MemoryRecord[] = []
  for (const hit of hits.results.slice(0, SEARCH_CANDIDATE_CAP)) {
    if (!input.activeById.has(hit.id)) continue
    let record: MemoryRecord
    try {
      record = input.service.read(hit.id, input.workspaceKey, input.botKey)
    } catch {
      continue
    }
    if (!isRecordAllowedInScope(record, input.workspaceKey, input.botKey, input.nowMs)) continue
    if (record.type === 'worklog' && !input.progress) continue
    results.push(record)
  }
  return results
}

/**
 * Return the memory ids directly matched by the current turn query (up to
 * {@link RELATED_LIMIT} new/changed entries that are not already identically visible).
 */
export function turnMatchedIds(input: {
  service: ComposeMemoryIndexInput['service']
  workspaceKey: string | null
  botKey: string | null
  queryText: string
  progress: boolean
  visible: ReadonlyMap<string, VisibleEntry>
  now?: () => Date
}): Set<string> {
  const query = input.queryText.trim()
  if (query === '' || isPureAcknowledgement(query)) return new Set()
  const nowMs = (input.now ?? (() => new Date()))().getTime()
  const active = input.service
    .activeInScope(input.workspaceKey, input.botKey)
    .filter((record) => isRecordAllowedInScope(record, input.workspaceKey, input.botKey, nowMs))
  const activeById = new Map<string, MemoryRecord>(active.map((record) => [record.id, record]))
  const candidates = searchRelatedCandidates({
    service: input.service,
    workspaceKey: input.workspaceKey,
    botKey: input.botKey,
    query,
    progress: input.progress,
    nowMs,
    activeById,
  })
  const matched = new Set<string>()
  for (const record of candidates) {
    if (matched.size >= RELATED_LIMIT) break
    const candidate = entryOf(record, 50)
    const seen = input.visible.get(candidate.memoryId)
    if (
      seen !== undefined &&
      seen.contentRevision === candidate.contentRevision &&
      seen.digest === candidate.digest
    ) {
      continue
    }
    matched.add(candidate.memoryId)
  }
  return matched
}

/**
 * Select the target memory-index snapshot for one turn.
 *
 * When `visible` is non-empty, still-valid visible entries are retained so a
 * topic change never invalidates valid facts. Only deleted, archived, expired,
 * or out-of-scope entries drop out (producing urgent removals), while changed
 * revisions/digests replace in place. Up to {@link RELATED_LIMIT} newly matched
 * BM25 hits are added per turn using the real SearchIndex order.
 */
export function selectTurn(input: SelectTurnInput): MemoryIndexSnapshot {
  const indexMaxBytes = input.indexMaxBytes ?? DEFAULT_INDEX_MAX_BYTES
  const now = input.now ?? (() => new Date())
  const workspaceKey = input.workspaceKey
  const botKey = input.botKey
  const scopeKey = workspaceKey ?? ''
  const baselineId = baselineIdOf(scopeKey, indexMaxBytes)
  const nowMs = now().getTime()

  // Filter strictly by scope, active status, and expiry before sorting/capping.
  const active = input.service
    .activeInScope(workspaceKey, botKey)
    .filter((record) => isRecordAllowedInScope(record, workspaceKey, botKey, nowMs))
  const activeById = new Map<string, MemoryRecord>(active.map((record) => [record.id, record]))

  const chosen = new Map<string, IndexEntry>()

  // 1. Retain every still-valid entry from the visible state.
  for (const [memoryId] of input.visible) {
    const record = activeById.get(memoryId)
    if (record === undefined) continue
    chosen.set(record.id, entryOf(record, 40, input.summaries))
  }

  // 2. Stable baseline rules.
  const profiles = active
    .filter((record) => record.scope.kind === 'global' && record.type === 'profile')
    .sort(byPreference)
    .slice(0, HIGH_PROFILE_LIMIT)
  for (const record of profiles) chosen.set(record.id, entryOf(record, 105, input.summaries))

  const preferences = active
    .filter((record) => record.scope.kind === 'global' && record.type === 'preference')
    .sort(byPreference)
    .slice(0, HIGH_PREFERENCE_LIMIT)
  for (const record of preferences) {
    if (!chosen.has(record.id)) chosen.set(record.id, entryOf(record, 100, input.summaries))
    else if (chosen.get(record.id)!.priority < 100)
      chosen.set(record.id, entryOf(record, 100, input.summaries))
  }

  const lessons = active
    .filter(
      (record) =>
        record.scope.kind === 'workspace' &&
        record.type === 'lesson' &&
        (record.pinned || record.importance >= 0.8),
    )
    .sort(byPreference)
    .slice(0, HIGH_LESSON_LIMIT)
  for (const record of lessons) {
    if (!chosen.has(record.id)) chosen.set(record.id, entryOf(record, 95, input.summaries))
    else if (chosen.get(record.id)!.priority < 95)
      chosen.set(record.id, entryOf(record, 95, input.summaries))
  }

  // 3. Per-turn BM25 candidates (up to RELATED_LIMIT new hits).
  const query = input.queryText.trim()
  if (query !== '' && !isPureAcknowledgement(query)) {
    const candidates = searchRelatedCandidates({
      service: input.service,
      workspaceKey,
      botKey,
      query,
      progress: input.progress,
      nowMs,
      activeById,
    })
    let added = 0
    for (const record of candidates) {
      if (added >= RELATED_LIMIT) break
      const existing = chosen.get(record.id)
      const entry = entryOf(record, 50, input.summaries)
      if (existing !== undefined) {
        continue
      }
      const seen = input.visible.get(record.id)
      chosen.set(record.id, entry)
      if (
        seen === undefined ||
        seen.contentRevision !== entry.contentRevision ||
        seen.digest !== entry.digest
      ) {
        added += 1
      }
    }
  }

  // 4. Recent worklogs at the tail of the baseline (reusing daily-over-turn dedupe & greeting filter).
  const recent = selectRecentWorklogs(
    active.filter((record) => isCurrentWorkspace(record, workspaceKey)),
    nowMs,
    RECENT_TURN_LIMIT,
  )
  for (const record of recent) {
    if (!chosen.has(record.id)) chosen.set(record.id, entryOf(record, 30, input.summaries))
  }

  let entries = [...chosen.values()]
  const snapshot: MemoryIndexSnapshot = { baselineId, scopeKey, entries }

  // Only crop to baseline byte budget when establishing a fresh snapshot;
  // incremental turns rely on planIndexRefresh/fitReset so still-valid visible
  // entries are never falsely emitted as removals.
  if (input.visible.size === 0) {
    while (
      entries.length > 0 &&
      Buffer.byteLength(renderBaseline(snapshot), 'utf8') > indexMaxBytes
    ) {
      entries = dropLowestPriorityEntry(entries)
      snapshot.entries = entries
    }
  }

  return snapshot
}
