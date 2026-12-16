#!/usr/bin/env node
/**
 * The analytics report is a collection format: something else reads it.
 *
 * That makes two things worth pinning in CI rather than in prose.
 *
 *   1. The payload matches the shipped schema. The schema is strict
 *      (`additionalProperties: false`), so a field added to the report without a
 *      schema change fails here — which is the only way a format stays honest.
 *   2. Every node carries a merge rule. A collector cannot sum a ratio or add two
 *      machines' skill counts; the `x-nebis-aggregate` keyword says what to do,
 *      and a field without one would be a field every collector guesses at.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const BIN = path.join(ROOT, 'bin', 'nebis.mjs')
const SCHEMA_FILE = path.join(ROOT, 'builtin', 'analytics.schema.json')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-analytics-'))

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

function run(args, { cwd = sandbox, env = process.env } = {}) {
  return execFileSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env })
}

const schema = JSON.parse(fs.readFileSync(SCHEMA_FILE, 'utf8'))

/* ---------------------------------------------------------------- validator */

const TYPES = {
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value),
  string: (value) => typeof value === 'string',
  integer: (value) => Number.isInteger(value),
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
}

/**
 * A small draft-07 subset: the keywords this schema uses, and nothing else.
 *
 * Deliberately not a library: the point of the check is that the format is small
 * enough to describe, and a validator that understands every keyword would let
 * the schema grow past what a collector can reasonably implement.
 */
