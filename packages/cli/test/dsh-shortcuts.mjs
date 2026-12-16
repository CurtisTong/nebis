import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createShortcuts } from '../../dsh/shortcuts.js'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-shortcuts-')))
const home = path.join(temp, 'home')
const project = path.join(temp, 'project')
const env = { ...process.env, HOME: home, USERPROFILE: home }
delete env.DSH_PROFILE_DIR
delete env.NEBIS_TEAM_DIR
const tool = 'deepseek-harness'
const calls = []
function kernel(scope, cwd) {
  return async (args) => {
    calls.push(args)
    const child = spawnSync(process.execPath, [cli, ...args, '--scope', scope, '--json'], { cwd, env, encoding: 'utf8' })
    assert.ifError(child.error)
    assert(child.stdout, child.stderr)
    const value = JSON.parse(child.stdout)
    return { ok: !value.error, value, code: child.status, error: value.error }
  }
}
function ok(result) {
  assert.equal(result.ok, true, result.error)
  return result.value
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data) + '\n')
}
const skill = (name, tier = 'core', body = '测试内容') =>
  `---\nname: ${name}\ndescription: Shortcut fixture\ntier: ${tier}\n---\n\n${body}\n`
const root = path.join(home, '.nebis')
const target = path.join(home, '.dsh', 'skills')
const memoryFile = path.join(root, 'memory.jsonl')
const id = 'p-20261215-001'
const ts = new Date().toISOString()
const memory = { id: 'm-one', proposal: id, claim: 'Use the violet cache', ts, status: 'merged', kind: 'fact' }
const run = kernel('user', home)
const actions = createShortcuts({ run, scope: 'user' })
const writes = () => calls.filter((args) => args.includes('--write')).length

