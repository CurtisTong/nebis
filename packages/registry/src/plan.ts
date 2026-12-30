import fs from 'node:fs'
import path from 'node:path'

import { RegistryError, SKILL_NAME, skillHash, unusable } from './store.js'
import type {
  ClaimCandidate,
  ConflictDiff,
  ConflictGroup,
  ConflictItem,
  DeferredItem,
  DeprecatedItem,
  EvidenceRef,
  LineDiffOp,
  LineDiffResult,
  LoadedResolution,
  PromotionItem,
  PromotionSource,
  PublishItem,
  PublishPlan,
  ResolutionDecision,
  ResolutionSummary,
  SkillGovernanceEntry,
  SkillMeta,
  SkippedItem,
  StoreData,
  StoreMemoryRecord,
  StoreProblem,
  TeamManifest,
} from './types.js'

/**
 * What a registry publishes, and why it refuses to publish the rest.
 *
 * The rule mirrors the one the kernel already applies to promotion: a rule is
 * worth widening only if more than one project arrived at it independently. For
 * a skill the evidence is stronger — the bodies must be byte-identical, not
 * merely similar — because a team skill is loaded by everyone and a subtle
 * difference between two projects' copies is how a "shared" rule becomes a rule
 * nobody can reason about.
 *
 * Nothing here writes. `plan` produces the decisions and the reasons, so a human
 * can read them before anything is published.
 */

import { SCHEMA } from './plan-manifest.js'
export { SCHEMA, bumpSkillVersion, buildManifest, snapshot, releaseDigest, manifestText } from './plan-manifest.js'
export const MANIFEST = 'nebis-team.json'

export const DEFAULT_MIN_STORES = 2
export const OWNER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export class ResolutionInputError extends RegistryError {
  constructor(message: string) {
    super(message)
    this.code = 2
  }
}

export class ResolutionBlockedError extends RegistryError {
  constructor(message: string) {
    super(message)
    this.code = 5
  }
}

const DIGEST = /^sha256:[a-f0-9]{64}$/
const RESOLUTION_ACTIONS = new Set(['pick', 'defer', 'deprecate'])
const TIER_RANK: Record<string, number> = { T0: 0, T1: 1, T2: 2, T3: 3 }
// SPEC-11 §3.2: post-read-failing / expired > conflicting > warning > healthy > unknown.
const DECAY_RANK: Record<string, number> = { unknown: 0, healthy: 1, warning: 2, conflicting: 3, expired: 4, 'post-read-failing': 5 }

export function storeAlias(store: string): string {
  const base = path.basename(store)
  return base === '.nebis' ? path.basename(path.dirname(store)) : base
}

export function normalizeClaim(text: unknown): string {
  return String(text ?? '').trim().normalize('NFKC').replace(/\s+/gu, ' ').replace(/[。.!?]+$/u, '').toLowerCase()
}

/** Deterministic line-level LCS diff used by conflict reports (pure, zero deps). */
export function lineDiff(fromText: unknown, toText: unknown, maxLines = 200): LineDiffResult {
  const a = String(fromText ?? '').split('\n')
  const b = String(toText ?? '').split('\n')
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const ops: LineDiffOp[] = []
  for (let i = 0; i < pre; i += 1) ops.push({ type: 'equal', text: a[i], oldLine: i + 1, newLine: i + 1 })
  if (midA.length * midB.length > 4_000_000) {
    for (let i = 0; i < midA.length; i += 1) ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null })
    for (let j = 0; j < midB.length; j += 1) ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 })
  } else {
    const m = midA.length
    const n = midB.length
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'equal', text: midA[i], oldLine: pre + i + 1, newLine: pre + j + 1 })
        i += 1
        j += 1
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null })
        i += 1
      } else {
        ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 })
        j += 1
      }
    }
    while (i < m) { ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null }); i += 1 }
    while (j < n) { ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 }); j += 1 }
  }
  for (let k = 0; k < suf; k += 1) {
    const oldIndex = a.length - suf + k
    const newIndex = b.length - suf + k
    ops.push({ type: 'equal', text: a[oldIndex], oldLine: oldIndex + 1, newLine: newIndex + 1 })
  }
  const added = ops.filter((op) => op.type === 'add').length
  const removed = ops.filter((op) => op.type === 'del').length
  return {
    added,
    removed,
    truncated: ops.length > maxLines,
    lines: ops.slice(0, maxLines),
  }
}

