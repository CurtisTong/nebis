import { ASSETS_ROUTE, PROPOSAL_ROUTE, SHORTCUT_ROUTE, SMALL_SAMPLE } from './constants.js'



    /**
     * One POST, one JSON document. The envelope is the Host half's contract.
     *
     * A body that is not JSON is answered with a key rather than a sentence:
     * the page's own words come from the dictionary, and this function has none.
     */
    export function request(route: any, body: any = undefined) {
      return fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
        credentials: 'same-origin',
      }).then((response: any) =>
        response.json().catch(() =>
          response.ok
            ? { ok: false, errorKey: 'error.notJson' }
            : { ok: false, error: `HTTP ${response.status}` },
        ),
      )
    }

    /**
     * The page's whole state, in one subscribable object.
     *
     * `useSyncExternalStore` wants a stable snapshot, so the object is replaced on
     * every change rather than mutated. The poll loop lives in an effect so that
     * unmounting the panel (the user switches to the Conversation) stops it: a
     * panel nobody is looking at must not keep spawning kernels.
     */
    export function createStore() {
      let state: any = {
        phase: 'loading',
        report: null,
        meta: null,
        today: null,
        shortcut: null,
        page: 'assets',
        knowledgeView: 'search',
        savedPanels: {},
        // A failure is either the kernel's own sentence (`error`) or a key for
        // one of this page's (`errorKey`); nothing outside the render has the
        // dictionary, so the key is stored and the render resolves it.
        error: null,
        errorKey: null,
        trace: null,
        traceFor: null,
        traceError: null,
        traceErrorKey: null,
        tracing: false,
        // The action a human is in the middle of: which proposal, which verb,
        // the summary it is reading, and what came of it.
        action: null,
        // The reason being written for each proposal, kept by id: a reader who
        // checks where a proposal came from before refusing it must not lose
        // the sentence they already wrote.
        reasons: {},
        // What was done, newest first, until it is dismissed.
        outcomes: [],
        // The chain that was asked for by name, and what was typed to ask.
        chain: null,
        chainQuery: '',
        // Which waiting proposals the table shows: all, pass, refused.
        filter: 'all',
        // The one proposal whose kernel explanation is open, and what came back.
        why: null,
        // The team account: absent until the reader asks, because reading it is a
        // file read and most visits are about this machine.
        team: null,
        // The asset library document (`nebis ui --json`) and the page state the
        // asset view owns. `assetsAttemptKey` is the one-attempt latch: a failed
        // read is retried when the revision or language changes, not per poll.
        assets: null,
        assetsAttemptKey: null,
        assetsLoadingKey: null,
        assetsError: null,
        assetsErrorKey: null,
        assetTab: 'assets',
        assetCat: 'all',
        assetKind: 'all',
        assetQuery: '',
        assetOpen: {},
        assetDeferred: {},
        assetEdits: {},
        assetCapture: null,
        assetDigest: false,
        assetToast: null,
        assetBusy: false,
      }
      // One opener per kind of panel: a chain opened from inside a summary must
      // not take the summary's own way back.
      const openers: any = { action: null, trace: null, chain: null, shortcut: null, asset: null }
      const listeners = new Set<any>()
      return {
        get: () => state,
        subscribe(listener: any) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(patch: any, { knowledgeChanged = false }: any = {}) {
          const changed = knowledgeChanged || (patch.meta && patch.meta.revision !== state.meta?.revision)
          state = { ...state, ...patch }
          if (changed) {
            // 替换在途请求持有的对象，迟到的响应就无法再写回当前页或缓存。
            const current = state.shortcut?.view === 'search'
            const search = current ? state.shortcut : state.savedPanels.search
            if (search?.busy || search?.value) {
              const expired = { view: 'search', query: search.query, expired: true }
              if (current) state.shortcut = expired
              else state.savedPanels = { ...state.savedPanels, search: expired }
            }
          }
          for (const listener of listeners) listener()
        },
        /** The control that opened a panel of this kind, so closing it can hand focus back. */
        rememberOpener(kind: any, node: any) {
          if (kind in openers) openers[kind] = node ?? null
        },
        opener: (kind: any) => openers[kind] ?? null,
      }
    }

    /** `{name}` substitution for a localized template. */
    export function fill(template: any, params: any) {
      return String(template).replace(/\{(\w+)\}/g, (whole: any, key: any) => (params[key] === undefined ? '' : String(params[key])))
    }

    /**
     * A word from the dictionary, or the fallback when it has no such key.
     *
     * The locale service answers a missing key with the key itself, so a value
     * built from data (`risk.high`, `status.merged`) would otherwise print
     * `risk.high` on the page the first time the kernel grew a value.
     */
    export function word(t: any, key: any, fallback: any) {
      const value = t(key)
      return typeof value === 'string' && value !== '' && value !== key ? value : fallback
    }

    export const pad2 = (value: any) => String(value).padStart(2, '0')

    export const formatters = {
      percent: (value: any) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—'),
      count: (value: any) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—'),
      day: (value: any) => (typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : '—'),
      time: (value: any) => {
        if (typeof value !== 'string' || value.length < 16) return '—'
        const when = new Date(value)
        if (Number.isNaN(when.getTime())) return '—'
        const clock = `${pad2(when.getHours())}:${pad2(when.getMinutes())}`
        // A clock alone makes a report from yesterday look current.
        const now = new Date()
        const today = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate()
        return today ? clock : `${pad2(when.getMonth() + 1)}-${pad2(when.getDate())} ${clock}`
      },
      text: (value: any, max: any) => {
        const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
        const trimmed = text.replace(/\s+/g, ' ').trim()
        return max !== undefined && trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
      },
    }

    /** A finite number or 0 — the shape every count in this page takes. */
    export function num(value: any) {
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }

    /**
     * A share worth printing, or nothing.
     *
     * The denominator decides: below SMALL_SAMPLE the two numbers are printed
     * beside the bar instead, and the card says no ratio at all.
     */
    export function ratioText(ratio: any, total: any) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
      if (total < SMALL_SAMPLE) return ''
      return formatters.percent(ratio)
    }

    /** Whether a poll's meta says anything the page is not already showing. */
    export function sameMeta(a: any, b: any) {
      if (a === null || a === undefined || b === null || b === undefined) return false
      return (
        a.revision === b.revision &&
        a.watching === b.watching &&
        a.due === b.due &&
        a.scope === b.scope &&
        a.root === b.root &&
        a.error === b.error &&
        JSON.stringify(a.receipt) === JSON.stringify(b.receipt) &&
        JSON.stringify(a.assistant) === JSON.stringify(b.assistant)
      )
    }

    export async function shortcutRequest(op: any, locale: any, params: any = {}) {
      try {
        return await request(SHORTCUT_ROUTE, { op, locale, ...params })
      } catch (err: any) {
        return { ok: false, error: String(err?.message || err) }
      }
    }

    // 由报告刷新触发。无监听器时忽略生成时间，避免每次读到相同报告都再启动一次内核。
    export async function readToday(store: any, localeOf: any, revision: any, force: any = false) {
      const { meta, report, today } = store.get()
      if (!meta?.assistant) return
      const locale = localeOf()
      const date = new Date().toDateString()
      const key = JSON.stringify([date, locale, meta.root, meta.assistant.scope, revision, meta.due,
        meta.watching === false ? [report?.capture, report?.reflection, report?.gate?.pending?.total] : null])
      if (!force && today?.key === key) return
      const loading = { key, date, loading: true }
      store.set({ today: loading })
      const answer = await shortcutRequest('today', locale)
      if (store.get().today !== loading) return
      if (localeOf() !== locale) return store.set({ today: null })
      store.set({ today: { key, date, loading: false, ...(answer.ok ? { value: answer.value } : failure(answer, 'quick.failed')) } })
    }

    /**
     * Read the asset library for this revision and language.
     *
     * This is `nebis ui --json`, the same document the standalone asset page is
     * built from. The attempt key makes a failed read one attempt per revision
     * and language rather than one kernel spawn per poll; a forced read is how
     * a capture asks again immediately after its write.
     */
    export async function readAssets(store: any, localeOf: any, revision: any, force: any = false) {
      const current = store.get()
      const locale = localeOf()
      const key = JSON.stringify([
        revision,
        locale,
        current.meta?.root ?? null,
        current.meta?.assistant?.scope ?? null,
      ])
      if (!force && current.assetsAttemptKey === key) return
      if (current.assetsLoadingKey === key) return
      store.set({ assetsAttemptKey: key, assetsLoadingKey: key })
      try {
        const answer = await request(ASSETS_ROUTE, { locale })
        if (store.get().assetsLoadingKey !== key) return
        if (localeOf() !== locale) {
          store.set({ assetsLoadingKey: null, assetsAttemptKey: null })
          return
        }
        if (answer.ok) {
          store.set({ assets: answer.value, assetsLoadingKey: null, assetsError: null, assetsErrorKey: null })
        } else {
          store.set({
            assetsLoadingKey: null,
            assetsError: typeof answer.error === 'string' ? answer.error : null,
            assetsErrorKey: typeof answer.error === 'string' ? null : (typeof answer.errorKey === 'string' ? answer.errorKey : 'assets.failed'),
          })
        }
      } catch (err: any) {
        if (store.get().assetsLoadingKey === key) {
          store.set({ assetsLoadingKey: null, assetsError: String((err && err.message) || err), assetsErrorKey: null })
        }
      }
    }

    /** A document written for a reader in another language is not an answer. */
    export function wrongLanguage(value: any, locale: any) {
      return locale !== null && typeof value?.locale === 'string' && value.locale !== locale
    }

    /**
     * Whether a waiting row is one the filter shows.
     *
     * The verdict is the kernel's own field, so the filter counts and narrows
     * by it without a second opinion on what "would pass" means.
     */
    export function rowShown(row: any, filter: any) {
      const passes = row?.veto === null || row?.veto === undefined
      return filter === 'pass' ? passes : filter === 'refused' ? !passes : true
    }

    /** A failed answer as state: the kernel's own sentence, or a key for ours. */
    export function failure(answer: any, fallbackKey: any) {
      return typeof answer.error === 'string'
        ? { error: answer.error, errorKey: null }
        : { error: null, errorKey: typeof answer.errorKey === 'string' ? answer.errorKey : fallbackKey }
    }

    /** The id of the element a proposal's row is addressed by. */
    export function slugOf(id: any) {
      return String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '')
    }

    /** One of this page's own elements, by id — never another plugin's. */
    export function ownElement(id: any) {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null
      return document.getElementById(id)
    }

    /**
     * Read the document a human approves.
     *
     * Approving is a decision about a document: the page fetches the same
     * `proposal show` the terminal would print, and the button that applies it
     * only appears once that document is on screen. The same read answers a
     * second question — what became of a proposal whose row has left the table
     * while its panel was open — so it lives here, where the poll loop can
     * reach it without a dictionary.
     */
    export async function readSummary(store: any, localeOf: any, id: any, { recheck = false }: any = {}) {
      try {
        const answer = await request(PROPOSAL_ROUTE, localeOf() === null ? { id } : { id, locale: localeOf() })
        const action = store.get().action
        // The reader may have closed or switched the panel while this was read.
        if (action === null || action.id !== id || action.kind !== 'approve') return
        // `checked` marks a panel whose proposal has left the table: the read
        // that follows is asked once, not on every report that arrives after.
        const checked = recheck || action.checked === true
        if (answer.ok) {
          store.set({ action: { ...action, summary: answer.value, loading: false, checked, error: null, errorKey: null } })
        } else {
          store.set({ action: { ...action, loading: false, checked, ...failure(answer, 'error.proposalFailed') } })
        }
      } catch (err: any) {
        const action = store.get().action
        if (action === null || action.id !== id || action.kind !== 'approve') return
        const checked = recheck || action.checked === true
        store.set({ action: { ...action, loading: false, checked, error: String((err && err.message) || err), errorKey: null } })
      }
    }

    /**
     * Bring something that just opened into view and put keyboard focus in it.
     *
     * A stable function, so React calls it once per mount: an inline arrow
     * would be a new ref on every render and would take focus on every poll.
     */
    export function reveal(node: any) {
      if (node === null || node === undefined) return
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      if (typeof node.focus === 'function') node.focus({ preventScroll: true })
    }
