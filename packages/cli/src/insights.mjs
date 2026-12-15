import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL } from './adapters.mjs'
import { die, out, resolvedScope } from './cli-core.mjs'
import { buildConflicts } from './conflicts.mjs'
import { buildEffects } from './exposure.mjs'
import { buildGaps } from './gaps.mjs'
import { buildHealth } from './health.mjs'
import { buildImprove } from './improve.mjs'
import { buildDashboard } from './dashboard.mjs'
import { actions, draftZh, reasonZh, renderInsightsHtml, saveInsightsHtml, statuses } from './insights-html.mjs'
import { resolveLocale } from './locale.mjs'
import { compareImpact, loadImpactInput } from './impact.mjs'
import { tokenSensitivity } from './savings.mjs'
import { buildOutcomes } from './outcomes.mjs'
import { buildRecurrence, readRecurrenceSnapshot } from './recurrence.mjs'
import { assertDays } from './report.mjs'
import { isFixture } from './lifecycle.mjs'
import { oneLine } from './text.mjs'
import { sha256 } from './util.mjs'
import { PROPOSAL_ID } from './validate.mjs'

const hosts = new Set([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map(({ id }) => id))

// 每条建议都是观察事实加下一步动作，不把相关性写成结论。
function suggestions({ gaps, health, effects, outcomes, recurrence, impact, warnings, conflicts }) {
  const items = conflicts.items.slice(0, 3).map(({ key, reason, sources }) => ({
    kind: 'conflict', id: key, action: 'review-conflict', why: `${reason} in ${sources.length} sources. Check their scope and applicability.`,
    evidence: { sources },
  }))
  for (const group of gaps.groups.slice(0, 3)) {
    const action = group.next === 'review' ? 'review-proposal' : group.next === 'recurrence' ? 'check-recurrence' : 'investigate'
    items.push({
      kind: 'gap', id: group.hash, action,
      why: `${group.sessions} distinct sessions shared ${group.tool}/${group.signal}; ${group.proposals.length} related proposal(s).`,
      evidence: { sessions: group.sessions, firstSeen: group.firstSeen, proposals: group.proposals.map((p) => p.id) },
    })
  }
  for (const skill of health.skills.filter((row) => row.priority === 'review').slice(0, 3)) {
    items.push({
      kind: 'skill', id: skill.name, action: 'review-skill',
      why: `S1 or explicit S2 in ${skill.flaggedSessions} of ${skill.sessions} associated sessions.`,
      evidence: { sessions: skill.sessions, flagged: skill.flaggedSessions, failed: skill.failedSessions, corrected: skill.correctedSessions },
    })
  }
  for (const row of effects.items) {
    const [kind, name] = row.knowledgeId.split('@')[0].split(':')
    // 记忆在注入时整段可见，没有单独打开动作；只对技能要求真实读取。
    if (kind === 'skill' && row.sessions >= 2 && row.readSessions === 0) {
      items.push({ kind: 'recall', id: row.knowledgeId, action: 'check-recall', why: `Injected ${row.exposures} times with no matched read on record.`, evidence: { bytes: row.bytes, sessions: row.sessions } })
    } else if (row.postReadSessions > 0) {
      const rate = row.postReadFlaggedSessions / row.postReadSessions
      if (rate >= 0.5) items.push({ kind: 'recall', id: row.knowledgeId, action: 'review-knowledge', why: `Read in ${row.readSessions} session(s); later S1 or explicit S2 in ${row.postReadFlaggedSessions} of ${row.postReadSessions} sessions observed after reading.`, evidence: { name, flagged: row.postReadFlaggedSessions, sessions: row.postReadSessions } })
    }
  }
  for (const tool of outcomes.tools) {
    const { previous, current } = tool
    if (previous.correctionRate === null || current.correctionRate === null || current.sessions < 3) continue
    if (current.correctionRate > previous.correctionRate) items.push({ kind: 'trend', id: tool.tool, action: 'investigate', why: `Explicit correction rate rose from ${previous.correctedSessions}/${previous.sessions} to ${current.correctedSessions}/${current.sessions}.`, evidence: { previous: previous.correctionRate, current: current.correctionRate } })
  }
  for (const row of recurrence) {
    if (row.status !== 'observed') continue
    items.push({ kind: 'recurrence', id: row.proposalId, action: 'check-recurrence', why: `Same reference recurred in ${row.after.matchedSessions} of ${row.after.sessions} new sessions.`, evidence: { matched: row.after.matchedSessions, sessions: row.after.sessions } })
  }
  if (impact?.source === 'example') {
    items.push({ kind: 'impact', id: 'example', action: 'replace-example', why: 'Use measured task pairs before judging cost or quality.', evidence: {} })
  } else if (impact) {
    const evidence = {
      netSaved: impact.tokens.netSaved, pairs: impact.pairs,
      bothPassedTasks: impact.breakdown?.overall.bothPassedTasks ?? impact.quality.bothPassed,
    }
    const suggest = (action, why) => items.push({ kind: 'impact', id: 'real', action, why, evidence })
    if (impact.quality.regressed) suggest('review-quality', `${impact.quality.regressed} previously passing pair(s) regressed.`)
    if (evidence.bothPassedTasks < 3) suggest('collect-more-data', `Only ${evidence.bothPassedTasks} distinct task(s) passed in both arms. No reliable trend yet.`)
    if (evidence.netSaved < 0) suggest('review-cost', `Comparable pairs used ${-evidence.netSaved} more tokens after overhead.`)
    if (impact.status === 'observed' && evidence.netSaved > 0) {
      const { dominated, withoutBestNet } = impact.sensitivity
      if (dominated || (withoutBestNet !== null && withoutBestNet <= 0)) {
        evidence.withoutBestNet = withoutBestNet
        suggest('review-sensitivity', `Without the largest positive task, equal-weighted net savings are ${withoutBestNet} tokens. Check more independent tasks.`)
      } else suggest('keep-monitoring', `Comparable pairs saved ${evidence.netSaved} tokens after overhead.`)
    }
    const hard = impact.breakdown?.byDifficulty.hard
    if (hard?.quality.bothFailed) {
      items.push({ kind: 'impact', id: 'hard', action: 'check-acceptance',
        why: `${hard.quality.bothFailed} of ${hard.pairs} hard pairs failed in both arms. Check failure details and acceptance criteria.`,
        evidence: { pairs: hard.pairs, bothFailed: hard.quality.bothFailed } })
    }
  }
  for (const warning of warnings) items.push({ kind: 'coverage', id: 'coverage', action: 'check-coverage', why: warning, evidence: {} })
  const order = ['review-quality', 'review-conflict', 'check-acceptance', 'check-recurrence', 'review-proposal', 'investigate', 'review-skill', 'review-cost', 'review-sensitivity', 'review-knowledge', 'check-recall', 'replace-example', 'collect-more-data', 'check-coverage', 'keep-monitoring']
  return items.sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action))
}