/** Parse and validate `--resolution <file>` (schema 1) without touching any store. */
export function loadResolution(file: unknown, { cwd = process.cwd() }: { cwd?: string } = {}): LoadedResolution {
  if (typeof file !== 'string' || !file.trim()) throw new ResolutionInputError('--resolution requires a file path')
  const resolved = path.resolve(cwd, file)
  let stat: fs.Stats
  try { stat = fs.lstatSync(resolved) } catch { throw new ResolutionInputError(`resolution file not found: ${file}`) }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ResolutionInputError('resolution file must be a regular file')
  let parsed: unknown
  try { parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) } catch { throw new ResolutionInputError('resolution file is not valid JSON') }
  const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  if (!raw ||
      Object.keys(raw).some((key) => !['schema', 'decisions'].includes(key)) || raw.schema !== 1 ||
      !raw.decisions || typeof raw.decisions !== 'object' || Array.isArray(raw.decisions)) {
    throw new ResolutionInputError('resolution file must be { schema: 1, decisions: { ... } }')
  }
  const decisions: Record<string, ResolutionDecision> = {}
  for (const [name, rawDecision] of Object.entries(raw.decisions as Record<string, unknown>)) {
    if (!SKILL_NAME.test(name)) throw new ResolutionInputError(`invalid skill name in resolution: ${name}`)
    if (!rawDecision || typeof rawDecision !== 'object' || Array.isArray(rawDecision)) {
      throw new ResolutionInputError(`invalid resolution decision for ${name}`)
    }
    const decision = rawDecision as Record<string, unknown>
    const keys = Object.keys(decision)
    if (keys.some((key) => !['action', 'winnerStore', 'winnerDigest', 'reason'].includes(key))) {
      throw new ResolutionInputError(`unknown field in resolution decision for ${name}`)
    }
    if (typeof decision.action !== 'string' || !RESOLUTION_ACTIONS.has(decision.action)) {
      throw new ResolutionInputError(`invalid resolution action for ${name}`)
    }
    if (typeof decision.reason !== 'string' || !decision.reason.trim() || decision.reason.trim().length > 300) {
      throw new ResolutionInputError(`resolution ${name} needs a non-empty reason (max 300 chars)`)
    }
    if (decision.action === 'pick') {
      if (typeof decision.winnerStore !== 'string' || !decision.winnerStore.trim() ||
          typeof decision.winnerDigest !== 'string' || !DIGEST.test(decision.winnerDigest)) {
        throw new ResolutionInputError(`resolution pick for ${name} requires winnerStore and sha256 winnerDigest`)
      }
      decisions[name] = {
        action: 'pick',
        winnerStore: decision.winnerStore.trim(),
        winnerDigest: decision.winnerDigest,
        reason: decision.reason.trim(),
      }
    } else {
      if (decision.winnerStore !== undefined || decision.winnerDigest !== undefined) {
        throw new ResolutionInputError(`resolution ${decision.action} for ${name} must not set winnerStore or winnerDigest`)
      }
      decisions[name] = { action: decision.action as 'defer' | 'deprecate', reason: decision.reason.trim() }
    }
  }
  return { file: resolved, decisions }
}

function evidenceKeys(entries: readonly { evidence?: EvidenceRef[] }[]): Set<string> {
  const keys = new Set<string>()
  for (const entry of entries) {
    for (const item of Array.isArray(entry?.evidence) ? entry.evidence : []) {
      if (item && typeof item === 'object' && typeof item.session === 'string') {
        keys.add(JSON.stringify([item.session, item.step ?? null, item.signal ?? null]))
      }
    }
  }
  return keys
}

function bestTier(tiers: readonly string[]): string {
  return tiers.reduce((best, tier) => (TIER_RANK[tier] ?? 0) > (TIER_RANK[best] ?? 0) ? tier : best, 'T0')
}

