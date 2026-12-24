/**
 * Next-Round Governance & Intelligence Tests:
 *   - N-011: Negative-feedback effectiveness loop (ineffective skills demoted in recall)
 *   - N-012: Registry CLI keygen/sign/verify + runtime team requireSignature enforcement
 *   - N-013: Separate Capture vs Recall channel success metrics in `nebis status --json`
 *   - P2:    Knowledge A/B effectiveness experiment & rework-savings attribution
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildHealth, effectivenessPenalties } from '../src/health.mjs'
import { evaluateKnowledgeAB } from '../src/experiment-ab.mjs'
import { loadTeam } from '../src/team.mjs'
import { initScope, layout, writeSkill } from '../src/store.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const registryBin = path.join(repoRoot, 'packages', 'registry', 'bin', 'nebis-registry.mjs')

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-next-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'NEBIS_TEAM_PUBLIC_KEY']) {
    delete env[key]
  }
  const run = (bin, args, opts = {}) =>
    spawnSync(process.execPath, [bin, ...args], {
      cwd: opts.cwd ?? project,
      env: opts.env ?? env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 15000,
    })
  return { root, home, project, env, run }
}

test('N-011: negative-feedback loop flags ineffective skills in health and demotes them in recall', (t) => {
  const fx = makeSandbox(t)
  initScope('project', { cwd: fx.project })

  const bodyBad = '---\nname: cache-bad\ndescription: Redis cache timeout troubleshooting guide.\n---\n\nOld cache advice.\n'
  const bodyGood = '---\nname: cache-good\ndescription: Redis cache timeout troubleshooting guide.\n---\n\nVerified cache advice.\n'
  writeSkill('project', 'cache-bad', bodyBad, { reason: 'seed' }, { cwd: fx.project })
  writeSkill('project', 'cache-good', bodyGood, { reason: 'seed' }, { cwd: fx.project })

  const paths = layout('project', { cwd: fx.project })
  const tsNow = new Date().toISOString()
  // Record 2 distinct sessions where cache-bad was read and suffered S1 failures
  const rows = [
    {
      ts: tsNow,
      scope: 'project',
      project: fx.project,
      source: 'native-hook',
      tool: 'claude-code',
      session: 'sess-1',
      artifacts: { skills_used: ['cache-bad'] },
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
    },
    {
      ts: tsNow,
      scope: 'project',
      project: fx.project,
      source: 'native-hook',
      tool: 'claude-code',
      session: 'sess-2',
      artifacts: { skills_used: ['cache-bad'] },
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
    },
  ]
  fs.writeFileSync(
    path.join(paths.queue, '2026-12-24.jsonl'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )

  const health = buildHealth('project', fx.project, { home: fx.home })
  const badRow = health.skills.find((s) => s.name === 'cache-bad')
  assert.equal(badRow.priority, 'review')
  assert.equal(badRow.flaggedSessions, 2)

  const penalties = effectivenessPenalties('project', fx.project, { home: fx.home })
  assert.equal(penalties.get('cache-bad')?.effectiveness, 'ineffective')
  assert.ok(penalties.get('cache-bad')?.factor < 1)

  // Recall ranks cache-good ABOVE cache-bad due to negative-feedback demotion
  const rec = fx.run(cliBin, ['recall', '--json', 'Redis cache timeout troubleshooting'])
  assert.equal(rec.status, 0, rec.stderr)
  const payload = JSON.parse(rec.stdout)
  const items = payload.results ?? payload.hits ?? []
  const names = items.map((h) => h.id ?? h.name)
  assert.equal(names[0], 'cache-good')
  const badHit = items.find((h) => (h.id ?? h.name) === 'cache-bad')
  assert.equal(badHit?.ranking?.source, 'effectiveness')
  assert.equal(badHit?.ranking?.reason, 'ineffective')
})

test('N-012: registry CLI keygen/sign/verify and runtime loadTeam requireSignature enforce Ed25519 trust', (t) => {
  const fx = makeSandbox(t)
  const body = '---\nname: sec-gate\ndescription: Security gate.\n---\n\nCheck auth.\n'
  const mkStore = (name) => {
    const dir = path.join(fx.root, name, '.nebis')
    fs.mkdirSync(path.join(dir, 'skills', 'sec-gate'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'skills', 'sec-gate', 'SKILL.md'), body, 'utf8')
    return dir
  }
  const s1 = mkStore('r1')
  const s2 = mkStore('r2')
  const outDir = path.join(fx.root, 'team-signed')

  const kg = fx.run(registryBin, ['keygen', '--json'])
  assert.equal(kg.status, 0, kg.stderr)
  const kp = JSON.parse(kg.stdout)
  const privPath = path.join(fx.root, 'priv.pem')
  const pubPath = path.join(fx.root, 'pub.pem')
  fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8')
  fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8')

  const pub = fx.run(registryBin, [
    'publish', '--from', `${s1},${s2}`, '--out', outDir, '--id', 'sec', '--name', 'Sec', '--write',
  ])
  assert.equal(pub.status, 0, pub.stderr)

  // Sign via CLI
  const signed = fx.run(registryBin, [
    'sign', '--out', outDir, '--key', privPath, '--publisher', 'ci', '--approver', 'sec-lead', '--write', '--json',
  ])
  assert.equal(signed.status, 0, signed.stderr)
  assert.equal(JSON.parse(signed.stdout).written, true)

  // Verify via CLI with --public-key
  const ver = fx.run(registryBin, ['verify', '--out', outDir, '--public-key', pubPath, '--json'])
  assert.equal(ver.status, 0, ver.stderr)
  const verJson = JSON.parse(ver.stdout)
  assert.equal(verJson.ok, true)
  assert.equal(verJson.signature.verified, true)
  assert.equal(verJson.signature.keyId, kp.keyId)

  // Runtime loadTeam with policy.skills.requireSignature: true
  const manifestFile = path.join(outDir, 'nebis-team.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  manifest.policy = {
    skills: {
      requireSignature: true,
      trustedPublicKeys: [kp.publicKeyPem],
    },
  }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8')

  // Valid signature loads cleanly
  const loadedOk = loadTeam({ cwd: fx.project, home: fx.home, env: { ...fx.env, NEBIS_TEAM_DIR: outDir } })
  assert.equal(loadedOk.usable, true)
  assert.equal(loadedOk.skills.length, 1)

  // Missing signature fails closed
  fs.unlinkSync(path.join(outDir, 'nebis-team.sig'))
  const loadedMissing = loadTeam({ cwd: fx.project, home: fx.home, env: { ...fx.env, NEBIS_TEAM_DIR: outDir } })
  assert.equal(loadedMissing.usable, false)
  assert.ok(loadedMissing.problems.some((p) => p.kind === 'signature-missing'))
})

test('N-013: status --json separates Capture success rate from Recall injection rate', (t) => {
  const fx = makeSandbox(t)
  initScope('project', { cwd: fx.project })

  // Record 2 turns via CLI with 0 recall usage events
  for (const sid of ['cap-1', 'cap-2']) {
    const rec = fx.run(cliBin, ['record', '--scope', 'project', '--json'], {
      input: JSON.stringify({
        session: sid,
        tool: 'claude-code',
        source: 'native-hook',
        signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }],
      }),
    })
    assert.equal(rec.status, 0, rec.stderr)
  }

  const st = fx.run(cliBin, ['status', '--json'])
  assert.equal(st.status, 0, st.stderr)
  const payload = JSON.parse(st.stdout)
  const proj = payload.scopes.find((s) => s.scope === 'project')
  assert.equal(proj.channels.capture.captured, 2)
  assert.equal(proj.channels.capture.dropped, 0)
  assert.equal(proj.channels.capture.successRate, 1)
  assert.equal(proj.channels.recall.sessionsWithCapture, 2)
  assert.equal(proj.channels.recall.sessionsWithRecall, 0)
  assert.equal(proj.channels.recall.injectionRate, 0)
})

test('P2: evaluateKnowledgeAB quantifies rework savings and per-knowledge effective vs harmful attribution', () => {
  const report = evaluateKnowledgeAB([
    {
      taskId: 't1',
      control: { passed: false, reworkCount: 3, tokens: 1000 },
      treatment: { passed: true, reworkCount: 0, tokens: 1080, knowledgeUsed: ['skill:db-migrate'] },
    },
    {
      taskId: 't2',
      control: { passed: true, reworkCount: 2, tokens: 900 },
      treatment: { passed: true, reworkCount: 0, tokens: 960, knowledgeUsed: ['skill:db-migrate'] },
    },
    {
      taskId: 't3',
      control: { passed: true, reworkCount: 0, tokens: 800 },
      treatment: { passed: false, reworkCount: 2, tokens: 900, knowledgeUsed: ['memory:stale-rule'] },
    },
  ])
  assert.equal(report.trials, 3)
  assert.equal(report.delta.reworkSaved, 3)
  assert.equal(report.delta.reworkReductionRate, 0.6)
  const good = report.attribution.find((a) => a.id === 'skill:db-migrate')
  const bad = report.attribution.find((a) => a.id === 'memory:stale-rule')
  assert.equal(good.verdict, 'effective')
  assert.equal(good.reworkSaved, 5)
  assert.equal(bad.verdict, 'harmful')
  assert.equal(bad.reworkSaved, -2)
})

test('N-015: four-eyes approval and authorized approvers RBAC block self-approval and unauthorized reviewers', async (t) => {
  const { checkReview } = await import('../../registry/src/governance.mjs')
  const { generateSigningKeyPair, signRelease } = await import('../../registry/src/sign.mjs')
  const fx = makeSandbox(t)
  const digest = 'a'.repeat(64)
  const reviewFile = path.join(fx.root, 'review.json')
  fs.writeFileSync(
    reviewFile,
    JSON.stringify({ schema: 1, digest, decision: 'approved', reviewer: 'alice' }),
    'utf8',
  )

  // Authorized distinct approver succeeds
  const ok = checkReview(reviewFile, digest, { approvers: ['alice', 'bob'], publisher: 'charlie' })
  assert.equal(ok.reviewer, 'alice')

  // Unauthorized reviewer blocked
  assert.throws(
    () => checkReview(reviewFile, digest, { approvers: ['bob', 'dave'], publisher: 'charlie' }),
    /authorized approvers/,
  )

  // Four-eyes self-approval blocked
  assert.throws(
    () => checkReview(reviewFile, digest, { approvers: ['alice'], publisher: 'alice' }),
    /four-eyes violation/,
  )

  // signRelease enforces four-eyes when publisher === approver
  const kp = generateSigningKeyPair()
  assert.throws(
    () =>
      signRelease(fx.root, {
        privateKeyPem: kp.privateKeyPem,
        publisher: 'alice',
        approver: 'Alice',
        write: false,
      }),
    /four-eyes violation/,
  )
})

test('N-020: @nebis/cli public SDK api.mjs exports governance, recall, verification, and A/B primitives', async () => {
  const api = await import('../src/api.mjs')
  for (const fn of [
    'main',
    'allAdapters',
    'classify',
    'passesGate',
    'applyTeamPolicy',
    'loadTeam',
    'mergeStrictTeamPolicy',
    'resolveTeamMode',
    'createHybridRecallProvider',
    'resolveRecallProvider',
    'computeContractHashes',
    'verifyReplayContract',
    'buildHealth',
    'effectivenessPenalties',
    'evaluateKnowledgeAB',
    'verificationStatusOf',
  ]) {
    assert.equal(typeof api[fn], 'function', `api.mjs missing export ${fn}`)
  }
})
