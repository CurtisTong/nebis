/**
 * The report as one self-contained HTML file: the artifact a person carries.
 *
 * `nebis report` has two views already — the payload (`--json`) and the terminal
 * text. What it did not have is a file that survives leaving the terminal, which
 * is the point of the M3 line in `docs/archive/loop-visibility.zh-CN.md` ("领导会前拿到
 * 一页纸"). This module renders that file from the payload and nothing else.
 *
 * Four rules, for the same reasons `report.mjs` has them:
 *
 * 1. **Every number in the page is a field of the payload.** A takeaway document
 *    that disagreed with the terminal would be worse than no document, because
 *    only one of them can be right and neither says which.
 * 2. **Nothing is trusted.** Claims, targets and session ids come from
 *    transcripts, and this file is opened by somebody who was not watching the
 *    loop. Everything is escaped, and the page carries no script at all.
 * 3. **It needs nothing to open.** No external stylesheet, no font, no request.
 *    A page that fetches something is blank in a meeting room.
 * 4. **It is written in the payload's language.** The document says which
 *    language its sentences are in (`locale`), and a Chinese report rendered
 *    under English headings is the mixing the kernel spends effort avoiding —
 *    the refusal advice in the payload is already in that language, and the
 *    labels around it have to be too.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_LOCALE } from './locale.js'
import { OBSERVABILITY_DIMENSIONS, observabilityDimensionLabel } from './observability.js'
import { categoryLabel } from './refusal.js'
import { layout } from './store.js'
import { exists } from './util.js'
import type { ReportPayload } from './report-helpers.js'

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

const INLINE_ICON_SVG =
  '<svg class="mark" viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112" fill="#0F172A"/><circle cx="246" cy="256" r="146" fill="none" stroke="#F8FAFC" stroke-width="28"/><circle cx="246" cy="256" r="94" fill="none" stroke="#38BDF8" stroke-width="26"/><path d="M274 282 L332 340 L432 240" fill="none" stroke="#0F172A" stroke-width="58" stroke-linecap="square" stroke-linejoin="miter" stroke-miterlimit="6"/><path d="M282 290 L332 340 L424 248" fill="none" stroke="#FBBF24" stroke-width="30" stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="6"/></svg>'

/** Text from the store, made safe for the one place a reader will not expect it. */
function esc(value: unknown): string {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (char) => (ESCAPES as Record<string, string>)[char])
}

/** `{name}` substitution, the same shape the panel and the kernel use. */
function fill(template: unknown, params: Record<string, unknown> = {}): string {
  return String(template).replace(/\{(\w+)\}/g, (whole, key) => (params[key] === undefined ? '' : String(params[key])))
}

