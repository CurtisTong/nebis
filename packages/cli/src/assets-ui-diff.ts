/**
 * Version history and line-level diff helpers for the offline asset library page.
 */
import fs from 'node:fs'
import path from 'node:path'

import { memoryHash, showVersion, skillVersions } from './store.js'

/** Deterministic line-level LCS diff for version history (pure, zero deps). */
export function lineDiff(fromText: any, toText: any, maxLines: any = 200) {
  const a = String(fromText ?? '').split('\n')
  const b = String(toText ?? '').split('\n')
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1
  const midA = a.slice(pre, a.length - suf)
  const midB = b.slice(pre, b.length - suf)
  const ops: any[] = []
  for (let i = 0; i < pre; i += 1) ops.push({ type: 'equal', text: a[i], oldLine: i + 1, newLine: i + 1 })
  if (midA.length * midB.length > 4_000_000) {
    for (let i = 0; i < midA.length; i += 1) ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null })
    for (let j = 0; j < midB.length; j += 1) ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 })
  } else {
    const m = midA.length
    const n = midB.length
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'equal', text: midA[i], oldLine: pre + i + 1, newLine: pre + j + 1 })
        i += 1
        j += 1
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null })
        i += 1
      } else {
        ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 })
        j += 1
      }
    }
    while (i < m) { ops.push({ type: 'del', text: midA[i], oldLine: pre + i + 1, newLine: null }); i += 1 }
    while (j < n) { ops.push({ type: 'add', text: midB[j], oldLine: null, newLine: pre + j + 1 }); j += 1 }
  }
  for (let k = 0; k < suf; k += 1) {
    const oldIndex = a.length - suf + k
    const newIndex = b.length - suf + k
    ops.push({ type: 'equal', text: a[oldIndex], oldLine: oldIndex + 1, newLine: newIndex + 1 })
  }
  return {
    added: ops.filter((op: any) => op.type === 'add').length,
    removed: ops.filter((op: any) => op.type === 'del').length,
    truncated: ops.length > maxLines,
    lines: ops.slice(0, maxLines),
  }
}

export function safeEvidence(list: any) {
  if (!Array.isArray(list)) return []
  return list
    .filter((item: any) => item && typeof item === 'object')
    .slice(0, 10)
    .map((item: any) => ({
      session: typeof item.session === 'string' ? item.session : '',
      signal: typeof item.signal === 'string' ? item.signal : '',
      step: typeof item.step === 'number' ? item.step : null,
    }))
}

export function normalizeBeforeAfter(raw: any) {
  if (!raw || typeof raw !== 'object') return null
  const before = typeof raw.before === 'string' ? raw.before.trim() : ''
  const after = typeof raw.after === 'string' ? raw.after.trim() : ''
  if (!before && !after) return null
  return { before, after }
}

/** Parse the manual-add tag field. Also inlined into the standalone page. */
export function parseTagInputValue(raw: any) {
  const seen = new Set()
  return String(raw || '')
    .split(/[,，]/)
    .map((tag: any) => tag.trim().toLowerCase())
    .filter((tag: any) => {
      if (!tag || seen.has(tag)) return false
      seen.add(tag)
      return true
    })
}

/** A `validUntil` day is inclusive, and the kernel compares days in UTC. */
export function isExpiredOn(validUntil: any, today: any = new Date().toISOString().slice(0, 10)) {
  const match = typeof validUntil === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(validUntil) : null
  return Boolean(match && match[1] < today)
}

/** Attach adjacent-version line diffs (oldest → newest order). */
export function versionsWithDiffs(items: any) {
  return items.map((item: any, index: any) => ({
    ...item,
    diffFromPrevious: index === 0 ? null : {
      fromVersionId: items[index - 1].versionId,
      toVersionId: item.versionId,
      ...lineDiff(items[index - 1].text, item.text),
    },
  }))
}

