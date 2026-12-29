import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
export function kernelEnv(env: any = process.env) {
  const profile = env.DSH_PROFILE_DIR
  if (!profile) return env
  const entries = String(env.NEBIS_ADAPTER_PATHS ?? '').split(path.delimiter).filter((entry: any) => entry.trim() !== '')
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
}: any = {}) {
  return (args: any, input: any = null) =>
    new Promise((resolve: any) => {
      const started = Date.now()
      let stdout: any = ''
      let stderr: any = ''
      let settled: any = false
      const finish = (result: any) => {
        if (settled) return
        settled = true
        resolve({ ...result, ms: Date.now() - started })
      }
      let child: any
      try {
        const separator = args.indexOf('--')
        const argv = [...args]
        argv.splice(separator < 0 ? args.length : separator, 0, '--scope', scope, '--json')
        child = spawn(command, [...commandArgs, ...argv], {
          cwd, env,
          stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        })
        if (input !== null) {
          child.stdin.on('error', () => {})
          child.stdin.end(JSON.stringify(input))
        }
      } catch (err: any) {
        finish({ ok: false, error: `could not run ${command}: ${err.code ?? err.message}`, code: null })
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
      child.stdout?.on('data', (chunk: any) => {
        stdout = stdout.length > 8 * 1024 * 1024 ? stdout : `${stdout}${chunk}`
      })
      child.stderr?.on('data', (chunk: any) => {
        stderr = `${stderr}${chunk}`.slice(-4096)
      })
      child.on('error', (err: any) => {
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
      child.on('close', (exitCode: any, signal: any) => {
        clearTimeout(timer)
        let parsed: any = null
        try {
          parsed = JSON.parse(stdout)
        } catch {
          parsed = null
        }
        if (parsed !== null && typeof parsed === 'object') {
          // A refusal document (`{error, code}`) is the kernel speaking, not a
          // crash: hand the sentence through so the panel can show it verbatim.
          if (typeof parsed.error === 'string') {
            finish({ ok: false, error: parsed.error, code: typeof parsed.code === 'number' ? parsed.code : exitCode })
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
export function watchStore(root: any, onChange: any, { maxWatchers = 400, depth = 2, onError = null }: any = {}) {
  const watchers = new Set<any>()
  const seen = new Set<any>()
  const drop = (watcher: any, err: any) => {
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
  let closed: any = false
  const add = (dir: any, remaining: any) => {
    if (closed || watchers.size >= maxWatchers || seen.has(dir)) return
    seen.add(dir)
    let watcher: any
    try {
      watcher = fs.watch(dir, (event: any, file: any) => {
        if (closed) return
        const name = typeof file === 'string' ? file : String(file ?? '')
        const full = path.join(dir, name)
        if (name === '.lock' || name.endsWith('.lock')) return
        onChange(event, full)
        // A directory that appeared after the tree was walked has no watcher, so
        // the *first* write into it was the last event we would ever see from it
        // (`versions/<new-skill>/<hash>.md`). Attaching on creation is what keeps
        // a long-lived panel current without re-walking the whole store.
        let isDirectory: any = false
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
    watcher.on('error', (err: any) => drop(watcher, err))
    watcher.unref?.()
    watchers.add(watcher)
    scan(dir, remaining)
  }
  function scan(dir: any, remaining: any, reconcile: any = false) {
    if (closed || remaining <= 0 || watchers.size >= maxWatchers) return
    let entries: any[] = []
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
export function createRootResolver({ run, scope, cache = { root: null, at: -Infinity }, retryMs = 15000, now = () => Date.now() }: any) {
  return async function resolveRoot() {
    if (cache.root !== null) return cache.root
    if (now() - cache.at < retryMs) return null
    cache.at = now()
    const result = await run(['status'])
    if (!result.ok || !Array.isArray(result.value?.scopes)) return null
    const row = result.value.scopes.find((entry: any) => entry?.scope === scope)
    if (row && typeof row.root === 'string' && row.exists === true) {
      cache.root = row.root
      return cache.root
    }
    return null
  }
}
