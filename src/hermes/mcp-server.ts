/**
 * Hermes Agent Stdio MCP Server entrypoint.
 *
 * Reuses the 20 tiered MCP tools ({@link createAgyTools}) and
 * {@link StdioMcpServer}, selecting {@link FileMemoryDomain} in single-file
 * override mode or {@link SplitFileMemoryDomain} for multi-profile shared
 * global preferences + isolated workspace storage.
 * @module memloom/hermes/mcp-server
 */
import { saveSummaryCandidates } from '../shared/summary-cache.ts'
import { MemoryId } from '../shared/types.ts'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { AgyConfigStore } from '../agy/config-store.ts'
import { StdioMcpServer } from '../agy/mcp-protocol.ts'
import { AgySessionStateStore } from '../agy/session-state.ts'
import { FileMemoryDomain } from '../agy/storage.ts'
import { createAgyTools } from '../agy/tools.ts'
import { resolveCallContext } from '../agy/workspace-resolver.ts'
import { HERMES_EDITABLE_CONFIG_FIELDS } from '../core/config.ts'
import { MemoryEngine } from '../core/engine.ts'
import type { SyncableMemoryDomain } from '../core/storage-contract.ts'
import { normalizeBotKey, type BotIdentity } from '../core/workspace.ts'
import { resolveHermesDataPaths } from './paths.ts'
import { SplitFileMemoryDomain } from './split-storage.ts'

const SERVER_NAME = 'memloom'
const SERVER_VERSION = '0.6.1'
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000
const SESSION_RETENTION_DAYS = 30

/** Optional stream and timer overrides for programmatic testing. */
export interface StartHermesMcpServerOptions {
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  retentionIntervalMs?: number
}

/**
 * Open Hermes storage (split or single-file), run locked startup recovery,
 * start the Stdio MCP server with Hermes config fields and profileDataDir
 * validation, and schedule unref'd periodic retention.
 */
export async function startHermesMcpServer(
  env: NodeJS.ProcessEnv = process.env,
  options?: StartHermesMcpServerOptions,
): Promise<{ stop(): Promise<void> }> {
  const paths = resolveHermesDataPaths(env)
  const stderr = options?.stderr ?? process.stderr

  const logStderr = (message: string): void => {
    try {
      stderr.write(`[memloom-hermes] ${message}\n`)
    } catch {
      // Ignore diagnostic stream errors.
    }
  }

  const configStore = new AgyConfigStore(paths.configPath)
  const sessionStore = new AgySessionStateStore(paths.sessionsDir)
  const initialConfig = await configStore.load()

  const engineHolder: { current?: MemoryEngine } = {}
  const onReload = () => {
    engineHolder.current?.syncSearchIndex()
  }

  const domain: SyncableMemoryDomain = paths.singleFileMode
    ? await FileMemoryDomain.open({
        storePath: paths.profileStorePath,
        lockPath: paths.profileLockPath,
        backupsDir: paths.backupsDir,
        onReload,
        onWarn: logStderr,
      })
    : await SplitFileMemoryDomain.open({
        profileStorePath: paths.profileStorePath,
        profileLockPath: paths.profileLockPath,
        globalStorePath: paths.globalStorePath,
        globalLockPath: paths.globalLockPath,
        backupsDir: paths.backupsDir,
        onReload,
        onWarn: logStderr,
      })

  const bot: BotIdentity = {
    key: normalizeBotKey(paths.profileName),
    name: paths.profileName,
  }

  const engine = new MemoryEngine({
    domain,
    config: initialConfig,
    onSummaryCandidates: async (candidates) => {
      const verified = candidates.filter((c) => {
        const record = domain.table('memories').get(MemoryId(c.id))
        return (
          record !== undefined &&
          record.status !== 'archived' &&
          record.contentHash === c.hash &&
          record.contentRevision === c.revision
        )
      })
      await saveSummaryCandidates(paths.profileDataDir, 'hermes:' + paths.profileName, verified)
    },
    logger: { warn: logStderr },
    bot,
  })
  engineHolder.current = engine

  await domain.withWriteLock(async () => {
    await engine.recover()
  })

  const tools = createAgyTools({
    domain,
    engine,
    configStore,
    sessionStore,
    dataDir: paths.profileDataDir,
    editableConfigFields: HERMES_EDITABLE_CONFIG_FIELDS,
    hostLabel: 'Hermes',
    enableBotScope: true,
    defaultBot: bot,
  })

  const server = new StdioMcpServer({
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    tools,
    resolveContext: (args, listRoots) =>
      resolveCallContext({
        args,
        dataDir: paths.profileDataDir,
        expectedProfileDataDir: paths.profileDataDir,
        defaultBot: bot,
        sessionStore,
        ...(listRoots === undefined ? {} : { listRoots }),
      }),
    ...(options?.input === undefined ? {} : { input: options.input }),
    ...(options?.output === undefined ? {} : { output: options.output }),
    stderr,
  })

  let retentionRunning = false
  const retentionIntervalMs = options?.retentionIntervalMs ?? RETENTION_INTERVAL_MS
  const retentionTimer = setInterval(() => {
    if (retentionRunning) return
    retentionRunning = true
    void (async () => {
      try {
        const cfg = await configStore.syncIfChanged()
        if (cfg.changed) {
          engine.updateConfig(cfg.config)
        }
        await domain.withWriteLock(async () => {
          await engine.runRetention()
        })
        await sessionStore.pruneExpired(SESSION_RETENTION_DAYS)
      } catch (err) {
        logStderr(`periodic retention failed: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        retentionRunning = false
      }
    })()
  }, retentionIntervalMs)
  retentionTimer.unref()

  server.start()

  let stopPromise: Promise<void> | undefined
  return {
    stop(): Promise<void> {
      if (stopPromise !== undefined) return stopPromise
      stopPromise = (async () => {
        clearInterval(retentionTimer)
        await server.stop()
        await domain.close()
      })()
      return stopPromise
    },
  }
}

function sameFileUrl(candidatePath: string, moduleUrl: string): boolean {
  const candidateUrl = pathToFileURL(candidatePath).href
  if (candidateUrl === moduleUrl) return true
  if (process.platform === 'win32' && candidateUrl.toLowerCase() === moduleUrl.toLowerCase()) {
    return true
  }
  return false
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry.length === 0) return false
  try {
    const resolved = path.resolve(entry)
    if (sameFileUrl(resolved, import.meta.url)) return true
    const real = realpathSync(resolved)
    return sameFileUrl(real, import.meta.url)
  } catch {
    return false
  }
}

if (isDirectEntrypoint()) {
  void startHermesMcpServer()
    .then((handle) => {
      let shuttingDown = false
      const shutdown = () => {
        if (shuttingDown) return
        shuttingDown = true
        process.off('SIGINT', shutdown)
        process.off('SIGTERM', shutdown)
        void handle.stop().finally(() => {
          process.exit(0)
        })
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
    })
    .catch((err) => {
      process.stderr.write(
        `[memloom-hermes] failed to start MCP server: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      process.exit(1)
    })
}
