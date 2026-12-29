/**
 * nebis doctor: local adapter, store and hook diagnostics.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAll, verificationBadge } from './adapters.js'
import { applyGc } from './gc.js'
import { chineseText } from './locale.js'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, descriptionOf, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks, tierOf } from './export.js'
import { evaluateMandatoryBudget } from './recall.js'
import { isLearnable } from './record.js'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { loadTeam } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { JSONL_TAIL_STATES, MACHINE_LOCAL_ENTRIES, StoreRecoveryError, TX_STATES, acquireStoreLock, batchAge, inspectJsonlTail, inspectStoreTx, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, quarantineStoreTx, readBatch, readCounter, readMemory, readPendingStoreTx, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, repairLedgerTail, retireMemory, rollbackMemoryProposal, summarizeBatch, txJournalPath, withStoreLock, writeMode, writeSkill } from './store.js'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.js'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.js'
import { configErrors, configValueWarnings, mergedLiveState, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.js'

import { KERNEL_PATH_WARNING, KERNEL_PATH_ADVICE, MAX_SKILL_BYTES, skillFileIssues, duplicateMemoryIds, PROBLEM_GROUPS, summarizeProblems, mergeConflictFiles, ignoreDrift, ignoredInGit } from './inspect-shared.js'
import type { AdapterInspection, BlockedPendingDefect, ClosedBatchDefect, ConfigErrorDefect, ConfigValueDefect, DanglingTeamLink, DiagnosticEntry, DoctorAdapterRow, DoctorBudget, DoctorDefects, DuplicateMemoryId, ExpiredClaimDefect, IgnoreDriftDefect, IncompleteLedgerDefect, KernelPathDefect, LedgerIntegrityDefect, MandatoryOverrideDefect, McpConfigDefect, MergeConflict, MissingReplayDefect, OtherScopePendingDefect, PendingTransactionDefect, ScheduledClaimDefect, SkillDescriptionBudget, SkillFileIssue, SkillTrustView, LoadedTeam, TeamProblem, UnreadableFileDefect, UnrollbackableDefect, VanishedMergeDefect } from './inspect-shared.js'
import { RECOVERY_GUIDE, adapterDiagnosis, attachDefectDiagnoses, collectDiagnostics } from './doctor-diagnosis.js'
import { doctorTextEn } from './inspect-doctor-text.js'
import { doctorTextZh } from './inspect-text.js'
import { diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import { findRevokedTeamLinks } from './export-links.js'
import { inspectPackManifestRevocations } from './export-pack.js'
import { reconcileLedgerWithStore, verifyLedgerIntegrity } from './ledger.js'
import type { LedgerRecordInput } from './ledger.js'
import type { MemoryRecord } from './store-memory.js'
import type { BatchRecord, StoredProposal, StoreError } from './store.js'
import type { CliFlags } from './types.js'

interface RepairLedgerResult {
  scope: string
  repaired: boolean
  dryRun?: boolean
  state: string
  file: string
  tailBytes: number
  tailStart: number
  parseable: boolean
  sha256: string | null
  action: string
  archivedFile?: string | null
  event?: string
}

interface RecoverTxResult {
  scope: string
  quarantined: boolean
  dryRun?: boolean
  state: string
  originalFile: string
  archivedFile?: string | null
  diagnosticFile?: string | null
  txId?: string | null
  phase?: string | null
  proposalId?: string | null
  error?: string | null
}

interface QueueRow {
  tool?: unknown
  source?: unknown
  ts?: string | null
  [key: string]: unknown
}

type VanishedMergeRow =
  | { id: string; kind: 'skill'; target: string; expected: string }
  | { id: string; kind: 'memory'; target: string; expected: null }

type UnrollbackableRow =
  | { id: string; target: string; beforeHash: string; reason: string; detail?: undefined }
  | { id: string; target: string; beforeHash: string; reason: string; detail: string }

export function cmdDoctor(flags: CliFlags, cwd: string): void {
  if (flags['repair-ledger']) {
    const scopes = flags.scope ? [resolvedScope(flags, cwd)] : ['project', 'user']
    const results: RepairLedgerResult[] = []
    for (const scope of scopes) {
      const file = layout(scope, { cwd }).ledger
      const info = inspectJsonlTail(file)
      if (info.state !== JSONL_TAIL_STATES.TORN) continue
      if (flags.write) {
        const repaired = withStoreLock(
          scope,
          () => repairLedgerTail(file, { scope, mode: writeMode(scope), reason: 'doctor:repair-ledger' }),
          { cwd },
        )
        results.push({ scope, ...repaired } as unknown as RepairLedgerResult)
      } else {
        results.push({
          scope,
          repaired: false,
          dryRun: true,
          state: info.state,
          file,
          tailBytes: info.tailBytes,
          tailStart: info.tailStart,
          parseable: info.parseable,
          sha256: info.sha256,
          action: info.parseable ? 'would-terminate' : 'would-quarantine',
        })
      }
    }
    const quarantinePolicy = {
      dir: '.ledger-quarantine',
      retention: 'retained',
      autoPruned: false,
      cleanup: 'delete manually only after audit review',
    }
    const repairedText =
      results.length === 0
        ? 'No torn ledger tails found.'
        : results
            .map((r) =>
              r.repaired
                ? `[${r.scope}] ${r.action} torn ledger tail (${r.tailBytes} byte(s)${r.archivedFile ? `, archived ${r.archivedFile}` : ''}) and recorded the repair in ledger.jsonl`
                : `[${r.scope}] dry-run: would ${r.action.replace('would-', '')} ${r.tailBytes} torn ledger byte(s) at ${r.file} (re-run with --write to apply)`,
            )
            .join('\n')
    const text =
      `${repairedText}\n` +
      'quarantine archives in .ledger-quarantine/ are retained and never auto-pruned by gc or doctor; ' +
      'delete them manually only after audit review'
    out({ repairLedger: true, dryRun: !flags.write, results, quarantinePolicy }, flags.json, text)
    return
  }
  if (flags['recover-tx']) {
    const scopes = flags.scope ? [resolvedScope(flags, cwd)] : ['project', 'user']
    const results: RecoverTxResult[] = []
    for (const scope of scopes) {
      const info = inspectStoreTx(scope, { cwd })
      if (info.state === TX_STATES.ABSENT) continue
      if (flags.write) {
        const quarantined = withStoreLock(
          scope,
          () => quarantineStoreTx(scope, { cwd, reason: 'doctor:recover-tx' }),
          { cwd },
        )
        results.push({ scope, ...quarantined })
      } else {
        results.push({
          scope,
          quarantined: false,
          dryRun: true,
          state: info.state,
          originalFile: info.file,
          txId: info.tx?.txId ?? null,
          phase: info.tx?.phase ?? null,
          proposalId: info.tx?.proposalId ?? null,
          error: info.error,
        })
      }
    }
    const text =
      results.length === 0
        ? 'No pending or corrupted transaction journals found.'
        : results
            .map((r) =>
              r.quarantined
                ? `[${r.scope}] quarantined ${r.state} tx journal -> ${r.archivedFile} (diagnostic: ${r.diagnosticFile})`
                : `[${r.scope}] dry-run: would quarantine ${r.state} tx journal ${r.originalFile} (re-run with --write to archive and unlock)`,
            )
            .join('\n')
    out({ recoverTx: true, dryRun: !flags.write, results }, flags.json, text)
    return
  }

  const config = loadConfig(cwd)
  // The external level: configured or not, valid or not. Reading it here (and
  // not in each command) is what lets `doctor` answer "is the team knowledge
  // actually there" without a daemon.
  const teamState = config.__teamState as { team?: LoadedTeam; policyHash?: string | null; replayPolicyHash?: string | null } | null | undefined
  const team: LoadedTeam = teamState?.team ?? loadTeam({ cwd, config })
  const teamProblems: TeamProblem[] = [...(team.problems ?? [])]
  if (team.configured && team.usable) {
    const activeMandatory = (team.skills ?? [])
      .filter((skill) => skill.mandatory === true && skill.status !== 'deprecated')
      .map((skill) => {
        const line = JSON.stringify({
          scope: 'team',
          kind: tierOf(skill.text ?? '') ?? 'skill',
          assetClass: 'policy',
          mandatory: true,
          id: skill.name,
          text: descriptionOf(skill.text ?? ''),
          file: `$NEBIS_TEAM_DIR/skills/${skill.name}/SKILL.md`,
        })
        return { bytes: Buffer.byteLength(line) + 1 }
      })
    if (activeMandatory.length > 0) {
      const check = evaluateMandatoryBudget(activeMandatory, config)
      if (check.exceeded.length > 0) {
        teamProblems.push({
          kind: 'mandatory-budget-exceeded',
          file: path.join(team.root!, 'nebis-team.json'),
          detail:
            `mandatory team skills (${check.count} items, ${check.bytes} bytes, ~${check.estimatedTokens} tokens) ` +
            `exceed recall mandatory budget (${check.exceeded.join(', ')}; caps: ${check.maxItems} items / ${check.maxBytes} bytes / ${check.maxTokens} tokens)`,
        })
      }
    }
  }
  // A withdrawn team skill leaves a link pointing at nothing, and because the
  // name no longer appears in the source, no plan would mention it. `export`
  // prunes these; `doctor` is where the operator learns they exist.
  const danglingTeam = (() => {
    if (!team.configured || !team.usable) return []
    const home = os.homedir()
    const roots = new Set<string>()
    for (const target of selectTargets({ all: true }, { cwd, home }) ?? []) {
      try {
        roots.add(targetRoot(target, { scope: 'project', cwd, home }))
      } catch {
        /* a target with no project root is not an export destination here */
      }
    }
    const found: DanglingTeamLink[] = []
    const snapshotsRoot = path.join(layout('project', { cwd }).root, 'exports', 'snapshots')
    const activeTeamSkills = (team.skills ?? []).map((s) => s.name)
    for (const root of roots) {
      for (const link of teamDanglingLinks(team.root as string, root, {
        snapshotsRoot,
        activeTeamSkills,
        teamRoots: team.roots ?? [],
      })) {
        found.push(link)
      }
    }
    return found
  })()
  const mandatoryTeamOverrides = (() => {
    if (!team.configured || !team.usable) return []
    const mandatoryNames = new Set((team.skills ?? []).filter((skill) => skill.mandatory === true).map((skill) => skill.name))
    if (mandatoryNames.size === 0) return []
    const projectSkills = listSkills('project', { cwd })
    return projectSkills
      .filter((name) => mandatoryNames.has(name))
      .map((name) => ({
        skill: name,
        reason: 'project skill shares a name with a mandatory team skill; the mandatory team skill takes precedence',
      }))
  })()
  const reports = inspectAll({ cwd, kernelRoot: KERNEL_ROOT })
  const queueByTool: Record<string, number> = Object.create(null)
  const observedByTool = new Map<string, number>()
  const lastSeenByTool: Record<string, string> = Object.create(null)
  const agentObservedByTool = new Map<string, number>()
  const agentLastSeenByTool: Record<string, string> = Object.create(null)
  // `gc` prunes the queue by `QUEUE_RETENTION_DAYS`, so "no records for this
  // adapter" means "none in the retained window" — not "never fired". Without
  // this, pruning turned every live adapter that had gone quiet into a reported
  // defect, and the `problems` total counted it.
  const queueDays = Number(config.QUEUE_RETENTION_DAYS) > 0 ? Number(config.QUEUE_RETENTION_DAYS) : 90
  let oldestQueuedAt: string | null = null
  // Each queue directory belongs to the scope it sits in. Reading the project
  // queue for both directories counted project records twice and user records
  // never: the exact wrong answer from the one command people use to find out
  // whether the loop is running.
  const visited = new Set<string>()
  for (const scope of ['project', 'user']) {
    const dir = layout(scope, { cwd }).queue
    if (!exists(dir)) continue
    // 宿主的 HOME 和进程 cwd 可能分别是同一目录的链接路径与真实路径。
    const physical = fs.realpathSync(dir)
    if (visited.has(physical)) continue
    visited.add(physical)
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      const date = file.replace(/\.jsonl$/, '')
      let dayRecords: QueueRow[]
      try {
        dayRecords = readQueue(scope, date, { cwd }) as QueueRow[]
      } catch {
        // An unreadable day vouches for nothing; it must not take `doctor` down.
        continue
      }
      for (const rec of dayRecords) {
        if (!rec || typeof rec.tool !== 'string') continue
        queueByTool[rec.tool] = (queueByTool[rec.tool] ?? 0) + 1
        if (rec.source === 'agent' && !isFixture(rec)) {
          agentObservedByTool.set(rec.tool, (agentObservedByTool.get(rec.tool) ?? 0) + 1)
          if (rec.ts && (!agentLastSeenByTool[rec.tool] || rec.ts > agentLastSeenByTool[rec.tool])) {
            agentLastSeenByTool[rec.tool] = rec.ts
          }
        }
        // 保留全部入队量，只有宿主路径的记录能证明接入生效。
        if (rec.source !== 'native-hook' && rec.source !== 'plugin') continue
        observedByTool.set(rec.tool, (observedByTool.get(rec.tool) ?? 0) + 1)
        if (typeof rec.ts === 'string' && (oldestQueuedAt === null || rec.ts < oldestQueuedAt)) {
          oldestQueuedAt = rec.ts
        }
        if (rec.ts && (!lastSeenByTool[rec.tool] || rec.ts > lastSeenByTool[rec.tool])) {
          lastSeenByTool[rec.tool] = rec.ts
        }
      }
    }
  }

  const kernelOnPath = resolveOnPath('nebis')
  const rows: DoctorAdapterRow[] = reports.map((r: AdapterInspection) => {
    const isMcp = r.mechanism === 'mcp'
    const recorded = isMcp ? agentObservedByTool.get(r.id) ?? 0 : observedByTool.get(r.id) ?? 0
    const lastSeen = isMcp ? agentLastSeenByTool[r.id] ?? null : lastSeenByTool[r.id] ?? null
    let verdict: string
    let note: string | undefined
    if (isMcp) {
      if (r.status === 'mcp-config-invalid') verdict = 'mcp-config-invalid'
      else if (recorded > 0) verdict = 'live'
      else if (r.status === 'configured') {
        verdict = 'configured-mcp-awaiting-use'
        note = `MCP has no automatic hook; complete one ${r.label} task with capture(write: true) to verify`
      } else {
        verdict = r.status
      }
    } else {
      // A record is direct evidence that the adapter ran; the file check is an
      // inference about configuration. Evidence wins: a tool whose hook file was
      // moved (or installed somewhere this process cannot see) is still live if
      // it produced records, and a missing file is worth reporting next to that
      // fact rather than instead of it.
      verdict = recorded
        ? 'live'
        : r.status === 'configured'
          ? 'configured-never-triggered'
          : r.status
      // `recorded: 0` only means the queue no longer holds a record, which `gc`
      // can cause. Say so, so the verdict reads as "none in the window".
      if (!recorded && r.status === 'configured') {
        note =
          `no records in the retained queue window (${queueDays}d` +
          `${oldestQueuedAt ? `, oldest kept ${String(oldestQueuedAt).slice(0, 10)}` : ''}); ` +
          'it may have fired before the window'
      }
    }
    return {
      ...r,
      recorded,
      lastSeen,
      verdict,
      ...(note ? { note } : {}),
    }
  })
  for (const row of rows) row.diagnosis = adapterDiagnosis(row, { kernelOnPath, lang: 'en' })

  const activeScope = defaultWriteScope({ cwd })
  const budgetUsage = skillDescriptionUsage(activeScope, cwd, config, {
    sources: skillDescriptionSources(cwd, config, { team }),
  }) as SkillDescriptionBudget
  // `doctor` is the command people run when something is wrong, so a torn
  // memory.jsonl must be one of the things it reports — not the thing that stops
  // it. The budget is computed from what parses and says so.
  const mergeConflicts = mergeConflictFiles(cwd)
  const conflictedFiles = new Set(mergeConflicts.map((item) => item.file))
  const unreadableMemory: UnreadableFileDefect[] = []
  // `expiredClaims` is what a lifecycle needs and a status cannot express: the
  // row is still merged, but the rule it states stopped applying. Nothing else
  // notices — the export already leaves it out, so the only symptom is a claim
  // that quietly never reaches the agent.
  const expiredClaims: ExpiredClaimDefect[] = []
  const scheduledClaims: ScheduledClaimDefect[] = []
  const activeByScope = new Map<string, MemoryRecord[]>()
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
    const active = activeMemory(rows)
    activeByScope.set(scope, active)
    return active
  })
  // The budget is about what `export` would actually render into the active
  // store's nebis-memory skill — not a concatenation of project, user and
  // builtin (which also counted other repositories' user entries). The
  // diagnostics above still scan every scope; only the budget narrows.
  const renderedMemory = activeByScope.get(activeScope) ?? []
  const memoryTokens = Math.ceil(memorySkillText(renderedMemory, today(), activeScope).length / 4)
  const memoryRatio = memoryTokens / budgetUsage.contextTokens
  const descBudgetPct = Number(config.SKILL_DESC_BUDGET_PCT) > 0 ? Number(config.SKILL_DESC_BUDGET_PCT) : 1
  const memoryBudgetRatio = Number(config.BUDGET_RATIO) > 0 ? Number(config.BUDGET_RATIO) : 0.1
  // The renderer caps the skill at MAX_MEMORY_ENTRIES x MAX_CLAIM_CHARS, so the
  // ratio can never exceed what those caps allow. A budget above that ceiling
  // cannot fire, and a threshold that cannot fire is worse than none.
  const memoryCapRatio = ((MAX_MEMORY_ENTRIES * MAX_CLAIM_CHARS) / 4) / budgetUsage.contextTokens
  const mergedMemory = renderedMemory.length
  const budget: DoctorBudget = {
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
  const batchProblems: Array<{ file: string; message: string }> = []
  const batch = readBatch(activeScope, {
    cwd,
    onError: (err: { file: string; message: string }) => batchProblems.push({ file: err.file, message: err.message }),
  }) as BatchRecord | null
  const unreadableBatch = batchProblems.filter((item) => !conflictedFiles.has(item.file))
  const pendingElsewhere: OtherScopePendingDefect[] = pendingInOtherScopes(activeScope, cwd)
  const unreadableProposals: UnreadableFileDefect[] = []
  const brokenConfig: ConfigErrorDefect[] = configErrors(cwd).filter((item) => !conflictedFiles.has(item.file))
  // Turns the kernel was asked to take and did not. Silent drops made a wedged
  // lock indistinguishable from an idle store.
  const drops = droppedTurns(activeScope, { cwd })
  const dropsByReason = drops.reduce<Record<string, number>>((acc, drop) => {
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
    const rows: ClosedBatchDefect[] = []
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.json'))) {
        try {
          const batch = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>
          if (batch?.closeReason !== 'done') continue
          rows.push({
            id: batch.id,
            records: ((batch.records ?? []) as unknown[]).length,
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
      for (const entry of readJsonl<LedgerRecordInput>(path.join(layout(activeScope, { cwd }).ledger))) {
        if (entry?.event !== 'batch:pruned' || typeof entry.produced !== 'number') continue
        rows.push({
          id: entry.id ?? null,
          records: (entry.records ?? 0) as number,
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
    const byId = new Map<unknown, ClosedBatchDefect>()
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
  const badConfigValues: ConfigValueDefect[] = configValueWarnings(cwd)
  const badSkills = skillFileIssues(cwd)
  const drift = ignoreDrift(cwd)
  const gitLeaks: string[] = (() => {
    const root = discoverProjectRoot(cwd, { home: os.homedir() })
    if (!exists(layout('project', { cwd: root }).root)) return []
    return ignoredInGit(root)
  })()
  const ignoreDriftEntries: IgnoreDriftDefect[] =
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
      onError: (err: StoreError) => { unreadableProposals.push({ file: err.file, bucket: err.bucket, message: err.message }) },
    })
  }
  // A pending proposal whose cited run is gone can only fail at accept, where
  // the message is `replay-run-missing` — which says nothing about the file
  // having been deleted (by an older gc, or by hand). Name it here instead.
  const danglingReplay = listProposals(activeScope, 'pending', { cwd })
    .map((proposal: StoredProposal) => {
      const runId = proposal?.replay?.runId
      if (typeof runId !== 'string' || runId === '') return null
      let run: unknown = null
      try {
        run = readReplayRun(activeScope, runId, { cwd })
      } catch {
        run = null
      }
      return run ? null : { id: proposal.id, runId }
    })
    .filter((item): item is MissingReplayDefect => Boolean(item))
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
    .map((proposal: StoredProposal) => {
      if (proposal?.scope === 'skill' && typeof proposal.afterHash === 'string') {
        return readSkill(activeScope, proposal.target, { cwd }) === null
          ? { id: proposal.id, kind: 'skill' as const, target: proposal.target, expected: proposal.afterHash }
          : null
      }
      // A memory claim has no version history: if the row is gone, nothing in the
      // store can bring it back, and the audit would otherwise report it as an
      // unread live claim.
      if (proposal?.scope === 'memory' && typeof proposal.memoryId === 'string') {
        return memoryIds.has(proposal.memoryId)
          ? null
          : { id: proposal.id, kind: 'memory' as const, target: proposal.memoryId, expected: null }
      }
      return null
    })
    .filter((item): item is VanishedMergeRow => Boolean(item))

  const unrollbackable = listProposals(activeScope, 'merged', { cwd })
    .filter((proposal: StoredProposal) => proposal?.scope === 'skill' && typeof proposal.beforeHash === 'string')
    .map((proposal: StoredProposal) => {
      let shown: ReturnType<typeof showVersion> | null = null
      try {
        shown = showVersion(activeScope, proposal.target, proposal.beforeHash as string, { cwd })
      } catch {
        shown = null
      }
      if (shown === null) return { id: proposal.id, target: proposal.target, beforeHash: proposal.beforeHash as string, reason: 'missing' }
      if (!shown.restorable) {
        return {
          id: proposal.id,
          target: proposal.target,
          beforeHash: proposal.beforeHash as string,
          reason: 'unrestorable',
          detail: shown.problems[0] ?? null,
        }
      }
      return null
    })
    .filter((item): item is UnrollbackableRow => Boolean(item))
  // A pending proposal whose target now exists cannot be accepted: `accept` refuses
  // it as add-over-existing, and the reviewer only finds out at that point. Two
  // agents reflecting on overlapping evidence file these routinely.
  const blockedPending: BlockedPendingDefect[] = listProposals(activeScope, 'pending', { cwd })
    .filter((proposal: StoredProposal) => proposal?.scope === 'skill' && proposal.action === 'add')
    .filter((proposal: StoredProposal) => readSkill(activeScope, proposal.target, { cwd }) !== null)
    .map((proposal: StoredProposal) => ({ id: proposal.id, target: proposal.target }))

  const pluginMissing = rows.filter((r) => r.status === 'plugin-not-installed')
  const neverTriggered = rows.filter((r) => r.verdict === 'configured-never-triggered')
  // An adapter that is wired but not fully verified is the one worth saying out
  // loud: the loop depends on it, and the gap says what has not been proven.
  const inUseUnverified = rows.filter(
    (r) =>
      r.verified < 4 &&
      (r.verdict === 'live' || r.verdict === 'configured-never-triggered' || r.verdict === 'configured-mcp-awaiting-use'),
  )
  const mcpConfigInvalid = rows.flatMap((r) =>
    (r.mcp?.entries ?? [])
      .filter((entry) => entry.problem !== null)
      .map((entry) => {
        const commandMissing = String(entry.problem ?? '').startsWith('command does not exist')
        return {
          id: r.id,
          scope: entry.scope,
          file: entry.path,
          reason: entry.problem as string,
          ...(commandMissing
            ? {
                advice:
                  `Node/CLI path changed; re-run \`nebis adapters --apply --tool ${r.id} --write\` ` +
                  'to refresh the pinned path',
              }
            : {}),
        }
      }),
  )

  const pendingTransactions: PendingTransactionDefect[] = []
  for (const scope of ['project', 'user']) {
    const info = inspectStoreTx(scope, { cwd })
    if (info.state === TX_STATES.ABSENT) continue
    if (info.state === TX_STATES.VALID && info.tx) {
      pendingTransactions.push({
        scope,
        file: info.file,
        txState: info.state,
        status: info.tx.phase,
        txId: info.tx.txId,
        proposalId: info.tx.proposalId ?? null,
        errorCode: 'ERR_TX_PENDING',
        detail: `unfinished ${info.tx.phase} transaction ${info.tx.txId} (proposal ${info.tx.proposalId ?? 'unknown'})`,
        advice: 'run `nebis proposal accept` to resume or inspect .tx/active.json; `nebis doctor --recover-tx --write` archives it and unlocks writes',
      })
    } else {
      pendingTransactions.push({
        scope,
        file: info.file,
        txState: info.state,
        status: 'corrupted',
        txId: null,
        proposalId: null,
        errorCode: 'ERR_TX_CORRUPT',
        detail: info.error ?? `transaction journal is ${info.state}`,
        advice: 'run `nebis doctor --recover-tx --write` after inspecting the journal to archive it and unlock writes',
      })
    }
  }
  const incompleteLedgers: IncompleteLedgerDefect[] = []
  for (const scope of ['project', 'user']) {
    const file = layout(scope, { cwd }).ledger
    const info = inspectJsonlTail(file)
    if (info.state !== JSONL_TAIL_STATES.TORN) continue
    incompleteLedgers.push({
      scope,
      file,
      tailBytes: info.tailBytes,
      tailStart: info.tailStart,
      parseable: info.parseable,
      sha256: info.sha256,
      errorCode: 'ERR_LEDGER_TORN',
      detail:
        `ledger.jsonl ends with ${info.tailBytes} incomplete byte(s) at offset ${info.tailStart}; ` +
        'writes will refuse until repaired',
      advice:
        'run `nebis doctor --repair-ledger --write` to preserve the tail in .ledger-quarantine/ and record the repair; ' +
        'quarantine archives are retained and never auto-pruned by gc or doctor',
    })
  }
  const ledgerIntegrity: LedgerIntegrityDefect[] = []
  const ledgerReconciliation: Record<string, unknown> = {}
  for (const scope of ['project', 'user']) {
    const file = layout(scope, { cwd }).ledger
    const info = inspectJsonlTail(file)
    if (info.state !== JSONL_TAIL_STATES.TORN) {
      const verified = verifyLedgerIntegrity(file)
      if (!verified.ok) {
        ledgerIntegrity.push({
          scope,
          file,
          errorCode: 'ERR_LEDGER_CHAIN',
          detail: verified.issues.map((item) => `${item.code}@${item.line ?? '?'}: ${item.detail}`).join('; '),
          issues: verified.issues,
          advice: 'ledger.jsonl hash chain does not verify; keep the file for audit and investigate before appending new records',
        })
      }
    }
    if (exists(layout(scope, { cwd }).root)) {
      ledgerReconciliation[scope] = reconcileLedgerWithStore({
        ledgerFile: file,
        mergedProposals: listProposals(scope, 'merged', { cwd, onError: () => {} }),
        rolledBackProposals: listProposals(scope, 'rolled_back', { cwd, onError: () => {} }),
        memoryEntries: readMemory(scope, { cwd, onError: () => {} }),
        skills: listSkills(scope, { cwd }),
      })
    }
  }
  const plainDefects: DoctorDefects = {
    incompleteLedgers,
    ledgerIntegrity,
    // Not on PATH means every wired hook fails silently: the loop records
    // nothing, ever. That is a bigger problem than a missing plugin, and it used
    // to be a line under the header while the verdict counted only plugins.
    kernelNotOnPath: kernelOnPath
      ? []
      : [{ path: null, warning: KERNEL_PATH_WARNING, advice: KERNEL_PATH_ADVICE }],
    pluginNotInstalled: pluginMissing.map((r) => r.id),
    configuredNeverTriggered: neverTriggered.map((r) => r.id),
    mcpConfigInvalid,
    pendingInOtherScopes: pendingElsewhere,
    pendingMissingReplay: danglingReplay,
    unreadableProposals,
    mergeConflicts,
    gitignoreIneffective: gitLeaks,
    expiredClaims,
    scheduledClaims,
    teamKnowledge: teamProblems,
    danglingTeamLinks: danglingTeam,
    mandatoryTeamOverrides,
    ignoreDrift: ignoreDriftEntries,
    unreadableBatch,
    pendingTransactions,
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
  const defects = attachDefectDiagnoses(plainDefects, { lang: 'en', rows, kernelOnPath })
  const diagnostics = collectDiagnostics(rows, plainDefects, { lang: 'en', kernelOnPath })
  const zh = chineseText(flags)
  const diagnosticsZh = zh ? collectDiagnostics(rows, plainDefects, { lang: 'zh', kernelOnPath }) : null
  const problemSummary = summarizeProblems(defects)
  const skillTrust: SkillTrustView | null = flags.skills
    ? (() => {
        const teamReport =
          team.configured && team.root
            ? diagnoseTeamSkills({
                root: team.root,
                home: os.homedir(),
                env: process.env,
                ...(team.usable
                  ? {
                      manifest: team.manifest,
                      effectivePolicy: team.policy,
                      sourceProblems: [],
                    }
                  : {}),
              } as Parameters<typeof diagnoseTeamSkills>[0])
            : null
        const local = diagnoseLocalSkills({ cwd, home: os.homedir() })
        const ok = (teamReport ? teamReport.ok : true) && local.every((report) => report.ok)
        return {
          schema: 1,
          ok,
          generatedAt: new Date().toISOString(),
          team: teamReport,
          local,
        }
      })()
    : null
  const kernelDiagnosis = kernelOnPath
    ? {
        code: 'kernel-on-path',
        severity: 'ok',
        reason: 'nebis resolves on PATH; hooked hosts can invoke the CLI.',
        impact: 'None; host hooks can reach the CLI.',
        remediation: 'No action needed.',
        nextCommand: null,
        expectedExitCode: null,
        guide: `${RECOVERY_GUIDE}#doctor-diagnostics`,
      }
    : (() => {
        const entry = diagnostics.find((item) => item.key === 'kernelNotOnPath')!
        return {
          code: entry.code,
          severity: entry.severity,
          reason: entry.reason,
          impact: entry.impact,
          remediation: entry.remediation,
          nextCommand: entry.nextCommand,
          expectedExitCode: entry.expectedExitCode,
          guide: entry.guide,
        }
      })()
  const asText = zh
    ? doctorTextZh({ kernelOnPath, rows, budget, defects, problemSummary, team, batch, skillTrust, diagnostics: diagnosticsZh! })
    : doctorTextEn({
        kernelOnPath,
        rows,
        pluginMissing,
        neverTriggered,
        inUseUnverified,
        team,
        teamProblems,
        danglingTeam,
        mandatoryTeamOverrides,
        problemSummary,
        budget,
        config,
        mergedMemory,
        batch,
        batchProblems,
        defects,
        dropsByReason,
        skillTrust,
        diagnostics,
      })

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
        diagnosis: kernelDiagnosis,
      },
      adapters: rows,
      budget,
      queueByTool,
      reflectionDue: Boolean(batch),
      batch: summarizeBatch(batch),
      defects,
      ledgerReconciliation,
      staleExports: (() => {
        const revokedNames = (team?.revoked ?? []).map((r) => r.name)
        const snapshotsRoot = path.join(layout('project', { cwd }).root, 'exports', 'snapshots')
        const revokedLinks: Array<Record<string, unknown>> = []
        if (revokedNames.length > 0 && team?.usable) {
          for (const target of selectTargets({ all: true }) ?? []) {
            const root = targetRoot(target, { scope: 'project', cwd })
            for (const hit of findRevokedTeamLinks(team.roots ?? (team.root ? [team.root] : []), snapshotsRoot, revokedNames, root)) {
              revokedLinks.push(Object.assign({ target: target.id }, hit))
            }
          }
        }
        const revokedPacks = inspectPackManifestRevocations(path.join(layout('project', { cwd }).root, 'exports'), revokedNames)
        return {
          revokedLinks,
          revokedPacks,
          hostCacheWarning:
            revokedLinks.length > 0 || revokedPacks.length > 0
              ? 'host caches may retain previously loaded/uploaded skills until reloaded; runtimeConformance is unobserved'
              : null,
        }
      })(),
      diagnostics,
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
        policyHash: teamState?.policyHash ?? null,
        replayPolicyHash: teamState?.replayPolicyHash ?? null,
        skills: team.skills.map((skill) => skill.name),
        revoked: team.revoked ?? [],
        deprecated: team.deprecated ?? [],
        problems: team.problems,
      },
      ...(skillTrust ? { skillTrust } : {}),
    },
    flags.json,
    asText,
  )
}
