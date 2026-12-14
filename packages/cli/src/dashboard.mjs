import fs from 'node:fs'
import path from 'node:path'
import { die } from './cli-core.mjs'
import { billingOf } from './record.mjs'
import { findProjectRoot } from './scope.mjs'
import { buildTasks } from './tasks.mjs'
import { sha256 } from './util.mjs'
import { SKILL_NAME } from './validate.mjs'

// 显式目录不能回退到上层项目或个人库，也不跟随存储内部指向别处的链接。
function projectRoots(cwd, projects) {
  const roots = new Set()
  const invalid = () => die('insights --projects requires project roots with existing local .nebis directories and regular logs', 2)
  if (typeof projects !== 'string') invalid()
  for (const name of projects.split(',')) {
    if (!name.trim()) invalid()
    try {
      const root = fs.realpathSync(path.resolve(cwd, name.trim()))
      if (roots.has(root)) continue
      const store = path.join(root, '.nebis')
      if (!fs.lstatSync(store).isDirectory() || findProjectRoot(root) !== root) invalid()
      const stat = (relative) => fs.lstatSync(path.join(store, relative), { throwIfNoEntry: false })
      if (stat('usage.jsonl')?.isFile() === false || stat('stats')?.isDirectory() === false) invalid()
      for (const dir of ['queue', 'stats/recalls']) {
        const info = stat(dir)
        if (!info) continue
        if (!info.isDirectory()) invalid()
        for (const file of fs.readdirSync(path.join(store, dir), { withFileTypes: true })) {
          if (file.name.endsWith('.jsonl') && !file.isFile()) invalid()
        }
      }
      roots.add(root)
    } catch { invalid() }
  }
  return [...roots]
}

export function buildDashboard(scope, cwd, { days, now, projects }) {
  const roots = projects === undefined ? [cwd] : projectRoots(cwd, projects)
  const source = projects === undefined ? scope : 'project'
  const rows = []
  const warnings = new Set()
  const labels = new Set()
  let excluded = 0
  for (const [index, root] of roots.entries()) {
    const label = source === 'project' ? `P${index + 1}` : null
    if (label) labels.add(label)
    const report = buildTasks(source, root, { days, now, onTask(task, group) {
      const project = label ?? `P-${group.project.slice(0, 12)}`
      labels.add(project)
      const last = group.rows.reduce((max, row) => Math.max(max, Date.parse(row.ts)), -Infinity)
      const models = new Set(group.rows.map((row) => billingOf(row.billing)?.model).filter(Boolean))
      const model = models.size > 1 ? 'mixed' : models.size ? `M-${sha256([...models][0]).slice(0, 12)}` : null
      const skills = [...group.skills].filter((name) => SKILL_NAME.test(name)).map((name) => `S-${sha256(name).slice(0, 12)}`).sort()
      const { tool, tokens, accepted, failed, corrected } = task
      rows.push({ date: new Date(last).toISOString().slice(0, 10), project, tool, model, skills, tokens, accepted, failed, corrected })
    } })
    excluded += report.excluded
    for (const warning of report.warnings) warnings.add(warning)
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || a.project.localeCompare(b.project) || a.tool.localeCompare(b.tool))
  return { projects: [...labels], rows, excluded, warnings: [...warnings].sort() }
}
