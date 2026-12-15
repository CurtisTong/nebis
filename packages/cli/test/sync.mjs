import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { exposureKey, projectDigest } from '../src/exposure.mjs'
import { readSynced } from '../src/sync.mjs'
import { buildMeasuredTasks } from '../src/usage-tasks.mjs'
import { sha256 } from '../src/util.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const sqlite = fs.existsSync('/usr/bin/sqlite3')
if (!sqlite && !process.getBuiltinModule?.('node:sqlite')) {
  console.log('sync tests skipped (SQLite unavailable)')
  process.exit(0)
}
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-sync-')))
const home = path.join(sandbox, 'home')
const root = path.join(sandbox, "private-project's repo")
const cwd = path.join(root, 'sub')
const other = path.join(sandbox, 'other', path.basename(root))
const db = path.join(sandbox, 'private-source.sqlite')
const stats = path.join(root, '.nebis', 'stats')
const file = path.join(stats, 'sync-zcode.json')
for (const dir of [home, cwd, other, path.join(root, '.git')]) fs.mkdirSync(dir, { recursive: true })
process.env.HOME = process.env.USERPROFILE = home
delete process.env.DSH_PROFILE_DIR
delete process.env.NEBIS_TEAM_DIR
const now = Date.now() - 60000
const day = 86400000
const literal = (s) => `'${s.replaceAll("'", "''")}'`
const secret = /private-|sk-sensitive|body-text|token-value|nebis-sync-/

function setup(sql, filename = db) {
  if (sqlite) {
    const result = spawnSync('/usr/bin/sqlite3', ['-batch', '-bail', '-init', '/dev/null', filename], { input: sql, encoding: 'utf8', cwd })
    assert.equal(result.status, 0, result.stderr)
  } else {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const connection = new DatabaseSync(filename)
    try { connection.exec(sql) } finally { connection.close() }
  }
}

function run(options = {}, status = 0, dir = cwd, args = []) {
  const flags = { tool: 'zcode', db, json: true, ...options }
  const argv = [cli, 'sync', ...args]
  for (const [key, value] of Object.entries(flags)) {
    if (value === false || value === undefined) continue
    argv.push('--' + key)
    if (value !== true) argv.push(String(value))
  }
  const result = spawnSync(process.execPath, argv, {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: cwd, NEBIS_LANG: 'en', NEBIS_DEBUG: '1' },
  })
  assert.doesNotMatch(result.stdout + result.stderr, secret)
  assert.equal(result.status, status, result.stdout + result.stderr)
  if (!flags.json) return result.stdout + result.stderr
  const response = JSON.parse(result.stdout)
  if (status) {
    assert.deepEqual(Object.keys(response), ['error', 'code'])
    assert.equal(response.code, status)
  }
  return response
}

