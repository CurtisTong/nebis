/**
 * Minimal deterministic ZIP writer using only Node built-ins.
 *
 * `nebis export --pack workbuddy` ships uploadable skill archives without
 * adding a runtime dependency. Entries are relative POSIX file paths; absolute
 * paths, `..` segments, backslashes and symlink-like names are refused at this
 * boundary. Timestamps are fixed so re-running the same inputs produces the
 * same bytes.
 */

import { deflateRawSync } from 'node:zlib'

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const EOCD = 0x06054b50
const UTF8_FLAG = 0x0800
// 1980-01-01 00:00:00 is the earliest DOS timestamp, and constant.
const DOS_TIME = 0
const DOS_DATE = (0 << 9) | (1 << 5) | 1

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}

export interface ZipEntryInput {
  name: string
  data?: Buffer | Uint8Array | string | null
}

interface PreparedZipEntry {
  nameBytes: Buffer
  data: Buffer
  crc: number
  method: 0 | 8
  payload: Buffer
  offset: number
}

export function crc32(buffer: Uint8Array | Buffer): number {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function assertEntryName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) {
    throw new Error(`invalid zip entry name: ${JSON.stringify(name)}`)
  }
  if (name.includes('\0') || name.includes('\r') || name.includes('\n') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`zip entry name must be a relative POSIX path: ${JSON.stringify(name)}`)
  }
  const segments = name.split('/')
  if (segments.some((segment: string) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`zip entry name must not contain empty, . or .. segments: ${JSON.stringify(name)}`)
  }
  return name
}

/** Build a deterministic ZIP archive from `[{ name, data }]`. */
export function createZip(entries: readonly ZipEntryInput[]): Buffer {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('createZip requires at least one entry')
  }
  const seen = new Set<string>()
  const prepared: PreparedZipEntry[] = entries.map((entry: ZipEntryInput) => {
    const name = assertEntryName(entry?.name)
    if (seen.has(name)) throw new Error(`duplicate zip entry: ${name}`)
    seen.add(name)
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data instanceof Uint8Array
        ? Buffer.from(entry.data)
        : Buffer.from(String(entry.data ?? ''), 'utf8')
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const deflated = deflateRawSync(data, { level: 9 })
    const compress = deflated.length < data.length
    return {
      nameBytes,
      data,
      crc,
      method: compress ? 8 : 0,
      payload: compress ? deflated : data,
      offset: 0,
    }
  })

  let offset = 0
  for (const entry of prepared) {
    entry.offset = offset
    offset += 30 + entry.nameBytes.length + entry.payload.length
  }
  const centralSize = prepared.reduce((sum: number, entry: PreparedZipEntry) => sum + 46 + entry.nameBytes.length, 0)
  const total = offset + centralSize + 22
  const output = Buffer.alloc(total)
  let at = 0

  for (const entry of prepared) {
    output.writeUInt32LE(LOCAL_HEADER, at); at += 4
    output.writeUInt16LE(20, at); at += 2
    output.writeUInt16LE(UTF8_FLAG, at); at += 2
    output.writeUInt16LE(entry.method, at); at += 2
    output.writeUInt16LE(DOS_TIME, at); at += 2
    output.writeUInt16LE(DOS_DATE, at); at += 2
    output.writeUInt32LE(entry.crc, at); at += 4
    output.writeUInt32LE(entry.payload.length, at); at += 4
    output.writeUInt32LE(entry.data.length, at); at += 4
    output.writeUInt16LE(entry.nameBytes.length, at); at += 2
    output.writeUInt16LE(0, at); at += 2
    entry.nameBytes.copy(output, at); at += entry.nameBytes.length
    entry.payload.copy(output, at); at += entry.payload.length
  }

  const centralStart = at
  for (const entry of prepared) {
    output.writeUInt32LE(CENTRAL_HEADER, at); at += 4
    output.writeUInt16LE(20, at); at += 2
    output.writeUInt16LE(20, at); at += 2
    output.writeUInt16LE(UTF8_FLAG, at); at += 2
    output.writeUInt16LE(entry.method, at); at += 2
    output.writeUInt16LE(DOS_TIME, at); at += 2
    output.writeUInt16LE(DOS_DATE, at); at += 2
    output.writeUInt32LE(entry.crc, at); at += 4
    output.writeUInt32LE(entry.payload.length, at); at += 4
    output.writeUInt32LE(entry.data.length, at); at += 4
    output.writeUInt16LE(entry.nameBytes.length, at); at += 2
    output.writeUInt16LE(0, at); at += 2
    output.writeUInt16LE(0, at); at += 2
    output.writeUInt16LE(0, at); at += 2
    output.writeUInt16LE(0, at); at += 2
    output.writeUInt32LE(0o100644 << 16 >>> 0, at); at += 4
    output.writeUInt32LE(entry.offset, at); at += 4
    entry.nameBytes.copy(output, at); at += entry.nameBytes.length
  }

  output.writeUInt32LE(EOCD, at); at += 4
  output.writeUInt16LE(0, at); at += 2
  output.writeUInt16LE(0, at); at += 2
  output.writeUInt16LE(prepared.length, at); at += 2
  output.writeUInt16LE(prepared.length, at); at += 2
  output.writeUInt32LE(centralSize, at); at += 4
  output.writeUInt32LE(centralStart, at); at += 4
  output.writeUInt16LE(0, at)
  return output
}
