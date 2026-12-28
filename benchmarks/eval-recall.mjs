#!/usr/bin/env node
/**
 * Offline evaluation for `nebis recall` over a synthetic bilingual corpus.
 *
 * Measures Recall@1, Recall@3, MRR, and returned-item precision
 * (`relevantReturned / totalReturned`) on positive queries (`lexical`,
 * `synonym`, `bilingual`), plus False-Recall Rate on `negative` queries.
 *
 * Usage:
 *   node benchmarks/eval-recall.mjs [--corpus <path>] [--queries <path>] [--limit 3] [--json] [--show-errors <n>]
 */

import { runCliSync as spawnSync } from './cli-runner.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const CLI_BIN = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'nebis.mjs')
const DEFAULT_CORPUS = path.join(__dirname, 'recall', 'corpus.json')
const DEFAULT_QUERIES = path.join(__dirname, 'recall', 'queries.jsonl')

function pct(num, den) {
  return den === 0 ? 0 : Number(((num / den) * 100).toFixed(2))
}

function round(num, digits = 3) {
  return Number(num.toFixed(digits))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function validateCorpus(corpus, label = 'corpus') {
  if (!isPlainObject(corpus)) throw new Error(`${label} must be an object`)
  if (!Array.isArray(corpus.memory)) throw new Error(`${label}.memory must be an array`)
  if (!Array.isArray(corpus.skills)) throw new Error(`${label}.skills must be an array`)
  const memoryIds = new Set()
  for (const [index, item] of corpus.memory.entries()) {
    if (!isPlainObject(item)) throw new Error(`${label}.memory[${index}] must be an object`)
    if (typeof item.id !== 'string' || !item.id.trim()) throw new Error(`${label}.memory[${index}].id must be a non-empty string`)
    if (memoryIds.has(item.id)) throw new Error(`${label}.memory has duplicate id: ${item.id}`)
    memoryIds.add(item.id)
    if (typeof item.claim !== 'string' || !item.claim.trim()) throw new Error(`${label}.memory[${index}].claim must be a non-empty string`)
    if (item.kind !== undefined && (typeof item.kind !== 'string' || !item.kind.trim())) {
      throw new Error(`${label}.memory[${index}].kind must be a non-empty string`)
    }
    for (const field of ['when', 'notWhen']) {
      if (item[field] !== undefined && typeof item[field] !== 'string') {
        throw new Error(`${label}.memory[${index}].${field} must be a string`)
      }
    }
    for (const field of ['tags', 'aliases', 'keywords']) {
      if (item[field] !== undefined && (!Array.isArray(item[field]) || !item[field].every((value) => typeof value === 'string'))) {
        throw new Error(`${label}.memory[${index}].${field} must be an array of strings`)
      }
    }
  }
  const skillNames = new Set()
  for (const [index, skill] of corpus.skills.entries()) {
    if (!isPlainObject(skill)) throw new Error(`${label}.skills[${index}] must be an object`)
    if (typeof skill.name !== 'string' || !skill.name.trim()) {
      throw new Error(`${label}.skills[${index}].name must be a non-empty string`)
    }
    if (skill.name === '.' || skill.name === '..' || /[/\\\0]/.test(skill.name)) {
      throw new Error(`${label}.skills[${index}].name must be a safe directory name`)
    }
    if (skillNames.has(skill.name)) throw new Error(`${label}.skills has duplicate name: ${skill.name}`)
    skillNames.add(skill.name)
    if (typeof skill.body !== 'string' || !skill.body.trim()) {
      throw new Error(`${label}.skills[${index}].body must be a non-empty string`)
    }
  }
  return corpus
}

export function loadRecallBenchmark({ corpusPath = DEFAULT_CORPUS, queriesPath = DEFAULT_QUERIES } = {}) {
  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8'))
  const queries = fs
    .readFileSync(queriesPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return { corpus: validateCorpus(corpus, corpusPath), queries }
}

function seedProjectStore(corpus) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-eval-recall-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })

  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR

  const init = spawnSync(process.execPath, [CLI_BIN, 'init', '--scope', 'project', '--json'], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 15000,
  })
  if (init.status !== 0) {
    fs.rmSync(root, { recursive: true, force: true })
    throw new Error(`failed to init eval store: ${init.stderr}`)
  }

  const now = new Date().toISOString()
  const memRows = (corpus.memory ?? []).map((item) =>
    JSON.stringify({
      id: item.id,
      scope: 'project',
      status: 'merged',
      ts: now,
      kind: item.kind ?? 'rule',
      claim: item.claim,
      ...(item.when ? { when: item.when } : {}),
      ...(item.notWhen ? { notWhen: item.notWhen } : {}),
      ...(Array.isArray(item.tags) ? { tags: item.tags } : {}),
      ...(Array.isArray(item.aliases) ? { aliases: item.aliases } : {}),
      ...(Array.isArray(item.keywords) ? { keywords: item.keywords } : {}),
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
      ...(item.applicability !== undefined ? { applicability: item.applicability } : {}),
      evidence: [{ session: 'bench-seed', step: 1, signal: 'S1' }],
    }),
  )
  fs.writeFileSync(path.join(project, '.nebis', 'memory.jsonl'), `${memRows.join('\n')}\n`)

  for (const skill of corpus.skills ?? []) {
    const dir = path.join(project, '.nebis', 'skills', skill.name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.body)
  }

  return { root, project, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return round(sorted[idx], 1)
}

