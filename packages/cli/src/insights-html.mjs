import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { layout } from './store.mjs'

const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const n = (x) => Number.isFinite(x) ? x.toLocaleString('en-US', { maximumFractionDigits: 3 }) : '—'
export const actions = {
  'review-expiry': '复查有效期',
  'review-sensitivity': '复核收益稳定性', 'review-quality': '检查验收退化', 'check-acceptance': '核对失败用例', 'review-conflict': '核对规则冲突',
  'check-recurrence': '检查复发', 'review-proposal': '审阅已有提案', investigate: '调查重复信号',
  'review-skill': '复查技能', 'review-cost': '复查额外开销', 'review-knowledge': '复查知识',
  'check-recall': '检查召回命中', 'replace-example': '替换示例数据', 'collect-more-data': '补充独立样本',
  'check-coverage': '检查采集覆盖', 'keep-monitoring': '继续观察',
}
export const statuses = { observed: '已有观测', insufficient: '样本不足', quality_regression: '质量退化' }

export function reasonZh(item) {
  const e = item.evidence
  switch (item.action) {
    case 'review-expiry': return '知识已到期，请核实仍然适用的范围和版本。'
    case 'review-sensitivity': return `移除最大正收益任务后，按独立任务等权计算的净节省为 ${n(e.withoutBestNet)} Token。请补充独立任务复核。`
    case 'review-quality': return '有基线通过而候选未通过的任务，优先复查退化。'
    case 'review-conflict': return `来源包括 ${e.sources.map((s) => `${s.scope}/${s.id} 第 ${s.line} 行`).join('、')}。先确认各自的适用范围。`
    case 'review-proposal': return `已有相关提案 ${e.proposals.join('、')}，建议先复核。`
    case 'check-acceptance': return `困难任务共 ${e.pairs} 对，其中 ${e.bothFailed} 对两组都未通过。检查失败明细及验收约定。`
    case 'check-recurrence': return e.proposals ? `核对相关提案 ${e.proposals.join('、')} 的复发记录。` : `${e.sessions} 个后续会话中有 ${e.matched} 个出现相同引用。`
    case 'review-skill': return `${e.sessions} 个关联会话中，${e.flagged} 个出现失败或明确纠正。请复查技能与任务的匹配关系。`
    case 'check-recall': return `${e.sessions} 个会话合计注入 ${e.bytes} 字节，尚无可关联的读取记录。`
    case 'review-knowledge': return `实际读取后有观测的 ${e.sessions} 个会话中，${e.flagged} 个出现了失败或明确纠正。`
    case 'collect-more-data': return `只有 ${e.bothPassedTasks} 项独立任务在两组都通过，暂不判断趋势。`
    case 'keep-monitoring': return `双通过轮扣除维护开销后少用 ${n(e.netSaved)} Token。后续需用更多任务复核。`
    case 'review-cost': return `双通过轮计入维护开销后多用 ${n(-e.netSaved)} Token。`
    case 'replace-example': return '当前文件是示例，请替换成真实的配对测量。'
    case 'investigate': return e.firstSeen ? `${e.sessions} 个不同会话出现了相同引用，请核对原始证据。` : `明确纠正比例从 ${n(e.previous * 100)}% 升到 ${n(e.current * 100)}%。`
    case 'check-coverage': {
      if (item.why === 'No observed sessions in the current window.') return '当前窗口内没有可信宿主记录，请检查钩子是否实际运行。'
      if (item.why.startsWith('Some skills lack')) return '部分技能近期没有匹配的读取记录，停用前请先检查采集情况。'
      if (item.why.includes('retention')) return '保留期限短于统计窗口，请检查数据覆盖范围。'
      if (item.why.startsWith('impact:')) return '无法读取配对数据，请检查输入文件。'
      const count = item.why.match(/^(\d+) record\(s\)/)
      return count ? `${count[1]} 条记录无法用于趋势分析。` : '部分记录缺失、无法读取或无法匹配，请核对采集记录。'
    }
    default: return item.why
  }
}

