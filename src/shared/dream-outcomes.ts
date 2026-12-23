/**
 * Discardable per-domain consolidation outcome cache.
 *
 * Stored completely outside the strict `MemoryRecord`, `DreamRun`, audit and
 * exchange schemas so deleting or corrupting this directory simply reports the
 * breakdown as unknown (`undefined`) without migrating user data or affecting
 * authoritative cooldowns / eligibility.
 *
 * Layout under `<root>/dream-outcomes/<sha256(scope)>/latest.json`:
 * - Only the latest run id and necessary integer/boolean counts are retained.
 * - Never stores memory bodies, prompts, or credentials.
 * @module memloom/shared/dream-outcomes
 */
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'

/** Subdirectory holding the discardable consolidation outcome cache. */
export const DREAM_OUTCOME_CACHE_DIRNAME = 'dream-outcomes'

/** Structured outcome breakdown for one completed Dream or Organize run. */
export type Outcome = {
  created: number
  updated: number
  duplicates: number
  unused: number
  empty: boolean
  pending: number
  activated: number
}

interface StoredOutcomeRecord {
  scope: string
  runId: string
  outcome: Outcome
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
  return path.join(path.resolve(root), DREAM_OUTCOME_CACHE_DIRNAME, sha256(scope))
}

function latestPathFor(root: string, scope: string): string {
  return path.join(scopeDirFor(root, scope), 'latest.json')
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

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isValidOutcome(value: unknown): value is Outcome {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return (
    isNonNegativeInt(candidate.created) &&
    isNonNegativeInt(candidate.updated) &&
    isNonNegativeInt(candidate.duplicates) &&
    isNonNegativeInt(candidate.unused) &&
    typeof candidate.empty === 'boolean' &&
    isNonNegativeInt(candidate.pending) &&
    isNonNegativeInt(candidate.activated)
  )
}

/**
 * Read the cached consolidation outcome for the given `(scope, runId)`.
 *
 * Returns `undefined` when the cache is missing, corrupted, belongs to a
 * different scope/run id, or fails shape validation.
 */
export async function readOutcome(
  root: string,
  scope: string,
  runId: string,
): Promise<Outcome | undefined> {
  if (scope.length === 0 || runId.length === 0) return undefined
  let parsed: unknown
  try {
    const raw = await fs.readFile(latestPathFor(root, scope), 'utf8')
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined
  }
  const entry = parsed as Partial<StoredOutcomeRecord>
  if (entry.scope !== scope || entry.runId !== runId) return undefined
  if (!isValidOutcome(entry.outcome)) return undefined
  return {
    created: entry.outcome.created,
    updated: entry.outcome.updated,
    duplicates: entry.outcome.duplicates,
    unused: entry.outcome.unused,
    empty: entry.outcome.empty,
    pending: entry.outcome.pending,
    activated: entry.outcome.activated,
  }
}

/**
 * Atomically persist the latest consolidation outcome breakdown for one domain scope.
 *
 * Intended to be called strictly after the authoritative Dream/Organize commit.
 * Returns `false` on invalid input or read-only/permission errors without throwing.
 */
export async function writeOutcome(
  root: string,
  scope: string,
  runId: string,
  outcome: Outcome,
): Promise<boolean> {
  if (scope.length === 0 || runId.length === 0 || !isValidOutcome(outcome)) return false
  const payload: StoredOutcomeRecord = {
    scope,
    runId,
    outcome: {
      created: outcome.created,
      updated: outcome.updated,
      duplicates: outcome.duplicates,
      unused: outcome.unused,
      empty: outcome.empty,
      pending: outcome.pending,
      activated: outcome.activated,
    },
    updatedAt: new Date().toISOString(),
  }
  try {
    await writeJsonAtomic(latestPathFor(root, scope), payload)
    return true
  } catch (error) {
    if (isErrno(error, 'EROFS') || isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) {
      return false
    }
    throw error
  }
}

/** Best-effort wrapper around {@link writeOutcome} that never throws. */
export async function writeOutcomeSafe(
  root: string,
  scope: string,
  runId: string,
  outcome: Outcome,
): Promise<void> {
  try {
    await writeOutcome(root, scope, runId, outcome)
  } catch {
    // Discardable diagnostic cache writes must never disrupt completed runs.
  }
}

/** Remove the cached outcome directory for one scope (best-effort). */
export async function invalidateOutcome(root: string, scope: string): Promise<void> {
  if (scope.length === 0) return
  await fs.rm(scopeDirFor(root, scope), { recursive: true, force: true }).catch(() => undefined)
}
