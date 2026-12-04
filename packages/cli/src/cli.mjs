import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

import { VERIFICATION, allAdapters, getAdapter, inspectAll, verificationBadge } from './adapters.mjs'
import { applyPlan, formatPlan, planUnwiring, planWiring } from './wire.mjs'
import { translateHook } from './hook.mjs'
import { ReplayError, replayTaskHash, resolveExecutor, runReplay, validateReplayTask } from './replay.mjs'
import { applyGc, planGc } from './gc.mjs'
import {
  INDEX_SKILL,
  MEMORY_SKILL,
  applyExport,
  generateIndexSkill,
  tierOf,
  formatExportPlan,
  MAX_CLAIM_CHARS,
  MAX_MEMORY_ENTRIES,
  generateMemorySkill,
  memorySkillText,
  planExport,
  selectTargets,
  targetRoot,
  teamDanglingLinks,
} from './export.mjs'
import { RecordError, decideTrigger, isLearnable, normalize, summarize } from './record.mjs'
import { activeMemory, confidenceOf, dayOf, lifecycleOf, lifecycleSummary } from './lifecycle.mjs'
import { RiskError, checkConfigValues, classify, parseSchedule, passesGate, touchesProtected } from './risk.mjs'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder, shouldPromote } from './scope.mjs'
import { loadTeam } from './team.mjs'
import {
  ValidationError,
  assertProposalId,
  assertProposalShape,
  assertProposalSkillName,
  assertSkillFrontmatter,
  assertSkillName,
  assertVersionHash,
} from './validate.mjs'
import {
  MACHINE_LOCAL_ENTRIES,
  acquireStoreLock,
  amendMemory,
  appendMemory,
  appendUsage,
  appendQueue,
  bumpCounter,
  closeBatch,
  initScope,
  layout,
  listProposals,
  listSkills,
  moveProposal,
  orphanSkillDirs,
  findSkillWrite,
  foreignVersionFiles,
  memoryHash,
  recordDroppedTurn,
  droppedTurns,
  readBatch,
  readCounter,
  readMemory,
  readQueue,
  readSkill,
  readQueueRows,
  readQueueSince,
  skillDir,
  showVersion,
  readReplayRun,
  readReplayTask,
  readUsage,
  listReplayRuns,
  listReplayTasks,
  resetCounter,
  restoreSkill,
  retireMemory,
  rollbackMemoryProposal,
  skillVersions,
  removeSkill,
  writeBatch,
  withStoreLock,
  writeProposal,
  writeReplayRun,
  writeSkill,
} from './store.mjs'
import { appendJsonl, conflictMarker, exists, nowIso, oneLine, sha256, today, readJson, readJsonl, resolveOnPath } from './util.mjs'

const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// One number, checked against the shipped schema by a test: a report that
// announces a version the schema does not describe is worse than unversioned.
const ANALYTICS_FORMAT = 'nebis.analytics'
const ANALYTICS_FORMAT_VERSION = 1
const KERNEL_PKG = readJson(path.join(KERNEL_ROOT, 'package.json'), {})
const VERSION = KERNEL_PKG.version ?? '0.0.0'

/**
 * The "kernel is not on PATH" pair, printed by `doctor` and carried by `--json`.
 *
 * One definition, because the two views drifting apart is exactly what the text/
 * JSON agreement check exists to catch — and it did: the advice sentence was
 * text-only, which a suite run with a clean PATH exposed while `npm test` (npm
 * prepends `node_modules/.bin`, where the workspace bin lives) kept the branch
 * dormant and green.
 */
const KERNEL_PATH_WARNING = 'nebis is not on PATH — hooks will fail silently'
const KERNEL_PATH_ADVICE =
  'install it globally (`npm i -g @nebis/cli`) or re-wire with --command "<absolute path>"'

const HELP = `nebis ${VERSION}: a self-iterating loop for AI coding agents

Usage: nebis <command> [options]

  init                    create the store for a scope (default: project)
  hook --tool <id>        translate a native tool hook payload from stdin, queue it
  record                  read a normalized record on stdin, queue it, decide trigger
  reflect                 show the durable reflection batch (creates one if due)
  reflect --done          mark the open batch consumed
  reflect --cancel        discard the open batch
  propose --file <path>   file a proposal written from a reflection batch
  replay                  list replay tasks and recorded runs
  replay run <task>       execute baseline/candidate runs and record a run
  replay show <run>       show a recorded run
  status                  show resolved scopes, config and counter
  doctor                  check every adapter's real activation state
  adapters                list adapters and their capability tier
  adapters --apply        show what hook wiring would change (dry run)
  adapters --apply --write  write the hook entries (leaves a .bak backup)
  adapters --uninstall    remove the hook entries again
  export                  show what skill export would change (dry run)
  export --write          symlink store skills into tool dirs + generate nebis-memory
  export --uninstall      remove the exported symlinks again
  gc                      plan history retention (dry run)
  gc --write              remove old queue/versions/replay/batches/reports
  schedule                print the external daily/weekly/audit scheduler plan
  schedule --emit cron    print a crontab block to stdout (never installs it)
  usage [skill|memory|proposal] <name>  record that a merged item was read
  audit                   report merged items older than the T+7 window without usage
  analytics               what the loop produced: records, batches, proposals, skill reads, replay
  promote --projects <a,b>  promote claims seen in >=2 project stores to user scope
  proposal list           pending, merged, rejected and rolled-back proposals
  proposal show <id>      show one proposal for review
  proposal accept <id>    apply a pending proposal (low risk only, gate enforced)
  proposal reject <id>    reject with a reason
  proposal rollback <id>  roll back an applied proposal
  skills                  list skills across scopes
  versions <skill>        list stored versions of a skill
  versions <skill> --restore <hash>  restore a stored version
  versions <skill> --show <hash>     print a stored version's body (read-only)

Options:
  --scope <project|user>  which state root to act on
  --apply                 with adapters: plan hook wiring
  --write                 with --apply: actually write (default is dry run)
  --uninstall             remove the nebis hook entries instead of adding them
  --command <cmd>         override the hook command (default: nebis hook --tool ...);
                          taken verbatim, so a path with spaces must be quoted
  --tool <id>             adapter id (claude-code, codex, cursor, zcode, opencode, deepseek-harness)
  --source <id>           with record: native-hook, plugin or agent (default: agent)
  --all                   with export: every known skill target, not just detected ones
  --runs <n>              with replay run: executions per variant (3..10, default 3)
  --restore <hash>        with versions: restore a 12-char version hash
  --show <hash>           with versions: print a stored version's body without applying it
  --projects <a,b>        with promote: comma-separated project roots
  --session <id>          with usage: session id to attach
  --days <n>              with analytics: window in days (default: USAGE_RETENTION_DAYS)
  --schema                with analytics: print the report's JSON Schema and exit
  --projects <a,b>        with analytics: also report claims seen in two or more of these stores
  --emit <cron|launchd>   with schedule: print a unit to stdout (never installs it)
  --job <reflect|replay|audit>  with schedule --emit: which job the unit runs
  --done                  with reflect: close the open batch as consumed
  --cancel                with reflect: discard the open batch
  --file <path>           with propose: the proposal JSON the agent wrote
  --force                 override risk and the replay gate (never a hash fence or rule-tampering)
  --reason <text>         with proposal reject/rollback and audit --rollback: recorded on the record
  --rollback              with audit: roll back the items it reports stale
  --json                  machine-readable output
  -h, --help
  -v, --version
`

/**
 * Whether `--json` was requested. Set once, right after parsing, so `die` can
 * honour it without 86 call sites passing the flag down.
 */
let jsonRequested = false

/**
 * Report a refusal and exit.
 *
 * The human line always goes to stderr. When `--json` was asked for, the failure
 * is *also* a document on stdout — a script that asked for machine-readable
 * output should not have to parse a prose line out of stderr to find out what
 * went wrong:
 *
 *     {"error": "no proposal p-… in project scope; it is pending in user …", "code": 2}
 *
 * The exit code is unchanged, and both streams carry the same message, so nothing
 * that reads only stderr (or only the exit code) changes behaviour.
 */
/**
 * The machine-readable half of a failure, when `--json` was asked for.
 *
 * Both refusal paths (`die` and `reportCrash`) go through this, so a script sees
 * one shape whatever went wrong: `{error, code}` on stdout with the exit code
 * unchanged, and the human line still on stderr.
 */
function writeJsonError(message, code) {
  if (!jsonRequested) return
  try {
    process.stdout.write(JSON.stringify({ error: message, code }, null, 2) + '\n')
  } catch {
    /* a closed stdout must not turn a failure into a crash */
  }
}

function die(message, code = 1) {
  // One line, always. 91 call sites interpolate a value that came from a payload,
  // an argument or a file name, and a newline in one of them produced a second
  // `nebis:` line — which reads as a second, independent error:
  //
  //   nebis: patch.after frontmatter names "x" but it is stored as "no
  //   nebis: fake error line"
  //
  // Sanitised here rather than at each site, because the site that is forgotten is
  // the one that matters. The one message that is multi-line on purpose is the
  // unknown-command help dump, and it passes its own text through `die` with a
  // marker below.
  const line = oneLine(String(message))
  process.stderr.write(`nebis: ${line}\n`)
  writeJsonError(line, code)
  process.exit(code)
}

/** A refusal whose text is meant to span lines (the help dump). */
function dieBlock(message, code = 2) {
  process.stderr.write(`nebis: ${oneLine(String(message).split('\n')[0])}\n`)
  process.stderr.write(String(message).split('\n').slice(1).join('\n') + '\n')
  writeJsonError(String(message).split('\n')[0], code)
  process.exit(code)
}

/**
 * Turn an unexpected failure into one line.
 *
 * Filesystem errors (read-only store, full disk, missing directory) are
 * ordinary operating conditions, and they were reaching the user as a Node
 * stack trace from whichever call site happened to throw first. `NEBIS_DEBUG=1`
 * keeps the trace for when the failure really is a bug.
 */
/**
 * A filesystem failure the operator can act on.
 *
 * `EACCES: permission denied, mkdir '.../skills'` plus "set NEBIS_DEBUG=1 to see
 * the stack trace" invites a stack trace for a cause the stack cannot explain —
 * the directory is not writable. One line that names the path and the fix is
 * more useful than a trace, so these codes get their own wording and no hint.
 */
const FS_ADVICE = {
  // Covers both directions: `skills` lists a directory, `export` writes one, and
  // telling a list command the store is "not writable" names the wrong problem.
  EACCES: 'permission denied on the store (or a tool directory) — check its mode',
  EPERM: 'operation not permitted',
  EROFS: 'the filesystem is read-only',
  ENOSPC: 'no space left on device',
  EISDIR: 'a directory is in the way',
  ENOTDIR: 'a path component is not a directory',
  ENAMETOOLONG: 'the path is too long',
}

function reportCrash(err) {
  if (process.env.NEBIS_DEBUG === '1') {
    process.stderr.write(`${err?.stack ?? String(err)}\n`)
    // The stack is for a human; the contract "with --json a failure is a
    // document" holds in debug mode too, or a script that sets NEBIS_DEBUG=1
    // silently gets nothing on stdout.
    writeJsonError(String(err?.message ?? err).replace(/^Error:\s*/, ''), 1)
    process.exit(1)
  }
  // Same reason as `die`: a path or a payload value can put a newline in here, and
  // a second unprefixed line reads as output the kernel did not produce.
  const message = oneLine(String(err?.message ?? err).replace(/^Error:\s*/, ''))
  const advice = err?.code ? FS_ADVICE[err.code] : null
  if (advice) {
    const target = err.path ? ` (${err.path})` : ''
    const explained = oneLine(`${advice}${target}`)
    process.stderr.write(`nebis: ${explained}\n`)
    writeJsonError(explained, 1)
    process.exit(1)
  }
  // Node already prefixes the code ("EACCES: permission denied ..."), so only
  // add it when the message does not carry it.
  const code = err?.code && !message.startsWith(`${err.code}:`) ? `${err.code}: ` : ''
  process.stderr.write(`nebis: ${code}${message}\n`)
  process.stderr.write('nebis: set NEBIS_DEBUG=1 to see the stack trace\n')
  writeJsonError(`${code}${message}`, 1)
  process.exit(1)
}

function loadConfig(cwd) {
  const { __sources, ...config } = resolveConfig({ cwd })
  return config
}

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
const MAX_SKILL_BYTES = 256 * 1024

