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

export type ScopeName = 'project' | 'user' | 'builtin'

export interface ScopeOptions {
  cwd?: string
  home?: string
}

export interface ConfigSource {
  scope: ScopeName
  file: string
  error?: string
}

export interface ResolvedConfig extends Record<string, unknown> {
  __sources: ConfigSource[]
  __teamState?: unknown
  // Known merged-config keys. The index signature above still admits any
  // additional key; these are the ones the kernel reads, typed so consumers do
  // not have to treat a documented setting as an arbitrary JSON value.
  N_TASKS?: number
  DAILY_BATCH?: string
  WEEKLY_REPLAY?: string
  MAX_PROPOSALS_PER_BATCH?: number
  AUTO_MERGE_ROLLBACK_DAYS?: number
  KNOWLEDGE_EXPIRY_WINDOW_DAYS?: number
  AUTO_MERGE_MEMORY_ADD?: boolean
  MIN_CONFIDENCE?: string
  MAX_SKILLS?: number
  RECALL_LIMIT?: number
  RECALL_MAX_BYTES?: number
  RECALL_MAX_TOKENS?: number
  RECALL_SESSION_BYTES?: number
  RECALL_MANDATORY_MAX_ITEMS?: number
  RECALL_MANDATORY_MAX_BYTES?: number
  RECALL_MANDATORY_MAX_TOKENS?: number
  RECALL_MIN_SCORE?: number
  RECALL_TASK_TYPE?: string
  RECALL_SOURCES?: string[]
  RECALL_SEMANTIC_GROUPS?: string[][]
  RECALL_STACK_TAGS?: string[]
  RECALL_TASK_BUDGETS?: Record<string, { limit?: number; maxBytes?: number; maxTokens?: number }>
  CONTEXT_TOKENS?: number
  SKILL_DESC_BUDGET_PCT?: number
  BUDGET_RATIO?: number
  SIGMA_MULTIPLIER?: number
  QUEUE_RETENTION_DAYS?: number
  VERSION_RETENTION?: number
  REPLAY_RETENTION_DAYS?: number
  REPLAY_MAX_RUN_AGE_DAYS?: number
  BATCH_RETENTION_DAYS?: number
  REPORT_RETENTION_DAYS?: number
  USAGE_RETENTION_DAYS?: number
  REPLAY_EXECUTOR?: string
  REPLAY_IMAGE?: string | null
  REPLAY_PROJECT_MOUNT?: string | null
  REPLAY_REQUIRE_ISOLATION?: boolean
  REPLAY_REQUIRE_IMAGE_DIGEST?: boolean
  REPLAY_ALLOW_LEGACY_EVALUATOR?: boolean
  REPLAY_SAMPLE_ISOLATION?: boolean
  REPLAY_MIN_PASS_DELTA?: number | null
  REPLAY_ALPHA?: number
  REPLAY_ORDER_SEED?: string | null
  SKILL_VERIFICATION?: string
  SKILL_VERIFICATION_RULES?: unknown[]
  PUBLISH_ENABLED?: boolean
  PUBLISH_ALLOW_SKILLS?: boolean
  PUBLISH_DENY_PROJECTS?: string[]
  PUBLISH_SLUG_PREFIX?: string
  REMOTE_PROVIDER?: string | null
  SECURITY_PRESET?: string
  TEAM_DIR?: string | null
  TEAM_REQUIRE_SKILL_DIGEST?: boolean
  TEAM_REQUIRE_MANDATORY_SKILL_DIGEST?: boolean
  teamMode?: boolean
  teamPolicyInvalid?: boolean
}

export const SCOPES: readonly ScopeName[] = ['project', 'user', 'builtin']

export function builtinRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'builtin')
}

export function userRoot(home: string = os.homedir()): string {
  return path.join(home, '.nebis')
}

/** macOS aliases (/var -> /private/var) must not create a second path identity. */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

function isInside(parent: string, child: string): boolean {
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
export function findProjectRoot(cwd: string = process.cwd(), { home = os.homedir() }: { home?: string } = {}): string | null {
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
export function discoverProjectRoot(cwd: string = process.cwd(), { home = os.homedir() }: { home?: string } = {}): string {
  return findProjectRoot(cwd, { home }) ?? realPath(cwd)
}

export function projectRoot(cwd: string = process.cwd(), home: string = os.homedir()): string {
  return path.join(discoverProjectRoot(cwd, { home }), '.nebis')
}

export function scopeRoot(scope: string, { cwd = process.cwd(), home = os.homedir() }: ScopeOptions = {}): string {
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
export function resolutionOrder(opts: ScopeOptions = {}): Array<{ scope: ScopeName; root: string }> {
  return SCOPES.map((scope: ScopeName) => ({ scope, root: scopeRoot(scope, opts) }))
}

/**
 * Merge defaults across scopes: builtin < user < project.
 * Plain shallow merge: nested config objects are expected to be flat.
 */
export function resolveConfig({ cwd = process.cwd(), home = os.homedir() }: ScopeOptions = {}): ResolvedConfig {
  const merged: Record<string, unknown> = {}
  const sources: ConfigSource[] = []
  // The builtin file is the fallback for a key whose override is unusable.
  const builtinFile = path.join(scopeRoot('builtin', { cwd, home }), 'defaults.json')
  const defaults: Record<string, unknown> = (() => {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(builtinFile, 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  })()
  for (const { scope, root } of resolutionOrder({ cwd, home }).reverse()) {
    // builtin ships defaults.json, not a per-project config.
    const file = scope === 'builtin' ? path.join(root, 'defaults.json') : path.join(root, 'config.json')
    if (!fs.existsSync(file)) continue
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.assign(merged, parsed as Record<string, unknown>)
      }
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

  return Object.assign(merged, { __sources: sources })
}

/**
 * Where a new artifact should be written when the caller does not say.
 *
 * Default is project: it is reviewable, travels with the repo, and is the
 * smaller blast radius.
 */
export function defaultWriteScope({ cwd = process.cwd(), home = os.homedir() }: ScopeOptions = {}): 'project' | 'user' {
  const root = discoverProjectRoot(cwd, { home })
  if (root === realPath(home)) return 'user'
  return fs.existsSync(projectRoot(cwd, home)) ? 'project' : 'user'
}

/**
 * Promotion rule: the same claim observed in >= 2 distinct projects is no
 * longer project-specific. No command calls this yet; promotion is listed as a
 * known limitation in the README.
 */
export function shouldPromote(entries: ReadonlyArray<{ project?: string | null }>, minProjects = 2): boolean {
  const projects = new Set(entries.map((e) => e.project).filter(Boolean))
  return projects.size >= minProjects
}
