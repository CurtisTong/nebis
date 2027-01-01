/**
 * Evidence chain: observation resolution, snapshots and digests.
 *
 * A proposal cites queue observations by id. The queue is pruned by retention,
 * so the review surfaces need to answer two different questions without
 * pretending they are the same:
 *
 *   - does the retained queue still hold the observation this proposal cites?
 *   - what did the proposal rely on when it was filed / accepted?
 *
 * The second answer is only honest if it is frozen next to the proposal: the
 * snapshot records the source, project/store and a digest of the queue row, and
 * `evidenceDigest` binds the list. After retention removes the row, the snapshot
 * still says what was there and `evidenceStatus` says the row is gone.
 *
 * One resolver, used by the gate (`risk.ts`), the preview (`proposal.ts`),
 * independence (`evidence-trust.ts`) and the auto-merge path, so a preview can
 * never disagree with the decision it previews.
 */
import fs from 'node:fs'
import path from 'node:path'

import { canonicalJson } from './replay-contract.js'
import { sha256Bytes } from './util.js'
import { classifyEvidenceTier } from './evidence-trust.js'

export type EvidenceStatus =
  | 'complete'
  | 'incomplete'
  | 'tampered'
  | 'pruned-by-retention'
  | 'missing'
  | 'unverifiable'
  | 'not-applicable'

export interface ObservedRecordLike {
  id?: string
  session?: string
  signals?: readonly string[]
  source?: string
  correctionCategories?: Record<string, number>
  project?: string | null
  cwd?: string | null
  storeScope?: string
  observedAt?: string | null
  queueDay?: string | null
  recordDigest?: string | null
  authStatus?: 'verified' | 'invalid' | 'unsigned' | 'legacy' | 'unverifiable'
  authHostId?: string | null
  [key: string]: unknown
}

export interface EvidenceSessionScope {
  storeScope?: string
  project?: string | null
  cwd?: string | null
  queueDay?: string | null
  id?: string | null
}

export interface EvidenceUsageLike {
  observedSessions?: readonly unknown[]
  observedSignals?: Record<string, unknown>
  observedSources?: Record<string, Record<string, unknown>>
  observedCategories?: Record<string, Record<string, Record<string, unknown>>>
  observedLayerCounts?: Record<string, Record<string, Record<string, unknown>>>
  observedRecords?: Record<string, ObservedRecordLike>
  observedRecordIndex?: Record<string, ObservedRecordLike[]>
  observedSessionScopes?: Record<string, EvidenceSessionScope[]>
  observedProject?: string | null
  observedProjectRoot?: string | null
  prunedQueueDates?: readonly string[]
  [key: string]: unknown
}

export interface EvidenceEntryLike {
  session?: unknown
  step?: unknown
  signal?: unknown
  observationId?: unknown
  source?: unknown
  [key: string]: unknown
}

export interface EvidenceSnapshotEntry {
  schemaVersion: 1
  observationId?: string
  session: string | null
  step: number | null
  signal: string | null
  resolved: boolean
  reason?: string
  source?: string
  project?: string | null
  storeScope?: string | null
  observedAt?: string | null
  queueDay?: string | null
  recordDigest?: string | null
  crossProject?: boolean
  ambiguous?: boolean
}

export interface EvidenceResolution {
  index: number
  entry: EvidenceEntryLike
  observationId: string | null
  session: string | null
  step: number | null
  signal: string | null
  resolved: boolean
  reason: string | null
  record: ObservedRecordLike | null
  layers: Record<string, number>
  observed: number
  tier: string
  project: string | null
  storeScope: string | null
  crossProject: boolean
  ambiguous: boolean
  recordDigest: string | null
}

export interface EvidenceStatusResult {
  status: EvidenceStatus
  incomplete: boolean
  resolved: number
  total: number
  legacy: boolean
  resolutions: EvidenceResolution[]
  snapshot: EvidenceSnapshotEntry[]
}

export interface ResolveOptions {
  proposalScope?: string | null
  cwd?: string | null
  /** Frozen recordDigest from evidenceSnapshot for live re-verification (EVD-01). */
  expectedRecordDigest?: string | null
}

function hashText(text: string): string {
  return sha256Bytes(Buffer.from(text, 'utf8'))
}

/**
 * Fallback project binding when the caller did not supply the observed project.
 *
 * The authoritative label/root come from `views.observedSessions` (which walks
 * to the project marker). Keeping this module free of `scope.ts` avoids an
 * import cycle (`scope -> risk -> evidence-chain -> scope`); a plain resolved
 * path is enough for the fallback.
 */
