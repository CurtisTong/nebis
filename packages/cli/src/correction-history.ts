/**
 * Read-only access to the correction review history.
 *
 * The review history is a small local file under `stats/` that records the
 * human decisions on correction candidates (accept / ignore / check). Both
 * `corrections` and the feedback mapping read it; keeping the validation here
 * means the two readers cannot disagree about what a valid history is.
 */

import fs from 'node:fs'
import path from 'node:path'
import { projectDigest } from './exposure-key.js'
import { layout } from './store.js'
import type { StoreLayoutPaths } from './store-lock.js'
import { sha256 } from './util.js'

export type CorrectionHistoryAction = 'accept' | 'ignore' | 'check'

export interface CorrectionHistoryEntry {
  id: string
  project: string
  action: CorrectionHistoryAction
  at: string
  proposalId?: string
  taskId?: string
  [key: string]: unknown
}

export interface CorrectionHistory {
  project: string
  paths: StoreLayoutPaths
  file: string
  history: CorrectionHistoryEntry[]
}

const digest = (value: unknown) => sha256(JSON.stringify(value))
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
const isHistoryEntry = (item: unknown, project: string): item is CorrectionHistoryEntry => {
  if (item !== null && item !== undefined && typeof item !== 'object' && typeof item !== 'function') return false
  const row = item as Record<string, unknown>
  return id(row.id) && row.project === project && ['accept', 'ignore', 'check'].includes(row.action as string) &&
    Number.isFinite(Date.parse(row.at as string)) && (!row.proposalId || /^p-\d{8}-\d{3}$/.test(row.proposalId as string))
}

export function requireReview(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or stale correction review. Refresh corrections and verify scope.')
}

export function readCorrectionHistory(scope: string, cwd: string, { home }: { home?: string } = {}): CorrectionHistory {
  const project = projectDigest(cwd)
  const paths = layout(scope, { cwd, ...(home ? { home } : {}) })
  const file = path.join(paths.stats, `corrections-${project}.json`)
  const info = (name: string) => fs.lstatSync(name, { throwIfNoEntry: false })
  for (const dir of [paths.root, paths.stats]) requireReview(info(dir)?.isDirectory() !== false)
  const stat = info(file)
  if (!stat) return { project, paths, file, history: [] }
  requireReview(stat.isFile() && stat.nlink === 1)
  const { history, hash } = JSON.parse(fs.readFileSync(file, 'utf8')) as { history?: unknown; hash?: unknown }
  requireReview(Array.isArray(history) && digest([scope, project, history]) === hash && history.every((item: unknown) =>
    isHistoryEntry(item, project)))
  return { project, paths, file, history: history as CorrectionHistoryEntry[] }
}
