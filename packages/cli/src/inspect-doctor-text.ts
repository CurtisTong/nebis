/**
 * English terminal text renderer for `nebis doctor`.
 */
import { verificationBadge } from './adapters.js'
import { VERSION } from './cli-core.js'
import { KERNEL_PATH_ADVICE } from './inspect-shared.js'
import type { DoctorTextEnInput } from './inspect-shared.js'
import { renderDiagnosisLines } from './doctor-diagnosis.js'
import { renderObservabilityLines } from './observability.js'
import { renderSkillTrustLines } from './skill-trust.js'
import { batchAge } from './store.js'
import { oneLine } from './util.js'

interface HostPropagationEntry {
  host?: string
  scope?: string
  status?: string
  revokedLinks?: string[]
  revokedCopies?: Array<{ skill?: string; managed?: boolean }>
  pendingCleanups?: Array<{ skill?: string }>
}

interface StaleExportsLike {
  revokedLinks?: Array<Record<string, unknown>>
  revokedPacks?: Array<Record<string, unknown>>
  revokedCopies?: Array<Record<string, unknown>>
  pendingCleanups?: Array<Record<string, unknown>>
  unmonitoredPacks?: Array<Record<string, unknown>>
  hostPropagation?: HostPropagationEntry[]
  warnings?: Array<Record<string, unknown>>
  hostCacheWarning?: string | null
  revocationUpdatedAt?: string | null
  revocationState?: string | null
}

/** Text lines for `staleExports`; shared by English and Chinese doctor views. */
export function renderStaleExportsLines(staleExports: Record<string, unknown> | null | undefined, { zh = false }: { zh?: boolean } = {}): string[] {
  if (!staleExports) return []
  const stale = staleExports as StaleExportsLike
  const links = stale.revokedLinks ?? []
  const packs = stale.revokedPacks ?? []
  const copies = stale.revokedCopies ?? []
  const pending = stale.pendingCleanups ?? []
  const unmonitored = stale.unmonitoredPacks ?? []
  const warnings = stale.warnings ?? []
  const lines: string[] = []
  if (stale.revocationState && stale.revocationState !== 'none' && stale.revocationState !== 'current') {
    lines.push(
      zh
        ? `revocation state: ${stale.revocationState}; revocationUpdatedAt=${stale.revocationUpdatedAt ?? 'unknown'}`
        : `revocation state: ${stale.revocationState}; revocationUpdatedAt=${stale.revocationUpdatedAt ?? 'unknown'}`,
    )
  } else if (stale.revocationState === 'current' && stale.revocationUpdatedAt) {
    lines.push(`revocationUpdatedAt: ${stale.revocationUpdatedAt}`)
  }
  if (links.length > 0) {
    lines.push(
      zh
        ? 'WARNING — 宿主符号链接指向已撤销的团队技能（运行 `nebis export --write` 清理并 reload 宿主）:'
        : 'WARNING — live host symlink points to a revoked team skill (run `nebis export --write` and reload host):',
      ...links.map((item) =>
        `  ${oneLine(item.skill ?? '?')}  ${oneLine(item.dest ?? '?')}` +
        (item.scope ? `  [${oneLine(item.scope)}]` : ''),
      ),
      '',
    )
  }
  if (packs.length > 0) {
    lines.push(
      zh
        ? 'WARNING — 已导出的 pack 包含已撤销技能（重新 export --pack 并重新上传）:'
        : 'WARNING — previously exported pack includes a revoked skill (re-run `nebis export --pack <id> --write` and re-upload):',
      ...packs.map((item) =>
        `  ${oneLine(item.pack ?? '?')}  ${oneLine(item.skill ?? '?')}  ${oneLine(item.zipFile ?? item.manifestPath ?? '?')}` +
        (item.cleanupFailed ? `  [cleanup-failed${item.error ? `: ${oneLine(item.error)}` : ''}]` : ''),
      ),
      '',
    )
  }
  if (copies.length > 0) {
    lines.push(
      zh
        ? 'WARNING — 宿主目录存在已撤销技能的副本（受管副本会被 export 清理；未受管副本只报告不删除）:'
        : 'WARNING — host directory contains copies of a revoked team skill (managed copies are removed by export; unmanaged copies are only reported):',
      ...copies.map((item) =>
        `  ${oneLine(item.skill ?? '?')}  ${oneLine(item.dest ?? '?')}  ${item.managed ? 'managed' : 'host-copy-unmanaged'}`,
      ),
      '',
    )
  }
  if (pending.length > 0) {
    lines.push(
      zh ? 'WARNING — 历史清理失败记录（ledger）:' : 'WARNING — recorded host/pack cleanup failures (ledger):',
      ...pending.map((item) =>
        `  ${oneLine(item.event ?? 'cleanup-failed')}  ${oneLine(item.skill ?? item.target ?? '?')}  ${oneLine(item.reason ?? '')}  [${oneLine(item.code ?? '')}]`,
      ),
      '',
    )
  }
  if (unmonitored.length > 0) {
    lines.push(
      zh ? 'WARNING — 自定义 --out 的 pack 位置未被监控:' : 'WARNING — out-of-store pack location is not monitored:',
      ...unmonitored.map((item) => `  ${oneLine(item.pack ?? '?')}  ${oneLine(item.outDir ?? '?')}  ${oneLine(item.warning ?? '')}`),
      '',
    )
  }
  const activeHosts = (stale.hostPropagation ?? []).filter(
    (entry) => entry && entry.status && entry.status !== 'not-exported' && entry.status !== 'clean',
  )
  if (activeHosts.length > 0) {
    lines.push(
      zh ? '宿主撤销传播状态:' : 'host revocation propagation:',
      ...activeHosts.map((entry) => {
        const affected = [
          ...(entry.revokedLinks ?? []),
          ...(entry.revokedCopies ?? []).map((c) => c.skill ?? '?'),
          ...(entry.pendingCleanups ?? []).map((c) => c.skill ?? '?'),
        ].filter(Boolean)
        const suffix = affected.length > 0 ? ` (${[...new Set(affected)].join(', ')})` : ''
        return `  ${oneLine(entry.host ?? '?')} [${oneLine(entry.scope ?? '?')}]: ${oneLine(entry.status ?? '?')}${suffix}`
      }),
      '',
    )
  }
  for (const warning of warnings) {
    lines.push(`WARNING — [${oneLine(warning.code ?? 'revocation-warning')}] ${oneLine(warning.detail ?? '')}`)
  }
  if (warnings.length > 0) lines.push('')
  if (stale.hostCacheWarning) {
    lines.push(`WARNING — ${oneLine(stale.hostCacheWarning)}`, '')
  }
  return lines
}

