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

export const QUEUE_AUTH_SCHEME = 'hmac-sha256/v1'
export const QUEUE_KEY_FILE = '.queue-hmac.key'
export const HOST_KEYS_DIR = '.host-keys'

const SAFE_HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const HEX64 = /^[a-f0-9]{64}$/

export type QueueAuthKeyScope = 'store' | 'host'

export type QueueAuthStatus = 'verified' | 'invalid' | 'unsigned' | 'legacy'

export interface QueueAuthBlock {
  scheme: typeof QUEUE_AUTH_SCHEME
  keyScope: QueueAuthKeyScope
  hostId: string
  source: string
  mac: string
}

export interface QueueAuthVerification {
  status: QueueAuthStatus
  hostId: string | null
  source: string | null
  keyScope: QueueAuthKeyScope | null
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
  meta: { scheme: string; keyScope: QueueAuthKeyScope; hostId: string; source: string },
): string {
  return crypto
    .createHmac('sha256', key)
    .update(canonicalJson({ ...payload, _authMeta: meta }))
    .digest('hex')
}

export interface SignQueueRecordOptions {
  hostId?: string
  useHostKey?: boolean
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
  const meta = { scheme: QUEUE_AUTH_SCHEME, keyScope, hostId, source }
  const mac = computeQueueMac(key, payload, meta)
  return {
    ...(payload as T),
    auth: {
      scheme: QUEUE_AUTH_SCHEME,
      keyScope,
      hostId,
      source,
      mac,
    },
  }
}

/**
 * Verify a queue record's HMAC authentication tag against the store/host key.
 */
export function verifyQueueRecordAuth(
  storeRoot: string,
  record: Record<string, unknown>,
): QueueAuthVerification {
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
    if (
      scheme !== QUEUE_AUTH_SCHEME ||
      (keyScope !== 'store' && keyScope !== 'host') ||
      typeof hostId !== 'string' ||
      !hostId.trim() ||
      typeof source !== 'string' ||
      !source.trim() ||
      typeof mac !== 'string' ||
      !HEX64.test(mac)
    ) {
      return { status: 'invalid', hostId: null, source: null, keyScope: null }
    }
    // Auth metadata must match the record's claimed source and host identity.
    if (source !== recordSource || hostId !== recordHost) {
      return { status: 'invalid', hostId, source, keyScope }
    }
    // If a dedicated per-host key is provisioned for this host, a store-scoped
    // signature cannot impersonate it.
    const hostKey = readHostAuthKey(storeRoot, hostId)
    if (hostKey && keyScope !== 'host') {
      return { status: 'invalid', hostId, source, keyScope }
    }
    const key = keyScope === 'host' ? hostKey : readQueueHmacKey(storeRoot)
    if (!key) {
      return { status: 'invalid', hostId, source, keyScope }
    }
    const expected = computeQueueMac(key, payloadWithoutAuth(record), {
      scheme: QUEUE_AUTH_SCHEME,
      keyScope,
      hostId,
      source,
    })
    const actualBuf = Buffer.from(mac, 'hex')
    const expectedBuf = Buffer.from(expected, 'hex')
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      return { status: 'invalid', hostId, source, keyScope }
    }
    return { status: 'verified', hostId, source, keyScope }
  }

  // No `auth` field on the record:
  // If this store has an active HMAC key (or a per-host key for this host) and
  // the row claims a privileged host/plugin source (`native-hook` or `plugin`),
  // treat it as unsigned. Stores with no HMAC keys remain legacy-compatible.
  const hasAuthKeys = readQueueHmacKey(storeRoot) !== null || readHostAuthKey(storeRoot, recordHost) !== null
  if (hasAuthKeys && (recordSource === 'native-hook' || recordSource === 'plugin')) {
    return { status: 'unsigned', hostId: recordHost, source: recordSource, keyScope: null }
  }
  return { status: 'legacy', hostId: recordHost, source: recordSource, keyScope: null }
}
