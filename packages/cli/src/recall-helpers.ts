import fs from 'node:fs'
import path from 'node:path'
import { DEFAULTS } from './risk.js'
import { oneLine } from './util.js'
import { normalizeApplicability } from './recall-hybrid.js'

export const estimate = (bytes: any) => Math.ceil(bytes / 4)

export function promotedMemory(entry: any) {
  if (entry.project != null || !Array.isArray(entry.promotedFrom)) return false
  if (!entry.promotedFrom.every((root: any) => typeof root === 'string' && root.trim())) return false
  return new Set(entry.promotedFrom.map((root: any) => path.resolve(root.trim()))).size >= 2
}

export function frontmatterList(front: any, key: any) {
  const inline = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(front)
  if (!inline) return []
  const raw = inline[1].trim()
  if (raw.startsWith('[') && raw.endsWith(']')) {
    return raw.slice(1, -1).split(',').map((item: any) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  }
  if (raw !== '') return raw.split(/[,\s]+/).map((item: any) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  const lines = front.split(/\r?\n/)
  const start = lines.findIndex((line: any) => new RegExp(`^${key}:\\s*$`).test(line.trim()))
  if (start < 0) return []
  const items: any[] = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const item = /^\s*-\s*(.+?)\s*$/.exec(lines[i])
    if (!item) break
    items.push(item[1].replace(/^['"]|['"]$/g, ''))
  }
  return items
}

export function stackValues(values: any) {
  const stacks = new Set()
  for (const raw of values) {
    const value = String(raw ?? '').trim().toLowerCase()
    if (!value) continue
    if (value.startsWith('stack:')) stacks.add(value.slice('stack:'.length))
    else if (value.startsWith('stack-')) stacks.add(value.slice('stack-'.length))
  }
  return [...stacks]
}

export function declaredMemoryStacks(entry: any, tags: any) {
  const stacks = new Set(stackValues(tags))
  if (Array.isArray(entry?.stack)) {
    for (const item of entry.stack) if (typeof item === 'string' && item.trim()) stacks.add(item.trim().toLowerCase())
  }
  return [...stacks]
}

export function declaredSkillStacks(body: any) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(body ?? ''))?.[1] ?? ''
  if (!front) return []
  const stacks = new Set(frontmatterList(front, 'stack').map((item: any) => item.trim().toLowerCase()).filter(Boolean))
  for (const value of stackValues(frontmatterList(front, 'tags'))) stacks.add(value)
  return [...stacks]
}

export function declaredSkillAliases(body: any) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(body ?? ''))?.[1] ?? ''
  if (!front) return []
  return [...new Set([...frontmatterList(front, 'aliases'), ...frontmatterList(front, 'keywords')])]
    .map((item: any) => oneLine(item).trim())
    .filter((item: any) => item.length >= 2)
    .slice(0, 12)
}

