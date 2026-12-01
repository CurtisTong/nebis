/**
 * Public surface of @nebis/cli.
 *
 * Deliberately small: a host that embeds the kernel needs `main` and the
 * adapter registry, and nothing else. Everything else is reachable through
 * the CLI, which keeps the API honest.
 */
export { main } from './cli.mjs'
export { allAdapters, inspectAll } from './adapters.mjs'
export { planWiring, planUnwiring, applyPlan } from './wire.mjs'
export { classify, passesGate } from './risk.mjs'
export { normalize, isLearnable, decideTrigger } from './record.mjs'
