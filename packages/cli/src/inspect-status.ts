/**
 * nebis status: active scopes, counters and loop state.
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
import { projectMemoryState, projectProposalState, projectSkillState, projectVerification, summarizeKnowledgeStates } from './knowledge-state.js'
import { hydrateReplay, verificationStatusOf } from './proposal-validate.js'
import { buildLifecycleOverview } from './lifecycle-flow.js'
import { detectEnforcementTier } from './policy-compiler.js'
import { explainEffectivePolicy } from './policy-presets.js'
import { buildObservabilitySnapshot, renderObservabilityLines } from './observability.js'
import { readQuarantinedSkills } from './skill-quarantine.js'
import { readSkillLock } from './skill-lock.js'
import { manualPolicies } from './govern-policy.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { BASIC_CONFIG_KEYS, CONFIG_TIERS } from './risk-config.js'
import { loadTeam } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { MACHINE_LOCAL_ENTRIES, acquireStoreLock, batchAge, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, readBatch, readCounter, readMemory, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, retireMemory, rollbackMemoryProposal, summarizeBatch, writeSkill } from './store.js'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.js'
import { KERNEL_ROOT, VERSION, loadConfig, out, resolvedScope } from './cli-core.js'
import { configErrors, configValueWarnings, mergedLiveState, observedSessions, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.js'

import { statusTextZh } from './inspect-text.js'
import type { StatusCounter, StatusPayload, StatusScopeRow, StatusTeamSummary } from './inspect-text.js'
import type { BatchRecord, BatchSummary, LoadedTeam } from './inspect-shared.js'
import type { LifecycleOverviewResult } from './lifecycle-flow.js'
import type { CliFlags } from './types.js'
import type { ResolvedConfig } from './scope.js'
import type { CounterState, QueueRecord } from './store.js'
import type { MemoryRecord } from './store-memory.js'

export function cmdStatus(flags: CliFlags, cwd: string): void {
  const config = resolveConfig({ cwd })
  const scopes: StatusScopeRow[] = resolutionOrder({ cwd }).map(({ scope, root }) => {
    // One read: the counts below all come from the same rows.
    const unreadable: Array<{ file: string; message: string }> = []
    const rows: MemoryRecord[] = readMemory(scope, { cwd, onError: (err) => unreadable.push(err) })
    // `merged` is the store's own status; `active` is what still applies. The
    // two differ once a claim has a `validUntil`, and a reader asking "how much
    // memory do I have" means the second.
    const merged = rows.filter((entry) => entry && entry.status === 'merged')
    const lifecycle = lifecycleSummary(rows)
    const active = merged.filter((entry) => lifecycleOf(entry) === 'active')
    // SPEC-19 unified state projection (additive; storage enums stay unchanged).
    const policyMap = (() => {
      try { return manualPolicies(scope, cwd) }
      catch { return new Map<string, { action?: string | null }>() }
    })()
    const skillNames = listSkills(scope, { cwd })
    const pendingProposals = listProposals(scope, 'pending', { cwd, onError: () => {} })
    const observedQueue = observedSessions(scope, cwd)
    const pendingLevels: Record<string, number> = { L1: 0, L2: 0, L3: 0, unverified: 0, 'not-applicable': 0 }
    for (const proposal of pendingProposals) {
      const view = structuredClone(proposal) as typeof proposal
      const replayRun = hydrateReplay(scope, view, { cwd, config, merged: false })
      const level = projectVerification(verificationStatusOf(view, {
        replayRun,
        observed: observedQueue,
        cwd,
        bucket: 'pending',
        storeScope: scope,
      })).level
      if (Object.hasOwn(pendingLevels, level)) pendingLevels[level] += 1
    }
    const pendingVerification = { total: pendingProposals.length, byLevel: pendingLevels }
    const knowledgeStates = summarizeKnowledgeStates([
      ...rows.filter((entry) => entry && typeof entry === 'object').map((entry) => projectMemoryState(entry, {
        policyAction: policyMap.get(`memory:${entry.id}@${memoryHash(entry)}`)?.action ?? null,
      })),
      ...pendingProposals.map((proposal) => projectProposalState(proposal, { bucket: 'pending' })),
      ...skillNames.map((name) => {
        let hash = ''
        try { hash = readSkill(scope, name, { cwd })?.hash?.slice(0, 12) ?? '' } catch { /* unreadable skill */ }
        return projectSkillState({ status: 'active' }, {
          policyAction: hash ? policyMap.get(`skill:${name}@${hash}`)?.action ?? null : null,
        })
      }),
    ])
    // The user store aggregates repositories, so "3 claims" means something
    // different there than in a project store. Say how many projects they came
    // from, and how many are cross-project conclusions.
    // Every repository the store references, not just the ones an entry claims
    // outright: a promoted claim names its origins in `promotedFrom`, and those
    // are repositories the user store knows about. Counting only `project` said
    // "2 projects" for a store spanning four.
    const projects = new Set<string>()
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
      skills: skillNames.length,
      // `memory` answers "how many claims are active", which is what a reader
      // expects; superseded/rolled_back rows are history and are counted
      // separately instead of inflating the number.
      memory: active.length,
      memoryRows: rows.length,
      knowledgeStates,
      pendingProposals: pendingProposals.length,
      pendingVerification,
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
      const records: QueueRecord[] = readQueueSince(scope, 0, { cwd, onError: () => {} })
      const oldest = records.reduce<number | null>((min, record) => {
        const when = Date.parse(record?.ts as string)
        return Number.isFinite(when) && (min === null || when < min) ? when : min
      }, null)
      const newest = records.reduce<number | null>((max, record) => {
        const when = Date.parse(record?.ts as string)
        return Number.isFinite(when) && (max === null || when > max) ? when : max
      }, null)
      // "Nothing recorded" and "everything recorded was dropped" look identical
      // from a counter at zero. The newest drop beats the newest record when the
      // loop is losing turns right now, and that difference is the whole point of
      // recording drops in the first place.
      const drops = droppedTurns(scope, { cwd })
      const newestDrop = drops.reduce<number | null>((max, drop) => {
        const when = Date.parse(drop?.ts)
        return Number.isFinite(when) && (max === null || when > max) ? when : max
      }, null)
      const usageRows = readUsage(scope, { cwd, onError: () => {} })
      const captureTotal = records.length + drops.length
      const capturedSessions = new Set(records.map((r) => r?.session).filter((s) => typeof s === 'string' && s !== ''))
      const recalledSessions = new Set([
        ...usageRows.map((u) => u?.session),
        ...records
          .filter((r) => {
            const artifacts = r?.artifacts as { skills_used?: unknown } | null | undefined
            return Array.isArray(artifacts?.skills_used) && artifacts.skills_used.length > 0
          })
          .map((r) => r?.session),
      ].filter((s) => typeof s === 'string' && s !== ''))
      return {
        channels: {
          capture: {
            captured: records.length,
            dropped: drops.length,
            total: captureTotal,
            successRate: captureTotal > 0 ? Number((records.length / captureTotal).toFixed(4)) : null,
          },
          recall: {
            sessionsWithCapture: capturedSessions.size,
            sessionsWithRecall: recalledSessions.size,
            usageEvents: usageRows.length,
            injectionRate:
              capturedSessions.size > 0
                ? Number(Math.min(1, recalledSessions.size / capturedSessions.size).toFixed(4))
                : null,
          },
        },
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
  const counter: StatusCounter = readCounter(activeScope, { cwd })
  const counters: { project: StatusCounter; user: StatusCounter } = {
    project: readCounter('project', { cwd, onError: () => {} }),
    user: readCounter('user', { cwd, onError: () => {} }),
  }
  const batch: BatchRecord | null = readBatch(activeScope, { cwd })
  // Whether the *scheduled* `nebis reflect` would open a batch even though the
  // counter has not reached `N_TASKS`.
  const learnableInWindow = (() => {
    const sinceMs = new Date(counter.since ?? 0).getTime()
    const since = Number.isFinite(sinceMs) ? sinceMs : 0
    return readQueueSince(activeScope, since, { cwd, onError: () => {} }).filter(isLearnable).length
  })()
  const reflectWouldOpen = !batch && learnableInWindow > 0
  const lifecycle: LifecycleOverviewResult = buildLifecycleOverview({
    scope: activeScope,
    batch,
    learnableInWindow,
    reflectWouldOpen,
    pendingProposals: activeRow?.pendingProposals ?? 0,
    pendingVerification: activeRow?.pendingVerification ?? null,
    captured: activeRow?.channels?.capture?.captured ?? 0,
    dropped: activeRow?.drops?.count ?? 0,
    activeMemory: activeRow?.memory ?? 0,
    skills: activeRow?.skills ?? 0,
  })
  // The team level is a read-only external source, but "is it there and is it
  // healthy" belongs in the one command people run to see the state of the
  // loop: a store can be perfectly healthy while the skills it exports are
  // missing a level.
  const team: LoadedTeam = loadTeam({ cwd, config })
  const securityControlPlane = (() => {
    const effectivePreset = explainEffectivePolicy({
      preset: config.SECURITY_PRESET,
      teamPolicy: team.policy ?? null,
      localConfig: config,
    }).preset
    const pinnedNames = new Set<string>()
    for (const scope of ['project', 'user']) {
      const lock = readSkillLock(scope, { cwd })
      if (lock.ok && lock.lock) {
        for (const name of Object.keys(lock.lock.skills)) pinnedNames.add(name)
      }
    }
    const quarantinedNames = new Set<string>()
    for (const scope of ['project', 'user']) {
      for (const name of Object.keys(readQuarantinedSkills(scope, { cwd }))) quarantinedNames.add(name)
    }
    return {
      preset: effectivePreset,
      enforcementTier: detectEnforcementTier(layout(activeScope, { cwd }).root),
      pinnedSkills: pinnedNames.size,
      quarantinedSkills: quarantinedNames.size,
    }
  })()
  const observability = buildObservabilitySnapshot({ scope: activeScope, cwd, config })
  const payload: StatusPayload = {
    version: VERSION,
    observability,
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
    securityControlPlane,
    counter,
    counters,
    reflectionDue: Boolean(batch),
    // `reflectionDue` stays "a batch is open right now". These two say what the
    // scheduled command will do next, which is a different question it answers by
    // a different rule.
    reflectWouldOpen,
    learnableInWindow,
    batch: summarizeBatch(batch),
    lifecycle,
    config,
    configErrors: configErrors(cwd),
    configWarnings: configValueWarnings(cwd),
    configTiers: { ...CONFIG_TIERS },
    basicConfigKeys: [...BASIC_CONFIG_KEYS],
  }
  out(
    payload,
    flags.json,
    chineseText(flags) ? statusTextZh(payload, activeRow) : [
      `nebis ${VERSION}`,
      '',
      ...renderObservabilityLines(observability, { zh: false }),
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
              ? `team: ${oneLine(team.manifest!.name)}${team.manifest!.version ? ` ${oneLine(team.manifest!.version)}` : ''} — ${team.skills.length} skill(s), read-only`
              : `team: configured but unusable (${team.problems.length} problem(s)) — run nebis doctor`,
          ]
        : []),
      '',
      `counter: ${counter.n} task(s) since last reflection (${activeScope} scope)`,
      `config tiers: ${Object.values(payload.configTiers ?? {}).filter((tier) => tier === 'basic').length} basic, ${Object.values(payload.configTiers ?? {}).filter((tier) => tier === 'advanced').length} advanced (${(payload.basicConfigKeys ?? []).join(', ')})`,
      ...(activeRow && (activeRow.tokens.in > 0 || activeRow.tokens.out > 0)
        ? [
            `tokens: ${activeRow.tokens.in} in / ${activeRow.tokens.out} out` +
              `${activeRow.tokens.from ? ` since ${activeRow.tokens.from.slice(0, 10)}` : ''}` +
              ` — ${activeRow.tokens.note}`,
          ]
        : []),
      batch
        ? // The age belongs here as much as in `doctor`. `status` is the command a
          // person actually runs, and without it a batch that has been waiting five
          // days reads exactly like one that opened this morning — which is how a
          // stalled loop looks healthy. Both views name the same number now.
          `reflection: due — ${batch.id} (${Array.isArray(batch.records) ? batch.records.length : 0} record(s), open ${batchAge(batch)?.label ?? '?'}, attempt ${batch.attempts ?? 0}); run \`nebis reflect\``
        : // Two triggers, deliberately different: `record` opens a batch when the
          // counter reaches `N_TASKS`, and the scheduled `nebis reflect` opens one
          // whenever the window holds a learnable record — the daily job is the
          // backstop for a quiet day. `status` used to say `none due` for both,
          // so it contradicted the command it schedules.
          reflectWouldOpen
          ? `reflection: none due yet — ${learnableInWindow} learnable record(s) in the window, so the next scheduled \`nebis reflect\` will open a batch`
          : 'reflection: none due',
      ...((activeRow?.drops?.count ?? 0) > 0
        ? [
            activeRow!.drops.current
              ? `DROPPED: the newest drop (${activeRow!.drops.last}) is later than the newest recorded turn — the loop is losing turns now`
              : `drops: ${activeRow!.drops.count} in the last 7 days, the newest ${activeRow!.drops.last ?? 'unknown'} — recorded turns after that, so the loop recovered`,
          ]
        : []),
      ...lifecycle.nextActions.map((item) => `next: ${item.stage} — ${item.command}`),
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
