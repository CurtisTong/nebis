#!/usr/bin/env node
/**
 * End-to-end A/B comparison harness (nebis OFF vs nebis ON).
 *
 * Runs a deterministic task suite N times per mode (`off` vs `on`) in isolated
 * temporary workspaces, comparing:
 *   - Same-error recurrence rate (`antiPattern` matched)
 *   - Task pass rate (`requiredPattern` matched & `!antiPattern`)
 *   - Token overhead (input + output + recalled context tokens)
 *   - Expected-rule recall rate & irrelevant/false recall rate
 *
 * Supports `--driver mock` (offline deterministic smoke driver) or `--driver <cmd>`
 * for any external agent/LLM wrapper that accepts JSON on stdin and prints JSON:
 *   { "output": "...", "inputTokens": 120, "outputTokens": 45 }
 * The external driver payload redacts scoring fields (expectedRuleId,
 * antiPattern, requiredPattern, mockOffOutput, mockOnOutput) from `task`.
 *
 * Usage:
 *   node benchmarks/eval-e2e.mjs [--runs 3] [--driver mock|<cmd>] [--json] [--out <file>]
 */

import { runCliSync as spawnSync } from './cli-runner.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateCorpus } from './eval-recall.mjs'
import { evaluateKnowledgeAB } from './eval-ab.mjs'
import { classifyEffectEvidence } from '../packages/cli/dist/verification-contract.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const CLI_BIN = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'nebis.mjs')
const DEFAULT_TASKS = path.join(__dirname, 'e2e', 'tasks.json')
const DEFAULT_CORPUS = path.join(__dirname, 'recall', 'corpus.json')

function pct(num, den) {
  return den === 0 ? 0 : Number(((num / den) * 100).toFixed(2))
}

function round(num, digits = 1) {
  return Number(num.toFixed(digits))
}

function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 4)
}

