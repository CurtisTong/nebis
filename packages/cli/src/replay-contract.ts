/**
 * Replay verification contract hashing, environment allowlisting, and
 * deterministic task/environment fingerprinting.
 */
import fs from 'node:fs'
import path from 'node:path'

import { sha256Bytes } from './util.js'
import { ReplayError } from './replay-error.js'
import { resolveReplayPath } from './replay-path.js'
import type { SnapshotSpec } from './replay-snapshot.js'

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface ReplayTaskSide {
  cmd?: string | null
  cwd?: string
  artifact?: string
  [key: string]: unknown
}

export interface ReplayScoreSpec {
  type?: string | null
  mode?: string
  expect?: unknown
  allow_nonzero_exit?: unknown
  must_match?: unknown
  must_not_match?: unknown
  json_fields?: unknown
  min_length?: unknown
  max_length?: unknown
  [key: string]: unknown
}

export interface ReplayExecutorDeclaration {
  type?: unknown
  image?: unknown
  network?: unknown
  mount?: unknown
  args?: unknown
  snapshot?: unknown
  [key: string]: unknown
}

export type ReplayEvaluatorEvidenceLevel = 'independent' | 'self-reported' | 'legacy'
export type ReplayEvaluatorExecutionScope = 'both' | 'candidate-only'

export interface ReplayContractSpec {
  fixturePaths?: unknown
  evaluatorPath?: unknown
  evaluatorVersion?: unknown
  evaluatorDigest?: unknown
  inputDigest?: unknown
  assertions?: unknown
  minAssertions?: unknown
  rejectEmptyAssertions?: unknown
  receipt?: unknown
  mode?: unknown
  executionScope?: unknown
  [key: string]: unknown
}

export const RECEIPT_SCHEMA = 'nebis-evaluator-receipt/v1'
export const MAX_CONTRACT_ASSERTIONS = 64

export interface ReplayAssertion {
  id: string
  description: string
  required?: boolean
}

export interface ReplayReceiptSpec {
  format: string
  required?: boolean
}

/** Normalised evaluator-contract flags derived from a validated `contract` block. */
export interface NormalizedReplayContract {
  assertions: ReplayAssertion[]
  explicitAssertions: boolean
  minAssertions: number
  rejectEmptyAssertions: boolean
  receiptRequired: boolean
  /** No assertions (or no receipt) means the card only runs in legacy mode. */
  legacyEvaluator: boolean
  hasEvaluatorPath: boolean
  mode: ReplayEvaluatorEvidenceLevel | null
  evidenceLevel: ReplayEvaluatorEvidenceLevel
  executionScope: ReplayEvaluatorExecutionScope
  evaluatorDigestPin: string | null
  inputDigestPin: string | null
}

export interface ReplayEvaluatorReceipt {
  schema: string
  evaluatorDigest?: string
  inputDigest?: string
  total: number
  failed: number
  assertions: Array<{ id: string; passed: boolean }>
}

export interface ReceiptExpectation {
  evaluatorDigest: string | null
  inputDigest: string | null
  minAssertions: number
  rejectEmptyAssertions: boolean
  requiredAssertions: string[]
  /** Declared assertion ids from `task.contract.assertions` (RPL-01). */
  declaredAssertions?: readonly string[]
  hasEvaluatorPath: boolean
  /** Baseline is expected to fail required assertions; candidate must pass them. */
  side?: 'baseline' | 'candidate'
}

export interface ReceiptCheck {
  ok: boolean
  reason: string | null
  receipt: ReplayEvaluatorReceipt | null
  failedRequired: string[]
}

export interface ReplayEvaluatorSummary {
  contractPresent: boolean
  assertions: ReplayAssertion[]
  assertionCount: number
  minAssertions: number
  rejectEmptyAssertions: boolean
  receiptRequired: boolean
  legacy: boolean
  legacyAllowed: boolean
  evidenceLevel: ReplayEvaluatorEvidenceLevel
  mode: ReplayEvaluatorEvidenceLevel
  executionScope: ReplayEvaluatorExecutionScope
  hasEvaluatorPath: boolean
  ok: boolean
  reason: string | null
  reasons: string[]
  evaluatorDigest: string | null
  inputDigest: string | null
  requiredAssertions: string[]
  failedRequired: string[]
  receipts: { baseline: number; candidate: number; valid: number; expected: number }
  /** True when the kernel directly spawned `evaluatorPath` without a shell (RPL-02). */
  kernelExecuted: boolean
  snapshotVerified?: boolean
  evaluatorSnapshotDigest?: string | null
  [key: string]: unknown
}

export interface ReplayTask {
  id?: string
  target?: string
  baseline?: ReplayTaskSide
  candidate?: ReplayTaskSide | null
  runs?: number
  score?: ReplayScoreSpec
  min_effect?: number
  min_pass_delta?: number
  minPassDelta?: number
  order_seed?: string | number
  timeout_ms?: number
  cwd?: string
  env?: Record<string, unknown>
  env_allow?: unknown[]
  executor?: ReplayExecutorDeclaration
  contract?: ReplayContractSpec
  input?: string
  [key: string]: unknown
}

/** A task that has passed `validateReplayTask`. */
export interface NormalizedReplayTask extends ReplayTask {
  id: string
  target: string
  baseline: ReplayTaskSide & { cmd: string }
  score: ReplayScoreSpec
}

export interface ReplayContractHashes {
  evaluatorVersion?: unknown
  fixturePaths?: unknown[]
  evaluatorPath?: unknown
  fixtureHash: string | null
  evaluatorHash: string | null
  /** Full 64-hex digests; the 16-hex fields above stay for old readers. */
  fixtureDigest?: string | null
  evaluatorDigest?: string | null
  effectivePolicyHash?: string
  assertions?: ReplayAssertion[]
  explicitAssertions?: boolean
  minAssertions?: number
  rejectEmptyAssertions?: boolean
  receipt?: ReplayReceiptSpec
  legacyEvaluator?: boolean
  mode?: ReplayEvaluatorEvidenceLevel
  evidenceLevel?: ReplayEvaluatorEvidenceLevel
  executionScope?: ReplayEvaluatorExecutionScope
  hasEvaluatorPath?: boolean
  requiredAssertions?: string[]
  evaluatorDigestPin?: string
  inputDigestPin?: string
  contractDigest?: string
}

