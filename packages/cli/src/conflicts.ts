import path from 'node:path'
import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.js'
import { activeMemory, isFixture } from './lifecycle.js'
import { textSimilarity } from './recall-hybrid.js'
import { findProjectRoot } from './scope.js'
import { layout, listSkills, memoryHash, readMemory, readSkill } from './store.js'
import { teamForConfig } from './team.js'
import { oneLine } from './text.js'
import { sha256 } from './util.js'
import type { CliFlags } from './types.js'

/** Deterministic precedence used to pick a winner between scopes. */
export const SCOPE_PRECEDENCE = {
  'team:mandatory': 5,
  project: 4,
  team: 3,
  user: 2,
  builtin: 1,
} as const

/** How a conflict is classified for structured governance suggestions. */
export type ConflictKind =
  | 'team-mandatory-override'
  | 'cross-scope-contradiction'
  | 'same-scope-contradiction'
  | 'cross-scope-shadow'

/** One documented side of a conflict. */
export interface ConflictSource {
  kind: string
  scope: string
  id: string
  line: number
}

/** Deterministic resolution guidance for one conflict. */
export interface ConflictResolution {
  winner: ConflictSource | null
  overridable: boolean
  rationale: string
  suggestedCommands: string[]
}

/** A conflict row as emitted by `conflicts --json`. */
export interface ConflictReportItem {
  key: string
  reason: string
  sources: ConflictSource[]
  conflictKind: ConflictKind
  scopes: string[]
  resolution: ConflictResolution
}

/** A knowledge document (memory claim or skill body) scanned for conflicts. */
interface ConflictDocument {
  kind: string
  scope: string
  id: string
  text?: string
  mandatory?: boolean
  knowledgeId?: string
}

interface TextDocument extends ConflictDocument {
  text: string
}

interface SkillDocument {
  name: string
  status?: string
  text?: string
  hash?: string
  mandatory?: boolean
  kind?: string
}

interface ConflictItem<T> {
  key: string
  reason: string
  sources: T[]
}

interface ScannedDocuments {
  legacy: TextDocument[]
  all: TextDocument[]
}

const sourceKey = (source: Pick<ConflictSource, 'kind' | 'scope' | 'id'>) => `${source.scope}:${source.kind}:${source.id}`
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)
const claimKey = (text: string) => oneLine(text).normalize('NFKC').replace(/[。.!?]+$/u, '').toLowerCase()

function precedenceOf(scope: string): number {
  return (SCOPE_PRECEDENCE as Record<string, number | undefined>)[scope] ?? 0
}

