/**
 * Discardable, revision-bound derived summary cache.
 *
 * Stored completely outside the strict `MemoryRecord`, `DreamRun`, audit and
 * exchange schemas so deleting or corrupting the cache always falls back safely
 * to local extraction without migrating or mutating user-owned records.
 *
 * Layout under `<root>/summary-cache/<sha256(scope)>/`:
 * - `epoch.json`: per-scope generation epoch rotated on whole-scope invalidation
 * - `entries/<sha256(id)>/<sha256(domain)>.json`: atomic per-record entry
 * @module memloom/shared/summary-cache
 */
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { invalidateOutcome } from './dream-outcomes.ts'
import { clearHealthCache } from './health-cache.ts'
import type { MemoryRecord, MemoryScope } from './types.ts'

/** Current summary extraction/validation rules version. */
export const SUMMARY_RULES_VERSION = 2

/** Subdirectory holding the discardable derived summary cache. */
export const SUMMARY_CACHE_DIRNAME = 'summary-cache'

/** Default epoch returned when a scope has never been invalidated. */
export const DEFAULT_SUMMARY_EPOCH = '0'

/** Exact composite cache key required by Spec §5.2. */
export type SummaryKey = {
  domain: string
  scope: string
  id: string
  revision: number
  hash: string
  rules: number
  epoch: string
}

interface EpochRecord {
  epoch: string
  updatedAt: string
}

interface SummaryCacheEntry extends SummaryKey {
  text: string
  updatedAt: string
}

const WINDOWS_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function scopeDirFor(root: string, scope: string): string {
  return path.join(path.resolve(root), SUMMARY_CACHE_DIRNAME, sha256(scope))
}

function epochPathFor(root: string, scope: string): string {
  return path.join(scopeDirFor(root, scope), 'epoch.json')
}

function idDirFor(root: string, scope: string, id: string): string {
  return path.join(scopeDirFor(root, scope), 'entries', sha256(id))
}

function entryPathFor(root: string, key: SummaryKey): string {
  return path.join(idDirFor(root, key.scope, key.id), `${sha256(key.domain)}.json`)
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function writeJsonAtomic(target: string, payload: unknown): Promise<void> {
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const tempPath = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
  )
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  await fs.writeFile(tempPath, bytes)
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.rename(tempPath, target)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === undefined || !WINDOWS_TRANSIENT_CODES.has(code) || attempt === 3) {
        break
      }
      await sleep(15 * (attempt + 1))
    }
  }
  await fs.unlink(tempPath).catch(() => undefined)
  throw lastError
}

async function readJsonSafe<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined
    }
    return parsed as T
  } catch {
    return undefined
  }
}

/**
 * Read the current persisted epoch for one scope without writing to disk.
 * Returns {@link DEFAULT_SUMMARY_EPOCH} when no epoch marker exists yet.
 */
export async function readSummaryEpoch(root: string, scope: string): Promise<string> {
  const record = await readJsonSafe<EpochRecord>(epochPathFor(root, scope))
  if (record === undefined || typeof record.epoch !== 'string' || record.epoch.length === 0) {
    return DEFAULT_SUMMARY_EPOCH
  }
  return record.epoch
}

function matchesKey(entry: SummaryCacheEntry, key: SummaryKey): boolean {
  return (
    entry.domain === key.domain &&
    entry.scope === key.scope &&
    entry.id === key.id &&
    entry.revision === key.revision &&
    entry.hash === key.hash &&
    entry.rules === key.rules &&
    entry.epoch === key.epoch
  )
}

/**
 * Read a cached derived summary if and only if every key field and the current
 * scope epoch match exactly. Missing, stale, or corrupt cache data yields `undefined`.
 */
export async function readSummary(root: string, key: SummaryKey): Promise<string | undefined> {
  const currentEpoch = await readSummaryEpoch(root, key.scope)
  if (currentEpoch !== DEFAULT_SUMMARY_EPOCH && key.epoch !== currentEpoch) {
    return undefined
  }
  const entry = await readJsonSafe<SummaryCacheEntry>(entryPathFor(root, key))
  if (entry === undefined) return undefined
  if (!matchesKey(entry, key)) return undefined
  if (typeof entry.text !== 'string' || entry.text.trim().length === 0) return undefined
  return entry.text
}