export function doctorTextEn({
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
  staleExports = null,
  diagnostics = [],
  observability = null,
}: DoctorTextEnInput): string {
  const {
    mergeConflicts,
    gitignoreIneffective: gitLeaks,
    ignoreDrift: ignoreDriftEntries,
    expiredClaims,
    scheduledClaims,
    unreadableBatch,
    pendingTransactions,
    mcpConfigInvalid,
    blockedPending,
    vanishedMerges,
    unrollbackable,
    droppedTurns: drops,
    unreadableMemory,
    incompleteLedgers,
    ledgerIntegrity = [],
    duplicateMemoryIds: duplicateIds,
    unusableSkills: badSkills,
    emptyBatches,
    emptyStreak,
    invalidConfigValues: badConfigValues,
    unparsableConfig: brokenConfig,
    unreadableProposals,
    pendingMissingReplay: danglingReplay,
    pendingInOtherScopes: pendingElsewhere,
  } = defects

  return [
    `nebis ${VERSION}  (kernel @nebis/cli)`,
    kernelOnPath
      ? `binary on PATH: ${kernelOnPath}`
      : 'binary on PATH: NOT FOUND — every hook below would fail silently',
    `adapters: ${
      rows.length - pluginMissing.length
    }/${rows.length} available` +
      (pluginMissing.length > 0 ? ` (${pluginMissing.map((r) => r.id).join(', ')} not installed)` : ''),
    ...(team.configured
      ? [
          `team: ${
            team.usable
              ? `${oneLine(team.manifest!.name)}${team.manifest!.version ? ` ${oneLine(team.manifest!.version)}` : ''} — ${team.skills.length} skill(s) from ${oneLine(team.root)}`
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
    ...renderObservabilityLines(observability, { zh: false }),
    '',
    'adapter            support     tier  source    pkg version  s r e 2e  status',
    ...rows.map(
      (r) =>
        `${r.label.padEnd(18)} ${String(r.supportLevel ?? 'unverified').padEnd(11)} ${String(r.tier ?? '—').padEnd(5)} ${r.source.padEnd(9)} ${(r.packageVersion ?? '-').padEnd(12)} ${verificationBadge(r.verification)}   ${r.verdict}${r.lastSeen ? `  last=${r.lastSeen}` : ''}`,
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
          ...team.revoked!.map((item) => {
            const time = (typeof item.revokedAt === 'string' && item.revokedAt) || (typeof item.since === 'string' && item.since) || null
            return `  ${oneLine(item.name)}${item.reason ? `  (${oneLine(item.reason)})` : ''}${time ? `  since ${oneLine(time)}` : '  (revocation-time-unknown)'}`
          }),
          '',
        ]
      : []),
    ...((team.deprecated ?? []).length > 0
      ? [
          'note — the team source marks skill(s) deprecated; they still load:',
          ...team.deprecated!.map((item) => `  ${oneLine(item.name)}${item.reason ? `  (${oneLine(item.reason)})` : ''}`),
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
          ...pendingTransactions.flatMap((item) => [
            `  ${item.scope}: ${oneLine(item.detail)}  (${oneLine(item.file)})` +
              (item.errorCode ? `  [${item.errorCode}]` : ''),
            ...(item.advice ? [`    ${item.advice}`] : []),
          ]),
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
    ...(incompleteLedgers.length > 0
      ? [
          'WARNING — ledger.jsonl ends with an incomplete line; writes are blocked until it is repaired:',
          ...incompleteLedgers.map(
            (item) =>
              `  ${item.scope}: ${oneLine(item.file)}  (${item.tailBytes} byte(s) at offset ${item.tailStart})` +
              (item.errorCode ? `  [${item.errorCode}]` : ''),
          ),
          '  run `nebis doctor --repair-ledger --write` to preserve the tail and record the repair',
          '  quarantine archives under .ledger-quarantine/ are retained and never auto-pruned; remove them manually only after audit review',
          '',
        ]
      : []),
    ...(ledgerIntegrity.length > 0
      ? [
          'WARNING — ledger.jsonl hash-chain verification failed; the audit trail may have been altered:',
          ...ledgerIntegrity.map(
            (item) =>
              `  ${item.scope}: ${oneLine(item.file)}  [${item.errorCode}] ${oneLine(item.detail)}`,
          ),
          `  ${ledgerIntegrity[0].advice}`,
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
          ...badSkills.map((item) => `  ${item.scope}/${item.name}  ${item.detail}`),
          '',
        ]
      : []),
    ...(emptyBatches.length > 0
      ? [
          (emptyStreak > 0
            ? `WARNING — ${emptyBatches.length} reflection batch(es) closed without a proposal, the last ${emptyStreak} of them consecutively:`
            : `note — ${emptyBatches.length} reflection batch(es) closed without a proposal earlier; later batches produced something:`),
          ...emptyBatches
            .slice(-3)
            .map((b) => `  ${b.id}  ${b.records} record(s), closed ${b.closedAt ?? 'unknown'}`),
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
    ...renderStaleExportsLines(staleExports, { zh: false }),
    ...renderDiagnosisLines(diagnostics, 'en'),
    ...rows
      .filter((r) => r.notes.length > 0 || r.status !== 'configured')
      .flatMap((r) => [`${r.label}:`, ...r.notes.map((n) => `  - ${n}`), ...(r.resume ? [`  resume: ${r.resume}`] : [])]),
    ...(skillTrust ? ['', ...renderSkillTrustLines(skillTrust)] : []),
  ].join('\n')
}
