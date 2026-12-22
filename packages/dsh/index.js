import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'

import path from 'node:path'

import { createPanel, createRootResolver, kernelEnv, runKernelJson } from './panel.js'
import { createReflector } from './reflection.js'
import { createReceipts } from './receipts.js'

/**
 * nebis adapter for DeepSeek Harness.
 *
 * DSH has no hooks file; the only surface is a Cordis plugin. The plugin's job
 * is to summarise a finished turn into the normalized record shape and hand it
 * to the kernel on stdin. It does not read DSH's session log (zstd JSONL, not a
 * public contract); it listens to the public session event stream.
 *
 * Measured on DSH 0.2.2-rc.5:
 *
 *   - `agent/turn-stopping` is dispatched with `{ turn: <number>, signal }` —
 *     no session id and no events. The first version of this adapter assumed a
 *     turn object there, so a real install recorded every turn as session
 *     "unknown" with no signals; the shape is not close enough to guess from.
 *   - `session/event` carries `(session, event)`; `session.header.id` is the
 *     session id the kernel wants.
 *   - Surface events: `tool/result` (a `data.error` means the tool failed),
 *     `user/message` (content blocks), and `turn/end`, which closes the turn.
 *
 * So a record is written once per `turn/end`, from the events accumulated since
 * the previous one. Everything that needs judgement happens later, in a fresh
 * session; this file only measures.
 */

export const name = 'nebis-dsh'

// One turn's event list is bounded: a long agent turn can emit thousands of
// stream chunks, and a plugin that grows without limit is a plugin that leaks in
// a process it does not own.
const MAX_EVENTS = 400
const MAX_SESSIONS = 50
// Consumption tracking has its own bounds. A turn that reads twenty skills is
// already unusual (the kernel keeps twenty `skills_used` names per record), and
// a call table that never shrinks is a leak in a process this plugin does not own.
const MAX_READS = 20
const MAX_SKILL_CALLS = 50
/** The kernel's skill-name shape (`SKILL_NAME` in `packages/cli/src/validate.mjs`). */
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/

const PLAYWRIGHT_LIKE_ERROR = /\b(ENOENT|EACCES|command not found|exit(?:ed)? (?:with )?(?:code )?[1-9]\d*)\b/

