/**
 * P1 Recall & Knowledge Quality Tests:
 *   1. Offline Hybrid Retrieval (BM25/IDF discriminative weighting, lightweight
 *      stemming, built-in bilingual concept bridge, alias fusion).
 *   2. Knowledge Applicability (paths glob, taskTypes, OS filtering & boost,
 *      including CLI `--path` and prompt path extraction).
 *   3. Knowledge Confidence (explicit & derived confidence ranking lift).
 *   4. Benchmark metrics: Hit Rate (Hit@1/Hit@3), Precision, Fix Success Rate,
 *      and per-knowledge Regression Tracking in `baselineDiff`.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateE2E } from '../../../benchmarks/eval-e2e.mjs'
import { evaluateRecall } from '../../../benchmarks/eval-recall.mjs'
import { baselineDiff, buildReport } from '../../../benchmarks/run-all.mjs'
import {
  confidenceFactor,
  evaluateApplicability,
  extractContextPaths,
  matchGlob,
  normalizeApplicability,
  resolveConfidence,
  scoreHybridDocuments,
} from '../dist/recall-hybrid.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p1-recall-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR

  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env: opts.env ?? env,
      input: opts.input ?? undefined,
      encoding: 'utf8',
      timeout: 15000,
    })

  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  return { root, home, project, env, run }
}

test('P1-hybrid: BM25/IDF lifts discriminative rare terms, stemming, and bilingual concepts', () => {
  const docs = [
    { title: 'config', text: 'General project config file for daily development.', aliases: [] },
    { title: 'config', text: 'General config settings for local editor formatting.', aliases: [] },
    { title: 'db', text: 'Run Flyway database migration script before deploying config.', aliases: [] },
    { title: 'deploy', text: 'Always check rollback plan before production release.', aliases: [] },
  ]

  // 1. Rare term ("flyway" + stem "migrations" -> "migration") outranks generic "config"
  const s1 = scoreHybridDocuments('flyway migrations config', docs)
  assert.ok(s1[2].score > s1[0].score, `expected flyway migration doc (${s1[2].score}) > generic config (${s1[0].score})`)
  assert.ok(s1[2].match.bm25Score > 0)
  assert.ok(s1[2].match.stemScore > 0)

  // 2. Built-in bilingual bridge matches Chinese query to English rollback/release rule
  const s2 = scoreHybridDocuments('生产发版前如何做回滚预案', docs)
  assert.ok(s2[3].score > 0, 'bilingual concept bridge should match rollback/release')
  assert.ok(s2[3].match.bilingualHits >= 1)
})

test('P1-applicability: glob matching, path extraction, taskType and OS filtering', () => {
  assert.equal(matchGlob('packages/cli/**', 'packages/cli/src/recall.mjs'), true)
  assert.equal(matchGlob('packages/cli/**', 'packages/dsh/dist/index.js'), false)
  assert.equal(matchGlob('*.sql', 'db/migrations/001_init.sql'), true)

  const extracted = extractContextPaths('Please fix packages/cli/src/recall.mjs and schema.sql')
  assert.ok(extracted.includes('packages/cli/src/recall.mjs'))
  assert.ok(extracted.includes('schema.sql'))

  const sqlApp = normalizeApplicability({ applicability: { paths: ['**/*.sql'], taskTypes: ['bugfix'] } })
  assert.equal(evaluateApplicability(sqlApp, { paths: ['db/v1.sql'], taskType: 'bugfix' }).applicable, true)
  assert.equal(evaluateApplicability(sqlApp, { paths: ['db/v1.sql'], taskType: 'bugfix' }).boost, 1.25)
  assert.equal(evaluateApplicability(sqlApp, { paths: ['src/App.tsx'], taskType: 'bugfix' }).applicable, false)
  assert.equal(evaluateApplicability(sqlApp, { paths: ['db/v1.sql'], taskType: 'simple-qa' }).applicable, false)

  const linuxOnly = normalizeApplicability({ applicability: { os: ['linux'] } })
  assert.equal(evaluateApplicability(linuxOnly, { platform: 'darwin' }).applicable, false)
  assert.equal(evaluateApplicability(linuxOnly, { platform: 'linux' }).applicable, true)
})

