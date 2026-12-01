/**
 * Risk rules are mechanical and non-negotiable.
 *
 * They live in code (and in skills/nebis/references/risk-rules.md) precisely
 * so that no agent can talk itself into a looser rule. Any proposal that
 * touches this file, the thresholds, or the budget is rejected on sight.
 */

export const DEFAULTS = {
  N_TASKS: 5,
  DAILY_BATCH: '22:00',
  WEEKLY_REPLAY: 'SUN 21:00',
  MAX_PROPOSALS_PER_BATCH: 3,
  AUTO_MERGE_ROLLBACK_DAYS: 7,
  MIN_CONFIDENCE: 'medium',
  MAX_SKILLS: 15,
  SKILL_DESC_BUDGET_PCT: 1,
  BUDGET_RATIO: 0.1,
  SIGMA_MULTIPLIER: 2.0,
}

const RISK_TABLE = [
  { match: (p) => p.scope === 'memory' && p.action === 'add', risk: 'low' },
  { match: (p) => p.scope === 'memory' && p.action !== 'add', risk: 'high' },
  { match: (p) => p.scope === 'skill' && p.action === 'add', risk: 'low' },
  { match: (p) => p.scope === 'skill' && p.action !== 'add', risk: 'high' },
  { match: (p) => p.scope === 'preset', risk: 'high' },
]

const PROTECTED_PATHS = [
  'risk-rules.md',
  'config.json',
  'builtin/defaults.json',
  'src/risk.mjs',
  'cordis.patch.yml',
  '/.dsh/profiles/',
]

export class RiskError extends Error {}

/** Mechanical classification. Order matters: high beats low. */
export function classify(proposal, config = {}) {
  const cfg = { ...DEFAULTS, ...config }

  if (touchesProtected(proposal)) {
    throw new RiskError('rule-tampering: proposals may not modify risk rules, thresholds or budgets')
  }

  const row = RISK_TABLE.find((r) => r.match(proposal))
  let risk = row ? row.risk : 'high'

  const escalate = []
  const confidenceRank = { low: 0, medium: 1, high: 2 }
  if (confidenceRank[proposal.confidence ?? 'low'] < confidenceRank[cfg.MIN_CONFIDENCE]) {
    escalate.push('confidence-below-threshold')
  }
  // Replay only carries meaning for skill bodies. A memory entry is additive
  // and individually reversible, so it is not held to the same bar.
  if (proposal.scope === 'skill') {
    const verdict = proposal.replay?.verdict
    if (!verdict || verdict === 'not_run' || verdict === 'tie' || verdict === 'regressed') {
      escalate.push(`replay-${verdict ?? 'missing'}`)
    }
  }
  if (escalate.length > 0) risk = 'high'

  return { risk, escalate }
}

export function touchesProtected(proposal) {
  const haystack = [proposal.target, proposal.patch?.before, proposal.patch?.after]
    .filter(Boolean)
    .join('\n')
  return PROTECTED_PATHS.some((p) => haystack.includes(p))
}

/** Adoption gate: gain must clear the measured noise floor. */
export function passesGate(proposal, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if (proposal.scope === 'memory' && proposal.action === 'add') {
    return { pass: true, reason: 'memory-add-is-additive-and-reversible' }
  }
  const r = proposal.replay
  if (!r || r.verdict !== 'improved') return { pass: false, reason: 'replay-not-improved' }
  const sigma = Number(r.sigma ?? 0)
  const delta = Number(r.candidate ?? 0) - Number(r.baseline ?? 0)
  if (!(delta > cfg.SIGMA_MULTIPLIER * sigma)) {
    return { pass: false, reason: `below-noise-floor(delta=${delta.toFixed(4)}, ${cfg.SIGMA_MULTIPLIER}sigma=${(cfg.SIGMA_MULTIPLIER * sigma).toFixed(4)})` }
  }
  return { pass: true, delta, sigma }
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
