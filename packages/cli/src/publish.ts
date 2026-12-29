/**
 * Public facade for publishing accepted knowledge to the hosted team brain.
 *
 * Re-exports the split publishing submodules while keeping the module graph
 * strictly acyclic (`publish.mjs` -> `publish-command.mjs` -> `publish-core.mjs`).
 */

export { bodyHashOf, isAutoMergedProposal, knowledgeText, renderBody, titleOf } from './publish-render.js'
export { eligibilityOf, localPathIn, readPolicy, replayEvidenceOf } from './publish-gates.js'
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
} from './publish-plan.js'
export { SCHEMA, isPersonalScopeReason, publishItem, withPublishLock } from './publish-core.js'
export { cmdProvider, cmdPublish } from './publish-command.js'
