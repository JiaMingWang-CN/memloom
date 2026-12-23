/**
 * Dream system prompt and user-prompt assembly.
 *
 * The dreamer makes exactly one model call with no tools. The system prompt
 * fixes the evidence rules and the output JSON shape; the user prompt carries
 * every claimed episode, the related memories and any pre-computed health
 * checks. Episode summaries are clipped per episode, never by keeping a
 * transcript.
 * @module memloom/core/dream-prompt
 */
import type { EpisodeRecord, MemoryRecord } from '../shared/types.ts'
import { renderDreamHealth, type DreamHealth } from './dream-health.ts'

/** Per-episode prompt budget in UTF-8 bytes. */
export const EPISODE_SUMMARY_BYTES = 2048
/** Maximum number of related memory summaries in one prompt. */
export const RELATED_MEMORY_LIMIT = 20
/** Maximum number of active memories rendered into one organize prompt. */
export const ORGANIZE_RECORD_LIMIT = 60
/** Per-memory body budget in an organize prompt, in UTF-8 bytes. */
const ORGANIZE_BODY_BYTES = 512
const TOOL_ERROR_BYTES = 1024

/** Options for constructing the Dream system prompt. */
export interface DreamSystemPromptOptions {
  /** Whether `worklog` proposals are permitted (`true` by default). */
  allowWorklog?: boolean
  /** Permitted output scopes for multi-scope dream routing. */
  allowedScopes?: readonly ('global' | 'bot' | 'workspace')[]
}

/**
 * Build the system prompt for one dream run, honoring `worklogCapture` and
 * strict high-bar filtering rules.
 */
export function buildDreamSystemPrompt(options?: DreamSystemPromptOptions): string {
  const allowWorklog = options?.allowWorklog !== false
  const allowedScopes = options?.allowedScopes
  const includeScopeField = allowedScopes !== undefined && allowedScopes.length > 1
  const allowProfile = allowedScopes === undefined || allowedScopes.includes('global')
  const typeList = [
    'lesson',
    'wiki',
    'preference',
    ...(allowProfile ? ['profile'] : []),
    ...(allowWorklog ? ['worklog'] : []),
  ]
  const allowedTypes = typeList.join('|')
  const scopeField = includeScopeField ? `"scope":"${allowedScopes.join('|')}",` : ''
  const rules = [
    'You consolidate captured work sessions into durable long-term memories.',
    'Return ONE JSON object and nothing else, with the shape:',
    `{"memories":[{${scopeField}"type":"${allowedTypes}","title":"...","body":"...","summary":"...","confidence":0.0,"importance":0.0,"sourceEpisodeIds":["<episode id>"],"tags":["..."],"supersedes":["..."]}]}`,
    '',
    'Rules you must follow:',
    '- Default to empty output {"memories":[]} whenever episodes contain only routine execution, one-off status updates, transient errors, or facts already covered in Related memories.',
    '- Use only facts supported by the supplied episodes; do not add outside knowledge and do not invent details.',
    '- Content the user stated explicitly is evidence: record it as user stated and cite the supplying episode id in sourceEpisodeIds; do not downgrade it just because no tool output confirms it.',
    '- An assistant claim without a tool result or a user statement behind it is unverified: omit it unless it is an explicit user-confirmed caveat, and mark any remaining caveat unverified in the body.',
    '- Record only what the environment cannot give back: durable lessons, approaches that worked, verified rules, non-trivial pitfalls and active plans; do not store code, file contents, current configuration values, git history, command output, one-off dependency/install/index status snapshots, or unverified hypotheses.',
    '- Never store transient or generic tool errors/retries (e.g. UNKNOWN, FS_NOT_FOUND, FS_EDIT_NOT_FOUND, SEARCH_FAILED, WEB_PROVIDER_ERROR, timeouts, default OS shell), and never store aborted, cancelled, or unfinished tasks.',
    '- Never duplicate or rephrase existing active memories or pending proposals listed in Related memories.',
    '- Never put project constraints, repo conventions, temporary progress, greetings, third-party quotes, or guesses into type "profile". Keep personal preferences, project constraints, and bot-specific conventions strictly separate.',
    '- Never copy, paraphrase or summarize already auto-loaded project instructions or documentation (such as AGENTS.md, CLAUDE.md, README or the injected skills list).',
    '- If an episode only reflects a broad request to perform memory operations and contains no new discoveries, pitfalls, decisions or user corrections, return no memory instead of copying existing docs.',
    '- Record one topic per memory and keep each memory concise and focused; split a memory that mixes topics and never bundle unrelated modules or constraints into one long note.',
    '- Record the lasting rule, not a one-off event.',
    '- Skip parameter constraints already stated in the tool definitions (required parameters, argument formats and return shapes).',
    '- Never write secrets such as API keys, tokens, passwords or private keys; record only where the credential is configured.',
    '- Every memory must include at least one sourceEpisodeIds entry citing a supplied episode; never shorten an episode id.',
    '- Optional summary: provide one concise sentence preserving key conditions, numbers, comparisons, and prohibitions (target 40-80 CJK chars / max 120, or 80-160 non-CJK chars / max 240). Omit or leave empty when unsure; never invent facts.',
    '- Match the primary language of the user messages in the supplied episodes for title, body, and tags (for example, write Chinese titles and bodies for Chinese sessions); keep code identifiers, file paths, CLI commands, error codes, and proper nouns verbatim, and include bilingual keywords in tags when helpful for search.',
    allowWorklog
      ? '- Keep titles short and bodies concise Markdown. Types are profile (user identity/background, global only), preference (stable user preference/rule), lesson (reusable pitfall/rule), wiki (domain/project knowledge) and worklog (daily summary).'
      : '- Do NOT output type "worklog" memories because worklog capture is disabled. Keep titles short and bodies concise Markdown. Types are profile (user identity/background, global only), preference (stable user preference/rule), lesson (reusable pitfall/rule) and wiki (domain/project knowledge).',
    ...(includeScopeField
      ? [
          `- Route each memory to the right scope (${allowedScopes.join(', ')}): use "global" only for profile or cross-bot preferences; use "bot" for bot-specific preferences, lessons, wiki or worklogs; use "workspace" for repository/project lessons, wiki or worklogs shared across bots. Never put profile outside "global" and never supersede a memory from a different scope.`,
        ]
      : []),
  ]
  return rules.join('\n')
}