export function buildInsights(scope, cwd, { days = 30, now = Date.now(), impactFile = null, projects, pricesFile, comparison = null, includeDashboard = true } = {}) {
  const dashboard = includeDashboard && buildDashboard(scope, cwd, { days, now, projects, pricesFile })
  const warnings = new Set()
  const conflicts = buildConflicts(scope, cwd)
  const gaps = buildGaps(scope, cwd, { days, limit: 10, now })
  const health = buildHealth(scope, cwd, { days, now })
  const improvements = buildImprove(scope, cwd, { days, now })
  const snapshot = readRecurrenceSnapshot(scope, cwd)
  const effects = buildEffects(scope, cwd, { days, now, rows: snapshot.rows })
  const outcomes = buildOutcomes(scope, cwd, { days, now })
  for (const row of [...gaps.groups, ...outcomes.tools]) {
    if (!hosts.has(row.tool)) row.tool = `custom-${sha256(row.tool).slice(0, 24)}`
  }
  for (const report of [conflicts, gaps, health, effects, outcomes]) {
    for (const warning of report.warnings ?? []) warnings.add(warning.startsWith('Skipped unreadable queue:') ? 'Incomplete host queue.' : warning)
  }
  // 只为最近至多三个提案复查复发，避免一次诊断把全部历史读一遍。
  if (snapshot.history.incomplete) warnings.add('Incomplete proposal history.')
  if (snapshot.queueIncomplete) warnings.add('Incomplete host queue.')
  const recent = [...snapshot.history.merged]
    .filter((p) => PROPOSAL_ID.test(p.id) && !isFixture(p) && Number.isFinite(Date.parse(p.appliedAt)))
    .sort((a, b) => Date.parse(b.appliedAt) - Date.parse(a.appliedAt))
    .slice(0, 3)
  const recurrence = []
  for (const proposal of recent) {
    try {
      recurrence.push(buildRecurrence(scope, cwd, proposal.id, { days: 7, now, ...snapshot }))
    } catch {
      warnings.add(`recurrence ${proposal.id}: could not verify local evidence.`)
    }
  }
  let impact = comparison
  if (impactFile) {
    try {
      const data = loadImpactInput(cwd, impactFile)
      impact = { ...compareImpact(data), sensitivity: tokenSensitivity(data) }
    } catch {
      warnings.add('impact: could not read or validate the paired input.')
    }
  }
  const coverage = outcomes.excluded ? [`${outcomes.excluded} record(s) were not usable for trends`] : []
  if (!outcomes.tools.some((tool) => tool.current.sessions)) coverage.push('No observed sessions in the current window.')
  if (health.skills.some((s) => s.priority === 'check-coverage')) coverage.push('Some skills lack recent matched reads. Check capture before retiring them.')
  const list = suggestions({ conflicts, gaps, health, effects, outcomes, recurrence, impact, warnings: [...warnings, ...coverage] })
  const report = {
    scope,
    dashboard,
    window: { days, start: new Date(now - days * 86400000).toISOString(), end: new Date(now).toISOString() },
    counts: {
      conflicts: conflicts.total, gaps: gaps.total, skills: health.skills.length, reviewSkills: health.skills.filter((s) => s.priority === 'review').length,
      knowledge: effects.items.length, recurrence: recurrence.length, suggestions: list.length,
    },
    suggestions: list,
    improvements: improvements.suggestions.slice(0, 3),
    gaps: { total: gaps.total, groups: gaps.groups.slice(0, 3) },
    health: health.skills.filter((s) => s.priority === 'review').slice(0, 3),
    effects: { fixedBytes: effects.fixedBytes, items: effects.items.slice(0, 5) },
    outcomes: { window: outcomes.window, tools: outcomes.tools },
    recurrence: recurrence.map((r) => ({ proposalId: r.proposalId, status: r.status, after: r.after, before: r.before, window: r.window, warnings: r.warnings })),
    impact: impact ? {
      source: impact.source, status: impact.status, pairs: impact.pairs, quality: impact.quality,
      tokens: impact.tokens, sensitivity: impact.sensitivity, corrections: impact.corrections, humanMinutes: impact.humanMinutes,
      allRuns: impact.breakdown?.overall.allRuns ?? null, warnings: impact.warnings,
      transfer: impact.breakdown?.transfer ?? null,
      knowledge: impact.breakdown?.byKnowledge.single ?? [],
    } : null,
    coverage,
    warnings: [...warnings],
    note: 'Read-only observations across local stores. Signals are associations, not causality. Missing data is reported rather than treated as zero.',
  }
  return report
}

