import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { layout } from './store.mjs'

const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const n = (x) => Number.isFinite(x) ? x.toLocaleString('en-US', { maximumFractionDigits: 3 }) : '—'
const actions = {
  'review-quality': '检查验收退化', 'check-acceptance': '核对失败用例', 'review-conflict': '核对规则冲突',
  'check-recurrence': '检查复发', 'review-proposal': '审阅已有提案', investigate: '调查重复信号',
  'review-skill': '复查技能', 'review-cost': '复查额外开销', 'review-knowledge': '复查知识',
  'check-recall': '检查召回命中', 'replace-example': '替换示例数据', 'collect-more-data': '补充独立样本',
  'check-coverage': '检查采集覆盖', 'keep-monitoring': '继续观察',
}
const statuses = { observed: '已有观测', insufficient: '样本不足', quality_regression: '质量退化' }

function reasonZh(item) {
  const e = item.evidence
  switch (item.action) {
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
    default: return item.why === 'No observed sessions in the current window.' ? '当前窗口内没有可信宿主记录，请检查钩子是否实际运行。' : item.why
  }
}

const css = `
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
  const sections = []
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
      ${transfer.portability.map((g) => `<p>${esc(g.knowledgeId)} · ${t(`目标项目 ${g.targetProjects} 个，正向 ${g.positiveTargets}，负向 ${g.negativeTargets}，中性 ${g.neutralTargets}，样本不足 ${g.insufficientTargets}。`, `${g.targetProjects} targets, ${g.positiveTargets} positive, ${g.negativeTargets} negative, ${g.neutralTargets} neutral, ${g.insufficientTargets} insufficient.`)}</p>`).join('')}</section>`)
  }
  sections.push(`<section><h2>${t('当前存储的观测', 'Active store observations')}</h2><p>${t(`重复问题 ${counts.gaps} 组 · 待复查技能 ${counts.reviewSkills} 个 · 规则冲突 ${counts.conflicts} 组 · 复发检查 ${counts.recurrence} 项`, `${counts.gaps} gaps · ${counts.reviewSkills} skills to review · ${counts.conflicts} conflicts · ${counts.recurrence} recurrence checks`)}</p>
    ${report.effects.items.length ? table([t('知识版本','Version'),t('曝光','Exposures'),t('读取会话','Read sessions'),t('读取后异常 / 有观测','Flagged / observed'),t('字节','Bytes')],report.effects.items.map((r) => [r.knowledgeId,r.exposures,r.readSessions,`${r.postReadFlaggedSessions} / ${r.postReadSessions}`,r.bytes])) : `<p>${t('无可用曝光记录。检查宿主钩子和保留时间。','No retained exposure. Check hook activation and retention.')}</p>`}</section>`)
  sections.push(`<section><h2>${t('建议与依据','Review queue')}</h2>${suggestions.length ? suggestions.map((s, i) => `<details ${i === 0 ? 'open' : ''}><summary>${esc(zh ? actions[s.action] ?? s.action : s.action)} <code>${esc(s.id)}</code></summary><p>${esc(zh ? reasonZh(s) : s.why)}</p></details>`).join('') : `<p>${t('当前窗口无待复查项。','No review items in the current window.')}</p>`}
    ${report.improvements.map((s) => `<details><summary>${esc(s.skill)} · ${t('修改草稿','Draft')}</summary><p>${esc(s.draft)}</p>${s.checks.map((check) => `<p>${esc(check)}</p>`).join('')}</details>`).join('')}</section>`)
  return `<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>nebis · ${title}</title><style>${css}</style></head><body><main>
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
