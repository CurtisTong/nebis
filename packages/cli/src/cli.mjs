import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { allAdapters, getAdapter, inspectAll, verificationBadge } from './adapters.mjs'
import { applyPlan, formatPlan, planUnwiring, planWiring } from './wire.mjs'
import { translateHook } from './hook.mjs'
import { ReplayError, resolveExecutor, runReplay, validateReplayTask } from './replay.mjs'
import { applyGc, planGc } from './gc.mjs'
import { INDEX_SKILL, MEMORY_SKILL, applyExport, generateIndexSkill, tierOf, formatExportPlan, MAX_CLAIM_CHARS, generateMemorySkill, planExport, selectTargets, targetRoot } from './export.mjs'
import { RecordError, decideTrigger, isLearnable, normalize, summarize } from './record.mjs'
import { activeMemory, confidenceWordOf, dayOf, lifecycleOf } from './lifecycle.mjs'
import { RiskError, classify, parseSchedule, passesGate } from './risk.mjs'
import { defaultWriteScope, discoverProjectRoot, findProjectRoot, shouldPromote } from './scope.mjs'
import { loadTeam } from './team.mjs'
import { SKILL_NAME, ValidationError, assertProposalShape, assertSkillName, assertVersionHash } from './validate.mjs'
import { BATCH_ID, acquireStoreLock, appendMemory, appendProposalMemory, appendUsage, appendQueue, bumpCounter, closeBatch, initScope, layout, listProposals, listSkills, memoryHash, memoryWrites, moveProposal, foreignVersionFiles, proposalsSince, recordDroppedTurn, readBatch, readCounter, readMemory, readSkill, readQueueSince, summarizeBatch, showVersion, readReplayRun, readReplayTask, readUsage, listReplayRuns, listReplayTasks, resetCounter, restoreSkill, skillVersions, writeBatch, withStoreLock, writeReplayRun, replayLedger } from './store.mjs'
import { appendJsonl, exists, nowIso, oneLine, readJson, sha256, shortSessionId, today, readJsonl } from './util.mjs'
import { KERNEL_ROOT, VERSION, assertProjectDirectory, die, dieBlock, loadConfig, out, reportCrash, resolvedScope, setJsonRequested } from './cli-core.mjs'
import { applyMemoryHistory, cmdProposal, cmdPropose, replayRunHistory } from './proposal.mjs'
import { submissionSkipReason, submitReflection } from './reflect-submit.mjs'
import { LOCALES, normalizeLocale } from './locale.mjs'
import { cmdProvider, cmdPublish } from './publish.mjs'
import { cmdPull } from './pull.mjs'
import { buildEffects, exposureKey, projectDigest } from './exposure.mjs'
import { cmdGaps, repeatedInBatch } from './gaps.mjs'
import { cmdHealth } from './health.mjs'
import { cmdInsights } from './insights.mjs'
import { cmdImprove } from './improve.mjs'
import { cmdLessons } from './lessons.mjs'
import { cmdCompare } from './compare.mjs'
import { cmdDemo } from './demo.mjs'
import { cmdCorrections } from './corrections.mjs'
import { cmdPatterns } from './patterns.mjs'
import { cmdStale } from './stale.mjs'
import { cmdReview } from './roi.mjs'
import { recordReflectionUsage } from './reflection-usage.mjs'
import { cmdCost } from './cost.mjs'
import { cmdTasks } from './tasks.mjs'
import { buildMeasuredTasks } from './usage-tasks.mjs'
import { cmdFeedback } from './feedback.mjs'
import { cmdToday } from './today.mjs'
import { evaluatePilot, pilotExample } from './pilot.mjs'
import { cmdKnowledgeReview } from './knowledge-review.mjs'
import { recordDecision } from './decisions.mjs'
import { cmdSync } from './sync.mjs'
import { observeTask, turnDigest, explicitTaskKey } from './boundaries.mjs'
import { assignExperiment, cmdExperiment } from './experiment.mjs'
import { cmdSkillAudit } from './skill-audit.mjs'
import { cmdImpact } from './impact.mjs'
import { cmdOutcomes } from './outcomes.mjs'
import { cmdSetup } from './setup.mjs'
import { cmdPreflight } from './preflight.mjs'
import { cmdRanking } from './ranking.mjs'
import { cmdConflicts } from './conflicts.mjs'
import { cmdRecall, promptContext } from './recall.mjs'
import { cmdRecurrence } from './recurrence.mjs'
import { cmdDoctor, cmdStatus, cmdAudit } from './inspect.mjs'
import { cmdAnalytics } from './analytics.mjs'
import { assertDays, cmdReport } from './report.mjs'
import { cmdExplain } from './explain.mjs'
import { cmdTrace } from './trace.mjs'
import { configErrors, observedSessions } from './views.mjs'

const HELP_SHORT = `nebis ${VERSION}: a local, auditable asset layer for AI collaboration

Usage: nebis <command> [options]

Core commands:
  add <text…>             record a rule or skill (--skill) and apply it right away
  today [--review]        show pending items and review deliveries interactively
  recall <text…>          search local rules and skill descriptions
  status                  show active scopes, counts and pending batches
  ui [--write]            open/save the offline AI asset library page (--examples)
  import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
  reflect                 open or inspect the pending reflection batch
  proposal list|show|accept  review and adopt pending proposals
  export [--write]        export active rules and skills into host directories
  setup [--tool <id>]     connect a host (claude-code, codex, zcode, etc.)
  mcp [--list|--examples] run the stdio MCP server (recall, capture, list_assets)
  demo                    try the full loop in an isolated temp directory

Command groups:
  asset <cmd>             skills, knowledge, proposals, replay, versions, gaps, health
  eval <cmd>              experiments, ROI, cost, feedback, reports, insights (frozen)
  remote <cmd>            provider, publish, pull, promote
  ops <cmd>               init, adapters, doctor, gc, audit, schedule, trace, explain

Run \`nebis --help --all\` to list all legacy top-level commands and every flag.
`

const COMMAND_GROUPS = {
  asset: {
    status: 'active',
    description: 'Manage assets, proposals, skills, replay verification and quality checks.',
    commands: ['skills', 'knowledge', 'propose', 'proposal', 'replay', 'versions', 'gaps', 'health', 'conflicts', 'stale', 'corrections', 'improve', 'patterns', 'recurrence'],
  },
  eval: {
    status: 'frozen',
    description: 'Evaluation, experiments, cost, feedback and BI reports (frozen; planned for @nebis/eval).',
    commands: ['experiment', 'pilot', 'preflight', 'roi', 'impact', 'cost', 'tasks', 'feedback', 'sync', 'daily', 'weekly', 'insights', 'report', 'analytics', 'outcomes', 'effects', 'compare', 'lessons', 'ranking', 'today'],
  },
  remote: {
    status: 'active',
    description: 'Team and remote knowledge provider operations.',
    commands: ['provider', 'publish', 'pull', 'promote'],
  },
  ops: {
    status: 'active',
    description: 'Store initialization, adapter wiring, maintenance, audit and low-level hooks.',
    commands: ['init', 'adapters', 'doctor', 'gc', 'audit', 'schedule', 'trace', 'explain', 'usage', 'hook', 'record', 'reflect-submit', 'reflection-usage'],
  },
}

