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

const MAX_PATTERNS = 20
const MAX_PATTERN_LEN = 200
const MAX_JSON_FIELDS = 30
// Reject classic nested quantifiers like (a+)+, (a*)*, (.+)+, (a|aa)+ to prevent ReDoS.
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*{]|\([^()]*\{[0-9,]+\}[^()]*\)[+*{]/
const REGEX_LITERAL_RE = /^\/(.+)\/([gimsuy]*)$/

function compileMatcher(spec: any, label: any) {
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
      return { raw: spec, test: (text: any) => re.test(text) }
    } catch (err: any) {
      throw new ReplayError(`${label} has invalid regex ${JSON.stringify(spec)}: ${err.message}`)
    }
  }
  const needle = spec.toLowerCase()
  return { raw: spec, test: (text: any) => text.toLowerCase().includes(needle) }
}

function validatePatternList(list: any, label: any) {
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new ReplayError(`${label} must be an array of strings`)
  if (list.length > MAX_PATTERNS) throw new ReplayError(`${label} supports at most ${MAX_PATTERNS} patterns`)
  return list.map((item: any) => compileMatcher(item, label))
}

function validateJsonFieldSpec(key: any, expected: any) {
  if (!key || typeof key !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(key) || key.includes('..')) {
    throw new ReplayError(`score.json_fields has invalid field path: ${JSON.stringify(key)}`)
  }
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    const allowed = new Set(['eq', 'oneOf', 'min', 'max', 'type', 'contains', 'exists'])
    const keys = Object.keys(expected)
    if (keys.length === 0) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}] assertion object must not be empty`)
    }
    for (const k of keys) {
      if (!allowed.has(k)) {
        throw new ReplayError(`score.json_fields[${JSON.stringify(key)}] has unknown operator: ${k}`)
      }
    }
    if (expected.oneOf !== undefined && !Array.isArray(expected.oneOf)) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].oneOf must be an array`)
    }
    if (expected.min !== undefined && (typeof expected.min !== 'number' || !Number.isFinite(expected.min))) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].min must be a finite number`)
    }
    if (expected.max !== undefined && (typeof expected.max !== 'number' || !Number.isFinite(expected.max))) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].max must be a finite number`)
    }
    if (expected.type !== undefined && !['string', 'number', 'boolean', 'object', 'array', 'null'].includes(expected.type)) {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].type is invalid`)
    }
    if (expected.contains !== undefined && typeof expected.contains !== 'string') {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].contains must be a string`)
    }
    if (expected.exists !== undefined && typeof expected.exists !== 'boolean') {
      throw new ReplayError(`score.json_fields[${JSON.stringify(key)}].exists must be boolean`)
    }
  }
}

export function validateSemanticScore(score: any) {
  if (!score || typeof score !== 'object' || Array.isArray(score)) {
    throw new ReplayError('semantic score must be an object')
  }
  const mode = score.mode ?? 'binary'
  if (mode !== 'binary' && mode !== 'ratio') {
    throw new ReplayError(`score.mode must be "binary" or "ratio", got ${JSON.stringify(mode)}`)
  }
  const mustMatch = validatePatternList(score.must_match, 'score.must_match')
  const mustNotMatch = validatePatternList(score.must_not_match, 'score.must_not_match')

  let jsonFieldCount = 0
  if (score.json_fields !== undefined) {
    if (!score.json_fields || typeof score.json_fields !== 'object' || Array.isArray(score.json_fields)) {
      throw new ReplayError('score.json_fields must be a plain object')
    }
    const entries = Object.entries(score.json_fields)
    if (entries.length > MAX_JSON_FIELDS) {
      throw new ReplayError(`score.json_fields supports at most ${MAX_JSON_FIELDS} fields`)
    }
    for (const [k, v] of entries) validateJsonFieldSpec(k, v)
    jsonFieldCount = entries.length
  }

  let lengthChecks = 0
  if (score.min_length !== undefined) {
    if (!Number.isInteger(score.min_length) || score.min_length < 0) {
      throw new ReplayError('score.min_length must be a non-negative integer')
    }
    lengthChecks += 1
  }
  if (score.max_length !== undefined) {
    if (!Number.isInteger(score.max_length) || score.max_length < 1) {
      throw new ReplayError('score.max_length must be a positive integer')
    }
    if (score.min_length !== undefined && score.max_length < score.min_length) {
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

function resolveDotPath(obj: any, dotPath: any) {
  let cur = obj
  for (const seg of dotPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, seg)) {
      return { found: false, value: undefined }
    }
    cur = cur[seg]
  }
  return { found: true, value: cur }
}

function parseStdoutJson(stdout: any) {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) return { ok: false, value: null }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    const lastLine = trimmed.split('\n').filter((line: any) => line.trim() !== '').pop()
    if (!lastLine) return { ok: false, value: null }
    try {
      return { ok: true, value: JSON.parse(lastLine) }
    } catch {
      return { ok: false, value: null }
    }
  }
}

