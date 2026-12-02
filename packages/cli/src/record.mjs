import { nowIso, oneLine, shortSessionId } from './util.mjs'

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

export class RecordError extends Error {}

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

export function normalize(raw, { tool = 'unknown', cwd = process.cwd() } = {}) {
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
    cleaned.push({
      type: s.type,
      // Payload-derived, and never meant to carry a line break: a record is a
      // one-line summary, and the renderer must not have to defend itself.
      name: oneLine(String(s.name ?? 'unnamed'), 64),
      count: Number.isInteger(s.count) && s.count > 0 ? s.count : 1,
      refs: Array.isArray(s.refs) ? s.refs.slice(0, 10).map((ref) => oneLine(String(ref), 200)) : [],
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
  const FUTURE_TOLERANCE_MS = 60_000
  const parsed = typeof raw.ts === 'string' ? Date.parse(raw.ts) : NaN
  const ts =
    Number.isNaN(parsed) || parsed > Date.now() + FUTURE_TOLERANCE_MS ? nowIso() : raw.ts
  const adapterTool =
    tool !== 'unknown' ? tool : typeof raw.tool === 'string' && raw.tool !== '' ? raw.tool : 'unknown'
  return {
    ts,
    tool: oneLine(adapterTool, 64),
    // Same rule as the hook: a payload with no session id gets a unique one, not
    // the shared word `unknown`, so two turns never look like one observation.
    session: shortSessionId(
      (() => {
        const given = raw.session ?? raw.session_id
        if (typeof given === 'string' && given.trim() !== '') return given
        return `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      })(),
    ),
    // `project` is derived from cwd by the caller, never taken from the
    // payload: a record that can claim another repository is not evidence of
    // anything. `cwd` carries where it actually happened.
    project: null,
    cwd: typeof raw.cwd === 'string' && raw.cwd !== '' ? raw.cwd : cwd,
    outcome,
    signals: cleaned,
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
  return record.signals.some((s) => s.type === 'S1' || s.type === 'S2')
}

/**
 * Decide whether this record should wake the reflection step.
 * Returns a decision, never performs the work: the kernel stays inert.
 *
 * Every task counts toward N, including one that showed no failure. But a
 * batch is only worth reflecting on if something in the window failed:
 * reflecting on a clean run invents lessons that were never there.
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
  const sig = record.signals.map((s) => `${s.type}:${oneLine(s.name)}×${s.count}`).join(' ')
  return `${oneLine(record.outcome)} ${oneLine(record.tool)} ${sig || '(no signal)'}`
}