const HELP = `nebis ${VERSION}: a local, auditable asset layer for AI collaboration

Usage: nebis <command> [options]

  asset <cmd>             group: skills, knowledge, proposals, replay, quality checks
  eval <cmd>              group: experiments, ROI, cost, feedback, reports (frozen)
  remote <cmd>            group: provider, publish, pull, promote
  ops <cmd>               group: init, adapters, doctor, gc, audit, schedule, hooks

  init                    create the store for a scope (default: project)
  add <text…>             record a rule or skill (--skill), accept and export it (--draft, --no-export)
  hook --tool <id>        translate a native tool hook payload from stdin, queue it
  record                  read a normalized record on stdin, queue it, decide trigger
  setup [--tool <id>]     auto-detect a unique host or preview install or upgrade for zcode, claude-code or codex (project by default)
  setup --uninstall       preview removal of managed commands, --write applies it
  setup --tool <id> --write  initialize storage and apply the reviewed hooks
  preflight --file <path> verify paired directories and acceptance hashes before dispatch
  preflight --examples    print an editable evaluation manifest
  ranking [--file <path>] preview weights and manual-only versions, --write applies, --uninstall --write clears
  conflicts               check active rules for incompatible requirements (read-only)
  recall <text…>          find relevant local memory and skill descriptions (read-only)
  reflect --compact       only learnable records, once, with batch counts
  reflect                 show the durable reflection batch (creates one if due)
  reflect --done          mark the open batch consumed
  reflect --cancel        discard the open batch
  reflection-usage        record a DSH reflection request from stdin (--scope and --json required)
  reflect-submit          submit memory drafts from stdin and close the matching batch
  propose --file <path>   file a proposal written from a reflection batch
  replay                  list replay tasks and recorded runs
  replay --examples       print starter task cards (never writes them)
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
  ui [--write]            summarize or save the offline AI asset library page (--html, --examples)
  import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
  mcp [--list|--examples] run the stdio MCP server (recall, capture, list_assets)
  gc                      plan history retention (dry run)
  gc --write              remove old queue/versions/replay/batches/reports
  schedule                print the external daily/weekly/audit scheduler plan
  schedule --emit cron    print a crontab block to stdout (never installs it)
  usage [skill|memory|proposal] <name>  record that a merged item was read
  usage skill <name…> --any-scope  record skill reads in whichever store holds each skill (adapters)
  audit                   report merged items older than the T+7 window without usage
  gaps                    find repeated failure and correction evidence (default 30 days)
  health                  prioritize skills for review using session evidence (default 30 days)
  improve [skill]         suggest edits and checks for repeated post-read failures
  lessons --file <path>   distill review drafts from paired acceptance checks
  cost [--days <n>]       estimate retained usage by model, price version and currency
  cost --examples         print editable offline prices per million tokens
  sync --tool zcode --db <path>  preview local project usage, --write imports metadata
  tasks [--days <n>]      inspect task boundaries, host usage and explicit acceptance
  feedback --pending [--sample <percent>]  list deliveries awaiting review
  feedback --task <id> --review-token <hash> --displayed --write  confirm a visible sampled card
  feedback --latest --accepted  preview a review and get a pinned task ID
  feedback --batch <id,id> --accepted  preview several reviews, --write saves them
  feedback --task <id> --test-result <path>  attach a local test summary
  feedback --accepted|--rejected|--corrected|--skip  preview a task review, --write saves it
  experiment plan|start|stop|report  inspect or manage the project recall study
  roi [--file <path>]     check net savings and sensitivity, or review coverage without pairs
  today                   review outstanding work, recall and experiment progress
  today --review          interactively review the featured pending task (terminal only)
  pilot --file <path>     compare independent weekly strategy pairs offline (--examples for input)
  knowledge inspect       read selected local versions by IDs from stdin
  knowledge govern        preview versioned changes from stdin, --write requires reviewToken
  knowledge [--days <n>]  review knowledge versions, recurring issues and skill changes
  daily                   report usage, costs and issues over the last 24 hours
  weekly                  review seven days of outcomes and knowledge evidence
  stale                   review possibly outdated guidance without changing it
  corrections             check repeated explicit corrections and follow-up tasks
  corrections review      preview a JSON decision from stdin, --write requires reviewToken
  patterns                review likely common causes across sessions
  compare --file <path>   prepare a skill comparison without executing the checker
  demo                    try a complete example in a temporary store
  impact --file <path>    compare paired task quality, human minutes and tokens offline
  impact --examples       print an editable example for paired tasks
  effects                 observational exposure, reads and later signals per knowledge version
  insights                one read-only view: gaps, skill health, knowledge effects and paired costs
  recurrence <id>         compare matching signals before and after a proposal was applied
  outcomes                compare observed sessions across two windows (default 7 days each)
  analytics               what the loop produced: records, batches, proposals, skill reads, replay
  report                  the loop as one funnel, and the gate's refusals by kind (read-only)
  trace <id|skill|session>  one causal chain: observation -> proposal -> merge -> reads
  explain <code|proposal>  what one refusal means, or why one proposal is not moving
  pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
  promote --projects <a,b>  promote claims seen in >=2 project stores to user scope
  proposal list           pending, merged, rejected and rolled-back proposals
  proposal show <id>      show one proposal for review
  proposal accept <id>    apply a pending proposal (low risk only, gate enforced)
  proposal accept --all   review eligible proposals, confirm once, apply and export (interactive; no --force)
  proposal reject <id>    reject with a reason
  proposal rollback <id>  roll back an applied proposal
  skills                  list skills across scopes
  skills audit|overlap|optimize  inspect skill costs, shared triggers and review priorities
  versions <skill>        list stored versions of a skill
  versions <skill> --restore <hash>  restore a stored version
  versions <skill> --show <hash>     print a stored version's body (read-only)
  provider list           knowledge providers and whether this machine can write
  provider doctor [name]  check the publish prerequisites, read-only
  publish plan            what could be published: kind, hash, slug, policy, risk
  publish <proposal-id>   show the plan for one approved proposal (writes nothing)
  publish <id> --write    publish it through the team wrapper, then verify by query
  publish all [--write]   publish every eligible item that is not published yet (never overrides)
  publish status [--verify]  local publish jobs; --verify re-reads the team brain
  publish retry [--all]   retry jobs whose failure was believed temporary
  publish withdraw <id>   mark a page for removal; the platform has no delete path

Options:
  --scope <project|user>  which state root to act on
  --auto-recall           with adapters --apply --tool zcode|claude-code|codex: add task hooks
  --apply                 with adapters: plan hook wiring
  --write                 with --apply: actually write (default is dry run)
  --uninstall             remove the nebis hook entries instead of adding them
  --command <cmd>         override the hook command (default: nebis hook --tool ...);
                          taken verbatim, so a path with spaces must be quoted
  --tool <id>             adapter id (claude-code, codex, cursor, zcode, opencode, deepseek-harness)
  --source <id>           with record: native-hook, plugin or agent (default: agent);
                          with usage: plugin or agent, and only beside --session
  --all                   with export: every known skill target, not just detected ones
  --runs <n>              with replay run: executions per variant (3..10, default 3)
  --examples              with preflight, cost, replay or impact: print examples without writing files
  --restore <hash>        with versions: restore a 12-char version hash
  --no-probe              with provider doctor: read local files, skip the team query
  --verify                with publish status: ask the team brain whether each page is still there
  --show <hash>           with gaps: show up to 3 local session references
                          with versions: print a stored version's body without applying it
  --projects <a,b>        with promote or insights: comma-separated project roots
  --session <id>          with usage: session id to attach
  --delivery <digest>     DSH usage skill --any-scope task or turn reference
  --any-scope             with usage skill: record each read in whichever store holds the skill;
                          pass --tool and --source so the row can count as host evidence
  --list                  with pull: the team's most recently updated pages instead of a search
  --db <path>             local ZCode SQLite database for sync
  --task <id>             task digest from tasks for feedback
  --pending               list tasks awaiting feedback
  --displayed             confirm visibility of the sampled task card
  --latest                preview feedback for the latest task
  --sample <percent>      stable share of pending tasks (1..100)
  --batch <id,id>         explicit task digests for feedback
  --review-token <hash>   require an unchanged feedback --task or proposal accept <id> snapshot
  --test-result <path>    technical test evidence for one task
  --accepted              mark the selected delivery accepted
  --rejected              mark the selected delivery rejected
  --corrected             record an explicit correction
  --skip                  defer feedback for this task snapshot (requires --task and --review-token)
  --review                with today: interactively review the featured pending task in a terminal
  --minutes <n>           human review minutes for feedback
  --purpose <kind>        feedback cost category: delivery, maintenance or experiment
  --maintenance <n>       knowledge maintenance minutes for feedback
  --proof <file>          verify a project artifact manifest for feedback
  --knowledge <id>        versioned knowledge reference for feedback
  --evidence <kind>       user, test, ci or commit evidence for feedback
  --dir <path>            additional skills directory for a read-only skill audit
  --skill <name>          select a skill for improve
  --draft                 request an evidence-based change draft from improve
  --prices <path>         local prices for cost, tasks, experiment report, insights, roi, daily, weekly, ranking, today and knowledge
  --model <id>            exact billing model for cost or tasks
  --task-type <type>      with ranking or recall --preview: simple-qa, bugfix, complex-dev or default (auto for preview)
  --preview               with recall: explain selection and skips without recording exposure
  --html                  with insights: render offline HTML (add --write to save a copy)
  --impact <path>         with insights, daily or weekly: attach one local paired-task file (read-only)
  --limit <n>             with recall or gaps: top matches (1..50, defaults 3 and 10)
                          with pull: how many hits or pages to ask for (1..50, default 10)
  --days <n>              with analytics, report, outcomes, recurrence, health, gaps or effects: window
  --write                 with report: write a self-contained HTML copy into reports/ and print its path
  --locale <en|zh>        with setup, status, doctor, insights and reports: the language the sentences are
                          written in (default: the environment, then English)
  --kind <proposal|skill|session>  with trace: what the ref is, when it is not obvious
  --schema                with analytics: print the report's JSON Schema and exit
  --projects <a,b>        with analytics: also report claims seen in two or more of these stores
  --rollback              with schedule: opt into rolling back stale items during audit
  --emit <cron|launchd>   with schedule: print a unit to stdout (never installs it)
  --job <reflect|replay|audit>  with schedule --emit: which job the unit runs
  --compact               with reflect: return only S1/S2 rows and a batch summary
  --expect-batch <id>     with reflect --compact: require this open batch
  --expect-attempt <n>    with --expect-batch: require this attempt count before reading
  --check                 with reflect-submit: check support without reading or writing
  --done                  with reflect: close the open batch as consumed
  --cancel                with reflect: discard the open batch
  --file <path>           read local input for propose, preflight, ranking, lessons, stale, compare, roi or impact
  --force                 override risk and the replay gate (never a hash fence or rule-tampering)
  --reason <text>         with proposal reject/rollback and audit --rollback: recorded on the record
  --rollback              with audit: roll back the items it reports stale
  --no-export             with add or proposal accept: skip refreshing exported nebis-memory/links
  --title <text>          with add: optional human-readable title for a skill
  --before <text>         with add --skill: original undesired output example (T2 before-after)
  --after <text>          with add --skill: expected improved output example (T2 before-after)
  --json                  machine-readable output
  -h, --help
  -v, --version
`

