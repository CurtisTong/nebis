import { readTaskLog, taskDirectory, taskFile } from './boundaries.mjs'
import { taskQuality } from './tasks.mjs'
import { sha256 } from './util.mjs'

export const samplingRule = { method: 'sha256-arm-task-v1', probability: 0.2 }

// 独立于会话分组的随机流。实验 ID 是启动时生成的随机种子，任务重试不重抽。
export function drawReview(id, { arm, taskId }) {
  const hash = sha256(JSON.stringify([samplingRule.method, id, arm, taskId]))
  return parseInt(hash.slice(0, 13), 16) / 2 ** 52 < samplingRule.probability
}

// 跳过和抽样渠道与人工验收分开存放。仅用任务活动摘要识别跳过的那一版。
export function reviewHistory(scope, cwd, taskId, now) {
  const file = taskFile(taskDirectory(scope, cwd, 'review-history'), taskId)
  const rows = readTaskLog(file)
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 5 || typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts)) ||
        new Date(row.ts).toISOString() !== row.ts || !/^[a-f0-9]{64}$/.test(row.activity) ||
        !['skip', 'accepted', 'rejected', 'corrected'].includes(row.status) ||
        !['routine', 'sample', 'diagnostic', 'other'].includes(row.kind) ||
        !(row.experimentId === null || /^[a-f0-9]{32}$/.test(row.experimentId))) throw new Error('Invalid review history.')
  }
  return { file, rows: rows.filter((row) => Date.parse(row.ts) <= now) }
}

export function reviewKind(task, experiment, assignment, history) {
  if (!experiment) return 'routine'
  if (assignment?.reviewSampled && !history.some((row) => row.experimentId === experiment.id && row.kind === 'sample')) return 'sample'
  return task.corrected || task.failed || task.testResult?.status === 'failed' ? 'diagnostic' : 'other'
}

// 抽样第一次应答后不补抽。复核只用于诊断，不能把跳过或后来的复验改记为首次回答。
export function attachReviews(cwd, state, rows, cutoff, groups) {
  for (const row of rows) {
    const { task, taskId } = row
    if (!task || !/^[a-f0-9]{24}$/.test(taskId)) continue
    const { rows: history } = reviewHistory('project', cwd, taskId, cutoff)
    const feedback = Array.isArray(task.feedback) ? task.feedback : []
    const matches = (event, f) => f.ts === event.ts && f.status === event.status
    const events = history.filter((event) => event.experimentId === state.id && event.ts >= row.assignedAt &&
      (event.status === 'skip' || feedback.some((f) => matches(event, f))))
    if (row.reviewSampled) row.response = events.find((event) => event.kind === 'sample')?.status
    for (const kind of ['diagnostic', 'other']) {
      const reviews = events.filter((event) => event.kind === kind)
      row[kind] = reviews.find((event) => event.status !== 'skip')?.status ?? reviews[0]?.status
    }
    // 仅排除单列渠道的反馈，原有宿主信号、早期验收和费用不变。
    const excluded = events.filter((event) => event.kind === 'diagnostic' || event.kind === 'other')
    const retained = feedback.filter((f) => !excluded.some((event) => matches(event, f)))
    if (retained.length === feedback.length) continue
    const group = groups?.get(task)
    if (group) {
      row.task = { ...task, ...taskQuality(group, retained) }
      if (!group.rows.length && !group.prompts.length && !retained.length) row.task.corrected = null
    } else {
      // 调用方只提供聚合结果时，不能从混合值还原独立的宿主结论。
      row.task = { ...task, accepted: null, firstPass: null, humanMinutes: null }
      if (excluded.some((event) => event.status === 'corrected')) row.task.corrected = null
    }
  }
}

function outcomes(statuses) {
  const count = (status) => statuses.filter((s) => s === status).length
  const accepted = count('accepted')
  const rejected = count('rejected')
  const corrected = count('corrected')
  return { responded: accepted + rejected + corrected, accepted, rejected, corrected, skipped: count('skip') }
}

export function reviewSummary(rows) {
  const eligible = rows.filter((row) => typeof row.reviewSampled === 'boolean').length
  const selected = rows.filter((row) => row.reviewSampled)
  const sampled = selected.length
  const result = outcomes(selected.map((row) => row.response))
  return {
    eligible, unobserved: rows.length - eligible, sampled, coverage: eligible ? sampled / eligible : null,
    ...result, responseRate: sampled ? result.responded / sampled : null, missing: sampled - result.responded,
    diagnostic: outcomes(rows.map((row) => row.diagnostic)), other: outcomes(rows.map((row) => row.other)),
  }
}
