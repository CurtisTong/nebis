import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { die, out } from './cli-core.mjs'
import { chineseText } from './locale.mjs'
import { recallSummary } from './decisions.mjs'
import { readSynced } from './sync.mjs'
import { attachReviews, drawReview, reviewSummary, samplingRule } from './review-sampling.mjs'
import { protectStats } from './store.mjs'
import { findProjectRoot } from './scope.mjs'
import { readJsonl, sha256, shortSessionId, withFileLock } from './util.mjs'

const DAY = 86400000
const iso = (ms) => new Date(ms).toISOString()
const digest = (value) => sha256(value).slice(0, 24)
const validDays = (n) => Number.isInteger(n) && n >= 14 && n <= 30
const label = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(value)
const validTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && iso(Date.parse(value)) === value
const fingerprint = (project, tool, session) => digest(JSON.stringify([project, tool, session]))
const choose = (id, type, tool, session) => sha256(JSON.stringify([id, type, tool, session]))[0] < '8' ? 'baseline' : 'candidate'

class ExperimentError extends Error {}
function requireValid(condition, message = 'Unsafe or invalid experiment state. No changes made.') {
  if (!condition) throw new ExperimentError(message)
}

function location(scope, cwd, create = false) {
  requireValid(scope === 'project', 'Experiments require project scope.')
  const root = findProjectRoot(cwd)
  requireValid(root, 'Run experiment inside a project with .git or .nebis.')
  const store = path.join(root, '.nebis')
  const stats = path.join(store, 'stats')
  for (const dir of [store, stats]) {
    if (create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (err) { if (err.code !== 'EEXIST') throw err }
    }
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    requireValid(!stat || stat.isDirectory())
  }
  return { file: path.join(stats, 'experiment.json'), project: digest(root) }
}

function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  requireValid(!stat || (stat.isFile() && stat.nlink === 1))
  return Boolean(stat)
}

// 校验整轮快照，损坏、迁移或未来的状态不能被当作空实验覆盖。
function load({ file, project }, now) {
  requireValid(Number.isSafeInteger(now))
  if (!regular(file)) return null
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  let saved
  try { saved = JSON.parse(fs.readFileSync(fd, 'utf8')) } finally { fs.closeSync(fd) }
  const { checksum, ...state } = saved
  const { version, id, startedAt, endsAt, stoppedAt, days, previous, assignments } = state
  requireValid(checksum === sha256(JSON.stringify(state)) && version === 1 && state.project === project &&
    /^[a-f0-9]{32}$/.test(id) && validDays(days) && validTime(startedAt) && Date.parse(startedAt) <= now &&
    endsAt === iso(Date.parse(startedAt) + days * DAY) && (stoppedAt === null || (validTime(stoppedAt) &&
      stoppedAt >= startedAt && stoppedAt < endsAt && Date.parse(stoppedAt) <= now)) &&
    Array.isArray(previous) && previous.every((key) => /^[tsu]-[a-f0-9]{24}$/.test(key)) && Array.isArray(assignments))
  const plan = state.reviewSampling
  if (plan !== undefined) {
    requireValid(plan?.method === samplingRule.method && Object.keys(plan).length === 4 && plan.probability === samplingRule.probability &&
      validTime(plan.startedAt) && plan.startedAt >= startedAt && plan.startedAt < endsAt && Date.parse(plan.startedAt) <= now &&
      (!stoppedAt || plan.startedAt <= stoppedAt) && typeof plan.addedDuringExperiment === 'boolean' &&
      (plan.addedDuringExperiment || plan.startedAt === startedAt))
  }
  const seen = new Set(previous)
  const sessions = new Map()
  for (const row of assignments) {
    const { taskId, session, type, tool, arm, assignedAt } = row
    requireValid(label(taskId) && label(tool) && label(type) && /^[a-f0-9]{24}$/.test(session) &&
      validTime(assignedAt) && assignedAt >= startedAt && assignedAt < endsAt && Date.parse(assignedAt) <= now &&
      (!stoppedAt || assignedAt <= stoppedAt) && !seen.has(`t-${digest(taskId)}`) && !seen.has(`s-${session}`) &&
      arm === (sessions.get(session) ?? choose(id, type, tool, session)))
    if (row.reviewSampled !== undefined || row.reviewProbability !== undefined) {
      requireValid(plan && assignedAt >= plan.startedAt && row.reviewProbability === plan.probability &&
        row.reviewSampled === drawReview(id, row))
    }
    seen.add(`t-${digest(taskId)}`)
    sessions.set(session, arm)
  }
  return state
}

