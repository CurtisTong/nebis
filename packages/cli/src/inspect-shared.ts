/**
 * Defect helpers shared by doctor, status and audit.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AdapterCapabilities, AdapterInspection, HostCapabilityMatrix, HostDegradationRule, McpConfigSummary } from './adapters.js'
import { inspectAll, verificationBadge } from './adapters.js'
import { applyGc } from './gc.js'
import { chineseText } from './locale.js'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks } from './export.js'
import { isLearnable } from './record.js'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { loadTeam } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { MACHINE_LOCAL_ENTRIES, acquireStoreLock, batchAge, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, readBatch, readCounter, readMemory, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, retireMemory, rollbackMemoryProposal, summarizeBatch, writeSkill } from './store.js'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.js'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.js'
import { configErrors, configValueWarnings, mergedLiveState, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.js'
import type { LedgerIntegrityIssue } from './ledger.js'
import type { ResolvedConfig } from './scope.js'
import type { DroppedTurnRecord } from './store-memory.js'
import type { BatchRecord, BatchSummary } from './store.js'
import type { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import { MAX_SKILL_BYTES, skillFileIssues, type SkillFileIssue, type SkillFileProblem } from './skill-trust.js'
export { MAX_SKILL_BYTES, skillFileIssues }
export type { SkillFileIssue, SkillFileProblem }
import type { LoadedTeam, TeamProblem } from './team.js'
import type { ObservabilitySnapshot } from './observability.js'

/**
 * The "kernel is not on PATH" pair, printed by `doctor` and carried by `--json`.
 *
 * One definition, because the two views drifting apart is exactly what the text/
 * JSON agreement check exists to catch — and it did: the advice sentence was
 * text-only, which a suite run with a clean PATH exposed while `npm test` (npm
 * prepends `node_modules/.bin`, where the workspace bin lives) kept the branch
 * dormant and green.
 */
export const KERNEL_PATH_WARNING = 'nebis is not on PATH — hooks will fail silently'

export const KERNEL_PATH_ADVICE =
  'install it globally (`npm i -g @nebis/cli`) or re-wire with --command "<absolute path>"'


/**
 * Config files that exist but do not parse.
 *
 * `resolveConfig` skipped them so a typo cannot take down the whole CLI — but
 * skipping silently meant every threshold quietly fell back to its default and
 * nothing said so. A broken config is a state the operator has to know about.
 */
/**
 * Does this scope's memory.jsonl parse? Kept separate from the count so
 * `status` can report both without reading the file twice into the same call.
 */
/**
 * Merged memory rows sharing an id.
 *
 * Ids come from `Date.now().toString(36)` plus random, so a clash needs an
 * outside cause — a bad merge, a hand edit, a copied store. It matters because
 * amend and retire resolve an id to *one* claim and then act on the whole set:
 * amending one duplicate supersedes both, so a separate claim disappears without
 * ever being named. Reported rather than resolved, because the kernel cannot
 * know which row is the real one.
 */
export interface DuplicateMemoryId {
  scope: string
  id: string
  count: number
}

export function duplicateMemoryIds(cwd: string): DuplicateMemoryId[] {
  const found: DuplicateMemoryId[] = []
  for (const scope of ['project', 'user', 'builtin']) {
    const counts = new Map<string, number>()
    for (const entry of readMemory(scope, { cwd, onError: () => {} })) {
      if (!entry || entry.status !== 'merged' || typeof entry.id !== 'string' || entry.id === '') continue
      counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1)
    }
    for (const [id, count] of counts) {
      if (count > 1) found.push({ scope, id, count })
    }
  }
  return found
}

/**
 * One verdict for `doctor`, used by both the text and the JSON view.
 *
 * With several problems the warnings sit below two tables and a page of adapter
 * notes, so "is anything wrong?" needed a scroll; and a summary that only exists
 * in one view drifts from the other.
 */