try {
  fs.mkdirSync(home)
  fs.mkdirSync(project)
  ok(await run(['init']))
  write(path.join(root, 'counter.json'), { n: 2 })
  write(path.join(root, 'queue', `${ts.slice(0, 10)}.jsonl`), {
    ts, session: 'shortcut', tool, source: 'plugin', signals: [{ type: 'S1', step: 1 }], outcome: 'failed',
  })
  const today = ok(await actions.today('zh'))
  assert.equal(today.counter, 2)
  assert.equal(today.learnable, 1)
  assert.equal(today.degraded, false)
  assert.equal(today.batch, null)
  assert.equal(fs.existsSync(path.join(root, 'batch.json')), false)
  const old = createShortcuts({ scope: 'user', run: async (args) => args[0] === 'today'
    ? { ok: false, error: 'unknown command', code: 2 } : run(args) })
  const partial = ok(await old.today('en'))
  assert.equal(partial.degraded, true)
  assert.equal(partial.tasks, null)
  assert.equal(partial.counter, 2)
  const doctor = ok(await actions.doctor('zh'))
  assert.equal(doctor.verdict, 'live')
  assert.equal(doctor.recorded, 1)
  assert.equal(doctor.lastSeen, ts)

  write(memoryFile, memory)
  const count = calls.length
  for (const query of ['', null, ['--write'], ' --scope', '-h', '--', 'a\0b', 'x'.repeat(1001)]) {
    assert.equal((await actions.search(query)).ok, false)
  }
  for (const [ref, reason] of [['--all', '理由'], [id, ''], [id, '--force'], [id, 'a\nb'], [id, 'x'.repeat(501)]]) {
    assert.equal((await actions.rollback(ref, reason)).ok, false)
  }
  assert.equal(calls.length, count)
  const hits = ok(await actions.search('violet cache --write', '--version')).hits
  assert.equal(hits[0].name, memory.id)
  assert.equal(hits[0].scope, 'user')
  assert.equal(hits[0].text, memory.claim)

  const source = path.join(root, 'skills', 'quick', 'SKILL.md')
  write(source, skill('quick'))
  const generated = path.join(root, 'skills', 'nebis-memory', 'SKILL.md')
  const linked = path.join(target, 'nebis-memory')
  write(linked, '保留原文件')
  const blocked = ok(await actions.preview())
  assert.equal(blocked.token, null)
  assert.equal(blocked.conflicts[0].dest, linked)
  assert.equal((await actions.apply(null)).ok, false)
  assert.equal(fs.readFileSync(linked, 'utf8'), '保留原文件')
  fs.unlinkSync(linked)
  const first = ok(await actions.preview())
  assert.equal(first.memory.entries, 1)
  assert.deepEqual(first.changes.map((item) => item.dest).sort(), [generated, linked, path.join(target, 'quick')].sort())
  assert.equal(fs.existsSync(generated), false)
  write(source, skill('quick', 'core', '新版'))
  assert.equal((await actions.apply(first.token)).ok, false)
  const second = ok(await actions.preview())
  write(memoryFile, { ...memory, claim: 'Use the amber cache' })
  assert.equal((await actions.apply(second.token)).ok, false)
  const third = ok(await actions.preview())
  const quick = path.join(target, 'quick')
  write(quick, '用户文件')
  assert.equal((await actions.apply(third.token)).ok, false)
  assert.equal(ok(await actions.preview()).conflicts[0].dest, quick)
  assert.equal(fs.readFileSync(quick, 'utf8'), '用户文件')
  assert.equal(writes(), 0)
  fs.unlinkSync(quick)
  // 模拟旧内核误报成功、部分链接未写入、写入后仍有待处理项。
  for (const scenario of ['dry-run', 'partial', 'stale']) {
    const incomplete = createShortcuts({ scope: 'user', run: async (args) => {
      if (!args.includes('--write')) return run(args)
      const value = ok(await run(['export', '--tool', tool]))
      if (scenario !== 'dry-run') {
        value.dryRun = false
        value.memory.written = true
        value.plans[0].applied = scenario === 'stale'
        value.plans.push({ target: tool, skill: 'nebis-memory', action: 'create', applied: true,
          source: path.dirname(generated), dest: linked })
      }
      return { ok: true, value }
    } })
    const token = ok(await incomplete.preview()).token
    assert.equal((await incomplete.apply(token)).ok, false)
    assert.equal(fs.existsSync(generated), false)
  }
  const ready = ok(await actions.preview())
  const check = ok(await actions.preview({ issueToken: false }))
  assert.equal(check.token, null)
  assert.deepEqual(check.changes, ready.changes)
  assert.equal(ok(await actions.apply(ready.token)).applied, 3)
  assert.equal((await actions.apply(ready.token)).ok, false)
  assert.equal(ok(await actions.preview()).token, null)
  assert.equal(fs.realpathSync(quick), path.dirname(source))
  assert.match(fs.readFileSync(path.join(linked, 'SKILL.md'), 'utf8'), /amber/)
  assert.equal(fs.existsSync(path.join(home, '.agents')), false)
  assert.equal(fs.existsSync(path.join(project, '.dsh')), false)

  write(memoryFile, memory)
  const update = ok(await actions.preview())
  assert.deepEqual(update.changes.map(({ dest, action }) => [dest, action]), [[generated, 'update']])
  assert.equal(ok(await actions.apply(update.token)).applied, 1)
  assert.match(fs.readFileSync(generated, 'utf8'), /violet/)
  write(memoryFile, '')
  const extra = path.join(path.dirname(generated), 'manual.txt')
  write(extra, '手动添加的文件')
  const protectedRemoval = ok(await actions.preview())
  assert.equal(protectedRemoval.token, null)
  assert.equal(protectedRemoval.conflicts[0].dest, path.dirname(generated))
  fs.unlinkSync(extra)
  const removal = ok(await actions.preview())
  assert.equal(removal.changes.filter((item) => item.action === 'remove').length, 2)
  assert.equal(ok(await actions.apply(removal.token)).applied, 2)
  assert.equal(fs.lstatSync(linked, { throwIfNoEntry: false }), undefined)

  const projectRun = kernel('project', project)
  const local = createShortcuts({ run: projectRun, scope: 'project' })
  ok(await projectRun(['init']))
  const domain = path.join(project, '.nebis', 'skills', 'review', 'SKILL.md')
  write(domain, skill('review', 'domain'))
  const index = ok(await local.preview())
  assert.equal(index.changes.length, 2)
  assert(index.changes.every((item) => item.skill === 'nebis-index' && item.dest.startsWith(project)))
  ok(await local.apply(index.token))
  fs.unlinkSync(domain)
  const prune = ok(await local.preview())
  assert.equal(prune.changes.length, 2)
  ok(await local.apply(prune.token))

  write(memoryFile, memory)
  const merged = path.join(root, 'proposals', 'merged', `${id}.json`)
  const proposal = { id, status: 'merged', scope: 'memory', action: 'add', memoryId: memory.id, claim: memory.claim }
  for (const patch of [{ scope: 'skill' }, { action: 'amend' }, { action: 'retire' }, { memoryId: 'gone' }, { status: 'pending' }]) {
    write(merged, { ...proposal, ...patch })
    assert.equal((await actions.rollback(id, '拒绝')).ok, false)
  }
  write(merged, proposal)
  write(memoryFile, { ...memory, status: 'superseded' })
  assert.equal((await actions.rollback(id, '拒绝')).ok, false)
  assert(!calls.some((args) => args[1] === 'rollback'))
  write(memoryFile, memory)
  assert.deepEqual(ok(await actions.rollback(id, '过期信息', 'zh')), { id, rolledBack: true })
  assert.equal(JSON.parse(fs.readFileSync(memoryFile, 'utf8')).status, 'rolled_back')
  const moved = path.join(root, 'proposals', 'rolled_back', `${id}.json`)
  assert.equal(JSON.parse(fs.readFileSync(moved, 'utf8')).reason, '过期信息')
  assert.equal((await actions.rollback(id, '重复')).ok, false)
  assert(!calls.some((args) => ['reflect', 'publish'].includes(args[0])))
  for (const args of calls.filter((args) => args.includes('--write'))) {
    assert.deepEqual(args, ['export', '--tool', tool, '--write'])
  }
  // 用真实项目验证预览零写入、两次确认竞争、过期、跨项目和纠正后再次验收。
  const queue = path.join(project, '.nebis', 'queue', `${ts.slice(0, 10)}.jsonl`)
  write(queue, { ts, session: 'secret-session', project: path.basename(project), tool, source: 'plugin', signals: [] })
  let clock = 0
  const review = createShortcuts({ run: projectRun, scope: 'project', now: () => clock })
  const userPanel = createShortcuts({ scope: 'user', taskProject: 'fixture', run: async ([cmd]) => ({ ok: true,
    value: cmd === 'today' ? { scope: 'user', pending: { total: 99 } } : {} }),
    runFeedback: async () => ({ ok: true, value: { scope: 'user', total: 1,
      tasks: [{ taskId: '1'.repeat(24), type: 'review', tool: 'deepseek-harness' }] } }) })
  assert.equal(ok(await userPanel.today('zh')).pending, 1)
  assert.equal(ok(await userPanel.pending()).tasks[0].type, 'review')
  const homeRun = async ([cmd]) => ({ ok: true, value: cmd === 'today' ? { scope: 'user', pending: { total: 2 } } : {} })
  const homePanel = createShortcuts({ scope: 'user', run: homeRun })
  assert.equal(ok(await homePanel.today('zh')).pending, 2)
  const unavailable = createShortcuts({ scope: 'user', run: homeRun, taskProject: 'offline',
    runFeedback: async () => ({ ok: false, error: 'unavailable' }) })
  assert.equal(ok(await unavailable.today('zh')).pending, null, '独立目录读取失败时不能套用主目录数字')
  const reminderDir = path.join(temp, 'reminders')
  let kind = 'sample'
  let day = new Date(2026, 0, 1, 12).getTime()
  const window = () => createShortcuts({ scope: 'project', now: () => day, reminderDir,
    run: async () => ({ ok: true, value: { scope: 'project', pending: { total: 1,
      recent: [{ taskId: 'a'.repeat(24), reviewToken: 'b'.repeat(64), reviewKind: kind, featured: true, prompt: 'private' }] } } }) })
  const reminders = await Promise.all([window().today(), window().today()])
  assert.equal(reminders.filter((result) => ok(result).reminder).length, 1)
  assert.doesNotMatch(JSON.stringify(reminders), /private/)
  day += 86400000
  kind = 'diagnostic'
  assert.equal(ok(await window().today()).reminder, null)
  kind = 'routine'
  assert.equal(ok(await window().today()).reminder.reviewKind, kind)
  assert.equal(ok(await window().today()).reminder, null)
  const list = ok(await review.pending())
  assert.equal(list.tasks.length, 1)
  const [{ taskId, reviewToken }] = list.tasks
  assert.match(reviewToken, /^[a-f0-9]{64}$/)
  assert.doesNotMatch(JSON.stringify(list), /secret-session|nebis-shortcuts-/)
  const file = path.join(project, '.nebis', 'stats', 'feedback', `${taskId}.jsonl`)
  const preview = (status, token = reviewToken) => review.feedbackPreview(taskId, status, token)
  const beforeInvalid = calls.length
  for (const args of [[taskId, '--write', reviewToken], ['../test', 'accepted', reviewToken], [taskId, 'accepted', ['--write']]]) {
    assert.equal((await review.feedbackPreview(...args)).ok, false)
  }
  assert.equal(calls.length, beforeInvalid)
  assert.equal((await actions.feedbackPreview(taskId, 'accepted', reviewToken)).ok, false)
  const expired = ok(await preview('rejected'))
  clock += 300_000
  assert.equal((await review.feedbackConfirm(expired.token)).ok, false)
  const stale = ok(await preview('accepted'))
  const correction = ok(await preview('corrected'))
  assert.equal(fs.existsSync(file), false)
  const race = await Promise.all([review.feedbackConfirm(correction.token), review.feedbackConfirm(correction.token)])
  assert.equal(race.filter((answer) => answer.ok).length, 1)
  assert.equal((await review.feedbackConfirm(stale.token)).ok, false)
  assert.equal((await preview('accepted')).ok, false)
  const [updated] = ok(await review.pending()).tasks
  assert.equal(updated.corrected, true)
  assert.notEqual(updated.reviewToken, reviewToken)
  const pass = ok(await preview('accepted', updated.reviewToken))
  assert.equal(ok(await review.feedbackConfirm(pass.token)).taskId, taskId)
  assert.deepEqual(ok(await review.pending()).tasks, [])
  assert.deepEqual(fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).status), ['corrected', 'accepted'])
  assert(calls.filter((args) => args[0] === 'feedback' && args.includes('--write')).every((args) =>
    args[1] === '--task' && args[2] === taskId && args[4] === '--review-token' && args.length === 7))
  const versions = ok(await actions.knowledge()).versions
  assert(versions.some((row) => row.knowledgeId.startsWith('skill:quick@')))
  assert.doesNotMatch(JSON.stringify(versions), /secret-session|nebis-shortcuts-|violet|command/)
  console.log('DSH 快捷操作测试通过')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

