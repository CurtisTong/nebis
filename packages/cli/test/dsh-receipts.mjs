import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { apply } from '../../dsh/index.js'
import { PANEL_ROUTES } from '../../dsh/panel.js'
import { readQueue } from '../src/store.mjs'
import { pendingFeedback } from '../src/feedback.mjs'
import { hostIdDigest } from '../src/record.mjs'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-dsh-receipts-')))
const home = path.join(tmp, 'home')
const project = path.join(tmp, 'project')
for (const dir of [home, project, path.join(project, '.git')]) fs.mkdirSync(dir)
process.env.HOME = process.env.USERPROFILE = home
delete process.env.DSH_PROFILE_DIR
delete process.env.NEBIS_TEAM_DIR
delete process.env.NEBIS_DEBUG
process.chdir(project)
const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const session = { header: { id: 'private-session', cwd: project } }

function host(options = {}) {
  const handlers = {}, routes = {}
  const dispose = apply({
    on(key, handler) { handlers[key] = handler },
    inject([name], install) {
      if (name !== 'connection') return
      install({
        effect(fn, label) { if (label !== 'nebis: store watcher') fn() },
        connection: { fetch: { register({ path, fetch }) { routes[path] = fetch } } },
      })
    },
  }, { command: process.execPath, commandArgs: [cli], panel: { root: path.join(home, '.nebis') }, ...options })
  const event = (type, data = {}, source = session) => {
    assert.equal(handlers['session/event'](source, { type, data }), undefined)
  }
  const read = async () => (await (await routes[PANEL_ROUTES.revision]()).json()).value.receipt
  const wait = async (predicate) => {
    const until = Date.now() + 5000
    do {
      const receipt = await read()
      if (predicate(receipt)) return receipt
      await delay(10)
    } while (Date.now() < until)
    assert.fail(JSON.stringify(await read()))
  }
  const request = async (op, args = {}) => (await routes[PANEL_ROUTES.shortcut](new Request('http://localhost/api/nebis/shortcut', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, ...args }),
  }))).json()
  return { dispose, event, read, wait, request }
}

