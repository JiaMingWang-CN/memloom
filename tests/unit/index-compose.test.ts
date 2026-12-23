import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  IndexComposer,
  RECENT_TURN_LIMIT,
  renderBaseline,
  type MemoryIndexSourceService,
} from '../../src/host/indexing.ts'
import { coversWorklog, summarize } from '../../src/core/summary.ts'
import type { SearchRequest, SearchResult } from '../../src/host/search.ts'
import { MemoryId, type MemoryRecord } from '../../src/shared/types.ts'
import { makeMemoryRecord } from '../helpers/factory.ts'

const WS = { key: 'c:/ws/a', root: 'C:/ws/a' }
const OTHER_WS = { key: 'c:/ws/b', root: 'C:/ws/b' }
const NOW = new Date('2026-11-19T12:00:00.000Z')

function fakeContext(): Context {
  return {
    workingDirectory: { ensure: async () => WS.root },
  } as unknown as Context
}

class FakeService implements MemoryIndexSourceService {
  hits: SearchResult = { results: [], total: 0, truncated: false }
  constructor(public records: MemoryRecord[]) {}

  activeInScope(_workspaceKey: string | null): MemoryRecord[] {
    // Intentionally return every record: composeIndex itself must enforce scope.
    return this.records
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

function humanMessage(text: string): UserMessage {
  return {
    id: 'm',
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  } as unknown as UserMessage
}

function worklog(
  id: string,
  kind: 'turn' | 'daily',
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  return makeMemoryRecord({
    id: MemoryId(id),
    type: 'worklog',
    worklogKind: kind,
    scope: { kind: 'workspace', ...WS },
    title: `Title ${id}`,
    body: `BODY_SHOULD_NOT_APPEAR_${id}`,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    ...overrides,
  })
}

function preference(id: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return makeMemoryRecord({
    id: MemoryId(id),
    type: 'preference',
    scope: { kind: 'global' },
    title: `Preference ${id}`,
    body: 'short body',
    ...overrides,
  })
}

function composerFor(records: MemoryRecord[], indexMaxBytes?: number): IndexComposer {
  return new IndexComposer({
    ctx: fakeContext(),
    service: new FakeService(records),
    ...(indexMaxBytes === undefined ? {} : { indexMaxBytes }),
    now: () => NOW,
  })
}

describe('composeIndex recent work fallback', () => {
  it('falls back to active turn worklogs when no daily exists', async () => {
    const snapshot = await composerFor([
      worklog('turn-1', 'turn', { updatedAt: '2026-11-18T10:00:00.000Z' }),
      worklog('turn-2', 'turn', { updatedAt: '2026-11-18T09:00:00.000Z' }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries.filter((entry) => entry.type === 'worklog')).toHaveLength(2)
    expect(snapshot!.entries.map((entry) => entry.memoryId)).toEqual(['turn-1', 'turn-2'])
  })

  it('selects daily worklogs first and fills the rest with turn worklogs', async () => {
    const snapshot = await composerFor([
      worklog('daily-1', 'daily', { updatedAt: '2026-11-10T00:00:00.000Z' }),
      worklog('turn-1', 'turn', { updatedAt: '2026-11-18T10:00:00.000Z' }),
      worklog('turn-2', 'turn', { updatedAt: '2026-11-18T09:00:00.000Z' }),
      worklog('turn-3', 'turn', { updatedAt: '2026-11-18T08:00:00.000Z' }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    const worklogs = snapshot!.entries.filter((entry) => entry.type === 'worklog')
    expect(worklogs).toHaveLength(RECENT_TURN_LIMIT)
    expect(worklogs[0]!.memoryId).toBe('daily-1')
    expect(worklogs.map((entry) => entry.memoryId)).toEqual(['daily-1', 'turn-1', 'turn-2'])
  })

  it('never takes more than three recent turn worklogs', async () => {
    const snapshot = await composerFor([
      worklog('turn-1', 'turn', { updatedAt: '2026-11-18T01:00:00.000Z' }),
      worklog('turn-2', 'turn', { updatedAt: '2026-11-18T02:00:00.000Z' }),
      worklog('turn-3', 'turn', { updatedAt: '2026-11-18T03:00:00.000Z' }),
      worklog('turn-4', 'turn', { updatedAt: '2026-11-18T04:00:00.000Z' }),
      worklog('turn-5', 'turn', { updatedAt: '2026-11-18T05:00:00.000Z' }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries.map((entry) => entry.memoryId)).toEqual(['turn-5', 'turn-4', 'turn-3'])
  })

  it('excludes other workspaces, archived and expired records', async () => {
    const snapshot = await composerFor([
      worklog('turn-local', 'turn'),
      worklog('turn-other', 'turn', { scope: { kind: 'workspace', ...OTHER_WS } }),
      worklog('turn-archived', 'turn', { status: 'archived' }),
      worklog('turn-expired', 'turn', { expiresAt: '2026-11-19T00:00:00.000Z' }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries.map((entry) => entry.memoryId)).toEqual(['turn-local'])
  })

  it('renders a safe turn worklog summary with title, id, rev and date', async () => {
    const snapshot = await composerFor([
      worklog('turn-secret', 'turn', {
        title: 'Visible worklog title',
        body: '## Result\n2026-11-18 明白，已完成接口整理，当前状态：待批准。',
      }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries[0]!.summary).toContain('待批准')
    expect(snapshot!.entries[0]!.summary).not.toContain('明白')
    expect(snapshot!.entries[0]!.summary).not.toContain('2026-11-18')
    const rendered = renderBaseline(snapshot!)
    expect(rendered).toContain('Visible worklog title')
    expect(rendered).toContain('date: 2026-11-18')
    expect(rendered).toContain('待批准')
  })

  it('takes only the three most recent daily worklogs', async () => {
    const snapshot = await composerFor([
      worklog('daily-1', 'daily', { updatedAt: '2026-11-18T01:00:00.000Z' }),
      worklog('daily-2', 'daily', { updatedAt: '2026-11-18T02:00:00.000Z' }),
      worklog('daily-3', 'daily', { updatedAt: '2026-11-18T03:00:00.000Z' }),
      worklog('daily-4', 'daily', { updatedAt: '2026-11-18T04:00:00.000Z' }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries.map((entry) => entry.memoryId)).toEqual([
      'daily-4',
      'daily-3',
      'daily-2',
    ])
  })

  it('excludes turn worklogs created more than seven days ago', async () => {
    const snapshot = await composerFor([
      worklog('turn-old', 'turn', {
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-18T10:00:00.000Z',
      }),
      worklog('turn-new', 'turn', { createdAt: '2026-11-18T00:00:00.000Z' }),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries.map((entry) => entry.memoryId)).toEqual(['turn-new'])
  })

  it('keeps global preferences and turn worklogs independent', async () => {
    const snapshot = await composerFor([
      preference('pref-global'),
      worklog('turn-local', 'turn'),
    ]).composeIndex({}, [humanMessage('anything')])

    expect(snapshot).toBeDefined()
    expect(snapshot!.entries.map((entry) => entry.memoryId)).toEqual(['pref-global', 'turn-local'])
    expect(snapshot!.entries.find((entry) => entry.memoryId === 'pref-global')?.priority).toBe(100)
    expect(snapshot!.entries.filter((entry) => entry.type === 'worklog')).toHaveLength(1)
  })

  it('keeps turn worklogs at lowest priority (30) so budget cropping drops them first', async () => {
    const records = [
      preference('pref-priority'),
      worklog('turn-priority', 'turn', { title: 'T'.repeat(80) }),
    ]
    const wide = await composerFor(records).composeIndex({}, [humanMessage('anything')])
    const turnEntry = wide!.entries.find((entry) => entry.memoryId === 'turn-priority')
    expect(turnEntry?.priority).toBe(30)

    const tight = await composerFor(records, 400).composeIndex({}, [humanMessage('anything')])
    expect(tight).toBeDefined()
    expect(tight!.entries.map((entry) => entry.memoryId)).toEqual(['pref-priority'])
  })
})

describe('local summaries and worklog deduplication', () => {
  it('正文末尾禁令与待批准状态不可反转', async () => {
    const longPrefix = '本模块用于说明常规发布流程与本地检查步骤，不包含特殊限制。'.repeat(6)
    const ruleRecord = makeMemoryRecord({
      id: MemoryId('rule-end-prohibition'),
      type: 'lesson',
      scope: { kind: 'workspace', ...WS },
      title: '发布规则',
      body: `${longPrefix}禁止推送开发分支到远端仓库。`,
    })
    for (const [body, candidate] of [
      ['禁止推送开发分支。允许推送主分支。', '禁止推送主分支。允许推送开发分支。'],
      ['Never delete backups. Delete temp files.', 'Never delete temp files. Delete backups.'],
      ['Retry up to 3 times. Wait 5 seconds.', 'Retry up to 5 times. Wait 3 seconds.'],
    ] as const) {
      expect(summarize({ ...ruleRecord, body }, candidate)).not.toBe(candidate)
    }
    const summary = summarize(ruleRecord)
    expect(summary).toContain('禁止推送开发分支')
    expect(Array.from(summary).length).toBeLessThanOrEqual(120)

    const pendingWorklog = worklog('daily-pending', 'daily', {
      title: '明白，发布规格审阅',
      body: '## Result\n2026-11-18 已完成草案整理，当前状态：待批准。',
    })
    const status = summarize(pendingWorklog)
    expect(status).toContain('待批准')
    expect(status).not.toContain('已批准')
    expect(status).not.toContain('明白')
    expect(summarize(pendingWorklog, '发布规格已批准')).toContain('待批准')
    expect(summarize(pendingWorklog, '发布规格已批准')).not.toContain('已批准')

    // Mixed English, emoji, version, unit, comparator, negation
    const mixed = makeMemoryRecord({
      id: MemoryId('mixed-rule'),
      type: 'lesson',
      scope: { kind: 'workspace', ...WS },
      title: 'API Limit 🚀',
      body: 'Use v1.2.3 with latency <= 50ms and 99.5% uptime. Never bypass auth unless offline.',
    })
    const mixedSummary = summarize(mixed)
    expect(mixedSummary).toContain('Never bypass auth unless offline.')
    // Candidate introducing unseen protected number is rejected
    expect(summarize(mixed, 'Use v2.0.0 with latency <= 10ms.')).not.toContain('v2.0.0')

    // Overlong single protected sentence falls back to title + read guidance (no truncation)
    const overlong = makeMemoryRecord({
      id: MemoryId('overlong-rule'),
      type: 'lesson',
      scope: { kind: 'workspace', ...WS },
      title: '长规则标题',
      body: `不得修改核心协议参数${'且需要保留全部校验字段'.repeat(18)}。`,
    })
    const overlongSummary = summarize(overlong)
    expect(overlongSummary).toContain('长规则标题')
    expect(overlongSummary).toContain('memory_read')

    // Same session different turns & partial coverage stay separate (length 2)
    const dailyPartial = worklog('daily-partial', 'daily', {
      sourceEpisodeIds: ['ep-1' as never],
      sourceRefs: [{ sessionId: 's1', turn: 1 }],
      updatedAt: '2026-11-18T12:00:00.000Z',
    })
    const turnPartial = worklog('turn-partial', 'turn', {
      sourceEpisodeIds: ['ep-1' as never, 'ep-2' as never],
      sourceRefs: [{ sessionId: 's1', turn: 2 }],
      updatedAt: '2026-11-18T11:00:00.000Z',
    })
    expect(coversWorklog(dailyPartial, turnPartial)).toBe(false)
    const partialSnapshot = await composerFor([dailyPartial, turnPartial]).composeIndex({}, [
      humanMessage('progress'),
    ])
    const partialVisible = partialSnapshot!.entries.filter((entry) => entry.type === 'worklog')
    expect(partialVisible).toHaveLength(2)

    // Full episode coverage suppresses duplicate turn (length 1)
    const dailyCovered = worklog('daily-covered', 'daily', {
      sourceEpisodeIds: ['ep-1' as never, 'ep-2' as never],
      updatedAt: '2026-11-18T12:00:00.000Z',
    })
    expect(coversWorklog(dailyCovered, turnPartial)).toBe(true)
    const coveredSnapshot = await composerFor([dailyCovered, turnPartial]).composeIndex({}, [
      humanMessage('progress'),
    ])
    const coveredVisible = coveredSnapshot!.entries.filter((entry) => entry.type === 'worklog')
    expect(coveredVisible).toHaveLength(1)
    expect(coveredVisible[0]!.memoryId).toBe('daily-covered')

    // Only sessionId or mismatched coordinate types never suppress
    const dailySessionOnly = worklog('daily-sess', 'daily', {
      sourceRefs: [{ sessionId: 's1' }],
    })
    const turnSeq = worklog('turn-seq', 'turn', {
      sourceRefs: [{ sessionId: 's1', eventSeq: 1 }],
    })
    const dailyTurn = worklog('daily-turn', 'daily', {
      sourceRefs: [{ sessionId: 's1', turn: 1 }],
    })
    expect(coversWorklog(dailySessionOnly, turnSeq)).toBe(false)
    expect(coversWorklog(dailyTurn, turnSeq)).toBe(false)

    // Pure greeting worklog does not occupy an injection slot
    const greeting = worklog('turn-greeting', 'turn', {
      title: '你好',
      body: '你好，谢谢',
      updatedAt: '2026-11-18T12:00:00.000Z',
    })
    const withGreeting = await composerFor([greeting, preference('pref-keep')]).composeIndex({}, [
      humanMessage('anything'),
    ])
    expect(withGreeting!.entries.map((entry) => entry.memoryId)).toEqual(['pref-keep'])
  })
})
