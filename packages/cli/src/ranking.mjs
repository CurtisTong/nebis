import fs from 'node:fs'
import path from 'node:path'
import { discoverProjectRoot } from './scope.mjs'
import { die, out, resolvedScope } from './cli-core.mjs'
import { versionedId } from './exposure-key.mjs'
import { compareImpact, loadImpactInput } from './impact.mjs'
import { loadPrices, quoteUnits } from './cost.mjs'
import { pricePairs } from './savings.mjs'
import { versionLookup } from './govern-policy.mjs'
import { recallTaskTypes } from './risk.mjs'
import { layout, withStoreLock } from './store.mjs'
import { exists, readJson, sha256, writeJsonAtomic } from './util.mjs'

const dependencyFiles = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  'bun.lock', 'bun.lockb', 'pyproject.toml', 'requirements.txt', 'poetry.lock', 'uv.lock', 'go.mod', 'go.sum',
  'Cargo.toml', 'Cargo.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'gradle.lockfile', 'Gemfile.lock', 'composer.lock']

// 仅核对项目根目录的依赖清单，不跟随链接，也不把清单正文写进快照。
export function dependencyFingerprint(cwd) {
  const root = discoverProjectRoot(cwd)
  const entries = []
  for (const name of dependencyFiles) {
    const file = path.join(root, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isFile()) throw new Error('Cannot verify project dependencies.')
    entries.push([name, sha256(fs.readFileSync(file))])
  }
  return sha256(JSON.stringify(entries))
}

const lifetime = 30 * 86400000
const format = 'nebis.ranking.v3'
const minTasks = 3
const minRegressedTasks = 2
const strongEvidence = 5
const costs = ['tokens', 'humanMinutes', 'corrections']
const taskTypes = recallTaskTypes.filter((type) => type !== 'auto')
const rankingFlags = new Set(['scope', 'locale', 'json', 'task-type', 'file', 'prices', 'uninstall', 'write'])
const fileFor = (scope, cwd, taskType) => path.join(layout(scope, { cwd }).stats,
  taskType ? `recall-ranking.${taskType}.json` : 'recall-ranking.json')

// 只用单版本的独立任务判断趋势。总额按实计费，中位数由 impact 先在任务内归并。
function evidenceFor(group) {
  const { regressedTasks, bothPassedTasks, quality } = group
  const evidence = { regressedTasks, improvedPairs: quality.improved, bothPassedTasks }
  if (group.money) {
    evidence.currency = group.money.currency ?? null
    evidence.basis = group.money.basis
  }
  const metrics = group.money ? ['money', 'humanMinutes', 'corrections'] : costs
  const metric = metrics.find((key) => group[key].grossSaved < 0 && group[key].medianSaved < 0)
  if (metric) {
    const { grossSaved, medianSaved } = group[metric]
    return { ...evidence, metric, grossSaved, medianSaved }
  }
  return evidence
}

function evaluate(group, impact, evidence) {
  const { quality, bothPassedTasks, tokens, humanMinutes, corrections } = group
  if (!versionedId.test(group.knowledgeId)) return 'unversioned'
  if (group.tasks < minTasks) return 'insufficient'
  // 质量信号混合或只有一个任务退化时，不再用成本变化决定升降。
  if (quality.regressed && quality.improved) return 'inconclusive'
  if (quality.regressed) return evidence.regressedTasks >= minRegressedTasks ? 'regressed' : 'insufficient'
  // 质量改善优先。仅凭节省升权时，单版本和扣过维护费的整批结果都要经得起移除最佳任务。
  if (quality.improved) return 'improved'
  if (bothPassedTasks < minTasks) return 'insufficient'
  if (group.money && (group.money.status !== 'priced' || impact.money.status !== 'priced')) return 'inconclusive'
  if (evidence.metric) return 'higher-cost'
  const overall = impact.breakdown.overall
  const metrics = [
    [group.money ?? tokens, impact.money ?? impact.tokens, impact.money ?? overall.tokens.stability],
    [humanMinutes, impact.humanMinutes, overall.humanMinutes.stability],
    [corrections, impact.corrections, overall.corrections.stability],
  ]
  let saved = false
  for (const [local, total, distribution] of metrics) {
    const stats = local.stability ?? local
    const net = total.netSaved ?? total.reduction
    const after = (distribution.withoutBestTask ?? distribution.taskWeightedSaved) - (total.overhead ?? 0)
    const remaining = stats.withoutBestTask ?? stats.taskWeightedSaved
    const minimum = Math.min(local.grossSaved, local.medianSaved, remaining, net, after)
    if (!Number.isFinite(minimum) || minimum < 0) return 'inconclusive'
    if (minimum > 0 && !local.dominated) saved = true
  }
  return saved ? 'lower-cost' : 'inconclusive'
}

function factor(reason, evidence) {
  if (['improved', 'lower-cost'].includes(reason)) return 1.25
  if (reason === 'regressed') return evidence.regressedTasks >= strongEvidence ? 0.75 : 0.9
  if (reason === 'higher-cost') return evidence.bothPassedTasks >= strongEvidence ? 0.75 : 0.9
  return 1
}

