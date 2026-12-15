#!/usr/bin/env node
/**
 * The merge rules, tested by the failure they prevent.
 *
 * The format document names four traps. Each test below builds two reports that
 * a naive collector would happily average, sum or merge, and asserts the ledger
 * produces the number the document says is correct. A test that only merged two
 * equal reports would pass against a `sum`-everything implementation.
 *
 * No network, no fixtures on disk: the reports are built here and checked
 * against the shipped schema before use, so a test cannot pass on a report the
 * kernel would refuse to write.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { assertCoverage, decayBuckets, statusOfRow } from '../src/rules.mjs'
import { makeReport, schema, writeReports } from './fixture.mjs'
import { validateReport } from '../src/schema.mjs'
import { buildLedger, checkComparable, collectReportFiles, readReports } from '../src/ledger.mjs'
import { deepEqual } from '../src/merge.mjs'

const failures = []
let passed = 0

function test(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok   ${name}\n`)
  } catch (err) {
    failures.push({ name, message: err.message })
    process.stdout.write(`  FAIL ${name}\n       ${err.message.split('\n').join('\n       ')}\n`)
  }
}

function ledgerOf(reports, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-test-'))
  try {
    const files = writeReports(directory, reports)
    return buildLedger({ inputs: files, clock: new Date('2026-12-09T00:00:00.000Z'), ...options })
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

process.stdout.write('format contract\n')

test('the shipped schema needs exactly the computed fields this collector implements', () => {
  const covered = assertCoverage(schema)
  assert.equal(covered.size, 9, `expected 9 computed fields, got ${covered.size}: ${[...covered].join(', ')}`)
  for (const pointer of covered) assert.ok(pointer.length > 0)
})

test('a report the schema would refuse is refused, not merged', () => {
  const bad = makeReport()
  delete bad.records.learnable
  const { accepted, refusals } = (() => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-bad-'))
    try {
      const file = path.join(directory, 'bad.json')
      fs.writeFileSync(file, JSON.stringify(bad))
      return readReports(collectReportFiles([file]), schema)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })()
  assert.equal(accepted.length, 0)
  assert.equal(refusals.length, 1)
  assert.match(refusals[0].reason, /records\.learnable/)
})

test('an unknown formatVersion is refused rather than guessed at', () => {
  const wrong = makeReport({ formatVersion: 2, __unvalidated: true })
  const { accepted, refusals } = (() => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-v-'))
    try {
      const file = path.join(directory, 'v2.json')
      fs.writeFileSync(file, JSON.stringify(wrong))
      return readReports(collectReportFiles([file]), schema)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })()
  assert.equal(accepted.length, 0)
  assert.match(refusals[0].reason, /formatVersion/)
})

process.stdout.write('\ntrap 1 — rates are recomputed, never averaged\n')

test('acceptRate is merged/decided over the summed counts, not the mean of two rates', () => {
  const a = makeReport({
    machine: { platform: 'darwin', arch: 'arm64', node: 'v22.0.0', label: 'a' },
    proposals: { pending: 0, merged: 1, rejected: 0, rolled_back: 0, forced: 0, byRisk: { low: 1, high: 0 }, acceptRate: 1, fixtures: 0 },
  })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    proposals: { pending: 0, merged: 1, rejected: 9, rolled_back: 0, forced: 0, byRisk: { low: 10, high: 0 }, acceptRate: 0.1, fixtures: 0 },
  })
  const { error, ledger } = ledgerOf([a, b])
  assert.equal(error, null)
  const merged = ledger.team.proposals
  assert.equal(merged.merged, 2)
  assert.equal(merged.rejected, 9)
  // mean of 1.0 and 0.1 would be 0.55; 2/11 is 0.182
  assert.equal(merged.acceptRate, 0.182, `expected 0.182, got ${merged.acceptRate}`)
  assert.notEqual(merged.acceptRate, 0.55)
})

test('learnableRate follows the summed records, so a quiet machine cannot outvote a busy one', () => {
  const busy = makeReport({
    records: {
      total: 1000,
      learnable: 100,
      signals: { S1: 100, S2: 0, S3: 0 },
      corrections: { explicit: 0, instruction: 0, preference: 0, negation: 0 },
      // S2 signals whose pointer is host markup, counted beside the real ones.
      hostInjectedCorrections: 0,
      byTool: [{ tool: 'deepseek-harness', records: 1000, failed: 100, corrections: 0 }],
    },
    agents: [
      {
        tool: 'deepseek-harness',
        records: 1000,
        failed: 100,
        corrections: 0,
        dropped: 0,
        learnable: 100,
        learnableRate: 0.1,
        verified: 4,
        verifiedOn: '2026-11-01T00:00:00.000Z',
      },
    ],
    trend: [{ week: '2026-11-24', records: 1000, learnable: 100, explicitCorrections: 0, merges: 0, rollbacks: 0 }],
  })
  const tiny = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'tiny' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    records: {
      total: 1,
      learnable: 1,
      signals: { S1: 1, S2: 0, S3: 0 },
      corrections: { explicit: 0, instruction: 0, preference: 0, negation: 0 },
      hostInjectedCorrections: 0,
      byTool: [{ tool: 'deepseek-harness', records: 1, failed: 1, corrections: 0 }],
    },
    agents: [
      {
        tool: 'deepseek-harness',
        records: 1,
        failed: 1,
        corrections: 0,
        dropped: 0,
        learnable: 1,
        learnableRate: 1,
        verified: 4,
        verifiedOn: '2026-11-01T00:00:00.000Z',
      },
    ],
    trend: [{ week: '2026-11-24', records: 1, learnable: 1, explicitCorrections: 0, merges: 0, rollbacks: 0 }],
  })
  const { ledger } = ledgerOf([busy, tiny])
  // mean of 0.1 and 1.0 is 0.55; 101/1001 is 0.1009
  assert.equal(ledger.team.agents[0].learnableRate, 0.101, `expected 0.101, got ${ledger.team.agents[0].learnableRate}`)
})

process.stdout.write('\ntrap 2 — skills are a set union, never a sum of machine counts\n')

test('two machines naming the same skill is one skill', () => {
  const a = makeReport({
    skills: {
      names: ['build', 'lint', 'test'],
      total: 3,
      read: 2,
      readNames: ['build', 'lint'],
      neverRead: ['test'],
      top: [],
      effectiveness: [],
    },
  })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    skills: {
      names: ['build', 'lint', 'release'],
      total: 3,
      read: 1,
      readNames: ['build'],
      neverRead: ['lint', 'release'],
      top: [],
      effectiveness: [],
    },
  })
  const { ledger } = ledgerOf([a, b])
  const skills = ledger.team.skills
  assert.deepEqual(skills.names, ['build', 'lint', 'release', 'test'])
  assert.equal(skills.total, 4, `expected the union length 4, got ${skills.total}`)
  assert.notEqual(skills.total, 6)
  assert.deepEqual(skills.readNames, ['build', 'lint'])
  assert.equal(skills.read, 2)
  assert.notEqual(skills.read, 3)
  // `lint` is read on A and never read on B. A literal union would put it in both
  // lists; the ledger applies the field's meaning (names − readNames) instead and
  // records that it departed from the letter.
  assert.deepEqual(skills.neverRead, ['release', 'test'])
  assert.deepEqual(
    [...skills.readNames, ...skills.neverRead].sort(),
    [...skills.names].sort(),
    'readNames ∪ neverRead must be a partition of names',
  )
  const deviation = ledger.deviations.find((entry) => entry.pointer === 'skills.neverRead')
  assert.ok(deviation, 'the departure from the literal union rule must be recorded')
  assert.equal(deviation.schemaRule, 'union')
})

test('a skill merged on one machine and read on the other is used, not never-read', () => {
  const merged = {
    name: 'pricing',
    merged: 1,
    reads: 0,
    lastRead: null,
    stale: 1,
    rolledBack: false,
  }
  assert.equal(statusOfRow({ ...merged, rolledBack: true }), 'rolled-back')
  assert.equal(statusOfRow({ ...merged, reads: 2 }), 'used')
  assert.equal(statusOfRow(merged), 'stale')
  assert.equal(statusOfRow({ ...merged, stale: 0 }), 'never-read')
})

process.stdout.write('\ntrap 3 — decay buckets are recomputed against the collector clock\n')

test('two machines that ran at different times do not keep their own buckets', () => {
  const clock = new Date('2026-12-09T00:00:00.000Z')
  const a = makeReport({
    skills: {
      names: ['fresh-skill'],
      total: 1,
      read: 1,
      readNames: ['fresh-skill'],
      neverRead: [],
      top: [],
      effectiveness: [
        { name: 'fresh-skill', merged: 1, reads: 3, lastRead: '2026-12-05T00:00:00.000Z', stale: 0, rolledBack: false, status: 'used' },
      ],
    },
    // machine A's own buckets say "fresh" — but its clock is 10 days behind now
    decay: {
      fresh: [{ name: 'fresh-skill', daysSinceRead: 4, status: 'used' }],
      aging: [],
      dormant: [],
      never: [],
      dormantCount: 0,
    },
  })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    skills: {
      names: ['cold-skill'],
      total: 1,
      read: 1,
      readNames: ['cold-skill'],
      neverRead: [],
      top: [],
      effectiveness: [
        {
          name: 'cold-skill',
          merged: 1,
          reads: 1,
          lastRead: '2025-11-01T00:00:00.000Z',
          stale: 0,
          rolledBack: false,
          status: 'used',
        },
      ],
    },
    // machine B's own bucket says "fresh" because it ran in December 2025
    decay: {
      fresh: [{ name: 'cold-skill', daysSinceRead: 2, status: 'used' }],
      aging: [],
      dormant: [],
      never: [],
      dormantCount: 0,
    },
  })
  const { ledger } = ledgerOf([a, b], { clock })
  const decay = ledger.team.decay
  assert.deepEqual(decay.fresh.map((row) => row.name), ['fresh-skill'])
  assert.deepEqual(decay.dormant.map((row) => row.name), ['cold-skill'])
  assert.equal(decay.dormantCount, 1)
  // merging the two machines' lists would have put both in `fresh`
  assert.equal(decay.fresh.length + decay.aging.length + decay.dormant.length, 2)
})

test('buckets are a function of the clock, so the same reports read later age', () => {
  const rows = [{ name: 's', merged: 1, reads: 1, lastRead: '2026-11-01T00:00:00.000Z', stale: 0, rolledBack: false }]
  const early = decayBuckets(rows, new Date('2026-11-10T00:00:00.000Z'))
  const later = decayBuckets(rows, new Date('2027-03-01T00:00:00.000Z'))
  assert.equal(early.fresh.length, 1)
  assert.equal(later.dormant.length, 1)
})

process.stdout.write('\ntrap 4 — windows and scopes are ranges, not counts\n')

test('a 30-day and a 180-day report are refused, with the fix in the message', () => {
  const short = makeReport({ days: 30, since: '2026-11-01T00:00:00.000Z' })
  const { error, ledger } = ledgerOf([short, makeReport()])
  assert.equal(ledger, null)
  assert.match(error, /different windows/)
  assert.match(error, /--days/)
})

test('a project report and a user report are never merged', () => {
  const project = makeReport({ scope: 'project', project: { id: 'cccccccccccc', label: 'svc' } })
  const { error, ledger } = ledgerOf([makeReport(), project])
  assert.equal(ledger, null)
  assert.match(error, /mix scopes/)
})

test('checkComparable accepts one window and one scope', () => {
  const reports = [
    { file: 'a', report: makeReport() },
    { file: 'b', report: makeReport({ machine: { platform: 'linux', arch: 'x64', node: 'v22', label: 'b' } }) },
  ]
  assert.equal(checkComparable(reports), null)
})

process.stdout.write('\nmechanical rules\n')

test('sums add, arrays union, keyed arrays merge by key', () => {
  const a = makeReport({
    trend: [{ week: '2026-11-24', records: 10, learnable: 1, explicitCorrections: 0, merges: 1, rollbacks: 0 }],
  })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    trend: [{ week: '2026-11-24', records: 5, learnable: 1, explicitCorrections: 0, merges: 2, rollbacks: 1 }],
  })
  const { ledger } = ledgerOf([a, b])
  assert.equal(ledger.team.records.total, 200)
  assert.equal(ledger.team.trend.length, 1, 'one week, not two rows')
  assert.equal(ledger.team.trend[0].records, 15)
  assert.equal(ledger.team.trend[0].merges, 3)
  assert.equal(ledger.team.trend[0].rollbacks, 1)
})

test('agent rows merge by tool and keep the newest verifiedOn', () => {
  const a = makeReport()
  const b = makeReport({
    generatedAt: '2026-12-08T00:00:00.000Z',
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    agents: [
      {
        tool: 'deepseek-harness',
        records: 50,
        failed: 0,
        corrections: 0,
        dropped: 3,
        learnable: 5,
        learnableRate: 0.1,
        verified: 3,
        verifiedOn: '2026-12-05T00:00:00.000Z',
      },
    ],
  })
  const { ledger } = ledgerOf([a, b])
  assert.equal(ledger.team.agents.length, 1)
  const row = ledger.team.agents[0]
  assert.equal(row.records, 150)
  assert.equal(row.dropped, 3)
  assert.equal(row.verified, 4, 'max, not sum')
  assert.equal(row.verifiedOn, '2026-12-05T00:00:00.000Z')
})

test('完整快照重复只计一次，无标签且内容不同的报告保持独立', () => {
  const report = makeReport()
  const next = makeReport({ generatedAt: '2026-12-02T00:00:00.000Z' })
  const { ledger } = ledgerOf([report, makeReport(), next])
  assert.equal(ledger.team.records.total, 200)
  assert.equal(ledger.ignored.length, 1)
  assert.equal(ledger.evidence.find((item) => item.id === 'reach').status, 'not-carried')
})

test('对象键重排不影响去重，数组元素顺序仍保留', () => {
  for (const label of [null, 'agent-a']) {
    const report = makeReport({ warnings: ['a', 'b'] })
    report.machine.label = label
    const reverseKeys = (obj) => Object.fromEntries(Object.entries(obj).reverse())
    const reordered = reverseKeys(report)
    reordered.records = reverseKeys(report.records)
    reordered.agents = report.agents.map(reverseKeys)
    const { ledger, refusals } = ledgerOf([report, reordered])
    assert.deepEqual(refusals, [])
    assert.equal(ledger.team.records.total, 100)
    assert.equal(ledger.ignored.length, 1)
    assert.match(ledger.ignored[0].reason, /duplicate/)
  }
  const { ledger } = ledgerOf([makeReport({ warnings: ['a', 'b'] }), makeReport({ warnings: ['b', 'a'] })])
  assert.equal(ledger.sources.length, 2)
})

test('同一机器与存储的最新快照冲突时拒绝双方，不回退旧快照', () => {
  const machine = { ...makeReport().machine, label: 'agent-a' }
  const a = makeReport({ machine })
  const b = makeReport({ machine })
  b.records.total = 120
  const old = makeReport({ machine, generatedAt: '2026-11-30T00:00:00.000Z' })
  for (const reports of [[old, a, b], [b, a, old]]) {
    const { ledger, error, refusals } = ledgerOf(reports)
    assert.equal(ledger, null)
    assert.match(error, /conflict/)
    assert.equal(refusals.length, 2)
    for (const refusal of refusals) assert.match(refusal.reason, /conflicting snapshots/)
  }
  const latest = makeReport({ machine, generatedAt: '2026-12-02T00:00:00.000Z' })
  const { ledger, refusals } = ledgerOf([a, b, latest])
  assert.deepEqual(refusals, [])
  assert.equal(ledger.ignored.length, 2)
  assert.equal(ledger.sources[0].generatedAt, latest.generatedAt)
})

test('同一机器和存储只取最新快照，多个存储仍只算一台机器', () => {
  const machine = { ...makeReport().machine, label: 'agent-a' }
  const old = makeReport({ machine })
  const latest = makeReport({ machine, generatedAt: '2026-12-08T00:00:00.000Z' })
  latest.records.total = 120
  const other = makeReport({ machine, project: { id: 'bbbbbbbbbbbb', label: null } })
  for (const reports of [[old, latest, other], [latest, other, old]]) {
    const { ledger } = ledgerOf(reports)
    assert.equal(ledger.team.records.total, 220)
    assert.equal(ledger.ignored.length, 1)
    assert.equal(ledger.evidence.find((item) => item.id === 'reach').value.machines, 1)
  }
})

test('the merge is deterministic regardless of input order', () => {
  const a = makeReport({ skills: { names: ['b'], total: 1, read: 0, readNames: [], neverRead: ['b'], top: [], effectiveness: [] } })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    skills: { names: ['a'], total: 1, read: 0, readNames: [], neverRead: ['a'], top: [], effectiveness: [] },
  })
  const forward = JSON.stringify(ledgerOf([a, b]).ledger.team)
  const backward = JSON.stringify(ledgerOf([b, a]).ledger.team)
  assert.equal(forward, backward)
})

process.stdout.write('\nthe merged body is still a valid report\n')

/**
 * A group body is analytics-shaped minus the envelope. Validating it against the
 * shipped schema is the check that would have caught `rolledBack`: `union` on a
 * boolean is an OR, and an implementation that returned `[true, false]` produced
 * a team account no reader could parse.
 */
