/**
 * Per-session turn window, request fingerprint deduplication, and soft query
 * deadline helpers for AGY turn-mode recall.
 *
 * Raw user queries are never persisted; only normalized SHA-256 fingerprints,
 * opaque request IDs, and per-memory last-shown turn numbers are stored.
 * @module memloom/agy/turn-window
 */
import type { IndexVisibleState, VisibleEntry } from '../core/index-protocol.ts'
import { sha256Hex } from './storage.ts'

/** Number of effective user turns before a previously shown entry may repeat. */
export const TURN_REPEAT_INTERVAL = 5

/** Maximum distinct memory IDs tracked per group before issuing a full reset. */
export const TURN_MAX_DISTINCT_IDS = 64

/** Re-entry window when no request ID is supplied and Stop has not fired. */
export const TURN_REENTRY_WINDOW_MS = 30_000

/** Soft budget (ms) for post-open candidate search and ranking only. */
export const TURN_QUERY_SOFT_TIMEOUT_MS = 500

/** Persisted per-group turn recall window tracking when each ID was last shown. */
export type TurnWindow = {
  epoch: string
  turn: number
  lastSeen: Record<string, number>
}

/**
 * Whether an entry last shown at effective turn `last` is eligible to be
 * re-delivered at effective turn `now`.
 */
export function canRepeat(last: number, now: number): boolean {
  return now - last >= TURN_REPEAT_INTERVAL
}

/**
 * Compute a stable, non-reversible fingerprint for a user request without
 * storing the raw prompt text.
 */
export function hashRequestFingerprint(text: string): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  return sha256Hex(Buffer.from(normalized, 'utf8')).slice(0, 32)
}

/** Create a fresh turn window bound to a delivery/scope epoch. */
export function createTurnWindow(epoch: string): TurnWindow {
  return { epoch, turn: 0, lastSeen: {} }
}

/** Return a copy of `window` recording `shownIds` as delivered on `turn`. */
export function recordTurnShown(
  window: TurnWindow,
  shownIds: readonly string[],
  turn: number,
): TurnWindow {
  const lastSeen: Record<string, number> = { ...window.lastSeen }
  for (const id of shownIds) {
    lastSeen[id] = turn
  }
  return {
    epoch: window.epoch,
    turn,
    lastSeen,
  }
}

/**
 * Determine whether a non-empty incoming request is a same-turn re-entry.
 *
 * Uses an explicit request ID when supplied; otherwise falls back to the
 * normalized request fingerprint guarded by the Stop completion marker and
 * the 30-second re-entry window.
 */
export function isRequestReentry(input: {
  requestId: string | undefined
  fingerprint: string
  nowMs: number
  lastRequestId: string | undefined
  lastRequestFingerprint: string | undefined
  lastRequestAt: string | undefined
  lastRequestStopped: boolean | undefined
  lastStopAt: string | undefined
}): boolean {
  if (input.requestId !== undefined) {
    return input.lastRequestId !== undefined && input.lastRequestId === input.requestId
  }
  if (
    input.lastRequestFingerprint === undefined ||
    input.lastRequestFingerprint !== input.fingerprint
  ) {
    return false
  }
  if (input.lastRequestStopped === true) {
    return false
  }
  const lastReqMs = input.lastRequestAt !== undefined ? Date.parse(input.lastRequestAt) : NaN
  const lastStopMs = input.lastStopAt !== undefined ? Date.parse(input.lastStopAt) : NaN
  if (Number.isFinite(lastStopMs) && Number.isFinite(lastReqMs) && lastStopMs >= lastReqMs) {
    return false
  }
  if (!Number.isFinite(lastReqMs)) {
    return false
  }
  return input.nowMs - lastReqMs < TURN_REENTRY_WINDOW_MS
}

/**
 * Count distinct memory IDs accumulated across the folded visible state and
 * the current turn window.
 */
export function countDistinctGroupIds(
  folded: IndexVisibleState | undefined,
  window: TurnWindow | undefined,
): number {
  const ids = new Set<string>()
  if (folded !== undefined) {
    for (const id of folded.entries.keys()) {
      ids.add(id)
    }
  }
  if (window !== undefined) {
    for (const id of Object.keys(window.lastSeen)) {
      ids.add(id)
    }
  }
  return ids.size
}

/**
 * Build a visible map containing only entries whose repeat suppression is
 * still active at `turn` (entries with `canRepeat(lastSeen, turn)` are excluded
 * so a fresh BM25 hit may re-deliver them without deleting still-valid entries).
 */
export function activeSuppressionVisible(
  folded: IndexVisibleState,
  window: TurnWindow | undefined,
  turn: number,
): Map<string, VisibleEntry> {
  const next = new Map<string, VisibleEntry>()
  for (const [id, entry] of folded.entries) {
    const last = window?.lastSeen[id]
    if (last === undefined || !canRepeat(last, turn)) {
      next.set(id, entry)
    }
  }
  return next
}

/**
 * Validate and normalize an unknown persisted `turnWindow` object.
 */
export function parseTurnWindow(raw: unknown): TurnWindow | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.epoch !== 'string' ||
    typeof obj.turn !== 'number' ||
    !Number.isInteger(obj.turn) ||
    obj.turn < 0 ||
    obj.lastSeen === null ||
    typeof obj.lastSeen !== 'object' ||
    Array.isArray(obj.lastSeen)
  ) {
    return undefined
  }
  const lastSeen: Record<string, number> = {}
  for (const [key, value] of Object.entries(obj.lastSeen as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      lastSeen[key] = value
    }
  }
  return {
    epoch: obj.epoch,
    turn: obj.turn,
    lastSeen,
  }
}
