import fs from 'node:fs'
import path from 'node:path'
import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.js'
import { healthItemId } from './feedback-ids.js'
import { buildFeedback } from './feedback-loop.js'
import { isFixture } from './lifecycle.js'
import { isExplicitCorrection, projectOf } from './observations.js'
import { assertDays } from './days.js'
import { layout, listSkills, readSkill, readUsage, skillDir } from './store.js'
import { readJsonl } from './util.js'
import type { LedgerRecordInput } from './ledger.js'
import type { ObservationRow } from './observations.js'
import type { StoreLayoutPaths, StoreScopeOptions } from './store-lock.js'
import type { UsageRecord } from './store-memory.js'
import type { CliFlags } from './types.js'

const day = 86400000
const time = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN
const iso = (ms: number) => new Date(ms).toISOString()
const known = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && value !== 'unknown'

interface HealthOptions {
  days?: number
  now?: number
  home?: string
}

interface HealthSummaryOptions extends HealthOptions {
  limit?: number
}

interface HealthQueueRow extends ObservationRow {
  ts?: unknown
  scope?: unknown
  artifacts?: unknown
}

interface SkillItem {
  name: string
  since: number
  last: number
  sessions: number
  failed: number
  corrected: number
  flagged: number
}

interface HostGroup {
  source: string | null
  tool: string
  root: string
  reads: Map<string, number>
  latest: number
  s1: number
  s2: number
}

interface SkillRow {
  name: string
  sessions: number
  flaggedSessions: number
  failedSessions: number
  failureRate: number | null
  correctedSessions: number
  correctionRate: number | null
  lastReadAt: string | null
  status: string
  priority: string
  reasons: string[]
}

interface HealthReportSkill extends SkillRow {
  itemId: string
  review: { action: string; command: string; trace: string }
  [key: string]: unknown
}

interface EffectivenessPenalty {
  factor: number
  effectiveness: string
  sessions: number
  flaggedSessions: number
  flaggedRate: number
}

interface HealthReport {
  scope: string
  window: { days: number; start: string; end: string }
  skills: HealthReportSkill[]
  excluded: number
  warnings: string[]
  feedback: ReturnType<typeof buildFeedback>
  note: string
}

function inventory(scope: string, cwd: string, paths: StoreLayoutPaths, warnings: Set<string>, now: number, home: string | undefined): Map<string, SkillItem> {
  const storeOpts: StoreScopeOptions = home ? { cwd, home } : { cwd }
  const writes = new Map<string, LedgerRecordInput>()
  const skills = new Map<string, SkillItem>()
  try {
    for (const row of readJsonl<LedgerRecordInput>(paths.ledger)) {
      if (row?.scope === scope && ['skill:write', 'skill:removed'].includes(row.event as string)) writes.set(row.skill as string, row)
    }
  } catch {
    warnings.add('Unreadable skill history. Name-based observations may span versions.')
  }
  let names: string[]
  try {
    names = listSkills(scope, storeOpts)
  } catch {
    warnings.add('Unreadable skill directory. The inventory is incomplete.')
    return skills
  }
  for (const name of names) {
    if (name === MEMORY_SKILL || name === INDEX_SKILL) continue
    try {
      const file = path.join(skillDir(scope, name, storeOpts), 'SKILL.md')
      if (unusableSkill(file)) {
        warnings.add('Skipped invalid or unreadable skills.')
        continue
      }
      // 最新写入与当前正文不符时，不能把旧版的会话算给当前版本。
      const write = writes.get(name)
      let since = -Infinity
      if (write) {
        since = time(write.ts)
        if (!(since <= now) || write.after !== readSkill(scope, name, storeOpts)?.hash.slice(0, 12)) {
          since = Infinity
          warnings.add('Unverified current skill version. Its sessions were excluded.')
        }
      }
      skills.set(name, { name, since, last: -Infinity, sessions: 0, failed: 0, corrected: 0, flagged: 0 })
    } catch {
      warnings.add('Skipped invalid or unreadable skills.')
    }
  }
  return skills
}

