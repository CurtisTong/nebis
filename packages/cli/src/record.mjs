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
} from './limits.mjs'
import { findProjectRoot } from './scope.mjs'
import { nowIso, oneLine, sha256, shortSessionId } from './util.mjs'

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

/** Signal maturity stages (NEBIS-012): heuristic detection is only the entry point. */
export const SIGNAL_LIFECYCLE = Object.freeze(['Detected', 'Observed', 'Reviewed', 'Corroborated', 'Adopted'])

/** Evidence trust tiers (4.3 / NEBIS-011). */
export const EVIDENCE_LEVELS = Object.freeze({
  E0: 'model self-assessment (forbidden as standalone adoption evidence)',
  E1: 'heuristic signal detection (requires human review or corroboration)',
  E2: 'traceable observation recorded by kernel/adapter',
  E3: 'corroborated across multiple independent observations/sessions',
  E4: 'replay-verified under an explicit contract and environment',
})

/** Determine the lifecycle stage of a signal or observation record. */
export function signalLifecycleOf(record, { reviewed = false, corroboratedCount = 0, adopted = false } = {}) {
  if (adopted) return 'Adopted'
  if (corroboratedCount >= 2) return 'Corroborated'
  if (reviewed) return 'Reviewed'
  if (record?.id && (record.source === 'native-hook' || record.source === 'human' || record.source === 'plugin')) {
    return 'Observed'
  }
  return 'Detected'
}

/** Classify the evidence tier (E0-E4) backing a proposal. */
export function evidenceLevelOf(proposal, { observedSessionsCount = 0, replayVerified = false } = {}) {
  const evidence = Array.isArray(proposal?.evidence) ? proposal.evidence : []
  if (evidence.some((e) => e?.signal === 'S0')) return 'E0'
  if (replayVerified) return 'E4'
  const uniqueSessions = new Set(evidence.map((e) => e?.session).filter((s) => typeof s === 'string' && s.trim() !== ''))
  if (observedSessionsCount >= 2 || uniqueSessions.size >= 2) return 'E3'
  if (observedSessionsCount >= 1 || evidence.some((e) => typeof e?.observationId === 'string' || typeof e?.session === 'string')) {
    return 'E2'
  }
  return 'E1'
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

export function parseSource(value) {
  const source = value ?? 'agent'
  if (!VALID_SOURCES.has(source)) {
    throw new RecordError(
      `unknown source: ${JSON.stringify(source)} (known: ${[...VALID_SOURCES].join(', ')})`,
    )
  }
  return source
}

/**
 * A counter that cannot go backwards.
 *
 * `Number.isInteger` accepted -500 and 1e308, and `status` then summed them:
 * one buggy adapter could make the total negative or Infinity, which is the
 * opposite of an auditable number.
 */
function nonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

// 仅接受模型或供应商标识，拒绝 URL、凭据和自由文本。
function isIdentifier(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@+$-]{0,159}$/i.test(value) &&
    !/\/\/|^(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA|Bearer\b)/i.test(value)
}

export function billingOf(value) {
  if (!isIdentifier(value?.provider) || !isIdentifier(value.model)) return null
  const { provider, model, cacheRead, cacheWrite, output, inputIncludesCache = false } = value
  if (typeof inputIncludesCache !== 'boolean' || !Number.isSafeInteger(value.input) ||
      !Number.isSafeInteger(cacheRead) || !Number.isSafeInteger(cacheWrite)) return null
  const input = inputIncludesCache ? value.input - cacheRead - cacheWrite : value.input
  const counts = [input, cacheRead, cacheWrite, output]
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isSafeInteger(input + cacheRead + cacheWrite + output)) return null
  return { provider, model, input, cacheRead, cacheWrite, output }
}

export function hostIdDigest(value) {
  return (typeof value === 'string' && value.trim()) || Number.isSafeInteger(value) ? sha256(String(value)).slice(0, 24) : null
}

// 插件在发往内核前已做摘要。直接提交的 requestId 始终按原文处理。
function requestDigest(id, hash) {
  if (typeof id === 'string' && id.trim()) return sha256(id)
  return typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) ? hash : null
}

const placeholderRequests = new Set(['', 'unknown', 'Unknown', 'UNKNOWN'].map(sha256))

