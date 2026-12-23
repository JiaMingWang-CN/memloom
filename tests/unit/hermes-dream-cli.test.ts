import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { runHermesHookCommand } from '../../src/hermes/hook-cli.ts'
import { resolveHermesDataPaths } from '../../src/hermes/paths.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import { DreamId } from '../../src/shared/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'memloom-hermes-dream-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function seedEpisodes(
  env: NodeJS.ProcessEnv,
  repoPath: string,
  count: number,
): Promise<string[]> {
  const paths = resolveHermesDataPaths(env)
  const repoKey = normalizeWorkspaceKey(repoPath)
  const domain = await SplitFileMemoryDomain.open({
    globalStorePath: paths.globalStorePath,
    globalLockPath: paths.globalLockPath,
    profileStorePath: paths.profileStorePath,
    profileLockPath: paths.profileLockPath,
  })
  const engine = new MemoryEngine({ domain })
  const ids: string[] = []
  await domain.withWriteLock(async () => {
    await engine.recover()
    for (let i = 1; i <= count; i += 1) {
      const ep = await engine.appendEpisode({
        sessionId: 'sess-dream-seed',
        workspaceKey: repoKey,
        workspaceRoot: repoPath,
        kind: 'turn',
        turn: i,
        sourceSeqs: [i],
        files: [`src/file-${i}.ts`],
        prompt: `Always use pnpm instead of npm (turn ${i})`,
        assistantFinal: `Applied pnpm rule on src/file-${i}.ts`,
        outcome: 'completed',
      })
      if (ep) ids.push(ep.id)
    }
  })
  await domain.close()
  return ids
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('Hermes hook-cli dream lifecycle commands', () => {
  it('dream-check evaluates autoDream flag, workspace scope, and episode threshold', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'repo-check')
    await fs.mkdir(repoPath, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    await seedEpisodes(env, repoPath, 3)

    // Default autoDream=false -> shouldRun=false
    const disabled = await runHermesHookCommand('dream-check', { cwd: repoPath }, env)
    expect(disabled.shouldRun).toBe(false)

    // Enable autoDream + fixed model triad -> shouldRun=true
    const cfgStore = new AgyConfigStore(paths.configPath)
    await cfgStore.savePatch({
      autoDream: true,
      dreamModelMode: 'fixed',
      dreamProvider: 'openai',
      dreamModel: 'gpt-5-mini',
      dreamReasoningEffort: 'low',
    })

    const enabled = await runHermesHookCommand('dream-check', { cwd: repoPath }, env)
    expect(enabled.shouldRun).toBe(true)
    expect(enabled.pendingEpisodesCount).toBe(3)
    expect((enabled.dreamConfig as Record<string, unknown>).dreamProvider).toBe('openai')
    expect((enabled.dreamConfig as Record<string, unknown>).dreamReasoningEffort).toBe('low')
  })

  it('dream-prepare -> dream-commit stages proposals strictly as pending with provider=hermes', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'repo-commit')
    await fs.mkdir(repoPath, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    const seededIds = await seedEpisodes(env, repoPath, 2)

    const prepared = await runHermesHookCommand(
      'dream-prepare',
      { workspaceRoot: repoPath, trigger: 'auto' },
      env,
    )
    expect(prepared.ok).toBe(true)
    expect(typeof prepared.dreamId).toBe('string')
    expect(prepared.episodeIds).toEqual(expect.arrayContaining(seededIds))
    expect(typeof prepared.systemPrompt).toBe('string')
    expect(typeof prepared.userPrompt).toBe('string')
    expect(prepared.outputSchema).toBeDefined()

    const dreamId = prepared.dreamId as string
    const committed = await runHermesHookCommand(
      'dream-commit',
      {
        dreamId,
        memories: [
          {
            type: 'lesson',
            scope: 'workspace',
            title: 'Use pnpm in this workspace',
            body: 'Always run pnpm instead of npm to keep lockfiles consistent.',
            tags: ['pnpm', 'tooling'],
            confidence: 0.9,
            importance: 0.85,
            sourceEpisodeIds: [seededIds[0]],
          },
        ],
      },
      env,
    )
    expect(committed.ok).toBe(true)
    expect((committed.createdIds as string[]).length).toBe(1)

    // Verify stored memory is strictly pending and DreamRun.provider is 'hermes'
    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const memories = [...domain.table('memories').entries()].map(([, m]) => m)
    expect(memories).toHaveLength(1)
    expect(memories[0]!.status).toBe('pending')

    const run = domain.table('dreams').get(DreamId(dreamId))
    expect(run).toBeDefined()
    expect(run!.provider).toBe('hermes')
    expect(run!.status).toBe('completed')
    await domain.close()
  })

  it('dream-fail marks DreamRun failed and returns processing episodes to failed-retryable for re-claim', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'repo-fail')
    await fs.mkdir(repoPath, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    const seededIds = await seedEpisodes(env, repoPath, 2)

    const prepared = await runHermesHookCommand(
      'dream-prepare',
      { workspaceRoot: repoPath, trigger: 'auto' },
      env,
    )
    const dreamId = prepared.dreamId as string

    const failed = await runHermesHookCommand(
      'dream-fail',
      { dreamId, reason: 'LLM returned invalid JSON' },
      env,
    )
    expect(failed.ok).toBe(true)
    expect(failed.releasedEpisodes).toBe(2)

    // Verify DreamRun status=failed and episodes status=failed-retryable
    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const run = domain.table('dreams').get(DreamId(dreamId))
    expect(run?.status).toBe('failed')
    expect(run?.error).toContain('invalid JSON')
    for (const [, ep] of domain.table('episodes').entries()) {
      expect(ep.status).toBe('failed-retryable')
    }
    await domain.close()

    // Next dream-prepare must reclaim the exact same episodes
    const rePrepared = await runHermesHookCommand(
      'dream-prepare',
      { workspaceRoot: repoPath, trigger: 'manual' },
      env,
    )
    expect(rePrepared.episodeIds).toEqual(expect.arrayContaining(seededIds))
  })

  it('过期三条不能触发空 Dream', async () => {
    const fixedNow = new Date('2026-12-19T12:00:00.000Z')
    const nineDaysAgo = new Date(fixedNow.getTime() - 9 * 86_400_000).toISOString()
    const sevenDaysAgo = new Date(fixedNow.getTime() - 7 * 86_400_000).toISOString()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(fixedNow)

    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'repo-expired')
    const otherRepoPath = path.join(root, 'repo-other')
    await fs.mkdir(repoPath, { recursive: true })
    await fs.mkdir(otherRepoPath, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    const cfgStore = new AgyConfigStore(paths.configPath)
    await cfgStore.savePatch({
      autoDream: true,
      dreamLookbackDays: 7,
      autoDreamMinIntervalMs: 300_000,
    })

    // Seed 3 episodes 9 days ago in the target workspace
    const expiredIds = await seedEpisodes(env, repoPath, 3)
    const repoKey = normalizeWorkspaceKey(repoPath)
    const otherKey = normalizeWorkspaceKey(otherRepoPath)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const engine = new MemoryEngine({ domain, now: () => fixedNow })
    await domain.withWriteLock(async () => {
      await engine.recover()
      for (const id of expiredIds) {
        const ep = domain.table('episodes').get(id as never)
        if (ep) {
          await domain.table('episodes').put(id as never, { ...ep, createdAt: nineDaysAgo })
        }
      }
      // Mix in another workspace's fresh episode and an already-claimed processing episode
      const otherEp = await engine.appendEpisode({
        sessionId: 'sess-other',
        workspaceKey: otherKey,
        workspaceRoot: otherRepoPath,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Other workspace episode',
      })
      expect(otherEp).toBeDefined()
      const claimedEp = await engine.appendEpisode({
        sessionId: 'sess-claimed',
        workspaceKey: repoKey,
        workspaceRoot: repoPath,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Already claimed episode',
      })
      if (claimedEp) {
        await domain.table('episodes').put(claimedEp.id, {
          ...claimedEp,
          status: 'processing',
          dreamId: 'dream-existing',
          createdAt: fixedNow.toISOString(),
        })
      }
    })
    await domain.close()

    const expired = await runHermesHookCommand('dream-check', { cwd: repoPath }, env)
    expect(expired.pendingEpisodesCount).toBe(0)
    expect(expired.shouldRun).toBe(false)

    const autoEmpty = await runHermesHookCommand(
      'dream-prepare',
      { workspaceRoot: repoPath, trigger: 'auto' },
      env,
    )
    expect(autoEmpty.ok).toBe(true)
    expect(autoEmpty.reason).toBe('no_candidates')
    expect(autoEmpty.dreamId).toBeUndefined()

    const domainAfterEmpty = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    expect(domainAfterEmpty.table('dreams').size).toBe(0)

    // Add 1 boundary episode (exactly 7 days old) + 1 retryable fresh + 1 new fresh
    const boundaryEngine = new MemoryEngine({ domain: domainAfterEmpty, now: () => fixedNow })
    await domainAfterEmpty.withWriteLock(async () => {
      await boundaryEngine.recover()
      const bEp = await boundaryEngine.appendEpisode({
        sessionId: 'sess-boundary',
        workspaceKey: repoKey,
        workspaceRoot: repoPath,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Boundary episode',
      })
      if (bEp) {
        await domainAfterEmpty.table('episodes').put(bEp.id, {
          ...bEp,
          createdAt: sevenDaysAgo,
        })
      }
      const rEp = await boundaryEngine.appendEpisode({
        sessionId: 'sess-retry',
        workspaceKey: repoKey,
        workspaceRoot: repoPath,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Retryable episode',
      })
      if (rEp) {
        await domainAfterEmpty.table('episodes').put(rEp.id, {
          ...rEp,
          status: 'failed-retryable',
          createdAt: fixedNow.toISOString(),
        })
      }
      await boundaryEngine.appendEpisode({
        sessionId: 'sess-fresh',
        workspaceKey: repoKey,
        workspaceRoot: repoPath,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Fresh episode',
      })

      // Organize, cancelled, queued, and completed-empty runs MUST NOT trigger cooldown
      const recentAt = new Date(fixedNow.getTime() - 10_000).toISOString()
      for (const nonCooldown of [
        {
          id: DreamId('dream-org'),
          trigger: 'organize' as const,
          scopeKey: repoKey,
          status: 'completed' as const,
          startedAt: recentAt,
          finishedAt: recentAt,
          provider: 'hermes',
          model: 'm',
          episodes: 0,
          committed: 0,
          pending: 0,
        },
        {
          id: DreamId('dream-cancel'),
          trigger: 'auto' as const,
          scopeKey: repoKey,
          status: 'cancelled' as const,
          startedAt: recentAt,
          finishedAt: recentAt,
          provider: 'hermes',
          model: 'm',
          episodes: 3,
          committed: 0,
          pending: 0,
        },
        {
          id: DreamId('dream-queued'),
          trigger: 'auto' as const,
          scopeKey: repoKey,
          status: 'queued' as const,
          startedAt: recentAt,
          provider: 'hermes',
          model: 'm',
          episodes: 0,
          committed: 0,
          pending: 0,
        },
        {
          id: DreamId('dream-empty'),
          trigger: 'auto' as const,
          scopeKey: repoKey,
          status: 'completed' as const,
          startedAt: recentAt,
          finishedAt: recentAt,
          provider: 'hermes',
          model: 'm',
          episodes: 0,
          committed: 0,
          pending: 0,
        },
      ]) {
        await domainAfterEmpty.table('dreams').put(nonCooldown.id, nonCooldown)
      }
    })
    await domainAfterEmpty.close()

    const eligibleCheck = await runHermesHookCommand('dream-check', { cwd: repoPath }, env)
    expect(eligibleCheck.pendingEpisodesCount).toBe(3)
    expect(eligibleCheck.shouldRun).toBe(true)

    // Two concurrent triggers compete for the same batch: only one creates a DreamRun
    const [r1, r2] = await Promise.all([
      runHermesHookCommand('dream-prepare', { workspaceRoot: repoPath, trigger: 'auto' }, env),
      runHermesHookCommand('dream-prepare', { workspaceRoot: repoPath, trigger: 'auto' }, env),
    ])
    const winners = [r1, r2].filter((r) => typeof r.dreamId === 'string')
    const losers = [r1, r2].filter((r) => r.dreamId === undefined)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(losers[0]!.ok).toBe(true)
    expect(['no_candidates', 'already_running']).toContain(losers[0]!.reason)

    // Failed run (even with episodes=0 for legacy compatibility) MUST keep cooldown backoff
    const domainFail = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const failEngine = new MemoryEngine({ domain: domainFail, now: () => fixedNow })
    const recentFailAt = new Date(fixedNow.getTime() - 10_000).toISOString()
    await domainFail.withWriteLock(async () => {
      await failEngine.recover()
      await failEngine.appendEpisode({
        sessionId: 'sess-after-fail',
        workspaceKey: repoKey,
        workspaceRoot: repoPath,
        kind: 'turn',
        turn: 1,
        sourceSeqs: [1],
        prompt: 'Fresh episode after failure',
      })
      await domainFail.table('dreams').put(DreamId('dream-failed-backoff'), {
        id: DreamId('dream-failed-backoff'),
        trigger: 'auto',
        scopeKey: repoKey,
        status: 'failed',
        startedAt: recentFailAt,
        finishedAt: recentFailAt,
        provider: 'hermes',
        model: 'm',
        episodes: 0,
        committed: 0,
        pending: 0,
        error: 'timeout',
      })
    })
    await domainFail.close()

    const backoffCheck = await runHermesHookCommand('dream-check', { cwd: repoPath }, env)
    expect(backoffCheck.shouldRun).toBe(false)
    expect(backoffCheck.reason).toBe('cooldown_active')
  })
})
