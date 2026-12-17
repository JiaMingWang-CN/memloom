import { describe, expect, it } from 'vitest'
import { MemoryEngine } from '../../src/core/engine.ts'
import { OperationError } from '../../src/core/operations.ts'
import {
  MEMORY_DOMAIN_NAME,
  MEMORY_TABLE_SCHEMAS,
  type MemoryDomainHandle,
  type MemoryKvTable,
  type MemoryTableKeyMap,
  type MemoryTableName,
  type MemoryTableValueMap,
} from '../../src/core/storage-contract.ts'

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

describe('3x5 scope matrix, bot isolation, and profile type', () => {
  it('enforces 3x5 scope/type legality and preserves legacy workspace+preference compatibility', async () => {
    const domain = createInMemoryDomain()
    await domain.table('memories').put('legacy-ws-pref' as never, {
      id: 'legacy-ws-pref' as never,
      type: 'preference',
      scope: { kind: 'workspace', key: '/repo/a', root: '/repo/a' },
      origin: 'user',
      ownership: 'user',
      pinned: false,
      title: 'Legacy ws pref',
      body: 'Use tabs',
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
    const engine = new MemoryEngine({ domain, bot: { key: 'Ops', name: 'Ops' } })
    await engine.recover()

    // Legacy workspace+preference remains readable and updatable
    const legacy = engine.read('legacy-ws-pref', '/repo/a')
    expect(legacy.type).toBe('preference')
    const updatedLegacy = await engine.write(
      {
        id: 'legacy-ws-pref',
        type: 'preference',
        title: 'Legacy ws pref',
        body: 'Use 2 spaces',
        expectedContentRevision: legacy.contentRevision,
      },
      { key: '/repo/a', root: '/repo/a' },
    )
    expect(updatedLegacy.record.scope).toEqual({
      kind: 'workspace',
      key: '/repo/a',
      root: '/repo/a',
    })

    // Global rejects lesson/wiki/worklog; bot rejects profile; workspace rejects profile
    await expect(
      engine.write({ type: 'lesson', title: 'Bad global', body: 'x', scope: 'global' }, null),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' } satisfies Partial<OperationError>)
    await expect(
      engine.write({ type: 'profile', title: 'Bad bot', body: 'x', scope: 'bot' }, null),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })
    await expect(
      engine.write(
        { type: 'profile', title: 'Bad ws', body: 'x', scope: 'workspace' },
        { key: '/repo/a', root: '/repo/a' },
      ),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })

    // Default scope routing when bot is present
    const prof = await engine.write(
      { type: 'profile', title: 'User bio', body: 'Backend dev' },
      null,
    )
    const botPref = await engine.write(
      { type: 'preference', title: 'Bot tone', body: 'Concise' },
      { key: '/repo/a', root: '/repo/a' },
    )
    const botLesson = await engine.write(
      { type: 'lesson', title: 'Bot rule', body: 'Check alerts' },
      null,
    )
    const wsLesson = await engine.write(
      { type: 'lesson', title: 'Repo rule', body: 'Run pnpm' },
      { key: '/repo/a', root: '/repo/a' },
    )
    expect(prof.record.scope).toEqual({ kind: 'global' })
    expect(botPref.record.scope).toEqual({ kind: 'bot', key: 'ops', name: 'Ops' })
    expect(botLesson.record.scope).toEqual({ kind: 'bot', key: 'ops', name: 'Ops' })
    expect(wsLesson.record.scope).toEqual({ kind: 'workspace', key: '/repo/a', root: '/repo/a' })
  })

  it('isolates bot memories across bots while sharing global and workspace memories', async () => {
    const domain = createInMemoryDomain()
    const botA = new MemoryEngine({ domain, bot: { key: 'alpha', name: 'Alpha' } })
    const botB = new MemoryEngine({ domain, bot: { key: 'beta', name: 'Beta' } })
    await botA.recover()
    await botB.recover()

    const aBot = await botA.write(
      { type: 'wiki', title: 'Alpha domain', body: 'Internal alpha' },
      null,
    )
    await botA.write(
      { type: 'lesson', title: 'Shared repo', body: 'Shared lesson' },
      { key: '/repo/a', root: '/repo/a' },
    )
    await botA.write({ type: 'profile', title: 'Shared bio', body: 'Backend engineer' }, null)
    botB.syncSearchIndex()

    const bSearch = botB.search({ query: 'alpha shared', workspaceKey: '/repo/a', scope: 'auto' })
    expect(bSearch.results.map((r) => r.title).sort()).toEqual(['Shared bio', 'Shared repo'])
    expect(() => botB.read(aBot.record.id, '/repo/a')).toThrowError(OperationError)

    const aOnlyBot = botA.search({ query: 'alpha shared', workspaceKey: '/repo/a', scope: 'bot' })
    expect(aOnlyBot.results.map((r) => r.title)).toEqual(['Alpha domain'])
  })

  it('supports manageCreate/manageUpdate/listWorkspaces for bot scope and profile', async () => {
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain })
    await engine.recover()

    const prof = await engine.manageCreate({
      type: 'profile',
      title: 'Role',
      body: 'SRE',
    })
    expect(prof.scope).toEqual({ kind: 'global' })

    const botMem = await engine.manageCreate({
      type: 'lesson',
      title: 'Bot lesson',
      body: 'Always verify',
      scope: 'bot',
      botKey: 'Ops-Bot',
      botName: 'Ops Bot',
    })
    expect(botMem.scope).toEqual({ kind: 'bot', key: 'ops-bot', name: 'Ops Bot' })

    const workspaces = engine.listWorkspaces()
    expect(workspaces).toContainEqual(
      expect.objectContaining({
        key: 'bot:ops-bot',
        root: 'Ops Bot',
        scopeKind: 'bot',
        memoryCount: 1,
      }),
    )
  })
})
