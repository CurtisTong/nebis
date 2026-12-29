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
import { sha256 } from './util.js'

const digest = (value: any) => sha256(JSON.stringify(value))
const id = (value: any) => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)

export function requireReview(condition: any) {
  if (!condition) throw new Error('Invalid or stale correction review. Refresh corrections and verify scope.')
}

export function readCorrectionHistory(scope: any, cwd: any, { home }: any = {}) {
  const project = projectDigest(cwd)
  const paths = layout(scope, { cwd, ...(home ? { home } : {}) })
  const file = path.join(paths.stats, `corrections-${project}.json`)
  const info = (name: any) => fs.lstatSync(name, { throwIfNoEntry: false })
  for (const dir of [paths.root, paths.stats]) requireReview(info(dir)?.isDirectory() !== false)
  const stat = info(file)
  if (!stat) return { project, paths, file, history: [] }
  requireReview(stat.isFile() && stat.nlink === 1)
  const { history, hash } = JSON.parse(fs.readFileSync(file, 'utf8'))
  requireReview(Array.isArray(history) && digest([scope, project, history]) === hash && history.every((item: any) =>
    id(item.id) && item.project === project && ['accept', 'ignore', 'check'].includes(item.action) &&
    Number.isFinite(Date.parse(item.at)) && (!item.proposalId || /^p-\d{8}-\d{3}$/.test(item.proposalId))))
  return { project, paths, file, history }
}
