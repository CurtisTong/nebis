import fs from 'node:fs'

import { getAdapter } from './adapters.js'
import { correctionCategory, isTemporaryCorrection, looksLikeCorrection } from './correction.js'
import {
  MAX_DETAIL_SNIPPET_CHARS,
  MAX_REF_SNIPPET_CHARS,
  MAX_SIGNAL_REFS,
  MAX_TRANSCRIPT_BYTES,
} from './limits.js'
import { anonymousSession, billingOf, hostIdDigest, measurements } from './record.js'
import { sha256, shortSessionId } from './util.js'
import { isHostInjectedRef } from './views.js'
import type { BillingRecord, NormalizedSignal, TranscriptCorrectionRow, TranscriptUsageRow } from './record.js'

export {
  CORRECTION_PATTERNS,
  CANDIDATE_CORRECTION_PATTERNS,
  NON_CORRECTION_PATTERNS,
  isStrictCorrection,
  correctionCategory,
  isTemporaryCorrection,
  looksLikeCorrection,
} from './correction.js'

const SECRET_TOKEN_RE = /(?:\b(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA)[A-Za-z0-9_-]{6,}\b|\bBearer\s+\S+)/gi
const URL_CREDENTIAL_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi
const BARE_USERINFO_RE = /(?<![A-Za-z0-9_./-])([A-Za-z0-9._-]+:[^\s/@]+)@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g
const SECRET_ASSIGNMENT_RE = /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const HOME_PATH_RE = /\/(?:Users|home)\/[^/\s]+/g
const WINDOWS_HOME_RE = /\b[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/gi

/** Per-category counts for one record's S2 signal. */
interface CorrectionCategories {
  explicit: number
  instruction: number
  preference: number
  negation: number
  candidate: number
  [key: string]: number
}

/** Token accounting fields found on hook payloads and transcript entries. */
interface HookUsage {
  input_tokens?: unknown
  output_tokens?: unknown
  input?: unknown
  output?: unknown
  cache_read_input_tokens?: unknown
  cache_creation_input_tokens?: unknown
  cacheRead?: unknown
  cacheWrite?: unknown
  inputIncludesCache?: unknown
  inputTokens?: unknown
  outputTokens?: unknown
  cacheReadInputTokens?: unknown
  cacheCreationInputTokens?: unknown
  [key: string]: unknown
}

interface HookMessage {
  role?: unknown
  content?: unknown
  id?: unknown
  model?: unknown
  provider?: unknown
  usage?: HookUsage
  timestamp?: unknown
  taskId?: unknown
  task_id?: unknown
  turnId?: unknown
  turn_id?: unknown
  requestId?: unknown
  [key: string]: unknown
}

/** One JSON object from a hook payload or transcript; fields are untrusted. */
interface HookEntry {
  type?: unknown
  role?: unknown
  message?: HookMessage
  content?: unknown
  payload?: { content?: unknown; [key: string]: unknown }
  text?: unknown
  timestamp?: unknown
  ts?: unknown
  taskId?: unknown
  task_id?: unknown
  turnId?: unknown
  turn_id?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  modelUsage?: Record<string, HookUsage>
  requestId?: unknown
  request_id?: unknown
  error?: unknown
  is_error?: unknown
  toolUseResult?: { is_error?: unknown; error?: unknown; [key: string]: unknown }
  level?: unknown
  subtype?: unknown
  output?: unknown
  id?: unknown
  name?: unknown
  exitCode?: unknown
  exit_code?: unknown
  isError?: unknown
  status?: unknown
  info?: { total_token_usage?: { input_tokens?: unknown; output_tokens?: unknown; [key: string]: unknown }; [key: string]: unknown }
  provider?: unknown
  model?: unknown
  usage?: HookUsage
  accepted?: unknown
  humanMinutes?: unknown
  billing?: unknown
  transcript_path?: unknown
  transcriptPath?: unknown
  conversation_path?: unknown
  conversationPath?: unknown
  event?: { transcript_path?: unknown; [key: string]: unknown }
  session_id?: unknown
  sessionId?: unknown
  session?: unknown
  conversation_id?: unknown
  cwd?: unknown
  prompt?: unknown
  hook_event_name?: unknown
  hookEventName?: unknown
  is_interrupt?: unknown
  isInterrupt?: unknown
  tool_name?: unknown
  toolName?: unknown
  [key: string]: unknown
}

/** Session/cwd fields every translator emits. */
interface BaseRecordFields {
  session: string
  cwd: string
  payloadCwd?: string
}

/** The record fields a translator emits; `normalize` fills in the rest. */
export interface HookTranslation extends BaseRecordFields {
  outcome: string
  signals: NormalizedSignal[]
  artifacts?: { files_written: number }
  tokens?: { in: number; out: number }
  claude?: { usage: TranscriptUsageRow[]; corrections: TranscriptCorrectionRow[] }
  billing?: BillingRecord
  requestId?: string
  requestHash?: string
  accepted?: boolean
  humanMinutes?: number
  taskHash?: string
  turn?: string
  [key: string]: unknown
}

/** Billing/request fields `measurements` reports for a hook payload. */
interface HookMeasurements {
  billing?: BillingRecord
  requestId?: string
  accepted?: boolean
  humanMinutes?: number
  taskHash?: string
  turn?: string
  requestHash?: string
}

interface PayloadUsage {
  billing?: unknown
  requestId?: unknown
}

interface ClaudeUsageSummary {
  billing?: BillingRecord
  requestId?: unknown
}

interface ClaudeAccumulator {
  explicit?: TranscriptCorrectionRow[]
  errors: number
  corrections: number
  writes: number
  errorRefs: string[]
  correctionRefs: string[]
  correctionCategories: CorrectionCategories
  tokens: { in: number; out: number }
  singleRequestId?: unknown
  usage?: TranscriptUsageRow[]
}

interface GenericAccumulator {
  errors: number
  corrections: number
  writes: number
  errorRefs: string[]
  correctionRefs: string[]
  correctionCategories: CorrectionCategories
  tokens: { in: number; out: number }
}

type Translator = (raw: HookEntry, opts: { tool: string; cwd: string }) => HookTranslation | null

function refSnippet(value: unknown, max: number = MAX_REF_SNIPPET_CHARS) {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(URL_CREDENTIAL_RE, '$1[redacted]@')
    .replace(BARE_USERINFO_RE, '[redacted]@')
    .replace(JWT_RE, '[redacted]')
    .replace(SECRET_ASSIGNMENT_RE, '$1=[redacted]')
    .replace(SECRET_TOKEN_RE, '[redacted]')
    .replace(WINDOWS_HOME_RE, '~')
    .replace(HOME_PATH_RE, '~')
  if (!cleaned) return ''
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`
}

function firstErrorText(content: unknown) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) return part
      if (part && typeof part === 'object') {
        const text = (part as { text?: unknown }).text
        if (typeof text === 'string' && text.trim()) return text
      }
    }
  }
  return ''
}

/**
 * Native hook payload -> normalized record.
 *
 * The kernel's `record` command deliberately accepts one shape. Every tool emits
 * a different one at its hook point, and Claude Code does not put tool errors or
 * user corrections in the hook payload at all: they are in the transcript the
 * payload points at. This module is the narrow translation layer: it reads the
 * native payload, optionally the transcript, and returns only the fields
 * `record.mjs` already knows.
 *
 * It is best-effort by design:
 *   - Claude Code has a precise transcript reader.
 *   - Other tools get a generic scanner over their transcript/payload. It looks
 *     for `is_error`, non-zero exit codes and correction text, and is documented
 *     as unverified.
 *
 * No network, no model calls, no writes.
 */

const WRITE_TOOLS = new Set<unknown>(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])


/** Counts per category, for one record's S2 signal. */
function emptyCategories(): CorrectionCategories {
  return { explicit: 0, instruction: 0, preference: 0, negation: 0, candidate: 0 }
}

/**
 * Read a transcript, or as much of its tail as is safe. Returns
 * `{ text, truncated }`: the caller must know whether it saw the whole session,
 * because a clean tail proves nothing about the head it never read.
 */
function readTranscript(file: string): { text: string; truncated: boolean } | null {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    if (stat.size <= MAX_TRANSCRIPT_BYTES) {
      return { text: fs.readFileSync(file, 'utf8'), truncated: false }
    }
    // Read only the tail; tool failures near the end are the useful part, and a
    // multi-hundred-megabyte transcript must never hang the hook.
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(MAX_TRANSCRIPT_BYTES)
      fs.readSync(fd, buffer, 0, MAX_TRANSCRIPT_BYTES, stat.size - MAX_TRANSCRIPT_BYTES)
      const raw = buffer.toString('utf8')
      // The cut can land mid-character and mid-line: drop to the first newline.
      const firstNewline = raw.indexOf('\n')
      return { text: firstNewline === -1 ? raw : raw.slice(firstNewline + 1), truncated: true }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function parseLines(text: unknown, onInvalid: (() => void) | undefined = undefined): HookEntry[] {
  const entries: HookEntry[] = []
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object') entries.push(parsed)
    } catch {
      onInvalid?.()
    }
  }
  return entries
}

// Claude uses `text`, Codex uses `input_text` / `output_text`, and Codex wraps
// the whole message in `payload`. Missing either hid every Codex signal.
const TEXT_BLOCK_TYPES = new Set<unknown>(['text', 'input_text', 'output_text'])

function textBlocks(entry: unknown): string[] {
  const texts: string[] = []
  const node = (entry ?? {}) as {
    message?: { content?: unknown }
    content?: unknown
    payload?: { content?: unknown }
    text?: unknown
  }
  const content = node.message?.content ?? node.content ?? node.payload?.content
  if (typeof content === 'string') texts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content as Array<{ type?: unknown; text?: unknown } | null | undefined>) {
      if (block && TEXT_BLOCK_TYPES.has(block.type) && typeof block.text === 'string') texts.push(block.text)
    }
  }
  if (typeof node.text === 'string') texts.push(node.text)
  return texts
}

const USER_ROLES = new Set<unknown>(['user'])

/**
 * A transcript that holds only the assistant's final message — which is all
 * ZCode's `transcript_path` ever contains — says nothing about whether the turn
 * went well. Counting it as `success` is the same overclaim as trusting a
 * truncated read.
 */
function hasSessionEvidence(entries: HookEntry[]): boolean {
  let found = false
  for (const entry of entries) {
    walkGeneric(entry, (node) => {
      if (found) return
      if (USER_ROLES.has(node.role) || TOOL_OUTPUT_TYPES.has(node.type)) found = true
    })
  }
  return found
}

const TOOL_OUTPUT_TYPES = new Set<unknown>([
  'custom_tool_call_output',
  'function_call_output',
  'local_shell_call_output',
  'tool_result',
])

/**
 * Codex reports a failing command inside a tool output block as JSON text:
 * `{"exit_code":7,...}`. That number is in a string, so walking the JSON tree
 * never sees it — a session full of failing commands looked clean.
 */
function toolOutputExitFailure(node: HookEntry): boolean {
  if (!TOOL_OUTPUT_TYPES.has(node?.type)) return false
  const blocks: unknown[] = Array.isArray(node.output) ? node.output : Array.isArray(node.content) ? node.content : []
  for (const block of blocks) {
    const text = typeof block === 'string' ? block : (block as { text?: unknown } | null | undefined)?.text
    if (typeof text !== 'string') continue
    const trimmed = text.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed)
      const exit = Number(parsed?.exit_code ?? parsed?.exitCode ?? 0)
      if (Number.isFinite(exit) && exit > 0) return true
      if (parsed?.success === false) return true
    } catch {
      /* not JSON: an ordinary text block */
    }
  }
  return false
}

function makeSignals(
  errors: number,
  corrections: number,
  errorRefs: string[],
  correctionRefs: string[],
  categories: Record<string, number> | null = null,
): NormalizedSignal[] {
  const signals: NormalizedSignal[] = []
  if (errors > 0) {
    signals.push({ type: 'S1', name: 'tool_error', count: Math.min(errors, 99), refs: errorRefs.slice(0, MAX_SIGNAL_REFS) })
  }
  if (corrections > 0) {
    signals.push({
      type: 'S2',
      name: 'user_correction',
      count: Math.min(corrections, 99),
      refs: correctionRefs.slice(0, MAX_SIGNAL_REFS),
      // Why it was counted, not only that it was: `explicit` means the user
      // rejected work the agent had done; the others are weaker evidence.
      ...(categories && Object.values(categories).some((n) => n > 0) ? { categories } : {}),
    })
  }
  return signals
}

/**
 * Claude records every API request as an `api-request-blob`, and that blob
 * repeats the whole prompt history. Counting each blob's user text as a new
 * correction made one "不对，重做" look like two. Corrections are identified by
 * their text, not by how many copies of it the transcript happens to contain.
 */
function normalizeCorrection(text: unknown): string {
  return String(text).replace(/\s+/g, ' ').trim().toLowerCase()
}

// Claude 的 input_tokens 已排除缓存读写，不能再减一次。
function nativeBilling(
  raw: { usage?: HookUsage; provider?: unknown; model?: unknown },
  provider: unknown = raw.provider,
  model: unknown = raw.model,
) {
  const u = raw.usage
  return billingOf({
    provider, model,
    input: u?.input_tokens ?? u?.input, inputIncludesCache: u?.inputIncludesCache,
    cacheRead: u?.cache_read_input_tokens ?? u?.cacheRead,
    cacheWrite: u?.cache_creation_input_tokens ?? u?.cacheWrite,
    output: u?.output_tokens ?? u?.output,
  })
}

// 只保留可核对的时间和标识摘要。缺少消息时间时不能借用 SessionEnd 的时间。
function messageLink(entry: HookEntry): { ts: string | null; task?: string; turn?: string } {
  const stamp = entry.timestamp ?? entry.ts ?? entry.message?.timestamp
  const parsed = typeof stamp === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/i.test(stamp) ? Date.parse(stamp) : NaN
  const task = hostIdDigest(entry.taskId ?? entry.task_id ?? entry.message?.taskId ?? entry.message?.task_id)
  const turn = hostIdDigest(entry.turnId ?? entry.turn_id ?? entry.message?.turnId ?? entry.message?.turn_id)
  return { ts: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null, ...(task && { task }), ...(turn && { turn }) }
}

// 同一请求可拆成多条助手消息。按请求或消息 ID 取最后一份快照，不按文本或用量猜重复。
function claudeUsage(entries: HookEntry[], acc: ClaudeAccumulator, provider: unknown, incomplete: boolean | undefined): ClaudeUsageSummary {
  const calls = new Map<unknown, { requestId: unknown; message: HookMessage; entry: HookEntry }>()
  const models = new Set<unknown>()
  let snapshot: Record<string, HookUsage> | undefined
  for (const entry of entries) {
    if (entry.isMeta || entry.isCompactSummary || entry.type === 'api-request-blob') continue
    if (entry.type === 'cost-state') {
      snapshot = entry.modelUsage
      for (const model of Object.keys(snapshot ?? {})) models.add(model)
      continue
    }
    if (entry.type !== 'assistant' && entry.message?.role !== 'assistant') continue
    const message = entry.message ?? {}
    const requestId = entry.requestId ?? entry.request_id ?? message.requestId
    const key = requestId || message.id || entry
    models.add(message.model)
    calls.set(key, { requestId, message, entry })
  }
  const messages = [...calls.values()]
  if (!snapshot) {
    for (const { message: { usage } } of messages) {
      acc.tokens.in += Number(usage?.input_tokens) || 0
      acc.tokens.out += Number(usage?.output_tokens) || 0
    }
  }
  if (incomplete) return {}
  // 只有原始请求号能标识重投，不能使用明细里补出的消息 ID 或位置摘要。
  if (messages.length === 1) acc.singleRequestId = messages[0].requestId
  acc.usage = messages.map(({ entry, message, requestId }, index) => {
    const id = requestId || message.id
    const billing = nativeBilling(message, message.provider ?? provider)
    return {
      ...messageLink(entry),
      requestId: sha256(typeof id === 'string' && id.trim() ? id : `position:${index}`),
      tokens: { in: message.usage?.input_tokens as number, out: message.usage?.output_tokens as number },
      ...(billing && { billing }),
    }
  })
  if (models.size !== 1) return {}
  const [model] = models
  let billing: BillingRecord | null | undefined
  if (messages.length) {
    const total = { provider, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const { message } of messages) {
      const part = nativeBilling(message, message.provider ?? provider)
      if (!part || part.provider !== provider) return {}
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) total[key] += part[key]
    }
    billing = billingOf(total)
  } else if (snapshot) {
    const u = snapshot[model as string]
    billing = billingOf({ provider, model, input: u?.inputTokens, output: u?.outputTokens,
      cacheRead: u?.cacheReadInputTokens, cacheWrite: u?.cacheCreationInputTokens })
  }
  if (!billing) return {}
  return { billing, requestId: messages.length === 1 ? messages[0].requestId : undefined }
}

function hookMeasurements(raw: HookEntry, usage: PayloadUsage | ClaudeUsageSummary): HookMeasurements {
  const { requestId, ...fields } = measurements({ ...usage, accepted: raw.accepted, humanMinutes: raw.humanMinutes })
  return requestId ? { ...fields, requestHash: requestId } : fields
}

function payloadUsage(raw: HookEntry): PayloadUsage {
  return { billing: raw.billing ?? nativeBilling(raw), requestId: raw.requestId ?? raw.request_id }
}

function claudeAccumulator(entries: HookEntry[]): ClaudeAccumulator {
  const acc: ClaudeAccumulator = {
    explicit: [],
    errors: 0,
    corrections: 0,
    writes: 0,
    errorRefs: [],
    correctionRefs: [],
    correctionCategories: emptyCategories(),
    tokens: { in: 0, out: 0 },
  }
  const seenCorrections = new Set<string>()
  const toolNames = new Map<string, unknown>()
  // A user message is feedback only if something the agent did came before it.
  // The opening message of a session is the request: "don't touch the shared
  // DTO" used to be filed as the user correcting work that had not happened yet.
  let sawAgentAction = false

  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return
    // System reminders and compact summaries are injected as user messages.
    // They are not corrections and must not feed S2.
    if (entry.isMeta === true || entry.isCompactSummary === true || entry.type === 'api-request-blob') return
    const ref = `line:${index + 1}`
    let entryErrors = 0

    // `cost-state` carries the session's running totals, so the last one wins:
    // summing every entry would multiply the cost by the number of turns.
    if (entry.type === 'cost-state' && entry.modelUsage && typeof entry.modelUsage === 'object') {
      let input = 0
      let output = 0
      for (const usage of Object.values(entry.modelUsage)) {
        input += Number(usage?.inputTokens) || 0
        output += Number(usage?.outputTokens) || 0
      }
      acc.tokens = { in: input, out: output }
      return
    }

    if (entry.type === 'system' && (entry.level === 'error' || /error/i.test(String(entry.subtype ?? '')))) {
      entryErrors += 1
    }

    const content = entry.message?.content
    let hadToolResult = false
    let errorDetail = ''
    if (Array.isArray(content)) {
      for (const block of content as Array<{
        type?: unknown
        id?: unknown
        name?: unknown
        is_error?: unknown
        tool_use_id?: unknown
        content?: unknown
      } | null | undefined>) {
        if (block?.type === 'tool_use') {
          if (typeof block.id === 'string' && typeof block.name === 'string') toolNames.set(block.id, block.name)
          if (WRITE_TOOLS.has(block.name)) acc.writes += 1
        }
        if (block?.type === 'tool_result') {
          hadToolResult = true
          if (block.is_error === true) {
            entryErrors += 1
            if (!errorDetail) {
              const name = typeof block.tool_use_id === 'string' ? toolNames.get(block.tool_use_id) : ''
              const msg = refSnippet(firstErrorText(block.content), MAX_DETAIL_SNIPPET_CHARS)
              errorDetail = [name, msg].filter(Boolean).join(': ')
            }
          }
        }
      }
    }

    if (entry.type === 'assistant' || entry.message?.role === 'assistant' || hadToolResult) {
      sawAgentAction = true
    }

    // Some versions put the result on the entry as toolUseResult, not on the
    // content block. Count it only when no block already reported an error, so
    // one failed tool call is one signal.
    if (
      entryErrors === 0 &&
      (entry.is_error === true ||
        entry.toolUseResult?.is_error === true ||
        (entry.toolUseResult?.error != null && entry.toolUseResult.error !== ''))
    ) {
      entryErrors = 1
    }

    if (entryErrors > 0) {
      acc.errors += entryErrors
      if (!errorDetail) {
        const rawErr = typeof entry.toolUseResult?.error === 'string'
          ? entry.toolUseResult.error
          : (typeof entry.error === 'string' ? entry.error : (typeof entry.message === 'string' ? entry.message : ''))
        errorDetail = refSnippet(rawErr, MAX_DETAIL_SNIPPET_CHARS)
      }
      acc.errorRefs.push(errorDetail ? `${ref}: ${errorDetail}` : ref)
    }

    if ((entry.type === 'user' || entry.message?.role === 'user') && !hadToolResult) {
      // Nothing has run yet: this is the request that starts the session.
      if (!sawAgentAction) return
      const link = messageLink(entry)
      for (const text of textBlocks(entry)) {
        if (!looksLikeCorrection(text)) continue
        const key = JSON.stringify([link, normalizeCorrection(text)])
        if (seenCorrections.has(key)) continue
        seenCorrections.add(key)
        acc.corrections += 1
        const snippet = refSnippet(text, MAX_DETAIL_SNIPPET_CHARS)
        acc.correctionRefs.push(snippet ? `${ref}: ${snippet}` : ref)
        const category = correctionCategory(text)
        if (category) acc.correctionCategories[category] += 1
        if (category === 'explicit') acc.explicit!.push(link)
      }
    }
  })

  return acc
}

function walkGeneric(
  value: unknown,
  visit: (node: HookEntry) => void,
  seen: WeakSet<object> = new WeakSet(),
  depth: number = 0,
): void {
  if (value == null || depth > 8) return
  if (Array.isArray(value)) {
    for (const item of value) walkGeneric(item, visit, seen, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  visit(value as HookEntry)
  for (const item of Object.values(value as Record<string, unknown>)) walkGeneric(item, visit, seen, depth + 1)
}

// Codex writes the same failure twice: once as a model-facing `response_item`
// (`custom_tool_call_output`) and once as a UI `event_msg` item
// (`CommandExecution`). Counting both made one failing command look like two.
const DUPLICATE_EVENT_ITEM_TYPES = new Set<unknown>([
  'CommandExecution',
  'FileChange',
  'McpToolCall',
  'PatchApply',
  'WebSearch',
])

function genericAccumulator(root: unknown): GenericAccumulator {
  const acc: GenericAccumulator = {
    errors: 0,
    corrections: 0,
    writes: 0,
    errorRefs: [],
    correctionRefs: [],
    correctionCategories: emptyCategories(),
    tokens: { in: 0, out: 0 },
  }
  const seenCorrections = new Set<string>()
  const toolNames = new Map<string, unknown>()
  let index = 0
  let sawAgentAction = false
  const seenUsers = new WeakSet()

  walkGeneric(root, (node) => {
    index += 1
    if (node.role === 'assistant' || node.type === 'assistant' || TOOL_OUTPUT_TYPES.has(node.type)) {
      sawAgentAction = true
    }
    if (DUPLICATE_EVENT_ITEM_TYPES.has(node.type)) return
    // Codex's token_count carries the running session total, so the last one
    // wins: summing every event would multiply the cost.
    if (node.type === 'token_count' && node.info?.total_token_usage) {
      const usage = node.info.total_token_usage
      acc.tokens = {
        in: Number(usage.input_tokens) || acc.tokens.in,
        out: Number(usage.output_tokens) || acc.tokens.out,
      }
      return
    }
    const ref = `node:${index}`
    if (
      node.is_error === true ||
      node.isError === true ||
      Number(node.exitCode ?? node.exit_code ?? 0) > 0 ||
      (typeof node.status === 'string' && /^(error|failed|failure)$/i.test(node.status)) ||
      toolOutputExitFailure(node)
    ) {
      acc.errors += 1
      const detail = refSnippet(
        typeof node.error === 'string'
          ? node.error
          : (typeof node.message === 'string' ? node.message : (typeof node.output === 'string' ? node.output : (typeof node.name === 'string' ? node.name : ''))),
        MAX_DETAIL_SNIPPET_CHARS,
      )
      acc.errorRefs.push(detail ? `${ref}: ${detail}` : ref)
    }
    // Prefer the message object (role === 'user') over its containing entry:
    // counting both would double a single correction in JSONL transcripts.
    const isUser = node.role === 'user' || (node.type === 'user' && !node.message?.role)
    if (isUser) {
      if (seenUsers.has(node)) return
      seenUsers.add(node)
      // Same rule as Claude's reader: a message before anything the agent did
      // is the request, not a correction.
      if (!sawAgentAction) return
      for (const text of textBlocks(node)) {
        if (!looksLikeCorrection(text)) continue
        const key = normalizeCorrection(text)
        if (seenCorrections.has(key)) continue
        seenCorrections.add(key)
        acc.corrections += 1
        const snippet = refSnippet(text, MAX_DETAIL_SNIPPET_CHARS)
        acc.correctionRefs.push(snippet ? `${ref}: ${snippet}` : ref)
        const category = correctionCategory(text)
        if (category) acc.correctionCategories[category] += 1
      }
    }
  })

  return acc
}

function baseRecord(raw: HookEntry, tool: string, cwd: string, transcriptRequestId: unknown = undefined): BaseRecordFields {
  const given = raw.session_id ?? raw.sessionId ?? raw.session ?? raw.conversation_id
  // NEBIS-013: never allow hook payload `raw.cwd` to override trusted runtime `cwd`.
  const payloadCwd = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd : null
  const session = typeof given === 'string' && given.trim() ? shortSessionId(given)
    : anonymousSession(raw, { tool, source: 'native-hook', cwd, transcriptRequestId })
  return { session, cwd, ...(payloadCwd && payloadCwd !== cwd ? { payloadCwd } : {}) }
}

function transcriptPathOf(raw: HookEntry): unknown {
  return (
    raw.transcript_path ??
    raw.transcriptPath ??
    raw.conversation_path ??
    raw.conversationPath ??
    raw.event?.transcript_path ??
    null
  )
}

// 提交提示和工具失败直接来自宿主事件，不从事件携带的转录或工具参数再次推断。
function zcodeSignal(raw: HookEntry, base: BaseRecordFields): HookTranslation | null {
  const digest = (value: unknown) => sha256(normalizeCorrection(value)).slice(0, 16)
  const event = raw.hook_event_name ?? raw.hookEventName
  if (event === 'UserPromptSubmit') {
    const prompt = raw.prompt
    if (typeof prompt !== 'string' || !looksLikeCorrection(prompt) || correctionCategory(prompt) !== 'explicit') return null
    if (isHostInjectedRef(prompt.trim()) || /^<(?:system-reminder|tool_result|local-command-stdout)\b/i.test(prompt.trim())) return null
    const detail = prompt.replace(/不对|错了|还是不行|重做|\b(?:wrong|redo)\b/gi, '')
    const label = isTemporaryCorrection(prompt) ? 'temporary' : 'explicit'
    const refs = (detail.match(/\p{L}/gu) ?? []).length >= 4 ? [`${label}#${digest(prompt)}`] : []
    return { ...base, outcome: 'partial', signals: makeSignals(0, 1, [], refs, { explicit: 1 }) }
  }
  if (raw.is_interrupt === true || raw.isInterrupt === true) return { ...base, outcome: 'aborted', signals: [] }
  const name = raw.tool_name ?? raw.toolName
  const tool = typeof name === 'string' && /^[\w.-]{1,80}$/.test(name) ? name : 'tool'
  const error = typeof raw.error === 'string' ? raw.error.trim() : ''
  const ref = error ? `${tool}:failure#${digest(error)}` : `${tool}:failure`
  return { ...base, outcome: 'partial', signals: makeSignals(1, 0, [ref], []) }
}

