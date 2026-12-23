import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { MemoryIndexInjector } from '../../src/host/inject.ts'
import type { MemoryIndexSourceService } from '../../src/host/indexing.ts'
import type { SearchRequest, SearchResult } from '../../src/host/search.ts'
import { MemoryId, type MemoryRecord } from '../../src/shared/types.ts'
import { makeFakeAgent, type FakeAgent } from '../helpers/agent.ts'
import { makeMemoryRecord } from '../helpers/factory.ts'
import { openService } from '../helpers/service.ts'
import { runTool } from '../helpers/tool.ts'
import {
  applyMemoryUsage,
  memoryUsageDefinition,
  viewMemoryUsage,
  type MemoryUsageState,
} from '../../src/host/projection.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { turnStart } from '../helpers/capture-events.ts'

const WS = { key: 'c:/ws/a', root: 'C:/ws/a' }

function fakeContext(): Context {
  return { workingDirectory: { ensure: async () => WS.root } } as unknown as Context
}

class FakeService implements MemoryIndexSourceService {
  hits: SearchResult = { results: [], total: 0, truncated: false }
  constructor(public records: MemoryRecord[]) {}
  activeInScope(workspaceKey: string | null): MemoryRecord[] {
    return this.records.filter((record) => {
      if (record.status !== 'active') return false
      if (record.scope.kind === 'global') return record.type === 'preference'
      return workspaceKey !== null && record.scope.key === workspaceKey
    })
  }
  search(_request: SearchRequest): SearchResult {
    return this.hits
  }
  read(id: string, _workspaceKey: string | null): MemoryRecord {
    const record = this.records.find((candidate) => candidate.id === id)
    if (record === undefined) throw new Error('missing')
    return record
  }
}

function humanMessage(): UserMessage {
  return {
    id: `m-${Math.random()}`,
    role: 'user',
    content: [{ type: 'text', text: 'hello' }],
    source: { kind: 'user' },
  } as unknown as UserMessage
}

function preference(id: string): MemoryRecord {
  return makeMemoryRecord({
    id: MemoryId(id),
    type: 'preference',
    scope: { kind: 'global' },
    importance: 0.5,
  })
}

function enter(): PreStepDecision {
  return { kind: 'enter', messages: [humanMessage()] }
}

async function seedBaseline(injector: MemoryIndexInjector, fake: FakeAgent): Promise<void> {
  const decision = await injector.handlePreStep(
    { agent: fake.agent, messages: [humanMessage()], step: 1 },
    async () => enter(),
  )
  if (decision.kind !== 'enter') throw new Error('expected enter')
  fake.session.messages.push(decision.messages[decision.messages.length - 1]!)
}

