import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Scope model — three tiers, same precedence as Claude Code settings:
 *   project  >  user  >  builtin
 *
 * A "scope" is one state root. Every write names exactly one scope; the kernel
 * never writes to a tool's native directory (~/.claude, ~/.codex, ...). Those
 * are adapters' business, and only ever as an export target.
 */

export const SCOPES = ['project', 'user', 'builtin']

export function builtinRoot() {
  return path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'builtin')
}

export function userRoot(home = os.homedir()) {
  return path.join(home, '.nebis')
}

export function projectRoot(cwd = process.cwd()) {
  return path.join(cwd, '.nebis')
}

export function scopeRoot(scope, { cwd = process.cwd(), home = os.homedir() } = {}) {
  switch (scope) {
    case 'project':
      return projectRoot(cwd)
    case 'user':
      return userRoot(home)
    case 'builtin':
      return builtinRoot()
    default:
      throw new Error(`unknown scope: ${scope}`)
  }
}

/** Roots in resolution order (most specific first). */
export function resolutionOrder(opts = {}) {
  return SCOPES.map((scope) => ({ scope, root: scopeRoot(scope, opts) }))
}

/**
 * Merge defaults across scopes: builtin < user < project.
 * Plain shallow merge — nested config objects are expected to be flat.
 */
export function resolveConfig({ cwd = process.cwd(), home = os.homedir() } = {}) {
  const merged = {}
  const sources = []
  for (const { scope, root } of resolutionOrder({ cwd, home }).reverse()) {
    const file = path.join(root, 'config.json')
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
  merged.__sources = sources
  return merged
}

/**
 * Where a new artifact should be written when the caller does not say.
 *
 * Default is project: it is reviewable, travels with the repo, and is the
 * smaller blast radius. Promotion to user scope is not a judgement call —
 * it is triggered mechanically by cross-project recurrence (see shouldPromote).
 */
export function defaultWriteScope({ cwd = process.cwd() } = {}) {
  return fs.existsSync(projectRoot(cwd)) ? 'project' : 'user'
}

/**
 * Promotion rule: the same claim observed in >= 2 distinct projects is no
 * longer project-specific. This is the only automatic project -> user hop.
 */
export function shouldPromote(entries, minProjects = 2) {
  const projects = new Set(entries.map((e) => e.project).filter(Boolean))
  return projects.size >= minProjects
}
