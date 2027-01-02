/**
 * nebis doctor: local adapter, store and hook diagnostics.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAll, verificationBadge } from './adapters.js'
import { applyGc } from './gc.js'
import { readRestoreJournal, recoverRestoreJournal, restoreJournalPath } from './backup.js'
import { chineseText } from './locale.js'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, descriptionOf, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks, tierOf } from './export.js'
import { evaluateMandatoryBudget } from './recall.js'
import { isLearnable } from './record.js'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { loadTeam, revocationTimeOf, revocationUpdatedAt } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { JSONL_TAIL_STATES, MACHINE_LOCAL_ENTRIES, StoreRecoveryError, TX_STATES, acquireStoreLock, batchAge, inspectJsonlTail, inspectStoreTx, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, quarantineStoreTx, readBatch, readCounter, readMemory, readPendingStoreTx, readQueue, readSkill, readQueueSince, recoverStoreTx, skillDir, showVersion, readReplayRun, readUsage, repairLedgerTail, retireMemory, rollbackMemoryProposal, summarizeBatch, txJournalPath, withStoreLock, writeMode, writeSkill } from './store.js'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.js'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.js'
import { configErrors, configValueWarnings, mergedLiveState, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.js'

import { KERNEL_PATH_WARNING, KERNEL_PATH_ADVICE, MAX_SKILL_BYTES, skillFileIssues, duplicateMemoryIds, PROBLEM_GROUPS, summarizeProblems, mergeConflictFiles, ignoreDrift, ignoredInGit } from './inspect-shared.js'
import type { AdapterInspection, BlockedPendingDefect, ClosedBatchDefect, ConfigErrorDefect, ConfigValueDefect, DanglingTeamLink, DiagnosticEntry, DoctorAdapterRow, DoctorBudget, DoctorDefects, DuplicateMemoryId, ExpiredClaimDefect, IgnoreDriftDefect, IncompleteLedgerDefect, KernelPathDefect, LedgerIntegrityDefect, MandatoryOverrideDefect, McpConfigDefect, MergeConflict, MissingReplayDefect, OtherScopePendingDefect, PendingTransactionDefect, ScheduledClaimDefect, SkillDescriptionBudget, SkillFileIssue, SkillTrustView, LoadedTeam, TeamProblem, UnreadableFileDefect, UnrollbackableDefect, VanishedMergeDefect } from './inspect-shared.js'
import { RECOVERY_GUIDE, adapterDiagnosis, attachDefectDiagnoses, collectDiagnostics } from './doctor-diagnosis.js'
import { buildObservabilitySnapshot } from './observability.js'
import { doctorTextEn, renderStaleExportsLines } from './inspect-doctor-text.js'
import { doctorTextZh } from './inspect-text.js'
import { detectEnforcementTier } from './policy-compiler.js'
import { readIngestedRuntimeEvidence } from './runtime-evidence.js'
import { readQuarantinedSkills } from './skill-quarantine.js'
import { verifySkillLock } from './skill-lock.js'
import { admittedTeamSkills, diagnoseLocalSkills, diagnoseTeamSkills } from './skill-trust.js'
import { readHostManifest, readLocalTombstones, scanHostArtifacts } from './export-links.js'
import { inspectPackManifestRevocations, inspectPackManifestSelf, inspectSinglePackRevocations, readPackLocations } from './export-pack.js'
import { readLedgerRepairPending, reconcileLedgerWithStore, verifyLedgerIntegrity } from './ledger.js'
import { createProposalRecoveryHandlers } from './tx-recovery.js'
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
  recoveredPending?: boolean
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
  recovered?: boolean
  action?: string | null
  deferred?: boolean
  abandoned?: boolean
  reconciliation?: { ok: boolean; mismatches: unknown[] }
  message?: string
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
      const pendingRepair = readLedgerRepairPending(file)
      // A repair interrupted after truncation leaves a COMPLETE tail plus a
      // pending marker; it still has to be finalized with its audit row.
      if (info.state !== JSONL_TAIL_STATES.TORN && !pendingRepair) continue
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
          tailBytes: pendingRepair?.tailBytes ?? info.tailBytes,
          tailStart: pendingRepair?.tailStart ?? info.tailStart,
          parseable: pendingRepair?.parseable ?? info.parseable,
          sha256: pendingRepair?.sha256 ?? info.sha256,
          action:
            info.state === JSONL_TAIL_STATES.TORN
              ? info.parseable
                ? 'would-terminate'
                : 'would-quarantine'
              : 'would-finalize-repair',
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
                ? r.recoveredPending
                  ? `[${r.scope}] finalized an interrupted ledger repair (${r.action}, ${r.tailBytes} byte(s)${r.archivedFile ? `, archived ${r.archivedFile}` : ''}) and recorded the missing ledger:tail-repaired row`
                  : `[${r.scope}] ${r.action} torn ledger tail (${r.tailBytes} byte(s)${r.archivedFile ? `, archived ${r.archivedFile}` : ''}) and recorded the repair in ledger.jsonl`
                : `[${r.scope}] dry-run: would ${r.action.replace('would-', '')} ${r.tailBytes} byte(s) at ${r.file} (re-run with --write to apply)`,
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
    let failed = false
    const reconcileFor = (scope: string) =>
      reconcileLedgerWithStore({
        ledgerFile: layout(scope, { cwd }).ledger,
        mergedProposals: listProposals(scope, 'merged', { cwd, onError: () => {} }),
        rolledBackProposals: listProposals(scope, 'rolled_back', { cwd, onError: () => {} }),
        rejectedProposals: listProposals(scope, 'rejected', { cwd, onError: () => {} }),
        pendingProposals: listProposals(scope, 'pending', { cwd, onError: () => {} }),
        memoryEntries: readMemory(scope, { cwd, onError: () => {} }),
        skills: listSkills(scope, { cwd }),
      })
    for (const scope of scopes) {
      // LGR-01: recover any unfinished restore journal alongside store tx journals.
      const storeRoot = layout(scope, { cwd }).root
      const rjFile = restoreJournalPath(storeRoot)
      if (exists(rjFile)) {
        if (!flags.write) {
          let rjPhase: string | null = null
          let rjTxId: string | null = null
          let rjError: string | undefined
          try {
            const parsed = readRestoreJournal(storeRoot)
            rjPhase = parsed?.phase ?? null
            rjTxId = parsed?.txId ?? null
          } catch (err) {
            rjError = (err as Error).message
          }
          results.push({
            scope,
            quarantined: false,
            dryRun: true,
            state: rjError ? 'corrupt' : 'valid',
            originalFile: rjFile,
            txId: rjTxId,
            phase: rjPhase,
            proposalId: null,
            error: rjError,
            action: rjPhase === 'applying' ? 'would-roll-back-restore' : 'would-clean-restore-journal',
          })
        } else {
          try {
            const rec = withStoreLock(scope, () => recoverRestoreJournal(storeRoot), { cwd })
            results.push({
              scope,
              recovered: rec.recovered,
              action: `restore-${rec.action}`,
              quarantined: false,
              state: 'valid',
              originalFile: rjFile,
              txId: rec.txId,
              phase: rec.phase,
              proposalId: null,
              reconciliation: reconcileFor(scope),
            })
          } catch (err) {
            failed = true
            results.push({
              scope,
              recovered: false,
              quarantined: false,
              state: 'corrupt',
              originalFile: rjFile,
              txId: null,
              phase: null,
              proposalId: null,
              error: (err as Error).message,
            })
          }
        }
      }
      const info = inspectStoreTx(scope, { cwd })
      if (info.state === TX_STATES.ABSENT) continue
      if (!flags.write) {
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
          action:
            info.state === TX_STATES.VALID
              ? info.tx?.phase === 'committed'
                ? flags.abandon
                  ? 'would-abandon'
                  : 'would-roll-forward'
                : flags.abandon
                  ? 'would-abandon'
                  : 'would-roll-back'
              : 'would-quarantine',
        })
        continue
      }
      try {
        const outcome = withStoreLock(
          scope,
          () => {
            if (info.state === TX_STATES.VALID && !flags.abandon) {
              const rec = recoverStoreTx(scope, {
                cwd,
                // Manual recovery of a VALID journal follows the prepared →
                // rollback contract, including an uncommitted memory accept
                // (append-only history is kept as rolled_back).
                handlers: createProposalRecoveryHandlers(scope, { cwd }, { memoryPrepared: 'roll-back' }),
              })
              return { recovered: true as const, rec, tx: info.tx }
            }
            const abandoned = info.state === TX_STATES.VALID
            const quarantined = quarantineStoreTx(scope, {
              cwd,
              reason: abandoned ? 'doctor:recover-tx:abandon' : 'doctor:recover-tx',
            })
            return { recovered: false as const, quarantined, abandoned, tx: info.tx }
          },
          { cwd },
        )
        if ('recovered' in outcome && outcome.recovered) {
          results.push({
            scope,
            recovered: true,
            action: outcome.rec.action,
            quarantined: false,
            state: info.state,
            originalFile: info.file,
            txId: info.tx?.txId ?? null,
            phase: info.tx?.phase ?? null,
            proposalId: info.tx?.proposalId ?? null,
            reconciliation: reconcileFor(scope),
          })
        } else {
          const quarantined = (outcome as { quarantined: Record<string, unknown>; abandoned: boolean }).quarantined as unknown as RecoverTxResult
          const abandoned = (outcome as { abandoned: boolean }).abandoned
          results.push({
            ...quarantined,
            scope,
            abandoned,
            message: abandoned
              ? 'forced --abandon: recovery was abandoned and the store may retain partial state'
              : 'recovery abandoned for a damaged/unknown journal; the store may retain partial state',
            reconciliation: reconcileFor(scope),
          })
        }
      } catch (err) {
        failed = true
        results.push({
          scope,
          recovered: false,
          quarantined: false,
          state: info.state,
          originalFile: info.file,
          txId: info.tx?.txId ?? null,
          phase: info.tx?.phase ?? null,
          proposalId: info.tx?.proposalId ?? null,
          error: (err as Error).message,
          message:
            `recovery failed and the journal was kept: ${(err as Error).message}. ` +
            'Fix ledger.jsonl first, then re-run `nebis doctor --recover-tx --write`',
          reconciliation: reconcileFor(scope),
        })
      }
    }
    const text =
      results.length === 0
        ? 'No pending or corrupted transaction journals found.'
        : results
            .map((r) =>
              r.quarantined
                ? `[${r.scope}] quarantined ${r.state} tx journal -> ${r.archivedFile} (diagnostic: ${r.diagnosticFile})` +
                  (r.abandoned
                    ? ' — forced --abandon: recovery was abandoned and the store may retain partial state'
                    : ' — recovery abandoned for a damaged/unknown journal; the store may retain partial state')
                : r.recovered
                  ? `[${r.scope}] recovered VALID tx journal (${r.action === 'rolled_forward' ? 'rolled forward' : 'rolled back'}) for proposal ${r.proposalId ?? 'unknown'}; journal cleared`
                  : r.dryRun
                    ? `[${r.scope}] dry-run: would ${String(r.action ?? 'recover').replace('would-', '')} ${r.state} tx journal ${r.originalFile} (re-run with --write to apply)`
                    : `[${r.scope}] ${r.message ?? r.error ?? 'recovery did not complete'}`,
            )
            .concat(
              results.map((r) =>
                r.reconciliation
                  ? r.reconciliation.ok
                    ? `[${r.scope}] ledger reconciliation: ok`
                    : `[${r.scope}] ledger reconciliation: ${r.reconciliation.mismatches.length} mismatch(es) — ` +
                      `${r.reconciliation.mismatches.map((item) => (item as { code?: string }).code ?? 'mismatch').join(', ')}`
                  : '',
              ).filter(Boolean),
            )
            .join('\n')
    out({ recoverTx: true, dryRun: !flags.write, results }, flags.json, text)
    if (failed) process.exitCode = 3
    return
  }

  const config = loadConfig(cwd)
  // The external level: configured or not, valid or not. Reading it here (and
  // not in each command) is what lets `doctor` answer "is the team knowledge
  // actually there" without a daemon.
  const doctorHome = os.homedir()
  const teamState = config.__teamState as { team?: LoadedTeam; policyHash?: string | null; replayPolicyHash?: string | null } | null | undefined
  const team: LoadedTeam = teamState?.team ?? loadTeam({ cwd, home: doctorHome, config })
  const teamProblems: TeamProblem[] = [...(team.problems ?? [])]
  // One diagnosis shared by the mandatory-budget check, dangling-link sweep and
  // `--skills` report; inherited skills and node problems are included.
  const admittedView = team.configured
    ? admittedTeamSkills(config as Record<string, unknown>, { cwd, home: os.homedir(), env: process.env })
    : null
  const admittedTeamList = admittedView?.admitted ?? []
  if (team.configured && team.usable) {
    // Only admitted mandatory skills are injected by recall, so only they
    // consume the mandatory recall budget.
    const activeMandatory = admittedTeamList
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
    const activeTeamSkills = admittedTeamList.map((s) => s.name)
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
    const mandatoryNames = new Set(admittedTeamList.filter((skill) => skill.mandatory === true).map((skill) => skill.name))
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
      capabilities: r.capabilities,
      capabilityMatrix: r.capabilityMatrix,
      degradation: r.degradation,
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
    const storeRoot = layout(scope, { cwd }).root
    const rjFile = restoreJournalPath(storeRoot)
    if (exists(rjFile)) {
      try {
        const rj = readRestoreJournal(storeRoot)
        if (rj) {
          pendingTransactions.push({
            scope,
            file: rjFile,
            txState: TX_STATES.VALID,
            status: `restore-${rj.phase}`,
            txId: rj.txId,
            proposalId: null,
            errorCode: 'ERR_RESTORE_JOURNAL_PENDING',
            detail: `unfinished restore journal ${rj.txId} (phase=${rj.phase})`,
            advice: 'run `nebis doctor --recover-tx --write` to roll back the interrupted restore to a consistent state',
          })
        }
      } catch (err) {
        pendingTransactions.push({
          scope,
          file: rjFile,
          txState: 'corrupt',
          status: 'corrupted',
          txId: null,
          proposalId: null,
          errorCode: 'ERR_RESTORE_JOURNAL_CORRUPT',
          detail: (err as Error).message,
          advice: 'inspect `.restore-journal/active.json` and recover from backup before continuing',
        })
      }
    }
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
        advice:
          info.tx.phase === 'committed'
            ? 'run `nebis proposal accept` to finish, or `nebis doctor --recover-tx --write` to roll the committed transaction forward; use `--abandon` only to discard it after inspection'
            : 'run `nebis proposal accept` or `reject` to resume, or `nebis doctor --recover-tx --write` to roll the prepared transaction back (a prepared memory accept must be finished by retrying `proposal accept`; `--abandon` discards recovery)',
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
  const ledgerReconciliationDefects: Array<{
    scope: string
    code: string
    id: string
    detail: string
    errorCode: string
  }> = []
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
      const reconciled = reconcileLedgerWithStore({
        ledgerFile: file,
        mergedProposals: listProposals(scope, 'merged', { cwd, onError: () => {} }),
        rolledBackProposals: listProposals(scope, 'rolled_back', { cwd, onError: () => {} }),
        rejectedProposals: listProposals(scope, 'rejected', { cwd, onError: () => {} }),
        pendingProposals: listProposals(scope, 'pending', { cwd, onError: () => {} }),
        memoryEntries: readMemory(scope, { cwd, onError: () => {} }),
        skills: listSkills(scope, { cwd }),
      })
      ledgerReconciliation[scope] = reconciled
      for (const mismatch of reconciled.mismatches) {
        ledgerReconciliationDefects.push({
          scope,
          code: mismatch.code,
          id: mismatch.id,
          detail: mismatch.detail,
          errorCode: 'ERR_LEDGER_RECONCILIATION',
        })
      }
    }
  }
  const staleScan = (() => {
    const revokedEntries = (team.revoked ?? []) as Array<import('./team.js').TeamRevoked>
    const teamUnavailable = Boolean(team.configured && !team.usable)
    const targetList = selectTargets({ all: true }, { cwd, home: doctorHome }) ?? []
    const projectStoreRoot = layout('project', { cwd, home: doctorHome }).root
    const userStoreRoot = layout('user', { cwd, home: doctorHome }).root
    const localTombstones = [
      ...readLocalTombstones(projectStoreRoot),
      ...readLocalTombstones(userStoreRoot),
    ]
    const scanRevocations = [...revokedEntries, ...localTombstones]
    const snapshotRoots = [
      path.join(projectStoreRoot, 'exports', 'snapshots'),
      path.join(userStoreRoot, 'exports', 'snapshots'),
    ]
    const teamRoots = team.roots ?? (team.root ? [team.root] : [])
    const cachedInfo = (team as { cachedManifest?: { teamId?: string | null } | null }).cachedManifest ?? null
    const teamId = team.manifest?.id ?? cachedInfo?.teamId ?? null
    const revokedLinks: Array<Record<string, unknown>> = []
    const revokedCopies: Array<Record<string, unknown>> = []
    const scannedHostSlots: Array<{
      host: string
      scope: string
      root: string
      rootExists: boolean
      hasManagedExports: boolean
      links: Array<Record<string, unknown>>
      copies: Array<Record<string, unknown>>
    }> = []
    for (const scope of ['project', 'user']) {
      for (const target of targetList) {
        let root: string
        try {
          root = targetRoot(target, { scope, cwd, home: doctorHome })
        } catch {
          continue
        }
        const hostManifest = readHostManifest(layout(scope, { cwd, home: doctorHome }).root)
        const scan = scanHostArtifacts({
          teamRoots,
          snapshotRoots,
          revocations: scanRevocations,
          targetDir: root,
          hostManifest,
          scope,
          targetId: target.id,
          includeCopies: true,
        })
        const hostLinks: Array<Record<string, unknown>> = []
        const hostCopies: Array<Record<string, unknown>> = []
        for (const hit of scan.links) {
          const item = Object.assign({ target: target.id, scope }, hit)
          revokedLinks.push(item)
          hostLinks.push(item)
        }
        for (const hit of scan.copies) {
          const item = Object.assign({ target: target.id, scope }, hit)
          revokedCopies.push(item)
          hostCopies.push(item)
        }
        const hasManagedExports = Object.values(hostManifest.entries ?? {}).some(
          (entry) => entry && entry.target === target.id && (!entry.scope || entry.scope === scope),
        )
        scannedHostSlots.push({
          host: target.id,
          scope,
          root,
          rootExists: fs.existsSync(root),
          hasManagedExports,
          links: hostLinks,
          copies: hostCopies,
        })
      }
    }
    const revokedPacks: Array<Record<string, unknown>> = []
    const unmonitoredPacks: Array<Record<string, unknown>> = []
    const seenManifestFindings = new Set<string>()
    const pushFinding = (finding: Record<string, unknown>, scope: string) => {
      const key = `${String(finding.manifestPath)}\u0000${String(finding.skill)}\u0000${String(finding.source ?? '')}`
      if (seenManifestFindings.has(key)) return
      seenManifestFindings.add(key)
      revokedPacks.push(Object.assign({ scope }, finding))
    }
    for (const scope of ['project', 'user']) {
      const storeRoot = layout(scope, { cwd, home: doctorHome }).root
      const exportsDir = path.join(storeRoot, 'exports')
      for (const finding of inspectPackManifestRevocations(exportsDir, scanRevocations, { teamId })) {
        pushFinding(finding as unknown as Record<string, unknown>, scope)
      }
      for (const location of readPackLocations(storeRoot)) {
        if (!fs.existsSync(location.outDir) || !fs.existsSync(location.manifestPath)) {
          unmonitoredPacks.push({
            pack: location.pack,
            outDir: location.outDir,
            manifestPath: location.manifestPath,
            scope,
            code: 'pack-unmonitored',
            warning: `out-of-store pack not monitored: recorded location is missing (${location.outDir})`,
          })
          continue
        }
        for (const finding of inspectSinglePackRevocations(location.outDir, scanRevocations, { teamId })) {
          pushFinding({ ...(finding as unknown as Record<string, unknown>), outOfStore: true }, scope)
        }
      }
    }
    const pendingCleanups: Array<Record<string, unknown>> = []
    const cleanupStillPending = (entry: Record<string, unknown>): boolean => {
      const dest = typeof entry.dest === 'string' && entry.dest ? entry.dest : null
      if (!dest) return true
      let stat: fs.Stats | null = null
      try {
        stat = fs.lstatSync(dest)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return false
        return true
      }
      // A later successful export overwrote/replaced the failed target at the
      // same path; the old failure is no longer pending.
      const failedMs = Date.parse(String(entry.ts ?? ''))
      if (stat && Number.isFinite(failedMs) && stat.mtimeMs > failedMs) return false
      return true
    }
    for (const scope of ['project', 'user']) {
      const ledger = layout(scope, { cwd, home: doctorHome }).ledger
      try {
        for (const entry of readJsonl<Record<string, unknown>>(ledger)) {
          if (entry?.event !== 'host:cleanup-failed' && entry?.event !== 'skill:cleanup-failed') continue
          if (!cleanupStillPending(entry)) continue
          pendingCleanups.push({
            scope,
            event: entry.event,
            target: entry.target ?? null,
            skill: entry.skill ?? null,
            dest: entry.dest ?? null,
            reason: entry.reason ?? null,
            code: entry.code ?? null,
            ts: entry.ts ?? null,
          })
        }
      } catch {
        /* an unreadable ledger is already reported elsewhere */
      }
    }
    const updatedAt = revocationUpdatedAt(revokedEntries)
    const warnings: Array<{ code: string; detail: string }> = []
    if (teamUnavailable) {
      warnings.push({
        code: 'team-source-unavailable',
        detail: revokedEntries.length > 0
          ? `team source is unavailable; using cached ${revokedEntries.length} revocation entr${revokedEntries.length === 1 ? 'y' : 'ies'}; stale scan continued`
          : 'team source is unavailable; revocation state unknown; stale scan continued with local markers',
      })
    }
    if (revokedEntries.length > 0 && !updatedAt) {
      warnings.push({ code: 'revocation-time-unknown', detail: 'team revoked entries have no revokedAt/since timestamp' })
    }
    const staleCount = revokedLinks.length + revokedPacks.length + revokedCopies.length + pendingCleanups.length + unmonitoredPacks.length
    const hostCacheWarning = staleCount > 0 || revokedEntries.length > 0 || teamUnavailable
      ? `host caches may retain previously loaded/uploaded skills until reloaded; runtimeConformance is unobserved${
          staleCount > 0 ? ` (${staleCount} stale export artifact(s) detected)` : ''
        }`
      : null
    const revocationState = !team.configured
      ? 'none'
      : team.usable
        ? 'current'
        : revokedEntries.length > 0
          ? 'cached'
          : 'unknown'
    const hostPropagation = scannedHostSlots.map((slot) => {
      const hostCleanups = pendingCleanups.filter(
        (item) => item.scope === slot.scope && item.target === slot.host,
      )
      const unmanagedCopies = slot.copies.filter((item) => item.managed === false)
      const managedCopies = slot.copies.filter((item) => item.managed !== false)
      let status: 'propagated' | 'pending' | 'cleanup-failed' | 'unmanaged-copy' | 'clean' | 'not-exported'
      if (hostCleanups.length > 0) status = 'cleanup-failed'
      else if (slot.links.length > 0 || managedCopies.length > 0) status = 'pending'
      else if (unmanagedCopies.length > 0) status = 'unmanaged-copy'
      else if (scanRevocations.length > 0 && (slot.rootExists || slot.hasManagedExports)) status = 'propagated'
      else if (!slot.rootExists && !slot.hasManagedExports) status = 'not-exported'
      else status = 'clean'
      return {
        host: slot.host,
        scope: slot.scope,
        root: slot.root,
        status,
        revokedLinks: slot.links.map((item) => String(item.skill ?? '')).filter(Boolean),
        revokedCopies: slot.copies.map((item) => ({
          skill: String(item.skill ?? ''),
          managed: Boolean(item.managed),
          code: String(item.code ?? ''),
        })),
        pendingCleanups: hostCleanups.map((item) => ({
          skill: String(item.skill ?? ''),
          reason: String(item.reason ?? ''),
          code: String(item.code ?? ''),
        })),
        cacheReloadRequired: scanRevocations.length > 0 && (slot.rootExists || slot.links.length > 0 || slot.copies.length > 0),
      }
    })
    const activePropagation = hostPropagation.filter((entry) => entry.status !== 'not-exported')
    const hostPropagationSummary = {
      total: activePropagation.length,
      propagated: activePropagation.filter((entry) => entry.status === 'propagated').length,
      pending: activePropagation.filter((entry) => entry.status === 'pending').length,
      unmanaged: activePropagation.filter((entry) => entry.status === 'unmanaged-copy').length,
      failed: activePropagation.filter((entry) => entry.status === 'cleanup-failed').length,
      stalePacks: revokedPacks.length,
      allPropagated:
        !teamUnavailable &&
        revokedPacks.length === 0 &&
        (scanRevocations.length === 0 ||
          activePropagation.every((entry) => entry.status === 'propagated' || entry.status === 'clean')),
    }
    const staleExports = {
      revokedLinks,
      revokedPacks,
      revokedCopies,
      pendingCleanups,
      unmonitoredPacks,
      hostPropagation,
      hostPropagationSummary,
      revocationUpdatedAt: updatedAt,
      revocationState,
      teamUnavailable,
      warnings,
      hostCacheWarning,
    }
    const defects = [
      ...revokedLinks.map((item) => ({
        kind: 'revoked-link',
        skill: item.skill,
        dest: item.dest,
        target: item.target,
        scope: item.scope,
        detail: item.warning,
        warning: item.warning,
      })),
      ...revokedPacks.map((item) => ({
        kind: 'revoked-pack',
        pack: item.pack,
        skill: item.skill,
        manifestPath: item.manifestPath,
        zipFile: item.zipFile,
        scope: item.scope,
        source: item.source,
        cleanupFailed: Boolean(item.cleanupFailed),
        error: item.error ?? null,
        detail: item.warning,
        warning: item.warning,
      })),
      ...revokedCopies.map((item) => ({
        kind: item.managed ? 'revoked-copy' : 'host-copy-unmanaged',
        code: item.code,
        skill: item.skill,
        dest: item.dest,
        scope: item.scope,
        managed: item.managed,
        detail: item.warning,
        warning: item.warning,
      })),
      ...unmonitoredPacks.map((item) => ({
        kind: 'pack-unmonitored',
        pack: item.pack,
        outDir: item.outDir,
        manifestPath: item.manifestPath,
        scope: item.scope,
        detail: item.warning,
        warning: item.warning,
      })),
      ...pendingCleanups.map((item) => ({
        kind: 'cleanup-failed',
        scope: item.scope,
        event: item.event,
        target: item.target,
        skill: item.skill,
        dest: item.dest,
        reason: item.reason,
        code: item.code,
        ts: item.ts,
        detail: `${String(item.event ?? 'cleanup-failed')} ${String(item.skill ?? item.target ?? '')}: ${String(item.reason ?? 'cleanup failed')}`.trim(),
        warning: `${String(item.event ?? 'cleanup-failed')} ${String(item.skill ?? item.target ?? '')}: ${String(item.reason ?? 'cleanup failed')}`.trim(),
      })),
    ]
    return { staleExports, defects, teamUnavailable, revocationState, updatedAt, warnings }
  })()
  const staleExports = staleScan.staleExports
  const staleExportDefects = staleScan.defects
  const plainDefects: DoctorDefects = {
    incompleteLedgers,
    ledgerIntegrity,
    ledgerReconciliation: ledgerReconciliationDefects,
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
    staleExports: staleExportDefects,
    reflectionDue: Boolean(batch),
  }
  const defects = attachDefectDiagnoses(plainDefects, { lang: 'en', rows, kernelOnPath })
  const diagnostics = collectDiagnostics(rows, plainDefects, { lang: 'en', kernelOnPath })
  const zh = chineseText(flags)
  const diagnosticsZh = zh ? collectDiagnostics(rows, plainDefects, { lang: 'zh', kernelOnPath }) : null
  const problemSummary = summarizeProblems(defects)
  const skillTrust: SkillTrustView | null = flags.skills || flags.strict
    ? (() => {
        const teamReport =
          team.configured && team.root
            ? admittedView?.report ?? diagnoseTeamSkills({
                root: team.root,
                cwd,
                home: os.homedir(),
                env: process.env,
                sourceProblems: team.problems,
                node: team,
                ...(typeof config.SECURITY_PRESET === 'string' ? { preset: config.SECURITY_PRESET } : {}),
                ...(typeof config.REVOCATION_MAX_AGE_HOURS === 'number'
                  ? { revocationMaxAgeHours: config.REVOCATION_MAX_AGE_HOURS }
                  : {}),
                ...(team.usable
                  ? {
                      manifest: team.manifest,
                      effectivePolicy: team.policy,
                    }
                  : {}),
              } as Parameters<typeof diagnoseTeamSkills>[0])
            : null
        const local = diagnoseLocalSkills({
          cwd,
          home: os.homedir(),
          ...(typeof config.SECURITY_PRESET === 'string' ? { preset: config.SECURITY_PRESET } : {}),
        })
        const ok = (teamReport ? teamReport.ok : true) && local.every((report) => report.ok)
        return {
          schema: 1,
          ok,
          generatedAt: new Date().toISOString(),
          enforcementTier: detectEnforcementTier(layout(activeScope, { cwd, home: os.homedir() }).root),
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
  const skillTrustForOutput = flags.skills ? skillTrust : null
  const observability = buildObservabilitySnapshot({ scope: activeScope, cwd, config })
  const asText = zh
    ? [
        doctorTextZh({ kernelOnPath, rows, budget, defects, problemSummary, team, batch, skillTrust: skillTrustForOutput, diagnostics: diagnosticsZh!, observability }),
        ...renderStaleExportsLines(staleExports as unknown as Record<string, unknown>, { zh: true }),
      ].filter(Boolean).join('\n')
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
        skillTrust: skillTrustForOutput,
        staleExports,
        diagnostics,
        observability,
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
      staleExports,
      diagnostics,
      observability,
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
        publishedAt: team.manifest?.publishedAt ?? null,
        revocationUpdatedAt: staleScan.updatedAt,
        revocationState: staleScan.revocationState,
        teamUnavailable: staleScan.teamUnavailable,
        skills: team.skills.map((skill) => skill.name),
        revoked: (team.revoked ?? []).map((entry) => ({
          ...entry,
          revokedAt: revocationTimeOf(entry),
          since: entry.since ?? revocationTimeOf(entry),
        })),
        deprecated: team.deprecated ?? [],
        problems: team.problems,
      },
      ...(skillTrustForOutput ? { skillTrust: skillTrustForOutput } : {}),
    },
    flags.json,
    asText,
  )
  // Default `doctor` stays advisory (exit 0) so existing scripts keep their
  // contract. `--strict` makes Store↔Ledger drift, active-scope quarantines,
  // drifted/corrupt local skill locks and observed runtime violations a
  // non-zero outcome while reporting the same defects/text/JSON.
  if (flags.strict) {
    let strictFailure = ledgerReconciliationDefects.length > 0 || staleExportDefects.length > 0
    const strictHome = os.homedir()
    if (!strictFailure) {
      for (const scope of ['project', 'user']) {
        if (Object.keys(readQuarantinedSkills(scope, { cwd, home: strictHome })).length > 0) {
          strictFailure = true
          break
        }
      }
    }
    if (!strictFailure) {
      const preset = typeof config.SECURITY_PRESET === 'string' ? config.SECURITY_PRESET : undefined
      for (const scope of ['project', 'user']) {
        const verification = verifySkillLock(scope, { cwd, home: strictHome, preset })
        if (!verification.ok) {
          strictFailure = true
          break
        }
      }
    }
    if (!strictFailure && skillTrust) {
      const reports = [skillTrust.team, ...skillTrust.local].filter(
        (report): report is NonNullable<typeof report> => Boolean(report),
      )
      strictFailure = reports.some((report) =>
        report.skills.some((skill) => skill.checks?.runtimeConformance === 'observed-violation'),
      )
    }
    if (!strictFailure) {
      for (const scope of ['project', 'user']) {
        try {
          const evidence = readIngestedRuntimeEvidence(layout(scope, { cwd, home: strictHome }).root)
          const evaluation = evidence?.evaluation as { summary?: { violation?: unknown }; skills?: Record<string, { runtimeConformance?: unknown }> } | undefined
          if (Number(evaluation?.summary?.violation ?? 0) > 0) {
            strictFailure = true
            break
          }
          if (
            evaluation?.skills &&
            Object.values(evaluation.skills).some((entry) => entry?.runtimeConformance === 'observed-violation')
          ) {
            strictFailure = true
            break
          }
        } catch {
          /* unreadable evidence is not a strict failure signal by itself */
        }
      }
    }
    if (strictFailure) process.exitCode = 3
  }
}
