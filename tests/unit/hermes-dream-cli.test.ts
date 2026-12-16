import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
})
