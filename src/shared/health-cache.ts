/**
 * Discardable per-domain health diagnostic cache.
 *
 * Stored completely outside the strict `MemoryRecord`, `DreamRun`, audit and
 * exchange schemas so deleting or corrupting this directory simply reports
 * missing stage evidence as `unknown` / `null` without affecting stored data,
 * authoritative cooldowns, or business operations.
 *
 * Layout under `<root>/health-cache/<sha256(scope)>/latest.json`:
 * - Stores fixed stage codes, ISO timestamps, integer counts, `lastSuccessAt`,
 *   and `sentBytes` only.
 * - Never stores memory bodies, prompts, filesystem paths, or credentials.
 * @module memloom/shared/health-cache
 */
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'

/** Subdirectory holding the discardable health diagnostic cache. */
export const HEALTH_CACHE_DIRNAME = 'health-cache'

/** The five diagnostic stages tracked per domain scope. */
export type HealthStageName = 'connection' | 'capture' | 'dream' | 'recall' | 'backup'

/** One stage snapshot persisted in the discardable health cache. */
export interface CachedStageEntry {
  code: string
  at: string | null
  count: number | null
}

/** Per-scope discardable health cache record. */
export interface HealthCacheEntry {
  scope: string
  stages: Partial<Record<HealthStageName, CachedStageEntry>>
  lastSuccessAt: string | null
  sentBytes: number | null
  updatedAt: string
}

const VALID_STAGES = new Set<HealthStageName>([
  'connection',
  'capture',
  'dream',
  'recall',
  'backup',
])
const WINDOWS_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function scopeDirFor(root: string, scope: string): string {
  return path.join(path.resolve(root), HEALTH_CACHE_DIRNAME, sha256(scope))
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

function isNullableNonNegativeInt(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 0)
}

function isNullableString(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
      Number.isFinite(Date.parse(value)))
  )
}

function isValidStage(value: unknown): value is CachedStageEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.code === 'string' &&
    /^[a-z][a-z0-9_]*$/.test(candidate.code) &&
    candidate.code.length <= 64 &&
    isNullableString(candidate.at) &&
    isNullableNonNegativeInt(candidate.count)
  )
}

/**
 * Read the cached health entry for one scope.
 * Returns `undefined` when missing, corrupted, mismatched scope, or invalid shape.
 */
export async function readHealthCache(
  root: string,
  scope: string,
): Promise<HealthCacheEntry | undefined> {
  if (scope.length === 0) return undefined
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
  const entry = parsed as Record<string, unknown>
  if (entry.scope !== scope) return undefined
  if (!isNullableString(entry.lastSuccessAt) || !isNullableNonNegativeInt(entry.sentBytes)) {
    return undefined
  }
  if (entry.stages === null || typeof entry.stages !== 'object' || Array.isArray(entry.stages)) {
    return undefined
  }
  const stages: Partial<Record<HealthStageName, CachedStageEntry>> = {}
  for (const [key, val] of Object.entries(entry.stages as Record<string, unknown>)) {
    if (VALID_STAGES.has(key as HealthStageName) && isValidStage(val)) {
      stages[key as HealthStageName] = {
        code: val.code,
        at: val.at,
        count: val.count,
      }
    }
  }
  return {
    scope,
    stages,
    lastSuccessAt: entry.lastSuccessAt,
    sentBytes: entry.sentBytes,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date(0).toISOString(),
  }
}

/** Input for updating one diagnostic stage in the health cache. */
export interface RecordHealthStageInput {
  code: string
  at?: string | null
  count?: number | null
  lastSuccessAt?: string | null
  sentBytes?: number | null
}

/**
 * Atomically persist one diagnostic stage update for a scope.
 * Returns `false` on invalid input or read-only/permission errors without throwing.
 */
export async function recordHealthStage(
  root: string,
  scope: string,
  stage: HealthStageName,
  input: RecordHealthStageInput,
): Promise<boolean> {
  if (scope.length === 0 || !VALID_STAGES.has(stage)) return false
  const at = input.at === undefined ? new Date().toISOString() : input.at
  const count = input.count === undefined ? null : input.count
  const stageEntry: CachedStageEntry = { code: input.code, at, count }
  if (!isValidStage(stageEntry)) return false
  if (input.sentBytes !== undefined && !isNullableNonNegativeInt(input.sentBytes)) return false
  if (input.lastSuccessAt !== undefined && !isNullableString(input.lastSuccessAt)) return false

  const existing = await readHealthCache(root, scope)
  const payload: HealthCacheEntry = {
    scope,
    stages: {
      ...(existing?.stages ?? {}),
      [stage]: stageEntry,
    },
    lastSuccessAt:
      input.lastSuccessAt !== undefined ? input.lastSuccessAt : (existing?.lastSuccessAt ?? null),
    sentBytes: input.sentBytes !== undefined ? input.sentBytes : (existing?.sentBytes ?? null),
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

/** Best-effort wrapper around {@link recordHealthStage} that never throws. */
export async function recordHealthStageSafe(
  root: string,
  scope: string,
  stage: HealthStageName,
  input: RecordHealthStageInput,
): Promise<void> {
  try {
    await recordHealthStage(root, scope, stage, input)
  } catch {
    // Discardable diagnostic cache writes must never disrupt business operations.
  }
}

/** Remove the cached health directory for one scope (best-effort, never throws). */
export async function clearHealthCache(root: string, scope: string): Promise<void> {
  if (scope.length === 0) return
  await fs.rm(scopeDirFor(root, scope), { recursive: true, force: true }).catch(() => undefined)
}
