import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { conflictMarker, oneLine } from './text.mjs'
import { sha256 } from './util.mjs'
import { skillVerificationRulesError } from './risk-config.mjs'
import { ValidationError, assertSkillFrontmatter, assertSkillName } from './validate.mjs'

/**
 * The external knowledge source: a directory a team already publishes.
 *
 * Nebis implements two knowledge levels itself — project (`.nebis/`) and
 * personal (`~/.nebis/`). Anything wider (a team, an organisation) is *not*
 * built in: publishing, approval and release state are a registry's job, not a
 * file store's. What the kernel reserves is the boundary: a directory that
 * follows this contract is read as a knowledge level, in between the two it
 * owns, and the kernel never writes to it.
 *
 * The contract is a directory:
 *
 *   <team dir>/
 *     nebis-team.json          <- the manifest that marks it as a source
 *     skills/<name>/SKILL.md   <- same shape as a store's skills/
 *
 * The manifest is required. Without it any directory with a `skills/` folder
 * would qualify, and "point TEAM_DIR at this random checkout" would silently
 * promote someone's scratch work to team knowledge.
 */

export class TeamPolicyError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'TeamPolicyError'
  }
}

export const TEAM_MANIFEST = 'nebis-team.json'
/** What a provider may say about one of its skills. */
const SKILL_STATUS = new Set(['published', 'deprecated', 'revoked'])
export const TEAM_SCHEMA = 1

/** Same ceiling as a store skill body: a team cannot ship what a store refuses. */
const MAX_SKILL_BYTES = 256 * 1024

/**
 * Where the team source lives, or null when none is configured.
 *
 * `NEBIS_TEAM_DIR` wins over `TEAM_DIR` so a machine can point a single run at a
 * different checkout without editing config. `~/` is expanded; a relative path
 * resolves against the working directory, the same as every other path the
 * kernel takes from config.
 */
export function teamRoot({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} } = {}) {
  const configured =
    typeof env.NEBIS_TEAM_DIR === 'string' && env.NEBIS_TEAM_DIR.trim() !== ''
      ? env.NEBIS_TEAM_DIR
      : config.TEAM_DIR
  if (typeof configured === 'string' && configured.trim() !== '') {
    return resolveConfiguredPath(configured, cwd, home)
  }
  // The directory provider can share the repository root with the manifest;
  // the old `NEBIS_REMOTE_DIR=<repo>/assets` layout is recognised by looking
  // one level up. An ordinary directory without a manifest is not a team source.
  if (typeof env.NEBIS_REMOTE_DIR === 'string' && env.NEBIS_REMOTE_DIR.trim() !== '') {
    return remoteTeamRoot(env.NEBIS_REMOTE_DIR, cwd, home)
  }
  return null
}

function resolveConfiguredPath(value, cwd, home) {
  const expanded = value.startsWith('~/') ? path.join(home, value.slice(2)) : value
  return path.resolve(cwd, expanded)
}

function hasManifest(dir) {
  try {
    return fs.statSync(path.join(dir, TEAM_MANIFEST)).isFile()
  } catch {
    return false
  }
}

function remoteTeamRoot(value, cwd, home) {
  const dir = resolveConfiguredPath(value, cwd, home)
  if (hasManifest(dir)) return dir
  if (path.basename(dir) === 'assets') {
    const parent = path.dirname(dir)
    if (hasManifest(parent)) return parent
  }
  return null
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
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
    verificationRules !== undefined
  ) {
    canonical.skills = {
      requireDigest,
      requireMandatoryDigest,
      ...(requireSignature ? { requireSignature: true } : {}),
      ...(trustedPublicKeys && trustedPublicKeys.length > 0 ? { trustedPublicKeys } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(verificationRules !== undefined ? { verificationRules } : {}),
    }
  }
  return canonical
}

/** The 64-hex SHA-256 of the canonical policy block. */
export function teamPolicyHash(policy) {
  return sha256(JSON.stringify(canonicalTeamPolicy(policy)))
}

