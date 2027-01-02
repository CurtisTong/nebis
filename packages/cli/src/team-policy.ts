/**
 * Team policy canonicalisation, strict monotonic inheritance merging, hashing,
 * and local config override application.
 */
import { sha256 } from './util.js'
import { DEFAULTS, skillVerificationRulesError } from './risk-config.js'
import {
  DEFAULT_SECURITY_PRESET,
  getPresetDefinition,
  normalizeSecurityPreset,
  SECURITY_PRESETS,
  stricterPreset,
  type SecurityPreset,
} from './policy-presets.js'
import { publicKeyFingerprint } from './team-signature.js'
import { SKILL_NAME } from './validate.js'

function keyIdentity(pem: string): string {
  return publicKeyFingerprint(pem) ?? pem.trim()
}

function mergeTrustedPublicKeys(lists: readonly (string[] | undefined)[]): string[] | undefined {
  const present = lists.filter((list): list is string[] => Array.isArray(list))
  if (present.length === 0) return undefined
  if (present.some((list) => list.length === 0)) return []
  const [first, ...rest] = present
  const intersection = first.filter((key) => {
    const id = keyIdentity(key)
    return rest.every((other) => other.some((candidate) => keyIdentity(candidate) === id))
  })
  const deduped = new Map<string, string>()
  for (const key of intersection) {
    const trimmed = key.trim()
    const id = keyIdentity(trimmed)
    if (!deduped.has(id)) deduped.set(id, trimmed)
  }
  return [...deduped.values()].sort()
}

/**
 * Keep verification rules monotonic when merging a parent policy into a child
 * policy. Replay rules always run before `before-after` rules so a broader
 * parent exception cannot shadow a stricter child rule. A parent that
 * explicitly declared replay may keep its own `before-after` exceptions; a
 * child may keep its own `before-after` exceptions only when the parent did
 * NOT mandate replay. Shared by `detectPolicyConflicts` and
 * `mergeStrictTeamPolicy` so both paths produce identical rules.
 */
function mergeVerificationRuleSelection(
  parentVerification: string | undefined,
  parentRules: TeamVerificationRule[],
  childVerification: string | undefined,
  childRules: TeamVerificationRule[],
): { verification: string | undefined; verificationRules: TeamVerificationRule[] } {
  const verification =
    parentVerification === 'replay' || childVerification === 'replay'
      ? 'replay'
      : (parentVerification ?? childVerification)
  const strictVerification = verification === 'replay'
  const parentMandatesReplay = parentVerification === 'replay'
  const keptRules = [
    ...parentRules.filter((rule) => !strictVerification || parentMandatesReplay || rule.require === 'replay'),
    ...childRules.filter(
      (rule) =>
        rule.require === 'replay' ||
        (!parentMandatesReplay && (!strictVerification || childVerification === 'replay')),
    ),
  ]
  const verificationRules = [
    ...keptRules.filter((rule) => rule.require === 'replay'),
    ...keptRules.filter((rule) => rule.require !== 'replay'),
  ].slice(0, 32)
  return { verification, verificationRules }
}

const WAIVABLE_STATIC_CODES = new Set(['bypass-phrase', 'second-control-layer'])
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Upper bound for `REVOCATION_MAX_AGE_HOURS` / `policy.skills.revocationMaxAgeHours` (10 years). */
export const REVOCATION_MAX_AGE_HOURS_LIMIT = 87600

/** Normalize an optional revocation freshness limit: integer 0..87600, else undefined. */
export function validRevocationMaxAgeHours(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) return undefined
  if (value < 0 || value > REVOCATION_MAX_AGE_HOURS_LIMIT) return undefined
  return value
}

/**
 * Monotonic merge for revocation freshness limits: positive values tighten
 * (smaller hours wins), `0` only disables when no layer enables the gate.
 */
export function stricterRevocationMaxAgeHours(values: readonly unknown[]): number | undefined {
  const valid = values.map((value) => validRevocationMaxAgeHours(value)).filter((value): value is number => value !== undefined)
  const positives = valid.filter((value) => value > 0)
  if (positives.length > 0) return Math.min(...positives)
  if (valid.some((value) => value === 0)) return 0
  return undefined
}

/** One manifest problem, named by kind, file and human detail. */
export interface TeamPolicyProblem {
  kind: string
  file: string
  detail: string
}

/** The publish section of the canonical team policy. */
export interface TeamPolicyPublish {
  allowSkills: boolean
  denyProjects: string[]
  enabled: boolean
  slugPrefix: string
}

/** The replay section of the canonical team policy. */
export interface TeamPolicyReplay {
  requireImageDigest: boolean
  requireIsolation: boolean
}

/** One verification rule as stored in the canonical team policy. */
export interface TeamVerificationRule {
  match: Record<string, string>
  require: unknown
  [key: string]: unknown
}

/** One approved exemption from a waivable static finding. */
export interface TeamSkillExemption {
  skill: string
  code: string
  reason: string
  approvedBy: string
  approvedAt: string
  expiresAt: string
  ticket?: string
  [key: string]: unknown
}

/** The skills section of the canonical team policy. */
export interface TeamSkillPolicy {
  requireDigest: boolean
  requirePackageDigest?: boolean
  requireMandatoryDigest: boolean
  requireSignature?: boolean
  trustedPublicKeys?: string[]
  verification?: string
  verificationRules?: TeamVerificationRule[]
  staticFindings?: string
  allowedSkills?: string[]
  deniedSkills?: string[]
  deniedPublicKeys?: string[]
  exemptions?: TeamSkillExemption[]
  revocationMaxAgeHours?: number
  [key: string]: unknown
}

/** The normalised team policy block, defaults filled and keys ordered. */
export interface CanonicalTeamPolicy {
  autoMergeMemoryAdd: boolean
  preset?: SecurityPreset
  publish: TeamPolicyPublish
  replay: TeamPolicyReplay
  skills?: TeamSkillPolicy
  [key: string]: unknown
}

/** A team state as `applyTeamPolicy` and `readPolicy` read it. */
export interface TeamStateInput {
  teamMode?: unknown
  valid?: unknown
  root?: unknown
  manifest?: unknown
  policy?: unknown
  effectivePolicy?: unknown
  policyHash?: unknown
  replayPolicyHash?: unknown
  problems?: unknown
  source?: unknown
  team?: unknown
  [key: string]: unknown
}

/** A policy layer offered to `detectPolicyConflicts`. */
export interface PolicyLayerInput {
  source?: string
  version?: string | null
  policy?: unknown
  skills?: unknown
  [key: string]: unknown
}

/** One skill as policy conflict detection reads it. */
export interface PolicySkillEntry {
  name: string
  mandatory?: unknown
  status?: unknown
  sha256?: unknown
  text?: unknown
  [key: string]: unknown
}

/** One conflict found between mandatory policy layers. */
export interface PolicyConflict {
  kind: string
  field?: string
  skill?: string
  sources: unknown[]
  detail: string
  [key: string]: unknown
}

/** One field resolved between mandatory policy layers. */
export interface PolicyResolution {
  field: string
  resolvedBy: string
  value: unknown
  sources: unknown[]
  [key: string]: unknown
}

export interface PolicyConflictReport {
  ok: boolean
  conflicts: PolicyConflict[]
  resolved: PolicyResolution[]
  merged: CanonicalTeamPolicy
}

export interface NormalizedPolicy {
  policy: CanonicalTeamPolicy | null
  problems: TeamPolicyProblem[]
}

interface PolicyValueEntry {
  source: string
  value: unknown
}

interface RawPolicyShape {
  publish?: { slugPrefix?: unknown }
  skills?: { verification?: unknown }
}