export function draftZh(item) {
  const where = item.lines.length ? `请复查 SKILL.md 第 ${item.lines.join('、')} 行。` : '未找到匹配行，请先复现任务。'
  if (item.signal === 'S2') return `${where}交付前逐项核对明确要求，要求冲突时先澄清。`
  if (item.draft.includes('Resolve required paths')) return `${where}从项目根目录解析路径，缺少输入时暂停依赖步骤并请求补充。`
  return `${where}写明所需输入和成功条件，失败时暂停依赖步骤，检查输入后再试。`
}

const modelName = (model, t) => model === 'mixed' ? t('多模型', 'Mixed') : model ?? t('未知', 'Unknown')
const money = (currency, amount, t) => Number.isFinite(amount) ? `${currency} ${amount}` : t('未知', 'Unknown')

function projectSummary({ summaries, rows, costRanking = [] }, t, table) {
  if (!summaries.length) return ''
  const unknown = t('未知', 'Unknown')
  const project = t('项目', 'Project')
  const basis = (type) => type === 'scenario' ? t('情景价', 'Scenario') : t('估算价', 'Estimate')
  const ranking = costRanking.length ? `<h3>${t('已计价费用排行（按依据和币种分组）', 'Priced costs by basis and currency')}</h3>${table(
    [project, t('依据', 'Basis'), t('币种', 'Currency'), t('已计价 / 总任务', 'Priced / total tasks'), t('已计价总额', 'Priced subtotal')],
    costRanking.map((r) => [r.project, basis(r.basis), r.currency, `${r.tasks} / ${r.totalTasks}`, r.amount]))}` : ''
  const headers = [t('任务', 'Tasks'), 'Tokens', t('费用覆盖', 'Cost coverage'), t('估算费用', 'Estimated cost'), t('每任务费用', 'Cost per task'),
    t('错误 S1', 'Errors S1'), t('明确纠正 S2', 'Corrections S2'), t('验收通过', 'Accepted'), t('一次通过', 'First pass')]
  const values = (s) => {
    const costs = (key) => s.costs.map((c) => `${money(c.currency, c[key], t)} (${c.tasks})`).join(' · ') || unknown
    const ratio = (count, known) => known ? `${count} / ${known}` : unknown
    return [s.tasks, s.tokens === null ? unknown : `${n(s.tokens)} (${s.tokenTasks})`, ratio(s.pricedTasks, s.tasks), costs('amount'), costs('perTask'),
      s.failedTasks, s.correctedTasks, ratio(s.acceptedTasks, s.acceptanceKnown), ratio(s.firstPassTasks, s.firstPassKnown)]
  }
  const details = summaries.map((s) => {
    if (!s.tasks) return ''
    const models = table([t('模型', 'Model'), ...headers], s.models.map((m) => [modelName(m.model, t), ...values(m)]))
    const daily = table([t('日期（UTC）', 'Date (UTC)'), ...headers], s.daily.map((d) => [d.date, ...values(d)]))
    const monthly = table([t('月份（UTC）', 'Month (UTC)'), t('任务类型', 'Type'), ...headers, t('复发 / 有信号会话', 'Repeated / flagged sessions')],
      s.monthly.flatMap((m) => [[m.month, t('全部', 'All'), ...values(m), m.signalSessions ? `${m.recurringSessions} / ${m.signalSessions}` : unknown],
        ...m.types.map((r) => [m.month, r.type, ...values(r), '—'])]))
    const flagged = rows.filter((r) => r.project === s.project && (r.failed || r.corrected || r.accepted === false))
    const links = flagged.map((r) => `<li><a href="#${esc(r.id)}">${esc(r.id)}</a> · ${esc(r.date)} · ${esc(r.type)} · ${esc(r.knowledge.join(', ') || unknown)}</li>`).join('')
    const knowledge = s.knowledge.length ? table([t('知识', 'Knowledge'), t('曝光', 'Exposed'), t('读取', 'Read'), t('采用', 'Adopted'), t('关联通过', 'Linked passes'), t('关联异常', 'Linked flags')],
      s.knowledge.map((k) => [k.id, k.exposedTasks, k.readTasks, k.adoptedTasks, k.acceptedTasks, k.flaggedTasks])) : `<p>${t('暂无可关联的知识记录。', 'No matching knowledge records.')}</p>`
    return `<details${summaries.length === 1 ? ' open' : ''}><summary>${esc(s.project)} · ${t('模型分布、日趋势与知识贡献', 'Model distribution, daily trends and knowledge contribution')}</summary>
      <h3>${t('模型分布', 'Model distribution')}</h3>${models}
      <h3>${t('日趋势（UTC）', 'Daily trends (UTC)')}</h3>${daily}
      <h3>${t('月趋势与任务类型', 'Monthly trends by task type')}</h3>${monthly}
      <p>${t('按窗口内最后活动月份统计任务。复发按信号发生月计算，同项目、宿主和来源的相同指纹需在此前另一会话出现。首尾月份可能不完整。', 'Tasks use their last active month. Recurrence requires the same project, host, source and fingerprint in an earlier distinct session within the window. Boundary months can be partial.')}</p>
      ${links ? `<details><summary>${t('定位异常任务及关联知识', 'Inspect flagged tasks and knowledge')} (${flagged.length})</summary><ul>${links}</ul></details>` : ''}
      <h3>${t('知识贡献与负收益线索', 'Knowledge contribution and possible negative effects')}</h3>${knowledge}
      <p>${t('按知识标识和任务去重。关联通过和异常仅统计读取或采用过该知识的任务。异常包括错误、明确纠正或验收拒绝。关联不能证明收益或损失。', 'Each item counts once per task. Linked passes and flags cover tasks with a read or adoption. Flags include errors, explicit corrections or rejected work. These associations cannot establish gains or losses.')}</p></details>`
  }).join('')
  return `<section id="projects"><h2>${t('项目用量与单位费用', 'Project usage and unit costs')}</h2>
    ${ranking}
    ${table([project, ...headers], summaries.map((s) => [s.project, ...values(s)]))}
    <p>${t('费用覆盖为可计价任务数 / 全部任务数。按币种分别计算已计价任务的总额和均价，括号内为有记录的任务数。缺少用量或价格时金额未知。验收和一次通过只以有明确结果的任务为分母。', 'Cost coverage counts priced tasks out of all tasks. Totals and averages include only priced tasks in each currency. Parentheses show measured task counts. Missing usage or prices leave costs unknown. Acceptance and first-pass counts use only known results as denominators.')}</p>
    <h3>${t('召回与 Skill 常驻上下文开销', 'Recall and Skill context overhead')}</h3>
    ${table([project, t('曝光任务', 'Exposed tasks'), t('读取任务', 'Read tasks'), t('采用任务', 'Adopted tasks'), t('常驻描述数', 'Resident descriptions'), t('描述字符数', 'Characters'), t('估算 Token / 轮', 'Est. tokens / turn')], summaries.map(({ project, recall, skillContext: c }) =>
      [project, recall.exposedTasks, recall.readTasks, recall.adoptedTasks, c?.skills ?? unknown, c?.descChars ?? unknown, c?.estimatedTokens ?? unknown]))}
    <p>${t('仅估算本项目常驻技能描述与按需索引，每 4 个字符约 1 Token。未计入上方费用。曝光、读取和采用分别统计。', 'Only project skill descriptions and the on-demand index count toward this estimate of one token per four characters. It is separate from costs above. Exposures, reads and adoptions are counted independently.')}</p>
    ${details}</section>`
}

