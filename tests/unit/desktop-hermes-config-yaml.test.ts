import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AgyConfigStore } from '../../src/agy/config-store.ts'
import {
  prepareRemoveHermesConfigBlocks,
  prepareSyncHermesDreamAuxBlock,
  prepareUpsertHermesMcpBlock,
  probeHermesConfigYaml,
  writeHermesConfigYamlAtomic,
} from '../../src/desktop/hermes-config-yaml.ts'

describe('hermes-config-yaml & AgyConfigStore unsetKeys', () => {
  const sampleEntry = {
    command: 'node',
    args: ['C:/hermes/plugins/memloom/dist/hermes-plugin/bin/mcp-server.mjs'],
    env: {
      HERMES_HOME: 'C:/hermes/profiles/work',
      MEMLOOM_DATA_DIR: 'C:/hermes/profiles/work/memloom',
      MEMLOOM_GLOBAL_STORE_PATH: 'C:/hermes/memloom/global.json',
    },
    timeout: 60,
  } as const

  it('upgrades PyYAML empty mappings ({}, null, ~) cleanly while preserving comments and siblings', () => {
    for (const emptySection of ['mcp_servers: {}\n', 'mcp_servers: null\n', 'mcp_servers: ~\n']) {
      const input = `# user comment\nmodel: deepseek-chat\n${emptySection}other_key: true\n`
      const { text, changed } = prepareUpsertHermesMcpBlock(input, sampleEntry, 'config.yaml')
      expect(changed).toBe(true)
      expect(text).toContain('# user comment')
      expect(text).toContain('model: deepseek-chat')
      expect(text).toContain('other_key: true')
      expect(text).toContain('  memloom:\n    command: "node"')
      expect(text).toContain('      MEMLOOM_DATA_DIR: "C:/hermes/profiles/work/memloom"')
      // Second pass is strictly idempotent
      expect(prepareUpsertHermesMcpBlock(text, sampleEntry, 'config.yaml').changed).toBe(false)
    }
  })

  it('preserves CRLF and comments when installing into an empty YAML document', () => {
    const input = '---\r\n# retained\r\n{} # initially empty\r\n...\r\n'
    const installed = prepareUpsertHermesMcpBlock(input, sampleEntry, 'config.yaml')
    expect(installed.text).toContain('# retained\r\n# initially empty\r\nmcp_servers:\r\n')
    expect(installed.text).toMatch(/\r\n\.\.\.\r\n$/)
    expect(installed.text).not.toMatch(/(?<!\r)\n/)
    expect(prepareRemoveHermesConfigBlocks(installed.text, 'config.yaml').text).toBe(
      '---\r\n# retained\r\n# initially empty\r\nmcp_servers: {}\r\n...\r\n',
    )
  })

  it('handles PyYAML indentless lists and quotes when replacing installed entries', () => {
    const input = [
      'allowed_tools:',
      '- read',
      'mcp_servers:',
      '  memloom: # plugin settings',
      "    command: 'node'",
      '    args:',
      "    - 'old-path' # replace the old executable",
      '    env:',
      "      MEMLOOM_DATA_DIR: 'C:/profile/o''ne#two' # path note",
      '  other server:',
      '    command: echo',
      '',
    ].join('\n')
    const installed = prepareUpsertHermesMcpBlock(input, sampleEntry, 'config.yaml')
    expect(installed.text).toContain('allowed_tools:\n- read')
    expect(installed.text).toContain('  memloom: # plugin settings')
    expect(installed.text).toContain('# replace the old executable')
    expect(installed.text).toContain('# path note')
    expect(installed.text).toContain('  other server:\n    command: echo')
    expect(prepareUpsertHermesMcpBlock(installed.text, sampleEntry, 'config.yaml').changed).toBe(
      false,
    )
  })

  it('syncs auxiliary.memloom_dream and deletes reasoning_effort when cleared to null/empty', () => {
    const base =
      'auxiliary:\n  other_task:\n    timeout: 30\n  memloom_dream:\n    provider: "openai"\n    model: "gpt-5-mini"\n    reasoning_effort: "high"\n    timeout: 120\n'
    const cleared = prepareSyncHermesDreamAuxBlock(
      base,
      { mode: 'follow-session', reasoningEffort: null },
      'config.yaml',
    )
    expect(cleared.changed).toBe(true)
    expect(cleared.text).toContain('  other_task:\n    timeout: 30')
    expect(cleared.text).toContain('    provider: "auto"')
    expect(cleared.text).toContain('    model: ""')
    expect(cleared.text).not.toContain('reasoning_effort')
    expect(cleared.text).toContain('    timeout: 120')
    expect(
      prepareSyncHermesDreamAuxBlock(
        base,
        { mode: 'follow-session', reasoningEffort: '' },
        'config.yaml',
      ),
    ).toEqual(cleared)
    expect(
      prepareSyncHermesDreamAuxBlock(
        'auxiliary: {} # keep this comment\n',
        {
          mode: 'fixed',
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          reasoningEffort: 'ultra',
        },
        'config.yaml',
      ).text,
    ).toContain('auxiliary: # keep this comment\n  memloom_dream:\n    provider: "deepseek"')
    expect(
      prepareRemoveHermesConfigBlocks(
        'auxiliary:\n  memloom_dream:\n    timeout: 120\n',
        'config.yaml',
      ).text,
    ).toBe('auxiliary: {}\n')
  })

  it('rejects malformed non-mapping YAML fail-closed without mutating', () => {
    expect(() => prepareUpsertHermesMcpBlock('- list-root\n', sampleEntry, 'config.yaml')).toThrow(
      /MEMORY_INVALID_CONFIG|YAML|mapping/i,
    )
    expect(() =>
      prepareUpsertHermesMcpBlock('mcp_servers: "bad-scalar"\n', sampleEntry, 'config.yaml'),
    ).toThrow()
    expect(() =>
      prepareSyncHermesDreamAuxBlock(
        'auxiliary: [1, 2]\n',
        { mode: 'follow-session' },
        'config.yaml',
      ),
    ).toThrow()
  })

  it('writes .memloom.bak before atomic replace, probes MEMLOOM_DATA_DIR, and removes only memloom blocks', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-yaml-'))
    try {
      const yamlPath = path.join(tmp, 'config.yaml')
      await fs.writeFile(yamlPath, 'mcp_servers:\n  keep_me:\n    command: "echo"\n', 'utf8')
      const up = prepareUpsertHermesMcpBlock(
        await fs.readFile(yamlPath, 'utf8'),
        sampleEntry,
        yamlPath,
      )
      const res = await writeHermesConfigYamlAtomic(yamlPath, up.text)
      expect(res.backupPath).toBe(path.join(tmp, 'config.yaml.memloom.bak'))
      expect(await fs.readFile(res.backupPath!, 'utf8')).toBe(
        'mcp_servers:\n  keep_me:\n    command: "echo"\n',
      )
      const probe = await probeHermesConfigYaml(yamlPath)
      expect(probe).toMatchObject({
        exists: true,
        malformed: false,
        mcpConfigured: true,
        memloomDataDir: 'C:/hermes/profiles/work/memloom',
      })
      const removed = prepareRemoveHermesConfigBlocks(await fs.readFile(yamlPath, 'utf8'), yamlPath)
      expect(removed.changed).toBe(true)
      expect(removed.text).toContain('  keep_me:')
      expect(removed.text).not.toContain('  memloom:')
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('AgyConfigStore.savePatch deletes keys listed in unsetKeys from persisted config.json', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-cfg-'))
    try {
      const cfgPath = path.join(tmp, 'config.json')
      const store = new AgyConfigStore(cfgPath)
      await store.savePatch({ dreamReasoningEffort: 'high', searchLimit: 12 })
      const after = await store.savePatch(
        { searchLimit: 12 },
        { unsetKeys: ['dreamReasoningEffort'] },
      )
      expect(after.dreamReasoningEffort).toBeUndefined()
      const persisted = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as Record<string, unknown>
      expect('dreamReasoningEffort' in persisted).toBe(false)
      expect(persisted.searchLimit).toBe(12)
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})
