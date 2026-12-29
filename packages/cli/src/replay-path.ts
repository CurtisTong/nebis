/**
 * Workspace path boundary enforcement for replay tasks.
 *
 * Ensures task working directories, artifacts, and verification contract files
 * stay strictly inside the project/workspace root, including after resolving
 * symlinks.
 */
import fs from 'node:fs'
import path from 'node:path'

import { ReplayError } from './replay-error.js'

function escapesRoot(realRoot: string, target: string) {
  const rel = path.relative(realRoot, target)
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
}

function realpathThroughExistingParent(target: string) {
  const missing: string[] = []
  let current = target
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    missing.unshift(path.basename(current))
    current = parent
  }
  const realParent = fs.realpathSync(current)
  return missing.length > 0 ? path.join(realParent, ...missing) : realParent
}

/**
 * Resolve `relativePath` under `root` and verify that neither the lexical path
 * nor its realpath (after resolving symlinks) escapes `root`.
 */
export function resolveReplayPath(root: string, relativePath: unknown, label: string = 'replay path') {
  let realRoot: string
  try {
    realRoot = fs.realpathSync(root)
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    throw new ReplayError(`replay root could not be resolved: ${root} (${failure.code ?? failure.message})`)
  }
  const raw = relativePath ?? '.'
  if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) {
    throw new ReplayError(`${label} must be a non-empty path`)
  }
  const resolved = path.resolve(realRoot, raw)
  if (escapesRoot(realRoot, resolved)) {
    throw new ReplayError(`${label} escapes project root: ${JSON.stringify(raw)}`)
  }
  let realTarget: string
  try {
    realTarget = fs.existsSync(resolved) ? fs.realpathSync(resolved) : realpathThroughExistingParent(resolved)
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    throw new ReplayError(`${label} could not be resolved: ${JSON.stringify(raw)} (${failure.code ?? failure.message})`)
  }
  if (escapesRoot(realRoot, realTarget)) {
    throw new ReplayError(`${label} resolves outside project root: ${JSON.stringify(raw)}`)
  }
  return realTarget
}
