// nebis-plugin: installed by `nebis adapters --apply`; safe to delete.
/**
 * nebis adapter for opencode.
 *
 * 2.x 按执行结束事件记录，空闲事件兜底。1.x 保留空闲事件入口。
 *
 * Drop this file in `.opencode/plugin/nebis.js` (project scope) or
 * `~/.config/opencode/plugin/nebis.js` (user scope).
 *
 * One default export serves both plugin APIs opencode has shipped:
 *
 *   opencode 2.x  default-exports `{ id, setup }`. `setup` subscribes to the
 *                 turn boundaries — `session.execution.succeeded/failed/
 *                 interrupted` and `session.idle` — through `event.subscribe()`
 *                 (payload at `event.data.sessionID`), and reads messages with
 *                 `session.context({ sessionID })`: flat records where a user
 *                 message is `{ type: 'user', text }` and an assistant message is
 *                 `{ type: 'assistant', content, tokens }`. A headless
 *                 `opencode run` never emits `session.idle`, which is why the
 *                 execution lifecycle is subscribed too.
 *   opencode 1.x  calls `server()` and returns an `event` hook. The idle event
 *                 payload is at `properties.sessionID`, and messages come from
 *                 `session.messages({ path: { id } })` as `{ info, parts }`.
 *                 This path is kept for compatibility but is not exercised
 *                 against a 1.x host here: the object entrypoint shape is only
 *                 verified on 2.x.
 *
 * Both message shapes are accepted, so a host upgrade degrades at worst to
 * "no signal", never to a plugin that refuses to load.
 */

import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'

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

