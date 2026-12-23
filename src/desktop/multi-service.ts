/**
 * Multi-client orchestration service for Memloom Desktop.
 *
 * Provides a unified per-client management facade backed by {@link MemoryEngine},
 * concurrent read-only aggregate search across healthy clients, per-store config
 * management (`AgyConfigStore` for AGY/agy-flat, read-only refusal for DSH), and
 * guarded direct client-to-client migration.
 * @module memloom/desktop/multi-service
 */
import { runSummaryJob } from '../shared/summary-worker.ts'
import { dispatchLocalSummary } from './local-summary.ts'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { AgyConfigStore } from '../agy/config-store.ts'
import {
  clearScopeDiagnostics,
  invalidateExportScopeSummaries,
  invalidateSummariesSafe,
  saveSummaryCandidates,
  readSummaryEpoch,
  SUMMARY_RULES_VERSION,
  reconcileReviewedSummary,
  summaryScopeKey,
} from '../shared/summary-cache.ts'
import {
  SummaryConsentError,
  getConsentStatus,
  setConsent,
  type Route as SummaryRoute,
  type SummaryConsentStatus,
} from '../shared/summary-consent.ts'
import { readFileWithRetry, writeFileAtomic } from '../agy/storage.ts'
import type { AuditListResult } from '../core/audit.ts'
import {
  AGY_EDITABLE_CONFIG_FIELDS,
  HERMES_EDITABLE_CONFIG_FIELDS,
  resolveMemoryConfig,
  validateMemoryConfigPatch,
  type MemoryConfig,
  type ResolvedMemoryConfig,
} from '../core/config.ts'
import {
  MemoryEngine,
  type ManageCreateInput,
  type ManageDeleteInput,
  type ManageUpdateInput,
  type MemoryAuditQuery,
  type MemoryOverviewResult,
  type WorkspaceSummary,
} from '../core/engine.ts'
import type {
  BotMapping,
  ExportRequest,
  ExportScope,
  ImportOptions,
  ImportReport,
  MemoryExport,
  PurgeReport,
  PurgeRequest,
  RebuildReport,
  RebuildRequest,
  WorkspaceMapping,
} from '../core/exchange.ts'
import { OperationError } from '../core/operations.ts'
import type { ListRequest, ListResult } from '../core/store.ts'
import {
  botScopeKey,
  normalizeBotKey,
  normalizeWorkspaceKey,
  parseBotScopeKey,
} from '../core/workspace.ts'
import {
  DreamId,
  MemoryId,
  type DreamRun,
  type MemoryRecord,
  type MemorySourceRef,
  type MemoryStatus,
  type MemoryType,
} from '../shared/types.ts'
import {
  HERMES_REASONING_EFFORTS,
  readLocalDreamEndpoint,
  prepareSyncHermesDreamAuxBlock,
  writeHermesConfigYamlAtomic,
} from './hermes-config-yaml.ts'
import type { AggregateWorkspaceItem, AggregateWorkspacesResult } from './ipc-contract.ts'
import type { DreamUndoReport } from '../core/operations.ts'
import type {
  AddCustomClientInput,
  ClientHealth,
  ClientKind,
  ClientRegistry,
  DesktopPreferences,
  DesktopPreferencesPatch,
  RegisteredClient,
  UpdateClientInput,
} from './registry.ts'
import type { StoreEnvelopeFormat } from './storage/envelope.ts'
import { openDesktopStore, type DesktopStoreHandle } from './storage/open-store.ts'
import type { WriteGuard, WriteGuardSnapshot } from './write-guard.ts'

/** Error thrown when opening or reading a corrupted or unreadable memory store. */
export class DesktopStoreCorruptError extends Error {
  readonly code = 'desktop/store-corrupt'
  readonly clientId: string
  readonly storePath: string

  constructor(clientId: string, storePath: string, detail?: string) {
    super(
      detail !== undefined && detail !== ''
        ? `Memory store "${clientId}" at ${storePath} is corrupted or unreadable: ${detail}`
        : `Memory store "${clientId}" at ${storePath} is corrupted or unreadable.`,
    )
    this.name = 'DesktopStoreCorruptError'
    this.clientId = clientId
    this.storePath = storePath
  }
}

/** Error thrown when an operation is unsupported for the target client type. */
export class DesktopUnsupportedError extends Error {
  readonly code = 'desktop/unsupported'

  constructor(message: string) {
    super(message)
    this.name = 'DesktopUnsupportedError'
  }
}

export interface DesktopClientInfo extends RegisteredClient {
  readonly writable: boolean
  readonly configEditable: boolean
}

export interface DesktopClientConfigResult {
  readonly editable: boolean
  readonly reason?: string
  readonly config?: ResolvedMemoryConfig
  readonly editableFields?: readonly (keyof MemoryConfig)[]
}

export interface AggregateSearchRequest {
  readonly query?: string
  readonly clientIds?: readonly string[]
  readonly workspaceKey?: string | 'all' | null
  readonly types?: readonly MemoryType[]
  readonly statuses?: readonly MemoryStatus[]
  readonly limit?: number
  readonly offset?: number
}

export interface AggregateSearchItem {
  readonly clientId: string
  readonly clientName: string
  readonly clientKind: ClientKind
  readonly writable: boolean
  readonly record: MemoryRecord
  readonly score: number
  readonly normalizedScore: number
  readonly snippet: string
}

export interface AggregateSearchResult {
  readonly items: AggregateSearchItem[]
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly truncated: boolean
  readonly skippedClients: readonly {
    readonly id: string
    readonly name: string
    readonly health: ClientHealth
    readonly detail?: string
  }[]
}

type OverviewCounts = MemoryOverviewResult['counts']

export interface AggregateOverviewResult {
  readonly counts: OverviewCounts
  readonly byClient: Readonly<Record<string, OverviewCounts>>
  readonly skippedClients: AggregateSearchResult['skippedClients']
}

export type MigrationSourceSelection =
  | {
      readonly kind: 'scope'
      readonly scope: ExportScope
      readonly includeArchived?: boolean
      readonly includeEpisodes?: boolean
    }
  | {
      readonly kind: 'records'
      readonly memoryIds: readonly string[]
    }

export interface MigrationPreviewRequest {
  readonly sourceClientId: string
  readonly targetClientId: string
  readonly selection: MigrationSourceSelection
}

