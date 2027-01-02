/**
 * Terminal text renderer for `nebis report`.
 */
import { DEFAULT_LOCALE } from './locale.js'
import { categoryLabel } from './refusal.js'
import { oneLine } from './util.js'
import { renderObservabilityLines } from './observability.js'
import type { ReportPayload } from './report-helpers.js'

const PENDING_LISTED = 10

/** Render a report payload as terminal text. Every number derives from `report`. */
export function formatReport(report: ReportPayload): string {
  const rate = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1)}%`)
  const { capture, reflection, gate, consumption } = report
  const locale = report.locale ?? DEFAULT_LOCALE
  const lines = [
    `nebis report (${report.store.scope} scope, last ${report.days}d)`,
    `store ${oneLine(report.store.path)}  ·  kernel ${report.kernel.version}  ·  ${report.generatedAt}`,
    '',
    ...renderObservabilityLines(report.observability, { zh: locale === 'zh' }),
    '',
    `capture      ${capture.records} turns  ·  ${capture.learnable} learnable (${rate(capture.learnableRate)})` +
      `${capture.malformed > 0 ? `  ·  ${capture.malformed} unreadable` : ''}` +
      `${capture.dropped.total > 0 ? `  ·  ${capture.dropped.total} dropped (${Object.entries(capture.dropped.byReason).map(([reason, count]) => `${reason} ${count}`).join(', ')})` : ''}`,
    `reflection   ${reflection.batches.closed} batches  ·  ${reflection.batches.productive} productive, ${reflection.batches.empty} empty` +
      `  ·  ${reflection.proposalsFiled} proposals filed`,
    `gate         ${gate.filed} filed  ·  ${gate.merged.total} merged (${rate(gate.merged.acceptRate)})` +
      `${gate.merged.forced > 0 ? `  ·  forced ${gate.merged.forced}` : ''}` +
      `  ·  ${gate.rejected.total} rejected  ·  ${gate.rolledBack.total} rolled back` +
      `${(gate.fixtures ?? 0) > 0 ? `  ·  ${gate.fixtures} fixture(s) not counted` : ''}`,
    `             pending ${gate.pending.total}  ·  would pass now ${gate.pending.wouldPass}` +
      `${gate.pending.refused > 0 ? `  ·  refused ${gate.pending.refused}` : ''}` +
      `${gate.pending.outsideWindow > 0 ? `  ·  ${gate.pending.outsideWindow} filed before this window` : ''}` +
      `${gate.pending.oldestDays > 0 ? `  ·  oldest ${gate.pending.oldestDays}d` : ''}`,
    `consumption  ${consumption.skills.total} skills  ·  ${consumption.skills.read} read (${rate(consumption.skills.readRate)})` +
      `  ·  ${consumption.skills.neverRead.length} never read  ·  memory ${consumption.memory.active} active` +
      `${consumption.memory.expired > 0 ? `, ${consumption.memory.expired} expired` : ''}`,
  ]

  if (reflection.batch !== null && reflection.batch !== undefined) {
    const open = reflection.batch
    const under = lines.findIndex((line) => line.startsWith('reflection '))
    lines.splice(
      under < 0 ? lines.length : under + 1,
      0,
      `             open ${oneLine(String(open.id ?? 'batch'))}  ·  ${open.records} record(s)  ·  attempt ${open.attempts}` +
        `  ·  ${open.produced === null ? 'produced unknown' : `${open.produced} proposal(s) so far`}` +
        `${open.producedUnknown !== null && open.producedUnknown > 0 ? `  ·  ${open.producedUnknown} could not be placed` : ''}`,
    )
  }

  if (gate.pending.rows.length > 0) {
    lines.push('', 'pending — judged by the same rules `proposal accept` applies:')
    for (const row of gate.pending.rows.slice(0, PENDING_LISTED)) {
      const verdict =
        row.veto === null
          ? 'would pass'
          : `${row.veto.type}  ${row.veto.code}${row.veto.detail ? `  ${row.veto.detail}` : ''}`
      lines.push(`  ${oneLine(String(row.id ?? '?')).padEnd(18)} ${String(row.scope ?? '').padEnd(7)} ${String(row.target ?? '').slice(0, 28).padEnd(28)} ${verdict}`)
    }
    if (gate.pending.rows.length > PENDING_LISTED) {
      lines.push(`  … ${gate.pending.rows.length - PENDING_LISTED} more; use --json for the whole list`)
    }
  }

  const recentRows = gate.recent?.rows ?? []
  if (recentRows.length > 0) {
    lines.push('', 'recent decisions')
    for (const row of recentRows) {
      lines.push(
        `  ${oneLine(String(row.id ?? '?')).padEnd(18)} ${row.bucket.padEnd(12)} ${String(row.scope ?? '')}/${String(row.action ?? '')}  ` +
          `${String(row.target ?? '').slice(0, 28).padEnd(28)} ${row.at === null ? 'date unknown' : String(row.at).slice(0, 10)}` +
          `${row.forced ? (row.autoMerged ? '  auto-merged' : '  forced') : ''}${row.code ? `  ${row.code}` : ''}`,
      )
    }
    if (gate.recent.more > 0) lines.push(`  … ${gate.recent.more} more; use \`proposal list\` for every bucket`)
  }

  if (gate.rejected.byCode.length > 0) {
    lines.push('', `refusals (${gate.rejected.total})`)
    for (const category of gate.rejected.byCategory) {
      lines.push(`  ${category.tone.padEnd(9)} ${category.category.padEnd(10)} ${String(category.count).padStart(3)}  ${categoryLabel(category.category, { locale })}`)
      const codes = gate.rejected.byCode.filter((row) => row.category === category.category)
      lines.push(`  ${' '.repeat(21)}${codes.map((row) => `${row.code} ${row.count}`).join(' · ')}`)
    }
    if (gate.rejected.unclassified > 0) {
      lines.push(`  ${gate.rejected.unclassified} refusal(s) matched no known code; extend the table in refusal.mjs`)
    }
    if (gate.rejected.unrecorded > 0) {
      lines.push(
        `  ${gate.rejected.unrecorded} refusal(s) recorded no code and are not machine phrases (older kernel, or a person's words): record a reasonCode — more table entries cannot classify them`,
      )
    }
  }

  if (report.history.days > 0) {
    lines.push(
      '',
      'history before the retained window (stats/daily.jsonl, written by gc as it prunes):',
      `  ${report.history.from} … ${report.history.to}  ·  ${report.history.records} turns` +
        `  ·  ${report.history.learnable} learnable  ·  ${report.history.batches} batch(es)` +
        `  ·  ${report.history.replayRuns} replay run(s)`,
    )
  } else if (report.history.rowsInsideWindow === 0) {
    lines.push('', 'history before the retained window: nothing recorded', '  gc has not pruned anything here yet, so no window has been lost to retention')
  }

  lines.push(
    '',
    `window: queue ${report.retention.queue}d, replay ${report.retention.replay}d, batches ${report.retention.batches}d, ` +
      `usage ${report.retention.usage}d — these counts cover what is still retained.`,
  )
  const gaps: string[] = []
  const sinceDay = String(report.since).slice(0, 10)
  if (report.coverage.queue.complete === false) {
    gaps.push(
      `the queue holds ${report.coverage.queue.days} day(s), from ${report.coverage.queue.firstDay}: ` +
        `turns before that were never recorded here or were pruned (window began ${sinceDay})`,
    )
  }
  if (report.coverage.usage.complete === false) {
    gaps.push(`the usage log starts at ${String(report.coverage.usage.first).slice(0, 10)}, after the window began`)
  }
  if (report.coverage.batches.complete === false) {
    gaps.push(
      'the retained batches are newer than this window, so the reflection stage is a lower bound ' +
        '(they were pruned, or nothing closed this early)',
    )
  }
  if (gaps.length > 0) {
    lines.push('  these stages are a lower bound:')
    for (const gap of gaps) lines.push(`    - ${gap}`)
  } else if (report.coverage.queue.complete === null && report.days > 0) {
    lines.push(
      report.history.days > 0
        ? '  the queue holds nothing inside this window; earlier days were pruned (see the history above)'
        : '  the store holds no queued turns at all; every stage below it reads as zero for that reason',
    )
  }

  if (report.warnings.length > 0) {
    lines.push('', `WARNING — ${report.warnings.length} file(s) could not be read:`, ...report.warnings.map((line) => `  ${oneLine(line, 200)}`))
  }
  if (report.skillAdmissions) {
    const sa = report.skillAdmissions
    const zh = locale === 'zh'
    lines.push(
      '',
      zh ? '技能准入审计（离线，来源 ledger.jsonl）:' : 'skill admissions (offline, from ledger.jsonl):',
      `  events=${sa.summary.events} admitted=${sa.summary.admitted} denied=${sa.summary.denied} ` +
        `excluded=${sa.summary.excluded} unknown=${sa.summary.unknown} decisions=${sa.summary.decisions} ` +
        `skills=${sa.summary.skills} exempted=${sa.summary.exemptedDecisions}`,
      `  source=${sa.source.file} sha256=${sa.source.sha256 ?? 'none'} scanned=${sa.source.eventsScanned} ` +
        `admissions=${sa.source.admissionEvents} outsideWindow=${sa.source.outsideWindow}`,
    )
    for (const event of sa.events) {
      lines.push(
        `  ${oneLine(event.ts ?? (zh ? '日期未知' : 'date-unknown'), 64)}  ` +
          `source=${oneLine(event.source ?? 'unknown', 80)}  ok=${event.ok}  ` +
          `team=${oneLine(event.teamId ?? 'unknown', 80)}  policyHash=${oneLine(event.policyHash ?? 'unknown', 80)}`,
      )
      for (const decision of event.decisions) {
        const reasons = decision.reasons?.length
          ? ` reasons=${decision.reasons.map((code) => oneLine(code, 80)).join(',')}`
          : ''
        const exemptions = decision.exemptions?.length
          ? ` exemptions=${decision.exemptions.map((entry) => oneLine(entry.code, 80)).join(',')}`
          : ''
        lines.push(`    ${oneLine(decision.skill, 120)}  ${decision.admission}${reasons}${exemptions}`)
      }
    }
    for (const row of sa.bySkill) {
      lines.push(
        `  skill ${oneLine(row.skill, 120)}: admitted=${row.admitted} denied=${row.denied} excluded=${row.excluded} ` +
          `unknown=${row.unknown} last=${row.lastAdmission}${row.lastTs ? ` at=${oneLine(row.lastTs, 64)}` : ''}` +
          (row.reasons.length > 0
            ? ` reasons=${row.reasons.map((entry) => `${oneLine(entry.code, 80)}:${entry.count}`).join(',')}`
            : ''),
      )
      for (const exemption of row.exemptions) {
        lines.push(
          `    exemption=${oneLine(exemption.code, 80)} approvedBy=${oneLine(exemption.approvedBy, 80)} ` +
            `approvedAt=${oneLine(exemption.approvedAt, 32)} expiresAt=${oneLine(exemption.expiresAt, 32)}` +
            `${exemption.ticket ? ` ticket=${oneLine(exemption.ticket, 80)}` : ''} count=${exemption.count}`,
        )
      }
    }
    for (const warning of sa.warnings) {
      lines.push(
        `  WARNING ${oneLine(warning.code, 80)}${warning.line ? ` line=${warning.line}` : ''} ${oneLine(warning.detail, 200)}`,
      )
    }
  }
  if (report.provenance) {
    const provenance = report.provenance
    lines.push(
      '',
      locale === 'zh' ? '离线 Provenance 声明:' : 'offline provenance statement:',
      `  format=${provenance.format}  predicateType=${provenance.predicateType}  preset=${provenance.predicate.preset}`,
      `  subjects=${provenance.subject.length}  decisions=${provenance.predicate.decisions.length}  ` +
        `team=${oneLine(provenance.predicate.teamId ?? 'unknown', 80)}  policyHash=${oneLine(provenance.predicate.policyHash ?? 'unknown', 80)}  ` +
        `generatedAt=${provenance.predicate.generatedAt}`,
    )
    if (report.provenanceEnvelope) {
      const signature = report.provenanceEnvelope.signatures[0]
      lines.push(
        `  DSSE envelope: payloadType=${report.provenanceEnvelope.payloadType}  signatures=${report.provenanceEnvelope.signatures.length}  keyid=${oneLine(signature?.keyid ?? '', 80)}`,
      )
    }
  }
  if (report.sbom) {
    const sbom = report.sbom
    lines.push(
      '',
      locale === 'zh' ? '离线 CycloneDX SBOM/AIBOM:' : 'offline CycloneDX SBOM/AIBOM:',
      `  bomFormat=${sbom.bomFormat}  specVersion=${sbom.specVersion}  components=${sbom.components.length}  dependencies=${sbom.dependencies.length}`,
    )
  }
  return lines.join('\n')
}