/**
 * Atomically store a derived summary bound to `key`.
 *
 * Returns `true` when the entry was persisted, or `false` when silently discarded
 * because `text` is empty, the scope epoch rotated, a newer revision already
 * exists, or the disk rejected the write (`EROFS`/`EACCES`/`EPERM`).
 */
export async function putSummary(root: string, key: SummaryKey, text: string): Promise<boolean> {
  const cleaned = text.trim()
  if (cleaned.length === 0) return false

  const currentEpoch = await readSummaryEpoch(root, key.scope)
  if (currentEpoch !== DEFAULT_SUMMARY_EPOCH && key.epoch !== currentEpoch) {
    return false
  }

  const target = entryPathFor(root, key)
  const existing = await readJsonSafe<SummaryCacheEntry>(target)
  if (
    existing !== undefined &&
    existing.domain === key.domain &&
    existing.scope === key.scope &&
    existing.id === key.id &&
    existing.epoch === key.epoch &&
    typeof existing.revision === 'number' &&
    existing.revision > key.revision
  ) {
    return false
  }

  const payload: SummaryCacheEntry = {
    domain: key.domain,
    scope: key.scope,
    id: key.id,
    revision: key.revision,
    hash: key.hash,
    rules: key.rules,
    epoch: key.epoch,
    text: cleaned,
    updatedAt: new Date().toISOString(),
  }
  try {
    await writeJsonAtomic(target, payload)
    return true
  } catch (error) {
    // Discardable cache writes must degrade gracefully on read-only or busy disks.
    if (isErrno(error, 'EROFS') || isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) {
      return false
    }
    throw error
  }
}

/**
 * Invalidate cached summaries for one scope.
 *
 * - When `ids` is provided, removes cached entries for those record ids across domains.
 * - When `ids` is omitted, rotates the scope epoch atomically first (immediately
 *   invalidating all prior entries and rejecting any late in-flight writers) and
 *   then best-effort deletes the scope's `entries/` directory.
 */
export async function invalidateSummaries(
  root: string,
  scope: string,
  ids?: readonly string[],
): Promise<void> {
  if (ids === undefined) await clearScopeDiagnostics(root, scope)
  if (ids !== undefined) {
    for (const id of ids) {
      if (id.length === 0) continue
      await fs
        .rm(idDirFor(root, scope, id), { recursive: true, force: true })
        .catch(() => undefined)
    }
    return
  }

  const nextEpoch = randomUUID()
  const epochRecord: EpochRecord = {
    epoch: nextEpoch,
    updatedAt: new Date().toISOString(),
  }
  try {
    await writeJsonAtomic(epochPathFor(root, scope), epochRecord)
  } catch (error) {
    if (isErrno(error, 'EROFS') || isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) {
      return
    }
    throw error
  }
  await fs
    .rm(path.join(scopeDirFor(root, scope), 'entries'), { recursive: true, force: true })
    .catch(() => undefined)
}

export async function clearScopeDiagnostics(root: string, scope: string): Promise<void> {
  await Promise.all([
    clearHealthCache(root, scope === 'global' || scope.startsWith('bot:') ? scope : 'ws:' + scope),
    invalidateOutcome(root, scope),
  ])
}

/** Canonical summary-cache scope key derived from a {@link MemoryScope}. */
export function summaryScopeKey(scope: MemoryScope): string {
  if (scope.kind === 'global') return 'global'
  if (scope.kind === 'bot') return `bot:${scope.key}`
  return scope.key
}

/** Minimal candidate shape emitted by `MemoryEngine` / `MemoryDreamer` on Dream commit. */
export interface SummaryCandidateInput {
  readonly scope: string
  readonly id: string
  readonly revision: number
  readonly hash: string
  readonly text: string
}

/**
 * Best-effort persist validated Dream summary candidates into the discardable cache.
 * Never throws; failed or stale candidates are silently dropped.
 */
export async function saveSummaryCandidates(
  root: string,
  domain: string,
  candidates: readonly SummaryCandidateInput[],
): Promise<void> {
  for (const candidate of candidates) {
    try {
      const epoch = await readSummaryEpoch(root, candidate.scope)
      await putSummary(
        root,
        {
          domain,
          scope: candidate.scope,
          id: candidate.id,
          revision: candidate.revision,
          hash: candidate.hash,
          rules: SUMMARY_RULES_VERSION,
          epoch,
        },
        candidate.text,
      )
    } catch {
      // Discardable cache writes must never disrupt Dream commits.
    }
  }
}