function validDay(value: unknown): boolean {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

function cleanSkillNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return [...new Set(
    value
      .filter((entry: unknown): entry is string => typeof entry === 'string' && SKILL_NAME.test(entry.trim()))
      .map((entry) => entry.trim()),
  )].sort()
}

function cleanPublicKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return [...new Set(
    value
      .filter((entry: unknown): entry is string => typeof entry === 'string' && entry.includes('BEGIN PUBLIC KEY'))
      .map((entry) => entry.trim()),
  )].sort()
}

function mergeSkillAllowlists(lists: unknown[]): string[] | undefined {
  const declared = lists.filter((list): list is string[] => Array.isArray(list))
  if (declared.length === 0) return undefined
  return declared
    .map((list) => [...new Set(list)])
    .reduce((acc, list) => acc.filter((name) => list.includes(name)))
    .sort()
}

function mergeSkillDenylists(lists: unknown[]): string[] {
  const declared = lists.filter((list): list is string[] => Array.isArray(list))
  return [...new Set(declared.flat())].sort()
}

function mergeExemptionLists(lists: unknown[]): TeamSkillExemption[] {
  if (lists.length === 0) return []
  const maps = lists.map((list) =>
    new Map((Array.isArray(list) ? list : []).map((entry: unknown) => {
      const item = entry as { skill: string; code: string }
      return [
        `${item.skill}\u0000${item.code}`,
        JSON.stringify(entry),
      ] as const
    })),
  )
  const common: TeamSkillExemption[] = []
  for (const [key, serialized] of maps[0]) {
    if (maps.every((map) => map.get(key) === serialized)) common.push(JSON.parse(serialized) as TeamSkillExemption)
  }
  return common.sort((a, b) => a.skill.localeCompare(b.skill) || a.code.localeCompare(b.code))
}

function cleanExemptions(value: unknown): TeamSkillExemption[] | undefined {
  if (!Array.isArray(value)) return undefined
  const byKey = new Map<string, TeamSkillExemption>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.skill !== 'string' || typeof entry.code !== 'string') continue
    const skill = entry.skill.trim()
    const code = entry.code
    if (!SKILL_NAME.test(skill) || !WAIVABLE_STATIC_CODES.has(code)) continue
    const reason = typeof entry.reason === 'string' ? entry.reason.trim() : ''
    const approvedBy = typeof entry.approvedBy === 'string' ? entry.approvedBy.trim() : ''
    const approvedAt = typeof entry.approvedAt === 'string' ? entry.approvedAt : ''
    const expiresAt = typeof entry.expiresAt === 'string' ? entry.expiresAt : ''
    if (!reason || !approvedBy || !validDay(approvedAt) || !validDay(expiresAt) || expiresAt < approvedAt) continue
    const ticket = typeof entry.ticket === 'string' ? entry.ticket.trim() : ''
    const key = `${skill}\u0000${code}`
    if (byKey.has(key)) continue
    byKey.set(key, {
      skill,
      code,
      reason,
      approvedBy,
      approvedAt,
      expiresAt,
      ...(ticket ? { ticket } : {}),
    })
  }
  return [...byKey.values()].sort((a, b) => a.skill.localeCompare(b.skill) || a.code.localeCompare(b.code))
}

export class TeamPolicyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TeamPolicyError'
  }
}

/**
 * NEBIS-015 / 4.4: Detect and resolve conflicts across multiple Mandatory Policy
 * layers (e.g. inherited org/team policies).
 *
 * - Partially-ordered security constraints merge monotonically (stricter wins)
 *   and record `resolved` audit entries.
 * - Incompatible non-ordered fields (`publish.slugPrefix`, explicit conflicting
 *   `skills.verification`) or duplicate mandatory skills with differing digests
 *   fail closed (`ok: false`) with a structured `conflicts` report.
 */
