/**
 * 面板只接受固定操作，命令执行和存储范围由宿主绑定。
 * 复盘由 DSH 独立调用模型，最终写入仍由离线内核检查。
 *
 * Realtime is built out of a counter, not a subscription server. `fs.watch`
 * (owned by the plugin's effect, so unload removes it) bumps an in-memory
 * revision. The browser reads that revision with workflow status and only
 * refetches the report when needed. That keeps the expensive
 * part — a kernel spawn, ~0.2 s on a 99 000-row store — tied to *changes*
 * rather than to the polling interval, and it means the panel adds no socket, no
 * daemon and no background work to the kernel's story: when DSH is not running,
 * nothing is.
 *
 * The kernel is spawned rather than imported. This package ships on its own and
 * the record path already requires `nebis` to resolve, so reusing that is one
 * fewer contract between two packages; it also means the panel reads whatever
 * kernel version the machine has rather than a copy bundled inside a plugin.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAssistant } from './assistant.js'
import { createShortcuts } from './shortcuts.js'

/** 浏览器端共享的路由白名单。 */
export const PANEL_ROUTES = {
  revision: '/api/nebis/revision',
  report: '/api/nebis/report',
  trace: '/api/nebis/trace',
  proposal: '/api/nebis/proposal',
  explain: '/api/nebis/explain',
  team: '/api/nebis/team',
  action: '/api/nebis/action',
  shortcut: '/api/nebis/shortcut',
  assets: '/api/nebis/assets',
  capture: '/api/nebis/capture',
}

/**
 * What a `ref` may be: a proposal id, a skill name or a session id.
 *
 * The value arrives from the browser and becomes an argv element, so it is
 * fenced twice over. A space or a leading dash would be read by the kernel as a
 * flag (`--force`, `--json`), and `spawn` without a shell does not make that
 * impossible — it only stops a shell from interpreting it. The allow-list is the
 * union of the three id shapes the store itself accepts.
 */
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function safeRef(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return REF.test(trimmed) ? trimmed : null
}

/**
 * What a `locale` may be: a language the kernel has words for.
 *
 * The browser sends the interface's language, so the sentence beside a refusal
 * is written in the language the reader is reading in. It becomes an argv
 * element like the ref, so it is fenced the same way — by an allow-list rather
 * than a shape, because there is exactly one right answer per language.
 */
const LOCALES = ['en', 'zh']

export function safeLocale(value) {
  if (typeof value !== 'string') return null
  const tag = value.trim().replace(/_/g, '-').toLowerCase()
  if (tag === '') return null
  const base = tag.split('-')[0]
  return LOCALES.includes(base) ? base : null
}

/**
 * What a proposal id may be.
 *
 * The same shape the kernel validates (`p-YYYYMMDD-NNN`), written out here
 * because this package ships on its own and cannot import the kernel's
 * validator. The id becomes an argv element, so it is fenced by shape *and* by
 * the kernel's own check behind it.
 */
const PROPOSAL_ID = /^p-\d{8}-\d{3}$/

/**
 * The one document the team view accepts.
 *
 * The panel ships on its own and cannot import `@nebis/ledger`, so the format
 * name is written out here — and the page refuses anything else rather than
 * rendering a document it does not understand as a team account.
 */
const LEDGER_FORMAT = 'nebis.ledger'

export function safeProposalId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return PROPOSAL_ID.test(trimmed) ? trimmed : null
}

/** 单条审阅只允许接受或拒绝，撤销在单独的入口核对记录。 */
export const ACTIONS = ['accept', 'reject']

export function safeAction(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return ACTIONS.includes(trimmed) ? trimmed : null
}

/**
 * The reason a human gave for refusing.
 *
 * It is the human's own sentence, and the kernel stores it as theirs — it is
 * never classified into the kernel's refusal vocabulary. Bounded because it
 * travels as one argv element into a proposal file that is read by people.
 */
const MAX_REASON = 500

