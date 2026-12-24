import fs from 'node:fs'
import path from 'node:path'

import { RegistryError, SKILL_NAME, skillHash } from './store.mjs'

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
      (!parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills)))) {
    throw new RegistryError(`invalid ${MANIFEST}`)
  }
  for (const [name, state] of Object.entries(parsed.skills ?? {})) {
    if (typeof state === 'string') parsed.skills[name] = { status: state }
    const value = parsed.skills[name]
    if (!SKILL_NAME.test(name) || !value || typeof value !== 'object' || Array.isArray(value) ||
        !['published', 'deprecated', 'revoked'].includes(value.status ?? 'published')) {
      throw new RegistryError(`invalid governance for ${name}`)
    }
  }
  return {
    id: typeof parsed.id === 'string' ? parsed.id : null,
    name: typeof parsed.name === 'string' ? parsed.name : null,
    version: typeof parsed.version === 'string' ? parsed.version : null,
    description: typeof parsed.description === 'string' ? parsed.description : null,
    // Carried so an unchanged republish keeps its timestamp and writes nothing:
    // dropping it here made every run look like a change.
    publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : null,
    skills: parsed.skills ?? {},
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
export function planPublish({ stores, previous = null, allow = [], deny = [], minStores = DEFAULT_MIN_STORES }) {
  const allowSet = new Set(allow)
  const denySet = new Set(deny)
  const governed = previous?.skills ?? {}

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

  const byName = new Map()
  for (const store of stores) {
    const root = canonical(store.root)
    for (const skill of store.skills.values()) {
      const entry = byName.get(skill.name) ?? { name: skill.name, copies: [] }
      entry.copies.push({ root, hash: skill.hash, text: skill.text })
      byName.set(skill.name, entry)
    }
  }

  const publish = []
  const skipped = []
  const conflicts = []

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
    const hashes = new Set(entry.copies.map((copy) => copy.hash))
    if (hashes.size > 1) {
      // Two projects disagree about what this rule says. A registry cannot pick
      // for them; the conflict is named with the stores on each side.
      const groups = [...hashes].map((hash) => ({
        hash: hash.slice(0, 12),
        stores: entry.copies.filter((copy) => copy.hash === hash).map((copy) => copy.root),
      }))
      conflicts.push({ name, groups })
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

  // Claims seen in more than one store are the promotion candidates. They are
  // reported, never published: a memory claim carries the project it came from,
  // and a team that wants it as a rule should publish it as a skill.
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
    problems,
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
export function buildManifest({ plan, previous = null, id, name, version, description = null, publishedAt = null }) {
  const skills = {}
  for (const item of plan.publish) {
    // A previous decision of `deprecated` is a human's judgement about a skill
    // that still exists; keep it rather than resetting to `published`.
    const state = item.previousStatus === 'deprecated'
      ? previous?.skills?.[item.name] ?? { status: 'deprecated' }
      : {
          status: 'published',
          ...(previous?.skills?.[item.name]?.mandatory === true ? { mandatory: true } : {}),
        }
    skills[item.name] = { ...governanceState(state), sha256: skillHash(item.text) }
  }
  // Revocations outlive the skill. If a revoked name is still in some store the
  // plan skipped it; if it is in no store at all, the decision still has to be
  // in the manifest, because the skill can come back from an old checkout and
  // the next publish must refuse it again.
  for (const [skillName, state] of Object.entries(previous?.skills ?? {})) {
    if (state?.status !== 'revoked') continue
    if (Object.hasOwn(skills, skillName)) continue
    skills[skillName] = governanceState(state)
  }
  const manifest = {
    schema: SCHEMA,
    id,
    name,
    version: version ?? null,
    description: description ?? null,
    publishedAt: publishedAt ?? null,
    generatedBy: '@nebis/registry',
    sources: plan.stores,
    skills,
    // Provenance per published skill: how many stores arrived at this body.
    provenance: Object.fromEntries(
      plan.publish.map((item) => [item.name, { stores: item.stores, evidence: item.evidence }]),
    ),
  }
  return { ...manifest, digest: releaseDigest(snapshot(manifest)) }
}

function governanceState({ status, mandatory, reason, since }) {
  return {
    status,
    ...(mandatory === true ? { mandatory: true } : {}),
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
    .filter(([, state]) => state.status !== 'revoked')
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
