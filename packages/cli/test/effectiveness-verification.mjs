/**
 * Step 3C tests:
 *   1. Explicit verification status (`verified-replay` vs `unverified-before-after` / `unverified`)
 *      in `proposal show` and `proposal list`.
 *   2. Rule effectiveness & retirement suggestions (`retireSuggestions`, `suggest-retire`)
 *      in `knowledge` and `today`.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildKnowledgeReview } from '../dist/knowledge-review.js'
import { verificationStatusOf } from '../dist/proposal.js'
import { buildToday } from '../dist/today.js'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const cliBin = path.join(cliRoot, 'bin', 'nebis.mjs')

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-s3c-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR

  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env,
      input: opts.input ?? undefined,
      encoding: 'utf8',
      timeout: 15000,
    })

  assert.equal(run(['init', '--scope', 'project', '--json']).status, 0)
  return { root, home, project, env, run }
}

test('verificationStatusOf: distinguishes verified scripted replay from unverified before-after', () => {
  const validEvaluator = {
    contractPresent: true,
    assertions: [{ id: 'candidate-behavior', description: 'candidate behavior', required: true }],
    assertionCount: 1,
    minAssertions: 1,
    rejectEmptyAssertions: true,
    receiptRequired: true,
    legacy: false,
    legacyAllowed: false,
    evidenceLevel: 'independent',
    mode: 'independent',
    kernelExecuted: true,
    snapshotVerified: true,
    ok: true,
    reason: null,
    reasons: [],
    requiredAssertions: ['candidate-behavior'],
    failedRequired: [],
    receipts: { baseline: 3, candidate: 3, valid: 6, expected: 6 },
  }
  const validTest = { kind: 'fisher', alpha: 0.05, pValue: 0.05, significant: true }
  const verifiedReplay = {
    runId: 'r-ok',
    target: 'demo',
    runs: 3,
    runsRequested: 3,
    runsOverridden: false,
    baseline: 0,
    candidate: 1,
    sigma: 0,
    score: 'exit',
    delta: 1,
    verdict: 'improved',
    stale: false,
    verifiable: true,
    candidateVerified: true,
    taskChanged: false,
    selection: { attempt: 1, total: 1, copies: [] },
    warnings: [],
    parseErrors: 0,
    baselineUnscored: false,
    evaluator: validEvaluator,
    test: validTest,
  }
  const verifiedProposal = {
    scope: 'skill',
    action: 'add',
    target: 'demo',
    replay: verifiedReplay,
  }
  // SPEC-24: L2 requires the full run; the stored replay snapshot alone is not proof.
  const verifiedSkill = verificationStatusOf(verifiedProposal, { replayRun: verifiedReplay })
  assert.equal(verifiedSkill.status, 'verified-replay')
  assert.equal(verifiedSkill.verified, true)
  assert.equal(verifiedSkill.verificationLevel, 'L2')
  assert.equal(verifiedSkill.evidence.kind, 'replay')
  assert.equal(verifiedSkill.evidence.runId, 'r-ok')
  assert.equal(verifiedSkill.evidence.verdict, 'improved')
  assert.match(verifiedSkill.boundary, /not general effect proof/)

  for (const replay of [
    { ...verifiedReplay, verifiable: false },
    { ...verifiedReplay, taskChanged: true },
    { ...verifiedReplay, selection: { attempt: 2, total: 2 } },
    { ...verifiedReplay, selection: { attempt: 1, total: 1, copies: ['other-card'] } },
    { ...verifiedReplay, runs: 1 },
    { ...verifiedReplay, warnings: ['command-failed(candidate)'] },
    { ...verifiedReplay, score: 'number', sigma: 0, test: { ...validTest, significant: false } },
  ]) {
    const status = verificationStatusOf({ scope: 'skill', action: 'add', target: 'demo', replay }, { replayRun: replay })
    assert.equal(status.verified, false, `expected unverified for ${JSON.stringify(replay)}`)
  }

  const beforeAfterOnly = verificationStatusOf({
    scope: 'skill',
    action: 'add',
    verification: 'before-after',
    beforeAfter: { before: 'old output', after: 'new output' },
  })
  assert.equal(beforeAfterOnly.status, 'unverified-before-after')
  assert.equal(beforeAfterOnly.verified, false)
  assert.match(beforeAfterOnly.label, /unverified/)
  assert.equal(beforeAfterOnly.verificationLevel, 'L1')
  assert.equal(beforeAfterOnly.evidence.kind, 'before-after')
  assert.equal(beforeAfterOnly.evidence.distinct, true)
  assert.match(beforeAfterOnly.boundary, /not behavioral or effect proof/)

  const unverifiedSkill = verificationStatusOf({ scope: 'skill', action: 'add' })
  assert.equal(unverifiedSkill.status, 'unverified')
  assert.equal(unverifiedSkill.verified, false)
  assert.equal(unverifiedSkill.verificationLevel, 'unverified')
  assert.equal(unverifiedSkill.evidence.kind, 'none')

  const retire = verificationStatusOf({ scope: 'memory', action: 'retire' })
  assert.equal(retire.status, 'not-applicable')
})

test('proposal show and list explicitly mark before-after skill proposals as unverified', (t) => {
  const f = makeFixture(t)
  const addDraft = f.run([
    'add',
    'Release checklist playbook',
    '--skill',
    'release-check',
    '--before',
    'Published without running smoke tests',
    '--after',
    'Ran smoke tests and verified tarball before publish',
    '--draft',
    '--scope',
    'project',
    '--json',
  ])
  assert.equal(addDraft.status, 0, addDraft.stderr)
  const { id } = JSON.parse(addDraft.stdout)

  const list = f.run(['proposal', 'list', '--scope', 'project'])
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /\[[^\]]*\bunverified\b[^\]]*\]/)

  const showText = f.run(['proposal', 'show', id, '--scope', 'project'])
  assert.equal(showText.status, 0, showText.stderr)
  assert.match(showText.stdout, /verification status: unverified \(before-after only; no check script\)/)

  const showJson = f.run(['proposal', 'show', id, '--scope', 'project', '--json'])
  assert.equal(showJson.status, 0, showJson.stderr)
  const shown = JSON.parse(showJson.stdout)
  assert.equal(shown.verificationStatus.status, 'unverified-before-after')
  assert.equal(shown.verificationStatus.verificationLevel, 'L1')
  assert.equal(shown.verificationStatus.verified, false)
  assert.equal(shown.verificationStatus.evidence.kind, 'before-after')
  assert.match(shown.verificationStatus.boundary, /not behavioral or effect proof/)
  assert.equal(shown.knowledgeState.verification.level, 'L1')
  assert.equal(shown.knowledgeState.verification.verified, false)
  assert.equal(shown.knowledgeState.verification.evidence.kind, 'before-after')
})

test('knowledge-review and today surface retireSuggestions for long-inactive zero-recall rules', async (t) => {
  const f = makeFixture(t)
  const oldTs = new Date(Date.now() - 45 * 86400000).toISOString()
  const expiredDay = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10)
  fs.writeFileSync(
    path.join(f.project, '.nebis', 'memory.jsonl'),
    [
      JSON.stringify({
        id: 'm-old-unused',
        scope: 'project',
        status: 'merged',
        ts: oldTs,
        kind: 'rule',
        claim: 'Legacy rule that has never been recalled in 45 days.',
        evidence: [{ session: 's-old', step: 1, signal: 'S1' }],
      }),
      JSON.stringify({
        id: 'm-expired-rule',
        scope: 'project',
        status: 'merged',
        ts: oldTs,
        kind: 'rule',
        claim: 'Temporary Q3 freeze rule.',
        validUntil: expiredDay,
        evidence: [{ session: 's-exp', step: 1, signal: 'S1' }],
      }),
    ].join('\n') + '\n',
  )

  const review = await buildKnowledgeReview('project', f.project, { days: 30 })
  assert.ok(Array.isArray(review.retireSuggestions))
  const unused = review.retireSuggestions.find((s) => s.knowledgeId.startsWith('memory:m-old-unused@'))
  const expired = review.retireSuggestions.find((s) => s.knowledgeId.startsWith('memory:m-expired-rule@'))
  assert.ok(unused, `expected inactive-zero-recall suggestion, got ${JSON.stringify(review.retireSuggestions)}`)
  assert.equal(unused.reason, 'inactive-zero-recall')
  assert.equal(unused.exposures, 0)
  assert.ok(expired, 'expected expired suggestion')
  assert.equal(expired.reason, 'expired')

  const today = await buildToday('project', f.project, { days: 30 })
  assert.equal(today.retireSuggestions, 2)
  assert.ok(
    today.actions.some((a) => a.action === 'suggest-retire'),
    `expected suggest-retire in today actions, got ${JSON.stringify(today.actions)}`,
  )
})
