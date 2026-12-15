import fs from 'node:fs'
import path from 'node:path'
import { die, out } from './cli-core.mjs'
import { chineseText } from './locale.mjs'
import { SKILL_NAME, VERSION_HASH } from './validate.mjs'

const example = {
  source: 'example',
  overhead: { humanMinutes: 2, tokens: 100 },
  pairs: [{
    taskId: 'example-1',
    baseline: { model: 'model-A', acceptance: 'check-A', passed: true, corrections: 2, humanMinutes: 12, tokens: 1200 },
    candidate: { model: 'model-A', acceptance: 'check-A', passed: true, corrections: 1, humanMinutes: 8, tokens: 900 },
  }],
}

class ImpactInputError extends Error {
  code = 2
}

function invalid(message) {
  throw new ImpactInputError(`impact ${message}`)
}

function readInput(cwd, file) {
  if (typeof file !== 'string' || !file.trim() || /^(?:[a-z]+:)?[\\/]{2}/i.test(file)) {
    invalid('needs --file <local.json> or --examples')
  }
  // 文件系统错误和 JSON 解析异常都可能带出原始路径或正文。
  let text
  try {
    const target = path.resolve(cwd, file)
    if (fs.statSync(target).isFile()) text = fs.readFileSync(target, 'utf8')
  } catch {
    invalid('could not read the local file')
  }
  if (text === undefined) invalid('needs a regular local file')
  try {
    return JSON.parse(text)
  } catch {
    invalid('needs valid JSON')
  }
}

function fields(value, label, keys, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      keys.some((key) => !Object.hasOwn(value, key)) ||
      Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))) {
    if (optional.length) invalid(`${label} requires ${keys.join(', ')} and allows only ${optional.join(', ')} as extra fields`)
    invalid(`${label} must contain exactly ${keys.join(', ')}`)
  }
}

const tokenParts = ['input', 'cacheRead', 'cacheWrite', 'output']

function checkBilling({ billing, model, tokens }, label) {
  fields(billing, label, ['provider', 'model', 'ts'], [...tokenParts, 'requestId'])
  for (const key of ['provider', 'model', 'requestId']) {
    if (key === 'requestId' && billing[key] === undefined) continue
    if (typeof billing[key] !== 'string' || !billing[key].trim()) invalid(`${label}.${key} must be a non-empty string`)
  }
  if (model !== undefined && billing.model !== model) invalid(`${label}.model must match the run model`)
  const { ts } = billing
  if (typeof ts !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(ts) ||
      !Number.isFinite(Date.parse(ts)) || new Date(ts.slice(0, 10)).toISOString().slice(0, 10) !== ts.slice(0, 10)) {
    invalid(`${label}.ts must be an ISO date or timestamp with a time zone`)
  }
  if (!tokenParts.some((key) => Object.hasOwn(billing, key))) return
  if (tokenParts.some((key) => !Number.isSafeInteger(billing[key]) || billing[key] < 0) ||
      tokenParts.reduce((sum, key) => sum + billing[key], 0) !== tokens) {
    invalid(`${label} requires four non-negative integer token counts summing to tokens`)
  }
}

function checkCosts(value, label) {
  if (!Number.isFinite(value.humanMinutes) || value.humanMinutes < 0 || value.humanMinutes > Number.MAX_SAFE_INTEGER) {
    invalid(`${label}.humanMinutes must be a finite non-negative number in range`)
  }
  if (!Number.isSafeInteger(value.tokens) || value.tokens < 0) invalid(`${label}.tokens must be a non-negative integer`)
  if (value.billing !== undefined) checkBilling(value, `${label}.billing`)
}

function checkRun(run, label) {
  fields(run, label, ['model', 'acceptance', 'passed', 'corrections', 'humanMinutes', 'tokens'], ['billing'])
  for (const key of ['model', 'acceptance']) {
    if (typeof run[key] !== 'string' || !run[key].trim()) invalid(`${label}.${key} must be a non-empty string`)
  }
  if (typeof run.passed !== 'boolean') invalid(`${label}.passed must be a boolean`)
  if (!Number.isSafeInteger(run.corrections) || run.corrections < 0) {
    invalid(`${label}.corrections must be a non-negative integer`)
  }
  checkCosts(run, label)
}

