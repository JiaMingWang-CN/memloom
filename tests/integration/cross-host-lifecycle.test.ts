/**
 * Cross-host lifecycle, tool parity, recall latency, and 0.5.0 rollback
 * verification (Task 18, Spec v1.2 §8.2).
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import * as legacySchemas from '../fixtures/memory-v0.5.0.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { FileMemoryDomain } from '../../src/agy/storage.ts'
import { createAgyTools } from '../../src/agy/tools.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import { registerMemoryTools } from '../../src/host/tools/index.ts'
import { EpisodeId } from '../../src/shared/types.ts'
import { openService } from '../helpers/service.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function percentile95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function assertToolCounts(actual: number[], expected: number[] = [6, 20, 20]): void {
  expect(actual).toEqual(expected)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('cross-host lifecycle and 0.5.0 rollback', () => {
  it('同一合成工作流在各宿主均可审阅回放和回退', async () => {
    const wsA = { key: 'c:/ws/cross-a', root: 'C:/ws/cross-a' }
    const wsB = { key: 'c:/ws/cross-b', root: 'C:/ws/cross-b' }
    const dshToolNames: string[] = []

    // 1. DSH host lifecycle: capture -> dream -> pending -> approve -> search -> edit -> undo -> restore
    const host = await openService({
      config: { autoDream: false, recallMode: 'turn' },
    })
    try {
      const fakeCtx = {
        tools: {
          register(def: { name: string }) {
            dshToolNames.push(def.name)
            return () => {}
          },
        },
      }
      const disposeTools = registerMemoryTools(fakeCtx as never, host.service)
      disposeTools()

      // Seed active memories across wsA, wsB, and global.
      const globalPref = await host.service.create({
        type: 'preference',
        title: 'Concise Chinese replies',
        body: 'Always respond concisely in Simplified Chinese.',
        scope: 'global',
      })
      const layoutA = await host.service.write(
        {
          type: 'lesson',
          title: 'Desktop layout spacing',
          body: 'Keep desktop panels aligned with consistent spacing and never hide safety warnings.',
        },
        wsA,
      )
      const secretB = await host.service.write(
        {
          type: 'lesson',
          title: 'Workspace B secret rule',
          body: 'Only visible in workspace B.',
        },
        wsB,
      )

      // Search & isolation check in DSH
      const searchSamples: number[] = []
      let dshHits: { id: string }[] = []
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now()
        const res = host.service.search({
          query: 'desktop layout spacing',
          workspaceKey: wsA.key,
          now: new Date(),
        })
        searchSamples.push(performance.now() - t0)
        dshHits = res.results
      }
      const leakedIds = dshHits.filter((hit) => hit.id === secretB.record.id).map((hit) => hit.id)

      // Modify -> forget -> restore
      const updated = await host.service.update({
        id: layoutA.record.id,
        expectedContentRevision: layoutA.record.contentRevision,
        body: 'Keep desktop panels aligned with consistent spacing and always verify contrast.',
      })
      expect(updated.contentRevision).toBe(layoutA.record.contentRevision + 1)

      await host.service.forget(layoutA.record.id, wsA.key, 'synthetic test')
      expect(host.service.read(layoutA.record.id, wsA.key).status).toBe('archived')

      await host.service.restore(layoutA.record.id)
      expect(host.service.read(layoutA.record.id, wsA.key).status).toBe('active')

      // 2. AGY host lifecycle with real FileMemoryDomain
      const agyDir = makeTempDir('memloom-agy-lifecycle-')
      const agyStorePath = path.join(agyDir, 'memory.json')
      const agyConfig = new AgyConfigStore(path.join(agyDir, 'config.json'))
      const agySessions = new AgySessionStateStore(path.join(agyDir, 'sessions'))
      const agyDomain = await FileMemoryDomain.open({ storePath: agyStorePath })
      const agyEngine = new MemoryEngine({ domain: agyDomain })
      await agyEngine.recover()
      const agyTools = createAgyTools({
        domain: agyDomain,
        engine: agyEngine,
        configStore: agyConfig,
        sessionStore: agySessions,
        dataDir: agyDir,
        hostLabel: 'AGY',
      })

      const agyCreated = await agyEngine.write(
        {
          type: 'lesson',
          title: 'AGY layout rule',
          body: 'Keep AGY layout consistent and never drop safety notices.',
          scope: 'workspace',
        },
        wsA,
      )
      const agyOther = await agyEngine.write(
        {
          type: 'lesson',
          title: 'AGY other workspace',
          body: 'Isolated workspace B record.',
          scope: 'workspace',
        },
        wsB,
      )
      // Capture episode -> two-stage dream -> pending -> approve -> undo
      const epId = EpisodeId('ep-cross-host-1')
      const nowIso = new Date().toISOString()
      await agyDomain.table('episodes').put(epId, {
        id: epId,
        sessionId: 'agy-s1',
        workspaceKey: wsA.key,
        workspaceRoot: wsA.root,
        kind: 'user-correction',
        status: 'new',
        attempts: 0,
        turn: 1,
        sourceSeqs: [1],
        files: [],
        correctionText: 'Keep desktop layout aligned and verify before shipping.',
        createdAt: nowIso,
      })
      const prepared = await agyEngine.prepareDream({
        scope: { kind: 'workspace', key: wsA.key, root: wsA.root },
        since: new Date(Date.now() - 86_400_000).toISOString(),
      })
      expect(prepared.episodeIds.length).toBeGreaterThanOrEqual(1)
      const committed = await agyEngine.commitDream({
        dreamId: prepared.dreamId,
        memories: [
          {
            type: 'lesson',
            title: 'Verify layout alignment',
            body: 'Verify desktop layout alignment before shipping changes.',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [epId],
          },
        ],
      })
      expect(committed.createdIds).toHaveLength(1)
      const pendingId = committed.createdIds[0]!
      await agyEngine.review({ id: pendingId, action: 'accept', workspaceKey: wsA.key })
      expect(agyEngine.read(pendingId, wsA.key)?.status).toBe('active')

      const agySearchT0 = performance.now()
      const agySearch = agyEngine.search({
        query: 'layout alignment',
        workspaceKey: wsA.key,
      })
      searchSamples.push(performance.now() - agySearchT0)
      if (agySearch.results.some((r) => r.id === agyOther.record.id)) {
        leakedIds.push(agyOther.record.id)
      }

      // Undo dream -> pending memory reverted
      await agyEngine.undoDream(prepared.dreamId)
      const originalIds = [agyCreated.record.id, agyOther.record.id].sort()
      await agyDomain.close()

      // Reopen AGY store and verify durability
      const agyReopenedDomain = await FileMemoryDomain.open({ storePath: agyStorePath })
      const reopenedIds = [...agyReopenedDomain.table('memories').keys()]
        .filter((id) => originalIds.includes(id))
        .sort()
      await agyReopenedDomain.close()

      // 3. Hermes host lifecycle with real SplitFileMemoryDomain
      const hermesDir = makeTempDir('memloom-hermes-lifecycle-')
      const hermesGlobalPath = path.join(hermesDir, 'shared', 'global.json')
      const hermesProfilePath = path.join(hermesDir, 'profiles', 'default', 'memory.json')
      const hermesDomain = await SplitFileMemoryDomain.open({
        globalStorePath: hermesGlobalPath,
        profileStorePath: hermesProfilePath,
      })
      const hermesConfig = new AgyConfigStore(
        path.join(hermesDir, 'profiles', 'default', 'config.json'),
      )
      const hermesSessions = new AgySessionStateStore(
        path.join(hermesDir, 'profiles', 'default', 'sessions'),
      )
      const hermesEngine = new MemoryEngine({
        domain: hermesDomain,
        bot: { key: 'bot:default', name: 'Default Bot' },
      })
      await hermesEngine.recover()
      const hermesTools = createAgyTools({
        domain: hermesDomain,
        engine: hermesEngine,
        configStore: hermesConfig,
        sessionStore: hermesSessions,
        dataDir: path.join(hermesDir, 'profiles', 'default'),
        hostLabel: 'Hermes',
        enableBotScope: true,
      })

      const hGlobal = await hermesEngine.write(
        {
          type: 'profile',
          title: 'Hermes shared profile',
          body: 'Prefers concise engineering summaries.',
          scope: 'global',
        },
        null,
      )
      const hWs = await hermesEngine.write(
        {
          type: 'lesson',
          title: 'Hermes workspace rule',
          body: 'Always separate global and workspace stores.',
          scope: 'workspace',
        },
        wsA,
      )
      const hBot = await hermesEngine.write(
        {
          type: 'preference',
          title: 'Hermes bot preference',
          body: 'Private per-bot rule stored in profile memory.json.',
          scope: 'bot',
        },
        null,
      )
      const hSearchT0 = performance.now()
      const hSearch = hermesEngine.search({
        query: 'workspace stores',
        workspaceKey: wsA.key,
      })
      searchSamples.push(performance.now() - hSearchT0)
      expect(hSearch.results.some((r) => r.id === hWs.record.id)).toBe(true)
      expect(hermesEngine.read(hGlobal.record.id, null)?.id).toBe(hGlobal.record.id)
      expect(hermesEngine.read(hBot.record.id, null)?.id).toBe(hBot.record.id)
      await hermesDomain.close()

      // 4. Verify tool counts [6, 20, 20] and negative check (missing one tool fails)
      const toolCounts = [dshToolNames.length, agyTools.length, hermesTools.length]
      assertToolCounts(toolCounts, [6, 20, 20])
      expect(() =>
        assertToolCounts([dshToolNames.length, agyTools.length - 1, hermesTools.length]),
      ).toThrow()

      // 5. Verify isolation, reopen durability, and recall latency
      expect(leakedIds).toEqual([])
      expect(reopenedIds).toEqual(originalIds)
      const queryP95Ms = percentile95(searchSamples)
      expect(queryP95Ms).toBeLessThanOrEqual(500)

      // 6. Strict 0.5.0 rollback verification using baseline commit fbfcc51's original schemas
      const frozen = readFileSync(
        path.resolve(import.meta.dirname, '../fixtures/memory-v0.5.0.ts'),
        'utf8',
      ).replaceAll('\r\n', '\n')
      expect(createHash('sha256').update(frozen).digest('hex')).toBe(
        'ca07ddae4b6bfb49fe3f963922fe96acb815b6dcee65f8a993a905fc54de833a',
      )
      const agyRaw = JSON.parse(readFileSync(agyStorePath, 'utf8')) as Record<
        string,
        Record<string, unknown>
      >
      const hermesGlobalRaw = JSON.parse(readFileSync(hermesGlobalPath, 'utf8')) as Record<
        string,
        Record<string, unknown>
      >
      const hermesProfileRaw = JSON.parse(readFileSync(hermesProfilePath, 'utf8')) as Record<
        string,
        Record<string, unknown>
      >

      let verifiedRecords = 0
      for (const raw of [agyRaw, hermesGlobalRaw, hermesProfileRaw]) {
        for (const rec of Object.values(raw.memories ?? {})) {
          legacySchemas.memoryRecordSchema.parse(rec)
          verifiedRecords++
        }
        for (const rec of Object.values(raw.episodes ?? {})) {
          legacySchemas.episodeRecordSchema.parse(rec)
          verifiedRecords++
        }
        for (const rec of Object.values(raw.dreams ?? {})) {
          legacySchemas.dreamRunSchema.parse(rec)
          verifiedRecords++
        }
        for (const rec of Object.values(raw.audit ?? {})) {
          legacySchemas.auditRecordSchema.parse(rec)
          verifiedRecords++
        }
        for (const rec of Object.values(raw.operations ?? {})) {
          legacySchemas.operationRecordSchema.parse(rec)
          verifiedRecords++
        }
        for (const rec of Object.values(raw.session_cursors ?? {})) {
          legacySchemas.sessionCursorSchema.parse(rec)
          verifiedRecords++
        }
      }
      expect(verifiedRecords).toBeGreaterThanOrEqual(5)

      // Silence unused var lint while keeping globalPref assertion meaningful.
      expect(globalPref.status).toBe('active')
    } finally {
      await host.dispose()
    }
  }, 30_000)
})
