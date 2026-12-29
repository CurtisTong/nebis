import path from 'node:path'
import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.js'
import { activeMemory, isFixture } from './lifecycle.js'
import { findProjectRoot } from './scope.js'
import { layout, listSkills, readMemory, readSkill } from './store.js'
import { teamForConfig } from './team.js'
import { oneLine } from './text.js'
import { sha256 } from './util.js'
import type { CliFlags } from './types.js'

/** A knowledge document (memory claim or skill body) scanned for conflicts. */
interface ConflictDocument {
  kind: string
  scope: string
  id: string
  text?: string
}

interface TextDocument extends ConflictDocument {
  text: string
}

interface ConflictSource {
  kind: string
  scope: string
  id: string
  line: number
}

interface SkillDocument {
  name: string
  status?: string
  text?: string
}

interface ConflictItem<T> {
  key: string
  reason: string
  sources: T[]
}

// 与 recall 一样，先处理同名覆盖，再判断正文是否适用。
function* documents(scope: string, cwd: string, warnings: string[], { home, env }: { home?: string; env?: NodeJS.ProcessEnv } = {}): Generator<TextDocument> {
  const project = findProjectRoot(cwd)
  const names = new Set<string>([INDEX_SKILL, MEMORY_SKILL])
  const claims = new Set<string>()
  const storeOpts = home ? { cwd, home } : { cwd }
  for (const level of scope === 'user' ? ['user'] : ['project', 'team', 'user', 'builtin']) {
    if (level === 'project' && !project) continue
    const team = level === 'team' ? teamForConfig(loadConfig(cwd, home, env), { cwd, home, env }) : null
    if (team?.problems.length) warnings.push('team: incomplete skill catalog')
    if (!team) {
      const rows = readMemory(level, { ...storeOpts, onError: () => warnings.push(`${level}: unreadable memory`) })
      for (const row of activeMemory(rows).reverse()) {
        if (isFixture(row) || typeof row.claim !== 'string' || typeof row.id !== 'string') continue
        if (level === 'user' && row.project && row.project !== project) continue
        const key = oneLine(row.claim).normalize('NFKC').replace(/[。.!?]+$/u, '').toLowerCase()
        if (!key || claims.has(key)) continue
        claims.add(key)
        yield { kind: 'memory', scope: level, id: row.id, text: row.claim }
      }
    }
    const skills: SkillDocument[] = team?.skills ?? listSkills(level, storeOpts).map((name) => ({ name }))
    for (const skill of skills) {
      const { name } = skill
      if (names.has(name)) continue
      names.add(name)
      if (skill.status === 'deprecated') continue
      if (!team && unusableSkill(path.join(layout(level, storeOpts).skills, name, 'SKILL.md'))) {
        warnings.push(`${level}: unusable skill`)
        continue
      }
      const text = skill.text ?? readSkill(level, name, storeOpts)?.text
      if (text) yield { kind: 'skill', scope: level, id: name, text }
    }
  }
}

const excluded = /示例|例子|例如|比如|样例|假设|历史|旧版|已废弃|已撤销|模块|子项目|前端|后端|\b(?:examples?|samples?|fixtures?|deprecated|legacy|modules?|frontend|backend)\b/i

