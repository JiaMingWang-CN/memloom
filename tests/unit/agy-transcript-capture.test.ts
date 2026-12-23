import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveAgyDataPaths } from '../../src/agy/paths.ts'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { FileMemoryDomain } from '../../src/agy/storage.ts'
import { captureAgyTranscript } from '../../src/agy/transcript-capture.ts'
import { resolveMemoryConfig } from '../../src/core/config.ts'
import { MemoryEngine } from '../../src/core/engine.ts'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-memory-agy-capture-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeJsonl(filePath: string, lines: readonly (Record<string, unknown> | string)[]): void {
  const text = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n')
  writeFileSync(filePath, `${text}\n`, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('captureAgyTranscript', () => {
  it('captures whitelisted fields, unwraps compact JSON-stringified args, redacts secrets, excludes thinking/GENERIC bodies, skips corrupt JSONL lines, and advances cursor', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript.jsonl')
    const secretKey = 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456'
    const secretThinking = 'INTERNAL_THINKING_TOP_SECRET_MARKER'
    const secretFileBody = 'SENSITIVE_FILE_CONTENT_SHOULD_NEVER_BE_STORED'

    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T01:00:00.000Z',
        content: `<USER_REQUEST>\nFix build error with key ${secretKey} in a.ts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nWorkspace: C:\\ws\\demo\nSECRET_META_IGNORED\n</ADDITIONAL_METADATA>`,
      },
      '{{{ broken json line that must be skipped safely',
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T01:00:01.000Z',
        thinking: `Private chain of thought: ${secretThinking}`,
        content: 'Updated a.ts and ran verification.',
        tool_calls: [
          {
            name: 'write_file',
            args: {
              // Compact transcript.jsonl JSON-stringified arg value
              Path: JSON.stringify('C:\\ws\\demo\\a.ts'),
              Content: JSON.stringify(secretFileBody),
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('pnpm test'),
              Cwd: JSON.stringify('C:\\ws\\demo'),
            },
          },
        ],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T01:00:02.000Z',
        content: `Wrote file successfully\nLine 2 ok\n${secretFileBody}`,
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T01:00:03.000Z',
        content: `Command exited with code 1\nSyntaxError: unexpected token using ${secretKey}\n${secretFileBody}\nmore stdout line 4`,
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T01:00:04.000Z',
        thinking: secretThinking,
        content: 'Retrying command after fix.',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('pnpm test'),
              Cwd: JSON.stringify('C:\\ws\\demo'),
            },
          },
        ],
      },
      {
        step_index: 5,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T01:00:05.000Z',
        content: `Command exited with code 0\nAll tests passed\n${secretFileBody}`,
      },
    ])

    const report = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-1',
      workspaceRoot: 'C:\\ws\\demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
      now: () => new Date('2026-11-25T01:01:00.000Z'),
    })

    expect(report.processedSteps).toBe(6)
    expect(report.lastStepIndex).toBe(5)
    expect(report.episodesCreated).toBe(3) // tool-failure + tool-recovery + turn
    expect(report.worklogsCreated).toBe(1)
    expect(report.directMemoriesCreated).toBe(0)

    // Verify cursor advanced
    const cursor = domain.table('session_cursors').get('conv-1')
    expect(cursor?.lastProcessedSeq).toBe(5)

    // Verify episodes
    const episodes = [...domain.table('episodes').entries()].map(([, ep]) => ep)
    const turnEp = episodes.find((ep) => ep.kind === 'turn')
    const failEp = episodes.find((ep) => ep.kind === 'tool-failure')
    const recEp = episodes.find((ep) => ep.kind === 'tool-recovery')

    expect(turnEp).toBeDefined()
    expect(turnEp?.prompt).toContain('Fix build error')
    expect(turnEp?.prompt).toContain('[REDACTED]')
    expect(turnEp?.prompt).not.toContain(secretKey)
    expect(turnEp?.prompt).not.toContain('ADDITIONAL_METADATA')
    expect(turnEp?.prompt).not.toContain('SECRET_META_IGNORED')
    expect(turnEp?.files).toContain('C:\\ws\\demo\\a.ts')
    expect(turnEp?.outcome).toBe('completed')

    expect(failEp).toBeDefined()
    expect(failEp?.toolName).toBe('run_command')
    expect(failEp?.toolError).toContain('Command exited with code 1')
    expect(failEp?.toolError).toContain('[REDACTED]')
    expect(failEp?.toolError).not.toContain(secretKey)
    expect(failEp?.toolError).not.toContain(secretFileBody)
    expect(Buffer.byteLength(failEp?.toolError ?? '', 'utf8')).toBeLessThanOrEqual(1024)

    expect(recEp).toBeDefined()
    expect(recEp?.toolName).toBe('run_command')
    expect(recEp?.sourceSeqs).toEqual([3, 5])

    // Verify serialized episodes & memories contain zero thinking or GENERIC file body leakage
    const allMemories = [...domain.table('memories').entries()].map(([, m]) => m)
    const serialized = JSON.stringify({ episodes, allMemories })
    expect(serialized).not.toContain(secretThinking)
    expect(serialized).not.toContain(secretFileBody)
    expect(serialized).not.toContain(secretKey)

    // Verify worklog created
    const worklog = allMemories.find((m) => m.type === 'worklog' && m.worklogKind === 'turn')
    expect(worklog).toBeDefined()
    expect(worklog?.ownership).toBe('derived')
    expect(worklog?.origin).toBe('system')

    // Re-running with no new steps is a no-op
    const secondReport = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-1',
      workspaceRoot: 'C:\\ws\\demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(secondReport.processedSteps).toBe(0)
    expect(secondReport.episodesCreated).toBe(0)
    expect(secondReport.lastStepIndex).toBe(5)
  })

  it('splits multi-turn increments at USER_INPUT boundaries and detects cross-process user-correction via sessionStore', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-multi.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T02:00:00.000Z',
        content: '<USER_REQUEST>Create module A</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T02:00:01.000Z',
        content: 'Created module A using npm.',
      },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T02:00:02.000Z',
        content: '<USER_REQUEST>Now create module B</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T02:00:03.000Z',
        content: 'Created module B with yarn.',
      },
    ])

    const first = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-multi',
      workspaceRoot: '/ws/multi',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })

    expect(first.processedSteps).toBe(4)
    expect(first.episodesCreated).toBe(2)

    const savedState = await sessionStore.read('conv-multi')
    expect(savedState?.captureTurn).toBe(2)
    expect(savedState?.previousAssistantText).toBe('Created module B with yarn.')

    // Append turn 3: user correction in a subsequent Stop Hook process
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T02:00:00.000Z',
        content: '<USER_REQUEST>Create module A</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T02:00:01.000Z',
        content: 'Created module A using npm.',
      },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T02:00:02.000Z',
        content: '<USER_REQUEST>Now create module B</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T02:00:03.000Z',
        content: 'Created module B with yarn.',
      },
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T02:01:00.000Z',
        content: '<USER_REQUEST>不对，不要用 yarn，应该是 pnpm</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T02:01:01.000Z',
        content: 'Switched to pnpm.',
      },
    ])

    const second = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-multi',
      workspaceRoot: '/ws/multi',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })

    expect(second.processedSteps).toBe(2)
    expect(second.worklogsCreated).toBe(1) // correction triggers worklog

    const episodes = [...domain.table('episodes').entries()].map(([, ep]) => ep)
    const correctionEp = episodes.find((ep) => ep.kind === 'user-correction')
    expect(correctionEp).toBeDefined()
    expect(correctionEp?.turn).toBe(3)
    expect(correctionEp?.correctionText).toContain('不对')
    expect(correctionEp?.assistantFinal).toBe('Created module B with yarn.')
  })

  it('persists oral remember as active system/user memory, respects negation guard, and deduplicates when memory_write was called in the same turn', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-remember.jsonl')
    writeJsonl(transcriptPath, [
      // Turn 1: oral remember without memory_write -> creates active memory
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T03:00:00.000Z',
        content: '<USER_REQUEST>记住以后都用 pnpm 运行脚本</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T03:00:01.000Z',
        content: '好的，我记住了。',
      },
      // Turn 2: negated remember -> must NOT create memory
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T03:00:02.000Z',
        content: '<USER_REQUEST>不要记住这条临时调试命令</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T03:00:03.000Z',
        content: '收到，不会保存。',
      },
      // Turn 3: oral remember WITH explicit memloom_memory_write -> deduplicated
      {
        step_index: 4,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T03:00:04.000Z',
        content: '<USER_REQUEST>记住接口路径统一使用 kebab-case</USER_REQUEST>',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T03:00:05.000Z',
        content: '已写入记忆。',
        tool_calls: [
          {
            name: 'memloom_memory_write',
            args: { title: 'kebab-case' },
          },
        ],
      },
      {
        step_index: 6,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T03:00:06.000Z',
        content: '{"id":"m-1"}',
      },
    ])

    const report = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-rem',
      workspaceRoot: '/ws/rem',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })

    expect(report.directMemoriesCreated).toBe(1)

    const memories = [...domain.table('memories').entries()]
      .map(([, m]) => m)
      .filter((m) => m.type !== 'worklog')
    expect(memories).toHaveLength(1)
    expect(memories[0]?.status).toBe('active')
    expect(memories[0]?.origin).toBe('system')
    expect(memories[0]?.ownership).toBe('user')
    expect(memories[0]?.type).toBe('preference')
    expect(memories[0]?.body).toContain('记住以后都用 pnpm 运行脚本')
  })

  it('falls back to stripping ADDITIONAL_METADATA when USER_REQUEST tag is absent and deduplicates wrapped call_mcp_tool memory_write', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-fallback.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T03:30:00.000Z',
        content:
          'Remember to keep API responses deterministic\n<ADDITIONAL_METADATA>ignored metadata</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T03:30:01.000Z',
        content: 'Saved via MCP tool.',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: JSON.stringify('memloom_memory'),
              ToolName: JSON.stringify('memory_write'),
              Arguments: JSON.stringify({ title: 'Deterministic API' }),
            },
          },
        ],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T03:30:02.000Z',
        content: '{"id":"m-2"}',
      },
    ])

    const report = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-fallback',
      workspaceRoot: '/ws/fallback',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })

    expect(report.processedSteps).toBe(3)
    expect(report.directMemoriesCreated).toBe(0)
    const memories = [...domain.table('memories').entries()].map(([, m]) => m)
    expect(memories).toHaveLength(0)
  })

  it('skips turn worklog when terminationReason is USER_CANCELED, subagent is true, or worklogCapture is off', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-cancel.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T04:00:00.000Z',
        content: '<USER_REQUEST>Refactor helper.ts</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T04:00:01.000Z',
        content: 'Updated helper.ts.',
        tool_calls: [{ name: 'edit_file', args: { Path: '/ws/demo/helper.ts' } }],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T04:00:02.000Z',
        content: 'Edited file',
      },
    ])

    const canceled = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-canceled',
      workspaceRoot: '/ws/demo',
      terminationReason: 'USER_CANCELED',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(canceled.worklogsCreated).toBe(0)

    const subagent = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-subagent',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      subagent: true,
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(subagent.worklogsCreated).toBe(0)

    const offConfig = resolveMemoryConfig({ worklogCapture: 'off' })
    const offResult = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-off',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config: offConfig,
    })
    expect(offResult.worklogsCreated).toBe(0)
  })

  it('reads session_cursors inside withWriteLock to avoid duplicate capture after peer writes and skips unrelated ServerName call_mcp_tool', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-peer-sync.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-25T05:00:00.000Z',
        content: '<USER_REQUEST>Remember to test unrelated MCP calls</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-25T05:00:01.000Z',
        content: 'Checked external memory server.',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: 'other-plugin_notes',
              ToolName: 'memory_write',
              Arguments: { title: 'unrelated' },
            },
          },
        ],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-25T05:00:02.000Z',
        content: 'ok',
      },
    ])

    // Simulate another process advancing session_cursors on disk after `domain` opened
    const peerDomain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    await peerDomain.table('session_cursors').put('conv-peer', {
      sessionId: 'conv-peer',
      workspaceKey: '/ws/demo',
      lastProcessedSeq: 2,
      lastProcessedAt: '2026-11-25T05:00:03.000Z',
    })

    const syncedReport = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-peer',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(syncedReport.processedSteps).toBe(0)
    expect(syncedReport.episodesCreated).toBe(0)

    // For a fresh conversation, call_mcp_tool targeting other-plugin_notes does NOT suppress oral remember dedup
    const freshReport = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-unrelated-srv',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(freshReport.processedSteps).toBe(3)
    expect(freshReport.directMemoriesCreated).toBe(1)
  })

  it('skips transient tool errors and USER_CANCELED turns without user corrections', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-transient-cancel.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-26T00:00:00.000Z',
        content: '<USER_REQUEST>Search missing symbol</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-26T00:00:01.000Z',
        content: 'Searching.',
        tool_calls: [{ name: 'grep_search', args: { Query: 'nope' } }],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-11-26T00:00:02.000Z',
        content: 'SEARCH_FAILED: no index ready',
      },
    ])

    const report = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-transient-cancel',
      workspaceRoot: '/ws/demo',
      terminationReason: 'USER_CANCELED',
      domain,
      engine,
      sessionStore,
      config,
    })

    expect(report.episodesCreated).toBe(0)
    expect(domain.table('episodes').size).toBe(0)
  })

  it('skips dream/organize subagent turns with send_message, empty-prompt subagent probes, and increments turn across multi-stop continuations', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    // 1. Dream subagent calling memory_dream_prepare + memory_dream_commit + send_message must NOT self-capture
    const dreamTranscript = join(base, 'transcript-dream-subagent.jsonl')
    writeJsonl(dreamTranscript, [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:36:31.000Z',
        content: 'Preparing dream batch.',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: { ServerName: 'memloom_memory', ToolName: 'memory_dream_prepare', Arguments: {} },
          },
        ],
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:36:32.000Z',
        content: '{"dreamId":"d1","episodes":[]}',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:36:33.000Z',
        content: '已通过 send_message 汇报整理完成。',
        tool_calls: [{ name: 'send_message', args: { Recipient: 'parent-1', Message: 'done' } }],
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:36:34.000Z',
        content: 'sent',
      },
    ])

    const dreamReport = await captureAgyTranscript({
      transcriptPath: dreamTranscript,
      conversationId: 'conv-dream-subagent',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(dreamReport.episodesCreated).toBe(0)
    expect(dreamReport.detectedSubagent).toBe(true)

    // 1b. Dream turn that also reads SKILL.md / lazy MCP schema via read_file and has USER_INPUT must still NOT self-capture
    const dreamWithReadTranscript = join(base, 'transcript-dream-with-read.jsonl')
    writeJsonl(dreamWithReadTranscript, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T10:37:00.000Z',
        content: '<USER_REQUEST>Run memory-dream two-stage consolidation</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:37:01.000Z',
        content: 'Reading skill and lazy schema.',
        tool_calls: [
          { name: 'read_file', args: { Path: '/skills/memory-dream/SKILL.md' } },
          {
            name: 'call_mcp_tool',
            args: { ServerName: 'memloom_memory', ToolName: 'memory_dream_prepare', Arguments: {} },
          },
          { name: 'send_message', args: { Recipient: 'parent-1', Message: 'dream done' } },
        ],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:37:02.000Z',
        content: '# skill',
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:37:03.000Z',
        content: '{"dreamId":"d2","episodes":[]}',
      },
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:37:04.000Z',
        content: 'sent',
      },
    ])
    const dreamWithReadReport = await captureAgyTranscript({
      transcriptPath: dreamWithReadTranscript,
      conversationId: 'conv-dream-with-read',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(dreamWithReadReport.episodesCreated).toBe(0)
    expect(dreamWithReadReport.detectedSubagent).toBe(true)

    // 2. Empty-prompt subagent probe with only assistant text / send_message produces 0 episodes
    const probeTranscript = join(base, 'transcript-probe-subagent.jsonl')
    writeJsonl(probeTranscript, [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T10:03:36.000Z',
        content: '已通过 `send_message` 回复 `REPLY_OK`。',
        tool_calls: [
          { name: 'send_message', args: { Recipient: 'parent-1', Message: 'REPLY_OK' } },
        ],
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T10:03:37.000Z',
        content: 'ok',
      },
    ])

    const probeReport = await captureAgyTranscript({
      transcriptPath: probeTranscript,
      conversationId: 'conv-probe-subagent',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(probeReport.episodesCreated).toBe(0)
    expect(probeReport.detectedSubagent).toBe(true)
    expect(domain.table('episodes').size).toBe(0)

    // 3. Multi-stop continuation with real file edits advances turn number monotonically
    const contTranscript = join(base, 'transcript-cont.jsonl')
    writeJsonl(contTranscript, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T11:00:00.000Z',
        content: '<USER_REQUEST>Update a.ts</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T11:00:01.000Z',
        content: 'Edited a.ts.',
        tool_calls: [{ name: 'edit_file', args: { Path: '/ws/demo/a.ts' } }],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T11:00:02.000Z',
        content: 'ok',
      },
    ])

    const firstStop = await captureAgyTranscript({
      transcriptPath: contTranscript,
      conversationId: 'conv-cont',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(firstStop.episodesCreated).toBe(1)

    // Append a continuation step (no new USER_INPUT) that edits b.ts
    writeJsonl(contTranscript, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-04T11:00:00.000Z',
        content: '<USER_REQUEST>Update a.ts</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T11:00:01.000Z',
        content: 'Edited a.ts.',
        tool_calls: [{ name: 'edit_file', args: { Path: '/ws/demo/a.ts' } }],
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T11:00:02.000Z',
        content: 'ok',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T11:00:10.000Z',
        content: 'Also updated b.ts.',
        tool_calls: [{ name: 'edit_file', args: { Path: '/ws/demo/b.ts' } }],
      },
      {
        step_index: 4,
        source: 'SYSTEM',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-04T11:00:11.000Z',
        content: 'ok',
      },
    ])

    const secondStop = await captureAgyTranscript({
      transcriptPath: contTranscript,
      conversationId: 'conv-cont',
      workspaceRoot: '/ws/demo',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(secondStop.episodesCreated).toBe(1)
    const turns = [...domain.table('episodes').entries()]
      .map(([, e]) => e)
      .filter((e) => e.sessionId === 'conv-cont' && e.kind === 'turn')
      .map((e) => e.turn)
      .sort((a, b) => a - b)
    expect(turns).toEqual([1, 2])
  })

  it('preserves cursor on write failure, keeps same-text distinct turns, and drops duplicates on replay', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const transcriptPath = join(base, 'transcript-replay-recovery.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-19T01:00:00.000Z',
        content: '<USER_REQUEST>Run pnpm test</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-19T01:00:01.000Z',
        content: 'Passed.',
      },
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-19T01:01:00.000Z',
        content: '<USER_REQUEST>Run pnpm test</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-19T01:01:01.000Z',
        content: 'Passed.',
      },
    ])

    const cursorBefore = domain.table('session_cursors').get('conv-replay')
    const originalAppend = engine.appendEpisode.bind(engine)
    let failOnce = true
    engine.appendEpisode = async (epInput) => {
      if (failOnce) {
        failOnce = false
        throw new Error('simulated disk write failure')
      }
      return originalAppend(epInput)
    }

    await expect(
      captureAgyTranscript({
        transcriptPath,
        conversationId: 'conv-replay',
        workspaceRoot: '/ws/replay',
        terminationReason: 'NO_TOOL_CALL',
        domain,
        engine,
        sessionStore,
        config,
      }),
    ).rejects.toThrow('simulated disk write failure')

    const cursorAfterFailure = domain.table('session_cursors').get('conv-replay')
    expect(cursorAfterFailure).toEqual(cursorBefore)

    // Retry after transient write failure: both same-text turns are captured distinctly
    const retryReport = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-replay',
      workspaceRoot: '/ws/replay',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    expect(retryReport.episodesCreated).toBe(2)

    // Replay the exact same transcript increment: zero duplicate episodes
    const replayReport = await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-replay',
      workspaceRoot: '/ws/replay',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })
    const turnEpisodes = [...domain.table('episodes').entries()]
      .map(([, ep]) => ep)
      .filter((ep) => ep.sessionId === 'conv-replay' && ep.kind === 'turn')
    const distinctTurns = new Set(turnEpisodes.map((ep) => ep.turn)).size
    const replayedDuplicates = replayReport.episodesCreated
    expect(distinctTurns).toBe(2)
    expect(replayedDuplicates).toBe(0)
  })

  it('preserves lastStopAt and supplementalIndexSources when updating session state', async () => {
    const base = makeTempDir()
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: base })
    const config = resolveMemoryConfig()
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config })
    await engine.recover()
    const sessionStore = new AgySessionStateStore(paths.sessionsDir)

    const existingStopAt = '2026-12-19T12:00:00.000Z'
    const existingSupplemental = [
      {
        kind: 'memloom' as const,
        form: 'memory-index' as const,
        mode: 'baseline' as const,
        protocolVersion: 1 as const,
        baselineId: 'b-supp',
        scopeKey: 'global',
        changes: [],
        invalidations: [],
      },
    ]
    await sessionStore.write({
      conversationId: 'conv-preserve-stop',
      workspaceRoot: '/ws/preserve',
      scopeKey: 'c:/ws/preserve',
      indexSources: [],
      supplementalIndexSources: existingSupplemental,
      lastStopAt: existingStopAt,
      captureTurn: 0,
      updatedAt: existingStopAt,
    })

    const transcriptPath = join(base, 'transcript-preserve.jsonl')
    writeJsonl(transcriptPath, [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-19T12:01:00.000Z',
        content: '<USER_REQUEST>Run verification</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-19T12:01:01.000Z',
        content: 'Verification passed.',
      },
    ])

    await captureAgyTranscript({
      transcriptPath,
      conversationId: 'conv-preserve-stop',
      workspaceRoot: '/ws/preserve',
      terminationReason: 'NO_TOOL_CALL',
      domain,
      engine,
      sessionStore,
      config,
    })

    const after = await sessionStore.read('conv-preserve-stop')
    expect(after?.lastStopAt).toBe(existingStopAt)
    expect(after?.supplementalIndexSources).toEqual(existingSupplemental)
    await domain.close()
  })
})
