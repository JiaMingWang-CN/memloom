/**
 * Per-conversation session state store under `${PLUGIN_DATA}/sessions/`.
 *
 * Persists lightweight index folding state, capture turn/assistant summary,
 * and workspace anchor metadata across short-lived AGY Hook processes.
 * @module memloom/agy/session-state
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { normalizeWorkspaceKey } from '../core/workspace.ts'
import type { MemoryIndexSource } from '../shared/types.ts'
import { readFileWithRetry, sha256Hex, writeFileAtomic } from './storage.ts'
import { parseTurnWindow, type TurnWindow } from './turn-window.ts'

const DEFAULT_RECENT_WORKSPACE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const DEFAULT_EXPIRE_DAYS = 30
const MS_PER_DAY = 24 * 60 * 60 * 1000
const DEFAULT_LOCK_TIMEOUT_MS = 5000
const DEFAULT_STALE_LOCK_MS = 30_000
const UNLINK_MAX_ATTEMPTS = 5
const UNLINK_RETRY_BASE_MS = 20
const UNLINK_RETRY_STEP_MS = 7

/** Logical index delivery group tracked independently inside session state. */
export type DeliveryGroup = 'workspace' | 'static' | 'supplemental'

/** Persisted same-epoch storage fault marker preventing repeated invalidations. */
export interface SessionStorageFault {
  epoch: string
  reason: string
  invalidated: boolean
  updatedAt: string
}

/** Unconfirmed delivery metadata recorded before flushing hook output. */
export interface PendingDelivery {
  epoch: string
  nonce: string
  source: MemoryIndexSource
  createdAt: string
  group?: DeliveryGroup
  scopeKey?: string
  workspaceRoot?: string
  clearWorkspaceRoot?: boolean
  turnWindow?: TurnWindow
  requestFingerprint?: string
  requestId?: string
  requestAt?: string
  storageFault?: SessionStorageFault
  clearStorageFault?: boolean
}

interface SessionLockPayload {
  pid: number
  hostname: string
  createdAtMs: number
  token: string
}

const sessionLockContext = new AsyncLocalStorage<Set<string>>()
const inProcessSessionMutexes = new Map<string, Promise<void>>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isTransientWindowsError(error: unknown): boolean {
  return isErrno(error, 'EPERM') || isErrno(error, 'EBUSY')
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (isErrno(err, 'ESRCH')) return false
    if (isErrno(err, 'EPERM')) return true
    return true
  }
}

/** Persisted AGY session anchor, index folding, and turn capture state. */
export interface AgySessionState {
  conversationId: string
  workspaceRoot?: string
  scopeKey?: string
  indexSources: MemoryIndexSource[]
  staticIndexSources?: MemoryIndexSource[]
  supplementalIndexSources?: MemoryIndexSource[]
  pendingDelivery?: PendingDelivery
  captureTurn: number
  previousAssistantText?: string
  pendingAutoDreamCheck?: boolean
  lastAutoDreamPromptAt?: string
  lastStopAt?: string
  turnWindow?: TurnWindow
  lastRequestFingerprint?: string
  lastRequestId?: string
  lastRequestAt?: string
  lastRequestStopped?: boolean
  storageFault?: SessionStorageFault
  lastQueryTimeoutAt?: string
  updatedAt: string
}

