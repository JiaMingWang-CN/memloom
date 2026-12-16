/**
 * Build the self-contained Hermes Agent plugin binaries under `dist/hermes-plugin/`.
 *
 * Bundles `src/hermes/mcp-server.ts` (and `src/hermes/hook-cli.ts` once present)
 * as single-file Node 24 ESM scripts with zero external `node_modules` imports,
 * copies the shared skills (`memory`, `memory-dream`, `memory-review`), and
 * verifies `.hermes-plugin/plugin.yaml` version matches `package.json`.
 *
 * Usage: `node scripts/build-hermes.mjs`
 */
import { build } from 'esbuild'
import { access, cp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultOutDir = resolve(root, 'dist/hermes-plugin')
const sharedSkillsDir = resolve(root, 'src/agy/assets/skills')

/**
 * Recursively list all files inside a directory as POSIX-relative paths.
 * @param {string} baseDir - Root directory to walk.
 * @param {string} [currentDir] - Current directory being visited.
 * @returns {Promise<string[]>} Sorted relative file paths.
 */
async function collectFiles(baseDir, currentDir = baseDir) {
  const entries = await readdir(currentDir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const full = resolve(currentDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(baseDir, full)))
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).split('\\').join('/'))
    }
  }
  return out.sort()
}

/**
 * Bundle one TypeScript CLI entrypoint into a standalone Node 24 ESM script.
 * @param {string} entryRelative - Repo-relative `.ts` entry path.
 * @param {string} outfile - Absolute `.mjs` output path.
 */
async function bundleEntry(entryRelative, outfile) {
  const entry = resolve(root, entryRelative)
  try {
    await access(entry)
  } catch {
    throw new Error(`Missing Hermes entrypoint: ${entryRelative}`)
  }
  await mkdir(dirname(outfile), { recursive: true })
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: false,
    logLevel: 'warning',
  })
}

/**
 * Verify `.hermes-plugin/plugin.yaml` declares the same version as `package.json`.
 */
async function verifyPluginYamlVersion() {
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const pluginYamlPath = resolve(root, '.hermes-plugin/plugin.yaml')
  const yamlText = await readFile(pluginYamlPath, 'utf8')
  const match = yamlText.match(/^version:\s*["']?([^"'\r\n]+)["']?\s*$/m)
  if (match === null || match[1].trim() !== pkg.version) {
    throw new Error(
      `.hermes-plugin/plugin.yaml version (${match?.[1] ?? 'missing'}) does not match package.json (${pkg.version})`,
    )
  }
}

/**
 * Build the self-contained Hermes plugin assets under `dist/hermes-plugin/` (or a custom `outDir`).
 * @param {{ outDir?: string }} [options] - Optional build destination override.
 * @returns {Promise<{ outDir: string; files: string[] }>} Output directory and sorted relative files.
 */
export async function buildHermesPlugin(options = {}) {
  const outDir = options.outDir ? resolve(root, options.outDir) : defaultOutDir

  await verifyPluginYamlVersion()

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  await bundleEntry('src/hermes/mcp-server.ts', resolve(outDir, 'bin/mcp-server.mjs'))
  await bundleEntry('src/hermes/hook-cli.ts', resolve(outDir, 'bin/hermes-hook.mjs'))

  await cp(sharedSkillsDir, resolve(outDir, 'skills'), { recursive: true })

  const files = await collectFiles(outDir)
  return { outDir, files }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const result = await buildHermesPlugin()
  console.log(`built dist/hermes-plugin (${result.files.length} files)`)
}
