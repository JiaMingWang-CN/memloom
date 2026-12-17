import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error -- scripts/pack-hermes-check.mjs has no .d.mts companion inside Task 2 file boundary
import { scanMcpDescription as rawScanMcpDescription } from '../../scripts/pack-hermes-check.mjs'
import { REGULAR_TOOL_NAMES, SENSITIVE_TOOL_NAMES } from '../../src/agy/tools.ts'
import {
  HERMES_HOST_CONTEXT_ARG_KEY,
  createHostContextNonce,
} from '../../src/agy/workspace-resolver.ts'
import { resolveHermesDataPaths } from '../../src/hermes/paths.ts'
import { startHermesMcpServer } from '../../src/hermes/mcp-server.ts'

const scanMcpDescription = rawScanMcpDescription as (description: string) => string[]

interface JsonRpcMessage {
  jsonrpc: string
  id?: string | number | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const tempDirs: string[] = []

function makeTempDir(prefix = 'memloom-hermes-mcp-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

class JsonRpcTestClient {
  private readonly input: NodeJS.WritableStream
  private readonly messages: JsonRpcMessage[] = []
  private readonly waiters: Array<{
    predicate: (msg: JsonRpcMessage) => boolean
    resolve: (msg: JsonRpcMessage) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
  }> = []
  private buffer = ''

  constructor(input: NodeJS.WritableStream, output: NodeJS.ReadableStream) {
    this.input = input
    output.setEncoding('utf8')
    output.on('data', (chunk: string) => {
      this.buffer += chunk
      let idx = this.buffer.indexOf('\n')
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '')
        this.buffer = this.buffer.slice(idx + 1)
        if (line.length > 0) {
          this.handleLine(line)
        }
        idx = this.buffer.indexOf('\n')
      }
    })
  }

