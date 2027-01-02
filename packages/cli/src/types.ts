/**
 * Core data contracts for the nebis CLI kernel.
 *
 * Phase 2 introduced this file as the single place for the highest-traffic
 * shapes shared by storage, proposals, risk, replay, team policy and the public
 * API. The types started permissive during the migration; the explicit `any`
 * cleanup has since moved the shared contracts below to concrete shapes without
 * changing runtime behaviour or the on-disk format.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** An open JSON object read from disk or a host payload. Values are untrusted until narrowed. */
export type JsonObject = { [key: string]: unknown }

/**
 * Parsed CLI flags (`node:util` parseArgs values). Known flags are typed so a
 * command reads them directly; the index signature still admits an unknown
 * flag for validation paths such as `commandFlagError`.
 */
export type CliFlagValue = string | boolean | string[] | undefined

export interface CliFlags {
  scope?: string
  tool?: string
  host?: string
  pack?: string
  out?: string
  source?: string
  days?: string
  locale?: string
  mode?: string
  kind?: string
  file?: string
  reason?: string
  command?: string
  apply?: boolean
  write?: boolean
  uninstall?: boolean
  json?: boolean
  force?: boolean
  'auto-recall'?: boolean
  'allow-unsafe-local'?: boolean
  preview?: boolean
  html?: boolean
  'review-token'?: string
  dir?: string
  'trusted-policy-hash'?: string
  changed?: string[]
  skill?: string
  draft?: boolean
  'no-export'?: boolean
  title?: string
  before?: string
  after?: string
  when?: string
  'not-when'?: string
  tags?: string
  aliases?: string
  'valid-until'?: string
  ttl?: string
  action?: string
  id?: string[]
  text?: string
  'reason-codes'?: string
  context?: string
  'task-type'?: string
  path?: string
  compact?: boolean
  'expect-batch'?: string
  'expect-attempt'?: string
  check?: boolean
  done?: boolean
  cancel?: boolean
  all?: boolean
  runs?: string
  examples?: boolean
  restore?: string
  show?: string
  projects?: string
  session?: string
  delivery?: string
  'any-scope'?: boolean
  list?: boolean
  limit?: string
  emit?: string
  job?: string
  rollback?: boolean
  'no-probe'?: boolean
  verify?: boolean
  'recover-tx'?: boolean
  'repair-ledger'?: boolean
  exact?: boolean
  skills?: boolean
  'skill-admissions'?: boolean
  preset?: string
  'policy-target'?: string
  'apply-host-policy'?: boolean
  explain?: boolean
  provenance?: boolean
  sbom?: boolean
  help?: boolean
  version?: boolean
  [key: string]: CliFlagValue
}

export type SignalType = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | string

export interface Signal {
  type: SignalType
  name?: string
  count?: number
  refs?: string[]
  [key: string]: unknown
}

export interface TurnRecord {
  tool: string
  session: string
  outcome: 'success' | 'failed' | 'interrupted' | string
  signals: Signal[]
  source?: string
  ts?: string
  taskId?: string
  turn?: string
  [key: string]: unknown
}

export interface CorrectionCandidate {
  id?: string
  session?: string
  kind?: string
  claim?: string
  text?: string
  source?: string
  createdAt?: string
  [key: string]: unknown
}

export interface ScopeLayout {
  scope: 'project' | 'user' | string
  root: string
  store: string
  queue: string
  batches: string
  proposals: string
  skills: string
  memory: string
  ledger: string
  [key: string]: unknown
}

export interface LedgerEntry {
  seq?: number
  eventId?: string
  type?: string
  kind?: string
  at?: string
  prevHash?: string
  hash?: string
  [key: string]: unknown
}

export interface PendingTx {
  id?: string
  scope?: string
  startedAt?: string
  operations?: unknown[]
  [key: string]: unknown
}

export interface Proposal {
  id: string
  scope?: string
  kind?: string
  status?: string
  title?: string
  claim?: string
  body?: string
  target?: string
  evidence?: unknown[]
  patch?: { before?: string; after?: string }
  beforeHash?: string
  afterHash?: string
  replay?: unknown
  verification?: unknown
  knowledgeState?: unknown
  [key: string]: unknown
}

export interface RiskClassification {
  level?: 'low' | 'medium' | 'high' | string
  tier?: string
  reasons?: string[]
  gates?: string[]
  [key: string]: unknown
}

export interface ReplayCard {
  id?: string
  name?: string
  task?: string
  baseline?: { cmd?: string; [key: string]: unknown }
  candidate?: { cmd?: string; [key: string]: unknown }
  isolation?: string
  [key: string]: unknown
}

export interface ReplayResult {
  ok?: boolean
  status?: string
  verdict?: string
  baseline?: unknown
  candidate?: unknown
  measured?: unknown
  [key: string]: unknown
}