export function projectRootOf(cwd: string | null | undefined): string | null {
  if (typeof cwd !== 'string' || cwd === '') return null
  try {
    return path.resolve(cwd)
  } catch {
    return null
  }
}

export function projectLabelOf(cwd: string | null | undefined): string | null {
  const root = projectRootOf(cwd)
  return root === null ? null : path.basename(root)
}

// `/tmp` and `/var` are symlinks to `/private/...` on macOS. Records may carry
// either spelling; comparing raw strings would make every project row look like
// it came from another directory.
const hostAliases = new Set<string>()
if (process.platform === 'darwin') {
  for (const name of ['/tmp', '/var']) {
    try {
      if (fs.realpathSync(name) === `/private${name}`) hostAliases.add(name)
    } catch {
      /* keep the raw path */
    }
  }
}

function hostPath(value: string): string {
  const normalized = path.normalize(value)
  const prefix = normalized.match(/^\/(?:tmp|var)(?=\/|$)/)?.[0]
  return prefix !== undefined && hostAliases.has(prefix) ? `/private${normalized}` : normalized
}

function withinProjectPath(root: string, directory: string): boolean {
  const relative = path.relative(hostPath(root), hostPath(directory))
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

/** Digest of one canonical queue row, as the snapshot records it. */
export function evidenceRecordDigest(record: unknown): string {
  return hashText(canonicalJson(record ?? null))
}

/** Digest of the frozen evidence snapshot array. */
export function evidenceDigestOf(snapshot: readonly EvidenceSnapshotEntry[] | null | undefined): string {
  return hashText(canonicalJson(Array.isArray(snapshot) ? snapshot : []))
}

/**
 * Digest of a proposal's review-relevant content.
 *
 * `status` is the bucket (`proposed`/`merged`/`rejected`/`rolled_back`) and `ts`
 * is the creation timestamp; neither is part of the decision the ledger records,
 * and the bucket changes on every move. Everything else — evidence, replay,
 * hashes, `forced`/`overrode`, `memoryId`, the claim and patch — is covered, so
 * editing a settled proposal after the fact is visible against the ledger.
 */
const PROPOSAL_DIGEST_EXCLUDE = new Set([
  'status',
  'ts',
  // Bucket timestamps move with the proposal (and operators age a merged item
  // to test T+7 retention); they are bookkeeping, not the decision content.
  'appliedAt',
  'rejectedAt',
  'rolledBackAt',
  'proposalDigest',
  // Auto-merge quarantine is kernel bookkeeping added to a pending proposal
  // after the ledger row was written; it is not part of the review decision.
  'quarantine',
])

export function proposalDigestOf(proposal: Record<string, unknown> | null | undefined): string {
  const record: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(proposal ?? {})) {
    if (PROPOSAL_DIGEST_EXCLUDE.has(key) || value === undefined) continue
    record[key] = value
  }
  return hashText(canonicalJson(record))
}

function recordMatchesProject(
  record: ObservedRecordLike,
  root: string | null,
  label: string | null,
): boolean | null {
  const project = typeof record.project === 'string' && record.project !== '' ? record.project : null
  const cwd = typeof record.cwd === 'string' && path.isAbsolute(record.cwd) ? record.cwd : null
  if (project !== null && label !== null && project !== label) return false
  if (cwd !== null && root !== null && !withinProjectPath(root, cwd)) return false
  if (project === null && cwd === null) return null
  return true
}

function recordCandidates(usage: EvidenceUsageLike, id: string): ObservedRecordLike[] {
  const index = usage.observedRecordIndex?.[id]
  if (Array.isArray(index) && index.length > 0) return index
  const records = usage.observedRecords
  if (!records || typeof records !== 'object') return []
  if (Object.hasOwn(records, id) && records[id]) return [records[id]!]
  const namespaced = Object.entries(records)
    .filter(([key, value]) => value && key.endsWith(`:${id}`))
    .map(([, value]) => value!)
  return namespaced
}

function layersFromCounts(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const layers: Record<string, number> = {}
  for (const [layer, count] of Object.entries(value as Record<string, unknown>)) {
    const number = Number(count)
    if (Number.isFinite(number) && number > 0) layers[layer] = number
  }
  return layers
}

function totalOf(layers: Record<string, number>): number {
  return Object.values(layers).reduce((sum, count) => sum + count, 0)
}

