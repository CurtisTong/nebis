import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  FUTURE_TOLERANCE_MS,
  MAX_REF_LENGTH,
  MAX_SIGNAL_NAME_LENGTH,
  MAX_SIGNAL_REFS,
  MAX_SUMMARY_REF_CHARS,
  MAX_SUMMARY_REFS,
  MAX_TOOL_NAME_LENGTH,
} from './limits.js'
import { findProjectRoot } from './scope.js'
import { nowIso, oneLine, sha256, shortSessionId } from './util.js'
import {
  UNIFIED_EVENT_SCHEMA,
  classifyEventTier,
  createEventId,
  normalizeUnifiedEvent,
} from './event-protocol.js'
import type { EventOutcome, UnifiedEvent } from './event-protocol.js'

/**
 * Signal grades. Only S1/S2 may justify a proposal; S3 seeds the replay
 * baseline and is never learned from; S0 is forbidden outright.
 *
 * Rationale: with binary feedback, reflection amplifies errors. A failure
 * signal must be machine-verifiable before it is worth remembering.
 */
export const SIGNALS = {
  S1: 'strong: mechanical failure (non-zero exit, failed test/build, rollback)',
  S2: 'medium: user correction ("no", "redo", "always do X")',
  S3: 'weak: assumed success, baseline only',
  S0: 'forbidden: model self-assessment',
}

const VALID_SIGNALS = new Set(['S1', 'S2', 'S3'])

/**
 * The kinds of user feedback an adapter may report on an S2 signal.
 *
 * `explicit` is a rejection of work that was done; the rest are weaker — a
 * standing preference, a new instruction, a bare negation, or a loose-captured
 * `candidate` queued for the host model to judge during reflection. Only
 * `explicit` satisfies the unattended auto-merge bar; `candidate` wakes
 * reflection without ever bypassing human review.
 */
export const CORRECTION_CATEGORIES = ['explicit', 'instruction', 'preference', 'negation', 'candidate']

/**
 * Where a record came from, which is how much the kernel can vouch for it.
 *
 * `native-hook` is the tool's own payload or transcript, read by the kernel:
 * the failure or correction is in the bytes it parsed. `plugin` is an adapter
 * that summarised the session itself and handed the kernel a conclusion — one
 * step further from the evidence. `agent` is everything else: a model (or a
 * script) asserting a signal on stdin, which is the one thing that used to be
 * indistinguishable from a measured failure.
 */
export const SOURCES = {
  'native-hook': "the tool's own hook payload or transcript, parsed by the kernel",
  plugin: 'a plugin adapter summarised the session and called `nebis record`',
  human: 'an explicit entry written directly by the user (`nebis add`, `nebis import`, or local UI)',
  agent: 'the caller asserted the signal; nothing was measured by the kernel',
}

const VALID_SOURCES = new Set(Object.keys(SOURCES))

export class RecordError extends Error {}

