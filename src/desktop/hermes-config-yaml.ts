import { readFileWithRetry, writeFileAtomic } from '../agy/storage.ts'
import { OperationError } from '../core/operations.ts'
import { HERMES_REASONING_EFFORTS } from '../hermes/reasoning-efforts.ts'

export { HERMES_REASONING_EFFORTS } from '../hermes/reasoning-efforts.ts'

export interface HermesMcpServerEntry {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly timeout: number
}

export interface HermesAuxDreamPatch {
  readonly mode?: 'follow-session' | 'fixed'
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string | null
}

export interface HermesConfigYamlProbe {
  readonly exists: boolean
  readonly malformed: boolean
  readonly mcpConfigured: boolean
  readonly memloomDataDir?: string
  readonly detail?: string
}

interface MappingEntry {
  readonly start: number
  readonly end: number
  readonly indent: number
  readonly key: string
  readonly value: string
  readonly comment: string
}

interface PreparedYaml {
  readonly text: string
  readonly changed: boolean
}

const KEY = /^ *("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^"'#[\]{},\s][^:]*?) *:(?=\s|$)(.*)$/

function yamlError(filePath: string, detail: string): OperationError {
  return new OperationError(
    'MEMORY_INVALID_CONFIG',
    'Invalid Hermes YAML in ' + filePath + ': ' + detail,
  )
}

function scalar(value: string): string {
  if (value.startsWith("'")) {
    if (!/^'(?:''|[^'])*'$/.test(value)) throw new Error('Invalid single-quoted scalar')
    return value.slice(1, -1).replaceAll("''", "'")
  }
  if (value.startsWith('"')) return JSON.parse(value) as string
  return value
}

// A comment can start only after whitespace and outside a quoted scalar.
function splitComment(value: string): { value: string; comment: string } {
  const quoted = value.startsWith('"')
    ? /^"(?:\\.|[^"\\])*"/.exec(value)?.[0]
    : /^'(?:''|[^'])*'/.exec(value)?.[0]
  const start = quoted?.length ?? 0
  const match = /(^|\s)(#.*)$/.exec(value.slice(start))
  const offset = match === null ? value.length : start + match.index
  return { value: value.slice(0, offset).trimEnd(), comment: value.slice(offset).trimStart() }
}

function isTrivia(line: string): boolean {
  return line.trim() === '' || line.trimStart().startsWith('#')
}

function isEmptyValue(value: string): boolean {
  return value === '' || value === '~' || /^(\{\s*\}|null)$/i.test(value)
}