export interface ReplayRecordedSample {
  inputHash?: string
  semantic?: unknown
  exit?: number | null
  signal?: string | null
  timedOut?: boolean
  durationMs?: number
  score?: number
  parseError?: boolean
  runError?: string | null
  error?: string | null
  receipt?: { total: number; failed: number; assertions?: Array<{ id: string; passed: boolean }> }
  evaluatorReason?: string | null
  kernelExecuted?: boolean
  workdirBefore?: string | null
  workdirAfter?: string | null
  stateChanged?: boolean
  isolated?: boolean
  [key: string]: unknown
}

export interface ReplayRunSide {
  cmd?: string | null
  cwd?: string
  mean?: number
  n?: number
  sigma?: number
  results?: ReplayRecordedSample[]
  passes?: number
  [key: string]: unknown
}

export interface ReplayRunEvidence {
  level?: string
  isolated?: boolean
  digestPinned?: boolean
  environmentHash?: string
  effectivePolicyHash?: string
  policyHash?: unknown
  replayPolicyHash?: unknown
  [key: string]: unknown
}

export interface ReplayExecutorRecord {
  type?: string
  image?: string | null
  network?: string | null
  mount?: string | null
  args?: string[]
  securityBaseline?: unknown
  snapshot?: SnapshotSpec
  mountSource?: string
  [key: string]: unknown
}

export interface ReplayCommandResult {
  exit: number | null
  signal: string | null
  timedOut: boolean
  spawnError: string | null
  error: string | null
  durationMs: number
  stdout: string
}

export interface ReplayScoreOutcome {
  score: number
  parseError: boolean
  runError?: string
  inputHash?: string
  semantic?: unknown
}

export type ReplaySampleResult = ReplayCommandResult & ReplayScoreOutcome

export interface EnvironmentFingerprint {
  node: string
  platform: string
  arch: string
  executor: 'docker' | 'local'
  image?: unknown
  pathHash: string
  lockfile?: string
  lockfileHash?: string
  manifestHash?: string
  envKeysHash?: string
  /** Hash of the allowlisted/explicit environment values, never the values. */
  envValuesHash?: string
}

export interface ReplayRunRecord {
  id?: string
  task?: string | null
  taskHash?: string | null
  target?: string | null
  targetHash?: string | null
  candidateHash?: string | null
  baselineHash?: string | null
  cwd?: string
  input?: string
  runs?: number
  runsRequested?: number
  runsOverridden?: boolean
  runsExecuted?: number
  runsSucceeded?: number
  runsFailed?: number
  runsTimedOut?: number
  runsSkipped?: number
  score?: unknown
  scoreSpec?: ReplayScoreSpec
  contract?: unknown
  effectivePolicy?: unknown
  effectivePolicyHash?: string
  minEffect?: unknown
  finished?: string
  started?: string
  environment?: EnvironmentFingerprint
  environmentHash?: string
  env?: { passed: string[]; explicit: string[]; inherited: boolean }
  executor?: ReplayExecutorRecord | null
  executorType?: string | null
  evidence?: ReplayRunEvidence
  passes?: { baseline: number; candidate: number }
  baseline?: ReplayRunSide | null
  candidate?: ReplayRunSide | null
  sigma?: number
  sigmaBaseline?: number
  sigmaCandidate?: number
  se?: number
  ci?: { low: number; high: number }
  runOrder?: string[]
  orderSeed?: string
  minPassDelta?: number | null
  sigmaMultiplier?: number
  evaluator?: ReplayEvaluatorSummary
  test?: {
    kind: string
    alpha: number
    pValue: number | null
    statistic?: number
    df?: number
    significant: boolean
    passRateDelta?: number
    minPassDelta?: number | null
  }
  robust?: unknown
  outliers?: { baseline: number[]; candidate: number[] }
  stateChanged?: boolean
  stateContaminated?: boolean
  sampleIsolation?: boolean
  workdirDigest?: unknown
  warnings?: unknown[]
  parseErrors?: number
  delta?: number
  verdict?: string | null
  baselineUnscored?: boolean
  [key: string]: unknown
}

function hashSafeRelativeFile(baseDir: string, relPath: unknown, label: string): Buffer {
  const root = fs.realpathSync(path.resolve(baseDir))
  const resolved = resolveReplayPath(root, relPath, label)
  const rel = path.relative(root, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ReplayError(`${label} escapes task cwd: ${JSON.stringify(relPath)}`)
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(resolved)
  } catch {
    throw new ReplayError(`${label} not found: ${JSON.stringify(relPath)}`)
  }
  if (!stat.isFile()) throw new ReplayError(`${label} must be a regular file: ${JSON.stringify(relPath)}`)
  return fs.readFileSync(resolved)
}

/**
 * Compute deterministic SHA-256 digests for a task's declared Verification Contract
 * (fixtures + evaluator script/command) so post-run tampering is caught by the gate.
 */
