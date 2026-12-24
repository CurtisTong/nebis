import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { conflictMarker, oneLine } from './text.mjs'
import { sha256 } from './util.mjs'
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
  const configured = env.NEBIS_TEAM_DIR ?? config.TEAM_DIR
  if (typeof configured !== 'string' || configured.trim() === '') return null
  const expanded = configured.startsWith('~/') ? path.join(home, configured.slice(2)) : configured
  return path.resolve(cwd, expanded)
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

/** The manifest fields the kernel reads; anything else is the provider's. */
function readManifest(root) {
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
        governed[name] = {
          status,
          mandatory: Boolean(value && typeof value === 'object' && value.mandatory === true),
          reason: value && typeof value === 'object' && typeof value.reason === 'string' ? oneLine(value.reason, 200) : null,
          since: value && typeof value === 'object' && typeof value.since === 'string' ? value.since : null,
        }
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
      governed,
    },
    problems,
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
function readTeamSkills(root, problems, governed = {}) {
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
    const state = governed[name] ?? { status: 'published', reason: null, since: null }
    // A revoked skill is not knowledge any more. Loading it would keep a rule
    // the team has withdrawn in front of every agent, which is the failure the
    // status exists to prevent.
    if (state.status === 'revoked') continue
    skills.push({
      name,
      file,
      dir: skillDir,
      text,
      hash: sha256(text),
      bytes: bytes.length,
      status: state.status,
      mandatory: Boolean(state.mandatory),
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
export function loadTeam({ cwd = process.cwd(), home = os.homedir(), env = process.env, config = {} } = {}) {
  const root = teamRoot({ cwd, home, env, config })
  if (root === null) {
    return { configured: false, usable: false, root: null, manifest: null, skills: [], problems: [], revoked: [], deprecated: [], mandatory: [] }
  }
  if (!isDirectory(root)) {
    return {
      configured: true,
      usable: false,
      root,
      manifest: null,
      skills: [],
      problems: [problem('root-missing', root, `the team source directory does not exist (${root})`)],
      revoked: [],
      deprecated: [],
      mandatory: [],
    }
  }
  const { manifest, problems: manifestProblems } = readManifest(root)
  if (manifest === null) {
    return {
      configured: true,
      usable: false,
      root,
      manifest: null,
      skills: [],
      problems: manifestProblems,
      revoked: [],
      deprecated: [],
      mandatory: [],
    }
  }
  const problems = [...manifestProblems]
  const governed = manifest.governed ?? {}
  const skills = readTeamSkills(root, problems, governed)
  // Names the provider withdrew. They are not loaded, and `export` prunes a link
  // that was created while they were still published.
  const revoked = Object.entries(governed)
    .filter(([, state]) => state.status === 'revoked')
    .map(([name, state]) => ({ name, reason: state.reason, since: state.since }))
  const deprecated = skills
    .filter((skill) => skill.status === 'deprecated')
    .map((skill) => ({ name: skill.name, reason: skill.reason }))
  const mandatory = skills
    .filter((skill) => skill.mandatory === true)
    .map((skill) => skill.name)
  return { configured: true, usable: true, root, manifest, skills, problems, revoked, deprecated, mandatory }
}
