import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MEMORY_TABLE_SCHEMAS } from '../../src/core/storage-contract.ts'
import { MemoryDreamer } from '../../src/host/dreamer.ts'
import { resolveMemoryConfig } from '../../src/host/config.ts'
import { computeProposalKey } from '../../src/host/proposal.ts'
import {
  DREAM_OUTCOME_CACHE_DIRNAME,
  readOutcome,
  writeOutcomeSafe,
} from '../../src/shared/dream-outcomes.ts'
import { openStore } from '../helpers/runner.ts'
import { scriptedLlm } from '../helpers/dream-llm.ts'
import { openService } from '../helpers/service.ts'

const scope = { kind: 'workspace' as const, key: 'ws-a', root: 'C:/ws/a' }

type Store = Awaited<ReturnType<typeof openStore>>['store']

async function addEpisode(store: Store, turn: number) {
  const episode = await store.appendEpisode({
    sessionId: 's1',
    workspaceKey: 'ws-a',
    workspaceRoot: 'C:/ws/a',
    kind: 'turn',
    turn,
    sourceSeqs: [turn],
    prompt: 'work',
    outcome: 'completed',
    files: [],
  })
  if (episode === undefined) throw new Error('episode missing')
  return episode
}

async function runDream(
  store: Store,
  runner: Awaited<ReturnType<typeof openStore>>['runner'],
  response: string,
) {
  const dreamer = new MemoryDreamer({
    store,
    runner,
    config: resolveMemoryConfig({}),
    llm: scriptedLlm([response]),
  })
  await dreamer.enqueue({
    scopeKey: 'ws-a',
    scopeKind: 'workspace',
    scopeRoot: 'C:/ws/a',
    trigger: 'manual',
  })
  await dreamer.flush()
}

describe('duplicate exact', () => {
  it('does not create a second record for an existing proposalKey and marks the episode processed', async () => {
    const { store, runner } = await openStore()
    const episode = await addEpisode(store, 1)
    const key = computeProposalKey({
      type: 'lesson',
      scope,
      title: 'Shared title',
      body: 'Shared body',
      confidence: 0.8,
      importance: 0.5,
      sourceEpisodeIds: [episode.id],
    })
    await store.create({
      type: 'lesson',
      title: 'Seeded',
      body: 'seeded body',
      scope,
      origin: 'dream',
      ownership: 'derived',
      status: 'pending',
      proposalKey: key,
      sourceEpisodeIds: [episode.id],
    })
    await runDream(
      store,
      runner,
      JSON.stringify({
        memories: [
          {
            type: 'lesson',
            title: 'Shared title',
            body: 'Shared body',
            confidence: 0.8,
            importance: 0.5,
            sourceEpisodeIds: [episode.id],
          },
        ],
      }),
    )
    expect(store.list({ workspaceKey: 'ws-a', status: 'pending' }).items).toHaveLength(1)
    expect(store.getEpisode(episode.id)?.status).toBe('processed')
  })
})

describe('duplicate semantic pending', () => {
  it('updates the existing pending instead of creating a new one', async () => {
    const { store, runner } = await openStore()
    const episode = await addEpisode(store, 1)
    const seeded = await store.create({
      type: 'lesson',
      title: 'Same title',
      body: 'old body',
      scope,
      origin: 'dream',
      ownership: 'derived',
      status: 'pending',
      proposalKey: 'seed',
      sourceEpisodeIds: [episode.id],
    })
    await runDream(
      store,
      runner,
      JSON.stringify({
        memories: [
          {
            type: 'lesson',
            title: 'Same title',
            body: 'new body',
            confidence: 0.9,
            importance: 0.7,
            sourceEpisodeIds: [episode.id],
          },
        ],
      }),
    )
    const pending = store.list({ workspaceKey: 'ws-a', status: 'pending' }).items
    expect(pending).toHaveLength(1)
    const updated = store.get(seeded.id)
    expect(updated?.body).toBe('new body')
    expect(updated?.contentRevision).toBe(2)
  })
})