function save(file, state) {
  protectStats(path.dirname(file))
  const tmp = `${file}.${randomBytes(12).toString('hex')}`
  const snapshot = { ...state, checksum: sha256(JSON.stringify(state)) }
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, `${JSON.stringify(snapshot)}\n`) } finally { fs.closeSync(fd) }
    regular(file)
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.unlinkSync(tmp)
    throw err
  }
}

function locked(store, fn, { now, timeoutMs } = {}) {
  const lock = `${store.file}.lock`
  regular(lock)
  return withFileLock(lock, () => {
    const at = now ?? Date.now()
    return fn(load(store, at), at)
  }, { timeoutMs })
}

function statusOf(state, now) {
  if (!state) return 'idle'
  if (state.stoppedAt) return 'stopped'
  return now >= Date.parse(state.endsAt) ? 'expired' : 'active'
}

function historyFiles(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return []
  requireValid(stat.isDirectory())
  return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name)).filter(regular)
}

// 只在显式启动时锁定已有会话。边界文件名即会话摘要，旧版宿主可能只有队列、曝光或读取日志。
function existingSessions({ file, project }, now) {
  const stats = path.dirname(file)
  const root = path.dirname(stats)
  const seen = new Set()
  const synced = readSynced('project', path.dirname(root), { now, days: 3650 })
  requireValid(!synced.warnings.length, 'Cannot verify previous ZCode sessions.')
  for (const row of synced.rows) seen.add(`s-${fingerprint(project, row.tool, row.session)}`)
  for (const log of historyFiles(path.join(stats, 'boundaries'))) {
    const key = path.basename(log, '.jsonl')
    if (/^[a-f0-9]{24}$/.test(key)) seen.add(`s-${key}`)
  }
  for (const log of historyFiles(path.join(stats, 'recalls'))) {
    for (const row of readJsonl(log)) {
      if (row?.project === project && label(row.tool) && label(row.session)) seen.add(`s-${fingerprint(project, row.tool, row.session)}`)
    }
  }
  const logs = historyFiles(path.join(root, 'queue'))
  const usage = path.join(root, 'usage.jsonl')
  if (regular(usage)) logs.push(usage)
  for (const log of logs) {
    for (const row of readJsonl(log)) {
      if (typeof row?.session !== 'string' || !row.session || (row.scope && row.scope !== 'project')) continue
      const session = digest(shortSessionId(row.session))
      if (label(row.tool)) seen.add(`s-${fingerprint(project, row.tool, session)}`)
      else seen.add(`u-${session}`)
    }
  }
  return seen
}

function start(store, prior, days, now) {
  // 旧轮仅保留去重摘要，避免新一轮重新分配已接触过召回的任务或会话。
  const previous = existingSessions(store, now)
  for (const key of prior?.previous ?? []) previous.add(key)
  for (const row of prior?.assignments ?? []) {
    previous.add(`t-${digest(row.taskId)}`)
    previous.add(`s-${row.session}`)
  }
  return {
    version: 1, project: store.project, id: randomBytes(16).toString('hex'), days,
    startedAt: iso(now), endsAt: iso(now + days * DAY), stoppedAt: null,
    previous: [...previous], assignments: [],
    reviewSampling: { ...samplingRule, startedAt: iso(now), addedDuringExperiment: false },
  }
}

