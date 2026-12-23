import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import { handleHookEvent, resolveHookTargetTool, runHookCli } from '../../src/agy/hook-cli.ts'
import { resolveAgyDataPaths } from '../../src/agy/paths.ts'
import { beginDelivery, finishDelivery } from '../../src/agy/session-delivery.ts'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { FileMemoryDomain } from '../../src/agy/storage.ts'
import { SENSITIVE_TOOL_NAMES, createAgyTools } from '../../src/agy/tools.ts'
import {
  TURN_MAX_DISTINCT_IDS,
  canRepeat,
  countDistinctGroupIds,
  createTurnWindow,
  recordTurnShown,
} from '../../src/agy/turn-window.ts'
import { HOST_CONTEXT_ARG_KEY, verifyHostContextNonce } from '../../src/agy/workspace-resolver.ts'
import { resolveMemoryConfig } from '../../src/core/config.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { MEMORY_INDEX_SOURCE_KIND } from '../../src/shared/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-memory-agy-hook-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function seedMemory(
  dataDir: string,
  workspaceRoot: string,
  title: string,
  body: string,
): Promise<string> {
  const paths = resolveAgyDataPaths({ PLUGIN_DATA: dataDir })
  const domain = await FileMemoryDomain.open({
    storePath: paths.storePath,
    lockPath: paths.lockPath,
    backupsDir: paths.backupsDir,
  })
  const engine = new MemoryEngine({ domain, config: resolveMemoryConfig() })
  await engine.recover()
  const written = await domain.withWriteLock(() =>
    engine.write(
      {
        type: 'lesson',
        title,
        body,
        scope: 'workspace',
        importance: 0.9,
      },
      { key: normalizeWorkspaceKey(workspaceRoot), root: workspaceRoot },
    ),
  )
  return written.record.id
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveHookTargetTool', () => {
  it('resolves direct MCP memory tool names and wrapped call_mcp_tool payloads', () => {
    expect(
      resolveHookTargetTool({
        name: 'memloom_memory_review',
        args: { id: 'm1', action: 'accept' },
      }),
    ).toEqual({
      toolName: 'memory_review',
      toolArgs: { id: 'm1', action: 'accept' },
      wrapped: false,
    })

    expect(
      resolveHookTargetTool({
        name: 'mcp_memloom_memory_export',
        args: { scope: 'all' },
      }),
    ).toEqual({
      toolName: 'memory_export',
      toolArgs: { scope: 'all' },
      wrapped: false,
    })

    expect(
      resolveHookTargetTool({
        name: 'call_mcp_tool',
        args: {
          ServerName: 'memloom_memory',
          ToolName: 'memory_review',
          Arguments: { id: 'm2', action: 'reject' },
        },
      }),
    ).toEqual({
      toolName: 'memory_review',
      toolArgs: { id: 'm2', action: 'reject' },
      wrapped: true,
      wrapperArgsKey: 'Arguments',
    })

    expect(
      resolveHookTargetTool({
        name: 'call_mcp_tool',
        args: {
          serverName: 'memory',
          toolName: 'memory_list',
          arguments: JSON.stringify({ scope: 'all' }),
        },
      }),
    ).toEqual({
      toolName: 'memory_list',
      toolArgs: { scope: 'all' },
      wrapped: true,
      wrapperArgsKey: 'arguments',
    })

    expect(resolveHookTargetTool({ name: 'write_file', args: { Path: '/a.ts' } })).toBeUndefined()
    expect(
      resolveHookTargetTool({
        name: 'call_mcp_tool',
        args: { ServerName: 'agy-fast', ToolName: 'fast_batch_search', Arguments: {} },
      }),
    ).toBeUndefined()
  })
})