function correctionCategory(text) {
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

/**
 * A host-injected block, recognised by its own markup.
 *
 * DSH has a structural guard before this one (`source.kind === 'user'`); opencode
 * publishes no equivalent field, and the five user messages in this machine's
 * `opencode.db` are all prose a person typed, so there was nothing to measure a
 * kind check against. What is left is the markup: a loaded skill arrives as the
 * skill's own markdown, and fed to the heuristics below that markdown reads as
 * the user objecting ("wrong", "instead", "改成"). This is the same fallback DSH
 * keeps for captures that carry no `source`.
 */
function isInjectedBlock(text) {
  const value = String(text ?? '').trimStart()
  return (
    /^<(skill_content|skill_resources|system-reminder|command-message|local-command-stdout|goal_round|goal_complete|subagent-settled|tool-jobs|user-approval|schedule|nebis-recall|nebis-memory|nebis-context)\b/i.test(value) ||
    value.startsWith('Background subagent ') ||
    value.startsWith('[SCHEDULE REMINDER BATCH]')
  )
}

/**
 * Whether a user-role message is host/skill injected context rather than a
 * person speaking. Mirrors DSH's two guards: structural metadata first
 * (`synthetic`, `ignored`, non-user `source.kind` — fail closed), then the
 * known host markup prefix fallback for captures that carry no metadata.
 */
function isInjectedContext(text, rawMessage) {
  const info = rawMessage?.info && typeof rawMessage.info === 'object' ? rawMessage.info : null
  for (const message of [rawMessage, info]) {
    if (!message || typeof message !== 'object') continue
    if (message.synthetic === true || message.ignored === true) return true
    const kind = message.source?.kind
    if (kind !== undefined && kind !== null && kind !== 'user') return true
  }
  return isInjectedBlock(text)
}

function looksLikeCorrection(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return correctionClauses(trimmed).some((clause) => CORRECTION_PATTERNS.some((re) => re.test(clause)))
}

/**
 * Count signals in session messages. opencode returns `{ info, parts }`; older
 * shapes and tests use `{ role, parts }`. Both are accepted so a payload change
 * degrades to "no signal", never to a crash.
 */
/**
 * opencode 1.19.6 marks a plain non-zero exit as `status: "completed"` and puts
 * the code in `state.metadata.exit`; only a thrown/denied tool is `"error"`.
 * Counting only `"error"` meant a failing bash call never produced S1.
 */
function isToolFailure(state) {
  if (!state || typeof state !== 'object') return false
  if (state.status === 'error') return true
  const exit = state.metadata?.exit
  return typeof exit === 'number' && exit !== 0
}

/**
 * One line naming a failed tool call, for the kernel's `refs`.
 *
 * `bash(exit 7)` says which tool and how it failed, which is what makes an S1
 * usable as evidence. A part carrying neither still gets one entry, so the count
 * and the reference list cannot disagree about how many calls failed.
 */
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

function toolErrorRef(part) {
  // opencode 1.x names the tool `tool`; 2.x uses `name`.
  const named = typeof part?.name === 'string' && part.name.trim() !== '' ? part.name : part?.tool
  const tool = validIdentifier(named) ? named : null
  const state = part?.state
  const exit = typeof state?.metadata?.exit === 'number' && state.metadata.exit !== 0 ? `exit ${state.metadata.exit}` : null
  const status = state?.status === 'error' ? 'error' : null
  const head = tool ?? 'tool'
  const rest = [status, exit].filter(Boolean)
  return rest.length > 0 ? `${head}(${rest.join(', ')})` : head
}

/**
 * Flatten a session message from either plugin API to `{ role, tokens, parts }`.
 *
 * opencode 1.x returns `{ info: { role, tokens }, parts }`; 2.x returns flat
 * records — `{ type: 'user', text }`, `{ type: 'assistant', content, tokens }` —
 * where tool calls live inside `content`. Anything unrecognised keeps its type
 * as the role and contributes no parts, so it cannot be mistaken for a user
 * correction.
 */
function normalizeMessage(message) {
  if (!message || typeof message !== 'object') return { role: undefined, tokens: undefined, parts: [] }
  if (typeof message.type === 'string') {
    if (message.type === 'assistant') {
      return {
        role: 'assistant',
        tokens: message.tokens,
        parts: Array.isArray(message.content) ? message.content : [],
      }
    }
    if (message.type === 'user') {
      return {
        role: 'user',
        tokens: message.tokens,
        parts: typeof message.text === 'string' ? [{ type: 'text', text: message.text }] : [],
      }
    }
    return { role: message.type, tokens: message.tokens, parts: [] }
  }
  const parts = Array.isArray(message.parts)
    ? message.parts
    : Array.isArray(message.info?.parts)
      ? message.info.parts
      : []
  return { role: message.info?.role ?? message.role, tokens: message.info?.tokens, parts }
}

// OpenCode 的 input 已扣除缓存。一个轮次只为同供应商、同模型的完整用量计费。
function turnBilling(messages) {
  const seen = new Set()
  let billing
  let requestHash
  for (const info of messages) {
    const provider = info.providerID ?? info.model?.providerID ?? info.provider
    const model = info.modelID ?? info.model?.modelID ?? info.model
    if (!validIdentifier(provider) || !validIdentifier(model)) return {}
    if (billing && (provider !== billing.provider || model !== billing.model)) return {}
    const id = info.requestId ?? info.requestID ?? info.request_id
    const key = id || info.id || info
    if (seen.has(key)) continue
    seen.add(key)
    const usage = info.tokens
    const counts = { input: usage?.input, cacheRead: usage?.cache?.read, cacheWrite: usage?.cache?.write, output: usage?.output }
    if (!billing) {
      billing = { provider, model, ...counts }
      if (typeof id === 'string' && id.trim()) requestHash = createHash('sha256').update(id).digest('hex')
    } else {
      for (const [name, value] of Object.entries(counts)) billing[name] += value
    }
    if (!Object.values(counts).every((n) => Number.isSafeInteger(n) && n >= 0) ||
        !Number.isSafeInteger(billing.input + billing.cacheRead + billing.cacheWrite + billing.output)) return {}
  }
  return billing ? { billing, ...(seen.size === 1 && requestHash ? { requestHash } : {}) } : {}
}

function summarize(messages, sessionId, sawAgentAction = false, billingStart = 0) {
  let toolErrors = 0
  let corrections = 0
  const assistants = []
  let index = 0
  let tokensIn = 0
  let tokensOut = 0
  // What broke, not only that something did. The kernel's `refs` is what a
  // reflection reads to name the failing tool instead of counting anonymous
  // errors; `hook.mjs` fills it and this adapter did not, so every opencode S1
  // arrived as `refs: []`.
  const errorRefs = []
  // What the user objected to, not only that they did.
  const correctionRefs = []
  const correctionCategories = { explicit: 0, instruction: 0, preference: 0, negation: 0 }
  let hasMessages = false

  for (const raw of messages ?? []) {
    const { role, tokens: usage, parts } = normalizeMessage(raw)
    if (role === 'assistant' || role === 'user') hasMessages = true
    // opencode reports usage per assistant message; summing it is the only way
    // the kernel ever learns what a session cost.
    if (usage) {
      tokensIn += Number(usage.input) || 0
      tokensOut += Number(usage.output) || 0
    }
    if (role === 'assistant') {
      if (index >= billingStart) assistants.push(raw.info ?? raw)
      sawAgentAction = true
    }
    index += 1
    for (const part of parts) {
      if (part?.type === 'tool') {
        sawAgentAction = true
        if (isToolFailure(part.state)) {
          toolErrors += 1
          errorRefs.push(toolErrorRef(part))
        }
      }
      // Injected blocks are skipped before the heuristic runs, exactly where DSH
      // does it: the guard belongs to the reader, not to the pattern list.
      const partNonHuman = part?.synthetic === true || part?.ignored === true ||
        (part?.source?.kind !== undefined && part?.source?.kind !== null && part.source.kind !== 'user')
      if (part?.type === 'text' && !partNonHuman && role === 'user' && sawAgentAction &&
          !isInjectedContext(part.text, raw) && looksLikeCorrection(part.text)) {
        corrections += 1
        const ref = correctionRef(part.text)
        if (ref !== '') correctionRefs.push(ref)
        const category = correctionCategory(part.text)
        if (category) correctionCategories[category] += 1
      }
    }
  }

  const signals = []
  if (toolErrors > 0) {
    signals.push({
      type: 'S1',
      name: 'tool_error',
      count: toolErrors,
      ...(errorRefs.length > 0 ? { refs: errorRefs.slice(0, 10) } : {}),
    })
  }
  if (corrections > 0) {
    const categories = Object.fromEntries(
      Object.entries(correctionCategories).filter(([, count]) => count > 0),
    )
    signals.push({
      type: 'S2',
      name: 'user_correction',
      count: corrections,
      ...(correctionRefs.length > 0 ? { refs: correctionRefs.slice(0, 10) } : {}),
      ...(Object.keys(categories).length ? { categories } : {}),
    })
  }

  return {
    tool: 'opencode',
    session: String(sessionId ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : hasMessages ? 'success' : 'unknown',
    signals,
    tokens: { in: tokensIn, out: tokensOut },
    ...turnBilling(assistants),
  }
}

function emit(record, command, commandArgs = [], cwd = undefined) {
  return new Promise((resolve) => {
    const debug = Boolean(process.env.NEBIS_DEBUG)

    // A session's directory can disappear while it is open (a removed worktree,
    // a deleted checkout). Falling back to the server's directory keeps the
    // record; losing it silently is the one failure mode this adapter promises
    // not to have.
    const run = (dir, canRetry) => {
      // opencode 2.6.x tears down a headless `run` server as soon as the turn
      // ends and sends SIGTERM to its non-detached children before the async
      // event handler finishes. Detaching lets the one-shot `nebis record`
      // child finish writing the queue record after the host exits; it is not a
      // daemon and still exits on its own (and on the 30s timeout while the
      // host is alive).
      const child = spawn(command, [...commandArgs, 'record', '--tool', 'opencode', '--source', 'plugin', '--json'], {
        detached: true,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
        // Run where the session lived, so the kernel's project detection does not
        // inherit the server's working directory.
        ...(dir ? { cwd: dir } : {}),
      })
      // EPIPE arrives on stdin, not on the child: without a listener it is an
      // unhandled 'error' event that takes the host process down.
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify(record))
      // Silent by design (a broken adapter must never stall a session), which
      // makes a misconfigured install invisible: `nebis` off PATH, a read-only
      // store, a wrong `--command`, and the store simply never grows with nothing
      // to explain why. `NEBIS_DEBUG=1` turns each failure into one stderr line.
      // stderr is piped and drained rather than ignored so the reason is available
      // and a chatty child cannot fill an unread pipe and block.
      let stderr = ''
      let retrying = false
      child.stderr?.on('data', (chunk) => {
        stderr = `${stderr}${chunk}`.slice(-4096)
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        // A failed spawn emits `error` and then `close`; the retry owns the
        // result, so this attempt must not resolve early.
        if (retrying) return
        if (debug && (code !== 0 || signal)) {
          const last = stderr.trim().split('\n').pop() ?? ''
          process.stderr.write(`nebis adapter: ${command} record exited ${signal ?? code}${last ? `: ${last}` : ''}\n`)
        }
        resolve()
      })
      child.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
        clearTimeout(timer)
        if (canRetry && dir && err.code === 'ENOENT') {
          retrying = true
          run(undefined, false)
          return
        }
        if (debug) {
          // A broken pipe is not "could not start": the command ran and exited
          // before reading the record, which is a different thing to fix.
          const why =
            err.code === 'EPIPE'
              ? `${command} exited before reading the record`
              : `could not run ${command}: ${err.code ?? err.message}`
          process.stderr.write(`nebis adapter: ${why}\n`)
        }
        resolve()
      })
    }

    run(cwd, true)
  })
}

