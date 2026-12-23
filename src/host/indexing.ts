/**
 * DSH host adapter for durable memory index composition and rendering.
 * @module memloom/host/indexing
 */
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { MemoryIndexChange } from '../shared/types.ts'
import {
  baselineIdOf,
  composeMemoryIndex,
  DEFAULT_INDEX_MAX_BYTES,
  escapeInjection,
  fitReset,
  HIGH_LESSON_LIMIT,
  HIGH_PREFERENCE_LIMIT,
  INDEX_RULES_VERSION,
  indexDigest,
  PROTOCOL_VERSION,
  RECENT_TURN_LIMIT,
  RECENT_TURN_WINDOW_DAYS,
  RELATED_LIMIT,
  renderBaseline as coreRenderBaseline,
  renderDelta as coreRenderDelta,
  renderReset as coreRenderReset,
  SUMMARY_LENGTH,
  coversWorklog,
  summaryOf,
  summarize,
  type FitResetResult,
  type IndexEntry,
  type IndexGroup,
  type MemoryIndexSnapshot,
  type MemoryIndexSourceService,
} from '../core/indexing.ts'
import type { MemoryIndexMessage } from './index-types.ts'
import { workspaceIdentityOf } from './workspace.ts'
import type { VisibleEntry } from '../core/index-protocol.ts'
import {
  isProgressQuery,
  isPureAcknowledgement,
  selectTurn,
  turnMatchedIds,
} from '../core/turn-recall.ts'

export {
  baselineIdOf,
  DEFAULT_INDEX_MAX_BYTES,
  escapeInjection,
  fitReset,
  HIGH_LESSON_LIMIT,
  HIGH_PREFERENCE_LIMIT,
  INDEX_RULES_VERSION,
  indexDigest,
  PROTOCOL_VERSION,
  RECENT_TURN_LIMIT,
  RECENT_TURN_WINDOW_DAYS,
  RELATED_LIMIT,
  SUMMARY_LENGTH,
  coversWorklog,
  summaryOf,
  summarize,
  type FitResetResult,
  type IndexEntry,
  type IndexGroup,
  type MemoryIndexMessage,
  type MemoryIndexSnapshot,
  type MemoryIndexSourceService,
}

/** Options for {@link IndexComposer}. */
export interface IndexComposerOptions {
  ctx: Context
  service: MemoryIndexSourceService
  indexMaxBytes?: number
  now?: () => Date
}

/** Extract the first direct human prompt that should drive BM25 recall. */
export function firstUserQuery(messages: readonly UserMessage[]): string {
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    const text = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return ''
}

/** Extract direct human prompt text from the current approved message batch. */
export function currentUserQuery(messages: readonly UserMessage[]): string {
  const seenIds = new Set<string>()
  const parts: string[] = []
  for (const message of messages) {
    if (message.source.kind !== 'user') continue
    const id = (message as { id?: unknown }).id
    if (typeof id === 'string' && id.length > 0) {
      if (seenIds.has(id)) continue
      seenIds.add(id)
    }
    const text = message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text !== '') parts.push(text)
  }
  return parts.join('\n')
}

/** Render a complete baseline inside the fixed reminder frame. */
export function renderBaseline(snapshot: MemoryIndexSnapshot): string {
  return coreRenderBaseline(snapshot)
}

/** Render a full reset, listing the invalidated previous versions. */
export function renderReset(
  snapshot: MemoryIndexSnapshot,
  invalidations: readonly { memoryId: string; contentRevision: number }[] = [],
): string {
  return coreRenderReset(snapshot, undefined, invalidations)
}

/** Render a delta message from expected-snapshot entries and visible changes. */
export function renderDelta(
  snapshot: MemoryIndexSnapshot,
  changes: readonly MemoryIndexChange[],
): string {
  const byId = new Map(snapshot.entries.map((entry) => [entry.memoryId, entry]))
  return coreRenderDelta(changes, byId)
}

/**
 * Compose, render and budget the index for one agent request.
 */
export class IndexComposer {
  private readonly ctx: Context
  private readonly service: MemoryIndexSourceService & {
    loadIndexSummaries?(workspaceKey: string | null): Promise<ReadonlyMap<string, string>>
  }
  private readonly indexMaxBytes: number
  private readonly now: () => Date

