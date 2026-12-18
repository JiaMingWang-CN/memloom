/**
 * Multi-profile dual-domain file storage implementing {@link SyncableMemoryDomain}.
 *
 * Composes two {@link FileMemoryDomain} instances:
 * - `globalDomain` (`<hermesRoot>/memloom/global.json`): shared across bots (`global` + `workspace` memories)
 * - `profileDomain` (`<profileHermesHome>/memloom/memory.json`): isolated per bot (`bot` memories, `episodes`, `session_cursors`, `dreams`)
 *
 * Table routing:
 * - `memories`: `global` / `workspace` -> `globalDomain` (shared), `bot` -> `profileDomain`
 * - `dreams`: all writes/updates -> `profileDomain` (reads merge legacy shared dreams)
 * - `audit` / `operations`: `dream.run`/`dream.undo` and `bot` scope -> `profileDomain`; shared memory ops -> `globalDomain`
 * - `episodes` / `session_cursors`: exclusively `profileDomain`
 *
 * Deadlock prevention:
 * - `withWriteLock` always acquires `globalDomain` first and `profileDomain` second,
 *   releasing in strict reverse order.
 * @module memloom/hermes/split-storage
 */
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { FileMemoryDomain, type FileMemoryDomainOptions } from '../agy/storage.ts'
import { OperationError } from '../core/operations.ts'
import {
  MEMORY_DOMAIN_NAME,
  type MemoryKvTable,
  type MemoryTableKeyMap,
  type MemoryTableName,
  type MemoryTableValueMap,
  type SyncableMemoryDomain,
} from '../core/storage-contract.ts'
import {
  DreamId,
  MemoryId,
  type AuditRecord,
  type DreamRun,
  type MemoryRecord,
  type OperationRecord,
} from '../shared/types.ts'

/** Options for opening {@link SplitFileMemoryDomain}. */
export interface SplitFileMemoryDomainOptions {
  profileStorePath: string
  profileLockPath?: string
  globalStorePath: string
  globalLockPath?: string
  backupsDir?: string
  lockTimeoutMs?: number
  staleLockMs?: number
  onReload?: () => void
  onWarn?: (message: string) => void
  now?: () => Date
  /** Reject legacy profile records instead of migrating them into the shared store. */
  rejectLegacyProfileMemories?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isSharedMemoryScope(scope: MemoryRecord['scope']): boolean {
  return scope.kind === 'global' || scope.kind === 'workspace'
}

function hasBotScopeField(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  const scope = value.scope
  if (scope === 'bot') return true
  if (isPlainObject(scope) && (scope.kind === 'bot' || 'botKey' in scope)) return true
  if (typeof value.scopeKey === 'string' && value.scopeKey.startsWith('bot:')) return true
  return false
}

function hasSharedScopeField(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  const scope = value.scope
  if (scope === 'global') return true
  if (
    isPlainObject(scope) &&
    (scope.kind === 'global' || scope.kind === 'workspace' || 'workspaceKey' in scope)
  ) {
    return true
  }
  if (value.scopeKey === 'global') return true
  return false
}

async function backupFileForMigration(sourcePath: string, backupPath: string): Promise<void> {
  try {
    await fs.copyFile(sourcePath, backupPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.writeFile(backupPath, '{}\n', 'utf8')
      return
    }
    throw error
  }
}

/**
 * Composite {@link SyncableMemoryDomain} routing global records to a shared
 * `global.json` store and workspace/session records to a per-profile `memory.json`.
 */
export class SplitFileMemoryDomain implements SyncableMemoryDomain {
  readonly name = MEMORY_DOMAIN_NAME

  private readonly globalDomain: FileMemoryDomain
  private readonly profileDomain: FileMemoryDomain

  private constructor(
    globalDomain: FileMemoryDomain,
    profileDomain: FileMemoryDomain,
    private readonly rejectLegacyProfileMemories: boolean,
  ) {
    this.globalDomain = globalDomain
    this.profileDomain = profileDomain
  }