/** Where to find the kernel: env beats plugin options beats a bare `nebis`. */
function resolveCommand(options = {}) {
  const command = process.env.NEBIS_CMD ?? options.command ?? 'nebis'
  const commandArgs = process.env.NEBIS_CMD_ARGS
    ? process.env.NEBIS_CMD_ARGS.split(' ').filter(Boolean)
    : Array.isArray(options.commandArgs)
      ? options.commandArgs.map(String)
      : []
  return { command, commandArgs }
}

/** opencode 2.x: `session.context({ sessionID })` resolves to the message array. */
async function listContextMessages(ctx, sessionID) {
  if (!sessionID || typeof ctx?.session?.context !== 'function') return []
  try {
    const result = await ctx.session.context({ sessionID })
    if (Array.isArray(result)) return result
    if (Array.isArray(result?.data)) return result.data
  } catch {
    /* 没有可用上下文，交给汇总器标记为 unknown。 */
  }
  return []
}

/** opencode 1.x: `client.session.messages({ path: { id } })` wraps the array in `data`. */
async function listV1Messages(client, sessionID) {
  if (!sessionID || typeof client?.session?.messages !== 'function') return []
  try {
    const result = await client.session.messages({ path: { id: sessionID } })
    if (Array.isArray(result)) return result
    if (Array.isArray(result?.data)) return result.data
    return []
  } catch {
    // Older builds accepted the bare session id.
    try {
      const result = await client.session.messages(sessionID)
      if (Array.isArray(result)) return result
      if (Array.isArray(result?.data)) return result.data
    } catch {
      /* 没有可用上下文，交给汇总器标记为 unknown。 */
    }
    return []
  }
}

