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
import { appendJsonl } from './util.mjs'

const statuses = ['accepted', 'rejected', 'corrected']
const allowed = [...statuses, 'scope', 'json', 'locale', 'task', 'minutes', 'purpose', 'maintenance', 'proof', 'evidence', 'knowledge', 'write']

// 两个路径都相对项目根目录，逐级检查，禁止符号链接、硬链接和特殊文件。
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
    if (json) {
      if (fs.fstatSync(fd).size > 65536) throw new Error()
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
  const selected = statuses.filter((status) => flags[status] === true)
  if (args.length || Object.entries(flags).some(([name, value]) => value !== false && value !== undefined && !allowed.includes(name)) ||
      [...statuses, 'write'].some((name) => flags[name] !== undefined && typeof flags[name] !== 'boolean') || selected.length !== 1) {
    die('feedback requires exactly one of --accepted, --rejected or --corrected', 2)
  }
  if (flags.scope !== undefined && !['project', 'user'].includes(flags.scope)) die('feedback requires project or user scope', 2)
  if (flags.task !== undefined && (typeof flags.task !== 'string' || !/^[a-f0-9]{24}$/.test(flags.task))) {
    die('feedback requires a complete --task id from tasks', 2)
  }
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

function record(scope, cwd, dir, flags, review) {
  const now = Date.now()
  const project = projectDigest(cwd)
  const matches = []
  const days = loadConfig(cwd).QUEUE_RETENTION_DAYS
  const synced = readSynced(scope, cwd, { days, now })
  if (synced.warnings.length) return { error: 'Invalid synced usage. No feedback recorded.' }
  const { warnings } = buildTasks(scope, cwd, {
    now, days, synced: synced.rows,
    onTask(task, group) {
      if (group.project === project && (!flags.task || task.id === flags.task)) matches.push(task)
    },
  })
  if (warnings.some((warning) => /host queue|boundaries|manual feedback|conflicting host|ambiguous task/.test(warning))) {
    return { error: 'Incomplete task history. No feedback recorded.' }
  }
  if (!matches.length) return { error: 'No matching task in this project. Check tasks for retained ids.' }
  if (matches.length > 1) return { error: 'Ambiguous task. Choose one with --task from tasks.' }
  const [{ id: taskId, feedback }] = matches
  if (flags.proof !== undefined) {
    review.proofHash = proofFor(cwd, flags.proof, matches[0], review.knowledgeId)
    if (!review.proofHash) return { error: 'Invalid proof or unmatched knowledge version. No feedback recorded.' }
  }
  const last = feedback.at(-1)
  const duplicate = Boolean(last && Object.keys(last).length === Object.keys(review).length + 1 &&
    Object.entries(review).every(([name, value]) => last[name] === value))
  const written = flags.write === true && !duplicate
  if (written) appendJsonl(taskFile(dir, taskId), { ts: new Date(now).toISOString(), ...review })
  return { scope, taskId, ...review, written, duplicate }
}

export function cmdFeedback(flags, args, cwd) {
  const review = parseFeedback(flags, args)
  const scope = resolvedScope(flags, cwd)
  let result
  try {
    const dir = taskDirectory(scope, cwd, 'feedback')
    if (!dir) die('No initialized store for feedback', 2)
    // 写入与任务选择共用锁，防止两次提交同时把同一条反馈判作新增。
    const run = () => record(scope, cwd, dir, flags, review)
    result = flags.write ? withStoreLock(scope, run, { cwd }) : run()
  } catch { die('Unable to access local feedback history.', 1) }
  if (result.error) die(result.error, 2)
  const { taskId, written, duplicate, status, evidence, minutes, knowledgeId } = result
  const zh = chineseText(flags)
  const action = zh ? (duplicate ? '已有相同反馈' : written ? '已记录人工反馈' : '预览人工反馈，使用 --write 保存')
    : (duplicate ? 'Already recorded' : written ? 'Recorded manual feedback' : 'Preview manual feedback, use --write to save')
  const label = zh ? { accepted: '验收通过', rejected: '拒绝', corrected: '纠正' }[status] : status
  const maintenance = result.maintenanceMinutes == null ? null : `${zh ? '维护' : 'Maintenance'} ${result.maintenanceMinutes} min`
  const proof = result.proofHash && (zh ? '已核验文件摘要' : 'File digest verified')
  out(result, flags.json, [action, taskId, label, evidence, minutes === null ? null : `${minutes} min`, maintenance, knowledgeId, proof].filter(Boolean).join('  '))
}
