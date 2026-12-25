/**
 * Next-Round Governance & Intelligence Tests:
 *   - N-011: Negative-feedback effectiveness loop (ineffective skills demoted in recall)
 *   - N-012: Registry CLI keygen/sign/verify + runtime team requireSignature enforcement
 *   - N-013: Separate Capture vs Recall channel success metrics in `nebis status --json`
 *   - P2:    Knowledge A/B effectiveness experiment & rework-savings attribution
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildHealth, effectivenessPenalties } from '../src/health.mjs'
import { evaluateKnowledgeAB } from '../../../benchmarks/eval-ab.mjs'
import { loadTeam, mergeStrictTeamPolicy } from '../src/team.mjs'
import { initScope, layout, writeSkill } from '../src/store.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const registryBin = path.join(repoRoot, 'packages', 'registry', 'bin', 'nebis-registry.mjs')

function releaseDigestOf(raw) {
  const hash = (value) => crypto.createHash('sha256').update(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  )).digest('hex')
  const { schema, id, version, digest, publishedAt, ...metadata } = raw
  const skills = Object.fromEntries(Object.entries(metadata.skills ?? {})
    .filter(([, state]) => state && state.status !== 'revoked' && typeof state.sha256 === 'string')
    .map(([name, state]) => [name, state.sha256]))
  return hash({ schema, id, version, metadataHash: hash(metadata), skills })
}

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

test('N-011: negative-feedback loop surfaces ineffective skills without silently demoting recall ranking', (t) => {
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

  // SPEC-10 forbids silent demotion: recall ranking is NOT changed without an
  // explicit governance decision. The ineffective skill is surfaced by
  // health / effectivenessPenalties as a suggestion instead.
  const rec = fx.run(cliBin, ['recall', '--json', 'Redis cache timeout troubleshooting'])
  assert.equal(rec.status, 0, rec.stderr)
  const payload = JSON.parse(rec.stdout)
  const items = payload.results ?? payload.hits ?? []
  const badHit = items.find((h) => (h.id ?? h.name) === 'cache-bad')
  assert.notEqual(badHit?.ranking?.source, 'effectiveness')
  assert.ok(items.some((h) => (h.id ?? h.name) === 'cache-good'))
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

  // Runtime loadTeam with policy.skills.requireSignature: true. The policy is
  // part of the manifest, so it must be signed again after editing it.
  const manifestFile = path.join(outDir, 'nebis-team.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  manifest.policy = {
    skills: {
      requireSignature: true,
      trustedPublicKeys: [kp.publicKeyPem],
    },
  }
  manifest.digest = releaseDigestOf(manifest)
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8')
  const resigned = fx.run(registryBin, [
    'sign', '--out', outDir, '--key', privPath, '--write', '--json',
  ])
  assert.equal(resigned.status, 0, resigned.stderr)

  // Valid signature loads cleanly
  const loadedOk = loadTeam({ cwd: fx.project, home: fx.home, env: { ...fx.env, NEBIS_TEAM_DIR: outDir } })
  assert.equal(loadedOk.usable, true)
  assert.equal(loadedOk.skills.length, 1)

  // Tampering the manifest without re-signing (even keeping a stale digest)
  // fails verification against the recomputed release digest.
  const tampered = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  tampered.name = 'Tampered Team'
  fs.writeFileSync(manifestFile, JSON.stringify(tampered, null, 2), 'utf8')
  const loadedTampered = loadTeam({ cwd: fx.project, home: fx.home, env: { ...fx.env, NEBIS_TEAM_DIR: outDir } })
  assert.equal(loadedTampered.usable, false)
  assert.ok(loadedTampered.problems.some((p) => p.kind === 'signature-invalid'))

  // Restore signed manifest, then verify a locally injected env key cannot
  // extend the team manifest's trust anchors.
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8')
  const other = fx.run(registryBin, ['keygen', '--json'])
  const otherKey = JSON.parse(other.stdout).publicKeyPem
  const noKeys = JSON.parse(JSON.stringify(manifest))
  delete noKeys.policy.skills.trustedPublicKeys
  noKeys.digest = releaseDigestOf(noKeys)
  fs.writeFileSync(manifestFile, JSON.stringify(noKeys, null, 2), 'utf8')
  const resignedNoKeys = fx.run(registryBin, ['sign', '--out', outDir, '--key', privPath, '--write', '--json'])
  assert.equal(resignedNoKeys.status, 0, resignedNoKeys.stderr)
  const loadedNoKeys = loadTeam({ cwd: fx.project, home: fx.home, env: { ...fx.env, NEBIS_TEAM_DIR: outDir } })
  assert.equal(loadedNoKeys.usable, false)
  assert.ok(loadedNoKeys.problems.some((p) => p.kind === 'signature-untrusted'))
  const envKeyIgnored = loadTeam({
    cwd: fx.project,
    home: fx.home,
    env: { ...fx.env, NEBIS_TEAM_DIR: outDir, NEBIS_TEAM_PUBLIC_KEY: otherKey },
  })
  assert.equal(envKeyIgnored.usable, false, 'env-supplied key must not be consulted')
  assert.ok(envKeyIgnored.problems.some((p) => p.kind === 'signature-untrusted'))

  // Restore the trusted-key manifest, then missing signature fails closed.
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8')
  assert.equal(fx.run(registryBin, ['sign', '--out', outDir, '--key', privPath, '--write', '--json']).status, 0)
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

test('N-015: review approval stays digest-bound without introducing RBAC or approval identity gates', async (t) => {
  const { checkReview } = await import('../../registry/src/governance.mjs')
  const fx = makeSandbox(t)
  const digest = 'a'.repeat(64)
  const reviewFile = path.join(fx.root, 'review.json')
  fs.writeFileSync(
    reviewFile,
    JSON.stringify({ schema: 1, digest, decision: 'approved', reviewer: 'alice' }),
    'utf8',
  )

  // A local review file bound to the digest approves without any approvers/RBAC
  // list; extra options cannot turn review into an identity/RBAC gate.
  const ok = checkReview(reviewFile, digest, { approvers: ['bob'], publisher: 'alice' })
  assert.equal(ok.reviewer, 'alice')
  assert.equal(ok.decision, 'approved')
  assert.throws(() => checkReview(reviewFile, 'b'.repeat(64)), /review digest mismatch/)
})

test('N-012b: inherited teams intersect trustedPublicKeys so a child cannot broaden parent trust anchors', () => {
  const keyA = '-----BEGIN PUBLIC KEY-----\nAAA\n-----END PUBLIC KEY-----'
  const keyB = '-----BEGIN PUBLIC KEY-----\nBBB\n-----END PUBLIC KEY-----'
  const parent = { skills: { requireSignature: true, trustedPublicKeys: [keyA] } }
  const broadChild = { skills: { requireSignature: true, trustedPublicKeys: [keyA, keyB] } }
  const merged = mergeStrictTeamPolicy(parent, broadChild)
  assert.deepEqual(merged.skills.trustedPublicKeys, [keyA])
  const disjoint = mergeStrictTeamPolicy(parent, { skills: { requireSignature: true, trustedPublicKeys: [keyB] } })
  assert.deepEqual(disjoint.skills.trustedPublicKeys ?? [], [])
  // A child without keys inherits the parent's anchors.
  const inherit = mergeStrictTeamPolicy(parent, { skills: { requireSignature: true } })
  assert.deepEqual(inherit.skills.trustedPublicKeys, [keyA])
})

test('N-020: @nebis/cli public SDK api.mjs exports governance and verification primitives only', async () => {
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
    'verificationStatusOf',
  ]) {
    assert.equal(typeof api[fn], 'function', `api.mjs missing export ${fn}`)
  }
  assert.equal(api.evaluateKnowledgeAB, undefined, 'benchmark evaluators stay under benchmarks/')
})
