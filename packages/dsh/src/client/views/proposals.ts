import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react'
import { MAX_REASON } from '../constants.js'
import { h } from '../host.js'
import { failure, fill, formatters, ownElement, reveal, rowShown, shortcutRequest, slugOf, word } from '../store.js'
import type { ActionKind, ActionState, Assistant, ButtonClick, Filter, KnowledgeView, OnChain, OpenKind, Page, PanelState, PendingRow, ProposalSummary, RefusalCodeRow, RejectedSummary, ShortcutControls, ShortcutState, Store, Trace, Translator, WhyState } from '../store.js'
import { Drawer, RefButton, TracePanel, Verdict, Why } from './chains.js'
import { reviewHistory } from './workspace.js'

    export interface ButtonProps {
      className?: string
      disabled?: boolean
      'aria-expanded'?: boolean | 'true' | 'false'
      'aria-controls'?: string
      'aria-describedby'?: string
      'aria-pressed'?: boolean | 'true' | 'false'
      key?: string
      autoFocus?: boolean
      title?: string
    }

    export interface VerdictFilterProps {
      t: Translator
      value: Filter
      counts: Record<string, number>
      onChange: (value: Filter) => void
    }

    export interface ApprovalSummaryProps {
      id: string
      summary?: ProposalSummary | null
      row?: PendingRow | null
      t: Translator
      busy?: boolean
      error: string | null
      onConfirm?: () => void
      onCancel: () => void
      onRetry?: () => void
      onRefuse?: (() => void) | null
      onChain?: OnChain
      why?: WhyState | null
      onWhy?: () => void
    }

    export interface RefuseFormProps {
      id: string
      reason: string
      t: Translator
      busy?: boolean
      gone?: boolean
      error: string | null
      onReason: (reason: string) => void
      onConfirm: () => void
      onCancel: () => void
    }

    export interface ActionDrawerProps {
      action: ActionState
      row?: PendingRow | null
      error: string | null
      t: Translator
      onReason: (reason: string) => void
      onConfirm: () => void
      onCancel: () => void
      onRetry: () => void
      onRefuse?: (id: string) => void
      onChain?: OnChain
      why?: WhyState | null
      onWhy?: () => void
    }

    export interface ProposalIconProps {
      scope?: string | null
    }

    export interface PendingProps {
      rows: PendingRow[]
      t: Translator
      onTrace: (id: string, opener: HTMLElement | null) => void
      onAction: (kind: ActionKind, id: string, opener: HTMLElement | null) => void
      active?: string | null
      trace: Trace | null
      tracing: boolean
      traceError: string | null
      action?: ActionState | null
      error: string | null
      onReason: (reason: string) => void
      onConfirm: () => void
      onCancel: () => void
      onRetry: () => void
      onRefuse: (id: string) => void
      onChain?: OnChain
      filter: Filter
      why?: WhyState | null
      onWhy: () => void
    }

    export interface RefusalsProps {
      rejected: RejectedSummary
      t: Translator
    }

    export interface ByToolProps {
      rows?: { tool?: unknown; records?: unknown; failed?: unknown; corrections?: unknown }[] | null
      t: Translator
    }

    interface RefusalGroup {
      category: string
      tone?: string | null
      label?: string | null
      rows: RefusalCodeRow[]
    }

    /** Which of the waiting proposals the table shows. */
    export function VerdictFilter(props: VerdictFilterProps) {
      const { t, value, counts, onChange } = props
      return h(
        'div',
        { className: 'nb-filter', role: 'group', 'aria-label': t('filter.label') },
        (['all', 'pass', 'refused'] as Filter[]).map((key) =>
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
    export function ApprovalSummary(props: ApprovalSummaryProps) {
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
      const veto = row?.veto ?? null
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
      const warnings: string[] = []
      if (typeof summary.rollbackWarning === 'string') warnings.push(summary.rollbackWarning)
      if (typeof summary.shadowWarning === 'string') warnings.push(summary.shadowWarning)
      for (const note of Array.isArray(summary.notes) ? summary.notes : []) warnings.push(String(note))
      const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
      const provenance = Array.isArray(summary.evidenceProvenance) ? summary.evidenceProvenance : []
      const rows: ReactElement[] = []
      const add = (key: string, value: ReactNode) => {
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
        const command = (label: ReactNode, text: ReactNode) =>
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
    export function RefuseForm(props: RefuseFormProps) {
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
          onChange: (event) => onReason((event.target as HTMLTextAreaElement).value),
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
    export function ActionDrawer(props: ActionDrawerProps) {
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

    export function ProposalIcon({ scope }: ProposalIconProps) {
      const path = scope === 'skill'
        ? 'M8 6 3 12l5 6m8-12 5 6-5 6m-3-14-2 16'
        : 'M6 3.5h12a1 1 0 0 1 1 1V21l-7-4-7 4V4.5a1 1 0 0 1 1-1ZM9 8h6m-6 4h4'
      return h('span', { className: `nb-symbol${scope === 'skill' ? ' nb-symbol--skill' : ''}`, 'aria-hidden': 'true' },
        h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: path }),
        ),
      )
    }

    export function Pending(props: PendingProps) {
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
          const age = Number.isFinite(row.ageDays) && (row.ageDays ?? 0) >= 0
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
          const control = (label: string, expanded: boolean, click: (opener: HTMLElement | null) => void, primary: boolean = false) => h(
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

    export function Refusals(props: RefusalsProps) {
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
      const groups = new Map<string, RefusalGroup>()
      for (const row of rows) {
        const key = String(row.category)
        // The kernel writes the category's sentence; the page keeps no table of
        // its own for what a category means.
        const group: RefusalGroup = groups.get(key) ?? { category: key, tone: row.tone, label: row.label ?? null, rows: [] }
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
    export function ByTool(props: ByToolProps) {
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
    export function shortcutControls(store: Store, localeOf: () => string | null, restoreFocus: (kind: OpenKind) => void): ShortcutControls {
      // 搜索和效果各自保留筛选。恢复任务预览时仍需人工确认，由宿主复核令牌。
      const slot = (state: Pick<PanelState, 'page' | 'knowledgeView'>): string => state.page === 'knowledge' ? state.knowledgeView : state.page
      const initial = (key: string): ShortcutState | null => key === 'activity' ? { view: 'history' } : key === 'inbox' ? null : { view: key }
      const saved = (state: PanelState): Record<string, ShortcutState> => {
        const panel = state.shortcut
        if (!panel || !['search', 'knowledge', 'undo'].includes(panel.view)) return state.savedPanels
        return { ...state.savedPanels, [slot(state)]: panel }
      }
      const navigate = (page: Page, knowledgeView: KnowledgeView | undefined = undefined): Promise<void> | void => {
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
        if (key === 'knowledge' && !shortcut?.busy && (!shortcut?.value || shortcut?.revision !== state.meta!.revision)) {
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
          const canReturn = state.shortcut.view === 'undo' && reviewHistory(state.meta!.assistant!).some(
            (item) => item.kind === 'merged' && item.id === id && item.canRollback === true,
          )
          if (!canReturn) ownElement('nb-nav-activity')?.focus?.()
          store.set({ shortcut: { view: 'history', focusId: canReturn ? id : null }, savedPanels })
          return
        }
        const overlay = ['mode', 'confirm', 'doctor'].includes(state.shortcut?.view ?? '')
        store.set({ shortcut: overlay && previous ? previous : initial(key), savedPanels })
        restoreFocus('shortcut')
      }
      const edit = (patch: Partial<ShortcutState>) => {
        const current = store.get().shortcut
        if (current && !current.busy) store.set({ shortcut: { ...current, error: null, errorKey: null, ...patch } })
      }
      const run = async (op: string, params: Record<string, unknown> = {}) => {
        const { shortcut: active, meta } = store.get()
        const shortcut = active
        if (!meta?.assistant || !shortcut || shortcut.busy) return
        const writing = ['settings', 'reflect', 'apply', 'rollback', 'correctionConfirm', 'correctionSuggest', 'governConfirm'].includes(op)
        const waiting: ShortcutState = { ...shortcut, expired: false, busy: true, writing, error: null, errorKey: null, value: null }
        store.set({ shortcut: waiting })
        const answer = await shortcutRequest(op, localeOf(), params)
        const current = store.get()
        const result: ShortcutState = answer.ok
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
          const settingsValue = value as Assistant
          const assistant = current.meta!.assistant!.version > settingsValue.version ? current.meta!.assistant! : settingsValue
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
      const show = (view: string, patch: Partial<ShortcutState> = {}): Promise<void> | void => {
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
      const toggle = (view: string): ButtonClick => (event) => {
        if (store.get().shortcut?.view === view) return close()
        store.rememberOpener('shortcut', event?.currentTarget)
        return show(view)
      }
      const pause = (event?: ReactMouseEvent<HTMLButtonElement>) => {
        if (store.get().shortcut?.writing) return
        store.rememberOpener('shortcut', event?.currentTarget)
        show('mode')
        return run('settings', { mode: 'paused' })
      }
      const manual = (event?: ReactMouseEvent<HTMLButtonElement>) => {
        if (store.get().shortcut?.writing) return
        store.rememberOpener('shortcut', event?.currentTarget)
        show('mode')
        return run('settings', { mode: 'manual' })
      }
      return { show, toggle, edit, close, run, navigate, pause, manual }
    }

    export function shortcutButton(label: ReactNode, onClick: ButtonClick, props: ButtonProps = {}) {
      return h('button', { type: 'button', className: 'nb-btn', onClick, ...props }, label)
    }
