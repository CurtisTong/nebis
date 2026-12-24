import fs from 'node:fs'
import path from 'node:path'

import { RegistryError, SKILL_NAME, skillHash, unusable } from './store.mjs'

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

export const MANIFEST = 'nebis-team.json'
export const SCHEMA = 1

export const DEFAULT_MIN_STORES = 2
export const OWNER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

export class ResolutionInputError extends RegistryError {
  constructor(message) {
    super(message)
    this.code = 2
  }
}

export class ResolutionBlockedError extends RegistryError {
  constructor(message) {
    super(message)
    this.code = 5
  }
}

const DIGEST = /^sha256:[a-f0-9]{64}$/
const RESOLUTION_ACTIONS = new Set(['pick', 'defer', 'deprecate'])
const TIER_RANK = { T0: 0, T1: 1, T2: 2, T3: 3 }
// SPEC-11 §3.2: post-read-failing / expired > conflicting > warning > healthy > unknown.
const DECAY_RANK = { unknown: 0, healthy: 1, warning: 2, conflicting: 3, expired: 4, 'post-read-failing': 5 }

export function storeAlias(store) {
  const base = path.basename(store)
  return base === '.nebis' ? path.basename(path.dirname(store)) : base
}

export function normalizeClaim(text) {
  return String(text ?? '').trim().normalize('NFKC').replace(/\s+/gu, ' ').replace(/[。.!?]+$/u, '').toLowerCase()
}

/** Deterministic line-level LCS diff used by conflict reports (pure, zero deps). */
export function lineDiff(fromText, toText, maxLines = 200) {
  const a = String(fromText ?? '').split('\n')
  const b = String(toText ?? '').split('\n')
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const ops = []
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
export function loadResolution(file, { cwd = process.cwd() } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new ResolutionInputError('--resolution requires a file path')
  const resolved = path.resolve(cwd, file)
  let stat
  try { stat = fs.lstatSync(resolved) } catch { throw new ResolutionInputError(`resolution file not found: ${file}`) }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ResolutionInputError('resolution file must be a regular file')
  let raw
  try { raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) } catch { throw new ResolutionInputError('resolution file is not valid JSON') }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some((key) => !['schema', 'decisions'].includes(key)) || raw.schema !== 1 ||
      !raw.decisions || typeof raw.decisions !== 'object' || Array.isArray(raw.decisions)) {
    throw new ResolutionInputError('resolution file must be { schema: 1, decisions: { ... } }')
  }
  const decisions = {}
  for (const [name, decision] of Object.entries(raw.decisions)) {
    if (!SKILL_NAME.test(name)) throw new ResolutionInputError(`invalid skill name in resolution: ${name}`)
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
      throw new ResolutionInputError(`invalid resolution decision for ${name}`)
    }
    const keys = Object.keys(decision)
    if (keys.some((key) => !['action', 'winnerStore', 'winnerDigest', 'reason'].includes(key))) {
      throw new ResolutionInputError(`unknown field in resolution decision for ${name}`)
    }
    if (!RESOLUTION_ACTIONS.has(decision.action)) {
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
      decisions[name] = { action: decision.action, reason: decision.reason.trim() }
    }
  }
  return { file: resolved, decisions }
}

function evidenceKeys(entries) {
  const keys = new Set()
  for (const entry of entries) {
    for (const item of Array.isArray(entry?.evidence) ? entry.evidence : []) {
      if (item && typeof item === 'object' && typeof item.session === 'string') {
        keys.add(JSON.stringify([item.session, item.step ?? null, item.signal ?? null]))
      }
    }
  }
  return keys
}

function bestTier(tiers) {
  return tiers.reduce((best, tier) => (TIER_RANK[tier] ?? 0) > (TIER_RANK[best] ?? 0) ? tier : best, 'T0')
}

function worstDecay(statuses) {
  // `unknown` is the lowest severity in DECAY_RANK, so the fold must start
  // there; starting at `healthy` would make an all-unknown set report healthy.
  return statuses.reduce(
    (worst, status) => (DECAY_RANK[status] ?? 0) > (DECAY_RANK[worst] ?? 0) ? status : worst,
    'unknown',
  )
}

function readinessOf({ sources, blockers, storeCount, minStores, verificationTier }) {
  if (blockers.length > 0) return 'blocked'
  if (storeCount >= minStores && sources.every((source) => source.decayStatus === 'healthy') &&
      verificationTier !== 'T0') return 'ready'
  return 'needs-review'
}