function observe(scope: string, cwd: string, paths: StoreLayoutPaths, skills: Map<string, SkillItem>, start: number, now: number, warnings: Set<string>, home: string | undefined): { excluded: number; incomplete: boolean } {
  const project = scope === 'project' ? path.dirname(paths.root) : null
  const groups = new Map<string, HostGroup>()
  const byId = new Map<string, HostGroup | null>()
  let excluded = 0
  let incomplete = false
  function host(row: HealthQueueRow): void {
    const ts = time(row?.ts)
    const root = row && projectOf(row, project)
    if (!root || !(ts <= now) || isFixture(row) || (row.scope != null && row.scope !== scope) ||
        typeof row.source !== 'string' || !['plugin', 'native-hook'].includes(row.source) ||
        !known(row.session) || !known(row.tool) || !Array.isArray(row.signals)) {
      excluded++
      return
    }
    const key = JSON.stringify([root, row.tool, row.session])
    if (!groups.has(key)) {
      const group: HostGroup = { source: row.source, tool: row.tool, root, reads: new Map(), latest: -Infinity, s1: -Infinity, s2: -Infinity }
      groups.set(key, group)
      // usage 只存会话 ID。出现多个候选时保留歧义，不按顺序选一个。
      byId.set(row.session, byId.has(row.session) ? null : group)
    }
    const group = groups.get(key)!
    if (group.source !== row.source) {
      group.source = null
      warnings.add('Conflicting host sources for the same session were excluded.')
      excluded++
      return
    }
    group.latest = Math.max(group.latest, ts)
    const artifacts = row.artifacts as { skills_used?: unknown } | null | undefined
    if (Array.isArray(artifacts?.skills_used)) {
      for (const name of artifacts.skills_used) {
        if (skills.has(name)) group.reads.set(name, Math.max(group.reads.get(name) ?? -Infinity, ts))
      }
    }
    for (const signal of row.signals) {
      if (signal?.type === 'S1') group.s1 = Math.max(group.s1, ts)
      if (isExplicitCorrection(signal)) group.s2 = Math.max(group.s2, ts)
    }
  }
  // 逐文件读取，保留窗口外最后一次读取，也能逐行排除缺字段或 null 的旧记录。
  try {
    for (const file of fs.readdirSync(paths.queue)) {
      if (!file.endsWith('.jsonl')) continue
      try {
        for (const row of readJsonl<HealthQueueRow>(path.join(paths.queue, file))) host(row)
      } catch {
        incomplete = true
        warnings.add('Unreadable queue data. Session counts may be incomplete.')
      }
    }
  } catch {
    incomplete = true
    warnings.add('Missing or unreadable host queue.')
  }
  const onError = () => {
    incomplete = true
    warnings.add('Unreadable usage data. Recorded reads may be incomplete.')
  }
  for (const row of readUsage(scope, home ? { cwd, home, onError } : { cwd, onError }) as UsageRecord[]) {
    if (row?.kind !== 'skill' || !skills.has(row.name)) continue
    const ts = time(row.ts)
    if (row.scope !== scope || !known(row.session) || !(ts <= now) || isFixture(row)) {
      excluded++
      continue
    }
    const skill = skills.get(row.name)!
    if (ts < skill.since) continue
    skill.last = Math.max(skill.last, ts)
    if (ts < start) continue
    const group = byId.get(row.session)
    if (!group?.source || group.latest < Math.max(start, skill.since) ||
        (row.tool != null && row.tool !== group.tool) || (row.source != null && row.source !== group.source) ||
        (row.project != null && projectOf(row, project) !== group.root)) {
      warnings.add('Some reads lacked a unique matching host session. They only inform the last recorded read.')
      excluded++
      continue
    }
    group.reads.set(row.name, Math.max(group.reads.get(row.name) ?? -Infinity, ts))
  }
  for (const group of groups.values()) {
    if (!group.source) continue
    for (const [name, ts] of group.reads) {
      const skill = skills.get(name)!
      if (ts < skill.since) continue
      skill.last = Math.max(skill.last, ts)
      if (ts < start) continue
      const from = Math.max(start, skill.since)
      skill.sessions++
      if (group.s1 >= from) skill.failed++
      if (group.s2 >= from) skill.corrected++
      if (Math.max(group.s1, group.s2) >= from) skill.flagged++
    }
  }
  return { excluded, incomplete }
}