/** System prompt for every dream run. */
export const DREAM_SYSTEM_PROMPT = buildDreamSystemPrompt()

/** Everything needed to build one dream user prompt. */
export interface DreamPromptInput {
  episodes: EpisodeRecord[]
  related: MemoryRecord[]
  health: DreamHealth
}

/** Clip text to a UTF-8 byte budget without splitting a code point. */
function clip(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let out = ''
  for (const char of text) {
    const width = Buffer.byteLength(char, 'utf8')
    if (bytes + width > maxBytes) break
    out += char
    bytes += width
  }
  return out
}

/** Render one episode with its full identity and evidence metadata. */
function renderEpisode(episode: EpisodeRecord): string {
  const parts = [
    `### episode ${episode.id} (${episode.kind}, sessionId: ${episode.sessionId}, turn: ${episode.turn}, seq ${episode.sourceSeqs.join(',')})`,
  ]
  if (episode.prompt !== undefined) {
    parts.push(`user: ${clip(episode.prompt, EPISODE_SUMMARY_BYTES)}`)
  }
  if (episode.assistantFinal !== undefined) {
    parts.push(`assistant: ${clip(episode.assistantFinal, EPISODE_SUMMARY_BYTES)}`)
  }
  if (episode.correctionText !== undefined) {
    parts.push(`correction: ${clip(episode.correctionText, EPISODE_SUMMARY_BYTES)}`)
  }
  if (episode.toolName !== undefined) parts.push(`tool: ${episode.toolName}`)
  if (episode.toolError !== undefined) {
    parts.push(`error: ${clip(episode.toolError, TOOL_ERROR_BYTES)}`)
  }
  if (episode.files.length > 0) parts.push(`files: ${episode.files.join(', ')}`)
  if (episode.outcome !== undefined) parts.push(`outcome: ${episode.outcome}`)
  return clip(parts.join('\n'), EPISODE_SUMMARY_BYTES)
}

/**
 * System prompt for a full-store organize run. Unlike a dream run it reads only
 * existing memories and must cite the ids it replaces.
 */
