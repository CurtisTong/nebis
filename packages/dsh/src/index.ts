import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'

import path from 'node:path'

import { createPanel, createRootResolver, kernelEnv, runKernelJson } from './panel.js'
import type { PanelRequest } from './panel.js'
import { createReflector } from './reflection.js'
import { createReceipts } from './receipts.js'
import {
  abortedToolError,
  accumulateUsage,
  correctionCategory,
  correctionRef,
  createUsageAccumulator,
  looksLikeCorrection,
  toolErrorRef,
  turnMeasurements,
} from './turn-usage.js'

export { createUsageAccumulator, correctionCategory, looksLikeCorrection } from './turn-usage.js'

interface Route {
  provider: string
  model: string
}

interface Signal {
  type: string
  name: string
  count: number
  refs?: unknown[]
  categories?: Record<string, number>
}

/** The normalized record handed to the kernel for one finished turn. */
export interface TurnRecord {
  tool: string
  session: string
  outcome: string
  signals: Signal[]
  artifacts: { skills_used: unknown; files_written: unknown }
  route?: unknown
  cwd?: unknown
  billing?: unknown
  accepted?: unknown
  humanMinutes?: unknown
  usageKind?: unknown
  requestHash?: unknown
  [key: string]: unknown
}

interface EventData {
  message?: { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown } | null
  error?: unknown
  exitCode?: unknown
  source?: { kind?: unknown; name?: unknown } | null
  cwd?: unknown
  [key: string]: unknown
}

interface SessionEvent {
  type?: string
  data?: { turn?: unknown; cwd?: unknown; [key: string]: unknown }
  [key: string]: unknown
}

interface SessionState {
  sessionId: string
  events: unknown[]
  usage: ReturnType<typeof createUsageAccumulator>
  reads: ReturnType<typeof createSkillReads>
  cwd: string | null
  started?: boolean
  turn?: unknown
  pending?: ReceiptStateArg['pending']
  startIds?: Record<string, unknown> | null
  recallIds?: Record<string, unknown> | null
  recallCwd?: string
  route?: Route | null
  turns?: number
  [key: string]: unknown
}

type ReceiptStateArg = Parameters<ReturnType<typeof createReceipts>['start']>[0]
type SessionStateFn = (sessionId: string, session: unknown) => SessionState

interface PanelConfig {
  enabled?: unknown
  scope?: unknown
  root?: unknown
  timeoutMs?: unknown
  cwd?: unknown
  ledger?: unknown
}

interface DshConfig {
  tool?: unknown
  command?: unknown
  commandArgs?: unknown
  previousRoute?: unknown
  alwaysRecord?: unknown
  usage?: unknown
  autoRecall?: unknown
  recordTimeoutMs?: unknown
  panel?: PanelConfig | null
  [key: string]: unknown
}

interface SpawnOptions {
  cwd: string
  input?: string | null
  label: string
  timeoutMs?: number
}

interface PanelWiring {
  command: string
  commandArgs: string[]
  readReceipt: () => unknown
}

interface HostContext {
  inject?: <H>(deps: string[], fn: (host: H) => void) => unknown
  on: <A extends unknown[]>(event: string, listener: (...args: A) => unknown, options?: { prepend?: boolean }) => unknown
  [key: string]: unknown
}

interface ScopedHost {
  effect: (fn: () => unknown, label?: string) => unknown
  connection: {
    fetch: {
      register: (options: { path: string; methods: string[]; requestBody: string; fetch: (request: PanelRequest) => Promise<Response> }) => unknown
    }
  }
}

interface ModelSelection {
  currentSelection: () => { provider?: unknown; model?: unknown }
}

interface ModelHost {
  effect: (fn: () => (() => void) | void, label?: string) => unknown
  agentDefaultModel: ModelSelection
}

interface SubagentsHost {
  on: HostContext['on']
  subagents: { rootOf: (agent: unknown) => unknown }
}

