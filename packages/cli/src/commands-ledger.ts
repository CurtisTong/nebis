/**
 * `nebis ops ledger checkpoint create|sign|verify` — external Ed25519
 * checkpoints for the local ledger hash chain.
 *
 * The local chain is tamper-evidence, not remote notarization. A checkpoint
 * saved outside the store (and its public key held by the reviewer) is what
 * makes a full-chain rewrite or truncation detectable. Private keys are only
 * read for signing; nothing here writes key material into the store.
 */
import fs from 'node:fs'
import path from 'node:path'

import {
  LEDGER_CHECKPOINT_FORMAT,
  createLedgerCheckpoint,
  signLedgerCheckpoint,
  verifyLedgerCheckpoint,
  type LedgerCheckpoint,
} from './ledger.js'
import { layout } from './store.js'
import { resolutionOrder } from './scope.js'
import { exists, writeJsonAtomic } from './util.js'
import { die, finish, out, resolvedScope } from './cli-core.js'
import type { CliFlags } from './types.js'

function readJsonFile<T>(file: string, label: string): T {
  if (!exists(file)) die(`${label} not found: ${file}`, 2)
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    die(`${label} is not valid JSON: ${(err as Error).message}`, 2)
  }
  return parsed as T
}

function requireString(flags: CliFlags, name: string, usage: string): string {
  const value = flags[name]
  if (typeof value !== 'string' || value.trim() === '') die(`missing --${name}; ${usage}`, 2)
  return value
}

function resolveRealPath(target: string): string {
  const abs = path.resolve(target)
  const missing: string[] = []
  let cur = abs
  while (!exists(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) return abs
    missing.unshift(path.basename(cur))
    cur = parent
  }
  try {
    const real = fs.realpathSync(cur)
    return missing.length > 0 ? path.join(real, ...missing) : real
  } catch {
    return abs
  }
}

function assertOutsideStore(outPath: string, cwd: string): void {
  const resolvedOut = resolveRealPath(outPath)
  for (const { scope: other, root } of resolutionOrder({ cwd })) {
    const resolvedRoot = resolveRealPath(root)
    const rel = path.relative(resolvedRoot, resolvedOut)
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      die(
        `--out must be outside every nebis store (project/user/builtin); ${outPath} is inside the ${other} store (${root}). ` +
          'Checkpoints are external anchors, not store files — choose a path outside the store',
        3,
        'ERR_CHECKPOINT_OUT_INSIDE_STORE',
      )
    }
  }
}

const CHECKPOINT_ERROR_CODES: Record<string, string> = {
  'checkpoint-invalid': 'ERR_CHECKPOINT_INVALID',
  'checkpoint-format-unsupported': 'ERR_CHECKPOINT_FORMAT_UNSUPPORTED',
  'checkpoint-public-keys-required': 'ERR_CHECKPOINT_PUBLIC_KEYS_REQUIRED',
  'checkpoint-unsigned': 'ERR_CHECKPOINT_UNSIGNED',
  'checkpoint-untrusted-key': 'ERR_CHECKPOINT_UNTRUSTED_KEY',
  'checkpoint-signature-invalid': 'ERR_CHECKPOINT_SIGNATURE_INVALID',
  'checkpoint-ledger-damaged': 'ERR_CHECKPOINT_LEDGER_DAMAGED',
  'checkpoint-ledger-truncated': 'ERR_CHECKPOINT_LEDGER_TRUNCATED',
  'checkpoint-chain-diverged': 'ERR_CHECKPOINT_CHAIN_DIVERGED',
  'checkpoint-legacy-unverifiable': 'ERR_CHECKPOINT_LEGACY_UNVERIFIABLE',
  'checkpoint-scope-mismatch': 'ERR_CHECKPOINT_SCOPE_MISMATCH',
}

function checkpointErrorCode(reason: string | null | undefined): string {
  return (reason && CHECKPOINT_ERROR_CODES[reason]) || 'ERR_CHECKPOINT_VERIFY_FAILED'
}