/** The session id the kernel records: `session.header.id` on DSH 0.2.2-rc.5. */
function sessionIdOf(session) {
  const id = session?.header?.id ?? session?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/** User-visible text of a message whose content is blocks. */
function messageText(message) {
  if (typeof message === 'string') return message
  if (typeof message?.text === 'string') return message.text
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * Whether a `user/message` is text the person wrote, rather than the host
 * putting something into the conversation.
 *
 * DSH delivers *every* context block to the model through the same event type:
 * the time snapshot, the skill catalog, a loaded skill's body, the workspace
 * instructions, a goal round, a settled subagent notice, an approval-policy
 * change, a working-directory change. `type` says `user/message` for all of
 * them; `source.kind` says who wrote it. Measured over the 682 session files in
 * this machine's `~/.dsh/sessions` (2026-12-11): 19 kinds, and only `user`
 * (1246 messages) is prose a human typed. The rest — `goal` (305),
 * `subagent-settled` (194), `skill-invocation` (33), `tool-jobs` (286),
 * `user-approval` (56), `schedule` (15), … — is the host talking to the model.
 *
 * This is the primary guard, and it is structural rather than textual: a
 * correction counted from one of those is a fabrication, and a fabricated S2 is
 * worse than a missed one because the record's `source` is `plugin`, so the
 * gate treats it as evidence. Measured on the real queue: 8 of the 9 S2 signals
 * that carried a `refs` entry quoted host-injected text, and the reflection
 * batch built on them could only produce "the user corrected the work twice"
 * with nothing to propose.
 *
 * An absent `source` is treated as human. That covers a capture written before
 * the field existed and the event shape the tests hand in — the case where
 * nothing is known — and the text guard below still filters a skill body that
 * arrives without a kind. Anything else, including a non-string kind, is not a
 * person: fail closed.
 */
function isHumanMessage(data) {
  const kind = data?.source?.kind
  if (kind === undefined || kind === null) return true
  return kind === 'user'
}

/**
 * The fallback guard: text the host injected, recognised by its own markup.
 *
 * A loaded skill arrives as a `user/message` whose body is the skill's own
 * markdown inside `<skill_content>` / `<skill_resources>` tags. DSH 0.2.2-rc.5
 * tags it `source.kind: 'skill-invocation'`, which the kind check above already
 * refuses; this catches the same body in a capture that carries no `source` at
 * all. Fed to the correction heuristic, that markdown reads as the user
 * objecting to the agent's work — measured on a real session: a `nebis-memory`
 * skill injection became `S2 user_correction` with the whole skill body in
 * `refs`.
 */
function isInjectedBlock(text, legacy = false) {
  const value = String(text ?? '').trimStart()
  if (/^<skill_(content|resources)\b/i.test(value)) return true
  // 旧版事件缺少来源，必须在计算指纹前识别宿主标记，避免把提示当作用户证据。
  return legacy && (/^<(goal_round|goal_complete|subagent-settled|tool-jobs|user-approval|schedule)\b/i.test(value) ||
    value.startsWith('Background subagent ') || value.startsWith('[SCHEDULE REMINDER BATCH]'))
}

/**
 * The skill names a host loads, kept apart from the event window.
 *
 * A read is the consumption half of the loop: `nebis usage` is what `audit`,
 * `analytics`, `report` and `trace` read to say whether a merged skill was ever
 * opened. Until this existed the only writer was a person typing the command,
 * so "never read" described the recorder, not the skill.
 *
 * Two shapes mean a skill was read, both measured on DSH 0.2.2-rc.5:
 *
 *   - the model called the `skill` tool and it succeeded: a `tool/call` with
 *     `name: 'skill'` and `arguments: '{"name":"…"}'`, then a `tool/result`
 *     whose `message.toolCallId` is that call and which carries no error. The
 *     name in the result's `<skill_content name="…">` is what was loaded, so
 *     it wins over the name that was asked for.
 *   - the user invoked the skill directly: a `user/message` whose
 *     `source.kind` is `skill-invocation`, which names the skill in `source.name`.
 *
 * Three things are deliberately *not* reads: the skill catalog (a
 * `user/message` with `source.kind: 'skill-catalog'` — it lists what could be
 * loaded), a `skill` call that failed (the tool refuses before loading), and a
 * name that is not a skill name at all.
 *
 * This tracks calls and reads itself instead of deriving them from the turn's
 * event list, because that list is capped at `MAX_EVENTS`: in a long turn the
 * oldest events are dropped, and a skill read at the start of one would be lost
 * with them.
 */
export function createSkillReads() {
  const calls = new Map()
  const reads = new Set()
  const add = (name) => {
    // The kernel's own skill-name shape. Anything else cannot name a skill in a
    // store, and passing it on would only make the kernel refuse the whole call.
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) return
    if (reads.size >= MAX_READS && !reads.has(name)) return
    reads.add(name)
  }
  return {
    observe(event) {
      const type = event?.type
      const data = event?.data ?? event
      if (type === 'user/message') {
        if (data?.source?.kind === 'skill-invocation') add(data.source.name)
        return
      }
      if (type === 'tool/call') {
        if (data?.name !== 'skill' || typeof data.callId !== 'string') return
        if (calls.size >= MAX_SKILL_CALLS) calls.delete(calls.keys().next().value)
        calls.set(data.callId, skillNameFromArguments(data.arguments))
        return
      }
      if (type !== 'tool/result') return
      const callId = data?.message?.toolCallId
      const asked = typeof callId === 'string' && calls.has(callId) ? calls.get(callId) : undefined
      if (typeof callId === 'string') calls.delete(callId)
      // A failed call loaded nothing. The host refuses before reading the body
      // (unknown name, not model-invocable), so counting it would record a read
      // of a skill nobody saw.
      if (data?.error || data?.message?.isError === true) return
      const loaded = skillNameFromResult(data)
      // Without a call to match, the canonical block is the only evidence that
      // the host rendered a skill; with one, a success is a load whatever the
      // result looks like.
      if (loaded !== null) add(loaded)
      else if (asked !== undefined) add(asked)
    },
    /** The names read since the last drain, in order, and forget everything. */
    drain() {
      const names = [...reads]
      reads.clear()
      calls.clear()
      return names
    },
  }
}

/** The `name` a `skill` tool call asked for, or null. */
function skillNameFromArguments(args) {
  let parsed = args
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args)
    } catch {
      return null
    }
  }
  return parsed && typeof parsed === 'object' && typeof parsed.name === 'string' ? parsed.name : null
}

/** The name on a result's `<skill_content name="…">` block, or null. */
function skillNameFromResult(data) {
  const content = data?.message?.content
  if (!Array.isArray(content)) return null
  for (const block of content) {
    const text = typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''
    const match = /^\s*<skill_content\s+name="([^"]*)"/.exec(text)
    // The host escapes the attribute; a name that needed escaping is not a skill
    // name, so it falls through to the name the call asked for.
    if (match && SKILL_NAME.test(match[1])) return match[1]
  }
  return null
}

// 只认宿主给出的整轮用量，不遍历工具返回值或拼接流式事件。
function turnMeasurements(data) {
  const fields = {}
  const usage = data.billing ?? data.usage
  const provider = usage?.provider ?? data.provider
  const model = usage?.model ?? data.model
  const input = usage?.input ?? usage?.input_tokens
  const cacheRead = usage?.cacheRead ?? usage?.cache_read_input_tokens
  const cacheWrite = usage?.cacheWrite ?? usage?.cache_creation_input_tokens
  const output = usage?.output ?? usage?.output_tokens
  if (validIdentifier(provider) && validIdentifier(model) &&
      [input, cacheRead, cacheWrite, output].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    fields.billing = { provider, model, input, cacheRead, cacheWrite, output }
    fields.usageKind = 'turn'
  }
  const id = data.requestId ?? data.request_id ?? usage?.requestId
  if (typeof id === 'string' && id.trim()) fields.requestHash = createHash('sha256').update(id).digest('hex')
  if (typeof data.accepted === 'boolean') fields.accepted = data.accepted
  if (Number.isFinite(data.humanMinutes) && data.humanMinutes >= 0) fields.humanMinutes = data.humanMinutes
  return fields
}