export function assignExperiment(scope, cwd, task, now = Date.now()) {
  try {
    if (scope !== 'project' || !label(task?.id) || !label(task.session) || !label(task.tool) || !label(task.type)) return null
    const store = location(scope, cwd)
    if (task.project !== store.project || !regular(store.file)) return null
    const session = fingerprint(store.project, task.tool, task.session)
    const at = Date.parse(task.startedAt)
    if (!Number.isFinite(at) || at > now || typeof task.startedAt !== 'string' || !task.startedAt.includes('T')) return null
    return locked(store, (state) => {
      if (statusOf(state, now) !== 'active' || at < Date.parse(state.startedAt)) return null
      if (state.previous.includes(`t-${digest(task.id)}`) || state.previous.includes(`s-${session}`) ||
          state.previous.includes(`u-${task.session}`)) return null
      let row = state.assignments.find((entry) => entry.taskId === task.id)
      if (row && row.session !== session) return null
      if (!row) {
        const first = state.assignments.find((entry) => entry.session === session)
        const arm = first?.arm ?? choose(state.id, task.type, task.tool, session)
        row = { taskId: task.id, session, type: task.type, tool: task.tool, arm, assignedAt: iso(now) }
        // 旧轮从下一项新分配开始观测，历史分组和未观测状态原样保留。
        state.reviewSampling ??= { ...samplingRule, startedAt: row.assignedAt, addedDuringExperiment: true }
        if (row.assignedAt < state.reviewSampling.startedAt) return null
        row.reviewProbability = state.reviewSampling.probability
        row.reviewSampled = drawReview(state.id, row)
        state.assignments.push(row)
        save(store.file, state)
      }
      const { taskId, type, tool, arm, assignedAt, reviewSampled = null, reviewProbability = null } = row
      return { experimentId: state.id, taskId, type, tool, arm, assignedAt, reviewSampled, reviewProbability }
    }, { now, timeoutMs: 0 })
  } catch {
    // 宿主钩子不等待锁。无法确认分组或持久化时继续正常执行。
    return null
  }
}