// 插件与 CLI 混装时按旧能力静默降级，用户只会看到“没有数据”。自检要点名两版。
{
  const plugin = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../dsh/package.json', import.meta.url)), 'utf8')).version
  const panel = (kernel) => createShortcuts({ scope: 'user', run: async (args) => {
    if (args[0] === 'status') return { ok: true, value: { scope: 'user', version: kernel, counters: { user: { n: 0 } }, config: {} } }
    if (args[0] === 'doctor') return { ok: true, value: { adapters: [{ id: 'deepseek-harness', status: 'live', verdict: 'live', recorded: 1, packageVersion: kernel }] } }
    return { ok: true, value: { scope: 'user', tasks: { tasks: 0 }, pending: { total: 0, recent: [] }, warnings: [] } }
  } })
  const matching = ok(await panel(plugin).today())
  assert.deepEqual([matching.versionMismatch, matching.pluginVersion, matching.kernelVersion], [false, plugin, plugin])
  assert.equal(ok(await panel(plugin).doctor()).versionMismatch, false)
  for (const kernel of ['9.9.9', '0.5.1']) {
    const day = ok(await panel(kernel).today())
    assert.deepEqual([day.versionMismatch, day.pluginVersion, day.kernelVersion], [true, plugin, kernel])
    assert.equal(ok(await panel(kernel).doctor()).versionMismatch, true)
  }
  const unknown = ok(await panel(undefined).today())
  assert.deepEqual([unknown.versionMismatch, unknown.kernelVersion], [false, null])
  assert.equal(ok(await panel(undefined).doctor()).versionMismatch, false)
  console.log('DSH 版本一致性自检通过')
}
