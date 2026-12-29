import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type {
  EvidenceRef,
  SkillMeta,
  StoreData,
  StoreMemoryRecord,
  StoreProblem,
  StoreSkillRecord,
} from './types.js'

interface MergedSkillProposal {
  id?: string
  scope?: string
  target: string
  afterHash: string
  appliedAt?: string
  ts?: string
  evidence?: unknown[]
  beforeAfter?: { before?: unknown; after?: unknown }
  replay?: { passed?: boolean; runId?: string }
  patch?: { after?: string }
  [key: string]: unknown
}

function errDetail(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * Reading a nebis store from the outside.
 *
 * This package deliberately imports nothing from the kernel. What it reads is
 * the documented on-disk format — `.nebis/skills/<name>/SKILL.md` and
 * `.nebis/memory.jsonl` — because that format is the contract between a store
 * and everything else, and a registry that depends on kernel internals would
 * break whenever the kernel is refactored for reasons that do not concern it.
 *
 * It also means a registry can read a store written by an older kernel, which is
 * exactly what happens when a team upgrades machine by machine.
 */

export class RegistryError extends Error {
  code?: number
}

/** Same limits the kernel applies: a team cannot publish what a store refuses. */
export const MAX_SKILL_BYTES = 256 * 1024
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const CONFLICT_OPEN = /^<{7}(\s|$)/
const CONFLICT_CLOSE = /^>{7}(\s|$)/

export function skillHash(text: string): string {
  return sha256(String(text))
}

/**
 * Whole-directory skill package digest (same canonical encoding as the CLI's
 * skill-package.mjs): sha256 over sorted `sha256(file)  relative/path` lines
 * prefixed with the scheme version. Registry copies the published directory as
 * it stands, so extra files added after publish break verification too.
 */
export function packageDigestFromFiles(files: Array<{ path: string; data: Buffer | string }> = []): string {
  const entries = files
    .map((file) => ({
      path: String(file.path).replace(/\\/g, '/'),
      sha256: createHash('sha256').update(file.data).digest('hex'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const text = entries.map((entry) => `${entry.sha256}  ${entry.path}\n`).join('')
  return `sha256:${sha256(`nebis-skill-package/v1\n${text}`)}`
}

export function computeDirPackageDigest(root: string) {
  const files: Array<{ path: string; data: Buffer }> = []
  const issues: string[] = []
  const walk = (dir: string, rel: string): void => {
    let names: string[]
    try {
      names = fs.readdirSync(dir).sort()
    } catch {
      issues.push(`unreadable:${rel || '.'}`)
      return
    }
    for (const name of names) {
      const full = path.join(dir, name)
      const relName = rel ? `${rel}/${name}` : name
      let stat
      try {
        stat = fs.lstatSync(full)
      } catch {
        issues.push(`unreadable:${relName}`)
        continue
      }
      if (stat.isSymbolicLink()) {
        issues.push(`symlink:${relName}`)
        continue
      }
      if (stat.isDirectory()) walk(full, relName)
      else if (stat.isFile()) files.push({ path: relName, data: fs.readFileSync(full) })
      else issues.push(`unsupported:${relName}`)
    }
  }
  walk(root, '')
  if (issues.length > 0) return { ok: false, digest: null, issues }
  return { ok: true, digest: packageDigestFromFiles(files), issues: [] }
}

// 拒绝无效字节，避免解码替换字符让两份不同的正文得到同一摘要。
export function readSkillText(file: string): string {
  const bytes = fs.readFileSync(file)
  if (!isUtf8(bytes)) throw new RegistryError('invalid UTF-8')
  return bytes.toString('utf8')
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Resolve `--from` to the store directory, or explain why it is not one. */
export function storeRoot(value: string, { cwd = process.cwd() }: { cwd?: string } = {}): string | null {
  const given = path.resolve(cwd, value)
  const candidates = [given, path.join(given, '.nebis')]
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'skills')) || fs.existsSync(path.join(candidate, 'memory.jsonl'))) {
      return candidate
    }
  }
  return null
}

/** The frontmatter fields this package reads, with no parser to maintain. */
export function frontmatter(text: unknown): Record<string, string> | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(String(text ?? ''))
  if (!match) return null
  const fields: Record<string, string> = {}
  for (const line of match[1].split('\n')) {
    const field = /^([A-Za-z][A-Za-z0-9_-]*):\s*(\S.*?)\s*$/.exec(line)
    if (field) fields[field[1]] = field[2]
  }
  return fields
}

/** A merge marker outside a fenced block. Fences are the one place it is fine. */
export function hasMergeConflict(text: unknown): boolean {
  let fenced = false
  let open = false
  for (const line of String(text ?? '').split('\n')) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (!open && CONFLICT_OPEN.test(line)) {
      open = true
      continue
    }
    if (open && CONFLICT_CLOSE.test(line)) return true
  }
  return false
}

