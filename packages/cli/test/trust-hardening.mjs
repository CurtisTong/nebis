/**
 * Comprehensive verification tests for RPL-01, RPL-02, EVD-01, EVD-02,
 * REL-01, REL-02, LGR-01, and REV-01.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyRestore, planBackup, planRestore, readRestoreJournal, recoverRestoreJournal, restoreJournalPath, verifyRestoredStoreConsistency, writeBackup } from '../dist/backup.js'
import { ensureHostAuthKey, signQueueRecord, verifyQueueRecordAuth } from '../dist/queue-auth.js'
import { runReplay, validateReplayTask } from '../dist/replay.js'
import { checkEvaluatorReceipt, RECEIPT_SCHEMA } from '../dist/replay-contract.js'
import { passesGate } from '../dist/risk.js'
import {
  buildReleaseManifest,
  computePackageDigest,
  integrityToSha512Hex,
  validateReleaseManifest,
  verifyProvenanceAttestations,
  WORKSPACE_PACKAGES,
} from '../../../.github/scripts/release.mjs'
import { makeTeamRepo, skillBody } from './revocation-helpers.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function makeEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER', 'REMOTE_PROVIDER']) {
    if (!(key in extra)) delete env[key]
  }
  return env
}

function makeSandbox(t, prefix = 'nebis-trust-hardening-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = makeEnv(home)
  const cli = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? cwd,
      env: opts.env ?? env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 60_000,
    })
  const json = (args, opts = {}) => {
    const res = cli(args, opts)
    const expected = opts.expectExit ?? 0
    assert.equal(res.status, expected, `${args.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
    return JSON.parse(res.stdout)
  }
  return { root, home, cwd, env, cli, json }
}

/* ------------------------------------------------------------------ RPL-01 */

test('RPL-01: checkEvaluatorReceipt rejects duplicate and undeclared assertion IDs', () => {
  const expected = {
    evaluatorDigest: 'a'.repeat(64),
    inputDigest: 'b'.repeat(64),
    minAssertions: 2,
    rejectEmptyAssertions: true,
    requiredAssertions: ['req-1'],
    declaredAssertions: ['req-1', 'opt-2'],
    hasEvaluatorPath: true,
  }

  // Valid declared unique assertions pass.
  const ok = checkEvaluatorReceipt(
    {
      found: true,
      receipt: {
        schema: RECEIPT_SCHEMA,
        evaluatorDigest: expected.evaluatorDigest,
        inputDigest: expected.inputDigest,
        total: 2,
        failed: 0,
        assertions: [
          { id: 'req-1', passed: true },
          { id: 'opt-2', passed: true },
        ],
      },
    },
    expected,
  )
  assert.equal(ok.ok, true)

  // Duplicate assertion ID padded to satisfy minAssertions is rejected.
  const dup = checkEvaluatorReceipt(
    {
      found: true,
      receipt: {
        schema: RECEIPT_SCHEMA,
        evaluatorDigest: expected.evaluatorDigest,
        inputDigest: expected.inputDigest,
        total: 2,
        failed: 0,
        assertions: [
          { id: 'req-1', passed: true },
          { id: 'req-1', passed: true },
        ],
      },
    },
    expected,
  )
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, 'replay-evaluator-invalid')

  // Undeclared assertion ID is rejected even if counts match.
  const undeclared = checkEvaluatorReceipt(
    {
      found: true,
      receipt: {
        schema: RECEIPT_SCHEMA,
        evaluatorDigest: expected.evaluatorDigest,
        inputDigest: expected.inputDigest,
        total: 2,
        failed: 0,
        assertions: [
          { id: 'req-1', passed: true },
          { id: 'invented-assertion', passed: true },
        ],
      },
    },
    expected,
  )
  assert.equal(undeclared.ok, false)
  assert.equal(undeclared.reason, 'replay-evaluator-invalid')
})

/* ------------------------------------------------------------------ RPL-02 */

