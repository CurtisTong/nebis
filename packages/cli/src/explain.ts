/**
 * `nebis explain`: one refusal, in the words a person can act on.
 *
 * `report` groups refusals by code and prints the sentence beside each one; the
 * panel shows the same. What neither answers is the follow-up a reader always has
 * — "so what do I do about *this* one" — pointing at one code or one proposal.
 *
 * The vocabulary lives in `refusal.mjs` and is the only place a meaning exists.
 * This command renders it; it does not re-describe any code, because a second
 * description would drift from the one the gate produces.
 *
 * Two refs, because there are two questions:
 *   <code>           what does this refusal mean, and how often did it happen
 *   <proposal-id>    why is this proposal not moving, and what would it take
 */

import { VERSION, die, out, resolveContext } from './cli-core.js'
import { listProposals } from './store.js'
import { buildTrace } from './trace.js'
import { adviceFor, categoryLabel, categoryOf, REFUSAL_CATEGORIES } from './refusal.js'
import { DEFAULT_LOCALE, resolveLocale } from './locale.js'
import { exists, nowIso } from './util.js'
import { assertDays } from './days.js'
import { layout } from './store.js'
import type { CliFlags } from './types.js'
import type { ResolvedConfig } from './scope.js'

export const EXPLAIN_FORMAT = 'nebis.explain'
export const EXPLAIN_FORMAT_VERSION = 1

interface ExplainTraceProposal {
  id: string | null
  scope: string | null
  action: string | null
  target: string | null
  claim: string
  risk: string | null
  status: string | null
}

interface ExplainTraceRefusal {
  code: string
  category: string
  tone: string
  advice: string | null
}

interface ExplainTrace {
  found: boolean
  storeScope: string
  bucket?: string
  refusal?: ExplainTraceRefusal | null
  proposal?: ExplainTraceProposal | null
  gaps?: string[]
  warnings?: string[]
}

interface VetoLike {
  code: string
  category?: string
  tone?: string
  type?: string
  settles?: boolean
  detail?: unknown
}

interface ExplainProposalOptions {
  cwd: string
  home: string
  config: ResolvedConfig
  trace: ExplainTrace
  locale?: string
}

interface ExplainResult {
  code: string | null
  category: string | null
  tone: string | null
  advice: string | null
  count: null
  verdict: string | null
  veto: VetoLike | null
  error?: string
}

interface ExplainReportRow {
  code: string
  count?: number
  lastAt?: unknown
  example?: unknown
}

interface ExplainReport {
  gate: { rejected: { byCode?: ExplainReportRow[] } }
  days: number
  warnings: string[]
}

interface CodePayload {
  kind: 'code'
  ref: string
  storeScope: string
  locale: string
  code: string
  category: string
  tone: string
  label: string
  advice: string | null
  count: number
  lastAt: unknown
  example: unknown
  days: number
  proposal: null
  veto: null
  verdict: null
  error: null
  gaps: string[]
  warnings: string[]
}

interface ProposalPayload {
  kind: 'proposal'
  ref: string
  storeScope: string
  locale: string
  code: string | null
  category: string | null
  tone: string | null
  label: string | null
  advice: string | null
  count: null
  lastAt: null
  example: null
  days: null
  proposal: {
    id: string
    bucket: string | null
    scope: string | null
    action: string | null
    target: string | null
    claim: string | null
    risk: string | null
    status: string | null
  }
  veto: VetoLike | null
  verdict: string | null
  error: string | null
  gaps: string[]
  warnings: string[]
}

type ExplainPayload = CodePayload | ProposalPayload

/**
 * A code this kernel knows, or null.
 *
 * The table is the authority in both directions: a code it can name a category
 * for, or write advice for, is one worth answering; anything else is a typo and
 * gets the usage error. Listing the exceptions by hand was a second table that
 * would have gone stale the moment a code was added.
 */
export function knownCode(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null
  if (adviceFor(value) !== null) return value
  return categoryOf(value) === 'unknown' ? null : value
}

/**
 * Why a pending proposal is not moving, in one document.
 *
 * The two refusals that hold a merge back are the risk table and the replay gate,
 * and `vetoOfProposal` asks `judgeProposal` — the function `proposal accept` itself
 * calls — so this answer cannot be a third opinion.
 */