const annotations = ['round', 'difficulty', 'knowledgeIds', 'sourceProject', 'targetProject']

function validProject(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(id) &&
    !/^(?:sk-|gh[pousr]_|github_pat_|AKIA|ASIA|glpat-|xox[baprs]-)/i.test(id)
}

function validKnowledgeId(id) {
  // 报告只展示受限的单条标识，禁止路径、正文、控制字符和常见密钥格式。
  if (typeof id !== 'string') return false
  const [name, version, extra] = id.split('@', 3)
  if (extra !== undefined || (version !== undefined && !VERSION_HASH.test(version))) return false
  if (/^(?:memory|skill):(?:sk-|ghp_|github_pat_|AKIA)/.test(name)) return false
  return /^memory:[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) ||
    (name.startsWith('skill:') && SKILL_NAME.test(name.slice(6)))
}

function validate(data) {
  fields(data, 'input', ['source', 'overhead', 'pairs'])
  if (!['example', 'real'].includes(data.source)) invalid('source must be example or real')
  fields(data.overhead, 'overhead', ['humanMinutes', 'tokens'], ['billing'])
  checkCosts(data.overhead, 'overhead')
  if (!Array.isArray(data.pairs) || !data.pairs.length) invalid('pairs must be a non-empty array')
  const requests = new Set()
  function uniqueRequest({ billing }) {
    if (!billing?.requestId) return
    const key = JSON.stringify([billing.provider, billing.requestId.trim()])
    if (requests.has(key)) invalid('duplicate billing requestId')
    requests.add(key)
  }
  uniqueRequest(data.overhead)
  const tasks = new Map()
  for (const [index, pair] of data.pairs.entries()) {
    const label = `pairs[${index}]`
    fields(pair, label, ['taskId', 'baseline', 'candidate'], annotations)
    const { taskId, baseline, candidate, round = 1, difficulty = 'standard', knowledgeIds } = pair
    if (typeof taskId !== 'string' || !taskId.trim()) invalid(`${label}.taskId must be a non-empty string`)
    if (!Number.isSafeInteger(round) || round < 1) invalid(`${label}.round must be a positive integer`)
    if (!['standard', 'hard'].includes(difficulty)) invalid(`${label}.difficulty must be standard or hard`)
    if (knowledgeIds !== undefined && (!Array.isArray(knowledgeIds) || !knowledgeIds.every(validKnowledgeId) ||
        new Set(knowledgeIds).size !== knowledgeIds.length)) {
      invalid(`${label}.knowledgeIds must be an array of distinct memory:<id> or skill:<name> identifiers with optional @<12 lowercase hex digits>`)
    }
    checkRun(baseline, `${label}.baseline`)
    checkRun(candidate, `${label}.candidate`)
    uniqueRequest(baseline)
    uniqueRequest(candidate)
    const { model, acceptance } = baseline
    if (model !== candidate.model || acceptance !== candidate.acceptance) {
      invalid(`${label} requires identical model and acceptance for both runs`)
    }
    const { sourceProject, targetProject } = pair
    if ((sourceProject !== undefined || targetProject !== undefined) &&
        (!validProject(sourceProject) || !validProject(targetProject))) {
      invalid(`${label} requires sourceProject and targetProject together as anonymous codes of 1–32 letters, digits, underscores or hyphens starting with a letter or digit`)
    }
    const id = taskId.trim()
    const task = tasks.get(id) ?? { model, acceptance, difficulty, sourceProject, targetProject, rounds: new Set() }
    if (task.rounds.has(round)) invalid(`${label} has a duplicate taskId and round`)
    if (task.sourceProject !== sourceProject || task.targetProject !== targetProject) {
      invalid(`${label} requires identical sourceProject and targetProject across rounds`)
    }
    if (task.model !== model || task.acceptance !== acceptance || task.difficulty !== difficulty) {
      invalid(`${label} requires identical model, acceptance and difficulty across rounds`)
    }
    task.rounds.add(round)
    tasks.set(id, task)
  }
  // 读取原数据的调用方也需要相同的总额校验，包含失败轮与整批维护费。
  for (const key of ['tokens', 'humanMinutes', 'corrections']) {
    const baseline = data.pairs.reduce((sum, pair) => sum + pair.baseline[key], 0)
    const candidate = data.pairs.reduce((sum, pair) => sum + pair.candidate[key], 0)
    if (baseline > Number.MAX_SAFE_INTEGER || candidate + (data.overhead[key] ?? 0) > Number.MAX_SAFE_INTEGER) {
      invalid(`${key} total exceeds the safe numeric range`)
    }
  }
}

