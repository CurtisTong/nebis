import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './cli-core.js'
import { projectDigest } from './exposure-key.js'
import { isValidToolId } from './limits.js'
import { findProjectRoot } from './scope.js'
import { layout } from './store.js'
import { sha256 } from './util.js'

// 任务边界日志的读取与校验：任务目录、日志解析、边界快照及其共用的小工具。
// 纯解耦拆分自冻结模块 boundaries.mjs：不反向依赖 boundaries.mjs，
// 供活跃 L1 模块直接导入；boundaries.mjs 仍 re-export 同名导出并保留写入侧 observeTask。

// `tool` is a plain identifier, not a closed set of hosts: the shared shape
// in limits.mjs matches the write side (import/exposure-key), dots included,
// so a third-party adapter id never becomes an unreadable boundary.
export const validTool = (value: unknown): value is string => isValidToolId(value)
const types = ['simple-qa', 'bugfix', 'complex-dev', 'default', 'review', 'test']
const digest = (value: any) => sha256(value).slice(0, 24)
const validHash = (value: any) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const sessionKey = ({ project, tool, session }: any) => digest(JSON.stringify([project, tool, session]))
const retainedSince = (cwd: any, now: any) => now - loadConfig(cwd).QUEUE_RETENTION_DAYS * 86400000

// 统计文件只允许位于已有库中。目录和文件都不跟随链接，也不在只读查询中建目录。
export function taskDirectory(scope: any, cwd: any, kind: any) {
  if (!['user', 'project'].includes(scope) || !['boundaries', 'feedback', 'decisions', 'test-results', 'reflection-usage', 'review-history', 'review-displays'].includes(kind)) return null
  const { root, stats } = layout(scope, { cwd })
  const dir = path.join(stats, kind)
  const info = (file: any) => fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info(root)?.isDirectory() || (scope === 'project' && !findProjectRoot(cwd))) return null
  if (info(stats)?.isDirectory() === false || info(dir)?.isDirectory() === false) throw new Error('Invalid task directory.')
  return dir
}

export function taskFile(dir: any, id: any) {
  if (!dir || !validHash(id)) throw new Error('Invalid task key.')
  const file = path.join(dir, `${id}.jsonl`)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid task log.')
  return file
}

export class IncompleteTaskLog extends Error {}

// 未写完的末行不能直接续写，否则下一条有效观测也会随之损坏。
export function readTaskLog(file: any, onIncomplete: any = undefined) {
  let text: any
  try { text = fs.readFileSync(file, 'utf8') } catch (error: any) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  if (text && !text.endsWith('\n')) {
    if (!onIncomplete) throw new IncompleteTaskLog('Incomplete task log.')
    onIncomplete()
    text = text.slice(0, text.lastIndexOf('\n') + 1)
  }
  return text.split('\n').filter(Boolean).map((line: any) => JSON.parse(line))
}

const isoTime = (value: any) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

export function readSession(file: any, key: any, since: any, now: any, onIncomplete: any = undefined) {
  const rows: any[] = []
  for (const row of readTaskLog(file, onIncomplete)) {
    if (!isoTime(row?.ts) || !isoTime(row.startedAt) || row.startedAt > row.ts || !validTool(row.tool) ||
        !types.includes(row.type) || ![row.id, row.session, row.project].every(validHash) || sessionKey(row) !== key ||
        !(row.turn === null || validHash(row.turn)) || typeof row.correction !== 'boolean' || Object.keys(row).length !== 9) {
      throw new Error('Invalid task boundary.')
    }
    if (Date.parse(row.ts) >= since && Date.parse(row.ts) <= now) rows.push(row)
  }
  return rows.sort((a: any, b: any) => a.ts.localeCompare(b.ts))
}

export function readBoundaries(scope: any, cwd: any, now: any = Date.now()) {
  const rows: any[] = []
  const warnings = new Set()
  const incomplete = new Set()
  try {
    const dir = taskDirectory(scope, cwd, 'boundaries')
    if (dir && fs.existsSync(dir)) {
      const since = retainedSince(cwd, now)
      const project = scope === 'project' ? projectDigest(cwd) : null
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.jsonl')) continue
        const key = name.slice(0, -6)
        try {
          const history = readSession(taskFile(dir, key), key, since, now, () => {
            incomplete.add(key)
            warnings.add('Task boundaries have an incomplete final line. Uncertain events were excluded.')
          })
          if (!project || history[0]?.project === project) rows.push(...history)
        } catch {
          incomplete.add(key)
          warnings.add('Skipped unreadable task boundaries.')
        }
      }
    }
  } catch { warnings.add('Incomplete task boundaries.') }
  return { rows: rows.sort((a: any, b: any) => a.ts.localeCompare(b.ts)), warnings: [...warnings], incomplete }
}

export { digest, retainedSince, sessionKey, validHash }
