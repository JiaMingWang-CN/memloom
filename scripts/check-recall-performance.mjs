#!/usr/bin/env node
/**
 * Recall performance benchmark across DSH, AGY, and Hermes host paths.
 *
 * Usage:
 *   node scripts/check-recall-performance.mjs --sizes 100,1000 --samples 30
 *
 * Uses synthetic memories in an isolated temporary directory and never touches
 * real user profiles or calls external models. Timeouts are retained in the
 * denominator when computing percentiles.
 */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeWorkspaceKey } from '../dist/core/workspace.js'
import { SearchIndex } from '../dist/core/search.js'
import { renderBaseline } from '../dist/core/indexing.js'
import { selectTurn } from '../dist/core/turn-recall.js'

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const AGY_HOOK_BIN = path.join(REPO_ROOT, 'dist', 'agy-plugin', 'bin', 'hook.mjs')
const HERMES_HOOK_BIN = path.join(REPO_ROOT, 'dist', 'hermes-plugin', 'bin', 'hermes-hook.mjs')
const SOFT_TIMEOUT_MS = 500
const HARD_TIMEOUT_MS = 5000

function parseArgs(argv) {
  let sizes = [100, 1000]
  let samples = 30
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--sizes' && argv[i + 1]) {
      sizes = argv[++i]
        .split(',')
        .map((v) => Number.parseInt(v.trim(), 10))
        .filter((v) => Number.isFinite(v) && v > 0)
    } else if (arg === '--samples' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10)
      if (Number.isFinite(n) && n > 0) samples = n
    }
  }
  return { sizes, samples }
}

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(3))
}