/**
 * Which route one event names, or null when it names none.
 *
 * DSH reports the model in two places. `model/selection` is the *change* event —
 * it fires when a person or a preset switches models, not on every turn — so
 * 189 turns sampled from this machine carried one in 6. `request/header` carries
 * the route with every request, which is what a turn is actually billed against.
 * Reading only `model/selection` left 98.9% of real turns with no bill at all.
 */
function routeOf(event) {
  const data = event?.data ?? event
  const source = event?.type === 'model/selection' ? data
    : event?.type === 'request/header' ? data?.header?.config
      : null
  if (!source) return null
  const { provider, model } = source
  if (!validIdentifier(provider) || !validIdentifier(model)) return null
  return { provider, model }
}

/**
 * 整轮用量在 DSH 里不在 `turn/end` 上，而在每条 `assistant/message` 的
 * `data.usage` 里（`inputTokens` 不含缓存，`totalTokens` 含输出）。只累加宿主
 * 报过输入和输出的消息；任何一条缺这两项就整轮不记，未知好过记错。
 *
 * 路由按 `model/selection`、`request/header`、上一轮继承的顺序取用；本轮内
 * 观察到两个不同路由时整轮不记（换过模型，合并会把两笔账单记到一个模型上）。
 */
export function createUsageAccumulator(previousRoute = null) {
  const routes = new Set()
  let route = null
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  let messages = 0
  let complete = true
  return {
    observe(event) {
      const named = routeOf(event)
      if (named) {
        // `model/selection` wins over `request/header` when both name a route this
        // turn: it is the explicit choice, and the header is what it resolved to.
        if (!route || event?.type === 'model/selection') route = named
        routes.add(JSON.stringify([named.provider, named.model]))
        return
      }
      const data = event?.data ?? event
      if (event?.type !== 'assistant/message' || data?.message?.role !== 'assistant') return
      messages += 1
      const usage = data?.usage
      const input = usage?.inputTokens
      const output = usage?.outputTokens
      if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) { complete = false; return }
      const cacheRead = usage?.cacheReadTokens ?? 0
      const cacheWrite = usage?.cacheWriteTokens ?? 0
      if (![cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0)) { complete = false; return }
      totals.input += input
      totals.cacheRead += cacheRead
      totals.cacheWrite += cacheWrite
      totals.output += output
    },
    result() {
      // A turn with no route of its own runs on whatever was chosen last; that is the
      // route the host is still billed against, and the session carried it forward.
      // Two different routes in one turn must NOT be inherited by the next one: the
      // first route seen used to be returned and stored, so a later turn with no
      // route event was billed to the wrong model.
      if (routes.size > 1) return { route: null }
      const resolved = route ?? (routes.size === 0 ? previousRoute : null)
      if (!complete || messages === 0 || !resolved) return { route: resolved }
      if (!Object.values(totals).every((n) => Number.isSafeInteger(n) && n >= 0)) return { route: resolved }
      return { billing: { provider: resolved.provider, model: resolved.model, ...totals }, usageKind: 'turn', route: resolved }
    },
  }
}

function accumulateUsage(events, previousRoute = null) {
  const accumulator = createUsageAccumulator(previousRoute)
  for (const event of events) accumulator.observe(event)
  return accumulator.result()
}

