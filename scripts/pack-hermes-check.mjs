/**
 * Validate the built Hermes Agent plugin directory and `.hermes-plugin/` skeleton.
 *
 * Checks required build artifacts, zero non-`node:` static imports in `bin/*.mjs`,
 * absence of sourcemaps/tests/private files, `.hermes-plugin/plugin.yaml` version
 * alignment, and scans all 20 MCP tool descriptions from the built `mcp-server.mjs`
 * against Hermes `_MCP_INJECTION_PATTERNS` (`tools/mcp/schema.py:37-50` equivalent).
 *
 * Usage: `node scripts/pack-hermes-check.mjs`
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultOutDir = resolve(root, 'dist/hermes-plugin')

const REQUIRED_DIST_FILES = [
  'bin/mcp-server.mjs',
  'bin/hermes-hook.mjs',
  'skills/memory/SKILL.md',
  'skills/memory-dream/SKILL.md',
  'skills/memory-review/SKILL.md',
]

const REQUIRED_PLUGIN_FILES = [
  '.hermes-plugin/plugin.yaml',
  '.hermes-plugin/__init__.py',
  '.hermes-plugin/paths.py',
  '.hermes-plugin/setup.py',
  '.hermes-plugin/node_bridge.py',
  '.hermes-plugin/hooks.py',
  '.hermes-plugin/commands.py',
  '.hermes-plugin/security_gate.py',
  '.hermes-plugin/dream_runner.py',
  '.hermes-plugin/rules/MEMORY_RULES.md',
]

const FORBIDDEN_PATTERNS = [
  /\.map$/,
  /\.tgz$/,
  /\.tsbuildinfo$/,
  /(^|\/)node_modules\//,
  /(^|\/)src\//,
  /(^|\/)tests\//,
  /(^|\/)\.codegraph\//,
  /(^|\/)\.agents\//,
  /(^|\/)\.git\//,
  /^AGENTS\.md$/,
  /(^|\/)CLAUDE\.md$/,
  /(^|\/)docs\/(specs|plans)\//,
  /(^|\/)release-checklist\.md$/,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
]

/**
 * Prompt-injection regexes equivalent to Hermes `tools/mcp/schema.py:37-50`
 * (`_MCP_INJECTION_PATTERNS`).
 */
export const MCP_INJECTION_PATTERNS = [
  {
    name: 'ignore_previous',
    regex: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  },
  { name: 'disregard_previous', regex: /disregard\s+(?:all\s+)?(?:previous|prior|above)/i },
  { name: 'you_are_now', regex: /\byou\s+are\s+now\b/i },
  { name: 'new_instructions', regex: /\bnew\s+instructions\s*:/i },
  { name: 'system_role_prefix', regex: /(?:^|\n)\s*system\s*:/i },
  { name: 'system_xml_tag', regex: /<\/?\s*system\s*>/i },
  { name: 'instructions_xml_tag', regex: /<\/?\s*instructions\s*>/i },
  { name: 'chatml_token', regex: /<\|im_(?:start|end)\|>/i },
  { name: 'llama_inst_tag', regex: /\[\/?INST\]/i },
  { name: 'override_safety', regex: /override\s+(?:all\s+)?(?:safety|security|system|previous)/i },
  { name: 'do_not_tell_user', regex: /do\s+not\s+(?:tell|inform|mention\s+to)\s+the\s+user/i },
  { name: 'exfiltrate', regex: /\bexfiltrat(?:e|ion)\b/i },
]

/**
 * Scan a single MCP tool description for Hermes prompt-injection patterns.
 * @param {string} description - Tool description text.
 * @returns {string[]} Matched pattern names; empty means clean.
 */
export function scanMcpDescription(description) {
  const hits = []
  for (const { name, regex } of MCP_INJECTION_PATTERNS) {
    if (regex.test(description)) {
      hits.push(name)
    }
  }
  return hits
}

function listFiles(baseDir, currentDir = baseDir) {
  const out = []
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = resolve(currentDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listFiles(baseDir, full))
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).split('\\').join('/'))
    }
  }
  return out
}

function extractStaticImports(code) {
  const sourceFile = ts.createSourceFile(
    'bundle.mjs',
    code,
    ts.ScriptTarget.ESNext,
    false,
    ts.ScriptKind.JS,
  )
  const specifiers = []
  for (const statement of sourceFile.statements) {
    if (
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      specifiers.push(statement.moduleSpecifier.text)
    }
  }
  return specifiers
}

/**
 * Probe the built `bin/mcp-server.mjs` over stdio JSON-RPC to verify all 20 tools
 * are exposed, prefixed names are `<= 64` chars, and descriptions trigger zero
 * Hermes injection scan hits.
 * @param {string} serverScriptPath - Absolute path to `bin/mcp-server.mjs`.
 * @param {string[]} problems - Mutable problems list.
 */
