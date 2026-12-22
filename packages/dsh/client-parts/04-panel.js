    const glyphs = {
      inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l2 3h4l2-3h5',
      knowledge: 'M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14',
      activity: 'M2 12h5l3-8 4 16 3-8h5',
      assets: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
      review: 'M6 3h12v18H6zM9 8h6m-6 4h3m-3 4 2 2 4-4',
      pending: 'M9 6h12M9 12h12M9 18h12M3 6l1 1 2-3M3 12l1 1 2-3M3 18l1 1 2-3',
      preview: 'M12 16V3M7 8l5-5 5 5M4 14v6h16v-6',
      reflect: 'M12 3c-8 0-9 9-5 12l2 2h6l2-2c4-3 3-12-5-12zM10 21h4M12 17v-6',
      progress: 'M21 12a9 9 0 1 1-9-9',
      issue: 'M12 3 2 20h20zM12 9v4m0 3v.2',
      resume: 'M8 6v12m8-12v12',
      idle: 'M4 12l5 5L20 6',
    }

    function Glyph({ name, size = 17 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: glyphs[name] }))
    }

    function Navigation({ state, t, controls }) {
      const { page, action, shortcut } = state
      return h('nav', { className: 'nb-nav', 'aria-label': t('nav.label') },
        ['assets', 'inbox', 'knowledge', 'activity'].map((key) => h('button', {
          type: 'button', className: 'nb-btn', key, id: `nb-nav-${key}`, 'aria-current': page === key ? 'page' : undefined,
          disabled: !!(shortcut?.writing || action?.busy), onClick: () => controls.navigate(key),
        }, t(`nav.${key}`), h(Glyph, { name: key }))),
      )
    }

    function reviewHistory(assistant) {
      const history = assistant.history ?? []
      const visible = new Set(history.filter((row) => row.kind === 'merged').map((row) => row.id))
      return [...history, ...(assistant.reversible ?? []).filter((row) => !visible.has(row.id))]
    }

    function Workspace({ state, t, controls, scopeLabel }) {
      const { page, knowledgeView, shortcut } = state
      const history = reviewHistory(state.meta.assistant)
      const info = page === 'activity' ? 'home.activityNote'
        : knowledgeView === 'source' ? 'home.originNote' : knowledgeView === 'search' ? 'home.findNote' : null
      return h('div', { className: 'nb-workspace' },
        h('div', { className: 'nb-summary__line' },
          h('h2', { className: 'nb-summary__title' }, t(page === 'activity' ? 'quick.history' : 'nav.knowledge')),
          h('span', { className: 'nb-note' }, scopeLabel)),
        page === 'knowledge' ? h('div', { className: 'nb-segments', role: 'group', 'aria-label': t('nav.browse') },
          ['search', 'knowledge', 'corrections', 'source'].map((key) => shortcutButton(t(key === 'source' ? 'chain.title' : `quick.${key}`),
            () => controls.navigate('knowledge', key), { key, 'aria-pressed': knowledgeView === key })),
          knowledgeView === 'knowledge' && shortcut?.view === 'knowledge' && shortcut.value ? shortcutButton(t('home.refresh'), () => controls.run('knowledge'),
            { className: 'nb-btn nb-refresh', disabled: !!shortcut.busy }) : null,
        ) : null,
        info ? h('div', { className: 'nb-note' }, t(info)) : null,
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }),
      )
    }

    function Shortcuts({ state, t, controls, scopeLabel, onReview, onReset, onRetry }) {
      const { assistant } = state.meta
      const { mode, phase, used, dailyLimit, failures, failureLimit } = assistant
      const history = reviewHistory(assistant)
      const { today, report, shortcut } = state
      const day = today?.value
      const batch = report?.reflection?.batch
      const hasBatch = !!(batch || day?.batch || day?.due)
      const capped = used >= dailyLimit
      const pending = report?.gate?.pending ?? {}
      const total = num(pending.total)
      const rows = Array.isArray(pending.rows) ? pending.rows.filter((row) => rowShown(row, state.filter)) : []
      const first = rows.find((row) => !row.veto) ?? rows[0]
      const busy = Boolean(shortcut?.writing || state.action?.busy)
      const running = phase && phase !== 'idle'
      const issue = assistant.handoff || assistant.error || (mode !== 'manual' && !assistant.available)
      const empty = report?.coverage?.queue?.complete === null && !report?.history?.days && !report?.capture?.records && !report?.gate?.filed
      const next = running ? 'progress' : issue ? 'issue' : mode === 'paused' ? 'resume'
        : assistant.needsExport ? 'preview' : total > 0 && pending.rows?.length ? 'review'
          : !capped && (hasBatch || day?.learnable > 0) ? 'reflect' : 'idle'
      const trigger = (view, label, main = false) => shortcutButton(label, controls.toggle(view), {
        className: main ? 'nb-btn nb-main-action' : 'nb-btn', disabled: busy,
        'aria-expanded': shortcut?.view === view, 'aria-controls': shortcut?.view === view ? 'nb-shortcut' : undefined,
        'aria-describedby': view === 'reflect' ? 'nb-reflect-note' : undefined,
      })
      const count = formatters.count
      const proposalLabel = total === 1 ? t('summary.single') : fill(t('summary.pending'), { n: count(total) })
      const batchLabel = batch?.records != null ? fill(t('quick.batch'), { n: count(batch.records) }) : t('home.reflect')
      const facts = [
        pending.wouldPass > 0 && fill(t('home.count'), { n: pending.wouldPass }),
        pending.refused > 0 && fill(t('home.blockCount'), { n: pending.refused }),
        pending.oldestDays > 0 && fill(t('summary.oldest'), { d: pending.oldestDays, unit: t(pending.oldestDays === 1 ? 'unit.day' : 'unit.days') }),
      ].filter(Boolean)
      let title, description, button
      switch (next) {
        case 'progress':
          title = word(t, `phase.${phase}`, t('act.busy'))
          description = batch?.records ? batchLabel : scopeLabel
          button = mode === 'auto' && shortcut?.view !== 'mode' ? shortcutButton(t('mode.pause'), controls.pause, { className: 'nb-btn nb-main-action', disabled: busy }) : null
          break
        case 'issue': {
          title = t('home.problem')
          description = assistant.handoff ? t(assistant.handoff === 'environment' ? 'mode.environment' : 'mode.handoff') : assistant.error || t('home.unavailable')
          // 失败后主卡片直接给出可执行的恢复动作，不必先在模式抽屉里找入口。
          const recover = []
          if (mode !== 'manual') recover.push(shortcutButton(t('mode.switch'), () => controls.manual(), { disabled: busy }))
          if (mode === 'manual' && assistant.available && !capped) recover.push(trigger('reflect', t('quick.reflect'), false))
          button = recover.length
            ? h('div', { className: 'nb-quick__row' }, ...recover, trigger('mode', t('mode.issue'), true))
            : trigger('mode', t('mode.issue'), true)
          break
        }
        case 'resume':
          title = t('home.pause')
          description = t('home.pauseNote')
          button = trigger('confirm', t('mode.resume'), true)
          break
        case 'preview':
          title = t('home.export')
          description = t('home.exportNote')
          button = trigger('preview', t('quick.preview'), true)
          break
        case 'review':
          title = proposalLabel
          description = first ? facts.join(' · ') || scopeLabel : t('home.noMatch')
          button = first ? shortcutButton(t(first.veto ? 'act.reasonReview' : 'quick.review'), (event) => onReview(first, event?.currentTarget),
            { className: 'nb-btn nb-main-action', disabled: busy })
            : shortcutButton(t('home.reset'), onReset, { className: 'nb-btn nb-main-action', disabled: busy })
          break
        case 'reflect':
          title = batchLabel
          description = assistant.available ? t('quick.model') : t('home.unavailable')
          button = trigger('reflect', t('quick.reflect'), true)
          break
        default:
          if (today?.error || today?.errorKey || total > 0 || day?.degraded) title = t('home.unknown')
          else if (!today || today.loading) title = t('home.loading')
          else if (capped && (hasBatch || day?.learnable > 0)) title = t('home.limit')
          else title = t(empty ? 'home.empty' : 'home.clear')
          description = empty ? t('home.emptyNote') : history.length ? eventText(t, history[0]) : t('home.noAction')
          button = empty ? trigger('doctor', t('quick.doctor'), true)
            : shortcutButton(t('home.openActivity'), () => controls.navigate('activity'), { className: 'nb-btn nb-main-action', disabled: busy })
      }
      if (!report) return h('div', { className: 'nb-quick' },
        h('div', { className: 'nb-tools' }, trigger('more', t('quick.more'))),
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }))
      const details = [
        hasBatch && next !== 'reflect' && next !== 'progress' && batchLabel,
        !hasBatch && day?.counter != null && day.threshold != null && fill(t('quick.progress'), { n: day.counter, limit: day.threshold }),
        !hasBatch && day?.learnable > 0 && fill(t('quick.learnable'), { n: day.learnable }),
        day?.degraded && t('quick.degraded'),
      ].filter(Boolean)
      return h('div', { className: 'nb-quick' },
        h('div', { className: `nb-spot nb-spot--${next}` },
          h('span', { className: 'nb-spot__icon', 'aria-hidden': 'true' }, h(Glyph, { name: next, size: 23 })),
          h('div', { className: 'nb-spot__body' },
            h('h2', { className: 'nb-summary__title', role: running ? 'status' : undefined }, title),
            h('div', { className: 'nb-spot__note', id: next === 'reflect' ? 'nb-reflect-note' : undefined, role: issue ? 'alert' : undefined }, description)),
          button),
        h('div', { className: 'nb-tools' },
          day?.corrections > 0 ? shortcutButton(`${t('quick.corrections')} · ${day.corrections}`,
            () => controls.navigate('knowledge', 'corrections'), { disabled: busy }) : null,
          trigger('more', t('quick.more')),
          details.length ? h('span', { className: 'nb-context' }, details.join(' · ')) : null),
        mode !== 'manual' || capped ? h('div', { className: 'nb-quick__line' },
          fill(t('mode.usage'), { used, limit: dailyLimit, failures, max: failureLimit }), capped ? t('mode.limit') : null) : null,
        today?.error || today?.errorKey ? h('div', { role: 'alert' }, today.error || t(today.errorKey), shortcutButton(t('act.retry'), onRetry)) : null,
        shortcut?.view === 'more' && details.length ? h('div', { className: 'nb-context nb-context--compact' }, details.join(' · ')) : null,
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }),
        total > 0 && next !== 'review' ? h('h2', { className: 'nb-section__title' }, fill(t('home.waiting'), { n: count(total) })) : null,
        pending.outsideWindow > 0 ? h('div', { className: 'nb-note' }, fill(t('flow.outside'), { n: count(pending.outsideWindow) })) : null,
      )
    }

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

      const setFilter = (filter) => store.set({ filter })

      /** The refusal a blocked summary offers, for the proposal it is showing. */
      const refuseFromSummary = (id) => openAction('reject', id, store.opener('action'))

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
      const actingRow = state.action === null ? null : pendingRows.find((row) => row?.id === state.action.id) ?? null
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
        onReview: (row, opener) => {
          store.set({ shortcut: null })
          if (state.action?.id === row.id && state.action.kind === 'approve') reveal(ownElement(`nb-drawer-${slugOf(row.id)}`))
          else openAction('approve', row.id, opener)
        },
      }) : null
      const modeOpen = ['mode', 'confirm'].includes(state.shortcut?.view)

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
                          action: state.action,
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
                      h(Recent, { recent: report.gate.recent, t, onChain: (ref, opener) => chainFrom(ref, opener) }),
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
                          ...report.warnings.map((line, index) => h('div', { key: index, className: 'nb-note' }, `· ${formatters.text(line, 260)}`)),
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
    function Icon(props) {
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

    return {
      name: 'nebis',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'nebis: dictionaries')
        const t = ctx.locale.bind(NS)
        // One store for the page: the panel is mounted once, and keeping the last
        // report across a remount means switching back to the Conversation and
        // returning does not blank the screen and refetch from nothing.
        const store = createStore()
        /**
         * The language this panel's own words are in.
         *
         * The host can be in a language this panel has no dictionary for, and
         * then it falls back to English for every label — so the sentences the
         * kernel writes must be English too. The two have to agree, or the page
         * would show Chinese advice under English headings.
         */
        const localeOf = () => {
          const active = ctx.locale?.getSnapshot?.()?.active
          if (typeof active !== 'string') return 'en'
          return Object.prototype.hasOwnProperty.call(DICTIONARIES, active) ? active : 'en'
        }
        ctx.effect(
          () =>
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: 'nebis', locale: NS }, () =>
                h(Panel, { t: ctx.locale.bind(NS), store, localeOf }),
              ),
            ),
          'nebis: main panel',
        )
        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: 'nebis',
                  order: 26,
                  label: () => t('tab.label'),
                  locale: NS,
                },
                (slotProps) => h(Icon, { size: slotProps && typeof slotProps.size === 'number' ? slotProps.size : 16 }),
              ),
            ),
          'nebis: sidebar entry',
        )
      },
    }
  },
})
