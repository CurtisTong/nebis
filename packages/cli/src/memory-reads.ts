/**
 * Infer which memory entries were read through the generated `nebis-memory`
 * skill. Hosts record skill reads, not per-memory reads; the ledger's
 * `memory-export` rows map a rendered skill version back to the memory ids it
 * carried. Shared by `audit` and `stale` so both agree on "has this claim been
 * used" instead of treating every automatic read as no usage.
 */
import { layout } from './store.js'
import { readJsonl } from './util.js'
import { MEMORY_SKILL } from './export-primitives.js'
import { isFixture } from './lifecycle.js'
import type { LedgerRecordInput } from './ledger.js'
import type { UsageRecord } from './store-memory.js'

export interface MemoryReadTimes {
  /** Latest read timestamp per memory id, inferred from `nebis-memory` reads. */
  byId: Map<string, number>
  /** Latest read of an unknown/legacy `nebis-memory` version, if any. */
  unknownAt: number
}

export function memoryReadTimes(
  scope: string,
  cwd: string,
  usage: readonly UsageRecord[],
  { now = Infinity }: { now?: number } = {},
): MemoryReadTimes {
  const reads = new Map<string, number>()
  let unknownAt = -Infinity
  for (const row of usage) {
    if (row?.kind !== 'skill' || row.name !== MEMORY_SKILL) continue
    if (row.scope !== undefined && row.scope !== scope) continue
    if (isFixture(row)) continue
    const version = typeof row.version === 'string' ? row.version : ''
    const at = Date.parse(row.ts)
    if (!Number.isFinite(at) || at > now) continue
    // A read row from an older exporter has no version. It cannot be mapped to
    // a specific exported body, so it stays "unknown" rather than proving any
    // particular memory was read.
    if (!version) { unknownAt = Math.max(unknownAt, at); continue }
    reads.set(version, Math.max(reads.get(version) ?? -Infinity, at))
  }
  const versions = new Map<string, string[]>()
  if (reads.size) {
    try {
      for (const row of readJsonl<LedgerRecordInput>(layout(scope, { cwd }).ledger)) {
        if (row?.event === 'skill:write' && row.skill === MEMORY_SKILL && row.reason === 'memory-export' &&
            typeof row.after === 'string' && reads.has(row.after) && Array.isArray(row.memoryIds) &&
            row.memoryIds.every((id) => typeof id === 'string')) versions.set(row.after, row.memoryIds as string[])
      }
    } catch { /* 无法核实旧版成员时，不据此标记已读或自动退役。 */ }
  }
  const byId = new Map<string, number>()
  for (const [version, at] of reads) {
    const ids = versions.get(version)
    if (!ids) unknownAt = Math.max(unknownAt, at)
    else for (const id of ids) byId.set(id, Math.max(byId.get(id) ?? -Infinity, at))
  }
  return { byId, unknownAt }
}

export function memoryReadHistory(scope: string, cwd: string, usage: readonly UsageRecord[], { now }: { now?: number } = {}) {
  const times = memoryReadTimes(scope, cwd, usage, { now })
  return (id: string, applied: number | null): { via: boolean; unknown: boolean } => {
    const at = times.byId.get(id)
    return {
      via: at !== undefined && (applied === null || at >= applied),
      unknown: times.unknownAt > -Infinity && (applied === null || times.unknownAt >= applied),
    }
  }
}