export function declaredSkillApplicability(body: any) {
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

export function declaredSkillConfidence(body: any) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)
  if (!match) return undefined
  const m = /^confidence:\s*(.+?)\s*$/m.exec(match[1])
  if (!m) return undefined
  const raw = m[1].replace(/^['"]|['"]$/g, '').trim()
  const num = Number(raw)
  return Number.isFinite(num) ? num : raw
}

export function stackAllowed(activeStacks: any, declared: any) {
  if (!activeStacks.size || !declared.length) return true
  return declared.some((stack: any) => activeStacks.has(stack))
}

// 外部目录中的链接不能把授权范围扩展到其他项目或个人技能。
export function withinSkillSource(root: any, file: any) {
  try {
    const relative = path.relative(path.join(fs.realpathSync(root), 'skills'), fs.realpathSync(file))
    return !path.isAbsolute(relative) && !relative.startsWith(`..${path.sep}`)
  } catch {
    return false
  }
}

export function classifyTask(text: any) {
  if (/修复|修正|排查|报错|故障|缺陷|崩溃|\b(?:bug|fix|bugfix|debug|regression|crash)\b/i.test(text)) return 'bugfix'
  if (/跨模块|跨包|重构|架构设计|实现|开发|迁移|\b(?:refactor|implement|migrate|redesign|build)\b/i.test(text)) return 'complex-dev'
  if (text.length <= 120 && /是什么|什么是|什么意思|解释|为什么|怎么|如何|[?？]$|^(?:what|why|how|explain)\b/i.test(text)) return 'simple-qa'
  return 'default'
}

export function evaluateMandatoryBudget(items: any, budget: any = {}): any {
  const maxItems = Number.isSafeInteger(budget.mandatoryMaxItems)
    ? budget.mandatoryMaxItems
    : Number.isSafeInteger(budget.RECALL_MANDATORY_MAX_ITEMS)
      ? budget.RECALL_MANDATORY_MAX_ITEMS
      : DEFAULTS.RECALL_MANDATORY_MAX_ITEMS
  const maxBytes = Number.isSafeInteger(budget.mandatoryMaxBytes)
    ? budget.mandatoryMaxBytes
    : Number.isSafeInteger(budget.RECALL_MANDATORY_MAX_BYTES)
      ? budget.RECALL_MANDATORY_MAX_BYTES
      : DEFAULTS.RECALL_MANDATORY_MAX_BYTES
  const maxTokens = Number.isSafeInteger(budget.mandatoryMaxTokens)
    ? budget.mandatoryMaxTokens
    : Number.isSafeInteger(budget.RECALL_MANDATORY_MAX_TOKENS)
      ? budget.RECALL_MANDATORY_MAX_TOKENS
      : DEFAULTS.RECALL_MANDATORY_MAX_TOKENS
  const bytes = items.reduce((total: any, item: any) => total + (Number(item?.bytes) || 0), 0)
  const tokens = estimate(bytes)
  const exceeded: any[] = []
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

export function teamModeActive(config: any = {}): boolean {
  const state = config?.__teamState
  if (state?.teamMode === true || config?.teamMode === true) return true
  return typeof config?.TEAM_DIR === 'string' && config.TEAM_DIR.trim() !== ''
}

export function mandatoryLimits(config: any = {}): any {
  // Team mode fixes mandatory caps at built-in hard limits so local config
  // cannot withhold or expand team mandatory policy skills.
  if (teamModeActive(config)) {
    return {
      mandatoryMaxItems: DEFAULTS.RECALL_MANDATORY_MAX_ITEMS,
      mandatoryMaxBytes: DEFAULTS.RECALL_MANDATORY_MAX_BYTES,
      mandatoryMaxTokens: DEFAULTS.RECALL_MANDATORY_MAX_TOKENS,
    }
  }
  const value = (key: any) => Number.isSafeInteger((config as any)[key]) ? (config as any)[key] : (DEFAULTS as any)[key]
  return {
    mandatoryMaxItems: value('RECALL_MANDATORY_MAX_ITEMS'),
    mandatoryMaxBytes: value('RECALL_MANDATORY_MAX_BYTES'),
    mandatoryMaxTokens: value('RECALL_MANDATORY_MAX_TOKENS'),
  }
}

export function recallPolicy(task: any, config: any, usedSessionBytes: any, flags: any): any {
  const type = flags['task-type'] ?? config.RECALL_TASK_TYPE ?? 'auto'
  const taskType = type === 'auto' ? classifyTask(task) : type
  const source = flags['task-type'] !== undefined ? 'flag' : type === 'auto' ? 'auto' : 'config'
  const budget = { ...(DEFAULTS as any).RECALL_TASK_BUDGETS[taskType], ...config.RECALL_TASK_BUDGETS?.[taskType] }
  const value = (key: any) => Number.isSafeInteger((config as any)[key]) ? (config as any)[key] : (DEFAULTS as any)[key]
  const sessionBytes = value('RECALL_SESSION_BYTES')
  const policyHash = typeof config?.__teamState?.policyHash === 'string' ? config.__teamState.policyHash : null
  return {
    taskType, source,
    limit: Math.min(value('RECALL_LIMIT'), budget.limit ?? 50, flags.limit ?? 50),
    maxBytes: Math.min(value('RECALL_MAX_BYTES'), budget.maxBytes ?? Infinity),
    maxTokens: Math.min(value('RECALL_MAX_TOKENS'), budget.maxTokens ?? Infinity),
    minScore: value('RECALL_MIN_SCORE'), sessionBytes, usedSessionBytes,
    remainingSessionBytes: Math.max(0, sessionBytes - usedSessionBytes),
    tokenEstimate: 'ceil(utf8Bytes/4)', placement: 'additionalContext',
    ...(policyHash ? { policyHash } : {}),
  }
}
