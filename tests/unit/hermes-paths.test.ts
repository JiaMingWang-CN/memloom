import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isEffectiveWorkspacePath, resolveHermesDataPaths } from '../../src/hermes/paths.ts'

describe('hermes path resolution and workspace filtering', () => {
  it('derives shared global store at <hermesRoot>/memloom/global.json and isolated profile store for named profile', () => {
    const paths = resolveHermesDataPaths({
      HERMES_HOME: '/tmp/hermes/profiles/bot-a',
    })
    expect(paths.profileName).toBe('bot-a')
    expect(paths.hermesRoot).toBe(path.resolve('/tmp/hermes'))
    expect(paths.globalStorePath).toBe(path.resolve('/tmp/hermes/memloom/global.json'))
    expect(paths.profileStorePath).toBe(
      path.resolve('/tmp/hermes/profiles/bot-a/memloom/memory.json'),
    )
    expect(paths.singleFileMode).toBe(false)
    expect(paths.profileLockPath).not.toBe(paths.globalLockPath)
  })

  it('uses default profile and distinct lock files when HERMES_HOME is not under profiles/', () => {
    const paths = resolveHermesDataPaths({
      HERMES_HOME: '/tmp/hermes',
    })
    expect(paths.profileName).toBe('default')
    expect(paths.hermesHome).toBe(path.resolve('/tmp/hermes'))
    expect(paths.hermesRoot).toBe(path.resolve('/tmp/hermes'))
    expect(paths.profileDataDir).toBe(path.resolve('/tmp/hermes/memloom'))
    expect(paths.globalDataDir).toBe(path.resolve('/tmp/hermes/memloom'))
    expect(paths.profileStorePath).toBe(path.resolve('/tmp/hermes/memloom/memory.json'))
    expect(paths.globalStorePath).toBe(path.resolve('/tmp/hermes/memloom/global.json'))
    expect(paths.profileLockPath).toBe(path.resolve('/tmp/hermes/memloom/.memory.lock'))
    expect(paths.globalLockPath).toBe(path.resolve('/tmp/hermes/memloom/.global.lock'))
    expect(paths.configPath).toBe(path.resolve('/tmp/hermes/memloom/config.json'))
    expect(paths.sessionsDir).toBe(path.resolve('/tmp/hermes/memloom/sessions'))
    expect(paths.backupsDir).toBe(path.resolve('/tmp/hermes/memloom/backups'))
    expect(paths.logPath).toBe(path.resolve('/tmp/hermes/memloom/logs/hook-errors.log'))
    expect(paths.singleFileMode).toBe(false)
  })

  it('enables singleFileMode when MEMLOOM_STORE_PATH is set without MEMLOOM_GLOBAL_STORE_PATH', () => {
    const paths = resolveHermesDataPaths({
      HERMES_HOME: '/tmp/hermes/profiles/bot-a',
      MEMLOOM_STORE_PATH: '/tmp/custom/single.json',
    })
    expect(paths.singleFileMode).toBe(true)
    expect(paths.profileStorePath).toBe(path.resolve('/tmp/custom/single.json'))
    expect(paths.globalStorePath).toBe(path.resolve('/tmp/custom/single.json'))
    expect(paths.profileDataDir).toBe(path.resolve('/tmp/custom'))
    expect(paths.globalDataDir).toBe(path.resolve('/tmp/custom'))
  })

  it('keeps split mode when both MEMLOOM_STORE_PATH and MEMLOOM_GLOBAL_STORE_PATH are set', () => {
    const paths = resolveHermesDataPaths({
      HERMES_HOME: '/tmp/hermes/profiles/bot-a',
      MEMLOOM_STORE_PATH: '/tmp/custom/profile.json',
      MEMLOOM_GLOBAL_STORE_PATH: '/tmp/shared/global.json',
    })
    expect(paths.singleFileMode).toBe(false)
    expect(paths.profileStorePath).toBe(path.resolve('/tmp/custom/profile.json'))
    expect(paths.globalStorePath).toBe(path.resolve('/tmp/shared/global.json'))
    expect(paths.globalDataDir).toBe(path.resolve('/tmp/shared'))
  })

  it('honors MEMLOOM_DATA_DIR and MEMLOOM_GLOBAL_STORE_PATH over HERMES_HOME', () => {
    const paths = resolveHermesDataPaths({
      HERMES_HOME: '/tmp/hermes/profiles/bot-a',
      MEMLOOM_DATA_DIR: '/tmp/override-data',
      MEMLOOM_GLOBAL_STORE_PATH: '/tmp/override-global/g.json',
    })
    expect(paths.singleFileMode).toBe(false)
    expect(paths.profileDataDir).toBe(path.resolve('/tmp/override-data'))
    expect(paths.profileStorePath).toBe(path.resolve('/tmp/override-data/memory.json'))
    expect(paths.globalStorePath).toBe(path.resolve('/tmp/override-global/g.json'))
    expect(paths.globalDataDir).toBe(path.resolve('/tmp/override-global'))
  })

  it('falls back to platform default hermesHome when HERMES_HOME is unset', () => {
    const paths = resolveHermesDataPaths({})
    const expectedBase =
      process.platform === 'win32' && process.env.LOCALAPPDATA
        ? path.join(os.homedir(), '.hermes')
        : path.join(os.homedir(), '.hermes')
    expect(paths.profileName).toBe('default')
    expect(paths.hermesHome).toBe(
      process.platform === 'win32' ? path.join(os.homedir(), '.hermes') : expectedBase,
    )
    expect(paths.singleFileMode).toBe(false)
  })

  it('rejects hermesHome and subpaths inside hermesRoot as effective workspace', () => {
    expect(isEffectiveWorkspacePath('/tmp/hermes', '/tmp/hermes', '/tmp/hermes')).toBe(false)
    expect(
      isEffectiveWorkspacePath(
        '/tmp/hermes/profiles/bot-a',
        '/tmp/hermes/profiles/bot-a',
        '/tmp/hermes',
      ),
    ).toBe(false)
    expect(
      isEffectiveWorkspacePath('/tmp/repo-alpha', '/tmp/hermes/profiles/bot-a', '/tmp/hermes'),
    ).toBe(true)
  })

  it('rejects empty and relative paths while allowing sibling directories sharing a prefix', () => {
    expect(isEffectiveWorkspacePath(undefined, '/tmp/hermes', '/tmp/hermes')).toBe(false)
    expect(isEffectiveWorkspacePath('', '/tmp/hermes', '/tmp/hermes')).toBe(false)
    expect(isEffectiveWorkspacePath('   ', '/tmp/hermes', '/tmp/hermes')).toBe(false)
    expect(isEffectiveWorkspacePath('relative/path', '/tmp/hermes', '/tmp/hermes')).toBe(false)
    expect(isEffectiveWorkspacePath('/tmp/hermes-project', '/tmp/hermes', '/tmp/hermes')).toBe(true)
  })
})
