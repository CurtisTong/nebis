import { loadConfig } from './cli-core.mjs'
import { exposureWindow } from './exposure-key.mjs'
import { fingerprintsFor, origin, withinProject } from './observations.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { sha256 } from './util.mjs'

const boolean = (value) => typeof value === 'boolean' ? value : null
const ratio = (n, d) => d ? n / d : null

function summarize(tasks) {
  const applicable = tasks.filter((task) => task.applicable === true)
  const known = applicable.filter((task) => task.repeated !== null).length
  const repeated = applicable.filter((task) => task.repeated).length
  const unchecked = tasks.filter((task) => task.applicable === null).length
  return {
    independent: tasks.length, applicable: applicable.length, known, repeated, rate: ratio(repeated, known),
    coverage: ratio(known, applicable.length), unchecked, unverified: unchecked + applicable.length - known,
    suspectedMisses: tasks.filter((task) => task.suspectedMiss).length,
    suspectedMerges: tasks.filter((task) => task.suspectedMerge).length,
  }
}

// 绝对差沿用实验的候选减基线方向。无有效反馈时，两项差值都未知。
export function compareCorrectionRates(baseline, candidate) {
  const a = baseline.rate
  const b = candidate.rate
  const comparable = Number.isFinite(a) && Number.isFinite(b)
  return {
    baseline, candidate, absoluteDifference: comparable ? b - a : null,
    relativeReduction: comparable && a > 0 ? (a - b) / a : null,
  }
}

function recallEvidence(task, group, scope, knowledgeId) {
  if (!knowledgeId) return { matched: null, provided: null, reason: 'no-version' }
  // 一项任务可能跨版本或同时收到不同来源的同名知识，按实际曝光逐条核对。
  const provided = group.exposures?.some((event) => event.items.some((item) =>
    item.knowledgeId === knowledgeId && (item.scope ?? scope) === scope))
  if (provided) return { matched: true, provided: true, reason: 'provided' }
  // 决策不包含候选版本。其他知识被选中、部分轮次缺失都不能排除该版本。
  if (task.exposed !== false) return { matched: null, provided: null, reason: 'unknown' }
  const reasons = Object.keys(task.recall.reasons)
  const reason = reasons.length === 1 ? reasons[0] : 'not-provided'
  return { matched: reason === 'no-match' ? false : null, provided: false, reason }
}

export async function correctionFollowup(scope, cwd, rule, { now = Date.now(), days = 30 } = {}) {
  const start = now - days * 86400000
  const at = Date.parse(rule.at)
  const appliedAt = typeof rule.appliedAt === 'string' ? Date.parse(rule.appliedAt) : NaN
  const knownStart = appliedAt >= at && new Date(appliedAt).toISOString() === rule.appliedAt
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const sessions = new Set(rule.evidence.map((row) => row.session))
  const originals = new Set(rule.evidence.map((row) => row.taskId))
  const checks = new Map(rule.checks.map((row) => [row.taskId, row]))
  const fingerprints = new Set(rule.fingerprints)
  const warnings = new Set()
  const tasks = []
  let experiment
  try {
    const { activeReviewExperiment } = await import('./experiment.mjs')
    experiment = activeReviewExperiment(scope, cwd, now)
  } catch { warnings.add('Unable to verify experiment assignments.') }
  const retention = loadConfig(cwd).QUEUE_RETENTION_DAYS
  if (days > retention) warnings.add('Window exceeds queue retention.')
  // 先按保留期还原任务起点，避免把窗口内的旧任务重试当作新样本。
  const { buildTasks } = await import('./tasks.mjs')
  const report = buildTasks(scope, cwd, {
    now, days: Math.max(days, retention),
    evidenceRows: { exposures: exposureWindow(scope, cwd, start, now, warnings) },
    onTask(task, group) {
      const started = Date.parse(task.startedAt)
      // 候选与任务报告都对自定义工具名做了脱敏，不能用它筛选原始队列。
      if (task.tool !== rule.tool || group.project !== rule.project || group.source !== rule.source ||
          sessions.has(group.session) || originals.has(task.id) || !(started > at && started >= start)) return
      if (project && group.rows.some((row) => row.cwd != null && !withinProject(project, row.cwd))) {
        warnings.add('Skipped tasks with conflicting project paths.')
        return
      }
      const activity = sha256(JSON.stringify([group.prompts, group.rows, group.claudeCorrections, task.feedback]))
      const prior = checks.get(task.id)
      const check = prior?.activity && prior.activity !== activity ? null : prior
      const applicable = boolean(check?.applicable)
      const repeated = applicable ? boolean(check.repeated) : null
      const fingerprintHit = group.rows.some((row) => fingerprintsFor(row, origin(row, project))
        .some(({ signal, hash }) => signal === 'S2' && fingerprints.has(hash)))
      // 复查从确认纠正开始，版本归因只看提案生效后开始的任务。
      const knowledgeId = knownStart && started > appliedAt ? rule.knowledgeId : null
      const recall = recallEvidence(task, group, scope, knowledgeId)
      const proof = task.adoptedIds.includes(knowledgeId) &&
        (recall.provided === true || task.readIds.includes(knowledgeId))
      const manual = boolean(check?.adopted)
      const adopted = proof ? (manual === false ? null : true) : manual
      if (proof && manual === false) warnings.add('Conflicting adoption evidence.')
      const arm = experiment?.assignment(task.id, group)?.arm ?? null
      if (arm === 'baseline' && (task.exposed || task.used)) warnings.add('Baseline exposure or use detected. Assignments retained.')
      tasks.push({
        taskId: task.id, startedAt: task.startedAt, type: task.type, ...recall, adopted, accepted: task.accepted,
        applicable, repeated, fingerprintHit, arm,
        activity, needsReview: !!prior && !check,
        suspectedMiss: Boolean(knowledgeId) && ((applicable === true && recall.matched === false) || (repeated === true && !fingerprintHit)),
        suspectedMerge: (applicable === false && recall.matched === true) || (fingerprintHit && (applicable === false || repeated === false)),
      })
    },
  })
  for (const warning of report.warnings) warnings.add(warning)
  tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.taskId.localeCompare(b.taskId))
  const arm = (name) => summarize(tasks.filter((task) => task.arm === name))
  const comparison = experiment ? compareCorrectionRates(arm('baseline'), arm('candidate')) : null
  return { tasks, summary: { ...summarize(tasks), comparison }, warnings: [...warnings].sort() }
}
