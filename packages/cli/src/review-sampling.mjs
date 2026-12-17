import { readTaskLog, taskDirectory, taskFile } from './boundaries.mjs'
import { taskQuality } from './tasks.mjs'
import { sha256 } from './util.mjs'

export const samplingRule = { method: 'sha256-arm-task-v1', probability: 0.2 }

// 独立于会话分组的随机流。实验 ID 是启动时生成的随机种子，任务重试不重抽。
export function drawReview(id, { arm, taskId }) {
  const hash = sha256(JSON.stringify([samplingRule.method, id, arm, taskId]))
  return parseInt(hash.slice(0, 13), 16) / 2 ** 52 < samplingRule.probability
}

// 旧版严格校验验收状态，展示回执单独存放，读取时按各自的格式校验。
export function reviewHistory(scope, cwd, taskId, now) {
  const file = taskFile(taskDirectory(scope, cwd, 'review-history'), taskId)
  const displayFile = taskFile(taskDirectory(scope, cwd, 'review-displays'), taskId)
  const rows = []
  for (const source of [file, displayFile]) {
    for (const row of readTaskLog(source)) {
      if (!row || Object.keys(row).length !== 5 || typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts)) ||
          new Date(row.ts).toISOString() !== row.ts || typeof row.activity !== 'string' || !/^[a-f0-9]{64}$/.test(row.activity) ||
          !(row.experimentId === null || (typeof row.experimentId === 'string' && /^[a-f0-9]{32}$/.test(row.experimentId)))) {
        throw new Error('Invalid review history.')
      }
      const valid = source === displayFile
        ? row.status === 'displayed' && row.kind === 'sample' && row.experimentId !== null
        : ['skip', 'accepted', 'rejected', 'corrected'].includes(row.status) && ['routine', 'sample', 'diagnostic', 'other'].includes(row.kind)
      if (!valid) throw new Error('Invalid review history.')
      if (Date.parse(row.ts) <= now) rows.push(row)
    }
  }
  return { file, displayFile, rows }
}

// 展示回执不消耗样本，只有跳过或明确应答才结束本次抽样。
const consumesSample = (event) => event.kind === 'sample' && event.status !== 'displayed'

export function reviewKind(task, experiment, assignment, history) {
  if (!experiment) return 'routine'
  if (assignment?.reviewSampled && !history.some((row) => row.experimentId === experiment.id && consumesSample(row))) return 'sample'
  return task.corrected || task.failed || task.testResult?.status === 'failed' ? 'diagnostic' : 'other'
}

// 抽样第一次应答后不补抽。复核只用于诊断，不能把跳过或后来的复验改记为首次回答。
export function attachReviews(cwd, state, rows, cutoff, groups) {
  for (const row of rows) {
    const { task, taskId } = row
    if (!/^[a-f0-9]{24}$/.test(taskId)) continue
    const { rows: history } = reviewHistory('project', cwd, taskId, cutoff)
    // 任务已超出保留期时，仍可按原分配核对独立的展示与跳过回执。
    const feedback = Array.isArray(task?.feedback) ? task.feedback : []
    const matches = (event, f) => f.ts === event.ts && f.status === event.status
    const events = history.filter((event) => event.experimentId === state.id && event.ts >= row.assignedAt &&
      (event.status === 'displayed' || event.status === 'skip' || feedback.some((f) => matches(event, f))))
    if (row.reviewSampled) {
      row.displayed = events.some((event) => event.status === 'displayed')
      row.response = events.find(consumesSample)?.status
    }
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

// 只有面板型宿主能自动确认用户已看到卡片。命令行 --displayed 仍可主动确认，
// 但其他宿主默认没有展示通道，零应答不能当成用户拒绝。
const panelHosts = new Set(['deepseek-harness'])

export function displayChannelOf(rows) {
  const tools = new Set(rows.map((row) => typeof row.tool === 'string' && row.tool ? row.tool : null))
  if (!tools.size || tools.has(null)) return 'unknown'
  const panel = [...tools].filter((tool) => panelHosts.has(tool)).length
  return panel === tools.size ? 'panel' : panel === 0 ? 'none' : 'mixed'
}

export function reviewSummary(rows) {
  const eligible = rows.filter((row) => typeof row.reviewSampled === 'boolean').length
  const selected = rows.filter((row) => row.reviewSampled)
  const sampled = selected.length
  const displayed = selected.filter((row) => row.displayed).length
  const result = outcomes(selected.map((row) => row.response))
  const missing = sampled - result.responded
  return {
    eligible, unobserved: rows.length - eligible, sampled, coverage: eligible ? sampled / eligible : null,
    displayed, displayUnknown: sampled - displayed, displayRate: sampled ? displayed / sampled : null,
    displayChannel: displayChannelOf(rows),
    ...result, responseRate: sampled ? result.responded / sampled : null, missing, unknown: missing - result.skipped,
    diagnostic: outcomes(rows.map((row) => row.diagnostic)), other: outcomes(rows.map((row) => row.other)),
  }
}
