import { describe, expect, it } from 'vitest'
import { MemoryEngine } from '../../src/core/engine.ts'
import { foldRawIndexSources, resetInvalidations } from '../../src/core/index-protocol.ts'
import {
  INDEX_RULES_VERSION,
  composeMemoryIndex,
  composeStaticMemoryIndex,
  composeWorkspaceMemoryIndex,
  renderBaseline,
  renderReset,
} from '../../src/core/indexing.ts'
import {
  MEMORY_DOMAIN_NAME,
  MEMORY_TABLE_SCHEMAS,
  type MemoryDomainHandle,
  type MemoryKvTable,
  type MemoryTableKeyMap,
  type MemoryTableName,
  type MemoryTableValueMap,
} from '../../src/core/storage-contract.ts'
import { MEMORY_INDEX_SOURCE_KIND, type MemoryIndexSource } from '../../src/shared/types.ts'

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

describe('profile index section and static/workspace split index modes', () => {
  it('renders global profile in ## 用户画像 before ## 全局偏好 and keeps profile highest priority under tight budget', async () => {
    expect(INDEX_RULES_VERSION).toBe(3)
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain })
    await engine.recover()

    await engine.write(
      {
        type: 'profile',
        title: 'User Identity',
        body: 'Principal backend engineer',
        importance: 0.9,
      },
      null,
    )
    await engine.write(
      {
        type: 'preference',
        title: 'Reply Language',
        body: 'Always reply in Chinese',
        scope: 'global',
        importance: 0.9,
      },
      null,
    )
    await engine.write(
      { type: 'lesson', title: 'Repo Rule', body: 'Run pnpm test before merge', importance: 0.9 },
      { key: '/repo/a', root: '/repo/a' },
    )

    const snap = composeMemoryIndex({
      service: engine,
      workspaceKey: '/repo/a',
      queryText: 'backend',
    })
    const rendered = renderBaseline(snap)
    const profileIdx = rendered.indexOf('## 用户画像')
    const prefIdx = rendered.indexOf('## 全局偏好')
    expect(profileIdx).toBeGreaterThan(-1)
    expect(prefIdx).toBeGreaterThan(profileIdx)

    // Under tight byte budget, profile (105) survives longer than preference (100) / lesson (95)
    const tight = composeMemoryIndex({
      service: engine,
      workspaceKey: '/repo/a',
      queryText: 'backend',
      indexMaxBytes: 340,
    })
    expect(tight.entries.some((e) => e.type === 'profile')).toBe(true)
    expect(tight.entries.length).toBeLessThan(3)
  })

  it('composeStaticMemoryIndex includes global profile/preference and bot memories but NEVER workspace memories', async () => {
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    await engine.recover()

    const prof = await engine.write({ type: 'profile', title: 'User Bio', body: 'SRE lead' }, null)
    const gPref = await engine.write(
      { type: 'preference', title: 'Global Pref', body: 'Concise', scope: 'global' },
      null,
    )
    const bLesson = await engine.write(
      {
        type: 'lesson',
        title: 'Bot Rule',
        body: 'Always check dashboards',
        scope: 'bot',
        importance: 0.9,
      },
      null,
    )
    const wsLesson = await engine.write(
      { type: 'lesson', title: 'Workspace Secret', body: 'Repo specific rule', importance: 0.95 },
      { key: '/repo/a', root: '/repo/a' },
    )

    const staticSnap = composeStaticMemoryIndex({
      service: engine,
      botKey: 'ops',
      queryText: 'dashboards repo',
    })
    const ids = staticSnap.entries.map((e) => e.memoryId)
    expect(ids).toContain(prof.record.id)
    expect(ids).toContain(gPref.record.id)
    expect(ids).toContain(bLesson.record.id)
    expect(ids).not.toContain(wsLesson.record.id)

    const text = renderBaseline(staticSnap)
    expect(text).toContain('## 用户画像')
    expect(text).toContain('## 全局偏好')
    expect(text).toContain('## 当前 Bot 记忆')
    expect(text).not.toContain('Workspace Secret')
  })

  it('composeWorkspaceMemoryIndex includes ONLY workspace memories and returns empty when workspaceKey is null', async () => {
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    await engine.recover()

    const prof = await engine.write({ type: 'profile', title: 'User Bio', body: 'SRE lead' }, null)
    const bLesson = await engine.write(
      { type: 'lesson', title: 'Bot Rule', body: 'Check alerts', scope: 'bot', importance: 0.9 },
      null,
    )
    const wsA = await engine.write(
      { type: 'lesson', title: 'Repo A Rule', body: 'Use pnpm', importance: 0.9 },
      { key: '/repo/a', root: '/repo/a' },
    )
    const wsB = await engine.write(
      { type: 'wiki', title: 'Repo B Wiki', body: 'Architecture of B', importance: 0.8 },
      { key: '/repo/b', root: '/repo/b' },
    )

    const snapA = composeWorkspaceMemoryIndex({
      service: engine,
      workspaceKey: '/repo/a',
      queryText: 'pnpm alerts',
    })
    expect(snapA.entries.map((e) => e.memoryId)).toEqual([wsA.record.id])
    expect(snapA.entries.map((e) => e.memoryId)).not.toContain(prof.record.id)
    expect(snapA.entries.map((e) => e.memoryId)).not.toContain(bLesson.record.id)
    expect(snapA.entries.map((e) => e.memoryId)).not.toContain(wsB.record.id)

    const snapNull = composeWorkspaceMemoryIndex({
      service: engine,
      workspaceKey: null,
      queryText: 'pnpm',
    })
    expect(snapNull.entries).toEqual([])
  })

  it('invalidates workspace A entries on A -> B and A -> null with exitedWorkspace notice', async () => {
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    await engine.recover()

    const wsA = await engine.write(
      { type: 'lesson', title: 'Repo A Rule', body: 'Use pnpm', importance: 0.9 },
      { key: '/repo/a', root: '/repo/a' },
    )
    const wsB = await engine.write(
      { type: 'lesson', title: 'Repo B Rule', body: 'Use cargo', importance: 0.9 },
      { key: '/repo/b', root: '/repo/b' },
    )

    const snapA = composeWorkspaceMemoryIndex({
      service: engine,
      workspaceKey: '/repo/a',
      queryText: 'pnpm',
    })
    const baselineA: MemoryIndexSource = {
      kind: MEMORY_INDEX_SOURCE_KIND,
      form: 'memory-index',
      mode: 'baseline',
      protocolVersion: 1,
      baselineId: snapA.baselineId,
      scopeKey: snapA.scopeKey,
      changes: snapA.entries.map((e) => ({
        action: 'add',
        memoryId: e.memoryId,
        contentRevision: e.contentRevision,
        digest: e.digest,
      })),
      invalidations: [],
    }
    const visibleA = foldRawIndexSources([{ source: baselineA }])!

    // A -> B
    const snapB = composeWorkspaceMemoryIndex({
      service: engine,
      workspaceKey: '/repo/b',
      queryText: 'cargo',
    })
    const invAB = resetInvalidations(visibleA, snapB)
    expect(invAB).toEqual([
      { memoryId: wsA.record.id, contentRevision: wsA.record.contentRevision },
    ])
    const resetAB = renderReset(snapB, undefined, invAB)
    expect(resetAB).toContain('## 已失效（请勿继续依赖）')
    expect(resetAB).toContain(`${wsA.record.id} (rev: ${wsA.record.contentRevision})`)
    expect(resetAB).toContain(wsB.record.id)

    // A -> null
    const snapNull = composeWorkspaceMemoryIndex({
      service: engine,
      workspaceKey: null,
      queryText: '',
    })
    const invANull = resetInvalidations(visibleA, snapNull)
    expect(invANull).toEqual([
      { memoryId: wsA.record.id, contentRevision: wsA.record.contentRevision },
    ])
    const resetANull = renderReset(snapNull, undefined, invANull, { exitedWorkspace: true })
    expect(resetANull).toContain('## 已失效（请勿继续依赖）')
    expect(resetANull).toContain(`${wsA.record.id} (rev: ${wsA.record.contentRevision})`)
    expect(resetANull).toContain('已退出工作区')
  })

  it('deduplicates covered turn worklogs and omits pure-greeting worklogs in workspace index', async () => {
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'Ops' } })
    await engine.recover()

    const ws = { key: '/repo/a', root: '/repo/a' }
    await engine.write(
      {
        type: 'worklog',
        title: '你好',
        body: '谢谢',
        scope: 'workspace',
      },
      ws,
    )
    const daily = await engine.write(
      {
        type: 'worklog',
        title: '汇总日报',
        body: '已完成迁移，状态为待批准。',
        scope: 'workspace',
        sourceRefs: [{ sessionId: 's1', eventSeq: 10 }],
      },
      ws,
    )
    const turnTable = domain.table('memories')
    const dailyRecord = structuredClone(daily.record)
    dailyRecord.worklogKind = 'daily'
    await turnTable.put(dailyRecord.id, dailyRecord)
    const turnRecord = structuredClone(daily.record)
    turnRecord.id = 'turn-covered' as never
    turnRecord.worklogKind = 'turn'
    turnRecord.title = '被覆盖的轮次'
    turnRecord.sourceRefs = [{ sessionId: 's1', eventSeq: 10 }]
    await turnTable.put(turnRecord.id, turnRecord)

    const snap = composeWorkspaceMemoryIndex({
      service: engine,
      workspaceKey: '/repo/a',
      queryText: '进度',
    })
    const ids = snap.entries.map((e) => e.memoryId)
    expect(ids).toContain(daily.record.id)
    expect(ids).not.toContain('turn-covered')
    expect(snap.entries.some((e) => e.title === '你好')).toBe(false)
  })
})
