/**
 * Safe local summary extraction and worklog coverage deduplication.
 *
 * Implements Spec §5.1 without any LLM call or schema change to MemoryRecord:
 * - Redacts secrets and rejects dangerous markers, empty values, or candidates
 *   that introduce/alter protected tokens (numbers, versions, percentages,
 *   comparators, negation/prohibition/precondition keywords, pending status).
 * - Enforces Unicode code-point caps (120 with CJK, 240 otherwise) without
 *   truncating protected sentences; falls back to title + read guidance when
 *   no safe whole sentence fits.
 * - Deduplicates turn worklogs covered by a daily worklog in the same scope
 *   only on full non-empty episode coverage or exact matching complete source
 *   coordinate sets (`sessionId + eventSeq` or `sessionId + turn`).
 * @module memloom/core/summary
 */
import type { MemoryRecord, MemoryScope, MemorySourceRef } from '../shared/types.ts'
import { detectStrongSecret, redactText } from './redact.ts'

/** Maximum summary length in Unicode code points when text contains CJK. */
export const SUMMARY_CJK_LIMIT = 120
/** Maximum summary length in Unicode code points for non-CJK text. */
export const SUMMARY_TEXT_LIMIT = 240
/** Safe read guidance appended when a summary cannot fit within the cap. */
export const READ_GUIDANCE = '请调用 memory_read 读取完整内容'

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uf900-\ufaff]/u
const DANGEROUS_MARKER_RE = /<\/?system-reminder/i

const ACK_PREFIX_RE =
  /^(?:(?:明白|明白了|已收到|收到|好的|好滴|好|了解|知道了|没问题|可以|行|ok|okay|got\s+it|understood|noted|sure)(?:[，,、：:；;。.！!\s]+|$))+/i

const PURE_GREETING_SET = new Set([
  '你好',
  '您好',
  '嗨',
  '哈喽',
  '早上好',
  '上午好',
  '中午好',
  '下午好',
  '晚上好',
  '晚安',
  '谢谢',
  '感谢',
  '多谢',
  '收到',
  '已收到',
  '明白',
  '明白了',
  '知道了',
  '了解',
  '好的',
  '好',
  '好啊',
  '好滴',
  '行',
  '可以',
  '嗯',
  '嗯嗯',
  '哦',
  '再见',
  '拜拜',
  'hi',
  'hello',
  'hey',
  'thanks',
  'thank you',
  'thx',
  'ty',
  'ok',
  'okay',
  'got it',
  'understood',
  'noted',
  'sure',
  'bye',
  'goodbye',
])

const NUMBER_UNIT_RE =
  /(?<![a-z0-9])v?\d+(?:\.\d+)*(?:\s*(?:%|px|ms|s|m|h|d|kb|mb|gb|tb|b|k|bytes?|chars?|条|个|天|秒|分钟|小时|次|页|位|项))?(?![a-z0-9])/gi
const COMPARATOR_RE = /(?:<=|>=|!=|==|[<>≤≥≠]|不超过|不低于|大于|小于|至少|最多)/g
const CONSTRAINT_RE =
  /(?:禁止|不得|不要|不能|不可|严禁|必须|除非|仅|不|待批准|未批准|未完成|待确认|\b(?:must\s+not|do\s+not|don't|cannot|can't|not|never|only|unless|forbidden|prohibited|pending)\b)/gi
const STRONG_CONSTRAINT_RE =
  /(?:禁止|不得|不要|不能|不可|严禁|除非|待批准|未批准|未完成|待确认|\b(?:must\s+not|do\s+not|don't|cannot|can't|never|unless|forbidden|prohibited|pending)\b)/i
const PENDING_STATUS_RE = /(?:待批准|未批准|待确认|\bpending\b)/i
const APPROVED_STATUS_RE = /(?:已批准|\bapproved\b)/i

const WORKLOG_SECTION_HEADING_RE =
  /^#{1,6}\s*(?:result|request|files|tool\s+failures|summary|conclusion|结果|请求|文件|结论|总结|摘要|完成情况)\s*$/i

/** Count Unicode code points (handles CJK and emoji surrogate pairs). */
export function codePointLength(text: string): number {
  return Array.from(text).length
}