export interface BillingRecord {
  provider: string
  model: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

export interface Measurements {
  billing?: BillingRecord
  requestId?: string
  accepted?: boolean
  humanMinutes?: number
  taskHash?: string
  turn?: string
  usageKind?: string
}

export interface NormalizedSignal {
  type: string
  name: string
  count: number
  refs: string[]
  categories?: Record<string, number>
}

export interface TranscriptCorrectionRow {
  ts: string | null
  task?: string
  turn?: string
}

export interface TranscriptUsageRow extends TranscriptCorrectionRow {
  requestId: string
  tokens: { in: number; out: number }
  billing?: BillingRecord
}

export interface TranscriptDetails {
  claude?: {
    usage: TranscriptUsageRow[]
    corrections: TranscriptCorrectionRow[]
  }
}

export interface NormalizedRecord {
  id: string
  ts: string
  source: string
  tool: string
  session: string
  project: string | null
  cwd: string
  payloadCwd?: string
  outcome: string
  signals: NormalizedSignal[]
  billing?: BillingRecord
  requestId?: string
  accepted?: boolean
  humanMinutes?: number
  taskHash?: string
  turn?: string
  usageKind?: string
  claude?: {
    usage: TranscriptUsageRow[]
    corrections: TranscriptCorrectionRow[]
  }
  artifacts: { skills_used: string[]; files_written: number }
  tokens: { in: number; out: number }
  event?: string
  taskId?: string
  [key: string]: unknown
}

export interface AnonymousSessionOptions {
  tool: string
  source: string
  cwd: string
  transcriptRequestId?: unknown
}

export interface NormalizeOptions {
  tool?: string
  cwd?: string
  source?: string
}

export interface DecideTriggerOptions {
  n?: number
  hasLearnableInWindow?: boolean
}

export interface TriggerDecision {
  reflect: boolean
  reason: string
  counter: number
  reset?: boolean
}

interface RawRecord {
  [key: string]: unknown
  event_id?: unknown
  eventId?: unknown
  requestHash?: unknown
  requestId?: unknown
  request_id?: unknown
  billing?: { requestId?: unknown } | null
  hook_event_name?: unknown
  hookEventName?: unknown
  event?: unknown
  tool_use_id?: unknown
  toolUseId?: unknown
  task_id?: unknown
  taskId?: unknown
  turn_id?: unknown
  turnId?: unknown
  accepted?: unknown
  humanMinutes?: unknown
  usage?: unknown
  corrections?: unknown
  claude?: unknown
  signals?: unknown
  outcome?: unknown
  ts?: unknown
  tool?: unknown
  session?: unknown
  session_id?: unknown
  cwd?: unknown
  payloadCwd?: unknown
  usageKind?: unknown
  tokens?: { in?: unknown; out?: unknown } | null
  artifacts?: { skills_used?: unknown; files_written?: unknown } | null
}

const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value)
const isInteger = (value: unknown): value is number => Number.isInteger(value)
const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value)
const isSignalType = (value: unknown): value is string => typeof value === 'string' && VALID_SIGNALS.has(value)

export function parseSource(value: unknown): string {
  const source = value ?? 'agent'
  if (!VALID_SOURCES.has(source as string)) {
    throw new RecordError(
      `unknown source: ${JSON.stringify(source)} (known: ${[...VALID_SOURCES].join(', ')})`,
    )
  }
  return source as string
}

/**
 * A counter that cannot go backwards.
 *
 * `Number.isInteger` accepted -500 and 1e308, and `status` then summed them:
 * one buggy adapter could make the total negative or Infinity, which is the
 * opposite of an auditable number.
 */
function nonNegativeInt(value: unknown): number {
  return isSafeInteger(value) && value >= 0 ? value : 0
}

// 仅接受模型或供应商标识，拒绝 URL、凭据和自由文本。
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@+$-]{0,159}$/i.test(value) &&
    !/\/\/|^(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA|Bearer\b)/i.test(value)
}

export function billingOf(value: unknown): BillingRecord | null {
  const raw = value as {
    provider?: unknown
    model?: unknown
    input?: unknown
    cacheRead?: unknown
    cacheWrite?: unknown
    output?: unknown
    inputIncludesCache?: unknown
  } | null | undefined
  if (!raw || !isIdentifier(raw.provider) || !isIdentifier(raw.model)) return null
  const { provider, model, cacheRead, cacheWrite, output, inputIncludesCache = false } = raw
  if (typeof inputIncludesCache !== 'boolean' || !isSafeInteger(raw.input) ||
      !isSafeInteger(cacheRead) || !isSafeInteger(cacheWrite)) return null
  const input = inputIncludesCache ? raw.input - cacheRead - cacheWrite : raw.input
  const counts = [input, cacheRead, cacheWrite, output]
  if (!counts.every((n) => isSafeInteger(n) && n >= 0) ||
      !isSafeInteger(input + cacheRead + cacheWrite + (output as number))) return null
  return { provider, model, input, cacheRead, cacheWrite, output: output as number }
}

export function hostIdDigest(value: unknown): string | null {
  return (typeof value === 'string' && value.trim()) || Number.isSafeInteger(value) ? sha256(String(value)).slice(0, 24) : null
}

// 插件在发往内核前已做摘要。直接提交的 requestId 始终按原文处理。
function requestDigest(id: unknown, hash: unknown = undefined): string | null {
  if (typeof id === 'string' && id.trim()) return sha256(id)
  return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : null
}

