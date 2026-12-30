/**
 * SPEC-24 EVIDENCE-003: observation resolution is namespaced by store/project,
 * duplicate ids fail closed, and a user-scope row from another repository
 * cannot satisfy a project proposal.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  evidenceFor,
  initProject,
  memoryProposal,
  propose,
  queueRows,
  record,
  sandbox,
  storeRoot,
} from './spec24-helpers.mjs'

function makeRepo(sb, name) {
  const dir = path.join(sb.root, name)
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  return dir
}

function rewriteQueueId(sb, scope, session, id) {
  const dir = path.join(storeRoot(sb, scope), 'queue')
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.jsonl'))) {
    const file = path.join(dir, name)
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    let changed = false
    for (const row of rows) {
      if (row.session === session) {
        row.id = id
        changed = true
      }
    }
    if (changed) fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  }
}

test('EVIDENCE-003: a user-scope observation from repo B cannot satisfy a repo A project proposal', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const repoB = makeRepo(sb, 'repo-beta')
  sb.run(['init', '--scope', 'user', '--json'], { cwd: repoB })
  // Record in repo B into the user store; the row carries project=repo-beta and
  // cwd=repoB. It is visible in repo A's user queue read, which is exactly the
  // cross-project mix the gate must refuse.
  const row = record(sb, { session: 'session-from-B', scope: 'user', cwd: repoB })
  assert.equal(row.project, 'repo-beta')
  assert.equal(row.storeScope, undefined)

  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-201',
    claim: 'Repo B observation should not vouch for repo A.',
    evidence: [evidenceFor(row)],
  }))
  assert.equal(proposed.risk, 'high', JSON.stringify(proposed.escalate))
  assert.ok(proposed.escalate.some((entry) => entry.startsWith('evidence-project-mismatch(')), JSON.stringify(proposed.escalate))

  // Legacy session-level evidence is bound the same way.
  const legacy = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-202',
    claim: 'Legacy session citation from another project.',
    evidence: [{ session: row.session, step: 1, signal: 'S1' }],
  }))
  assert.equal(legacy.risk, 'high', JSON.stringify(legacy.escalate))
  assert.ok(legacy.escalate.some((entry) => entry.startsWith('evidence-project-mismatch(')), JSON.stringify(legacy.escalate))

  // The show view reports the mismatch instead of pretending it was observed.
  const shown = sb.json(['proposal', 'show', 'p-20261230-201'])
  assert.equal(shown.evidenceStatus, 'missing')
  assert.equal(shown.evidenceProvenance[0].observed, 0)
  assert.equal(shown.evidenceProvenance[0].reason, 'project-mismatch')
  assert.equal(shown.evidenceProvenance[0].crossProject, true)
})

test('EVIDENCE-003: project-store isolation still holds and same-project user rows are allowed', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const repoB = makeRepo(sb, 'repo-beta')
  sb.run(['init', '--scope', 'project', '--json'], { cwd: repoB })
  const otherProjectRow = record(sb, { session: 'session-from-B-project', scope: 'project', cwd: repoB })
  // Keep one row in repo A so the failure is specifically "this observation is
  // missing", not "there is nothing retained to check against".
  record(sb, { session: 'session-from-A-other' })

  const missing = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-203',
    claim: 'Repo B project row is invisible in repo A.',
    evidence: [evidenceFor(otherProjectRow)],
  }))
  assert.equal(missing.risk, 'high', JSON.stringify(missing.escalate))
  assert.ok(missing.escalate.some((entry) => entry.startsWith('evidence-observation-missing(')), JSON.stringify(missing.escalate))

  // A user-scope row recorded in repo A (the current project) is allowed.
  const sameProject = record(sb, { session: 'session-from-A', scope: 'user' })
  assert.equal(sameProject.project, 'project')
  const allowed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-204',
    claim: 'Same-project user observation is valid evidence.',
    evidence: [evidenceFor(sameProject)],
  }))
  assert.equal(allowed.risk, 'low', JSON.stringify(allowed.escalate))
  assert.deepEqual(allowed.escalate, [])
})

test('EVIDENCE-003: a duplicate observation id across stores fails closed as ambiguous', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  sb.run(['init', '--scope', 'user', '--json'])
  const projectRow = record(sb, { session: 'dup-project-session', scope: 'project' })
  record(sb, { session: 'dup-user-session', scope: 'user' })
  const sharedId = 'obs-20261230-aaaaaaaaaaaa'
  rewriteQueueId(sb, 'project', 'dup-project-session', sharedId)
  rewriteQueueId(sb, 'user', 'dup-user-session', sharedId)
  assert.equal(queueRows(sb, 'project').filter((row) => row.id === sharedId).length, 1)
  assert.equal(queueRows(sb, 'user').filter((row) => row.id === sharedId).length, 1)

  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-205',
    claim: 'Duplicate observation ids are ambiguous.',
    evidence: [{ session: 'dup-project-session', step: 1, signal: 'S1', observationId: sharedId }],
  }))
  assert.equal(proposed.risk, 'high', JSON.stringify(proposed.escalate))
  assert.ok(proposed.escalate.some((entry) => entry.startsWith('evidence-observation-ambiguous(')), JSON.stringify(proposed.escalate))

  const shown = sb.json(['proposal', 'show', 'p-20261230-205'])
  assert.equal(shown.evidenceProvenance[0].observed, 0)
  assert.equal(shown.evidenceProvenance[0].reason, 'ambiguous')
  assert.equal(shown.evidenceProvenance[0].ambiguous, true)
  assert.equal(shown.evidenceStatus, 'missing')
})

test('EVIDENCE-003: an explicit evidence source must match the observation source', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'source-mismatch-s1', source: 'plugin' })
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-206',
    claim: 'Declared source does not match the row.',
    evidence: [{ ...evidenceFor(row), source: 'native-hook' }],
  }))
  assert.equal(proposed.risk, 'high', JSON.stringify(proposed.escalate))
  assert.ok(proposed.escalate.some((entry) => entry.startsWith('evidence-observation-source-mismatch(')), JSON.stringify(proposed.escalate))
  const shown = sb.json(['proposal', 'show', 'p-20261230-206'])
  assert.equal(shown.evidenceProvenance[0].observed, 0)
  assert.equal(shown.evidenceProvenance[0].reason, 'source-mismatch')
})

test('EVIDENCE-003: relocating the project does not turn its own observations foreign', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  const row = record(sb, { session: 'relocate-s1' })
  assert.equal(row.project, 'project')
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-211',
    claim: 'A project observation survives moving the checkout.',
    evidence: [evidenceFor(row)],
  }))
  assert.equal(proposed.risk, 'low', JSON.stringify(proposed.escalate))

  // Rename the checkout: the row's recorded `project`/`cwd` now differ from the
  // live path. The proposal lives in the same project store, so gate and show
  // must still resolve its own row instead of calling it foreign.
  const moved = path.join(sb.root, 'project-moved')
  fs.renameSync(sb.project, moved)
  const shown = sb.json(['proposal', 'show', 'p-20261230-211'], { cwd: moved })
  assert.equal(shown.evidenceStatus, 'complete', JSON.stringify(shown.evidenceProvenance))
  assert.equal(shown.evidenceProvenance[0].observed, 1)
  assert.equal(shown.verificationStatus.status, 'unverified-evidence-only', JSON.stringify(shown.verificationStatus))
  assert.equal(shown.verificationStatus.evidenceStatus, 'complete')
  const accepted = sb.json(['proposal', 'accept', 'p-20261230-211'], { cwd: moved })
  assert.equal(accepted.applied, true)
})

test('EVIDENCE-003: relocating the project does not make a legacy session citation foreign', (t) => {
  const sb = sandbox(t)
  initProject(sb)
  record(sb, { session: 'relocate-legacy-s1' })
  const proposed = propose(sb, memoryProposal(sb, {
    id: 'p-20261230-212',
    claim: 'A legacy session citation survives moving the checkout.',
    evidence: [{ session: 'relocate-legacy-s1', step: 1, signal: 'S1' }],
  }))
  assert.equal(proposed.risk, 'low', JSON.stringify(proposed.escalate))
  const moved = path.join(sb.root, 'project-moved-legacy')
  fs.renameSync(sb.project, moved)
  const shown = sb.json(['proposal', 'show', 'p-20261230-212'], { cwd: moved })
  assert.equal(shown.evidenceStatus, 'complete')
  assert.equal(shown.verificationStatus.evidenceStatus, 'complete')
  const accepted = sb.json(['proposal', 'accept', 'p-20261230-212'], { cwd: moved })
  assert.equal(accepted.applied, true)
})
