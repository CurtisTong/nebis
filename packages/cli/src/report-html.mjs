/**
 * The report as one self-contained HTML file: the artifact a person carries.
 *
 * `nebis report` has two views already — the payload (`--json`) and the terminal
 * text. What it did not have is a file that survives leaving the terminal, which
 * is the point of the M3 line in `docs/loop-visibility.zh-CN.md` ("领导会前拿到
 * 一页纸"). This module renders that file from the payload and nothing else.
 *
 * Three rules, for the same reasons `report.mjs` has them:
 *
 * 1. **Every number in the page is a field of the payload.** A takeaway document
 *    that disagreed with the terminal would be worse than no document, because
 *    only one of them can be right and neither says which.
 * 2. **Nothing is trusted.** Claims, targets and session ids come from
 *    transcripts, and this file is opened by somebody who was not watching the
 *    loop. Everything is escaped, and the page carries no script at all.
 * 3. **It needs nothing to open.** No external stylesheet, no font, no request.
 *    A page that fetches something is blank in a meeting room.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { DEFAULT_LOCALE } from './locale.mjs'
import { layout } from './store.mjs'
import { exists } from './util.mjs'

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

/** Text from the store, made safe for the one place a reader will not expect it. */
function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (char) => ESCAPES[char])
}

const rate = (value) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`)

/**
 * The page, from the report payload.
 *
 * The four stages stay four cards and are never divided by each other: they do
 * not share a unit, and a written page that implied a narrowing funnel would be
 * the shape `report` exists to refuse to draw.
 */
export function renderReportHtml(report) {
  const { capture, reflection, gate, consumption, coverage, history } = report
  const locale = report.locale ?? DEFAULT_LOCALE
  const stages = [
    [
      'capture',
      `${capture.records} turns`,
      `${capture.learnable} learnable (${rate(capture.learnableRate)})` +
        (capture.malformed > 0 ? ` · ${capture.malformed} unreadable` : '') +
        (capture.dropped.total > 0 ? ` · ${capture.dropped.total} dropped` : ''),
    ],
    [
      'reflection',
      `${reflection.batches.closed} batches`,
      `${reflection.batches.productive} productive, ${reflection.batches.empty} empty · ${reflection.proposalsFiled} proposals filed`,
    ],
    [
      'gate',
      `${gate.filed} filed`,
      `${gate.merged.total} merged (${rate(gate.merged.acceptRate)})` +
        (gate.merged.forced > 0 ? `, ${gate.merged.forced} forced` : '') +
        ` · ${gate.rejected.total} rejected · ${gate.rolledBack.total} rolled back`,
    ],
    [
      'consumption',
      `${consumption.skills.total} skills`,
      `${consumption.skills.read} read (${rate(consumption.skills.readRate)}) · ` +
        `${consumption.skills.neverRead.length} never read · memory ${consumption.memory.active} active`,
    ],
  ]
  const stageCards = stages
    .map(
      ([name, value, detail]) =>
        `<div class="stage"><b>${esc(name)}</b><span class="n">${esc(value)}</span><div class="d">${esc(detail)}</div></div>`,
    )
    .join('\n    ')

  const open = reflection.batch
  const openLine =
    open === null || open === undefined
      ? ''
      : `<p class="note">an open reflection batch: <code>${esc(open.id)}</code> — ${esc(open.records)} record(s), ` +
        `attempt ${esc(open.attempts)}, ` +
        (open.produced === null ? 'produced unknown' : `${esc(open.produced)} proposal(s) so far`) +
        (open.producedUnknown > 0 ? `, ${esc(open.producedUnknown)} could not be placed` : '') +
        '</p>'

  const pendingTable =
    gate.pending.rows.length === 0
      ? '<p class="note">nothing is waiting for a human.</p>'
      : `<table>
    <thead><tr><th>verdict</th><th>proposal</th><th>claim</th><th>id</th></tr></thead>
    <tbody>
    ${gate.pending.rows
      .map(
        (pending) =>
          `<tr><td class="${pending.veto === null ? 'pass' : 'refused'}">` +
          `${esc(pending.veto === null ? 'would pass' : `${pending.veto.type} ${pending.veto.code}`)}</td>` +
          `<td>${esc(pending.scope)}/${esc(pending.action)} <code>${esc(pending.target)}</code></td>` +
          `<td>${esc(pending.claim ?? '')}</td><td><code>${esc(pending.id)}</code></td></tr>`,
      )
      .join('\n    ')}
    </tbody>
  </table>`

  const recentTable =
    gate.recent.rows.length === 0
      ? ''
      : `<h2>decided in this window</h2>
  <table>
    <thead><tr><th>decision</th><th>what</th><th>when</th><th>why</th></tr></thead>
    <tbody>
    ${gate.recent.rows
      .map(
        (recent) =>
          `<tr><td>${esc(recent.bucket)}</td>` +
          `<td>${esc(recent.scope)}/${esc(recent.action)} <code>${esc(recent.target)}</code></td>` +
          `<td>${esc(recent.at === null ? 'date unknown' : String(recent.at).slice(0, 10))}</td>` +
          `<td>${esc(recent.code ?? recent.reason ?? '')}${recent.forced ? ` (${esc(recent.autoMerged ? 'auto-merged' : 'forced')})` : ''}</td></tr>`,
      )
      .join('\n    ')}
    </tbody>
  </table>
  ${gate.recent.more > 0 ? `<p class="note">${esc(gate.recent.more)} more in this window.</p>` : ''}`

  const refusals =
    gate.rejected.byCode.length === 0
      ? ''
      : `<h2>refusals (${esc(gate.rejected.total)})</h2>
  <table>
    <thead><tr><th>kind of no</th><th>code</th><th>count</th><th>what to do</th></tr></thead>
    <tbody>
    ${gate.rejected.byCode
      .map(
        (refused) =>
          `<tr><td>${esc(refused.category)} · ${esc(refused.tone)}</td><td><code>${esc(refused.code)}</code></td>` +
          `<td>${esc(refused.count)}</td><td>${esc(refused.advice ?? '')}</td></tr>`,
      )
      .join('\n    ')}
    </tbody>
  </table>
  ${gate.rejected.unclassified > 0 ? `<p class="note">${esc(gate.rejected.unclassified)} refusal(s) matched no known code.</p>` : ''}`

  const historyLine =
    history.days > 0
      ? `<h2>before the retained window</h2>
  <p class="note">${esc(history.from)} … ${esc(history.to)} · ${esc(history.records)} turns · ` +
        `${esc(history.learnable)} learnable · ${esc(history.batches)} batch(es) · ${esc(history.replayRuns)} replay run(s)</p>`
      : ''

  // A pruned window is not an empty one, and the sentence has to be on the page:
  // the counts above are what is still retained, not what happened.
  const caveats = []
  const sinceDay = String(report.since).slice(0, 10)
  if (coverage.queue.complete === false) {
    caveats.push(
      `the queue holds ${coverage.queue.days} day(s), from ${coverage.queue.firstDay}: turns before that were never ` +
        `recorded here or were pruned (the window began ${sinceDay})`,
    )
  }
  if (coverage.usage.complete === false) {
    caveats.push(`the usage log starts at ${String(coverage.usage.first).slice(0, 10)}, after the window began`)
  }
  if (coverage.batches.complete === false) {
    caveats.push('the retained batches are newer than this window, so the reflection stage is a lower bound')
  }
  const caveatBlock =
    caveats.length === 0
      ? ''
      : `<div class="caveats"><b>these counts are a lower bound</b><ul>${caveats
          .map((line) => `<li>${esc(line)}</li>`)
          .join('')}</ul></div>`

  const warnings =
    report.warnings.length === 0
      ? ''
      : `<h2>files that could not be read</h2><ul>${report.warnings.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>`

  return `<!doctype html>
<html lang="${esc(locale)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>nebis report · ${esc(report.store.scope)} scope · ${esc(String(report.generatedAt).slice(0, 10))}</title>
<style>
  :root{color-scheme:light dark;--ink:#1f2328;--muted:#5b6470;--faint:#8a929c;--line:#e3e6ea;--bg:#ffffff;--panel:#f6f7f9;--keep:#16a34a;--loss:#dc2626;--warn:#d97706}
  @media (prefers-color-scheme:dark){:root{--ink:#e8eaed;--muted:#b3b9c2;--faint:#8a929c;--line:#33373d;--bg:#16171a;--panel:#1e2024}}
  *{box-sizing:border-box}
  body{margin:0;padding:28px 22px 40px;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif}
  main{max-width:920px;margin:0 auto}
  h1{font-size:20px;margin:0 0 4px}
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
<h1>nebis report</h1>
<p class="sub">${esc(report.store.scope)} scope · last ${esc(report.days)}d · ${esc(report.store.path)}<br>
kernel ${esc(report.kernel.version)} · generated ${esc(report.generatedAt)} · locale ${esc(locale)}</p>

<h2>the loop</h2>
<div class="stages">
    ${stageCards}
</div>

${openLine}

<h2>waiting for a human (${esc(gate.pending.total)})</h2>
${pendingTable}

${recentTable}

${refusals}

${historyLine}

${caveatBlock}

${warnings}

<footer>
window: queue ${esc(report.retention.queue)}d · replay ${esc(report.retention.replay)}d · batches ${esc(report.retention.batches)}d · usage ${esc(report.retention.usage)}d.
This file is one rendering of <code>nebis report --json</code> (format ${esc(report.format)} v${esc(report.formatVersion)}):
it carries no script, makes no request, and holds nothing the payload does not. It is not mergeable with another
machine's document — the detail is per-identity, which is what the team aggregates exist to avoid.
</footer>
</main></body></html>
`
}

/** A file name that sorts by time and cannot collide with a second write. */
function reportFileName(report, at) {
  const pad = (value) => String(value).padStart(2, '0')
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
export function writeReport(report, { cwd = process.cwd(), home = os.homedir(), now = new Date() } = {}) {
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
