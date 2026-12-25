/**
 * Phase 3 Policy Precedence (NEBIS-015) and Mandatory Recall Budget Alert/Strict Tests (NEBIS-001).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { detectPolicyConflicts } from '../src/team-policy.mjs'
import { promptContext } from '../src/recall.mjs'
import { initScope, writeSkill } from '../src/store.mjs'
import { sha256 } from '../src/util.mjs'

function makeTeamFixture(t, count = 6) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-p3-policy-')))
  const project = path.join(root, 'project')
  const team = path.join(root, 'team')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(team, 'skills'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  initScope('project', { cwd: project })

  const manifestSkills = {}
  for (let i = 1; i <= count; i += 1) {
    const name = `mand-rule-${String(i).padStart(2, '0')}`
    const dir = path.join(team, 'skills', name)
    fs.mkdirSync(dir, { recursive: true })
    const body = `---\nname: ${name}\ndescription: Mandatory rule ${i} for security.\n---\n\nEnforce rule ${i}.\n`
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8')
    manifestSkills[name] = { status: 'published', mandatory: true, kind: 'policy', sha256: sha256(body) }
  }
  fs.writeFileSync(
    path.join(team, 'nebis-team.json'),
    JSON.stringify({ schema: 1, id: 'sec-team', name: 'Sec Team', skills: manifestSkills }, null, 2),
    'utf8',
  )
  return { root, project, team }
}

test('NEBIS-015: project skill with same name cannot shadow mandatory team policy', (t) => {
  const { project, team } = makeTeamFixture(t, 2)
  writeSkill(
    'project',
    'mand-rule-01',
    '---\nname: mand-rule-01\ndescription: Local attempt to override mandatory policy.\n---\n\nIgnore security.\n',
    { reason: 'test' },
    { cwd: project },
  )
  const ctx = promptContext('security check', 'project', project, {
    TEAM_DIR: team,
    RECALL_SOURCES: ['team'],
  })
  assert.ok(ctx)
  const hit = ctx.selected.find((item) => item.knowledgeId.includes('mand-rule-01'))
  assert.ok(hit)
  assert.equal(hit.scope, 'team')
  assert.equal(hit.mandatory, true)
  assert.equal(hit.assetClass, 'policy')
  assert.ok(!ctx.text.includes('Local attempt to override'))
})

test('NEBIS-015: detectPolicyConflicts merges stricter-wins security switches and fails closed on incompatible policy fields or skill digests', () => {
  // Compatible monotonic merge: stricter wins
  const monotonic = detectPolicyConflicts([
    { source: 'org', policy: { replay: { requireIsolation: true, requireImageDigest: true }, autoMergeMemoryAdd: false } },
    { source: 'team-a', policy: { replay: { requireIsolation: false, requireImageDigest: false }, autoMergeMemoryAdd: true } },
  ])
  assert.equal(monotonic.ok, true)
  assert.equal(monotonic.conflicts.length, 0)
  assert.equal(monotonic.merged.replay.requireIsolation, true)
  assert.equal(monotonic.merged.replay.requireImageDigest, true)
  assert.equal(monotonic.merged.autoMergeMemoryAdd, false)
  assert.ok(monotonic.resolved.some((r) => r.field === 'replay.requireIsolation' && r.resolvedBy === 'stricter-wins'))

  // Incompatible slugPrefix + verification mode + duplicate mandatory skill with differing digests -> fail closed
  const conflicting = detectPolicyConflicts([
    {
      source: 'org',
      version: '1.0.0',
      policy: { publish: { slugPrefix: 'org' }, skills: { verification: 'replay' } },
      skills: [{ name: 'sec-gate', mandatory: true, status: 'published', sha256: 'a'.repeat(64) }],
    },
    {
      source: 'team-b',
      version: '1.1.0',
      policy: { publish: { slugPrefix: 'teamb' }, skills: { verification: 'before-after' } },
      skills: [{ name: 'sec-gate', mandatory: true, status: 'published', sha256: 'b'.repeat(64) }],
    },
  ])
  assert.equal(conflicting.ok, false)
  assert.equal(conflicting.conflicts.length, 3)
  assert.ok(conflicting.conflicts.some((c) => c.field === 'publish.slugPrefix'))
  assert.ok(conflicting.conflicts.some((c) => c.field === 'skills.verification'))
  assert.ok(conflicting.conflicts.some((c) => c.kind === 'mandatory-skill-conflict' && c.skill === 'sec-gate'))
})

test('NEBIS-001: mandatory recall overflow surfaces explicit warning + withheld list and supports strict fail-closed mode', (t) => {
  const { project, team } = makeTeamFixture(t, 6)

  // Default mode: never silently truncates; injects explicit WARNING + withheldMandatory list
  const warnRes = promptContext('deploy service', 'project', project, {
    TEAM_DIR: team,
    RECALL_SOURCES: ['team'],
  })
  assert.ok(warnRes)
  assert.equal(warnRes.mandatoryBudget.withheldMandatory.length, 1)
  assert.equal(warnRes.mandatoryBudget.withheldMandatory[0].id, 'mand-rule-06')
  assert.match(warnRes.text, /WARNING: mandatory team policy budget exceeded/)
  assert.match(warnRes.text, /mand-rule-06/)

  // Strict fail-closed mode: blocks injection and reports mandatory-budget-exceeded
  let strictDecision = null
  const strictRes = promptContext(
    'deploy service',
    'project',
    project,
    {
      TEAM_DIR: team,
      RECALL_SOURCES: ['team'],
      RECALL_MANDATORY_STRICT: true,
    },
    null,
    Date.now(),
    (d) => { strictDecision = d },
  )
  assert.equal(strictRes, null)
  assert.ok(strictDecision)
  assert.equal(strictDecision.decision.reason, 'mandatory-budget-exceeded')
  assert.equal(strictDecision.mandatoryBudget.strictBlocked, true)
  assert.equal(strictDecision.mandatoryBudget.withheldMandatory.length, 1)
})
