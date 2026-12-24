/**
 * Public surface of @nebis/cli.
 *
 * Deliberately small: a host that embeds the kernel needs `main` and the
 * adapter registry, and nothing else. Everything else is reachable through
 * the CLI.
 */
export { main } from './cli.mjs'
export { allAdapters, inspectAll } from './adapters.mjs'
export { planWiring, planUnwiring, applyPlan } from './wire.mjs'
export { classify, passesGate } from './risk.mjs'
export { normalize, isLearnable, decideTrigger } from './record.mjs'
export { applyTeamPolicy, loadTeam, mergeStrictTeamPolicy, resolveTeamMode } from './team.mjs'
export { createHybridRecallProvider, resolveRecallProvider } from './recall-hybrid.mjs'
export { computeContractHashes, verifyReplayContract } from './replay.mjs'
export { buildHealth, effectivenessPenalties } from './health.mjs'
export { evaluateKnowledgeAB } from './experiment-ab.mjs'
export { verificationStatusOf } from './proposal-validate.mjs'