// Approval increments the revision even when the proposal text is unchanged.
// Call under the same write lock as review. Never promote an edited proposal.
export async function reconcileReviewedSummary(
  root: string,
  domain: string,
  before: MemoryRecord | undefined,
  after: MemoryRecord,
): Promise<void> {
  const scope = summaryScopeKey(after.scope)
  const unchanged =
    before?.status === 'pending' &&
    after.status === 'active' &&
    before.id === after.id &&
    before.title === after.title &&
    before.body === after.body &&
    before.type === after.type &&
    summaryScopeKey(before.scope) === scope
  const text = unchanged
    ? (await loadSummarySnapshot(root, domain, [before])).get(after.id)
    : undefined
  await invalidateSummariesSafe(root, scope, [after.id])
  if (text)
    await saveSummaryCandidates(root, domain, [
      { scope, id: after.id, revision: after.contentRevision, hash: after.contentHash, text },
    ])
}

/** Best-effort wrapper around {@link invalidateSummaries} that never throws. */
export async function invalidateSummariesSafe(
  root: string,
  scope: string,
  ids?: readonly string[],
): Promise<void> {
  try {
    await invalidateSummaries(root, scope, ids)
  } catch {
    // Discardable cache invalidation must never disrupt primary mutations.
  }
}

/**
 * Invalidate all scopes matching an export scope selector (`'all'`, `'global'`,
 * `{ botKey }`, or `{ workspaceKey }`).
 */
export async function invalidateExportScopeSummaries(
  root: string,
  scope: 'all' | 'global' | { botKey: string } | { workspaceKey: string },
  allScopeKeys?: readonly string[],
): Promise<void> {
  if (scope === 'global') {
    await invalidateSummariesSafe(root, 'global')
    return
  }
  if (scope === 'all') {
    const keys = new Set<string>(['global', ...(allScopeKeys ?? [])])
    for (const key of keys) {
      await invalidateSummariesSafe(root, key)
    }
    return
  }
  if ('botKey' in scope) {
    await invalidateSummariesSafe(root, `bot:${scope.botKey}`)
    return
  }
  await invalidateSummariesSafe(root, scope.workspaceKey)
}

/**
 * Load a read-only `id -> summaryText` snapshot for the given active records.
 * Missing, stale, or corrupt entries are silently omitted so indexing falls back
 * to local extraction.
 */
export async function loadSummarySnapshot(
  root: string,
  domain: string,
  records: readonly {
    id: string
    scope: MemoryScope
    contentRevision: number
    contentHash: string
  }[],
): Promise<ReadonlyMap<string, string>> {
  const result = new Map<string, string>()
  // A scope usually has far fewer cached summaries than active memories.
  // One directory listing avoids thousands of failed opens on a cold profile.
  const groups = new Map<string, (typeof records)[number][]>()
  for (const record of records) {
    const scope = summaryScopeKey(record.scope)
    const group = groups.get(scope)
    if (group) group.push(record)
    else groups.set(scope, [record])
  }
  for (const [scope, group] of groups) {
    const entries = path.join(scopeDirFor(root, scope), 'entries')
    const epoch = await readSummaryEpoch(root, scope)
    const names = new Set(await fs.readdir(entries).catch(() => []))
    if (!names.size) continue
    const candidates = group.filter((record) => names.has(sha256(record.id)))
    // Bound I/O even if the whole library has model-generated summaries.
    const loaded = new Map<string, string>()
    for (let start = 0; start < candidates.length; start += 12) {
      await Promise.all(
        candidates.slice(start, start + 12).map(async (record) => {
          const key: SummaryKey = {
            domain,
            scope,
            id: record.id,
            revision: record.contentRevision,
            hash: record.contentHash,
            rules: SUMMARY_RULES_VERSION,
            epoch,
          }
          const entry = await readJsonSafe<SummaryCacheEntry>(entryPathFor(root, key))
          if (
            entry &&
            matchesKey(entry, key) &&
            typeof entry.text === 'string' &&
            entry.text.trim()
          ) {
            loaded.set(record.id, entry.text)
          }
        }),
      )
    }
    if (epoch !== (await readSummaryEpoch(root, scope))) continue
    for (const [id, text] of loaded) result.set(id, text)
  }
  return result
}
