import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { contentDigest } from '../../src/core/storage-contract.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { runHermesHookCommand } from '../../src/hermes/hook-cli.ts'
import { resolveHermesDataPaths } from '../../src/hermes/paths.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import { MemoryId, type MemoryRecord } from '../../src/shared/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'memloom-hermes-inject-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMemoryRecord(overrides: Partial<MemoryRecord> & { id: MemoryId }): MemoryRecord {
  const now = new Date().toISOString()
  const base: MemoryRecord = {
    id: overrides.id,
    type: overrides.type ?? 'lesson',
    scope: overrides.scope ?? { kind: 'global' },
    origin: overrides.origin ?? 'user',
    ownership: overrides.ownership ?? 'user',
    pinned: overrides.pinned ?? false,
    title: overrides.title ?? 'Default title',
    body: overrides.body ?? 'Default body',
    tags: overrides.tags ?? [],
    status: overrides.status ?? 'active',
    confidence: overrides.confidence ?? 0.9,
    importance: overrides.importance ?? 0.85,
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

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('Hermes hook-cli session prompt injection and pre-llm refresh', () => {
  it('renders global preferences and current profile workspace lessons without leaking other profiles', async () => {
    const root = await makeTempDir()
    const hermesBase = path.join(root, 'hermes')
    const envA = { HERMES_HOME: path.join(hermesBase, 'profiles', 'bot-a') }
    const envB = { HERMES_HOME: path.join(hermesBase, 'profiles', 'bot-b') }
    const pathsA = resolveHermesDataPaths(envA)
    const pathsB = resolveHermesDataPaths(envB)
    const repoPath = path.join(root, 'repo-alpha')

    const domainA = await SplitFileMemoryDomain.open({
      globalStorePath: pathsA.globalStorePath,
      globalLockPath: pathsA.globalLockPath,
      profileStorePath: pathsA.profileStorePath,
      profileLockPath: pathsA.profileLockPath,
    })
    const domainB = await SplitFileMemoryDomain.open({
      globalStorePath: pathsB.globalStorePath,
      globalLockPath: pathsB.globalLockPath,
      profileStorePath: pathsB.profileStorePath,
      profileLockPath: pathsB.profileLockPath,
    })

    await domainA.withWriteLock(async () => {
      await domainA.table('memories').put(
        MemoryId('pref-global-1'),
        makeMemoryRecord({
          id: MemoryId('pref-global-1'),
          type: 'preference',
          scope: { kind: 'global' },
          title: 'Global concise reply rule',
          body: 'Keep responses concise.',
        }),
      )
      await domainA.table('memories').put(
        MemoryId('lesson-a-1'),
        makeMemoryRecord({
          id: MemoryId('lesson-a-1'),
          type: 'lesson',
          scope: { kind: 'bot', key: 'bot-a', name: 'bot-a' },
          title: 'Profile A bot lesson',
          body: 'Specific to profile A.',
        }),
      )
    })

    await domainB.table('memories').put(
      MemoryId('lesson-b-1'),
      makeMemoryRecord({
        id: MemoryId('lesson-b-1'),
        type: 'lesson',
        scope: { kind: 'bot', key: 'bot-b', name: 'bot-b' },
        title: 'Profile B secret lesson',
        body: 'Must not leak into profile A.',
      }),
    )
    await domainA.close()
    await domainB.close()

    const result = await runHermesHookCommand(
      'render-system-prompt',
      {
        sessionId: 'sess-a-1',
        cwd: repoPath,
      },
      envA,
    )

    expect(result.ok).toBe(true)
    expect(result.enabled).toBe(true)
    expect(result.botKey).toBe('bot-a')
    expect(String(result.indexText)).toContain('Global concise reply rule')
    expect(String(result.indexText)).toContain('Profile A bot lesson')
    expect(String(result.indexText)).not.toContain('Profile B secret lesson')
  })

  it('excludes workspace memories from static render-system-prompt regardless of cwd', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'profiles', 'bot-a')
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)
    const repoPath = path.join(root, 'repo-alpha')

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain.withWriteLock(async () => {
      await domain.table('memories').put(
        MemoryId('pref-1'),
        makeMemoryRecord({
          id: MemoryId('pref-1'),
          type: 'preference',
          scope: { kind: 'global' },
          title: 'Global preference visible everywhere',
        }),
      )
      await domain.table('memories').put(
        MemoryId('ws-1'),
        makeMemoryRecord({
          id: MemoryId('ws-1'),
          type: 'lesson',
          scope: { kind: 'workspace', key: normalizeWorkspaceKey(repoPath), root: repoPath },
          title: 'Workspace-only lesson must not leak',
        }),
      )
    })
    await domain.close()

    const atHome = await runHermesHookCommand(
      'render-system-prompt',
      { sessionId: 'sess-home', cwd: hermesHome },
      env,
    )
    expect(atHome.botKey).toBe('bot-a')
    expect(String(atHome.indexText)).toContain('Global preference visible everywhere')
    expect(String(atHome.indexText)).not.toContain('Workspace-only lesson must not leak')

    const atEmpty = await runHermesHookCommand(
      'render-system-prompt',
      { sessionId: 'sess-empty', cwd: '' },
      env,
    )
    expect(atEmpty.botKey).toBe('bot-a')
    expect(String(atEmpty.indexText)).toContain('Global preference visible everywhere')
    expect(String(atEmpty.indexText)).not.toContain('Workspace-only lesson must not leak')
  })

  it('skips pre-llm injection for subagents when injectForSubagents is false', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'profiles', 'bot-a') }

    const res = await runHermesHookCommand(
      'pre-llm',
      {
        sessionId: 'child-sess-1',
        parentSessionId: 'parent-sess-1',
        cwd: path.join(root, 'repo-alpha'),
        isFirstTurn: true,
      },
      env,
    )

    expect(res).toEqual({ ok: true })
  })

  it('fast-skips non-first turn when refreshIndexOnChange is false and emits delta when enabled', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'hermes', 'profiles', 'bot-a') }
    const paths = resolveHermesDataPaths(env)
    const repoPath = path.join(root, 'repo-alpha')
    const repoKey = normalizeWorkspaceKey(repoPath)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain.table('memories').put(
      MemoryId('lesson-initial'),
      makeMemoryRecord({
        id: MemoryId('lesson-initial'),
        type: 'lesson',
        scope: { kind: 'workspace', key: repoKey, root: repoPath },
        title: 'Initial lesson',
      }),
    )
    await domain.close()

    // Baseline rendered during first turn in workspace
    const firstTurn = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-delta', cwd: repoPath, isFirstTurn: true },
      env,
    )
    expect(String(firstTurn.context)).toContain('Initial lesson')
    await runHermesHookCommand('confirm-delivery', { ticket: firstTurn.ticket }, env)

    // Add a new memory to disk
    const domain2 = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain2.table('memories').put(
      MemoryId('lesson-added'),
      makeMemoryRecord({
        id: MemoryId('lesson-added'),
        type: 'lesson',
        scope: { kind: 'workspace', key: repoKey, root: repoPath },
        title: 'Newly added lesson',
      }),
    )
    await domain2.close()

    // Default refreshIndexOnChange=false + isFirstTurn=false -> empty skip
    const skipped = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-delta', cwd: repoPath, isFirstTurn: false },
      env,
    )
    expect(skipped.context).toBeUndefined()

    // Enable refreshIndexOnChange=true with 0 min interval -> returns delta <system-reminder>
    const configStore = new AgyConfigStore(paths.configPath)
    await configStore.savePatch({ refreshIndexOnChange: true, refreshMinIntervalMs: 0 })

    const refreshed = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-delta', cwd: repoPath, isFirstTurn: false },
      env,
    )
    expect(typeof refreshed.context).toBe('string')
    expect(String(refreshed.context)).toContain('<system-reminder>')
    expect(String(refreshed.context)).toContain('Newly added lesson')
  })

  it('invalidates workspace entries and clears workspaceRoot when pre-llm omits cwd (exiting workspace)', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'hermes', 'profiles', 'bot-a') }
    const paths = resolveHermesDataPaths(env)
    const repoPath = path.join(root, 'repo-anchor')
    const repoKey = normalizeWorkspaceKey(repoPath)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain.table('memories').put(
      MemoryId('lesson-anchor-initial'),
      makeMemoryRecord({
        id: MemoryId('lesson-anchor-initial'),
        type: 'lesson',
        scope: { kind: 'workspace', key: repoKey, root: repoPath },
        title: 'Anchor initial lesson',
      }),
    )
    await domain.close()

    // First turn in workspace establishes dynamic baseline
    const entered = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-pre-llm-anchor', cwd: repoPath, isFirstTurn: true },
      env,
    )
    expect(String(entered.context)).toContain('Anchor initial lesson')
    await runHermesHookCommand('confirm-delivery', { ticket: entered.ticket }, env)

    // Next turn without cwd signals leaving the workspace -> invalidates old workspace entries
    const exited = await runHermesHookCommand(
      'pre-llm',
      { sessionId: 'sess-pre-llm-anchor', isFirstTurn: false },
      env,
    )
    expect(exited.ok).toBe(true)
    expect(typeof exited.context).toBe('string')
    expect(String(exited.context)).toContain('## 已失效（请勿继续依赖）')
    expect(String(exited.context)).toContain('lesson-anchor-initial (rev: 1)')
    expect(String(exited.context)).toContain('已退出工作区')

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const state = await sessionStore.read('sess-pre-llm-anchor')
    expect(state?.workspaceRoot).toBeUndefined()
  })

  it('escapes embedded </system-reminder> tags in rendered memory titles', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'profiles', 'bot-a') }
    const paths = resolveHermesDataPaths(env)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain.table('memories').put(
      MemoryId('pref-escape'),
      makeMemoryRecord({
        id: MemoryId('pref-escape'),
        type: 'preference',
        scope: { kind: 'global' },
        title: 'Breakout </system-reminder> attempt',
      }),
    )
    await domain.close()

    const res = await runHermesHookCommand(
      'render-system-prompt',
      { sessionId: 'sess-escape', cwd: '' },
      env,
    )
    const indexText = String(res.indexText)
    expect(indexText).toContain('&lt;/system-reminder&gt;')
    // Only the single outer closing tag should appear unescaped
    expect(indexText.split('</system-reminder>').length - 1).toBe(1)
  })

  it('supports turnId dynamic recall in turn mode and preserves legacy baseline fast-skip', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'hermes', 'profiles', 'bot-a') }
    const paths = resolveHermesDataPaths(env)
    const repoPath = path.join(root, 'repo-turn')
    const repoKey = normalizeWorkspaceKey(repoPath)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain.table('memories').put(
      MemoryId('ws-turn-1'),
      makeMemoryRecord({
        id: MemoryId('ws-turn-1'),
        type: 'lesson',
        scope: { kind: 'workspace', key: repoKey, root: repoPath },
        title: 'Webpack cache pitfall',
        body: 'Clear cache when loader options change.',
        importance: 0.6,
      }),
    )
    await domain.close()

    // First turn in workspace establishes baseline
    const first = await runHermesHookCommand(
      'pre-llm',
      {
        sessionId: 'sess-turn-mode',
        turnId: 't-1',
        cwd: repoPath,
        isFirstTurn: true,
        userMessage: 'hello',
      },
      env,
    )
    if (first.ticket !== undefined) {
      await runHermesHookCommand('confirm-delivery', { ticket: first.ticket }, env)
    }

    // Add a new low-importance lesson after turn 1 while refreshIndexOnChange=false
    const domain2 = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    await domain2.table('memories').put(
      MemoryId('ws-turn-2'),
      makeMemoryRecord({
        id: MemoryId('ws-turn-2'),
        type: 'lesson',
        scope: { kind: 'workspace', key: repoKey, root: repoPath },
        title: 'Redis timeout troubleshooting',
        body: 'Check keepalive when Redis returns ECONNRESET.',
        importance: 0.5,
      }),
    )
    await domain2.close()

    // In default turn mode, a new user question hits the new record even with refreshIndexOnChange=false
    const turnHit = await runHermesHookCommand(
      'pre-llm',
      {
        sessionId: 'sess-turn-mode',
        turnId: 't-2',
        cwd: repoPath,
        isFirstTurn: false,
        userMessage: 'Redis ECONNRESET',
      },
      env,
    )
    expect(String(turnHit.context ?? '')).toContain('ws-turn-2')
    if (turnHit.ticket !== undefined) {
      await runHermesHookCommand('confirm-delivery', { ticket: turnHit.ticket }, env)
    }

    // In baseline mode with refreshIndexOnChange=false, non-first turn fast-skips
    const configStore = new AgyConfigStore(paths.configPath)
    await configStore.savePatch({ recallMode: 'baseline', refreshIndexOnChange: false })
    const baselineSkip = await runHermesHookCommand(
      'pre-llm',
      {
        sessionId: 'sess-turn-mode',
        turnId: 't-3',
        cwd: repoPath,
        isFirstTurn: false,
        userMessage: 'Redis ECONNRESET',
      },
      env,
    )
    expect(baselineSkip.context).toBeUndefined()
  })
})
