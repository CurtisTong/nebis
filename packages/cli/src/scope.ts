import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkConfigValues } from './risk.js'

/**
 * Scope model: three tiers, same precedence as Claude Code settings:
 *   project  >  user  >  builtin
 *
 * A "scope" is one state root. Every write names exactly one scope; the kernel
 * never writes to a tool's native directory (~/.claude, ~/.codex, ...). Those
 * are adapters' business, and only ever as an export target.
 */

export const SCOPES = ['project', 'user', 'builtin']

export function builtinRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'builtin')
}

export function userRoot(home: any = os.homedir()) {
  return path.join(home, '.nebis')
}

/** macOS aliases (/var -> /private/var) must not create a second path identity. */
function realPath(p: any) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

function isInside(parent: any, child: any) {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * The project root for a directory, or `null` when there is not one.
 *
 * "Not one" is the case that matters for anything *labelling* a record: a
 * command run from `/tmp` has no owning repository, and falling back to the
 * current directory made a machine-wide memory claim render as `[tmp]` — a tag
 * that says nothing, attached to a claim that applies everywhere. Callers that
 * need a path to put a store in use `discoverProjectRoot`; callers that need to
 * name an origin use this and drop the null.
 */
export function findProjectRoot(cwd: any = process.cwd(), { home = os.homedir() }: any = {}) {
  const start = realPath(cwd)
  const homeDir = realPath(home)
  const underHome = isInside(homeDir, start)
  const stopAt = underHome ? homeDir : path.parse(start).root
  let dir = start

  for (;;) {
    // Never treat the user store (~/.nebis) as a project marker.
    if (dir !== homeDir) {
      try {
        if (fs.statSync(path.join(dir, '.nebis')).isDirectory()) return dir
      } catch {
        /* no store here */
      }
      try {
        if (fs.existsSync(path.join(dir, '.git'))) return dir
      } catch {
        /* no git root here */
      }
    }
    if (dir === stopAt) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * The project root for a directory.
 *
 * A repo is not "the directory you happen to be in". Hooks run with whatever
 * cwd the tool chose, and people run commands from subdirectories. Discovery
 * walks up to the nearest `.nebis` store or `.git` root, but never above the
 * user's home: `~/.nebis` is the user scope, not a project store.
 *
 * Falls back to `cwd` because a caller needs *somewhere* to put `.nebis`. Use
 * `findProjectRoot` when the question is "which project is this", not "where
 * does the store go".
 */
export function discoverProjectRoot(cwd: any = process.cwd(), { home = os.homedir() }: any = {}) {
  return findProjectRoot(cwd, { home }) ?? realPath(cwd)
}

export function projectRoot(cwd: any = process.cwd(), home: any = os.homedir()) {
  return path.join(discoverProjectRoot(cwd, { home }), '.nebis')
}

export function scopeRoot(scope: any, { cwd = process.cwd(), home = os.homedir() }: any = {}) {
  switch (scope) {
    case 'project':
      return projectRoot(cwd, home)
    case 'user':
      return userRoot(home)
    case 'builtin':
      return builtinRoot()
    default:
      throw new Error(`unknown scope: ${scope}`)
  }
}

/** Roots in resolution order (most specific first). */
export function resolutionOrder(opts: any = {}) {
  return SCOPES.map((scope: any) => ({ scope, root: scopeRoot(scope, opts) }))
}

/**
 * Merge defaults across scopes: builtin < user < project.
 * Plain shallow merge: nested config objects are expected to be flat.
 */
export function resolveConfig({ cwd = process.cwd(), home = os.homedir() }: any = {}) {
  const merged: Record<string, any> = {}
  const sources: any[] = []
  // The builtin file is the fallback for a key whose override is unusable.
  const builtinFile = path.join(scopeRoot('builtin', { cwd, home }), 'defaults.json')
  const defaults = (() => {
    try {
      return JSON.parse(fs.readFileSync(builtinFile, 'utf8'))
    } catch {
      return {}
    }
  })()
  for (const { scope, root } of resolutionOrder({ cwd, home }).reverse()) {
    // builtin ships defaults.json, not a per-project config.
    const file = scope === 'builtin' ? path.join(root, 'defaults.json') : path.join(root, 'config.json')
    if (!fs.existsSync(file)) continue
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      Object.assign(merged, parsed)
      sources.push({ scope, file })
    } catch {
      // a corrupt scope must not take down the whole resolution
      sources.push({ scope, file, error: 'unparsable' })
    }
  }
  // Restore the builtin default for a value that parses but cannot mean
  // anything, so the merged object is what the kernel will actually use.
  // Reporting `N_TASKS: 0` in `status` while every consumer fell back to 5 was
  // the worst of both: a visible number that was not in effect.
  for (const problem of checkConfigValues(merged)) {
    if (problem.key in defaults) merged[problem.key] = defaults[problem.key]
    else delete merged[problem.key]
  }

  merged.__sources = sources
  return merged
}

/**
 * Where a new artifact should be written when the caller does not say.
 *
 * Default is project: it is reviewable, travels with the repo, and is the
 * smaller blast radius.
 */
export function defaultWriteScope({ cwd = process.cwd(), home = os.homedir() }: any = {}) {
  const root = discoverProjectRoot(cwd, { home })
  if (root === realPath(home)) return 'user'
  return fs.existsSync(projectRoot(cwd, home)) ? 'project' : 'user'
}

/**
 * Promotion rule: the same claim observed in >= 2 distinct projects is no
 * longer project-specific. No command calls this yet; promotion is listed as a
 * known limitation in the README.
 */
export function shouldPromote(entries: any, minProjects: any = 2) {
  const projects = new Set(entries.map((e: any) => e.project).filter(Boolean))
  return projects.size >= minProjects
}