/** Collapse one finished turn's events into the signals the kernel understands. */
export function summarizeTurn(turn, config = {}) {
  // `events` is the real shape; a bare array is accepted so a captured stream
  // can be replayed into the summariser without wrapping it.
  const events = Array.isArray(turn?.events) ? turn.events : Array.isArray(turn) ? turn : Array.isArray(turn?.steps) ? turn.steps : []
  const signals = []
  let measurements = {}
  let toolErrors = 0
  // What failed, not just that something did. DSH reports the error object
  // beside the result message, and the kernel's `refs` field is what a
  // reflection reads to say "the Bash tool kept failing with ENOENT" instead of
  // "there were three tool errors". `hook.mjs` has always filled it; this
  // adapter did not, so every DSH S1 arrived as `refs: []` and no proposal could
  // name the failure it was built on.
  const errorRefs = []
  const skillCalls = new Map()
  // What the user objected to, not only that they did.
  const correctionRefs = []
  let userCorrections = 0
  const correctionCategories = { explicit: 0, instruction: 0, preference: 0, negation: 0 }
  // The slice starts at the last turn/end, so the first user message of a turn
  // has no action in front of it unless an earlier turn already ran. That is
  // the request; a message that follows a tool result is feedback on the work.
  let sawAgentAction = Number(turn?.priorTurns) > 0

  for (const event of events) {
    const type = event?.type
    const data = event?.data ?? event
    if (type === 'turn/end') measurements = turnMeasurements(data)
    if (type === 'assistant/message' && data?.message?.role === 'assistant' && Array.isArray(data.message.content)) {
      for (const block of data.message.content) {
        if (block?.type !== 'tool-call' || typeof block.id !== 'string' || !block.id) continue
        const name = block.name === 'skill' && skillNameFromArguments(block.arguments)
        if (typeof name === 'string' && SKILL_NAME.test(name)) skillCalls.set(block.id, name)
        else skillCalls.delete(block.id)
      }
    }
    if (type === 'tool/result') {
      sawAgentAction = true
      const callId = data?.message?.toolCallId
      const skill = skillCalls.get(callId)
      skillCalls.delete(callId)
      // A tool failure is `data.error`, not a non-zero exit in the message: DSH
      // reports the error object beside the result message.
      if (!abortedToolError(data) &&
          (data?.error || data?.message?.isError === true || Number(data?.exitCode) > 0)) {
        toolErrors += 1
        errorRefs.push(toolErrorRef(data, skill))
      }
    } else if (type === 'user/message') {
      // Only what the person typed can be a correction. The host injects a
      // dozen kinds of context through this same event type; counting those was
      // the whole false-S2 problem.
      if (!isHumanMessage(data)) continue
      const text = messageText(data)
      if (isInjectedBlock(text, data?.source?.kind == null)) continue
      if (sawAgentAction && looksLikeCorrection(text)) {
        userCorrections += 1
        const ref = correctionRef(text)
        if (ref !== '') correctionRefs.push(ref)
        const category = correctionCategory(text)
        if (category) correctionCategories[category] += 1
      }
    }
  }

  // 宿主只在 `turn/end` 报整轮用量时直接采用；DSH 逐条消息报，就在回合内累加。
  // 上一轮的路由一并传进去：没换模型的那一轮不会自己再报一次选型。
  if (!measurements.billing) {
    measurements = {
      ...(turn?.usage ?? accumulateUsage(events, turn?.previousRoute ?? config.previousRoute ?? null)),
      ...measurements,
    }
  }

  if (toolErrors > 0) {
    signals.push({
      type: 'S1',
      name: 'tool_error',
      count: toolErrors,
      ...(errorRefs.length > 0 ? { refs: errorRefs.slice(0, 10) } : {}),
    })
  }
  if (userCorrections > 0) {
    const categories = Object.fromEntries(
      Object.entries(correctionCategories).filter(([, count]) => count > 0),
    )
    signals.push({
      type: 'S2',
      name: 'user_correction',
      count: userCorrections,
      ...(correctionRefs.length > 0 ? { refs: correctionRefs.slice(0, 10) } : {}),
      ...(Object.keys(categories).length ? { categories } : {}),
    })
  }

  // `route` 是给适配器跨轮记住选型用的，不属于要发给内核的记录。
  const { route: resolvedRoute, ...measured } = measurements
  return {
    tool: config.tool ?? 'deepseek-harness',
    session: String(turn?.sessionId ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
    ...measured,
    ...(resolvedRoute ? { route: resolvedRoute } : {}),
    artifacts: { skills_used: turn?.skillsUsed ?? [], files_written: turn?.filesWritten ?? 0 },
  }
}

/**
 * 用户主动中止的调用不是机械失败：它没有可复用的教训，只有中止记录的批次
 * 也没有任何可发送的观测，会让自动复盘停在“来源不明”上。
 */
function abortedToolError(data) {
  const err = data?.error
  return err?.name === 'AbortError' || err?.code === 'ABORTED'
}

/**
 * One line naming a failed tool call, for the kernel's `refs`.
 *
 * `BashError(ENOENT)` is what makes an S1 actionable: the error class says which
 * family of thing broke and the code says why. A result that carries none of
 * them still gets one entry, so the count and the reference list cannot disagree
 * about how many calls failed.
 */
function toolErrorRef(data, skill) {
  const err = data?.error
  const name = err?.name ?? err?.type ?? null
  const code = typeof err === 'object' ? err?.code ?? null : null
  const exit = Number(data?.exitCode) > 0 ? `exit ${data.exitCode}` : null
  const parts = [name, code].filter(validIdentifier)
  if (exit) parts.push(exit)
  if (parts.length === 0) {
    // 仅匹配宿主固定的报错和原调用名称，回执只保留类别。
    const blocks = data?.message?.content
    if (skill && data.message.isError === true && Array.isArray(blocks) && blocks.length === 1 &&
        blocks[0]?.type === 'text' && blocks[0].text === `Error: skill "${skill}" is unknown or no longer available`) return 'SKILL_UNAVAILABLE'
    return 'tool:error'
  }
  const head = parts[0]
  const rest = parts.slice(1)
  return rest.length > 0 ? `${head}(${rest.join(', ')})` : head
}

// 纠正按类别和摘要关联，不把用户原话发往内核。
function correctionRef(text) {
  const digest = createHash('sha256').update(text.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex')
  const kind = correctionCategory(text)
  const temporary = /这次|这回|这轮|这一次|本次|本轮|临时|暂时|仅限当前|只限当前|\b(?:this (?:time|once|turn|task|session)|for now|temporar(?:y|ily)|one[- ]off|just once)\b/i.test(text)
  return `${temporary && kind === 'explicit' ? 'temporary' : kind}#${digest.slice(0, 16)}`
}

function validIdentifier(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@+-]{0,159}$/i.test(value) &&
    !/\/\/|^(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA|Bearer\b)/i.test(value)
}

// Kept list-for-list identical to `hook.mjs` in the kernel. These are duplicated
// rather than imported because this package ships on its own, so a drift here is
// invisible to the kernel: the same user message would count as S2 evidence on
// one host and not on another. `plugins.mjs` runs a shared corpus through all
// three implementations and fails on any disagreement.
// 识别和分类共用规则，避免命中后被归为普通否定。
const EXPLICIT_CORRECTION = /不对(?!称)|不是这样|不是这个|(?<!不)错了|又错|重做|重新来|重新做|还是不行|\bwrong\b|\bredo\b|\bthat'?s not\b|\bnot what\b/i
const CHINESE_PREFERENCE = /^以后(?!\s*再(?:说|讲|看|聊|讨论))|(?:以后|往后)[^。\n]{0,12}都|以后(?:不要|别)|不要再/

const CORRECTION_PATTERNS = [
  EXPLICIT_CORRECTION, CHINESE_PREFERENCE, /改一下/, /改成/,
  /\balways do\b/i, /\binstead\b/i, /\bno[,.]\s/i, /\bnope\b/i, /\bdon'?t\b/i,
]
const NON_CORRECTION_PATTERNS = [
  /\bno problem\b/i, /\bno worries\b/i, /\bnot sure\b/i, /\bno idea\b/i, /\bnot now\b/i,
  /\bdon'?t know\b/i,
]
const STRONG_CORRECTION = /重做|重新|不对(?!称)|(?<!不)错了|wrong|redo|instead/i

// 问句（“What is wrong with this build?”）与否定（“That is not wrong”、
// “不用重做”）命中了上面的关键词，却不是“代理做错了”的证据。先过这道守卫，
// 问句和否定句既不算纠正，也不归为 explicit。
const QUESTION_OR_NEGATED = {
  question: /[?？]\s*$|^(?:what|why|how|where|when|who|which|is|are|was|were|do|does|did|can|could|should|would|will|have|has)\b|^(?:为什么|为何|怎么|怎样|如何|哪|是否|是不是|能不能|可不可以|有没有)/i,
  negated: /(?:不|别|不要|不用|不必|无需|没必要|没有必要)(?:用|要|必)?(?:重做|重新来|重新做|改|错|动)|没(?:有)?错|不是错|(?:n'?t|\bnot|\bnever)\s+(?:wrong|redo|redo it|change|be wrong)\b|\b(?:no|don'?t)\s+(?:need|have)\s+to\s+(?:redo|change)\b/i,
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

// The kind of feedback a correction is; see `nebis` hook.mjs. Duplicated rather
// than imported because this package ships on its own.
const STANDING_PREFERENCE = /以后就|不再|\balways do\b|\bfrom now on\b|\bnever\b|\bdon'?t ever\b/i
const NEW_INSTRUCTION = /改一下|改成|换成|用.+代替|\binstead\b|\buse .+ instead\b/i
const BARE_NEGATION = /^(no|nope|nah)\b/i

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
  return 'negation'
}

export function looksLikeCorrection(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CORRECTION_PATTERNS.some((re) => re.test(clause)))
}