export interface MigrationPreviewResult {
  readonly sourceClientId: string
  readonly targetClientId: string
  readonly targetWritable: boolean
  readonly memoryCount: number
  readonly episodeCount: number
  readonly allowReplace: boolean
  readonly sourceWorkspaces: readonly {
    readonly key: string
    readonly root: string
    readonly count: number
  }[]
  readonly suggestedMapping: WorkspaceMapping
  readonly targetWorkspaces: readonly WorkspaceSummary[]
}

export interface MigrationExecuteRequest {
  readonly sourceClientId: string
  readonly targetClientId: string
  readonly selection: MigrationSourceSelection
  readonly mode: 'merge' | 'replace'
  readonly mapping: WorkspaceMapping
  readonly targetScope?: ExportScope
  readonly confirm?: boolean
}

export interface MultiClientServiceOptions {
  readonly registry: ClientRegistry
  readonly writeGuard: WriteGuard
  readonly now?: () => Date
  readonly logger?: { warn?: (message: string) => void }
  readonly consentRoot?: string
}

interface CachedEngineEntry {
  readonly clientId: string
  readonly format: StoreEnvelopeFormat
  readonly handle: DesktopStoreHandle
  readonly engine: MemoryEngine
  readonly configStore: AgyConfigStore | undefined
  recovered: boolean
}

function summaryDomain(client: RegisteredClient): string {
  return client.kind === 'hermes' ? 'hermes:' + (client.profileName ?? 'default') : client.kind
}