export const PROBLEM_GROUPS = [
  ['kernelNotOnPath', 'kernel not on PATH'],
  // `pluginNotInstalled` is deliberately NOT counted here. It means "a known
  // adapter whose package is not installed on this machine", which is a capability
  // the machine does not have rather than a fault in the setup — and on a fresh
  // install it made every verdict read `problems: 2`, a constant offset that
  // teaches the reader to ignore the number. It is reported as availability in the
  // header instead, and stays in `defects` for anything that wants the list.
  ['configuredNeverTriggered', 'adapter with no records in the window'],
  ['mcpConfigInvalid', 'invalid MCP config'],
  ['unusableSkills', 'unusable skill'],
  // The entries carry `count`, which `summarizeProblems` sums — so the label
  // names the unit: two rows sharing one id shows as 2, not as one duplicate.
  ['duplicateMemoryIds', 'memory row sharing an id'],
  ['unreadableMemory', 'unreadable memory file'],
  // A dropped turn means the loop missed an observation it was handed.
  ['droppedTurns', 'dropped turn'],
  ['unrollbackable', 'merge that cannot be rolled back'],
  ['vanishedMerges', 'merged change whose result is gone'],
  ['blockedPending', 'pending proposal that can no longer apply'],
  ['unparsableConfig', 'unparsable config'],
  ['invalidConfigValues', 'invalid config value'],
  ['unreadableProposals', 'unreadable proposal'],
  ['mergeConflicts', 'file with a merge conflict'],
  ['gitignoreIneffective', 'machine-local path that git would still commit'],
  ['expiredClaims', 'expired memory claim still merged'],
  ['teamKnowledge', 'team knowledge problem'],
  ['danglingTeamLinks', 'team link that points at nothing'],
  ['mandatoryTeamOverrides', 'project skill shadowed by a mandatory team skill'],
  ['unreadableBatch', 'unreadable batch file'],
  ['pendingTransactions', 'unfinished or corrupted store transaction journal'],
  ['incompleteLedgers', 'ledger with an incomplete final line'],
  ['ledgerIntegrity', 'ledger hash-chain mismatch'],
  ['ledgerReconciliation', 'ledger reconciliation mismatch'],
  ['emptyBatches', 'empty reflection batch'],
  ['pendingInOtherScopes', 'pending proposal in another scope'],
  ['pendingMissingReplay', 'pending without its replay run'],
  ['staleExports', 'stale export artifact'],
] as const

export type ProblemKey = typeof PROBLEM_GROUPS[number][0]

export interface ProblemGroup {
  key: ProblemKey
  label: string
  count: number
}

export interface ProblemSummary {
  total: number
  groups: ProblemGroup[]
}

export function summarizeProblems(defects: unknown): ProblemSummary {
  const groups = PROBLEM_GROUPS.map(([key, label]): ProblemGroup => {
    const value = (defects as Record<string, unknown> | null | undefined)?.[key]
    if (!Array.isArray(value)) return { key, label, count: 0 }
    const entries: unknown[] = value
    // Some entries carry a count of their own (`pendingInOtherScopes` is one
    // entry per scope). Counting entries would say "1" for a scope holding five
    // proposals, which is the number the reader is deciding about.
    const counted = entries.every((entry) => entry && typeof (entry as { count?: unknown }).count === 'number')
    return {
      key,
      label,
      count: counted ? entries.reduce((sum: number, entry) => sum + (entry as { count: number }).count, 0) : entries.length,
    }
  }).filter((group) => group.count > 0)
  return { total: groups.reduce((sum, group) => sum + group.count, 0), groups }
}

/**
 * Store files with an unresolved git merge in them.
 *
 * A conflict is not corruption the kernel can repair: two people changed the
 * same line, and only a human knows which side is right. What the kernel can do
 * is refuse to pretend it read the file, and name the conflict before the reader
 * meets `Unexpected token '<'` in five different commands. Machine-local files
 * (queue, proposals, runs) are skipped: they are gitignored, so a conflict there
 * means a hand edit, and the unreadable-file warnings already carry the message.
 */
export interface MergeConflict {
  scope: string
  file: string
  line: number
}

export function mergeConflictFiles(cwd: string): MergeConflict[] {
  const found: MergeConflict[] = []
  const inspect = (scope: string, file: string, options: { skipFenced?: boolean } | undefined = undefined) => {
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return
    }
    const line = conflictMarker(text, options)
    if (line > 0) found.push({ scope, file, line })
  }
  for (const scope of ['project', 'user']) {
    const paths = layout(scope, { cwd })
    for (const file of [paths.config, paths.memory, paths.counter, paths.batch]) inspect(scope, file)
    // A skill body is the one place a marker can hide inside a fenced example of
    // a conflict, so fences are skipped there and only there.
    for (const name of listSkills(scope, { cwd })) {
      inspect(scope, path.join(skillDir(scope, name, { cwd }), 'SKILL.md'), { skipFenced: true })
    }
    if (exists(paths.replayTasks)) {
      for (const name of fs.readdirSync(paths.replayTasks)) {
        if (name.endsWith('.json')) inspect(scope, path.join(paths.replayTasks, name))
      }
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file))
}

/**
 * Machine-local entries a project store's .gitignore does not carry.
 *
 * `init` adds them, and this is the check that says a store created by an older
 * version still needs it. A missing entry is not fatal on its own; it becomes a
 * committed counter or queue the first time someone runs `git add -A`.
 */