function actualTypeOf(value: any) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function checkJsonField(obj: any, dotPath: any, expected: any) {
  const { found, value } = resolveDotPath(obj, dotPath)
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    if (expected.exists !== undefined) {
      if (found !== expected.exists) {
        return `json_fields[${dotPath}]: expected exists=${expected.exists}, got ${found}`
      }
      if (!expected.exists) return null
    }
    if (!found) return `json_fields[${dotPath}]: missing`
    if (expected.type !== undefined && actualTypeOf(value) !== expected.type) {
      return `json_fields[${dotPath}]: expected type ${expected.type}, got ${actualTypeOf(value)}`
    }
    if (expected.eq !== undefined && JSON.stringify(value) !== JSON.stringify(expected.eq)) {
      return `json_fields[${dotPath}]: expected ${JSON.stringify(expected.eq)}, got ${JSON.stringify(value)}`
    }
    if (expected.oneOf !== undefined && !expected.oneOf.some((v: any) => JSON.stringify(v) === JSON.stringify(value))) {
      return `json_fields[${dotPath}]: value ${JSON.stringify(value)} not in ${JSON.stringify(expected.oneOf)}`
    }
    if (expected.min !== undefined && (typeof value !== 'number' || value < expected.min)) {
      return `json_fields[${dotPath}]: expected >= ${expected.min}, got ${JSON.stringify(value)}`
    }
    if (expected.max !== undefined && (typeof value !== 'number' || value > expected.max)) {
      return `json_fields[${dotPath}]: expected <= ${expected.max}, got ${JSON.stringify(value)}`
    }
    if (expected.contains !== undefined) {
      const ok =
        (typeof value === 'string' && value.toLowerCase().includes(expected.contains.toLowerCase())) ||
        (Array.isArray(value) && value.some((item: any) => String(item).toLowerCase().includes(expected.contains.toLowerCase())))
      if (!ok) return `json_fields[${dotPath}]: expected to contain ${JSON.stringify(expected.contains)}`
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
export function evaluateSemanticScore(stdout: any, scoreSpec: any) {
  const text = String(stdout ?? '')
  const trimmed = text.trim()
  const mode = scoreSpec.mode ?? 'binary'
  const failures: any[] = []
  let total = 0
  let passed = 0

  if (scoreSpec.min_length !== undefined) {
    total += 1
    if (trimmed.length >= scoreSpec.min_length) passed += 1
    else failures.push(`min_length: got ${trimmed.length}, expected >= ${scoreSpec.min_length}`)
  }
  if (scoreSpec.max_length !== undefined) {
    total += 1
    if (trimmed.length <= scoreSpec.max_length) passed += 1
    else failures.push(`max_length: got ${trimmed.length}, expected <= ${scoreSpec.max_length}`)
  }

  for (const matcher of validatePatternList(scoreSpec.must_match, 'score.must_match')) {
    total += 1
    if (matcher.test(text)) passed += 1
    else failures.push(`must_match missed: ${matcher.raw}`)
  }
  for (const matcher of validatePatternList(scoreSpec.must_not_match, 'score.must_not_match')) {
    total += 1
    if (!matcher.test(text)) passed += 1
    else failures.push(`must_not_match hit: ${matcher.raw}`)
  }

  let parseError = false
  if (scoreSpec.json_fields && Object.keys(scoreSpec.json_fields).length > 0) {
    const entries = Object.entries(scoreSpec.json_fields)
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