function sessionLegacyResolution(
  entry: EvidenceEntryLike,
  usage: EvidenceUsageLike,
  index: number,
  projectRoot: string | null,
  projectLabel: string | null,
  proposalScope: string | null,
): EvidenceResolution {
  const session = typeof entry.session === 'string' && entry.session !== '' ? entry.session : null
  const signal = typeof entry.signal === 'string' && entry.signal !== '' ? entry.signal : null
  const step = typeof entry.step === 'number' && Number.isFinite(entry.step) ? entry.step : null
  const base = {
    index,
    entry,
    observationId: null,
    session,
    step,
    signal,
    record: null,
    project: null,
    storeScope: null,
    crossProject: false,
    ambiguous: false,
    recordDigest: null,
  }
  if (session === null) {
    return { ...base, resolved: false, reason: 'missing', layers: {}, observed: 0, tier: 'unseen' }
  }
  const sessions = Array.isArray(usage.observedSessions) ? usage.observedSessions : []
  if (!sessions.includes(session)) {
    return { ...base, resolved: false, reason: 'not-observed', layers: {}, observed: 0, tier: 'unseen' }
  }
  const scopes = usage.observedSessionScopes?.[session]
  if (Array.isArray(scopes) && scopes.length > 0) {
    const bound = scopes.some((scope) => {
      // A legacy session citation in the same store belongs to this proposal
      // even when the checkout was relocated (the recorded project/cwd are
      // historical). A user-scope proposal is cross-project by definition, so a
      // user-store row resolves for it regardless of the project it ran in;
      // project proposals citing user-store rows still keep their project
      // binding below.
      const sameStore =
        proposalScope !== null &&
        scope.storeScope === proposalScope &&
        (scope.storeScope !== 'user' || proposalScope === 'user')
      if (sameStore) return true
      const record: ObservedRecordLike = {
        project: scope.project ?? null,
        cwd: scope.cwd ?? null,
        storeScope: scope.storeScope,
      }
      const matches = recordMatchesProject(record, projectRoot, projectLabel)
      // A row in the current store's project queue belongs to this project even
      // when it predates the `project` tag.
      return matches === true || (matches === null && scope.storeScope === 'project')
    })
    if (!bound) {
      return {
        ...base,
        resolved: false,
        reason: 'project-mismatch',
        crossProject: true,
        layers: {},
        observed: 0,
        tier: 'unseen',
      }
    }
  }
  const signals = usage.observedSignals?.[session]
  if (Array.isArray(signals) && signal !== null && !signals.includes(signal)) {
    return { ...base, resolved: false, reason: 'signal-unobserved', layers: {}, observed: 0, tier: 'unseen' }
  }
  const layers = layersFromCounts(usage.observedLayerCounts?.[session]?.[signal ?? ''])
  const observed = totalOf(layers)
  if (typeof entry.source === 'string' && entry.source !== '') {
    const sources = usage.observedSources?.[session]?.[signal ?? '']
    if (Array.isArray(sources) && sources.length > 0 && !sources.includes(entry.source)) {
      return { ...base, resolved: false, reason: 'source-mismatch', layers: {}, observed: 0, tier: 'unseen' }
    }
  }
  return {
    ...base,
    resolved: true,
    reason: null,
    layers,
    observed,
    tier: classifyEvidenceTier({ layers, observed }),
  }
}

