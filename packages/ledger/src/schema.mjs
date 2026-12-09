/**
 * The report's own schema, loaded from the kernel that ships it.
 *
 * A collector must be driven by `x-nebis-aggregate` rather than by a hand-copied
 * table of field names: the schema is strict on the writing side, so a field that
 * is added to the report without a schema change fails the kernel's CI. Reading
 * the rules from that same file means the collector cannot drift from the writer
 * in the other direction either — a new field arrives with its merge rule or not
 * at all.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/**
 * Every value `x-nebis-aggregate` may take. A rule outside this set is one this
 * collector does not know how to apply, and applying an unknown rule by guessing
 * is how a merge silently becomes wrong.
 */
export const RULES = new Set([
  'identity',
  'merge-children',
  'sum',
  'sum-by-key',
  'union',
  'max',
  'latest',
  'ratio',
  'derived',
  'not-aggregated',
])

export const ANALYTICS_FORMAT = 'nebis.analytics'
export const ANALYTICS_FORMAT_VERSION = 1

/**
 * Locate `builtin/analytics.schema.json` through the installed kernel, not
 * through a relative path: the ledger may run from a checkout, from a global
 * install, or next to a store, and in only one of those is `../cli` a sibling.
 *
 * The workspace sibling is the fallback rather than the primary because a
 * published ledger has no sibling. It exists because a bare checkout has no
 * `node_modules` either — the repository has no dependencies, so CI does not
 * install any — and resolving only through `node_modules` made `npm test` fail
 * on a fresh clone while passing on every machine that had ever run
 * `npm install`. A test that only passes next to an install is not a test of
 * what CI runs.
 */
export function loadSchema() {
  const require = createRequire(import.meta.url)
  const resolveCli = () => {
    try {
      return path.dirname(require.resolve('@nebis/cli/package.json'))
    } catch (err) {
      // `packages/ledger/src` -> `packages/cli`. Checked for a package.json
      // because a published tarball has no sibling, and a directory of the
      // right name that is not the kernel would be worse than no fallback.
      const sibling = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli')
      if (fs.existsSync(path.join(sibling, 'package.json'))) return sibling
      throw err
    }
  }
  let cliRoot
  try {
    cliRoot = resolveCli()
  } catch (err) {
    throw new Error(
      `cannot locate @nebis/cli to read the analytics schema (${err.code ?? err.message}); ` +
        'the ledger merges a format it must be able to read, so it refuses to run without one',
    )
  }
  const file = path.join(cliRoot, 'builtin', 'analytics.schema.json')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    throw new Error(`analytics schema is missing from the kernel (${file}, ${err.code ?? err.message})`)
  }
  const schema = JSON.parse(text)
  assertSchemaSane(schema)
  return schema
}

/**
 * Fail fast on a schema this collector would misread.
 *
 * The kernel already guarantees every node carries a rule; this checks the half
 * the kernel cannot check for us — that the rules are ones this program knows.
 */
function assertSchemaSane(schema) {
  const unknown = []
  const missing = []
  walk(schema, '', (node, pointer) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return
    if (pointer === '') return // the root is an object whose children carry the rules
    // Only a node that carries structure needs its own rule. A primitive item of
    // a `union` array has no children to merge and inherits the array's rule, so
    // demanding one would reject the shipped schema.
    const structural = node.type === 'array' || node.properties !== undefined
    if (!structural) return
    const rule = node['x-nebis-aggregate']
    if (rule === undefined) missing.push(pointer)
    else if (!RULES.has(rule)) unknown.push(`${pointer}=${rule}`)
  })
  if (unknown.length > 0) {
    throw new Error(`schema uses merge rules this collector does not implement: ${unknown.join(', ')}`)
  }
  if (missing.length > 0) {
    // The kernel's CI already forbids this; seeing it means a kernel and a
    // collector from different universes were paired.
    throw new Error(`schema nodes without a merge rule: ${missing.join(', ')}`)
  }
}

/**
 * Depth-first walk in schema order, with a pointer that names array items as
 * `foo[]`. Stopping is the visitor's business, not the walker's.
 */
export function walk(node, pointer, visit) {
  if (node === null || typeof node !== 'object') return
  visit(node, pointer)
  const properties = node.properties
  if (properties) {
    for (const key of Object.keys(properties)) {
      walk(properties[key], pointer === '' ? key : `${pointer}.${key}`, visit)
    }
  }
  const items = node.items
  if (items) walk(items, `${pointer}[]`, visit)
}

/** Resolve a pointer this module produced. `foo[].bar` descends through items. */
export function resolvePointer(schema, pointer) {
  if (pointer === '') return schema
  let node = schema
  for (const part of pointer.split('.')) {
    if (part.endsWith('[]')) {
      const key = part.slice(0, -2)
      if (key !== '') {
        if (!node.properties?.[key]) return undefined
        node = node.properties[key]
      }
      if (!node.items) return undefined
      node = node.items
      continue
    }
    if (!node.properties?.[part]) return undefined
    node = node.properties[part]
  }
  return node
}

/**
 * A strict reader for the report.
 *
 * Not a general JSON Schema implementation: it covers the keywords this schema
 * actually uses, and it is deliberately as strict as the writer — a report that
 * fails here is refused, because a half-understood report produces numbers that
 * look like measurements.
 */
export function validateReport(report, schema = loadSchema()) {
  const problems = []
  checkNode(report, schema, '', problems, schema)
  return problems
}

function checkNode(value, node, pointer, problems, root) {
  if (node === undefined || node === null) return
  if ('const' in node && value !== node.const) {
    problems.push({ pointer, message: `expected ${JSON.stringify(node.const)}, got ${JSON.stringify(value)}` })
    return
  }
  if (node.enum && !node.enum.includes(value)) {
    problems.push({ pointer, message: `expected one of ${JSON.stringify(node.enum)}, got ${JSON.stringify(value)}` })
    return
  }
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (!types.some((type) => matchesType(value, type))) {
      problems.push({ pointer, message: `expected ${types.join('|')}, got ${describe(value)}` })
      return
    }
  }
  if (typeof value === 'string' && node.pattern !== undefined) {
    if (!new RegExp(node.pattern).test(value)) {
      problems.push({ pointer, message: `${JSON.stringify(value)} does not match ${node.pattern}` })
    }
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (node.minimum !== undefined && value < node.minimum) {
      problems.push({ pointer, message: `${value} is below the minimum ${node.minimum}` })
    }
    if (node.maximum !== undefined && value > node.maximum) {
      problems.push({ pointer, message: `${value} is above the maximum ${node.maximum}` })
    }
  }
  if (Array.isArray(value) && node.items) {
    value.forEach((item, index) => checkNode(item, node.items, `${pointer}[${index}]`, problems, root))
    return
  }
  if (value !== null && typeof value === 'object') {
    const properties = node.properties ?? {}
    for (const key of node.required ?? []) {
      if (!(key in value)) problems.push({ pointer: pointer === '' ? key : `${pointer}.${key}`, message: 'is required' })
    }
    for (const [key, child] of Object.entries(value)) {
      const childPointer = pointer === '' ? key : `${pointer}.${key}`
      if (properties[key]) {
        checkNode(child, properties[key], childPointer, problems, root)
      } else if (node.additionalProperties === false) {
        problems.push({ pointer: childPointer, message: 'is not described by the schema' })
      }
    }
  }
}

function matchesType(value, type) {
  switch (type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
    case 'integer':
      return Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'null':
      return value === null
    default:
      return typeof value === type
  }
}

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return Number.isInteger(value) ? `integer ${value}` : typeof value
}
