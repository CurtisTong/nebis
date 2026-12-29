import fs from 'node:fs'
import path from 'node:path'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.js'
import { projectDigest, versionedId } from './exposure-key.js'
import { activeMemory, isFixture } from './lifecycle.js'
import { findProjectRoot } from './scope.js'
import { assertNoPendingStoreTx, layout, memoryHash, protectStats, readMemory, readSkill, showVersion, withStoreLock } from './store.js'
import { validDecayContext, validReasonCodes } from './validate.js'
import { sha256, writeJsonAtomic } from './util.js'

const format = 'nebis.govern-policy.v1'
const lifetime = 30 * 60 * 1000
const INVALID_POLICY = 'Invalid or stale policy review. Verify the scope, versions and current policy.'
const digest = (value: unknown) => sha256(JSON.stringify(value))
const info = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })

/** A stored manual policy entry for one knowledge version. */
export interface PolicyEntry {
  id: string
  action: string
  reason: string
  at: string
  scope: string
  reasonCodes?: unknown
  context?: unknown
  [key: string]: unknown
}

interface PolicyChoice {
  action?: string
  ids?: string[]
  reason?: string
  reasonCodes?: unknown
  context?: unknown
  [key: string]: unknown
}

/** Raw `knowledge govern --action pause|demote|resume` input before validation. */
export interface PolicyInput extends PolicyChoice {
  reviewToken?: string
}

interface PolicyHistoryEntry extends PolicyChoice {
  action: string
  ids: string[]
  reason: string
  at: string
}

interface PolicyFile {
  format?: string
  scope?: string
  history?: PolicyHistoryEntry[]
  hash?: string
}

function verify(condition: unknown, message: string = INVALID_POLICY) {
  if (!condition) {
    const error: Error & { userMessage?: string } = new Error(message)
    if (message !== INVALID_POLICY) error.userMessage = message
    throw error
  }
}

function validChoice({ action, ids, reason, reasonCodes, context }: PolicyChoice) {
  return ['demote', 'pause', 'resume'].includes(action as string) && Array.isArray(ids) && ids.length > 0 &&
    new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && versionedId.test(id)) &&
    typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 300 && !/[\x00-\x1f\x7f]/.test(reason) &&
    validReasonCodes(reasonCodes) && validDecayContext(context)
}

export function versionLookup(scope: string, cwd: string, now: number = Date.now()) {
  const project = findProjectRoot(cwd)
  const versions = new Map<string, string | null>()
  for (const row of activeMemory(readMemory(scope, { cwd }), new Date(now).toISOString().slice(0, 10))) {
    if (isFixture(row) || (row.scope && row.scope !== scope) || typeof row.claim !== 'string' || !row.claim.trim()) continue
    if (scope === 'user' && row.project && row.project !== project) continue
    versions.set(row.id, versions.has(row.id) ? null : memoryHash(row))
  }
  return (knowledgeId: string) => {
    if (!versionedId.test(knowledgeId)) return false
    const [name, hash] = knowledgeId.split('@')
    const [kind, id] = name.split(':')
    if (kind === 'memory') return versions.get(id) === hash
    if ([INDEX_SKILL, MEMORY_SKILL].includes(id)) return false
    const skill = readSkill(scope, id, { cwd })
    return skill?.hash.slice(0, 12) === hash && !unusableSkill(skill!.file)
  }
}

function historicalSkill(scope: string, cwd: string, id: string) {
  if (!id.startsWith('skill:')) return false
  const [name, hash] = id.slice(6).split('@')
  if (readSkill(scope, name, { cwd })?.hash.slice(0, 12) === hash) return false
  return showVersion(scope, name, hash, { cwd }) !== null
}

