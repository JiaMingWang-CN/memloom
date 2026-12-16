/**
 * Hermes Agent profile-aware path resolution and effective workspace filtering.
 *
 * Resolution priority:
 * 1. `MEMLOOM_STORE_PATH` (enables `singleFileMode: true` only when `MEMLOOM_GLOBAL_STORE_PATH` is unset)
 * 2. `MEMLOOM_DATA_DIR` + `MEMLOOM_GLOBAL_STORE_PATH`
 * 3. `HERMES_HOME` (detects `<hermesRoot>/profiles/<name>` to share `<hermesRoot>/memloom/global.json`;
 *    otherwise `hermesRoot = hermesHome`, `profileName = 'default'`, falling back to
 *    `%LOCALAPPDATA%/hermes` on Windows or `~/.hermes`)
 * @module memloom/hermes/paths
 */
import os from 'node:os'
import path from 'node:path'
import { normalizeWorkspaceKey } from '../core/workspace.ts'

/** Resolved file-system paths for a Hermes Agent profile. */
export interface HermesDataPaths {
  readonly hermesHome: string
  readonly hermesRoot: string
  readonly profileName: string
  readonly profileDataDir: string
  readonly profileStorePath: string
  readonly profileLockPath: string
  readonly globalDataDir: string
  readonly globalStorePath: string
  readonly globalLockPath: string
  readonly configPath: string
  readonly sessionsDir: string
  readonly backupsDir: string
  readonly logPath: string
  readonly singleFileMode: boolean
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function resolveDefaultHermesHome(env: NodeJS.ProcessEnv): string {
  const fromEnv = nonEmpty(env.HERMES_HOME)
  if (fromEnv !== undefined) {
    return path.resolve(fromEnv)
  }
  if (process.platform === 'win32') {
    const localAppData = nonEmpty(env.LOCALAPPDATA)
    if (localAppData !== undefined) {
      return path.join(path.resolve(localAppData), 'hermes')
    }
  }
  return path.join(os.homedir(), '.hermes')
}

function deriveHermesRootAndProfile(hermesHome: string): {
  hermesRoot: string
  profileName: string
} {
  const parentDir = path.dirname(hermesHome)
  const grandParentDir = path.dirname(parentDir)
  const leaf = path.basename(hermesHome)
  if (leaf.length > 0 && path.basename(parentDir) === 'profiles' && grandParentDir !== parentDir) {
    return {
      hermesRoot: grandParentDir,
      profileName: leaf,
    }
  }
  return {
    hermesRoot: hermesHome,
    profileName: 'default',
  }
}

/**
 * Resolve all Hermes plugin storage, lock, config, session, backup, and log paths.
 * @param env - Environment variables (defaults to `process.env`).
 * @returns Fully resolved {@link HermesDataPaths}.
 */
export function resolveHermesDataPaths(env: NodeJS.ProcessEnv = process.env): HermesDataPaths {
  const hermesHome = resolveDefaultHermesHome(env)
  const { hermesRoot, profileName } = deriveHermesRootAndProfile(hermesHome)

  const storeOverride = nonEmpty(env.MEMLOOM_STORE_PATH)
  const dataDirOverride = nonEmpty(env.MEMLOOM_DATA_DIR)
  const globalStoreOverride = nonEmpty(env.MEMLOOM_GLOBAL_STORE_PATH)

  let profileDataDir: string
  let profileStorePath: string
  let globalDataDir: string
  let globalStorePath: string
  let singleFileMode: boolean

  if (storeOverride !== undefined) {
    profileStorePath = path.resolve(storeOverride)
    profileDataDir = path.dirname(profileStorePath)
    if (globalStoreOverride !== undefined) {
      singleFileMode = false
      globalStorePath = path.resolve(globalStoreOverride)
      globalDataDir = path.dirname(globalStorePath)
    } else {
      singleFileMode = true
      globalStorePath = profileStorePath
      globalDataDir = profileDataDir
    }
  } else {
    singleFileMode = false
    profileDataDir =
      dataDirOverride !== undefined
        ? path.resolve(dataDirOverride)
        : path.join(hermesHome, 'memloom')
    profileStorePath = path.join(profileDataDir, 'memory.json')
    if (globalStoreOverride !== undefined) {
      globalStorePath = path.resolve(globalStoreOverride)
      globalDataDir = path.dirname(globalStorePath)
    } else {
      globalDataDir = path.join(hermesRoot, 'memloom')
      globalStorePath = path.join(globalDataDir, 'global.json')
    }
  }

  return {
    hermesHome,
    hermesRoot,
    profileName,
    profileDataDir,
    profileStorePath,
    profileLockPath: path.join(profileDataDir, '.memory.lock'),
    globalDataDir,
    globalStorePath,
    globalLockPath: path.join(globalDataDir, singleFileMode ? '.memory.lock' : '.global.lock'),
    configPath: path.join(profileDataDir, 'config.json'),
    sessionsDir: path.join(profileDataDir, 'sessions'),
    backupsDir: path.join(profileDataDir, 'backups'),
    logPath: path.join(profileDataDir, 'logs', 'hook-errors.log'),
    singleFileMode,
  }
}

function isSameOrInside(candidateKey: string, baseKey: string): boolean {
  if (baseKey.length === 0) return false
  if (candidateKey === baseKey) return true
  const prefix = baseKey.endsWith('/') ? baseKey : `${baseKey}/`
  return candidateKey.startsWith(prefix)
}

/**
 * Determine whether `rawCwd` represents a real project workspace rather than an
 * empty path, relative path, or a directory equal to / inside `hermesHome` or `hermesRoot`.
 */
export function isEffectiveWorkspacePath(
  rawCwd: string | undefined,
  hermesHome: string,
  hermesRoot: string,
): boolean {
  if (typeof rawCwd !== 'string') return false
  const trimmed = rawCwd.trim()
  if (trimmed.length === 0) return false
  if (!(path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed))) {
    return false
  }

  const cwdKey = normalizeWorkspaceKey(path.resolve(trimmed))
  if (cwdKey.length === 0) return false

  const homeKey = normalizeWorkspaceKey(path.resolve(hermesHome))
  const rootKey = normalizeWorkspaceKey(path.resolve(hermesRoot))

  if (isSameOrInside(cwdKey, homeKey) || isSameOrInside(cwdKey, rootKey)) {
    return false
  }
  return true
}
