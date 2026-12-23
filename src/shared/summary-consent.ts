/**
 * Local user-consent store for optional single-record background model summaries.
 *
 * Stored completely outside the managed memory database, config exports,
 * profile clones, and discardable summary cache. Only a trusted local Desktop
 * human window (`actor: 'desktop-local-ui'`) may grant or revoke consent.
 * @module memloom/shared/summary-consent
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import path from 'node:path'

/** Immutable routing identity bound to one host, profile, data root, and endpoint chain. */
export type Route = {
  host: string
  profile: string
  root: string
  provider: string
  model: string
  destination: string
}

export interface SummaryConsentRecord {
  readonly route: Route
  readonly enabled: boolean
  readonly generation: string
  readonly updatedAt: string
}

export interface SummaryConsentStatus {
  readonly route: Route
  readonly enabled: boolean
  readonly verifiable: boolean
  readonly reason?: string
  readonly generation?: string
  readonly updatedAt?: string
}

export interface SetConsentOptions {
  readonly consentRoot?: string
  readonly actor?: string
  readonly now?: () => Date
}

export interface GetConsentOptions {
  readonly consentRoot?: string
}

export type SummaryConsentErrorCode = 'FORBIDDEN' | 'UNVERIFIABLE_ROUTE'

export class SummaryConsentError extends Error {
  readonly code: SummaryConsentErrorCode

  constructor(code: SummaryConsentErrorCode, message: string) {
    super(message)
    this.name = 'SummaryConsentError'
    this.code = code
  }
}

export type RouteVerificationResult =
  | { readonly ok: true; readonly normalized: Route }
  | { readonly ok: false; readonly reason: string }

interface ConsentFilePayload {
  version: 1
  entries: Record<string, SummaryConsentRecord>
}

type RevokeListener = (profileKey: string) => void

const TRUSTED_DESKTOP_ACTOR = 'desktop-local-ui'
const CONSENT_FILENAME = 'summary-consent.json'
const UNVERIFIABLE_TOKENS = new Set(['auto', 'follow-session', 'inherit', 'unknown'])
const AGY_TIER_HINTS = new Set(['flash', 'flash_lite', 'pro', 'inherit'])
const WINDOWS_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

const revokeListeners = new Set<RevokeListener>()

/** Register a callback invoked immediately whenever consent is revoked for a profile. */
export function registerConsentRevokeListener(listener: RevokeListener): () => void {
  revokeListeners.add(listener)
  return () => {
    revokeListeners.delete(listener)
  }
}

function defaultConsentRoot(): string {
  return path.join(os.homedir(), '.memloom')
}

function consentFilePath(consentRoot?: string): string {
  return path.join(path.resolve(consentRoot ?? defaultConsentRoot()), CONSENT_FILENAME)
}

function normalizeRoot(rawRoot: string): string {
  const resolved = path.resolve(rawRoot)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function profileKeyForRoute(route: Route): string {
  const host = route.host.trim().toLowerCase()
  const profile = route.profile.trim().toLowerCase()
  const root = normalizeRoot(route.root)
  return `${host}::${profile}::${root}`
}

/**
 * Normalize a fixed endpoint URL or proxy chain (`->` or `,` separated).
 * Rejects empty values, non-HTTP(S) schemes, embedded credentials, query
 * strings, fragments, and dynamic tokens such as `auto` or `follow-session`.
 */
export function normalizeDestination(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  if (UNVERIFIABLE_TOKENS.has(trimmed.toLowerCase())) return null

  const parts = trimmed
    .split(/\s*(?:->|,)\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (parts.length === 0) return null

  const normalizedParts: string[] = []
  for (const part of parts) {
    let parsed: URL
    try {
      parsed = new URL(part)
    } catch {
      return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null
    }
    if (parsed.search !== '' || parsed.hash !== '') {
      return null
    }
    const pathname = parsed.pathname.replace(/\/+$/, '')
    normalizedParts.push(`${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}`)
  }

  return normalizedParts.join(' -> ')
}

/** Validate whether a route identifies a fixed, verifiable remote endpoint and model. */
export function verifyRoute(route: Route): RouteVerificationResult {
  const host = route.host.trim().toLowerCase()
  const profile = route.profile.trim()
  const root = route.root.trim()
  const provider = route.provider.trim().toLowerCase()
  const model = route.model.trim()

  if (!host || !profile || !root) {
    return { ok: false, reason: 'missing_identity' }
  }
  if (!provider || UNVERIFIABLE_TOKENS.has(provider)) {
    return { ok: false, reason: 'unverifiable_provider' }
  }
  if (!model || UNVERIFIABLE_TOKENS.has(model.toLowerCase())) {
    return { ok: false, reason: 'unverifiable_model' }
  }
  if (host === 'agy' && (AGY_TIER_HINTS.has(provider) || AGY_TIER_HINTS.has(model.toLowerCase()))) {
    return { ok: false, reason: 'agy_tier_hint_unverifiable' }
  }
  const destination = normalizeDestination(route.destination)
  if (destination === null) {
    return { ok: false, reason: 'unverifiable_destination' }
  }

  return {
    ok: true,
    normalized: {
      host,
      profile,
      root: path.resolve(root),
      provider,
      model,
      destination,
    },
  }
}

function sameNormalizedRoute(left: Route, right: Route): boolean {
  return (
    left.host.toLowerCase() === right.host.toLowerCase() &&
    left.profile.toLowerCase() === right.profile.toLowerCase() &&
    normalizeRoot(left.root) === normalizeRoot(right.root) &&
    left.provider.toLowerCase() === right.provider.toLowerCase() &&
    left.model === right.model &&
    left.destination === right.destination
  )
}

async function readConsentFile(filePath: string): Promise<ConsentFilePayload> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { entries?: unknown }).entries !== 'object' ||
      (parsed as { entries?: unknown }).entries === null
    ) {
      return { version: 1, entries: {} }
    }
    return parsed as ConsentFilePayload
  } catch {
    return { version: 1, entries: {} }
  }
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
  await fs.writeFile(tempPath, Buffer.from(JSON.stringify(payload, null, 2), 'utf8'))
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

