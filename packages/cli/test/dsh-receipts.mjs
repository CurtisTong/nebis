import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { apply } from '../../dsh/dist/index.js'
import { PANEL_ROUTES } from '../../dsh/dist/panel.js'
import { readQueue } from '../dist/store.js'
import { buildTasks } from '../dist/tasks.js'
import { hostIdDigest } from '../dist/record.js'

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
  const recorded = buildTasks('user', project)
  assert.ok(recorded.tasks.length >= 2, JSON.stringify(recorded.tasks))
  direct.event('turn/end', { turn: 6, taskId: 'host-task' })
  await direct.wait((r) => r.status === 'recorded')
  const assigned = readQueue('user', undefined, { cwd: home }).at(-1)
  assert.equal(assigned.taskHash, hostIdDigest('host-task'))
  assert.equal(assigned.turn, hostIdDigest(6))
  direct.dispose()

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