/** Whether text contains CJK characters (uses the 120 code-point cap). */
export function hasCjk(text: string): boolean {
  return CJK_RE.test(text)
}

/** Maximum allowed summary length in Unicode code points for the given text. */
export function summaryLimitFor(text: string): number {
  return hasCjk(text) ? SUMMARY_CJK_LIMIT : SUMMARY_TEXT_LIMIT
}

/** Normalize fullwidth/halfwidth, whitespace, and ASCII case for safety checks. */
function normalizeForCheck(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Strip standalone leading acknowledgement prefixes such as `明白，`, `已收到。`. */
export function stripAckPrefix(text: string): string {
  const trimmed = text.trim()
  return trimmed.replace(ACK_PREFIX_RE, '').trim()
}

/** Whether text consists solely of greetings, acknowledgements, punctuation, or emoji. */
export function isPureGreeting(text: string): boolean {
  const stripped = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim()
  if (stripped === '') return true
  if (PURE_GREETING_SET.has(stripped)) return true
  const tokens = stripped.split(/\s+/)
  return tokens.length > 0 && tokens.every((token) => PURE_GREETING_SET.has(token))
}

/** Extract normalized protected tokens (numbers/units, comparators, constraints). */
function extractProtectedTokens(text: string): string[] {
  const norm = normalizeForCheck(text)
  const tokens: string[] = []
  for (const re of [NUMBER_UNIT_RE, COMPARATOR_RE, CONSTRAINT_RE]) {
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(norm)) !== null) {
      tokens.push(match[0].replace(/\s+/g, ' ').trim())
    }
  }
  return tokens
}

function hasProtectedInfo(sentence: string): boolean {
  return extractProtectedTokens(sentence).length > 0
}

function hasStrongConstraint(sentence: string): boolean {
  return STRONG_CONSTRAINT_RE.test(normalizeForCheck(sentence))
}