export function evaluatorScoreSpec(score: unknown): ReplayScoreSpec {
  if (!score || typeof score !== 'object' || Array.isArray(score)) return { type: 'exit' }
  const record = score as ReplayScoreSpec
  return {
    ...record,
    type: record.type ?? 'exit',
  }
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

/**
 * Validate and normalise the evaluator-contract fields of a task card.
 *
 * The assertions are the evaluator's declared checks; a contract without any
 * assertions (or without a receipt) is a legacy card that can still run, but it
 * cannot be L2 evidence. Unknown keys are refused so a typo cannot silently
 * turn a contract into a legacy one.
 */
export function parseContractSpec(contract: unknown): NormalizedReplayContract {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    throw new ReplayError('task.contract must be an object')
  }
  const spec = contract as ReplayContractSpec
  let assertions: ReplayAssertion[] = []
  let explicitAssertions = false
  if (spec.assertions !== undefined) {
    if (!Array.isArray(spec.assertions)) {
      throw new ReplayError('task.contract.assertions must be an array')
    }
    explicitAssertions = true
    if (spec.assertions.length > MAX_CONTRACT_ASSERTIONS) {
      throw new ReplayError(`task.contract.assertions supports at most ${MAX_CONTRACT_ASSERTIONS} entries`)
    }
    const seen = new Set<string>()
    assertions = spec.assertions.map((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ReplayError(`task.contract.assertions[${index}] must be an object`)
      }
      const entry = raw as Record<string, unknown>
      for (const key of Object.keys(entry)) {
        if (!['id', 'description', 'required'].includes(key)) {
          throw new ReplayError(`task.contract.assertions[${index}] has unknown key ${JSON.stringify(key)}`)
        }
      }
      if (typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 64) {
        throw new ReplayError(`task.contract.assertions[${index}].id must be a non-empty string (<= 64 chars)`)
      }
      if (seen.has(entry.id)) {
        throw new ReplayError(`task.contract.assertions has duplicate id ${JSON.stringify(entry.id)}`)
      }
      seen.add(entry.id)
      if (typeof entry.description !== 'string' || !entry.description.trim() || entry.description.length > 256) {
        throw new ReplayError(`task.contract.assertions[${index}].description must be a non-empty string (<= 256 chars)`)
      }
      if (entry.required !== undefined && typeof entry.required !== 'boolean') {
        throw new ReplayError(`task.contract.assertions[${index}].required must be true or false`)
      }
      return {
        id: entry.id,
        description: entry.description,
        ...(entry.required === true ? { required: true } : {}),
      }
    })
  }
  let minAssertions = assertions.length > 0 ? 1 : 0
  if (spec.minAssertions !== undefined) {
    if (
      typeof spec.minAssertions !== 'number' ||
      !Number.isInteger(spec.minAssertions) ||
      spec.minAssertions < 0
    ) {
      throw new ReplayError('task.contract.minAssertions must be a non-negative integer')
    }
    minAssertions = spec.minAssertions
  }
  if (minAssertions > assertions.length) {
    throw new ReplayError(
      `task.contract.minAssertions (${minAssertions}) must not exceed the declared assertions (${assertions.length})`,
    )
  }
  let rejectEmptyAssertions = true
  if (spec.rejectEmptyAssertions !== undefined) {
    if (typeof spec.rejectEmptyAssertions !== 'boolean') {
      throw new ReplayError('task.contract.rejectEmptyAssertions must be true or false')
    }
    rejectEmptyAssertions = spec.rejectEmptyAssertions
  }
  let receiptRequired = true
  if (spec.receipt !== undefined) {
    if (!spec.receipt || typeof spec.receipt !== 'object' || Array.isArray(spec.receipt)) {
      throw new ReplayError('task.contract.receipt must be an object')
    }
    const receipt = spec.receipt as Record<string, unknown>
    for (const key of Object.keys(receipt)) {
      if (!['format', 'required'].includes(key)) {
        throw new ReplayError(`task.contract.receipt has unknown key ${JSON.stringify(key)}`)
      }
    }
    if (receipt.format !== RECEIPT_SCHEMA) {
      throw new ReplayError(`task.contract.receipt.format must be ${JSON.stringify(RECEIPT_SCHEMA)}`)
    }
    if (receipt.required !== undefined && typeof receipt.required !== 'boolean') {
      throw new ReplayError('task.contract.receipt.required must be true or false')
    }
    receiptRequired = receipt.required !== false
  }
  if (spec.evaluatorDigest !== undefined && !isHex64(spec.evaluatorDigest)) {
    throw new ReplayError('task.contract.evaluatorDigest must be a 64-character lowercase hex digest')
  }
  if (spec.inputDigest !== undefined && !isHex64(spec.inputDigest)) {
    throw new ReplayError('task.contract.inputDigest must be a 64-character lowercase hex digest')
  }
  let mode: ReplayEvaluatorEvidenceLevel | null = null
  if (spec.mode !== undefined) {
    if (spec.mode !== 'independent' && spec.mode !== 'self-reported' && spec.mode !== 'legacy') {
      throw new ReplayError('task.contract.mode must be "independent", "self-reported", or "legacy"')
    }
    mode = spec.mode
  }
  let executionScope: ReplayEvaluatorExecutionScope = 'both'
  if (spec.executionScope !== undefined) {
    if (spec.executionScope !== 'both' && spec.executionScope !== 'candidate-only') {
      throw new ReplayError('task.contract.executionScope must be "both" or "candidate-only"')
    }
    executionScope = spec.executionScope
  }
  const hasEvaluatorPath = typeof spec.evaluatorPath === 'string' && spec.evaluatorPath.trim() !== ''
  if (mode === 'independent' && !hasEvaluatorPath) {
    throw new ReplayError('task.contract.evaluatorPath is required when task.contract.mode is "independent"')
  }
  const legacyEvaluator =
    mode === 'legacy' ||
    receiptRequired === false ||
    (assertions.length === 0 && !(explicitAssertions && rejectEmptyAssertions))
  const evidenceLevel: ReplayEvaluatorEvidenceLevel = legacyEvaluator
    ? 'legacy'
    : mode === 'self-reported' || !hasEvaluatorPath
      ? 'self-reported'
      : 'independent'
  return {
    assertions,
    explicitAssertions,
    minAssertions,
    rejectEmptyAssertions,
    receiptRequired,
    legacyEvaluator,
    hasEvaluatorPath,
    mode,
    evidenceLevel,
    executionScope,
    evaluatorDigestPin: spec.evaluatorDigest ?? null,
    inputDigestPin: spec.inputDigest ?? null,
  }
}