export interface IgnoreDrift {
  file: string
  missing: string[]
}

export function ignoreDrift(cwd: string): IgnoreDrift {
  const file = path.join(layout('project', { cwd }).root, '.gitignore')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    // A store whose file is gone predates the rule or had it removed; both are
    // drift, and reporting every entry is the honest answer.
  }
  const lines = new Set(text.split('\n').map((line) => line.trim()))
  return { file, missing: MACHINE_LOCAL_ENTRIES.filter((entry) => !lines.has(entry)) }
}

/**
 * Machine-local files a real git repository would still commit.
 *
 * The `.nebis/.gitignore` can be right on paper and wrong in effect: a later
 * negation rule, a repository-level `.gitignore`, or a file that was force-added
 * before the rule existed all leave `queue/` and `counter.json` committable. The
 * consequence is exactly the multi-person failure the audit named — two people
 * whose counters and append-only logs fight on every merge — so it is worth
 * checking with git itself rather than trusting that the file exists.
 *
 * Silent when the store is not inside a git work tree, or when git is not
 * available: there is nothing to be wrong about there.
 */
export function ignoredInGit(storeRoot: string): string[] {
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: storeRoot,
    encoding: 'utf8',
    timeout: 2000,
  })
  if (result.status !== 0 || String(result.stdout ?? '').trim() !== 'true') return []
  const leaked: string[] = []
  for (const entry of MACHINE_LOCAL_ENTRIES) {
    const check = spawnSync('git', ['check-ignore', '--quiet', path.join('.nebis', entry)], {
      cwd: storeRoot,
      encoding: 'utf8',
      timeout: 2000,
    })
    // 0 = ignored, 1 = not ignored, anything else (no git, no repo) = unknown.
    if (check.status === 1) leaked.push(entry)
  }
  return leaked
}

/* ------------------------------------------------------- shared view types */

/** A single actionable diagnosis, shared by `doctor --json` and both text views. */
export interface Diagnosis {
  code: string
  severity: string
  reason: string
  impact: string
  remediation: string
  nextCommand: string | null
  expectedExitCode: number | null
  guide?: string
}

export interface DiagnosticTarget {
  kind: 'adapter' | 'defect'
  id?: string
  key?: string
  index?: number
  scope?: string
  file?: string
  value?: string
}

export interface DiagnosticEntry extends Diagnosis {
  source: 'adapter' | 'defect'
  adapterId?: string
  key?: string
  target: DiagnosticTarget
}

export type { AdapterInspection, HostCapabilityMatrix, HostDegradationRule } from './adapters.js'
export type AdapterMcpEntry = McpConfigSummary['entries'][number]

export interface DoctorAdapterRow extends AdapterInspection {
  capabilities: AdapterCapabilities
  capabilityMatrix: HostCapabilityMatrix | null
  degradation: HostDegradationRule[]
  recorded: number
  lastSeen: string | null
  verdict: string
  note?: string
  diagnosis?: Diagnosis
  [key: string]: unknown
}

export type { LoadedTeam, TeamProblem } from './team.js'

export interface SkillDescriptionBudget {
  skills: number
  skillsByScope: Record<string, number>
  descChars: number
  descPct: number
  contextTokens: number
}

export interface DoctorBudget extends SkillDescriptionBudget {
  descBudgetPct: number
  descOver: boolean
  memoryTokens: number
  memoryRatio: number
  memoryBudgetRatio: number
  memoryOver: boolean
  memoryCapRatio: number
  memoryBudgetReachable: boolean
  memoryRendered: number
  memoryDropped: number
}

export interface SkillTrustView {
  schema: number
  ok: boolean
  generatedAt: string
  team: ReturnType<typeof diagnoseTeamSkills> | null
  local: ReturnType<typeof diagnoseLocalSkills>
}

export type { BatchRecord, BatchSummary } from './store.js'

export interface KernelPathDefect {
  path: null
  warning: string
  advice: string
}

export interface McpConfigDefect {
  id: string
  scope: string
  file: string
  reason: string
  advice?: string
}

export interface OtherScopePendingDefect {
  scope: string
  count: number
}

export interface MissingReplayDefect {
  id: string
  runId: string
}

export interface UnreadableFileDefect {
  scope?: string
  file: string
  message: string
  bucket?: string
  detail?: string
}

export interface ExpiredClaimDefect {
  scope: string
  id: string | null
  claim: string
  validUntil: string | null
}

export interface ScheduledClaimDefect {
  scope: string
  id: string | null
  validFrom: string | null
}

