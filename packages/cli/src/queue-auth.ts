/**
 * EVD-02: Queue HMAC and host identity authentication.
 *
 * Every queue observation written through the kernel (`appendQueue`) is
 * authenticated with an HMAC-SHA256 tag bound to the canonical record payload,
 * the claiming `source` (native-hook / plugin / agent / human), and the host
 * adapter identity (`hostId`). A per-store secret lives in `.queue-hmac.key`
 * (0600, machine-local), and optional per-host keys live in
 * `.host-keys/<host>.key` so hosts can hold distinct verifiable identities.
 *
 * Offline by design: no network calls, no external KMS, no model calls.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { canonicalJson } from './replay-contract.js'
import { appendLedgerRecord } from './ledger.js'

export const QUEUE_AUTH_SCHEME = 'hmac-sha256/v1'
export const QUEUE_KEY_FILE = '.queue-hmac.key'
export const HOST_KEYS_DIR = '.host-keys'
export const LEGACY_KEYS_DIR = '.legacy-keys'
export const QUEUE_AUTH_ORIGIN_FILE = '.restore-auth-origin.json'

const SAFE_HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const HEX64 = /^[a-f0-9]{64}$/
const HEX16 = /^[a-f0-9]{16}$/

export type QueueAuthKeyScope = 'store' | 'host'

export type QueueAuthStatus = 'verified' | 'invalid' | 'unsigned' | 'legacy' | 'unverifiable'

export interface QueueAuthMigrationLink {
  previousKeyId: string | null
  previousMac: string
  previousKeyScope: QueueAuthKeyScope
  migratedAt: string
  reason: string
}

export interface QueueAuthBlock {
  scheme: typeof QUEUE_AUTH_SCHEME
  keyScope: QueueAuthKeyScope
  hostId: string
  source: string
  mac: string
  keyId?: string
  migratedFrom?: QueueAuthMigrationLink
}

export interface QueueAuthVerification {
  status: QueueAuthStatus
  hostId: string | null
  source: string | null
  keyScope: QueueAuthKeyScope | null
  keyId?: string | null
}

export interface AuthKeyFingerprints {
  store: string | null
  hosts: Record<string, string>
}

export interface RestoreAuthOrigin {
  schema: 1
  restoredAt: string
  backupDir: string
  foreignKeyIds: string[]
  restoredRecordDigests: Record<string, string>
}

export function keyIdOf(key: Buffer): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function recordDigestForOrigin(record: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(canonicalJson(record)).digest('hex')
}

function safeHostFileName(hostId: string): string | null {
  const trimmed = hostId.trim()
  if (!SAFE_HOST_ID.test(trimmed)) return null
  return `${trimmed}.key`
}

function readHexKeyFile(file: string): Buffer | null {
  try {
    const dirStat = fs.lstatSync(path.dirname(file))
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const raw = fs.readFileSync(file, 'utf8').trim()
    if (!/^[a-f0-9]{32,128}$/i.test(raw) || raw.length % 2 !== 0) return null
    return Buffer.from(raw, 'hex')
  } catch {
    return null
  }
}

/**
 * Create a key file exclusively (`wx`, mode 0600) so concurrent first writers
 * never overwrite each other's HMAC secret; on EEXIST, re-read the winning key.
 */
function ensureHexKeyFile(file: string): Buffer {
  const existing = readHexKeyFile(file)
  if (existing) return existing
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const dirStat = fs.lstatSync(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`refusing to store HMAC key in symlink/non-directory: ${dir}`)
  }
  const key = crypto.randomBytes(32)
  try {
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, `${key.toString('hex')}\n`)
      fs.fchmodSync(fd, 0o600)
    } finally {
      fs.closeSync(fd)
    }
    return key
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const winner = readHexKeyFile(file)
      if (winner) return winner
    }
    throw err
  }
}

export function queueHmacKeyPath(storeRoot: string): string {
  return path.join(storeRoot, QUEUE_KEY_FILE)
}

export function hostAuthKeyPath(storeRoot: string, hostId: string): string | null {
  const name = safeHostFileName(hostId)
  if (!name) return null
  return path.join(storeRoot, HOST_KEYS_DIR, name)
}

