import fs from 'node:fs'
import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.js'
import { INDEX_SKILL, MEMORY_SKILL, tierOf } from './export.js'
import { resolveLocale } from './locale.js'
import { assertDays } from './days.js'
import { layout, readUsage } from './store.js'
import { conflictMarker } from './text.js'
import { sha256 } from './util.js'
import { assertSkillBody, assertSkillFrontmatter, SKILL_NAME } from './validate.js'
import type { StoreLayoutPaths } from './store-lock.js'
import type { CliFlags } from './types.js'

const warnings: Record<string, [string, string]> = {
  directory: ['Skipped a linked or unreadable directory.', '已跳过链接或不可读目录。'],
  skill: ['Skipped linked, invalid or unreadable skills.', '已跳过链接、无效或不可读技能。'],
  usage: ['Skipped linked or unreadable usage history.', '已跳过链接或不可读的使用记录。'],
}
const reasons: Record<string, [string, string]> = {
  'same-name': ['same name', '同名'],
  'duplicate-description': ['duplicate description', '描述重复'],
  'shared-trigger': ['shared slash command', '触发命令重合'],
  'similar-description': ['similar descriptions', '描述相似'],
}
const actions: Record<string, [string, string]> = {
  merge: ['Compare both workflows before merging duplicate entries.', '先核对两个流程的差异，再考虑合并重复入口。'],
  'clarify-triggers': ['Separate the trigger conditions and test a prompt for each skill.', '区分触发条件，分别用示例请求验证。'],
  shorten: ['Keep triggers in the description and move details into the body.', '描述只保留触发条件，将细节移入正文。'],
  demote: ['Check capture coverage before moving this core skill to the domain tier.', '核实读取记录的覆盖范围后，考虑从 core 降级到 domain。'],
  'load-on-demand': ['Consider loading this skill on demand via the index.', '考虑通过索引按需加载该技能。'],
}

interface SkillUsage {
  reads: number
  sessions: number
  lastReadAt: string | null
}

interface AuditedSkill {
  id: string
  source: string
  name: string
  tier: string
  version: string
  descriptionChars: number
  descriptionBytes: number
  residentTokens: number
  usage: SkillUsage | null
}

interface InventoryRow {
  skill: AuditedSkill
  desc: string
  sessions: Set<string>
}

interface SkillOverlap {
  skills: string[]
  reason: string
}

interface Recommendation {
  skills: string[]
  action: string
  reason: string
}

interface BuildSkillAuditOptions {
  mode?: string
  dir?: string
  days?: number
  now?: number
}

// 逐层检查，避免链接到个人库的 .nebis 或 --dir 父目录绕过末级检查。
function directory(dir: string) {
  const root = path.parse(dir).root
  let current = root
  for (const component of dir.slice(root.length).split(path.sep)) {
    current = path.join(current, component)
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isDirectory()) throw new Error('not a plain directory')
  }
  return true
}