// 任务和轮次可能是局部序号，只用于隔离，不能单独证明重投。
export function anonymousSession(raw, { tool, source, cwd, transcriptRequestId }) {
  const id = (value) => typeof value === 'string' && value.trim() && !/^unknown$/i.test(value.trim()) ? value : null
  const event = id(raw.event_id ?? raw.eventId)
  const hash = placeholderRequests.has(raw.requestHash) ? null : raw.requestHash
  const request = requestDigest(id(raw.requestId ?? raw.request_id ?? raw.billing?.requestId), hash)
    ?? requestDigest(id(transcriptRequestId))
  const kind = id(raw.hook_event_name ?? raw.hookEventName ?? raw.event)
  const call = id(raw.tool_use_id ?? raw.toolUseId)
  // 一次模型请求可并行调用多个工具，单有请求标识无法区分这些失败。
  if (!event && (!request || (kind === 'PostToolUseFailure' && !call))) {
    return `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  }
  const task = hostIdDigest(raw.task_id ?? raw.taskId)
  const turn = hostIdDigest(raw.turn_id ?? raw.turnId)
  return `anon-${sha256(JSON.stringify([source, tool, cwd, kind, event, request, call, task, turn])).slice(0, 24)}`
}

export function measurements(raw) {
  const fields = {}
  const billing = billingOf(raw.billing)
  if (billing) fields.billing = billing
  const request = requestDigest(raw.requestId ?? raw.request_id ?? raw.billing?.requestId, raw.requestHash)
  if (request) fields.requestId = request
  if (typeof raw.accepted === 'boolean') fields.accepted = raw.accepted
  if (Number.isFinite(raw.humanMinutes) && raw.humanMinutes >= 0 && raw.humanMinutes <= Number.MAX_SAFE_INTEGER) {
    fields.humanMinutes = raw.humanMinutes
  }
  return fields
}

// 转录明细和顶层记录采用相同的白名单；明细中的标识已由钩子摘要。
// 字段名 `claude` 是 payload 的 schema，接受与否只看形状，不看宿主名。
function transcriptDetails(value) {
  if (!Array.isArray(value?.usage) || !Array.isArray(value.corrections)) return {}
  const link = (row) => {
    const valid = (v) => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v)
    const stamp = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
    return { ts: Number.isFinite(stamp) ? new Date(stamp).toISOString() : null,
      ...(valid(row?.task) && { task: row.task }), ...(valid(row?.turn) && { turn: row.turn }) }
  }
  const usage = []
  for (const row of value.usage) {
    if (typeof row?.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(row.requestId)) return {}
    const billing = billingOf(row.billing)
    const tokens = { in: nonNegativeInt(row.tokens?.in), out: nonNegativeInt(row.tokens?.out) }
    usage.push({ ...link(row), requestId: row.requestId, tokens, ...(billing && { billing }) })
  }
  return { claude: { usage, corrections: value.corrections.map(link) } }
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '')
}

export function normalize(raw, { tool = 'unknown', cwd = process.cwd(), source = 'agent' } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RecordError('record must be a JSON object')
  }

  const signals = Array.isArray(raw.signals) ? raw.signals : []
  const cleaned = []
  for (const s of signals) {
    if (!VALID_SIGNALS.has(s?.type)) {
      if (s?.type === 'S0') throw new RecordError('S0 signals are forbidden and must never be recorded')
      throw new RecordError(`invalid signal type: ${JSON.stringify(s?.type)}`)
    }
    // What kind of feedback a correction was, when the adapter classified it.
    // Unknown keys are dropped and the counts are bounded: this is data from a
    // payload, and `analytics`/`classify` read it.
    const categories = {}
    if (s.categories && typeof s.categories === 'object' && !Array.isArray(s.categories)) {
      for (const key of CORRECTION_CATEGORIES) {
        const value = nonNegativeInt(s.categories[key])
        if (value > 0) categories[key] = Math.min(value, 99)
      }
    }
    cleaned.push({
      type: s.type,
      // Payload-derived, and never meant to carry a line break: a record is a
      // one-line summary, and the renderer must not have to defend itself.
      name: oneLine(String(s.name ?? 'unnamed'), MAX_SIGNAL_NAME_LENGTH),
      count: Number.isInteger(s.count) && s.count > 0 ? s.count : 1,
      refs: Array.isArray(s.refs) ? s.refs.slice(0, MAX_SIGNAL_REFS).map((ref) => oneLine(String(ref), MAX_REF_LENGTH)) : [],
      ...(Object.keys(categories).length > 0 ? { categories } : {}),
    })
  }

  const outcome = raw.outcome ?? 'unknown'
  if (!['success', 'partial', 'failed', 'aborted', 'unknown'].includes(outcome)) {
    throw new RecordError(`invalid outcome: ${outcome}`)
  }

  // A timestamp from the payload is only usable if it is plausible. A future
  // one is not: the reflection window is `ts >= since`, so a record stamped in
  // 2099 re-enters every later batch and inflates its size forever. A small
  // tolerance covers ordinary clock skew between host and kernel.
  const parsed = typeof raw.ts === 'string' ? Date.parse(raw.ts) : NaN
  const ts =
    Number.isNaN(parsed) || parsed > Date.now() + FUTURE_TOLERANCE_MS ? nowIso() : raw.ts
  // Every observation gets an immutable kernel-assigned id. Callers cannot
  // supply or collide one; older queue rows without an id remain readable.
  const day = Number.isFinite(Date.parse(ts))
    ? new Date(Date.parse(ts)).toISOString().slice(0, 10).replace(/-/g, '')
    : todayStamp()
  const id = `obs-${day}-${randomBytes(6).toString('hex')}`
  const adapterTool =
    tool !== 'unknown' ? tool : typeof raw.tool === 'string' && raw.tool !== '' ? raw.tool : 'unknown'
  const given = raw.session ?? raw.session_id
  // NEBIS-013: runtimeCwd is owned by the trusted CLI execution context.
  // Untrusted payload `raw.cwd` may never override `cwd` or spoof project tags;
  // the sole narrow exception is a host `plugin` adapter invoked from outside
  // any repository (e.g. DSH spawning from $HOME) reporting an absolute session
  // cwd. In all other cases `raw.cwd` is quarantined in `payloadCwd`.
  const canonicalPath = (value) => {
    try {
      return fs.realpathSync(value)
    } catch {
      return path.resolve(value)
    }
  }
  const runtimeCwd = canonicalPath(typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd())
  const rawPayloadCwd =
    typeof raw.payloadCwd === 'string' && raw.payloadCwd.trim() !== ''
      ? oneLine(raw.payloadCwd, 500)
      : typeof raw.cwd === 'string' && raw.cwd.trim() !== ''
        ? oneLine(raw.cwd, 500)
        : null
  const pluginOriginAllowed =
    source === 'plugin' &&
    rawPayloadCwd !== null &&
    path.isAbsolute(rawPayloadCwd) &&
    findProjectRoot(runtimeCwd, { home: os.homedir() }) === null
  const effectiveCwd = pluginOriginAllowed ? canonicalPath(rawPayloadCwd) : runtimeCwd
  const payloadCwd = rawPayloadCwd && rawPayloadCwd !== effectiveCwd ? rawPayloadCwd : null
  const fields = measurements(raw)
  if (source === 'plugin') {
    const task = hostIdDigest(raw.task_id ?? raw.taskId)
    const turn = hostIdDigest(raw.turn_id ?? raw.turnId)
    if (task) fields.taskHash = task
    if (turn) fields.turn = turn
  }
  if (source === 'plugin' && raw.usageKind === 'turn') {
    // 逐轮用量是插件对 payload 的声明，只保留账本能核对的两类形状：校验通过的
    // billing，或没有 billing 时才给出的非负整数 tokens。billing 校验失败时，
    // 同一行的累计 tokens 不能当成本轮增量。
    const turnTokens = raw.billing === undefined &&
      [raw.tokens?.in, raw.tokens?.out].every((n) => Number.isSafeInteger(n) && n >= 0)
    if (fields.billing || turnTokens) fields.usageKind = 'turn'
  }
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
    outcome,
    signals: cleaned,
    ...fields,
    ...(source === 'native-hook' && transcriptDetails(raw.claude)),
    artifacts: {
      skills_used: Array.isArray(raw.artifacts?.skills_used)
        ? raw.artifacts.skills_used.slice(0, 20).map(String)
        : [],
      files_written: nonNegativeInt(raw.artifacts?.files_written),
    },
    tokens: {
      in: nonNegativeInt(raw.tokens?.in),
      out: nonNegativeInt(raw.tokens?.out),
    },
  }
}

/** True when the record carries evidence strong enough to learn from. */
export function isLearnable(record) {
  // `signals` is an array in every row `normalize` writes, but a row can also come
  // from an older kernel, a hand edit, or a transcription of one. A row whose
  // signals cannot be read is not learnable — and asking the question must not be
  // the thing that crashes `report`, `analytics` or `reflect`.
  if (!Array.isArray(record?.signals)) return false
  return record.signals.some((signal) => signal?.type === 'S1' || signal?.type === 'S2')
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
export function decideTrigger(record, counter, options = {}) {
  const n = options.n ?? 5
  const next = (counter.n ?? 0) + 1
  const learnableInWindow = options.hasLearnableInWindow ?? isLearnable(record)

  if (next < n) {
    return { reflect: false, reason: `below-threshold(${next}/${n})`, counter: next }
  }
  if (!learnableInWindow) {
    return { reflect: false, reason: 'clean-window', counter: next, reset: true }
  }
  return { reflect: true, reason: `n-tasks(${n})`, counter: next }
}

export function summarize(record) {
  // `summarize` is what `reflect` prints per record, and `tool`/`name` arrive from
  // a payload: a newline in either forged an entry that looked like kernel output.
  //
  // `refs` are what make a signal learnable — "user_correction×1" is not a lesson,
  // the sentence the user actually wrote is — and until they were shown, the
  // reflection agent had to open the record file to see them. Two per signal and
  // 60 characters each: the listing has to stay scannable, and the full list is
  // still in `--json`.
  const sig = (record.signals ?? [])
    .map((s) => {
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
  return `${oneLine(record.outcome)} ${oneLine(record.tool)} ${sig || '(no signal)'}`
}