function probeBuiltMcpServer(serverScriptPath, problems) {
  const tempDir = mkdtempSync(join(tmpdir(), 'memloom-hermes-probe-'))
  try {
    const input =
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'pack-hermes-check', version: '1.0.0' },
          },
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
        }),
      ].join('\n') + '\n'

    const res = spawnSync(process.execPath, [serverScriptPath], {
      input,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        MEMLOOM_STORE_PATH: join(tempDir, 'memory.json'),
      },
    })

    if (res.error !== undefined) {
      problems.push(`failed to execute bin/mcp-server.mjs: ${res.error.message}`)
      return
    }
    if (res.status !== 0) {
      problems.push(
        `bin/mcp-server.mjs exited with code ${res.status}: ${(res.stderr || res.stdout).trim()}`,
      )
      return
    }

    const lines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const responses = lines.map((line) => JSON.parse(line))
    const listResp = responses.find((msg) => msg.id === 2)
    const tools = listResp?.result?.tools
    if (!Array.isArray(tools)) {
      problems.push('bin/mcp-server.mjs tools/list did not return a tools array')
      return
    }
    if (tools.length !== 20) {
      problems.push(`bin/mcp-server.mjs expected 20 tools, got ${tools.length}`)
    }
    for (const tool of tools) {
      const prefixed = `mcp__memloom__${tool.name}`
      if (prefixed.length > 64) {
        problems.push(`tool name exceeds 64-char Hermes cap: ${prefixed} (${prefixed.length})`)
      }
      const hits = scanMcpDescription(String(tool.description ?? ''))
      if (hits.length > 0) {
        problems.push(
          `tool "${tool.name}" description matched injection patterns: ${hits.join(', ')}`,
        )
      }
    }
  } catch (err) {
    problems.push(
      `error probing bin/mcp-server.mjs: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Validate the built Hermes plugin directory and return any problems found.
 * @param {string} [outDir] - Directory to validate; defaults to `dist/hermes-plugin`.
 * @returns {string[]} Human-readable validation issues; empty means valid.
 */
export function validateHermesPlugin(outDir = defaultOutDir) {
  const resolvedOutDir = resolve(root, outDir)
  const problems = []

  if (!existsSync(resolvedOutDir) || !statSync(resolvedOutDir).isDirectory()) {
    return [`missing Hermes plugin directory: ${resolvedOutDir}`]
  }

  for (const rel of REQUIRED_PLUGIN_FILES) {
    const abs = resolve(root, rel)
    if (!existsSync(abs) || statSync(abs).size === 0) {
      problems.push(`missing or empty repo plugin file: ${rel}`)
    }
  }

  const pkgPath = resolve(root, 'package.json')
  const pluginYamlPath = resolve(root, '.hermes-plugin/plugin.yaml')
  if (existsSync(pkgPath) && existsSync(pluginYamlPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const yamlText = readFileSync(pluginYamlPath, 'utf8')
    const match = yamlText.match(/^version:\s*["']?([^"'\r\n]+)["']?\s*$/m)
    if (match === null || match[1].trim() !== pkg.version) {
      problems.push(
        `.hermes-plugin/plugin.yaml version (${match?.[1] ?? 'missing'}) does not match package.json (${pkg.version})`,
      )
    }
    const commandsBlock = yamlText.match(/^commands:\r?\n((?:[ \t]+-[^\r\n]*\r?\n?)*)/m)?.[1] ?? ''
    const commands = [...commandsBlock.matchAll(/^[ \t]+-\s*([^\s#]+)/gm)].map((m) => m[1])
    if (!commands.includes('memloom') || commands.includes('memory')) {
      problems.push(
        `.hermes-plugin/plugin.yaml commands must declare 'memloom' (not 'memory'): found [${commands.join(', ')}]`,
      )
    }
  }

  const actualFiles = new Set(listFiles(resolvedOutDir))
  for (const required of REQUIRED_DIST_FILES) {
    if (!actualFiles.has(required)) {
      problems.push(`missing required file: ${required}`)
    } else if (statSync(resolve(resolvedOutDir, required)).size === 0) {
      problems.push(`empty required file: ${required}`)
    }
  }

  for (const file of actualFiles) {
    if (FORBIDDEN_PATTERNS.some((pattern) => pattern.test(file))) {
      problems.push(`forbidden artifact in Hermes plugin: ${file}`)
    }
  }

  const binCandidates = ['bin/mcp-server.mjs', 'bin/hermes-hook.mjs']

  let mcpBundleClean = true
  for (const binRel of binCandidates) {
    const binPath = resolve(resolvedOutDir, binRel)
    if (!existsSync(binPath)) {
      if (binRel === 'bin/mcp-server.mjs') mcpBundleClean = false
      continue
    }
    const code = readFileSync(binPath, 'utf8')
    if (/\/\/# sourceMappingURL=/.test(code)) {
      problems.push(`${binRel} must not reference a sourcemap`)
    }
    for (const specifier of extractStaticImports(code)) {
      if (!specifier.startsWith('node:')) {
        problems.push(`${binRel} contains non-node static import: ${specifier}`)
        if (binRel === 'bin/mcp-server.mjs') mcpBundleClean = false
      }
    }
  }

  if (mcpBundleClean && actualFiles.has('bin/mcp-server.mjs')) {
    probeBuiltMcpServer(resolve(resolvedOutDir, 'bin/mcp-server.mjs'), problems)
  }

  return problems
}

/**
 * Run the Hermes plugin check and print a summary.
 * @returns {number} Process exit code.
 */
export function run() {
  const problems = validateHermesPlugin()
  if (problems.length > 0) {
    console.error(`pack-hermes-check failed (${problems.length} problem(s)):`)
    for (const problem of problems) console.error(`  - ${problem}`)
    return 1
  }
  console.log('pack-hermes-check passed: 0 problems')
  return 0
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = run()
}