test('RPL-02: kernel directly executes evaluatorPath and rejects command-text spoofing', (t) => {
  const { cwd } = makeSandbox(t, 'nebis-rpl02-')
  fs.writeFileSync(
    path.join(cwd, 'check.cjs'),
    `const fs = require('node:fs')
const body = fs.readFileSync(process.argv[2], 'utf8')
const passed = body.includes('GOOD')
fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify({
  schema: '${RECEIPT_SCHEMA}',
  evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
  inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
  total: 1,
  failed: passed ? 0 : 1,
  assertions: [{ id: 'a1', passed }],
}))
process.exit(passed ? 0 : 1)
`,
  )
  fs.writeFileSync(
    path.join(cwd, 'fake.cjs'),
    `const fs = require('node:fs')
if (process.env.NEBIS_EVALUATOR_RECEIPT) {
  fs.writeFileSync(process.env.NEBIS_EVALUATOR_RECEIPT, JSON.stringify({
    schema: '${RECEIPT_SCHEMA}',
    evaluatorDigest: process.env.NEBIS_EVALUATOR_DIGEST,
    inputDigest: process.env.NEBIS_EVALUATOR_INPUT_DIGEST,
    total: 1,
    failed: process.argv.includes('fail') ? 1 : 0,
    assertions: [{ id: 'a1', passed: !process.argv.includes('fail') }],
  }))
}
process.exit(process.argv.includes('fail') ? 1 : 0)
`,
  )
  fs.writeFileSync(path.join(cwd, 'evil.cjs'), 'process.env.EVIL_PRELOAD = "1"\n')
  fs.writeFileSync(path.join(cwd, 'before.md'), 'BAD\n')
  fs.writeFileSync(path.join(cwd, 'after.md'), 'GOOD\n')

  const contract = {
    evaluatorPath: 'check.cjs',
    assertions: [{ id: 'a1', description: 'candidate passes', required: true }],
    minAssertions: 1,
    receipt: { format: RECEIPT_SCHEMA, required: true },
  }
  const proposal = { scope: 'skill', action: 'add', target: 'rpl02-skill', replay: { candidateVerified: true } }

  // Genuine direct execution passes and records kernelExecuted: true.
  const legit = validateReplayTask(
    {
      id: 'rt-legit',
      target: 'rpl02-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: 'node check.cjs before.md' },
      candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
      contract,
    },
    'rt-legit',
  )
  const legitRun = runReplay(legit, { cwd, config: {} })
  assert.equal(legitRun.evaluator.ok, true, JSON.stringify(legitRun.evaluator))
  assert.equal(legitRun.evaluator.kernelExecuted, true)
  assert.equal(passesGate(proposal, {}, legitRun).pass, true)

  // Command-text spoofing attacks must all fail with replay-evaluator-unbound.
  const spoofCases = [
    ['shell-chain', 'echo check.cjs && node fake.cjs fail', 'echo check.cjs && node fake.cjs pass'],
    ['unused-arg', 'node fake.cjs fail check.cjs', 'node fake.cjs pass check.cjs'],
    ['env-prefix', 'FAKE=check.cjs node fake.cjs fail', 'FAKE=check.cjs node fake.cjs pass'],
    ['preload-flag', 'node -r ./evil.cjs check.cjs before.md', 'node -r ./evil.cjs check.cjs after.md'],
    ['sh-c-wrapper', "sh -c 'node fake.cjs fail' check.cjs", "sh -c 'node fake.cjs pass' check.cjs"],
  ]
  for (const [label, bCmd, cCmd] of spoofCases) {
    const spoofTask = validateReplayTask(
      {
        id: `rt-spoof-${label}`,
        target: 'rpl02-skill',
        runs: 3,
        score: { type: 'exit' },
        baseline: { cmd: bCmd },
        candidate: { cmd: cCmd, artifact: 'after.md' },
        contract,
      },
      `rt-spoof-${label}`,
    )
    const run = runReplay(spoofTask, { cwd, config: {} })
    assert.equal(run.evaluator.ok, false, `${label} must be rejected`)
    assert.equal(run.evaluator.kernelExecuted, false, `${label} must not be marked kernelExecuted`)
    assert.equal(run.evaluator.reason, 'replay-evaluator-unbound', `${label} reason`)
    assert.equal(passesGate(proposal, {}, run).pass, false, `${label} gate`)
  }

  // Runtime-injection env vars (e.g. NODE_OPTIONS) must also break evaluator binding.
  const envInjectTask = validateReplayTask(
    {
      id: 'rt-spoof-node-options',
      target: 'rpl02-skill',
      runs: 3,
      score: { type: 'exit' },
      env: { NODE_OPTIONS: '--require ./evil.cjs' },
      baseline: { cmd: 'node check.cjs before.md' },
      candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
      contract,
    },
    'rt-spoof-node-options',
  )
  const envInjectRun = runReplay(envInjectTask, { cwd, config: {} })
  assert.equal(envInjectRun.evaluator.ok, false)
  assert.equal(envInjectRun.evaluator.kernelExecuted, false)
  assert.equal(envInjectRun.evaluator.reason, 'replay-evaluator-unbound')

  // Workspace-local trojan interpreter (`./node check.cjs`) and `task.env.PATH` override must be rejected.
  const trojanNode = path.join(cwd, 'node')
  fs.writeFileSync(trojanNode, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const trojanTask = validateReplayTask(
    {
      id: 'rt-spoof-trojan-interp',
      target: 'rpl02-skill',
      runs: 3,
      score: { type: 'exit' },
      baseline: { cmd: './node check.cjs before.md' },
      candidate: { cmd: './node check.cjs after.md', artifact: 'after.md' },
      contract,
    },
    'rt-spoof-trojan-interp',
  )
  const trojanRun = runReplay(trojanTask, { cwd, config: {} })
  assert.equal(trojanRun.evaluator.ok, false)
  assert.equal(trojanRun.evaluator.kernelExecuted, false)
  assert.equal(trojanRun.evaluator.reason, 'replay-evaluator-unbound')

  const pathInjectTask = validateReplayTask(
    {
      id: 'rt-spoof-path-override',
      target: 'rpl02-skill',
      runs: 3,
      score: { type: 'exit' },
      env: { PATH: cwd },
      baseline: { cmd: 'node check.cjs before.md' },
      candidate: { cmd: 'node check.cjs after.md', artifact: 'after.md' },
      contract,
    },
    'rt-spoof-path-override',
  )
  const pathInjectRun = runReplay(pathInjectTask, { cwd, config: {} })
  assert.equal(pathInjectRun.evaluator.ok, false)
  assert.equal(pathInjectRun.evaluator.kernelExecuted, false)
  assert.equal(pathInjectRun.evaluator.reason, 'replay-evaluator-unbound')
})

/* ------------------------------------------------------------------ EVD-01 */

test('EVD-01: live recordDigest re-verification rejects modified original queue records', (t) => {
  const sb = makeSandbox(t, 'nebis-evd01-')
  sb.json(['init', '--json'])
  const payload = JSON.stringify({
    session: 'evd01-sess',
    outcome: 'failed',
    signals: [{ type: 'S1', count: 1, detail: 'original detail' }],
  })
  sb.json(['record', '--tool', 'claude-code', '--source', 'plugin', '--json'], { input: payload })
  const queueDir = path.join(sb.cwd, '.nebis', 'queue')
  const queueFile = path.join(queueDir, fs.readdirSync(queueDir).find((f) => f.endsWith('.jsonl')))
  const originalRow = JSON.parse(fs.readFileSync(queueFile, 'utf8').trim())

  const propFile = path.join(sb.root, 'prop.json')
  fs.writeFileSync(
    propFile,
    JSON.stringify({
      id: 'p-20261230-901',
      scope: 'memory',
      action: 'add',
      target: 'memory',
      kind: 'gotcha',
      claim: 'Original queue record must remain unmodified.',
      confidence: 'high',
      evidence: [{ session: 'evd01-sess', step: 1, signal: 'S1', observationId: originalRow.id }],
    }),
  )
  const proposed = sb.json(['propose', '--file', propFile, '--json'])
  assert.equal(proposed.risk, 'low')

  // Tamper with the raw queue record while keeping id/session/signals/source intact
  // and even re-signing with the same store key so EVD-01 (recordDigest) is what catches it.
  const storeRoot = path.join(sb.cwd, '.nebis')
  const tamperedRow = signQueueRecord(storeRoot, {
    ...originalRow,
    signals: [{ type: 'S1', count: 1, detail: 'tampered detail' }],
  })
  fs.writeFileSync(queueFile, `${JSON.stringify(tamperedRow)}\n`)

  const shown = sb.json(['proposal', 'show', 'p-20261230-901', '--json'])
  assert.equal(shown.evidenceStatus, 'tampered')
  assert.equal(shown.riskNow, 'high')
  assert.ok(
    shown.vetoes.some((v) => v.code === 'evidence-record-digest-mismatch'),
    JSON.stringify(shown.vetoes),
  )

  const accept = sb.cli(['proposal', 'accept', 'p-20261230-901', '--json'])
  assert.equal(accept.status, 3)
  assert.match(accept.stderr + accept.stdout, /evidence-record-digest-mismatch/)

  const verify = sb.cli(['proposal', 'verify', 'p-20261230-901', '--json'])
  assert.equal(verify.status, 3)
  assert.equal(JSON.parse(verify.stdout).evidenceDigestStatus, 'mismatch')
})

/* ------------------------------------------------------------------ EVD-02 */

test('EVD-02: queue HMAC and host key authentication verify genuine rows and reject forged/unsigned ones', (t) => {
  const sb = makeSandbox(t, 'nebis-evd02-')
  sb.json(['init', '--json'])
  const storeRoot = path.join(sb.cwd, '.nebis')

  // 1. Kernel appendQueue signs with store HMAC key.
  sb.json(['record', '--tool', 'claude-code', '--source', 'plugin', '--json'], {
    input: JSON.stringify({ session: 'hmac-s1', outcome: 'failed', signals: [{ type: 'S1', count: 1 }] }),
  })
  const queueDir = path.join(storeRoot, 'queue')
  const queueFile = path.join(queueDir, fs.readdirSync(queueDir).find((f) => f.endsWith('.jsonl')))
  const signedRow = JSON.parse(fs.readFileSync(queueFile, 'utf8').trim())
  assert.equal(signedRow.auth?.scheme, 'hmac-sha256/v1')
  assert.equal(signedRow.auth?.hostId, 'claude-code')
  assert.equal(signedRow.auth?.source, 'plugin')
  assert.equal(verifyQueueRecordAuth(storeRoot, signedRow).status, 'verified')

  // 2. Per-host authentication key binds host identity cryptographically.
  ensureHostAuthKey(storeRoot, 'codex')
  const hostSigned = signQueueRecord(storeRoot, {
    id: 'obs-20261230-host11111111',
    session: 'hmac-host',
    tool: 'codex',
    source: 'native-hook',
    signals: [{ type: 'S1', count: 1 }],
  })
  assert.equal(hostSigned.auth.keyScope, 'host')
  assert.equal(verifyQueueRecordAuth(storeRoot, hostSigned).status, 'verified')
  // Swapping tool/hostId invalidates the MAC.
  assert.equal(verifyQueueRecordAuth(storeRoot, { ...hostSigned, tool: 'claude' }).status, 'invalid')

  // 3. Forged MAC on a queue row is rejected by proposal gate.
  const forgedRow = { ...signedRow, id: 'obs-20261230-abcdef123456', session: 'hmac-forged', auth: { ...signedRow.auth, mac: '0'.repeat(64) } }
  // 4. Unsigned native-hook row injected directly into an HMAC-enabled store is rejected.
  const unsignedRow = {
    id: 'obs-20261230-123456abcdef',
    ts: signedRow.ts,
    tool: 'claude',
    source: 'native-hook',
    session: 'hmac-unsigned',
    project: signedRow.project,
    cwd: signedRow.cwd,
    outcome: 'failed',
    signals: [{ type: 'S1', count: 1 }],
  }
  fs.appendFileSync(queueFile, `${JSON.stringify(forgedRow)}\n${JSON.stringify(unsignedRow)}\n`)

  const forgedProp = path.join(sb.root, 'forged-prop.json')
  fs.writeFileSync(
    forgedProp,
    JSON.stringify({
      id: 'p-20261230-902',
      scope: 'memory',
      action: 'add',
      target: 'memory',
      kind: 'gotcha',
      claim: 'Forged MAC row must be refused.',
      confidence: 'high',
      evidence: [{ session: 'hmac-forged', step: 1, signal: 'S1', observationId: forgedRow.id }],
    }),
  )
  const fp = sb.json(['propose', '--file', forgedProp, '--json'])
  assert.equal(fp.risk, 'high')
  const fpShow = sb.json(['proposal', 'show', 'p-20261230-902', '--json'])
  assert.ok(fpShow.vetoes.some((v) => v.code === 'evidence-auth-invalid'), JSON.stringify(fpShow.vetoes))
  assert.equal(sb.cli(['proposal', 'accept', 'p-20261230-902', '--json']).status, 3)

  const unsignedProp = path.join(sb.root, 'unsigned-prop.json')
  fs.writeFileSync(
    unsignedProp,
    JSON.stringify({
      id: 'p-20261230-903',
      scope: 'memory',
      action: 'add',
      target: 'memory',
      kind: 'gotcha',
      claim: 'Unsigned native-hook row must be refused.',
      confidence: 'high',
      evidence: [{ session: 'hmac-unsigned', step: 1, signal: 'S1', observationId: unsignedRow.id }],
    }),
  )
  const up = sb.json(['propose', '--file', unsignedProp, '--json'])
  assert.equal(up.risk, 'high')
  const upShow = sb.json(['proposal', 'show', 'p-20261230-903', '--json'])
  assert.ok(upShow.vetoes.some((v) => v.code === 'evidence-auth-unsigned'), JSON.stringify(upShow.vetoes))
  assert.equal(sb.cli(['proposal', 'accept', 'p-20261230-903', '--json']).status, 3)
})

/* ------------------------------------------------------------ REL-01 & REL-02 */

test('REL-01 & REL-02: manifest packageDigest/gitHead consistency and SLSA provenance source/commit/workflow binding', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rel0102-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sha = 'a'.repeat(40)
  const wrongSha = 'b'.repeat(40)
  const repo = 'https://github.com/CurtisTong/nebis'
  const wf = '.github/workflows/release.yml'

  const lockPackages = { '': { version: '1.2.3' } }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'nebis', version: '1.2.3' }))
  const pkgs = WORKSPACE_PACKAGES.map((dir) => {
    const name = `@nebis/${dir}`
    const integrity = `sha512-${createHash('sha512').update(`${name}@1.2.3`).digest('base64')}`
    fs.mkdirSync(path.join(root, 'packages', dir), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'packages', dir, 'package.json'),
      JSON.stringify({ name, version: '1.2.3', files: ['package.json'], ...(dir === 'nebis' ? { dependencies: { '@nebis/cli': '1.2.3' } } : {}) }),
    )
    lockPackages[`packages/${dir}`] = { version: '1.2.3', ...(dir === 'nebis' ? { dependencies: { '@nebis/cli': '1.2.3' } } : {}) }
    lockPackages[`node_modules/${name}`] = { resolved: `packages/${dir}` }
    return {
      dir,
      name,
      version: '1.2.3',
      integrity,
      sha,
      gitHead: sha,
      files: ['package.json'],
      provenance: {
        url: `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(name)}@1.2.3`,
        present: true,
        verified: true,
        count: 1,
        predicateTypes: ['https://slsa.dev/provenance/v1'],
        subjectDigest: integrityToSha512Hex(integrity),
        repository: repo.toLowerCase(),
        workflow: wf,
        commit: sha,
      },
    }
  })
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ name: 'nebis', version: '1.2.3', lockfileVersion: 3, packages: lockPackages }))

  const manifest = buildReleaseManifest({
    rootDir: root,
    gitSha: sha,
    tag: 'v1.2.3',
    ref: 'refs/tags/v1.2.3',
    generatedAt: '2026-12-30T00:00:00.000Z',
    packages: pkgs,
  })
  assert.doesNotThrow(() => validateReleaseManifest(manifest))

  // REL-01: tampered packageDigest (still valid 64-hex) is rejected.
  const badDigest = structuredClone(manifest)
  badDigest.packages['@nebis/cli'].packageDigest = 'f'.repeat(64)
  assert.throws(() => validateReleaseManifest(badDigest), /packageDigest 不一致/)

  // REL-01: mismatched gitHead vs manifest.gitSha is rejected for non-historical packages.
  const badHead = structuredClone(manifest)
  badHead.packages['@nebis/cli'].gitHead = wrongSha
  assert.throws(() => validateReleaseManifest(badHead), /gitHead .* 与 manifest\.gitSha .* 不一致/)

  // REL-01: buildReleaseManifest rejects mismatched explicit packageDigest or gitHead.
  assert.throws(
    () => buildReleaseManifest({ rootDir: root, gitSha: sha, tag: 'v1.2.3', ref: 'refs/tags/v1.2.3', generatedAt: '2026-12-30T00:00:00.000Z', packages: [{ ...pkgs[0], packageDigest: '0'.repeat(64) }] }),
    /packageDigest 与计算摘要不一致/,
  )
  assert.equal(
    computePackageDigest({ name: '@nebis/cli', version: '1.2.3', integrity: pkgs[0].integrity, files: ['package.json'] }),
    manifest.packages['@nebis/cli'].packageDigest,
  )

  // REL-02: provenance verification binds subject sha512, repository, commit, and workflow.
  const cliPkg = pkgs[0]
  const makeBundle = ({ sha512 = integrityToSha512Hex(cliPkg.integrity), repository = repo, commit = sha, workflow = wf } = {}) => [{
    predicateType: 'https://slsa.dev/provenance/v1',
    bundle: {
      dsseEnvelope: {
        payload: Buffer.from(JSON.stringify({
          _type: 'https://in-toto.io/Statement/v1',
          subject: [{ name: `pkg:npm/${encodeURIComponent(cliPkg.name)}@${cliPkg.version}`, digest: { sha512 } }],
          predicateType: 'https://slsa.dev/provenance/v1',
          predicate: {
            buildDefinition: {
              externalParameters: { workflow: { repository, ref: 'refs/tags/v1.2.3', path: workflow } },
              resolvedDependencies: [{ uri: `git+${repository}@refs/tags/v1.2.3`, digest: { gitCommit: commit } }],
            },
          },
        })).toString('base64'),
      },
    },
  }]

  assert.equal(verifyProvenanceAttestations(cliPkg, makeBundle(), { expectedRepository: repo, expectedWorkflow: wf }).verified, true)
  assert.equal(verifyProvenanceAttestations(cliPkg, [{ predicateType: 'https://slsa.dev/provenance/v1' }], { expectedRepository: repo, expectedWorkflow: wf }).verified, false)
  assert.equal(verifyProvenanceAttestations(cliPkg, makeBundle({ sha512: '0'.repeat(128) }), { expectedRepository: repo, expectedWorkflow: wf }).verified, false)
  assert.equal(verifyProvenanceAttestations(cliPkg, makeBundle({ repository: 'https://github.com/attacker/nebis' }), { expectedRepository: repo, expectedWorkflow: wf }).verified, false)
  assert.equal(verifyProvenanceAttestations(cliPkg, makeBundle({ commit: wrongSha }), { expectedRepository: repo, expectedWorkflow: wf }).verified, false)
  assert.equal(verifyProvenanceAttestations(cliPkg, makeBundle({ workflow: '.github/workflows/evil.yml' }), { expectedRepository: repo, expectedWorkflow: wf }).verified, false)
  // Missing provenance.commit in manifest must be rejected (never silently skipped).
  const missingCommit = structuredClone(manifest)
  delete missingCommit.packages['@nebis/cli'].provenance.commit
  assert.throws(() => validateReleaseManifest(missingCommit), /provenance commit/)
})

