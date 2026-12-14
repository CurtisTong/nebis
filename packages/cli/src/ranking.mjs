import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.mjs'
import { versionedId } from './exposure.mjs'
import { analyzeImpact } from './impact.mjs'
import { activeMemory, isFixture } from './lifecycle.mjs'
import { layout, memoryHash, readMemory, readSkill, withStoreLock } from './store.mjs'
import { exists, readJson, writeJsonAtomic } from './util.mjs'

const lifetime = 30 * 86400000
const format = 'nebis.ranking.v1'
const fileFor = (scope, cwd) => path.join(layout(scope, { cwd }).stats, 'recall-ranking.json')

// 分数最多调整四分之一。匹配门槛、可见范围与预算仍由原始规则决定。
function evaluate(group, impact) {
  const { quality, bothPassedTasks, tokens, humanMinutes, corrections } = group
  if (!versionedId.test(group.knowledgeId)) return 'unversioned'
  if (group.tasks < 3) return 'insufficient'
  if (quality.regressed) return 'regressed'
  if (quality.improved) return 'improved'
  if (bothPassedTasks < 3) return 'insufficient'
  const metrics = [tokens, humanMinutes, corrections]
  if (metrics.some((m) => m.grossSaved < 0 && m.medianSaved < 0)) return 'higher-cost'
  if (metrics.every((m) => m.grossSaved >= 0 && m.medianSaved >= 0) &&
      ((tokens.medianSaved > 0 && impact.tokens.netSaved > 0) ||
       (humanMinutes.medianSaved > 0 && impact.humanMinutes.netSaved > 0) || corrections.medianSaved > 0)) return 'lower-cost'
  return 'inconclusive'
}

function factor(reason) {
  if (['improved', 'lower-cost'].includes(reason)) return 1.25
  if (['regressed', 'higher-cost'].includes(reason)) return 0.75
  return 1
}

function readPolicy(scope, cwd) {
  const data = readJson(fileFor(scope, cwd))
  if (!data) return null
  const at = Date.parse(data.created)
  if (data.format !== format || !Number.isFinite(at) || !Array.isArray(data.items) ||
      !data.items.every((row) => versionedId.test(row?.knowledgeId) && factor(row.reason) !== 1 &&
        Number.isSafeInteger(row.tasks) && row.tasks >= 3 && row.factor === factor(row.reason))) {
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
  const scope = resolvedScope(flags, cwd)
  const warnings = []
  const current = [...rankingFor(scope, cwd, warnings).values()]
  let items = current
  if (flags.file !== undefined) {
    let impact
    try { impact = analyzeImpact(cwd, flags.file) } catch (err) { die(err.message, 2) }
    if (impact.source !== 'real') die('ranking requires measured pairs, not examples', 2)
    const versions = new Map(activeMemory(readMemory(scope, { cwd })).filter((m) => !isFixture(m)).map((m) => [m.id, memoryHash(m)]))
    items = (impact.breakdown?.byKnowledge.single ?? []).map((group) => {
      const { knowledgeId, tasks } = group
      const [name, hash] = knowledgeId.split('@')
      const [kind, id] = name.split(':')
      const version = kind === 'skill' ? readSkill(scope, id, { cwd })?.hash.slice(0, 12) : versions.get(id)
      const reason = hash && version !== hash ? 'version-mismatch' : evaluate(group, impact)
      return { knowledgeId, tasks, reason, factor: factor(reason) }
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
    ...items.map((x) => `${x.knowledgeId}  ×${x.factor}  ${x.reason} (${x.tasks} tasks)`), ...warnings]
  out({ scope, mode, items, warnings }, flags.json, lines.join('\n'))
}