function summarize({ name, sessions, failed, corrected, flagged, last, since }: SkillItem, start: number, now: number, incomplete: boolean): SkillRow {
  const rate = (n: number) => sessions ? Number((n / sessions).toFixed(4)) : null
  const lastReadAt = Number.isFinite(last) ? iso(last) : null
  let status = 'observed'
  let priority = 'monitor'
  const reasons: string[] = []
  if (!sessions) {
    priority = 'check-coverage'
    status = 'insufficient-data'
    if (since === Infinity) reasons.push('Verify the current version before reviewing signals.')
    else if (incomplete) reasons.push('Incomplete read history. Check access and retention before reviewing this skill.')
    else if (!lastReadAt) reasons.push('No retained read evidence. Check skill capture and retention.')
    else if (last >= start) reasons.push('Recorded read without a matching host session. Check session capture.')
    else {
      status = now - last >= 30 * day ? 'stale' : 'outside-window'
      reasons.push(status === 'stale' ? 'No recorded read for at least 30 days. Check capture and discoverability.' : 'Last recorded read predates this window.')
    }
  } else if (flagged >= 2) {
    priority = 'review'
    reasons.push(`S1 or explicit S2 in ${flagged} distinct sessions. Review the tasks and reproduce recurring issues before editing.`)
  } else reasons.push('Fewer than two sessions with S1 or explicit S2. Collect more observations before editing.')
  return { name, sessions, flaggedSessions: flagged, failedSessions: failed, failureRate: rate(failed), correctedSessions: corrected,
    correctionRate: rate(corrected), lastReadAt, status, priority, reasons }
}

/**
 * N-011: Negative-feedback effectiveness penalties for recall ranking.
 * Skills that are read in >= 2 sessions and still suffer S1/explicit-S2 in
 * >= 50% of those sessions are demoted (`factor < 1`) instead of boosted.
 */
export function effectivenessPenalties(scope: string, cwd: string, { days = 30, now = Date.now(), home }: HealthOptions = {}): Map<string, EffectivenessPenalty> {
  if (!['project', 'user'].includes(scope)) return new Map()
  const penalties = new Map<string, EffectivenessPenalty>()
  try {
    const paths = layout(scope, home ? { cwd, home } : { cwd })
    if (!fs.existsSync(paths.usage) && !fs.existsSync(paths.queue)) return penalties
    const report = buildHealth(scope, cwd, { days, now, home })
    for (const s of report.skills) {
      if (s.sessions >= 2 && s.flaggedSessions >= 2) {
        const flaggedRate = Number((s.flaggedSessions / s.sessions).toFixed(4))
        if (flaggedRate >= 0.5) {
          penalties.set(s.name, {
            factor: flaggedRate >= 0.75 ? 0.6 : 0.75,
            effectiveness: 'ineffective',
            sessions: s.sessions,
            flaggedSessions: s.flaggedSessions,
            flaggedRate,
          })
        }
      }
    }
  } catch {
    /* read-only best effort: never break recall if health logs are unreadable */
  }
  return penalties
}

