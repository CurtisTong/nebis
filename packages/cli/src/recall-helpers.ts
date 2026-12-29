import fs from 'node:fs'
import path from 'node:path'
import { DEFAULTS } from './risk.js'
import { oneLine } from './util.js'
import { normalizeApplicability, type Applicability } from './recall-hybrid.js'
import type { CliFlags } from './types.js'

/** The config keys this module reads. All are optional so `{}` and `ResolvedConfig` both fit. */
export interface RecallConfig extends Record<string, unknown> {
  __teamState?: unknown
  teamMode?: boolean
  TEAM_DIR?: string | null
  KNOWLEDGE_EXPIRY_WINDOW_DAYS?: number
  RECALL_TASK_TYPE?: string
  RECALL_TASK_BUDGETS?: Record<string, RecallTaskBudget>
  RECALL_SOURCES?: string[]
  RECALL_SEMANTIC_GROUPS?: string[][]
  RECALL_STACK_TAGS?: string[]
  RECALL_MANDATORY_STRICT?: boolean
  RECALL_MANDATORY_MAX_ITEMS?: number
  RECALL_MANDATORY_MAX_BYTES?: number
  RECALL_MANDATORY_MAX_TOKENS?: number
  RECALL_LIMIT?: number
  RECALL_MAX_BYTES?: number
  RECALL_MAX_TOKENS?: number
  RECALL_SESSION_BYTES?: number
  RECALL_MIN_SCORE?: number
}

export interface RecallTaskBudget {
  limit?: number
  maxBytes?: number
  maxTokens?: number
}

export interface MandatoryBudgetConfig {
  mandatoryMaxItems?: unknown
  mandatoryMaxBytes?: unknown
  mandatoryMaxTokens?: unknown
  RECALL_MANDATORY_MAX_ITEMS?: unknown
  RECALL_MANDATORY_MAX_BYTES?: unknown
  RECALL_MANDATORY_MAX_TOKENS?: unknown
  [key: string]: unknown
}

export interface MandatoryBudgetCheck {
  count: number
  bytes: number
  estimatedTokens: number
  maxItems: number
  maxBytes: number
  maxTokens: number
  exceeded: string[]
}

export interface MandatoryLimits {
  mandatoryMaxItems: number
  mandatoryMaxBytes: number
  mandatoryMaxTokens: number
}

export interface RecallPolicy {
  taskType: string
  source: string
  limit: number
  maxBytes: number
  maxTokens: number
  minScore: number
  sessionBytes: number
  usedSessionBytes: number
  remainingSessionBytes: number
  tokenEstimate: string
  placement: string
  policyHash?: string
  sources?: string[]
  semanticGroups?: number
}

export const estimate = (bytes: number): number => Math.ceil(bytes / 4)

export function promotedMemory(entry: { project?: unknown; promotedFrom?: unknown }): boolean {
  if (entry.project != null || !Array.isArray(entry.promotedFrom)) return false
  if (!entry.promotedFrom.every((root: unknown): root is string => typeof root === 'string' && root.trim() !== '')) return false
  return new Set((entry.promotedFrom as string[]).map((root) => path.resolve(root.trim()))).size >= 2
}