function taskTable({ rows, projects, excluded, warnings }, t) {
  const unknown = t('未知', 'Unknown')
  const labels = [t('时间（UTC）', 'Date (UTC)'), t('项目', 'Project'), t('宿主', 'Host'), t('模型', 'Model'), t('技能', 'Skill')]
  const fields = ['date', 'project', 'tool', 'model', 'skill']
  const options = fields.map(() => new Map())
  const body = rows.map((row) => {
    const values = [[row.date], [row.project], [row.tool], [modelName(row.model, t)], row.skills.length ? row.skills : [t('无匹配读取', 'No matched read')]]
    const classes = values.flatMap((list, i) => list.map((value) => {
      const map = options[i]
      if (!map.has(value)) map.set(value, `f${i}-${map.size}`)
      return map.get(value)
    }))
    const signals = [row.failed && 'S1', row.corrected && 'S2'].filter(Boolean).join(' + ') || '—'
    const accepted = row.accepted === null ? unknown : row.accepted ? t('通过', 'Yes') : t('未通过', 'No')
    const cells = [...values.map((list) => list.join(', ')), signals, n(row.tokens), money(row.currency, row.amount, t), accepted]
    const evidence = [row.type, ...row.knowledge, ...row.reasons, ...row.skipped].join(' · ')
    return `<tr class="${classes.join(' ')}">${cells.map((v) => `<td>${esc(v)}</td>`).join('')}<td id="${esc(row.id)}"><details><summary>${esc(row.id)}</summary>${esc(evidence)}</details></td></tr>`
  }).join('')
  // 每个选项只生成一条隐藏规则，多个条件自然取交集。选择器只含内部编号。
  const rules = []
  const controls = options.map((map, i) => {
    const choices = [...map].map(([value, id]) => {
      rules.push(`#tasks:has(#${id}:checked) tbody tr:not(.${id}){display:none}`)
      return `<option id="${id}">${esc(value)}</option>`
    }).join('')
    return `<label>${labels[i]}<select name="${fields[i]}"><option value="">${t('全部', 'All')}</option>${choices}</select></label>`
  }).join('')
  const headers = [...labels, t('信号', 'Signals'), 'Tokens', t('估算费用', 'Estimated cost'), t('验收', 'Accepted'), t('任务与知识', 'Task and knowledge')]
  const html = `<section id="tasks"><h2>${t('任务筛选', 'Task filters')} · ${projects.length} ${t('个项目', 'projects')}</h2>
    <p>${t('仅筛选下表，项目汇总、建议和配对统计保持不变。每行一个任务，按最后活动的 UTC 日期筛选，仅同步的任务按开始日期筛选。项目按输入顺序编号，个人库项目、模型和已读取技能用摘要标识。', 'Filters affect only this table. Project summaries, advice and paired results stay fixed. Each task uses its last active UTC date or its start date for sync-only tasks. Projects follow input order. Personal-store projects, models and matched skill reads use hashed labels.')}</p>
    <form>${controls}<button type="reset">${t('重置', 'Reset')}</button></form>
    <div class="scroll"><table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>
    <p><b class="matches">${t('匹配任务', 'Matching tasks')} </b> / ${rows.length} · ${t(`排除 ${excluded} 条记录`, `${excluded} records excluded`)}${warnings.length ? t(' · 部分记录不完整或无法归因。', ' · Some records are incomplete or ambiguous.') : ''}</p></section>`
  return { html, rules: rules.join('\n') }
}

