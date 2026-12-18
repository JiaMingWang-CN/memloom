/**
 * Cross-host plugin lifecycle manager for Memloom Desktop.
 *
 * Enforces a single process-wide exclusive lock across plugin mutations and
 * updater tasks, protects AGY symlinks & multi-plugin host JSON configs,
 * enforces fail-closed DSH running checks, and safely wraps Node 24 Windows
 * `.cmd` shims against quoting bugs and metacharacter injection.
 * @module memloom/desktop/plugin-manager
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readFileWithRetry, writeFileAtomic } from '../agy/storage.ts'
import { resolveHermesDataPaths, type HermesDataPaths } from '../hermes/paths.ts'
import {
  isSafeRelativePath,
  verifyBundledAgyFiles,
  verifyBundledHermesFiles,
  verifyHermesPluginDirectory,
  type ResolvedBundledPlugins,
} from './bundled-plugins.ts'
import {
  prepareRemoveHermesConfigBlocks,
  prepareUpsertHermesMcpBlock,
  probeHermesConfigYaml,
  writeHermesConfigYamlAtomic,
} from './hermes-config-yaml.ts'
import { HERMES_PLUGIN_METADATA_PATH, readHermesPluginVersion } from './hermes-plugin-layout.ts'
import type { HostPluginStatus, PlatformAdapter } from './platform/types.ts'
import {
  isNamedHermesProfile,
  probeAgyPluginStatus,
  probeDshPluginStatus,
  probeHermesPluginStatus,
} from './platform/win32.ts'
import type { ClientRegistry, PendingPluginSyncTarget } from './registry.ts'

const KNOWN_PLUGIN_NAMES = new Set(['memloom', 'dsh-memory'])
const ALLOWED_DSH_CLI_BASENAMES = new Set(['dsh', 'dsh.exe', 'dsh.cmd'])
const ALLOWED_HERMES_CLI_BASENAMES = new Set(['hermes', 'hermes.exe', 'hermes.cmd', 'hermes.bat'])
const HERMES_CLI_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const HERMES_CLI_RESERVED_PROFILE_IDS = new Set(['hermes', 'test', 'tmp', 'root', 'sudo'])
const SAFE_PROFILE_NAME_RE = /^[A-Za-z0-9._-]+$/
const CMD_METACHAR_RE = /[&|<>^%"\r\n]/
const DSH_CLI_TIMEOUT_MS = 120_000
const HERMES_CLI_TIMEOUT_MS = 30_000

export class DesktopBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DesktopBusyError'
  }
}

export class DesktopDshRunningError extends Error {
  readonly matchedProcesses: readonly string[]

  constructor(message: string, matchedProcesses: readonly string[]) {
    super(message)
    this.name = 'DesktopDshRunningError'
    this.matchedProcesses = [...matchedProcesses]
  }
}

export class DesktopDshCliMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DesktopDshCliMissingError'
  }
}

export class DesktopPluginOpError extends Error {
  readonly details?: Record<string, unknown>

  constructor(message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'DesktopPluginOpError'
    if (details !== undefined) {
      this.details = details
    }
  }
}

export interface DshProfileSummary {
  readonly name: string
  readonly pluginStatus: HostPluginStatus
}

export interface HermesProfileSummary extends DshProfileSummary {
  readonly hermesHome: string
  readonly mcpConfigured: boolean
}

export type ManagedPluginKind = PendingPluginSyncTarget['kind']

export interface PluginOpResult {
  readonly kind: ManagedPluginKind
  readonly action: 'install' | 'uninstall'
  readonly profileName?: string
  readonly version?: string
  readonly installPath?: string
  readonly pluginStatus: HostPluginStatus
  readonly restartRequired: boolean
  readonly warnings: readonly string[]
}

export interface DshExecRunnerOptions {
  readonly windowsVerbatimArguments?: boolean
  readonly windowsHide?: boolean
  readonly timeout?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface DesktopPluginManagerOptions {
  readonly registry: ClientRegistry
  readonly platform: PlatformAdapter
  readonly homeDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly hostPlatform?: NodeJS.Platform
  readonly trustedArtifactRoots: readonly string[]
  readonly resolveBundled?: () => Promise<ResolvedBundledPlugins | null>
  readonly execFileRunner?: (
    file: string,
    args: readonly string[],
    options: DshExecRunnerOptions,
  ) => Promise<{ stdout: string; stderr: string }>
  readonly renameImpl?: (oldPath: string, newPath: string) => Promise<void>
}

/** Check whether a file path has an allowlisted DSH CLI executable basename (`dsh`, `dsh.exe`, `dsh.cmd`). */
export function isAllowedDshCliBasename(filePath: string): boolean {
  const trimmed = filePath.trim()
  if (trimmed.length === 0) return false
  const base = path.win32.basename(trimmed).toLowerCase()
  return ALLOWED_DSH_CLI_BASENAMES.has(base)
}

/** Validate a DSH profile name against a strict character allowlist. */
export function validateSafeDshProfileName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && SAFE_PROFILE_NAME_RE.test(name)
}

export function isAllowedHermesCliBasename(filePath: string): boolean {
  return ALLOWED_HERMES_CLI_BASENAMES.has(path.basename(filePath.trim()).toLowerCase())
}

export function validateSafeHermesProfileName(name: string): boolean {
  return name === 'default' || isNamedHermesProfile(name)
}