test('P1-confidence & CLI recall: applicability filters wrong path and confidence lifts verified rules', (t) => {
  const fx = makeSandbox(t)
  const now = new Date().toISOString()
  const rows = [
    {
      id: 'm-low-conf',
      scope: 'project',
      status: 'merged',
      ts: now,
      kind: 'fact',
      claim: 'Use strict SQL timeout settings for query execution.',
      confidence: 0.3,
      applicability: { paths: ['db/**/*.sql'] },
      evidence: [{ session: 's1', step: 1, signal: 'S1' }],
    },
    {
      id: 'm-high-conf',
      scope: 'project',
      status: 'merged',
      ts: now,
      kind: 'fact',
      claim: 'Use strict SQL timeout settings for query execution in production.',
      confidence: 0.95,
      applicability: { paths: ['db/**/*.sql'] },
      evidence: [{ session: 's1', step: 1, signal: 'S1' }, { session: 's2', step: 1, signal: 'S1' }],
    },
    {
      id: 'm-ui-only',
      scope: 'project',
      status: 'merged',
      ts: now,
      kind: 'fact',
      claim: 'Use strict timeout settings for frontend React fetch calls.',
      confidence: 0.9,
      applicability: { paths: ['web/**/*.tsx'] },
      evidence: [{ session: 's3', step: 1, signal: 'S1' }],
    },
  ]
  fs.writeFileSync(path.join(fx.project, '.nebis', 'memory.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`)

  // 1. Query with `--path db/migrations/01.sql`: filters out web-only rule, ranks high-confidence SQL rule first
  const resSql = fx.run(['recall', '--scope', 'project', '--path', 'db/migrations/01.sql', '--json', '--', 'SQL timeout settings'])
  assert.equal(resSql.status, 0, resSql.stderr)
  const parsedSql = JSON.parse(resSql.stdout)
  assert.equal(parsedSql.hits.length, 2)
  assert.equal(parsedSql.hits[0].id, 'm-high-conf')
  assert.equal(parsedSql.hits[0].confidence, 0.95)
  assert.ok(!parsedSql.hits.some((h) => h.id === 'm-ui-only'), 'web-only rule must be filtered out for SQL path')

  // 2. Query with `--path web/src/App.tsx`: filters out SQL-only rules and returns UI rule
  const resWeb = fx.run(['recall', '--scope', 'project', '--path', 'web/src/App.tsx', '--json', '--', 'timeout settings'])
  assert.equal(resWeb.status, 0, resWeb.stderr)
  const parsedWeb = JSON.parse(resWeb.stdout)
  assert.equal(parsedWeb.hits.length, 1)
  assert.equal(parsedWeb.hits[0].id, 'm-ui-only')

  // 3. Derived confidence scales monotonically with evidence & verification tier
  const baseC = resolveConfidence({ evidence: [{ session: 's1' }] })
  const strongC = resolveConfidence({
    evidence: [{ session: 's1' }, { session: 's2' }],
    promotedFrom: ['/tmp/repo-a', '/tmp/repo-b'],
    verificationTier: 'T3',
  })
  assert.ok(strongC > baseC)
  assert.ok(confidenceFactor(strongC) > confidenceFactor(baseC))
})

test('P1-benchmarks: Hit Rate, Fix Success Rate, and per-knowledge Regression Tracking', () => {
  // 1. Recall evaluator reports Hit Rate and supports path-scoped applicability queries
  const corpus = {
    memory: [
      { id: 'm-sql', claim: 'Always add index concurrently in PostgreSQL.', applicability: { paths: ['db/**/*.sql'] }, confidence: 0.9 },
      { id: 'm-css', claim: 'Always add index z-index token in CSS.', applicability: { paths: ['web/**/*.css'] }, confidence: 0.9 },
    ],
    skills: [],
  }
  const queries = [
    { id: 'q1', query: 'add index', paths: ['db/01.sql'], expected: ['memory:m-sql'], slice: 'applicability' },
  ]
  const rec = evaluateRecall({ corpus, queries, limit: 3 })
  assert.equal(rec.hitRateAt1, 100)
  assert.equal(rec.hitRateAt3, 100)
  assert.equal(rec.precision, 100)

  // 2. E2E evaluator emits per-knowledge tracking and baselineDiff detects per-knowledge regression
  const e2e = evaluateE2E({ runs: 1, driver: 'mock', limit: 3 })
  assert.ok(Array.isArray(e2e.knowledgeTracking) && e2e.knowledgeTracking.length > 0)
  for (const row of e2e.knowledgeTracking) {
    assert.equal(typeof row.id, 'string')
    assert.equal(typeof row.hitRate, 'number')
    assert.equal(typeof row.regressionRate, 'number')
  }

  const report = buildReport()
  assert.equal(report.suites.recall.hitRateAt1, report.suites.recall.recallAt1)
  assert.ok(Array.isArray(report.suites.e2e.knowledgeTracking))

  const degraded = structuredClone(report)
  const targetRule =
    degraded.suites.e2e.knowledgeTracking.find((r) => typeof r.fixSuccessRate === 'number' && r.fixSuccessRate > 0) ??
    degraded.suites.e2e.knowledgeTracking[0]
  targetRule.fixSuccessRate = 0
  targetRule.regressionRate = 50
  const diff = baselineDiff(degraded, report)
  assert.ok(Array.isArray(diff.knowledgeRegressions) && diff.knowledgeRegressions.length >= 1)
  assert.ok(diff.alerts.some((a) => a.scope === 'knowledge' && a.metric === `knowledge.${targetRule.id}`))
})
