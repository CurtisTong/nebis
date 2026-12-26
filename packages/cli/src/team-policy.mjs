/**
 * Team policy canonicalisation, strict monotonic inheritance merging, hashing,
 * and local config override application.
 */
import { sha256 } from './util.mjs'
import { DEFAULTS, skillVerificationRulesError } from './risk-config.mjs'

export class TeamPolicyError extends Error {
  constructor(message, options) {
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
export function detectPolicyConflicts(layers = []) {
  const normalized = (Array.isArray(layers) ? layers : []).map((layer, index) => ({
    source: layer?.source ?? `layer-${index + 1}`,
    version: layer?.version ?? null,
    rawPolicy: layer?.policy ?? {},
    policy: canonicalTeamPolicy(layer?.policy ?? {}),
    skills: Array.isArray(layer?.skills) ? layer.skills : [],
  }))
  const conflicts = []
  const resolved = []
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
  const requireMandatoryDigest = normalized.some((l) => l.policy.skills?.requireMandatoryDigest === true)
  const requireSignature = normalized.some((l) => l.policy.skills?.requireSignature === true)
  const staticFindings = normalized.some((l) => l.policy.skills?.staticFindings === 'block') ? 'block' : undefined

  const recordStrict = (field, values, winner) => {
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
  const mandatoryByName = new Map()
  for (const layer of normalized) {
    for (const skill of layer.skills) {
      if (!skill || skill.mandatory !== true || skill.status === 'deprecated') continue
      const digest = skill.sha256 ?? (typeof skill.text === 'string' ? sha256(skill.text) : null)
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
      requireMandatoryDigest,
      ...(requireSignature ? { requireSignature: true } : {}),
      ...(distinctVerifications.length === 1 ? { verification: distinctVerifications[0] } : {}),
      ...(staticFindings ? { staticFindings } : {}),
    },
  })

  return { ok: conflicts.length === 0, conflicts, resolved, merged }
}

function problem(kind, file, detail) {
  return { kind, file, detail }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The normalised policy block: defaults filled, key order fixed, deny list
 * trimmed/deduplicated/sorted. The hash covers this structure only, never
 * operational fields such as `skills`, `version` or `publishedAt`.
 */
export function canonicalTeamPolicy(policy = {}) {
  const source = plainObject(policy) ? policy : {}
  const replay = plainObject(source.replay) ? source.replay : {}
  const publish = plainObject(source.publish) ? source.publish : {}
  const skills = plainObject(source.skills) ? source.skills : {}
  const denyProjects = Array.isArray(publish.denyProjects)
    ? [...new Set(publish.denyProjects.map((name) => String(name).trim()).filter(Boolean))].sort()
    : []
  const slugPrefix =
    typeof publish.slugPrefix === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(publish.slugPrefix)
      ? publish.slugPrefix
      : 'nebis'
  const requireDigest = skills.requireDigest === true
  const requireMandatoryDigest = skills.requireMandatoryDigest === true
  const requireSignature = skills.requireSignature === true
  const trustedPublicKeys = Array.isArray(skills.trustedPublicKeys)
    ? [...new Set(skills.trustedPublicKeys.filter((k) => typeof k === 'string' && k.includes('BEGIN PUBLIC KEY')).map((k) => k.trim()))].sort()
    : undefined
  const verification = ['before-after', 'replay'].includes(skills.verification) ? skills.verification : undefined
  const staticFindings = skills.staticFindings === 'block' ? 'block' : undefined
  const verificationRules =
    Array.isArray(skills.verificationRules) && skills.verificationRules.length > 0 && !skillVerificationRulesError(skills.verificationRules)
      ? skills.verificationRules.map((rule) => ({
          match: Object.fromEntries(Object.entries(rule.match).sort(([a], [b]) => a.localeCompare(b))),
          require: rule.require,
        }))
      : undefined
  const canonical = {
    autoMergeMemoryAdd: source.autoMergeMemoryAdd === true,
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
    requireMandatoryDigest ||
    requireSignature ||
    (trustedPublicKeys && trustedPublicKeys.length > 0) ||
    verification !== undefined ||
    verificationRules !== undefined ||
    staticFindings !== undefined
  ) {
    canonical.skills = {
      requireDigest,
      requireMandatoryDigest,
      ...(requireSignature ? { requireSignature: true } : {}),
      ...(trustedPublicKeys && trustedPublicKeys.length > 0 ? { trustedPublicKeys } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(verificationRules !== undefined ? { verificationRules } : {}),
      ...(staticFindings !== undefined ? { staticFindings } : {}),
    }
  }
  return canonical
}

/** The 64-hex SHA-256 of the canonical policy block. */
export function teamPolicyHash(policy) {
  return sha256(JSON.stringify(canonicalTeamPolicy(policy)))
}

/**
 * The 64-hex SHA-256 of the replay-relevant subset of team policy
 * (`replay.*` and `skills.verification*`), so changes to unrelated sections
 * such as `publish.*` do not falsely flag in-flight replay runs as drifted.
 */
export function replayPolicyHash(policy) {
  const canonical = canonicalTeamPolicy(policy)
  const slice = {
    replay: canonical.replay,
    ...(canonical.skills?.verification !== undefined ? { verification: canonical.skills.verification } : {}),
    ...(canonical.skills?.verificationRules !== undefined ? { verificationRules: canonical.skills.verificationRules } : {}),
  }
  return sha256(JSON.stringify(slice))
}

export function normalizePolicy(raw, file) {
  const problems = []
  const policy = canonicalTeamPolicy({})
  if (raw === undefined) return { policy, problems }
  if (!plainObject(raw)) {
    problems.push(problem('manifest-policy', file, 'the team manifest "policy" must be a JSON object'))
    return { policy: null, problems }
  }
  const checkKeys = (object, allowed, label) => {
    for (const key of Object.keys(object)) {
      if (!allowed.includes(key)) {
        problems.push(problem('manifest-policy', file, `${label} has an unknown field ${JSON.stringify(key)}`))
      }
    }
  }
  checkKeys(raw, ['replay', 'autoMergeMemoryAdd', 'publish', 'skills'], 'policy')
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
      for (const key of ['requireIsolation', 'requireImageDigest']) {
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
      for (const key of ['enabled', 'allowSkills']) {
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
          const names = []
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
        ['requireDigest', 'requireMandatoryDigest', 'requireSignature', 'trustedPublicKeys', 'verification', 'verificationRules', 'staticFindings'],
        'policy.skills',
      )
      const skillsPolicy = { requireDigest: false, requireMandatoryDigest: false }
      for (const key of ['requireDigest', 'requireMandatoryDigest', 'requireSignature']) {
        if (raw.skills[key] === undefined) continue
        if (typeof raw.skills[key] !== 'boolean') {
          problems.push(problem('manifest-policy', file, `policy.skills.${key} must be true or false`))
        } else if (key !== 'requireSignature' || raw.skills[key] === true) {
          skillsPolicy[key] = raw.skills[key]
        }
      }
      if (raw.skills.trustedPublicKeys !== undefined) {
        if (
          !Array.isArray(raw.skills.trustedPublicKeys) ||
          raw.skills.trustedPublicKeys.some((k) => typeof k !== 'string' || !k.includes('BEGIN PUBLIC KEY'))
        ) {
          problems.push(problem('manifest-policy', file, 'policy.skills.trustedPublicKeys must be an array of PEM public keys'))
        } else if (raw.skills.trustedPublicKeys.length > 0) {
          skillsPolicy.trustedPublicKeys = [...new Set(raw.skills.trustedPublicKeys.map((k) => k.trim()))].sort()
        }
      }
      if (raw.skills.verification !== undefined) {
        if (!['before-after', 'replay'].includes(raw.skills.verification)) {
          problems.push(problem('manifest-policy', file, 'policy.skills.verification must be before-after or replay'))
        } else {
          skillsPolicy.verification = raw.skills.verification
        }
      }
      if (raw.skills.verificationRules !== undefined) {
        const rulesErr = skillVerificationRulesError(raw.skills.verificationRules)
        if (rulesErr) {
          problems.push(problem('manifest-policy', file, `policy.skills.verificationRules ${rulesErr}`))
        } else if (raw.skills.verificationRules.length > 0) {
          skillsPolicy.verificationRules = raw.skills.verificationRules
        }
      }
      if (raw.skills.staticFindings !== undefined) {
        if (!['warn', 'block'].includes(raw.skills.staticFindings)) {
          problems.push(problem('manifest-policy', file, 'policy.skills.staticFindings must be warn or block'))
        } else if (raw.skills.staticFindings === 'block') {
          skillsPolicy.staticFindings = 'block'
        }
      }
      if (
        skillsPolicy.requireDigest ||
        skillsPolicy.requireMandatoryDigest ||
        skillsPolicy.requireSignature ||
        (skillsPolicy.trustedPublicKeys && skillsPolicy.trustedPublicKeys.length > 0) ||
        skillsPolicy.verification !== undefined ||
        skillsPolicy.verificationRules !== undefined ||
        skillsPolicy.staticFindings !== undefined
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
export function applyTeamPolicy(config = {}, teamState = null) {
  if (!teamState || teamState.teamMode !== true) return config
  const attach = (result) => {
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
    const teamRules = Array.isArray(policy.skills?.verificationRules) ? policy.skills.verificationRules : []
    const localRules = Array.isArray(config.SKILL_VERIFICATION_RULES) ? config.SKILL_VERIFICATION_RULES : []
    // SPEC-06 §3.4: team policy force-overrides same-name local config fields.
    // Local config cannot relax a team constraint, and it also cannot silently
    // disable a switch the team policy enables (e.g. autoMergeMemoryAdd: true).
    const effectiveVerification =
      policy.skills?.verification ?? config.SKILL_VERIFICATION ?? 'before-after'
    return attach({
      ...config,
      teamMode: true,
      ...hardMandatoryCaps,
      REPLAY_REQUIRE_ISOLATION: Boolean(policy.replay.requireIsolation),
      REPLAY_REQUIRE_IMAGE_DIGEST: Boolean(policy.replay.requireImageDigest),
      AUTO_MERGE_MEMORY_ADD: Boolean(policy.autoMergeMemoryAdd),
      PUBLISH_ENABLED: Boolean(policy.publish.enabled),
      PUBLISH_ALLOW_SKILLS: Boolean(policy.publish.allowSkills),
      PUBLISH_DENY_PROJECTS: policy.publish.denyProjects,
      PUBLISH_SLUG_PREFIX: policy.publish.slugPrefix,
      SKILL_VERIFICATION: effectiveVerification,
      ...(teamRules.length > 0 || localRules.length > 0
        ? { SKILL_VERIFICATION_RULES: [...teamRules, ...localRules].slice(0, 32) }
        : {}),
      TEAM_REQUIRE_SKILL_DIGEST: Boolean(policy.skills?.requireDigest),
      TEAM_REQUIRE_MANDATORY_SKILL_DIGEST: Boolean(policy.skills?.requireMandatoryDigest),
    })
  }
  return attach({
    ...config,
    teamMode: true,
    teamPolicyInvalid: true,
    ...hardMandatoryCaps,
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
export function mergeStrictTeamPolicy(parentPolicy, childPolicy) {
  const p = canonicalTeamPolicy(parentPolicy)
  const c = canonicalTeamPolicy(childPolicy)
  const merged = {
    autoMergeMemoryAdd: p.autoMergeMemoryAdd && c.autoMergeMemoryAdd,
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
  const reqMandatoryDigest = Boolean(p.skills?.requireMandatoryDigest || c.skills?.requireMandatoryDigest)
  const reqSignature = Boolean(p.skills?.requireSignature || c.skills?.requireSignature)
  const parentKeys = Array.isArray(p.skills?.trustedPublicKeys) ? p.skills.trustedPublicKeys : []
  const childKeys = Array.isArray(c.skills?.trustedPublicKeys) ? c.skills.trustedPublicKeys : []
  // A child team may not broaden the parent's trust anchors: when both sides
  // pin keys, only keys trusted by both survive. A side without keys inherits
  // the other side's list (the parent's list still applies when the child adds
  // none).
  const trustedPublicKeys = (parentKeys.length > 0 && childKeys.length > 0
    ? parentKeys.filter((key) => childKeys.includes(key))
    : parentKeys.length > 0
      ? parentKeys
      : childKeys
  ).sort()
  const verification =
    p.skills?.verification === 'replay' || c.skills?.verification === 'replay'
      ? 'replay'
      : (p.skills?.verification ?? c.skills?.verification)
  const verificationRules = [
    ...(Array.isArray(p.skills?.verificationRules) ? p.skills.verificationRules : []),
    ...(Array.isArray(c.skills?.verificationRules) ? c.skills.verificationRules : []),
  ].slice(0, 32)
  const staticFindings =
    p.skills?.staticFindings === 'block' || c.skills?.staticFindings === 'block' ? 'block' : undefined
  if (
    reqDigest ||
    reqMandatoryDigest ||
    reqSignature ||
    trustedPublicKeys.length > 0 ||
    verification !== undefined ||
    verificationRules.length > 0 ||
    staticFindings !== undefined
  ) {
    merged.skills = {
      requireDigest: reqDigest,
      requireMandatoryDigest: reqMandatoryDigest,
      ...(reqSignature ? { requireSignature: true } : {}),
      ...(trustedPublicKeys.length > 0 ? { trustedPublicKeys } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(verificationRules.length > 0 ? { verificationRules } : {}),
      ...(staticFindings !== undefined ? { staticFindings } : {}),
    }
  }
  return merged
}