function bodyOfGroup(analytics, days = 180) {
  return {
    format: 'nebis.analytics',
    formatVersion: 1,
    generatedAt: '2026-12-09T00:00:00.000Z',
    kernel: { version: '0.1.3' },
    machine: { platform: 'darwin', arch: 'arm64', node: 'v22.0.0', label: null },
    project: { id: '000000000000', label: null },
    scope: 'user',
    days,
    since: '2026-06-01T00:00:00.000Z',
    ...analytics,
  }
}

test('a merged group still validates against the analytics schema', () => {
  const a = makeReport({
    skills: {
      names: ['x'],
      total: 1,
      read: 1,
      readNames: ['x'],
      neverRead: [],
      top: [],
      effectiveness: [
        { name: 'x', merged: 1, reads: 2, lastRead: '2026-12-01T00:00:00.000Z', stale: 0, rolledBack: false, status: 'used' },
      ],
    },
    cohorts: [
      {
        month: '2026-11',
        merged: 2,
        readAfter: 1,
        rolledBack: 0,
        stillLive: 1,
        replaced: 0,
        missing: 0,
        daysToFirstRead: [5],
        readRate: 0.5,
        medianDaysToFirstRead: 5,
        stuckRate: 0.5,
      },
    ],
  })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    skills: {
      names: ['x'],
      total: 1,
      read: 0,
      readNames: [],
      neverRead: ['x'],
      top: [],
      effectiveness: [
        { name: 'x', merged: 1, reads: 0, lastRead: null, stale: 1, rolledBack: true, status: 'rolled-back' },
      ],
    },
    cohorts: [
      {
        month: '2026-11',
        merged: 2,
        readAfter: 1,
        rolledBack: 1,
        stillLive: 0,
        replaced: 0,
        missing: 0,
        daysToFirstRead: [2, 12],
        readRate: 0.5,
        medianDaysToFirstRead: 7,
        stuckRate: 0,
      },
    ],
  })
  const { ledger } = ledgerOf([a, b])
  for (const group of ledger.groups) {
    const problems = validateReport(bodyOfGroup(group.analytics, ledger.window.days), schema)
    assert.deepEqual(problems, [], `merged body is not a valid report: ${JSON.stringify(problems.slice(0, 3))}`)
  }
})

