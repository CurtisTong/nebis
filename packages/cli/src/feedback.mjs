import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { findProjectRoot } from './scope.mjs'
import { taskDirectory, taskFile } from './boundaries.mjs'
import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { projectDigest } from './exposure.mjs'
import { chineseText } from './locale.mjs'
import { withStoreLock } from './store.mjs'
import { readSynced } from './sync.mjs'
import { buildTasks, validFeedback } from './tasks.mjs'
import { parseTestResult, readTestResult } from './test-results.mjs'
import { appendJsonl } from './util.mjs'

const statuses = ['accepted', 'rejected', 'corrected']
const details = ['minutes', 'purpose', 'maintenance', 'evidence', 'knowledge']
const listing = ['scope', 'json', 'locale', 'pending', 'sample']
const allowed = [...listing, ...statuses, ...details, 'task', 'latest', 'batch', 'proof', 'test-result', 'review-token', 'write']
const validId = (id) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)

// 文件相对项目根目录，逐级检查，禁止符号链接、硬链接和特殊文件。
function projectFile(root, relative, json = false) {
  if (!root || typeof relative !== 'string' || /[\\:\x00-\x1f]/.test(relative)) throw new Error()
  let file = root
  const parts = relative.replace(/^\.\//, '').split('/')
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.' || part === '..') throw new Error()
    file = path.join(file, part)
    const stat = fs.lstatSync(file)
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new Error()
  }
  if (fs.realpathSync(file) !== file) throw new Error()
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error()
    if (json) {
      if (stat.size > 65536) throw new Error()
      return fs.readFileSync(fd)
    }
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(65536)
    let size
    while ((size = fs.readSync(fd, buffer))) hash.update(buffer.subarray(0, size))
    return hash.digest('hex')
  } finally { fs.closeSync(fd) }
}

function proofFor(cwd, proof, task, knowledgeId) {
  if (![...task.knowledgeIds, ...task.readIds].includes(knowledgeId)) return null
  try {
    const root = findProjectRoot(cwd)
    const bytes = projectFile(root, proof, true)
    const data = JSON.parse(bytes.toString('utf8'))
    if (Object.keys(data).length !== 4 || data.taskId !== task.id || data.knowledgeId !== knowledgeId ||
        typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256) || projectFile(root, data.file) !== data.sha256) return null
    return createHash('sha256').update(bytes).digest('hex')
  } catch { return null }
}

function parseFeedback(flags, args) {
  const names = flags.pending ? listing : allowed
  if (args.length || Object.entries(flags).some(([name, value]) => value !== false && value !== undefined && !names.includes(name)) ||
      [...statuses, 'write', 'pending', 'latest'].some((name) => flags[name] !== undefined && typeof flags[name] !== 'boolean')) {
    die('Invalid feedback options. Use --pending alone or with --sample.', 2)
  }
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('feedback requires project or user scope', 2)
  if (flags.sample !== undefined && (!flags.pending || !/^(?:[1-9]\d?|100)$/.test(flags.sample))) {
    die('feedback --sample requires --pending and an integer percentage from 1 to 100', 2)
  }
  if (flags.pending) return null
  if (Number(flags.latest === true) + Number(flags.task !== undefined) + Number(flags.batch !== undefined) > 1) {
    die('Choose one of --task, --latest or --batch', 2)
  }
  if (flags.latest && flags.write) die('Preview --latest first, then write with the displayed --task id', 2)
  if (flags.task !== undefined && !validId(flags.task)) die('feedback requires a complete --task id from tasks', 2)
  if (flags.batch !== undefined) {
    const ids = typeof flags.batch === 'string' ? flags.batch.split(',') : []
    if (!ids.length || !ids.every(validId) || new Set(ids).size !== ids.length) die('Use distinct complete task ids in --batch', 2)
  }
  if (flags['test-result'] !== undefined && !flags.task) die('feedback --test-result requires --task', 2)
  const selected = statuses.filter((status) => flags[status] === true)
  if (flags['review-token'] !== undefined && (!flags.task || !/^[a-f0-9]{64}$/.test(flags['review-token']) || selected.length !== 1)) {
    die('feedback --review-token requires a pending task and a verdict', 2)
  }
  if (!selected.length && flags['test-result'] !== undefined && ![...details, 'proof'].some((name) => flags[name] !== undefined)) return null
  if (selected.length !== 1) die('feedback requires exactly one of --accepted, --rejected or --corrected', 2)
  for (const value of [flags.minutes, flags.maintenance]) {
    if (value !== undefined && !/^\d+(?:\.\d+)?$/.test(String(value))) die('feedback requires nonnegative minutes', 2)
  }
  if (flags.proof !== undefined && (!flags.task || !flags.knowledge || !['test', 'ci', 'commit'].includes(flags.evidence))) {
    die('feedback --proof requires --task, --knowledge and --evidence test, ci or commit', 2)
  }
  const review = {
    status: selected[0], source: 'manual', evidence: flags.evidence ?? 'user',
    minutes: flags.minutes === undefined ? null : Number(flags.minutes), knowledgeId: flags.knowledge ?? null,
    ...(flags.purpose !== undefined && { purpose: flags.purpose }),
    ...(flags.maintenance !== undefined && { maintenanceMinutes: Number(flags.maintenance) }),
  }
  if (!validFeedback(review)) die('Invalid feedback minutes, evidence or versioned knowledge id', 2)
  return review
}

