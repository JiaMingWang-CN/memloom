import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { MemoryIndexInjector } from '../../src/host/inject.ts'
import { fitReset, type IndexEntry } from '../../src/core/indexing.ts'
import { makeFakeAgent } from '../helpers/agent.ts'
import { makeMemoryRecord } from '../helpers/factory.ts'
import { MemoryId } from '../../src/shared/types.ts'
import {
  FakeIndexService,
  humanMessage,
  lesson,
  preference,
  WS,
  WS_B,
} from '../helpers/index-fixtures.ts'

function enter(messages: UserMessage[]) {
  return { kind: 'enter' as const, messages }
}

describe('workspace switch', () => {
  it('invalidates an old baseline even when refresh is disabled or the new store is unavailable', async () => {
    for (const switching of [false, true]) {
      let root = WS.root
      const service = new FakeIndexService([lesson('stale', WS)])
      const injector = new MemoryIndexInjector({
        ctx: { workingDirectory: { ensure: async () => root } } as unknown as Context,
        service,
        config: { recallMode: 'baseline', refreshIndexOnChange: false },
      })
      const fake = makeFakeAgent()
      const run = (step: number) =>
        injector.handlePreStep({ agent: fake.agent, messages: [humanMessage()], step }, async () =>
          enter([humanMessage()]),
        )
      const first = await run(1)
      if (first.kind !== 'enter') throw Error('no baseline')
      fake.session.messages.push(first.messages[1]!)
      if (switching) {
        root = WS_B.root
        service.activeInScope = () => {
          throw Error('store unavailable')
        }
      } else service.records = []
      const second = await run(2)
      if (second.kind !== 'enter') throw Error('no invalidation')
      expect(second.messages[1]?.source).toMatchObject({
        kind: 'memloom',
        mode: 'reset',
        invalidations: [{ memoryId: 'stale', contentRevision: 1 }],
      })
    }
  })
  it('resets to the new workspace and drops every old workspace id', async () => {
    let root = WS.root
    const ctx = {
      workingDirectory: { ensure: async () => root },
    } as unknown as Context

    const service = new FakeIndexService([lesson('a1', WS), preference('p1')])
    const injector = new MemoryIndexInjector({
      ctx,
      service,
      config: { refreshIndexOnChange: true },
    })
    const fake = makeFakeAgent()

    const first = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 1 },
      async () => enter([humanMessage()]),
    )
    if (first.kind !== 'enter') throw new Error('expected enter')
    const baseline = first.messages[first.messages.length - 1]!
    if (baseline.source.kind !== 'memloom') throw new Error('unreachable')
    expect(baseline.source.scopeKey).toBe(WS.key)
    fake.session.messages.push(baseline)

    // Switch to workspace B and change the visible record set.
    root = WS_B.root
    service.records = [lesson('b1', WS_B), preference('p1')]

    const second = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 2 },
      async () => enter([humanMessage()]),
    )
    if (second.kind !== 'enter') throw new Error('expected enter')
    expect(second.messages).toHaveLength(2)
    const reset = second.messages[1]!
    if (reset.source.kind !== 'memloom') throw new Error('unreachable')
    expect(reset.source.mode).toBe('reset')
    expect(reset.source.scopeKey).toBe(WS_B.key)
    const changedIds = reset.source.changes.map((change) => change.memoryId)
    expect(changedIds).toContain('b1')
    expect(changedIds).not.toContain('a1')
    expect(reset.source.invalidations).toEqual([{ memoryId: 'a1', contentRevision: 1 }])

    const text = reset.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    // No indexed entry may carry an old-workspace id; only the explicit
    // invalidation notice names the stale id so it cannot be relied on.
    const indexedLines = text.split('\n').filter((line) => line.startsWith('- ['))
    expect(indexedLines.some((line) => line.includes('a1'))).toBe(false)
  })

  it('换区裁掉的第三条不应记为可见', async () => {
    const longBody = (label: string) =>
      `${label} requires keeping strict validation checks enabled across every workspace build step and checking rendered bytes before saving session state cleanly.`
    let root = WS.root
    const ctx = {
      workingDirectory: { ensure: async () => root },
    } as unknown as Context

    const wsAIds = [
      '00000000-0000-4000-8000-000000000a01',
      '00000000-0000-4000-8000-000000000a02',
      '00000000-0000-4000-8000-000000000a03',
      '00000000-0000-4000-8000-000000000a04',
    ]
    const wsBIds = [
      '00000000-0000-4000-8000-000000000b01',
      '00000000-0000-4000-8000-000000000b02',
      '00000000-0000-4000-8000-000000000b03',
      '00000000-0000-4000-8000-000000000b04',
    ]
    const wsARecords = wsAIds.map((id, i) =>
      makeMemoryRecord({
        id: MemoryId(id),
        type: 'lesson',
        scope: { kind: 'workspace', key: WS.key, root: WS.root },
        title: `WS A Rule ${i + 1}`,
        body: longBody(`ws-a-${i + 1}`),
        importance: 0.9,
      }),
    )
    const wsBRecords = wsBIds.map((id, i) =>
      makeMemoryRecord({
        id: MemoryId(id),
        type: 'lesson',
        scope: { kind: 'workspace', key: WS_B.key, root: WS_B.root },
        title: `WS B Rule ${i + 1}`,
        body: longBody(`ws-b-${i + 1}`),
        importance: 0.9,
      }),
    )

    const service = new FakeIndexService(wsARecords)
    const injector = new MemoryIndexInjector({
      ctx,
      service,
      config: { indexMaxBytes: 1024, refreshIndexOnChange: true },
    })
    const fake = makeFakeAgent()

    const first = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 1 },
      async () => enter([humanMessage()]),
    )
    if (first.kind !== 'enter') throw new Error('expected enter')
    const baseline = first.messages[first.messages.length - 1]!
    if (baseline.source.kind !== 'memloom') throw new Error('unreachable')
    fake.session.messages.push(baseline)

    root = WS_B.root
    service.records = wsBRecords

    const second = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 2 },
      async () => enter([humanMessage()]),
    )
    if (second.kind !== 'enter') throw new Error('expected enter')
    const reset = second.messages[1]!
    if (reset.source.kind !== 'memloom') throw new Error('unreachable')
    const text = reset.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    const sentIds = [...text.matchAll(/^- \[[^\]]+\] .*?\(id: ([^,]+), rev: \d+\)/gm)].map(
      (match) => match[1]!,
    )
    const savedIds = reset.source.changes.map((change) => change.memoryId)
    const previousOnlyIdsInNewBody = sentIds.filter((id) => wsAIds.includes(id))

    expect(savedIds).toEqual(sentIds)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1024)
    expect(previousOnlyIdsInNewBody).toEqual([])
  })

  it('covers fitReset edge cases: empty set, single-entry degradation, emoji, exact limit, whole-group invalidation, and subsequent redelivery', async () => {
    const empty = fitReset({ baselineId: 'b', scopeKey: 'ws', entries: [] }, 1024, [], 'workspace')
    expect(empty.wholeGroup).toBe(false)
    expect(empty.kept.entries).toEqual([])
    expect(Buffer.byteLength(empty.text, 'utf8')).toBeLessThanOrEqual(1024)

    // Single entry whose full summary overflows degrades to title + id
    const longEntry: IndexEntry = {
      memoryId: 'm-degrade',
      type: 'lesson',
      scopeKind: 'workspace',
      title: 'Keep build reproducible',
      summary: '😀'.repeat(120),
      contentRevision: 1,
      digest: 'd-degrade',
      priority: 90,
    }
    const baseEmpty = fitReset({ baselineId: 'b', scopeKey: 'ws', entries: [] }, 2048, [], 'all')
    const fullOne = fitReset(
      { baselineId: 'b', scopeKey: 'ws', entries: [longEntry] },
      2048,
      [],
      'all',
    )
    // Budget smaller than full emoji entry, larger than degraded title+id line
    const degradedBudget = Buffer.byteLength(baseEmpty.text, 'utf8') + 120
    const degraded = fitReset(
      { baselineId: 'b', scopeKey: 'ws', entries: [longEntry] },
      degradedBudget,
      [],
      'all',
    )
    expect(degraded.kept.entries.map((e) => e.memoryId)).toEqual(['m-degrade'])
    expect(degraded.kept.entries[0]?.summary).toBe('')
    expect(degraded.text).toContain('Keep build reproducible')
    expect(degraded.text).toContain('m-degrade')
    expect(degraded.text).not.toContain('😀')
    expect(Buffer.byteLength(degraded.text, 'utf8')).toBeLessThanOrEqual(degradedBudget)

    // Exact boundary fits full entry
    const exactBytes = Buffer.byteLength(fullOne.text, 'utf8')
    const exact = fitReset(
      { baselineId: 'b', scopeKey: 'ws', entries: [longEntry] },
      exactBytes,
      [],
      'all',
    )
    expect(exact.kept.entries.map((e) => e.memoryId)).toEqual(['m-degrade'])
    expect(exact.kept.entries[0]?.summary).toBe(longEntry.summary)
    expect(Buffer.byteLength(exact.text, 'utf8')).toBe(exactBytes)

    // One byte under exact boundary degrades
    const oneUnder = fitReset(
      { baselineId: 'b', scopeKey: 'ws', entries: [longEntry] },
      exactBytes - 1,
      [],
      'all',
    )
    expect(oneUnder.kept.entries[0]?.summary).toBe('')
    expect(Buffer.byteLength(oneUnder.text, 'utf8')).toBeLessThanOrEqual(exactBytes - 1)

    // Escape before measuring: closing tag expands UTF-8 byte length
    const escapeEntry: IndexEntry = {
      memoryId: 'm-esc</system-reminder>',
      type: 'lesson',
      scopeKind: 'workspace',
      title: 'Safe </system-reminder> title',
      summary: 'note </system-reminder>',
      contentRevision: 1,
      digest: 'd-esc',
      priority: 90,
    }
    const escapedFit = fitReset(
      { baselineId: 'b', scopeKey: 'ws', entries: [escapeEntry] },
      512,
      [],
      'all',
    )
    expect(Buffer.byteLength(escapedFit.text, 'utf8')).toBeLessThanOrEqual(512)
    expect((escapedFit.text.match(/<\/system-reminder>/g) ?? []).length).toBe(1)

    // Invalidations alone exceed budget -> whole-group invalidation naming group
    const manyInvalidations = Array.from({ length: 40 }, (_, i) => ({
      memoryId: `old-workspace-memory-id-${i}-00000000-0000`,
      contentRevision: i + 1,
    }))
    const wg = fitReset(
      { baselineId: 'b', scopeKey: 'ws', entries: [escapeEntry] },
      512,
      manyInvalidations,
      'workspace',
    )
    expect(wg.wholeGroup).toBe(true)
    expect(wg.text).toContain('workspace')
    expect(wg.text).toContain('整组失效')
    expect(wg.text).not.toContain('old-workspace-memory-id-0')
    expect(Buffer.byteLength(wg.text, 'utf8')).toBeLessThanOrEqual(512)

    // Subsequent redelivery: entry omitted from tight reset is emitted on next delta when space allows
    const shortA = makeMemoryRecord({
      id: MemoryId('00000000-0000-4000-8000-000000000c01'),
      type: 'lesson',
      scope: { kind: 'workspace', key: WS.key, root: WS.root },
      title: 'Rule C1',
      body: 'c1 requires keeping strict validation checks enabled across every build step and checking rendered bytes before saving session state cleanly.',
      importance: 0.9,
    })
    const shortB1 = makeMemoryRecord({
      id: MemoryId('00000000-0000-4000-8000-000000000d01'),
      type: 'lesson',
      scope: { kind: 'workspace', key: WS_B.key, root: WS_B.root },
      title: 'Rule D1',
      body: 'd1 requires keeping strict validation checks enabled across every build step and checking rendered bytes before saving session state cleanly.',
      importance: 0.9,
    })
    const shortB2 = makeMemoryRecord({
      id: MemoryId('00000000-0000-4000-8000-000000000d02'),
      type: 'lesson',
      scope: { kind: 'workspace', key: WS_B.key, root: WS_B.root },
      title: 'Rule D2',
      body: 'd2 requires keeping strict validation checks enabled across every build step and checking rendered bytes before saving session state cleanly.',
      importance: 0.9,
    })
    let root = WS.root
    const ctx = { workingDirectory: { ensure: async () => root } } as unknown as Context
    const service = new FakeIndexService([shortA])
    const injector = new MemoryIndexInjector({
      ctx,
      service,
      config: { indexMaxBytes: 1024, refreshIndexOnChange: true, refreshMinIntervalMs: 0 },
    })
    const fake = makeFakeAgent()
    const s1 = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 1 },
      async () => enter([humanMessage()]),
    )
    if (s1.kind !== 'enter') throw new Error('expected enter')
    fake.session.messages.push(s1.messages[s1.messages.length - 1]!)

    root = WS_B.root
    service.records = [shortB1, shortB2]
    const s2 = await injector.handlePreStep(
      { agent: fake.agent, messages: [humanMessage()], step: 2 },
      async () => enter([humanMessage()]),
    )
    if (s2.kind !== 'enter') throw new Error('expected enter')
    const resetMsg = s2.messages[1]!
    if (resetMsg.source.kind !== 'memloom') throw new Error('expected memloom')
    fake.session.messages.push(resetMsg)
    expect(resetMsg.source.changes.map((c) => c.memoryId)).toContain(shortB1.id)
    expect(resetMsg.source.changes.map((c) => c.memoryId)).toContain(shortB2.id)
  })
})
