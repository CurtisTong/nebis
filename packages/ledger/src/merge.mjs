/**
 * The merge itself: apply `x-nebis-aggregate` from the schema, nothing else.
 *
 * Two passes, because the second kind of field cannot be computed in passing.
 * `ratio` and `derived` fields are functions of the *merged* neighbours
 * (`acceptRate` of the summed counts, `decay` of the merged `lastRead`), so the
 * mechanical merge runs first and the computed fields are filled afterwards,
 * when their inputs are final. Doing it in one pass would make correctness
 * depend on key order in the schema.
 */

import { COMPUTED, OVERRIDES, isComputed } from './rules.mjs'

/** An entry carries the value and the report it came from, which `latest` needs. */
const entry = (v, at) => ({ v, at })

/**
 * The envelope is not merged: it identifies the report, not the measurement.
 *
 * `machine` differs by definition — that is the whole point of collecting — and
 * `scope`, `days`, `project.id` and `generatedAt` are the keys the ledger groups
 * and refuses by. Merging them would either throw on the first pair of different
 * machines or silently keep one machine's value as if it described them all. The
 * ledger carries them per source instead.
 */
const ENVELOPE = new Set(['format', 'formatVersion', 'generatedAt', 'kernel', 'machine', 'project', 'scope', 'days', 'since'])

export function bodyOf(report) {
  const body = {}
  for (const [key, value] of Object.entries(report ?? {})) {
    if (!ENVELOPE.has(key)) body[key] = value
  }
  return body
}

function ruleOf(node) {
  return node?.['x-nebis-aggregate'] ?? 'merge-children'
}

export function mergeReports(reports, schema, context) {
  const entries = reports.map((report) =>
    entry(bodyOf(report), typeof report?.generatedAt === 'string' ? report.generatedAt : ''),
  )
  const merged = mergeNode(schema, entries, '')
  fillComputed(merged, schema, '', context)
  return merged
}

function mergeNode(node, entries, pointer) {
  const rule = ruleOf(node)
  if (entries.length === 0) return undefined

  switch (rule) {
    case 'identity':
      return mergeIdentity(entries, pointer)

    case 'sum':
      return entries.reduce((total, item) => total + numberOrZero(item.v), 0)

    case 'max':
      return entries.reduce((best, item) => Math.max(best, numberOrZero(item.v)), 0)

    case 'latest':
      // 较晚生成的报告可能从未读过该技能，不能覆盖另一台机器的实际读取时间。
      if (pointer === 'skills.effectiveness[].lastRead') {
        return entries.reduce((last, { v }) => Date.parse(v) > (last === null ? -Infinity : Date.parse(last)) ? v : last, null)
      }
      return entries.reduce((best, item) => (isNewer(item, best) ? item : best)).v

    case 'union':
      return mergeUnion(node, entries, pointer)

    case 'sum-by-key':
      return mergeByKey(node, entries, pointer)

    case 'ratio':
    case 'derived':
    case 'not-aggregated':
      // Filled by `fillComputed`; returning undefined keeps it out of the
      // mechanical pass rather than putting a per-machine hint there.
      return undefined

    case 'merge-children':
      return mergeChildren(node, entries, pointer)

    default:
      throw new Error(`unknown merge rule ${JSON.stringify(rule)} at ${pointer || 'root'}`)
  }
}

function mergeChildren(node, entries, pointer) {
  const out = {}
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const childEntries = entries
      .filter((item) => item.v !== null && typeof item.v === 'object' && key in item.v)
      .map((item) => entry(item.v[key], item.at))
    // 可选的窗口数据须由全部来源提供，避免旧报告被静默当成零。
    if (childEntries.length !== entries.length && !node.required?.includes(key)) continue
    if (childEntries.length === 0) continue
    const value = mergeNode(child, childEntries, pointer === '' ? key : `${pointer}.${key}`)
    if (value !== undefined) out[key] = value
  }
  return out
}

function mergeIdentity(entries, pointer) {
  const first = entries[0].v
  for (const item of entries.slice(1)) {
    if (!deepEqual(item.v, first)) {
      throw new IdentityConflict(pointer, first, item.v)
    }
  }
  return first
}

/**
 * `union` means two things depending on where it is, and the schema is the only
 * place that says which.
 *
 * On a list field (`warnings[]`, `daysToFirstRead[]`) it is a set union and the
 * result is still an array. On a scalar field it is a fold: `rolledBack` is a
 * boolean whose union is "rolled back on any machine" — an OR, not an array of
 * booleans. Emitting the array would produce a report that no longer validates,
 * which is how this was found.
 */
