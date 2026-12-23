/**
 * Two-phase delivery intent and confirmation journal for AGY session state.
 *
 * Writes a lightweight pending delivery marker (metadata only, no memory body)
 * before emitting hook output, and promotes it into confirmed `indexSources`
 * only after the host output stream has flushed successfully.
 * @module memloom/agy/session-delivery
 */
import { randomUUID } from 'node:crypto'
import type { MemoryIndexSource } from '../shared/types.ts'
import {
  AgySessionStateStore,
  type DeliveryGroup,
  type SessionStorageFault,
} from './session-state.ts'
import type { TurnWindow } from './turn-window.ts'

/** Confirmation ticket tying an emitted index payload to one delivery epoch. */
export type Ticket = {
  session: string
  epoch: string
  nonce: string
}

/** Optional metadata describing which logical group a pending delivery targets. */
export interface BeginDeliveryOptions {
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

/**
 * Record a pending index delivery intent under the per-session cross-process lock
 * without updating confirmed `indexSources`.
 */
export async function beginDelivery(
  dir: string,
  session: string,
  epoch: string,
  source: MemoryIndexSource,
  options?: BeginDeliveryOptions,
): Promise<Ticket> {
  const store = new AgySessionStateStore(dir)
  const nonce = randomUUID()
  const nowIso = new Date().toISOString()

  await store.update(session, (current) => ({
    conversationId: session,
    ...(current?.workspaceRoot !== undefined ? { workspaceRoot: current.workspaceRoot } : {}),
    ...(current?.scopeKey !== undefined ? { scopeKey: current.scopeKey } : {}),
    indexSources: current?.indexSources ?? [],
    ...(current?.staticIndexSources !== undefined
      ? { staticIndexSources: current.staticIndexSources }
      : {}),
    ...(current?.supplementalIndexSources !== undefined
      ? { supplementalIndexSources: current.supplementalIndexSources }
      : {}),
    captureTurn: current?.captureTurn ?? 0,
    ...(current?.previousAssistantText !== undefined
      ? { previousAssistantText: current.previousAssistantText }
      : {}),
    ...(current?.pendingAutoDreamCheck !== undefined
      ? { pendingAutoDreamCheck: current.pendingAutoDreamCheck }
      : {}),
    ...(current?.lastAutoDreamPromptAt !== undefined
      ? { lastAutoDreamPromptAt: current.lastAutoDreamPromptAt }
      : {}),
    ...(current?.lastStopAt !== undefined ? { lastStopAt: current.lastStopAt } : {}),
    ...(current?.turnWindow !== undefined ? { turnWindow: current.turnWindow } : {}),
    ...(current?.lastRequestFingerprint !== undefined
      ? { lastRequestFingerprint: current.lastRequestFingerprint }
      : {}),
    ...(current?.lastRequestId !== undefined ? { lastRequestId: current.lastRequestId } : {}),
    ...(current?.lastRequestAt !== undefined ? { lastRequestAt: current.lastRequestAt } : {}),
    ...(current?.lastRequestStopped !== undefined
      ? { lastRequestStopped: current.lastRequestStopped }
      : {}),
    ...(current?.storageFault !== undefined ? { storageFault: current.storageFault } : {}),
    ...(current?.lastQueryTimeoutAt !== undefined
      ? { lastQueryTimeoutAt: current.lastQueryTimeoutAt }
      : {}),
    pendingDelivery: {
      epoch,
      nonce,
      source: structuredClone(source),
      createdAt: nowIso,
      ...(options?.group !== undefined ? { group: options.group } : {}),
      ...(options?.scopeKey !== undefined ? { scopeKey: options.scopeKey } : {}),
      ...(options?.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(options?.clearWorkspaceRoot === true ? { clearWorkspaceRoot: true } : {}),
      ...(options?.turnWindow !== undefined
        ? { turnWindow: structuredClone(options.turnWindow) }
        : {}),
      ...(options?.requestFingerprint !== undefined
        ? { requestFingerprint: options.requestFingerprint }
        : {}),
      ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
      ...(options?.requestAt !== undefined ? { requestAt: options.requestAt } : {}),
      ...(options?.storageFault !== undefined
        ? { storageFault: structuredClone(options.storageFault) }
        : {}),
      ...(options?.clearStorageFault === true ? { clearStorageFault: true } : {}),
    },
    updatedAt: current?.updatedAt ?? nowIso,
  }))

  return { session, epoch, nonce }
}

/**
 * Confirm a previously registered delivery ticket under the per-session lock.
 *
 * Returns `false` when the ticket is stale, superseded, already confirmed, or
 * targets a scope that no longer matches the session's current scope.
 */
export async function finishDelivery(dir: string, ticket: Ticket): Promise<boolean> {
  const store = new AgySessionStateStore(dir)
  let confirmed = false

  await store.update(ticket.session, (current) => {
    const pending = current?.pendingDelivery
    if (
      current === undefined ||
      pending === undefined ||
      pending.epoch !== ticket.epoch ||
      pending.nonce !== ticket.nonce
    ) {
      return undefined
    }

    const group: DeliveryGroup = pending.group ?? 'workspace'

    // Refuse to apply a stale workspace delivery if another process switched scopes in the meantime.
    if (
      group === 'workspace' &&
      current.scopeKey !== undefined &&
      current.scopeKey.length > 0 &&
      (pending.scopeKey ?? pending.source.scopeKey) !== current.scopeKey
    ) {
      return undefined
    }

    const existingGroupSources =
      group === 'static'
        ? (current.staticIndexSources ?? [])
        : group === 'supplemental'
          ? (current.supplementalIndexSources ?? [])
          : current.indexSources

    const nextSources =
      pending.source.mode === 'reset' &&
      pending.source.changes.length === 0 &&
      pending.clearWorkspaceRoot === true
        ? []
        : pending.source.mode === 'baseline' || pending.source.mode === 'reset'
          ? [pending.source]
          : [...existingGroupSources, pending.source]

    confirmed = true
    const {
      pendingDelivery: _cleared,
      workspaceRoot: prevWorkspaceRoot,
      storageFault: prevStorageFault,
      ...rest
    } = current
    const nextWorkspaceRoot =
      pending.clearWorkspaceRoot === true
        ? undefined
        : pending.workspaceRoot !== undefined
          ? pending.workspaceRoot
          : prevWorkspaceRoot
    const nextStorageFault =
      pending.clearStorageFault === true
        ? undefined
        : pending.storageFault !== undefined
          ? pending.storageFault
          : prevStorageFault

    return {
      ...rest,
      ...(nextWorkspaceRoot !== undefined ? { workspaceRoot: nextWorkspaceRoot } : {}),
      ...(nextStorageFault !== undefined ? { storageFault: nextStorageFault } : {}),
      ...(pending.turnWindow !== undefined ? { turnWindow: pending.turnWindow } : {}),
      ...(pending.requestFingerprint !== undefined
        ? { lastRequestFingerprint: pending.requestFingerprint, lastRequestStopped: false }
        : {}),
      ...(pending.requestId !== undefined ? { lastRequestId: pending.requestId } : {}),
      ...(pending.requestAt !== undefined ? { lastRequestAt: pending.requestAt } : {}),
      ...(group === 'static'
        ? { staticIndexSources: nextSources }
        : group === 'supplemental'
          ? { supplementalIndexSources: nextSources }
          : { indexSources: nextSources }),
      updatedAt: new Date().toISOString(),
    }
  })

  return confirmed
}
