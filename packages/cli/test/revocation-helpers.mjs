/**
 * Shared fixtures for SPEC-26 revocation tests. All state lives under an
 * isolated temp root with an independent HOME; no network or real store writes.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { computeSkillPackage } from '../dist/skill-package.js'
import { sha256 } from '../dist/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const BIN = path.resolve(HERE, '..', 'bin', 'nebis.mjs')

export function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER', 'NEBIS_TEAM_PUBLIC_KEY']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

export function runCli(args, { cwd, env, expectExit = null, input } = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30000,
  })
  if (expectExit !== null) {
    assert.equal(res.status, expectExit, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
  return res
}

export function jsonOf(res) {
  return JSON.parse(res.stdout)
}

export function skillBody(name, description = `${name} workflow`, tail = `Follow ${name}.`) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${tail}\n`
}

export function writeSkillAt(storeRoot, name, text) {
  const dir = path.join(storeRoot, 'skills', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text, 'utf8')
  return dir
}

export function writeTeamSkill(teamDir, name, text) {
  return writeSkillAt(teamDir, name, text)
}

export function makeSandbox(t, { prefix = 'nebis-rev-', withProject = true, withUser = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => {
    try {
      fs.chmodSync(root, 0o755)
    } catch {
      /* ignore */
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(team, { recursive: true })
  if (withProject) {
    fs.mkdirSync(path.join(project, '.git'), { recursive: true })
    runCli(['init', '--scope', 'project', '--json'], { cwd: project, env: cleanEnv(home), expectExit: 0 })
  }
  if (withUser) {
    fs.mkdirSync(home, { recursive: true })
    runCli(['init', '--scope', 'user', '--json'], { cwd: home, env: cleanEnv(home), expectExit: 0 })
  }
  return { root, home, project, team, env: { ...cleanEnv(home), NEBIS_TEAM_DIR: team } }
}

export function makeTeamRepo(teamDir, {
  id = 'acme-team',
  name = id,
  version = '1.0.0',
  publishedAt = null,
  extends: extendsList = [],
  policy = {},
  skills = {},
  tombstones = null,
  revokedVersions = null,
} = {}) {
  fs.mkdirSync(path.join(teamDir, 'skills'), { recursive: true })
  const manifestSkills = {}
  for (const [skillName, spec] of Object.entries(skills)) {
    const text = typeof spec === 'string' ? spec : spec.text
    const dir = path.join(teamDir, 'skills', skillName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), text, 'utf8')
    const pkg = computeSkillPackage(dir)
    assert.equal(pkg.ok, true)
    const isRevoked = (spec.status ?? 'published') === 'revoked'
    const includeDigest = spec.includeDigest !== false
    manifestSkills[skillName] = {
      status: spec.status ?? 'published',
      ...(includeDigest ? { sha256: sha256(text), packageDigest: pkg.digest } : {}),
      ...(spec.version ? { version: spec.version } : {}),
      ...(spec.mandatory ? { mandatory: true } : {}),
      ...(spec.kind ? { kind: spec.kind } : {}),
      ...(spec.reason ? { reason: spec.reason } : {}),
      ...(spec.since ? { since: spec.since } : {}),
      ...(spec.revokedAt ? { revokedAt: spec.revokedAt } : {}),
      ...(isRevoked && !includeDigest ? {} : {}),
    }
  }
  const manifest = {
    schema: 1,
    id,
    name,
    version,
    ...(publishedAt ? { publishedAt } : {}),
    ...(extendsList.length > 0 ? { extends: extendsList } : {}),
    policy,
    skills: manifestSkills,
    ...(tombstones ? { tombstones } : {}),
    ...(revokedVersions ? { revokedVersions } : {}),
  }
  fs.writeFileSync(path.join(teamDir, 'nebis-team.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

export function readLedger(file) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

export function projectLedger(project) {
  return path.join(project, '.nebis', 'ledger.jsonl')
}

export function userLedger(home) {
  return path.join(home, '.nebis', 'ledger.jsonl')
}

export function snapshotDir(project) {
  return path.join(project, '.nebis', 'exports', 'snapshots')
}

export function snapshotLeafPaths(project, skillName) {
  const root = snapshotDir(project)
  if (!fs.existsSync(root)) return []
  const leaves = []
  for (const digestDir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!digestDir.isDirectory()) continue
    const leaf = path.join(root, digestDir.name, skillName)
    if (fs.existsSync(leaf)) leaves.push(leaf)
  }
  return leaves
}
