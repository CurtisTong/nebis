import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** One JSON document a kernel command answered with. */
export interface KernelResult {
  ok: boolean
  value?: unknown
  error?: string
  code?: number | null
  ms: number
}

/** Runs one kernel command with its argv and optional JSON stdin. */
export type KernelRunner = (args: string[], input?: unknown) => Promise<KernelResult>

/** Options for spawning the kernel. */
export interface KernelRunOptions {
  command?: string
  commandArgs?: string[]
  scope?: string
  cwd?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}

/** A store watcher's callbacks and bounds. */
export interface StoreWatcherOptions {
  maxWatchers?: number
  depth?: number
  onError?: ((err: unknown) => void) | null
}

/** A live set of `fs.watch` handles over a store tree. */
export interface StoreWatcher {
  readonly watching: boolean
  readonly watchers: number
  readonly truncated: boolean
  close(): void
}

/** Cached store root and the last attempt's clock reading. */
export interface RootCache {
  root: string | null
  at: number
}

/** Inputs for the store-root resolver. */
export interface RootResolverOptions {
  run: KernelRunner
  scope: string
  cache?: RootCache
  retryMs?: number
  now?: () => number
}

/**
 * Environment for a kernel child process.
 *
 * The kernel discovers host adapters from node_modules roots it is told about
 * (`NEBIS_ADAPTER_PATHS`, a colon-separated list). DSH installs its plugins
 * under its profile, which is not on the kernel's default search path when the
 * host process runs from an arbitrary cwd — so the plugin, as the L2 adapter
 * that knows the profile root, declares that node_modules directory here.
 * Existing entries keep their priority; `NEBIS_ADAPTERS` still beats them all
 * inside the kernel. Without a profile the environment is passed through as-is.
 */
export function kernelEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const profile = env.DSH_PROFILE_DIR
  if (!profile) return env
  const entries = String(env.NEBIS_ADAPTER_PATHS ?? '').split(path.delimiter).filter((entry) => entry.trim() !== '')
  const root = path.join(profile, 'node_modules')
  if (!entries.includes(root)) entries.push(root)
  return { ...env, NEBIS_ADAPTER_PATHS: entries.join(path.delimiter) }
}

/**
 * Run the kernel once and read its JSON.
 *
 * `--scope` and `--json` are added here rather than by each caller: a route that
 * forgot `--json` would return a human paragraph to a client expecting a
 * document, and one that forgot the scope would answer from whichever store the
 * host process happened to start in.
 *
 * A non-zero exit is not a broken route: the kernel exits 2 for "no store yet"
 * and 3 for a refused rule, both with a JSON document on stdout, and the panel
 * has to render that sentence instead of an empty screen.
 */
export function runKernelJson({
  command = 'nebis',
  commandArgs = [],
  scope = 'user',
  cwd = os.homedir(),
  timeoutMs = 15000,
  env = kernelEnv(process.env),
}: KernelRunOptions = {}): KernelRunner {
  return (args: string[], input: unknown = null) =>
    new Promise<KernelResult>((resolve) => {
      const started = Date.now()
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (result: Omit<KernelResult, 'ms'>) => {
        if (settled) return
        settled = true
        resolve({ ...result, ms: Date.now() - started })
      }
      let child: ChildProcess
      try {
        const separator = args.indexOf('--')
        const argv = [...args]
        argv.splice(separator < 0 ? args.length : separator, 0, '--scope', scope, '--json')
        child = spawn(command, [...commandArgs, ...argv], {
          cwd, env,
          stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        })
        if (input !== null) {
          child.stdin!.on('error', () => {})
          child.stdin!.end(JSON.stringify(input))
        }
      } catch (err: unknown) {
        const detail = err as { code?: unknown; message?: unknown }
        finish({ ok: false, error: `could not run ${command}: ${detail.code ?? detail.message}`, code: null })
        return
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
        finish({ ok: false, error: `${command} did not answer within ${timeoutMs}ms`, code: null })
      }, timeoutMs)
      timer.unref?.()
      child.stdout?.on('data', (chunk: string | Buffer) => {
        stdout = stdout.length > 8 * 1024 * 1024 ? stdout : `${stdout}${chunk}`
      })
      child.stderr?.on('data', (chunk: string | Buffer) => {
        stderr = `${stderr}${chunk}`.slice(-4096)
      })
      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer)
        finish({
          ok: false,
          error:
            err.code === 'ENOENT'
              ? `${command} is not on PATH, so the panel cannot read the store`
              : `could not run ${command}: ${err.code ?? err.message}`,
          code: null,
        })
      })
      child.on('close', (exitCode: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer)
        let parsed: unknown = null
        try {
          parsed = JSON.parse(stdout)
        } catch {
          parsed = null
        }
        if (parsed !== null && typeof parsed === 'object') {
          const document = parsed as { error?: unknown; code?: unknown }
          // A refusal document (`{error, code}`) is the kernel speaking, not a
          // crash: hand the sentence through so the panel can show it verbatim.
          if (typeof document.error === 'string') {
            finish({ ok: false, error: document.error, code: typeof document.code === 'number' ? document.code : exitCode })
            return
          }
          finish({ ok: true, value: parsed, code: exitCode })
          return
        }
        const tail = stderr.trim().split('\n').pop() ?? ''
        finish({
          ok: false,
          error:
            signal === null
              ? `${command} exited ${exitCode} without a JSON document${tail ? `: ${tail}` : ''}`
              : `${command} was killed (${signal})`,
          code: exitCode,
        })
      })
    })
}

