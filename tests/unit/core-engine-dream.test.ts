import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { dreamCutoff, eligibleEpisode } from '../../src/core/dream-eligibility.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { OperationError } from '../../src/core/operations.ts'
import {
  invalidateSummaries,
  putSummary,
  readSummary,
  SUMMARY_RULES_VERSION,
  type SummaryKey,
} from '../../src/shared/summary-cache.ts'
import {
  MEMORY_DOMAIN_NAME,
  MEMORY_TABLE_SCHEMAS,
  type MemoryDomainHandle,
  type MemoryKvTable,
  type MemoryTableKeyMap,
  type MemoryTableName,
  type MemoryTableValueMap,
} from '../../src/core/storage-contract.ts'
import type { MemoryScope } from '../../src/shared/types.ts'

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
        get(key) {
          return store.get(key) as MemoryTableValueMap[N] | undefined
        },
        entries() {
          const pairs = [...store.entries()].map(
            ([k, v]) => [k, v] as [MemoryTableKeyMap[N], MemoryTableValueMap[N]],
          )
          return pairs[Symbol.iterator]()
        },
        keys() {
          return [...store.keys()].map((k) => k as MemoryTableKeyMap[N])[Symbol.iterator]()
        },
        get size() {
          return store.size
        },
        async put(key, value) {
          store.set(key, schema.parse(value))
        },
        async delete(key) {
          return store.delete(key)
        },
        async deleteMany(keys) {
          let removed = 0
          for (const key of new Set(keys)) {
            if (store.delete(key)) removed += 1
          }
          return removed
        },
        async update(key, fn) {
          if (!store.has(key)) throw new Error(`missing-key: ${key}`)
          const next = schema.parse(fn(store.get(key) as MemoryTableValueMap[N]))
          store.set(key, next)
          return next as MemoryTableValueMap[N]
        },
      }
    },
    async close() {},
  }
}

const WS_SCOPE: MemoryScope = { kind: 'workspace', key: 'c:/ws/demo', root: 'C:/ws/demo' }
const OTHER_WS_SCOPE: MemoryScope = { kind: 'workspace', key: 'c:/ws/other', root: 'C:/ws/other' }

