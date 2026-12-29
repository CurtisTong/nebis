import type { ReactNode } from 'react'
import { h } from '../host.js'
import { fill, formatters, num, rowShown, word } from '../store.js'
import type { Assistant, HistoryEntry, KnowledgeView, Page, PanelState, PendingRow, ShortcutControls, Translator } from '../store.js'
import { facts } from './chains.js'
import { shortcutButton } from './proposals.js'
import { ShortcutPanel, eventText } from './shortcuts.js'

    export interface GlyphProps {
      name: string
      size?: number
    }

    export interface NavigationProps {
      state: PanelState
      t: Translator
      controls: ShortcutControls
    }

    export interface WorkspaceProps {
      state: PanelState
      t: Translator
      controls: ShortcutControls
      scopeLabel: string
    }

    export interface ShortcutsProps {
      state: PanelState
      t: Translator
      controls: ShortcutControls
      scopeLabel: string
      onReview: (row: PendingRow, opener: HTMLElement | null) => void
      onReset: () => void
      onRetry: () => void
    }

    export const glyphs: Record<string, string> = {
      inbox: 'M3 13l3-8h12l3 8v6H3zM3 13h5l2 3h4l2-3h5',
      knowledge: 'M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14',
      activity: 'M2 12h5l3-8 4 16 3-8h5',
      assets: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
      review: 'M6 3h12v18H6zM9 8h6m-6 4h3m-3 4 2 2 4-4',
      pending: 'M9 6h12M9 12h12M9 18h12M3 6l1 1 2-3M3 12l1 1 2-3M3 18l1 1 2-3',
      preview: 'M12 16V3M7 8l5-5 5 5M4 14v6h16v-6',
      reflect: 'M12 3c-8 0-9 9-5 12l2 2h6l2-2c4-3 3-12-5-12zM10 21h4M12 17v-6',
      progress: 'M21 12a9 9 0 1 1-9-9',
      issue: 'M12 3 2 20h20zM12 9v4m0 3v.2',
      resume: 'M8 6v12m8-12v12',
      idle: 'M4 12l5 5L20 6',
    }

    export function Glyph({ name, size = 17 }: GlyphProps) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: glyphs[name] }))
    }

    export function Navigation({ state, t, controls }: NavigationProps) {
      const { page, action, shortcut } = state
      return h('nav', { className: 'nb-nav', 'aria-label': t('nav.label') },
        (['assets', 'inbox', 'knowledge', 'activity'] as Page[]).map((key) => h('button', {
          type: 'button', className: 'nb-btn', key, id: `nb-nav-${key}`, 'aria-current': page === key ? 'page' : undefined,
          disabled: !!(shortcut?.writing || action?.busy), onClick: () => controls.navigate(key),
        }, t(`nav.${key}`), h(Glyph, { name: key }))),
      )
    }

    export function reviewHistory(assistant: Assistant): HistoryEntry[] {
      const history = assistant.history ?? []
      const visible = new Set(history.filter((row) => row.kind === 'merged').map((row) => row.id))
      return [...history, ...(assistant.reversible ?? []).filter((row) => !visible.has(row.id))]
    }

    export function Workspace({ state, t, controls, scopeLabel }: WorkspaceProps) {
      const { page, knowledgeView, shortcut } = state
      const history = reviewHistory(state.meta!.assistant!)
      const info = page === 'activity' ? 'home.activityNote'
        : knowledgeView === 'source' ? 'home.originNote' : knowledgeView === 'search' ? 'home.findNote' : null
      return h('div', { className: 'nb-workspace' },
        h('div', { className: 'nb-summary__line' },
          h('h2', { className: 'nb-summary__title' }, t(page === 'activity' ? 'quick.history' : 'nav.knowledge')),
          h('span', { className: 'nb-note' }, scopeLabel)),
        page === 'knowledge' ? h('div', { className: 'nb-segments', role: 'group', 'aria-label': t('nav.browse') },
          (['search', 'knowledge', 'corrections', 'source'] as KnowledgeView[]).map((key) => shortcutButton(t(key === 'source' ? 'chain.title' : `quick.${key}`),
            () => controls.navigate('knowledge', key), { key, 'aria-pressed': knowledgeView === key })),
          knowledgeView === 'knowledge' && shortcut?.view === 'knowledge' && shortcut.value ? shortcutButton(t('home.refresh'), () => controls.run('knowledge'),
            { className: 'nb-btn nb-refresh', disabled: !!shortcut.busy }) : null,
        ) : null,
        info ? h('div', { className: 'nb-note' }, t(info)) : null,
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }),
      )
    }

    export function Shortcuts({ state, t, controls, scopeLabel, onReview, onReset, onRetry }: ShortcutsProps) {
      const assistant = state.meta!.assistant!
      const { mode, phase, used, dailyLimit, failures, failureLimit } = assistant
      const history = reviewHistory(assistant)
      const { today, report, shortcut } = state
      const day = today?.value
      const batch = report?.reflection?.batch
      const hasBatch = !!(batch || day?.batch || day?.due)
      const capped = used >= dailyLimit
      const pending = report?.gate?.pending ?? {}
      const total = num(pending.total)
      const rows = Array.isArray(pending.rows) ? pending.rows.filter((row) => rowShown(row, state.filter)) : []
      const first = rows.find((row) => !row.veto) ?? rows[0]
      const busy = Boolean(shortcut?.writing || state.action?.busy)
      const running = phase && phase !== 'idle'
      const issue = assistant.handoff || assistant.error || (mode !== 'manual' && !assistant.available)
      const empty = report?.coverage?.queue?.complete === null && !report?.history?.days && !report?.capture?.records && !report?.gate?.filed
      const next = running ? 'progress' : issue ? 'issue' : mode === 'paused' ? 'resume'
        : assistant.needsExport ? 'preview' : total > 0 && pending.rows?.length ? 'review'
          : !capped && (hasBatch || (day?.learnable ?? 0) > 0) ? 'reflect' : 'idle'
      const trigger = (view: string, label: ReactNode, main: boolean = false) => shortcutButton(label, controls.toggle(view), {
        className: main ? 'nb-btn nb-main-action' : 'nb-btn', disabled: busy,
        'aria-expanded': shortcut?.view === view, 'aria-controls': shortcut?.view === view ? 'nb-shortcut' : undefined,
        'aria-describedby': view === 'reflect' ? 'nb-reflect-note' : undefined,
      })
      const count = formatters.count
      const proposalLabel = total === 1 ? t('summary.single') : fill(t('summary.pending'), { n: count(total) })
      const batchLabel = batch?.records != null ? fill(t('quick.batch'), { n: count(batch.records) }) : t('home.reflect')
      const facts = [
        (pending.wouldPass ?? 0) > 0 && fill(t('home.count'), { n: pending.wouldPass }),
        (pending.refused ?? 0) > 0 && fill(t('home.blockCount'), { n: pending.refused }),
        (pending.oldestDays ?? 0) > 0 && fill(t('summary.oldest'), { d: pending.oldestDays, unit: t(pending.oldestDays === 1 ? 'unit.day' : 'unit.days') }),
      ].filter(Boolean)
      let title: ReactNode, description: ReactNode, button: ReactNode
      switch (next) {
        case 'progress':
          title = word(t, `phase.${phase}`, t('act.busy'))
          description = batch?.records ? batchLabel : scopeLabel
          button = mode === 'auto' && shortcut?.view !== 'mode' ? shortcutButton(t('mode.pause'), controls.pause, { className: 'nb-btn nb-main-action', disabled: busy }) : null
          break
        case 'issue': {
          title = t('home.problem')
          description = assistant.handoff ? t(assistant.handoff === 'environment' ? 'mode.environment' : 'mode.handoff') : assistant.error || t('home.unavailable')
          // 失败后主卡片直接给出可执行的恢复动作，不必先在模式抽屉里找入口。
          const recover: ReactNode[] = []
          if (mode !== 'manual') recover.push(shortcutButton(t('mode.switch'), () => controls.manual(), { disabled: busy }))
          if (mode === 'manual' && assistant.available && !capped) recover.push(trigger('reflect', t('quick.reflect'), false))
          button = recover.length
            ? h('div', { className: 'nb-quick__row' }, ...recover, trigger('mode', t('mode.issue'), true))
            : trigger('mode', t('mode.issue'), true)
          break
        }
        case 'resume':
          title = t('home.pause')
          description = t('home.pauseNote')
          button = trigger('confirm', t('mode.resume'), true)
          break
        case 'preview':
          title = t('home.export')
          description = t('home.exportNote')
          button = trigger('preview', t('quick.preview'), true)
          break
        case 'review':
          title = proposalLabel
          description = first ? facts.join(' · ') || scopeLabel : t('home.noMatch')
          button = first ? shortcutButton(t(first.veto ? 'act.reasonReview' : 'quick.review'), (event) => onReview(first, event?.currentTarget),
            { className: 'nb-btn nb-main-action', disabled: busy })
            : shortcutButton(t('home.reset'), onReset, { className: 'nb-btn nb-main-action', disabled: busy })
          break
        case 'reflect':
          title = batchLabel
          description = assistant.available ? t('quick.model') : t('home.unavailable')
          button = trigger('reflect', t('quick.reflect'), true)
          break
        default:
          if (today?.error || today?.errorKey || total > 0 || day?.degraded) title = t('home.unknown')
          else if (!today || today.loading) title = t('home.loading')
          else if (capped && (hasBatch || (day?.learnable ?? 0) > 0)) title = t('home.limit')
          else title = t(empty ? 'home.empty' : 'home.clear')
          description = empty ? t('home.emptyNote') : history.length ? eventText(t, history[0]) : t('home.noAction')
          button = empty ? trigger('doctor', t('quick.doctor'), true)
            : shortcutButton(t('home.openActivity'), () => controls.navigate('activity'), { className: 'nb-btn nb-main-action', disabled: busy })
      }
      if (!report) return h('div', { className: 'nb-quick' },
        h('div', { className: 'nb-tools' }, trigger('more', t('quick.more'))),
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }))
      const details = [
        hasBatch && next !== 'reflect' && next !== 'progress' && batchLabel,
        !hasBatch && day?.counter != null && day.threshold != null && fill(t('quick.progress'), { n: day.counter, limit: day.threshold }),
        !hasBatch && (day?.learnable ?? 0) > 0 && fill(t('quick.learnable'), { n: day?.learnable }),
        day?.degraded && t('quick.degraded'),
      ].filter(Boolean)
      return h('div', { className: 'nb-quick' },
        h('div', { className: `nb-spot nb-spot--${next}` },
          h('span', { className: 'nb-spot__icon', 'aria-hidden': 'true' }, h(Glyph, { name: next, size: 23 })),
          h('div', { className: 'nb-spot__body' },
            h('h2', { className: 'nb-summary__title', role: running ? 'status' : undefined }, title),
            h('div', { className: 'nb-spot__note', id: next === 'reflect' ? 'nb-reflect-note' : undefined, role: issue ? 'alert' : undefined }, description)),
          button),
        h('div', { className: 'nb-tools' },
          (day?.corrections ?? 0) > 0 ? shortcutButton(`${t('quick.corrections')} · ${day?.corrections}`,
            () => controls.navigate('knowledge', 'corrections'), { disabled: busy }) : null,
          trigger('more', t('quick.more')),
          details.length ? h('span', { className: 'nb-context' }, details.join(' · ')) : null),
        mode !== 'manual' || capped ? h('div', { className: 'nb-quick__line' },
          fill(t('mode.usage'), { used, limit: dailyLimit, failures, max: failureLimit }), capped ? t('mode.limit') : null) : null,
        today?.error || today?.errorKey ? h('div', { role: 'alert' }, today.error || t(today.errorKey ?? ''), shortcutButton(t('act.retry'), onRetry)) : null,
        shortcut?.view === 'more' && details.length ? h('div', { className: 'nb-context nb-context--compact' }, details.join(' · ')) : null,
        h(ShortcutPanel, { state, controls, t, scopeLabel, history }),
        total > 0 && next !== 'review' ? h('h2', { className: 'nb-section__title' }, fill(t('home.waiting'), { n: count(total) })) : null,
        (pending.outsideWindow ?? 0) > 0 ? h('div', { className: 'nb-note' }, fill(t('flow.outside'), { n: count(pending.outsideWindow) })) : null,
      )
    }
