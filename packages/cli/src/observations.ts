import fs from 'node:fs'
import path from 'node:path'
import { correctionCategory } from './hook.js'
import { sha256 } from './util.js'
import { isHostInjectedRef } from './views.js'

const known = (value: any) => typeof value === 'string' && value.trim() !== '' && value !== 'unknown'

// 只核实系统固定的别名，不能用历史记录里的任意路径访问磁盘。
const aliases = new Set()
if (process.platform === 'darwin') {
  for (const name of ['/tmp', '/var']) {
    try { if (fs.realpathSync(name) === `/private${name}`) aliases.add(name) } catch { /* 保留原路径 */ }
  }
}

function hostPath(value: any) {
  const normalized = path.normalize(value)
  const prefix = normalized.match(/^\/(?:tmp|var)(?=\/|$)/)?.[0]
  return aliases.has(prefix) ? `/private${normalized}` : normalized
}

export function withinProject(root: any, directory: any) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return false
  const relative = path.relative(hostPath(root), hostPath(directory))
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

// 用户库中的项目短名可能重复。只从记录还原根目录，不访问记录里的路径。
export function projectOf(row: any, project: any) {
  if (!known(row.project)) return null
  if (project) return [project, path.basename(project)].includes(row.project) ? project : null
  if (path.isAbsolute(row.project)) return hostPath(row.project)
  if (!known(row.cwd) || !path.isAbsolute(row.cwd)) return null
  let root = hostPath(row.cwd)
  while (path.basename(root) !== row.project) {
    if (path.dirname(root) === root) return null
    root = path.dirname(root)
  }
  return root
}

export function origin(row: any, project: any) {
  if (!['plugin', 'native-hook'].includes(row?.source) || !known(row.tool) || !known(row.session)) return null
  if (!Array.isArray(row.signals)) return null
  const root = projectOf(row, project)
  return root ? JSON.stringify([root, row.tool, row.source]) : null
}

export function isExplicitCorrection(signal: any) {
  const count = signal?.categories?.explicit
  if (signal?.type !== 'S2' || !Number.isSafeInteger(count) || count <= 0) return false
  const refs = Array.isArray(signal.refs) ? signal.refs.filter((ref: any) => typeof ref === 'string') : []
  if (!refs.some((ref: any) => isHostInjectedRef(ref.trim()))) return true
  return refs.some((ref: any) => !isHostInjectedRef(ref.trim()) &&
    (correctionCategory(ref) === 'explicit' || /^explicit#[0-9a-f]{16}$/.test(ref)))
}

// 只接受带具体错误码或具名工具退出码的 S1。行号、通用工具名及裸退出码不能区分事件。
function specific(signal: any, ref: any) {
  if (signal.type === 'S1') {
    if (ref.includes('#')) return /^[\w.-]+:failure#[0-9a-f]{16}$/.test(ref)
    if (/^[\w.-]+Error\([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+(?:, exit -?\d+)?\)$/.test(ref)) return true
    return /\b(?:(?!ERROR\b|EXIT\b)E[A-Z0-9_]{3,}|[A-Z]{2,}\d{3,})\b/.test(ref) ||
      /^(?!tool\()[\w.-]+\((?:error, )?exit -?\d+\)$/i.test(ref)
  }
  // 同一 S2 可能包含偏好和纠错，汇总的 explicit 数量不能替每个 ref 背书。
  if (!isExplicitCorrection(signal) || isHostInjectedRef(ref)) return false
  if (/^explicit#[0-9a-f]{16}$/.test(ref)) return true
  if (correctionCategory(ref) !== 'explicit') return false
  const detail = ref.replace(/不对|不是这样|不是这个|错了|又错|重做|重新来|重新做|还是不行|\b(?:wrong|redo|that'?s not|not what|please|this|is|it|again|i asked)\b/gi, '')
  return (detail.match(/\p{L}/gu) ?? []).length >= 4
}

export function fingerprintsFor(row: any, source: any) {
  const result: any[] = []
  for (const signal of row.signals) {
    if (!Array.isArray(signal?.refs)) continue
    for (const raw of signal.refs) {
      if (typeof raw !== 'string') continue
      // Claude's transcript reader prefixes each ref with its line number
      // (`line:12: …`). The line is where the text happened to sit in one
      // transcript, not part of the failure or correction: hashing it made the
      // same problem at line 2 and line 10 two different fingerprints, so
      // recurrence/gaps/patterns never saw a repeat across sessions.
      const ref = raw.trim().replace(/\s+/g, ' ').replace(/^line:\d+:\s*/, '')
      if (ref === '') continue
      if (!specific(signal, ref)) continue
      const hash = sha256(JSON.stringify([source, signal.type, ref])).slice(0, 16)
      result.push({ signal: signal.type, hash, source: row.source })
    }
  }
  return result
}
