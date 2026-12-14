import fs from 'node:fs'
import path from 'node:path'
import { die, out } from './cli-core.mjs'
import { oneLine } from './text.mjs'

const slug = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const object = (x) => x && typeof x === 'object' && !Array.isArray(x)

function flatten(row) {
  const result = new Map()
  if (!object(row?.checks)) throw new Error('missing checks')
  for (const [scenario, checks] of Object.entries(row.checks)) {
    if (!slug.test(scenario) || !object(checks) || !Object.keys(checks).length) throw new Error('invalid scenario')
    for (const [key, passed] of Object.entries(checks)) {
      if (!slug.test(key) || typeof passed !== 'boolean') throw new Error('expected boolean checks')
      result.set(`${scenario}.${key}`, passed)
    }
  }
  if (!result.size) throw new Error('empty checks')
  return result
}

// 只提炼通过了反例和正例校验的验收集。内部函数名不一致单独统计，不作为业务规则证据。
export function buildLessons(data) {
  if (!object(data?.measurements)) throw new Error('missing measurements')
  const groups = new Map()
  for (const [name, row] of Object.entries(data.measurements)) {
    const match = /^([a-zA-Z][\w-]{0,47}?)(pre|gold|[bc][1-9]\d*)$/.exec(name)
    if (!match) throw new Error('expected a case prefix followed by pre, gold, bN or cN')
    const [, topic, arm] = match
    if (!groups.has(topic)) groups.set(topic, new Map())
    groups.get(topic).set(arm, { checks: flatten(row), incompatible: Array.isArray(row.upstreamFailures) && row.upstreamFailures.length > 0 })
  }
  if (!groups.size) throw new Error('empty measurements')
  const lessons = []
  let interfaceOnly = 0
  for (const [topic, rows] of groups) {
    const pre = rows.get('pre')?.checks
    const gold = rows.get('gold')?.checks
    if (!pre || !gold || ![...pre.values()].includes(false) || [...gold.values()].includes(false)) throw new Error('both a failing control and a passing reference are required')
    const failures = new Map()
    const controlCases = new Set([...pre].filter(([, ok]) => !ok).map(([key]) => key.split('.')[0]))
    if (rows.size === 2) throw new Error('missing paired observations')
    for (const [arm, { checks, incompatible }] of rows) {
      if (checks.size !== gold.size || [...gold.keys()].some((key) => !checks.has(key))) throw new Error('inconsistent checks across measurements')
      if (arm === 'pre' || arm === 'gold') continue
      if (!rows.has(`${arm[0] === 'b' ? 'c' : 'b'}${arm.slice(1)}`)) throw new Error('incomplete pair')
      if (incompatible && ![...checks.values()].includes(false)) interfaceOnly++
      for (const [name, passed] of checks) {
        if (passed) continue
        const [scenario, check] = name.split('.')
        if (!failures.has(scenario)) failures.set(scenario, { b: new Set(), c: new Set(), checks: new Set() })
        const group = failures.get(scenario)
        group[arm[0]].add(arm)
        group.checks.add(check)
      }
    }
    for (const [scenario, missed] of failures) {
      const checks = [...missed.checks].sort()
      const label = data.requirements?.[`${topic}.${scenario}`]
      const rule = typeof label === 'string' && label.trim() ? oneLine(label, 240) : `${topic} / ${scenario} must satisfy ${checks.join(', ')}`
      lessons.push({ topic, scenario, checks, rounds: (rows.size - 2) / 2,
        baselineFailures: missed.b.size, candidateFailures: missed.c.size,
        priority: missed.b.size && missed.c.size ? 'review-both' : missed.c.size ? 'check-regression' : 'verify-gain',
        reproducedInControl: controlCases.has(scenario), draft: rule,
        verify: `Replay ${scenario} against the original and the reference. Check ${checks.join(', ')} and keep passing scenarios green.` })
    }
  }
  lessons.sort((a, b) => b.candidateFailures - a.candidateFailures || b.baselineFailures - a.baselineFailures)
  return { cases: groups.size, interfaceOnly, lessons, note: 'Review drafts against the original requirement. Failed checks identify behavior to verify, not a proven root cause. Nothing is applied.' }
}

export function cmdLessons(flags, args, cwd) {
  if (args.length || flags.write || !flags.file || /^(?:[a-z]+:)?[\\/]{2}/i.test(flags.file)) die('lessons needs --file <local checks.json> and is read-only', 2)
  let input
  try {
    const file = path.resolve(cwd, flags.file)
    if (!fs.statSync(file).isFile()) throw new Error()
    input = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { die('lessons needs a readable local JSON file', 2) }
  let report
  try { report = buildLessons(input) } catch (err) { die(err.message, 2) }
  const lines = [`${report.cases} cases · ${report.interfaceOnly} interface-only failures`]
  for (const row of report.lessons) lines.push(`${row.priority}  ${row.topic}/${row.scenario}  ${row.baselineFailures} → ${row.candidateFailures} of ${row.rounds}`, `  ${row.draft}`, `  ${row.verify}`)
  out(report, flags.json, [...lines, report.note].join('\n'))
}