const css = `
#projects h3{margin-top:16px}#projects p{margin:10px 0 16px}#projects td:first-child,#projects th:first-child{min-width:60px;white-space:nowrap}
#tasks tr:has(:target){background:#e0eee8}#tasks td:target{scroll-margin-top:5em}#tasks td:last-child{white-space:normal;min-width:180px}#tasks{counter-reset:matched}#tasks tbody tr{counter-increment:matched}.matches:after{content:counter(matched)}
#tasks form{display:flex;flex-wrap:wrap;gap:10px;align-items:end;margin:16px 0}#tasks label{display:grid;gap:4px;flex:1;font-size:13px;color:var(--muted)}
#tasks select,#tasks button{font:inherit;min-height:36px;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:white;color:inherit;cursor:pointer}#tasks button{background:var(--green);color:white}

:root{font:15px/1.62 system-ui,sans-serif;color:#182d35;background:#f5f6f3;--green:#096b5e;--muted:#51656b;--line:#d8e0dd}
*{box-sizing:border-box}body{margin:0}main{max-width:1120px;margin:auto;padding:32px 5vw 64px}header,footer,.title{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}
header{padding-bottom:18px;border-bottom:1px solid var(--line)}header b{font-size:24px;letter-spacing:-1px}header b:before{content:'◈';color:var(--green);margin-right:9px}
h1,h2,h3,p{margin:0}h1{font-size:clamp(26px,4vw,40px);letter-spacing:-.04em;line-height:1.2}h2{font-size:19px;margin:0 0 12px}h3{font-size:16px;margin-bottom:10px}.title{margin:34px 0 22px}
small,p,footer,.sub{color:var(--muted)}.badge{border-radius:20px;background:#e0eee8;color:#06584c;font-weight:650;padding:5px 13px}.warn{color:#93411c;background:#ffeddb}
.cards,.split{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:20px}.split{grid-template-columns:repeat(2,minmax(0,1fr))}
article,section{background:white;border:1px solid var(--line);border-radius:13px;padding:19px;min-width:0}section{margin-bottom:20px}article strong{display:block;font-size:clamp(22px,2.8vw,30px);line-height:1.25;margin:9px 0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.good{color:var(--green)}.bad{color:#a93d28}.bar{display:grid;grid-template-columns:78px 1fr auto;align-items:center;gap:10px;font-size:14px;margin:11px 0}.track{background:#eef1ee;height:12px;border-radius:3px;overflow:hidden}.track i{display:block;height:100%;background:#81949d}.bar:nth-of-type(2) i{background:var(--green)}.bar b{font-variant-numeric:tabular-nums}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:10px 8px;border-bottom:1px solid var(--line);white-space:nowrap}th{font-size:13px;color:var(--muted);font-weight:500;background:#f4f7f5}td:first-child,th:first-child{text-align:left}td:first-child{white-space:normal;overflow-wrap:anywhere;min-width:130px}tr:last-child td{border-bottom:0}p{margin-top:9px;font-size:14px}
summary{cursor:pointer;padding:11px 0;font-weight:600;overflow-wrap:anywhere}details{border-top:1px solid var(--line)}details p{margin:0 0 14px;overflow-wrap:anywhere}code{font-size:13px;font-weight:400;color:var(--muted);margin-left:8px}footer{padding-top:8px;font-size:13px}
@media(max-width:800px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.split{grid-template-columns:1fr}main{padding:20px 4vw}article,section{padding:14px}}
@media print{body{background:white}main{padding:0}article,section,tr{break-inside:avoid}details>*{display:block!important}.scroll{overflow:visible}table{font-size:11px}*{print-color-adjust:exact}}
`