export function readQueueHmacKey(storeRoot: string): Buffer | null {
  return readHexKeyFile(queueHmacKeyPath(storeRoot))
}

export function ensureQueueHmacKey(storeRoot: string): Buffer {
  return ensureHexKeyFile(queueHmacKeyPath(storeRoot))
}

export function readHostAuthKey(storeRoot: string, hostId: string): Buffer | null {
  const file = hostAuthKeyPath(storeRoot, hostId)
  if (!file) return null
  return readHexKeyFile(file)
}

export function ensureHostAuthKey(storeRoot: string, hostId: string): Buffer {
  const file = hostAuthKeyPath(storeRoot, hostId)
  if (!file) throw new Error(`invalid hostId for host auth key: ${JSON.stringify(hostId)}`)
  return ensureHexKeyFile(file)
}

export function legacyAuthKeyPath(storeRoot: string, keyId: string): string | null {
  if (!HEX16.test(keyId)) return null
  return path.join(storeRoot, LEGACY_KEYS_DIR, `${keyId}.key`)
}

export function readLegacyAuthKey(storeRoot: string, keyId: string): Buffer | null {
  const file = legacyAuthKeyPath(storeRoot, keyId)
  if (!file) return null
  const key = readHexKeyFile(file)
  if (!key || keyIdOf(key) !== keyId) return null
  return key
}

export function readRestoreAuthOrigin(storeRoot: string): RestoreAuthOrigin | null {
  const file = path.join(storeRoot, QUEUE_AUTH_ORIGIN_FILE)
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RestoreAuthOrigin>
    if (
      !parsed ||
      parsed.schema !== 1 ||
      !Array.isArray(parsed.foreignKeyIds) ||
      !parsed.restoredRecordDigests ||
      typeof parsed.restoredRecordDigests !== 'object'
    ) {
      return null
    }
    return parsed as RestoreAuthOrigin
  } catch {
    return null
  }
}