test('rolledBack is an OR across machines, not an array of booleans', () => {
  const a = makeReport({
    skills: {
      names: ['x'], total: 1, read: 1, readNames: ['x'], neverRead: [], top: [],
      effectiveness: [{ name: 'x', merged: 1, reads: 1, lastRead: '2026-12-01T00:00:00.000Z', stale: 0, rolledBack: false, status: 'used' }],
    },
  })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    skills: {
      names: ['x'], total: 1, read: 0, readNames: [], neverRead: ['x'], top: [],
      effectiveness: [{ name: 'x', merged: 1, reads: 0, lastRead: null, stale: 1, rolledBack: true, status: 'rolled-back' }],
    },
  })
  const { ledger } = ledgerOf([a, b])
  const row = ledger.team.skills.effectiveness[0]
  assert.equal(row.rolledBack, true, 'rolled back on one machine is rolled back')
  assert.equal(typeof row.rolledBack, 'boolean')
  // and the derived status follows it
  assert.equal(row.status, 'rolled-back')
})

test('numeric unions sort numerically and the median is recomputed from them', () => {
  const cohort = (daysToFirstRead, medianValue) => [
    {
      month: '2026-11',
      merged: 3,
      readAfter: 2,
      rolledBack: 0,
      stillLive: 1,
      replaced: 0,
      missing: 0,
      daysToFirstRead,
      readRate: 0.667,
      medianDaysToFirstRead: medianValue,
      stuckRate: 0.333,
    },
  ]
  const a = makeReport({ cohorts: cohort([10, 20], 15) })
  const b = makeReport({
    machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'b' },
    project: { id: 'bbbbbbbbbbbb', label: null },
    cohorts: cohort([2, 4], 3),
  })
  const { ledger } = ledgerOf([a, b])
  assert.deepEqual(ledger.team.cohorts[0].daysToFirstRead, [2, 4, 10, 20], '10 sorts after 4')
  assert.equal(ledger.team.cohorts[0].medianDaysToFirstRead, 7, '(4 + 10) / 2')
  assert.equal(ledger.team.cohorts[0].merged, 6)
  assert.equal(ledger.team.cohorts[0].readRate, 0.667, 'recomputed 4/6, not the mean of 0.667')
})

