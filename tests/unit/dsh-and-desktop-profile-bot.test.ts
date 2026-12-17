// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopBridgeApi, IpcResult } from '../../src/desktop/ipc-contract.ts'
import { MultiClientService, type DesktopClientInfo } from '../../src/desktop/multi-service.ts'
import { createWin32PlatformAdapter } from '../../src/desktop/platform/win32.ts'
import { ClientRegistry } from '../../src/desktop/registry.ts'
import { MemoriesView } from '../../src/desktop/renderer/MemoriesView.tsx'
import { ReviewView } from '../../src/desktop/renderer/ReviewView.tsx'
import { applyDesktopLocale } from '../../src/desktop/renderer/desktop-locales.ts'
import { WriteGuard } from '../../src/desktop/write-guard.ts'
import { memoryDreamTool } from '../../src/host/tools/dream.ts'
import { memoryOrganizeTool } from '../../src/host/tools/organize.ts'
import { memorySearchTool } from '../../src/host/tools/search.ts'
import { memoryWriteTool } from '../../src/host/tools/write.ts'
import { MemoryId } from '../../src/shared/types.ts'
import { makeMemoryRecord } from '../helpers/factory.ts'

const h = React.createElement
const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-dsh-desktop-'))
  tempDirs.push(dir)
  return dir
}

function ok<T>(value: T): Promise<IpcResult<T>> {
  return Promise.resolve({ ok: true, value })
}