/* ------------------------------------------------------------------ LGR-01 */

test('LGR-01: restore journal rolls back an interrupted multi-file restore to a consistent legal state', (t) => {
  const sb = makeSandbox(t, 'nebis-lgr01-')
  sb.json(['init', '--json'])
  const storeRoot = path.join(sb.cwd, '.nebis')

  // State A: add first memory item and take backup.
  sb.json(['add', '--kind', 'gotcha', 'State A memory item', '--json'])
  const backupDir = path.join(sb.root, 'backup-state-a')
  writeBackup({ root: storeRoot, backupDir, scope: 'project', kernelVersion: '0.6.9' })
  assert.equal(planBackup({ root: storeRoot, backupDir: path.join(sb.root, 'b2'), scope: 'project' }).count > 0, true)

  // State B: add a second memory item so memory.jsonl and ledger.jsonl diverge from State A.
  sb.json(['add', '--kind', 'gotcha', 'State B memory item', '--json'])
  const memBeforeCrash = fs.readFileSync(path.join(storeRoot, 'memory.jsonl'), 'utf8')
  const ledgerBeforeCrash = fs.readFileSync(path.join(storeRoot, 'ledger.jsonl'), 'utf8')
  assert.equal(verifyRestoredStoreConsistency({ root: storeRoot }).ok, true)

  // Simulate a crash mid-restore after the first file is overwritten.
  const plan = planRestore({ backupDir, root: storeRoot, exact: true })
  assert.throws(
    () => applyRestore({
      plan,
      backupDir,
      exact: true,
      onBeforeWrite: (_rel, index) => {
        if (index === 1) throw new Error('SIMULATED_CRASH_MID_RESTORE')
      },
    }),
    /SIMULATED_CRASH_MID_RESTORE/,
  )

  // Restore journal must remain active in `applying` phase.
  assert.equal(fs.existsSync(restoreJournalPath(storeRoot)), true)
  const journal = readRestoreJournal(storeRoot)
  assert.equal(journal?.phase, 'applying')

  // Another restore --write AND normal store writes (`add`) must refuse while journal is pending.
  const blocked = sb.cli(['ops', 'restore', backupDir, '--write', '--json'])
  assert.notEqual(blocked.status, 0)
  assert.match(blocked.stderr + blocked.stdout, /unfinished restore journal/)
  const blockedAdd = sb.cli(['add', '--kind', 'gotcha', 'Must not write during interrupted restore', '--json'])
  assert.notEqual(blockedAdd.status, 0)
  assert.match(blockedAdd.stderr + blockedAdd.stdout, /unfinished restore journal/)

  // Doctor surfaces the unfinished restore journal in problems.groups.
  const doc = sb.json(['doctor', '--json'])
  const txGroup = doc.problems?.groups?.find((g) => g.key === 'pendingTransactions')
  assert.ok(txGroup && txGroup.count >= 1, JSON.stringify(doc.problems))

  // Recover via doctor --recover-tx --write (or recoverRestoreJournal).
  const rec = sb.json(['doctor', '--recover-tx', '--write', '--json'])
  assert.equal(rec.recovered === true || rec.results?.some((r) => r.recovered === true), true, JSON.stringify(rec))
  assert.equal(fs.existsSync(restoreJournalPath(storeRoot)), false)
  assert.equal(fs.readFileSync(path.join(storeRoot, 'memory.jsonl'), 'utf8'), memBeforeCrash)
  assert.equal(fs.readFileSync(path.join(storeRoot, 'ledger.jsonl'), 'utf8'), ledgerBeforeCrash)
  assert.equal(verifyRestoredStoreConsistency({ root: storeRoot }).ok, true)
  assert.equal(recoverRestoreJournal(storeRoot).action, 'none')
})