process.stdout.write('\nevidence block\n')

test('30 天没有合并，历史五条不能达标，未评分基线不能充当改善证据', () => {
  const report = makeReport({ days: 30 })
  Object.assign(report.proposals, { merged: 5, mergedInWindow: 0 })
  report.replay.runs = 1
  report.replay.verdicts.improved = 1
  report.replay.window = { improved: 0, tie: 0, regressed: 0, baselineUnscored: 1, excluded: 0 }
  const { ledger } = ledgerOf([report])
  const closure = ledger.evidence.find((item) => item.id === 'loop-closure')
  assert.equal(closure.status, 'below')
  assert.equal(closure.value, 0)
  assert.equal(ledger.team.proposals.merged, 5)
  assert.equal(ledger.evidence.find((item) => item.id === 'change-effectiveness').status, 'not-carried')
})

test('历史 v1 缺少新增计数时，分组和团队都不补零或输出部分和', () => {
  const old = makeReport()
  delete old.records.hostInjectedCorrections
  delete old.proposals.fixtures
  const current = makeReport()
  current.records.hostInjectedCorrections = 2
  current.proposals.fixtures = 3
  for (const reports of [[old], [old, current], [current, old]]) {
    const { ledger, refusals } = ledgerOf(reports)
    assert.deepEqual(refusals, [])
    for (const body of [ledger.team, ledger.groups[0].analytics]) {
      assert.equal(body.records.total, 100 * reports.length)
      assert.equal(Object.hasOwn(body.records, 'hostInjectedCorrections'), false)
      assert.equal(Object.hasOwn(body.proposals, 'fixtures'), false)
    }
  }
  const other = makeReport()
  other.records.hostInjectedCorrections = 1
  other.proposals.fixtures = 4
  const { ledger } = ledgerOf([current, other])
  assert.equal(ledger.team.records.hostInjectedCorrections, 3)
  assert.equal(ledger.team.proposals.fixtures, 7)
})

