import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.mjs'
import { versionedId } from './exposure.mjs'
import { compareImpact, loadImpactInput } from './impact.mjs'
import { loadPrices, quoteUnits } from './cost.mjs'
import { pricePairs } from './savings.mjs'
import { activeMemory, isFixture } from './lifecycle.mjs'
import { layout, memoryHash, readMemory, readSkill, withStoreLock } from './store.mjs'
import { exists, readJson, writeJsonAtomic } from './util.mjs'

const lifetime = 30 * 86400000
const format = 'nebis.ranking.v2'
const minTasks = 3
const minRegressedTasks = 2
const strongEvidence = 5
const costs = ['tokens', 'humanMinutes', 'corrections']
const fileFor = (scope, cwd) => path.join(layout(scope, { cwd }).stats, 'recall-ranking.json')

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
  if (quality.improved) return 'improved'
  if (bothPassedTasks < minTasks) return 'insufficient'
  if (evidence.metric) return 'higher-cost'
  const expense = group.money ?? tokens
  const net = (impact.money ?? impact.tokens).netSaved
  if (group.money && (group.money.status !== 'priced' || impact.money.status !== 'priced')) return 'inconclusive'
  if ([expense, humanMinutes, corrections].every((m) => m.grossSaved >= 0 && m.medianSaved >= 0) &&
      ((expense.medianSaved > 0 && net > 0 && (!group.money || !group.money.dominated)) ||
       (humanMinutes.medianSaved > 0 && impact.humanMinutes.netSaved > 0) || corrections.medianSaved > 0)) return 'lower-cost'
  return 'inconclusive'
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
  if (!versionedId.test(row?.knowledgeId) || !Number.isSafeInteger(row.tasks) || row.tasks < minTasks) return false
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
  const { regressedTasks, improvedPairs, bothPassedTasks, metric, grossSaved, medianSaved } = evidence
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

function readPolicy(scope, cwd) {
  const data = readJson(fileFor(scope, cwd))
  if (!data) return null
  const at = Date.parse(data.created)
  const legacy = data.format === 'nebis.ranking.v1'
  if ((!legacy && data.format !== format) || !Number.isFinite(at) || !Array.isArray(data.items) ||
      !data.items.every((row) => validItem(row, legacy))) {
    throw new Error('Unrecognized ranking file.')
  }
  return data
}

export function rankingFor(scope, cwd, warnings, now = Date.now()) {
  if (!['project', 'user'].includes(scope)) return new Map()
  try {
    const data = readPolicy(scope, cwd)
    if (!data) return new Map()
    const age = now - Date.parse(data.created)
    if (age < 0 || age >= lifetime) {
      warnings.push(`${scope}: ranking is stale. Reassess with fresh task pairs.`)
      return new Map()
    }
    return new Map(data.items.map((row) => [row.knowledgeId, row]))
  } catch {
    warnings.push(`${scope}: unreadable ranking, using relevance only.`)
    return new Map()
  }
}

export function cmdRanking(flags, args, cwd) {
  if (args.length || (flags.uninstall && flags.file !== undefined) || (flags.write && !flags.uninstall && !flags.file)) {
    die('ranking accepts --file <pairs.json> or --uninstall, with optional --write', 2)
  }
  if (flags.prices !== undefined && !flags.file) die('ranking --prices requires --file', 2)
  const scope = resolvedScope(flags, cwd)
  const warnings = []
  const current = [...rankingFor(scope, cwd, warnings).values()]
  let items = current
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
    const versions = new Map(activeMemory(readMemory(scope, { cwd })).filter((m) => !isFixture(m)).map((m) => [m.id, memoryHash(m)]))
    items = (impact.breakdown?.byKnowledge.single ?? []).map((group) => {
      const { knowledgeId, tasks } = group
      const [name, hash] = knowledgeId.split('@')
      const [kind, id] = name.split(':')
      const version = kind === 'skill' ? readSkill(scope, id, { cwd })?.hash.slice(0, 12) : versions.get(id)
      const evidence = evidenceFor(group)
      const reason = hash && version !== hash ? 'version-mismatch' : evaluate(group, impact, evidence)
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
      readPolicy(scope, cwd)
      writeJsonAtomic(fileFor(scope, cwd), { format, created: new Date().toISOString(), items: eligible })
    }, { cwd })
  }
  const mode = flags.write ? 'saved' : flags.file || flags.uninstall ? 'preview' : 'active'
  const lines = [`Ranking (${scope}, ${mode}) · ${eligible.length} weighted versions`,
    ...items.map(({ knowledgeId, factor, reason, tasks, evidence: e, manualOnly }) => {
      const label = `${knowledgeId}  ×${factor}  ${reason} (${tasks} tasks)${manualOnly ? ' · manual-only' : ''}`
      if (!e) return label
      const quality = `${e.regressedTasks} regressed tasks, ${e.improvedPairs} improved pairs, ${e.bothPassedTasks} double-pass tasks`
      const cost = e.metric ? `, ${e.metric} saved ${e.grossSaved} total / ${e.medianSaved} median` : ''
      return `${label}  ${quality}${cost}`
    }), ...warnings]
  out({ scope, mode, items, warnings }, flags.json, lines.join('\n'))
}