function normalizePolicy(raw, file) {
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
        ['requireDigest', 'requireMandatoryDigest', 'requireSignature', 'trustedPublicKeys', 'verification', 'verificationRules'],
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
      if (
        skillsPolicy.requireDigest ||
        skillsPolicy.requireMandatoryDigest ||
        skillsPolicy.requireSignature ||
        (skillsPolicy.trustedPublicKeys && skillsPolicy.trustedPublicKeys.length > 0) ||
        skillsPolicy.verification !== undefined ||
        skillsPolicy.verificationRules !== undefined
      ) {
        policy.skills = skillsPolicy
      }
    }
  }
  return { policy: problems.length > 0 ? null : policy, problems }
}

/** The manifest fields the kernel reads; anything else is the provider's. */
export function readManifest(root) {
  const file = path.join(root, TEAM_MANIFEST)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    return {
      file,
      manifest: null,
      problems: [
        problem(
          err.code === 'ENOENT' ? 'manifest-missing' : 'manifest-unreadable',
          file,
          err.code === 'ENOENT'
            ? `the team source has no ${TEAM_MANIFEST}; a directory without one is not a team source`
            : `the team manifest cannot be read (${err.code ?? err.message})`,
        ),
      ],
    }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { file, manifest: null, problems: [problem('manifest-invalid', file, `the team manifest is not valid JSON (${err.message})`)] }
  }
  const problems = []
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    problems.push(problem('manifest-invalid', file, 'the team manifest is not a JSON object'))
    return { file, manifest: null, problems }
  }
  if (parsed.schema !== TEAM_SCHEMA) {
    problems.push(
      problem(
        'manifest-schema',
        file,
        `the team manifest schema is ${JSON.stringify(parsed.schema)}, and this kernel reads ${TEAM_SCHEMA}`,
      ),
    )
  }
  for (const key of ['id', 'name']) {
    if (typeof parsed[key] !== 'string' || parsed[key].trim() === '') {
      problems.push(problem('manifest-field', file, `the team manifest needs a non-empty "${key}"`))
    }
  }
  // Per-skill governance. This is the only place the kernel honours a provider's
  // decision: `revoked` means "do not load this any more", `deprecated` means
  // "still valid, but there is a better one". Anything wider (approval trails,
  // release channels, per-project assignment) stays in the registry that
  // produces the directory.
  const governed = {}
  if (parsed.skills !== undefined) {
    if (!parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills)) {
      problems.push(problem('manifest-field', file, 'the team manifest "skills" must be an object'))
    } else {
      for (const [name, value] of Object.entries(parsed.skills)) {
        const status = value && typeof value === 'object' ? value.status ?? 'published' : value
        if (!SKILL_STATUS.has(status)) {
          problems.push(
            problem(
              'manifest-status',
              file,
              `skills.${oneLine(name)} has status ${JSON.stringify(status)}; expected published, deprecated or revoked`,
            ),
          )
          continue
        }
        if (value && typeof value === 'object' && value.mandatory !== undefined && typeof value.mandatory !== 'boolean') {
          problems.push(
            problem(
              'manifest-field',
              file,
              `skills.${oneLine(name)}.mandatory must be true or false`,
            ),
          )
          continue
        }
        if (
          value &&
          typeof value === 'object' &&
          value.kind !== undefined &&
          !['policy', 'knowledge'].includes(value.kind)
        ) {
          problems.push(
            problem(
              'manifest-field',
              file,
              `skills.${oneLine(name)}.kind must be "policy" or "knowledge"`,
            ),
          )
          continue
        }
        let expectedSha256 = null
        if (value && typeof value === 'object') {
          let fromSha256 = null
          let fromDigest = null
          if (value.sha256 !== undefined) {
            if (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) {
              problems.push(
                problem(
                  'manifest-field',
                  file,
                  `skills.${oneLine(name)}.sha256 must be 64 lowercase hex characters`,
                ),
              )
              continue
            }
            fromSha256 = value.sha256
          }
          if (value.digest !== undefined) {
            if (typeof value.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.digest)) {
              problems.push(
                problem(
                  'manifest-field',
                  file,
                  `skills.${oneLine(name)}.digest must match sha256:<64 lowercase hex>`,
                ),
              )
              continue
            }
            fromDigest = value.digest.slice('sha256:'.length)
          }
          if (fromSha256 && fromDigest && fromSha256 !== fromDigest) {
            problems.push(
              problem(
                'manifest-field',
                file,
                `skills.${oneLine(name)}.sha256 and digest do not match`,
              ),
            )
            continue
          }
          expectedSha256 = fromSha256 ?? fromDigest
        }
        const mandatory = Boolean(value && typeof value === 'object' && value.mandatory === true)
        const kind =
          value && typeof value === 'object' && typeof value.kind === 'string'
            ? value.kind
            : mandatory
              ? 'policy'
              : 'knowledge'
        governed[name] = {
          status,
          mandatory,
          kind,
          sha256: expectedSha256,
          reason: value && typeof value === 'object' && typeof value.reason === 'string' ? oneLine(value.reason, 200) : null,
          since: value && typeof value === 'object' && typeof value.since === 'string' ? value.since : null,
        }
      }
    }
  }
  const normalizedPolicy = normalizePolicy(parsed.policy, file)
  problems.push(...normalizedPolicy.problems)
  const extendsList = []
  if (parsed.extends !== undefined) {
    if (!Array.isArray(parsed.extends) || parsed.extends.length > 4) {
      problems.push(problem('manifest-field', file, 'the team manifest "extends" must be an array of at most 4 paths'))
    } else {
      for (const entry of parsed.extends) {
        if (typeof entry !== 'string' || entry.trim() === '' || entry.includes('\0')) {
          problems.push(problem('manifest-field', file, 'the team manifest "extends" entries must be non-empty paths'))
          break
        }
        extendsList.push(entry.trim())
      }
    }
  }
  if (problems.length > 0) return { file, manifest: null, problems }
  return {
    file,
    manifest: {
      schema: parsed.schema,
      id: parsed.id,
      name: parsed.name,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : null,
      provider: typeof parsed.provider === 'string' ? parsed.provider : null,
      description: typeof parsed.description === 'string' ? parsed.description : null,
      extends: extendsList,
      governed,
      policy: normalizedPolicy.policy,
    },
    problems,
  }
}