/**
 * Run one kernel command, and never let it stall or fail the turn.
 *
 * A failure here is silent by design: a broken adapter must degrade to "no
 * record", never to a stalled turn. The cost of that silence is that a
 * misconfigured install is invisible — `nebis` off PATH, a read-only store, a
 * wrong `--command` — and the store simply never grows, with nothing to explain
 * why. `NEBIS_DEBUG=1` turns each failure into one line on stderr.
 *
 * stderr is drained either way: an unread pipe fills at 64 KiB and blocks the
 * child until the kill timer fires, which is the stall this path exists to avoid.
 */
function spawnQuiet(command, args, { cwd, input = null, label, timeoutMs = 30_000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: [input === null ? 'ignore' : 'pipe', input === null ? 'ignore' : 'pipe', 'pipe'],
      cwd,
      // Tell the kernel where this host's adapter lives (the DSH profile).
      env: kernelEnv(process.env),
    })
    // 持续排空输出，超过上限即无法核对整份回包。
    let stdout = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      if (stdout !== null) stdout = stdout.length + chunk.length <= 65536 ? stdout + chunk : null
    })
    // A child that exits before reading stdin makes this write fail; without a
    // listener that is an unhandled stream error in the host's process.
    child.stdin?.on('error', () => {})
    if (input !== null) child.stdin.end(input)
    const debug = Boolean(process.env.NEBIS_DEBUG)
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4096)
    })
    // Never block a turn on the adapter failing: a broken hook must degrade to
    // "no record", never to "the user's turn hangs".
    const timer = setTimeout(() => {
      resolve('timeout')
      child.kill('SIGKILL')
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
    }, timeoutMs)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code !== 0 || signal) {
        if (debug) {
          const last = stderr.trim().split('\n').pop() ?? ''
          process.stderr.write(`nebis adapter: ${command} ${label} exited ${signal ?? code}${last ? `: ${last}` : ''}\n`)
        }
        return resolve('exit')
      }
      if (input === null) return resolve(null)
      try {
        const result = JSON.parse(stdout)
        if (result?.queued === true && result.scope === 'user') return resolve(null)
      } catch { /* 未取得有效的入队确认 */ }
      resolve('unconfirmed')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      if (debug) {
        // A broken pipe is not "could not start": the command ran and exited
        // before reading the input, which is a different thing to fix.
        const why =
          err.code === 'EPIPE'
            ? `${command} exited before reading the ${label}`
            : `could not run ${command}: ${err.code ?? err.message}`
        process.stderr.write(`nebis adapter: ${why}\n`)
      }
      resolve('start')
    })
  }).catch(() => 'start')
}

