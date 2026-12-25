/**
 * nebis doctor: local adapter, store and hook diagnostics.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAll, verificationBadge } from './adapters.mjs'
import { applyGc } from './gc.mjs'
import { chineseText } from './locale.mjs'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, descriptionOf, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks, tierOf } from './export.mjs'
import { evaluateMandatoryBudget } from './recall.mjs'
import { isLearnable } from './record.mjs'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.mjs'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.mjs'
import { loadTeam } from './team.mjs'
import { ValidationError, assertSkillFrontmatter } from './validate.mjs'
import { MACHINE_LOCAL_ENTRIES, StoreRecoveryError, acquireStoreLock, batchAge, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, readBatch, readCounter, readMemory, readPendingStoreTx, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, retireMemory, rollbackMemoryProposal, summarizeBatch, txJournalPath, writeSkill } from './store.mjs'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.mjs'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { configErrors, configValueWarnings, mergedLiveState, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.mjs'

import { KERNEL_PATH_WARNING, KERNEL_PATH_ADVICE, MAX_SKILL_BYTES, skillFileIssues, duplicateMemoryIds, PROBLEM_GROUPS, summarizeProblems, mergeConflictFiles, ignoreDrift, ignoredInGit } from './inspect-shared.mjs'
import { doctorTextZh } from './inspect-text.mjs'

export function cmdDoctor(flags, cwd) {
  const config = loadConfig(cwd)
  // The external level: configured or not, valid or not. Reading it here (and
  // not in each command) is what lets `doctor` answer "is the team knowledge
  // actually there" without a daemon.
  const team = config.__teamState?.team ?? loadTeam({ cwd, config })
  const teamProblems = [...(team.problems ?? [])]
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
          file: path.join(team.root, 'nebis-team.json'),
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
  const queueByTool = Object.create(null)
  const observedByTool = new Map()
  const lastSeenByTool = Object.create(null)
  const agentObservedByTool = new Map()
  const agentLastSeenByTool = Object.create(null)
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
  const visited = new Set()
  for (const scope of ['project', 'user']) {
    const dir = layout(scope, { cwd }).queue
    if (!exists(dir)) continue
    // 宿主的 HOME 和进程 cwd 可能分别是同一目录的链接路径与真实路径。
    const physical = fs.realpathSync(dir)
    if (visited.has(physical)) continue
    visited.add(physical)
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

  const rows = reports.map((r) => {
    const isMcp = r.mechanism === 'mcp'
    const recorded = isMcp ? agentObservedByTool.get(r.id) ?? 0 : observedByTool.get(r.id) ?? 0
    const lastSeen = isMcp ? agentLastSeenByTool[r.id] ?? null : lastSeenByTool[r.id] ?? null
    let verdict
    let note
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

  const activeScope = defaultWriteScope({ cwd })
  const budgetUsage = skillDescriptionUsage(activeScope, cwd, config, {
    sources: skillDescriptionSources(cwd, config, { team }),
  })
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
  const activeByScope = new Map()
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
          reason: entry.problem,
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

  const pendingTransactions = []
  for (const scope of ['project', 'user']) {
    const file = txJournalPath(scope, { cwd })
    if (!exists(file)) continue
    try {
      const tx = readPendingStoreTx(scope, { cwd })
      if (tx) {
        pendingTransactions.push({
          scope,
          file,
          status: tx.phase,
          txId: tx.txId,
          proposalId: tx.proposalId ?? null,
          detail: `unfinished ${tx.phase} transaction ${tx.txId} (proposal ${tx.proposalId ?? 'unknown'})`,
        })
      }
    } catch (err) {
      pendingTransactions.push({
        scope,
        file,
        status: 'corrupted',
        txId: null,
        proposalId: null,
        detail: err instanceof StoreRecoveryError ? err.message : String(err?.message ?? err),
      })
    }
  }
  const defects = {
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
  const problemSummary = summarizeProblems(defects)
  const asText = chineseText(flags) ? doctorTextZh({ kernelOnPath, rows, budget, defects, problemSummary, team, batch }) : [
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
    ...rows
      .filter((r) => r.verdict === 'configured-mcp-awaiting-use')
      .map((r) => `note — ${r.label}: ${r.note}`),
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
    ...(mandatoryTeamOverrides.length > 0
      ? [
          'WARNING — project skill(s) shadowed by mandatory team skill(s) (rename or remove the project copy):',
          ...mandatoryTeamOverrides.map((item) => `  ${oneLine(item.skill)}  ${item.reason}`),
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
    ...(teamProblems.length > 0
      ? [
          'WARNING — the team knowledge source needs attention:',
          ...teamProblems.map((item) => `  ${oneLine(item.detail)}  (${oneLine(item.file)})`),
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
    ...(pendingTransactions.length > 0
      ? [
          'WARNING — unfinished or corrupted store transaction journal(s) (.tx/active.json):',
          ...pendingTransactions.map((item) => `  ${item.scope}: ${oneLine(item.detail)}  (${oneLine(item.file)})`),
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
    ...(mcpConfigInvalid.length > 0
      ? [
          'WARNING — invalid MCP server configuration:',
          ...mcpConfigInvalid.map(
            (item) =>
              `  ${item.id}  ${item.scope}  ${oneLine(item.file)}  ${oneLine(item.reason)}` +
              (item.advice ? `  (${oneLine(item.advice)})` : ''),
          ),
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
      batch: summarizeBatch(batch),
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

