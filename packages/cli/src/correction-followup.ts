import { loadConfig } from './cli-core.js'
import { exposureWindow } from './exposure-key.js'
import { fingerprintsFor, origin, withinProject } from './observations.js'
import { discoverProjectRoot } from './scope.js'
import { sha256 } from './util.js'
import type { ExposureEvent, TaskGroup, TaskRecord } from './tasks.js'

interface CorrectionRule {
  id: string
  at: string
  appliedAt?: unknown
  knowledgeId?: unknown
  evidence?: unknown
  checks?: unknown
  fingerprints?: unknown
  tool?: unknown
  project?: unknown
  source?: unknown
  [key: string]: unknown
}

interface CheckRow {
  taskId?: string
  applicable?: unknown
  repeated?: unknown
  adopted?: unknown
  activity?: unknown
  [key: string]: unknown
}

interface FollowupTask {
  taskId: string
  startedAt: string
  type: string
  matched: boolean | null
  provided: boolean | null
  reason: string
  adopted: boolean | null
  accepted: boolean | null
  applicable: boolean | null
  repeated: boolean | null
  fingerprintHit: boolean
  arm: null
  activity: string
  needsReview: boolean
  suspectedMiss: boolean
  suspectedMerge: boolean
}

interface FollowupRecall {
  matched: boolean | null
  provided: boolean | null
  reason: string
}

interface FollowupOptions {
  now?: number
  days?: number
}

const boolean = (value: unknown) => typeof value === 'boolean' ? value : null
const ratio = (n: number, d: number) => d ? n / d : null

function summarize(tasks: FollowupTask[]) {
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
export function compareCorrectionRates(baseline: { rate?: unknown }, candidate: { rate?: unknown }) {
  const a = baseline.rate
  const b = candidate.rate
  const comparable = Number.isFinite(a) && Number.isFinite(b)
  return {
    baseline, candidate, absoluteDifference: comparable ? (b as number) - (a as number) : null,
    relativeReduction: comparable && (a as number) > 0 ? ((a as number) - (b as number)) / (a as number) : null,
  }
}

function recallEvidence(task: TaskRecord, group: TaskGroup, scope: string, knowledgeId: unknown): FollowupRecall {
  if (!knowledgeId) return { matched: null, provided: null, reason: 'no-version' }
  // 一项任务可能跨版本或同时收到不同来源的同名知识，按实际曝光逐条核对。
  const provided = group.exposures?.some((event) => event.items.some((item) =>
    item.knowledgeId === knowledgeId && (item.scope ?? scope) === scope))
  if (provided) return { matched: true, provided: true, reason: 'provided' }
  // 决策不包含候选版本。其他知识被选中、部分轮次缺失都不能排除该版本。
  if (task.exposed !== false) return { matched: null, provided: null, reason: 'unknown' }
  const reasons = Object.keys(task.recall!.reasons)
  const reason = reasons.length === 1 ? reasons[0] : 'not-provided'
  return { matched: reason === 'no-match' ? false : null, provided: false, reason }
}

export async function correctionFollowup(scope: string, cwd: string, rule: CorrectionRule, { now = Date.now(), days = 30 }: FollowupOptions = {}) {
  const start = now - days * 86400000
  const at = Date.parse(rule.at)
  const appliedAt = typeof rule.appliedAt === 'string' ? Date.parse(rule.appliedAt) : NaN
  const knownStart = appliedAt >= at && new Date(appliedAt).toISOString() === rule.appliedAt
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const evidence = rule.evidence as Array<{ session: string; taskId?: unknown }>
  const sessions = new Set<string>(evidence.map((row) => row.session))
  const originals = new Set<unknown>(evidence.map((row) => row.taskId))
  const checks = new Map<string, CheckRow>((rule.checks as CheckRow[]).map((row) => [row.taskId as string, row]))
  const fingerprints = new Set<string>(rule.fingerprints as string[])
  const warnings = new Set<string>()
  const tasks: FollowupTask[] = []
  const retention = loadConfig(cwd).QUEUE_RETENTION_DAYS as number
  if (days > retention) warnings.add('Window exceeds queue retention.')
  // 先按保留期还原任务起点，避免把窗口内的旧任务重试当作新样本。
  const { buildTasks } = await import('./tasks.js')
  const report = buildTasks(scope, cwd, {
    now, days: Math.max(days, retention),
    evidenceRows: { exposures: exposureWindow(scope, cwd, start, now, warnings) as unknown as ExposureEvent[] },
    onTask(task: TaskRecord, group: TaskGroup) {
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
      const repeated = applicable ? boolean(check!.repeated) : null
      const fingerprintHit = group.rows.some((row) => fingerprintsFor(row, origin(row, project))
        .some(({ signal, hash }) => signal === 'S2' && fingerprints.has(hash)))
      // 复查从确认纠正开始，版本归因只看提案生效后开始的任务。
      const knowledgeId = knownStart && started > appliedAt ? rule.knowledgeId : null
      const recall = recallEvidence(task, group, scope, knowledgeId)
      const proof = task.adoptedIds.includes(knowledgeId as string) &&
        (recall.provided === true || task.readIds.includes(knowledgeId as string))
      const manual = boolean(check?.adopted)
      const adopted = proof ? (manual === false ? null : true) : manual
      if (proof && manual === false) warnings.add('Conflicting adoption evidence.')
      tasks.push({
        taskId: task.id, startedAt: task.startedAt, type: task.type, ...recall, adopted, accepted: task.accepted,
        applicable, repeated, fingerprintHit, arm: null,
        activity, needsReview: !!prior && !check,
        suspectedMiss: Boolean(knowledgeId) && ((applicable === true && recall.matched === false) || (repeated === true && !fingerprintHit)),
        suspectedMerge: (applicable === false && recall.matched === true) || (fingerprintHit && (applicable === false || repeated === false)),
      })
    },
  })
  for (const warning of report.warnings) warnings.add(warning)
  tasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.taskId.localeCompare(b.taskId))
  return { tasks, summary: { ...summarize(tasks), comparison: null }, warnings: [...warnings].sort() }
}
