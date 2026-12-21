// 任务汇总统计：summarize 及其使用的 outcome 列表。
// 纯解耦拆分自冻结模块 tasks.mjs：只读取任务对象，不依赖任何统计模块，
// 供 knowledge-review 等活跃模块直接导入；tasks.mjs 仍原样 re-export summarize。

export const outcomes = ['success', 'partial', 'failed', 'aborted', 'unknown']

export function summarize(tasks) {
  const count = (test) => tasks.filter(test).length
  const total = (field) => {
    const values = tasks.map((task) => task[field]).filter((value) => value !== null)
    const sum = values.reduce((a, b) => a + b, 0)
    return values.length && sum <= Number.MAX_SAFE_INTEGER ? Number(sum.toFixed(9)) : null
  }
  const rate = (n, d) => d ? Number((n / d).toFixed(4)) : null
  const accepted = count((task) => task.accepted === true)
  const rejected = count((task) => task.accepted === false)
  const known = accepted + rejected
  const passed = count((task) => task.firstPass === true)
  const failed = count((task) => task.firstPass === false)
  const measured = passed + failed
  const turnTasks = count((task) => task.turns != null)
  const feedbackTasks = count((task) => task.feedback?.length)
  return {
    turnTasks, averageTurns: rate(total('turns'), turnTasks), turnCoverage: rate(turnTasks, tasks.length),
    feedbackTasks, feedbackCoverage: rate(feedbackTasks, tasks.length),
    firstPass: { known: measured, passed, failed, unknown: tasks.length - measured, coverage: rate(measured, tasks.length), rate: rate(passed, measured) },
    tasks: tasks.length, failedTasks: count((task) => task.failed), correctedTasks: count((task) => task.corrected),
    tokenTasks: count((task) => task.tokens !== null), reportedTokens: total('tokens'),
    humanMinutesTasks: count((task) => task.humanMinutes !== null), humanMinutes: total('humanMinutes'),
    exposedTasks: count((task) => task.exposed), usedTasks: count((task) => task.used),
    outcomes: Object.fromEntries(outcomes.map((name) => [name, count((task) => task.outcome === name)])),
    acceptance: { known, accepted, rejected, unknown: tasks.length - known, coverage: rate(known, tasks.length), rate: rate(accepted, known) },
  }
}
