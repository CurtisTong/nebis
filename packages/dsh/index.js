import { spawn } from 'node:child_process'
import os from 'node:os'

import path from 'node:path'

import { createPanel, createRootResolver, runKernelJson } from './panel.js'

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
 * Text the host injected into the conversation, rather than text the human wrote.
 *
 * DSH delivers an already-loaded skill as a `user/message` whose body is the
 * skill's own markdown inside `<skill_content>` / `<skill_resources>` tags. Fed
 * to the correction heuristic, that markdown reads as the user objecting to the
 * agent's work — measured on a real session: a `nebis-memory` skill injection
 * became `S2 user_correction` with the whole skill body in `refs`. It is not a
 * correction, it happens on every turn that loads a skill, and — because the
 * record's `source` is `plugin` — the gate treats it as good evidence.
 */
function isInjectedBlock(text) {
  const value = String(text ?? '').trimStart()
  return /^<skill_(content|resources)\b/i.test(value)
}

/** Collapse one finished turn's events into the signals the kernel understands. */
export function summarizeTurn(turn, config = {}) {
  // `events` is the real shape; a bare array is accepted so a captured stream
  // can be replayed into the summariser without wrapping it.
  const events = Array.isArray(turn?.events) ? turn.events : Array.isArray(turn) ? turn : Array.isArray(turn?.steps) ? turn.steps : []
  const signals = []
  let toolErrors = 0
  // What failed, not just that something did. DSH reports the error object
  // beside the result message, and the kernel's `refs` field is what a
  // reflection reads to say "the Bash tool kept failing with ENOENT" instead of
  // "there were three tool errors". `hook.mjs` has always filled it; this
  // adapter did not, so every DSH S1 arrived as `refs: []` and no proposal could
  // name the failure it was built on.
  const errorRefs = []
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
    if (type === 'tool/result') {
      sawAgentAction = true
      // A tool failure is `data.error`, not a non-zero exit in the message: DSH
      // reports the error object beside the result message.
      if (data?.error || data?.message?.isError === true || Number(data?.exitCode) > 0) {
        toolErrors += 1
        errorRefs.push(toolErrorRef(data))
      }
    } else if (type === 'user/message') {
      const text = messageText(data)
      if (isInjectedBlock(text)) continue
      if (sawAgentAction && looksLikeCorrection(text)) {
        userCorrections += 1
        const ref = correctionRef(text)
        if (ref !== '') correctionRefs.push(ref)
        const category = correctionCategory(text)
        if (category) correctionCategories[category] += 1
      }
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

  return {
    tool: config.tool ?? 'deepseek-harness',
    session: String(turn?.sessionId ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
    artifacts: { skills_used: turn?.skillsUsed ?? [], files_written: turn?.filesWritten ?? 0 },
  }
}

/**
 * One line naming a failed tool call, for the kernel's `refs`.
 *
 * `BashError(ENOENT)` is what makes an S1 actionable: the error class says which
 * family of thing broke and the code says why. A result that carries none of
 * them still gets one entry, so the count and the reference list cannot disagree
 * about how many calls failed.
 */
function toolErrorRef(data) {
  const err = data?.error
  const name = typeof err === 'string' ? err : err?.name ?? err?.type ?? null
  const code = typeof err === 'object' ? err?.code ?? null : null
  const exit = Number(data?.exitCode) > 0 ? `exit ${data.exitCode}` : null
  const parts = [name, code, exit].filter((part) => typeof part === 'string' && part.trim() !== '')
  if (parts.length === 0) return 'tool:error'
  const head = parts[0]
  const rest = parts.slice(1)
  return rest.length > 0 ? `${head}(${rest.join(', ')})` : head
}

/**
 * One line naming what the user objected to, for the kernel's `refs`.
 *
 * The S1 branch above exists because a count with no reference cannot be turned
 * into a proposal: nothing names the thing that failed. The same is true one
 * signal over — "the user corrected the work" is not learnable, "the user said
 * 这个字段应该用 string" is — and this branch had the same hole. `hook.mjs` fills
 * `correctionRefs` from the transcript it is reading; a plugin has no transcript
 * to point at, so the quote itself is the reference.
 *
 * Bounded here rather than only at the kernel: the kernel folds a ref to 200
 * characters, and a multi-kilobyte paste should not travel through the plugin's
 * stdin at all. 120 leaves room for the fold and keeps the record readable.
 */
function correctionRef(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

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

export function correctionCategory(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  if (EXPLICIT_CORRECTION.test(trimmed)) return 'explicit'
  if (STANDING_PREFERENCE.test(trimmed)) return 'preference'
  if (NEW_INSTRUCTION.test(trimmed)) return 'instruction'
  if (BARE_NEGATION.test(trimmed)) return 'negation'
  return 'negation'
}

export function looksLikeCorrection(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return CORRECTION_PATTERNS.some((re) => re.test(trimmed))
}

function emit(record, command, commandArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(command, [...commandArgs, 'record', '--tool', record.tool, '--source', 'plugin', '--json'], {
      stdio: ['pipe', 'ignore', 'pipe'],
      // Pin the store to the user scope. Without this the kernel resolves the
      // scope from whatever directory the app happened to be started in, so the
      // same install could record into a project store or into nothing.
      cwd: os.homedir(),
    })
    child.stdin.end(JSON.stringify(record))
    // A failure here is silent by design: a broken adapter must degrade to "no
    // record", never to a stalled turn. The cost of that silence is that a
    // misconfigured install is invisible — `nebis` off PATH, a read-only store,
    // a wrong `--command` — and the store simply never grows, with nothing to
    // explain why. `NEBIS_DEBUG=1` turns each failure into one line on stderr.
    // stderr is drained either way: an unread pipe fills at 64 KiB and blocks
    // the child until the kill timer fires, which is the stall this path exists
    // to avoid.
    const debug = Boolean(process.env.NEBIS_DEBUG)
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4096)
    })
    // Never block a turn on the adapter failing: a broken hook must degrade to
    // "no record", never to "the user's turn hangs".
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (debug && (code !== 0 || signal)) {
        const last = stderr.trim().split('\n').pop() ?? ''
        process.stderr.write(`nebis adapter: ${command} record exited ${signal ?? code}${last ? `: ${last}` : ''}\n`)
      }
      resolve()
    })
    child.on('error', (err) => {
      clearTimeout(timer)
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
  })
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
function installPanel(ctx, config, { command, commandArgs }) {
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
  const run = runKernelJson({
    command,
    commandArgs,
    scope,
    cwd: configuredRoot !== null ? path.dirname(configuredRoot) : os.homedir(),
    timeoutMs: Number(settings.timeoutMs) > 0 ? Number(settings.timeoutMs) : 15000,
  })
  const panel = createPanel({
    scope,
    root: configuredRoot,
    run,
    resolveRoot: createRootResolver({ run, scope }),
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
  return panel
}

export function apply(ctx, config = {}) {
  const command = config.command ?? 'nebis'
  const commandArgs = Array.isArray(config.commandArgs) ? config.commandArgs.map(String) : []
  installPanel(ctx, config, { command, commandArgs })
  // Per session, the events since the last `turn/end`. Insertion order is LRU
  // order: re-inserting on write keeps the oldest session at the front.
  const sessions = new Map()

  ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session)
    if (sessionId === null || !event || typeof event.type !== 'string') return
    const state = sessions.get(sessionId) ?? { sessionId, events: [] }
    sessions.delete(sessionId)
    sessions.set(sessionId, state)
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
    state.events.push(event)
    if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS)
    if (event.type !== 'turn/end') return

    const events = state.events.slice()
    state.events = []
    // Turns already finished in this session: a user message that opens the
    // next turn follows one, so it can be feedback rather than a request.
    const record = summarizeTurn({ sessionId, events, priorTurns: state.turns ?? 0 }, config)
    state.turns = (state.turns ?? 0) + 1
    if (record.signals.length === 0 && !config.alwaysRecord) return
    void emit(record, command, commandArgs)
  })

  return () => sessions.clear()
}

export { PLAYWRIGHT_LIKE_ERROR }
