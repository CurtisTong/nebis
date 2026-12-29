import fs from 'node:fs'
import path from 'node:path'
import { layout, readUsage } from './store.js'
import { findProjectRoot } from './scope.js'
import { isFixture } from './lifecycle.js'
import { isValidToolId } from './limits.js'
import { appendJsonl, sha256, shortSessionId } from './util.js'

// 曝光键与曝光日志：recall 的 L1 记录路径和统计模块共享的最小层。
// 只依赖存储、范围、生命周期与工具函数，不反向依赖 exposure.mjs 或任何统计逻辑。
const day = 86400000
interface ExposureItem {
  knowledgeId: string
  bytes: number
  estimatedTokens: number
  scope?: string
}

export interface ExposureKey {
  tool: string
  session: string
  project: string
  taskId?: unknown
}

interface ExposureRow {
  ts: string
  tool: string
  session: string
  project: string
  scope?: string
  taskId?: string | null
  headerBytes?: number
  items: ExposureItem[]
}

const digest = (value: string): string => sha256(value).slice(0, 24)
export const sourceId = (item: { scope?: string; knowledgeId: string }): string =>
  item.scope ? `${item.scope}:${item.knowledgeId}` : item.knowledgeId
const directory = (scope: string, cwd: string): string => path.join(layout(scope, { cwd }).stats, 'recalls')
export const versionedId = /^(?:memory:[a-zA-Z0-9][\w-]{0,63}|skill:[a-z0-9][a-z0-9-]{0,63})@[a-f0-9]{12}$/
// `tool` is a plain identifier, not a closed set of hosts: any id accepted by
// the shared limits.mjs shape matches the write side (import.mjs), dots
// included, so a third-party adapter id the kernel can record never becomes an
// unreadable history row later.

// 只保存会话与所在项目的摘要，不保存提示、正文、原始会话 ID 或机器路径。
export function projectDigest(cwd: string): string {
  return digest(findProjectRoot(cwd) ?? path.resolve(cwd))
}

export function exposureKey(tool: string, session: unknown, cwd: string): ExposureKey | null {
  if (!tool || typeof session !== 'string' || !session.trim()) return null
  return { tool, session: digest(shortSessionId(session)), project: projectDigest(cwd) }
}

export function appendExposure(
  scope: string,
  cwd: string,
  key: ExposureKey,
  selected: ExposureItem[],
  now: number,
  headerBytes = 0,
): void {
  const ts = new Date(now).toISOString()
  const items = selected.map(({ knowledgeId, bytes, estimatedTokens, scope: source }) => ({
    knowledgeId, bytes, estimatedTokens, ...(source && source !== scope ? { scope: source } : {}),
  }))
  const { tool, session, project, taskId } = key
  const task = taskId === undefined ? {} : { taskId: typeof taskId === 'string' && /^[a-f0-9]{24}$/.test(taskId) ? taskId : null }
  appendJsonl(path.join(directory(scope, cwd), `${ts.slice(0, 10)}.jsonl`), { ts, tool, session, project, ...task, headerBytes, items })
}

export function exposureWindow(
  scope: string,
  cwd: string,
  start: number,
  now: number,
  warnings: { add(message: string): unknown },
): ExposureRow[] {
  const rows: ExposureRow[] = []
  const dir = directory(scope, cwd)
  let files: string[]
  try {
    files = fs.readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warnings.add('Unreadable recall history.')
    return rows
  }
  for (const name of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
    const date = Date.parse(name.slice(0, 10))
    if (date + day <= start || date > now) continue
    try {
      // 单行损坏不能抹掉整天的曝光。未换行的末行即使可解析，继续追加也会拼坏日志。
      const text = fs.readFileSync(path.join(dir, name), 'utf8')
      if (text && !text.endsWith('\n')) warnings.add('Incomplete recall history tail.')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let row: ExposureRow
        try { row = JSON.parse(line) } catch {
          warnings.add('Skipped invalid recall entries.')
          continue
        }
        const ts = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
        if (!Number.isFinite(ts) || !isValidToolId(row?.tool) ||
            (row.headerBytes !== undefined && (!Number.isSafeInteger(row.headerBytes) || row.headerBytes < 0)) ||
            ![row.session, row.project].every((v) => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v)) || !Array.isArray(row.items) || !row.items.length ||
            !row.items.every((item) => typeof item?.knowledgeId === 'string' && versionedId.test(item.knowledgeId) &&
              (item.scope === undefined || (scope === 'project' && ['team', 'builtin', 'user'].includes(item.scope))) && Number.isSafeInteger(item.bytes) &&
              item.bytes > 0 && Number.isSafeInteger(item.estimatedTokens) && item.estimatedTokens > 0)) {
          warnings.add('Skipped invalid recall entries.')
          continue
        }
        if (ts >= start && ts <= now) rows.push(row)
      }
    } catch {
      warnings.add('Skipped an unreadable day of recall history.')
    }
  }
  return rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
}

export function sessionHistory(
  scope: string,
  cwd: string,
  key: ExposureKey,
  now: number,
  warnings: { add(message: string): unknown },
): { seen: Set<string>; bytes: number; incomplete: boolean } {
  const start = now - day
  const seen = new Set<string>()
  let bytes = 0
  // 只用曝光日志判断额度是否可信，读取记录的告警不影响已消耗字节数。
  const historyWarnings = new Set<string>()
  const events = exposureWindow(scope, cwd, start, now, historyWarnings)
  for (const warning of historyWarnings) warnings.add(warning)
  for (const event of events) {
    if (sessionKey(event) !== sessionKey(key)) continue
    bytes += Number.isSafeInteger(event.headerBytes) && Number(event.headerBytes) > 0 ? Number(event.headerBytes) : 0
    for (const item of event.items) {
      bytes += item.bytes
      seen.add(sourceId(item))
    }
  }
  for (const read of readUsage(scope, { cwd, sinceMs: start, onError: () => warnings.add('Incomplete read log.') })) {
    if (read?.scope !== scope || typeof read.session !== 'string' || digest(read.session) !== key.session ||
        (read.tool && read.tool !== key.tool) || (read.projectHash && read.projectHash !== key.project) ||
        (scope === 'user' && !read.projectHash) || isFixture(read)) continue
    const at = Date.parse(read.ts)
    const id = `${read.kind}:${read.name}@${read.version}`
    if (at >= start && at <= now && versionedId.test(id)) seen.add(id)
  }
  return { seen, bytes, incomplete: historyWarnings.size > 0 }
}

export const sessionKey = (r: { tool?: unknown; project?: unknown; session?: unknown }): string =>
  JSON.stringify([r.tool, r.project, r.session])