const placeholderRequests = new Set(['', 'unknown', 'Unknown', 'UNKNOWN'].map(sha256))

// 任务和轮次可能是局部序号，只用于隔离，不能单独证明重投。
export function anonymousSession(raw: unknown, { tool, source, cwd, transcriptRequestId = undefined }: AnonymousSessionOptions): string {
  const payload = raw as RawRecord
  const id = (value: unknown): string | null => typeof value === 'string' && value.trim() && !/^unknown$/i.test(value.trim()) ? value : null
  const event = id(payload.event_id ?? payload.eventId)
  const hash = placeholderRequests.has(payload.requestHash as string) ? null : payload.requestHash
  const request = requestDigest(id(payload.requestId ?? payload.request_id ?? payload.billing?.requestId), hash)
    ?? requestDigest(id(transcriptRequestId))
  const kind = id(payload.hook_event_name ?? payload.hookEventName ?? payload.event)
  const call = id(payload.tool_use_id ?? payload.toolUseId)
  // 一次模型请求可并行调用多个工具，单有请求标识无法区分这些失败。
  if (!event && (!request || (kind === 'PostToolUseFailure' && !call))) {
    return `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  }
  const task = hostIdDigest(payload.task_id ?? payload.taskId)
  const turn = hostIdDigest(payload.turn_id ?? payload.turnId)
  return `anon-${sha256(JSON.stringify([source, tool, cwd, kind, event, request, call, task, turn])).slice(0, 24)}`
}

export function measurements(raw: unknown): Measurements {
  const payload = raw as RawRecord
  const fields: Measurements = {}
  const billing = billingOf(payload.billing)
  if (billing) fields.billing = billing
  const request = requestDigest(payload.requestId ?? payload.request_id ?? payload.billing?.requestId, payload.requestHash)
  if (request) fields.requestId = request
  if (typeof payload.accepted === 'boolean') fields.accepted = payload.accepted
  if (isFiniteNumber(payload.humanMinutes) && payload.humanMinutes >= 0 && payload.humanMinutes <= Number.MAX_SAFE_INTEGER) {
    fields.humanMinutes = payload.humanMinutes
  }
  return fields
}

// 转录明细和顶层记录采用相同的白名单；明细中的标识已由钩子摘要。
// 字段名 `claude` 是 payload 的 schema，接受与否只看形状，不看宿主名。
function transcriptDetails(value: unknown): TranscriptDetails {
  const raw = value as { usage?: unknown; corrections?: unknown } | null | undefined
  if (!raw || !Array.isArray(raw.usage) || !Array.isArray(raw.corrections)) return {}
  const link = (row: unknown): TranscriptCorrectionRow => {
    const item = row as { ts?: unknown; task?: unknown; turn?: unknown } | null | undefined
    const valid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v)
    const stamp = typeof item?.ts === 'string' ? Date.parse(item.ts) : NaN
    const task = item?.task
    const turn = item?.turn
    return { ts: Number.isFinite(stamp) ? new Date(stamp).toISOString() : null,
      ...(valid(task) && { task }), ...(valid(turn) && { turn }) }
  }
  const usage: TranscriptUsageRow[] = []
  for (const row of raw.usage) {
    const item = row as {
      requestId?: unknown
      billing?: unknown
      tokens?: { in?: unknown; out?: unknown } | null
      ts?: unknown
      task?: unknown
      turn?: unknown
    } | null | undefined
    if (typeof item?.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(item.requestId)) return {}
    const billing = billingOf(item.billing)
    const tokens = { in: nonNegativeInt(item.tokens?.in), out: nonNegativeInt(item.tokens?.out) }
    usage.push({ ...link(item), requestId: item.requestId, tokens, ...(billing && { billing }) })
  }
  return { claude: { usage, corrections: raw.corrections.map(link) } }
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '')
}

export function normalize(raw: unknown, { tool = 'unknown', cwd = process.cwd(), source = 'agent' }: NormalizeOptions = {}): NormalizedRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RecordError('record must be a JSON object')
  }
  const payload = raw as RawRecord

  const signals = Array.isArray(payload.signals) ? payload.signals : []
  const cleaned: NormalizedSignal[] = []
  for (const rawSignal of signals) {
    const s = rawSignal as {
      type?: unknown
      categories?: unknown
      name?: unknown
      count?: unknown
      refs?: unknown
    }
    const type = s?.type
    if (!isSignalType(type)) {
      if (type === 'S0') throw new RecordError('S0 signals are forbidden and must never be recorded')
      throw new RecordError(`invalid signal type: ${JSON.stringify(type)}`)
    }
    // What kind of feedback a correction was, when the adapter classified it.
    // Unknown keys are dropped and the counts are bounded: this is data from a
    // payload, and `analytics`/`classify` read it.
    const categories: Record<string, number> = {}
    const rawCategories = s.categories
    if (rawCategories && typeof rawCategories === 'object' && !Array.isArray(rawCategories)) {
      const map = rawCategories as Record<string, unknown>
      for (const key of CORRECTION_CATEGORIES) {
        const value = nonNegativeInt(map[key])
        if (value > 0) categories[key] = Math.min(value, 99)
      }
    }
    const name = s.name
    const count = s.count
    cleaned.push({
      type,
      // Payload-derived, and never meant to carry a line break: a record is a
      // one-line summary, and the renderer must not have to defend itself.
      name: oneLine(String(name ?? 'unnamed'), MAX_SIGNAL_NAME_LENGTH),
      count: isInteger(count) && count > 0 ? count : 1,
      refs: Array.isArray(s.refs) ? s.refs.slice(0, MAX_SIGNAL_REFS).map((ref) => oneLine(String(ref), MAX_REF_LENGTH)) : [],
      ...(Object.keys(categories).length > 0 ? { categories } : {}),
    })
  }

  const outcome = payload.outcome ?? 'unknown'
  if (!['success', 'partial', 'failed', 'aborted', 'unknown'].includes(outcome as string)) {
    throw new RecordError(`invalid outcome: ${outcome}`)
  }

  // A timestamp from the payload is only usable if it is plausible. A future
  // one is not: the reflection window is `ts >= since`, so a record stamped in
  // 2099 re-enters every later batch and inflates its size forever. A small
  // tolerance covers ordinary clock skew between host and kernel.
  const rawTs = payload.ts
  const parsed = typeof rawTs === 'string' ? Date.parse(rawTs) : NaN
  const ts =
    Number.isNaN(parsed) || parsed > Date.now() + FUTURE_TOLERANCE_MS ? nowIso() : rawTs as string
  // Every observation gets an immutable kernel-assigned id. Callers cannot
  // supply or collide one; older queue rows without an id remain readable.
  const day = Number.isFinite(Date.parse(ts))
    ? new Date(Date.parse(ts)).toISOString().slice(0, 10).replace(/-/g, '')
    : todayStamp()
  const id = `obs-${day}-${randomBytes(6).toString('hex')}`
  const adapterTool =
    tool !== 'unknown' ? tool : typeof payload.tool === 'string' && payload.tool !== '' ? payload.tool : 'unknown'
  const given = payload.session ?? payload.session_id
  // NEBIS-013: runtimeCwd is owned by the trusted CLI execution context.
  // Untrusted payload `raw.cwd` may never override `cwd` or spoof project tags;
  // the sole narrow exception is a host `plugin` adapter invoked from outside
  // any repository (e.g. DSH spawning from $HOME) reporting an absolute session
  // cwd. In all other cases `raw.cwd` is quarantined in `payloadCwd`.
  const canonicalPath = (value: string): string => {
    try {
      return fs.realpathSync(value)
    } catch {
      return path.resolve(value)
    }
  }
  const runtimeCwd = canonicalPath(typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd())
  const rawPayloadCwdField = payload.payloadCwd
  const rawCwdField = payload.cwd
  const rawPayloadCwd =
    typeof rawPayloadCwdField === 'string' && rawPayloadCwdField.trim() !== ''
      ? oneLine(rawPayloadCwdField, 500)
      : typeof rawCwdField === 'string' && rawCwdField.trim() !== ''
        ? oneLine(rawCwdField, 500)
        : null
  const pluginOriginAllowed =
    source === 'plugin' &&
    rawPayloadCwd !== null &&
    path.isAbsolute(rawPayloadCwd) &&
    findProjectRoot(runtimeCwd, { home: os.homedir() }) === null
  const effectiveCwd = pluginOriginAllowed ? canonicalPath(rawPayloadCwd as string) : runtimeCwd
  const payloadCwd = rawPayloadCwd && rawPayloadCwd !== effectiveCwd ? rawPayloadCwd : null
  const fields = measurements(raw)
  if (source === 'plugin') {
    const task = hostIdDigest(payload.task_id ?? payload.taskId)
    const turn = hostIdDigest(payload.turn_id ?? payload.turnId)
    if (task) fields.taskHash = task
    if (turn) fields.turn = turn
  }
  if (source === 'plugin' && payload.usageKind === 'turn') {
    // 逐轮用量是插件对 payload 的声明，只保留账本能核对的两类形状：校验通过的
    // billing，或没有 billing 时才给出的非负整数 tokens。billing 校验失败时，
    // 同一行的累计 tokens 不能当成本轮增量。
    const turnTokens = payload.billing === undefined &&
      [payload.tokens?.in, payload.tokens?.out].every((n) => isSafeInteger(n) && n >= 0)
    if (fields.billing || turnTokens) fields.usageKind = 'turn'
  }
  const rawSkillsUsed = payload.artifacts?.skills_used
  return {
    id,
    ts,
    // Which layer observed this, not just which tool it names. A record that
    // says `tool: claude-code` can still have been composed by an agent; the
    // kernel reads `source` to tell a parsed failure from an asserted one.
    source: parseSource(source),
    tool: oneLine(adapterTool, MAX_TOOL_NAME_LENGTH),
    session: typeof given === 'string' && given.trim() ? shortSessionId(given)
      : anonymousSession(raw, { tool: adapterTool, source, cwd: effectiveCwd }),
    // `project` is derived from trusted runtimeCwd by the caller, never taken
    // from the payload: a record that can claim another repository is not
    // evidence of anything.
    project: null,
    cwd: effectiveCwd,
    ...(payloadCwd ? { payloadCwd } : {}),
    outcome: outcome as string,
    signals: cleaned,
    ...fields,
    ...(source === 'native-hook' && transcriptDetails(payload.claude)),
    artifacts: {
      skills_used: Array.isArray(rawSkillsUsed)
        ? rawSkillsUsed.slice(0, 20).map(String)
        : [],
      files_written: nonNegativeInt(payload.artifacts?.files_written),
    },
    tokens: {
      in: nonNegativeInt(payload.tokens?.in),
      out: nonNegativeInt(payload.tokens?.out),
    },
  }
}

function unifiedOutcomeOf(recordOutcome: string): EventOutcome {
  switch (recordOutcome) {
    case 'success':
    case 'partial':
      return 'observed'
    case 'failed':
    case 'aborted':
      return 'error'
    default:
      return 'unknown'
  }
}

/**
 * SPEC-44: backward-compatible projection of a normalized queue record into
 * the `nebis-event/v1` protocol. The `NormalizedRecord` itself is untouched.
 */
export function recordToUnifiedEvent(record: NormalizedRecord): UnifiedEvent {
  const source = typeof record.source === 'string' && record.source.trim() !== '' ? record.source : 'unknown'
  const host = typeof record.tool === 'string' && record.tool.trim() !== '' ? record.tool : 'unknown'
  const sessionId = typeof record.session === 'string' && record.session.trim() !== '' ? record.session : null
  const projectId = typeof record.project === 'string' && record.project.trim() !== '' ? record.project : null
  const timestamp =
    typeof record.ts === 'string' && record.ts.trim() !== ''
      ? record.ts
      : new Date(0).toISOString()
  const eventId = createEventId(['record', record.id, source, host, sessionId ?? '', projectId ?? '', timestamp])
  const evidence: Record<string, unknown> = {
    id: record.id,
    recordId: record.id,
    observationId: record.id,
    tool: record.tool,
    session: record.session,
    ...(record.project !== null && record.project !== undefined ? { project: record.project } : {}),
    ...(record.event !== undefined ? { event: record.event } : {}),
    ...(record.taskId !== undefined ? { taskId: record.taskId } : {}),
    signals: Array.isArray(record.signals) ? record.signals : [],
  }
  return normalizeUnifiedEvent({
    schema: UNIFIED_EVENT_SCHEMA,
    eventId,
    sessionId,
    host,
    projectId,
    eventType: 'record.observation',
    timestamp,
    source,
    eventTier: classifyEventTier(source, 'record'),
    evidence,
    outcome: unifiedOutcomeOf(typeof record.outcome === 'string' ? record.outcome : 'unknown'),
  })
}

/** True when the record carries evidence strong enough to learn from. */
export function isLearnable(record: unknown): boolean {
  // `signals` is an array in every row `normalize` writes, but a row can also come
  // from an older kernel, a hand edit, or a transcription of one. A row whose
  // signals cannot be read is not learnable — and asking the question must not be
  // the thing that crashes `report`, `analytics` or `reflect`.
  const row = record as { signals?: unknown } | null | undefined
  if (!row || !Array.isArray(row.signals)) return false
  return row.signals.some((signal) => {
    const type = (signal as { type?: unknown } | null | undefined)?.type
    return type === 'S1' || type === 'S2'
  })
}

/**
 * Decide whether this record should wake the reflection step.
 * Returns a decision, never performs the work: the kernel stays inert.
 *
 * Every task counts toward N, including one that showed no failure. A task is
 * one session: the caller decides that (a turn-level adapter's second turn does
 * not count again), because `decideTrigger` only sees the counter. But a batch is
 * only worth reflecting on if something in the window failed: reflecting on a
 * clean run invents lessons that were never there.
 */
export function decideTrigger(record: unknown, counter: unknown, options: DecideTriggerOptions = {}): TriggerDecision {
  const counterRow = counter as { n?: number }
  const n = options.n ?? 5
  const next = (counterRow.n ?? 0) + 1
  const learnableInWindow = options.hasLearnableInWindow ?? isLearnable(record)

  if (next < n) {
    return { reflect: false, reason: `below-threshold(${next}/${n})`, counter: next }
  }
  if (!learnableInWindow) {
    return { reflect: false, reason: 'clean-window', counter: next, reset: true }
  }
  return { reflect: true, reason: `n-tasks(${n})`, counter: next }
}

export function summarize(record: unknown): string {
  // `summarize` is what `reflect` prints per record, and `tool`/`name` arrive from
  // a payload: a newline in either forged an entry that looked like kernel output.
  //
  // `refs` are what make a signal learnable — "user_correction×1" is not a lesson,
  // the sentence the user actually wrote is — and until they were shown, the
  // reflection agent had to open the record file to see them. Two per signal and
  // 60 characters each: the listing has to stay scannable, and the full list is
  // still in `--json`.
  const row = record as { signals?: unknown; outcome?: unknown; tool?: unknown }
  const signals = (row.signals ?? []) as unknown[]
  const sig = signals
    .map((rawSignal) => {
      const s = rawSignal as { type?: unknown; name?: unknown; count?: unknown; refs?: unknown; categories?: Record<string, unknown> | null }
      const refs = (Array.isArray(s.refs) ? s.refs : [])
        .slice(0, MAX_SUMMARY_REFS)
        .map((ref) => oneLine(ref, MAX_SUMMARY_REF_CHARS))
        .filter((ref) => ref !== '')
      const isCandidateOnly =
        s.type === 'S2' &&
        s.categories &&
        Number(s.categories.candidate) > 0 &&
        !s.categories.explicit &&
        !s.categories.preference &&
        !s.categories.instruction &&
        !s.categories.negation
      return `${s.type}:${oneLine(s.name)}×${s.count}${isCandidateOnly ? ' [candidate]' : ''}${refs.length > 0 ? ` (${refs.join('; ')})` : ''}`
    })
    .join(' ')
  return `${oneLine(row.outcome)} ${oneLine(row.tool)} ${sig || '(no signal)'}`
}
