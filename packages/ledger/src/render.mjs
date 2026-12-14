/**
 * Human output for the ledger.
 *
 * Three questions, in the order the format document promises them: is the
 * project getting better, did the adopted rules settle, which adapter is losing
 * turns — then the evidence block the 上报 actually needs. Every number is
 * printed with the field it came from, so a reviewer can recompute it from the
 * reports without trusting this program.
 */

const BAR = '─'.repeat(78)

function pct(value) {
  if (value === null || value === undefined) return '  n/a'
  return `${(Number(value) * 100).toFixed(1).padStart(5)}%`
}

function pad(value, width) {
  return String(value).padEnd(width)
}

function statusMark(status) {
  switch (status) {
    case 'met':
      return '✓'
    case 'below':
      return '✗'
    case 'partial':
      return '~'
    case 'measured':
      return '·'
    case 'lower-bound':
      return '!'
    case 'not-carried':
      return '–'
    default:
      return ' '
  }
}

export function renderTeam(ledger) {
  const lines = []
  lines.push(`nebis team ledger  ${ledger.generatedAt}`)
  lines.push(
    `window ${ledger.window.days}d from ${ledger.window.since}  ·  ` +
      `${ledger.sources.length} report(s)  ·  kernel ${[...new Set(ledger.sources.map((s) => s.kernel))].join(', ')}`,
  )
  lines.push(BAR)

  if (ledger.team === null) {
    lines.push('no team account: the reports cover more than one scope')
    return lines.join('\n')
  }

  const team = ledger.team
  const records = team.records ?? {}
  const agents = Array.isArray(team.agents) ? team.agents : []
  const probes = team.proposals ?? {}
  const skills = team.skills ?? {}

  lines.push('what was captured')
  lines.push(
    `  records ${records.total ?? 0}  ·  learnable ${records.learnable ?? 0} ` +
      `(${pct((records.learnable ?? 0) / Math.max(1, records.total ?? 0))})  ·  ` +
      `S1 ${records.signals?.S1 ?? 0} / S2 ${records.signals?.S2 ?? 0} / S3 ${records.signals?.S3 ?? 0}`,
  )
  lines.push(
    `  skills ${skills.total ?? 0} (union of names, not a sum of machines)  ·  ` +
      `read ${skills.read ?? 0}  ·  never read ${(skills.neverRead ?? []).length}`,
  )
  lines.push(
    `  retained proposals merged ${probes.merged ?? 0} / rejected ${probes.rejected ?? 0} / ` +
      `rolled back ${probes.rolled_back ?? 0}  ·  accepted ${pct(probes.acceptRate)}`,
  )

  lines.push('')
  lines.push('is it getting better (trend, per ISO week)')
  const trend = Array.isArray(team.trend) ? team.trend : []
  if (trend.length === 0) {
    lines.push('  no weeks in the window')
  } else {
    lines.push(`  ${pad('week', 12)}${pad('records', 10)}${pad('learnable', 11)}${pad('merges', 9)}rollbacks`)
    for (const row of trend) {
      lines.push(
        `  ${pad(row.week, 12)}${pad(row.records, 10)}${pad(row.learnable, 11)}${pad(row.merges, 9)}${row.rollbacks}`,
      )
    }
  }

  lines.push('')
  lines.push('which adapter is losing turns')
  if (agents.length === 0) {
    lines.push('  no adapter recorded')
  } else {
    lines.push(
      `  ${pad('adapter', 22)}${pad('records', 10)}${pad('failed', 9)}${pad('dropped', 9)}${pad('learnable', 11)}verified`,
    )
    for (const row of agents) {
      lines.push(
        `  ${pad(row.tool, 22)}${pad(row.records, 10)}${pad(row.failed, 9)}${pad(row.dropped, 9)}` +
          `${pad(`${row.learnable}`, 5)}${pad(pct(row.learnableRate), 8)}${row.verified}/4`,
      )
    }
  }

  lines.push('')
  lines.push('how much is cold (decay, recomputed against the collector clock)')
  const decay = team.decay ?? {}
  lines.push(
    `  fresh ≤30d ${(decay.fresh ?? []).length}  ·  aging 31–90d ${(decay.aging ?? []).length}  ·  ` +
      `dormant >90d ${(decay.dormant ?? []).length}  ·  never ${(decay.never ?? []).length}`,
  )

  lines.push('')
  lines.push(BAR)
  lines.push('evidence for the 上报 (each row names the field it was computed from)')
  for (const item of ledger.evidence ?? []) {
    const mark = statusMark(item.status)
    const value =
      item.value === null || item.value === undefined
        ? 'n/a'
        : typeof item.value === 'object'
          ? Object.entries(item.value)
              .map(([key, inner]) => `${key}=${inner ?? 'n/a'}`)
              .join(' ')
          : String(item.value)
    lines.push(`  ${mark} ${pad(item.label, 40)} ${value}`)
    lines.push(`      from ${item.source}`)
    if (item.status === 'not-carried' || item.status === 'lower-bound') {
      lines.push(`      ${item.note}`)
    }
  }
  lines.push('')
  lines.push('  ✓ met   ✗ below target   ~ partial   · measured, no target   ! lower bound')

  if (ledger.refusals.length > 0) {
    lines.push('')
    lines.push(BAR)
    lines.push(`refused ${ledger.refusals.length} report(s) — the account above is a lower bound`)
    for (const refusal of ledger.refusals) {
      lines.push(`  ${refusal.file}`)
      lines.push(`    ${refusal.reason}`)
    }
  }

  return lines.join('\n')
}

export function renderGroups(ledger) {
  const lines = []
  for (const group of ledger.groups ?? []) {
    const team = group.analytics ?? {}
    lines.push(
      `project ${group.key.project}  ·  scope ${group.key.scope}  ·  kernel ${group.key.kernel}  ·  ` +
        `${group.machines.length} report(s)`,
    )
    for (const machine of group.machines) {
      const warnings = machine.warnings > 0 ? `  ! ${machine.warnings} warning(s), lower bound` : ''
      lines.push(
        `    ${pad(machine.label, 20)} records ${pad(machine.records, 6)} learnable ${pad(machine.learnable, 5)}` +
          `  generated ${machine.generatedAt}${warnings}`,
      )
    }
    lines.push(
      `    → merged records ${team.records?.total ?? 0}  learnable ${team.records?.learnable ?? 0}  ` +
        `skills ${team.skills?.total ?? 0}`,
    )
  }
  return lines.join('\n')
}