export function quantile(sorted, p) {
  if (!sorted.length) return null
  const index = (sorted.length - 1) * p
  const left = Math.floor(index)
  const weight = index - left
  return sorted[left] * (1 - weight) + sorted[Math.ceil(index)] * weight
}

function groupBy(pairs, key) {
  const groups = new Map()
  for (const pair of pairs) {
    const id = key(pair)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(pair)
  }
  return groups
}

const bothPass = ({ baseline, candidate }) => baseline.passed && candidate.passed
const regresses = ({ baseline, candidate }) => baseline.passed && !candidate.passed
// 抵消浮点尾差，避免极小差额在函数结果中显示为负零。
const minutes = (value) => Number(value.toFixed(9)) || 0

// 每项任务只贡献一个双通过轮次的中位数，分位数在相邻样本间线性插值。
export function stability(values, round) {
  const tasks = values.length
  values.sort((a, b) => a - b)
  const percentile = (p) => tasks ? round(quantile(values, p)) : null
  const sum = (items) => round(items.reduce((total, item) => total + item, 0))
  const taskWeightedSaved = tasks ? sum(values) : null
  const best = values.at(-1)
  const canDrop = tasks > 1 && best > 0
  const remaining = values.slice(0, -1)
  const withoutBestTask = canDrop ? sum(remaining) : null
  return {
    tasks, p25: percentile(0.25), p50: percentile(0.5), p75: percentile(0.75),
    taskWeightedSaved, withoutBestTask,
    dominated: canDrop ? round(best) > sum(remaining.filter((value) => value > 0)) : null,
    signFlip: canDrop ? taskWeightedSaved > 0 && withoutBestTask < 0 : null,
  }
}