/**
 * Why a skill body cannot be published, or null.
 *
 * The same checks the kernel applies on read, repeated here rather than assumed:
 * a store is written by a kernel this package does not control, and publishing a
 * body a host would refuse moves the failure to every machine at once.
 */
export function unusable(text: unknown, name: string): string | null {
  const bytes = Buffer.byteLength(String(text ?? ''), 'utf8')
  if (bytes > MAX_SKILL_BYTES) return `${bytes} bytes exceeds the ${MAX_SKILL_BYTES}-byte limit`
  if (!SKILL_NAME.test(name)) return `"${name}" is not a valid skill name`
  const fields = frontmatter(text)
  if (fields === null) return 'no frontmatter block'
  if (!fields.name) return 'frontmatter has no name'
  if (!fields.description) return 'frontmatter has no description'
  if (fields.name !== name) return `frontmatter names "${fields.name}" but the directory is "${name}"`
  if (hasMergeConflict(text)) return 'a git merge conflict is left in the body'
  return null
}

/** The day a claim stops applying, if it says. */
function untilOf(entry: Record<string, unknown> | null | undefined): string | null {
  const value = typeof entry?.validUntil === 'string' ? entry.validUntil : null
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

function fromOf(entry: Record<string, unknown> | null | undefined): string | null {
  const value = typeof entry?.validFrom === 'string' ? entry.validFrom : null
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

function evidenceKeysOf(evidence: unknown): string[] {
  if (!Array.isArray(evidence)) return []
  const keys = new Set<string>()
  for (const item of evidence) {
    if (!item || typeof item !== 'object') continue
    const rec = item as EvidenceRef
    if (typeof rec.session !== 'string') continue
    keys.add(JSON.stringify([rec.session, rec.step ?? null, rec.signal ?? null]))
  }
  return [...keys]
}

function readMergedProposals(root: string, problems: StoreProblem[] = []): MergedSkillProposal[] {
  const dir = path.join(root, 'proposals', 'merged')
  let stat: fs.Stats | undefined
  try {
    stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  } catch (err: unknown) {
    problems.push({ kind: 'unreadable-proposals', name: 'proposals/merged', detail: errDetail(err) })
    return []
  }
  if (!stat) return []
  if (!stat.isDirectory()) {
    // A symlinked or non-directory proposal history is unreadable metadata, not
    // "no proposals": report it instead of silently marking skills healthy.
    problems.push({ kind: 'unreadable-proposals', name: 'proposals/merged', detail: 'not a directory' })
    return []
  }
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (err: unknown) {
    problems.push({ kind: 'unreadable-proposals', name: 'proposals/merged', detail: errDetail(err) })
    return []
  }
  const proposals: MergedSkillProposal[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = path.join(dir, name)
    try {
      if (!fs.lstatSync(file).isFile()) continue
      const proposal = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<MergedSkillProposal> | null
      if (proposal?.scope !== 'skill' || typeof proposal.target !== 'string') continue
      const after = typeof proposal.patch?.after === 'string' ? sha256(proposal.patch.after).slice(0, 12) : null
      const afterHash = typeof proposal.afterHash === 'string' && /^[a-f0-9]{12}$/.test(proposal.afterHash)
        ? proposal.afterHash : after
      if (!afterHash) continue
      proposals.push({ ...proposal, target: proposal.target, afterHash })
    } catch (err: unknown) {
      // SPEC-11 §3.1: unreadable metadata is reported and decays to `unknown`,
      // never silently treated as "no proposal" (which would look healthy).
      problems.push({ kind: 'unreadable-proposal', name, detail: errDetail(err) })
    }
  }
  return proposals.sort((a, b) =>
    String(b.appliedAt ?? b.ts ?? '').localeCompare(String(a.appliedAt ?? a.ts ?? '')) ||
    String(b.id ?? '').localeCompare(String(a.id ?? '')))
}

function replayVerdict(root: string, proposal: MergedSkillProposal): { passed: boolean; verdict: string | null } | null {
  if (proposal?.replay?.passed === true) return { passed: true, verdict: 'improved' }
  const runId = proposal?.replay?.runId
  if (typeof runId !== 'string' || !/^r-[a-z0-9][a-z0-9-]{0,63}$/.test(runId)) return null
  const file = path.join(root, 'replay', 'runs', `${runId}.json`)
  try {
    if (!fs.lstatSync(file).isFile()) return null
    const run = JSON.parse(fs.readFileSync(file, 'utf8')) as { verdict?: string; passed?: boolean } | null
    const verdict = typeof run?.verdict === 'string' && ['improved', 'tie', 'regressed'].includes(run.verdict) ? run.verdict : null
    return { passed: run?.passed === true || verdict === 'improved', verdict }
  } catch {
    return null
  }
}

function skillMeta(root: string, skill: StoreSkillRecord, proposals: MergedSkillProposal[], metadataUnreadable = false): SkillMeta {
  const match = proposals.find((proposal) => proposal.target === skill.name && proposal.afterHash === skill.hash.slice(0, 12))
  if (!match) {
    return {
      proposalId: null,
      appliedAt: null,
      evidenceCount: 0,
      evidenceKeys: [],
      verificationTier: 'T0',
      decayStatus: metadataUnreadable ? 'unknown' : 'warning',
    }
  }
  const evidenceKeys = evidenceKeysOf(match.evidence)
  const evidenceCount = evidenceKeys.length
  const replay = replayVerdict(root, match)
  const hasBeforeAfter = Boolean(match.beforeAfter?.before && match.beforeAfter?.after)
  const verificationTier = replay && (replay.passed || replay.verdict === 'improved')
    ? 'T3' : hasBeforeAfter ? 'T2' : evidenceCount > 0 ? 'T1' : 'T0'
  const decayStatus = replay?.verdict === 'regressed'
    ? 'post-read-failing' : verificationTier === 'T0' || evidenceCount === 0 ? 'warning' : 'healthy'
  return {
    proposalId: match.id ?? null,
    appliedAt: match.appliedAt ?? match.ts ?? null,
    evidenceCount,
    evidenceKeys,
    verificationTier,
    decayStatus: metadataUnreadable ? 'unknown' : decayStatus,
  }
}

/** True when `target` (already a realpath) stays inside the store root. */
function within(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`)
}

/**
 * Read one store.
 *
 * `memory` is read for the claim report only: a team source publishes skills,
 * and a memory claim is project context whose project is part of what it means.
 * The report is how a registry decides what to promote, not something it copies.
 */
export function readStore(root: string, { today = new Date().toISOString().slice(0, 10) }: { today?: string } = {}): StoreData {
  const skills = new Map<string, StoreSkillRecord>()
  const problems: StoreProblem[] = []
  let rootReal: string
  try {
    rootReal = fs.realpathSync(root)
  } catch {
    rootReal = path.resolve(root)
  }
  const proposals = readMergedProposals(root, problems)
  const metadataUnreadable = problems.some((problem) =>
    problem.kind === 'unreadable-proposal' || problem.kind === 'unreadable-proposals')
  const skillsDir = path.join(root, 'skills')
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const file = path.join(skillsDir, entry.name, 'SKILL.md')
      let text: string
      try {
        // SPEC-11 §3.1: reject a skill directory or body that resolves outside
        // the store, whether via a directory symlink or a SKILL.md symlink.
        const realDir = fs.realpathSync(path.join(skillsDir, entry.name))
        const realFile = fs.realpathSync(file)
        if (!within(rootReal, realDir) || !within(rootReal, realFile)) {
          problems.push({ kind: 'unreadable-skill', name: entry.name, detail: 'symbolic link escapes store' })
          continue
        }
        const fileStat = fs.lstatSync(file)
        if (!fileStat.isFile()) {
          problems.push({ kind: 'unreadable-skill', name: entry.name, detail: 'not a regular file' })
          continue
        }
        text = readSkillText(file)
      } catch (err: unknown) {
        problems.push({ kind: 'unreadable-skill', name: entry.name, detail: errDetail(err) })
        continue
      }
      const problem = unusable(text, entry.name)
      if (problem) {
        problems.push({ kind: 'unusable-skill', name: entry.name, detail: problem })
        continue
      }
      const skill: StoreSkillRecord = { name: entry.name, text, hash: sha256(text) }
      skill.meta = skillMeta(root, skill, proposals, metadataUnreadable)
      skills.set(entry.name, skill)
    }
  }

  const memory: StoreMemoryRecord[] = []
  const memoryAll: StoreMemoryRecord[] = []
  const memoryFile = path.join(root, 'memory.jsonl')
  let memoryStat: fs.Stats | undefined
  try {
    memoryStat = fs.lstatSync(memoryFile, { throwIfNoEntry: false })
  } catch (err: unknown) {
    problems.push({ kind: 'unreadable-memory', name: 'memory.jsonl', detail: errDetail(err) })
  }
  if (memoryStat) {
    let lines: string[]
    try {
      // SPEC-11 §3.1: memory is read here too. A symlinked memory file must
      // not pull unrelated local files into the registry reports.
      if (!memoryStat.isFile() || !within(rootReal, fs.realpathSync(memoryFile))) {
        problems.push({
          kind: 'unreadable-memory',
          name: 'memory.jsonl',
          detail: !memoryStat.isFile() ? 'not a regular file (symbolic link?)' : 'symbolic link escapes store',
        })
        lines = []
      } else {
        lines = fs.readFileSync(memoryFile, 'utf8').split('\n')
      }
    } catch (err: unknown) {
      problems.push({ kind: 'unreadable-memory', name: 'memory.jsonl', detail: errDetail(err) })
      lines = []
    }
    for (const line of lines) {
      if (!line.trim()) continue
      let rawEntry: unknown
      try {
        rawEntry = JSON.parse(line)
      } catch {
        // A torn tail is normal in a live store; anything else is reported.
        problems.push({ kind: 'unreadable-memory-row', name: 'memory.jsonl', detail: 'invalid JSON' })
        continue
      }
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
      const entry = rawEntry as Record<string, unknown>
      if (entry.status !== 'merged') continue
      const claim = typeof entry.claim === 'string' ? entry.claim.trim() : ''
      if (!claim) continue
      const from = fromOf(entry)
      const until = untilOf(entry)
      const lifecycle: 'active' | 'expired' | 'scheduled' =
        until && until < today ? 'expired' : from && from > today ? 'scheduled' : 'active'
      const record: StoreMemoryRecord = {
        id: typeof entry.id === 'string' ? entry.id : null,
        claim,
        kind: typeof entry.kind === 'string' ? entry.kind : 'fact',
        evidence: Array.isArray(entry.evidence) ? (entry.evidence as EvidenceRef[]) : [],
        ...(Array.isArray(entry.tags) ? { tags: entry.tags as string[] } : {}),
        ...(typeof entry.when === 'string' ? { when: entry.when } : {}),
        ...(typeof entry.notWhen === 'string' ? { notWhen: entry.notWhen } : {}),
        ...(typeof entry.validFrom === 'string' ? { validFrom: entry.validFrom } : {}),
        ...(typeof entry.validUntil === 'string' ? { validUntil: entry.validUntil } : {}),
        ...(typeof entry.ts === 'string' ? { ts: entry.ts } : {}),
      }
      memoryAll.push({ ...record, lifecycle })
      // Only what still applies is evidence for a wider rule, which is the same
      // judgement `promote` makes inside the kernel.
      if (lifecycle !== 'active') continue
      memory.push({ id: record.id, claim, kind: record.kind, evidence: record.evidence,
        ...(record.tags ? { tags: record.tags } : {}), ...(record.when ? { when: record.when } : {}),
        ...(record.notWhen ? { notWhen: record.notWhen } : {}), ...(record.validUntil ? { validUntil: record.validUntil } : {}) })
    }
  }

  return { root, skills, memory, memoryAll, problems }
}
