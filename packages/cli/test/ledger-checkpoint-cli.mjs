/**
 * SPEC-21 / LEDGER-005: external Ed25519 checkpoint workflow. The CLI/API must
 * let a reviewer create, sign and verify a checkpoint held outside the store;
 * verification must require a trusted public key by default, reject legacy
 * (unchained) checkpoints, check scope/recordCount, and detect full-chain
 * rewrites and truncations. Old ledgers remain readable.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  LEDGER_CHECKPOINT_FORMAT,
  appendLedgerRecord,
  createLedgerCheckpoint,
  signLedgerCheckpoint,
  verifyLedgerCheckpoint,
  verifyLedgerIntegrity,
} from '../dist/ledger.js'
import * as api from '../dist/api.js'
import { initScope, layout } from '../dist/store.js'
import { readJsonl } from '../dist/util.js'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')

function makeSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-checkpoint-cli-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  initScope('project', { cwd: project, home })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env,
      encoding: 'utf8',
      timeout: 30000,
    })
  const paths = layout('project', { cwd: project, home })
  return { root, home, project, env, run, paths, ledger: paths.ledger }
}

function seedChained(ledger, count = 3) {
  for (let index = 1; index <= count; index += 1) {
    appendLedgerRecord(ledger, {
      ts: `2026-12-29T00:00:0${index}.000Z`,
      scope: 'project',
      event: 'audit:synthetic',
      n: index,
    })
  }
}

function keypair(root) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const pubPath = path.join(root, 'checkpoint-public.pem')
  const privPath = path.join(root, 'checkpoint-private.pem')
  fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }))
  fs.writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  return { pubPath, privPath, pubPem: fs.readFileSync(pubPath, 'utf8') }
}

function parse(res) {
  try {
    return JSON.parse(res.stdout)
  } catch {
    return null
  }
}

test('LEDGER-005: API exports the checkpoint workflow and verify requires a public key by default', (t) => {
  const { root, ledger } = makeSandbox(t)
  seedChained(ledger, 3)
  for (const name of ['createLedgerCheckpoint', 'signLedgerCheckpoint', 'verifyLedgerCheckpoint', 'LEDGER_CHECKPOINT_FORMAT']) {
    assert.ok(name in api, `api.ts must export ${name}`)
  }
  assert.equal(api.LEDGER_CHECKPOINT_FORMAT, 'nebis-ledger-checkpoint/v1')

  const { pubPem, privPath } = keypair(root)
  const cp = createLedgerCheckpoint(ledger, { scope: 'project', keyId: 'audit-key-1' })
  assert.equal(cp.mode, 'chained')
  assert.equal(cp.seq, 3)
  assert.equal(cp.recordCount, 3)

  // Default security: no trusted key → failure, never ok:true.
  const unsigned = verifyLedgerCheckpoint(cp, { file: ledger })
  assert.equal(unsigned.ok, false)
  assert.equal(unsigned.reason, 'checkpoint-public-keys-required')

  const signed = signLedgerCheckpoint(cp, fs.readFileSync(privPath, 'utf8'), { keyId: 'audit-key-1' })
  const noKeys = verifyLedgerCheckpoint(signed, { file: ledger })
  assert.equal(noKeys.ok, false)
  assert.equal(noKeys.reason, 'checkpoint-public-keys-required')

  // Explicit chain-only mode remains available, and reports that it did not verify a signature.
  const chainOnly = verifyLedgerCheckpoint(signed, { file: ledger, requireSignature: false })
  assert.equal(chainOnly.ok, true)
  assert.equal(chainOnly.signatureVerified, false)

  // Scope and recordCount are enforced.
  const wrongScope = verifyLedgerCheckpoint(signed, { file: ledger, publicKeys: pubPem, expectedScope: 'user' })
  assert.equal(wrongScope.ok, false)
  assert.equal(wrongScope.reason, 'checkpoint-scope-mismatch')
  const truncatedFile = path.join(root, 'short.jsonl')
  fs.writeFileSync(truncatedFile, fs.readFileSync(ledger, 'utf8').trim().split('\n').slice(0, 2).join('\n') + '\n')
  const truncated = verifyLedgerCheckpoint(signed, { file: truncatedFile, publicKeys: pubPem, expectedScope: 'project' })
  assert.equal(truncated.ok, false)
  assert.equal(truncated.reason, 'checkpoint-ledger-truncated')
})

test('LEDGER-005: create/sign/verify CLI workflow anchors a ledger stored outside the store', (t) => {
  const { root, project, run, ledger } = makeSandbox(t)
  seedChained(ledger, 3)
  const { pubPath, privPath } = keypair(root)
  const cpPath = path.join(root, 'anchors', 'ledger-checkpoint.json')
  const signedPath = path.join(root, 'anchors', 'ledger-checkpoint.signed.json')

  const created = run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--key-id', 'audit-key-1', '--out', cpPath, '--json'])
  assert.equal(created.status, 0, created.stderr)
  const createdPayload = parse(created)
  assert.equal(createdPayload.format, LEDGER_CHECKPOINT_FORMAT)
  assert.equal(createdPayload.checkpoint.seq, 3)
  assert.equal(createdPayload.checkpoint.recordCount, 3)
  assert.equal(fs.existsSync(cpPath), true)
  assert.equal(path.relative(layout('project', { cwd: project }).root, cpPath).startsWith('..'), true, 'checkpoint must be outside the store')

  // --out inside the store is refused.
  const inside = run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--out', path.join(layout('project', { cwd: project }).root, 'cp.json'), '--json'])
  assert.equal(inside.status, 3, inside.stderr)
  assert.match(inside.stderr, /outside every nebis store/)
  assert.equal(parse(inside).errorCode, 'ERR_CHECKPOINT_OUT_INSIDE_STORE')
  // --out inside the *other* store (user) is refused too, even for --scope project.
  const userStore = path.join(root, 'home', '.nebis')
  fs.mkdirSync(userStore, { recursive: true })
  const insideUser = run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--out', path.join(userStore, 'cp.json'), '--json'])
  assert.equal(insideUser.status, 3, insideUser.stderr)
  assert.equal(parse(insideUser).errorCode, 'ERR_CHECKPOINT_OUT_INSIDE_STORE')
  // Missing --out is a usage error.
  const missing = run(['ops', 'ledger', 'checkpoint', 'create'])
  assert.equal(missing.status, 2, missing.stderr)

  const signed = run(['ops', 'ledger', 'checkpoint', 'sign', '--in', cpPath, '--private-key', privPath, '--key-id', 'audit-key-1', '--out', signedPath, '--json'])
  assert.equal(signed.status, 0, signed.stderr)
  const signedPayload = parse(signed)
  assert.equal(signedPayload.checkpoint.algorithm, 'ed25519')
  assert.equal(typeof signedPayload.checkpoint.signature, 'string')
  assert.equal(fs.existsSync(signedPath), true)
  assert.equal(fs.readdirSync(layout('project', { cwd: project }).root).some((name) => name.includes('private')), false, 'private key is never copied into the store')

  const verified = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'audit-key-1', '--scope', 'project', '--json'])
  assert.equal(verified.status, 0, verified.stderr)
  const verifiedPayload = parse(verified)
  assert.equal(verifiedPayload.ok, true)
  assert.equal(verifiedPayload.signatureVerified, true)
  assert.equal(verifiedPayload.reason, null)
  assert.equal(verifiedPayload.ledgerRecords, 3)

  const text = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'audit-key-1', '--scope', 'project'])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /checkpoint verify: ok/)
})

test('LEDGER-005: verify fails without a public key, with a wrong scope, and with a tampered signature', (t) => {
  const { root, run, ledger } = makeSandbox(t)
  seedChained(ledger, 3)
  const { pubPath, privPath } = keypair(root)
  const cpPath = path.join(root, 'cp.json')
  const signedPath = path.join(root, 'cp.signed.json')
  assert.equal(run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--key-id', 'k1', '--out', cpPath]).status, 0)
  assert.equal(run(['ops', 'ledger', 'checkpoint', 'sign', '--in', cpPath, '--private-key', privPath, '--key-id', 'k1', '--out', signedPath]).status, 0)

  // No --public-key: non-zero and a stable reason.
  const noKey = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--scope', 'project', '--json'])
  assert.notEqual(noKey.status, 0)
  const noKeyPayload = parse(noKey)
  assert.equal(noKeyPayload.ok, false)
  assert.equal(noKeyPayload.reason, 'checkpoint-public-keys-required')
  assert.equal(noKeyPayload.errorCode, 'ERR_CHECKPOINT_PUBLIC_KEYS_REQUIRED')
  assert.equal(noKeyPayload.signatureVerified, false)

  // Scope mismatch: the checkpoint says project, the reviewer expects user.
  const wrongScope = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'k1', '--scope', 'user', '--json'])
  assert.notEqual(wrongScope.status, 0)
  assert.equal(parse(wrongScope).reason, 'checkpoint-scope-mismatch')
  assert.equal(parse(wrongScope).errorCode, 'ERR_CHECKPOINT_SCOPE_MISMATCH')

  // Wrong key id.
  const wrongKey = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'other-key', '--scope', 'project', '--json'])
  assert.notEqual(wrongKey.status, 0)
  assert.equal(parse(wrongKey).reason, 'checkpoint-untrusted-key')
  assert.equal(parse(wrongKey).errorCode, 'ERR_CHECKPOINT_UNTRUSTED_KEY')

  // Tampered signature.
  const tampered = JSON.parse(fs.readFileSync(signedPath, 'utf8'))
  const raw = Buffer.from(tampered.signature, 'base64')
  raw[0] ^= 0xff
  tampered.signature = raw.toString('base64')
  const tamperedPath = path.join(root, 'cp.tampered.json')
  fs.writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2))
  const badSig = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', tamperedPath, '--public-key', pubPath, '--key-id', 'k1', '--scope', 'project', '--json'])
  assert.notEqual(badSig.status, 0)
  assert.equal(parse(badSig).reason, 'checkpoint-signature-invalid')
  assert.equal(parse(badSig).errorCode, 'ERR_CHECKPOINT_SIGNATURE_INVALID')
})

test('LEDGER-005: full-chain rewrite and truncation are detected against an external checkpoint', (t) => {
  const { root, project, run, ledger } = makeSandbox(t)
  seedChained(ledger, 3)
  const { pubPath, privPath } = keypair(root)
  const cpPath = path.join(root, 'cp.json')
  const signedPath = path.join(root, 'cp.signed.json')
  assert.equal(run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--key-id', 'k1', '--out', cpPath]).status, 0)
  assert.equal(run(['ops', 'ledger', 'checkpoint', 'sign', '--in', cpPath, '--private-key', privPath, '--key-id', 'k1', '--out', signedPath]).status, 0)

  // Rewrite the whole ledger with valid hashes but different content. Local
  // verification alone cannot see it; the external checkpoint must.
  const rewritten = path.join(root, 'rewritten-ledger.jsonl')
  for (let index = 1; index <= 3; index += 1) {
    appendLedgerRecord(rewritten, { ts: `2026-12-29T00:00:0${index}.000Z`, scope: 'project', event: 'audit:forged', n: index })
  }
  assert.equal(verifyLedgerIntegrity(rewritten).ok, true)
  const rewriteRes = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'k1', '--scope', 'project', '--file', rewritten, '--json'])
  assert.notEqual(rewriteRes.status, 0)
  assert.equal(parse(rewriteRes).reason, 'checkpoint-chain-diverged')
  assert.equal(parse(rewriteRes).errorCode, 'ERR_CHECKPOINT_CHAIN_DIVERGED')

  // Truncate below the checkpointed seq.
  const truncated = path.join(root, 'truncated-ledger.jsonl')
  fs.writeFileSync(truncated, fs.readFileSync(ledger, 'utf8').trim().split('\n').slice(0, 2).join('\n') + '\n')
  const truncRes = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'k1', '--scope', 'project', '--file', truncated, '--json'])
  assert.notEqual(truncRes.status, 0)
  assert.equal(parse(truncRes).reason, 'checkpoint-ledger-truncated')
  assert.equal(parse(truncRes).errorCode, 'ERR_CHECKPOINT_LEDGER_TRUNCATED')

  // Appending after the checkpoint keeps it valid (prefix anchoring).
  appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:09.000Z', scope: 'project', event: 'audit:after-checkpoint' })
  const afterAppend = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', signedPath, '--public-key', pubPath, '--key-id', 'k1', '--scope', 'project', '--json'])
  assert.equal(afterAppend.status, 0, afterAppend.stderr)
  assert.equal(parse(afterAppend).ok, true)
  assert.equal(parse(afterAppend).ledgerRecords, 4)
})

test('LEDGER-005: legacy ledgers are refused for creation and legacy checkpoints never verify ok', (t) => {
  const { root, project, run, ledger } = makeSandbox(t)
  // A legacy ledger has only unchained rows. It remains readable.
  fs.writeFileSync(ledger, JSON.stringify({ ts: '2026-12-29T00:00:00.000Z', event: 'legacy:one' }) + '\n')
  const integrity = verifyLedgerIntegrity(ledger)
  assert.equal(integrity.ok, true)
  assert.equal(integrity.mode, 'legacy')
  assert.equal(readJsonl(ledger).length, 1)

  const { pubPath, privPath } = keypair(root)
  const cpPath = path.join(root, 'legacy-cp.json')
  const created = run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--out', cpPath, '--json'])
  assert.notEqual(created.status, 0)
  assert.match(created.stderr, /legacy \(unchained\) ledger/)
  assert.equal(parse(created).errorCode, 'ERR_CHECKPOINT_LEGACY_UNVERIFIABLE')
  assert.equal(fs.existsSync(cpPath), false)

  // A legacy checkpoint (crafted or created by an older kernel) must not verify ok.
  const legacyCheckpoint = {
    format: LEDGER_CHECKPOINT_FORMAT,
    schema: 1,
    scope: 'project',
    mode: 'legacy',
    seq: 0,
    eventId: null,
    headHash: null,
    recordCount: 1,
    createdAt: '2026-12-29T00:00:00.000Z',
    keyId: 'k1',
    signature: null,
  }
  const legacyPath = path.join(root, 'legacy-checkpoint.json')
  fs.writeFileSync(legacyPath, JSON.stringify(legacyCheckpoint, null, 2))
  const signedLegacy = signLedgerCheckpoint(legacyCheckpoint, fs.readFileSync(privPath, 'utf8'), { keyId: 'k1' })
  const signedLegacyPath = path.join(root, 'legacy-checkpoint.signed.json')
  fs.writeFileSync(signedLegacyPath, JSON.stringify(signedLegacy, null, 2))
  for (const file of [legacyPath, signedLegacyPath]) {
    const res = run(['ops', 'ledger', 'checkpoint', 'verify', '--checkpoint', file, '--public-key', pubPath, '--key-id', 'k1', '--scope', 'project', '--file', ledger, '--json'])
    assert.notEqual(res.status, 0)
    assert.equal(parse(res).reason, 'checkpoint-legacy-unverifiable')
    assert.equal(parse(res).errorCode, 'ERR_CHECKPOINT_LEGACY_UNVERIFIABLE')
  }
  const apiResult = verifyLedgerCheckpoint(signedLegacy, { publicKeys: fs.readFileSync(pubPath, 'utf8'), file: ledger })
  assert.equal(apiResult.ok, false)
  assert.equal(apiResult.reason, 'checkpoint-legacy-unverifiable')

  // Once any write anchors the legacy prefix, checkpoint creation works again.
  appendLedgerRecord(ledger, { ts: '2026-12-29T00:00:01.000Z', scope: 'project', event: 'chained:one' })
  const anchored = run(['ops', 'ledger', 'checkpoint', 'create', '--scope', 'project', '--out', cpPath, '--json'])
  assert.equal(anchored.status, 0, anchored.stderr)
  assert.equal(parse(anchored).checkpoint.mode, 'chained')
  assert.equal(parse(anchored).checkpoint.anchoredLegacy, undefined)
  assert.equal(parse(anchored).checkpoint.seq, 2)
})