function emit(record, command, commandArgs, timeoutMs) {
  return spawnQuiet(command, [...commandArgs, 'record', '--tool', record.tool, '--source', 'plugin', '--json'], {
    // Pin the store to the user scope. Without this the kernel resolves the
    // scope from whatever directory the app happened to be started in, so the
    // same install could record into a project store or into nothing.
    cwd: os.homedir(),
    input: JSON.stringify(record),
    label: 'record',
    timeoutMs,
  })
}

/**
 * Tell the kernel which skills this turn read.
 *
 * This is `nebis usage skill … --any-scope` — the same row a person writes by
 * hand, with the two differences automation needs: several names in one call,
 * and a scope chosen by where the item lives rather than by a flag the caller
 * cannot answer for. The working directory is the session's own, because that
 * is where the host looked for skills: a project store's skill and the user
 * store's skill of the same name are different items.
 */
function emitUsage(names, sessionId, cwd, command, commandArgs, record) {
  const id = record.task_id ?? record.turn_id
  const delivery = id == null ? [] : ['--delivery', `${record.task_id == null ? 'turn' : 'task'}-${createHash('sha256').update(String(id)).digest('hex').slice(0, 24)}`]
  // 工具与来源是这行记录的出处：缺了它们，宿主真正观察到的读取就只能在
  // Knowledge impact 里被排除，并让「缺少版本或宿主证据」永远报下去。
  const tool = typeof record.tool === 'string' && record.tool ? record.tool : 'deepseek-harness'
  return spawnQuiet(command, [...commandArgs, 'usage', 'skill', ...names, '--session', sessionId, '--any-scope',
    '--tool', tool, '--source', 'plugin', ...delivery], {
    cwd: cwd ?? os.homedir(),
    label: 'usage',
  })
}

/** Where the session runs, or null when the host did not say. */
function cwdOf(session) {
  const cwd = session?.header?.cwd ?? session?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : null
}

export function environmentReader(cwd, selection) {
  // 只记录摘要。依赖文件未变时复用内容哈希，避免面板轮询反复读取大锁文件。
  const cache = new Map()
  const files = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock',
    'pyproject.toml', 'requirements.txt', 'poetry.lock', 'uv.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts',
    'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile.lock', 'composer.lock']
  return () => {
    try {
      const { provider, model } = selection()
      if (![provider, model].every((item) => typeof item === 'string' && item.trim())) return null
      const parts = [cwd, provider, model]
      for (let root = cwd; ; root = path.dirname(root)) {
        for (const name of files) {
          const file = path.join(root, name)
          const stat = fs.lstatSync(file, { throwIfNoEntry: false })
          if (!stat) continue
          if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null
          const stamp = [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join('-')
          if (cache.get(file)?.stamp !== stamp) {
            const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
            cache.set(file, { stamp, hash })
          }
          parts.push([file, cache.get(file).hash])
        }
        if (root === os.homedir() || path.dirname(root) === root || fs.existsSync(path.join(root, '.git')) ||
            fs.existsSync(path.join(root, '.nebis'))) break
      }
      return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
    } catch { return null }
  }
}

/**
 * The panel's Host half.
 *
 * Two things are deliberately *not* here: no authentication (the shared API
 * routes are behind the Host's own browser trust and cookie fence, and a plugin
 * that re-implemented that would be a second place to get it wrong) and no
 * second gate (the page can apply a proposal, but only by running the kernel's
 * own `proposal accept`, so the risk table, the replay gate and the hash fences
 * are the ones that decide).
 *
 * `ctx.inject(['connection'])` is what keeps this optional: a composition without
 * a Web carrier has no `ctx.connection`, and the plugin then records turns and
 * serves no page, rather than failing to load.
 */