function worstDecay(statuses: readonly string[]): string {
  // `unknown` is the lowest severity in DECAY_RANK, so the fold must start
  // there; starting at `healthy` would make an all-unknown set report healthy.
  return statuses.reduce(
    (worst, status) => (DECAY_RANK[status] ?? 0) > (DECAY_RANK[worst] ?? 0) ? status : worst,
    'unknown',
  )
}

function readinessOf({ sources, blockers, storeCount, minStores, verificationTier }: {
  sources: readonly PromotionSource[]
  blockers: readonly string[]
  storeCount: number
  minStores: number
  verificationTier: string
}): 'ready' | 'needs-review' | 'blocked' {
  if (blockers.length > 0) return 'blocked'
  if (storeCount >= minStores && sources.every((source) => source.decayStatus === 'healthy') &&
      verificationTier !== 'T0') return 'ready'
  return 'needs-review'
}

function expiringSoon(validUntil: unknown, today: string): boolean {
  if (typeof validUntil !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) return false
  const end = Date.parse(`${validUntil}T00:00:00Z`)
  const now = Date.parse(`${today}T00:00:00Z`)
  return Number.isFinite(end) && Number.isFinite(now) && end >= now && end - now <= 7 * 86400000
}

/**
 * Previous governance decisions that must survive a republish.
 *
 * A registry that regenerates its manifest from stores alone would resurrect a
 * skill the team revoked: it is still in the stores that produced it, so the
 * collection step finds it again and a fresh manifest says `published`. That is
 * the one mistake this file exists to prevent.
 */
export function previousGovernance(outDir: string): TeamManifest | null {
  const file = path.join(outDir, MANIFEST)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw new RegistryError(`invalid ${MANIFEST}`)
  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new RegistryError(`cannot read ${MANIFEST}`)
  }
  const parsed = parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)
    ? (parsedRaw as Record<string, unknown>)
    : null
  // 损坏的治理记录不能当成首次发布，否则可能恢复已撤销的技能。
  if (!parsed || parsed.schema !== SCHEMA || (parsed.skills !== undefined &&
      (!parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills))) ||
      (parsed.resolutions !== undefined &&
        (!parsed.resolutions || typeof parsed.resolutions !== 'object' || Array.isArray(parsed.resolutions)))) {
    throw new RegistryError(`invalid ${MANIFEST}`)
  }
  const skills: Record<string, SkillGovernanceEntry> = {}
  for (const [name, state] of Object.entries((parsed.skills as Record<string, unknown> | undefined) ?? {})) {
    const value = typeof state === 'string'
      ? ({ status: state } as SkillGovernanceEntry)
      : state && typeof state === 'object' && !Array.isArray(state)
        ? (state as SkillGovernanceEntry)
        : null
    if (!SKILL_NAME.test(name) || !value ||
        !['published', 'deprecated', 'revoked'].includes(value.status ?? 'published') ||
        (value.owner !== undefined && (typeof value.owner !== 'string' || !OWNER_PATTERN.test(value.owner)))) {
      throw new RegistryError(`invalid governance for ${name}`)
    }
    skills[name] = value
  }
  return {
    schema: SCHEMA,
    id: typeof parsed.id === 'string' ? parsed.id : null,
    name: typeof parsed.name === 'string' ? parsed.name : null,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    description: typeof parsed.description === 'string' ? parsed.description : null,
    // Carried so an unchanged republish keeps its timestamp and writes nothing:
    // dropping it here made every run look like a change.
    publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : null,
    generatedBy: typeof parsed.generatedBy === 'string' ? parsed.generatedBy : null,
    sources: Array.isArray(parsed.sources) ? (parsed.sources as string[]) : [],
    skills,
    ...(Array.isArray(parsed.revokedVersions)
      ? { revokedVersions: (parsed.revokedVersions as unknown[]).filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { name?: unknown }).name === 'string')) as never }
      : {}),
    ...(Array.isArray(parsed.tombstones)
      ? { tombstones: (parsed.tombstones as unknown[]).filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { name?: unknown }).name === 'string')) as never }
      : {}),
    provenance: parsed.provenance && typeof parsed.provenance === 'object' && !Array.isArray(parsed.provenance)
      ? (parsed.provenance as Record<string, unknown>) : {},
    resolutions: (parsed.resolutions as Record<string, ResolutionDecision> | undefined) ?? {},
    digest: typeof parsed.digest === 'string' ? parsed.digest : null,
    ...(parsed.policy && typeof parsed.policy === 'object' && !Array.isArray(parsed.policy)
      ? { policy: parsed.policy as Record<string, unknown> } : {}),
    ...(Array.isArray(parsed.extends) ? { extends: parsed.extends as string[] } : {}),
  }
}