/** Resolve one evidence entry against the retained observations. */
export function resolveEvidenceEntry(
  entry: EvidenceEntryLike,
  usage: EvidenceUsageLike | null | undefined,
  { proposalScope = null, cwd = null, expectedRecordDigest = null }: ResolveOptions = {},
): EvidenceResolution {
  const safeUsage: EvidenceUsageLike = usage ?? {}
  const root = safeUsage.observedProjectRoot ?? projectRootOf(cwd)
  const label = safeUsage.observedProject ?? projectLabelOf(cwd)
  const id = typeof entry?.observationId === 'string' && entry.observationId !== '' ? entry.observationId : null
  const session = typeof entry?.session === 'string' && entry.session !== '' ? entry.session : null
  const signal = typeof entry?.signal === 'string' && entry.signal !== '' ? entry.signal : null
  const step = typeof entry?.step === 'number' && Number.isFinite(entry.step) ? entry.step : null
  if (id === null) {
    return sessionLegacyResolution(entry, safeUsage, 0, root, label, proposalScope)
  }
  const candidates = recordCandidates(safeUsage, id)
  const base = {
    entry,
    observationId: id,
    session,
    step,
    signal,
    record: null,
    layers: {},
    observed: 0,
    tier: 'unseen',
    project: null,
    storeScope: null,
    crossProject: false,
    ambiguous: false,
    recordDigest: null,
  }
  if (candidates.length === 0) {
    return { ...base, index: 0, resolved: false, reason: 'missing' }
  }
  if (candidates.length > 1) {
    return { ...base, index: 0, resolved: false, reason: 'ambiguous', ambiguous: true }
  }
  const record = candidates[0]!
  const storeScope = typeof record.storeScope === 'string' ? record.storeScope : null
  const project = typeof record.project === 'string' ? record.project : null
  const sameStore = storeScope !== null && proposalScope !== null && storeScope === proposalScope
  // A user-store row aggregates several repositories, so citing it from another
  // project must not satisfy that project's evidence gate. A user-scope
  // proposal is not bound to a repository, so its own store is authoritative.
  // The project's own store is bound to the current project by construction.
  const needsProjectCheck = !sameStore || (storeScope === 'user' && proposalScope !== 'user')
  if (needsProjectCheck) {
    const matches = recordMatchesProject(record, root, label)
    if (matches === false) {
      return {
        ...base,
        index: 0,
        resolved: false,
        reason: 'project-mismatch',
        crossProject: true,
        record,
        project,
        storeScope,
        recordDigest: typeof record.recordDigest === 'string' ? record.recordDigest : null,
      }
    }
  }
  if (record.session !== entry.session) {
    return { ...base, index: 0, resolved: false, reason: 'session-mismatch', record, project, storeScope }
  }
  const produced = Array.isArray(record.signals) ? record.signals : []
  if (signal === null || !produced.includes(signal)) {
    return { ...base, index: 0, resolved: false, reason: 'signal-mismatch', record, project, storeScope }
  }
  if (typeof entry.source === 'string' && entry.source !== '' && record.source !== entry.source) {
    return { ...base, index: 0, resolved: false, reason: 'source-mismatch', record, project, storeScope }
  }
  const liveDigest = typeof record.recordDigest === 'string' ? record.recordDigest : null
  // EVD-02: reject observations whose queue HMAC authentication failed or
  // whose privileged source lacks a valid signature in an HMAC-enabled store.
  if (record.authStatus === 'invalid') {
    return {
      ...base,
      index: 0,
      resolved: false,
      reason: 'auth-invalid',
      record,
      project,
      storeScope,
      recordDigest: liveDigest,
    }
  }
  if (record.authStatus === 'unsigned') {
    return {
      ...base,
      index: 0,
      resolved: false,
      reason: 'auth-unsigned',
      record,
      project,
      storeScope,
      recordDigest: liveDigest,
    }
  }
  if (record.authStatus === 'unverifiable') {
    return {
      ...base,
      index: 0,
      resolved: false,
      reason: 'auth-unverifiable',
      record,
      project,
      storeScope,
      recordDigest: liveDigest,
    }
  }
  // EVD-01: real-time recordDigest re-verification against the frozen snapshot.
  // If the underlying queue row was modified after the proposal froze its digest,
  // reject the evidence instead of accepting a tampered record.
  if (typeof expectedRecordDigest === 'string' && expectedRecordDigest !== '') {
    if (!liveDigest || liveDigest !== expectedRecordDigest) {
      return {
        ...base,
        index: 0,
        resolved: false,
        reason: 'record-digest-mismatch',
        record,
        project,
        storeScope,
        recordDigest: liveDigest,
      }
    }
  }
  const layers: Record<string, number> = { [record.source ?? 'unknown']: 1 }
  return {
    ...base,
    index: 0,
    resolved: true,
    reason: null,
    record,
    layers,
    observed: 1,
    tier: classifyEvidenceTier({ layers, observed: 1 }),
    project,
    storeScope,
    recordDigest: liveDigest,
  }
}

/** Find the frozen snapshot entry matching an evidence item (by observationId). */
export function matchingSnapshotEntry(
  proposal: Record<string, unknown> | null | undefined,
  entry: EvidenceEntryLike,
  index: number,
): EvidenceSnapshotEntry | null {
  const snapshot = Array.isArray(proposal?.evidenceSnapshot)
    ? (proposal.evidenceSnapshot as EvidenceSnapshotEntry[])
    : []
  if (snapshot.length === 0) return null
  const id = typeof entry?.observationId === 'string' && entry.observationId !== '' ? entry.observationId : null
  if (id !== null) {
    const byId = snapshot.find((item) => item?.observationId === id)
    if (byId) return byId
  }
  const atIndex = snapshot[index]
  if (atIndex && (!id || atIndex.observationId === id)) return atIndex
  return null
}

