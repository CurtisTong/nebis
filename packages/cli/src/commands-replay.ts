/**
 * `replay` command implementation.
 *
 * Lists, shows and runs replay tasks and their measurement records.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import path from 'node:path'
import { ReplayError, replayVerificationOf, resolveEffectiveReplayPolicy, resolveReplayPath, runReplay, validateReplayTask } from './replay.js'
import { evaluatorSummaryOf, replayRunDigest, replayTaskDigest, replayTaskHash } from './replay-contract.js'
import { recomputeReplayVerdict } from './replay-stats.js'
import { verificationBoundary } from './verification-contract.js'
import { findProjectRoot } from './scope.js'
import { ValidationError } from './validate.js'
import { readSkill, readReplayRun, readReplayTask, readReplayTaskStatus, readReplayLedgerRuns, listReplayRuns, listReplayTasks, writeReplayRun, replayLedger } from './store.js'
import { nowIso, readJson } from './util.js'
import { KERNEL_ROOT, die, out, resolveContext } from './cli-core.js'
import { replayRunHistory } from './proposal.js'
import type { NormalizedReplayTask, ReplayRecordedSample, ResolvedExecutor } from './replay.js'
import type { ReplayRun, ReplayTask, StoreError } from './store.js'
import type { CliFlags } from './types.js'

/** The shape of one starter task card read by `replay --examples`. */
interface ReplayExampleTask {
  target?: string
  score?: { type?: string }
  runs?: number
  baseline?: { cmd?: string }
  candidate?: { cmd?: string }
  contract?: { assertions?: unknown[] }
}

/** One measured side of a completed run; `runReplay` always records both. */
interface RecordedReplaySide {
  cmd?: string
  mean?: number
  results: ReplayRecordedSample[]
  [key: string]: unknown
}

/**
 * What `runReplay` records for a completed run: the runner always fills in the
 * verdict and both measured sides (the shared record leaves them optional).
 */
interface RecordedReplayRun {
  verdict: string
  sigma?: number
  delta?: number
  warnings?: unknown[]
  baseline: RecordedReplaySide
  candidate: RecordedReplaySide
  evaluator?: {
    ok?: boolean
    reason?: string | null
    legacy?: boolean
    evidenceLevel?: string
    mode?: string
    kernelExecuted?: boolean
    assertionCount?: number
    receipts?: { valid?: number; expected?: number }
  }
  test?: { kind?: string; pValue?: number | null; alpha?: number; significant?: boolean }
  stateContaminated?: boolean
}

/**
 * A list heading that admits what could not be read.
 *
 * `rejected (0)` with an unreadable file in `rejected/` reads as an empty
 * directory; `replay tasks (1)` with a torn task file reads as one task. The
 * files are named below, but the count is what a reader trusts.
 */
function countHeading(label: string, count: number, broken: StoreError[] | undefined, kind: string | null) {
  const hidden = (broken ?? []).filter((err) => !kind || String(err.file ?? '').includes(kind)).length
  return hidden > 0 ? `${label} (${count}, ${hidden} unreadable)` : `${label} (${count})`
}

/**
 * The same integrity/ledger/verdict projection the proposal gate uses
 * (`hydrateReplay`), for `replay show`/`replay list` display. A run that was
 * edited after the ledger row, is legacy (no runDigest), belongs to another
 * project, has a changed task card, or has an inconsistent verdict is never
 * displayed as L2.
 */