function tryReceiptObject(value: unknown): ReplayEvaluatorReceipt | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    typeof record.schema !== 'string' &&
    !Object.prototype.hasOwnProperty.call(record, 'total') &&
    !Object.prototype.hasOwnProperty.call(record, 'assertions')
  ) {
    return null
  }
  return record as unknown as ReplayEvaluatorReceipt
}

/**
 * Find an evaluator receipt in the `NEBIS_EVALUATOR_RECEIPT` file or in the
 * last JSON line printed on stdout.
 */
export function parseEvaluatorReceipt(
  stdout: unknown,
  fileText: unknown,
): { found: boolean; receipt?: ReplayEvaluatorReceipt; error?: string } {
  const parseText = (text: string): ReplayEvaluatorReceipt | null => {
    const trimmed = text.trim()
    if (!trimmed) return null
    try {
      const parsed = tryReceiptObject(JSON.parse(trimmed))
      if (parsed) return parsed
    } catch {
      /* not a single JSON document */
    }
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].startsWith('{')) continue
      try {
        const parsed = tryReceiptObject(JSON.parse(lines[index]))
        if (parsed) return parsed
      } catch {
        /* keep scanning earlier lines */
      }
    }
    return null
  }
  if (typeof fileText === 'string' && fileText.trim()) {
    const fromFile = parseText(fileText)
    if (fromFile) return { found: true, receipt: fromFile }
  }
  if (typeof stdout === 'string' && stdout.trim()) {
    const fromStdout = parseText(stdout)
    if (fromStdout) return { found: true, receipt: fromStdout }
  }
  return { found: false }
}

/**
 * Check a parsed receipt against the contract and the run's recorded digests.
 * The order of reasons is deliberate: a receipt that does not bind the
 * evaluator/input is not evidence about this run, whatever its counts say.
 */
export function checkEvaluatorReceipt(
  parsed: { found: boolean; receipt?: ReplayEvaluatorReceipt },
  expected: ReceiptExpectation,
): ReceiptCheck {
  const invalid = (): ReceiptCheck => ({ ok: false, reason: 'replay-evaluator-invalid', receipt: null, failedRequired: [] })
  if (!parsed.found || !parsed.receipt) {
    return {
      ok: false,
      reason: expected.hasEvaluatorPath ? 'replay-evaluator-unbound' : 'replay-evaluator-invalid',
      receipt: null,
      failedRequired: [],
    }
  }
  const raw = parsed.receipt as unknown as Record<string, unknown>
  if (raw.schema !== RECEIPT_SCHEMA) return invalid()
  if (typeof raw.total !== 'number' || !Number.isInteger(raw.total) || raw.total < 0) return invalid()
  if (typeof raw.failed !== 'number' || !Number.isInteger(raw.failed) || raw.failed < 0 || raw.failed > raw.total) {
    return invalid()
  }
  // The assertions array is the evidence behind `total`/`failed`: a receipt
  // that says `total: 1` while reporting no assertions (or reports a different
  // number of results than it claims to have run) is internally inconsistent,
  // not a valid evaluator receipt.
  if (!Array.isArray(raw.assertions)) return invalid()
  const assertions: Array<{ id: string; passed: boolean }> = []
  const seenAssertionIds = new Set<string>()
  for (const entry of raw.assertions) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return invalid()
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || !item.id.trim() || typeof item.passed !== 'boolean') return invalid()
    // RPL-01: reject duplicate assertion IDs so receipts cannot pad total/minAssertions
    // or shadow a failing required assertion with an earlier passing duplicate.
    if (seenAssertionIds.has(item.id)) return invalid()
    seenAssertionIds.add(item.id)
    assertions.push({ id: item.id, passed: item.passed })
  }
  if (assertions.length !== raw.total) return invalid()
  if (assertions.filter((entry) => entry.passed !== true).length !== raw.failed) return invalid()
  const receipt: ReplayEvaluatorReceipt = {
    schema: raw.schema,
    ...(typeof raw.evaluatorDigest === 'string' ? { evaluatorDigest: raw.evaluatorDigest } : {}),
    ...(typeof raw.inputDigest === 'string' ? { inputDigest: raw.inputDigest } : {}),
    total: raw.total,
    failed: raw.failed,
    assertions,
  }
  if (expected.evaluatorDigest && receipt.evaluatorDigest !== expected.evaluatorDigest) {
    return { ok: false, reason: 'replay-evaluator-unbound', receipt, failedRequired: [] }
  }
  if (expected.inputDigest && receipt.inputDigest !== expected.inputDigest) {
    return { ok: false, reason: 'replay-input-changed', receipt, failedRequired: [] }
  }
  // RPL-01: every assertion reported by the receipt must be a member of the
  // contract's declared assertion set, so undeclared assertions cannot satisfy
  // total/minAssertions or pass silently.
  if (Array.isArray(expected.declaredAssertions)) {
    const declaredSet = new Set(expected.declaredAssertions)
    if (assertions.some((entry) => !declaredSet.has(entry.id))) {
      return { ok: false, reason: 'replay-evaluator-invalid', receipt, failedRequired: [] }
    }
  }
  if (receipt.total === 0 && expected.rejectEmptyAssertions) {
    return { ok: false, reason: 'replay-empty-assertions', receipt, failedRequired: [] }
  }
  if (receipt.total < expected.minAssertions) {
    return { ok: false, reason: 'replay-min-assertions', receipt, failedRequired: [] }
  }
  const failedRequired: string[] = []
  for (const id of expected.requiredAssertions) {
    const found = receipt.assertions.find((entry) => entry.id === id)
    // A required assertion must be reported on every sample. A reported
    // `passed: false` is a normal failing sample for a pass/fail card (the
    // candidate is allowed to fail some runs); the runner separately treats
    // "claimed pass while a required assertion failed" as an inconsistent
    // evaluator, and for a measured number/ratio a candidate sample whose
    // required assertion failed does not count as a measurement.
    if (!found) failedRequired.push(id)
  }
  if (failedRequired.length > 0) {
    return { ok: false, reason: 'replay-required-assertion-failed', receipt, failedRequired }
  }
  return { ok: true, reason: null, receipt, failedRequired: [] }
}

