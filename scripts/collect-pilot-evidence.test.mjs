import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  collectPilotEvidence,
  computeDrift,
  sanitizeText,
  summarizeDependencyClosure,
} from './collect-pilot-evidence.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'collect-pilot-evidence.mjs')
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')

function makeTeam(root, { tamper = false, preset = 'strict' } = {}) {
  const team = path.join(root, 'team-repo')
  const skillDir = path.join(team, 'skills', 'demo')
  fs.mkdirSync(path.join(team, 'assets'), { recursive: true })
  fs.mkdirSync(skillDir, { recursive: true })
  const body = `---\nname: demo\ndescription: demo workflow\n---\n\nFollow the documented workflow.\n`
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body)
  fs.writeFileSync(path.join(skillDir, 'skill-manifest.json'), JSON.stringify({
    capabilities: {
      fs: { read: ['workspace'], write: [] },
      net: { egress: [] },
      exec: { mode: 'none', commands: [] },
      secrets: { env: [] },
      mcp: { servers: [], tools: [] },
    },
  }, null, 2))
  fs.writeFileSync(path.join(team, 'assets', 'index.json'), JSON.stringify({ schema: 1, pages: {} }))
  const manifest = {
    schema: 1,
    id: 'team-fixture',
    name: 'Team Fixture',
    version: '1.0.0',
    publishedAt: '2026-12-31T00:00:00Z',
    policy: {
      preset,
      skills: { requireDigest: true, staticFindings: 'block' },
    },
    skills: {
      demo: { status: 'published', sha256: sha256(tamper ? `${body}\nchanged` : body) },
    },
  }
  fs.writeFileSync(path.join(team, 'nebis-team.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return team
}

function snapshotTree(dir) {
  const out = {}
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out[path.relative(dir, full)] = sha256(fs.readFileSync(full))
    }
  }
  walk(dir)
  return out
}

function runCollector(args, options = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: 60000,
  })
}

test('sanitizeText removes configured roots and local path shapes', () => {
  const userPath = ['', 'Users', 'alice', 'private', 'skills'].join('/')
  const homePath = ['', 'home', 'bob', 'project'].join('/')
  const winPath = ['C:', 'Users', 'carol', 'secret.txt'].join('\\')
  const raw = `team=${userPath}/team project=${homePath} win=${winPath}`
  const cleaned = sanitizeText(raw, [[`${userPath}/team`, '<team-dir>'], [homePath, '<project-dir>']])
  assert.match(cleaned, /team=<team-dir>/)
  assert.match(cleaned, /project=<project-dir>/)
  assert.match(cleaned, /win=<local-path>/)
  assert.equal(cleaned.includes(userPath), false)
  assert.equal(cleaned.includes(homePath), false)
  assert.equal(cleaned.includes(winPath), false)
})

test('computeDrift reports policyHash, summary and decision mismatches', () => {
  const validate = {
    ok: true,
    policyHash: 'a'.repeat(64),
    skillTrust: {
      ok: true,
      source: { usable: true },
      summary: { total: 1, admitted: 1, denied: 0, excluded: 0, unknown: 0 },
      skills: [{ skill: 'demo', admission: 'admitted', reasons: [] }],
    },
  }
  const doctor = {
    team: { policyHash: 'a'.repeat(64) },
    skillTrust: {
      ok: true,
      team: {
        ok: true,
        source: { usable: true, policyHash: 'a'.repeat(64) },
        summary: { total: 1, admitted: 1, denied: 0, excluded: 0, unknown: 0 },
        skills: [{ skill: 'demo', admission: 'admitted', reasons: [] }],
      },
    },
  }
  assert.deepEqual(computeDrift(validate, doctor), { detected: false, differences: [] })

  const drifted = {
    ...doctor,
    team: { policyHash: 'b'.repeat(64) },
    skillTrust: {
      ...doctor.skillTrust,
      team: {
        ...doctor.skillTrust.team,
        ok: false,
        summary: { total: 1, admitted: 0, denied: 1, excluded: 0, unknown: 0 },
        skills: [{ skill: 'demo', admission: 'denied', reasons: [{ code: 'skill-digest-mismatch' }] }],
      },
    },
  }
  const result = computeDrift(validate, drifted)
  assert.equal(result.detected, true)
  assert.ok(result.differences.some((entry) => entry.startsWith('policyHash:')))
  assert.ok(result.differences.some((entry) => entry.startsWith('team.ok:')))
  assert.ok(result.differences.some((entry) => entry.startsWith('summary.denied:')))
  assert.ok(result.differences.some((entry) => entry.startsWith('skill.demo:')))
})