/**
 * Turn boundaries in opencode 2.x.
 *
 * `session.idle` is the documented "nothing is running" signal, but a headless
 * run (`opencode run`) only emits the execution lifecycle. Subscribe to both and
 * dedupe, so a turn is recorded once whether it ended in a TUI or in a script.
 */
const TURN_EVENTS = [
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.idle',
]
const EXECUTION_START = 'session.execution.started'

// 仅保留边界消息的标识或摘要，避免缓存整个会话或工具输出。
function messageKey(message) {
  const id = message?.id ?? message?.info?.id
  return id ?? createHash('sha256').update(JSON.stringify(message ?? null)).digest('hex')
}

function hasAgentAction(message) {
  const { role, parts } = normalizeMessage(message)
  return role === 'assistant' || parts.some((part) => part?.type === 'tool')
}

function currentTurn(messages, state) {
  if (!messages.length) {
    state.gap = true
    return []
  }
  // 无消息 ID 时，两个不同请求可能得到相同的回复，因此还要核对请求。
  const { length, lastKey, requestIndex, requestKey } = state
  const continues = length && messages.length >= length && messageKey(messages[length - 1]) === lastKey &&
    (requestIndex < 0 || messageKey(messages[requestIndex]) === requestKey)
  const latest = messages.findLastIndex((message) => {
    const { role, parts } = normalizeMessage(message)
    return role === 'user' && parts.some((part) => part?.type === 'text' && !isInjectedContext(part.text, message))
  })
  // 首次接入、上下文压缩或上轮读取失败时，跳过最近一次请求之前的历史。
  let start = continues ? length : 0
  if (!continues || state.gap) start = Math.max(start, latest)
  if (start > 0) state.sawAgentAction ||= messages.slice(0, start).some(hasAgentAction)
  state.gap = false
  state.length = messages.length
  state.lastKey = messageKey(messages.at(-1))
  state.requestIndex = latest
  state.requestKey = latest < 0 ? null : messageKey(messages[latest])
  return messages.slice(start)
}

