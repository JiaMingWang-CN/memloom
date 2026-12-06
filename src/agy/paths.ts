/**
 * AGY plugin data directory and file path resolution.
 *
 * Resolves paths strictly in priority order:
 * `MEMLOOM_STORE_PATH` > `DSH_MEMORY_STORE_PATH` >
 * `MEMLOOM_DATA_DIR` > `DSH_MEMORY_DATA_DIR` > `PLUGIN_DATA` >
 * `~/.gemini/antigravity/plugin_data/memloom`.
 * @module memloom/agy/paths
 */
import os from 'node:os'
import path from 'node:path'

/** Standard Antigravity Desktop plugin data directory segments under `~`. */
export const AGY_DESKTOP_DATA_REL = ['.gemini', 'antigravity', 'plugin_data', 'memloom'] as const
/** Standard Antigravity CLI plugin data directory segments under `~`. */
export const AGY_CLI_DATA_REL = ['.gemini', 'antigravity-cli', 'plugin_data', 'memloom'] as const
/** Standard Antigravity IDE plugin data directory segments under `~`. */
export const AGY_IDE_DATA_REL = ['.gemini', 'antigravity-ide', 'plugin_data', 'memloom'] as const
/** Legacy pre-0.2.4 fallback directory segments under `~`. */
export const LEGACY_AGY_CONFIG_DATA_REL = ['.gemini', 'config', 'plugin-data', 'memloom'] as const

/** Resolved file-system paths used by the AGY adapter. */
export interface AgyDataPaths {
  readonly dataDir: string
  readonly storePath: string
  readonly lockPath: string
  readonly configPath: string
  readonly sessionsDir: string
  readonly backupsDir: string
  readonly logPath: string
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Resolve all AGY plugin storage, lock, config, session, backup and log paths.
 * @param env - Environment variables (defaults to `process.env`).
 * @returns Fully resolved {@link AgyDataPaths}.
 */
export function resolveAgyDataPaths(env: NodeJS.ProcessEnv = process.env): AgyDataPaths {
  const storeOverride = nonEmpty(env.MEMLOOM_STORE_PATH) ?? nonEmpty(env.DSH_MEMORY_STORE_PATH)
  let dataDir: string
  let storePath: string

  if (storeOverride !== undefined) {
    storePath = path.resolve(storeOverride)
    dataDir = path.dirname(storePath)
  } else {
    const dirOverride =
      nonEmpty(env.MEMLOOM_DATA_DIR) ??
      nonEmpty(env.DSH_MEMORY_DATA_DIR) ??
      nonEmpty(env.PLUGIN_DATA)
    dataDir =
      dirOverride !== undefined
        ? path.resolve(dirOverride)
        : path.join(os.homedir(), ...AGY_DESKTOP_DATA_REL)
    storePath = path.join(dataDir, 'memory.json')
  }

  return {
    dataDir,
    storePath,
    lockPath: path.join(dataDir, '.memory.lock'),
    configPath: path.join(dataDir, 'config.json'),
    sessionsDir: path.join(dataDir, 'sessions'),
    backupsDir: path.join(dataDir, 'backups'),
    logPath: path.join(dataDir, 'logs', 'hook-errors.log'),
  }
}