export function buildHealth(scope: string, cwd: string, { days = 30, now = Date.now(), home }: HealthOptions = {}): HealthReport {
  const start = now - days * day
  const window = { days, start: iso(start), end: iso(now) }
  const paths = layout(scope, home ? { cwd, home } : { cwd })
  const warnings = new Set<string>()
  const config = loadConfig(cwd, home)
  const retention = Math.min(config.QUEUE_RETENTION_DAYS as number, config.USAGE_RETENTION_DAYS as number)
  if (days > retention) warnings.add('Window exceeds queue or usage retention.')
  const items = inventory(scope, cwd, paths, warnings, now, home)
  const { excluded, incomplete } = observe(scope, cwd, paths, items, start, now, warnings, home)
  const skills: HealthReportSkill[] = [...items.values()].map((item) => {
    const row = summarize(item, start, now, incomplete || retention < Math.max(days, 30))
    return {
      ...row,
      itemId: healthItemId(scope, item.name),
      review: {
        action: 'improve',
        command: `nebis improve --skill ${item.name} --draft --scope ${scope}`,
        trace: `nebis trace ${item.name} --scope ${scope}`,
      },
    }
  })
  skills.sort((a, b) => Number(b.priority === 'review') - Number(a.priority === 'review') || a.name.localeCompare(b.name))
  const feedback = buildFeedback(scope, cwd, { days, now, home, skills })
  const note = 'Same-session associations only. Signals do not establish causation. Retained reads may span versions without write history. Missing reads do not prove non-use.'
  return { scope, window, skills, excluded, warnings: [...warnings], feedback, note }
}

/**
 * Pure data summary reused by `nebis ui`. Lists skills that need attention
 * (high-risk review or insufficient/stale read evidence) with a next command.
 */
export function healthSummary(scope: string, cwd: string, { days = 30, now = Date.now(), limit = 20, home }: HealthSummaryOptions = {}) {
  const report = buildHealth(scope, cwd, { days, now, home })
  const attention = report.skills.filter((skill) =>
    skill.priority === 'review' || ['insufficient-data', 'stale', 'check-coverage'].includes(skill.status))
  const issues = attention.slice(0, limit).map((skill) => ({
    name: skill.name,
    priority: skill.priority,
    status: skill.status,
    sessions: skill.sessions,
    failedSessions: skill.failedSessions,
    correctedSessions: skill.correctedSessions,
    failureRate: skill.failureRate,
    correctionRate: skill.correctionRate,
    lastReadAt: skill.lastReadAt,
    reasons: skill.reasons,
    command: `nebis asset improve ${skill.name}`,
    itemId: skill.itemId,
    review: skill.review,
  }))
  return {
    scope: report.scope,
    window: report.window,
    days: report.window.days,
    totalSkills: report.skills.length,
    issueCount: attention.length,
    issues,
    warnings: report.warnings,
    note: report.note,
  }
}

export function cmdHealth(flags: CliFlags, args: string[], cwd: string): void {
  if (args.length || flags.write || flags.rollback) die('health is read-only and takes no positional arguments', 2)
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('health --scope must be project or user', 2)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'health')
  const scope = resolvedScope(flags, cwd)
  const report = buildHealth(scope, cwd, { days })
  const { skills, excluded, warnings, feedback, note } = report
  const lines = [`Skill health (${scope}, last ${days}d) · ${excluded} excluded`]
  const rate = (n: number | null) => n === null ? 'n/a' : `${Number((n * 100).toFixed(2))}%`
  for (const s of skills) {
    lines.push(`${s.priority}  ${s.name}  ${s.sessions} sessions  S1 ${s.failedSessions} (${rate(s.failureRate)})  explicit S2 ${s.correctedSessions} (${rate(s.correctionRate)})`,
      `  ${s.status} · last recorded read ${s.lastReadAt ?? 'n/a'} · ${s.reasons.join(' ')}`)
  }
  if (!skills.length) lines.push('No eligible skills found.')
  lines.push(`Feedback items: adoption ${feedback.counts.adoption}, rejection ${feedback.counts.rejection}, correction ${feedback.counts.correction}, failure ${feedback.counts.failure}`)
  for (const item of [...feedback.items].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open')).slice(0, 5)) {
    lines.push(`  ${item.status} ${item.kind} ${item.itemId} · ${item.review.command}`)
  }
  for (const warning of feedback.warnings) lines.push(`Feedback warning · ${warning}`)
  out(report, flags.json, [...lines, ...warnings, note].join('\n'))
}
