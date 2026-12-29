import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { conflictMarker, oneLine } from './text.js'
import { sha256 } from './util.js'
import { ValidationError, assertSkillFrontmatter, assertSkillName } from './validate.js'
import { computeSkillPackage } from './skill-package.js'
import {
  TeamPolicyError,
  applyTeamPolicy,
  canonicalTeamPolicy,
  mergeStrictTeamPolicy,
  normalizePolicy,
  replayPolicyHash,
  teamPolicyHash,
} from './team-policy.js'
import { canonicalReleaseDigest, verifyTeamNodeSignature } from './team-signature.js'

export {
  TeamPolicyError,
  applyTeamPolicy,
  canonicalTeamPolicy,
  detectPolicyConflicts,
  mergeStrictTeamPolicy,
  replayPolicyHash,
  teamPolicyHash,
} from './team-policy.js'
export { canonicalReleaseDigest, verifyTeamNodeSignature } from './team-signature.js'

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
export function teamRoot({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} }: any = {}) {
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

function resolveConfiguredPath(value: any, cwd: any, home: any) {
  const expanded = value.startsWith('~/') ? path.join(home, value.slice(2)) : value
  return path.resolve(cwd, expanded)
}

function hasManifest(dir: any) {
  try {
    return fs.statSync(path.join(dir, TEAM_MANIFEST)).isFile()
  } catch {
    return false
  }
}

function remoteTeamRoot(value: any, cwd: any, home: any) {
  const dir = resolveConfiguredPath(value, cwd, home)
  if (hasManifest(dir)) return dir
  if (path.basename(dir) === 'assets') {
    const parent = path.dirname(dir)
    if (hasManifest(parent)) return parent
  }
  return null
}

function isDirectory(p: any) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function problem(kind: any, file: any, detail: any) {
  return { kind, file, detail }
}

/** The manifest fields the kernel reads; anything else is the provider's. */
export function readManifest(root: any): any {
  const file = path.join(root, TEAM_MANIFEST)
  let text: any
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: any) {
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
  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch (err: any) {
    return { file, manifest: null, problems: [problem('manifest-invalid', file, `the team manifest is not valid JSON (${err.message})`)] }
  }
  const problems: any[] = []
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
  const governed: any = {}
  if (parsed.skills !== undefined) {
    if (!parsed.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills)) {
      problems.push(problem('manifest-field', file, 'the team manifest "skills" must be an object'))
    } else {
      for (const [name, value] of Object.entries(parsed.skills) as Array<[string, any]>) {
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
        let packageDigest = null
        if (value && typeof value === 'object') {
          let fromSha256 = null
          let fromDigest = null
          if (value.packageDigest !== undefined) {
            if (typeof value.packageDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value.packageDigest)) {
              problems.push(
                problem(
                  'manifest-field',
                  file,
                  `skills.${oneLine(name)}.packageDigest must match sha256:<64 lowercase hex>`,
                ),
              )
              continue
            }
            packageDigest = value.packageDigest
          }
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
          packageDigest,
          reason: value && typeof value === 'object' && typeof value.reason === 'string' ? oneLine(value.reason, 200) : null,
          since: value && typeof value === 'object' && typeof value.since === 'string' ? value.since : null,
        }
      }
    }
  }
  const normalizedPolicy = normalizePolicy(parsed.policy, file)
  problems.push(...normalizedPolicy.problems)
  const extendsList: any[] = []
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
export function resolveTeamMode({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} }: any = {}) {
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
      effectivePolicy: null,
      policyHash: null,
      problems: [],
      source: null,
      team: null,
    }
  }
  if (!isDirectory(root)) {
    return {
      teamMode: true,
      valid: false,
      root,
      manifest: null,
      policy: null,
      effectivePolicy: null,
      policyHash: null,
      problems: [problem('root-missing', root, `the team source directory does not exist (${root})`)],
      source,
      team: null,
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
      effectivePolicy: null,
      policyHash: null,
      problems: node.problems,
      source,
      team: null,
    }
  }
  const effectivePolicy = canonicalTeamPolicy(node.effectivePolicy ?? node.manifest.policy)
  const policyHash = teamPolicyHash(effectivePolicy)
  const rPolicyHash = replayPolicyHash(effectivePolicy)
  const team = buildLoadedTeam(root, node)
  return {
    teamMode: true,
    valid: true,
    root,
    manifest: node.manifest,
    policy: effectivePolicy,
    effectivePolicy,
    policyHash,
    replayPolicyHash: rPolicyHash,
    problems: node.problems,
    source,
    team,
  }
}

/**
 * Create a canonical, single-read policy snapshot for governance operations.
 * In strict mode, throws TeamPolicyError when team mode is configured but invalid.
 */
