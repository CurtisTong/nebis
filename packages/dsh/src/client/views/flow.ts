import type { ReactElement, ReactNode } from 'react'
import { SMALL_SAMPLE } from '../constants.js'
import { h } from '../host.js'
import { fill, formatters, num, ratioText, reveal, word } from '../store.js'
import type { MemorySummary, OnChain, Outcome, Report, Translator } from '../store.js'
import { Bar, Legend } from './common.js'
import type { Seg } from './common.js'

    export interface SummaryProps {
      report: Report | null
      t: Translator
      mergedHere: boolean
      scope: string
      note?: string | null
      shortcuts?: ReactNode
      running?: boolean | null
    }

    export interface OutcomesProps {
      outcomes: Outcome[]
      t: Translator
      onDismiss: (id: string) => void
    }

    export interface MemoryProps {
      memory: MemorySummary
      t: Translator
    }

    export interface FlowProps {
      report: Report
      t: Translator
      onChain: OnChain
    }

    interface Stage {
      key: string
      label: string
      value: number
      unit: string
      sub: string | null
      segs: Seg[]
      warns: Array<string | null>
      note?: string | null
      names?: string[]
      never?: Set<string>
    }

    /**
     * The first card on the page: the answer, and what the loop needs next.
     *
     * Every number here is one the kernel already computed for `nebis report` —
     * the page does not count anything itself, so the card cannot disagree with
     * the terminal. The steps are the loop's own order — reflect, decide,
     * export, close the batch — and each is shown only while the kernel's state
     * says it is still open: a batch nobody has reflected on (`attempts: 0`),
     * proposals nobody has decided, a batch whose proposals are all decided. A
     * step that names a command names the one the loop actually runs.
     */
    export function Summary(props: SummaryProps) {
      const { report, t, mergedHere, scope, note, shortcuts, running } = props
      if (!report) return shortcuts
      const pending = report.gate?.pending ?? {}
      const total = num(pending.total)
      const oldest = num(pending.oldestDays)
      const batch = report.reflection?.batch ?? null
      const steps: ReactElement[] = []
      // Every command names the store it acts on. A bare `nebis reflect` run
      // somewhere else acts on whichever store that directory resolves to.
      const withScope = (cmd: string) => `${cmd} --scope ${scope}`
      const step = (key: string, cmd: string, params: Record<string, unknown> = {}) => {
        const [before, after] = fill(t(key), { ...params, cmd: '{cmd}' }).split('{cmd}')
        return h('li', { key, className: 'nb-next__step' }, before, h('code', { className: 'nb-next__cmd' }, withScope(cmd)), after)
      }
      if (!shortcuts && batch !== null && num(batch.attempts) === 0) {
        steps.push(step('next.reflect', 'nebis reflect', { n: formatters.count(num(batch.records)) }))
      }
      // Export is the step after a merge, and the page knows about a merge only
      // when it made one itself: nothing in the report says whether the store
      // has been exported since.
      if (!shortcuts && mergedHere === true) steps.push(step('next.export', 'nebis export --write'))
      // 结束复盘会释放批次，已经保存的提案仍可继续审阅。
      if (!running && batch !== null && num(batch.attempts) > 0) {

        const produced = batch.produced
        steps.push(
          typeof produced === 'number' && produced > 0
            ? step('next.close', 'nebis reflect --done', { n: formatters.count(produced) })
            : typeof produced === 'number' && !shortcuts
              ? step('next.closeEmpty', 'nebis reflect --done')
              : step('next.closeUnknown', 'nebis reflect --done'),
        )
      }
      // Proposals whose time cannot be read may or may not belong to the open
      // batch. That is not a step; it is a caveat on the count, and it is said
      // rather than left for the reader to infer from a number that looks exact.
      const unplaced = batch !== null ? num(batch.producedUnknown) : 0
      const next =
        steps.length > 0
          ? h(
              'div',
              { className: 'nb-next' },
              h('span', { className: 'nb-next__label' }, t('next.title')),
              h('ol', { className: 'nb-next__list' }, steps),
              unplaced > 0 ? h('span', { className: 'nb-next__note' }, fill(t('next.unplaced'), { n: formatters.count(unplaced) })) : null,
              note ? h('span', { className: 'nb-next__note' }, note) : null,

            )
          : null
      if (shortcuts) return h('div', { className: 'nb-summary' }, shortcuts, next)
      const title = total === 0 ? t('summary.none') : total === 1 ? t('summary.single') : fill(t('summary.pending'), { n: formatters.count(total) })
      return h(
        'div',
        { className: 'nb-summary' },
        h(
          'div',
          { className: 'nb-summary__line' },
          h('h2', { className: 'nb-summary__title' }, title),
          total > 0 && oldest > 0
            ? h('span', { className: 'nb-summary__meta' }, fill(t('summary.oldest'), { d: oldest, unit: oldest === 1 ? t('unit.day') : t('unit.days') }))
            : null,
        ),
        (pending.outsideWindow ?? 0) > 0 ? h('div', { className: 'nb-note' }, fill(t('flow.outside'), { n: formatters.count(pending.outsideWindow) })) : null,
        next,
      )
    }

    /**
     * What the reader just did, kept where it cannot vanish with the row.
     *
     * A merge is not always the end of the story: the kernel can answer with a
     * warning ("this merge cannot be rolled back") that has to outlive the
     * second and a half until the next report removes the proposal from the
     * table. So the outcome is not drawn under the row at all — it is drawn
     * here, and it stays until it is dismissed.
     */
    export function Outcomes(props: OutcomesProps) {
      const { outcomes, t, onDismiss } = props
      if (!Array.isArray(outcomes) || outcomes.length === 0) return null
      return h(
        'div',
        { className: 'nb-outcomes' },
        outcomes.map((outcome) => {
          const value = outcome.value ?? {}
          const warnings = [value.rollbackWarning, value.shadowWarning].filter(
            (warning) => typeof warning === 'string' && warning !== '',
          )
          const accepted = outcome.kind === 'approve'
          // A write the kernel answered with a refusal did not happen, and is
          // kept as its own kind of outcome: the reader asked for it.
          const failed = outcome.failed === true
          const title = failed
            ? fill(t(accepted ? 'outcome.notMerged' : 'outcome.notRefused'), { id: outcome.id })
            : accepted
              ? fill(t('outcome.merged'), { id: outcome.id, risk: word(t, `risk.${value.risk}`, value.risk ?? '—') })
              : fill(t('outcome.rejected'), { id: outcome.id })
          return h(
            'div',
            {
              key: `${outcome.id}:${outcome.kind}:${failed ? 'failed' : 'done'}`,
              className: failed ? 'nb-outcome nb-outcome--failed' : 'nb-outcome',
              role: 'status',
              tabIndex: -1,
              ref: outcome.focus === true ? reveal : null,
            },
            h('span', { className: 'nb-check', 'aria-hidden': 'true' }, failed ? '!' : '✓'),
            h(
              'div',
              { className: 'nb-outcome__body' },
              h('div', { className: 'nb-outcome__title' }, title),
              failed
                ? h('div', { className: 'nb-outcome__warn' }, formatters.text(outcome.error, 300))
                : !accepted && outcome.reason
                  ? h('div', { className: 'nb-outcome__reason' }, fill(t('outcome.reason'), { reason: outcome.reason }))
                  : null,
              warnings.map((warning, index) => h('div', { key: index, className: 'nb-outcome__warn' }, warning)),
            ),
            h('button', { type: 'button', className: 'nb-btn', onClick: () => onDismiss(outcome.id) }, t('outcome.dismiss')),
          )
        }),
      )
    }

    /**
     * What the loop is holding: memory claims by where they are in their life.
     *
     * `expired` and `retired` are two different things and the page keeps them
     * apart. An expired claim passed its own date and nobody retired it — it is
     * still merged, and no longer read. A retired one is a person having
     * stopped it. The kernel counts them separately; a page that added them
     * back together would hide the first, which is the one that needs a
     * decision.
     */
    export function Memory(props: MemoryProps) {
      const { memory, t } = props
      const active = num(memory.active)
      const states = ([
        ['scheduled', num(memory.scheduled)],
        ['expired', num(memory.expired)],
        ['retired', num(memory.retired)],
        ['rolled_back', num(memory.rolled_back)],
        ['superseded', num(memory.superseded)],
        ['proposed', num(memory.proposed)],
      ] as Array<[string, number]>).filter(([, count]) => count > 0)
      if (active === 0 && states.length === 0) return null
      const expired = num(memory.expired)
      const retired = num(memory.retired)
      return h(
        'div',
        { className: 'nb-memory' },
        h('span', { className: 'nb-memory__label' }, t('memory.title')),
        h('span', { className: 'nb-memory__value' }, fill(t('memory.active'), { n: formatters.count(active) })),
        states.map(([state, count]) =>
          h(
            'span',
            { key: state, className: `nb-memory__state nb-memory__state--${state}` },
            fill(t(`memory.${state}`), { n: formatters.count(count) }),
          ),
        ),
        expired > 0 || retired > 0 ? h('div', { className: 'nb-memory__note' }, t('memory.note')) : null,
      )
    }

    /**
     * The loop, as four stages that each show their own split.
     *
     * The stages do not share a unit — turns, batches, proposals, skills — so
     * this is a chain and not a funnel: nothing narrows, and no bar compares two
     * stages to each other. A bar only ever splits one stage's own total, and
     * the legend under it names every part with the kernel's own count, so a
     * reader can add them up. What a stage lost — turns the hook dropped, a
     * batch file that would not parse, a merge that needed `--force` — is
     * printed on the stage it happened to, because that is where the question
     * "is this stage healthy?" is asked.
     */
    export function Flow(props: FlowProps) {
      const { report, t, onChain } = props
      const capture = report.capture ?? {}
      const reflection = report.reflection ?? {}
      const gate = report.gate ?? {}
      const consumption = report.consumption ?? {}
      const coverage = report.coverage ?? {}
      const merged = gate.merged ?? {}
      const rejected = gate.rejected ?? {}
      const rolled = gate.rolledBack ?? {}
      const pending = gate.pending ?? {}
      const skills = consumption.skills ?? {}
      const batches = reflection.batches ?? {}
      const dropped = capture.dropped ?? {}

      const records = num(capture.records)
      const learnable = num(capture.learnable)
      const malformed = num(capture.malformed)
      const droppedTotal = num(dropped.total)
      const closed = num(batches.closed)
      const productive = num(batches.productive)
      const empty = num(batches.empty)
      const undecided = num(batches.undecided)
      const unreadable = num(batches.unreadable)
      const filed = num(gate.filed)
      const mergedTotal = num(merged.total)
      const forced = num(merged.forced)
      const autoMerged = num(merged.autoMerged)
      const rejectedTotal = num(rejected.total)
      const rolledTotal = num(rolled.total)
      const pendingTotal = num(pending.total)
      const skillTotal = num(skills.total)
      const read = num(skills.read)
      const neverRead = Array.isArray(skills.neverRead)
        ? skills.neverRead.filter((name): name is string => typeof name === 'string' && name !== '')
        : []

      const decided = mergedTotal + rejectedTotal + rolledTotal
      const share = (part: number, whole: number) => (whole > 0 ? part / whole : 0)
      const count = formatters.count
      const rate = (key: string, ratio: unknown, total: number) => {
        const text = ratioText(ratio, total)
        return text === '' ? null : fill(t(key), { rate: text })
      }
      const droppedReasons = Object.entries(dropped.byReason ?? {})
        .sort((a, b) => num(b[1]) - num(a[1]) || String(a[0]).localeCompare(String(b[0])))
        .map(([reason, n]) => `${reason} ×${count(num(n))}`)
        .join(', ')
      // Every skill the store holds, in the kernel's order. A count of skills
      // nobody opened is a budget question, and a budget question needs names —
      // and a name is a chain: which body is live, what wrote it, who read it.
      const skillNames = (Array.isArray(skills.names) ? skills.names : []).filter((name): name is string => typeof name === 'string' && name !== '')
      const neverSet = new Set(neverRead)
      const mergedRate = rate('rate.merged', merged.acceptRate, decided)

      const stages: Stage[] = [
        {
          key: 'capture',
          label: t('stage.capture'),
          value: records,
          unit: t('unit.turns'),
          sub: rate('rate.learnable', capture.learnableRate, records),
          segs: [
            { frac: share(learnable, records), tone: 'keep', label: fill(t('line.learnable'), { n: count(learnable) }) },
            {
              frac: share(records - learnable - malformed, records),
              tone: 'loss',
              label: fill(t('line.notLearnable'), { n: count(records - learnable - malformed) }),
            },
            // A record the kernel could not read is a loss, and a loss of zero
            // is not a fact anybody came to look for.
            {
              frac: share(malformed, records),
              tone: 'warn',
              label: malformed > 0 ? fill(t('line.unreadable'), { n: count(malformed) }) : null,
            },
          ],
          warns: [droppedTotal > 0 ? fill(t('warn.dropped'), { n: count(droppedTotal), reasons: droppedReasons || '—' }) : null],
        },
        {
          key: 'reflection',
          label: t('stage.reflection'),
          value: closed,
          unit: t('unit.batches'),
          sub:
            productive >= SMALL_SAMPLE && typeof reflection.proposalsPerBatch === 'number'
              ? fill(t('rate.perBatch'), { n: reflection.proposalsPerBatch.toFixed(1) })
              : null,
          segs: [
            { frac: share(productive, closed), tone: 'keep', label: fill(t('line.productive'), { n: count(productive) }) },
            { frac: share(empty, closed), tone: 'loss', label: fill(t('line.empty'), { n: count(empty) }) },
          ],
          warns: [
            undecided > 0 ? fill(t('warn.undecided'), { n: count(undecided) }) : null,
            unreadable > 0 ? fill(t('warn.unreadable'), { n: count(unreadable) }) : null,
          ],
        },
        {
          key: 'gate',
          label: t('stage.gate'),
          value: filed,
          unit: t('unit.proposals'),
          sub: mergedRate,
          segs: [
            { frac: share(mergedTotal, decided), tone: 'keep', label: fill(t('line.merged'), { n: count(mergedTotal) }) },
            { frac: share(rolledTotal, decided), tone: 'warn', label: fill(t('line.rolled'), { n: count(rolledTotal) }) },
            { frac: share(rejectedTotal, decided), tone: 'danger', label: fill(t('line.rejected'), { n: count(rejectedTotal) }) },
          ],
          // What the rate is a rate of — but only where there is a rate to explain.
          note: mergedRate === null ? null : t('legend.decided'),
          // A merge recorded as forced is either a person overriding a rule
          // or the store's own auto-merge, which the kernel records in the same
          // shape. Both are counted by the kernel; neither is the other.
          warns: [
            forced > 0 ? fill(t('warn.forced'), { n: count(forced) }) : null,
            autoMerged > 0 ? fill(t('warn.autoMerged'), { n: count(autoMerged) }) : null,
          ],
        },
        {
          key: 'consumption',
          label: t('stage.consumption'),
          value: skillTotal,
          unit: t('unit.skills'),
          sub: rate('rate.read', skills.readRate, skillTotal),
          segs: [
            { frac: share(read, skillTotal), tone: 'keep', label: fill(t('line.read'), { n: count(read) }) },
            { frac: share(neverRead.length, skillTotal), tone: 'loss', label: fill(t('line.never'), { n: count(neverRead.length) }) },
          ],
          names: skillNames,
          never: neverSet,
          warns: [],
        },
      ]

      // A window that retention has already pruned is not an empty window. The
      // caveat belongs beside the numbers it qualifies, not behind a fold.
      const pruned = num(report.history?.days) > 0
      const caveats: string[] = []
      if (coverage.queue?.complete === false) caveats.push(fill(t('coverage.queue'), { d: formatters.day(coverage.queue.firstDay) }))
      if (coverage.batches?.complete === false) caveats.push(fill(t('coverage.batches'), { d: formatters.day(coverage.batches.first) }))
      if (coverage.usage?.complete === false) caveats.push(fill(t('coverage.usage'), { d: formatters.day(coverage.usage.first) }))
      // No queue day file at all is a third state, and the kernel keeps it
      // apart from a truncated window: either earlier days were pruned, or
      // nothing was ever recorded. The sentence must not claim the second for
      // a store that is the first.
      if (coverage.queue?.complete === null) caveats.push(pruned ? t('coverage.pruned') : t('coverage.noQueue'))

      // A store that holds nothing at all has no chain to draw: four cards of
      // zeros would be a shape with nothing in it. One sentence says what state
      // the loop is in and what to check — and only when every stage is empty
      // and the kernel says there is no queue, so a store whose queue is gone
      // but whose proposals remain still shows them.
      const memory = consumption.memory ?? {}
      const holdsNothing =
        coverage.queue?.complete === null &&
        !pruned &&
        records === 0 &&
        closed === 0 &&
        filed === 0 &&
        skillTotal === 0 &&
        pendingTotal === 0 &&
        num(memory.active) === 0 &&
        num(memory.scheduled) === 0 &&
        num(memory.expired) === 0 &&
        num(memory.retired) === 0 &&
        num(memory.rolled_back) === 0 &&
        num(memory.superseded) === 0 &&
        num(memory.proposed) === 0
      if (holdsNothing) {
        return h(
          'div',
          { className: 'nb-empty' },
          h('span', { className: 'nb-check', 'aria-hidden': 'true' }, '·'),
          h('span', null, t('flow.nothing')),
        )
      }

      return h(
        'div',
        null,
        h(
          'div',
          { className: 'nb-flow' },
          stages.map((stage) =>
            h(
              'div',
              { key: stage.key, className: 'nb-stage' },
              h('p', { className: 'nb-stage__label' }, stage.label),
              h(
                'div',
                { className: 'nb-stage__value' },
                count(stage.value),
                h('span', { className: 'nb-stage__unit' }, stage.unit),
              ),
              stage.sub ? h('div', { className: 'nb-stage__sub' }, stage.sub) : null,
              h(Bar, { segs: stage.segs }),
              h(Legend, { segs: stage.segs, note: stage.note ?? null }),
              stage.warns.filter(Boolean).map((line, warnIndex) => h('div', { key: warnIndex, className: 'nb-stage__warn' }, line)),
              stage.names && stage.names.length > 0 && typeof onChain === 'function'
                ? h(
                    'div',
                    { className: 'nb-stage__skills' },
                    stage.names.slice(0, 8).map((name) =>
                      h(
                        'button',
                        {
                          key: name,
                          type: 'button',
                          className: `nb-btn nb-btn--chip${stage.never?.has(name) ? ' nb-skill--never' : ''}`,
                          title: stage.never?.has(name) ? t('skill.never') : undefined,
                          onClick: (event) => onChain(name, event?.currentTarget ?? null),
                        },
                        name,
                      ),
                    ),
                    stage.names.length > 8
                      ? h('span', { className: 'nb-note nb-note--quiet' }, fill(t('flow.more'), { n: stage.names.length - 8 }))
                      : null,
                  )
                : null,
            ),
          ),
        ),
        h(Memory, { memory: consumption.memory ?? {}, t }),
        h('p', { className: 'nb-legend__note' }, t('legend.note')),
        caveats.length > 0
          ? h(
              'p',
              { className: 'nb-legend__note' },
              coverage.queue?.complete === null ? caveats.join(' · ') : `${t('coverage.lower')} · ${caveats.join(' · ')}`,
            )
          : null,
      )
    }