function countUnreadableMemory(scope, cwd) {
  let broken = 0
  readMemory(scope, { cwd, onError: () => (broken += 1) })
  return broken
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
async function readStdin({ idleMs = 1500, maxMs = 2500, maxBytes = null } = {}) {
  let bytes = 0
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
      bytes += chunk.length
      if (maxBytes !== null && bytes > maxBytes) die(`stdin exceeds ${maxBytes} bytes`, 2)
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
  if (maxBytes !== null && !process.stdin.readableEnded) die('incomplete stdin', 2)
  return Buffer.concat(chunks).toString('utf8').trim()
}

/** A hook whose command is not on PATH fails silently — the exact failure
 *  mode this tool exists to make visible. */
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
  // A label names the repository a record came from. A command run outside any
  // repository — `/tmp`, a scratch directory — has none, and inventing one from
  // the directory name attached `[tmp]` to a machine-wide claim. `null` is the
  // honest answer and every reader already treats it as "no origin".
  const rootOf = (where) => {
    const root = findProjectRoot(where, { home: os.homedir() })
    return root ? path.basename(root) : null
  }
  if (scope !== 'project') return record.project ?? rootOf(record.cwd)
  return rootOf(cwd)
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
  if (flags.source === 'human') {
    die('--source human is written by `nebis add` or `nebis import`; `record` takes plugin or agent', 2)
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

function reportHookSkip(json, reason, detail = '') {
  if (process.env.NEBIS_DEBUG === '1') {
    process.stderr.write(`nebis: hook skipped: ${oneLine(reason)}${detail ? ` ${oneLine(detail)}` : ''}\n`)
  }
  if (json) out({ queued: false, reason }, true)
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
    reportHookSkip(flags.json, reason, detail)
  }

  try {
    return await hookInner(flags, cwd, skip, scopeChoice)
  } catch (err) {
    // Nothing may escape: an unexpected throw would leave a non-zero status and
    // the host would treat this as a blocked turn.
    return skip('hook-failed', err?.code ?? err?.message)
  }
}

// PostToolUse 只记录已成功打开、且真实路径属于当前存储的技能正文。命中列表不算读取。
function observedSkillRead(raw, scope, tool, cwd) {
  const input = raw.tool_input ?? raw.toolInput
  const response = raw.tool_response ?? raw.toolResponse
  const sessionId = raw.session_id ?? raw.sessionId
  const file = input?.file_path ?? input?.filePath
  if ((raw.tool_name ?? raw.toolName) !== 'Read' || raw.error || response?.is_error || response?.isError ||
      typeof sessionId !== 'string' || !sessionId.trim() || typeof file !== 'string' || path.basename(file) !== 'SKILL.md') return false
  const name = path.basename(path.dirname(file))
  if (!SKILL_NAME.test(name) || name === INDEX_SKILL || name === MEMORY_SKILL) return false
  const expected = path.join(layout(scope, { cwd }).skills, name, 'SKILL.md')
  try {
    if (!fs.statSync(expected).isFile() || fs.realpathSync(expected) !== fs.realpathSync(path.resolve(cwd, file))) return false
  } catch {
    return false
  }
  // 版本绑定到实际打开过的正文，供曝光和读取归因核对。
  const version = sha256(fs.readFileSync(expected, 'utf8')).slice(0, 12)
  const row = { ts: nowIso(), scope, tool, source: 'native-hook', kind: 'skill', name, version, session: shortSessionId(sessionId), projectHash: projectDigest(cwd) }
  const key = exposureKey(tool, sessionId, cwd)
  const id = key && explicitTaskKey(key, raw.task_id ?? raw.taskId)
  const turn = turnDigest(raw.turn_id ?? raw.turnId)
  if (id) row.taskId = id
  if (turn) row.turn = turn
  withStoreLock(scope, () => appendUsage(scope, row, { cwd }), { cwd, timeoutMs: 0 })
  return true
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

  const event = raw?.hook_event_name ?? raw?.hookEventName
  const taskHost = ['zcode', 'claude-code'].includes(tool)
  if (taskHost && event === 'PostToolUse') {
    const read = observedSkillRead(raw, scope, tool, cwd)
    if (flags.json) out({ queued: false, reason: read ? 'skill-read' : 'not-managed-skill' }, true)
    return
  }
  const submitted = event === 'UserPromptSubmit' && (taskHost || ['codex', 'opencode', 'deepseek-harness'].includes(tool))
  if (submitted) {
    // stdout 属于宿主协议；--json 仅用于离线诊断，不能把查询内容也写进去。
    if (!flags.json) {
      const session = raw.session_id ?? raw.sessionId
      const now = Date.now()
      const task = observeTask(scope, cwd, { tool, session, now, prompt: raw.prompt,
        taskId: raw.task_id ?? raw.taskId, turnId: raw.turn_id ?? raw.turnId })
      const assignment = task && assignExperiment(scope, cwd, task, now)
      let decision = assignment?.arm === 'baseline' ? { reason: 'baseline' } : null
      const key = exposureKey(tool, session, cwd)
      const rendered = decision ? null : promptContext(raw.prompt, scope, cwd, loadConfig(cwd),
        key && { ...key, taskId: task?.id ?? null }, now, (result) => { decision = result.decision })
      recordDecision(scope, cwd, task, now, decision)
      if (rendered) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: rendered.text } }) + '\n')
    }
    // Claude 的 SessionEnd 已采集纠正。ZCode 只在同一会话确有工作记录时采集。
    if (tool !== 'zcode') return flags.json ? out({ queued: false, reason: 'prompt-only' }, true) : undefined
  }

  let translated
  try {
    translated = translateHook(raw, { tool, cwd })
  } catch (err) {
    return skip('translation-failed', err.message)
  }

  if (submitted && (!translated || !readQueueSince(scope, 0, { cwd, onError: () => {} }).some((row) =>
    row.tool === tool && row.source === 'native-hook' && row.session === translated.session &&
    (scope === 'project' || row.cwd === translated.cwd)))) {
    if (flags.json) out({ queued: false, reason: 'prompt-only' }, true)
    return
  }
  if (!translated) return skip('unsupported-event')
  let record
  try {
    record = normalize(translated, { tool, cwd, source: 'native-hook' })
  } catch (err) {
    if (err instanceof RecordError) return skip('invalid-record', err.message)
    return skip('normalize-failed', err.message)
  }
  record.project = projectLabel(scope, record, cwd)
  if (taskHost || tool === 'codex') {
    if (['Stop', 'SessionEnd', 'PostToolUseFailure'].includes(event)) record.event = event
    const key = exposureKey(tool, raw.session_id ?? raw.sessionId, cwd)
    const id = key && explicitTaskKey(key, raw.task_id ?? raw.taskId)
    const turn = turnDigest(raw.turn_id ?? raw.turnId)
    if (id) record.taskId = id
    if (turn) record.turn = turn
  }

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

