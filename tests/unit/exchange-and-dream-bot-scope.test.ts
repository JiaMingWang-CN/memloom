import { describe, expect, it } from 'vitest'
import { MemoryEngine } from '../../src/core/engine.ts'
import { exportMemories, importMemories, purgeAll } from '../../src/core/exchange.ts'
import { OperationError, OperationRunner } from '../../src/core/operations.ts'
import {
  MEMORY_DOMAIN_NAME,
  MEMORY_TABLE_SCHEMAS,
  type MemoryDomainHandle,
  type MemoryKvTable,
  type MemoryTableKeyMap,
  type MemoryTableName,
  type MemoryTableValueMap,
} from '../../src/core/storage-contract.ts'
import { MemoryStore } from '../../src/core/store.ts'

function createInMemoryDomain(): MemoryDomainHandle {
  const stores = new Map<MemoryTableName, Map<string, unknown>>([
    ['memories', new Map()],
    ['episodes', new Map()],
    ['dreams', new Map()],
    ['audit', new Map()],
    ['operations', new Map()],
    ['session_cursors', new Map()],
  ])
  return {
    name: MEMORY_DOMAIN_NAME,
    table<N extends MemoryTableName>(
      name: N,
    ): MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]> {
      const store = stores.get(name)!
      const schema = MEMORY_TABLE_SCHEMAS[name]
      return {
        get: (key) => store.get(key) as MemoryTableValueMap[N] | undefined,
        entries: () =>
          ([...store.entries()] as [MemoryTableKeyMap[N], MemoryTableValueMap[N]][])[
            Symbol.iterator
          ](),
        keys: () => ([...store.keys()] as MemoryTableKeyMap[N][])[Symbol.iterator](),
        get size() {
          return store.size
        },
        put: async (key, value) => {
          store.set(key, schema.parse(value))
        },
        delete: async (key) => store.delete(key),
        deleteMany: async (keys) => {
          let n = 0
          for (const k of keys) if (store.delete(k)) n += 1
          return n
        },
        update: async (key, fn) => {
          const cur = store.get(key)
          if (cur === undefined) throw new Error(`missing-key: ${key}`)
          const next = schema.parse(fn(structuredClone(cur as MemoryTableValueMap[N])))
          store.set(key, next)
          return structuredClone(next)
        },
      }
    },
    close: async () => undefined,
  }
}

