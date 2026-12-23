/**
 * Independent persisted recall-epoch marker for enabled/disabled transitions.
 *
 * Stored alongside (never inside) a host's `config.json` so toggling `enabled`
 * across any supported config writer invalidates stale session baselines even
 * when no Hook runs while disabled. A missing file, malformed JSON, or active
 * `transitioning` flag yields `null`, forcing conservative rebuild on the next
 * enabled request.
 * @module memloom/shared/recall-epoch
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'

/** File name storing the independent recall-epoch state under a host data root. */
export const RECALL_EPOCH_FILENAME = '.recall-epoch.json'

interface RecallEpochFile {
  epoch: string
  transitioning?: boolean
  updatedAt: string
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code
}

function epochFilePath(root: string): string {
  return path.join(path.resolve(root), RECALL_EPOCH_FILENAME)
}

async function writeEpochFileAtomic(root: string, payload: RecallEpochFile): Promise<void> {
  const dir = path.resolve(root)
  const target = path.join(dir, RECALL_EPOCH_FILENAME)
  await fs.mkdir(dir, { recursive: true })
  const tempPath = path.join(
    dir,
    `.${RECALL_EPOCH_FILENAME}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
  )
  const bytes = Buffer.from(JSON.stringify(payload, null, 2), 'utf8')
  await fs.writeFile(tempPath, bytes)
  try {
    await fs.rename(tempPath, target)
  } catch (err) {
    await fs.unlink(tempPath).catch(() => undefined)
    throw err
  }
}

/**
 * Read the current committed recall epoch for a host data root.
 *
 * Performs zero writes. Returns `null` when the marker is missing, unreadable,
 * malformed, or left with `transitioning: true` by an interrupted toggle.
 */
export async function readRecallEpoch(root: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(epochFilePath(root), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    const record = parsed as Record<string, unknown>
    if (record.transitioning === true) return null
    if (typeof record.epoch !== 'string' || record.epoch.length === 0) return null
    return record.epoch
  } catch (err) {
    if (isErrno(err, 'ENOENT')) return null
    return null
  }
}

/**
 * Mark an `enabled` toggle transition as in-progress before modifying config.
 *
 * If the writer crashes before committing {@link rotateRecallEpoch}, the next
 * enabled Hook sees `readRecallEpoch() === null` and conservatively rebuilds.
 */
export async function markRecallEpochTransitioning(root: string): Promise<void> {
  const existing = await readRecallEpoch(root)
  await writeEpochFileAtomic(root, {
    epoch: existing ?? randomUUID(),
    transitioning: true,
    updatedAt: new Date().toISOString(),
  })
}

/**
 * Atomically commit a brand-new recall epoch for a host data root.
 */
export async function rotateRecallEpoch(root: string): Promise<string> {
  const epoch = randomUUID()
  await writeEpochFileAtomic(root, {
    epoch,
    transitioning: false,
    updatedAt: new Date().toISOString(),
  })
  return epoch
}
