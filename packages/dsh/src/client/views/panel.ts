import { ACTION_ROUTE, EXPLAIN_ROUTE, MAX_OUTCOMES, POLL_ERROR_MS, POLL_MS, REPORT_ROUTE, REVISION_ROUTE, TEAM_ROUTE, TRACE_ROUTE } from '../constants.js'
import { React, h } from '../host.js'
import { failure, fill, formatters, num, ownElement, readAssets, readSummary, readToday, request, reveal, rowShown, sameMeta, slugOf, word, wrongLanguage } from '../store.js'
import type { ActionKind, Filter, LocaleOf, Meta, Outcome, OutcomeValue, OpenKind, PendingRow, Report, Store, TeamDoc, Trace, Translator, WhyValue } from '../store.js'
import { CSS } from '../styles.js'
import { AssetsPage } from './assets.js'
import { ChainLookup, ChainPanel, Recent, Team } from './chains.js'
import { Collapsible, Section } from './common.js'
import { Flow, Outcomes, Summary } from './flow.js'
import { ActionDrawer, ByTool, Pending, Refusals, VerdictFilter, shortcutButton, shortcutControls } from './proposals.js'
import { TurnReceipt } from './shortcuts.js'
import { Navigation, Shortcuts, Workspace } from './workspace.js'

    export interface PanelProps {
      t: Translator
      store: Store
      localeOf: LocaleOf
    }

    export interface IconProps {
      size?: number
    }

    interface ChainOptions {
      push?: boolean
      back?: string[] | null
    }

    interface ActionBody {
      action: string
      id: string
      reason?: string
      locale?: string | null
    }

    export function Panel(props: PanelProps) {
      const { t, store, localeOf } = props
      const state = React.useSyncExternalStore(store.subscribe, store.get, store.get)

      React.useEffect(() => {
        let stopped = false
        let timer: ReturnType<typeof setTimeout> | null = null
        let lastRevision: number | null | undefined = null
        let lastLocale: string | null = null
        // Backoff on a bad answer: a broken install must not become a page that
        // retries five times a second forever.
        let failures = 0
        let ticks = 0
        // Answers in a language nobody asked for. One is a race (a document for
        // the previous language was still being read); three in a row is a
        // kernel that is not doing what it was asked.
        let mismatches = 0
        // Whether the last report read failed. A banner that a healthy *revision*
        // poll clears would leave a page showing old numbers with nothing to
        // say so, so the banner stays until a report is actually read.
        let reportFailed = false
        let poll = 0
        const clearReceipt = () => {
          const { meta } = store.get()
          if (meta?.receipt) store.set({ meta: { ...meta, receipt: null } })
        }

        const schedule = (ms: number) => {
          if (stopped) return
          if (timer !== null) clearTimeout(timer)
          timer = setTimeout(tick, ms)
        }

        const tick = async () => {
          if (stopped) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            schedule(POLL_ERROR_MS)
            return
          }
          const current = store.get()
          const requestId = ++poll
          try {
            const revision = await request<Meta>(REVISION_ROUTE)
            if (stopped || poll !== requestId) return
            if (!revision.ok) {
              clearReceipt()
              failures += 1
              store.set({ phase: current.report === null ? 'error' : 'ready', ...failure(revision, 'error.noRevision') })
              schedule(POLL_ERROR_MS)
              return
            }
            const meta = revision.value ?? {}
            // A poll that says nothing new must not re-render the page: the
            // whole tree would be rebuilt every 1.5 s for an integer that did
            // not move.
            const previous = store.get().meta
            // 操作回包可能比已发出的轮询更新，不能用旧快照覆盖刚确认的模式。
            if (meta.assistant && previous?.assistant && current.meta?.assistant !== previous.assistant &&
                meta.root === previous.root && meta.assistant.scope === previous.assistant.scope &&
                meta.assistant.version <= previous.assistant.version) meta.assistant = previous.assistant
            if (!sameMeta(meta, previous)) {
              // The first metadata answer is not a scope change: the reader may
              // already have navigated while it was loading. Reset only when a
              // store this page was showing has actually been replaced.
              const changed = previous != null && (meta.root !== previous.root || meta.assistant?.scope !== previous?.assistant?.scope)
              store.set({ meta, ...(changed ? {
                today: null, shortcut: null, page: 'assets', knowledgeView: 'search', savedPanels: {},
                assets: null, assetsAttemptKey: null, assetsLoadingKey: null, assetsError: null, assetsErrorKey: null,
                assetTab: 'assets', assetCat: 'all', assetKind: 'all', assetQuery: '', assetOpen: {}, assetDeferred: {},
                assetEdits: {}, assetCapture: null, assetDigest: false, assetToast: null, assetBusy: false,
              } : {}) })
            }
            const now = store.get()
            // Three reasons to refetch: the store moved, the page is cold, or
            // there is no watcher to move the revision at all — the third is
            // what stops a store that cannot be watched from freezing the page
            // forever. A report that failed needs no clause of its own: it is
            // deliberately not recorded as the revision it describes, so the
            // next tick still sees a gap.
            const periodic = meta.watching === false && ticks % 4 === 0
            ticks += 1
            // The language is part of the answer: the sentences in the document
            // are written in the reader's language, so a report fetched for one
            // language cannot answer a question asked in another.
            const locale = localeOf()
            const due =
              meta.revision !== lastRevision || now.report === null || periodic || locale !== lastLocale
            if (due) {
              const report = await request<Report>(REPORT_ROUTE, locale === null ? {} : { locale })
              if (stopped || poll !== requestId) return
              if (report.ok && wrongLanguage(report.value, locale)) {
                // Not shown, and not recorded as the current answer, so the
                // next tick asks again rather than settling for a document
                // written for somebody else.
                mismatches += 1
                if (mismatches >= 3) {
                  failures += 1
                  store.set({ phase: now.report === null ? 'error' : 'ready', error: null, errorKey: 'error.language' })
                }
              } else if (report.ok) {
                mismatches = 0
                reportFailed = false
                // The revision the answer *describes*, not the one asked at: a
                // throttled answer describes an older revision, and recording the
                // request's revision would stop the next poll noticing the gap.
                lastRevision = typeof report.revision === 'number' ? report.revision : meta.revision
                lastLocale = locale
                // A filter whose proposals are gone is turned off rather than left
                // to greet the next ones with "nothing matches": the reader set it
                // for a list that no longer exists.
                const before = store.get()
                const fresh = report.value?.gate?.pending?.rows ?? []
                const stale =
                  before.filter !== 'all' &&
                  !fresh.some((row) => rowShown(row, before.filter) || row?.id === before.action?.id || row?.id === before.traceFor)
                store.set({ phase: 'ready', report: report.value, error: null, errorKey: null, ...(stale ? { filter: 'all' } : {}) })
                failures = 0
                // A panel whose proposal has left the table is not taken away
                // from the reader: its document is read again, because what
                // became of the proposal is the answer they now need.
                const open = store.get().action
                if (open !== null && open.kind === 'approve' && !open.busy && !open.loading && open.checked !== true) {
                  const stillWaiting = (report.value?.gate?.pending?.rows ?? []).some((row) => row?.id === open.id)
                  if (!stillWaiting) {
                    store.set({ action: { ...open, loading: true } })
                    void readSummary(store, localeOf, open.id, { recheck: true })
                  }
                }
              } else {
                // A kernel refusal ("no store yet") is a state to render, not a
                // blank page: keep any report already on screen and show why. The
                // revision is deliberately *not* recorded, so the next tick retries
                // — one bad minute used to freeze the page until the store changed.
                failures += 1
                reportFailed = true
                store.set({ phase: now.report === null ? 'error' : 'ready', ...failure(report, 'error.reportFailed') })
              }
            } else if (!reportFailed && (now.error !== null || now.errorKey !== null || now.phase !== 'ready')) {
              // A healthy poll clears a banner left by an earlier failure — a
              // revision route that answered again, or a store that appeared.
              // It does not clear the banner of a report that is still the old
              // one: that would be a page showing stale numbers as current.
              store.set({ phase: now.report === null ? 'loading' : 'ready', error: null, errorKey: null })
            }
            // The asset library follows the same revision the report does. The
            // helper's attempt key keeps a failed read to one spawn per revision.
            if (!stopped) void readAssets(store, localeOf, lastRevision ?? meta.revision)
            if (!stopped && meta.assistant && (due || now.today?.date !== new Date().toDateString() || meta.due !== previous?.due)) {
              void readToday(store, localeOf, lastRevision ?? meta.revision)
            }
            schedule(failures > 0 ? POLL_ERROR_MS : POLL_MS)
          } catch (err) {
            if (stopped || poll !== requestId) return
            clearReceipt()
            failures += 1
            store.set({ phase: current.report === null ? 'error' : 'ready', error: String((err as { message?: unknown } | null | undefined)?.message || err), errorKey: null })
            schedule(POLL_ERROR_MS)
          }
        }

        // Coming back to the tab is a reason to ask now, not to wait out the timer:
        // the page may have been hidden for hours.
        const onVisibility = () => {
          if (stopped) return
          if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
          if (timer !== null) clearTimeout(timer)
          clearReceipt()
          tick()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)

        tick()
        return () => {
          stopped = true
          if (timer !== null) clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [store])

      /** Hand keyboard focus back to the control that opened a panel of this kind. */
      const restoreFocus = (kind: OpenKind) => {
        const usable = (node: HTMLElement | null | undefined): node is HTMLElement => node !== null && node !== undefined && node.isConnected !== false && typeof node.focus === 'function'
        const node = store.opener(kind)
        if (usable(node)) {
          node.focus()
          return
        }
        // A chain opened from inside a summary, whose own control is gone with
        // the document it was in, returns to the control that opened the summary.
        if (kind === 'chain') {
          const under = store.opener('action')
          if (usable(under)) under.focus()
        }
      }

      /** Read the document a human approves, or what became of its proposal. */
      const read = (id: string, options: { recheck?: boolean } | undefined = undefined) => readSummary(store, localeOf, id, options)

      /** Start an action on one proposal, or close the one already open. */
      const openAction = (kind: ActionKind, id: string, opener: HTMLElement | null) => {
        const current = store.get()
        // The same control again closes what it opened. A *different* control
        // on the same row switches the panel, because closing it would throw
        // away a document the reader is in the middle of.
        if (current.action !== null && current.action.id === id && current.action.kind === kind) {
          closeAction()
          return
        }
        store.rememberOpener('action', opener)
        store.set({
          action: {
            kind,
            id,
            summary: null,
            loading: kind === 'approve',
            // A write already in flight for this proposal is still in flight: the
            // kernel has not answered yet, and switching panels must not make a
            // second write look possible.
            busy: current.action !== null && current.action.id === id && current.action.busy === true,
            error: null,
            errorKey: null,
            // A reason already written for this proposal comes back with it.
            reason: (current.reasons ?? {})[id] ?? '',
          },
          trace: null,
          traceError: null,
          traceErrorKey: null,
          tracing: false,
          traceFor: null,
        })
        if (kind === 'approve') void read(id)
      }

      const retryAction = () => {
        const action = store.get().action
        if (action === null || action.kind !== 'approve') return
        store.set({ action: { ...action, loading: true, error: null, errorKey: null } })
        void read(action.id)
      }

      const closeAction = () => {
        if (store.get().action === null) return
        store.set({ action: null })
        restoreFocus('action')
      }

      /** Apply or refuse, with whatever the human confirmed. */
      const runAction = async () => {
        const action = store.get().action
        if (action === null || action.busy) return
        // A refusal without a reason would be stored as the word `manual`.
        if (action.kind === 'reject' && action.reason.trim() === '') return
        store.set({ action: { ...action, busy: true, error: null, errorKey: null } })
        // What goes on the wire is a verb, an id and a language; a refusal adds
        // the human's sentence and nothing else. In particular there is no way
        // to ask the kernel to skip its own gate.
        const body: ActionBody = { action: action.kind === 'approve' ? 'accept' : 'reject', id: action.id }
        if (action.kind === 'reject') body.reason = action.reason
        if (localeOf() !== null) body.locale = localeOf()
        try {
          const answer = await request<OutcomeValue>(ACTION_ROUTE, body)
          const current = store.get().action
          const stillOpen = current !== null && current.id === action.id
          if (answer.ok) {
            // The kernel did it. The panel closes, and the outcome moves to a
            // place that outlives the row: the proposal leaves the table on the
            // next report, and whatever the kernel warned about has to stay
            // readable after it does. That is true even if the panel was closed
            // while the kernel was working — a merge that happened is not
            // undone by the reader looking away, and its warning is not dropped.
            const value = answer.value ?? {}
            const warned = [value.rollbackWarning, value.shadowWarning].some(
              (warning) => typeof warning === 'string' && warning !== '',
            )
            // The next stop is the next row the reader can actually see: under a
            // filter, a neighbour that is hidden is no neighbour.
            const state = store.get()
            const rows = (state.report?.gate?.pending?.rows ?? []).filter((row) => rowShown(row, state.filter) || row?.id === action.id)
            const at = rows.findIndex((row) => row?.id === action.id)
            const next = at < 0 ? null : rows[at + 1] ?? rows[at - 1] ?? null
            // A result that has to be read — a warning, or nothing left to
            // act on — takes focus. A plain one leaves the reader where they
            // were, on the next row.
            const outcome: Outcome = { kind: action.kind, id: action.id, value, reason: action.reason, focus: warned || next === null }
            store.set({
              action: stillOpen ? null : current,
              outcomes: [outcome, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            }, { knowledgeChanged: action.kind === 'approve' })
            if (!outcome.focus) {
              const node = ownElement(`nb-review-${slugOf(next!.id)}`)
              if (node !== null && typeof node.focus === 'function') node.focus()
            }
            return
          }
          // The reader closed the panel, or switched it to the other verb on the
          // same proposal, while the kernel was deciding. A write that did not
          // happen is still something they asked for, so its refusal is kept with
          // the outcomes rather than dropped because nobody was looking.
          if (!stillOpen || current!.kind !== action.kind) {
            const sentence = typeof answer.error === 'string' ? answer.error : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'act.refused')
            const failed: Outcome = { kind: action.kind, id: action.id, value: {}, reason: action.reason, failed: true, error: sentence, focus: true }
            store.set({
              action: stillOpen ? { ...current, busy: false } : current,
              outcomes: [failed, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            })
            return
          }
          // A refusal from the kernel is an answer, not a failure of the page:
          // the sentence it refused with is what the reader needs.
          store.set({ action: { ...current, busy: false, ...failure(answer, 'act.refused') } })
        } catch (err) {
          const current = store.get().action
          const message = String((err as { message?: unknown } | null | undefined)?.message || err)
          if (current === null || current.id !== action.id || current.kind !== action.kind) {
            const failed: Outcome = { kind: action.kind, id: action.id, value: {}, reason: action.reason, failed: true, error: message, focus: true }
            store.set({
              action: current === null ? null : { ...current, busy: false },
              outcomes: [failed, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            })
            return
          }
          store.set({ action: { ...current, busy: false, error: message, errorKey: null } })
        }
      }

      /**
       * Ask the kernel why one proposal is not moving, or stop asking.
       *
       * One at a time: the answer belongs to one proposal, and a second question
       * while the first is still being read would replace it without the reader
       * asking for that.
       */
      const openWhy = () => {
        const action = store.get().action
        if (action === null) return
        const current = store.get().why
        if (current !== null && current.id === action.id) {
          store.set({ why: null })
          return
        }
        store.set({ why: { id: action.id, loading: true, value: null, error: null } })
        void (async () => {
          try {
            const body = localeOf() === null ? { id: action.id } : { id: action.id, locale: localeOf() }
            const answer = await request<WhyValue>(EXPLAIN_ROUTE, body)
            const open = store.get().why
            if (open === null || open.id !== action.id) return
            if (answer.ok) {
              store.set({ why: { id: action.id, loading: false, value: answer.value, error: null } })
            } else {
              const sentence =
                typeof answer.error === 'string'
                  ? answer.error
                  : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'act.refused')
              store.set({ why: { id: action.id, loading: false, value: null, error: sentence } })
            }
          } catch (err) {
            const open = store.get().why
            if (open === null || open.id !== action.id) return
            store.set({ why: { id: action.id, loading: false, value: null, error: String((err as { message?: unknown } | null | undefined)?.message || err) } })
          }
        })()
      }

      /** Read the team account, or read it again. */
      const loadTeam = () => {
        store.set({ team: { loading: true, value: null, error: null } })
        void (async () => {
          try {
            const answer = await request<TeamDoc>(TEAM_ROUTE)
            if (answer.ok) {
              store.set({ team: { loading: false, value: answer.value, error: null } })
            } else {
              const sentence =
                typeof answer.error === 'string'
                  ? answer.error
                  : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'error.reportFailed')
              store.set({ team: { loading: false, value: null, error: sentence } })
            }
          } catch (err) {
            store.set({ team: { loading: false, value: null, error: String((err as { message?: unknown } | null | undefined)?.message || err) } })
          }
        })()
      }

      const setReason = (reason: string) => {
        const action = store.get().action
        if (action === null) return
        // Kept by id as well, so looking at where a proposal came from does
        // not throw away the sentence already written for it.
        store.set({ action: { ...action, reason }, reasons: { ...(store.get().reasons ?? {}), [action.id]: reason } })
      }

      const openTrace = (ref: string, opener: HTMLElement | null) => {
        // The same row twice closes it: the trace opens in place, under the row
        // that asked for it, so it keeps the context it belongs to.
        if (store.get().traceFor === ref) {
          closeTrace()
          return
        }
        store.rememberOpener('trace', opener)
        store.set({ tracing: true, trace: null, traceFor: ref, traceError: null, traceErrorKey: null, action: null })
        void (async () => {
          try {
            const answer = await request<Trace>(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
            // The reader may have moved to another row while this was read; an
            // answer for a row that is no longer open is not shown under it.
            if (store.get().traceFor !== ref) return
            if (answer.ok) store.set({ tracing: false, trace: answer.value, traceError: null, traceErrorKey: null })
            else store.set({ tracing: false, trace: null, ...failure(answer, 'error.traceFailed') })
          } catch (err) {
            if (store.get().traceFor !== ref) return
            store.set({ tracing: false, trace: null, traceError: String((err as { message?: unknown } | null | undefined)?.message || err), traceErrorKey: null })
          }
        })()
      }

      const closeTrace = () => {
        store.set({ trace: null, traceError: null, traceErrorKey: null, tracing: false, traceFor: null })
        restoreFocus('trace')
      }

      const dismissOutcome = (id: string) => {
        store.set({ outcomes: (store.get().outcomes ?? []).filter((outcome) => outcome.id !== id) })
      }

      /**
       * Open a chain by name: a proposal id, a skill name or a session id.
       *
       * Which kind it is, is the kernel's to decide — the page only asks, and
       * the same route answers all three. `push` keeps the chain that was open,
       * so a reader who went from a session to the proposal that cites it can
       * go back.
       */
      const openChain = (ref: string, { push = false, back = null }: ChainOptions = {}) => {
        const current = store.get().chain
        // The way back is a list of refs, newest last, and a chain that is gone
        // back to is read again rather than restored from a snapshot: what it
        // says may have changed while the reader was somewhere else.
        const trail =
          back !== null
            ? back
            : push && current !== null && current.trace !== null
              ? [...current.back, current.ref].slice(-10)
              : []
        store.set({ chain: { ref, page: store.get().page, trace: null, loading: true, error: null, errorKey: null, back: trail } })
        void (async () => {
          try {
            const answer = await request<Trace>(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
            const chain = store.get().chain
            if (chain === null || chain.ref !== ref) return
            if (answer.ok) store.set({ chain: { ...chain, trace: answer.value, loading: false, error: null, errorKey: null } })
            else store.set({ chain: { ...chain, trace: null, loading: false, ...failure(answer, 'error.traceFailed') } })
          } catch (err) {
            const chain = store.get().chain
            if (chain === null || chain.ref !== ref) return
            store.set({ chain: { ...chain, trace: null, loading: false, error: String((err as { message?: unknown } | null | undefined)?.message || err), errorKey: null } })
          }
        })()
      }

      /** Open a chain from a control on the page, remembering which one. */
      const chainFrom = (ref: string, opener: HTMLElement | null, options: ChainOptions | undefined = undefined) => {
        store.rememberOpener('chain', opener)
        openChain(ref, options)
      }

      const closeChain = () => {
        if (store.get().chain === null) return
        store.set({ chain: null })
        restoreFocus('chain')
      }

      const backChain = () => {
        const chain = store.get().chain
        if (chain === null || chain.back.length === 0) return
        const previous = chain.back[chain.back.length - 1]
        openChain(previous, { back: chain.back.slice(0, -1) })
      }

      const retryChain = () => {
        const chain = store.get().chain
        if (chain === null) return
        openChain(chain.ref, { back: chain.back })
      }

      const submitChain = () => {
        const ref = String(store.get().chainQuery ?? '').trim()
        if (ref === '') return
        store.rememberOpener('chain', ownElement('nb-chain-ref'))
        openChain(ref)
      }

      const setFilter = (filter: Filter) => store.set({ filter })

      /** The refusal a blocked summary offers, for the proposal it is showing. */
      const refuseFromSummary = (id: string) => openAction('reject', id, store.opener('action'))

      const report = state.report
      const meta = state.meta ?? {}
      const live = Boolean(meta.watching)
      const pendingRows = Array.isArray(report?.gate?.pending?.rows) ? report.gate.pending.rows : []
      const retention = report?.retention ?? {}
      const rejectedTotal = num(report?.gate?.rejected?.total)
      const errorText = state.errorKey !== null ? t(state.errorKey) : state.error
      const outcomes = Array.isArray(state.outcomes) ? state.outcomes : []
      // Failures were stored as a sentence or as a key; this is where a key
      // becomes the reader's language.
      const traceError = state.traceErrorKey !== null ? t(state.traceErrorKey) : state.traceError
      const actionError =
        state.action === null ? null : state.action.errorKey !== null ? t(state.action.errorKey) : state.action.error
      // An action whose proposal is no longer waiting has no row to hang
      // under; it is drawn on its own rather than dropped.
      const actingRow = state.action === null ? null : pendingRows.find((row) => row?.id === state.action?.id) ?? null
      const orphaned = state.action !== null && actingRow === null
      const pending = report?.gate?.pending ?? {}
      const scope = (report?.store?.scope ?? meta.assistant?.scope) === 'project' ? 'project' : 'user'
      // A project command run somewhere else acts on another store; the page says
      // where, because the reader is not necessarily in that directory.
      const projectNote = scope === 'project' ? fill(t('next.inProject'), { label: report?.project?.label || t('next.projectDir') }) : null
      const passable = num(pending.wouldPass)
      const refusedNow = num(pending.refused)
      const filter = state.filter === 'pass' || state.filter === 'refused' ? state.filter : 'all'
      // A filter nobody needs is noise: it appears when the two verdicts are
      // mixed, or when the list is long enough to need narrowing.
      const showFilter = filter !== 'all' || pendingRows.length > 4 || (passable > 0 && refusedNow > 0)
      const chain = state.chain?.page === state.page && (state.page !== 'knowledge' || state.knowledgeView === 'source') ? state.chain : null
      const recentRows = Array.isArray(report?.gate?.recent?.rows) ? report.gate.recent.rows : []
      const controls = shortcutControls(store, localeOf, restoreFocus)
      const modern = !!meta.assistant
      const assetPage = modern && state.page === 'assets'
      const reloadAssets = () => readAssets(store, localeOf, store.get().meta?.revision ?? 1, true)
      const inbox = !modern || state.page === 'inbox'
      const activity = !modern || state.page === 'activity'
      const sources = !modern || (state.page === 'knowledge' && state.knowledgeView === 'source')
      const scopeLabel = [t(`scope.${meta.assistant?.scope ?? scope}`), scope === 'project' && report?.project?.label].filter(Boolean).join(' · ')
      const shortcuts = meta.assistant ? h(Shortcuts, {
        t, state, controls, scopeLabel,
        onReset: () => setFilter('all'),
        onRetry: () => readToday(store, localeOf, meta.revision, true),
        onReview: (row: PendingRow, opener: HTMLElement | null) => {
          store.set({ shortcut: null })
          if (state.action?.id === row.id && state.action.kind === 'approve') reveal(ownElement(`nb-drawer-${slugOf(row.id)}`))
          else openAction('approve', row.id, opener)
        },
      }) : null
      const modeOpen = ['mode', 'confirm'].includes(state.shortcut?.view ?? '')

      return h(
        'div',
        { className: 'nb-page' },
        h('style', null, CSS),
        h(
          'div',
          { className: modern ? 'nb-inner nb-hub' : 'nb-inner' },
          h(
            'header',
            { className: 'nb-head' },
            h('h1', { className: 'nb-title' }, h(Icon, { size: 21 }), t('title'), h('span', { className: 'nb-sub' }, t(assetPage ? 'assets.title' : modern ? 'home.title' : 'subtitle'))),
            meta.assistant ? shortcutButton(t(`mode.${meta.assistant.mode ?? 'manual'}`), modeOpen ? controls.close : controls.toggle('mode'), {
              className: 'nb-btn nb-mode', 'aria-expanded': modeOpen ? 'true' : 'false', 'aria-controls': modeOpen ? 'nb-shortcut' : undefined,
              disabled: !!state.shortcut?.writing, title: t('mode.title'),
            }) : null,
            modern ? shortcutButton(t('quick.doctor'), controls.toggle('doctor'), {
              className: 'nb-btn nb-diagnose', disabled: !!state.shortcut?.writing,
              'aria-expanded': state.shortcut?.view === 'doctor',
            }) : null,
            h(
              'div',
              { className: 'nb-meta', title: meta.error ?? undefined, role: 'status', 'aria-live': 'polite' },
              h('span', { className: live && !errorText ? 'nb-dot' : 'nb-dot nb-dot--off' }),
              errorText ? t('state.failed') : live ? t('state.live') : t('state.polling'),
              report ? h('span', null, fill(t('state.updated'), { t: formatters.time(report.generatedAt) })) : null,
            ),
          ),
          modern ? h(Navigation, { state, t, controls }) : null,
          modern && inbox ? h(TurnReceipt, { t, receipt: meta.receipt, controls, writing: state.shortcut?.writing, version: state.today?.value }) : null,
          // Why the page is not live, when the Host could not watch the store:
          // "polling" is the fallback, not the whole story.
          meta.error ? h('p', { className: 'nb-note nb-note--quiet' }, formatters.text(meta.error, 300)) : null,
          errorText !== null
            ? h(
                'div',
                { className: 'nb-error', role: 'alert' },
                h('div', { style: { fontWeight: 600 } }, report === null ? t('error.title') : t('error.stale')),
                h('div', null, formatters.text(errorText, 400)),
                report === null ? h('div', { className: 'nb-note' }, t('error.hint')) : null,
              )
            : null,
          state.phase === 'loading' && report === null && inbox
            ? h(
                'div',
                { className: 'nb-skeleton', 'aria-busy': 'true', 'aria-label': t('loading') },
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
              )
            : null,
          assetPage
            ? h(AssetsPage, {
                store, state, t,
                openAction, runAction, closeAction, retryAction, setReason,
                why: state.why, openWhy, refuseFromSummary, pendingRows,
                outcomes, dismissOutcome, actionError, reload: reloadAssets,
              })
            : report || modern
            ? h(
                React.Fragment,
                null,
                inbox ? h(Summary, {
                  report,
                  t,
                  shortcuts,
                  running: meta.assistant && meta.assistant.phase !== 'idle',
                  mergedHere: outcomes.some((outcome) => outcome.kind === 'approve' && outcome.failed !== true),
                  scope,
                  note: projectNote,
                }) : h(Workspace, { state, controls, scopeLabel, t }),
                h('div', { hidden: !inbox },
                  h(Outcomes, { outcomes, t, onDismiss: dismissOutcome }),
                  pendingRows.length > 0
                    ? h(
                        'div',
                        { className: 'nb-work' },
                        showFilter ? h(VerdictFilter, {
                          t,
                          value: filter,
                          counts: { all: num(pending.total), pass: passable, refused: refusedNow },
                          onChange: setFilter,
                        }) : null,
                        h(Pending, {
                          rows: pendingRows,
                          t,
                          onTrace: openTrace,
                          onAction: openAction,
                          active: state.traceFor,
                          trace: state.trace,
                          tracing: state.tracing,
                          traceError,
                          error: actionError,
                          action: state.action,
                          filter,
                          onReason: setReason,
                          onConfirm: runAction,
                          onCancel: closeAction,
                          onRetry: retryAction,
                          onRefuse: refuseFromSummary,
                          onChain: (ref, opener) => chainFrom(ref, opener),
                          why: state.why,
                          onWhy: openWhy,
                        }),
                      )
                    : null,
                  orphaned
                    ? h(
                        'section',
                        { className: 'nb-section' },
                        h(ActionDrawer, {
                          action: state.action!,
                          row: null,
                          error: actionError,
                          t,
                          onReason: setReason,
                          onConfirm: runAction,
                          onCancel: closeAction,
                          onRetry: retryAction,
                          onRefuse: refuseFromSummary,
                          onChain: (ref, opener) => chainFrom(ref, opener),
                          why: state.why,
                          onWhy: openWhy,
                        }),
                      )
                    : null,
                ),
                modern && inbox && !pendingRows.length && recentRows.length > 0 && !state.shortcut
                  ? h(Section, { title: t('recent.title') },
                      h(Recent, { recent: { rows: recentRows.slice(0, 3) }, t, onChain: chainFrom }))
                  : null,
                activity && recentRows.length > 0
                  ? h(
                      Collapsible,
                      { label: t('recent.title'), badge: String(recentRows.length), defaultOpen: pendingRows.length === 0 },
                      h(Recent, { recent: report?.gate?.recent, t, onChain: (ref, opener) => chainFrom(ref, opener) }),
                    )
                  : null,
                activity && report ? h(
                  Section,
                  { title: t('section.flow'), action: h('span', { className: 'nb-period' }, fill(t('window'), { n: formatters.count(report.days) })) },
                  h(Flow, { report, t, onChain: (ref, opener) => chainFrom(ref, opener) }),
                ) : null,
                // Anything the store holds can be traced, not only what is
                // waiting: this is where a chain is asked for by name.
                sources || chain ? h(
                  Section,
                  { title: t('chain.title') },
                  sources ? h(ChainLookup, {
                    t,
                    value: state.chainQuery ?? '',
                    onChange: (value) => store.set({ chainQuery: value }),
                    onSubmit: submitChain,
                  }) : null,
                  chain !== null
                    ? h(ChainPanel, {
                        chain,
                        t,
                        onClose: closeChain,
                        onBack: backChain,
                        onRetry: retryChain,
                        onChain: (ref, opener) => chainFrom(ref, opener, { push: true }),
                      })
                    : null,
                ) : null,
                // The team account, when one is configured. It is its own
                // section and its own document: the loop above is one machine,
                // and this is the thing many machines were merged into.
                activity ? h(
                  Section,
                  { title: t('team.title') },
                  h(Team, { team: state.team, t, onLoad: loadTeam }),
                ) : null,
                activity && report ? h(
                  'footer',
                  { className: 'nb-footer' },
                  h(
                    Collapsible,
                    {
                      label: t('section.more'),
                      // Refusals are the one thing in here a reader looks for on
                      // purpose, so the fold says whether there are any.
                      badge: rejectedTotal > 0 ? fill(t('more.refused'), { n: formatters.count(rejectedTotal) }) : null,
                    },
                    h(Section, { key: 'refusals', title: t('section.refusals') }, h(Refusals, { rejected: report.gate?.rejected ?? {}, t })),
                    Array.isArray(report.capture?.byTool) && report.capture.byTool.length > 0
                      ? h(Section, { key: 'tools', title: t('section.tools') }, h(ByTool, { rows: report.capture.byTool, t }))
                      : null,
                    report.history && report.history.days > 0
                      ? h(
                          Section,
                          { key: 'history', title: t('section.history') },
                          h(
                            'div',
                            { className: 'nb-note' },
                            fill(t('line.history'), {
                              from: formatters.day(report.history.from),
                              to: formatters.day(report.history.to),
                              records: formatters.count(report.history.records),
                              learnable: formatters.count(report.history.learnable),
                              batches: formatters.count(report.history.batches),
                              productive: formatters.count(report.history.productiveBatches),
                            }),
                          ),
                        )
                      : h(
                          Section,
                          { key: 'history', title: t('section.history') },
                          h(
                            'div',
                            { className: 'nb-empty' },
                            h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '✓'),
                            h('span', null, t('history.none')),
                          ),
                        ),
                    (report.warnings ?? []).length > 0
                      ? h(
                          Section,
                          { key: 'warnings', title: t('section.warnings') },
                          h('div', { className: 'nb-note nb-note--quiet' }, t('kernel.english')),
                          ...(report.warnings ?? []).map((line, index) => h('div', { key: index, className: 'nb-note' }, `· ${formatters.text(line, 260)}`)),
                        )
                      : null,
                  ),
                  h(
                    Collapsible,
                    { label: t('section.details') },
                    h(
                      'div',
                      { className: 'nb-kv' },
                      h('div', { className: 'nb-kv__k' }, t('details.kernel')),
                      h('div', { className: 'nb-kv__v' }, report.kernel?.version ?? '—'),
                      h('div', { className: 'nb-kv__k' }, t('details.revision')),
                      h('div', { className: 'nb-kv__v' }, formatters.count(meta.revision)),
                      h('div', { className: 'nb-kv__k' }, t('details.store')),
                      h('div', { className: 'nb-kv__v' }, formatters.text(report.store?.path, 120)),
                      h('div', { className: 'nb-kv__k' }, t('details.scope')),
                      h('div', { className: 'nb-kv__v' }, word(t, `scope.${report.store?.scope}`, report.store?.scope ?? '—')),
                      h('div', { className: 'nb-kv__k' }, t('details.generated')),
                      h('div', { className: 'nb-kv__v' }, formatters.text(report.generatedAt, 40)),
                      h('div', { className: 'nb-kv__k' }, t('details.watcher')),
                      h('div', { className: 'nb-kv__v' }, live ? t('state.live') : t('state.polling')),
                      h('div', { className: 'nb-kv__k' }, t('details.retention')),
                      h(
                        'div',
                        { className: 'nb-kv__v' },
                        fill(t('details.retentionValue'), {
                          q: formatters.count(retention.queue),
                          r: formatters.count(retention.replay),
                          b: formatters.count(retention.batches),
                          u: formatters.count(retention.usage),
                        }),
                      ),
                      h('div', { className: 'nb-kv__k' }, t('details.command')),
                      h('div', { className: 'nb-kv__v' }, `nebis report --json --scope ${report.store?.scope ?? 'user'}`),
                    ),
                    h('p', { className: 'nb-note nb-note--quiet' }, t('details.boundary')),
                    projectNote ? h('p', { className: 'nb-note nb-note--quiet' }, projectNote) : null,

                  ),
                ) : null,
              )
            : null,
        ),
      )
    }

    /**
     * The nebis brand mark: the geometry of `icon.svg` and `nebis ui`, with its
     * paint taken from the host's theme tokens. A light, dark or overridden
     * theme therefore recolours it; the brand hex values are only fallbacks for
     * a host that does not supply a token. It is drawn here rather than
     * imported so the client module keeps its no-build, no-asset-URL form.
     */
    export function Icon(props: IconProps) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 512 512', 'aria-hidden': 'true', style: { display: 'block', flex: 'none' } },
        h('rect', { width: 512, height: 512, rx: 112, style: { fill: 'var(--dsw-alias-brand-primary, #0F172A)' } }),
        h('circle', { cx: 246, cy: 256, r: 146, fill: 'none', strokeWidth: 28, style: { stroke: 'var(--dsw-alias-bg-base, #F8FAFC)' } }),
        h('circle', { cx: 246, cy: 256, r: 94, fill: 'none', strokeWidth: 26, style: { stroke: 'var(--dsw-alias-state-business-primary, #38BDF8)' } }),
        h('path', { d: 'M274 282 L332 340 L432 240', fill: 'none', strokeWidth: 58, strokeLinecap: 'square', strokeLinejoin: 'miter', strokeMiterlimit: 6, style: { stroke: 'var(--dsw-alias-brand-primary, #0F172A)' } }),
        h('path', { d: 'M282 290 L332 340 L424 248', fill: 'none', strokeWidth: 30, strokeLinecap: 'butt', strokeLinejoin: 'miter', strokeMiterlimit: 6, style: { stroke: 'var(--dsw-alias-state-warn-primary, #FBBF24)' } }),
      )
    }