  /**
   * Open both the shared global domain and the profile-isolated domain.
   */
  static async open(options: SplitFileMemoryDomainOptions): Promise<SplitFileMemoryDomain> {
    const resolvedGlobalStore = path.resolve(options.globalStorePath)
    const resolvedProfileStore = path.resolve(options.profileStorePath)

    const sharedOpts: Omit<FileMemoryDomainOptions, 'storePath' | 'lockPath'> = {
      ...(options.backupsDir === undefined ? {} : { backupsDir: options.backupsDir }),
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
      ...(options.staleLockMs === undefined ? {} : { staleLockMs: options.staleLockMs }),
      ...(options.onReload === undefined ? {} : { onReload: options.onReload }),
      ...(options.onWarn === undefined ? {} : { onWarn: options.onWarn }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }

    const globalLockPath =
      options.globalLockPath ?? path.join(path.dirname(resolvedGlobalStore), '.global.lock')
    const profileLockPath =
      options.profileLockPath ?? path.join(path.dirname(resolvedProfileStore), '.memory.lock')

    const [globalDomain, profileDomain] = await Promise.all([
      FileMemoryDomain.open({
        ...sharedOpts,
        storePath: resolvedGlobalStore,
        lockPath: globalLockPath,
      }),
      FileMemoryDomain.open({
        ...sharedOpts,
        storePath: resolvedProfileStore,
        lockPath: profileLockPath,
      }),
    ])

    const instance = new SplitFileMemoryDomain(
      globalDomain,
      profileDomain,
      options.rejectLegacyProfileMemories ?? false,
    )
    if (options.rejectLegacyProfileMemories) {
      instance.assertProfileIsMigrated()
      return instance
    }
    await instance.migrateLegacySharedMemories({
      globalStorePath: resolvedGlobalStore,
      profileStorePath: resolvedProfileStore,
      backupsDir: options.backupsDir ?? path.join(path.dirname(resolvedProfileStore), 'backups'),
      ...(options.onWarn === undefined ? {} : { onWarn: options.onWarn }),
      now: options.now ?? (() => new Date()),
    })
    return instance
  }

  private assertProfileIsMigrated(): void {
    if (!this.rejectLegacyProfileMemories) return
    for (const [, record] of this.profileDomain.table('memories').entries()) {
      if (isSharedMemoryScope(record.scope)) {
        throw new OperationError(
          'MEMORY_UNAVAILABLE',
          'This profile contains legacy records. Complete the storage migration in Hermes before opening it in Desktop.',
        )
      }
    }
  }

  /**
   * Idempotently migrate legacy `workspace`/`global` memories from `profileDomain`
   * into `globalDomain` under the dual write lock, backing up both online store
   * files first. If either backup fails, aborts before mutating either store.
   */
  private async migrateLegacySharedMemories(opts: {
    globalStorePath: string
    profileStorePath: string
    backupsDir: string
    onWarn?: (message: string) => void
    now: () => Date
  }): Promise<void> {
    const hasLegacy = (): MemoryRecord[] =>
      [...this.profileDomain.table('memories').entries()]
        .map(([, record]) => record)
        .filter((record) => isSharedMemoryScope(record.scope))

    if (hasLegacy().length === 0) return

    await this.withWriteLock(async () => {
      await this.syncFromDiskIfChanged()
      const legacyRecords = hasLegacy()
      if (legacyRecords.length === 0) return

      // Backup both sides before any online mutation; abort immediately on failure.
      await fs.mkdir(opts.backupsDir, { recursive: true })
      const stamp = opts.now().toISOString().replace(/[:.]/g, '-')
      const profileBackup = path.join(opts.backupsDir, `migration-${stamp}-profile-memory.json`)
      const sharedBackup = path.join(opts.backupsDir, `migration-${stamp}-shared-global.json`)
      await backupFileForMigration(opts.profileStorePath, profileBackup)
      await backupFileForMigration(opts.globalStorePath, sharedBackup)

      const sharedMemories = this.globalDomain.table('memories')
      const profileMemories = this.profileDomain.table('memories')
      const migratedIds: MemoryId[] = []

      for (const record of legacyRecords) {
        const existing = sharedMemories.get(record.id)
        if (existing === undefined) {
          await sharedMemories.put(record.id, record)
        } else {
          const incomingWins =
            record.contentRevision > existing.contentRevision ||
            (record.contentRevision === existing.contentRevision &&
              record.updatedAt.localeCompare(existing.updatedAt) > 0)
          if (incomingWins) {
            await sharedMemories.put(record.id, record)
          }
          if (existing.contentHash !== record.contentHash) {
            opts.onWarn?.(
              `[memloom] migration conflict for memory '${record.id}': kept ${
                incomingWins
                  ? `profile rev ${record.contentRevision}`
                  : `shared rev ${existing.contentRevision}`
              }`,
            )
          }
        }
        migratedIds.push(record.id)
      }

      if (migratedIds.length > 0) {
        // The inner profile lock commits first. Make the shared copy durable
        // while holding both locks so a failed cleanup can be retried by ID.
        await this.globalDomain.flushPendingWrites()
        await profileMemories.deleteMany(migratedIds)
      }
    })
  }

  /**
   * Check both underlying stores for external disk updates.
   */
  async syncFromDiskIfChanged(): Promise<boolean> {
    const [globalChanged, profileChanged] = await Promise.all([
      this.globalDomain.syncFromDiskIfChanged(),
      this.profileDomain.syncFromDiskIfChanged(),
    ])
    this.assertProfileIsMigrated()
    return globalChanged || profileChanged
  }

  /**
   * Acquire exclusive write locks in fixed order (`globalDomain` -> `profileDomain`)
   * and release them in reverse order to prevent cross-profile deadlocks.
   */
  async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    return await this.globalDomain.withWriteLock(async () => {
      return await this.profileDomain.withWriteLock(async () => {
        this.assertProfileIsMigrated()
        return fn()
      })
    })
  }

