import fs from 'node:fs'
import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.js'
import { versionedId } from './exposure-key.js'
import { isFixture, lifecycleOf } from './lifecycle.js'
import { resolveLocale } from './locale.js'
import { assertDays } from './days.js'
import { discoverProjectRoot } from './scope.js'
import { layout, memoryHash, readMemory, readUsage } from './store.js'
import { sha256Bytes } from './util.js'
import { SKILL_NAME } from './validate.js'

const object = (value: any) => value && typeof value === 'object' && !Array.isArray(value)
const invalid = (): never => { throw new Error('Invalid stale baseline or unsafe project path') }

// 逐级检查，拒绝符号链接（包括断链）、特殊文件和越界路径。缺失文件单独报告。
function localFile(root: any, name: any) {
  const relative = path.relative(root, name)
  if (!relative || relative.split(path.sep).includes('..') || path.isAbsolute(relative)) invalid()
  let file = root
  for (const part of relative.split(path.sep)) {
    file = path.join(file, part)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return null
    if (file === name) {
      if (!stat.isFile()) invalid()
      return { bytes: fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW } as any), mtime: stat.mtimeMs }
    }
    if (!stat.isDirectory()) invalid()
  }
}

function baselines(cwd: any, file: any) {
  const items = new Map()
  if (file === undefined) return items
  const root = discoverProjectRoot(cwd)
  function json(name: any) {
    const data = localFile(root, name)
    if (!data) invalid()
    return JSON.parse(data!.bytes.toString('utf8'))
  }
  const input = json(path.resolve(fs.realpathSync(cwd), file))
  if (!Array.isArray(input?.items)) invalid()
  let manifest: any
  for (const item of input.items) {
    if (!object(item) || typeof item.knowledgeId !== 'string' || !versionedId.test(item.knowledgeId) || items.has(item.knowledgeId)) invalid()
    const { dependencies = {}, files = {} } = item
    if (!object(dependencies) || !object(files) || !(Object.keys(dependencies).length + Object.keys(files).length)) invalid()
    const reasons = new Set()
    for (const [name, expected] of Object.entries(dependencies)) {
      if (!name || typeof expected !== 'string' || !expected.trim()) invalid()
      manifest ??= json(path.join(root, 'package.json'))
      if (!object(manifest)) invalid()
      const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
      const versions = sections.flatMap((key: any) => object(manifest[key]) && Object.hasOwn(manifest[key], name) ? [manifest[key][name]] : [])
      if (!versions.length) reasons.add('dependency-missing')
      else if (!versions.includes(expected)) reasons.add('dependency-changed')
    }
    for (const [name, expected] of Object.entries(files)) {
      if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..') || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) invalid()
      const current = localFile(root, path.resolve(root, name))
      if (!current) reasons.add('file-missing')
      else if (sha256Bytes(current.bytes) !== expected) reasons.add('file-changed')
    }
    items.set(item.knowledgeId, [...reasons])
  }
  return items
}

export function buildStale(scope: any, cwd: any, { days = 30, now = Date.now(), file }: any = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  const bases = baselines(cwd, file)
  const reads = new Map()
  let complete = true
  for (const row of readUsage(scope, { cwd, onError: () => { complete = false } })) {
    if (row?.scope !== scope || isFixture(row)) continue
    const id = `${row.kind}:${row.name}@${row.version}`
    const ts = Date.parse(row.ts)
    if (versionedId.test(id) && ts <= now && ts > (reads.get(id) ?? -Infinity)) reads.set(id, ts)
  }
  if (!complete) warnings.add('Incomplete usage history. Inactivity check skipped.')
  const items: any[] = []
  let checked = 0
  function check(knowledgeId: any, created: any, expired: any) {
    if (!versionedId.test(knowledgeId)) return
    checked++
    const reasons = bases.get(knowledgeId) ?? []
    bases.delete(knowledgeId)
    if (expired) reasons.push('expired')
    const last = reads.get(knowledgeId)
    if (complete && (last ?? created) < start) reasons.push('inactive')
    if (reasons.length) items.push({ knowledgeId, reasons, lastUsed: last === undefined ? null : new Date(last).toISOString() })
  }
  const entries = readMemory(scope, { cwd, onError: () => warnings.add('Unreadable memory data.') })
  for (const entry of entries) {
    const state = lifecycleOf(entry, window.end.slice(0, 10))
    if (typeof entry?.id !== 'string' || isFixture(entry) || !['active', 'expired'].includes(state) || (entry.scope && entry.scope !== scope)) continue
    check(`memory:${entry.id}@${memoryHash(entry)}`, Date.parse(entry.ts), state === 'expired')
  }
  const { root, skills } = layout(scope, { cwd })
  if (fs.lstatSync(skills, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of fs.readdirSync(skills)) {
      if (!SKILL_NAME.test(name)) continue
      try {
        const skill = localFile(root, path.join(skills, name, 'SKILL.md'))
        if (skill) check(`skill:${name}@${sha256Bytes(skill.bytes).slice(0, 12)}`, skill.mtime, false)
      } catch { warnings.add('Skipped unreadable or linked skill.') }
    }
  }
  if (bases.size) warnings.add('Some baselines did not match a current knowledge version.')
  items.sort((a: any, b: any) => a.knowledgeId.localeCompare(b.knowledgeId))
  const note = 'Review only. Inactivity means no recorded use of this version in the window. No knowledge was changed.'
  return { scope, window, checked, total: items.length, items, warnings: [...warnings], note }
}

export function cmdStale(flags: any, args: any, cwd: any) {
  if (args.length || flags.write || flags.rollback) die('stale is read-only and takes no positional arguments', 2)
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'stale')
  const zh = resolveLocale(flags.locale) === 'zh'
  let report: any
  try { report = buildStale(scope, cwd, { days, file: flags.file }) }
  catch { die(zh ? '无法安全读取复核数据，请核对项目路径和基准格式。' : 'Cannot read stale data. Check project paths and baseline format.', 2) }
  const labels: any = { expired: '已过有效期', inactive: '近期无使用记录', 'file-changed': '文件已变更', 'file-missing': '文件缺失',
    'dependency-changed': '依赖声明已变更', 'dependency-missing': '依赖声明缺失' }
  const lines = [zh ? `过期复核（${scope}，近 ${days} 天）${report.total}/${report.checked}` : `Stale review (${scope}, last ${days}d) · ${report.total}/${report.checked}`]
  for (const item of report.items) lines.push(`${item.knowledgeId}  ${item.reasons.map((r: any) => zh ? labels[r] : r).join(', ')}  ${item.lastUsed ?? '—'}`)
  const warnings: any = {
    'Incomplete usage history. Inactivity check skipped.': '使用记录不完整，已跳过闲置检查。',
    'Unreadable memory data.': '无法读取记忆数据。',
    'Skipped unreadable or linked skill.': '已跳过无法读取或通过符号链接引入的技能。',
    'Some baselines did not match a current knowledge version.': '部分基准与当前知识版本不匹配。',
  }
  for (const warning of report.warnings) lines.push(zh ? warnings[warning] : warning)
  lines.push(zh ? '仅供复核。近期未用指窗口内没有当前版本的使用记录，未修改知识。' : report.note)
  out(report, flags.json, lines.join('\n'))
}
