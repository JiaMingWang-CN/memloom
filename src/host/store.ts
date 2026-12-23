/**
 * DSH host adapter for `MemoryStore` over `memoryDomain`.
 * @module memloom/host/store
 */
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { OperationRunner } from '../core/operations.ts'
import type { MemoryDomainHandle } from '../core/storage-contract.ts'
import type { DreamRun } from '../shared/types.ts'
import {
  auditCarriesMemory,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  MAX_MEMORY_BODY_BYTES,
  MAX_MEMORY_SOURCES,
  MAX_MEMORY_SUPERSEDES,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_LENGTH,
  MemoryStore as CoreMemoryStore,
  type AcceptProposalOptions,
  type ArchiveOptions,
  type ArchivePurgePolicy,
  type CapacityController,
  type DeleteOptions,
  type DreamProposalPatch,
  type EpisodeFilter,
  type EpisodeInput,
  type ListRequest,
  type ListResult,
  type MemoryInput,
  type MemoryPatch,
  type MemoryStoreBatch,
  type MemoryStoreChange,
  type MemoryStoreOptions,
  type StoreCounts,
} from '../core/store.ts'
import { asMemoryDomainHandle, type memoryDomain } from './domain.ts'

export {
  auditCarriesMemory,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  MAX_MEMORY_BODY_BYTES,
  MAX_MEMORY_SOURCES,
  MAX_MEMORY_SUPERSEDES,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TITLE_LENGTH,
  type AcceptProposalOptions,
  type ArchiveOptions,
  type ArchivePurgePolicy,
  type CapacityController,
  type DeleteOptions,
  type DreamProposalPatch,
  type EpisodeFilter,
  type EpisodeInput,
  type ListRequest,
  type ListResult,
  type MemoryInput,
  type MemoryPatch,
  type MemoryStoreBatch,
  type MemoryStoreChange,
  type MemoryStoreOptions,
  type StoreCounts,
}

/** The memory CRUD and audit facade backed by DSH `memoryDomain` or any {@link MemoryDomainHandle}. */
export class MemoryStore extends CoreMemoryStore {
  private dreamWriteChain: Promise<unknown> = Promise.resolve()

  constructor(
    domain: Domain<typeof memoryDomain> | MemoryDomainHandle,
    runner: OperationRunner,
    options?: MemoryStoreOptions,
  ) {
    super(asMemoryDomainHandle(domain), runner, options)
  }

  private serializeDreamWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.dreamWriteChain.then(work, work)
    this.dreamWriteChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  override async cancelDream(id: string): Promise<boolean> {
    return this.serializeDreamWrite(() => super.cancelDream(id))
  }

  override async putDreamTerminal(record: DreamRun): Promise<DreamRun | undefined> {
    return this.serializeDreamWrite(() => super.putDreamTerminal(record))
  }

  /**
   * Persist the actually claimed episode count on a still-running dream record
   * without overwriting a concurrent cancellation or terminal transition.
   */
  async recordDreamClaimedEpisodes(id: string, episodes: number): Promise<DreamRun | undefined> {
    return this.serializeDreamWrite(async () => {
      const current = this.getDream(id)
      if (current?.status !== 'running') return undefined
      return super.putDream({ ...current, episodes })
    })
  }
}