function validate(value, node, at = '$') {
  const problems = []
  if (node.const !== undefined && value !== node.const) {
    problems.push(`${at}: expected ${JSON.stringify(node.const)}, got ${JSON.stringify(value)}`)
  }
  if (node.enum && !node.enum.includes(value)) {
    problems.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(node.enum)}`)
  }
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (!types.some((type) => TYPES[type]?.(value))) {
      problems.push(`${at}: expected ${types.join('|')}, got ${JSON.stringify(value)}`)
      // Type is wrong; deeper checks would only repeat it.
      return problems
    }
  }
  if (typeof value === 'string' && node.pattern && !new RegExp(node.pattern).test(value)) {
    problems.push(`${at}: ${JSON.stringify(value)} does not match ${node.pattern}`)
  }
  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) problems.push(`${at}: ${value} < ${node.minimum}`)
    if (node.maximum !== undefined && value > node.maximum) problems.push(`${at}: ${value} > ${node.maximum}`)
  }
  if (TYPES.object(value) && node.properties) {
    const declared = Object.keys(node.properties)
    for (const key of node.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) problems.push(`${at}: missing ${key}`)
    }
    for (const key of Object.keys(value)) {
      if (declared.includes(key)) continue
      if (node.additionalProperties === false) {
        problems.push(`${at}: undocumented key ${key} — add it to analytics.schema.json`)
        continue
      }
      if (TYPES.object(node.additionalProperties)) {
        problems.push(...validate(value[key], node.additionalProperties, `${at}.${key}`))
      }
    }
    for (const key of declared) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        problems.push(...validate(value[key], node.properties[key], `${at}.${key}`))
      }
    }
  }
  if (TYPES.array(value) && node.items) {
    value.forEach((item, index) => problems.push(...validate(item, node.items, `${at}[${index}]`)))
  }
  return problems
}

/* ------------------------------------------------------------------ fixtures */

const day = 86400000
const iso = (daysAgo) => new Date(Date.now() - daysAgo * day).toISOString()

/** A store with enough in it that every branch of the report is non-empty. */
function populatedStore() {
  const dir = path.join(sandbox, 'populated')
  fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env }
  delete env.NEBIS_TEAM_DIR
  run(['init', '--json'], { cwd: dir, env })
  // Two tools, one of them zcode (a T0* adapter, so `agents` has a gap to carry).
  for (const [tool, session] of [['claude-code', 's1'], ['zcode', 's2']]) {
    const payload = JSON.stringify({
      tool,
      session,
      outcome: 'partial',
      signals: [
        { type: 'S1', name: 'tool_error', count: 1 },
        { type: 'S2', name: 'user_correction', count: 1, categories: { explicit: 1 } },
      ],
    })
    execFileSync(process.execPath, [BIN, 'record', '--json', '--source', 'plugin'], {
      cwd: dir,
      input: payload,
      encoding: 'utf8',
      env,
    })
  }
  run(['reflect', '--json'], { cwd: dir, env })
  const body = (name) => `---\nname: ${name}\ndescription: ${name}\n---\nbody of ${name}\n`
  const hash12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)
  for (const [name, appliedDaysAgo, live] of [
    ['old', 95, body('old')],
    ['fresh', 30, body('fresh')],
  ]) {
    const skillDir = path.join(dir, '.nebis', 'skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), live)
    fs.writeFileSync(
      path.join(dir, '.nebis', 'proposals', 'merged', `p-20260101-${name === 'old' ? '001' : '002'}.json`),
      JSON.stringify({
        id: `p-20260101-${name === 'old' ? '001' : '002'}`,
        scope: 'skill',
        action: 'add',
        target: name,
        risk: 'low',
        appliedAt: iso(appliedDaysAgo),
        afterHash: hash12(live),
      }),
    )
  }
  fs.writeFileSync(
    path.join(dir, '.nebis', 'usage.jsonl'),
    [
      { ts: iso(90), scope: 'project', kind: 'skill', name: 'old' },
      { ts: iso(1), scope: 'project', kind: 'skill', name: 'fresh' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n',
  )
  return dir
}

/* -------------------------------------------------------------------- checks */

process.stdout.write(`\nnebis analytics format — ${sandbox}\n\n`)

check('the schema is shipped and every node carries a merge rule', () => {
  const RULES = new Set([
    'identity', 'merge-children', 'sum', 'sum-by-key', 'union', 'max', 'latest',
    'ratio', 'derived', 'not-aggregated',
  ])
  const missing = []
  const unknown = []
  const walk = (node, at) => {
    if (node.properties) {
      for (const [key, child] of Object.entries(node.properties)) {
        if (child['x-nebis-aggregate'] === undefined) missing.push(`${at}.${key}`)
        else if (!RULES.has(child['x-nebis-aggregate'])) unknown.push(`${at}.${key}=${child['x-nebis-aggregate']}`)
        walk(child, `${at}.${key}`)
        // 历史 v1 报告缺少这些字段，当前版本仍应输出它们。
        const optional = [
          '$.records.hostInjectedCorrections', '$.proposals.fixtures', '$.proposals.mergedInWindow', '$.replay.window',
        ].includes(`${at}.${key}`)
        if (node.required && !node.required.includes(key) && !optional) missing.push(`${at}.${key} is not in required`)
      }
      if (node.additionalProperties !== false) missing.push(`${at} allows undocumented keys`)
    }
    if (node.items) walk(node.items, `${at}[]`)
  }
  walk(schema, '$')
  if (missing.length > 0) throw new Error(`no merge rule: ${missing.join(', ')}`)
  if (unknown.length > 0) throw new Error(`unknown merge rule: ${unknown.join(', ')}`)
})

check('analytics 仅在省略 --days 时使用配置窗口，接受 1 和 3650 两个端点', () => {
  const cwd = path.join(sandbox, 'days')
  fs.mkdirSync(cwd)
  run(['init'], { cwd })
  fs.writeFileSync(path.join(cwd, '.nebis', 'config.json'), JSON.stringify({ USAGE_RETENTION_DAYS: 17 }))
  for (const [args, days] of [[[], 17], [['--days=1'], 1], [['--days', '3650'], 3650]]) {
    assert.equal(JSON.parse(run(['analytics', '--json', ...args], { cwd })).days, days)
  }
})

function assertDaysFailure(args, message) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: sandbox, encoding: 'utf8' })
  assert.equal(result.status, 2, args.join(' '))
  assert.match(result.stderr, /--days/)
  const failure = JSON.parse(result.stdout)
  assert.deepEqual(failure, { error: failure.error, code: 2 })
  assert.match(failure.error, message)
}

check('analytics 拒绝非法 --days，返回用法错误而不生成报告', () => {
  const invalid = ['abc', '', '0', '-1', '0.5', '1.5', '3651', 'Infinity']
  for (const args of [...invalid.map((value) => [`--days=${value}`]), ['--schema', '--days', 'abc']]) {
    assertDaysFailure(['analytics', ...args, '--json'], /analytics --days.*1 to 3650/)
  }
})

check('analytics 的 --days 只接受十进制数字，不能因浮点舍入而接收小数', () => {
  for (const value of ['0x10', '1e2', '3650.0000000000001', '1.0', '+1', ' 1', '1 ']) {
    assertDaysFailure(['analytics', `--days=${value}`, '--json'], /analytics --days/)
  }
})

check('analytics 在参数解析失败时也遵守 --json 错误契约', () => {
  for (const args of [
    ['analytics', '--json', '--days', '-1'],
    ['analytics', '--json', '--days'],
    ['analytics', '--days', '--json'],
    ['--json', 'analytics', '--days', '1', '--days=2'],
    ['analytics', '--days=1', '--days=2', '--json'],
  ]) {
    assertDaysFailure(args, /--days/)
  }
  for (const args of [['--days'], ['--days', '-1', '--', '--json']]) {
    const result = spawnSync(process.execPath, [BIN, 'analytics', ...args], { cwd: sandbox, encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
  }
})

check('every empty-store report matches the schema', () => {
  const dir = path.join(sandbox, 'empty')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const report = JSON.parse(run(['analytics', '--json'], { cwd: dir }))
  const problems = validate(report, schema)
  if (problems.length > 0) throw new Error(problems.slice(0, 4).join(' | '))
  assert.equal(report.records.hostInjectedCorrections, 0)
  assert.equal(report.proposals.fixtures, 0)
  const legacy = structuredClone(report)
  delete legacy.records.hostInjectedCorrections
  delete legacy.proposals.fixtures
  delete legacy.proposals.mergedInWindow
  delete legacy.replay.window
  assert.deepEqual(validate(legacy, schema), [])
  if (report.format !== 'nebis.analytics') throw new Error(`format=${report.format}`)
  if (report.formatVersion !== schema.properties.formatVersion.const) {
    throw new Error(`payload says v${report.formatVersion}, schema says v${schema.properties.formatVersion.const}`)
  }
})

check('a populated report matches the schema, every section non-empty', () => {
  const dir = populatedStore()
  const report = JSON.parse(run(['analytics', '--json'], { cwd: dir }))
  const problems = validate(report, schema)
  if (problems.length > 0) throw new Error(problems.slice(0, 4).join(' | '))

  // The fixture is meant to exercise the shapes, not only the empty ones.
  for (const [label, value] of [
    ['records.byTool', report.records.byTool],
    ['skills.effectiveness', report.skills.effectiveness],
    ['skills.top', report.skills.top],
    ['agents', report.agents],
    ['cohorts', report.cohorts],
    ['trend', report.trend],
    ['decay.fresh + decay.aging', [...report.decay.fresh, ...report.decay.aging]],
  ]) {
    if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} is empty; the fixture proves nothing`)
  }
  // `record` keeps the categories an adapter reported; the fixture sends one
  // explicit correction per record, twice.
  if (report.records.corrections.explicit !== 2) {
    throw new Error(`corrections=${JSON.stringify(report.records.corrections)}`)
  }
  // The set a collector unions has to be complete and consistent with the counts
  // beside it, or the "not-aggregated" rule is unusable: `total` must be
  // `names.length`, and every name must have an effectiveness row.
  if (!Array.isArray(report.skills.names) || report.skills.names.length === 0) {
    throw new Error('skills.names is empty; the fixture has skills')
  }
  if (report.skills.total !== report.skills.names.length) {
    throw new Error(`total=${report.skills.total} but names=${report.skills.names.length}`)
  }
  const effectivenessNames = new Set(report.skills.effectiveness.map((entry) => entry.name))
  for (const name of report.skills.names) {
    if (!effectivenessNames.has(name)) throw new Error(`${name} has no effectiveness row`)
  }
  // `readNames` and `neverRead` partition the set: a skill is one or the other.
  const read = new Set(report.skills.readNames)
  const never = new Set(report.skills.neverRead)
  for (const name of report.skills.names) {
    if (read.has(name) === never.has(name)) {
      throw new Error(`${name} is in ${read.has(name) ? 'both' : 'neither'} readNames and neverRead`)
    }
  }
  if (report.skills.read !== read.size) throw new Error(`read=${report.skills.read} but readNames=${read.size}`)
  if (report.skills.names.join() !== [...report.skills.names].sort().join()) {
    throw new Error('skills.names is not sorted; a diff between two reports would be noise')
  }
})