export function detectPolicyConflicts(layers: PolicyLayerInput[] = []): PolicyConflictReport {
  const normalized = (Array.isArray(layers) ? layers : []).map((layer, index) => ({
    source: layer?.source ?? `layer-${index + 1}`,
    version: layer?.version ?? null,
    rawPolicy: (layer?.policy ?? {}) as RawPolicyShape,
    policy: canonicalTeamPolicy(layer?.policy ?? {}),
    skills: (Array.isArray(layer?.skills) ? layer.skills : []) as PolicySkillEntry[],
  }))
  const conflicts: PolicyConflict[] = []
  const resolved: PolicyResolution[] = []
  if (normalized.length === 0) {
    return { ok: true, conflicts, resolved, merged: canonicalTeamPolicy({}) }
  }

  // Monotonic stricter-wins security switches
  const requireIsolation = normalized.some((l) => l.policy.replay.requireIsolation === true)
  const requireImageDigest = normalized.some((l) => l.policy.replay.requireImageDigest === true)
  const autoMergeMemoryAdd = normalized.every((l) => l.policy.autoMergeMemoryAdd === true)
  const publishEnabled = normalized.every((l) => l.policy.publish.enabled === true)
  const allowSkills = normalized.every((l) => l.policy.publish.allowSkills === true)
  const denyProjects = [...new Set(normalized.flatMap((l) => l.policy.publish.denyProjects))].sort()
  const requireDigest = normalized.some((l) => l.policy.skills?.requireDigest === true)
  const requirePackageDigest = normalized.some((l) => l.policy.skills?.requirePackageDigest === true)
  const requireMandatoryDigest = normalized.some((l) => l.policy.skills?.requireMandatoryDigest === true)
  const requireSignature = normalized.some((l) => l.policy.skills?.requireSignature === true)
  const staticFindings = normalized.some((l) => l.policy.skills?.staticFindings === 'block') ? 'block' : undefined
  const revocationMaxAgeHours = stricterRevocationMaxAgeHours(
    normalized.map((l) => l.policy.skills?.revocationMaxAgeHours),
  )
  const allowedSkills = mergeSkillAllowlists(normalized.map((l) => l.policy.skills?.allowedSkills))
  const deniedSkillsMerged = mergeSkillDenylists(normalized.map((l) => l.policy.skills?.deniedSkills))
  const deniedSkills = deniedSkillsMerged.length > 0 ? deniedSkillsMerged : undefined
  const deniedKeysMerged = mergeSkillDenylists(normalized.map((l) => l.policy.skills?.deniedPublicKeys))
  const deniedPublicKeys = deniedKeysMerged.length > 0 ? deniedKeysMerged : undefined
  const exemptionsMerged = mergeExemptionLists(normalized.map((l) => l.policy.skills?.exemptions))
  const exemptions = exemptionsMerged.length > 0 ? exemptionsMerged : undefined
  // POLICY-007: trust anchors and verification rules are part of the merged
  // policy, not fields that vanish between layers. Trust anchors narrow by
  // intersection (a layer that pins keys cannot be broadened by another); an
  // empty intersection fails closed as a conflict. Verification rules keep the
  // same strictness rule as `mergeStrictTeamPolicy`: replay rules come first
  // and a layer that did not itself require replay cannot add a relaxing
  // `before-after` rule while any layer requires replay.
  const keyedLayers = normalized.filter(
    (l) => Array.isArray(l.policy.skills?.trustedPublicKeys),
  )
  const trustedPublicKeys = mergeTrustedPublicKeys(
    keyedLayers.map((l) => l.policy.skills?.trustedPublicKeys),
  )
  let foldedVerification: string | undefined
  let foldedRules: TeamVerificationRule[] = []
  for (const layer of normalized) {
    const next = mergeVerificationRuleSelection(
      foldedVerification,
      foldedRules,
      layer.policy.skills?.verification,
      Array.isArray(layer.policy.skills?.verificationRules) ? layer.policy.skills.verificationRules : [],
    )
    foldedVerification = next.verification
    foldedRules = next.verificationRules
  }
  const verificationRules = foldedRules.length > 0 ? foldedRules : undefined
  if (keyedLayers.length > 0 && trustedPublicKeys && trustedPublicKeys.length === 0) {
    conflicts.push({
      kind: 'policy-field-conflict',
      field: 'skills.trustedPublicKeys',
      sources: keyedLayers.map((l) => ({ source: l.source, value: l.policy.skills?.trustedPublicKeys })),
      detail: 'no trusted public key is shared by every mandatory policy layer that pins keys',
    })
  }

  let mergedPreset: SecurityPreset | undefined
  for (const layer of normalized) {
    mergedPreset = stricterPreset(mergedPreset, layer.policy.preset)
  }
  const recordStrict = (field: string, values: PolicyValueEntry[], winner: unknown) => {
    const distinct = new Set(values.map((v) => v.value))
    if (distinct.size > 1) {
      resolved.push({
        field,
        resolvedBy: 'stricter-wins',
        value: winner,
        sources: values,
      })
    }
  }
  const recordMerged = (field: string, values: PolicyValueEntry[], winner: unknown) => {
    const distinct = new Set(values.map((v) => JSON.stringify(v.value ?? null)))
    if (distinct.size > 1) {
      resolved.push({
        field,
        resolvedBy: 'stricter-wins',
        value: winner ?? null,
        sources: values,
      })
    }
  }
  if (mergedPreset !== undefined) {
    recordStrict(
      'preset',
      normalized
        .filter((l) => l.policy.preset !== undefined)
        .map((l) => ({ source: l.source, value: l.policy.preset })),
      mergedPreset,
    )
  }
  recordStrict('replay.requireIsolation', normalized.map((l) => ({ source: l.source, value: l.policy.replay.requireIsolation })), requireIsolation)
  recordStrict('replay.requireImageDigest', normalized.map((l) => ({ source: l.source, value: l.policy.replay.requireImageDigest })), requireImageDigest)
  recordStrict('autoMergeMemoryAdd', normalized.map((l) => ({ source: l.source, value: l.policy.autoMergeMemoryAdd })), autoMergeMemoryAdd)
  recordStrict('publish.enabled', normalized.map((l) => ({ source: l.source, value: l.policy.publish.enabled })), publishEnabled)
  recordStrict('publish.allowSkills', normalized.map((l) => ({ source: l.source, value: l.policy.publish.allowSkills })), allowSkills)
  recordStrict(
    'skills.staticFindings',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.staticFindings ?? 'warn' })),
    staticFindings ?? 'warn',
  )
  recordMerged(
    'skills.revocationMaxAgeHours',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.revocationMaxAgeHours })),
    revocationMaxAgeHours,
  )
  recordMerged(
    'skills.allowedSkills',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.allowedSkills })),
    allowedSkills,
  )
  recordMerged(
    'skills.deniedSkills',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.deniedSkills ?? [] })),
    deniedSkills ?? [],
  )
  recordMerged(
    'skills.deniedPublicKeys',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.deniedPublicKeys ?? [] })),
    deniedPublicKeys ?? [],
  )
  recordMerged(
    'skills.exemptions',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.exemptions ?? [] })),
    exemptions ?? [],
  )
  recordMerged(
    'skills.trustedPublicKeys',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.trustedPublicKeys ?? [] })),
    trustedPublicKeys ?? [],
  )
  recordMerged(
    'skills.verificationRules',
    normalized.map((l) => ({ source: l.source, value: l.policy.skills?.verificationRules ?? [] })),
    verificationRules ?? [],
  )

  // Non-ordered explicit fields: conflicting explicit values fail closed
  const explicitPrefixes = normalized
    .filter((l) => typeof l.rawPolicy?.publish?.slugPrefix === 'string' && l.rawPolicy.publish.slugPrefix.trim() !== '')
    .map((l) => ({ source: l.source, value: l.policy.publish.slugPrefix }))
  const distinctPrefixes = [...new Set(explicitPrefixes.map((p) => p.value))]
  if (distinctPrefixes.length > 1) {
    conflicts.push({
      kind: 'policy-field-conflict',
      field: 'publish.slugPrefix',
      sources: explicitPrefixes,
      detail: `conflicting publish.slugPrefix values across mandatory policy layers: ${distinctPrefixes.join(', ')}`,
    })
  }

  const explicitVerifications = normalized
    .filter((l) => typeof l.rawPolicy?.skills?.verification === 'string')
    .map((l) => ({ source: l.source, value: l.policy.skills?.verification }))
  const distinctVerifications = [...new Set(explicitVerifications.map((v) => v.value))]
  if (distinctVerifications.length > 1) {
    conflicts.push({
      kind: 'policy-field-conflict',
      field: 'skills.verification',
      sources: explicitVerifications,
      detail: `conflicting skills.verification modes across mandatory policy layers: ${distinctVerifications.join(', ')}`,
    })
  }

  // Mandatory skill collisions with differing content digests fail closed
  const mandatoryByName = new Map<string, Array<{ source: string; version: string | null; sha256: string | null }>>()
  for (const layer of normalized) {
    for (const skill of layer.skills) {
      if (!skill || skill.mandatory !== true || skill.status === 'deprecated') continue
      const digest =
        (skill.sha256 as string | null | undefined) ?? (typeof skill.text === 'string' ? sha256(skill.text) : null)
      const list = mandatoryByName.get(skill.name) ?? []
      list.push({ source: layer.source, version: layer.version, sha256: digest })
      mandatoryByName.set(skill.name, list)
    }
  }
  for (const [name, entries] of mandatoryByName) {
    const digests = [...new Set(entries.map((e) => e.sha256).filter(Boolean))]
    if (digests.length > 1) {
      conflicts.push({
        kind: 'mandatory-skill-conflict',
        skill: name,
        sources: entries,
        detail: `mandatory skill ${JSON.stringify(name)} has conflicting digests across policy layers`,
      })
    }
  }

  const merged = canonicalTeamPolicy({
    autoMergeMemoryAdd,
    ...(mergedPreset !== undefined ? { preset: mergedPreset } : {}),
    publish: {
      enabled: publishEnabled,
      allowSkills,
      denyProjects,
      slugPrefix: distinctPrefixes[0] ?? normalized[0].policy.publish.slugPrefix,
    },
    replay: {
      requireIsolation,
      requireImageDigest,
    },
    skills: {
      requireDigest,
      ...(requirePackageDigest ? { requirePackageDigest: true } : {}),
      requireMandatoryDigest,
      ...(requireSignature ? { requireSignature: true } : {}),
      ...(distinctVerifications.length === 1 ? { verification: distinctVerifications[0] } : {}),
      ...(trustedPublicKeys && trustedPublicKeys.length > 0 ? { trustedPublicKeys } : {}),
      ...(verificationRules ? { verificationRules } : {}),
      ...(staticFindings ? { staticFindings } : {}),
      ...(revocationMaxAgeHours !== undefined ? { revocationMaxAgeHours } : {}),
      ...(allowedSkills !== undefined ? { allowedSkills } : {}),
      ...(deniedSkills ? { deniedSkills } : {}),
      ...(deniedPublicKeys ? { deniedPublicKeys } : {}),
      ...(exemptions ? { exemptions } : {}),
    },
  })

  return { ok: conflicts.length === 0, conflicts, resolved, merged }
}