test('summarizeDependencyClosure exposes blocked reason codes and transitive skills', () => {
  const closure = summarizeDependencyClosure({
    skills: [
      {
        skill: 'demo',
        admission: 'denied',
        reasons: [{ code: 'dependency-node-missing' }, { code: 'signature-invalid' }],
        dependencies: { transitiveSkills: ['shared-util'] },
      },
    ],
  })
  assert.equal(closure.ok, false)
  assert.deepEqual(closure.reasonCodes, ['dependency-node-missing'])
  assert.deepEqual(closure.transitiveSkills, ['shared-util'])
  assert.deepEqual(summarizeDependencyClosure(null), {
    ok: null,
    reasonCodes: [],
    transitiveSkills: [],
    note: 'team skill trust unavailable',
  })
})

test('collect-pilot-evidence emits a sanitized valid row and JSON summary without modifying the team repo', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-pilot-collector-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const team = makeTeam(root)
  const project = path.join(root, 'project')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const before = snapshotTree(team)

  const res = runCollector([
    '--team-dir', team,
    '--project-dir', project,
    '--team-alias', 'pilot-alpha',
    '--json',
  ])
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.format, 'nebis-pilot-evidence/v1')
  assert.equal(summary.sanitized, true)
  assert.equal(summary.realTeamRequired, true)
  assert.equal(summary.teamAlias, 'pilot-alpha')
  assert.match(summary.policyHash, /^[a-f0-9]{64}$/)
  assert.equal(summary.preset, 'strict')
  assert.equal(typeof summary.enforcementTier, 'string')
  assert.equal(summary.refusal.triggered, false)
  assert.equal(summary.refusal.exitCode, 0)
  assert.equal(summary.refusalExitCode, 0)
  assert.deepEqual(summary.reasonCodes, [])
  assert.equal(summary.drift.detected, false)
  assert.deepEqual(summary.driftCheck, summary.drift)
  assert.equal(summary.dependencyClosure.ok, true)
  assert.equal(summary.provenance.format, 'nebis-admission-provenance/v1')
  assert.match(summary.markdownRow, /^\| pilot-alpha \|/)
  assert.match(summary.markdownRow, /sanitized: true/)
  assert.match(summary.markdownRow, /realTeamRequired: true/)
  assert.equal(summary.markdownRow.split('|').length - 2, 12)
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes(root), false)
  assert.equal(serialized.includes(team), false)
  assert.equal(serialized.includes(project), false)
  assert.equal(serialized.includes(os.homedir()), false)
  assert.equal(/\/Users\//.test(serialized), false)
  assert.equal(/\/home\//.test(serialized), false)

  // Text mode prints only the copy-pasteable Markdown row.
  const text = runCollector(['--team-dir', team, '--team-alias', 'pilot-alpha'])
  assert.equal(text.status, 0, text.stderr)
  const textRow = text.stdout.trim()
  assert.match(textRow, /^\| pilot-alpha \|/)
  assert.equal(textRow.split('|').length - 2, 12)
  assert.equal(textRow.includes('\n'), false)
  assert.equal(textRow.includes('"sanitized"'), false)

  // Read-only: the team repository is byte-for-byte unchanged and no store is created.
  assert.deepEqual(snapshotTree(team), before)
  assert.equal(fs.existsSync(path.join(team, '.nebis')), false)

  // Direct API returns the same sanitized shape.
  const direct = collectPilotEvidence({ teamDir: team, teamAlias: 'pilot-alpha' })
  assert.equal(direct.sanitized, true)
  assert.equal(direct.preset, 'strict')
})

test('collect-pilot-evidence captures refusal exit code and reason codes for an invalid team repo', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-pilot-collector-bad-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const team = makeTeam(root, { tamper: true })

  const res = runCollector(['--team-dir', team, '--team-alias', 'pilot-bad', '--json'])
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`)
  const summary = JSON.parse(res.stdout)
  assert.equal(summary.sanitized, true)
  assert.equal(summary.realTeamRequired, true)
  assert.equal(summary.validate.ok, false)
  assert.equal(summary.validate.exitCode, 1)
  assert.equal(summary.refusal.triggered, true)
  assert.equal(summary.refusal.exitCode, 1)
  assert.ok(summary.reasonCodes.includes('skill-digest-mismatch'))
  assert.equal(summary.drift.detected, false)
  assert.match(summary.markdownRow, /skill-digest-mismatch/)
  assert.equal(JSON.stringify(summary).includes(root), false)
})

test('collect-pilot-evidence enforces required arguments with exit code 2', () => {
  const missing = runCollector(['--json'])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /--team-dir is required/)
  const unknown = runCollector(['--team-dir', 'x', '--nope'])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unknown argument: --nope/)
})
