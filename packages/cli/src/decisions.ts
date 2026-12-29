import { readTaskLog, taskDirectory, taskFile } from './task-log.js'
import { withStoreLock } from './store.js'
import { appendJsonl } from './util.js'

const reasons = new Set(['selected', 'baseline', 'no-match', 'filtered', 'disabled', 'ignored-prompt', 'session-budget'])
const filters = new Set(['low-score', 'conflict', 'unusable', 'stated', 'seen', 'manual-only', 'budget'])

/** One validated recall decision row stored per task. */
interface DecisionRow {
  ts: string
  reason: string
  skipped: Record<string, number>
}

interface DecisionCandidate {
  ts?: unknown
  reason?: unknown
  skipped?: unknown
}

interface DecisionTask {
  id: string
  [key: string]: unknown
}

interface DecisionChoice {
  reason?: string
  skipped?: Record<string, number>
  [key: string]: unknown
}

interface DecisionPrompt {
  ts: string
}

/** The recall-decision fields attached to a task group. */
export interface RecallDecisionGroup {
  prompts: DecisionPrompt[]
  source?: string | null
  exposed?: boolean | null
  recall?: {
    prompts: number
    known: number
    missing: number
    reasons: Record<string, number>
    skipped: Record<string, number>
  }
}

interface RecallBucket {
  reasons?: Record<string, number>
  skipped?: Record<string, number>
}

interface RecallTask {
  recall?: RecallBucket
  exposed?: boolean
  used?: boolean
  [key: string]: unknown
}

const valid = (row: DecisionCandidate | null | undefined): row is DecisionRow =>
  !!row && typeof row.ts === 'string' && new Date(row.ts).toISOString() === row.ts &&
  reasons.has(row.reason as string) && Object.keys(row).length === 3 && !!row.skipped && !Array.isArray(row.skipped) &&
  typeof row.skipped === 'object' && Object.entries(row.skipped as Record<string, unknown>).every(([name, n]) => filters.has(name) && Number.isSafeInteger(n) && (n as number) > 0)

// 只留决策类别和数量，提示、候选内容和路径均不进入日志。失败时让报表保留未知。
export function recordDecision(scope: string, cwd: string, task: DecisionTask | null | undefined, now: number, decision: DecisionChoice | null | undefined) {
  if (!task || !decision) return
  try {
    const row = { ts: new Date(now).toISOString(), reason: decision.reason, skipped: decision.skipped ?? {} }
    if (!valid(row)) return
    withStoreLock(scope, () => {
      const file = taskFile(taskDirectory(scope, cwd, 'decisions'), task.id)
      appendJsonl(file, row)
    }, { cwd, timeoutMs: 0 })
  } catch { /* 诊断写入失败不能中断宿主。 */ }
}

export function attachDecisions(
  scope: string,
  cwd: string,
  groups: Map<string, RecallDecisionGroup>,
  start: number,
  now: number,
  warnings: Set<string>,
) {
  let dir: string | null | undefined
  try { dir = taskDirectory(scope, cwd, 'decisions') } catch { warnings.add('Unreadable recall decisions.') }
  if (!dir) return
  for (const [id, group] of groups) {
    const prompts = group.prompts.filter((p) => Date.parse(p.ts) >= start && Date.parse(p.ts) <= now)
    if (!prompts.length || typeof group.source !== 'string' || !['native-hook', 'plugin'].includes(group.source)) continue
    try {
      const rows = readTaskLog(taskFile(dir, id)) as DecisionRow[]
      if (!rows.every(valid)) throw new Error('Invalid decision.')
      const byTime = new Map<string, DecisionRow>(rows.map((r) => [r.ts, r]))
      const reasons: Record<string, number> = {}
      const skipped: Record<string, number> = {}
      let known = 0
      for (const prompt of prompts) {
        const row = byTime.get(prompt.ts)
        if (!row) continue
        byTime.delete(prompt.ts)
        known++
        reasons[row.reason] = (reasons[row.reason] ?? 0) + 1
        for (const [name, n] of Object.entries(row.skipped)) skipped[name] = (skipped[name] ?? 0) + n
      }
      group.recall = { prompts: prompts.length, known, missing: prompts.length - known, reasons, skipped }
      // 只有所有提示都有明确的跳过证据时才计为未注入。缺少读取记录仍然是未知。
      if (group.exposed !== true && known === prompts.length && !reasons.selected) group.exposed = false
    } catch { warnings.add('Incomplete recall decisions.') }
  }
}

export function recallSummary(tasks: RecallTask[]) {
  const counts = (field: 'reasons' | 'skipped') => {
    const total: Record<string, number> = {}
    for (const task of tasks) {
      for (const [key, n] of Object.entries(task?.recall?.[field] ?? {})) {
        if ((field === 'reasons' ? reasons : filters).has(key)) total[key] = (total[key] ?? 0) + n
      }
    }
    return total
  }
  const metric = (field: 'exposed' | 'used') => {
    const known = tasks.filter((t) => typeof t?.[field] === 'boolean').length
    const positive = tasks.filter((t) => t?.[field] === true).length
    return { known, positive, missing: tasks.length - known, recordedCoverage: tasks.length ? positive / tasks.length : null,
      observationCoverage: tasks.length ? known / tasks.length : null, rate: known ? positive / known : null }
  }
  return { tasks: tasks.length, exposed: metric('exposed'), used: metric('used'), reasons: counts('reasons'), skipped: counts('skipped') }
}
