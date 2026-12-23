import { describe, expect, it, vi } from 'vitest'
import { openService } from '../helpers/service.ts'
import { DreamScheduler } from '../../src/host/dream-scheduler.ts'
import { resolveMemoryConfig } from '../../src/host/config.ts'
import {
  captureSession,
  toolCall,
  toolResult,
  turnEnd,
  turnStart,
  userMessage,
} from '../helpers/capture-events.ts'

type Emitter = { emit(event: string, ...args: unknown[]): void }

describe('capture session events (integration)', () => {
  it('turns real session events into queued episodes', async () => {
    const host = await openService()
    const emit = (host.ctx as unknown as Emitter).emit.bind(host.ctx)
    const session = captureSession('s1', 'C:/ws/a')

    emit('session/event', session, turnStart(1, 1))
    emit('session/event', session, userMessage(2, 'run the build'))
    emit(
      'session/event',
      session,
      toolCall(3, { callId: 'c1', name: 'bash', arguments: '{"command":"pnpm build"}' }),
    )
    emit(
      'session/event',
      session,
      toolResult(4, { callId: 'c1', error: { name: 'bash', code: 'E_BUILD' }, isError: true }),
    )
    emit('session/event', session, turnEnd(5))
    await host.service.flush()

    expect(host.service.status().counts.queuedEpisodes).toBeGreaterThanOrEqual(1)
    await host.dispose()
  })

  it('captures nothing when autoCaptureEpisodes is false', async () => {
    const host = await openService({ config: { autoCaptureEpisodes: false } })
    const emit = (host.ctx as unknown as Emitter).emit.bind(host.ctx)
    const session = captureSession('s2', 'C:/ws/a')

    emit('session/event', session, turnStart(1, 1))
    emit('session/event', session, userMessage(2, 'remember this'))
    emit('session/event', session, turnEnd(3))
    await host.service.flush()

    expect(host.service.status().counts.queuedEpisodes).toBe(0)
    await host.dispose()
  })

  it('does not fabricate a queued episode when turn has no effective workspace and cancels/stops scheduler enqueue after turn/start or dispose', async () => {
    const host = await openService({ config: { autoCaptureEpisodes: true } })
    const emit = (host.ctx as unknown as Emitter).emit.bind(host.ctx)
    // Session without cwd cannot be replayed into a workspace store; must not fabricate success
    const unreplayable = captureSession('s-no-cwd', '')
    emit('session/event', unreplayable, turnStart(1, 1))
    emit('session/event', unreplayable, userMessage(2, 'unreplayable final turn'))
    emit('session/event', unreplayable, turnEnd(3))
    await host.service.flush()
    expect(host.service.status().counts.queuedEpisodes).toBe(0)
    await host.dispose()

    vi.useFakeTimers()
    try {
      const enqueue = vi.fn(async () => ({
        id: 'd-1' as never,
        trigger: 'auto' as const,
        scopeKey: 'ws-a',
        status: 'queued' as const,
        startedAt: '2026-12-19T00:00:00.000Z',
        provider: '',
        model: '',
        episodes: 0,
        committed: 0,
        pending: 0,
      }))
      const scheduler = new DreamScheduler({
        dreamer: {
          enqueue,
          flush: async () => undefined,
          status: () => [],
          cancel: async () => true,
        },
        config: resolveMemoryConfig({ autoDream: true, dreamIdleDelayMs: 500 }),
      })

      // A new turn cancels the pending debounce timer
      scheduler.onTurnEnd('ws-a', 'C:/ws/a')
      vi.advanceTimersByTime(300)
      scheduler.onTurnStart('ws-a')
      vi.advanceTimersByTime(500)
      expect(enqueue).not.toHaveBeenCalled()

      // After dispose(), further turn/end events must not enqueue anything
      scheduler.onTurnEnd('ws-a', 'C:/ws/a')
      await scheduler.dispose()
      scheduler.onTurnEnd('ws-a', 'C:/ws/a')
      vi.advanceTimersByTime(1000)
      expect(enqueue).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
