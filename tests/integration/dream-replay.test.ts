import { describe, expect, it } from 'vitest'
import { MemoryDreamer } from '../../src/host/dreamer.ts'
import { resolveMemoryConfig } from '../../src/host/config.ts'
import { openStore } from '../helpers/runner.ts'
import { dreamJson, scriptedLlm } from '../helpers/dream-llm.ts'

describe('dream replay (integration)', () => {
  it('replays a fixed model answer into a pending proposal with a dream-commit audit', async () => {
    const { store, runner } = await openStore()
    const episode = await store.appendEpisode({
      sessionId: 'sess-1',
      workspaceKey: 'ws-a',
      workspaceRoot: 'C:/ws/a',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1, 2],
      prompt: 'typecheck then build',
      assistantFinal: 'ran both',
      outcome: 'completed',
      files: ['C:/ws/a/src/x.ts'],
    })
    if (episode === undefined) throw new Error('episode missing')

    const llm = scriptedLlm([dreamJson([episode.id])])
    const dreamer = new MemoryDreamer({
      store,
      runner,
      config: resolveMemoryConfig({}),
      llm,
    })
    const queued = await dreamer.enqueue({
      scopeKey: 'ws-a',
      scopeKind: 'workspace',
      scopeRoot: 'C:/ws/a',
      trigger: 'manual',
    })
    expect(queued.status).toBe('queued')
    await dreamer.flush()

    const pending = store.list({ workspaceKey: 'ws-a', status: 'pending' }).items
    expect(pending).toHaveLength(1)
    const record = pending[0]!
    expect(record.proposalKey).toBeTruthy()
    expect(record.sourceEpisodeIds).toContain(episode.id)
    const audits = store.auditList({ memoryId: record.id, limit: 10 })
    expect(
      audits.items.some((item) => item.action === 'dream-commit' && item.actor === 'dream'),
    ).toBe(true)
    expect(store.dreamList()[0]?.status).toBe('completed')
  })

  it('keeps organize proposals pending even when autoAcceptProposals is true and preserves active records on reject', async () => {
    const { store, runner } = await openStore()
    const scope = { kind: 'workspace' as const, key: 'ws-a', root: 'C:/ws/a' }
    const before = await store.create({
      type: 'lesson',
      title: 'Original rule',
      body: 'Always run tests before merging.',
      scope,
      origin: 'user',
      ownership: 'user',
      status: 'active',
    })

    const dreamer = new MemoryDreamer({
      store,
      runner,
      config: resolveMemoryConfig({ autoAcceptProposals: true }),
      llm: scriptedLlm([
        JSON.stringify({
          memories: [
            {
              type: 'lesson',
              title: 'Replacement rule',
              body: 'Always run typecheck and tests before merging.',
              confidence: 0.9,
              importance: 0.8,
              supersedes: [before.id],
            },
          ],
        }),
      ]),
    })
    const run = await dreamer.enqueue({
      scopeKey: 'ws-a',
      scopeKind: 'workspace',
      scopeRoot: 'C:/ws/a',
      trigger: 'organize',
    })
    await dreamer.flush()
    expect(store.getDream(run.id)?.status).toBe('completed')

    const pending = store.list({ workspaceKey: 'ws-a', status: 'pending' }).items
    expect(pending).toHaveLength(1)
    expect(store.get(before.id)?.status).toBe('active')

    await store.rejectProposal(pending[0]!.id)
    const activeAfterReject = store.get(before.id)
    expect(activeAfterReject).toEqual(before)
  })

  it('archives superseded active record when a replacement proposal is approved', async () => {
    const { store, runner } = await openStore()
    const scope = { kind: 'workspace' as const, key: 'ws-a', root: 'C:/ws/a' }
    const before = await store.create({
      type: 'lesson',
      title: 'Old rule',
      body: 'Use npm.',
      scope,
      origin: 'user',
      ownership: 'user',
      status: 'active',
    })

    const dreamer = new MemoryDreamer({
      store,
      runner,
      config: resolveMemoryConfig({ autoAcceptProposals: false }),
      llm: scriptedLlm([
        JSON.stringify({
          memories: [
            {
              type: 'lesson',
              title: 'New rule',
              body: 'Use pnpm.',
              confidence: 0.95,
              importance: 0.85,
              supersedes: [before.id],
            },
          ],
        }),
      ]),
    })
    await dreamer.enqueue({
      scopeKey: 'ws-a',
      scopeKind: 'workspace',
      scopeRoot: 'C:/ws/a',
      trigger: 'organize',
    })
    await dreamer.flush()

    const pending = store.list({ workspaceKey: 'ws-a', status: 'pending' }).items
    expect(pending).toHaveLength(1)
    const accepted = await store.acceptProposal(pending[0]!.id)
    expect(accepted.status).toBe('active')
    expect(store.get(before.id)?.status).toBe('archived')
  })
})