  private isSharedAudit(record: AuditRecord): boolean {
    if (record.after?.scope.kind === 'bot' || record.before?.scope.kind === 'bot') {
      return false
    }
    if (
      (record.after !== undefined &&
        record.after !== null &&
        isSharedMemoryScope(record.after.scope)) ||
      (record.before !== undefined &&
        record.before !== null &&
        isSharedMemoryScope(record.before.scope))
    ) {
      return true
    }
    if (record.action === 'dream-commit' || record.action === 'dream-undo') {
      return false
    }
    if (record.dreamId !== undefined) {
      if (this.profileDomain.table('dreams').get(DreamId(record.dreamId)) !== undefined) {
        return false
      }
      if (this.globalDomain.table('dreams').get(DreamId(record.dreamId)) !== undefined) {
        return true
      }
    }
    if (record.memoryId !== undefined) {
      if (this.globalDomain.table('memories').get(MemoryId(record.memoryId)) !== undefined) {
        return true
      }
    }
    return false
  }

  private isSharedOperation(record: OperationRecord): boolean {
    if (record.kind === 'dream.run' || record.kind === 'dream.undo') return false
    if (
      hasBotScopeField(record.payload) ||
      hasBotScopeField(record.after) ||
      hasBotScopeField(record.before)
    ) {
      return false
    }
    if (
      hasSharedScopeField(record.payload) ||
      hasSharedScopeField(record.after) ||
      hasSharedScopeField(record.before)
    ) {
      return true
    }
    return false
  }

