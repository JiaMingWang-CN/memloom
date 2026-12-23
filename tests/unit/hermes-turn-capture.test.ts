import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { resolveMemoryConfig } from '../../src/core/config.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { runHermesHookCommand } from '../../src/hermes/hook-cli.ts'
import { resolveHermesDataPaths } from '../../src/hermes/paths.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import { captureHermesTurn } from '../../src/hermes/turn-capture.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'memloom-hermes-capture-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('Hermes turn capture (episodes + conditional worklog)', () => {
  it('writes redacted episode and worklog on file changes and deduplicates repeated (sessionId, turnId)', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'my-project')
    await fs.mkdir(repoPath, { recursive: true })
    const paths = resolveHermesDataPaths({ HERMES_HOME: hermesHome })

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const config = resolveMemoryConfig({})
    const engine = new MemoryEngine({ domain, config })
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    await domain.withWriteLock(() => engine.recover())

    const first = await captureHermesTurn(
      {
        sessionId: 'sess-cap-1',
        turnId: 'turn-1',
        workspaceRoot: repoPath,
        userMessage: 'Fix the authentication middleware in src/auth.ts',
        assistantResponse: 'Updated src/auth.ts to enforce strict JWT expiry validation.',
        toolEvents: [
          {
            toolName: 'edit_file',
            ok: true,
            touchedFiles: ['src/auth.ts'],
          },
        ],
      },
      {
        domain,
        engine,
        sessionStore,
        config,
        hermesHome: paths.hermesHome,
        hermesRoot: paths.hermesRoot,
      },
    )

    expect(first.skipped).toBe(false)
    expect(first.episodesWritten).toBeGreaterThanOrEqual(1)
    expect(first.worklogWritten).toBe(true)
    expect(first.pendingEpisodesCount).toBeGreaterThanOrEqual(1)

    // Replaying the exact same (sessionId, turnId) must be idempotently skipped
    const replay = await captureHermesTurn(
      {
        sessionId: 'sess-cap-1',
        turnId: 'turn-1',
        workspaceRoot: repoPath,
        userMessage: 'Fix the authentication middleware in src/auth.ts',
        assistantResponse: 'Updated src/auth.ts to enforce strict JWT expiry validation.',
        toolEvents: [
          {
            toolName: 'edit_file',
            ok: true,
            touchedFiles: ['src/auth.ts'],
          },
        ],
      },
      {
        domain,
        engine,
        sessionStore,
        config,
        hermesHome: paths.hermesHome,
        hermesRoot: paths.hermesRoot,
      },
    )

    expect(replay.skipped).toBe(true)
    expect(replay.episodesWritten).toBe(0)
    expect(replay.worklogWritten).toBe(false)

    await domain.close()
  })

  it('redacts strong secrets in captured episodes and worklogs', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'secret-repo')
    await fs.mkdir(repoPath, { recursive: true })
    const paths = resolveHermesDataPaths({ HERMES_HOME: hermesHome })

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const config = resolveMemoryConfig({})
    const engine = new MemoryEngine({ domain, config })
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    await domain.withWriteLock(() => engine.recover())

    const fakeApiKey = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456'
    const fakePem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----'

    const report = await captureHermesTurn(
      {
        sessionId: 'sess-secret',
        turnId: 'turn-secret-1',
        workspaceRoot: repoPath,
        userMessage: `不对，不要硬编码 key ${fakeApiKey}，请改成环境变量`,
        assistantResponse: `已改为环境变量，移除了私钥:\n${fakePem}`,
        toolEvents: [{ toolName: 'edit_file', ok: true, touchedFiles: ['src/config.ts'] }],
      },
      {
        domain,
        engine,
        sessionStore,
        config,
        hermesHome: paths.hermesHome,
        hermesRoot: paths.hermesRoot,
      },
    )

    expect(report.skipped).toBe(false)
    expect(report.episodesWritten).toBeGreaterThanOrEqual(1)

    const episodes = [...domain.table('episodes').entries()].map(([, ep]) => ep)
    expect(episodes.length).toBeGreaterThanOrEqual(1)
    const serializedEpisodes = JSON.stringify(episodes)
    expect(serializedEpisodes).not.toContain(fakeApiKey)
    expect(serializedEpisodes).not.toContain('BEGIN RSA PRIVATE KEY')

    const memories = [...domain.table('memories').entries()].map(([, mem]) => mem)
    const serializedMemories = JSON.stringify(memories)
    expect(serializedMemories).not.toContain(fakeApiKey)
    expect(serializedMemories).not.toContain('BEGIN RSA PRIVATE KEY')

    await domain.close()
  })

  it('skips subagent, cron, interrupted turns, pure transient tool failures, and invalid workspaces', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'filter-repo')
    await fs.mkdir(hermesHome, { recursive: true })
    await fs.mkdir(repoPath, { recursive: true })
    const paths = resolveHermesDataPaths({ HERMES_HOME: hermesHome })

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const config = resolveMemoryConfig({})
    const engine = new MemoryEngine({ domain, config })
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    await domain.withWriteLock(() => engine.recover())
    const deps = {
      domain,
      engine,
      sessionStore,
      config,
      hermesHome: paths.hermesHome,
      hermesRoot: paths.hermesRoot,
    }

    const cases = [
      {
        name: 'subagent',
        input: {
          sessionId: 's1',
          turnId: 't-sub',
          workspaceRoot: repoPath,
          userMessage: 'do work',
          assistantResponse: 'done',
          subagent: true,
        },
      },
      {
        name: 'cron',
        input: {
          sessionId: 's1',
          turnId: 't-cron',
          workspaceRoot: repoPath,
          userMessage: 'nightly',
          assistantResponse: 'ok',
          isCron: true,
        },
      },
      {
        name: 'interrupted',
        input: {
          sessionId: 's1',
          turnId: 't-int',
          workspaceRoot: repoPath,
          userMessage: 'long task',
          assistantResponse: '',
          interrupted: true,
        },
      },
      {
        name: 'no-workspace',
        input: {
          sessionId: 's1',
          turnId: 't-nows',
          workspaceRoot: hermesHome,
          userMessage: 'chat in gateway',
          assistantResponse: 'hello',
        },
      },
      {
        name: 'pure-transient-failure',
        input: {
          sessionId: 's1',
          turnId: 't-trans',
          workspaceRoot: repoPath,
          userMessage: '',
          assistantResponse: '',
          toolEvents: [
            { toolName: 'read_file', ok: false, errorCode: 'ENOENT', errorText: 'file not found' },
            {
              toolName: 'web_search',
              ok: false,
              errorCode: 'RATE_LIMIT',
              errorText: '429 rate limit',
            },
          ],
        },
      },
    ]

    for (const c of cases) {
      const res = await captureHermesTurn(c.input, deps)
      expect(res.skipped, `case ${c.name} should skip`).toBe(true)
      expect(res.episodesWritten, `case ${c.name} should write 0 episodes`).toBe(0)
    }

    expect(domain.table('episodes').size).toBe(0)
    await domain.close()
  })

  it('updates session captureTurn and pendingAutoDreamCheck via hook-cli capture-turn', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'cli-repo')
    await fs.mkdir(repoPath, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    const result = await runHermesHookCommand(
      'capture-turn',
      {
        sessionId: 'sess-cli-cap',
        turnId: 'turn-101',
        workspaceRoot: repoPath,
        userMessage: 'Refactor parser and add unit test',
        assistantResponse: 'Refactored src/parser.ts and added tests.',
        toolEvents: [{ toolName: 'edit_file', ok: true, touchedFiles: ['src/parser.ts'] }],
      },
      env,
    )

    expect(result.ok).toBe(true)
    expect(result.skipped).toBe(false)
    expect(result.episodesWritten).toBeGreaterThanOrEqual(1)

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const state = await sessionStore.read('sess-cli-cap')
    expect(state).toBeDefined()
    expect(state!.captureTurn).toBeGreaterThanOrEqual(1)
    expect(state!.pendingAutoDreamCheck).toBe(true)
  })

  it('falls back to sessionStore workspaceRoot anchor when input omits workspaceRoot, and skips when both are absent', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'anchor-repo')
    await fs.mkdir(repoPath, { recursive: true })
    const paths = resolveHermesDataPaths({ HERMES_HOME: hermesHome })

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const config = resolveMemoryConfig({})
    const engine = new MemoryEngine({ domain, config })
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    await domain.withWriteLock(() => engine.recover())

    const deps = {
      domain,
      engine,
      sessionStore,
      config,
      hermesHome: paths.hermesHome,
      hermesRoot: paths.hermesRoot,
    }

    // Without workspaceRoot and without session anchor -> skip
    const noAnchor = await captureHermesTurn(
      {
        sessionId: 'sess-no-anchor',
        turnId: 't1',
        userMessage: 'Remember to run pnpm test',
        assistantResponse: 'Noted.',
      },
      deps,
    )
    expect(noAnchor.skipped).toBe(true)
    expect(noAnchor.reason).toBe('no_effective_workspace')
    expect(noAnchor.episodesWritten).toBe(0)

    // Seed session anchor as render-system-prompt does
    await sessionStore.write({
      conversationId: 'sess-with-anchor',
      workspaceRoot: repoPath,
      scopeKey: repoPath,
      indexSources: [],
      captureTurn: 0,
      updatedAt: new Date().toISOString(),
    })

    // Input omits workspaceRoot (as real Hermes post_llm_call does) -> falls back to anchor
    const captured = await captureHermesTurn(
      {
        sessionId: 'sess-with-anchor',
        turnId: 't1',
        userMessage: 'Fix the flaky test in tests/auth.test.ts',
        assistantResponse: 'Updated tests/auth.test.ts to use fake timers.',
        toolEvents: [{ toolName: 'edit_file', ok: true, touchedFiles: ['tests/auth.test.ts'] }],
      },
      deps,
    )
    expect(captured.skipped).toBe(false)
    expect(captured.episodesWritten).toBeGreaterThanOrEqual(1)
    expect(captured.worklogWritten).toBe(true)

    const episodes = [...domain.table('episodes').entries()].map(([, ep]) => ep)
    expect(episodes.length).toBeGreaterThanOrEqual(1)
    expect(episodes[0]!.workspaceRoot).toBe(path.resolve(repoPath))

    await domain.close()
  })

  it('preserves cursor on write failure, keeps same-text distinct turns, rejects missing turnId, and drops duplicates on replay', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const repoPath = path.join(root, 'replay-repo')
    await fs.mkdir(repoPath, { recursive: true })
    const paths = resolveHermesDataPaths({ HERMES_HOME: hermesHome })

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const config = resolveMemoryConfig({})
    const engine = new MemoryEngine({ domain, config })
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    await domain.withWriteLock(() => engine.recover())
    const deps = {
      domain,
      engine,
      sessionStore,
      config,
      hermesHome: paths.hermesHome,
      hermesRoot: paths.hermesRoot,
    }

    // Missing stable turnId must skip instead of fabricating success
    const missingId = await captureHermesTurn(
      {
        sessionId: 'sess-replay',
        turnId: '   ',
        workspaceRoot: repoPath,
        userMessage: 'Run pnpm test',
        assistantResponse: 'Passed.',
      },
      deps,
    )
    expect(missingId.skipped).toBe(true)
    expect(missingId.reason).toBe('missing_turn_identity')
    expect(missingId.episodesWritten).toBe(0)

    const cursorBefore = domain.table('session_cursors').get('sess-replay')
    const originalAppend = engine.appendEpisode.bind(engine)
    let failOnce = true
    engine.appendEpisode = async (epInput) => {
      if (failOnce) {
        failOnce = false
        throw new Error('simulated episode write failure')
      }
      return originalAppend(epInput)
    }

    await expect(
      captureHermesTurn(
        {
          sessionId: 'sess-replay',
          turnId: 'turn-a',
          workspaceRoot: repoPath,
          userMessage: 'Run pnpm test',
          assistantResponse: 'Passed.',
        },
        deps,
      ),
    ).rejects.toThrow('simulated episode write failure')

    const cursorAfterFailure = domain.table('session_cursors').get('sess-replay')
    expect(cursorAfterFailure).toEqual(cursorBefore)

    const first = await captureHermesTurn(
      {
        sessionId: 'sess-replay',
        turnId: 'turn-a',
        workspaceRoot: repoPath,
        userMessage: 'Run pnpm test',
        assistantResponse: 'Passed.',
      },
      deps,
    )
    expect(first.skipped).toBe(false)

    // Same text, different stable turnId -> must be captured as a second distinct turn
    const second = await captureHermesTurn(
      {
        sessionId: 'sess-replay',
        turnId: 'turn-b',
        workspaceRoot: repoPath,
        userMessage: 'Run pnpm test',
        assistantResponse: 'Passed.',
      },
      deps,
    )
    expect(second.skipped).toBe(false)

    // Replaying turn-a -> must be deduplicated with 0 new writes
    const replay = await captureHermesTurn(
      {
        sessionId: 'sess-replay',
        turnId: 'turn-a',
        workspaceRoot: repoPath,
        userMessage: 'Run pnpm test',
        assistantResponse: 'Passed.',
      },
      deps,
    )
    const turnEpisodes = [...domain.table('episodes').entries()]
      .map(([, ep]) => ep)
      .filter((ep) => ep.sessionId === 'sess-replay' && ep.kind === 'turn')
    const distinctTurns = new Set(turnEpisodes.map((ep) => ep.turn)).size
    const replayedDuplicates = replay.episodesWritten
    expect(distinctTurns).toBe(2)
    expect(replayedDuplicates).toBe(0)
    expect(replay.skipped).toBe(true)
    expect(replay.reason).toBe('duplicate_turn')

    await domain.close()
  })
})
