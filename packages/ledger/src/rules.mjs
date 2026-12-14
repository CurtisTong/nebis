import { resolvePointer } from './schema.mjs'

/**
 * The rules that cannot be applied by copying a value: `ratio`, `derived` and
 * `not-aggregated`.
 *
 * Everything else in the format is mechanical (`sum`, `union`, `max`, `latest`,
 * `sum-by-key`), so it is applied generically from the schema. These three need
 * an opinion, and the opinion lives here, keyed by the schema pointer so that
 * `assertCoverage` can prove none of them was forgotten.
 *
 * Signature: `(container, context) => value`, where `container` is the object
 * that holds the field after the mechanical merge — the report root for
 * `decay`, a single row for `agents[].learnableRate`.
 */

/** Two machines' rates averaged weights one merge the same as fifty. Divide once. */
function rate(numerator, denominator, { nullable = false } = {}) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return nullable ? null : 0
  }
  return Number((numerator / denominator).toFixed(3))
}

function median(values) {
  const numbers = (Array.isArray(values) ? values : []).filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (numbers.length === 0) return null
  const middle = Math.floor(numbers.length / 2)
  return numbers.length % 2 === 0 ? (numbers[middle - 1] + numbers[middle]) / 2 : numbers[middle]
}

/**
 * Buckets are relative to each machine's clock and its last run. Merging the
 * lists mixes machines that ran at different times, so they are recomputed from
 * the merged `lastRead` values against the collector's clock.
 */
export function decayBuckets(effectiveness, clock, { fresh = 30, aging = 90 } = {}) {
  const buckets = { fresh: [], aging: [], dormant: [], never: [], dormantCount: 0 }
  const now = clock instanceof Date ? clock.getTime() : Date.parse(clock)
  for (const row of effectiveness ?? []) {
    const name = typeof row?.name === 'string' ? row.name : null
    if (name === null) continue
    if (typeof row.lastRead !== 'string') {
      buckets.never.push({ name, status: row.rolledBack === true ? 'rolled-back' : 'never-read' })
      continue
    }
    const when = Date.parse(row.lastRead)
    if (!Number.isFinite(when)) {
      buckets.never.push({ name, status: 'never-read' })
      continue
    }
    const daysSinceRead = Math.max(0, Math.floor((now - when) / 86400000))
    const entry = { name, daysSinceRead, status: daysSinceRead <= fresh ? 'used' : 'stale' }
    if (daysSinceRead <= fresh) buckets.fresh.push(entry)
    else if (daysSinceRead <= aging) buckets.aging.push(entry)
    else buckets.dormant.push(entry)
  }
  for (const key of ['fresh', 'aging', 'dormant', 'never']) {
    buckets[key].sort((a, b) => a.name.localeCompare(b.name))
  }
  buckets.dormantCount = buckets.dormant.length
  return buckets
}

/**
 * A skill row's status is derived from the merged counts, never from one
 * machine's label: rolled back anywhere wins, then read anywhere, then stale.
 */
export function statusOfRow(row) {
  if (row?.rolledBack === true) return 'rolled-back'
  if (Number(row?.reads) > 0) return 'used'
  if (Number(row?.stale) > 0) return 'stale'
  return 'never-read'
}

export const COMPUTED = {
  // `ratio`: recompute from the summed counts.
  'proposals.acceptRate': (proposals) => {
    const decided = (proposals.merged ?? 0) + (proposals.rejected ?? 0) + (proposals.rolled_back ?? 0)
    return rate(proposals.merged ?? 0, decided, { nullable: true })
  },
  'agents[].learnableRate': (row) => rate(row?.learnable ?? 0, row?.records ?? 0, { nullable: true }),
  'cohorts[].readRate': (row) => rate(row?.readAfter ?? 0, row?.merged ?? 0),
  'cohorts[].stuckRate': (row) => rate(row?.stillLive ?? 0, row?.merged ?? 0),

  // `derived`: recompute by the rule in the field's description.
  'cohorts[].medianDaysToFirstRead': (row) => median(row?.daysToFirstRead),
  'skills.effectiveness[].status': (row) => statusOfRow(row),
  'decay': (report, context) => decayBuckets(report.skills?.effectiveness, context.clock),

  // `not-aggregated`: the per-machine value is not a team value. Where the
  // field's description defines it from a union, that is the honest number;
  // where it is a machine-local path, the team value is empty and the rows stay
  // in the ledger's provenance.
  'skills.total': (skills) => (skills.names ?? []).length,
  'skills.read': (skills) => (skills.readNames ?? []).length,
}