function installPanel(ctx, config, { command, commandArgs, readReceipt }) {
  const settings = config.panel ?? {}
  if (settings.enabled === false) return
  // A composition that cannot inject also cannot serve a browser (that is
  // `ctx.inject`'s own job), so there is nothing to install — and recording, which
  // is the reason this package exists, must not depend on the panel.
  if (typeof ctx.inject !== 'function') return
  const scope = settings.scope === 'project' ? 'project' : 'user'
  const configuredRoot = typeof settings.root === 'string' && settings.root !== '' ? path.resolve(settings.root) : null
  // The panel reads the store the records land in, which is the user store for
  // this plugin (`emit` pins cwd to $HOME for exactly that reason). A project
  // store needs a cwd *inside* that project, or the kernel refuses project scope
  // from the home directory — so the configured root decides the cwd, and the two
  // halves of the panel (what it watches, what it reports) cannot point at
  // different stores.
  const cwd = configuredRoot !== null ? path.dirname(configuredRoot) : os.homedir()
  const options = { command, commandArgs, scope, timeoutMs: Number(settings.timeoutMs) > 0 ? Number(settings.timeoutMs) : 15000 }
  const run = runKernelJson({ ...options, cwd })
  // 用户库存放多个项目。验收只认插件启动时确定的工作目录，网页不能指定路径。
  const taskCwd = scope === 'user' ? path.resolve(typeof settings.cwd === 'string' ? settings.cwd : '') : cwd
  const runFeedback = taskCwd === cwd ? run : runKernelJson({ ...options, cwd: taskCwd })
  // The team account is a file an operator points at (`nebis-ledger merge --out`),
  // not something the panel finds on its own: a page that guessed which ledger was
  // "the team" would show another team's numbers as confidently as this one's.
  const ledgerFile = typeof settings.ledger === 'string' && settings.ledger !== '' ? path.resolve(settings.ledger) : null
  // 项目只能提供记录，不能用仓库中的设置替用户开启自动复盘。
  const identity = createHash('sha256').update(JSON.stringify([scope, configuredRoot, command, commandArgs])).digest('hex')
  let selection = null
  const panel = createPanel({
    scope,
    environment: environmentReader(taskCwd, () => selection?.currentSelection()),
    stateFile: path.join(os.homedir(), '.dsh', 'nebis', `${identity}.json`),
    root: configuredRoot,
    run,
    runFeedback,
    readReceipt,
    taskProject: taskCwd === os.homedir() ? null : path.basename(taskCwd) || '/',
    resolveRoot: createRootResolver({ run, scope }),
    ledger: ledgerFile,
  })
  ctx.inject(['connection'], (scoped) => {
    // A panel that cannot register must not take the recorder down with it: this
    // function is called from `apply()`, so an escaping throw here would skip
    // `ctx.on('session/event')` and silently stop every future record — the one
    // failure this package exists to prevent. The reference plugin
    // (`dsh-context`) guards the same call the same way.
    for (const [route, handler] of Object.entries(panel.routes())) {
      try {
        scoped.effect(
          () =>
            scoped.connection.fetch.register({
              path: route,
              methods: ['POST'],
              requestBody: 'buffered',
              fetch: (request) => handler(request),
            }),
          `nebis: ${route}`,
        )
      } catch (err) {
        if (process.env.NEBIS_DEBUG) {
          process.stderr.write(`nebis panel: could not register ${route}: ${err?.code ?? err?.message ?? 'unknown'}\n`)
        }
      }
    }
    // The watcher is owned by this effect: unloading the plugin (or the whole
    // profile) closes every `fs.watch` handle it opened.
    try {
      scoped.effect(() => panel.start(), 'nebis: store watcher')
    } catch (err) {
      if (process.env.NEBIS_DEBUG) {
        process.stderr.write(`nebis panel: could not start the store watcher: ${err?.code ?? err?.message ?? 'unknown'}\n`)
      }
    }
  })
  // 缺少模型服务时仍保留审阅、记录、诊断和搜索。
  ctx.inject(['llm', 'agentDefaultModel'], (host) => {
    host.effect(() => {
      selection = host.agentDefaultModel
      panel.assistant.setModel(createReflector(host))
      return () => {
        selection = null
        panel.assistant.setModel(null)
      }
    }, 'nebis: isolated reflection')
  })
  return panel
}

// 只取宿主轮次事件和首步提供的标识。同一轮来源冲突时不猜测归属。
function hostIds(...sources) {
  if (sources.includes(null)) return null
  const ids = {}
  for (const key of ['turn', 'task']) {
    const values = sources.flatMap((data) => [data?.[`${key}_id`], data?.[`${key}Id`], key === 'turn' ? data?.turn : null])
      .filter((id) => Number.isSafeInteger(id) || (typeof id === 'string' && id.trim() && id.length <= 256))
    if (new Set(values.map(String)).size > 1) return null
    if (values.length) ids[`${key}_id`] = values[0]
  }
  return ids
}

// 只在首步已获准进入时附加消息，保持原始用户输入和其他中间件的决定。
function installRecall(ctx, sessionState, command, commandArgs) {
  ctx.inject(['subagents'], (host) => {
    host.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (payload?.step !== 1 || payload.signal?.aborted || decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
        const { agent, signal } = payload
        if (!agent || host.subagents.rootOf(agent) !== agent) return decision
        const session = sessionIdOf(agent.session)
        if (!session || decision.messages.some((m) => m?.source?.kind === name)) return decision
        const state = sessionState(session, agent.session)
        const cwd = state.cwd ?? cwdOf(agent.session)
        if (!cwd || !path.isAbsolute(cwd)) return decision
        const prompt = decision.messages.filter((m) => m?.source?.kind === 'user' && Array.isArray(m.content))
          .flatMap((m) => m.content.filter((b) => b?.type === 'text' && typeof b.text === 'string' && !isInjectedBlock(b.text)).map((b) => b.text))
          .join('\n').trim()
        if (!prompt) return decision
        state.recallCwd = cwd
        state.recallIds = hostIds(payload)
        const args = [...commandArgs, 'hook', '--tool', 'deepseek-harness', '--source', 'plugin', '--scope', 'user']
        const run = promisify(execFile)(command, args, {
          cwd, signal, timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 65536,
          env: kernelEnv(process.env),
        })
        run.child.stdin.on('error', () => {})
        run.child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, ...hostIds(state.startIds, state.recallIds), prompt }))
        const { stdout } = await run
        if (!stdout || signal?.aborted) return decision
        const output = JSON.parse(stdout)?.hookSpecificOutput
        const text = output?.additionalContext
        if (output?.hookEventName !== 'UserPromptSubmit' || typeof text !== 'string' || !text.trim()) return decision
        const addition = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: name, form: 'recall' } }
        return { ...decision, messages: [...decision.messages, addition] }
      } catch {
        // 宿主版本不匹配或内核超时、失败时保留原始决定。
        return decision
      }
    }, { prepend: true })
  })
}