// 只有同一版本的所有独立任务、所有轮次均呈现相同负向证据时才暂停自动注入。
function shouldPause(reason, group, pairs, prices) {
  if (group.tasks < strongEvidence) return false
  if (reason === 'regressed') return group.quality.regressed === group.pairs
  if (reason !== 'higher-cost' || group.quality.bothPassed !== group.pairs) return false
  if (prices && (group.money.status !== 'priced' || group.money.versions.length !== 1)) return false
  const amount = ({ billing }) => quoteUnits({ ts: billing.ts, billing }, prices).units
  return pairs.every(({ baseline, candidate }) =>
    candidate.corrections >= baseline.corrections && candidate.humanMinutes >= baseline.humanMinutes &&
    (prices ? amount(candidate) > amount(baseline) : candidate.tokens > baseline.tokens))
}

function validItem(row, legacy) {
  if (typeof row?.knowledgeId !== 'string' || !versionedId.test(row.knowledgeId) || row.taskType !== undefined ||
      !Number.isSafeInteger(row.tasks) || row.tasks < minTasks) return false
  const { reason, evidence, tasks } = row
  if (row.manualOnly !== undefined) {
    if (row.manualOnly !== true || legacy || row.factor !== 0.75 || !evidence) return false
    const allRegressed = reason === 'regressed' && evidence.regressedTasks === tasks && evidence.bothPassedTasks === 0
    const allCostlier = reason === 'higher-cost' && evidence.bothPassedTasks === tasks && ['tokens', 'money'].includes(evidence.metric)
    if (!allRegressed && !allCostlier) return false
  }
  if (legacy) return (['regressed', 'higher-cost'].includes(reason) && row.factor === 0.75) ||
    (['improved', 'lower-cost'].includes(reason) && row.factor === 1.25)
  if (!evidence || row.factor === 1 || row.factor !== factor(reason, evidence)) return false
  const { regressedTasks, improvedPairs, bothPassedTasks, metric, grossSaved, medianSaved, basis, currency } = evidence
  if (basis !== undefined || currency !== undefined || metric === 'money') {
    if (basis !== 'estimate' || (currency !== null && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))) return false
    if (metric === 'tokens' || (metric === 'money' && currency === null)) return false
  }
  if (metric === undefined && (grossSaved !== undefined || medianSaved !== undefined)) return false
  if (![regressedTasks, improvedPairs, bothPassedTasks].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      regressedTasks > tasks || bothPassedTasks > tasks) return false
  if (metric !== undefined && (![...costs, 'money'].includes(metric) || !Number.isFinite(grossSaved) || grossSaved >= 0 ||
      !Number.isFinite(medianSaved) || medianSaved >= 0)) return false
  if (reason === 'regressed') return regressedTasks >= minRegressedTasks && !improvedPairs
  if (regressedTasks) return false
  if (reason === 'improved') return improvedPairs > 0
  if (improvedPairs || bothPassedTasks < minTasks) return false
  return reason === (metric ? 'higher-cost' : 'lower-cost')
}

function readPolicy(scope, cwd, taskType) {
  const missing = Symbol()
  const data = readJson(fileFor(scope, cwd, taskType), missing)
  if (data === missing) return null
  const legacy = !taskType && data?.format === 'nebis.ranking.v1'
  const recognized = legacy || data?.format === 'nebis.ranking.v2' ||
    (data?.format === format && (data.items?.length === 0 ||
      (typeof data.dependencies === 'string' && /^[a-f0-9]{64}$/.test(data.dependencies))))
  if (!recognized || data.taskType !== taskType || typeof data.created !== 'string' ||
      !Number.isFinite(Date.parse(data.created)) || !Array.isArray(data.items) ||
      !data.items.every((row) => validItem(row, legacy)) || new Set(data.items.map((row) => row.knowledgeId)).size !== data.items.length) {
    throw new Error('Unrecognized ranking file.')
  }
  return data
}

function snapshotItems(scope, cwd, taskType, warnings, now) {
  const label = taskType ? `${scope}/${taskType}` : scope
  try {
    const data = readPolicy(scope, cwd, taskType)
    if (!data) return []
    const age = now - Date.parse(data.created)
    if (age < 0 || age >= lifetime) {
      warnings.push(`${label}: ranking is stale. Reassess with fresh task pairs.`)
      return []
    }
    if (data.format === format && data.items.length && data.dependencies !== dependencyFingerprint(cwd)) {
      warnings.push(`${label}: project dependencies changed. Reassess with fresh task pairs.`)
      return []
    }
    return data.items
  } catch {
    warnings.push(`${label}: unreadable ranking, ignoring this snapshot.`)
    return []
  }
}

export function rankingFor(scope, cwd, warnings, now = Date.now(), taskType) {
  if (!['project', 'user'].includes(scope)) return new Map()
  const weights = new Map(snapshotItems(scope, cwd, undefined, warnings, now).map((row) => [row.knowledgeId, row]))
  // 场景只覆盖同版本的整条决策，不能继承全局的暂停标记或叠乘系数。
  if (taskTypes.includes(taskType)) {
    for (const row of snapshotItems(scope, cwd, taskType, warnings, now)) weights.set(row.knowledgeId, { ...row, taskType })
  }
  return weights
}

