/**
 * Public surface of @nebis/cli.
 *
 * Deliberately small: a host that embeds the kernel needs `main` and the
 * adapter registry, and nothing else. Everything else is reachable through
 * the CLI.
 */
export { main } from './cli.js'
export { allAdapters, inspectAll } from './adapters.js'
export { planWiring, planUnwiring, applyPlan } from './wire.js'
export { classify, passesGate } from './risk.js'
export { normalize, isLearnable, decideTrigger } from './record.js'
export { applyTeamPolicy, loadTeam, mergeStrictTeamPolicy, resolveTeamMode } from './team.js'
export { createHybridRecallProvider, resolveRecallProvider } from './recall-hybrid.js'
export { computeContractHashes, verifyReplayContract } from './replay.js'
export { buildHealth, effectivenessPenalties } from './health.js'
export { verificationStatusOf } from './proposal-validate.js'
export type * from './types.js'
