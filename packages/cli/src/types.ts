/**
 * Core data contracts for the nebis CLI kernel.
 *
 * Phase 2 introduces this file as the single place for the highest-traffic
 * shapes shared by storage, proposals, risk, replay, team policy and the public
 * API. The types are intentionally permissive while the per-module migration is
 * in progress: Phase 3 tightens individual modules without changing runtime
 * behaviour or the on-disk format.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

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