function expiringSoon(validUntil, today) {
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
export function previousGovernance(outDir) {
  const file = path.join(outDir, MANIFEST)
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile()) throw new RegistryError(`invalid ${MANIFEST}`)
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new RegistryError(`cannot read ${MANIFEST}`)
  }
  // 损坏的治理记录不能当成首次发布，否则可能恢复已撤销的技能。
  if (!parsed || parsed.schema !== SCHEMA || (parsed.skills !== undefined &&
      (!parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills))) ||
      (parsed.resolutions !== undefined &&
        (!parsed.resolutions || typeof parsed.resolutions !== 'object' || Array.isArray(parsed.resolutions)))) {
    throw new RegistryError(`invalid ${MANIFEST}`)
  }
  for (const [name, state] of Object.entries(parsed.skills ?? {})) {
    if (typeof state === 'string') parsed.skills[name] = { status: state }
    const value = parsed.skills[name]
    if (!SKILL_NAME.test(name) || !value || typeof value !== 'object' || Array.isArray(value) ||
        !['published', 'deprecated', 'revoked'].includes(value.status ?? 'published') ||
        (value.owner !== undefined && (typeof value.owner !== 'string' || !OWNER_PATTERN.test(value.owner)))) {
      throw new RegistryError(`invalid governance for ${name}`)
    }
  }
  return {
    schema: parsed.schema,
    id: typeof parsed.id === 'string' ? parsed.id : null,
    name: typeof parsed.name === 'string' ? parsed.name : null,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    description: typeof parsed.description === 'string' ? parsed.description : null,
    // Carried so an unchanged republish keeps its timestamp and writes nothing:
    // dropping it here made every run look like a change.
    publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : null,
    generatedBy: typeof parsed.generatedBy === 'string' ? parsed.generatedBy : null,
    sources: Array.isArray(parsed.sources) ? parsed.sources : [],
    skills: parsed.skills ?? {},
    provenance: parsed.provenance && typeof parsed.provenance === 'object' && !Array.isArray(parsed.provenance)
      ? parsed.provenance : {},
    resolutions: parsed.resolutions ?? {},
    digest: parsed.digest ?? null,
  }
}

/**
 * Decide what goes into the published directory.
 *
 * Inputs:
 *   stores   one entry per project store, from `readStore`
 *   previous the manifest already in `outDir`, or null
 *   allow    names to publish even from a single store (a deliberate exception)
 *   deny     names never to publish
 *   minStores how many stores must carry the same body (default 2)
 *
 * Output is a plan: `publish`, `skipped` (with a reason each) and `conflicts`.
 * A skip is a decision, so every one of them is named — the same rule `promote`
 * learned when `nothing to promote.` covered two different situations.
 */