/** Resolve every evidence entry of a proposal. */
export function resolveEvidence(
  proposal: Record<string, unknown> | null | undefined,
  usage: EvidenceUsageLike | null | undefined,
  options: ResolveOptions = {},
): EvidenceResolution[] {
  const entries = Array.isArray(proposal?.evidence) ? (proposal.evidence as EvidenceEntryLike[]) : []
  return entries.map((entry, index) => {
    const frozen = matchingSnapshotEntry(proposal, entry, index)
    const expectedRecordDigest =
      options.expectedRecordDigest !== undefined
        ? options.expectedRecordDigest
        : (frozen?.resolved === true && typeof frozen.recordDigest === 'string' ? frozen.recordDigest : null)
    return {
      ...resolveEvidenceEntry(entry, usage, { ...options, expectedRecordDigest }),
      index,
    }
  })
}

function snapshotDateOf(snapshot: EvidenceSnapshotEntry): string | null {
  if (typeof snapshot.queueDay === 'string' && snapshot.queueDay !== '') return snapshot.queueDay.slice(0, 10)
  if (typeof snapshot.observedAt === 'string' && snapshot.observedAt !== '') {
    const at = Date.parse(snapshot.observedAt)
    if (Number.isFinite(at)) return new Date(at).toISOString().slice(0, 10)
  }
  return null
}

/**
 * Classify the evidence state for review surfaces.
 *
 * `pruned-by-retention` is only claimed when the ledger recorded a
 * `gc:queue-pruned` event for the snapshot's queue day; a hand-deleted row is
 * `missing`, and a store with no retained observations at all is `unverifiable`.
 */
export function evidenceStatusOf(
  proposal: Record<string, unknown> | null | undefined,
  usage: EvidenceUsageLike | null | undefined,
  options: ResolveOptions = {},
): EvidenceStatusResult {
  const entries = Array.isArray(proposal?.evidence) ? (proposal.evidence as EvidenceEntryLike[]) : []
  const snapshot: EvidenceSnapshotEntry[] = Array.isArray(proposal?.evidenceSnapshot)
    ? (proposal.evidenceSnapshot as EvidenceSnapshotEntry[])
    : []
  const legacy = !Array.isArray(proposal?.evidenceSnapshot)
  if (entries.length === 0) {
    return { status: 'not-applicable', incomplete: false, resolved: 0, total: 0, legacy, resolutions: [], snapshot }
  }
  if (!usage) {
    // No live view supplied: fall back to what the proposal recorded, never to
    // an assumption that the rows are still there.
    const stored = typeof proposal?.evidenceStatus === 'string'
      ? proposal.evidenceStatus
      : typeof proposal?.acceptedEvidenceStatus === 'string'
        ? proposal.acceptedEvidenceStatus
        : null
    if (stored !== null && ['complete', 'incomplete', 'tampered', 'pruned-by-retention', 'missing', 'unverifiable'].includes(stored)) {
      const resolved = stored === 'complete' ? entries.length : 0
      return {
        status: stored as EvidenceStatus,
        incomplete: stored !== 'complete',
        resolved,
        total: entries.length,
        legacy,
        resolutions: [],
        snapshot,
      }
    }
    if (legacy) {
      // No snapshot and no live view supplied: this is the pre-snapshot API
      // shape. Callers that render evidence (show/list/knowledge) always pass
      // the retained observations and recompute; a direct pure call keeps the
      // historical "evidence exists" answer and flags it as legacy.
      return { status: 'complete', incomplete: false, resolved: entries.length, total: entries.length, legacy: true, resolutions: [], snapshot }
    }
    // A frozen snapshot without a live view: its own resolved flags are the
    // honest answer (no pruning can be inferred here, only what was recorded).
    const frozenResolved = snapshot.filter((entry) => entry?.resolved === true).length
    if (snapshot.length === entries.length) {
      if (frozenResolved === entries.length) {
        return { status: 'complete', incomplete: false, resolved: frozenResolved, total: entries.length, legacy, resolutions: [], snapshot }
      }
      return {
        status: frozenResolved === 0 ? 'missing' : 'incomplete',
        incomplete: true,
        resolved: frozenResolved,
        total: entries.length,
        legacy,
        resolutions: [],
        snapshot,
      }
    }
    return {
      status: 'missing',
      incomplete: true,
      resolved: 0,
      total: entries.length,
      legacy,
      resolutions: [],
      snapshot,
    }
  }
  const resolutions = resolveEvidence(proposal, usage, options)
  const resolved = resolutions.filter((entry) => entry.resolved).length
  const total = resolutions.length
  if (resolutions.some((entry) => entry.reason === 'record-digest-mismatch' || entry.reason === 'auth-invalid')) {
    return { status: 'tampered', incomplete: true, resolved, total, legacy, resolutions, snapshot }
  }
  if (resolutions.some((entry) => entry.reason === 'auth-unverifiable')) {
    return { status: 'unverifiable', incomplete: true, resolved, total, legacy, resolutions, snapshot }
  }
  if (resolved === total) {
    return { status: 'complete', incomplete: false, resolved, total, legacy, resolutions, snapshot }
  }
  if (resolved > 0) {
    return { status: 'incomplete', incomplete: true, resolved, total, legacy, resolutions, snapshot }
  }
  const pruned = new Set<string>(Array.isArray(usage.prunedQueueDates) ? usage.prunedQueueDates : [])
  const byId = new Map<string, EvidenceSnapshotEntry>()
  for (const item of snapshot) {
    if (typeof item.observationId === 'string') byId.set(item.observationId, item)
  }
  const prunedAll = resolutions.every((resolution) => {
    const frozen = byId.get(resolution.observationId ?? '') ?? snapshot[resolution.index]
    if (!frozen) return false
    const date = snapshotDateOf(frozen)
    return date !== null && pruned.has(date)
  })
  if (prunedAll) {
    return { status: 'pruned-by-retention', incomplete: true, resolved, total, legacy, resolutions, snapshot }
  }
  const retained = (Array.isArray(usage.observedSessions) && usage.observedSessions.length > 0) ||
    (usage.observedRecordIndex && Object.keys(usage.observedRecordIndex).length > 0)
  if (!retained) {
    return { status: 'unverifiable', incomplete: true, resolved, total, legacy, resolutions, snapshot }
  }
  return { status: 'missing', incomplete: true, resolved, total, legacy, resolutions, snapshot }
}

