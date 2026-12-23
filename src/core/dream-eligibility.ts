/**
 * Shared Dream episode eligibility window and predicate.
 *
 * Used by both `MemoryEngine.prepareDream` and host-side pre-checks/claims
 * (e.g. Hermes `dream-check`/`dream-prepare`) so eligibility stays consistent
 * across trigger evaluation, claiming, and cooldown checks.
 * @module memloom/core/dream-eligibility
 */
import type { EpisodeRecord } from '../shared/types.ts'

/** Default minimum eligible episodes before the first auto Dream run in a scope. */
export const DEFAULT_DREAM_EPISODE_THRESHOLD = 3

/**
 * Compute the inclusive ISO cutoff timestamp for Dream episode eligibility.
 * Uses `now - days * 86_400_000`; when a valid explicit `since` timestamp is
 * provided, returns the later of the two so automatic requests never widen the
 * lookback window.
 */
export function dreamCutoff(now: Date, days: number, since?: string): string {
  const windowMs = now.getTime() - days * 86_400_000
  if (since === undefined) {
    return new Date(windowMs).toISOString()
  }
  const sinceMs = Date.parse(since)
  if (Number.isNaN(sinceMs)) {
    return new Date(windowMs).toISOString()
  }
  return new Date(Math.max(windowMs, sinceMs)).toISOString()
}

/**
 * Return whether an episode is eligible for claiming in scope `key` at or after `cutoff`.
 * Only `new` and `failed-retryable` episodes match; `createdAt === cutoff` is included.
 */
export function eligibleEpisode(ep: EpisodeRecord, key: string, cutoff: string): boolean {
  if (ep.workspaceKey !== key) return false
  if (ep.status !== 'new' && ep.status !== 'failed-retryable') return false
  const cutoffMs = Date.parse(cutoff)
  const createdMs = Date.parse(ep.createdAt)
  if (!Number.isNaN(cutoffMs) && !Number.isNaN(createdMs)) {
    return createdMs >= cutoffMs
  }
  return ep.createdAt >= cutoff
}