try {
  fs.writeFileSync(path.join(home, '.sqliterc'), '.print private-rc\n')
  fs.writeFileSync(path.join(cwd, 'sqlite3'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  fs.symlinkSync(other, path.join(root, 'escaped'), 'dir')
  setup(`CREATE TABLE session(id TEXT PRIMARY KEY COLLATE NOCASE, parent_id TEXT, directory TEXT, owner_project_path TEXT, task_type TEXT, body TEXT);
    CREATE TABLE model_usage(id TEXT, session_id TEXT, turn_id TEXT, logical_request_id TEXT, attempt_index INTEGER,
      model_id TEXT, variant TEXT, agent TEXT, status TEXT, started_at INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, provider_total_tokens INTEGER,
      computed_total_tokens INTEGER, retry_count INTEGER, tool_call_count INTEGER, body TEXT);
    CREATE TABLE turn_usage(session_id TEXT, turn_id TEXT, model_request_count INTEGER, tool_call_count INTEGER, tool_error_count INTEGER);
    INSERT INTO session VALUES
      ('private-main',NULL,${literal(cwd)},${literal(root)},'root','body-text'),
      ('private-child','private-main',${literal(other)},NULL,'child',NULL),
      ('private-grand','private-child',NULL,NULL,'child',NULL),
      ('private-main2',NULL,${literal(root)},NULL,NULL,NULL),
      ('private-elsewhere',NULL,${literal(other)},${literal(other)},NULL,NULL),
      ('private-link',NULL,${literal(path.join(root, 'escaped'))},NULL,NULL,NULL),
      ('private-conflict',NULL,${literal(cwd)},${literal(other)},NULL,NULL),
      ('orphan','unmatched',${literal(root)},NULL,NULL,NULL);
    INSERT INTO model_usage VALUES
      ('private-one','private-main','private-turn','logical',0,'demo/model','high','private-agent','ok',${now - 10},100,4,0,80,104,184,0,2,'body-text'),
      ('private-two','private-main','private-turn','logical',1,'demo/model','low',NULL,'failed',${now - 9},20,4,2,80,106,106,1,1,NULL),
      ('private-three','private-child','private-turn',NULL,0,'demo/m2',NULL,NULL,'ok',${now - 8},100,4,2,80,106,NULL,0,NULL,NULL),
      ('private-four','private-grand','private-turn',NULL,1,'demo/m2',NULL,NULL,'ok',${now - 7},100,4,2,80,NULL,104,0,NULL,NULL),
      ('private-five','private-main2',NULL,NULL,NULL,'demo/sk-sensitive','token-value with text',NULL,NULL,${now},100,4,NULL,80,104,NULL,0,NULL,NULL);
    INSERT INTO model_usage(id,session_id,started_at) VALUES ('other','private-elsewhere',${now}), ('link','private-link',${now}),
      ('conflict','private-conflict',${now}), ('orphan','orphan',${now}), ('old','private-main',${now - 8 * day}),
      ('future','private-main',${now + day}), ('seconds','private-main',${Math.floor(now / 1000)});
    INSERT INTO model_usage SELECT * FROM model_usage WHERE id='private-two';
    INSERT INTO turn_usage VALUES ('private-main','private-turn',2,3,1),('private-child','private-turn',1,4,2);`)
  const dbBefore = fs.readFileSync(db)
  const selection = { session: 'private-main' }
  const preview = run(selection)
  assert.deepEqual(preview, { scope: 'project', tool: 'zcode', write: false, days: 7, sessions: 1,
    requests: 4, inserted: 4, updated: 0, unchanged: 0, warnings: ['Token totals disagree. Provider totals take precedence.'] })
  assert.match(run({ json: false, locale: 'zh' }), /预览/)
  assert.match(run({ json: false, locale: 'en' }), /preview/)
  assert.equal(fs.existsSync(path.join(root, '.nebis')), false)
  assert.deepEqual(readSynced('project', cwd), { rows: [], warnings: [] })
  for (const session of ['private-child', 'private-elsewhere', 'private-main%', 'PRIVATE-MAIN', "' OR 1=1 --", '', 'private-link']) {
    run({ write: true, session }, 2)
  }
  for (const option of [{ db: undefined }, { db: 'file:private-source' }, { db: '//private-host/f' }, { db: home },
    { db: path.join(home, 'private-missing') }, { tool: 'other' }, { scope: 'user' }, { days: '0' }, { days: '7d' },
    { days: 3651 }, { apply: true }, { write: 'true' }]) run({ write: true, ...option }, 2)
  run({ write: true }, 2, home)
  run({ write: true }, 2, cwd, ['private-extra'])
  fs.symlinkSync(db, path.join(home, 'db'))
  run({ db: path.join(home, 'db'), write: true }, 2)
  fs.symlinkSync(sandbox, path.join(home, 'db-dir'), 'dir')
  run({ db: path.join(home, 'db-dir', path.basename(db)), write: true }, 2)
  fs.symlinkSync(path.join(home, 'other'), db + '-wal')
  run({ write: true }, 2)
  fs.unlinkSync(db + '-wal')
  assert.equal(fs.existsSync(path.join(root, '.nebis')), false)
  assert.deepEqual(run({ ...selection, write: true }), { ...preview, write: true })
  assert.equal(fs.readFileSync(path.join(stats, '.gitignore'), 'utf8'), '*\n')
  assert.deepEqual(fs.readFileSync(db), dbBefore)
  const stored = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(stored, secret)
  assert.equal(run({ ...selection, write: true }).unchanged, 4)
  assert.equal(fs.readFileSync(file, 'utf8'), stored)
  const { rows, warnings } = readSynced('project', cwd, { now, days: 7 })
  assert.deepEqual(warnings, [])
  assert.equal(rows.length, 4)
  assert.deepEqual(rows[0], { ts: new Date(now - 10).toISOString(), project: projectDigest(root),
    session: exposureKey('zcode', 'private-main', root).session, tool: 'zcode', requestId: sha256('private-one'),
    turn: sha256('private-turn').slice(0, 24), child: false, retry: false, model: 'demo/model', variant: 'high',
    billing: { provider: 'demo', model: 'demo/model', input: 20, cacheRead: 80, cacheWrite: 0, output: 4 },
    tokens: 104, toolCalls: 2, toolErrors: 1, turnTotals: { requests: 2, calls: 3, errors: 1 } })
  assert.deepEqual(rows.map((r) => [r.child, r.retry, r.billing.input, r.toolCalls, r.toolErrors]), [
    [false, false, 20, 2, 1], [false, true, 20, 1, null], [true, false, 20, 4, 2], [true, true, 18, null, null],
  ])
  assert.equal(readSynced('user', cwd).rows.length, 0)
  assert.equal(readSynced('project', cwd, { now: now - 9 }).rows.length, 2)
  assert.equal(readSynced('project', cwd, { now: now + day, days: 1 }).rows.length, 0)
  assert.equal(run({ write: true }).inserted, 1)
  const redacted = readSynced('project', cwd).rows.at(-1)
  assert.deepEqual([redacted.model, redacted.variant, redacted.billing, redacted.tokens], [null, null, null, 104])
  setup(`UPDATE model_usage SET output_tokens=5, provider_total_tokens=105 WHERE id='private-one';
    INSERT INTO model_usage(id,session_id,started_at,model_id) VALUES ('late','private-main',${now - 2 * day},'plain-model');`)
  const delta = run({ ...selection, write: true })
  assert.deepEqual([delta.inserted, delta.updated, delta.unchanged], [1, 1, 3])
  assert.equal(run({ ...selection, days: 1, write: true }).unchanged, 4)
  const after = readSynced('project', cwd).rows
  assert.equal(after.length, 6)
  assert.equal(after[0].tokens, null)
  assert.equal(after[1].billing.output, 5)
  assert.equal(run({ days: 9 }).requests, 7)
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), secret)

  const minimal = path.join(sandbox, 'minimal.db')
  setup(`CREATE TABLE session(id TEXT, parent_id TEXT, directory TEXT);
    CREATE TABLE model_usage(id INTEGER, session_id TEXT, turn_id TEXT, started_at INTEGER, model_id TEXT, computed_total_tokens INTEGER);
    CREATE TABLE turn_usage(session_id TEXT, id TEXT, model_request_count INTEGER, tool_call_count INTEGER, tool_error_count INTEGER);
    INSERT INTO session VALUES ('root',NULL,${literal(cwd)});
    INSERT INTO model_usage VALUES (12,'root','a',${now - 2 * day},'demo/model',35), (13,'root','a',${now},NULL,NULL);
    INSERT INTO turn_usage VALUES ('root','a',2,5,1);`, minimal)
  // 关闭的 WAL 库没有旁文件，读预览不能要求创建 -shm 或 -wal。
  setup('PRAGMA journal_mode=WAL;', minimal)
  const closed = fs.readFileSync(minimal)
  assert.equal(run({ db: minimal }).requests, 2)
  assert.deepEqual(fs.readFileSync(minimal), closed)
  assert(!fs.existsSync(minimal + '-wal') && !fs.existsSync(minimal + '-shm'))
  if (process.getBuiltinModule?.('node:sqlite')) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const live = new DatabaseSync(minimal)
    try {
      live.exec(`UPDATE model_usage SET started_at = ${now} WHERE id = 12`)
      assert(fs.statSync(minimal + '-wal').size > 0)
      assert.equal(run({ db: minimal, days: 1 }).requests, 2)
      live.exec(`UPDATE model_usage SET started_at = ${now - 2 * day} WHERE id = 12`)
    } finally { live.close() }
  }
  assert.equal(run({ db: minimal, write: true }).inserted, 2)
  const narrow = run({ db: minimal, days: 1, write: true })
  assert.equal(narrow.unchanged, 1)
  assert.ok(narrow.warnings.some((w) => w.includes('turn counts')))
  const partial = readSynced('project', cwd).rows.filter((r) => r.session === exposureKey('zcode', 'root', cwd).session)
  assert.deepEqual(partial.map((r) => [r.billing, r.tokens, r.toolCalls, r.toolErrors]), [[null, 35, 5, 1], [null, null, null, null]])
  const completeTurn = path.join(sandbox, 'complete.db')
  setup(`CREATE TABLE session(id TEXT, parent_id TEXT, directory TEXT);
    CREATE TABLE model_usage(id INTEGER, session_id TEXT, turn_id TEXT, started_at INTEGER, model_id TEXT, computed_total_tokens INTEGER);
    CREATE TABLE turn_usage(session_id TEXT, id TEXT, model_request_count INTEGER, tool_call_count INTEGER, tool_error_count INTEGER);
    INSERT INTO session VALUES ('complete',NULL,${literal(cwd)});
    INSERT INTO model_usage VALUES (14,'complete','c',${now},'demo/model',20), (15,'complete','c',${now + 1},'demo/model',15);
    INSERT INTO turn_usage VALUES ('complete','c',2,5,1);`, completeTurn)
  assert.equal(run({ db: completeTurn, write: true }).inserted, 2)
  const tasksResult = spawnSync(process.execPath, [cli, 'tasks', '--json'], { cwd, encoding: 'utf8' })
  assert.equal(tasksResult.status, 0, tasksResult.stderr)
  const complete = JSON.parse(tasksResult.stdout).tasks.find((task) => task.tokens === 35 && task.requests === 2)
  assert.deepEqual([complete.toolCalls, complete.toolErrors], [5, 1])
  const beforeError = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file + '.interrupted.tmp', '{unfinished')
  fs.writeFileSync(file + '.lock', '2147483647 0 interrupted\n')
  assert.equal(run({ write: true }).unchanged, 6)
  assert.equal(fs.existsSync(file + '.lock'), false)
  fs.symlinkSync(file + '.interrupted.tmp', file + '.lock')
  run({ write: true }, 1)
  fs.unlinkSync(file + '.lock')
  assert.equal(fs.readFileSync(file + '.interrupted.tmp', 'utf8'), '{unfinished')
  setup(`INSERT INTO model_usage VALUES (12,'root','a',${now},'demo/model',99);`, minimal)
  run({ db: minimal, write: true }, 2)
  assert.equal(fs.readFileSync(file, 'utf8'), beforeError)
  setup('DROP TABLE session;', minimal)
  run({ db: minimal, write: true }, 2)
  assert.equal(fs.readFileSync(file, 'utf8'), beforeError)
  for (const invalid of ['{private-data', JSON.stringify({ ...JSON.parse(beforeError), project: 'private-other' }),
    JSON.stringify({ ...JSON.parse(beforeError), through: { [rows[0].session]: Date.now() + day } }),
    JSON.stringify({ ...JSON.parse(beforeError), through: { 'private-other': now } }),
    ...[null, [], [[now, now - 1]], [[now, now + day]], [[now - 3, now], [now - 1, now]]].map((ranges) =>
      JSON.stringify({ ...JSON.parse(beforeError), coverage: { [rows[0].session]: ranges } })),
    beforeError.replace('demo/model', 'demo/sk-sensitive')]) {
    fs.writeFileSync(file, invalid)
    assert.equal(readSynced('project', cwd).warnings.length, 1)
    run({ write: true }, 1)
    assert.equal(fs.readFileSync(file, 'utf8'), invalid)
  }
  fs.writeFileSync(file, beforeError)
  for (const target of [file, stats, path.dirname(stats)]) {
    fs.renameSync(target, target + '.saved')
    fs.symlinkSync(target + '.saved', target, target === file ? 'file' : 'dir')
    run({ write: true }, 1)
    assert.equal(readSynced('project', cwd).rows.length, 0)
    fs.unlinkSync(target)
    fs.renameSync(target + '.saved', target)
    assert.equal(fs.readFileSync(file, 'utf8'), beforeError)
  }
  // 请求在 Stop 前启动。同步覆盖到查询时刻，只能更新本次导入的根会话。
  const prices = { provider: 'demo', model: 'demo/model', effectiveFrom: '2000-01-01', input: 1, cacheRead: 0, cacheWrite: 0, output: 5, currency: 'USD' }
  fs.writeFileSync(path.join(root, '.nebis', 'prices.json'), JSON.stringify({ prices: [prices] }))
  setup(`INSERT INTO session(id,directory) VALUES ('resume',${literal(cwd)});
    INSERT INTO model_usage VALUES ('a','resume',NULL,NULL,0,'demo/model',NULL,NULL,'ok',${now},10,2,0,0,12,12,0,0,NULL);`)
  const resume = { session: 'resume', write: true }
  assert.equal(run(resume).inserted, 1)
  const stopped = (ts, input) => ({ session: 'resume', ts: new Date(ts).toISOString(), project: path.basename(root),
    tool: 'zcode', source: 'native-hook', signals: [], outcome: 'success', accepted: true,
    billing: { provider: 'demo', model: 'demo/model', input, output: 2, cacheRead: 0, cacheWrite: 0 } })
  const host = [stopped(now + 10, 10)]
  const measured = () => buildMeasuredTasks('project', cwd, { rows: host }).tasks.find((task) => task.accepted)
  assert.equal(measured().amount, 0.00002)
  const started = Date.now()
  host.push(stopped(started + 1, 20))
  assert.equal(run(resume).unchanged, 1)
  assert.equal(measured().amount, null)
  setup(`INSERT INTO model_usage VALUES ('b','resume',NULL,NULL,0,'demo/model',NULL,NULL,'ok',${started},20,2,0,0,22,22,0,0,NULL);`)
  assert.equal(run({ ...resume, write: false }).inserted, 1)
  assert.equal(run({ ...selection, write: true }).unchanged, 5)
  assert.equal(measured().amount, null)
  assert.equal(run(resume).inserted, 1)
  assert.equal(run(resume).unchanged, 2)
  assert.equal(measured().amount, 0.00005)
  assert.equal(measured().tokens, 34)
  assert.equal(measured().requests, 2)
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), secret)
  // 一天的同步不能掩盖周报中更早的匿名 Stop。扩大窗口后才可恢复完整费用。
  setup(`INSERT INTO session(id,directory) VALUES ('narrow',${literal(cwd)});
    INSERT INTO model_usage VALUES ('n1','narrow',NULL,NULL,0,'demo/model',NULL,NULL,'ok',${now - 2 * day},10,2,0,0,12,12,0,0,NULL),
      ('n2','narrow',NULL,NULL,0,'demo/model',NULL,NULL,'ok',${now},20,2,0,0,22,22,0,0,NULL);`)
  const narrowSync = { session: 'narrow', write: true, days: 1 }
  const oldStop = { ...stopped(now - 2 * day + 1, 10), session: 'narrow' }
  const check = (stop, complete) => {
    let cost
    const report = buildMeasuredTasks('project', cwd, { rows: [stop], onCost: (result) => { cost = result } })
    const task = report.tasks.find((r) => r.accepted)
    assert.equal(cost.unpriced.incompleteSync ?? 0, complete ? 0 : 1)
    assert.deepEqual([task.tokens, task.amount], complete ? [34, 0.00005] : [null, null])
  }
  assert.equal(run(narrowSync).inserted, 1)
  check(oldStop, false)
  assert.equal(run({ ...narrowSync, days: 7 }).inserted, 1)
  check(oldStop, true)
  const key = exposureKey('zcode', 'narrow', root).session
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  const gap = { ...oldStop, ts: new Date(now - day).toISOString() }
  saved.coverage[key] = [[now - 3 * day, now - 2 * day + 100]]
  fs.writeFileSync(file, JSON.stringify(saved))
  check(oldStop, true)
  check(gap, false)
  setup(`UPDATE model_usage SET variant='new' WHERE id='n2';`)
  assert.equal(run(narrowSync).updated, 1)
  assert.equal(readSynced('project', cwd).coverage[key].length, 2)
  check({ ...oldStop, ts: new Date(now + 1).toISOString() }, true)
  check(oldStop, true)
  check(gap, false)
  assert.equal(run({ ...narrowSync, days: 7 }).unchanged, 2)
  check(gap, true)
  // 只有截止时间的旧文件不能证明起点。按精确请求 ID 仍能安全匹配。
  saved.rows = JSON.parse(fs.readFileSync(file, 'utf8')).rows
  delete saved.coverage
  saved.through = { [key]: now }
  fs.writeFileSync(file, JSON.stringify(saved))
  check(oldStop, false)
  check({ ...oldStop, requestId: sha256('n1') }, true)
  assert.equal(run({ ...narrowSync, days: 7 }).unchanged, 2)
  check(oldStop, true)
  console.log('sync tests passed')
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true })
}
