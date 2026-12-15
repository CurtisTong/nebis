import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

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

export class RegistryError extends Error {}

/** Same limits the kernel applies: a team cannot publish what a store refuses. */
export const MAX_SKILL_BYTES = 256 * 1024
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const CONFLICT_OPEN = /^<{7}(\s|$)/
const CONFLICT_CLOSE = /^>{7}(\s|$)/

export function skillHash(text) {
  return sha256(String(text))
}

// 拒绝无效字节，避免解码替换字符让两份不同的正文得到同一摘要。
export function readSkillText(file) {
  const bytes = fs.readFileSync(file)
  if (!isUtf8(bytes)) throw new RegistryError('invalid UTF-8')
  return bytes.toString('utf8')
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** Resolve `--from` to the store directory, or explain why it is not one. */
export function storeRoot(value, { cwd = process.cwd() } = {}) {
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
export function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(String(text ?? ''))
  if (!match) return null
  const fields = {}
  for (const line of match[1].split('\n')) {
    const field = /^([A-Za-z][A-Za-z0-9_-]*):\s*(\S.*?)\s*$/.exec(line)
    if (field) fields[field[1]] = field[2]
  }
  return fields
}

/** A merge marker outside a fenced block. Fences are the one place it is fine. */
export function hasMergeConflict(text) {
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
export function unusable(text, name) {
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
function untilOf(entry) {
  const value = typeof entry?.validUntil === 'string' ? entry.validUntil : null
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

function fromOf(entry) {
  const value = typeof entry?.validFrom === 'string' ? entry.validFrom : null
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
}

/**
 * Read one store.
 *
 * `memory` is read for the claim report only: a team source publishes skills,
 * and a memory claim is project context whose project is part of what it means.
 * The report is how a registry decides what to promote, not something it copies.
 */
export function readStore(root, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const skills = new Map()
  const problems = []
  const skillsDir = path.join(root, 'skills')
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const file = path.join(skillsDir, entry.name, 'SKILL.md')
      let text
      try {
        text = readSkillText(file)
      } catch (err) {
        problems.push({ kind: 'unreadable-skill', name: entry.name, detail: err.code ?? err.message })
        continue
      }
      const problem = unusable(text, entry.name)
      if (problem) {
        problems.push({ kind: 'unusable-skill', name: entry.name, detail: problem })
        continue
      }
      skills.set(entry.name, { name: entry.name, text, hash: sha256(text) })
    }
  }

  const memory = []
  const memoryFile = path.join(root, 'memory.jsonl')
  if (fs.existsSync(memoryFile)) {
    let lines
    try {
      lines = fs.readFileSync(memoryFile, 'utf8').split('\n')
    } catch (err) {
      problems.push({ kind: 'unreadable-memory', name: 'memory.jsonl', detail: err.code ?? err.message })
      lines = []
    }
    for (const line of lines) {
      if (!line.trim()) continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        // A torn tail is normal in a live store; anything else is reported.
        problems.push({ kind: 'unreadable-memory-row', name: 'memory.jsonl', detail: 'invalid JSON' })
        continue
      }
      if (!entry || entry.status !== 'merged') continue
      const from = fromOf(entry)
      const until = untilOf(entry)
      // Only what still applies is evidence for a wider rule, which is the same
      // judgement `promote` makes inside the kernel.
      if (from && from > today) continue
      if (until && until < today) continue
      const claim = typeof entry.claim === 'string' ? entry.claim.trim() : ''
      if (!claim) continue
      memory.push({ id: entry.id ?? null, claim, kind: entry.kind ?? 'fact' })
    }
  }

  return { root, skills, memory, problems }
}
