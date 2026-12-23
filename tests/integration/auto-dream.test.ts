/**
 * Default-off automatic dreaming (plan 06, Task 3).
 *
 * OFF: a completed turn captures an episode but never calls the dreamer/LLM.
 * ON: the debounce fires an automatic dream that produces only `pending`
 * proposals; running it again does not duplicate the pending record.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryDreamer } from '../../src/host/dreamer.ts'
import { DreamScheduler } from '../../src/host/dream-scheduler.ts'
import { resolveMemoryConfig } from '../../src/host/config.ts'
import { openStore } from '../helpers/runner.ts'
import { openService } from '../helpers/service.ts'
import { DreamId, EpisodeId, type DreamRun, type EpisodeRecord } from '../../src/shared/types.ts'
import { dreamJson, scriptedLlm } from '../helpers/dream-llm.ts'
import {
  captureSession,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
  userMessage,
} from '../helpers/capture-events.ts'

type Emitter = (event: string, ...args: unknown[]) => void

/** Emit one failed turn whose tool failure capture records as an episode. */
function emitCapturedTurn(emit: Emitter, base = 1): void {
  const session = captureSession('s1', 'C:/ws/a')
  emit('session/event', session, turnStart(base, 1))
  emit('session/event', session, userMessage(base + 1, 'run the build'))
  emit(
    'session/event',
    session,
    toolCall(base + 2, { callId: `c${base}`, name: 'bash', arguments: '{"command":"pnpm build"}' }),
  )
  emit(
    'session/event',
    session,
    toolResult(base + 3, {
      callId: `c${base}`,
      error: { name: 'bash', code: 'E_BUILD' },
      isError: true,
    }),
  )
  emit('session/event', session, turnEnd(base + 4))
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('auto dream off', () => {
  it('captures an episode without ever calling the dreamer', async () => {
    const enqueue = vi.spyOn(MemoryDreamer.prototype, 'enqueue')
    const host = await openService({ config: { autoDream: false } })
    try {
      const emit: Emitter = (event, ...args) => {
        ;(host.ctx as unknown as { emit(e: string, ...a: unknown[]): void }).emit(event, ...args)
      }
      emitCapturedTurn(emit)
      await host.service.flush()
      expect(host.service.status().counts.queuedEpisodes).toBeGreaterThanOrEqual(1)
      expect(enqueue).not.toHaveBeenCalled()
      expect(host.service.dreamStatus()).toBeNull()
    } finally {
      await host.dispose()
    }
  })
})

describe('auto dream on', () => {
  it('fires one debounced dream that produces a pending proposal and never repeats it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-18T00:00:00.000Z'))
    const { store, runner } = await openStore()
    const episode = await store.appendEpisode({
      sessionId: 's1',
      workspaceKey: 'ws-a',
      workspaceRoot: 'C:/ws/a',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'run the build',
      outcome: 'completed',
      files: [],
    })
    if (episode === undefined) throw new Error('episode was not stored')
    const llm = scriptedLlm([dreamJson([episode.id]), dreamJson([episode.id])])
    const config = resolveMemoryConfig({ autoDream: true, dreamIdleDelayMs: 30_000 })
    const dreamer = new MemoryDreamer({ store, runner, config, llm })
    const scheduler = new DreamScheduler({ dreamer, config })

    // A turn ends: the debounce schedules one automatic dream.
    scheduler.onTurnEnd('ws-a', 'C:/ws/a')
    await vi.advanceTimersByTimeAsync(30_000)
    await dreamer.flush()

    expect(store.dreamList()[0]?.status).toBe('completed')
    const pending = store.list({ workspaceKey: 'ws-a', status: 'pending' }).items
    expect(pending).toHaveLength(1)
    expect(pending[0]?.ownership).toBe('derived')
    // Never auto-activates.
    expect(store.list({ workspaceKey: 'ws-a', status: 'active' }).items).toHaveLength(0)

    // A later automatic run must not duplicate the pending proposal.
    vi.setSystemTime(new Date('2026-11-18T00:10:00.000Z'))
    scheduler.onTurnEnd('ws-a', 'C:/ws/a')
    await vi.advanceTimersByTimeAsync(30_000)
    await dreamer.flush()
    expect(store.list({ workspaceKey: 'ws-a', status: 'pending' }).items).toHaveLength(1)

    await scheduler.dispose()
  })

  it('空闲检查不能占用下一批冷却', async () => {
    vi.useFakeTimers()
    const baseTime = new Date('2026-11-18T00:00:00.000Z')
    vi.setSystemTime(baseTime)
    const { domain, store, runner } = await openStore({ now: () => new Date() })
    const config = resolveMemoryConfig({
      autoDream: true,
      dreamIdleDelayMs: 30_000,
      autoDreamMinIntervalMs: 300_000,
      dreamLookbackDays: 7,
    })
    const llm = scriptedLlm([])
    const dreamer = new MemoryDreamer({ store, runner, config, llm, now: () => new Date() })
    const scheduler = new DreamScheduler({ dreamer, config, now: () => new Date() })

    try {
      // 1. Empty store: firing auto dream must not persist queued dream or planned operation.
      scheduler.onTurnEnd('ws-a', 'C:/ws/a')
      await vi.advanceTimersByTimeAsync(30_000)
      await dreamer.flush()

      const empty = {
        queued: store.dreamList().filter((run) => run.status === 'queued').length,
        planned: [...domain.table('operations').entries()].filter(
          ([, op]) => op.status === 'planned',
        ).length,
      }
      expect(empty.queued).toBe(0)
      expect(empty.planned).toBe(0)
      expect(store.dreamList()).toHaveLength(0)

      // 2. Only a 9-day-old episode (outside the 7-day window): still no dream, no op, no cooldown.
      const nineDaysAgo = new Date(baseTime.getTime() - 9 * 86_400_000).toISOString()
      await domain.table('episodes').put(EpisodeId('ep-old'), {
        id: EpisodeId('ep-old'),
        sessionId: 's-old',
        workspaceKey: 'ws-a',
        workspaceRoot: 'C:/ws/a',
        kind: 'turn',
        status: 'new',
        attempts: 0,
        turn: 1,
        sourceSeqs: [1],
        prompt: 'old turn',
        outcome: 'completed',
        files: [],
        createdAt: nineDaysAgo,
      } satisfies EpisodeRecord)

      vi.setSystemTime(new Date(baseTime.getTime() + 60_000))
      scheduler.onTurnEnd('ws-a', 'C:/ws/a')
      await vi.advanceTimersByTimeAsync(30_000)
      await dreamer.flush()
      expect(store.dreamList()).toHaveLength(0)
      expect(
        [...domain.table('operations').entries()].filter(([, op]) => op.status === 'planned'),
      ).toHaveLength(0)
      expect(llm.calls).toHaveLength(0)

      // 3. A fresh eligible episode arriving within the cooldown window runs immediately after debounce.
      const freshTime = new Date(baseTime.getTime() + 120_000)
      vi.setSystemTime(freshTime)
      const freshEp = await store.appendEpisode({
        sessionId: 's-fresh',
        workspaceKey: 'ws-a',
        workspaceRoot: 'C:/ws/a',
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'fresh turn',
        outcome: 'completed',
        files: [],
      })
      if (freshEp === undefined) throw new Error('fresh episode was not stored')
      const freshLlm = scriptedLlm([dreamJson([freshEp.id])])
      const freshDreamer = new MemoryDreamer({
        store,
        runner,
        config,
        llm: freshLlm,
        now: () => new Date(),
      })
      const freshScheduler = new DreamScheduler({
        dreamer: freshDreamer,
        config,
        now: () => new Date(),
      })

      freshScheduler.onTurnEnd('ws-a', 'C:/ws/a')
      await vi.advanceTimersByTimeAsync(30_000)
      await freshDreamer.flush()

      const next = store.dreamList()[0]!
      expect(next.status).toBe('completed')
      expect(next.episodes).toBe(1)
      expect(freshLlm.calls).toHaveLength(1)
      await freshScheduler.dispose()

      // 4. Queued auto dream whose candidates disappear before execution is cancelled without ops.
      const staleId = DreamId('dream-stale-queued')
      const staleRecord: DreamRun = {
        id: staleId,
        trigger: 'auto',
        scopeKey: 'ws-a',
        status: 'queued',
        startedAt: new Date().toISOString(),
        provider: '',
        model: '',
        episodes: 0,
        committed: 0,
        pending: 0,
      }
      await store.putDream(staleRecord)
      await dreamer.resumeQueued()
      await dreamer.flush()
      const stale = store.getDream(staleId)!
      expect(stale.status).toBe('cancelled')
      expect(
        [...domain.table('operations').entries()].filter(([, op]) => op.status === 'planned'),
      ).toHaveLength(0)

      // 5. Claimed episode followed by LLM failure preserves episodes=1 and activates cooldown.
      const failTime = new Date(freshTime.getTime() + 600_000)
      vi.setSystemTime(failTime)
      const failEp = await store.appendEpisode({
        sessionId: 's-fail',
        workspaceKey: 'ws-a',
        workspaceRoot: 'C:/ws/a',
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'will fail',
        outcome: 'completed',
        files: [],
      })
      if (failEp === undefined) throw new Error('fail episode was not stored')
      const failingLlm = {
        calls: [] as unknown[],
        stream() {
          this.calls.push(true)
          async function* generate() {
            throw new Error('rate limit 429')
            yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          }
          return generate()
        },
      }
      const failDreamer = new MemoryDreamer({
        store,
        runner,
        config,
        llm: failingLlm,
        now: () => new Date(),
      })
      const failScheduler = new DreamScheduler({
        dreamer: failDreamer,
        config,
        now: () => new Date(),
      })
      failScheduler.onTurnEnd('ws-a', 'C:/ws/a')
      await vi.advanceTimersByTimeAsync(30_000)
      await failDreamer.flush()

      const failedRun = store.dreamList().find((run) => run.status === 'failed')
      expect(failedRun?.episodes).toBe(1)
      expect(store.getEpisode(failEp.id)?.status).toBe('failed-retryable')

      // Within cooldown window after claim+failure, another fire must not enqueue.
      const countBefore = store.dreamList().length
      vi.setSystemTime(new Date(failTime.getTime() + 60_000))
      failScheduler.onTurnEnd('ws-a', 'C:/ws/a')
      await vi.advanceTimersByTimeAsync(30_000)
      await failDreamer.flush()
      expect(store.dreamList()).toHaveLength(countBefore)
      await failScheduler.dispose()
    } finally {
      await scheduler.dispose()
    }
  })
})