function summarize(pairs) {
  const accepted = pairs.filter(bothPass)
  const bothPassed = accepted.length
  const improved = pairs.filter(({ baseline, candidate }) => !baseline.passed && candidate.passed).length
  const regressed = pairs.filter(regresses).length
  const quality = {
    baselinePassed: bothPassed + regressed, candidatePassed: bothPassed + improved,
    improved, regressed, bothPassed, bothFailed: pairs.length - bothPassed - improved - regressed,
    deltaPassed: improved - regressed,
  }
  const tasks = [...groupBy(pairs, (pair) => pair.taskId.trim()).values()]
  const repeated = tasks.filter((rounds) => rounds.length > 1)
  const alwaysPassed = repeated.filter((rounds) => rounds.every(bothPass))
  const comparable = tasks.map((rounds) => rounds.filter(bothPass)).filter((rounds) => rounds.length)
  const status = regressed ? 'quality_regression' : comparable.length < 3 ? 'insufficient' : 'observed'

  // 全部尝试的消耗只用于对账。失败轮可能提前终止，不能把差额解释为节省。
  function spent(key) {
    const total = (arm) => {
      const value = pairs.reduce((sum, pair) => sum + pair[arm][key], 0)
      if (value > Number.MAX_SAFE_INTEGER) invalid(`${key} total exceeds the safe numeric range`)
      return key === 'humanMinutes' ? minutes(value) : value
    }
    return { baseline: total('baseline'), candidate: total('candidate') }
  }

  // 双通过轮次计入实际总额。中位数先在任务内计算，每项独立任务只贡献一个值。
  function metric(key) {
    const round = key === 'humanMinutes' ? minutes : (value) => value
    const baseline = round(accepted.reduce((sum, pair) => sum + pair.baseline[key], 0))
    const candidate = round(accepted.reduce((sum, pair) => sum + pair.candidate[key], 0))
    if (baseline > Number.MAX_SAFE_INTEGER || candidate > Number.MAX_SAFE_INTEGER) {
      invalid(`${key} total exceeds the safe numeric range`)
    }
    const saved = (pair) => round(pair.baseline[key] - pair.candidate[key])
    const medians = comparable.map((rounds) => quantile(rounds.map(saved).sort((a, b) => a - b), 0.5))
    const distribution = stability(medians, round)
    return {
      baseline, candidate,
      grossSaved: bothPassed ? round(baseline - candidate) : null,
      medianSaved: distribution.p50, stability: distribution,
      consistentSavingsTasks: alwaysPassed.filter((rounds) => rounds.every((pair) => saved(pair) > 0)).length,
    }
  }
  return {
    allRuns: { tokens: spent('tokens'), humanMinutes: spent('humanMinutes'), corrections: spent('corrections') },
    tasks: tasks.length, pairs: pairs.length, bothPassedTasks: comparable.length,
    repeatedTasks: repeated.length, alwaysBothPassedRepeatedTasks: alwaysPassed.length,
    regressedTasks: tasks.filter((rounds) => rounds.some(regresses)).length,
    status, quality, corrections: metric('corrections'), humanMinutes: metric('humanMinutes'), tokens: metric('tokens'),
  }
}

function targetOutcome({ quality, tasks, bothPassedTasks, tokens, humanMinutes, corrections }) {
  if (quality.regressed) return 'negative'
  if (tasks < 3) return 'insufficient'
  if (quality.improved) return 'positive'
  if (bothPassedTasks < 3) return 'insufficient'
  const metrics = [tokens, humanMinutes, corrections]
  if (metrics.some((m) => m.grossSaved < 0 && m.medianSaved < 0)) return 'negative'
  if (metrics.every((m) => m.grossSaved >= 0 && m.medianSaved >= 0) &&
      metrics.some((m) => m.medianSaved > 0)) return 'positive'
  return 'neutral'
}

function transferBreakdown(pairs) {
  const scopes = groupBy(pairs, ({ sourceProject, targetProject }) => {
    if (sourceProject === undefined) return 'unknown'
    return sourceProject === targetProject ? 'local' : 'crossProject'
  })
  // 编号只在本次输入内有效，同一目标项目可以对照本地经验和跨项目经验。
  const projectIds = new Map()
  const byTarget = groupBy(pairs.filter((pair) => pair.targetProject !== undefined), (pair) => pair.targetProject)
  const projects = [...byTarget.keys()].sort().map((id, i) => {
    const rows = byTarget.get(id)
    const target = `T${i + 1}`
    projectIds.set(id, target)
    const local = summarize(rows.filter((pair) => pair.sourceProject === id))
    const transferred = summarize(rows.filter((pair) => pair.sourceProject !== id))
    return { target, local, transferred }
  })
  const crossProject = scopes.get('crossProject') ?? []
  // 范围统计保留全部配对。只有已校验的单条带版本曝光才可归因到具体版本。
  const single = crossProject.filter(({ knowledgeIds }) => knowledgeIds?.length === 1 && knowledgeIds[0].includes('@'))
  const versions = groupBy(single, (pair) => pair.knowledgeIds[0])
  const portability = [...versions.keys()].sort().map((knowledgeId) => {
    const samples = versions.get(knowledgeId)
    const byTarget = groupBy(samples, (pair) => pair.targetProject)
    const targets = [...byTarget.keys()].sort().map((id) => {
      const group = summarize(byTarget.get(id))
      return { target: projectIds.get(id), outcome: targetOutcome(group), ...group }
    })
    const count = (outcome) => targets.filter((target) => target.outcome === outcome).length
    return {
      knowledgeId, sourceProjects: new Set(samples.map((pair) => pair.sourceProject)).size,
      targetProjects: targets.length, positiveTargets: count('positive'), negativeTargets: count('negative'),
      insufficientTargets: count('insufficient'), neutralTargets: count('neutral'), targets,
    }
  })
  return {
    crossProject: summarize(crossProject), local: summarize(scopes.get('local') ?? []),
    unknown: summarize(scopes.get('unknown') ?? []), portability, projects,
  }
}

