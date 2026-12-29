/**
 * The read-only views: doctor, status and audit.
 *
 * The command implementations live in separate modules; this barrel keeps the
 * existing imports and public helper exports stable.
 */
export { cmdDoctor } from './inspect-doctor.js'
export { cmdStatus } from './inspect-status.js'
export { cmdAudit } from './inspect-audit.js'
export {
  KERNEL_PATH_WARNING, KERNEL_PATH_ADVICE, MAX_SKILL_BYTES, skillFileIssues,
  duplicateMemoryIds, PROBLEM_GROUPS, summarizeProblems, mergeConflictFiles,
  ignoreDrift, ignoredInGit,
} from './inspect-shared.js'