function seedProjectStore(corpus) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-eval-e2e-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })

  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_REMOTE_PROVIDER
  delete env.NEBIS_TEAM_PUBLIC_KEY

  const init = spawnSync(process.execPath, [CLI_BIN, 'init', '--scope', 'project', '--json'], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 15000,
  })
  if (init.status !== 0) {
    fs.rmSync(root, { recursive: true, force: true })
    throw new Error(`failed to init e2e eval store: ${init.stderr}`)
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
      evidence: [{ session: 'e2e-seed', step: 1, signal: 'S1' }],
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

function runRecall(store, query, limit = 3) {
  const res = spawnSync(
    process.execPath,
    [CLI_BIN, 'recall', '--scope', 'project', '--limit', String(limit), '--json', '--', query],
    { cwd: store.project, env: store.env, encoding: 'utf8', timeout: 15000 },
  )
  if (res.status !== 0) throw new Error(`recall failed: ${res.stderr}`)
  const parsed = JSON.parse(res.stdout)
  const hits = Array.isArray(parsed.hits) ? parsed.hits : []
  const hitIds = hits.map((h) => `${h.kind}:${h.id}`)
  const recalledText = hits.map((h) => `- [${h.kind}:${h.id}] ${h.text}`).join('\n')
  return { hits, hitIds, recalledText, recalledTokens: estimateTokens(recalledText) }
}

function redactTaskForDriver(task) {
  const { id, title, prompt } = task
  return { id, title, prompt }
}

function invokeDriver(driver, payload) {
  if (driver === 'mock') {
    const hasExpected = payload.nebisEnabled && payload.recalledIds.includes(payload.task.expectedRuleId)
    const output = hasExpected ? payload.task.mockOnOutput : payload.task.mockOffOutput
    const baseInput = estimateTokens(payload.task.prompt)
    return {
      output,
      inputTokens: baseInput + (payload.nebisEnabled ? payload.recalledTokens : 0),
      outputTokens: estimateTokens(output),
    }
  }
  const externalPayload = { ...payload, task: redactTaskForDriver(payload.task) }
  const res = spawnSync(driver, [], {
    shell: true,
    input: JSON.stringify(externalPayload),
    encoding: 'utf8',
    timeout: 60000,
  })
  if (res.status !== 0) {
    throw new Error(`external driver failed (${res.status}): ${res.stderr || res.stdout}`)
  }
  const parsed = JSON.parse(res.stdout)
  return {
    output: String(parsed.output ?? ''),
    inputTokens: Number(parsed.inputTokens ?? estimateTokens(payload.task.prompt) + payload.recalledTokens),
    outputTokens: Number(parsed.outputTokens ?? estimateTokens(parsed.output)),
  }
}

function runMode({ tasks, corpus, nebisEnabled, runs, driver, limit, isolatePerTask = false }) {
  let totalRuns = 0
  let passed = 0
  let recurred = 0
  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalRecalledTokens = 0
  let expectedRecalled = 0
  let totalHits = 0
  let irrelevantHits = 0
  const details = []
  const pairs = []
  const sharedStore = isolatePerTask ? null : seedProjectStore(corpus)

  try {
    for (const task of tasks) {
      const antiRe = new RegExp(task.antiPattern, 'i')
      const reqRe = new RegExp(task.requiredPattern, 'i')
      for (let runIndex = 1; runIndex <= runs; runIndex += 1) {
        totalRuns += 1
        const store = isolatePerTask ? seedProjectStore(corpus) : sharedStore
        try {
          const recall = nebisEnabled
            ? runRecall(store, task.prompt, limit)
            : { hits: [], hitIds: [], recalledText: '', recalledTokens: 0 }

          const hitExpected = recall.hitIds.includes(task.expectedRuleId)
          if (nebisEnabled) {
            if (hitExpected) expectedRecalled += 1
            totalHits += recall.hitIds.length
            irrelevantHits += recall.hitIds.filter((id) => id !== task.expectedRuleId).length
            totalRecalledTokens += recall.recalledTokens
          }

          const result = invokeDriver(driver, {
            mode: nebisEnabled ? 'on' : 'off',
            nebisEnabled,
            runIndex,
            task,
            recalledIds: recall.hitIds,
            recalledText: recall.recalledText,
            recalledTokens: recall.recalledTokens,
          })

          const isRecurrence = antiRe.test(result.output)
          const isPass = !isRecurrence && reqRe.test(result.output)
          if (isRecurrence) recurred += 1
          if (isPass) passed += 1
          pairs.push({
            taskId: task.id,
            runIndex,
            expectedRuleId: task.expectedRuleId ?? null,
            recalledIds: recall.hitIds,
            passed: isPass,
            recurred: isRecurrence,
          })
          totalInputTokens += result.inputTokens
          totalOutputTokens += result.outputTokens

          if (runIndex === 1) {
            details.push({
              taskId: task.id,
              expectedRuleId: task.expectedRuleId,
              recalledIds: recall.hitIds,
              hitExpected,
              recurred: isRecurrence,
              passed: isPass,
              recalledTokens: recall.recalledTokens,
            })
          }
        } finally {
          if (isolatePerTask) store.cleanup()
        }
      }
    }
  } finally {
    if (sharedStore) sharedStore.cleanup()
  }

  return {
    mode: nebisEnabled ? 'on' : 'off',
    tasks: tasks.length,
    runsPerTask: runs,
    totalRuns,
    passRate: pct(passed, totalRuns),
    recurrenceRate: pct(recurred, totalRuns),
    avgInputTokens: round(totalRuns ? totalInputTokens / totalRuns : 0),
    avgOutputTokens: round(totalRuns ? totalOutputTokens / totalRuns : 0),
    avgTotalTokens: round(totalRuns ? (totalInputTokens + totalOutputTokens) / totalRuns : 0),
    avgRecalledTokens: round(totalRuns ? totalRecalledTokens / totalRuns : 0),
    expectedRuleRecallRate: nebisEnabled ? pct(expectedRecalled, totalRuns) : 0,
    irrelevantHitRate: nebisEnabled ? pct(irrelevantHits, totalHits) : 0,
    sampleRun1: details,
    pairs,
  }
}

function pairedMetrics(offPairs, onPairs) {
  const onByKey = new Map(onPairs.map((pair) => [`${pair.taskId}\u0000${pair.runIndex}`, pair]))
  let offFailing = 0
  let fixedOn = 0
  let offPassing = 0
  let regressedOn = 0
  const byKnowledge = new Map()
  const ensureKnowledge = (id) => {
    if (!byKnowledge.has(id)) {
      byKnowledge.set(id, { id, tasks: new Set(), runs: 0, recalledRuns: 0, offFailing: 0, fixedOn: 0, offPassing: 0, regressedOn: 0 })
    }
    return byKnowledge.get(id)
  }
  for (const off of offPairs) {
    const on = onByKey.get(`${off.taskId}\u0000${off.runIndex}`)
    if (!on) continue
    if (!off.passed) {
      offFailing += 1
      if (on.passed) fixedOn += 1
    } else {
      offPassing += 1
      if (!on.passed) regressedOn += 1
    }
    const ruleId = on.expectedRuleId ?? off.expectedRuleId
    if (ruleId) {
      const k = ensureKnowledge(ruleId)
      k.tasks.add(off.taskId)
      k.runs += 1
      if (Array.isArray(on.recalledIds) && on.recalledIds.includes(ruleId)) k.recalledRuns += 1
      if (!off.passed) {
        k.offFailing += 1
        if (on.passed) k.fixedOn += 1
      } else {
        k.offPassing += 1
        if (!on.passed) k.regressedOn += 1
      }
    }
  }
  const knowledgeTracking = [...byKnowledge.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((k) => ({
      id: k.id,
      tasks: k.tasks.size,
      runs: k.runs,
      recalledRuns: k.recalledRuns,
      hitRate: pct(k.recalledRuns, k.runs),
      fixSuccessRate: k.offFailing === 0 ? null : pct(k.fixedOn, k.offFailing),
      regressionRate: k.offPassing === 0 ? 0 : pct(k.regressedOn, k.offPassing),
      regressedRuns: k.regressedOn,
    }))
  const abTrials = []
  for (let i = 0; i < Math.min(offPairs.length, onPairs.length); i += 1) {
    const o = offPairs[i]
    const n = onPairs[i]
    abTrials.push({
      taskId: `${o.taskId}#${o.run ?? i + 1}`,
      control: { passed: o.passed === true, reworkCount: o.recurred ? 1 : 0, tokens: o.totalTokens ?? 0 },
      treatment: {
        passed: n.passed === true,
        reworkCount: n.recurred ? 1 : 0,
        tokens: n.totalTokens ?? 0,
        knowledgeUsed: Array.isArray(n.recalledIds) ? n.recalledIds : [],
      },
    })
  }
  const abAttribution = evaluateKnowledgeAB(abTrials)
  return {
    knowledgeFixRate: offFailing === 0 ? null : pct(fixedOn, offFailing),
    regressionRate: offPassing === 0 ? 0 : pct(regressedOn, offPassing),
    counts: { offFailing, fixedOn, offPassing, regressedOn },
    knowledgeTracking,
    abAttribution,
  }
}

function isMockDriver(driver) {
  return driver === 'mock' || /(?:^|\s)--simulate-agent(?:\s|$)/.test(String(driver ?? ''))
}

export function evaluateE2E({
  tasksPath = DEFAULT_TASKS,
  corpusPath = DEFAULT_CORPUS,
  runs = 3,
  driver = 'mock',
  limit = 3,
  isolatePerTask = driver !== 'mock',
} = {}) {
  const tasksText = fs.readFileSync(tasksPath, 'utf8')
  const tasks = JSON.parse(tasksText)
  const defaultTasks = JSON.parse(fs.readFileSync(DEFAULT_TASKS, 'utf8'))
  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8'))
  // A held-out task set must be a different set, not the default tasks copied
  // to another path: compare the parsed content, not just the filename.
  const sameAsDefaultTasks = JSON.stringify(tasks) === JSON.stringify(defaultTasks)
  const heldOut = path.resolve(tasksPath) !== path.resolve(DEFAULT_TASKS) && !sameAsDefaultTasks
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`tasks must be a non-empty array: ${tasksPath}`)
  const taskIds = new Set()
  for (const [index, task] of tasks.entries()) {
    if (!task || typeof task !== 'object' || Array.isArray(task) || typeof task.id !== 'string' || !task.id.trim()) {
      throw new Error(`invalid task at ${tasksPath} index ${index}: id must be a non-empty string`)
    }
    if (taskIds.has(task.id)) throw new Error(`duplicate task id ${task.id} in ${tasksPath}`)
    taskIds.add(task.id)
  }
  validateCorpus(corpus, corpusPath)
  const offRun = runMode({ tasks, corpus, nebisEnabled: false, runs, driver, limit, isolatePerTask })
  const onRun = runMode({ tasks, corpus, nebisEnabled: true, runs, driver, limit, isolatePerTask })
  const { pairs: offPairs, ...off } = offRun
  const { pairs: onPairs, ...on } = onRun
  const paired = pairedMetrics(offPairs, onPairs)
  const warnings = []
  const mock = isMockDriver(driver)
  if (mock) {
    warnings.push(
      'mock-non-causal: a deterministic or simulated driver mirrors expected-rule recall and is NOT causal effectiveness evidence; use --driver "<cmd>" with a real independent agent and held-out tasks.',
    )
  }
  if (sameAsDefaultTasks && path.resolve(corpusPath) === path.resolve(DEFAULT_CORPUS)) {
    warnings.push(
      'paired-fixture: default tasks were constructed alongside default corpus; pass --tasks <holdout.json> for held-out evaluation.',
    )
  }
  return {
    driver,
    causalValidity: mock ? 'mock-non-causal' : 'external-driver',
    // P1-05: a real L3 effect claim needs an external independent driver and a
    // declared held-out task set; the mock/simulated path is explicitly not L3.
    heldOut,
    verification: classifyEffectEvidence({
      driver,
      causalValidity: mock ? 'mock-non-causal' : 'external-driver',
      heldOut,
      tasks: tasks.length,
      runsPerTask: runs,
      off,
      on,
      counts: paired.counts,
      abAttribution: paired.abAttribution,
    }),
    storeIsolation: isolatePerTask ? 'per-task' : 'per-mode',
    warnings,
    runsPerTask: runs,
    tasks: tasks.length,
    off,
    on,
    knowledgeFixRate: paired.knowledgeFixRate,
    regressionRate: paired.regressionRate,
    counts: paired.counts,
    knowledgeTracking: paired.knowledgeTracking,
    abAttribution: paired.abAttribution,
    delta: {
      passRatePp: round(on.passRate - off.passRate, 2),
      recurrenceRatePp: round(on.recurrenceRate - off.recurrenceRate, 2),
      avgTokenOverhead: round(on.avgTotalTokens - off.avgTotalTokens, 1),
    },
  }
}

function formatReport(report) {
  const { off, on, delta } = report
  const lines = [
    `E2E Comparison (${report.tasks} tasks x ${report.runsPerTask} runs, driver=${report.driver}, validity=${report.causalValidity}, isolation=${report.storeIsolation})`,
    `  Verification: ${report.verification?.level === 'L3' ? 'L3 effect evidence (baseline/control)' : `not-claimed (${report.verification?.reason ?? 'not-claimed'})`}`,
    ...(report.warnings?.length ? report.warnings.map((w) => `  WARNING: ${w}`) : []),
    `  Mode  | Pass Rate | Recurrence Rate | Avg Tokens (Recalled) | Rule Recall | Irrelevant Hits`,
    `  ------+-----------+-----------------+-----------------------+-------------+----------------`,
    `  OFF   | ${String(off.passRate).padStart(8)}% | ${String(off.recurrenceRate).padStart(14)}% | ${String(off.avgTotalTokens).padStart(10)} (${String(off.avgRecalledTokens).padStart(6)}) |         n/a |             n/a`,
    `  ON    | ${String(on.passRate).padStart(8)}% | ${String(on.recurrenceRate).padStart(14)}% | ${String(on.avgTotalTokens).padStart(10)} (${String(on.avgRecalledTokens).padStart(6)}) | ${String(on.expectedRuleRecallRate).padStart(10)}% | ${String(on.irrelevantHitRate).padStart(14)}%`,
    '',
    `  Delta (ON - OFF): pass ${delta.passRatePp >= 0 ? '+' : ''}${delta.passRatePp}pp, recurrence ${delta.recurrenceRatePp >= 0 ? '+' : ''}${delta.recurrenceRatePp}pp, tokens ${delta.avgTokenOverhead >= 0 ? '+' : ''}${delta.avgTokenOverhead}/run`,
    '',
    'Per-task (ON, run 1):',
  ]
  for (const row of on.sampleRun1) {
    const status = row.passed ? 'PASS' : row.recurred ? 'RECUR' : 'FAIL'
    lines.push(
      `  ${row.taskId.padEnd(18)} ${status.padEnd(5)}  expected=${row.expectedRuleId.padEnd(22)} recalled=[${row.recalledIds.join(', ')}]`,
    )
  }
  return lines.join('\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const runsIdx = args.indexOf('--runs')
  const runs = runsIdx >= 0 && args[runsIdx + 1] ? Number(args[runsIdx + 1]) : 3
  const drvIdx = args.indexOf('--driver')
  const driver = drvIdx >= 0 && args[drvIdx + 1] ? args[drvIdx + 1] : 'mock'
  const tasksIdx = args.indexOf('--tasks')
  const tasksPath = tasksIdx >= 0 && args[tasksIdx + 1] ? path.resolve(args[tasksIdx + 1]) : DEFAULT_TASKS
  const corpusIdx = args.indexOf('--corpus')
  const corpusPath = corpusIdx >= 0 && args[corpusIdx + 1] ? path.resolve(args[corpusIdx + 1]) : DEFAULT_CORPUS
  const outIdx = args.indexOf('--out')
  const outFile = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : null

  const report = evaluateE2E({ runs, driver, tasksPath, corpusPath })
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`)
  }
  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatReport(report))
}
