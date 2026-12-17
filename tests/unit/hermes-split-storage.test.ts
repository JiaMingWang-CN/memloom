import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { createAgyTools } from '../../src/agy/tools.ts'
import {
  HERMES_HOST_CONTEXT_ARG_KEY,
  createHostContextNonce,
  resolveCallContext,
} from '../../src/agy/workspace-resolver.ts'
import { HERMES_EDITABLE_CONFIG_FIELDS, resolveMemoryConfig } from '../../src/core/config.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { OperationError } from '../../src/core/operations.ts'
import { contentDigest } from '../../src/core/storage-contract.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import {
  EpisodeId,
  MemoryId,
  type EpisodeRecord,
  type MemoryRecord,
} from '../../src/shared/types.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-hermes-split-'))
  tempDirs.push(dir)
  return dir
}

function makeMemoryRecord(overrides: Partial<MemoryRecord> & { id: MemoryId }): MemoryRecord {
  const now = new Date().toISOString()
  const base: MemoryRecord = {
    id: overrides.id,
    type: overrides.type ?? 'lesson',
    scope: overrides.scope ?? {
      kind: 'workspace',
      key: normalizeWorkspaceKey('/work/app'),
      root: '/work/app',
    },
    origin: overrides.origin ?? 'user',
    ownership: overrides.ownership ?? 'user',
    pinned: overrides.pinned ?? false,
    title: overrides.title ?? 'Default title',
    body: overrides.body ?? 'Default body',
    tags: overrides.tags ?? [],
    status: overrides.status ?? 'active',
    confidence: overrides.confidence ?? 0.9,
    importance: overrides.importance ?? 0.8,
    contentRevision: overrides.contentRevision ?? 1,
    statsRevision: overrides.statsRevision ?? 0,
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    matchCount: overrides.matchCount ?? 0,
    useCount: overrides.useCount ?? 0,
    sourceRefs: overrides.sourceRefs ?? [],
    sourceEpisodeIds: overrides.sourceEpisodeIds ?? [],
    supersedes: overrides.supersedes ?? [],
    contentHash: 'placeholder',
  }
  return {
    ...base,
    contentHash: contentDigest(base),
  }
}