function buildSyntheticMemories(count, workspaceKey, nowIso) {
  const records = []
  for (let i = 0; i < count; i++) {
    const isLayout = i % 10 === 0
    const isRelease = i % 10 === 1
    const topic = isLayout
      ? `desktop layout spacing panel grid ${i}`
      : isRelease
        ? `release packaging bundle tarball ${i}`
        : `module guideline checklist note ${i}`
    const label = isLayout
      ? `Desktop layout rule ${i}`
      : isRelease
        ? `Release rule ${i}`
        : `Workspace note ${i}`
    const title = queryFor(i) + ' ' + label
    const body = isLayout
      ? `Keep desktop layout panels aligned with consistent spacing and never drop safety notices. Reference ${topic}.`
      : isRelease
        ? `Verify bundle contents before release and never publish private docs. Reference ${topic}.`
        : `Synthetic memory item ${i} covering ${topic} for cross-host recall benchmarking.`
    const contentHash = createHash('sha256').update(`${title}\n${body}`).digest('hex')
    records.push({
      id: `mem-${String(i).padStart(5, '0')}`,
      type: i % 7 === 0 ? 'wiki' : 'lesson',
      title,
      body,
      scope: { kind: 'workspace', key: workspaceKey, root: workspaceKey },
      tags: isLayout ? ['layout', 'desktop'] : isRelease ? ['release'] : ['synthetic'],
      importance: 0.5,
      confidence: 0.9,
      status: 'active',
      origin: 'user',
      ownership: 'user',
      pinned: false,
      contentRevision: 1,
      statsRevision: 0,
      matchCount: 0,
      useCount: 0,
      sourceEpisodeIds: [],
      sourceRefs: [],
      supersedes: [],
      contentHash,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
  }
  return records
}

function buildEmptyStorePayload(memories) {
  const byId = Object.fromEntries(memories.map((m) => [m.id, m]))
  return {
    name: 'memory',
    version: 1,
    memories: byId,
    episodes: {},
    dreams: {},
    audit: {},
    operations: {},
    session_cursors: {},
  }
}

function stats(host, size, mode, rows) {
  const times = rows.filter((r) => r.timeout).length
  const out = {
    host,
    size,
    mode,
    samples: rows.length,
    timeouts: times,
    timeoutRate: times / rows.length,
    avgBytes: rows.reduce((n, r) => n + r.bytes, 0) / rows.length,
    modelCalls: 0,
    failedSamples: rows.filter((r) => r.error).length,
    firstError: rows.find((r) => r.error)?.error,
  }
  for (const key of ['startup', 'lock', 'storeVerify', 'query', 'render', 'total']) {
    const values = rows.map((row) => row[key]).filter((value) => value !== null)
    for (const p of [50, 95])
      out[key + 'P' + p + 'Ms'] = values.length ? percentile(values, p) : null
  }
  return out
}

function queryFor(index) {
  return 'benchitem' + index
}

function runDshBenchmark(size, samples, mode, workspaceKey, now) {
  const records = buildSyntheticMemories(size, workspaceKey, now.toISOString())
  const index = new SearchIndex({ defaultLimit: 20 })
  if (mode === 'warm') index.rebuild(records)
  const service = {
    activeInScope: () => records,
    search: (req) => index.search(req),
    read: (id) => records.find((r) => r.id === id),
  }
  const rows = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    if (mode === 'cold') index.rebuild(records)
    const ready = performance.now()
    const snapshot = selectTurn({
      service,
      queryText: queryFor(i),
      workspaceKey,
      botKey: null,
      visible: new Map(),
      progress: false,
      now: () => now,
      indexMaxBytes: 4096,
    })
    const ranked = performance.now()
    const rendered = renderBaseline(snapshot, 4096)
    const end = performance.now()
    rows.push({
      startup: ready - start,
      lock: null,
      storeVerify: null,
      query: ranked - ready,
      render: end - ranked,
      total: end - start,
      bytes: Buffer.byteLength(rendered),
      timeout: ranked - ready > SOFT_TIMEOUT_MS || end - start > HARD_TIMEOUT_MS,
      error: rendered.includes(records[i].id) ? undefined : 'missing DSH hit',
    })
  }
  return {
    ...stats('dsh', size, mode, rows),
    measurement: 'resident index, cold rebuild or warm reuse; no file lock or storage I/O',
  }
}

// Instrument only a private copy of the non-minified bundle. Refuse changed
// bundle layouts instead of silently treating process time as query time.
function instrument(bin, host, dir) {
  let code = fs.readFileSync(bin, 'utf8')
  const functions = {
    lock: ['acquireSessionLock', 'acquireFileLock'],
    storeVerify: ['reloadFromDisk'],
    query: [
      'turnMatchedIds',
      'selectTurn',
      ...(host === 'hermes' ? ['composeWorkspaceMemoryIndex'] : []),
    ],
    render: ['renderBaseline', 'renderDelta', 'fitReset'],
  }
  const entry = host === 'agy' ? 'runHookCli' : 'runHermesHookCommand'
  const cli = new RegExp('^async function ' + entry + '\\(.*\\) \\{$', 'm')
  if (!cli.test(code)) throw new Error('missing ' + entry)
  code = code.replace(cli, '$&\n__benchClock.startup=performance.now();')
  for (const [stage, names] of Object.entries(functions)) {
    for (const name of names) {
      const pattern = new RegExp(
        '^( *)(?:async )?(?:function )?' + name + '\\([^\\n]*\\) \\{$',
        'gm',
      )
      const hits = [...code.matchAll(pattern)]
      if (hits.length !== 1) throw new Error('expected exactly one ' + name + ' in ' + bin)
      const hit = hits[0]
      const open = hit.index + hit[0].length
      const end = code.indexOf('\n' + hit[1] + '}', open)
      if (end < 0) throw new Error('cannot locate end of ' + name)
      code =
        code.slice(0, open) +
        '\n' +
        hit[1] +
        '  const __stop=__benchStart("' +
        stage +
        '"); try {' +
        code.slice(open, end) +
        '\n' +
        hit[1] +
        '  } finally { __stop() }' +
        code.slice(end)
    }
  }
  const file = path.join(dir, 'hook.mjs')
  const setup = `
 const __benchClock={startup:0,lock:0,storeVerify:0,query:0,render:0}
 let __benchParent
 function __benchStart(stage){
   const parent=__benchParent
   const frame={nested:0}
   __benchParent=frame
   const start=performance.now()
   return ()=>{
     const elapsed=performance.now()-start
     __benchClock[stage]+=elapsed-frame.nested
     if(parent)parent.nested+=elapsed
     __benchParent=parent
   }
 }
 process.once('exit',()=>process.stderr.write('\\nBENCH:'+JSON.stringify(__benchClock)+'\\n'))
 `
  fs.writeFileSync(file, setup + '\n' + code.replace(/^#![^\n]*/, ''))
  return file
}

function runHookSubprocessBenchmark(host, binPath, size, samples, mode, now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memloom-bench-'))
  try {
    const bin = instrument(binPath, host, dir)
    const workspace = path.join(dir, 'ws')
    const home = path.join(dir, 'home')
    const data = path.join(home, 'memloom')
    fs.mkdirSync(workspace)
    fs.mkdirSync(data, { recursive: true })
    const records = buildSyntheticMemories(
      size,
      normalizeWorkspaceKey(workspace),
      now.toISOString(),
    )
    const agy = host === 'agy'
    const store = path.join(data, 'memory.json')
    const shared = path.join(data, 'global.json')
    fs.writeFileSync(agy ? store : shared, JSON.stringify(buildEmptyStorePayload(records)))
    if (!agy) fs.writeFileSync(store, JSON.stringify(buildEmptyStorePayload([])))
    fs.writeFileSync(
      path.join(data, 'config.json'),
      JSON.stringify({ enabled: true, recallMode: 'turn', autoDream: false }),
    )
    // No inherited NODE_OPTIONS, profile overrides or user data roots.
    const env = {
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: home,
      TEMP: dir,
      TMP: dir,
      PLUGIN_DATA: data,
      HERMES_HOME: home,
      MEMLOOM_DATA_DIR: data,
      MEMLOOM_GLOBAL_STORE_PATH: shared,
    }
    function invoke(command, payload) {
      const res = spawnSync(process.execPath, [bin, ...command], {
        env,
        cwd: dir,
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: HARD_TIMEOUT_MS,
      })
      if (res.error) throw res.error
      if (res.status !== 0)
        throw new Error('hook exit ' + res.status + ' ' + res.stderr.slice(0, 260))
      const timing = res.stderr.match(/^BENCH:(.+)$/m)
      if (!timing) throw new Error('missing timings')
      return { out: JSON.parse(res.stdout), clock: JSON.parse(timing[1]) }
    }
    const rows = []
    for (let i = 0; i < samples; i++) {
      const id = mode === 'cold' ? 'cold-' + i : 'warm'
      const query = queryFor(i)
      const payload = agy
        ? {
            hookEventName: 'PreInvocation',
            conversationId: id,
            requestId: 'r' + i,
            workspacePaths: [workspace],
            cwd: workspace,
            lastUserInput: query,
          }
        : {
            sessionId: id,
            turnId: 't' + i,
            cwd: workspace,
            userMessage: query,
            isFirstTurn: mode === 'cold' || i === 0,
          }
      const start = performance.now()
      try {
        const { out, clock } = invoke(agy ? [] : ['pre-llm'], payload)
        const text = agy
          ? out.injectSteps?.map((step) => step.systemMessage.systemMessage).join('\n')
          : out.context
        if (!text?.includes(records[i].id) || clock.query <= 0 || clock.render <= 0)
          throw new Error('missing measured hit ' + query + ' ' + JSON.stringify(clock))
        if (!agy) {
          if (!out.ticket) throw new Error('missing Hermes delivery ticket')
          const ack = invoke(['confirm-delivery'], { ticket: out.ticket })
          if (!ack.out.ok) throw new Error('Hermes confirmation failed')
          for (const key of Object.keys(clock)) clock[key] += ack.clock[key]
        }
        const total = performance.now() - start
        rows.push({
          ...clock,
          total,
          bytes: Buffer.byteLength(text),
          timeout: clock.query > SOFT_TIMEOUT_MS || total > HARD_TIMEOUT_MS,
        })
      } catch (error) {
        const total = performance.now() - start
        rows.push({
          startup: null,
          lock: null,
          storeVerify: null,
          query: error.code === 'ETIMEDOUT' ? HARD_TIMEOUT_MS : null,
          render: null,
          total,
          bytes: 0,
          error: error.message,
          timeout: error.code === 'ETIMEDOUT' || total >= HARD_TIMEOUT_MS,
        })
      }
    }
    return {
      ...stats(host, size, mode, rows),
      measurement:
        'instrumented hook bundle, cold session or warm reuse; includes Hermes confirmation',
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
function main() {
  const { sizes, samples } = parseArgs(process.argv.slice(2))
  if (!sizes.length || sizes.some((size) => size < samples))
    throw new Error('sizes must each cover one unique query per sample')
  const now = new Date('2026-12-19T12:00:00.000Z')
  const workspaceKey = 'c:/bench/memloom'
  const results = []

  for (const size of sizes) {
    for (const mode of ['cold', 'warm']) {
      results.push(runDshBenchmark(size, samples, mode, workspaceKey, now))
      results.push(runHookSubprocessBenchmark('agy', AGY_HOOK_BIN, size, samples, mode, now))
      results.push(runHookSubprocessBenchmark('hermes', HERMES_HOOK_BIN, size, samples, mode, now))
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    sizes,
    samples,
    softTimeoutMs: SOFT_TIMEOUT_MS,
    hardTimeoutMs: HARD_TIMEOUT_MS,
    groups: results,
  }

  if (
    results.some(
      (r) => r.failedSamples || r.queryP95Ms > SOFT_TIMEOUT_MS || r.totalP95Ms > HARD_TIMEOUT_MS,
    )
  )
    process.exitCode = 1
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

main()
