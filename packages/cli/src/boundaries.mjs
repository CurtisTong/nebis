import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './cli-core.mjs'
import { exposureKey, projectDigest } from './exposure-key.mjs'
import { correctionCategory } from './hook.mjs'
import { classifyTask } from './recall.mjs'
import { hostIdDigest as turnDigest } from './record.mjs'
import { findProjectRoot } from './scope.mjs'
import { layout, recordDroppedTurn, withStoreLock } from './store.mjs'
import { appendJsonl, sha256 } from './util.mjs'
import { isHostInjectedRef } from './views.mjs'

const hosts = ['zcode', 'claude-code', 'codex', 'opencode', 'deepseek-harness']
const types = ['simple-qa', 'bugfix', 'complex-dev', 'default', 'review', 'test']
const digest = (value) => sha256(value).slice(0, 24)
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const sessionKey = ({ project, tool, session }) => digest(JSON.stringify([project, tool, session]))
const retainedSince = (cwd, now) => now - loadConfig(cwd).QUEUE_RETENTION_DAYS * 86400000

export { turnDigest }

export function explicitTaskKey(key, taskId) {
  return taskKeyFromDigest(key, turnDigest(taskId))
}

export function taskKeyFromDigest(key, external) {
  return validHash(external) ? digest(JSON.stringify([sessionKey(key), 'task', external])) : null
}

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

class IncompleteTaskLog extends Error {}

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

function taskType(text) {
  if (/审查|评审|审阅|代码审核|\breview\b/i.test(text)) return 'review'
  if (/^(?:请|帮我|请帮我)?(?:运行|执行|编写|补充|添加|新增|写|跑|补|做)?(?:一下)?(?:单元|集成|回归|端到端|自动化|性能)?测试|\b(?:(?:run|write|add) (?:the |unit |integration )*tests?|test|pytest)\b/i.test(text)) return 'test'
  return classifyTask(text)
}

function follows(text) {
  return /^(?:请\s*)?(?:继续|接着|接上|接下来|再补|补充一下|刚才|上面|按这个|按刚才|就这样|可以了|好的?[。！!，,\s]*$|(?:please\s+)?(?:continue|carry on|keep going|go ahead|proceed|try again|looks good)\b)/i.test(text)
}

const isoTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

function readSession(file, key, since, now, onIncomplete) {
  const rows = []
  for (const row of readTaskLog(file, onIncomplete)) {
    if (!isoTime(row?.ts) || !isoTime(row.startedAt) || row.startedAt > row.ts || !hosts.includes(row.tool) ||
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

// 每次提示只访问这一条会话的日志。钩子不等锁，任意存储错误都不能中断宿主。
export function observeTask(scope, cwd, input) {
  try {
    const { tool, session, prompt, now = Date.now(), taskId, turnId } = input
    if (!hosts.includes(tool) || typeof session !== 'string' || !session.trim() || /^(?:unknown$|anon-)/i.test(session.trim()) ||
        typeof prompt !== 'string' || !prompt.trim() || !Number.isFinite(now)) return null
    const text = prompt.trim().slice(0, 4096)
    if (isHostInjectedRef(text) || /^<(?:system-reminder|tool_result|local-command-stdout)\b/i.test(text)) return null
    const dir = taskDirectory(scope, cwd, 'boundaries')
    if (!dir) return null
    const key = exposureKey(tool, session, cwd)
    const scopeKey = sessionKey(key)
    const ts = new Date(now).toISOString()
    const turn = turnDigest(turnId)
    const explicit = explicitTaskKey(key, taskId)
    return withStoreLock(scope, () => {
      const file = taskFile(dir, scopeKey)
      const history = readSession(file, scopeKey, retainedSince(cwd, now), Infinity)
      const previous = history.at(-1)
      const retry = turn && history.find((row) => row.turn === turn)
      if (retry && explicit && retry.id !== explicit) return null
      if (!retry && previous?.ts > ts) return null
      const correction = correctionCategory(text) === 'explicit'
      const prior = retry || (explicit ? history.find((row) => row.id === explicit) : (correction || follows(text)) && previous)
      const id = prior?.id ?? explicit ?? digest(JSON.stringify([scopeKey, 'prompt', ts, turn, previous?.id]))
      const task = { ...key, id, type: prior?.type ?? taskType(text), startedAt: prior?.startedAt ?? ts }
      if (!retry) appendJsonl(file, { ...task, ts, turn, correction: Boolean(prior && correction) })
      return task
    }, { cwd, timeoutMs: 0 })
  } catch (error) {
    if (error instanceof IncompleteTaskLog) {
      recordDroppedTurn(scope, { tool: input.tool, reason: 'task-boundary-incomplete' }, { cwd })
    }
    return null
  }
}