/**
 * Unified team-mode detection.
 *
 * Explicit team sources (`NEBIS_TEAM_DIR`, `config.TEAM_DIR`) that are missing
 * or malformed stay `teamMode: true, valid: false` so downstream gates fail
 * closed instead of silently falling back to local config. An ordinary
 * `NEBIS_REMOTE_DIR` without a manifest is not a team source at all.
 */
export function resolveTeamMode({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} } = {}) {
  const explicit =
    typeof env.NEBIS_TEAM_DIR === 'string' && env.NEBIS_TEAM_DIR.trim() !== ''
      ? { source: 'env', value: env.NEBIS_TEAM_DIR }
      : typeof config.TEAM_DIR === 'string' && config.TEAM_DIR.trim() !== ''
        ? { source: 'config', value: config.TEAM_DIR }
        : null
  let root = null
  let source = null
  if (explicit) {
    root = resolveConfiguredPath(explicit.value, cwd, home)
    source = explicit.source
  } else if (typeof env.NEBIS_REMOTE_DIR === 'string' && env.NEBIS_REMOTE_DIR.trim() !== '') {
    root = remoteTeamRoot(env.NEBIS_REMOTE_DIR, cwd, home)
    source = root === null ? null : 'remote'
  }
  if (root === null) {
    return {
      teamMode: false,
      valid: false,
      root: null,
      manifest: null,
      policy: null,
      policyHash: null,
      problems: [],
      source: null,
    }
  }
  if (!isDirectory(root)) {
    return {
      teamMode: true,
      valid: false,
      root,
      manifest: null,
      policy: null,
      policyHash: null,
      problems: [problem('root-missing', root, `the team source directory does not exist (${root})`)],
      source,
    }
  }
  const node = loadTeamNode(root, { home, env })
  if (!node.usable || !node.manifest) {
    return {
      teamMode: true,
      valid: false,
      root,
      manifest: null,
      policy: null,
      policyHash: null,
      problems: node.problems,
      source,
      team: null,
    }
  }
  const effectivePolicy = canonicalTeamPolicy(node.effectivePolicy ?? node.manifest.policy)
  const policyHash = teamPolicyHash(effectivePolicy)
  const team = buildLoadedTeam(root, node)
  return {
    teamMode: true,
    valid: true,
    root,
    manifest: node.manifest,
    policy: effectivePolicy,
    policyHash,
    problems: node.problems,
    source,
    team,
  }
}

