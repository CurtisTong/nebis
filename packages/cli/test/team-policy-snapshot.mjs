/**
 * Team policy snapshot consistency, fail-closed inheritance/signature, and audit policyHash tests.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadConfig } from '../src/cli-core.mjs'
import { promptContext } from '../src/recall.mjs'
import { runReplay, validateReplayTask } from '../src/replay.mjs'
import { TeamPolicyError, createPolicySnapshot, loadTeam, resolveTeamMode } from '../src/team.mjs'
import { validateTeamRepo } from '../src/team-validate.mjs'
import { initScope } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-team-snap-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const parentTeam = path.join(root, 'parent-team')
  const childTeam = path.join(root, 'child-team')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(parentTeam, 'skills'), { recursive: true })
  fs.mkdirSync(path.join(childTeam, 'skills'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  return { root, home, project, parentTeam, childTeam }
}

test('resolveTeamMode fails closed when requireSignature is enabled without a valid signature', (t) => {
  const { home, project, childTeam } = makeSandbox(t)
  fs.writeFileSync(
    path.join(childTeam, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'signed-team',
      name: 'Signed Team',
      policy: {
        skills: { requireSignature: true },
      },
    }),
    'utf8',
  )

  const state = resolveTeamMode({ cwd: project, home, env: { NEBIS_TEAM_DIR: childTeam } })
  assert.equal(state.teamMode, true)
  assert.equal(state.valid, false)
  assert.ok(state.problems.some((p) => p.kind === 'signature-missing'))
  assert.throws(
    () => createPolicySnapshot({ cwd: project, home, env: { NEBIS_TEAM_DIR: childTeam }, strict: true }),
    TeamPolicyError,
  )
})

test('loadTeam and resolveTeamMode fail closed when an inherited parent team is missing or corrupted', (t) => {
  const { home, project, parentTeam, childTeam } = makeSandbox(t)
  // Parent has a corrupted manifest
  fs.writeFileSync(path.join(parentTeam, 'nebis-team.json'), '{broken', 'utf8')
  fs.writeFileSync(
    path.join(childTeam, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'child-team',
      name: 'Child Team',
      extends: [parentTeam],
      policy: {
        replay: { requireIsolation: false, requireImageDigest: false },
      },
    }),
    'utf8',
  )

  const loaded = loadTeam({ cwd: project, home, env: { NEBIS_TEAM_DIR: childTeam } })
  assert.equal(loaded.usable, false)
  assert.ok(loaded.problems.some((p) => p.kind === 'manifest-invalid'))

  const state = resolveTeamMode({ cwd: project, home, env: { NEBIS_TEAM_DIR: childTeam } })
  assert.equal(state.teamMode, true)
  assert.equal(state.valid, false)
})

test('policy snapshot is reused across recall and replay with consistent policyHash even if manifest changes mid-flight', (t) => {
  const { home, project, childTeam } = makeSandbox(t)
  const skillDir = path.join(childTeam, 'skills', 'sec-baseline')
  fs.mkdirSync(skillDir, { recursive: true })
  const body = '---\nname: sec-baseline\ndescription: Always verify TLS certificates.\n---\n\nEnforce TLS.\n'
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body, 'utf8')
  const manifestPath = path.join(childTeam, 'nebis-team.json')
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      id: 'acme-team',
      name: 'Acme Team',
      version: '1.0.0',
      skills: {
        'sec-baseline': { status: 'published', mandatory: true, kind: 'policy', sha256: sha256(body) },
      },
      policy: {
        replay: { requireIsolation: false, requireImageDigest: false },
      },
    }),
    'utf8',
  )

  const env = { NEBIS_TEAM_DIR: childTeam }
  const snapshot = createPolicySnapshot({ cwd: project, home, env, strict: true })
  assert.equal(snapshot.schema, 'nebis-policy-snapshot/v1')
  assert.equal(snapshot.valid, true)
  assert.match(snapshot.policyHash, /^[a-f0-9]{64}$/)

  const config = loadConfig(project, home, env)
  config.RECALL_SOURCES = ['team']

  // Mutate the manifest on disk after config/snapshot was created
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      schema: 1,
      id: 'acme-team',
      name: 'Acme Team',
      version: '2.0.0',
      skills: {},
      policy: {
        replay: { requireIsolation: true, requireImageDigest: true },
      },
    }),
    'utf8',
  )

  // Recall reuses the pre-loaded snapshot (still sees sec-baseline and v1 policyHash)
  const recalled = promptContext('configure tls client', 'project', project, config)
  assert.ok(recalled)
  assert.equal(recalled.policy.policyHash, snapshot.policyHash)
  assert.ok(recalled.selected.some((item) => item.knowledgeId.startsWith('skill:sec-baseline@')))

  // Replay records the exact same policyHash in evidence
  const task = validateReplayTask(
    {
      id: 'snap-replay',
      target: 'sec-baseline',
      baseline: { cmd: 'true' },
      candidate: { cmd: 'true && echo ok' },
    },
    'snap-replay',
  )
  const run = runReplay(task, { cwd: project, config })
  assert.equal(run.evidence.policyHash, snapshot.policyHash)
})

test('validateTeamRepo enforces release signature, mandatory recall budget, and inherited policyHash', (t) => {
  const { home, project, parentTeam, childTeam } = makeSandbox(t)
  fs.mkdirSync(path.join(childTeam, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(childTeam, 'assets', 'index.json'), JSON.stringify({ pages: {} }), 'utf8')

  // 1. Parent enforces strict isolation, child inherits it: CI policyHash must match runtime policyHash
  fs.writeFileSync(
    path.join(parentTeam, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'org-parent',
      name: 'Org Parent',
      policy: { replay: { requireIsolation: true, requireImageDigest: true } },
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(childTeam, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'org-child',
      name: 'Org Child',
      extends: [parentTeam],
      policy: { replay: { requireIsolation: false, requireImageDigest: false } },
    }),
    'utf8',
  )
  const runtimeState = resolveTeamMode({ cwd: project, home, env: { NEBIS_TEAM_DIR: childTeam } })
  assert.equal(runtimeState.valid, true)
  const ciInherited = validateTeamRepo({ dir: childTeam, cwd: project })
  assert.equal(ciInherited.ok, true, JSON.stringify(ciInherited.payload.errors))
  assert.equal(ciInherited.payload.policyHash, runtimeState.policyHash)

  // 2. Requiring signature without nebis-team.sig fails CI validation
  fs.writeFileSync(
    path.join(childTeam, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'org-child',
      name: 'Org Child',
      policy: { skills: { requireSignature: true } },
    }),
    'utf8',
  )
  const ciUnsigned = validateTeamRepo({ dir: childTeam, cwd: project })
  assert.equal(ciUnsigned.ok, false)
  assert.ok(ciUnsigned.payload.errors.some((e) => e.code === 'signature-missing'))

  // 3. Exceeding default mandatory skill cap (5 items) fails CI validation
  const skillsMeta = {}
  for (let i = 1; i <= 6; i += 1) {
    const name = `mand-ci-${i}`
    const dir = path.join(childTeam, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    const body = `---\nname: ${name}\ndescription: Mandatory CI rule ${i}.\n---\n\nEnforce rule ${i}.\n`
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8')
    skillsMeta[name] = { status: 'published', mandatory: true, kind: 'policy', sha256: sha256(body) }
  }
  fs.writeFileSync(
    path.join(childTeam, 'nebis-team.json'),
    JSON.stringify({
      schema: 1,
      id: 'org-child',
      name: 'Org Child',
      skills: skillsMeta,
    }),
    'utf8',
  )
  const ciOverBudget = validateTeamRepo({ dir: childTeam, cwd: project })
  assert.equal(ciOverBudget.ok, false)
  assert.ok(ciOverBudget.payload.errors.some((e) => e.code === 'mandatory-budget-exceeded'))
})