const rate = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`)

/**
 * The document's own words, per language.
 *
 * They live here rather than in `locale.mjs` because they are this artifact's
 * words — the kernel's terminal view has its own, and a shared table would tie
 * two renderings together that have no reason to change together. The values
 * that come *from* the kernel (category labels, refusal advice) are taken from
 * `refusal.mjs` instead of copied, so a code's meaning has one definition.
 */
const LABELS = {
  en: {
    title: 'nebis report',
    scope: { user: 'user scope', project: 'project scope', team: 'team scope' },
    meta: '{scope} · last {days}d',
    kernel: 'kernel {version} · generated {at} · locale {locale}',
    loop: 'the loop',
    stages: { capture: 'capture', reflection: 'reflection', gate: 'gate', consumption: 'consumption' },
    stage: {
      capture: { value: '{n} turns', detail: '{learnable} learnable ({rate})' },
      reflection: { value: '{n} batches', detail: '{p} productive, {e} empty · {filed} proposals filed' },
      gate: { value: '{n} filed', detail: '{merged} merged ({rate}) · {rejected} rejected · {rolled} rolled back' },
      consumption: { value: '{n} skills', detail: '{read} read ({rate}) · {never} never read · memory {memory} active' },
    },
    extra: { malformed: ' · {n} unreadable', dropped: ' · {n} dropped', forced: ', {n} forced' },
    openBatch: 'an open reflection batch: {id} — {records} record(s), attempt {attempts}, {produced}',
    producedSoFar: '{n} proposal(s) so far',
    producedUnknown: 'produced unknown',
    unplaced: ', {n} could not be placed',
    waiting: 'waiting for a human ({n})',
    nothingWaiting: 'nothing is waiting for a human.',
    verdict: 'verdict',
    proposal: 'proposal',
    claim: 'claim',
    id: 'id',
    wouldPass: 'would pass',
    decided: 'decided in this window',
    decision: 'decision',
    what: 'what',
    when: 'when',
    why: 'why',
    more: '{n} more in this window.',
    buckets: { merged: 'merged', rejected: 'rejected', rolled_back: 'rolled back' },
    forcedTag: 'forced',
    autoMergedTag: 'auto-merged',
    accepted: 'accepted',
    manualRollback: 'rolled back by hand',
    refusals: 'refusals ({n})',
    kindOfNo: 'kind of no',
    code: 'code',
    count: 'count',
    whatToDo: 'what to do',
    unclassified: '{n} refusal(s) matched no known code.',
    history: 'before the retained window',
    historyLine: '{from} … {to} · {records} turns · {learnable} learnable · {batches} batch(es) · {replayRuns} replay run(s)',
    lower: 'these counts are a lower bound',
    warnings: 'files that could not be read',
    tones: { expected: 'expected', defect: 'defect', policy: 'policy', unknown: 'unclassified' },
    scopes: { skill: 'skill', memory: 'memory', preset: 'preset' },
    actions: { add: 'new', amend: 'amend', retire: 'retire', config: 'config' },
    dateUnknown: 'date unknown',
    coverageQueue:
      'the queue holds {days} day(s), from {first}: turns before that were never recorded here or were pruned (the window began {since})',
    coverageUsage: 'the usage log starts at {first}, after the window began',
    coverageBatches: 'the retained batches are newer than this window, so the reflection stage is a lower bound',
    footerWindow: 'window: queue {q}d · replay {r}d · batches {b}d · usage {u}d.',
    footerBody:
      "This file is one rendering of <code>nebis report --json</code> (format {format} v{version}): it carries no script, makes no request, and holds nothing the payload does not. It is not mergeable with another machine's document — the detail is per-identity, which is what the team aggregates exist to avoid.",
    skillAdmissions: 'skill admissions (offline audit)',
    skillAdmissionsSummary:
      '{events} event(s) · {decisions} decision(s) · admitted {admitted} · denied {denied} · excluded {excluded} · unknown {unknown} · exempted {exempted}',
    skillAdmissionsSource:
      'source {file} · sha256 {sha256} · {scanned} record(s) scanned · {admissions} admission event(s) · {outside} outside window',
    skillAdmissionsEvents: 'admission events',
    skillAdmissionsBySkill: 'by skill',
    skillAdmissionsWarnings: 'audit warnings',
    auditTime: 'time',
    auditSource: 'source',
    auditOutcome: 'ok',
    auditSkill: 'skill',
    auditAdmission: 'admission',
    auditReasons: 'reasons',
    auditExemptions: 'exemptions',
    auditLast: 'last',
    auditApprovals: 'approvals',
    auditNone: 'none',
    observability: 'runtime health',
    observabilityOverall: 'overall {status}',
    observabilityDimension: 'dimension',
    observabilityStatus: 'status',
    observabilityCode: 'code',
    observabilityDetail: 'detail',
    observabilityNext: 'next step',
  },
  zh: {
    title: 'nebis 报告',
    scope: { user: '用户存储库', project: '项目存储库', team: '团队存储库' },
    meta: '{scope} · 最近 {days} 天',
    kernel: '内核 {version} · 生成于 {at} · 语言 {locale}',
    loop: '这条循环',
    stages: { capture: '采集', reflection: '反思', gate: '闸门', consumption: '消费' },
    stage: {
      capture: { value: '{n} 轮对话', detail: '{learnable} 条可学（{rate}）' },
      reflection: { value: '{n} 批反思', detail: '{p} 批有产出，{e} 批是空的 · {filed} 条提案' },
      gate: { value: '{n} 条提案', detail: '{merged} 条已合并（{rate}） · {rejected} 条被拒绝 · {rolled} 条被回滚' },
      consumption: { value: '{n} 条技能', detail: '{read} 条被读过（{rate}） · {never} 条没人读过 · 记忆 {memory} 条生效' },
    },
    extra: { malformed: ' · {n} 条读不了', dropped: ' · {n} 条被丢弃', forced: '，其中 {n} 条强制合并' },
    openBatch: '有一个反思批次开着：{id} —— {records} 条记录，已跑 {attempts} 次，{produced}',
    producedSoFar: '已产出 {n} 条提案',
    producedUnknown: '产出未知',
    unplaced: '，另有 {n} 条时间读不出来',
    waiting: '等一个人处理（{n}）',
    nothingWaiting: '没有提案在等人处理。',
    verdict: '判定',
    proposal: '提案',
    claim: '它要做什么',
    id: '编号',
    wouldPass: '可以通过',
    decided: '本窗口的裁决',
    decision: '裁决',
    what: '它要做什么',
    when: '裁决于',
    why: '为什么',
    more: '本窗口内另外 {n} 条。',
    buckets: { merged: '已合并', rejected: '已拒绝', rolled_back: '已回滚' },
    forcedTag: '强制合并',
    autoMergedTag: '自动合并',
    accepted: '已接受',
    manualRollback: '人工回滚',
    refusals: '被拒（{n}）',
    kindOfNo: '哪一类不',
    code: '码',
    count: '条数',
    whatToDo: '可以做什么',
    unclassified: '有 {n} 条拒绝对不上任何已知的码。',
    history: '保留窗口之前',
    historyLine: '{from} … {to} · {records} 轮对话 · {learnable} 条可学 · {batches} 批反思 · {replayRuns} 次回放',
    lower: '这些数字是下限',
    warnings: '读不了的文件',
    tones: { expected: '正常筛选', defect: '证据对不上', policy: '结构性规则', unknown: '未归类' },
    scopes: { skill: '技能', memory: '记忆', preset: '预设' },
    actions: { add: '新建', amend: '改写', retire: '停用', config: '配置' },
    dateUnknown: '日期未知',
    coverageQueue: '队列里有 {days} 天数据，从 {first} 起：更早的对话没有记进这里，或已被清理（窗口从 {since} 开始）',
    coverageUsage: '使用记录从 {first} 起，晚于窗口开始',
    coverageBatches: '仍在保留期内的批次比这个窗口新，所以反思这一步只是下限',
    footerWindow: '窗口：队列 {q} 天 · 回放 {r} 天 · 批次 {b} 天 · 使用 {u} 天。',
    footerBody:
      '这个文件是 <code>nebis report --json</code> 的一次渲染（格式 {format} v{version}）：它不含脚本、不发起请求，也不包含 payload 里没有的东西。它不能与另一台机器的文档合并——明细是身份级的，团队聚合正是为了不合并身份。',
    skillAdmissions: '技能准入审计（离线）',
    skillAdmissionsSummary:
      '{events} 条事件 · {decisions} 条决策 · 准入 {admitted} · 拒绝 {denied} · 排除 {excluded} · 未知 {unknown} · 豁免 {exempted}',
    skillAdmissionsSource:
      '来源 {file} · sha256 {sha256} · 扫描 {scanned} 条记录 · {admissions} 条准入事件 · 窗口外 {outside} 条',
    skillAdmissionsEvents: '准入事件',
    skillAdmissionsBySkill: '按技能汇总',
    skillAdmissionsWarnings: '审计警告',
    auditTime: '时间',
    auditSource: '来源',
    auditOutcome: '结果',
    auditSkill: '技能',
    auditAdmission: '准入',
    auditReasons: '原因',
    auditExemptions: '豁免',
    auditLast: '最近',
    auditApprovals: '审批',
    auditNone: '无',
    observability: '运行时健康',
    observabilityOverall: '总体 {status}',
    observabilityDimension: '维度',
    observabilityStatus: '状态',
    observabilityCode: '代码',
    observabilityDetail: '说明',
    observabilityNext: '下一步',
  },
}

type ReportLabels = typeof LABELS.en

/** The words for a report, in the language the payload says it is written in. */
export function labelsFor(locale: string): ReportLabels {
  const table = LABELS as Record<string, ReportLabels>
  return table[locale] ?? table[DEFAULT_LOCALE]
}

function scopeWord(labels: ReportLabels, scope: string | null | undefined): string {
  return (labels.scopes as Record<string, string>)[scope ?? ''] ?? String(scope ?? '')
}

function actionWord(labels: ReportLabels, action: string | null | undefined): string {
  return (labels.actions as Record<string, string>)[action ?? ''] ?? String(action ?? '')
}

/**
 * The page, from the report payload.
 *
 * The four stages stay four cards and are never divided by each other: they do
 * not share a unit, and a written page that implied a narrowing funnel would be
 * the shape `report` exists to refuse to draw.
 */
export function renderReportHtml(report: ReportPayload): string {
  const { capture, reflection, gate, consumption, coverage, history } = report
  const locale = report.locale ?? DEFAULT_LOCALE
  const labels = labelsFor(locale)
  const stage = labels.stage
  const extra = labels.extra

  const stages = [
    [
      labels.stages.capture,
      fill(stage.capture.value, { n: capture.records }),
      fill(stage.capture.detail, { learnable: capture.learnable, rate: rate(capture.learnableRate) }) +
        (capture.malformed > 0 ? fill(extra.malformed, { n: capture.malformed }) : '') +
        (capture.dropped.total > 0 ? fill(extra.dropped, { n: capture.dropped.total }) : ''),
    ],
    [
      labels.stages.reflection,
      fill(stage.reflection.value, { n: reflection.batches.closed }),
      fill(stage.reflection.detail, {
        p: reflection.batches.productive,
        e: reflection.batches.empty,
        filed: reflection.proposalsFiled,
      }),
    ],
    [
      labels.stages.gate,
      fill(stage.gate.value, { n: gate.filed }),
      fill(stage.gate.detail, {
        merged: gate.merged.total,
        rate: rate(gate.merged.acceptRate),
        rejected: gate.rejected.total,
        rolled: gate.rolledBack.total,
      }) + (gate.merged.forced > 0 ? fill(extra.forced, { n: gate.merged.forced }) : ''),
    ],
    [
      labels.stages.consumption,
      fill(stage.consumption.value, { n: consumption.skills.total }),
      fill(stage.consumption.detail, {
        read: consumption.skills.read,
        rate: rate(consumption.skills.readRate),
        never: consumption.skills.neverRead.length,
        memory: consumption.memory.active,
      }),
    ],
  ]
  const stageCards = stages
    .map(
      ([name, value, detail]) =>
        `<div class="stage"><b>${esc(name)}</b><span class="n">${esc(value)}</span><div class="d">${esc(detail)}</div></div>`,
    )
    .join('\n    ')

  const open = reflection.batch
  const produced =
    open === null || open === undefined
      ? ''
      : open.produced === null
        ? labels.producedUnknown
        : fill(labels.producedSoFar, { n: open.produced })
  const openLine =
    open === null || open === undefined
      ? ''
      : `<p class="note">${esc(
          fill(labels.openBatch, {
            id: open.id,
            records: open.records,
            attempts: open.attempts,
            produced,
          }) + (open.producedUnknown !== null && open.producedUnknown > 0 ? fill(labels.unplaced, { n: open.producedUnknown }) : ''),
        )}</p>`

  const pendingTable =
    gate.pending.rows.length === 0
      ? `<p class="note">${esc(labels.nothingWaiting)}</p>`
      : `<table>
    <thead><tr><th>${esc(labels.verdict)}</th><th>${esc(labels.proposal)}</th><th>${esc(labels.claim)}</th><th>${esc(labels.id)}</th></tr></thead>
    <tbody>
    ${gate.pending.rows
      .map(
        (pending) =>
          `<tr><td class="${pending.veto === null ? 'pass' : 'refused'}">` +
          `${esc(pending.veto === null ? labels.wouldPass : `${pending.veto.type} ${pending.veto.code}`)}</td>` +
          `<td>${esc(scopeWord(labels, pending.scope))}/${esc(actionWord(labels, pending.action))} <code>${esc(pending.target)}</code></td>` +
          `<td>${esc(pending.claim ?? '')}</td><td><code>${esc(pending.id)}</code></td></tr>`,
      )
      .join('\n    ')}
    </tbody>
  </table>`

  const recentTable =
    gate.recent.rows.length === 0
      ? ''
      : `<h2>${esc(labels.decided)}</h2>
  <table>
    <thead><tr><th>${esc(labels.decision)}</th><th>${esc(labels.what)}</th><th>${esc(labels.when)}</th><th>${esc(labels.why)}</th></tr></thead>
    <tbody>
    ${gate.recent.rows
      .map((recent) => {
        // Why, in the form that is true: the person's words when a person refused
        // it, the kernel's code when the kernel did. `manual` is the kernel's name
        // for "a human did it" — printing it where the sentence that was actually
        // written exists loses the only useful field, and older proposals record no
        // `reasonSource`, so the code is what says it was a person.
        const human = recent.reasonSource === 'human' || (recent.reasonSource === null && recent.code === 'manual')
        // Three buckets answer "why" differently, and only one of them is a refusal:
        // a merge was accepted, a rollback was a person stopping it, and a refusal has
        // either the person's sentence or the kernel's code.
        const why =
          recent.bucket === 'merged'
            ? labels.accepted
            : recent.bucket === 'rolled_back'
              ? recent.reason === null || recent.reason === undefined || recent.reason === 'manual'
                ? labels.manualRollback
                : recent.reason
              : human && typeof recent.reason === 'string' && recent.reason !== ''
                ? recent.reason
                : (recent.code ?? recent.reason ?? '')
        return (
          `<tr><td>${esc((labels.buckets as Record<string, string>)[recent.bucket] ?? recent.bucket)}</td>` +
          `<td>${esc(scopeWord(labels, recent.scope))}/${esc(actionWord(labels, recent.action))} <code>${esc(recent.target)}</code></td>` +
          `<td>${esc(recent.at === null ? labels.dateUnknown : String(recent.at).slice(0, 10))}</td>` +
          `<td>${esc(why)}${recent.forced ? ` (${esc(recent.autoMerged ? labels.autoMergedTag : labels.forcedTag)})` : ''}</td></tr>`
        )
      })
      .join('\n    ')}
    </tbody>
  </table>
  ${gate.recent.more > 0 ? `<p class="note">${esc(fill(labels.more, { n: gate.recent.more }))}</p>` : ''}`

  const refusals =
    gate.rejected.byCode.length === 0
      ? ''
      : `<h2>${esc(fill(labels.refusals, { n: gate.rejected.total }))}</h2>
  <table>
    <thead><tr><th>${esc(labels.kindOfNo)}</th><th>${esc(labels.code)}</th><th>${esc(labels.count)}</th><th>${esc(labels.whatToDo)}</th></tr></thead>
    <tbody>
    ${gate.rejected.byCode
      .map(
        (refused) =>
          `<tr><td>${esc(categoryLabel(refused.category, { locale }))} · ${esc(labels.tones[refused.tone] ?? refused.tone)}</td>` +
          // A person's refusal has the code `manual`, which is the kernel's word
          // for "a human did it" — the row's kind already says that, and a code is a
          // stable name for a rule, not for a person.
          `<td>${refused.category === 'manual' ? '—' : `<code>${esc(refused.code)}</code>`}</td>` +
          `<td>${esc(refused.count)}</td><td>${esc(refused.advice ?? '')}</td></tr>`,
      )
      .join('\n    ')}
    </tbody>
  </table>
  ${gate.rejected.unclassified > 0 ? `<p class="note">${esc(fill(labels.unclassified, { n: gate.rejected.unclassified }))}</p>` : ''}`

  const historyLine =
    history.days > 0
      ? `<h2>${esc(labels.history)}</h2>
  <p class="note">${esc(
    fill(labels.historyLine, {
      from: history.from,
      to: history.to,
      records: history.records,
      learnable: history.learnable,
      batches: history.batches,
      replayRuns: history.replayRuns,
    }),
  )}</p>`
      : ''

  // A pruned window is not an empty one, and the sentence has to be on the page:
  // the counts above are what is still retained, not what happened.
  const caveats: string[] = []
  const sinceDay = String(report.since).slice(0, 10)
  if (coverage.queue.complete === false) {
    caveats.push(
      fill(labels.coverageQueue, {
        days: coverage.queue.days,
        first: coverage.queue.firstDay,
        since: sinceDay,
      }),
    )
  }
  if (coverage.usage.complete === false) caveats.push(fill(labels.coverageUsage, { first: String(coverage.usage.first).slice(0, 10) }))
  if (coverage.batches.complete === false) caveats.push(labels.coverageBatches)
  const caveatBlock =
    caveats.length === 0
      ? ''
      : `<div class="caveats"><b>${esc(labels.lower)}</b><ul>${caveats
          .map((line) => `<li>${esc(line)}</li>`)
          .join('')}</ul></div>`

  const observability = report.observability
  const observabilityBlock = observability
    ? `<h2>${esc(labels.observability)} · ${esc(fill(labels.observabilityOverall, { status: observability.overallHealth }))}</h2>
  <p class="note"><code>${esc(observability.schema)}</code> · ${esc(observability.scope)} · ${esc(observability.generatedAt)}</p>
  <table>
    <thead><tr><th>${esc(labels.observabilityDimension)}</th><th>${esc(labels.observabilityStatus)}</th><th>${esc(labels.observabilityCode)}</th><th>${esc(labels.observabilityDetail)}</th><th>${esc(labels.observabilityNext)}</th></tr></thead>
    <tbody>
    ${OBSERVABILITY_DIMENSIONS.map((key) => {
      const entry = observability.dimensions[key]
      return `<tr><td><code>${esc(key)}</code> · ${esc(observabilityDimensionLabel(key, { zh: locale === 'zh' }))}</td>` +
        `<td>${esc(entry.status)}</td><td><code>${esc(entry.code)}</code></td>` +
        `<td>${esc(entry.summary)}</td><td>${entry.nextCommand ? `<code>${esc(entry.nextCommand)}</code>` : '—'}</td></tr>`
    }).join('\n    ')}
    </tbody>
  </table>`
    : ''

  const warnings =
    report.warnings.length === 0
      ? ''
      : `<h2>${esc(labels.warnings)}</h2><ul>${report.warnings.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`

  const admissions = report.skillAdmissions
  const skillAdmissions = admissions
    ? (() => {
        const sa = admissions
        const rows = sa.events
          .flatMap((event) =>
            event.decisions.map((decision) => {
              const exemptions = (decision.exemptions ?? [])
                .map(
                  (entry) =>
                    `${entry.code} by ${entry.approvedBy} (${entry.approvedAt}..${entry.expiresAt}${entry.ticket ? `, ${entry.ticket}` : ''})`,
                )
                .join('; ')
              return `<tr><td>${esc(event.ts ?? labels.dateUnknown)}<br>` +
                `<span class="note">team=${esc(event.teamId ?? '—')} · policy=${esc(event.policyHash ?? '—')}</span></td>` +
                `<td>${esc(event.source ?? 'unknown')}</td><td>${event.ok ? 'true' : 'false'}</td>` +
                `<td><code>${esc(decision.skill)}</code></td><td>${esc(decision.admission)}</td>` +
                `<td>${esc(decision.reasons.length ? decision.reasons.join(', ') : '—')}</td>` +
                `<td>${esc(exemptions || '—')}</td></tr>`
            }),
          )
          .join('\n    ')
        const skillRows = sa.bySkill
          .map(
            (row) =>
              `<tr><td><code>${esc(row.skill)}</code></td>` +
              `<td>${esc(`${row.admitted}/${row.denied}/${row.excluded}/${row.unknown}`)}</td>` +
              `<td>${esc(row.lastAdmission)}${row.lastTs ? ` @ ${esc(row.lastTs)}` : ''}</td>` +
              `<td>${esc(row.reasons.length ? row.reasons.map((entry) => `${entry.code}×${entry.count}`).join(', ') : '—')}</td>` +
              `<td>${esc(row.exemptions.length ? row.exemptions.map((entry) => `${entry.code}×${entry.count} by ${entry.approvedBy} (${entry.expiresAt})`).join('; ') : '—')}</td></tr>`,
          )
          .join('\n    ')
        const auditWarnings =
          sa.warnings.length === 0
            ? ''
            : `<h3>${esc(labels.skillAdmissionsWarnings)}</h3><ul>${sa.warnings
                .map((entry) => `<li>${esc(`${entry.code}${entry.line ? ` (line ${entry.line})` : ''}: ${entry.detail}`)}</li>`)
                .join('')}</ul>`
        return `<h2>${esc(labels.skillAdmissions)}</h2>
<p class="note">${esc(
          fill(labels.skillAdmissionsSummary, {
            events: sa.summary.events,
            decisions: sa.summary.decisions,
            admitted: sa.summary.admitted,
            denied: sa.summary.denied,
            excluded: sa.summary.excluded,
            unknown: sa.summary.unknown,
            exempted: sa.summary.exemptedDecisions,
          }),
        )}</p>
<p class="note">${esc(
          fill(labels.skillAdmissionsSource, {
            file: sa.source.file,
            sha256: sa.source.sha256 ?? labels.auditNone,
            scanned: sa.source.eventsScanned,
            admissions: sa.source.admissionEvents,
            outside: sa.source.outsideWindow,
          }),
        )}</p>
<h3>${esc(labels.skillAdmissionsEvents)}</h3>
<table>
  <thead><tr><th>${esc(labels.auditTime)}</th><th>${esc(labels.auditSource)}</th><th>${esc(labels.auditOutcome)}</th><th>${esc(labels.auditSkill)}</th><th>${esc(labels.auditAdmission)}</th><th>${esc(labels.auditReasons)}</th><th>${esc(labels.auditExemptions)}</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<h3>${esc(labels.skillAdmissionsBySkill)}</h3>
<table>
  <thead><tr><th>${esc(labels.auditSkill)}</th><th>admitted/denied/excluded/unknown</th><th>${esc(labels.auditLast)}</th><th>${esc(labels.auditReasons)}</th><th>${esc(labels.auditApprovals)}</th></tr></thead>
  <tbody>${skillRows}</tbody>
</table>
${auditWarnings}`
      })()
    : ''

  const footerWindow = esc(
    fill(labels.footerWindow, {
      q: report.retention.queue,
      r: report.retention.replay,
      b: report.retention.batches,
      u: report.retention.usage,
    }),
  )
  // The one place a literal HTML tag is written into the page on purpose: it names
  // the command, and the command is this artifact's whole provenance.
  const footerBody = fill(labels.footerBody, {
    format: esc(report.format),
    version: esc(report.formatVersion),
  })

  return `<!doctype html>
<html lang="${esc(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(labels.title)} · ${esc((labels.scope as Record<string, string>)[report.store.scope] ?? report.store.scope)} · ${esc(String(report.generatedAt).slice(0, 10))}</title>
<style>
  :root{color-scheme:light dark;--ink:#1f2328;--muted:#5b6470;--faint:#8a929c;--line:#e3e6ea;--bg:#ffffff;--panel:#f6f7f9;--keep:#16a34a;--loss:#dc2626;--warn:#d97706}
  @media (prefers-color-scheme:dark){:root{--ink:#e8eaed;--muted:#b3b9c2;--faint:#8a929c;--line:#33373d;--bg:#16171a;--panel:#1e2024}}
  *{box-sizing:border-box}
  body{margin:0;padding:28px 22px 40px;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif}
  main{max-width:920px;margin:0 auto}
  .head{display:flex;align-items:center;gap:10px;margin:0 0 4px}
  .mark{width:24px;height:24px;border-radius:6px;flex:none}
  h1{font-size:20px;margin:0}
  h2{font-size:14px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin:26px 0 8px}
  .sub{color:var(--muted);font-size:13px;margin:0}
  .stages{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0 0}
  .stage{flex:1 1 190px;min-width:170px;border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--panel)}
  .stage b{display:block;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--faint);margin-bottom:5px}
  .stage .n{font-size:20px;font-weight:600}
  .stage .d{font-size:12px;color:var(--muted)}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--faint);font-weight:600}
  code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--panel);padding:1px 4px;border-radius:4px}
  .pass{color:var(--keep)}.refused{color:var(--loss)}
  .note{color:var(--muted);font-size:12.5px}
  .caveats{margin:16px 0 0;padding:10px 12px;border-left:3px solid var(--warn);background:var(--panel);font-size:13px}
  ul{margin:6px 0 0;padding-left:18px}
  footer{margin-top:34px;padding-top:12px;border-top:1px solid var(--line);color:var(--faint);font-size:12px}