/**
 * Grant or revoke local consent for background summaries on one exact route.
 *
 * Only callers explicitly identified as `'desktop-local-ui'` (the trusted local
 * Desktop Main handler) are permitted. Enabling requires a verifiable fixed route
 * and endpoint chain; revoking is always permitted.
 */
export async function setConsent(
  route: Route,
  enabled: boolean,
  options?: SetConsentOptions,
): Promise<void> {
  if (options?.actor !== TRUSTED_DESKTOP_ACTOR) {
    throw new SummaryConsentError(
      'FORBIDDEN',
      'Background summary consent can only be changed from the local Memloom Desktop window.',
    )
  }

  let storedRoute: Route
  if (enabled) {
    const check = verifyRoute(route)
    if (!check.ok) {
      throw new SummaryConsentError(
        'UNVERIFIABLE_ROUTE',
        `Cannot enable background summary consent: ${check.reason}`,
      )
    }
    storedRoute = check.normalized
  } else {
    storedRoute = {
      host: route.host.trim().toLowerCase(),
      profile: route.profile.trim(),
      root: route.root.trim() ? path.resolve(route.root.trim()) : route.root,
      provider: route.provider.trim().toLowerCase(),
      model: route.model.trim(),
      destination: route.destination.trim(),
    }
  }

  const filePath = consentFilePath(options?.consentRoot)
  const payload = await readConsentFile(filePath)
  const key = profileKeyForRoute(storedRoute)
  const generation = randomUUID()
  const updatedAt = (options?.now?.() ?? new Date()).toISOString()

  payload.entries[key] = {
    route: storedRoute,
    enabled,
    generation,
    updatedAt,
  }
  await writeJsonAtomic(filePath, payload)

  if (!enabled) {
    for (const listener of revokeListeners) {
      listener(key)
    }
  }
}

/**
 * Return the active consent record only if consent is enabled, the route is
 * verifiable, and every normalized route field (including `root` and `destination`)
 * matches the persisted record exactly.
 */
export async function getActiveConsent(
  route: Route,
  options?: GetConsentOptions,
): Promise<SummaryConsentRecord | undefined> {
  const check = verifyRoute(route)
  if (!check.ok) return undefined

  const payload = await readConsentFile(consentFilePath(options?.consentRoot))
  const record = payload.entries[profileKeyForRoute(check.normalized)]
  if (record === undefined || !record.enabled) return undefined
  if (!sameNormalizedRoute(record.route, check.normalized)) return undefined
  return record
}

/** Return display status for Desktop UI without ever exposing credentials. */
export async function getConsentStatus(
  route: Route,
  options?: GetConsentOptions,
): Promise<SummaryConsentStatus> {
  const check = verifyRoute(route)
  const payload = await readConsentFile(consentFilePath(options?.consentRoot))
  const record = payload.entries[profileKeyForRoute(check.ok ? check.normalized : route)]
  if (!check.ok) {
    return {
      route,
      enabled: false,
      verifiable: false,
      reason: check.reason,
      ...(record !== undefined
        ? { generation: record.generation, updatedAt: record.updatedAt }
        : {}),
    }
  }

  const matched =
    record !== undefined && record.enabled && sameNormalizedRoute(record.route, check.normalized)
  return {
    route: check.normalized,
    enabled: matched,
    verifiable: true,
    ...(matched
      ? { generation: record.generation, updatedAt: record.updatedAt }
      : record !== undefined
        ? { generation: record.generation, updatedAt: record.updatedAt }
        : {}),
  }
}
