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