const binary = ['accepted', 'firstPass', 'corrected', 'failed', 'exposed', 'used']
const numeric = ['tokens', 'turns', 'humanMinutes']
const bases = ['estimate', 'scenario']
const round = (n) => Number(n.toPrecision(12))
const validNumber = (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
const currencyOf = (task) => typeof task?.currency === 'string' && /^[A-Z]{3}$/.test(task.currency) && validNumber(task.amount) ? task.currency : null
const distinct = (rows) => new Set(rows.map((row) => row.session)).size

// 金额必须带出价格依据。缺依据的旧记录按未知处理，不当成实测费用。
const basisOf = (task) => (bases.includes(task?.basis) ? task.basis : 'unknown')
// 一组金额只有一种依据时才可比，多种依据混在一起就是不可比的金额。
const basisOfTasks = (tasks) => {
  const seen = new Set(tasks.map(basisOf))
  return seen.size === 1 ? [...seen][0] : seen.size > 1 ? 'mixed' : 'unknown'
}
const basisOfRows = (rows) => basisOfTasks(rows.filter(({ task }) => currencyOf(task)).map(({ task }) => task))

// 每项都保留分配分母。一个会话先对已知任务取均值，再与其他会话等权比较。
function measure(rows, field, accept = () => true) {
  const flag = binary.includes(field)
  const means = new Map()
  let known = 0
  let total = 0
  for (const { task, session } of rows) {
    if (!accept(task)) continue
    const value = task?.[field]
    if (flag ? typeof value !== 'boolean' : !validNumber(value)) continue
    if ((field === 'tokens' || field === 'turns') && !Number.isSafeInteger(value)) continue
    const current = means.get(session) ?? { sum: 0, n: 0 }
    current.sum += Number(value)
    current.n++
    means.set(session, current)
    known++
    total += Number(value)
  }
  const sessions = means.size
  const sessionMean = sessions ? round([...means.values()].reduce((n, v) => n + v.sum / v.n, 0) / sessions) : null
  const average = known ? round(total / known) : null
  const stats = flag ? { positive: total, rate: average } : { total: known && validNumber(total) ? round(total) : null, mean: average }
  return { known, missing: rows.length - known, sessions, sessionMean, ...stats }
}

// 同一币种混用价格依据时不给出金额，避免把情景价与估算价相加当成可比费用。
function costMeasure(rows, currency) {
  const priced = rows.filter(({ task }) => currencyOf(task) === currency)
  const basis = basisOfTasks(priced.map(({ task }) => task))
  const measured = measure(rows, 'amount', (task) => currencyOf(task) === currency)
  if (basis === 'mixed') return { ...measured, sessionMean: null, total: null, mean: null, basis }
  return { ...measured, basis }
}

function summarize(rows, currencies) {
  const recall = recallSummary(rows.map((row) => row.task))
  const metrics = Object.fromEntries([...binary, ...numeric].map((field) => [field, measure(rows, field)]))
  for (const field of ['exposed', 'used']) {
    const { recordedCoverage, observationCoverage } = recall[field]
    Object.assign(metrics[field], { recordedCoverage, observationCoverage })
  }
  return {
    assigned: rows.length, sessions: distinct(rows), matched: rows.filter((row) => row.task).length,
    ...metrics, reviewSampling: reviewSummary(rows), recallReasons: recall.reasons, recallSkipped: recall.skipped,
    cost: Object.fromEntries(currencies.map((currency) => [currency, costMeasure(rows, currency)])),
  }
}

// 只有同一已知依据的金额才可比。依据未知或混用时不给出差值。
const comparable = (a, b) => Boolean(a && b && a.basis === b.basis && bases.includes(a.basis))

function compare(rows) {
  const currencies = [...new Set(rows.map(({ task }) => currencyOf(task)).filter(Boolean))].sort()
  const baseline = summarize(rows.filter((row) => row.arm === 'baseline'), currencies)
  const candidate = summarize(rows.filter((row) => row.arm === 'candidate'), currencies)
  const diff = (a, b) => a.sessions && b.sessions && a.sessionMean !== null && b.sessionMean !== null ? round(b.sessionMean - a.sessionMean) : null
  const delta = Object.fromEntries([...binary, ...numeric].map((field) => [field, diff(baseline[field], candidate[field])]))
  delta.cost = Object.fromEntries(currencies.map((key) => [key,
    comparable(baseline.cost[key], candidate.cost[key]) ? diff(baseline.cost[key], candidate.cost[key]) : null]))
  return { arms: { baseline, candidate }, delta, costBasis: basisOfRows(rows) }
}

// 每个会话的二元指标均值落在 [0,1]。Hoeffding 界只描述有反馈的独立会话。
function uncertainty({ baseline, candidate }, delta) {
  const intervals = {}
  for (const field of binary) {
    const a = baseline[field].sessions
    const b = candidate[field].sessions
    const radius = Math.sqrt(Math.log(40) * (1 / a + 1 / b) / 2)
    intervals[field] = a && b ? [round(Math.max(-1, delta[field] - radius)), round(Math.min(1, delta[field] + radius))] : null
  }
  return { method: 'Hoeffding', level: 0.95, unit: 'session', intervals }
}

function link(state, tasks, cutoff) {
  const byId = new Map()
  const assigned = new Set(state.assignments.map((row) => row.taskId))
  let unassigned = 0
  let duplicates = 0
  let invalid = 0
  for (const task of tasks) {
    if (!label(task?.id)) { invalid++; continue }
    if (!assigned.has(task.id)) { unassigned++; continue }
    if (byId.has(task.id)) { duplicates++; byId.set(task.id, null); continue }
    byId.set(task.id, task)
  }
  const rows = state.assignments.map((row) => {
    let task = byId.get(row.taskId) ?? null
    if (task && ((task.tool != null && task.tool !== row.tool) || (task.project != null && task.project !== state.project) ||
        (task.session != null && fingerprint(state.project, row.tool, task.session) !== row.session) ||
        (task.startedAt != null && !(Date.parse(task.startedAt) >= Date.parse(state.startedAt) && Date.parse(task.startedAt) <= cutoff)))) {
      invalid++
      task = null
    }
    return { ...row, task }
  })
  const matched = rows.filter(({ task }) => task).length
  const contaminated = rows.filter(({ arm, task }) => arm === 'baseline' && (task?.exposed === true || task?.used === true))
  const linkage = {
    assigned: rows.length, sessions: distinct(rows), matched, missing: rows.length - matched, unassigned, duplicates, invalid,
    baselineContaminated: contaminated.length, contaminatedSessions: distinct(contaminated),
  }
  return { rows, linkage }
}

function stratify(rows) {
  const groups = new Map()
  for (const row of rows) {
    const { type, tool } = row
    const model = typeof row.task?.model === 'string' && /^[a-z0-9][a-z0-9._:/@+$-]{0,159}$/i.test(row.task.model) &&
      !/\/\/|\.\./.test(row.task.model) ? row.task.model : null
    const key = JSON.stringify([type, tool, model])
    if (!groups.has(key)) groups.set(key, { type, tool, model, entries: [] })
    groups.get(key).entries.push(row)
  }
  return [...groups.keys()].sort().map((key) => {
    const { type, tool, model, entries } = groups.get(key)
    return { type, tool, model, ...compare(entries) }
  })
}

function cutoffOf(state, now) {
  return Math.min(now, Date.parse(state.stoppedAt ?? state.endsAt))
}

const note = 'Observe normal tasks once for 14–30 days. Baseline skips automatic recall. Candidate follows normal recall. Compare all assignments, including missing feedback. Deltas use candidate minus baseline with equal weight per observed session. Model strata are retrospective. Pointwise 95% bounds assume independent sessions and exclude missing outcomes. Repeated looks, contamination and missing data limit inference. Amounts carry their price basis: scenario amounts are hypothetical, and a cost delta needs one shared known basis. No causal verdict.'
const warningText = {
  missing: ['Some assigned tasks have missing or ambiguous feedback.', '部分已分组任务缺少可关联的反馈。'],
  contaminated: ['Baseline exposure or use detected. Assignments retained.', '基线组存在曝光或使用记录，保留原分组。'],
  incomplete: ['Planned observation window incomplete.', '尚未完成计划观测期。'],
  sparse: ['One or both arms lack explicit acceptance feedback.', '至少一组缺少明确验收反馈。'],
  noResponses: ['At least one arm has zero sampled responses. Stop effect assessment. Statistics are descriptive only.',
    '至少一组的抽样明确应答为零，停止效果判定，仅保留描述统计。'],
  noDisplayChannel: ['No display channel on this host: sampled cards cannot be confirmed as shown. Judge effects from explicit acceptance and correction evidence, not sampled responses.',
    '该宿主无展示通道，抽中任务无法确认是否展示。效果判断改用明确验收与纠正证据，不按抽样应答计分。'],
  scenario: ['Scenario prices. Amounts are hypothetical, not measured charges.', '情景价：金额为假设值，不代表实测费用。'],
  unknown: ['Unknown price basis. Amounts have no price source and deltas stay empty.', '未知价格依据：金额缺少价目来源，差值留空。'],
  mixed: ['Mixed price bases within a currency. Amounts are not comparable and deltas stay empty.', '同一币种混用价格依据，金额不可比，差值留空。'],
}

function describe(state, now, action, write) {
  const experiment = state && { id: state.id, days: state.days, startedAt: state.startedAt, endsAt: state.endsAt,
    stoppedAt: state.stoppedAt, reviewSampling: state.reviewSampling ?? null }
  return {
    action, scope: 'project', status: statusOf(state, now), write, experiment,
    arms: null, delta: null, strata: [], daily: [], progress: null, linkage: null, uncertainty: null,
    costBasis: 'unknown', warnings: [], note,
  }
}

function report(state, now, tasks, cwd, groups) {
  const result = describe(state, now, 'report', false)
  if (!state) return result
  const start = Date.parse(state.startedAt)
  const cutoff = cutoffOf(state, now)
  const { rows, linkage } = link(state, tasks, cutoff)
  attachReviews(cwd, state, rows, cutoff, groups)
  const { arms, delta, costBasis } = compare(rows)
  const completedDays = Math.floor((cutoff - start) / DAY)
  const progress = { asOf: iso(cutoff), completedDays, plannedDays: state.days, elapsedDays: round((cutoff - start) / DAY) }
  const daily = Array.from({ length: Math.min(state.days, completedDays + 1) }, (_, i) => ({
    day: i + 1, start: iso(start + i * DAY), baseline: 0, candidate: 0, matched: 0, accepted: 0, corrected: 0,
  }))
  for (const row of rows) {
    const day = daily[Math.floor((Date.parse(row.assignedAt) - start) / DAY)]
    day[row.arm]++
    if (row.task) day.matched++
    if (row.task?.accepted === true) day.accepted++
    if (row.task?.corrected === true) day.corrected++
  }
  // 没有展示通道的宿主（如 ZCode）本就无法确认卡片展示；零应答不能读成用户拒绝。
  // 只有抽中且确实存在展示通道时才用抽样应答评估效果；否则改用验收与纠正证据。
  const zeroSampled = Object.values(arms).filter((arm) => arm.reviewSampling.sampled > 0 && arm.reviewSampling.responded === 0)
  if (zeroSampled.length && zeroSampled.every((arm) => arm.reviewSampling.displayChannel === 'none')) {
    result.warnings.push(warningText.noDisplayChannel[0])
  } else if (zeroSampled.length) {
    result.warnings.push(warningText.noResponses[0])
  }
  if (linkage.missing) result.warnings.push(warningText.missing[0])
  if (linkage.baselineContaminated) result.warnings.push(warningText.contaminated[0])
  if (completedDays < state.days) result.warnings.push(warningText.incomplete[0])
  if (delta.accepted === null) result.warnings.push(warningText.sparse[0])
  const priced = [...Object.values(arms.baseline.cost), ...Object.values(arms.candidate.cost)]
  if (priced.some((entry) => entry.basis === 'scenario')) result.warnings.push(warningText.scenario[0])
  if (priced.some((entry) => entry.basis === 'unknown' && entry.known)) result.warnings.push(warningText.unknown[0])
  if (priced.some((entry) => entry.basis === 'mixed')) result.warnings.push(warningText.mixed[0])
  return { ...result, arms, delta, costBasis, strata: stratify(rows), daily, progress, linkage, uncertainty: uncertainty(arms, delta) }
}

export function experimentProgress(cwd, now) {
  const state = load(location('project', cwd), now)
  if (!state) return null
  const completedDays = Math.floor((cutoffOf(state, now) - Date.parse(state.startedAt)) / DAY)
  return { status: statusOf(state, now), progress: { completedDays, plannedDays: state.days }, assigned: state.assignments.length }
}

export function activeReviewExperiment(scope, cwd, now) {
  if (scope !== 'project') return null
  const state = load(location(scope, cwd), now)
  if (statusOf(state, now) !== 'active') return null
  const assignments = new Map(state.assignments.map((row) => [row.taskId, row]))
  return {
    id: state.id,
    assignment(id, { project, tool, session }) {
      const row = assignments.get(id)
      return row && row.tool === tool && row.session === fingerprint(project, tool, session) ? row : null
    },
  }
}

export function buildExperiment(scope, cwd, { now = Date.now(), tasks = [] } = {}) {
  return report(load(location(scope, cwd), now), now, tasks, cwd)
}

function command(flags, action, cwd, getTasks) {
  const write = flags.write === true
  const days = Number(flags.days ?? 14)
  requireValid(validDays(days) && (flags.days === undefined || String(days) === String(flags.days)), 'Use an integer from 14 to 30 for --days.')
  requireValid(!write || ['start', 'stop'].includes(action), 'Only experiment start and stop accept --write.')
  const store = location('project', cwd, write && action === 'start')
  function run(state, now) {
    const active = statusOf(state, now) === 'active'
    if (action === 'report' || action === 'stop') {
      requireValid(flags.days === undefined || days === state?.days, 'The observation window is locked at start.')
    }
    if (action === 'report') {
      const groups = new WeakMap()
      const tasks = state ? getTasks({ scope: 'project', days: state.days, now: cutoffOf(state, now),
        onTask(task, group) { if (task.feedback?.length) groups.set(task, group) },
      }) : []
      requireValid(Array.isArray(tasks), 'Expected an array of task observations.')
      return report(state, now, tasks, cwd, groups)
    }
    if (action === 'start') requireValid(!active, 'Experiment already active. Stop it before starting a new one.')
    if (action === 'stop') requireValid(active, 'No active experiment to stop.')
    if (write) {
      state = action === 'start' ? start(store, state, days, now) : { ...state, stoppedAt: iso(now) }
      save(store.file, state)
    }
    const result = describe(state, now, action, write)
    if (!write && action !== 'stop') {
      result.plan = { days, unit: 'session', strata: ['type', 'tool'], allocation: '1:1', baseline: 'skip-auto-recall',
        candidate: 'normal-recall', reviewSampling: samplingRule }
    }
    return result
  }
  if (write) return locked(store, run)
  const now = Date.now()
  return run(load(store, now), now)
}

function format(result, zh) {
  const { action, experiment, status, plan, write, progress, arms, delta, linkage, warnings, costBasis } = result
  const days = plan?.days ?? experiment?.days
  const name = zh ? { active: '进行中', stopped: '已停止', expired: '已到期', idle: '未启动' }[status] : status
  const basisLabels = {
    estimate: zh ? '估算价' : 'Estimate',
    scenario: zh ? '情景价' : 'Scenario',
    unknown: zh ? '未知' : 'Unknown',
    mixed: zh ? '混合依据' : 'Mixed basis',
  }
  const lines = [zh ? `项目实验 ${name}` : `Project experiment ${name}`]
  if (plan) lines.push(zh ? `计划 ${days} 天，按类型和工具分层，会话随机分组 1:1。` : `${days} days, 1:1 random assignment by session, stratified by task type and tool.`)
  if (experiment) lines.push(`${experiment.startedAt} → ${experiment.stoppedAt ?? experiment.endsAt}`)
  const sampling = experiment?.reviewSampling ?? plan?.reviewSampling
  if (sampling) {
    const percent = `${sampling.probability * 100}%`
    lines.push(zh ? `任务分配时在每组独立随机抽样 ${percent}，跳过计入缺失，手工和诊断反馈单列。` :
      `Random review sample of ${percent} per arm at assignment. Skips count as missing. Manual and diagnostic feedback are separate.`)
    if (sampling.addedDuringExperiment) lines.push(zh ? `中途新增抽样观测 ${sampling.startedAt}，保留原分组，历史任务不补抽。` :
      `Review sampling added mid-experiment at ${sampling.startedAt}. Earlier assignments retained without retrospective sampling.`)
  }
  if (!write && action !== 'report') {
    const cmd = action === 'stop' ? 'stop' : `start --days ${days}`
    lines.push(`${zh ? '仅预览，生效请运行' : 'Preview only. To apply, run'} nebis experiment ${cmd} --write`)
  }
  if (arms) {
    const { assigned, sessions, matched, missing, baselineContaminated } = linkage
    lines.push(zh ? `完成 ${progress.completedDays}/${days} 天，${sessions} 个会话，${assigned} 项任务，关联 ${matched}，缺失 ${missing}，基线污染 ${baselineContaminated}` :
      `${progress.completedDays}/${days} days complete, ${sessions} sessions, ${assigned} assigned, ${matched} matched, ${missing} missing, ${baselineContaminated} baseline contaminated`)
    const na = zh ? '未知' : 'n/a'
    const a = arms.baseline
    const b = arms.candidate
    lines.push(zh ? `基线组 ${a.assigned} 项、${a.sessions} 个会话，候选组 ${b.assigned} 项、${b.sessions} 个会话` :
      `Baseline ${a.assigned} tasks in ${a.sessions} sessions, candidate ${b.assigned} tasks in ${b.sessions} sessions`)
    for (const arm of [a, b]) {
      const label = arm === a ? (zh ? '基线' : 'Baseline') : (zh ? '候选' : 'Candidate')
      const r = arm.reviewSampling
      const rate = (n) => n === null ? na : `${(100 * n).toFixed(1)}%`
      lines.push(zh ? `${label}抽样覆盖 ${r.sampled}/${r.eligible}（${rate(r.coverage)}），未观测 ${r.unobserved}，确认展示 ${r.displayed}/${r.sampled}（下界 ${rate(r.displayRate)}），展示未知 ${r.displayUnknown}` :
        `${label} sample coverage ${r.sampled}/${r.eligible} (${rate(r.coverage)}), unobserved ${r.unobserved}, confirmed displays ${r.displayed}/${r.sampled} (lower bound ${rate(r.displayRate)}), display unknown ${r.displayUnknown}`)
      lines.push(zh ? `${label}明确应答 ${r.responded}/${r.sampled}（${rate(r.responseRate)}），缺失 ${r.missing}，其中跳过 ${r.skipped}，应答未知 ${r.unknown}` :
        `${label} explicit responses ${r.responded}/${r.sampled} (${rate(r.responseRate)}), missing ${r.missing} including ${r.skipped} skips and ${r.unknown} unknown responses`)
      if (r.displayChannel === 'none' && r.sampled > 0) lines.push(zh
        ? `${label}宿主无展示通道，展示与应答只来自用户主动确认（--displayed 或明确反馈），零应答不推断用户拒绝。`
        : `${label} host has no display channel; displays and responses come only from explicit confirmation (--displayed or feedback); zero responses do not imply refusal.`)
      lines.push(zh ? `${label}另列手工反馈 ${r.other.responded}，诊断反馈 ${r.diagnostic.responded}` :
        `${label} separate manual reviews ${r.other.responded}, diagnostic reviews ${r.diagnostic.responded}`)
      lines.push(zh ? `${label}已记录曝光 ${arm.exposed.positive}/${arm.assigned}，读取 ${arm.used.positive}/${arm.assigned}（全部分组任务，覆盖率下界）` :
        `${label} recorded exposure ${arm.exposed.positive}/${arm.assigned}, reads ${arm.used.positive}/${arm.assigned} (all assigned tasks, lower bounds)`)
    }
    for (const warning of warnings) lines.push(zh ? Object.values(warningText).find(([en]) => en === warning)[1] : warning)
    lines.push(zh ? `金额依据 ${basisLabels[costBasis]}` : `Cost basis ${basisLabels[costBasis]}`)
    lines.push(zh ? '指标  基线组 / 候选组 / 差值（已知任务数/分组任务数）' : 'Metric  baseline / candidate / delta (known/assigned tasks)')
    const item = (v) => `${v.sessionMean ?? na} (${v.known}/${v.known + v.missing})`
    const names = { accepted: '验收', firstPass: '一次通过', corrected: '纠正', failed: '失败', exposed: '曝光', used: '使用', tokens: 'Token', turns: '轮次', humanMinutes: '人工分钟' }
    for (const field of [...binary, ...numeric]) {
      const bounds = result.uncertainty.intervals[field]
      lines.push(`${zh ? names[field] : field}  ${item(arms.baseline[field])} / ${item(arms.candidate[field])} / ${delta[field] ?? na}${bounds ? `  95% [${bounds.join(', ')}]` : ''}`)
    }
    const costs = Object.entries(delta.cost)
    if (costs.length) {
      lines.push(zh ? '金额（依据 基线组/候选组）  基线组 / 候选组 / 差值（已知任务数/分组任务数）' :
        'Cost (basis baseline/candidate)  baseline / candidate / delta (known/assigned tasks)')
      for (const [currency, difference] of costs) {
        const base = arms.baseline.cost[currency]
        const cand = arms.candidate.cost[currency]
        lines.push(`${currency}  ${basisLabels[base.basis]}/${basisLabels[cand.basis]}  ${item(base)} / ${item(cand)} / ${difference ?? na}`)
      }
    } else lines.push(zh ? `金额未知（依据 ${basisLabels[costBasis]}）` : `Monetary cost unknown (basis ${basisLabels[costBasis]})`)
    if (result.strata.length) lines.push(zh ? '类型、工具、模型  基线/候选任务数  验收差值  纠正差值' : 'Type, tool, model  baseline/candidate tasks  acceptance delta  correction delta')
    for (const group of result.strata) {
      lines.push(`${group.type} ${group.tool} ${group.model ?? na}  ${group.arms.baseline.assigned}/${group.arms.candidate.assigned}  ${group.delta.accepted ?? na}  ${group.delta.corrected ?? na}`)
    }
    lines.push(zh ? '每日任务数（基线/候选/已关联）' : 'Daily tasks (baseline/candidate/matched)')
    lines.push(result.daily.map((d) => `D${d.day} ${d.baseline}/${d.candidate}/${d.matched}`).join('  '))
  }
  lines.push(zh ? '仅观测 14–30 天内的正常任务，每项执行一次。基线组跳过自动召回，候选组照常召回。所有分组任务计入覆盖率，差值按有记录的会话等权计算（候选减基线）。模型为事后分层。95% 区间假设会话独立，仅涵盖已知反馈。金额标明价格依据：情景金额为假设值，费用差值要求双方依据一致且已知。多次查看、缺失和污染会影响判断，不能据此断言因果。' : note)
  return lines.join('\n')
}

export function cmdExperiment(flags, args, cwd, getTasks = () => []) {
  const [action] = args
  const allowed = ['days', 'write', 'json', 'scope', 'locale']
  if (action === 'report') allowed.push('prices')
  if (args.length !== 1 || !['plan', 'start', 'stop', 'report'].includes(action) ||
      (flags.scope !== undefined && flags.scope !== 'project') || Object.entries(flags).some(([key, value]) =>
        !allowed.includes(key) && value !== false && value !== undefined)) {
    die('experiment plan|start|stop|report [--days 14..30] [--write] [--scope project] [--locale en|zh] [--json] (report accepts --prices)', 2)
  }
  let result
  try { result = command(flags, action, cwd, getTasks) } catch (err) {
    die(err instanceof ExperimentError ? err.message : 'Could not read or save experiment data. Check project storage and task inputs.', 2)
  }
  out(result, flags.json, format(result, chineseText(flags)))
}
