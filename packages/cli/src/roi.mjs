import { die, out, resolvedScope } from './cli-core.mjs'
import { loadPrices } from './cost.mjs'
import { compareImpact, loadImpactInput } from './impact.mjs'
import { buildInsights } from './insights.mjs'
import { actions, reasonZh, statuses } from './insights-html.mjs'
import { resolveLocale } from './locale.mjs'
import { assertDays } from './report.mjs'
import { savings, tokenSensitivity } from './savings.mjs'
import { buildMeasuredTasks } from './usage-tasks.mjs'
import { accounting, adoption, priorityItems, scoreWindow } from './daily-evidence.mjs'
import { recallSummary } from './decisions.mjs'
import { oneLine } from './text.mjs'

export function buildReview(scope, cwd, { period, days, pricesFile, file, now = Date.now() }) {
  const groups = new Map()
  let cost
  const current = buildMeasuredTasks(scope, cwd, { now, days, pricesFile,
    onTask: (task, group) => groups.set(task.id, group), onCost: (report) => { cost = report },
  })
  const data = file === undefined ? null : loadImpactInput(cwd, file)
  const comparison = data && { ...compareImpact(data), sensitivity: tokenSensitivity(data) }
  const paired = data && savings(data, loadPrices(scope, cwd, pricesFile), comparison)
  const { gaps, health, effects, outcomes, suggestions, warnings } = buildInsights(scope, cwd, { now, days, comparison, includeDashboard: false })
  const adopted = adoption(current.tasks, groups, scope)
  const efficiency = scoreWindow(scope, cwd, current, { days, now, pricesFile, basis: cost.basis })
  return { period, scope, window: current.window, tasks: current.summary, cost, paired, gaps, health, effects, outcomes,
    adoptedTasks: current.tasks.filter((task) => task.adoptedIds.length > 0).length,
    recall: recallSummary(current.tasks), periodFeedback: current.periodFeedback, sessionUsage: current.sessionUsage,
    accounting: accounting(current.tasks, cost), adoption: adopted, efficiency, priority: priorityItems(scope, cwd, now, suggestions, adopted),
    suggestions, warnings: [...new Set([...current.warnings, ...cost.warnings, ...warnings, ...(paired?.warnings ?? [])])],
    note: 'The rolling window applies to local observations. The entire paired file is evaluated separately. Prices are estimates or scenarios. Net savings cover double passes less one batch overhead. Sensitivity uses one median per task.' }
}

export function warningZh(text) {
  const labels = { tokens: 'Token', money: '金额', humanMinutes: '人工分钟', corrections: '纠正次数' }
  const label = labels[text.split(/[: ]/)[0]]
  if (text.includes('dominated by')) return `${label}的正收益有一半以上来自同一任务。`
  if (text.includes('reverses net savings')) return `移除收益最大的任务后，${label}净节省转负。`
  if (text.includes('sign flip')) return `移除收益最大的任务后，${label}毛节省转负。`
  if (text.startsWith('Example data')) return '仅为示例，请替换成真实配对。'
  if (text.startsWith('Insufficient sample')) return '双通过的独立任务不足三项，暂不判断趋势。'
  if (text.startsWith('Quality regression')) return '出现验收退化，请先复查未通过的交付。'
  if (text.startsWith('No price')) return '未配置价格，可用 nebis cost --examples 生成模板，存成存储库根目录的 prices.json。'
  if (text.startsWith('Excluded ') && text.includes('adoption evidence')) {
    return `有${text.split(' ')[1]}条读取缺少版本或出处，未计入采纳证据，仍保留在读取记录中。`
  }
  if (text.startsWith('Unpriced comparison')) return `无法计算可比金额，请核对价格、币种及用量（${text.split(' ')[2].slice(0, -1)}）。`
  if (text.startsWith('ZCode usage is missing')) return 'ZCode 同步明细未覆盖全部用量。当前仅有小计，请按报告窗口重新同步。'
  if (text.includes('host queue')) return '宿主记录缺失或无法完整读取。'
  if (text === 'Incomplete reflection usage history.') return '复盘用量记录不完整，无法计算单位交付成本。'
  if (text === 'Incomplete recall decisions.') return '召回决策记录不完整，缺失项保留为未知。'
  if (text === 'Unreadable recall decisions.') return '无法读取召回决策。'
  if (text === 'Unable to verify the project experiment.') return '无法核实项目实验状态。'
  if (text === 'Unreadable pending proposals.') return '部分待审提案无法读取。'
  if (text.includes('retention')) return '统计窗口超出记录保留期限。'
  return text
}

