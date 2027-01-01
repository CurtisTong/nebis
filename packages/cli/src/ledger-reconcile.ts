/**
 * External Ed25519 ledger checkpoints and Store <-> Ledger reconciliation.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { exists, nowIso, sha256Bytes } from './util.js'
import {
  LEDGER_GENESIS_HASH,
  stableJson,
  verifyLedgerIntegrity,
  type LedgerCheckpoint,
  type LedgerIntegrityReport,
  type LedgerRecordInput,
  type ReconcileLedgerInput,
  type ReconcileMismatch,
} from './ledger-core.js'

/* ----------------------------------------------------- ledger checkpoints */

export const LEDGER_CHECKPOINT_FORMAT = 'nebis-ledger-checkpoint/v1'
export const LEDGER_CHECKPOINT_SCHEMA = 1

function checkpointSigningPayload(checkpoint: Partial<LedgerCheckpoint>): string {
  const canonical = {
    format: checkpoint.format,
    schema: checkpoint.schema,
    scope: checkpoint.scope ?? null,
    mode: checkpoint.mode ?? null,
    seq: checkpoint.seq ?? null,
    eventId: checkpoint.eventId ?? null,
    headHash: checkpoint.headHash ?? null,
    recordCount: checkpoint.recordCount ?? 0,
    createdAt: checkpoint.createdAt ?? null,
    keyId: checkpoint.keyId ?? null,
  }
  return `${LEDGER_CHECKPOINT_FORMAT}\n${stableJson(canonical)}`
}

/**
 * Create a verifiable checkpoint summarizing the current ledger head.
 *
 * A local hash chain alone cannot detect a full-chain rewrite by a local actor
 * with full write access; exporting and externally anchoring a signed
 * checkpoint makes full-chain rewrites and truncations detectable.
 */
export function createLedgerCheckpoint(
  file: string,
  { scope = 'project', createdAt = nowIso(), keyId = null }: { scope?: string; createdAt?: string; keyId?: string | null } = {},
): LedgerCheckpoint {
  const verified = verifyLedgerIntegrity(file)
  if (!verified.ok) {
    throw new Error(`cannot create checkpoint for damaged ledger: ${verified.issues.map((i) => i.code).join(', ')}`)
  }
  if (verified.mode === 'legacy') {
    throw new Error(
      'cannot create checkpoint for a legacy (unchained) ledger: a checkpoint over an unchained prefix cannot detect ' +
        'edits or truncation of those rows. Run any write to anchor the ledger, then create the checkpoint.',
    )
  }
  let headSeq = 0
  let headEventId: string | null = null
  if (exists(file) && verified.records > 0) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const last = lines.length > 0 ? (JSON.parse(lines.at(-1)!) as LedgerRecordInput) : null
    if (typeof last?.seq === 'number') headSeq = last.seq
    if (typeof last?.eventId === 'string') headEventId = last.eventId
  }
  return {
    format: LEDGER_CHECKPOINT_FORMAT,
    schema: LEDGER_CHECKPOINT_SCHEMA,
    scope,
    mode: verified.mode,
    seq: headSeq,
    eventId: headEventId,
    headHash: verified.headHash,
    recordCount: verified.records,
    createdAt,
    keyId: keyId ?? null,
    signature: null,
  }
}

/**
 * Sign a ledger checkpoint using an Ed25519 private key (PEM or KeyObject).
 */
export function signLedgerCheckpoint(
  checkpoint: LedgerCheckpoint,
  privateKey: crypto.KeyLike,
  { keyId = checkpoint?.keyId ?? null }: { keyId?: string | null } = {},
): LedgerCheckpoint & { algorithm: 'ed25519'; signature: string } {
  if (!checkpoint || typeof checkpoint !== 'object') {
    throw new TypeError('checkpoint must be an object')
  }
  const unsigned: LedgerCheckpoint = { ...checkpoint, keyId: keyId ?? null, signature: null }
  const payload = checkpointSigningPayload(unsigned)
  const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return {
    ...unsigned,
    algorithm: 'ed25519',
    signature,
  }
}

/**
 * Verify a ledger checkpoint's schema, optional Ed25519 signature, and
 * optional consistency against a local ledger file.
 *
 * When `file` is supplied, verifies that the ledger is intact AND contains
 * the checkpointed `(seq, headHash, eventId)` record without truncation or
 * chain rewrite.
 */
