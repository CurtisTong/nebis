/**
 * P1-06 multi-team governance rehearsal.
 *
 * Runs the same repeatable sample-repository rehearsal as
 * `scripts/verify-team-governance.mjs` and asserts the key policy/review/change
 * boundaries. It is a local isolated rehearsal, not a real team pilot.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { verifyTeamGovernance } from '../../../scripts/verify-team-governance.mjs'

test('P1-06: org baseline plus two team repos enforce inheritance, read-only, digest and approval boundaries', async () => {
  const result = await verifyTeamGovernance()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.kind, 'team-governance')
  const steps = new Map(result.steps.map((row) => [row.name, row]))
  for (const name of [
    'team-a validate',
    'team-b validate',
    'team-a catalogue',
    'team-b catalogue',
    'team scope read-only exit',
    'parent allowedSkills intersection',
    'not-in-parent denied',
    'parent deniedSkills exit',
    'blocked-skill denied',
    'tampered skill validate exit',
    'tampered skill digest reason',
    'tampered skill export exit',
    'restored skill validate exit',
    'inherited staticFindings block exit',
    'bypass blocked by inherited policy',
    'child-only exemption still blocked',
    'parent-approved exemption validates',
    'bypass admitted after parent approval',
    'exemption status applied',
  ]) {
    assert.equal(steps.get(name)?.ok, true, `missing or failed step: ${name}`)
  }
  assert.match(result.teams.org.policyHash, /^[a-f0-9]{64}$/)
  assert.match(result.teams.teamA.policyHash, /^[a-f0-9]{64}$/)
  assert.match(result.teams.teamB.policyHash, /^[a-f0-9]{64}$/)
})