export async function explainProposal(scope: string, id: string, { cwd, home, config, trace, locale = DEFAULT_LOCALE }: ExplainProposalOptions): Promise<ExplainResult> {
  const isPending = trace?.found === true && trace.bucket === 'pending'
  // The proposal may live in the other store: `trace` already resolved which one
  // (`trace.storeScope`). Re-querying the caller's scope found nothing there and
  // answered `pending` with no verdict, while `accept --scope user` refused it.
  const storeScope = trace?.storeScope ?? scope
  // The *stored* proposal, not the trace's summary of it: hydration needs
  // `replay.runId`, the fences need `baseHash`, and the budget needs `patch`. A
  // reconstruction looked identical and answered differently — it reported
  // `replay-run-missing` for a proposal whose run was right there, because the
  // field the gate reads had been dropped on the way through `trace`.
  const pending = isPending ? listProposals(storeScope, 'pending', { cwd }).find((row) => row?.id === id) ?? null : null
  if (pending === null) {
    // Not pending: the answer is what already happened, not what would happen.
    return {
      code: trace?.refusal?.code ?? null,
      category: trace?.refusal?.category ?? null,
      tone: trace?.refusal?.tone ?? null,
      advice: trace?.refusal?.advice ?? null,
      count: null,
      verdict: trace?.bucket ?? null,
      veto: null,
    }
  }
  let veto: VetoLike | null
  try {
    const { vetoOfProposal } = await import('./report.js')
    veto = vetoOfProposal(storeScope, pending, { cwd, config } as Parameters<typeof vetoOfProposal>[2])
  } catch (err) {
    // The report catches the same throw and records `not-evaluated`; `explain` is
    // where a person goes to find out *why*, so dying with a stack hint here is
    // the one answer it cannot give. This is still an answer: the kernel cannot
    // judge this proposal, and the message says what blocks the judgement.
    return {
      code: 'not-evaluated',
      category: 'unknown',
      tone: 'unknown',
      advice: null,
      count: null,
      verdict: 'not-evaluated',
      veto: null,
      error: String((err as { message?: unknown } | null | undefined)?.message ?? err).replace(/\s+/g, ' ').trim(),
    }
  }
  return {
    code: veto?.code ?? null,
    category: veto?.category ?? null,
    tone: veto?.tone ?? null,
    advice: veto === null ? null : adviceFor(veto.code, { locale }),
    count: null,
    verdict: veto === null ? 'would-pass' : 'refused',
    veto,
  }
}