export function cmdInsights(flags, args, cwd) {
  if (args.length || (flags.write && !flags.html) || flags.rollback || (flags.html && flags.json && !flags.write)) {
    die('insights accepts --html for stdout, or --html --write [--json] for a saved report', 2)
  }
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'insights')
  const report = buildInsights(scope, cwd, { days, impactFile: flags.impact ?? null, projects: flags.projects, pricesFile: flags.prices })
  const locale = resolveLocale(flags.locale)
  const zh = locale === 'zh'
  if (flags.html) {
    if (flags.impact !== undefined && !report.impact) die('Cannot render the requested paired input. Check the local file.', 2)
    if (!flags.write) return process.stdout.write(renderInsightsHtml(report, locale) + '\n')
    const written = saveInsightsHtml(report, locale, cwd)
    return out({ ...report, written }, flags.json, zh ? `已保存 ${oneLine(written.path)}（${written.bytes} 字节）` : `Saved ${oneLine(written.path)} (${written.bytes} bytes)`)
  }
  if (flags.json) return out(report, true)
  const { projects, rows, excluded, warnings } = report.dashboard
  const lines = [zh ? `使用洞察（${scope === 'project' ? '项目库' : '个人库'}，最近 ${days} 天）· ${report.counts.suggestions} 条建议` : `Insights (${scope}, last ${days}d) · ${report.counts.suggestions} suggestion(s)`,
    zh ? `任务表 · ${projects.length} 个项目 · ${rows.length} 个任务 · 排除 ${excluded} 条记录` : `Task table · ${projects.length} projects · ${rows.length} tasks · ${excluded} records excluded`]
  if (warnings.length) lines.push(zh ? '部分任务记录不完整或无法归因。' : 'Some task records are incomplete or ambiguous.')
  if (report.impact) {
    const { quality, pairs, tokens, humanMinutes, corrections, source, status } = report.impact
    if (zh) lines.push(`${source === 'example' ? '示例数据' : '实测数据'} ${statuses[status] ?? status} · 验收通过 ${quality.baselinePassed}/${pairs} → ${quality.candidatePassed}/${pairs} · 双通过 ${quality.bothPassed}`,
      `仅可比任务对 · 净节省 Token ${tokens.netSaved ?? '未知'} · 节省人工分钟 ${humanMinutes.netSaved ?? '未知'} · 减少纠正 ${corrections.reduction ?? '未知'}`)
    else lines.push(`${source} ${status} · passed ${quality.baselinePassed}/${pairs} → ${quality.candidatePassed}/${pairs} · both ${quality.bothPassed}`,
      `Comparable pairs only · net tokens saved ${tokens.netSaved ?? 'n/a'} · minutes saved ${humanMinutes.netSaved ?? 'n/a'} · corrections reduced ${corrections.reduction ?? 'n/a'}`)
  }
  if (report.impact?.allRuns) {
    const { baseline, candidate } = report.impact.allRuns.tokens
    lines.push(zh ? `全部尝试 · Token ${baseline} → ${candidate}，另计维护开销 ${report.impact.tokens.overhead}` : `All attempts · tokens ${baseline} → ${candidate} plus ${report.impact.tokens.overhead} maintenance`)
  }
  for (const draft of report.improvements) lines.push(zh ? `改进 ${draft.skill}（${draft.sessions} 个会话） ${draftZh(draft)}` : `improve  ${draft.skill} (${draft.sessions} sessions)  ${oneLine(draft.draft)}`)
  for (const item of report.suggestions) lines.push(zh ? oneLine(`${actions[item.action]} ${item.kind === 'coverage' ? '' : item.id} ${reasonZh(item)}`) : `${item.action}  ${oneLine(item.kind)}:${oneLine(item.id)}  ${oneLine(item.why)}`)
  if (!report.suggestions.length) lines.push(zh ? '现有证据中没有待复查项。' : 'Nothing outstanding from the retained evidence.')
  lines.push(zh ? '只读本地记录。信号关联无法证明因果，缺失数据不按零计算。' : report.note)
  out(report, false, lines.join('\n'))
}
