/**
 * Defect helpers shared by doctor, status and audit.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
 * Skills the kernel should not hand to an agent.
 *
 * The proposal path caps a body at 256 KiB; a skill that predates that cap (or
 * was written by hand) can still be enormous or not even be text. Neither is a
 * skill an agent can use, and both are invisible from `skills`, which only
 * lists names.
 */
export const MAX_SKILL_BYTES = 256 * 1024


export function skillFileIssues(cwd: any, { home }: any = {}) {
  const issues: any[] = []
  const opts = home === undefined ? { cwd } : { cwd, home }
  for (const scope of ['project', 'user', 'builtin']) {
    // A directory with no SKILL.md is not a skill, but leaving it unreported
    // means a hand-created one (or an interrupted write) is invisible.
    for (const name of orphanSkillDirs(scope, opts)) {
      issues.push({ scope, name, bytes: 0, problem: 'no-skill-md', detail: 'no SKILL.md in this directory' })
    }
    for (const name of listSkills(scope, opts)) {
      const file = path.join(skillDir(scope, name, opts), 'SKILL.md')
      let bytes: any
      try {
        bytes = fs.readFileSync(file)
      } catch {
        continue
      }
      // `detail` is the sentence the text view prints, carried in the JSON so the
      // machine-readable view says the same thing instead of only encoding it in
      // `problem: "not-utf8"`.
      const entry = { scope, name, bytes: bytes.length }
      // One problem per skill: a 300 KiB non-UTF-8 body is reported by its size
      // and encoding, not three times over. The listing prints one line each.
      if (bytes.length > MAX_SKILL_BYTES) {
        issues.push({ ...entry, problem: 'oversized', detail: `${bytes.length} bytes (limit ${MAX_SKILL_BYTES})` })
        continue
      }
      let decoded = null
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        decoded = null
      }
      if (decoded === null) {
        issues.push({ ...entry, problem: 'not-utf8', detail: 'not valid UTF-8' })
        continue
      }
      // A conflict is one problem with a file and a line number, reported by
      // `defects.mergeConflicts`; listing the same merge here as an unusable
      // skill too would count one file twice and hide which is the cause.
      if (conflictMarker(decoded, { skipFenced: true }) > 0) continue

      // A SKILL.md that loads as text but has no usable frontmatter is just as
      // unusable to the agent as one that is not UTF-8 — and it used to pass here
      // and then be *exported*, so `.agents/skills/<name>` pointed at a skill no
      // host would load. `assertSkillFrontmatter` guards every write; this is the
      // read-side check for a file that got in another way (hand-written, copied,
      // or written before the rule existed).
      try {
        assertSkillFrontmatter(decoded, { expectedName: name, label: `${name} SKILL.md` })
      } catch (err: any) {
        // Only a validation refusal is a content problem. A `ReferenceError` here
        // once got recorded as `bad-frontmatter` for every skill in the store,
        // because the import was missing and the catch was wide.
        if (!(err instanceof ValidationError)) throw err
        issues.push({ ...entry, problem: 'bad-frontmatter', detail: err.message })
      }
    }
  }
  return issues
}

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
export function duplicateMemoryIds(cwd: any) {
  const found: any[] = []
  for (const scope of ['project', 'user', 'builtin']) {
    const counts = new Map()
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
  ['emptyBatches', 'empty reflection batch'],
  ['pendingInOtherScopes', 'pending proposal in another scope'],
  ['pendingMissingReplay', 'pending without its replay run'],
]


export function summarizeProblems(defects: any) {
  const groups = PROBLEM_GROUPS.map(([key, label]: any) => {
    const value = defects?.[key]
    if (!Array.isArray(value)) return { key, label, count: 0 }
    // Some entries carry a count of their own (`pendingInOtherScopes` is one
    // entry per scope). Counting entries would say "1" for a scope holding five
    // proposals, which is the number the reader is deciding about.
    const counted = value.every((entry: any) => entry && typeof entry.count === 'number')
    return {
      key,
      label,
      count: counted ? value.reduce((sum: any, entry: any) => sum + entry.count, 0) : value.length,
    }
  }).filter((group: any) => group.count > 0)
  return { total: groups.reduce((sum: any, group: any) => sum + group.count, 0), groups }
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
export function mergeConflictFiles(cwd: any) {
  const found: any[] = []
  const inspect = (scope: any, file: any, options: any = undefined) => {
    let text: any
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
  return found.sort((a: any, b: any) => a.file.localeCompare(b.file))
}

/**
 * Machine-local entries a project store's .gitignore does not carry.
 *
 * `init` adds them, and this is the check that says a store created by an older
 * version still needs it. A missing entry is not fatal on its own; it becomes a
 * committed counter or queue the first time someone runs `git add -A`.
 */
export function ignoreDrift(cwd: any) {
  const file = path.join(layout('project', { cwd }).root, '.gitignore')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    // A store whose file is gone predates the rule or had it removed; both are
    // drift, and reporting every entry is the honest answer.
  }
  const lines = new Set(text.split('\n').map((line: any) => line.trim()))
  return { file, missing: MACHINE_LOCAL_ENTRIES.filter((entry: any) => !lines.has(entry)) }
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
export function ignoredInGit(storeRoot: any) {
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: storeRoot,
    encoding: 'utf8',
    timeout: 2000,
  })
  if (result.status !== 0 || String(result.stdout ?? '').trim() !== 'true') return []
  const leaked: any[] = []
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