// 原始决策按批次保留。恢复只撤销手工覆盖，不改写全局和场景的实测快照。
function snapshot(scope: string, cwd: string) {
  verify(['project', 'user'].includes(scope))
  const { root, stats } = layout(scope, { cwd })
  const file = path.join(stats, 'govern-policy.json')
  for (const dir of [root, stats]) verify(info(dir)?.isDirectory() !== false)
  const stat = info(file)
  const current = new Map<string, PolicyEntry>()
  if (!stat) return { file, stats, history: [] as PolicyHistoryEntry[], current }
  verify(stat.isFile() && stat.nlink === 1)
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as PolicyFile
  const history = data?.history as PolicyHistoryEntry[]
  verify(data?.format === format && data.scope === scope && Array.isArray(history) && data.hash === digest([format, scope, history]))
  for (const row of history) {
    verify(row && validChoice(row) && typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)))
    const { action, reason, at, reasonCodes, context } = row
    for (const id of row.ids) {
      if (action === 'resume') verify(current.delete(id))
      else current.set(id, { id, action, reason, at, scope,
        ...(reasonCodes === undefined ? {} : { reasonCodes }),
        ...(context === undefined ? {} : { context }) })
    }
  }
  return { file, stats, history, current }
}

export function policyHistory(scope: string, cwd: string): PolicyEntry[] {
  const { current } = snapshot(scope, cwd)
  if (!current.size) return []
  const matches = versionLookup(scope, cwd)
  return [...current.values()].filter(({ id }) => matches(id))
}

// 召回已经按来源和当前哈希匹配，不再重复读取正文，也不把用户的理由带入提示。
export function manualPolicies(scope: string, cwd: string): Map<string, PolicyEntry> {
  return snapshot(scope, cwd).current
}

export function governPolicy(
  scope: string,
  cwd: string,
  input: PolicyInput,
  { write = false, now = Date.now() }: { write?: boolean; now?: number } = {},
) {
  verify(['project', 'user'].includes(scope) && typeof write === 'boolean' && Number.isSafeInteger(now) && now >= 0)
  verify(input && typeof input === 'object' && !Array.isArray(input) && validChoice(input) &&
    Object.keys(input).every((key) => ['action', 'ids', 'reason', 'reviewToken', 'reasonCodes', 'context'].includes(key)))
  verify(write ? typeof input.reviewToken === 'string' && /^[a-f0-9]{64}$/.test(input.reviewToken) : input.reviewToken === undefined)
  const choice = {
    action: input.action as string,
    ids: input.ids as string[],
    reason: (input.reason as string).trim(),
    ...(input.reasonCodes === undefined ? {} : { reasonCodes: input.reasonCodes }),
    ...(input.context === undefined ? {} : { context: input.context }),
  }
  const root = layout(scope, { cwd }).root
  verify(info(root)?.isDirectory() && (scope !== 'project' || root !== layout('user', { cwd }).root))
  const apply = () => {
    const { file, stats, history, current } = snapshot(scope, cwd)
    const matches = versionLookup(scope, cwd, now)
    for (const id of choice.ids) {
      verify(!historicalSkill(scope, cwd, id),
        `Historical skill version ${id} is read-only; only its current version can be paused, demoted, or resumed.`)
      verify(matches(id) && current.get(id)?.action !== choice.action)
      if (choice.action === 'resume') verify(current.has(id))
    }
    // 时间戳与审阅内容一起校验，预览无需写入临时令牌。
    const issued = write ? Number.parseInt((input.reviewToken as string).slice(0, 12), 16) : now
    verify(issued <= now && now - issued < lifetime)
    const hash = digest([format, scope, sha256(root), projectDigest(cwd), history, choice, issued])
    const reviewToken = issued.toString(16).padStart(12, '0') + hash.slice(0, 52)
    const previous = choice.ids.map((id) => current.get(id) ?? null)
    if (write) {
      assertNoPendingStoreTx(scope, { cwd })
      verify(reviewToken === input.reviewToken)
      const updated = [...history, { ...choice, at: new Date(now).toISOString() }]
      fs.mkdirSync(stats, { recursive: true })
      protectStats(stats)
      writeJsonAtomic(file, { format, scope, history: updated, hash: digest([format, scope, updated]) })
    }
    return { scope, ...choice, previous, written: write, reviewToken, expiresAt: new Date(issued + lifetime).toISOString() }
  }
  return write ? withStoreLock(scope, apply, { cwd }) : apply()
}