async function recordTurn({ command, commandArgs, sessionID, messages, cwd, state = null, eventType = null, billingState = null }) {
  const turn = state ? currentTurn(messages, state) : messages
  // 1.x 的旧信号和 tokens 仍按会话统计，只有计费使用本轮新增的消息。
  const start = billingState ? messages.length - currentTurn(messages, billingState).length : 0
  /** @type {Record<string, any>} */
  const record = summarize(turn, sessionID, state?.sawAgentAction, start)
  if (record.billing || (state && (record.tokens.in > 0 || record.tokens.out > 0))) record.usageKind = 'turn'
  if (eventType === 'session.execution.failed') record.outcome = 'failed'
  if (eventType === 'session.execution.interrupted') record.outcome = 'aborted'
  if (state) state.sawAgentAction ||= turn.some(hasAgentAction)
  // 1.x `session.idle` may fire repeatedly with no new messages or billing change;
  // skip emitting byte-identical snapshots so one session does not flood `queue/`.
  if (billingState) {
    const digest = createHash('sha256')
      .update(JSON.stringify({ outcome: record.outcome, signals: record.signals, tokens: record.tokens, billing: record.billing ?? null }))
      .digest('hex')
    if (billingState.lastDigest === digest) return
    billingState.lastDigest = digest
  }
  await emit(record, command, commandArgs, cwd)
}

