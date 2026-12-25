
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
