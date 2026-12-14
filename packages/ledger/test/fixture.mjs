/**
 * Test fixtures: a complete, schema-valid analytics report.
 *
 * Every required field is present because the ledger refuses anything the schema
 * would refuse. A fixture that only half-matches the format would test the
 * fixture's tolerance instead of the merge.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { loadSchema, validateReport } from '../src/schema.mjs'

export const schema = loadSchema()

/**
 * A complete report. Every required field is present because the ledger refuses
 * anything the schema would refuse, and a fixture that only half-matches the
 * format would test the fixture's tolerance instead of the merge.
 */
export function makeReport(overrides = {}) {
  const base = {
    format: 'nebis.analytics',
    formatVersion: 1,
    generatedAt: '2026-12-01T00:00:00.000Z',
    kernel: { version: '0.1.3' },
    machine: { platform: 'darwin', arch: 'arm64', node: 'v22.0.0', label: null },
    project: { id: 'aaaaaaaaaaaa', label: null },
    scope: 'user',
    days: 180,
    since: '2026-06-01T00:00:00.000Z',
    records: {
      total: 100,
      learnable: 10,
      signals: { S1: 8, S2: 2, S3: 0 },
      corrections: { explicit: 1, instruction: 1, preference: 0, negation: 0 },
      // S2 signals whose pointer is host markup, counted beside the real ones.
      hostInjectedCorrections: 0,
      byTool: [{ tool: 'deepseek-harness', records: 100, failed: 8, corrections: 2 }],
    },
    batches: { closed: 1, productive: 1, empty: 0, undecided: 0 },
    proposals: {
      pending: 0,
      merged: 0,
      rejected: 0,
      rolled_back: 0,
      forced: 0,
      byRisk: { low: 0, high: 0 },
      acceptRate: null,
      // Proposals a maintainer filed to exercise the kernel. Summed across
      // machines like the other counts, and excluded from the gate's totals.
      fixtures: 0,
    },
    skills: {
      names: [],
      total: 0,
      read: 0,
      readNames: [],
      neverRead: [],
      top: [],
      effectiveness: [],
    },
    cohorts: [],
    decay: { fresh: [], aging: [], dormant: [], never: [], dormantCount: 0 },
    agents: [
      {
        tool: 'deepseek-harness',
        records: 100,
        failed: 8,
        corrections: 2,
        dropped: 0,
        learnable: 10,
        learnableRate: 0.1,
        verified: 4,
        verifiedOn: '2026-11-01T00:00:00.000Z',
      },
    ],
    trend: [
      { week: '2026-11-24', records: 100, learnable: 10, explicitCorrections: 1, merges: 0, rollbacks: 0 },
    ],
    promotion: { roots: [], candidates: [] },
    replay: { runs: 0, verdicts: { improved: 0, tie: 0, regressed: 0 }, executors: { local: 0, docker: 0, unrecorded: 0 } },
    memory: {
      active: 0,
      scheduled: 0,
      expired: 0,
      retired: 0,
      rolled_back: 0,
      superseded: 0,
      proposed: 0,
    },
    warnings: [],
  }
  const merged = { ...base, ...overrides }
  if (overrides.__unvalidated === true) {
    delete merged.__unvalidated
    return merged
  }
  const problems = validateReport(merged, schema)
  assert.deepEqual(problems, [], `fixture is not schema-valid: ${JSON.stringify(problems.slice(0, 3))}`)
  return merged
}

export function writeReports(directory, reports) {
  fs.mkdirSync(directory, { recursive: true })
  return reports.map((report, index) => {
    const file = path.join(directory, `m${index}.json`)
    fs.writeFileSync(file, JSON.stringify(report, null, 2))
    return file
  })
}