interface SkillCopyEntry {
  root: string
  hash: string
  text: string
  meta: SkillMeta
}

interface MemoryStoreBucket {
  root: string
  active: StoreMemoryRecord[]
  expired: StoreMemoryRecord[]
  scheduled: StoreMemoryRecord[]
}

interface MemoryGroup {
  key: string
  claim: string | null
  stores: Map<string, MemoryStoreBucket>
}

export function planPublish({ stores, previous = null, allow = [], deny = [], minStores = DEFAULT_MIN_STORES, resolution = null, outDir: _outDir = null }: {
  stores: readonly StoreData[]
  previous?: TeamManifest | null
  allow?: readonly string[]
  deny?: readonly string[]
  minStores?: number
  resolution?: LoadedResolution | null
  outDir?: string | null
}): PublishPlan {
  const allowSet = new Set<string>(allow)
  const denySet = new Set<string>(deny)
  const governed: Record<string, SkillGovernanceEntry> = previous?.skills ?? {}
  const today = new Date().toISOString().slice(0, 10)

  const canonical = (root: string): string => {
    try {
      return fs.realpathSync(root)
    } catch {
      return path.resolve(root)
    }
  }

  const storesByRoot = new Map<string, StoreData>(stores.map((store) => [canonical(store.root), store]))
  const byName = new Map<string, { name: string; copies: SkillCopyEntry[] }>()
  for (const store of stores) {
    const root = canonical(store.root)
    for (const skill of store.skills.values()) {
      const entry = byName.get(skill.name) ?? { name: skill.name, copies: [] }
      entry.copies.push({
        root,
        hash: skill.hash,
        text: skill.text,
        meta: skill.meta ?? { proposalId: null, appliedAt: null, evidenceCount: 0, evidenceKeys: [], verificationTier: 'T0', decayStatus: 'warning' },
      })
      byName.set(skill.name, entry)
    }
  }

  const publish: PublishItem[] = []
  const skipped: SkippedItem[] = []
  const conflicts: ConflictItem[] = []
  const deferred: DeferredItem[] = []
  const keep: string[] = []

  const unreadableSkills = new Map<string, Map<string, StoreProblem>>()
  for (const store of stores) {
    const root = canonical(store.root)
    for (const problem of store.problems ?? []) {
      if (problem.kind !== 'unreadable-skill' && problem.kind !== 'unusable-skill') continue
      if (typeof problem.name !== 'string' || !SKILL_NAME.test(problem.name)) continue
      const byRoot = unreadableSkills.get(problem.name) ?? new Map<string, StoreProblem>()
      if (!byRoot.has(root)) byRoot.set(root, problem)
      unreadableSkills.set(problem.name, byRoot)
    }
  }

  for (const name of [...byName.keys()].sort()) {
    const entry = byName.get(name)!
    const previousStatus = governed[name]?.status
    if (denySet.has(name)) {
      skipped.push({ name, reason: 'denied-by-operator' })
      continue
    }
    const hashes = [...new Set(entry.copies.map((copy) => copy.hash))].sort()
    if (previousStatus === 'revoked' && !allowSet.has(name)) {
      // A revoked name stays blocked for the same/unbumped body (no sha256
      // match or unchanged content), but a genuinely new version may publish
      // while the old version's tombstone is preserved (REVOCATION-003).
      const priorSha = typeof governed[name]?.sha256 === 'string' ? governed[name].sha256 : null
      const isNewVersion = priorSha !== null && hashes.length === 1 && hashes[0] !== priorSha
      if (!isNewVersion) {
        skipped.push({ name, reason: 'revoked-in-previous-manifest', previousReason: governed[name]?.reason ?? null })
        continue
      }
    }
    if (hashes.length > 1) {
      const groupsWithText = hashes.map((hash) => ({
        hash,
        text: entry.copies.find((copy) => copy.hash === hash)!.text,
        copies: entry.copies.filter((copy) => copy.hash === hash).map((copy) => ({
          store: copy.root,
          alias: storeAlias(copy.root),
          digest: `sha256:${copy.hash}`,
          hash: copy.hash.slice(0, 12),
        })),
      }))
      const groups: ConflictGroup[] = groupsWithText.map((group) => ({
        hash: group.hash.slice(0, 12),
        digest: `sha256:${group.hash}`,
        stores: group.copies.map((copy) => copy.store),
        copies: group.copies,
      }))
      const diffs: ConflictDiff[] = []
      for (let i = 1; i < groupsWithText.length; i += 1) {
        const from = groupsWithText[i - 1]
        const to = groupsWithText[i]
        diffs.push({
          from: { store: from.copies[0].store, digest: `sha256:${from.hash}` },
          to: { store: to.copies[0].store, digest: `sha256:${to.hash}` },
          ...lineDiff(from.text, to.text),
        })
      }
      conflicts.push({ name, groups, diffs })
      continue
    }
    const distinctStores = new Set(entry.copies.map((copy) => copy.root))
    if (distinctStores.size < minStores && !allowSet.has(name)) {
      skipped.push({
        name,
        reason: `seen-in-${distinctStores.size}-store(s), needs ${minStores}`,
      })
      continue
    }
    publish.push({
      name,
      text: entry.copies[0].text,
      hash: entry.copies[0].hash.slice(0, 12),
      stores: [...distinctStores].sort(),
      evidence: distinctStores.size,
      previousStatus: previousStatus ?? null,
    })
  }

  const memoryGroups = new Map<string, MemoryGroup>()
  for (const store of stores) {
    const root = canonical(store.root)
    const rows = Array.isArray(store.memoryAll)
      ? store.memoryAll
      : store.memory.map((entry) => ({ ...entry, lifecycle: 'active' as const }))
    for (const entry of rows) {
      if (!entry || typeof entry.claim !== 'string') continue
      const key = normalizeClaim(entry.claim)
      if (!key) continue
      const group = memoryGroups.get(key) ?? { key, claim: null, stores: new Map<string, MemoryStoreBucket>() }
      if (!group.claim && entry.lifecycle === 'active') group.claim = entry.claim
      if (!group.claim) group.claim = entry.claim
      const record = group.stores.get(root) ?? { root, active: [], expired: [], scheduled: [] }
      const lifecycle = entry.lifecycle === 'expired' || entry.lifecycle === 'scheduled' ? entry.lifecycle : 'active'
      record[lifecycle].push(entry)
      group.stores.set(root, record)
      memoryGroups.set(key, group)
    }
  }

  const resolutions: Record<string, ResolutionDecision> = {}
  const deprecated: DeprecatedItem[] = []
  const resolutionInfo: ResolutionSummary | null = resolution
    ? { decisions: Object.keys(resolution.decisions ?? {}).length, applied: [], unresolved: [], errors: [] }
    : null
  if (resolution && resolutionInfo) {
    const decisions = resolution.decisions ?? {}
    const conflictNames = new Set(conflicts.map((item) => item.name))
    for (const name of Object.keys(decisions)) {
      if (!conflictNames.has(name)) throw new ResolutionInputError(`resolution references a skill with no conflict: ${name}`)
    }
    for (const conflict of [...conflicts]) {
      const decision = decisions[conflict.name]
      if (!decision) continue
      if (decision.action === 'pick') {
        const copies = conflict.groups.flatMap((group) => group.copies)
        const matches = copies.filter((copy) => copy.store === decision.winnerStore || copy.alias === decision.winnerStore)
        if (matches.length !== 1) {
          resolutionInfo.errors.push({ name: conflict.name, code: matches.length > 1 ? 'resolution-store-ambiguous' : 'resolution-store-not-found' })
          continue
        }
        const copy = matches[0]
        const skill = storesByRoot.get(copy.store)?.skills.get(conflict.name)
        const currentDigest = skill ? `sha256:${skill.hash}` : null
        if (!skill || copy.digest !== decision.winnerDigest || currentDigest !== decision.winnerDigest) {
          resolutionInfo.errors.push({ name: conflict.name, code: 'resolution-digest-mismatch' })
          continue
        }
        if (unusable(skill.text, conflict.name)) {
          resolutionInfo.errors.push({ name: conflict.name, code: 'resolution-unusable-skill' })
          continue
        }
        const allStores = [...new Set(copies.map((item) => item.store))].sort()
        if (allStores.length < minStores && !allowSet.has(conflict.name)) {
          skipped.push({ name: conflict.name, reason: `resolution-picked-seen-in-${allStores.length}-store(s), needs ${minStores}` })
        } else {
          publish.push({
            name: conflict.name,
            text: skill.text,
            hash: skill.hash.slice(0, 12),
            stores: allStores,
            evidence: allStores.length,
            previousStatus: governed[conflict.name]?.status ?? null,
            resolution: 'pick',
          })
        }
        conflicts.splice(conflicts.indexOf(conflict), 1)
        const pickDecision: ResolutionDecision = {
          action: 'pick',
          winnerStore: copy.store,
          winnerDigest: decision.winnerDigest,
          reason: decision.reason,
        }
        resolutions[conflict.name] = pickDecision
        resolutionInfo.applied.push({ name: conflict.name, ...pickDecision })
      } else if (decision.action === 'defer') {
        conflicts.splice(conflicts.indexOf(conflict), 1)
        resolutions[conflict.name] = { action: 'defer', reason: decision.reason }
        resolutionInfo.applied.push({ name: conflict.name, action: 'defer', reason: decision.reason })
        const prior = governed[conflict.name]
        keep.push(conflict.name)
        if (prior && prior.status !== 'revoked') deferred.push({ name: conflict.name })
      } else {
        conflicts.splice(conflicts.indexOf(conflict), 1)
        resolutions[conflict.name] = { action: 'deprecate', reason: decision.reason }
        resolutionInfo.applied.push({ name: conflict.name, action: 'deprecate', reason: decision.reason })
        deprecated.push({ name: conflict.name, reason: decision.reason })
        skipped.push({ name: conflict.name, reason: 'resolution-deprecated' })
      }
    }
    resolutionInfo.unresolved = conflicts.map((item) => item.name)
  }

  const conflictSet = new Set(conflicts.map((item) => item.name))
  const promotions: PromotionItem[] = []

  for (const [name, entry] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sources: PromotionSource[] = entry.copies.map((copy) => {
      const meta = copy.meta
      const problems = storesByRoot.get(copy.root)?.problems ?? []
      const unreadable = problems.some((problem) => problem.name === name)
      return {
        store: copy.root,
        evidenceCount: meta.evidenceCount ?? 0,
        verificationTier: meta.verificationTier ?? 'T0',
        decayStatus: unreadable ? 'unknown' : meta.decayStatus ?? 'warning',
        validUntil: null,
      }
    }).sort((a, b) => a.store.localeCompare(b.store))
    for (const root of [...(unreadableSkills.get(name)?.keys() ?? [])].sort()) {
      if (sources.some((source) => source.store === root)) continue
      sources.push({ store: root, evidenceCount: 0, verificationTier: 'T0', decayStatus: 'unknown', validUntil: null })
    }
    sources.sort((a, b) => a.store.localeCompare(b.store))
    const blockers = new Set<string>()
    if (conflictSet.has(name)) blockers.add('unresolved-conflict')
    if (sources.some((source) => source.decayStatus === 'post-read-failing')) blockers.add('post-read-failing-in-source')
    if (sources.some((source) => source.decayStatus === 'unknown' &&
        (storesByRoot.get(source.store)?.problems ?? []).some((problem) => problem.name === name))) blockers.add('unreadable-source')
    const dedupedSkillKeys = new Set<string>()
    let hasKeyLists = false
    for (const copy of entry.copies) {
      if (Array.isArray(copy.meta?.evidenceKeys)) {
        hasKeyLists = true
        for (const k of copy.meta.evidenceKeys) dedupedSkillKeys.add(k)
      }
    }
    const evidenceCount = hasKeyLists
      ? dedupedSkillKeys.size
      : sources.reduce((sum, source) => sum + source.evidenceCount, 0)
    const verificationTier = bestTier(sources.map((source) => source.verificationTier))
    const decayStatus = conflictSet.has(name)
      ? 'conflicting' : worstDecay(sources.map((source) => source.decayStatus))
    const storeList = [...new Set(sources.map((source) => source.store))].sort()
    const sortedBlockers = [...blockers].sort()
    promotions.push({
      kind: 'skill',
      id: name,
      stores: storeList,
      evidenceCount,
      verificationTier,
      decayStatus,
      readiness: readinessOf({ sources, blockers: sortedBlockers, storeCount: storeList.length, minStores, verificationTier }),
      blockers: sortedBlockers,
      sources,
    })
  }

  for (const [key, group] of [...memoryGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const records = [...group.stores.values()].sort((a, b) => a.root.localeCompare(b.root))
    const activeStores = records.filter((record) => record.active.length > 0).map((record) => record.root).sort()
    const expiredStores = records.filter((record) => record.expired.length > 0).map((record) => record.root).sort()
    if (!(activeStores.length >= minStores || (activeStores.length >= 1 && expiredStores.length > 0))) continue
    const sources: PromotionSource[] = []
    const blockers = new Set<string>()
    for (const record of records) {
      if (!record.active.length && !record.expired.length) continue
      const relevant = record.active.length ? record.active : record.expired
      const evidenceCount = evidenceKeys(relevant).size
      const ends = relevant.map((entry) => entry.validUntil).filter((value): value is string => typeof value === 'string').sort()
      const validUntil = ends[0] ?? null
      let decayStatus = 'healthy'
      if (record.expired.length > 0) {
        decayStatus = 'expired'
        blockers.add('expired-in-source')
      } else if (evidenceCount === 0) decayStatus = 'warning'
      else if (relevant.some((entry) => expiringSoon(entry.validUntil, today))) decayStatus = 'warning'
      sources.push({
        store: record.root,
        evidenceCount,
        verificationTier: evidenceCount > 0 ? 'T1' : 'T0',
        decayStatus,
        validUntil,
      })
    }
    const allRelevant = records.flatMap((record) => (record.active.length ? record.active : record.expired))
    const evidenceCount = evidenceKeys(allRelevant).size
    const verificationTier = evidenceCount > 0 ? 'T1' : 'T0'
    const decayStatus = worstDecay(sources.map((source) => source.decayStatus))
    const sortedBlockers = [...blockers].sort()
    promotions.push({
      kind: 'memory',
      id: `memory:${skillHash(key).slice(0, 12)}`,
      claim: group.claim ?? undefined,
      stores: activeStores,
      evidenceCount,
      verificationTier,
      decayStatus,
      readiness: readinessOf({ sources, blockers: sortedBlockers, storeCount: activeStores.length, minStores, verificationTier }),
      blockers: sortedBlockers,
      sources,
    })
  }

  const claims = new Map<string, { claim: string; stores: Set<string> }>()
  for (const store of stores) {
    for (const entry of store.memory) {
      const record = claims.get(entry.claim) ?? { claim: entry.claim, stores: new Set<string>() }
      record.stores.add(canonical(store.root))
      claims.set(entry.claim, record)
    }
  }
  const claimCandidates: ClaimCandidate[] = [...claims.values()]
    .filter((record) => record.stores.size >= minStores)
    .map((record) => ({ claim: record.claim, stores: [...record.stores].sort() }))
    .sort((a, b) => a.claim.localeCompare(b.claim))

  const problems: StoreProblem[] = stores.flatMap((store) =>
    store.problems.map((problem) => ({ root: canonical(store.root), ...problem })),
  )

  return {
    publish,
    skipped,
    conflicts,
    claims: claimCandidates,
    promotions,
    problems,
    deprecated,
    resolutions,
    deferred,
    keep,
    ...(resolutionInfo ? { resolution: resolutionInfo } : {}),
    stores: [...new Set(stores.map((store) => canonical(store.root)))].sort(),
  }
}

/**
 * The manifest a plan produces.
 *
 * Pure: the same plan and the same identity produce the same bytes, so
 * republishing an unchanged set of stores is a no-op in git rather than a diff
 * on every run.
 * Manifest assembly lives in plan-manifest.mjs and is re-exported above.
 */
