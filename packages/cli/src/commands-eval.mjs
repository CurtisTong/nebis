/*
 * `pilot` and `effects` command implementations.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.mjs'
import { assertDays } from './report.mjs'
import { buildEffects } from './exposure.mjs'
import { evaluatePilot, pilotExample } from './pilot.mjs'

export function cmdPilot(flags, args, cwd) {
  if (args.length || Boolean(flags.examples) === Boolean(flags.file) ||
      Object.entries(flags).some(([key, v]) => v !== false && v !== undefined && !['json', 'file', 'examples'].includes(key))) {
    die('Use pilot --examples or pilot --file <path> [--json].', 2)
  }
  if (flags.examples) return out(pilotExample(), true)
  let result
  try {
    const file = path.resolve(cwd, flags.file)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error()
    result = evaluatePilot(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch (error) { die(error.code === 2 ? error.message : 'Cannot read pilot manifest.', 2) }
  const lines = [`${result.source} · ${result.status} · ${result.recommendation}`,
    `Independent tasks ${result.coverage.tasks}, sessions ${result.coverage.sessions}, both passed ${result.coverage.bothPassed}`,
    ...['humanMinutes', 'money', 'tokens'].map((unit) => {
      const row = result[unit]
      return `${unit}  measured ${row.tasks}  missing ${row.missing}  net ${row.netSaved ?? '—'}  without best ${row.withoutBestNet ?? '—'}`
    }), result.reasons.join(', '), result.note]
  out(result, flags.json, lines.filter(Boolean).join('\n'))
}

export function cmdEffects(flags, args, cwd) {
  if (args.length || flags.write || flags.rollback) die('effects is read-only; nothing writes to it', 2)
  const scope = resolvedScope(flags, cwd)
  assertDays(Number(flags.days ?? 30), 'effects')
  const report = buildEffects(scope, cwd, { days: Number(flags.days ?? 30) })
  const lines = [`Knowledge exposure (${scope}, last ${report.window.days}d)`]
  for (const row of report.items) {
    lines.push(`${row.knowledgeId}  exposed ${row.exposures}  ${row.bytes}B  reads ${row.readSessions}/${row.sessions}  observed ${row.observedSessions}  S1 ${row.failedSessions}  corrected ${row.correctedSessions}  after read ${row.postReadFlaggedSessions}/${row.postReadSessions}  tasks ${row.tasks}  corrected tasks ${row.correctedTasks}  unassigned exposures ${row.unattributedExposures}`)
  }
  if (!report.items.length) lines.push('No retained exposure.')
  out(report, flags.json, [...lines, ...report.warnings, report.note].join('\n'))
}