export interface DanglingTeamLink {
  skill: string
  dest: string
}

export interface MandatoryOverrideDefect {
  skill: string
  reason: string
}

export interface IgnoreDriftDefect {
  file: string
  missing: string[]
  note: string
}

export interface PendingTransactionDefect {
  scope: string
  file: string
  txState: string
  status: string
  txId: string | null
  proposalId: string | null
  errorCode: string
  detail: string
  advice: string
}

export interface ConfigErrorDefect {
  scope: string
  file: string
  error: unknown
}

export interface ConfigValueDefect {
  scope: string
  file: string
  key: string
  value: unknown
  problem: string
}

export interface ClosedBatchDefect {
  id: unknown
  records: number
  closedAt: unknown
  produced: number | null
  source: string
}

export interface IncompleteLedgerDefect {
  scope: string
  file: string
  tailBytes: number
  tailStart: number
  parseable: boolean
  sha256: string | null
  errorCode: string
  detail: string
  advice: string
}

export interface LedgerIntegrityDefect {
  scope: string
  file: string
  errorCode: string
  detail: string
  issues: LedgerIntegrityIssue[]
  advice: string
}

export interface UnrollbackableDefect {
  id: string
  target: string
  beforeHash: string
  reason: string
  detail?: string | null
}

export interface BlockedPendingDefect {
  id: string
  target: string
}

export interface VanishedMergeDefect {
  id: string
  kind: 'skill' | 'memory'
  target: string
  expected: string | null
}

export interface DoctorDefects {
  incompleteLedgers: IncompleteLedgerDefect[]
  ledgerIntegrity: LedgerIntegrityDefect[]
  kernelNotOnPath: KernelPathDefect[]
  pluginNotInstalled: string[]
  configuredNeverTriggered: string[]
  mcpConfigInvalid: McpConfigDefect[]
  pendingInOtherScopes: OtherScopePendingDefect[]
  pendingMissingReplay: MissingReplayDefect[]
  unreadableProposals: UnreadableFileDefect[]
  mergeConflicts: MergeConflict[]
  gitignoreIneffective: string[]
  expiredClaims: ExpiredClaimDefect[]
  scheduledClaims: ScheduledClaimDefect[]
  teamKnowledge: TeamProblem[]
  danglingTeamLinks: DanglingTeamLink[]
  mandatoryTeamOverrides: MandatoryOverrideDefect[]
  ignoreDrift: IgnoreDriftDefect[]
  unreadableBatch: UnreadableFileDefect[]
  pendingTransactions: PendingTransactionDefect[]
  unparsableConfig: ConfigErrorDefect[]
  invalidConfigValues: ConfigValueDefect[]
  emptyBatches: ClosedBatchDefect[]
  emptyStreak: number
  unusableSkills: SkillFileIssue[]
  duplicateMemoryIds: DuplicateMemoryId[]
  unreadableMemory: UnreadableFileDefect[]
  droppedTurns: DroppedTurnRecord[]
  unrollbackable: UnrollbackableDefect[]
  blockedPending: BlockedPendingDefect[]
  vanishedMerges: VanishedMergeDefect[]
  staleExports: Array<Record<string, unknown>>
  reflectionDue: boolean
  [key: string]: unknown
}

export interface DoctorTextEnInput {
  kernelOnPath: string | null
  rows: DoctorAdapterRow[]
  pluginMissing: DoctorAdapterRow[]
  neverTriggered: DoctorAdapterRow[]
  inUseUnverified: DoctorAdapterRow[]
  team: LoadedTeam
  teamProblems: TeamProblem[]
  danglingTeam: DanglingTeamLink[]
  mandatoryTeamOverrides: MandatoryOverrideDefect[]
  problemSummary: ProblemSummary
  budget: DoctorBudget
  config: ResolvedConfig
  mergedMemory: number
  batch: BatchRecord | null
  batchProblems: UnreadableFileDefect[]
  defects: DoctorDefects
  dropsByReason: Record<string, number>
  skillTrust: SkillTrustView | null
  staleExports?: Record<string, unknown> | null
  diagnostics?: DiagnosticEntry[]
  observability?: ObservabilitySnapshot | null
}

export interface DoctorTextZhInput {
  kernelOnPath: string | null
  rows: DoctorAdapterRow[]
  budget: DoctorBudget
  defects: DoctorDefects
  problemSummary: ProblemSummary
  team: LoadedTeam
  batch: BatchRecord | null
  skillTrust: SkillTrustView | null
  diagnostics?: DiagnosticEntry[]
  observability?: ObservabilitySnapshot | null
}
