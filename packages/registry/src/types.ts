/**
 * Shared TypeScript contracts for `@nebis/registry`.
 */

export type SkillGovernanceStatus = 'published' | 'deprecated' | 'revoked'

export interface SkillVersionHistoryEntry {
  version: string
  sha256: string
  rolledBackFrom?: string | null
  rolledBackTo?: string | null
}

export interface SkillRevocationTombstone {
  name: string
  status?: 'revoked' | 'tombstone'
  version?: string | null
  sha256?: string | null
  packageDigest?: string | null
  reason?: string | null
  since?: string | null
  revokedAt?: string | null
}

export interface SkillGovernanceEntry {
  status?: SkillGovernanceStatus
  mandatory?: boolean
  kind?: 'policy' | 'knowledge' | string
  version?: string
  sha256?: string
  packageDigest?: string
  history?: SkillVersionHistoryEntry[]
  reason?: string
  since?: string
  revokedAt?: string
  owner?: string
  consumers?: SkillConsumerSummary
  [key: string]: unknown
}

export interface StoreProblem {
  kind: string
  name: string
  detail: string
  root?: string
}

export interface SkillMeta {
  proposalId: string | null
  appliedAt: string | null
  evidenceCount: number
  evidenceKeys: string[]
  verificationTier: string
  decayStatus: string
}

export interface StoreSkillRecord {
  name: string
  text: string
  hash: string
  meta?: SkillMeta
}

export interface EvidenceRef {
  session?: string
  step?: unknown
  signal?: unknown
  [key: string]: unknown
}

export interface StoreMemoryRecord {
  id: string | null
  claim: string
  kind: string
  evidence: EvidenceRef[]
  tags?: string[]
  when?: string
  notWhen?: string
  validFrom?: string
  validUntil?: string
  ts?: string
  lifecycle?: 'active' | 'expired' | 'scheduled'
}

export interface StoreData {
  root: string
  skills: Map<string, StoreSkillRecord>
  memory: StoreMemoryRecord[]
  memoryAll: StoreMemoryRecord[]
  problems: StoreProblem[]
}

export interface ResolutionPickDecision {
  action: 'pick'
  winnerStore: string
  winnerDigest: string
  reason: string
}

export interface ResolutionSimpleDecision {
  action: 'defer' | 'deprecate'
  reason: string
}

export type ResolutionDecision = ResolutionPickDecision | ResolutionSimpleDecision

export interface LoadedResolution {
  file: string
  decisions: Record<string, ResolutionDecision>
}

export interface LineDiffOp {
  type: 'equal' | 'add' | 'del'
  text: string
  oldLine: number | null
  newLine: number | null
}

export interface LineDiffResult {
  added: number
  removed: number
  truncated: boolean
  lines: LineDiffOp[]
}

export interface ConflictCopyRef {
  store: string
  alias: string
  digest: string
  hash: string
}

export interface ConflictGroup {
  hash: string
  digest: string
  stores: string[]
  copies: ConflictCopyRef[]
}

export interface ConflictDiff extends LineDiffResult {
  from: { store: string; digest: string }
  to: { store: string; digest: string }
}

export interface ConflictItem {
  name: string
  groups: ConflictGroup[]
  diffs: ConflictDiff[]
}

export interface PublishItem {
  name: string
  text: string
  hash: string
  stores: string[]
  evidence: number
  previousStatus: SkillGovernanceStatus | null
  resolution?: 'pick'
}

export interface SkippedItem {
  name: string
  reason: string
  previousReason?: string | null
}

export interface DeprecatedItem {
  name: string
  reason: string
}

export interface DeferredItem {
  name: string
}

export interface PromotionSource {
  store: string
  evidenceCount: number
  verificationTier: string
  decayStatus: string
  validUntil: string | null
}

export interface PromotionItem {
  kind: 'skill' | 'memory'
  id: string
  claim?: string
  stores: string[]
  evidenceCount: number
  verificationTier: string
  decayStatus: string
  readiness: 'ready' | 'needs-review' | 'blocked'
  blockers: string[]
  sources: PromotionSource[]
}

export interface ClaimCandidate {
  claim: string
  stores: string[]
}

export interface ResolutionSummary {
  file?: string
  decisions: number
  applied: Array<{ name: string; action: string; winnerStore?: string; winnerDigest?: string; reason: string }>
  unresolved: string[]
  errors: Array<{ name: string; code: string }>
}

export interface PublishPlan {
  publish: PublishItem[]
  skipped: SkippedItem[]
  conflicts: ConflictItem[]
  claims: ClaimCandidate[]
  promotions: PromotionItem[]
  problems: StoreProblem[]
  deprecated: DeprecatedItem[]
  resolutions: Record<string, ResolutionDecision>
  deferred: DeferredItem[]
  keep: string[]
  resolution?: ResolutionSummary
  stores: string[]
}

export interface TeamManifest {
  schema: number
  id?: string | null
  name?: string | null
  version?: string | null
  description?: string | null
  publishedAt?: string | null
  policy?: Record<string, unknown>
  extends?: string[]
  generatedBy?: string | null
  sources?: string[]
  skills: Record<string, SkillGovernanceEntry>
  revokedVersions?: SkillRevocationTombstone[]
  tombstones?: SkillRevocationTombstone[]
  provenance?: Record<string, unknown>
  resolutions?: Record<string, ResolutionDecision>
  digest?: string | null
}

export interface ReleaseSnapshot {
  schema: number
  id: string | null | undefined
  version: string | null | undefined
  publishedAt?: string | null
  metadataHash: string
  skills: Record<string, string>
}

export interface VerifiedRelease extends ReleaseSnapshot {
  digest: string
  governance: Record<string, SkillGovernanceEntry>
  publishedAt?: string | null
  revokedVersions?: SkillRevocationTombstone[]
}

export interface ReleaseNotice {
  name: string
  status: string
  reason?: string | null
  since?: string | null
}

export interface SkillConsumerSummary {
  total: number
  upToDate: number
  outdated: string[]
}

export interface ApplyPlanResultItem {
  kind: 'skill' | 'manifest'
  name: string
  action: string
  file: string
}

export interface ApplyPlanResult {
  outDir: string
  write: boolean
  results: ApplyPlanResultItem[]
  changed: ApplyPlanResultItem[]
}

export interface ReviewDecision {
  digest: string
  decision: string
  reviewer: string
  reason?: string
}