function sampleReport(name, { merged = [], rolledBack = [], runs = [], reads = [] }) {
  const cwd = path.join(sandbox, name)
  fs.mkdirSync(cwd)
  run(['init', '--json'], { cwd })
  const store = path.join(cwd, '.nebis')
  for (const [folder, rows] of [['proposals/merged', merged], ['proposals/rolled_back', rolledBack], ['replay/runs', runs]]) {
    fs.mkdirSync(path.join(store, folder), { recursive: true })
    rows.forEach((row, index) => fs.writeFileSync(path.join(store, folder, `${index}.json`), JSON.stringify(row)))
  }
  for (const row of reads) fs.appendFileSync(path.join(store, 'usage.jsonl'), JSON.stringify({ kind: 'skill', ...row }) + '\n')
  const report = JSON.parse(run(['analytics', '--days', '30', '--json'], { cwd }))
  assert.deepEqual(validate(report, schema), [])
  return report
}

check('窗口按合并事件计数，历史、未来、无时间及演练记录不贡献月度闭环', () => {
  const report = sampleReport('window', {
    merged: [31, 40, 50, 60, 70].map((days) => ({ appliedAt: iso(days) })),
    rolledBack: [{ appliedAt: iso(40), rolledBackAt: iso(1) }, { appliedAt: iso(42) }],
  })
  assert.equal(report.proposals.merged, 5)
  assert.equal(report.proposals.mergedInWindow, 0)
  assert.equal(report.trend.length, 1)
  assert.equal(report.trend[0].rollbacks, 1)
  assert.equal(report.trend[0].merges, 0)
  const events = sampleReport('events', {
    merged: [{ appliedAt: iso(-1) }, {}, { appliedAt: iso(2), kind: 'fixture', scope: 'skill', target: 'test' }],
    rolledBack: [{ appliedAt: iso(14), rolledBackAt: iso(1) }, { appliedAt: iso(2), rolledBackAt: iso(1), kind: 'fixture' }],
  })
  assert.equal(events.proposals.mergedInWindow, 1)
  assert.equal(events.proposals.fixtures, 2)
  assert.deepEqual(events.cohorts, [])
  assert.deepEqual(events.trend.map(({ merges, rollbacks }) => [merges, rollbacks]), [[1, 0], [0, 1]])
})

