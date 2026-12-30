import fs from 'node:fs'
import path from 'node:path'

import { MANIFEST, SCHEMA, releaseDigest, snapshot } from './plan.js'
import { RegistryError, SKILL_NAME, computeDirPackageDigest, readSkillText, skillHash, unusable } from './store.js'
import type {
  ReleaseNotice,
  ReviewDecision,
  SkillConsumerSummary,
  SkillGovernanceEntry,
  TeamManifest,
  VerifiedRelease,
} from './types.js'

const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const alias = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)

interface ParsedReceipt {
  consumer: string
  id: string
  version: string
  metadataHash: string
  digest: string
  schema: number
  skills: Record<string, string>
}

function document(file: string, kind: string): Record<string, unknown> {
  try {
    if (!fs.lstatSync(file).isFile()) throw new RegistryError(`invalid ${kind}`)
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (object(value) && value.schema === SCHEMA) return value
  } catch {
    // 不把外部文件片段带进错误输出。
  }
  throw new RegistryError(`missing or invalid ${kind}`)
}

export function checkReview(file: string, expected: string, _options: Record<string, unknown> = {}): ReviewDecision {
  // No RBAC/approval workflow lives in the kernel or registry: a review is a
  // local signed-off decision bound to the release digest, not an identity
  // system. Options are accepted for caller compatibility and ignored.
  const doc = document(file, 'review')
  const reviewed = doc.digest
  const decision = doc.decision
  const reviewer = doc.reviewer
  const reason = doc.reason
  if (!text(reviewer) || (decision !== 'approved' && decision !== 'rejected') ||
      (reason !== undefined && !text(reason))) throw new RegistryError('invalid review')
  if (reviewed !== expected) throw new RegistryError('review digest mismatch')
  if (decision === 'rejected') throw new RegistryError(`release rejected by ${reviewer}${reason ? `: ${reason}` : ''}`)
  return { digest: reviewed, decision, reviewer, reason }
}

// 只打开经校验的技能目录，缺失、额外副本和指向目录外的链接都无法通过核验。
export function verifyRelease(outDir: string, expected?: string): VerifiedRelease {
  const manifest = document(path.join(outDir, MANIFEST), 'manifest')
  const { id, name, version, skills } = manifest
  if (!text(id) || !text(name) || !text(version) || !object(skills) || !digest(manifest.digest)) {
    throw new RegistryError('invalid or unversioned manifest; republish to add a digest')
  }
  const skillEntries = skills as Record<string, SkillGovernanceEntry>
  const dir = path.join(outDir, 'skills')
  const present = new Set<string>()
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isDirectory()) throw new RegistryError('invalid skills directory')
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() || !Object.hasOwn(skillEntries, entry.name)) {
        throw new RegistryError(`unexpected skill: ${entry.name}`)
      }
      present.add(entry.name)
    }
  }
  for (const [skill, state] of Object.entries(skillEntries)) {
    if (!SKILL_NAME.test(skill) || !state || !['published', 'deprecated', 'revoked'].includes(String(state.status))) {
      throw new RegistryError(`invalid skill: ${skill}`)
    }
    if (state.status === 'revoked') {
      if (present.has(skill)) throw new RegistryError(`revoked skill still present: ${skill}`)
      continue
    }
    if (state.status === 'deprecated' && state.sha256 === undefined) {
      if (present.has(skill)) throw new RegistryError(`deprecated skill body still present: ${skill}`)
      continue
    }
    const file = path.join(dir, skill, 'SKILL.md')
    if (!present.has(skill) || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new RegistryError(`missing or invalid skill: ${skill}`)
    }
    const body = readSkillText(file)
    if (unusable(body, skill) || skillHash(body) !== state.sha256) {
      throw new RegistryError(`invalid skill or digest mismatch: ${skill}`)
    }
    if (state.packageDigest !== undefined) {
      if (typeof state.packageDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(state.packageDigest)) {
        throw new RegistryError(`invalid package digest: ${skill}`)
      }
      const actual = computeDirPackageDigest(path.join(dir, skill))
      if (!actual.ok || actual.digest !== state.packageDigest) {
        throw new RegistryError(`invalid skill package digest: ${skill}`)
      }
    }
  }
  const manifestTyped = manifest as unknown as TeamManifest
  let data = snapshot(manifestTyped)
  let actual = releaseDigest(data)
  if (actual !== manifest.digest && typeof manifest.digest === 'string') {
    // Backward compatibility: older manifests hashed metadata without
    // publishedAt; accept that digest while new manifests bind publishedAt.
    const legacy = snapshot(manifestTyped, { legacy: true })
    const legacyDigest = releaseDigest(legacy)
    if (legacyDigest === manifest.digest) {
      data = legacy
      actual = legacyDigest
    }
  }
  if (actual !== manifest.digest || (expected !== undefined && actual !== expected)) {
    throw new RegistryError('release digest mismatch')
  }
  return {
    ...data,
    digest: actual,
    governance: skillEntries,
    ...(typeof manifestTyped.publishedAt === 'string' || manifestTyped.publishedAt === null ? { publishedAt: manifestTyped.publishedAt } : {}),
    ...(Array.isArray(manifestTyped.revokedVersions) ? { revokedVersions: manifestTyped.revokedVersions } : {}),
  }
}