export function renderInsightsHtml(report, locale = 'en') {
  const zh = locale === 'zh'
  const t = (cn, en) => zh ? cn : en
  const table = (headers, rows) => `<div class="scroll"><table><thead><tr>${headers.map((v) => `<th>${esc(v)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  const card = (label, value, note, color = '') => `<article><small>${label}</small><strong class="${color}">${esc(value)}</strong><small>${esc(note)}</small></article>`
  const compare = (title, a, b, note) => {
    const bar = (label, value) => `<div class="bar"><span>${label}</span><div class="track"><i style="width:${100 * value / Math.max(1, a, b)}%"></i></div><b>${n(value)}</b></div>`
    return `<article><h3>${title}</h3>${bar(t('基线', 'Baseline'), a)}${bar(t('候选', 'Candidate'), b)}<p>${esc(note)}</p></article>`
  }
  const { impact, counts, window, suggestions } = report
  const title = t('AI 使用效果与复查建议', 'AI outcomes and review priorities')
  const tasks = taskTable(report.dashboard, t)
  const sections = [projectSummary(report.dashboard, t, table), tasks.html]
  let badge = t('未附配对数据', 'No task pairs')
  if (impact) {
    const { quality: q, pairs, tokens, corrections, humanMinutes, allRuns, transfer } = impact
    badge = impact.source === 'example' ? t('示例数据', 'Example only') : zh ? statuses[impact.status] : impact.status
    const delta = (x) => x === null ? '—' : `${x > 0 ? '+' : ''}${n(x)}`
    const tone = (x) => x > 0 ? 'good' : x < 0 ? 'bad' : ''
    const sample = t(`双通过 ${q.bothPassed}/${pairs} 对`, `Both passed ${q.bothPassed}/${pairs}`)
    sections.push(`<div class="cards">${card(t('基线与候选通过数', 'Passing runs'), `${q.baselinePassed} → ${q.candidatePassed}`, t(`共 ${pairs} 对 · 退化 ${q.regressed} 对`, `${pairs} pairs · ${q.regressed} regressions`))}
      ${card(t('净节省 Token', 'Net tokens saved'), delta(tokens.netSaved), t(`已扣维护 ${n(tokens.overhead)}`, `Includes ${n(tokens.overhead)} overhead`), tone(tokens.netSaved))}
      ${card(t('净节省人工分钟', 'Human minutes saved'), delta(humanMinutes.netSaved), sample, tone(humanMinutes.netSaved))}
      ${card(t('减少人工纠正', 'Corrections avoided'), delta(corrections.reduction), sample, tone(corrections.reduction))}</div>`)
    sections.push(`<div class="split">${compare(t('验收通过数', 'Accepted tasks'), q.baselinePassed, q.candidatePassed, t(`改善 ${q.improved} 对 · 退化 ${q.regressed} 对 · 两组均失败 ${q.bothFailed} 对`, `${q.improved} improved · ${q.regressed} regressed · ${q.bothFailed} failed in both`))}
      ${compare(allRuns ? t('全部尝试的 Token 消耗', 'Tokens for all attempts') : t('双通过轮消耗', 'Tokens for double passes'), allRuns?.tokens.baseline ?? tokens.baseline, allRuns?.tokens.candidate ?? tokens.candidate,
        (allRuns ? t('含失败轮，未扣维护。', 'Includes failures, excludes overhead. ') : t('仅双通过轮，旧格式无全量数据。', 'Double passes only. ')) + t(`可比用量 ${n(tokens.baseline)} → ${n(tokens.candidate)}`, `Comparable ${n(tokens.baseline)} → ${n(tokens.candidate)}`))}</div>`)
    if (impact.knowledge?.length) sections.push(`<section><h2>${t('单条知识的配对表现', 'Single-item comparisons')}</h2>${table([t('版本', 'Version'), t('独立任务', 'Tasks'), t('双通过 / 配对', 'Both / pairs'), t('Token 毛节省', 'Gross savings'), t('任务中位数', 'Median'), t('证据', 'Evidence')],
      impact.knowledge.map((g) => [g.knowledgeId, g.tasks, `${g.quality.bothPassed} / ${g.pairs}`, delta(g.tokens.grossSaved), delta(g.tokens.medianSaved), zh ? statuses[g.status] : g.status]))}<p>${t('只统计候选组恰好注入一条知识的配对。分组不摊销维护开销，正数表示用量下降。', 'Single exposures only. Positive savings mean lower use before shared maintenance.')}</p></section>`)
    if (transfer?.crossProject.pairs) sections.push(`<section><h2>${t('跨项目复用', 'Cross-project reuse')}</h2>${table([t('范围', 'Scope'), t('独立任务', 'Tasks'), t('通过数', 'Passed'), t('Token 毛节省', 'Gross savings'), t('任务中位数', 'Median')], [transfer.crossProject, transfer.local, transfer.unknown].map((g, i) => [[t('跨项目','Cross-project'),t('同项目','Local'),t('未标注','Unknown')][i], g.tasks, `${g.quality.baselinePassed} → ${g.quality.candidatePassed}`, delta(g.tokens.grossSaved), delta(g.tokens.medianSaved)]).filter((r) => r[1]))}
      ${table([t('目标', 'Target'), t('来源', 'Source'), t('双通过任务', 'Double-pass tasks'), t('退化', 'Regressed'), t('Token 毛节省', 'Gross tokens saved'), t('人工分钟毛节省', 'Gross minutes saved'), t('减少纠正', 'Corrections avoided')],
        transfer.projects.flatMap(({ target, local, transferred }) => [local, transferred].map((r, i) => [target, i ? t('跨项目', 'Transferred') : t('本地', 'Local'), `${r.bothPassedTasks}/${r.tasks}`, r.regressedTasks, delta(r.tokens.grossSaved), delta(r.humanMinutes.grossSaved), delta(r.corrections.grossSaved)]).filter((_, i) => [local, transferred][i].tasks)))}
      <p>${t('目标编号仅在本次配对内有效。维护开销只从整批扣除，不能把分组毛节省作为净收益。', 'Target labels apply only to these pairs. Shared overhead is deducted once for the full batch.')}</p>
      ${transfer.portability.map((g) => `<p>${esc(g.knowledgeId)} · ${t(`目标项目 ${g.targetProjects} 个，正向 ${g.positiveTargets}，负向 ${g.negativeTargets}，中性 ${g.neutralTargets}，样本不足 ${g.insufficientTargets}。`, `${g.targetProjects} targets, ${g.positiveTargets} positive, ${g.negativeTargets} negative, ${g.neutralTargets} neutral, ${g.insufficientTargets} insufficient.`)}</p>`).join('')}</section>`)
  }
  sections.push(`<section><h2>${t('当前存储的观测', 'Active store observations')}</h2><p>${t(`重复问题 ${counts.gaps} 组 · 待复查技能 ${counts.reviewSkills} 个 · 规则冲突 ${counts.conflicts} 组 · 复发检查 ${counts.recurrence} 项`, `${counts.gaps} gaps · ${counts.reviewSkills} skills to review · ${counts.conflicts} conflicts · ${counts.recurrence} recurrence checks`)}</p>
    ${report.effects.items.length ? table([t('知识版本','Version'),t('曝光','Exposures'),t('读取会话','Read sessions'),t('读取后异常 / 有观测','Flagged / observed'),t('字节','Bytes')],report.effects.items.map((r) => [r.knowledgeId,r.exposures,r.readSessions,`${r.postReadFlaggedSessions} / ${r.postReadSessions}`,r.bytes])) : `<p>${t('无可用曝光记录。检查宿主钩子和保留时间。','No retained exposure. Check hook activation and retention.')}</p>`}</section>`)
  sections.push(`<section><h2>${t('建议与依据','Review queue')}</h2>${suggestions.length ? suggestions.map((s, i) => `<details ${i === 0 ? 'open' : ''}><summary>${esc(zh ? actions[s.action] ?? s.action : s.action)} <code>${esc(s.id)}</code></summary><p>${esc(zh ? reasonZh(s) : s.why)}</p></details>`).join('') : `<p>${t('当前窗口无待复查项。','No review items in the current window.')}</p>`}
    ${report.improvements.map((s) => `<details><summary>${esc(s.skill)} · ${t('修改草稿','Draft')}</summary><p>${esc(zh ? draftZh(s) : s.draft)}</p>${(zh ? [s.signal === 'S2' ? '回放脱敏样例并核对格式，再验证需求冲突时是否先澄清。' : '在隔离样例中复现失败，确认依赖步骤暂停。修复输入后再次运行并核对输出。'] : s.checks).map((check) => `<p>${esc(check)}</p>`).join('')}</details>`).join('')}</section>`)
  return `<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>nebis · ${title}</title><style>${css}${tasks.rules}</style></head><body><main>
    <header><b>nebis</b><span class="sub">${zh ? (report.scope === 'project' ? '项目存储' : '个人存储') : esc(report.scope)} · ${esc(window.start.slice(0, 10))} — ${esc(window.end.slice(0, 10))} UTC</span></header>
    <div class="title"><h1>${title}</h1><span class="badge ${impact?.status === 'observed' && impact.source === 'real' ? '' : 'warn'}">${esc(badge)}</span></div>${sections.join('')}
    <footer>${t('仅双通过轮计算净节省，额外维护开销只扣一次。曝光不代表实际采用，关联不能证明因果。','Net savings cover double passes less one batch overhead. Exposure cannot establish use or causation.')}</footer></main></body></html>`
}

export function saveInsightsHtml(report, locale, cwd) {
  const dir = layout(report.scope, { cwd }).reports
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `insights-${report.window.end.slice(0, 10)}-${randomUUID()}.html`)
  const html = renderInsightsHtml(report, locale)
  fs.writeFileSync(file, html, { flag: 'wx', mode: 0o600 })
  return { path: file, bytes: Buffer.byteLength(html) }
}
