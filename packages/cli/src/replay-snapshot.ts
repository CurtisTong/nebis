/**
 * Replay workspace snapshot specification and safe copy.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { ReplayError } from './replay-error.js'

export interface SnapshotSpec {
  include: string[]
  exclude: string[]
}

function snapshotPatternList(value: unknown, label: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 64) {
    throw new ReplayError(`${label} must be an array of at most 64 patterns`)
  }
  return value.map((raw: unknown) => {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 256) {
      throw new ReplayError(`${label} must contain non-empty path/glob strings`)
    }
    const pattern = raw.replace(/\\/g, '/').replace(/^\.\//, '')
    if (/[\0\r\n]/.test(pattern)) throw new ReplayError(`${label} contains control characters`)
    if (pattern.startsWith('/') || /^[A-Za-z]:\//.test(pattern) || pattern.split('/').includes('..')) {
      throw new ReplayError(`${label} must stay inside the workspace: ${JSON.stringify(raw)}`)
    }
    return pattern
  })
}

export function normalizeSnapshotSpec(value: unknown): SnapshotSpec {
  if (value === undefined) return { include: [], exclude: [] }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ReplayError('task.executor.snapshot must be an object with optional include/exclude arrays')
  }
  const spec = value as { include?: unknown; exclude?: unknown }
  for (const key of Object.keys(spec)) {
    if (!['include', 'exclude'].includes(key)) {
      throw new ReplayError(`task.executor.snapshot has unknown key ${JSON.stringify(key)}`)
    }
  }
  return {
    include: snapshotPatternList(spec.include, 'task.executor.snapshot.include'),
    exclude: snapshotPatternList(spec.exclude, 'task.executor.snapshot.exclude'),
  }
}

const SNAPSHOT_SKIP_NAMES = new Set([
  '.git', '.env', '.npmrc', '.netrc', '.ssh', '.aws', '.DS_Store',
])
const SNAPSHOT_SKIP_PATTERNS = [
  /^\.env\./i,
  /\.(?:pem|key)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
]

function snapshotGlob(pattern: string): RegExp {
  let source = pattern.endsWith('/') ? `${pattern}**` : pattern
  let regex = '^'
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === '*') {
      if (source[index + 1] === '*') {
        index += 1
        if (source[index + 1] === '/') {
          index += 1
          regex += '(?:.*/)?'
        } else {
          regex += '.*'
        }
      } else {
        regex += '[^/]*'
      }
    } else if (char === '?') {
      regex += '[^/]'
    } else if ('\\^$+?.()|{}[]'.includes(char)) {
      regex += `\\${char}`
    } else {
      regex += char
    }
  }
  return new RegExp(`${regex}$`)
}

function snapshotPatternMatches(relative: string, pattern: string, cache: Map<string, RegExp> = new Map()): boolean {
  const normalized = relative.split(path.sep).join('/')
  let regex = cache.get(pattern)
  if (!regex) {
    regex = snapshotGlob(pattern)
    cache.set(pattern, regex)
  }
  if (regex.test(normalized)) return true
  // A bare basename pattern such as `*.local` applies at any depth.
  return !pattern.includes('/') && regex.test(path.posix.basename(normalized))
}

function snapshotSensitive(relative: string): boolean {
  const normalized = relative.split(path.sep).join('/')
  return normalized.split('/').some(
    (segment) => SNAPSHOT_SKIP_NAMES.has(segment) || SNAPSHOT_SKIP_PATTERNS.some((pattern) => pattern.test(segment)),
  )
}

function walkSnapshotFiles(root: string, dir: string = root, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue
      walkSnapshotFiles(root, full, found)
    } else if (entry.isFile()) {
      found.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  return found
}

function gitTrackedSnapshotFiles(root: string): string[] | null {
  const probe = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
    encoding: 'utf8',
    timeout: 10000,
  })
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') return null
  const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached'], {
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (listed.status !== 0) {
    throw new ReplayError(`could not list Git-tracked files for snapshot: ${(listed.stderr || '').trim().slice(0, 200)}`)
  }
  return listed.stdout.split('\0').filter(Boolean).map((entry) => entry.split(path.sep).join('/'))
}

/**
 * Copy the controlled workspace files into a fresh snapshot directory.
 *
 * In a Git work tree the copy set is the tracked files (`git ls-files`), so an
 * untracked custom credential file cannot be pulled into a container. Outside
 * Git the caller must say which files to copy with `executor.snapshot.include`;
 * a non-Git directory with no include list fails closed. The built-in sensitive
 * names and `executor.snapshot.exclude` are applied on top in both modes.
 */
export function copySnapshot(src: string, dest: string, spec: SnapshotSpec = { include: [], exclude: [] }): void {
  const include: string[] = Array.isArray(spec.include) ? spec.include : []
  const exclude: string[] = Array.isArray(spec.exclude) ? spec.exclude : []
  let candidates: string[] | null
  if (include.length > 0) {
    candidates = walkSnapshotFiles(src)
  } else {
    candidates = gitTrackedSnapshotFiles(src)
    if (candidates === null) {
      throw new ReplayError(
        'snapshot in a non-Git directory requires task.executor.snapshot.include; refusing to copy the whole workspace',
      )
    }
  }
  const cache = new Map<string, RegExp>()
  const selected = candidates.filter((relative) => {
    if (relative.split('/').some((part) => part === '' || part === '.' || part === '..')) return false
    if (snapshotSensitive(relative)) return false
    if (include.length > 0 && !include.some((pattern) => snapshotPatternMatches(relative, pattern, cache))) return false
    if (exclude.some((pattern) => snapshotPatternMatches(relative, pattern, cache))) return false
    return true
  })
  fs.mkdirSync(dest, { recursive: true })
  for (const relative of selected) {
    const parts = relative.split('/')
    let from = src
    let safe = true
    for (let index = 0; index < parts.length; index += 1) {
      from = path.join(from, parts[index])
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(from)
      } catch {
        safe = false
        break
      }
      if (stat.isSymbolicLink()) {
        safe = false
        break
      }
      if (index < parts.length - 1 && !stat.isDirectory()) {
        safe = false
        break
      }
      if (index === parts.length - 1 && !stat.isFile()) {
        safe = false
        break
      }
    }
    if (!safe) continue
    const to = path.join(dest, ...parts)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
    try { fs.chmodSync(to, fs.statSync(from).mode) } catch { /* best-effort mode copy */ }
  }
}