function cmdAdapters(flags, cwd) {
  const adapters = allAdapters({ cwd, kernelRoot: KERNEL_ROOT })
  if (flags['auto-recall'] && (!flags.apply || flags.uninstall || !['zcode', 'claude-code', 'codex'].includes(flags.tool))) {
    die('--auto-recall requires adapters --apply --tool zcode, claude-code or codex', 2)
  }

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
        : planWiring(a, { cwd: planCwd, home, scope, command: flags.command, autoRecall: flags['auto-recall'], kernelRoot: KERNEL_ROOT }),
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
      autoRecall: detail?.autoRecall,
    }
  })
  out(
    rows,
    flags.json,
    [
      'id                  tier  mechanism  source    pkg version  s r e 2e',
      ...rows.map(
        (r) =>
          `${r.id.padEnd(20)} ${r.tier.padEnd(5)} ${r.mechanism.padEnd(10)} ${r.source.padEnd(9)} ${(r.version ?? '-').padEnd(10)} ${verificationBadge(r.verification)} ${r.resume ?? ''}  ${r.autoRecall?.supported ? `recall ${r.autoRecall.event} (${r.autoRecall.optIn})` : r.autoRecall?.gap ?? ''}`,
      ),
      '',
      's=schema  r=runtime  e=events  2e=end to end — checks actually performed on this machine',
      'a dot is "not verified", not "broken"; `nebis doctor` names what is missing',
      '',
      'run `nebis adapters --apply` to see what wiring would change',
    ].join('\n'),
  )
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
/**
 * Does this scope hold the item a read names?
 *
 * One predicate for all three kinds, because `usage` (strict), `elsewhereFor`
 * ("it is in user") and `usage --any-scope` (record it where it lives) ask the
 * same question and must not answer it three ways.
 */
function hasItem(kind, name, scope, cwd) {
  return kind === 'skill'
    ? readSkill(scope, name, { cwd }) !== null
    : kind === 'memory'
      ? readMemory(scope, { cwd, onError: () => {} }).some(
          (entry) => entry && entry.id === name && entry.status === 'merged',
        )
      : listProposals(scope, 'merged', { cwd }).some((proposal) => proposal?.id === name)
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
    if (hasItem(kind, name, other, cwd)) return other
  }
  return null
}

/**
 * The session a read is attached to, bounded like the id a record stores.
 *
 * A record keeps at most 128 characters (`MAX_SESSION`), so a longer id cannot
 * name one; folding and cutting here keeps a usage row from carrying an id no
 * reader could ever join it to.
 */
function usageSession(flags) {
  if (typeof flags.session !== 'string') return null
  const value = shortSessionId(oneLine(flags.session))
  return value === '' ? null : value
}

/**
 * Record reads of several skills at once, each in whichever store holds it.
 *
 * The DSH plugin calls this once per turn with the skills the host actually
 * loaded. It cannot re-run with a different `--scope` the way a person can, so
 * the scope question is answered here: the store this command resolved first,
 * then the other one. An explicit `--scope` is a constraint rather than a
 * preference, so it disables the fallback.
 *
 * Nothing here is a guess. A name is recorded only where the item exists; a
 * name in neither store is not a nebis item at all (`dsh-doc`, `graphify`…),
 * and is reported as `unknown` instead of being written somewhere it does not
 * belong. A name that fails validation is reported as `invalid` and does not
 * take the valid names down with it — a turn's reads are independent facts.
 */
function usageAnyScope(flags, names, scope, cwd) {
  const fallback = flags.scope === undefined ? (scope === 'project' ? 'user' : 'project') : null
  const session = usageSession(flags)
  const invalid = []
  const unknown = []
  const groups = new Map()
  for (const name of names) {
    try {
      assertSkillName(name)
    } catch (err) {
      if (err instanceof ValidationError) {
        invalid.push(name)
        continue
      }
      throw err
    }
    const target = hasItem('skill', name, scope, cwd)
      ? scope
      : fallback !== null && hasItem('skill', name, fallback, cwd)
        ? fallback
        : null
    if (target === null) {
      unknown.push(name)
      continue
    }
    const list = groups.get(target) ?? []
    list.push(name)
    groups.set(target, list)
  }

  const recorded = []
  for (const [target, list] of groups) {
    const release = acquireStoreLock(target, { cwd })
    try {
      for (const name of list) {
        const skill = readSkill(target, name, { cwd })
        if (!skill) { unknown.push(name); continue }
        const record = { ts: nowIso(), scope: target, kind: 'skill', name, session,
          version: skill.hash.slice(0, 12), projectHash: projectDigest(cwd) }
        // 宿主插件每次都带 --tool/--source：没有这两项，读取永远进不了采纳证据，
        // 只能让 Knowledge impact 一直报“缺少版本或宿主证据”。
        if (session && flags.tool) record.tool = oneLine(flags.tool, 64)
        if (session && flags.source) record.source = flags.source
        if (flags.delivery) {
          const [kind, hash] = flags.delivery.split('-')
          record.tool = 'deepseek-harness'
          record[kind === 'task' ? 'taskHash' : 'turn'] = hash
        }
        appendUsage(target, record, { cwd })
        recorded.push(record)
      }
    } finally {
      release()
    }
  }

  const where = fallback === null ? scope : `${scope} or ${fallback}`
  out(
    { recorded, unknown, invalid },
    flags.json,
    [
      ...recorded.map((record) => `skill:${record.name} used (${record.scope})`),
      ...unknown.map((name) => `skill:${oneLine(name)} is not a store skill in ${where}; skipped`),
      ...invalid.map((name) => `skill:${oneLine(name)} is not a valid skill name; skipped`),
    ].join('\n'),
  )
  // Nothing recorded is a failed call, not an empty success: the caller asked
  // for reads to be written and none was.
  if (recorded.length === 0) process.exitCode = 1
}

function cmdUsage(flags, args, cwd) {
  if (flags.delivery !== undefined && (!flags['any-scope'] || !flags.session || args[0] !== 'skill' ||
      !/^(task|turn)-[a-f0-9]{24}$/.test(flags.delivery))) die('Invalid DSH skill delivery reference', 2)
  // 读取来源决定这条记录能不能作为采纳证据。`native-hook` 只能由 `nebis hook` 写，
  // 和 `record` 的同一道门槛：否则人工调用就能把自己冒充成宿主观测。
  if (flags.source !== undefined && !['plugin', 'agent'].includes(flags.source)) {
    die('usage --source is plugin or agent; native-hook is written by `nebis hook`', 2)
  }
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
  const names = args.slice(1)
  if (!['skill', 'memory', 'proposal'].includes(kind)) die(`usage kind must be skill, memory or proposal`, 2)
  if (names.length === 0) die(`usage ${kind} needs a name/id`, 2)

  if (flags['any-scope']) {
    if (kind !== 'skill') die('--any-scope records skill reads; a memory or proposal read names one item in one scope', 2)
    return usageAnyScope(flags, names, scope, cwd)
  }
  if (names.length > 1) die('usage takes one name; pass --any-scope to record several reads at once', 2)
  const name = names[0]

  const release = acquireStoreLock(scope, { cwd })
  try {
    // Every "not here" names the scope that has it, like `versions` does.
    const missing = (message) => {
      const other = elsewhereFor(kind, name, scope, cwd)
      die(other ? `${message} in ${scope} scope; it is in ${other} — re-run with --scope ${other}` : `${message}`, 2)
    }
    let version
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
      const skill = readSkill(scope, name, { cwd })
      if (!skill) missing(`no skill ${name}`)
      version = skill.hash.slice(0, 12)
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
      const memory = entries.find((entry) => entry?.id === name && entry.status === 'merged')
      if (!memory) missing(`no merged memory entry ${name}`)
      version = memoryHash(memory)
    }
    if (kind === 'proposal' && !listProposals(scope, 'merged', { cwd }).some((proposal) => proposal.id === name)) {
      missing(`no merged proposal ${name}`)
    }
    const session = usageSession(flags)
    const record = {
      ts: nowIso(), scope, kind, name, session,
      ...(session ? { projectHash: projectDigest(cwd) } : {}),
      ...(session && flags.tool ? { tool: oneLine(flags.tool, 64) } : {}),
      ...(session && flags.source ? { source: flags.source } : {}),
      ...(version ? { version } : {}),
    }
    appendUsage(scope, record, { cwd })
    out(record, flags.json, `${kind}:${name} used`)
  } finally {
    release()
  }
}

