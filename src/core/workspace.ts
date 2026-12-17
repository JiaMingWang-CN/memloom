/**
 * Host-agnostic workspace identity and path normalization.
 * @module memloom/core/workspace
 */

/** Stable workspace identity stored in a memory scope. */
export interface WorkspaceIdentity {
  /** Normalized key used for filtering and equality. */
  key: string
  /** Absolute root path as resolved for the caller. */
  root: string
}

/** Stable bot identity stored in a bot-scoped memory. */
export interface BotIdentity {
  /** Normalized lowercase bot identifier. */
  readonly key: string
  /** Optional human-readable display name. */
  readonly name?: string
}

const BOT_SCOPE_PREFIX = 'bot:'

/** Normalize a raw bot identifier into a stable lowercase key. */
export function normalizeBotKey(raw: string): string {
  return raw.trim().toLowerCase()
}

/** Encode a bot key into the canonical scopeKey namespace (`bot:<key>`). */
export function botScopeKey(botKey: string): string {
  return `${BOT_SCOPE_PREFIX}${normalizeBotKey(botKey)}`
}

/** Parse a `bot:<key>` scope key back to its normalized bot key, or null. */
export function parseBotScopeKey(scopeKey: string): string | null {
  if (!scopeKey.startsWith(BOT_SCOPE_PREFIX)) return null
  const key = normalizeBotKey(scopeKey.slice(BOT_SCOPE_PREFIX.length))
  return key === '' ? null : key
}

/**
 * Normalize a working-directory path into a stable workspace key.
 *
 * Backslashes become forward slashes, trailing separators are removed, and
 * Windows absolute paths (drive-letter or UNC) are lower-cased so casing
 * differences resolve to one workspace.
 * @param root - Absolute working-directory path.
 * @returns The normalized workspace key.
 */
export function normalizeWorkspaceKey(root: string): string {
  let path = root.trim().replace(/\\/g, '/')
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  if (/^[a-z]:$/i.test(path)) path = `${path}/`
  if (/^[a-z]:\//i.test(path) || path.startsWith('//')) path = path.toLowerCase()
  return path
}