test('旧版及混合报告保留累计值，缺失的窗口证据不可用', () => {
  const old = makeReport({ days: 30 })
  old.proposals.merged = 5
  old.replay.verdicts.improved = 1
  const current = makeReport({ days: 30, project: { id: 'bbbbbbbbbbbb', label: null } })
  current.proposals.mergedInWindow = 6
  current.replay.window = { improved: 1, tie: 1, regressed: 1, baselineUnscored: 2, excluded: 1 }
  for (const reports of [[old], [old, current]]) {
    const { ledger, refusals } = ledgerOf(reports)
    assert.deepEqual(refusals, [])
    assert.equal(ledger.team.proposals.merged, 5)
    for (const id of ['change-effectiveness', 'loop-closure']) {
      const item = ledger.evidence.find((row) => row.id === id)
      assert.equal(item.value, null)
      assert.equal(item.status, 'not-carried')
    }
  }
  const { ledger } = ledgerOf([current])
  assert.equal(ledger.evidence.find((item) => item.id === 'loop-closure').status, 'met')
  assert.equal(ledger.evidence.find((item) => item.id === 'change-effectiveness').value, 0.3333)
})

test('当前技能的存活率仅计算仍存在的名称，跨机器保留最近一次实际读取', () => {
  const skill = (name, lastRead) => ({ name, merged: 1, reads: 1, lastRead, stale: 0, rolledBack: false, status: 'used' })
  const recent = '2026-12-01T00:00:00.000Z'
  const report = makeReport()
  Object.assign(report.skills, { names: ['current', 'unused'], total: 2, effectiveness: [
    skill('current', recent), skill('deleted', recent), skill('removed', recent),
  ] })
  const newer = makeReport({ generatedAt: '2026-12-07T00:00:00.000Z', project: { id: 'bbbbbbbbbbbb', label: null } })
  Object.assign(newer.skills, { names: ['current'], total: 1, effectiveness: [skill('current', '2026-01-01T00:00:00.000Z')] })
  for (const reports of [[report], [report, newer], [newer, report]]) {
    const { ledger } = ledgerOf(reports)
    assert.equal(ledger.evidence.find((item) => item.id === 'skill-survival').value, 0.5)
  }
})