function problem(kind: string, file: string, detail: string): TeamPolicyProblem {
  return { kind, file, detail }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The normalised policy block: defaults filled, key order fixed, deny list
 * trimmed/deduplicated/sorted. The hash covers this structure only, never
 * operational fields such as `skills`, `version` or `publishedAt`.
 */
export function canonicalTeamPolicy(policy: unknown = {}): CanonicalTeamPolicy {
  const source = plainObject(policy) ? policy : {}
  const replay = plainObject(source.replay) ? source.replay : {}
  const publish = plainObject(source.publish) ? source.publish : {}
  const skills = plainObject(source.skills) ? source.skills : {}
  const denyProjects = Array.isArray(publish.denyProjects)
    ? [...new Set(publish.denyProjects.map((name: unknown) => String(name).trim()).filter(Boolean))].sort()
    : []
  const slugPrefix =
    typeof publish.slugPrefix === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(publish.slugPrefix)
      ? publish.slugPrefix
      : 'nebis'
  const requireDigest = skills.requireDigest === true
  const requirePackageDigest = skills.requirePackageDigest === true
  const requireMandatoryDigest = skills.requireMandatoryDigest === true
  const requireSignature = skills.requireSignature === true
  // Keep an explicit empty list (`[]`) distinct from `undefined` here so
  // multi-parent strict inheritance cannot resurrect keys after a disjoint
  // intersection. `teamPolicyHash` normalises `[]` back to the legacy digest.
  const trustedPublicKeys = Array.isArray(skills.trustedPublicKeys)
    ? [...new Set(skills.trustedPublicKeys.filter((k: unknown): k is string => typeof k === 'string' && k.includes('BEGIN PUBLIC KEY')).map((k) => k.trim()))].sort()
    : undefined
  const verification = ['before-after', 'replay'].includes(skills.verification as string)
    ? (skills.verification as string)
    : undefined
  const staticFindings = skills.staticFindings === 'block' ? 'block' : undefined
  const revocationMaxAgeHours = validRevocationMaxAgeHours(skills.revocationMaxAgeHours)
  const preset = normalizeSecurityPreset(source.preset)
  const allowedSkills = cleanSkillNames(skills.allowedSkills)
  const deniedSkillsList = cleanSkillNames(skills.deniedSkills)
  const deniedPublicKeysList = cleanPublicKeys(skills.deniedPublicKeys)
  const exemptions = cleanExemptions(skills.exemptions)
  const deniedSkills = deniedSkillsList && deniedSkillsList.length > 0 ? deniedSkillsList : undefined
  const deniedPublicKeys = deniedPublicKeysList && deniedPublicKeysList.length > 0 ? deniedPublicKeysList : undefined
  const activeExemptions = exemptions && exemptions.length > 0 ? exemptions : undefined
  const verificationRules =
    Array.isArray(skills.verificationRules) && skills.verificationRules.length > 0 && !skillVerificationRulesError(skills.verificationRules)
      ? skills.verificationRules.map((rule: unknown) => {
          const entry = rule as { match: Record<string, string>; require: unknown }
          return {
            match: Object.fromEntries(Object.entries(entry.match).sort(([a], [b]) => a.localeCompare(b))),
            require: entry.require,
          }
        })
      : undefined
  const canonical: CanonicalTeamPolicy = {
    autoMergeMemoryAdd: source.autoMergeMemoryAdd === true,
    ...(preset !== null ? { preset } : {}),
    publish: {
      allowSkills: publish.allowSkills === true,
      denyProjects,
      enabled: publish.enabled !== false,
      slugPrefix,
    },
    replay: {
      requireImageDigest: replay.requireImageDigest !== false,
      requireIsolation: replay.requireIsolation !== false,
    },
  }
  if (
    requireDigest ||
    requirePackageDigest ||
    requireMandatoryDigest ||
    requireSignature ||
    trustedPublicKeys !== undefined ||
    verification !== undefined ||
    verificationRules !== undefined ||
    staticFindings !== undefined ||
    revocationMaxAgeHours !== undefined ||
    allowedSkills !== undefined ||
    deniedSkills !== undefined ||
    deniedPublicKeys !== undefined ||
    activeExemptions !== undefined
  ) {
    canonical.skills = {
      requireDigest,
      ...(requirePackageDigest ? { requirePackageDigest: true } : {}),
      requireMandatoryDigest,
      ...(requireSignature ? { requireSignature: true } : {}),
      ...(trustedPublicKeys !== undefined ? { trustedPublicKeys } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(verificationRules !== undefined ? { verificationRules } : {}),
      ...(staticFindings !== undefined ? { staticFindings } : {}),
      ...(revocationMaxAgeHours !== undefined ? { revocationMaxAgeHours } : {}),
      ...(allowedSkills !== undefined ? { allowedSkills } : {}),
      ...(deniedSkills !== undefined ? { deniedSkills } : {}),
      ...(deniedPublicKeys !== undefined ? { deniedPublicKeys } : {}),
      ...(activeExemptions !== undefined ? { exemptions: activeExemptions } : {}),
    }
  }
  return canonical
}

/** The 64-hex SHA-256 of the canonical policy block. */
export function teamPolicyHash(policy: unknown): string {
  const canonical = canonicalTeamPolicy(policy)
  if (canonical.skills) {
    const skills = { ...canonical.skills }
    // Legacy manifests that wrote `trustedPublicKeys: []` hashed the same as
    // omitting the field; preserve that digest while keeping `[]` in memory
    // for fail-closed inheritance.
    if (Array.isArray(skills.trustedPublicKeys) && skills.trustedPublicKeys.length === 0) {
      delete skills.trustedPublicKeys
    }
    const remaining = Object.keys(skills)
    if (
      remaining.every((key) => key === 'requireDigest' || key === 'requireMandatoryDigest') &&
      skills.requireDigest === false &&
      skills.requireMandatoryDigest === false
    ) {
      delete canonical.skills
    } else {
      canonical.skills = skills
    }
  }
  return sha256(JSON.stringify(canonical))
}

/**
 * The 64-hex SHA-256 of the replay-relevant subset of team policy
 * (`replay.*` and `skills.verification*`), so changes to unrelated sections
 * such as `publish.*` do not falsely flag in-flight replay runs as drifted.
 */
export function replayPolicyHash(policy: unknown): string {
  const canonical = canonicalTeamPolicy(policy)
  const slice = {
    replay: canonical.replay,
    ...(canonical.skills?.verification !== undefined ? { verification: canonical.skills.verification } : {}),
    ...(canonical.skills?.verificationRules !== undefined ? { verificationRules: canonical.skills.verificationRules } : {}),
  }
  return sha256(JSON.stringify(slice))
}

export function normalizePolicy(raw: unknown, file: string): NormalizedPolicy {
  const problems: TeamPolicyProblem[] = []
  const policy: CanonicalTeamPolicy = canonicalTeamPolicy({})
  if (raw === undefined) return { policy, problems }
  if (!plainObject(raw)) {
    problems.push(problem('manifest-policy', file, 'the team manifest "policy" must be a JSON object'))
    return { policy: null, problems }
  }
  const checkKeys = (object: Record<string, unknown>, allowed: readonly string[], label: string) => {
    for (const key of Object.keys(object)) {
      if (!allowed.includes(key)) {
        problems.push(problem('manifest-policy', file, `${label} has an unknown field ${JSON.stringify(key)}`))
      }
    }
  }
  checkKeys(raw, ['replay', 'autoMergeMemoryAdd', 'publish', 'skills', 'preset'], 'policy')
  if (raw.preset !== undefined) {
    const preset = normalizeSecurityPreset(raw.preset)
    if (preset === null) {
      problems.push(problem('manifest-policy', file, `policy.preset must be one of ${SECURITY_PRESETS.join(', ')}`))
    } else {
      policy.preset = preset
    }
  }
  if (raw.autoMergeMemoryAdd !== undefined) {
    if (typeof raw.autoMergeMemoryAdd !== 'boolean') {
      problems.push(problem('manifest-policy', file, 'policy.autoMergeMemoryAdd must be true or false'))
    } else {
      policy.autoMergeMemoryAdd = raw.autoMergeMemoryAdd
    }
  }
  if (raw.replay !== undefined) {
    if (!plainObject(raw.replay)) {
      problems.push(problem('manifest-policy', file, 'policy.replay must be a JSON object'))
    } else {
      checkKeys(raw.replay, ['requireIsolation', 'requireImageDigest'], 'policy.replay')
      for (const key of ['requireIsolation', 'requireImageDigest'] as const) {
        if (raw.replay[key] === undefined) continue
        if (typeof raw.replay[key] !== 'boolean') {
          problems.push(problem('manifest-policy', file, `policy.replay.${key} must be true or false`))
        } else {
          policy.replay[key] = raw.replay[key]
        }
      }
    }
  }
  if (raw.publish !== undefined) {
    if (!plainObject(raw.publish)) {
      problems.push(problem('manifest-policy', file, 'policy.publish must be a JSON object'))
    } else {
      checkKeys(raw.publish, ['enabled', 'allowSkills', 'denyProjects', 'slugPrefix'], 'policy.publish')
      for (const key of ['enabled', 'allowSkills'] as const) {
        if (raw.publish[key] === undefined) continue
        if (typeof raw.publish[key] !== 'boolean') {
          problems.push(problem('manifest-policy', file, `policy.publish.${key} must be true or false`))
        } else {
          policy.publish[key] = raw.publish[key]
        }
      }
      if (raw.publish.denyProjects !== undefined) {
        if (!Array.isArray(raw.publish.denyProjects)) {
          problems.push(problem('manifest-policy', file, 'policy.publish.denyProjects must be an array of project names'))
        } else {
          const names: string[] = []
          for (const entry of raw.publish.denyProjects) {
            if (typeof entry !== 'string' || entry.trim() === '') {
              problems.push(problem('manifest-policy', file, 'policy.publish.denyProjects must contain non-empty strings'))
              break
            }
            names.push(entry.trim())
          }
          policy.publish.denyProjects = [...new Set(names)].sort()
        }
      }
      if (raw.publish.slugPrefix !== undefined) {
        if (typeof raw.publish.slugPrefix !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(raw.publish.slugPrefix)) {
          problems.push(
            problem('manifest-policy', file, 'policy.publish.slugPrefix must match /^[a-z0-9][a-z0-9-]*$/'),
          )
        } else {
          policy.publish.slugPrefix = raw.publish.slugPrefix
        }
      }
    }
  }
  if (raw.skills !== undefined) {
    if (!plainObject(raw.skills)) {
      problems.push(problem('manifest-policy', file, 'policy.skills must be a JSON object'))
    } else {
      checkKeys(
        raw.skills,
        [
          'requireDigest', 'requirePackageDigest', 'requireMandatoryDigest', 'requireSignature', 'trustedPublicKeys',
          'verification', 'verificationRules', 'staticFindings', 'revocationMaxAgeHours',
          'allowedSkills', 'deniedSkills', 'deniedPublicKeys', 'exemptions',
        ],
        'policy.skills',
      )
      const skillsPolicy: TeamSkillPolicy = { requireDigest: false, requireMandatoryDigest: false }
      for (const key of ['requireDigest', 'requirePackageDigest', 'requireMandatoryDigest', 'requireSignature'] as const) {
        if (raw.skills[key] === undefined) continue
        if (typeof raw.skills[key] !== 'boolean') {
          problems.push(problem('manifest-policy', file, `policy.skills.${key} must be true or false`))
        } else if (key === 'requirePackageDigest') {
          if (raw.skills[key] === true) skillsPolicy.requirePackageDigest = true
        } else if (key !== 'requireSignature' || raw.skills[key] === true) {
          skillsPolicy[key] = raw.skills[key]
        }
      }
      if (raw.skills.trustedPublicKeys !== undefined) {
        if (
          !Array.isArray(raw.skills.trustedPublicKeys) ||
          raw.skills.trustedPublicKeys.some((k: unknown) => typeof k !== 'string' || !k.includes('BEGIN PUBLIC KEY'))
        ) {
          problems.push(problem('manifest-policy', file, 'policy.skills.trustedPublicKeys must be an array of PEM public keys'))
        } else if (raw.skills.trustedPublicKeys.length > 0) {
          skillsPolicy.trustedPublicKeys = [...new Set(raw.skills.trustedPublicKeys.map((k: unknown) => (k as string).trim()))].sort()
        }
      }
      if (raw.skills.verification !== undefined) {
        if (!['before-after', 'replay'].includes(raw.skills.verification as string)) {
          problems.push(problem('manifest-policy', file, 'policy.skills.verification must be before-after or replay'))
        } else {
          skillsPolicy.verification = raw.skills.verification as string
        }
      }
      if (raw.skills.verificationRules !== undefined) {
        const rulesErr = skillVerificationRulesError(raw.skills.verificationRules)
        if (rulesErr) {
          problems.push(problem('manifest-policy', file, `policy.skills.verificationRules ${rulesErr}`))
        } else if ((raw.skills.verificationRules as unknown[]).length > 0) {
          skillsPolicy.verificationRules = raw.skills.verificationRules as TeamVerificationRule[]
        }
      }
      if (raw.skills.staticFindings !== undefined) {
        if (!['warn', 'block'].includes(raw.skills.staticFindings as string)) {
          problems.push(problem('manifest-policy', file, 'policy.skills.staticFindings must be warn or block'))
        } else if (raw.skills.staticFindings === 'block') {
          skillsPolicy.staticFindings = 'block'
        }
      }
      if (raw.skills.revocationMaxAgeHours !== undefined) {
        const age = validRevocationMaxAgeHours(raw.skills.revocationMaxAgeHours)
        if (age === undefined) {
          problems.push(
            problem(
              'manifest-policy',
              file,
              `policy.skills.revocationMaxAgeHours must be an integer from 0 to ${REVOCATION_MAX_AGE_HOURS_LIMIT}`,
            ),
          )
        } else {
          skillsPolicy.revocationMaxAgeHours = age
        }
      }
      for (const key of ['allowedSkills', 'deniedSkills']) {
        if (raw.skills[key] === undefined) continue
        const value = raw.skills[key]
        if (!Array.isArray(value) || value.length > 256) {
          problems.push(problem('manifest-policy', file, `policy.skills.${key} must be an array of at most 256 skill names`))
          continue
        }
        let invalid: unknown = null
        for (const entry of value) {
          if (typeof entry !== 'string' || !SKILL_NAME.test(entry.trim())) {
            invalid = entry
            break
          }
        }
        if (invalid !== null) {
          problems.push(problem('manifest-policy', file, `policy.skills.${key} contains an invalid skill name: ${JSON.stringify(invalid)}`))
          continue
        }
        const normalized = [...new Set(value.map((entry: unknown) => (entry as string).trim()))].sort()
        if (key === 'allowedSkills') {
          // Present-but-empty is meaningful: no skill is allowed. Absence is
          // what means "no allowlist restriction".
          skillsPolicy.allowedSkills = normalized
        } else if (normalized.length > 0) {
          skillsPolicy.deniedSkills = normalized
        }
      }
      if (raw.skills.deniedPublicKeys !== undefined) {
        const value = raw.skills.deniedPublicKeys
        if (
          !Array.isArray(value) ||
          value.some((k: unknown) => typeof k !== 'string' || !k.includes('BEGIN PUBLIC KEY'))
        ) {
          problems.push(problem('manifest-policy', file, 'policy.skills.deniedPublicKeys must be an array of PEM public keys'))
        } else if (value.length > 0) {
          skillsPolicy.deniedPublicKeys = [...new Set(value.map((k: unknown) => (k as string).trim()))].sort()
        }
      }
      if (raw.skills.exemptions !== undefined) {
        const value = raw.skills.exemptions
        if (!Array.isArray(value) || value.length > 64) {
          problems.push(problem('manifest-policy', file, 'policy.skills.exemptions must be an array of at most 64 approval records'))
        } else if (value.length > 0) {
          const seen = new Set<string>()
          const normalized: TeamSkillExemption[] = []
          let entriesOk = true
          for (let index = 0; index < value.length; index += 1) {
            const entry = value[index]
            const label = `policy.skills.exemptions[${index}]`
            if (!plainObject(entry)) {
              problems.push(problem('manifest-policy', file, `${label} must be a JSON object`))
              entriesOk = false
              continue
            }
            for (const key of Object.keys(entry)) {
              if (!['skill', 'code', 'reason', 'approvedBy', 'approvedAt', 'expiresAt', 'ticket'].includes(key)) {
                problems.push(problem('manifest-policy', file, `${label} has an unknown field ${JSON.stringify(key)}`))
                entriesOk = false
              }
            }
            const skill = typeof entry.skill === 'string' ? entry.skill.trim() : null
            if (!skill || !SKILL_NAME.test(skill)) {
              problems.push(problem('manifest-policy', file, `${label}.skill must be a valid skill name`))
              entriesOk = false
            }
            const code = entry.code
            if (typeof code !== 'string' || !WAIVABLE_STATIC_CODES.has(code)) {
              problems.push(
                problem(
                  'manifest-policy',
                  file,
                  `${label}.code ${JSON.stringify(code)} cannot be exempted; only bypass-phrase or second-control-layer may be exempted`,
                ),
              )
              entriesOk = false
            }
            const reason = typeof entry.reason === 'string' ? entry.reason.trim() : ''
            if (!reason || reason.length > 500 || /[\x00-\x1f\x7f]/.test(reason)) {
              problems.push(problem('manifest-policy', file, `${label}.reason must be a non-empty single-line string of at most 500 characters`))
              entriesOk = false
            }
            const approvedBy = typeof entry.approvedBy === 'string' ? entry.approvedBy.trim() : ''
            if (!approvedBy || approvedBy.length > 128 || /[\x00-\x1f\x7f]/.test(approvedBy)) {
              problems.push(problem('manifest-policy', file, `${label}.approvedBy must be a non-empty single-line string of at most 128 characters`))
              entriesOk = false
            }
            if (!validDay(entry.approvedAt)) {
              problems.push(problem('manifest-policy', file, `${label}.approvedAt must be a real YYYY-MM-DD calendar date`))
              entriesOk = false
            }
            if (!validDay(entry.expiresAt)) {
              problems.push(problem('manifest-policy', file, `${label}.expiresAt must be a real YYYY-MM-DD calendar date`))
              entriesOk = false
            } else if (
              validDay(entry.approvedAt) &&
              (entry.expiresAt as string) < (entry.approvedAt as string)
            ) {
              problems.push(problem('manifest-policy', file, `${label}.expiresAt must not be earlier than approvedAt`))
              entriesOk = false
            }
            let ticket: string | undefined
            if (entry.ticket !== undefined) {
              ticket = typeof entry.ticket === 'string' ? entry.ticket.trim() : ''
              if (!ticket || ticket.length > 128 || /[\x00-\x1f\x7f]/.test(ticket)) {
                problems.push(problem('manifest-policy', file, `${label}.ticket must be a non-empty single-line string of at most 128 characters`))
                entriesOk = false
              }
            }
            if (skill && typeof code === 'string') {
              const duplicateKey = `${skill}\u0000${code}`
              if (seen.has(duplicateKey)) {
                problems.push(problem('manifest-policy', file, `${label} duplicates exemption for ${skill}/${code}`))
                entriesOk = false
              }
              seen.add(duplicateKey)
            }
            if (entriesOk) {
              normalized.push({
                skill: skill as string,
                code: code as string,
                reason,
                approvedBy,
                approvedAt: entry.approvedAt as string,
                expiresAt: entry.expiresAt as string,
                ...(ticket !== undefined ? { ticket } : {}),
              })
            }
          }
          if (entriesOk && normalized.length > 0) {
            skillsPolicy.exemptions = normalized.sort(
              (a, b) => a.skill.localeCompare(b.skill) || a.code.localeCompare(b.code),
            )
          }
        }
      }
      if (
        skillsPolicy.requireDigest ||
        skillsPolicy.requirePackageDigest ||
        skillsPolicy.requireMandatoryDigest ||
        skillsPolicy.requireSignature ||
        (skillsPolicy.trustedPublicKeys && skillsPolicy.trustedPublicKeys.length > 0) ||
        skillsPolicy.verification !== undefined ||
        skillsPolicy.verificationRules !== undefined ||
        skillsPolicy.staticFindings !== undefined ||
        skillsPolicy.revocationMaxAgeHours !== undefined ||
        skillsPolicy.allowedSkills !== undefined ||
        skillsPolicy.deniedSkills !== undefined ||
        skillsPolicy.deniedPublicKeys !== undefined ||
        skillsPolicy.exemptions !== undefined
      ) {
        policy.skills = skillsPolicy
      }
    }
  }
  return { policy: problems.length > 0 ? null : policy, problems }
}

/**
 * Apply the team policy over a locally merged config.
 *
 * Personal mode returns the input untouched. A valid team source overrides the
 * security and publishing switches (local edits to `config.json` are ignored).
 * An invalid team source forces the strictest values and marks the config so
 * callers can name the manifest failure instead of falling back to local rules.
 */
export function applyTeamPolicy(
  config: Record<string, unknown> = {},
  teamState: TeamStateInput | null = null,
): Record<string, unknown> {
  if (!teamState || teamState.teamMode !== true) return config
  const attach = (result: Record<string, unknown>) => {
    Object.defineProperty(result, '__teamState', { value: teamState, enumerable: false })
    return result
  }
  // Team mandatory skill caps are hard limits: local config or environment
  // values must not relax them in team mode (personal mode keeps local knobs).
  const hardMandatoryCaps = {
    RECALL_MANDATORY_MAX_ITEMS: DEFAULTS.RECALL_MANDATORY_MAX_ITEMS,
    RECALL_MANDATORY_MAX_BYTES: DEFAULTS.RECALL_MANDATORY_MAX_BYTES,
    RECALL_MANDATORY_MAX_TOKENS: DEFAULTS.RECALL_MANDATORY_MAX_TOKENS,
  }
  if (teamState.valid === true && teamState.policy) {
    const policy = canonicalTeamPolicy(teamState.policy)
    const teamPreset = normalizeSecurityPreset(policy.preset)
    const localPreset = normalizeSecurityPreset(config.SECURITY_PRESET)
    const effectivePreset = stricterPreset(teamPreset, localPreset) ?? DEFAULT_SECURITY_PRESET
    // Baseline fields only materialise into legacy config keys when the team
    // manifest explicitly opts into a preset; manifests without `policy.preset`
    // keep their historical effective configuration byte for byte.
    const presetBaseline = teamPreset !== null ? getPresetDefinition(effectivePreset) : null
    const teamRules = Array.isArray(policy.skills?.verificationRules) ? policy.skills.verificationRules : []
    // SPEC-06 §3.4: team policy force-overrides same-name local config fields.
    // Local config cannot relax a team constraint, and it also cannot silently
    // disable a switch the team policy enables (e.g. autoMergeMemoryAdd: true).
    let effectiveVerification =
      policy.skills?.verification ?? config.SKILL_VERIFICATION ?? 'before-after'
    if (presetBaseline?.skillVerification === 'replay') effectiveVerification = 'replay'
    const declaredLocalRules = Array.isArray(config.SKILL_VERIFICATION_RULES) ? config.SKILL_VERIFICATION_RULES : []
    // POLICY-001: only when the team requirement is replay may a local
    // `before-after` rule weaken it; personal mode and non-replay team policies
    // keep local rules untouched. Local replay rules are moved ahead of
    // before-after rules below so they can tighten a broader team rule.
    const localRules = effectiveVerification === 'replay'
      ? declaredLocalRules.filter(
          (rule) =>
            rule !== null &&
            typeof rule === 'object' &&
            !Array.isArray(rule) &&
            (rule as { require?: unknown }).require === 'replay',
        )
      : declaredLocalRules
    const orderedRules = (() => {
      const all = [...teamRules, ...localRules]
      // Replay rules always run before before-after rules so a local replay
      // rule can tighten a skill even when a broader team before-after rule
      // would otherwise match first.
      return [
        ...all.filter((rule) => (rule as { require?: unknown } | null | undefined)?.require === 'replay'),
        ...all.filter((rule) => (rule as { require?: unknown } | null | undefined)?.require !== 'replay'),
      ]
    })()
    const localRevocation = validRevocationMaxAgeHours(config.REVOCATION_MAX_AGE_HOURS)
    const effectiveRevocationMaxAgeHours =
      stricterRevocationMaxAgeHours([policy.skills?.revocationMaxAgeHours, localRevocation]) ?? 0
    const baseConfig = { ...config }
    // Do not let a filtered-out local rule survive via the `...config` spread.
    delete baseConfig.SKILL_VERIFICATION_RULES
    return attach({
      ...baseConfig,
      teamMode: true,
      ...hardMandatoryCaps,
      REPLAY_REQUIRE_ISOLATION: Boolean(policy.replay.requireIsolation),
      REPLAY_REQUIRE_IMAGE_DIGEST: Boolean(policy.replay.requireImageDigest),
      AUTO_MERGE_MEMORY_ADD: Boolean(policy.autoMergeMemoryAdd),
      PUBLISH_ENABLED: Boolean(policy.publish.enabled),
      PUBLISH_ALLOW_SKILLS: Boolean(policy.publish.allowSkills),
      PUBLISH_DENY_PROJECTS: policy.publish.denyProjects,
      PUBLISH_SLUG_PREFIX: policy.publish.slugPrefix,
      SECURITY_PRESET: effectivePreset,
      SKILL_VERIFICATION: effectiveVerification,
      TEAM_SKILL_VERIFICATION: effectiveVerification,
      ...(orderedRules.length > 0
        ? { SKILL_VERIFICATION_RULES: orderedRules.slice(0, 32) }
        : {}),
      TEAM_REQUIRE_SKILL_DIGEST: Boolean(policy.skills?.requireDigest || presetBaseline?.requireDigest),
      TEAM_REQUIRE_MANDATORY_SKILL_DIGEST: Boolean(policy.skills?.requireMandatoryDigest),
      REVOCATION_MAX_AGE_HOURS: effectiveRevocationMaxAgeHours,
    })
  }
  const invalidLocalRevocation = validRevocationMaxAgeHours(config.REVOCATION_MAX_AGE_HOURS)
  return attach({
    ...config,
    teamMode: true,
    teamPolicyInvalid: true,
    REVOCATION_MAX_AGE_HOURS: invalidLocalRevocation && invalidLocalRevocation > 0 ? invalidLocalRevocation : 0,
    ...hardMandatoryCaps,
    SECURITY_PRESET: 'strict',
    REPLAY_REQUIRE_ISOLATION: true,
    REPLAY_REQUIRE_IMAGE_DIGEST: true,
    AUTO_MERGE_MEMORY_ADD: false,
    PUBLISH_ENABLED: false,
    PUBLISH_ALLOW_SKILLS: false,
    TEAM_REQUIRE_SKILL_DIGEST: true,
    TEAM_REQUIRE_MANDATORY_SKILL_DIGEST: true,
  })
}

/**
 * Merge a parent team's policy into a child team's policy using strict
 * monotonic intersection: a child team may tighten rules, never relax a
 * parent's security or governance restrictions.
 */
export function mergeStrictTeamPolicy(parentPolicy: unknown, childPolicy: unknown): CanonicalTeamPolicy {
  const p = canonicalTeamPolicy(parentPolicy)
  const c = canonicalTeamPolicy(childPolicy)
  const mergedPreset = stricterPreset(p.preset, c.preset)
  const merged: CanonicalTeamPolicy = {
    autoMergeMemoryAdd: p.autoMergeMemoryAdd && c.autoMergeMemoryAdd,
    ...(mergedPreset !== undefined ? { preset: mergedPreset } : {}),
    publish: {
      allowSkills: p.publish.allowSkills && c.publish.allowSkills,
      denyProjects: [...new Set([...p.publish.denyProjects, ...c.publish.denyProjects])].sort(),
      enabled: p.publish.enabled && c.publish.enabled,
      slugPrefix: c.publish.slugPrefix,
    },
    replay: {
      requireImageDigest: p.replay.requireImageDigest || c.replay.requireImageDigest,
      requireIsolation: p.replay.requireIsolation || c.replay.requireIsolation,
    },
  }
  const reqDigest = Boolean(p.skills?.requireDigest || c.skills?.requireDigest)
  const reqPackageDigest = Boolean(p.skills?.requirePackageDigest || c.skills?.requirePackageDigest)
  const reqMandatoryDigest = Boolean(p.skills?.requireMandatoryDigest || c.skills?.requireMandatoryDigest)
  const reqSignature = Boolean(p.skills?.requireSignature || c.skills?.requireSignature)
  // A child team may not broaden the parent's trust anchors: when both sides
  // pin keys, only keys trusted by both survive (matched by SPKI fingerprint).
  // An empty intersection (`[]`) is preserved as a fail-closed empty set rather
  // than dropped to `undefined`, so a second parent in multi-parent `extends`
  // cannot resurrect keys that an earlier parent excluded.
  const trustedPublicKeys = mergeTrustedPublicKeys([
    p.skills?.trustedPublicKeys,
    c.skills?.trustedPublicKeys,
  ])
  const parentRules = Array.isArray(p.skills?.verificationRules) ? p.skills.verificationRules : []
  const childRules = Array.isArray(c.skills?.verificationRules) ? c.skills.verificationRules : []
  const selected = mergeVerificationRuleSelection(
    p.skills?.verification,
    parentRules,
    c.skills?.verification,
    childRules,
  )
  const verification = selected.verification
  const verificationRules = selected.verificationRules
  const staticFindings =
    p.skills?.staticFindings === 'block' || c.skills?.staticFindings === 'block' ? 'block' : undefined
  const revocationMaxAgeHours = stricterRevocationMaxAgeHours([
    p.skills?.revocationMaxAgeHours,
    c.skills?.revocationMaxAgeHours,
  ])
  const allowedSkills = mergeSkillAllowlists([p.skills?.allowedSkills, c.skills?.allowedSkills])
  const deniedSkillsMerged = mergeSkillDenylists([p.skills?.deniedSkills, c.skills?.deniedSkills])
  const deniedSkills = deniedSkillsMerged.length > 0 ? deniedSkillsMerged : undefined
  const deniedKeysMerged = mergeSkillDenylists([p.skills?.deniedPublicKeys, c.skills?.deniedPublicKeys])
  const deniedPublicKeys = deniedKeysMerged.length > 0 ? deniedKeysMerged : undefined
  const exemptionsMerged = mergeExemptionLists([p.skills?.exemptions ?? [], c.skills?.exemptions ?? []])
  const exemptions = exemptionsMerged.length > 0 ? exemptionsMerged : undefined
  if (
    reqDigest ||
    reqPackageDigest ||
    reqMandatoryDigest ||
    reqSignature ||
    trustedPublicKeys !== undefined ||
    verification !== undefined ||
    verificationRules.length > 0 ||
    staticFindings !== undefined ||
    revocationMaxAgeHours !== undefined ||
    allowedSkills !== undefined ||
    deniedSkills !== undefined ||
    deniedPublicKeys !== undefined ||
    exemptions !== undefined
  ) {
    merged.skills = {
      requireDigest: reqDigest,
      ...(reqPackageDigest ? { requirePackageDigest: true } : {}),
      requireMandatoryDigest: reqMandatoryDigest,
      ...(reqSignature ? { requireSignature: true } : {}),
      ...(trustedPublicKeys !== undefined ? { trustedPublicKeys } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(verificationRules.length > 0 ? { verificationRules } : {}),
      ...(staticFindings !== undefined ? { staticFindings } : {}),
      ...(revocationMaxAgeHours !== undefined ? { revocationMaxAgeHours } : {}),
      ...(allowedSkills !== undefined ? { allowedSkills } : {}),
      ...(deniedSkills !== undefined ? { deniedSkills } : {}),
      ...(deniedPublicKeys !== undefined ? { deniedPublicKeys } : {}),
      ...(exemptions !== undefined ? { exemptions } : {}),
    }
  }
  return merged
}

/** One child field overridden by a stricter parent during monotonic inheritance. */
export interface PolicyTighteningConflict {
  field: string
  parentValue: unknown
  childValue: unknown
  effectiveValue: unknown
  reason: 'monotonic-tighten'
}

const PRESET_STRICTNESS: Record<SecurityPreset, number> = { strict: 3, balanced: 2, permissive: 1 }

/**
 * Enumerate the fields where a parent policy monotonically tightened (overrode)
 * a child value during strict inheritance. Used by `remote team validate
 * --explain` to explain conflict rulings without altering merge semantics.
 */
export function policyTighteningConflicts(parentPolicy: unknown, childPolicy: unknown): PolicyTighteningConflict[] {
  const parent = canonicalTeamPolicy(parentPolicy)
  const child = canonicalTeamPolicy(childPolicy)
  const merged = mergeStrictTeamPolicy(parent, child)
  const out: PolicyTighteningConflict[] = []
  const add = (
    field: string,
    parentValue: unknown,
    childValue: unknown,
    effectiveValue: unknown,
    tightened: boolean,
  ) => {
    if (!tightened) return
    if (JSON.stringify(parentValue) === JSON.stringify(childValue)) return
    out.push({
      field,
      parentValue: parentValue ?? null,
      childValue: childValue ?? null,
      effectiveValue: effectiveValue ?? null,
      reason: 'monotonic-tighten',
    })
  }
  const parentPreset = parent.preset
  const childPreset = child.preset
  add(
    'preset',
    parentPreset,
    childPreset,
    merged.preset,
    Boolean(parentPreset && (!childPreset || PRESET_STRICTNESS[parentPreset] > PRESET_STRICTNESS[childPreset])),
  )
  add(
    'autoMergeMemoryAdd',
    parent.autoMergeMemoryAdd,
    child.autoMergeMemoryAdd,
    merged.autoMergeMemoryAdd,
    parent.autoMergeMemoryAdd === false && child.autoMergeMemoryAdd === true,
  )
  add(
    'publish.enabled',
    parent.publish.enabled,
    child.publish.enabled,
    merged.publish.enabled,
    parent.publish.enabled === false && child.publish.enabled === true,
  )
  add(
    'publish.allowSkills',
    parent.publish.allowSkills,
    child.publish.allowSkills,
    merged.publish.allowSkills,
    parent.publish.allowSkills === false && child.publish.allowSkills === true,
  )
  add(
    'replay.requireImageDigest',
    parent.replay.requireImageDigest,
    child.replay.requireImageDigest,
    merged.replay.requireImageDigest,
    parent.replay.requireImageDigest === true && child.replay.requireImageDigest === false,
  )
  add(
    'replay.requireIsolation',
    parent.replay.requireIsolation,
    child.replay.requireIsolation,
    merged.replay.requireIsolation,
    parent.replay.requireIsolation === true && child.replay.requireIsolation === false,
  )
  for (const field of ['requireDigest', 'requirePackageDigest', 'requireMandatoryDigest', 'requireSignature'] as const) {
    const parentValue = parent.skills?.[field] === true
    const childValue = child.skills?.[field] === true
    const effectiveValue = merged.skills?.[field] === true
    add(
      `skills.${field}`,
      parentValue,
      childValue,
      effectiveValue,
      parentValue && !childValue,
    )
  }
  const parentStatic = parent.skills?.staticFindings ?? 'warn'
  const childStatic = child.skills?.staticFindings ?? 'warn'
  add(
    'skills.staticFindings',
    parentStatic,
    childStatic,
    merged.skills?.staticFindings ?? 'warn',
    parent.skills?.staticFindings === 'block' && child.skills?.staticFindings !== 'block',
  )
  const parentVerification = parent.skills?.verification
  const childVerification = child.skills?.verification
  add(
    'skills.verification',
    parentVerification,
    childVerification,
    merged.skills?.verification,
    parentVerification === 'replay' && childVerification !== 'replay',
  )
  const parentAge = parent.skills?.revocationMaxAgeHours
  const childAge = child.skills?.revocationMaxAgeHours
  const effectiveAge = merged.skills?.revocationMaxAgeHours
  add(
    'skills.revocationMaxAgeHours',
    parentAge,
    childAge,
    effectiveAge,
    typeof parentAge === 'number' && parentAge > 0 &&
      effectiveAge === parentAge &&
      (childAge === undefined || childAge === 0 || parentAge < childAge),
  )
  const parentAllowed = parent.skills?.allowedSkills
  const childAllowed = child.skills?.allowedSkills
  const effectiveAllowed = merged.skills?.allowedSkills
  add(
    'skills.allowedSkills',
    parentAllowed,
    childAllowed,
    effectiveAllowed,
    parentAllowed !== undefined &&
      (childAllowed === undefined || JSON.stringify(effectiveAllowed ?? []) !== JSON.stringify(childAllowed)),
  )
  const parentDenied = parent.skills?.deniedSkills
  const childDenied = child.skills?.deniedSkills
  add(
    'skills.deniedSkills',
    parentDenied,
    childDenied,
    merged.skills?.deniedSkills,
    Array.isArray(parentDenied) && parentDenied.some((name) => !(childDenied ?? []).includes(name)),
  )
  const parentDeniedKeys = parent.skills?.deniedPublicKeys
  const childDeniedKeys = child.skills?.deniedPublicKeys
  add(
    'skills.deniedPublicKeys',
    parentDeniedKeys,
    childDeniedKeys,
    merged.skills?.deniedPublicKeys,
    Array.isArray(parentDeniedKeys) && parentDeniedKeys.some((key) => !(childDeniedKeys ?? []).includes(key)),
  )
  const parentTrusted = parent.skills?.trustedPublicKeys
  const childTrusted = child.skills?.trustedPublicKeys
  const effectiveTrusted = merged.skills?.trustedPublicKeys
  add(
    'skills.trustedPublicKeys',
    parentTrusted,
    childTrusted,
    effectiveTrusted,
    Array.isArray(parentTrusted) &&
      (childTrusted === undefined ||
        childTrusted.some((key) => !(effectiveTrusted ?? []).includes(key))),
  )
  return out
}