describe('duplicate semantic active', () => {
  it('skips an active duplicate without changing it', async () => {
    const { store, runner } = await openStore()
    const episode = await addEpisode(store, 1)
    const seeded = await store.create({
      type: 'lesson',
      title: 'Same title',
      body: 'active body',
      scope,
      origin: 'dream',
      ownership: 'derived',
      status: 'active',
      proposalKey: 'seed',
      sourceEpisodeIds: [episode.id],
    })
    await runDream(
      store,
      runner,
      JSON.stringify({
        memories: [
          {
            type: 'lesson',
            title: 'Same title',
            body: 'new body',
            confidence: 0.9,
            importance: 0.7,
            sourceEpisodeIds: [episode.id],
          },
        ],
      }),
    )
    expect(store.list({ workspaceKey: 'ws-a', status: 'pending' }).items).toHaveLength(0)
    expect(store.get(seeded.id)?.body).toBe('active body')
    expect(store.getEpisode(episode.id)?.status).toBe('processed')
  })
})

describe('duplicate body merge', () => {
  it('merges a near-identical body into the existing pending proposal', async () => {
    const { store, runner } = await openStore()
    const episode = await addEpisode(store, 1)
    const seeded = await store.create({
      type: 'lesson',
      title: 'Older wording',
      body: 'run typecheck before build to avoid broken builds',
      scope,
      origin: 'dream',
      ownership: 'derived',
      status: 'pending',
      proposalKey: 'seed',
      sourceEpisodeIds: [episode.id],
    })
    await runDream(
      store,
      runner,
      JSON.stringify({
        memories: [
          {
            type: 'lesson',
            title: 'Newer wording',
            body: 'run typecheck before build to avoid broken builds',
            confidence: 0.9,
            importance: 0.7,
            sourceEpisodeIds: [episode.id],
          },
        ],
      }),
    )
    const pending = store.list({ workspaceKey: 'ws-a', status: 'pending' }).items
    expect(pending).toHaveLength(1)
    expect(store.get(seeded.id)?.title).toBe('Newer wording')
  })
})

describe('proposal no user key', () => {
  it('leaves proposalKey empty for an explicit user write', async () => {
    const host = await openService()
    const result = await host.service.write(
      { type: 'lesson', title: 'User fact', body: 'body' },
      { key: 'ws-a', root: 'C:/ws/a' },
    )
    expect(result.record.proposalKey).toBeUndefined()
    await host.dispose()
  })
})