/** Per-domain autoDream reminder state persisted independently of sessions. */
export interface AgyDreamReminderState {
  scopeKey: string
  pendingCheck: boolean
  lastPromptAt?: string
  updatedAt: string
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

function sanitizeConversationId(conversationId: string): string {
  if (/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) {
    return conversationId
  }
  const encoded = encodeURIComponent(conversationId).replace(/\./g, '%2E')
  if (encoded.length > 0 && encoded.length <= 128) {
    return encoded
  }
  return Buffer.from(conversationId, 'utf8').toString('base64url').slice(0, 128)
}

function parseSessionState(raw: unknown): AgySessionState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.conversationId !== 'string' ||
    obj.conversationId.length === 0 ||
    !Array.isArray(obj.indexSources) ||
    typeof obj.captureTurn !== 'number' ||
    !Number.isInteger(obj.captureTurn) ||
    obj.captureTurn < 0 ||
    typeof obj.updatedAt !== 'string' ||
    Number.isNaN(Date.parse(obj.updatedAt))
  ) {
    return undefined
  }

  let pendingDelivery: PendingDelivery | undefined
  if (
    obj.pendingDelivery !== null &&
    typeof obj.pendingDelivery === 'object' &&
    !Array.isArray(obj.pendingDelivery)
  ) {
    const rawPending = obj.pendingDelivery as Record<string, unknown>
    if (
      typeof rawPending.epoch === 'string' &&
      typeof rawPending.nonce === 'string' &&
      rawPending.source !== null &&
      typeof rawPending.source === 'object' &&
      !Array.isArray(rawPending.source) &&
      typeof rawPending.createdAt === 'string' &&
      !Number.isNaN(Date.parse(rawPending.createdAt))
    ) {
      const rawGroup = rawPending.group
      const group: DeliveryGroup | undefined =
        rawGroup === 'workspace' || rawGroup === 'static' || rawGroup === 'supplemental'
          ? rawGroup
          : undefined
      const pendingTurnWindow = parseTurnWindow(rawPending.turnWindow)
      const pendingFault = parseStorageFault(rawPending.storageFault)
      pendingDelivery = {
        epoch: rawPending.epoch,
        nonce: rawPending.nonce,
        source: rawPending.source as MemoryIndexSource,
        createdAt: rawPending.createdAt,
        ...(group !== undefined ? { group } : {}),
        ...(typeof rawPending.scopeKey === 'string' ? { scopeKey: rawPending.scopeKey } : {}),
        ...(typeof rawPending.workspaceRoot === 'string'
          ? { workspaceRoot: rawPending.workspaceRoot }
          : {}),
        ...(rawPending.clearWorkspaceRoot === true ? { clearWorkspaceRoot: true } : {}),
        ...(pendingTurnWindow !== undefined ? { turnWindow: pendingTurnWindow } : {}),
        ...(typeof rawPending.requestFingerprint === 'string'
          ? { requestFingerprint: rawPending.requestFingerprint }
          : {}),
        ...(typeof rawPending.requestId === 'string' ? { requestId: rawPending.requestId } : {}),
        ...(typeof rawPending.requestAt === 'string' &&
        !Number.isNaN(Date.parse(rawPending.requestAt))
          ? { requestAt: rawPending.requestAt }
          : {}),
        ...(pendingFault !== undefined ? { storageFault: pendingFault } : {}),
        ...(rawPending.clearStorageFault === true ? { clearStorageFault: true } : {}),
      }
    }
  }

  const turnWindow = parseTurnWindow(obj.turnWindow)
  const storageFault = parseStorageFault(obj.storageFault)

  return {
    conversationId: obj.conversationId,
    indexSources: obj.indexSources as MemoryIndexSource[],
    ...(Array.isArray(obj.staticIndexSources)
      ? { staticIndexSources: obj.staticIndexSources as MemoryIndexSource[] }
      : {}),
    ...(Array.isArray(obj.supplementalIndexSources)
      ? { supplementalIndexSources: obj.supplementalIndexSources as MemoryIndexSource[] }
      : {}),
    ...(pendingDelivery !== undefined ? { pendingDelivery } : {}),
    captureTurn: obj.captureTurn,
    updatedAt: obj.updatedAt,
    ...(typeof obj.workspaceRoot === 'string' ? { workspaceRoot: obj.workspaceRoot } : {}),
    ...(typeof obj.scopeKey === 'string' ? { scopeKey: obj.scopeKey } : {}),
    ...(typeof obj.previousAssistantText === 'string'
      ? { previousAssistantText: obj.previousAssistantText }
      : {}),
    ...(typeof obj.pendingAutoDreamCheck === 'boolean'
      ? { pendingAutoDreamCheck: obj.pendingAutoDreamCheck }
      : {}),
    ...(typeof obj.lastAutoDreamPromptAt === 'string' &&
    !Number.isNaN(Date.parse(obj.lastAutoDreamPromptAt))
      ? { lastAutoDreamPromptAt: obj.lastAutoDreamPromptAt }
      : {}),
    ...(typeof obj.lastStopAt === 'string' && !Number.isNaN(Date.parse(obj.lastStopAt))
      ? { lastStopAt: obj.lastStopAt }
      : {}),
    ...(turnWindow !== undefined ? { turnWindow } : {}),
    ...(typeof obj.lastRequestFingerprint === 'string'
      ? { lastRequestFingerprint: obj.lastRequestFingerprint }
      : {}),
    ...(typeof obj.lastRequestId === 'string' ? { lastRequestId: obj.lastRequestId } : {}),
    ...(typeof obj.lastRequestAt === 'string' && !Number.isNaN(Date.parse(obj.lastRequestAt))
      ? { lastRequestAt: obj.lastRequestAt }
      : {}),
    ...(typeof obj.lastRequestStopped === 'boolean'
      ? { lastRequestStopped: obj.lastRequestStopped }
      : {}),
    ...(storageFault !== undefined ? { storageFault } : {}),
    ...(typeof obj.lastQueryTimeoutAt === 'string' &&
    !Number.isNaN(Date.parse(obj.lastQueryTimeoutAt))
      ? { lastQueryTimeoutAt: obj.lastQueryTimeoutAt }
      : {}),
  }
}

