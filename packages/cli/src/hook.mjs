import fs from 'node:fs'

import { getAdapter } from './adapters.mjs'
import { anonymousSession, billingOf, hostIdDigest, measurements } from './record.mjs'
import { sha256, shortSessionId } from './util.mjs'
import { isHostInjectedRef } from './views.mjs'

const SECRET_TOKEN_RE = /(?:\b(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA)[A-Za-z0-9_-]{6,}\b|\bBearer\s+\S+)/gi
const URL_CREDENTIAL_RE = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi
const BARE_USERINFO_RE = /(?<![A-Za-z0-9_./-])([A-Za-z0-9._-]+:[^\s/@]+)@(?=[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g
const SECRET_ASSIGNMENT_RE = /(?<![A-Za-z0-9_])([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const HOME_PATH_RE = /\/(?:Users|home)\/[^/\s]+/g
const WINDOWS_HOME_RE = /\b[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/gi

function refSnippet(value, max = 96) {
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

function firstErrorText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) return part
      if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim()) return part.text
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

// 识别和分类共用规则，避免命中后被归为普通否定。
const EXPLICIT_CORRECTION = /不对(?!称)|不是这样|不是这个|(?<!不)错了|又错|重做|重新来|重新做|还是不行|\bwrong\b|\bredo\b|\bthat'?s not\b|\bnot what\b/i
const CHINESE_PREFERENCE = /^以后(?!\s*再(?:说|讲|看|聊|讨论))|(?:以后|往后)[^。\n]{0,12}都|以后(?:不要|别)|不要再|从现在开始|记住[，,]|下次.{0,12}记得|请一直保持/
const STANDING_PREFERENCE = /以后就|不再|\balways (?:do|use|check|sort)\b|\bfrom now on\b|\bgoing forward\b|\bnever\b|\bdon'?t ever\b|\bprefer\b.+\bover\b|\bremember to\b|\bmake sure\b/i
const NEW_INSTRUCTION = /改一下|改成|换成|用.+代替|\binstead\b|\buse .+ instead\b/i
const BARE_NEGATION = /^(?:no|nope|nah)\b|^不[，,。！!]|^(?:别|不要)(?:这样|这么|改|动|加|自动)/i

// 宽松捕获层：覆盖口语化/间接纠正与一次性临时调整，仅标记为 `candidate` 以进入复盘批次，
// 交由宿主模型结合上下文判断，绝不作为 `explicit` 走无人自动合并。
const CANDIDATE_CORRECTION = /逻辑反了|顺序反了|理解偏了|漏掉了|吞掉了|跑不通|没生效|不生效|不行[，,。！!]|还是报错|改坏了|覆盖掉了|不符合.{0,8}规范|不对劲|有\s*bug|别瞎改|(?:这次|这回|这轮|本次|临时|暂时|仅限当前|只限当前).{0,10}(?:先|把|用|跳过|调|允许)|\byou (?:broke|missed|forgot|overwrote|changed)\b|\bthat(?:'s| is)? (?:backwards|incorrect|not right|off by one|broke)\b|\bstill (?:failing|broken)\b|\bdoesn'?t work\b|\breturns NaN\b|\bwe cannot\b|\b(?:switch|change|rename)\b.{1,36}\bto\b|\bkeep\b.{1,24}\bpure\b|\b(?:just once|for now|this time|temporarily|one[- ]off)\b/i

export const CORRECTION_PATTERNS = [
  EXPLICIT_CORRECTION,
  CHINESE_PREFERENCE,
  STANDING_PREFERENCE,
  NEW_INSTRUCTION,
  BARE_NEGATION,
  /\bno[,.]\s/i,
  /\bnope\b/i,
  /\bdon'?t\b/i,
]

export const CANDIDATE_CORRECTION_PATTERNS = [CANDIDATE_CORRECTION]

/** Common false positives from the first version of the heuristic. */
export const NON_CORRECTION_PATTERNS = [
  /\bno problem\b/i,
  /\bno worries\b/i,
  /\bnot sure\b/i,
  /\bno idea\b/i,
  /\bnot now\b/i,
  /\bdon'?t know\b/i,
  /\bnever mind\b/i,
]

const STRONG_CORRECTION = /重做|重新|不对(?!称)|(?<!不)错了|wrong|redo|instead/i

// 问句（“What is wrong with this build?”）与否定（“That is not wrong”、
// “不用重做”）命中了上面的关键词，却不是“代理做错了”的证据。先过这道守卫，
// 问句和否定句既不算纠正，也不归为 explicit。
const QUESTION_OR_NEGATED = {
  question: /[?？]\s*$|^(?:what|why|how|where|when|who|which|is|are|was|were|do|does|did|can|could|should|would|will|have|has)\b|^(?:为什么|为何|怎么|怎样|如何|哪|是否|是不是|能不能|可不可以|有没有)/i,
  negated: /(?:不|别|不要|不用|不需要|不必|无需|没必要|没有必要)(?:用|要|必)?(?:重做|重新来|重新做|改|错|动)|没(?:有)?错|不是错|(?:n'?t|\bnot|\bnever)\s+(?:wrong|redo|redo it|change|be wrong)\b|\bnothing\s+(?:is|was|seems)\s+wrong\b|\b(?:no|don'?t)\s+(?:need|have)\s+to\s+(?:redo|change)\b/i,
}
function isQuestionOrNegated(text) {
  return QUESTION_OR_NEGATED.question.test(text) || QUESTION_OR_NEGATED.negated.test(text)
}
// 否定和疑问只作用于所在子句：「这里不用重做，但另一处重做」仍包含真实纠正。
const CLAUSE_SPLIT = /(?<=[，；;。！!？?\n])|\b(?:but|however)\b|(?=但(?:是)?)/i
function correctionClauses(text) {
  return text.split(CLAUSE_SPLIT).map((clause) => clause.trim()).filter((clause) =>
    clause !== '' && !isQuestionOrNegated(clause))
}
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/** 32 MiB: transcripts can be large; a hook must not block a turn for long. */
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024

export function isStrictCorrection(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CORRECTION_PATTERNS.some((re) => re.test(clause)))
}

export function looksLikeCorrection(text) {
  if (isStrictCorrection(text)) return true
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CANDIDATE_CORRECTION_PATTERNS.some((re) => re.test(clause)))
}

/**
 * Which kind of feedback a message is.
 *
 * "The user sent a message that matched a keyword" is one signal; the audit's
 * point was that the *kinds* differ in what they prove. A rejection of worked-on
 * code ("不对，重做", "that's not what I asked") is evidence the agent got
 * something wrong. A standing preference ("以后都用 …", "always do X") is a rule
 * for the future, not a failure. An instruction ("改成 …", "use instead") is new
 * work, not a correction. A bare negation ("no") is weaker still, and
 * `candidate` is a loose-captured turn queued for the host model to inspect
 * during reflection — never trusted for unattended auto-merge.
 *
 * The categories are recorded per signal so the gate can prefer a real
 * correction, and so `analytics` can say what the loop has actually been fed.
 * Only the first matching category counts for one message: counting a
 * preference and its wording twice would inflate the evidence.
 */
export function correctionCategory(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  const clauses = correctionClauses(trimmed)
  if (clauses.length === 0) return null
  if (clauses.some((clause) => EXPLICIT_CORRECTION.test(clause))) return 'explicit'
  if (clauses.some((clause) => CHINESE_PREFERENCE.test(clause) || STANDING_PREFERENCE.test(clause))) return 'preference'
  if (clauses.some((clause) => NEW_INSTRUCTION.test(clause))) return 'instruction'
  if (clauses.some((clause) => BARE_NEGATION.test(clause))) return 'negation'
  if (clauses.some((clause) => CANDIDATE_CORRECTION.test(clause))) return 'candidate'
  return 'negation'
}

// 在摘要前标记一次性要求，保留本轮纠正计数，避免把它当作长期约束的证据。
export function isTemporaryCorrection(text) {
  return /这次|这回|这轮|这一次|本次|本轮|临时|暂时|仅限当前|只限当前|\b(?:this (?:time|once|turn|task|session)|for now|temporar(?:y|ily)|one[- ]off|just once)\b/i.test(text)
}

/** Counts per category, for one record's S2 signal. */
function emptyCategories() {
  return { explicit: 0, instruction: 0, preference: 0, negation: 0, candidate: 0 }
}

/**
 * Read a transcript, or as much of its tail as is safe. Returns
 * `{ text, truncated }`: the caller must know whether it saw the whole session,
 * because a clean tail proves nothing about the head it never read.
 */
function readTranscript(file) {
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

function parseLines(text, onInvalid) {
  const entries = []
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
const TEXT_BLOCK_TYPES = new Set(['text', 'input_text', 'output_text'])

function textBlocks(entry) {
  const texts = []
  const content = entry?.message?.content ?? entry?.content ?? entry?.payload?.content
  if (typeof content === 'string') texts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (TEXT_BLOCK_TYPES.has(block?.type) && typeof block.text === 'string') texts.push(block.text)
    }
  }
  if (typeof entry?.text === 'string') texts.push(entry.text)
  return texts
}

const USER_ROLES = new Set(['user'])

/**
 * A transcript that holds only the assistant's final message — which is all
 * ZCode's `transcript_path` ever contains — says nothing about whether the turn
 * went well. Counting it as `success` is the same overclaim as trusting a
 * truncated read.
 */
function hasSessionEvidence(entries) {
  let found = false
  for (const entry of entries) {
    walkGeneric(entry, (node) => {
      if (found) return
      if (USER_ROLES.has(node.role) || TOOL_OUTPUT_TYPES.has(node.type)) found = true
    })
  }
  return found
}

const TOOL_OUTPUT_TYPES = new Set([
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
function toolOutputExitFailure(node) {
  if (!TOOL_OUTPUT_TYPES.has(node?.type)) return false
  const blocks = Array.isArray(node.output) ? node.output : Array.isArray(node.content) ? node.content : []
  for (const block of blocks) {
    const text = typeof block === 'string' ? block : block?.text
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

function makeSignals(errors, corrections, errorRefs, correctionRefs, categories = null) {
  const signals = []
  if (errors > 0) {
    signals.push({ type: 'S1', name: 'tool_error', count: Math.min(errors, 99), refs: errorRefs.slice(0, 10) })
  }
  if (corrections > 0) {
    signals.push({
      type: 'S2',
      name: 'user_correction',
      count: Math.min(corrections, 99),
      refs: correctionRefs.slice(0, 10),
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
function normalizeCorrection(text) {
  return String(text).replace(/\s+/g, ' ').trim().toLowerCase()
}

// Claude 的 input_tokens 已排除缓存读写，不能再减一次。
function nativeBilling(raw, provider = raw.provider, model = raw.model) {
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
function messageLink(entry) {
  const stamp = entry.timestamp ?? entry.ts ?? entry.message?.timestamp
  const parsed = typeof stamp === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/i.test(stamp) ? Date.parse(stamp) : NaN
  const task = hostIdDigest(entry.taskId ?? entry.task_id ?? entry.message?.taskId ?? entry.message?.task_id)
  const turn = hostIdDigest(entry.turnId ?? entry.turn_id ?? entry.message?.turnId ?? entry.message?.turn_id)
  return { ts: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null, ...(task && { task }), ...(turn && { turn }) }
}

// 同一请求可拆成多条助手消息。按请求或消息 ID 取最后一份快照，不按文本或用量猜重复。
function claudeUsage(entries, acc, provider, incomplete) {
  const calls = new Map()
  const models = new Set()
  let snapshot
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
      tokens: { in: message.usage?.input_tokens, out: message.usage?.output_tokens },
      ...(billing && { billing }),
    }
  })
  if (models.size !== 1) return {}
  const [model] = models
  let billing
  if (messages.length) {
    const total = { provider, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    for (const { message } of messages) {
      const part = nativeBilling(message, message.provider ?? provider)
      if (!part || part.provider !== provider) return {}
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) total[key] += part[key]
    }
    billing = billingOf(total)
  } else if (snapshot) {
    const u = snapshot[model]
    billing = billingOf({ provider, model, input: u?.inputTokens, output: u?.outputTokens,
      cacheRead: u?.cacheReadInputTokens, cacheWrite: u?.cacheCreationInputTokens })
  }
  if (!billing) return {}
  return { billing, requestId: messages.length === 1 ? messages[0].requestId : undefined }
}

function hookMeasurements(raw, usage) {
  const { requestId, ...fields } = measurements({ ...usage, accepted: raw.accepted, humanMinutes: raw.humanMinutes })
  return requestId ? { ...fields, requestHash: requestId } : fields
}

function payloadUsage(raw) {
  return { billing: raw.billing ?? nativeBilling(raw), requestId: raw.requestId ?? raw.request_id }
}

function claudeAccumulator(entries) {
  const acc = {
    explicit: [],
    errors: 0,
    corrections: 0,
    writes: 0,
    errorRefs: [],
    correctionRefs: [],
    correctionCategories: emptyCategories(),
    tokens: { in: 0, out: 0 },
  }
  const seenCorrections = new Set()
  const toolNames = new Map()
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
      for (const block of content) {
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
              const msg = refSnippet(firstErrorText(block.content), 80)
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
        errorDetail = refSnippet(rawErr, 80)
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
        const snippet = refSnippet(text, 80)
        acc.correctionRefs.push(snippet ? `${ref}: ${snippet}` : ref)
        const category = correctionCategory(text)
        if (category) acc.correctionCategories[category] += 1
        if (category === 'explicit') acc.explicit.push(link)
      }
    }
  })

  return acc
}

function walkGeneric(value, visit, seen = new WeakSet(), depth = 0) {
  if (value == null || depth > 8) return
  if (Array.isArray(value)) {
    for (const item of value) walkGeneric(item, visit, seen, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  visit(value)
  for (const item of Object.values(value)) walkGeneric(item, visit, seen, depth + 1)
}

// Codex writes the same failure twice: once as a model-facing `response_item`
// (`custom_tool_call_output`) and once as a UI `event_msg` item
// (`CommandExecution`). Counting both made one failing command look like two.
const DUPLICATE_EVENT_ITEM_TYPES = new Set([
  'CommandExecution',
  'FileChange',
  'McpToolCall',
  'PatchApply',
  'WebSearch',
])

function genericAccumulator(root) {
  const acc = {
    errors: 0,
    corrections: 0,
    writes: 0,
    errorRefs: [],
    correctionRefs: [],
    correctionCategories: emptyCategories(),
    tokens: { in: 0, out: 0 },
  }
  const seenCorrections = new Set()
  const toolNames = new Map()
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
        80,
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
        const snippet = refSnippet(text, 80)
        acc.correctionRefs.push(snippet ? `${ref}: ${snippet}` : ref)
        const category = correctionCategory(text)
        if (category) acc.correctionCategories[category] += 1
      }
    }
  })

  return acc
}

function baseRecord(raw, tool, cwd, transcriptRequestId) {
  const given = raw.session_id ?? raw.sessionId ?? raw.session ?? raw.conversation_id
  const directory = typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : cwd
  const session = typeof given === 'string' && given.trim() ? shortSessionId(given)
    : anonymousSession(raw, { tool, source: 'native-hook', cwd: directory, transcriptRequestId })
  return { session, cwd: directory }
}

function transcriptPathOf(raw) {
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
function zcodeSignal(raw, base) {
  const digest = (value) => sha256(normalizeCorrection(value)).slice(0, 16)
  const event = raw.hook_event_name ?? raw.hookEventName
  if (event === 'UserPromptSubmit') {
    const prompt = raw.prompt
    if (!looksLikeCorrection(prompt) || correctionCategory(prompt) !== 'explicit') return null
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
function translateGeneric(raw, { tool, cwd, measurePayload = false }) {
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
const ZCODE_SIGNAL_EVENTS = new Set(['UserPromptSubmit', 'PostToolUseFailure'])

function translateZcode(raw, { tool, cwd }) {
  const event = raw.hook_event_name ?? raw.hookEventName
  if (ZCODE_SIGNAL_EVENTS.has(event)) return zcodeSignal(raw, baseRecord(raw, tool, cwd))
  return translateGeneric(raw, { tool, cwd, measurePayload: true })
}

function translateClaude(raw, { tool, cwd }) {
  const event = raw.hook_event_name ?? raw.hookEventName
  const transcriptPath = transcriptPathOf(raw)
  const read = typeof transcriptPath === 'string' ? readTranscript(transcriptPath) : null
  let incomplete = read?.truncated
  const entries = read === null ? [] : parseLines(read.text, () => { incomplete = true })
  const acc =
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
      claude: { usage: acc.usage, corrections: acc.explicit },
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
const TRANSLATORS = { claude: translateClaude, zcode: translateZcode, generic: translateGeneric }

/**
 * The translator name an adapter descriptor declares. A descriptor without the
 * field, or with a name this kernel does not implement, stays on `generic`.
 */
export function translatorFor(tool, { cwd = process.cwd(), kernelRoot = null } = {}) {
  const declared = getAdapter(tool, { cwd, kernelRoot })?.translator
  return typeof declared === 'string' && Object.hasOwn(TRANSLATORS, declared) ? declared : 'generic'
}

export function translateHook(raw, { tool = 'unknown', cwd = process.cwd(), kernelRoot = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('hook payload must be a JSON object')
  }

  return TRANSLATORS[translatorFor(tool, { cwd, kernelRoot })](raw, { tool, cwd })
}