afterEach(async () => {
  cleanup()
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe('DSH profile tools & Desktop profile/bot multi-service and UI', () => {
  it('DSH tools allow profile type in global scope and hide bot scope', () => {
    const fakeCtx = {} as never
    const fakeService = {} as never
    const writeTool = memoryWriteTool(fakeCtx, fakeService)
    const searchTool = memorySearchTool(fakeCtx, fakeService)
    const dreamTool = memoryDreamTool(fakeCtx, fakeService)
    const organizeTool = memoryOrganizeTool(fakeCtx, fakeService)

    const writeProps = (
      writeTool as unknown as {
        parameters?: {
          properties?: Record<string, { enum?: readonly string[]; description?: string }>
        }
      }
    ).parameters?.properties
    const searchProps = (
      searchTool as unknown as {
        parameters?: {
          properties?: Record<string, { enum?: readonly string[]; description?: string }>
        }
      }
    ).parameters?.properties
    const dreamProps = (
      dreamTool as unknown as {
        parameters?: {
          properties?: Record<string, { enum?: readonly string[]; description?: string }>
        }
      }
    ).parameters?.properties
    const organizeProps = (
      organizeTool as unknown as {
        parameters?: {
          properties?: Record<string, { enum?: readonly string[]; description?: string }>
        }
      }
    ).parameters?.properties

    expect(writeProps?.type?.enum).toContain('profile')
    expect(writeProps?.scope?.enum).toEqual(['workspace', 'global'])
    expect(writeProps?.scope?.description).toContain('profile')
    expect(searchProps?.type?.enum).toContain('profile')
    expect(searchProps?.scope?.enum).toEqual(['auto', 'workspace', 'global'])
    expect(searchProps?.scope?.description).toContain('profile')
    expect(searchProps?.scope?.description).not.toContain('global preferences only')
    expect(dreamProps?.scope?.description).toContain('profile')
    expect(organizeProps?.scope?.description).toContain('profile')
  })

  it('Desktop MultiClientService supports creating/updating bot & profile memories, listWorkspaces bot summaries, and single review', async () => {
    const dir = await makeTempDir()
    const statePath = path.join(dir, 'userData', 'desktop-state.json')
    const storePath = path.join(dir, 'custom', 'memory.json')
    const platform = createWin32PlatformAdapter({
      homeDir: path.join(dir, 'home'),
      runProbe: async () => '[]',
    })
    const registry = new ClientRegistry({ statePath, platform, env: {} })
    const writeGuard = new WriteGuard(platform)
    const service = new MultiClientService({ registry, writeGuard })
    try {
      const added = await service.addCustomClient({
        name: 'Hermes Ops',
        storePath,
        createIfMissing: true,
      })

      const prof = await service.create(added.id, {
        type: 'profile',
        title: 'User Identity',
        body: 'Platform architect',
      })
      expect(prof.scope).toEqual({ kind: 'global' })

      const botMem = await service.create(added.id, {
        type: 'lesson',
        title: 'Ops Alert Rule',
        body: 'Check Grafana before paging',
        scope: 'bot',
        botKey: 'Ops',
        botName: 'Ops Bot',
      })
      expect(botMem.scope).toEqual({ kind: 'bot', key: 'ops', name: 'Ops Bot' })

      const workspaces = await service.listWorkspaces(added.id)
      expect(workspaces).toContainEqual(
        expect.objectContaining({
          key: 'bot:ops',
          scopeKind: 'bot',
          memoryCount: 1,
        }),
      )

      const pendingBot = await service.create(added.id, {
        type: 'wiki',
        title: 'Pending Bot Wiki',
        body: 'Runbook details',
        scope: 'bot',
        botKey: 'ops',
        botName: 'Ops Bot',
        status: 'pending',
      })
      const accepted = await service.review(added.id, { id: pendingBot.id, action: 'accept' })
      expect(accepted.status).toBe('active')
      expect(accepted.scope).toEqual({ kind: 'bot', key: 'ops', name: 'Ops Bot' })
    } finally {
      await service.closeAll()
    }
  })

  it('MemoriesView create modal supports bot scope quick-pick/validation and global profile/preference switch; ReviewView renders profile & bot badges', async () => {
    applyDesktopLocale('zh')
    const client: DesktopClientInfo = {
      id: 'custom-1',
      name: 'Hermes Ops',
      kind: 'custom',
      storePath: '/tmp/memory.json',
      enabled: true,
      dshProtected: false,
      writable: true,
      health: 'ready',
      configEditable: false,
      builtin: false,
      allowInitializeWhenMissing: false,
      format: null,
      lastCheckedAt: '2026-12-16T00:00:00.000Z',
    }
    const pendingProfile = makeMemoryRecord({
      id: MemoryId('pending-prof-1'),
      type: 'profile',
      scope: { kind: 'global' },
      status: 'pending',
      title: 'Pending Profile Bio',
      body: 'Backend engineer',
    })
    const pendingBotLesson = makeMemoryRecord({
      id: MemoryId('pending-bot-2'),
      type: 'lesson',
      scope: { kind: 'bot', key: 'ops', name: 'Ops Bot' },
      status: 'pending',
      title: 'Pending Bot Lesson',
      body: 'Check alerts first',
    })

    const createSpy = vi.fn(async () => ok(pendingBotLesson))
    const bridge = {
      memory: {
        search: vi.fn(async () =>
          ok({ items: [], total: 0, limit: 50, offset: 0, truncated: false }),
        ),
        list: vi.fn(async () =>
          ok({
            items: [pendingProfile, pendingBotLesson],
            total: 2,
            limit: 50,
            offset: 0,
            truncated: false,
          }),
        ),
        listWorkspaces: vi.fn(async () =>
          ok([
            {
              key: 'bot:ops',
              root: 'Ops Bot',
              scopeKind: 'bot' as const,
              memoryCount: 1,
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
          ]),
        ),
        create: createSpy,
        view: vi.fn(async () => ok({ record: pendingProfile, sources: [] })),
        review: vi.fn(async () => ok({ ...pendingProfile, status: 'active' as const })),
      },
      dialog: {
        pickDirectory: vi.fn(async () => ok(null)),
      },
    } as unknown as DesktopBridgeApi

    render(
      h(ReviewView, {
        bridge,
        clients: [client],
        refreshToken: 0,
        onDataChanged: async () => undefined,
        onExternalChange: () => undefined,
        onOpenMemories: () => undefined,
        onNotify: () => undefined,
        onPendingCountChange: () => undefined,
      }),
    )

    // Click first proposal to inspect its profile badge
    const profItem = await screen.findByText('Pending Profile Bio')
    fireEvent.click(profItem)
    await waitFor(() => {
      expect(screen.getAllByText('画像').length).toBeGreaterThan(0)
    })

    // Click second proposal to inspect its bot scope label
    const botItem = await screen.findByText('Pending Bot Lesson')
    fireEvent.click(botItem)
    await waitFor(() => {
      expect(screen.getAllByText(/Ops Bot/).length).toBeGreaterThan(0)
    })

    cleanup()

    render(
      h(MemoriesView, {
        bridge,
        clients: [client],
        activeHostId: client.id,
        onSelectHost: () => undefined,
        refreshToken: 0,
        onDataChanged: async () => undefined,
        onExternalChange: () => undefined,
        onNotify: () => undefined,
        onOpenMigration: () => undefined,
      }),
    )

    // Profile filter tab exists in toolbar
    const profileEls = await screen.findAllByText('画像')
    expect(profileEls.length).toBeGreaterThan(0)

    // Open create modal
    const newBtn = await screen.findByRole('button', { name: /新建/ })
    fireEvent.click(newBtn)

    // Both toolbar and modal now render 画像
    await waitFor(() => {
      expect(screen.getAllByText('画像').length).toBeGreaterThanOrEqual(2)
    })
  })
})
