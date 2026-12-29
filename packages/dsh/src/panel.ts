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

import fs from 'node:fs'
import path from 'node:path'
import { createAssistant } from './assistant.js'
import { createShortcuts } from './shortcuts.js'
import {
  createRootResolver,
  kernelEnv,
  runKernelJson,
  watchStore,
} from './panel-kernel.js'
import type { KernelRunner, StoreWatcher } from './panel-kernel.js'
import type { Reflector } from './reflection.js'
import type { ShortcutResult } from './shortcuts.js'
import {
  ACTIONS,
  json,
  readBody,
  safeAction,
  safeCaptureInput,
  safeLocale,
  safeProposalId,
  safeReason,
  safeRef,
  sameOrigin,
} from './panel-validation.js'

export {
  ACTIONS,
  createRootResolver,
  kernelEnv,
  runKernelJson,
  safeAction,
  safeCaptureInput,
  safeLocale,
  safeProposalId,
  safeReason,
  safeRef,
  sameOrigin,
  watchStore,
}

/** One browser request as the panel routes see it. */
export interface PanelRequest {
  headers?: { get: (name: string) => string | null }
  url?: unknown
  json?: () => Promise<unknown>
}

/** Inputs for the panel, injected so tests need no Host, browser or real store. */
export interface PanelOptions {
  scope?: string
  root?: string | null
  run?: KernelRunner | null
  runFeedback?: KernelRunner
  taskProject?: string | null
  readReceipt?: () => unknown
  environment?: () => string | null
  watch?: typeof watchStore
  resolveRoot?: (() => Promise<string | null>) | null
  debounceMs?: number
  stateFile?: string | null
  reflector?: Reflector | null
  now?: () => number
  ledger?: string | null
}

interface Ticket<T> {
  locale: string | null
  promise: Promise<T> | null
}

interface ReportSuccess {
  ok: true
  value: unknown
  revision: number
  ms?: number
  cached?: boolean
  targetRevision?: number
  throttled?: boolean
  stale?: boolean
}

interface ReportFailure {
  ok: false
  error: string
  code: number | null
  revision: number
  ms: number
  locale: string | null
  throttled?: boolean
}

type ReportAnswer = ReportSuccess | ReportFailure

interface AssetsSuccess {
  ok: true
  value: unknown
  revision: number
  ms?: number
  cached?: boolean
}

interface AssetsFailure {
  ok: false
  error: string
  code: number | null
  revision: number
  ms: number
}

type AssetsAnswer = AssetsSuccess | AssetsFailure

interface PanelSuccess {
  ok: true
  value: unknown
  ms?: number
}

interface PanelFailure {
  ok: false
  error: string
  code: number | null
  ms?: number
}

type PanelAnswer = PanelSuccess | PanelFailure

type TeamAnswer =
  | { ok: true; value: { configured: false } | { configured: true; file: string; ledger: unknown } }
  | { ok: false; error: string; code: null }

interface ActionInput {
  action?: unknown
  id?: unknown
  reason?: unknown
}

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
 * The one document the team view accepts.
 *
 * The panel ships on its own and cannot import `@nebis/ledger`, so the format
 * name is written out here — and the page refuses anything else rather than
 * rendering a document it does not understand as a team account.
 */
