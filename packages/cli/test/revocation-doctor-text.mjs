/**
 * SPEC-26 REVOCATION-015 / 012: doctor text/JSON/problems consistently surface
 * staleExports; default exit stays advisory while --strict fails; running-agent
 * boundary is reported (runtimeConformance unobserved).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  cleanEnv,
  jsonOf,
  makeSandbox,
  makeTeamRepo,
  runCli,
  skillBody,
} from './revocation-helpers.mjs'

test('REVOCATION-015: doctor text/JSON/problems show staleExports and --strict exits non-zero', (t) => {
  const fx = makeSandbox(t, { prefix: 'nebis-rev-doc-' })
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER DOC BODY.')
  makeTeamRepo(fx.team, { id: 'acme-team', skills: { 'team-helper': { text: body } } })
  const env = cleanEnv(fx.home, { NEBIS_TEAM_DIR: fx.team })
  const pack = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], { cwd: fx.project, env, expectExit: 0 })
  assert.equal(jsonOf(pack).files.some((file) => file.name === 'team-helper.zip'), true)

  makeTeamRepo(fx.team, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: body, status: 'revoked', reason: 'withdrawn', revokedAt: '2026-12-29T12:00:00.000Z', since: '2026-12-29T12:00:00.000Z' } },
  })

  const doc = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(doc.staleExports.revokedPacks.length, 1)
  assert.equal(doc.staleExports.revokedPacks[0].skill, 'team-helper')
  assert.ok(doc.staleExports.hostCacheWarning)
  assert.match(doc.staleExports.hostCacheWarning, /runtimeConformance is unobserved/)
  assert.ok(doc.problems.total >= 1, JSON.stringify(doc.problems))
  assert.ok(doc.problems.groups.some((group) => group.key === 'staleExports' && group.count === 1), JSON.stringify(doc.problems))
  assert.ok(doc.defects.staleExports.some((item) => item.kind === 'revoked-pack' && item.skill === 'team-helper'))
  assert.ok(doc.defects.staleExports.every((item) => item.diagnosis?.code === 'stale-export'))
  assert.ok(doc.diagnostics.some((item) => item.source === 'defect' && item.code === 'stale-export' && item.key === 'staleExports'))

  const text = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.match(text, /WARNING — previously exported pack includes a revoked skill/i)
  assert.match(text, /team-helper/)
  assert.match(text, /runtimeConformance is unobserved/)
  assert.match(text, /problems: \d+ — (?:[^\n]*, )?stale export artifact 1/)
  assert.match(text, /\[stale-export\]/)
  // Product decision: default doctor stays advisory (exit 0); --strict fails.
  const strict = runCli(['doctor', '--strict'], { cwd: fx.project, env })
  assert.equal(strict.status, 3, `${strict.stdout}\n${strict.stderr}`)
  const strictJson = runCli(['doctor', '--strict', '--json'], { cwd: fx.project, env })
  assert.equal(strictJson.status, 3)
  assert.equal(jsonOf(strictJson).staleExports.revokedPacks.length, 1)

  // Cleanup pack removes the stale entry; problems no longer includes staleExports.
  const cleaned = runCli(['export', '--pack', 'workbuddy', '--scope', 'project', '--write', '--json'], {
    cwd: fx.project,
    env,
    expectExit: 3,
  })
  assert.equal(jsonOf(cleaned).files.some((item) => item.name === 'team-helper.zip' && item.action === 'remove'), true)
  const after = jsonOf(runCli(['doctor', '--json'], { cwd: fx.project, env, expectExit: 0 }))
  assert.equal(after.staleExports.revokedPacks.length, 0)
  assert.equal(after.problems.groups.some((group) => group.key === 'staleExports'), false)
  assert.equal(after.defects.staleExports.length, 0)
  const textAfter = runCli(['doctor'], { cwd: fx.project, env, expectExit: 0 }).stdout
  assert.doesNotMatch(textAfter, /previously exported pack includes a revoked skill/i)
  assert.match(textAfter, /withdrawn skill/i)
})