describe('index inbox', () => {
  it('does not queue a rejected refresh and applies it on the next accepted step', async () => {
    const service = new FakeService([preference('a')])
    const injector = new MemoryIndexInjector({
      ctx: fakeContext(),
      service,
      config: { refreshIndexOnChange: true },
    })
    const fake = makeFakeAgent()
    await seedBaseline(injector, fake)
    const surfaceBefore = fake.session.messages.length

    service.records = [preference('a'), preference('b')]
    const rejected = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 2 },
      async () => ({ kind: 'reject' }),
    )
    expect(rejected).toEqual({ kind: 'reject' })
    expect(fake.inbox.nextTurn).toHaveLength(0)
    expect(fake.inbox.nextStep).toHaveLength(0)
    expect(fake.session.messages).toHaveLength(surfaceBefore)

    const accepted = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 3 },
      async () => enter(),
    )
    if (accepted.kind !== 'enter') throw new Error('expected enter')
    expect(accepted.messages).toHaveLength(2)
    expect(accepted.messages[1]!.source.kind).toBe('memloom')
  })

  it('defers a non-urgent delta without putting anything into a waking inbox', async () => {
    let clock = Date.parse('2026-11-17T12:00:00.000Z')
    const service = new FakeService([preference('a')])
    const injector = new MemoryIndexInjector({
      ctx: fakeContext(),
      service,
      now: () => new Date(clock),
      config: { refreshIndexOnChange: true, refreshMinIntervalMs: 60_000 },
    })
    const fake = makeFakeAgent()
    await seedBaseline(injector, fake)

    service.records = [preference('a'), preference('b')]
    const second = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 2 },
      async () => enter(),
    )
    if (second.kind !== 'enter') throw new Error('expected enter')
    fake.session.messages.push(second.messages[second.messages.length - 1]!)

    clock += 10_000
    service.records = [preference('a'), preference('b'), preference('c')]
    const third = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 3 },
      async () => enter(),
    )
    if (third.kind !== 'enter') throw new Error('expected enter')
    expect(third.messages).toHaveLength(1)
    expect(fake.inbox.nextStep).toHaveLength(0)
    expect(fake.inbox.nextTurn).toHaveLength(0)

    clock += 60_000
    const fourth = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 4 },
      async () => enter(),
    )
    if (fourth.kind !== 'enter') throw new Error('expected enter')
    expect(fourth.messages).toHaveLength(2)
    expect(fourth.messages[1]!.source.kind).toBe('memloom')
  })

  it('新问题可补发，旧历史不能重复记账', async () => {
    const host = await openService({
      config: { refreshIndexOnChange: false, recallMode: 'turn' },
    })
    try {
      const release = await runTool(host.tools, 'memory_write', {
        type: 'wiki',
        title: 'release',
        body: 'release pipeline checklist for publishing bundles.',
        importance: 0.5,
      })
      const layout = await runTool(host.tools, 'memory_write', {
        type: 'wiki',
        title: 'layout',
        body: 'desktop layout spacing guide for sidebars.',
        importance: 0.5,
      })
      const injector = new MemoryIndexInjector({
        ctx: host.ctx,
        service: host.service,
        config: { refreshIndexOnChange: false, recallMode: 'turn' },
      })
      const fake = makeFakeAgent()
      const events: SessionEvent[] = []
      let seq = 1
      const recordMessage = (turn: number, msg: UserMessage): void => {
        events.push(turnStart(seq++, turn))
        if (msg.source.kind === 'memloom') {
          events.push({
            type: 'user/message',
            seq: seq++,
            time: seq,
            data: { role: 'user', id: `u-${seq}`, source: msg.source, content: msg.content },
          } as unknown as SessionEvent)
        }
        fake.session.messages.push(msg)
      }
      const userText = (id: string, text: string): UserMessage =>
        ({
          id,
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }) as unknown as UserMessage

      // Turn 1: release
      const req1 = userText('u-1', 'release')
      const first = await injector.handlePreStep(
        { agent: fake.agent, messages: [req1], step: 1 },
        async () => ({ kind: 'enter', messages: [req1] }),
      )
      if (first.kind !== 'enter') throw new Error('expected enter')
      expect(first.messages).toHaveLength(2)
      const firstMem = first.messages[1]!
      if (firstMem.source.kind !== 'memloom') throw new Error('expected memloom source')
      expect(firstMem.source.changes.map((c) => c.memoryId)).toEqual([release.id])
      fake.session.messages.push(req1)
      recordMessage(1, firstMem)

      // Turn 2: layout
      const req2 = userText('u-2', 'layout')
      const second = await injector.handlePreStep(
        { agent: fake.agent, messages: [req2], step: 2 },
        async () => ({ kind: 'enter', messages: [req2] }),
      )
      if (second.kind !== 'enter') throw new Error('expected enter')
      expect(second.messages).toHaveLength(2)
      const secondMem = second.messages[1]!
      if (secondMem.source.kind !== 'memloom') throw new Error('expected memloom source')
      const secondIds = secondMem.source.changes
        .filter((c) => c.action !== 'remove')
        .map((c) => c.memoryId)
      expect(secondIds).toEqual([layout.id])
      fake.session.messages.push(req2)
      recordMessage(2, secondMem)

      // Turn 3: acknowledgement ("好的")
      const req3 = userText('u-3', '好的')
      const third = await injector.handlePreStep(
        { agent: fake.agent, messages: [req3], step: 3 },
        async () => ({ kind: 'enter', messages: [req3] }),
      )
      if (third.kind !== 'enter') throw new Error('expected enter')
      const confirmIds = third.messages
        .filter((m) => m.source.kind === 'memloom')
        .flatMap((m) =>
          m.source.kind === 'memloom'
            ? m.source.changes.filter((c) => c.action !== 'remove').map((c) => c.memoryId)
            : [],
        )
      expect(confirmIds).toEqual([])
      fake.session.messages.push(req3)

      // Repeat identical request ("layout") — already visible, must not re-inject
      const req4 = userText('u-4', 'layout')
      const repeat = await injector.handlePreStep(
        { agent: fake.agent, messages: [req4], step: 4 },
        async () => ({ kind: 'enter', messages: [req4] }),
      )
      if (repeat.kind !== 'enter') throw new Error('expected enter')
      expect(repeat.messages).toHaveLength(1)

      // Replay projection counts unique injected ids only
      const replayState = events.reduce<MemoryUsageState>(
        (state, event) => applyMemoryUsage(state, event),
        memoryUsageDefinition.init(),
      )
      const replayed = viewMemoryUsage(replayState)
      expect(replayed.totalInjected).toBe(2)

      // Over 5 turns and 64 distinct ids in turn mode
      const seededIds: string[] = []
      for (let i = 0; i < 66; i += 1) {
        const created = await runTool(host.tools, 'memory_write', {
          type: 'wiki',
          title: `topicword${i}`,
          body: `unique topic token topicword${i} guidance.`,
          importance: 0.4,
        })
        seededIds.push(created.id)
      }
      const turnInjector = new MemoryIndexInjector({
        ctx: host.ctx,
        service: host.service,
        config: {
          refreshIndexOnChange: false,
          recallMode: 'turn',
          refreshResetBytes: 8192,
        },
      })
      let deltaCount = 0
      let resetCount = 0
      for (let i = 0; i < 66; i += 1) {
        const req = userText(`u-topic-${i}`, `topicword${i}`)
        const res = await turnInjector.handlePreStep(
          { agent: fake.agent, messages: [req], step: 5 + i },
          async () => ({ kind: 'enter', messages: [req] }),
        )
        if (res.kind !== 'enter') throw new Error('expected enter')
        fake.session.messages.push(req)
        const injected = res.messages.find((m) => m.source.kind === 'memloom')
        if (injected !== undefined && injected.source.kind === 'memloom') {
          if (injected.source.mode === 'delta') deltaCount += 1
          if (injected.source.mode === 'reset') resetCount += 1
          fake.session.messages.push(injected)
        }
      }
      expect(deltaCount).toBeGreaterThan(0)
      expect(resetCount).toBeGreaterThan(0)

      // Compaction marker forces rebuild of stable baseline even on an empty/ack query
      const stablePref = await runTool(host.tools, 'memory_write', {
        type: 'preference',
        scope: 'global',
        title: 'stable-pref',
        body: 'always run targeted tests first.',
        importance: 0.9,
      })
      fake.session.messages.push({
        id: 'compact-1',
        role: 'user',
        content: [{ type: 'text', text: 'compacted' }],
        source: { kind: 'compaction' },
      } as unknown as UserMessage)
      const afterCompactSurface = fake.session.messages.filter((m) => m.source.kind !== 'memloom')
      fake.session.messages.length = 0
      fake.session.messages.push(...afterCompactSurface)
      const reqAfterCompact = userText('u-after-compact', '好的')
      const compacted = await turnInjector.handlePreStep(
        { agent: fake.agent, messages: [reqAfterCompact], step: 75 },
        async () => ({ kind: 'enter', messages: [reqAfterCompact] }),
      )
      if (compacted.kind !== 'enter') throw new Error('expected enter')
      const rebuilt = compacted.messages.find((m) => m.source.kind === 'memloom')
      expect(rebuilt).toBeDefined()
      if (rebuilt?.source.kind === 'memloom') {
        expect(rebuilt.source.mode).toBe('reset')
        expect(rebuilt.source.changes.map((c) => c.memoryId)).toContain(stablePref.id)
      }
    } finally {
      await host.dispose()
    }
  })

  it('respects indexMaxBytes and zero/equality thresholds for delta and reset', async () => {
    const { planIndexRefresh } = await import('../../src/core/index-protocol.ts')
    const { baselineIdOf } = await import('../../src/core/indexing.ts')
    const now = new Date('2026-12-19T12:00:00.000Z')
    const baseId = baselineIdOf('ws-a', 1024)
    const entry = {
      memoryId: 'm1',
      type: 'wiki' as const,
      title: 'layout',
      summary: 'a'.repeat(120),
      contentRevision: 1,
      digest: 'd1',
      priority: 50,
    }
    const visible = {
      baselineId: baseId,
      scopeKey: 'ws-a',
      entries: new Map([['m0', { memoryId: 'm0', contentRevision: 1, digest: 'd0' }]]),
      refreshBytes: 0,
      refreshedAt: undefined,
    }
    const target = {
      baselineId: baseId,
      scopeKey: 'ws-a',
      entries: [{ ...entry, memoryId: 'm0', digest: 'd0', title: 'base' }, entry],
    }
    const probe = planIndexRefresh({
      visible,
      target,
      budget: { refreshMaxBytes: 10_000, refreshResetBytes: 10_000, refreshMinIntervalMs: 0 },
      now,
      indexMaxBytes: 10_000,
    })
    expect(probe.mode).toBe('delta')

    // Equal to refreshMaxBytes stays delta
    const eqMax = planIndexRefresh({
      visible,
      target,
      budget: {
        refreshMaxBytes: probe.bytes,
        refreshResetBytes: probe.bytes + 1,
        refreshMinIntervalMs: 0,
      },
      now,
      indexMaxBytes: probe.bytes,
    })
    expect(eqMax.mode).toBe('delta')

    // One byte under indexMaxBytes triggers reset even when refreshMaxBytes is larger
    const cappedByIndex = planIndexRefresh({
      visible,
      target,
      budget: {
        refreshMaxBytes: probe.bytes + 500,
        refreshResetBytes: probe.bytes + 500,
        refreshMinIntervalMs: 0,
      },
      now,
      indexMaxBytes: probe.bytes - 1,
    })
    expect(cappedByIndex.mode).toBe('reset')

    // Equal to refreshResetBytes triggers reset
    const eqReset = planIndexRefresh({
      visible,
      target,
      budget: {
        refreshMaxBytes: probe.bytes + 500,
        refreshResetBytes: probe.bytes,
        refreshMinIntervalMs: 0,
      },
      now,
      indexMaxBytes: 4096,
    })
    expect(eqReset.mode).toBe('reset')

    // Zero thresholds trigger reset on any change
    const zeroMax = planIndexRefresh({
      visible,
      target,
      budget: { refreshMaxBytes: 0, refreshResetBytes: 10_000, refreshMinIntervalMs: 0 },
      now,
      indexMaxBytes: 4096,
    })
    expect(zeroMax.mode).toBe('reset')

    const zeroReset = planIndexRefresh({
      visible,
      target,
      budget: { refreshMaxBytes: 10_000, refreshResetBytes: 0, refreshMinIntervalMs: 0 },
      now,
      indexMaxBytes: 4096,
    })
    expect(zeroReset.mode).toBe('reset')
  })
})