describe('handleHookEvent — PreInvocation', () => {
  it('invalidates a visible baseline when storage fails even with refresh disabled', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const ws = 'C:\\ws\\demo'
    const configStore = new AgyConfigStore(resolveAgyDataPaths(env).configPath)
    await configStore.savePatch({ recallMode: 'baseline' })
    await seedMemory(dataDir, ws, 'Use pnpm everywhere', 'Always run pnpm instead of npm.')

    const first = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre-1',
        workspacePaths: [ws],
        lastUserInput:
          '<USER_REQUEST>How should I run tests?</USER_REQUEST><ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      },
      env,
    )

    const steps = first.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    expect(Array.isArray(steps)).toBe(true)
    expect(steps).toHaveLength(1)
    expect(steps[0]?.systemMessage.systemMessage).toContain('<system-reminder>')
    expect(steps[0]?.systemMessage.systemMessage).toContain('Use pnpm everywhere')
    expect(steps[0]?.systemMessage.systemMessage).toContain('</system-reminder>')

    // A confirmed delivery is recorded only after the hook has returned.
    const { readHealthCache } = await import('../../src/shared/health-cache.ts')
    const health = await readHealthCache(dataDir, 'ws:' + normalizeWorkspaceKey(ws))
    expect(health?.sentBytes).toBe(Buffer.byteLength(steps[0]!.systemMessage.systemMessage))
    expect(health?.stages.recall?.code).toBe('ok')
    const paths = resolveAgyDataPaths(env)
    writeFileSync(paths.storePath, '{{{ CORRUPT_NOT_READ_ON_FAST_SKIP', 'utf8')

    const second = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre-1',
        workspacePaths: [ws],
        lastUserInput: '<USER_REQUEST>Next question</USER_REQUEST>',
      },
      env,
    )
    expect(JSON.stringify(second)).toContain('已失效')
  })

  it('recalls BM25-matched workspace preference, wiki, and low-importance lesson on lock-free PreInvocation', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const ws = 'C:\\ws\\bm25-recall'
    const paths = resolveAgyDataPaths(env)

    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config: resolveMemoryConfig() })
    await engine.recover()
    const wsId = { key: normalizeWorkspaceKey(ws), root: ws }
    await domain.withWriteLock(async () => {
      await engine.write(
        {
          type: 'preference',
          scope: 'workspace',
          title: 'Prefer pnpm workspace scripts',
          body: 'Use pnpm for all monorepo builds and tests.',
          importance: 0.5,
        },
        wsId,
      )
      await engine.write(
        {
          type: 'wiki',
          scope: 'workspace',
          title: 'Quartz scheduler architecture',
          body: 'Quartz jobs read pnpm configuration before dispatch.',
          importance: 0.5,
        },
        wsId,
      )
      await engine.write(
        {
          type: 'lesson',
          scope: 'workspace',
          title: 'Avoid npm lockfile drift',
          body: 'Never mix npm with pnpm in this repository.',
          importance: 0.5,
        },
        wsId,
      )
    })

    const res = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-bm25-1',
        workspacePaths: [ws],
        lastUserInput: '<USER_REQUEST>How should we run pnpm quartz builds?</USER_REQUEST>',
      },
      env,
    )

    const steps = res.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    expect(Array.isArray(steps)).toBe(true)
    expect(steps).toHaveLength(1)
    const text = steps[0]?.systemMessage.systemMessage ?? ''
    expect(text).toContain('Prefer pnpm workspace scripts')
    expect(text).toContain('Quartz scheduler architecture')
    expect(text).toContain('Avoid npm lockfile drift')
  })

  it('injects delta when refreshIndexOnChange is true and a new memory is added', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    const configStore = new AgyConfigStore(paths.configPath)
    await configStore.savePatch({
      refreshIndexOnChange: true,
      refreshMinIntervalMs: 0,
    })

    const ws = '/ws/delta'
    await seedMemory(dataDir, ws, 'Initial rule', 'Always check types.')

    const first = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-delta-1',
        workspacePaths: [ws],
        lastUserInput: 'check types',
      },
      env,
    )
    expect(Array.isArray(first.injectSteps)).toBe(true)

    await seedMemory(dataDir, ws, 'Second critical rule', 'Never skip lint before commit.')

    const second = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-delta-1',
        workspacePaths: [ws],
        lastUserInput: 'commit changes',
      },
      env,
    )
    const steps = second.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    expect(Array.isArray(steps)).toBe(true)
    expect(steps[0]?.systemMessage.systemMessage).toContain('增量更新')
    expect(steps[0]?.systemMessage.systemMessage).toContain('Second critical rule')
  })

  it('respects enabled=false, subagent suppression, and scope-change reset in PreInvocation', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const ws1 = '/ws/one'
    const ws2 = '/ws/two'
    await seedMemory(dataDir, ws1, 'Rule One', 'Workspace one rule.')
    await seedMemory(dataDir, ws2, 'Rule Two', 'Workspace two rule.')

    // Subagent suppressed by default (injectForSubagents=false)
    const subRes = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-sub',
        workspacePaths: [ws1],
        subagent: true,
        lastUserInput: 'hello',
      },
      env,
    )
    expect(subRes).toEqual({})

    // First turn in ws1 -> baseline
    const baseRes = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-scope-switch',
        workspacePaths: [ws1],
        lastUserInput: 'rule',
      },
      env,
    )
    expect(
      (baseRes.injectSteps as Array<{ systemMessage: { systemMessage: string } }>)[0]?.systemMessage
        .systemMessage,
    ).toContain('Rule One')

    // Scope changes to ws2 -> reset even when refreshIndexOnChange=false
    const resetRes = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-scope-switch',
        workspacePaths: [ws2],
        lastUserInput: 'rule',
      },
      env,
    )
    const resetText = (
      resetRes.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    )[0]?.systemMessage.systemMessage
    expect(resetText).toContain('记忆索引已重置')
    expect(resetText).toContain('Rule Two')

    // Disabled config skips injection
    const paths = resolveAgyDataPaths(env)
    await new AgyConfigStore(paths.configPath).savePatch({ enabled: false })
    const disabledRes = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-disabled',
        workspacePaths: [ws1],
        lastUserInput: 'rule',
      },
      env,
    )
    expect(disabledRes).toEqual({})
  })

  it('fails open and logs redacted diagnostic when memory.json is corrupt on first turn', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    writeFileSync(paths.storePath, '{{{ invalid json', 'utf8')

    const result = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-corrupt',
        workspacePaths: ['/ws/demo'],
        lastUserInput: 'hello',
      },
      env,
    )
    expect(result).toEqual({})
    const logContent = readFileSync(paths.logPath, 'utf8')
    expect(logContent).toContain('PreInvocation')
  })
})