/**
 * The generic payload/transcript scanner, also the fallback for a missing or
 * unknown descriptor. `measurePayload` additionally records the raw billing /
 * request fields for hosts whose own hook events carry them.
 */
function translateGeneric(raw: HookEntry, { tool, cwd, measurePayload = false }: { tool: string; cwd: string; measurePayload?: boolean }): HookTranslation {
  const transcriptPath = transcriptPathOf(raw)
  const base = baseRecord(raw, tool, cwd)
  const read = typeof transcriptPath === 'string' ? readTranscript(transcriptPath) : null
  const entries = read === null ? [] : parseLines(read.text)
  const acc = entries.length > 0 ? genericAccumulator(entries) : genericAccumulator(raw)
  // A tool may put the error on the event itself ("error": "...") without an
  // is_error flag. Treat a top-level error as one S1, not as a clean run.
  if (acc.errors === 0 && raw.error != null && raw.error !== '') {
    acc.errors = 1
    acc.errorRefs.push('payload:error')
  }
  const evidenced = entries.length > 0 && hasSessionEvidence(entries)
  return {
    ...base,
    ...(measurePayload ? hookMeasurements(raw, payloadUsage(raw)) : {}),
    outcome: acc.errors > 0 ? 'partial' : read?.truncated || !evidenced ? 'unknown' : 'success',
    signals: makeSignals(acc.errors, acc.corrections, acc.errorRefs, acc.correctionRefs, acc.correctionCategories),
    artifacts: { files_written: acc.writes },
    tokens: acc.tokens,
  }
}