const LEDGER_FORMAT = 'nebis.ledger'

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
}: PanelOptions = {}) {
  let revision = 1
  let storeRoot: string | null = root
  let disposed = false
  let watcher: StoreWatcher | null = null
  let debounce: ReturnType<typeof setTimeout> | null = null
  let lastError: string | null = null
  let reportCache: { key: string; revision: number; locale: string | null; value: unknown } | null = null
  let reportInflight: Ticket<ReportAnswer> | null = null
  let lastSpawnAt = -Infinity
  let lastFailure: ReportFailure | null = null
  let resolving: Promise<void> | null = null
  let tracesInFlight = 0
  let assetsCache: { key: string; revision: number; locale: string | null; value: unknown } | null = null
  let assetsInflight: Ticket<AssetsAnswer> | null = null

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
  const attach = (dir: string) => {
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
    let handle: StoreWatcher | null = null
    try {
      handle = watch(dir, () => bump(), {
        onError: (err: unknown) => {
          const detail = err as { code?: unknown; message?: unknown } | null | undefined
          lastError = `the store watcher stopped (${detail?.code ?? detail?.message ?? 'unknown'}); retrying`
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
    } catch (err: unknown) {
      const detail = err as { code?: unknown; message?: unknown } | null | undefined
      lastError = `could not watch ${dir}: ${detail?.code ?? detail?.message ?? 'unknown'}`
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
  const shortcutDispatch: Record<string, (...args: unknown[]) => Promise<ShortcutResult<unknown>>> = {
    governInspect: (ids) => shortcuts.governInspect(ids),
    governPreview: (decision) => shortcuts.governPreview(decision),
    corrections: () => shortcuts.corrections(),
    correctionPreview: (decision) => shortcuts.correctionPreview(decision),
    correctionConfirm: (token) => shortcuts.correctionConfirm(token),
    knowledge: () => shortcuts.knowledge(),
  }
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
  const report = async (locale: string | null = null): Promise<ReportAnswer> => {
    void ensureRoot()
    const key = `${revision}|${locale ?? ''}`
    if (reportCache !== null && reportCache.key === key) {
      return { ok: true, value: reportCache.value, revision, cached: true }
    }
    // A read already in flight answers the same question. A read in flight for
    // *another* language does not: handing its document to this reader would be
    // the one way the cache's other language could reach a page.
    if (reportInflight !== null && reportInflight.locale === locale) return reportInflight.promise!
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
    const ticket: Ticket<ReportAnswer> = { locale, promise: null }
    reportInflight = ticket
    ticket.promise = (async (): Promise<ReportAnswer> => {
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
        const error = result.error ?? 'report failed'
        lastError = error
        lastFailure = { ok: false, error, code: result.code ?? null, revision: at, ms: result.ms, locale }
        return lastFailure
      } finally {
        if (reportInflight === ticket) reportInflight = null
      }
    })()
    return ticket.promise!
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
  const assets = async (locale: string | null = null): Promise<AssetsAnswer> => {
    void ensureRoot()
    const key = `${revision}|${locale ?? ''}`
    if (assetsCache !== null && assetsCache.key === key) {
      return { ok: true, value: assetsCache.value, revision, cached: true }
    }
    if (assetsInflight !== null && assetsInflight.locale === locale) return assetsInflight.promise!
    const at = revision
    const ticket: Ticket<AssetsAnswer> = { locale, promise: null }
    assetsInflight = ticket
    ticket.promise = (async (): Promise<AssetsAnswer> => {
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
    return ticket.promise!
  }

  /**
   * Queue one capture as a pending proposal.
   *
   * The only write this route performs is `nebis import --draft --write`. It
   * never passes `--force`, never accepts a path, and never merges: the
   * proposal it creates still goes through the ordinary review gate.
   */
  const capture = async (input: unknown, locale: string | null = null): Promise<PanelAnswer> => {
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

  const trace = async (ref: unknown, locale: string | null = null): Promise<PanelAnswer> => {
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
  const proposal = async (id: unknown, locale: string | null = null): Promise<PanelAnswer> => {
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
  const explain = async (id: unknown, locale: string | null = null): Promise<PanelAnswer> => {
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
  const team = async (): Promise<TeamAnswer> => {
    if (ledger === null) return { ok: true, value: { configured: false } }
    let text: string
    try {
      text = fs.readFileSync(ledger, 'utf8')
    } catch (err: unknown) {
      const detail = err as { code?: unknown; message?: unknown }
      return { ok: false, error: `could not read the team ledger (${detail.code ?? detail.message}): ${ledger}`, code: null }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (err: unknown) {
      return { ok: false, error: `the team ledger is not valid JSON (${(err as { message?: unknown }).message}): ${ledger}`, code: null }
    }
    if (parsed === null || typeof parsed !== 'object' || (parsed as { format?: unknown }).format !== LEDGER_FORMAT) {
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
  const action = async ({ action: verb, id, reason }: ActionInput, locale: string | null = null): Promise<PanelAnswer> => {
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
      if (safeAction_ === 'accept') {
        const pendingRows = (reportCache?.value as { gate?: { pending?: { rows?: unknown[] } } } | null | undefined)?.gate?.pending?.rows
        assistant.accepted(safe, result.value, pendingRows?.find((row) => (row as { id?: unknown }).id === safe))
      }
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
        [PANEL_ROUTES.report]: async (request: PanelRequest) => {
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          return json(await report(safeLocale(body?.locale)))
        },
        // The same asset document the standalone page is built from. Read-only,
        // one language per answer, and keyed by revision on the host side.
        [PANEL_ROUTES.assets]: async (request: PanelRequest) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await assets(safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        // A capture only ever becomes a pending proposal. `--force` is not in
        // the argv and the document is fenced by `safeCaptureInput` above.
        [PANEL_ROUTES.capture]: async (request: PanelRequest) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          if (!/^application\/json(?:\s*;|$)/i.test(request?.headers?.get('content-type') ?? '')) {
            return json({ ok: false, error: 'JSON required', code: 415 }, 415)
          }
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await capture(body, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : answer.code === 403 ? 403 : 200)
        },
        [PANEL_ROUTES.trace]: async (request: PanelRequest) => {
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await trace(body?.ref, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        // The summary a human approves, and the two actions that can follow it.
        [PANEL_ROUTES.proposal]: async (request: PanelRequest) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await proposal(body?.id, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        // The same fence as `proposal`: one proposal id, read-only, same origin.
        [PANEL_ROUTES.explain]: async (request: PanelRequest) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const body = await readBody(request)
          if (body === null) return json({ ok: false, error: 'body is not JSON', code: 400 }, 400)
          const answer = await explain(body?.id, safeLocale(body?.locale))
          return json(answer, answer.ok ? 200 : answer.code === 400 ? 400 : 200)
        },
        [PANEL_ROUTES.team]: async (request: PanelRequest) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          const answer = await team()
          return json(answer)
        },
        [PANEL_ROUTES.shortcut]: async (request: PanelRequest) => {
          if (!sameOrigin(request)) return json({ ok: false, error: 'this route is same-origin only', code: 403 }, 403)
          if (!/^application\/json(?:\s*;|$)/i.test(request?.headers?.get('content-type') ?? '')) {
            return json({ ok: false, error: 'JSON required', code: 415 }, 415)
          }
          const body = (await readBody(request)) as Record<string, unknown>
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
                const op = body.op as string
                const fields = op === 'governInspect' ? ['ids']
                  : ['governPreview', 'correctionPreview'].includes(op) ? ['decision']
                    : ['correctionConfirm', 'governConfirm'].includes(op) ? ['token'] : []
                if (Object.keys(body).some((key) => !['op', 'locale', ...fields].includes(key)) ||
                    (body.locale != null && !safeLocale(body.locale))) {
                  return json({ ok: false, error: 'Invalid shortcut arguments', code: 400 }, 400)
                }
                const answer = op === 'governConfirm' ? await assistant.govern(body.token)
                  : await shortcutDispatch[op](...fields.map((key) => body[key]))
                if (answer.ok && ['correctionConfirm', 'governConfirm'].includes(op)) revision += 1
                // 不把旧内核帮助、文件路径或错误输出传给任务与知识面板。
                if (!answer.ok) return json({ ok: false, errorKey: op.startsWith('govern') ? 'gov.staleReview'
                  : op === 'correctionPreview' ? 'quick.failed' : fields.length ? 'task.stale' : 'quick.unavailable' })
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
          } catch (error: unknown) {
            return json({ ok: false, error: String((error as { message?: unknown }).message ?? error).slice(0, 400) })
          }
        },
        [PANEL_ROUTES.action]: async (request: PanelRequest) => {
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