function projectReplayRun(
  scope: string,
  run: ReplayRun,
  { cwd, ledgerRows }: { cwd: string; ledgerRows: Record<string, unknown>[] },
) {
  const base = replayVerificationOf(run)
  const recordedDigest = typeof run.runDigest === 'string' ? run.runDigest : null
  let integrity: 'verified' | 'legacy' | 'bad' = recordedDigest ? 'verified' : 'legacy'
  let integrityReason: string | null = null
  let ledgerFound = false
  if (recordedDigest) {
    const computed = replayRunDigest(run)
    if (computed !== recordedDigest) {
      integrity = 'bad'
      integrityReason = 'run-digest-mismatch'
    } else {
      const row = ledgerRows.find((entry) => entry?.id === run.id)
      ledgerFound = Boolean(row)
      if (!row) {
        integrity = 'bad'
        integrityReason = 'ledger-run-missing'
      } else {
        const mismatch = (() => {
          if (row.runDigest !== recordedDigest) return 'ledger-run-digest-mismatch'
          if (row.task !== run.task) return 'ledger-task-mismatch'
          if (row.verdict !== run.verdict) return 'ledger-verdict-mismatch'
          if (typeof row.runs === 'number' && row.runs !== run.runs) return 'ledger-runs-mismatch'
          if (row.taskHash !== run.taskHash) return 'ledger-task-hash-mismatch'
          if ((row.candidateHash ?? null) !== (run.candidateHash ?? null)) return 'ledger-candidate-hash-mismatch'
          if ((row.targetHash ?? null) !== (run.targetHash ?? null)) return 'ledger-target-hash-mismatch'
          if (typeof row.policyHash === 'string' && typeof run.evidence?.policyHash === 'string' &&
              row.policyHash !== run.evidence.policyHash) return 'ledger-policy-hash-mismatch'
          return null
        })()
        if (mismatch) {
          integrity = 'bad'
          integrityReason = mismatch
        }
      }
    }
  }
  const recompute = recomputeReplayVerdict(run)
  const verdictInconsistent = recompute.ok && recompute.mismatches.length > 0
  let taskChanged: boolean | null = null
  if (typeof run.taskHash === 'string') {
    const status = readReplayTaskStatus(scope, run.task, { cwd })
    if (status.status === 'ok' && status.task) {
      try {
        const normalized = validateReplayTask(status.task, run.task)
        taskChanged = typeof run.taskDigest === 'string'
          ? replayTaskDigest(normalized) !== run.taskDigest
          : replayTaskHash(normalized) !== run.taskHash
      } catch {
        taskChanged = true
      }
    } else {
      taskChanged = true
    }
  }
  let foreign = false
  if (scope === 'project' && typeof run.cwd === 'string' && run.cwd) {
    const projectRoot = findProjectRoot(cwd) ?? path.resolve(cwd)
    const rel = path.relative(projectRoot, run.cwd)
    foreign = path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)
  }
  const legacy = integrity === 'legacy'
  const reasons = [
    legacy ? 'legacy-run' : null,
    integrity === 'bad' ? (integrityReason ?? 'integrity-bad') : null,
    verdictInconsistent ? 'verdict-inconsistent' : null,
    foreign ? 'foreign-run' : null,
    taskChanged === true ? 'task-changed' : null,
  ].filter((item): item is string => Boolean(item))
  let verification = base
  if (reasons.length > 0) {
    verification = {
      ...base,
      level: base.level === 'L2' ? 'unverified' : base.level,
      status: base.status === 'behavioral' ? 'unverified' : base.status,
      ...(base.level === 'L2' || base.status === 'behavioral'
        ? {
            label: `unverified replay run (${reasons.join(', ')})`,
            boundary: verificationBoundary('unverified'),
          }
        : {}),
    }
  }
  return {
    ...run,
    evaluator: evaluatorSummaryOf(run),
    runDigest: recordedDigest,
    verification,
    integrity,
    integrityReason,
    legacy,
    verdictInconsistent,
    foreign,
    taskChanged,
    runMissing: false,
    ledgerFound,
  }
}