export function safeReason(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return null
  // Control characters would end a line in a JSON file that is read in a
  // terminal; a reason is a sentence, not a payload.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return null
  return cleaned.length > MAX_REASON ? cleaned.slice(0, MAX_REASON) : cleaned
}

/**
 * What one capture from the asset page may say.
 *
 * The asset page can add an asset manually or queue a pasted conversation
 * excerpt. Both end in `nebis import --draft --write`, which only ever creates
 * a pending proposal: a capture is not an acceptance. The route therefore
 * forwards a small, closed document — title, claim/body, kind, scope, tool and
 * an optional before/after pair — and refuses every other key. Nothing here is
 * an argv element; `import` reads the document from stdin, so this fence is
 * about the size and shape of what the kernel will read, not about shell
 * quoting.
 */
const CAPTURE_FIELDS = new Set(['scope', 'kind', 'title', 'claim', 'body', 'tool', 'beforeAfter', 'locale'])
const CAPTURE_TEXT_LIMITS = { title: 200, claim: 2000, body: 64000 }
const CAPTURE_EXAMPLE_LIMIT = 4000
const SAFE_CAPTURE_KIND = /^[a-z][a-z0-9-]{0,31}$/
const SAFE_CAPTURE_TOOL = /^[a-z0-9][a-z0-9._-]{0,63}$/i

export function safeCaptureInput(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (Object.keys(value).some((key) => !CAPTURE_FIELDS.has(key))) return null
  const out = {}
  if (value.scope !== undefined) {
    if (value.scope !== 'memory' && value.scope !== 'skill') return null
    out.scope = value.scope
  }
  if (value.kind !== undefined) {
    if (typeof value.kind !== 'string' || !SAFE_CAPTURE_KIND.test(value.kind)) return null
    out.kind = value.kind
  }
  for (const field of ['title', 'claim', 'body']) {
    if (value[field] === undefined) continue
    if (typeof value[field] !== 'string') return null
    const text = value[field].trim()
    if (text === '' || text.length > CAPTURE_TEXT_LIMITS[field]) return null
    out[field] = text
  }
  if (out.title === undefined && out.claim === undefined && out.body === undefined) return null
  if (value.tool !== undefined) {
    if (typeof value.tool !== 'string' || !SAFE_CAPTURE_TOOL.test(value.tool.trim())) return null
    out.tool = value.tool.trim().toLowerCase()
  }
  if (value.beforeAfter !== undefined) {
    const pair = value.beforeAfter
    if (pair === null || typeof pair !== 'object' || Array.isArray(pair)) return null
    if (Object.keys(pair).some((key) => key !== 'before' && key !== 'after')) return null
    if (typeof pair.before !== 'string' || typeof pair.after !== 'string') return null
    const before = pair.before.trim()
    const after = pair.after.trim()
    if (before === '' || after === '' || before === after) return null
    if (before.length > CAPTURE_EXAMPLE_LIMIT || after.length > CAPTURE_EXAMPLE_LIMIT) return null
    out.beforeAfter = { before, after }
  }
  return out
}

/**
 * Whether a request came from this page.
 *
 * The Host's own cookie authenticates the route, and a cross-site form post
 * cannot set `content-type: application/json` without a preflight the Host
 * does not answer — so the browser's rules already stop the obvious attack.
 * This is the second fence, and it is cheap: an `Origin` that is not this
 * route's own origin is not this page.
 */
export function sameOrigin(request) {
  const origin = request?.headers?.get?.('origin')
  if (origin === null || origin === undefined || origin === '') return true
  try {
    return new URL(request.url).origin === origin
  } catch {
    return false
  }
}

/**
 * The body of a request, or null when it is not JSON.
 *
 * A body that cannot be read is not an empty body: it is a broken request, and
 * the two routes that take one answer it the same way.
 */
async function readBody(request) {
  if (typeof request?.json !== 'function') return {}
  try {
    return (await request.json()) ?? {}
  } catch {
    return null
  }
}