function projectTasks(scope, cwd, now) {
  const project = projectDigest(cwd)
  const tasks = []
  const days = loadConfig(cwd).QUEUE_RETENTION_DAYS
  const synced = readSynced(scope, cwd, { days, now })
  if (synced.warnings.length) return { error: 'Invalid synced usage. No feedback recorded.' }
  const { warnings } = buildTasks(scope, cwd, {
    now, days, synced: synced.rows,
    onTask(task, group) {
      if (group.project !== project) return
      // 人工验收和技术报告不改变任务的最近活动顺序。
      let at = Date.parse(task.startedAt)
      for (const rows of [group.prompts, group.rows, group.synced, group.claudeUsage ?? []]) {
        for (const row of rows) if (row.ts) at = Math.max(at, Date.parse(row.ts))
      }
      const endedAt = new Date(at).toISOString()
      const reviewToken = createHash('sha256').update(JSON.stringify([scope, project, task, endedAt,
        group.rows.length, group.synced.length, group.claudeUsage?.length ?? 0])).digest('hex')
      tasks.push({ ...task, endedAt, reviewToken })
    },
  })
  if (warnings.some((warning) => /host queue|boundaries|manual feedback|conflicting host|ambiguous task/.test(warning))) {
    return { error: 'Incomplete task history. No feedback recorded.' }
  }
  tasks.sort((a, b) => b.endedAt.localeCompare(a.endedAt) || a.id.localeCompare(b.id))
  return { tasks, warnings }
}

export function pendingFeedback(scope, cwd, { sample = 100, now = Date.now() } = {}) {
  if (!Number.isInteger(sample) || sample < 1 || sample > 100) throw new RangeError('Invalid sample percentage.')
  const report = projectTasks(scope, cwd, now)
  if (report.error) return { scope, total: null, sample, tasks: [], warnings: [report.error] }
  const pending = report.tasks.filter((task) => task.accepted === null)
  // 摘要分桶让同一任务稳定入样，其他任务的验收不会触发补抽。
  const tasks = pending.filter((task) => parseInt(task.id.slice(0, 8), 16) % 100 < sample)
    .map(({ id, tool, type, startedAt, endedAt, corrected, testResult, reviewToken }) =>
      ({ taskId: id, tool, type, startedAt, endedAt, corrected, reviewToken, testResult: testResult ?? null }))
  return { scope, total: pending.length, sample, tasks, warnings: report.warnings }
}

// 全部目标先校验，追加过程中发生 I/O 错误时在同一把锁内恢复原长度。
function appendReviews(changes) {
  const originals = []
  try {
    for (const { file, row } of changes) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      originals.push({ file, size: stat?.size })
      appendJsonl(file, row)
    }
  } catch (error) {
    for (const { file, size } of originals.reverse()) {
      const current = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!current?.isFile() || current.nlink !== 1 || current.size === size) continue
      if (size === undefined) fs.unlinkSync(file)
      else fs.truncateSync(file, size)
    }
    throw error
  }
}