function normalizeFsPath(raw: string): string {
  const resolved = path.resolve(raw)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function assertRouteMatchesClient(client: RegisteredClient, route: SummaryRoute): void {
  const routeHost = route.host.trim().toLowerCase()
  const clientHost = client.kind.toLowerCase()
  if (routeHost !== clientHost) {
    throw new SummaryConsentError(
      'FORBIDDEN',
      `Summary consent route host "${route.host}" does not match client "${client.id}" (${client.kind}).`,
    )
  }
  const routeProfile = route.profile.trim().toLowerCase()
  const clientProfile = (client.profileName ?? 'default').trim().toLowerCase()
  if (routeProfile !== clientProfile) {
    throw new SummaryConsentError(
      'FORBIDDEN',
      `Summary consent route profile "${route.profile}" does not match client "${client.id}" (${client.profileName ?? 'default'}).`,
    )
  }
  const routeRoot = normalizeFsPath(route.root)
  const expectedRoot = normalizeFsPath(path.dirname(client.storePath))
  const expectedStorePath = normalizeFsPath(client.storePath)
  if (routeRoot !== expectedRoot && routeRoot !== expectedStorePath) {
    throw new SummaryConsentError(
      'FORBIDDEN',
      `Summary consent route root "${route.root}" does not match client "${client.id}" store root.`,
    )
  }
}

function allScopeKeysOf(handle: DesktopStoreHandle): string[] {
  const keys = new Set<string>(['global'])
  for (const [, record] of handle.domain.table('memories').entries()) {
    keys.add(summaryScopeKey(record.scope))
  }
  return [...keys]
}

const DEFAULT_AGGREGATE_LIMIT = 20
const HERMES_DREAM_FIELDS = [
  'dreamModelMode',
  'dreamProvider',
  'dreamModel',
  'dreamReasoningEffort',
] as const

function editableConfigFields(client: RegisteredClient): readonly (keyof MemoryConfig)[] {
  return client.kind === 'hermes' ? HERMES_EDITABLE_CONFIG_FIELDS : AGY_EDITABLE_CONFIG_FIELDS
}

function isClientConfigEditable(client: RegisteredClient): boolean {
  return client.kind === 'hermes' || (client.kind !== 'dsh' && client.format !== 'dsh-unit')
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

async function readOptionalFile(filePath: string): Promise<Buffer | undefined> {
  try {
    return await readFileWithRetry(filePath)
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return undefined
    throw err
  }
}

function canonicalSharedRecordKey(
  client: RegisteredClient,
  record: MemoryRecord,
): string | undefined {
  if (
    client.kind !== 'hermes' ||
    client.globalStorePath === undefined ||
    record.scope.kind === 'bot'
  ) {
    return undefined
  }
  const resolved = path.resolve(client.globalStorePath)
  const canonicalPath = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  return `${canonicalPath}\0${record.id}`
}

function firstSharedOccurrence(
  seen: Set<string>,
  client: RegisteredClient,
  record: MemoryRecord,
): boolean {
  const key = canonicalSharedRecordKey(client, record)
  if (key === undefined) return true
  if (seen.has(key)) return false
  seen.add(key)
  return true
}

function inferCorruptHealth(error: unknown): ClientHealth {
  if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) {
    return 'missing'
  }
  if (
    error instanceof DesktopStoreCorruptError ||
    (error instanceof OperationError && error.code === 'MEMORY_UNAVAILABLE') ||
    error instanceof SyntaxError
  ) {
    return 'corrupted'
  }
  return 'unreadable'
}

function collectExportWorkspaces(
  payload: MemoryExport,
): readonly { readonly key: string; readonly root: string; readonly count: number }[] {
  const map = new Map<string, { key: string; root: string; count: number }>()
  for (const record of payload.memories) {
    const scope = record.scope
    if (scope.kind === 'global') continue
    const key = scope.kind === 'bot' ? botScopeKey(scope.key) : scope.key
    const existing = map.get(key)
    if (existing === undefined) {
      map.set(key, {
        key,
        root: scope.kind === 'bot' ? (scope.name ?? scope.key) : scope.root,
        count: 1,
      })
    } else {
      existing.count += 1
    }
  }
  for (const episode of payload.episodes) {
    const bot =
      parseBotScopeKey(episode.workspaceKey) ??
      (episode.scopeKind === 'bot' ? episode.workspaceKey : null)
    const key = bot === null ? episode.workspaceKey : botScopeKey(bot)
    if (!map.has(key)) {
      map.set(key, {
        key,
        root: bot ?? episode.workspaceRoot,
        count: 0,
      })
    }
  }
  return [...map.values()].sort((left, right) => left.key.localeCompare(right.key))
}

function workspaceTargetWithinScope(targetKey: string, targetScope: ExportScope): boolean {
  if (targetScope === 'all') return true
  if (targetScope === 'global') return false
  if ('botKey' in targetScope) return targetKey === botScopeKey(targetScope.botKey)
  return targetKey === targetScope.workspaceKey
}

/**
 * Coordinates registered DSH, AGY, and custom memory stores for Memloom Desktop.
 */
export class MultiClientService {
  private readonly registry: ClientRegistry
  private readonly writeGuard: WriteGuard
  private readonly now: () => Date
  private readonly logger: { warn?: (message: string) => void } | undefined
  private readonly consentRoot: string | undefined

  private readonly engines = new Map<string, CachedEngineEntry>()
  private readonly opening = new Map<string, Promise<CachedEngineEntry>>()
  private readonly configStores = new Map<string, AgyConfigStore>()
  private readonly configWrites = new Map<string, Promise<ResolvedMemoryConfig>>()

  constructor(options: MultiClientServiceOptions) {
    this.registry = options.registry
    this.writeGuard = options.writeGuard
    this.consentRoot = options.consentRoot
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger
  }

  /** Load persisted desktop state, discover built-in stores, and probe DSH process state. */
  async initialize(): Promise<void> {
    await this.registry.load()
    await this.registry.refreshDiscovery()
    await this.writeGuard.refresh()
  }

  private requireClient(clientId: string): RegisteredClient {
    const client = this.registry.getClient(clientId)
    if (client === undefined) {
      throw new OperationError('MEMORY_NOT_FOUND', `Client "${clientId}" is not registered.`)
    }
    return client
  }

  private toClientInfo(client: RegisteredClient): DesktopClientInfo {
    return {
      ...client,
      writable: this.writeGuard.isClientWritable(client.dshProtected),
      configEditable: isClientConfigEditable(client),
    }
  }

  private getOrCreateConfigStore(client: RegisteredClient): AgyConfigStore {
    const configPath = path.join(path.dirname(client.storePath), 'config.json')
    let store = this.configStores.get(configPath)
    if (store === undefined) {
      store = new AgyConfigStore(configPath)
      this.configStores.set(configPath, store)
    }
    return store
  }

  private async openEntry(client: RegisteredClient): Promise<CachedEngineEntry> {
    const existing = this.engines.get(client.id)
    if (existing !== undefined) {
      return existing
    }

    const inflight = this.opening.get(client.id)
    if (inflight !== undefined) {
      return inflight
    }

    const task = (async (): Promise<CachedEngineEntry> => {
      const configStore = isClientConfigEditable(client)
        ? this.getOrCreateConfigStore(client)
        : undefined
      const initialConfig = configStore !== undefined ? await configStore.load() : undefined

      const expectedFormat: StoreEnvelopeFormat =
        client.kind === 'hermes'
          ? 'hermes-split'
          : (client.format ?? (client.kind === 'dsh' ? 'dsh-unit' : 'agy-flat'))

      let handle: DesktopStoreHandle
      try {
        handle = await openDesktopStore({
          storePath: client.storePath,
          ...(client.globalStorePath === undefined
            ? {}
            : { globalStorePath: client.globalStorePath }),
          expectedFormat,
          onReload: () => {
            this.engines.get(client.id)?.engine.syncSearchIndex()
          },
          ...(this.logger?.warn !== undefined ? { onWarn: this.logger.warn } : {}),
          now: this.now,
        })
      } catch (err) {
        if (err instanceof OperationError && err.code === 'MEMORY_UNAVAILABLE') {
          throw new DesktopStoreCorruptError(client.id, client.storePath, err.message)
        }
        if (err instanceof SyntaxError) {
          throw new DesktopStoreCorruptError(client.id, client.storePath, err.message)
        }
        throw err
      }

      const profile = client.profileName ?? 'default'
      const summaryRoot = path.dirname(client.storePath)
      const engine = new MemoryEngine({
        domain: handle.domain,
        ...(initialConfig !== undefined ? { config: initialConfig } : {}),
        ...(client.kind === 'hermes'
          ? { bot: { key: normalizeBotKey(profile), name: profile } }
          : {}),
        now: this.now,
        ...(this.logger !== undefined ? { logger: this.logger } : {}),
        onSummaryCandidates: async (candidates) => {
          const verified = candidates.filter((candidate) => {
            const current = handle.domain.table('memories').get(MemoryId(candidate.id))
            return (
              current !== undefined &&
              current.status !== 'archived' &&
              current.contentRevision === candidate.revision &&
              current.contentHash === candidate.hash
            )
          })
          if (verified.length > 0) {
            await saveSummaryCandidates(summaryRoot, summaryDomain(client), verified)
          }
        },
      })

      const entry: CachedEngineEntry = {
        clientId: client.id,
        format: handle.format,
        handle,
        engine,
        configStore,
        recovered: false,
      }
      this.engines.set(client.id, entry)
      return entry
    })()

    this.opening.set(client.id, task)
    try {
      return await task
    } finally {
      this.opening.delete(client.id)
    }
  }

  private async evictClientEngine(clientId: string): Promise<void> {
    const inflight = this.opening.get(clientId)
    if (inflight !== undefined) {
      await inflight.catch(() => {})
    }
    const entry = this.engines.get(clientId)
    if (entry !== undefined) {
      this.engines.delete(clientId)
      await entry.handle.close().catch(() => {})
    }
  }

  private async ensureEngine(
    clientId: string,
    intent: 'read' | 'write',
  ): Promise<{ client: RegisteredClient; entry: CachedEngineEntry }> {
    const client = this.requireClient(clientId)

    if (client.health === 'corrupted' || client.health === 'unreadable') {
      throw new DesktopStoreCorruptError(client.id, client.storePath, client.healthDetail)
    }

    if (client.health === 'missing' && intent === 'write' && !client.allowInitializeWhenMissing) {
      throw new OperationError(
        'MEMORY_NOT_FOUND',
        `Memory store for "${client.name}" (${client.id}) does not exist at "${client.storePath}".`,
      )
    }

    if (intent === 'write') {
      this.writeGuard.assertClientWritable(client.dshProtected)
    }

    const wasCached = this.engines.has(client.id)
    const entry = await this.openEntry(client)

    if (wasCached) {
      if (intent === 'read') {
        await entry.handle.syncFromDiskIfChanged()
        if (entry.configStore !== undefined) {
          const { changed, config } = await entry.configStore.syncIfChanged()
          if (changed) {
            entry.engine.replaceConfig(config)
          }
        }
      } else if (entry.format === 'agy-flat' || entry.format === 'hermes-split') {
        await entry.handle.syncFromDiskIfChanged()
        if (entry.configStore !== undefined) {
          const { changed, config } = await entry.configStore.syncIfChanged()
          if (changed) {
            entry.engine.replaceConfig(config)
          }
        }
      }
    }

    if (intent === 'read') {
      const writable = this.writeGuard.isClientWritable(client.dshProtected)
      if (!writable || client.health === 'missing') {
        entry.engine.openReadOnly()
      } else if (!entry.recovered) {
        await entry.handle.runWrite(async () => {
          await entry.engine.recover()
          entry.recovered = true
        })
      }
    }

    return { client, entry }
  }

  private async runClientWrite<T>(
    clientId: string,
    work: (entry: CachedEngineEntry) => Promise<T>,
  ): Promise<T> {
    const { client, entry } = await this.ensureEngine(clientId, 'write')
    const wasMissing = client.health === 'missing'
    const wasRecovered = entry.recovered

    try {
      const result = await entry.handle.runWrite(async () => {
        if (!entry.recovered) {
          await entry.engine.recover()
          entry.recovered = true
        }
        return await work(entry)
      })
      if (wasMissing) {
        await this.registry.refreshDiscovery()
      }
      return result
    } catch (err) {
      if (!wasRecovered) {
        entry.recovered = false
      }
      throw err
    }
  }

  /** Return all registered clients annotated with live write and config editability flags. */
  listClients(): DesktopClientInfo[] {
    return this.registry.listClients().map((client) => this.toClientInfo(client))
  }

  /** Re-discover stores, refresh DSH process guard, and sync cached handles from disk. */
  async refreshAll(): Promise<DesktopClientInfo[]> {
    await Promise.all([this.registry.refreshDiscovery(), this.writeGuard.refresh()])

    for (const [clientId, entry] of [...this.engines.entries()]) {
      const current = this.registry.getClient(clientId)
      if (
        current === undefined ||
        current.health === 'corrupted' ||
        current.health === 'unreadable'
      ) {
        await this.evictClientEngine(clientId)
        continue
      }
      try {
        await entry.handle.syncFromDiskIfChanged()
        if (entry.configStore !== undefined) {
          const { changed, config } = await entry.configStore.syncIfChanged()
          if (changed) {
            entry.engine.replaceConfig(config)
          }
        }
      } catch {
        await this.evictClientEngine(clientId)
      }
    }

    return this.listClients()
  }

  getGuardSnapshot(): WriteGuardSnapshot {
    return this.writeGuard.getSnapshot()
  }

  refreshDshGuard(): Promise<WriteGuardSnapshot> {
    return this.writeGuard.refresh()
  }

  forceUnlockDsh(confirmed: boolean): WriteGuardSnapshot {
    return this.writeGuard.forceUnlock(confirmed)
  }

  relockDsh(): WriteGuardSnapshot {
    return this.writeGuard.relock()
  }

  async addCustomClient(input: AddCustomClientInput): Promise<DesktopClientInfo> {
    const created = await this.registry.addCustomClient(input)
    return this.toClientInfo(created)
  }

  async updateClient(input: UpdateClientInput): Promise<DesktopClientInfo> {
    const updated = await this.registry.updateClient(input)
    return this.toClientInfo(updated)
  }

  async removeCustomClient(id: string): Promise<boolean> {
    const removed = await this.registry.removeCustomClient(id)
    if (removed) {
      await this.evictClientEngine(id)
    }
    return removed
  }

  getPreferences(): DesktopPreferences {
    return this.registry.getPreferences()
  }

  updatePreferences(patch: DesktopPreferencesPatch): Promise<DesktopPreferences> {
    return this.registry.updatePreferences(patch)
  }

  getLegacyAgyCandidate(): string | undefined {
    return this.registry.getLegacyAgyCandidate()
  }

  async overview(
    clientId: string,
    workspaceKey: string | 'all' | null = 'all',
  ): Promise<MemoryOverviewResult> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.overview(workspaceKey)
  }

  async list(clientId: string, request: ListRequest = {}): Promise<ListResult> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.list({
      workspaceKey: 'all',
      ...request,
      management: true,
    })
  }

  async view(
    clientId: string,
    id: string,
  ): Promise<{ record: MemoryRecord; sources: MemorySourceRef[] }> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.view(id)
  }

  private async resolveSummaryRoute(client: RegisteredClient): Promise<SummaryRoute> {
    const identity = {
      host: client.kind,
      profile: client.profileName ?? 'default',
      root: client.storePath,
    }
    const unavailable = { ...identity, provider: '', model: '', destination: '' }
    if (client.kind !== 'hermes' || !client.hermesHome) return unavailable
    try {
      const config = await new AgyConfigStore(
        path.join(path.dirname(client.storePath), 'config.json'),
      ).load()
      const provider = config.dreamProvider?.trim().toLowerCase()
      const model = config.dreamModel?.trim()
      if (!config.enabled || config.dreamModelMode !== 'fixed' || !provider || !model)
        return unavailable
      const file = path.join(client.hermesHome, 'config.yaml')
      const destination = readLocalDreamEndpoint(
        (await readFileWithRetry(file)).toString('utf8'),
        file,
        provider,
        model,
      )
      if (destination) return { ...identity, provider, model, destination }
    } catch {
      // Discovery is optional. Invalid or unreadable routes never authorize dispatch.
    }
    return unavailable
  }

  private readonly summaryAbort = new AbortController()

  private async queueSummary(
    clientId: string,
    record: MemoryRecord,
    source: 'write' | 'edit',
  ): Promise<void> {
    const client = this.requireClient(clientId)
    if (client.kind !== 'hermes' || record.status !== 'active') return
    const root = path.dirname(client.storePath)
    const scope = summaryScopeKey(record.scope)
    const epoch = await readSummaryEpoch(root, scope)
    const route = await this.resolveSummaryRoute(client)
    if (!route.destination) return
    const key = {
      domain: summaryDomain(client),
      scope,
      id: record.id,
      revision: record.contentRevision,
      hash: record.contentHash,
      rules: SUMMARY_RULES_VERSION,
      epoch,
    }
    const withCurrent = async (save?: () => Promise<boolean>) =>
      this.runClientWrite(clientId, async (entry) => {
        const current = entry.handle.domain.table('memories').get(record.id)
        if (
          current?.status !== 'active' ||
          current.contentRevision !== key.revision ||
          current.contentHash !== key.hash ||
          summaryScopeKey(current.scope) !== scope ||
          (current.expiresAt && Date.parse(current.expiresAt) <= this.now().getTime())
        )
          return false
        if ((await readSummaryEpoch(root, scope)) !== epoch) return false
        const actual = await this.resolveSummaryRoute(this.requireClient(clientId))
        if (JSON.stringify(actual) !== JSON.stringify(route)) return false
        return save ? save() : true
      })
    await runSummaryJob(key, route, {
      root,
      source,
      record,
      isolatedContext: true,
      signal: this.summaryAbort.signal,
      ...(this.consentRoot ? { consentRoot: this.consentRoot } : {}),
      isCurrentRecord: () => withCurrent(),
      commitIfCurrent: withCurrent,
      dispatch: dispatchLocalSummary,
    })
  }

  async create(clientId: string, input: ManageCreateInput): Promise<MemoryRecord> {
    const record = await this.runClientWrite(clientId, async (entry) => {
      const created = await entry.engine.manageCreate(input)
      await invalidateSummariesSafe(
        path.dirname(this.requireClient(clientId).storePath),
        summaryScopeKey(created.scope),
        [created.id],
      )
      return created
    })
    void this.queueSummary(clientId, record, 'write').catch(() => undefined)
    return record
  }

  async update(clientId: string, input: ManageUpdateInput): Promise<MemoryRecord> {
    const result = await this.runClientWrite(clientId, async (entry) => {
      const previous = entry.handle.domain.table('memories').get(MemoryId(input.id))
      const body = previous?.body
      const record = await entry.engine.manageUpdate(input)
      const root = path.dirname(this.requireClient(clientId).storePath)
      if (previous && summaryScopeKey(previous.scope) !== summaryScopeKey(record.scope))
        await invalidateSummariesSafe(root, summaryScopeKey(previous.scope), [record.id])
      await invalidateSummariesSafe(root, summaryScopeKey(record.scope), [record.id])
      return { record, changed: input.body !== undefined && body !== record.body }
    })
    if (result.changed)
      void this.queueSummary(clientId, result.record, 'edit').catch(() => undefined)
    return result.record
  }

  delete(
    clientId: string,
    input: ManageDeleteInput,
  ): Promise<{ deleted: boolean; record: MemoryRecord | null }> {
    return this.runClientWrite(clientId, async (entry) => {
      const before = entry.handle.domain.table('memories').get(MemoryId(input.id))
      const result = await entry.engine.manageDelete(input)
      const target = result.record ?? before
      if (target !== undefined) {
        await invalidateSummariesSafe(
          path.dirname(this.requireClient(clientId).storePath),
          summaryScopeKey(target.scope),
          [target.id],
        )
      }
      return result
    })
  }

  restore(clientId: string, id: string): Promise<MemoryRecord> {
    return this.runClientWrite(clientId, async (entry) => {
      const record = await entry.engine.manageRestore(id)
      await invalidateSummariesSafe(
        path.dirname(this.requireClient(clientId).storePath),
        summaryScopeKey(record.scope),
        [record.id],
      )
      return record
    })
  }

  review(
    clientId: string,
    input: { id: string; action: 'accept' | 'reject' },
  ): Promise<MemoryRecord> {
    return this.runClientWrite(clientId, async (entry) => {
      const before = entry.handle.domain.table('memories').get(MemoryId(input.id))
      const record = await entry.engine.manageReview(input)
      const client = this.requireClient(clientId)
      await reconcileReviewedSummary(
        path.dirname(client.storePath),
        summaryDomain(client),
        before,
        record,
      )
      return record
    })
  }

  async listDreams(clientId: string, limit?: number): Promise<DreamRun[]> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.dreamList(limit)
  }

  undoDream(clientId: string, dreamId: string): Promise<DreamUndoReport> {
    return this.runClientWrite(clientId, async (entry) => {
      const dream = entry.handle.domain.table('dreams').get(DreamId(dreamId))
      const report = await entry.engine.undoDream(dreamId)
      const summaryRoot = path.dirname(this.requireClient(clientId).storePath)
      const ids = report.details
        .map((detail) => detail.memoryId)
        .filter((value): value is string => value !== undefined && value.length > 0)
      if (dream !== undefined) {
        await clearScopeDiagnostics(summaryRoot, dream.scopeKey)
        await invalidateSummariesSafe(summaryRoot, dream.scopeKey, ids.length > 0 ? ids : undefined)
      } else {
        for (const scopeKey of allScopeKeysOf(entry.handle)) {
          await invalidateSummariesSafe(summaryRoot, scopeKey, ids.length > 0 ? ids : undefined)
        }
      }
      return report
    })
  }

  async listAudit(clientId: string, query?: MemoryAuditQuery): Promise<AuditListResult> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.audit(query)
  }

  async listWorkspaces(clientId: string): Promise<WorkspaceSummary[]> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.listWorkspaces()
  }

  /** Strictly read-only export (never triggers `after-export` archive purge). */
  async export(clientId: string, request: ExportRequest): Promise<MemoryExport> {
    const { entry } = await this.ensureEngine(clientId, 'read')
    return entry.engine.export(request)
  }

  import(clientId: string, payload: MemoryExport, options?: ImportOptions): Promise<ImportReport> {
    return this.runClientWrite(clientId, async (entry) => {
      const beforeScopes = allScopeKeysOf(entry.handle)
      const report = await entry.engine.import(payload, options)
      if (options?.mode === 'replace') {
        const afterScopes = allScopeKeysOf(entry.handle)
        await invalidateExportScopeSummaries(
          path.dirname(this.requireClient(clientId).storePath),
          options.targetScope ?? 'all',
          [...new Set([...beforeScopes, ...afterScopes])],
        )
      }
      return report
    })
  }

  rebuild(clientId: string, request: RebuildRequest): Promise<RebuildReport> {
    return this.runClientWrite(clientId, async (entry) => {
      const beforeScopes = allScopeKeysOf(entry.handle)
      const report = await entry.engine.rebuild(request)
      await invalidateExportScopeSummaries(
        path.dirname(this.requireClient(clientId).storePath),
        request.scope,
        beforeScopes,
      )
      return report
    })
  }

  purgeAll(clientId: string, request: PurgeRequest): Promise<PurgeReport> {
    return this.runClientWrite(clientId, async (entry) => {
      const beforeScopes = allScopeKeysOf(entry.handle)
      const report = await entry.engine.purgeAll(request)
      await invalidateExportScopeSummaries(
        path.dirname(this.requireClient(clientId).storePath),
        request.scope,
        beforeScopes,
      )
      return report
    })
  }

  async getConfig(clientId: string): Promise<DesktopClientConfigResult> {
    const client = this.requireClient(clientId)
    if (!isClientConfigEditable(client)) {
      return {
        editable: false,
        reason: 'DSH plugin configuration is managed by the DSH Profile and cannot be edited here.',
      }
    }
    const configStore = this.getOrCreateConfigStore(client)
    const config = await configStore.load()
    return {
      editable: true,
      config,
      editableFields: editableConfigFields(client),
    }
  }

  async updateConfig(
    clientId: string,
    patch: Partial<MemoryConfig>,
  ): Promise<DesktopClientConfigResult> {
    const client = this.requireClient(clientId)
    if (!isClientConfigEditable(client)) {
      throw new DesktopUnsupportedError(
        `Configuration for "${client.name}" (${client.id}) is managed by the DSH Profile and is read-only in Memloom Desktop.`,
      )
    }

    const cleanPatch = validateMemoryConfigPatch(patch)
    const fields = editableConfigFields(client)
    const allowed = new Set<string>(fields)
    const disallowed = Object.keys(cleanPatch).filter((key) => !allowed.has(key))
    if (disallowed.length > 0) {
      throw new OperationError(
        'MEMORY_INVALID_CONFIG',
        `Config field(s) not editable for ${client.kind === 'hermes' ? 'Hermes' : 'AGY/agy-flat'} stores: ${disallowed.join(', ')}`,
      )
    }

    const configStore = this.getOrCreateConfigStore(client)
    const saved =
      client.kind === 'hermes'
        ? await this.saveHermesConfig(client, configStore, cleanPatch)
        : await configStore.savePatch(cleanPatch)

    const cached = this.engines.get(clientId)
    const effective = cached !== undefined ? cached.engine.replaceConfig(saved) : saved
    if (cleanPatch.enabled !== undefined) {
      await this.registry.refreshDiscovery()
    }

    return {
      editable: true,
      config: effective,
      editableFields: fields,
    }
  }

  private async saveHermesConfig(
    client: RegisteredClient,
    configStore: AgyConfigStore,
    patch: Partial<MemoryConfig>,
  ): Promise<ResolvedMemoryConfig> {
    const hermesHome = client.hermesHome
    if (hermesHome === undefined) {
      throw new OperationError('MEMORY_INVALID_CONFIG', 'Hermes profile home is missing.')
    }
    const configPath = path.join(path.dirname(client.storePath), 'config.json')
    const yamlPath = path.join(hermesHome, 'config.yaml')
    const commit = async (): Promise<ResolvedMemoryConfig> => {
      const current = await configStore.load()
      const effort = patch.dreamReasoningEffort
      if (effort !== undefined && effort !== '' && !HERMES_REASONING_EFFORTS.includes(effort)) {
        throw new OperationError('MEMORY_INVALID_CONFIG', 'Invalid Hermes dream reasoning effort.')
      }
      const merged = { ...current, ...patch }
      if (effort === '') delete merged.dreamReasoningEffort
      const next = resolveMemoryConfig(merged)
      if (
        next.dreamModelMode === 'fixed' &&
        (!next.dreamProvider?.trim() || !next.dreamModel?.trim())
      ) {
        throw new OperationError(
          'MEMORY_INVALID_CONFIG',
          'Fixed dream models require a provider and model.',
        )
      }

      const options = effort === '' ? { unsetKeys: ['dreamReasoningEffort'] as const } : undefined
      if (!HERMES_DREAM_FIELDS.some((key) => current[key] !== next[key])) {
        return configStore.savePatch(patch, options)
      }
      const originalYaml = (await readOptionalFile(yamlPath))?.toString('utf8')
      if (originalYaml === undefined) return configStore.savePatch(patch, options)
      const prepared = prepareSyncHermesDreamAuxBlock(
        originalYaml,
        {
          mode: next.dreamModelMode,
          ...(next.dreamProvider === undefined ? {} : { provider: next.dreamProvider }),
          ...(next.dreamModel === undefined ? {} : { model: next.dreamModel }),
          reasoningEffort: next.dreamReasoningEffort ?? null,
        },
        yamlPath,
      )
      const snapshot = await configStore.savePatchWithSnapshot(patch, options)
      try {
        if (prepared.changed)
          await writeHermesConfigYamlAtomic(yamlPath, prepared.text, originalYaml)
      } catch (err) {
        const assertUnchanged = async () => {
          const current = await readOptionalFile(configPath)
          if (!current?.equals(snapshot.written)) {
            throw new Error(
              'config.json changed after Desktop saved it. The external version was kept.',
            )
          }
        }
        try {
          if (snapshot.previous === undefined) {
            await assertUnchanged()
            await unlink(configPath)
          } else {
            await writeFileAtomic(configPath, snapshot.previous, assertUnchanged)
          }
          await configStore.load()
        } catch (rollbackError) {
          throw new AggregateError(
            [err, rollbackError],
            `Hermes config rollback failed at ${configPath}: ${String(rollbackError)}`,
          )
        }
        throw err
      }
      return snapshot.config
    }

    const previous = this.configWrites.get(configPath)
    const task = previous === undefined ? commit() : previous.then(commit, commit)
    this.configWrites.set(configPath, task)
    try {
      return await task
    } finally {
      if (this.configWrites.get(configPath) === task) this.configWrites.delete(configPath)
    }
  }

  private async readAggregateClients<T>(
    clientIds: readonly string[] | undefined,
    read: (client: RegisteredClient, entry: CachedEngineEntry) => T,
  ): Promise<{
    results: { client: RegisteredClient; value: T }[]
    skippedClients: AggregateSearchResult['skippedClients'][number][]
  }> {
    const filter = clientIds === undefined ? undefined : new Set(clientIds)
    const clients = this.registry
      .listClients()
      .filter((client) => client.enabled && (filter === undefined || filter.has(client.id)))
      .sort((left, right) => {
        if (left.id === 'hermes-default') return -1
        if (right.id === 'hermes-default') return 1
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
      })
    const skippedClients: AggregateSearchResult['skippedClients'][number][] = []
    const attempted = await Promise.all(
      clients.map(async (client) => {
        if (client.health !== 'ready') {
          skippedClients.push({
            id: client.id,
            name: client.name,
            health: client.health,
            ...(client.healthDetail === undefined ? {} : { detail: client.healthDetail }),
          })
          return undefined
        }
        try {
          const { entry } = await this.ensureEngine(client.id, 'read')
          return { client, value: read(client, entry) }
        } catch (err) {
          skippedClients.push({
            id: client.id,
            name: client.name,
            health: inferCorruptHealth(err),
            detail: err instanceof Error ? err.message : String(err),
          })
          return undefined
        }
      }),
    )
    return { results: attempted.filter((result) => result !== undefined), skippedClients }
  }

  async aggregateOverview(
    request: { readonly clientIds?: readonly string[] } = {},
  ): Promise<AggregateOverviewResult> {
    const { results, skippedClients } = await this.readAggregateClients(
      request.clientIds,
      (_client, entry) => [...entry.handle.domain.table('memories').entries()],
    )
    const counts: OverviewCounts = { active: 0, pending: 0, archived: 0, stored: 0 }
    const byClient: Record<string, OverviewCounts> = Object.create(null)
    const seen = new Set<string>()
    for (const { client, value } of results) {
      const clientCounts: OverviewCounts = { active: 0, pending: 0, archived: 0, stored: 0 }
      for (const [, record] of value) {
        clientCounts[record.status] += 1
        clientCounts.stored += 1
        if (firstSharedOccurrence(seen, client, record)) {
          counts[record.status] += 1
          counts.stored += 1
        }
      }
      byClient[client.id] = clientCounts
    }
    return { counts, byClient, skippedClients }
  }

  async aggregateListWorkspaces(
    request: { readonly clientIds?: readonly string[] } = {},
  ): Promise<AggregateWorkspacesResult> {
    const { results, skippedClients } = await this.readAggregateClients(
      request.clientIds,
      (client, entry) => ({
        workspaces: entry.engine.listWorkspaces(),
        records:
          client.kind === 'hermes' ? [...entry.handle.domain.table('memories').entries()] : [],
      }),
    )
    const seen = new Set<string>()
    const merged = new Map<string, WorkspaceSummary>()
    const byClient: AggregateWorkspaceItem[] = []
    for (const {
      client,
      value: { workspaces, records },
    } of results) {
      const duplicateCounts = new Map<string, number>()
      for (const [, record] of records) {
        if (record.scope.kind === 'workspace' && !firstSharedOccurrence(seen, client, record)) {
          const key = normalizeWorkspaceKey(record.scope.key || record.scope.root)
          duplicateCounts.set(key, (duplicateCounts.get(key) ?? 0) + 1)
        }
      }
      for (const workspace of workspaces) {
        byClient.push({ ...workspace, clientId: client.id, clientName: client.name })
        const memoryCount = workspace.memoryCount - (duplicateCounts.get(workspace.key) ?? 0)
        const existing = merged.get(workspace.key)
        if (existing === undefined) {
          merged.set(workspace.key, { ...workspace, memoryCount })
        } else {
          existing.memoryCount += memoryCount
          if (workspace.updatedAt.localeCompare(existing.updatedAt) > 0) {
            existing.updatedAt = workspace.updatedAt
            if (workspace.root !== '') existing.root = workspace.root
          }
        }
      }
    }
    const items = [...merged.values()].sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.key.localeCompare(right.key),
    )
    return { items, byClient, skippedClients }
  }

  /**
   * Read-only federated search across all enabled healthy clients, skipping
   * missing/corrupted/unreadable stores with diagnostic reporting.
   */
  async aggregateSearch(request: AggregateSearchRequest = {}): Promise<AggregateSearchResult> {
    const limit = Math.max(1, Math.floor(request.limit ?? DEFAULT_AGGREGATE_LIMIT))
    const offset = Math.max(0, Math.floor(request.offset ?? 0))
    const { results, skippedClients } = await this.readAggregateClients(
      request.clientIds,
      (_client, entry) =>
        entry.engine.searchManagement({
          ...(request.query !== undefined ? { query: request.query } : {}),
          ...(request.workspaceKey !== undefined ? { workspaceKey: request.workspaceKey } : {}),
          ...(request.types !== undefined ? { types: request.types } : {}),
          ...(request.statuses !== undefined ? { statuses: request.statuses } : {}),
          limit: Number.MAX_SAFE_INTEGER,
          offset: 0,
        }).items,
    )
    const seen = new Set<string>()
    const allHits: AggregateSearchItem[] = []
    for (const { client, value } of results) {
      const writable = this.writeGuard.isClientWritable(client.dshProtected)
      for (const hit of value) {
        if (!firstSharedOccurrence(seen, client, hit.record)) continue
        allHits.push({
          clientId: client.id,
          clientName: client.name,
          clientKind: client.kind,
          writable,
          record: hit.record,
          score: hit.score,
          normalizedScore: hit.normalizedScore,
          snippet: hit.snippet,
        })
      }
    }
    const hasQuery = (request.query?.trim() ?? '') !== ''

    allHits.sort((left, right) => {
      if (hasQuery) {
        if (right.normalizedScore !== left.normalizedScore) {
          return right.normalizedScore - left.normalizedScore
        }
        if (right.score !== left.score) {
          return right.score - left.score
        }
      }
      const updatedDiff = right.record.updatedAt.localeCompare(left.record.updatedAt)
      if (updatedDiff !== 0) return updatedDiff
      const clientDiff = left.clientId.localeCompare(right.clientId)
      if (clientDiff !== 0) return clientDiff
      return left.record.id.localeCompare(right.record.id)
    })

    const total = allHits.length
    const items = allHits.slice(offset, offset + limit)

    return {
      items,
      total,
      limit,
      offset,
      truncated: offset + limit < total,
      skippedClients,
    }
  }

  private async buildMigrationPayload(
    sourceClientId: string,
    selection: MigrationSourceSelection,
  ): Promise<MemoryExport> {
    const { entry: sourceEntry } = await this.ensureEngine(sourceClientId, 'read')

    if (selection.kind === 'scope') {
      const exported = sourceEntry.engine.export({
        scope: selection.scope,
        ...(selection.includeArchived !== undefined
          ? { includeArchived: selection.includeArchived }
          : {}),
      })
      if (selection.includeEpisodes === false) {
        return { ...exported, episodes: [] }
      }
      return exported
    }

    const uniqueIds = [...new Set(selection.memoryIds)]
    if (uniqueIds.length === 0) {
      throw new OperationError(
        'MEMORY_INVALID_CONTENT',
        'At least one memory id must be selected for record migration.',
      )
    }

    const memories = uniqueIds.map((id) => structuredClone(sourceEntry.engine.view(id).record))
    return {
      format: 'memloom',
      version: 1,
      exportedAt: this.now().toISOString(),
      scope: 'all',
      includeArchived: true,
      memories,
      episodes: [],
    }
  }

  /** Preview workspaces, item counts, and target writability for a client-to-client migration. */
  async previewMigration(request: MigrationPreviewRequest): Promise<MigrationPreviewResult> {
    if (request.sourceClientId === request.targetClientId) {
      throw new OperationError(
        'MEMORY_INVALID_QUERY',
        'Source and target clients must be different for migration.',
      )
    }

    const payload = await this.buildMigrationPayload(request.sourceClientId, request.selection)
    const sourceWorkspaces = collectExportWorkspaces(payload)
    const suggestedMapping: WorkspaceMapping = {}
    for (const ws of sourceWorkspaces) {
      suggestedMapping[ws.key] = { key: ws.key, root: ws.root }
    }

    const targetClient = this.requireClient(request.targetClientId)
    const targetWritable =
      this.writeGuard.isClientWritable(targetClient.dshProtected) &&
      targetClient.health !== 'corrupted' &&
      targetClient.health !== 'unreadable' &&
      (targetClient.health !== 'missing' || targetClient.allowInitializeWhenMissing)

    let targetWorkspaces: WorkspaceSummary[] = []
    if (targetClient.health === 'ready') {
      const { entry: targetEntry } = await this.ensureEngine(targetClient.id, 'read')
      targetWorkspaces = targetEntry.engine.listWorkspaces()
    }

    return {
      sourceClientId: request.sourceClientId,
      targetClientId: request.targetClientId,
      targetWritable,
      memoryCount: payload.memories.length,
      episodeCount: payload.episodes.length,
      allowReplace: request.selection.kind === 'scope',
      sourceWorkspaces,
      suggestedMapping,
      targetWorkspaces,
    }
  }

  /**
   * Execute a direct client-to-client migration using read-only source export
   * and write-guarded target import.
   */
  async executeMigration(request: MigrationExecuteRequest): Promise<ImportReport> {
    if (request.sourceClientId === request.targetClientId) {
      throw new OperationError(
        'MEMORY_INVALID_QUERY',
        'Source and target clients must be different for migration.',
      )
    }

    if (request.selection.kind === 'records' && request.mode === 'replace') {
      throw new OperationError(
        'MEMORY_FORBIDDEN',
        'Replace mode is forbidden for individual record migration; only merge mode is allowed.',
      )
    }

    const targetClient = this.requireClient(request.targetClientId)
    if (targetClient.health === 'corrupted' || targetClient.health === 'unreadable') {
      throw new DesktopStoreCorruptError(
        targetClient.id,
        targetClient.storePath,
        targetClient.healthDetail,
      )
    }
    if (targetClient.health === 'missing' && !targetClient.allowInitializeWhenMissing) {
      throw new OperationError(
        'MEMORY_NOT_FOUND',
        `Memory store for "${targetClient.name}" (${targetClient.id}) does not exist at "${targetClient.storePath}".`,
      )
    }
    this.writeGuard.assertClientWritable(targetClient.dshProtected)

    const payload = await this.buildMigrationPayload(request.sourceClientId, request.selection)
    const sourceWorkspaces = collectExportWorkspaces(payload)

    const botMapping: BotMapping = Object.create(null)
    const mapping: WorkspaceMapping = Object.create(null)
    for (const [source, target] of Object.entries(request.mapping)) {
      const from = parseBotScopeKey(source)
      const to = parseBotScopeKey(target.key)
      if (from !== null && to !== null) {
        botMapping[from] = { key: to, name: target.root }
      } else if (!source.startsWith('bot:') && !target.key.startsWith('bot:')) {
        mapping[source] = target
      } else {
        throw new OperationError(
          'MEMORY_FORBIDDEN_SCOPE',
          'Bot and workspace mappings cannot cross scopes.',
        )
      }
    }

    if (request.mode === 'replace') {
      if (request.confirm !== true || request.targetScope === undefined) {
        throw new OperationError(
          'MEMORY_FORBIDDEN',
          'Replace migration requires explicit confirm=true and targetScope.',
        )
      }
      for (const ws of sourceWorkspaces) {
        const mapped = request.mapping[ws.key]
        if (mapped === undefined || mapped.key.trim() === '' || mapped.root.trim() === '') {
          throw new OperationError(
            'MEMORY_FORBIDDEN',
            `Replace migration requires an explicit mapping for every source workspace or bot; missing "${ws.key}".`,
          )
        }
        if (!workspaceTargetWithinScope(mapped.key, request.targetScope)) {
          throw new OperationError(
            'MEMORY_FORBIDDEN',
            `Mapped scope "${mapped.key}" for source "${ws.key}" lies outside targetScope.`,
          )
        }
      }
    }

    return this.import(request.targetClientId, payload, {
      mode: request.mode,
      mapping,
      botMapping,
      ...(request.confirm !== undefined ? { confirm: request.confirm } : {}),
      ...(request.targetScope !== undefined ? { targetScope: request.targetScope } : {}),
    })
  }

  async getSummaryConsentStatus(
    clientId: string,
    route: SummaryRoute,
  ): Promise<SummaryConsentStatus> {
    const client = this.requireClient(clientId)
    assertRouteMatchesClient(client, route)
    const actual = await this.resolveSummaryRoute(client)
    return getConsentStatus(actual, {
      ...(this.consentRoot !== undefined ? { consentRoot: this.consentRoot } : {}),
    })
  }

  async setSummaryConsent(
    clientId: string,
    route: SummaryRoute,
    enabled: boolean,
  ): Promise<SummaryConsentStatus> {
    const client = this.requireClient(clientId)
    assertRouteMatchesClient(client, route)
    const consentOptions = {
      actor: 'desktop-local-ui',
      ...(this.consentRoot !== undefined ? { consentRoot: this.consentRoot } : {}),
      now: this.now,
    }
    const actual = await this.resolveSummaryRoute(client)
    if (
      enabled &&
      (!actual.destination ||
        route.provider !== actual.provider ||
        route.model !== actual.model ||
        route.destination !== actual.destination)
    ) {
      throw new SummaryConsentError(
        'UNVERIFIABLE_ROUTE',
        'Saved local model route does not match the requested destination.',
      )
    }
    await setConsent(actual, enabled, consentOptions)
    return getConsentStatus(actual, {
      ...(this.consentRoot !== undefined ? { consentRoot: this.consentRoot } : {}),
    })
  }

  /** Close all cached store handles and release in-memory state. */
  async closeAll(): Promise<void> {
    this.summaryAbort.abort()
    const inflight = [...this.opening.values()]
    if (inflight.length > 0) {
      await Promise.allSettled(inflight)
    }
    const entries = [...this.engines.values()]
    this.engines.clear()
    this.configStores.clear()
    await Promise.all(entries.map((entry) => entry.handle.close().catch(() => {})))
  }
}