function mergeUnion(node, entries, pointer) {
  const type = node?.type
  if (type === 'array') {
    const out = new Set()
    for (const item of entries) {
      const list = Array.isArray(item.v) ? item.v : [item.v]
      for (const value of list) out.add(value)
    }
    const values = [...out]
    return values.every((value) => typeof value === 'number')
      ? values.sort((left, right) => left - right)
      : values.sort()
  }
  if (type === 'boolean') {
    return entries.some((item) => item.v === true)
  }
  // A scalar with no union that fits it: they agree or they are not comparable.
  // Picking one would be a number that looks measured.
  const first = entries[0].v
  for (const item of entries.slice(1)) {
    if (!deepEqual(item.v, first)) throw new IdentityConflict(pointer, first, item.v)
  }
  return first
}

/**
 * Group the array's items by the one field the schema marks `identity`, then
 * merge each group with the item's own rules.
 *
 * The key field is found rather than named so that a new keyed array needs no
 * change here — the same reason the rest of the merge reads the schema.
 */
function mergeByKey(node, entries, pointer) {
  const itemSchema = node.items
  if (!itemSchema?.properties) {
    throw new Error(`sum-by-key at ${pointer || 'root'} has no item properties`)
  }
  const keyName = Object.keys(itemSchema.properties).find(
    (name) => itemSchema.properties[name]['x-nebis-aggregate'] === 'identity',
  )
  if (keyName === undefined) {
    throw new Error(`sum-by-key at ${pointer || 'root'} has no identity key to group by`)
  }
  const buckets = new Map()
  for (const item of entries) {
    for (const row of Array.isArray(item.v) ? item.v : []) {
      const key = row?.[keyName]
      if (key === undefined) continue
      const bucketKey = typeof key === 'string' ? key : JSON.stringify(key)
      const bucket = buckets.get(bucketKey) ?? []
      bucket.push(entry(row, item.at))
      buckets.set(bucketKey, bucket)
    }
  }
  const out = []
  for (const bucketKey of [...buckets.keys()].sort()) {
    const merged = mergeChildren(itemSchema, buckets.get(bucketKey), `${pointer}[]`)
    out.push(merged)
  }
  return out
}

/**
 * Second pass: every `ratio`, `derived` and `not-aggregated` field, computed
 * from the finished merge.
 */
export function fillComputed(merged, node, pointer, context) {
  if (merged === null || typeof merged !== 'object') return merged
  if (Array.isArray(merged)) {
    for (const item of merged) fillComputed(item, node?.items ?? {}, `${pointer}[]`, context)
    return merged
  }
  for (const [key, child] of Object.entries(node?.properties ?? {})) {
    const childPointer = pointer === '' ? key : `${pointer}.${key}`
    const rule = ruleOf(child)
    // An override wins over the field's own rule, and is applied here rather
    // than in the mechanical pass so that it sees the merged neighbours.
    if (typeof OVERRIDES[childPointer] === 'function') {
      merged[key] = OVERRIDES[childPointer](merged, context)
      continue
    }
    if (isComputed(rule)) {
      const compute = COMPUTED[childPointer]
      if (typeof compute !== 'function') {
        throw new Error(`no implementation for computed field ${childPointer} (${rule})`)
      }
      merged[key] = compute(merged, context)
      continue
    }
    if (merged[key] !== undefined) fillComputed(merged[key], child, childPointer, context)
  }
  return merged
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function isNewer(candidate, incumbent) {
  if (incumbent === undefined) return true
  return String(candidate.at) > String(incumbent.at)
}

export function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (typeof a !== 'object') return Number.isNaN(a) && Number.isNaN(b)
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    return a.every((item, index) => deepEqual(item, b[index]))
  }
  const aKeys = Object.keys(a).sort()
  const bKeys = Object.keys(b).sort()
  if (aKeys.length !== bKeys.length) return false
  if (!aKeys.every((key, index) => key === bKeys[index])) return false
  return aKeys.every((key) => deepEqual(a[key], b[key]))
}

/** Raised when reports disagree on a field the format says they must share. */
export class IdentityConflict extends Error {
  constructor(pointer, left, right) {
    super(
      `reports disagree at ${pointer || 'root'}: ${JSON.stringify(left)} vs ${JSON.stringify(right)}; ` +
        'the format says this field must be identical, so they are not the same measurement',
    )
    this.name = 'IdentityConflict'
    this.pointer = pointer
  }
}