function format(report, zh) {
  const { period, tasks, cost, paired, window, gaps, health, effects, outcomes, priority, efficiency, accounting } = report
  const t = (cn, en) => zh ? cn : en
  const value = (x) => x ?? t('未知', 'unknown')
  const names = { daily: '日报', weekly: '周报', roi: '收益复核' }
  const lines = [
    `nebis ${t(names[period], period)} · ${window.start} — ${window.end}`,
    t(`任务 ${tasks.tasks}，失败 ${tasks.failedTasks}，明确纠正 ${tasks.correctedTasks}，明确验收 ${tasks.acceptance.known}，通过 ${tasks.acceptance.accepted}`,
      `Tasks ${tasks.tasks}, failed ${tasks.failedTasks}, corrected ${tasks.correctedTasks}, reviewed ${tasks.acceptance.known}, accepted ${tasks.acceptance.accepted}`),
    `Token ${value(tasks.reportedTokens)} (${tasks.tokenTasks}/${tasks.tasks}) · ${t('人工分钟', 'human minutes')} ${value(tasks.humanMinutes)}`,
    `${t(cost.basis === 'scenario' ? '情景费用' : '费用估算', cost.basis)} ${cost.coverage.priced}/${cost.coverage.observed} · ${cost.subtotals.map((s) => `${s.currency} ${s.amount}`).join(', ') || value(null)}`,
    t(`重复问题 ${gaps.total} 组，优先复查技能 ${health.map((s) => s.name).join('、') || '暂无'}`, `Recurring issues ${gaps.total}, priority skills ${health.map((s) => s.name).join(', ') || '—'}`),
  ]
  const { exposed, used } = report.recall
  lines.push(t(`已记录曝光 ${exposed.positive}/${tasks.tasks}（未知 ${exposed.missing}），读取 ${used.positive}/${tasks.tasks}（未知 ${used.missing}）`,
    `Recorded exposure ${exposed.positive}/${tasks.tasks} (${exposed.missing} unknown), reads ${used.positive}/${tasks.tasks} (${used.missing} unknown)`))
  for (const entry of report.periodFeedback.entries.filter((e) => e.historical)) {
    lines.push(t(`历史任务补录 ${entry.taskId} · ${entry.status} · 人工分钟 ${value(entry.minutes)}`,
      `Feedback for earlier task ${entry.taskId} · ${entry.status} · human minutes ${value(entry.minutes)}`))
  }
  if (report.sessionUsage.length) lines.push(t(`${report.sessionUsage.length} 个会话的用量无法拆分到任务。`,
    `Usage for ${report.sessionUsage.length} sessions cannot be split by task.`))
  const ref = cost.usage.reflection
  if (ref.attempts) {
    const amount = ref.costs.map((c) => `${c.currency} ${c.amount}`).join(', ') || value(null)
    lines.push(t(`复盘维护 ${ref.attempts} 次，自动 ${ref.auto} 次，Token ${value(ref.tokens)}，已计价 ${ref.priced}/${ref.attempts} · ${amount}`,
      `Reflection maintenance ${ref.attempts} calls, ${ref.auto} automatic, tokens ${value(ref.tokens)}, priced ${ref.priced}/${ref.attempts} · ${amount}`))
  }
  const first = tasks.firstPass
  lines.push(t(`首次通过 ${first.passed}/${first.known}，平均交互 ${value(tasks.averageTurns)} 轮，维护 ${value(accounting.maintenanceMinutes)} 分钟`,
    `First pass ${first.passed}/${first.known}, average turns ${value(tasks.averageTurns)}, maintenance minutes ${value(accounting.maintenanceMinutes)}`),
    `${t('每项验收通过的交付成本', 'Cost per accepted delivery')} ${accounting.currency ?? ''} ${value(accounting.perAcceptedDelivery)}`,
    `${t('效率评分', 'Efficiency score')} ${value(efficiency.score)} · ${t('两期覆盖天数', 'Observed days across both periods')} ${efficiency.coverage.coveredDays}`)
  if (!efficiency.coverage.ready) lines.push(`${t('待补证', 'Missing evidence')} ${efficiency.coverage.pending.join(', ')}`)
  for (const item of report.adoption.slice(0, 5)) {
    lines.push(`${item.scope ?? report.scope}/${item.knowledgeId} · ${t('曝光 / 读取 / 凭证采用 / 验收通过', 'exposed / read / artifact-linked / accepted')} ${item.exposed} / ${item.read} / ${item.adopted} / ${item.accepted} · ${t('后续复发', 'recurrence')} ${item.recurringSessions}/${item.followUpSessions}`)
  }
  for (const row of outcomes.tools) lines.push(`${row.tool} · ${t('上期 → 本期明确纠正率', 'correction rate, previous → current')} ${value(row.previous.correctionRate)} → ${value(row.current.correctionRate)}`)
  for (const item of effects.items) lines.push(`${item.scope ?? report.scope}/${item.knowledgeId} · ${t('曝光 / 读取会话', 'exposures / read sessions')} ${item.exposures} / ${item.readSessions}`)
  if (!paired) lines.push(t('未附配对，日常记录无法确定净收益。', 'No pairs supplied. Observations alone cannot establish savings.'))
  else {
    const { quality, tokens, money, corrections, humanMinutes } = paired
    const basis = t(money.basis === 'scenario' ? '情景价' : '估算', money.basis)
    lines.push(`${t('整批配对', 'Whole paired file')} · ${t(paired.source === 'real' ? '实测' : '示例', paired.source)} · ${t(statuses[paired.status], paired.status)} · ${t('通过', 'passes')} ${quality.baselinePassed} → ${quality.candidatePassed} · ${t('退化', 'regressions')} ${quality.regressed}`,
      `${t('净省 Token', 'Net tokens saved')} ${value(tokens.netSaved)} · ${t('任务中位数', 'task median')} ${value(tokens.p50)} · ${t('去掉最大收益任务后（任务等权）', 'without best (equal task weights)')} ${value(tokens.withoutBestNet)}`,
      `${t('人工分钟净省', 'Minutes saved')} ${value(humanMinutes.netSaved)} · ${t('减少纠正', 'corrections avoided')} ${value(corrections.reduction)}`,
      `${t('费用净省', 'Net cost savings')} (${basis}) ${money.currency ?? ''} ${value(money.netSaved)} · ${t('去掉最大收益任务后', 'without best')} ${value(money.withoutBestNet)}`)
    if (paired.source === 'real' && money.netSaved < 0 && tokens.netSaved > 0) {
      lines.push(t('用量下降，估算费用却上升，请复核缓存占比和价格。', 'Tokens fell but estimated costs rose. Check the cache mix and rates.'))
    }
    for (const row of paired.knowledge) lines.push(`${row.knowledgeId} · ${t('独立任务', 'tasks')} ${row.tasks} · ${t('Token 毛节省', 'gross tokens saved')} ${value(row.tokens.grossSaved)}`)
  }
  for (const s of priority) lines.push(zh ? `${actions[s.action] ?? s.action} ${s.id} · ${reasonZh(s)}` : `${s.action} · ${s.id} · ${s.why}`)
  for (const warning of report.warnings) lines.push(`${t('注意', 'Warning')} · ${zh ? warningZh(warning) : warning}`)
  return lines.map((s) => oneLine(s)).join('\n')
}

export function cmdReview(period, flags, args, cwd) {
  const allowed = ['scope', 'json', 'prices', 'locale', ...(period === 'roi' ? ['file', 'days'] : ['impact'])]
  if (args.length || Object.entries(flags).some(([key, v]) => v !== false && !allowed.includes(key))) {
    die(`${period} is read-only and accepts ${allowed.map((s) => `--${s}`).join(', ')}`, 2)
  }
  assertDays(flags.days, period)
  const days = period === 'daily' ? 1 : period === 'weekly' ? 7 : Number(flags.days ?? 30)
  try {
    const report = buildReview(resolvedScope(flags, cwd), cwd, { period, days, file: flags.file ?? flags.impact, pricesFile: flags.prices })
    out(report, flags.json, flags.json ? undefined : format(report, resolveLocale(flags.locale) === 'zh'))
  } catch (err) {
    die(err.message, 2)
  }
}
