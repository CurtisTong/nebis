import type { ReactNode } from 'react'
import { MAX_REASON } from '../constants.js'
import { React, h } from '../host.js'
import { fill, formatters, word } from '../store.js'
import type { Assistant, CheckState, CorrectionDecision, CorrectionRule, CorrectionTask, ExportChange, GovernanceDecision, GovernanceItem, HistoryEntry, PanelState, Receipt, ShortcutControls, ShortcutState, ShortcutValue, TodayValue, Translator } from '../store.js'
import { Drawer } from './chains.js'
import { shortcutButton } from './proposals.js'

    export interface TurnReceiptProps {
      receipt?: Receipt | null
      t: Translator
      controls: ShortcutControls
      writing?: boolean
      version?: TodayValue | null
    }

    export interface ReceiptHistoryProps {
      receipt?: Receipt | null
      t: Translator
    }

    export interface ModeSettingsProps {
      assistant: Assistant
      panel: ShortcutState
      controls: ShortcutControls
      t: Translator
      scopeLabel: string
      handoff: ReactNode
    }

    export interface ExportPreviewProps {
      t: Translator
      value: ShortcutValue
      controls: ShortcutControls
      scopeLabel: string
    }

    export interface TaskInfoProps {
      t: Translator
      task: CorrectionTask
    }

    export interface CorrectionReviewProps {
      t: Translator
      panel: ShortcutState
      controls: ShortcutControls
      assistant: Assistant
    }

    export interface GovernanceProps {
      t: Translator
      panel: ShortcutState
      controls: ShortcutControls
    }

    export interface KnowledgeImpactProps {
      t: Translator
      panel: ShortcutState
      controls: ShortcutControls
    }

    export interface ShortcutPanelProps {
      state: PanelState
      controls: ShortcutControls
      t: Translator
      scopeLabel: string
      history: HistoryEntry[]
    }

    export function TurnReceipt({ receipt, t, controls, writing, version }: TurnReceiptProps) {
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

    export function ReceiptHistory({ receipt, t }: ReceiptHistoryProps) {
      if (!receipt) return null
      const { first, skipped, missing } = receipt
      return h('div', { className: 'nb-note' },
        h('div', null, t('receipt.first'), ' · ', first ? word(t, `receipt.${first.status}`, t('receipt.unknown')) : t('receipt.none'),
          first?.receivedAt ? h('time', { dateTime: first.receivedAt }, ' · ', first.receivedAt) : null,
          first?.status === 'failed' ? ` · ${word(t, `receipt.${first.reason}`, '')}` : null),
        fill(t('receipt.counts'), { skipped: formatters.count(skipped), missing: missing == null ? t('receipt.noCount') : formatters.count(missing) }))
    }

    export function ModeSettings({ assistant, panel, controls, t, scopeLabel, handoff }: ModeSettingsProps) {
      const { show, run, edit } = controls
      const { mode, available } = assistant
      const dailyLimit = Number(panel.dailyLimit ?? assistant.dailyLimit ?? 3)
      const failureLimit = Number(panel.failureLimit ?? assistant.failureLimit ?? 2)
      const valid = Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 20 &&
        Number.isInteger(failureLimit) && failureLimit >= 1 && failureLimit <= 5
      const setMode = (next: string) => {
        if (next !== 'auto') return run('settings', { mode: next })
        if (!available || !valid) return
        const limits = { dailyLimit, failureLimit, settingsRevision: assistant.settingsRevision }
        if (mode === 'auto') return run('settings', { ...limits, limitsOnly: true })
        if (panel.view === 'confirm') return run('settings', { ...limits, mode: 'auto', confirmed: true })
      }
      const field = (key: 'dailyLimit' | 'failureLimit', label: string, value: number, max: number) => h('label', null, t(label), h('input', {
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

    export function ExportPreview({ t, value, controls, scopeLabel }: ExportPreviewProps) {
      const { changes = [], conflicts = [], memory, token } = value
      const ready = value.tool === 'deepseek-harness' && changes.length > 0 && !conflicts.length && typeof token === 'string' && token !== ''
      const list = (items: ExportChange[]) => h('ul', { className: 'nb-quick__list' }, items.map((item, index) =>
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

    export function TaskInfo({ t, task }: TaskInfoProps) {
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

    export function CorrectionReview({ t, panel, controls, assistant }: CorrectionReviewProps) {
      const { view, selected, draft = {}, context = '', checks = {} } = panel
      const value = panel.value ?? {}
      const { edit, run, show } = controls
      const back = shortcutButton(t('corr.back'), () => show('corrections'))
      const preview = (decision: Record<string, unknown>) => run('correctionPreview', { decision })
      const button = (key: string, fn: () => unknown, disabled: boolean = false) => shortcutButton(t(`corr.${key}`), fn, { disabled })
      if (view === 'correctionConfirm') return h(React.Fragment, null,
        h('div', { role: 'status' }, value.proposalId, ' ', value.next || t('corr.saved')), back)
      if (view === 'correctionPreview') {
        const row = value.decision as CorrectionDecision
        return h(React.Fragment, null, h('strong', null, t(`corr.${row.action}`)),
          h('code', null, row.taskId || row.id), row.solution && t(`corr.${row.solution}`),
          row.action === 'check' ? h('div', null, (['applicable', 'repeated', 'adopted'] as const).map((key) =>
            h('div', { key }, t(`corr.${key}`), ' · ', t(`corr.${row[key]}`)))) : null,
          h('div', null, row.object), h('div', null, row.constraint), h('div', null, row.text),
          value.claim && h('div', { className: 'nb-note' }, value.claim), value.next && h('div', null, value.next),
          h('div', { className: 'nb-quick__row' }, button('confirm', () => run('correctionConfirm', { token: value.token })), back))
      }
      const input = (key: 'object' | 'constraint' | 'text', maxLength: number) => h('label', { key }, t(`corr.${key}`), h('input', {
        className: 'nb-lookup__input', value: draft[key] ?? '', maxLength,
        onChange: (e) => edit({ draft: { ...draft, [key]: e.target.value }, sameScope: false }),
      }))
      const textLimit = ['memory', 'rule'].includes(draft.solution ?? '') ? 300 : 500
      const tooLong = (draft.text?.length ?? 0) > textLimit
      const candidates = value.candidates ?? []
      const rules = value.rules ?? []
      const candidate = candidates.find((item) => item.id === selected) ?? candidates[0]
      const form = candidate && h(React.Fragment, null,
        h('strong', null, t(`corr.${candidate.kind}`)),
        h('div', null, value.taskProject || value.project, ' · ', candidate.tool, ' · ', candidate.source),
        h('ul', { className: 'nb-quick__list' }, candidate.evidence.map((item) => h('li', { key: item.session },
          formatters.time(item.at), ' · ', item.taskId || item.session, ' · ', h('code', null, item.fingerprint)))),
        h('p', { className: 'nb-note' }, t('corr.caution')),
        assistant.available ? h('details', null, h('summary', null, t('corr.suggest')),
          h('label', null, t('corr.context'), h('textarea', { value: context, maxLength: 1000, className: 'nb-lookup__input',
            onChange: (e) => edit({ context: (e.target as HTMLTextAreaElement).value }) })),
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
        candidates.length > 1 ? h('details', null, h('summary', null, t('corr.more')),
          candidates.filter((item) => item !== candidate).map((item) => shortcutButton(`${item.tool} · ${item.fingerprints.join(' / ')}`,
            () => edit({ selected: item.id, draft: {}, sameScope: false, context: '' }), { key: item.id }))) : null)
      function taskReview(rule: CorrectionRule, task: CorrectionTask) {
        const key = `${rule.id}-${task.taskId}`
        const check: CheckState = checks[key] ?? { applicable: task.applicable, repeated: task.repeated, adopted: task.adopted }
        const choose = (field: 'applicable' | 'repeated' | 'adopted') => h('label', { key: field }, t(`corr.${field}`), h('select', {
          value: String(check[field]), onChange: (e) => edit({ checks: { ...checks,
            [key]: { ...check, [field]: (e.target as HTMLSelectElement).value === 'null' ? null : (e.target as HTMLSelectElement).value === 'true' } } }),
        }, [null, true, false].map((v) => h('option', { key: String(v), value: String(v) }, t(`corr.${v}`)))))
        return h('details', { key }, h('summary', null, formatters.time(task.startedAt), ' · ', task.taskId),
          h('div', null, (['matched', 'provided', 'adopted', 'accepted'] as const).map((k) => h('div', { key: k },
            t(`corr.${k}`), ' · ', t(`corr.${task[k] ?? null}`)))),
          h('div', { className: 'nb-note' }, task.reason, task.fingerprintHit ? t('corr.hit') : '',
            task.suspectedMerge ? t('corr.merge') : '', task.suspectedMiss ? t('corr.miss') : ''),
          h('div', { className: 'nb-quick__row' }, (['applicable', 'repeated', 'adopted'] as const).map(choose),
            button('check', () => preview({ action: 'check', id: rule.id, taskId: task.taskId, applicable: check.applicable,
              repeated: check.applicable ? check.repeated : null, adopted: check.applicable ? check.adopted : null }), check.applicable == null)))
      }
      return h(React.Fragment, null, value.warnings?.length ? t('quick.incomplete') : null,
        form || t('corr.empty'), rules.map((rule) => {
          const { tasks, summary } = rule.followup
          return h('details', { key: rule.id }, h('summary', null, rule.object, ' · ', t(`corr.${rule.solution}`)),
            h('p', null, rule.constraint, ' · ', rule.text), h('div', null, rule.knowledgeId ?? rule.next),
            h('div', null, fill(t('corr.summary'), summary)), tasks.map((task) => taskReview(rule, task)))
        }))
    }

    export function Governance({ t, panel, controls }: GovernanceProps) {
      const { view, change } = panel
      const value = panel.value ?? {}
      const reason = panel.reason ?? ''
      const revisionText = panel.revisionText
      const { run, show, edit } = controls
      const back = shortcutButton(t('gov.back'), () => show('knowledge'))
      const actions = (row: GovernanceDecision) => h('div', null, t(`gov.${row.action}`), ' · ', row.ids.join(' + '))
      if (view === 'governConfirm') return h(React.Fragment, null, h('strong', { role: 'status' },
        value.proposalId || t('gov.saved')), actions(value as GovernanceDecision), h('p', null, value.next ?? t('gov.refresh')), back)
      if (view === 'governPreview') {
        const decision = value.decision as GovernanceDecision
        return h(React.Fragment, null, actions(decision),
          h('p', null, decision.reason), decision.text && h('pre', { className: 'nb-code' }, decision.text),
          value.risk === 'high' && h('div', { role: 'alert' }, t('gov.high')),
          value.restored?.map((row) => h('div', { key: row.id }, row.id, h('pre', { className: 'nb-code' }, row.text))),
          h('div', { className: 'nb-note' }, value.next ?? t('gov.confirmNote')),
          h('div', { className: 'nb-quick__row' }, value.token && shortcutButton(t('gov.confirm'), () => run('governConfirm', { token: value.token })), back))
      }
      const inspect = (ids: string[]) => run('governInspect', { ids })
      const prepare = (action: string, ids: string[], text: string | undefined = undefined) => edit({ change: { action, ids }, revisionText: text, reason: '' })
      if (change) {
        const writing = ['revise', 'merge'].includes(change.action)
        const text = revisionText ?? ''
        return h(React.Fragment, null, actions(change),
          writing && h('label', null, t('gov.body'), h('textarea', { className: 'nb-lookup__input', rows: 6, value: text,
            onChange: (e) => edit({ revisionText: (e.target as HTMLTextAreaElement).value }) })),
          h('label', null, t('gov.reason'), h('input', { className: 'nb-lookup__input', value: reason, maxLength: 300,
            onChange: (e) => edit({ reason: e.target.value }) })),
          h('div', { className: 'nb-quick__row' }, shortcutButton(t('gov.preview'), () => run('governPreview', {
            decision: { ...change, reason: reason.trim(), ...(writing ? { text } : {}) },
          }), { disabled: !reason.trim() || (writing && !text.trim()) }),
          shortcutButton(t('act.cancel'), () => edit({ change: null, reason: '', revisionText: null }))))
      }
      if (view === 'governInspect') {
        const sources = value.sources ?? []
        const merge = sources.length === 2 && sources[0].id.split(':')[0] === sources[1].id.split(':')[0]
        return h(React.Fragment, null, h('div', { className: 'nb-note' }, t('gov.source')),
          sources.map(({ id, text }) => h('div', { key: id }, h('strong', null, id), h('pre', { className: 'nb-code' }, text),
            h('div', { className: 'nb-quick__row' }, ['revise', 'demote', 'pause', ...(id.startsWith('memory:') ? ['archive'] : [])].map((action) =>
              shortcutButton(t(`gov.${action}`), () => prepare(action, [id], text), { key: action }))))),
          h('div', { className: 'nb-quick__row' }, merge && shortcutButton(t('gov.merge'), () => prepare('merge', sources.map((s) => s.id), sources[0].text)), back))
      }
      const { items = [], policies = [], history = [] } = value.governance ?? {}
      const row = (item: GovernanceItem, index: number) => h('div', { key: index, className: 'nb-quick__line' },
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

    export function KnowledgeImpact({ t, panel, controls }: KnowledgeImpactProps) {
      const { query = '', filter = 'all' } = panel
      const value = panel.value ?? {}
      const search = query.trim().toLowerCase()
      const versions = value.versions ?? []
      const items = versions.filter((v) => {
        if (filter === 'attention' && ['collect-more-data', 'keep-monitoring'].includes(v.action ?? '')) return false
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
          const values = Object.fromEntries(Object.entries(item).map(([key, value]): [string, string] => [key, formatters.count(value)]))
          values.acceptanceRatio = (item.known ?? 0) > 0 ? `${values.accepted}/${values.known}` : '—'
          values.recurrenceRatio = (item.followed ?? 0) > 0 ? `${values.recurring}/${values.followed}` : '—'
          const line = (name: string) => h('div', null, fill(t(`impact.${name}`), values))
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

    export function eventText(t: Translator, entry: HistoryEntry) {
      const result = entry.kind === 'reflection' ? word(t, `reflection.${entry.outcome}`, '—') : entry.count
      return [formatters.time(entry.at), word(t, `event.${entry.kind}`, entry.kind), result].filter((v) => v != null).join(' · ')
    }

    export function ShortcutPanel({ state, controls, t, scopeLabel, history }: ShortcutPanelProps) {
      const { shortcut: panel, today, report } = state
      if (!panel) return null
      const meta = state.meta!
      const assistant = meta.assistant!
      const { view, value, busy } = panel
      const { show, run, edit, close } = controls
      const modePanel = ['mode', 'confirm'].includes(view)
      const handoff = h('div', { className: 'nb-note' }, t('mode.unavailable'),
        h('code', { className: 'nb-code' }, `nebis reflect --scope ${assistant.scope}`),
        assistant.scope === 'project' ? fill(t('next.inProject'), { label: report?.project?.label || t('next.projectDir') }) : null)
      const warnings = (lines?: string[] | null) => lines?.length ? h('div', { className: 'nb-approve__warnings' },
        lines.map((line, i) => h('div', { key: i }, line))) : null
      // 插件和 CLI 混装时按旧能力静默降级，容易被误读成“没有数据”，因此直接点名两版。
      const versionNote = (value: ShortcutValue | null | undefined) => value?.versionMismatch
        ? h('div', { className: 'nb-approve__warnings' },
          fill(t('quick.versionMismatch'), { plugin: value.pluginVersion, cli: value.kernelVersion }))
        : null
      const link = (key: string) => shortcutButton(t(`quick.${key}`), () => show(key), { disabled: !!busy })
      const title = modePanel ? t('mode.title') : t(`quick.${view === 'rollback' ? 'undo' : view === 'apply' ? 'preview' : view}`)
      let content: ReactNode = null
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
          h('div', { className: 'nb-quick__line', role: 'status' }, h('span', null, t('quick.undone')), h('code', null, value!.id)),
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
        content = h('div', { role: 'status' }, fill(t('quick.applied'), { n: value!.applied }))
      }
      const error = panel.errorKey ? t(panel.errorKey) : panel.error
      const inline = ['search', 'knowledge', 'history', 'governInspect', 'governPreview', 'governConfirm', 'corrections', 'correctionPreview', 'correctionConfirm'].includes(view)
      if (view === 'source') return null
      const wrapper = inline ? 'div' : Drawer
      const wrapperProps = inline
        ? { key: view, className: `nb-tool nb-tool--${view}`, id: 'nb-shortcut' }
        : { key: view, id: 'nb-shortcut', className: 'nb-quick__panel nb-approve', onClose: close }
      return h(wrapper as 'div', wrapperProps,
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
