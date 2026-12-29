import { NS } from './constants.js'
import { h } from './host.js'
import { EN } from './i18n/en.js'
import { ZH } from './i18n/zh.js'
import { createStore } from './store.js'
import { CSS } from './styles.js'
import { Icon, Panel } from './views/panel.js'

interface LocaleSnapshot {
  active?: unknown
}

interface LocaleService {
  register: (ns: string, dictionaries: Record<string, Record<string, string>>) => unknown
  bind: (ns: string) => (key: string) => string
  getSnapshot?: () => LocaleSnapshot | null | undefined
}

interface SlotProps {
  size?: unknown
}

interface SlotsService {
  inject: (name: string, factory: () => unknown) => unknown
  register: (props: Record<string, unknown>, render: (slotProps: SlotProps) => unknown) => unknown
}

interface PluginContext {
  effect: (fn: () => unknown, label: string) => unknown
  locale: LocaleService
  slots: SlotsService
}

    const DICTIONARIES = { en: EN, zh: ZH }

export default {
      name: 'nebis',
      inject: ['slots', 'locale'],
      apply(ctx: PluginContext) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'nebis: dictionaries')
        const t = ctx.locale.bind(NS)
        // One store for the page: the panel is mounted once, and keeping the last
        // report across a remount means switching back to the Conversation and
        // returning does not blank the screen and refetch from nothing.
        const store = createStore()
        /**
         * The language this panel's own words are in.
         *
         * The host can be in a language this panel has no dictionary for, and
         * then it falls back to English for every label — so the sentences the
         * kernel writes must be English too. The two have to agree, or the page
         * would show Chinese advice under English headings.
         */
        const localeOf = () => {
          const active = ctx.locale?.getSnapshot?.()?.active
          if (typeof active !== 'string') return 'en'
          return Object.prototype.hasOwnProperty.call(DICTIONARIES, active) ? active : 'en'
        }
        ctx.effect(
          () =>
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: 'nebis', locale: NS }, () =>
                h(Panel, { t: ctx.locale.bind(NS), store, localeOf }),
              ),
            ),
          'nebis: main panel',
        )
        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                {
                  name: 'sidebar.panellist',
                  id: 'nebis',
                  order: 26,
                  label: () => t('tab.label'),
                  locale: NS,
                },
                (slotProps: SlotProps) => h(Icon, { size: slotProps && typeof slotProps.size === 'number' ? slotProps.size : 16 }),
              ),
            ),
          'nebis: sidebar entry',
        )
      },
    }
