import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkDreamHealth, renderDreamHealth } from '../../src/host/dream-health.ts'
import { buildDreamPrompt } from '../../src/host/dream-prompt.ts'
import { buildMemoryHealth, computeHealthForScope } from '../../src/core/memory-health.ts'
import { writeOutcomeSafe } from '../../src/shared/dream-outcomes.ts'
import { recordHealthStageSafe } from '../../src/shared/health-cache.ts'
import type { EpisodeId } from '../../src/shared/types.ts'
import { openStore } from '../helpers/runner.ts'

const WORKSPACE = { kind: 'workspace', key: 'ws-a', root: 'C:/ws/a' } as const

async function addEpisode(
  store: Awaited<ReturnType<typeof openStore>>['store'],
  options: { turn: number; toolName?: string; toolError?: string },
): Promise<EpisodeId> {
  const episode = await store.appendEpisode({
    sessionId: 'session-1',
    workspaceKey: 'ws-a',
    workspaceRoot: 'C:/ws/a',
    kind: options.toolName === undefined ? 'turn' : 'tool-failure',
    turn: options.turn,
    sourceSeqs: [options.turn],
    prompt: `prompt ${options.turn}`,
    files: [],
    ...(options.toolName === undefined ? {} : { toolName: options.toolName }),
    ...(options.toolError === undefined ? {} : { toolError: options.toolError }),
  })
  if (episode === undefined) throw new Error('episode was not stored')
  return episode.id
}