export function cmdLedger(flags: CliFlags, args: string[], cwd: string): void {
  if (args[0] !== 'checkpoint' || args[1] === undefined) {
    die(
      'usage: nebis ops ledger checkpoint create|sign|verify ' +
        '(--out <path> | --in <cp> --private-key <pem> | --checkpoint <cp> --public-key <pem>)',
      2,
    )
  }
  const action = args[1]
  const usage =
    action === 'create'
      ? 'usage: nebis ops ledger checkpoint create [--scope project|user] [--key-id <id>] --out <path>'
      : action === 'sign'
        ? 'usage: nebis ops ledger checkpoint sign --in <cp.json> --private-key <pem> [--key-id <id>] --out <path>'
        : 'usage: nebis ops ledger checkpoint verify --checkpoint <cp.json> [--public-key <pem>] [--key-id <id>] [--scope project|user] [--file <ledger.jsonl>]'

  if (action === 'create') {
    if (flags.in !== undefined || flags.checkpoint !== undefined || flags['private-key'] !== undefined || flags['public-key'] !== undefined) {
      die(usage, 2)
    }
    const scope = resolvedScope(flags, cwd)
    const outPath = path.resolve(cwd, requireString(flags, 'out', usage))
    assertOutsideStore(outPath, cwd)
    const ledger = layout(scope, { cwd }).ledger
    let checkpoint: LedgerCheckpoint
    try {
      checkpoint = createLedgerCheckpoint(ledger, {
        scope,
        ...(typeof flags['key-id'] === 'string' && flags['key-id'] ? { keyId: flags['key-id'] } : {}),
      })
    } catch (err) {
      const message = (err as Error).message
      die(
        message,
        3,
        /legacy \(unchained\) ledger/.test(message)
          ? 'ERR_CHECKPOINT_LEGACY_UNVERIFIABLE'
          : /damaged ledger/.test(message)
            ? 'ERR_CHECKPOINT_LEDGER_DAMAGED'
            : 'ERR_CHECKPOINT_CREATE_FAILED',
      )
    }
    writeJsonAtomic(outPath, checkpoint, { fsync: true })
    const text = [
      `checkpoint created for ${scope} scope ledger ${ledger}`,
      `mode: ${checkpoint.mode}  seq: ${checkpoint.seq}  records: ${checkpoint.recordCount}`,
      `headHash: ${checkpoint.headHash ?? '(none)'}`,
      `keyId: ${checkpoint.keyId ?? '(unsigned — sign it before relying on it)'}`,
      `saved outside the store: ${outPath}`,
      'This local hash chain is tamper-evidence, not remote notarization: keep the checkpoint (and the reviewer-held public key) outside the store.',
    ].join('\n')
    out({ format: LEDGER_CHECKPOINT_FORMAT, checkpoint, file: outPath, ledger }, flags.json, text)
    return
  }

  if (action === 'sign') {
    if (flags.checkpoint !== undefined || flags['public-key'] !== undefined || flags.file !== undefined) die(usage, 2)
    const scope = resolvedScope(flags, cwd)
    const inPath = path.resolve(cwd, requireString(flags, 'in', usage))
    const keyPath = path.resolve(cwd, requireString(flags, 'private-key', usage))
    const outPath = path.resolve(cwd, requireString(flags, 'out', usage))
    assertOutsideStore(outPath, cwd)
    const checkpoint = readJsonFile<LedgerCheckpoint>(inPath, 'checkpoint')
    const keyId = typeof flags['key-id'] === 'string' && flags['key-id']
      ? flags['key-id']
      : (typeof checkpoint.keyId === 'string' && checkpoint.keyId ? checkpoint.keyId : null)
    if (!keyId) die('sign requires --key-id <id> (or a checkpoint that already carries keyId)', 2)
    if (!exists(keyPath)) die(`private key not found: ${keyPath}`, 2)
    const privateKey = fs.readFileSync(keyPath, 'utf8')
    let signed: LedgerCheckpoint
    try {
      signed = signLedgerCheckpoint(checkpoint, privateKey, { keyId })
    } catch (err) {
      die(`could not sign checkpoint: ${(err as Error).message}`, 3, 'ERR_CHECKPOINT_SIGN_FAILED')
    }
    writeJsonAtomic(outPath, signed, { fsync: true })
    const text = [
      `checkpoint signed (Ed25519, keyId ${keyId})`,
      `seq: ${signed.seq}  records: ${signed.recordCount}  headHash: ${signed.headHash ?? '(none)'}`,
      `saved outside the store: ${outPath}`,
      'The private key was only read; nothing was written into the store.',
    ].join('\n')
    out({ format: LEDGER_CHECKPOINT_FORMAT, checkpoint: signed, file: outPath }, flags.json, text)
    return
  }

  if (action === 'verify') {
    if (flags.in !== undefined || flags['private-key'] !== undefined || flags.out !== undefined) die(usage, 2)
    const expectedScope = resolvedScope(flags, cwd)
    const cpPath = path.resolve(cwd, requireString(flags, 'checkpoint', usage))
    const pubPath = typeof flags['public-key'] === 'string' && flags['public-key']
      ? path.resolve(cwd, flags['public-key'])
      : null
    const ledgerFile = typeof flags.file === 'string' && flags.file
      ? path.resolve(cwd, flags.file)
      : layout(expectedScope, { cwd }).ledger
    const checkpoint = readJsonFile<LedgerCheckpoint>(cpPath, 'checkpoint')
    if (pubPath !== null && !exists(pubPath)) die(`public key not found: ${pubPath}`, 2)
    const publicKey = pubPath !== null ? fs.readFileSync(pubPath, 'utf8') : null
    const keyId = typeof flags['key-id'] === 'string' && flags['key-id'] ? flags['key-id'] : null
    const result = verifyLedgerCheckpoint(checkpoint, {
      publicKeys: publicKey,
      file: ledgerFile,
      expectedScope,
      ...(keyId ? { keyId } : {}),
    })
    const payload = {
      ok: result.ok,
      reason: result.reason ?? null,
      detail: result.detail ?? null,
      signatureVerified: Boolean(result.signatureVerified),
      ledgerRecords: result.ledgerRecords ?? null,
      file: ledgerFile,
      expectedScope,
      checkpoint: {
        scope: checkpoint?.scope ?? null,
        mode: checkpoint?.mode ?? null,
        seq: checkpoint?.seq ?? null,
        recordCount: checkpoint?.recordCount ?? null,
        keyId: checkpoint?.keyId ?? null,
      },
    }
    const lines = [
      `checkpoint verify: ${result.ok ? 'ok' : 'FAILED'}`,
      `ledger: ${ledgerFile} (expected scope ${expectedScope})`,
      `checkpoint: seq ${checkpoint?.seq ?? '?'} / records ${checkpoint?.recordCount ?? '?'} / mode ${checkpoint?.mode ?? '?'} / scope ${checkpoint?.scope ?? '?'}`,
      `signature verified: ${Boolean(result.signatureVerified)}`,
      ...(result.reason ? [`reason: ${result.reason}`] : []),
      ...(result.detail ? [`detail: ${result.detail}`] : []),
      ...(result.ok
        ? []
        : ['A failed checkpoint means the ledger diverged from, was truncated below, or does not match the scope of the externally anchored checkpoint.']),
    ].join('\n')
    if (result.ok) {
      out(payload, flags.json, lines)
      return
    }
    finish(payload, flags.json, lines, {
      code: 3,
      error: `${result.reason ?? 'checkpoint-verify-failed'}: ${result.detail ?? 'checkpoint verification failed'}`,
      errorCode: checkpointErrorCode(result.reason),
    })
    return
  }

  die(`unknown ledger checkpoint action: ${action} (known: create, sign, verify)`, 2)
}