/**
 * The evaluator evidence a run carries, or the reason it has none.
 *
 * New runs record `run.evaluator`; older runs (and synthetic runs in tests) are
 * derived from `run.contract`, so `passesGate`, `hydrateReplay` and
 * `replayVerificationOf` all reach the same conclusion about the same file.
 */
function normalizeEvidenceLevel(value: unknown): ReplayEvaluatorEvidenceLevel | null {
  if (value === 'independent' || value === 'self-reported' || value === 'legacy') return value
  return null
}

function normalizeExecutionScope(value: unknown): ReplayEvaluatorExecutionScope {
  return value === 'candidate-only' ? 'candidate-only' : 'both'
}

export function evaluatorSummaryOf(run: unknown): ReplayEvaluatorSummary {
  const record = (run ?? {}) as ReplayRunRecord
  const contract = record.contract as ReplayContractHashes | null | undefined
  const recorded = record.evaluator
  if (recorded && typeof recorded === 'object' && !Array.isArray(recorded)) {
    const summary = recorded as ReplayEvaluatorSummary
    const assertions = Array.isArray(summary.assertions) ? summary.assertions : []
    const legacyAllowed = summary.legacyAllowed === true || record.legacyEvaluatorAllowed === true
    const rawLevel = normalizeEvidenceLevel(summary.evidenceLevel) ?? normalizeEvidenceLevel(summary.mode)
    const legacy = summary.legacy === true || rawLevel === 'legacy'
    const kernelExecuted = summary.kernelExecuted === true
    const snapshotOk = summary.snapshotVerified !== false
    const hasEvaluatorPath =
      typeof summary.hasEvaluatorPath === 'boolean'
        ? summary.hasEvaluatorPath
        : typeof contract?.evaluatorPath === 'string' && contract.evaluatorPath.trim() !== ''
    const executionScope = normalizeExecutionScope(summary.executionScope ?? contract?.executionScope)
    // Fail closed: historical JSON lacking explicit `evidenceLevel` or
    // `kernelExecuted: true` must never default to `independent`.
    const evidenceLevel: ReplayEvaluatorEvidenceLevel = legacy
      ? 'legacy'
      : rawLevel === 'independent' && kernelExecuted && snapshotOk
        ? 'independent'
        : 'self-reported'
    const ok = evidenceLevel === 'independent' && kernelExecuted && snapshotOk && summary.ok === true
    const recordedReasons = Array.isArray(summary.reasons)
      ? summary.reasons.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
      : []
    const fallbackReason = legacy
      ? 'replay-evaluator-contract-missing'
      : rawLevel === 'independent' && (!kernelExecuted || !snapshotOk)
        ? 'replay-evaluator-unbound'
        : 'replay-evaluator-self-reported'
    const rawReason = typeof summary.reason === 'string' && summary.reason ? summary.reason : (recordedReasons[0] ?? null)
    const reason = ok ? null : (rawReason ?? fallbackReason)
    const reasons = ok
      ? []
      : recordedReasons.length > 0
        ? recordedReasons
        : reason
          ? [reason]
          : []
    return {
      ...summary,
      contractPresent: summary.contractPresent !== false,
      assertions,
      assertionCount: typeof summary.assertionCount === 'number' ? summary.assertionCount : assertions.length,
      minAssertions: typeof summary.minAssertions === 'number' ? summary.minAssertions : 0,
      rejectEmptyAssertions: summary.rejectEmptyAssertions !== false,
      receiptRequired: summary.receiptRequired !== false,
      legacy,
      legacyAllowed,
      evidenceLevel,
      mode: evidenceLevel,
      executionScope,
      hasEvaluatorPath,
      kernelExecuted,
      ok,
      reason,
      reasons,
      evaluatorDigest: typeof summary.evaluatorDigest === 'string' ? summary.evaluatorDigest : null,
      inputDigest: typeof summary.inputDigest === 'string' ? summary.inputDigest : null,
      requiredAssertions: Array.isArray(summary.requiredAssertions)
        ? summary.requiredAssertions.filter((entry): entry is string => typeof entry === 'string')
        : [],
      failedRequired: Array.isArray(summary.failedRequired)
        ? summary.failedRequired.filter((entry): entry is string => typeof entry === 'string')
        : [],
      receipts: summary.receipts && typeof summary.receipts === 'object'
        ? summary.receipts
        : { baseline: 0, candidate: 0, valid: 0, expected: 0 },
    }
  }
  const assertions = Array.isArray(contract?.assertions) ? (contract.assertions as ReplayAssertion[]) : []
  const explicitAssertions = contract?.explicitAssertions === true
  const rejectEmptyAssertions = contract?.rejectEmptyAssertions !== false
  const receiptRequired = contract?.receipt?.required !== false
  const legacy =
    !contract ||
    contract.legacyEvaluator === true ||
    contract.mode === 'legacy' ||
    receiptRequired === false ||
    (assertions.length === 0 && !(explicitAssertions && rejectEmptyAssertions))
  const hasEvaluatorPath = typeof contract?.evaluatorPath === 'string' && contract.evaluatorPath.trim() !== ''
  const executionScope = normalizeExecutionScope(contract?.executionScope)
  const evidenceLevel: ReplayEvaluatorEvidenceLevel = legacy ? 'legacy' : 'self-reported'
  let reason: string
  if (!contract) reason = 'replay-evaluator-contract-missing'
  else if (assertions.length === 0 && explicitAssertions && rejectEmptyAssertions) reason = 'replay-empty-assertions'
  else if (legacy) reason = 'replay-evaluator-contract-missing'
  else reason = 'replay-evaluator-invalid'
  const legacyAllowed = record.legacyEvaluatorAllowed === true
  return {
    contractPresent: Boolean(contract),
    assertions,
    assertionCount: assertions.length,
    minAssertions: typeof contract?.minAssertions === 'number' ? contract.minAssertions : 0,
    rejectEmptyAssertions,
    receiptRequired,
    legacy,
    legacyAllowed,
    evidenceLevel,
    mode: evidenceLevel,
    executionScope,
    hasEvaluatorPath,
    kernelExecuted: false,
    ok: false,
    reason,
    reasons: [reason],
    evaluatorDigest: typeof contract?.evaluatorDigest === 'string' ? contract.evaluatorDigest : null,
    inputDigest: null,
    requiredAssertions: Array.isArray(contract?.requiredAssertions)
      ? contract.requiredAssertions.filter((entry): entry is string => typeof entry === 'string')
      : assertions.filter((entry) => entry.required === true).map((entry) => entry.id),
    failedRequired: [],
    receipts: { baseline: 0, candidate: 0, valid: 0, expected: 0 },
  }
}