function makeEpisodeRecord(id: string, workspaceRoot = '/work/app'): EpisodeRecord {
  return {
    id: EpisodeId(id),
    sessionId: 'sess-1',
    workspaceKey: normalizeWorkspaceKey(workspaceRoot),
    workspaceRoot,
    kind: 'turn',
    status: 'new',
    attempts: 0,
    turn: 1,
    sourceSeqs: [1],
    files: [],
    createdAt: new Date().toISOString(),
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('SplitFileMemoryDomain and Hermes host context', () => {
  it('shares global and workspace memories across two profiles while isolating bot memories and episodes', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'global.json')
    const profileAStorePath = path.join(root, 'profiles', 'bot-a', 'memory.json')
    const profileBStorePath = path.join(root, 'profiles', 'bot-b', 'memory.json')

    const profileA = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: profileAStorePath,
    })
    const profileB = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: profileBStorePath,
    })

    const globalPref = makeMemoryRecord({
      id: MemoryId('pref-shared-1'),
      type: 'preference',
      scope: { kind: 'global' },
      title: 'Reply concisely',
      body: 'Keep replies concise and direct.',
    })
    const wsLesson = makeMemoryRecord({
      id: MemoryId('ws-shared-1'),
      type: 'lesson',
      scope: {
        kind: 'workspace',
        key: normalizeWorkspaceKey('/work/app'),
        root: '/work/app',
      },
      title: 'Shared workspace lesson',
      body: 'Visible to both profiles.',
    })
    const botLessonA = makeMemoryRecord({
      id: MemoryId('bot-a-1'),
      type: 'lesson',
      scope: { kind: 'bot', key: 'bot-a', name: 'Bot A' },
      title: 'Profile A bot lesson',
      body: 'Only visible to profile A.',
    })
    const epA = makeEpisodeRecord('ep-a-1', '/work/app')

    await profileA.withWriteLock(async () => {
      await profileA.table('memories').put(globalPref.id, globalPref)
      await profileA.table('memories').put(wsLesson.id, wsLesson)
      await profileA.table('memories').put(botLessonA.id, botLessonA)
      await profileA.table('episodes').put(epA.id, epA)
    })

    const changed = await profileB.syncFromDiskIfChanged()
    expect(changed).toBe(true)

    expect(profileB.table('memories').get(globalPref.id)?.title).toBe('Reply concisely')
    expect(profileB.table('memories').get(wsLesson.id)?.title).toBe('Shared workspace lesson')
    expect(profileB.table('memories').get(botLessonA.id)).toBeUndefined()
    expect(profileB.table('episodes').get(epA.id)).toBeUndefined()

    const botLessonB = makeMemoryRecord({
      id: MemoryId('bot-b-1'),
      type: 'lesson',
      scope: { kind: 'bot', key: 'bot-b', name: 'Bot B' },
      title: 'Profile B bot lesson',
      body: 'Only visible to profile B.',
    })
    await profileB.table('memories').put(botLessonB.id, botLessonB)

    await profileA.syncFromDiskIfChanged()
    expect(profileA.table('memories').get(botLessonA.id)?.title).toBe('Profile A bot lesson')
    expect(profileA.table('memories').get(botLessonB.id)).toBeUndefined()
    expect(profileB.table('memories').get(botLessonB.id)?.title).toBe('Profile B bot lesson')

    await profileA.close()
    await profileB.close()
  })

  it('serializes concurrent global+bot writes from two SplitFileMemoryDomain instances without deadlock or lost updates', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'global.json')
    const profileAStorePath = path.join(root, 'profiles', 'bot-a', 'memory.json')
    const profileBStorePath = path.join(root, 'profiles', 'bot-b', 'memory.json')

    const profileA = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: profileAStorePath,
      lockTimeoutMs: 5000,
    })
    const profileB = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath: profileBStorePath,
      lockTimeoutMs: 5000,
    })

    const iterations = 6
    const ops: Promise<void>[] = []
    for (let i = 0; i < iterations; i += 1) {
      ops.push(
        profileA.withWriteLock(async () => {
          await profileA.table('memories').put(
            MemoryId(`global-a-${i}`),
            makeMemoryRecord({
              id: MemoryId(`global-a-${i}`),
              type: 'preference',
              scope: { kind: 'global' },
              title: `Global A ${i}`,
            }),
          )
          await profileA.table('memories').put(
            MemoryId(`bot-a-${i}`),
            makeMemoryRecord({
              id: MemoryId(`bot-a-${i}`),
              scope: { kind: 'bot', key: 'bot-a' },
              title: `Bot A ${i}`,
            }),
          )
        }),
      )
      ops.push(
        profileB.withWriteLock(async () => {
          await profileB.table('memories').put(
            MemoryId(`global-b-${i}`),
            makeMemoryRecord({
              id: MemoryId(`global-b-${i}`),
              type: 'preference',
              scope: { kind: 'global' },
              title: `Global B ${i}`,
            }),
          )
          await profileB.table('memories').put(
            MemoryId(`bot-b-${i}`),
            makeMemoryRecord({
              id: MemoryId(`bot-b-${i}`),
              scope: { kind: 'bot', key: 'bot-b' },
              title: `Bot B ${i}`,
            }),
          )
        }),
      )
    }

    await Promise.all(ops)
    await profileA.syncFromDiskIfChanged()
    await profileB.syncFromDiskIfChanged()

    for (let i = 0; i < iterations; i += 1) {
      expect(profileA.table('memories').get(MemoryId(`global-a-${i}`))).toBeDefined()
      expect(profileA.table('memories').get(MemoryId(`global-b-${i}`))).toBeDefined()
      expect(profileB.table('memories').get(MemoryId(`global-a-${i}`))).toBeDefined()
      expect(profileB.table('memories').get(MemoryId(`global-b-${i}`))).toBeDefined()
      expect(profileA.table('memories').get(MemoryId(`bot-a-${i}`))).toBeDefined()
      expect(profileB.table('memories').get(MemoryId(`bot-b-${i}`))).toBeDefined()
      expect(profileA.table('memories').get(MemoryId(`bot-b-${i}`))).toBeUndefined()
      expect(profileB.table('memories').get(MemoryId(`bot-a-${i}`))).toBeUndefined()
    }

    await profileA.close()
    await profileB.close()
  })

  it('moves memory across domains atomically when update changes scope.kind between bot and global', async () => {
    const root = await makeTempDir()
    const globalStorePath = path.join(root, 'global.json')
    const profileStorePath = path.join(root, 'profile.json')

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath,
      profileStorePath,
    })

    const id = MemoryId('move-me-1')
    const initial = makeMemoryRecord({
      id,
      type: 'preference',
      scope: { kind: 'bot', key: 'bot-a' },
      title: 'Initially bot',
    })
    await domain.table('memories').put(id, initial)

    await domain.table('memories').update(id, (cur) => {
      const next: MemoryRecord = {
        ...cur,
        scope: { kind: 'global' },
        contentRevision: cur.contentRevision + 1,
      }
      return { ...next, contentHash: contentDigest(next) }
    })

    const globalRaw = JSON.parse(await fs.readFile(globalStorePath, 'utf8')) as {
      memories: Record<string, MemoryRecord>
    }
    const profileRaw = JSON.parse(await fs.readFile(profileStorePath, 'utf8')) as {
      memories: Record<string, MemoryRecord>
    }

    expect(globalRaw.memories[id]?.scope.kind).toBe('global')
    expect(profileRaw.memories[id]).toBeUndefined()
    expect(domain.table('memories').size).toBe(1)

    await domain.close()
  })

  it('rejects mismatched profileDataDir in __hermesHostContext with MEMORY_FORBIDDEN_SCOPE', async () => {
    const dataDir = await makeTempDir()
    const otherProfileDir = await makeTempDir()
    const sessionStore = new AgySessionStateStore(path.join(dataDir, 'sessions'))
    const nonce = await createHostContextNonce(dataDir)

    await expect(
      resolveCallContext({
        args: {
          [HERMES_HOST_CONTEXT_ARG_KEY]: {
            nonce,
            workspaceRoot: '/work/app',
            profileDataDir: otherProfileDir,
            profileName: 'cloned-bot',
          },
        },
        dataDir,
        expectedProfileDataDir: dataDir,
        sessionStore,
      }),
    ).rejects.toMatchObject({
      name: 'OperationError',
      code: 'MEMORY_FORBIDDEN_SCOPE',
    })

    // Matching profileDataDir succeeds
    const ok = await resolveCallContext({
      args: {
        [HERMES_HOST_CONTEXT_ARG_KEY]: {
          nonce,
          workspaceRoot: '/work/app',
          profileDataDir: dataDir,
          profileName: 'bot-a',
        },
      },
      dataDir,
      expectedProfileDataDir: dataDir,
      sessionStore,
    })
    expect(ok.trustedHost).toBe(true)
    expect(ok.workspace?.key).toBe(normalizeWorkspaceKey('/work/app'))
  })

  it('supports Hermes editable config fields in createAgyTools with SplitFileMemoryDomain', async () => {
    const root = await makeTempDir()
    const dataDir = path.join(root, 'profiles', 'bot-a', 'memloom')
    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: path.join(root, 'memloom', 'global.json'),
      profileStorePath: path.join(dataDir, 'memory.json'),
    })
    const configStore = new AgyConfigStore(path.join(dataDir, 'config.json'))
    const sessionStore = new AgySessionStateStore(path.join(dataDir, 'sessions'))
    const engine = new MemoryEngine({
      domain,
      config: resolveMemoryConfig(),
    })
    await domain.withWriteLock(() => engine.recover())

    const tools = createAgyTools({
      domain,
      engine,
      configStore,
      sessionStore,
      dataDir,
      editableConfigFields: HERMES_EDITABLE_CONFIG_FIELDS,
      hostLabel: 'Hermes',
    })
    const configTool = tools.find((t) => t.name === 'memory_config')!

    const result = (await configTool.execute(
      {
        [HERMES_HOST_CONTEXT_ARG_KEY]: { nonce: 'ignored-by-strip', profileDataDir: dataDir },
        dreamModelMode: 'fixed',
        dreamProvider: 'openrouter',
        dreamModel: 'anthropic/claude-haiku-4.5',
        dreamReasoningEffort: 'medium',
        dreamMaxTokens: 2048,
        dreamMaxSessionsPerRun: 5,
      },
      { workspace: null, trustedHost: true, approvedScopeOverride: false },
    )) as { updated: string[]; config: Record<string, unknown> }

    expect(result.config.dreamModelMode).toBe('fixed')
    expect(result.config.dreamProvider).toBe('openrouter')
    expect(result.config.dreamModel).toBe('anthropic/claude-haiku-4.5')
    expect(result.config.dreamReasoningEffort).toBe('medium')
    expect(result.config.dreamMaxTokens).toBe(2048)
    expect(result.config.dreamMaxSessionsPerRun).toBe(5)

    await expect(
      configTool.execute(
        { maxActiveMemories: 100 },
        { workspace: null, trustedHost: true, approvedScopeOverride: false },
      ),
    ).rejects.toThrow(OperationError)

    await domain.close()
  })
})