export function frontmatterList(front: string, key: string): string[] {
  const inline = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(front)
  if (!inline) return []
  const raw = inline[1].trim()
  if (raw.startsWith('[') && raw.endsWith(']')) {
    return raw.slice(1, -1).split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  }
  if (raw !== '') return raw.split(/[,\s]+/).map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  const lines = front.split(/\r?\n/)
  const start = lines.findIndex((line) => new RegExp(`^${key}:\\s*$`).test(line.trim()))
  if (start < 0) return []
  const items: string[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const item = /^\s*-\s*(.+?)\s*$/.exec(lines[i])
    if (!item) break
    items.push(item[1].replace(/^['"]|['"]$/g, ''))
  }
  return items
}

export function stackValues(values: Iterable<unknown>): string[] {
  const stacks = new Set<string>()
  for (const raw of values) {
    const value = String(raw ?? '').trim().toLowerCase()
    if (!value) continue
    if (value.startsWith('stack:')) stacks.add(value.slice('stack:'.length))
    else if (value.startsWith('stack-')) stacks.add(value.slice('stack-'.length))
  }
  return [...stacks]
}

export function declaredMemoryStacks(entry: { stack?: unknown; [key: string]: unknown } | null | undefined, tags: Iterable<unknown>): string[] {
  const stacks = new Set(stackValues(tags))
  if (Array.isArray(entry?.stack)) {
    for (const item of entry.stack) if (typeof item === 'string' && item.trim()) stacks.add(item.trim().toLowerCase())
  }
  return [...stacks]
}

export function declaredSkillStacks(body: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(body ?? ''))?.[1] ?? ''
  if (!front) return []
  const stacks = new Set(frontmatterList(front, 'stack').map((item) => item.trim().toLowerCase()).filter(Boolean))
  for (const value of stackValues(frontmatterList(front, 'tags'))) stacks.add(value)
  return [...stacks]
}

export function declaredSkillAliases(body: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(body ?? ''))?.[1] ?? ''
  if (!front) return []
  return [...new Set([...frontmatterList(front, 'aliases'), ...frontmatterList(front, 'keywords')])]
    .map((item) => oneLine(item).trim())
    .filter((item) => item.length >= 2)
    .slice(0, 12)
}

export function declaredSkillApplicability(body: string): Applicability {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)
  if (!match) return normalizeApplicability({})
  const front = match[1]
  return normalizeApplicability({
    paths: frontmatterList(front, 'paths'),
    taskTypes: frontmatterList(front, 'taskTypes'),
    os: frontmatterList(front, 'os'),
    languages: frontmatterList(front, 'languages'),
  })
}