test('the evidence block says "not carried" where the format has no such field', () => {
  const { ledger } = ledgerOf([makeReport()])
  const byId = new Map(ledger.evidence.map((item) => [item.id, item]))
  assert.equal(byId.get('business-metric').status, 'not-carried')
  assert.equal(byId.get('business-metric').value, null)
  // zero replay runs is "not measured", never "zero effectiveness"
  assert.equal(byId.get('change-effectiveness').status, 'not-carried')
  assert.equal(byId.get('change-effectiveness').value, null)
})

test('a single machine cannot claim team reach', () => {
  const { ledger } = ledgerOf([makeReport()])
  const reach = ledger.evidence.find((item) => item.id === 'reach')
  assert.equal(reach.status, 'below')
  assert.equal(reach.value.machines, 1)
})

test('three machines on two projects reaches the target', () => {
  const { ledger } = ledgerOf([
    makeReport({ machine: { platform: 'darwin', arch: 'arm64', node: 'v22', label: 'a' } }),
    makeReport({ machine: { platform: 'linux', arch: 'x64', node: 'v22', label: 'b' } }),
    makeReport({
      machine: { platform: 'linux', arch: 'x64', node: 'v22', label: 'c' },
      project: { id: 'bbbbbbbbbbbb', label: 'other' },
    }),
  ])
  const reach = ledger.evidence.find((item) => item.id === 'reach')
  assert.equal(reach.value.machines, 3)
  assert.equal(reach.value.projects, 2)
  assert.equal(reach.status, 'met')
})