/**
 * Create a canonical, single-read policy snapshot for governance operations.
 * In strict mode, throws TeamPolicyError when team mode is configured but invalid.
 */
export function createPolicySnapshot(options = {}) {
  const { strict = false, ...rest } = options
  const state = resolveTeamMode(rest)
  if (strict && state.teamMode && !state.valid) {
    throw new TeamPolicyError(
      `team policy is invalid: ${state.problems.map((p) => p.detail).join('; ') || 'unknown error'}`,
    )
  }
  return {
    schema: 'nebis-policy-snapshot/v1',
    teamMode: state.teamMode,
    valid: state.valid,
    team: state.manifest
      ? { id: state.manifest.id, name: state.manifest.name, version: state.manifest.version }
      : null,
    policy: state.policy,
    policyHash: state.policyHash,
    problems: state.problems,
    loadedAt: new Date().toISOString(),
  }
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
 * Skills the source offers, validated as strictly as a store skill.
 *
 * A team directory is read-only input from outside this machine's stores, so it
 * gets the same checks a hand-copied skill would: name, size, encoding,
 * frontmatter, and no unresolved merge. A bad skill is skipped and named; it
 * does not take the rest of the source down.
 */
export function readTeamSkills(root, problems, governed = {}, policy = null) {
  const dir = path.join(root, 'skills')
  if (!isDirectory(dir)) return []
  const skills = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const name = entry.name
    const skillDir = path.join(dir, name)
    const file = path.join(skillDir, 'SKILL.md')
    try {
      assertSkillName(name)
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      problems.push(problem('skill-name', file, `skills/${name}: ${err.message}`))
      continue
    }
    let bytes
    try {
      // A team checkout is untrusted input. A symlinked skill directory or
      // SKILL.md could point at any readable file on this machine (a local
      // skill, a config with a token); only a regular file that really lives
      // inside the team root is accepted.
      const rootReal = fs.realpathSync(root)
      const dirStat = fs.lstatSync(skillDir)
      const fileStat = fs.lstatSync(file)
      if (dirStat.isSymbolicLink() || fileStat.isSymbolicLink()) {
        throw Object.assign(new Error('symlinked skill'), { code: 'ELINK' })
      }
      const realFile = fs.realpathSync(file)
      const rel = path.relative(rootReal, realFile)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw Object.assign(new Error('skill resolves outside the team root'), { code: 'EOUTSIDE' })
      }
      bytes = fs.readFileSync(file)
    } catch (err) {
      problems.push(
        problem(
          'skill-missing',
          file,
          `skills/${name}: no readable SKILL.md (${err.code ?? err.message})`,
        ),
      )
      continue
    }
    if (bytes.length > MAX_SKILL_BYTES) {
      problems.push(
        problem('skill-oversized', file, `skills/${name}: ${bytes.length} bytes exceeds the ${MAX_SKILL_BYTES}-byte limit`),
      )
      continue
    }
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      problems.push(problem('skill-encoding', file, `skills/${name}: the body is not valid UTF-8`))
      continue
    }
    try {
      assertSkillFrontmatter(text, { expectedName: name, label: `skills/${name}/SKILL.md` })
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      problems.push(problem('skill-frontmatter', file, `skills/${name}: ${err.message}`))
      continue
    }
    const conflict = conflictMarker(text, { skipFenced: true })
    if (conflict > 0) {
      problems.push(
        problem(
          'skill-conflict',
          file,
          `skills/${name}: a git merge conflict is left in the body (<<<<<<< at line ${conflict})`,
        ),
      )
      continue
    }
    const state = governed[name] ?? { status: 'published', mandatory: false, kind: 'knowledge', sha256: null, reason: null, since: null }
    // A revoked skill is not knowledge any more. Loading it would keep a rule
    // the team has withdrawn in front of every agent, which is the failure the
    // status exists to prevent.
    if (state.status === 'revoked') continue
    const actualHash = sha256(text)
    const digestRequired =
      policy?.skills?.requireDigest === true ||
      (state.mandatory === true && policy?.skills?.requireMandatoryDigest === true)
    if (state.sha256 && state.sha256 !== actualHash) {
      problems.push(
        problem(
          'skill-digest-mismatch',
          file,
          `skills/${name}: SHA-256 ${actualHash} does not match manifest digest ${state.sha256}`,
        ),
      )
      continue
    }
    if (!state.sha256 && digestRequired) {
      problems.push(
        problem(
          'skill-digest-missing',
          file,
          `skills/${name}: team policy requires a pinned SHA-256 digest in ${TEAM_MANIFEST}`,
        ),
      )
      continue
    }
    skills.push({
      name,
      file,
      dir: skillDir,
      text,
      hash: actualHash,
      expectedHash: state.sha256 ?? null,
      bytes: bytes.length,
      status: state.status,
      mandatory: Boolean(state.mandatory),
      kind: state.kind ?? (state.mandatory ? 'policy' : 'knowledge'),
      reason: state.reason,
    })
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Load the configured source.
 *
 * `usable` is about the source as a whole: a missing directory or a bad
 * manifest means the kernel does not know what it is reading, so it reads
 * nothing. A single bad skill is a `problem` with `usable: true` — the rest of
 * the source is still knowledge the team published.
 */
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
  if (
    reqDigest ||
    reqMandatoryDigest ||
    reqSignature ||
    trustedPublicKeys.length > 0 ||
    verification !== undefined ||
    verificationRules.length > 0
  ) {
    merged.skills = {
      requireDigest: reqDigest,
      requireMandatoryDigest: reqMandatoryDigest,
      ...(reqSignature ? { requireSignature: true } : {}),
      ...(trustedPublicKeys.length > 0 ? { trustedPublicKeys } : {}),
      ...(verification !== undefined ? { verification } : {}),
      ...(verificationRules.length > 0 ? { verificationRules } : {}),
    }
  }
  return merged
}

