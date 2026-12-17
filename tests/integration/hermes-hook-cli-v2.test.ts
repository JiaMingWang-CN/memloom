import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { runHermesHookCommand } from '../../src/hermes/hook-cli.ts'
import { resolveHermesDataPaths } from '../../src/hermes/paths.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-hook-v2-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('Hermes Hook CLI v2: split injection, workspace invalidation, botless capture/dream, and import-user-md', () => {
  it('render-system-prompt injects ONLY static (global + bot) memories and never pollutes session workspace anchor', async () => {
    const root = await makeTempDir()
    const workspaceBase = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'ops')
    const repoA = path.join(workspaceBase, 'repo-a')
    await fs.mkdir(repoA, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      profileStorePath: paths.profileStorePath,
    })
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'ops' } })
    await domain.withWriteLock(async () => {
      await engine.recover()
      await engine.write({ type: 'profile', title: 'User Bio', body: 'Principal SRE' }, null)
      await engine.write(
        { type: 'preference', title: 'Global Tone', body: 'Direct Chinese', scope: 'global' },
        null,
      )
      await engine.write(
        {
          type: 'lesson',
          title: 'Ops Bot Lesson',
          body: 'Verify PagerDuty alerts',
          scope: 'bot',
          importance: 0.9,
        },
        null,
      )
      await engine.write(
        {
          type: 'lesson',
          title: 'Repo A Secret',
          body: 'Never leak into system prompt',
          importance: 0.95,
        },
        { key: normalizeWorkspaceKey(repoA), root: repoA },
      )
    })
    await domain.close()

    const rendered = await runHermesHookCommand(
      'render-system-prompt',
      { sessionId: 'sess-static', cwd: repoA },
      env,
    )
    expect(rendered.ok).toBe(true)
    expect(rendered.botKey).toBe('ops')
    const indexText = String(rendered.indexText)
    expect(indexText).toContain('User Bio')
    expect(indexText).toContain('Global Tone')
    expect(indexText).toContain('Ops Bot Lesson')
    expect(indexText).not.toContain('Repo A Secret')

    // Session state must NOT have workspace A recorded by render-system-prompt
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const state = await sessionStore.read('sess-static')
    expect(state?.workspaceRoot).toBeUndefined()
  })

  it('pre-llm handles null -> A -> B -> null transitions with unconditional invalidation even when refreshIndexOnChange=false', async () => {
    const root = await makeTempDir()
    const workspaceBase = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'ops')
    const repoA = path.join(workspaceBase, 'repo-a')
    const repoB = path.join(workspaceBase, 'repo-b')
    await fs.mkdir(repoA, { recursive: true })
    await fs.mkdir(repoB, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      profileStorePath: paths.profileStorePath,
    })
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'ops' } })
    let idA = ''
    let idB = ''
    await domain.withWriteLock(async () => {
      await engine.recover()
      await engine.write({ type: 'profile', title: 'Global Bio', body: 'Not in pre-llm' }, null)
      const a = await engine.write(
        { type: 'lesson', title: 'Repo A Rule', body: 'Use pnpm in A', importance: 0.9 },
        { key: normalizeWorkspaceKey(repoA), root: repoA },
      )
      const b = await engine.write(
        { type: 'lesson', title: 'Repo B Rule', body: 'Use cargo in B', importance: 0.9 },
        { key: normalizeWorkspaceKey(repoB), root: repoB },
      )
      idA = a.record.id
      idB = b.record.id
    })
    await domain.close()

    // Step 1: null -> null => no context
    const step1 = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-trans', isFirstTurn: true, userMessage: 'hello' },
      env,
    )
    expect(step1.ok).toBe(true)
    expect(step1.context).toBeUndefined()
    expect(step1.workspaceKey).toBeNull()

    // Step 2: null -> A (even with isFirstTurn: false, refreshIndexOnChange: false) => baseline for A, no global bio
    const step2 = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-trans', isFirstTurn: false, cwd: repoA, userMessage: 'pnpm' },
      env,
    )
    expect(step2.context).toBeDefined()
    expect(String(step2.context)).toContain(idA)
    expect(String(step2.context)).not.toContain('Global Bio')
    expect(step2.workspaceKey).toBe(normalizeWorkspaceKey(repoA))

    // Step 3: A -> B => unconditional reset with A invalidations + B entries
    const step3 = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-trans', isFirstTurn: false, cwd: repoB, userMessage: 'cargo' },
      env,
    )
    expect(step3.context).toBeDefined()
    expect(String(step3.context)).toContain('## 已失效（请勿继续依赖）')
    expect(String(step3.context)).toContain(`${idA} (rev: 1)`)
    expect(String(step3.context)).toContain(idB)
    expect(step3.workspaceKey).toBe(normalizeWorkspaceKey(repoB))

    // Step 4: B -> null => unconditional reset with B invalidations + exitedWorkspace notice + cleared workspaceRoot
    const step4 = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-trans', isFirstTurn: false, userMessage: 'chat without repo' },
      env,
    )
    expect(step4.context).toBeDefined()
    expect(String(step4.context)).toContain('## 已失效（请勿继续依赖）')
    expect(String(step4.context)).toContain(`${idB} (rev: 1)`)
    expect(String(step4.context)).toContain('已退出工作区')
    expect(step4.workspaceKey).toBeNull()

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const afterExit = await sessionStore.read('sess-trans')
    expect(afterExit?.workspaceRoot).toBeUndefined()
  })

  it('captures turns and runs bot-scoped dream without a workspace, rejecting workspace proposals', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'default')
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    // Enable autoDream
    await runHermesHookCommand(
      'cli-cmd',
      { approvedByHuman: true, action: 'config', args: { op: 'set', patch: { autoDream: true } } },
      env,
    )

    // Capture 3 bot-scoped turns without cwd
    for (let i = 1; i <= 3; i += 1) {
      const cap = await runHermesHookCommand(
        'capture-turn',
        {
          sessionId: 'sess-chat',
          turnId: `t-${i}`,
          userMessage: `以后不要用缩写，第 ${i} 条纠正`,
          assistantResponse: `好的，记住第 ${i} 条规则。`,
        },
        env,
      )
      expect(cap.skipped).toBe(false)
      expect(Number(cap.episodesWritten)).toBeGreaterThanOrEqual(1)
    }

    const check = await runHermesHookCommand('dream-check', {}, env)
    expect(check.shouldRun).toBe(true)
    expect(check.scope).toEqual({ kind: 'bot', key: 'default', name: 'default' })

    const prep = await runHermesHookCommand('dream-prepare', { trigger: 'auto' }, env)
    expect(prep.ok).toBe(true)
    const dreamId = String(prep.dreamId)
    const episodeIds = prep.episodeIds as string[]
    expect(episodeIds.length).toBeGreaterThanOrEqual(3)

    // Rejects workspace proposal in bot-scoped dream
    await expect(
      runHermesHookCommand(
        'dream-commit',
        {
          dreamId,
          memories: [
            {
              type: 'lesson',
              scope: 'workspace',
              title: 'Disallowed ws',
              body: 'Should fail',
              confidence: 0.9,
              importance: 0.8,
              sourceEpisodeIds: [episodeIds[0]],
            },
          ],
        },
        env,
      ),
    ).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN_SCOPE' })

    // Accepts global(profile) + bot(lesson) proposals
    const committed = await runHermesHookCommand(
      'dream-commit',
      {
        dreamId,
        memories: [
          {
            type: 'profile',
            scope: 'global',
            title: 'User prefers full words',
            body: 'User avoids abbreviations',
            confidence: 0.9,
            importance: 0.85,
            sourceEpisodeIds: [episodeIds[0]],
          },
          {
            type: 'lesson',
            scope: 'bot',
            title: 'Bot spelling rule',
            body: 'Spell out technical terms in full',
            confidence: 0.9,
            importance: 0.8,
            sourceEpisodeIds: [episodeIds[1]],
          },
        ],
      },
      env,
    )
    expect((committed.createdIds as string[]).length).toBe(2)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      profileStorePath: paths.profileStorePath,
    })
    try {
      const mems = [...domain.table('memories').entries()].map(([, r]) => r)
      expect(
        mems.some(
          (r) => r.scope.kind === 'global' && r.type === 'profile' && r.status === 'pending',
        ),
      ).toBe(true)
      expect(
        mems.some((r) => r.scope.kind === 'bot' && r.type === 'lesson' && r.status === 'pending'),
      ).toBe(true)
    } finally {
      await domain.close()
    }
  })

  it('imports USER.md as global profile without modifying original file and rejects strong secrets', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'ops')
    const memoriesDir = path.join(hermesHome, 'memories')
    await fs.mkdir(memoriesDir, { recursive: true })
    const userMdPath = path.join(memoriesDir, 'USER.md')
    const originalContent = '# About Me\nI am a distributed systems engineer working in Beijing.\n'
    await fs.writeFile(userMdPath, originalContent, 'utf8')
    const env = { HERMES_HOME: hermesHome }

    const res = await runHermesHookCommand(
      'cli-cmd',
      { approvedByHuman: true, action: 'import-user-md', args: {} },
      env,
    )
    expect(res.ok).toBe(true)
    expect(res.imported).toBeGreaterThanOrEqual(1)
    // Original USER.md is untouched
    expect(await fs.readFile(userMdPath, 'utf8')).toBe(originalContent)

    // Strong secret file is rejected
    const secretMd = path.join(root, 'SECRET_USER.md')
    await fs.writeFile(
      secretMd,
      'My private key:\n-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef123456\n-----END OPENSSH PRIVATE KEY-----\n',
      'utf8',
    )
    await expect(
      runHermesHookCommand(
        'cli-cmd',
        { approvedByHuman: true, action: 'import-user-md', args: { inputPath: secretMd } },
        env,
      ),
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_CONTENT' })
  })
})