function stripMarkdownPrefix(line: string): string {
  let text = line.trim()
  text = text.replace(/^(?:>\s*)+/, '')
  text = text.replace(/^#{1,6}\s*/, '')
  text = text.replace(/^(?:[-*+]|\d+[.)])\s+/, '')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\*\*|__|~~|`/g, '')
  return text.trim()
}

/**
 * Split markdown body into clean sentences without breaking version numbers
 * (`v1.2.3`), decimals (`3.5%`), or filenames.
 */
function splitSentences(text: string, options?: { skipWorklogHeadings?: boolean }): string[] {
  const sentences: string[] = []
  let inCodeFence = false
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence || trimmed === '') continue
    if (options?.skipWorklogHeadings === true && WORKLOG_SECTION_HEADING_RE.test(trimmed)) {
      continue
    }
    const line = stripMarkdownPrefix(rawLine)
    if (line === '') continue
    let start = 0
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!
      const next = line[i + 1]
      const isEnd =
        ch === '。' ||
        ch === '！' ||
        ch === '？' ||
        ch === '；' ||
        ((ch === '.' || ch === '!' || ch === '?') && (next === undefined || /\s/.test(next)))
      if (!isEnd) continue
      const piece = line
        .slice(start, i + 1)
        .replace(/\s+/g, ' ')
        .trim()
      if (piece !== '') sentences.push(piece)
      start = i + 1
    }
    if (start < line.length) {
      const tail = line.slice(start).replace(/\s+/g, ' ').trim()
      if (tail !== '') sentences.push(tail)
    }
  }
  return sentences
}

function buildFallback(title: string, limit: number): string {
  const cleanTitle = redactText(title).replace(/\s+/g, ' ').trim()
  if (cleanTitle !== '' && !DANGEROUS_MARKER_RE.test(cleanTitle)) {
    const withTitle = `${cleanTitle}（${READ_GUIDANCE}）`
    if (codePointLength(withTitle) <= limit) return withTitle
  }
  return READ_GUIDANCE
}

/** Validate a candidate summary against safety, length, and protected-info rules. */
function validateCandidate(
  candidate: string,
  sourceText: string,
  limit: number,
): string | undefined {
  if (detectStrongSecret(candidate) || DANGEROUS_MARKER_RE.test(candidate)) return undefined
  const redacted = redactText(candidate).replace(/\s+/g, ' ').trim()
  if (redacted === '' || redacted.includes('[REDACTED]')) return undefined
  if (codePointLength(redacted) > limit) return undefined

  const sourceNorm = normalizeForCheck(sourceText)
  const candNorm = normalizeForCheck(redacted)

  // Never flip pending/unapproved status to approved.
  if (
    PENDING_STATUS_RE.test(sourceNorm) &&
    APPROVED_STATUS_RE.test(candNorm) &&
    !APPROVED_STATUS_RE.test(sourceNorm)
  ) {
    return undefined
  }

  // Reject any protected token introduced by the candidate that is absent in source.
  const sourceTokens = new Set(extractProtectedTokens(sourceText))
  const candTokens = extractProtectedTokens(redacted)
  for (const token of candTokens) {
    if (!sourceTokens.has(token)) return undefined
  }

  // A matching set of tokens is insufficient: a model can swap their objects.
  // For protected text accept only complete source sentences, in source order.
  if (sourceTokens.size > 0) {
    const original = splitSentences(sourceText).map(normalizeForCheck)
    const selected = splitSentences(redacted).map(normalizeForCheck)
    let offset = 0
    if (selected.length === 0) return undefined
    for (const sentence of selected) {
      const index = original.indexOf(sentence, offset)
      if (index < 0) return undefined
      offset = index + 1
    }
    if (original.some((sentence) => hasProtectedInfo(sentence) && !selected.includes(sentence)))
      return undefined
  }

  // If source carries strong constraints, candidate must keep at least one of them.
  if (STRONG_CONSTRAINT_RE.test(sourceNorm) && !STRONG_CONSTRAINT_RE.test(candNorm)) {
    return undefined
  }

  return redacted
}

function removeDuplicateDate(text: string, date: string): string {
  if (date === '') return text
  const escaped = date.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text
    .replace(new RegExp(`${escaped}\\s*[·•\\-,，：:]*\\s*`, 'g'), '')
    .replace(/\s+/g, ' ')
    .trim()
}

function selectBestSentences(sentences: readonly string[], limit: number): string[] {
  if (sentences.length === 0) return []
  const ranked = sentences.map((text, index) => {
    let tier = 1
    if (hasStrongConstraint(text)) tier = 3
    else if (hasProtectedInfo(text)) tier = 2
    return { text, index, tier }
  })
  // Higher tier first; within tier 3 prefer later (end-of-body) prohibitions first.
  ranked.sort((left, right) => {
    if (right.tier !== left.tier) return right.tier - left.tier
    if (left.tier === 3) return right.index - left.index
    return left.index - right.index
  })

  const chosen: { text: string; index: number }[] = []
  let currentLen = 0
  for (const item of ranked) {
    const len = codePointLength(item.text)
    const separator = chosen.length === 0 ? 0 : 1
    if (currentLen + separator + len > limit) continue
    chosen.push({ text: item.text, index: item.index })
    currentLen += separator + len
  }
  // Never detach an exception from a rule by dropping a protected sentence.
  const retained = new Set(chosen.map((item) => item.text))
  if (ranked.some((item) => item.tier > 1 && !retained.has(item.text))) return []
  chosen.sort((left, right) => left.index - right.index)
  return chosen.map((item) => item.text)
}

function summarizeWorklog(record: MemoryRecord, candidate?: string): string {
  const date = record.updatedAt.slice(0, 10)
  const cleanTitle = stripAckPrefix(redactText(record.title).replace(/\s+/g, ' ').trim())
  const redactedBody = redactText(record.body)
  const rawSentences = splitSentences(redactedBody, { skipWorklogHeadings: true })
    .map((s) => stripAckPrefix(removeDuplicateDate(s, date)))
    .filter((s) => s !== '' && !DANGEROUS_MARKER_RE.test(s) && !isPureGreeting(s))

  const titleIsGreeting = cleanTitle === '' || isPureGreeting(cleanTitle)
  if (titleIsGreeting && rawSentences.length === 0) {
    return ''
  }

  const sourceText = `${record.title}\n${redactedBody}`
  const limit = summaryLimitFor(sourceText)

  if (candidate !== undefined && candidate.trim() !== '') {
    const validated = validateCandidate(candidate, sourceText, limit)
    if (validated !== undefined && !isPureGreeting(validated)) {
      return removeDuplicateDate(stripAckPrefix(validated), date)
    }
  }

  if (rawSentences.length === 0) return ''
  const selected = selectBestSentences(rawSentences, limit)
  if (selected.length === 0) return READ_GUIDANCE
  return selected.join(' ')
}

/**
 * Extract or validate a safe one-line summary for a memory record.
 *
 * When a `candidate` summary (e.g. from Dream generation) is provided, it is
 * validated against redaction, dangerous-marker, Unicode code-point cap, and
 * protected-information rules; any rejected candidate falls back to local
 * extraction from `record`.
 */
export function summarize(record: MemoryRecord, candidate?: string): string {
  if (record.type === 'worklog') {
    return summarizeWorklog(record, candidate)
  }

  const redactedTitle = redactText(record.title)
  const redactedBody = redactText(record.body)
  const sourceText = `${redactedTitle}\n${redactedBody}`
  const limit = summaryLimitFor(sourceText)

  if (candidate !== undefined && candidate.trim() !== '') {
    const validated = validateCandidate(candidate, sourceText, limit)
    if (validated !== undefined) return validated
  }

  const sentences = splitSentences(redactedBody).filter(
    (s) => s !== '' && !DANGEROUS_MARKER_RE.test(s),
  )
  if (sentences.length === 0) return ''

  const selected = selectBestSentences(sentences, limit)
  if (selected.length === 0) {
    return buildFallback(redactedTitle, limit)
  }
  return selected.join(' ')
}

function sameExactScope(left: MemoryScope, right: MemoryScope): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'global') return true
  return left.key === (right as { key: string }).key
}

type CoordKind = 'eventSeq' | 'turn'

function extractCompleteCoords(
  refs: readonly MemorySourceRef[],
): { kind: CoordKind; keys: Set<string> } | undefined {
  if (refs.length === 0) return undefined
  let kind: CoordKind | undefined
  const keys = new Set<string>()
  for (const ref of refs) {
    if (ref.sessionId.trim() === '') return undefined
    let refKind: CoordKind
    let value: number
    if (ref.eventSeq !== undefined) {
      refKind = 'eventSeq'
      value = ref.eventSeq
    } else if (ref.turn !== undefined) {
      refKind = 'turn'
      value = ref.turn
    } else {
      // sessionId-only ref is incomplete and cannot suppress duplicates.
      return undefined
    }
    if (kind !== undefined && kind !== refKind) {
      // Mixed coordinate types cannot establish equivalence.
      return undefined
    }
    kind = refKind
    keys.add(`${refKind}:${ref.sessionId}\u0000${value}`)
  }
  return kind === undefined || keys.size === 0 ? undefined : { kind, keys }
}

/**
 * Whether a `daily` worklog fully covers a `turn` worklog in the same scope so
 * duplicate display can be suppressed.
 *
 * Returns `true` only when:
 * 1. Both are worklogs with kinds `daily` and `turn` in the exact same scope, AND
 * 2. Either `daily.sourceEpisodeIds` contains every id in a non-empty
 *    `turn.sourceEpisodeIds`, OR both share the exact same non-empty complete
 *    source coordinate set (`sessionId + eventSeq`, or `sessionId + turn`, with
 *    matching coordinate types).
 */
export function coversWorklog(daily: MemoryRecord, turn: MemoryRecord): boolean {
  if (daily.type !== 'worklog' || daily.worklogKind !== 'daily') return false
  if (turn.type !== 'worklog' || turn.worklogKind !== 'turn') return false
  if (!sameExactScope(daily.scope, turn.scope)) return false

  if (turn.sourceEpisodeIds.length > 0) {
    const dailyEpisodes = new Set(daily.sourceEpisodeIds)
    if (turn.sourceEpisodeIds.every((id) => dailyEpisodes.has(id))) {
      return true
    }
  }

  const dailyCoords = extractCompleteCoords(daily.sourceRefs)
  const turnCoords = extractCompleteCoords(turn.sourceRefs)
  if (dailyCoords === undefined || turnCoords === undefined) return false
  if (dailyCoords.kind !== turnCoords.kind) return false
  if (dailyCoords.keys.size !== turnCoords.keys.size) return false
  for (const key of turnCoords.keys) {
    if (!dailyCoords.keys.has(key)) return false
  }
  return true
}
