// nebis-plugin: installed by `nebis adapters --apply`; safe to delete.
/**
 * nebis adapter for opencode.
 *
 * opencode exposes no end-of-turn hook. The nearest thing is the `session.idle`
 * event, so this adapter listens for it and emits one record per idle session.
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

import { spawn } from 'node:child_process'

// Kept list-for-list identical to `hook.mjs` in the kernel. These are duplicated
// rather than imported because this package ships on its own, so a drift here is
// invisible to the kernel: the same user message would count as S2 evidence on
// one host and not on another. `plugins.mjs` runs a shared corpus through all
// three implementations and fails on any disagreement.
const CORRECTION_PATTERNS = [
  /不对/, /不是这样/, /不是这个/, /重做/, /重新来/, /重新做/, /还是不行/, /又错了?/,
  /改一下/, /改成/, /以后都/, /不要再/,
  /^\s*以后(?!\s*(再说|再讲|再看|再聊))/, /以后[^。\n]{0,12}都/,
  /往后[^。\n]{0,12}都/, /以后不要/, /以后别/,
  /\bwrong\b/i, /\bredo\b/i, /\bthat'?s not\b/i, /\bnot what\b/i, /\balways do\b/i,
  /\binstead\b/i, /\bno[,.]\s/i, /\bnope\b/i, /\bdon'?t\b/i,
]
const NON_CORRECTION_PATTERNS = [
  /\bno problem\b/i, /\bno worries\b/i, /\bnot sure\b/i, /\bno idea\b/i, /\bnot now\b/i,
  /\bdon'?t know\b/i,
]
const STRONG_CORRECTION = /重做|重新|不对|错了|wrong|redo|instead/i

// The kind of feedback a correction is; see `nebis` hook.mjs. Duplicated rather
// than imported because this package ships on its own.
const EXPLICIT_CORRECTION = /不对|不是这样|不是这个|错了|又错|重做|重新来|重新做|还是不行|\bwrong\b|\bredo\b|\bthat'?s not\b|\bnot what\b/i
const STANDING_PREFERENCE = /以后都|以后就|不要再|不再|\balways do\b|\bfrom now on\b|\bnever\b|\bdon'?t ever\b/i
const NEW_INSTRUCTION = /改一下|改成|换成|用.+代替|\binstead\b|\buse .+ instead\b/i
const BARE_NEGATION = /^(no|nope|nah)\b/i

function correctionCategory(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  if (EXPLICIT_CORRECTION.test(trimmed)) return 'explicit'
  if (STANDING_PREFERENCE.test(trimmed)) return 'preference'
  if (NEW_INSTRUCTION.test(trimmed)) return 'instruction'
  if (BARE_NEGATION.test(trimmed)) return 'negation'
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
  return /^<skill_(content|resources)\b/i.test(value)
}

function looksLikeCorrection(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return CORRECTION_PATTERNS.some((re) => re.test(trimmed))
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
/**
 * One line naming what the user objected to, for the kernel's `refs`.
 *
 * Same reason as the S1 half: a count with no reference cannot become a
 * proposal, because nothing names the thing that was wrong. `hook.mjs` fills
 * `correctionRefs` from the transcript it reads; a plugin has no transcript to
 * point at, so the quote itself is the reference. Bounded here because the
 * kernel only folds a ref to 200 characters and the record should not carry a
 * paste.
 */
function correctionRef(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

function toolErrorRef(part) {
  // opencode 1.x names the tool `tool`; 2.x uses `name`.
  const named = typeof part?.name === 'string' && part.name.trim() !== '' ? part.name : part?.tool
  const tool = typeof named === 'string' && named.trim() !== '' ? named : null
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

function summarize(messages, sessionId) {
  let toolErrors = 0
  let corrections = 0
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
  // Messages arrive in order. A user message before anything the agent did is
  // the request that starts the session, not a correction of work that has not
  // happened — the same rule the Claude transcript reader applies.
  let sawAgentAction = false

  for (const raw of messages ?? []) {
    const { role, tokens: usage, parts } = normalizeMessage(raw)
    // opencode reports usage per assistant message; summing it is the only way
    // the kernel ever learns what a session cost.
    if (usage) {
      tokensIn += Number(usage.input) || 0
      tokensOut += Number(usage.output) || 0
    }
    if (role === 'assistant') sawAgentAction = true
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
      if (part?.type === 'text' && role === 'user' && sawAgentAction && !isInjectedBlock(part.text) && looksLikeCorrection(part.text)) {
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
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
    tokens: { in: tokensIn, out: tokensOut },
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
      const child = spawn(command, [...commandArgs, 'record', '--tool', 'opencode', '--source', 'plugin', '--json'], {
        stdio: ['pipe', 'ignore', 'pipe'],
        // Run where the session lived, so the kernel's project detection does not
        // inherit the server's working directory.
        ...(dir ? { cwd: dir } : {}),
      })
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
      child.on('error', (err) => {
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
    /* no messages is a no-op, not an error */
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
      /* no messages is a no-op, not an error */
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

async function recordIdle({ command, commandArgs, sessionID, messages, cwd }) {
  const record = summarize(messages, sessionID)
  await emit(record, command, commandArgs, cwd)
}

/** Compare two absolute paths without caring about a trailing separator. */
function sameDirectory(a, b) {
  if (!a || !b) return true
  const trim = (value) => String(value).replace(/\/+$/, '')
  return trim(a) === trim(b)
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
    // Sessions whose current turn has already produced a record. `idle` and the
    // execution end describe the same turn, so whichever arrives second is a
    // no-op; a new execution start clears the entry. Time-bounded so a
    // long-running server does not accumulate one entry per session forever.
    const recordedAt = new Map()
    const RECORD_WINDOW_MS = 10 * 60_000
    const prune = (now) => {
      for (const [id, at] of recordedAt) if (now - at > RECORD_WINDOW_MS) recordedAt.delete(id)
    }

    void (async () => {
      try {
        const events = ctx.event.subscribe({ types: TURN_EVENTS, signal: controller.signal })
        for await (const event of events) {
          const sessionID = event?.data?.sessionID ?? event?.properties?.sessionID
          if (!sessionID) continue
          const now = Date.now()
          prune(now)
          if (event.type === EXECUTION_START) {
            recordedAt.delete(sessionID)
            continue
          }
          if (!TURN_EVENTS.includes(event.type)) continue
          if (recordedAt.has(sessionID)) continue
          recordedAt.set(sessionID, now)
          try {
            const session = await readSession(ctx, sessionID)
            // A subagent session is work inside the parent turn, and a session
            // from another location belongs to that location's plugin instance.
            if (session?.parentID) continue
            if (session && !sameDirectory(session.location?.directory, ctx.location?.directory)) continue
            await recordIdle({
              command,
              commandArgs,
              sessionID,
              messages: await listContextMessages(ctx, sessionID),
              cwd: session?.location?.directory ?? ctx.location?.directory,
            })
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
    return {
      event: async ({ event }) => {
        if (event?.type !== 'session.idle') return
        try {
          const sessionID = event.data?.sessionID ?? event.properties?.sessionID
          await recordIdle({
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
nebisPlugin.detectors = { correctionCategory, looksLikeCorrection, isToolFailure, summarize }

export default nebisPlugin
