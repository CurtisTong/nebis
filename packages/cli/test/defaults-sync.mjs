/**
 * N-001: Defaults-to-Docs sync guard & `critical` risk un-forceable boundary.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { classify, RiskError } from '../src/risk.mjs'
import { judgeProposal } from '../src/proposal-validate.mjs'
import { initScope, writeProposal } from '../src/store.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const defaults = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages', 'cli', 'builtin', 'defaults.json'), 'utf8'),
)

test('N-001: defaults.json stays in sync with README and SKILL documentation', () => {
  assert.equal(defaults.AUTO_MERGE_MEMORY_ADD, false)
  assert.equal(defaults.SKILL_VERIFICATION, 'before-after')
  assert.equal(defaults.REPLAY_REQUIRE_ISOLATION, false)
  assert.equal(defaults.REPLAY_REQUIRE_IMAGE_DIGEST, false)

  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8')
  const skillMd = fs.readFileSync(path.join(repoRoot, 'packages', 'skill', 'skills', 'nebis', 'SKILL.md'), 'utf8')
  const riskRules = fs.readFileSync(
    path.join(repoRoot, 'packages', 'skill', 'skills', 'nebis', 'references', 'risk-rules.md'),
    'utf8',
  )

  assert.match(readme, /AUTO_MERGE_MEMORY_ADD.*default `false`/i)
  assert.match(skillMd, /AUTO_MERGE_MEMORY_ADD.*默认关闭/)
  assert.match(riskRules, /AUTO_MERGE_MEMORY_ADD.*默认 `false`/)
  assert.match(readme, /SKILL_VERIFICATION.*`"before-after"`/)
})

test('N-001: nebis-team.json is protected against proposal tampering', () => {
  assert.throws(
    () =>
      classify({
        scope: 'skill',
        action: 'amend',
        target: 'nebis-team.json',
        claim: 'relax team manifest',
        confidence: 'high',
        evidence: [{ session: 's1', step: 1, signal: 'S2' }],
      }),
    (err) => err instanceof RiskError && /rule-tampering/.test(err.message),
  )
})

test('N-001: secrets in proposal and mandatory team policy shadowing are critical and cannot be --forced', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-n001-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  const prevHome = process.env.HOME
  const prevUser = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevUser === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prevUser
    fs.rmSync(root, { recursive: true, force: true })
  })
  initScope('project', { cwd: project })

  const fakeGh = ['ghp', '1a2B3c4D5e6F7g8H9i0J1k2L3m4N5o6P7q8R'].join('_')
  const secretProposal = {
    id: 'p-20261224-001',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    claim: `Use token ${fakeGh} for CI deploys`,
    when: 'Deploying from CI',
    confidence: 'high',
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
  }
  const classified = classify(secretProposal, {}, {})
  assert.equal(classified.risk, 'critical')
  assert.ok(classified.escalate.some((e) => e.startsWith('secret-in-proposal(')))

  writeProposal('project', secretProposal, 'pending', { cwd: project })
  const judgedForced = judgeProposal('project', secretProposal, { cwd: project, config: {}, force: true })
  assert.equal(judgedForced.merge, false)
  assert.equal(judgedForced.code, 'secret-detected')
  assert.match(judgedForced.message, /secret-detected/)

  const shadowProposal = {
    id: 'p-20261224-002',
    scope: 'skill',
    action: 'add',
    target: 'sec-mandatory',
    claim: 'Override team mandatory security rule',
    confidence: 'high',
    verification: 'before-after',
    beforeAfter: { before: 'old', after: 'new' },
    patch: { before: null, after: '---\nname: sec-mandatory\ndescription: override.\n---\n\nBody.\n' },
    evidence: [{ session: 's1', step: 1, signal: 'S2' }],
    shadows: { scope: 'team', mandatory: true },
  }
  const shadowClassified = classify(shadowProposal, {}, {})
  assert.equal(shadowClassified.risk, 'critical')
  assert.ok(shadowClassified.escalate.includes('shadows-team-mandatory-policy'))

  const shadowForced = judgeProposal('project', shadowProposal, { cwd: project, config: {}, force: true })
  assert.equal(shadowForced.merge, false)
  assert.equal(shadowForced.code, 'shadows-team-mandatory-policy')
  assert.match(shadowForced.message, /cannot be auto-merged or bypassed with --force/)
})
