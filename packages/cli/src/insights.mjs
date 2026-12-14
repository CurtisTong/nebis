import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { buildEffects } from './exposure.mjs'
import { buildGaps } from './gaps.mjs'
import { buildHealth } from './health.mjs'
import { analyzeImpact } from './impact.mjs'
import { buildOutcomes } from './outcomes.mjs'
import { buildRecurrence, readRecurrenceSnapshot } from './recurrence.mjs'
import { assertDays } from './report.mjs'
import { isFixture } from './lifecycle.mjs'
import { oneLine } from './text.mjs'
import { PROPOSAL_ID } from './validate.mjs'

// 每条建议都是观察事实加下一步动作，不把相关性写成结论。
function suggestions({ gaps, health, effects, outcomes, recurrence, impact, warnings }) {
  const items = []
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
      why: `S1 or explicit S2 in ${skill.failedSessions + skill.correctedSessions} of ${skill.sessions} associated sessions.`,
      evidence: { sessions: skill.sessions, failed: skill.failedSessions, corrected: skill.correctedSessions },
    })
  }
  for (const row of effects.items) {
    const [kind, name] = row.knowledgeId.split('@')[0].split(':')
    // 记忆在注入时整段可见，没有单独打开动作；只对技能要求真实读取。
    if (kind === 'skill' && row.exposures >= 2 && row.readSessions === 0) {
      items.push({ kind: 'recall', id: row.knowledgeId, action: 'check-recall', why: `Injected ${row.exposures} times but never opened from a matched session.`, evidence: { bytes: row.bytes, sessions: row.sessions } })
    } else if (row.readSessions > 0 && row.observedSessions > 0) {
      const rate = (row.failedSessions + row.correctedSessions) / row.observedSessions
      if (rate >= 0.5) items.push({ kind: 'recall', id: row.knowledgeId, action: 'review-knowledge', why: `Read in ${row.readSessions} session(s); later S1 or explicit S2 in ${row.failedSessions + row.correctedSessions} of ${row.observedSessions}.`, evidence: { name, failed: row.failedSessions, corrected: row.correctedSessions } })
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
  if (impact) {
    const evidence = { netSaved: impact.tokens.netSaved, pairs: impact.pairs, bothPassedTasks: impact.breakdown?.overall?.bothPassedTasks ?? null }
    if (impact.status === 'quality_regression') items.push({ kind: 'impact', id: impact.source, action: 'review-quality', why: `${impact.quality.regressed} previously accepted task(s) now fail.`, evidence })
    else if (impact.tokens.netSaved !== null && impact.tokens.netSaved < 0) items.push({ kind: 'impact', id: impact.source, action: 'review-cost', why: `Paired tasks used ${-impact.tokens.netSaved} more tokens after overhead.`, evidence })
    else if (impact.status === 'insufficient') items.push({ kind: 'impact', id: impact.source, action: 'collect-more-data', why: `Only ${evidence.bothPassedTasks ?? 'unknown'} task(s) passed both runs; the ${impact.tokens.netSaved ?? 0}-token saving is not a trend yet.`, evidence })
    else if (impact.tokens.netSaved !== null && impact.tokens.netSaved > 0) items.push({ kind: 'impact', id: impact.source, action: 'keep-monitoring', why: `Paired tasks saved ${impact.tokens.netSaved} tokens after overhead.`, evidence })
    // 困难任务整组未通过时，先核对验收是否依赖未公开的接口契约，而不是继续增加知识。
    const hard = impact.breakdown?.byDifficulty?.hard
    if (hard && hard.pairs > 0 && hard.bothPassedTasks === 0) items.push({ kind: 'impact', id: 'hard', action: 'check-acceptance', why: `${hard.pairs} hard pair(s) failed in both arms; the checks may depend on undisclosed internal contracts.`, evidence: { pairs: hard.pairs } })
  }
  for (const warning of warnings) items.push({ kind: 'coverage', id: 'coverage', action: 'check-coverage', why: warning, evidence: {} })
  return items
}

export function buildInsights(scope, cwd, { days = 30, now = Date.now(), impactFile = null } = {}) {
  const warnings = new Set()
  const gaps = buildGaps(scope, cwd, { days, limit: 10, now })
  const health = buildHealth(scope, cwd, { days, now })
  const effects = buildEffects(scope, cwd, { days, now })
  const outcomes = buildOutcomes(scope, cwd, { days: Math.min(days, 30), now })
  for (const report of [gaps, health, effects, outcomes]) for (const warning of report.warnings ?? []) warnings.add(String(warning))
  // 只为最近至多三个提案复查复发，避免一次诊断把全部历史读一遍。
  const snapshot = readRecurrenceSnapshot(scope, cwd)
  const recent = [...snapshot.history.merged]
    .filter((p) => PROPOSAL_ID.test(p.id) && !isFixture(p) && Number.isFinite(Date.parse(p.appliedAt)))
    .sort((a, b) => Date.parse(b.appliedAt) - Date.parse(a.appliedAt))
    .slice(0, 3)
  const recurrence = []
  for (const proposal of recent) {
    try {
      recurrence.push(buildRecurrence(scope, cwd, proposal.id, { days: 7, now, ...snapshot }))
    } catch (err) {
      warnings.add(`recurrence ${proposal.id}: ${err.message}`)
    }
  }
  let impact = null
  if (impactFile) {
    try {
      impact = analyzeImpact(cwd, impactFile)
    } catch (err) {
      warnings.add(`impact: ${err.message}`)
    }
  }
  const list = suggestions({ gaps, health, effects, outcomes, recurrence, impact, warnings: [...warnings] })
  const coverage = outcomes.excluded ? [`${outcomes.excluded} record(s) were not usable for trends`] : []
  const report = {
    scope,
    window: { days, start: new Date(now - days * 86400000).toISOString(), end: new Date(now).toISOString() },
    counts: {
      gaps: gaps.total, skills: health.skills.length, reviewSkills: health.skills.filter((s) => s.priority === 'review').length,
      knowledge: effects.items.length, recurrence: recurrence.length, suggestions: list.length,
    },
    suggestions: list,
    gaps: { total: gaps.total, groups: gaps.groups.slice(0, 3) },
    health: health.skills.filter((s) => s.priority === 'review').slice(0, 3),
    effects: { fixedBytes: effects.fixedBytes, items: effects.items.slice(0, 5) },
    outcomes: { window: outcomes.window, tools: outcomes.tools },
    recurrence: recurrence.map((r) => ({ proposalId: r.proposalId, status: r.status, after: r.after, before: r.before, window: r.window })),
    impact: impact ? { source: impact.source, status: impact.status, pairs: impact.pairs, quality: impact.quality, tokens: impact.tokens } : null,
    coverage,
    warnings: [...warnings],
    note: 'Read-only observations across local stores. Signals are associations, not causality. Missing data is reported rather than treated as zero.',
  }
  return report
}

export function cmdInsights(flags, args, cwd) {
  if (args.length || flags.write || flags.rollback) die('insights is read-only and takes no positional arguments', 2)
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'insights')
  const report = buildInsights(scope, cwd, { days, impactFile: flags.impact ?? null })
  const lines = [`Insights (${scope}, last ${days}d) · ${report.counts.suggestions} suggestion(s)`]
  for (const item of report.suggestions) lines.push(`${item.action}  ${oneLine(item.kind)}:${oneLine(item.id)}  ${oneLine(item.why)}`)
  if (!report.suggestions.length) lines.push('Nothing outstanding from the retained evidence.')
  for (const warning of report.warnings) lines.push(`! ${oneLine(warning)}`)
  lines.push(report.note)
  out(report, flags.json, lines.join('\n'))
}
