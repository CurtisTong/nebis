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
 * Verified against opencode 1.19.6: `Plugin` is an async function returning
 * `Hooks`, `session.idle` carries `properties.sessionID`, and
 * `client.session.messages({ path: { id } })` returns
 * `{ data: Array<{ info, parts }> }` — not `{ role, parts }`.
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
function toolErrorRef(part) {
  const tool = typeof part?.tool === 'string' && part.tool.trim() !== '' ? part.tool : null
  const state = part?.state
  const exit = typeof state?.metadata?.exit === 'number' && state.metadata.exit !== 0 ? `exit ${state.metadata.exit}` : null
  const status = state?.status === 'error' ? 'error' : null
  const head = tool ?? 'tool'
  const rest = [status, exit].filter(Boolean)
  return rest.length > 0 ? `${head}(${rest.join(', ')})` : head
}

function summarize(messages, sessionId, command) {
  let toolErrors = 0
  let corrections = 0
  let tokensIn = 0
  let tokensOut = 0
  // What broke, not only that something did. The kernel's `refs` is what a
  // reflection reads to name the failing tool instead of counting anonymous
  // errors; `hook.mjs` fills it and this adapter did not, so every opencode S1
  // arrived as `refs: []`.
  const errorRefs = []
  const correctionCategories = { explicit: 0, instruction: 0, preference: 0, negation: 0 }
  // Messages arrive in order. A user message before anything the agent did is
  // the request that starts the session, not a correction of work that has not
  // happened — the same rule the Claude transcript reader applies.
  let sawAgentAction = false

  for (const message of messages ?? []) {
    // opencode reports usage per assistant message; summing it is the only way
    // the kernel ever learns what a session cost.
    const usage = message?.info?.tokens
    if (usage) {
      tokensIn += Number(usage.input) || 0
      tokensOut += Number(usage.output) || 0
    }
    const role = message?.info?.role ?? message?.role
    const parts = Array.isArray(message?.parts)
      ? message.parts
      : Array.isArray(message?.info?.parts)
        ? message.info.parts
        : []
    if (role === 'assistant') sawAgentAction = true
    for (const part of parts) {
      if (part?.type === 'tool') {
        sawAgentAction = true
        if (isToolFailure(part.state)) {
          toolErrors += 1
          errorRefs.push(toolErrorRef(part))
        }
      }
      if (part?.type === 'text' && role === 'user' && sawAgentAction && looksLikeCorrection(part.text)) {
        corrections += 1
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
    signals.push({ type: 'S2', name: 'user_correction', count: corrections, ...(Object.keys(categories).length ? { categories } : {}) })
  }

  return {
    tool: 'opencode',
    session: String(sessionId ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
    tokens: { in: tokensIn, out: tokensOut },
  }
}

function emit(record, command, commandArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(command, [...commandArgs, 'record', '--tool', 'opencode', '--source', 'plugin', '--json'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    child.stdin.end(JSON.stringify(record))
    // Silent by design (a broken adapter must never stall a session), which
    // makes a misconfigured install invisible: `nebis` off PATH, a read-only
    // store, a wrong `--command`, and the store simply never grows with nothing
    // to explain why. `NEBIS_DEBUG=1` turns each failure into one stderr line.
    // stderr is piped and drained rather than ignored so the reason is available
    // and a chatty child cannot fill an unread pipe and block.
    const debug = Boolean(process.env.NEBIS_DEBUG)
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4096)
    })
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
 * opencode plugin entry. The exact export shape depends on the installed
 * version: this follows the documented "plugin is a function taking the
 * plugin context" convention.
 */
async function nebisPlugin({ project, client }, options = {}) {
  const command = process.env.NEBIS_CMD ?? options.command ?? 'nebis'
  const commandArgs = process.env.NEBIS_CMD_ARGS
    ? process.env.NEBIS_CMD_ARGS.split(' ').filter(Boolean)
    : Array.isArray(options.commandArgs)
      ? options.commandArgs.map(String)
      : []

  async function listMessages(sessionID) {
    if (!sessionID || typeof client?.session?.messages !== 'function') return []
    // opencode 1.19.x takes an options object and wraps the body in `data`.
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

  return {
    event: async ({ event }) => {
      if (event?.type !== 'session.idle') return
      try {
        const sessionID = event.properties?.sessionID
        const messages = await listMessages(sessionID)
        const record = summarize(messages, sessionID, command)
        await emit(record, command, commandArgs)
      } catch {
        // a broken adapter must never break the user's session
      }
    },
  }
}

/**
 * The plugin file must export exactly one function.
 *
 * opencode 1.19.6 calls every function export of a plugin module as if it were a
 * plugin. Exporting the detectors above alongside the plugin made opencode invoke
 * `correctionCategory(pluginInput)` and then iterate its return value, which
 * failed the whole plugin load with `{} is not iterable` — opencode would not
 * start at all (no model list, no session). Verified against 1.19.6: the
 * documented `PluginModule = { id, server }` shape loads without error but is
 * never invoked, so `session.idle` never fires and nothing is recorded.
 *
 * So: one default export, and the detectors hang off it for the drift test in
 * `packages/cli/test/plugins.mjs` to compare against the kernel and the dsh plugin.
 */
nebisPlugin.detectors = { correctionCategory, looksLikeCorrection, isToolFailure, summarize }

export default nebisPlugin
