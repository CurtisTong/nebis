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
