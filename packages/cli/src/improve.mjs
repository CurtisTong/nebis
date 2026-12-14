import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.mjs'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.mjs'
import { isFixture } from './lifecycle.mjs'
import { fingerprintsFor, origin, projectOf } from './observations.mjs'
import { assertDays } from './report.mjs'
import { layout, readQueueSince, readSkill, readUsage, skillDir } from './store.mjs'
import { sha256 } from './util.mjs'
import { SKILL_NAME } from './validate.mjs'

const key = (row, project) => JSON.stringify([project, row.tool, row.source, row.session])
const digest = (root) => sha256(root).slice(0, 24)
const time = (ts) => typeof ts === 'string' ? Date.parse(ts) : NaN

// 关键词仅用于本地匹配。跳过元数据、通用错误描述及不可逆的宿主摘要。
function keywords(text) {
  const words = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []
  for (const match of text.matchAll(/(?=(\p{Script=Han}{4}))/gu)) words.push(match[1])
  return words.filter((word) => !/^(the|and|for|from|with|this|that|please|wrong|redo|not|tool|error|exit|failure|failed|again)$/.test(word))
}

function locate(text, ref) {
  const terms = new Set(keywords(ref.replace(/(?:explicit|failure)#[a-f0-9]{16}/g, '')))
  if (!terms.size) return []
  const lines = text.split(/\r?\n/)
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  const hits = []
  for (let i = end + 1; i < lines.length; i++) {
    if (keywords(lines[i]).some((word) => terms.has(word))) hits.push(i + 1)
  }
  return hits
}

function suggest({ skill, version, signal, fingerprint, sessions, lines, missingPath }) {
  const where = lines.length ? `Review SKILL.md line(s) ${lines.join(', ')} for a possible match.` : 'No matching line located. Reproduce the task to identify the step first.'
  let draft, checks
  if (signal === 'S2') {
    draft = 'Before delivery, compare the result with each explicit requirement. Ask for clarification if two requirements conflict.'
    checks = ['Replay a sanitized example and verify every requested field and format.', 'Give conflicting requirements and verify clarification precedes delivery.']
  } else if (missingPath) {
    draft = 'Resolve required paths from the project root. If an input is missing, stop before running the dependent step and request the missing input.'
    checks = ['Remove a required input in a fixture and verify the dependent step never starts.', 'Restore it and rerun from a subdirectory. Verify the expected output exists.']
  } else {
    draft = 'Document the required inputs and success condition before the failing step. On failure, stop dependent steps and check the inputs before retrying.'
    checks = ['Reproduce the failure in a fixture and verify no dependent step or blind retry runs.', 'Correct the input and verify the step succeeds once and produces the expected result.']
  }
  return { skill, version, signal, fingerprint, sessions: sessions.size, lines, draft: `${where} ${draft}`, checks }
}

function collectReads(scope, cwd, skill, project, start, now, warnings) {
  const sessions = new Map()
  const skills = new Map()
  for (const row of readUsage(scope, { cwd, onError: () => warnings.add('Unreadable skill usage history.') })) {
    if (row?.kind !== 'skill' || row.scope !== scope || (skill !== undefined && row.name !== skill) ||
        !SKILL_NAME.test(row.name) || [INDEX_SKILL, MEMORY_SKILL].includes(row.name)) continue
    const ts = time(row.ts)
    if (!(ts >= start && ts <= now)) continue
    const hash = row.projectHash ?? project
    if (!hash || (project && hash !== project) || !['native-hook', 'plugin'].includes(row.source) ||
        !row.tool || !row.session || !row.version) {
      warnings.add('Skipped reads with missing or inconsistent host, project, session or version evidence.')
      continue
    }
    if (!skills.has(row.name)) {
      let current
      try {
        const file = path.join(skillDir(scope, row.name, { cwd }), 'SKILL.md')
        if (!unusableSkill(file)) current = readSkill(scope, row.name, { cwd })
      } catch { /* 只返回固定提示，避免暴露路径或正文。 */ }
      if (!current) warnings.add('Skipped missing or invalid skills.')
      skills.set(row.name, current)
    }
    const current = skills.get(row.name)
    if (!current) continue
    const id = key(row, hash)
    if (!sessions.has(id)) sessions.set(id, { reads: new Map(), first: new Map() })
    const { reads } = sessions.get(id)
    const version = current.hash.slice(0, 12)
    if (row.version !== version) {
      warnings.add('Excluded sessions with a different skill version.')
      reads.set(row.name, null)
    } else if (!reads.has(row.name) || ts < reads.get(row.name)?.ts) {
      reads.set(row.name, { ts, version, text: current.text })
    }
  }
  return sessions
}

export function buildImprove(scope, cwd, { days = 30, now = Date.now(), skill } = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const project = scope === 'project' ? path.dirname(layout(scope, { cwd }).root) : null
  const warnings = new Set()
  const sessions = collectReads(scope, cwd, skill, project && digest(project), start, now, warnings)
  const onError = () => warnings.add('Incomplete or unreadable host queue.')
  let rows = []
  try { rows = readQueueSince(scope, start, { cwd, onError }) } catch { onError() }
  for (const row of rows) {
    const ts = time(row.ts)
    if (!(ts >= start && ts <= now) || isFixture(row) || (row.scope != null && row.scope !== scope)) continue
    const source = origin(row, project)
    if (!source || row.session.startsWith('anon-')) {
      warnings.add('Skipped records without a trusted host and identifiable session.')
      continue
    }
    const root = projectOf(row, project)
    const session = sessions.get(key(row, digest(root)))
    if (!session) continue
    // 每个指纹只取首次出现时间，避免重试把读取前的信号带到读取后。
    for (const signal of row.signals) {
      if (!Array.isArray(signal?.refs)) continue
      for (const ref of signal.refs) {
        const [fp] = fingerprintsFor({ source: row.source, signals: [{ ...signal, refs: [ref] }] }, source)
        if (fp && ts < (session.first.get(fp.hash)?.ts ?? Infinity)) session.first.set(fp.hash, { ts, ref, ...fp })
      }
    }
  }
  const groups = new Map()
  for (const [id, { reads, first }] of sessions) {
    for (const [name, read] of reads) {
      if (!read) continue
      for (const { ts, ref, hash, signal } of first.values()) {
        if (ts <= read.ts) continue
        const group = `${name}:${hash}`
        if (!groups.has(group)) groups.set(group, { skill: name, version: read.version, fingerprint: hash, signal,
          sessions: new Set(), text: read.text, ref })
        groups.get(group).sessions.add(id)
      }
    }
  }
  const suggestions = [...groups.values()].filter((g) => g.sessions.size >= 2)
    .map((g) => suggest({ ...g, lines: locate(g.text, g.ref), missingPath: /\bENOENT\b/.test(g.ref) }))
    .sort((a, b) => b.sessions - a.sessions || a.skill.localeCompare(b.skill) || a.fingerprint.localeCompare(b.fingerprint))
  if (!suggestions.length) warnings.add('Insufficient evidence. Verify current-version host reads followed by the same specific signal in at least two distinct sessions.')
  const note = 'Read-only drafts. Post-read associations do not establish causation. Keyword matches are possible review locations only.'
  return { scope, window, suggestions, warnings: [...warnings], note }
}

export function cmdImprove(flags, args, cwd) {
  if (args.length > 1 || (args.length && !SKILL_NAME.test(args[0])) || flags.write || flags.rollback) die('improve is read-only and accepts at most one skill name', 2)
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('improve --scope must be project or user', 2)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'improve')
  const scope = resolvedScope(flags, cwd)
  const report = buildImprove(scope, cwd, { days, skill: args[0] })
  const lines = [`Skill improvement drafts (${scope}, last ${days}d)`]
  for (const s of report.suggestions) {
    lines.push(`${s.skill}@${s.version}  ${s.signal} ${s.fingerprint}  ${s.sessions} sessions`, `  ${s.draft}`, ...s.checks.map((check) => `  Check: ${check}`))
  }
  out(report, flags.json, [...lines, ...report.warnings, report.note].join('\n'))
}