export function declaredSkillConfidence(body: string): number | string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)
  if (!match) return undefined
  const m = /^confidence:\s*(.+?)\s*$/m.exec(match[1])
  if (!m) return undefined
  const raw = m[1].replace(/^['"]|['"]$/g, '').trim()
  const num = Number(raw)
  return Number.isFinite(num) ? num : raw
}

export function stackAllowed(activeStacks: ReadonlySet<string>, declared: readonly string[]): boolean {
  if (!activeStacks.size || !declared.length) return true
  return declared.some((stack) => activeStacks.has(stack))
}

// 外部目录中的链接不能把授权范围扩展到其他项目或个人技能。
export function withinSkillSource(root: string | null | undefined, file: string): boolean {
  try {
    const relative = path.relative(path.join(fs.realpathSync(root as string), 'skills'), fs.realpathSync(file))
    return !path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`)
  } catch {
    return false
  }
}

export function classifyTask(text: string): string {
  if (/修复|修正|排查|报错|故障|缺陷|崩溃|\b(?:bug|fix|bugfix|debug|regression|crash)\b/i.test(text)) return 'bugfix'
  if (/跨模块|跨包|重构|架构设计|实现|开发|迁移|\b(?:refactor|implement|migrate|redesign|build)\b/i.test(text)) return 'complex-dev'
  if (text.length <= 120 && /是什么|什么是|什么意思|解释|为什么|怎么|如何|[?？]$|^(?:what|why|how|explain)\b/i.test(text)) return 'simple-qa'
  return 'default'
}

export function evaluateMandatoryBudget(items: readonly { bytes?: unknown }[], budget: MandatoryBudgetConfig = {}): MandatoryBudgetCheck {
  const maxItems = intOr(budget.mandatoryMaxItems, intOr(budget.RECALL_MANDATORY_MAX_ITEMS, DEFAULTS.RECALL_MANDATORY_MAX_ITEMS))
  const maxBytes = intOr(budget.mandatoryMaxBytes, intOr(budget.RECALL_MANDATORY_MAX_BYTES, DEFAULTS.RECALL_MANDATORY_MAX_BYTES))
  const maxTokens = intOr(budget.mandatoryMaxTokens, intOr(budget.RECALL_MANDATORY_MAX_TOKENS, DEFAULTS.RECALL_MANDATORY_MAX_TOKENS))
  const bytes = items.reduce((total, item) => total + (Number(item?.bytes) || 0), 0)
  const tokens = estimate(bytes)
  const exceeded: string[] = []
  if (items.length > maxItems) exceeded.push('maxItems')
  if (bytes > maxBytes) exceeded.push('maxBytes')
  if (tokens > maxTokens) exceeded.push('maxTokens')
  return {
    count: items.length,
    bytes,
    estimatedTokens: tokens,
    maxItems,
    maxBytes,
    maxTokens,
    exceeded,
  }
}

const intOr = (value: unknown, fallback: number): number => Number.isSafeInteger(value) ? value as number : fallback

export function teamModeActive(config: RecallConfig = {}): boolean {
  const state = config?.__teamState as { teamMode?: unknown } | null | undefined
  if (state?.teamMode === true || config?.teamMode === true) return true
  return typeof config?.TEAM_DIR === 'string' && config.TEAM_DIR.trim() !== ''
}

export function mandatoryLimits(config: RecallConfig = {}): MandatoryLimits {
  // Team mode fixes mandatory caps at built-in hard limits so local config
  // cannot withhold or expand team mandatory policy skills.
  if (teamModeActive(config)) {
    return {
      mandatoryMaxItems: DEFAULTS.RECALL_MANDATORY_MAX_ITEMS,
      mandatoryMaxBytes: DEFAULTS.RECALL_MANDATORY_MAX_BYTES,
      mandatoryMaxTokens: DEFAULTS.RECALL_MANDATORY_MAX_TOKENS,
    }
  }
  const value = (key: 'RECALL_MANDATORY_MAX_ITEMS' | 'RECALL_MANDATORY_MAX_BYTES' | 'RECALL_MANDATORY_MAX_TOKENS'): number =>
    intOr(config[key], DEFAULTS[key])
  return {
    mandatoryMaxItems: value('RECALL_MANDATORY_MAX_ITEMS'),
    mandatoryMaxBytes: value('RECALL_MANDATORY_MAX_BYTES'),
    mandatoryMaxTokens: value('RECALL_MANDATORY_MAX_TOKENS'),
  }
}

export function recallPolicy(task: string, config: RecallConfig, usedSessionBytes: number, flags: CliFlags): RecallPolicy {
  const type = flags['task-type'] ?? config.RECALL_TASK_TYPE ?? 'auto'
  const taskType = type === 'auto' ? classifyTask(task) : type
  const source = flags['task-type'] !== undefined ? 'flag' : type === 'auto' ? 'auto' : 'config'
  const budget: RecallTaskBudget = { ...(DEFAULTS.RECALL_TASK_BUDGETS as Record<string, RecallTaskBudget>)[taskType], ...config.RECALL_TASK_BUDGETS?.[taskType] }
  const value = (key: 'RECALL_LIMIT' | 'RECALL_MAX_BYTES' | 'RECALL_MAX_TOKENS' | 'RECALL_MIN_SCORE' | 'RECALL_SESSION_BYTES'): number =>
    intOr(config[key], DEFAULTS[key])
  const sessionBytes = value('RECALL_SESSION_BYTES')
  const teamState = config?.__teamState as { policyHash?: unknown } | null | undefined
  const policyHash = typeof teamState?.policyHash === 'string' ? teamState.policyHash : null
  return {
    taskType, source,
    limit: Math.min(value('RECALL_LIMIT'), budget.limit ?? 50, Number(flags.limit ?? 50)),
    maxBytes: Math.min(value('RECALL_MAX_BYTES'), budget.maxBytes ?? Infinity),
    maxTokens: Math.min(value('RECALL_MAX_TOKENS'), budget.maxTokens ?? Infinity),
    minScore: value('RECALL_MIN_SCORE'), sessionBytes, usedSessionBytes,
    remainingSessionBytes: Math.max(0, sessionBytes - usedSessionBytes),
    tokenEstimate: 'ceil(utf8Bytes/4)', placement: 'additionalContext',
    ...(policyHash ? { policyHash } : {}),
  }
}