/**
 * Watch a store and call back on every change.
 *
 * Depth 2 is what a store's shape needs: `queue/*.jsonl` and `memory.jsonl` sit
 * at depth 1, `proposals/pending/*.json` at 2, and `versions/<skill>/<hash>.md`
 * is a *file* inside a depth-2 directory, which a watch on that directory
 * reports. `fs.watch` is not recursive on Linux, so the tree is walked here
 * instead of relying on the platform flag.
 *
 * The lock file is filtered out: it is created and removed around every write,
 * so counting it would bump the revision twice for one change and once for
 * nothing.
 */
export function watchStore(root: string, onChange: (event: string, file: string) => void, { maxWatchers = 400, depth = 2, onError = null }: StoreWatcherOptions = {}): StoreWatcher {
  const watchers = new Set<fs.FSWatcher>()
  const seen = new Set<string>()
  const drop = (watcher: fs.FSWatcher, err: unknown) => {
    if (!watchers.delete(watcher)) return
    try {
      watcher.close()
    } catch {
      /* already closed */
    }
    // A watcher that died must stop being counted as alive: `watching: true` on a
    // dead handle is the page telling the user it is live while it is frozen.
    if (typeof onError === 'function') onError(err ?? new Error('watcher closed unexpectedly'))
  }
  let closed = false
  const add = (dir: string, remaining: number) => {
    if (closed || watchers.size >= maxWatchers || seen.has(dir)) return
    seen.add(dir)
    let watcher: fs.FSWatcher
    try {
      watcher = fs.watch(dir, (event, file) => {
        if (closed) return
        const name = typeof file === 'string' ? file : String(file ?? '')
        const full = path.join(dir, name)
        if (name === '.lock' || name.endsWith('.lock')) return
        onChange(event, full)
        // A directory that appeared after the tree was walked has no watcher, so
        // the *first* write into it was the last event we would ever see from it
        // (`versions/<new-skill>/<hash>.md`). Attaching on creation is what keeps
        // a long-lived panel current without re-walking the whole store.
        let isDirectory = false
        try {
          isDirectory = fs.lstatSync(full).isDirectory()
        } catch {
          isDirectory = false
        }
        if (isDirectory && remaining > 0) add(full, remaining - 1)
      })
    } catch {
      return
    }
    watcher.on('error', (err: unknown) => drop(watcher, err))
    watcher.unref?.()
    watchers.add(watcher)
    scan(dir, remaining)
  }
  function scan(dir: string, remaining: number, reconcile = false) {
    if (closed || remaining <= 0 || watchers.size >= maxWatchers) return
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const child = path.join(dir, entry.name)
      if (reconcile && seen.has(child)) scan(child, remaining - 1, true)
      else {
        add(child, remaining - 1)
        if (reconcile) onChange('rename', child)
      }
      if (closed || watchers.size >= maxWatchers) break
    }
  }
  add(root, depth)
  // macOS 可能漏掉监听器启动瞬间创建的目录。只在启动后补查一次，不轮询。
  const settle = process.platform === 'darwin' && watchers.size > 0 && watchers.size < maxWatchers
    ? setTimeout(() => scan(root, depth, true), 150) : null
  settle?.unref()
  return {
    get watching() {
      return watchers.size > 0
    },
    get watchers() {
      return watchers.size
    },
    get truncated() {
      return watchers.size >= maxWatchers
    },
    close() {
      closed = true
      clearTimeout(settle ?? undefined)
      for (const watcher of watchers) {
        try {
          watcher.close()
        } catch {
          /* already closed */
        }
      }
      watchers.clear()
    },
  }
}

/**
 * The store root, learned from the kernel rather than re-derived here.
 *
 * The scope rules (which directory counts as a project, when a scope falls back
 * to the user store) are the kernel's to answer, and a second implementation in
 * a plugin would eventually disagree with it — the panel would watch one
 * directory and report on another. So it asks: one `status --json` at startup,
 * cached, with a short retry window while no store exists yet (a fresh install
 * has none until the first record).
 */
export function createRootResolver({ run, scope, cache = { root: null, at: -Infinity }, retryMs = 15000, now = () => Date.now() }: RootResolverOptions): () => Promise<string | null> {
  return async function resolveRoot(): Promise<string | null> {
    if (cache.root !== null) return cache.root
    if (now() - cache.at < retryMs) return null
    cache.at = now()
    const result = await run(['status'])
    const value = result.value as { scopes?: unknown } | null | undefined
    if (!result.ok || !Array.isArray(value?.scopes)) return null
    const scopes = value.scopes as unknown[]
    const row = scopes.find((entry) => (entry as { scope?: unknown } | null)?.scope === scope) as { root?: unknown; exists?: unknown } | undefined
    if (row && typeof row.root === 'string' && row.exists === true) {
      cache.root = row.root
      return cache.root
    }
    return null
  }
}
