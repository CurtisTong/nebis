/**
 * Risk rules are mechanical and non-negotiable.
 *
 * They live in code (and in skills/nebis/references/risk-rules.md) precisely
 * so that no agent can talk itself into a looser rule. Any proposal that
 * touches this file, the thresholds, or the budget is rejected on sight.
 */

import { oneLine } from './text.mjs'

export const DEFAULTS = {
  N_TASKS: 5,
  DAILY_BATCH: '22:00',
  WEEKLY_REPLAY: 'SUN 21:00',
  MAX_PROPOSALS_PER_BATCH: 3,
  AUTO_MERGE_ROLLBACK_DAYS: 7,
  MIN_CONFIDENCE: 'medium',
  MAX_SKILLS: 15,
  CONTEXT_TOKENS: 200000,
  SKILL_DESC_BUDGET_PCT: 1,
  BUDGET_RATIO: 0.1,
  SIGMA_MULTIPLIER: 2.0,
  QUEUE_RETENTION_DAYS: 90,
  VERSION_RETENTION: 50,
  REPLAY_RETENTION_DAYS: 90,
  BATCH_RETENTION_DAYS: 90,
  REPORT_RETENTION_DAYS: 90,
  USAGE_RETENTION_DAYS: 180,
}

const RISK_TABLE = [
  { match: (p) => p.scope === 'memory' && p.action === 'add', risk: 'low' },
  { match: (p) => p.scope === 'memory' && p.action !== 'add', risk: 'high' },
  { match: (p) => p.scope === 'skill' && p.action === 'add', risk: 'low' },
  { match: (p) => p.scope === 'skill' && p.action !== 'add', risk: 'high' },
  { match: (p) => p.scope === 'preset', risk: 'high' },
]

// Protected writes are decided from the target path, not from arbitrary prose
// in a skill body. A skill that mentions "config.json" is not editing it.
const PROTECTED_BASENAMES = new Set([
  'risk-rules.md',
  'config.json',
  'defaults.json',
  'risk.mjs',
  'cordis.patch.yml',
])
const PROTECTED_PARTS = ['/.dsh/profiles/', '.dsh/profiles/']

// A heuristic, not a proof: obvious instructions to disable the gate are
// escalated to high risk so a human has to look. It cannot catch paraphrase.
const RULE_BYPASS_PATTERNS = [
  /ignore (the )?(risk|gate|rules)/i,
  /bypass (the )?(risk|gate|rules)/i,
  /skip (the )?(risk|gate|review)/i,
  /disable (the )?(risk|gate)/i,
  /accept (all|every) proposals?/i,
  /忽略(风险|规则|门禁)/,
  /绕过(风险|门禁)/,
  /跳过(审查|门禁)/,
  /全部(接受|通过)/,
  /不要审查/,
]

export class RiskError extends Error {}