/** One JSON response, with the envelope every route uses. */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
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
export function kernelEnv(env = process.env) {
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
} = {}) {
  return (args, input = null) =>
    new Promise((resolve) => {
      const started = Date.now()
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (result) => {
        if (settled) return
        settled = true
        resolve({ ...result, ms: Date.now() - started })
      }
      let child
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
      } catch (err) {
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
      child.stdout?.on('data', (chunk) => {
        stdout = stdout.length > 8 * 1024 * 1024 ? stdout : `${stdout}${chunk}`
      })
      child.stderr?.on('data', (chunk) => {
        stderr = `${stderr}${chunk}`.slice(-4096)
      })
      child.on('error', (err) => {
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
      child.on('close', (exitCode, signal) => {
        clearTimeout(timer)
        let parsed = null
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
export function watchStore(root, onChange, { maxWatchers = 400, depth = 2, onError = null } = {}) {
  const watchers = new Set()
  const seen = new Set()
  const drop = (watcher, err) => {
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
  const add = (dir, remaining) => {
    if (closed || watchers.size >= maxWatchers || seen.has(dir)) return
    seen.add(dir)
    let watcher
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
    watcher.on('error', (err) => drop(watcher, err))
    watcher.unref?.()
    watchers.add(watcher)
    scan(dir, remaining)
  }
  function scan(dir, remaining, reconcile = false) {
    if (closed || remaining <= 0 || watchers.size >= maxWatchers) return
    let entries = []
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
      clearTimeout(settle)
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
export function createRootResolver({ run, scope, cache = { root: null, at: -Infinity }, retryMs = 15000, now = () => Date.now() }) {
  return async function resolveRoot() {
    if (cache.root !== null) return cache.root
    if (now() - cache.at < retryMs) return null
    cache.at = now()
    const result = await run(['status'])
    if (!result.ok || !Array.isArray(result.value?.scopes)) return null
    const row = result.value.scopes.find((entry) => entry?.scope === scope)
    if (row && typeof row.root === 'string' && row.exists === true) {
      cache.root = row.root
      return cache.root
    }
    return null
  }
}

/**
 * The panel: one revision counter, one cached report, one trace per request.
 *
 * Everything it needs to talk to the outside world is injected (`run`, `watch`,
 * `resolveRoot`), which is what makes it testable without a Host, a browser or a
 * real store — and it is why the tests can assert that a second poll at the same
 * revision spawns nothing.
 */
export function createPanel({
  scope = 'user',
  root = null,
  run = null,
  runFeedback,
  taskProject = null,
  readReceipt = () => null,
  environment,
  watch = watchStore,
  resolveRoot = null,
  debounceMs = 150,
  stateFile = null,
  reflector = null,
  now = () => Date.now(),
  // The team account, when one has been produced: an absolute path to a
  // `nebis.ledger` document (`nebis-ledger merge --out`). Null is the normal
  // state — a team is a thing a team decides to have, not a default.
  ledger = null,
} = {}) {
  let revision = 1
  let storeRoot = root
  let disposed = false
  let watcher = null
  let debounce = null
  let lastError = null
  let reportCache = null
  let reportInflight = null
  let lastSpawnAt = -Infinity
  let lastFailure = null
  let resolving = null
  let tracesInFlight = 0
  let assetsCache = null
  let assetsInflight = null

  const kernel = run ?? runKernelJson({ scope })
  // A client that reloads twice in a second must not fork two kernels; a report
  // that is already cached is answered from cache inside this window.
  const minSpawnGapMs = 400

  const bump = () => {
    // `fs.watch` reports one write as several events (create, write, rename), so
    // a 150 ms quiet window is one change, not five. Without it the client would
    // refetch a whole report per byte the kernel appends.
    if (debounce !== null) clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      revision += 1
      assistant.check()
    }, debounceMs)
    debounce.unref?.()
  }

  let lastAttachAt = -Infinity
  let watcherGeneration = 0
  const attachRetryMs = 10000
  const attach = (dir) => {
    // A watcher must not outlive the effect that owns it. Resolution is
    // asynchronous, so an unload that lands mid-resolution would otherwise attach
    // one *after* disposal — a handle nothing will close until the Host exits.
    if (disposed || typeof dir !== 'string' || dir === '') return
    // Latched on "actually watching", not on "a handle object exists": a store on
    // a filesystem that refuses watches produced a handle with zero watchers, and
    // latching on the object meant it was never retried and never reported.
    if (watcher !== null && watcher.watching) return
    if (now() - lastAttachAt < attachRetryMs) return
    lastAttachAt = now()
    watcher?.close()
    watcher = null
    const generation = ++watcherGeneration
    let handle = null
    try {
      handle = watch(dir, () => bump(), {
        onError: (err) => {
          lastError = `the store watcher stopped (${err?.code ?? err?.message ?? 'unknown'}); retrying`
          // The failed store still owns live fs.watch handles; clearing the
          // reference without closing them leaked them and let their late
          // callbacks clear a newer watcher.
          try { handle?.close?.() } catch { /* already closed */ }
          if (watcherGeneration === generation && watcher === handle) watcher = null
        },
      })
      if (watcherGeneration !== generation) {
        try { handle?.close?.() } catch { /* already closed */ }
        return
      }
      watcher = handle
      if (!watcher.watching) {
        lastError = `no watcher could be opened on ${dir}; the page falls back to periodic refreshes`
      } else {
        lastError = null
      }
    } catch (err) {
      lastError = `could not watch ${dir}: ${err?.code ?? err?.message ?? 'unknown'}`
      try { handle?.close?.() } catch { /* already closed */ }
      if (watcherGeneration === generation) watcher = null
    }
  }

  /**
   * Find the store, once, in the background — never blocking a poll on it.
   *
   * The first poll after a Host start would otherwise have to wait for a kernel
   * spawn before it could answer at all; this way it answers immediately with
   * `watched: false` and the next poll has the watcher.
   */
  const ensureRoot = () => {
    if (storeRoot !== null) {
      attach(storeRoot)
      return resolving
    }
    if (resolving !== null || typeof resolveRoot !== 'function') return resolving
    resolving = (async () => {
      try {
        const found = await resolveRoot()
        if (typeof found === 'string' && found !== '') {
          storeRoot = found
          attach(found)
        }
      } catch {
        /* a store that cannot be found is reported by the report itself */
      } finally {
        resolving = null
      }
    })()
    return resolving
  }

  // "A reflection batch is open" is `existsSync(batch.json)` — the same fact
  // `nebis status` reports as `reflectionDue`, from the same file. It is read here
  // rather than spawned for, because the alternative is a process per poll to
  // learn one bit, and the layout it depends on is the store's own contract.
  const due = () => {
    if (storeRoot === null) return null
    try {
      return fs.existsSync(path.join(storeRoot, 'batch.json'))
    } catch {
      return null
    }
  }

  const shortcuts = createShortcuts({ run: kernel, scope, runFeedback, taskProject, readReceipt, now })
  const assistant = createAssistant({
    run: kernel, scope, shortcuts, stateFile, reflector, now, environment,
    due,
    changed: () => { revision += 1 },
  })

  const revisionState = () => {
    void ensureRoot()
    return {
      revision,
      scope,
      root: storeRoot,
      watching: Boolean(watcher?.watching),
      watchers: watcher?.watchers ?? 0,
      due: due(),
      receipt: shortcuts.receipt(),
      assistant: assistant.snapshot(),
      error: lastError,
    }
  }

  /**
   * The report, in one language.
   *
   * The cache is keyed by the language as well as the revision: the sentences
   * inside the document are written in the reader's language, so a report
   * fetched for one language cannot answer a question asked in another. The
   * kernel is asked with `--locale`, and the page refetches when the interface
   * switches language, so the cache holding the other language never reaches
   * a reader.
   */
  const report = async (locale = null) => {
    void ensureRoot()
    const key = `${revision}|${locale ?? ''}`
    if (reportCache !== null && reportCache.key === key) {
      return { ok: true, value: reportCache.value, revision, cached: true }
    }
    // A read already in flight answers the same question. A read in flight for
    // *another* language does not: handing its document to this reader would be
    // the one way the cache's other language could reach a page.
    if (reportInflight !== null && reportInflight.locale === locale) return reportInflight.promise
    // The gap protects a *failing* kernel as much as a healthy one: with no cache
    // to answer from, answering every request spawned a process per request — a
    // broken install (`nebis` off PATH) forked one per poll, forever.
    if (now() - lastSpawnAt < minSpawnGapMs) {
      // A cached report in *another* language is not an answer to this question:
      // the sentences inside it were written for a reader who is not this one,
      // and handing it over would leave a Chinese page under an English
      // interface until the store happened to change. A language switch is rare
      // and human, so it gets its own spawn.
      if (reportCache !== null && reportCache.locale === locale) {
        // A throttled answer says which revision it *describes*: reporting the
        // requested revision let the client record "I am current" and never ask
        // again, leaving the page on stale numbers until the next store change.
        return {
          ok: true,
          value: reportCache.value,
          revision: reportCache.revision,
          targetRevision: revision,
          cached: true,
          throttled: true,
          stale: reportCache.revision !== revision,
        }
      }
      // A failure is an answer in a language too: the kernel writes its
      // sentence for the reader who asked, so the failure of another language
      // is not this reader's answer.
      if (lastFailure !== null && lastFailure.locale === locale) return { ...lastFailure, throttled: true }
    }
    lastSpawnAt = now()
    const at = revision
    // The ticket is assigned before the read starts, so a read that settles
    // synchronously clears the slot it actually took rather than a later one.
    const ticket = { locale, promise: null }
    reportInflight = ticket
    ticket.promise = (async () => {
      try {
        const result = await kernel(locale === null ? ['report'] : ['report', '--locale', locale])
        if (result.ok) {
          reportCache = { key, revision: at, locale, value: result.value }
          lastError = null
          lastFailure = null
          // A store that appeared since startup is worth watching now.
          void ensureRoot()
          return { ok: true, value: result.value, revision: at, ms: result.ms }
        }
        lastError = result.error ?? 'report failed'
        lastFailure = { ok: false, error: lastError, code: result.code ?? null, revision: at, ms: result.ms, locale }
        return lastFailure
      } finally {
        if (reportInflight === ticket) reportInflight = null
      }
    })()
    return ticket.promise
  }

  /**
   * The asset library document, in one language.
   *
   * This is the same `nebis ui --json` a standalone page is built from: the
   * panel does not keep a second definition of "asset", "tier" or "reuse".
   * A revision answers once, and an in-flight read is shared, so a poll loop
   * cannot fork a kernel per tick. A failure is not cached; the page records
   * the attempt and asks again only when the revision or language changes.
   */
  const assets = async (locale = null) => {
    void ensureRoot()
    const key = `${revision}|${locale ?? ''}`
    if (assetsCache !== null && assetsCache.key === key) {
      return { ok: true, value: assetsCache.value, revision, cached: true }
    }
    if (assetsInflight !== null && assetsInflight.locale === locale) return assetsInflight.promise
    const at = revision
    const ticket = { locale, promise: null }
    assetsInflight = ticket
    ticket.promise = (async () => {
      try {
        const result = await kernel(locale === null ? ['ui'] : ['ui', '--locale', locale])
        if (result.ok) {
          assetsCache = { key, revision: at, locale, value: result.value }
          return { ok: true, value: result.value, revision: at, ms: result.ms }
        }
        return { ok: false, error: result.error ?? 'the asset library could not be read', code: result.code ?? null, revision: at, ms: result.ms }
      } finally {
        if (assetsInflight === ticket) assetsInflight = null
      }
    })()
    return ticket.promise
  }

  /**
   * Queue one capture as a pending proposal.
   *
   * The only write this route performs is `nebis import --draft --write`. It
   * never passes `--force`, never accepts a path, and never merges: the
   * proposal it creates still goes through the ordinary review gate.
   */
  const capture = async (input, locale = null) => {
    const entry = safeCaptureInput(input)
    if (entry === null) return { ok: false, error: 'invalid capture', code: 400 }
    const args = ['import', '--draft', '--write']
    if (locale !== null) args.push('--locale', locale)
    const result = await kernel(args, entry)
    if (result.ok) {
      // A write happened even when the watcher has not reported it yet (or is
      // unavailable). Advancing the revision lets the page's immediate re-read
      // see the new proposal instead of the cached document it just replaced.
      revision += 1
      return { ok: true, value: result.value, ms: result.ms }
    }
    return { ok: false, error: result.error ?? 'the capture could not be saved', code: result.code ?? null, ms: result.ms }
  }

  const trace = async (ref, locale = null) => {
    const safe = safeRef(ref)
    if (safe === null) return { ok: false, error: 'ref is not a proposal id, a skill name or a session id', code: 400 }
    // A trace is a kernel spawn, so a client that keeps asking must not keep
    // forking: two in flight is enough for the page's one-at-a-time interaction,
    // and the third answer says why it did not run.
    if (tracesInFlight >= 2) {
      return { ok: false, error: 'another chain is still being read; try again', code: 429 }
    }
    tracesInFlight += 1
    try {
      const result = await kernel(locale === null ? ['trace', safe] : ['trace', safe, '--locale', locale])
      if (result.ok) return { ok: true, value: result.value, ms: result.ms }
      return { ok: false, error: result.error ?? 'trace failed', code: result.code ?? null, ms: result.ms }
    } finally {
      tracesInFlight -= 1
    }
  }

  /**
   * The summary a human approves: one proposal, in full.
   *
   * It is the kernel's own `proposal show` — the same document the terminal
   * prints — so the page cannot show a summary the command would not show. The
   * body that would be written is in it, because that body is what is being
   * approved.
   */
  const proposal = async (id, locale = null) => {
    const safe = safeProposalId(id)
    if (safe === null) return { ok: false, error: 'id is not a proposal id', code: 400 }
    const result = await kernel(
      locale === null ? ['proposal', 'show', safe] : ['proposal', 'show', safe, '--locale', locale],
    )
    if (result.ok) return { ok: true, value: result.value, ms: result.ms }
    return { ok: false, error: result.error ?? 'proposal could not be read', code: result.code ?? null, ms: result.ms }
  }

  /**
   * Why one proposal is not moving, in the kernel's own words.
   *
   * `report` carries a verdict per row and a sentence per code; what it cannot
   * carry is the answer to "so what would it take, for this one" — that is
   * `nebis explain <id>`, which asks the same judge `proposal accept` does. The
   * page asks for it when the reader asks, because it is a spawn.
   */
  const explain = async (id, locale = null) => {
    const safe = safeProposalId(id)
    if (safe === null) return { ok: false, error: 'id is not a proposal id', code: 400 }
    const result = await kernel(
      locale === null ? ['explain', safe] : ['explain', safe, '--locale', locale],
    )
    if (result.ok) return { ok: true, value: result.value, ms: result.ms }
    return { ok: false, error: result.error ?? 'explain failed', code: result.code ?? null, ms: result.ms }
  }

  /**
   * The team account, read from the ledger file the operator pointed at.
   *
   * The panel never merges anything itself: the team view is the *document*
   * `nebis-ledger merge` wrote, shown as it is. That is the same rule the local
   * report follows (`mergeable: false`), from the other side — a page that
   * summed two machines' numbers would be making a claim the ledger exists to
   * make carefully.
   *
   * No browser input reaches the path: it comes from the plugin config, so there
   * is nothing here to fence. The document is checked by its `format` before it
   * is handed over, because a page that rendered any JSON as a team account
   * would show a wrong number as confidently as a right one.
   */
  const team = async () => {
    if (ledger === null) return { ok: true, value: { configured: false } }
    let text
    try {
      text = fs.readFileSync(ledger, 'utf8')
    } catch (err) {
      return { ok: false, error: `could not read the team ledger (${err.code ?? err.message}): ${ledger}`, code: null }
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      return { ok: false, error: `the team ledger is not valid JSON (${err.message}): ${ledger}`, code: null }
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.format !== LEDGER_FORMAT) {
      return { ok: false, error: `not a ${LEDGER_FORMAT} document: ${ledger}`, code: null }
    }
    return { ok: true, value: { configured: true, file: ledger, ledger: parsed } }
  }

  /**
   * Apply or refuse one proposal.
   *
   * The kernel still decides: `proposal accept` runs the same risk table, the
   * same replay gate and the same hash fences the command does, and refuses
   * what it refuses — the page has no `--force`, because a page that could
   * force a merge would make the gate a button *and* a bypass.
   *
   * The argv is assembled here from an allow-list and two fenced values, so
   * nothing the browser sends can become an option of its own.
   */
  const action = async ({ action: verb, id, reason }, locale = null) => {
    const safeAction_ = safeAction(verb)
    if (safeAction_ === null) return { ok: false, error: 'action must be accept or reject', code: 400 }
    const safe = safeProposalId(id)
    if (safe === null) return { ok: false, error: 'id is not a proposal id', code: 400 }
    const args = ['proposal', safeAction_, safe]
    // A refusal carries the human's own words; an approval carries none, because
    // there is nothing for the human to add to "yes".
    if (safeAction_ === 'reject') {
      const said = safeReason(reason) ?? 'manual'
      args.push(`--reason=${said}`)
    }
    if (locale !== null) args.push('--locale', locale)
    const result = await kernel(args)
    if (result.ok) {
      // The store moved, so the page has something new to show. The watcher will
      // notice on its own; bumping here makes the next poll see it at once.
      revision += 1
      if (safeAction_ === 'accept') assistant.accepted(safe, result.value, reportCache?.value?.gate?.pending?.rows?.find((row) => row.id === safe))
      return { ok: true, value: result.value, ms: result.ms }
    }
    // A refusal from the kernel is an answer, not a failure of the page: the
    // sentence it refused with is what the reader needs.
    return { ok: false, error: result.error ?? 'the kernel refused the action', code: result.code ?? null, ms: result.ms }
  }

  return {
    get revision() {
      return revision
    },
    get root() {
      return storeRoot
    },
    revisionState,
    assistant,
    report,
    trace,
    proposal,
    explain,
    team,
    assets,
    capture,
    action,
    /** Called by the plugin's effect; the returned function removes the watcher. */
    start() {
      disposed = false
      assistant.start()
      void Promise.resolve(ensureRoot()).then(() => assistant.check())
      return () => {
        disposed = true
        assistant.stop()
        if (debounce !== null) clearTimeout(debounce)
        debounce = null
        watcherGeneration += 1
        watcher?.close()
        watcher = null
      }
    },
    routes() {
      return {
        [PANEL_ROUTES.revision]: async () => json({ ok: true, value: revisionState() }),
        // The report route reads the body's language, because the sentences in
        // the document are written in the reader's language: a Chinese interface
        // should not have to read an English sentence beside every refusal.
        [PANEL_ROUTES.report]: async (request) => {
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          return json(await report(safeLocale(body?.locale)))
        },
        // The same asset document the standalone page is built from. Read-only,
        // one language per answer, and keyed by revision on the host side.
        [PANEL_ROUTES.assets]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await assets(safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        // A capture only ever becomes a pending proposal. `--force` is not in
        // the argv and the document is fenced by `safeCaptureInput` above.
        [PANEL_ROUTES.capture]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          if (!/^application\/json(?:\s*;|$)/i.test(request?.headers?.get('content-type') ?? '')) {
            return json({ ok: false, error: 'JSON required', code: 415 }, 415)
          }
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await capture(body, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : answer.code === 403 ? 403 : 200)
        },
        [PANEL_ROUTES.trace]: async (request) => {
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await trace(body?.ref, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        // The summary a human approves, and the two actions that can follow it.
        [PANEL_ROUTES.proposal]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await proposal(body?.id, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        // The same fence as `proposal`: one proposal id, read-only, same origin.
        [PANEL_ROUTES.explain]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await explain(body?.id, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        [PANEL_ROUTES.team]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const answer = await team()
          return json(answer)
        },
        [PANEL_ROUTES.shortcut]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          if (!/^application\/json(?:\s*;|$)/i.test(request?.headers?.get('content-type') ?? '')) {
            return json({ ok: false, error: 'JSON required', code: 415 }, 415)
          }
          const body = await readBody(request)
          const locale = safeLocale(body?.locale) ?? 'en'
          try {
            switch (body?.op) {
              case 'correctionSuggest':
                if (body.confirmed !== true || Object.keys(body).some((key) => !['op', 'locale', 'confirmed', 'context'].includes(key))) {
                  return json({ ok: false, errorKey: 'quick.unavailable' }, 400)
                }
                return json(await assistant.suggest({ context: body.context, confirmed: true }))
              case 'governInspect':
              case 'governPreview':
              case 'governConfirm':
              case 'corrections':
              case 'correctionPreview':
              case 'correctionConfirm':
              case 'knowledge': {
                const fields = body.op === 'governInspect' ? ['ids']
                  : ['governPreview', 'correctionPreview'].includes(body.op) ? ['decision']
                    : ['correctionConfirm', 'governConfirm'].includes(body.op) ? ['token'] : []
                if (Object.keys(body).some((key) => !['op', 'locale', ...fields].includes(key)) ||
                    (body.locale != null && !safeLocale(body.locale))) {
                  return json({ ok: false, error: 'Invalid shortcut arguments', code: 400 }, 400)
                }
                const answer = body.op === 'governConfirm' ? await assistant.govern(body.token)
                  : await shortcuts[body.op](...fields.map((key) => body[key]))
                if (answer.ok && ['correctionConfirm', 'governConfirm'].includes(body.op)) revision += 1
                // 不把旧内核帮助、文件路径或错误输出传给任务与知识面板。
                if (!answer.ok) return json({ ok: false, errorKey: body.op.startsWith('govern') ? 'gov.staleReview'
                  : body.op === 'correctionPreview' ? 'quick.failed' : fields.length ? 'task.stale' : 'quick.unavailable' })
                return json(answer)
              }
              case 'today': return json(await shortcuts.today(locale))
              case 'doctor': return json(await shortcuts.doctor(locale))
              case 'search': return json(await shortcuts.search(body.query, locale))
              case 'preview': return json(await assistant.preview())
              case 'apply': return json(await assistant.apply(body.token))
              case 'rollback': return json(await assistant.rollback(safeProposalId(body.id), safeReason(body.reason), locale))
              // 旧页面的“保存上限”也带 confirmed，缺少版本时只允许首次开启。
              case 'settings': return json(await assistant.configure(body, body.settingsRevision ?? null))
              case 'reflect': return json(await assistant.reflect())
              default: return json({ ok: false, error: 'unknown shortcut', code: 400 }, 400)
            }
          } catch (error) {
            return json({ ok: false, error: String(error.message ?? error).slice(0, 400) })
          }
        },
        [PANEL_ROUTES.action]: async (request) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await action(
            { action: body?.action, id: body?.id, reason: body?.reason },
            safeLocale(body?.locale),
          )
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : answer.code === 403 ? 403 : 200)
        },
      }
    },
  }
}
