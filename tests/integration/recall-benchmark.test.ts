import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { expect, it } from 'vitest'

it('isolates host overrides, measures actual query hits, and fails on missing hook results', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memloom-perf-test-'))
  const sentinel = join(root, 'sentinel')
  const script = join(root, 'scripts/check-recall-performance.mjs')
  const hermes = join(root, 'dist/hermes-plugin/bin/hermes-hook.mjs')
  try {
    mkdirSync(sentinel)
    mkdirSync(join(root, 'scripts'))
    copyFileSync('scripts/check-recall-performance.mjs', script)
    await build({
      entryPoints: ['search', 'workspace', 'indexing', 'index-protocol', 'turn-recall'].map(
        (name) => 'src/core/' + name + '.ts',
      ),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      outdir: join(root, 'dist/core'),
    })
    writeFileSync(join(root, 'package.json'), '{"type":"module"}')
    for (const host of ['agy', 'hermes']) {
      await build({
        entryPoints: ['src/' + host + '/hook-cli.ts'],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
        outfile: host === 'agy' ? join(root, 'dist/agy-plugin/bin/hook.mjs') : hermes,
      })
    }
    const run = () =>
      spawnSync(process.execPath, [script, '--sizes', '10', '--samples', '2'], {
        cwd: root,
        encoding: 'utf8',
        env: {
          SystemRoot: process.env.SystemRoot,
          TEMP: root,
          TMP: root,
          TMPDIR: root,
          HOME: root,
          USERPROFILE: root,
          MEMLOOM_STORE_PATH: join(sentinel, 'override.json'),
          MEMLOOM_DATA_DIR: sentinel,
          DSH_MEMORY_STORE_PATH: join(sentinel, 'dsh.json'),
          DSH_MEMORY_DATA_DIR: sentinel,
          HERMES_HOME: sentinel,
          MEMLOOM_GLOBAL_STORE_PATH: join(sentinel, 'global.json'),
        },
      })
    const result = run()
    expect(readdirSync(sentinel)).toEqual([])
    expect(result.status, result.stderr + result.stdout).toBe(0)
    const report = JSON.parse(result.stdout) as {
      groups: Array<{ samples: number; queryP95Ms: number; totalP95Ms: number; avgBytes: number }>
    }
    expect(report.groups).toHaveLength(6)
    for (const row of report.groups) {
      expect(row.samples).toBe(2)
      expect(row.queryP95Ms).toBeGreaterThan(0)
      expect(row.queryP95Ms).toBeLessThan(row.totalP95Ms)
      expect(row.avgBytes).toBeGreaterThan(0)
    }
    writeFileSync(hermes, 'process.stdout.write("{}")')
    expect(run().status).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 60000)