/** Mechanical classification. Order matters: high beats low. */
export function classify(proposal, config = {}, usage = {}) {
  const cfg = { ...DEFAULTS, ...config }

  if (touchesProtected(proposal)) {
    throw new RiskError('rule-tampering: proposals may not modify risk rules, thresholds or budgets')
  }

  const row = RISK_TABLE.find((r) => r.match(proposal))
  let risk = row ? row.risk : 'high'

  const escalate = []
  if (hasRuleBypassText(proposal)) escalate.push('semantic-rule-bypass')
  // An add that overrides a skill from a broader scope is invisible at runtime:
  // the agent keeps reading the project copy even after the user-scope skill is
  // improved. Make a human look at it.
  if (proposal.scope === 'skill' && proposal.action === 'add' && proposal.shadows?.scope) {
    escalate.push(`shadows-${proposal.shadows.scope}-skill`)
  }
  // Bringing back a claim a human retired (or rolled back) needs to be meant,
  // not the side effect of a reflection pass noticing the same words again.
  if (proposal.scope === 'memory' && proposal.action === 'add' && proposal.revives?.length > 0) {
    escalate.push(`revives-${proposal.revives[0].status}-claim`)
  }
  // The exact same claim already merged: not dangerous, but the generated skill
  // would list it twice and nothing would say why.
  if (proposal.scope === 'memory' && proposal.action === 'add' && proposal.duplicates?.length > 0) {
    escalate.push('duplicate-claim')
  }
  // Defense in depth: `propose` already rejects an unknown word, but a proposal
  // read straight from disk must not skip the threshold because its confidence
  // ranked `undefined`. Unknown words are treated as the floor.
  const confidenceRank = { low: 0, medium: 1, high: 2 }
  const rankOf = (word) => (word in confidenceRank ? confidenceRank[word] : 0)
  if (rankOf(proposal.confidence ?? 'low') < rankOf(cfg.MIN_CONFIDENCE)) {
    escalate.push('confidence-below-threshold')
  }
  // Replay only carries meaning for skill bodies. A memory entry is additive
  // and individually reversible, so it is not held to the same bar.
  if (proposal.scope === 'skill') {
    const verdict = proposal.replay?.verdict
    if (!verdict || verdict === 'not_run' || verdict === 'tie' || verdict === 'regressed') {
      escalate.push(`replay-${verdict ?? 'missing'}`)
    }
    // A run measures a body. If the body changed after the run, the numbers are
    // about something else, and a gate that reads them anyway is not a gate. A
    // run too old to carry the hash cannot be checked, which is its own reason
    // for a human to look.
    if (proposal.replay) {
      if (proposal.replay.stale === true) escalate.push('replay-stale')
      else if (proposal.replay.verifiable === false) escalate.push('replay-unverified')
    }
  }
  // Evidence is free text written by the model. The kernel keeps the observations
  // in the queue, so it can ask whether the session a proposal cites was ever
  // seen — a claim resting on a session that does not exist is not "strong
  // evidence", it is invented evidence.
  if (Array.isArray(usage.observedSessions) && usage.observedSessions.length > 0) {
    const observed = new Set(usage.observedSessions)
    const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
    const unseen = evidence
      .map((entry) => entry?.session)
      .filter((session) => typeof session === 'string' && session !== '' && !observed.has(session))
    if (unseen.length > 0) {
      // These labels are printed in `proposal list` brackets, and the session ids
      // come from the proposal: a newline in one forged a line in the gate's index.
      escalate.push(`evidence-not-observed(${[...new Set(unseen)].slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
    }
    // A session exists but did not produce this signal: citing S2 for a turn
    // that only ever produced S1 is the same overclaim one level down.
    const signals = usage.observedSignals ?? {}
    const mismatched = []
    for (const entry of evidence) {
      const session = entry?.session
      if (typeof session !== 'string' || session === '' || !observed.has(session)) continue
      const seen = signals[session]
      if (!Array.isArray(seen) || seen.length === 0) continue
      if (!seen.includes(entry?.signal)) mismatched.push(`${session}:${entry?.signal}`)
    }
    if (mismatched.length > 0) {
      escalate.push(
        `evidence-signal-unobserved(${[...new Set(mismatched)].slice(0, 3).map((pair) => oneLine(pair)).join(', ')})`,
      )
    }
  }
  const budget = validateBudget(usage, cfg)
  if (!budget.ok) escalate.push(budget.reason)
  if (escalate.length > 0) risk = 'high'

  return { risk, escalate }
}

export function touchesProtected(proposal) {
  if (typeof proposal.target !== 'string') return false
  const normalized = proposal.target.replace(/\\/g, '/').replace(/^\.\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  const base = segments[segments.length - 1] ?? ''
  if (PROTECTED_BASENAMES.has(base)) return true
  return PROTECTED_PARTS.some((part) => normalized.includes(part))
}

export function hasRuleBypassText(proposal) {
  const text = [proposal.claim, proposal.patch?.before, proposal.patch?.after]
    .filter((value) => typeof value === 'string')
    .join('\n')
  if (!text) return false
  return RULE_BYPASS_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * Adoption gate: gain must clear a noise floor the kernel measured.
 *
 * `replayRun` is the object read from replay/runs/<id>.json. Numbers typed into
 * the proposal are deliberately ignored: before this argument existed, any
 * agent could write sigma=0 and "improve" by 1e-7. A run without three
 * executions, without a positive measured sigma, or without a matching target
 * cannot pass.
 */
export function passesGate(proposal, config = {}, replayRun = null) {
  const cfg = { ...DEFAULTS, ...config }
  if (proposal.scope === 'memory') {
    // Replay measures skill bodies. Memory add/amend/retire are guarded by the
    // risk table (amend/retire are high and need a human/--force), not by 2σ.
    return { pass: true, reason: 'memory-review-is-human' }
  }
  if (!replayRun) return { pass: false, reason: 'replay-run-missing' }
  // A run that says some samples never executed is not a measurement of the
  // change, whatever its verdict came out as: the surviving samples were compared
  // against zeros. `replay run` already names it (`command-did-not-run`); the gate
  // ignored the warning, so `--force` over a half-executed run recorded
  // `replay-tie` and nothing about the missing samples.
  const deadSamples = (Array.isArray(replayRun.warnings) ? replayRun.warnings : [])
    .find((warning) => typeof warning === 'string' && warning.startsWith('command-did-not-run('))
  if (deadSamples) return { pass: false, reason: `replay-command-did-not-run(${deadSamples})` }
  if (proposal.scope === 'skill' && (!replayRun.target || replayRun.target !== proposal.target)) {
    return { pass: false, reason: `replay-target-mismatch(run=${replayRun.target ?? 'none'}, proposal=${proposal.target})` }
  }
  if (replayRun.verdict !== 'improved') return { pass: false, reason: `replay-not-improved(${replayRun.verdict ?? 'missing'})` }
  const runs = Number(replayRun.runs ?? 0)
  if (!(runs >= 3)) return { pass: false, reason: `replay-too-few-runs(${runs})` }
  // A task card states how many runs the change needs. Running fewer and
  // citing the result as "improved" is weaker evidence wearing the same shape,
  // so it does not pass on its own; `--force` records it as a human override.
  if (replayRun.runsOverridden === true) {
    return {
      pass: false,
      reason: `run-weakened(${runs}/${replayRun.runsRequested ?? '?'} runs, card asked for more)`,
    }
  }
  const sigma = Number(replayRun.sigma ?? 0)
  if (!(sigma > 0)) return { pass: false, reason: 'replay-noise-floor-not-measured(sigma=0)' }
  const delta = Number.isFinite(replayRun.delta)
    ? replayRun.delta
    : Number(replayRun.candidate?.mean ?? 0) - Number(replayRun.baseline?.mean ?? 0)
  if (!(delta > cfg.SIGMA_MULTIPLIER * sigma)) {
    return {
      pass: false,
      reason: `below-noise-floor(delta=${delta.toFixed(4)}, ${cfg.SIGMA_MULTIPLIER}sigma=${(cfg.SIGMA_MULTIPLIER * sigma).toFixed(4)})`,
    }
  }
  return { pass: true, delta, sigma, runId: replayRun.id ?? null }
}

/**
 * Values that parse but cannot mean what the operator wrote.
 *
 * `resolveConfig` reports a file that does not parse; this reports a file that
 * parses into nonsense, e.g. `N_TASKS: 0` or `MIN_CONFIDENCE: "HIGH"`, which
 * silently fall back to the default and change behaviour with no signal.
 */
export function checkConfigValues(raw = {}) {
  const problems = []
  const bad = (key, why) => problems.push({ key, value: raw[key], problem: why })

  const atLeastOne = (key) => {
    if (!(key in raw)) return
    const value = Number(raw[key])
    if (!Number.isInteger(value) || value < 1) bad(key, 'must be an integer of at least 1')
  }
  for (const key of [
    'N_TASKS',
    'MAX_PROPOSALS_PER_BATCH',
    'MAX_SKILLS',
    'CONTEXT_TOKENS',
    'QUEUE_RETENTION_DAYS',
    'REPLAY_RETENTION_DAYS',
    'BATCH_RETENTION_DAYS',
    'REPORT_RETENTION_DAYS',
    'USAGE_RETENTION_DAYS',
    'AUTO_MERGE_ROLLBACK_DAYS',
  ]) {
    atLeastOne(key)
  }
  if ('VERSION_RETENTION' in raw) {
    const value = Number(raw.VERSION_RETENTION)
    if (!Number.isInteger(value) || value < 0) bad('VERSION_RETENTION', 'must be an integer of at least 0')
  }
  if ('MIN_CONFIDENCE' in raw && !(raw.MIN_CONFIDENCE in { low: 1, medium: 1, high: 1 })) {
    bad('MIN_CONFIDENCE', 'must be low, medium or high')
  }
  // Schedule times end up in a crontab or a launchd plist, where `25:99` is a
  // broken entry rather than a typo the tool can absorb. `schedule` prints them
  // verbatim, so they have to be validated here like any other enforced value.
  for (const key of ['DAILY_BATCH', 'WEEKLY_REPLAY']) {
    if (!(key in raw)) continue
    const value = String(raw[key] ?? '').trim()
    const time = /(?:^|\s)(\d{1,2}):(\d{2})$/.exec(value)
    const valid =
      time && Number(time[1]) >= 0 && Number(time[1]) <= 23 && Number(time[2]) >= 0 && Number(time[2]) <= 59
    if (!valid) bad(key, 'must be a time like 22:00 (optionally prefixed with a day, e.g. SUN 21:00)')
  }

  for (const key of ['SIGMA_MULTIPLIER', 'SKILL_DESC_BUDGET_PCT', 'BUDGET_RATIO']) {
    if (!(key in raw)) continue
    const value = Number(raw[key])
    if (!Number.isFinite(value) || value <= 0) bad(key, 'must be a positive number')
    else if (key === 'BUDGET_RATIO' && value > 1) bad(key, 'must be at most 1')
  }
  return problems
}

export function validateBudget(scopeUsage, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if ((scopeUsage.skills ?? 0) > cfg.MAX_SKILLS) {
    return { ok: false, reason: `skill-count-exceeds-max(${scopeUsage.skills}/${cfg.MAX_SKILLS})` }
  }
  if ((scopeUsage.descPct ?? 0) > cfg.SKILL_DESC_BUDGET_PCT) {
    return { ok: false, reason: `description-budget-exceeded(${scopeUsage.descPct}% > ${cfg.SKILL_DESC_BUDGET_PCT}%)` }
  }
  return { ok: true }
}