/** The contract view that feeds `inputDigest` (a self-referential pin is excluded). */
export function contractForInput(contract: ReplayContractHashes | null): ReplayContractHashes | null {
  if (!contract) return null
  const { inputDigestPin: _pin, ...rest } = contract
  return rest
}

export function computeContractHashes(contract: unknown, taskCwd: string, task: ReplayTask = {}): ReplayContractHashes | null {
  if (!contract || typeof contract !== 'object') return null
  const spec = contract as ReplayContractSpec
  const normalized = parseContractSpec(spec)
  let fixtureHash: string | null = null
  let fixtureDigest: string | null = null
  const fixturePaths: unknown[] = Array.isArray(spec.fixturePaths) ? [...new Set(spec.fixturePaths)].sort() : []
  if (fixturePaths.length > 0) {
    const chunks: Buffer[] = []
    for (const rel of fixturePaths) {
      const bytes = hashSafeRelativeFile(taskCwd, rel, 'task.contract.fixturePaths')
      chunks.push(Buffer.from(`${rel}\0`, 'utf8'), bytes, Buffer.from('\n', 'utf8'))
    }
    fixtureDigest = sha256Bytes(Buffer.concat(chunks))
    fixtureHash = fixtureDigest.slice(0, 16)
  }
  let evaluatorHash: string | null = null
  let evaluatorDigest: string | null = null
  if (typeof spec.evaluatorPath === 'string' && spec.evaluatorPath.trim()) {
    const bytes = hashSafeRelativeFile(taskCwd, spec.evaluatorPath, 'task.contract.evaluatorPath')
    const scorePart = task.score?.type === 'semantic'
      ? Buffer.from(`\0${canonicalJson(evaluatorScoreSpec(task.score))}`, 'utf8')
      : Buffer.alloc(0)
    evaluatorDigest = sha256Bytes(Buffer.concat([bytes, scorePart]))
    evaluatorHash = evaluatorDigest.slice(0, 16)
  } else {
    evaluatorDigest = sha256Bytes(
      Buffer.from(
        canonicalJson({
          baseline: task.baseline?.cmd ?? null,
          candidate: task.candidate?.cmd ?? null,
          score: evaluatorScoreSpec(task.score),
          minEffect: task.min_effect ?? task.minEffect ?? null,
        }),
        'utf8',
      ),
    )
    evaluatorHash = evaluatorDigest.slice(0, 16)
  }
  if (normalized.evaluatorDigestPin && normalized.evaluatorDigestPin !== evaluatorDigest) {
    throw new ReplayError(
      'task.contract.evaluatorDigest does not match the evaluatorPath/command digest the kernel computed',
    )
  }
  const requiredAssertions = normalized.assertions.filter((entry) => entry.required === true).map((entry) => entry.id)
  const contractDigest = sha256Bytes(
    Buffer.from(
      canonicalJson({
        evaluatorPath: spec.evaluatorPath ?? null,
        evaluatorVersion: spec.evaluatorVersion ?? null,
        evaluatorDigest,
        fixturePaths,
        fixtureDigest,
        assertions: normalized.assertions,
        minAssertions: normalized.minAssertions,
        rejectEmptyAssertions: normalized.rejectEmptyAssertions,
        receipt: { format: RECEIPT_SCHEMA, required: normalized.receiptRequired },
        ...(normalized.mode ? { mode: normalized.mode } : {}),
        ...(normalized.executionScope !== 'both' ? { executionScope: normalized.executionScope } : {}),
      }),
      'utf8',
    ),
  )
  return {
    ...(spec.evaluatorVersion ? { evaluatorVersion: spec.evaluatorVersion } : {}),
    ...(fixturePaths.length > 0 ? { fixturePaths } : {}),
    ...(spec.evaluatorPath ? { evaluatorPath: spec.evaluatorPath } : {}),
    fixtureHash,
    evaluatorHash,
    ...(fixtureDigest ? { fixtureDigest } : {}),
    ...(evaluatorDigest ? { evaluatorDigest } : {}),
    assertions: normalized.assertions,
    explicitAssertions: normalized.explicitAssertions,
    minAssertions: normalized.minAssertions,
    rejectEmptyAssertions: normalized.rejectEmptyAssertions,
    receipt: { format: RECEIPT_SCHEMA, required: normalized.receiptRequired },
    legacyEvaluator: normalized.legacyEvaluator,
    ...(normalized.mode ? { mode: normalized.mode } : {}),
    evidenceLevel: normalized.evidenceLevel,
    executionScope: normalized.executionScope,
    hasEvaluatorPath: normalized.hasEvaluatorPath,
    requiredAssertions,
    ...(normalized.evaluatorDigestPin ? { evaluatorDigestPin: normalized.evaluatorDigestPin } : {}),
    ...(normalized.inputDigestPin ? { inputDigestPin: normalized.inputDigestPin } : {}),
    contractDigest,
  }
}

