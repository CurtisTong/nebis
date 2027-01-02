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
export { normalize, isLearnable, decideTrigger, recordToUnifiedEvent } from './record.js'
export {
  UNIFIED_EVENT_SCHEMA,
  EVENT_TIERS,
  EVENT_OUTCOMES,
  createEventId,
  normalizeUnifiedEvent,
  validateUnifiedEvent,
  classifyEventTier,
} from './event-protocol.js'
export type { UnifiedEvent, EventTier, EventOutcome } from './event-protocol.js'
export { readGuardEvents } from './pre-tool-guard.js'
export { applyTeamPolicy, loadTeam, mergeStrictTeamPolicy, resolveTeamMode } from './team.js'
export { createHybridRecallProvider, resolveRecallProvider } from './recall-hybrid.js'
export { computeContractHashes, verifyReplayContract } from './replay.js'
export { buildHealth, effectivenessPenalties } from './health.js'
export { OBSERVABILITY_SCHEMA, OBSERVABILITY_DIMENSIONS, buildObservabilitySnapshot } from './observability.js'
export type { HealthLevel, DimensionStatus, ObservabilitySnapshot, ObservabilityDimension } from './observability.js'
export { hydrateReplay, verificationStatusOf } from './proposal-validate.js'
export {
  SECURITY_PRESETS,
  DEFAULT_SECURITY_PRESET,
  getPresetDefinition,
  explainEffectivePolicy,
} from './policy-presets.js'
export { analyzeSkillDependencies } from './skill-deps.js'
export { parseSkillCapabilities, evaluateSkillCapabilities } from './skill-capabilities.js'
export {
  pinSkills,
  unpinSkill,
  verifySkillLock,
  listSkillLkgSnapshots,
  rollbackSkillToLkg,
  LKG_DIR_NAME,
} from './skill-lock.js'
export { buildForensicBundle, FORENSICS_BUNDLE_FORMAT } from './forensics.js'
export {
  buildAdmissionProvenance,
  signAdmissionProvenanceDsse,
  verifyAdmissionProvenanceDsse,
  verifyAdmissionProvenanceEnvelope,
  DSSE_PAYLOAD_TYPE,
} from './skill-admission.js'
export { POLICY_TARGETS, compilePolicies, detectEnforcementTier } from './policy-compiler.js'
export {
  planHostPolicyWiring,
  applyHostPolicyWiring,
  planHostPolicyUnwiring,
  applyHostPolicyUnwiring,
} from './host-policy-wire.js'
export {
  parseEvidenceInput,
  evaluateRuntimeEvidence,
  runtimeEventToUnifiedEvent,
  readRuntimeEvidenceChain,
  summarizeUnifiedEvents,
} from './runtime-evidence.js'
export { quarantineSkill, unquarantineSkill, readQuarantinedSkills } from './skill-quarantine.js'
export {
  LEDGER_CHECKPOINT_FORMAT,
  LEDGER_CHECKPOINT_SCHEMA,
  LedgerWriteError,
  appendLedgerRecord,
  createLedgerCheckpoint,
  reconcileLedgerWithStore,
  signLedgerCheckpoint,
  verifyLedgerCheckpoint,
  verifyLedgerIntegrity,
} from './ledger.js'
export type * from './types.js'