/** Track quoted/flow values and block scalar bodies without parsing unrelated YAML. */
function yamlValueContinuations(lines: string[], filePath: string): Set<number> {
  const continuation = new Set<number>()
  const closers: string[] = []
  let quote = ''
  let flowTokenStart = true
  let valueStart = 0
  let block: { headerIndent: number; contentIndent?: number } | undefined

  const fail = () => {
    throw yamlError(filePath, 'unterminated or malformed YAML value on line ' + (valueStart + 1))
  }

  for (const [index, line] of lines.entries()) {
    const text = line.trim()
    const indent = /^ */.exec(line)![0].length
    if (block !== undefined) {
      if (text === '' || indent >= (block.contentIndent ?? block.headerIndent + 1)) {
        if (text !== '') block.contentIndent ??= indent
        continuation.add(index)
        continue
      }
      block = undefined
    }

    let value: string
    if (quote !== '' || closers.length > 0) {
      continuation.add(index)
      value = text
    } else {
      if (isTrivia(line)) continue
      const item = text.replace(/^(?:-\s+)+/, '')
      const mapping = KEY.exec(item)
      value = (mapping?.[2] ?? (item !== text ? item : '')).trimStart()
      // An anchored or tagged scalar still uses indentation and quoting rules.
      value = value.replace(/^(?:[&!]\S+\s+)+/, '')
      valueStart = index
      const indicator = /^[|>]([+-]?[1-9]|[1-9]?[+-])?(?:\s+#.*)?$/.exec(value)
      if (indicator !== null) {
        const valueIndent = indent + (mapping === null ? 0 : text.length - item.length)
        const width = /\d/.exec(indicator[1] ?? '')?.[0]
        block = {
          headerIndent: valueIndent,
          ...(width !== undefined ? { contentIndent: valueIndent + Number(width) } : {}),
        }
        continue
      }
      if (!/^["'[{]/.test(value)) continue
      flowTokenStart = true
    }

    for (let offset = 0; offset < value.length; offset++) {
      const char = value[offset]!
      const following = value[offset + 1]
      if (quote !== '') {
        if (quote === '"' && char === '\\') {
          offset++
        } else if (quote === "'" && char === "'" && following === "'") {
          offset++
        } else if (char === quote) {
          quote = ''
          if (closers.length === 0) {
            if (!/^(?:\s+#.*)?\s*$/.test(value.slice(offset + 1))) fail()
            break
          }
        }
      } else if (char === '#' && (offset === 0 || /\s/.test(value[offset - 1]!))) {
        break
      } else if (char === '[' || char === '{') {
        closers.push(char === '[' ? ']' : '}')
        flowTokenStart = true
      } else if (char === ']' || char === '}') {
        if (closers.pop() !== char) fail()
        if (closers.length === 0) {
          if (!/^(?:\s+#.*)?\s*$/.test(value.slice(offset + 1))) fail()
          break
        }
        flowTokenStart = false
      } else if (char === ',' || char === ':') {
        flowTokenStart = true
      } else if (!/\s/.test(char)) {
        if (flowTokenStart && (char === '"' || char === "'")) quote = char
        flowTokenStart = false
      }
    }
  }
  if (quote !== '' || closers.length > 0) fail()
  return continuation
}

/** Index only the block mappings Memloom needs, retaining all original lines. */
class HermesYaml {
  private readonly lines: string[]
  private readonly eol: string
  private readonly bom: string
  private readonly rootEnd: number
  private readonly root: MappingEntry[]
  private readonly emptyRoot: number | undefined
  private readonly continuation: Set<number>

  constructor(
    text: string,
    private readonly filePath: string,
  ) {
    this.bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
    this.lines = text.slice(this.bom.length).match(/[^\r\n]+(?:\r\n|[\r\n])?|\r\n|[\r\n]/g) ?? []
    this.eol = /\r\n|[\r\n]/.exec(text)?.[0] ?? '\n'
    this.continuation = yamlValueContinuations(this.lines, filePath)
    this.rootEnd = this.lines.length
    const first = this.lines.findIndex((line) => !isTrivia(line))
    const start = first >= 0 && /^---(?:\s+#.*)?\s*$/.test(this.lines[first]!) ? first + 1 : 0
    const footer = this.lines.findIndex(
      (line, index) =>
        index >= start && !this.continuation.has(index) && /^\.\.\.(?:\s+#.*)?\s*$/.test(line),
    )
    if (footer >= 0) {
      if (this.lines.slice(footer + 1).some((line) => !isTrivia(line))) {
        this.fail('expected a single YAML mapping document')
      }
      this.rootEnd = footer
    }
    const content = this.lines.slice(start, this.rootEnd).filter((line) => !isTrivia(line))
    if (content.length === 1 && /^\{\s*\}(?:\s+#.*)?\s*$/.test(content[0]!)) {
      this.emptyRoot = this.lines.indexOf(content[0]!, start)
      this.root = []
    } else {
      this.root = this.entries(start, this.rootEnd, 0)
    }
  }

  private fail(detail: string): never {
    throw yamlError(this.filePath, detail)
  }

  private entries(start: number, end: number, indent: number): MappingEntry[] {
    const entries: MappingEntry[] = []
    const seen = new Set<string>()
    let entry: Omit<MappingEntry, 'end'> | undefined
    let lastContent = start - 1
    for (let index = start; index < end; index++) {
      const line = this.lines[index]!
      if (this.continuation.has(index)) {
        lastContent = index
        continue
      }
      if (isTrivia(line)) continue
      const spaces = /^ */.exec(line)![0].length
      // PyYAML emits indentless sequences under a mapping key.
      if (
        spaces > indent ||
        (spaces === indent && /^-(?:\s|$)/.test(line.slice(indent)) && entry?.value === '')
      ) {
        if (entry === undefined) this.fail('expected a YAML block mapping on line ' + (index + 1))
        lastContent = index
        continue
      }
      const match = KEY.exec(line.trimEnd())
      if (spaces !== indent || match === null || /^[-?:](?:\s|$)/.test(line.slice(indent))) {
        this.fail('expected a YAML mapping key on line ' + (index + 1))
      }
      if (match[1] === '<<') this.fail('unsupported YAML merge key on line ' + (index + 1))
      if (entry !== undefined) entries.push({ ...entry, end: lastContent + 1 })
      let key: string
      try {
        key = scalar(match[1]!)
      } catch {
        this.fail('invalid YAML mapping key on line ' + (index + 1))
      }
      if (seen.has(key)) this.fail('duplicate YAML mapping key on line ' + (index + 1))
      seen.add(key)
      entry = { start: index, indent, key, ...splitComment(match[2]!.trimStart()) }
      lastContent = index
    }
    if (entry !== undefined) entries.push({ ...entry, end: lastContent + 1 })
    return entries
  }

  children(entry: MappingEntry | undefined): MappingEntry[] {
    if (entry === undefined) return []
    if (!isEmptyValue(entry.value) || (entry.value !== '' && entry.end > entry.start + 1)) {
      this.fail('expected ' + entry.key + ' to be a YAML block mapping')
    }
    for (let index = entry.start + 1; index < entry.end; index++) {
      const line = this.lines[index]!
      if (isTrivia(line)) continue
      const indent = /^ */.exec(line)![0].length
      if (indent <= entry.indent) this.fail('expected ' + entry.key + ' to be a YAML block mapping')
      return this.entries(index, entry.end, indent)
    }
    return []
  }

  section(name: string): MappingEntry | undefined {
    return this.root.find((entry) => entry.key === name)
  }

  readScalar(entry: MappingEntry | undefined): string | undefined {
    if (entry === undefined || isEmptyValue(entry.value)) return undefined
    if (entry.end > entry.start + 1 || /^[|>&*![{]/.test(entry.value)) {
      this.fail('expected ' + entry.key + ' to be a YAML string scalar')
    }
    try {
      return scalar(entry.value)
    } catch {
      this.fail('invalid YAML string scalar for ' + entry.key)
    }
  }

  update(
    sectionName: string,
    key: string,
    render?: (indent: number, existing: MappingEntry | undefined) => string[],
  ): void {
    const section = this.section(sectionName)
    const siblings = this.children(section)
    const existing = siblings.find((entry) => entry.key === key)
    this.children(existing)
    if (render === undefined && existing === undefined) return

    const rendered = render?.(siblings[0]?.indent ?? 2, existing) ?? []
    if (existing !== undefined) {
      const comments = this.comments(existing)
      if (rendered.length > 0 && existing.comment !== '') {
        rendered[0] += ' ' + existing.comment
        comments.shift()
      }
      this.splice(existing.start, existing.end, [...rendered, ...comments])
      if (rendered.length === 0 && section !== undefined && siblings.length === 1) {
        const comment = section.comment === '' ? '' : ' ' + section.comment
        this.splice(section.start, section.start + 1, [sectionName + ': {}' + comment])
      }
    } else if (section === undefined) {
      if (this.emptyRoot === undefined) {
        this.splice(this.rootEnd, this.rootEnd, [sectionName + ':', ...rendered])
      } else {
        const { comment } = splitComment(this.lines[this.emptyRoot]!.trimEnd())
        const comments = comment === '' ? [] : [comment]
        this.splice(this.emptyRoot, this.emptyRoot + 1, [
          ...comments,
          sectionName + ':',
          ...rendered,
        ])
      }
    } else {
      if (section.value !== '') {
        const comment = section.comment === '' ? '' : ' ' + section.comment
        this.splice(section.start, section.end, [sectionName + ':' + comment, ...rendered])
      } else {
        this.splice(section.end, section.end, rendered)
      }
    }
  }

  private comments(entry: MappingEntry): string[] {
    const comments: string[] = []
    for (let index = entry.start; index < entry.end; index++) {
      if (this.continuation.has(index)) continue
      const text = this.lines[index]!.trimEnd()
      const match = KEY.exec(text)
      const value = match?.[2] ?? text.trimStart().replace(/^-\s*/, '')
      const { comment } = splitComment(value.trimStart())
      if (comment !== '') comments.push(' '.repeat(/^ */.exec(text)![0].length) + comment)
    }
    return comments
  }

  private splice(start: number, end: number, lines: string[]): void {
    const previous = this.lines[start - 1]
    if (lines.length > 0 && previous !== undefined && !/[\r\n]$/.test(previous)) {
      this.lines[start - 1] += this.eol
    }
    this.lines.splice(start, end - start, ...lines.map((line) => line + this.eol))
  }

  text(): string {
    return this.bom + this.lines.join('')
  }
}

function prepared(existingText: string, yaml: HermesYaml): PreparedYaml {
  const text = yaml.text()
  return { text, changed: text !== existingText }
}

export function prepareUpsertHermesMcpBlock(
  existingText: string,
  entry: HermesMcpServerEntry,
  filePathForError: string,
): PreparedYaml {
  const yaml = new HermesYaml(existingText, filePathForError)
  yaml.update('mcp_servers', 'memloom', (indent) => {
    const prefix = ' '.repeat(indent + 2)
    const env = Object.entries(entry.env)
    return [
      ' '.repeat(indent) + 'memloom:',
      prefix + 'command: ' + JSON.stringify(entry.command),
      prefix + (entry.args.length === 0 ? 'args: []' : 'args:'),
      ...entry.args.map((arg) => prefix + '  - ' + JSON.stringify(arg)),
      prefix + (env.length === 0 ? 'env: {}' : 'env:'),
      ...env.map(([key, value]) => {
        const plain =
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !/^(null|true|false|yes|no|on|off)$/i.test(key)
        const yamlKey = plain ? key : JSON.stringify(key)
        return prefix + '  ' + yamlKey + ': ' + JSON.stringify(value)
      }),
      prefix + 'timeout: ' + entry.timeout,
    ]
  })
  return prepared(existingText, yaml)
}

export function prepareRemoveHermesConfigBlocks(
  existingText: string,
  filePathForError: string,
): PreparedYaml {
  const yaml = new HermesYaml(existingText, filePathForError)
  yaml.update('auxiliary', 'memloom_dream')
  const next = new HermesYaml(yaml.text(), filePathForError)
  next.update('mcp_servers', 'memloom')
  return prepared(existingText, next)
}

/** The local aliases use the OpenAI-compatible endpoint without borrowing credentials. */
export function readLocalDreamEndpoint(
  text: string,
  file: string,
  provider: string,
  model: string,
): string | undefined {
  if (!['ollama', 'vllm', 'llamacpp'].includes(provider) || !/^[a-zA-Z0-9_.:/-]+$/.test(model))
    return
  const yaml = new HermesYaml(text, file)
  const block = yaml
    .children(yaml.section('auxiliary'))
    .find((entry) => entry.key === 'memloom_dream')
  const entries = yaml.children(block)
  if (
    entries.some(
      (entry) =>
        !['provider', 'model', 'base_url', 'timeout', 'reasoning_effort'].includes(entry.key),
    )
  )
    return
  const read = (key: string) => yaml.readScalar(entries.find((entry) => entry.key === key))
  if (read('provider') !== provider || read('model') !== model) return
  const base = read('base_url')
  if (!base || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1\/?$/.test(base)) return
  const url = new URL(base)
  if (!url.port) return
  return url.origin + '/v1/chat/completions'
}

export function prepareSyncHermesDreamAuxBlock(
  existingText: string,
  patch: HermesAuxDreamPatch,
  filePathForError: string,
): PreparedYaml {
  const yaml = new HermesYaml(existingText, filePathForError)
  const effort = patch.reasoningEffort?.trim().toLowerCase()
  if (effort && !HERMES_REASONING_EFFORTS.includes(effort)) {
    throw yamlError(filePathForError, 'invalid reasoning_effort')
  }
  yaml.update('auxiliary', 'memloom_dream', (indent, existing) => {
    const entries = yaml.children(existing)
    const read = (key: string) => yaml.readScalar(entries.find((entry) => entry.key === key))
    const prefix = ' '.repeat(indent + 2)
    const provider =
      patch.mode === 'follow-session'
        ? 'auto'
        : (patch.provider?.trim() ?? read('provider')) || 'auto'
    const model =
      patch.mode === 'follow-session' ? '' : (patch.model?.trim() ?? read('model') ?? '')
    const reasoning = patch.reasoningEffort === undefined ? read('reasoning_effort') : effort
    const timeout = entries.find((entry) => entry.key === 'timeout')?.value ?? '120'
    if (!/^\d+$/.test(timeout)) throw yamlError(filePathForError, 'invalid memloom_dream timeout')
    return [
      ' '.repeat(indent) + 'memloom_dream:',
      prefix + 'provider: ' + JSON.stringify(provider),
      prefix + 'model: ' + JSON.stringify(model),
      ...(provider === read('provider') && read('base_url')
        ? [prefix + 'base_url: ' + JSON.stringify(read('base_url'))]
        : []),
      ...(reasoning ? [prefix + 'reasoning_effort: ' + JSON.stringify(reasoning)] : []),
      prefix + 'timeout: ' + timeout,
    ]
  })
  return prepared(existingText, yaml)
}

export async function writeHermesConfigYamlAtomic(
  configYamlPath: string,
  nextText: string,
  expectedText?: string | null,
): Promise<{ readonly backupPath?: string }> {
  const readOriginal = async (): Promise<Buffer | undefined> => {
    try {
      return await readFileWithRetry(configYamlPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    }
  }
  const expectedBytes = typeof expectedText === 'string' ? Buffer.from(expectedText) : undefined
  const assertExpected = (original: Buffer | undefined): void => {
    if (expectedText === undefined) return
    const matches =
      expectedBytes === undefined ? original === undefined : original?.equals(expectedBytes)
    if (!matches) throw yamlError(configYamlPath, 'file changed while preparing the update')
  }
  const original = await readOriginal()
  assertExpected(original)
  const backupPath = original === undefined ? undefined : configYamlPath + '.memloom.bak'
  if (original !== undefined && backupPath !== undefined) {
    await writeFileAtomic(backupPath, original)
    if (expectedText !== undefined) assertExpected(await readOriginal())
  }
  await writeFileAtomic(configYamlPath, nextText)
  return backupPath === undefined ? {} : { backupPath }
}

export async function probeHermesConfigYaml(
  configYamlPath: string,
): Promise<HermesConfigYamlProbe> {
  try {
    const yaml = new HermesYaml(
      (await readFileWithRetry(configYamlPath)).toString('utf8'),
      configYamlPath,
    )
    const server = yaml
      .children(yaml.section('mcp_servers'))
      .find((entry) => entry.key === 'memloom')
    const fields = yaml.children(server)
    const env = fields.find((entry) => entry.key === 'env')
    const dataDir = yaml.readScalar(
      yaml.children(env).find((entry) => entry.key === 'MEMLOOM_DATA_DIR'),
    )
    return {
      exists: true,
      malformed: false,
      mcpConfigured: fields.length > 0,
      ...(dataDir ? { memloomDataDir: dataDir } : {}),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, malformed: false, mcpConfigured: false }
    }
    return {
      exists: true,
      malformed: true,
      mcpConfigured: false,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}