export interface TeamManifest {
  schema?: number
  id?: string
  name?: string
  version?: string
  description?: string | null
  publishedAt?: string | null
  policy?: TeamPolicy
  skills?: Record<string, unknown>
  provenance?: Record<string, unknown>
  resolutions?: Record<string, unknown>
  digest?: string | null
  [key: string]: unknown
}

export interface TeamPolicy {
  skills?: {
    requireDigest?: boolean
    requireSignature?: boolean
    trustedPublicKeys?: string[]
    deniedPublicKeys?: string[]
    allowedSkills?: string[]
    deniedSkills?: string[]
    staticFindings?: 'warn' | 'block' | string
    exemptions?: unknown[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface TrustReport {
  ok?: boolean
  decision?: string
  artifactDigest?: string
  policyDigest?: string
  checks?: unknown[]
  timestamp?: string
  skills?: unknown[]
  reasons?: unknown[]
  [key: string]: unknown
}

/** Stable public surface re-exported from `api.ts`. */
export interface ApiExports {
  main?: (...args: unknown[]) => unknown
  [key: string]: unknown
}

/* ------------------------------------------------------------ risk input */

/** One evidence entry cited by a proposal. */
export interface RiskEvidenceEntry {
  session?: string
  step?: number
  signal?: string
  observationId?: string
  [key: string]: unknown
}

export interface RiskReplaySelection {
  unreadable?: number
  unplaced?: number
  attempt?: number
  total?: number
  copies?: readonly unknown[]
}

export interface RiskReplayMeta {
  runId?: string
  runMissing?: boolean
  runMissingReason?: string
  hydrated?: boolean
  verdict?: string
  stale?: boolean
  verifiable?: boolean
  candidateVerified?: boolean
  taskChanged?: boolean
  taskStatus?: string
  contractChanged?: boolean
  contractReason?: string
  integrity?: 'verified' | 'legacy' | 'bad'
  integrityReason?: string | null
  verdictInconsistent?: boolean
  legacy?: boolean
  runStale?: boolean
  runAgeDays?: number | null
  foreign?: boolean
  inputChanged?: boolean
  cardMismatch?: string[]
  baselineUnscored?: boolean
  score?: string
  runs?: number
  input?: string
  passes?: { baseline?: number; candidate?: number }
  executor?: Record<string, unknown>
  executorType?: string
  selection?: RiskReplaySelection
  evaluator?: Record<string, unknown>
  test?: { significant?: boolean; pValue?: number | null; alpha?: number; [key: string]: unknown }
  stateContaminated?: boolean
  stateChanged?: boolean
  minPassDelta?: number | null
  minEffect?: number | null
  delta?: number
  se?: number
  sigma?: number
  sigmaMultiplier?: number
  scoreSpec?: Record<string, unknown>
  orderSeed?: string
}

/** The proposal fields risk classification reads; unknown proposals are still accepted. */
export interface RiskProposalLike {
  scope?: string
  action?: string
  target?: string
  claim?: string
  when?: string | null
  notWhen?: string | null
  aliases?: readonly unknown[] | null
  confidence?: string
  verification?: string
  repeatRejected?: number
  shadows?: { scope?: string; mandatory?: boolean } | null
  revives?: ReadonlyArray<{ status?: string }> | null
  duplicates?: readonly unknown[] | null
  replay?: RiskReplayMeta | null
  evidence?: readonly RiskEvidenceEntry[]
  patch?: { before?: unknown; after?: unknown } | null
  beforeAfter?: { before?: unknown; after?: unknown } | null
  [key: string]: unknown
}

export interface ObservedQueueRecord {
  session?: string
  signals?: readonly string[]
  source?: string
  correctionCategories?: Record<string, unknown> | null
  id?: string
  project?: string | null
  cwd?: string | null
  storeScope?: string
  observedAt?: string | null
  queueDay?: string | null
  recordDigest?: string | null
  [key: string]: unknown
}

/** The observed-session maps risk and reflection use as evidence. */
export interface RiskUsageContext {
  observedSessions?: readonly unknown[]
  observedSignals?: Record<string, unknown>
  observedSources?: Record<string, Record<string, unknown>>
  observedCategories?: Record<string, Record<string, Record<string, unknown>>>
  observedRecords?: Record<string, ObservedQueueRecord>
  observedRecordIndex?: Record<string, ObservedQueueRecord[]>
  observedSessionScopes?: Record<string, Array<{ storeScope?: string; project?: string | null; cwd?: string | null; queueDay?: string | null; id?: string | null }>>
  observedProject?: string | null
  observedProjectRoot?: string | null
  prunedQueueDates?: readonly string[]
  [key: string]: unknown
}