export function writeRestoreAuthOrigin(storeRoot: string, origin: RestoreAuthOrigin): void {
  const file = path.join(storeRoot, QUEUE_AUTH_ORIGIN_FILE)
  fs.mkdirSync(storeRoot, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(origin, null, 2)}\n`, { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/**
 * Collect non-secret key fingerprints (16-hex SHA-256) of active store and host
 * HMAC keys so backup manifests can detect cross-machine restores without ever
 * copying secret key material into backups.
 */
export function collectAuthKeyFingerprints(storeRoot: string): AuthKeyFingerprints {
  const storeKey = readQueueHmacKey(storeRoot)
  const hosts: Record<string, string> = {}
  const hostDir = path.join(storeRoot, HOST_KEYS_DIR)
  try {
    const dirStat = fs.lstatSync(hostDir)
    if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
      for (const name of fs.readdirSync(hostDir).sort()) {
        if (!name.endsWith('.key')) continue
        const hostId = name.slice(0, -'.key'.length)
        if (!SAFE_HOST_ID.test(hostId)) continue
        const key = readHostAuthKey(storeRoot, hostId)
        if (key) hosts[hostId] = keyIdOf(key)
      }
    }
  } catch {
    /* no host keys directory */
  }
  return { store: storeKey ? keyIdOf(storeKey) : null, hosts }
}

function normalizeRawKey(input: string | Buffer): Buffer {
  if (Buffer.isBuffer(input)) {
    if (input.length < 16 || input.length > 64) {
      throw new Error(`invalid HMAC key length: expected 16-64 bytes, got ${input.length}`)
    }
    return input
  }
  const trimmed = String(input).trim()
  if (!/^[a-f0-9]{32,128}$/i.test(trimmed) || trimmed.length % 2 !== 0) {
    throw new Error('invalid HMAC key hex encoding')
  }
  return Buffer.from(trimmed, 'hex')
}

function writeKeyFileSecure(file: string, key: Buffer): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const dirStat = fs.lstatSync(dir)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`refusing to store HMAC key in symlink/non-directory: ${dir}`)
  }
  if (fs.existsSync(file)) {
    const st = fs.lstatSync(file)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`refusing to overwrite symlink/non-file key at ${file}`)
    }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
  try {
    fs.writeFileSync(tmp, `${key.toString('hex')}\n`, { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

export interface ImportQueueAuthKeysOptions {
  storeKey?: string | Buffer | null
  hostKeys?: Record<string, string | Buffer>
  /** When true, always store imported keys in `.legacy-keys/<keyId>.key` without replacing active keys. */
  asLegacy?: boolean
}

export interface ImportedQueueAuthKey {
  scope: QueueAuthKeyScope
  hostId?: string
  keyId: string
  path: string
  legacy: boolean
}

/**
 * EVD-03: Explicitly import HMAC key material from an origin machine so
 * historical queue records restored onto a new machine can be verified.
 * If an active key with a different fingerprint already exists (or `asLegacy`
 * is set), the imported key is stored in `.legacy-keys/<keyId>.key` (0600) so
 * new writes keep the target machine's active key while historical records
 * verify against their original key.
 */
export function importQueueAuthKeys(
  storeRoot: string,
  { storeKey = null, hostKeys = {}, asLegacy = false }: ImportQueueAuthKeysOptions,
): { imported: ImportedQueueAuthKey[] } {
  const imported: ImportedQueueAuthKey[] = []
  if (storeKey !== null && storeKey !== undefined) {
    const buf = normalizeRawKey(storeKey)
    const kid = keyIdOf(buf)
    const active = readQueueHmacKey(storeRoot)
    const useLegacy = asLegacy || (active !== null && keyIdOf(active) !== kid)
    const target = useLegacy ? legacyAuthKeyPath(storeRoot, kid)! : queueHmacKeyPath(storeRoot)
    writeKeyFileSecure(target, buf)
    imported.push({ scope: 'store', keyId: kid, path: target, legacy: useLegacy })
  }
  for (const [hostId, raw] of Object.entries(hostKeys ?? {})) {
    const activePath = hostAuthKeyPath(storeRoot, hostId)
    if (!activePath) throw new Error(`invalid hostId for imported host auth key: ${JSON.stringify(hostId)}`)
    const buf = normalizeRawKey(raw)
    const kid = keyIdOf(buf)
    const active = readHostAuthKey(storeRoot, hostId)
    const useLegacy = asLegacy || (active !== null && keyIdOf(active) !== kid)
    const target = useLegacy ? legacyAuthKeyPath(storeRoot, kid)! : activePath
    writeKeyFileSecure(target, buf)
    imported.push({ scope: 'host', hostId, keyId: kid, path: target, legacy: useLegacy })
  }
  return { imported }
}

function payloadWithoutAuth(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'auth') continue
    copy[key] = value
  }
  return copy
}

function computeQueueMac(
  key: Buffer,
  payload: Record<string, unknown>,
  meta: {
    scheme: string
    keyScope: QueueAuthKeyScope
    hostId: string
    source: string
    keyId?: string
    migratedFrom?: QueueAuthMigrationLink
  },
): string {
  return crypto
    .createHmac('sha256', key)
    .update(canonicalJson({ ...payload, _authMeta: meta }))
    .digest('hex')
}

export interface SignQueueRecordOptions {
  hostId?: string
  useHostKey?: boolean
  migratedFrom?: QueueAuthMigrationLink
}

/**
 * Attach an HMAC-SHA256 `auth` block to a queue record before appending it.
 * If a per-host key exists for `hostId` (or `useHostKey` is true), signs with
 * the host-scoped key so the host identity is cryptographically distinct.
 */
export function signQueueRecord<T extends Record<string, unknown>>(
  storeRoot: string,
  record: T,
  opts: SignQueueRecordOptions = {},
): T & { auth: QueueAuthBlock } {
  const hostId =
    typeof opts.hostId === 'string' && opts.hostId.trim() !== ''
      ? opts.hostId.trim()
      : typeof record.tool === 'string' && record.tool.trim() !== ''
        ? record.tool.trim()
        : 'unknown'
  const source =
    typeof record.source === 'string' && record.source.trim() !== ''
      ? record.source.trim()
      : 'unknown'
  const payload = payloadWithoutAuth(record)
  let keyScope: QueueAuthKeyScope = 'store'
  let key: Buffer
  if (opts.useHostKey && safeHostFileName(hostId)) {
    keyScope = 'host'
    key = ensureHostAuthKey(storeRoot, hostId)
  } else {
    const hostKey = readHostAuthKey(storeRoot, hostId)
    if (hostKey) {
      keyScope = 'host'
      key = hostKey
    } else {
      keyScope = 'store'
      key = ensureQueueHmacKey(storeRoot)
    }
  }
  const keyId = keyIdOf(key)
  const meta: {
    scheme: string
    keyScope: QueueAuthKeyScope
    hostId: string
    source: string
    keyId: string
    migratedFrom?: QueueAuthMigrationLink
  } = {
    scheme: QUEUE_AUTH_SCHEME,
    keyScope,
    hostId,
    source,
    keyId,
    ...(opts.migratedFrom ? { migratedFrom: opts.migratedFrom } : {}),
  }
  const mac = computeQueueMac(key, payload, meta)
  return {
    ...(payload as T),
    auth: {
      scheme: QUEUE_AUTH_SCHEME,
      keyScope,
      hostId,
      source,
      keyId,
      mac,
      ...(opts.migratedFrom ? { migratedFrom: opts.migratedFrom } : {}),
    },
  }
}

function macMatches(expectedHex: string, actualHex: string): boolean {
  const actualBuf = Buffer.from(actualHex, 'hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)
}

function isValidMigrationLink(value: unknown): value is QueueAuthMigrationLink {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  return (
    (obj.previousKeyId === null || (typeof obj.previousKeyId === 'string' && HEX16.test(obj.previousKeyId))) &&
    typeof obj.previousMac === 'string' &&
    HEX64.test(obj.previousMac) &&
    (obj.previousKeyScope === 'store' || obj.previousKeyScope === 'host') &&
    typeof obj.migratedAt === 'string' &&
    obj.migratedAt.trim() !== '' &&
    typeof obj.reason === 'string' &&
    obj.reason.trim() !== ''
  )
}

/**
 * Verify a queue record's HMAC authentication tag against the store/host key
 * (or an explicitly imported legacy key in `.legacy-keys/`).
 *
 * EVD-03: For records restored from another machine whose HMAC key is absent,
 * distinguishes unmodified cross-machine records (`unverifiable`) from
 * tampered records (`invalid`) using the restore origin manifest.
 */
export interface QueueAuthVerifyOptions {
  keyCache?: Map<string, Buffer | null>
  originCache?: Map<string, RestoreAuthOrigin | null>
}

function cachedAuthLookup<T>(cache: Map<string, T> | undefined, key: string, read: () => T): T {
  if (!cache) return read()
  if (!cache.has(key)) cache.set(key, read())
  return cache.get(key) as T
}

export function verifyQueueRecordAuth(
  storeRoot: string,
  record: Record<string, unknown>,
  options: QueueAuthVerifyOptions = {},
): QueueAuthVerification {
  const keyCache = options.keyCache
  const readHostKey = (targetRoot: string, targetHost: string): Buffer | null =>
    cachedAuthLookup(keyCache, `host:${targetRoot}:${targetHost}`, () => readHostAuthKey(targetRoot, targetHost))
  const readStoreKey = (targetRoot: string): Buffer | null =>
    cachedAuthLookup(keyCache, `store:${targetRoot}`, () => readQueueHmacKey(targetRoot))
  const rawAuth = record?.auth
  const recordSource =
    typeof record?.source === 'string' && record.source.trim() !== ''
      ? record.source.trim()
      : 'unknown'
  const recordHost =
    typeof record?.tool === 'string' && record.tool.trim() !== ''
      ? record.tool.trim()
      : 'unknown'

  if (rawAuth !== undefined) {
    if (!rawAuth || typeof rawAuth !== 'object' || Array.isArray(rawAuth)) {
      return { status: 'invalid', hostId: null, source: null, keyScope: null }
    }
    const auth = rawAuth as Record<string, unknown>
    const scheme = auth.scheme
    const keyScope = auth.keyScope
    const hostId = auth.hostId
    const source = auth.source
    const mac = auth.mac
    const keyId = typeof auth.keyId === 'string' ? auth.keyId : null
    const migratedFrom = auth.migratedFrom
    if (
      scheme !== QUEUE_AUTH_SCHEME ||
      (keyScope !== 'store' && keyScope !== 'host') ||
      typeof hostId !== 'string' ||
      !hostId.trim() ||
      typeof source !== 'string' ||
      !source.trim() ||
      typeof mac !== 'string' ||
      !HEX64.test(mac) ||
      (keyId !== null && !HEX16.test(keyId)) ||
      (migratedFrom !== undefined && !isValidMigrationLink(migratedFrom))
    ) {
      return { status: 'invalid', hostId: null, source: null, keyScope: null }
    }
    // Auth metadata must match the record's claimed source and host identity.
    if (source !== recordSource || hostId !== recordHost) {
      return { status: 'invalid', hostId, source, keyScope, keyId }
    }

    const hostKey = readHostKey(storeRoot, hostId)
    const storeKey = readStoreKey(storeRoot)
    const activeKey = keyScope === 'host' ? hostKey : storeKey

    // Resolve the exact verification key:
    // 1. Active key matching keyId (or legacy untagged record)
    // 2. Imported legacy key in `.legacy-keys/<keyId>.key`
    let verifyKey: Buffer | null = null
    if (keyId !== null) {
      if (activeKey && keyIdOf(activeKey) === keyId) {
        // If a dedicated per-host key is active for this host, a store-scoped
        // signature using the active store key cannot impersonate it.
        if (hostKey && keyScope !== 'host') {
          return { status: 'invalid', hostId, source, keyScope, keyId }
        }
        verifyKey = activeKey
      } else {
        const legacyKey = cachedAuthLookup(keyCache, `legacy:${storeRoot}:${keyId}`, () => readLegacyAuthKey(storeRoot, keyId))
        if (legacyKey) verifyKey = legacyKey
      }
    } else {
      if (hostKey && keyScope !== 'host') {
        return { status: 'invalid', hostId, source, keyScope, keyId }
      }
      verifyKey = activeKey
    }

    if (verifyKey) {
      const expected = computeQueueMac(verifyKey, payloadWithoutAuth(record), {
        scheme: QUEUE_AUTH_SCHEME,
        keyScope,
        hostId,
        source,
        ...(keyId !== null ? { keyId } : {}),
        ...(migratedFrom ? { migratedFrom: migratedFrom as QueueAuthMigrationLink } : {}),
      })
      if (!macMatches(expected, mac)) {
        return { status: 'invalid', hostId, source, keyScope, keyId }
      }
      return { status: 'verified', hostId, source, keyScope, keyId }
    }

    // No matching local key exists. Check if this record came from a verified
    // cross-machine restore whose origin keys were excluded from the backup.
    const origin = cachedAuthLookup(options.originCache, storeRoot, () => readRestoreAuthOrigin(storeRoot))
    if (origin) {
      const recId = typeof record.id === 'string' && record.id !== '' ? record.id : null
      const expectedOriginDigest = recId ? origin.restoredRecordDigests[recId] : undefined
      if (expectedOriginDigest !== undefined) {
        if (recordDigestForOrigin(record) !== expectedOriginDigest) {
          // Restored record was modified after restore -> tampered/invalid.
          return { status: 'invalid', hostId, source, keyScope, keyId }
        }
        return { status: 'unverifiable', hostId, source, keyScope, keyId }
      }
      if (keyId !== null && origin.foreignKeyIds.includes(keyId)) {
        return { status: 'unverifiable', hostId, source, keyScope, keyId }
      }
    }
    return { status: 'invalid', hostId, source, keyScope, keyId }
  }

  // No `auth` field on the record:
  // If this store has an active HMAC key (or a per-host key for this host) and
  // the row claims a privileged host/plugin source (`native-hook` or `plugin`),
  // treat it as unsigned. Stores with no HMAC keys remain legacy-compatible.
  const hasAuthKeys = readStoreKey(storeRoot) !== null || readHostKey(storeRoot, recordHost) !== null
  if (hasAuthKeys && (recordSource === 'native-hook' || recordSource === 'plugin')) {
    return { status: 'unsigned', hostId: recordHost, source: recordSource, keyScope: null }
  }
  return { status: 'legacy', hostId: recordHost, source: recordSource, keyScope: null }
}

export interface ResignQueueMigrationOptions {
  scope?: string
  ledgerFile?: string | null
  reason?: string
}

export interface ResignQueueMigrationResult {
  resigned: number
  skipped: number
  previousKeyIds: string[]
  newKeyIds: string[]
}

/**
 * EVD-03: Audited re-signing of historical queue records after a cross-machine
 * restore. Requires every signed record to verify against its original key
 * (imported via `importQueueAuthKeys`) BEFORE re-signing with the target
 * machine's active key, attaches `auth.migratedFrom` audit linkage, and records
 * a `queue:auth-resigned` event in the ledger.
 */
export function resignQueueAfterMigration(
  storeRoot: string,
  { scope = 'project', ledgerFile = null, reason = 'cross-machine-restore-migration' }: ResignQueueMigrationOptions = {},
): ResignQueueMigrationResult {
  const queueDir = path.join(storeRoot, 'queue')
  if (!fs.existsSync(queueDir)) {
    return { resigned: 0, skipped: 0, previousKeyIds: [], newKeyIds: [] }
  }
  const files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.jsonl')).sort()
  let resigned = 0
  let skipped = 0
  const previousKeyIds = new Set<string>()
  const newKeyIds = new Set<string>()
  const migratedAt = new Date().toISOString()

  const activeStoreKey = ensureQueueHmacKey(storeRoot)
  const activeStoreKeyId = keyIdOf(activeStoreKey)

  for (const name of files) {
    const filePath = path.join(queueDir, name)
    const rawLines = fs.readFileSync(filePath, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const updatedLines: string[] = []
    let fileChanged = false
    for (const line of rawLines) {
      const rec = JSON.parse(line) as Record<string, unknown>
      if (!rec.auth) {
        updatedLines.push(line)
        skipped += 1
        continue
      }
      const check = verifyQueueRecordAuth(storeRoot, rec)
      if (check.status !== 'verified') {
        throw new Error(
          `refusing to re-sign unverified queue record ${String(rec.id ?? 'unknown')} (status=${check.status}); import original key first`,
        )
      }
      const oldAuth = rec.auth as QueueAuthBlock
      const hostId = oldAuth.hostId
      const targetKey = oldAuth.keyScope === 'host' ? ensureHostAuthKey(storeRoot, hostId) : activeStoreKey
      const targetKeyId = oldAuth.keyScope === 'host' ? keyIdOf(targetKey) : activeStoreKeyId
      if (oldAuth.keyId === targetKeyId) {
        updatedLines.push(line)
        skipped += 1
        continue
      }
      const migratedFrom: QueueAuthMigrationLink = {
        previousKeyId: oldAuth.keyId ?? null,
        previousMac: oldAuth.mac,
        previousKeyScope: oldAuth.keyScope,
        migratedAt,
        reason,
      }
      const resignedRec = signQueueRecord(storeRoot, rec, {
        hostId,
        useHostKey: oldAuth.keyScope === 'host',
        migratedFrom,
      })
      if (oldAuth.keyId) previousKeyIds.add(oldAuth.keyId)
      if (resignedRec.auth.keyId) newKeyIds.add(resignedRec.auth.keyId)
      updatedLines.push(JSON.stringify(resignedRec))
      resigned += 1
      fileChanged = true
    }
    if (fileChanged) {
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
      try {
        fs.writeFileSync(tmp, `${updatedLines.join('\n')}\n`, { mode: 0o600 })
        fs.renameSync(tmp, filePath)
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
        throw err
      }
    }
  }

  const resolvedLedger = ledgerFile ?? path.join(storeRoot, 'ledger.jsonl')
  if (resigned > 0 && fs.existsSync(resolvedLedger)) {
    appendLedgerRecord(resolvedLedger, {
      ts: migratedAt,
      scope,
      event: 'queue:auth-resigned',
      resigned,
      skipped,
      previousKeyIds: [...previousKeyIds].sort(),
      newKeyIds: [...newKeyIds].sort(),
      reason,
    })
  }
  return {
    resigned,
    skipped,
    previousKeyIds: [...previousKeyIds].sort(),
    newKeyIds: [...newKeyIds].sort(),
  }
}