export function cmdReplay(flags: CliFlags, args: string[], cwd: string) {
  // Starter cards, printed and never written. `init` deliberately does not put a
  // card in the store: the task card is the trust root, so a human has to copy it
  // and edit the commands rather than inherit a measurement nobody defined.
  if (flags.examples) {
    if (args.length > 0) die('--examples prints the starter cards and takes no command or task id', 2)
    const dir = path.join(KERNEL_ROOT, 'builtin', 'replay-tasks')
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    } catch (err) {
      const failure = err as NodeJS.ErrnoException
      die(`replay examples are missing from this install (builtin/replay-tasks, ${failure.code ?? failure.message})`, 2)
    }
    const examples = names.map((name) => ({ file: name, task: readJson<ReplayExampleTask | null>(path.join(dir, name), null) }))
    out(
      { examples },
      flags.json,
      [
        'replay example cards (copy one into .nebis/replay/tasks/, then edit the commands)',
        '',
        ...examples.flatMap((entry) => [
          `  ${entry.file}  target=${entry.task?.target ?? '?'}  score=${entry.task?.score?.type ?? '?'}  runs=${entry.task?.runs ?? 3}`,
          `    ${entry.task?.baseline?.cmd ?? '?'}  ->  ${entry.task?.candidate?.cmd ?? '?'}`,
          `    assertions=${Array.isArray(entry.task?.contract?.assertions) ? entry.task.contract.assertions.length : 0}`,
        ]),
        '',
        '  a run executes these commands; read the card before running it.',
        '  L2 requires an Evaluator Contract: contract.assertions plus a receipt',
        '  (schema nebis-evaluator-receipt/v1) bound to the run evaluator/input digests.',
        '  a non-stdin 0/3 -> 3/3 exit card needs a valid receipt; artifact-stdin remains the recommended shape.',
        '  an improved recorded run is L2 behavioral evidence on its task card, not L3 effect proof;',
        '  a tie or regressed run stays unverified.',
      ].join('\n'),
    )
    return
  }

  const { scope, config } = resolveContext({ flags, cwd })
  const action = args[0] ?? 'list'

  if (action === 'list') {
    const broken: StoreError[] = []
    const onError = (err: StoreError) => broken.push(err)
    const tasks = listReplayTasks(scope, { cwd, onError })
    const runs = listReplayRuns(scope, { cwd, onError })
    const ledgerRows = readReplayLedgerRuns(scope, { cwd, onError })
    // P1-05/SPEC-28: the verification overlay is derived at output time from
    // the same integrity/ledger/verdict projection as the proposal gate and
    // never written back to the stored run file.
    const runsWithVerification = runs.map((run) => projectReplayRun(scope, run, { cwd, ledgerRows }))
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
      { tasks, runs: runsWithVerification, ledger, pruned, unreadable: broken.map((err) => ({ file: err.file, message: err.message })) },
      flags.json,
      [
        // Same rule as `proposal list`: a count that silently excludes the files
        // it could not read makes the list look shorter than the directory is.
        countHeading(`replay tasks`, tasks.length, broken, 'tasks'),
        ...tasks.map((task) => `  ${task.id}  target=${task.target}  runs=${task.runs ?? 3}`),
        '',
        countHeading(`replay runs`, runs.length, broken, 'runs'),
        ...runsWithVerification.map(
          (run) => {
            const marks = [
              run.legacy ? 'legacy' : null,
              run.integrity === 'bad' ? `integrity=${run.integrityReason ?? 'bad'}` : null,
              run.verdictInconsistent ? 'verdict-inconsistent' : null,
              run.foreign ? 'foreign' : null,
              run.taskChanged === true ? 'task-changed' : null,
            ].filter(Boolean)
            return `  ${run.id}  ${run.task}  ${run.verdict}  ${run.verification.level}${marks.length ? `  [${marks.join(' ')}]` : ''}  sigma=${Number(run.sigma ?? 0).toFixed(4)}  delta=${Number(run.delta ?? 0).toFixed(4)}`
          },
        ),
        // Only when the two disagree: a line that always says "the ledger has the
        // same runs" is a line nobody reads on the day it matters.
        ...(pruned === null || ledger === null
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
    let run: ReplayRun | null
    try {
      run = readReplayRun(scope, id, { cwd })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!run) die(`no replay run ${id}`, 2)
    const ledgerRows = readReplayLedgerRuns(scope, { cwd })
    const shown = projectReplayRun(scope, run, { cwd, ledgerRows })
    out(shown, flags.json, JSON.stringify(shown, null, 2))
    return
  }

  if (action === 'run') {
    const id = args[1]
    if (!id) die('replay run <task-id>', 2)
    if (config.teamPolicyInvalid) {
      die('team-manifest-invalid(the configured team manifest is invalid; fix nebis-team.json before replay)', 3)
    }

    let task: ReplayTask | null
    try {
      task = readReplayTask(scope, id, { cwd })
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 2)
      throw err
    }
    if (!task) die(`no replay task ${id}`, 2)

    let normalized: NormalizedReplayTask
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
    const dirEntries = ([
      ['task.cwd', normalized.cwd],
      ['baseline.cwd', normalized.baseline.cwd],
      ['candidate.cwd', normalized.candidate?.cwd],
    ] as Array<[string, string | undefined]>).filter(([, value]) => typeof value === 'string')
    for (const [label, value] of dirEntries) {
      let dir: string
      try {
        dir = resolveReplayPath(cwd, value, label)
      } catch (err) {
        if (err instanceof ReplayError) die(err.message, 2)
        throw err
      }
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`replay cwd does not exist: ${dir}`, 2)
    }

    // Resolving the effective policy before the warning means a card that asks for
    // an unusable image or violates team policy fails as a bad invocation before spawn.
    let executor: ResolvedExecutor
    try {
      ;({ executor } = resolveEffectiveReplayPolicy(normalized, config))
    } catch (err) {
      if (err instanceof ReplayError) die(err.message, 2)
      throw err
    }
    if (executor.type === 'local' && !flags['allow-unsafe-local']) {
      die(
        'replay run resolved to the unisolated local shell; pass --allow-unsafe-local to run on this host, ' +
          'or configure REPLAY_EXECUTOR: "docker" with REPLAY_IMAGE (and REPLAY_REQUIRE_ISOLATION: true)',
        2,
      )
    }
    process.stderr.write(
      'nebis: replay executes user-defined commands (baseline and candidate); ' +
        `they run ${executor.type === 'docker' ? `in ${executor.image} with no network by default` : 'on this host'}, ` +
        'and see an allowlisted environment, not the caller\'s\n',
    )
    // The body the run measures is the one present BEFORE it starts. Reading it
    // afterwards let a target rewritten during the run bind the old baseline
    // numbers to the new body, so `hydrateReplay`'s stale check never fired.
    const targetBefore = readSkill(scope, normalized.target, { cwd })
    let result: RecordedReplayRun
    try {
      // `runReplay` always fills in the verdict and both measured sides.
      result = runReplay(normalized, { cwd, runs, config }) as RecordedReplayRun
    } catch (err) {
      // A card the runner rejects (its artifact is missing, its score type is
      // unusable) is a bad invocation: the operator has to fix the card, and a
      // script needs to tell that apart from a command that ran and failed.
      if (err instanceof ReplayError) die(err.message, 2)
      die(`replay failed: ${(err as Error).message}`, 1)
    }
    const targetAfter = readSkill(scope, normalized.target, { cwd })
    const measured = targetBefore
    const targetChangedDuringRun =
      (targetBefore ? targetBefore.hash.slice(0, 12) : null) !==
      (targetAfter ? targetAfter.hash.slice(0, 12) : null)
    if (targetChangedDuringRun && Array.isArray(result.warnings)) {
      result.warnings.push('target-changed-during-run: the skill body changed while the replay was running; the numbers describe the pre-run body')
    }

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
      // Only fewer runs than the card asks for is weakened evidence; running
      // more is stronger evidence and used to be refused by the same flag.
      runsOverridden: runs < taskRuns,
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
    const shown = { ...record, verification: replayVerificationOf(record) }
    const evaluatorLine = record.evaluator
      ? `evaluator: ${record.evaluator.ok ? 'ok' : `rejected(${record.evaluator.reason ?? 'unknown'})`}` +
        ` level=${record.evaluator.evidenceLevel ?? 'unknown'} kernel=${record.evaluator.kernelExecuted === true}` +
        `${record.evaluator.legacy ? ' legacy' : ''}` +
        ` assertions=${record.evaluator.assertionCount ?? 0} receipts=${record.evaluator.receipts?.valid ?? 0}/${record.evaluator.receipts?.expected ?? 0}`
      : 'evaluator: missing'
    const testLine = record.test
      ? `statistics: ${record.test.kind} p=${record.test.pValue === null || record.test.pValue === undefined ? 'n/a' : Number(record.test.pValue).toFixed(4)}` +
        ` alpha=${record.test.alpha} significant=${record.test.significant}` +
        `${record.stateContaminated ? ' state=contaminated' : ''}`
      : 'statistics: legacy'
    const text = [
      `${record.id}  ${record.task}  ${record.verdict}  sigma=${Number(record.sigma).toFixed(4)}  delta=${Number(record.delta).toFixed(4)}`,
      `verification: ${shown.verification.label}`,
      evaluatorLine,
      testLine,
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
    out(shown, flags.json, text)
    return
  }

  die(`unknown replay action: ${action}`, 2)
}
