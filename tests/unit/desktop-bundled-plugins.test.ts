import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fakeHermesDesktopPluginFiles } from '../helpers/hermes-desktop-plugin.ts'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createDeterministicZip,
  extractZipSafely,
  resolveBundledPlugins,
  verifyBundledAgyFiles,
  verifyBundledHermesFiles,
} from '../../src/desktop/bundled-plugins.ts'
import { buildDesktopBundledPlugins } from '../../scripts/build-desktop-plugins.mjs'
import { validateBundledPluginsArtifact } from '../../scripts/pack-desktop-check.mjs'

const tmpDirs: string[] = []
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function createFakeBundledRoot(
  version: string,
  hermesFiles = fakeHermesDesktopPluginFiles(version),
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-bundled-'))
  tmpDirs.push(root)
  const agyDir = path.join(root, 'agy-plugin')
  const dshDir = path.join(root, 'dsh-bundle')
  await fs.mkdir(agyDir, { recursive: true })
  await fs.mkdir(dshDir, { recursive: true })
  const pluginJson = JSON.stringify({ name: 'memloom', version })
  await fs.writeFile(path.join(agyDir, 'plugin.json'), pluginJson, 'utf8')
  const tgzName = `memloom-${version}.tgz`
  const tgzBuf = Buffer.from('fake-tgz-bytes')
  await fs.writeFile(path.join(dshDir, tgzName), tgzBuf)
  const dshSha = createHash('sha256').update(tgzBuf).digest('hex')
  const agySha = createHash('sha256').update('plugin.json\0').update(pluginJson).digest('hex')
  const hermesDir = path.join(root, 'hermes-plugin')
  const hermesHash = createHash('sha256')
  for (const [rel, content] of Object.entries(hermesFiles)) {
    const file = path.join(hermesDir, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
    hermesHash.update(`${rel}\0`).update(content)
  }
  await fs.writeFile(
    path.join(root, 'manifest.json'),
    JSON.stringify({
      version,
      builtAt: '2026-11-27T00:00:00.000Z',
      agy: { dir: 'agy-plugin', files: ['plugin.json'], sha256: agySha },
      dsh: { file: `dsh-bundle/${tgzName}`, sha256: dshSha },
      hermes: {
        dir: 'hermes-plugin',
        files: Object.keys(hermesFiles),
        sha256: hermesHash.digest('hex'),
      },
    }),
    'utf8',
  )
  return root
}

describe('bundled-plugins resolver, zip safety, and artifact validation', () => {
  it('prefers resourcesPath/bundled-plugins over appDir sibling and enforces expectedVersion', async () => {
    const resRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-res-'))
    tmpDirs.push(resRoot)
    const bundledSrc = await createFakeBundledRoot('0.2.3')
    await fs.cp(bundledSrc, path.join(resRoot, 'bundled-plugins'), { recursive: true })

    const matched = await resolveBundledPlugins({
      appDir: path.join(resRoot, 'app'),
      resourcesPath: resRoot,
      expectedVersion: '0.2.3',
    })
    expect(matched?.manifest.version).toBe('0.2.3')
    expect(matched?.dshTgzPath).toMatch(/memloom-0\.2\.3\.tgz$/)
    expect(await verifyBundledAgyFiles(matched!)).toEqual(['plugin.json'])

    const mismatched = await resolveBundledPlugins({
      appDir: path.join(resRoot, 'app'),
      resourcesPath: resRoot,
      expectedVersion: '0.2.4',
    })
    expect(mismatched).toBeNull()
  })

  it('rejects a missing or tampered Hermes bundle', async () => {
    const source = await createFakeBundledRoot('0.2.3')
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-res-'))
    tmpDirs.push(root)
    const bundledRoot = path.join(root, 'bundled-plugins')
    await fs.cp(source, bundledRoot, { recursive: true })
    const options = { appDir: path.join(root, 'app'), resourcesPath: root }
    const resolved = await resolveBundledPlugins(options)
    expect(resolved?.hermesDir).toBe(path.join(bundledRoot, 'hermes-plugin'))
    await expect(verifyBundledHermesFiles(resolved!)).resolves.toBeUndefined()

    const yaml = path.join(resolved!.hermesDir, '.hermes-plugin/plugin.yaml')
    const bytes = await fs.readFile(yaml)
    bytes[0] = bytes.readUInt8(0) ^ 1
    await fs.writeFile(yaml, bytes)
    await expect(verifyBundledHermesFiles(resolved!)).rejects.toThrow(/sha256 mismatch/)
    await expect(resolveBundledPlugins(options)).resolves.toBeNull()

    await fs.rm(resolved!.hermesDir, { recursive: true })
    await expect(resolveBundledPlugins(options)).resolves.toBeNull()
  })

  it.each([
    '.hermes-plugin/__init__.py',
    '.hermes-plugin/node_bridge.py',
    'dist/hermes-plugin/bin/hermes-hook.mjs',
    'dist/hermes-plugin/skills/memory-review/SKILL.md',
  ])('rejects %s missing from both the bundle and manifest', async (file) => {
    const version = '0.2.3'
    const hermesFiles = fakeHermesDesktopPluginFiles(version)
    delete hermesFiles[file]
    const root = await createFakeBundledRoot(version, hermesFiles)
    const resourcesPath = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-res-'))
    tmpDirs.push(resourcesPath)
    await fs.cp(root, path.join(resourcesPath, 'bundled-plugins'), { recursive: true })

    expect(validateBundledPluginsArtifact(root, version)).toContain(
      `missing bundled Hermes file: ${file}`,
    )
    await expect(
      resolveBundledPlugins({ appDir: path.join(resourcesPath, 'app'), resourcesPath }),
    ).resolves.toBeNull()
  })

  it('rejects a Hermes plugin.yaml version mismatch even with a matching hash', async () => {
    const root = await createFakeBundledRoot('0.2.3', fakeHermesDesktopPluginFiles('9.9.9'))
    const resourcesPath = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-res-'))
    tmpDirs.push(resourcesPath)
    await fs.cp(root, path.join(resourcesPath, 'bundled-plugins'), { recursive: true })
    await expect(
      resolveBundledPlugins({ appDir: path.join(resourcesPath, 'app'), resourcesPath }),
    ).resolves.toBeNull()
  })

  it('builds real bundled plugins with AGY and Hermes ZIPs and rejects Zip Slip', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memloom-real-bundled-'))
    tmpDirs.push(tmp)
    const fakeTgz = path.join(tmp, 'memloom-input.tgz')
    await fs.writeFile(fakeTgz, Buffer.from('tgz-payload'))
    const outDir = path.join(tmp, 'desktop-bundled-plugins')
    const agyZipOutPath = path.join(tmp, 'memloom-agy-plugin.zip')
    const hermesZipOutPath = path.join(tmp, 'memloom-hermes-plugin.zip')
    const checksumsOutPath = path.join(tmp, 'SHA256SUMS.txt')

    const built = await buildDesktopBundledPlugins({
      outDir,
      dshTgzPath: fakeTgz,
      agyZipOutPath,
      hermesZipOutPath,
      checksumsOutPath,
    })
    expect(validateBundledPluginsArtifact(outDir, built.manifest.version)).toEqual([])
    expect(validateBundledPluginsArtifact(outDir, '9.9.9').length).toBeGreaterThan(0)

    const extractedDir = path.join(tmp, 'extracted-agy')
    const extracted = await extractZipSafely(await fs.readFile(agyZipOutPath), extractedDir)
    expect(extracted).toContain('plugin.json')

    expect(built.hermesZipPath).toBe(hermesZipOutPath)
    const hermesZip = await fs.readFile(hermesZipOutPath)
    const hermesExtractedDir = path.join(tmp, 'extracted-hermes')
    const hermesFiles = await extractZipSafely(hermesZip, hermesExtractedDir)
    expect(hermesFiles).toEqual(built.manifest.hermes.files)
    expect(hermesFiles).toEqual(
      expect.arrayContaining([
        '.hermes-plugin/plugin.yaml',
        'dist/hermes-plugin/bin/mcp-server.mjs',
        'dist/hermes-plugin/bin/hermes-hook.mjs',
      ]),
    )
    expect(hermesFiles.some((file) => /__pycache__|\.py[co]$/.test(file))).toBe(false)
    for (const file of hermesFiles) {
      const zipBytes = await fs.readFile(path.join(hermesExtractedDir, file))
      const bundledBytes = await fs.readFile(path.join(outDir, 'hermes-plugin', file))
      expect(zipBytes.equals(bundledBytes), file).toBe(true)
    }
    const checksums = await fs.readFile(checksumsOutPath, 'utf8')
    expect(checksums).toContain(
      `${createHash('sha256').update(hermesZip).digest('hex')}  ${path.basename(hermesZipOutPath)}\n`,
    )

    const evilZip = createDeterministicZip([
      { relativePath: '../escape.txt', data: Buffer.from('x') },
    ])
    await expect(extractZipSafely(evilZip, path.join(tmp, 'evil-out'))).rejects.toThrow()
  }, 30_000)
})