describe('handleHookEvent — PreToolUse', () => {
  it('returns {} immediately for non-memory tools', async () => {
    const dataDir = makeTempDir()
    const res = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        workspacePaths: ['/ws/demo'],
        toolCall: { id: 'tc-1', name: 'write_file', args: { Path: '/ws/demo/a.ts' } },
      },
      { PLUGIN_DATA: dataDir },
    )
    expect(res).toEqual({})
  })

  it('gates all 8 sensitive tools with force_ask in both direct and wrapped call_mcp_tool forms with risk highlights and proper shallow-merge overwrite', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const ws = '/ws/demo'

    for (const toolName of SENSITIVE_TOOL_NAMES) {
      const directRes = await handleHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv-sens',
          workspacePaths: [ws],
          toolCall: {
            id: `direct-${toolName}`,
            name: `memloom_${toolName}`,
            args:
              toolName === 'memory_config'
                ? { redactSecrets: false, autoAcceptProposals: true, injectForSubagents: true }
                : toolName === 'memory_import'
                  ? { mode: 'replace', targetScope: 'all', confirm: true }
                  : toolName === 'memory_purge'
                    ? { scope: 'workspace', confirmText: 'PURGE /ws/demo' }
                    : toolName === 'memory_delete'
                      ? { id: 'mem-1', expectedContentRevision: 2 }
                      : { id: 'mem-1', action: 'accept', dreamId: 'drm-1' },
          },
        },
        env,
      )

      expect(directRes.decision, toolName).toBe('force_ask')
      expect(typeof directRes.reason, toolName).toBe('string')
      expect((directRes.reason as string).length, toolName).toBeGreaterThan(5)

      const directOverwrite = directRes.overwrite as Record<string, unknown>
      const directHostCtx = directOverwrite[HOST_CONTEXT_ARG_KEY] as {
        nonce: string
        workspaceRoot: string
        conversationId: string
      }
      expect(await verifyHostContextNonce(dataDir, directHostCtx.nonce)).toBe(true)
      expect(directHostCtx.workspaceRoot).toBe(ws)
      expect(directHostCtx.conversationId).toBe('conv-sens')

      if (toolName === 'memory_config') {
        expect(directRes.reason).toContain('redactSecrets')
        expect(directRes.reason).toContain('autoAcceptProposals')
        expect(directRes.reason).toContain('injectForSubagents')
      }
      if (toolName === 'memory_import') {
        expect(directRes.reason).toContain('replace')
      }
      if (toolName === 'memory_purge') {
        expect(directRes.reason).toContain('不可逆')
      }

      // Wrapped call_mcp_tool form MUST replace the whole Arguments key while preserving inner args
      const wrappedArgs = { id: 'mem-wrapped', action: 'accept' }
      const wrappedRes = await handleHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv-sens',
          workspacePaths: [ws],
          toolCall: {
            id: `wrap-${toolName}`,
            name: 'call_mcp_tool',
            args: {
              ServerName: 'memloom_memory',
              ToolName: toolName,
              Arguments: wrappedArgs,
            },
          },
        },
        env,
      )
      expect(wrappedRes.decision, `wrapped ${toolName}`).toBe('force_ask')
      const wrappedOverwrite = wrappedRes.overwrite as {
        Arguments: Record<string, unknown>
      }
      expect(wrappedOverwrite.Arguments.id).toBe('mem-wrapped')
      expect(wrappedOverwrite.Arguments.action).toBe('accept')
      expect(wrappedOverwrite.Arguments[HOST_CONTEXT_ARG_KEY]).toBeDefined()
    }
  })

  it('allows normal memory_list/memory_export with verified nonce and escalates scope=all, cross-workspace, or outputPath to force_ask', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const ws = 'C:\\ws\\project-a'

    const normalList = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-reg',
        workspacePaths: [ws],
        toolCall: { name: 'mcp_memloom_memory_list', args: { scope: 'current' } },
      },
      env,
    )
    expect(normalList.decision).toBe('allow')
    const normalCtx = (normalList.overwrite as Record<string, unknown>)[HOST_CONTEXT_ARG_KEY] as {
      nonce: string
      approvedScopeOverride?: boolean
    }
    expect(await verifyHostContextNonce(dataDir, normalCtx.nonce)).toBe(true)
    expect(normalCtx.approvedScopeOverride).toBeUndefined()

    const allScopeList = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-reg',
        workspacePaths: [ws],
        toolCall: { name: 'memory_list', args: { scope: 'all' } },
      },
      env,
    )
    expect(allScopeList.decision).toBe('force_ask')
    const allCtx = (allScopeList.overwrite as Record<string, unknown>)[HOST_CONTEXT_ARG_KEY] as {
      approvedScopeOverride?: boolean
    }
    expect(allCtx.approvedScopeOverride).toBe(true)

    const crossWsExport = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-reg',
        workspacePaths: [ws],
        toolCall: {
          name: 'memory_export',
          args: { workspaceRoot: 'C:\\ws\\project-b' },
        },
      },
      env,
    )
    expect(crossWsExport.decision).toBe('force_ask')
    expect(
      (
        (crossWsExport.overwrite as Record<string, unknown>)[HOST_CONTEXT_ARG_KEY] as {
          approvedScopeOverride?: boolean
        }
      ).approvedScopeOverride,
    ).toBe(true)

    const outputPathExport = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-reg',
        workspacePaths: [ws],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'memloom_memory',
            ToolName: 'memory_export',
            Arguments: { outputPath: 'C:\\tmp\\export.json' },
          },
        },
      },
      env,
    )
    expect(outputPathExport.decision).toBe('force_ask')
    const wrappedExportArgs = (outputPathExport.overwrite as { Arguments: Record<string, unknown> })
      .Arguments
    expect(wrappedExportArgs.outputPath).toBe('C:\\tmp\\export.json')
    expect(
      (wrappedExportArgs[HOST_CONTEXT_ARG_KEY] as { approvedScopeOverride?: boolean })
        .approvedScopeOverride,
    ).toBe(true)
  })

  it('fails closed with force_ask when memory tool arguments are malformed', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }

    const badDirect = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-bad',
        workspacePaths: ['/ws/demo'],
        toolCall: { name: 'memory_export', args: '{not valid json' },
      },
      env,
    )
    expect(badDirect.decision).toBe('force_ask')

    const badWrapped = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-bad',
        workspacePaths: ['/ws/demo'],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'memloom_memory',
            ToolName: 'memory_list',
            Arguments: '{broken json',
          },
        },
      },
      env,
    )
    expect(badWrapped.decision).toBe('force_ask')
  })
})

