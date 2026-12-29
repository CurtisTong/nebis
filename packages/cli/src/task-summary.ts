// 任务汇总统计：summarize、wallDurationMs、reworkOf 及其使用的 outcome 列表。
// 纯解耦拆分自冻结模块 tasks.mjs：只读取任务对象，不依赖任何统计模块，
// 供 knowledge-review 等活跃模块直接导入；tasks.mjs 仍原样 re-export summarize。

export const outcomes = ['success', 'partial', 'failed', 'aborted', 'unknown']

function parseTimestamp(value: any) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
  if (typeof value === 'string' && value.trim()) return Date.parse(value)
  return NaN
}

function validDuration(value: any) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

/**
 * 基于事件时间戳自动推算单任务壁钟耗时（ms）。
 * 优先使用已计算的合法 `durationMs`；否则读取 `startedAt`/`endedAt` 或
 * `events`/`timestamps` 中的有效时间戳（至少需要起止两个时间点，单点事件返回 null）。
 */
export function wallDurationMs(task: any) {
  if (!task || typeof task !== 'object') return null
  if (validDuration(task.durationMs)) return task.durationMs
  const start = parseTimestamp(task.startedAt)
  const end = parseTimestamp(task.endedAt)
  if (Number.isFinite(start) && Number.isFinite(end)) {
    const diff = end - start
    return validDuration(diff) ? diff : null
  }
  const stamps: any[] = []
  if (Number.isFinite(start)) stamps.push(start)
  const rawEvents = Array.isArray(task.events)
    ? task.events
    : Array.isArray(task.timestamps)
      ? task.timestamps
      : []
  for (const item of rawEvents) {
    const ts = parseTimestamp(typeof item === 'object' && item !== null ? (item.ts ?? item.startedAt) : item)
    if (Number.isFinite(ts)) stamps.push(ts)
  }
  if (stamps.length < 2) return null
  let min = Infinity
  let max = -Infinity
  for (const ts of stamps) {
    if (ts < min) min = ts
    if (ts > max) max = ts
  }
  const diff = max - min
  return validDuration(diff) ? diff : null
}

/**
 * 一等返工判定：
 * - 发生显式纠正（corrected === true）或首次验收未通过（firstPass === false）→ true
 * - 确认无纠正且未被首次拒绝（corrected === false）→ false
 * - 存在未归因的会话级纠正或其他缺失信号 → null（未知，不误算为无返工）
 */
export function reworkOf(task: any) {
  if (!task || typeof task !== 'object') return null
  if (task.corrected === true || task.firstPass === false) return true
  if (task.corrected === false) return false
  return null
}

function median(values: any) {
  if (!values.length) return null
  const sorted = [...values].sort((a: any, b: any) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const value = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return Number(value.toFixed(2))
}

export function summarize(tasks: any) {
  const count = (test: any) => tasks.filter(test).length
  const total = (field: any) => {
    const values = tasks.map((task: any) => task[field]).filter((value: any) => typeof value === 'number' && Number.isFinite(value))
    const sum = values.reduce((a: any, b: any) => a + b, 0)
    return values.length && sum <= Number.MAX_SAFE_INTEGER ? Number(sum.toFixed(9)) : null
  }
  const rate = (n: any, d: any) => d ? Number((n / d).toFixed(4)) : null
  const accepted = count((task: any) => task.accepted === true)
  const rejected = count((task: any) => task.accepted === false)
  const known = accepted + rejected
  const passed = count((task: any) => task.firstPass === true)
  const failed = count((task: any) => task.firstPass === false)
  const measured = passed + failed
  const turnTasks = count((task: any) => task.turns != null)
  const feedbackTasks = count((task: any) => task.feedback?.length)

  const durationValues = tasks.map(wallDurationMs).filter((value: any) => value !== null)
  const durationSum = durationValues.reduce((a: any, b: any) => a + b, 0)
  const durationTotal = durationValues.length && durationSum <= Number.MAX_SAFE_INTEGER
    ? Number(durationSum.toFixed(2))
    : null
  const wallTime = {
    known: durationValues.length,
    unknown: tasks.length - durationValues.length,
    coverage: rate(durationValues.length, tasks.length),
    totalMs: durationTotal,
    averageMs: durationTotal !== null ? Number((durationTotal / durationValues.length).toFixed(2)) : null,
    medianMs: median(durationValues),
  }

  let reworked = 0
  let reworkClean = 0
  for (const task of tasks) {
    const status = reworkOf(task)
    if (status === true) reworked++
    else if (status === false) reworkClean++
  }
  const reworkKnown = reworked + reworkClean
  const correctionValues = tasks
    .map((task: any) => task.corrections)
    .filter((value: any) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  const totalCorrections = correctionValues.length
    ? correctionValues.reduce((a: any, b: any) => a + b, 0)
    : null
  const rework = {
    known: reworkKnown,
    reworked,
    clean: reworkClean,
    unknown: tasks.length - reworkKnown,
    coverage: rate(reworkKnown, tasks.length),
    rate: rate(reworked, reworkKnown),
    totalCorrections,
    averageCorrections: totalCorrections !== null ? rate(totalCorrections, correctionValues.length) : null,
  }

  return {
    turnTasks, averageTurns: rate(total('turns'), turnTasks), turnCoverage: rate(turnTasks, tasks.length),
    feedbackTasks, feedbackCoverage: rate(feedbackTasks, tasks.length),
    firstPass: { known: measured, passed, failed, unknown: tasks.length - measured, coverage: rate(measured, tasks.length), rate: rate(passed, measured) },
    rework,
    wallTime,
    tasks: tasks.length, failedTasks: count((task: any) => task.failed), correctedTasks: count((task: any) => task.corrected),
    tokenTasks: count((task: any) => task.tokens !== null && task.tokens !== undefined), reportedTokens: total('tokens'),
    humanMinutesTasks: count((task: any) => task.humanMinutes !== null && task.humanMinutes !== undefined), humanMinutes: total('humanMinutes'),
    exposedTasks: count((task: any) => task.exposed), usedTasks: count((task: any) => task.used),
    outcomes: Object.fromEntries(outcomes.map((name: any) => [name, count((task: any) => task.outcome === name)])),
    acceptance: { known, accepted, rejected, unknown: tasks.length - known, coverage: rate(known, tasks.length), rate: rate(accepted, known) },
  }
}
