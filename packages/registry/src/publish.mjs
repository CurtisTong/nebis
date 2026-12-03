import fs from 'node:fs'
import path from 'node:path'

import { MANIFEST, manifestText } from './plan.mjs'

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
  let current = null
  try {
    current = fs.readFileSync(file, 'utf8')
  } catch {
    current = null
  }
  if (current === text) return { file, action: 'unchanged' }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // tmp + rename: a reader must never see a half-written body.
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
  return { file, action: current === null ? 'create' : 'update' }
}

/**
 * Apply a plan to a directory.
 *
 * `write: false` reports what would change and touches nothing, which is what
 * `nebis-registry plan` prints and what a CI check runs.
 */
export function applyPlan(plan, manifest, { outDir, write = false } = {}) {
  const results = []
  const skillsDir = path.join(outDir, 'skills')
  const wanted = new Map(plan.publish.map((item) => [item.name, item]))

  // Bodies first, so the manifest never names a skill whose file is missing.
  for (const item of plan.publish) {
    const file = path.join(skillsDir, item.name, 'SKILL.md')
    results.push({ kind: 'skill', name: item.name, ...(write ? writeIfChanged(file, item.text) : preview(file, item.text)) })
  }

  // A skill that is no longer published is removed from the directory: leaving
  // it would keep serving a body the plan decided against, and a team source's
  // whole job is to be the current answer.
  const removed = []
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (wanted.has(entry.name)) continue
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
  let current = null
  try {
    current = fs.readFileSync(file, 'utf8')
  } catch {
    current = null
  }
  if (current === text) return { file, action: 'unchanged' }
  return { file, action: current === null ? 'create' : 'update' }
}
