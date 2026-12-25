    function Panel(props) {
      const { t, store, localeOf } = props
      const state = React.useSyncExternalStore(store.subscribe, store.get, store.get)

      React.useEffect(() => {
        let stopped = false
        let timer = null
        let lastRevision = null
        let lastLocale = null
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

        const schedule = (ms) => {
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
            const revision = await request(REVISION_ROUTE)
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
              const report = await request(REPORT_ROUTE, locale === null ? {} : { locale })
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
            store.set({ phase: current.report === null ? 'error' : 'ready', error: String((err && err.message) || err), errorKey: null })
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
      const restoreFocus = (kind) => {
        const usable = (node) => node !== null && node !== undefined && node.isConnected !== false && typeof node.focus === 'function'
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
      const read = (id, options) => readSummary(store, localeOf, id, options)

      /** Start an action on one proposal, or close the one already open. */
      const openAction = (kind, id, opener) => {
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
        const body = { action: action.kind === 'approve' ? 'accept' : 'reject', id: action.id }
        if (action.kind === 'reject') body.reason = action.reason
        if (localeOf() !== null) body.locale = localeOf()
        try {
          const answer = await request(ACTION_ROUTE, body)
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
            // act on — takes focus. A plain one leaves the reader where
            // they were, on the next row.
            const outcome = { kind: action.kind, id: action.id, value, reason: action.reason, focus: warned || next === null }
            store.set({
              action: stillOpen ? null : current,
              outcomes: [outcome, ...(store.get().outcomes ?? [])].slice(0, MAX_OUTCOMES),
            }, { knowledgeChanged: action.kind === 'approve' })
            if (!outcome.focus) {
              const node = ownElement(`nb-review-${slugOf(next.id)}`)
              if (node !== null && typeof node.focus === 'function') node.focus()
            }
            return
          }
          // The reader closed the panel, or switched it to the other verb on the
          // same proposal, while the kernel was deciding. A write that did not
          // happen is still something they asked for, so its refusal is kept with
          // the outcomes rather than dropped because nobody was looking.
          if (!stillOpen || current.kind !== action.kind) {
            const sentence = typeof answer.error === 'string' ? answer.error : t(typeof answer.errorKey === 'string' ? answer.errorKey : 'act.refused')
            const failed = { kind: action.kind, id: action.id, value: {}, reason: action.reason, failed: true, error: sentence, focus: true }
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
          const message = String((err && err.message) || err)
          if (current === null || current.id !== action.id || current.kind !== action.kind) {
            const failed = { kind: action.kind, id: action.id, value: {}, reason: action.reason, failed: true, error: message, focus: true }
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
            const answer = await request(EXPLAIN_ROUTE, body)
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
            store.set({ why: { id: action.id, loading: false, value: null, error: String((err && err.message) || err) } })
          }
        })()
      }

      /** Read the team account, or read it again. */
      const loadTeam = () => {
        store.set({ team: { loading: true, value: null, error: null } })
        void (async () => {
          try {
            const answer = await request(TEAM_ROUTE)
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
            store.set({ team: { loading: false, value: null, error: String((err && err.message) || err) } })
          }
        })()
      }

      const setReason = (reason) => {
        const action = store.get().action
        if (action === null) return
        // Kept by id as well, so looking at where a proposal came from does
        // not throw away the sentence already written for it.
        store.set({ action: { ...action, reason }, reasons: { ...(store.get().reasons ?? {}), [action.id]: reason } })
      }

      const openTrace = (ref, opener) => {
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
            const answer = await request(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
            // The reader may have moved to another row while this was read; an
            // answer for a row that is no longer open is not shown under it.
            if (store.get().traceFor !== ref) return
            if (answer.ok) store.set({ tracing: false, trace: answer.value, traceError: null, traceErrorKey: null })
            else store.set({ tracing: false, trace: null, ...failure(answer, 'error.traceFailed') })
          } catch (err) {
            if (store.get().traceFor !== ref) return
            store.set({ tracing: false, trace: null, traceError: String((err && err.message) || err), traceErrorKey: null })
          }
        })()
      }

      const closeTrace = () => {
        store.set({ trace: null, traceError: null, traceErrorKey: null, tracing: false, traceFor: null })
        restoreFocus('trace')
      }

      const dismissOutcome = (id) => {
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
      const openChain = (ref, { push = false, back = null } = {}) => {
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
            const answer = await request(TRACE_ROUTE, localeOf() === null ? { ref } : { ref, locale: localeOf() })
            const chain = store.get().chain
            if (chain === null || chain.ref !== ref) return
            if (answer.ok) store.set({ chain: { ...chain, trace: answer.value, loading: false, error: null, errorKey: null } })
            else store.set({ chain: { ...chain, trace: null, loading: false, ...failure(answer, 'error.traceFailed') } })
          } catch (err) {
            const chain = store.get().chain
            if (chain === null || chain.ref !== ref) return
            store.set({ chain: { ...chain, trace: null, loading: false, error: String((err && err.message) || err), errorKey: null } })
          }
        })()
      }

      /** Open a chain from a control on the page, remembering which one. */
      const chainFrom = (ref, opener, options) => {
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
