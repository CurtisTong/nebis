/**
 * Public facade for publishing accepted knowledge to the hosted team brain.
 *
 * Re-exports the split publishing submodules while keeping the module graph
 * strictly acyclic (`publish.mjs` -> `publish-command.mjs` -> `publish-core.mjs`).
 */

export { bodyHashOf, isAutoMergedProposal, knowledgeText, renderBody, titleOf } from './publish-render.mjs'
export { eligibilityOf, localPathIn, readPolicy, replayEvidenceOf } from './publish-gates.mjs'
export {
  STATES,
  exitCodeFor,
  jobFile,
  jobIntegrity,
  listJobs,
  planItem,
  preflight,
  projectIdentity,
  readGitHead,
  readJob,
  saveJob,
} from './publish-plan.mjs'
export { SCHEMA, isPersonalScopeReason, publishItem, withPublishLock } from './publish-core.mjs'
export { cmdProvider, cmdPublish } from './publish-command.mjs'