/** Compare two absolute paths without caring about a trailing separator (POSIX & Windows). */
function sameDirectory(a, b) {
  if (!a || !b) return true
  const normalize = (value) => {
    const resolved = path.resolve(String(value)).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  return normalize(a) === normalize(b)
}

/**
 * A plugin instance exists per location, and every instance receives the whole
 * server event stream, so the event alone cannot say whose turn it is. The
 * session can: `Session.Info.location` is the directory the session lives in.
 * Without this each instance recorded the same turn — observed as two identical
 * records for one `opencode run`.
 */
async function readSession(ctx, sessionID) {
  if (typeof ctx?.session?.get !== 'function') return null
  try {
    const result = await ctx.session.get({ sessionID })
    return result?.data ?? result ?? null
  } catch {
    return null
  }
}

// 1.x 的转换器也会收到历史消息。只消费本实例刚收到的消息 ID，正文不进缓存。
function recallHooks(input, command, commandArgs) {
  const pending = new Map()
  return {
    'chat.message': async (event, output) => {
      const sessionID = event?.sessionID
      const message = output?.message
      if (!sessionID || message?.role !== 'user' || !message.id || message.sessionID !== sessionID) return
      pending.delete(sessionID)
      pending.set(sessionID, message.id)
      if (pending.size > 256) pending.delete(pending.keys().next().value)
    },
    'experimental.chat.messages.transform': async (_, request) => {
      let timer
      try {
        const messages = request?.messages
        if (!Array.isArray(messages) || !messages.length) return
        const last = messages.at(-1)
        const { sessionID, id, role } = last.info
        if (role !== 'user' || !id || pending.get(sessionID) !== id) return
        pending.delete(sessionID)
        const prompt = last.parts.filter((p) => p?.type === 'text' && !p.synthetic && !p.ignored &&
          typeof p.text === 'string' && !isInjectedBlock(p.text)).map((p) => p.text).join('\n').trim()
        const cwd = input.directory
        if (!prompt || !cwd || !path.isAbsolute(cwd)) return
        const controller = new AbortController()
        const { signal } = controller
        // 旧客户端可能忽略 signal，宿主查询和本地内核共用一个截止时间。
        const deadline = new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort()
            resolve({})
          }, 2500)
        })
        const { data } = await Promise.race([input.client.session.get({ path: { id: sessionID }, signal }), deadline])
        if (signal.aborted || data?.id !== sessionID || data.parentID || !data.directory || !sameDirectory(data.directory, cwd)) return
        const args = [...commandArgs, 'hook', '--tool', 'opencode', '--source', 'plugin']
        const run = promisify(execFile)(command, args, { cwd, signal, timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 65536 })
        run.child.stdin.on('error', () => {})
        run.child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sessionID, turn_id: id, prompt }))
        const { stdout } = await run
        if (!stdout || signal.aborted) return
        const output = JSON.parse(stdout)?.hookSpecificOutput
        const text = output?.additionalContext
        if (output?.hookEventName !== 'UserPromptSubmit' || typeof text !== 'string' || !text.trim()) return
        // 只改送往模型的副本，不把召回内容写回会话或当作下一次纠正。
        const part = { type: 'text', text, synthetic: true, sessionID, messageID: id, id: `prt_${randomUUID().replaceAll('-', '')}` }
        messages[messages.length - 1] = { ...last, parts: [...last.parts, part] }
      } catch {
        // 消息结构、会话归属或内核响应不确定时直接跳过。
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * opencode plugin entry.
 *
 * opencode 2.x default-exports a definition with an `id` and a `setup` function.
 * opencode 1.x (1.18.29 and newer) accepts the same object when it also carries
 * a `server()` function, and calls that instead. One file therefore installs on
 * either host; the version-specific event payload and message shapes are both
 * handled above.
 */
const nebisPlugin = {
  id: 'nebis',

  async setup(ctx) {
    const { command, commandArgs } = resolveCommand(ctx?.options)
    const controller = new AbortController()
    // 新一轮只重置结束事件的去重标志，保留上一轮的消息边界。
    const sessions = new Map()
    const RECORD_WINDOW_MS = 10 * 60_000
    const prune = (now) => {
      for (const [id, state] of sessions) if (now - state.at > RECORD_WINDOW_MS) sessions.delete(id)
    }

    void (async () => {
      try {
        const events = ctx.event.subscribe({ types: TURN_EVENTS, signal: controller.signal })
        for await (const event of events) {
          const sessionID = event?.data?.sessionID ?? event?.properties?.sessionID
          if (!sessionID) continue
          const now = Date.now()
          prune(now)
          const state = sessions.get(sessionID) ?? {}
          if (event.type === EXECUTION_START) {
            state.recorded = false
            state.at = now
            continue
          }
          if (!TURN_EVENTS.includes(event.type)) continue
          try {
            const session = await readSession(ctx, sessionID)
            // A subagent session is work inside the parent turn, and a session
            // from another location belongs to that location's plugin instance.
            if (session?.parentID) continue
            if (session && !sameDirectory(session.location?.directory, ctx.location?.directory)) continue
            const messages = await listContextMessages(ctx, sessionID)
            // `recorded` was reset only by session.execution.started. A v2 host
            // that emits only session.idle for consecutive turns therefore had
            // every turn after the first skipped. A turn also ends where the
            // message list grows past the recorded boundary; when it does, the
            // duplicate flag is cleared and this event is recorded as usual.
            if (state.recorded) {
              const boundary =
                messages.length !== (state.recordedLength ?? -1) ||
                (messages.length > 0 && messageKey(messages.at(-1)) !== state.recordedLastKey)
              if (!boundary) continue
              state.recorded = false
            }
            state.recorded = true
            state.at = now
            sessions.set(sessionID, state)
            await recordTurn({
              command,
              commandArgs,
              sessionID,
              state,
              eventType: event.type,
              messages,
              cwd: session?.location?.directory ?? ctx.location?.directory,
            })
            state.recordedLength = messages.length
            state.recordedLastKey = messages.length > 0 ? messageKey(messages.at(-1)) : null
          } catch {
            // a broken adapter must never break the user's session
          }
        }
      } catch {
        // an unsubscribable host, or the aborted stream on unload
      }
    })()

    return () => controller.abort()
  },

  /** opencode 1.x entrypoint: its `event` hook replaces `setup` + subscribe. */
  async server(input = {}, options = {}) {
    const { command, commandArgs } = resolveCommand(options)
    const boundaries = new Map()
    const autoRecall = options.autoRecall === true || (options.autoRecall === undefined && process.env.NEBIS_OPENCODE_AUTO_RECALL === '1')
    return {
      ...(autoRecall ? recallHooks(input, command, commandArgs) : {}),
      event: async ({ event }) => {
        if (event?.type !== 'session.idle') return
        try {
          const sessionID = event.data?.sessionID ?? event.properties?.sessionID
          if (!sessionID) return
          const billingState = boundaries.get(sessionID) ?? {}
          boundaries.delete(sessionID)
          boundaries.set(sessionID, billingState)
          if (boundaries.size > 256) boundaries.delete(boundaries.keys().next().value)
          await recordTurn({
            billingState,
            command,
            commandArgs,
            sessionID,
            messages: await listV1Messages(input?.client, sessionID),
            cwd: input?.directory,
          })
        } catch {
          // a broken adapter must never break the user's session
        }
      },
    }
  },
}

/**
 * The plugin file must export exactly one plugin.
 *
 * opencode 1.19.6 calls every function export of a plugin module as if it were a
 * plugin. Exporting the detectors above alongside the plugin made opencode invoke
 * `correctionCategory(pluginInput)` and then iterate its return value, which
 * failed the whole plugin load with `{} is not iterable` — opencode would not
 * start at all (no model list, no session).
 *
 * So: one default export, and the detectors hang off it for the drift test in
 * `packages/cli/test/plugins.mjs` to compare against the kernel and the dsh plugin.
 */
nebisPlugin.detectors = { correctionCategory, looksLikeCorrection, isToolFailure, isInjectedContext, summarize }

export default nebisPlugin
