import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import { handleHookEvent, runHookCli } from '../../src/agy/hook-cli.ts'
import { resolveAgyDataPaths } from '../../src/agy/paths.ts'
import { beginDelivery, finishDelivery } from '../../src/agy/session-delivery.ts'
import { AgySessionStateStore } from '../../src/agy/session-state.ts'
import { FileMemoryDomain } from '../../src/agy/storage.ts'
import { resolveMemoryConfig } from '../../src/core/config.ts'
import { MemoryEngine } from '../../src/core/engine.ts'
import { normalizeWorkspaceKey } from '../../src/core/workspace.ts'
import { MEMORY_INDEX_SOURCE_KIND, MemoryId, type MemoryRecord } from '../../src/shared/types.ts'
import { writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-agy-concurrency-'))
  tempDirs.push(dir)
  return dir
}

function runWorker(storePath: string, workerIndex: number, count: number): Promise<void> {
  const storageUrl = pathToFileURL(join(process.cwd(), 'src/agy/storage.ts')).href
  const contractUrl = pathToFileURL(join(process.cwd(), 'src/core/storage-contract.ts')).href
  const typesUrl = pathToFileURL(join(process.cwd(), 'src/shared/types.ts')).href

  const script = `
    import { FileMemoryDomain } from ${JSON.stringify(storageUrl)};
    import { contentDigest } from ${JSON.stringify(contractUrl)};
    import { MemoryId } from ${JSON.stringify(typesUrl)};

    const storePath = process.argv[1];
    const worker = Number(process.argv[2]);
    const count = Number(process.argv[3]);
    const domain = await FileMemoryDomain.open({ storePath, lockTimeoutMs: 10000 });
    for (let i = 0; i < count; i += 1) {
      const id = \`w\${worker}-m\${i}\`;
      const base = {
        id: MemoryId(id),
        type: 'lesson',
        scope: { kind: 'workspace', key: 'c:/ws/concurrent', root: 'C:/ws/concurrent' },
        origin: 'user',
        ownership: 'user',
        pinned: false,
        title: \`Title \${id}\`,
        body: \`Body \${id}\`,
        tags: [],
        status: 'active',
        confidence: 0.9,
        importance: 0.8,
        contentRevision: 1,
        statsRevision: 0,
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        matchCount: 0,
        useCount: 0,
        sourceRefs: [],
        sourceEpisodeIds: [],
        supersedes: [],
      };
      const record = { ...base, contentHash: contentDigest(base) };
      await domain.withWriteLock(async () => {
        await domain.table('memories').put(record.id, record);
      });
    }
  `

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        script,
        storePath,
        String(workerIndex),
        String(count),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`Worker ${workerIndex} exited with code ${code}: ${stderr}`))
    })
  })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('FileMemoryDomain multi-process concurrency and reload', () => {
  it('serializes 4 concurrent Node child processes writing 5 records each with zero lost writes and notifies onReload', async () => {
    const dir = makeTempDir()
    const storePath = join(dir, 'memory.json')
    const onReload = vi.fn()

    const reader = await FileMemoryDomain.open({ storePath, onReload })
    expect(reader.table('memories').size).toBe(0)

    await Promise.all([
      runWorker(storePath, 0, 5),
      runWorker(storePath, 1, 5),
      runWorker(storePath, 2, 5),
      runWorker(storePath, 3, 5),
    ])

    const changed = await reader.syncFromDiskIfChanged()
    expect(changed).toBe(true)
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(reader.table('memories').size).toBe(20)

    for (let w = 0; w < 4; w += 1) {
      for (let i = 0; i < 5; i += 1) {
        const rec: MemoryRecord | undefined = reader.table('memories').get(MemoryId(`w${w}-m${i}`))
        expect(rec?.title).toBe(`Title w${w}-m${i}`)
      }
    }

    const unchanged = await reader.syncFromDiskIfChanged()
    expect(unchanged).toBe(false)
    expect(onReload).toHaveBeenCalledTimes(1)
  }, 20_000)
})