/**
 * Fields the format's own rule would get wrong, recomputed instead.
 *
 * `skills.neverRead` is `union` in the schema, and its description admits the
 * problem in passing: "a skill read on one machine is no longer never-read
 * globally". Union is exactly what does not express that — a skill read on A and
 * never read on B lands in both `readNames` and `neverRead`, so the two lists
 * stop being a partition and `neverRead` overstates what nobody uses.
 *
 * The honest set is names that no machine read: `names − readNames`. Applying
 * the meaning over the letter is only acceptable because the ledger records the
 * deviation in `deviations`, so a reviewer sees the choice rather than a number
 * that quietly differs from the contract.
 */
export const OVERRIDES = {
  'skills.neverRead': (skills) => {
    const read = new Set(skills.readNames ?? [])
    return (skills.names ?? []).filter((name) => !read.has(name)).sort()
  },
}

/** Every place this collector knowingly departs from the literal rule. */
export const DEVIATIONS = [
  {
    pointer: 'skills.neverRead',
    schemaRule: 'union',
    applied: 'derived: skills.names − skills.readNames',
    why:
      'A union of per-machine never-read lists puts a skill read on one machine into never-read ' +
      'because another machine never read it. The field means "no read in the window", which across ' +
      'machines is "not in the union of read names".',
  },
]

/** Rules that a generic merge can apply by copying or combining values. */
const MECHANICAL = new Set(['identity', 'merge-children', 'sum', 'sum-by-key', 'union', 'max', 'latest'])

export function isComputed(rule) {
  return rule === 'ratio' || rule === 'derived' || rule === 'not-aggregated'
}

/**
 * Visit every pointer whose rule needs an opinion, stopping at those nodes.
 *
 * Descending past a computed node would demand a rule for its children, and the
 * children of `decay` have no meaning once the buckets are recomputed together.
 */
export function forEachComputed(schema, visit) {
  const step = (node, pointer) => {
    if (node === null || typeof node !== 'object') return
    const rule = node['x-nebis-aggregate']
    if (pointer !== '' && isComputed(rule)) {
      visit(pointer, rule)
      return
    }
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      step(child, pointer === '' ? key : `${pointer}.${key}`)
    }
    // An array's own rule governs how its items combine (`union` of scalars, for
    // instance), so the item node's marker is a hint, not a rule to implement.
    // Only `sum-by-key` puts real rules on item *properties* that must be covered.
    if (node.items && rule === 'sum-by-key') step(node.items, `${pointer}[]`)
  }
  step(schema, '')
}

/**
 * Prove the collector and the format agree in both directions.
 *
 * A computed pointer with no implementation would be silently dropped from the
 * team account — the worst failure this program can have. An implementation for
 * a pointer the schema no longer has is dead code that looks like coverage.
 * Either way this throws, and both are cheaper than a wrong ledger.
 */
export function assertCoverage(schema) {
  const seen = new Set()
  const missing = []
  forEachComputed(schema, (pointer, rule) => {
    seen.add(pointer)
    if (typeof COMPUTED[pointer] !== 'function') missing.push(`${pointer} (${rule})`)
  })
  // Declared before the first push: the override loop below reported into it,
  // and the `const` used to come after, so any schema that reached one of those
  // branches threw a ReferenceError instead of the message it had just built.
  const problems = []
  // An override must name a real pointer, and must not be a computed one: two
  // opinions about one field is a bug, not a fallback.
  for (const pointer of Object.keys(OVERRIDES)) {
    if (resolvePointer(schema, pointer) === undefined) {
      problems.push(`override for a pointer the schema does not have: ${pointer}`)
    } else if (seen.has(pointer)) {
      problems.push(`override for a field that is already computed: ${pointer}`)
    }
  }
  const stale = Object.keys(COMPUTED).filter((pointer) => !seen.has(pointer))
  if (missing.length > 0) problems.push(`no implementation for: ${missing.join(', ')}`)
  if (stale.length > 0) problems.push(`implementation for a pointer the schema does not have: ${stale.join(', ')}`)
  if (problems.length > 0) {
    throw new Error(`ledger does not cover the analytics format — ${problems.join('; ')}`)
  }
  return seen
}

export { MECHANICAL }