export async function cmdExplain(flags: CliFlags, args: string[], cwd: string): Promise<void> {
  const ref = args[0]
  if (typeof ref !== 'string' || ref === '') {
    die('explain needs a refusal code (e.g. below-noise-floor) or a proposal id', 2)
  }
  const { scope, root, config, home } = resolveContext({ flags, cwd })
  if (!exists(root)) die(`no ${scope} store at ${root} — run nebis init first`, 2)
  assertDays(flags.days, 'explain')
  const locale = resolveLocale(flags.locale)

  const code = knownCode(ref)
  const warnings: string[] = []
  let payload: ExplainPayload
  if (code !== null) {
    // A code: what it means, and every time it happened in the window. The count
    // comes from the report rather than from a second scan, so "22 refusals" here
    // is the same 22 the funnel printed.
    const { buildReport } = await import('./report.js')
    const report: ExplainReport = buildReport(scope, { cwd, home, days: flags.days, config, locale } as Parameters<typeof buildReport>[1])
    const row = (report.gate.rejected.byCode ?? []).find((entry) => entry.code === code) ?? null
    // The category is the table's answer, not the report row's: a code that has
    // not fired in this window has no row, and defaulting it to `unknown` would
    // answer "no stable name" for a code with a perfectly stable one.
    const category = categoryOf(code)
    payload = {
      kind: 'code',
      ref: code,
      storeScope: scope,
      locale,
      code,
      category,
      tone: REFUSAL_CATEGORIES[category]?.tone ?? 'unknown',
      label: categoryLabel(category, { locale }),
      advice: adviceFor(code, { locale }),
      count: row?.count ?? 0,
      lastAt: row?.lastAt ?? null,
      example: row?.example ?? null,
      days: report.days,
      proposal: null,
      veto: null,
      verdict: null,
      error: null,
      gaps: [],
      warnings: [...new Set(warnings.concat(report.warnings.map((line) => String(line))))],
    }
  } else {
    const trace: ExplainTrace = buildTrace(scope, ref, { cwd, home, config, locale } as Parameters<typeof buildTrace>[2])
    if (!trace.found) {
      die(
        `no refusal code and no proposal named ${ref}; try a code from \`nebis report\` ` +
          '(e.g. below-noise-floor) or a proposal id',
        2,
      )
    }
    const explained = await explainProposal(scope, ref, { cwd, home, config, trace, locale })
    if (explained.error) {
      trace.gaps = [explained.error, ...(trace.gaps ?? [])]
    }
    payload = {
      kind: 'proposal',
      ref,
      storeScope: trace.storeScope,
      locale,
      code: explained.code,
      category: explained.category,
      tone: explained.tone,
      label: explained.category === null ? null : categoryLabel(explained.category, { locale }),
      advice: explained.advice,
      count: null,
      lastAt: null,
      example: null,
      days: null,
      proposal: {
        id: trace.proposal?.id ?? ref,
        bucket: trace.bucket ?? null,
        scope: trace.proposal?.scope ?? null,
        action: trace.proposal?.action ?? null,
        target: trace.proposal?.target ?? null,
        claim: trace.proposal?.claim ?? null,
        risk: trace.proposal?.risk ?? null,
        status: trace.proposal?.status ?? null,
      },
      // When it is pending, `veto` is the answer to "what would refuse it now";
      // when it is settled, `refusal` is the reason it was refused then.
      veto: explained.veto,
      verdict: explained.verdict,
      // Set only when the kernel could not judge the proposal at all; the sentence
      // is the reason `accept` would refuse it before any gate.
      error: explained.error ?? null,
      gaps: trace.gaps ?? [],
      warnings: trace.warnings ?? [],
    }
  }

  const head =
    payload.kind === 'code'
      ? `${payload.code}  (${payload.category} · ${payload.tone})`
      : `${payload.proposal.id}  ${payload.proposal.scope}/${payload.proposal.action}  ${payload.proposal.target ?? ''}  — ${payload.verdict}`
  const lines = [head, '']
  if (payload.kind === 'code') {
    lines.push(`  meaning   ${payload.label}`)
    lines.push(`  advice    ${payload.advice ?? '(no advice is written for this code)'}`)
    lines.push(
      payload.count > 0
        ? `  in the last ${payload.days}d: ${payload.count} refusal(s)${payload.lastAt ? `, newest ${payload.lastAt}` : ''}`
        : `  in the last ${payload.days}d: none — the code is real but nothing was refused by it`,
    )
    if (payload.example) lines.push(`  example   ${payload.example}`)
  } else {
    lines.push(`  claim     ${payload.proposal.claim ?? ''}`)
    if (payload.veto !== null) {
      const where =
        payload.veto.type === 'gate'
          ? 'the replay gate'
          : payload.veto.type === 'target'
            ? 'the store itself (the target moved under the proposal)'
            : payload.veto.type === 'rule'
              ? 'a structural rule'
              : 'the risk table'
      // What `accept` does with it is the kernel's own answer, not a guess from
      // the type: a settling refusal frees the pending slot.
      lines.push(`  would be refused by ${where}${payload.veto.settles === true ? ' — accept would move it to rejected/' : ''}`)
      lines.push(`  code      ${payload.veto.code}  (${payload.veto.category} · ${payload.veto.tone})`)
      if (payload.veto.detail) lines.push(`  detail    ${payload.veto.detail}`)
      if (payload.advice) lines.push(`  advice    ${payload.advice}`)
    } else if (payload.verdict === 'would-pass') {
      lines.push('  would pass — nothing in the risk table or the replay gate refuses it')
    } else if (payload.verdict === 'not-evaluated') {
      lines.push('  could not be judged — `proposal accept` refuses it before any gate:')
      lines.push(`  detail    ${payload.error ?? '(no detail)'}`)
    } else if (payload.code) {
      lines.push(`  refused   ${payload.code}  (${payload.category} · ${payload.tone})`)
      if (payload.advice) lines.push(`  advice    ${payload.advice}`)
    } else {
      lines.push(`  status    ${payload.verdict ?? payload.proposal.status ?? 'unknown'}`)
    }
    if (payload.gaps.length > 0) {
      lines.push('  gaps')
      for (const gap of payload.gaps) lines.push(`    ${gap}`)
    }
  }
  out(
    { format: EXPLAIN_FORMAT, formatVersion: EXPLAIN_FORMAT_VERSION, generatedAt: nowIso(), kernel: { version: VERSION }, ...payload },
    flags.json,
    lines.join('\n'),
  )
}