function parseStorageFault(raw: unknown): SessionStorageFault | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.epoch !== 'string' ||
    typeof obj.reason !== 'string' ||
    typeof obj.invalidated !== 'boolean' ||
    typeof obj.updatedAt !== 'string' ||
    Number.isNaN(Date.parse(obj.updatedAt))
  ) {
    return undefined
  }
  return {
    epoch: obj.epoch,
    reason: obj.reason,
    invalidated: obj.invalidated,
    updatedAt: obj.updatedAt,
  }
}

function parseDreamReminderState(raw: unknown): AgyDreamReminderState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.scopeKey !== 'string' ||
    typeof obj.pendingCheck !== 'boolean' ||
    typeof obj.updatedAt !== 'string' ||
    Number.isNaN(Date.parse(obj.updatedAt))
  ) {
    return undefined
  }
  return {
    scopeKey: obj.scopeKey,
    pendingCheck: obj.pendingCheck,
    ...(typeof obj.lastPromptAt === 'string' && !Number.isNaN(Date.parse(obj.lastPromptAt))
      ? { lastPromptAt: obj.lastPromptAt }
      : {}),
    updatedAt: obj.updatedAt,
  }
}

/** Manages `${PLUGIN_DATA}/sessions/<conversationId>.json` cache files. */
export class AgySessionStateStore {
  private readonly sessionsDir: string

  constructor(sessionsDir: string) {
    this.sessionsDir = path.resolve(sessionsDir)
  }

  private filePathFor(conversationId: string): string {
    return path.join(this.sessionsDir, `${sanitizeConversationId(conversationId)}.json`)
  }

  private lockPathFor(conversationId: string): string {
    return path.join(this.sessionsDir, `.${sanitizeConversationId(conversationId)}.lock`)
  }

  /**
   * Execute `fn` under a per-conversation cross-process mutex.
   *
   * Shares in-process serialization across store instances and supports safe
   * re-entrancy within the same async execution context. Never nest with the
   * memory store lock.
   */
  async withLock<T>(
    conversationId: string,
    fn: () => Promise<T>,
    options?: { lockTimeoutMs?: number; staleLockMs?: number },
  ): Promise<T> {
    const lockPath = path.resolve(this.lockPathFor(conversationId))
    const held = sessionLockContext.getStore()
    if (held?.has(lockPath)) {
      return await fn()
    }

    const prev = inProcessSessionMutexes.get(lockPath) ?? Promise.resolve()
    let releaseInProcess!: () => void
    const currentPromise = new Promise<void>((resolve) => {
      releaseInProcess = resolve
    })
    inProcessSessionMutexes.set(lockPath, currentPromise)
    await prev

    const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
    const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS

    try {
      const token = await this.acquireSessionLock(lockPath, lockTimeoutMs, staleLockMs)
      try {
        const nextHeld = new Set(held)
        nextHeld.add(lockPath)
        return await sessionLockContext.run(nextHeld, fn)
      } finally {
        await this.releaseSessionLock(lockPath, token)
      }
    } finally {
      releaseInProcess()
      if (inProcessSessionMutexes.get(lockPath) === currentPromise) {
        inProcessSessionMutexes.delete(lockPath)
      }
    }
  }

  /**
   * Read-modify-write one conversation's state under its cross-process lock.
   *
   * When `fn` returns `undefined`, no disk write is performed.
   */
  async update(
    conversationId: string,
    fn: (current: AgySessionState | undefined) => AgySessionState | undefined,
    options?: { lockTimeoutMs?: number; staleLockMs?: number },
  ): Promise<AgySessionState | undefined> {
    if (conversationId.trim().length === 0) return undefined
    return await this.withLock(
      conversationId,
      async () => {
        const current = await this.read(conversationId)
        const next = fn(current)
        if (next === undefined) {
          return current
        }
        await this.write(next)
        return next
      },
      options,
    )
  }