function record(scope, cwd, dir, flags, review) {
  const now = Date.now()
  const ts = new Date(now).toISOString()
  const { tasks, error } = projectTasks(scope, cwd, now)
  if (error) return { error }
  if (flags.latest && tasks.length > 1 && tasks[0].endedAt === tasks[1].endedAt) {
    return { error: 'Several tasks share the latest activity. Choose one with --task.' }
  }
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const ids = flags.batch?.split(',') ?? [flags.task ?? tasks[0]?.id]
  if (ids.some((id) => !byId.has(id))) return { error: 'No matching task in this project. Check tasks for retained ids.' }
  if (!flags.batch && !flags.task && !flags.latest && tasks.length > 1) return { error: 'Ambiguous task. Choose one with --task from tasks.' }
  const first = byId.get(ids[0])
  if (flags['review-token'] && (first.accepted !== null || first.reviewToken !== flags['review-token'])) {
    return { error: 'Pending task changed. Refresh the review before submitting feedback.' }
  }
  if (flags.proof !== undefined) {
    review.proofHash = proofFor(cwd, flags.proof, first, review.knowledgeId)
    if (!review.proofHash) return { error: 'Invalid proof or unmatched knowledge version. No feedback recorded.' }
  }
  const changes = []
  let testResult
  if (flags['test-result'] !== undefined) {
    try {
      const result = parseTestResult(projectFile(findProjectRoot(cwd), flags['test-result'], true), first.id)
      if (!result) throw new Error()
      const tests = taskDirectory(scope, cwd, 'test-results')
      const last = readTestResult(tests, first.id, Infinity)
      if (last && last.ts > ts) throw new Error()
      const duplicate = last?.sha256 === result.sha256
      testResult = { ...result, written: flags.write === true && !duplicate, duplicate }
      if (testResult.written) changes.push({ file: taskFile(tests, first.id), row: { ts, ...result } })
    } catch { return { error: 'Invalid local test report or history. No feedback recorded.' } }
  }
  const results = ids.map((taskId) => {
    const task = byId.get(taskId)
    const last = task.feedback.at(-1)
    const same = Boolean(review && last && Object.keys(last).length === Object.keys(review).length + 1 &&
      Object.entries(review).every(([name, value]) => last[name] === value))
    const duplicate = same && (review.status === 'corrected' || task.accepted === (review.status === 'accepted'))
    const written = Boolean(review && flags.write && !duplicate)
    if (written) changes.push({ file: taskFile(dir, taskId), row: { ts, ...review } })
    return { scope, taskId, ...review, written: written || Boolean(testResult?.written),
      duplicate: (!review || duplicate) && (!testResult || testResult.duplicate), ...(testResult && { testResult }) }
  })
  if (changes.length) appendReviews(changes)
  if (flags.batch) return { scope, results, written: changes.length > 0, duplicate: results.every((row) => row.duplicate) }
  if (flags.latest) {
    const options = details.filter((name) => flags[name] !== undefined).map((name) => `--${name} ${flags[name]}`)
    results[0].writeCommand = ['nebis feedback --scope', scope, '--task', first.id, `--${review.status}`, ...options, '--write'].join(' ')
  }
  return results[0]
}

function reviewText(result, zh) {
  const { taskId, written, duplicate, status, evidence, minutes, knowledgeId, testResult } = result
  const preview = result.writeCommand ? (zh ? '预览，请用下方命令保存' : 'Preview, use the command below to save')
    : (zh ? '预览，使用 --write 保存' : 'Preview, use --write to save')
  const action = duplicate ? (zh ? '已有相同记录' : 'Already recorded') : written ? (zh ? '已保存' : 'Recorded') : preview
  const label = zh ? { accepted: '验收通过', rejected: '拒绝', corrected: '纠正' }[status] : status
  const maintenance = result.maintenanceMinutes == null ? null : `${zh ? '维护' : 'Maintenance'} ${result.maintenanceMinutes} min`
  const proof = result.proofHash && (zh ? '已核验文件摘要' : 'File digest verified')
  const test = testResult && (zh ? `技术测试${testResult.status === 'passed' ? '通过' : '失败'}，不代表业务验收` : `Technical test ${testResult.status}, separate from acceptance`)
  return [action, taskId, label, evidence, minutes == null ? null : `${minutes} min`, maintenance, knowledgeId, proof, test].filter(Boolean).join('  ')
}

export function cmdFeedback(flags, args, cwd) {
  const review = parseFeedback(flags, args)
  const scope = resolvedScope(flags, cwd)
  const zh = chineseText(flags)
  let result
  try {
    const dir = taskDirectory(scope, cwd, 'feedback')
    if (!dir) die('No initialized store for feedback', 2)
    if (flags.pending) {
      result = pendingFeedback(scope, cwd, { sample: Number(flags.sample ?? 100) })
      if (result.total === null) die(result.warnings[0], 2)
      const heading = zh ? `待验收 ${result.total} 项，抽样 ${result.sample}%` : `${result.total} pending, ${result.sample}% sample`
      const lines = result.tasks.map((task) => [task.taskId, task.endedAt, task.tool, task.type,
        task.corrected && (zh ? '纠正后待验收' : 'After correction'), task.testResult && `test=${task.testResult.status}`].filter(Boolean).join('  '))
      return out(result, flags.json, [heading, ...lines, ...result.warnings].join('\n'))
    }
    // 写入与任务选择共用锁，防止两次提交同时把同一条反馈判作新增。
    const run = () => record(scope, cwd, dir, flags, review)
    result = flags.write ? withStoreLock(scope, run, { cwd }) : run()
  } catch { die('Unable to access local feedback history.', 1) }
  if (result.error) die(result.error, 2)
  const lines = (result.results ?? [result]).map((row) => reviewText(row, zh))
  if (result.writeCommand) lines.push(result.writeCommand)
  out(result, flags.json, lines.join('\n'))
}
