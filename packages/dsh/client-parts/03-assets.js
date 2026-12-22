    /* ------------------------------------------------------------------ assets */

    const ASSET_CATS = ['all', 'dev', 'doc', 'review', 'comms', 'general']
    const ASSET_TABS = ['assets', 'pending', 'team']

    function copyValue(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(String(text)).then(() => true, () => false)
        }
      } catch {
        /* the clipboard is a convenience; the page keeps working without it */
      }
      return Promise.resolve(false)
    }

    function downloadJsonFile(name, payload) {
      try {
        if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' ||
            typeof URL.createObjectURL !== 'function' || typeof document.createElement !== 'function') return false
        const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }))
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = name
        anchor.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        return true
      } catch {
        return false
      }
    }

    function assetWhen(iso, t) {
      if (typeof iso !== 'string' || iso.length < 10) return ''
      const when = Date.parse(iso)
      if (!Number.isFinite(when)) return ''
      const days = Math.floor((Date.now() - when) / 86400000)
      if (days <= 0) return t('assets.today')
      if (days === 1) return t('assets.yesterday')
      return fill(t('assets.daysAgo'), { n: days })
    }

    function assetKindLabel(kind, t) {
      return kind === 'playbook' ? t('assets.kindPlaybook') : t('assets.kindRule')
    }

    function assetCatLabel(cat, t) {
      return ASSET_CATS.includes(cat) && cat !== 'all' ? t('assets.cat.' + cat) : String(cat ?? '')
    }

    function assetTierText(asset, t) {
      const base = word(t, `assets.tier.${asset.tier}`, asset.tier ?? '')
      return asset.tierDetail && asset.tierDetail !== base ? `${base} · ${asset.tierDetail}` : base
    }

    function assetReuseText(asset, t) {
      const last = asset.lastUsedAt ? fill(t('assets.reuseLast'), { when: assetWhen(asset.lastUsedAt, t) }) : ''
      return fill(t('assets.reuse'), { n: num(asset.reusesTotal), last })
    }

    function assetShareMarkdown(asset, t) {
      const lines = [
        `## ${asset.title}`,
        '',
        `- ${t('assets.shareType')}: ${assetKindLabel(asset.kind, t)}`,
        `- ${t('assets.shareVerification')}: ${assetTierText(asset, t)}`,
        `- ${t('assets.shareReuse')}: ${num(asset.reusesTotal)}`,
        '',
        asset.body || '',
      ]
      if (asset.beforeAfter && (asset.beforeAfter.before || asset.beforeAfter.after)) {
        lines.push('', `### ${t('assets.shareExample')}`, '', `**${t('assets.before')}**: ${asset.beforeAfter.before || ''}`, '', `**${t('assets.after')}**: ${asset.beforeAfter.after || ''}`)
      }
      return lines.join('\n')
    }

    function assetRefinePrompt(item, t) {
      return fill(t('assets.refinePrompt'), {
        tool: item.tool || (t('assets.kindRule')),
        body: item.body || item.title || '',
      })
    }

    function AssetBeforeAfter(props) {
      const { value, t } = props
      if (!value || (!value.before && !value.after)) return null
      return h('div', { className: 'nb-aba' },
        h('div', { className: 'nb-aba__box nb-aba__box--before' },
          h('div', { className: 'nb-aba__label' }, t('assets.before')),
          h('div', null, value.before || '—')),
        h('div', { className: 'nb-aba__box nb-aba__box--after' },
          h('div', { className: 'nb-aba__label' }, t('assets.after')),
          h('div', null, value.after || '—')),
      )
    }

    function AssetCard(props) {
      const { asset, t, open, onToggle, onCopy, onShare, onDownload } = props
      const evidence = Array.isArray(asset.evidence) ? asset.evidence : []
      const shown = evidence.slice(0, 6)
      const evidenceText = evidence.length
        ? shown.map((entry) => `${entry.signal || 'S?'} · ${entry.session || '—'}`).join(', ') +
          (evidence.length > shown.length ? ` · ${fill(t('assets.evidenceMore'), { n: evidence.length - shown.length })}` : '')
        : t('assets.noEvidence')
      const audit = asset.audit || {}
      const auditRows = [
        `id: ${asset.id || '—'}`,
        `tier: ${asset.tier || '—'}`,
        `kind: ${audit.storageKind || asset.kind || '—'}`,
        `hash: ${audit.hash || '—'}`,
        `proposal: ${audit.proposalId || '—'}`,
        `updated: ${asset.updatedAt ? String(asset.updatedAt).slice(0, 10) : '—'}`,
      ]
      return h('article', { className: 'nb-acard' + (open ? ' nb-acard--open' : '') },
        h('div', { className: 'nb-acard__head' },
          h('div', { className: 'nb-acard__main' },
            h('h3', { className: 'nb-acard__title', title: asset.body || asset.title }, asset.title),
            asset.summary && asset.summary !== asset.title ? h('p', { className: 'nb-acard__summary' }, asset.summary) : null,
            h('div', { className: 'nb-ameta' },
              h('span', { className: `nb-abadge nb-abadge--${asset.kind}` }, assetKindLabel(asset.kind, t)),
              h('span', { className: `nb-abadge nb-abadge--${String(asset.tier || '').toLowerCase()}` }, assetTierText(asset, t)),
              asset.category ? h('span', { className: 'nb-ameta__plain' }, assetCatLabel(asset.category, t)) : null,
              h('span', { className: 'nb-ameta__plain' }, assetReuseText(asset, t)),
            ),
          ),
          h('div', { className: 'nb-acard__actions' },
            h('button', {
              type: 'button', className: 'nb-btn nb-btn--primary',
              'aria-label': `${t('assets.copyAi')}: ${asset.title}`,
              onClick: () => onCopy(asset.copyPrompt || asset.body || ''),
            }, t('assets.copyAi')),
            h('button', {
              type: 'button', className: 'nb-btn', 'aria-expanded': open ? 'true' : 'false',
              'aria-label': `${open ? t('assets.collapse') : t('assets.details')}: ${asset.title}`,
              onClick: onToggle,
            }, open ? t('assets.collapse') : t('assets.details')),
          ),
        ),
        open ? h('div', { className: 'nb-acard__detail' },
          h('div', { className: 'nb-abody' }, asset.body || ''),
          h(AssetBeforeAfter, { value: asset.beforeAfter, t }),
          h('div', { className: 'nb-aevid' }, h('strong', null, `${t('assets.evidenceTitle')}: `), h('span', null, evidenceText)),
          h('div', { className: 'nb-acard__actions' },
            h('button', {
              type: 'button', className: 'nb-btn',
              'aria-label': `${t('assets.copyShare')}: ${asset.title}`,
              onClick: () => onShare(asset),
            }, t('assets.copyShare')),
            h('button', {
              type: 'button', className: 'nb-btn',
              'aria-label': `${t('assets.downloadDraft')}: ${asset.title}`,
              onClick: () => onDownload(asset),
            }, t('assets.downloadDraft')),
          ),
          h('details', { className: 'nb-aaudit' },
            h('summary', null, t('assets.audit')),
            h('div', { className: 'nb-aaudit__grid' }, auditRows.map((line, index) => h('div', { key: index }, line))),
          ),
        ) : null,
      )
    }

    /**
     * The asset library page, from the same `nebis ui --json` document the
     * standalone page renders. It is a React view in the host slot, not a
     * framed document: the host's theme, language and focus rules still apply.
     */
    function AssetsPage(props) {
      const {
        store, state, t, openAction, runAction, closeAction, retryAction, setReason,
        why, openWhy, refuseFromSummary, pendingRows, outcomes, dismissOutcome, actionError, reload,
      } = props
      const d = state.assets
      const action = state.action
      const modal = state.assetCapture

      React.useEffect(() => {
        if (!modal && !state.assetDigest) return undefined
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') store.set({ assetCapture: null, assetDigest: false })
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [Boolean(modal), Boolean(state.assetDigest)])

      const modalRef = React.useRef(null)
      const set = (patch) => store.set(patch)
      const toast = (message) => store.set({ assetToast: message })
      const copy = (text, message) => {
        copyValue(text).then((ok) => {
          if (ok) toast(message || t('assets.toastCopied'))
          else toast(t('assets.copyFailed'))
        })
      }

      const closeModal = () => {
        store.set({ assetCapture: null, assetDigest: false })
        const opener = store.opener('asset')
        if (opener !== null && opener !== undefined && opener.isConnected !== false && typeof opener.focus === 'function') opener.focus()
      }

      const captureEntry = async (entry) => {
        if (store.get().assetBusy) return false
        store.set({ assetBusy: true })
        try {
          const answer = await request(CAPTURE_ROUTE, entry)
          if (!answer.ok) {
            toast(answer.error === 'invalid capture'
              ? t('assets.invalidCapture')
              : (typeof answer.error === 'string' ? answer.error : t('assets.captureFailed')))
            return false
          }
          toast(t('assets.toastCaptured'))
          await reload()
          return true
        } catch (err) {
          toast(String((err && err.message) || err))
          return false
        } finally {
          store.set({ assetBusy: false })
        }
      }

      const openCapture = (mode, opener = null) => {
        store.rememberOpener('asset', opener)
        set({ assetCapture: { mode, kind: 'rule', title: '', body: '', before: '', after: '', host: '', text: '', busy: false, error: null } })
      }

      const openDigest = (opener = null) => {
        store.rememberOpener('asset', opener)
        set({ assetDigest: true })
      }

      const sendCapture = async (m, entry) => {
        set({ assetCapture: { ...m, busy: true, error: null } })
        try {
          const answer = await request(CAPTURE_ROUTE, entry)
          if (!answer.ok) {
            const current = store.get().assetCapture
            if (current !== null) {
              set({
                assetCapture: {
                  ...current,
                  busy: false,
                  error: answer.error === 'invalid capture'
                    ? t('assets.invalidCapture')
                    : (typeof answer.error === 'string' ? answer.error : t('assets.captureFailed')),
                },
              })
            }
            return
          }
          closeModal()
          toast(t('assets.toastCaptured'))
          await reload()
        } catch (err) {
          const current = store.get().assetCapture
          if (current !== null) set({ assetCapture: { ...current, busy: false, error: String((err && err.message) || err) } })
        }
      }

      const saveCapture = () => {
        const m = store.get().assetCapture
        if (!m || m.busy) return undefined
        if (m.mode === 'manual') {
          const title = m.title.trim()
          const body = m.body.trim()
          if (title === '' || body === '') {
            set({ assetCapture: { ...m, error: t('assets.needTitleBody') } })
            return undefined
          }
          const before = m.before.trim()
          const after = m.after.trim()
          const entry = {
            scope: m.kind === 'playbook' ? 'skill' : 'memory',
            kind: m.kind,
            title,
            claim: body.slice(0, 2000),
            body,
            tool: 'ui-manual',
          }
          if (before !== '' && after !== '' && before !== after) entry.beforeAfter = { before, after }
          return sendCapture(m, entry)
        }
        const text = m.text.trim()
        if (text === '') {
          set({ assetCapture: { ...m, error: t('assets.needPaste') } })
          return undefined
        }
        const host = m.host.trim()
        const tool = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(host) ? host.toLowerCase() : 'ui-import'
        const first = text.split(/\r?\n/).find((line) => line.trim() !== '') || text
        return sendCapture(m, {
          scope: 'memory',
          kind: 'rule',
          title: first.trim().slice(0, 80),
          claim: text.slice(0, 2000),
          body: text,
          tool,
        })
      }

      React.useEffect(() => {
        if (!modal && !state.assetDigest) return undefined
        const node = modalRef.current
        if (node && typeof node.querySelectorAll === 'function') {
          const list = Array.from(node.querySelectorAll('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])'))
            .filter((element) => !element.disabled)
          if (list.length > 0 && typeof document !== 'undefined' && !node.contains(document.activeElement)) list[0].focus()
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') {
            closeModal()
            return
          }
          if (event.key !== 'Tab' || !node || typeof node.querySelectorAll !== 'function') return
          const list = Array.from(node.querySelectorAll('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])'))
            .filter((element) => !element.disabled)
          if (list.length === 0) return
          const first = list[0]
          const last = list[list.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault?.()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault?.()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [Boolean(modal), Boolean(state.assetDigest)])

      React.useEffect(() => {
        if (!state.assetToast) return undefined
        const timer = setTimeout(() => store.set({ assetToast: null }), 4000)
        return () => clearTimeout(timer)
      }, [state.assetToast])

      if (!d) {
        const failed = state.assetsError !== null || state.assetsErrorKey !== null
        const errorText = state.assetsErrorKey !== null ? t(state.assetsErrorKey) : state.assetsError
        return h('div', { className: 'nb-assets' },
          failed
            ? h('div', { className: 'nb-error', role: 'alert' },
                h('div', { style: { fontWeight: 600 } }, t('assets.failed')),
                h('div', null, formatters.text(errorText, 400)),
                /unknown command/i.test(String(errorText)) ? h('div', { className: 'nb-note' }, t('assets.notAvailable')) : null,
                h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: reload }, t('assets.retry')))
            : h('div', { className: 'nb-skeleton', 'aria-busy': 'true', 'aria-label': t('assets.loading') },
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' }),
                h('div', { className: 'nb-skeleton__row' })),
        )
      }

      const summary = d.summary ?? {}
      const days = Number.isFinite(d.days) ? d.days : 30
      const assets = Array.isArray(d.assets) ? d.assets : []
      const pending = Array.isArray(d.pending) ? d.pending : []
      const team = d.team ?? { configured: false, assets: [] }
      const teamAssets = Array.isArray(team.assets) ? team.assets : []
      const memReads = num(d.audit?.memorySkillReads)
      const tab = ASSET_TABS.includes(state.assetTab) ? state.assetTab : 'assets'
      const pendingRowsSafe = Array.isArray(pendingRows) ? pendingRows : []

      const stats = [
        { label: t('assets.statTotal'), value: num(summary.totalAssets), sub: fill(t('assets.statTotalSub'), { rules: num(summary.rules), playbooks: num(summary.playbooks) }) },
        {
          label: fill(t('assets.statReuse'), { days }),
          value: num(summary.reusesInWindow),
          sub: fill(t('assets.statReuseSub'), {
            total: formatters.count(num(summary.reusesTotal)),
            mem: memReads > 0 ? fill(t('assets.statReuseMem'), { n: formatters.count(memReads) }) : '',
          }),
        },
        { label: t('assets.statPending'), value: num(summary.pendingCount), valueCount: pending.length, sub: t('assets.statPendingSub'), link: true },
        { label: t('assets.statVerified'), value: num(summary.verifiedCount), sub: fill(t('assets.statVerifiedSub'), { total: num(summary.totalAssets) }) },
      ]

      const renderAssetsTab = () => {
        const cat = ASSET_CATS.includes(state.assetCat) ? state.assetCat : 'all'
        const kind = ['all', 'rule', 'playbook'].includes(state.assetKind) ? state.assetKind : 'all'
        const query = String(state.assetQuery ?? '').trim().toLowerCase()
        const filtered = assets.filter((asset) => {
          if (cat !== 'all' && asset.category !== cat) return false
          if (kind !== 'all' && asset.kind !== kind) return false
          if (query && !(`${asset.title ?? ''} ${asset.body ?? ''} ${asset.summary ?? ''}`.toLowerCase().includes(query))) return false
          return true
        })
        const filtering = cat !== 'all' || kind !== 'all' || query !== ''
        const clearFilters = () => {
          set({ assetCat: 'all', assetKind: 'all', assetQuery: '' })
          const node = ownElement('nb-asset-search')
          if (node && typeof node.focus === 'function') node.focus()
        }
        const downloadAsset = (asset) => {
          const name = `${String(asset.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`
          const payload = {
            scope: asset.kind === 'playbook' ? 'skill' : 'memory',
            kind: asset.kind === 'playbook' ? 'playbook' : (asset.subkind || 'rule'),
            title: asset.title,
            claim: asset.body,
            body: asset.body,
            tool: 'ui-manual',
          }
          if (asset.beforeAfter) {
            payload.beforeAfter = asset.beforeAfter
            if (asset.kind === 'playbook') payload.verification = 'before-after'
          }
          if (downloadJsonFile(name, payload)) toast(fill(t('assets.downloaded'), { name }))
        }
        return h(React.Fragment, null,
          h('div', { className: 'nb-atoolbar' },
            h('div', { className: 'nb-apills', role: 'group', 'aria-label': t('assets.catLabel') },
              ASSET_CATS.map((key) => h('button', {
                key, type: 'button',
                className: 'nb-apill' + (cat === key ? ' nb-apill--on' : ''),
                'aria-pressed': cat === key ? 'true' : 'false',
                onClick: () => set({ assetCat: key }),
              }, t('assets.cat.' + key)))),
            h('div', { className: 'nb-asearch' },
              h('select', {
                className: 'nb-select', value: kind, 'aria-label': t('assets.kindLabel'),
                onChange: (event) => set({ assetKind: event.target.value }),
              }, ['all', 'rule', 'playbook'].map((key) => h('option', { key, value: key }, t('assets.kind.' + key)))),
              h('input', {
                id: 'nb-asset-search', type: 'search', className: 'nb-lookup__input', placeholder: t('assets.searchPh'),
                value: state.assetQuery ?? '', 'aria-label': t('assets.searchLabel'),
                onChange: (event) => set({ assetQuery: event.target.value }),
              }),
              // Always present while the assets tab is: a reader knows how many
              // rows are shown, and the live region announces a filter change.
              h('span', {
                className: 'nb-aresult' + (filtered.length !== assets.length ? ' nb-aresult--stale' : ''),
                role: 'status', 'aria-live': 'polite',
              }, fill(t('assets.resultCount'), { shown: formatters.count(filtered.length), total: formatters.count(assets.length) })),
              filtering
                ? h('button', { type: 'button', className: 'nb-btn nb-btn--link', onClick: clearFilters }, t('assets.clearFilters'))
                : null,
            ),
          ),
          filtered.length === 0
            ? h('div', { className: 'nb-aempty' },
                h('h3', null, assets.length === 0 ? t('assets.emptyAssetsTitle') : t('assets.noMatchesTitle')),
                h('p', { className: 'nb-note' }, assets.length === 0
                  ? t('assets.emptyAssetsDesc')
                  : fill(t('assets.noMatchesDesc'), { total: formatters.count(assets.length) })))
            : h('div', { className: 'nb-alist' }, filtered.map((asset) => h(AssetCard, {
                key: asset.id,
                asset,
                t,
                open: Boolean(state.assetOpen?.[asset.id]),
                onToggle: () => set({ assetOpen: { ...(state.assetOpen ?? {}), [asset.id]: !state.assetOpen?.[asset.id] } }),
                onCopy: (text) => copy(text),
                onShare: (item) => copy(assetShareMarkdown(item, t)),
                onDownload: downloadAsset,
              }))),
        )
      }

      const renderPendingTab = () => {
        const deferred = state.assetDeferred ?? {}
        const edits = state.assetEdits ?? {}
        const ordered = pending.filter((item) => deferred[item.id] === undefined)
          .concat(pending.filter((item) => deferred[item.id] === true))
        const titleOf = (item) => edits[item.id]?.title ?? item.title
        const bodyOf = (item) => edits[item.id]?.body ?? item.body
        const change = (item, patch) => set({
          assetEdits: { ...edits, [item.id]: { title: titleOf(item), body: bodyOf(item), ...patch } },
        })
        return h(React.Fragment, null,
          h('div', { className: 'nb-atoolbar' },
            h('div', { className: 'nb-note' }, t('assets.statPendingSub')),
            h('div', { className: 'nb-acard__actions' },
              h('button', { type: 'button', className: 'nb-btn', onClick: (event) => openCapture('import', event?.currentTarget ?? null) }, t('assets.importBtn')),
              h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: (event) => openCapture('manual', event?.currentTarget ?? null) }, t('assets.addManual'))),
          ),
          ordered.length === 0
            ? h('div', { className: 'nb-aempty' },
                h('h3', null, t('assets.emptyPendingTitle')),
                h('p', { className: 'nb-note' }, t('assets.emptyPendingDesc')))
            : h('div', { className: 'nb-alist' }, ordered.map((item) => {
                const title = titleOf(item)
                const body = bodyOf(item)
                const isDeferred = deferred[item.id] === true
                const acting = action?.id === item.id
                const row = pendingRowsSafe.find((candidate) => candidate?.id === item.id) ?? null
                const downloadDraft = () => {
                  const draft = JSON.parse(JSON.stringify(item.draftProposal || {
                    id: item.id, scope: 'memory', action: 'add', target: 'memory.jsonl',
                  }))
                  if (item.sourceType === 'signal') draft.claim = body
                  const name = `${String(item.id || 'proposal').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`
                  if (downloadJsonFile(name, draft)) toast(fill(t('assets.downloaded'), { name }))
                }
                const accept = (event) => {
                  if (item.sourceType === 'proposal') {
                    openAction('approve', item.id, event?.currentTarget ?? null)
                    return
                  }
                  const entry = {
                    scope: item.kind === 'playbook' ? 'skill' : 'memory',
                    kind: item.kind === 'playbook' ? 'playbook' : 'rule',
                    title: title.trim() || body.trim().slice(0, 80),
                    claim: body.trim().slice(0, 2000),
                    body: body.trim(),
                    tool: item.tool || 'ui-bridge',
                  }
                  if (item.beforeAfter) entry.beforeAfter = item.beforeAfter
                  void captureEntry(entry).then((ok) => {
                    if (ok) set({ assetDeferred: { ...(store.get().assetDeferred ?? {}), [item.id]: 'dismissed' } })
                  })
                }
                const dismiss = (event) => {
                  if (item.sourceType === 'proposal') {
                    openAction('reject', item.id, event?.currentTarget ?? null)
                    return
                  }
                  set({ assetDeferred: { ...deferred, [item.id]: 'dismissed' } })
                  toast(t('assets.dismissedLocal'))
                }
                const defer = () => {
                  const next = { ...deferred }
                  if (isDeferred) delete next[item.id]
                  else next[item.id] = true
                  set({ assetDeferred: next })
                }
                return h('article', { key: item.id, className: 'nb-acard' + (isDeferred ? ' nb-acard--deferred' : '') },
                  item.reason ? h('div', { className: 'nb-areason' }, item.reason) : null,
                  h('div', { className: 'nb-ameta' },
                    h('span', { className: `nb-abadge nb-abadge--${item.kind}` }, assetKindLabel(item.kind, t)),
                    h('span', { className: `nb-abadge nb-abadge--${String(item.tier || '').toLowerCase()}` }, word(t, `assets.tier.${item.tier}`, item.tier ?? '')),
                    item.tool ? h('span', { className: 'nb-ameta__plain' }, item.tool) : null,
                    item.signalType ? h('span', { className: 'nb-ameta__plain' }, item.signalType) : null,
                    item.createdAt ? h('span', { className: 'nb-ameta__plain' }, assetWhen(item.createdAt, t)) : null,
                    isDeferred ? h('span', { className: 'nb-ameta__plain' }, t('assets.deferred')) : null,
                  ),
                  item.sourceType === 'proposal'
                    ? h(React.Fragment, null,
                        h('h3', { className: 'nb-acard__title' }, item.title),
                        h('div', { className: 'nb-abody' }, item.body || ''))
                    : h(React.Fragment, null,
                        h('div', { className: 'nb-afield' },
                          h('label', { htmlFor: `nb-asset-title-${slugOf(item.id)}` }, t('assets.titleLabel')),
                          h('input', {
                            id: `nb-asset-title-${slugOf(item.id)}`, className: 'nb-lookup__input', value: title,
                            maxLength: 200,
                            onChange: (event) => change(item, { title: event.target.value }),
                          })),
                        h('div', { className: 'nb-afield' },
                          h('label', { htmlFor: `nb-asset-body-${slugOf(item.id)}` }, t('assets.bodyLabel')),
                          h('textarea', {
                            id: `nb-asset-body-${slugOf(item.id)}`, className: 'nb-textarea', rows: 3, value: body,
                            maxLength: 64000,
                            onChange: (event) => change(item, { body: event.target.value }),
                          }))),
                  h(AssetBeforeAfter, { value: item.beforeAfter, t }),
                  h('div', { className: 'nb-acard__actions nb-acard__actions--split' },
                    h('div', { className: 'nb-acard__actions' },
                      item.sourceType === 'signal'
                        ? h('button', { type: 'button', className: 'nb-btn', onClick: () => copy(assetRefinePrompt(item, t)) }, t('assets.askAi'))
                        : null,
                      item.commandHint
                        ? h('button', { type: 'button', className: 'nb-btn', onClick: () => copy(item.commandHint) }, t('assets.copyCmd'))
                        : null,
                      h('button', { type: 'button', className: 'nb-btn', onClick: downloadDraft }, t('assets.downloadDraft')),
                    ),
                    h('div', { className: 'nb-acard__actions' },
                      h('button', { type: 'button', className: 'nb-btn', onClick: dismiss, 'aria-label': `${t('assets.dismiss')}: ${item.title}` }, t('assets.dismiss')),
                      h('button', {
                        type: 'button', className: 'nb-btn', onClick: defer,
                        'aria-pressed': isDeferred ? 'true' : 'false',
                        'aria-label': `${isDeferred ? t('assets.undefer') : t('assets.defer')}: ${item.title}`,
                      }, isDeferred ? t('assets.undefer') : t('assets.defer')),
                      h('button', {
                        type: 'button', className: 'nb-btn nb-btn--primary',
                        disabled: action?.busy === true || state.assetBusy === true,
                        'aria-label': `${t('assets.accept')}: ${item.title}`,
                        onClick: accept,
                      }, t('assets.accept')),
                    ),
                  ),
                  acting ? h(ActionDrawer, {
                    action, row, error: actionError, t,
                    onReason: setReason, onConfirm: runAction, onCancel: closeAction, onRetry: retryAction,
                    onRefuse: refuseFromSummary, onChain: undefined, why, onWhy: openWhy,
                  }) : null,
                )
              })),
        )
      }

      const renderTeamTab = () => {
        const shareable = assets.filter((asset) => asset.shareReady)
        const audit = d.audit ?? {}
        const auditRows = [
          [t('assets.teamAuditKernel'), audit.version || '—'],
          [t('assets.teamAuditScope'), d.scope || '—'],
          [fill(t('assets.teamAuditQueue'), { days }), formatters.count(num(audit.queueRecords))],
          [t('assets.teamAuditTokensIn'), formatters.count(num(audit.queueTokensIn))],
          [t('assets.teamAuditTokensOut'), formatters.count(num(audit.queueTokensOut))],
          [t('assets.teamAuditUsage'), formatters.count(num(audit.usageRows))],
          [fill(t('assets.teamAuditReads'), { days }), formatters.count(memReads)],
          [t('assets.teamAuditMerged'), formatters.count(num(audit.mergedProposals))],
          [t('assets.teamAuditBatch'), audit.batch ? `${audit.batch.id} · ${audit.batch.records} / ${audit.batch.learnable}` : t('assets.teamAuditNone')],
          [t('assets.teamAuditStore'), audit.storePath || '—'],
        ]
        return h(React.Fragment, null,
          h('h3', { className: 'nb-asub' }, t('assets.teamShareable'), h('span', { className: 'nb-atab__count' }, formatters.count(shareable.length))),
          shareable.length === 0
            ? h('div', { className: 'nb-aempty' }, h('p', { className: 'nb-note' }, t('assets.noShareReady')))
            : h('div', { className: 'nb-alist' }, shareable.map((asset) => h('article', { key: asset.id, className: 'nb-acard' },
                h('div', { className: 'nb-acard__head' },
                  h('div', { className: 'nb-acard__main' },
                    h('h3', { className: 'nb-acard__title' }, asset.title),
                    h('p', { className: 'nb-acard__summary' }, asset.shareReason || ''),
                    h('div', { className: 'nb-ameta' },
                      h('span', { className: 'nb-abadge nb-abadge--' + asset.kind }, assetKindLabel(asset.kind, t)),
                      h('span', { className: `nb-abadge nb-abadge--${String(asset.tier || '').toLowerCase()}` }, assetTierText(asset, t)),
                      h('span', { className: 'nb-ameta__plain' }, assetReuseText(asset, t))),
                  ),
                  h('div', { className: 'nb-acard__actions' },
                    h('button', {
                      type: 'button', className: 'nb-btn',
                      'aria-label': `${t('assets.teamCopyCard')}: ${asset.title}`,
                      onClick: () => copy(assetShareMarkdown(asset, t)),
                    }, t('assets.teamCopyCard'))),
                ),
              ))),
          h('h3', { className: 'nb-asub' }, t('assets.teamCatalog'), h('span', { className: 'nb-atab__count' }, formatters.count(teamAssets.length))),
          !team.configured
            ? h('div', { className: 'nb-aempty' },
                h('h3', null, t('assets.teamNotConfiguredTitle')),
                h('p', { className: 'nb-note' }, t('assets.teamNotConfiguredDesc')))
            : teamAssets.length === 0
              ? h('div', { className: 'nb-aempty' }, h('h3', null, t('assets.teamEmptyTitle')))
              : h('div', { className: 'nb-alist' }, teamAssets.map((asset) => h('article', { key: asset.id, className: 'nb-acard' },
                  h('div', { className: 'nb-acard__head' },
                    h('div', { className: 'nb-acard__main' },
                      h('h3', { className: 'nb-acard__title' }, asset.title),
                      h('p', { className: 'nb-acard__summary' }, asset.summary || ''),
                      h('div', { className: 'nb-ameta' },
                        h('span', { className: 'nb-abadge nb-abadge--playbook' }, t('assets.kindPlaybook')),
                        h('span', { className: 'nb-abadge nb-abadge--t2' }, asset.tierDetail || t('assets.tier.T2'))),
                    ),
                    h('div', { className: 'nb-acard__actions' },
                      h('button', {
                        type: 'button', className: 'nb-btn',
                        'aria-label': `${t('assets.copyAi')}: ${asset.title}`,
                        onClick: () => copy(asset.copyPrompt || asset.body || ''),
                      }, t('assets.copyAi')),
                      h('button', {
                        type: 'button', className: 'nb-btn nb-btn--primary',
                        disabled: state.assetBusy === true,
                        'aria-label': `${t('assets.teamImport')}: ${asset.title}`,
                        onClick: () => {
                          void captureEntry({
                            scope: 'skill', kind: 'playbook', title: asset.title,
                            claim: String(asset.body || '').slice(0, 2000),
                            body: asset.body, tool: 'ui-team',
                          }).then((ok) => { if (ok) toast(t('assets.toastTeamAdded')) })
                        },
                      }, t('assets.teamImport'))),
                  ),
                ))),
          h('details', { className: 'nb-aaudit' },
            h('summary', null, t('assets.mgrSummary')),
            h('div', { className: 'nb-aaudit__grid' }, auditRows.map(([key, value], index) => h('div', { key: index }, `${key}: ${value}`)))),
        )
      }

      const digestMarkdown = () => {
        const top = [...assets].sort((a, b) => num(b.reusesTotal) - num(a.reusesTotal)).slice(0, 3)
        return [
          `# ${t('assets.digestTitle')} · ${d.projectName || ''}`,
          '',
          String(d.generatedAt || '').slice(0, 10),
          '',
          fill(t('assets.digestLine'), {
            total: num(summary.totalAssets), reuses: num(summary.reusesInWindow), days, pending: num(summary.pendingCount),
          }),
          '',
          `## ${t('assets.digestTopTitle')}`,
          ...(top.length > 0
            ? top.map((asset, index) => `${index + 1}. ${asset.title} · ${formatters.count(num(asset.reusesTotal))}`)
            : [`- ${t('assets.digestEmpty')}`]),
        ].join('\n')
      }

      const renderDigest = () => {
        const top = [...assets].sort((a, b) => num(b.reusesTotal) - num(a.reusesTotal)).slice(0, 3)
        return h('div', {
          className: 'nb-amback', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('assets.digestTitle'),
          onClick: (event) => { if (event.target === event.currentTarget) closeModal() },
        },
          h('div', { className: 'nb-amodal', ref: modalRef },
            h('div', { className: 'nb-amodal__head' },
              h('h2', null, t('assets.digestTitle')),
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.close'))),
            h('div', { className: 'nb-adigest' },
              h('div', { className: 'nb-astat__label' }, `${d.projectName || ''} · ${String(d.generatedAt || '').slice(0, 10)}`),
              h('p', { className: 'nb-note' }, fill(t('assets.digestLine'), {
                total: num(summary.totalAssets), reuses: num(summary.reusesInWindow), days, pending: num(summary.pendingCount),
              })),
              h('h3', { className: 'nb-asub' }, t('assets.digestTopTitle')),
              top.length > 0
                ? h('ol', { className: 'nb-adigest__list' }, top.map((asset) => h('li', { key: asset.id }, `${asset.title} · ${formatters.count(num(asset.reusesTotal))}`)))
                : h('p', { className: 'nb-note' }, t('assets.digestEmpty'))),
            h('div', { className: 'nb-amodal__foot' },
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.close')),
              h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: () => copy(digestMarkdown()) }, t('assets.digestCopyMd'))),
          ),
        )
      }

      const renderCapture = () => {
        const m = modal
        const manual = m.mode === 'manual'
        const setM = (patch) => set({ assetCapture: { ...store.get().assetCapture, ...patch } })
        return h('div', {
          className: 'nb-amback', role: 'dialog', 'aria-modal': 'true',
          'aria-label': manual ? t('assets.manualTitle') : t('assets.importTitle'),
          onClick: (event) => { if (event.target === event.currentTarget) closeModal() },
        },
          h('div', { className: 'nb-amodal', ref: modalRef },
            h('div', { className: 'nb-amodal__head' },
              h('h2', null, manual ? t('assets.manualTitle') : t('assets.importTitle')),
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.close'))),
            h('p', { className: 'nb-note' }, manual ? t('assets.manualHint') : t('assets.importHint')),
            manual
              ? h(React.Fragment, null,
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-kind' }, t('assets.kind.rule') + ' / ' + t('assets.kind.playbook')),
                    h('select', { id: 'nb-asset-kind', className: 'nb-select', value: m.kind, onChange: (event) => setM({ kind: event.target.value }) },
                      h('option', { value: 'rule' }, t('assets.kind.rule')),
                      h('option', { value: 'playbook' }, t('assets.kind.playbook')))),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-title' }, t('assets.titleLabel')),
                    h('input', {
                      id: 'nb-asset-title', className: 'nb-lookup__input', value: m.title, maxLength: 200,
                      autoFocus: true,
                      onChange: (event) => setM({ title: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-body' }, t('assets.bodyLabel')),
                    h('textarea', {
                      id: 'nb-asset-body', className: 'nb-textarea', rows: 5, value: m.body, maxLength: 64000,
                      onChange: (event) => setM({ body: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-before' }, t('assets.beforeOpt')),
                    h('textarea', {
                      id: 'nb-asset-before', className: 'nb-textarea', rows: 2, value: m.before, maxLength: 4000,
                      onChange: (event) => setM({ before: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-after' }, t('assets.afterOpt')),
                    h('textarea', {
                      id: 'nb-asset-after', className: 'nb-textarea', rows: 2, value: m.after, maxLength: 4000,
                      onChange: (event) => setM({ after: event.target.value }),
                    })),
                )
              : h(React.Fragment, null,
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-host' }, t('assets.importHost')),
                    h('input', {
                      id: 'nb-asset-host', className: 'nb-lookup__input', value: m.host,
                      onChange: (event) => setM({ host: event.target.value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-text' }, t('assets.importLabel')),
                    h('textarea', {
                      id: 'nb-asset-text', className: 'nb-textarea', rows: 6, value: m.text, maxLength: 64000,
                      autoFocus: true,
                      onChange: (event) => setM({ text: event.target.value }),
                    })),
                ),
            m.error ? h('div', { className: 'nb-error', role: 'alert' }, m.error) : null,
            h('div', { className: 'nb-amodal__foot' },
              h('button', { type: 'button', className: 'nb-btn', onClick: closeModal }, t('assets.cancel')),
              h('button', {
                type: 'button', className: 'nb-btn nb-btn--primary', disabled: m.busy === true, onClick: saveCapture,
              }, m.busy ? t('assets.saving') : (manual ? t('assets.saveDraft') : t('assets.importSubmit')))),
          ),
        )
      }

      return h('div', { className: 'nb-assets' },
        h('div', { className: 'nb-atabrow' },
          h('div', {
            className: 'nb-atabs', role: 'tablist',
            onKeyDown: (event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault?.()
              const at = ASSET_TABS.indexOf(tab)
              const next = event.key === 'Home' ? 0
                : event.key === 'End' ? ASSET_TABS.length - 1
                  : (at + (event.key === 'ArrowRight' ? 1 : -1) + ASSET_TABS.length) % ASSET_TABS.length
              set({ assetTab: ASSET_TABS[next] })
              const node = ownElement(`nb-asset-tab-${ASSET_TABS[next]}`)
              if (node && typeof node.focus === 'function') node.focus()
            },
          }, ASSET_TABS.map((key) => {
            const count = key === 'assets' ? assets.length : key === 'pending' ? pending.length : null
            return h('button', {
              key, id: `nb-asset-tab-${key}`, type: 'button', role: 'tab',
              'aria-selected': tab === key ? 'true' : 'false',
              'aria-controls': 'nb-asset-panel',
              tabIndex: tab === key ? 0 : -1,
              className: 'nb-atab' + (tab === key ? ' nb-atab--on' : ''), onClick: () => set({ assetTab: key }),
            }, t('assets.tab.' + key), count === null ? null : h('span', { className: 'nb-atab__count' }, formatters.count(count)))
          })),
          h('div', { className: 'nb-assets__bar' },
            h('span', { className: 'nb-assets__scope' }, `${t('assets.realBadge')} · ${d.projectName || ''}`),
            h('div', { className: 'nb-acard__actions' },
              h('button', { type: 'button', className: 'nb-btn', onClick: (event) => openDigest(event?.currentTarget ?? null) }, t('assets.monthlyCard')),
              h('button', { type: 'button', className: 'nb-btn nb-btn--primary', onClick: (event) => openCapture('manual', event?.currentTarget ?? null) }, t('assets.addManual'))))),
        Array.isArray(d.warnings) && d.warnings.length > 0
          ? h('div', { className: 'nb-note nb-note--quiet' }, d.warnings.join(' · '))
          : null,
        h('div', { className: 'nb-astats' }, stats.map((stat, index) => {
          const parts = [
            h('div', { key: 'top', className: 'nb-astat__top' },
              h('div', { className: 'nb-astat__label' }, stat.label),
              h('div', { className: 'nb-astat__value' },
                formatters.count(stat.valueCount ?? stat.value),
                stat.link ? h('span', { className: 'nb-astat__go', 'aria-hidden': 'true' }, ' →') : null)),
            h('div', { key: 'sub', className: 'nb-astat__sub' }, stat.sub),
          ]
          return stat.link
            ? h('button', {
                key: index, type: 'button', className: 'nb-astat nb-astat--link',
                title: t('assets.statPendingAction'), onClick: () => set({ assetTab: 'pending' }),
              }, ...parts)
            : h('div', { key: index, className: 'nb-astat' }, ...parts)
        })),
        outcomes && outcomes.length > 0 ? h(Outcomes, { outcomes, t, onDismiss: dismissOutcome }) : null,
        h('div', { id: 'nb-asset-panel', role: 'tabpanel', 'aria-labelledby': `nb-asset-tab-${tab}` },
          tab === 'assets' ? renderAssetsTab() : tab === 'pending' ? renderPendingTab() : renderTeamTab()),
        state.assetDigest ? renderDigest() : null,
        modal ? renderCapture() : null,
        // The toast is the last child so it can stick to the bottom of the
        // scrollport while a long list is being read; at the end it stops
        // covering the last card and settles into its natural place.
        state.assetToast
          ? h('div', { className: 'nb-atoast', role: 'status', 'aria-live': 'polite' },
              h('span', null, state.assetToast),
              h('button', { type: 'button', className: 'nb-btn', 'aria-label': t('assets.close'), onClick: () => set({ assetToast: null }) }, '×'))
          : null,
      )
    }

    function TurnReceipt({ receipt, t, controls, writing, version }) {
      const status = receipt?.status ?? 'unknown'
      const check = status === 'failed' || status === 'unknown'
      // 混装的插件与 CLI 只按旧能力工作，提示必须出现在收件箱本身而不是藏进检查页。
      const mismatch = version?.versionMismatch
        ? h('div', { className: 'nb-note' },
          fill(t('quick.versionMismatch'), { plugin: version.pluginVersion, cli: version.kernelVersion }))
        : null
      return h(React.Fragment, null,
        h('div', { className: 'nb-quick__row nb-receipt' },
          h('div', { className: 'nb-quick__line', role: 'status', 'aria-live': 'polite' },
            t('receipt.label'),
            h('strong', null, word(t, `receipt.${status}`, t('receipt.unknown'))),
            receipt?.at ? h('time', { dateTime: receipt.at, title: receipt.at }, formatters.time(receipt.at)) : null,
            receipt?.reason ? word(t, `receipt.${receipt.reason}`, '') : null),
          check ? shortcutButton(t('receipt.check'), controls.toggle('doctor'), { disabled: !!writing }) : null),
        mismatch)
    }

    function ReceiptHistory({ receipt, t }) {
      if (!receipt) return null
      const { first, skipped, missing } = receipt
      return h('div', { className: 'nb-note' },
        h('div', null, t('receipt.first'), ' · ', first ? word(t, `receipt.${first.status}`, t('receipt.unknown')) : t('receipt.none'),
          first?.receivedAt ? h('time', { dateTime: first.receivedAt }, ' · ', first.receivedAt) : null,
          first?.status === 'failed' ? ` · ${word(t, `receipt.${first.reason}`, '')}` : null),
        fill(t('receipt.counts'), { skipped: formatters.count(skipped), missing: missing == null ? t('receipt.noCount') : formatters.count(missing) }))
    }

    function ModeSettings({ assistant, panel, controls, t, scopeLabel, handoff }) {
      const { show, run, edit } = controls
      const { mode, available } = assistant
      const dailyLimit = Number(panel.dailyLimit ?? assistant.dailyLimit ?? 3)
      const failureLimit = Number(panel.failureLimit ?? assistant.failureLimit ?? 2)
      const valid = Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 20 &&
        Number.isInteger(failureLimit) && failureLimit >= 1 && failureLimit <= 5
      const setMode = (next) => {
        if (next !== 'auto') return run('settings', { mode: next })
        if (!available || !valid) return
        const limits = { dailyLimit, failureLimit, settingsRevision: assistant.settingsRevision }
        if (mode === 'auto') return run('settings', { ...limits, limitsOnly: true })
        if (panel.view === 'confirm') return run('settings', { ...limits, mode: 'auto', confirmed: true })
      }
      const field = (key, label, value, max) => h('label', null, t(label), h('input', {
        type: 'number', min: 1, max, step: 1, name: key, className: 'nb-lookup__input',
        value: panel[key] ?? value, disabled: panel.busy, onChange: (event) => edit({ [key]: event.target.value }),
      }))
      const confirm = panel.view === 'confirm'
      return h(React.Fragment, null,
        h('strong', null, scopeLabel),
        assistant.error ? h('div', { className: 'nb-approve__warnings' }, assistant.error,
          mode !== 'manual' ? t('mode.recover') : null,
          h('div', { className: 'nb-quick__row' }, shortcutButton(t('quick.doctor'), () => show('doctor')),
            shortcutButton(t('quick.history'), () => show('history')))) : null,
        h('div', null, h('span', { id: 'nb-model-note' }, t('quick.model')), ' ', t('mode.rules')),
        h('div', { className: 'nb-note' }, t('mode.cost')),
        !available ? handoff : null,
        available && (confirm || mode === 'auto') ? h('div', { className: 'nb-quick__line' },
          field('dailyLimit', 'mode.daily', dailyLimit, 20), field('failureLimit', 'mode.failure', failureLimit, 5)) : null,
        h('div', { className: 'nb-quick__row' },
          mode === 'auto' ? shortcutButton(t('mode.pause'), () => setMode('paused'), { disabled: panel.busy }) : null,
          mode !== 'manual' ? shortcutButton(t('mode.switch'), () => setMode('manual'), { disabled: panel.busy }) : null,
          mode !== 'auto' && !confirm
            ? shortcutButton(t(mode === 'paused' ? 'mode.resume' : 'mode.auto'), () => show('confirm'), { className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: !!panel.busy || !available })
            : available ? shortcutButton(t(mode === 'auto' ? 'mode.save' : mode === 'paused' ? 'mode.restart' : 'mode.enable'),
                () => setMode('auto'), { className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: panel.busy || !valid }) : null,
          confirm ? shortcutButton(t('act.cancel'), () => show('mode'), { disabled: panel.busy }) : null,
        ),
      )
    }

    function ExportPreview({ t, value, controls, scopeLabel }) {
      const { changes = [], conflicts = [], memory, token } = value
      const ready = value.tool === 'deepseek-harness' && changes.length > 0 && !conflicts.length && typeof token === 'string' && token !== ''
      const list = (items) => h('ul', { className: 'nb-quick__list' }, items.map((item, index) =>
        h('li', { key: index }, h('strong', null, word(t, `quick.${item.action}`, item.action)), ' ', item.skill,
          h('div', { className: 'nb-code' }, item.dest), item.reason ? h('div', { className: 'nb-note' }, item.reason) : null)))
      return h(React.Fragment, null,
        h('strong', null, scopeLabel),
        memory ? h('div', { className: 'nb-note' }, fill(t('quick.memory'), memory)) : null,
        conflicts.length ? h('div', { className: 'nb-approve__warnings', role: 'alert' }, t('quick.conflict'), list(conflicts)) : null,
        changes.length ? list(changes) : !conflicts.length ? h('div', null, t('quick.unchanged')) : null,
        ready ? h(React.Fragment, null,
          h('div', null, t('quick.effect')),
          h('div', null, shortcutButton(t('quick.apply'), () => controls.run('apply', { token }), { className: 'nb-btn nb-btn--solid nb-btn--primary' })),
        ) : null,
      )
    }

    function TaskInfo({ t, task }) {
      const { type, tool, taskId, startedAt, endedAt, corrected, test } = task
      const start = formatters.time(startedAt)
      const end = formatters.time(endedAt)
      const time = endedAt && end !== start ? `${start} – ${end}` : start
      return h('div', null,
        h('strong', null, [type && t(`task.${type}`), tool, time].filter(Boolean).join(' · ')),
        h('div', { className: 'nb-quick__line' }, h('code', null, taskId), test && t(`task.${test}`),
          task.recheck ? t('task.recheck') : corrected && task.accepted == null ? t('task.again') : null,
          task.reviewKind === 'diagnostic' && t('task.diagnostic'),
          task.reviewKind === 'sample' && [t('task.sample'), task.sampleProbability != null && `${task.sampleProbability * 100}%`].filter(Boolean).join(' ')))
    }

    function CorrectionReview({ t, panel, controls, assistant }) {
      const { value, view, selected, draft = {}, context = '', checks = {} } = panel
      const { edit, run, show } = controls
      const back = shortcutButton(t('corr.back'), () => show('corrections'))
      const preview = (decision) => run('correctionPreview', { decision })
      const button = (key, fn, disabled = false) => shortcutButton(t(`corr.${key}`), fn, { disabled })
      if (view === 'correctionConfirm') return h(React.Fragment, null,
        h('div', { role: 'status' }, value.proposalId, ' ', value.next || t('corr.saved')), back)
      if (view === 'correctionPreview') {
        const row = value.decision
        return h(React.Fragment, null, h('strong', null, t(`corr.${row.action}`)),
          h('code', null, row.taskId || row.id), row.solution && t(`corr.${row.solution}`),
          row.action === 'check' ? h('div', null, ['applicable', 'repeated', 'adopted'].map((key) =>
            h('div', { key }, t(`corr.${key}`), ' · ', t(`corr.${row[key]}`)))) : null,
          h('div', null, row.object), h('div', null, row.constraint), h('div', null, row.text),
          value.claim && h('div', { className: 'nb-note' }, value.claim), value.next && h('div', null, value.next),
          h('div', { className: 'nb-quick__row' }, button('confirm', () => run('correctionConfirm', { token: value.token })), back))
      }
      const input = (key, maxLength) => h('label', { key }, t(`corr.${key}`), h('input', {
        className: 'nb-lookup__input', value: draft[key] ?? '', maxLength,
        onChange: (e) => edit({ draft: { ...draft, [key]: e.target.value }, sameScope: false }),
      }))
      const textLimit = ['memory', 'rule'].includes(draft.solution) ? 300 : 500
      const tooLong = draft.text?.length > textLimit
      const candidate = value.candidates.find((item) => item.id === selected) ?? value.candidates[0]
      const form = candidate && h(React.Fragment, null,
        h('strong', null, t(`corr.${candidate.kind}`)),
        h('div', null, value.taskProject || value.project, ' · ', candidate.tool, ' · ', candidate.source),
        h('ul', { className: 'nb-quick__list' }, candidate.evidence.map((item) => h('li', { key: item.session },
          formatters.time(item.at), ' · ', item.taskId || item.session, ' · ', h('code', null, item.fingerprint)))),
        h('p', { className: 'nb-note' }, t('corr.caution')),
        assistant.available ? h('details', null, h('summary', null, t('corr.suggest')),
          h('label', null, t('corr.context'), h('textarea', { value: context, maxLength: 1000, className: 'nb-lookup__input',
            onChange: (e) => edit({ context: e.target.value }) })),
          button('authorize', () => run('correctionSuggest', { context, confirmed: true }), context.trim().split('\n').length !== 2)) : null,
        input('object', 120), input('constraint', 240), input('text', textLimit),
        tooLong && h('div', { role: 'alert' }, fill(t('corr.tooLong'), { n: textLimit })),
        h('div', { className: 'nb-quick__row' }, ['memory', 'rule', 'skill', 'test', 'lint'].map((solution) =>
          shortcutButton(t(`corr.${solution}`), () => edit({ draft: { ...draft, solution }, sameScope: false }),
            { key: solution, 'aria-pressed': draft.solution === solution }))),
        h('label', null, h('input', { type: 'checkbox', checked: !!panel.sameScope,
          onChange: (e) => edit({ sameScope: e.target.checked }) }), t('corr.same')),
        h('div', { className: 'nb-quick__row' }, button('accept', () => preview({ action: 'accept', id: candidate.id,
          object: draft.object, constraint: draft.constraint, text: draft.text, solution: draft.solution, sameScope: true }),
          !panel.sameScope || !draft.solution || tooLong || ![draft.object, draft.constraint, draft.text].every((v) => v?.trim())),
        button('ignore', () => preview({ action: 'ignore', id: candidate.id }))),
        value.candidates.length > 1 ? h('details', null, h('summary', null, t('corr.more')),
          value.candidates.filter((item) => item !== candidate).map((item) => shortcutButton(`${item.tool} · ${item.fingerprints.join(' / ')}`,
            () => edit({ selected: item.id, draft: {}, sameScope: false, context: '' }), { key: item.id }))) : null)
      function taskReview(rule, task) {
        const key = `${rule.id}-${task.taskId}`
        const check = checks[key] ?? { applicable: task.applicable, repeated: task.repeated, adopted: task.adopted }
        const choose = (field) => h('label', { key: field }, t(`corr.${field}`), h('select', {
          value: String(check[field]), onChange: (e) => edit({ checks: { ...checks,
            [key]: { ...check, [field]: e.target.value === 'null' ? null : e.target.value === 'true' } } }),
        }, [null, true, false].map((v) => h('option', { key: String(v), value: String(v) }, t(`corr.${v}`)))))
        return h('details', { key }, h('summary', null, formatters.time(task.startedAt), ' · ', task.taskId),
          h('div', null, ['matched', 'provided', 'adopted', 'accepted'].map((k) => h('div', { key: k },
            t(`corr.${k}`), ' · ', t(`corr.${task[k] ?? null}`)))),
          h('div', { className: 'nb-note' }, task.reason, task.fingerprintHit ? t('corr.hit') : '',
            task.suspectedMerge ? t('corr.merge') : '', task.suspectedMiss ? t('corr.miss') : ''),
          h('div', { className: 'nb-quick__row' }, ['applicable', 'repeated', 'adopted'].map(choose),
            button('check', () => preview({ action: 'check', id: rule.id, taskId: task.taskId, applicable: check.applicable,
              repeated: check.applicable ? check.repeated : null, adopted: check.applicable ? check.adopted : null }), check.applicable == null)))
      }
      return h(React.Fragment, null, value.warnings?.length ? t('quick.incomplete') : null,
        form || t('corr.empty'), value.rules.map((rule) => {
          const { tasks, summary } = rule.followup
          return h('details', { key: rule.id }, h('summary', null, rule.object, ' · ', t(`corr.${rule.solution}`)),
            h('p', null, rule.constraint, ' · ', rule.text), h('div', null, rule.knowledgeId ?? rule.next),
            h('div', null, fill(t('corr.summary'), summary)), tasks.map((task) => taskReview(rule, task)))
        }))
    }

    function Governance({ t, panel, controls }) {
      const { view, value, change, reason = '', revisionText } = panel
      const { run, show, edit } = controls
      const back = shortcutButton(t('gov.back'), () => show('knowledge'))
      const actions = (row) => h('div', null, t(`gov.${row.action}`), ' · ', row.ids.join(' + '))
      if (view === 'governConfirm') return h(React.Fragment, null, h('strong', { role: 'status' },
        value.proposalId || t('gov.saved')), actions(value), h('p', null, value.next ?? t('gov.refresh')), back)
      if (view === 'governPreview') return h(React.Fragment, null, actions(value.decision),
        h('p', null, value.decision.reason), value.decision.text && h('pre', { className: 'nb-code' }, value.decision.text),
        value.risk === 'high' && h('div', { role: 'alert' }, t('gov.high')),
        value.restored?.map((row) => h('div', { key: row.id }, row.id, h('pre', { className: 'nb-code' }, row.text))),
        h('div', { className: 'nb-note' }, value.next ?? t('gov.confirmNote')),
        h('div', { className: 'nb-quick__row' }, value.token && shortcutButton(t('gov.confirm'), () => run('governConfirm', { token: value.token })), back))
      const inspect = (ids) => run('governInspect', { ids })
      const prepare = (action, ids, text) => edit({ change: { action, ids }, revisionText: text, reason: '' })
      if (change) {
        const writing = ['revise', 'merge'].includes(change.action)
        const text = revisionText ?? ''
        return h(React.Fragment, null, actions(change),
          writing && h('label', null, t('gov.body'), h('textarea', { className: 'nb-lookup__input', rows: 6, value: text,
            onChange: (e) => edit({ revisionText: e.target.value }) })),
          h('label', null, t('gov.reason'), h('input', { className: 'nb-lookup__input', value: reason, maxLength: 300,
            onChange: (e) => edit({ reason: e.target.value }) })),
          h('div', { className: 'nb-quick__row' }, shortcutButton(t('gov.preview'), () => run('governPreview', {
            decision: { ...change, reason: reason.trim(), ...(writing ? { text } : {}) },
          }), { disabled: !reason.trim() || (writing && !text.trim()) }),
          shortcutButton(t('act.cancel'), () => edit({ change: null, reason: '', revisionText: null }))))
      }
      if (view === 'governInspect') {
        const { sources } = value
        const merge = sources.length === 2 && sources[0].id.split(':')[0] === sources[1].id.split(':')[0]
        return h(React.Fragment, null, h('div', { className: 'nb-note' }, t('gov.source')),
          sources.map(({ id, text }) => h('div', { key: id }, h('strong', null, id), h('pre', { className: 'nb-code' }, text),
            h('div', { className: 'nb-quick__row' }, ['revise', 'demote', 'pause', ...(id.startsWith('memory:') ? ['archive'] : [])].map((action) =>
              shortcutButton(t(`gov.${action}`), () => prepare(action, [id], text), { key: action }))))),
          h('div', { className: 'nb-quick__row' }, merge && shortcutButton(t('gov.merge'), () => prepare('merge', sources.map((s) => s.id), sources[0].text)), back))
      }
      const { items, policies, history } = value.governance
      const row = (item, index) => h('div', { key: index, className: 'nb-quick__line' },
        h('strong', null, t(`gov.${item.kind}`)), h('span', null, item.ids.join(' · ')),
        item.tool, item.sessions && fill(t('gov.sessions'), { n: item.sessions }),
        shortcutButton(t(`gov.${item.action}`), () => inspect(item.ids.slice(0, 2))))
      return h(React.Fragment, null,
        items.length ? row(items[0], 0) : null,
        items.length > 1 && h('details', null, h('summary', null, `${t('gov.more')} (${items.length - 1})`), items.slice(1).map(row)),
        policies.length + history.length > 0 && h('details', null, h('summary', null, t('gov.history')),
          [...policies, ...history].map(({ id, at, action, canRestore }, i) => h('div', { key: i, className: 'nb-quick__line' },
            formatters.time(at), ' · ', t(`gov.${action}`), ' · ', id,
            canRestore ? shortcutButton(t('gov.restore'), () => prepare('restore', [id])) :
              i < policies.length ? shortcutButton(t('gov.resume'), () => prepare('resume', [id])) : null))))
    }

    function KnowledgeImpact({ t, panel, controls }) {
      const { value, query = '', filter = 'all' } = panel
      const search = query.trim().toLowerCase()
      const items = value.versions.filter((v) => {
        if (filter === 'attention' && ['collect-more-data', 'keep-monitoring'].includes(v.action)) return false
        if (['skill', 'memory'].includes(filter) && !v.knowledgeId.startsWith(`${filter}:`)) return false
        return v.knowledgeId.toLowerCase().includes(search) || v.rows?.some((task) => task.taskId.includes(search))
      })
      return h(React.Fragment, null,
        h('div', { className: 'nb-note' }, t('impact.note')),
        value.governance && !query && filter === 'all' ? h(Governance, { t, panel, controls }) : null,
        value.incomplete ? h('div', { className: 'nb-approve__warnings' }, t('quick.incomplete')) : null,
        h('input', { type: 'search', className: 'nb-lookup__input', placeholder: t('impact.search'), 'aria-label': t('impact.search'),
          value: query, maxLength: 100, onChange: (event) => controls.edit({ query: event.target.value }) }),
        h('div', { className: 'nb-quick__row' }, ['all', 'skill', 'memory', 'attention'].map((key) =>
          shortcutButton(t(`${key === 'all' || key === 'attention' ? 'impact' : 'scope'}.${key}`),
            () => controls.edit({ filter: key }), { key, 'aria-pressed': filter === key }))),
        items.length ? h('ul', { className: 'nb-quick__list' }, items.map((item) => {
          const values = Object.fromEntries(Object.entries(item).map(([key, value]) => [key, formatters.count(value)]))
          values.acceptanceRatio = item.known > 0 ? `${values.accepted}/${values.known}` : '—'
          values.recurrenceRatio = item.followed > 0 ? `${values.recurring}/${values.followed}` : '—'
          const line = (name) => h('div', null, fill(t(`impact.${name}`), values))
          return h('li', { key: item.knowledgeId }, h('strong', null, item.knowledgeId), ' · ', t(`impact.${item.state}`),
            h('div', null, word(t, `impact.${item.action}`, '—')), line('metrics'), line('tasks'),
            h('details', null, h('summary', null, t('impact.detail')),
              value.governance && item.state !== 'unverified' ? shortcutButton(t('gov.inspect'), () => controls.run('governInspect', { ids: [item.knowledgeId] })) : null,
              line('attribution'), line('signals'), line('cost'),
              item.basis && item.currency && item.amount != null ? h('div', null, t(`impact.${item.basis}`), ' · ', item.currency, ' ', item.amount) : null,
              item.rows?.length ? h(React.Fragment, null, h('strong', null, fill(t('impact.related'), { n: item.rows.length })),
                item.rows.map((task) => h('div', { key: task.taskId }, h(TaskInfo, { t, task }),
                  t(`task.${task.accepted == null ? 'pending' : task.accepted ? 'accepted' : 'rejected'}`)))) : t('impact.missing')))
        })) : t('impact.empty'))
    }

    function eventText(t, entry) {
      const result = entry.kind === 'reflection' ? word(t, `reflection.${entry.outcome}`, '—') : entry.count
      return [formatters.time(entry.at), word(t, `event.${entry.kind}`, entry.kind), result].filter((v) => v != null).join(' · ')
    }

    function ShortcutPanel({ state, controls, t, scopeLabel, history }) {
      const { shortcut: panel, meta, today, report } = state
      if (!panel) return null
      const { assistant } = meta
      const { view, value, busy } = panel
      const { show, run, edit, close } = controls
      const modePanel = ['mode', 'confirm'].includes(view)
      const handoff = h('div', { className: 'nb-note' }, t('mode.unavailable'),
        h('code', { className: 'nb-code' }, `nebis reflect --scope ${assistant.scope}`),
        assistant.scope === 'project' ? fill(t('next.inProject'), { label: report?.project?.label || t('next.projectDir') }) : null)
      const warnings = (lines) => lines?.length ? h('div', { className: 'nb-approve__warnings' },
        lines.map((line, i) => h('div', { key: i }, line))) : null
      // 插件和 CLI 混装时按旧能力静默降级，容易被误读成“没有数据”，因此直接点名两版。
      const versionNote = (value) => value?.versionMismatch
        ? h('div', { className: 'nb-approve__warnings' },
          fill(t('quick.versionMismatch'), { plugin: value.pluginVersion, cli: value.kernelVersion }))
        : null
      const link = (key) => shortcutButton(t(`quick.${key}`), () => show(key), { disabled: !!busy })
      const title = modePanel ? t('mode.title') : t(`quick.${view === 'rollback' ? 'undo' : view === 'apply' ? 'preview' : view}`)
      let content = null
      if (modePanel) {
        content = h(React.Fragment, null, h(ModeSettings, { assistant, panel, controls, t, scopeLabel, handoff }),
          !assistant.error ? h('div', null, link('history')) : null)
      } else if (view === 'knowledge' && value) {
        content = h(KnowledgeImpact, { t, panel, controls })
      } else if (view === 'more') {
        content = h(React.Fragment, null,
          h('div', { className: 'nb-quick__row' },
            shortcutButton(t('quick.reflect'), () => show('reflect'), {
              disabled: assistant.phase !== 'idle' || (assistant.available && assistant.used >= assistant.dailyLimit),
              'aria-describedby': 'nb-model-note',
            }),
            link('preview')),
          h('div', { className: 'nb-note', id: 'nb-model-note' }, t('quick.model')),
          warnings(today?.value?.warnings))
      } else if (view === 'search') {
        const query = panel.query ?? ''
        const search = () => query.trim() && run('search', { query: query.trim() })
        content = h(React.Fragment, null,
          h('div', { className: 'nb-lookup', role: 'search' },
            h('input', { className: 'nb-lookup__input', type: 'search', placeholder: t('quick.query'), 'aria-label': t('quick.query'),
              maxLength: 1000, value: query, disabled: busy, onChange: (event) => edit({ query: event.target.value, value: null, expired: false }),
              onKeyDown: (event) => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing) search() } }),
            shortcutButton(t('quick.submit'), search, { className: 'nb-btn nb-btn--solid nb-btn--primary', disabled: !!busy || !query.trim() })),
          panel.expired ? h('div', { className: 'nb-note', role: 'status' }, t('quick.searchExpired')) : null,
          value ? h('div', { 'aria-live': 'polite' }, warnings(value.warnings),
            value.hits?.length ? h('ul', { className: 'nb-quick__list' }, value.hits.map((hit, index) =>
              h('li', { key: index }, h('strong', null, hit.text || hit.name),
                h('div', { className: 'nb-note' }, word(t, `scope.${hit.kind}`, hit.kind), ' · ', word(t, `scope.${hit.scope}`, hit.scope), hit.text ? ` · ${hit.name}` : '')))) : t('quick.none')) : null)
      } else if (view === 'doctor') {
        content = h(React.Fragment, null,
          h(ReceiptHistory, { receipt: meta.receipt, t }),
          value ? h('div', { role: 'status' },
            h('strong', null, word(t, `diagnosis.${value.verdict}`, value.verdict)),
            value.status !== value.verdict ? h('div', { className: 'nb-note' }, t('diagnosis.installation'), ' · ',
              word(t, `diagnosis.${value.status}`, value.status)) : null,
            h('div', { className: 'nb-note' }, fill(t('quick.health'), {
              recorded: formatters.count(value.recorded), last: formatters.time(value.lastSeen), version: value.version ?? '—',
            })),
            value.warnings?.length ? h('details', null, h('summary', null, t('diagnosis.details')), warnings(value.warnings)) : null,
            versionNote(value)) : null,
          assistant.mode === 'paused' || assistant.error ? h(React.Fragment, null,
            h('div', null, t('mode.recover')),
            h('div', { className: 'nb-quick__row' }, shortcutButton(t('mode.title'), () => show('mode')), link('history'),
              assistant.needsExport ? link('preview') : null)) : null)
      } else if (view === 'history') {
        content = history.length ? h('ol', { className: 'nb-quick__list' }, history.map((entry, index) =>
          h('li', { key: index },
            h('div', { className: 'nb-quick__line' }, eventText(t, entry), entry.id ? h('code', null, entry.id) : null,
              entry.kind === 'merged' && entry.id && entry.canRollback === true
                ? shortcutButton(t('quick.undo'), () => show('undo', { id: entry.id }),
                    { className: 'nb-btn nb-btn--danger', autoFocus: entry.id === panel.focusId }) : null),
            entry.kind === 'reflection' ? h('div', null, word(t, `mode.${entry.mode}`, '—'), ' · ',
              word(t, `reflection.${entry.trigger}`, '—'), h('div', { className: 'nb-note' }, fill(t('reflection.detail'), {
                tokens: formatters.count(entry.tokens), duration: formatters.count(entry.durationMs), count: formatters.count(entry.count),
              }))) : null,
            entry.claim ? h('div', null, entry.claim) : null, entry.reason ? h('div', { className: 'nb-note' }, entry.reason) : null))) : t('quick.empty')
      } else if (view === 'undo') {
        const match = history.find((entry) => entry.id === panel.id && entry.kind === 'merged' && entry.canRollback === true)
        const reason = (panel.reason ?? '').trim()
        content = !match ? t('quick.stale') : h(React.Fragment, null,
          h('strong', null, match.claim, ' · ', match.id),
          h('label', { htmlFor: 'nb-undo-reason' }, t('quick.reason')),
          h('input', { id: 'nb-undo-reason', className: 'nb-lookup__input', value: panel.reason ?? '', maxLength: MAX_REASON,
            disabled: busy, onChange: (event) => edit({ reason: event.target.value }) }),
          h('div', { className: 'nb-quick__row' },
            shortcutButton(t('quick.confirm'), () => reason && run('rollback', { id: panel.id, reason }),
              { className: 'nb-btn nb-btn--solid nb-btn--danger', disabled: !!busy || !reason }),
            shortcutButton(t('act.cancel'), close, { disabled: busy })))
      } else if (view === 'rollback') {
        content = h('div', { className: 'nb-quick__row' },
          h('div', { className: 'nb-quick__line', role: 'status' }, h('span', null, t('quick.undone')), h('code', null, value.id)),
          link('preview'))
      } else if (view === 'reflect' && !assistant.available) {
        content = handoff
      } else if (['governInspect', 'governPreview', 'governConfirm'].includes(view) && value) {
        content = h(Governance, { t, panel, controls })
      } else if (['corrections', 'correctionPreview', 'correctionConfirm'].includes(view) && value) {
        content = h(CorrectionReview, { t, panel, controls, assistant })
      } else if (view === 'preview' && value) {
        content = h(ExportPreview, { t, value, controls, scopeLabel })
      } else if (view === 'apply') {
        content = h('div', { role: 'status' }, fill(t('quick.applied'), { n: value.applied }))
      }
      const error = panel.errorKey ? t(panel.errorKey) : panel.error
      const inline = ['search', 'knowledge', 'history', 'governInspect', 'governPreview', 'governConfirm', 'corrections', 'correctionPreview', 'correctionConfirm'].includes(view)
      if (view === 'source') return null
      return h(inline ? 'div' : Drawer, inline
        ? { key: view, className: `nb-tool nb-tool--${view}`, id: 'nb-shortcut' }
        : { key: view, id: 'nb-shortcut', className: 'nb-quick__panel nb-approve', onClose: close },
        !inline ? h('div', { className: 'nb-summary__line' }, h('strong', null, title), shortcutButton(t('chain.close'), close, { disabled: panel.writing })) : null,
        content,
        busy ? h('div', { role: 'status' }, t('act.busy')) : null,
        error ? h('div', { className: 'nb-approve__error', role: 'alert' }, error,
          ['doctor', 'preview', 'knowledge'].includes(view) ? shortcutButton(t('act.retry'), () => show(view)) : null,
          view.startsWith('govern') ? shortcutButton(t('gov.back'), () => show('knowledge')) : null,
          ['correctionPreview', 'correctionConfirm'].includes(view) ? shortcutButton(t('corr.back'), () => show('corrections')) : null,
          view === 'reflect' ? link('doctor') : null) : null,
      )
    }