  private async acquireSessionLock(
    lockPath: string,
    lockTimeoutMs: number,
    staleLockMs: number,
  ): Promise<string> {
    await fs.mkdir(path.dirname(lockPath), { recursive: true })
    const deadlineMs = Date.now() + lockTimeoutMs
    let backoffMs = 10

    while (true) {
      const token = randomUUID()
      const payload: SessionLockPayload = {
        pid: process.pid,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        token,
      }

      try {
        const fh = await fs.open(lockPath, 'wx')
        try {
          await fh.writeFile(JSON.stringify(payload), 'utf8')
        } catch (writeErr) {
          await fh.close().catch(() => {})
          await fs.unlink(lockPath).catch(() => {})
          throw writeErr
        }
        await fh.close()
        return token
      } catch (err) {
        if (!isErrno(err, 'EEXIST') && !isTransientWindowsError(err)) {
          throw err
        }
      }

      const tookOver = await this.tryTakeoverStaleSessionLock(lockPath, staleLockMs)
      if (tookOver) continue

      const remainingMs = deadlineMs - Date.now()
      if (remainingMs <= 0) {
        throw new Error(`Timed out after ${lockTimeoutMs}ms waiting for session lock: ${lockPath}`)
      }

      const jitter = Math.floor(Math.random() * 6)
      await sleep(Math.min(backoffMs + jitter, remainingMs))
      backoffMs = Math.min(backoffMs * 2, 50)
    }
  }

  private async tryTakeoverStaleSessionLock(
    lockPath: string,
    staleLockMs: number,
  ): Promise<boolean> {
    let raw: string
    let stat: Stats | null = null
    try {
      raw = await fs.readFile(lockPath, 'utf8')
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return true
      return false
    }

    const nowMs = Date.now()
    let isStale = false

    try {
      const parsed = JSON.parse(raw) as Partial<SessionLockPayload>
      if (typeof parsed.createdAtMs === 'number' && Number.isFinite(parsed.createdAtMs)) {
        const ageMs = nowMs - parsed.createdAtMs
        if (ageMs > staleLockMs) {
          const deadPid = typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)
          if (deadPid || ageMs > staleLockMs * 4) {
            isStale = true
          }
        }
      }
    } catch {
      stat = await fs.stat(lockPath).catch(() => null)
      if (stat !== null && nowMs - stat.mtimeMs > staleLockMs) {
        isStale = true
      }
    }

    if (!isStale) return false