export function apply(ctx, config = {}) {
  const command = config.command ?? 'nebis'
  const commandArgs = Array.isArray(config.commandArgs) ? config.commandArgs.map(String) : []
  // Recording which skills were read is a separate switch from recording turns:
  // a member may want the loop's evidence without a log of what they opened.
  const recordUsage = config.usage !== false
  const receipts = createReceipts({ persist: typeof ctx.inject === 'function' || !!process.env.DSH_PROFILE_DIR })
  const timeoutMs = Number.isSafeInteger(config.recordTimeoutMs) && config.recordTimeoutMs > 0
    ? Math.min(config.recordTimeoutMs, 30_000) : 30_000
  const panel = installPanel(ctx, config, { command, commandArgs, readReceipt: receipts.read })
  // Per session, the events since the last `turn/end`. Insertion order is LRU
  // order: re-inserting on write keeps the oldest session at the front.
  const sessions = new Map()
  const sessionState = (sessionId, session) => {
    const state = sessions.get(sessionId) ?? {
      sessionId,
      events: [],
      usage: createUsageAccumulator(),
      reads: createSkillReads(),
      cwd: cwdOf(session),
    }
    sessions.delete(sessionId)
    sessions.set(sessionId, state)
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
    return state
  }
  if (config.autoRecall === true && typeof ctx.inject === 'function') installRecall(ctx, sessionState, command, commandArgs)

  ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session)
    if (!event || typeof event.type !== 'string') return
    if (!sessionId?.trim()) {
      if (['turn/start', 'user/message', 'turn/end'].includes(event.type)) receipts.invalid()
      return
    }
    const state = sessionState(sessionId, session)
    if (event.type === 'turn/start') {
      const ids = hostIds(event.data ?? event)
      if (state.started && (ids?.turn_id === undefined || ids.turn_id !== state.startIds?.turn_id)) {
        state.events = []
        state.usage = createUsageAccumulator(state.route ?? null)
        state.reads.drain()
        delete state.recallIds
        delete state.recallCwd
      }
      state.startIds = ids
      receipts.start(state, event)
    } else if (['user/message', 'tool/call', 'tool/result', 'assistant/message'].includes(event.type)) {
      receipts.start(state, event)
    }
    state.events.push(event)
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS)
    // Billing is accumulated as each event arrives, outside the capped window.
    // A long turn drops its oldest events from `state.events`; recomputing the
    // bill from that tail silently lost the messages that were dropped.
    state.usage ??= createUsageAccumulator(state.route ?? null)
    state.usage.observe(event)
    // Outside the capped window on purpose: the oldest events of a long turn are
    // dropped, and a skill read at the start of one must not be dropped with them.
    state.reads.observe(event)
    if (event.type === 'working-directory/change') {
      const next = event.data?.cwd
      if (typeof next === 'string' && next !== '') state.cwd = next
    }
    if (event.type !== 'turn/end') return

    const events = state.events.slice()
    state.events = []
    const skillsUsed = state.reads.drain()
    // Turns already finished in this session: a user message that opens the
    // next turn follows one, so it can be feedback rather than a request.
    const record = summarizeTurn(
      { sessionId, events, priorTurns: state.turns ?? 0, skillsUsed, previousRoute: state.route ?? null, usage: state.usage.result() },
      config,
    )
    // 记下这一轮的路由，供还没换模型的下一轮继承；它不进发给内核的记录。
    if (record.route) {
      state.route = record.route
      delete record.route
    }
    state.usage = createUsageAccumulator(state.route ?? null)
    // 子进程仍从主目录写用户库，任务归属以宿主报告的项目为准。
    const origin = state.recallCwd ?? state.cwd
    if (origin && path.isAbsolute(origin)) record.cwd = origin
    Object.assign(record, hostIds(state.startIds, state.recallIds, event.data ?? event))
    delete state.startIds
    delete state.recallIds
    delete state.recallCwd
    state.turns = (state.turns ?? 0) + 1
    // 没有纠正或失败的轮次也可能携带真实用量或验收。
    const shouldWrite = record.signals.length || config.alwaysRecord || record.billing || record.accepted !== undefined || record.humanMinutes !== undefined
    receipts.finish(state, shouldWrite ? (ts) => emit({ ...record, ts }, command, commandArgs, timeoutMs) : null)
    if (recordUsage && skillsUsed.length > 0) void emitUsage(skillsUsed, sessionId, origin, command, commandArgs, record)
  })

  return () => sessions.clear()
}

export { PLAYWRIGHT_LIKE_ERROR }
