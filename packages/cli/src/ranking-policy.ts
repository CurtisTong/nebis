import fs from 'node:fs'
import path from 'node:path'
import { discoverProjectRoot } from './scope.js'
import { versionedId } from './exposure-key.js'
import { recallTaskTypes } from './risk.js'
import { layout } from './store.js'
import { readJson, sha256 } from './util.js'

// 排名策略的读取与快照：rankingFor 及其依赖的最小层。
// 纯解耦拆分自冻结模块 ranking.mjs：只读排名文件与依赖指纹，
// 不依赖 impact.mjs / cost.mjs / savings.mjs 等统计模块，供 recall 等活跃 L1 模块静态导入。
// ranking.mjs 仍 re-export rankingFor 与 dependencyFingerprint，并保留写入与评估部分。

const dependencyFiles = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock',
  'bun.lock', 'bun.lockb', 'pyproject.toml', 'requirements.txt', 'poetry.lock', 'uv.lock', 'go.mod', 'go.sum',
  'Cargo.toml', 'Cargo.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'gradle.lockfile', 'Gemfile.lock', 'composer.lock']

interface RankingEvidence {
  regressedTasks?: number
  improvedPairs?: number
  bothPassedTasks?: number
  metric?: string
  grossSaved?: number
  medianSaved?: number
  basis?: string
  currency?: string | null
}

interface RankingRow {
  knowledgeId: string
  taskType?: string
  tasks: number
  reason: string
  factor?: number
  manualOnly?: boolean
  evidence?: RankingEvidence
}

interface RankingPolicy {
  format: string
  created: string
  taskType?: string
  dependencies?: string
  items: RankingRow[]
}

/** Raw shape read from disk before `readPolicy` validates every field. */
interface RankingFileShape {
  format?: unknown
  taskType?: unknown
  created?: unknown
  dependencies?: unknown
  items?: unknown[]
}

// 仅核对项目根目录的依赖清单，不跟随链接，也不把清单正文写进快照。
export function dependencyFingerprint(cwd: string): string {
  const root = discoverProjectRoot(cwd)
  const entries: Array<[string, string]> = []
  for (const name of dependencyFiles) {
    const file = path.join(root, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isFile()) throw new Error('Cannot verify project dependencies.')
    entries.push([name, sha256(fs.readFileSync(file))])
  }
  return sha256(JSON.stringify(entries))
}

const lifetime = 30 * 86400000
export const format = 'nebis.ranking.v3'
export const minTasks = 3
export const minRegressedTasks = 2
export const strongEvidence = 5
export const costs = ['tokens', 'humanMinutes', 'corrections']
export const taskTypes: string[] = recallTaskTypes.filter((type: unknown): type is string => type !== 'auto')
export const fileFor = (scope: string, cwd: string, taskType?: string): string => path.join(layout(scope, { cwd }).stats,
  taskType ? `recall-ranking.${taskType}.json` : 'recall-ranking.json')

export function factor(reason: string, evidence: RankingEvidence): number {
  if (['improved', 'lower-cost'].includes(reason)) return 1.25
  if (reason === 'regressed') return (evidence.regressedTasks ?? 0) >= strongEvidence ? 0.75 : 0.9
  if (reason === 'higher-cost') return (evidence.bothPassedTasks ?? 0) >= strongEvidence ? 0.75 : 0.9
  return 1
}