describe('完成但没有新建不能一律报失败', () => {
  it('distinguishes empty, duplicate, and updated outcomes and stays valid after deleting cache', async () => {
    const cacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-outcomes-'))
    try {
      const { store, domain, runner } = await openStore()
      const epEmpty = await addEpisode(store, 1)
      const dreamerEmpty = new MemoryDreamer({
        store,
        runner,
        config: resolveMemoryConfig({}),
        llm: scriptedLlm([JSON.stringify({ memories: [] })]),
        onDreamOutcome: (s, runId, outcome) => writeOutcomeSafe(cacheRoot, s, runId, outcome),
      })
      const emptyRun = await dreamerEmpty.enqueue({
        scopeKey: 'ws-a',
        scopeKind: 'workspace',
        scopeRoot: 'C:/ws/a',
        trigger: 'manual',
      })
      await dreamerEmpty.flush()
      expect(store.getDream(emptyRun.id)?.status).toBe('completed')
      const emptyOutcome = await readOutcome(cacheRoot, 'ws-a', emptyRun.id)
      expect(emptyOutcome).toEqual({
        created: 0,
        updated: 0,
        duplicates: 0,
        unused: 1,
        empty: true,
        pending: 0,
        activated: 0,
      })
      expect(store.getEpisode(epEmpty.id)?.status).toBe('skipped')

      const epDup = await addEpisode(store, 2)
      const dupKey = computeProposalKey({
        type: 'lesson',
        scope,
        title: 'Shared outcome title',
        body: 'Shared outcome body',
        confidence: 0.8,
        importance: 0.5,
        sourceEpisodeIds: [epDup.id],
      })
      await store.create({
        type: 'lesson',
        title: 'Seeded',
        body: 'seeded body',
        scope,
        origin: 'dream',
        ownership: 'derived',
        status: 'pending',
        proposalKey: dupKey,
        sourceEpisodeIds: [epDup.id],
      })
      const dreamerDup = new MemoryDreamer({
        store,
        runner,
        config: resolveMemoryConfig({}),
        llm: scriptedLlm([
          JSON.stringify({
            memories: [
              {
                type: 'lesson',
                title: 'Shared outcome title',
                body: 'Shared outcome body',
                confidence: 0.8,
                importance: 0.5,
                sourceEpisodeIds: [epDup.id],
              },
            ],
          }),
        ]),
        onDreamOutcome: (s, runId, outcome) => writeOutcomeSafe(cacheRoot, s, runId, outcome),
      })
      const dupRun = await dreamerDup.enqueue({
        scopeKey: 'ws-a',
        scopeKind: 'workspace',
        scopeRoot: 'C:/ws/a',
        trigger: 'manual',
      })
      await dreamerDup.flush()
      const duplicate = await readOutcome(cacheRoot, 'ws-a', dupRun.id)
      expect(duplicate).toBeDefined()
      expect(duplicate!.created).toBe(0)
      expect(duplicate!.duplicates).toBe(1)
      expect(duplicate!.empty).toBe(false)

      const epUpd = await addEpisode(store, 3)
      await store.create({
        type: 'lesson',
        title: 'Updatable pending',
        body: 'old pending body',
        scope,
        origin: 'dream',
        ownership: 'derived',
        status: 'pending',
        proposalKey: 'old-key',
        sourceEpisodeIds: [epUpd.id],
      })
      const dreamerUpd = new MemoryDreamer({
        store,
        runner,
        config: resolveMemoryConfig({}),
        llm: scriptedLlm([
          JSON.stringify({
            memories: [
              {
                type: 'lesson',
                title: 'Updatable pending',
                body: 'new pending body',
                confidence: 0.9,
                importance: 0.7,
                sourceEpisodeIds: [epUpd.id],
              },
            ],
          }),
        ]),
        onDreamOutcome: (s, runId, outcome) => writeOutcomeSafe(cacheRoot, s, runId, outcome),
      })
      const updRun = await dreamerUpd.enqueue({
        scopeKey: 'ws-a',
        scopeKind: 'workspace',
        scopeRoot: 'C:/ws/a',
        trigger: 'manual',
      })
      await dreamerUpd.flush()
      const updatedOutcome = await readOutcome(cacheRoot, 'ws-a', updRun.id)
      // Manual runs also re-claim the earlier skipped epEmpty, which remains unused here.
      expect(updatedOutcome).toEqual({
        created: 0,
        updated: 1,
        duplicates: 0,
        unused: 1,
        empty: false,
        pending: 1,
        activated: 0,
      })

      // Delete derived outcome cache directory and re-verify strict 0.5.0 table schemas.
      await fs.rm(path.join(cacheRoot, DREAM_OUTCOME_CACHE_DIRNAME), {
        recursive: true,
        force: true,
      })
      const afterCacheLoss = await readOutcome(cacheRoot, 'ws-a', updRun.id)
      expect(afterCacheLoss).toBeUndefined()

      for (const [, dream] of domain.table('dreams').entries()) {
        expect(() => MEMORY_TABLE_SCHEMAS.dreams.parse(dream)).not.toThrow()
        expect('outcome' in (dream as unknown as Record<string, unknown>)).toBe(false)
      }
      for (const [, record] of domain.table('memories').entries()) {
        expect(() => MEMORY_TABLE_SCHEMAS.memories.parse(record)).not.toThrow()
      }
    } finally {
      await fs.rm(cacheRoot, { recursive: true, force: true })
    }
  })
})