function ndcgAtK(hitKeys, expectedSet, k) {
  if (!expectedSet.size) return 0
  let dcg = 0
  for (let i = 0; i < Math.min(hitKeys.length, k); i += 1) {
    if (expectedSet.has(hitKeys[i])) dcg += 1 / Math.log2(i + 2)
  }
  let idcg = 0
  for (let i = 0; i < Math.min(expectedSet.size, k); i += 1) {
    idcg += 1 / Math.log2(i + 2)
  }
  return idcg === 0 ? 0 : dcg / idcg
}

export function evaluateRecall({ corpus, queries, limit = 3 }) {
  validateCorpus(corpus)
  const store = seedProjectStore(corpus)
  try {
    let posTotal = 0
    let hitAt1 = 0
    let hitAtK = 0
    let mrrSum = 0
    let ndcgSum = 0
    let totalReturnedOnPos = 0
    let relevantReturnedOnPos = 0
    let negTotal = 0
    let negFalseRecall = 0
    let forbiddenQueries = 0
    let forbiddenClean = 0
    let totalBytes = 0
    let totalEstTokens = 0
    const latencies = []
    const bySlice = new Map()
    const misses = []
    const falseRecalls = []
    const forbiddenHits = []

    for (const q of queries) {
      const cliArgs = [CLI_BIN, 'recall', '--scope', 'project', '--limit', String(limit), '--json']
      if (Array.isArray(q.paths) && q.paths.length > 0) cliArgs.push('--path', q.paths.join(','))
      else if (typeof q.path === 'string' && q.path.trim()) cliArgs.push('--path', q.path.trim())
      cliArgs.push('--', q.query)
      const started = performance.now()
      const res = spawnSync(
        process.execPath,
        cliArgs,
        { cwd: store.project, env: store.env, encoding: 'utf8', timeout: 15000 },
      )
      latencies.push(performance.now() - started)
      if (res.status !== 0) {
        throw new Error(`recall failed on ${q.id}: ${res.stderr}`)
      }
      const parsed = JSON.parse(res.stdout)
      const hits = Array.isArray(parsed.hits) ? parsed.hits : []
      const hitKeys = hits.map((h) => `${h.kind}:${h.id}`)
      const bytes = hits.reduce((sum, h) => sum + Buffer.byteLength(String(h.text ?? ''), 'utf8'), 0)
      totalBytes += bytes
      totalEstTokens += Math.ceil(bytes / 4)

      const slice = q.slice ?? 'default'
      if (!bySlice.has(slice)) {
        bySlice.set(slice, {
          total: 0, hitAt1: 0, hitAtK: 0, mrrSum: 0, ndcgSum: 0,
          falseRecalls: 0, returned: 0, relevantReturned: 0,
          forbiddenQueries: 0, forbiddenClean: 0,
        })
      }
      const bucket = bySlice.get(slice)
      bucket.total += 1

      const forbidden = new Set(Array.isArray(q.forbidden) ? q.forbidden : [])
      if (forbidden.size > 0) {
        forbiddenQueries += 1
        bucket.forbiddenQueries += 1
        const leaked = hitKeys.filter((k) => forbidden.has(k))
        if (leaked.length === 0) {
          forbiddenClean += 1
          bucket.forbiddenClean += 1
        } else {
          forbiddenHits.push({ id: q.id, slice, query: q.query, leaked, returned: hitKeys })
        }
      }

      const expected = new Set(q.expected ?? [])
      if (expected.size === 0) {
        negTotal += 1
        if (hitKeys.length > 0) {
          negFalseRecall += 1
          bucket.falseRecalls += 1
          falseRecalls.push({ id: q.id, query: q.query, returned: hitKeys })
        }
      } else {
        posTotal += 1
        totalReturnedOnPos += hitKeys.length
        bucket.returned += hitKeys.length
        for (const key of hitKeys) {
          if (expected.has(key)) {
            relevantReturnedOnPos += 1
            bucket.relevantReturned += 1
          }
        }
        const queryNdcg = ndcgAtK(hitKeys, expected, limit)
        ndcgSum += queryNdcg
        bucket.ndcgSum += queryNdcg
        const firstRank = hitKeys.findIndex((k) => expected.has(k))
        if (firstRank === 0) {
          hitAt1 += 1
          bucket.hitAt1 += 1
        }
        if (firstRank >= 0) {
          hitAtK += 1
          bucket.hitAtK += 1
          const rr = 1 / (firstRank + 1)
          mrrSum += rr
          bucket.mrrSum += rr
        } else {
          misses.push({ id: q.id, slice, query: q.query, expected: [...expected], returned: hitKeys })
        }
      }
    }

    const sortedLatencies = [...latencies].sort((a, b) => a - b)
    const slices = Object.fromEntries(
      [...bySlice.entries()].map(([name, s]) => [
        name,
        name === 'negative'
          ? {
              total: s.total,
              falseRecalls: s.falseRecalls,
              falseRecallRate: pct(s.falseRecalls, s.total),
            }
          : {
              total: s.total,
              recallAt1: pct(s.hitAt1, s.total),
              [`recallAt${limit}`]: pct(s.hitAtK, s.total),
              precision: pct(s.relevantReturned, s.returned),
              mrr: round(s.total ? s.mrrSum / s.total : 0),
              [`ndcgAt${limit}`]: round(s.total ? s.ndcgSum / s.total : 0),
              ...(s.forbiddenQueries > 0
                ? { distractorSuppressionRate: pct(s.forbiddenClean, s.forbiddenQueries) }
                : {}),
            },
      ]),
    )

    return {
      limit,
      totalQueries: queries.length,
      positiveQueries: posTotal,
      negativeQueries: negTotal,
      recallAt1: pct(hitAt1, posTotal),
      [`recallAt${limit}`]: pct(hitAtK, posTotal),
      hitRateAt1: pct(hitAt1, posTotal),
      [`hitRateAt${limit}`]: pct(hitAtK, posTotal),
      mrr: round(posTotal ? mrrSum / posTotal : 0),
      [`ndcgAt${limit}`]: round(posTotal ? ndcgSum / posTotal : 0),
      precision: pct(relevantReturnedOnPos, totalReturnedOnPos),
      precisionAtReturned: pct(relevantReturnedOnPos, totalReturnedOnPos),
      avgReturnedOnPos: round(posTotal ? totalReturnedOnPos / posTotal : 0, 2),
      falseRecallRate: pct(negFalseRecall, negTotal),
      ...(forbiddenQueries > 0
        ? {
            forbiddenQueries,
            distractorSuppressionRate: pct(forbiddenClean, forbiddenQueries),
          }
        : {}),
      avgRecalledBytes: round(queries.length ? totalBytes / queries.length : 0, 1),
      avgRecalledEstTokens: round(queries.length ? totalEstTokens / queries.length : 0, 1),
      latencyMs: {
        p50: percentile(sortedLatencies, 50),
        p95: percentile(sortedLatencies, 95),
      },
      slices,
      misses,
      falseRecalls,
      ...(forbiddenHits.length > 0 ? { forbiddenHits } : {}),
    }
  } finally {
    store.cleanup()
  }
}