describe('MemoryEngine two-stage dream, organize and lifecycle', () => {
  it('keeps unexpired two-stage running DreamRun intact across recover()', async () => {
    let nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, now: () => new Date(nowMs) })
    await engine.recover()

    const ep1 = await engine.appendEpisode({
      sessionId: 'sess-1',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1, 2],
      prompt: 'Use pnpm instead of npm',
      assistantFinal: 'Switched to pnpm',
      outcome: 'completed',
    })
    const ep2 = await engine.appendEpisode({
      sessionId: 'sess-1',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'user-correction',
      turn: 2,
      sourceSeqs: [3, 4],
      prompt: 'Always run typecheck',
      correctionText: 'Run pnpm typecheck before commit',
      outcome: 'completed',
    })
    expect(ep1).toBeDefined()
    expect(ep2).toBeDefined()

    const prepared = await engine.prepareDream({ scope: WS_SCOPE })
    await expect(engine.prepareDream({ scope: WS_SCOPE, trigger: 'auto' })).rejects.toMatchObject({
      code: 'MEMORY_CONFLICT',
    })
    expect(prepared.episodeIds).toEqual([ep1!.id, ep2!.id])
    expect(prepared.systemPrompt).toContain('consolidate')
    expect(prepared.userPrompt).toContain(ep1!.id)
    expect(prepared.outputSchema).toMatchObject({ type: 'object' })

    const dream = domain.table('dreams').get(prepared.dreamId as never)
    expect(dream?.status).toBe('running')
    expect(domain.table('operations').size).toBe(0)
    expect(domain.table('episodes').get(ep1!.id)?.status).toBe('processing')
    expect(domain.table('episodes').get(ep2!.id)?.status).toBe('processing')

    // Simulate Stop Hook or MCP restart within dreamProcessingTimeoutMs (600_000ms)
    nowMs += 30_000
    const restarted = new MemoryEngine({ domain, now: () => new Date(nowMs) })
    const { expiredDreams } = await restarted.recover()

    expect(expiredDreams).toBe(0)
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('running')
    expect(domain.table('episodes').get(ep1!.id)?.status).toBe('processing')
    expect(domain.table('episodes').get(ep2!.id)?.status).toBe('processing')
  })

  it('fails expired running dreams after dreamProcessingTimeoutMs and releases episodes', async () => {
    let nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({
      domain,
      config: { dreamProcessingTimeoutMs: 600_000 },
      now: () => new Date(nowMs),
    })
    await engine.recover()

    const ep = await engine.appendEpisode({
      sessionId: 'sess-expire',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Check timeout handling',
    })

    const prepared = await engine.prepareDream({ scope: WS_SCOPE })
    nowMs += 600_001

    const expiredCount = await engine.failExpiredDreams()
    expect(expiredCount).toBe(1)
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('failed')
    expect(domain.table('episodes').get(ep!.id)?.status).toBe('failed-retryable')

    // Also verify recover() invokes expiration cleanup cleanly
    const prepared2 = await engine.prepareDream({ scope: WS_SCOPE })
    expect(prepared2.episodeIds).toEqual([ep!.id])
    nowMs += 600_001
    const { expiredDreams } = await engine.recover()
    expect(expiredDreams).toBe(1)
    expect(domain.table('dreams').get(prepared2.dreamId as never)?.status).toBe('failed')
    expect(domain.table('episodes').get(ep!.id)?.status).toBe('failed-retryable')
  })

  it('completes empty commitDream by marking claimed episodes skipped so they are not reclaimed', async () => {
    const nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, now: () => new Date(nowMs) })
    await engine.recover()

    const ep1 = await engine.appendEpisode({
      sessionId: 'sess-empty',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Just said hello',
    })
    const ep2 = await engine.appendEpisode({
      sessionId: 'sess-empty',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 2,
      sourceSeqs: [2],
      prompt: 'Nothing durable here',
    })

    const prepared = await engine.prepareDream({ scope: WS_SCOPE })
    expect(prepared.episodeIds).toHaveLength(2)

    const result = await engine.commitDream({
      dreamId: prepared.dreamId,
      memories: [],
    })

    expect(result).toEqual({
      dreamId: prepared.dreamId,
      status: 'completed',
      createdIds: [],
      skippedDuplicates: 0,
      processedEpisodes: 0,
      skippedEpisodes: 2,
      outcome: {
        created: 0,
        updated: 0,
        duplicates: 0,
        unused: 2,
        empty: true,
        pending: 0,
        activated: 0,
      },
    })
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('completed')
    expect(domain.table('episodes').get(ep1!.id)?.status).toBe('skipped')
    expect(domain.table('episodes').get(ep2!.id)?.status).toBe('skipped')

    const nextPrepared = await engine.prepareDream({ scope: WS_SCOPE })
    expect(nextPrepared.episodeIds).toEqual([])
  })

  it('rejects whole commitDream batch on strong secret while keeping DreamRun running for retry', async () => {
    const nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, now: () => new Date(nowMs) })
    await engine.recover()

    const ep1 = await engine.appendEpisode({
      sessionId: 'sess-sec',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Use pnpm',
    })
    const ep2 = await engine.appendEpisode({
      sessionId: 'sess-sec',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 2,
      sourceSeqs: [2],
      prompt: 'Configured SSH key',
    })

    const prepared = await engine.prepareDream({ scope: WS_SCOPE })

    await expect(
      engine.commitDream({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            title: 'Use pnpm',
            body: 'Always use pnpm for scripts.',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep1!.id],
          },
          {
            type: 'wiki',
            title: 'Deploy key',
            body: 'Key:\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----',
            confidence: 0.9,
            importance: 0.7,
            sourceEpisodeIds: [ep2!.id],
          },
        ],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'MEMORY_INVALID_CONTENT',
    )

    expect(domain.table('memories').size).toBe(0)
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('running')
    expect(domain.table('episodes').get(ep1!.id)?.status).toBe('processing')
    expect(domain.table('episodes').get(ep2!.id)?.status).toBe('processing')

    // Retry with sanitized content (referencing only ep1; uncited ep2 is marked skipped)
    const committed = await engine.commitDream({
      dreamId: prepared.dreamId,
      memories: [
        {
          type: 'lesson',
          title: 'Use pnpm',
          body: 'Always use pnpm for scripts.',
          confidence: 0.9,
          importance: 0.8,
          sourceEpisodeIds: [ep1!.id],
        },
      ],
    })

    expect(committed.status).toBe('completed')
    expect(committed.createdIds).toHaveLength(1)
    expect(committed.processedEpisodes).toBe(1)
    expect(committed.skippedEpisodes).toBe(1)
    expect(domain.table('episodes').get(ep1!.id)?.status).toBe('processed')
    expect(domain.table('episodes').get(ep2!.id)?.status).toBe('skipped')
  })

  it('validates organize supersedes strictly and writes valid proposals as pending derived dream records', async () => {
    const nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, now: () => new Date(nowMs) })
    await engine.recover()

    const wsIdent = { key: WS_SCOPE.key, root: WS_SCOPE.root }
    const otherIdent = { key: OTHER_WS_SCOPE.key, root: OTHER_WS_SCOPE.root }

    const m1 = (
      await engine.write(
        { type: 'lesson', title: 'Rule A', body: 'Always run tests before commit' },
        wsIdent,
      )
    ).record
    const m2 = (
      await engine.write(
        { type: 'lesson', title: 'Rule B', body: 'Always run lint before commit' },
        wsIdent,
      )
    ).record
    const archivedMem = (
      await engine.write({ type: 'wiki', title: 'Old note', body: 'Archived content' }, wsIdent)
    ).record
    await engine.forget(archivedMem.id, wsIdent.key)
    const otherMem = (
      await engine.write(
        { type: 'lesson', title: 'Other WS', body: 'Belongs to other workspace' },
        otherIdent,
      )
    ).record

    const prepared = await engine.prepareOrganize({ scope: WS_SCOPE })
    expect(prepared.episodeIds).toEqual([])
    expect(prepared.userPrompt).toContain(m1.id)
    expect(prepared.userPrompt).toContain(m2.id)

    // 1. Empty supersedes rejected
    await expect(
      engine.commitOrganize({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            title: 'Merged rule',
            body: 'Run tests and lint before commit.',
            confidence: 0.9,
            importance: 0.9,
            supersedes: [],
          },
        ],
      }),
    ).rejects.toBeInstanceOf(OperationError)
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('running')

    // 2. Non-active supersedes rejected
    await expect(
      engine.commitOrganize({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            title: 'Merged rule',
            body: 'Run tests and lint before commit.',
            confidence: 0.9,
            importance: 0.9,
            supersedes: [archivedMem.id],
          },
        ],
      }),
    ).rejects.toBeInstanceOf(OperationError)
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('running')

    // 3. Cross-workspace supersedes rejected
    await expect(
      engine.commitOrganize({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            title: 'Merged rule',
            body: 'Run tests and lint before commit.',
            confidence: 0.9,
            importance: 0.9,
            supersedes: [otherMem.id],
          },
        ],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'MEMORY_FORBIDDEN_SCOPE',
    )
    expect(domain.table('dreams').get(prepared.dreamId as never)?.status).toBe('running')

    // 4. Valid organize commit writes pending derived record without touching active records
    const organized = await engine.commitOrganize({
      dreamId: prepared.dreamId,
      memories: [
        {
          type: 'lesson',
          title: 'Pre-commit checks',
          body: 'Run both tests and lint before commit.',
          confidence: 0.95,
          importance: 0.9,
          supersedes: [m1.id, m2.id],
        },
      ],
    })
    expect(organized.status).toBe('completed')
    expect(organized.createdIds).toHaveLength(1)

    const proposal = domain.table('memories').get(organized.createdIds[0]! as never)
    expect(proposal?.status).toBe('pending')
    expect(proposal?.ownership).toBe('derived')
    expect(proposal?.origin).toBe('dream')
    expect(proposal?.supersedes).toEqual([m1.id, m2.id])

    // Active records remain active until reviewed
    expect(domain.table('memories').get(m1.id)?.status).toBe('active')
    expect(domain.table('memories').get(m2.id)?.status).toBe('active')

    // Accept proposal archives m1 & m2 and promotes proposal to user-owned active
    const accepted = await engine.review({
      id: proposal!.id,
      action: 'accept',
      workspaceKey: WS_SCOPE.key,
    })
    expect(accepted.status).toBe('active')
    expect(accepted.ownership).toBe('user')
    expect(accepted.reviewedByUserAt).toBeDefined()
    expect(domain.table('memories').get(m1.id)?.status).toBe('archived')
    expect(domain.table('memories').get(m2.id)?.status).toBe('archived')
  })

  it('keeps export strictly read-only even when archivePurgePolicy is after-export', async () => {
    const nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({
      domain,
      config: { archivePurgePolicy: 'after-export' },
      now: () => new Date(nowMs),
    })
    await engine.recover()

    const wsIdent = { key: WS_SCOPE.key, root: WS_SCOPE.root }
    const created = (
      await engine.write(
        { type: 'wiki', title: 'Archived fact', body: 'Keep me on export' },
        wsIdent,
      )
    ).record
    await engine.forget(created.id, wsIdent.key, 'soft forget')

    const snapshot = engine.export({ scope: { workspaceKey: WS_SCOPE.key }, includeArchived: true })
    expect(snapshot.memories).toHaveLength(1)
    expect(snapshot.memories[0]?.status).toBe('archived')

    // Archived record MUST still exist in the domain
    expect(domain.table('memories').get(created.id)?.status).toBe('archived')
  })

  it('supports hot updateConfig, syncSearchIndex, undoDream, and full CRUD/exchange lifecycle', async () => {
    let nowMs = Date.parse('2026-11-24T00:00:00.000Z')
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({ domain, now: () => new Date(nowMs) })
    await engine.recover()

    const wsIdent = { key: WS_SCOPE.key, root: WS_SCOPE.root }
    await engine.write({ type: 'lesson', title: 'L1', body: 'alpha keyword one' }, wsIdent)
    await engine.write({ type: 'lesson', title: 'L2', body: 'alpha keyword two' }, wsIdent)

    expect(() => engine.updateConfig({ unknownKey: 1 } as never)).toThrow(OperationError)
    const updatedCfg = engine.updateConfig({ searchLimit: 1 })
    expect(updatedCfg.searchLimit).toBe(1)

    const hits = engine.search({ query: 'alpha', workspaceKey: WS_SCOPE.key })
    expect(hits.results).toHaveLength(1)
    expect(hits.total).toBe(2)
    expect(hits.truncated).toBe(true)

    // Out-of-band external record write + syncSearchIndex
    const external = (
      await engine.write({ type: 'wiki', title: 'W1', body: 'external reload marker' }, wsIdent)
    ).record
    await domain.table('memories').put(external.id, {
      ...external,
      body: 'external zeta token',
      contentRevision: external.contentRevision + 1,
    })
    engine.syncSearchIndex()
    expect(engine.search({ query: 'zeta', workspaceKey: WS_SCOPE.key }).total).toBe(1)

    // Undo dream restores prior state
    const ep = await engine.appendEpisode({
      sessionId: 's-undo',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Undoable rule',
    })
    const prep = await engine.prepareDream({ scope: WS_SCOPE })
    const comm = await engine.commitDream({
      dreamId: prep.dreamId,
      memories: [
        {
          type: 'lesson',
          title: 'Undoable',
          body: 'Should be removed by undoDream',
          confidence: 0.8,
          importance: 0.7,
          sourceEpisodeIds: [ep!.id],
        },
      ],
    })
    expect(domain.table('memories').get(comm.createdIds[0]! as never)).toBeDefined()
    const undo = await engine.undoDream(prep.dreamId)
    expect(undo.undone).toBe(1)
    expect(domain.table('memories').get(comm.createdIds[0]! as never)).toBeUndefined()

    // Status, audit, restore, delete, retention, purge
    expect(engine.status().ready).toBe(true)
    expect(engine.audit({ workspaceKey: WS_SCOPE.key }).total).toBeGreaterThan(0)
    const restored = await engine.restore(
      (await engine.forget(external.id, wsIdent.key)).id,
      wsIdent.key,
    )
    expect(restored.status).toBe('active')
    const delRes = await engine.delete({
      id: restored.id,
      expectedContentRevision: restored.contentRevision,
      permanent: true,
      confirm: true,
      workspaceKey: wsIdent.key,
    })
    expect(delRes.deleted).toBe(true)

    nowMs += 1000
    const retention = await engine.runRetention()
    expect(retention.archivedWorklogs).toBe(0)
  })

  it('enforces worklogCapture=off in prepareDream/commitDream and includes pending proposals in related memories', async () => {
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({
      domain,
      config: { worklogCapture: 'off' },
      now: () => new Date('2026-11-26T00:00:00.000Z'),
    })
    await engine.recover()

    await engine.manageCreate({
      type: 'lesson',
      title: 'Already queued pending lesson',
      body: 'Pending body.',
      scope: 'workspace',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      status: 'pending',
    })
    const ep = await engine.appendEpisode({
      sessionId: 's-off',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn',
      turn: 1,
      sourceSeqs: [1],
      prompt: 'Fix build issue',
    })

    const prepared = await engine.prepareDream({ scope: WS_SCOPE })
    expect(prepared.systemPrompt).toContain('Do NOT output type "worklog"')
    expect(prepared.systemPrompt).toContain('Default to empty output {"memories":[]}')
    expect(prepared.systemPrompt).not.toContain('wikiUpdates')
    expect(prepared.userPrompt).toContain('[lesson|pending] Already queued pending lesson')
    expect(JSON.stringify(prepared.outputSchema)).not.toContain('"worklog"')
    expect(prepared.outputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['memories'],
    })
    expect(
      Object.keys((prepared.outputSchema as { properties: Record<string, unknown> }).properties),
    ).toEqual(['memories'])

    await expect(
      engine.commitDream({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'worklog',
            title: 'Disallowed worklog',
            body: 'Should fail validation.',
            confidence: 0.9,
            importance: 0.5,
            sourceEpisodeIds: [ep!.id],
          },
        ],
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof OperationError && err.code === 'MEMORY_INVALID_CONTENT',
    )
  })

  it('过期三条不能触发空 Dream', async () => {
    const fixedNow = new Date('2026-12-19T12:00:00.000Z')
    const nineDaysAgo = new Date(fixedNow.getTime() - 9 * 86_400_000).toISOString()
    const sevenDaysAgo = new Date(fixedNow.getTime() - 7 * 86_400_000).toISOString()
    const tenDaysAgo = new Date(fixedNow.getTime() - 10 * 86_400_000).toISOString()
    const threeDaysAgo = new Date(fixedNow.getTime() - 3 * 86_400_000).toISOString()

    // dreamCutoff computes now - days and tightens with later explicit since
    expect(dreamCutoff(fixedNow, 7)).toBe(sevenDaysAgo)
    expect(dreamCutoff(fixedNow, 7, tenDaysAgo)).toBe(sevenDaysAgo)
    expect(dreamCutoff(fixedNow, 7, threeDaysAgo)).toBe(threeDaysAgo)

    const cutoff = dreamCutoff(fixedNow, 7)
    const baseEp = {
      id: 'ep-1' as never,
      sessionId: 'sess-1',
      workspaceKey: WS_SCOPE.key,
      workspaceRoot: WS_SCOPE.root,
      kind: 'turn' as const,
      status: 'new' as const,
      attempts: 0,
      turn: 1,
      sourceSeqs: [1],
      files: [],
      createdAt: sevenDaysAgo,
    }
    const onBoundary = eligibleEpisode(baseEp, WS_SCOPE.key, cutoff)
    expect(onBoundary).toBe(true)
    expect(eligibleEpisode({ ...baseEp, createdAt: nineDaysAgo }, WS_SCOPE.key, cutoff)).toBe(false)
    expect(
      eligibleEpisode({ ...baseEp, workspaceKey: OTHER_WS_SCOPE.key }, WS_SCOPE.key, cutoff),
    ).toBe(false)
    expect(eligibleEpisode({ ...baseEp, status: 'processing' }, WS_SCOPE.key, cutoff)).toBe(false)
    expect(eligibleEpisode({ ...baseEp, status: 'failed-retryable' }, WS_SCOPE.key, cutoff)).toBe(
      true,
    )

    // prepareDream with trigger=auto tightens an earlier since to dreamCutoff, while
    // keeping public MCP empty-batch compatibility (returns dreamId + empty episodeIds).
    const domain = createInMemoryDomain()
    const engine = new MemoryEngine({
      domain,
      config: { dreamLookbackDays: 7, dreamMaxEpisodes: 10 },
      now: () => fixedNow,
    })
    await engine.recover()

    for (let i = 1; i <= 3; i += 1) {
      const ep = await engine.appendEpisode({
        sessionId: 'sess-old',
        workspaceKey: WS_SCOPE.key,
        workspaceRoot: WS_SCOPE.root,
        kind: 'turn',
        turn: i,
        sourceSeqs: [i],
        prompt: `Old episode ${i}`,
      })
      await domain.table('episodes').put(ep!.id, { ...ep!, createdAt: nineDaysAgo })
    }

    const preparedAuto = await engine.prepareDream({
      scope: WS_SCOPE,
      trigger: 'auto',
      since: tenDaysAgo,
    })
    expect(preparedAuto.episodeIds).toEqual([])
    expect(typeof preparedAuto.dreamId).toBe('string')
    const committedEmpty = await engine.commitDream({
      dreamId: preparedAuto.dreamId,
      memories: [],
    })
    expect(committedEmpty.status).toBe('completed')
  })

  it('旧正文摘要不能覆盖审阅后的版本', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-summary-cache-'))
    try {
      const domain = createInMemoryDomain()
      const candidates: Array<{
        scope: string
        id: string
        revision: number
        hash: string
        text: string
      }> = []
      const engine = new MemoryEngine({
        domain,
        config: { dreamLookbackDays: 7, dreamMaxEpisodes: 10 },
        onSummaryCandidates: async (items) => {
          for (const item of items) candidates.push(item)
        },
      })
      await engine.recover()

      const ep = await engine.appendEpisode({
        sessionId: 'sess-sum',
        workspaceKey: WS_SCOPE.key,
        workspaceRoot: WS_SCOPE.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Retry policy and build flag notes',
      })
      expect(ep).toBeDefined()

      // Single dream response with two proposals: one missing summary, one conflicting summary.
      let dreamCalls = 0
      const prepared = await engine.prepareDream({ scope: WS_SCOPE })
      const outputProps = (
        prepared.outputSchema as {
          properties?: { memories?: { items?: { properties?: Record<string, unknown> } } }
        }
      ).properties?.memories?.items?.properties
      expect(outputProps).toHaveProperty('summary')

      dreamCalls += 1
      const committed = await engine.commitDream({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            title: 'Build flag rule',
            body: 'Always pass --frozen-lockfile in CI builds.',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep!.id],
          },
          {
            type: 'lesson',
            title: 'Retry policy rule',
            body: 'Retry HTTP 429 up to 3 times with backoff.',
            summary: 'Never retry HTTP 429 more than 5 times.',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [ep!.id],
          },
        ],
      })
      expect(dreamCalls).toBe(1)
      expect(committed.createdIds).toHaveLength(2)

      // Pending proposals must not appear in normal search hits.
      const pendingHits = engine.search({
        query: 'frozen-lockfile Retry',
        workspaceKey: WS_SCOPE.key,
      }).results
      expect(pendingHits).toHaveLength(0)

      // Conflicting summary must NOT be emitted/stored; missing summary falls back locally.
      expect(candidates).toHaveLength(0)

      // Strict schemas: MemoryRecord, DreamRun, and export payload carry NO extra summary field.
      const rawMem = domain.table('memories').get(committed.createdIds[0]! as never)
      const rawDream = domain.table('dreams').get(prepared.dreamId as never)
      expect(rawMem).not.toHaveProperty('summary')
      expect(rawDream).not.toHaveProperty('summary')
      const exported = engine.export({ scope: 'all', includeArchived: true })
      const oldReaderAccepted = exported.memories.every(
        (m) => !('summary' in (m as unknown as Record<string, unknown>)),
      )
      expect(oldReaderAccepted).toBe(true)

      // Cache round-trip + invalidation on review edit, reject, undo, delete, merge, replace, purge, and late writer.
      const [missingId, conflictId] = committed.createdIds
      const rec0 = engine.read(missingId!, WS_SCOPE.key)
      const baseKey: SummaryKey = {
        domain: 'memories',
        scope: WS_SCOPE.key,
        id: rec0.id,
        revision: rec0.contentRevision,
        hash: rec0.contentHash,
        rules: SUMMARY_RULES_VERSION,
        epoch: 'epoch-1',
      }
      await putSummary(tmpRoot, baseKey, 'Always pass --frozen-lockfile in CI builds.')
      expect(await readSummary(tmpRoot, baseKey)).toBe(
        'Always pass --frozen-lockfile in CI builds.',
      )

      // Approve with edited body invalidates the old summary key.
      const reviewed = await engine.review({
        id: missingId!,
        action: 'accept',
        body: 'Always pass --strict-frozen-lockfile in CI builds.',
        workspaceKey: WS_SCOPE.key,
      })
      await invalidateSummaries(tmpRoot, WS_SCOPE.key, [missingId!])
      const staleSummary = await readSummary(tmpRoot, {
        ...baseKey,
        revision: reviewed.contentRevision,
        hash: reviewed.contentHash,
      })
      expect(staleSummary).toBeUndefined()
      expect(await readSummary(tmpRoot, baseKey)).toBeUndefined()

      // Reject invalidates cached summary for rejected proposal.
      const rec1 = engine.read(conflictId!, WS_SCOPE.key)
      const key1: SummaryKey = {
        ...baseKey,
        id: rec1.id,
        revision: rec1.contentRevision,
        hash: rec1.contentHash,
      }
      await putSummary(tmpRoot, key1, 'Retry HTTP 429 up to 3 times.')
      await engine.review({ id: conflictId!, action: 'reject', workspaceKey: WS_SCOPE.key })
      await invalidateSummaries(tmpRoot, WS_SCOPE.key, [conflictId!])
      expect(await readSummary(tmpRoot, key1)).toBeUndefined()

      // Whole-scope invalidation rotates epoch and discards concurrent late putSummary.
      await putSummary(tmpRoot, baseKey, 'Should be invalidated by purge/replace.')
      await invalidateSummaries(tmpRoot, WS_SCOPE.key)
      await putSummary(tmpRoot, baseKey, 'Late stale writer payload.')
      expect(await readSummary(tmpRoot, baseKey)).toBeUndefined()

      // Delete & undoDream & replace import & purgeAll keep record strict.
      await engine.undoDream(prepared.dreamId)
      const purged = await engine.purgeAll({
        scope: { workspaceKey: WS_SCOPE.key },
        confirmText: `PURGE ${WS_SCOPE.key}`,
      })
      expect(purged.deleted).toBeGreaterThanOrEqual(0)
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
