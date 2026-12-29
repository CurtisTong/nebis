import type { ReactElement, ReactNode } from 'react'
import { TURNS_SHOWN } from '../constants.js'
import { h } from '../host.js'
import { fill, formatters, num, reveal, word } from '../store.js'
import type { ChainState, OnChain, PendingRow, RecentSummary, TeamState, Trace, Translator, WhyState } from '../store.js'

    export interface VerdictProps {
      row?: PendingRow | null
      t: Translator
    }

    export interface WhyProps {
      why?: WhyState | null
      t: Translator
    }

    export interface TeamProps {
      team?: TeamState | null
      t: Translator
      onLoad: () => void
    }

    export interface DrawerProps {
      id?: string
      onClose: () => void
      className?: string
      children?: ReactNode
    }

    export interface FactsSheet {
      add: (key: string, value: ReactNode) => void
      list: (items: ReactNode) => ReactElement
      addAll: (key: string, items: unknown) => void
      node: () => ReactElement
    }

    export interface RefButtonProps {
      refId?: string | null
      onChain?: OnChain
      fallback?: ReactNode
    }

    export interface TracePanelProps {
      trace: Trace | null
      error: string | null
      loading: boolean
      t: Translator
      onChain?: OnChain
    }

    export interface ChainViewProps {
      trace?: Trace | null
      t: Translator
      onChain?: OnChain
    }

    export interface SkillChainProps {
      trace: Trace
      t: Translator
      onChain?: OnChain
    }

    export interface SessionChainProps {
      trace: Trace
      t: Translator
      onChain?: OnChain
    }

    export interface ChainLookupProps {
      t: Translator
      value: string
      onChange: (value: string) => void
      onSubmit: () => void
    }

    export interface ChainPanelProps {
      chain: ChainState
      t: Translator
      onClose: () => void
      onBack: () => void
      onChain?: OnChain
      onRetry: () => void
    }

    export interface RecentProps {
      recent?: RecentSummary | null
      t: Translator
      onChain?: OnChain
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
    export function decisionTone(bucket: string, tone: string | null) {
      if (bucket === 'merged') return 'expected'
      if (bucket === 'rejected' && (tone === 'defect' || tone === 'policy')) return tone
      return 'unknown'
    }

    /** The verdict, in the reader's words, with the code beneath it. */
    export function Verdict(props: VerdictProps) {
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
    export function Why(props: WhyProps) {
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
      const rows: Array<[string, string]> = []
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
    export function Team(props: TeamProps) {
      const { team, t, onLoad } = props
      const control = (label: ReactNode) =>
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
      const cards: Array<[string, string, string]> = [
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
    export function Drawer(props: DrawerProps) {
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
    export function facts(t: Translator): FactsSheet {
      const rows: ReactElement[] = []
      const add = (key: string, value: ReactNode) => {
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
      const list = (items: ReactNode) => h('div', { className: 'nb-trace__list' }, items)
      return {
        add,
        list,
        /** Gaps and warnings, which every kind of chain can carry. */
        addAll(key: string, items: unknown) {
          const lines = (Array.isArray(items) ? items : []).filter((line: unknown) => typeof line === 'string' && line !== '')
          if (lines.length === 0) return
          // The sentences are the kernel's (English); the label says so once,
          // rather than leaving a Chinese reader to wonder which half is missing.
          add(key, list([h('div', { key: 'why', className: 'nb-note nb-note--quiet' }, t('kernel.english')), ...lines.map((line, index) => h('div', { key: index }, `· ${formatters.text(line, 260)}`))]))
        },
        node: () => h('div', { className: 'nb-trace' }, rows),
      }
    }

    /** A ref that opens its own chain, when the page has somewhere to open it. */
    export function RefButton(props: RefButtonProps) {
      // Not `ref`: React keeps that name for itself and would not pass it here.
      const { refId, onChain, fallback } = props
      const text = formatters.text(refId, 48)
      if (typeof onChain !== 'function' || typeof refId !== 'string' || refId === '') return text === '' ? (fallback ?? '—') : text
      return h('button', { type: 'button', className: 'nb-btn nb-btn--ref', onClick: (event) => onChain(refId, event?.currentTarget ?? null) }, text)
    }

    /** A timestamp short enough to read in a list: `2026-12-09 05:51`. */
    export function stamp(value: unknown) {
      return formatters.text(value, 16).replace('T', ' ')
    }

    /**
     * One proposal's chain: what it claims, what it cited, what it became.
     *
     * The evidence rows name sessions, and a session is a chain of its own — so
     * each one is a control when the page has somewhere to open it.
     */
    export function TracePanel(props: TracePanelProps): ReactElement | null {
      const { trace, error, loading, t, onChain } = props
      if (loading) return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, t('trace.loading')))
      if (error !== null) {
        return h('div', { className: 'nb-trace' }, h('div', { className: 'nb-note' }, error))
      }
      if (trace === null) return null
      if (trace.kind !== 'proposal') return h(ChainView, { trace, t, onChain })
      const sheet = facts(t)
      const proposal = trace.proposal ?? {}
      const overrode = (Array.isArray(proposal.overrode) ? proposal.overrode : []).filter((item: unknown) => typeof item === 'string' && item !== '')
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
    export function ChainView(props: ChainViewProps): ReactElement | null {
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
    export function SkillChain(props: SkillChainProps) {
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
    export function SessionChain(props: SessionChainProps) {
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
    export function ChainLookup(props: ChainLookupProps) {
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
    export function ChainPanel(props: ChainPanelProps) {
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
    export function Recent(props: RecentProps) {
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
