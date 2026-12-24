import fs from 'node:fs'
import path from 'node:path'

import { MANIFEST, ResolutionBlockedError, manifestText } from './plan.mjs'
import { RegistryError, readSkillText, skillHash } from './store.mjs'

/**
 * Writing the published directory.
 *
 * The kernel reads `<team>/nebis-team.json` and `<team>/skills/<name>/SKILL.md`,
 * so that is all this writes. Two properties matter more than speed:
 *
 *   - **The manifest goes last.** A reader that looks at the directory while a
 *     publish is in flight must never see a manifest that lists a skill whose
 *     body is not there yet. `team-provider.md` asks providers to write it last;
 *     this one does it.
 *   - **Unchanged files are not rewritten.** Republishing the same stores then
 *     leaves git with nothing to commit, which is what makes a scheduled publish
 *     readable as "nothing changed" instead of a diff every hour.
 */

/** Write `text` to `file` unless it already says that. Returns what happened. */
export function writeIfChanged(file, text) {
  const result = preview(file, text)
  if (result.action === 'unchanged') return result
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // tmp + rename: a reader must never see a half-written body.
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, text, { flag: 'wx' })
  fs.renameSync(tmp, file)
  return result
}

/**
 * Apply a plan to a directory.
 *
 * `write: false` reports what would change and touches nothing, which is what
 * `nebis-registry plan` prints and what a CI check runs.
 */
export function applyPlan(plan, manifest, { outDir, write = false } = {}) {
  if (write && (plan.conflicts?.length ?? 0) > 0) {
    // A conflict is a decision the plan could not make. Applying the rest would
    // still delete the conflicting skill's published body (it is absent from
    // plan.publish), turning a refused publish into a missing page. Refuse the
    // whole write; the caller can still preview.
    throw new RegistryError('refusing to apply a plan with conflicts')
  }
  if (write && plan.resolutions) {
    // SPEC-11 §3.4: recompute the winner skill's on-disk digest right before writing
    // so any modification after planning fails closed instead of publishing stale bytes.
    for (const [name, decision] of Object.entries(plan.resolutions)) {
      if (decision?.action !== 'pick') continue
      const sourceFile = path.join(decision.winnerStore, 'skills', name, 'SKILL.md')
      let currentText
      try {
        currentText = readSkillText(sourceFile)
      } catch {
        throw new ResolutionBlockedError(`resolution-digest-mismatch: ${name}`)
      }
      const currentDigest = `sha256:${skillHash(currentText)}`
      if (currentDigest !== decision.winnerDigest) {
        throw new ResolutionBlockedError(`resolution-digest-mismatch: ${name}`)
      }
    }
  }
  const results = []
  const skillsDir = path.join(outDir, 'skills')
  const wanted = new Map(plan.publish.map((item) => [item.name, item]))

  // 写入和清理前先核对目录，避免沿着链接读写发布目录之外的文件。
  const checkDirectory = (dir) => {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw new RegistryError(`invalid output directory: ${dir}`)
  }
  checkDirectory(skillsDir)
  for (const name of wanted.keys()) checkDirectory(path.join(skillsDir, name))

  // Bodies first, so the manifest never names a skill whose file is missing.
  for (const item of plan.publish) {
    const file = path.join(skillsDir, item.name, 'SKILL.md')
    results.push({ kind: 'skill', name: item.name, ...(write ? writeIfChanged(file, item.text) : preview(file, item.text)) })
  }

  // A skill that is no longer published is removed from the directory: leaving
  // it would keep serving a body the plan decided against, and a team source's
  // whole job is to be the current answer.
  const removed = []
  const keep = new Set(plan.keep ?? [])
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      // SPEC-11 §3.4: `defer` must not delete the skill; its old body and
      // manifest entry stay exactly as they were.
      if (wanted.has(entry.name) || keep.has(entry.name)) continue
      removed.push(entry.name)
    }
  }
  for (const name of removed) {
    const dir = path.join(skillsDir, name)
    if (write) fs.rmSync(dir, { recursive: true, force: true })
    results.push({ kind: 'skill', name, action: 'remove', file: dir })
  }

  // The manifest last: it is the file that makes the directory a team source.
  const manifestFile = path.join(outDir, MANIFEST)
  const text = manifestText(manifest)
  results.push({
    kind: 'manifest',
    name: MANIFEST,
    ...(write ? writeIfChanged(manifestFile, text) : preview(manifestFile, text)),
  })

  return { outDir, write, results, changed: results.filter((r) => r.action !== 'unchanged') }
}

function preview(file, text) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { file, action: 'create' }
  if (!stat.isFile()) throw new RegistryError(`invalid output file: ${file}`)
  return { file, action: fs.readFileSync(file).equals(Buffer.from(text)) ? 'unchanged' : 'update' }
}