/** The three external jobs, in the order a reader should wire them. */
function scheduleJobs(config, scope, rollback) {
  const daily = String(config.DAILY_BATCH ?? '22:00')
  const weekly = String(config.WEEKLY_REPLAY ?? 'SUN 21:00')
  const jobs = {
    daily: {
      id: 'reflect',
      at: daily,
      args: ['reflect'],
      purpose: 'open a reflection batch when the queue has a learnable failure',
    },
    weekly: {
      id: 'replay',
      at: weekly,
      args: ['replay'],
      purpose: 'review replay tasks/runs; run `replay run <task>` for each',
    },
    // B2: the T+7 rollback is a command, not a daemon. It belongs in the plan
    // beside the other two, or "nobody runs the audit" stays the default.
    audit: {
      id: 'audit',
      at: weekly,
      args: rollback ? ['audit', '--rollback'] : ['audit'],
      purpose: rollback ? 'roll back stale merged items' : 'report stale merged items without rolling back',
    },
  }
  for (const job of Object.values(jobs)) {
    job.args.push('--scope', scope)
    job.command = `nebis ${job.args.join(' ')}`
  }
  return jobs
}

const SCHEDULE_JOB_IDS = ['reflect', 'replay', 'audit']

/**
 * A crontab block for every job (or one, when `--job` names it).
 *
 * The schedule is validated at config load, but `--emit` hands the result to
 * another program that will run it: a value `parseSchedule` cannot read is
 * refused here rather than printed as a line cron silently ignores.
 */
