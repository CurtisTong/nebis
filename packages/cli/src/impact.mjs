import fs from 'node:fs'
import path from 'node:path'
import { die, out } from './cli-core.mjs'

const example = {
  source: 'example',
  overhead: { humanMinutes: 2, tokens: 100 },
  pairs: [{
    taskId: 'example-1',
    baseline: { model: 'model-A', acceptance: 'check-A', passed: true, corrections: 2, humanMinutes: 12, tokens: 1200 },
    candidate: { model: 'model-A', acceptance: 'check-A', passed: true, corrections: 1, humanMinutes: 8, tokens: 900 },
  }],
}

function readInput(cwd, file) {
  if (typeof file !== 'string' || !file.trim() || /^(?:[a-z]+:)?[\\/]{2}/i.test(file)) {
    die('impact needs --file <local.json> or --examples', 2)
  }
  // 文件系统错误和 JSON 解析异常都可能带出原始路径或正文。
  let text
  try {
    const target = path.resolve(cwd, file)
    if (fs.statSync(target).isFile()) text = fs.readFileSync(target, 'utf8')
  } catch {
    die('impact could not read the local file', 2)
  }
  if (text === undefined) die('impact needs a regular local file', 2)
  try {
    return JSON.parse(text)
  } catch {
    die('impact needs valid JSON', 2)
  }
}

function fields(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    die(`impact ${label} must contain exactly ${keys.join(', ')}`, 2)
  }
}

function checkCosts(value, label) {
  if (!Number.isFinite(value.humanMinutes) || value.humanMinutes < 0 || value.humanMinutes > Number.MAX_SAFE_INTEGER) {
    die(`impact ${label}.humanMinutes must be a finite non-negative number in range`, 2)
  }
  if (!Number.isSafeInteger(value.tokens) || value.tokens < 0) die(`impact ${label}.tokens must be a non-negative integer`, 2)
}

function checkRun(run, label) {
  fields(run, label, ['model', 'acceptance', 'passed', 'corrections', 'humanMinutes', 'tokens'])
  for (const key of ['model', 'acceptance']) {
    if (typeof run[key] !== 'string' || !run[key].trim()) die(`impact ${label}.${key} must be a non-empty string`, 2)
  }
  if (typeof run.passed !== 'boolean') die(`impact ${label}.passed must be a boolean`, 2)
  if (!Number.isSafeInteger(run.corrections) || run.corrections < 0) {
    die(`impact ${label}.corrections must be a non-negative integer`, 2)
  }
  checkCosts(run, label)
}

function validate(data) {
  fields(data, 'input', ['source', 'overhead', 'pairs'])
  if (!['example', 'real'].includes(data.source)) die('impact source must be example or real', 2)
  fields(data.overhead, 'overhead', ['humanMinutes', 'tokens'])
  checkCosts(data.overhead, 'overhead')
  if (!Array.isArray(data.pairs) || !data.pairs.length) die('impact pairs must be a non-empty array', 2)
  const ids = new Set()
  for (const [index, pair] of data.pairs.entries()) {
    const label = `pairs[${index}]`
    fields(pair, label, ['taskId', 'baseline', 'candidate'])
    const { taskId, baseline, candidate } = pair
    if (typeof taskId !== 'string' || !taskId.trim()) die(`impact ${label}.taskId must be a non-empty string`, 2)
    if (ids.has(taskId.trim())) die(`impact ${label} has a duplicate taskId`, 2)
    ids.add(taskId.trim())
    checkRun(baseline, `${label}.baseline`)
    checkRun(candidate, `${label}.candidate`)
    if (baseline.model !== candidate.model || baseline.acceptance !== candidate.acceptance) {
      die(`impact ${label} requires identical model and acceptance for both runs`, 2)
    }
  }
}

function compare({ source, pairs, overhead }) {
  const accepted = pairs.filter(({ baseline, candidate }) => baseline.passed && candidate.passed)
  const bothPassed = accepted.length
  const improved = pairs.filter(({ baseline, candidate }) => !baseline.passed && candidate.passed).length
  const regressed = pairs.filter(({ baseline, candidate }) => baseline.passed && !candidate.passed).length
  const quality = {
    baselinePassed: bothPassed + regressed, candidatePassed: bothPassed + improved,
    improved, regressed, bothPassed, bothFailed: pairs.length - bothPassed - improved - regressed,
    deltaPassed: improved - regressed,
  }

  // 失败可能只是提前终止。只对双通过的任务求差，整批新增开销仍全额扣除。
  function metric(key) {
    // 消除十进制分钟相抵后残留的浮点尾差，避免把它显示成收益。
    const rounded = (value) => key === 'humanMinutes' ? Number(value.toFixed(9)) : value
    const baseline = rounded(accepted.reduce((sum, pair) => sum + pair.baseline[key], 0))
    const candidate = rounded(accepted.reduce((sum, pair) => sum + pair.candidate[key], 0))
    const totals = { pairs: bothPassed, baseline, candidate }
    if (baseline > Number.MAX_SAFE_INTEGER || candidate + (overhead[key] ?? 0) > Number.MAX_SAFE_INTEGER) {
      die(`impact ${key} total exceeds the safe numeric range`, 2)
    }
    if (key === 'corrections') return { ...totals, reduction: bothPassed ? baseline - candidate : null }
    const netSaved = bothPassed ? rounded(baseline - candidate - overhead[key]) : null
    return { ...totals, overhead: overhead[key], netSaved }
  }

  const warnings = []
  if (source === 'example') warnings.push('Example data only. Replace all values and set source to real for measured tasks.')
  if (regressed) warnings.push('Quality regression detected. Some previously accepted tasks failed. Savings cover only tasks passing both runs.')
  if (bothPassed < 3) warnings.push('Insufficient sample for a trend. Fewer than 3 pairs passed both runs.')
  const status = regressed ? 'quality_regression' : bothPassed < 3 ? 'insufficient' : 'observed'
  const note = 'Caller declares the same task, starting conditions, model and acceptance checks per pair. Only double passes count toward reductions. Net savings subtract all review and maintenance overhead. These observations do not establish causality.'
  return {
    source, status, pairs: pairs.length, quality, corrections: metric('corrections'),
    humanMinutes: metric('humanMinutes'), tokens: metric('tokens'), warnings, note,
  }
}

function format({ source, status, pairs, quality: q, corrections, humanMinutes, tokens, warnings, note }) {
  const cost = (name, m) => `${name} ${m.baseline} → ${m.candidate}, overhead ${m.overhead}, net saved ${m.netSaved ?? 'n/a'}`
  return [
    `Impact (${source})  ${status}`,
    `Passed ${q.baselinePassed}/${pairs} → ${q.candidatePassed}/${pairs}, change ${q.deltaPassed}`,
    `Improved ${q.improved}, regressed ${q.regressed}, both failed ${q.bothFailed}`,
    `Both passed ${q.bothPassed}/${pairs} (baseline → candidate)`,
    `Human corrections ${corrections.baseline} → ${corrections.candidate}, reduction ${corrections.reduction ?? 'n/a'}`,
    cost('Human minutes', humanMinutes), cost('Tokens', tokens), ...warnings, note,
  ].join('\n')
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
  const data = readInput(cwd, flags.file)
  validate(data)
  const report = compare(data)
  out(report, flags.json, format(report))
}
