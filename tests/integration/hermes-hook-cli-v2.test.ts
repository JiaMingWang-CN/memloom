import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { MEMORY_INDEX_SOURCE_KIND } from '../../src/shared/types.ts'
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
  vi.useRealTimers()
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function confirm(
  result: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  if (result.ticket !== undefined) {
    const confirmed = await runHermesHookCommand('confirm-delivery', { ticket: result.ticket }, env)
    expect(confirmed).toEqual({ ok: true })
  }
  return result
}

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

    const maxPromptChars = Array.from([rendered.rulesText, indexText].join('\n\n')).length
    const limited = await confirm(
      await runHermesHookCommand(
        'render-system-prompt',
        { sessionId: 'sess-static', maxPromptChars: maxPromptChars - 1 },
        env,
      ),
      env,
    )
    expect(limited.indexText).toContain('User Bio')
    expect(limited.indexText).toContain('Global Tone')
    expect(limited.indexText).not.toContain('Ops Bot Lesson')
    expect(String(limited.indexText).endsWith('</system-reminder>')).toBe(true)
    const saved = await sessionStore.read('sess-static')
    const changes = saved?.staticIndexSources?.[0]?.changes
    expect(changes).toHaveLength(2)
    for (const change of changes ?? []) expect(limited.indexText).toContain(change.memoryId)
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

    // Delay A after reading session state. B must not be overwritten when A resumes.
    const open = SplitFileMemoryDomain.open.bind(SplitFileMemoryDomain)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const spy = vi.spyOn(SplitFileMemoryDomain, 'open').mockImplementationOnce(async (options) => {
      entered()
      await gate
      return open(options)
    })
    const late = runHermesHookCommand(
      'pre-llm',
      { sessionId: 'race', turnId: 'a', cwd: repoA, userMessage: 'pnpm' },
      env,
    )
    try {
      await waiting
      const early = await confirm(
        await runHermesHookCommand(
          'pre-llm',
          { sessionId: 'race', turnId: 'b', cwd: repoB, userMessage: 'cargo' },
          env,
        ),
        env,
      )
      expect(early.context).toContain(idB)
    } finally {
      release()
      spy.mockRestore()
    }
    expect((await late).context).toBeUndefined()
    expect((await new AgySessionStateStore(paths.sessionsDir).read('race'))?.workspaceRoot).toBe(
      repoB,
    )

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
    const step2 = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-trans', isFirstTurn: false, cwd: repoA, userMessage: 'pnpm' },
        env,
      ),
      env,
    )
    expect(step2.context).toBeDefined()
    expect(String(step2.context)).toContain(idA)
    expect(String(step2.context)).not.toContain('Global Bio')
    expect(step2.workspaceKey).toBe(normalizeWorkspaceKey(repoA))

    // Step 3: A -> B => unconditional reset with A invalidations + B entries
    const step3 = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-trans', isFirstTurn: false, cwd: repoB, userMessage: 'cargo' },
        env,
      ),
      env,
    )
    expect(step3.context).toBeDefined()
    expect(String(step3.context)).toContain('## 已失效（请勿继续依赖）')
    expect(String(step3.context)).toContain(`${idA} (rev: 1)`)
    expect(String(step3.context)).toContain(idB)
    expect(step3.workspaceKey).toBe(normalizeWorkspaceKey(repoB))

    // Step 4: B -> null => unconditional reset with B invalidations + exitedWorkspace notice + cleared workspaceRoot
    const step4 = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-trans', isFirstTurn: false, userMessage: 'chat without repo' },
        env,
      ),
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

  it('换区裁掉的第三条不应记为可见', async () => {
    const root = await makeTempDir()
    const workspaceBase = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'ops')
    const repoA = path.join(workspaceBase, 'repo-a')
    const repoB = path.join(workspaceBase, 'repo-b')
    await fs.mkdir(repoA, { recursive: true })
    await fs.mkdir(repoB, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    await runHermesHookCommand(
      'cli-cmd',
      {
        approvedByHuman: true,
        action: 'config',
        args: { op: 'set', patch: { indexMaxBytes: 1024, refreshIndexOnChange: true } },
      },
      env,
    )

    const longBody = (label: string) =>
      `${label} requires keeping strict validation checks enabled across every workspace build step and checking rendered bytes before saving session state cleanly.`

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      profileStorePath: paths.profileStorePath,
    })
    const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'ops' } })
    const wsAIds: string[] = []
    const wsBIds: string[] = []
    await domain.withWriteLock(async () => {
      await engine.recover()
      await engine.write(
        { type: 'preference', scope: 'global', title: 'Static Pref', body: 'Keep concise' },
        null,
      )
      for (let i = 1; i <= 4; i += 1) {
        const a = await engine.write(
          {
            type: 'lesson',
            title: `Repo A Rule ${i}`,
            body: longBody(`repo-a-${i}`),
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(repoA), root: repoA },
        )
        wsAIds.push(a.record.id)
        const b = await engine.write(
          {
            type: 'lesson',
            title: `Repo B Rule ${i}`,
            body: longBody(`repo-b-${i}`),
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(repoB), root: repoB },
        )
        wsBIds.push(b.record.id)
      }
    })
    await domain.close()

    await confirm(
      await runHermesHookCommand(
        'render-system-prompt',
        { sessionId: 'sess-p0-1', cwd: repoA },
        env,
      ),
      env,
    )
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const staticBefore = (await sessionStore.read('sess-p0-1'))?.staticIndexSources

    await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-p0-1', isFirstTurn: true, cwd: repoA, userMessage: 'rules' },
        env,
      ),
      env,
    )

    const switched = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-p0-1', isFirstTurn: false, cwd: repoB, userMessage: 'rules' },
        env,
      ),
      env,
    )
    const text = String(switched.context ?? '')
    const sentIds = [...text.matchAll(/^- \[[^\]]+\] .*?\(id: ([^,]+), rev: \d+\)/gm)].map(
      (match) => match[1]!,
    )

    const stateAfter = await sessionStore.read('sess-p0-1')
    const savedIds = stateAfter?.indexSources[0]?.changes.map((change) => change.memoryId) ?? []
    const previousOnlyIdsInNewBody = sentIds.filter((id) => wsAIds.includes(id))

    expect(savedIds).toEqual(sentIds)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1024)
    expect(previousOnlyIdsInNewBody).toEqual([])
    expect(wsBIds.some((id) => sentIds.includes(id))).toBe(true)
    // Workspace reset must not rewrite the static group.
    expect(stateAfter?.staticIndexSources).toEqual(staticBefore)
  })

  it('历史 release 不应遮住本轮 layout', async () => {
    vi.useFakeTimers()
    const baseMs = Date.parse('2026-12-19T00:00:00.000Z')
    vi.setSystemTime(baseMs)

    const root = await makeTempDir()
    const workspaceBase = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'ops')
    const repoA = path.join(workspaceBase, 'repo-cooldown')
    await fs.mkdir(repoA, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    await runHermesHookCommand(
      'cli-cmd',
      {
        approvedByHuman: true,
        action: 'config',
        args: {
          op: 'set',
          patch: {
            indexMaxBytes: 4096,
            refreshIndexOnChange: true,
            refreshMinIntervalMs: 60_000,
          },
        },
      },
      env,
    )

    const addRule = async (title: string) => {
      const domain = await SplitFileMemoryDomain.open({
        globalStorePath: paths.globalStorePath,
        profileStorePath: paths.profileStorePath,
      })
      const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'ops' } })
      await domain.withWriteLock(async () => {
        await engine.recover()
        await engine.write(
          {
            type: 'lesson',
            title,
            body: `Always verify ${title} before proceeding.`,
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(repoA), root: repoA },
        )
      })
      await domain.close()
    }

    await addRule('rule-0')
    await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-cooldown', isFirstTurn: true, cwd: repoA, userMessage: 'layout' },
        env,
      ),
      env,
    )

    await addRule('rule-1')
    vi.setSystemTime(baseMs + 1_000)
    const firstRefresh = String(
      (
        await confirm(
          await runHermesHookCommand(
            'pre-llm',
            { sessionId: 'sess-cooldown', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
            env,
          ),
          env,
        )
      ).context ?? '',
    )
    expect(firstRefresh).toContain('rule-1')

    await addRule('rule-2')
    vi.setSystemTime(baseMs + 2_000)
    const secondRefresh = String(
      (
        await runHermesHookCommand(
          'pre-llm',
          { sessionId: 'sess-cooldown', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
          env,
        )
      ).context ?? '',
    )
    expect(secondRefresh).toBe('')

    await addRule('rule-3')
    vi.setSystemTime(baseMs + 3_000)
    const thirdRefresh = String(
      (
        await runHermesHookCommand(
          'pre-llm',
          { sessionId: 'sess-cooldown', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
          env,
        )
      ).context ?? '',
    )
    expect(thirdRefresh).toBe('')

    vi.setSystemTime(baseMs + 61_000)
    const after60s = String(
      (
        await runHermesHookCommand(
          'pre-llm',
          { sessionId: 'sess-cooldown', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
          env,
        )
      ).context ?? '',
    )
    expect(after60s).toContain('rule-3')
  })

  it('普通刷新触发预算 reset 时也不得绕过冷却间隔', async () => {
    vi.useFakeTimers()
    const baseMs = Date.parse('2026-12-19T01:00:00.000Z')
    vi.setSystemTime(baseMs)

    const root = await makeTempDir()
    const workspaceBase = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'ops')
    const repoA = path.join(workspaceBase, 'repo-reset-cooldown')
    await fs.mkdir(repoA, { recursive: true })
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)

    await runHermesHookCommand(
      'cli-cmd',
      {
        approvedByHuman: true,
        action: 'config',
        args: {
          op: 'set',
          patch: {
            indexMaxBytes: 4096,
            refreshMaxBytes: 10,
            refreshIndexOnChange: true,
            refreshMinIntervalMs: 60_000,
          },
        },
      },
      env,
    )

    const addRule = async (title: string) => {
      const domain = await SplitFileMemoryDomain.open({
        globalStorePath: paths.globalStorePath,
        profileStorePath: paths.profileStorePath,
      })
      const engine = new MemoryEngine({ domain, bot: { key: 'ops', name: 'ops' } })
      await domain.withWriteLock(async () => {
        await engine.recover()
        await engine.write(
          {
            type: 'lesson',
            title,
            body: `Always verify ${title} before proceeding with budget reset check.`,
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(repoA), root: repoA },
        )
      })
      await domain.close()
    }

    await addRule('base-rule')
    await confirm(
      await runHermesHookCommand(
        'pre-llm',
        { sessionId: 'sess-reset-cd', isFirstTurn: true, cwd: repoA, userMessage: 'layout' },
        env,
      ),
      env,
    )

    await addRule('reset-rule-1')
    vi.setSystemTime(baseMs + 1_000)
    const firstReset = String(
      (
        await confirm(
          await runHermesHookCommand(
            'pre-llm',
            { sessionId: 'sess-reset-cd', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
            env,
          ),
          env,
        )
      ).context ?? '',
    )
    expect(firstReset).toContain('reset-rule-1')

    await addRule('reset-rule-2')
    vi.setSystemTime(baseMs + 5_000)
    const blockedReset = String(
      (
        await runHermesHookCommand(
          'pre-llm',
          { sessionId: 'sess-reset-cd', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
          env,
        )
      ).context ?? '',
    )
    expect(blockedReset).toBe('')

    vi.setSystemTime(baseMs + 61_000)
    const afterCooldown = String(
      (
        await runHermesHookCommand(
          'pre-llm',
          { sessionId: 'sess-reset-cd', isFirstTurn: false, cwd: repoA, userMessage: 'layout' },
          env,
        )
      ).context ?? '',
    )
    expect(afterCooldown).toContain('reset-rule-2')
  })

  it('延迟捕获仍应计入同一成功轮: pre-llm stages pending delivery and confirms only on matching ticket', async () => {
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
    let idBot = ''
    await domain.withWriteLock(async () => {
      await engine.recover()
      const botRes = await engine.write(
        { type: 'lesson', scope: 'bot', title: 'Bot Rule', body: 'Stay concise', importance: 0.9 },
        null,
      )
      const a = await engine.write(
        { type: 'lesson', title: 'Repo A Rule', body: 'Use pnpm in A', importance: 0.9 },
        { key: normalizeWorkspaceKey(repoA), root: repoA },
      )
      const b = await engine.write(
        { type: 'lesson', title: 'Repo B Rule', body: 'Use cargo in B', importance: 0.9 },
        { key: normalizeWorkspaceKey(repoB), root: repoB },
      )
      idBot = botRes.record.id
      idA = a.record.id
      idB = b.record.id
    })
    await domain.close()

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    // Render static group (returns ticket; not committed until confirmed)
    const rendered = await runHermesHookCommand(
      'render-system-prompt',
      { sessionId: 'sess-confirm', cwd: repoA },
      env,
    )
    expect(rendered.ticket).toBeDefined()
    const staticPending = await sessionStore.read('sess-confirm')
    expect(staticPending?.staticIndexSources).toBeUndefined()
    const staticConfirm = await runHermesHookCommand(
      'confirm-delivery',
      { ticket: rendered.ticket },
      env,
    )
    expect(staticConfirm).toEqual({ ok: true })
    const staticConfirmed = await sessionStore.read('sess-confirm')
    expect(staticConfirmed?.staticIndexSources?.[0]?.changes.map((c) => c.memoryId)).toContain(
      idBot,
    )

    // Seed a supplemental (non-project) source on the session to verify A -> B only resets workspace group
    await sessionStore.update('sess-confirm', (current) => ({
      ...current!,
      supplementalIndexSources: [
        {
          kind: MEMORY_INDEX_SOURCE_KIND,
          form: 'memory-index',
          mode: 'baseline',
          protocolVersion: 1,
          baselineId: 'supp-1',
          scopeKey: 'supplemental:ops',
          changes: [
            {
              action: 'add',
              memoryId: idBot,
              contentRevision: 1,
              digest: 'd-supp',
            },
          ],
          invalidations: [],
        },
      ],
    }))

    // First workspace injection (repo A): staged as pendingDelivery until confirm-delivery
    const stepA = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-confirm', isFirstTurn: true, cwd: repoA, userMessage: 'pnpm' },
      env,
    )
    expect(String(stepA.context)).toContain(idA)
    expect(stepA.ticket).toBeDefined()
    const beforeConfirm = await sessionStore.read('sess-confirm')
    expect(beforeConfirm?.indexSources).toEqual([])
    expect(beforeConfirm?.pendingDelivery).toBeDefined()

    // Stale/mismatched ticket must be rejected
    const badConfirm = await runHermesHookCommand(
      'confirm-delivery',
      { ticket: { session: 'sess-confirm', epoch: 'wrong', nonce: 'wrong' } },
      env,
    )
    expect(badConfirm).toEqual({ ok: false })

    // Next pre-llm while previous delivery is unconfirmed must replay reset (new ticket invalidates old)
    const replayA = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-confirm', isFirstTurn: false, cwd: repoA, userMessage: 'pnpm' },
      env,
    )
    expect(String(replayA.context)).toContain(idA)
    expect(replayA.ticket).toBeDefined()
    expect(await runHermesHookCommand('confirm-delivery', { ticket: stepA.ticket }, env)).toEqual({
      ok: false,
    })
    expect(await runHermesHookCommand('confirm-delivery', { ticket: replayA.ticket }, env)).toEqual(
      { ok: true },
    )

    const confirmedA = await sessionStore.read('sess-confirm')
    expect(confirmedA?.indexSources[0]?.changes.map((c) => c.memoryId)).toContain(idA)
    expect(confirmedA?.workspaceRoot).toBe(path.resolve(repoA))

    // Switch A -> B: only workspace group resets; static and supplemental stay intact
    const staticBefore = confirmedA?.staticIndexSources
    const suppBefore = confirmedA?.supplementalIndexSources
    const stepB = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-confirm', isFirstTurn: false, cwd: repoB, userMessage: 'cargo' },
      env,
    )
    expect(String(stepB.context)).toContain(idB)
    expect(await runHermesHookCommand('confirm-delivery', { ticket: stepB.ticket }, env)).toEqual({
      ok: true,
    })
    const confirmedB = await sessionStore.read('sess-confirm')
    expect(confirmedB?.indexSources[0]?.changes.map((c) => c.memoryId)).toContain(idB)
    expect(confirmedB?.staticIndexSources).toEqual(staticBefore)
    expect(confirmedB?.supplementalIndexSources).toEqual(suppBefore)
    expect(confirmedB?.workspaceRoot).toBe(path.resolve(repoB))
  })

  it('capture-turn reports missing_turn_identity when turnId is empty', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'profiles', 'default') }
    const res = await runHermesHookCommand(
      'capture-turn',
      {
        sessionId: 'sess-no-turn',
        turnId: '',
        userMessage: 'hello',
        assistantResponse: 'world',
      },
      env,
    )
    expect(res.ok).toBe(true)
    expect(res.skipped).toBe(true)
    expect(res.reason).toBe('missing_turn_identity')
  })

  it('共享 conversation_id 不能继承其他物理会话索引', async () => {
    const root = await makeTempDir()
    const workspaceBase = await makeTempDir()
    const hermesRoot = path.join(root, 'hermes')
    const envBotA = { HERMES_HOME: path.join(hermesRoot, 'profiles', 'bot-a') }
    const envBotB = { HERMES_HOME: path.join(hermesRoot, 'profiles', 'bot-b') }
    const pathsA = resolveHermesDataPaths(envBotA)
    const pathsB = resolveHermesDataPaths(envBotB)
    const repoA = path.join(workspaceBase, 'repo-a')
    const repoB = path.join(workspaceBase, 'repo-b')
    await fs.mkdir(repoA, { recursive: true })
    await fs.mkdir(repoB, { recursive: true })

    let idBotA = ''
    let idBotB = ''
    let idRepoA = ''
    let idRepoB = ''
    let idGlobal = ''

    const domainA = await SplitFileMemoryDomain.open({
      globalStorePath: pathsA.globalStorePath,
      globalLockPath: pathsA.globalLockPath,
      profileStorePath: pathsA.profileStorePath,
      profileLockPath: pathsA.profileLockPath,
    })
    const engineA = new MemoryEngine({ domain: domainA, bot: { key: 'bot-a', name: 'bot-a' } })
    await domainA.withWriteLock(async () => {
      await engineA.recover()
      idGlobal = (
        await engineA.write(
          {
            type: 'preference',
            scope: 'global',
            title: '全局中文偏好 🌐',
            body: '涉及部署回滚时始终用简洁中文回复并标注风险。',
          },
          null,
        )
      ).record.id
      idBotA = (
        await engineA.write(
          {
            type: 'lesson',
            scope: 'bot',
            title: 'Bot-A 排障经验 🚀',
            body: '处理告警队列时先检查死信数量。',
            importance: 0.9,
          },
          null,
        )
      ).record.id
      idRepoA = (
        await engineA.write(
          {
            type: 'lesson',
            title: 'Repo-A 编译约定 📦',
            body: '项目 A 使用 pnpm 构建并校验类型。',
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(repoA), root: repoA },
        )
      ).record.id
      idRepoB = (
        await engineA.write(
          {
            type: 'lesson',
            title: 'Repo-B 发布约定 🔧',
            body: '项目 B 使用 cargo test 回归验证。',
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(repoB), root: repoB },
        )
      ).record.id
    })
    await domainA.close()

    const domainB = await SplitFileMemoryDomain.open({
      globalStorePath: pathsB.globalStorePath,
      globalLockPath: pathsB.globalLockPath,
      profileStorePath: pathsB.profileStorePath,
      profileLockPath: pathsB.profileLockPath,
    })
    const engineB = new MemoryEngine({ domain: domainB, bot: { key: 'bot-b', name: 'bot-b' } })
    await domainB.withWriteLock(async () => {
      await engineB.recover()
      idBotB = (
        await engineB.write(
          {
            type: 'lesson',
            scope: 'bot',
            title: 'Bot-B 审计经验 🛡️',
            body: '审核权限变更时核对最小权限边界。',
            importance: 0.9,
          },
          null,
        )
      ).record.id
    })
    await domainB.close()

    const sharedConv = 'shared-conv-1'
    const extractIds = (text: string): string[] =>
      [...text.matchAll(/\(id: ([^,]+), rev: \d+\)/g)].map((m) => m[1]!)

    // Bot-A static prompt fits within 4000 Unicode code points (Chinese + emoji)
    const staticA = await confirm(
      await runHermesHookCommand(
        'render-system-prompt',
        { sessionId: 'sess-a-phys', conversationId: sharedConv, cwd: repoA },
        envBotA,
      ),
      envBotA,
    )
    const renderedStaticA = [staticA.rulesText, staticA.indexText]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join('\n\n')
    expect(Array.from(renderedStaticA).length).toBeLessThanOrEqual(4000)
    expect(Array.from(String(staticA.rulesText)).length).toBeLessThanOrEqual(750)
    expect(String(staticA.indexText)).toContain(idBotA)
    expect(String(staticA.indexText)).not.toContain(idBotB)
    expect(String(staticA.indexText)).not.toContain(idRepoA)

    // Physical session A enters Repo A
    const turnA = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        {
          sessionId: 'sess-a-phys',
          conversationId: sharedConv,
          turnId: 'turn-1',
          isFirstTurn: true,
          cwd: repoA,
          userMessage: '项目 A 编译约定 📦',
        },
        envBotA,
      ),
      envBotA,
    )
    expect(String(turnA.context)).toContain(idRepoA)

    // Physical session B shares conversationId in Bot-B with NO cwd:
    // must NOT inherit session A's Repo-A workspace index, and must recall its own Bot-B hit.
    const turnB = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        {
          sessionId: 'sess-b-phys',
          conversationId: sharedConv,
          turnId: 'turn-1',
          isFirstTurn: true,
          userMessage: '审计经验 权限变更 🛡️',
        },
        envBotB,
      ),
      envBotB,
    )
    const turnBText = String(turnB.context ?? '')
    const activeBotIds = extractIds(turnBText)
    const botlessWorkspaceIds = activeBotIds.filter((id) => id === idRepoA || id === idRepoB)
    expect(botlessWorkspaceIds).toEqual([])
    expect(activeBotIds).toContain(idBotB)
    expect(activeBotIds).not.toContain(idBotA)

    // conversationId-only call (no sessionId) must NOT read or inherit sess-a-phys state
    const convOnly = await runHermesHookCommand(
      'pre-llm',
      {
        conversationId: sharedConv,
        turnId: 'turn-conv-only',
        isFirstTurn: false,
        userMessage: '继续聊天',
      },
      envBotA,
    )
    expect(convOnly.ok).toBe(true)
    expect(String(convOnly.context ?? '')).not.toContain(idRepoA)

    // Pure acknowledgement skips ordinary dynamic recall in turn mode
    const ackTurn = await runHermesHookCommand(
      'pre-llm',
      {
        sessionId: 'sess-b-phys',
        conversationId: sharedConv,
        turnId: 'turn-ack',
        isFirstTurn: false,
        userMessage: '好的',
      },
      envBotB,
    )
    expect(ackTurn.context).toBeUndefined()

    // Same turnId re-entry skips ordinary dynamic recall
    const reentry = await runHermesHookCommand(
      'pre-llm',
      {
        sessionId: 'sess-b-phys',
        conversationId: sharedConv,
        turnId: 'turn-1',
        isFirstTurn: false,
        userMessage: '审计经验 权限变更 🛡️',
      },
      envBotB,
    )
    expect(reentry.context).toBeUndefined()

    // Session A switches A -> B -> no project
    const switchB = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        {
          sessionId: 'sess-a-phys',
          conversationId: sharedConv,
          turnId: 'turn-2',
          isFirstTurn: false,
          cwd: repoB,
          userMessage: '发布约定 🔧',
        },
        envBotA,
      ),
      envBotA,
    )
    expect(String(switchB.context)).toContain(idRepoB)
    expect(String(switchB.context)).toContain(`${idRepoA} (rev: 1)`)

    const exitToBotless = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        {
          sessionId: 'sess-a-phys',
          conversationId: sharedConv,
          turnId: 'turn-3',
          isFirstTurn: false,
          userMessage: '部署回滚',
        },
        envBotA,
      ),
      envBotA,
    )
    const exitText = String(exitToBotless.context ?? '')
    expect(exitText).toContain('已退出工作区')
    expect(exitText).toContain(`${idRepoB} (rev: 1)`)

    // Once workspace is cleared, a subsequent dynamic query without cwd recalls global/bot only
    const afterExitQuery = await confirm(
      await runHermesHookCommand(
        'pre-llm',
        {
          sessionId: 'sess-a-phys',
          conversationId: sharedConv,
          turnId: 'turn-4',
          isFirstTurn: false,
          userMessage: '部署回滚 🌐',
        },
        envBotA,
      ),
      envBotA,
    )
    const afterExitIds = extractIds(String(afterExitQuery.context ?? ''))
    expect(afterExitIds.filter((id) => id === idRepoA || id === idRepoB)).toEqual([])
    expect(afterExitIds).toContain(idGlobal)
  })
})

