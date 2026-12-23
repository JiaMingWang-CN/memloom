import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine } from '../../src/core/engine.ts'
import { contentDigest } from '../../src/core/storage-contract.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { runHermesHookCommand } from '../../src/hermes/hook-cli.ts'
import { resolveHermesDataPaths } from '../../src/hermes/paths.ts'
import { SplitFileMemoryDomain } from '../../src/hermes/split-storage.ts'
import { MemoryId, type MemoryRecord } from '../../src/shared/types.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'memloom-hermes-clicmd-'): Promise<string> {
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
    origin: overrides.origin ?? 'dream',
    ownership: overrides.ownership ?? 'derived',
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

describe('Hermes hook-cli ensure-nonce and cli-cmd human commands', () => {
  it('creates and reuses runtime nonce via ensure-nonce', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'hermes') }

    const first = await runHermesHookCommand('ensure-nonce', {}, env)
    expect(first.ok).toBe(true)
    expect(typeof first.nonce).toBe('string')
    expect((first.nonce as string).length).toBeGreaterThanOrEqual(32)

    const second = await runHermesHookCommand('ensure-nonce', {}, env)
    expect(second.nonce).toBe(first.nonce)
  })

  it('rejects cli-cmd without approvedByHuman=true', async () => {
    const root = await makeTempDir()
    const env = { HERMES_HOME: path.join(root, 'hermes') }

    await expect(
      runHermesHookCommand('cli-cmd', { action: 'status', args: {} }, env),
    ).rejects.toThrow(/approvedByHuman/i)
  })

  it('completes review accept, delete, purge, import(replace), and config end-to-end', async () => {
    const root = await makeTempDir()
    const hermesHome = path.join(root, 'hermes')
    const env = { HERMES_HOME: hermesHome }
    const paths = resolveHermesDataPaths(env)
    const repoPath = path.join(root, 'project-repo')
    await fs.mkdir(repoPath, { recursive: true })
    const repoKey = normalizeWorkspaceKey(repoPath)

    const domain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
      backupsDir: paths.backupsDir,
    })
    await domain.withWriteLock(async () => {
      await domain.table('memories').put(
        MemoryId('pending-1'),
        makeMemoryRecord({
          id: MemoryId('pending-1'),
          type: 'lesson',
          scope: { kind: 'workspace', key: repoKey, root: repoPath },
          status: 'pending',
          title: 'Pending proposal',
          body: 'Use pnpm test before commit.',
          sourceEpisodeIds: ['ep-seed-1' as MemoryRecord['sourceEpisodeIds'][number]],
        }),
      )
      await domain.table('memories').put(
        MemoryId('active-1'),
        makeMemoryRecord({
          id: MemoryId('active-1'),
          type: 'lesson',
          scope: { kind: 'workspace', key: repoKey, root: repoPath },
          status: 'active',
          origin: 'user',
          ownership: 'user',
          title: 'Active lesson to delete',
          body: 'Delete target body.',
          contentRevision: 1,
        }),
      )
    })
    await domain.close()

    // 1. status & pending
    const statusRes = await runHermesHookCommand(
      'cli-cmd',
      { action: 'status', args: {}, cwd: repoPath, approvedByHuman: true },
      env,
    )
    expect(statusRes.ok).toBe(true)
    expect(statusRes.workspaceKey).toBe(repoKey)
    expect(
      (statusRes.status as { health?: { backup: { code: string }; overdue: boolean } }).health,
    ).toBeDefined()
    expect(
      (statusRes.status as { health?: { backup: { code: string } } }).health?.backup.code,
    ).toBe('workspace_and_global')

    const botOnlyStatus = await runHermesHookCommand(
      'cli-cmd',
      { action: 'status', args: {}, approvedByHuman: true },
      env,
    )
    expect(
      (botOnlyStatus.status as { health?: { backup: { code: string } } }).health?.backup.code,
    ).toBe('bot_only')

    const dreamStatusRes = await runHermesHookCommand(
      'cli-cmd',
      { action: 'dream-status', args: {}, cwd: repoPath, approvedByHuman: true },
      env,
    )
    expect((dreamStatusRes as { health?: { overdue: boolean } }).health).toBeDefined()

    const pendingRes = await runHermesHookCommand(
      'cli-cmd',
      { action: 'pending', args: {}, cwd: repoPath, approvedByHuman: true },
      env,
    )
    expect(pendingRes.ok).toBe(true)
    expect((pendingRes.items as Array<{ id: string }>).map((i) => i.id)).toContain('pending-1')

    // 2. review accept
    const reviewRes = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'review',
        args: { id: 'pending-1', action: 'accept', title: 'Approved proposal' },
        cwd: repoPath,
        approvedByHuman: true,
      },
      env,
    )
    expect(reviewRes.ok).toBe(true)
    expect((reviewRes.result as { record: MemoryRecord }).record.status).toBe('active')
    expect((reviewRes.result as { record: MemoryRecord }).record.title).toBe('Approved proposal')

    // 3. delete with expectedContentRevision
    const deleteRes = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'delete',
        args: { id: 'active-1', expectedContentRevision: 1, confirm: true },
        cwd: repoPath,
        approvedByHuman: true,
      },
      env,
    )
    expect(deleteRes.ok).toBe(true)

    // 4. purge enforces exact confirmText
    await expect(
      runHermesHookCommand(
        'cli-cmd',
        {
          action: 'purge',
          args: { scope: 'workspace', confirmText: 'WRONG TEXT' },
          cwd: repoPath,
          approvedByHuman: true,
        },
        env,
      ),
    ).rejects.toThrow(/confirm/i)

    const purgeRes = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'purge',
        args: { scope: 'workspace', confirmText: `PURGE ${repoKey}` },
        cwd: repoPath,
        approvedByHuman: true,
      },
      env,
    )
    expect(purgeRes.ok).toBe(true)

    // 5. import(replace) from JSON file
    const exportDomain = await SplitFileMemoryDomain.open({
      globalStorePath: paths.globalStorePath,
      globalLockPath: paths.globalLockPath,
      profileStorePath: paths.profileStorePath,
      profileLockPath: paths.profileLockPath,
    })
    const exportEngine = new MemoryEngine({ domain: exportDomain })
    await exportDomain.withWriteLock(async () => {
      await exportEngine.recover()
      await exportDomain.table('memories').put(
        MemoryId('imported-1'),
        makeMemoryRecord({
          id: MemoryId('imported-1'),
          type: 'lesson',
          scope: { kind: 'workspace', key: repoKey, root: repoPath },
          origin: 'user',
          ownership: 'user',
          title: 'Imported lesson',
          body: 'Restored via replace import.',
        }),
      )
    })
    const exported = exportEngine.export({ scope: { workspaceKey: repoKey } })
    await exportDomain.close()

    const importFile = path.join(root, 'snapshot.json')
    await fs.writeFile(importFile, JSON.stringify(exported, null, 2), 'utf8')

    const importRes = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'import',
        args: {
          inputPath: importFile,
          mode: 'replace',
          targetScope: 'workspace',
          confirm: true,
        },
        cwd: repoPath,
        approvedByHuman: true,
      },
      env,
    )
    expect(importRes.ok).toBe(true)

    // 6. config set & show (including Hermes dream triad)
    const cfgSet = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'config',
        args: {
          op: 'set',
          patch: {
            dreamModelMode: 'fixed',
            dreamProvider: 'openai',
            dreamModel: 'gpt-5-mini',
            dreamReasoningEffort: 'low',
          },
        },
        approvedByHuman: true,
      },
      env,
    )
    expect(cfgSet.ok).toBe(true)
    expect((cfgSet.config as Record<string, unknown>).dreamProvider).toBe('openai')
    expect((cfgSet.config as Record<string, unknown>).dreamReasoningEffort).toBe('low')

    // 7. recallMode config show/set/validate and enabled toggle epoch rotation
    const recallShow = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'config',
        args: { op: 'show' },
        approvedByHuman: true,
      },
      env,
    )
    expect((recallShow.config as Record<string, unknown>).recallMode).toBe('turn')
    expect(recallShow.editableFields as string[]).toContain('recallMode')

    const recallSet = await runHermesHookCommand(
      'cli-cmd',
      {
        action: 'config',
        args: { op: 'set', patch: { recallMode: 'baseline' } },
        approvedByHuman: true,
      },
      env,
    )
    expect(recallSet.ok).toBe(true)
    expect((recallSet.config as Record<string, unknown>).recallMode).toBe('baseline')

    await expect(
      runHermesHookCommand(
        'cli-cmd',
        {
          action: 'config',
          args: { op: 'set', patch: { recallMode: 'bogus' } },
          approvedByHuman: true,
        },
        env,
      ),
    ).rejects.toThrow()
  })
})