function description(text: string) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)![1]
  const match = /^description:[ \t]*(.*)$/m.exec(front)!
  let value = match[1].trim()
  if (/^[>|][-+]?\s*$/.test(value) || !value) {
    const rest = front.slice(match.index + match[0].length)
    const block = /^(?:\r?\n(?:[ \t]+[^\r\n]*)?)+/.exec(rest)?.[0] ?? ''
    value = block.trim().split(/\r?\n/).map((line) => line.trim()).join(value.startsWith('|') ? '\n' : ' ')
  }
  return value.replace(/^(['"])(.*)\1$/, '$2').trim()
}

function inventory(base: string, source: string, notices: Set<string>): InventoryRow[] {
  const rows: InventoryRow[] = []
  try {
    if (!directory(base)) {
      if (source === 'dir') notices.add('directory')
      return rows
    }
    for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = entry.name
      if (entry.isSymbolicLink()) notices.add('skill')
      if (!entry.isDirectory() || [INDEX_SKILL, MEMORY_SKILL].includes(name)) continue
      try {
        const file = path.join(base, name, 'SKILL.md')
        const stat = fs.lstatSync(file, { throwIfNoEntry: false })
        if (!stat) continue
        if (!SKILL_NAME.test(name) || !stat.isFile() || stat.size > 256 * 1024) throw new Error('invalid skill')
        const bytes = fs.readFileSync(file)
        assertSkillBody(bytes)
        const text = bytes.toString('utf8')
        assertSkillFrontmatter(text, { expectedName: name })
        const desc = description(text)
        if (!desc || conflictMarker(text, { skipFenced: true })) throw new Error('invalid skill')
        const tier = tierOf(text)
        const descriptionBytes = Buffer.byteLength(desc)
        const skill: AuditedSkill = { id: `${source}:${name}`, source, name, tier, version: sha256(bytes).slice(0, 12),
          descriptionChars: [...desc].length, descriptionBytes, residentTokens: tier === 'core' ? Math.ceil(descriptionBytes / 4) : 0,
          usage: source === 'dir' ? null : { reads: 0, sessions: 0, lastReadAt: null } }
        rows.push({ skill, desc: desc.toLowerCase().replace(/\s+/g, ' '), sessions: new Set<string>() })
      } catch { notices.add('skill') }
    }
  } catch { notices.add('directory') }
  return rows
}

function observe(rows: InventoryRow[], scope: string, cwd: string, paths: StoreLayoutPaths, start: number, now: number, notices: Set<string>) {
  const names = new Map<string, InventoryRow>(rows.map((row) => [row.skill.name, row]))
  const project = sha256(path.dirname(paths.root)).slice(0, 24)
  try {
    if (!directory(paths.root)) return
    const stat = fs.lstatSync(paths.usage, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile()) throw new Error('invalid usage')
    for (const row of readUsage(scope, { cwd, onError: () => notices.add('usage') })) {
      if (row?.kind !== 'skill' || row.scope !== scope || !names.has(row.name)) continue
      if (scope === 'project' && row.projectHash != null && row.projectHash !== project) continue
      const { skill, sessions } = names.get(row.name)!
      if (row.version != null && row.version !== skill.version) continue
      const ts = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN
      if (!(ts <= now)) continue
      const date = new Date(ts).toISOString()
      const usage = skill.usage!
      if (!usage.lastReadAt || date > usage.lastReadAt) usage.lastReadAt = date
      if (ts < start) continue
      usage.reads++
      if (typeof row.session === 'string' && row.session.trim() && !/^(?:unknown$|anon-)/.test(row.session)) {
        sessions.add(JSON.stringify([row.projectHash, row.session.trim()]))
        usage.sessions = sessions.size
      }
    }
  } catch { notices.add('usage') }
}

function overlapsFor(rows: InventoryRow[]): SkillOverlap[] {
  const overlaps: SkillOverlap[] = []
  const previous: Array<{ skill: AuditedSkill; desc: string; triggers: Set<string>; words: Set<string> }> = []
  for (const { skill, desc } of rows) {
    const triggers = new Set(desc.match(/(?<![\w/])\/[a-z][\w-]*\b/g) ?? [])
    const words = new Set(desc.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [])
    for (const match of desc.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1])
    for (const other of previous) {
      let reason: string | undefined
      if (skill.name === other.skill.name) reason = 'same-name'
      else if (desc === other.desc) reason = 'duplicate-description'
      else if ([...triggers].some((trigger) => other.triggers.has(trigger))) reason = 'shared-trigger'
      else {
        let shared = 0
        for (const word of words) if (other.words.has(word)) shared++
        if (shared >= 3 && shared / (words.size + other.words.size - shared) >= 0.6) reason = 'similar-description'
      }
      if (reason) overlaps.push({ skills: [other.skill.id, skill.id], reason })
    }
    previous.push({ skill, desc, triggers, words })
  }
  return overlaps
}

