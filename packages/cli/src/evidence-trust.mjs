/**
 * Evidence trust tiers for review surfaces.
 *
 * The admission gate historically asks one question — was this signal observed
 * in a real session — so four different kinds of support were printed as the
 * same "observed" label. Their strength is not the same: a model asserting a
 * correction it made, a host hook parsing native events, a human explicitly
 * confirming an outcome, and an independent replay measurement answer
 * different questions.
 *
 * This module only classifies evidence for display and downstream policy
 * input. It does not change default acceptance semantics: existing gates con-
 * tinue to read the same observed-session contracts.
 */
export const EVIDENCE_TIERS = Object.freeze([
  'unseen',
  'agent-claim',
  'host-hook',
  'user-confirmed',
  'replay-measured',
])

export const EVIDENCE_TIER_RANK = Object.freeze({
  unseen: 0,
  'agent-claim': 1,
  'host-hook': 2,
  'user-confirmed': 3,
  'replay-measured': 4,
})

export function classifyEvidenceTier({
  layers = {},
  observed = 0,
  replayVerified = false,
  userConfirmed = false,
} = {}) {
  if (replayVerified) return 'replay-measured'
  const native = Number(layers['native-hook'] ?? 0)
  const plugin = Number(layers.plugin ?? 0)
  const human = Number(layers.human ?? 0)
  const agent = Number(layers.agent ?? 0)
  const total = Number(observed) || native + plugin + human + agent
  if (userConfirmed || human > 0) return 'user-confirmed'
  if (native > 0 || plugin > 0) return 'host-hook'
  if (agent > 0 || total > 0) return 'agent-claim'
  return 'unseen'
}

export function summarizeEvidenceTrust(entries = [], { replayVerified = false } = {}) {
  const counts = {}
  for (const tier of EVIDENCE_TIERS) counts[tier] = 0
  for (const entry of entries) {
    const tier = EVIDENCE_TIERS.includes(entry?.tier) ? entry.tier : 'unseen'
    counts[tier] += 1
  }
  let highest = 'unseen'
  for (const tier of EVIDENCE_TIERS) {
    if ((counts[tier] ?? 0) > 0 && (EVIDENCE_TIER_RANK[tier] ?? 0) > (EVIDENCE_TIER_RANK[highest] ?? 0)) {
      highest = tier
    }
  }
  if (replayVerified && (EVIDENCE_TIER_RANK['replay-measured'] ?? 0) > (EVIDENCE_TIER_RANK[highest] ?? 0)) {
    highest = 'replay-measured'
  }
  return {
    schema: 1,
    highest,
    counts,
    replayVerified: Boolean(replayVerified),
  }
}