export function receipt({ governance: _governance, ...data }: VerifiedRelease, consumer: string) {
  if (!alias(consumer)) throw new RegistryError('invalid consumer alias')
  return { ...data, consumer }
}

export function notices(release: VerifiedRelease, previous?: Record<string, string>): ReleaseNotice[] {
  const rows: ReleaseNotice[] = []
  for (const name of Object.keys(previous ?? release.governance).sort()) {
    const state = Object.hasOwn(release.governance, name) ? release.governance[name] : null
    if (!state) rows.push({ name, status: 'removed' })
    else if (state.status !== 'published') {
      rows.push({ name, status: state.status ?? 'unknown', reason: state.reason ?? null, since: state.since ?? null })
    } else if (previous && previous[name] !== state.sha256) rows.push({ name, status: 'changed' })
  }
  return rows
}

function readReceipts(release: VerifiedRelease, files: string[]): Map<string, { data: ParsedReceipt; skills: Record<string, string> }> {
  const byConsumer = new Map<string, { data: ParsedReceipt; skills: Record<string, string> }>()
  for (const file of files) {
    const data = document(file, 'receipt')
    const { consumer, id, version, skills } = data
    if (!alias(consumer) || id !== release.id || !text(version) || !digest(data.metadataHash) || !digest(data.digest) ||
        !object(skills) || Object.entries(skills).some(([key, hash]) => !SKILL_NAME.test(key) || !digest(hash)) ||
        releaseDigest({
          schema: SCHEMA,
          id: id as string,
          version,
          metadataHash: data.metadataHash,
          skills: skills as Record<string, string>,
        }) !== data.digest) throw new RegistryError('invalid or unrelated receipt')
    const parsed: ParsedReceipt = {
      schema: SCHEMA,
      consumer,
      id: id as string,
      version,
      metadataHash: data.metadataHash,
      digest: data.digest,
      skills: skills as Record<string, string>,
    }
    const existing = byConsumer.get(consumer)
    if (existing && existing.data.digest !== parsed.digest) {
      throw new RegistryError(`conflicting receipts for ${consumer}`)
    }
    byConsumer.set(consumer, { data: parsed, skills: parsed.skills })
  }
  return byConsumer
}

function skillConsumerMap(
  release: VerifiedRelease,
  byConsumer: Map<string, { data: ParsedReceipt; skills: Record<string, string> }>,
): Record<string, SkillConsumerSummary> {
  const result: Record<string, SkillConsumerSummary> = {}
  for (const [name, state] of Object.entries(release.governance ?? {})) {
    let total = 0
    let upToDate = 0
    const outdated: string[] = []
    for (const { data, skills } of byConsumer.values()) {
      if (!Object.hasOwn(skills, name)) continue
      total += 1
      if ((state.status === 'published' || state.status === 'deprecated') && typeof state.sha256 === 'string' && skills[name] === state.sha256) upToDate += 1
      else outdated.push(data.consumer)
    }
    result[name] = { total, upToDate, outdated: outdated.sort() }
  }
  return result
}

export function skillConsumers(release: VerifiedRelease, files: string[]): Record<string, SkillConsumerSummary> {
  return skillConsumerMap(release, readReceipts(release, files))
}

export function feedback(release: VerifiedRelease, files: string[]) {
  const byConsumer = readReceipts(release, files)
  const consumers = [...byConsumer.values()].map(({ data }) => ({
    consumer: data.consumer,
    version: data.version,
    digest: data.digest,
    current: data.digest === release.digest,
    notices: notices(release, data.skills),
  }))
  const current = consumers.filter((item) => item.current).length
  return {
    current,
    outdated: consumers.length - current,
    consumers,
    skillConsumers: skillConsumerMap(release, byConsumer),
  }
}
