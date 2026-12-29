import type { ReactNode } from 'react'
import { React, h } from '../host.js'

/** One part of a bar and its legend key. */
export interface Seg {
  frac: number
  tone: string
  label?: string | null
}

export interface SectionProps {
  title?: ReactNode
  action?: ReactNode
  children?: ReactNode
}

export interface CollapsibleProps {
  label?: ReactNode
  badge?: ReactNode
  children?: ReactNode
  defaultOpen?: boolean
}

export interface BarProps {
  segs: Seg[]
}

export interface LegendProps {
  segs: Seg[]
  note?: ReactNode
}

    export function Section(props: SectionProps) {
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
    export function Collapsible(props: CollapsibleProps) {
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

    export function Bar(props: BarProps) {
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
            title: seg.label ?? undefined,
          }),
        ),
      )
    }

    /** The colour a segment's swatch is painted with, by its tone. */
    export function swatchOf(tone: string) {
      if (tone === 'keep') return 'var(--dsw-alias-state-success-primary,#16a34a)'
      if (tone === 'warn') return 'var(--dsw-alias-state-warn-primary,#d97706)'
      if (tone === 'danger') return 'var(--dsw-alias-state-error-primary,#dc2626)'
      return 'var(--dsw-alias-border-l2,#d1d5db)'
    }

    export function Legend(props: LegendProps) {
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