describe('exchange bot scope and multi-scope dream routing', () => {
  it('exports and purges a single bot scope without touching global, workspace, or other bots', async () => {
    const domain = createInMemoryDomain()
    const ops = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    const writer = new MemoryEngine({ domain, bot: { key: 'writer', name: 'Writer' } })
    await ops.recover()
    await writer.recover()

    await ops.write({ type: 'profile', title: 'User bio', body: 'SRE' }, null)
    await ops.write({ type: 'lesson', title: 'Ops rule', body: 'Check logs' }, null)
    await ops.write(
      { type: 'wiki', title: 'Repo wiki', body: 'Monorepo layout' },
      { key: '/repo/a', root: '/repo/a' },
    )
    await writer.write({ type: 'lesson', title: 'Writer rule', body: 'Active voice' }, null)
    await ops.appendEpisode({
      sessionId: 's-ops',
      scopeKind: 'bot',
      workspaceKey: 'bot:ops',
      workspaceRoot: 'bot:ops',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Check alerts',
    })
    await ops.appendEpisode({
      sessionId: 's-ws',
      scopeKind: 'workspace',
      workspaceKey: '/repo/a',
      workspaceRoot: '/repo/a',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Fix build',
    })

    const exported = exportMemories(domain, { scope: { botKey: 'ops' } })
    expect(exported.memories.map((m) => m.title)).toEqual(['Ops rule'])
    expect(exported.episodes.map((e) => e.workspaceKey)).toEqual(['bot:ops'])

    const runner = new OperationRunner(domain)
    await expect(
      purgeAll(domain, runner, { scope: { botKey: 'ops' }, confirmText: 'PURGE wrong' }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN' })

    const purged = await purgeAll(domain, runner, {
      scope: { botKey: 'ops' },
      confirmText: 'PURGE bot:ops',
    })
    expect(purged.deleted).toBe(1)
    expect(purged.deletedEpisodes).toBe(1)

    const remainingTitles = [...domain.table('memories').entries()].map(([, r]) => r.title).sort()
    expect(remainingTitles).toEqual(['Repo wiki', 'User bio', 'Writer rule'])
    const remainingEpKeys = [...domain.table('episodes').entries()].map(([, e]) => e.workspaceKey)
    expect(remainingEpKeys).toEqual(['/repo/a'])
  })

  it.each(['duplicate', 'foreign'])(
    'rejects %s episode IDs before replacing any rows',
    async (conflict) => {
      const domain = createInMemoryDomain()
      const engine = new MemoryEngine({ domain })
      await engine.recover()
      for (const key of ['one', 'two']) {
        await engine.appendEpisode({
          sessionId: key,
          scopeKind: 'bot',
          workspaceKey: 'bot:' + key,
          workspaceRoot: 'bot:' + key,
          kind: 'turn',
          turn: 1,
          sourceSeqs: [1],
        })
      }
      const before = [...domain.table('episodes').entries()]
      expect(before).toHaveLength(2)
      const targetScope = { botKey: 'one' }
      const payload = engine.export({
        scope: conflict === 'foreign' ? { botKey: 'two' } : targetScope,
      })
      if (conflict === 'duplicate') payload.episodes.push(...payload.episodes)
      await expect(
        engine.import(payload, {
          mode: 'replace',
          confirm: true,
          targetScope,
          defaultBot: { key: 'one' },
        }),
      ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' })
      expect([...domain.table('episodes').entries()]).toEqual(before)
      expect(domain.table('operations').size).toBe(0)
    },
  )

  it('handles botMapping, defaultBot, unmapped DSH/AGY fallback, and legacy workspace+preference import', async () => {
    const srcDomain = createInMemoryDomain()
    const srcOps = new MemoryEngine({ domain: srcDomain, bot: { key: 'ops', name: 'Ops' } })
    await srcOps.recover()
    await srcOps.write({ type: 'lesson', title: 'Ops lesson', body: 'Check alerts' }, null)
    await srcOps.appendEpisode({
      sessionId: 's-1',
      scopeKind: 'bot',
      workspaceKey: 'bot:ops',
      workspaceRoot: 'bot:ops',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Ops turn',
    })
    // Legacy workspace+preference record
    await srcDomain.table('memories').put('legacy-ws-pref' as never, {
      id: 'legacy-ws-pref' as never,
      type: 'preference',
      scope: { kind: 'workspace', key: '/repo/a', root: '/repo/a' },
      origin: 'user',
      ownership: 'user',
      pinned: false,
      title: 'Legacy ws pref',
      body: 'Use spaces',
      tags: [],
      status: 'active',
      confidence: 1,
      importance: 0.7,
      contentRevision: 1,
      statsRevision: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      sourceRefs: [],
      sourceEpisodeIds: [],
      supersedes: [],
      matchCount: 0,
      useCount: 0,
      contentHash: 'legacy-hash',
    })
    const exported = exportMemories(srcDomain, { scope: 'all' })

    // 1. defaultBot remaps bot records/episodes when botMapping is omitted
    const dst1 = createInMemoryDomain()
    const runner1 = new OperationRunner(dst1)
    const store1 = new MemoryStore(dst1, runner1)
    await store1.initialize()
    const rep1 = await importMemories(store1, dst1, exported, {
      mode: 'merge',
      mapping: { '/repo/a': { key: '/repo/a', root: '/repo/a' } },
      defaultBot: { key: 'writer', name: 'Writer' },
    })
    expect(rep1.created).toBe(2)
    expect(rep1.episodesImported).toBe(1)
    expect(rep1.unmapped).toEqual([])
    const importedBotMem = [...dst1.table('memories').entries()]
      .map(([, r]) => r)
      .find((r) => r.title === 'Ops lesson')
    expect(importedBotMem?.scope).toEqual({ kind: 'bot', key: 'writer', name: 'Writer' })
    const importedBotEp = [...dst1.table('episodes').entries()][0]?.[1]
    expect(importedBotEp?.workspaceKey).toBe('bot:writer')
    expect(importedBotEp?.scopeKind).toBe('bot')

    // 2. Explicit botMapping takes precedence
    const dst2 = createInMemoryDomain()
    const runner2 = new OperationRunner(dst2)
    const store2 = new MemoryStore(dst2, runner2)
    await store2.initialize()
    const rep2 = await importMemories(store2, dst2, exported, {
      mode: 'merge',
      mapping: { '/repo/a': { key: '/repo/a', root: '/repo/a' } },
      botMapping: { ops: { key: 'alert', name: 'Alert' } },
    })
    expect(rep2.created).toBe(2)
    const mappedMem = [...dst2.table('memories').entries()]
      .map(([, r]) => r)
      .find((r) => r.title === 'Ops lesson')
    expect(mappedMem?.scope).toEqual({ kind: 'bot', key: 'alert', name: 'Alert' })

    // 3. No botMapping and no defaultBot (DSH/AGY): bot entries go to unmapped; merge skips, replace aborts
    const dst3 = createInMemoryDomain()
    const runner3 = new OperationRunner(dst3)
    const store3 = new MemoryStore(dst3, runner3)
    await store3.initialize()
    const rep3 = await importMemories(store3, dst3, exported, {
      mode: 'merge',
      mapping: { '/repo/a': { key: '/repo/a', root: '/repo/a' } },
    })
    expect(rep3.created).toBe(1) // legacy workspace+preference imported
    expect(rep3.unmapped.length).toBe(2) // 1 bot memory + 1 bot episode

    await expect(
      importMemories(store3, dst3, exported, {
        mode: 'replace',
        confirm: true,
        targetScope: 'all',
        mapping: { '/repo/a': { key: '/repo/a', root: '/repo/a' } },
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN' })
  })

  it('routes multi-scope dream proposals across processes and enforces bot/scope boundaries', async () => {
    const domain = createInMemoryDomain()
    const engineA = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    await engineA.recover()

    const botExisting = await engineA.write(
      { type: 'lesson', title: 'Old bot lesson', body: 'Old body' },
      null,
    )
    const ep = await engineA.appendEpisode({
      sessionId: 's-1',
      scopeKind: 'workspace',
      workspaceKey: '/repo/a',
      workspaceRoot: '/repo/a',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'I am a backend engineer. Remember repo uses pnpm and ops bot checks alerts.',
      assistantFinal: 'Noted.',
    })
    expect(ep).toBeDefined()

    const prepared = await engineA.prepareDream({
      scope: { kind: 'workspace', key: '/repo/a', root: '/repo/a' },
      allowedScopes: ['global', 'bot', 'workspace'],
    })

    // Cross-bot commit must fail with MEMORY_FORBIDDEN_SCOPE
    const engineOther = new MemoryEngine({ domain, bot: { key: 'other', name: 'Other' } })
    await engineOther.recover()
    await expect(
      engineOther.commitDream({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            scope: 'workspace',
            title: 'Repo rule',
            body: 'Use pnpm',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep!.id],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' } satisfies Partial<OperationError>)

    // Cross-scope supersedes (workspace proposal superseding a bot memory) must fail atomically
    const engineB = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    await engineB.recover()
    await expect(
      engineB.commitDream({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            scope: 'workspace',
            title: 'Bad supersede',
            body: 'Cross scope',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep!.id],
            supersedes: [botExisting.record.id],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })

    // Valid cross-process multi-scope commit routes each proposal to its target scope as pending
    const committed = await engineB.commitDream({
      dreamId: prepared.dreamId,
      memories: [
        {
          type: 'profile',
          scope: 'global',
          title: 'User role',
          body: 'Backend engineer',
          confidence: 0.95,
          importance: 0.9,
          sourceEpisodeIds: [ep!.id],
        },
        {
          type: 'lesson',
          scope: 'bot',
          title: 'Ops alert check',
          body: 'Always check alerts',
          confidence: 0.9,
          importance: 0.8,
          sourceEpisodeIds: [ep!.id],
        },
        {
          type: 'wiki',
          scope: 'workspace',
          title: 'Repo package manager',
          body: 'Repository uses pnpm',
          confidence: 0.9,
          importance: 0.8,
          sourceEpisodeIds: [ep!.id],
        },
      ],
    })
    expect(committed.createdIds).toHaveLength(3)
    const created = committed.createdIds.map((id) => domain.table('memories').get(id as never)!)
    expect(created.every((r) => r.status === 'pending')).toBe(true)
    expect(created.find((r) => r.title === 'User role')?.scope).toEqual({ kind: 'global' })
    expect(created.find((r) => r.title === 'Ops alert check')?.scope).toEqual({
      kind: 'bot',
      key: 'ops',
      name: 'Ops',
    })
    expect(created.find((r) => r.title === 'Repo package manager')?.scope).toEqual({
      kind: 'workspace',
      key: '/repo/a',
      root: '/repo/a',
    })

    // Tightened allowedScopes: ['global', 'bot'] rejects workspace proposal
    const epBot = await engineB.appendEpisode({
      sessionId: 's-2',
      scopeKind: 'bot',
      workspaceKey: 'bot:ops',
      workspaceRoot: 'bot:ops',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Ops chat',
    })
    const prepBot = await engineB.prepareDream({
      scope: { kind: 'bot', key: 'ops', name: 'Ops' },
      allowedScopes: ['global', 'bot'],
    })
    await expect(
      engineB.commitDream({
        dreamId: prepBot.dreamId,
        memories: [
          {
            type: 'lesson',
            scope: 'workspace',
            title: 'Disallowed ws',
            body: 'Should be rejected',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [epBot!.id],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })
  })

  it('emits outcome breakdown on commitDream and rejects profile outside global or lesson in global', async () => {
    const domain = createInMemoryDomain()
    const captured: Array<{ scope: string; runId: string; outcome: unknown }> = []
    const engine = new MemoryEngine({
      domain,
      bot: { key: 'ops', name: 'Ops' },
      onDreamOutcome: (scope, runId, outcome) => {
        captured.push({ scope, runId, outcome })
      },
    })
    await engine.recover()

    const existingPref = await engine.write(
      {
        type: 'preference',
        scope: 'global',
        title: 'Reply language',
        body: 'Always reply in Chinese.',
      },
      null,
    )
    const ep = await engine.appendEpisode({
      sessionId: 's-outcome',
      scopeKind: 'workspace',
      workspaceKey: '/repo/a',
      workspaceRoot: '/repo/a',
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Repo uses pnpm and I prefer English?',
    })

    const prepBad = await engine.prepareDream({
      scope: { kind: 'workspace', key: '/repo/a', root: '/repo/a' },
      allowedScopes: ['global', 'workspace'],
    })
    await expect(
      engine.commitDream({
        dreamId: prepBad.dreamId,
        memories: [
          {
            type: 'profile',
            scope: 'workspace',
            title: 'Bad profile routing',
            body: 'Must not be workspace',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep!.id],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })
    await expect(
      engine.commitDream({
        dreamId: prepBad.dreamId,
        memories: [
          {
            type: 'lesson',
            scope: 'global',
            title: 'Project constraint in global',
            body: 'Must not be global',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep!.id],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })

    const committed = await engine.commitDream({
      dreamId: prepBad.dreamId,
      memories: [
        {
          type: 'preference',
          scope: 'global',
          title: 'Reply language',
          body: 'Prefer English.',
          confidence: 0.7,
          importance: 0.5,
          sourceEpisodeIds: [ep!.id],
        },
      ],
    })
    // Conflicting model proposal must not overwrite the user-confirmed global preference.
    expect(domain.table('memories').get(existingPref.record.id)?.body).toBe(
      'Always reply in Chinese.',
    )
    expect(captured).toHaveLength(1)
    expect(captured[0]!.scope).toBe('/repo/a')
    expect(captured[0]!.runId).toBe(prepBad.dreamId)
    expect(captured[0]!.outcome).toEqual(committed.outcome)
  })
})
