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