describe('dream health', () => {
  it('health counts', async () => {
    const { store } = await openStore()
    const sourceId = await addEpisode(store, {
      turn: 1,
      toolName: 'web_fetch',
      toolError: 'WEB_PROVIDER_ERROR',
    })
    await addEpisode(store, { turn: 2, toolName: 'web_fetch', toolError: 'WEB_PROVIDER_ERROR' })
    await addEpisode(store, { turn: 3 })

    await store.create({
      type: 'worklog',
      worklogKind: 'daily',
      title: 'Daily summary 2026-11-19',
      body: 'A daily summary.',
      scope: WORKSPACE,
      status: 'active',
      origin: 'system',
      sourceEpisodeIds: [sourceId],
    })
    await store.create({
      type: 'lesson',
      title: 'Always run typecheck first',
      body: 'Run typecheck before building.',
      scope: WORKSPACE,
      status: 'active',
    })
    await store.create({
      type: 'lesson',
      title: 'Always run typecheck first',
      body: 'Run typecheck before building.',
      scope: WORKSPACE,
      status: 'pending',
      origin: 'dream',
      sourceEpisodeIds: [sourceId],
    })

    const health = checkDreamHealth(store, WORKSPACE)

    expect(health.pendingEpisodes).toBe(3)
    expect(health.duplicateToolFailures).toBe(2)
    expect(health.pendingProposals).toBe(1)
    expect(health.duplicatePendingTitles).toEqual(['Always run typecheck first'])
    expect(health.missingDaily).toBe(false)
    expect(health.activeByType).toEqual({
      lesson: 1,
      worklog: 1,
      wiki: 0,
      preference: 0,
      profile: 0,
    })
    expect(health.issues).toHaveLength(4)
    expect(renderDreamHealth(health).split('\n')).toHaveLength(4)
  })

  it('health empty', async () => {
    const { store } = await openStore()
    const episodeId = await addEpisode(store, { turn: 1 })
    await store.create({
      type: 'worklog',
      worklogKind: 'daily',
      title: 'Daily summary 2026-11-19',
      body: 'A daily summary.',
      scope: WORKSPACE,
      status: 'active',
      origin: 'system',
      sourceEpisodeIds: [episodeId],
    })
    // A processed episode is not pending any more.
    await store.updateEpisode(episodeId, { status: 'processed' })

    const health = checkDreamHealth(store, WORKSPACE)

    expect(health.pendingEpisodes).toBe(0)
    expect(health.duplicateToolFailures).toBe(0)
    expect(health.pendingProposals).toBe(0)
    expect(health.duplicatePendingTitles).toEqual([])
    expect(health.missingDaily).toBe(false)
    expect(health.activeByType).toEqual({
      lesson: 0,
      worklog: 1,
      wiki: 0,
      preference: 0,
      profile: 0,
    })
    expect(health.issues).toEqual([])
    expect(renderDreamHealth(health)).toBe('')
  })

  it('redacts secrets in duplicate pending titles', async () => {
    const { store } = await openStore()
    const episodeId = await addEpisode(store, { turn: 1 })
    const title = 'Deploy with password=hunter2'
    await store.create({
      type: 'lesson',
      title,
      body: 'Deploy notes.',
      scope: WORKSPACE,
      status: 'active',
    })
    await store.create({
      type: 'lesson',
      title,
      body: 'Deploy notes.',
      scope: WORKSPACE,
      status: 'pending',
      origin: 'dream',
      sourceEpisodeIds: [episodeId],
    })

    const health = checkDreamHealth(store, WORKSPACE)
    expect(health.duplicatePendingTitles).toEqual(['Deploy with [REDACTED]'])
    expect(health.issues.join('\n')).not.toContain('hunter2')
    expect(health.issues.join('\n')).toContain('[REDACTED]')

    const prompt = buildDreamPrompt({ episodes: store.episodeList(), related: [], health })
    expect(prompt).not.toContain('hunter2')
    expect(prompt).toContain('[REDACTED]')
  })

  it('模型端不得看到其他项目路径或统计', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-health-test-'))
    try {
      const wsA = { kind: 'workspace', key: 'ws-a', root: 'C:/secret-alpha/proj-a' } as const
      const wsB = { kind: 'workspace', key: 'ws-b', root: 'C:/secret-beta/other-project' } as const
      const otherRoot = wsB.root
      const baseNow = Date.parse('2026-12-19T12:00:00.000Z')

      // 1. Empty store -> no evidence
      const empty = await openStore()
      const emptyHealth = buildMemoryHealth({
        store: empty.store,
        scope: wsA,
        now: baseNow,
        host: 'agy',
      })
      const noEvidence = emptyHealth.capture
      expect(noEvidence.code).toBe('unknown')
      expect(emptyHealth.connection.code).toBe('empty_store')
      expect(emptyHealth.lastSuccessAt).toBeNull()
      expect(emptyHealth.sentBytes).toBeNull()
      expect(emptyHealth.overdue).toBe(false)
      expect(emptyHealth.outcome).toBeUndefined()

      // 2. Two projects in the same physical store: wsA has log-only, wsB has private records & episodes
      const { store } = await openStore()
      const alphaEp = await store.appendEpisode({
        sessionId: 'sess-a',
        workspaceKey: wsA.key,
        workspaceRoot: wsA.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Working on alpha log',
        files: [],
      })
      if (alphaEp) await store.updateEpisode(alphaEp.id, { status: 'processed' })
      await store.create({
        type: 'worklog',
        worklogKind: 'daily',
        title: 'Alpha log',
        body: 'Daily log for alpha.',
        scope: wsA,
        status: 'active',
        origin: 'system',
        ...(alphaEp ? { sourceEpisodeIds: [alphaEp.id] } : {}),
      })
      await store.create({
        type: 'lesson',
        title: 'Beta secret lesson',
        body: `Secret inside ${otherRoot}`,
        scope: wsB,
        status: 'active',
      })
      await store.appendEpisode({
        sessionId: 'sess-b',
        workspaceKey: wsB.key,
        workspaceRoot: wsB.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: `Working in ${otherRoot}`,
        files: [`${otherRoot}/secret.ts`],
      })

      const scopedA = buildMemoryHealth({ store, scope: wsA, now: baseNow, host: 'dsh' })
      const modelText = JSON.stringify(scopedA)
      expect(modelText).not.toContain(otherRoot)
      expect(modelText).not.toContain('ws-b')
      expect(scopedA.scopeCounts.active).toBe(1)
      expect(scopedA.scopeCounts.episodes).toBe(0)

      // 3. 23h59m vs 24h01m overdue boundary
      const ep23h59 = await openStore()
      const created23 = await ep23h59.store.appendEpisode({
        sessionId: 's-1',
        workspaceKey: wsA.key,
        workspaceRoot: wsA.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'almost overdue',
        files: [],
      })
      const createdAt23 = created23 ? Date.parse(created23.createdAt) : baseNow
      const at23h59 = createdAt23 + (23 * 60 + 59) * 60 * 1000
      const at24h01 = createdAt23 + (24 * 60 + 1) * 60 * 1000
      const overdueFlags = [
        buildMemoryHealth({ store: ep23h59.store, scope: wsA, now: at23h59, host: 'dsh' }).overdue,
        buildMemoryHealth({ store: ep23h59.store, scope: wsA, now: at24h01, host: 'dsh' }).overdue,
      ]
      expect(overdueFlags).toEqual([false, true])

      // 4. Disabled & pending review & cooldown
      const disabledHealth = buildMemoryHealth({
        store: ep23h59.store,
        scope: wsA,
        now: at24h01,
        config: {
          enabled: true,
          autoDream: false,
          autoCaptureEpisodes: true,
          dreamCooldownMs: 60_000,
          dreamLookbackDays: 7,
          dreamMinEpisodes: 1,
          recallMode: 'turn',
        },
        host: 'dsh',
      })
      expect(disabledHealth.dream.code).toBe('disabled')
      expect(disabledHealth.overdue).toBe(true)

      const pendingStore = await openStore()
      const pendingEp = await pendingStore.store.appendEpisode({
        sessionId: 'sess-p',
        workspaceKey: wsA.key,
        workspaceRoot: wsA.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Draft lesson source',
        files: [],
      })
      if (pendingEp) await pendingStore.store.updateEpisode(pendingEp.id, { status: 'processed' })
      await pendingStore.store.create({
        type: 'lesson',
        title: 'Draft lesson',
        body: 'Pending review draft.',
        scope: wsA,
        status: 'pending',
        origin: 'dream',
        ...(pendingEp ? { sourceEpisodeIds: [pendingEp.id] } : {}),
      })
      expect(
        buildMemoryHealth({ store: pendingStore.store, scope: wsA, now: baseNow }).dream.code,
      ).toBe('pending_review')

      // 5. Default export scope differences: AGY global vs Hermes bot
      const agyGlobal = buildMemoryHealth({
        store,
        scope: { kind: 'global' },
        now: baseNow,
        host: 'agy',
      })
      expect(agyGlobal.backup.code).toBe('global_only')

      const hermesBot = buildMemoryHealth({
        store,
        scope: { kind: 'bot', key: 'default', name: 'default' },
        now: baseNow,
        host: 'hermes',
      })
      expect(hermesBot.backup.code).toBe('bot_only')

      // 6. Corrupt cache degrades safely without throwing; valid outcome attaches cleanly
      const cacheScope = `ws:${wsA.key}`
      const corruptDir = path.join(tmpRoot, 'health-cache')
      await fs.mkdir(corruptDir, { recursive: true })
      await recordHealthStageSafe(tmpRoot, cacheScope, 'recall', {
        code: 'shown',
        at: '2026-12-19T11:00:00.000Z',
        count: 2,
        sentBytes: 512,
        lastSuccessAt: '2026-12-19T11:00:00.000Z',
      })
      await writeOutcomeSafe(tmpRoot, wsA.key, 'dream-1', {
        created: 1,
        updated: 0,
        duplicates: 0,
        unused: 0,
        empty: false,
        pending: 1,
        activated: 0,
      })
      const withCache = await computeHealthForScope({
        store,
        scope: wsA,
        cacheRoot: tmpRoot,
        latestDreamId: 'dream-1',
        now: baseNow,
        host: 'dsh',
      })
      expect(withCache.recall.code).toBe('shown')
      expect(withCache.sentBytes).toBe(512)
      expect(withCache.lastSuccessAt).toBe('2026-12-19T11:00:00.000Z')
      expect(withCache.outcome?.created).toBe(1)

      // Overwrite cache files with invalid JSON -> must not throw and degrades to null/undefined
      const entries = await fs.readdir(corruptDir, { recursive: true })
      for (const rel of entries) {
        if (String(rel).endsWith('.json')) {
          await fs.writeFile(path.join(corruptDir, String(rel)), '{corrupt json', 'utf8')
        }
      }
      const afterCorrupt = await computeHealthForScope({
        store,
        scope: wsA,
        cacheRoot: tmpRoot,
        latestDreamId: 'dream-1',
        now: baseNow,
        host: 'dsh',
      })
      expect(afterCorrupt.sentBytes).toBeNull()
      expect(afterCorrupt.lastSuccessAt).toBeNull()
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
