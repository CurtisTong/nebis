import type { MouseEvent as ReactMouseEvent } from 'react'
import { CAPTURE_ROUTE } from '../constants.js'
import { React, h } from '../host.js'
import { fill, formatters, num, ownElement, request, slugOf, word } from '../store.js'
import type { ActionKind, AssetBeforeAfterValue, AssetCapture, AssetEdit, AssetItem, CaptureMode, Outcome, PanelState, PendingAsset, PendingRow, Store, Translator, WhyState } from '../store.js'
import { Outcomes } from './flow.js'
import { ActionDrawer } from './proposals.js'

    /* ------------------------------------------------------------------ assets */

    export const ASSET_CATS = ['all', 'dev', 'doc', 'review', 'comms', 'general']
    export const ASSET_TABS = ['assets', 'pending', 'team']

    export interface AssetBeforeAfterProps {
      value?: AssetBeforeAfterValue | null
      t: Translator
    }

    export interface AssetCardProps {
      asset: AssetItem
      t: Translator
      open: boolean
      onToggle: () => void
      onCopy: (text: string) => void
      onShare: (asset: AssetItem) => void
      onDownload: (asset: AssetItem) => void
    }

    export interface AssetsPageProps {
      store: Store
      state: PanelState
      t: Translator
      openAction: (kind: ActionKind, id: string, opener: HTMLElement | null) => void
      runAction: () => void
      closeAction: () => void
      retryAction: () => void
      setReason: (reason: string) => void
      why?: WhyState | null
      openWhy: () => void
      refuseFromSummary: (id: string) => void
      pendingRows: PendingRow[]
      outcomes: Outcome[]
      dismissOutcome: (id: string) => void
      actionError: string | null
      reload: () => Promise<void>
    }

    interface AssetStat {
      label: string
      value: number
      sub: string
      link?: boolean
      valueCount?: number
    }

    type Focusable = HTMLElement & { disabled?: boolean }

    export function copyValue(text: unknown) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(String(text)).then(() => true, () => false)
        }
      } catch {
        /* the clipboard is a convenience; the page keeps working without it */
      }
      return Promise.resolve(false)
    }

    export function downloadJsonFile(name: string, payload: unknown) {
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

    export function assetWhen(iso: unknown, t: Translator) {
      if (typeof iso !== 'string' || iso.length < 10) return ''
      const when = Date.parse(iso)
      if (!Number.isFinite(when)) return ''
      const days = Math.floor((Date.now() - when) / 86400000)
      if (days <= 0) return t('assets.today')
      if (days === 1) return t('assets.yesterday')
      return fill(t('assets.daysAgo'), { n: days })
    }

    export function assetKindLabel(kind: unknown, t: Translator) {
      return kind === 'playbook' ? t('assets.kindPlaybook') : t('assets.kindRule')
    }

    export function assetCatLabel(cat: unknown, t: Translator) {
      return typeof cat === 'string' && ASSET_CATS.includes(cat) && cat !== 'all' ? t('assets.cat.' + cat) : String(cat ?? '')
    }

    export function assetTierText(asset: AssetItem, t: Translator) {
      const base = word(t, `assets.tier.${asset.tier}`, asset.tier ?? '')
      return asset.tierDetail && asset.tierDetail !== base ? `${base} · ${asset.tierDetail}` : base
    }

    export function assetReuseText(asset: AssetItem, t: Translator) {
      const last = asset.lastUsedAt ? fill(t('assets.reuseLast'), { when: assetWhen(asset.lastUsedAt, t) }) : ''
      return fill(t('assets.reuse'), { n: num(asset.reusesTotal), last })
    }

    export function assetShareMarkdown(asset: AssetItem, t: Translator) {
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

    export function assetRefinePrompt(item: PendingAsset, t: Translator) {
      return fill(t('assets.refinePrompt'), {
        tool: item.tool || (t('assets.kindRule')),
        body: item.body || item.title || '',
      })
    }

    export function AssetBeforeAfter(props: AssetBeforeAfterProps) {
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

    export function AssetCard(props: AssetCardProps) {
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
            h('h3', { className: 'nb-acard__title', title: asset.body || asset.title || undefined }, asset.title),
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
    export function AssetsPage(props: AssetsPageProps) {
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
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape') store.set({ assetCapture: null, assetDigest: false })
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [Boolean(modal), Boolean(state.assetDigest)])

      const modalRef = React.useRef<HTMLDivElement | null>(null)
      const set = (patch: Partial<PanelState>) => store.set(patch)
      const toast = (message: string) => store.set({ assetToast: message })
      const copy = (text: unknown, message: string | undefined = undefined) => {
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

      const captureEntry = async (entry: Record<string, unknown>): Promise<boolean> => {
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
          toast(String((err as { message?: unknown } | null | undefined)?.message || err))
          return false
        } finally {
          store.set({ assetBusy: false })
        }
      }

      const openCapture = (mode: CaptureMode, opener: HTMLElement | null = null) => {
        store.rememberOpener('asset', opener)
        set({ assetCapture: { mode, kind: 'rule', title: '', body: '', before: '', after: '', host: '', text: '', busy: false, error: null } })
      }

      const openDigest = (opener: HTMLElement | null = null) => {
        store.rememberOpener('asset', opener)
        set({ assetDigest: true })
      }

      const sendCapture = async (m: AssetCapture, entry: Record<string, unknown>) => {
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
          if (current !== null) set({ assetCapture: { ...current, busy: false, error: String((err as { message?: unknown } | null | undefined)?.message || err) } })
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
          const entry: Record<string, unknown> = {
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
          const list: Focusable[] = Array.from(node.querySelectorAll<Focusable>('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])'))
            .filter((element) => !element.disabled)
          if (list.length > 0 && typeof document !== 'undefined' && !node.contains(document.activeElement)) list[0].focus()
        }
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape') {
            closeModal()
            return
          }
          if (event.key !== 'Tab' || !node || typeof node.querySelectorAll !== 'function') return
          const list: Focusable[] = Array.from(node.querySelectorAll<Focusable>('button, input, select, textarea, [href], [tabindex]:not([tabindex="-1"])'))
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

      const stats: AssetStat[] = [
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
        const downloadAsset = (asset: AssetItem) => {
          const name = `${String(asset.id || 'asset').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`
          const payload: Record<string, unknown> = {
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
                onChange: (event) => set({ assetKind: (event.target as HTMLSelectElement).value }),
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
        const titleOf = (item: PendingAsset) => edits[item.id]?.title ?? item.title
        const bodyOf = (item: PendingAsset) => edits[item.id]?.body ?? item.body
        const change = (item: PendingAsset, patch: Partial<AssetEdit>) => set({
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
                const accept = (event: ReactMouseEvent<HTMLButtonElement>) => {
                  if (item.sourceType === 'proposal') {
                    openAction('approve', item.id, event?.currentTarget ?? null)
                    return
                  }
                  const entry: Record<string, unknown> = {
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
                const dismiss = (event: ReactMouseEvent<HTMLButtonElement>) => {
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
                            onChange: (event) => change(item, { body: (event.target as HTMLTextAreaElement).value }),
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
                    action: action!, row, error: actionError, t,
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
        const auditRows: Array<[string, unknown]> = [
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
        const m = modal!
        const manual = m.mode === 'manual'
        const setM = (patch: Partial<AssetCapture>) => set({ assetCapture: { ...store.get().assetCapture!, ...patch } })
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
                    h('select', { id: 'nb-asset-kind', className: 'nb-select', value: m.kind, onChange: (event) => setM({ kind: (event.target as HTMLSelectElement).value }) },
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
                      onChange: (event) => setM({ body: (event.target as HTMLTextAreaElement).value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-before' }, t('assets.beforeOpt')),
                    h('textarea', {
                      id: 'nb-asset-before', className: 'nb-textarea', rows: 2, value: m.before, maxLength: 4000,
                      onChange: (event) => setM({ before: (event.target as HTMLTextAreaElement).value }),
                    })),
                  h('div', { className: 'nb-afield' },
                    h('label', { htmlFor: 'nb-asset-after' }, t('assets.afterOpt')),
                    h('textarea', {
                      id: 'nb-asset-after', className: 'nb-textarea', rows: 2, value: m.after, maxLength: 4000,
                      onChange: (event) => setM({ after: (event.target as HTMLTextAreaElement).value }),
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
                      onChange: (event) => setM({ text: (event.target as HTMLTextAreaElement).value }),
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
