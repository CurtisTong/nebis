/**
 * The team ledger as one self-contained HTML page: the artifact that goes up.
 *
 * `renderTeam` prints the same account for a terminal. What a 路演 or a 上报
 * needs is a file that survives leaving the terminal — one page, no script, no
 * network, and every number traceable to a field of the ledger JSON. This module
 * is that page, and only that page: it reads the document `merge` built and
 * renders it, so it cannot disagree with `--json`.
 *
 * Nothing in it is trusted. Project labels, machine labels and adapter ids come
 * from the reports, which came from other machines, so everything is escaped and
 * the page carries no script at all.
 */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function esc(value) {
  return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (char) => ESCAPES[char])
}

const pct = (value) => (value === null || value === undefined ? 'n/a' : `${(Number(value) * 100).toFixed(1)}%`)

const MARKS = {
  met: '✓',
  below: '✗',
  partial: '~',
  measured: '·',
  'lower-bound': '!',
  'not-carried': '–',
}

const STYLE = `
  :root{color-scheme:light dark;--ink:#1f2328;--muted:#5b6470;--faint:#8a929c;--line:#e3e6ea;--bg:#ffffff;--panel:#f6f7f9;--keep:#16a34a;--loss:#dc2626;--warn:#d97706}
  @media (prefers-color-scheme:dark){:root{--ink:#e8eaed;--muted:#b3b9c2;--faint:#8a929c;--line:#33373d;--bg:#16171a;--panel:#1e2024}}
  *{box-sizing:border-box}
  body{margin:0;padding:28px 22px 40px;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB",sans-serif}
  main{max-width:960px;margin:0 auto}
  h1{font-size:20px;margin:0 0 4px}
  h2{font-size:14px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin:26px 0 8px}
  .sub{color:var(--muted);font-size:13px;margin:0}
  .cards{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0 0}
  .card{flex:1 1 190px;min-width:170px;border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--panel)}
  .card b{display:block;font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--faint);margin-bottom:5px}
  .card .n{font-size:20px;font-weight:600}
  .card .d{font-size:12px;color:var(--muted)}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--faint);font-weight:600}
  th.num{text-align:right}
  td.num{text-align:right;font-variant-numeric:tabular-nums}
  code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--panel);padding:1px 4px;border-radius:4px}
  .note{color:var(--muted);font-size:12.5px}
  .lower{margin:16px 0 0;padding:10px 12px;border-left:3px solid var(--warn);background:var(--panel);font-size:13px}
  .met{color:var(--keep)}.below{color:var(--loss)}.lower-bound{color:var(--warn)}
  ul{margin:6px 0 0;padding-left:18px}
  footer{margin-top:34px;padding-top:12px;border-top:1px solid var(--line);color:var(--faint);font-size:12px}
`

function table(headers, rows, { numeric = [] } = {}) {
  const head = headers.map((header, index) => `<th${numeric.includes(index) ? ' class="num"' : ''}>${esc(header)}</th>`).join('')
  const body = rows
    .map(
      (row) =>
        `<tr>${row
          .map((cell, index) => `<td${numeric.includes(index) ? ' class="num"' : ''}>${cell}</td>`)
          .join('')}</tr>`,
    )
    .join('\n    ')
  return `<table>
    <thead><tr>${head}</tr></thead>
    <tbody>
    ${body}
    </tbody>
  </table>`
}

/**
 * The page, from the ledger document.
 *
 * Every number is a field of `ledger`; nothing is recomputed except the two
 * ratios the terminal view also prints, and those are `pct()` of a field the
 * ledger carries.
 */