export function skillVersionHistory(scope: any, name: any, currentSkill: any, mergedProposals: any, currentProposal: any, opts: any) {
  const currentHash = currentSkill.hash.slice(0, 12)
  const entries: any[] = []
  const seen = new Set()
  for (const { hash, file } of skillVersions(scope, name, opts)) {
    if (seen.has(hash)) continue
    if (!isLocalVersionFile(file)) continue
    const stored = showVersion(scope, name, hash, opts)
    if (!stored || !stored.restorable) continue
    seen.add(hash)
    entries.push({ hash, text: stored.text, file: stored.file })
  }
  if (!seen.has(currentHash)) entries.push({ hash: currentHash, text: currentSkill.text, file: currentSkill.file })
  const proposals = mergedProposals.filter((proposal: any) => proposal?.scope === 'skill' && proposal.target === name)
  const versions = entries.map((entry: any) => {
    const matching = proposals.filter((proposal: any) => proposal.afterHash === entry.hash)
      .sort((a: any, b: any) => String(b.appliedAt ?? b.ts ?? '').localeCompare(String(a.appliedAt ?? a.ts ?? '')))
    const proposal = matching[0] ?? (entry.hash === currentHash ? currentProposal : null)
    const evidence = safeEvidence(proposal?.evidence)
    const tier = proposal?.replay
      ? 'T3'
      : proposal?.beforeAfter?.before && proposal?.beforeAfter?.after
        ? 'T2' : evidence.length > 0 ? 'T1' : 'T0'
    const mtime = entry.file && fs.existsSync(entry.file) ? fs.statSync(entry.file).mtime.toISOString() : null
    return {
      versionId: `skill:${name}@${entry.hash}`,
      hash: entry.hash,
      at: proposal?.appliedAt ?? proposal?.ts ?? mtime,
      current: entry.hash === currentHash,
      text: entry.text,
      source: 'skill',
      proposalId: proposal?.id ?? null,
      tier,
      evidenceCount: evidence.length,
      beforeAfter: normalizeBeforeAfter(proposal?.beforeAfter),
      replay: proposal?.replay
        ? {
            runId: proposal.replay.runId ?? null,
            verdict: proposal.replay.verdict ?? null,
            passed: typeof proposal.replay.passed === 'boolean'
              ? proposal.replay.passed
              : proposal.replay.verdict === 'improved',
          }
        : null,
    }
  }).sort((a: any, b: any) =>
    Number(a.current) - Number(b.current) || String(a.at ?? '').localeCompare(String(b.at ?? '')) || a.hash.localeCompare(b.hash))
  return versionsWithDiffs(versions)
}

function isRedirectedDirectory(dir: any) {
  try {
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return true
    // A directory junction can be reported as a plain directory on Windows;
    // resolving its parent distinguishes that redirect from a normal child.
    return fs.realpathSync(dir) !== path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir))
  } catch {
    return true
  }
}

function isLocalVersionFile(file: any) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    for (const dir of [path.dirname(file), path.dirname(path.dirname(file))]) {
      if (isRedirectedDirectory(dir)) return false
    }
    return true
  } catch {
    return false
  }
}

export function memoryVersionHistory(entry: any, rawMemory: any) {
  const chain: any[] = []
  const seen = new Set()
  const byId = new Map(rawMemory.filter((row: any) => row && typeof row.id === 'string').map((row: any) => [row.id, row]))
  let current = entry
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    chain.unshift(current)
    let previous = null
    if (Array.isArray(current.sourceIds)) {
      for (const row of rawMemory) {
        if (!row || typeof row.id !== 'string') continue
        if (current.sourceIds.includes(`memory:${row.id}@${memoryHash(row)}`)) {
          previous = row
          break
        }
      }
    }
    if (!previous && typeof current.supersedes === 'string') {
      previous = byId.get(current.supersedes) ?? rawMemory.find((row: any) => row?.id === current.supersedes) ?? null
    }
    current = previous
  }
  const versions = chain.map((row: any) => {
    const hash = memoryHash(row)
    const evidence = safeEvidence(row.evidence)
    return {
      versionId: `memory:${row.id}@${hash}`,
      hash: hash.slice(0, 12),
      at: typeof row.ts === 'string' ? row.ts : null,
      current: row === entry,
      text: typeof row.claim === 'string' ? row.claim : '',
      source: 'memory',
      proposalId: row.proposal ?? null,
      tier: evidence.length > 0 ? 'T1' : 'T0',
      evidenceCount: evidence.length,
      beforeAfter: normalizeBeforeAfter(row.beforeAfter),
      replay: null,
    }
  })
  return versionsWithDiffs(versions)
}

/** Build a read-only asset-centric payload from a local nebis store. */
