import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { findProjectRoot } from './scope.mjs'
import { taskDirectory, taskFile } from './boundaries.mjs'
import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { projectDigest } from './exposure-key.mjs'
import { chineseText } from './locale.mjs'
import { withStoreLock } from './store.mjs'
import { readSynced } from './sync.mjs'
import { buildTasks, validFeedback } from './tasks.mjs'
import { parseTestResult, readTestResult } from './test-results.mjs'
import { appendJsonl, sha256 } from './util.mjs'
import { activeReviewExperiment } from './experiment.mjs'
import { reviewHistory, reviewKind } from './review-sampling.mjs'

const statuses = ['accepted', 'rejected', 'corrected', 'skip', 'displayed']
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
  if (selected.length !== 1) die('feedback requires exactly one of --accepted, --rejected, --corrected or --skip', 2)
  if (flags.displayed) {
    if (!flags['review-token'] || !flags.write || [...details, 'proof', 'test-result'].some((key) => flags[key] !== undefined)) {
      die('Use --displayed --write only for a visible sampled card with --task and --review-token', 2)
    }
    return { status: 'displayed' }
  }
  if (flags.skip) {
    if (!flags['review-token'] || [...details, 'proof', 'test-result'].some((key) => flags[key] !== undefined)) {
      die('feedback --skip requires --task and --review-token without review details', 2)
    }
    return { status: 'skip', source: 'manual', evidence: 'user', minutes: null, knowledgeId: null }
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

// 只把有明确宿主标识的那一条入队记录交给回执核对。时间只用于排除过期记录。
function deliveryKey(group, endedAt, turns) {
  if (group.tool !== 'deepseek-harness' || group.source !== 'plugin') return null
  // 轮次在同一会话内必须只对应一个任务，且只能有一条交付记录。
  for (const row of [...group.prompts, ...group.rows]) {
    if (!row.turn) continue
    const key = `${group.session}:${row.turn}`
    const seen = turns.get(key) ?? { group, deliveries: 0 }
    if (seen.group !== group) seen.group = null
    if (row.source === 'plugin') seen.deliveries++
    turns.set(key, seen)
  }
  const rows = group.rows.filter((row) => row.ts === endedAt)
  if (rows.length !== 1) return null
  const [row] = rows
  if ((!row.taskHash && !row.turn) || !row.cwd || !path.isAbsolute(row.cwd)) return null
  if (!row.taskHash && group.prompts.length && !group.prompts.some((p) => p.turn === row.turn)) return null
  return { turn: row.turn && `${group.session}:${row.turn}`,
    hash: sha256(JSON.stringify([row.cwd, row.session, row.taskHash, row.turn, row.ts])) }
}

function projectTasks(scope, cwd, now) {
  const project = projectDigest(cwd)
  const tasks = []
  const turns = new Map()
  let experiment, studying
  try {
    const active = findProjectRoot(cwd) && activeReviewExperiment('project', cwd, now)
    studying = Boolean(active)
    experiment = scope === 'project' ? active : null
  } catch { return { error: 'Unable to verify the project experiment.' } }
  const days = loadConfig(cwd).QUEUE_RETENTION_DAYS
  const synced = readSynced(scope, cwd, { days, now })
  if (synced.warnings.length) return { error: 'Invalid synced usage. No feedback recorded.' }
  const { warnings } = buildTasks(scope, cwd, {
    now, days, synced: synced.rows, onlyProject: project,
    onTask(task, group) {
      if (group.project !== project) return
      // 人工验收和技术报告不改变任务的最近活动顺序。
      let at = Date.parse(task.startedAt)
      for (const rows of [group.prompts, group.rows, group.synced, group.claudeUsage ?? []]) {
        for (const row of rows) if (row.ts) at = Math.max(at, Date.parse(row.ts))
      }
      const endedAt = new Date(at).toISOString()
      // 同一毫秒内的新增活动、用量更正、测试结果变动也必须使旧确认失效。
      const activity = sha256(JSON.stringify([scope, project, task.id, group.prompts, group.rows, group.synced,
        group.claudeUsage, group.claudeCorrections, task.feedback]))
      const history = reviewHistory(scope, cwd, task.id, now)
      const skipped = history.rows.some((row) => row.status === 'skip' && row.activity === activity)
      const assignment = experiment?.assignment(task.id, group)
      const experimentId = assignment ? experiment.id : null
      const kind = reviewKind(task, experiment, assignment, history.rows)
      const reviewToken = sha256(JSON.stringify([activity, task, experimentId, kind, skipped]))
      const recheck = task.accepted === null && task.corrected === true &&
        (task.feedback.some((row) => row.status !== 'corrected') || group.rows.some((row) => typeof row.accepted === 'boolean'))
      const delivery = deliveryKey(group, endedAt, turns)
      tasks.push({ ...task, project, endedAt, reviewToken, recheck, skipped, activity, historyFile: history.file, displayFile: history.displayFile,
        delivery, bounded: group.prompts.length > 0, displayed: history.rows.some((row) => row.status === 'displayed' && row.experimentId === experimentId),
        reviewKind: kind, experimentId, sampleProbability: assignment?.reviewProbability ?? null })
    },
  })
  if (warnings.some((warning) => /host queue|boundaries|manual feedback|conflicting host|ambiguous task/.test(warning))) {
    return { error: 'Incomplete task history. No feedback recorded.' }
  }
  for (const task of tasks) {
    const delivery = task.delivery
    const seen = delivery?.turn && turns.get(delivery.turn)
    task.deliveryKey = delivery && (!seen || (seen.group && seen.deliveries === 1)) ? delivery.hash : null
    task.suggest = (task.bounded || !!task.deliveryKey) && (!studying || task.reviewKind === 'sample')
    // 新出现的轮次冲突或项目实验会使已绑定的用户库回执失效。
    if (delivery) task.reviewToken = sha256(JSON.stringify([task.reviewToken, task.deliveryKey, task.suggest]))
  }
  tasks.sort((a, b) => b.endedAt.localeCompare(a.endedAt) || a.id.localeCompare(b.id))
  return { tasks, warnings }
}

export function pendingFeedback(scope, cwd, { sample = 100, now = Date.now() } = {}) {
  if (!Number.isInteger(sample) || sample < 1 || sample > 100) throw new RangeError('Invalid sample percentage.')
  const report = projectTasks(scope, cwd, now)
  if (report.error) return { scope, total: null, sample, tasks: [], review: null, warnings: [report.error] }
  const pending = report.tasks.filter((task) => task.accepted === null && !task.skipped)
  const candidates = pending.filter((task) => task.suggest)
  const featured = candidates.find((task) => task.recheck) ?? candidates[0]
  if (featured && featured !== pending[0]) pending.unshift(...pending.splice(pending.indexOf(featured), 1))
  // --sample 只过滤当前视图，不改变实验分配时锁定的概率，也不触发补抽。
  const tasks = pending.filter((task) => parseInt(task.id.slice(0, 8), 16) % 100 < sample)
    .map(({ id, project, tool, type, startedAt, endedAt, corrected, testResult, reviewToken, reviewKind, sampleProbability, recheck, deliveryKey, suggest }) =>
      ({ taskId: id, project, tool, type, startedAt, endedAt, corrected, reviewToken, testResult: testResult ?? null,
        reviewKind, sampleProbability, recheck, deliveryKey: suggest ? deliveryKey : null, featured: featured?.id === id }))
  const card = tasks.find((task) => task.featured)
  let review = null
  if (card) {
    const { tokens, humanMinutes, knowledgeIds, readIds, adoptedIds } = featured
    const base = `nebis feedback --scope ${scope} --task ${card.taskId} --review-token ${card.reviewToken}`
    const previewCommands = Object.fromEntries(['accepted', 'corrected', 'rejected', 'skip'].map((key) => [key, `${base} --${key}`]))
    const syncPreview = scope === 'project' && card.tool === 'zcode' && tokens === null
      ? 'nebis sync --tool zcode --db "<local-file>" --scope project' : null
    review = { ...card, tokens, humanMinutes, knowledgeIds, readIds, adoptedIds, previewCommands, syncPreview }
  }
  return { scope, total: pending.length, sample, tasks, review, warnings: report.warnings }
}


// 交互式验收：只处理 today 突出的那一项。展示、选判定、再确认才写；令牌失效仍会拒绝。
export async function reviewPendingInteractively(scope, cwd, { zh = false } = {}) {
  const t = (cn, en) => zh ? cn : en
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    die(t('交互式验收需要终端。可先用 today 显示的预览命令，核对后加 --write 保存。',
      'Interactive review needs a terminal. Use the preview command shown by today and add --write to save.'), 2)
  }
  const pending = pendingFeedback(scope, cwd)
  if (pending.total === null) die(pending.warnings[0] ?? 'Pending tasks unavailable', 2)
  const card = pending.review
  if (!card) { process.stdout.write(`${t('没有待验收任务。', 'No pending reviews.')}\n`); return null }
  const unknown = t('未知', 'unknown')
  process.stdout.write([
    `${t('待核对', 'Pending review')} · ${card.project} · ${card.tool} · ${card.type} · ${card.endedAt} · ${card.taskId}`,
    `${t('人工干预分钟', 'Human minutes')} ${card.humanMinutes ?? unknown} · Token ${card.tokens ?? unknown}`,
    t('只记录这一项，其他待验收任务保持不变。判定后还需确认才写入。',
      'Only this task is recorded; other pending reviews stay untouched. You still confirm before anything is saved.'),
  ].join('\n') + '\n')
  // 逐行读取并缓冲：输入在问题提出前到达也不会丢行；输入结束时按取消处理。
  const prompt = createInterface({ input: process.stdin, output: process.stdout, terminal: false })
  const lines = prompt[Symbol.asyncIterator]()
  const ask = async (text) => {
    process.stdout.write(text)
    const { value, done } = await lines.next()
    return done ? null : String(value)
  }
  try {
    let status = null
    const verdicts = { a: 'accepted', accepted: 'accepted', c: 'corrected', corrected: 'corrected', r: 'rejected', rejected: 'rejected', s: 'skip', skip: 'skip' }
    for (let attempt = 0; attempt < 3 && status === null; attempt++) {
      const line = await ask(t('判定 [a]通过 / [c]需纠正 / [r]未通过 / [s]跳过，直接回车取消： ',
        'Verdict [a]accepted / [c]corrected / [r]rejected / [s]skip, Enter to cancel: '))
      if (line === null) return null
      const answer = line.trim().toLowerCase()
      if (answer === '') return null
      status = verdicts[answer] ?? null
      if (status === null) process.stdout.write(`${t('未识别的判定。', 'Unknown verdict.')}\n`)
    }
    if (status === null) return null
    let minutes = null
    if (status !== 'skip') {
      for (let attempt = 0; attempt < 3; attempt++) {
        const line = await ask(t('实际人工干预分钟（可留空）： ', 'Measured human minutes (optional): '))
        if (line === null) return null
        const raw = line.trim()
        if (raw === '') break
        if (/^\d+(?:\.\d+)?$/.test(raw) && Number.isFinite(Number(raw)) && Number(raw) <= Number.MAX_SAFE_INTEGER) { minutes = Number(raw); break }
        process.stdout.write(`${t('请输入非负数字，或留空跳过。', 'Enter a nonnegative number, or leave blank.')}\n`)
      }
    }
    const label = zh ? { accepted: '验收通过', rejected: '未通过', corrected: '需纠正', skip: '跳过（验收保持未知）' }[status] : status
    const line = await ask(t(
      `将保存：${card.taskId} · ${label}${minutes === null ? '' : ` · ${minutes} 分钟`}。确认写入？[y/N] `,
      `About to save: ${card.taskId} · ${label}${minutes === null ? '' : ` · ${minutes} min`}. Write? [y/N] `))
    if (line === null || !/^y(es)?$/.test(line.trim().toLowerCase())) return null
    const flags = { scope, task: card.taskId, 'review-token': card.reviewToken, [status]: true, write: true }
    if (minutes !== null) flags.minutes = String(minutes)
    const review = parseFeedback(flags, [])
    const dir = taskDirectory(scope, cwd, 'feedback')
    const result = withStoreLock(scope, () => record(scope, cwd, dir, flags, review), { cwd })
    if (result.error) die(result.error, 2)
    process.stdout.write(`${reviewText(result, zh)}\n`)
    return result
  } finally {
    prompt.close()
  }
}