  async request(
    id: string | number,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 5000,
  ): Promise<JsonRpcMessage> {
    const promise = this.waitFor((msg) => msg.id === id && msg.method === undefined, timeoutMs)
    this.input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        ...(params === undefined ? {} : { params }),
      })}\n`,
    )
    return await promise
  }

  private waitFor(
    predicate: (msg: JsonRpcMessage) => boolean,
    timeoutMs = 5000,
  ): Promise<JsonRpcMessage> {
    const existingIndex = this.messages.findIndex(predicate)
    if (existingIndex !== -1) {
      const [matched] = this.messages.splice(existingIndex, 1)
      return Promise.resolve(matched!)
    }
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((entry) => entry.resolve === resolve)
        if (idx !== -1) this.waiters.splice(idx, 1)
        reject(new Error(`Timed out waiting for JSON-RPC message after ${timeoutMs}ms`))
      }, timeoutMs)
      this.waiters.push({ predicate, resolve, reject, timer })
    })
  }

  private handleLine(line: string): void {
    const parsed = JSON.parse(line) as JsonRpcMessage
    const waiterIdx = this.waiters.findIndex((entry) => entry.predicate(parsed))
    if (waiterIdx !== -1) {
      const [waiter] = this.waiters.splice(waiterIdx, 1)
      clearTimeout(waiter!.timer)
      waiter!.resolve(parsed)
      return
    }
    this.messages.push(parsed)
  }
}

async function startTestServer(env: NodeJS.ProcessEnv): Promise<{
  client: JsonRpcTestClient
  stop: () => Promise<void>
}> {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  const stderr = new PassThrough()
  const handle = await startHermesMcpServer(env, {
    input: clientToServer,
    output: serverToClient,
    stderr,
  })
  const client = new JsonRpcTestClient(clientToServer, serverToClient)
  const initResp = await client.request(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'hermes-test', version: '1.0.0' },
  })
  expect(initResp.error).toBeUndefined()
  return {
    client,
    stop: async () => {
      await handle.stop()
      clientToServer.end()
      serverToClient.end()
      stderr.end()
    },
  }
}

function parseToolResult(resp: JsonRpcMessage): unknown {
  expect(resp.error).toBeUndefined()
  const result = resp.result as { content: Array<{ text: string }>; isError?: boolean }
  expect(result.isError).not.toBe(true)
  return JSON.parse(result.content[0]!.text)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Hermes Stdio MCP Server integration', () => {
  it('exposes all 20 tools with <=64-char prefixed names and zero injection scan hits', async () => {
    const root = makeTempDir()
    const env = { HERMES_HOME: join(root, 'profiles', 'bot-a') }
    const { client, stop } = await startTestServer(env)

    try {
      const resp = await client.request(2, 'tools/list')
      expect(resp.error).toBeUndefined()
      const tools = (
        resp.result as {
          tools: Array<{
            name: string
            description: string
            inputSchema: {
              additionalProperties?: boolean
              properties?: Record<string, { type?: string; description?: string }>
            }
          }>
        }
      ).tools
      const expectedNames = [...REGULAR_TOOL_NAMES, ...SENSITIVE_TOOL_NAMES]
      expect(tools.map((t) => t.name)).toEqual(expectedNames)
      expect(tools).toHaveLength(20)

      for (const tool of tools) {
        expect(`mcp__memloom__${tool.name}`.length).toBeLessThanOrEqual(64)
        expect(scanMcpDescription(tool.description)).toEqual([])
        expect(tool.inputSchema.additionalProperties).toBe(false)
        const hostCtxProp = tool.inputSchema.properties?.[HERMES_HOST_CONTEXT_ARG_KEY]
        expect(
          hostCtxProp,
          `${tool.name} schema must declare ${HERMES_HOST_CONTEXT_ARG_KEY}`,
        ).toBeDefined()
        expect(hostCtxProp?.type).toBe('object')
      }
    } finally {
      await stop()
    }
  })

  it('persists Hermes dream model/provider/reasoning_effort updates via memory_config', async () => {
    const root = makeTempDir()
    const env = { HERMES_HOME: join(root, 'profiles', 'bot-a') }
    const paths = resolveHermesDataPaths(env)
    const { client, stop } = await startTestServer(env)

    try {
      const nonce = await createHostContextNonce(paths.profileDataDir)
      const resp = await client.request(3, 'tools/call', {
        name: 'memory_config',
        arguments: {
          [HERMES_HOST_CONTEXT_ARG_KEY]: {
            nonce,
            profileDataDir: paths.profileDataDir,
            profileName: paths.profileName,
          },
          dreamModelMode: 'fixed',
          dreamProvider: 'openrouter',
          dreamModel: 'anthropic/claude-haiku-4.5',
          dreamReasoningEffort: 'medium',
        },
      })
      const parsed = parseToolResult(resp) as {
        updated: string[]
        config: Record<string, unknown>
      }
      expect(parsed.config.dreamModelMode).toBe('fixed')
      expect(parsed.config.dreamProvider).toBe('openrouter')
      expect(parsed.config.dreamModel).toBe('anthropic/claude-haiku-4.5')
      expect(parsed.config.dreamReasoningEffort).toBe('medium')

      const persisted = JSON.parse(readFileSync(paths.configPath, 'utf8')) as Record<
        string,
        unknown
      >
      expect(persisted.dreamModelMode).toBe('fixed')
      expect(persisted.dreamProvider).toBe('openrouter')
      expect(persisted.dreamModel).toBe('anthropic/claude-haiku-4.5')
      expect(persisted.dreamReasoningEffort).toBe('medium')
    } finally {
      await stop()
    }
  })

  it('shares global profile and workspace lessons across bots while isolating bot memories and handling botless/import routing', async () => {
    const root = makeTempDir()
    const envA = { HERMES_HOME: join(root, 'profiles', 'bot-a') }
    const envB = { HERMES_HOME: join(root, 'profiles', 'bot-b') }
    const pathsA = resolveHermesDataPaths(envA)
    const pathsB = resolveHermesDataPaths(envB)
    const repoPath = join(root, 'repo-shared')

    const serverA = await startTestServer(envA)
    const serverB = await startTestServer(envB)

    try {
      const nonceA = await createHostContextNonce(pathsA.profileDataDir)
      const nonceB = await createHostContextNonce(pathsB.profileDataDir)

      // Profile A writes global profile + workspace lesson + bot lesson + bot preference
      parseToolResult(
        await serverA.client.request(10, 'tools/call', {
          name: 'memory_write',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceA,
              workspaceRoot: repoPath,
              profileDataDir: pathsA.profileDataDir,
              profileName: pathsA.profileName,
              botKey: 'bot-a',
            },
            type: 'profile',
            title: 'Shared user profile',
            body: 'Staff infrastructure engineer.',
          },
        }),
      )

      parseToolResult(
        await serverA.client.request(11, 'tools/call', {
          name: 'memory_write',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceA,
              workspaceRoot: repoPath,
              profileDataDir: pathsA.profileDataDir,
              profileName: pathsA.profileName,
              botKey: 'bot-a',
            },
            type: 'lesson',
            scope: 'workspace',
            title: 'Shared workspace lesson',
            body: 'Always run pnpm test in this repo.',
          },
        }),
      )

      const botLessonRes = parseToolResult(
        await serverA.client.request(12, 'tools/call', {
          name: 'memory_write',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceA,
              profileDataDir: pathsA.profileDataDir,
              profileName: pathsA.profileName,
              botKey: 'bot-a',
            },
            type: 'lesson',
            title: 'Bot-A private lesson',
            body: 'Only bot-a should see this lesson.',
          },
        }),
      ) as { id: string; scope: { kind: string; key?: string } }
      expect(botLessonRes.scope.kind).toBe('bot')
      expect(botLessonRes.scope.key).toBe('bot-a')

      const botPrefRes = parseToolResult(
        await serverA.client.request(13, 'tools/call', {
          name: 'memory_write',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceA,
              workspaceRoot: repoPath,
              profileDataDir: pathsA.profileDataDir,
              profileName: pathsA.profileName,
              botKey: 'bot-a',
            },
            type: 'preference',
            title: 'Bot-A tone preference',
            body: 'Use bullet points.',
          },
        }),
      ) as { id: string; scope: { kind: string; key?: string } }
      expect(botPrefRes.scope.kind).toBe('bot')

      // Profile B searches same repo: sees global profile + shared workspace lesson, NOT bot-a memories
      const searchB = parseToolResult(
        await serverB.client.request(14, 'tools/call', {
          name: 'memory_search',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceB,
              workspaceRoot: repoPath,
              profileDataDir: pathsB.profileDataDir,
              profileName: pathsB.profileName,
              botKey: 'bot-b',
            },
            scope: 'auto',
          },
        }),
      ) as { results: Array<{ title: string }> }

      const titlesB = searchB.results.map((item) => item.title)
      expect(titlesB).toContain('Shared user profile')
      expect(titlesB).toContain('Shared workspace lesson')
      expect(titlesB).not.toContain('Bot-A private lesson')
      expect(titlesB).not.toContain('Bot-A tone preference')

      // Profile B attempting to read Profile A bot memory fails with MEMORY_NOT_FOUND or MEMORY_FORBIDDEN_SCOPE
      const readResB = await serverB.client.request(15, 'tools/call', {
        name: 'memory_read',
        arguments: {
          [HERMES_HOST_CONTEXT_ARG_KEY]: {
            nonce: nonceB,
            workspaceRoot: repoPath,
            profileDataDir: pathsB.profileDataDir,
            profileName: pathsB.profileName,
            botKey: 'bot-b',
          },
          id: botLessonRes.id,
        },
      })
      const readErrB = readResB.result as { isError?: boolean; content: Array<{ text: string }> }
      expect(readErrB.isError).toBe(true)

      // Profile B imports an export containing bot:other -> remaps to bot-b; botMapping arg rejected
      const badImport = await serverB.client.request(16, 'tools/call', {
        name: 'memory_import',
        arguments: {
          [HERMES_HOST_CONTEXT_ARG_KEY]: {
            nonce: nonceB,
            profileDataDir: pathsB.profileDataDir,
            profileName: pathsB.profileName,
            botKey: 'bot-b',
          },
          payload: {
            format: 'memloom',
            version: 1,
            exportedAt: new Date().toISOString(),
            scope: 'all',
            includeArchived: true,
            memories: [],
            episodes: [],
          },
          botMapping: { other: { key: 'forged' } },
        },
      })
      expect((badImport.result as { isError?: boolean }).isError).toBe(true)

      const goodImport = parseToolResult(
        await serverB.client.request(17, 'tools/call', {
          name: 'memory_import',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceB,
              profileDataDir: pathsB.profileDataDir,
              profileName: pathsB.profileName,
              botKey: 'bot-b',
            },
            payload: {
              format: 'memloom',
              version: 1,
              exportedAt: new Date().toISOString(),
              scope: { botKey: 'other' },
              includeArchived: true,
              memories: [
                {
                  id: 'imported-bot-1',
                  type: 'lesson',
                  scope: { kind: 'bot', key: 'other', name: 'Other' },
                  origin: 'user',
                  ownership: 'user',
                  pinned: false,
                  title: 'Imported bot rule',
                  body: 'Remapped to bot-b',
                  tags: [],
                  status: 'active',
                  confidence: 1,
                  importance: 0.8,
                  contentRevision: 1,
                  statsRevision: 0,
                  createdAt: '2026-12-01T00:00:00.000Z',
                  updatedAt: '2026-12-01T00:00:00.000Z',
                  sourceRefs: [],
                  sourceEpisodeIds: [],
                  supersedes: [],
                  matchCount: 0,
                  useCount: 0,
                  contentHash: 'abc',
                },
              ],
              episodes: [],
            },
          },
        }),
      ) as { created: number; unmapped: string[] }
      expect(goodImport.created).toBe(1)
      expect(goodImport.unmapped).toEqual([])

      const readImported = parseToolResult(
        await serverB.client.request(18, 'tools/call', {
          name: 'memory_read',
          arguments: {
            [HERMES_HOST_CONTEXT_ARG_KEY]: {
              nonce: nonceB,
              profileDataDir: pathsB.profileDataDir,
              profileName: pathsB.profileName,
              botKey: 'bot-b',
            },
            id: 'imported-bot-1',
          },
        }),
      ) as { scope: { kind: string; key?: string } }
      expect(readImported.scope.kind).toBe('bot')
      expect(readImported.scope.key).toBe('bot-b')
    } finally {
      await serverA.stop()
      await serverB.stop()
    }
  })
})