// 与 recall 一样，先处理同名覆盖，再判断正文是否适用。一次扫描同时保留
// “去重后的旧冲突输入”和“完整文档视图”，这样旧冲突结论不变，同时能发现
// 跨作用域遮蔽与团队强制策略覆盖。
function scanDocuments(
  scope: string,
  cwd: string,
  warnings: string[],
  { home, env }: { home?: string; env?: NodeJS.ProcessEnv } = {},
): ScannedDocuments {
  const project = findProjectRoot(cwd)
  const names = new Set<string>([INDEX_SKILL, MEMORY_SKILL])
  const claims = new Set<string>()
  const storeOpts = home ? { cwd, home } : { cwd }
  const legacy: TextDocument[] = []
  const all: TextDocument[] = []
  for (const level of scope === 'user' ? ['user'] : ['project', 'team', 'user', 'builtin']) {
    if (level === 'project' && !project) continue
    const team = level === 'team' ? teamForConfig(loadConfig(cwd, home, env), { cwd, home, env }) : null
    if (team?.problems.length) warnings.push('team: incomplete skill catalog')
    if (!team) {
      const rows = readMemory(level, { ...storeOpts, onError: () => warnings.push(`${level}: unreadable memory`) })
      for (const row of activeMemory(rows).reverse()) {
        if (isFixture(row) || typeof row.claim !== 'string' || typeof row.id !== 'string') continue
        if (level === 'user' && row.project && row.project !== project) continue
        const key = claimKey(row.claim)
        if (!key) continue
        const doc: TextDocument = {
          kind: 'memory',
          scope: level,
          id: row.id,
          text: row.claim,
          knowledgeId: `memory:${row.id}@${memoryHash(row)}`,
        }
        all.push(doc)
        if (claims.has(key)) continue
        claims.add(key)
        legacy.push(doc)
      }
    }
    const teamMandatory = new Set(level === 'team' && team && Array.isArray(team.mandatory) ? team.mandatory : [])
    const skills: SkillDocument[] = ((team?.skills ?? listSkills(level, storeOpts).map((name) => ({ name }))) as SkillDocument[])
    for (const skill of skills) {
      const { name } = skill
      const unseen = !names.has(name)
      if (unseen) names.add(name)
      if (skill.status === 'deprecated') continue
      let stored: ReturnType<typeof readSkill> = null
      if (!team) {
        const file = path.join(layout(level, storeOpts).skills, name, 'SKILL.md')
        if (unusableSkill(file)) {
          if (unseen) warnings.push(`${level}: unusable skill`)
          continue
        }
        stored = readSkill(level, name, storeOpts)
      }
      const text = skill.text ?? stored?.text
      if (!text) continue
      const mandatory = level === 'team' && (skill.mandatory === true || skill.kind === 'policy' || teamMandatory.has(name))
      const effectiveScope = mandatory ? 'team:mandatory' : level
      const hash = typeof skill.hash === 'string' ? skill.hash : stored?.hash
      const doc: TextDocument = {
        kind: 'skill',
        scope: effectiveScope,
        id: name,
        text,
        ...(mandatory ? { mandatory: true } : {}),
        ...(typeof hash === 'string' && hash ? { knowledgeId: `skill:${name}@${hash.slice(0, 12)}` } : {}),
      }
      all.push(doc)
      if (!unseen) continue
      legacy.push(doc)
    }
  }
  return { legacy, all }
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
function safeSource(doc: TextDocument, line: number): ConflictSource {
  const safeId = /^[a-z0-9][\w-]{0,63}$/i.test(doc.id) && !sensitive.test(doc.id)
    ? doc.id
    : `redacted-${sha256(doc.id).slice(0, 12)}`
  return { kind: doc.kind, scope: doc.scope, id: safeId, line }
}

export function detectConflicts(documents: Iterable<TextDocument>): ConflictReportItem[] {
  const raw = findConflicts(documents, safeSource)
  return raw.map((item) => finalizeConflict(item))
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

function uniqueSources(sources: ConflictSource[]): ConflictSource[] {
  const seen = new Set<string>()
  const out: ConflictSource[] = []
  for (const source of sources) {
    const key = `${sourceKey(source)}:${source.line}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(source)
  }
  return out
}

function orderedScopes(sources: ConflictSource[]): string[] {
  return [...new Set(sources.map((source) => source.scope))].sort(
    (a, b) => precedenceOf(b) - precedenceOf(a) || a.localeCompare(b),
  )
}

function classifyConflict(sources: ConflictSource[], override?: ConflictKind): ConflictKind {
  if (override) return override
  const scopes = orderedScopes(sources)
  if (scopes.includes('team:mandatory')) return 'team-mandatory-override'
  return scopes.length > 1 ? 'cross-scope-contradiction' : 'same-scope-contradiction'
}

function resolveConflict(sources: ConflictSource[], conflictKind: ConflictKind): ConflictResolution {
  const unique = uniqueSources(sources)
  const max = Math.max(...unique.map((source) => precedenceOf(source.scope)))
  const top = unique.filter((source) => precedenceOf(source.scope) === max)
  const topKeys = new Set(top.map((source) => sourceKey(source)))
  const topScopes = new Set(top.map((source) => source.scope))
  const winner = top.length > 0 && topKeys.size === 1 && topScopes.size === 1 ? top[0] : null
  const overridable = !unique.some((source) => source.scope === 'team:mandatory')
  let rationale: string
  if (conflictKind === 'team-mandatory-override') {
    rationale = winner
      ? `Team mandatory policy (${winner.kind}:${winner.id}) takes precedence and cannot be overridden by local or lower-precedence knowledge.`
      : 'Team mandatory policy takes precedence over local or lower-precedence knowledge and cannot be overridden.'
  } else if (conflictKind === 'cross-scope-contradiction') {
    rationale = winner
      ? `Scope precedence team:mandatory > project > team > user > builtin selects ${winner.scope} ${winner.kind}:${winner.id}.`
      : 'Cross-scope sources conflict without a single higher-precedence winner; review manually.'
  } else if (conflictKind === 'cross-scope-shadow') {
    rationale = winner
      ? `${winner.scope} ${winner.kind}:${winner.id} shadows lower-precedence duplicate or similar knowledge.`
      : 'Cross-scope duplicate or similar knowledge is shadowed by another scope; review manually.'
  } else {
    rationale = `Contradictory statements share scope ${orderedScopes(sources)[0] ?? 'unknown'}; review and revise manually.`
  }
  return { winner, overridable, rationale, suggestedCommands: [] }
}

function finalizeConflict(
  item: ConflictItem<ConflictSource>,
  options: { overrideKind?: ConflictKind } = {},
): ConflictReportItem {
  const conflictKind = classifyConflict(item.sources, options.overrideKind)
  const scopes = orderedScopes(item.sources)
  const resolution = resolveConflict(item.sources, conflictKind)
  return {
    key: item.key,
    reason: item.reason,
    sources: item.sources,
    conflictKind,
    scopes,
    resolution,
  }
}

function firstStatementLine(doc: TextDocument): number {
  for (const { line } of statements(doc.text, doc.kind)) return line
  return 1
}

function commandFor(source: ConflictSource, doc: TextDocument | undefined, action: string, reason: string): string | null {
  if (!doc?.knowledgeId || source.id.startsWith('redacted-')) return null
  if (!['project', 'user'].includes(source.scope)) return null
  if (action === 'archive' && !doc.knowledgeId.startsWith('memory:')) return null
  if (!/^(?:memory|skill):/.test(doc.knowledgeId)) return null
  return `nebis knowledge govern --scope ${source.scope} --action ${action} --id ${doc.knowledgeId} --reason "${reason}" --json`
}

function attachSuggestedCommands(
  item: ConflictReportItem,
  docs: Map<string, TextDocument>,
): ConflictReportItem {
  if (item.resolution.suggestedCommands.length > 0) return item
  const winner = item.resolution.winner
  const losers = uniqueSources(item.sources).filter((source) => {
    if (!winner) return true
    return sourceKey(source) !== sourceKey(winner)
  })
  const commands: string[] = []
  for (const source of losers) {
    const doc = docs.get(`${sourceKey(source)}:${source.line}`) ?? docs.get(sourceKey(source))
    if (!doc) continue
    // Skill-only same-scope conflicts stay read-only review (skills need a full
    // body/provenance); local memory contradictions can still emit commands.
    if (item.conflictKind === 'same-scope-contradiction' && doc.kind !== 'memory') continue
    const action = item.conflictKind === 'cross-scope-shadow' || item.conflictKind === 'team-mandatory-override'
      ? 'pause'
      : doc.kind === 'memory' ? 'archive' : 'pause'
    const reason = item.conflictKind === 'team-mandatory-override'
      ? 'team-mandatory-override'
      : item.conflictKind === 'cross-scope-shadow' ? 'shadowed-duplicate' : 'conflict-resolution'
    const command = commandFor(source, doc, action, reason)
    if (command && !commands.includes(command)) commands.push(command)
  }
  if (commands.length > 0) item.resolution.suggestedCommands = commands
  return item
}

function docsBySourceKey(docs: TextDocument[], lines?: Map<TextDocument, number>): Map<string, TextDocument> {
  const map = new Map<string, TextDocument>()
  for (const doc of docs) {
    const line = lines?.get(doc) ?? firstStatementLine(doc)
    map.set(sourceKey({ kind: doc.kind, scope: doc.scope, id: doc.id }), doc)
    const safe = safeSource(doc, line)
    map.set(`${sourceKey(safe)}:${line}`, doc)
    map.set(sourceKey(safe), doc)
  }
  return map
}

function shadowEligible(a: TextDocument, b: TextDocument): boolean {
  if (a.kind !== 'memory' || b.kind !== 'memory') return false
  if (a.scope === b.scope) return false
  const keyA = claimKey(a.text)
  const keyB = claimKey(b.text)
  if (keyA === keyB) {
    // Same memory id across scopes is a same-name shadow. Different ids with an
    // identical claim are already handled as ordinary duplicates elsewhere.
    return a.id === b.id
  }
  if (a.id === b.id) return true
  const similarity = textSimilarity(a.text, b.text)
  return similarity.shared >= 3 && (similarity.jaccard >= 0.6 || similarity.containment >= 0.85)
}

function docIdentity(doc: TextDocument): string {
  return `${doc.kind}:${doc.scope}:${doc.id}:${doc.knowledgeId ?? ''}`
}

function extraConflictItems(
  all: TextDocument[],
  legacyPairs: Set<string>,
): ConflictReportItem[] {
  const items: ConflictReportItem[] = []
  const seenPairs = new Set<string>()
  const seenKeys = new Set<string>()
  const localDocs = all.filter((doc) => doc.kind === 'memory' && ['project', 'user', 'team', 'builtin'].includes(doc.scope))
    .slice(0, 200)
  for (let i = 0; i < localDocs.length; i += 1) {
    for (let j = i + 1; j < localDocs.length; j += 1) {
      const left = localDocs[i]
      const right = localDocs[j]
      if (!shadowEligible(left, right)) continue
      const pair = pairKey(docIdentity(left), docIdentity(right))
      if (legacyPairs.has(pair) || seenPairs.has(pair)) continue
      seenPairs.add(pair)
      const higher = precedenceOf(left.scope) >= precedenceOf(right.scope)
        ? [left, right] as const
        : [right, left] as const
      const sources = higher.map((doc) => safeSource(doc, firstStatementLine(doc)))
      const key = `shadow:${sha256([claimKey(left.text), claimKey(right.text)].sort().join('\u0000')).slice(0, 12)}`
      if (seenKeys.has(key) || items.some((item) => item.key === key)) continue
      seenKeys.add(key)
      const base = { key, reason: 'shadowed-by-higher-scope', sources }
      items.push(finalizeConflict(base, { overrideKind: 'cross-scope-shadow' }))
    }
  }

  const mandatoryDocs = all.filter((doc) => doc.kind === 'skill' && doc.scope === 'team:mandatory')
  const localRules = all.filter((doc) => ['project', 'user'].includes(doc.scope))
  const mandatoryPairs = new Set<string>()
  // A local same-name skill that shadows a mandatory team policy is always an
  // override report, even when its body has no parseable constraint sentence.
  for (const mandatory of mandatoryDocs) {
    const sameName = localRules.filter((doc) => doc.kind === 'skill' && doc.id === mandatory.id)
    for (const local of sameName) {
      const pair = pairKey(docIdentity(mandatory), docIdentity(local))
      if (seenPairs.has(pair)) continue
      seenPairs.add(pair)
      mandatoryPairs.add(pair)
      const key = `mandatory-override:skill:${mandatory.id}`
      if (items.some((item) => item.key === key)) continue
      const sources = [
        safeSource(mandatory, firstStatementLine(mandatory)),
        safeSource(local, firstStatementLine(local)),
      ]
      items.push(finalizeConflict({ key, reason: 'mandatory-policy-shadow', sources }, { overrideKind: 'team-mandatory-override' }))
    }
  }
  // Contradictory constraints between a mandatory team policy and a local
  // rule that the legacy same-name/duplicate pass did not already report.
  for (const mandatory of mandatoryDocs) {
    for (const local of localRules) {
      const pair = pairKey(docIdentity(mandatory), docIdentity(local))
      if (legacyPairs.has(pair) || seenPairs.has(pair) || mandatoryPairs.has(pair)) continue
      const raw = findConflicts([mandatory, local], safeSource)
      if (raw.length === 0) continue
      seenPairs.add(pair)
      const mergedSources = raw.flatMap((item) => item.sources)
      if (mergedSources.length === 0) continue
      const key = raw[0].key
      if (items.some((item) => item.key === key && item.conflictKind === 'team-mandatory-override')) continue
      items.push(finalizeConflict(
        { key, reason: raw[0].reason, sources: uniqueSources(mergedSources) },
        { overrideKind: 'team-mandatory-override' },
      ))
    }
  }
  return items
}

export function buildConflicts(scope: string, cwd: string, opts: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const warnings: string[] = []
  const scanned = scanDocuments(scope, cwd, warnings, opts)
  const docs = new Map<string, TextDocument>()
  const legacyPairs = new Set<string>()
  const raw = findConflicts(scanned.legacy, (doc, line) => {
    const source = safeSource(doc, line)
    docs.set(`${sourceKey(source)}:${line}`, doc)
    docs.set(sourceKey(source), doc)
    return source
  })
  for (const item of raw) {
    const identities = [...new Set(item.sources.map((source) => {
      const doc = docs.get(`${sourceKey(source)}:${source.line}`) ?? docs.get(sourceKey(source))
      return doc ? docIdentity(doc) : sourceKey(source)
    }))]
    for (let i = 0; i < identities.length; i += 1) {
      for (let j = i + 1; j < identities.length; j += 1) {
        legacyPairs.add(pairKey(identities[i], identities[j]))
      }
    }
  }
  const extraDocs = docsBySourceKey(scanned.all)
  for (const [key, doc] of extraDocs) if (!docs.has(key)) docs.set(key, doc)
  const extras = extraConflictItems(scanned.all, legacyPairs)
  for (const extra of extras) {
    for (const source of extra.sources) {
      const doc = extraDocs.get(`${sourceKey(source)}:${source.line}`) ?? extraDocs.get(sourceKey(source))
      if (doc) {
        docs.set(`${sourceKey(source)}:${source.line}`, doc)
        docs.set(sourceKey(source), doc)
      }
    }
  }
  const items = [
    ...raw.map((item) => attachSuggestedCommands(finalizeConflict(item), docs)),
    ...extras.map((item) => attachSuggestedCommands(item, docs)),
  ]
  return { scope, total: items.length, items, warnings, note: 'Candidates for manual review only. No knowledge was changed or deleted.' }
}

/** Pure data summary reused by `nebis ui`; conflicts are already redacted. */
export function conflictsSummary(scope: string, cwd: string, opts: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const report = buildConflicts(scope, cwd, opts)
  return {
    scope: report.scope,
    total: report.total,
    count: report.total,
    items: report.items.map(({ key, reason, sources, conflictKind, scopes, resolution }) => ({
      key,
      reason,
      summary: `${key}: ${reason}`,
      sources: sources.map(({ scope: sourceScope, kind, id, line }) => ({ scope: sourceScope, kind, id, line })),
      conflictKind,
      scopes,
      resolution,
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