/** Re-verify a recorded replay run's contract digests against current files on disk. */
export interface VerifyReplayContractOptions {
  config?: unknown
  expectedEffectivePolicyHash?: unknown
}

export function verifyReplayContract(
  run: unknown,
  task: ReplayTask | null = null,
  fallbackCwd: string = process.cwd(),
  { config = null, expectedEffectivePolicyHash = null }: VerifyReplayContractOptions = {},
): { ok: boolean; reason: string | null } {
  const record = (run ?? {}) as ReplayRunRecord
  if (expectedEffectivePolicyHash) {
    const recordedContract = record.contract as ReplayContractHashes | null | undefined
    const recordedHash = recordedContract?.effectivePolicyHash ?? record?.effectivePolicyHash ?? record?.evidence?.effectivePolicyHash ?? null
    if (!recordedHash || recordedHash !== expectedEffectivePolicyHash) {
      return { ok: false, reason: 'replay-policy-changed' }
    }
  }
  const cfg = config as { __teamState?: { replayPolicyHash?: unknown } } | null | undefined
  const teamState = cfg?.__teamState
  const currentReplayPolicyHash =
    typeof teamState?.replayPolicyHash === 'string' ? teamState.replayPolicyHash : null
  const runEvidence = record.evidence
  const runReplayPolicyHash =
    typeof runEvidence?.replayPolicyHash === 'string' ? runEvidence.replayPolicyHash : null
  if (currentReplayPolicyHash && runReplayPolicyHash && currentReplayPolicyHash !== runReplayPolicyHash) {
    return { ok: false, reason: 'replay-policy-changed' }
  }
  const contract = record.contract as ReplayContractHashes | null | undefined
  if (!contract || typeof contract !== 'object') return { ok: true, reason: null }
  const baseCwd = typeof record.cwd === 'string' && record.cwd ? record.cwd : fallbackCwd
  let current: ReplayContractHashes
  try {
    // The recorded `evaluatorDigest` is the kernel's computed value, not a
    // user pin; strip it (and the pin bookkeeping) before recomputing, or a
    // changed evaluator would be reported as an unreadable pin instead of
    // `replay-evaluator-changed`.
    const spec: Record<string, unknown> = { ...(contract as unknown as Record<string, unknown>) }
    delete spec.evaluatorDigest
    delete spec.evaluatorDigestPin
    delete spec.inputDigestPin
    delete spec.contractDigest
    current = computeContractHashes(spec, baseCwd, task ?? {
      baseline: { cmd: record.baseline?.cmd },
      candidate: { cmd: record.candidate?.cmd },
      score: record.scoreSpec ?? { type: record.score as string | null },
      minEffect: record.minEffect,
    }) as ReplayContractHashes
  } catch (err) {
    const failure = err as Error
    return { ok: false, reason: `replay-contract-unreadable(${failure.message})` }
  }
  if (contract.fixtureDigest && current.fixtureDigest !== contract.fixtureDigest) {
    return { ok: false, reason: 'replay-fixture-changed' }
  }
  if (contract.fixtureHash && current.fixtureHash !== contract.fixtureHash) {
    return { ok: false, reason: 'replay-fixture-changed' }
  }
  if (contract.evaluatorDigest && current.evaluatorDigest !== contract.evaluatorDigest) {
    return { ok: false, reason: 'replay-evaluator-changed' }
  }
  if (contract.evaluatorHash && current.evaluatorHash !== contract.evaluatorHash) {
    return { ok: false, reason: 'replay-evaluator-changed' }
  }
  if (contract.contractDigest && current.contractDigest !== contract.contractDigest) {
    return { ok: false, reason: 'replay-evaluator-contract-changed' }
  }
  return { ok: true, reason: null }
}

const SAFE_ENV = [
  // The shell and the filesystem it works in.
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
  // Locale, so output parsing does not depend on the caller's language.
  'LANG', 'LC_ALL', 'LC_CTYPE',
  // Common toolchains: a build that cannot find its JDK is a broken replay, not
  // a secure one.
  'JAVA_HOME', 'M2_HOME', 'MAVEN_HOME', 'GRADLE_USER_HOME',
  'GOROOT', 'GOPATH', 'GOBIN', 'GOFLAGS', 'NVM_DIR', 'NVM_BIN',
  'CARGO_HOME', 'RUSTUP_HOME', 'VIRTUAL_ENV', 'PIP_CACHE_DIR',
  // Windows needs these to start most programs at all.
  'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'WINDIR',
]

const LOOKS_SECRET = /(TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|PRIVATE_KEY|CREDENTIAL|AUTH|SESSION|COOKIE)/i

/**
 * Sensitive runtime variables excluded from the child environment (injection
 * hardening) but still part of the recorded environment fingerprint, so
 * changing the inherited value changes `environmentHash`/`inputDigest`.
 */
const INHERITED_ENV_WATCH = [
  'NODE_PATH',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'PYTHONHOME',
  'MAVEN_OPTS',
  'GOFLAGS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'RUBYOPT',
  'PERL5OPT',
  'BASH_ENV',
  'ZDOTDIR',
]

export function isSecretName(name: unknown): boolean {
  return typeof name === 'string' && LOOKS_SECRET.test(name)
}

