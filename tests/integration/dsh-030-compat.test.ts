import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { openService } from '../helpers/service.ts'

const workspace = { key: 'c:/ws/a', root: 'C:/ws/a' }
const session = { id: 'session-1', header: { cwd: workspace.root } }

describe('DSH v0.3.0-rc.4 host compatibility', () => {
  it.each([
    {
      name: 'prefers the current agent model',
      current: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      expected: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    },
    {
      name: 'falls back to session projections when the agent model is absent',
      current: undefined,
      expected: { provider: 'openai', model: 'gpt-5-mini' },
    },
  ])('$name', async ({ current, expected }) => {
    const stream = vi.fn(async function* (_options: GenerateOptions): AsyncGenerator<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: '{"memories":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    const getProjections = vi.fn(() => ({
      values: { modelSelection: { lastUsed: { provider: 'openai', model: 'gpt-5-mini' } } },
    }))
    const host = await openService({
      config: { dreamModelMode: 'follow-session' },
      llm: { stream },
    })
    try {
      host.ctx.provide('sessionProjections', { getProjections })
      await host.service.write({ type: 'lesson', title: 'Seed', body: 'Seed body' }, workspace)
      const agent =
        current === undefined ? { session } : { session, model: { current: () => current } }
      await host.service.enqueueDream({ scope: 'workspace', workspace, agent, trigger: 'organize' })
      await host.service.flush()

      expect(stream).toHaveBeenCalledWith(expect.objectContaining(expected))
      if (current === undefined)
        expect(getProjections).toHaveBeenCalledWith(session, ['modelSelection'])
      else expect(getProjections).not.toHaveBeenCalled()
    } finally {
      await host.dispose()
    }
  })

  it('commits a memory even when a listener throws and logs a warning', async () => {
    const host = await openService()
    const log = vi.fn()
    const stopLogging = host.ctx.logger.exporter({ export: log })
    const onChanged = host.ctx.on.bind(host.ctx) as (name: string, listener: () => void) => void
    try {
      onChanged('memory/changed', () => {
        throw new Error('listener boom')
      })
      const laterListener = vi.fn()
      onChanged('memory/changed', laterListener)

      const created = await host.service.create({
        type: 'profile',
        title: 'User profile',
        body: 'Prefers concise replies',
        scope: 'global',
      })

      expect(host.service.read(created.id, null)).toMatchObject({ title: 'User profile' })
      expect(laterListener).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'warn',
          args: [expect.stringContaining('memory/changed listener failed: AggregateError')],
        }),
      )
    } finally {
      await stopLogging()
      await host.dispose()
    }
  })
})