interface TurnInput {
  events?: unknown
  steps?: unknown
  priorTurns?: unknown
  usage?: unknown
  previousRoute?: unknown
  sessionId?: unknown
  skillsUsed?: unknown
  filesWritten?: unknown
}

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
function sessionIdOf(session: unknown) {
  const s = session as { header?: { id?: unknown }; id?: unknown } | null | undefined
  const id = s?.header?.id ?? s?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/** User-visible text of a message whose content is blocks. */
function messageText(message: unknown) {
  if (typeof message === 'string') return message
  const m = message as { text?: unknown; content?: unknown } | null | undefined
  if (typeof m?.text === 'string') return m.text
  const content = m?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as unknown[])
    .map((block) => (typeof block === 'string' ? block : typeof (block as { text?: unknown } | null | undefined)?.text === 'string' ? (block as { text: string }).text : ''))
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
function isHumanMessage(data: unknown) {
  const kind = (data as { source?: { kind?: unknown } } | null | undefined)?.source?.kind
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
function isInjectedBlock(text: unknown, legacy: boolean = false) {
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
  const calls = new Map<string, string | null>()
  const reads = new Set<string>()
  const add = (name: unknown) => {
    // The kernel's own skill-name shape. Anything else cannot name a skill in a
    // store, and passing it on would only make the kernel refuse the whole call.
    if (typeof name !== 'string' || !SKILL_NAME.test(name)) return
    if (reads.size >= MAX_READS && !reads.has(name)) return
    reads.add(name)
  }
  return {
    observe(event: unknown) {
      const e = event as { type?: unknown; data?: unknown } | null | undefined
      const type = e?.type
      const data = (e?.data ?? e) as EventData | null | undefined
      if (type === 'user/message') {
        if (data?.source?.kind === 'skill-invocation') add(data.source.name)
        return
      }
      if (type === 'tool/call') {
        if (data?.name !== 'skill' || typeof data.callId !== 'string') return
        if (calls.size >= MAX_SKILL_CALLS) calls.delete(calls.keys().next().value as string)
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
function skillNameFromArguments(args: unknown) {
  let parsed: unknown = args
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args)
    } catch {
      return null
    }
  }
  const p = parsed as { name?: unknown } | null | undefined
  return p && typeof p === 'object' && typeof p.name === 'string' ? p.name : null
}

/** The name on a result's `<skill_content name="…">` block, or null. */
function skillNameFromResult(data: unknown) {
  const content = (data as { message?: { content?: unknown } } | null | undefined)?.message?.content
  if (!Array.isArray(content)) return null
  for (const block of content as unknown[]) {
    const text = typeof block === 'string' ? block : typeof (block as { text?: unknown } | null | undefined)?.text === 'string' ? (block as { text: string }).text : ''
    const match = /^\s*<skill_content\s+name="([^"]*)"/.exec(text)
    // The host escapes the attribute; a name that needed escaping is not a skill
    // name, so it falls through to the name the call asked for.
    if (match && SKILL_NAME.test(match[1])) return match[1]
  }
  return null
}

/** Collapse one finished turn's events into the signals the kernel understands. */
export function summarizeTurn(turn: unknown, config: DshConfig = {}): TurnRecord {
  const t = turn as TurnInput | null | undefined
  // `events` is the real shape; a bare array is accepted so a captured stream
  // can be replayed into the summariser without wrapping it.
  const events: unknown[] = Array.isArray(t?.events) ? t.events as unknown[] : Array.isArray(turn) ? turn : Array.isArray(t?.steps) ? t.steps as unknown[] : []
  const signals: Signal[] = []
  let measurements: Record<string, unknown> = {}
  let toolErrors = 0
  // What failed, not just that something did. DSH reports the error object
  // beside the result message, and the kernel's `refs` field is what a
  // reflection reads to say "the Bash tool kept failing with ENOENT" instead of
  // "there were three tool errors". `hook.mjs` has always filled it; this
  // adapter did not, so every DSH S1 arrived as `refs: []` and no proposal could
  // name the failure it was built on.
  const errorRefs: string[] = []
  const skillCalls = new Map<string, string>()
  // What the user objected to, not only that they did.
  const correctionRefs: string[] = []
  let userCorrections = 0
  const correctionCategories = { explicit: 0, instruction: 0, preference: 0, negation: 0 }
  // The slice starts at the last turn/end, so the first user message of a turn
  // has no action in front of it unless an earlier turn already ran. That is
  // the request; a message that follows a tool result is feedback on the work.
  let sawAgentAction = Number(t?.priorTurns) > 0

  for (const event of events) {
    const ev = event as { type?: unknown; data?: unknown } | null | undefined
    const type = ev?.type
    const data = (ev?.data ?? ev) as EventData | null | undefined
    if (type === 'turn/end') measurements = turnMeasurements(data)
    const message = data?.message
    if (type === 'assistant/message' && message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content as unknown[]) {
        const b = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown } | null | undefined
        if (b?.type !== 'tool-call' || typeof b.id !== 'string' || !b.id) continue
        const name = b.name === 'skill' && skillNameFromArguments(b.arguments)
        if (typeof name === 'string' && SKILL_NAME.test(name)) skillCalls.set(b.id, name)
        else skillCalls.delete(b.id)
      }
    }
    if (type === 'tool/result') {
      sawAgentAction = true
      const callId = data?.message?.toolCallId
      const skill = skillCalls.get(callId as string)
      skillCalls.delete(callId as string)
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
    const turnUsage = t?.usage as Record<string, unknown> | null | undefined
    measurements = {
      ...(turnUsage ?? accumulateUsage(events, ((t?.previousRoute as Route | null | undefined) ?? (config.previousRoute as Route | null | undefined) ?? null))),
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
    tool: (config.tool as string | undefined) ?? 'deepseek-harness',
    session: String(t?.sessionId ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
    ...measured,
    ...(resolvedRoute ? { route: resolvedRoute } : {}),
    artifacts: { skills_used: t?.skillsUsed ?? [], files_written: t?.filesWritten ?? 0 },
  }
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
function spawnQuiet(command: string, args: string[], { cwd, input = null, label, timeoutMs = 30_000 }: SpawnOptions) {
  return new Promise<string | null>((resolve) => {
    const child = spawn(command, args, {
      stdio: [input === null ? 'ignore' : 'pipe', input === null ? 'ignore' : 'pipe', 'pipe'],
      cwd,
      // Tell the kernel where this host's adapter lives (the DSH profile).
      env: kernelEnv(process.env),
    })
    // 持续排空输出，超过上限即无法核对整份回包。
    let stdout: string | null = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout !== null) stdout = stdout.length + chunk.length <= 65536 ? stdout + chunk : null
    })
    // A child that exits before reading stdin makes this write fail; without a
    // listener that is an unhandled stream error in the host's process.
    child.stdin?.on('error', () => {})
    if (input !== null) child.stdin!.end(input)
    const debug = Boolean(process.env.NEBIS_DEBUG)
    let stderr = ''
    child.stderr?.on('data', (chunk: string) => {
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
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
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
        const result = JSON.parse(stdout as string) as { queued?: unknown; scope?: unknown } | null
        if (result?.queued === true && result.scope === 'user') return resolve(null)
      } catch { /* 未取得有效的入队确认 */ }
      resolve('unconfirmed')
    })
    child.on('error', (err: NodeJS.ErrnoException) => {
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

function emit(record: TurnRecord, command: string, commandArgs: string[], timeoutMs: number) {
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
function emitUsage(names: string[], sessionId: string, cwd: string | null | undefined, command: string, commandArgs: string[], record: TurnRecord) {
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
function cwdOf(session: unknown) {
  const s = session as { header?: { cwd?: unknown }; cwd?: unknown } | null | undefined
  const cwd = s?.header?.cwd ?? s?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : null
}

export function environmentReader(cwd: string, selection: () => unknown) {
  // 只记录摘要。依赖文件未变时复用内容哈希，避免面板轮询反复读取大锁文件。
  const cache = new Map<string, { stamp: string; hash: string }>()
  const files = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock',
    'pyproject.toml', 'requirements.txt', 'poetry.lock', 'uv.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts',
    'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'Gemfile.lock', 'composer.lock']
  return () => {
    try {
      const selected = selection() as { provider?: unknown; model?: unknown } | null | undefined
      const { provider, model } = selected ?? {}
      if (![provider, model].every((item) => typeof item === 'string' && item.trim())) return null
      const parts: unknown[] = [cwd, provider, model]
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
          parts.push([file, cache.get(file)!.hash])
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
function installPanel(ctx: HostContext, config: DshConfig, { command, commandArgs, readReceipt }: PanelWiring) {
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
  let selection: ModelSelection | null = null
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
  ctx.inject(['connection'], (scoped: ScopedHost) => {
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
              fetch: (request: PanelRequest) => handler(request),
            }),
          `nebis: ${route}`,
        )
      } catch (err: unknown) {
        const detail = err as { code?: unknown; message?: unknown } | null | undefined
        if (process.env.NEBIS_DEBUG) {
          process.stderr.write(`nebis panel: could not register ${route}: ${detail?.code ?? detail?.message ?? 'unknown'}\n`)
        }
      }
    }
    // The watcher is owned by this effect: unloading the plugin (or the whole
    // profile) closes every `fs.watch` handle it opened.
    try {
      scoped.effect(() => panel.start(), 'nebis: store watcher')
    } catch (err: unknown) {
      const detail = err as { code?: unknown; message?: unknown } | null | undefined
      if (process.env.NEBIS_DEBUG) {
        process.stderr.write(`nebis panel: could not start the store watcher: ${detail?.code ?? detail?.message ?? 'unknown'}\n`)
      }
    }
  })
  // 缺少模型服务时仍保留审阅、记录、诊断和搜索。
  ctx.inject(['llm', 'agentDefaultModel'], (host: ModelHost) => {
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
function hostIds(...sources: unknown[]): Record<string, unknown> | null {
  if (sources.includes(null)) return null
  const ids: Record<string, unknown> = {}
  for (const key of ['turn', 'task']) {
    const values = sources.flatMap((data) => {
      const d = data as Record<string, unknown> | null | undefined
      return [d?.[`${key}_id`], d?.[`${key}Id`], key === 'turn' ? d?.turn : null]
    })
      .filter((id) => Number.isSafeInteger(id) || (typeof id === 'string' && id.trim() && id.length <= 256))
    if (new Set(values.map(String)).size > 1) return null
    if (values.length) ids[`${key}_id`] = values[0]
  }
  return ids
}

// 只在首步已获准进入时附加消息，保持原始用户输入和其他中间件的决定。
function installRecall(ctx: HostContext, sessionState: SessionStateFn, command: string, commandArgs: string[]) {
  ctx.inject!(['subagents'], (host: SubagentsHost) => {
    host.on('agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = await next()
      try {
        const p = payload as { step?: unknown; signal?: AbortSignal; agent?: unknown } | null | undefined
        const dec = decision as { kind?: unknown; messages?: unknown[] } | null | undefined
        if (p?.step !== 1 || p.signal?.aborted || dec?.kind !== 'enter' || !Array.isArray(dec.messages)) return decision
        const { agent, signal } = p
        if (!agent || host.subagents.rootOf(agent) !== agent) return decision
        const agentSession = (agent as { session?: unknown }).session
        const session = sessionIdOf(agentSession)
        if (!session || dec.messages.some((m) => (m as { source?: { kind?: unknown } } | null | undefined)?.source?.kind === name)) return decision
        const state = sessionState(session, agentSession)
        const cwd = state.cwd ?? cwdOf(agentSession)
        if (!cwd || !path.isAbsolute(cwd)) return decision
        const prompt = dec.messages.filter((m) => {
          const message = m as { source?: { kind?: unknown }; content?: unknown } | null | undefined
          return message?.source?.kind === 'user' && Array.isArray(message.content)
        })
          .flatMap((m) => (m as { content: unknown[] }).content.filter((b) => {
            const block = b as { type?: unknown; text?: unknown } | null | undefined
            return block?.type === 'text' && typeof block.text === 'string' && !isInjectedBlock(block.text)
          }).map((b) => (b as { text: string }).text))
          .join('\n').trim()
        if (!prompt) return decision
        state.recallCwd = cwd
        state.recallIds = hostIds(payload)
        const args = [...commandArgs, 'hook', '--tool', 'deepseek-harness', '--source', 'plugin', '--scope', 'user']
        const run = promisify(execFile)(command, args, {
          cwd, signal, timeout: 2500, killSignal: 'SIGKILL', maxBuffer: 65536,
          env: kernelEnv(process.env),
        })
        run.child.stdin!.on('error', () => {})
        run.child.stdin!.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, ...hostIds(state.startIds, state.recallIds), prompt }))
        const { stdout } = await run
        if (!stdout || signal?.aborted) return decision
        const output = (JSON.parse(stdout) as { hookSpecificOutput?: { hookEventName?: unknown; additionalContext?: unknown } } | null)?.hookSpecificOutput
        const text = output?.additionalContext
        if (output?.hookEventName !== 'UserPromptSubmit' || typeof text !== 'string' || !text.trim()) return decision
        const addition = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: name, form: 'recall' } }
        return { ...dec, messages: [...dec.messages, addition] }
      } catch {
        // 宿主版本不匹配或内核超时、失败时保留原始决定。
        return decision
      }
    }, { prepend: true })
  })
}

export function apply(ctx: HostContext, config: DshConfig = {}) {
  const command = (config.command as string | undefined) ?? 'nebis'
  const commandArgs = Array.isArray(config.commandArgs) ? (config.commandArgs as unknown[]).map(String) : []
  // Recording which skills were read is a separate switch from recording turns:
  // a member may want the loop's evidence without a log of what they opened.
  const recordUsage = config.usage !== false
  const receipts = createReceipts({ persist: typeof ctx.inject === 'function' || !!process.env.DSH_PROFILE_DIR })
  const timeoutMs = Number.isSafeInteger(config.recordTimeoutMs) && (config.recordTimeoutMs as number) > 0
    ? Math.min(config.recordTimeoutMs as number, 30_000) : 30_000
  const panel = installPanel(ctx, config, { command, commandArgs, readReceipt: receipts.read })
  // Per session, the events since the last `turn/end`. Insertion order is LRU
  // order: re-inserting on write keeps the oldest session at the front.
  const sessions = new Map<string, SessionState>()
  const sessionState: SessionStateFn = (sessionId, session) => {
    const state: SessionState = sessions.get(sessionId) ?? {
      sessionId,
      events: [],
      usage: createUsageAccumulator(),
      reads: createSkillReads(),
      cwd: cwdOf(session),
    }
    sessions.delete(sessionId)
    sessions.set(sessionId, state)
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string)
    return state
  }
  if (config.autoRecall === true && typeof ctx.inject === 'function') installRecall(ctx, sessionState, command, commandArgs)

  ctx.on('session/event', (session: unknown, event: SessionEvent) => {
    const sessionId = sessionIdOf(session)
    if (!event || typeof event.type !== 'string') return
    if (!sessionId?.trim()) {
      if (['turn/start', 'user/message', 'turn/end'].includes(event.type)) receipts.invalid()
      return
    }
    const state = sessionState(sessionId, session)
    if (event.type === 'turn/start') {
      const ids = hostIds(event.data ?? event)
      if (state.started && (ids?.turn_id === undefined || ids?.turn_id !== state.startIds?.turn_id)) {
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
      state.route = record.route as Route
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
    receipts.finish(state, shouldWrite ? (ts: string) => emit({ ...record, ts }, command, commandArgs, timeoutMs) : null)
    if (recordUsage && skillsUsed.length > 0) void emitUsage(skillsUsed, sessionId, origin, command, commandArgs, record)
  })

  return () => sessions.clear()
}

export { PLAYWRIGHT_LIKE_ERROR }