export function buildReplayEnv(task: ReplayTask = {}, parent: NodeJS.ProcessEnv = process.env): { env: NodeJS.ProcessEnv; passed: string[]; explicit: string[] } {
  const env: NodeJS.ProcessEnv = {}
  const passed: string[] = []
  for (const name of SAFE_ENV) {
    if (parent[name] === undefined) continue
    if (isSecretName(name)) continue
    env[name] = parent[name]
    passed.push(name)
  }
  // An explicit opt-in is honoured even for a credential-shaped name: the
  // operator wrote it down, and a task that runs `gh` or `npm publish` may need
  // it. The run records the name, never the value.
  const allowed = (Array.isArray(task.env_allow) ? task.env_allow : []) as string[]
  for (const name of allowed) {
    if (parent[name] === undefined) continue
    env[name] = parent[name]
    if (!passed.includes(name)) passed.push(name)
  }
  const explicit: string[] = []
  for (const [name, value] of Object.entries(task.env ?? {})) {
    env[name] = String(value)
    explicit.push(name)
  }
  passed.sort()
  explicit.sort()
  return { env, passed, explicit }
}

/** Stable JSON, so the same card always hashes the same way. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

/** The hash a run records: what `validateReplayTask` normalised, not the file text. */
export function replayTaskHash(normalized: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(normalized), 'utf8')).slice(0, 12)
}

/** Full SHA-256 of the normalised task card (new binding; `taskHash` is the legacy 12-hex view). */
export function replayTaskDigest(normalized: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(normalized), 'utf8'))
}

/**
 * Full SHA-256 of a replay run record, excluding its own `runDigest` field.
 * The ledger stores the same value so editing the run file after the kernel
 * wrote it is detectable at the gate.
 */
export function replayRunDigest(run: unknown): string {
  const record = { ...((run ?? {}) as Record<string, unknown>) }
  delete record.runDigest
  return sha256Bytes(Buffer.from(canonicalJson(record), 'utf8'))
}

/** Full SHA-256 of an input snapshot (pre/post execution input binding). */
export function replayInputDigest(input: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(input), 'utf8'))
}

/** Stable definition key used by the selection guard (card copy detection). */
export function replayDefinitionKey(entry: unknown): string {
  const run = (entry ?? {}) as ReplayRunRecord
  return canonicalJson([
    run.baseline?.cmd ?? null,
    run.candidate?.cmd ?? null,
    run.score ?? null,
    run.runs ?? null,
    run.executor?.type ?? null,
    run.executor?.image ?? null,
    run.baseline?.cwd ?? null,
    run.candidate?.cwd ?? null,
  ])
}

const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']

function detectLockfileDigest(cwd: unknown): { lockfile: string; lockfileHash: string } | null {
  if (typeof cwd !== 'string' || !cwd) return null
  for (const name of LOCKFILE_CANDIDATES) {
    const file = path.join(cwd, name)
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      return { lockfile: name, lockfileHash: sha256Bytes(fs.readFileSync(file)).slice(0, 16) }
    } catch {
      /* not present */
    }
  }
  return null
}

/** A fingerprint of the machine and dependency lockfile a run happened on. */
export function environmentDigest(
  env: NodeJS.ProcessEnv = process.env,
  executor: { type?: unknown; image?: unknown } = { type: 'local' },
  {
    cwd = null,
    passed = null,
    explicit = null,
    envValues = null,
  }: {
    cwd?: unknown
    passed?: unknown
    explicit?: unknown
    envValues?: NodeJS.ProcessEnv | Record<string, string> | null
  } = {},
): EnvironmentFingerprint {
  const pathHash = sha256Bytes(Buffer.from(String(env.PATH ?? ''), 'utf8')).slice(0, 12)
  const lock = detectLockfileDigest(cwd)
  let manifestHash: string | null = null
  if (typeof cwd === 'string' && cwd) {
    try {
      const manifest = path.join(cwd, 'package.json')
      if (fs.statSync(manifest).isFile()) manifestHash = sha256Bytes(fs.readFileSync(manifest)).slice(0, 16)
    } catch {
      /* no package.json: dependency manifest is not part of this workspace */
    }
  }
  const envValuesHash =
    envValues && typeof envValues === 'object'
      ? sha256Bytes(
          Buffer.from(
            canonicalJson(
              Object.fromEntries(
                Object.entries(envValues)
                  .filter(([, value]) => typeof value === 'string')
                  .sort(([a], [b]) => a.localeCompare(b)),
              ),
            ),
            'utf8',
          ),
        ).slice(0, 16)
      : null
  const envKeysHash =
    Array.isArray(passed) || Array.isArray(explicit)
      ? sha256Bytes(
          Buffer.from(
            canonicalJson({
              passed: Array.isArray(passed) ? [...passed].sort() : [],
              explicit: Array.isArray(explicit) ? [...explicit].sort() : [],
            }),
            'utf8',
          ),
        ).slice(0, 12)
      : null
  const inheritedValues = Object.fromEntries(
    INHERITED_ENV_WATCH
      .filter((name) => typeof env[name] === 'string')
      .sort((a, b) => a.localeCompare(b))
      .map((name) => [name, env[name] as string]),
  )
  const inheritedEnvHash =
    Object.keys(inheritedValues).length > 0
      ? sha256Bytes(Buffer.from(canonicalJson(inheritedValues), 'utf8')).slice(0, 16)
      : null
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    executor: executor.type === 'docker' ? 'docker' : 'local',
    ...(executor.image ? { image: executor.image } : {}),
    pathHash,
    ...(lock ?? {}),
    ...(manifestHash ? { manifestHash } : {}),
    ...(envKeysHash ? { envKeysHash } : {}),
    ...(envValuesHash ? { envValuesHash } : {}),
    ...(inheritedEnvHash ? { inheritedEnvHash } : {}),
  }
}

/** A single value to compare: the digest of the fingerprint's own fields. */
export function environmentHash(fingerprint: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(fingerprint), 'utf8')).slice(0, 12)
}