describe('AGY session state concurrency and delivery confirmation', () => {
  async function seedLesson(dataDir: string, ws: string, title: string, body: string) {
    const paths = resolveAgyDataPaths({ PLUGIN_DATA: dataDir })
    const domain = await FileMemoryDomain.open({
      storePath: paths.storePath,
      lockPath: paths.lockPath,
      backupsDir: paths.backupsDir,
    })
    const engine = new MemoryEngine({ domain, config: resolveMemoryConfig() })
    await engine.recover()
    await domain.withWriteLock(async () => {
      await engine.write(
        { type: 'lesson', scope: 'workspace', title, body, importance: 0.9 },
        { key: normalizeWorkspaceKey(ws), root: ws },
      )
    })
  }

  function runHookProcess(dataDir: string, payload: Record<string, unknown>): Promise<string> {
    const hookUrl = pathToFileURL(join(process.cwd(), 'src/agy/hook-cli.ts')).href
    const script = `
      import { Readable, Writable } from 'node:stream';
      import { runHookCli } from ${JSON.stringify(hookUrl)};
      const payload = process.argv[1];
      let out = '';
      const sink = new Writable({
        write(chunk, _enc, cb) { out += chunk.toString('utf8'); cb(); },
      });
      await runHookCli(Readable.from([payload]), sink, { PLUGIN_DATA: process.argv[2] });
      process.stdout.write(out);
    `
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--experimental-strip-types',
          '--input-type=module',
          '-e',
          script,
          JSON.stringify(payload),
          dataDir,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
      })
      child.on('error', reject)
      child.on('exit', (code) => {
        if (code === 0) resolve(stdout.trim())
        else reject(new Error(`Hook child exited with code ${code}: ${stderr}`))
      })
    })
  }

  it('旧 PreInvocation 不得覆盖新工作区的 Stop', async () => {
    const dataDir = makeTempDir()
    const env = { PLUGIN_DATA: dataDir }
    const paths = resolveAgyDataPaths(env)
    const wsA = '/ws/agy-conc-a'
    const wsB = '/ws/agy-conc-b'
    const conversationId = 'conv-conc-merge'

    await new AgyConfigStore(paths.configPath).savePatch({
      autoDream: true,
      autoCaptureEpisodes: true,
      refreshIndexOnChange: false,
    })
    await seedLesson(dataDir, wsA, 'WS A lesson', 'Rule belonging to workspace A.')
    await seedLesson(dataDir, wsB, 'WS B lesson', 'Rule belonging to workspace B.')

    const transcriptPath = join(dataDir, 'transcript.jsonl')
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>first turn task</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'first turn done',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>second turn task</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'second turn done',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    // Interleave Stop (on wsB, 2 turns -> captureTurn=2, pendingAutoDreamCheck=true)
    // and PreInvocation (switching to wsB) across two separate processes.
    await Promise.all([
      runHookProcess(dataDir, {
        hookEventName: 'Stop',
        conversationId,
        workspacePaths: [wsB],
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
      }),
      runHookProcess(dataDir, {
        hookEventName: 'PreInvocation',
        conversationId,
        workspacePaths: [wsB],
        lastUserInput: '<USER_REQUEST>hello from wsB</USER_REQUEST>',
      }),
    ])

    const sessionStore = new AgySessionStateStore(paths.sessionsDir)
    const state = (await sessionStore.read(conversationId))!
    expect(state.captureTurn).toBe(2)
    expect(state.pendingAutoDreamCheck).toBe(true)
    expect(state.workspaceRoot).toBe(wsB)

    // Register a pending delivery and simulate a crash before confirmation (process exits without finishDelivery).
    const fakeSource = {
      kind: MEMORY_INDEX_SOURCE_KIND,
      form: 'memory-index' as const,
      mode: 'baseline' as const,
      protocolVersion: 1 as const,
      baselineId: 'test-baseline',
      scopeKey: state.scopeKey ?? wsB,
      changes: [],
      invalidations: [],
    }
    const staleTicket = await beginDelivery(
      paths.sessionsDir,
      conversationId,
      'epoch-old',
      fakeSource,
    )
    // Superseded by a newer ticket
    const crashScript = `
      import { beginDelivery } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/agy/session-delivery.ts')).href)};
      await beginDelivery(process.argv[1], process.argv[2], 'epoch-crash', JSON.parse(process.argv[3]));
      process.exit(0);
    `
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--experimental-strip-types',
          '--input-type=module',
          '-e',
          crashScript,
          paths.sessionsDir,
          conversationId,
          JSON.stringify(fakeSource),
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      let stderr = ''
      child.stderr.on('data', (c) => {
        stderr += String(c)
      })
      child.on('exit', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`Crash child failed: ${stderr}`))
      })
    })

    // Old ticket MUST be rejected
    expect(await finishDelivery(paths.sessionsDir, staleTicket)).toBe(false)

    // Next PreInvocation must replay reset because delivery was never confirmed
    const replay = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId,
        workspacePaths: [wsB],
        lastUserInput: '<USER_REQUEST>after crash</USER_REQUEST>',
      },
      env,
    )
    const steps = (replay.injectSteps ?? []) as Array<{ systemMessage: { systemMessage: string } }>
    const replayedReset = steps.some((s) => s.systemMessage.systemMessage.includes('WS B lesson'))
    expect(replayedReset).toBe(true)

    // Simulate output pipe failure in runHookCli
    const brokenSink = new Writable({
      write(_chunk, _enc, cb) {
        cb(new Error('EPIPE'))
      },
    })
    await runHookCli(
      Readable.from([
        JSON.stringify({
          hookEventName: 'PreInvocation',
          conversationId: 'conv-pipe-fail',
          workspacePaths: [wsB],
          lastUserInput: '<USER_REQUEST>pipe fail turn</USER_REQUEST>',
        }),
      ]),
      brokenSink,
      env,
    )
    const afterPipeFail = await handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pipe-fail',
        workspacePaths: [wsB],
        lastUserInput: '<USER_REQUEST>retry after pipe fail</USER_REQUEST>',
      },
      env,
    )
    const retrySteps = (afterPipeFail.injectSteps ?? []) as Array<{
      systemMessage: { systemMessage: string }
    }>
    expect(retrySteps.some((s) => s.systemMessage.systemMessage.includes('WS B lesson'))).toBe(true)
  }, 20_000)
})