export function createPolicySnapshot(options: any = {}) {
  const { strict = false, ...rest } = options
  const state = resolveTeamMode(rest)
  if (strict && state.teamMode && !state.valid) {
    throw new TeamPolicyError(
      `team policy is invalid: ${state.problems.map((p: any) => p.detail).join('; ') || 'unknown error'}`,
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
    effectivePolicy: state.effectivePolicy ?? state.policy ?? null,
    policyHash: state.policyHash,
    replayPolicyHash: state.replayPolicyHash ?? null,
    problems: state.problems,
    loadedAt: new Date().toISOString(),
  }
}

/**
 * Skills the source offers, validated as strictly as a store skill.
 *
 * A team directory is read-only input from outside this machine's stores, so it
 * gets the same checks a hand-copied skill would: name, size, encoding,
 * frontmatter, and no unresolved merge. A bad skill is skipped and named; it
 * does not take the rest of the source down.
 */
export function readTeamSkills(root: any, problems: any, governed: any = {}, policy: any = null) {
  const dir = path.join(root, 'skills')
  if (!isDirectory(dir)) return []
  const skills: any[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const name = entry.name
    const skillDir = path.join(dir, name)
    const file = path.join(skillDir, 'SKILL.md')
    try {
      assertSkillName(name)
    } catch (err: any) {
      if (!(err instanceof ValidationError)) throw err
      problems.push(problem('skill-name', file, `skills/${name}: ${err.message}`))
      continue
    }
    let bytes: any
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
    } catch (err: any) {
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
    let text: any
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      problems.push(problem('skill-encoding', file, `skills/${name}: the body is not valid UTF-8`))
      continue
    }
    try {
      assertSkillFrontmatter(text, { expectedName: name, label: `skills/${name}/SKILL.md` })
    } catch (err: any) {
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
    const pkg = computeSkillPackage(skillDir)
    if (!pkg.ok) {
      problems.push(
        problem(
          'skill-package-invalid',
          file,
          `skills/${name}: whole-package integrity failed (${pkg.issues.map((item: any) => `${item.code}:${item.file}`).join(', ')})`,
        ),
      )
      continue
    }
    if (state.packageDigest && pkg.digest !== state.packageDigest) {
      problems.push(
        problem(
          'skill-package-digest-mismatch',
          file,
          `skills/${name}: package digest ${pkg.digest} does not match manifest packageDigest ${state.packageDigest}`,
        ),
      )
      continue
    }
    if (!state.packageDigest && policy?.skills?.requirePackageDigest === true) {
      problems.push(
        problem(
          'skill-package-digest-missing',
          file,
          `skills/${name}: team policy requires a pinned packageDigest in ${TEAM_MANIFEST}`,
        ),
      )
      continue
    }
    skills.push({
      name,
      file,
      dir: skillDir,
      sourceRoot: root,
      text,
      hash: actualHash,
      expectedHash: state.sha256 ?? null,
      packageDigest: pkg.digest,
      expectedPackageDigest: state.packageDigest ?? null,
      packageCoverage: state.packageDigest ? 'package' : 'skill-md-only',
      packageFiles: pkg.files.length,
      bytes: bytes.length,
      status: state.status,
      mandatory: Boolean(state.mandatory),
      kind: state.kind ?? (state.mandatory ? 'policy' : 'knowledge'),
      reason: state.reason,
    })
  }
  return skills.sort((a: any, b: any) => a.name.localeCompare(b.name))
}

const MAX_INHERIT_DEPTH = 4

export function loadTeamNode(root: any, { home = os.homedir(), env = process.env, visited = new Set(), depth = 0 }: any = {}) {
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
  const parentBlocked: any[] = []
  const chain = [manifest.id]
  const roots = [root]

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
        roots,
      }
    }
    chain.push(...parent.chain)
    for (const r of parent.roots ?? [parentRoot]) {
      if (!roots.includes(r)) roots.push(r)
    }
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

  const governed: any = manifest.governed ?? {}
  const ownSkills = readTeamSkills(root, problems, governed, effectivePolicy)
  const ownRevoked = (Object.entries(governed) as Array<[string, any]>)
    .filter(([, state]: [string, any]) => state.status === 'revoked')
    .map(([name, state]: [string, any]) => ({ name, reason: state.reason, since: state.since }))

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
    .filter((item: any) => item.kind === 'skill-digest-mismatch' || item.kind === 'skill-digest-missing')
    .map((item: any) => ({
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
    skills: [...mergedSkills.values()].sort((a: any, b: any) => a.name.localeCompare(b.name)),
    problems,
    revoked: [...allRevokedMap.values()],
    blocked: [...blockedMap.values()],
    effectivePolicy,
    chain,
    roots,
  }
}

function buildLoadedTeam(root: any, node: any) {
  const deprecated = node.skills
    .filter((skill: any) => skill.status === 'deprecated')
    .map((skill: any) => ({ name: skill.name, reason: skill.reason }))
  const mandatory = node.skills
    .filter((skill: any) => skill.mandatory === true)
    .map((skill: any) => skill.name)
  const policies = node.skills
    .filter((skill: any) => skill.kind === 'policy' || skill.mandatory === true)
    .map((skill: any) => skill.name)
  return {
    configured: true,
    usable: true,
    root,
    roots: node.roots ?? [root],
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

export function loadTeam({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} }: any = {}) {
  const root = teamRoot({ cwd, home, env, config })
  if (root === null) {
    return { configured: false, usable: false, root: null, roots: [], manifest: null, skills: [], problems: [], revoked: [], blocked: [], deprecated: [], mandatory: [], policies: [], chain: [] }
  }
  const node = loadTeamNode(root, { home, env })
  if (!node.usable) {
    return {
      configured: true,
      usable: false,
      root,
      roots: node.roots ?? [root],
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

/**
 * Reuse the team snapshot already resolved by `loadConfig` (via
 * `resolveTeamMode`) instead of re-reading `nebis-team.json`, so every command
 * observes one policy version and one policyHash.
 */
export function teamForConfig(config: any = {}, { cwd = process.cwd(), home = os.homedir(), env = process.env }: any = {}) {
  const state = config?.__teamState
  if (state) {
    if (state.team) return state.team
    if (state.teamMode !== true) {
      return { configured: false, usable: false, root: null, roots: [], manifest: null, skills: [], problems: [], revoked: [], blocked: [], deprecated: [], mandatory: [], policies: [], chain: [] }
    }
    return {
      configured: true,
      usable: false,
      root: state.root ?? null,
      roots: state.root ? [state.root] : [],
      manifest: null,
      skills: [],
      problems: state.problems ?? [],
      revoked: [],
      blocked: [],
      deprecated: [],
      mandatory: [],
      policies: [],
      chain: [],
    }
  }
  return loadTeam({ cwd, home, env, config })
}