const MAX_INHERIT_DEPTH = 4

function sortedObjectHash(value) {
  return sha256(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  ))
}

// The release digest is the same canonical hash @nebis/registry writes:
// sha256 over {schema,id,version,metadataHash,skills}, so a manifest edited
// after signing is rejected even if its `digest` field was left untouched.
function canonicalReleaseDigest(raw) {
  const { schema, id, version, digest, publishedAt, ...metadata } = raw
  const skills = Object.fromEntries(
    Object.entries(metadata.skills ?? {})
      .filter(([, state]) => state && state.status !== 'revoked' && typeof state.sha256 === 'string')
      .map(([name, state]) => [name, state.sha256]),
  )
  const metadataHash = sortedObjectHash(metadata)
  return sortedObjectHash({ schema, id, version, metadataHash, skills })
}

function verifyTeamNodeSignature(root, manifest, effectivePolicy) {
  if (effectivePolicy?.skills?.requireSignature !== true) return null
  const sigFile = path.join(root, 'nebis-team.sig')
  if (!fs.existsSync(sigFile)) {
    return problem('signature-missing', sigFile, 'team policy requires a verified nebis-team.sig release signature')
  }
  let envelope
  try {
    envelope = JSON.parse(fs.readFileSync(sigFile, 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, 'nebis-team.sig is not valid JSON')
  }
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, TEAM_MANIFEST), 'utf8'))
  } catch {
    return problem('signature-invalid', sigFile, 'nebis-team.json could not be re-read for digest verification')
  }
  const actualDigest = canonicalReleaseDigest(raw)
  if (typeof raw.digest !== 'string' || raw.digest !== actualDigest) {
    return problem(
      'signature-invalid',
      sigFile,
      'nebis-team.json digest does not match its recomputed release digest',
    )
  }
  if (
    !envelope ||
    envelope.schema !== 1 ||
    envelope.algorithm !== 'ed25519' ||
    typeof envelope.signature !== 'string' ||
    envelope.id !== raw.id ||
    envelope.version !== raw.version ||
    envelope.digest !== actualDigest
  ) {
    return problem('signature-invalid', sigFile, 'nebis-team.sig envelope does not match nebis-team.json')
  }
  // Trust anchors come only from the team policy; a local environment variable
  // must not be able to add a trusted signer in team mode.
  const keys = Array.isArray(effectivePolicy?.skills?.trustedPublicKeys)
    ? effectivePolicy.skills.trustedPublicKeys
    : []
  if (keys.length === 0) {
    return problem('signature-untrusted', sigFile, 'no trusted public keys configured to verify nebis-team.sig')
  }
  const payload = Buffer.from(`nebis-team/v1:${envelope.id}:${envelope.version}:${envelope.digest}`, 'utf8')
  const sigBytes = Buffer.from(envelope.signature, 'base64')
  for (const pem of keys) {
    try {
      const pubKey = crypto.createPublicKey(pem)
      if (crypto.verify(null, payload, pubKey, sigBytes)) return null
    } catch {
      /* try next key */
    }
  }
  return problem('signature-invalid', sigFile, 'nebis-team.sig failed Ed25519 verification against trusted public keys')
}