export function reviewGuide(card, zh) {
  if (!card) return []
  const t = (cn, en) => zh ? cn : en
  const unknown = t('未知', 'unknown')
  const lines = [
    `${t('可选核对', 'Optional review')} · ${card.project} · ${card.tool} · ${card.type} · ${card.endedAt} · ${card.taskId}`,
    `${t('人工干预分钟', 'Human minutes')} ${card.humanMinutes ?? unknown} · Token ${card.tokens ?? unknown}`,
    t('预览示例，可改用 --corrected、--rejected 或 --skip。非跳过时可加 --minutes 记录实际干预分钟，核对后再保存。',
      'Preview example. Choose --corrected, --rejected or --skip as appropriate. Optionally add --minutes for measured intervention time unless skipping. Confirm separately.'),
    card.previewCommands.accepted,
  ]
  const versions = [...new Set([...card.knowledgeIds, ...card.readIds])]
  if (versions.length) {
    lines.push(`${t('可核对的经验', 'Versions to check')} ${versions.join(', ')} · ${t('已核验采用', 'Verified adoption')} ${card.adoptedIds.join(', ') || unknown}`)
    lines.push(t('如确实采用，预览时附上版本与本地凭证', 'For actual adoption, include the version and local proof in the preview') +
      ` · --knowledge ${versions[0]} --evidence test --proof proof.json`)
  }
  if (card.syncPreview) lines.push(t('可选同步当前项目 ZCode 根会话及子请求的用量元数据。自行指定数据库预览，确认后加 --write 导入，再刷新验收。',
    'Optional ZCode usage metadata for project root sessions and child requests. Select a database to preview, add --write to import, then refresh the review.'), card.syncPreview)
  return lines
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
  if (flags.latest && ((!first.bounded && !first.deliveryKey) || first.skipped || first.accepted !== null)) {
    return { error: 'No stable pending delivery. Choose an explicit --task.' }
  }
  if (flags['review-token'] && (first.skipped || first.accepted !== null || first.reviewToken !== flags['review-token'])) {
    return { error: 'Pending task changed. Refresh the review before submitting feedback.' }
  }
  if (flags.displayed) {
    if (!first.experimentId || first.reviewKind !== 'sample') return { error: 'Only sampled cards can confirm display.' }
    if (!first.displayed) appendReviews([{ file: first.displayFile, row: { ts, status: 'displayed', kind: 'sample',
      experimentId: first.experimentId, activity: first.activity } }])
    return { scope, taskId: first.id, status: 'displayed', written: !first.displayed, duplicate: first.displayed }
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
    if (written && review.status !== 'skip') changes.push({ file: taskFile(dir, taskId), row: { ts, ...review } })
    if (written && (review.status === 'skip' || task.experimentId)) {
      const kind = task.reviewKind === 'sample' && !flags['review-token'] ? 'other' : task.reviewKind
      changes.push({ file: task.historyFile, row: { ts, status: review.status, kind,
        experimentId: task.experimentId, activity: task.activity } })
    }
    return { scope, taskId, ...review, written: written || Boolean(testResult?.written),
      duplicate: (!review || duplicate) && (!testResult || testResult.duplicate), ...(testResult && { testResult }) }
  })
  if (changes.length) appendReviews(changes)
  if (flags.batch) return { scope, results, written: changes.length > 0, duplicate: results.every((row) => row.duplicate) }
  if (!flags.write && (flags.latest || flags['review-token']) && !flags.proof && !flags['test-result']) {
    const options = details.filter((name) => flags[name] !== undefined).map((name) => `--${name} ${flags[name]}`)
    results[0].writeCommand = ['nebis feedback --scope', scope, '--task', first.id, '--review-token', first.reviewToken, `--${review.status}`, ...options, '--write'].join(' ')
  }
  return results[0]
}

