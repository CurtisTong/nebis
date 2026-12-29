import path from 'node:path'
import { die, out, resolvedScope } from './cli-core.js'
import { INDEX_SKILL, MEMORY_SKILL, unusableSkill } from './export.js'
import { healthItemId, improveItemId } from './feedback-ids.js'
import { isFixture } from './lifecycle.js'
import { resolveLocale } from './locale.js'
import { fingerprintsFor, origin, projectOf } from './observations.js'
import { evidenceCategory, genericFailure } from './patterns.js'
import { assertDays } from './days.js'
import { layout, readQueueSince, readSkill, readUsage, skillDir } from './store.js'
import { sha256 } from './util.js'
import { SKILL_NAME } from './validate.js'
import { isHostInjectedRef } from './views.js'
import type { QueueRecord, SkillRead } from './store.js'
import type { CliFlags } from './types.js'

interface ImproveOptions {
  days?: number
  now?: number
  skill?: string
  draft?: boolean
  zh?: boolean
}

interface ReadEntry {
  ts: number
  version: string
  text: string
}

interface FirstSignal {
  ts: number
  ref: string
  hash: string
  signal: string
  source: unknown
}

interface SessionState {
  reads: Map<string, ReadEntry | null>
  first: Map<string, FirstSignal>
}

interface ImproveGroup {
  skill: string
  version: string
  fingerprint: string
  signal: string
  sessions: Set<string>
  text: string
  ref: string
  source: unknown
  first: number
  last: number
}

interface ImproveEvidence {
  source: unknown
  category: string
  firstSeen: string
  lastSeen: string
  [key: string]: unknown
}

interface ImproveValidation {
  status: string
  before: string
  after: string
  regression: string
  [key: string]: string
}

interface ImproveSuggestion {
  skill: string
  version: string
  signal: string
  fingerprint: string
  sessions: number
  lines: number[]
  draft: string
  checks: string[]
  evidence?: ImproveEvidence
  validation?: ImproveValidation
  [key: string]: unknown
}

const key = (row: { tool?: unknown; source?: unknown; session?: unknown }, project: string | null) => JSON.stringify([project, row.tool, row.source, row.session])
const digest = (root: string) => sha256(root).slice(0, 24)
const time = (ts: unknown) => typeof ts === 'string' ? Date.parse(ts) : NaN

// 关键词仅用于本地匹配。跳过元数据、通用错误描述及不可逆的宿主摘要。
function keywords(text: string): string[] {
  const words: string[] = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []
  for (const match of text.matchAll(/(?=(\p{Script=Han}{4}))/gu)) words.push(match[1])
  return words.filter((word) => !/^(the|and|for|from|with|this|that|please|wrong|redo|not|tool|error|exit|failure|failed|again)$/.test(word))
}