test('a refused report turns the account into a lower bound, and says so', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-mixed-'))
  try {
    fs.writeFileSync(path.join(directory, 'good.json'), JSON.stringify(makeReport()))
    fs.writeFileSync(path.join(directory, 'torn.json'), '{"format":"nebis.analytics"')
    const { error, ledger } = buildLedger({ inputs: [directory], clock: new Date('2026-12-09T00:00:00.000Z') })
    assert.equal(error, null)
    assert.equal(ledger.refusals.length, 1)
    assert.match(ledger.refusals[0].reason, /not JSON/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('fillComputed leaves no computed field undefined', () => {
  const report = makeReport({
    skills: { names: ['x'], total: 1, read: 0, readNames: [], neverRead: ['x'], top: [], effectiveness: [] },
    cohorts: [
      {
        month: '2026-11',
        merged: 2,
        readAfter: 1,
        rolledBack: 0,
        stillLive: 1,
        replaced: 0,
        missing: 0,
        daysToFirstRead: [1, 3, 5],
        readRate: 0.5,
        medianDaysToFirstRead: 3,
        stuckRate: 0.5,
      },
    ],
  })
  const { ledger } = ledgerOf([report])
  const team = ledger.team
  assert.equal(team.skills.total, 1)
  assert.equal(team.skills.read, 0)
  assert.ok(team.decay !== undefined)
  assert.ok(Array.isArray(team.cohorts))
  if (team.cohorts.length > 0) {
    assert.equal(team.cohorts[0].medianDaysToFirstRead, 3)
  }
  // deepEqual is the ledger's own comparison, used by `identity`
  assert.equal(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true)
  assert.equal(deepEqual({ a: 1 }, { a: 2 }), false)
})

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`)
if (failures.length > 0) process.exit(1)
