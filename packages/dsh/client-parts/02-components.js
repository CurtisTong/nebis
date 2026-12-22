    /**
     * One POST, one JSON document. The envelope is the Host half's contract.
     *
     * A body that is not JSON is answered with a key rather than a sentence:
     * the page's own words come from the dictionary, and this function has none.
     */
    function request(route, body) {
      return fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
        credentials: 'same-origin',
      }).then((response) =>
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
    function createStore() {
      let state = {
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
      const openers = { action: null, trace: null, chain: null, shortcut: null, asset: null }
      const listeners = new Set()
      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        set(patch, { knowledgeChanged = false } = {}) {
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
        rememberOpener(kind, node) {
          if (kind in openers) openers[kind] = node ?? null
        },
        opener: (kind) => openers[kind] ?? null,
      }
    }

    /** `{name}` substitution for a localized template. */
    function fill(template, params) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => (params[key] === undefined ? '' : String(params[key])))
    }

    /**
     * A word from the dictionary, or the fallback when it has no such key.
     *
     * The locale service answers a missing key with the key itself, so a value
     * built from data (`risk.high`, `status.merged`) would otherwise print
     * `risk.high` on the page the first time the kernel grew a value.
     */
    function word(t, key, fallback) {
      const value = t(key)
      return typeof value === 'string' && value !== '' && value !== key ? value : fallback
    }

    const pad2 = (value) => String(value).padStart(2, '0')

    const formatters = {
      percent: (value) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—'),
      count: (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—'),
      day: (value) => (typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : '—'),
      time: (value) => {
        if (typeof value !== 'string' || value.length < 16) return '—'
        const when = new Date(value)
        if (Number.isNaN(when.getTime())) return '—'
        const clock = `${pad2(when.getHours())}:${pad2(when.getMinutes())}`
        // A clock alone makes a report from yesterday look current.
        const now = new Date()
        const today = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate()
        return today ? clock : `${pad2(when.getMonth() + 1)}-${pad2(when.getDate())} ${clock}`
      },
      text: (value, max) => {
        const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
        const trimmed = text.replace(/\s+/g, ' ').trim()
        return max !== undefined && trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
      },
    }

    /** A finite number or 0 — the shape every count in this page takes. */
    function num(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }

    /**
     * A share worth printing, or nothing.
     *
     * The denominator decides: below SMALL_SAMPLE the two numbers are printed
     * beside the bar instead, and the card says no ratio at all.
     */
    function ratioText(ratio, total) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
      if (total < SMALL_SAMPLE) return ''
      return formatters.percent(ratio)
    }

    /** Whether a poll's meta says anything the page is not already showing. */
    function sameMeta(a, b) {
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

    async function shortcutRequest(op, locale, params = {}) {
      try {
        return await request(SHORTCUT_ROUTE, { op, locale, ...params })
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    }

    // 由报告刷新触发。无监听器时忽略生成时间，避免每次读到相同报告都再启动一次内核。
    async function readToday(store, localeOf, revision, force = false) {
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
    async function readAssets(store, localeOf, revision, force = false) {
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
      } catch (err) {
        if (store.get().assetsLoadingKey === key) {
          store.set({ assetsLoadingKey: null, assetsError: String((err && err.message) || err), assetsErrorKey: null })
        }
      }
    }

    /** A document written for a reader in another language is not an answer. */
    function wrongLanguage(value, locale) {
      return locale !== null && typeof value?.locale === 'string' && value.locale !== locale
    }

    /**
     * Whether a waiting row is one the filter shows.
     *
     * The verdict is the kernel's own field, so the filter counts and narrows
     * by it without a second opinion on what "would pass" means.
     */
    function rowShown(row, filter) {
      const passes = row?.veto === null || row?.veto === undefined
      return filter === 'pass' ? passes : filter === 'refused' ? !passes : true
    }

    /** A failed answer as state: the kernel's own sentence, or a key for ours. */
    function failure(answer, fallbackKey) {
      return typeof answer.error === 'string'
        ? { error: answer.error, errorKey: null }
        : { error: null, errorKey: typeof answer.errorKey === 'string' ? answer.errorKey : fallbackKey }
    }

    /** The id of the element a proposal's row is addressed by. */
    function slugOf(id) {
      return String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '')
    }

    /** One of this page's own elements, by id — never another plugin's. */
    function ownElement(id) {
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
    async function readSummary(store, localeOf, id, { recheck = false } = {}) {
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
      } catch (err) {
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
    function reveal(node) {
      if (node === null || node === undefined) return
      if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      if (typeof node.focus === 'function') node.focus({ preventScroll: true })
    }

    function Section(props) {
      const { title, action, children } = props
      return h(
        'section',
        { className: 'nb-section' },
        h(
          'div',
          { className: 'nb-section__head' },
          h('h2', { className: 'nb-section__title' }, title),
          action ?? null,
        ),
        children,
      )
    }

    /** A section that folds away, so the page above it stays the point. */
    function Collapsible(props) {
      const { label, badge, children, defaultOpen = false } = props
      const [open, setOpen] = React.useState(defaultOpen)
      return h(
        'div',
        { className: 'nb-panel' },
        h(
          'button',
          {
            type: 'button',
            className: 'nb-toggle',
            'aria-expanded': open ? 'true' : 'false',
            onClick: () => setOpen(!open),
          },
          h('span', { className: 'nb-toggle__mark', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
          label,
          badge ? h('span', { className: 'nb-toggle__badge' }, badge) : null,
        ),
        open ? children : null,
      )
    }

    function Bar(props) {
      const { segs } = props
      const visible = segs.filter((seg) => seg.frac > 0)
      // The legend beside it carries the same numbers as words, so the bar is
      // decoration for anyone who reads rather than looks.
      return h(
        'div',
        { className: 'nb-bar', 'aria-hidden': 'true' },
        visible.map((seg, index) =>
          h('div', {
            key: index,
            className: `nb-bar__seg nb-bar__seg--${seg.tone}`,
            style: { width: `${(seg.frac * 100).toFixed(2)}%` },
            title: seg.label ?? null,
          }),
        ),
      )
    }

    /** The colour a segment's swatch is painted with, by its tone. */
    function swatchOf(tone) {
      if (tone === 'keep') return 'var(--dsw-alias-state-success-primary,#16a34a)'
      if (tone === 'warn') return 'var(--dsw-alias-state-warn-primary,#d97706)'
      if (tone === 'danger') return 'var(--dsw-alias-state-error-primary,#dc2626)'
      return 'var(--dsw-alias-border-l2,#d1d5db)'
    }

    function Legend(props) {
      const { segs, note } = props
      const labelled = segs.filter((seg) => seg.label)
      if (labelled.length === 0) return null
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'nb-legend' },
          labelled.map((seg, index) =>
            h(
              'span',
              { key: index, className: 'nb-legend__key' },
              // A count of zero stays — "0 rejected" is a fact a reader looks
              // for — but it gets no swatch, because the bar has no such part.
              seg.frac > 0 ? h('span', { className: 'nb-legend__swatch', style: { background: swatchOf(seg.tone) } }) : null,
              seg.label,
            ),
          ),
        ),
        note ? h('div', { className: 'nb-legend__note' }, note) : null,
      )
    }

    /**
     * The first card on the page: the answer, and what the loop needs next.
     *
     * Every number here is one the kernel already computed for `nebis report` —
     * the page does not count anything itself, so the card cannot disagree with
     * the terminal. The steps are the loop's own order — reflect, decide,
     * export, close the batch — and each is shown only while the kernel's state
     * says it is still open: a batch nobody has reflected on (`attempts: 0`),
     * proposals nobody has decided, a batch whose proposals are all decided. A
     * step that names a command names the one the loop actually runs.
     */
    function Summary(props) {
      const { report, t, mergedHere, scope, note, shortcuts, running } = props
      if (!report) return shortcuts
      const pending = report.gate?.pending ?? {}
      const total = num(pending.total)
      const oldest = num(pending.oldestDays)
      const batch = report.reflection?.batch ?? null
      const steps = []
      // Every command names the store it acts on. A bare `nebis reflect` run
      // somewhere else acts on whichever store that directory resolves to.
      const withScope = (cmd) => `${cmd} --scope ${scope}`
      const step = (key, cmd, params = {}) => {
        const [before, after] = fill(t(key), { ...params, cmd: '{cmd}' }).split('{cmd}')
        return h('li', { key, className: 'nb-next__step' }, before, h('code', { className: 'nb-next__cmd' }, withScope(cmd)), after)
      }
      if (!shortcuts && batch !== null && num(batch.attempts) === 0) {
        steps.push(step('next.reflect', 'nebis reflect', { n: formatters.count(num(batch.records)) }))
      }
      // Export is the step after a merge, and the page knows about a merge only
      // when it made one itself: nothing in the report says whether the store
      // has been exported since.
      if (!shortcuts && mergedHere === true) steps.push(step('next.export', 'nebis export --write'))
      // 结束复盘会释放批次，已经保存的提案仍可继续审阅。
      if (!running && batch !== null && num(batch.attempts) > 0) {

        const produced = batch.produced
        steps.push(
          typeof produced === 'number' && produced > 0
            ? step('next.close', 'nebis reflect --done', { n: formatters.count(produced) })
            : typeof produced === 'number' && !shortcuts
              ? step('next.closeEmpty', 'nebis reflect --done')
              : step('next.closeUnknown', 'nebis reflect --done'),
        )
      }
      // Proposals whose time cannot be read may or may not belong to the open
      // batch. That is not a step; it is a caveat on the count, and it is said
      // rather than left for the reader to infer from a number that looks exact.
      const unplaced = batch !== null ? num(batch.producedUnknown) : 0
      const next =
        steps.length > 0
          ? h(
              'div',
              { className: 'nb-next' },
              h('span', { className: 'nb-next__label' }, t('next.title')),
              h('ol', { className: 'nb-next__list' }, steps),
              unplaced > 0 ? h('span', { className: 'nb-next__note' }, fill(t('next.unplaced'), { n: formatters.count(unplaced) })) : null,
              note ? h('span', { className: 'nb-next__note' }, note) : null,

            )
          : null
      if (shortcuts) return h('div', { className: 'nb-summary' }, shortcuts, next)
      const title = total === 0 ? t('summary.none') : total === 1 ? t('summary.single') : fill(t('summary.pending'), { n: formatters.count(total) })
      return h(
        'div',
        { className: 'nb-summary' },
        h(
          'div',
          { className: 'nb-summary__line' },
          h('h2', { className: 'nb-summary__title' }, title),
          total > 0 && oldest > 0
            ? h('span', { className: 'nb-summary__meta' }, fill(t('summary.oldest'), { d: oldest, unit: oldest === 1 ? t('unit.day') : t('unit.days') }))
            : null,
        ),
        pending.outsideWindow > 0 ? h('div', { className: 'nb-note' }, fill(t('flow.outside'), { n: formatters.count(pending.outsideWindow) })) : null,
        next,
      )
    }

    /**
     * What the reader just did, kept where it cannot vanish with the row.
     *
     * A merge is not always the end of the story: the kernel can answer with a
     * warning ("this merge cannot be rolled back") that has to outlive the
     * second and a half until the next report removes the proposal from the
     * table. So the outcome is not drawn under the row at all — it is drawn
     * here, and it stays until it is dismissed.
     */
    function Outcomes(props) {
      const { outcomes, t, onDismiss } = props
      if (!Array.isArray(outcomes) || outcomes.length === 0) return null
      return h(
        'div',
        { className: 'nb-outcomes' },
        outcomes.map((outcome) => {
          const value = outcome.value ?? {}
          const warnings = [value.rollbackWarning, value.shadowWarning].filter(
            (warning) => typeof warning === 'string' && warning !== '',
          )
          const accepted = outcome.kind === 'approve'
          // A write the kernel answered with a refusal did not happen, and is
          // kept as its own kind of outcome: the reader asked for it.
          const failed = outcome.failed === true
          const title = failed
            ? fill(t(accepted ? 'outcome.notMerged' : 'outcome.notRefused'), { id: outcome.id })
            : accepted
              ? fill(t('outcome.merged'), { id: outcome.id, risk: word(t, `risk.${value.risk}`, value.risk ?? '—') })
              : fill(t('outcome.rejected'), { id: outcome.id })
          return h(
            'div',
            {
              key: `${outcome.id}:${outcome.kind}:${failed ? 'failed' : 'done'}`,
              className: failed ? 'nb-outcome nb-outcome--failed' : 'nb-outcome',
              role: 'status',
              tabIndex: -1,
              ref: outcome.focus === true ? reveal : null,
            },
            h('span', { className: 'nb-check', 'aria-hidden': 'true' }, failed ? '!' : '✓'),
            h(
              'div',
              { className: 'nb-outcome__body' },
              h('div', { className: 'nb-outcome__title' }, title),
              failed
                ? h('div', { className: 'nb-outcome__warn' }, formatters.text(outcome.error, 300))
                : !accepted && outcome.reason
                  ? h('div', { className: 'nb-outcome__reason' }, fill(t('outcome.reason'), { reason: outcome.reason }))
                  : null,
              warnings.map((warning, index) => h('div', { key: index, className: 'nb-outcome__warn' }, warning)),
            ),
            h('button', { type: 'button', className: 'nb-btn', onClick: () => onDismiss(outcome.id) }, t('outcome.dismiss')),
          )
        }),
      )
    }

    /**
     * What the loop is holding: memory claims by where they are in their life.
     *
     * `expired` and `retired` are two different things and the page keeps them
     * apart. An expired claim passed its own date and nobody retired it — it is
     * still merged, and no longer read. A retired one is a person having
     * stopped it. The kernel counts them separately; a page that added them
     * back together would hide the first, which is the one that needs a
     * decision.
     */
    function Memory(props) {
      const { memory, t } = props
      const active = num(memory.active)
      const states = [
        ['scheduled', num(memory.scheduled)],
        ['expired', num(memory.expired)],
        ['retired', num(memory.retired)],
        ['rolled_back', num(memory.rolled_back)],
        ['superseded', num(memory.superseded)],
        ['proposed', num(memory.proposed)],
      ].filter(([, count]) => count > 0)
      if (active === 0 && states.length === 0) return null
      const expired = num(memory.expired)
      const retired = num(memory.retired)
      return h(
        'div',
        { className: 'nb-memory' },
        h('span', { className: 'nb-memory__label' }, t('memory.title')),
        h('span', { className: 'nb-memory__value' }, fill(t('memory.active'), { n: formatters.count(active) })),
        states.map(([state, count]) =>
          h(
            'span',
            { key: state, className: `nb-memory__state nb-memory__state--${state}` },
            fill(t(`memory.${state}`), { n: formatters.count(count) }),
          ),
        ),
        expired > 0 || retired > 0 ? h('div', { className: 'nb-memory__note' }, t('memory.note')) : null,
      )
    }

    /**
     * The loop, as four stages that each show their own split.
     *
     * The stages do not share a unit — turns, batches, proposals, skills — so
     * this is a chain and not a funnel: nothing narrows, and no bar compares two
     * stages to each other. A bar only ever splits one stage's own total, and
     * the legend under it names every part with the kernel's own count, so a
     * reader can add them up. What a stage lost — turns the hook dropped, a
     * batch file that would not parse, a merge that needed `--force` — is
     * printed on the stage it happened to, because that is where the question
     * "is this stage healthy?" is asked.
     */
    function Flow(props) {
      const { report, t, onChain } = props
      const capture = report.capture ?? {}
      const reflection = report.reflection ?? {}
      const gate = report.gate ?? {}
      const consumption = report.consumption ?? {}
      const coverage = report.coverage ?? {}
      const merged = gate.merged ?? {}
      const rejected = gate.rejected ?? {}
      const rolled = gate.rolledBack ?? {}
      const pending = gate.pending ?? {}
      const skills = consumption.skills ?? {}
      const batches = reflection.batches ?? {}
      const dropped = capture.dropped ?? {}

      const records = num(capture.records)
      const learnable = num(capture.learnable)
      const malformed = num(capture.malformed)
      const droppedTotal = num(dropped.total)
      const closed = num(batches.closed)
      const productive = num(batches.productive)
      const empty = num(batches.empty)
      const undecided = num(batches.undecided)
      const unreadable = num(batches.unreadable)
      const filed = num(gate.filed)
      const mergedTotal = num(merged.total)
      const forced = num(merged.forced)
      const autoMerged = num(merged.autoMerged)
      const rejectedTotal = num(rejected.total)
      const rolledTotal = num(rolled.total)
      const pendingTotal = num(pending.total)
      const skillTotal = num(skills.total)
      const read = num(skills.read)
      const neverRead = Array.isArray(skills.neverRead)
        ? skills.neverRead.filter((name) => typeof name === 'string' && name !== '')
        : []

      const decided = mergedTotal + rejectedTotal + rolledTotal
      const share = (part, whole) => (whole > 0 ? part / whole : 0)
      const count = formatters.count
      const rate = (key, ratio, total) => {
        const text = ratioText(ratio, total)
        return text === '' ? null : fill(t(key), { rate: text })
      }
      const droppedReasons = Object.entries(dropped.byReason ?? {})
        .sort((a, b) => num(b[1]) - num(a[1]) || String(a[0]).localeCompare(String(b[0])))
        .map(([reason, n]) => `${reason} ×${count(num(n))}`)
        .join(', ')
      // Every skill the store holds, in the kernel's order. A count of skills
      // nobody opened is a budget question, and a budget question needs names —
      // and a name is a chain: which body is live, what wrote it, who read it.
      const skillNames = (Array.isArray(skills.names) ? skills.names : []).filter((name) => typeof name === 'string' && name !== '')
      const neverSet = new Set(neverRead)
      const mergedRate = rate('rate.merged', merged.acceptRate, decided)

      const stages = [
        {
          key: 'capture',
          label: t('stage.capture'),
          value: records,
          unit: t('unit.turns'),
          sub: rate('rate.learnable', capture.learnableRate, records),
          segs: [
            { frac: share(learnable, records), tone: 'keep', label: fill(t('line.learnable'), { n: count(learnable) }) },
            {
              frac: share(records - learnable - malformed, records),
              tone: 'loss',
              label: fill(t('line.notLearnable'), { n: count(records - learnable - malformed) }),
            },
            // A record the kernel could not read is a loss, and a loss of zero
            // is not a fact anybody came to look for.
            {
              frac: share(malformed, records),
              tone: 'warn',
              label: malformed > 0 ? fill(t('line.unreadable'), { n: count(malformed) }) : null,
            },
          ],
          warns: [droppedTotal > 0 ? fill(t('warn.dropped'), { n: count(droppedTotal), reasons: droppedReasons || '—' }) : null],
        },
        {
          key: 'reflection',
          label: t('stage.reflection'),
          value: closed,
          unit: t('unit.batches'),
          sub:
            productive >= SMALL_SAMPLE && typeof reflection.proposalsPerBatch === 'number'
              ? fill(t('rate.perBatch'), { n: reflection.proposalsPerBatch.toFixed(1) })
              : null,
          segs: [
            { frac: share(productive, closed), tone: 'keep', label: fill(t('line.productive'), { n: count(productive) }) },
            { frac: share(empty, closed), tone: 'loss', label: fill(t('line.empty'), { n: count(empty) }) },
          ],
          warns: [
            undecided > 0 ? fill(t('warn.undecided'), { n: count(undecided) }) : null,
            unreadable > 0 ? fill(t('warn.unreadable'), { n: count(unreadable) }) : null,
          ],
        },
        {
          key: 'gate',
          label: t('stage.gate'),
          value: filed,
          unit: t('unit.proposals'),
          sub: mergedRate,
          segs: [
            { frac: share(mergedTotal, decided), tone: 'keep', label: fill(t('line.merged'), { n: count(mergedTotal) }) },
            { frac: share(rolledTotal, decided), tone: 'warn', label: fill(t('line.rolled'), { n: count(rolledTotal) }) },
            { frac: share(rejectedTotal, decided), tone: 'danger', label: fill(t('line.rejected'), { n: count(rejectedTotal) }) },
          ],
          // What the rate is a rate of — but only where there is a rate to explain.
          note: mergedRate === null ? null : t('legend.decided'),
          // A merge recorded as forced is either a person overriding a rule
          // or the store's own auto-merge, which the kernel records in the same
          // shape. Both are counted by the kernel; neither is the other.
          warns: [
            forced > 0 ? fill(t('warn.forced'), { n: count(forced) }) : null,
            autoMerged > 0 ? fill(t('warn.autoMerged'), { n: count(autoMerged) }) : null,
          ],
        },
        {
          key: 'consumption',
          label: t('stage.consumption'),
          value: skillTotal,
          unit: t('unit.skills'),
          sub: rate('rate.read', skills.readRate, skillTotal),
          segs: [
            { frac: share(read, skillTotal), tone: 'keep', label: fill(t('line.read'), { n: count(read) }) },
            { frac: share(neverRead.length, skillTotal), tone: 'loss', label: fill(t('line.never'), { n: count(neverRead.length) }) },
          ],
          names: skillNames,
          never: neverSet,
          warns: [],
        },
      ]

      // A window that retention has already pruned is not an empty window. The
      // caveat belongs beside the numbers it qualifies, not behind a fold.
      const pruned = num(report.history?.days) > 0
      const caveats = []
      if (coverage.queue?.complete === false) caveats.push(fill(t('coverage.queue'), { d: formatters.day(coverage.queue.firstDay) }))
      if (coverage.batches?.complete === false) caveats.push(fill(t('coverage.batches'), { d: formatters.day(coverage.batches.first) }))
      if (coverage.usage?.complete === false) caveats.push(fill(t('coverage.usage'), { d: formatters.day(coverage.usage.first) }))
      // No queue day file at all is a third state, and the kernel keeps it
      // apart from a truncated window: either earlier days were pruned, or
      // nothing was ever recorded. The sentence must not claim the second for
      // a store that is the first.
      if (coverage.queue?.complete === null) caveats.push(pruned ? t('coverage.pruned') : t('coverage.noQueue'))

      // A store that holds nothing at all has no chain to draw: four cards of
      // zeros would be a shape with nothing in it. One sentence says what state
      // the loop is in and what to check — and only when every stage is empty
      // and the kernel says there is no queue, so a store whose queue is gone
      // but whose proposals remain still shows them.
      const memory = consumption.memory ?? {}
      const holdsNothing =
        coverage.queue?.complete === null &&
        !pruned &&
        records === 0 &&
        closed === 0 &&
        filed === 0 &&
        skillTotal === 0 &&
        pendingTotal === 0 &&
        num(memory.active) === 0 &&
        num(memory.scheduled) === 0 &&
        num(memory.expired) === 0 &&
        num(memory.retired) === 0 &&
        num(memory.rolled_back) === 0 &&
        num(memory.superseded) === 0 &&
        num(memory.proposed) === 0
      if (holdsNothing) {
        return h(
          'div',
          { className: 'nb-empty' },
          h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '·'),
          h('span', null, t('flow.nothing')),
        )
      }

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'nb-flow' },
          stages.map((stage) =>
            h(
              'div',
              { key: stage.key, className: 'nb-stage' },
              h('p', { className: 'nb-stage__label' }, stage.label),
              h(
                'div',
                { className: 'nb-stage__value' },
                count(stage.value),
                h('span', { className: 'nb-stage__unit' }, stage.unit),
              ),
              stage.sub ? h('div', { className: 'nb-stage__sub' }, stage.sub) : null,
              h(Bar, { segs: stage.segs }),
              h(Legend, { segs: stage.segs, note: stage.note ?? null }),
              stage.warns.filter(Boolean).map((line, warnIndex) => h('div', { key: warnIndex, className: 'nb-stage__warn' }, line)),
              stage.names && stage.names.length > 0 && typeof onChain === 'function'
                ? h(
                    'div',
                    { className: 'nb-stage__skills' },
                    stage.names.slice(0, 8).map((name) =>
                      h(
                        'button',
                        {
                          key: name,
                          type: 'button',
                          className: `nb-btn nb-btn--chip${stage.never.has(name) ? ' nb-skill--never' : ''}`,
                          title: stage.never.has(name) ? t('skill.never') : undefined,
                          onClick: (event) => onChain(name, event?.currentTarget ?? null),
                        },
                        name,
                      ),
                    ),
                    stage.names.length > 8
                      ? h('span', { className: 'nb-note nb-note--quiet' }, fill(t('flow.more'), { n: stage.names.length - 8 }))
                      : null,
                  )
                : null,
            ),
          ),
        ),
        h(Memory, { memory: consumption.memory ?? {}, t }),
        h('p', { className: 'nb-legend__note' }, t('legend.note')),
        caveats.length > 0
          ? h(
              'p',
              { className: 'nb-legend__note' },
              coverage.queue?.complete === null ? caveats.join(' · ') : `${t('coverage.lower')} · ${caveats.join(' · ')}`,
            )
          : null,
      )
    }

    /**
     * The colour a *decision* gets, which is not the colour a "would pass" gets.
     *
     * Green on this page means "this one can go through" (the pending table's
     * verdict). In the recent list, a green pill reading 已拒绝 is the opposite of
     * what the reader takes from green: a rejection is not a pass. So a merge is
     * green, a refusal keeps the kernel's tone only where the tone is a fault or a
     * rule (red / amber), and everything else — a human's no, a rollback — is
     * neutral, because a person deciding is not a fault.
     */
    function decisionTone(bucket, tone) {
      if (bucket === 'merged') return 'expected'
      if (bucket === 'rejected' && (tone === 'defect' || tone === 'policy')) return tone
      return 'unknown'
    }

    /** The verdict, in the reader's words, with the code beneath it. */
    function Verdict(props) {
      const { row, t } = props
      const veto = row?.veto
      if (veto === null || veto === undefined) {
        return h('span', { className: 'nb-verdict nb-verdict--expected' }, t('pending.wouldPass'))
      }
      const tone = typeof veto.tone === 'string' ? veto.tone : 'unknown'
      const label = word(t, `veto.${veto.type}`, word(t, `veto.${tone}`, String(veto.type ?? '—')))
      // `detail` is printed for the one veto whose code says nothing — the
      // kernel could not judge it, and the sentence is the reason. For every
      // other type the detail only repeats the code, and a code printed twice
      // reads like two problems.
      const detail = veto.type === 'unreadable' ? formatters.text(veto.detail, 220) : ''
      return h(
        'div',
        { className: 'nb-issue' },
        h('span', { className: `nb-verdict nb-verdict--${tone}` }, label),
        veto.advice ? h('div', { className: 'nb-advice' }, formatters.text(veto.advice, 220)) : null,
        veto.code ? h('code', { className: 'nb-code' }, String(veto.code)) : null,
        detail !== '' && detail !== String(veto.code) ? h('div', { className: 'nb-advice' }, detail) : null,
      )
    }

    /**
     * One proposal, explained by the kernel: `nebis explain <id>`.
     *
     * The row already carries a verdict and a code. What it cannot carry is the
     * answer to "so what would it take" — the kind of no it was, the sentence to
     * act on, and what `accept` would do with it, which is exactly what the
     * kernel writes for one id. Nothing here is computed; an answer the kernel
     * could not give is a sentence, not a guess.
     */
    function Why(props) {
      const { why, t } = props
      if (why === null || why === undefined) return null
      if (why.loading === true) return h('div', { className: 'nb-why' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      if (typeof why.error === 'string' && why.error !== '') {
        return h('div', { className: 'nb-why' }, h('div', { className: 'nb-note' }, formatters.text(why.error, 300)))
      }
      const value = why.value ?? {}
      const verdict = String(value.verdict ?? '')
      const line =
        value.kind === 'code'
          ? t('why.settled')
          : verdict === 'would-pass'
            ? t('why.pass')
            : verdict === 'not-evaluated'
              ? t('why.unjudged')
              : t('why.refused')
      const rows = []
      if (typeof value.label === 'string' && value.label !== '') rows.push([t('why.category'), value.label])
      if (typeof value.advice === 'string' && value.advice !== '') rows.push([t('why.advice'), value.advice])
      if (typeof value.error === 'string' && value.error !== '') rows.push([t('why.unjudged'), value.error])
      return h(
        'div',
        { className: 'nb-why' },
        h('div', { className: 'nb-why__head' }, t('why.title')),
        h('div', { className: 'nb-note' }, line),
        rows.map(([key, body]) =>
          h(
            'div',
            { key, className: 'nb-why__row' },
            h('div', { className: 'nb-approve__key' }, key),
            h('div', { className: 'nb-approve__value' }, formatters.text(body, 400)),
          ),
        ),
      )
    }

// The team section, as source text, spliced into client.js.
    /**
     * The team account, as the ledger document has it.
     *
     * A separate section on purpose: these numbers are a different measurement
     * from the loop above — many machines, one window, merged by
     * `nebis-ledger merge` — and adding them to the local ones would be the
     * mixing the ledger exists to do carefully. Nothing here is computed; the
     * page prints the document's fields, and a document it cannot use is a
     * sentence, not a zero.
     */
    function Team(props) {
      const { team, t, onLoad } = props
      const control = (label) =>
        h('button', { type: 'button', className: 'nb-btn nb-btn--chip', onClick: onLoad }, label)
      if (team === null || team === undefined) {
        // Not asked for yet: one line and one control, not an empty panel.
        return h(
          'div',
          { className: 'nb-team' },
          h('div', { className: 'nb-note' }, t('team.note')),
          control(t('team.load')),
        )
      }
      if (team.loading === true) {
        return h('div', { className: 'nb-team' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      }
      if (typeof team.error === 'string' && team.error !== '') {
        return h(
          'div',
          { className: 'nb-team' },
          h('div', { className: 'nb-note' }, formatters.text(team.error, 300)),
          control(t('team.load')),
        )
      }
      const value = team.value ?? {}
      if (value.configured === false) {
        return h('div', { className: 'nb-team' }, h('div', { className: 'nb-note' }, t('team.none')))
      }
      const ledger = value.ledger ?? {}
      const window = ledger.window ?? {}
      const sources = Array.isArray(ledger.sources) ? ledger.sources : []
      const refusals = Array.isArray(ledger.refusals) ? ledger.refusals : []
      const account = ledger.team ?? null
      if (account === null) {
        // A ledger whose reports were not one measurement: the collector said so,
        // and the page repeats it rather than printing a total.
        return h(
          'div',
          { className: 'nb-team' },
          h('div', { className: 'nb-note' }, fill(t('team.window'), { d: formatters.count(window.days), since: formatters.day(window.since), n: formatters.count(sources.length) })),
          h('div', { className: 'nb-note' }, formatters.text(ledger.error ?? 'no team account: the reports cover more than one scope or window', 300)),
          control(t('team.reload')),
        )
      }
      const records = account.records ?? {}
      const skills = account.skills ?? {}
      const proposals = account.proposals ?? {}
      const neverRead = Array.isArray(skills.neverRead) ? skills.neverRead : []
      const cards = [
        [t('team.records'), formatters.count(records.total), fill(t('team.learnable'), { n: formatters.count(records.learnable) })],
        [t('team.skills'), formatters.count(skills.total), fill(t('team.read'), { n: formatters.count(skills.read), m: formatters.count(neverRead.length) })],
        [
          t('team.proposals'),
          formatters.count(num(proposals.merged) + num(proposals.rejected) + num(proposals.rolled_back)),
          fill(t('team.merges'), { n: formatters.count(proposals.merged), m: formatters.count(proposals.rejected) }),
        ],
        [t('team.accept'), formatters.percent(proposals.acceptRate), ''],
      ]
      const trend = Array.isArray(account.trend) ? account.trend : []
      const evidence = Array.isArray(ledger.evidence) ? ledger.evidence : []
      return h(
        'div',
        { className: 'nb-team' },
        h('div', { className: 'nb-note' }, t('team.note')),
        h('div', { className: 'nb-note' }, `${t('team.file')} ${formatters.text(value.file, 120)}`),
        h(
          'div',
          { className: 'nb-note' },
          fill(t('team.window'), { d: formatters.count(window.days), since: formatters.day(window.since), n: formatters.count(sources.length) }),
        ),
        h(
          'div',
          { className: 'nb-team__cards' },
          cards.map(([label, value, detail]) =>
            h(
              'div',
              { key: label, className: 'nb-team__card' },
              h('b', null, label),
              h('span', { className: 'n' }, value),
              detail === '' ? null : h('div', { className: 'd' }, detail),
            ),
          ),
        ),
        refusals.length > 0
          ? h('div', { className: 'nb-advice' }, fill(t('team.lower'), { n: formatters.count(refusals.length) }))
          : null,
        trend.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'nb-note nb-note--quiet' }, t('team.trend')),
              h(
                'table',
                { className: 'nb-table nb-table--compact' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { className: 'nb-th', scope: 'col' }, t('team.week')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.records')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.learnable')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.mergesColumn')),
                    h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('team.rollbacks')),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  trend.slice(-8).map((row) =>
                    h(
                      'tr',
                      { key: String(row.week) },
                      h('td', { className: 'nb-td' }, formatters.text(row.week, 12)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.records)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.learnable)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.merges)),
                      h('td', { className: 'nb-td nb-td--num' }, formatters.count(row.rollbacks)),
                    ),
                  ),
                ),
              ),
            )
          : null,
        evidence.length > 0
          ? h(
              'div',
              null,
              h('div', { className: 'nb-note nb-note--quiet' }, t('team.evidence')),
              h(
                'div',
                { className: 'nb-approve__list' },
                evidence.map((item, index) =>
                  h(
                    'div',
                    { key: index },
                    `[${formatters.text(item.status, 20)}] ${formatters.text(item.label, 80)} ` +
                      `${formatters.text(typeof item.value === 'object' ? JSON.stringify(item.value) : item.value, 120)} ` +
                      `· ${formatters.text(item.source, 80)}`,
                  ),
                ),
              ),
            )
          : null,
        control(t('team.reload')),
      )
    }

    /**
     * The box an opened thing puts under itself.
     *
     * It takes keyboard focus when it opens, so the next Tab is inside it
     * rather than on the next row's buttons; closing it hands focus back to
     * the control that opened it; and Escape closes it. Those three are what
     * makes a panel that opens below a row usable without a mouse.
     */
    function Drawer(props) {
      const { id, onClose, className, children } = props
      return h(
        'div',
        {
          id,
          className: className ? `nb-drawer ${className}` : 'nb-drawer',
          ref: reveal,
          tabIndex: -1,
          onKeyDown: (event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            onClose()
          },
        },
        children,
      )
    }

    /** A key/value sheet: the shape every chain is printed in. */
    function facts(t) {
      const rows = []
      const add = (key, value) => {
        if (value === null || value === undefined || value === '') return
        rows.push(
          h(
            'div',
            { key, className: 'nb-trace__row' },
            h('div', { className: 'nb-trace__key' }, key),
            h('div', { className: 'nb-trace__value' }, value),
          ),
        )
      }
      const list = (items) => h('div', { className: 'nb-trace__list' }, items)
      return {
        add,
        list,
        /** Gaps and warnings, which every kind of chain can carry. */
        addAll(key, items) {
          const lines = (Array.isArray(items) ? items : []).filter((line) => typeof line === 'string' && line !== '')
          if (lines.length === 0) return
          // The sentences are the kernel's (English); the label says so once,
          // rather than leaving a Chinese reader to wonder which half is missing.
          add(key, list([h('div', { key: 'why', className: 'nb-note nb-note--quiet' }, t('kernel.english')), ...lines.map((line, index) => h('div', { key: index }, `· ${formatters.text(line, 260)}`))]))
        },
        node: () => h('div', { className: 'nb-trace' }, rows),
      }
    }

    /** A ref that opens its own chain, when the page has somewhere to open it. */
    function RefButton(props) {
      // Not `ref`: React keeps that name for itself and would not pass it here.
      const { refId, onChain, fallback } = props
      const text = formatters.text(refId, 48)
      if (typeof onChain !== 'function' || typeof refId !== 'string' || refId === '') return text === '' ? (fallback ?? '—') : text
      return h('button', { type: 'button', className: 'nb-btn nb-btn--ref', onClick: (event) => onChain(refId, event?.currentTarget ?? null) }, text)
    }

    /** A timestamp short enough to read in a list: `2026-12-09 05:51`. */
    function stamp(value) {
      return formatters.text(value, 16).replace('T', ' ')
    }

    /**
     * One proposal's chain: what it claims, what it cited, what it became.
     *
     * The evidence rows name sessions, and a session is a chain of its own — so
     * each one is a control when the page has somewhere to open it.
     */
    function TracePanel(props) {
      const { trace, error, loading, t, onChain } = props
      if (loading) return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      if (error !== null) {
        return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, error))
      }
      if (trace === null) return null
      if (trace.kind !== 'proposal') return h(ChainView, { trace, t, onChain })
      const sheet = facts(t)
      const proposal = trace.proposal ?? {}
      const overrode = (Array.isArray(proposal.overrode) ? proposal.overrode : []).filter((item) => typeof item === 'string' && item !== '')
      const automatic = overrode.includes('auto-merge')
      sheet.add(t('trace.claim'), formatters.text(proposal.claim, 400))
      sheet.add(
        t('trace.risk'),
        [
          word(t, `risk.${proposal.risk}`, formatters.text(proposal.risk, 20)),
          proposal.forced === true
            ? `${t(automatic ? 'trace.autoMerged' : 'trace.forced')}${!automatic && overrode.length > 0 ? ` (${overrode.map((item) => formatters.text(item, 60)).join(', ')})` : ''}`
            : null,
        ]
          .filter(Boolean)
          .join(' · '),
      )
      sheet.add(
        t('trace.status'),
        [
          word(t, `status.${proposal.status}`, formatters.text(proposal.status, 20)),
          stamp(proposal.appliedAt ?? proposal.rejectedAt ?? proposal.rolledBackAt ?? null),
        ]
          .filter((part) => part !== null && part !== '' && part !== '—')
          .join(' · '),
      )
      // A rejection has a refusal; the sentence beside the code is what a
      // reader acts on.
      if (trace.refusal) {
        sheet.add(
          t('trace.refusal'),
          [formatters.text(trace.refusal.code, 80), formatters.text(trace.refusal.advice, 220)].filter(Boolean).join(' · '),
        )
      }
      sheet.add(t('trace.reason'), formatters.text(proposal.reason, 300))
      const evidence = Array.isArray(trace.evidence) ? trace.evidence : []
      if (evidence.length > 0) {
        sheet.add(
          t('trace.evidence'),
          sheet.list(
            evidence.map((entry, index) =>
              h(
                'div',
                { key: index },
                h(RefButton, { refId: entry?.session, onChain, fallback: '—' }),
                `:${entry?.step ?? 0}:${entry?.signal ?? '?'} · ` +
                  (entry?.observed === true ? t('trace.observed') : entry?.observed === false ? t('trace.unobserved') : '—'),
              ),
            ),
          ),
        )
      }
      if (trace.merge) {
        sheet.add(
          t('trace.merge'),
          trace.merge.kind === 'memory'
            ? `${t('trace.memory')} ${trace.merge.id} · ${word(t, `lifecycle.${trace.merge.lifecycle}`, trace.merge.lifecycle ?? '—')}`
            : h(
                'span',
                null,
                h(RefButton, { refId: trace.merge.target, onChain, fallback: '—' }),
                ` · ${trace.merge.live === true ? t('merge.live') : t('merge.replaced')}`,
              ),
        )
      }
      const reads = trace.reads ?? {}
      sheet.add(
        t('trace.reads'),
        reads.last ? `${formatters.count(reads.count)} · ${fill(t('trace.readsLast'), { t: formatters.day(reads.last) })}` : formatters.count(reads.count),
      )
      const history = Array.isArray(trace.history) ? trace.history : []
      if (history.length > 0) {
        sheet.add(
          t('trace.history'),
          sheet.list(
            history.map((entry, index) =>
              h(
                'div',
                { key: index },
                [stamp(entry?.ts), formatters.text(entry?.event, 60), formatters.text(entry?.reason, 60)].filter(Boolean).join(' · '),
              ),
            ),
          ),
        )
      }
      sheet.addAll(t('trace.gaps'), trace.gaps)
      sheet.addAll(t('trace.warnings'), trace.warnings)
      return sheet.node()
    }

    /** Whichever chain the kernel resolved the ref to. */
    function ChainView(props) {
      const { trace, t, onChain } = props
      if (trace === null || trace === undefined) return null
      if (trace.kind === 'proposal') return h(TracePanel, { trace, error: null, loading: false, t, onChain })
      if (trace.kind === 'skill') return h(SkillChain, { trace, t, onChain })
      if (trace.kind === 'session') return h(SessionChain, { trace, t, onChain })
      // A kind this page has no view for is printed rather than hidden: a newer
      // kernel must not make a chain disappear.
      return h('pre', { className: 'nb-code', style: { whiteSpace: 'pre-wrap' } }, JSON.stringify(trace, null, 2))
    }

    /**
     * One skill's chain: which body is live, what shadowed it, every stored
     * version with the proposal that wrote it, and whether anyone opened it.
     *
     * Shadowing is the fact that decides whether the rule is loaded at all, so
     * it is a row of its own rather than a footnote to the live body.
     */
    function SkillChain(props) {
      const { trace, t, onChain } = props
      const sheet = facts(t)
      const skill = trace.skill
      if (trace.found === true && skill !== null && skill !== undefined) {
        const live = skill.live ?? {}
        const shadowed = Array.isArray(skill.shadowed) ? skill.shadowed : []
        const versions = Array.isArray(skill.versions) ? skill.versions : []
        const proposals = Array.isArray(skill.proposals) ? skill.proposals : []
        const reads = skill.reads ?? {}
        sheet.add(
          t('skill.live'),
          [`${live.scope ?? '—'}:${live.hash ?? '—'}`, typeof live.bytes === 'number' ? fill(t('skill.bytes'), { n: formatters.count(live.bytes) }) : null]
            .filter(Boolean)
            .join(' · '),
        )
        sheet.add(t('skill.description'), formatters.text(live.description, 300))
        sheet.add(
          t('trace.reads'),
          [
            formatters.count(reads.count),
            reads.last ? fill(t('trace.readsLast'), { t: formatters.day(reads.last) }) : null,
            fill(t('skill.readsWindow'), { n: formatters.count(reads.inWindow) }),
          ]
            .filter(Boolean)
            .join(' · '),
        )
        if (shadowed.length > 0) {
          sheet.add(
            t('skill.shadowed'),
            sheet.list(shadowed.map((item, index) => h('div', { key: index }, `${item?.scope ?? '—'}:${item?.hash ?? '—'}`))),
          )
        }
        if (versions.length > 0) {
          sheet.add(
            t('skill.versions'),
            sheet.list(
              versions.map((version, index) =>
                h(
                  'div',
                  { key: index },
                  [formatters.text(version?.hash, 16), formatters.day(version?.at), formatters.text(version?.reason, 60)].filter(Boolean).join(' · '),
                ),
              ),
            ),
          )
        } else {
          sheet.add(t('skill.versions'), t('skill.noVersions'))
        }
        if (proposals.length > 0) {
          sheet.add(
            t('skill.proposals'),
            sheet.list(
              proposals.map((proposal, index) =>
                h(
                  'div',
                  { key: index },
                  h(RefButton, { refId: proposal?.id, onChain, fallback: '—' }),
                  ` · ${word(t, `status.${proposal?.bucket}`, String(proposal?.bucket ?? '—'))} · ${formatters.day(proposal?.at)} · ` +
                    `${word(t, `action.${proposal?.action}`, String(proposal?.action ?? ''))}` +
                    `${proposal?.forced === true ? ` · ${t('trace.forced')}` : ''}` +
                    `${proposal?.refusal ? ` · ${formatters.text(proposal.refusal, 60)}` : ''}`,
                ),
              ),
            ),
          )
        }
      }
      sheet.addAll(t('trace.gaps'), trace.gaps)
      sheet.addAll(t('trace.warnings'), trace.warnings)
      return sheet.node()
    }

    /**
     * One session's chain: the turns it produced, the windows they opened, and
     * the proposals that cite it. This is the only chain that starts at the
     * beginning, and the one to open when the loop looks idle.
     */
    function SessionChain(props) {
      const { trace, t, onChain } = props
      const sheet = facts(t)
      const session = trace.session
      if (trace.found === true && session !== null && session !== undefined) {
        const records = Array.isArray(session.records) ? session.records : []
        const batches = Array.isArray(session.batches) ? session.batches : []
        const proposals = Array.isArray(session.proposals) ? session.proposals : []
        if (session.learnable === true) sheet.add(t('session.learnable'), '✓')
        if (records.length > 0) {
          const shown = records.slice(-TURNS_SHOWN)
          sheet.add(
            t('session.turns'),
            sheet.list([
              records.length > shown.length
                ? h('div', { key: 'earlier' }, fill(t('session.earlier'), { n: formatters.count(records.length - shown.length) }))
                : null,
              ...shown.map((row, index) => {
                const signals = (Array.isArray(row?.signals) ? row.signals : []).map((signal) => {
                  const refs = (Array.isArray(signal?.refs) ? signal.refs : []).map((ref) => formatters.text(ref, 160)).filter(Boolean)
                  return `${signal?.type ?? '?'}:${signal?.name ?? '?'}${signal?.count ? ` ×${signal.count}` : ''}${refs.length > 0 ? ` — ${refs.join(' / ')}` : ''}`
                })
                return h(
                  'div',
                  { key: index },
                  [stamp(row?.ts), formatters.text(row?.tool, 40), formatters.text(row?.outcome, 20), row?.source ? `[${formatters.text(row.source, 30)}]` : null, signals.length > 0 ? signals.join(' · ') : null]
                    .filter(Boolean)
                    .join('  '),
                )
              }),
            ]),
          )
        }
        if (batches.length > 0) {
          sheet.add(
            t('session.batches'),
            sheet.list(
              batches.map((batch, index) =>
                h(
                  'div',
                  { key: index },
                  [
                    formatters.text(batch?.id, 40),
                    batch?.closeReason ? word(t, `close.${batch.closeReason}`, batch.closeReason) : t('session.open'),
                    typeof batch?.produced === 'number' ? fill(t('session.produced'), { n: batch.produced }) : null,
                    formatters.day(batch?.closedAt ?? batch?.created),
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ),
              ),
            ),
          )
        }
        if (proposals.length > 0) {
          sheet.add(
            t('session.proposals'),
            sheet.list(
              proposals.map((proposal, index) =>
                h(
                  'div',
                  { key: index },
                  h(RefButton, { refId: proposal?.id, onChain, fallback: '—' }),
                  ` · ${word(t, `status.${proposal?.bucket}`, String(proposal?.bucket ?? '—'))} · ${word(t, `scope.${proposal?.scope}`, String(proposal?.scope ?? ''))}/${word(t, `action.${proposal?.action}`, String(proposal?.action ?? ''))} · ${formatters.text(proposal?.target, 60)}`,
                ),
              ),
            ),
          )
        }
      }
      sheet.addAll(t('trace.gaps'), trace.gaps)
      sheet.addAll(t('trace.warnings'), trace.warnings)
      return sheet.node()
    }

    /** The one place a chain can be asked for by name. */
    function ChainLookup(props) {
      const { t, value, onChange, onSubmit } = props
      return h(
        'form',
        {
          className: 'nb-lookup',
          onSubmit: (event) => {
            event.preventDefault()
            onSubmit()
          },
        },
        h('label', { className: 'nb-lookup__label', htmlFor: 'nb-chain-ref' }, t('chain.label')),
        h('input', {
          id: 'nb-chain-ref',
          className: 'nb-lookup__input',
          type: 'text',
          value,
          placeholder: t('chain.hint'),
          autoComplete: 'off',
          spellCheck: false,
          onChange: (event) => onChange(event.target.value),
        }),
        h('button', { type: 'submit', className: 'nb-btn nb-btn--solid nb-btn--primary' }, t('chain.open')),
      )
    }

    /** The chain that was asked for, with the way back and the way out. */
    function ChainPanel(props) {
      const { chain, t, onClose, onBack, onChain, onRetry } = props
      const kind = chain.trace?.kind
      const error = chain.errorKey !== null ? t(chain.errorKey) : chain.error
      return h(
        Drawer,
        { id: 'nb-chain-panel', className: 'nb-chain', onClose },
        h(
          'div',
          { className: 'nb-chain__head' },
          h('span', { className: 'nb-chain__kind' }, typeof kind === 'string' ? word(t, `chain.kind.${kind}`, kind) : ''),
          h('code', { className: 'nb-code nb-code--inline' }, chain.ref),
          h('span', { className: 'nb-chain__spacer' }),
          chain.back.length > 0 ? h('button', { type: 'button', className: 'nb-btn', onClick: onBack }, t('chain.back')) : null,
          h('button', { type: 'button', className: 'nb-btn', onClick: onClose }, t('chain.close')),
        ),
        chain.loading
          ? h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, t('trace.loading')))
          : error !== null
            ? h(
                'div',
                { className: 'nb-trace' },
                h('div', { className: 'nb-note' }, error),
                h('button', { type: 'button', className: 'nb-btn', onClick: onRetry }, t('act.retry')),
              )

            : h(ChainView, { trace: chain.trace, t, onChain }),
      )
    }

    /**
     * What the gate decided, newest first: the rows behind the counts.
     *
     * A page that lists only what is still waiting cannot answer "what happened
     * to the proposal I filed"; this is the list that can, and every row opens
     * the chain of the proposal it names.
     */
    function Recent(props) {
      const { recent, t, onChain } = props
      const rows = Array.isArray(recent?.rows) ? recent.rows : []
      if (rows.length === 0) return null
      const more = num(recent?.more)
      return h(
        'div',
        null,
        h(
          'table',
          { className: 'nb-table nb-table--compact nb-table--recent' },
          h('caption', { className: 'nb-sr-only' }, t('recent.title')),
          h(
            'thead',
            null,
            h(
              'tr',
              null,
              h('th', { className: 'nb-th', scope: 'col' }, t('recent.decision')),
              h('th', { className: 'nb-th', scope: 'col' }, t('th.object')),
              h('th', { className: 'nb-th', scope: 'col' }, t('recent.when')),
              h('th', { className: 'nb-th', scope: 'col' }, t('th.id')),
            ),
          ),
          h(
            'tbody',
            null,
            rows.map((row, index) => {
              const bucket = String(row?.bucket ?? '')
              // The tone of a *fault* is the kernel's; a person deciding is not one.
              const tone = decisionTone(bucket, typeof row?.tone === 'string' ? row.tone : null)
              const object = [word(t, `scope.${row?.scope}`, row?.scope), word(t, `action.${row?.action}`, row?.action)].filter(Boolean).join(' · ')
              // Why it was refused, in the form that is true: the kernel's own
              // sentence when the kernel refused it, the person's words when a
              // person did (a proposal written before the kernel recorded which
              // is read by its code). A rollback shows its reason unless nobody
              // wrote one; a merge has nothing to say.
              const human = row?.reasonSource === 'human' || (typeof row?.reasonSource !== 'string' && row?.code === 'manual')
              // A kernel this page has no sentence for falls back to the kernel's
              // own message, rather than to nothing.
              const advice = bucket === 'rejected' && !human ? formatters.text(row?.advice, 220) || formatters.text(row?.reason, 200) : ''

              const reason =
                bucket === 'rejected' ? (human ? row?.reason : null) : bucket === 'rolled_back' && row?.reason !== 'manual' ? row?.reason : null
              // The badge already says a human refused it; printing `manual` under
              // the person's own sentence adds a kernel label to a human decision.
              const code = bucket === 'rejected' && human ? null : row?.code
              return h(
                'tr',
                { key: String(row?.id ?? index) },
                h(
                  'td',
                  { className: 'nb-td' },
                  h('span', { className: `nb-verdict nb-verdict--${tone}` }, word(t, `status.${bucket}`, bucket === '' ? '—' : bucket)),
                  row?.forced === true ? h('div', { className: 'nb-advice' }, t(row?.autoMerged === true ? 'trace.autoMerged' : 'trace.forced')) : null,
                  code ? h('code', { className: 'nb-code' }, String(code)) : null,
                  advice !== '' ? h('div', { className: 'nb-advice' }, advice) : null,
                ),
                h(
                  'td',
                  { className: 'nb-td' },
                  h('div', { className: 'nb-claim' }, formatters.text(row?.claim, 200) || t('pending.noClaim')),
                  h(
                    'div',
                    { className: 'nb-obj' },
                    object,
                    row?.target ? ` · ${row.target}` : '',
                    row?.risk ? ` · ${word(t, `risk.${row.risk}`, row.risk)}` : '',
                  ),
                  reason ? h('div', { className: 'nb-advice' }, formatters.text(reason, 200)) : null,
                ),
                h('td', { className: 'nb-td nb-age' }, formatters.day(row?.at)),
                h('td', { className: 'nb-td nb-td--id' }, h(RefButton, { refId: row?.id, onChain, fallback: '—' })),
              )
            }),
          ),
        ),
        more > 0 ? h('p', { className: 'nb-note nb-note--quiet nb-recent__more' }, fill(t('recent.more'), { n: formatters.count(more) })) : null,
      )
    }

    /** Which of the waiting proposals the table shows. */
    function VerdictFilter(props) {
      const { t, value, counts, onChange } = props
      return h(
        'div',
        { className: 'nb-filter', role: 'group', 'aria-label': t('filter.label') },
        ['all', 'pass', 'refused'].map((key) =>
          h(
            'button',
            {
              key,
              type: 'button',
              className: 'nb-btn',
              'aria-pressed': value === key ? 'true' : 'false',
              onClick: () => onChange(key),
            },
            `${t(`filter.${key}`)} ${formatters.count(counts[key])}`,
          ),
        ),
      )
    }

    /**
     * The summary a human approves.
     *
     * It is the kernel's own `proposal show`, so the page cannot show a summary
     * the command would not show: what the proposal claims, what it would
     * change, what evidence stands behind it, what would be written, and the
     * command that will run. For a skill that includes the replay run the gate
     * will read — the card, how it scores, and the two commands it measured —
     * because that measurement is what the gate decides on. For a memory entry
     * there is no body to show: what gets written is the claim above, and the
     * page says so rather than leaving the row out.
     *
     * The verdict the row already carries is repeated here, right above the
     * button. A reader who opened this panel to merge should not have to
     * remember what the row said, and the page never refuses on its own: the
     * button stays, and the kernel is the one that refuses.
     *
     * The merge button is deliberately not on the row: a row is a list, and a
     * list that merges on a glance turns the gate into a reflex. The cost of
     * the gate is paid here, in reading, rather than in the absence of a
     * button.
     */
    function ApprovalSummary(props) {
      const { id, summary, row, t, busy, error, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy } = props
      // The row can leave the table while this panel is open — another window,
      // or a terminal, decided the proposal. The panel is not taken away from
      // the reader; it stays, and says what became of the proposal.
      const gone = row === null || row === undefined
      if (summary === null || summary === undefined) {
        // A read that failed is not a panel that is still reading: it says what
        // went wrong and offers the read again.
        return h(
          'div',
          { className: 'nb-approve' },
          h('div', { className: 'nb-approve__title' }, fill(t('act.title.approve'), { id })),
          error !== null ? h('div', { className: 'nb-approve__error' }, error) : h('div', { className: 'nb-note' }, t('act.reading')),
          gone ? h('div', { className: 'nb-approve__notice' }, t('act.gone')) : null,
          h(
            'div',
            { className: 'nb-approve__actions' },
            error !== null ? h('button', { type: 'button', className: 'nb-btn', onClick: onRetry }, t('act.retry')) : null,
            h('button', { type: 'button', className: 'nb-btn', onClick: onCancel }, t('act.cancel')),
          ),
        )
      }
      const proposal = summary.proposal ?? {}
      // What `accept` does with this proposal is not the same for every veto. A
      // risk or replay-gate veto makes it refuse and leave the proposal waiting:
      // the page may offer the merge and let the kernel say no. A target fence
      // or a structural rule makes it *move the proposal to `rejected/`* with the
      // kernel's own sentence as the reason — a button labelled "merge" would do
      // the opposite of what it says, so it is not offered. A veto the kernel
      // could not evaluate is not a prediction at all.
      const veto = gone ? null : row.veto ?? null
      const vetoType = typeof veto?.type === 'string' ? veto.type : null
      // Whether `accept` settles a proposal it refuses is the kernel's answer, and a
      // kernel that states it is believed; an older one does not, and then the types
      // say which is which.
      const settles = typeof veto?.settles === 'boolean' ? veto.settles : vetoType === 'target' || vetoType === 'rule'
      const unjudged = vetoType === 'unreadable'
      const mergeable = !settles && !unjudged
      const bucket = typeof summary.bucket === 'string' ? summary.bucket : null
      const decided = bucket !== null && bucket !== 'pending'
      const waiting = !gone && !decided
      const canMerge = waiting && mergeable
      const body = typeof proposal.patch?.after === 'string' ? proposal.patch.after : null
      const warnings = []
      if (typeof summary.rollbackWarning === 'string') warnings.push(summary.rollbackWarning)
      if (typeof summary.shadowWarning === 'string') warnings.push(summary.shadowWarning)
      for (const note of Array.isArray(summary.notes) ? summary.notes : []) warnings.push(String(note))
      const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
      const provenance = Array.isArray(summary.evidenceProvenance) ? summary.evidenceProvenance : []
      const rows = []
      const add = (key, value) => {
        if (value === null || value === undefined || value === '') return
        rows.push(
          h(
            'div',
            { key, className: 'nb-approve__row' },
            h('div', { className: 'nb-approve__key' }, key),
            h('div', { className: 'nb-approve__value' }, value),
          ),
        )
      }
      add(
        t('act.change'),
        [
          word(t, `scope.${proposal.scope}`, proposal.scope),
          word(t, `action.${proposal.action}`, proposal.action),
          proposal.target,
          word(t, `risk.${proposal.risk}`, proposal.risk),
        ]
          .filter(Boolean)
          .join(' · '),
      )
      // A memory entry is more than its claim: what kind of claim it is, the
      // tags it will be filtered by, and the dates it applies between are all
      // written with it, so they are part of what is being approved.
      if (proposal.scope === 'memory') {
        // The kernel writes `fact` when a new entry names no kind; an amend that
        // names none keeps the kind of the entry it replaces, which this document
        // does not carry.
        const kind = typeof proposal.kind === 'string' && proposal.kind !== '' ? proposal.kind : proposal.action === 'add' ? 'fact' : null
        if (kind !== null) add(t('act.kind'), formatters.text(kind, 40))

        if (Array.isArray(proposal.tags) && proposal.tags.length > 0) {
          add(t('act.tags'), proposal.tags.map((tag) => formatters.text(tag, 40)).join(', '))
        }
        const applies = [
          typeof proposal.validFrom === 'string' ? fill(t('act.appliesFrom'), { d: formatters.day(proposal.validFrom) }) : null,
          typeof proposal.validUntil === 'string' ? fill(t('act.appliesThrough'), { d: formatters.day(proposal.validUntil) }) : null,
        ].filter(Boolean)
        if (applies.length > 0) add(t('act.applies'), applies.join(' · '))
      }
      // The word the agent wrote for itself beside the word the kernel computed
      // from the evidence. The gate compares the declared word with the store's
      // minimum; an unattended merge additionally requires the computed word to
      // be `high`, because no person is reading.
      const declared = typeof proposal.confidence === 'string' ? proposal.confidence : null
      const derived = typeof row?.confidence === 'string' ? row.confidence : null
      if (declared !== null || derived !== null) {
        add(
          t('act.confidence'),
          [
            declared !== null ? fill(t('act.declared'), { w: word(t, `confidenceWord.${declared}`, declared) }) : null,
            derived !== null ? fill(t('act.derived'), { w: word(t, `confidenceWord.${derived}`, derived) }) : null,
          ]
            .filter(Boolean)
            .join(' · '),
        )
      }
      if (evidence.length === 0) {
        add(t('act.evidence'), t('act.noEvidence'))
      } else {
        add(
          t('act.evidence'),
          h(
            'div',
            { className: 'nb-approve__list' },
            evidence.map((entry, index) => {
              const seen = provenance.find((candidate) => candidate?.session === entry?.session && candidate?.signal === entry?.signal)
              const split = Object.entries(seen?.layers ?? {})
                .map(([layer, n]) => `${layer} ${n}`)
                .join(', ')
              const detail =
                seen === undefined
                  ? ''
                  : Number(seen.observed) > 0
                    ? ` · ${fill(t('act.seen'), { n: seen.observed, split: split || '—' })}`
                    : ` · ${t('act.never')}`
              return h(
                'div',
                { key: index },
                h(RefButton, { refId: entry?.session, onChain, fallback: '—' }),
                `:${entry?.step ?? 0}:${entry?.signal ?? '?'}${detail}`,
              )
            }),
          ),
        )
      }
      const measured = summary.measured
      if (measured !== null && typeof measured === 'object') {
        const command = (label, text) =>
          h('div', null, h('span', { className: 'nb-approve__key' }, `${label} `), h('code', { className: 'nb-code nb-code--inline' }, text))
        add(
          t('act.measured'),
          h(
            'div',
            { className: 'nb-approve__list' },
            h(
              'div',
              null,
              fill(t('act.measuredMeta'), {
                card: formatters.text(measured.task, 60) || '—',
                score: formatters.text(measured.score, 20) || '—',
                runs: formatters.count(measured.runs),
              }),
            ),
            typeof measured.baseline === 'string' ? command(t('act.baseline'), formatters.text(measured.baseline, 200)) : null,
            typeof measured.candidate === 'string' ? command(t('act.candidate'), formatters.text(measured.candidate, 200)) : null,
          ),
        )
      }
      if (body !== null) {
        add(t('act.body'), h('pre', { className: 'nb-approve__body' }, body))
      } else if (proposal.scope === 'memory' && (proposal.action === 'add' || proposal.action === 'amend')) {
        add(t('act.body'), t('act.bodyIsClaim'))
      } else if (proposal.scope === 'memory' && proposal.action === 'retire') {
        add(t('act.body'), t('act.bodyRetire'))
      } else {
        add(t('act.body'), t('act.none'))
      }
      if (canMerge) add(t('act.command'), h('code', { className: 'nb-code nb-code--inline' }, `nebis proposal accept ${proposal.id ?? id}`))
      const settled = decided
        ? fill(t('act.notPending'), { bucket: word(t, `status.${bucket}`, bucket) })
        : gone
          ? t('act.gone')
          : null
      return h(
        'div',
        { className: 'nb-approve' },
        h('div', { className: 'nb-approve__title' }, fill(t('act.title.approve'), { id: proposal.id ?? id })),
        h('div', { className: 'nb-approve__key' }, t('act.claim')),
        h('div', { className: 'nb-approve__claim' }, formatters.text(proposal.claim, 400) || t('pending.noClaim')),
        rows,
        warnings.length > 0
          ? h(
              'div',
              { className: 'nb-approve__warnings' },
              h('div', { className: 'nb-approve__key' }, t('act.warnings')),
              ...warnings.map((warning, index) => h('div', { key: index, className: 'nb-note' }, `· ${warning}`)),
            )
          : null,
        gone
          ? null
          : h(
              'div',
              { className: `nb-approve__verdict${veto ? ' nb-approve__verdict--blocked' : ''}` },
              h('div', { className: 'nb-approve__key' }, t('th.verdict')),
              h(Verdict, { row, t }),
              veto ? h('div', { className: 'nb-approve__hint' }, settles ? t('act.blockedSettle') : unjudged ? t('act.blockedUnknown') : t('act.blocked')) : null,
              // The kernel can answer the question this row raises, for this one
              // proposal, in its own words: `nebis explain <id>`. Asking costs a
              // spawn, so the reader asks.
              typeof onWhy === 'function'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'nb-btn nb-btn--chip',
                      'aria-expanded': why !== null && why !== undefined ? 'true' : 'false',
                      onClick: onWhy,
                    },
                    t('act.why'),
                  )
                : null,
            ),
        settled !== null ? h('div', { className: 'nb-approve__notice' }, settled) : null,
        h(Why, { why, t }),
        error !== null ? h('div', { className: 'nb-approve__error' }, error) : null,
        h(
          'div',
          { className: 'nb-approve__actions' },
          canMerge
            ? h(
                'button',
                { type: 'button', className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: busy, onClick: onConfirm },
                busy ? t('act.busy') : t('act.confirm'),
              )
            : null,
          // A proposal the gate would refuse is not a dead end: the decision
          // left to make is usually to stop it waiting, and that decision is
          // made here rather than by closing this and finding the row again.
          veto && waiting && typeof onRefuse === 'function'
            ? h(
                'button',
                { type: 'button', className: 'nb-btn nb-btn--solid nb-btn--danger', disabled: busy, onClick: onRefuse },
                t('act.refuseHere'),
              )
            : null,
          h('button', { type: 'button', className: 'nb-btn', disabled: busy, onClick: onCancel }, t('act.cancel')),
        ),
      )
    }

    /**
     * The refusal form.
     *
     * The reason is the human's own sentence and the kernel stores it as
     * theirs — it is never classified into the kernel's refusal vocabulary —
     * so it is asked for rather than assumed, and the button that refuses is
     * disabled until there is one. (The kernel would accept an empty reason and
     * record `manual`, which tells the next reader nothing.) The next person to
     * read the proposal is the one who benefits from a reason.
     */
    function RefuseForm(props) {
      const { id, reason, t, busy, gone, onReason, onConfirm, onCancel, error } = props
      const field = `nb-reason-${slugOf(id)}`
      const written = reason.trim().length > 0
      return h(
        'div',
        { className: 'nb-approve' },
        h('div', { className: 'nb-approve__title' }, fill(t('act.title.reject'), { id: id ?? '' })),
        h('label', { className: 'nb-approve__key', htmlFor: field }, t('act.reason')),
        h('textarea', {
          id: field,
          className: 'nb-textarea',
          ref: reveal,
          value: reason,
          rows: 3,
          maxLength: MAX_REASON,
          onChange: (event) => onReason(event.target.value),
        }),
        h(
          'div',
          { className: 'nb-refuse__meta' },
          h('span', null, written ? '' : t('act.reasonNeed')),
          h('span', null, `${reason.length} / ${MAX_REASON}`),
        ),
        gone ? h('div', { className: 'nb-approve__notice' }, t('act.gone')) : null,
        error !== null ? h('div', { className: 'nb-approve__error' }, error) : null,
        h(
          'div',
          { className: 'nb-approve__actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'nb-btn nb-btn--solid nb-btn--danger',
              disabled: busy || !written || gone === true,
              onClick: onConfirm,
            },
            busy ? t('act.busy') : t('act.confirmReject'),
          ),
          h('button', { type: 'button', className: 'nb-btn', disabled: busy, onClick: onCancel }, t('act.cancel')),
        ),
      )
    }

    /**
     * The panel an action opens, wherever its proposal is.
     *
     * Under its row while the proposal is still waiting; on its own once the row
     * has left the table, because a document somebody is reading must not vanish
     * because the store changed underneath them.
     */
    function ActionDrawer(props) {
      const { action, row, error, t, onReason, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy } = props
      return h(
        Drawer,
        { id: `nb-drawer-${slugOf(action.id)}`, onClose: onCancel },
        action.kind === 'approve'
          ? h(ApprovalSummary, {
              id: action.id,
              row,
              summary: action.summary,
              t,
              busy: action.busy,
              error,
              onConfirm,
              onCancel,
              onRetry,
              onRefuse: typeof onRefuse === 'function' ? () => onRefuse(action.id) : null,
              onChain,
              why,
              onWhy,
            })
          : h(RefuseForm, {
              id: action.id,
              reason: action.reason,
              t,
              busy: action.busy,
              gone: row === null,
              error,
              onReason,
              onConfirm,
              onCancel,
            }),
      )
    }

    function ProposalIcon({ scope }) {
      const path = scope === 'skill'
        ? 'M8 6 3 12l5 6m8-12 5 6-5 6m-3-14-2 16'
        : 'M6 3.5h12a1 1 0 0 1 1 1V21l-7-4-7 4V4.5a1 1 0 0 1 1-1ZM9 8h6m-6 4h4'
      return h('span', { className: `nb-symbol${scope === 'skill' ? ' nb-symbol--skill' : ''}`, 'aria-hidden': 'true' },
        h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: path }),
        ),
      )
    }

    function Pending(props) {
      const {
        rows,
        t,
        onTrace,
        onAction,
        active,
        trace,
        tracing,
        traceError,
        action,
        error,
        onReason,
        onConfirm,
        onCancel,
        onRetry,
        onRefuse,
        onChain,
        filter,
        why,
        onWhy,
      } = props
      if (!Array.isArray(rows) || rows.length === 0) return null
      // The filter narrows by the kernel's own verdict field; it counts nothing.
      // A row with a panel open stays whatever the filter says: narrowing the
      // list must not take away the document being read.
      const visible = rows.filter((row) => rowShown(row, filter) || row?.id === action?.id || row?.id === active)
      if (visible.length === 0) return h('div', { className: 'nb-empty' }, h('span', null, t('filter.none')))
      return h(
        'ul',
        { className: 'nb-inbox', 'aria-label': t('section.pending') },
        visible.map((row) => {
          const open = active === row.id
          const acting = action?.id === row.id
          const reviewing = acting && action.kind === 'approve'
          const refusing = acting && action.kind === 'reject'
          const drawerId = `nb-drawer-${slugOf(row.id)}`
          const claim = typeof row.claim === 'string' ? row.claim.trim() : ''
          const age = Number.isFinite(row.ageDays) && row.ageDays >= 0
            ? row.ageDays === 0
              ? t('pending.underDay')
              : `${row.ageDays} ${row.ageDays === 1 ? t('unit.day') : t('unit.days')}`
            : null
          const meta = [
            word(t, `scope.${row.scope}`, row.scope),
            word(t, `action.${row.action}`, row.action),
            claim && row.target,
            row.risk && word(t, `risk.${row.risk}`, row.risk),
            row.confidence && word(t, `confidence.${row.confidence}`, row.confidence),
            age,
          ].filter(Boolean)
          const control = (label, expanded, click, primary = false) => h(
            'button',
            {
              type: 'button',
              id: primary ? `nb-review-${slugOf(row.id)}` : undefined,
              className: primary ? 'nb-btn nb-review' : 'nb-btn',
              'aria-expanded': expanded ? 'true' : 'false',
              'aria-controls': expanded ? drawerId : undefined,
              onClick: (event) => click(event?.currentTarget ?? null),
            },
            t(label),
          )
          return h(
            'li',
            { key: String(row.id), className: 'nb-entry' },
            h(
              'div',
              { className: 'nb-proposal' },
              h(ProposalIcon, { scope: row.scope }),
              h(
                'div',
                { className: 'nb-description' },
                h('h3', { className: 'nb-claim' }, claim || row.target || t('pending.noClaim')),
                h('div', { className: 'nb-obj' }, meta.join(' · ')),
                h('div', { className: 'nb-state' }, h(Verdict, { row, t }), h('code', { className: 'nb-id' }, formatters.text(row.id, 40))),
              ),
              h(
                'div',
                { className: 'nb-actions' },
                control(row.veto ? 'act.reasonReview' : 'act.review', reviewing, (el) => onAction('approve', row.id, el), true),
                control(open ? 'trace.close' : 'act.trace', open, (el) => onTrace(row.id, el)),
                control('act.reject', refusing, (el) => onAction('reject', row.id, el)),
              ),
            ),
            open ? h(
              Drawer,
              { id: drawerId, onClose: () => onTrace(row.id, null) },
              h(TracePanel, { trace, error: traceError, loading: tracing, t, onChain }),
            ) : null,
            acting ? h(ActionDrawer, { action, row, error, t, onReason, onConfirm, onCancel, onRetry, onRefuse, onChain, why, onWhy }) : null,
          )
        }),
      )
    }

    function Refusals(props) {
      const { rejected, t } = props
      const rows = Array.isArray(rejected.byCode) ? rejected.byCode : []
      const unclassified = typeof rejected.unclassified === 'number' ? rejected.unclassified : 0
      if (rows.length === 0) {
        return h(
          'div',
          { className: 'nb-empty' },
          h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '✓'),
          h('span', null, t('refusals.none')),
        )
      }
      const groups = new Map()
      for (const row of rows) {
        const key = String(row.category)
        // The kernel writes the category's sentence; the page keeps no table of
        // its own for what a category means.
        const group = groups.get(key) ?? { category: key, tone: row.tone, label: row.label ?? null, rows: [] }
        if (group.label === null && typeof row.label === 'string') group.label = row.label
        group.rows.push(row)
        groups.set(key, group)
      }
      return h(
        'div',
        null,
        Array.from(groups.values()).map((group) =>
          h(
            'div',
            { key: group.category, className: 'nb-refusals__group' },
            h(
              'div',
              { className: 'nb-refusals__head' },
              h('span', { className: `nb-verdict nb-verdict--${group.tone}` }, word(t, `tone.${group.tone}`, group.tone)),
              // The category's sentence, from the kernel. An identifier is not a
              // meaning, and the same identifier printed again under every row
              // said nothing twice.
              h('span', { className: 'nb-note' }, formatters.text(group.label ?? group.category, 120)),
            ),
            ...group.rows.map((row) => {
              // A person's refusal has the code `manual`, whose "advice" is the
              // statement "a human said no" — printed under a heading that already
              // says that, it reads as a step to take. The person's own words are
              // the useful part, and they are in `example`.
              const manual = group.category === 'manual'
              return h(
                'div',
                { key: row.code, className: 'nb-refusals__row' },
                // A human's refusal has no code worth printing and no advice to
                // give; what the row owes the reader is how many, and in whose
                // words. `×` in front of nothing read as a stray character.
                manual
                  ? h('span', { className: 'nb-note' }, fill(t('refusals.times'), { n: formatters.count(row.count) }))
                  : h('code', { className: 'nb-code nb-code--inline' }, String(row.code)),
                manual ? null : h('span', { className: 'nb-note' }, ` ×${formatters.count(row.count)}`),
                !manual && row.advice ? h('div', { className: 'nb-note' }, formatters.text(row.advice, 220)) : null,
                // What the person who refused it wrote, when the kernel kept it.
                row.example ? h('div', { className: 'nb-note nb-note--quiet' }, `“${formatters.text(row.example, 160)}”`) : null,
              )
            }),
          ),
        ),
        unclassified > 0 ? h('div', { className: 'nb-note' }, `${t('refusals.unknown')} ×${unclassified}`) : null,
      )
    }

    /** Where the turns came from: one row per tool, in the kernel's own order. */
    function ByTool(props) {
      const { rows, t } = props
      if (!Array.isArray(rows) || rows.length === 0) return null
      return h(
        'table',
        { className: 'nb-table nb-table--compact' },
        h('caption', { className: 'nb-sr-only' }, t('section.tools')),
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', { className: 'nb-th', scope: 'col' }, t('tools.tool')),
            h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('tools.turns')),
            h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('tools.failed')),
            h('th', { className: 'nb-th nb-th--num', scope: 'col' }, t('tools.corrections')),
          ),
        ),
        h(
          'tbody',
          null,
          rows.map((row) =>
            h(
              'tr',
              { key: String(row?.tool) },
              h('td', { className: 'nb-td' }, String(row?.tool ?? '—')),
              h('td', { className: 'nb-td nb-td--num' }, formatters.count(row?.records)),
              h('td', { className: 'nb-td nb-td--num' }, formatters.count(row?.failed)),
              h('td', { className: 'nb-td nb-td--num' }, formatters.count(row?.corrections)),
            ),
          ),
        ),
      )
    }

    // 同时只展开一项快捷操作。读取可以随时关闭，提交期间防止再次确认。
    function shortcutControls(store, localeOf, restoreFocus) {
      // 搜索和效果各自保留筛选。恢复任务预览时仍需人工确认，由宿主复核令牌。
      const slot = (state) => state.page === 'knowledge' ? state.knowledgeView : state.page
      const initial = (key) => key === 'activity' ? { view: 'history' } : key === 'inbox' ? null : { view: key }
      const saved = (state) => {
        const panel = state.shortcut
        if (!panel || !['search', 'knowledge', 'undo'].includes(panel.view)) return state.savedPanels
        return { ...state.savedPanels, [slot(state)]: panel }
      }
      const navigate = (page, knowledgeView) => {
        const state = store.get()
        if (state.shortcut?.writing || state.action?.busy) return
        const next = { page, knowledgeView: knowledgeView ?? state.knowledgeView }
        const key = slot(next)
        if (key === slot(state)) return
        const savedPanels = { ...saved(state) }
        const shortcut = savedPanels[key] ?? initial(key)
        delete savedPanels[key]
        if (page !== state.page) ownElement(`nb-nav-${page}`)?.focus?.()
        store.set({ ...next, savedPanels, shortcut })
        if (key === 'corrections') return run('corrections')
        if (key === 'knowledge' && !shortcut.busy && (!shortcut.value || shortcut.revision !== state.meta.revision)) {
          return run('knowledge')
        }
      }
      const close = () => {
        const state = store.get()
        if (state.shortcut?.writing) return
        const key = slot(state)
        const savedPanels = { ...state.savedPanels }
        const previous = savedPanels[key]
        delete savedPanels[key]
        if (state.shortcut?.view === 'undo' || state.shortcut?.view === 'rollback') {
          // 撤销表单会卸载历史列表，因此返回时按提案编号聚焦新挂载的按钮。
          const id = state.shortcut.id
          const canReturn = state.shortcut.view === 'undo' && reviewHistory(state.meta.assistant).some(
            (item) => item.kind === 'merged' && item.id === id && item.canRollback === true,
          )
          if (!canReturn) ownElement('nb-nav-activity')?.focus?.()
          store.set({ shortcut: { view: 'history', focusId: canReturn ? id : null }, savedPanels })
          return
        }
        const overlay = ['mode', 'confirm', 'doctor'].includes(state.shortcut?.view)
        store.set({ shortcut: overlay && previous ? previous : initial(key), savedPanels })
        restoreFocus('shortcut')
      }
      const edit = (patch) => {
        const current = store.get().shortcut
        if (current && !current.busy) store.set({ shortcut: { ...current, error: null, errorKey: null, ...patch } })
      }
      const run = async (op, params) => {
        const { shortcut: active, meta } = store.get()
        const shortcut = active
        if (!meta?.assistant || !shortcut || shortcut.busy) return
        const writing = ['settings', 'reflect', 'apply', 'rollback', 'correctionConfirm', 'correctionSuggest', 'governConfirm'].includes(op)
        const waiting = { ...shortcut, expired: false, busy: true, writing, error: null, errorKey: null, value: null }
        store.set({ shortcut: waiting })
        const answer = await shortcutRequest(op, localeOf(), params)
        const current = store.get()
        const result = answer.ok
          ? { ...shortcut, expired: false, view: op, value: answer.value, revision: meta.revision, error: null, errorKey: null }
          : { ...shortcut, value: op === 'correctionPreview' ? shortcut.value : null, ...failure(answer, 'quick.failed') }
        if (current.shortcut !== waiting) {
          // 切页前发出的查询只更新原页，不能抢走当前页的焦点。
          const key = Object.keys(current.savedPanels).find((name) => current.savedPanels[name] === waiting)
          if (key) store.set({ savedPanels: { ...current.savedPanels, [key]: result } })
          return
        }
        if (op === 'correctionSuggest') {
          return store.set({ shortcut: answer.ok ? { ...shortcut, draft: answer.value, context: '', sameScope: false, errorKey: null }
            : { ...shortcut, errorKey: 'quick.unavailable' } })
        }
        if (!answer.ok) return store.set({ shortcut: result })
        const value = answer.value
        if (op === 'settings' || op === 'reflect') {
          const assistant = current.meta.assistant.version > value.version ? current.meta.assistant : value
          const key = slot(current)
          const savedPanels = { ...current.savedPanels }
          const previous = savedPanels[key]
          delete savedPanels[key]
          store.set({ meta: { ...current.meta, assistant }, savedPanels, shortcut: op === 'settings' && previous ? previous : initial(key) })
          restoreFocus('shortcut')
          return
        }
        store.set({ shortcut: result }, { knowledgeChanged: ['rollback', 'governConfirm'].includes(op) })
      }
      const show = (view, patch = {}) => {
        const { meta, shortcut } = store.get()
        if (!meta?.assistant || shortcut?.writing) return
        if (view === 'history' && store.get().page !== 'activity') return navigate('activity')
        if (view === 'preview' && store.get().page !== 'inbox') navigate('inbox')
        const state = store.get()
        const overlay = ['mode', 'doctor', 'confirm'].includes(view)
        const savedPanels = { ...(overlay ? saved(state) : state.savedPanels) }
        if (!overlay) delete savedPanels[slot(state)]
        store.set({ savedPanels, shortcut: { view, ...patch } })
        if (['doctor', 'preview', 'knowledge', 'corrections'].includes(view)) return run(view)
        if (view === 'reflect' && meta.assistant.available && meta.assistant.phase === 'idle') return run('reflect')
      }
      const toggle = (view) => (event) => {
        if (store.get().shortcut?.view === view) return close()
        store.rememberOpener('shortcut', event?.currentTarget)
        return show(view)
      }
      const pause = (event) => {
        if (store.get().shortcut?.writing) return
        store.rememberOpener('shortcut', event?.currentTarget)
        show('mode')
        return run('settings', { mode: 'paused' })
      }
      const manual = (event) => {
        if (store.get().shortcut?.writing) return
        store.rememberOpener('shortcut', event?.currentTarget)
        show('mode')
        return run('settings', { mode: 'manual' })
      }
      return { show, toggle, edit, close, run, navigate, pause, manual }
    }

    function shortcutButton(label, onClick, props = {}) {
      return h('button', { type: 'button', className: 'nb-btn', onClick, ...props }, label)
    }