export const ORGANIZE_SYSTEM_PROMPT = [
  'You consolidate an existing long-term memory store.',
  'Return ONE JSON object and nothing else, with the shape:',
  '{"memories":[{"type":"lesson|wiki|preference|worklog","title":"...","body":"...","confidence":0.0,"importance":0.0,"supersedes":["<memory id>"],"tags":["..."]}]}',
  '',
  'Rules you must follow:',
  '- Use only facts present in the supplied memories; never add outside knowledge and never invent details.',
  '- Merge duplicate or overlapping memories into one concise memory.',
  '- When memories contradict, keep the most recent, best-supported statement and supersede the rest.',
  '- Every output MUST include a non-empty supersedes array of the exact ids of the memories it replaces.',
  '- Do not output a memory that merely repeats one existing memory; leave memories that need no change untouched.',
  '- One topic per memory; keep titles short and bodies concise Markdown.',
  '- Preserve the primary language of the supplied memories for title, body, and tags; keep code identifiers, file paths, CLI commands, error codes, and proper nouns verbatim.',
  '- Never write secrets such as API keys, tokens, passwords or private keys; record only where the credential is configured.',
].join('\n')

/** Everything needed to build one organize user prompt. */
export interface OrganizePromptInput {
  records: MemoryRecord[]
}

/** Build the user prompt for one organize call. */
export function buildOrganizePrompt(input: OrganizePromptInput): string {
  const lines: string[] = ['## Existing memories']
  const records = input.records.slice(0, ORGANIZE_RECORD_LIMIT)
  if (records.length === 0) {
    lines.push('(none)')
    return lines.join('\n')
  }
  for (const record of records) {
    lines.push(
      `### memory ${record.id}`,
      `type: ${record.type}; scope: ${
        record.scope.kind === 'global'
          ? 'global'
          : record.scope.kind === 'bot'
            ? `bot:${record.scope.key}`
            : 'workspace'
      }; importance: ${record.importance}; updated: ${record.updatedAt.slice(0, 10)}`,
      `title: ${clip(record.title, 200)}`,
      `body: ${clip(record.body, ORGANIZE_BODY_BYTES)}`,
      '',
    )
  }
  return lines.join('\n')
}

/**
 * Build the user prompt for one dream call.
 * @param input - Claimed episodes, related memories and pre-computed health.
 * @returns Prompt sections in fixed order: health, episodes, related memories.
 */
export function buildDreamPrompt(input: DreamPromptInput): string {
  const lines: string[] = []
  const health = renderDreamHealth(input.health)
  if (health !== '') {
    lines.push('## Health checks already computed', health, '')
  }
  lines.push('## Episodes')
  if (input.episodes.length === 0) {
    lines.push('(none)')
  } else {
    for (const episode of input.episodes) lines.push(renderEpisode(episode), '')
  }
  lines.push('## Related memories')
  const related = input.related
    .slice(0, RELATED_MEMORY_LIMIT)
    .map(
      (record) =>
        `- [${record.type}${record.status === 'pending' ? '|pending' : ''}] ${record.title} (id: ${record.id}, importance: ${record.importance})`,
    )
  lines.push(...(related.length === 0 ? ['(none)'] : related))
  return lines.join('\n')
}

/**
 * Merge visible active memories and pending proposals into a single bounded
 * related-memories list so dream/prepare prompts do not duplicate queued items.
 */
export function mergeRelatedMemories(
  active: readonly MemoryRecord[],
  pending: readonly MemoryRecord[],
  redactTitle: (title: string) => string,
  limit: number = RELATED_MEMORY_LIMIT,
): MemoryRecord[] {
  const pendingBudget =
    pending.length === 0
      ? 0
      : Math.min(pending.length, Math.max(Math.floor(limit / 2), limit - active.length))
  const activeBudget = Math.max(0, limit - pendingBudget)

  const merged: MemoryRecord[] = []
  const seen = new Set<string>()
  for (const record of active.slice(0, activeBudget)) {
    if (seen.has(record.id)) continue
    seen.add(record.id)
    merged.push({ ...record, title: redactTitle(record.title) })
  }
  for (const record of pending) {
    if (merged.length >= limit) break
    if (seen.has(record.id)) continue
    seen.add(record.id)
    merged.push({ ...record, title: redactTitle(record.title) })
  }
  for (const record of active.slice(activeBudget)) {
    if (merged.length >= limit) break
    if (seen.has(record.id)) continue
    seen.add(record.id)
    merged.push({ ...record, title: redactTitle(record.title) })
  }
  return merged
}