</style>
</head>
<body><main>
<div class="head">${INLINE_ICON_SVG}<h1>${esc(labels.title)}</h1></div>
<p class="sub">${esc(
    fill(labels.meta, {
      scope: (labels.scope as Record<string, string>)[report.store.scope] ?? report.store.scope,
      days: report.days,
    }),
  )}<br>
${esc(fill(labels.kernel, { version: report.kernel.version, at: report.generatedAt, locale }))}</p>

<h2>${esc(labels.loop)}</h2>
<div class="stages">
    ${stageCards}
</div>

${observabilityBlock}

${openLine}

<h2>${esc(fill(labels.waiting, { n: gate.pending.total }))}</h2>
${pendingTable}

${recentTable}

${refusals}

${historyLine}

${caveatBlock}

${warnings}

${skillAdmissions}

<footer>
${footerWindow}
${footerBody}
</footer>
</main></body></html>
`
}

/** A file name that sorts by time and cannot collide with a second write. */
function reportFileName(report: ReportPayload, at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp =
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  return `report-${stamp}-${report.store.scope}.html`
}

/**
 * Write the page where it can be taken away, and say where.
 *
 * `reports/` has no other writer: `gc` prunes files there after
 * `REPORT_RETENTION_DAYS` and leaves directories alone. An existing name is
 * never overwritten — a second run in the same second gets a suffix, because the
 * file somebody is about to send must not change under them.
 */
export function writeReport(
  report: ReportPayload,
  { cwd = process.cwd(), home = os.homedir(), now = new Date() }: { cwd?: string; home?: string; now?: Date } = {},
): { path: string; bytes: number } {
  const dir = layout(report.store.scope, { cwd, home }).reports
  fs.mkdirSync(dir, { recursive: true })
  const base = reportFileName(report, now)
  let file = path.join(dir, base)
  let suffix = 1
  while (exists(file)) {
    suffix += 1
    file = path.join(dir, base.replace(/\.html$/, `-${suffix}.html`))
  }
  const body = renderReportHtml(report)
  fs.writeFileSync(file, body)
  return { path: file, bytes: Buffer.byteLength(body, 'utf8') }
}