export function planPublish({ stores, previous = null, allow = [], deny = [], minStores = DEFAULT_MIN_STORES, resolution = null, outDir = null }) {
  const allowSet = new Set(allow)
  const denySet = new Set(deny)
  const governed = previous?.skills ?? {}
  const today = new Date().toISOString().slice(0, 10)

  // One store reached by two paths is one store. `/tmp/x` and `/private/tmp/x`
  // are the same directory on macOS, and a symlinked checkout is the same
  // project — counting them twice satisfies "seen in two stores" with one
  // store, which is the mistake the kernel's `promote` had to fix.
  const canonical = (root) => {
    try {
      return fs.realpathSync(root)
    } catch {
      return path.resolve(root)
    }
  }

  const storesByRoot = new Map(stores.map((store) => [canonical(store.root), store]))
  const byName = new Map()
  for (const store of stores) {
    const root = canonical(store.root)
    for (const skill of store.skills.values()) {
      const entry = byName.get(skill.name) ?? { name: skill.name, copies: [] }
      entry.copies.push({
        root,
        hash: skill.hash,
        text: skill.text,
        meta: skill.meta ?? { proposalId: null, appliedAt: null, evidenceCount: 0, verificationTier: 'T0', decayStatus: 'warning' },
      })
      byName.set(skill.name, entry)
    }
  }

  const publish = []
  const skipped = []
  const conflicts = []
  const deferred = []
  const keep = []

  // A skill that one store could not read is still part of the evidence. Without
  // this map the blockers entry `unreadable-source` was unreachable: a failed
  // read never produced a copy, so `sources` only ever held healthy readers.
  const unreadableSkills = new Map()
  for (const store of stores) {
    const root = canonical(store.root)
    for (const problem of store.problems ?? []) {
      if (problem.kind !== 'unreadable-skill' && problem.kind !== 'unusable-skill') continue
      if (typeof problem.name !== 'string' || !SKILL_NAME.test(problem.name)) continue
      const byRoot = unreadableSkills.get(problem.name) ?? new Map()
      if (!byRoot.has(root)) byRoot.set(root, problem)
      unreadableSkills.set(problem.name, byRoot)
    }
  }

  for (const name of [...byName.keys()].sort()) {
    const entry = byName.get(name)
    const previousStatus = governed[name]?.status
    if (denySet.has(name)) {
      skipped.push({ name, reason: 'denied-by-operator' })
      continue
    }
    // A revoked skill stays revoked until a human says otherwise. Publishing it
    // again would silently undo the decision, which is the failure the status
    // exists to make impossible.
    if (previousStatus === 'revoked' && !allowSet.has(name)) {
      skipped.push({ name, reason: 'revoked-in-previous-manifest', previousReason: governed[name]?.reason ?? null })
      continue
    }
    const hashes = [...new Set(entry.copies.map((copy) => copy.hash))].sort()
    if (hashes.length > 1) {
      // Two projects disagree about what this rule says. A registry cannot pick
      // for them; the conflict is named with the stores on each side.
      const groupsWithText = hashes.map((hash) => ({
        hash,
        text: entry.copies.find((copy) => copy.hash === hash).text,
        copies: entry.copies.filter((copy) => copy.hash === hash).map((copy) => ({
          store: copy.root,
          alias: storeAlias(copy.root),
          digest: `sha256:${copy.hash}`,
          hash: copy.hash.slice(0, 12),
        })),
      }))
      const groups = groupsWithText.map((group) => ({
        hash: group.hash.slice(0, 12),
        digest: `sha256:${group.hash}`,
        stores: group.copies.map((copy) => copy.store),
        copies: group.copies,
      }))
      const diffs = []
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
      // A body a single project carried is weaker evidence than one several
      // arrived at; the manifest says which so a reader can tell.
      evidence: distinctStores.size,
      previousStatus: previousStatus ?? null,
    })
  }

  // Memory groups retain active and expired copies so promotions can report
  // expired-in-source blockers without treating expired rows as evidence.
  const memoryGroups = new Map()
  for (const store of stores) {
    const root = canonical(store.root)
    const rows = Array.isArray(store.memoryAll)
      ? store.memoryAll
      : store.memory.map((entry) => ({ ...entry, lifecycle: 'active' }))
    for (const entry of rows) {
      if (!entry || typeof entry.claim !== 'string') continue
      const key = normalizeClaim(entry.claim)
      if (!key) continue
      const group = memoryGroups.get(key) ?? { key, claim: null, stores: new Map() }
      if (!group.claim && entry.lifecycle === 'active') group.claim = entry.claim
      if (!group.claim) group.claim = entry.claim
      const record = group.stores.get(root) ?? { root, active: [], expired: [], scheduled: [] }
      const lifecycle = entry.lifecycle === 'expired' || entry.lifecycle === 'scheduled' ? entry.lifecycle : 'active'
      record[lifecycle].push(entry)
      group.stores.set(root, record)
      memoryGroups.set(key, group)
    }
  }

  // Explicit conflict resolution (SPEC-11). Input shape is validated by
  // loadResolution(); drift/ambiguity is reported as a blocker, never guessed.
  const resolutions = {}
  const deprecated = []
  const resolutionInfo = resolution ? { decisions: Object.keys(resolution.decisions ?? {}).length, applied: [], unresolved: [], errors: [] } : null
  if (resolution) {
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
        if (copy.digest !== decision.winnerDigest || currentDigest !== decision.winnerDigest) {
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
        resolutions[conflict.name] = {
          action: 'pick',
          winnerStore: copy.store,
          winnerDigest: decision.winnerDigest,
          reason: decision.reason,
        }
        resolutionInfo.applied.push({ name: conflict.name, ...resolutions[conflict.name] })
      } else if (decision.action === 'defer') {
        conflicts.splice(conflicts.indexOf(conflict), 1)
        resolutions[conflict.name] = { action: 'defer', reason: decision.reason }
        resolutionInfo.applied.push({ name: conflict.name, action: 'defer', reason: decision.reason })
        const prior = governed[conflict.name]
        // SPEC-11 §3.4: defer must not publish, update OR delete the skill. Keep
        // the currently published body untouched (neither rewritten nor removed)
        // and carry the previous manifest state forward verbatim, even when that
        // state is `deprecated` and has no body left on disk.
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
  const promotions = []

  for (const [name, entry] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sources = entry.copies.map((copy) => {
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
    const blockers = new Set()
    if (conflictSet.has(name)) blockers.add('unresolved-conflict')
    if (sources.some((source) => source.decayStatus === 'post-read-failing')) blockers.add('post-read-failing-in-source')
    if (sources.some((source) => source.decayStatus === 'unknown' &&
        (storesByRoot.get(source.store)?.problems ?? []).some((problem) => problem.name === name))) blockers.add('unreadable-source')
    const dedupedSkillKeys = new Set()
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
    const sources = []
    const blockers = new Set()
    for (const record of records) {
      if (!record.active.length && !record.expired.length) continue
      const relevant = record.active.length ? record.active : record.expired
      const evidenceCount = evidenceKeys(relevant).size
      const ends = relevant.map((entry) => entry.validUntil).filter((value) => typeof value === 'string').sort()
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
      claim: group.claim,
      stores: activeStores,
      evidenceCount,
      verificationTier,
      decayStatus,
      readiness: readinessOf({ sources, blockers: sortedBlockers, storeCount: activeStores.length, minStores, verificationTier }),
      blockers: sortedBlockers,
      sources,
    })
  }

  // Claims seen in more than one store are the legacy promotion candidates.
  const claims = new Map()
  for (const store of stores) {
    for (const entry of store.memory) {
      const record = claims.get(entry.claim) ?? { claim: entry.claim, stores: new Set() }
      record.stores.add(canonical(store.root))
      claims.set(entry.claim, record)
    }
  }
  const claimCandidates = [...claims.values()]
    .filter((record) => record.stores.size >= minStores)
    .map((record) => ({ claim: record.claim, stores: [...record.stores].sort() }))
    .sort((a, b) => a.claim.localeCompare(b.claim))

  const problems = stores.flatMap((store) =>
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
 */
export function bumpSkillVersion(prevVersion, kind = 'minor') {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(prevVersion ?? ''))
  if (!m) return '1.0.0'
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`
  return `${major}.${minor + 1}.0`
}

function nextSkillVersion(prior, hash) {
  const prevHistory = Array.isArray(prior?.history)
    ? prior.history.filter((h) => h && typeof h.version === 'string' && typeof h.sha256 === 'string')
    : []
  if (prior?.sha256 === hash && typeof prior?.version === 'string') {
    const history = prevHistory.length > 0 ? prevHistory : [{ version: prior.version, sha256: hash }]
    return { version: prior.version, history }
  }
  const version = prior?.version ? bumpSkillVersion(prior.version, 'minor') : '1.0.0'
  const history = [...prevHistory]
  if (prior?.sha256 && history.length === 0) {
    history.push({ version: prior.version ?? '1.0.0', sha256: prior.sha256 })
  }
  history.push({ version, sha256: hash })
  return { version, history }
}

export function buildManifest({ plan, previous = null, id, name, version, description = null, publishedAt = null, owners = null }) {
  const skills = {}
  const ownerFor = (skillName) => {
    if (owners && Object.hasOwn(owners, skillName)) return owners[skillName]
    const prior = previous?.skills?.[skillName]?.owner
    return typeof prior === 'string' ? prior : undefined
  }
  for (const item of plan.publish) {
    // A previous decision of `deprecated` is a human's judgement about a skill
    // that still exists; keep it rather than resetting to `published`.
    const prior = previous?.skills?.[item.name]
    const state = item.previousStatus === 'deprecated'
      ? prior ?? { status: 'deprecated' }
      : {
          status: 'published',
          ...(prior?.mandatory === true ? { mandatory: true } : {}),
          ...(prior?.kind ? { kind: prior.kind } : {}),
        }
    const owner = ownerFor(item.name)
    const hash = skillHash(item.text)
    const ver = nextSkillVersion(prior, hash)
    skills[item.name] = {
      ...governanceState(state),
      ...(owner ? { owner } : {}),
      version: ver.version,
      sha256: hash,
      history: ver.history,
    }
  }
  // A defer is a no-op on the published skill: restore the previous manifest
  // entry exactly (status, sha256, reason, owner) instead of dropping it. This
  // matters when the prior state was `deprecated` with no body left on disk.
  for (const item of plan.deferred ?? []) {
    const prior = previous?.skills?.[item.name]
    if (!prior || prior.status === 'revoked') continue
    const owner = ownerFor(item.name)
    skills[item.name] = {
      ...governanceState({ status: 'published', ...prior }),
      ...(typeof prior.sha256 === 'string' ? { sha256: prior.sha256 } : {}),
      ...(owner ? { owner } : {}),
    }
  }
  // Resolution deprecations: mark deprecated and let applyPlan remove the body.
  for (const item of plan.deprecated ?? []) {
    if (Object.hasOwn(skills, item.name)) continue
    if (previous?.skills?.[item.name]?.status === 'revoked') continue
    const prior = previous?.skills?.[item.name] ?? {}
    const owner = ownerFor(item.name)
    skills[item.name] = { ...governanceState({ ...prior, status: 'deprecated', reason: item.reason }), ...(owner ? { owner } : {}) }
  }
  // Revocations outlive the skill. If a revoked name is still in some store the
  // plan skipped it; if it is in no store at all, the decision still has to be
  // in the manifest, because the skill can come back from an old checkout and
  // the next publish must refuse it again.
  for (const [skillName, state] of Object.entries(previous?.skills ?? {})) {
    if (state?.status !== 'revoked') continue
    if (Object.hasOwn(skills, skillName)) continue
    const owner = ownerFor(skillName)
    skills[skillName] = { ...governanceState(state), ...(owner ? { owner } : {}) }
  }
  const provenance = Object.fromEntries(
    plan.publish.map((item) => [item.name, { stores: item.stores, evidence: item.evidence }]),
  )
  for (const item of plan.deferred ?? []) {
    const prior = previous?.provenance?.[item.name]
    if (prior !== undefined && !Object.hasOwn(provenance, item.name)) provenance[item.name] = prior
  }
  const manifest = {
    schema: SCHEMA,
    id,
    name,
    version: version ?? null,
    description: description ?? null,
    publishedAt: publishedAt ?? null,
    ...(previous?.policy ? { policy: previous.policy } : {}),
    ...(Array.isArray(previous?.extends) && previous.extends.length > 0 ? { extends: previous.extends } : {}),
    generatedBy: '@nebis/registry',
    sources: plan.stores,
    skills,
    // Provenance per published skill: how many stores arrived at this body.
    provenance,
  }
  const resolutions = { ...(previous?.resolutions ?? {}), ...(plan.resolutions ?? {}) }
  if (Object.keys(resolutions).length > 0) {
    manifest.resolutions = Object.fromEntries(
      Object.keys(resolutions).sort().map((name) => [name, resolutions[name]]),
    )
  }
  return { ...manifest, digest: releaseDigest(snapshot(manifest)) }
}

function governanceState({ status, mandatory, kind, reason, since, version, history }) {
  return {
    status,
    ...(mandatory === true ? { mandatory: true } : {}),
    ...(kind === 'policy' || kind === 'knowledge' ? { kind } : {}),
    ...(typeof version === 'string' ? { version } : {}),
    ...(Array.isArray(history) && history.length > 0 ? { history } : {}),
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(typeof since === 'string' ? { since } : {}),
  }
}

// 对象按键排序，数组保序。发布时间不参与审批，来源路径和治理信息只以摘要进入收据。
function hashJson(value) {
  return skillHash(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  ))
}

export function snapshot(manifest) {
  const { schema, id, version, digest, publishedAt, ...metadata } = manifest
  const skills = Object.fromEntries(Object.entries(metadata.skills)
    .filter(([, state]) => state.status !== 'revoked' && typeof state.sha256 === 'string')
    .map(([name, state]) => [name, state.sha256]))
  return { schema, id, version, metadataHash: hashJson(metadata), skills }
}

export function releaseDigest({ schema, id, version, metadataHash, skills }) {
  return hashJson({ schema, id, version, metadataHash, skills })
}

/** A manifest string with sorted keys at the top level, so it diffs cleanly. */
export function manifestText(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}