// Events the zcode translator reads as a standalone signal instead of scanning
// the transcript.
const ZCODE_SIGNAL_EVENTS = new Set<unknown>(['UserPromptSubmit', 'PostToolUseFailure'])

function translateZcode(raw: HookEntry, { tool, cwd }: { tool: string; cwd: string }): HookTranslation | null {
  const event = raw.hook_event_name ?? raw.hookEventName
  if (ZCODE_SIGNAL_EVENTS.has(event)) return zcodeSignal(raw, baseRecord(raw, tool, cwd))
  return translateGeneric(raw, { tool, cwd, measurePayload: true })
}

function translateClaude(raw: HookEntry, { tool, cwd }: { tool: string; cwd: string }): HookTranslation {
  const event = raw.hook_event_name ?? raw.hookEventName
  const transcriptPath = transcriptPathOf(raw)
  const read = typeof transcriptPath === 'string' ? readTranscript(transcriptPath) : null
  let incomplete = read?.truncated
  const entries = read === null ? [] : parseLines(read.text, () => { incomplete = true })
  const acc: ClaudeAccumulator =
    entries.length > 0
      ? claudeAccumulator(entries)
      : {
          errors: 0,
          corrections: 0,
          writes: 0,
          errorRefs: [],
          correctionRefs: [],
          correctionCategories: emptyCategories(),
          tokens: { in: 0, out: 0 },
        }

  // If there is no transcript, at least catch an explicit error in the payload.
  if (read === null) {
    const fallback = genericAccumulator(raw)
    acc.errors += fallback.errors
    acc.corrections += fallback.corrections
    acc.errorRefs.push(...fallback.errorRefs)
    acc.correctionRefs.push(...fallback.correctionRefs)
  }

  const evidenced = entries.length > 0 && hasSessionEvidence(entries)
  const usage = entries.length ? claudeUsage(entries, acc, raw.provider ?? 'anthropic', incomplete) : payloadUsage(raw)
  return {
    ...baseRecord(raw, tool, cwd, event === 'SessionEnd' ? acc.singleRequestId : undefined),
    ...hookMeasurements(raw, usage),
    ...(!incomplete && (acc.usage?.length || acc.explicit?.length) && {
      claude: { usage: acc.usage!, corrections: acc.explicit! },
    }),
    // A truncated read proves nothing about the part it skipped: a clean tail is
    // not a clean session, so do not claim success from it.
    outcome: acc.errors > 0 ? 'partial' : read?.truncated || !evidenced ? 'unknown' : 'success',
    signals: makeSignals(acc.errors, acc.corrections, acc.errorRefs, acc.correctionRefs, acc.correctionCategories),
    artifacts: { files_written: acc.writes },
    tokens: acc.tokens,
  }
}

// Translator names are declared by adapter descriptors in adapters.mjs. The
// registry is keyed by that name, never by the host id, so a third-party
// manifest can choose a translator (or inherit `generic` when it declares none).
const TRANSLATORS: Record<string, Translator> = { claude: translateClaude, zcode: translateZcode, generic: translateGeneric }

/**
 * The translator name an adapter descriptor declares. A descriptor without the
 * field, or with a name this kernel does not implement, stays on `generic`.
 */
export function translatorFor(tool: string, { cwd = process.cwd(), kernelRoot = null }: { cwd?: string; kernelRoot?: string | null } = {}): string {
  const declared = getAdapter(tool, { cwd, kernelRoot })?.translator
  return typeof declared === 'string' && Object.hasOwn(TRANSLATORS, declared) ? declared : 'generic'
}

export function translateHook(raw: unknown, { tool = 'unknown', cwd = process.cwd(), kernelRoot = null }: { tool?: string; cwd?: string; kernelRoot?: string | null } = {}): HookTranslation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('hook payload must be a JSON object')
  }

  return TRANSLATORS[translatorFor(tool, { cwd, kernelRoot })](raw as HookEntry, { tool, cwd })
}