/** Freeze what the proposal cited, as it resolved at this moment. */
export function snapshotEvidence(
  proposal: Record<string, unknown> | null | undefined,
  usage: EvidenceUsageLike | null | undefined,
  options: ResolveOptions = {},
): EvidenceSnapshotEntry[] {
  const resolutions = resolveEvidence(proposal, usage, options)
  return resolutions.map((resolution): EvidenceSnapshotEntry => {
    const entry = resolution.entry
    const base: EvidenceSnapshotEntry = {
      schemaVersion: 1,
      ...(resolution.observationId ? { observationId: resolution.observationId } : {}),
      session: resolution.session,
      step: resolution.step,
      signal: resolution.signal,
      resolved: resolution.resolved,
    }
    if (!resolution.resolved) {
      return {
        ...base,
        reason: resolution.reason ?? 'missing',
        ...(resolution.crossProject ? { crossProject: true } : {}),
        ...(resolution.ambiguous ? { ambiguous: true } : {}),
      }
    }
    const record = resolution.record
    return {
      ...base,
      ...(record?.source ? { source: record.source } : {}),
      ...(resolution.project !== null ? { project: resolution.project } : {}),
      ...(resolution.storeScope !== null ? { storeScope: resolution.storeScope } : {}),
      ...(record?.observedAt ? { observedAt: record.observedAt } : {}),
      ...(record?.queueDay ? { queueDay: record.queueDay } : {}),
      ...(resolution.recordDigest ? { recordDigest: resolution.recordDigest } : {}),
    }
  })
}

/**
 * Look up the single retained observation for an id.
 *
 * Returns `null` when the id is absent or ambiguous; callers that need to fail
 * closed on duplicates check `observedRecordCandidates`.
 */
export function lookupObservedRecord(
  usage: EvidenceUsageLike | null | undefined,
  id: string,
): ObservedRecordLike | null {
  if (!usage || typeof id !== 'string' || id === '') return null
  const candidates = recordCandidates(usage, id)
  return candidates.length === 1 ? candidates[0]! : null
}

export function observedRecordCandidates(
  usage: EvidenceUsageLike | null | undefined,
  id: string,
): ObservedRecordLike[] {
  if (!usage || typeof id !== 'string' || id === '') return []
  return recordCandidates(usage, id)
}