function breakdown(pairs, overall) {
  const difficulty = groupBy(pairs, (pair) => pair.difficulty ?? 'standard')
  const exposure = groupBy(pairs, ({ knowledgeIds: ids }) => {
    if (!ids) return 'unknown'
    if (!ids.length) return 'unexposed'
    return ids.length === 1 ? ids[0] : 'joint'
  })
  const single = [...exposure.keys()].filter((id) => id.includes(':')).sort()
  return {
    overall,
    transfer: transferBreakdown(pairs),
    byDifficulty: {
      standard: summarize(difficulty.get('standard') ?? []), hard: summarize(difficulty.get('hard') ?? []),
    },
    byKnowledge: {
      single: single.map((knowledgeId) => ({ knowledgeId, ...summarize(exposure.get(knowledgeId)) })),
      joint: summarize(exposure.get('joint') ?? []),
      unexposed: summarize(exposure.get('unexposed') ?? []),
      unknown: summarize(exposure.get('unknown') ?? []),
    },
  }
}

export function compareImpact({ source, pairs, overhead }) {
  const annotated = pairs.some((pair) => annotations.some((key) => Object.hasOwn(pair, key)))
  const overall = summarize(pairs)
  const { status, quality, bothPassedTasks } = overall
  // 维护费只从整批扣一次，不能推测每项任务或每条知识应承担多少。
  function metric(key) {
    const { baseline, candidate, grossSaved } = overall[key]
    const totals = { pairs: quality.bothPassed, baseline, candidate }
    if (key === 'corrections') return { ...totals, reduction: grossSaved }
    if (overall.allRuns[key].candidate + overhead[key] > Number.MAX_SAFE_INTEGER) invalid(`${key} total exceeds the safe numeric range`)
    const net = baseline - candidate - overhead[key]
    const netSaved = key === 'humanMinutes' ? minutes(net) : net
    return { ...totals, overhead: overhead[key], netSaved: quality.bothPassed ? netSaved : null }
  }

  const warnings = []
  if (source === 'example') warnings.push('Example data only. Replace all values and set source to real for measured tasks.')
  if (quality.regressed) warnings.push('Quality regression detected. Some previously accepted tasks failed. Savings cover only tasks passing both runs.')
  if (bothPassedTasks < 3) warnings.push(annotated
    ? 'Insufficient sample for a trend. Fewer than 3 distinct tasks passed both runs.'
    : 'Insufficient sample for a trend. Fewer than 3 pairs passed both runs.')
  let note = 'Caller declares the same task, starting conditions, model and acceptance checks per pair. Only double passes count toward reductions. Net savings subtract all review and maintenance overhead. These observations do not establish causality.'
  if (annotated) {
    for (const key of ['tokens', 'humanMinutes', 'corrections']) {
      const { dominated, signFlip } = overall[key].stability
      if (dominated) warnings.push(`${key} savings are dominated by a single task.`)
      if (signFlip) warnings.push(`${key} shows a sign flip after removing the largest saving task.`)
    }
    note += ' Group savings exclude overhead. Medians and percentiles use one median per double-pass task. Stability sums those medians and removes the largest positive one when another task remains. Dominance means over half of positive savings. A sign flip requires a change from positive to negative. Consistent savings require double passes and positive savings in every repeated round. Joint exposure is indivisible. Missing knowledgeIds mean unknown exposure.'
  }
  if (pairs.some((pair) => pair.sourceProject !== undefined)) {
    note += ' Project groups count all pairs by declared scope. Only cross-project pairs with one versioned knowledge ID count toward portability. Each target counts once per version across sources. Regressions take priority. Quality gains require 3 distinct tasks and cost trends require 3 distinct double-pass tasks.'
  }
  return {
    source, status, pairs: pairs.length, quality, corrections: metric('corrections'),
    humanMinutes: metric('humanMinutes'), tokens: metric('tokens'), warnings, note,
    ...(annotated ? { breakdown: breakdown(pairs, overall) } : {}),
  }
}