export function verifyLedgerCheckpoint(
  checkpoint: unknown,
  {
    publicKeys = null,
    file = null,
    expectedScope = null,
    scope = null,
    keyId = null,
    requireSignature = true,
    allowLegacy = false,
  }: {
    publicKeys?: string | crypto.KeyObject | Record<string, string | crypto.KeyObject> | null
    file?: string | null
    expectedScope?: string | null
    scope?: string | null
    keyId?: string | null
    requireSignature?: boolean
    allowLegacy?: boolean
  } = {},
) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint must be a JSON object' }
  }
  const cp = checkpoint as Partial<LedgerCheckpoint>
  if (cp.format !== LEDGER_CHECKPOINT_FORMAT || cp.schema !== LEDGER_CHECKPOINT_SCHEMA) {
    return { ok: false, reason: 'checkpoint-format-unsupported', detail: `unsupported checkpoint format/schema` }
  }
  if (typeof cp.seq !== 'number' || !Number.isInteger(cp.seq) || cp.seq < 0) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint seq must be a non-negative integer' }
  }
  if (cp.seq > 0 && (typeof cp.headHash !== 'string' || !/^[0-9a-f]{64}$/.test(cp.headHash))) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint headHash must be a 64-char hex sha256' }
  }
  if (
    cp.recordCount !== undefined &&
    (typeof cp.recordCount !== 'number' || !Number.isInteger(cp.recordCount) || cp.recordCount < 0)
  ) {
    return { ok: false, reason: 'checkpoint-invalid', detail: 'checkpoint recordCount must be a non-negative integer' }
  }
  // A legacy ledger has no chain fields to anchor: its checkpoint records
  // `seq:0/headHash:null` and cannot detect rewrites or truncation of the
  // unchained prefix. It must never verify as ok.
  const legacy = cp.mode === 'legacy' || (cp.seq === 0 && typeof cp.recordCount === 'number' && cp.recordCount > 0)
  if (legacy && !allowLegacy) {
    return {
      ok: false,
      reason: 'checkpoint-legacy-unverifiable',
      detail:
        'checkpoint anchors a legacy (unchained) ledger and cannot detect edits or truncation of its prefix; ' +
        'run any write to anchor the ledger and create a new checkpoint',
      signatureVerified: false,
    }
  }
  const wantedScope = expectedScope ?? scope ?? null
  if (wantedScope !== null && cp.scope !== wantedScope) {
    return {
      ok: false,
      reason: 'checkpoint-scope-mismatch',
      detail: `checkpoint scope ${JSON.stringify(cp.scope)} does not match expected scope ${JSON.stringify(wantedScope)}`,
      signatureVerified: false,
    }
  }
  if (keyId !== null && cp.keyId !== keyId) {
    return {
      ok: false,
      reason: 'checkpoint-untrusted-key',
      detail: `checkpoint keyId ${JSON.stringify(cp.keyId)} does not match expected keyId ${JSON.stringify(keyId)}`,
      signatureVerified: false,
    }
  }

  let signatureVerified = false
  if (publicKeys === null || publicKeys === undefined) {
    if (requireSignature) {
      return {
        ok: false,
        reason: 'checkpoint-public-keys-required',
        detail:
          'no trusted public keys were supplied; pass publicKeys to verify the signature ' +
          '(or set requireSignature:false for an explicit chain-only check)',
        signatureVerified: false,
      }
    }
  } else {
    if (typeof cp.signature !== 'string' || cp.signature.trim() === '') {
      return { ok: false, reason: 'checkpoint-unsigned', detail: 'checkpoint has no signature' }
    }
    let key: string | crypto.KeyObject | null = null
    if (typeof publicKeys === 'string' || publicKeys instanceof crypto.KeyObject) {
      key = publicKeys
    } else if (publicKeys && typeof publicKeys === 'object') {
      if (typeof cp.keyId !== 'string' || !Object.hasOwn(publicKeys, cp.keyId)) {
        return {
          ok: false,
          reason: 'checkpoint-untrusted-key',
          detail: `keyId ${JSON.stringify(cp.keyId)} is not in trusted publicKeys`,
        }
      }
      key = publicKeys[cp.keyId]
    }
    if (!key) {
      return { ok: false, reason: 'checkpoint-untrusted-key', detail: 'no matching public key found' }
    }
    const payload = checkpointSigningPayload(cp)
    let validSig = false
    try {
      validSig = crypto.verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(cp.signature, 'base64'))
    } catch {
      validSig = false
    }
    if (!validSig) {
      return { ok: false, reason: 'checkpoint-signature-invalid', detail: 'Ed25519 signature verification failed' }
    }
    signatureVerified = true
  }

  if (file !== null) {
    const ledgerCheck = verifyLedgerIntegrity(file)
    if (!ledgerCheck.ok) {
      return {
        ok: false,
        reason: 'checkpoint-ledger-damaged',
        detail: `ledger integrity failed: ${ledgerCheck.issues.map((i) => i.code).join(', ')}`,
        signatureVerified,
      }
    }
    if (typeof cp.recordCount === 'number' && ledgerCheck.records < cp.recordCount) {
      return {
        ok: false,
        reason: 'checkpoint-ledger-truncated',
        detail: `ledger has ${ledgerCheck.records} record(s), checkpoint expects ${cp.recordCount}`,
        signatureVerified,
        ledgerRecords: ledgerCheck.records,
      }
    }
    if (cp.seq === 0) {
      return { ok: true, reason: null, detail: null, signatureVerified, ledgerRecords: ledgerCheck.records }
    }
    if (!exists(file)) {
      return { ok: false, reason: 'checkpoint-ledger-truncated', detail: 'ledger file is absent', signatureVerified }
    }
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const parsed = lines.map((line) => JSON.parse(line) as LedgerRecordInput)
    const match = parsed.find((row) => row && row.seq === cp.seq)
    if (!match) {
      return {
        ok: false,
        reason: 'checkpoint-ledger-truncated',
        detail: `ledger does not contain seq ${cp.seq} (possible truncation or reset)`,
        signatureVerified,
      }
    }
    if (match.hash !== cp.headHash || (cp.eventId && match.eventId !== cp.eventId)) {
      return {
        ok: false,
        reason: 'checkpoint-chain-diverged',
        detail: `ledger at seq ${cp.seq} has hash ${String(match.hash ?? '').slice(0, 12)}, expected ${String(cp.headHash ?? '').slice(0, 12)} (possible full-chain rewrite)`,
        signatureVerified,
      }
    }
    return { ok: true, reason: null, detail: null, signatureVerified, ledgerRecords: ledgerCheck.records }
  }

  return { ok: true, reason: null, detail: null, signatureVerified }
}