  private createDualTable<N extends 'memories' | 'dreams' | 'audit' | 'operations'>(
    name: N,
    isGlobalValue: (value: MemoryTableValueMap[N]) => boolean,
  ): MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]> {
    const globalTable = this.globalDomain.table(name)
    const profileTable = this.profileDomain.table(name)

    const mergedEntries = (): [MemoryTableKeyMap[N], MemoryTableValueMap[N]][] => {
      const seen = new Set<MemoryTableKeyMap[N]>()
      const result: [MemoryTableKeyMap[N], MemoryTableValueMap[N]][] = []
      for (const entry of globalTable.entries()) {
        seen.add(entry[0])
        result.push(entry)
      }
      for (const entry of profileTable.entries()) {
        if (!seen.has(entry[0])) {
          result.push(entry)
        }
      }
      return result
    }

    return {
      get: (key) => globalTable.get(key) ?? profileTable.get(key),
      entries: () => mergedEntries()[Symbol.iterator](),
      keys: () => {
        const keys = mergedEntries().map(([k]) => k)
        return keys[Symbol.iterator]()
      },
      get size() {
        return mergedEntries().length
      },
      put: async (key, value) => {
        await this.withWriteLock(async () => {
          const targetGlobal = isGlobalValue(value)
          const target = targetGlobal ? globalTable : profileTable
          const other = targetGlobal ? profileTable : globalTable
          await target.put(key, value)
          if (other.get(key) !== undefined) {
            await other.delete(key)
          }
        })
      },
      delete: async (key) => {
        return await this.withWriteLock(async () => {
          const removedGlobal = await globalTable.delete(key)
          const removedProfile = await profileTable.delete(key)
          return removedGlobal || removedProfile
        })
      },
      deleteMany: async (keys) => {
        return await this.withWriteLock(async () => {
          const uniqueKeys = [...new Set(keys)]
          const globalKeys: MemoryTableKeyMap[N][] = []
          const profileKeys: MemoryTableKeyMap[N][] = []
          for (const key of uniqueKeys) {
            if (globalTable.get(key) !== undefined) globalKeys.push(key)
            if (profileTable.get(key) !== undefined) profileKeys.push(key)
          }
          const removedGlobal = globalKeys.length > 0 ? await globalTable.deleteMany(globalKeys) : 0
          const removedProfile =
            profileKeys.length > 0 ? await profileTable.deleteMany(profileKeys) : 0
          return removedGlobal + removedProfile
        })
      },
      update: async (key, fn) => {
        return await this.withWriteLock(async () => {
          const inGlobal = globalTable.get(key) !== undefined
          const inProfile = profileTable.get(key) !== undefined
          if (!inGlobal && !inProfile) {
            throw new Error(`missing-key: ${key}`)
          }
          const sourceTable = inGlobal ? globalTable : profileTable
          const current = structuredClone(sourceTable.get(key)!)
          const next = fn(current)
          const targetGlobal = isGlobalValue(next)
          if (targetGlobal === inGlobal) {
            return await sourceTable.update(key, () => next)
          }
          const targetTable = targetGlobal ? globalTable : profileTable
          await targetTable.put(key, next)
          await sourceTable.delete(key)
          return structuredClone(targetTable.get(key)!)
        })
      },
    }
  }

  table<N extends MemoryTableName>(
    name: N,
  ): MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]> {
    if (name === 'episodes' || name === 'session_cursors') {
      return this.profileDomain.table(name)
    }
    if (name === 'memories') {
      return this.createDualTable('memories', (record: MemoryRecord) =>
        isSharedMemoryScope(record.scope),
      ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
    }
    if (name === 'dreams') {
      return this.createDualTable('dreams', (_dream: DreamRun) => false) as MemoryKvTable<
        MemoryTableKeyMap[N],
        MemoryTableValueMap[N]
      >
    }
    if (name === 'audit') {
      return this.createDualTable('audit', (record: AuditRecord) =>
        this.isSharedAudit(record),
      ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
    }
    return this.createDualTable('operations', (record: OperationRecord) =>
      this.isSharedOperation(record),
    ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
  }

  async close(): Promise<void> {
    await this.profileDomain.close()
    await this.globalDomain.close()
  }
}