export function buildSkillAudit(scope: string, cwd: string, { mode = 'audit', dir, days = 30, now = Date.now() }: BuildSkillAuditOptions = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const paths = layout(scope, { cwd })
  const notices = new Set<string>()
  const rows = inventory(paths.skills, scope, notices)
  if (rows.length) observe(rows, scope, cwd, paths, start, now, notices)
  if (dir && path.resolve(cwd, dir) !== paths.skills) rows.push(...inventory(path.resolve(cwd, dir), 'dir', notices))
  const skills = rows.map((row) => row.skill)
  const overlaps = overlapsFor(rows)
  const recommendations: Recommendation[] = overlaps.map(({ skills, reason }) => ({ skills, action: reason === 'duplicate-description' ? 'merge' : 'clarify-triggers', reason }))
  for (const skill of skills) {
    const long = skill.descriptionChars > 200
    const stale = skill.usage?.lastReadAt && !skill.usage.reads && !notices.has('usage')
    const add = (action: string, reason: string) => recommendations.push({ skills: [skill.id], action, reason })
    if (long) add('shorten', 'long-description')
    if (skill.tier !== 'core') continue
    if (stale) add('demote', 'outside-window')
    if (long || stale) add('load-on-demand', long ? 'long-description' : 'outside-window')
  }
  const summary = { total: skills.length, residentTokens: skills.reduce((sum, skill) => sum + skill.residentTokens, 0),
    overlaps: overlaps.length, recommendations: recommendations.length }
  const note = 'Read-only candidates. Core description cost estimates one token per four UTF-8 bytes, rounded up per skill. Missing reads do not establish disuse.'
  return { scope, mode, window, summary, skills, overlaps, recommendations, warnings: [...notices].map((key) => warnings[key][0]), note }
}

export function cmdSkillAudit(flags: CliFlags, args: string[], cwd: string) {
  const [mode] = args
  const zh = resolveLocale(flags.locale) === 'zh'
  const labels: Record<string, string> = { audit: '技能审计', overlap: '触发冲突', optimize: '优化建议' }
  if (args.length !== 1 || !Object.hasOwn(labels, mode) || flags.apply || flags.write || flags.rollback || flags.file !== undefined ||
      (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) ||
      (flags.dir !== undefined && (typeof flags.dir !== 'string' || !flags.dir.trim()))) {
    die(zh ? '只读技能审计支持 audit、overlap 或 optimize，作用域为 project 或 user，可指定 --dir 目录。' : 'Use skills audit, overlap or optimize with --scope project|user and optional --dir. Read-only.', 2)
  }
  const days = Number(flags.days ?? 30)
  assertDays(days, 'skills')
  // 通用默认作用域会在未初始化项目中回退到用户库。审计用户库必须显式选择。
  const scope = resolvedScope({ scope: flags.scope ?? 'project' }, cwd)
  const report = buildSkillAudit(scope, cwd, { mode, dir: flags.dir, days })
  const { total, residentTokens } = report.summary
  const lines = [zh ? `${labels[mode]}（${scope}，近 ${days} 天）共 ${total} 项，常驻约 ${residentTokens} token` :
    `Skills ${mode} (${scope}, last ${days}d) · ${total} skills · ~${residentTokens} resident tokens`]
  if (mode === 'audit') for (const s of report.skills) {
    const usage = s.usage ? (zh ? `读取 ${s.usage.reads} 次，${s.usage.sessions} 个会话，最近 ${s.usage.lastReadAt ?? '未知'}` :
      `${s.usage.reads} reads, ${s.usage.sessions} sessions, last ${s.usage.lastReadAt ?? 'unknown'}`) : (zh ? '无关联记录' : 'usage unavailable')
    lines.push(`${s.id}  ${s.tier}  ${s.descriptionChars} ${zh ? '字符' : 'chars'}  ~${s.residentTokens} token  ${usage}`)
  }
  if (mode !== 'optimize') for (const o of report.overlaps) lines.push(`${o.skills.join(' / ')}  ${reasons[o.reason][Number(zh)]}`)
  if (mode !== 'overlap') for (const r of report.recommendations) lines.push(`${r.skills.join(' / ')}  ${actions[r.action][Number(zh)]}`)
  for (const warning of report.warnings) lines.push(zh ? Object.values(warnings).find(([en]) => en === warning)![1] : warning)
  lines.push(zh ? '仅供人工复核。常驻成本只计算 core 描述，每 4 个 UTF-8 字节估算 1 token，逐项向上取整。缺少读取记录不能证明技能未使用。' : report.note)
  out(report, flags.json, lines.join('\n'))
}
