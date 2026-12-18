import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../src/desktop/ipc-contract.ts'
import { buildEdgeLaunchArgs } from '../../src/desktop/local-launcher.ts'
import { encodeDialogScript, startLocalDesktopServer } from '../../src/desktop/local-server.ts'
import type { DialogAdapter } from '../../src/desktop/main/ipc-handlers.ts'
import { MultiClientService } from '../../src/desktop/multi-service.ts'
import type { PlatformAdapter } from '../../src/desktop/platform/types.ts'
import { DesktopPluginManager } from '../../src/desktop/plugin-manager.ts'
import { ClientRegistry } from '../../src/desktop/registry.ts'
import { WriteGuard } from '../../src/desktop/write-guard.ts'

const tempDirs: string[] = []

it.runIf(process.platform === 'win32')(
  'decodes Unicode paths from Windows PowerShell dialogs',
  () => {
    const path = String.raw`C:\用户\工作 目录\hermes.exe`
    const command = encodeDialogScript(`[Console]::Out.Write('${path}')`)
    const output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        command,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 },
    )
    expect(output).toBe(path)
  },
  15000,
)

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

function createStubEnv(): {
  rendererDir: string
  assetsDir: string
  service: MultiClientService
  dialog: DialogAdapter
  pickedPath: string
  hermesCliPath: string
  pluginManager: DesktopPluginManager
} {
  const root = makeTempDir('memloom-local-srv-')
  const rendererDir = join(root, 'renderer')
  const assetsDir = join(root, 'assets')
  mkdirSync(rendererDir, { recursive: true })
  mkdirSync(assetsDir, { recursive: true })
  writeFileSync(
    join(rendererDir, 'index.html'),
    `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src 'none';" /></head><body><div id="root"></div><script defer src="./index.js"></script></body></html>`,
  )
  writeFileSync(join(rendererDir, 'index.js'), 'console.log("ok");')
  writeFileSync(join(rendererDir, 'local-bridge.js'), 'console.log("bridge");')
  writeFileSync(join(rendererDir, 'theme.css'), ':root {}')
  writeFileSync(join(assetsDir, 'icon.ico'), Buffer.from([0, 0, 1, 0, 1, 0]))

  const agyPath = join(root, 'agy', 'memory.json')
  const dshPath = join(root, 'dsh', 'storages', 'memory.json')
  const pickedPath = join(root, 'custom', 'memory.json')
  const hermesCliPath = join(root, 'bin', 'hermes.exe')

  const platform: PlatformAdapter = {
    platform: 'win32',
    detectDshProcesses: async () => ({ running: false, uncertain: false, matchedProcesses: [] }),
    resolveDefaultDshStores: async () => [
      { id: 'dsh-default', name: 'DSH', kind: 'dsh', storePath: dshPath },
    ],
    resolveDefaultHermesStores: async () => [],
    resolveDefaultAgyStore: async () => ({
      primary: { id: 'agy-default', name: 'AGY', kind: 'agy', storePath: agyPath },
    }),
  }
  const registry = new ClientRegistry({
    statePath: join(root, 'desktop-state.json'),
    platform,
  })
  const writeGuard = new WriteGuard(platform)
  const service = new MultiClientService({ registry, writeGuard })

  const dialog: DialogAdapter = {
    pickMemoryFile: async () => pickedPath,
    pickDirectory: async () => join(root, 'ws'),
    pickImportJson: async () => null,
    saveExportJson: async () => null,
    pickDshCli: async () => null,
    pickHermesCli: async () => hermesCliPath,
  }

  const pluginManager = new DesktopPluginManager({
    registry,
    platform,
    homeDir: root,
    env: {},
    trustedArtifactRoots: [],
  })
  return { rendererDir, assetsDir, service, dialog, pickedPath, hermesCliPath, pluginManager }
}

