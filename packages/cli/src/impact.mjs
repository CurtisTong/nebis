import fs from 'node:fs'
import path from 'node:path'
import { die, out } from './cli-core.mjs'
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

function checkCosts(value, label) {
  if (!Number.isFinite(value.humanMinutes) || value.humanMinutes < 0 || value.humanMinutes > Number.MAX_SAFE_INTEGER) {
    invalid(`${label}.humanMinutes must be a finite non-negative number in range`)
  }
  if (!Number.isSafeInteger(value.tokens) || value.tokens < 0) invalid(`${label}.tokens must be a non-negative integer`)
}

function checkRun(run, label) {
  fields(run, label, ['model', 'acceptance', 'passed', 'corrections', 'humanMinutes', 'tokens'])
  for (const key of ['model', 'acceptance']) {
    if (typeof run[key] !== 'string' || !run[key].trim()) invalid(`${label}.${key} must be a non-empty string`)
  }
  if (typeof run.passed !== 'boolean') invalid(`${label}.passed must be a boolean`)
  if (!Number.isSafeInteger(run.corrections) || run.corrections < 0) {
    invalid(`${label}.corrections must be a non-negative integer`)
  }
  checkCosts(run, label)
}

const annotations = ['round', 'difficulty', 'knowledgeIds']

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
  fields(data.overhead, 'overhead', ['humanMinutes', 'tokens'])
  checkCosts(data.overhead, 'overhead')
  if (!Array.isArray(data.pairs) || !data.pairs.length) invalid('pairs must be a non-empty array')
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
    const { model, acceptance } = baseline
    if (model !== candidate.model || acceptance !== candidate.acceptance) {
      invalid(`${label} requires identical model and acceptance for both runs`)
    }
    const id = taskId.trim()
    const task = tasks.get(id) ?? { model, acceptance, difficulty, rounds: new Set() }
    if (task.rounds.has(round)) invalid(`${label} has a duplicate taskId and round`)
    if (task.model !== model || task.acceptance !== acceptance || task.difficulty !== difficulty) {
      invalid(`${label} requires identical model, acceptance and difficulty across rounds`)
    }
    task.rounds.add(round)
    tasks.set(id, task)
  }
}

function median(values) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : values[mid - 1] / 2 + values[mid] / 2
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

  // 双通过轮次计入实际总额。中位数先在任务内计算，每项独立任务只贡献一个值。
  function metric(key) {
    const round = key === 'humanMinutes' ? minutes : (value) => value
    const baseline = round(accepted.reduce((sum, pair) => sum + pair.baseline[key], 0))
    const candidate = round(accepted.reduce((sum, pair) => sum + pair.candidate[key], 0))
    if (baseline > Number.MAX_SAFE_INTEGER || candidate > Number.MAX_SAFE_INTEGER) {
      invalid(`${key} total exceeds the safe numeric range`)
    }
    const saved = (pair) => round(pair.baseline[key] - pair.candidate[key])
    const medians = comparable.map((rounds) => median(rounds.map(saved)))
    return {
      baseline, candidate,
      grossSaved: bothPassed ? round(baseline - candidate) : null,
      medianSaved: bothPassed ? round(median(medians)) : null,
      consistentSavingsTasks: alwaysPassed.filter((rounds) => rounds.every((pair) => saved(pair) > 0)).length,
    }
  }
  return {
    tasks: tasks.length, pairs: pairs.length, bothPassedTasks: comparable.length,
    repeatedTasks: repeated.length, alwaysBothPassedRepeatedTasks: alwaysPassed.length,
    regressedTasks: tasks.filter((rounds) => rounds.some(regresses)).length,
    status, quality, corrections: metric('corrections'), humanMinutes: metric('humanMinutes'), tokens: metric('tokens'),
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

function compare({ source, pairs, overhead }) {
  const annotated = pairs.some((pair) => annotations.some((key) => Object.hasOwn(pair, key)))
  const overall = summarize(pairs)
  const { status, quality, bothPassedTasks } = overall
  // 维护费只从整批扣一次，不能推测每项任务或每条知识应承担多少。
  function metric(key) {
    const { baseline, candidate, grossSaved } = overall[key]
    const totals = { pairs: quality.bothPassed, baseline, candidate }
    if (key === 'corrections') return { ...totals, reduction: grossSaved }
    if (candidate + overhead[key] > Number.MAX_SAFE_INTEGER) invalid(`${key} total exceeds the safe numeric range`)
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
  if (annotated) note += ' Group savings exclude overhead. Medians use one median per task. Consistent savings require double passes and positive savings in every repeated round. Joint exposure is indivisible. Missing knowledgeIds mean unknown exposure.'
  return {
    source, status, pairs: pairs.length, quality, corrections: metric('corrections'),
    humanMinutes: metric('humanMinutes'), tokens: metric('tokens'), warnings, note,
    ...(annotated ? { breakdown: breakdown(pairs, overall) } : {}),
  }
}

function formatBreakdown({ overall, byDifficulty, byKnowledge }) {
  const saved = (m) => `${m.grossSaved ?? 'n/a'} / ${m.medianSaved ?? 'n/a'} / ${m.consistentSavingsTasks}`
  const count = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`
  function row(label, group) {
    const { tasks, pairs, quality, repeatedTasks, alwaysBothPassedRepeatedTasks } = group
    if (!pairs) return `${label}  no pairs`
    return [
      `${label}  ${group.status}  ${count(tasks, 'task')}, ${count(pairs, 'pair')}, ${count(group.bothPassedTasks, 'double-pass task')}`,
      `  Improved ${quality.improved}, regressed ${quality.regressed}, both failed ${quality.bothFailed}`,
      ...(repeatedTasks ? [`  ${alwaysBothPassedRepeatedTasks}/${repeatedTasks} repeated tasks passed both runs every round`] : []),
      `  Corrections ${saved(group.corrections)}, minutes ${saved(group.humanMinutes)}, tokens ${saved(group.tokens)}`,
    ].join('\n')
  }
  return [
    'Before overhead (gross saved / median saved / tasks with consistent savings)',
    row('Overall', overall),
    ...Object.entries(byDifficulty).map(([name, group]) => row(name, group)),
    ...byKnowledge.single.map((group) => row(group.knowledgeId, group)),
    ...['joint', 'unexposed', 'unknown'].map((name) => row(name, byKnowledge[name])),
  ]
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
export function analyzeImpact(cwd, file) {
  const data = readInput(cwd, file)
  validate(data)
  return compare(data)
}

export function cmdImpact(flags, args, cwd) {
  if (args.length || Object.entries(flags).some(([key, value]) =>
    !['file', 'examples', 'json'].includes(key) && value !== false && value !== undefined)) {
    die('impact is read-only and accepts only --file or --examples with optional --json', 2)
  }
  if (flags.examples) {
    if (flags.file !== undefined) die('impact --examples cannot be combined with --file', 2)
    return out(example, flags.json)
  }
  try {
    const report = analyzeImpact(cwd, flags.file)
    out(report, flags.json, flags.json ? undefined : format(report))
  } catch (error) {
    if (error instanceof ImpactInputError) die(error.message, error.code)
    throw error
  }
}