check('原始 improved 保留，未评分基线、执行失败和过期回放不算窗口内可比较结果', () => {
  const good = { finished: iso(1), baseline: { mean: 1 }, candidate: { mean: 2 }, verdict: 'improved' }
  const { replay } = sampleReport('replay', { runs: [
    good, { ...good, baselineUnscored: true }, { ...good, warnings: ['command-did-not-run(127)'] },
    { ...good, input: 'artifact-stdin' }, { ...good, parseErrors: 1 },
    { ...good, verdict: 'tie' }, { ...good, finished: iso(40) }, { ...good, finished: null }, { ...good, finished: iso(-1) },
  ] })
  assert.equal(replay.verdicts.improved, 8)
  assert.equal(replay.runs, 9)
  assert.deepEqual(replay.window, { improved: 1, tie: 1, regressed: 0, baselineUnscored: 1, excluded: 3 })
})

check('同名技能的读取只归属当时的版本，回滚归属自身的合并月', () => {
  const version = (days) => ({ target: 'example', scope: 'skill', appliedAt: iso(days) })
  const { skills, cohorts } = sampleReport('versions', {
    merged: [version(3), version(100)],
    rolledBack: [{ ...version(55), rolledBackAt: iso(50) }],
    reads: [54, 1].map((days) => ({ name: 'example', ts: iso(days) })),
  })
  assert.equal(skills.effectiveness[0].reads, 1)
  assert.equal(skills.effectiveness[0].status, 'used')
  assert.deepEqual(cohorts.map(({ readAfter, rolledBack }) => [readAfter, rolledBack]), [[0, 0], [1, 1], [1, 0]])
  assert.equal(cohorts[1].stillLive, 0)
})