  constructor(options: IndexComposerOptions) {
    this.ctx = options.ctx
    this.service = options.service
    this.indexMaxBytes = options.indexMaxBytes ?? DEFAULT_INDEX_MAX_BYTES
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Build an empty snapshot identity for the current workspace, used when a
   * reset must invalidate a previous baseline while the index is now empty.
   * @param agent - Calling agent, used to resolve the workspace scope.
   */
  async emptySnapshot(agent: unknown): Promise<MemoryIndexSnapshot> {
    const workspace = await workspaceIdentityOf(this.ctx, agent)
    const scopeKey = workspace?.key ?? ''
    return { baselineId: baselineIdOf(scopeKey, this.indexMaxBytes), scopeKey, entries: [] }
  }

  /**
   * Build the expected index snapshot for an agent and its claimed messages.
   * @param agent - Calling agent, used to resolve the workspace scope.
   * @param messages - Messages entering the proposed step.
   * @returns The snapshot, or `undefined` when the index is empty.
   */
  async composeIndex(
    agent: unknown,
    messages: readonly UserMessage[],
  ): Promise<MemoryIndexSnapshot | undefined> {
    const workspace = await workspaceIdentityOf(this.ctx, agent)
    const workspaceKey = workspace?.key ?? null
    const summaries = await this.service.loadIndexSummaries?.(workspaceKey)
    const snapshot = composeMemoryIndex({
      ...(summaries ? { summaries } : {}),
      service: this.service,
      workspaceKey,
      queryText: currentUserQuery(messages),
      indexMaxBytes: this.indexMaxBytes,
      now: this.now,
    })
    return snapshot.entries.length === 0 ? undefined : snapshot
  }

  /**
   * Build the target snapshot for one turn in `turn` recall mode.
   *
   * Returns both the snapshot and the set of newly matched query hit ids so the
   * injector can bypass refresh cooldown for new topic hits while deferring
   * unrelated library changes.
   */
  async composeTurnIndex(
    agent: unknown,
    messages: readonly UserMessage[],
    visible: ReadonlyMap<string, VisibleEntry>,
    options?: { includeBaselineUpdates?: boolean },
  ): Promise<{
    snapshot: MemoryIndexSnapshot | undefined
    matchedIds: Set<string>
    isAck: boolean
  }> {
    const workspace = await workspaceIdentityOf(this.ctx, agent)
    const workspaceKey = workspace?.key ?? null
    const summaries = await this.service.loadIndexSummaries?.(workspaceKey)
    const rawQuery = currentUserQuery(messages)
    const isAck = rawQuery === '' || isPureAcknowledgement(rawQuery)
    const queryText = isAck ? '' : rawQuery
    const progress = !isAck && isProgressQuery(rawQuery)
    const matchedIds = isAck
      ? new Set<string>()
      : turnMatchedIds({
          service: this.service,
          workspaceKey,
          botKey: null,
          queryText,
          progress,
          visible,
          now: this.now,
        })

    if (options?.includeBaselineUpdates === false && visible.size > 0) {
      // Preserve still-valid visible entries and add only this turn's matched hits.
      const full = selectTurn({
        ...(summaries ? { summaries } : {}),
        service: this.service,
        workspaceKey,
        botKey: null,
        queryText,
        indexMaxBytes: this.indexMaxBytes,
        now: this.now,
        visible,
        progress,
      })
      const entries = full.entries.filter(
        (entry) => visible.has(entry.memoryId) || matchedIds.has(entry.memoryId),
      )
      const snapshot: MemoryIndexSnapshot = {
        baselineId: full.baselineId,
        scopeKey: full.scopeKey,
        entries,
      }
      return { snapshot: snapshot.entries.length === 0 ? undefined : snapshot, matchedIds, isAck }
    }

    const snapshot = selectTurn({
      ...(summaries ? { summaries } : {}),
      service: this.service,
      workspaceKey,
      botKey: null,
      queryText,
      indexMaxBytes: this.indexMaxBytes,
      now: this.now,
      visible,
      progress,
    })
    return { snapshot: snapshot.entries.length === 0 ? undefined : snapshot, matchedIds, isAck }
  }
}