export function renderLedgerHtml(ledger) {
  const sources = Array.isArray(ledger.sources) ? ledger.sources : []
  const refusals = Array.isArray(ledger.refusals) ? ledger.refusals : []
  const kernels = [...new Set(sources.map((source) => source.kernel).filter((value) => typeof value === 'string'))]
  const team = ledger.team ?? null
  const window = ledger.window ?? {}

  const header = `<h1>nebis team ledger</h1>
<p class="sub">generated ${esc(ledger.generatedAt)} · window ${esc(window.days)}d from ${esc(window.since)} · ` +
    `${sources.length} report(s) · kernel ${esc(kernels.join(', ') || '—')}</p>`

  if (team === null) {
    return page(
      esc(ledger.format),
      header +
        `<div class="lower"><b>no team account</b> — the reports cover more than one scope or window, so they are not one measurement.
    <p class="note">Merge reports produced with one window and one scope (<code>--days</code> / <code>--scope</code>).</p></div>` +
        refusalsBlock(refusals),
    )
  }

  const records = team.records ?? {}
  const skills = team.skills ?? {}
  const proposals = team.proposals ?? {}
  const agents = Array.isArray(team.agents) ? team.agents : []
  const trend = Array.isArray(team.trend) ? team.trend : []
  const decay = team.decay ?? {}
  const neverRead = Array.isArray(skills.neverRead) ? skills.neverRead : []

  const cards = [
    ['records', records.total ?? 0, `${records.learnable ?? 0} learnable (${pct((records.learnable ?? 0) / Math.max(1, records.total ?? 0))})`],
    ['skills', skills.total ?? 0, `${skills.read ?? 0} read · ${neverRead.length} never read`],
    ['retained proposals', (proposals.merged ?? 0) + (proposals.rejected ?? 0) + (proposals.rolled_back ?? 0), `merged ${proposals.merged ?? 0} · rejected ${proposals.rejected ?? 0} · rolled back ${proposals.rolled_back ?? 0}`],
    ['accept rate', pct(proposals.acceptRate), `S1 ${records.signals?.S1 ?? 0} · S2 ${records.signals?.S2 ?? 0} · S3 ${records.signals?.S3 ?? 0}`],
  ]
  const cardHtml = cards
    .map(([label, value, detail]) => `<div class="card"><b>${esc(label)}</b><span class="n">${esc(value)}</span><div class="d">${esc(detail)}</div></div>`)
    .join('\n    ')

  const trendBlock =
    trend.length === 0
      ? '<p class="note">no weeks in the window.</p>'
      : table(
          ['week', 'records', 'learnable', 'merges', 'rollbacks'],
          trend.map((row) => [esc(row.week), esc(row.records), esc(row.learnable), esc(row.merges), esc(row.rollbacks)]),
          { numeric: [1, 2, 3, 4] },
        )

  const agentBlock =
    agents.length === 0
      ? '<p class="note">no adapter recorded.</p>'
      : table(
          ['adapter', 'records', 'failed', 'dropped', 'learnable', 'learnable rate', 'verified'],
          agents.map((row) => [
            esc(row.tool),
            esc(row.records),
            esc(row.failed),
            esc(row.dropped),
            esc(row.learnable),
            esc(pct(row.learnableRate)),
            esc(`${row.verified ?? 0}/4`),
          ]),
          { numeric: [1, 2, 3, 4, 5, 6] },
        )

  const decayLine = `<p class="note">fresh ≤30d ${esc((decay.fresh ?? []).length)} · aging 31–90d ${esc((decay.aging ?? []).length)} · ` +
    `dormant &gt;90d ${esc((decay.dormant ?? []).length)} · never ${esc((decay.never ?? []).length)} — decay is recomputed against the collector clock.</p>`

  const evidenceRows = (Array.isArray(ledger.evidence) ? ledger.evidence : []).map((item) => {
    const value =
      item.value === null || item.value === undefined
        ? 'n/a'
        : typeof item.value === 'object'
          ? Object.entries(item.value)
              .map(([key, inner]) => `${key}=${inner ?? 'n/a'}`)
              .join(' ')
          : String(item.value)
    const mark = MARKS[item.status] ?? ''
    return [
      `<span class="${esc(item.status)}">${esc(mark)} ${esc(item.status)}</span>`,
      esc(item.label),
      esc(value),
      `<code>${esc(item.source)}</code>${item.note ? `<div class="note">${esc(item.note)}</div>` : ''}`,
    ]
  })
  const evidenceBlock =
    evidenceRows.length === 0
      ? '<p class="note">no evidence rows: the ledger was built without a team account.</p>'
      : table(['status', 'item', 'value', 'from'], evidenceRows) +
        '<p class="note">✓ met · ✗ below target · ~ partial · · measured, no target · ! lower bound · – not carried</p>'

  const groups = Array.isArray(ledger.groups) ? ledger.groups : []
  const groupsBlock =
    groups.length === 0
      ? ''
      : `<h2>by project, scope and kernel</h2>
  ${table(
    ['project', 'scope', 'kernel', 'reports', 'records', 'learnable', 'skills'],
    groups.map((group) => [
      esc(group.key?.project),
      esc(group.key?.scope),
      esc(group.key?.kernel),
      esc((group.machines ?? []).length),
      esc(group.analytics?.records?.total ?? 0),
      esc(group.analytics?.records?.learnable ?? 0),
      esc(group.analytics?.skills?.total ?? 0),
    ]),
    { numeric: [3, 4, 5, 6] },
  )}`

  const sourcesBlock =
    sources.length === 0
      ? ''
      : `<h2>what this account was built from</h2>
  ${table(
    ['report', 'machine', 'project', 'kernel', 'generated', 'warnings'],
    sources.map((source) => {
      // `machine` is the row the ledger computed (`label`, `platform`, `projectKey`),
      // not a string: printing the object would put "[object Object]" on the page
      // where a person expects the machine that reported.
      const machine = source.machine ?? {}
      const name =
        typeof machine.label === 'string' && machine.label !== '' ? machine.label : `${machine.platform ?? '?'}/${machine.arch ?? '?'}`
      return [
        `<code>${esc(source.file)}</code>`,
        esc(name),
        esc(machine.projectKey),
        esc(source.kernel),
        esc(source.generatedAt),
        esc((source.warnings ?? []).length),
      ]
    }),
    { numeric: [5] },
  )}`

  const warnings = sources.reduce((total, source) => total + (Array.isArray(source.warnings) ? source.warnings.length : 0), 0)
  const lowerBound =
    refusals.length > 0 || warnings > 0
      ? `<div class="lower"><b>this account is a lower bound</b> — ${esc(refusals.length)} report(s) refused, ${esc(warnings)} warning(s) in the reports that were read. ` +
        'A machine that could not be read is missing from every count, not counted as zero.</div>'
      : ''

  return page(
    esc(ledger.format),
    header +
      lowerBound +
      `<h2>what was captured</h2><div class="cards">${cardHtml}</div>` +
      `<h2>is it getting better (per ISO week)</h2>${trendBlock}` +
      `<h2>which adapter is losing turns</h2>${agentBlock}` +
      `<h2>how much is cold</h2>${decayLine}` +
      `<h2>evidence</h2>${evidenceBlock}` +
      groupsBlock +
      sourcesBlock +
      refusalsBlock(refusals),
  )
}

function refusalsBlock(refusals) {
  if (refusals.length === 0) return ''
  return `<h2>refused reports</h2>
  ${table(
    ['report', 'why'],
    refusals.map((refusal) => [`<code>${esc(refusal.file)}</code>`, esc(refusal.reason)]),
  )}`
}

function page(format, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>nebis team ledger</title>
<style>${STYLE}</style>
</head>
<body><main>
${body}
<footer>
This file is one rendering of the ledger JSON (format ${esc(format)}). It carries no script, makes no request and
holds nothing the document does not; every number can be recomputed from the reports it names, and the collector
never merges two measurements of different windows or scopes into one.
</footer>
</main></body></html>
`
}