function loadTeamNode(root, { home = os.homedir(), env = process.env, visited = new Set(), depth = 0 } = {}) {
  let canonicalRoot = root
  try {
    canonicalRoot = fs.realpathSync(root)
  } catch {
    /* handled by isDirectory check below */
  }
  if (visited.has(canonicalRoot)) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: [problem('extends-cycle', root, `team inheritance cycle detected at ${root}`)],
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }
  if (depth > MAX_INHERIT_DEPTH) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: [problem('extends-depth', root, `team inheritance exceeds maximum depth of ${MAX_INHERIT_DEPTH}`)],
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }
  if (!isDirectory(root)) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: [problem('root-missing', root, `the team source directory does not exist (${root})`)],
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }
  const { manifest, problems: manifestProblems } = readManifest(root)
  if (manifest === null) {
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems: manifestProblems,
      revoked: [],
      blocked: [],
      effectivePolicy: null,
      chain: [],
    }
  }

  const nextVisited = new Set(visited)
  nextVisited.add(canonicalRoot)

  const problems = [...manifestProblems]
  let effectivePolicy = manifest.policy
  const parentSkills = new Map()
  const parentMandatory = new Map()
  const parentRevoked = new Map()
  const parentBlocked = []
  const chain = [manifest.id]

  for (const rel of manifest.extends ?? []) {
    const parentRoot = resolveConfiguredPath(rel, root, home)
    const parent = loadTeamNode(parentRoot, { home, env, visited: nextVisited, depth: depth + 1 })
    problems.push(...parent.problems)
    if (!parent.usable) {
      // Fail closed: a broken or missing parent team must not silently drop
      // inherited security restrictions.
      return {
        usable: false,
        manifest: null,
        skills: [],
        problems,
        revoked: [...parentRevoked.values()],
        blocked: [...parentBlocked],
        effectivePolicy: null,
        chain,
      }
    }
    chain.push(...parent.chain)
    if (parent.effectivePolicy) {
      effectivePolicy = mergeStrictTeamPolicy(parent.effectivePolicy, effectivePolicy)
    }
    for (const r of parent.revoked) {
      if (!parentRevoked.has(r.name)) parentRevoked.set(r.name, r)
    }
    parentBlocked.push(...parent.blocked)
    for (const skill of parent.skills) {
      const inherited = { ...skill, inheritedFrom: skill.inheritedFrom ?? parent.manifest.id }
      if (skill.mandatory === true || skill.kind === 'policy') {
        if (!parentMandatory.has(skill.name)) parentMandatory.set(skill.name, inherited)
      }
      if (!parentSkills.has(skill.name)) parentSkills.set(skill.name, inherited)
    }
  }

  const sigProblem = verifyTeamNodeSignature(root, manifest, effectivePolicy)
  if (sigProblem) {
    problems.push(sigProblem)
    return {
      usable: false,
      manifest: null,
      skills: [],
      problems,
      revoked: [...parentRevoked.values()],
      blocked: [...parentBlocked],
      effectivePolicy,
      chain,
    }
  }

  const governed = manifest.governed ?? {}
  const ownSkills = readTeamSkills(root, problems, governed, effectivePolicy)
  const ownRevoked = Object.entries(governed)
    .filter(([, state]) => state.status === 'revoked')
    .map(([name, state]) => ({ name, reason: state.reason, since: state.since }))

  const allRevokedMap = new Map(parentRevoked)
  for (const r of ownRevoked) allRevokedMap.set(r.name, r)

  const mergedSkills = new Map()
  // 1. Parent mandatory policies always take precedence and cannot be shadowed by child teams.
  for (const [name, skill] of parentMandatory) {
    if (allRevokedMap.has(name)) continue
    mergedSkills.set(name, skill)
  }
  // 2. Child team's own skills (unless revoked by parent or shadowed by parent mandatory policy).
  for (const skill of ownSkills) {
    if (allRevokedMap.has(skill.name)) continue
    if (mergedSkills.has(skill.name)) continue
    mergedSkills.set(skill.name, skill)
  }
  // 3. Inherited non-mandatory parent knowledge skills fill in remaining names.
  for (const [name, skill] of parentSkills) {
    if (allRevokedMap.has(name)) continue
    if (mergedSkills.has(name)) continue
    mergedSkills.set(name, skill)
  }

  const ownBlocked = problems
    .filter((item) => item.kind === 'skill-digest-mismatch' || item.kind === 'skill-digest-missing')
    .map((item) => ({
      name: path.basename(path.dirname(item.file)),
      kind: item.kind,
      reason: item.detail,
    }))
  const blockedMap = new Map()
  for (const b of [...parentBlocked, ...ownBlocked]) {
    if (!blockedMap.has(b.name)) blockedMap.set(b.name, b)
  }

  return {
    usable: true,
    manifest,
    skills: [...mergedSkills.values()].sort((a, b) => a.name.localeCompare(b.name)),
    problems,
    revoked: [...allRevokedMap.values()],
    blocked: [...blockedMap.values()],
    effectivePolicy,
    chain,
  }
}

