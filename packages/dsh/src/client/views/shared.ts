import type { ReactNode } from 'react'
import { h } from '../host.js'
import type { Assistant, ButtonClick, HistoryEntry } from '../store.js'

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

export function shortcutButton(label: ReactNode, onClick: ButtonClick, props: ButtonProps = {}) {
  return h('button', { type: 'button', className: 'nb-btn', onClick, ...props }, label)
}

export function reviewHistory(assistant: Assistant): HistoryEntry[] {
  const history = assistant.history ?? []
  const visible = new Set(history.filter((row) => row.kind === 'merged').map((row) => row.id))
  return [...history, ...(assistant.reversible ?? []).filter((row) => !visible.has(row.id))]
}