function* statements(text: string, kind: string): Generator<{ line: number; statement: string }> {
  const lines = text.split(/\r?\n/)
  let header = kind === 'skill' && lines[0].trim() === '---'
  let fence = ''
  let skipDepth = 0
  for (const [index, raw] of lines.entries()) {
    let line = raw.trim().normalize('NFKC')
    if (header) {
      if (index && line === '---') header = false
      if (!/^description:\s*/i.test(line)) continue
      line = line.replace(/^description:\s*/i, '').replace(/^(['"])(.*)\1$/, '$2')
    }
    if (fence) {
      if (line.startsWith(fence) && /^(?:`+|~+)$/.test(line)) fence = ''
      continue
    }
    fence = line.match(/^(?:`{3,}|~{3,})/)?.[0] ?? ''
    if (fence || /^(?: {4}|\t)/.test(raw)) continue
    const depth = line.match(/^#{1,6}(?=\s)/)?.[0].length
    if (depth) {
      if (depth <= skipDepth) skipDepth = 0
      if (!skipDepth && excluded.test(line)) skipDepth = depth
      continue
    }
    if (skipDepth || excluded.test(line)) continue
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').replace(/`|\*\*/g, '').replace(/[。.!;]+$/, '').trim()
    if (line) yield { line: index + 1, statement: line }
  }
}

const sensitive = /password|passwd|secret|token|credential|api[_.-]?key|private[_.-]?key|^(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)/i
const manager = /^(?:npm|pnpm|yarn|bun)$/i

// 限定为整句声明，避免把条件分支、命令片段或不同模块的局部规则当作全局约束。
function constraint(statement: string): { key: string; value: string; negative: boolean } | undefined {
  const body = statement.replace(/^(?:本项目|当前项目|本仓库|项目|仓库|this project\b|this repo\b)\s*:?\s*/i, '')
  const action = body.match(/^(禁止|不得|不要|不允许|严禁|禁用|不能|避免|never\b|do not\b|must not\b)?\s*(?:必须|统一|默认|始终|仅|只|强制|must\b|always\b)*\s*(使用|采用|用|启用|use\b|uses\b|enable\b)?\s*/i)!
  const negative = Boolean(action[1])
  const target = body.slice(action[0].length)
  const jdk = target.match(/^(?:jdk|java)(?:\s*版本|\s+version)?\s*(?:为|是|[:=-])?\s*v?(\d{1,2})(?:\.0)?$/i)
  if (jdk) return { key: 'jdk', value: jdk[1], negative }
  const pkg = target.match(/^(?:包管理器|package[ _-]?manager)\s*(?:为|是|使用|采用|[:=])?\s*(npm|pnpm|yarn|bun)$/i)
  if (pkg || ((action[2] || negative) && manager.test(target))) {
    return { key: 'package-manager', value: (pkg?.[1] ?? target).toLowerCase(), negative }
  }
  const pair = target.match(/^([a-z][\w.-]{0,47})\s*=\s*([\w.-]{1,64})$/i)
  if (pair && !sensitive.test(pair[1])) return { key: `config:${pair[1]}`, value: pair[2], negative }
  if ((action[2] || negative) && /^[a-z\p{Script=Han}][\w.\p{Script=Han}-]{0,31}$/iu.test(target) && !sensitive.test(target)) {
    // 自定义名称可能是私有系统名称，报告只显示常见工具名或稳定摘要。
    const tool = target.toLowerCase()
    const label = /^(?:docker|git|maven|gradle|eslint|prettier|typescript|javascript|python|java|redis|mysql|中文|英文)$/.test(tool)
      ? tool : sha256(tool).slice(0, 12)
    return { key: `use:${label}`, value: 'use', negative }
  }
}

// 报告对标识脱敏，召回在内存中用原始来源判断，以免遮蔽其他库的同名条目。
export function detectConflicts(documents: Iterable<TextDocument>): ConflictItem<ConflictSource>[] {
  return findConflicts(documents, ({ kind, scope, id }, line) => {
    const safeId = /^[a-z0-9][\w-]{0,63}$/i.test(id) && !sensitive.test(id) ? id : `redacted-${sha256(id).slice(0, 12)}`
    return { kind, scope, id: safeId, line }
  })
}

export function conflictFilter(documents: Iterable<TextDocument>) {
  const key = ({ kind, scope, id }: ConflictDocument) => `${scope}:${kind}:${id}`
  const blocked = new Set(findConflicts(documents, key).flatMap((item) => item.sources))
  return (hit: ConflictDocument) => blocked.has(key(hit))
}

function findConflicts<T>(documents: Iterable<TextDocument>, sourceOf: (doc: TextDocument, line: number) => T): ConflictItem<T>[] {
  const groups = new Map<string, Map<string, { required: T[]; forbidden: T[] }>>()
  for (const doc of documents) {
    for (const { line, statement } of statements(doc.text, doc.kind)) {
      const rule = constraint(statement)
      if (!rule) continue
      if (!groups.has(rule.key)) groups.set(rule.key, new Map())
      const values = groups.get(rule.key)!
      if (!values.has(rule.value)) values.set(rule.value, { required: [], forbidden: [] })
      const bucket = values.get(rule.value)!
      const sources = rule.negative ? bucket.forbidden : bucket.required
      sources.push(sourceOf(doc, line))
    }
  }
  const items: ConflictItem<T>[] = []
  for (const [key, values] of groups) {
    const required = [...values.values()].filter((v) => v.required.length)
    if (required.length > 1) items.push({ key, reason: 'different-values', sources: required.flatMap((v) => v.required) })
    for (const { required: yes, forbidden: no } of required) {
      if (no.length) items.push({ key, reason: 'opposite-requirements', sources: [...yes, ...no] })
    }
  }
  return items
}

export function buildConflicts(scope: string, cwd: string, opts: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const warnings: string[] = []
  const items = detectConflicts(documents(scope, cwd, warnings, opts))
  return { scope, total: items.length, items, warnings, note: 'Candidates for manual review only. No knowledge was changed or deleted.' }
}

/** Pure data summary reused by `nebis ui`; conflicts are already redacted. */
export function conflictsSummary(scope: string, cwd: string, opts: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const report = buildConflicts(scope, cwd, opts)
  return {
    scope: report.scope,
    total: report.total,
    count: report.total,
    items: report.items.map(({ key, reason, sources }) => ({
      key,
      reason,
      summary: `${key}: ${reason}`,
      sources: sources.map(({ scope: sourceScope, kind, id, line }) => ({ scope: sourceScope, kind, id, line })),
      command: 'nebis conflicts',
    })),
    warnings: report.warnings,
    note: report.note,
  }
}

export function cmdConflicts(flags: CliFlags, args: string[], cwd: string) {
  if (args.length || Object.entries(flags).some(([key, value]) => value !== false && !['scope', 'json'].includes(key))) {
    die('conflicts is read-only and accepts only --scope and --json', 2)
  }
  const report = buildConflicts(resolvedScope(flags, cwd), cwd)
  const lines = [`Conflict candidates (${report.scope}) · ${report.total}`]
  for (const { key, reason, sources } of report.items) {
    lines.push(`${key}  ${reason}`, ...sources.map((s) => `  [${s.scope}/${s.kind}] ${s.id}:${s.line}`))
  }
  lines.push(...report.warnings.map((warning) => `! ${warning}`), report.note)
  out(report, flags.json, lines.join('\n'))
}