function reviewText(result, zh) {
  const { taskId, written, duplicate, status, evidence, minutes, knowledgeId, testResult } = result
  const preview = result.writeCommand ? (zh ? '预览，请用下方命令保存' : 'Preview, use the command below to save')
    : (zh ? '预览，使用 --write 保存' : 'Preview, use --write to save')
  const action = duplicate ? (zh ? '已有相同记录' : 'Already recorded') : written ? (zh ? '已保存' : 'Recorded') : preview
  const label = zh ? { accepted: '验收通过', rejected: '未通过', corrected: '需纠正', skip: '跳过，验收保持未知' }[status] : status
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
      const lines = result.tasks.map((task) => [task.featured && (zh ? '优先' : 'Featured'), task.taskId, task.endedAt, task.tool, task.type,
        task.reviewKind === 'sample' && (zh ? '实验随机抽样' : 'Random sample'),
        task.reviewKind === 'diagnostic' && (zh ? '单独诊断' : 'Diagnostic'),
        task.recheck && (zh ? '重新核对' : 'Recheck'), task.corrected && (zh ? '纠正后待验收' : 'After correction'),
        task.testResult && `test=${task.testResult.status}`].filter(Boolean).join('  '))
      return out(result, flags.json, [heading, ...reviewGuide(result.review, zh), ...lines, ...result.warnings].join('\n'))
    }
    // 写入与任务选择共用锁，防止两次提交同时把同一条反馈判作新增。
    const run = () => record(scope, cwd, dir, flags, review)
    result = flags.write ? withStoreLock(scope, run, { cwd }) : run()
  } catch { die('Unable to access local feedback history.', 1) }
  if (result.error) die(result.error, 2)
  if (flags.displayed) return out(result, flags.json, `${zh ? '已确认展示' : 'Display confirmed'} · ${result.taskId}`)
  const lines = (result.results ?? [result]).map((row) => reviewText(row, zh))
  if (result.writeCommand) lines.push(result.writeCommand)
  out(result, flags.json, lines.join('\n'))
}