function formatBreakdown({ overall, byDifficulty, byKnowledge, transfer }) {
  const saved = (m) => `${m.grossSaved ?? 'n/a'} / ${m.medianSaved ?? 'n/a'} / ${m.consistentSavingsTasks}`
  const count = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`
  function distribution(label, { stability: s }) {
    if (!s.tasks) return `  ${label} stability n/a`
    const flags = [s.dominated && 'dominated', s.signFlip && 'sign flip'].filter(Boolean)
    return `  ${label} p25/p50/p75 ${s.p25}/${s.p50}/${s.p75}, task-weighted ${s.taskWeightedSaved}, without best ${s.withoutBestTask ?? 'n/a'}` +
      (flags.length ? ` (${flags.join(', ')})` : '')
  }
  function row(label, group) {
    const { tasks, pairs, quality, repeatedTasks, alwaysBothPassedRepeatedTasks } = group
    if (!pairs) return `${label}  no pairs`
    return [
      `${label}  ${group.status}  ${count(tasks, 'task')}, ${count(pairs, 'pair')}, ${count(group.bothPassedTasks, 'double-pass task')}`,
      `  Improved ${quality.improved}, regressed ${quality.regressed}, both failed ${quality.bothFailed}`,
      `  All attempts before maintenance: tokens ${group.allRuns.tokens.baseline} → ${group.allRuns.tokens.candidate}, minutes ${group.allRuns.humanMinutes.baseline} → ${group.allRuns.humanMinutes.candidate}`,
      ...(repeatedTasks ? [`  ${alwaysBothPassedRepeatedTasks}/${repeatedTasks} repeated tasks passed both runs every round`] : []),
      `  Corrections ${saved(group.corrections)}, minutes ${saved(group.humanMinutes)}, tokens ${saved(group.tokens)}`,
      distribution('Corrections', group.corrections), distribution('Minutes', group.humanMinutes), distribution('Tokens', group.tokens),
    ].join('\n')
  }
  return [
    'Before overhead (gross saved / median saved / tasks with consistent savings)',
    row('Overall', overall),
    ...Object.entries(byDifficulty).map(([name, group]) => row(name, group)),
    ...byKnowledge.single.map((group) => row(group.knowledgeId, group)),
    ...['joint', 'unexposed', 'unknown'].map((name) => row(name, byKnowledge[name])),
    ...(transfer.crossProject.pairs || transfer.local.pairs ? [
      row('Cross-project', transfer.crossProject), row('Local', transfer.local), row('Unknown scope', transfer.unknown),
      ...transfer.projects.flatMap(({ target, local, transferred }) => [
        ...(local.tasks ? [row(`${target} local`, local)] : []),
        ...(transferred.tasks ? [row(`${target} cross-project`, transferred)] : []),
      ]),
      ...transfer.portability.flatMap((item) => [
        `${item.knowledgeId}  ${count(item.sourceProjects, 'source')}, ${count(item.targetProjects, 'target')}, ${item.positiveTargets} positive, ${item.negativeTargets} negative, ${item.insufficientTargets} insufficient, ${item.neutralTargets} neutral`,
        ...item.targets.map((target, i) => row(`Target ${i + 1} ${target.outcome}`, target)),
      ]),
    ] : []),
  ]
}

function formatZh({ source, status, quality: q, pairs, corrections, humanMinutes, tokens, breakdown }) {
  const states = { insufficient: '独立样本不足', observed: '已有观测', quality_regression: '质量退化，请优先复查未通过的交付' }
  const metric = (label, m) => `${label} ${m.baseline} → ${m.candidate}，维护 ${m.overhead}，净节省 ${m.netSaved ?? '未知'}`
  const lines = [
    `${source === 'example' ? '示例数据' : '实测配对'} · ${states[status]}`,
    `验收通过 ${q.baselinePassed}/${pairs} → ${q.candidatePassed}/${pairs}，改善 ${q.improved}，退化 ${q.regressed}，双失败 ${q.bothFailed}`,
    `双通过 ${q.bothPassed} 对，减少纠正 ${corrections.reduction ?? '未知'}`,
    metric('人工分钟', humanMinutes), metric('Token', tokens),
  ]
  if (breakdown) {
    const { overall, byKnowledge } = breakdown
    lines.push(`全部尝试 Token ${overall.allRuns.tokens.baseline} → ${overall.allRuns.tokens.candidate}，双通过独立任务 ${overall.bothPassedTasks}/${overall.tasks}`)
    for (const row of [overall, ...byKnowledge.single]) {
      const s = row.tokens.stability
      lines.push(`${row.knowledgeId ?? '整体'} · 任务毛节省中位数 ${s.p50 ?? '未知'} · 去掉最大正收益任务后毛节省 ${s.withoutBestTask ?? '未知'} Token`)
    }
  }
  lines.push('净节省只比较双通过轮，整批维护开销扣一次。用 nebis roi --file 查看分项费用和净收益稳定性。')
  return lines.join('\n')
}

function format({ source, status, pairs, quality: q, corrections, humanMinutes, tokens, warnings, note, breakdown }) {
  const cost = (name, m) => `${name} ${m.baseline} → ${m.candidate}, overhead ${m.overhead}, net saved ${m.netSaved ?? 'n/a'}`
  return [
    `Impact (${source})  ${status}`,
    `Passed ${q.baselinePassed}/${pairs} → ${q.candidatePassed}/${pairs}, change ${q.deltaPassed}`,
    `Improved ${q.improved}, regressed ${q.regressed}, both failed ${q.bothFailed}`,
    `Both passed ${q.bothPassed}/${pairs} (baseline → candidate)`,
    `Human corrections ${corrections.baseline} → ${corrections.candidate}, reduction ${corrections.reduction ?? 'n/a'}`,
    cost('Human minutes', humanMinutes), cost('Tokens', tokens), ...warnings,
    ...(breakdown ? formatBreakdown(breakdown) : []), note,
  ].join('\n')
}

// 只读调用方指定的文件。错误留给调用方处理，不打印报告或退出进程。
export function loadImpactInput(cwd, file) {
  const data = readInput(cwd, file)
  validate(data)
  return data
}

export function analyzeImpact(cwd, file) {
  return compareImpact(loadImpactInput(cwd, file))
}

export function cmdImpact(flags, args, cwd) {
  if (args.length || Object.entries(flags).some(([key, value]) =>
    !['file', 'examples', 'json', 'locale'].includes(key) && value !== false && value !== undefined)) {
    die('impact is read-only and accepts only --file or --examples with optional --json', 2)
  }
  if (flags.examples) {
    if (flags.file !== undefined) die('impact --examples cannot be combined with --file', 2)
    return out(example, flags.json)
  }
  try {
    const report = analyzeImpact(cwd, flags.file)
    out(report, flags.json, flags.json ? undefined : chineseText(flags) ? formatZh(report) : format(report))
  } catch (error) {
    if (error instanceof ImpactInputError) die(error.message, error.code)
    throw error
  }
}