try {
  const h = host()
  const initial = await h.read()
  assert.equal(initial.status, 'waiting')
  assert.equal(initial.at, null)
  assert.equal(initial.missing, null)
  h.event('turn/start', { turn: 1 })
  h.event('turn/end', { turn: 1 })
  assert.equal((await h.read()).status, 'skipped')
  assert.equal((await h.read()).reason, 'clean')
  assert.equal((await h.read()).first, null)
  h.event('turn/start', { turn: 2 })
  h.event('turn/start', { turn: 3 })
  h.event('user/message', { text: 'private prompt' })
  h.event('turn/end', { turn: 3, accepted: false })
  assert.equal((await h.read()).status, 'recording')
  const written = await h.wait((r) => r.status === 'recorded' && r.first?.status === 'recorded')
  assert.ok(Number.isFinite(Date.parse(written.at)))
  assert.equal(written.first.id, written.id)
  assert.equal(written.skipped, 1)
  assert.equal(written.missing, 1)
  assert.doesNotMatch(JSON.stringify(written), /private|project/)
  const rows = readQueue('user', undefined, { cwd: home })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ts, written.first.receivedAt)
  assert.equal(rows[0].accepted, false)
  h.event('user/message', { text: 'next' })
  assert.equal((await h.read()).status, 'waiting')
  h.event('turn/end', {}, {})
  assert.equal((await h.read()).status, 'unknown')
  h.dispose()

  const direct = host({ alwaysRecord: true })
  for (const turn of [4, 5]) {
    direct.event('turn/start', { turn })
    direct.event('turn/end', { turn })
    await direct.wait((r) => r.status === 'recorded')
  }
  const reviews = pendingFeedback('user', project)
  assert.equal(reviews.tasks.length, 2, JSON.stringify(reviews))
  assert.notEqual(reviews.tasks[0].taskId, reviews.tasks[1].taskId)
  direct.event('turn/end', { turn: 6, taskId: 'host-task' })
  await direct.wait((r) => r.status === 'recorded')
  const assigned = readQueue('user', undefined, { cwd: home }).at(-1)
  assert.equal(assigned.taskHash, hostIdDigest('host-task'))
  assert.equal(assigned.turn, hostIdDigest(6))
  direct.dispose()

  // 导出先完成，写入回包却晚于登录页。用文件闸门控制顺序，避免依赖计时。
  const gate = path.join(tmp, 'release')
  const wrapper = path.join(tmp, 'delay.cjs')
  fs.writeFileSync(wrapper, `
    const fs = require('node:fs')
    const input = fs.readFileSync(0)
    const result = require('node:child_process').spawnSync(process.execPath, process.argv.slice(2), { input })
    if (result.status) process.exit(result.status)
    if (input.length && JSON.parse(input).task_id === 'export') {
      fs.writeFileSync(${JSON.stringify(gate + '.ready')}, '')
      while (!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
    process.stdout.write(result.stdout)
  `)
  const pair = host({ commandArgs: [wrapper, cli], alwaysRecord: true, recordTimeoutMs: 6000 })
  function deliver(turn, taskId) {
    pair.event('turn/start', { turn, taskId })
    pair.event('turn/end', { turn, taskId })
  }
  deliver(7, 'export')
  const old = await pair.wait(() => fs.existsSync(gate + '.ready'))
  const exportId = pendingFeedback('user', project).tasks[0].taskId
  deliver(8, 'login')
  const latest = await pair.wait((r) => r.status === 'recorded')
  fs.writeFileSync(gate, '')
  const receipt = await pair.wait((r) => r.canReview)
  assert.equal(receipt.id, latest.id)
  assert.doesNotMatch(JSON.stringify(receipt), /login|export|private|reviewToken|taskId/)
  assert.equal((await pair.request('receiptReview', { receiptId: old.id })).ok, false)
  const receiptId = receipt.id
  const card = (await pair.request('receiptReview', { receiptId })).value
  assert.equal(card.tasks.length, 1)
  const [{ taskId, reviewToken }] = card.tasks
  assert.notEqual(taskId, exportId)
  assert.equal(taskId, pendingFeedback('user', project).tasks[0].taskId)
  const preview = (id, token) => pair.request('feedbackPreview', { receiptId, taskId: id, reviewToken: token, status: 'accepted' })
  const other = pendingFeedback('user', project).tasks.find((task) => task.taskId === exportId)
  assert.equal((await preview(exportId, other.reviewToken)).ok, false)
  const windows = await Promise.all([preview(taskId, reviewToken), preview(taskId, reviewToken)])
  const confirm = (p) => pair.request('feedbackConfirm', { token: p.value.token })
  assert.ok((await confirm(windows[0])).ok)
  const history = path.join(home, '.nebis', 'stats', 'feedback')
  const snapshot = () => fs.readdirSync(history).map((name) => [name, fs.readFileSync(path.join(history, name), 'utf8')])
  const saved = snapshot()
  assert.deepEqual(saved.map(([name]) => name), [`${taskId}.jsonl`])
  assert.equal((await confirm(windows[1])).ok, false)
  assert.equal((await pair.request('receiptReview', { receiptId })).ok, false)
  assert.deepEqual(snapshot(), saved)
  // 预览后同一任务出现新活动，另一宿主没有共享内存，仍须由内核拒绝旧快照。
  deliver(9, 'new-work')
  const current = await pair.wait((r) => r.canReview)
  const open = (id) => pair.request('receiptReview', { receiptId: id })
  const selected = (await open(current.id)).value.tasks[0]
  const pending = await pair.request('feedbackPreview', { receiptId: current.id, taskId: selected.taskId,
    reviewToken: selected.reviewToken, status: 'rejected' })
  const second = host({ alwaysRecord: true })
  second.event('turn/start', { turn: 10, taskId: 'new-work' })
  second.event('turn/end', { turn: 10, taskId: 'new-work' })
  await second.wait((r) => r.canReview)
  assert.equal((await confirm(pending)).ok, false)
  assert.equal((await open(current.id)).ok, false)
  assert.ok(!(await pair.read()).canReview)
  assert.deepEqual(snapshot(), saved)
  second.dispose()

  deliver(11, 'defer')
  const next = await pair.wait((r) => r.canReview)
  const item = (await open(next.id)).value.tasks[0]
  const defer = await pair.request('feedbackPreview', { receiptId: next.id, taskId: item.taskId,
    reviewToken: item.reviewToken, status: 'skip' })
  pair.event('turn/start', { turn: 12 })
  assert.equal((await confirm(defer)).ok, false)
  assert.equal((await open(next.id)).ok, false)
  assert.ok(!fs.existsSync(path.join(home, '.nebis', 'stats', 'review-history')))
  pair.event('turn/end', { turn: 12 })
  await pair.wait((r) => r.canReview)
  const savedNow = Date.now
  try {
    Date.now = () => savedNow() + 301000
    const expired = await pair.read()
    assert.ok(!expired.canReview)
    assert.equal((await open(expired.id)).ok, false)
  } finally { Date.now = savedNow }
  // 同一轮次被不同任务复用，或缺少稳定标识，均只能手选。
  deliver(12, 'conflict')
  await pair.wait((r) => r.status === 'recorded')
  const list = pendingFeedback('user', project)
  const last = readQueue('user', undefined, { cwd: home }).at(-1)
  assert.ok(list.tasks.filter((row) => row.endedAt === last.ts).every((row) => !row.deliveryKey))
  pair.event('turn/start', { turn: 13, turnId: 'other' })
  pair.event('turn/end', { turn: 13 })
  await pair.wait((r) => r.status === 'recorded')
  assert.ok(!readQueue('user', undefined, { cwd: home }).at(-1).turn)
  assert.ok((await pair.request('pending')).ok)
  assert.deepEqual(snapshot(), saved)
  pair.dispose()

  const reloaded = host({ command: path.join(tmp, 'absent'), alwaysRecord: true })
  assert.equal((await reloaded.wait((r) => r.first?.status === 'recorded')).status, 'waiting')
  reloaded.event('turn/end')
  const failed = await reloaded.wait((r) => r.status === 'failed')
  assert.equal(failed.reason, 'start')
  assert.deepEqual(failed.first, written.first)
  reloaded.dispose()

  for (const [script, reason] of [
    ['setInterval(() => {}, 1000)', 'timeout'],
    ['process.exit(7)', 'exit'],
    ['console.log("private diagnostic")', 'unconfirmed'],
    ['console.log(JSON.stringify({ queued: false }))', 'unconfirmed'],
    ['console.log(JSON.stringify({ queued: true, scope: "project" }))', 'unconfirmed'],
    ['console.log(JSON.stringify({ queued: true, scope: "user" })); process.exitCode = 1', 'exit'],
  ]) {
    const test = host({ commandArgs: ['-e', script], recordTimeoutMs: reason === 'timeout' ? 100 : 3000, alwaysRecord: true })
    test.event('turn/end')
    const result = await test.wait((r) => r.status === (reason === 'unconfirmed' ? 'unknown' : 'failed'))
    assert.equal(result.reason, reason)
    assert.doesNotMatch(JSON.stringify(result), /private/)
    test.dispose()
  }

  process.env.DSH_PROFILE_DIR = path.join(tmp, 'other-profile')
  const race = host({ commandArgs: ['-e', `
    let data = ''
    process.stdin.on('data', chunk => data += chunk).on('end', () => {
      if (JSON.parse(data).accepted) console.log(JSON.stringify({queued: true, scope: 'user'}))
      else setTimeout(() => { process.exitCode = 1 }, 300)
    })`], alwaysRecord: true })
  race.event('turn/end', { accepted: false })
  race.event('turn/start', { turn: 2 })
  assert.equal((await race.read()).status, 'waiting')
  race.event('turn/end', { accepted: true })
  const recovered = await race.wait((r) => r.first?.status === 'failed')
  assert.equal(recovered.status, 'recorded')
  assert.notEqual(recovered.first.id, recovered.id)
  race.dispose()
  console.log('DSH 接入回执与首轮证据验证通过')
} finally {
  process.chdir(os.tmpdir())
  fs.rmSync(tmp, { recursive: true, force: true })
}