function cronBlock(jobs, directory, onlyJob) {
  // cron 在 shell 解析引号之前处理百分号。
  const quoted = directory.replaceAll("'", "'\\''").replaceAll('%', '\\%')
  const lines = []
  for (const job of Object.values(jobs)) {
    if (onlyJob && job.id !== onlyJob) continue
    const at = parseSchedule(job.at)
    if (!at) die(`cannot emit ${job.id}: ${JSON.stringify(job.at)} is not a schedule time`, 3)
    lines.push(`# nebis: ${oneLine(job.id)} — ${oneLine(job.purpose)}`)
    lines.push(`${at.minute} ${at.hour} * * ${at.weekday ?? '*'} cd '${quoted}' && ${job.command}`)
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
function launchdUnit(jobs, directory, jobId) {
  const job = Object.values(jobs).find((entry) => entry.id === jobId)
  const escaped = directory.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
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
    '  <key>WorkingDirectory</key>',
    `  <string>${escaped}</string>`,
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
  const scope = resolvedScope(flags, cwd)
  const directory = scope === 'project' ? discoverProjectRoot(cwd) : fs.realpathSync(os.homedir())
  if (/[\u0000-\u001f\u007f]/.test(directory)) die('cannot schedule in a path containing control characters', 2)
  if (flags.rollback && flags.job && flags.job !== 'audit') die('--rollback only applies to the audit job', 2)
  const plan = scheduleJobs(loadConfig(directory), scope, flags.rollback)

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
    const unit = emit === 'cron' ? cronBlock(plan, directory, jobId) : launchdUnit(plan, directory, jobId)
    const note =
      emit === 'cron'
        ? 'stdout only — add these lines with `crontab -e`; the kernel does not write or install them'
        : `stdout only — save it as ~/Library/LaunchAgents/com.nebis.${jobId}.plist and load it with launchctl; the kernel does not write or install it`
    out({ emit, job: jobId, unit, note }, flags.json, unit)
    return
  }
  if (flags.job !== undefined) die('--job only applies with --emit cron|launchd', 2)

  const options = `--scope ${scope}${flags.rollback ? ' --rollback' : ''}`
  const payload = {
    daily: plan.daily,
    weekly: plan.weekly,
    audit: plan.audit,
    note: `Working directory ${oneLine(directory)}. The kernel only prints this plan and never installs it.`,
    emit: {
      cron: `nebis schedule ${options} --emit cron`,
      launchd: `nebis schedule ${options} --emit launchd --job ${flags.rollback ? 'audit' : '<reflect|replay|audit>'}`,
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

function cmdPilot(flags, args, cwd) {
  if (args.length || Boolean(flags.examples) === Boolean(flags.file) ||
      Object.entries(flags).some(([key, v]) => v !== false && v !== undefined && !['json', 'file', 'examples'].includes(key))) {
    die('Use pilot --examples or pilot --file <path> [--json].', 2)
  }
  if (flags.examples) return out(pilotExample(), true)
  let result
  try {
    const file = path.resolve(cwd, flags.file)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error()
    result = evaluatePilot(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) { die(error.code === 2 ? error.message : 'Cannot read pilot manifest.', 2) }
  const lines = [`${result.source} · ${result.status} · ${result.recommendation}`,
    `Independent tasks ${result.coverage.tasks}, sessions ${result.coverage.sessions}, both passed ${result.coverage.bothPassed}`,
    ...['humanMinutes', 'money', 'tokens'].map((unit) => {
      const row = result[unit]
      return `${unit}  measured ${row.tasks}  missing ${row.missing}  net ${row.netSaved ?? '—'}  without best ${row.withoutBestNet ?? '—'}`
    }), result.reasons.join(', '), result.note]
  out(result, flags.json, lines.filter(Boolean).join('\n'))
}

function cmdEffects(flags, args, cwd) {
  if (args.length || flags.write || flags.rollback) die('effects is read-only; nothing writes to it', 2)
  const scope = resolvedScope(flags, cwd)
  assertDays(Number(flags.days ?? 30), 'effects')
  const report = buildEffects(scope, cwd, { days: Number(flags.days ?? 30) })
  const lines = [`Knowledge exposure (${scope}, last ${report.window.days}d)`]
  for (const row of report.items) {
    lines.push(`${row.knowledgeId}  exposed ${row.exposures}  ${row.bytes}B  reads ${row.readSessions}/${row.sessions}  observed ${row.observedSessions}  S1 ${row.failedSessions}  corrected ${row.correctedSessions}  after read ${row.postReadFlaggedSessions}/${row.postReadSessions}  tasks ${row.tasks}  corrected tasks ${row.correctedTasks}  unassigned exposures ${row.unattributedExposures}`)
  }
  if (!report.items.length) lines.push('No retained exposure.')
  out(report, flags.json, [...lines, ...report.warnings, report.note].join('\n'))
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
    // What `gc` kept of the removed files: the only record of a window that
    // retention just deleted. A dry run prints the count it would write.
    `stats        ${String(result.stats?.planned ?? 0).padStart(4)}` +
      `${flags.write ? `  (${result.stats?.recorded ?? 0} recorded)` : '  (planned rows)'}`,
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
      // `planned` counts the rows this run would write, `recorded` the ones it
      // wrote: a difference is a store the report will under-count, and saying
      // which is which is the whole point of keeping the count at all.
      stats: result.stats ?? { file: null, planned: 0, recorded: 0 },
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
  } else {
    // The generated skill is a read of memory.jsonl plus a write into skills/
    // and versions/. An accept running at the same moment would otherwise be
    // baked in half-applied. The dry run goes through the same path with
    // `dryRun` set, so the plan and the write agree — a plan that decided
    // "would generate" from a row count could never report "unchanged", even
    // right after the write it had already made.
    memory = withStoreLock(
      scope,
      () => generateMemorySkill(scope, { cwd: base, home, dryRun: !flags.write }),
      { cwd: base, home },
    )
    if (memory.error) die(memory.error, 3)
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
  // Store artefacts are changes too, and counting only the links made the
  // summary lie in the case that matters most: an accepted memory that has no
  // new skill to link regenerates `nebis-memory` and nothing else, so the run
  // said "nothing to change" while its own header said "would generate". A
  // reader takes the bottom line, concludes the memory never landed, and does
  // not reach for `--write` — which is the whole point of a low-risk accept.
  //
  // Direction is tracked separately because a store file that is going away is
  // not one that was written, and "1 store file(s) written" for a removal is
  // the same class of wrong as the link count reporting "written" for a prune.
  const storeWritten = (memory.written ? 1 : 0) + (index.written ? 1 : 0)
  const storeRemoved = (memory.removed ? 1 : 0) + (index.removed ? 1 : 0)
  const storeWouldWrite =
    (memory.wouldWrite === true && memory.wouldRemove !== true ? 1 : 0) +
    (index.wouldWrite === true && index.wouldRemove !== true ? 1 : 0)
  const storeWouldRemove = (memory.wouldRemove === true ? 1 : 0) + (index.wouldRemove === true ? 1 : 0)
  const storeChanged = storeWritten + storeRemoved + storeWouldWrite + storeWouldRemove
  const linkCreated = changed.filter((r) => r.action === 'create').length
  const linkRemoved = changed.filter((r) => r.action === 'remove').length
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
              ? `${memory.wouldRemove ? 'would remove' : 'would generate'}${lifecycleNote}`
              : `no active ${noun}${lifecycleNote}`

  const verb = flags.uninstall ? 'unexport' : 'export'
  const lines = [
    // The header must not claim a write that did not happen: with every path
    // refused the run changes nothing, and saying "files written" reads as
    // success for a command that is about to exit 5.
    flags.write && changed.length === 0 && storeChanged === 0 && refused.length > 0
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
    changed.length === 0 && storeChanged === 0 && refused.length === 0
      ? 'nothing to change.'
      : `${
          [
            linkCreated > 0
              ? `${linkCreated} link(s) ${flags.write ? 'written' : 'would be created'}`
              : null,
            linkRemoved > 0
              ? `${linkRemoved} link(s) ${flags.write ? 'removed' : 'would be removed'}`
              : null,
            storeWritten > 0 ? `${storeWritten} store file(s) written` : null,
            storeRemoved > 0 ? `${storeRemoved} store file(s) removed` : null,
            storeWouldWrite > 0 ? `${storeWouldWrite} store file(s) would change` : null,
            storeWouldRemove > 0 ? `${storeWouldRemove} store file(s) would be removed` : null,
          ]
            .filter(Boolean)
            .join(', ')
        }${flags.write ? '.' : '. Re-run with --write to apply.'}`,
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
function autoMergeMemoryAdds(scope, batch, config, cwd, submission = null) {
  const enabled = submission ? submission.auto : config.AUTO_MERGE_MEMORY_ADD === true
  const result = { enabled, merged: [], skipped: [] }
  if (!result.enabled) return result
  const openedAt = Date.parse(batch?.created ?? '')
  if (!Number.isFinite(openedAt)) return result
  const candidates = submission?.candidates ?? listProposals(scope, 'pending', { cwd }).filter((proposal) => {
    const when = Date.parse(proposal?.ts ?? '')
    return Number.isFinite(when) && when >= openedAt && proposal.scope === 'memory' && proposal.action === 'add'
  })
  if (candidates.length === 0) return result

  const usage = submission?.usage ?? observedSessions(scope, cwd)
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
    // A declared `high` is the author's own word, and this is the one path with
    // no human between the proposal and the merge. So the evidence has to support
    // `high` on its own terms: four observations with a mechanical signal, or
    // three plus an independent second repository. An attended `accept` may still
    // take a self-declared word, because a person is reading it; an unattended
    // merge may not, because nobody is. Checked after the evidence checks so a
    // claim that invented a session is still reported as inventing one, which is
    // the more specific and more useful reason.
    const blocked = submission && submissionSkipReason(proposal, submission)
    if (blocked) {
      skip(blocked)
      continue
    }
    const derived = confidenceWordOf(proposal)
    if (derived !== 'high') {
      skip(`confidence-not-earned(${derived})`)
      continue
    }
    let risk
    try {
      const entries = readMemory(scope, { cwd })
      if (memoryWrites(entries, proposal.id).length) {
        skip('interrupted-memory-change')
        continue
      }
      if (!submission) applyMemoryHistory(proposal, entries)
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
    const project = proposal.project ?? findProjectRoot(cwd, { home: os.homedir() })
    const entry = appendProposalMemory(scope, proposal, project, { cwd })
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
    if (typeof open.id !== 'string' || !BATCH_ID.test(open.id)) {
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
    // One definition of "produced", shared with `report`: what the open batch
    // shows before it is closed is the number `--done` then records. Nothing is
    // listed when the batch's `created` cannot be read — that is the `null`
    // case, and listing first would make a torn proposal file fatal here, where
    // this command used to close the batch with `produced: null`.
    const counted = Number.isFinite(openedAt)
      ? proposalsSince(
          ['pending', 'merged', 'rejected', 'rolled_back'].flatMap((bucket) => listProposals(scope, bucket, { cwd })),
          openedAt,
        )
      : null
    const produced = counted === null ? null : counted.produced
    // B1, after `produced` so the batch's own count is unchanged by what happens
    // next: the merge moves one proposal from pending to merged, and both buckets
    // were already counted. `--cancel` never adopts anything.
    const autoMerge =
      reason === 'done' && !openBatch.submission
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
  if (flags['expect-batch'] !== undefined) {
    if (batch?.id !== flags['expect-batch'] || batch.submission) die('expected reflection batch is not open', 3)
    if (flags['expect-attempt'] !== undefined && (batch.attempts ?? 0) !== Number(flags['expect-attempt'])) {
      die('reflection attempt changed', 3)
    }
  }
  if (batch && (typeof batch.id !== 'string' || !BATCH_ID.test(batch.id))) {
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

  const snapshot = Array.isArray(batch.records) ? batch.records : []
  const records = flags.compact ? snapshot.filter(isLearnable) : snapshot
  const repeated = flags.compact ? repeatedInBatch(records, scope, cwd) : []
  const text = [
    `reflection batch ${batch.id} — ${records.length}${flags.compact ? `/${snapshot.length}` : ''} record(s), attempt ${batch.attempts}`,
    ...repeated.map((g) => `  repeated ${g.signal} ${g.hash} in ${g.sessions} sessions (${g.tool})`),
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
  const result = flags.compact ? { batch: summarizeBatch(batch), repeated } : { batch }
  out({ due: true, ...result, records }, flags.json, text)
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
  // Starter cards, printed and never written. `init` deliberately does not put a
  // card in the store: the task card is the trust root, so a human has to copy it
  // and edit the commands rather than inherit a measurement nobody defined.
  if (flags.examples) {
    if (args.length > 0) die('--examples prints the starter cards and takes no command or task id', 2)
    const dir = path.join(KERNEL_ROOT, 'builtin', 'replay-tasks')
    let names = []
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    } catch (err) {
      die(`replay examples are missing from this install (builtin/replay-tasks, ${err.code ?? err.message})`, 2)
    }
    const examples = names.map((name) => ({ file: name, task: readJson(path.join(dir, name), null) }))
    out(
      { examples },
      flags.json,
      [
        'replay example cards (copy one into .nebis/replay/tasks/, then edit the commands)',
        '',
        ...examples.flatMap((entry) => [
          `  ${entry.file}  target=${entry.task?.target ?? '?'}  score=${entry.task?.score?.type ?? '?'}  runs=${entry.task?.runs ?? 3}`,
          `    ${entry.task?.baseline?.cmd ?? '?'}  ->  ${entry.task?.candidate?.cmd ?? '?'}`,
        ]),
        '',
        '  a run executes these commands; read the card before running it.',
      ].join('\n'),
    )
    return
  }

  const scope = resolvedScope(flags, cwd)
  const action = args[0] ?? 'list'

  if (action === 'list') {
    const broken = []
    const onError = (err) => broken.push(err)
    const tasks = listReplayTasks(scope, { cwd, onError })
    const runs = listReplayRuns(scope, { cwd, onError })
    // `replay/runs/` is pruned and the ledger is not, so a run that has aged out
    // still happened, still belongs to one measurement, and is still what "how
    // many attempts did this take" has to count. `ledger` is that history;
    // `pruned` is how much of it the files no longer cover.
    const ledger = replayLedger(scope, { cwd, onError })
    // Rows the ledger has and the files do not: pruned by retention, or written
    // before the kernel recorded enough to place them. Both are runs this store can
    // no longer show, which is the fact the line reports.
    const pruned = ledger === null ? null : Math.max(0, ledger.runs - runs.length)
    out(
      { tasks, runs, ledger, pruned, unreadable: broken.map((err) => ({ file: err.file, message: err.message })) },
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
        // Only when the two disagree: a line that always says "the ledger has the
        // same runs" is a line nobody reads on the day it matters.
        ...(pruned === null
          ? []
          : pruned > 0
            ? [
                '',
                `the ledger records ${ledger.runs} replay run(s); ${pruned} are no longer in replay/runs/` +
                  ` (pruned by REPLAY_RETENTION_DAYS), and ` +
                  `${ledger.measurements.length} measurement(s) can be grouped from it` +
                  `${ledger.unplaced > 0 ? `; ${ledger.unplaced} predate the grouping fields` : ''}`,
              ]
            : []),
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

    // Which attempt of this measurement this was. Printed here, before the
    // proposal exists, so the agent learns the rule while it can still change
    // what it does — the same number is what `classify` escalates later. The
    // scan is skipped for `--json`: the line is a text-view affordance, and a
    // script that reads the payload should not pay for the whole run directory.
    const history = flags.json ? null : replayRunHistory(scope, record.id, { cwd })
    const text = [
      `${record.id}  ${record.task}  ${record.verdict}  sigma=${Number(record.sigma).toFixed(4)}  delta=${Number(record.delta).toFixed(4)}`,
      ...(history && history.total > 1
        ? [
            `selection: attempt ${history.attempt} of ${history.total} for this card and body — a repeated run is escalated (run-selected)`,
          ]
        : []),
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
    const valued = !['--apply', '--write', '--uninstall', '--json', '--force', '--done', '--cancel', '--compact', '--check', '--preview', '--examples', '--pending', '--displayed', '--latest', '--accepted', '--rejected', '--corrected', '--skip', '--review', '--draft', '--no-export', '--html', '--auto-recall', '--all', '--rollback', '--help', '--version', '-h', '-v'].includes(name)
    if (!valued) continue
    const value = arg.includes('=') ? arg.slice(name.length + 1) : (argv[i + 1] ?? '')
    if (seen.has(name)) {
      if (name === '--file' && argv.includes('impact')) throw new Error('--file was given twice')
      throw new Error(`${name} was given twice (${seen.get(name)}, ${value}); pass it once`)
    }
    seen.set(name, value)
  }
}

export async function main(argv = process.argv.slice(2)) {
  function parse(strict) {
    return parseArgs({
      args: argv,
      strict,
      allowPositionals: true,
      options: {
        scope: { type: 'string' },
        tool: { type: 'string' },
        source: { type: 'string' },
        days: { type: 'string' },
        locale: { type: 'string' },
        kind: { type: 'string' },
        schema: { type: 'boolean', default: false },
        file: { type: 'string' },
        reason: { type: 'string' },
        command: { type: 'string' },
        apply: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        uninstall: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        'auto-recall': { type: 'boolean', default: false },
        preview: { type: 'boolean', default: false },
        html: { type: 'boolean', default: false },
        impact: { type: 'string' },
        prices: { type: 'string' },
        db: { type: 'string' },
        task: { type: 'string' },
        pending: { type: 'boolean' },
        displayed: { type: 'boolean' },
        latest: { type: 'boolean' },
        sample: { type: 'string' },
        batch: { type: 'string' },
        'review-token': { type: 'string' },
        'test-result': { type: 'string' },
        minutes: { type: 'string' },
        purpose: { type: 'string' },
        maintenance: { type: 'string' },
        proof: { type: 'string' },
        knowledge: { type: 'string' },
        evidence: { type: 'string' },
        dir: { type: 'string' },
        skill: { type: 'string' },
        accepted: { type: 'boolean' },
        rejected: { type: 'boolean' },
        corrected: { type: 'boolean' },
        skip: { type: 'boolean' },
        review: { type: 'boolean' },
        draft: { type: 'boolean' },
        'no-export': { type: 'boolean', default: false },
        title: { type: 'string' },
        before: { type: 'string' },
        after: { type: 'string' },
        model: { type: 'string' },
        'task-type': { type: 'string' },
        compact: { type: 'boolean', default: false },
        'expect-batch': { type: 'string' },
        'expect-attempt': { type: 'string' },
        check: { type: 'boolean' },
        done: { type: 'boolean', default: false },
        cancel: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        runs: { type: 'string' },
        examples: { type: 'boolean', default: false },
        restore: { type: 'string' },
        show: { type: 'string' },
        projects: { type: 'string' },
        session: { type: 'string' },
        delivery: { type: 'string' },
        'any-scope': { type: 'boolean', default: false },
        list: { type: 'boolean', default: false },
        limit: { type: 'string' },
        emit: { type: 'string' },
        job: { type: 'string' },
        rollback: { type: 'boolean' },
        'no-probe': { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    })
  }

  let parsed
  try {
    assertNoRepeatedFlags(argv)
    parsed = parse(true)
  } catch (err) {
    // 宽松解析只用于定位命令；缺值的 --days 可能吞掉后面的 --json。
    const [command] = parse(false).positionals
    const end = argv.indexOf('--')
    const json = argv.slice(0, end < 0 ? argv.length : end).includes('--json')
    if (command === 'hook') return reportHookSkip(json, 'invalid-arguments')
    if (command === 'analytics') setJsonRequested(json)
    die(err.message, 2)
  }

  const flags = parsed.values
  setJsonRequested(flags.json, flags.locale)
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
  // `--locale` names the language the kernel's sentences are written in. A tag
  // it has no words for is refused here rather than silently answered in
  // English: a reader who asked for a language and got another one has no way
  // to know.
  if (flags.locale !== undefined && normalizeLocale(flags.locale) === null) {
    if (command === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(`invalid --locale: ${flags.locale} (known: ${LOCALES.join(', ')})`, 2)
  }
  const cwd = process.cwd()

  if (flags.version) return out(VERSION, flags.json, VERSION)
  if (flags.help || !command) {
    process.stdout.write(flags.all ? HELP : HELP_SHORT)
    return
  }

  try {
    await dispatch(command, flags, args, cwd)
  } catch (err) {
    reportCrash(err)
  }
}

function commandFlagError(command, flags, args) {
  const owners = { delivery: 'usage', check: 'reflect-submit', db: 'sync', task: 'feedback', minutes: 'feedback', evidence: 'feedback', knowledge: 'feedback',
    pending: 'feedback', displayed: 'feedback', latest: 'feedback', batch: 'feedback', sample: 'feedback', 'test-result': 'feedback',
    purpose: 'feedback', maintenance: 'feedback', proof: 'feedback', accepted: 'feedback', rejected: 'feedback', corrected: 'feedback', skip: 'feedback', review: 'today', dir: 'skills', title: 'add', before: 'add', after: 'add' }
  for (const [flag, owner] of Object.entries(owners)) {
    if (flags[flag] !== undefined && command !== owner) return `--${flag} is only for ${owner}`
  }
  if (flags.skill !== undefined && command !== 'improve' && command !== 'add') {
    return '--skill is only for improve or add'
  }
  if (flags.draft !== undefined && command !== 'improve' && command !== 'import' && command !== 'add') {
    return '--draft is only for improve, import or add'
  }
  if (flags['no-export'] && command !== 'add' && command !== 'proposal') {
    return '--no-export is only for add or proposal accept'
  }
  if (flags['review-token'] !== undefined && command !== 'feedback' &&
      !(command === 'proposal' && args[0] === 'accept' && args.length === 2 && !flags.all)) {
    return '--review-token requires feedback --task or proposal accept <id>'
  }
  if (flags.html && command !== 'insights' && command !== 'ui') return '--html is only for insights or ui'
  if (flags.impact !== undefined && !['insights', 'daily', 'weekly'].includes(command)) return '--impact is only for insights, daily or weekly'
  if (flags.prices !== undefined && !['cost', 'roi', 'daily', 'weekly', 'ranking', 'tasks', 'experiment', 'insights', 'today', 'knowledge'].includes(command)) return 'unsupported --prices'
  if (flags.model !== undefined && !['cost', 'tasks'].includes(command)) return '--model is only for cost or tasks'
  if (flags['task-type'] !== undefined && command !== 'ranking' && (command !== 'recall' || !flags.preview)) return '--task-type requires recall --preview or ranking'
  if (flags.preview && command !== 'recall') return '--preview is only for recall'
  if (flags['auto-recall'] && command !== 'adapters') return '--auto-recall is for adapters --apply'
  if (flags.compact && (command !== 'reflect' || flags.done || flags.cancel)) {
    return '--compact is only for opening or reading a reflection batch'
  }
  if (flags['expect-batch'] !== undefined && (!flags.compact || !BATCH_ID.test(flags['expect-batch']))) {
    return '--expect-batch requires reflect --compact and a batch id'
  }
  if (flags['expect-attempt'] !== undefined && (!flags['expect-batch'] || !/^\d+$/.test(flags['expect-attempt']))) {
    return '--expect-attempt requires --expect-batch and a nonnegative integer'
  }
}

async function dispatch(command, flags, args, cwd) {
  if (Object.prototype.hasOwnProperty.call(COMMAND_GROUPS, command)) {
    const group = COMMAND_GROUPS[command]
    const [sub, ...rest] = args
    if (!sub) {
      const payload = { group: command, status: group.status, description: group.description, commands: group.commands }
      const text = [
        `nebis ${command} (${group.status}) — ${group.description}`,
        '',
        'Subcommands:',
        ...group.commands.map((c) => `  nebis ${command} ${c}`),
      ].join('\n')
      return out(payload, flags.json, text)
    }
    if (!group.commands.includes(sub)) {
      die(`unknown ${command} subcommand: ${oneLine(sub)} (known: ${group.commands.join(', ')})`, 2)
    }
    return dispatch(sub, flags, rest, cwd)
  }
  const error = commandFlagError(command, flags, args)
  if (error) {
    if (command === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(error, 2)
  }
  switch (command) {
    case 'asset':
    case 'eval':
    case 'remote':
    case 'ops':
      return dispatch(command, flags, args, cwd)
    case 'today':
      return cmdToday(flags, args, cwd)
    case 'pilot':
      return cmdPilot(flags, args, cwd)
    case 'knowledge':
      if (['govern', 'inspect'].includes(args[0])) {
        const { cmdGovern } = await import('./governance.mjs')
        return cmdGovern(flags, args, cwd, readStdin)
      }
      return cmdKnowledgeReview(flags, args, cwd)
    case 'compare':
      return cmdCompare(flags, args, cwd)
    case 'demo':
      return cmdDemo(flags, args, cwd)
    case 'corrections':
      return cmdCorrections(flags, args, cwd, readStdin)
    case 'patterns':
      return cmdPatterns(flags, args, cwd)
    case 'stale':
      return cmdStale(flags, args, cwd)
    case 'roi':
    case 'daily':
    case 'weekly':
      return cmdReview(command, flags, args, cwd)
    case 'cost':
      return cmdCost(flags, args, cwd)
    case 'sync':
      return cmdSync(flags, args, cwd)
    case 'feedback':
      return cmdFeedback(flags, args, cwd)
    case 'experiment':
      return cmdExperiment(flags, args, cwd, ({ scope, days, now, onTask }) =>
        buildMeasuredTasks(scope, cwd, { days, now, onTask, pricesFile: flags.prices }).tasks)
    case 'tasks':
      return cmdTasks(flags, args, cwd, buildMeasuredTasks)
    case 'setup':
      return cmdSetup(flags, args, cwd)
    case 'preflight':
      return cmdPreflight(flags, args, cwd)
    case 'ranking':
      return cmdRanking(flags, args, cwd)
    case 'conflicts':
      return cmdConflicts(flags, args, cwd)
    case 'insights':
      return cmdInsights(flags, args, cwd)
    case 'ui': {
      const { cmdUi } = await import('./assets-ui.mjs')
      return cmdUi(flags, args, cwd)
    }
    case 'add': {
      const { cmdAdd } = await import('./add.mjs')
      return cmdAdd(flags, args, cwd, readStdin)
    }
    case 'import': {
      const { cmdImport } = await import('./import.mjs')
      return cmdImport(flags, args, cwd, readStdin)
    }
    case 'mcp': {
      const { cmdMcp } = await import('./mcp.mjs')
      return cmdMcp(flags, args, cwd)
    }
    case 'effects':
      return cmdEffects(flags, args, cwd)
    case 'gaps':
      return cmdGaps(flags, args, cwd)
    case 'health':
      return cmdHealth(flags, args, cwd)
    case 'improve':
      return cmdImprove(flags, args, cwd)
    case 'lessons':
      return cmdLessons(flags, args, cwd)
    case 'impact':
      return cmdImpact(flags, args, cwd)
    case 'recurrence':
      return cmdRecurrence(flags, args, cwd)
    case 'outcomes':
      return cmdOutcomes(flags, cwd)
    case 'recall':
      return cmdRecall(flags, args, cwd)
    case 'init':
      return cmdInit(flags, cwd)
    case 'record':
      return cmdRecord(flags, cwd)
    case 'hook':
      return cmdHook(flags, cwd)
    case 'reflect':
      return cmdReflect(flags, cwd)
    case 'reflection-usage': {
      if (args.length || !flags.scope || !flags.json || Object.entries(flags).some(([key, v]) =>
        v !== false && !['scope', 'json', 'locale'].includes(key))) die('reflection-usage requires --scope user|project --json', 2)
      const scope = resolvedScope(flags, cwd)
      try {
        const receipt = JSON.parse(await readStdin({ maxBytes: 4096 }))
        return out(recordReflectionUsage(scope, cwd, receipt), true)
      } catch { die('Invalid reflection usage, conflicting receipt or unavailable store.', 2) }
      break
    }
    case 'reflect-submit': {
      const unsupported = Object.keys(flags).some((key) => flags[key] !== false && !['scope', 'json', 'check', 'locale'].includes(key))
      if (args.length || unsupported) die('unexpected reflect-submit arguments', 2)
      if (flags.check) return out({ supported: true }, flags.json)
      if (!flags.scope || !flags.json) die('reflect-submit requires --scope user|project --json', 2)
      const scope = resolvedScope(flags, cwd)
      const text = await readStdin({ maxBytes: 65536 })
      return out(submitReflection(scope, cwd, text, autoMergeMemoryAdds), true)
    }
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
    case 'report':
      return cmdReport(flags, cwd)
    case 'trace':
      return cmdTrace(flags, args, cwd)
    case 'explain':
      return cmdExplain(flags, args, cwd)
    case 'promote':
      return cmdPromote(flags, cwd)
    case 'propose':
      return cmdPropose(flags, args, cwd)
    case 'proposal':
      return cmdProposal(flags, args, cwd)
    case 'skills':
      if (args.length) return cmdSkillAudit(flags, args, cwd)
      if (flags.dir !== undefined) die('--dir requires skills audit, overlap or optimize', 2)
      return cmdSkills(flags, cwd)
    case 'versions':
      return cmdVersions(flags, args, cwd)
    case 'provider':
      return cmdProvider(flags, args, cwd)
    case 'publish':
      return cmdPublish(flags, args, cwd)
    case 'pull':
      return cmdPull(flags, args, cwd)
    default:
      dieBlock(`unknown command: ${oneLine(command)}\n\n${HELP}`, 2)
  }
}