describe('local desktop server (signed runtime bridge)', () => {
  it('routes Hermes requests through the authenticated bridge and applies the CLI path gate', async () => {
    const env = createStubEnv()
    await env.service.initialize()
    const value = {
      kind: 'hermes',
      profileName: 'work',
      restartRequired: true,
      warnings: [],
      pluginStatus: { state: 'not-installed', installed: false, enabled: null },
    } as const
    const list = vi.spyOn(env.pluginManager, 'listHermesProfiles').mockResolvedValue([])
    const install = vi
      .spyOn(env.pluginManager, 'installBundled')
      .mockResolvedValue({ ...value, action: 'install' })
    const uninstall = vi
      .spyOn(env.pluginManager, 'uninstall')
      .mockResolvedValue({ ...value, action: 'uninstall' })
    const server = await startLocalDesktopServer({
      ...env,
      appInfo: {
        version: '0.2.2',
        platform: 'win32',
        runtimeMode: 'local-bridge',
        bundledPluginsAvailable: true,
      },
    })
    const invoke = async (channel: string, payload?: unknown) => {
      const response = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Memloom-Token': server.token },
        body: JSON.stringify({ channel, payload }),
      })
      expect(response.status).toBe(200)
      return response.json()
    }
    try {
      expect(await invoke(IPC_CHANNELS.aggregateOverview)).toMatchObject({
        ok: true,
        value: { counts: { stored: 0 } },
      })
      expect(await invoke(IPC_CHANNELS.pluginsListHermesProfiles)).toEqual({ ok: true, value: [] })
      const input = { kind: 'hermes', profileName: 'work' }
      expect(await invoke(IPC_CHANNELS.pluginsInstall, input)).toMatchObject({
        ok: true,
        value: { action: 'install' },
      })
      expect(await invoke(IPC_CHANNELS.pluginsUninstall, input)).toMatchObject({
        ok: true,
        value: { action: 'uninstall' },
      })
      expect(install).toHaveBeenCalledExactlyOnceWith(input)
      expect(uninstall).toHaveBeenCalledExactlyOnceWith(input)
      expect(
        await invoke(IPC_CHANNELS.appUpdatePreferences, { hermesCliPath: env.pickedPath }),
      ).toMatchObject({ ok: false, error: { code: 'desktop/invalid-args' } })
      const patch = { hermesCliPath: env.hermesCliPath }
      expect(await invoke(IPC_CHANNELS.appUpdatePreferences, patch)).toMatchObject({
        ok: false,
        error: { code: 'memory/forbidden' },
      })
      expect(await invoke(IPC_CHANNELS.dialogPickHermesCli)).toEqual({
        ok: true,
        value: env.hermesCliPath,
      })
      expect(await invoke(IPC_CHANNELS.appUpdatePreferences, patch)).toMatchObject({
        ok: true,
        value: patch,
      })
    } finally {
      list.mockRestore()
      install.mockRestore()
      uninstall.mockRestore()
      await server.close()
      await env.service.closeAll()
    }
  })

  it('injects session token and local-bridge.js in GET / and enforces token + same-origin on /api/invoke', async () => {
    const env = createStubEnv()
    await env.service.initialize()
    const server = await startLocalDesktopServer({
      rendererDir: env.rendererDir,
      assetsDir: env.assetsDir,
      service: env.service,
      dialog: env.dialog,
      appInfo: {
        version: '0.2.2',
        platform: 'win32',
        runtimeMode: 'local-bridge',
        bundledPluginsAvailable: false,
      },
    })

    try {
      const htmlRes = await fetch(server.url)
      expect(htmlRes.status).toBe(200)
      const html = await htmlRes.text()
      expect(html).toContain(`<meta name="memloom-session-token" content="${server.token}" />`)
      expect(html).toContain('<script defer src="./local-bridge.js"></script>')
      expect(html).toContain("connect-src 'self'")

      // Missing token -> 403
      const noToken = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'clients:list' }),
      })
      expect(noToken.status).toBe(403)

      // Wrong token -> 403
      const badToken = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': 'wrong-token',
        },
        body: JSON.stringify({ channel: 'clients:list' }),
      })
      expect(badToken.status).toBe(403)

      // Spoofed cross-origin -> 403
      const crossOrigin = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ channel: 'clients:list' }),
      })
      expect(crossOrigin.status).toBe(403)

      // Authenticated clients:list -> 200 ok
      const listRes = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
        },
        body: JSON.stringify({ channel: 'clients:list' }),
      })
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as { ok: boolean; value?: unknown[] }
      expect(listJson.ok).toBe(true)
      expect(Array.isArray(listJson.value)).toBe(true)

      // Authenticated memory:create & aggregate:search
      const createRes = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
        },
        body: JSON.stringify({
          channel: 'memory:create',
          payload: {
            clientId: 'agy-default',
            type: 'preference',
            scope: 'global',
            title: 'Signed runtime pref',
            body: 'Works under Smart App Control',
          },
        }),
      })
      expect(createRes.status).toBe(200)
      expect(((await createRes.json()) as { ok: boolean }).ok).toBe(true)

      const searchRes = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
        },
        body: JSON.stringify({
          channel: 'aggregate:search',
          payload: { query: 'Smart App Control' },
        }),
      })
      const searchJson = (await searchRes.json()) as {
        ok: boolean
        value?: { items: Array<{ record: { title: string } }> }
      }
      expect(searchJson.ok).toBe(true)
      expect(searchJson.value?.items[0]?.record.title).toBe('Signed runtime pref')

      // Unauthorized arbitrary path -> memory/forbidden
      const unauthAdd = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
        },
        body: JSON.stringify({
          channel: 'clients:add',
          payload: { name: 'Evil', storePath: 'C:\\Windows\\System32\\evil.json' },
        }),
      })
      const unauthJson = (await unauthAdd.json()) as { ok: boolean; error?: { code: string } }
      expect(unauthJson.ok).toBe(false)
      expect(unauthJson.error?.code).toBe('memory/forbidden')

      // Invalid args -> desktop/invalid-args
      const invalidArgs = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
        },
        body: JSON.stringify({
          channel: 'memory:overview',
          payload: { clientId: '' },
        }),
      })
      const invalidJson = (await invalidArgs.json()) as { ok: boolean; error?: { code: string } }
      expect(invalidJson.ok).toBe(false)
      expect(invalidJson.error?.code).toBe('desktop/invalid-args')

      // app:getInfo exposes runtimeMode === 'local-bridge'
      const infoRes = await fetch(`${server.url}api/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Memloom-Token': server.token,
        },
        body: JSON.stringify({ channel: 'app:getInfo' }),
      })
      const infoJson = (await infoRes.json()) as {
        ok: boolean
        value?: { runtimeMode: string; bundledPluginsAvailable: boolean }
      }
      expect(infoJson.ok).toBe(true)
      expect(infoJson.value?.runtimeMode).toBe('local-bridge')
    } finally {
      await server.close()
      await env.service.closeAll()
    }
  })

  it('builds Edge --app launch flags with foreground window and background-mode disabled', () => {
    const args = buildEdgeLaunchArgs('http://127.0.0.1:51234/', 'C:/temp/edge-profile')
    expect(args).toEqual([
      '--app=http://127.0.0.1:51234/',
      '--user-data-dir=C:/temp/edge-profile',
      '--window-size=1280,840',
      '--new-window',
      '--disable-extensions',
      '--disable-background-mode',
      '--no-first-run',
      '--no-default-browser-check',
    ])
  })
})