/* ------------------------------------------------------------------ REV-01 */

test('REV-01: multi-host revocation propagation reports per-host status across agents and claude', (t) => {
  const sb = makeSandbox(t, 'nebis-rev01-')
  const teamDir = path.join(sb.root, 'team')
  const body = skillBody('team-helper', 'Team helper', 'TEAM HELPER BODY.')
  makeTeamRepo(teamDir, { id: 'acme-team', skills: { 'team-helper': { text: body } } })
  const env = makeEnv(sb.home, { NEBIS_TEAM_DIR: teamDir })
  sb.json(['init', '--scope', 'project', '--json'], { env })

  // Export to TWO hosts: agents and claude-code.
  sb.json(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { env })
  sb.json(['export', '--scope', 'project', '--tool', 'claude-code', '--write', '--json'], { env })
  assert.equal(fs.lstatSync(path.join(sb.cwd, '.agents', 'skills', 'team-helper')).isSymbolicLink(), true)
  assert.equal(fs.lstatSync(path.join(sb.cwd, '.claude', 'skills', 'team-helper')).isSymbolicLink(), true)

  // Revoke team-helper.
  makeTeamRepo(teamDir, {
    id: 'acme-team',
    version: '1.0.1',
    skills: { 'team-helper': { text: body, status: 'revoked', reason: 'security' } },
  })

  // Clean ONLY agents; claude-code is still stale.
  const partialExp = sb.cli(['export', '--scope', 'project', '--tool', 'agents', '--write', '--json'], { env })
  assert.notEqual(partialExp.status, 0)
  const partialJson = JSON.parse(partialExp.stdout)
  assert.equal(partialJson.revocation.allHostsPropagated, false)
  const agentsExp = partialJson.revocation.hosts.find((h) => h.host === 'agents')
  const claudeExp = partialJson.revocation.hosts.find((h) => h.host === 'claude-code')
  assert.equal(agentsExp?.status, 'propagated')
  assert.equal(claudeExp?.status, 'pending')
  assert.ok(claudeExp?.pendingLinks.includes('team-helper'))

  // Doctor accurately reports agents=propagated and claude-code=pending.
  const docPartial = sb.json(['doctor', '--json'], { env })
  assert.equal(docPartial.staleExports.hostPropagationSummary.allPropagated, false)
  const docAgents = docPartial.staleExports.hostPropagation.find((h) => h.host === 'agents' && h.scope === 'project')
  const docClaude = docPartial.staleExports.hostPropagation.find((h) => h.host === 'claude-code' && h.scope === 'project')
  assert.equal(docAgents?.status, 'propagated')
  assert.equal(docClaude?.status, 'pending')
  assert.ok(docClaude?.revokedLinks.includes('team-helper'))

  // Clean claude-code too; now both hosts are propagated.
  sb.cli(['export', '--scope', 'project', '--tool', 'claude-code', '--write', '--json'], { env })
  const docDone = sb.json(['doctor', '--json'], { env })
  assert.equal(docDone.staleExports.hostPropagationSummary.allPropagated, true)
  const docAgentsAfter = docDone.staleExports.hostPropagation.find((h) => h.host === 'agents' && h.scope === 'project')
  const docClaudeAfter = docDone.staleExports.hostPropagation.find((h) => h.host === 'claude-code' && h.scope === 'project')
  assert.equal(docAgentsAfter?.status, 'propagated')
  assert.equal(docClaudeAfter?.status, 'propagated')
})