function validItem(row: Partial<RankingRow>, legacy: boolean): boolean {
  if (typeof row?.knowledgeId !== 'string' || !versionedId.test(row.knowledgeId) || row.taskType !== undefined ||
      !Number.isSafeInteger(row.tasks) || (row.tasks ?? 0) < minTasks) return false
  const { reason, evidence, tasks } = row
  if (row.manualOnly !== undefined) {
    if (row.manualOnly !== true || legacy || row.factor !== 0.75 || !evidence) return false
    const allRegressed = reason === 'regressed' && evidence.regressedTasks === tasks && evidence.bothPassedTasks === 0
    const allCostlier = reason === 'higher-cost' && evidence.bothPassedTasks === tasks && ['tokens', 'money'].includes(evidence.metric ?? '')
    if (!allRegressed && !allCostlier) return false
  }
  if (legacy) return (['regressed', 'higher-cost'].includes(reason ?? '') && row.factor === 0.75) ||
    (['improved', 'lower-cost'].includes(reason ?? '') && row.factor === 1.25)
  if (!evidence || row.factor === 1 || row.factor !== factor(reason ?? '', evidence)) return false
  const { regressedTasks, improvedPairs, bothPassedTasks, metric, grossSaved, medianSaved, basis, currency } = evidence
  if (basis !== undefined || currency !== undefined || metric === 'money') {
    if (basis !== 'estimate' || (currency !== null && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)))) return false
    if (metric === 'tokens' || (metric === 'money' && currency === null)) return false
  }
  if (metric === undefined && (grossSaved !== undefined || medianSaved !== undefined)) return false
  if (![regressedTasks, improvedPairs, bothPassedTasks].every((n) => Number.isSafeInteger(n) && (n ?? 0) >= 0) ||
      (regressedTasks ?? 0) > (tasks ?? 0) || (bothPassedTasks ?? 0) > (tasks ?? 0)) return false
  if (metric !== undefined && (![...costs, 'money'].includes(metric) || grossSaved === undefined || !Number.isFinite(grossSaved) || grossSaved >= 0 ||
      medianSaved === undefined || !Number.isFinite(medianSaved) || medianSaved >= 0)) return false
  if (reason === 'regressed') return (regressedTasks ?? 0) >= minRegressedTasks && !improvedPairs
  if (regressedTasks) return false
  if (reason === 'improved') return (improvedPairs ?? 0) > 0
  if (improvedPairs || (bothPassedTasks ?? 0) < minTasks) return false
  return reason === (metric ? 'higher-cost' : 'lower-cost')
}

export function readPolicy(scope: string, cwd: string, taskType?: string): RankingPolicy | null {
  const missing = Symbol()
  const data = readJson<RankingFileShape | typeof missing>(fileFor(scope, cwd, taskType), missing)
  if (data === missing) return null
  const legacy = !taskType && data?.format === 'nebis.ranking.v1'
  const recognized = legacy || data?.format === 'nebis.ranking.v2' ||
    (data?.format === format && (data.items?.length === 0 ||
      (typeof data.dependencies === 'string' && /^[a-f0-9]{64}$/.test(data.dependencies))))
  if (!recognized || data.taskType !== taskType || typeof data.created !== 'string' ||
      !Number.isFinite(Date.parse(data.created)) || !Array.isArray(data.items) ||
      !data.items.every((row: unknown) => validItem(row as Partial<RankingRow>, legacy)) ||
      new Set(data.items.map((row) => (row as { knowledgeId?: unknown }).knowledgeId)).size !== data.items.length) {
    throw new Error('Unrecognized ranking file.')
  }
  return data as RankingPolicy
}

export function snapshotItems(
  scope: string,
  cwd: string,
  taskType: string | undefined,
  warnings: { push(message: string): unknown },
  now: number,
): RankingRow[] {
  const label = taskType ? `${scope}/${taskType}` : scope
  try {
    const data = readPolicy(scope, cwd, taskType)
    if (!data) return []
    const age = now - Date.parse(data.created)
    if (age < 0 || age >= lifetime) {
      warnings.push(`${label}: ranking is stale. Reassess with fresh task pairs.`)
      return []
    }
    if (data.format === format && data.items.length && data.dependencies !== dependencyFingerprint(cwd)) {
      warnings.push(`${label}: project dependencies changed. Reassess with fresh task pairs.`)
      return []
    }
    return data.items
  } catch {
    warnings.push(`${label}: unreadable ranking, ignoring this snapshot.`)
    return []
  }
}

export function rankingFor(
  scope: string,
  cwd: string,
  warnings: { push(message: string): unknown },
  now: number = Date.now(),
  taskType?: string,
): Map<string, RankingRow> {
  if (!['project', 'user'].includes(scope)) return new Map()
  const weights = new Map<string, RankingRow>(snapshotItems(scope, cwd, undefined, warnings, now).map((row) => [row.knowledgeId, row]))
  // 场景只覆盖同版本的整条决策，不能继承全局的暂停标记或叠乘系数。
  if (taskType !== undefined && taskTypes.includes(taskType)) {
    for (const row of snapshotItems(scope, cwd, taskType, warnings, now)) weights.set(row.knowledgeId, { ...row, taskType })
  }
  return weights
}
