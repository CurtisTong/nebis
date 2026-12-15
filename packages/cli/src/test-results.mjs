import { readTaskLog, taskFile } from './boundaries.mjs'
import { sha256Bytes } from './util.mjs'

const validStatus = (value) => value === 'passed' || value === 'failed'
const count = (value) => Number.isSafeInteger(value) && value >= 0

// 只提取明确的技术结论，忽略报告中的文件名、用例详情和命令。
export function parseTestResult(bytes, taskId) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      (data.taskId !== undefined && data.taskId !== taskId)) return null
  let status = data.status
  if (data.success !== undefined || data.numPassedTests !== undefined || data.numFailedTests !== undefined) {
    const { success, numPassedTests, numFailedTests } = data
    if (typeof success !== 'boolean' || !count(numPassedTests) || !count(numFailedTests) ||
        (success && (!numPassedTests || numFailedTests)) ||
        (status !== undefined && status !== (success ? 'passed' : 'failed'))) return null
    status = success ? 'passed' : 'failed'
  }
  return validStatus(status) ? { taskId, status, sha256: sha256Bytes(bytes) } : null
}

export function readTestResult(dir, taskId, now = Date.now()) {
  if (!dir) return null
  let latest = null
  for (const row of readTaskLog(taskFile(dir, taskId))) {
    const time = Date.parse(row?.ts)
    if (row?.taskId !== taskId || !validStatus(row.status) || !Number.isFinite(time) || new Date(time).toISOString() !== row.ts ||
        typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) || Object.keys(row).length !== 4) {
      throw new Error('Invalid technical test result.')
    }
    if (time <= now && (!latest || latest.ts <= row.ts)) latest = row
  }
  return latest
}
