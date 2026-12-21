import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './cli-core.mjs'
import { projectDigest } from './exposure-key.mjs'
import { findProjectRoot } from './scope.mjs'
import { layout } from './store.mjs'
import { sha256 } from './util.mjs'

// 任务边界日志的读取与校验：任务目录、日志解析、边界快照及其共用的小工具。
// 纯解耦拆分自冻结模块 boundaries.mjs：不反向依赖 boundaries.mjs，
// 供活跃 L1 模块直接导入；boundaries.mjs 仍 re-export 同名导出并保留写入侧 observeTask。

// `tool` is a plain identifier, not a closed set of hosts: the same shape the
// write side accepts (import.mjs SAFE_TOOL / exposure-key.mjs toolId), dots
// included, so a third-party adapter id never becomes an unreadable boundary.
const toolId = /^[a-z0-9][a-z0-9._-]{0,63}$/i
export const validTool = (tool) => typeof tool === 'string' && toolId.test(tool)
const types = ['simple-qa', 'bugfix', 'complex-dev', 'default', 'review', 'test']
const digest = (value) => sha256(value).slice(0, 24)
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const sessionKey = ({ project, tool, session }) => digest(JSON.stringify([project, tool, session]))
const retainedSince = (cwd, now) => now - loadConfig(cwd).QUEUE_RETENTION_DAYS * 86400000

// 统计文件只允许位于已有库中。目录和文件都不跟随链接，也不在只读查询中建目录。
export function taskDirectory(scope, cwd, kind) {
  if (!['user', 'project'].includes(scope) || !['boundaries', 'feedback', 'decisions', 'test-results', 'reflection-usage', 'review-history', 'review-displays'].includes(kind)) return null
  const { root, stats } = layout(scope, { cwd })
  const dir = path.join(stats, kind)
  const info = (file) => fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info(root)?.isDirectory() || (scope === 'project' && !findProjectRoot(cwd))) return null
  if (info(stats)?.isDirectory() === false || info(dir)?.isDirectory() === false) throw new Error('Invalid task directory.')
  return dir
}

export function taskFile(dir, id) {
  if (!dir || !validHash(id)) throw new Error('Invalid task key.')
  const file = path.join(dir, `${id}.jsonl`)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid task log.')
  return file
}

export class IncompleteTaskLog extends Error {}

// 未写完的末行不能直接续写，否则下一条有效观测也会随之损坏。
export function readTaskLog(file, onIncomplete) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  if (text && !text.endsWith('\n')) {
    if (!onIncomplete) throw new IncompleteTaskLog('Incomplete task log.')
    onIncomplete()
    text = text.slice(0, text.lastIndexOf('\n') + 1)
  }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

const isoTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

export function readSession(file, key, since, now, onIncomplete) {
  const rows = []
  for (const row of readTaskLog(file, onIncomplete)) {
    if (!isoTime(row?.ts) || !isoTime(row.startedAt) || row.startedAt > row.ts || !validTool(row.tool) ||
        !types.includes(row.type) || ![row.id, row.session, row.project].every(validHash) || sessionKey(row) !== key ||
        !(row.turn === null || validHash(row.turn)) || typeof row.correction !== 'boolean' || Object.keys(row).length !== 9) {
      throw new Error('Invalid task boundary.')
    }
    if (Date.parse(row.ts) >= since && Date.parse(row.ts) <= now) rows.push(row)
  }
  return rows.sort((a, b) => a.ts.localeCompare(b.ts))
}

export function readBoundaries(scope, cwd, now = Date.now()) {
  const rows = []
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
  return { rows: rows.sort((a, b) => a.ts.localeCompare(b.ts)), warnings: [...warnings], incomplete }
}

export { digest, retainedSince, sessionKey, validHash }