function locate(text: string, ref: string): number[] {
  if (/(?:explicit|failure)#[a-f0-9]{16}/.test(ref)) return []
  const terms = new Set(keywords(ref))
  if (!terms.size) return []
  const lines = text.split(/\r?\n/)
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---')
  const hits: number[] = []
  for (let i = end + 1; i < lines.length; i++) {
    if (keywords(lines[i]).some((word) => terms.has(word))) hits.push(i + 1)
  }
  return hits
}

// 每类只提供可人工核验的步骤、同例验收条件和独立的回归用例。原始证据不插入草稿。
const plans: Record<string, Array<[string, string]>> = {
  feedback: [
    ['Before delivery, compare each requested field and format with the output. Clarify conflicting requirements first.', '交付前逐项核对要求的字段和格式，要求冲突时先澄清。'],
    ['Verify every requested field and format against the agreed result.', '逐项比对约定结果中的字段和格式。'],
    ['Give conflicting requirements and verify clarification precedes delivery.', '提供互相冲突的要求，确认交付前先请求澄清。'],
  ],
  path: [
    ['Resolve required paths from the project root. Stop before the dependent step if an input is missing.', '从项目根目录解析必需的路径，缺少输入时停止后续依赖步骤。'],
    ['Remove a required input in a fixture and verify the dependent step never starts.', '在测试副本中移除必需输入，确认依赖步骤未启动。'],
    ['Restore it and rerun from a subdirectory. Verify the expected output exists.', '恢复输入后从子目录重试，确认产物存在。'],
  ],
  environment: [
    ['Check dependencies, permissions and connectivity before starting. Report missing prerequisites and stop.', '执行前检查依赖、权限和连接，列出未满足的前置条件并停止。'],
    ['Simulate the unavailable prerequisite and verify a clear diagnostic before the first write.', '模拟前置条件缺失，确认首次写入前已明确提示。'],
    ['Restore the prerequisite and confirm the normal workflow completes without extra permissions.', '恢复前置条件，确认正常流程无需额外权限即可完成。'],
  ],
  parameters: [
    ['Validate required parameters, types and allowed ranges before calling the tool. Request corrected input on mismatch.', '调用前校验必填参数、类型和允许范围，校验失败时请求更正输入。'],
    ['Verify invalid input is rejected before the tool is called.', '确认非法参数在工具调用前被拒绝。'],
    ['Check valid boundary values and omitted optional arguments still work.', '核对合法边界值和省略可选参数的用例仍能通过。'],
  ],
  code: [
    ['Add a failing test for the affected behavior. Run the project type or build check before delivery.', '为出错行为补充失败用例，交付前执行项目类型检查或构建检查。'],
    ['Verify the reproducer and the project build both pass.', '确认复现用例和项目构建均通过。'],
    ['Run the existing tests for callers and compare their output with the baseline.', '运行调用方现有测试，核对输出与基线一致。'],
  ],
  unknown: [
    ['Document required inputs and the success condition before the failing step. Stop dependent steps on failure.', '在失败步骤前写明输入和成功条件，失败时停止依赖步骤。'],
    ['Reproduce the failure and verify no dependent step or blind retry runs.', '复现失败，确认没有执行依赖步骤或盲目重试。'],
    ['Correct the input and verify the expected result is produced once.', '修正输入，确认预期结果只生成一次。'],
  ],
}

function suggest({ skill, version, signal, fingerprint, sessions, ref, text, source, first, last }: ImproveGroup, detailed: boolean, zh: boolean): ImproveSuggestion {
  const lines = locate(text, ref)
  const where = lines.length
    ? (zh ? `请复核 SKILL.md 第 ${lines.join('、')} 行。` : `Review SKILL.md line(s) ${lines.join(', ')} for a possible match.`)
    : (zh ? '未定位到匹配行，请先复现并确认具体步骤。' : 'No matching line located. Reproduce the task to identify the step first.')
  const category = evidenceCategory(signal, ref)
  const plan = category === 'environment' && /\bENOENT\b/.test(ref) ? plans.path : plans[category]
  const [draft, after, regression] = plan.map(([en, cn]) => zh ? cn : en)
  const suggestion: ImproveSuggestion = { skill, version, signal, fingerprint, sessions: sessions.size, lines, draft: `${where} ${draft}`, checks: [after, regression] }
  if (detailed) {
    suggestion.evidence = { source, category, firstSeen: new Date(first).toISOString(), lastSeen: new Date(last).toISOString() }
    const before = zh ? `使用版本 ${version} 在隔离副本中复现脱敏用例，记录预期和实际结果。` :
      `Reproduce a sanitized case with version ${version} in a fixture and record expected and actual results.`
    suggestion.validation = { status: 'not-run', before, after: (zh ? '用相同用例验证候选版本。' : 'Use the same case on the candidate. ') + after, regression }
  }
  return suggestion
}

function collectReads(scope: string, cwd: string, skill: string | undefined, project: string | null, start: number, now: number, warnings: Set<string>): Map<string, SessionState> {
  const sessions = new Map<string, SessionState>()
  const skills = new Map<string, SkillRead | null>()
  for (const row of readUsage(scope, { cwd, onError: () => warnings.add('Unreadable skill usage history.') })) {
    if (row?.kind !== 'skill' || row.scope !== scope || (skill !== undefined && row.name !== skill) ||
        typeof row.name !== 'string' || !SKILL_NAME.test(row.name) || [INDEX_SKILL, MEMORY_SKILL].includes(row.name)) continue
    const ts = time(row.ts)
    if (!(ts >= start && ts <= now)) continue
    const hash = row.projectHash ?? project
    if (!hash || (project && hash !== project) || !['native-hook', 'plugin'].includes(row.source) ||
        !row.tool || !row.session || !row.version) {
      warnings.add('Skipped reads with missing or inconsistent host, project, session or version evidence.')
      continue
    }
    if (!skills.has(row.name)) {
      let current: SkillRead | null = null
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
    const { reads } = sessions.get(id)!
    const version = current.hash.slice(0, 12)
    if (row.version !== version) {
      warnings.add('Excluded sessions with a different skill version.')
      reads.set(row.name, null)
    } else if (!reads.has(row.name) || ts < (reads.get(row.name)?.ts as number)) {
      reads.set(row.name, { ts, version, text: current.text })
    }
  }
  return sessions
}

export function buildImprove(scope: string, cwd: string, { days = 30, now = Date.now(), skill, draft = false, zh = false }: ImproveOptions = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const project = scope === 'project' ? path.dirname(layout(scope, { cwd }).root) : null
  const warnings = new Set<string>()
  const sessions = collectReads(scope, cwd, skill, project && digest(project), start, now, warnings)
  const onError = () => warnings.add('Incomplete or unreadable host queue.')
  let rows: QueueRecord[] = []
  try { rows = readQueueSince(scope, start, { cwd, onError }) } catch { onError() }
  for (const row of rows) {
    const ts = time(row.ts)
    if (!(ts >= start && ts <= now) || isFixture(row) || (row.scope != null && row.scope !== scope)) continue
    const source = origin(row, project)
    if (!source || /^(?:anon-|unknown$)/.test(row.session.trim())) {
      warnings.add('Skipped records without a trusted host and identifiable session.')
      continue
    }
    const root = projectOf(row, project)
    const session = sessions.get(key(row, digest(root as string)))
    if (!session) continue
    // 每个指纹只取首次出现时间，避免重试把读取前的信号带到读取后。
    for (const signal of row.signals!) {
      if (!Array.isArray(signal?.refs)) continue
      for (const ref of signal.refs) {
        if (typeof ref !== 'string' || isHostInjectedRef(ref.trim()) || (signal.type === 'S1' && genericFailure(ref.trim()))) continue
        const [fp] = fingerprintsFor({ source: row.source, signals: [{ ...signal, refs: [ref] }] } as Parameters<typeof fingerprintsFor>[0], source)
        if (fp && ts < (session.first.get(fp.hash)?.ts ?? Infinity)) session.first.set(fp.hash, { ts, ref, ...fp, signal: fp.signal as string })
      }
    }
  }
  const groups = new Map<string, ImproveGroup>()
  for (const [id, { reads, first }] of sessions) {
    for (const [name, read] of reads) {
      if (!read) continue
      for (const { ts, ref, hash, signal, source } of first.values()) {
        if (ts <= read.ts) continue
        const key = `${name}:${hash}`
        if (!groups.has(key)) groups.set(key, { skill: name, version: read.version, fingerprint: hash, signal,
          sessions: new Set(), text: read.text, ref, source, first: ts, last: ts })
        const group = groups.get(key)!
        group.sessions.add(id)
        group.first = Math.min(group.first, ts)
        group.last = Math.max(group.last, ts)
      }
    }
  }
  const suggestions = [...groups.values()].filter((g) => g.sessions.size >= 2)
    .map((g) => {
      const suggestion = suggest(g, draft, zh)
      const healthId = healthItemId(scope, g.skill)
      return {
        ...suggestion,
        itemId: improveItemId(scope, g),
        feedbackKind: g.signal === 'S2' ? 'correction' : 'failure',
        healthItemId: healthId,
        review: {
          action: 'review-draft',
          command: `nebis improve --skill ${g.skill} --draft --scope ${scope}`,
          trace: `nebis trace ${g.skill} --scope ${scope}`,
          health: healthId,
        },
      }
    })
    .sort((a, b) => b.sessions - a.sessions || a.skill.localeCompare(b.skill) || a.fingerprint.localeCompare(b.fingerprint))
  if (!suggestions.length) warnings.add('Insufficient evidence. Verify current-version host reads followed by the same specific signal in at least two distinct sessions.')
  const note = 'Read-only drafts. Post-read associations do not establish causation. Keyword matches are possible review locations only.'
  return { scope, window, suggestions, warnings: [...warnings], note }
}

const warningZh: Record<string, string> = {
  'Unreadable skill usage history.': '无法读取技能使用记录。',
  'Skipped reads with missing or inconsistent host, project, session or version evidence.': '已跳过宿主、项目、会话或版本证据缺失或不一致的读取记录。',
  'Skipped missing or invalid skills.': '已跳过缺失或无效的技能。',
  'Excluded sessions with a different skill version.': '已排除读取其他版本的会话。',
  'Incomplete or unreadable host queue.': '宿主队列不完整或不可读。',
  'Skipped records without a trusted host and identifiable session.': '已跳过缺少可信宿主或可识别会话的记录。',
  'Insufficient evidence. Verify current-version host reads followed by the same specific signal in at least two distinct sessions.': '证据不足。至少两个独立宿主会话需在读取当前版本后首次出现同一具体信号。',
}

export function cmdImprove(flags: CliFlags, args: string[], cwd: string): void {
  const skill = flags.skill ?? args[0]
  const zh = !flags.json && resolveLocale(flags.locale) === 'zh'
  if (args.length > 1 || (args.length && flags.skill !== undefined) || (skill !== undefined && !SKILL_NAME.test(skill)) ||
      flags.apply || flags.write || flags.rollback || flags.file !== undefined) {
    die(zh ? 'improve 只读，最多指定一个技能名。' : 'improve is read-only and accepts at most one skill name', 2)
  }
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('improve --scope must be project or user', 2)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'improve')
  const scope = resolvedScope(flags, cwd)
  const report = buildImprove(scope, cwd, { days, skill, draft: flags.draft, zh })
  if (flags.json) return out(report, true)
  const lines = [zh ? `技能改进草稿（${scope}，近 ${days} 天）` : `Skill improvement drafts (${scope}, last ${days}d)`]
  for (const s of report.suggestions) {
    lines.push(`${s.skill}@${s.version}  ${s.signal} ${s.fingerprint}  ${s.sessions} ${zh ? '个会话' : 'sessions'}`, `  ${s.draft}`)
    if (s.validation) {
      const { source, firstSeen, lastSeen } = s.evidence!
      lines.push(`  ${source}  ${firstSeen} – ${lastSeen}`, zh ? '  验证计划（未执行）' : '  Validation plan (not run)')
      for (const [key, label] of [['before', '修改前'], ['after', '修改后'], ['regression', '回归检查']]) {
        lines.push(`  ${zh ? label : key}  ${s.validation[key]}`)
      }
    } else lines.push(...s.checks.map((check) => `  ${zh ? '检查' : 'Check'}  ${check}`))
  }
  for (const warning of report.warnings) lines.push(zh ? warningZh[warning] : warning)
  lines.push(zh ? '仅供人工复核，未执行或采纳修改。读取后出现的信号不能证明因果关系，关键词匹配行仅供定位。' : report.note)
  out(report, false, lines.join('\n'))
}