function buildLoadedTeam(root, node) {
  const deprecated = node.skills
    .filter((skill) => skill.status === 'deprecated')
    .map((skill) => ({ name: skill.name, reason: skill.reason }))
  const mandatory = node.skills
    .filter((skill) => skill.mandatory === true)
    .map((skill) => skill.name)
  const policies = node.skills
    .filter((skill) => skill.kind === 'policy' || skill.mandatory === true)
    .map((skill) => skill.name)
  return {
    configured: true,
    usable: true,
    root,
    manifest: node.manifest,
    policy: node.effectivePolicy,
    policyHash: teamPolicyHash(node.effectivePolicy ?? node.manifest?.policy ?? {}),
    skills: node.skills,
    problems: node.problems,
    revoked: node.revoked,
    blocked: node.blocked,
    deprecated,
    mandatory,
    policies,
    chain: node.chain,
  }
}

export function loadTeam({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} } = {}) {
  const root = teamRoot({ cwd, home, env, config })
  if (root === null) {
    return { configured: false, usable: false, root: null, manifest: null, skills: [], problems: [], revoked: [], blocked: [], deprecated: [], mandatory: [], policies: [], chain: [] }
  }
  const node = loadTeamNode(root, { home, env })
  if (!node.usable) {
    return {
      configured: true,
      usable: false,
      root,
      manifest: null,
      skills: [],
      problems: node.problems,
      revoked: [],
      blocked: [],
      deprecated: [],
      mandatory: [],
      policies: [],
      chain: [],
    }
  }
  return buildLoadedTeam(root, node)
}