function defaultExecFileRunner(
  file: string,
  args: readonly string[],
  options: DshExecRunnerOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        windowsHide: options.windowsHide ?? true,
        ...(options.windowsVerbatimArguments !== undefined
          ? { windowsVerbatimArguments: options.windowsVerbatimArguments }
          : {}),
        timeout: options.timeout ?? DSH_CLI_TIMEOUT_MS,
        ...(options.env === undefined ? {} : { env: options.env }),
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || stdout.trim() || error.message
          reject(new Error(`Command failed (${file}): ${detail}`))
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

async function readJsonStrict(
  filePath: string,
): Promise<{ exists: false } | { exists: true; value: unknown }> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (err) {
    if (isErrno(err, 'ENOENT')) {
      return { exists: false }
    }
    throw new DesktopPluginOpError(
      `Failed to read host config ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath },
    )
  }

  try {
    return { exists: true, value: JSON.parse(raw) as unknown }
  } catch (err) {
    throw new DesktopPluginOpError(
      `Host config ${filePath} contains corrupted JSON. Please repair it before modifying plugins: ${err instanceof Error ? err.message : String(err)}`,
      { path: filePath, reason: 'corrupt-json' },
    )
  }
}

async function readPluginJsonNameAndVersion(
  dirPath: string,
): Promise<{ name: string; version?: string } | null> {
  try {
    const raw = await fs.readFile(path.join(dirPath, 'plugin.json'), 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
    if (name.length === 0) return null
    const version =
      typeof parsed.version === 'string' && parsed.version.trim().length > 0
        ? parsed.version.trim()
        : undefined
    return { name, ...(version !== undefined ? { version } : {}) }
  } catch {
    return null
  }
}

async function collectRelativeFiles(baseDir: string, currentDir = baseDir): Promise<string[]> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectRelativeFiles(baseDir, full)))
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full).split(path.sep).join('/'))
    }
  }
  return out.sort()
}

function isPathInsideAnyRoot(
  targetPath: string,
  roots: readonly string[],
  hostPlatform: NodeJS.Platform,
): boolean {
  const resolvedTarget = path.resolve(targetPath)
  const normTarget = hostPlatform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget
  for (const root of roots) {
    const resolvedRoot = path.resolve(root)
    const normRoot = hostPlatform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot
    const rel = path.relative(normRoot, normTarget)
    if (rel.length === 0 || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true
    }
  }
  return false
}

export class DesktopPluginManager {
  private readonly registry: ClientRegistry
  private readonly platform: PlatformAdapter
  private readonly homeDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly hostPlatform: NodeJS.Platform
  private readonly trustedArtifactRoots: readonly string[]
  private readonly resolveBundled?: () => Promise<ResolvedBundledPlugins | null>
  private readonly execFileRunner: (
    file: string,
    args: readonly string[],
    options: DshExecRunnerOptions,
  ) => Promise<{ stdout: string; stderr: string }>
  private readonly renameImpl: (oldPath: string, newPath: string) => Promise<void>

  private busyLabel: string | null = null
  private busyToken: symbol | null = null
  private readonly lockContext = new AsyncLocalStorage<symbol>()

  constructor(options: DesktopPluginManagerOptions) {
    this.registry = options.registry
    this.platform = options.platform
    this.homeDir = options.homeDir ?? os.homedir()
    this.env = options.env ?? process.env
    this.hostPlatform = options.hostPlatform ?? process.platform
    this.trustedArtifactRoots = options.trustedArtifactRoots.map((root) => path.resolve(root))
    if (options.resolveBundled !== undefined) {
      this.resolveBundled = options.resolveBundled
    }
    this.execFileRunner = options.execFileRunner ?? defaultExecFileRunner
    this.renameImpl = options.renameImpl ?? ((oldPath, newPath) => fs.rename(oldPath, newPath))
  }

  /** Return whether an exclusive plugin or updater operation is currently running. */
  isBusy(): boolean {
    return this.busyLabel !== null
  }

  /** Execute an async operation under the single process-wide exclusive lock. */
  async runExclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const activeToken = this.lockContext.getStore()
    if (this.busyToken !== null && activeToken === this.busyToken) {
      return fn()
    }
    if (this.busyLabel !== null) {
      throw new DesktopBusyError(
        `Another operation (${this.busyLabel}) is already in progress. Please wait until it finishes.`,
      )
    }
    const token = Symbol(label)
    this.busyLabel = label
    this.busyToken = token
    try {
      return await this.lockContext.run(token, fn)
    } finally {
      this.busyLabel = null
      this.busyToken = null
    }
  }

  private resolveDshHome(): string {
    const override = this.env.DSH_HOME?.trim()
    return override !== undefined && override.length > 0
      ? path.resolve(override)
      : path.join(this.homeDir, '.dsh')
  }

  private async resolveAgyStorePath(): Promise<string> {
    const discovered = await this.platform.resolveDefaultAgyStore(this.env)
    return discovered.primary.storePath
  }

  /** Enumerate all local DSH profiles under `$DSH_HOME/profiles/` with `desktop` first. */
  async listDshProfiles(): Promise<DshProfileSummary[]> {
    const dshHome = this.resolveDshHome()
    const profilesDir = path.join(dshHome, 'profiles')
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(profilesDir, { withFileTypes: true })
    } catch {
      return []
    }

    const names = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort((a, b) => (a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b)))

    const summaries: DshProfileSummary[] = []
    for (const name of names) {
      const pluginStatus = await probeDshPluginStatus(dshHome, name)
      summaries.push({ name, pluginStatus })
    }
    return summaries
  }

  async listHermesProfiles(): Promise<HermesProfileSummary[]> {
    const profiles = await this.platform.resolveDefaultHermesStores(this.env)
    return Promise.all(
      profiles.flatMap((profile) => {
        const { profileName, hermesHome, pluginStatus } = profile
        if (profileName === undefined || hermesHome === undefined || pluginStatus === undefined) {
          return []
        }
        return probeHermesConfigYaml(path.join(hermesHome, 'config.yaml')).then((probe) => ({
          name: profileName,
          hermesHome,
          pluginStatus,
          mcpConfigured: probe.mcpConfigured,
        }))
      }),
    )
  }

  /** Collect all currently installed & enabled host targets for post-restart plugin sync. */
  async collectEnabledInstalledSyncTargets(): Promise<PendingPluginSyncTarget[]> {
    const targets: PendingPluginSyncTarget[] = []

    const agyStatus = await probeAgyPluginStatus(this.homeDir, await this.resolveAgyStorePath())
    if (agyStatus.installed && agyStatus.state === 'enabled') {
      targets.push({
        kind: 'agy',
        ...(agyStatus.version !== undefined ? { previousVersion: agyStatus.version } : {}),
        status: 'pending',
      })
    }

    const profilesByKind = {
      dsh: await this.listDshProfiles(),
      hermes: await this.listHermesProfiles(),
    } as const
    for (const kind of ['dsh', 'hermes'] as const) {
      for (const profile of profilesByKind[kind]) {
        if (profile.pluginStatus.installed && profile.pluginStatus.state === 'enabled') {
          targets.push({
            kind,
            profileName: profile.name,
            ...(profile.pluginStatus.version !== undefined
              ? { previousVersion: profile.pluginStatus.version }
              : {}),
            status: 'pending',
          })
        }
      }
    }

    return targets
  }

  /** Install or upgrade a host plugin from the bundled plugins payload. */
  async installBundled(req: {
    readonly kind: ManagedPluginKind
    readonly profileName?: string
  }): Promise<PluginOpResult> {
    return this.runExclusive(`install-bundled:${req.kind}`, async () => {
      const bundled = this.resolveBundled !== undefined ? await this.resolveBundled() : null
      if (bundled === null) {
        throw new DesktopPluginOpError('Bundled plugins payload is not available.')
      }

      if (req.kind === 'agy') {
        const files = await verifyBundledAgyFiles(bundled)
        return this.installAgyInternal({
          sourceDir: bundled.agyDir,
          fileList: files,
        })
      }
      if (req.kind === 'hermes') {
        await verifyBundledHermesFiles(bundled)
        return this.installHermesInternal(req.profileName ?? 'default', bundled.hermesDir)
      }

      return this.installDshInternal({
        profileName: req.profileName ?? 'desktop',
        tgzPath: bundled.dshTgzPath,
        expectedVersion: bundled.manifest.version,
      })
    })
  }

  /** Install or upgrade a host plugin from a validated local directory or tarball. */
  async installFromLocal(req: {
    readonly kind: ManagedPluginKind
    readonly profileName?: string
    readonly agySourceDir?: string
    readonly agyFileList?: readonly string[]
    readonly dshTgzPath?: string
    readonly hermesSourceDir?: string
    readonly expectedVersion?: string
    readonly preserveDisabledState?: boolean
  }): Promise<PluginOpResult> {
    return this.runExclusive(`install-local:${req.kind}`, async () => {
      if (req.kind === 'agy') {
        if (req.agySourceDir === undefined || req.agySourceDir.trim().length === 0) {
          throw new DesktopPluginOpError('Missing agySourceDir for AGY installation.')
        }
        return this.installAgyInternal({
          sourceDir: req.agySourceDir,
          ...(req.agyFileList !== undefined ? { fileList: req.agyFileList } : {}),
          ...(req.preserveDisabledState !== undefined
            ? { preserveDisabledState: req.preserveDisabledState }
            : {}),
        })
      }
      if (req.kind === 'hermes') {
        if (req.hermesSourceDir === undefined || req.expectedVersion === undefined) {
          throw new DesktopPluginOpError('Missing Hermes source directory or expected version.')
        }
        const source = await this.verifyLocalHermesSource(req.hermesSourceDir, req.expectedVersion)
        return this.installHermesInternal(req.profileName ?? 'default', source)
      }

      if (req.dshTgzPath === undefined || req.dshTgzPath.trim().length === 0) {
        throw new DesktopPluginOpError('Missing dshTgzPath for DSH installation.')
      }
      return this.installDshInternal({
        profileName: req.profileName ?? 'desktop',
        tgzPath: req.dshTgzPath,
      })
    })
  }

  /** Uninstall the Memloom / legacy `dsh-memory` plugin from AGY or a DSH profile. */
  async uninstall(req: {
    readonly kind: ManagedPluginKind
    readonly profileName?: string
  }): Promise<PluginOpResult> {
    return this.runExclusive(`uninstall:${req.kind}`, async () => {
      if (req.kind === 'agy') {
        return this.uninstallAgyInternal()
      }
      if (req.kind === 'hermes') return this.uninstallHermesInternal(req.profileName ?? 'default')
      return this.uninstallDshInternal(req.profileName ?? 'desktop')
    })
  }

  /**
   * Synchronize a list of pending host targets using the verified bundled plugins payload.
   * Disabled DSH profiles are skipped without invoking `dsh plugin add`.
   */
  async syncTargetsWithBundled(
    targets: readonly PendingPluginSyncTarget[],
    bundled: ResolvedBundledPlugins,
  ): Promise<PendingPluginSyncTarget[]> {
    const results: PendingPluginSyncTarget[] = []
    let verifiedAgyFiles: readonly string[] | undefined
    let hermesResults: PendingPluginSyncTarget[] | undefined

    for (const target of targets) {
      if (
        target.status === 'succeeded' ||
        target.status === 'skipped-disabled' ||
        target.status === 'skipped-missing-asset'
      ) {
        results.push({ ...target })
        continue
      }

      if (target.kind === 'agy') {
        try {
          verifiedAgyFiles ??= await verifyBundledAgyFiles(bundled)
          await this.installAgyInternal({
            sourceDir: bundled.agyDir,
            fileList: verifiedAgyFiles,
            preserveDisabledState: true,
          })
          results.push({
            kind: 'agy',
            ...(target.previousVersion !== undefined
              ? { previousVersion: target.previousVersion }
              : {}),
            status: 'succeeded',
          })
        } catch (err) {
          results.push({
            kind: 'agy',
            ...(target.previousVersion !== undefined
              ? { previousVersion: target.previousVersion }
              : {}),
            status: 'failed',
            errorCode: 'desktop/plugin-op-failed',
            errorMessage: err instanceof Error ? err.message : String(err),
          })
        }
        continue
      }

      if (target.kind === 'hermes') {
        if (hermesResults === undefined) {
          const remaining = targets.filter(
            (item) =>
              item.kind === 'hermes' &&
              ['pending', 'failed', 'blocked-dsh-running'].includes(item.status),
          )
          try {
            await verifyBundledHermesFiles(bundled)
            hermesResults = await this.syncHermesProfiles(remaining, bundled.hermesDir)
          } catch (error) {
            hermesResults = remaining.map((item) => this.hermesSyncFailure(item, error))
          }
        }
        results.push(hermesResults.shift()!)
        continue
      }

      const profileName = target.profileName ?? 'desktop'
      const dshHome = this.resolveDshHome()
      const currentStatus = await probeDshPluginStatus(dshHome, profileName)
      if (currentStatus.installed && currentStatus.state === 'disabled') {
        results.push({
          kind: 'dsh',
          profileName,
          ...(target.previousVersion !== undefined
            ? { previousVersion: target.previousVersion }
            : {}),
          status: 'skipped-disabled',
        })
        continue
      }

      try {
        await this.installDshInternal({
          profileName,
          tgzPath: bundled.dshTgzPath,
          expectedVersion: bundled.manifest.version,
        })
        results.push({
          kind: 'dsh',
          profileName,
          ...(target.previousVersion !== undefined
            ? { previousVersion: target.previousVersion }
            : {}),
          status: 'succeeded',
        })
      } catch (err) {
        if (err instanceof DesktopDshRunningError) {
          results.push({
            kind: 'dsh',
            profileName,
            ...(target.previousVersion !== undefined
              ? { previousVersion: target.previousVersion }
              : {}),
            status: 'blocked-dsh-running',
            errorCode: 'desktop/dsh-running',
            errorMessage: err.message,
          })
        } else if (err instanceof DesktopDshCliMissingError) {
          results.push({
            kind: 'dsh',
            profileName,
            ...(target.previousVersion !== undefined
              ? { previousVersion: target.previousVersion }
              : {}),
            status: 'failed',
            errorCode: 'desktop/dsh-cli-missing',
            errorMessage: err.message,
          })
        } else {
          results.push({
            kind: 'dsh',
            profileName,
            ...(target.previousVersion !== undefined
              ? { previousVersion: target.previousVersion }
              : {}),
            status: 'failed',
            errorCode: 'desktop/plugin-op-failed',
            errorMessage: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    await this.registry.refreshDiscovery()
    return results
  }

  async syncHermesTargetsFromLocal(options: {
    readonly targets: readonly PendingPluginSyncTarget[]
    readonly sourceDir: string
    readonly expectedVersion: string
    readonly signal?: AbortSignal
  }): Promise<PendingPluginSyncTarget[]> {
    return this.runExclusive('sync-hermes', async () => {
      const source = await this.verifyLocalHermesSource(options.sourceDir, options.expectedVersion)
      return this.syncHermesProfiles(options.targets, source, options.signal)
    })
  }

  private hermesSyncFailure(
    target: PendingPluginSyncTarget,
    error: unknown,
  ): PendingPluginSyncTarget {
    return {
      ...target,
      status: 'failed',
      errorCode: 'desktop/plugin-op-failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    }
  }

  private async syncHermesProfiles(
    targets: readonly PendingPluginSyncTarget[],
    sourceDir: string,
    signal?: AbortSignal,
  ): Promise<PendingPluginSyncTarget[]> {
    const profiles = await this.listHermesProfiles()
    let sharedInstalled = false
    const results: PendingPluginSyncTarget[] = []
    for (const target of targets) {
      signal?.throwIfAborted()
      const name = target.profileName ?? 'default'
      const pending = {
        kind: 'hermes' as const,
        profileName: name,
        ...(target.previousVersion === undefined
          ? {}
          : { previousVersion: target.previousVersion }),
      }
      const profile = profiles.find((item) => item.name === name)
      if (profile?.pluginStatus.state === 'unknown') {
        results.push(
          this.hermesSyncFailure(
            { ...pending, status: 'pending' },
            profile.pluginStatus.detail ?? 'Hermes Profile status could not be verified.',
          ),
        )
        continue
      }
      if (!profile?.mcpConfigured || profile.pluginStatus.state !== 'enabled') {
        results.push({ ...pending, status: 'skipped-disabled' })
        continue
      }
      try {
        const result = await this.installHermesInternal(
          name,
          sharedInstalled ? undefined : sourceDir,
          profile,
        )
        sharedInstalled = true
        results.push({
          ...pending,
          status: 'succeeded',
          ...(result.warnings.length === 0 ? {} : { errorMessage: result.warnings.join(' ') }),
        })
      } catch (error) {
        results.push(this.hermesSyncFailure({ ...pending, status: 'pending' }, error))
      }
    }
    await this.registry.refreshDiscovery()
    return results
  }

  private async verifyLocalHermesSource(sourceDir: string, version: string): Promise<string> {
    const source = path.resolve(sourceDir)
    const realSource = await fs.realpath(source)
    const roots = (
      await Promise.all(
        this.trustedArtifactRoots.map((root) => fs.realpath(root).catch(() => undefined)),
      )
    ).filter((root) => root !== undefined)
    if (!isPathInsideAnyRoot(realSource, roots, this.hostPlatform)) {
      throw new DesktopPluginOpError(
        'Hermes plugin source is outside trusted artifact directories.',
      )
    }
    await verifyHermesPluginDirectory(source, version)
    return source
  }

  private async resolveHermesProfile(
    name: string,
    knownProfile?: HermesProfileSummary,
  ): Promise<HermesDataPaths> {
    if (!validateSafeHermesProfileName(name)) {
      throw new DesktopPluginOpError(`Invalid Hermes Profile name: ${name}`)
    }
    const profile =
      knownProfile ?? (await this.listHermesProfiles()).find((item) => item.name === name)
    if (profile === undefined) throw new DesktopPluginOpError(`Hermes Profile not found: ${name}`)
    return resolveHermesDataPaths({ HERMES_HOME: profile.hermesHome })
  }

  private async readHermesConfig(configPath: string): Promise<string | null> {
    try {
      if (!(await fs.lstat(configPath)).isFile()) {
        throw new DesktopPluginOpError(`Hermes config.yaml is not a regular file: ${configPath}`)
      }
      return (await readFileWithRetry(configPath)).toString('utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null
      throw error
    }
  }

  private async inspectHermesPluginDestination(installPath: string): Promise<Stats | undefined> {
    const lstatIfPresent = (filePath: string) =>
      fs.lstat(filePath).catch((error) => {
        if (isErrno(error, 'ENOENT')) return undefined
        throw error
      })
    const pluginsDir = path.dirname(installPath)
    const parent = await lstatIfPresent(pluginsDir)
    if (parent === undefined) return undefined
    if (!parent.isDirectory()) {
      throw new DesktopPluginOpError(
        `The Hermes plugins directory must be a regular directory: ${pluginsDir}. Choose a Hermes root with a local plugins directory.`,
      )
    }
    const entry = await lstatIfPresent(installPath)
    // The plugin entry itself may be a development link. Callers only unlink it.
    if (entry === undefined || entry.isSymbolicLink()) return entry

    if (entry.isDirectory()) {
      if ((await lstatIfPresent(path.join(installPath, '.git'))) !== undefined) {
        throw new DesktopPluginOpError(
          `The Hermes plugin destination is a Git checkout: ${installPath}. Move the checkout before retrying.`,
        )
      }
      const metadata = path.join(installPath, HERMES_PLUGIN_METADATA_PATH)
      if (
        (await lstatIfPresent(path.dirname(metadata)))?.isDirectory() &&
        (await lstatIfPresent(metadata))?.isFile()
      ) {
        const manifest = (await readFileWithRetry(metadata)).toString('utf8')
        const names = [...manifest.matchAll(/^name:[^\S\r\n]*(.*)$/gm)]
        if (
          names.length === 1 &&
          /^(?:memloom|'memloom'|"memloom")(?:\s+#.*)?$/.test(names[0]?.[1]?.trim() ?? '') &&
          readHermesPluginVersion(manifest) !== undefined
        ) {
          return entry
        }
      }
    }
    throw new DesktopPluginOpError(
      `The Hermes plugin destination does not identify a Memloom plugin: ${installPath}. Move the existing files before retrying.`,
    )
  }

  private async replaceHermesPlugin(
    sourceDir: string,
    targetDir: string,
    writeProfileConfig: () => Promise<void>,
    warnings: string[],
  ): Promise<void> {
    const parent = path.dirname(targetDir)
    await fs.mkdir(parent, { recursive: true })
    const transactionDir = await fs.mkdtemp(path.join(parent, '.memloom-'))
    const stagingDir = path.join(transactionDir, 'staging')
    const backupDir = path.join(transactionDir, 'previous')
    let previousLink: string | undefined
    let previousMoved = false
    let stagingInstalled = false
    let cleanup = true
    try {
      await fs.cp(sourceDir, stagingDir, { recursive: true, verbatimSymlinks: true })
      const stat = await this.inspectHermesPluginDestination(targetDir)
      if (stat?.isSymbolicLink()) {
        const link = await fs.readlink(targetDir)
        await fs.unlink(targetDir)
        previousLink = link
      } else if (stat !== undefined) {
        await this.renameImpl(targetDir, backupDir)
        previousMoved = true
      }
      await this.renameImpl(stagingDir, targetDir)
      stagingInstalled = true
      await writeProfileConfig()
      if (previousLink !== undefined) {
        warnings.push('Replaced a Hermes plugin link. Its source directory was preserved.')
      }
    } catch (error) {
      try {
        if (stagingInstalled) await this.renameImpl(targetDir, stagingDir)
        if (previousMoved) await this.renameImpl(backupDir, targetDir)
        if (previousLink !== undefined) {
          await fs.symlink(
            previousLink,
            targetDir,
            this.hostPlatform === 'win32' ? 'junction' : 'dir',
          )
        }
      } catch (rollbackError) {
        cleanup = false
        throw new DesktopPluginOpError(
          `Failed to restore the previous Hermes plugin. Close running Hermes processes and recover files from ${transactionDir}: ${String(rollbackError)}`,
          { cause: String(error) },
        )
      }
      if (isErrno(error, 'EPERM') || isErrno(error, 'EBUSY')) {
        throw new DesktopPluginOpError(
          'Could not replace the Hermes plugin. Close running Hermes processes and retry.',
        )
      }
      throw error
    } finally {
      if (cleanup) {
        await fs.rm(transactionDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }

  private async installHermesInternal(
    profileName: string,
    sourceDir?: string,
    knownProfile?: HermesProfileSummary,
  ): Promise<PluginOpResult> {
    const paths = await this.resolveHermesProfile(profileName, knownProfile)
    const installPath = path.join(paths.hermesRoot, 'plugins', 'memloom')
    await this.inspectHermesPluginDestination(installPath)
    const configPath = path.join(paths.hermesHome, 'config.yaml')
    const original = await this.readHermesConfig(configPath)
    const { text, changed } = prepareUpsertHermesMcpBlock(
      original ?? '',
      {
        command: 'node',
        args: [path.join(installPath, 'dist', 'hermes-plugin', 'bin', 'mcp-server.mjs')],
        env: {
          HERMES_HOME: paths.hermesHome,
          MEMLOOM_DATA_DIR: paths.profileDataDir,
          MEMLOOM_GLOBAL_STORE_PATH: paths.globalStorePath,
        },
        timeout: 60,
      },
      configPath,
    )
    const writeProfileConfig = async () => {
      if (changed) await writeHermesConfigYamlAtomic(configPath, text, original)
    }
    const warnings: string[] = []
    if (sourceDir !== undefined) {
      await this.replaceHermesPlugin(sourceDir, installPath, writeProfileConfig, warnings)
    } else {
      await writeProfileConfig()
    }
    await this.toggleHermesPlugin(paths, 'enable', warnings)
    if (knownProfile === undefined) await this.registry.refreshDiscovery()
    const pluginStatus = await probeHermesPluginStatus(
      paths.hermesRoot,
      paths.hermesHome,
      paths.profileStorePath,
    )
    return {
      kind: 'hermes',
      action: 'install',
      profileName,
      installPath,
      pluginStatus,
      ...(pluginStatus.version === undefined ? {} : { version: pluginStatus.version }),
      restartRequired: true,
      warnings,
    }
  }

  private async otherHermesProfilesMayUsePlugin(paths: HermesDataPaths): Promise<boolean> {
    const profilesDir = path.join(paths.hermesRoot, 'profiles')
    try {
      const entries = await fs.readdir(profilesDir, { withFileTypes: true }).catch((error) => {
        if (isErrno(error, 'ENOENT')) return []
        throw error
      })
      const homes = [
        paths.hermesRoot,
        ...entries
          .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
          .map((entry) => path.join(profilesDir, entry.name)),
      ]
      for (const home of homes) {
        if (home === paths.hermesHome) continue
        const probe = await probeHermesConfigYaml(path.join(home, 'config.yaml'))
        if (probe.mcpConfigured || probe.malformed) return true
      }
      return false
    } catch {
      return true
    }
  }

  private async uninstallHermesInternal(profileName: string): Promise<PluginOpResult> {
    const paths = await this.resolveHermesProfile(profileName)
    const installPath = path.join(paths.hermesRoot, 'plugins', 'memloom')
    const existing = await this.inspectHermesPluginDestination(installPath)
    const configPath = path.join(paths.hermesHome, 'config.yaml')
    const original = await this.readHermesConfig(configPath)
    if (original !== null) {
      const { text, changed } = prepareRemoveHermesConfigBlocks(original, configPath)
      if (changed) await writeHermesConfigYamlAtomic(configPath, text, original)
    }
    const warnings: string[] = []
    if (await this.otherHermesProfilesMayUsePlugin(paths)) {
      warnings.push(
        'The shared Hermes plugin files were preserved because other Profiles may still use them. ' +
          `To stop hooks in this Profile, add memloom/.hermes-plugin to plugins.disabled in ${configPath}.`,
      )
    } else if (existing !== undefined) {
      await this.toggleHermesPlugin(paths, 'disable', warnings)
      try {
        const current = await this.inspectHermesPluginDestination(installPath)
        if (current?.isSymbolicLink()) await fs.unlink(installPath)
        else if (current !== undefined) await fs.rm(installPath, { recursive: true, force: true })
      } catch (error) {
        if (isErrno(error, 'EPERM') || isErrno(error, 'EBUSY')) {
          throw new DesktopPluginOpError(
            'Could not remove the Hermes plugin. Close running Hermes processes and retry.',
          )
        }
        throw error
      }
    }
    await this.registry.refreshDiscovery()
    return {
      kind: 'hermes',
      action: 'uninstall',
      profileName,
      pluginStatus: await probeHermesPluginStatus(
        paths.hermesRoot,
        paths.hermesHome,
        paths.profileStorePath,
      ),
      restartRequired: true,
      warnings,
    }
  }

  private async ensureHostJsonReadable(geminiConfigDir: string): Promise<{
    configJson: { exists: false } | { exists: true; value: unknown }
    pluginsJson: { exists: false } | { exists: true; value: unknown }
  }> {
    const [configJson, pluginsJson] = await Promise.all([
      readJsonStrict(path.join(geminiConfigDir, 'config.json')),
      readJsonStrict(path.join(geminiConfigDir, 'plugins.json')),
    ])
    return { configJson, pluginsJson }
  }

  private async pruneMemloomFromPluginsJson(
    pluginsJsonPath: string,
    parsed: { exists: false } | { exists: true; value: unknown },
    warnings: string[],
  ): Promise<void> {
    if (!parsed.exists) return
    const val = parsed.value

    const isMemloomPathOrEntry = async (
      candidatePath: unknown,
      keyName?: string,
    ): Promise<boolean> => {
      if (keyName !== undefined && KNOWN_PLUGIN_NAMES.has(keyName)) {
        return true
      }
      if (typeof candidatePath === 'string' && candidatePath.trim().length > 0) {
        const meta = await readPluginJsonNameAndVersion(path.resolve(candidatePath))
        if (meta !== null && KNOWN_PLUGIN_NAMES.has(meta.name)) {
          return true
        }
      }
      return false
    }

    if (Array.isArray(val)) {
      const kept: unknown[] = []
      let removed = false
      for (const item of val) {
        let match = false
        if (typeof item === 'string') {
          match = await isMemloomPathOrEntry(item)
        } else if (item !== null && typeof item === 'object') {
          const obj = item as Record<string, unknown>
          const itemName = typeof obj.name === 'string' ? obj.name : undefined
          match = await isMemloomPathOrEntry(obj.path ?? obj.dir, itemName)
        }
        if (match) {
          removed = true
        } else {
          kept.push(item)
        }
      }
      if (removed) {
        await writeFileAtomic(pluginsJsonPath, `${JSON.stringify(kept, null, 2)}\n`)
        warnings.push(
          'Removed legacy memloom reference from ~/.gemini/config/plugins.json; external source directory was preserved.',
        )
      }
      return
    }

    if (val !== null && typeof val === 'object') {
      const nextObj: Record<string, unknown> = {}
      let removed = false
      for (const [key, entry] of Object.entries(val as Record<string, unknown>)) {
        let match = false
        if (typeof entry === 'string') {
          match = await isMemloomPathOrEntry(entry, key)
        } else if (entry !== null && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>
          match = await isMemloomPathOrEntry(obj.path ?? obj.dir, key)
        } else if (KNOWN_PLUGIN_NAMES.has(key)) {
          match = true
        }
        if (match) {
          removed = true
        } else {
          nextObj[key] = entry
        }
      }
      if (removed) {
        await writeFileAtomic(pluginsJsonPath, `${JSON.stringify(nextObj, null, 2)}\n`)
        warnings.push(
          'Removed legacy memloom reference from ~/.gemini/config/plugins.json; external source directory was preserved.',
        )
      }
    }
  }

  private async installAgyInternal(options: {
    readonly sourceDir: string
    readonly fileList?: readonly string[]
    readonly preserveDisabledState?: boolean
  }): Promise<PluginOpResult> {
    const warnings: string[] = []
    const geminiConfigDir = path.join(this.homeDir, '.gemini', 'config')
    const pluginsRoot = path.join(geminiConfigDir, 'plugins')
    const targetDir = path.join(pluginsRoot, 'memloom')

    // Fail-closed if host config.json or plugins.json is corrupted
    const { configJson, pluginsJson } = await this.ensureHostJsonReadable(geminiConfigDir)

    const beforeStatus = await probeAgyPluginStatus(this.homeDir, await this.resolveAgyStorePath())
    const wasInstalled = beforeStatus.installed

    // Verify source plugin.json before touching target
    const sourceMeta = await readPluginJsonNameAndVersion(options.sourceDir)
    if (sourceMeta === null || sourceMeta.name !== 'memloom') {
      throw new DesktopPluginOpError(
        `Invalid AGY plugin source at ${options.sourceDir}: plugin.json must declare name "memloom".`,
      )
    }

    const files =
      options.fileList !== undefined
        ? [...options.fileList].sort()
        : await collectRelativeFiles(options.sourceDir)
    if (!files.includes('plugin.json')) {
      throw new DesktopPluginOpError('AGY plugin source is missing plugin.json.')
    }

    await fs.mkdir(pluginsRoot, { recursive: true })
    const stagingDir = path.join(pluginsRoot, `.memloom-staging-${randomUUID().slice(0, 8)}`)
    const backupDir = path.join(pluginsRoot, `.memloom-backup-${randomUUID().slice(0, 8)}`)
    let movedToBackup = false

    try {
      await fs.mkdir(stagingDir, { recursive: true })
      for (const rel of files) {
        if (!isSafeRelativePath(rel, false)) {
          throw new DesktopPluginOpError(`Unsafe file path in AGY plugin source: ${rel}`)
        }
        const srcFile = path.resolve(options.sourceDir, ...rel.split('/'))
        const dstFile = path.resolve(stagingDir, ...rel.split('/'))
        await fs.mkdir(path.dirname(dstFile), { recursive: true })
        await fs.copyFile(srcFile, dstFile)
      }

      // Check existing targetDir with lstat (symlink protection)
      let targetLstat: import('node:fs').Stats | null = null
      try {
        targetLstat = await fs.lstat(targetDir)
      } catch (err) {
        if (!isErrno(err, 'ENOENT')) throw err
      }

      if (targetLstat !== null) {
        if (targetLstat.isSymbolicLink()) {
          await fs.unlink(targetDir)
          warnings.push(
            'Replaced symbolic link at ~/.gemini/config/plugins/memloom; original link target directory was preserved.',
          )
        } else {
          await this.renameImpl(targetDir, backupDir)
          movedToBackup = true
        }
      }

      await this.renameImpl(stagingDir, targetDir)

      if (movedToBackup) {
        await fs.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch (err) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      if (movedToBackup) {
        await this.renameImpl(backupDir, targetDir).catch(() => undefined)
      }
      if (err instanceof DesktopPluginOpError) throw err
      throw new DesktopPluginOpError(
        `Failed to install AGY plugin (close Antigravity and retry): ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    // Remove any other memloom / dsh-memory plugin directories under ~/.gemini/config/plugins
    try {
      const siblingEntries = await fs.readdir(pluginsRoot, { withFileTypes: true })
      for (const entry of siblingEntries) {
        if (
          entry.name === 'memloom' ||
          entry.name.startsWith('.memloom-staging-') ||
          entry.name.startsWith('.memloom-backup-')
        ) {
          continue
        }
        const candidatePath = path.join(pluginsRoot, entry.name)
        let candidateStat: import('node:fs').Stats
        try {
          candidateStat = await fs.lstat(candidatePath)
        } catch {
          continue
        }
        if (candidateStat.isSymbolicLink()) {
          const meta = await readPluginJsonNameAndVersion(candidatePath)
          if (
            KNOWN_PLUGIN_NAMES.has(entry.name) ||
            (meta !== null && KNOWN_PLUGIN_NAMES.has(meta.name))
          ) {
            await fs.unlink(candidatePath)
            warnings.push(
              `Unlinked duplicate symbolic link ${candidatePath}; original target directory was preserved.`,
            )
          }
        } else if (candidateStat.isDirectory()) {
          const meta = await readPluginJsonNameAndVersion(candidatePath)
          if (meta !== null && KNOWN_PLUGIN_NAMES.has(meta.name)) {
            await fs.rm(candidatePath, { recursive: true, force: true })
          }
        }
      }
    } catch {
      // Ignore cleanup failures for non-standard sibling entries.
    }

    // Prune memloom/dsh-memory entries from ~/.gemini/config/plugins.json (preserving other plugins)
    await this.pruneMemloomFromPluginsJson(
      path.join(geminiConfigDir, 'plugins.json'),
      pluginsJson,
      warnings,
    )

    // On fresh install, clear explicit host disablement in ~/.gemini/config/config.json
    if (!wasInstalled && options.preserveDisabledState !== true && configJson.exists) {
      const cfg = configJson.value
      if (cfg !== null && typeof cfg === 'object' && !Array.isArray(cfg)) {
        const cfgObj = { ...(cfg as Record<string, unknown>) }
        const pluginsSection = cfgObj.plugins
        if (
          pluginsSection !== null &&
          typeof pluginsSection === 'object' &&
          !Array.isArray(pluginsSection)
        ) {
          const nextPlugins = { ...(pluginsSection as Record<string, unknown>) }
          const entry = nextPlugins.memloom
          if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
            const entryObj = { ...(entry as Record<string, unknown>) }
            if (entryObj.enabled === false || entryObj.disabled === true) {
              delete entryObj.disabled
              entryObj.enabled = true
              nextPlugins.memloom = entryObj
              cfgObj.plugins = nextPlugins
              await writeFileAtomic(
                path.join(geminiConfigDir, 'config.json'),
                `${JSON.stringify(cfgObj, null, 2)}\n`,
              )
            }
          }
        }
      }
    }

    await this.registry.refreshDiscovery()
    const pluginStatus = await probeAgyPluginStatus(this.homeDir, await this.resolveAgyStorePath())
    return {
      kind: 'agy',
      action: 'install',
      ...(sourceMeta.version !== undefined ? { version: sourceMeta.version } : {}),
      installPath: targetDir,
      pluginStatus,
      restartRequired: true,
      warnings,
    }
  }

  private async uninstallAgyInternal(): Promise<PluginOpResult> {
    const warnings: string[] = []
    const geminiConfigDir = path.join(this.homeDir, '.gemini', 'config')
    const pluginsRoot = path.join(geminiConfigDir, 'plugins')

    // Fail-closed if plugins.json or config.json is corrupted
    const { pluginsJson } = await this.ensureHostJsonReadable(geminiConfigDir)

    try {
      const entries = await fs.readdir(pluginsRoot, { withFileTypes: true })
      for (const entry of entries) {
        const candidatePath = path.join(pluginsRoot, entry.name)
        let st: import('node:fs').Stats
        try {
          st = await fs.lstat(candidatePath)
        } catch {
          continue
        }

        if (st.isSymbolicLink()) {
          const meta = await readPluginJsonNameAndVersion(candidatePath)
          if (
            KNOWN_PLUGIN_NAMES.has(entry.name) ||
            (meta !== null && KNOWN_PLUGIN_NAMES.has(meta.name))
          ) {
            await fs.unlink(candidatePath)
            warnings.push(
              `Unlinked symbolic link ${candidatePath}; original target directory was preserved.`,
            )
          }
        } else if (st.isDirectory()) {
          const meta = await readPluginJsonNameAndVersion(candidatePath)
          if (meta !== null && KNOWN_PLUGIN_NAMES.has(meta.name)) {
            await fs.rm(candidatePath, { recursive: true, force: true })
          }
        }
      }
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) {
        throw new DesktopPluginOpError(
          `Failed to remove AGY plugin directory: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    await this.pruneMemloomFromPluginsJson(
      path.join(geminiConfigDir, 'plugins.json'),
      pluginsJson,
      warnings,
    )

    await this.registry.refreshDiscovery()
    const pluginStatus = await probeAgyPluginStatus(this.homeDir, await this.resolveAgyStorePath())
    return {
      kind: 'agy',
      action: 'uninstall',
      pluginStatus,
      restartRequired: true,
      warnings,
    }
  }

  private async ensureDshNotRunning(): Promise<void> {
    const probe = await this.platform.detectDshProcesses()
    if (probe.running || probe.uncertain) {
      const reason = probe.running
        ? `DSH is currently running (${probe.matchedProcesses.join(', ')}). Please close DSH before modifying DSH plugins.`
        : `Unable to verify whether DSH is stopped (${probe.error ?? 'process probe uncertain'}). Please close DSH and retry.`
      throw new DesktopDshRunningError(reason, probe.matchedProcesses)
    }
  }

  private async resolveDshCliPath(): Promise<string> {
    const cliPath = await this.findCliPath(
      this.registry.getPreferences().dshCliPath,
      isAllowedDshCliBasename,
      this.hostPlatform === 'win32' ? ['dsh.exe', 'dsh.cmd', 'dsh'] : ['dsh'],
    )
    if (cliPath !== undefined) return cliPath
    throw new DesktopDshCliMissingError(
      'Could not locate the `dsh` CLI executable. Please select `dsh` / `dsh.cmd` / `dsh.exe` in settings.',
    )
  }

  private async findCliPath(
    preference: string | undefined,
    allowedBasename: (candidate: string) => boolean,
    candidates: readonly string[],
  ): Promise<string | undefined> {
    const configured = preference?.trim()
    if (configured !== undefined && configured.length > 0) {
      const isAbs =
        path.isAbsolute(configured) ||
        (this.hostPlatform === 'win32' && path.win32.isAbsolute(configured))
      if (isAbs && allowedBasename(configured) && (await isRegularFile(configured))) {
        return configured
      }
    }

    const rawPath = this.env.PATH ?? this.env.Path ?? ''
    const delimiter = this.hostPlatform === 'win32' ? ';' : ':'

    for (const dir of rawPath.split(delimiter)) {
      const trimmedDir = dir.trim()
      if (trimmedDir.length === 0) continue
      for (const candidate of candidates) {
        const full = path.join(trimmedDir, candidate)
        if (await isRegularFile(full)) {
          return full
        }
      }
    }

    return undefined
  }

  private async invokeDshCli(cliPath: string, args: readonly string[]): Promise<void> {
    await this.invokeHostCli(cliPath, args, { windowsHide: true, timeout: DSH_CLI_TIMEOUT_MS })
  }

  private async toggleHermesPlugin(
    paths: HermesDataPaths,
    action: 'enable' | 'disable',
    warnings: string[],
  ): Promise<void> {
    const { hermesHome, hermesRoot, profileName } = paths
    // Hermes normalizes the selector before resolving it; a mixed-case name may target a sibling.
    if (
      !HERMES_CLI_PROFILE_ID_RE.test(profileName) ||
      HERMES_CLI_RESERVED_PROFILE_IDS.has(profileName)
    ) {
      warnings.push(
        `Hermes CLI cannot select Profile ${profileName} by its exact name. Manage plugin activation in ${path.join(hermesHome, 'config.yaml')}.`,
      )
      return
    }
    // CLI startup expands environment references and strips a named-profile suffix from HERMES_HOME.
    if (
      hermesRoot !== hermesRoot.trim() ||
      /\$(?:[\w-]|\{)/.test(hermesRoot) ||
      (this.hostPlatform === 'win32' && /%[^%]+%/.test(hermesRoot)) ||
      path.basename(path.dirname(hermesRoot)) === 'profiles'
    ) {
      warnings.push(
        `Hermes CLI may reinterpret HERMES_HOME. Manage plugin activation in ${path.join(hermesHome, 'config.yaml')}.`,
      )
      return
    }
    const args = ['--profile', profileName, 'plugins', action, 'memloom/.hermes-plugin']
    const manual = `Run "hermes plugins ${action} memloom/.hermes-plugin" in the ${profileName} Profile.`
    const cliPath = await this.findCliPath(
      this.registry.getPreferences().hermesCliPath,
      isAllowedHermesCliBasename,
      this.hostPlatform === 'win32'
        ? ['hermes.exe', 'hermes.cmd', 'hermes.bat', 'hermes']
        : ['hermes'],
    )
    if (cliPath === undefined) {
      warnings.push(`Hermes CLI not found. ${manual}`)
      return
    }
    try {
      const env: NodeJS.ProcessEnv = { ...this.env, HERMES_HOME: hermesRoot }
      // A missing named Profile can otherwise fall back to the sudo invoker's Hermes root.
      delete env.SUDO_USER
      await this.invokeHostCli(cliPath, args, {
        windowsHide: true,
        timeout: HERMES_CLI_TIMEOUT_MS,
        env,
      })
    } catch (error) {
      warnings.push(
        `Hermes CLI could not ${action} the plugin: ${error instanceof Error ? error.message : String(error)}. ${manual}`,
      )
    }
  }

  private async invokeHostCli(
    cliPath: string,
    args: readonly string[],
    options: DshExecRunnerOptions,
  ): Promise<void> {
    const isWinCmd = this.hostPlatform === 'win32' && /\.(cmd|bat)$/i.test(cliPath)
    if (isWinCmd) {
      if (CMD_METACHAR_RE.test(cliPath)) {
        throw new DesktopPluginOpError(
          `Refusing to execute Windows batch shim with unsafe path characters: ${cliPath}`,
        )
      }
      for (const arg of args) {
        if (CMD_METACHAR_RE.test(arg)) {
          throw new DesktopPluginOpError(
            `Refusing to pass unsafe characters to Windows batch shim: ${arg}`,
          )
        }
      }
      const quotedArgs = args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
      const cmdLine = `""${cliPath}" ${quotedArgs.join(' ')}"`
      const comSpec = this.env.ComSpec?.trim() || 'cmd.exe'
      await this.execFileRunner(comSpec, ['/d', '/s', '/c', cmdLine], {
        ...options,
        windowsVerbatimArguments: true,
      })
      return
    }

    await this.execFileRunner(cliPath, args, options)
  }

  private async installDshInternal(options: {
    readonly profileName: string
    readonly tgzPath: string
    readonly expectedVersion?: string
  }): Promise<PluginOpResult> {
    const warnings: string[] = []
    if (!validateSafeDshProfileName(options.profileName)) {
      throw new DesktopPluginOpError(`Invalid DSH profile name: ${options.profileName}`)
    }

    await this.ensureDshNotRunning()

    const resolvedTgz = path.resolve(options.tgzPath)
    if (!isPathInsideAnyRoot(resolvedTgz, this.trustedArtifactRoots, this.hostPlatform)) {
      throw new DesktopPluginOpError(
        `Refusing to install DSH tarball outside trusted artifact directories: ${resolvedTgz}`,
      )
    }
    if (!(await isRegularFile(resolvedTgz))) {
      throw new DesktopPluginOpError(`DSH plugin tarball does not exist: ${resolvedTgz}`)
    }

    const cliPath = await this.resolveDshCliPath()
    const dshHome = this.resolveDshHome()
    const beforeStatus = await probeDshPluginStatus(dshHome, options.profileName)

    if (beforeStatus.installed && beforeStatus.pluginName === 'dsh-memory') {
      await this.invokeDshCli(cliPath, [
        'plugin',
        '--profile',
        options.profileName,
        'remove',
        'dsh-memory',
      ])
      warnings.push('Removed legacy `dsh-memory` package before installing `memloom`.')
    }

    try {
      await this.invokeDshCli(cliPath, [
        'plugin',
        '--profile',
        options.profileName,
        'add',
        resolvedTgz,
      ])
    } catch (err) {
      if (err instanceof DesktopPluginOpError) throw err
      throw new DesktopPluginOpError(
        `DSH plugin installation failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    await this.registry.refreshDiscovery()
    const pluginStatus = await probeDshPluginStatus(dshHome, options.profileName)
    const resolvedVersion = pluginStatus.version ?? options.expectedVersion
    return {
      kind: 'dsh',
      action: 'install',
      profileName: options.profileName,
      ...(resolvedVersion !== undefined ? { version: resolvedVersion } : {}),
      ...(pluginStatus.installPath !== undefined ? { installPath: pluginStatus.installPath } : {}),
      pluginStatus,
      restartRequired: true,
      warnings,
    }
  }

  private async uninstallDshInternal(profileName: string): Promise<PluginOpResult> {
    if (!validateSafeDshProfileName(profileName)) {
      throw new DesktopPluginOpError(`Invalid DSH profile name: ${profileName}`)
    }

    await this.ensureDshNotRunning()
    const cliPath = await this.resolveDshCliPath()
    const dshHome = this.resolveDshHome()
    const beforeStatus = await probeDshPluginStatus(dshHome, profileName)
    const pkgName = beforeStatus.pluginName ?? 'memloom'

    try {
      await this.invokeDshCli(cliPath, ['plugin', '--profile', profileName, 'remove', pkgName])
    } catch (err) {
      if (err instanceof DesktopPluginOpError) throw err
      throw new DesktopPluginOpError(
        `DSH plugin uninstallation failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    await this.registry.refreshDiscovery()
    const pluginStatus = await probeDshPluginStatus(dshHome, profileName)
    return {
      kind: 'dsh',
      action: 'uninstall',
      profileName,
      pluginStatus,
      restartRequired: true,
      warnings: [],
    }
  }
}