/* ----------------------------------------------------- ledger reconciliation */

const GENERATED_SKILLS = new Set(['nebis-memory', 'nebis-index'])

/**
 * Reconcile durable store state (merged/rolled-back proposals, active memory
 * entries, and live skills) against `ledger.jsonl`.
 *
 * Pure with respect to store layout: callers supply the parsed store objects
 * so this module remains a leaf with no import cycle into `store.mjs`.
 */
export function reconcileLedgerWithStore({
  ledgerFile,
  mergedProposals = [],
  rolledBackProposals = [],
  rejectedProposals,
  pendingProposals,
  memoryEntries,
  skills = [],
}: ReconcileLedgerInput = {}) {
  const mismatches: ReconcileMismatch[] = []
  const memoryList = memoryEntries ?? []
  const memoryProvided = memoryEntries !== undefined
  const ledgerRows: LedgerRecordInput[] = []
  if (ledgerFile && exists(ledgerFile)) {
    const text = fs.readFileSync(ledgerFile, 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        ledgerRows.push(JSON.parse(line) as LedgerRecordInput)
      } catch {
        /* JSON parse errors are already reported by verifyLedgerIntegrity */
      }
    }
  }

  const mergedEvents = new Set<string>()
  const rolledBackEvents = new Set<string>()
  const rejectedEvents = new Set<string>()
  const proposalEvents = new Set<string>()
  const memoryEvents = new Set<string>()
  const memoryRetireEvents = new Set<string>()
  const memoryRollbackEvents = new Set<string>()
  const txRollbackTxIds = new Set<string>()
  const txRollbackProposalIds = new Set<string>()
  const skillWriteEvents = new Set<string>()
  // Latest skill event per name, so a removed-then-recreated skill is not
  // mistaken for an orphan write and a removed skill with no `skill:removed`
  // row is not hidden by an older `skill:write`.
  const skillLastEvent = new Map<string, 'skill:write' | 'skill:removed'>()
  for (const row of ledgerRows) {
    if (!row || typeof row !== 'object') continue
    if (row.event === 'proposal:merged' && typeof row.id === 'string') mergedEvents.add(row.id)
    if (row.event === 'proposal:rolled_back' && typeof row.id === 'string') rolledBackEvents.add(row.id)
    if (row.event === 'proposal:rejected' && typeof row.id === 'string') rejectedEvents.add(row.id)
    if (row.event === 'proposal' && typeof row.id === 'string') proposalEvents.add(row.id)
    if (
      (row.event === 'memory:add' || row.event === 'memory:amend' || row.event === 'memory:promote') &&
      typeof row.id === 'string'
    ) {
      memoryEvents.add(row.id)
    }
    if (row.event === 'memory:retire' && typeof row.id === 'string') memoryRetireEvents.add(row.id)
    if (row.event === 'memory:rollback' && typeof row.proposal === 'string') memoryRollbackEvents.add(row.proposal)
    if (row.event === 'tx:rollback') {
      if (typeof row.txId === 'string') txRollbackTxIds.add(row.txId)
      if (typeof row.proposalId === 'string') txRollbackProposalIds.add(row.proposalId)
    }
    if ((row.event === 'skill:write' || row.event === 'skill:removed') && typeof row.skill === 'string') {
      skillLastEvent.set(row.skill, row.event)
      if (row.event === 'skill:write') skillWriteEvents.add(row.skill)
    }
  }

  const knownProposalIds = new Set<string>()
  for (const proposal of mergedProposals) {
    if (!proposal?.id) continue
    knownProposalIds.add(proposal.id)
    if (!mergedEvents.has(proposal.id)) {
      mismatches.push({
        code: 'missing-merged-event',
        id: proposal.id,
        detail: `merged proposal ${proposal.id} has no proposal:merged record in ledger.jsonl`,
      })
    }
    // A merged memory proposal names the row it wrote; if that row is gone
    // (e.g. power loss before memory.jsonl was durable, or manual deletion),
    // the proposal event alone does not explain the store state.
    if (
      memoryProvided &&
      proposal.scope === 'memory' &&
      typeof proposal.memoryId === 'string' &&
      proposal.memoryId !== '' &&
      !memoryList.some(
        (entry) =>
          entry &&
          entry.id === proposal.memoryId &&
          (entry.status === 'merged' || entry.status === 'superseded' || entry.status === 'retired'),
      )
    ) {
      mismatches.push({
        code: 'merged-memory-missing',
        id: proposal.id,
        detail: `merged memory proposal ${proposal.id} names memory row ${proposal.memoryId}, which is missing (or still pending/rolled back) in memory.jsonl`,
      })
    }
  }
  for (const proposal of rolledBackProposals) {
    if (!proposal?.id) continue
    knownProposalIds.add(proposal.id)
    if (!rolledBackEvents.has(proposal.id)) {
      mismatches.push({
        code: 'missing-rollback-event',
        id: proposal.id,
        detail: `rolled-back proposal ${proposal.id} has no proposal:rolled_back record in ledger.jsonl`,
      })
    }
  }
  const rejectedList = rejectedProposals ?? []
  const pendingList = pendingProposals ?? []
  for (const proposal of rejectedList) {
    if (!proposal?.id) continue
    if (!rejectedEvents.has(proposal.id)) {
      mismatches.push({
        code: 'missing-rejected-event',
        id: proposal.id,
        detail: `rejected proposal ${proposal.id} has no proposal:rejected record in ledger.jsonl`,
      })
    }
  }
  for (const proposal of pendingList) {
    if (!proposal?.id) continue
    if (!proposalEvents.has(proposal.id)) {
      mismatches.push({
        code: 'missing-proposal-event',
        id: proposal.id,
        detail: `pending proposal ${proposal.id} has no proposal record in ledger.jsonl`,
      })
    }
  }
  for (const id of mergedEvents) {
    if (!knownProposalIds.has(id)) {
      mismatches.push({
        code: 'orphan-ledger-merge',
        id,
        detail: `ledger records proposal:merged for ${id}, but proposal is absent from merged/ and rolled_back/`,
      })
    }
  }
  if (rejectedProposals !== undefined) {
    const rejectedIds = new Set(rejectedList.map((proposal) => proposal?.id).filter((id): id is string => Boolean(id)))
    for (const id of rejectedEvents) {
      if (!rejectedIds.has(id)) {
        mismatches.push({
          code: 'orphan-ledger-reject',
          id,
          detail: `ledger records proposal:rejected for ${id}, but no rejected proposal file exists`,
        })
      }
    }
  }
  const rolledBackIds = new Set(
    rolledBackProposals.map((proposal) => proposal?.id).filter((id): id is string => Boolean(id)),
  )
  for (const id of rolledBackEvents) {
    if (!rolledBackIds.has(id)) {
      mismatches.push({
        code: 'orphan-ledger-rollback',
        id,
        detail: `ledger records proposal:rolled_back for ${id}, but no rolled_back proposal file exists`,
      })
    }
  }
  for (const entry of memoryList) {
    if (!entry || entry.status !== 'merged' || typeof entry.id !== 'string') continue
    const backedByProposal = typeof entry.proposal === 'string' && mergedEvents.has(entry.proposal)
    if (!memoryEvents.has(entry.id) && !backedByProposal) {
      mismatches.push({
        code: 'unrecorded-memory-entry',
        id: entry.id,
        detail: `merged memory entry ${entry.id} has no corresponding memory/proposal event in ledger.jsonl`,
      })
    }
  }
  for (const entry of memoryList) {
    if (!entry || typeof entry.id !== 'string') continue
    if (entry.status === 'retired') {
      const backedByProposal =
        typeof entry.retiredBy === 'string' && entry.retiredBy !== '' && mergedEvents.has(entry.retiredBy)
      if (!memoryRetireEvents.has(entry.id) && !backedByProposal) {
        mismatches.push({
          code: 'missing-memory-retire-event',
          id: entry.id,
          detail: `retired memory entry ${entry.id} has no memory:retire record in ledger.jsonl`,
        })
      }
    }
    if (entry.status === 'rolled_back') {
      const backedByProposal =
        (typeof entry.proposal === 'string' && memoryRollbackEvents.has(entry.proposal)) ||
        (typeof entry.txId === 'string' && txRollbackTxIds.has(entry.txId)) ||
        (typeof entry.proposal === 'string' && txRollbackProposalIds.has(entry.proposal))
      if (!backedByProposal) {
        mismatches.push({
          code: 'missing-memory-rollback-event',
          id: entry.id,
          detail: `rolled-back memory entry ${entry.id} has no memory:rollback or tx:rollback record explaining it in ledger.jsonl`,
        })
      }
    }
  }
  const liveSkills = new Set(skills.filter((name) => typeof name === 'string' && !GENERATED_SKILLS.has(name)))
  for (const skillName of skills) {
    if (typeof skillName !== 'string' || GENERATED_SKILLS.has(skillName)) continue
    const last = skillLastEvent.get(skillName)
    if (!last) {
      mismatches.push({
        code: 'unrecorded-skill',
        id: skillName,
        detail: `live skill ${skillName} has no skill:write record in ledger.jsonl`,
      })
    } else if (last === 'skill:removed') {
      mismatches.push({
        code: 'skill-removed-but-live',
        id: skillName,
        detail: `live skill ${skillName} was recorded as skill:removed with no later skill:write`,
      })
    }
  }
  for (const skillName of skillWriteEvents) {
    if (GENERATED_SKILLS.has(skillName) || liveSkills.has(skillName)) continue
    if (skillLastEvent.get(skillName) === 'skill:write') {
      mismatches.push({
        code: 'orphan-skill-write',
        id: skillName,
        detail: `ledger records skill:write for ${skillName}, but the skill is not live and has no skill:removed record`,
      })
    }
  }

  return {
    ok: mismatches.length === 0,
    checked: {
      ledgerRecords: ledgerRows.length,
      mergedProposals: mergedProposals.length,
      rolledBackProposals: rolledBackProposals.length,
      rejectedProposals: rejectedList.length,
      pendingProposals: pendingList.length,
      memoryEntries: memoryList.length,
      skills: skills.filter((s) => !GENERATED_SKILLS.has(s)).length,
    },
    mismatches,
  }
}
