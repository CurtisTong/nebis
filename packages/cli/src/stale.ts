/**
 * Knowledge staleness checks (`inactive` / `file-changed` / `dependency-*`).
 *
 * This module intentionally does NOT carry revocation semantics. Team-skill
 * revocation, versioned tombstones, stale host links/copies and exported pack
 * cleanup live in `team.ts` / `skill-trust.ts` / `export-links.ts` /
 * `export-pack.ts` and are surfaced by `doctor` (`staleExports`) and `export`;
 * `stale` only measures whether recalled knowledge still matches the local
 * code/usage evidence it claims (SPEC-26 §4: confirmed not revocation residue).
 */
import fs from 'node:fs'
import path from 'node:path'
import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { versionedId } from './exposure-key.js'
import { computeFreshness, isFixture, lifecycleOf } from './lifecycle.js'
import { resolveLocale } from './locale.js'
import { assertDays } from './days.js'
import { discoverProjectRoot } from './scope.js'
import { layout, memoryHash, readMemory, readUsage } from './store.js'
import { memoryReadTimes } from './memory-reads.js'
import { sha256Bytes } from './util.js'
import { SKILL_NAME } from './validate.js'
import type { CliFlags } from './types.js'

interface BuildStaleOptions {
  days?: number
  now?: number
  file?: string
}

interface LocalFile {
  bytes: Buffer
  mtime: number
}

export interface StaleItem {
  knowledgeId: string
  reasons: string[]
  lastUsed: string | null
  freshnessState: 'fresh' | 'aging' | 'stale' | 'expired'
  recommendedAction: 'renew' | 'archive' | 'review'
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid: () => never = () => { throw new Error('Invalid stale baseline or unsafe project path') }

// 逐级检查，拒绝符号链接（包括断链）、特殊文件和越界路径。缺失文件单独报告。
function localFile(root: string, name: string): LocalFile | null | undefined {
  const relative = path.relative(root, name)
  if (!relative || relative.split(path.sep).includes('..') || path.isAbsolute(relative)) invalid()
  let file = root
  for (const part of relative.split(path.sep)) {
    file = path.join(file, part)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return null
    if (file === name) {
      if (!stat.isFile()) invalid()
      return { bytes: fs.readFileSync(file, { flag: (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW) as unknown as string }), mtime: stat.mtimeMs }
    }
    if (!stat.isDirectory()) invalid()
  }
}

// SPEC-49: applicability.paths may contain globs, absolute paths or traversal.
// Only literal relative paths are checked here; everything else is left to
// recall's glob matcher and never resolved against the filesystem.
function literalApplicabilityPaths(entry: unknown): string[] {
  if (!object(entry) || !object(entry.applicability)) return []
  const raw = entry.applicability.paths
  if (!Array.isArray(raw)) return []
  const paths: string[] = []
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed || /[*?[\]{}]/u.test(trimmed) || trimmed.includes('\0')) continue
    const normalized = trimmed.replaceAll('\\', '/')
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) continue
    const parts = normalized.split('/').filter((part) => part !== '' && part !== '.')
    if (!parts.length || parts.some((part) => part === '..')) continue
    paths.push(parts.join('/'))
  }
  return paths
}

// lstat each segment so a symlink cannot escape the project root. A missing,
// linked or non-directory intermediate segment counts as absent.
function localPathExists(root: string, relative: string): boolean {
  let current = root
  const parts = relative.split('/')
  try {
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index])
      const stat = fs.lstatSync(current, { throwIfNoEntry: false })
      if (!stat || stat.isSymbolicLink()) return false
      if (index < parts.length - 1) {
        if (!stat.isDirectory()) return false
      } else if (!stat.isFile() && !stat.isDirectory()) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

function applicabilityPathMissing(entry: unknown, root: string): boolean {
  const paths = literalApplicabilityPaths(entry)
  if (paths.length === 0) return false
  return !paths.some((relative) => localPathExists(root, relative))
}