export function cmdRanking(flags, args, cwd) {
  const taskType = flags['task-type']
  if (taskType !== undefined && !taskTypes.includes(taskType)) die(`ranking --task-type needs one of ${taskTypes.join(', ')}`, 2)
  for (const [key, value] of Object.entries(flags)) {
    if (value !== false && value !== undefined && !rankingFlags.has(key)) die(`ranking does not accept --${key}`, 2)
  }
  if (args.length || (flags.file !== undefined && (flags.uninstall || !flags.file.trim())) || (flags.write && !flags.uninstall && !flags.file)) {
    die('ranking accepts --file <pairs.json> or --uninstall, with optional --write', 2)
  }
  if (flags.prices !== undefined && !flags.file) die('ranking --prices requires --file', 2)
  const scope = resolvedScope(flags, cwd)
  const warnings = []
  const target = taskType ? { taskType } : {}
  let items = snapshotItems(scope, cwd, taskType, warnings, Date.now())
  if (!flags.file && !flags.uninstall && items.length) {
    const current = versionLookup(scope, cwd)
    items = items.filter(({ knowledgeId }) => {
      if (current(knowledgeId)) return true
      warnings.push(`${knowledgeId}: version-mismatch`)
      return false
    })
  }
  if (flags.file !== undefined) {
    let impact, prices
    const byVersion = new Map()
    try {
      const data = loadImpactInput(cwd, flags.file)
      impact = compareImpact(data)
      for (const pair of data.pairs) {
        if (pair.knowledgeIds?.length !== 1) continue
        const [id] = pair.knowledgeIds
        if (!byVersion.has(id)) byVersion.set(id, [])
        byVersion.get(id).push(pair)
      }
      if (flags.prices !== undefined) {
        prices = loadPrices(scope, cwd, flags.prices)
        if (prices.basis === 'scenario') {
          if (flags.write) die('Scenario prices are for preview only.', 2)
          warnings.push('Scenario prices. Preview only.')
        }
        impact.money = pricePairs(data, prices)
        if (impact.money.status === 'unknown') warnings.push(`Incomplete pricing: ${impact.money.reason}.`)
        for (const group of impact.breakdown?.byKnowledge.single ?? []) {
          const pairs = byVersion.get(group.knowledgeId)
          group.money = pricePairs({ pairs, overhead: { tokens: 0 } }, prices)
        }
      }
    } catch (err) { die(err.message, 2) }
    if (impact.source !== 'real') die('ranking requires measured pairs, not examples', 2)
    const current = versionLookup(scope, cwd)
    items = (impact.breakdown?.byKnowledge.single ?? []).map((group) => {
      const { knowledgeId, tasks } = group
      const evidence = evidenceFor(group)
      const reason = versionedId.test(knowledgeId) && !current(knowledgeId) ? 'version-mismatch' : evaluate(group, impact, evidence)
      const item = { knowledgeId, tasks, reason, factor: factor(reason, evidence), evidence }
      if (shouldPause(reason, group, byVersion.get(knowledgeId), prices)) item.manualOnly = true
      return item
    })
    if (!items.length) warnings.push('No single-knowledge comparisons in this file.')
  }
  if (flags.uninstall) items = []
  const eligible = items.filter((item) => item.factor !== 1)
  if (flags.write) {
    if (!flags.uninstall && !eligible.length) die('No eligible versioned measurements. Ranking left unchanged.', 3)
    if (!exists(layout(scope, { cwd }).root)) die('Initialize the store before saving a ranking.', 2)
    withStoreLock(scope, () => {
      readPolicy(scope, cwd, taskType)
      const dependencies = flags.uninstall ? undefined : dependencyFingerprint(cwd)
      writeJsonAtomic(fileFor(scope, cwd, taskType), { format, ...target, dependencies, created: new Date().toISOString(), items: eligible })
    }, { cwd })
  }
  const mode = flags.write ? 'saved' : flags.file || flags.uninstall ? 'preview' : 'active'
  const lines = [`Ranking (${scope}${taskType ? `, ${taskType}` : ''}, ${mode}) · ${eligible.length} weighted versions`,
    ...(taskType ? ['Other versions fall back to global weights, then relevance.'] : []),
    ...items.map(({ knowledgeId, factor, reason, tasks, evidence: e, manualOnly }) => {
      const label = `${knowledgeId}  ×${factor}  ${reason} (${tasks} tasks)${manualOnly ? ' · manual-only' : ''}`
      if (!e) return label
      const quality = `${e.regressedTasks} regressed tasks, ${e.improvedPairs} improved pairs, ${e.bothPassedTasks} double-pass tasks`
      const cost = e.metric ? `, ${e.metric} saved ${e.grossSaved} total / ${e.medianSaved} median` : ''
      return `${label}  ${quality}${cost}`
    }), ...warnings]
  out({ scope, ...target, mode, items, warnings }, flags.json, lines.join('\n'))
}