check('the report says which store, machine and kernel produced it', () => {
  const dir = populatedStore()
  const env = { ...process.env, NEBIS_MACHINE_LABEL: 'build-agent-1' }
  delete env.NEBIS_TEAM_DIR
  const report = JSON.parse(run(['analytics', '--json'], { cwd: dir, env }))
  if (!/^[a-f0-9]{12}$/.test(report.project.id)) throw new Error(`project.id=${report.project.id}`)
  if (report.project.label !== path.basename(dir)) throw new Error(`project.label=${report.project.label}`)
  if (report.machine.platform !== process.platform) throw new Error(`machine=${JSON.stringify(report.machine)}`)
  if (report.machine.label !== 'build-agent-1') throw new Error(`machine.label=${report.machine.label}`)
  if (!/^\d+\.\d+\.\d+/.test(report.kernel.version)) throw new Error(`kernel=${JSON.stringify(report.kernel)}`)
  if (!Number.isFinite(Date.parse(report.generatedAt))) throw new Error(`generatedAt=${report.generatedAt}`)
  // The id follows the store, not the process: two runs in one store agree, and
  // a second store differs.
  const again = JSON.parse(run(['analytics', '--json'], { cwd: dir, env }))
  if (again.project.id !== report.project.id) throw new Error('project.id changed between runs')
  const other = path.join(sandbox, 'other-store')
  fs.mkdirSync(other, { recursive: true })
  run(['init', '--json'], { cwd: other, env })
  const elsewhere = JSON.parse(run(['analytics', '--json'], { cwd: other, env }))
  if (elsewhere.project.id === report.project.id) throw new Error('two stores share one project.id')
})

check('a user-scope report has no project label', () => {
  const home = path.join(sandbox, 'home')
  fs.mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home }
  const dir = path.join(sandbox, 'outside')
  fs.mkdirSync(dir, { recursive: true })
  run(['init', '--scope', 'user', '--json'], { cwd: dir, env })
  const report = JSON.parse(run(['analytics', '--json', '--scope', 'user'], { cwd: dir, env }))
  if (report.scope !== 'user') throw new Error(`scope=${report.scope}`)
  if (report.project.label !== null) throw new Error(`a user store got a project label: ${report.project.label}`)
})

check('--schema prints exactly the shipped file', () => {
  const printed = run(['analytics', '--schema'])
  const shipped = fs.readFileSync(SCHEMA_FILE, 'utf8')
  if (printed !== shipped) throw new Error('the printed schema is not the file that ships')
  JSON.parse(printed)
  // It works with no store at all: a collector asks before it has one.
  const nowhere = path.join(sandbox, 'nowhere')
  fs.mkdirSync(nowhere)
  if (run(['analytics', '--schema'], { cwd: nowhere }) !== shipped) {
    throw new Error('--schema needs a store; it must not')
  }
})

check('a field added to the report without a schema change fails', () => {
  // The guard has to be able to fail, or it is decoration. Simulate the mistake:
  // take a real report, add a field, and require the validator to reject it.
  const dir = path.join(sandbox, 'empty')
  const report = JSON.parse(run(['analytics', '--json'], { cwd: dir }))
  report.undocumented = 1
  const problems = validate(report, schema)
  if (!problems.some((problem) => /undocumented key undocumented/.test(problem))) {
    throw new Error(`the validator accepted an undocumented field: ${JSON.stringify(problems.slice(0, 2))}`)
  }
  // And a missing required field is caught too.
  delete report.undocumented
  delete report.warnings
  if (!validate(report, schema).some((problem) => /missing warnings/.test(problem))) {
    throw new Error('the validator accepted a report with a required field missing')
  }
})

check('the merge rules say what to do with each kind of value', () => {
  const rule = (pointer) =>
    pointer.split('.').reduce((node, key) => node.properties?.[key] ?? node.items?.properties?.[key] ?? node.items ?? node, schema)['x-nebis-aggregate']
  const expectations = [
    ['records.total', 'sum'],
    ['proposals.acceptRate', 'ratio'],
    ['proposals.mergedInWindow', 'sum'],
    ['replay.window.improved', 'sum'],
    ['replay.window.excluded', 'sum'],
    ['skills.total', 'not-aggregated'],
    ['skills.names', 'union'],
    ['skills.readNames', 'union'],
    ['skills.neverRead', 'union'],
    ['scope', 'identity'],
    ['generatedAt', 'latest'],
    ['decay', 'derived'],
    ['agents', 'sum-by-key'],
  ]
  for (const [pointer, expected] of expectations) {
    const actual = rule(pointer)
    if (actual !== expected) throw new Error(`${pointer} merges by ${actual}, expected ${expected}`)
  }
})

fs.rmSync(sandbox, { recursive: true, force: true })
process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