it('only confirms rendered supplements and invalidates the last deleted hit even on acknowledgement', async () => {
  const env = { HERMES_HOME: await makeTempDir() }
  const paths = resolveHermesDataPaths(env)
  await fs.mkdir(paths.profileDataDir, { recursive: true })
  await fs.writeFile(
    paths.configPath,
    JSON.stringify({ indexMaxBytes: 1024, refreshIndexOnChange: false }),
  )
  const domain = await SplitFileMemoryDomain.open({
    globalStorePath: paths.globalStorePath,
    profileStorePath: paths.profileStorePath,
  })
  const engine = new MemoryEngine({ domain })
  await domain.withWriteLock(async () => {
    await engine.recover()
    for (let i = 0; i < 5; i++)
      await engine.write(
        {
          type: 'preference',
          scope: 'global',
          title: 'workflow ' + i + ' ' + 'reference '.repeat(8),
          body: 'workflow ' + i + ' ' + 'a short rule about the process. '.repeat(3),
        },
        null,
      )
  })
  await domain.close()
  const call = async (turnId: string, userMessage: string) =>
    confirm(
      await runHermesHookCommand('pre-llm', { sessionId: 'small', turnId, userMessage }, env),
      env,
    )
  const first = await call('first', 'workflow')
  const state = await new AgySessionStateStore(paths.sessionsDir).read('small')
  const ids = state!.supplementalIndexSources![0]!.changes.map((c) => c.memoryId)
  expect(ids.length).toBeGreaterThan(0)
  expect(ids.filter((id) => String(first.context).includes(id))).toEqual(ids)
  expect(Object.keys(state!.turnWindow!.lastSeen).sort()).toEqual([...ids].sort())
  expect(Buffer.byteLength(String(first.context))).toBeLessThanOrEqual(1024)
  const data = JSON.parse(await fs.readFile(paths.globalStorePath, 'utf8'))
  data.memories = {}
  await fs.writeFile(paths.globalStorePath, JSON.stringify(data))
  const ack = await call('second', '好的')
  for (const id of ids) expect(ack.context).toContain(id)
  expect((await call('third', 'unrelated')).context).toBeUndefined()
})