function formatReport(report, showErrors = 10) {
  const k = report.limit
  const lines = [
    `Recall Baseline (${report.totalQueries} queries: ${report.positiveQueries} pos / ${report.negativeQueries} neg, limit=${k})`,
    `  Recall@1: ${report.recallAt1}%   Recall@${k}: ${report[`recallAt${k}`]}%   MRR: ${report.mrr}   nDCG@${k}: ${report[`ndcgAt${k}`]}`,
    `  Precision (on pos returned): ${report.precisionAtReturned}% (avgReturned=${report.avgReturnedOnPos})   False-Recall Rate (on neg): ${report.falseRecallRate}%`,
    ...(report.distractorSuppressionRate !== undefined
      ? [`  Distractor Suppression (${report.forbiddenQueries} guarded queries): ${report.distractorSuppressionRate}%`]
      : []),
    `  Avg recalled payload: ${report.avgRecalledBytes} bytes (~${report.avgRecalledEstTokens} est tokens)   Latency p50/p95: ${report.latencyMs?.p50 ?? 0}/${report.latencyMs?.p95 ?? 0} ms`,
    '',
    'By slice:',
  ]
  for (const [name, s] of Object.entries(report.slices)) {
    if (name === 'negative') {
      lines.push(`  ${name.padEnd(14)} n=${String(s.total).padStart(2)}  falseRecalls=${s.falseRecalls}/${s.total} (${s.falseRecallRate}%)`)
    } else {
      lines.push(
        `  ${name.padEnd(14)} n=${String(s.total).padStart(2)}  R@1=${String(s.recallAt1).padStart(6)}%  R@${k}=${String(s[`recallAt${k}`]).padStart(6)}%  MRR=${s.mrr}`,
      )
    }
  }
  if (showErrors > 0) {
    if (report.misses.length > 0) {
      lines.push('', `Top misses (${report.misses.length} total):`)
      for (const m of report.misses.slice(0, showErrors)) {
        lines.push(`  [${m.id}/${m.slice}] "${m.query}" -> expected ${m.expected.join(', ')}, got ${m.returned.join(', ') || '(none)'}`)
      }
    }
    if (report.falseRecalls.length > 0) {
      lines.push('', `False recalls on negative queries (${report.falseRecalls.length} total):`)
      for (const f of report.falseRecalls.slice(0, showErrors)) {
        lines.push(`  [${f.id}] "${f.query}" -> ${f.returned.join(', ')}`)
      }
    }
  }
  return lines.join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const limIdx = args.indexOf('--limit')
  const limit = limIdx >= 0 && args[limIdx + 1] ? Number(args[limIdx + 1]) : 3
  const errIdx = args.indexOf('--show-errors')
  const showErrors = errIdx >= 0 && args[errIdx + 1] ? Number(args[errIdx + 1]) : 10
  const corpusIdx = args.indexOf('--corpus')
  const corpusPath = corpusIdx >= 0 && args[corpusIdx + 1] ? path.resolve(args[corpusIdx + 1]) : DEFAULT_CORPUS
  const queriesIdx = args.indexOf('--queries')
  const queriesPath = queriesIdx >= 0 && args[queriesIdx + 1] ? path.resolve(args[queriesIdx + 1]) : DEFAULT_QUERIES
  const { corpus, queries } = loadRecallBenchmark({ corpusPath, queriesPath })
  const report = evaluateRecall({ corpus, queries, limit })
  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatReport(report, showErrors))
}