describe('handleHookEvent — Stop & CLI', () => {
  it('captures transcript incrementally on Stop and skips cleanly when continuationActive has no new steps or autoCaptureEpisodes is false', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    const transcriptPath = join(dataDir, 'stop-valid.jsonl')

    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-11-25T05:00:00.000Z',
          content: '<USER_REQUEST>Update readme</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-25T05:00:01.000Z',
          content: 'Updated readme.',
          tool_calls: [{ name: 'edit_file', args: { Path: '/ws/stop/README.md' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-25T05:00:02.000Z',
          content: 'Edited README.md',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const res = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-ok',
        workspacePaths: ['/ws/stop'],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    expect(res).toEqual({})

    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    expect(domain.table('session_cursors').get('conv-stop-ok')?.lastProcessedSeq).toBe(2)
    expect(domain.table('episodes').size).toBe(1)

    // continuationActive with no new steps -> returns {} without error or new episodes
    const contRes = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-ok',
        workspacePaths: ['/ws/stop'],
        transcriptPath,
        continuationActive: true,
      },
      env,
    )
    expect(contRes).toEqual({})

    // autoCaptureEpisodes=false -> skips cleanly
    await new AgyConfigStore(paths.configPath).savePatch({ autoCaptureEpisodes: false })
    const offRes = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-off',
        workspacePaths: ['/ws/stop'],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    expect(offRes).toEqual({})
    const domainAfter = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    expect(domainAfter.table('session_cursors').get('conv-stop-off')).toBeUndefined()
  })

  it('never returns continue and fails open with redacted diagnostic log on missing transcript or lock timeout', async () => {
    const dataDir = makeTempDir()
    const env = {
      PLUGIN_DATA: dataDir,
      DSH_MEMORY_LOCK_TIMEOUT_MS: '80',
    }
    const paths = resolveAgyDataPaths(env)

    // 1. Missing transcript file on disk -> fail-open {} and log error
    const missingSecretPath = join(
      dataDir,
      'missing-sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456.jsonl',
    )
    const missingRes = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-missing',
        workspacePaths: ['/ws/demo'],
        transcriptPath: missingSecretPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    expect(missingRes).toEqual({})
    expect(missingRes.continue).toBeUndefined()
    const logAfterMissing = readFileSync(paths.logPath, 'utf8')
    expect(logAfterMissing).toContain('Stop')
    expect(logAfterMissing).toContain('[REDACTED]')
    expect(logAfterMissing).not.toContain('sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456')

    // 2. Active lock timeout -> fail-open {} and log error
    const transcriptPath = join(dataDir, 'valid-transcript.jsonl')
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T05:00:00.000Z',
        content: '<USER_REQUEST>Hello</USER_REQUEST>',
      })}\n`,
      'utf8',
    )
    writeFileSync(
      paths.lockPath,
      JSON.stringify({
        pid: process.pid,
        hostname: 'test-host',
        createdAtMs: Date.now(),
        token: 'held-by-test',
      }),
      'utf8',
    )

    const lockRes = await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-lock',
        workspacePaths: ['/ws/demo'],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    expect(lockRes).toEqual({})
    expect(lockRes.continue).toBeUndefined()
    const logAfterLock = readFileSync(paths.logPath, 'utf8')
    expect(logAfterLock).toContain('Timed out')
  })

  it('runHookCli reads stdin JSON and outputs single-line JSON, failing closed on corrupt PreToolUse memory input', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }

    // Valid PreToolUse stdin
    const input1 = new PassThrough()
    const output1 = new PassThrough()
    let outText1 = ''
    output1.on('data', (chunk) => {
      outText1 += String(chunk)
    })
    input1.end(
      JSON.stringify({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-cli',
        workspacePaths: ['/ws/demo'],
        toolCall: { name: 'memory_purge', args: { scope: 'all', confirmText: 'PURGE all' } },
      }),
    )
    await runHookCli(input1, output1, env)
    expect(outText1.trim().split('\n')).toHaveLength(1)
    const parsed1 = JSON.parse(outText1.trim()) as { decision?: string }
    expect(parsed1.decision).toBe('force_ask')

    // Corrupt PreToolUse memory stdin -> fail-closed force_ask
    const input2 = new PassThrough()
    const output2 = new PassThrough()
    let outText2 = ''
    output2.on('data', (chunk) => {
      outText2 += String(chunk)
    })
    input2.end('{"hookEventName":"PreToolUse","toolCall":{"name":"memory_delete", bad')
    await runHookCli(input2, output2, env)
    const parsed2 = JSON.parse(outText2.trim()) as { decision?: string }
    expect(parsed2.decision).toBe('force_ask')

    // Corrupt non-PreToolUse stdin -> fail-open {}
    const input3 = new PassThrough()
    const output3 = new PassThrough()
    let outText3 = ''
    output3.on('data', (chunk) => {
      outText3 += String(chunk)
    })
    input3.end('{"hookEventName":"Stop", broken')
    await runHookCli(input3, output3, env)
    expect(JSON.parse(outText3.trim())).toEqual({})
  })

  it('ignores call_mcp_tool for unrelated MCP servers and skips empty reset injections on scope switches', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }

    // Unrelated ServerName with memory_search tool name must NOT be intercepted
    const otherServerRes = await handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-other-srv',
        workspacePaths: ['/ws/demo'],
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'other-plugin_notes',
            ToolName: 'memory_search',
            Arguments: { query: 'hello' },
          },
        },
      },
      env,
    )
    expect(otherServerRes).toEqual({})

    // Inject empty baseline in conv-switch on /ws/empty-alpha, then switch to empty /ws/empty-beta -> no empty reset step
    const first = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-switch',
        workspacePaths: ['/ws/empty-alpha'],
        lastUserInput: '<USER_REQUEST>Check alpha</USER_REQUEST>',
      },
      env,
    )
    expect(first).toEqual({})

    const switchedEmpty = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-switch',
        workspacePaths: ['/ws/empty-beta'],
        lastUserInput: '<USER_REQUEST>Hello beta</USER_REQUEST>',
      },
      env,
    )
    expect(switchedEmpty).toEqual({})
  })

  it('gates legacy dsh-memory_memory ServerName alongside memloom_memory on call_mcp_tool', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }

    for (const serverName of ['memloom_memory', 'dsh-memory_memory']) {
      const res = await handleHookEvent(
        {
          hookEventName: 'PreToolUse',
          conversationId: 'conv-compat',
          workspacePaths: ['/ws/demo'],
          toolCall: {
            name: 'call_mcp_tool',
            args: {
              ServerName: serverName,
              ToolName: 'memory_review',
              Arguments: { id: 'mem-1', action: 'accept' },
            },
          },
        },
        env,
      )
      expect(res.decision, serverName).toBe('force_ask')
    }
  })

  it('triggers AGY native autoDream reminder on PreInvocation after Stop captures episodes and respects cooldown', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)

    const configStore = new AgyConfigStore(paths.configPath)
    await configStore.savePatch({
      autoDream: true,
      dreamSubagentModel: 'flash_lite',
      autoDreamMinIntervalMs: 3_600_000,
    })

    // First PreInvocation establishes baseline with zero episodes
    await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-autodream',
        workspacePaths: ['/ws/auto'],
        lastUserInput: '<USER_REQUEST>Initial question</USER_REQUEST>',
      },
      env,
    )

    // Stop captures a turn episode and marks pendingAutoDreamCheck
    const transcriptPath = join(dataDir, 'transcript-auto.jsonl')
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>Build the project</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'Ran pnpm build cleanly.',
          tool_calls: [{ name: 'write_file', args: { Path: '/ws/auto/index.ts' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'Wrote file',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-autodream',
        workspacePaths: ['/ws/auto'],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )

    // Next PreInvocation injects [Memloom autoDream] reminder with configured Model tier
    const triggered = (await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-autodream',
        workspacePaths: ['/ws/auto'],
        lastUserInput: '<USER_REQUEST>Next task</USER_REQUEST>',
      },
      env,
    )) as { injectSteps?: { systemMessage?: { systemMessage?: string } }[] }

    const reminder =
      triggered.injectSteps?.map((s) => s.systemMessage?.systemMessage ?? '').join('\n') ?? ''
    expect(reminder).toContain('[Memloom autoDream]')
    expect(reminder).toContain('Model 设为 "flash_lite"')

    // Subsequent PreInvocation without new Stop episodes fast-skips cleanly
    const skipped = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-autodream',
        workspacePaths: ['/ws/auto'],
        lastUserInput: '<USER_REQUEST>Third turn</USER_REQUEST>',
      },
      env,
    )
    expect(skipped).toEqual({})

    // Even if another Stop captures an episode immediately, cooldown prevents re-triggering
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 3,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>Another edit</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'Done.',
        }),
      ].join('\n') + '\n',
      { encoding: 'utf8', flag: 'a' },
    )
    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-autodream',
        workspacePaths: ['/ws/auto'],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    const cooledDown = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-autodream',
        workspacePaths: ['/ws/auto'],
        lastUserInput: '<USER_REQUEST>Fourth turn</USER_REQUEST>',
      },
      env,
    )
    expect(cooledDown).toEqual({})

    // A dream-runner subagent Stop turn must NOT create episodes or flag pendingAutoDreamCheck
    const dreamSubTranscript = join(dataDir, 'transcript-dream-sub.jsonl')
    writeFileSync(
      dreamSubTranscript,
      [
        JSON.stringify({
          step_index: 0,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'Running dream commit and reporting back.',
          tool_calls: [
            {
              name: 'call_mcp_tool',
              args: {
                ServerName: 'memloom_memory',
                ToolName: 'memory_dream_commit',
                Arguments: {},
              },
            },
            {
              name: 'send_message',
              args: { Recipient: 'parent-1', Message: 'Dream completed' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 1,
          source: 'SYSTEM',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '{}',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM',
          type: 'GENERIC',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'sent',
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-dream-sub-runner',
        workspacePaths: ['/ws/auto'],
        transcriptPath: dreamSubTranscript,
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    const subSessionState = await new AgySessionStateStore(join(dataDir, 'sessions')).read(
      'conv-dream-sub-runner',
    )
    expect(subSessionState?.pendingAutoDreamCheck).not.toBe(true)
  })

  it('换区裁掉的第三条不应记为可见', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    await new AgyConfigStore(paths.configPath).savePatch({
      indexMaxBytes: 1024,
      refreshIndexOnChange: true,
    })

    const wsA = '/ws/p0-1-a'
    const wsB = '/ws/p0-1-b'
    const longBody = (label: string) =>
      `${label} requires keeping strict validation checks enabled across every workspace build step and checking rendered bytes before saving session state cleanly.`

    const wsAIds: string[] = []
    const wsBIds: string[] = []
    for (let i = 1; i <= 4; i += 1) {
      wsAIds.push(await seedMemory(dataDir, wsA, `WS A Rule ${i}`, longBody(`ws-a-${i}`)))
      wsBIds.push(await seedMemory(dataDir, wsB, `WS B Rule ${i}`, longBody(`ws-b-${i}`)))
    }

    await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-p0-1',
        workspacePaths: [wsA],
        lastUserInput: '<USER_REQUEST>check rules</USER_REQUEST>',
      },
      env,
    )

    const switched = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-p0-1',
        workspacePaths: [wsB],
        lastUserInput: '<USER_REQUEST>check rules</USER_REQUEST>',
      },
      env,
    )
    const steps = switched.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    const text = steps[0]?.systemMessage.systemMessage ?? ''
    const sentIds = [...text.matchAll(/^- \[[^\]]+\] .*?\(id: ([^,]+), rev: \d+\)/gm)].map(
      (match) => match[1]!,
    )

    const sessionState = await new AgySessionStateStore(paths.sessionsDir).read('conv-p0-1')
    const savedReset = sessionState?.indexSources[0]
    const savedIds = savedReset?.changes.map((change) => change.memoryId) ?? []
    const previousOnlyIdsInNewBody = sentIds.filter((id) => wsAIds.includes(id))

    expect(savedIds).toEqual(sentIds)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(1024)
    expect(previousOnlyIdsInNewBody).toEqual([])
    expect(wsBIds.some((id) => sentIds.includes(id))).toBe(true)
  })

  it('历史 release 不应遮住本轮 layout', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    const ws = '/ws/profile-second-read'

    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config: resolveMemoryConfig() })
    await engine.recover()

    let sixthId = ''
    await domain.withWriteLock(async () => {
      for (let i = 1; i <= 5; i += 1) {
        await engine.write(
          {
            type: 'profile',
            scope: 'global',
            title: `Primary profile ${i}`,
            body: `General preference note ${i}.`,
            importance: 0.99 - i * 0.01,
          },
          null,
        )
      }
      const sixth = await engine.write(
        {
          type: 'profile',
          scope: 'global',
          title: 'Layout profile preference',
          body: 'Preferred obsidian-layout-token spacing for desktop panels.',
          importance: 0.4,
        },
        null,
      )
      sixthId = sixth.record.id
    })

    const res = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-profile-2nd-read',
        workspacePaths: [ws],
        lastUserInput: '<USER_REQUEST>obsidian-layout-token</USER_REQUEST>',
      },
      env,
    )

    const steps = res.injectSteps as Array<{ systemMessage: { systemMessage: string } }>
    const text = steps[0]?.systemMessage.systemMessage ?? ''
    const profileIds = [...text.matchAll(/^- \[profile\] .*?\(id: ([^,]+), rev: \d+\)/gm)].map(
      (match) => match[1]!,
    )
    expect(profileIds).toContain(sixthId)
  })

  it('旧 PreInvocation 不得覆盖新工作区的 Stop', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    const wsB = '/ws/unit-conc-b'
    await seedMemory(dataDir, wsB, 'WS B Guard', 'Keep workspace B guard active.')

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const source = {
      kind: MEMORY_INDEX_SOURCE_KIND,
      form: 'memory-index' as const,
      mode: 'baseline' as const,
      protocolVersion: 1 as const,
      baselineId: 'unit-baseline',
      scopeKey: wsB,
      changes: [],
      invalidations: [],
    }
    const oldTicket = await beginDelivery(paths.sessionsDir, 'conv-ticket', 'e1', source)
    const newTicket = await beginDelivery(paths.sessionsDir, 'conv-ticket', 'e2', source)
    expect(await finishDelivery(paths.sessionsDir, oldTicket)).toBe(false)
    expect(await finishDelivery(paths.sessionsDir, newTicket)).toBe(true)
    expect(await finishDelivery(paths.sessionsDir, newTicket)).toBe(false)

    await sessionStore.write({
      conversationId: 'conv-unconfirmed',
      workspaceRoot: wsB,
      scopeKey: wsB,
      indexSources: [source],
      captureTurn: 2,
      pendingAutoDreamCheck: true,
      updatedAt: new Date().toISOString(),
    })
    await beginDelivery(paths.sessionsDir, 'conv-unconfirmed', 'e-lost', source)

    const replay = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-unconfirmed',
        workspacePaths: [wsB],
        lastUserInput: '<USER_REQUEST>check</USER_REQUEST>',
      },
      env,
    )
    const steps = (replay.injectSteps ?? []) as Array<{ systemMessage: { systemMessage: string } }>
    const replayedReset = steps.some((s) => s.systemMessage.systemMessage.includes('WS B Guard'))
    const state = (await sessionStore.read('conv-unconfirmed'))!

    expect(state.captureTurn).toBe(2)
    expect(state.pendingAutoDreamCheck).toBe(true)
    expect(state.workspaceRoot).toBe(wsB)
    expect(replayedReset).toBe(true)
  })

  it('没有新 Stop 也能发现已开启前的积压', async () => {
    vi.useFakeTimers()
    try {
      const baseTime = new Date('2026-12-19T10:00:00.000Z')
      vi.setSystemTime(baseTime)

      const dataDir = makeTempDir()
      const env = { PLUGIN_DATA: dataDir }
      const paths = resolveAgyDataPaths(env)
      const ws = '/ws/dormant-backlog'
      const wsKey = normalizeWorkspaceKey(ws)
      const configStore = new AgyConfigStore(paths.configPath)

      // Capture backlog while autoDream is disabled (default false)
      await configStore.savePatch({
        autoDream: false,
        autoDreamMinIntervalMs: 60_000,
      })

      const transcriptPath = join(dataDir, 'transcript-dormant.jsonl')
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: baseTime.toISOString(),
            content: '<USER_REQUEST>Fix build script</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: baseTime.toISOString(),
            content: 'Fixed build script.',
            tool_calls: [{ name: 'edit_file', args: { Path: `${ws}/package.json` } }],
          }),
          JSON.stringify({
            step_index: 2,
            source: 'SYSTEM',
            type: 'GENERIC',
            status: 'DONE',
            created_at: baseTime.toISOString(),
            content: 'Edited package.json',
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      await handleHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: 'conv-capture-while-off',
          workspacePaths: [ws],
          transcriptPath,
          terminationReason: 'NO_TOOL_CALL',
        },
        env,
      )

      // Also seed an expired (9-day-old) episode to verify only eligible backlog counts
      const domainSeed = await FileMemoryDomain.open({
        storePath: paths.storePath,
        lockPath: paths.lockPath,
        backupsDir: paths.backupsDir,
      })
      const engineSeed = new MemoryEngine({
        domain: domainSeed,
        config: await configStore.load(),
        now: () => baseTime,
      })
      await engineSeed.recover()
      await domainSeed.withWriteLock(async () => {
        await domainSeed.table('episodes').put('ep-expired-9d' as never, {
          id: 'ep-expired-9d' as never,
          sessionId: 'conv-old',
          turn: 1,
          kind: 'turn',
          workspaceKey: wsKey,
          workspaceRoot: ws,
          files: [],
          prompt: 'old turn',
          assistantFinal: 'done',
          outcome: 'success',
          status: 'new',
          attempts: 0,
          sourceSeqs: [0],
          createdAt: new Date(baseTime.getTime() - 9 * 86_400_000).toISOString(),
        })
      })

      // Turn autoDream ON without any new Stop event
      await configStore.savePatch({ autoDream: true })

      const countReminders = (responses: Array<Record<string, unknown>>): number =>
        responses.filter((res) => {
          const steps = (res.injectSteps ?? []) as Array<{
            systemMessage?: { systemMessage?: string }
          }>
          return steps.some((s) =>
            (s.systemMessage?.systemMessage ?? '').includes('[Memloom autoDream]'),
          )
        }).length

      // Two sessions in the same project call PreInvocation concurrently
      const firstWindowResponses = await Promise.all([
        handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: 'conv-dormant-a',
            workspacePaths: [ws],
            lastUserInput: '<USER_REQUEST>Session A task</USER_REQUEST>',
          },
          env,
        ),
        handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: 'conv-dormant-b',
            workspacePaths: [ws],
            lastUserInput: '<USER_REQUEST>Session B task</USER_REQUEST>',
          },
          env,
        ),
      ])
      const firstWindowReminders = countReminders(firstWindowResponses)

      // No workspace call must NOT emit autoDream reminder (preserve AGY no-workspace gate)
      const noWsRes = await handleHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-no-ws',
          lastUserInput: '<USER_REQUEST>General question</USER_REQUEST>',
        },
        env,
      )
      expect(countReminders([noWsRes])).toBe(0)

      // Advance past cooldown while episode remains unclaimed -> next window reminds once again
      vi.setSystemTime(new Date(baseTime.getTime() + 60_001))
      const nextWindowResponses = await Promise.all([
        handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: 'conv-dormant-a',
            workspacePaths: [ws],
            lastUserInput: '<USER_REQUEST>Session A next task</USER_REQUEST>',
          },
          env,
        ),
        handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: 'conv-dormant-b',
            workspacePaths: [ws],
            lastUserInput: '<USER_REQUEST>Session B next task</USER_REQUEST>',
          },
          env,
        ),
      ])
      const nextWindowReminders = countReminders(nextWindowResponses)

      // Public empty prepare + commit must remain valid and not count as a non-empty completed run
      const domain = await FileMemoryDomain.open({
        storePath: paths.storePath,
        lockPath: paths.lockPath,
        backupsDir: paths.backupsDir,
      })
      const engine = new MemoryEngine({
        domain,
        config: await configStore.load(),
        now: () => new Date(),
      })
      await engine.recover()
      const emptyPrepared = await domain.withWriteLock(() =>
        engine.prepareDream({
          scope: { kind: 'workspace', key: wsKey, root: ws },
          trigger: 'auto',
          since: new Date(baseTime.getTime() + 86_400_000).toISOString(),
        }),
      )
      expect(emptyPrepared.episodeIds).toEqual([])
      await domain.withWriteLock(() =>
        engine.commitDream({
          dreamId: emptyPrepared.dreamId,
          memories: [],
        }),
      )

      const completedNonEmpty = [...domain.table('dreams').entries()].filter(
        ([, run]) => run.status === 'completed' && run.episodes > 0,
      ).length

      expect(firstWindowReminders).toBe(1)
      expect(nextWindowReminders).toBe(1)
      expect(completedNonEmpty).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks Stop completion when enabled with capture off and exits cleanly when disabled', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    const configStore = new AgyConfigStore(paths.configPath)
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    // enabled=false: Stop writes nothing at all
    await configStore.savePatch({ enabled: false, autoCaptureEpisodes: false })
    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-disabled',
        workspacePaths: ['/ws/stop-flag'],
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    expect(await sessionStore.read('conv-stop-disabled')).toBeUndefined()

    // enabled=true with autoCaptureEpisodes=false: Stop still records completion marker
    await configStore.savePatch({ enabled: true, autoCaptureEpisodes: false })
    await handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-stop-capture-off',
        workspacePaths: ['/ws/stop-flag'],
        terminationReason: 'NO_TOOL_CALL',
      },
      env,
    )
    const state = await sessionStore.read('conv-stop-capture-off')
    expect(state?.lastStopAt).toBeTruthy()
  })

  it('冷启动慢不应发作废，换区不能借超时保留旧组', async () => {
    vi.useFakeTimers()
    const baseTime = new Date('2026-12-19T12:00:00.000Z')
    vi.setSystemTime(baseTime)

    try {
      const dataDir = makeTempDir('dsh-memory-agy-task10-')
      const env = { PLUGIN_DATA: dataDir }
      const paths = resolveAgyDataPaths(env)
      const wsA = 'C:\\ws\\alpha-layout'
      const wsB = 'C:\\ws\\beta-other'

      // Seed a workspace wiki entry uniquely matched by "layout"
      const domain = await FileMemoryDomain.open({
        storePath: paths.storePath,
        lockPath: paths.lockPath,
        backupsDir: paths.backupsDir,
      })
      const engine = new MemoryEngine({ domain, config: resolveMemoryConfig() })
      await engine.recover()
      let layoutId = ''
      await domain.withWriteLock(async () => {
        const created = await engine.write(
          {
            type: 'wiki',
            scope: 'workspace',
            title: 'Desktop layout spacing',
            body: 'Always keep layout gutters at 16px for desktop panels.',
            importance: 0.4,
          },
          { key: normalizeWorkspaceKey(wsA), root: wsA },
        )
        layoutId = created.record.id
        // Also seed a workspace B lesson so switch tests can verify isolation
        await engine.write(
          {
            type: 'lesson',
            scope: 'workspace',
            title: 'Beta workspace rule',
            body: 'Beta rule only visible inside workspace B.',
            importance: 0.9,
          },
          { key: normalizeWorkspaceKey(wsB), root: wsB },
        )
      })
      const validStoreBytes = readFileSync(paths.storePath)

      const extractText = (res: Record<string, unknown>): string => {
        const steps = (res.injectSteps ?? []) as Array<{ systemMessage: { systemMessage: string } }>
        return steps.map((s) => s.systemMessage.systemMessage).join('\n')
      }

      const sentAtTurns: number[] = []
      const sameQuery = '<USER_REQUEST>Please check the layout guidelines</USER_REQUEST>'
      const convId = 'conv-task10-window'

      // Turn 1: initial hit should deliver layoutId
      const t1 = await handleHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: convId,
          workspacePaths: [wsA],
          lastUserInput: sameQuery,
        },
        env,
      )
      const t1Text = extractText(t1)
      expect(t1Text).toContain(layoutId)
      sentAtTurns.push(1)

      // Raw user input must NOT be persisted in session state
      const rawSessionJson = readFileSync(join(paths.sessionsDir, `${convId}.json`), 'utf8')
      expect(rawSessionJson).not.toContain('Please check the layout guidelines')

      // Re-entry within 30s without Stop: must skip and NOT advance turn count
      vi.setSystemTime(new Date(baseTime.getTime() + 10_000))
      const reentry = await handleHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: convId,
          workspacePaths: [wsA],
          lastUserInput: sameQuery,
        },
        env,
      )
      expect(extractText(reentry)).toBe('')

      // Now Stop and repeat the same text for effective turns 2, 3, 4, 5, 6
      for (let turn = 2; turn <= 6; turn += 1) {
        vi.setSystemTime(new Date(baseTime.getTime() + turn * 20_000))
        await handleHookEvent(
          {
            hookEventName: 'Stop',
            conversationId: convId,
            workspacePaths: [wsA],
            terminationReason: 'NO_TOOL_CALL',
          },
          env,
        )
        const res = await handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: convId,
            workspacePaths: [wsA],
            lastUserInput: sameQuery,
          },
          env,
        )
        if (extractText(res).includes(layoutId)) {
          sentAtTurns.push(turn)
        }
      }

      // 3 slow cold starts (FileMemoryDomain.open takes 700ms > 500ms query budget):
      // slow startup MUST NOT trigger invalidations or resets.
      let slowResets = 0
      const realOpen = FileMemoryDomain.open.bind(FileMemoryDomain)
      const slowOpenSpy = vi.spyOn(FileMemoryDomain, 'open').mockImplementation(async (opts) => {
        vi.setSystemTime(new Date(Date.now() + 700))
        return await realOpen(opts)
      })
      try {
        for (let i = 0; i < 3; i += 1) {
          await handleHookEvent(
            {
              hookEventName: 'Stop',
              conversationId: convId,
              workspacePaths: [wsA],
              terminationReason: 'NO_TOOL_CALL',
            },
            env,
          )
          const res = await handleHookEvent(
            {
              hookEventName: 'PreInvocation',
              conversationId: convId,
              workspacePaths: [wsA],
              lastUserInput: `<USER_REQUEST>unrelated check ${i}</USER_REQUEST>`,
            },
            env,
          )
          const text = extractText(res)
          if (text.includes('作废') || text.includes('失效') || text.includes('invalidat')) {
            slowResets += 1
          }
        }
      } finally {
        slowOpenSpy.mockRestore()
      }

      // 2 consecutive same-epoch corruptions -> invalidate ONCE, not twice
      writeFileSync(paths.storePath, '{{{ CORRUPT_STORE', 'utf8')
      let invalidations = 0
      for (let i = 0; i < 2; i += 1) {
        const res = await handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: convId,
            workspacePaths: [wsA],
            lastUserInput: `<USER_REQUEST>after corrupt ${i}</USER_REQUEST>`,
          },
          env,
        )
        const text = extractText(res)
        if (text.length > 0 && /失效|作废|invalidat|reset|不可用|恢复/i.test(text)) {
          invalidations += 1
        }
      }

      // Recover store -> rebuild ONCE
      writeFileSync(paths.storePath, validStoreBytes)
      let rebuilds = 0
      for (let i = 0; i < 2; i += 1) {
        await handleHookEvent(
          {
            hookEventName: 'Stop',
            conversationId: convId,
            workspacePaths: [wsA],
            terminationReason: 'NO_TOOL_CALL',
          },
          env,
        )
        const res = await handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: convId,
            workspacePaths: [wsA],
            lastUserInput: `<USER_REQUEST>layout check after recover ${i}</USER_REQUEST>`,
          },
          env,
        )
        const text = extractText(res)
        if (text.includes(layoutId) || (i === 0 && text.includes('记忆索引已重置'))) {
          rebuilds += 1
        }
      }

      // Workspace switch while store is corrupt MUST still invalidate old workspace group
      writeFileSync(paths.storePath, '{{{ CORRUPT_ON_SWITCH', 'utf8')
      const switchRes = await handleHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: convId,
          workspacePaths: [wsB],
          lastUserInput: '<USER_REQUEST>switched workspace</USER_REQUEST>',
        },
        env,
      )
      expect(extractText(switchRes).length).toBeGreaterThan(0)
      expect(extractText(switchRes)).not.toContain('Beta workspace rule')

      expect(slowResets).toBe(0)
      expect(invalidations).toBe(1)
      expect(rebuilds).toBe(1)
      expect(sentAtTurns).toEqual([1, 6])
    } finally {
      vi.useRealTimers()
    }
  })

  it('enforces canRepeat boundary, 64-ID group reset count, and 500ms query timeout without losing reminders', async () => {
    expect(canRepeat(1, 1)).toBe(false)
    expect(canRepeat(1, 5)).toBe(false)
    expect(canRepeat(1, 6)).toBe(true)
    expect(canRepeat(2, 10)).toBe(true)

    const win = recordTurnShown(
      createTurnWindow('ep'),
      Array.from({ length: TURN_MAX_DISTINCT_IDS + 1 }, (_, i) => `id-${i}`),
      1,
    )
    expect(countDistinctGroupIds(undefined, win)).toBe(TURN_MAX_DISTINCT_IDS + 1)

    vi.useFakeTimers()
    const baseTime = new Date('2026-12-19T13:00:00.000Z')
    vi.setSystemTime(baseTime)
    try {
      const dataDir = makeTempDir('dsh-memory-agy-qtimeout-')
      const env = { PLUGIN_DATA: dataDir }
      const paths = resolveAgyDataPaths(env)
      const ws = 'C:\\ws\\timeout-check'
      await seedMemory(dataDir, ws, 'Timeout baseline rule', 'Keep timeout rule visible.')

      const configStore = new AgyConfigStore(paths.configPath)
      await configStore.savePatch({ autoDream: true, autoDreamMinIntervalMs: 300_000 })

      const first = await handleHookEvent(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-timeout',
          workspacePaths: [ws],
          lastUserInput: '<USER_REQUEST>initial question</USER_REQUEST>',
        },
        env,
      )
      expect(JSON.stringify(first)).toContain('Timeout baseline rule')

      // Simulate post-open candidate query exceeding 500ms
      const origSearch = MemoryEngine.prototype.search
      const searchSpy = vi.spyOn(MemoryEngine.prototype, 'search').mockImplementation(function (
        this: MemoryEngine,
        req,
      ) {
        vi.setSystemTime(new Date(Date.now() + 650))
        return origSearch.call(this, req)
      })
      try {
        const timedOut = await handleHookEvent(
          {
            hookEventName: 'PreInvocation',
            conversationId: 'conv-timeout',
            workspacePaths: [ws],
            lastUserInput: '<USER_REQUEST>slow query candidate</USER_REQUEST>',
          },
          env,
        )
        // Must NOT invalidate or emit new index entries on pure query timeout
        expect(timedOut).toEqual({})
      } finally {
        searchSpy.mockRestore()
      }

      const state = await new AgySessionStateStore(paths.sessionsDir).read('conv-timeout')
      expect(state?.lastQueryTimeoutAt).toBeTruthy()
      expect(state?.turnWindow?.turn).toBe(1)
      expect(state?.storageFault).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts recallMode in AGY memory_config and rejects invalid values', async () => {
    const dataDir = makeTempDir('dsh-memory-agy-recall-cfg-')
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: dataDir })
    const configStore = new AgyConfigStore(paths.configPath)
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config: await configStore.load() })
    await engine.recover()

    const tools = createAgyTools({
      domain,
      engine,
      configStore,
      sessionStore,
      dataDir,
    })
    const configTool = tools.find((t) => t.name === 'memory_config')!
    const updated = (await configTool.execute(
      { recallMode: 'baseline' },
      { workspace: null, bot: null, approvedScopeOverride: false, trustedHost: false },
    )) as { updated: string[]; config: { recallMode: string } }
    expect(updated.updated).toEqual(['recallMode'])
    expect(updated.config.recallMode).toBe('baseline')

    const reloaded = await configStore.load()
    expect(reloaded.recallMode).toBe('baseline')

    await expect(
      configTool.execute(
        { recallMode: 'invalid' },
        { workspace: null, bot: null, approvedScopeOverride: false, trustedHost: false },
      ),
    ).rejects.toThrow()
  })
})