function baselines(cwd: string, file: string | undefined): Map<string, string[]> {
  const items = new Map<string, string[]>()
  if (file === undefined) return items
  const root = discoverProjectRoot(cwd)
  function json(name: string): unknown {
    const data = localFile(root, name)
    if (!data) invalid()
    return JSON.parse(data!.bytes.toString('utf8'))
  }
  const input = json(path.resolve(fs.realpathSync(cwd), file)) as { items?: unknown } | null | undefined
  if (!input || !Array.isArray(input.items)) invalid()
  let manifest: unknown
  for (const item of input.items) {
    if (!object(item) || typeof item.knowledgeId !== 'string' || !versionedId.test(item.knowledgeId) || items.has(item.knowledgeId)) invalid()
    const { dependencies = {}, files = {} } = item
    if (!object(dependencies) || !object(files) || !(Object.keys(dependencies).length + Object.keys(files).length)) invalid()
    const reasons = new Set<string>()
    for (const [name, expected] of Object.entries(dependencies)) {
      if (!name || typeof expected !== 'string' || !expected.trim()) invalid()
      manifest ??= json(path.join(root, 'package.json'))
      if (!object(manifest)) invalid()
      const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
      const versions = sections.flatMap((key) => {
        const section = (manifest as Record<string, unknown>)[key]
        return object(section) && Object.hasOwn(section, name) ? [section[name]] : []
      })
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

export function buildStale(scope: string, cwd: string, { days = 30, now = Date.now(), file }: BuildStaleOptions = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set<string>()
  const bases = baselines(cwd, file)
  const reads = new Map<string, number>()
  let complete = true
  const usageRows = readUsage(scope, { cwd, onError: () => { complete = false } })
  for (const row of usageRows) {
    if (row?.scope !== scope || isFixture(row)) continue
    const id = `${row.kind}:${row.name}@${row.version}`
    const ts = Date.parse(row.ts)
    if (versionedId.test(id) && ts <= now && ts > (reads.get(id) ?? -Infinity)) reads.set(id, ts)
  }
  if (!complete) warnings.add('Incomplete usage history. Inactivity check skipped.')
  const memoryReads = memoryReadTimes(scope, cwd, usageRows, { now })
  let expiryWindowDays = 7
  try {
    const configured = Number(loadConfig(cwd).KNOWLEDGE_EXPIRY_WINDOW_DAYS)
    if (Number.isSafeInteger(configured) && configured >= 1 && configured <= 365) expiryWindowDays = configured
  } catch { /* use the documented default window */ }
  const projectRoot = discoverProjectRoot(cwd)
  const items: StaleItem[] = []
  let checked = 0
  function check(
    knowledgeId: string,
    created: number,
    expired: boolean,
    inferredLast: number | null = null,
    unknownRead: number = -Infinity,
    { pathMissing = false, entry = null }: { pathMissing?: boolean; entry?: unknown } = {},
  ): void {
    if (!versionedId.test(knowledgeId)) return
    checked++
    const reasons = bases.get(knowledgeId) ?? []
    bases.delete(knowledgeId)
    if (expired) reasons.push('expired')
    if (pathMissing) reasons.push('applicability-path-missing')
    const direct = reads.get(knowledgeId)
    const last = direct === undefined ? inferredLast : inferredLast === null ? direct : Math.max(direct, inferredLast)
    // An unmapped/legacy nebis-memory read in the window may have carried this
    // entry; without a member mapping, absence of a known read is not evidence.
    const mappingUnknown = unknownRead >= Math.max(start, created)
    if (complete && !mappingUnknown && (last ?? created) < start) reasons.push('inactive')
    if (!reasons.length) return
    const freshnessState = computeFreshness(entry ?? { status: 'merged' }, {
      nowMs: now,
      lastUsedMs: last ?? (Number.isFinite(created) ? created : null),
      expiryWindowDays,
      staleDays: days,
      pathMissing,
    })
    const recommendedAction = reasons.includes('expired') || reasons.includes('applicability-path-missing')
      ? 'archive'
      : reasons.includes('inactive') ? 'review' : 'renew'
    items.push({
      knowledgeId,
      reasons,
      lastUsed: last === undefined || last === null ? null : new Date(last).toISOString(),
      freshnessState,
      recommendedAction,
    })
  }
  const entries = readMemory(scope, { cwd, onError: () => warnings.add('Unreadable memory data.') })
  for (const entry of entries) {
    const state = lifecycleOf(entry, window.end.slice(0, 10))
    if (typeof entry?.id !== 'string' || isFixture(entry) || !['active', 'expired'].includes(state) || (entry.scope && entry.scope !== scope)) continue
    check(`memory:${entry.id}@${memoryHash(entry)}`, Date.parse(entry.ts), state === 'expired',
      memoryReads.byId.get(entry.id) ?? null, memoryReads.unknownAt,
      { pathMissing: applicabilityPathMissing(entry, projectRoot), entry })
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
  items.sort((a, b) => a.knowledgeId.localeCompare(b.knowledgeId))
  const note = 'Review only. Inactivity means no recorded use of this version in the window. No knowledge was changed.'
  return { scope, window, checked, total: items.length, items, warnings: [...warnings], note }
}

export function cmdStale(flags: CliFlags, args: string[], cwd: string): void {
  if (args.length || flags.write || flags.rollback) die('stale is read-only and takes no positional arguments', 2)
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'stale')
  const zh = resolveLocale(flags.locale) === 'zh'
  let report: ReturnType<typeof buildStale>
  try { report = buildStale(scope, cwd, { days, file: flags.file }) }
  catch { die(zh ? '无法安全读取复核数据，请核对项目路径和基准格式。' : 'Cannot read stale data. Check project paths and baseline format.', 2) }
  const labels: Record<string, string> = { expired: '已过有效期', inactive: '近期无使用记录', 'file-changed': '文件已变更', 'file-missing': '文件缺失',
    'dependency-changed': '依赖声明已变更', 'dependency-missing': '依赖声明缺失', 'applicability-path-missing': '适用路径不存在' }
  const lines = [zh ? `过期复核（${scope}，近 ${days} 天）${report.total}/${report.checked}` : `Stale review (${scope}, last ${days}d) · ${report.total}/${report.checked}`]
  for (const item of report.items) lines.push(`${item.knowledgeId}  ${item.reasons.map((r) => zh ? labels[r] : r).join(', ')}  ${item.lastUsed ?? '—'}`)
  const warnings: Record<string, string> = {
    'Incomplete usage history. Inactivity check skipped.': '使用记录不完整，已跳过闲置检查。',
    'Unreadable memory data.': '无法读取记忆数据。',
    'Skipped unreadable or linked skill.': '已跳过无法读取或通过符号链接引入的技能。',
    'Some baselines did not match a current knowledge version.': '部分基准与当前知识版本不匹配。',
  }
  for (const warning of report.warnings) lines.push(zh ? warnings[warning] : warning)
  lines.push(zh ? '仅供复核。近期未用指窗口内没有当前版本的使用记录，未修改知识。' : report.note)
  out(report, flags.json, lines.join('\n'))
}