    const stalePath = `${lockPath}.stale.${randomUUID().slice(0, 8)}`
    try {
      await fs.rename(lockPath, stalePath)
      await fs.unlink(stalePath).catch(() => {})
      return true
    } catch {
      return false
    }
  }

  private async releaseSessionLock(lockPath: string, token: string): Promise<void> {
    try {
      const raw = (await readFileWithRetry(lockPath)).toString('utf8')
      const parsed = JSON.parse(raw) as { token?: unknown }
      if (parsed.token !== token) return
      for (let attempt = 0; attempt < UNLINK_MAX_ATTEMPTS; attempt += 1) {
        try {
          await fs.unlink(lockPath)
          return
        } catch (err) {
          if (!isTransientWindowsError(err) || attempt === UNLINK_MAX_ATTEMPTS - 1) {
            return
          }
          await sleep(UNLINK_RETRY_BASE_MS + attempt * UNLINK_RETRY_STEP_MS)
        }
      }
    } catch {
      // Lock already removed or unreadable; nothing left to release.
    }
  }

  /**
   * Read the cached state for one conversation, or `undefined` if absent/invalid.
   */
  async read(conversationId: string): Promise<AgySessionState | undefined> {
    if (conversationId.trim().length === 0) return undefined
    let raw: Buffer
    try {
      raw = await readFileWithRetry(this.filePathFor(conversationId))
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return undefined
      throw err
    }

    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'))
      return parseSessionState(parsed)
    } catch {
      return undefined
    }
  }

  /**
   * Persist session state atomically.
   */
  async write(state: AgySessionState): Promise<void> {
    const clean: AgySessionState = {
      conversationId: state.conversationId,
      indexSources: state.indexSources,
      ...(state.staticIndexSources !== undefined
        ? { staticIndexSources: state.staticIndexSources }
        : {}),
      ...(state.supplementalIndexSources !== undefined
        ? { supplementalIndexSources: state.supplementalIndexSources }
        : {}),
      ...(state.pendingDelivery !== undefined ? { pendingDelivery: state.pendingDelivery } : {}),
      captureTurn: state.captureTurn,
      updatedAt: state.updatedAt,
      ...(state.workspaceRoot !== undefined ? { workspaceRoot: state.workspaceRoot } : {}),
      ...(state.scopeKey !== undefined ? { scopeKey: state.scopeKey } : {}),
      ...(state.previousAssistantText !== undefined
        ? { previousAssistantText: state.previousAssistantText }
        : {}),
      ...(state.pendingAutoDreamCheck !== undefined
        ? { pendingAutoDreamCheck: state.pendingAutoDreamCheck }
        : {}),
      ...(state.lastAutoDreamPromptAt !== undefined
        ? { lastAutoDreamPromptAt: state.lastAutoDreamPromptAt }
        : {}),
      ...(state.lastStopAt !== undefined ? { lastStopAt: state.lastStopAt } : {}),
      ...(state.turnWindow !== undefined ? { turnWindow: state.turnWindow } : {}),
      ...(state.lastRequestFingerprint !== undefined
        ? { lastRequestFingerprint: state.lastRequestFingerprint }
        : {}),
      ...(state.lastRequestId !== undefined ? { lastRequestId: state.lastRequestId } : {}),
      ...(state.lastRequestAt !== undefined ? { lastRequestAt: state.lastRequestAt } : {}),
      ...(state.lastRequestStopped !== undefined
        ? { lastRequestStopped: state.lastRequestStopped }
        : {}),
      ...(state.storageFault !== undefined ? { storageFault: state.storageFault } : {}),
      ...(state.lastQueryTimeoutAt !== undefined
        ? { lastQueryTimeoutAt: state.lastQueryTimeoutAt }
        : {}),
    }
    await writeFileAtomic(
      this.filePathFor(state.conversationId),
      Buffer.from(JSON.stringify(clean, null, 2), 'utf8'),
    )
  }

  /**
   * Return the active workspace anchor ONLY when strictly 1 unique recent
   * non-empty `workspaceRoot` exists within `maxAgeMs`.
   */
  async findRecentSingleWorkspace(
    maxAgeMs = DEFAULT_RECENT_WORKSPACE_MAX_AGE_MS,
    now: Date = new Date(),
  ): Promise<{ conversationId: string; workspaceRoot: string } | undefined> {
    let entries: string[]
    try {
      entries = await fs.readdir(this.sessionsDir)
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return undefined
      throw err
    }

    const nowMs = now.getTime()
    const byKey = new Map<
      string,
      { conversationId: string; workspaceRoot: string; updatedAtMs: number }
    >()

    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      let state: AgySessionState | undefined
      try {
        const raw = await readFileWithRetry(path.join(this.sessionsDir, entry))
        state = parseSessionState(JSON.parse(raw.toString('utf8')))
      } catch {
        continue
      }
      if (state === undefined || state.workspaceRoot === undefined) continue
      const trimmedRoot = state.workspaceRoot.trim()
      if (trimmedRoot.length === 0) continue

      const updatedAtMs = Date.parse(state.updatedAt)
      if (Number.isNaN(updatedAtMs) || nowMs - updatedAtMs > maxAgeMs) continue

      const key = normalizeWorkspaceKey(trimmedRoot)
      const prev = byKey.get(key)
      if (prev === undefined || updatedAtMs > prev.updatedAtMs) {
        byKey.set(key, {
          conversationId: state.conversationId,
          workspaceRoot: trimmedRoot,
          updatedAtMs,
        })
      }
    }

    if (byKey.size !== 1) return undefined
    const only = [...byKey.values()][0]!
    return {
      conversationId: only.conversationId,
      workspaceRoot: only.workspaceRoot,
    }
  }

  /**
   * Delete session cache files older than `maxAgeDays`.
   * @returns Number of expired session files deleted.
   */
  async pruneExpired(maxAgeDays = DEFAULT_EXPIRE_DAYS, now: Date = new Date()): Promise<number> {
    let entries: string[]
    try {
      entries = await fs.readdir(this.sessionsDir)
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return 0
      throw err
    }

    const maxAgeMs = maxAgeDays * MS_PER_DAY
    const nowMs = now.getTime()
    let pruned = 0

    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      const fullPath = path.join(this.sessionsDir, entry)
      let timestampMs: number | undefined

      try {
        const raw = await readFileWithRetry(fullPath)
        const state = parseSessionState(JSON.parse(raw.toString('utf8')))
        if (state !== undefined) {
          timestampMs = Date.parse(state.updatedAt)
        }
      } catch {
        // Fall back to file mtime below.
      }

      if (timestampMs === undefined || Number.isNaN(timestampMs)) {
        const stat = await fs.stat(fullPath).catch(() => null)
        if (stat === null) continue
        timestampMs = stat.mtimeMs
      }

      if (nowMs - timestampMs > maxAgeMs) {
        try {
          await fs.unlink(fullPath)
          pruned += 1
        } catch {
          // Ignore concurrent deletion.
        }
      }
    }

    return pruned
  }
}

