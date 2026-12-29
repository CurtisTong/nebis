import { correctionCategory } from './hook.js'
import { exposureKey, type ExposureKey } from './exposure-key.js'
import { classifyTask } from './recall.js'
import { hostIdDigest as turnDigest } from './record.js'
import { recordDroppedTurn, withStoreLock } from './store.js'
import {
  IncompleteTaskLog,
  digest,
  readSession,
  retainedSince,
  sessionKey,
  taskDirectory,
  taskFile,
  validHash,
  validTool,
  type TaskLogRow,
} from './task-log.js'
import { appendJsonl } from './util.js'
import { isHostInjectedRef } from './views.js'

export { turnDigest }
export { taskDirectory, taskFile, readTaskLog, readBoundaries } from './task-log.js'

interface TaskBoundary extends ExposureKey {
  id: string
  type: string
  startedAt: string
  ts?: string
  turn?: string | null
  correction?: boolean
  [key: string]: unknown
}

interface ObserveInput {
  tool?: unknown
  session?: unknown
  prompt?: unknown
  now?: number
  taskId?: unknown
  turnId?: unknown
}

export function explicitTaskKey(key: ExposureKey, taskId: unknown): string | null {
  return taskKeyFromDigest(key, turnDigest(taskId))
}

export function taskKeyFromDigest(key: ExposureKey, external: unknown): string | null {
  return validHash(external) ? digest(JSON.stringify([sessionKey(key), 'task', external])) : null
}

function taskType(text: string): string {
  if (/审查|评审|审阅|代码审核|\breview\b/i.test(text)) return 'review'
  if (/^(?:请|帮我|请帮我)?(?:运行|执行|编写|补充|添加|新增|写|跑|补|做)?(?:一下)?(?:单元|集成|回归|端到端|自动化|性能)?测试|\b(?:(?:run|write|add) (?:the |unit |integration )*tests?|test|pytest)\b/i.test(text)) return 'test'
  return classifyTask(text)
}

function follows(text: string): boolean {
  return /^(?:请\s*)?(?:继续|接着|接上|接下来|再补|补充一下|刚才|上面|按这个|按刚才|就这样|可以了|好的?[。！!，,\s]*$|(?:please\s+)?(?:continue|carry on|keep going|go ahead|proceed|try again|looks good)\b)/i.test(text)
}

// 每次提示只访问这一条会话的日志。钩子不等锁，任意存储错误都不能中断宿主。
export function observeTask(scope: string, cwd: string, input: ObserveInput): TaskBoundary | null {
  try {
    const { tool, session, prompt, now = Date.now(), taskId, turnId } = input
    if (!validTool(tool) || typeof session !== 'string' || !session.trim() || /^(?:unknown$|anon-)/i.test(session.trim()) ||
        typeof prompt !== 'string' || !prompt.trim() || !Number.isFinite(now)) return null
    const text = prompt.trim().slice(0, 4096)
    if (isHostInjectedRef(text) || /^<(?:system-reminder|tool_result|local-command-stdout)\b/i.test(text)) return null
    const dir = taskDirectory(scope, cwd, 'boundaries')
    if (!dir) return null
    const key = exposureKey(tool, session, cwd)
    if (!key) return null
    const scopeKey = sessionKey(key)
    const ts = new Date(now).toISOString()
    const turn = turnDigest(turnId)
    const explicit = explicitTaskKey(key, taskId)
    return withStoreLock(scope, () => {
      const file = taskFile(dir, scopeKey)
      const history = readSession(file, scopeKey, retainedSince(cwd, now), Infinity)
      const previous = history.at(-1)
      const retry: TaskLogRow | undefined = turn ? history.find((row) => row.turn === turn) : undefined
      if (retry && explicit && retry.id !== explicit) return null
      if (!retry && previous?.ts !== undefined && previous.ts > ts) return null
      const correction = correctionCategory(text) === 'explicit'
      const prior: TaskLogRow | undefined =
        retry || (explicit ? history.find((row) => row.id === explicit) : (correction || follows(text)) ? previous : undefined)
      const id = prior?.id ?? explicit ?? digest(JSON.stringify([scopeKey, 'prompt', ts, turn, previous?.id]))
      const task: TaskBoundary = { ...key, id, type: prior?.type ?? taskType(text), startedAt: prior?.startedAt ?? ts }
      if (!retry) appendJsonl(file, { ...task, ts, turn, correction: Boolean(prior && correction) })
      return task
    }, { cwd, timeoutMs: 0 })
  } catch (error: unknown) {
    if (error instanceof IncompleteTaskLog) {
      recordDroppedTurn(scope, { tool: input.tool, reason: 'task-boundary-incomplete' }, { cwd })
    }
    return null
  }
}
