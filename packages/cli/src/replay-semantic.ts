/**
 * Deterministic, offline semantic validation for replay task outputs.
 *
 * Prevents false positives where a command exits 0 (or prints a number) while
 * violating the actual behavioral/semantic constraints of a rule or skill:
 *   - must_match / must_not_match (safe literal or bounded /regex/flags)
 *   - json_fields (dot-path assertions on parsed JSON output)
 *   - min_length / max_length (non-empty / bounded output guard)
 *
 * Pure offline logic — no network, no LLM calls, ReDoS-guarded regex parsing.
 */
import { ReplayError } from './replay-error.js'
import type { ReplayScoreSpec } from './replay-contract.js'

const MAX_PATTERNS = 20
const MAX_PATTERN_LEN = 200
const MAX_JSON_FIELDS = 30
// Reject classic nested quantifiers like (a+)+, (a*)*, (.+)+, (a|aa)+ to prevent ReDoS.
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*{]|\([^()]*\{[0-9,]+\}[^()]*\)[+*{]/
const REGEX_LITERAL_RE = /^\/(.+)\/([gimsuy]*)$/

interface Matcher {
  raw: string
  test: (text: string) => boolean
}

function compileMatcher(spec: unknown, label: string): Matcher {
  if (typeof spec !== 'string' || spec.trim() === '') {
    throw new ReplayError(`${label} entries must be non-empty strings`)
  }
  if (spec.length > MAX_PATTERN_LEN) {
    throw new ReplayError(`${label} entry exceeds ${MAX_PATTERN_LEN} characters`)
  }
  const m = REGEX_LITERAL_RE.exec(spec)
  if (m) {
    const [, body, flags] = m
    if (NESTED_QUANTIFIER_RE.test(body)) {
      throw new ReplayError(`${label} contains unsafe nested quantifier regex: ${JSON.stringify(spec)}`)
    }
    try {
      const re = new RegExp(body, flags.replaceAll('g', ''))
      return { raw: spec, test: (text) => re.test(text) }
    } catch (err) {
      const failure = err as Error
      throw new ReplayError(`${label} has invalid regex ${JSON.stringify(spec)}: ${failure.message}`)
    }
  }
  const needle = spec.toLowerCase()
  return { raw: spec, test: (text) => text.toLowerCase().includes(needle) }
}

function validatePatternList(list: unknown, label: string): Matcher[] {
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new ReplayError(`${label} must be an array of strings`)
  if (list.length > MAX_PATTERNS) throw new ReplayError(`${label} supports at most ${MAX_PATTERNS} patterns`)
  return list.map((item) => compileMatcher(item, label))
}

function validateJsonFieldSpec(key: unknown, expected: unknown): void {
  if (!key || typeof key !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(key) || key.includes('..')) {
    throw new ReplayError(`score.json_fields has invalid field path: ${JSON.stringify(key)}`)
  }
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    const spec = expected as Record<string, unknown>
    const allowed = new Set(['eq', 'oneOf', 'min', 'max', 'type', 'contains', 'exists'])
    const keys = Object.keys(spec)
    if (keys.length === 0) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}] assertion object must not be empty`)
    }
    for (const k of keys) {
      if (!allowed.has(k)) {
        throw new ReplayError(`score.json_fields[${JSON.stringify(key)}] has unknown operator: ${k}`)
      }
    }
    if (spec.oneOf !== undefined && !Array.isArray(spec.oneOf)) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].oneOf must be an array`)
    }
    if (spec.min !== undefined && (typeof spec.min !== 'number' || !Number.isFinite(spec.min))) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].min must be a finite number`)
    }
    if (spec.max !== undefined && (typeof spec.max !== 'number' || !Number.isFinite(spec.max))) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].max must be a finite number`)
    }
    if (spec.type !== undefined && (typeof spec.type !== 'string' || !['string', 'number', 'boolean', 'object', 'array', 'null'].includes(spec.type))) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].type is invalid`)
    }
    if (spec.contains !== undefined && typeof spec.contains !== 'string') {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].contains must be a string`)
    }
    if (spec.exists !== undefined && typeof spec.exists !== 'boolean') {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].exists must be boolean`)
    }
  }
}

export function validateSemanticScore(score: unknown): { mode: string; totalAssertions: number } {
  if (!score || typeof score !== 'object' || Array.isArray(score)) {
    throw new ReplayError('semantic score must be an object')
  }
  const spec = score as ReplayScoreSpec
  const mode = spec.mode ?? 'binary'
  if (mode !== 'binary' && mode !== 'ratio') {
    throw new ReplayError(`score.mode must be "binary" or "ratio", got ${JSON.stringify(mode)}`)
  }
  const mustMatch = validatePatternList(spec.must_match, 'score.must_match')
  const mustNotMatch = validatePatternList(spec.must_not_match, 'score.must_not_match')

  let jsonFieldCount = 0
  if (spec.json_fields !== undefined) {
    if (!spec.json_fields || typeof spec.json_fields !== 'object' || Array.isArray(spec.json_fields)) {
      throw new ReplayError('score.json_fields must be a plain object')
    }
    const entries = Object.entries(spec.json_fields)
    if (entries.length > MAX_JSON_FIELDS) {
      throw new ReplayError(`score.json_fields supports at most ${MAX_JSON_FIELDS} fields`)
    }
    for (const [k, v] of entries) validateJsonFieldSpec(k, v)
    jsonFieldCount = entries.length
  }

  let lengthChecks = 0
  if (spec.min_length !== undefined) {
    if (typeof spec.min_length !== 'number' || !Number.isInteger(spec.min_length) || spec.min_length < 0) {
      throw new ReplayError('score.min_length must be a non-negative integer')
    }
    lengthChecks += 1
  }
  if (spec.max_length !== undefined) {
    if (typeof spec.max_length !== 'number' || !Number.isInteger(spec.max_length) || spec.max_length < 1) {
      throw new ReplayError('score.max_length must be a positive integer')
    }
    if (typeof spec.min_length === 'number' && spec.max_length < spec.min_length) {
      throw new ReplayError('score.max_length must be >= score.min_length')
    }
    lengthChecks += 1
  }

  const totalAssertions = mustMatch.length + mustNotMatch.length + jsonFieldCount + lengthChecks
  if (totalAssertions === 0) {
    throw new ReplayError(
      'semantic score requires at least one constraint (must_match, must_not_match, json_fields, min_length, or max_length)',
    )
  }
  return { mode, totalAssertions }
}

function resolveDotPath(obj: unknown, dotPath: string): { found: boolean; value: unknown } {
  let cur = obj
  for (const seg of dotPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, seg)) {
      return { found: false, value: undefined }
    }
    cur = (cur as Record<string, unknown>)[seg]
  }
  return { found: true, value: cur }
}

function parseStdoutJson(stdout: unknown): { ok: boolean; value: unknown } {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) return { ok: false, value: null }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    const lastLine = trimmed.split('\n').filter((line) => line.trim() !== '').pop()
    if (!lastLine) return { ok: false, value: null }
    try {
      return { ok: true, value: JSON.parse(lastLine) }
    } catch {
      return { ok: false, value: null }
    }
  }
}

function actualTypeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function checkJsonField(obj: unknown, dotPath: string, expected: unknown): string | null {
  const { found, value } = resolveDotPath(obj, dotPath)
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    const spec = expected as Record<string, unknown>
    if (spec.exists !== undefined) {
      if (found !== spec.exists) {
        return `json_fields[${dotPath}]: expected exists=${spec.exists}, got ${found}`
      }
      if (!spec.exists) return null
    }
    if (!found) return `json_fields[${dotPath}]: missing`
    if (spec.type !== undefined && actualTypeOf(value) !== spec.type) {
      return `json_fields[${dotPath}]: expected type ${spec.type}, got ${actualTypeOf(value)}`
    }
    if (spec.eq !== undefined && JSON.stringify(value) !== JSON.stringify(spec.eq)) {
      return `json_fields[${dotPath}]: expected ${JSON.stringify(spec.eq)}, got ${JSON.stringify(value)}`
    }
    if (spec.oneOf !== undefined && !(spec.oneOf as unknown[]).some((v) => JSON.stringify(v) === JSON.stringify(value))) {
      return `json_fields[${dotPath}]: value ${JSON.stringify(value)} not in ${JSON.stringify(spec.oneOf)}`
    }
    if (spec.min !== undefined && (typeof value !== 'number' || value < (spec.min as number))) {
      return `json_fields[${dotPath}]: expected >= ${spec.min}, got ${JSON.stringify(value)}`
    }
    if (spec.max !== undefined && (typeof value !== 'number' || value > (spec.max as number))) {
      return `json_fields[${dotPath}]: expected <= ${spec.max}, got ${JSON.stringify(value)}`
    }
    if (spec.contains !== undefined) {
      const ok =
        (typeof value === 'string' && value.toLowerCase().includes((spec.contains as string).toLowerCase())) ||
        (Array.isArray(value) && value.some((item) => String(item).toLowerCase().includes((spec.contains as string).toLowerCase())))
      if (!ok) return `json_fields[${dotPath}]: expected to contain ${JSON.stringify(spec.contains)}`
    }
    return null
  }
  if (!found) return `json_fields[${dotPath}]: missing`
  if (JSON.stringify(value) !== JSON.stringify(expected)) {
    return `json_fields[${dotPath}]: expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`
  }
  return null
}

/**
 * Evaluate a replay run's stdout against a validated semantic score specification.
 */
export function evaluateSemanticScore(
  stdout: unknown,
  scoreSpec: unknown,
): { score: number; parseError: boolean; semantic: { mode: string; passed: number; total: number; failures: string[] } } {
  const text = String(stdout ?? '')
  const trimmed = text.trim()
  const spec = scoreSpec as ReplayScoreSpec
  const mode = spec.mode ?? 'binary'
  const failures: string[] = []
  let total = 0
  let passed = 0

  if (spec.min_length !== undefined) {
    total += 1
    if (trimmed.length >= (spec.min_length as number)) passed += 1
    else failures.push(`min_length: got ${trimmed.length}, expected >= ${spec.min_length}`)
  }
  if (spec.max_length !== undefined) {
    total += 1
    if (trimmed.length <= (spec.max_length as number)) passed += 1
    else failures.push(`max_length: got ${trimmed.length}, expected <= ${spec.max_length}`)
  }

  for (const matcher of validatePatternList(spec.must_match, 'score.must_match')) {
    total += 1
    if (matcher.test(text)) passed += 1
    else failures.push(`must_match missed: ${matcher.raw}`)
  }
  for (const matcher of validatePatternList(spec.must_not_match, 'score.must_not_match')) {
    total += 1
    if (!matcher.test(text)) passed += 1
    else failures.push(`must_not_match hit: ${matcher.raw}`)
  }

  let parseError = false
  const jsonFields = spec.json_fields as Record<string, unknown> | undefined
  if (jsonFields && Object.keys(jsonFields).length > 0) {
    const entries = Object.entries(jsonFields)
    const parsed = parseStdoutJson(text)
    if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object') {
      parseError = true
      total += entries.length
      failures.push('json_fields: stdout is not valid JSON object')
    } else {
      for (const [dotPath, expected] of entries) {
        total += 1
        const err = checkJsonField(parsed.value, dotPath, expected)
        if (!err) passed += 1
        else failures.push(err)
      }
    }
  }

  const ratio = total > 0 ? Number((passed / total).toFixed(4)) : 0
  const score = parseError ? 0 : mode === 'ratio' ? ratio : passed === total ? 1 : 0
  return {
    score,
    parseError,
    semantic: { mode, passed, total, failures: failures.slice(0, 10) },
  }
}