/**
 * Manages per-domain autoDream reminder state files under
 * `${PLUGIN_DATA}/dream-reminders/<hash>.json`.
 *
 * Uses its own cross-process lock file keyed by `scopeKey`, never nesting with
 * the memory store lock or per-session locks.
 */
export class AgyDreamReminderStore {
  private readonly dir: string

  constructor(dir: string) {
    this.dir = path.resolve(dir)
  }

  private fileKey(scopeKey: string): string {
    return sha256Hex(Buffer.from(scopeKey, 'utf8')).slice(0, 32)
  }

  private filePathFor(scopeKey: string): string {
    return path.join(this.dir, `${this.fileKey(scopeKey)}.json`)
  }

  private lockPathFor(scopeKey: string): string {
    return path.join(this.dir, `.${this.fileKey(scopeKey)}.lock`)
  }

  async read(scopeKey: string): Promise<AgyDreamReminderState | undefined> {
    if (scopeKey.trim().length === 0) return undefined
    let raw: Buffer
    try {
      raw = await readFileWithRetry(this.filePathFor(scopeKey))
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return undefined
      throw err
    }
    try {
      return parseDreamReminderState(JSON.parse(raw.toString('utf8')))
    } catch {
      return undefined
    }
  }

  async update(
    scopeKey: string,
    fn: (current: AgyDreamReminderState | undefined) => AgyDreamReminderState | undefined,
    options?: { lockTimeoutMs?: number; staleLockMs?: number },
  ): Promise<AgyDreamReminderState | undefined> {
    if (scopeKey.trim().length === 0) return undefined
    const lockPath = path.resolve(this.lockPathFor(scopeKey))
    const held = sessionLockContext.getStore()
    if (held?.has(lockPath)) {
      const current = await this.read(scopeKey)
      const next = fn(current)
      if (next === undefined) return current
      await this.write(next)
      return next
    }

    const prev = inProcessSessionMutexes.get(lockPath) ?? Promise.resolve()
    let releaseInProcess!: () => void
    const currentPromise = new Promise<void>((resolve) => {
      releaseInProcess = resolve
    })
    inProcessSessionMutexes.set(lockPath, currentPromise)
    await prev

    const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
    const staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS

    try {
      const sessionHelper = new AgySessionStateStore(this.dir)
      const token = await sessionHelper['acquireSessionLock'](lockPath, lockTimeoutMs, staleLockMs)
      try {
        const nextHeld = new Set(held)
        nextHeld.add(lockPath)
        return await sessionLockContext.run(nextHeld, async () => {
          const current = await this.read(scopeKey)
          const next = fn(current)
          if (next === undefined) return current
          await this.write(next)
          return next
        })
      } finally {
        await sessionHelper['releaseSessionLock'](lockPath, token)
      }
    } finally {
      releaseInProcess()
      if (inProcessSessionMutexes.get(lockPath) === currentPromise) {
        inProcessSessionMutexes.delete(lockPath)
      }
    }
  }

  private async write(state: AgyDreamReminderState): Promise<void> {
    const clean: AgyDreamReminderState = {
      scopeKey: state.scopeKey,
      pendingCheck: state.pendingCheck,
      ...(state.lastPromptAt !== undefined ? { lastPromptAt: state.lastPromptAt } : {}),
      updatedAt: state.updatedAt,
    }
    await writeFileAtomic(
      this.filePathFor(state.scopeKey),
      Buffer.from(JSON.stringify(clean, null, 2), 'utf8'),
    )
  }
}
