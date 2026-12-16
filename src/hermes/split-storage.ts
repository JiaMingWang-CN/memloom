/**
 * Multi-profile dual-domain file storage implementing {@link SyncableMemoryDomain}.
 *
 * Composes two {@link FileMemoryDomain} instances:
 * - `globalDomain` (`<hermesRoot>/memloom/global.json`): shared across profiles
 * - `profileDomain` (`<profileHermesHome>/memloom/memory.json`): isolated per profile
 *
 * Table routing:
 * - `memories`: `record.scope.kind === 'global'` -> `globalDomain`, else `profileDomain`
 * - `dreams`: `dream.scopeKey === 'global'` -> `globalDomain`, else `profileDomain`
 * - `audit` / `operations`: routed by target domain and merged on read
 * - `episodes` / `session_cursors`: exclusively `profileDomain`
 *
 * Deadlock prevention:
 * - `withWriteLock` always acquires `globalDomain` first and `profileDomain` second,
 *   releasing in strict reverse order.
 * @module memloom/hermes/split-storage
 */
import path from 'node:path'
import { FileMemoryDomain, type FileMemoryDomainOptions } from '../agy/storage.ts'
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
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasGlobalScopeField(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  const scope = value.scope
  if (scope === 'global') return true
  if (isPlainObject(scope) && scope.kind === 'global') return true
  if (value.scopeKey === 'global') return true
  return false
}

/**
 * Composite {@link SyncableMemoryDomain} routing global records to a shared
 * `global.json` store and workspace/session records to a per-profile `memory.json`.
 */
export class SplitFileMemoryDomain implements SyncableMemoryDomain {
  readonly name = MEMORY_DOMAIN_NAME

  private readonly globalDomain: FileMemoryDomain
  private readonly profileDomain: FileMemoryDomain

  private constructor(globalDomain: FileMemoryDomain, profileDomain: FileMemoryDomain) {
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

    return new SplitFileMemoryDomain(globalDomain, profileDomain)
  }

  /**
   * Check both underlying stores for external disk updates.
   */
  async syncFromDiskIfChanged(): Promise<boolean> {
    const [globalChanged, profileChanged] = await Promise.all([
      this.globalDomain.syncFromDiskIfChanged(),
      this.profileDomain.syncFromDiskIfChanged(),
    ])
    return globalChanged || profileChanged
  }

  /**
   * Acquire exclusive write locks in fixed order (`globalDomain` -> `profileDomain`)
   * and release them in reverse order to prevent cross-profile deadlocks.
   */
  async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    return await this.globalDomain.withWriteLock(async () => {
      return await this.profileDomain.withWriteLock(fn)
    })
  }

  private isGlobalAudit(record: AuditRecord): boolean {
    if (record.after?.scope.kind === 'global' || record.before?.scope.kind === 'global') {
      return true
    }
    if (record.after !== undefined && record.after !== null) return false
    if (record.before !== undefined && record.before !== null) return false
    if (record.dreamId !== undefined) {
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

  private isGlobalOperation(record: OperationRecord): boolean {
    if (hasGlobalScopeField(record.payload)) return true
    if (hasGlobalScopeField(record.after) || hasGlobalScopeField(record.before)) return true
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
      return this.createDualTable(
        'memories',
        (record: MemoryRecord) => record.scope.kind === 'global',
      ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
    }
    if (name === 'dreams') {
      return this.createDualTable(
        'dreams',
        (dream: DreamRun) => dream.scopeKey === 'global',
      ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
    }
    if (name === 'audit') {
      return this.createDualTable('audit', (record: AuditRecord) =>
        this.isGlobalAudit(record),
      ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
    }
    return this.createDualTable('operations', (record: OperationRecord) =>
      this.isGlobalOperation(record),
    ) as MemoryKvTable<MemoryTableKeyMap[N], MemoryTableValueMap[N]>
  }

  async close(): Promise<void> {
    await this.profileDomain.close()
    await this.globalDomain.close()
  }
}