function skillFileIssues(cwd) {
  const issues = []
  for (const scope of ['project', 'user', 'builtin']) {
    // A directory with no SKILL.md is not a skill, but leaving it unreported
    // means a hand-created one (or an interrupted write) is invisible.
    for (const name of orphanSkillDirs(scope, { cwd })) {
      issues.push({ scope, name, bytes: 0, problem: 'no-skill-md', detail: 'no SKILL.md in this directory' })
    }
    for (const name of listSkills(scope, { cwd })) {
      const file = path.join(skillDir(scope, name, { cwd }), 'SKILL.md')
      let bytes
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
      } catch (err) {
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
 * One verdict for `doctor`, used by both the text and the JSON view.
 *
 * With several problems the warnings sit below two tables and a page of adapter
 * notes, so "is anything wrong?" needed a scroll; and a summary that only exists
 * in one view drifts from the other.
 */
const PROBLEM_GROUPS = [
  ['kernelNotOnPath', 'kernel not on PATH'],
  // `pluginNotInstalled` is deliberately NOT counted here. It means "a known
  // adapter whose package is not installed on this machine", which is a capability
  // the machine does not have rather than a fault in the setup — and on a fresh
  // install it made every verdict read `problems: 2`, a constant offset that
  // teaches the reader to ignore the number. It is reported as availability in the
  // header instead, and stays in `defects` for anything that wants the list.
  ['configuredNeverTriggered', 'adapter with no records in the window'],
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
  ['unreadableBatch', 'unreadable batch file'],
  ['emptyBatches', 'empty reflection batch'],
  ['pendingInOtherScopes', 'pending proposal in another scope'],
  ['pendingMissingReplay', 'pending without its replay run'],
]

function summarizeProblems(defects) {
  const groups = PROBLEM_GROUPS.map(([key, label]) => {
    const value = defects?.[key]
    if (!Array.isArray(value)) return { key, label, count: 0 }
    // Some entries carry a count of their own (`pendingInOtherScopes` is one
    // entry per scope). Counting entries would say "1" for a scope holding five
    // proposals, which is the number the reader is deciding about.
    const counted = value.every((entry) => entry && typeof entry.count === 'number')
    return {
      key,
      label,
      count: counted ? value.reduce((sum, entry) => sum + entry.count, 0) : value.length,
    }
  }).filter((group) => group.count > 0)
  return { total: groups.reduce((sum, group) => sum + group.count, 0), groups }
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
function duplicateMemoryIds(cwd) {
  const found = []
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
 * Store files with an unresolved git merge in them.
 *
 * A conflict is not corruption the kernel can repair: two people changed the
 * same line, and only a human knows which side is right. What the kernel can do
 * is refuse to pretend it read the file, and name the conflict before the reader
 * meets `Unexpected token '<'` in five different commands. Machine-local files
 * (queue, proposals, runs) are skipped: they are gitignored, so a conflict there
 * means a hand edit, and the unreadable-file warnings already carry the message.
 */
function mergeConflictFiles(cwd) {
  const found = []
  const inspect = (scope, file, options) => {
    let text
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
function ignoreDrift(cwd) {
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
function ignoredInGit(storeRoot) {
  const result = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: storeRoot,
    encoding: 'utf8',
    timeout: 2000,
  })
  if (result.status !== 0 || String(result.stdout ?? '').trim() !== 'true') return []
  const leaked = []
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

function countUnreadableMemory(scope, cwd) {
  let broken = 0
  readMemory(scope, { cwd, onError: () => (broken += 1) })
  return broken
}

function configErrors(cwd) {
  const { __sources } = resolveConfig({ cwd })
  return (__sources ?? [])
    .filter((source) => source.error)
    .map((source) => ({ scope: source.scope, file: source.file, error: source.error }))
}

/**
 * Values that parse but are out of range, per file that set them.
 *
 * Checked per source rather than on the merged object: a project file that
 * overrides a good user value must be the one blamed.
 */
function configValueWarnings(cwd) {
  const warnings = []
  for (const { scope, root } of resolutionOrder({ cwd })) {
    const file = scope === 'builtin' ? path.join(root, 'defaults.json') : path.join(root, 'config.json')
    let raw
    try {
      raw = readJson(file, null)
    } catch {
      // Unparsable files are `configErrors`' business; do not report them twice.
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    for (const problem of checkConfigValues(raw)) {
      warnings.push({ scope, file, ...problem })
    }
  }
  return warnings
}

function out(value, asJson, raw) {
  if (asJson) process.stdout.write(JSON.stringify(value, null, 2) + '\n')
  else process.stdout.write((raw ?? JSON.stringify(value, null, 2)) + '\n')
}

/** A compact view of the open batch for status/doctor. Full records stay in batch.json. */
function summarizeBatch(batch) {
  if (!batch) return null
  return {
    id: batch.id ?? null,
    created: batch.created ?? null,
    reason: batch.reason ?? null,
    records: Array.isArray(batch.records) ? batch.records.length : 0,
    attempts: batch.attempts ?? 0,
    lastAttempt: batch.lastAttempt ?? null,
  }
}

/**
 * Read stdin, but never wait forever.
 *
 * A hook is invoked inside another tool's lifecycle. If the host opens the pipe
 * and then neither writes nor closes it, `for await` waits indefinitely and the
 * hook becomes the stall it exists to avoid.
 *
 * Two ceilings, because one is not enough: `idleMs` bounds *silence*, and `maxMs`
 * bounds the whole read. The idle timer alone was unbounded — each arriving byte
 * restarted it, so a host that trickles (or a wedged one that dribbles) could hold
 * the hook open indefinitely; measured at 55 seconds with a byte every 900ms, and
 * the timer can also oversleep on a throttled process (see `sleepMs`).
 *
 * Codex clamps its SessionEnd hook to 3 seconds *including node startup and the
 * store write*, so the budget is 2.5s rather than 3: equal budgets let Codex kill
 * the hook at the same instant the read would have given up, and a kill records
 * nothing — not even the dropped turn that `doctor` reports.
 */
async function readStdin({ idleMs = 1500, maxMs = 2500 } = {}) {
  if (process.stdin.isTTY) return ''
  const chunks = []
  const started = Date.now()
  let timer = null
  const done = () => process.stdin.destroy()
  const arm = () => {
    if (timer) clearTimeout(timer)
    // Whichever comes first: this much silence, or the absolute budget.
    const left = maxMs - (Date.now() - started)
    timer = setTimeout(done, Math.max(0, Math.min(idleMs, left)))
    timer.unref?.()
  }
  arm()
  try {
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      if (Date.now() - started >= maxMs) {
        // A host that keeps writing must not keep the turn. Use what arrived; the
        // payload is very likely truncated, which `JSON.parse` will report as such.
        done()
        break
      }
      arm()
    }
  } catch {
    /* destroyed by a deadline: use what arrived */
  } finally {
    if (timer) clearTimeout(timer)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

/** A hook whose command is not on PATH fails silently — the exact failure
 *  mode this tool exists to make visible. */
function assertProjectDirectory(scope, cwd) {
  if (scope !== 'project') return
  const home = os.homedir()
  // Compare discovered roots, so /var vs /private/var (or a symlinked home)
  // cannot smuggle the user store in as a project.
  if (discoverProjectRoot(cwd, { home }) === discoverProjectRoot(home, { home })) {
    die('refusing project scope in the home directory (it is the user scope); run from a project directory or use --scope user', 2)
  }
}

function resolvedScope(flags, cwd) {
  if (flags.scope) {
    // The team level is a read-only source owned by someone else; it has no
    // store to write a proposal, a counter or a memory row into.
    if (flags.scope === 'team') die('the team source is read-only; nothing writes to it', 2)
    if (!['project', 'user'].includes(flags.scope)) die(`invalid --scope: ${flags.scope}`, 2)
    assertProjectDirectory(flags.scope, cwd)
    return flags.scope
  }
  return defaultWriteScope({ cwd })
}

/**
 * The scope a hook should write to, or a reason not to write at all.
 *
 * `resolvedScope` and `assertProjectDirectory` call `die`, which for a `hook`
 * means a non-zero exit — and Claude Code reads exit 2 on a `Stop` hook as
 * "block the conversation". So a wired `--scope project` fired from the home
 * directory would interrupt the user because of a configuration detail. The
 * hook asks for a reason instead and skips quietly.
 */
function hookScope(flags, cwd) {
  if (flags.scope) {
    if (flags.scope === 'team') return { error: 'team-scope-is-read-only' }
    if (!['project', 'user'].includes(flags.scope)) return { error: 'invalid-scope' }
    if (flags.scope === 'project') {
      const home = os.homedir()
      if (discoverProjectRoot(cwd, { home }) === discoverProjectRoot(home, { home })) {
        return { error: 'project-scope-in-home' }
      }
    }
    return { scope: flags.scope }
  }
  return { scope: defaultWriteScope({ cwd }) }
}

/* -------------------------------------------------------------- commands */

function cmdInit(flags, cwd) {
  // `init` creates a store, so it defaults to project rather than following
  // the write heuristic (which would look for an already-initialised root).
  const scope = flags.scope ?? 'project'
  if (scope === 'team') die('the team source is read-only; nothing writes to it', 2)
  if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`, 2)
  assertProjectDirectory(scope, cwd)
  const { created, root } = initScope(scope, { cwd })
  out({ scope, root, created }, flags.json, `${created ? 'created' : 'exists'}  ${scope}  ${root}`)
}

/**
 * A new batch id.
 *
 * Time alone recycled an id whenever the clock moved backwards (an NTP
 * correction, a restored VM), and `doctor` de-duplicates pruned verdicts by id —
 * so a recycled id would merge two different batches into one row. The random
 * suffix costs nothing.
 */
function newBatchId() {
  return `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Shared by `record` (normalized input) and `hook` (native input). It is the
 * only place the counter and the durable reflection batch are advanced, so the
 * two entry points cannot drift.
 */
/**
 * Which project a record belongs to.
 *
 * A project store holds one project, so the label is that store — not wherever
 * the payload says the turn ran. Filing a record into `repo`'s store while
 * labelling it `other` makes the queue file contradict itself, and any later
 * grouping by `project` would follow the wrong one. The user store is different:
 * it aggregates every repository, so there the payload's project is the useful
 * provenance and is kept.
 */
function projectLabel(scope, record, cwd) {
  if (scope !== 'project') {
    return record.project ?? path.basename(discoverProjectRoot(record.cwd, { home: os.homedir() }))
  }
  return path.basename(discoverProjectRoot(cwd, { home: os.homedir() }))
}

function ingestRecord(scope, record, cwd, { lockTimeoutMs } = {}) {
  return withStoreLock(scope, () => {
  // A torn counter is derived state, not history: the queue already holds the
  // record. `bumpCounter` rewrites the file whole, so reading it tolerantly here
  // both keeps the front door open and heals it.
  const counterProblems = []
  const before = readCounter(scope, { cwd, onError: (err) => counterProblems.push(err) })

  // The window is a time range across day files, not today's filename, so a
  // failure at 23:50 is not lost when the date rolls over.
  const sinceMs = new Date(before.since ?? 0).getTime()
  const since = Number.isFinite(sinceMs) ? sinceMs : 0
  // A torn queue file is skipped rather than fatal: `record` is the loop's front
  // door, and one bad line in an old day must not stop new turns being recorded.
  const queueProblems = []
  const priorWindow = readQueueSince(scope, since, {
    cwd,
    onError: (err) => queueProblems.push(err),
  })
  // One task is one session, whatever granularity the adapter reports at. A
  // session-end hook writes one record per session while a turn hook writes one
  // per turn, and opencode's `session.idle` can fire several times for the same
  // session: counting records made N_TASKS five sessions on Claude and five
  // turns on ZCode, so the same threshold meant different amounts of work.
  const isNewSession = !priorWindow.some(
    (row) => typeof row?.session === 'string' && row.session === record.session,
  )

  appendQueue(scope, record, { cwd })
  const counter = isNewSession ? bumpCounter(scope, { cwd }) : before
  const windowRecords = isNewSession ? [...priorWindow, record] : priorWindow
  const hasLearnableInWindow = windowRecords.some(isLearnable)
  const config = loadConfig(cwd)
  const configuredN = Number(config.N_TASKS)
  const n = Number.isInteger(configuredN) && configuredN > 0 ? configuredN : 5
  const batchProblems = []
  const openBatch = readBatch(scope, { cwd, onError: (err) => batchProblems.push(err) })

  let decision
  let batchId = openBatch?.id ?? null
  if (openBatch) {
    // Do not open a second batch while one is waiting for a fresh session.
    decision = { reflect: false, reason: `batch-open(${openBatch.id})`, counter: counter.n }
  } else {
    decision = isNewSession
      ? decideTrigger(record, before, { n, hasLearnableInWindow })
      : {
          // A second record for a session already counted is not a second task.
          // It is still queued (the window needs every row) and still updates
          // nothing else.
          reflect: false,
          reason: `same-session(${oneLine(record.session)})`,
          counter: before.n ?? 0,
        }
    if (decision.reflect) {
      // Write the batch before resetting the counter: a crash leaves either
      // "batch + old counter" (retryable) or the batch; never a lost window.
      const batch = writeBatch(
        scope,
        {
          id: newBatchId(),
          created: nowIso(),
          reason: decision.reason,
          since: before.since ?? null,
          records: windowRecords,
          attempts: 0,
        },
        { cwd },
      )
      resetCounter(scope, { cwd })
      batchId = batch.id
      // The counter is gone, so reporting the pre-reset value described a file
      // state that no longer existed.
      decision.counter = 0
    } else if (decision.reset) {
      resetCounter(scope, { cwd })
      decision.counter = 0
    }
  }

  return {
    queued: true,
    scope,
    summary: summarize(record),
    reflect: decision.reflect,
    reason: decision.reason,
    counter: decision.counter,
    batch: batchId,
    reflectionDue: Boolean(openBatch) || decision.reflect,
    // The record is already queued at this point, so a torn batch file must not
    // turn into a failed ingest the caller might retry (duplicating the row).
    warnings: [
      // The thresholds that decide `reflect` come from config. A file that does
      // not parse falls back to the defaults, so the decision below may not be
      // the one the operator configured — say so where the decision is reported.
      ...configErrors(cwd).map(
        (item) => `${oneLine(item.file)} does not parse; thresholds are at their defaults for this decision`,
      ),
      ...counterProblems.map(
        (err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); the reflection counter restarted at 0`,
      ),
      ...queueProblems.map(
        (err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); its rows are not counted here`,
      ),
      ...batchProblems.map((err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); treated as no open batch`),
    ],
  }
  }, { cwd, timeoutMs: lockTimeoutMs })
}

async function cmdRecord(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const adapter = flags.tool ? getAdapter(flags.tool, { cwd, kernelRoot: KERNEL_ROOT }) : null
  if (flags.tool && !adapter)
    die(
      `unknown --tool: ${flags.tool} (known: ${allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => a.id).join(', ')})`,
      2,
    )

  // `native-hook` is the one label the kernel can stand behind, because the hook
  // path parsed the payload itself. `record` is an outside caller; letting it
  // claim that level would make the distinction meaningless.
  if (flags.source === 'native-hook') {
    die('--source native-hook is written by `nebis hook`; `record` takes plugin or agent', 2)
  }

  const text = await readStdin()
  if (!text) die('record expects a JSON object on stdin', 2)

  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    die('stdin is not valid JSON', 2)
  }

  let record
  try {
    record = normalize(raw, { tool: adapter?.id ?? 'unknown', cwd, source: flags.source })
  } catch (err) {
    if (err instanceof RecordError) die(err.message, 2)
    throw err
  }
  record.project = projectLabel(scope, record, cwd)

  const result = ingestRecord(scope, record, cwd)
  const suffix = result.batch ? `  batch=${result.batch}` : ''
  out(result, flags.json, `queued  ${result.summary}  ->  reflect=${result.reflect} (${result.reason})${suffix}`)
}

async function cmdHook(flags, cwd) {
  // A hook runs inside another tool's lifecycle. Claude Code treats exit code 2
  // on a Stop hook as "block the conversation, continue it", so any failure here
  // — an old wired command, a malformed payload, a read-only store — must never
  // leave a non-zero status. Everything is reported on stderr only when
  // NEBIS_DEBUG=1; the host's turn is never affected.
  //
  // The scope is resolved here, not inside `hookInner`, so a skipped turn can
  // name the store it failed to write to.
  const scopeChoice = hookScope(flags, cwd)
  const dropScope = (() => {
    if (scopeChoice.scope) return scopeChoice.scope
    try {
      // `--scope project` from the home directory is the common refusal; the
      // store that would have been used is the user one.
      return defaultWriteScope({ cwd })
    } catch {
      return null
    }
  })()

  const skip = (reason, detail = '') => {
    // A skipped turn is a turn the kernel did not record. Staying quiet on the
    // host's streams is right; staying quiet in the store was not — three
    // dropped turns used to leave nothing behind for `doctor` to find.
    // `empty-payload` is the exception: there was no turn to record.
    if (reason !== 'empty-payload') {
      recordDroppedTurn(dropScope, { tool: flags.tool ?? null, reason, detail }, { cwd })
    }
    // Debug output still goes through `oneLine`: `detail` can be an error message
    // carrying a path, and a stray newline would make one skip look like two.
    if (process.env.NEBIS_DEBUG === '1') {
      process.stderr.write(`nebis: hook skipped: ${oneLine(reason)}${detail ? ` ${oneLine(detail)}` : ''}\n`)
    }
    if (flags.json) out({ queued: false, reason }, true)
  }

  try {
    return await hookInner(flags, cwd, skip, scopeChoice)
  } catch (err) {
    // Nothing may escape: an unexpected throw would leave a non-zero status and
    // the host would treat this as a blocked turn.
    return skip('hook-failed', err?.code ?? err?.message)
  }
}

async function hookInner(flags, cwd, skip, scopeChoice) {
  if (scopeChoice.error) return skip(scopeChoice.error)
  const scope = scopeChoice.scope

  if (!flags.tool) return skip('missing-tool')
  const adapter = getAdapter(flags.tool, { cwd, kernelRoot: KERNEL_ROOT })
  if (!adapter) return skip('unknown-tool', flags.tool)
  const tool = adapter.id

  let text
  try {
    text = await readStdin()
  } catch (err) {
    return skip('stdin-unreadable', err.message)
  }
  if (!text) return skip('empty-payload')

  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return skip('payload-not-json')
  }

  let translated
  try {
    translated = translateHook(raw, { tool, cwd })
  } catch (err) {
    return skip('translation-failed', err.message)
  }

  let record
  try {
    record = normalize(translated, { tool, cwd, source: 'native-hook' })
  } catch (err) {
    if (err instanceof RecordError) return skip('invalid-record', err.message)
    return skip('normalize-failed', err.message)
  }
  record.project = projectLabel(scope, record, cwd)

  let result
  try {
    // A hook cannot wait: if another writer holds the store, this turn is
    // dropped rather than stalling the host. `record` (the plugins' entry
    // point) keeps the normal window.
    // No wait at all: a hook runs inside the host's turn, and the lock's retry
    // backoff is `Atomics.wait` — which on a throttled process has been measured
    // returning after 47 seconds instead of 10ms. A hook that waits on a timer can
    // therefore stall the turn it is supposed to be invisible to. One attempt, then
    // skip; a dropped turn is recorded (`hook:dropped`) and reported by `doctor`, so
    // the trade is visible rather than silent.
    result = ingestRecord(scope, record, cwd, { lockTimeoutMs: 0 })
  } catch (err) {
    // A locked or read-only store is the classic case: the tool keeps working,
    // this turn is simply not recorded.
    return skip('ingest-failed', err.code ?? err.message)
  }
  if (flags.json) out(result, true)
}

function cmdStatus(flags, cwd) {
  const config = resolveConfig({ cwd })
  const scopes = resolutionOrder({ cwd }).map(({ scope, root }) => {
    // One read: the counts below all come from the same rows.
    const unreadable = []
    const rows = readMemory(scope, { cwd, onError: (err) => unreadable.push(err) })
    // `merged` is the store's own status; `active` is what still applies. The
    // two differ once a claim has a `validUntil`, and a reader asking "how much
    // memory do I have" means the second.
    const merged = rows.filter((entry) => entry && entry.status === 'merged')
    const lifecycle = lifecycleSummary(rows)
    const active = merged.filter((entry) => lifecycleOf(entry) === 'active')
    // The user store aggregates repositories, so "3 claims" means something
    // different there than in a project store. Say how many projects they came
    // from, and how many are cross-project conclusions.
    // Every repository the store references, not just the ones an entry claims
    // outright: a promoted claim names its origins in `promotedFrom`, and those
    // are repositories the user store knows about. Counting only `project` said
    // "2 projects" for a store spanning four.
    const projects = new Set()
    for (const entry of merged) {
      if (typeof entry.project === 'string' && entry.project) projects.add(entry.project)
      for (const root of Array.isArray(entry.promotedFrom) ? entry.promotedFrom : []) {
        if (typeof root === 'string' && root) projects.add(root)
      }
    }
    // A promoted claim keeps its origins forever, and a repository can be
    // deleted or unmounted after the fact. Counting a path that is no longer
    // there says the store spans more than it can still verify.
    const missingOrigins = [...projects].filter((root) => !fs.existsSync(root))
    return {
      scope,
      root,
      exists: exists(root),
      skills: listSkills(scope, { cwd }).length,
      // `memory` answers "how many claims are active", which is what a reader
      // expects; superseded/rolled_back rows are history and are counted
      // separately instead of inflating the number.
      memory: active.length,
      memoryRows: rows.length,
      // The rest of the life: kept in the store, not in the agent's context.
      memoryLifecycle: {
        active: lifecycle.active,
        scheduled: lifecycle.scheduled,
        expired: lifecycle.expired,
        retired: lifecycle.retired,
        rolledBack: lifecycle.rolled_back,
        superseded: lifecycle.superseded,
      },
      memoryUnreadable: unreadable.length,
      memoryProjects: projects.size,
      memoryOriginsMissing: missingOrigins.length,
      memoryCrossProject: merged.filter((entry) => (entry.promotedFrom ?? []).length >= 2).length,
    // The total can only cover what the queue still holds: `gc` prunes it by
    // `QUEUE_RETENTION_DAYS`, and the number used to drop from 6000 to 3000 after
    // a prune with nothing to say so — read as a lifetime total, it just lied.
    ...(() => {
      const records = readQueueSince(scope, 0, { cwd, onError: () => {} })
      const oldest = records.reduce((min, record) => {
        const when = Date.parse(record?.ts)
        return Number.isFinite(when) && (min === null || when < min) ? when : min
      }, null)
      const newest = records.reduce((max, record) => {
        const when = Date.parse(record?.ts)
        return Number.isFinite(when) && (max === null || when > max) ? when : max
      }, null)
      // "Nothing recorded" and "everything recorded was dropped" look identical
      // from a counter at zero. The newest drop beats the newest record when the
      // loop is losing turns right now, and that difference is the whole point of
      // recording drops in the first place.
      const drops = droppedTurns(scope, { cwd })
      const newestDrop = drops.reduce((max, drop) => {
        const when = Date.parse(drop?.ts)
        return Number.isFinite(when) && (max === null || when > max) ? when : max
      }, null)
      return {
        tokens: {
          in: records.reduce((sum, record) => sum + (Number(record?.tokens?.in) || 0), 0),
          out: records.reduce((sum, record) => sum + (Number(record?.tokens?.out) || 0), 0),
          from: oldest === null ? null : new Date(oldest).toISOString(),
          // `retentionDays`, for the same reason as `usage`: this is the queue's
          // retention, and `audit` uses `windowDays` for its own T+N window.
          retentionDays: Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) > 0 ? Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) : 90,
          // The number, not just the idea: `usage` says `last 30d` for its window,
          // and a note that says "the retained window" without a size leaves the
          // reader to guess what the total covers.
          note: `totals cover the last ${
            Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) > 0 ? Number(loadConfig(cwd).QUEUE_RETENTION_DAYS) : 90
          }d of the queue; pruned records are not included`,
        },
        lastRecorded: newest === null ? null : new Date(newest).toISOString(),
        drops: {
          count: drops.length,
          last: newestDrop === null ? null : new Date(newestDrop).toISOString(),
          // A drop newer than the newest record means the loop is losing turns
          // now, not that it was busy in the past.
          current: newestDrop !== null && (newest === null || newestDrop > newest),
        },
      }
    })(),
    }
  })
  // The counter lives per scope; reading project unconditionally showed 0 for a
  // user-scope install.
  const activeScope = resolvedScope(flags, cwd)
  const activeRow = scopes.find((row) => row.scope === activeScope) ?? null
  // `status` stays strict: a corrupt counter is surfaced, not treated as zero.
  // Only `record` — the loop's front door — heals it, because blocking new turns
  // on derived state is worse than restarting the count and saying so.
  const counter = readCounter(activeScope, { cwd })
  const counters = {
    project: readCounter('project', { cwd, onError: () => {} }),
    user: readCounter('user', { cwd, onError: () => {} }),
  }
  const batch = readBatch(activeScope, { cwd })
  // Whether the *scheduled* `nebis reflect` would open a batch even though the
  // counter has not reached `N_TASKS`.
  const learnableInWindow = (() => {
    const sinceMs = new Date(counter.since ?? 0).getTime()
    const since = Number.isFinite(sinceMs) ? sinceMs : 0
    return readQueueSince(activeScope, since, { cwd, onError: () => {} }).filter(isLearnable).length
  })()
  const reflectWouldOpen = !batch && learnableInWindow > 0
  // The team level is a read-only external source, but "is it there and is it
  // healthy" belongs in the one command people run to see the state of the
  // loop: a store can be perfectly healthy while the skills it exports are
  // missing a level.
  const team = loadTeam({ cwd, config })
  const payload = {
    version: VERSION,
    scopes,
    activeScope,
    team: {
      configured: team.configured,
      usable: team.usable,
      root: team.root,
      id: team.manifest?.id ?? null,
      name: team.manifest?.name ?? null,
      version: team.manifest?.version ?? null,
      skills: team.skills.length,
      revoked: (team.revoked ?? []).length,
      deprecated: (team.deprecated ?? []).length,
      problems: team.problems.length,
    },
    counter,
    counters,
    reflectionDue: Boolean(batch),
    // `reflectionDue` stays "a batch is open right now". These two say what the
    // scheduled command will do next, which is a different question it answers by
    // a different rule.
    reflectWouldOpen,
    learnableInWindow,
    batch: summarizeBatch(batch),
    config,
    configErrors: configErrors(cwd),
    configWarnings: configValueWarnings(cwd),
  }
  out(
    payload,
    flags.json,
    [
      `nebis ${VERSION}`,
      '',
      ...scopes.map((s) => {
        // History rows are not pruned — `rollbackMemoryProposal` restores
        // superseded and retired entries from this same file — so the file
        // grows with every amend. Say so rather than showing only the live
        // count, which makes an append-only log look like a fixed-size set.
        // An expired or not-yet-valid claim is neither live nor history: it is
        // still merged, so folding it into "history" would say it was replaced.
        const live = s.memoryLifecycle
        const history = s.memoryRows - live.active - live.expired - live.scheduled
        const historyNote = history > 0 ? ` +${history} history` : ''
        const lifeNote = [
          live.expired > 0 ? `${live.expired} expired` : '',
          live.scheduled > 0 ? `${live.scheduled} scheduled` : '',
        ]
          .filter(Boolean)
          .join(', ')
        const lifeSuffix = lifeNote ? ` (${lifeNote})` : ''
        const missingNote =
          s.memoryOriginsMissing > 0 ? `, ${s.memoryOriginsMissing} origin path(s) gone` : ''
        // Only the user store spans repositories, so only it needs the
        // breakdown; a project store's claims are all its own by definition.
        const origin =
          s.scope === 'user' && s.memory > 0
            ? ` (${s.memoryProjects} project${s.memoryProjects === 1 ? '' : 's'}${s.memoryCrossProject > 0 ? `, ${s.memoryCrossProject} cross-project` : ''}${missingNote})`
            : ''
        return `${s.exists ? '*' : ' '} ${s.scope.padEnd(8)} ${s.root}  skills=${s.skills} memory=${s.memory}${lifeSuffix}${historyNote}${origin}`
      }),
      ...(team.configured
        ? [
            team.usable
              ? `team: ${oneLine(team.manifest.name)}${team.manifest.version ? ` ${oneLine(team.manifest.version)}` : ''} — ${team.skills.length} skill(s), read-only`
              : `team: configured but unusable (${team.problems.length} problem(s)) — run nebis doctor`,
          ]
        : []),
      '',
      `counter: ${counter.n} task(s) since last reflection (${activeScope} scope)`,
      ...(activeRow && (activeRow.tokens.in > 0 || activeRow.tokens.out > 0)
        ? [
            `tokens: ${activeRow.tokens.in} in / ${activeRow.tokens.out} out` +
              `${activeRow.tokens.from ? ` since ${activeRow.tokens.from.slice(0, 10)}` : ''}` +
              ` — ${activeRow.tokens.note}`,
          ]
        : []),
      batch
        ? `reflection: due — ${batch.id} (${Array.isArray(batch.records) ? batch.records.length : 0} record(s)); run \`nebis reflect\``
        : // Two triggers, deliberately different: `record` opens a batch when the
          // counter reaches `N_TASKS`, and the scheduled `nebis reflect` opens one
          // whenever the window holds a learnable record — the daily job is the
          // backstop for a quiet day. `status` used to say `none due` for both,
          // so it contradicted the command it schedules.
          reflectWouldOpen
          ? `reflection: none due yet — ${learnableInWindow} learnable record(s) in the window, so the next scheduled \`nebis reflect\` will open a batch`
          : 'reflection: none due',
      ...(activeRow?.drops?.count > 0
        ? [
            activeRow.drops.current
              ? `DROPPED: the newest drop (${activeRow.drops.last}) is later than the newest recorded turn — the loop is losing turns now`
              : `drops: ${activeRow.drops.count} in the last 7 days, the newest ${activeRow.drops.last ?? 'unknown'} — recorded turns after that, so the loop recovered`,
          ]
        : []),
      ...payload.scopes.some((entry) => entry.memoryUnreadable > 0)
        ? [
            '',
            'WARNING — memory.jsonl has unreadable rows; counts above are partial:',
            ...payload.scopes
              .filter((entry) => entry.memoryUnreadable > 0)
              .map((entry) => `  ${entry.scope}: ${entry.root}/memory.jsonl`),
          ]
        : [],
      ...(payload.configWarnings.length > 0
        ? [
            '',
            'WARNING — config values that will be ignored (the default is used instead):',
            ...payload.configWarnings.map(
              (item) => `  ${item.key} = ${JSON.stringify(item.value)} in ${oneLine(item.file)} (${oneLine(item.problem)})`,
            ),
          ]
        : []),
      ...(payload.configErrors.length > 0
        ? [
            '',
            'WARNING — config file(s) that do not parse, using defaults instead:',
            ...payload.configErrors.map((item) => `  ${oneLine(item.file)}` ),
          ]
        : []),
    ].join('\n'),
  )
}

function skillDescriptionUsage(scope, cwd, config) {
  let chars = 0
  for (const current of ['project', 'user', 'builtin']) {
    for (const name of listSkills(current, { cwd })) {
      // `readSkill` returns {name, file, text, hash}; treating it as a string
      // made every description measure as zero, so the budget never fired.
      const text = readSkill(current, name, { cwd })?.text ?? ''
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
      const match = /^description:\s*(.*)$/m.exec(front?.[1] ?? '')
      chars += (match?.[1] ?? '').trim().length
    }
  }
  const contextTokens = Number(config.CONTEXT_TOKENS) > 0 ? Number(config.CONTEXT_TOKENS) : 200000
  // What the agent actually loads, not what one store contains: a project skill
  // shadows a user skill of the same name, so the count is distinct names in
  // resolution order. Counting only the write scope let MAX_SKILLS be exceeded
  // in aggregate — 10 project + 10 user skills never tripped a 15 limit.
  const visible = new Set()
  const byScope = {}
  for (const current of ['project', 'user', 'builtin']) {
    const names = listSkills(current, { cwd })
    byScope[current] = names.length
    for (const name of names) visible.add(name)
  }
  return {
    skills: visible.size,
    skillsByScope: byScope,
    descChars: chars,
    descPct: (chars / 4 / contextTokens) * 100,
    contextTokens,
  }
}

/**
 * The same skill name can exist in several scopes. Writes default to one scope,
 * but reads resolve project -> user -> builtin, so a proposal can target a body
 * it cannot see. `add` over an inherited skill silently shadows it; `amend`
 * reports "does not exist" while `nebis skills` lists it.
 */
function inheritedSkill(scope, name, cwd) {
  for (const other of ['project', 'user', 'builtin']) {
    if (other === scope) continue
    const found = readSkill(other, name, { cwd })
    if (found) return { scope: other, hash: found.hash.slice(0, 12) }
  }
  return null
}

/**
 * How long the open batch has waited. A batch is only closed by
 * `nebis reflect --done`, so an open one never expires on its own: showing the
 * age is what turns "due" into "stuck since Tuesday".
 */
function batchAge(batch, now = Date.now()) {
  const created = Date.parse(batch?.created ?? '')
  if (!Number.isFinite(created)) return null
  const hours = Math.max(0, Math.floor((now - created) / 3600000))
  return { hours, days: Math.floor(hours / 24), label: hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d` }
}

function cmdDoctor(flags, cwd) {
  const config = loadConfig(cwd)
  // The external level: configured or not, valid or not. Reading it here (and
  // not in each command) is what lets `doctor` answer "is the team knowledge
  // actually there" without a daemon.
  const team = loadTeam({ cwd, config })
  // A withdrawn team skill leaves a link pointing at nothing, and because the
  // name no longer appears in the source, no plan would mention it. `export`
  // prunes these; `doctor` is where the operator learns they exist.
  const danglingTeam = (() => {
    if (!team.configured || !team.usable) return []
    const home = os.homedir()
    const roots = new Set()
    for (const target of selectTargets({ all: true }, { cwd, home })) {
      try {
        roots.add(targetRoot(target, { scope: 'project', cwd, home }))
      } catch {
        /* a target with no project root is not an export destination here */
      }
    }
    const found = []
    for (const root of roots) {
      for (const link of teamDanglingLinks(team.root, root)) found.push(link)
    }
    return found
  })()
  const reports = inspectAll({ cwd, kernelRoot: KERNEL_ROOT })
  const queueByTool = {}
  const lastSeenByTool = {}
  // `gc` prunes the queue by `QUEUE_RETENTION_DAYS`, so "no records for this
  // adapter" means "none in the retained window" — not "never fired". Without
  // this, pruning turned every live adapter that had gone quiet into a reported
  // defect, and the `problems` total counted it.
  const queueDays = Number(config.QUEUE_RETENTION_DAYS) > 0 ? Number(config.QUEUE_RETENTION_DAYS) : 90
  let oldestQueuedAt = null
  // Each queue directory belongs to the scope it sits in. Reading the project
  // queue for both directories counted project records twice and user records
  // never: the exact wrong answer from the one command people use to find out
  // whether the loop is running.
  for (const scope of ['project', 'user']) {
    const dir = layout(scope, { cwd }).queue
    if (!exists(dir)) continue
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      const date = file.replace(/\.jsonl$/, '')
      let dayRecords
      try {
        dayRecords = readQueue(scope, date, { cwd })
      } catch {
        // An unreadable day vouches for nothing; it must not take `doctor` down.
        continue
      }
      for (const rec of dayRecords) {
        if (typeof rec.ts === 'string' && (oldestQueuedAt === null || rec.ts < oldestQueuedAt)) {
          oldestQueuedAt = rec.ts
        }
        queueByTool[rec.tool] = (queueByTool[rec.tool] ?? 0) + 1
        if (rec.ts && (!lastSeenByTool[rec.tool] || rec.ts > lastSeenByTool[rec.tool])) {
          lastSeenByTool[rec.tool] = rec.ts
        }
      }
    }
  }

  const rows = reports.map((r) => ({
    ...r,
    recorded: queueByTool[r.id] ?? 0,
    lastSeen: lastSeenByTool[r.id] ?? null,
    // A record is direct evidence that the adapter ran; the file check is an
    // inference about configuration. Evidence wins: a tool whose hook file was
    // moved (or installed somewhere this process cannot see) is still live if
    // it produced records, and a missing file is worth reporting next to that
    // fact rather than instead of it.
    verdict: queueByTool[r.id]
      ? 'live'
      : r.status === 'configured'
        ? 'configured-never-triggered'
        : r.status,
    // `recorded: 0` only means the queue no longer holds a record, which `gc`
    // can cause. Say so, so the verdict reads as "none in the window".
    ...(queueByTool[r.id] || r.status !== 'configured'
      ? {}
      : {
          note:
            `no records in the retained queue window (${queueDays}d` +
            `${oldestQueuedAt ? `, oldest kept ${String(oldestQueuedAt).slice(0, 10)}` : ''}); ` +
            'it may have fired before the window',
        }),
  }))

  const activeScope = defaultWriteScope({ cwd })
  const budgetUsage = skillDescriptionUsage(activeScope, cwd, config)
  // `doctor` is the command people run when something is wrong, so a torn
  // memory.jsonl must be one of the things it reports — not the thing that stops
  // it. The budget is computed from what parses and says so.
  const mergeConflicts = mergeConflictFiles(cwd)
  const conflictedFiles = new Set(mergeConflicts.map((item) => item.file))
  const unreadableMemory = []
  // `expiredClaims` is what a lifecycle needs and a status cannot express: the
  // row is still merged, but the rule it states stopped applying. Nothing else
  // notices — the export already leaves it out, so the only symptom is a claim
  // that quietly never reaches the agent.
  const expiredClaims = []
  const scheduledClaims = []
  const memoryEntries = ['project', 'user', 'builtin'].flatMap((scope) => {
    const rows = readMemory(scope, {
      cwd,
      onError: (err) => {
        // One file, one diagnosis: the conflict group names the cause and the
        // line, so counting the same file as "unreadable" too would report one
        // problem twice and teach the reader to skip both.
        if (!conflictedFiles.has(err.file)) {
          unreadableMemory.push({ scope, file: err.file, message: err.message })
        }
      },
    })
    for (const entry of rows) {
      const state = lifecycleOf(entry)
      if (state === 'expired') {
        expiredClaims.push({
          scope,
          id: entry.id ?? null,
          claim: oneLine(entry.claim ?? '', 120),
          validUntil: entry.validUntil ?? null,
        })
      } else if (state === 'scheduled') {
        scheduledClaims.push({ scope, id: entry.id ?? null, validFrom: entry.validFrom ?? null })
      }
    }
    return activeMemory(rows)
  })
  const memoryTokens = Math.ceil(memorySkillText(memoryEntries, today(), activeScope).length / 4)
  const memoryRatio = memoryTokens / budgetUsage.contextTokens
  const descBudgetPct = Number(config.SKILL_DESC_BUDGET_PCT) > 0 ? Number(config.SKILL_DESC_BUDGET_PCT) : 1
  const memoryBudgetRatio = Number(config.BUDGET_RATIO) > 0 ? Number(config.BUDGET_RATIO) : 0.1
  // The renderer caps the skill at MAX_MEMORY_ENTRIES x MAX_CLAIM_CHARS, so the
  // ratio can never exceed what those caps allow. A budget above that ceiling
  // cannot fire, and a threshold that cannot fire is worse than none.
  const memoryCapRatio = ((MAX_MEMORY_ENTRIES * MAX_CLAIM_CHARS) / 4) / budgetUsage.contextTokens
  const mergedMemory = memoryEntries.length
  const budget = {
    ...budgetUsage,
    descBudgetPct,
    descOver: budgetUsage.descPct > descBudgetPct,
    memoryTokens,
    memoryRatio,
    memoryBudgetRatio,
    memoryOver: memoryRatio > memoryBudgetRatio,
    memoryCapRatio,
    memoryBudgetReachable: memoryBudgetRatio <= memoryCapRatio,
    memoryRendered: Math.min(mergedMemory, MAX_MEMORY_ENTRIES),
    memoryDropped: Math.max(0, mergedMemory - MAX_MEMORY_ENTRIES),
  }
  // A corrupt `batch.json` used to take `doctor` down — the command people run
  // when something is wrong. The reflection state is then unknown, not absent;
  // say that instead (a conflict is reported by its own group below).
  const batchProblems = []
  const batch = readBatch(activeScope, {
    cwd,
    onError: (err) => batchProblems.push({ file: err.file, message: err.message }),
  })
  const unreadableBatch = batchProblems.filter((item) => !conflictedFiles.has(item.file))
  const pendingElsewhere = pendingInOtherScopes(activeScope, cwd)
  const unreadableProposals = []
  const brokenConfig = configErrors(cwd).filter((item) => !conflictedFiles.has(item.file))
  // Turns the kernel was asked to take and did not. Silent drops made a wedged
  // lock indistinguishable from an idle store.
  const drops = droppedTurns(activeScope, { cwd })
  const dropsByReason = drops.reduce((acc, drop) => {
    acc[drop.reason] = (acc[drop.reason] ?? 0) + 1
    return acc
  }, {})
  // A reflection batch that closed without a proposal is the quiet failure of
  // the whole loop: the observations were read and nothing came out. Whether the
  // loop is idle *now* is a different question from whether it ever was — three
  // empty batches followed by two productive ones is history, three empty ones
  // at the end of the list is a problem.
  const closedBatches = (() => {
    const dir = layout(activeScope, { cwd }).batches
    const rows = []
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.json'))) {
        try {
          const batch = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
          if (batch?.closeReason !== 'done') continue
          rows.push({
            id: batch.id,
            records: (batch.records ?? []).length,
            closedAt: batch.closedAt ?? null,
            // `undefined` when the batch closed before `produced` existed: it is
            // neither an empty batch nor a productive one.
            produced: typeof batch.produced === 'number' ? batch.produced : null,
            source: 'batch',
          })
        } catch {
          /* an unreadable batch is reported by gc, not here */
        }
      }
    }
    // Retention deletes the batch files, so the verdict `applyGc` wrote into the
    // ledger is the only surviving evidence of what a batch yielded.
    try {
      for (const entry of readJsonl(path.join(layout(activeScope, { cwd }).ledger))) {
        if (entry?.event !== 'batch:pruned' || typeof entry.produced !== 'number') continue
        rows.push({
          id: entry.id ?? null,
          records: entry.records ?? 0,
          closedAt: entry.ts ?? null,
          produced: entry.produced,
          source: 'ledger',
        })
      }
    } catch {
      /* an unreadable ledger is its own warning elsewhere */
    }
    // One row per batch: a store written before verdicts were de-duplicated can
    // hold several for the same id, and a live file plus its ledger row are the
    // same batch seen twice.
    const byId = new Map()
    for (const row of rows) {
      const key = row.id ?? `${row.source}:${row.closedAt}`
      const existing = byId.get(key)
      // Prefer the live file (it says whether the batch still exists).
      if (!existing || existing.source === 'ledger') byId.set(key, row)
    }
    return [...byId.values()].sort((a, b) =>
      String(a.closedAt ?? '').localeCompare(String(b.closedAt ?? '')),
    )
  })()
  const emptyBatches = closedBatches.filter((batch) => batch.produced === 0)
  let emptyStreak = 0
  for (let i = closedBatches.length - 1; i >= 0; i -= 1) {
    if (closedBatches[i].produced !== 0) break
    emptyStreak += 1
  }
  const badConfigValues = configValueWarnings(cwd)
  const badSkills = skillFileIssues(cwd)
  const drift = ignoreDrift(cwd)
  const gitLeaks = (() => {
    const root = discoverProjectRoot(cwd, { home: os.homedir() })
    if (!exists(layout('project', { cwd: root }).root)) return []
    return ignoredInGit(root)
  })()
  const ignoreDriftEntries =
    drift.missing.length > 0
      ? [
          {
            file: drift.file,
            missing: drift.missing,
            note: `${drift.file} is missing machine-local entries: ${drift.missing.join(', ')} — run \`nebis init\` to add them`,
          },
        ]
      : []
  const duplicateIds = duplicateMemoryIds(cwd)
  for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
    listProposals(activeScope, bucket, {
      cwd,
      onError: (err) => unreadableProposals.push({ file: err.file, bucket: err.bucket, message: err.message }),
    })
  }
  // A pending proposal whose cited run is gone can only fail at accept, where
  // the message is `replay-run-missing` — which says nothing about the file
  // having been deleted (by an older gc, or by hand). Name it here instead.
  const danglingReplay = listProposals(activeScope, 'pending', { cwd })
    .map((proposal) => {
      const runId = proposal?.replay?.runId
      if (typeof runId !== 'string' || runId === '') return null
      let run = null
      try {
        run = readReplayRun(activeScope, runId, { cwd })
      } catch {
        run = null
      }
      return run ? null : { id: proposal.id, runId }
    })
    .filter(Boolean)
  // A merged skill change is supposed to be undoable — that is what
  // `proposal rollback` and `audit --rollback` exist for. One whose stored
  // `beforeHash` body is missing, or is itself unrestorable (a body written
  // before the frontmatter rule), silently is not: the merge is permanent and
  // nothing said so.
  // A merged change whose skill is gone: the store says a change is live, the
  // store also says the skill does not exist. `proposal rollback` reports
  // `skill … is missing` on the attempt; nothing said it beforehand.
  const memoryIds = new Set(
    readMemory(activeScope, { cwd, home: os.homedir(), onError: () => {} })
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry) => entry.id),
  )
  const vanishedMerges = listProposals(activeScope, 'merged', { cwd })
    .map((proposal) => {
      if (proposal?.scope === 'skill' && typeof proposal.afterHash === 'string') {
        return readSkill(activeScope, proposal.target, { cwd }) === null
          ? { id: proposal.id, kind: 'skill', target: proposal.target, expected: proposal.afterHash }
          : null
      }
      // A memory claim has no version history: if the row is gone, nothing in the
      // store can bring it back, and the audit would otherwise report it as an
      // unread live claim.
      if (proposal?.scope === 'memory' && typeof proposal.memoryId === 'string') {
        return memoryIds.has(proposal.memoryId)
          ? null
          : { id: proposal.id, kind: 'memory', target: proposal.memoryId, expected: null }
      }
      return null
    })
    .filter(Boolean)

  const unrollbackable = listProposals(activeScope, 'merged', { cwd })
    .filter((proposal) => proposal?.scope === 'skill' && typeof proposal.beforeHash === 'string')
    .map((proposal) => {
      let shown = null
      try {
        shown = showVersion(activeScope, proposal.target, proposal.beforeHash, { cwd })
      } catch {
        shown = null
      }
      if (shown === null) return { id: proposal.id, target: proposal.target, beforeHash: proposal.beforeHash, reason: 'missing' }
      if (!shown.restorable) {
        return {
          id: proposal.id,
          target: proposal.target,
          beforeHash: proposal.beforeHash,
          reason: 'unrestorable',
          detail: shown.problems[0] ?? null,
        }
      }
      return null
    })
    .filter(Boolean)
  // A pending proposal whose target now exists cannot be accepted: `accept` refuses
  // it as add-over-existing, and the reviewer only finds out at that point. Two
  // agents reflecting on overlapping evidence file these routinely.
  const blockedPending = listProposals(activeScope, 'pending', { cwd })
    .filter((proposal) => proposal?.scope === 'skill' && proposal.action === 'add')
    .filter((proposal) => readSkill(activeScope, proposal.target, { cwd }) !== null)
    .map((proposal) => ({ id: proposal.id, target: proposal.target }))

  const kernelOnPath = resolveOnPath('nebis')
  const pluginMissing = rows.filter((r) => r.status === 'plugin-not-installed')
  const neverTriggered = rows.filter((r) => r.verdict === 'configured-never-triggered')
  // An adapter that is wired but not fully verified is the one worth saying out
  // loud: the loop depends on it, and the gap says what has not been proven.
  const inUseUnverified = rows.filter(
    (r) => r.verified < 4 && (r.verdict === 'live' || r.verdict === 'configured-never-triggered'),
  )

  const defects = {
    // Not on PATH means every wired hook fails silently: the loop records
    // nothing, ever. That is a bigger problem than a missing plugin, and it used
    // to be a line under the header while the verdict counted only plugins.
    kernelNotOnPath: kernelOnPath
      ? []
      : [{ path: null, warning: KERNEL_PATH_WARNING, advice: KERNEL_PATH_ADVICE }],
    pluginNotInstalled: pluginMissing.map((r) => r.id),
    configuredNeverTriggered: neverTriggered.map((r) => r.id),
    pendingInOtherScopes: pendingElsewhere,
    pendingMissingReplay: danglingReplay,
    unreadableProposals,
    mergeConflicts,
    gitignoreIneffective: gitLeaks,
    expiredClaims,
    scheduledClaims,
    teamKnowledge: team.problems,
    danglingTeamLinks: danglingTeam,
    ignoreDrift: ignoreDriftEntries,
    unreadableBatch,
    unparsableConfig: brokenConfig,
    invalidConfigValues: badConfigValues,
    emptyBatches,
    emptyStreak,
    unusableSkills: badSkills,
    duplicateMemoryIds: duplicateIds,
    unreadableMemory,
    droppedTurns: drops,
    unrollbackable,
    blockedPending,
    vanishedMerges,
    reflectionDue: Boolean(batch),
  }
  const problemSummary = summarizeProblems(defects)
  const asText = [
    `nebis ${VERSION}  (kernel @nebis/cli)`,
    kernelOnPath
      ? `binary on PATH: ${kernelOnPath}`
      : 'binary on PATH: NOT FOUND — every hook below would fail silently',
    // The verdict first: with several problems the warnings sit below two
    // tables and a page of adapter notes, so "is anything wrong?" needed a
    // scroll. This line answers it.
    // Availability, not a fault: how many of the known adapters this machine can
    // use, and which are missing. The verdict below is then about things that are
    // actually wrong.
    `adapters: ${
      rows.length - pluginMissing.length
    }/${rows.length} available` +
      (pluginMissing.length > 0 ? ` (${pluginMissing.map((r) => r.id).join(', ')} not installed)` : ''),
    ...(team.configured
      ? [
          `team: ${
            team.usable
              ? `${oneLine(team.manifest.name)}${team.manifest.version ? ` ${oneLine(team.manifest.version)}` : ''} — ${team.skills.length} skill(s) from ${oneLine(team.root)}`
              : `configured but unusable — see below (${oneLine(team.root)})`
          }`,
        ]
      : []),
    `problems: ${
      problemSummary.total === 0
        ? 'none'
        : `${problemSummary.total} — ${problemSummary.groups.map((group) => `${group.label} ${group.count}`).join(', ')}`
    }`,
    '',
    'adapter            tier  source    pkg version  s r e 2e  status',
    ...rows.map(
      (r) =>
        `${r.label.padEnd(18)} ${r.tier.padEnd(5)} ${r.source.padEnd(9)} ${(r.packageVersion ?? '-').padEnd(12)} ${verificationBadge(r.verification)}   ${r.verdict}${r.lastSeen ? `  last=${r.lastSeen}` : ''}`,
    ),
    '',
    `skills: ${budget.skills} visible (${Object.entries(budget.skillsByScope)
      .map(([scope, count]) => `${scope} ${count}`)
      .join(', ')}) / ${Number(config.MAX_SKILLS) > 0 ? Number(config.MAX_SKILLS) : 15} max`,
    `description budget: ${budget.descPct.toFixed(2)}% / ${budget.descBudgetPct}% (${budget.descChars} chars)${budget.descOver ? '  OVER' : ''}`,
    `memory skill budget: ${(budget.memoryRatio * 100).toFixed(2)}% / ${(budget.memoryBudgetRatio * 100).toFixed(0)}% (${budget.memoryTokens} tokens)${budget.memoryOver ? '  OVER' : ''}${budget.memoryBudgetReachable ? '' : `  (unreachable: the renderer caps at ${(budget.memoryCapRatio * 100).toFixed(2)}%)`}`,
    ...(budget.memoryDropped > 0
      ? [
          `memory overflow: ${budget.memoryRendered} of ${mergedMemory} merged entries reach the skill; ${budget.memoryDropped} older one(s) do not`,
        ]
      : []),
    '',
    batch
      ? `reflection: due — ${batch.id} (${Array.isArray(batch.records) ? batch.records.length : 0} record(s), open ${batchAge(batch)?.label ?? '?'}, attempt ${batch.attempts ?? 0}); run \`nebis reflect\``
      : batchProblems.length > 0
        ? 'reflection: unknown — batch.json could not be read'
        : 'reflection: none due',
    '',
    ...(kernelOnPath
      ? []
      : [
          'WARNING — the nebis binary is not on PATH, so every wired hook fails silently:',
          `  ${KERNEL_PATH_ADVICE}`,
          '',
        ]),
    ...(mergeConflicts.length > 0
      ? [
          // The heading carries the advice: an indented sentence below it is
          // compared word by word against --json, and this is guidance rather
          // than data. Ending it with `:` is what marks it as a heading.
          'WARNING — a git merge conflict is left in the store; resolve the files by hand (the kernel reads neither side, and a conflicted skill is not exported):',
          ...mergeConflicts.map((item) => `  ${oneLine(item.file)}  <<<<<<< at line ${item.line}`),
          '',
        ]
      : []),
    ...(gitLeaks.length > 0
      ? [
          'WARNING — these machine-local paths are not ignored by git, so a commit would share a counter or an append-only log:',
          ...gitLeaks.map((entry) => `  .nebis/${entry}`),
          '  check for a later negation rule, a repository-level .gitignore, or a file added before the rule',
          '',
        ]
      : []),
    ...(ignoreDriftEntries.length > 0
      ? [`note — ${ignoreDriftEntries[0].note}`, '']
      : []),
    ...(expiredClaims.length > 0
      ? [
          // The heading carries the fix on purpose: an indented sentence below
          // it is compared word by word against --json, and this is guidance.
          'WARNING — memory claims past their validUntil are no longer rendered into the skill; retire or amend them:',
          ...expiredClaims.map(
            (item) => `  ${item.scope}/${item.id ?? '?'}  until ${item.validUntil ?? '?'}  ${item.claim}`,
          ),
          '',
        ]
      : []),
    ...(scheduledClaims.length > 0
      ? [
          'note — memory claims whose validFrom is still in the future are not rendered yet:',
          ...scheduledClaims.map((item) => `  ${item.scope}/${item.id ?? '?'}  from ${item.validFrom ?? '?'}`),
          '',
        ]
      : []),
    ...(inUseUnverified.length > 0
      ? [
          'note — adapters in use whose behaviour has not been fully verified (`nebis adapters` has the levels):',
          ...inUseUnverified.map(
            (r) => `  ${r.label}  ${r.verified}/4${r.gaps[0] ? `  ${oneLine(r.gaps[0])}` : ''}`,
          ),
          '',
        ]
      : []),
    ...(danglingTeam.length > 0
      ? [
          // The heading carries the fix: an indented advice line is compared
          // word by word against --json, and this is guidance, not data.
          'WARNING — team links that point at a skill the source no longer publishes (run `nebis export --write` to prune them):',
          ...danglingTeam.map((item) => `  ${oneLine(item.skill)}  ${oneLine(item.dest)}`),
          '',
        ]
      : []),
    ...((team.revoked ?? []).length > 0
      ? [
          'note — the team source has withdrawn skill(s); links to them will be pruned by `nebis export --write`:',
          ...team.revoked.map((item) => `  ${oneLine(item.name)}${item.reason ? `  (${oneLine(item.reason)})` : ''}`),
          '',
        ]
      : []),
    ...((team.deprecated ?? []).length > 0
      ? [
          'note — the team source marks skill(s) deprecated; they still load:',
          ...team.deprecated.map((item) => `  ${oneLine(item.name)}${item.reason ? `  (${oneLine(item.reason)})` : ''}`),
          '',
        ]
      : []),
    ...(team.problems.length > 0
      ? [
          'WARNING — the team knowledge source needs attention:',
          ...team.problems.map((item) => `  ${oneLine(item.detail)}  (${oneLine(item.file)})`),
          '',
        ]
      : []),
    ...(unreadableBatch.length > 0
      ? [
          'WARNING — batch.json could not be read, so whether a reflection is open is unknown:',
          ...unreadableBatch.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`),
          '',
        ]
      : []),
    ...(pluginMissing.length > 0
      ? [
          'missing adapter packages:',
          ...pluginMissing.map((r) => `  ${r.label}: npm i -D ${r.packageName ?? '@nebis/<adapter>'}`),
          '',
        ]
      : []),
    ...(neverTriggered.length > 0
      ? [
          // "never triggered" overstates what `recorded: 0` proves: the queue is
          // pruned by age, so an adapter that fired months ago looks the same.
          'WARNING — configured, but the queue holds no record of it firing:',
          ...neverTriggered.map((r) => `  ${r.label}${r.note ? `  (${r.note})` : ''}`),
          '',
        ]
      : []),
    ...(blockedPending.length > 0
      ? [
          'WARNING — pending proposals whose target now exists (accept will refuse them):',
          ...blockedPending.map((item) => `  ${item.id}  ${item.target}`),
          '  reject them, or re-propose against the current body as an amend',
          '',
        ]
      : []),
    ...(vanishedMerges.length > 0
      ? [
          'WARNING — merged changes whose result no longer exists:',
          ...vanishedMerges.map(
            (item) =>
              `  ${item.id}  ${item.kind === 'memory' ? 'memory claim' : 'skill'} ${item.target}` +
              (item.expected ? `  (expected body ${item.expected})` : ''),
          ),
          // The merged body was never stored — `writeSkill` versions the body it
          // replaces. What is recoverable is the pre-merge body, which is exactly
          // the rollback target, so the advice names that rather than "restore it".
          '  a skill body is not kept once merged, but its pre-merge body is — recreate it with ' +
            '`versions <skill> --show/--restore`; a memory claim has no history, so restore or',
          '  retire it by hand, then roll the merge record back',
          '',
        ]
      : []),
    ...(unrollbackable.length > 0
      ? [
          'WARNING — merged skill changes that cannot be rolled back:',
          ...unrollbackable.map(
            (item) =>
              `  ${item.id}  ${item.target}  beforeHash ${item.beforeHash} is ${item.reason}` +
              (item.detail ? ` (${item.detail})` : ''),
          ),
          '  repair with `versions <skill> --show <hash>` and a fresh proposal, or reject the merge',
          '',
        ]
      : []),
    ...(drops.length > 0
      ? [
          `WARNING — ${drops.length} turn(s) were dropped in the last 7 days (not recorded):`,
          ...Object.entries(dropsByReason).map(([reason, count]) => `  ${reason}  ${count}`),
          '',
        ]
      : []),
    ...(unreadableMemory.length > 0
      ? [
          'WARNING — memory.jsonl could not be read; the budget below counts what parses:',
          ...unreadableMemory.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`),
          '',
        ]
      : []),
    ...(duplicateIds.length > 0
      ? [
          'WARNING — memory rows sharing an id (amending one would retire the other):',
          ...duplicateIds.map((item) => `  ${item.scope}/${item.id}  ${item.count} merged rows`),
          '',
        ]
      : []),
    ...(badSkills.length > 0
      ? [
          'WARNING — skills the agent cannot use:',
          ...badSkills.map(
            (item) =>
              `  ${item.scope}/${item.name}  ${item.detail}`,
          ),
          '',
        ]
      : []),
    ...(emptyBatches.length > 0
      ? [
          // A recovered loop is history, not a warning: the same words for a
          // current problem and a past one would make the line stop meaning
          // anything.
          (emptyStreak > 0
            ? `WARNING — ${emptyBatches.length} reflection batch(es) closed without a proposal, the last ${emptyStreak} of them consecutively:`
            : `note — ${emptyBatches.length} reflection batch(es) closed without a proposal earlier; later batches produced something:`),
          ...emptyBatches
            .slice(-3)
            .map((batch) => `  ${batch.id}  ${batch.records} record(s), closed ${batch.closedAt ?? 'unknown'}`),
          '',
        ]
      : []),
    ...(badConfigValues.length > 0
      ? [
          'WARNING — config values that will be ignored:',
          ...badConfigValues.map(
            (item) => `  ${item.key} = ${JSON.stringify(item.value)} in ${oneLine(item.file)} (${oneLine(item.problem)})`,
          ),
          '',
        ]
      : []),
    ...(brokenConfig.length > 0
      ? [
          'WARNING — config file(s) that do not parse; every threshold is at its default:',
          ...brokenConfig.map((item) => `  ${oneLine(item.file)}`),
          '',
        ]
      : []),
    ...(unreadableProposals.length > 0
      ? [
          'WARNING — proposal files that could not be read:',
          ...unreadableProposals.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`),
          '',
        ]
      : []),
    ...(danglingReplay.length > 0
      ? [
          'WARNING — pending proposals cite a replay run that no longer exists:',
          ...danglingReplay.map((item) => `  ${item.id} -> ${item.runId}  (re-run the task or reject the proposal)`),
          '',
        ]
      : []),
    ...(pendingElsewhere.length > 0
      ? [
          'WARNING — pending proposals in another scope are not shown by default:',
          ...pendingElsewhere.map((entry) => `  ${entry.scope}: ${entry.count}  (nebis proposal list --scope ${entry.scope})`),
          '',
        ]
      : []),
    ...rows
      .filter((r) => r.notes.length > 0 || r.status !== 'configured')
      .flatMap((r) => [`${r.label}:`, ...r.notes.map((n) => `  - ${n}`), ...(r.resume ? [`  resume: ${r.resume}`] : [])]),
  ].join('\n')

  out(
    {
      kernel: {
        version: VERSION,
        package: '@nebis/cli',
        onPath: kernelOnPath,
        // Hooks invoke `nebis record`; if that does not resolve, the loop is
        // dead and every adapter reports configured-never-triggered forever.
        pathWarning: kernelOnPath ? null : KERNEL_PATH_WARNING,
        pathAdvice: kernelOnPath ? null : KERNEL_PATH_ADVICE,
      },
      adapters: rows,
      budget,
      queueByTool,
      reflectionDue: Boolean(batch),
      batch: { ...summarizeBatch(batch), ageHours: batch ? (batchAge(batch)?.hours ?? null) : null },
      defects,
      problems: problemSummary,
      // The external level as its own field, not only as a defect when it is
      // broken: a script asking "is team knowledge available here" should not
      // have to infer absence from an empty defects array.
      team: {
        configured: team.configured,
        usable: team.usable,
        root: team.root,
        id: team.manifest?.id ?? null,
        name: team.manifest?.name ?? null,
        version: team.manifest?.version ?? null,
        skills: team.skills.map((skill) => skill.name),
        revoked: team.revoked ?? [],
        deprecated: team.deprecated ?? [],
        problems: team.problems,
      },
    },
    flags.json,
    asText,
  )
}

function cmdAdapters(flags, cwd) {
  const adapters = allAdapters({ cwd, kernelRoot: KERNEL_ROOT })

  if (flags.apply || flags.uninstall) {
    const selected = flags.tool
      ? adapters.filter((a) => a.id === flags.tool || a.label === flags.tool)
      : adapters
    if (selected.length === 0) die(`unknown --tool: ${flags.tool}`, 2)

    // Hooks are a personal tool preference, not a project asset. Defaulting to
    // the user scope keeps `--apply` from silently editing a config that gets
    // committed and forced on the rest of the team.
    const scope = flags.scope ?? 'user'
    if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`, 2)
    if (scope === 'project') assertProjectDirectory(scope, cwd)
    const home = os.homedir()
    // A project hook belongs at the repo root, not the subdirectory a shell
    // happened to start in.
    const planCwd = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd

    const plans = selected.map((a) =>
      flags.uninstall
        ? planUnwiring(a, { cwd: planCwd, home, scope })
        : planWiring(a, { cwd: planCwd, home, scope, command: flags.command, kernelRoot: KERNEL_ROOT }),
    )
    const results = plans.map((plan) =>
      // `--uninstall` takes its own backups back out: it says "remove what nebis put
      // here", and a trail of `.nebis-*.bak` files is part of what it put there.
      applyPlan(plan, { write: flags.write, pruneBackups: Boolean(flags.uninstall) }),
    )

    // `action` describes the intent; `error` says the write did not happen. A failed
    // backup leaves the plan `update` with `applied: false`, and counting it as
    // written would report a file changed that is untouched.
    const errors = results.filter((r) => r.action === 'error' || r.error)
    const changed = results.filter(
      (r) => !r.error && ['create', 'update', 'remove'].includes(r.action),
    )

    const verb = flags.uninstall ? 'unwiring' : 'wiring'
    const lines = [
      flags.write ? `${verb} hooks (files written)` : `${verb} plan (dry run — add --write to apply)`,
      `scope: ${scope}`,
      '',
      ...results.map(formatPlan),
      '',
      changed.length === 0 && errors.length === 0
        ? 'nothing to change.'
        : flags.write
          ? `${changed.length} file(s) written; a .nebis-<ts>.bak backup was left beside each.`
          : `${changed.length} file(s) would change. Re-run with --write to apply.`,
    ]
    if (errors.length > 0) lines.push('', `${errors.length} adapter(s) refused — see the reason above.`)
    for (const failure of results.filter((r) => r.error)) lines.push(`  ${failure.label}: ${failure.error}`)
    const backups = results.filter((r) => r.backup).map((r) => r.backup)
    if (backups.length > 0) lines.push('', ...backups.map((b) => `backup: ${b}`))
    const pruned = results.reduce((sum, r) => sum + (r.prunedBackups ?? 0), 0)
    if (pruned > 0) {
      lines.push('', `${pruned} earlier .nebis-*.bak backup(s) removed; the file as it was before nebis is kept`)
    }

    out(
      {
        scope,
        dryRun: !flags.write,
        uninstall: Boolean(flags.uninstall),
        plans: results.map((r) => ({
          id: r.id,
          action: r.action,
          file: r.file ?? null,
          command: r.command ?? null,
          reason: r.reason ?? null,
          // How many hook entries an unwiring removed: the text view says it, and
          // a script reading the JSON should not have to infer it from the action.
          removed: Number.isInteger(r.removed) ? r.removed : null,
          verified: r.verified ?? null,
          documented: r.documented ?? null,
          needsTrust: r.needsTrust ?? false,
          note: r.note ?? null,
          applied: r.applied ?? false,
          backup: r.backup ?? null,
        })),
      },
      flags.json,
      lines.join('\n'),
    )
    if (errors.length > 0) process.exit(5)
    return
  }

  // The listing used to ignore `--tool` entirely: `adapters --tool nope` printed
  // all six rows and exited 0 while `adapters --apply --tool nope` refused the
  // same value — one command, two answers. Filtering is the honest reading of the
  // flag, and an id that matches nothing is a bad invocation here too.
  const listed = flags.tool
    ? adapters.filter((a) => a.id === flags.tool || a.label === flags.tool)
    : adapters
  if (flags.tool && listed.length === 0) {
    die(`unknown --tool: ${flags.tool} (known: ${adapters.map((a) => a.id).join(', ')})`, 2)
  }

  // `inspect` is what carries the verification matrix and the gaps; `allAdapters`
  // alone knows the tier but not what has been exercised.
  const inspected = inspectAll({ cwd, kernelRoot: KERNEL_ROOT })
  const rows = listed.map((a) => {
    const detail = inspected.find((row) => row.id === a.id)
    return {
      id: a.id,
      label: a.label,
      tier: a.tier,
      mechanism: a.mechanism,
      source: a.source,
      package: a.packageName,
      version: a.packageVersion,
      resume: a.resume,
      verification: detail?.verification ?? { schema: false, runtime: false, events: false, e2e: false },
      verified: detail?.verified ?? 0,
      verifiedOn: detail?.verifiedOn ?? null,
      gaps: detail?.gaps ?? [],
    }
  })
  out(
    rows,
    flags.json,
    [
      'id                  tier  mechanism  source    pkg version  s r e 2e',
      ...rows.map(
        (r) =>
          `${r.id.padEnd(20)} ${r.tier.padEnd(5)} ${r.mechanism.padEnd(10)} ${r.source.padEnd(9)} ${(r.version ?? '-').padEnd(10)} ${verificationBadge(r.verification)} ${r.resume ?? ''}`,
      ),
      '',
      's=schema  r=runtime  e=events  2e=end to end — checks actually performed on this machine',
      'a dot is "not verified", not "broken"; `nebis doctor` names what is missing',
      '',
      'run `nebis adapters --apply` to see what wiring would change',
    ].join('\n'),
  )
}

/**
 * A proposal id may exist in exactly one bucket. `moveProposal` writes the
 * destination before unlinking the source, so a crash in between leaves the id
 * in two buckets; replaying `accept` on that duplicate would apply the change
 * twice. Both entry points refuse an id that already left `pending`.
 */
/**
 * Where else a proposal id lives, as the scope that has it.
 *
 * `proposal show/accept/reject/rollback` answered `no proposal p-…` for one filed
 * in the other scope — the same "missing item vs missing flag" confusion `usage`
 * and `versions` had. One lookup for all four.
 */
function proposalElsewhere(id, scope, cwd) {
  for (const other of ['project', 'user', 'builtin']) {
    if (other === scope) continue
    for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
      if (listProposals(other, bucket, { cwd }).some((proposal) => proposal?.id === id)) {
        return { scope: other, bucket }
      }
    }
  }
  return null
}

/** The "not here" message, with the scope that has it when there is one. */
function noProposalHere(id, scope, cwd) {
  const other = proposalElsewhere(id, scope, cwd)
  return other
    ? `no proposal ${id} in ${scope} scope; it is ${other.bucket} in ${other.scope} — re-run with --scope ${other.scope}`
    : `no proposal ${id} in ${scope} scope`
}

function settledCopy(scope, id, cwd) {
  for (const bucket of ['merged', 'rolled_back', 'rejected']) {
    const found = listProposals(scope, bucket, { cwd }).find((proposal) => proposal?.id === id)
    if (found) return { bucket, proposal: found }
  }
  return null
}

/**
 * Pending proposals that the current scope cannot show.
 *
 * The store is layered and `proposal list` reads one layer, so a user-scope
 * backlog was invisible from inside a project: the loop could sit with an
 * unreviewed proposal and every command said zero.
 */
function pendingInOtherScopes(scope, cwd) {
  return ['project', 'user', 'builtin']
    .filter((other) => other !== scope)
    .map((other) => ({ scope: other, count: listProposals(other, 'pending', { cwd }).length }))
    .filter((entry) => entry.count > 0)
}

// A skill body may be up to 256 KiB. Printing all of it in a terminal buries
// the review it is meant to support; `--json` still carries the whole thing.
const PATCH_PREVIEW_LINES = 40
const PATCH_PREVIEW_CHARS = 4000

function previewPatch(text) {
  const lines = text.split('\n')
  if (lines.length <= PATCH_PREVIEW_LINES && text.length <= PATCH_PREVIEW_CHARS) return text
  const shown = lines.slice(0, PATCH_PREVIEW_LINES).join('\n').slice(0, PATCH_PREVIEW_CHARS)
  // Count what was actually cut: the limit can bite on characters inside the
  // first line, so subtracting the line budget would report a negative number.
  const shownLines = shown.split('\n').length
  const restLines = Math.max(0, lines.length - shownLines)
  return (
    `${shown}\n[... ${restLines} more line(s) and ` +
    `${Math.max(0, text.length - shown.length)} character(s); use --json for the full body]`
  )
}

function cmdProposal(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const config = loadConfig(cwd)
  const action = args[0] ?? 'list'
  const id = args[1]

  if (action === 'list') {
    const broken = []
    const read = (bucket) => listProposals(scope, bucket, { cwd, onError: (err) => broken.push(err) })
    const pending = read('pending')
    const merged = read('merged')
    const rejected = read('rejected')
    const rolledBack = read('rolled_back')
    const elsewhere = pendingInOtherScopes(scope, cwd)
    // `rejected (0)` while a file sits in rejected/ reads as an empty bucket. The
    // unreadable files are named at the bottom, but the count has to admit them
    // where it is read.
    const heading = (bucket, count, label = bucket) => {
      const hidden = broken.filter((err) => err.bucket === bucket).length
      return hidden > 0 ? `${label} (${count}, ${hidden} unreadable)` : `${label} (${count})`
    }
    out(
      {
        // `scope` on a proposal means the *kind* of change (`skill`/`memory`); the
        // store it lives in had no name in this payload at all, so a script
        // filtering proposals by `scope === 'user'` silently matched nothing — the
        // exact confusion this kernel's own code hit once. `storeScope` is the
        // unambiguous one, and every `scope` field below keeps its old meaning.
        storeScope: scope,
        pending,
        merged,
        rejected,
        rolledBack,
        elsewhere,
        // `bucket` makes the count attributable: "rejected (0)" while a file sits
        // in rejected/ is only understandable next to the bucket it could not be
        // read from.
        unreadable: broken.map((err) => ({
          file: err.file,
          bucket: err.bucket ?? null,
          message: err.message,
        })),
      },
      flags.json,
      [
        heading('pending', pending.length),
        ...pending.map((p) => {
          // `high` alone sends the reviewer into every file to find out whether
          // this is routine (`replay-missing`) or serious (evidence citing a
          // session nobody saw). The reason is one short field; put it here.
          const why = Array.isArray(p.escalate) && p.escalate.length > 0 ? `  [${p.escalate.join(' ')}]` : ''
          // `claim` is agent-written and can carry a newline; `proposal list` is the
          // human gate's index, where a forged line reads as kernel output.
          return `  ${p.id}  ${String(p.risk ?? '?').padEnd(4)}  ${p.scope}/${p.action}  ${p.target}  ${oneLine(p.claim)}${why}`
        }),
        '',
        heading('merged', merged.length),
        ...merged.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
        '',
        heading('rejected', rejected.length),
        ...rejected.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}  ${p.reason ?? ''}`),
        '',
        heading('rolled_back', rolledBack.length, 'rolled back'),
        ...rolledBack.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
        ...(elsewhere.length > 0
          ? ['', `pending in other scopes: ${elsewhere.map((e) => `${e.scope}=${e.count}`).join(', ')}  (add --scope <name> to review them)`]
          : []),
        ...(broken.length > 0
          ? [
              '',
              `WARNING — ${broken.length} proposal file(s) could not be read and are not listed:`,
              ...broken.map((err) => `  ${oneLine(err.file)}  (${oneLine(err.message)})`),
            ]
          : []),
      ].join('\n'),
    )
    return
  }

  if (!id) die(`proposal ${action} requires an id`, 2)
  try {
    assertProposalId(id)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }

  if (action === 'show') {
    const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
    const found = buckets
      .flatMap((bucket) => listProposals(scope, bucket, { cwd }).map((proposal) => ({ ...proposal, bucket })))
      .find((proposal) => proposal.id === id)
    if (!found) die(noProposalHere(id, scope, cwd), 2)
    out(
      { bucket: found.bucket, storeScope: scope, proposal: found },
      flags.json,
      [
        `${found.id}  ${found.bucket}  ${found.scope}/${found.action}  ${found.target}`,
        // Each bucket now carries the time it was decided; show whichever applies,
        // so "when" never has to be read out of the ledger by hand.
        found.ts
          ? [
              `created: ${found.ts}`,
              found.appliedAt ? `applied: ${found.appliedAt}` : null,
              found.rejectedAt ? `rejected: ${found.rejectedAt}` : null,
              found.rolledBackAt ? `rolled back: ${found.rolledBackAt}` : null,
            ]
              .filter(Boolean)
              .join('  ')
          : null,
        `claim: ${oneLine(found.claim)}`,
        `risk: ${found.risk ?? '?'}${found.escalate?.length ? ` (${found.escalate.join(', ')})` : ''}`,
        `evidence: ${(found.evidence ?? []).map((entry) => `${oneLine(entry.session)}:${entry.step}:${entry.signal}`).join(', ')}`,
        `replay: ${found.replay ? JSON.stringify(found.replay) : 'none'}`,
        found.forced
          ? `forced: yes — overrode ${(found.overrode ?? []).join(', ') || 'nothing recorded'}`
          : null,
        found.patch?.after ? `\n--- patch.after ---\n${previewPatch(found.patch.after)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    return
  }

  const release = acquireStoreLock(scope, { cwd })
  try {
  if (action === 'accept') {
    const proposal = listProposals(scope, 'pending', { cwd }).find((p) => p.id === id)
    if (!proposal) {
      // "Already merged" is the settled case the exit-code table reserves `4`
      // for; an id that exists nowhere is a bad invocation (`2`). Both used to
      // be a plain `die`, which reported `1` and told the caller nothing.
      const done = settledCopy(scope, id, cwd)
      if (done) die(`${id} is already ${done.bucket}; nothing to accept`, 4)
      die(noProposalHere(id, scope, cwd), 2)
    }
    if (proposal.id !== id) die(`proposal ${id} is stored under a different id (${proposal.id})`, 3)
    const settled = settledCopy(scope, id, cwd)
    if (settled) {
      die(
        `${id} is already ${settled.bucket}; the pending copy is a duplicate (an interrupted move). ` +
          `Inspect ${id}.json in both directories before deleting either`,
        4,
      )
    }

    try {
      assertProposalShape(proposal)
    } catch (err) {
      if (err instanceof ValidationError) {
        moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
        die(`${id} rejected: ${err.message}`, 3)
      }
      throw err
    }

    const replayRun = hydrateReplay(scope, proposal, { cwd, strict: false })

    let risk
    try {
      risk = classify(proposal, config)
    } catch (err) {
      if (err instanceof RiskError) {
        moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
        die(`${id} rejected: ${err.message}`, 3)
      }
      throw err
    }
    let currentSkill = null
    if (proposal.scope === 'skill') {
      try {
        assertProposalSkillName(proposal.target)
      } catch (err) {
        if (err instanceof ValidationError) {
          moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
          die(`${id} rejected: ${err.message}`, 3)
        }
        throw err
      }
      currentSkill = readSkill(scope, proposal.target, { cwd })
      const reject = (reason) => {
        moveProposal(scope, id, 'pending', 'rejected', { reason }, { cwd })
        die(`${id} rejected: ${reason}`, 3)
      }
      if (proposal.action === 'add' && currentSkill) {
        reject('add-over-existing: the target now exists; re-propose it as amend')
      }
      if (proposal.action === 'amend' && !currentSkill) {
        reject(`amend target does not exist: ${proposal.target}`)
      }
      if ((proposal.baseHash === null || proposal.baseHash === undefined) && currentSkill) {
        reject('base hash is null but the target exists')
      }
      if (proposal.baseHash) {
        if (!currentSkill) reject(`base hash ${proposal.baseHash} was recorded but the target is missing`)
        if (currentSkill.hash.slice(0, 12) !== proposal.baseHash) {
          reject(
            `base hash mismatch: current ${currentSkill.hash.slice(0, 12)} != proposal ${proposal.baseHash}; the skill changed since the proposal`,
          )
        }
      }
    }
    // Preset changes are never applied, so `--force` must not be a prerequisite
    // for getting rid of one: free the slot and say why, before the risk gate.
    if (proposal.scope === 'preset') {
      moveProposal(
        scope,
        id,
        'pending',
        'rejected',
        { reason: 'preset-changes-are-never-applied: edit the profile yourself' },
        { cwd },
      )
      die(`${id} rejected: preset changes are never applied by the kernel — edit the profile yourself`, 4)
    }

    const usage = {
      ...(proposal.scope === 'skill' ? skillDescriptionUsage(scope, cwd, config) : {}),
      ...observedSessions(scope, cwd),
    }
    if (proposal.scope === 'skill' && proposal.action === 'add' && !currentSkill) usage.skills += 1
    risk = classify(proposal, config, usage)

    if (risk.risk === 'high' && !flags.force) {
      die(`${id} is high risk (${risk.escalate.join(', ') || 'rule'}) — needs a human; re-run with --force after reviewing`, 3)
    }
    const gate = passesGate(proposal, config, replayRun)
    if (!gate.pass && !flags.force) die(`${id} blocked by replay gate: ${gate.reason}`, 3)
    const overrideReason = flags.force
      ? [
          ...(risk.risk === 'high' ? [`risk:${risk.escalate.join('+') || 'rule'}`] : []),
          ...(gate.pass ? [] : [`gate:${gate.reason}`]),
        ]
      : []

    let beforeHash = null
    let afterHash = null
    let memoryId = null
    if (proposal.scope === 'skill') {
      const text = proposal.patch?.after
      if (!text) die(`${id} has no patch.after to apply`)
      try {
        const written = writeSkill(scope, proposal.target, text, { reason: `proposal:${id}` }, { cwd })
        beforeHash = written.before
        afterHash = written.after
      } catch (err) {
        if (err instanceof ValidationError) {
          // Defence in depth: `assertProposalShape` above already refuses an
          // unusable body, so nothing reaches here today. It stays because
          // `writeSkill` guards every writer, and a body that can never be
          // applied must not keep a pending slot — the same reason the seven
          // refusals above move the proposal to `rejected/` before they die.
          moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
          die(`${id} rejected: ${err.message}`, 3)
        }
        // A read-only or full store is a normal failure, not a bug: print the
        // cause instead of a stack trace, and say where the proposal stands.
        die(
          `${id} not applied: could not write skill ${proposal.target} (${err.code ?? err.message}). ` +
            `The proposal is still pending; fix the store and re-run.`,
          2,
        )
      }
    } else if (proposal.scope === 'memory') {
      if (proposal.action === 'add') {
        const entry = appendMemory(
          scope,
          {
            claim: proposal.claim,
            evidence: proposal.evidence,
            status: 'merged',
            proposal: id,
            kind: proposal.kind ?? 'fact',
            project: proposal.project ?? discoverProjectRoot(cwd, { home: os.homedir() }),
            // Optional lifecycle: absent means "always applied, no known end".
            ...(proposal.tags === undefined ? {} : { tags: proposal.tags }),
            ...(proposal.validFrom === undefined ? {} : { validFrom: proposal.validFrom }),
            ...(proposal.validUntil === undefined ? {} : { validUntil: proposal.validUntil }),
          },
          { cwd },
        )
        memoryId = entry.id
      } else if (proposal.action === 'amend') {
        const amended = amendMemory(scope, proposal, { cwd })
        if (amended.error) {
          moveProposal(scope, id, 'pending', 'rejected', { reason: amended.error }, { cwd })
          die(`${id} rejected: ${amended.error}`, 3)
        }
        memoryId = amended.id
      } else if (proposal.action === 'retire') {
        const retired = retireMemory(scope, proposal, { cwd })
        if (retired.error) {
          moveProposal(scope, id, 'pending', 'rejected', { reason: retired.error }, { cwd })
          die(`${id} rejected: ${retired.error}`, 3)
        }
        memoryId = retired.id
      } else {
        die(`${id}: unknown memory action: ${proposal.action}`, 3)
      }
    }

    moveProposal(
      scope,
      id,
      'pending',
      'merged',
      {
        reason: 'accepted',
        risk: risk.risk,
        beforeHash,
        afterHash,
        memoryId,
        // `--force` is a human override, not a pass. Record which rule was
        // overridden, or a forced merge is indistinguishable afterwards from
        // one that cleared the gate on its own evidence.
        forced: Boolean(flags.force),
        overrode: overrideReason,
      },
      { cwd },
    )
    // Accepting over a body that cannot be restored creates a merge that can
    // never be undone. Nothing said so at write time, and `doctor` only found it
    // afterwards — an operator should hear it while the change is in front of
    // them, not in a later report.
    const rollbackNote = (() => {
      if (proposal.scope !== 'skill' || typeof beforeHash !== 'string') return null
      let shown = null
      try {
        shown = showVersion(scope, proposal.target, beforeHash, { cwd })
      } catch {
        shown = null
      }
      if (shown === null) {
        return `this merge unpins ${beforeHash}, which is no longer stored — it cannot be rolled back`
      }
      if (!shown.restorable) {
        // The version is already named in this sentence; the problem detail
        // starts by naming it again, so drop that prefix.
        const detail = String(shown.problems[0] ?? 'unusable').replace(
          new RegExp(`^version ${beforeHash} of ${proposal.target}\\s*`),
          '',
        )
        return `this merge cannot be rolled back: version ${beforeHash} of ${proposal.target} is unrestorable (${detail})`
      }
      return null
    })()
    // A skill accepted into a scope that the *current* repository shadows is dead
    // on arrival here. Propose-time recording cannot know: the shadowing copy may
    // have appeared while the proposal waited. Same warning `export` gives, at the
    // moment it matters.
    const shadowNote = (() => {
      if (proposal.scope !== 'skill') return null
      // NOTE: `proposal.scope` is the *kind* of change (skill/memory), not the
      // store scope, which is the outer `scope`. Mixing the two made every
      // comparison against it meaningless.
      //
      // Resolution order is project -> user -> builtin, most specific first, so
      // the first scope in that list holding the name is the copy that loads.
      const order = ['project', 'user', 'builtin']
      const winner = order.find((other) => readSkill(other, proposal.target, { cwd }))
      if (!winner || winner === scope) return null
      if (order.indexOf(winner) > order.indexOf(scope)) return null
      return (
        `${proposal.target} is stored in ${scope} scope, but ${winner} also has it and ` +
        'loads first, so this copy is not read in this repository'
      )
    })()
    out(
      {
        id,
        applied: true,
        risk: risk.risk,
        ...(rollbackNote ? { rollbackWarning: rollbackNote } : {}),
        ...(shadowNote ? { shadowWarning: shadowNote } : {}),
      },
      flags.json,
      `${id} applied (${risk.risk})` +
        (rollbackNote ? `\nWARNING: ${rollbackNote}` : '') +
        (shadowNote ? `\nWARNING: ${shadowNote}` : ''),
    )
    return
  }

  if (action === 'reject') {
    const reason = flags.reason ?? 'manual'
    const moved = moveProposal(scope, id, 'pending', 'rejected', { reason }, { cwd })
    if (!moved) {
      const done = settledCopy(scope, id, cwd)
      if (done) die(`${id} is already ${done.bucket}; nothing to reject`, 4)
      die(noProposalHere(id, scope, cwd), 2)
    }
    out({ id, rejected: true, reason }, flags.json, `${id} rejected (${reason})`)
    return
  }

  if (action === 'rollback') {
    const result = rollbackMergedProposal(scope, id, cwd, flags.reason ?? 'manual')
    if (!result.ok) {
      // Rolling back something already rolled back is settled, not a rule
      // refusal: "no merged proposal" hid the fact that the proposal is one
      // directory away, in `rolled_back/`. `merged` does NOT count — that is the
      // normal state before a rollback, so treating it as settled reported a
      // failed rollback as "nothing to do" and hid the real reason (a missing
      // stored version).
      const done = settledCopy(scope, id, cwd)
      if (done && done.bucket !== 'merged') die(`${id} is already ${done.bucket}; nothing to roll back`, 4)
      die(result.error, 3)
    }
    out(
      { id, rolledBack: true, beforeHash: result.beforeHash, afterHash: result.afterHash },
      flags.json,
      `${id} rolled back${result.beforeHash ? ` to ${result.beforeHash}` : ''}`,
    )
    return
  }

  die(`unknown proposal action: ${action}`, 2)
  } finally {
    release()
  }
}

function rollbackMergedProposal(scope, id, cwd, reason = 'manual') {
  const merged = listProposals(scope, 'merged', { cwd }).find((proposal) => proposal.id === id)
  if (!merged) {
    // A rollback asked about a proposal in the other scope is the same "missing
    // flag, not missing item" case as the other three actions.
    const other = proposalElsewhere(id, scope, cwd)
    return {
      ok: false,
      error: other
        ? `no merged proposal ${id} in ${scope} scope; it is ${other.bucket} in ${other.scope} — re-run with --scope ${other.scope}`
        : `no merged proposal ${id}`,
    }
  }

  let beforeHash = merged.beforeHash
  let afterHash = merged.afterHash
  if (merged.scope === 'skill' && (beforeHash === undefined || afterHash === undefined)) {
    const ledger = findSkillWrite(scope, id, { cwd })
    if (ledger) {
      beforeHash = ledger.before
      afterHash = ledger.after
    }
  }

  try {
    if (merged.scope === 'skill') {
      const current = readSkill(scope, merged.target, { cwd })
      if (!current) {
        // The rollback target is the *previous* body, and that one is stored as a
        // version. Refusing is right — a human deleted the skill and should say
        // so — but the refusal has to carry the command that finishes the job,
        // which is what `versions --restore` does with exactly this body.
        const available =
          typeof beforeHash === 'string' &&
          skillVersions(scope, merged.target, { cwd }).some((row) => row.hash === beforeHash)
        return {
          ok: false,
          error: available
            ? `cannot roll back ${id}: skill ${merged.target} is missing; its pre-merge body is stored — ` +
              `run \`nebis versions ${merged.target} --restore ${beforeHash}\``
            : `cannot roll back ${id}: skill ${merged.target} is missing and its pre-merge body is not stored`,
        }
      }
      if (afterHash && current.hash.slice(0, 12) !== afterHash) {
        return {
          ok: false,
          error: `cannot roll back ${id}: skill changed since merge (current ${current.hash.slice(0, 12)} != ${afterHash}); use versions --restore after reviewing`,
        }
      }
      if (beforeHash === undefined) {
        return {
          ok: false,
          error: `cannot roll back ${id}: no prior version link; restore a version explicitly with versions --restore`,
        }
      }
      if (beforeHash) {
        const restored = restoreSkill(scope, merged.target, beforeHash, { reason: `rollback:${id}` }, { cwd })
        if (!restored) return { ok: false, error: `cannot roll back ${id}: version ${beforeHash} not found` }
      } else {
        removeSkill(scope, merged.target, { reason: `rollback:${id}` }, { cwd })
      }
    } else if (merged.scope === 'memory') {
      const count = rollbackMemoryProposal(scope, id, { cwd })
      if (count === 0) {
        return { ok: false, error: `cannot roll back ${id}: no merged memory entry carries this proposal id` }
      }
    }

    // `rolledBackAt` is stamped by `moveProposal`, which now records the decision
    // time for every bucket instead of relying on each caller to remember.
    const moved = moveProposal(scope, id, 'merged', 'rolled_back', { reason }, { cwd })
    if (!moved) return { ok: false, error: `cannot roll back ${id}: proposal not found in merged` }
    return { ok: true, id, beforeHash: beforeHash ?? null, afterHash: afterHash ?? null }
  } catch (err) {
    return { ok: false, error: `cannot roll back ${id}: ${err.message}` }
  }
}

/**
 * Replace a proposal's self-reported replay block with the kernel-written run
 * it cites. Strict mode is for `propose` (a cited-but-missing run is a
 * fabrication); accept mode is non-strict so a deleted run becomes a gate
 * failure that --force can still override by a human.
 */
function hydrateReplay(scope, proposal, { cwd, strict = false } = {}) {
  const runId = proposal?.replay?.runId
  if (!runId) return null

  let run
  try {
    run = readReplayRun(scope, runId, { cwd })
  } catch (err) {
    if (err instanceof ValidationError) {
      if (strict) die(err.message, 3)
      return null
    }
    throw err
  }
  if (!run) {
    if (strict) die(`replay run not found: ${runId}`, 3)
    return null
  }
  if (proposal.scope === 'skill' && (!run.target || run.target !== proposal.target)) {
    if (strict) die(`replay run ${runId} targets ${run.target ?? 'nothing'}, not ${proposal.target}`, 3)
    return null
  }
  // The run measured a *body*, not a name. Compared against the body the
  // proposal will change — read here rather than from `proposal.baseHash`,
  // because `hydrateReplay` runs before that is computed.
  //
  // Four cases, and only the first two are usable evidence:
  //   run has no `targetHash` key  -> written before the field, unverifiable
  //   hash === current body        -> measured this body (or measured its absence)
  //   hash !== current body        -> stale: the body changed after the run
  //   null and a body exists now   -> the body appeared after the run
  const current = proposal.scope === 'skill' ? readSkill(scope, proposal.target, { cwd }) : null
  const currentHash = current ? current.hash.slice(0, 12) : null
  const recordsHash = Object.prototype.hasOwnProperty.call(run, 'targetHash')
  const stale = proposal.scope !== 'skill' || !recordsHash ? null : run.targetHash !== currentHash

  // What the candidate command was pointed at, and what accept is about to
  // write. A run that cannot name its candidate body measured "a candidate",
  // which is not the change under review — `candidateVerified` is `null` then,
  // and the gate refuses it the same way it refuses a stale body. A run written
  // before the field and a card that named no artifact are the same case here:
  // neither can vouch for a body.
  const candidateHash = typeof run.candidateHash === 'string' ? run.candidateHash : null
  const bodyAfter =
    proposal.scope === 'skill' && typeof proposal.patch?.after === 'string' ? proposal.patch.after : null
  const candidateExpected = bodyAfter === null ? null : sha256(bodyAfter).slice(0, 12)
  const candidateVerified =
    candidateHash === null || candidateExpected === null ? null : candidateHash === candidateExpected

  // The card that produced the numbers, compared with the card on disk now. A
  // run pins the exact commands it executed; editing the card afterwards changes
  // what "this task" means, so the numbers describe a task that no longer exists.
  // `null` means the run predates the field — unverifiable, not changed.
  const taskChanged = (() => {
    if (typeof run.taskHash !== 'string') return null
    let currentTask = null
    try {
      currentTask = readReplayTask(scope, run.task, { cwd })
    } catch {
      currentTask = null
    }
    // A deleted card is not a change: the run is the surviving record of it.
    if (currentTask === null) return null
    try {
      return replayTaskHash(validateReplayTask(currentTask, run.task)) !== run.taskHash
    } catch {
      // A card that no longer validates is changed past recognition.
      return true
    }
  })()

  proposal.replay = {
    runId,
    // No `cases` key: the runner executes one baseline/candidate pair, and a
    // field fixed at 1 implied a multi-case feature that does not exist.
    runs: run.runs,
    // Carried through so the gate can tell a full-strength run from one that
    // was executed with fewer samples than the card asked for.
    runsRequested: run.runsRequested ?? run.runs,
    runsOverridden: Boolean(run.runsOverridden),
    baseline: run.baseline?.mean ?? 0,
    candidate: run.candidate?.mean ?? 0,
    sigma: run.sigma ?? 0,
    verdict: run.verdict ?? 'not_run',
    // Which card produced the numbers, and whether it still says the same thing.
    task: typeof run.task === 'string' ? run.task : null,
    taskHash: typeof run.taskHash === 'string' ? run.taskHash : null,
    taskChanged: taskChanged === true,
    // Which executor produced the numbers, so an isolation policy can be applied
    // at `propose` (visible in the list) and again at accept.
    executor: run.executor ?? null,
    executorType: typeof run.executor?.type === 'string' ? run.executor.type : null,
    // `targetHash` is what the run measured (`null` = no body existed); `stale`
    // is the comparison, and `verifiable` says whether the run recorded enough to
    // make one at all.
    ...(proposal.scope === 'skill'
      ? {
          targetHash: recordsHash ? run.targetHash : null,
          verifiable: recordsHash,
          stale: stale === true,
          candidateHash,
          candidateBound: candidateHash !== null,
          candidateVerified,
          ...(candidateExpected === null ? {} : { candidateExpected }),
        }
      : {}),
  }
  return run
}

/**
 * Sessions the store has actually seen.
 *
 * Bounded: the queue holds at most `QUEUE_RETENTION_DAYS` of records, and a
 * proposal only needs "was this session observed" — the set, not the rows.
 */
function observedSessions(scope, cwd) {
  // session -> signal -> the layers that produced it. A signal is not one fact:
  // the same `S1` may have been parsed out of a transcript once and asserted by
  // an agent another time, and the proposal cites the session, not the row.
  const seen = new Map()
  // Both scopes: a hook records into whichever store it was wired for, so a
  // user-scope proposal routinely cites sessions the project queue saw. Read the
  // raw files rather than `readQueueSince(…, 0)`, because a session observed in
  // a row with an unreadable timestamp is still an observation.
  for (const current of new Set([scope, 'project', 'user'])) {
    try {
      for (const record of readQueueRows(current, { cwd })) {
        if (typeof record?.session !== 'string' || record.session === '') continue
        // Records written before the field cannot be classified; `unknown` is
        // not `agent`, so they neither vouch nor accuse.
        const source =
          record.source === 'agent' || record.source === 'plugin' || record.source === 'native-hook'
            ? record.source
            : 'unknown'
        const bySignal = seen.get(record.session) ?? new Map()
        for (const signal of record.signals ?? []) {
          if (typeof signal?.type !== 'string') continue
          const entry = bySignal.get(signal.type) ?? { sources: new Set(), categories: {} }
          entry.sources.add(source)
          // What kind of feedback each S2 was, summed across the rows that
          // produced it: one row can carry several.
          for (const [category, count] of Object.entries(signal.categories ?? {})) {
            if (!Number.isFinite(count) || count <= 0) continue
            entry.categories[category] = (entry.categories[category] ?? 0) + count
          }
          bySignal.set(signal.type, entry)
        }
        seen.set(record.session, bySignal)
      }
    } catch {
      /* an unreadable queue simply does not vouch for anything */
    }
  }
  const sessions = [...seen.keys()].slice(0, 5000)
  return {
    observedSessions: sessions,
    // Per session, which signals it actually produced. Bounded by the same
    // session cap; the values are at most a couple of words.
    observedSignals: Object.fromEntries(
      sessions.map((session) => [session, [...(seen.get(session) ?? new Map()).keys()]]),
    ),
    // Per session and signal, how the feedback was classified (S2 only carries
    // categories). A missing entry means the adapter did not classify.
    observedCategories: Object.fromEntries(
      sessions.map((session) => [
        session,
        Object.fromEntries(
          [...(seen.get(session) ?? new Map())]
            .filter(([, entry]) => Object.keys(entry.categories).length > 0)
            .map(([type, entry]) => [type, entry.categories]),
        ),
      ]),
    ),
    // Per session and signal, which layers produced it: `native-hook` and
    // `plugin` are adapter conclusions, `agent` is the model asserting.
    observedSources: Object.fromEntries(
      sessions.map((session) => [
        session,
        Object.fromEntries(
          [...(seen.get(session) ?? new Map())].map(([type, entry]) => [type, [...entry.sources]]),
        ),
      ]),
    ),
  }
}


function cmdPropose(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const config = loadConfig(cwd)
  const text = flags.file ? fs.readFileSync(flags.file, 'utf8') : null
  if (!text) die('propose expects --file <path> (a proposal JSON written by the reflecting agent)', 2)

  let proposal
  try {
    proposal = JSON.parse(text)
  } catch (err) {
    die(`proposal file is not valid JSON: ${err.message}`, 2)
  }

  try {
    assertProposalShape(proposal)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 3)
    throw err
  }

  // The kernel refuses every preset change at accept, so filing one only
  // creates a pending entry that can never be merged — and it occupies a slot
  // in MAX_PROPOSALS_PER_BATCH while it waits.
  if (proposal.scope === 'preset') {
    die(
      'the kernel never applies preset changes: edit the profile yourself and do not file a proposal',
      3,
    )
  }

  if (touchesProtected(proposal)) {
    die('rule-tampering: proposals may not modify risk rules, thresholds or budgets', 3)
  }

  // Same rule as `record`: the kernel knows which repository it is in; a
  // proposal does not get to name a different one.
  delete proposal.project
  hydrateReplay(scope, proposal, { cwd, strict: true })

  let existing = null
  if (proposal.scope === 'skill') {
    try {
      assertProposalSkillName(proposal.target)
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 3)
      throw err
    }
    existing = readSkill(scope, proposal.target, { cwd })
    const inherited = existing ? null : inheritedSkill(scope, proposal.target, cwd)
    if (proposal.action === 'amend' && !existing) {
      die(
        inherited
          ? `amend target is a ${inherited.scope}-scope skill, not ${scope}: re-run with --scope ${inherited.scope}`
          : `amend target does not exist: ${proposal.target}`,
        3,
      )
    }
    if (proposal.action === 'add' && existing) proposal.action = 'amend'
    proposal.baseHash = existing ? existing.hash.slice(0, 12) : null
    // Shadowing is allowed — a project may legitimately override a user skill —
    // but it must be a decision, not an accident of scope resolution.
    proposal.shadows = inherited ? { scope: inherited.scope, hash: inherited.hash } : null
  } else if (proposal.scope === 'memory') {
    if (proposal.action === 'amend' || proposal.action === 'retire') {
      if (typeof proposal.memoryId !== 'string' || proposal.memoryId === '') {
        die(`${proposal.action} needs memoryId (the id of a merged memory entry)`, 3)
      }
      const target = readMemory(scope, { cwd }).find(
        (entry) => entry && entry.id === proposal.memoryId && entry.status === 'merged',
      )
      if (!target) die(`memory entry not found or not merged: ${proposal.memoryId}`, 3)
      proposal.baseHash = memoryHash(target)
    } else if (proposal.action === 'add') {
      proposal.baseHash = null
      // Retiring a claim is a human decision. Re-adding the same words used to
      // come back as a plain low-risk add, so retirement could be undone by the
      // next reflection pass without anyone noticing — the same hole `promote`
      // had with rolled-back claims.
      const words = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
      const wanted = words(proposal.claim)
      const existing = readMemory(scope, { cwd }).filter(
        (entry) => entry && words(entry.claim) === wanted,
      )
      proposal.revives = existing
        .filter((entry) => entry.status === 'retired' || entry.status === 'rolled_back')
        .map((entry) => ({ id: entry.id, status: entry.status }))
      proposal.duplicates = existing
        .filter((entry) => entry.status === 'merged')
        .map((entry) => entry.id)
    }
  }

  const release = acquireStoreLock(scope, { cwd })
  try {
  const settled = settledCopy(scope, proposal.id, cwd)
  if (settled) {
    die(`${proposal.id} was already ${settled.bucket}; proposal ids are not reusable`, 3)
  }

  const pending = listProposals(scope, 'pending', { cwd }).length
  const configuredMax = Number(config.MAX_PROPOSALS_PER_BATCH)
  const maxProposals = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : 3
  if (pending >= maxProposals) {
    die(`proposal limit reached (${pending}/${maxProposals} pending); review or reject pending proposals first`, 3)
  }

  const usage = {
    ...(proposal.scope === 'skill' ? skillDescriptionUsage(scope, cwd, config) : {}),
    ...observedSessions(scope, cwd),
  }
  if (proposal.scope === 'skill' && proposal.action === 'add' && !existing) usage.skills += 1
  let risk
  try {
    risk = classify(proposal, config, usage)
  } catch (err) {
    if (err instanceof RiskError) die(err.message, 3)
    throw err
  }

  const saved = writeProposal(scope, { ...proposal, risk: risk.risk, escalate: risk.escalate }, { cwd })
  // `storeScope`, so the payload never leaves the reader guessing whether `scope`
  // is the kind of change or the store. `scope` keeps its documented meaning.
  out(
    { ...saved, storeScope: scope },
    flags.json,
    `${saved.id}  ${saved.risk}  ${saved.scope}/${saved.action}  ${saved.target}`,
  )
  } finally {
    release()
  }
}

function cmdSkills(flags, cwd) {
  // Knowledge precedence: project > team > personal (the user store) > builtin.
  // The team level exists only when a source is configured, so a machine that
  // has none lists exactly what it did before.
  const team = loadTeam({ cwd, config: loadConfig(cwd) })
  const order = ['project', 'team', 'user', 'builtin'].filter(
    (scope) => scope !== 'team' || team.configured,
  )
  const rows = order.map((scope) => ({
    scope,
    skills: scope === 'team' ? team.skills.map((skill) => skill.name) : listSkills(scope, { cwd }),
  }))
  // How each skill is loaded: `core` is linked into the tool directory, `domain`
  // and `case` wait behind the generated `nebis-index`. A human editing a skill
  // needs to know which of the two it is.
  for (const row of rows) {
    row.tiers = {}
    for (const name of row.skills) {
      if (row.scope === 'team') {
        // A team skill's tier is its own file's; read it from the source.
        const skill = team.skills.find((item) => item.name === name)
        row.tiers[name] = skill ? tierOf(skill.text) : 'core'
        continue
      }
      const skill = readSkill(row.scope, name, { cwd })
      row.tiers[name] = skill ? tierOf(skill.text) : 'core'
    }
  }
  // A name can exist in several scopes, and only the most specific copy is
  // loaded. Listing it twice without saying so invites editing a file that never
  // runs, which is the mistake this list exists to prevent.
  const specificity = (scope) => order.indexOf(scope)
  const lines = []
  for (const row of rows) {
    if (row.skills.length === 0) {
      lines.push(`${row.scope.padEnd(8)} (none)`)
      continue
    }
    for (const name of row.skills) {
      const owners = rows.filter((other) => other.skills.includes(name)).map((other) => other.scope)
      const winner = owners.slice().sort((a, b) => specificity(a) - specificity(b))[0]
      const note =
        owners.length < 2
          ? ''
          : winner === row.scope
            ? `  (shadows ${owners.filter((scope) => scope !== row.scope).join(', ')})`
            : `  (shadowed by ${winner} — this copy is not loaded)`
      // The tier is what decides whether the skill costs context on every turn,
      // so it belongs in the listing rather than only in the file.
      const tier = row.tiers[name]
      const tierNote = tier === 'core' ? '' : `  [${tier}: not linked, see ${INDEX_SKILL}]`
      lines.push(`${row.scope.padEnd(8)} ${name}${note}${tierNote}`)
      // Keep the JSON close to the text: same facts, same words.
      row.notes = row.notes ?? {}
      row.notes[name] = winner === row.scope ? { shadows: owners.filter((scope) => scope !== row.scope) } : { shadowedBy: winner }
    }
  }
  out(rows, flags.json, lines.join('\n'))
}

function cmdVersions(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const name = args[0]
  if (!name) die('versions requires a skill name', 2)

  if (flags.show) {
    // Read-only: the escape hatch for a version `--restore` refuses.
    let shown
    try {
      shown = showVersion(scope, name, flags.show, { cwd })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!shown) die(`no version ${flags.show} for ${name}`, 2)
    out(
      { hash: shown.hash, file: shown.file, bytes: shown.bytes, restorable: shown.restorable, problems: shown.problems, text: shown.text },
      flags.json,
      [
        ...(shown.restorable ? [] : [`note — --restore would refuse this version:`, ...shown.problems.map((p) => `  ${p}`), '']),
        shown.text.replace(/\n$/, ''),
      ].join('\n'),
    )
    return
  }

  if (flags.restore) {
    // A malformed hash is a bad invocation, not a rule refusal — the same value
    // gives 2 on `--show`, and `--restore zzzz` used to give 3 because every
    // `ValidationError` from `restoreSkill` was mapped to a refusal. Validate the
    // *format* here so the catch below only sees unusable content.
    try {
      assertVersionHash(flags.restore)
      assertSkillName(name)
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    const release = acquireStoreLock(scope, { cwd })
    try {
    let restored
    try {
      restored = restoreSkill(scope, name, flags.restore, { reason: 'manual' }, { cwd })
    } catch (err) {
      // The *file* is unusable, not the invocation: a version that is too large,
      // not UTF-8, or whose frontmatter names another skill is a rule refusal
      // (3), not a usage error (2). `no version …` below stays 2 — there the id
      // asked for does not exist.
      if (err instanceof ValidationError) die(err.message, 3)
      throw err
    }
    if (!restored) die(`no version ${flags.restore} for ${name}`, 2)
    out(restored, flags.json, `${name} restored from ${flags.restore}`)
    return
    } finally {
      release()
    }
  }

  let rows
  try {
    rows = skillVersions(scope, name, { cwd })
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }
  if (rows.length === 0) {
    // A skill can live in another scope. Saying "no versions" while `nebis
    // skills` lists it sends the reader looking for a file that was never
    // there instead of the scope flag that would find it.
    const elsewhere = ['project', 'user', 'builtin']
      .filter((other) => other !== scope)
      .map((other) => ({ scope: other, versions: skillVersions(other, name, { cwd }) }))
      .filter((entry) => entry.versions.length > 0 || readSkill(entry.scope, name, { cwd }))
    if (elsewhere.length > 0) {
      const where = elsewhere.map((entry) => entry.scope).join(', ')
      die(`${name} has no versions in ${scope} scope; it lives in ${where} — re-run with --scope ${elsewhere[0].scope}`, 2)
    }
  }
  // A file in this directory that this kernel did not write is not a version, but
  // hiding it makes the directory look empty when it is not.
  const foreign = foreignVersionFiles(scope, name, { cwd })
  const text = [
    ...(rows.length > 0 ? rows.map((r) => `${r.hash}  ${oneLine(r.file)}`) : [`no stored versions for ${name}`]),
    ...(foreign.length > 0
      ? ['', `note — ${foreign.length} file(s) here are not versions nebis wrote (not restorable):`, ...foreign.map((file) => `  ${oneLine(file)}`)]
      : []),
  ].join('\n')
  out(
    { versions: rows, foreign },
    flags.json,
    text,
  )
}

function cmdPromote(flags, cwd) {
  const home = os.homedir()
  const currentRoot = (() => {
    const root = discoverProjectRoot(cwd, { home })
    return fs.existsSync(path.join(root, '.nebis', 'memory.jsonl')) ? root : null
  })()

  const roots = []
  if (flags.projects) {
    for (const value of flags.projects.split(',')) {
      if (value.trim()) roots.push(path.resolve(cwd, value.trim()))
    }
  }
  if (currentRoot) roots.push(currentRoot)
  // Canonicalise before de-duplicating. `/tmp/x` and `/private/tmp/x` are one
  // project on macOS, and counting them as two satisfied the "seen in two
  // projects" rule with a single store.
  const uniqueRoots = [
    ...new Set(
      roots.map((root) => {
        try {
          return fs.realpathSync(root)
        } catch {
          return root
        }
      }),
    ),
  ]
  // `--projects /nope/a,/nope/b` satisfied "at least two roots" with two paths
  // that are not stores: both were skipped below, the implicit cwd store was the
  // only real input, and the command planned an empty promotion and exited 0. A
  // named root that is not a nebis project is a typo worth refusing.
  const named = flags.projects
    ? flags.projects
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .map((value) => path.resolve(cwd, value))
    : []
  const notStores = named.filter((root) => !fs.existsSync(path.join(root, '.nebis')))
  if (notStores.length > 0) {
    die(
      `not a nebis project (no .nebis directory): ${notStores.join(', ')} — ` +
        'pass roots that have been initialised, or run inside one of them',
      2,
    )
  }
  if (uniqueRoots.length < 2) {
    die('promote needs at least two project roots (--projects a,b, or run inside one of them)', 2)
  }

  const groups = new Map()
  for (const root of uniqueRoots) {
    const file = path.join(root, '.nebis', 'memory.jsonl')
    if (!fs.existsSync(file)) continue
    let rows
    try {
      rows = readJsonl(file)
    } catch (err) {
      // Promotion writes a conclusion derived from these stores, so a store it
      // cannot read is a refusal, not an input to skip: promoting on partial
      // evidence is exactly the "seen in two projects" claim being faked.
      die(
        `cannot promote: ${file} has unreadable rows (${err.message}). ` +
          'Fix or restore that store first — promoting from what parses would decide on partial evidence',
        3,
      )
    }
    for (const entry of rows) {
      // Only what still applies is evidence for a wider rule. An expired claim
      // seen in two repositories is still an expired claim; promoting it would
      // carry the rule into every repository and leave its expiry behind.
      if (!entry || entry.status !== 'merged' || lifecycleOf(entry) !== 'active') continue
      if (typeof entry.claim !== 'string' || entry.claim.trim() === '') continue
      const claim = entry.claim.trim()
      if (!groups.has(claim)) groups.set(claim, { claim, kind: entry.kind ?? 'fact', entries: [] })
      groups.get(claim).entries.push({ ...entry, project: root })
    }
  }

  const userMemory = readMemory('user', { cwd, home }).filter((entry) => entry)
  const userClaims = new Set(
    userMemory.filter((entry) => entry.status === 'merged').map((entry) => String(entry.claim ?? '').trim()),
  )
  // A claim a human rolled back must stay rolled back. Treating only `merged`
  // as "already handled" meant the next promote run resurrected exactly what
  // `audit --rollback` had just removed, which makes the rollback pointless.
  const decided = new Map()
  for (const entry of userMemory) {
    const claim = String(entry.claim ?? '').trim()
    if (!claim || entry.status === 'merged') continue
    if (!decided.has(claim)) decided.set(claim, entry.status)
  }
  const promotions = []
  const skipped = []
  for (const group of groups.values()) {
    // A claim held by one project is not promoted, and it used to vanish from the
    // output entirely: `nothing to promote.` for a store that does hold claims
    // reads as "there is nothing to look at" rather than "one project is not
    // enough". Reported as a skip with the counts that decided it.
    const projects = [...new Set(group.entries.map((entry) => entry.project))]
    if (!shouldPromote(group.entries, 2)) {
      skipped.push({
        claim: group.claim,
        reason: `seen-in-${projects.length}-project(s), needs 2`,
      })
      continue
    }
    if (userClaims.has(group.claim)) continue
    const previous = decided.get(group.claim)
    if (previous && !flags.force) {
      // The hint belongs to the record, not just to the sentence: a reader of
      // `--json` gets the same advice the text gives.
      skipped.push({
        claim: group.claim,
        reason: `already-${previous}-in-user-scope`,
        hint: 'use --force to promote again',
      })
      continue
    }
    // A promoted rule inherits the strictest bounds of its sources: the latest
    // start and the earliest end. Losing an expiry on the way up would make a
    // time-boxed project rule permanent everywhere at once.
    const bounds = (field, pick) => {
      const values = group.entries.map((entry) => dayOf(entry[field])).filter(Boolean)
      return values.length === 0 ? undefined : pick(values)
    }
    const earliest = (values) => values.slice().sort()[0]
    const latest = (values) => values.slice().sort().slice(-1)[0]
    const tags = [...new Set(group.entries.flatMap((entry) => (Array.isArray(entry.tags) ? entry.tags : [])))]
    promotions.push({
      claim: group.claim,
      kind: group.kind,
      projects: [...new Set(group.entries.map((entry) => entry.project))],
      evidence: group.entries.flatMap((entry) => entry.evidence ?? []).slice(0, 10),
      ...(tags.length > 0 ? { tags } : {}),
      ...(bounds('validFrom', latest) === undefined ? {} : { validFrom: bounds('validFrom', latest) }),
      ...(bounds('validUntil', earliest) === undefined ? {} : { validUntil: bounds('validUntil', earliest) }),
    })
  }

  // Two sessions may promote at once. Re-check the user store inside the lock:
  // the `userClaims` snapshot above was taken before the write.
  if (flags.write && promotions.length > 0) {
    initScope('user', { cwd, home })
    withStoreLock(
      'user',
      () => {
        const written = new Set(
          readMemory('user', { cwd, home })
            .filter((entry) => entry && entry.status === 'merged')
            .map((entry) => String(entry.claim ?? '').trim()),
        )
        for (const promotion of promotions) {
          if (written.has(promotion.claim)) continue
          written.add(promotion.claim)
          const entry = appendMemory(
            'user',
            {
              claim: promotion.claim,
              kind: promotion.kind,
              evidence: promotion.evidence,
              status: 'merged',
              project: null,
              promotedFrom: promotion.projects,
              ...(promotion.tags === undefined ? {} : { tags: promotion.tags }),
              ...(promotion.validFrom === undefined ? {} : { validFrom: promotion.validFrom }),
              ...(promotion.validUntil === undefined ? {} : { validUntil: promotion.validUntil }),
            },
            { cwd, home },
          )
          // The memory row records what was learned; the ledger records that a
          // human action happened. `promote` was the only write path that left
          // nothing in the audit trail, so "when was this promoted, and from
          // where" was only recoverable from a file mtime.
          appendJsonl(layout('user', { cwd, home }).ledger, {
            ts: nowIso(),
            scope: 'user',
            event: 'memory:promote',
            id: entry?.id ?? null,
            claim: promotion.claim,
            projects: promotion.projects,
          })
        }
      },
      { cwd, home },
    )
  }

  const text = [
    flags.write ? 'promotion (files written)' : 'promotion plan (dry run — add --write to apply)',
    `roots: ${uniqueRoots.join(', ')}`,
    '',
    ...promotions.map((p) => `  ${oneLine(p.claim)}\n    from ${p.projects.join(', ')}`),
    '',
    promotions.length === 0 ? 'nothing to promote.' : `${promotions.length} claim(s) ${flags.write ? 'promoted' : 'would be promoted'}.`,
  ].join('\n')
  out(
    { dryRun: !flags.write, roots: uniqueRoots, promotions, skipped },
    flags.json,
    [...text.split('\n'), ...(skipped.length > 0
      ? [
          '',
          ...skipped.map(
            (item) => `  skipped ${oneLine(item.claim)}: ${item.reason}${item.hint ? ` (${item.hint})` : ''}`,
          ),
        ]
      : [])].join('\n'),
  )
}

/**
 * Whether the artifact a merged proposal produced is still the live one.
 *
 * `live`     — nothing has replaced it.
 * `replaced` — a later decision superseded it (a skill edit, a memory amend).
 * `missing`  — it is gone, with nothing recorded that says why.
 *
 * The distinction matters to the audit: a superseded artifact is history, so
 * "nobody read it" is not evidence of anything and a rollback would be a
 * rollback of the change that superseded it. One helper, because skills and
 * memory claims have to answer this the same way.
 */
function mergedLiveState(scope, proposal, { cwd, memory }) {
  if (proposal?.scope === 'skill') {
    if (typeof proposal.afterHash !== 'string') return 'live'
    const live = readSkill(scope, proposal.target, { cwd })
    if (live === null) return 'missing'
    return live.hash.slice(0, 12) === proposal.afterHash ? 'live' : 'replaced'
  }
  if (proposal?.scope === 'memory') {
    if (typeof proposal.memoryId !== 'string') return 'live'
    const entry = memory?.get(proposal.memoryId)
    if (!entry) return 'missing'
    return entry.status === 'merged' ? 'live' : 'replaced'
  }
  return 'live'
}

/**
 * "Not here" with the scope that has it, or null.
 *
 * `versions` already says `it lives in user — re-run with --scope user`; `usage`
 * said only `no skill uonly`, which sends the reader looking for a missing item
 * instead of a missing flag. The lookup is the same shape for all three kinds.
 */
function elsewhereFor(kind, name, scope, cwd) {
  const others = ['project', 'user', 'builtin'].filter((other) => other !== scope)
  for (const other of others) {
    const found =
      kind === 'skill'
        ? readSkill(other, name, { cwd })
        : kind === 'memory'
          ? readMemory(other, { cwd, onError: () => {} }).some(
              (entry) => entry && entry.id === name && entry.status === 'merged',
            )
          : listProposals(other, 'merged', { cwd }).some((proposal) => proposal?.id === name)
    if (found) return other
  }
  return null
}

function cmdUsage(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()

  if (args.length === 0 || args[0] === 'list') {
    const broken = []
    const usage = readUsage(scope, { cwd, home, onError: (err) => broken.push(err) })
    const summary = new Map()
    for (const record of usage) {
      const key = `${record.kind}:${record.name}`
      const current = summary.get(key) ?? { kind: record.kind, name: record.name, count: 0, last: null }
      current.count += 1
      if (!current.last || record.ts > current.last) current.last = record.ts
      summary.set(key, current)
    }
    const rows = [...summary.values()]
    // `gc` prunes this log by `USAGE_RETENTION_DAYS`, so an empty file is "no
    // usage in the retained window", not "nothing was ever read" — and a count
    // of 3 is three reads in that window, not three ever.
    const usageWindowDays = Number(loadConfig(cwd).USAGE_RETENTION_DAYS) > 0
      ? Number(loadConfig(cwd).USAGE_RETENTION_DAYS)
      : 180
    const usageNote = `counts cover the last ${usageWindowDays}d; older records are pruned by gc`
    const lines = rows.length > 0
      ? [...rows.map((row) => `${row.kind}:${row.name}  ${row.count}  ${row.last ?? ''}`), '', usageNote].join('\n')
      : `no usage recorded in the retained window (${usageWindowDays}d)`
    // The JSON says what the warning means, not only which file it is about.
    const unreadable = broken.map((err) => ({ file: err.file, detail: 'has unreadable lines; counts may be incomplete' }))
    out(
      // `retentionDays`, not `windowDays`: in `audit` the same key means the
      // *audit* window (`AUTO_MERGE_ROLLBACK_DAYS`), and two commands answering
      // different questions with one name is a trap for anything reading both.
      // `audit` calls this quantity `usageRetentionDays` because it needs the
      // prefix to tell it from its own window.
      { usage, summary: rows, unreadable, retentionDays: usageWindowDays, note: usageNote },
      flags.json,
      broken.length > 0 ? `${lines}\n\nWARNING — ${oneLine(unreadable[0].file)} ${oneLine(unreadable[0].detail)}` : lines,
    )
    return
  }

  const kind = args[0]
  const name = args[1]
  if (!['skill', 'memory', 'proposal'].includes(kind)) die(`usage kind must be skill, memory or proposal`, 2)
  if (!name) die(`usage ${kind} needs a name/id`, 2)

  const release = acquireStoreLock(scope, { cwd })
  try {
    // Every "not here" names the scope that has it, like `versions` does.
    const missing = (message) => {
      const other = elsewhereFor(kind, name, scope, cwd)
      die(other ? `${message} in ${scope} scope; it is in ${other} — re-run with --scope ${other}` : `${message}`, 2)
    }
    if (kind === 'skill') {
      // `readSkill` validates the name and throws; unmapped, that reached the
      // crash path — `usage skill ../../x` exited 1 while `usage memory ../../x`
      // exited 2. A malformed name on the command line is a bad invocation.
      try {
        assertSkillName(name)
      } catch (err) {
        if (err instanceof ValidationError) die(err.message, 2)
        throw err
      }
      if (!readSkill(scope, name, { cwd })) missing(`no skill ${name}`)
    }
    if (kind === 'memory') {
      const problems = []
      const entries = readMemory(scope, { cwd, onError: (err) => problems.push(err) })
      if (problems.length > 0) {
        // Cannot verify the id, so do not claim it does not exist.
        die(
          `${problems[0].file} could not be read (${problems[0].message}); ` +
            `fix or restore it before recording a read of ${name}`,
          3,
        )
      }
      if (!entries.some((entry) => entry.id === name && entry.status === 'merged')) {
        missing(`no merged memory entry ${name}`)
      }
    }
    if (kind === 'proposal' && !listProposals(scope, 'merged', { cwd }).some((proposal) => proposal.id === name)) {
      missing(`no merged proposal ${name}`)
    }
    const record = {
      ts: nowIso(),
      scope,
      kind,
      name,
      session: typeof flags.session === 'string' ? flags.session : null,
    }
    appendUsage(scope, record, { cwd })
    out(record, flags.json, `${kind}:${name} used`)
  } finally {
    release()
  }
}

/**
 * What the loop has actually produced, from the store's own records.
 *
 * Everything here is local: the queue, the usage log, the ledger, the proposal
 * buckets and the replay runs. That is the honest scope of a tool with no
 * daemon and no server — "team analytics" beyond this belongs to whatever
 * aggregates several machines, and this command is the shape such a thing would
 * collect.
 *
 * Every number states its window, because the files it reads are pruned: a count
 * of 3 reads is three in the retained window, not three ever.
 */
function cmdAnalytics(flags, cwd) {
  // The report is a collection format, so the schema has to be obtainable from
  // the program that emits it — a collector should not depend on a file in a
  // repository at whatever revision it happens to have checked out.
  if (flags.schema) {
    const schemaFile = path.join(KERNEL_ROOT, 'builtin', 'analytics.schema.json')
    let text
    try {
      text = fs.readFileSync(schemaFile, 'utf8')
    } catch (err) {
      die(`analytics schema is missing from this install (builtin/analytics.schema.json, ${err.code ?? err.message})`, 2)
    }
    process.stdout.write(text)
    return
  }
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  const config = loadConfig(cwd)
  const configuredWindow = Number(config.USAGE_RETENTION_DAYS) > 0 ? Number(config.USAGE_RETENTION_DAYS) : 180
  const days = Number(flags.days) > 0 ? Math.min(3650, Math.floor(Number(flags.days))) : configuredWindow
  const sinceMs = Date.now() - days * 86400000
  const sinceIso = new Date(sinceMs).toISOString()
  const inWindow = (value) => {
    const when = typeof value === 'string' ? Date.parse(value) : NaN
    return Number.isFinite(when) && when >= sinceMs
  }
  const warnings = []

  // Records: who is actually reporting, and what they report.
  const queue = readQueueSince(scope, sinceMs, { cwd, onError: (err) => warnings.push(err) })
  const byTool = new Map()
  const signals = { S1: 0, S2: 0, S3: 0 }
  // What the S2s actually were, when the adapter classified them: the loop's
  // input quality, not only its volume.
  const correctionKinds = { explicit: 0, instruction: 0, preference: 0, negation: 0 }
  let learnableRecords = 0
  for (const record of queue) {
    const tool = typeof record?.tool === 'string' && record.tool !== '' ? record.tool : 'unknown'
    const entry = byTool.get(tool) ?? { tool, records: 0, failed: 0, corrections: 0 }
    entry.records += 1
    let learnable = false
    for (const signal of record?.signals ?? []) {
      if (signal?.type in signals) signals[signal.type] += 1
      if (signal?.type === 'S1' || signal?.type === 'S2') learnable = true
      for (const [kind, count] of Object.entries(signal?.categories ?? {})) {
        if (kind in correctionKinds && Number.isFinite(count)) correctionKinds[kind] += count
      }
    }
    if (record?.outcome === 'failed' || record?.outcome === 'partial') entry.failed += 1
    for (const signal of record?.signals ?? []) {
      if (signal?.type === 'S2') entry.corrections += 1
    }
    if (learnable) learnableRecords += 1
    byTool.set(tool, entry)
  }

  // Batches: closed and what came out of them.
  const batchDir = layout(scope, { cwd, home }).batches
  const batches = { closed: 0, productive: 0, empty: 0, undecided: 0 }
  if (fs.existsSync(batchDir)) {
    for (const name of fs.readdirSync(batchDir).filter((file) => file.endsWith('.json'))) {
      try {
        const batch = JSON.parse(fs.readFileSync(path.join(batchDir, name), 'utf8'))
        if (batch?.closeReason !== 'done') continue
        batches.closed += 1
        if (typeof batch.produced !== 'number') batches.undecided += 1
        else if (batch.produced === 0) batches.empty += 1
        else batches.productive += 1
      } catch {
        /* `doctor` reports unreadable batches; a count is not the place */
      }
    }
  }

  // Proposals: what the gate did with what reflection wrote.
  const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
  const proposals = { pending: 0, merged: 0, rejected: 0, rolled_back: 0, forced: 0, byRisk: { low: 0, high: 0 } }
  const proposalRows = {}
  for (const bucket of buckets) {
    const rows = listProposals(scope, bucket, { cwd, onError: (err) => warnings.push(err) })
    proposalRows[bucket] = rows
    proposals[bucket] = rows.length
    for (const proposal of rows) {
      if (proposal?.forced === true) proposals.forced += 1
      const risk = proposal?.risk === 'high' ? 'high' : 'low'
      proposals.byRisk[risk] += 1
    }
  }
  const decided = proposals.merged + proposals.rejected + proposals.rolled_back
  proposals.acceptRate = decided === 0 ? null : Number((proposals.merged / decided).toFixed(3))

  // Skills: which ones the agent actually opened, and which it never did.
  const usageRows = readUsage(scope, { cwd, home, onError: (err) => warnings.push(err) })
  const usage = usageRows.filter((row) => inWindow(row?.ts))
  const reads = new Map()
  for (const row of usage) {
    if (row?.kind !== 'skill') continue
    const name = String(row.name ?? '')
    const entry = reads.get(name) ?? { name, reads: 0, last: null }
    entry.reads += 1
    if (!entry.last || String(row.ts) > entry.last) entry.last = row.ts
    reads.set(name, entry)
  }
  const known = listSkills(scope, { cwd })
  const skillReads = [...reads.values()].sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name))
  const skills = {
    // `total` and `read` are per machine and cannot be summed: the same skill on
    // ten machines is one skill. They are reported because a single machine's
    // reader wants them, and they are *derived* from `names` below so a collector
    // has one authoritative list to union instead of inferring the set from a
    // count. `known` is the full set — a skill with no reads and no merge is
    // still a skill that costs context.
    names: known.slice().sort(),
    total: known.length,
    read: skillReads.filter((entry) => known.includes(entry.name)).length,
    // Names read at least once in the window, so `read` is also exact after a
    // union rather than a number a collector has to reconstruct.
    readNames: skillReads.filter((entry) => known.includes(entry.name)).map((entry) => entry.name).sort(),
    neverRead: known.filter((name) => !reads.has(name)).sort(),
    top: skillReads.slice(0, 5),
  }

  // Skill effectiveness: a merge is a claim that this body helps, and the store
  // can test that claim against what happened afterwards — was it read, was it
  // rolled back, did it go stale under the T+7 audit. `reads` alone says who
  // opened it; the other columns say whether it survived.
  const auditWindowDays =
    Number(config.AUTO_MERGE_ROLLBACK_DAYS) > 0 ? Number(config.AUTO_MERGE_ROLLBACK_DAYS) : 7
  // Reads are used two ways, and conflating them was a trap: "how many skills
  // were read in the window" is a windowed question, but "when was this last
  // read" and "was it read after its merge" are not — a read from last year is
  // still the last read. `usage` stays windowed for the counts that say so;
  // everything about a skill's life uses every row the log still holds.
  const usageAll = usageRows.filter((row) => typeof row?.ts === 'string')
  const usageBySkill = new Map()
  for (const row of usageAll) {
    if (row?.kind !== 'skill') continue
    const list = usageBySkill.get(String(row.name ?? '')) ?? []
    list.push(row)
    usageBySkill.set(String(row.name ?? ''), list)
  }
  const rolledBackTargets = new Set(
    proposalRows.rolled_back.filter((p) => p?.scope === 'skill' && typeof p.target === 'string').map((p) => p.target),
  )
  const mergedSkills = proposalRows.merged.filter((p) => p?.scope === 'skill' && typeof p.target === 'string')
  const effectiveness = new Map()
  for (const proposal of mergedSkills) {
    const target = proposal.target
    const entry = effectiveness.get(target) ?? {
      name: target,
      merged: 0,
      reads: 0,
      lastRead: null,
      stale: 0,
      rolledBack: rolledBackTargets.has(target),
    }
    entry.merged += 1
    const applied = typeof proposal.appliedAt === 'string' ? Date.parse(proposal.appliedAt) : NaN
    const after = (usageBySkill.get(target) ?? []).filter((row) => {
      const when = Date.parse(row.ts)
      if (!Number.isFinite(when)) return false
      // A read before the merge says nothing about the body this merge wrote.
      return !Number.isFinite(applied) || when >= applied
    })
    entry.reads += after.length
    for (const row of after) {
      if (!entry.lastRead || String(row.ts) > entry.lastRead) entry.lastRead = row.ts
    }
    if (Number.isFinite(applied) && after.length === 0) {
      const ageDays = (Date.now() - applied) / 86400000
      if (ageDays >= auditWindowDays) entry.stale += 1
    }
    effectiveness.set(target, entry)
  }
  // A skill that exists but was never merged (a hand-written one) still matters:
  // it is loaded, and nothing says whether it earns its context.
  for (const name of known) {
    if (effectiveness.has(name)) continue
    const after = usageBySkill.get(name) ?? []
    effectiveness.set(name, {
      name,
      merged: 0,
      reads: after.length,
      lastRead: after.length > 0 ? after.map((row) => String(row.ts)).sort().slice(-1)[0] : null,
      stale: 0,
      rolledBack: false,
    })
  }
  skills.effectiveness = [...effectiveness.values()]
    .map((entry) => ({
      ...entry,
      // One word a reader can act on; the counts stay beside it.
      status: entry.rolledBack
        ? 'rolled-back'
        : entry.reads > 0
          ? 'used'
          : entry.stale > 0
            ? 'stale'
            : 'never-read',
    }))
    .sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name))

  // Long-term: did what we adopted keep working? A single window cannot say
  // that, because the question is about changes over months — a skill merged in
  // March and read for a week is a different outcome from one still being read,
  // and a merge that was replaced three weeks later never settled.
  //
  // Everything here is bounded by the retention of the files it reads: usage is
  // pruned by `USAGE_RETENTION_DAYS`, proposals by `BATCH_RETENTION_DAYS` only
  // when they are settled files, and the queue by `QUEUE_RETENTION_DAYS`. The
  // window is stated so a gap reads as "not retained" rather than "nothing
  // happened".
  const now = Date.now()
  const dayMs = 86400000
  const cohorts = (() => {
    const buckets = new Map()
    for (const proposal of mergedSkills) {
      const appliedMs = typeof proposal.appliedAt === 'string' ? Date.parse(proposal.appliedAt) : NaN
      if (!Number.isFinite(appliedMs)) continue
      // The month of the merge, not of the read: a cohort is a set of changes
      // adopted together, and the question is what became of them.
      const month = new Date(appliedMs).toISOString().slice(0, 7)
      const bucket =
        buckets.get(month) ??
        { month, merged: 0, readAfter: 0, rolledBack: 0, stillLive: 0, replaced: 0, missing: 0, daysToFirstRead: [] }
      bucket.merged += 1
      const liveState = mergedLiveState(scope, proposal, { cwd, memory: new Map() })
      if (liveState === 'live') bucket.stillLive += 1
      else if (liveState === 'replaced') bucket.replaced += 1
      else if (liveState === 'missing') bucket.missing += 1
      if (rolledBackTargets.has(proposal.target)) bucket.rolledBack += 1
      const reads = usageBySkill.get(proposal.target) ?? []
      // A read only counts as a response to *this* merge when it is not older.
      const after = reads
        .map((row) => Date.parse(row.ts))
        .filter((when) => Number.isFinite(when) && when >= appliedMs)
        .sort((a, b) => a - b)
      if (after.length > 0) {
        bucket.readAfter += 1
        bucket.daysToFirstRead.push(Number(((after[0] - appliedMs) / dayMs).toFixed(2)))
      }
      buckets.set(month, bucket)
    }
    return [...buckets.values()]
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((bucket) => {
        const sorted = bucket.daysToFirstRead.slice().sort((a, b) => a - b)
        const median =
          sorted.length === 0
            ? null
            : sorted.length % 2 === 1
              ? sorted[(sorted.length - 1) / 2]
              : Number(((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2).toFixed(2))
        return {
          ...bucket,
          readRate: Number((bucket.readAfter / bucket.merged).toFixed(3)),
          medianDaysToFirstRead: median,
          // "Stuck" is the honest summary of a cohort: still the live body and
          // never replaced. A high read rate on changes that were all replaced
          // is not success.
          stuckRate: Number((bucket.stillLive / bucket.merged).toFixed(3)),
        }
      })
  })()

  // Decay: how long since a skill was last opened. A rule that nobody has read
  // in a quarter is either solved or dead, and either way it is costing context.
  const decay = (() => {
    const fresh = []
    const aging = []
    const dormant = []
    const never = []
    for (const entry of skills.effectiveness) {
      const last = entry.lastRead ? Date.parse(entry.lastRead) : NaN
      if (!Number.isFinite(last)) {
        never.push({ name: entry.name, status: entry.status })
        continue
      }
      const days = Math.floor((now - last) / dayMs)
      const row = { name: entry.name, daysSinceRead: days, status: entry.status }
      if (days <= 30) fresh.push(row)
      else if (days <= 90) aging.push(row)
      else dormant.push(row)
    }
    const sortByDays = (a, b) => a.daysSinceRead - b.daysSinceRead
    return {
      fresh: fresh.sort(sortByDays),
      aging: aging.sort(sortByDays),
      dormant: dormant.sort(sortByDays).reverse(),
      never,
      // The number a reader acts on: how much of the loaded rule set is cold.
      dormantCount: dormant.length,
    }
  })()

  // Agents: which tool's data the loop can trust. The verification levels come
  // from the adapter matrix; the rates come from what the queue actually holds.
  const droppedByTool = new Map()
  for (const drop of droppedTurns(scope, { cwd })) {
    const tool = typeof drop?.tool === 'string' && drop.tool !== '' ? drop.tool : 'unknown'
    droppedByTool.set(tool, (droppedByTool.get(tool) ?? 0) + 1)
  }
  const agents = [...byTool.values()]
    .map((entry) => {
      const measured = VERIFICATION[entry.tool]
      const levels = measured?.levels ?? null
      const verified = levels ? ['schema', 'runtime', 'events', 'e2e'].filter((level) => levels[level]).length : 0
      const toolDrops = droppedByTool.get(entry.tool) ?? 0
      return {
        tool: entry.tool,
        records: entry.records,
        failed: entry.failed,
        corrections: entry.corrections,
        dropped: toolDrops,
        verified,
        verifiedOn: measured?.verifiedOn ?? null,
      }
    })
    .map((entry) => {
      // Learnable per tool needs the per-tool pass over the queue; do it here so
      // the rates are comparable across tools rather than store-wide.
      const rows = queue.filter((record) => (typeof record?.tool === 'string' && record.tool !== '' ? record.tool : 'unknown') === entry.tool)
      const learnable = rows.filter((record) => (record?.signals ?? []).some((signal) => signal?.type === 'S1' || signal?.type === 'S2')).length
      return {
        ...entry,
        learnable,
        learnableRate: rows.length === 0 ? null : Number((learnable / rows.length).toFixed(3)),
      }
    })
    .sort((a, b) => b.records - a.records || a.tool.localeCompare(b.tool))

  // Trend: the same numbers per week, because "is this getting better" is a
  // different question from "what is the total".
  const weekOf = (value) => {
    const when = typeof value === 'string' ? Date.parse(value) : NaN
    if (!Number.isFinite(when)) return null
    const date = new Date(when)
    const day = date.getUTCDay() || 7
    date.setUTCDate(date.getUTCDate() - (day - 1))
    return date.toISOString().slice(0, 10)
  }
  const trendMap = new Map()
  const bucketFor = (week) => {
    if (!week) return null
    if (!trendMap.has(week)) {
      trendMap.set(week, { week, records: 0, learnable: 0, explicitCorrections: 0, merges: 0, rollbacks: 0 })
    }
    return trendMap.get(week)
  }
  for (const record of queue) {
    const bucket = bucketFor(weekOf(record?.ts))
    if (!bucket) continue
    bucket.records += 1
    let learnable = false
    for (const signal of record?.signals ?? []) {
      if (signal?.type === 'S1' || signal?.type === 'S2') learnable = true
      if (signal?.type === 'S2') bucket.explicitCorrections += Number(signal?.categories?.explicit) || 0
    }
    if (learnable) bucket.learnable += 1
  }
  for (const proposal of proposalRows.merged) {
    const bucket = bucketFor(weekOf(proposal?.appliedAt))
    if (bucket) bucket.merges += 1
  }
  for (const proposal of proposalRows.rolled_back) {
    const bucket = bucketFor(weekOf(proposal?.rollbackAt ?? proposal?.appliedAt))
    if (bucket) bucket.rollbacks += 1
  }
  const trend = [...trendMap.values()].sort((a, b) => a.week.localeCompare(b.week)).slice(-12)

  // Promotion: the claims a registry would want, when the caller names the
  // project stores to compare. Without roots there is nothing to compare, and a
  // guess would be the "seen in one project" mistake `promote` already refuses.
  const promotion = (() => {
    const named = typeof flags.projects === 'string'
      ? flags.projects.split(',').map((value) => value.trim()).filter(Boolean).map((value) => path.resolve(cwd, value))
      : []
    if (named.length === 0) return { roots: [], candidates: [] }
    const groups = new Map()
    const userClaims = new Set(
      readMemory('user', { cwd, home, onError: (err) => warnings.push(err) })
        .filter((entry) => entry?.status === 'merged')
        .map((entry) => String(entry.claim ?? '').trim()),
    )
    for (const root of named) {
      const file = path.join(root, '.nebis', 'memory.jsonl')
      let rows
      try {
        rows = readJsonl(file)
      } catch (err) {
        warnings.push({ file, message: err.message })
        continue
      }
      for (const entry of rows) {
        if (!entry || entry.status !== 'merged' || lifecycleOf(entry) !== 'active') continue
        const claim = String(entry.claim ?? '').trim()
        if (!claim) continue
        const group = groups.get(claim) ?? { claim, projects: [] }
        group.projects.push(root)
        groups.set(claim, group)
      }
    }
    const candidates = [...groups.values()]
      .filter((group) => shouldPromote(group.projects.map((project) => ({ project })), 2))
      .filter((group) => !userClaims.has(group.claim))
      .map((group) => ({ claim: group.claim, projects: [...new Set(group.projects)] }))
    return { roots: named, candidates }
  })()

  // Replay: the evidence the gate consumed.
  const runs = listReplayRuns(scope, { cwd, onError: (err) => warnings.push(err) })
  const verdicts = { improved: 0, tie: 0, regressed: 0 }
  const executors = { local: 0, docker: 0, unrecorded: 0 }
  for (const run of runs) {
    if (run?.verdict in verdicts) verdicts[run.verdict] += 1
    const type = run?.executor?.type
    if (type === 'docker') executors.docker += 1
    else if (type === 'local') executors.local += 1
    else executors.unrecorded += 1
  }

  // Memory: how much of what was learned still applies.
  const memory = lifecycleSummary(readMemory(scope, { cwd, home, onError: (err) => warnings.push(err) }))

  // A report is meant to leave this machine, so it says what it is before it
  // says anything else: a collector has to be able to tell a v1 report from
  // whatever v2 becomes, and which kernel and machine produced it.
  const storeRoot = layout(scope, { cwd }).root
  const projectBase = scope === 'project' ? discoverProjectRoot(cwd, { home: os.homedir() }) : null
  const report = {
    format: ANALYTICS_FORMAT,
    formatVersion: ANALYTICS_FORMAT_VERSION,
    generatedAt: nowIso(),
    kernel: { version: VERSION },
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      // A name an operator gives this machine, so a collector's output is
      // readable. Never a hostname: that is an asset tag, not a measurement.
      label: oneLine(process.env.NEBIS_MACHINE_LABEL ?? '', 64) || null,
    },
    project: {
      // The store, not the repository: two clones of one repo are two stores,
      // and pretending otherwise would merge two people's counters.
      id: sha256(storeRoot).slice(0, 12),
      label: projectBase === null ? null : path.basename(projectBase),
    },
    scope,
    days,
    since: sinceIso,
    records: {
      total: queue.length,
      learnable: learnableRecords,
      signals,
      corrections: correctionKinds,
      byTool: [...byTool.values()].sort((a, b) => b.records - a.records || a.tool.localeCompare(b.tool)),
    },
    batches,
    proposals,
    skills,
    cohorts,
    decay,
    agents,
    trend,
    promotion,
    replay: { runs: runs.length, verdicts, executors },
    memory,
    warnings: warnings.map((err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); its rows are not counted`),
  }

  const lines = [
    `analytics (${scope} scope, last ${days}d)`,
    '',
    `records: ${report.records.total} (${report.records.learnable} learnable)` +
      (Object.values(correctionKinds).some((count) => count > 0)
        ? ` — corrections: ${Object.entries(correctionKinds).filter(([, count]) => count > 0).map(([kind, count]) => `${kind} ${count}`).join(', ')}`
        : ''),
    ...report.records.byTool.map(
      (entry) => `  ${entry.tool.padEnd(18)} ${String(entry.records).padStart(4)}  failed ${entry.failed}  corrections ${entry.corrections}`,
    ),
    '',
    `batches: ${batches.closed} closed — ${batches.productive} productive, ${batches.empty} empty${batches.undecided > 0 ? `, ${batches.undecided} without a verdict` : ''}`,
    `proposals: ${proposals.merged} merged, ${proposals.rejected} rejected, ${proposals.rolled_back} rolled back, ${proposals.pending} pending` +
      `${proposals.forced > 0 ? ` (${proposals.forced} forced)` : ''}` +
      `${proposals.acceptRate === null ? '' : ` — accepted ${(proposals.acceptRate * 100).toFixed(1)}%`}`,
    `skills: ${skills.read}/${skills.total} read in the window` +
      (skills.top.length > 0 ? ` — most: ${skills.top.map((entry) => `${entry.name} (${entry.reads})`).join(', ')}` : ''),
    ...(skills.neverRead.length > 0 ? [`  never read: ${skills.neverRead.join(', ')}`] : []),
    `agents (records / learnable / verified):`,
    ...agents.map(
      (entry) =>
        `  ${entry.tool.padEnd(18)} ${String(entry.records).padStart(4)}  ${`${Math.round((entry.learnableRate ?? 0) * 100)}%`.padStart(4)}  ${entry.verified}/4` +
        `${entry.dropped > 0 ? `  dropped ${entry.dropped}` : ''}`,
    ),
    '',
    `skill effectiveness:`,
    ...(skills.effectiveness.length === 0
      ? ['  (no skills)']
      : skills.effectiveness
          .slice(0, 10)
          .map(
            (entry) =>
              `  ${entry.name.padEnd(22)} ${entry.status.padEnd(10)} merged ${entry.merged}  read ${entry.reads}${entry.lastRead ? `  last ${String(entry.lastRead).slice(0, 10)}` : ''}`,
          )),
    ...(cohorts.length > 0
      ? [
          '',
          `cohorts (by month of merge — did what we adopted keep working? reads are bounded by what the usage log still holds):`,
          ...cohorts.map(
            (cohort) =>
              `  ${cohort.month}  merged ${String(cohort.merged).padStart(2)}  read ${`${Math.round(cohort.readRate * 100)}%`.padStart(4)}` +
              `${cohort.medianDaysToFirstRead === null ? '' : `  first read ${cohort.medianDaysToFirstRead}d`}` +
              `  still live ${cohort.stillLive}${cohort.replaced > 0 ? `  replaced ${cohort.replaced}` : ''}` +
              `${cohort.rolledBack > 0 ? `  rolled back ${cohort.rolledBack}` : ''}`,
          ),
        ]
      : []),
    ...(decay.fresh.length + decay.aging.length + decay.dormant.length + decay.never.length > 0
      ? [
          '',
          `decay (time since a skill was last read):`,
          `  fresh ≤30d ${decay.fresh.length}   aging 31-90d ${decay.aging.length}   dormant >90d ${decay.dormantCount}   never read ${decay.never.length}`,
          ...(decay.dormant.length > 0
            ? [`  dormant: ${decay.dormant.slice(0, 6).map((item) => `${item.name} (${item.daysSinceRead}d)`).join(', ')}`]
            : []),
        ]
      : []),
    ...(trend.length > 0
      ? [
          '',
          'trend (weekly):',
          ...trend.map(
            (bucket) =>
              `  ${bucket.week}  records ${String(bucket.records).padStart(3)}  learnable ${String(bucket.learnable).padStart(3)}  merges ${bucket.merges}  rollbacks ${bucket.rollbacks}`,
          ),
        ]
      : []),
    ...(promotion.candidates.length > 0
      ? [
          '',
          `promotion candidates (seen in 2+ of ${promotion.roots.length} project stores):`,
          ...promotion.candidates.slice(0, 10).map((item) => `  ${item.claim.slice(0, 70)}  (${item.projects.length} projects)`),
        ]
      : []),
    '',
    `replay: ${report.replay.runs} run(s) — ${verdicts.improved} improved, ${verdicts.tie} tie, ${verdicts.regressed} regressed` +
      ` — ${executors.docker} sandboxed, ${executors.local} host${executors.unrecorded > 0 ? `, ${executors.unrecorded} unrecorded` : ''}`,
    `memory: ${memory.active} active, ${memory.scheduled} scheduled, ${memory.expired} expired, ${memory.retired + memory.rolled_back + memory.superseded} history`,
    '',
    `window: counts cover the last ${days}d of retained files; pruned records are not included`,
    ...(report.warnings.length > 0 ? ['', `WARNING — ${report.warnings.length} file(s) could not be read:`, ...report.warnings.map((item) => `  ${item}`)] : []),
  ]
  out(report, flags.json, lines.join('\n'))
}

function cmdAudit(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  const config = loadConfig(cwd)
  const configured = Number(config.AUTO_MERGE_ROLLBACK_DAYS)
  const windowDays = Number.isFinite(configured) && configured > 0 ? configured : 7
  const usageProblems = []
  const usage = readUsage(scope, { cwd, home, onError: (err) => usageProblems.push(err) })
  const now = Date.now()
  // `gc` prunes the usage log by `USAGE_RETENTION_DAYS`. A read older than that
  // horizon has no surviving record, so "not used" stops being evidence and
  // becomes an absence — the same distinction as an unreadable log, one row at a
  // time. Without this, pruning turned a read item into a stale one and
  // `--rollback` would retire it as never read.
  const usageRetentionDays = Number(loadConfig(cwd).USAGE_RETENTION_DAYS) > 0
    ? Number(loadConfig(cwd).USAGE_RETENTION_DAYS)
    : 180
  const usageHorizon = now - usageRetentionDays * 86400000
  const olderThanUsageHorizon = (stamp) => {
    const when = Date.parse(stamp ?? '')
    return Number.isFinite(when) && when < usageHorizon
  }
  const brokenProposals = []
  const mergedProposals = listProposals(scope, 'merged', {
    cwd,
    onError: (err) => brokenProposals.push(err),
  })
  // Ids only: the audit asks whether the claim a proposal created is still the
  // live one, and a map keeps that lookup from being a scan per row.
  const memoryById = new Map(
    readMemory(scope, { cwd, home, onError: () => {} })
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry) => [entry.id, entry]),
  )
  const rows = mergedProposals.map((proposal) => {
    // `appliedAt` must be a string: `Date.parse(12345)` coerces the number and
    // happily returns a date ~1000 years away, which reported an age of
    // -3,768,602 days instead of admitting it could not read the timestamp.
    const applied =
      typeof proposal.appliedAt === 'string' ? Date.parse(proposal.appliedAt) : Number.NaN
    const ageDays = Number.isFinite(applied) ? (now - applied) / 86400000 : null
    // A read only counts if it happened after the merge. Reading the previous
    // body and then replacing it used to satisfy `used`, so a change nobody
    // had read since it landed was reported as in use — the audit hiding
    // exactly the stale item it exists to find.
    const appliedMs = Number.isFinite(applied) ? applied : null
    // A merged skill body can be replaced out of band. After that the name is the
    // same but the artifact is not, so a later read says nothing about this merge
    // — and neither does its absence, because there is nothing left to roll back.
    // `superseded` is that state; `used`/`stale` are claims about a live body.
    // Three states, not two: what this merge produced can still be live, can have
    // been replaced (an edit for a skill, a later amend for a memory claim), or
    // can be gone entirely. The last two both mean the merge is history rather
    // than a candidate for retirement — auditing a superseded claim as "nobody
    // read it" asks for a rollback of the very change that replaced it.
    const liveState = mergedLiveState(scope, proposal, { cwd, memory: memoryById })
    // What a reviewer cannot get from `used`/`stale`: how strong the evidence is
    // (computed, never typed in) and whether the claim still applies.
    const memoryRow =
      proposal.scope === 'memory' && typeof proposal.memoryId === 'string'
        ? memoryById.get(proposal.memoryId) ?? null
        : null
    const superseded = liveState !== 'live'
    const used = usage.some((record) => {
      const matches =
        (record.kind === 'proposal' && record.name === proposal.id) ||
        (proposal.scope === 'skill' && record.kind === 'skill' && record.name === proposal.target) ||
        (proposal.scope === 'memory' && record.kind === 'memory' && record.name === proposal.memoryId)
      if (!matches) return false
      if (appliedMs === null) return true
      const when = Date.parse(record.ts)
      return Number.isFinite(when) && when >= appliedMs
    })
    return {
      id: proposal.id,
      scope: proposal.scope,
      target: proposal.target,
      appliedAt: proposal.appliedAt ?? null,
      ageDays,
      // `null` when the merged body is gone: a read of the replacement says
      // nothing about this merge, so neither `true` nor `false` is honest.
      used: superseded ? null : used,
      // Their absence past the retention horizon says nothing.
      usageTruncated: !used && olderThanUsageHorizon(proposal.appliedAt),
      // A forced merge is the one a reviewer should revisit: it went in
      // against a rule, not on its own evidence.
      forced: Boolean(proposal.forced),
      overrode: proposal.overrode ?? [],
      // No readable timestamp means the age is unknown, not zero: an item that
      // could never go stale would be permanently exempt from the T+7 audit.
      ageUnknown: ageDays === null,
      // With an unreadable usage log, "not used" is unproven: never call an
      // item stale on missing evidence.
      usageUnknown: usageProblems.length > 0,
      // The merged body is gone: the row is history, not a candidate for
      // retirement, and its `used` flag cannot be trusted either way.
      superseded,
      // Which of the two superseded states, so a reader can tell a hand edit from
      // a deletion without opening the store.
      liveState,
      ...(memoryRow
        ? { lifecycle: lifecycleOf(memoryRow), ...confidenceOf(memoryRow) }
        : {}),
      stale:
        // An expired claim is stale by its own statement, whatever its age: the
        // window asks "has this had time to prove itself", and a rule past its
        // `validUntil` has answered that question already.
        (memoryRow !== null && lifecycleOf(memoryRow) === 'expired') ||
        // Explicit rather than relying on `!null`: a superseded row is history.
        (!superseded &&
          usageProblems.length === 0 &&
          !(!used && olderThanUsageHorizon(proposal.appliedAt)) &&
          ageDays !== null &&
          ageDays >= windowDays &&
          !used),
    }
  })
  // Memory claims that no merged proposal accounts for — promoted ones, and
  // entries written into the store directly. `usage memory <id>` has always been
  // recorded for them and nothing ever read it, so a rule that reached every
  // agent on the machine was exempt from the audit that exists to prune unread
  // rules. They cannot be rolled back (there is no proposal), but they can be
  // retired, and `retireMemory` keeps its own hash fence.
  const covered = new Set(mergedProposals.map((proposal) => proposal.memoryId).filter(Boolean))
  const memoryProblems = []
  const standalone = readMemory(scope, { cwd, home, onError: (err) => memoryProblems.push(err) })
    .filter((entry) => entry && entry.status === 'merged' && typeof entry.id === 'string')
    .filter((entry) => !covered.has(entry.id))
    .map((entry) => {
      const merged = Date.parse(entry.ts)
      const appliedMs = Number.isFinite(merged) ? merged : null
      const used = usage.some((record) => {
        if (record.kind !== 'memory' || record.name !== entry.id) return false
        if (appliedMs === null) return true
        const when = Date.parse(record.ts)
        return Number.isFinite(when) && when >= appliedMs
      })
      const ageDays = appliedMs === null ? null : (now - appliedMs) / 86400000
      return {
        id: entry.id,
        source: 'memory',
        scope: 'memory',
        target: entry.id,
        lifecycle: lifecycleOf(entry),
        ...confidenceOf(entry),
        claim: typeof entry.claim === 'string' ? entry.claim : '',
        appliedAt: entry.ts ?? null,
        ageDays,
        used,
        forced: false,
        overrode: [],
        ageUnknown: ageDays === null,
        usageUnknown: usageProblems.length > 0 || memoryProblems.length > 0,
        usageTruncated: !used && olderThanUsageHorizon(entry.ts),
        stale:
          lifecycleOf(entry) === 'expired' ||
          (usageProblems.length === 0 &&
            memoryProblems.length === 0 &&
            !(!used && olderThanUsageHorizon(entry.ts)) &&
            ageDays !== null &&
            ageDays >= windowDays &&
            !used),
      }
    })
  rows.push(...standalone)

  if (flags.rollback) {
    const release = acquireStoreLock(scope, { cwd })
    try {
      for (const row of rows) {
        if (!row.stale) continue
        if (row.source === 'memory') {
          const entry = readMemory(scope, { cwd, home }).find((item) => item?.id === row.id)
          if (!entry) {
            row.retired = false
            row.rollbackError = `memory entry disappeared: ${row.id}`
            continue
          }
          const result = retireMemory(
            scope,
            { id: `audit:t+7:${row.id}`, memoryId: row.id, baseHash: memoryHash(entry) },
            { cwd, home },
          )
          row.retired = !result?.error
          if (result?.error) row.rollbackError = result.error
          continue
        }
        const result = rollbackMergedProposal(scope, row.id, cwd, 'audit:t+7')
        row.rolledBack = result.ok
        if (!result.ok) row.rollbackError = result.error
      }
    } finally {
      release()
    }
  }

  const forced = rows.filter((row) => row.forced)
  const undated = rows.filter((row) => row.ageUnknown)
  const text = [
    `T+${windowDays} audit (${rows.filter((row) => row.stale).length} stale, ${forced.length} forced${undated.length > 0 ? `, ${undated.length} undated` : ''})`,
    ...rows.map(
      (row) =>
        `  ${row.id}  ${row.scope}/${row.target}  age=${row.ageDays === null ? 'unknown' : `${row.ageDays.toFixed(1)}d`}  used=${row.used === null ? 'unknown' : row.used}${row.forced ? `  FORCED(${oneLine((row.overrode ?? []).join('+')) || 'unspecified'})` : ''}${row.superseded ? `  SUPERSEDED(the merged ${row.scope === 'memory' ? 'claim' : 'body'} is ${row.liveState === 'missing' ? 'gone' : 'replaced'}; use=unknown)` : ''}${row.lifecycle === 'expired' ? '  EXPIRED' : ''}${row.stale ? '  STALE' : ''}${row.rolledBack ? '  ROLLED BACK' : ''}${row.retired ? '  RETIRED' : ''}${row.rollbackError ? `  ERROR: ${oneLine(row.rollbackError)}` : ''}` +
        // A memory row is identified only by its hash; the claim is what the
        // reviewer actually needs to decide whether it still earns its place.
        (row.source === 'memory' && row.claim ? `  "${row.claim.slice(0, 70)}${row.claim.length > 70 ? '…' : ''}"` : ''),
    ),
    flags.rollback && rows.every((row) => !row.stale) ? 'nothing stale to roll back' : '',
    ...(rows.some((row) => row.usageTruncated)
      ? [
          '',
          `note — ${rows.filter((row) => row.usageTruncated).length} item(s) are older than USAGE_RETENTION_DAYS ` +
            `(${usageRetentionDays}d); a read that old has no surviving record, so they are not reported stale`,
        ]
      : []),
    ...(usageProblems.length > 0
      ? [
          '',
          `WARNING — the usage log could not be read, so nothing is reported stale:`,
          ...usageProblems.map((err) => `  ${err.file}  (${err.message})`),
        ]
      : []),
    ...(brokenProposals.length > 0
      ? [
          '',
          `WARNING — ${brokenProposals.length} merged proposal file(s) could not be read and are not audited:`,
          ...brokenProposals.map((err) => `  ${err.file}  (${err.message})`),
        ]
      : []),
  ]
    .filter(Boolean)
    .join('\n')
  out(
    {
      windowDays,
      rows,
      unreadable: brokenProposals.map((err) => ({ file: err.file, message: err.message })),
      // The text names these; the JSON has to as well, or a reader of the JSON
      // cannot tell why nothing was reported stale.
      usageUnreadable: usageProblems.map((err) => ({
        file: err.file,
        message: err.message,
        detail: 'could not be read, so nothing is reported stale',
      })),
      usageRetentionDays,
      usageTruncated: rows.filter((row) => row.usageTruncated).map((row) => row.id),
    },
    flags.json,
    text,
  )
}

/** The three external jobs, in the order a reader should wire them. */
function scheduleJobs(config) {
  const daily = String(config.DAILY_BATCH ?? '22:00')
  const weekly = String(config.WEEKLY_REPLAY ?? 'SUN 21:00')
  return {
    daily: {
      id: 'reflect',
      at: daily,
      command: 'nebis reflect',
      args: ['reflect'],
      purpose: 'open a reflection batch when the queue has a learnable failure',
    },
    weekly: {
      id: 'replay',
      at: weekly,
      command: 'nebis replay',
      args: ['replay'],
      purpose: 'review replay tasks/runs; run `replay run <task>` for each',
    },
    // B2: the T+7 rollback is a command, not a daemon. It belongs in the plan
    // beside the other two, or "nobody runs the audit" stays the default.
    audit: {
      id: 'audit',
      at: weekly,
      command: 'nebis audit --rollback',
      args: ['audit', '--rollback'],
      purpose: 'roll back merged items nobody read within the T+7 window',
    },
  }
}

const SCHEDULE_JOB_IDS = ['reflect', 'replay', 'audit']

/**
 * A crontab block for every job (or one, when `--job` names it).
 *
 * The schedule is validated at config load, but `--emit` hands the result to
 * another program that will run it: a value `parseSchedule` cannot read is
 * refused here rather than printed as a line cron silently ignores.
 */
function cronBlock(config, onlyJob = null) {
  const lines = []
  for (const job of Object.values(scheduleJobs(config))) {
    if (onlyJob && job.id !== onlyJob) continue
    const at = parseSchedule(job.at)
    if (!at) die(`cannot emit ${job.id}: ${JSON.stringify(job.at)} is not a schedule time`, 3)
    lines.push(`# nebis: ${oneLine(job.id)} — ${oneLine(job.purpose)}`)
    lines.push(`${at.minute} ${at.hour} * * ${at.weekday ?? '*'} ${job.command}`)
  }
  return lines.join('\n')
}

/**
 * A launchd plist for one job.
 *
 * One plist runs one program, so this takes a job rather than all three.
 * ProgramArguments starts with `nebis`, which launchd's minimal PATH may not
 * resolve; the XML comment says so instead of burying a unit that never runs.
 */
function launchdUnit(config, jobId) {
  const job = Object.values(scheduleJobs(config)).find((entry) => entry.id === jobId)
  const at = parseSchedule(job.at)
  if (!at) die(`cannot emit ${job.id}: ${JSON.stringify(job.at)} is not a schedule time`, 3)
  const interval = [
    '  <dict>',
    '    <key>Minute</key>',
    `    <integer>${at.minute}</integer>`,
    '    <key>Hour</key>',
    `    <integer>${at.hour}</integer>`,
    ...(at.weekday === null ? [] : ['    <key>Weekday</key>', `    <integer>${at.weekday}</integer>`]),
    '  </dict>',
  ].join('\n')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<!-- launchd runs with a minimal PATH; if `nebis` does not resolve there, replace it with the absolute path -->',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>com.nebis.${job.id}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>nebis</string>',
    ...job.args.map((arg) => `    <string>${arg}</string>`),
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    interval,
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '</dict>',
    '</plist>',
  ].join('\n')
}

function cmdSchedule(flags, cwd) {
  const config = loadConfig(cwd)

  // B3: emit the unit, never write it. The kernel's "plain files, no daemon"
  // promise is what makes it safe to wire into six tools; a scheduler file it
  // wrote would be the first thing it left running on a machine by itself.
  if (flags.emit !== undefined) {
    const emit = String(flags.emit)
    if (!['cron', 'launchd'].includes(emit)) {
      die(`invalid --emit: ${oneLine(emit)} (expected cron or launchd)`, 2)
    }
    const jobId = flags.job === undefined ? null : String(flags.job)
    if (jobId !== null && !SCHEDULE_JOB_IDS.includes(jobId)) {
      die(`invalid --job: ${oneLine(jobId)} (expected ${SCHEDULE_JOB_IDS.join(', ')})`, 2)
    }
    if (emit === 'launchd' && jobId === null) {
      die('--emit launchd needs --job (one plist runs one command)', 2)
    }
    const unit = emit === 'cron' ? cronBlock(config, jobId) : launchdUnit(config, jobId)
    const note =
      emit === 'cron'
        ? 'stdout only — add these lines with `crontab -e`; the kernel does not write or install them'
        : `stdout only — save it as ~/Library/LaunchAgents/com.nebis.${jobId}.plist and load it with launchctl; the kernel does not write or install it`
    out({ emit, job: jobId, unit, note }, flags.json, unit)
    return
  }
  if (flags.job !== undefined) die('--job only applies with --emit cron|launchd', 2)

  const plan = scheduleJobs(config)
  const payload = {
    daily: plan.daily,
    weekly: plan.weekly,
    audit: plan.audit,
    note: 'the kernel has no daemon; it prints this plan and emits a unit, but never installs one',
    emit: {
      cron: 'nebis schedule --emit cron',
      launchd: 'nebis schedule --emit launchd --job <reflect|replay|audit>',
    },
  }
  out(
    payload,
    flags.json,
    [
      `daily   ${plan.daily.at}   ${plan.daily.command}`,
      `weekly  ${plan.weekly.at}   ${plan.weekly.command}`,
      `audit   ${plan.audit.at}   ${plan.audit.command}`,
      '',
      payload.note,
      `emit:   ${payload.emit.cron}`,
      `        ${payload.emit.launchd}`,
    ].join('\n'),
  )
}

function cmdGc(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  if (!exists(layout(scope, { cwd, home }).root)) {
    die(`no ${scope} store at ${layout(scope, { cwd, home }).root} — run nebis init first`, 2)
  }
  const config = loadConfig(cwd)
  const result = withStoreLock(
    scope,
    () => applyGc(planGc(scope, { cwd, home, config }), { write: flags.write }),
    { cwd },
  )
  const planned = Object.values(result.plans).reduce((sum, files) => sum + files.length, 0)
  const text = [
    flags.write
      ? result.failed > 0
        ? `gc (${result.removed.length - (result.usageDropped > 0 ? 1 : 0)} of ${planned} removed, ${result.failed} failed)`
        : 'gc (files removed)'
      : 'gc plan (dry run — add --write to apply)',
    `scope: ${scope}`,
    ...Object.entries(result.plans).map(([name, files]) => `${name.padEnd(12)} ${String(files.length).padStart(4)}`),
    `usage        ${String(result.usage.dropped).padStart(4)}`,
    '',
    result.failed > 0
      ? `${result.failed} file(s) could not be removed; they are still in the store.`
      : result.removed.length > 0
        ? `${result.removed.length} file(s) updated/removed.`
        : 'nothing removed.',
    ...(result.unmanagedReports?.length
      ? [
          '',
          `note — ${result.unmanagedReports.length} director${result.unmanagedReports.length === 1 ? 'y' : 'ies'} in reports/ ${result.unmanagedReports.length === 1 ? 'is' : 'are'} not pruned:`,
          ...result.unmanagedReports.map((entry) => `  ${entry}`),
          '  the retention window covers files directly inside reports/ only',
        ]
      : []),
    ...(result.warnings?.length ? ['', ...result.warnings.map((warning) => `WARNING: ${warning}`)] : []),
  ].join('\n')
  out(
    {
      dryRun: !flags.write,
      scope,
      counts: {
        ...Object.fromEntries(Object.entries(result.plans).map(([name, files]) => [name, files.length])),
        usage: result.usage.dropped,
      },
      plans: result.plans,
      usage: { file: result.usage.file, dropped: result.usage.dropped },
      removed: result.removed,
      // Directories in reports/ are outside the retention window; saying so is
      // better than a count that reads as "the whole directory is managed".
      unmanagedReports: result.unmanagedReports ?? [],
      warnings: result.warnings ?? [],
      failed: result.failed ?? 0,
    },
    flags.json,
    text,
  )
  // A deletion that did not happen is a runtime failure, not a success with a
  // warning: a cron job pruning the store needs to notice.
  if (result.failed > 0) process.exit(1)
}

/**
 * Say what the renderer left out. A skill that claims to be project memory but
 * silently omits the oldest claims is worse than one that says so.
 */
function memoryNoteSuffix(memory) {
  if (!memory || typeof memory.dropped !== 'number') return ''
  const parts = []
  if (memory.dropped > 0) {
    parts.push(
      `${memory.rendered} of ${memory.entries} entries; ${memory.dropped} older entr${memory.dropped === 1 ? 'y' : 'ies'} not rendered`,
    )
  }
  if (memory.truncated > 0) parts.push(`${memory.truncated} claim(s) cut at ${MAX_CLAIM_CHARS} chars`)
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

function cmdExport(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const home = os.homedir()
  // Export into the project root, not the subdirectory the command ran from.
  const base = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd
  if (!exists(layout(scope, { cwd: base, home }).root)) {
    die(`no ${scope} store at ${layout(scope, { cwd: base, home }).root} — run nebis init --scope ${scope} first`, 2)
  }

  let targets
  try {
    targets = selectTargets({ tool: flags.tool, all: flags.all }, { cwd: base, home })
  } catch (err) {
    // A contradictory flag pair is a bad invocation, not a crash.
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }
  if (!targets) die(`unknown --tool: ${flags.tool}`, 2)
  if (targets.length === 0) die('no export targets detected; pass --tool or --all', 2)

  // Tolerant here: the counts are for display. `generateMemorySkill` is the
  // place that refuses to write from an unreadable file, so `--write` still
  // fails loudly instead of shipping a skill with holes.
  const storeRows = readMemory(scope, { cwd: base, home, onError: () => {} })
  const merged = activeMemory(storeRows).filter(
    (entry) => typeof entry.claim === 'string' && entry.claim.trim() !== '',
  )
  // What the generated skill deliberately leaves out. A count that only names
  // the included entries says nothing about a claim that expired yesterday.
  const memoryLifecycle = (() => {
    const counts = { active: 0, scheduled: 0, expired: 0 }
    for (const row of storeRows) {
      const state = lifecycleOf(row)
      if (state in counts) counts[state] += 1
    }
    return counts
  })()

  // Team knowledge is consumed where the project is: the project store wins a
  // name clash, so the team copy of a name the repo already defines is skipped
  // rather than linked and never loaded. A user-scope export is the developer's
  // own view and leaves the team source alone. Loaded before the tiers so a team
  // skill's own `tier` can decide whether it is linked or listed.
  const team =
    scope === 'project'
      ? loadTeam({ cwd: base, home, config: loadConfig(base) })
      : { configured: false, skills: [], revoked: [], deprecated: [], problems: [] }

  // Which skills load every turn and which wait for a matching task. The tier
  // lives in the body's frontmatter, so it travels with the skill — including a
  // team skill, whose provider decides how much context it may cost.
  const tiers = {}
  for (const name of listSkills(scope, { cwd: base, home })) {
    const skill = readSkill(scope, name, { cwd: base, home })
    if (skill) tiers[name] = tierOf(skill.text)
  }
  for (const skill of team.skills ?? []) {
    if (tiers[skill.name] === undefined) tiers[skill.name] = tierOf(skill.text)
  }

  let index
  if (flags.uninstall) {
    index = { name: INDEX_SKILL, entries: 0, retained: true }
  } else {
    // A team skill the project does not shadow can be on demand too.
    const ownNames = new Set(listSkills(scope, { cwd: base, home }))
    index = generateIndexSkill(scope, {
      cwd: base,
      home,
      tiers,
      teamSkills: (team.skills ?? []).filter((skill) => !ownNames.has(skill.name)),
      dryRun: !flags.write,
    })
    if (index.error) die(index.error, 3)
  }

  let memory
  if (flags.uninstall) {
    memory = { name: MEMORY_SKILL, entries: merged.length, retained: true, lifecycle: memoryLifecycle }
  } else if (flags.write) {
    // The generated skill is a read of memory.jsonl plus a write into skills/
    // and versions/. An accept running at the same moment would otherwise be
    // baked in half-applied.
    memory = withStoreLock(scope, () => generateMemorySkill(scope, { cwd: base, home }), { cwd: base, home })
    if (memory.error) die(memory.error, 3)
  } else {
    memory = { name: MEMORY_SKILL, entries: merged.length, wouldWrite: merged.length > 0, lifecycle: memoryLifecycle }
  }

  const results = planExport(scope, targets, {
    cwd: base,
    home,
    uninstall: flags.uninstall,
    teamSkills: team.skills,
    teamRoot: team.root ?? null,
    tiers,
    revokedSkills: (team.revoked ?? []).map((item) => item.name),
  }).map((plan) => applyExport(plan, { write: flags.write }))
  const changed = results.filter((r) => r.action === 'create' || r.action === 'remove')
  const refused = results.filter((r) => r.action === 'conflict' || r.action === 'error')
  const noun = merged.length === 1 ? 'entry' : 'entries'
  const lifecycleNote =
    memoryLifecycle.scheduled + memoryLifecycle.expired > 0
      ? `, ${memoryLifecycle.scheduled} not yet valid, ${memoryLifecycle.expired} expired (not rendered)`
      : ''
  const memoryNote = flags.uninstall
    ? `${merged.length} active ${noun} in the store (store retained)`
    : memory.error
      ? 'error'
      : memory.removed
        ? 'removed: no merged entries'
        : memory.written
          ? `generated${memoryNoteSuffix(memory)}${lifecycleNote}`
          : memory.unchanged
            ? `unchanged${memoryNoteSuffix(memory)}${lifecycleNote}`
            : memory.wouldWrite
              ? `would generate${lifecycleNote}`
              : `no active ${noun}${lifecycleNote}`

  const verb = flags.uninstall ? 'unexport' : 'export'
  const lines = [
    // The header must not claim a write that did not happen: with every path
    // refused the run changes nothing, and saying "files written" reads as
    // success for a command that is about to exit 5.
    flags.write && changed.length === 0 && refused.length > 0
      ? `${verb} (nothing written — ${refused.length} path(s) refused)`
      : flags.write
        ? `${verb} (files written)`
        : `${verb} plan (dry run — add --write to apply)`,
    `scope: ${scope}`,
    `memory: ${MEMORY_SKILL} — ${memoryNote}`,
    ...(index.entries > 0 || index.removed
      ? [
          `index: ${INDEX_SKILL} — ${
            index.removed
              ? 'removed: nothing on demand'
              : index.written
                ? `generated, ${index.entries} on-demand skill(s)`
                : index.unchanged
                  ? `unchanged, ${index.entries} on-demand skill(s)`
                  : `would generate, ${index.entries} on-demand skill(s)`
          }`,
        ]
      : []),
    ...targets.map((target) => `target: ${target.label}  ${targetRoot(target, { scope, cwd: base, home })}`),
    '',
    ...results.map(formatExportPlan),
    '',
    changed.length === 0 && refused.length === 0
      ? 'nothing to change.'
      : flags.write
        ? `${changed.length} link(s) ${flags.uninstall ? 'removed' : 'written'}.`
        : `${changed.length} link(s) would change. Re-run with --write to apply.`,
  ]
  if (refused.length > 0) {
    lines.push('', `${refused.length} path(s) refused — existing files were not overwritten.`)
  }

  out(
    {
      scope,
      dryRun: !flags.write,
      uninstall: Boolean(flags.uninstall),
      memory,
      index,
      targets: targets.map((target) => ({
        id: target.id,
        label: target.label,
        root: targetRoot(target, { scope, cwd: base, home }),
      })),
      plans: results.map((r) => ({
        target: r.target,
        skill: r.skill,
        // Which level the linked copy came from: the project store or the
        // external team source. A script exporting a team skill needs to know.
        level: r.level ?? scope,
        source: r.source,
        dest: r.dest,
        action: r.action,
        reason: r.reason,
        // Same lesson as the `adapters` plan: a field the text view prints and
        // the JSON projection forgets is a field that only half exists.
        note: r.note ?? null,
        applied: r.applied ?? false,
      })),
    },
    flags.json,
    lines.join('\n'),
  )
  // A refused path is a failed export. Exiting 0 let `export --write && ...`
  // continue after a target had been skipped.
  if (refused.length > 0) process.exit(5)
}

/**
 * B1, narrowly: adopt a memory `add` without a human only when the kernel can
 * vouch for the evidence itself.
 *
 * Off unless `AUTO_MERGE_MEMORY_ADD` is true. The conditions are the ones the
 * open decision named, and each is something a manual `proposal accept` would
 * otherwise ask a human to check: a memory `add` (additive and reversible by
 * `proposal rollback`, unlike an amend or any skill change), `confidence: high`
 * rather than merely above `MIN_CONFIDENCE`, a low mechanical risk with no
 * escalations, and every cited session observed in a retained queue.
 *
 * A candidate that fails any condition is left pending and named. Silence would
 * read as "the loop had nothing to do", which is the failure mode this whole
 * project keeps finding; and a skip is still a decision a reviewer can act on.
 *
 * The merge is recorded with `forced: true` / `overrode: ['auto-merge']` — the
 * shape a human override writes — so `audit` lists it with the rule it
 * overrode and `proposal show` says what moved it.
 */
function autoMergeMemoryAdds(scope, batch, config, cwd) {
  const result = { enabled: config.AUTO_MERGE_MEMORY_ADD === true, merged: [], skipped: [] }
  if (!result.enabled) return result
  const openedAt = Date.parse(batch?.created ?? '')
  if (!Number.isFinite(openedAt)) return result
  const candidates = listProposals(scope, 'pending', { cwd }).filter((proposal) => {
    const when = Date.parse(proposal?.ts ?? '')
    return Number.isFinite(when) && when >= openedAt && proposal.scope === 'memory' && proposal.action === 'add'
  })
  if (candidates.length === 0) return result

  const usage = observedSessions(scope, cwd)
  const observed = new Set(usage.observedSessions)
  for (const proposal of candidates) {
    const skip = (reason) => result.skipped.push({ id: proposal.id, reason })
    try {
      assertProposalShape(proposal)
    } catch (err) {
      if (err instanceof ValidationError) {
        skip(`invalid-shape(${oneLine(err.message)})`)
        continue
      }
      throw err
    }
    if (proposal.confidence !== 'high') {
      skip('confidence-not-high')
      continue
    }
    // "The evidence session was observed" is the whole basis for acting without a
    // human. An empty retained queue cannot vouch for anything, so it is not
    // "nothing contradicted the claim" — there is no evidence at all.
    if (observed.size === 0) {
      skip('no-observed-session')
      continue
    }
    const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
    const unseen = [
      ...new Set(
        evidence
          .map((entry) => entry?.session)
          .filter((session) => typeof session === 'string' && session !== '' && !observed.has(session)),
      ),
    ]
    if (unseen.length > 0) {
      skip(`evidence-not-observed(${unseen.slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
      continue
    }
    let risk
    try {
      risk = classify(proposal, config, usage)
    } catch (err) {
      if (err instanceof RiskError) {
        skip(`risk-refused(${oneLine(err.message)})`)
        continue
      }
      throw err
    }
    if (risk.risk !== 'low') {
      skip(`risk-${risk.risk}(${risk.escalate.join(', ') || 'rule'})`)
      continue
    }
    const gate = passesGate(proposal, config, null)
    if (!gate.pass) {
      skip(`gate:${gate.reason}`)
      continue
    }
    const entry = appendMemory(
      scope,
      {
        claim: proposal.claim,
        evidence: proposal.evidence,
        status: 'merged',
        proposal: proposal.id,
        kind: proposal.kind ?? 'fact',
        project: proposal.project ?? discoverProjectRoot(cwd, { home: os.homedir() }),
      },
      { cwd },
    )
    moveProposal(
      scope,
      proposal.id,
      'pending',
      'merged',
      {
        reason: 'auto-merged',
        risk: 'low',
        beforeHash: null,
        afterHash: null,
        memoryId: entry.id,
        forced: true,
        overrode: ['auto-merge'],
      },
      { cwd },
    )
    result.merged.push({ id: proposal.id, memoryId: entry.id })
  }
  return result
}

function cmdReflect(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const release = acquireStoreLock(scope, { cwd })
  try {

  if (flags.done || flags.cancel) {
    const open = readBatch(scope, { cwd })
    if (!open) die('no open reflection batch', 2)
    if (typeof open.id !== 'string' || !/^b-[a-z0-9-]+$/.test(open.id)) {
      if (flags.cancel) {
        fs.unlinkSync(layout(scope, { cwd }).batch)
        out({ closed: true, id: null, reason: 'corrupt' }, flags.json, 'corrupt batch.json removed')
        return
      }
      die('batch.json is corrupt; run `nebis reflect --cancel` to clear it', 2)
    }
    const reason = flags.cancel ? 'cancelled' : 'done'
    // Did this batch produce anything? Every proposal written during its life
    // counts, whichever bucket it ended in — the question is whether the loop
    // turned observations into a decision, not whether a human accepted it.
    const openBatch = readBatch(scope, { cwd })
    const openedAt = Date.parse(openBatch?.created ?? '')
    const produced = Number.isFinite(openedAt)
      ? ['pending', 'merged', 'rejected', 'rolled_back'].reduce(
          (sum, bucket) =>
            sum +
            listProposals(scope, bucket, { cwd }).filter((proposal) => {
              const when = Date.parse(proposal?.ts ?? '')
              return Number.isFinite(when) && when >= openedAt
            }).length,
          0,
        )
      : null
    // B1, after `produced` so the batch's own count is unchanged by what happens
    // next: the merge moves one proposal from pending to merged, and both buckets
    // were already counted. `--cancel` never adopts anything.
    const autoMerge =
      reason === 'done'
        ? autoMergeMemoryAdds(scope, openBatch, loadConfig(cwd), cwd)
        : { enabled: false, merged: [], skipped: [] }
    const batch = closeBatch(scope, { reason, produced }, { cwd })
    const empty = produced === 0 && reason === 'done'
    const lines = [`${batch.id} closed (${reason})`]
    if (empty) {
      lines.push(
        '',
        `${batch.records?.length ?? 0} record(s) produced no proposal. ` +
          'If they contained nothing learnable that is fine; otherwise the reflection did not do its job.',
      )
    }
    if (autoMerge.enabled) {
      lines.push(
        '',
        `auto-merge (AUTO_MERGE_MEMORY_ADD): ${autoMerge.merged.length} merged, ${autoMerge.skipped.length} skipped`,
      )
      for (const merged of autoMerge.merged) lines.push(`  + ${merged.id}  memory ${merged.memoryId}`)
      for (const skipped of autoMerge.skipped) lines.push(`  - ${skipped.id}  skipped: ${skipped.reason}`)
    }
    out({ closed: true, id: batch.id, reason, produced, autoMerge }, flags.json, lines.join('\n'))
    return
  }

  let batch = readBatch(scope, { cwd })
  if (batch && (typeof batch.id !== 'string' || !/^b-[a-z0-9-]+$/.test(batch.id))) {
    die('batch.json is corrupt; run `nebis reflect --cancel` to clear it', 2)
  }

  if (!batch) {
    const counter = readCounter(scope, { cwd })
    const sinceMs = new Date(counter.since ?? 0).getTime()
    const since = Number.isFinite(sinceMs) ? sinceMs : 0
    const records = readQueueSince(scope, since, { cwd, onError: () => {} })
    if (!records.some(isLearnable)) {
      out(
        { due: false, reason: 'no-learnable-record', counter: counter.n, records: records.length },
        flags.json,
        `no reflection due (${counter.n} task(s) in window, no S1/S2)`,
      )
      return
    }
    batch = writeBatch(
      scope,
      {
        id: newBatchId(),
        created: nowIso(),
        reason: 'manual',
        since: counter.since ?? null,
        records,
        attempts: 0,
      },
      { cwd },
    )
    resetCounter(scope, { cwd })
  }

  batch.attempts = (batch.attempts ?? 0) + 1
  batch.lastAttempt = nowIso()
  writeBatch(scope, batch, { cwd })

  const records = Array.isArray(batch.records) ? batch.records : []
  const text = [
    `reflection batch ${batch.id} — ${records.length} record(s), attempt ${batch.attempts}`,
    // `summarize` already collapses its own fields; `tool` and `outcome` are
    // interpolated here too, and a record written before that was true can still
    // hold a newline.
    ...records.map(
      (record) =>
        `  ${record.ts}  ${oneLine(record.tool)}  ${oneLine(record.outcome)}  ${summarize(record)}`,
    ),
    '',
    'Write the proposals, run `nebis propose --file ...` for each, then `nebis reflect --done`.',
  ].join('\n')
  out({ due: true, batch, records }, flags.json, text)
  } finally {
    release()
  }
}

/**
 * A list heading that admits what could not be read.
 *
 * `rejected (0)` with an unreadable file in `rejected/` reads as an empty
 * directory; `replay tasks (1)` with a torn task file reads as one task. The
 * files are named below, but the count is what a reader trusts.
 */
function countHeading(label, count, broken, kind) {
  const hidden = (broken ?? []).filter((err) => !kind || String(err.file ?? '').includes(kind)).length
  return hidden > 0 ? `${label} (${count}, ${hidden} unreadable)` : `${label} (${count})`
}

function cmdReplay(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const action = args[0] ?? 'list'

  if (action === 'list') {
    const broken = []
    const onError = (err) => broken.push(err)
    const tasks = listReplayTasks(scope, { cwd, onError })
    const runs = listReplayRuns(scope, { cwd, onError })
    out(
      { tasks, runs, unreadable: broken.map((err) => ({ file: err.file, message: err.message })) },
      flags.json,
      [
        // Same rule as `proposal list`: a count that silently excludes the files
        // it could not read makes the list look shorter than the directory is.
        countHeading(`replay tasks`, tasks.length, broken, 'tasks'),
        ...tasks.map((task) => `  ${task.id}  target=${task.target}  runs=${task.runs ?? 3}`),
        '',
        countHeading(`replay runs`, runs.length, broken, 'runs'),
        ...runs.map(
          (run) =>
            `  ${run.id}  ${run.task}  ${run.verdict}  sigma=${Number(run.sigma ?? 0).toFixed(4)}  delta=${Number(run.delta ?? 0).toFixed(4)}`,
        ),
        ...(broken.length > 0
          ? ['', `WARNING — ${broken.length} replay file(s) could not be read:`, ...broken.map((err) => `  ${err.file}`)]
          : []),
      ].join('\n'),
    )
    return
  }

  if (action === 'show') {
    const id = args[1]
    if (!id) die('replay show <run-id>', 2)
    let run
    try {
      run = readReplayRun(scope, id, { cwd })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!run) die(`no replay run ${id}`, 2)
    out(run, flags.json, JSON.stringify(run, null, 2))
    return
  }

  if (action === 'run') {
    const id = args[1]
    if (!id) die('replay run <task-id>', 2)

    let task
    try {
      task = readReplayTask(scope, id, { cwd })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!task) die(`no replay task ${id}`, 2)

    let normalized
    try {
      normalized = validateReplayTask(task, id)
    } catch (err) {
      if (err instanceof ReplayError) die(err.message, 2)
      throw err
    }

    const taskRuns = normalized.runs ?? 3
    const runs = flags.runs === undefined ? taskRuns : Number(flags.runs)
    if (!Number.isInteger(runs) || runs < 3 || runs > 10) {
      die('--runs must be an integer from 3 to 10', 2)
    }
    if (runs !== taskRuns) {
      // A run card states how much evidence a change needs. Letting a flag
      // lower it silently turns "3 runs proved this" into a claim whose size
      // nobody can check afterwards.
      process.stderr.write(
        `nebis: --runs ${runs} overrides the task card's ${taskRuns}; the run records both\n`,
      )
    }
    const dirs = [normalized.cwd, normalized.baseline.cwd, normalized.candidate?.cwd]
      .filter((value) => typeof value === 'string')
      .map((value) => path.resolve(cwd, value))
    for (const dir of dirs) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`replay cwd does not exist: ${dir}`, 2)
    }

    // Resolving the executor before the warning means a card that asks for an
    // unusable image fails as a bad invocation, not as a failed measurement.
    let executor
    try {
      executor = resolveExecutor(normalized, loadConfig(cwd))
    } catch (err) {
      if (err instanceof ReplayError) die(err.message, 2)
      throw err
    }
    process.stderr.write(
      'nebis: replay executes user-defined commands (baseline and candidate); ' +
        `they run ${executor.type === 'docker' ? `in ${executor.image} with no network by default` : 'on this host'}, ` +
        'and see an allowlisted environment, not the caller\'s\n',
    )
    let result
    try {
      result = runReplay(normalized, { cwd, runs, config: loadConfig(cwd) })
    } catch (err) {
      // A card the runner rejects (its artifact is missing, its score type is
      // unusable) is a bad invocation: the operator has to fix the card, and a
      // script needs to tell that apart from a command that ran and failed.
      if (err instanceof ReplayError) die(err.message, 2)
      die(`replay failed: ${err.message}`, 1)
    }

    // The body the run actually measured. Without it a run was evidence that a
    // *target* improved, not evidence that *this* body improved — so a run taken
    // against one body could carry a proposal that rewrites it into something
    // else, and the 2σ gate would pass on a measurement of a different artifact.
    const measured = readSkill(scope, normalized.target, { cwd })

    const record = {
      // Same rule: a run id is resolved later (`replay show`, proposal replay
      // references), so it must not depend on the clock alone.
      id: `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      task: normalized.id,
      // Absent when the target skill does not exist yet — a run can legitimately
      // measure the absence of a body (`add` proposals), and `null` says so
      // rather than pretending a hash was taken.
      targetHash: measured ? measured.hash.slice(0, 12) : null,
      // Two numbers, so a later reader can tell whether the evidence was as
      // strong as the card asked for.
      runsRequested: taskRuns,
      runsOverridden: runs !== taskRuns,
      started: nowIso(),
      ...result,
      finished: nowIso(),
    }
    writeReplayRun(scope, record, { cwd })

    const text = [
      `${record.id}  ${record.task}  ${record.verdict}  sigma=${Number(record.sigma).toFixed(4)}  delta=${Number(record.delta).toFixed(4)}`,
      ...(record.warnings?.length ? record.warnings.map((warning) => `WARNING: ${warning}`) : []),
      `baseline: mean=${Number(record.baseline.mean).toFixed(4)} scores=${record.baseline.results.map((entry) => entry.score).join(',')}`,
      `candidate: mean=${Number(record.candidate.mean).toFixed(4)} scores=${record.candidate.results.map((entry) => entry.score).join(',')}`,
      '',
      `cite it in a proposal: "replay": { "runId": "${record.id}" }`,
    ].join('\n')
    out(record, flags.json, text)
    return
  }

  die(`unknown replay action: ${action}`, 2)
}

/* ------------------------------------------------------------------ main */

/**
 * Reject a value flag given twice.
 *
 * `parseArgs` keeps the last value and says nothing, so `export --tool agents
 * --tool codex` exported codex and dropped agents without a word — the same
 * "two flags ask for different things" problem as `--tool` with `--all`, which
 * is already refused. Every value flag is single-valued here.
 */
function assertNoRepeatedFlags(argv) {
  const seen = new Map()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (typeof arg !== 'string' || !arg.startsWith('--')) continue
    // `--flag=value` and `--flag value` are both accepted by parseArgs.
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    // Short aliases are booleans in this CLI; skipping them keeps `-h` from
    // being counted as a value flag.
    if (name === '-h' || name === '-v') continue
    const valued = !['--apply', '--write', '--uninstall', '--json', '--force', '--done', '--cancel', '--all', '--rollback', '--help', '--version', '-h', '-v'].includes(name)
    if (!valued) continue
    const value = arg.includes('=') ? arg.slice(name.length + 1) : (argv[i + 1] ?? '')
    if (seen.has(name)) {
      die(`${name} was given twice (${seen.get(name)}, ${value}); pass it once`, 2)
    }
    seen.set(name, value)
  }
}

export async function main(argv = process.argv.slice(2)) {
  assertNoRepeatedFlags(argv)
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        scope: { type: 'string' },
        tool: { type: 'string' },
        source: { type: 'string' },
        days: { type: 'string' },
        schema: { type: 'boolean', default: false },
        file: { type: 'string' },
        reason: { type: 'string' },
        command: { type: 'string' },
        apply: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        uninstall: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        done: { type: 'boolean', default: false },
        cancel: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        runs: { type: 'string' },
        restore: { type: 'string' },
        show: { type: 'string' },
        projects: { type: 'string' },
        session: { type: 'string' },
        emit: { type: 'string' },
        job: { type: 'string' },
        rollback: { type: 'boolean' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    })
  } catch (err) {
    die(err.message, 2)
  }

  const flags = parsed.values
  jsonRequested = Boolean(flags.json)
  const [command, ...args] = parsed.positionals

  // `--scope nope` is a bad invocation whatever the command is — and four of them
  // (`doctor`, `skills`, `adapters`, `schedule`) used to accept it silently: they
  // never call `resolvedScope`, so the value went unchecked and the command ran as
  // if it had been typed correctly. Validated once, here, so no command can be the
  // exception; `hook` keeps its own path because it must never exit non-zero.
  if (flags.scope !== undefined && command !== 'hook') {
    // The team level is read-only and belongs to someone else. Saying "invalid"
    // would send the reader looking for a typo in a scope that exists by design.
    if (flags.scope === 'team') die('the team source is read-only; nothing writes to it', 2)
    if (!['project', 'user'].includes(flags.scope)) die(`invalid --scope: ${flags.scope}`, 2)
  }
  const cwd = process.cwd()

  if (flags.version) return out(VERSION, flags.json, VERSION)
  if (flags.help || !command) {
    process.stdout.write(HELP)
    return
  }

  try {
    await dispatch(command, flags, args, cwd)
  } catch (err) {
    reportCrash(err)
  }
}

async function dispatch(command, flags, args, cwd) {
  switch (command) {
    case 'init':
      return cmdInit(flags, cwd)
    case 'record':
      return cmdRecord(flags, cwd)
    case 'hook':
      return cmdHook(flags, cwd)
    case 'reflect':
      return cmdReflect(flags, cwd)
    case 'replay':
      return cmdReplay(flags, args, cwd)
    case 'status':
      return cmdStatus(flags, cwd)
    case 'doctor':
      return cmdDoctor(flags, cwd)
    case 'adapters':
      return cmdAdapters(flags, cwd)
    case 'export':
      return cmdExport(flags, cwd)
    case 'gc':
      return cmdGc(flags, cwd)
    case 'schedule':
      return cmdSchedule(flags, cwd)
    case 'usage':
      return cmdUsage(flags, args, cwd)
    case 'audit':
      return cmdAudit(flags, cwd)
    case 'analytics':
      return cmdAnalytics(flags, cwd)
    case 'promote':
      return cmdPromote(flags, cwd)
    case 'propose':
      return cmdPropose(flags, args, cwd)
    case 'proposal':
      return cmdProposal(flags, args, cwd)
    case 'skills':
      return cmdSkills(flags, cwd)
    case 'versions':
      return cmdVersions(flags, args, cwd)
    default:
      dieBlock(`unknown command: ${oneLine(command)}\n\n${HELP}`, 2)
  }
}
