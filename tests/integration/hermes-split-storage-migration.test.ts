import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileMemoryDomain } from '../../src/agy/storage.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { contentDigest } from '../../src/core/storage-contract.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import { DreamId, EpisodeId, MemoryId, type MemoryRecord } from '../../src/shared/types.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-split-mig-'))
  tempDirs.push(dir)
  return dir
}

function makeRecord(overrides: Partial<MemoryRecord> & { id: MemoryId }): MemoryRecord {
  const now = overrides.updatedAt ?? '2026-12-10T00:00:00.000Z'
  const base: MemoryRecord = {
    id: overrides.id,
    type: overrides.type ?? 'lesson',
    scope: overrides.scope ?? {
      kind: 'workspace',
      key: normalizeWorkspaceKey('/work/shared-repo'),
      root: '/work/shared-repo',
    },
    origin: 'user',
    ownership: 'user',
    pinned: false,
    title: overrides.title ?? 'Title',
    body: overrides.body ?? 'Body',
    tags: [],
    status: 'active',
    confidence: 0.9,
    importance: 0.8,
    contentRevision: overrides.contentRevision ?? 1,
    statsRevision: 0,
    createdAt: overrides.createdAt ?? now,
    updatedAt: now,
    matchCount: 0,
    useCount: 0,
    sourceRefs: [],
    sourceEpisodeIds: [],
    supersedes: [],
    contentHash: 'placeholder',
  }
  return { ...base, contentHash: contentDigest(base) }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('Hermes SplitFileMemoryDomain shared workspaces & backup-first migration', () => {
  it('shares global and workspace memories across bots while isolating bot memories, episodes, and dreams', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'memloom', 'global.json')
    const alphaPath = path.join(root, 'profiles', 'alpha', 'memloom', 'memory.json')
    const betaPath = path.join(root, 'profiles', 'beta', 'memloom', 'memory.json')

    const domainA = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: alphaPath,
    })
    const domainB = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: betaPath,
    })
    const engineA = new MemoryEngine({ domain: domainA, bot: { key: 'alpha', name: 'Alpha' } })
    const engineB = new MemoryEngine({ domain: domainB, bot: { key: 'beta', name: 'Beta' } })
    await domainA.withWriteLock(() => engineA.recover())
    await domainB.withWriteLock(() => engineB.recover())

    const ws = { key: normalizeWorkspaceKey('/work/shared-repo'), root: '/work/shared-repo' }
    await domainA.withWriteLock(async () => {
      await engineA.write({ type: 'profile', title: 'User Role', body: 'Platform Eng' }, null)
      await engineA.write({ type: 'lesson', title: 'Shared Repo Rule', body: 'Use pnpm' }, ws)
      await engineA.write({ type: 'lesson', title: 'Alpha Private', body: 'Only alpha' }, null)
      await engineA.appendEpisode({
        sessionId: 's-alpha',
        scopeKind: 'workspace',
        workspaceKey: ws.key,
        workspaceRoot: ws.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Alpha private prompt',
      })
      await engineA.prepareDream({ scope: { kind: 'workspace', ...ws } })
    })

    await domainB.syncFromDiskIfChanged()
    engineB.syncSearchIndex()

    const bSearch = engineB.search({ query: 'Platform pnpm Alpha', workspaceKey: ws.key })
    expect(bSearch.results.map((r) => r.title).sort()).toEqual(['Shared Repo Rule', 'User Role'])
    expect(domainB.table('episodes').size).toBe(0)
    expect(domainB.table('dreams').size).toBe(0)

    const globalJson = JSON.parse(await fs.readFile(globalStorePath, 'utf8')) as {
      memories: Record<string, MemoryRecord>
      dreams: Record<string, unknown>
      episodes: Record<string, unknown>
    }
    expect(
      Object.values(globalJson.memories)
        .map((m) => m.title)
        .sort(),
    ).toEqual(['Shared Repo Rule', 'User Role'])
    expect(Object.keys(globalJson.dreams)).toHaveLength(0)
    expect(Object.keys(globalJson.episodes)).toHaveLength(0)

    await domainA.close()
    await domainB.close()
  })

  it('prevents cross-bot dream timeout orphaning in shared workspace', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'memloom', 'global.json')
    const alphaPath = path.join(root, 'profiles', 'alpha', 'memloom', 'memory.json')
    const betaPath = path.join(root, 'profiles', 'beta', 'memloom', 'memory.json')
    const ws = { key: normalizeWorkspaceKey('/work/shared-repo'), root: '/work/shared-repo' }

    let nowMs = Date.parse('2026-12-16T00:00:00.000Z')
    const clock = () => new Date(nowMs)

    const domainA = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: alphaPath,
      now: clock,
    })
    const domainB = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: betaPath,
      now: clock,
    })
    const engineA = new MemoryEngine({
      domain: domainA,
      bot: { key: 'alpha', name: 'Alpha' },
      now: clock,
      config: { dreamProcessingTimeoutMs: 60_000 },
    })
    const engineB = new MemoryEngine({
      domain: domainB,
      bot: { key: 'beta', name: 'Beta' },
      now: clock,
      config: { dreamProcessingTimeoutMs: 60_000 },
    })
    await domainA.withWriteLock(() => engineA.recover())
    await domainB.withWriteLock(() => engineB.recover())

    const ep = await domainA.withWriteLock(() =>
      engineA.appendEpisode({
        sessionId: 's-a',
        scopeKind: 'workspace',
        workspaceKey: ws.key,
        workspaceRoot: ws.root,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Alpha work',
      }),
    )
    const prepared = await domainA.withWriteLock(() =>
      engineA.prepareDream({ scope: { kind: 'workspace', ...ws } }),
    )
    expect(prepared.episodeIds).toEqual([ep!.id])

    // Advance clock past timeout; Bot B recover() must NOT touch Bot A's running dream
    nowMs += 120_000
    await domainB.syncFromDiskIfChanged()
    const bRec = await domainB.withWriteLock(() => engineB.recover())
    expect(bRec.expiredDreams).toBe(0)

    await domainA.syncFromDiskIfChanged()
    expect(domainA.table('dreams').get(DreamId(prepared.dreamId))?.status).toBe('running')
    expect(domainA.table('episodes').get(EpisodeId(ep!.id))?.status).toBe('processing')

    // Bot A recover() expires its own dream and releases its own episodes to failed-retryable
    const aRec = await domainA.withWriteLock(() => engineA.recover())
    expect(aRec.expiredDreams).toBe(1)
    expect(domainA.table('dreams').get(DreamId(prepared.dreamId))?.status).toBe('failed')
    expect(domainA.table('episodes').get(EpisodeId(ep!.id))?.status).toBe('failed-retryable')

    await domainA.close()
    await domainB.close()
  })

  it('backs up both stores before migrating legacy workspace memories, resolves conflicts by revision, and is idempotent', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'memloom', 'global.json')
    const profileStorePath = path.join(root, 'profiles', 'alpha', 'memloom', 'memory.json')
    const backupsDir = path.join(root, 'profiles', 'alpha', 'memloom', 'backups')

    // Seed legacy profile store with 2 workspace memories and 1 global memory
    const seedProfile = await FileMemoryDomain.open({ storePath: profileStorePath })
    const legacy1 = makeRecord({
      id: MemoryId('legacy-ws-1'),
      title: 'Legacy WS 1',
      body: 'Migrated from profile',
    })
    const conflictNewer = makeRecord({
      id: MemoryId('conflict-id'),
      title: 'Conflict Newer Rev',
      body: 'Rev 3 body',
      contentRevision: 3,
      updatedAt: '2026-12-12T00:00:00.000Z',
    })
    await seedProfile.table('memories').put(legacy1.id, legacy1)
    await seedProfile.table('memories').put(conflictNewer.id, conflictNewer)
    await seedProfile.close()

    // Seed shared store with older revision of conflict-id
    const seedGlobal = await FileMemoryDomain.open({ storePath: globalStorePath })
    const conflictOlder = makeRecord({
      id: MemoryId('conflict-id'),
      title: 'Conflict Older Rev',
      body: 'Rev 1 body',
      contentRevision: 1,
      updatedAt: '2026-12-11T00:00:00.000Z',
    })
    await seedGlobal.table('memories').put(conflictOlder.id, conflictOlder)
    await seedGlobal.close()

    const onWarn = vi.fn()
    const domain = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath,
      backupsDir,
      onWarn,
    })

    // Both backups created
    const backupFiles = await fs.readdir(backupsDir)
    expect(backupFiles.some((f) => f.includes('profile'))).toBe(true)
    expect(backupFiles.some((f) => f.includes('shared') || f.includes('global'))).toBe(true)

    // Higher revision won and warned
    expect(domain.table('memories').get(MemoryId('conflict-id'))?.title).toBe('Conflict Newer Rev')
    expect(domain.table('memories').get(MemoryId('legacy-ws-1'))?.title).toBe('Legacy WS 1')
    expect(onWarn).toHaveBeenCalled()

    // Profile store no longer holds migrated workspace memories
    const profileRaw = JSON.parse(await fs.readFile(profileStorePath, 'utf8')) as {
      memories: Record<string, MemoryRecord>
    }
    expect(Object.keys(profileRaw.memories)).toHaveLength(0)

    await domain.close()

    // Re-open is idempotent and creates no extra backups
    const beforeCount = (await fs.readdir(backupsDir)).length
    const domain2 = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath,
      backupsDir,
      onWarn,
    })
    expect((await fs.readdir(backupsDir)).length).toBe(beforeCount)
    expect(domain2.table('memories').size).toBe(2)
    await domain2.close()
  })

  it.each(['shared', 'profile'])(
    'recovers a failed %s commit without losing the source',
    async (failure) => {
      const root = await makeTempDir()
      const profileStorePath = path.join(root, 'memory.json')
      const globalStorePath = path.join(root, 'global.json')
      const seed = await FileMemoryDomain.open({ storePath: profileStorePath })
      const record = makeRecord({ id: MemoryId('legacy') })
      await seed.table('memories').put(record.id, record)
      await seed.close()

      const proto = FileMemoryDomain.prototype as unknown as { flushToDisk(): Promise<void> }
      const original = proto.flushToDisk
      const spy = vi.spyOn(proto, 'flushToDisk').mockImplementation(async function (
        this: FileMemoryDomain,
      ) {
        if (this.table('memories').size === (failure === 'shared' ? 1 : 0))
          throw new Error('disk full')
        await original.call(this)
      })
      try {
        await expect(
          SplitFileMemoryDomain.open({ profileStorePath, globalStorePath }),
        ).rejects.toThrow('disk full')
      } finally {
        spy.mockRestore()
      }
      const read = async (storePath: string) =>
        (
          JSON.parse(await fs.readFile(storePath, 'utf8')) as {
            memories: Record<string, MemoryRecord>
          }
        ).memories
      expect((await read(profileStorePath))[record.id]).toEqual(record)
      if (failure === 'profile') expect((await read(globalStorePath))[record.id]).toEqual(record)
      const reopened = await SplitFileMemoryDomain.open({ profileStorePath, globalStorePath })
      expect(await read(profileStorePath)).toEqual({})
      expect(await read(globalStorePath)).toEqual({ [record.id]: record })
      await reopened.close()
    },
  )

  it('aborts migration with zero mutations to online stores when backup fails', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'memloom', 'global.json')
    const profileStorePath = path.join(root, 'profiles', 'alpha', 'memloom', 'memory.json')
    const blockedBackupsPath = path.join(root, 'blocked-backups')

    const seedProfile = await FileMemoryDomain.open({ storePath: profileStorePath })
    await seedProfile
      .table('memories')
      .put(
        MemoryId('legacy-ws-blocked'),
        makeRecord({ id: MemoryId('legacy-ws-blocked'), title: 'Keep intact' }),
      )
    await seedProfile.close()

    const seedGlobal = await FileMemoryDomain.open({ storePath: globalStorePath })
    await seedGlobal.table('memories').put(
      MemoryId('global-keep'),
      makeRecord({
        id: MemoryId('global-keep'),
        type: 'preference',
        scope: { kind: 'global' },
        title: 'Global intact',
      }),
    )
    await seedGlobal.close()

    const profileBytesBefore = await fs.readFile(profileStorePath)
    const globalBytesBefore = await fs.readFile(globalStorePath)

    // Create a regular file at backupsDir so mkdir fails
    await fs.writeFile(blockedBackupsPath, 'not-a-directory', 'utf8')

    await expect(
      SplitFileMemoryDomain.open({
        globalStorePath,
        profileStorePath,
        backupsDir: blockedBackupsPath,
      }),
    ).rejects.toThrow()

    expect(await fs.readFile(profileStorePath)).toEqual(profileBytesBefore)
    expect(await fs.readFile(globalStorePath)).toEqual(globalBytesBefore)
  })
})
