import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const failure = (ref) => ({ type: 'S1', name: 'tool_error', refs: [ref] })
const correction = (ref) => ({ type: 'S2', name: 'user_correction', refs: [ref], categories: { explicit: 1 } })

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-insights-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const home = path.join(root, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  const run = (args, { input, status = 0 } = {}) => {
    const p = spawnSync(process.execPath, [bin, ...args], { cwd, env, input: JSON.stringify(input), encoding: 'utf8' })
    assert.equal(p.status, status, `${args.join(' ')} ${p.stderr}`)
    return p.stdout
  }
  const json = (args) => JSON.parse(run([...args, '--json']))
  json(['init'])
  const store = path.join(cwd, '.nebis')
  return { cwd, home, store, run, json }
}

test('统一诊断汇总重复问题、技能风险、召回效果和配对成本，且不写存储', (t) => {
  const { store, run, json } = sandbox(t)
  const skill = path.join(store, 'skills', 'orders')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: orders\ndescription: order export\n---\nbody\n')
  for (const session of ['a', 'b', 'c']) run(['record', '--source', 'plugin'], { input: { session, tool: 'zcode', signals: [failure('OrdersError(EACCES)'), correction('订单导出必须分页')] } })
  run(['usage', 'skill', 'orders', '--session', 'a'])
  run(['usage', 'skill', 'orders', '--session', 'b'])
  fs.writeFileSync(path.join(store, 'memory.jsonl'), JSON.stringify({ id: 'm-1', status: 'merged', claim: '订单导出必须分页' }) + '\n')
  run(['hook', '--tool', 'zcode'], { input: { hook_event_name: 'UserPromptSubmit', prompt: '修复订单导出', session_id: 'insight', cwd: undefined } })
  const impactFile = path.join(store, 'pairs.json')
  fs.writeFileSync(impactFile, JSON.stringify({ source: 'real', overhead: { humanMinutes: 0, tokens: 0 }, pairs: [
    { taskId: 'a', baseline: { model: 'm', acceptance: 'c', passed: true, corrections: 0, humanMinutes: 1, tokens: 100 }, candidate: { model: 'm', acceptance: 'c', passed: true, corrections: 0, humanMinutes: 1, tokens: 300 } },
    { taskId: 'b', baseline: { model: 'm', acceptance: 'c', passed: true, corrections: 0, humanMinutes: 1, tokens: 100 }, candidate: { model: 'm', acceptance: 'c', passed: true, corrections: 0, humanMinutes: 1, tokens: 300 } },
    { taskId: 'c', baseline: { model: 'm', acceptance: 'c', passed: true, corrections: 0, humanMinutes: 1, tokens: 100 }, candidate: { model: 'm', acceptance: 'c', passed: true, corrections: 0, humanMinutes: 1, tokens: 300 } },
  ] }))
  const before = fs.readdirSync(store, { recursive: true }).length
  const report = json(['insights', '--days', '30', '--impact', impactFile])
  assert.equal(fs.readdirSync(store, { recursive: true }).length, before)
  assert.equal(report.impact.status, 'observed')
  const { monthly } = report.dashboard.summaries[0]
  assert.equal(monthly.reduce((sum, m) => sum + m.signalSessions, 0), 3)
  assert.equal(monthly.reduce((sum, m) => sum + m.recurringSessions, 0), 2)
  assert.ok(monthly.some((m) => m.types.some((r) => r.type === 'bugfix')))
  const html = run(['insights', '--html', '--locale', 'zh'])
  assert.match(html, /月趋势与任务类型/)
  const flagged = report.dashboard.rows.find((r) => r.failed)
  assert.ok(html.includes(`href="#${flagged.id}"`) && html.includes(`id="${flagged.id}"`))
  assert(report.suggestions.some((item) => item.kind === 'gap' && item.action === 'investigate'))
  assert.match(report.suggestions.find((item) => item.action === 'review-skill').why, /2 of 2/)
  assert(report.suggestions.some((item) => item.kind === 'impact' && item.action === 'review-cost'))
  assert(report.counts.gaps >= 1 && report.counts.reviewSkills >= 1)
  assert.doesNotMatch(JSON.stringify(report), /insight|nebis-insights-|OrdersError/)
  assert.match(run(['insights', '--days', '30']), /review-skill|investigate/)
  const empty = sandbox(t)
  const emptyReport = empty.json(['insights'])
  assert.deepEqual(emptyReport.suggestions.filter((item) => item.kind !== 'coverage'), [])
  assert.equal(empty.json(['insights', '--impact', path.join(empty.store, 'missing.json')]).impact, null)
  for (const args of [['x'], ['--days', '0'], ['--write'], ['--rollback']]) empty.run(['insights', ...args], { status: 2 })
})


test('困难任务没有双通过不等于两组都失败，空成本不显示零节省，示例不作为收益证据', (t) => {
  const { store, json } = sandbox(t)
  const input = json(['impact', '--examples'])
  const file = path.join(store, 'trial.json')
  const inspect = () => {
    fs.writeFileSync(file, JSON.stringify(input))
    return json(['insights', '--impact', file])
  }
  assert(!inspect().suggestions.some((item) => item.kind === 'impact' && item.action !== 'replace-example'))
  input.source = 'real'
  Object.assign(input.pairs[0], { difficulty: 'hard', round: 1 })
  input.pairs[0].baseline.passed = false
  const report = inspect()
  assert(!report.suggestions.some((item) => item.action === 'check-acceptance'))
  assert.doesNotMatch(JSON.stringify(report.suggestions), /0-token saving/)
  input.pairs[0].candidate.passed = false
  assert(inspect().suggestions.some((item) => item.action === 'check-acceptance'))
})


test('HTML 可离线查看，转义不可信数据，显式保存不覆盖历史报告', (t) => {
  const { store, json, run } = sandbox(t)
  const queue = path.join(store, 'queue', '2026-01-01.jsonl')
  fs.writeFileSync(queue, JSON.stringify({ ts: new Date().toISOString(), source: 'native-hook', session: 'sample', tool: '<script>bad()</script>', signals: [] }) + '\n')
  fs.writeFileSync(path.join(store, 'queue', 'secret-file.jsonl'), '{broken')
  const broken = json(['insights', '--impact', 'secret-missing.json'])
  assert.doesNotMatch(JSON.stringify(broken), /secret-|nebis-insights-|bad\(\)/)
  assert.ok(broken.warnings.length)
  const file = path.join(store, 'impact.json')
  fs.writeFileSync(file, JSON.stringify(json(['impact', '--examples'])))
  const args = ['insights', '--html', '--impact', file, '--locale', 'zh']
  const html = run(args)
  assert.match(html, /示例数据/)
  assert.match(html, /Content-Security-Policy/)
  assert.doesNotMatch(html, /<script|<iframe|https?:\/\//i)
  assert(!fs.existsSync(path.join(store, 'reports')))
  const first = json([...args, '--write'])
  const second = json([...args, '--write'])
  assert.notEqual(first.written.path, second.written.path)
  assert.equal(fs.statSync(first.written.path).size, first.written.bytes)
  assert.match(fs.readFileSync(second.written.path, 'utf8'), /AI 使用效果/)
  run(['insights', '--html', '--json'], { status: 2 })
  run(['insights', '--html', '--impact', 'missing.json'], { status: 2 })
})

test('跨项目任务按会话合并，保留五维组合筛选，项目名和原始内容不进入报告', (t) => {
  const { cwd, store, json, run } = sandbox(t)
  const other = path.join(cwd, 'secret-repo')
  const ts = new Date().toISOString()
  const earlier = new Date(Date.now() - 86400000 * 2).toISOString()
  const billing = { provider: 'secret-provider', model: 'secret-model', input: 5, cacheRead: 0, cacheWrite: 0, output: 2 }
  const row = { session: 'secret-session', project: 'project', source: 'plugin', tool: 'zcode', signals: [], billing, ts }
  const write = (file, records) => fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  write(path.join(store, 'queue', 'current.jsonl'), [row, { ...row, ts: earlier, accepted: true }])
  fs.mkdirSync(path.join(other, '.nebis', 'queue'), { recursive: true })
  const remote = { ...row, project: 'secret-repo', tool: 'opencode', ts: earlier, billing: null, signals: [failure('secret-log')] }
  write(path.join(other, '.nebis', 'queue', 'remote.jsonl'), [remote, { ...remote, kind: 'fixture' }])
  const read = { ts, scope: 'project', session: row.session, kind: 'skill', name: 'secret-skill', tool: 'opencode' }
  write(path.join(other, '.nebis', 'usage.jsonl'), [read, read, { ...read, name: 'secret-other' }, { ...read, tool: 'zcode', name: 'wrong' }])
  const before = fs.readdirSync(cwd, { recursive: true })
  const args = ['insights', '--projects', '.,secret-repo,./secret-repo']
  const result = json(args)
  const { rows, projects, excluded } = result.dashboard
  assert.deepEqual(projects, ['P1', 'P2'])
  assert.equal(rows.length, 2)
  assert.equal(excluded, 1)
  assert.equal(rows[0].date, ts.slice(0, 10))
  assert.equal(rows[0].accepted, true)
  assert.equal(rows[0].tokens, 7)
  assert.match(rows[0].model, /^M-[a-f0-9]+$/)
  assert.equal(rows[1].failed, true)
  assert.equal(rows[1].skills.length, 2)
  assert.equal(rows[1].model, null)
  assert.equal(json(['insights']).dashboard.rows.length, 1)
  assert.equal(json(['insights', '--projects', other]).dashboard.rows[0].tool, 'opencode')
  const html = run([...args, '--html', '--locale', 'zh'])
  assert.match(html, /仅筛选下表/)
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline'/)
  assert.doesNotMatch(html + JSON.stringify(result), /secret-|nebis-insights-|<script|<iframe|https?:\/\//i)
  assert.equal((html.match(/<select /g) ?? []).length, 5)
  for (const field of ['date', 'project', 'tool', 'model', 'skill']) assert.ok(html.includes(`name="${field}"`))
  const matches = (filters) => [...html.matchAll(/<tr class="([^"]+)">/g)].filter(([, classes]) => filters.every((id) => {
    assert.ok(html.includes(`#tasks:has(#${id}:checked) tbody tr:not(.${id}){display:none}`))
    return classes.split(' ').includes(id)
  })).length
  assert.equal(matches(['f0-1', 'f1-1', 'f2-1', 'f3-1', 'f4-2']), 1)
  assert.equal(matches(['f1-0', 'f2-1']), 0)
  assert.match(run([...args, '--html', '--locale', 'en']), /Filters affect only this table/)
  assert.match(run([...args, '--locale', 'zh']), /使用洞察.*\n任务表 · 2 个项目 · 2 个任务/)
  assert.deepEqual(fs.readdirSync(cwd, { recursive: true }), before)
})

test('项目汇总按项目价格、币种和可计价任务估算均价，保留小额、零价与未知', (t) => {
  const { cwd, store, json, run } = sandbox(t)
  const other = path.join(cwd, 'secret-other', '.nebis')
  const empty = path.join(cwd, 'empty', '.nebis')
  fs.mkdirSync(path.join(other, 'queue'), { recursive: true })
  fs.mkdirSync(empty, { recursive: true })
  const ts = new Date().toISOString()
  const earlier = new Date(Date.now() - 2 * 86400000).toISOString()
  const rate = (model, currency, input) => ({ provider: 'secret-provider', model, currency, effectiveFrom: '2020-01-01', input, cacheRead: 0, cacheWrite: 0, output: 0 })
  const writePrices = (dir, ...prices) => fs.writeFileSync(path.join(dir, 'prices.json'), JSON.stringify({ prices }))
  writePrices(store, rate('secret-a', 'USD', 1), rate('secret-b', 'CNY', 0))
  writePrices(other, rate('secret-a', 'EUR', 3))
  const row = (session, model, input) => ({ session, ts, project: 'project', source: 'plugin', tool: 'opencode', signals: [],
    billing: { provider: 'secret-provider', model, input, output: 1, cacheRead: 0, cacheWrite: 0 } })
  const records = [{ ...row('a', 'secret-a', 5), ts: earlier, accepted: true }, row('b', 'secret-a', 15), row('c', 'secret-b', 2),
    { ...row('d', 'secret-c', 1), signals: [failure('secret-error'), correction('secret-correction'), correction('secret-correction')] }]
  fs.writeFileSync(path.join(store, 'queue', 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
  fs.writeFileSync(path.join(other, 'queue', 'records.jsonl'), JSON.stringify({ ...records[0], project: 'secret-other' }) + '\n')
  const args = ['insights', '--projects', '.,secret-other,empty']
  const { rows, summaries } = json(args).dashboard
  const [first, second, third] = summaries
  assert.deepEqual(summaries.map((s) => s.project), ['P1', 'P2', 'P3'])
  assert.equal(first.pricedTasks, 3)
  assert.equal(first.coverage, 0.75)
  assert.equal(first.acceptedTasks, 1)
  assert.equal(first.acceptanceKnown, 1)
  assert.equal(first.firstPassTasks, 1)
  assert.equal(first.firstPassKnown, 2)
  assert.deepEqual(first.costs, [{ currency: 'CNY', tasks: 1, amount: 0, perTask: 0 }, { currency: 'USD', tasks: 2, amount: 0.00002, perTask: 0.00001 }])
  assert.deepEqual(second.costs, [{ currency: 'EUR', tasks: 1, amount: 0.000015, perTask: 0.000015 }])
  assert.deepEqual(third.costs, [])
  assert.equal(third.coverage, null)
  assert.equal(third.tokens, null)
  assert.deepEqual(first.models.map((m) => m.tasks).sort(), [1, 1, 2])
  assert.deepEqual(first.daily.map((d) => [d.date, d.tasks, d.failedTasks, d.correctedTasks]), [[earlier.slice(0, 10), 1, 0, 0], [ts.slice(0, 10), 3, 1, 1]])
  assert.equal(rows.find((r) => r.failed).amount, null)
  assert.equal(rows.find((r) => r.failed).currency, null)
  const html = run([...args, '--html', '--locale', 'zh'])
  assert.match(html, /费用覆盖/)
  assert.match(html, /USD 0\.00001/)
  assert.match(html, /模型分布/)
  assert.match(html, /日趋势/)
  assert.doesNotMatch(html + JSON.stringify(summaries), /secret-|nebis-insights-/)
  writePrices(cwd, rate('secret-a', 'GBP', 2))
  const override = json([...args, '--prices', 'prices.json']).dashboard.summaries
  assert.deepEqual(override.slice(0, 2).map((s) => s.costs[0].amount), [0.00004, 0.00001])
  const ranks = json([...args, '--prices', 'prices.json']).dashboard.costRanking
  assert.deepEqual(ranks.map((r) => [r.basis, r.currency, r.project, r.amount]), [
    ['estimate', 'GBP', 'P1', 0.00004], ['estimate', 'GBP', 'P2', 0.00001],
  ])
  assert.deepEqual(json(args).dashboard.costRanking.map((r) => r.currency), ['CNY', 'EUR', 'USD'])
  fs.writeFileSync(path.join(other, 'prices.json'), JSON.stringify({ basis: 'scenario', prices: [rate('secret-a', 'USD', 1)] }))
  assert.deepEqual(json(args).dashboard.costRanking.map((r) => r.basis), ['estimate', 'estimate', 'scenario'])
  assert.match(run([...args, '--html', '--locale', 'zh']), /情景价/)

})

test('没有宿主队列的同步任务仍有日期、模型和用量，未计价保持未知', (t) => {
  const { cwd, store, json, run } = sandbox(t)
  const project = createHash('sha256').update(fs.realpathSync(cwd)).digest('hex').slice(0, 24)
  const ts = new Date().toISOString()
  const row = { project, ts, tool: 'zcode', session: 'a'.repeat(24), turn: 'b'.repeat(24), requestId: 'c'.repeat(64), child: false, retry: false,
    model: 'secret/model', variant: null, tokens: 42, toolCalls: 1, toolErrors: 0, billing: null }
  fs.mkdirSync(path.join(store, 'stats'), { recursive: true })
  fs.writeFileSync(path.join(store, 'stats', 'sync-zcode.json'), JSON.stringify({ version: 1, project, rows: [row] }))
  const args = ['insights', '--projects', '.']
  const { rows, summaries } = json(args).dashboard
  assert.equal(rows.length, 1)
  assert.equal(rows[0].date, ts.slice(0, 10))
  assert.match(rows[0].model, /^M-[a-f0-9]{12}$/)
  assert.equal(summaries[0].daily[0].tokens, 42)
  assert.equal(summaries[0].coverage, 0)
  assert.deepEqual(summaries[0].costs, [])
  assert.doesNotMatch(run([...args, '--html']), /secret\/model|Invalid Date|NaN/)
})

test('项目知识以任务去重并隐藏标识，常驻开销只计算本项目描述和一份按需索引', (t) => {
  const { cwd, home, json, run } = sandbox(t)
  const project = path.join(cwd, 'secret-other')
  const store = path.join(project, '.nebis')
  const digest = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24)
  const now = Date.now() - 5000
  const ts = new Date(now).toISOString()
  const session = 'secret-session'
  const tool = 'zcode'
  const name = 'secret-skill'
  const version = 'abcdef012345'
  const write = (file, rows) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
  const item = { knowledgeId: `skill:${name}@${version}`, bytes: 12, estimatedTokens: 3 }
  fs.mkdirSync(store, { recursive: true })
  const key = { tool, session: digest(session), project: digest(fs.realpathSync(project)) }
  const host = digest(JSON.stringify([key.project, tool, key.session]))
  const boundary = { ...key, ts, startedAt: ts, id: digest('secret-task'), type: 'review', turn: null, correction: false }
  write(path.join(store, 'stats', 'boundaries', `${host}.jsonl`), [boundary])
  const exposure = { ts, ...key, items: [item, { ...item, knowledgeId: `memory:secret-unread@${version}` }] }
  write(path.join(store, 'stats', 'recalls', `${ts.slice(0, 10)}.jsonl`), [exposure, exposure])
  const read = { ts: new Date(now + 1000).toISOString(), tool, session, scope: 'project', kind: 'skill', name, version }
  write(path.join(store, 'usage.jsonl'), [read, read])
  write(path.join(store, 'queue', 'events.jsonl'), [{ ts: new Date(now + 2000).toISOString(), project: 'secret-other', source: 'native-hook', session, tool, signals: [failure('secret-error'), correction('secret-text')] }])
  for (const [dir, skill, tier] of [[store, name, 'core'], [store, 'secret-two', 'case'], [store, 'secret-three', 'domain'], [path.join(home, '.nebis'), 'secret-personal', 'core']]) {
    const folder = path.join(dir, 'skills', skill)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${skill}\ntier: ${tier}\ndescription: secret-desc\n---\nsecret-body\n`)
  }
  const args = ['insights', '--projects', 'secret-other']
  const dashboard = json(args).dashboard
  const [summary] = dashboard.summaries
  assert.equal(summary.recall.exposedTasks, 1)
  assert.equal(summary.recall.readTasks, 1)
  assert.equal(summary.knowledge.length, 2)
  assert.match(summary.knowledge[0].id, /^K-[a-f0-9]{12}$/)
  assert.deepEqual(summary.knowledge.map((k) => [k.exposedTasks, k.readTasks, k.flaggedTasks]), [[1, 1, 1], [1, 0, 0]])
  assert.equal(summary.skillContext.skills, 2)
  assert.ok(summary.skillContext.descChars > 'secret-desc'.length)
  assert.equal(summary.skillContext.estimatedTokens, Math.ceil(summary.skillContext.descChars / 4))
  const english = run([...args, '--html', '--locale', 'en'])
  assert.match(english, /Knowledge contribution/)
  assert.match(english, /Skill context/)
  assert.match(english, /Model distribution/)
  assert.doesNotMatch(english + JSON.stringify(dashboard), /secret-|abcdef012345|nebis-insights-/)
})

test('显式项目不能回退父级、个人库或跟随链接，不初始化目录', (t) => {
  const { cwd, home, store, run } = sandbox(t)
  const sub = path.join(cwd, 'secret-sub')
  fs.mkdirSync(sub)
  fs.mkdirSync(path.join(home, '.nebis'))
  const reject = (projects) => {
    const result = run(['insights', '--json', '--projects', projects], { status: 2 })
    assert.doesNotMatch(result, /secret-|nebis-insights-/)
  }
  for (const projects of ['.,', '.,secret-sub', 'secret-missing', home]) reject(projects)
  assert.deepEqual(fs.readdirSync(sub), [])
  assert(!fs.existsSync(path.join(cwd, 'secret-missing')))
  fs.symlinkSync(store, path.join(sub, '.nebis'), 'junction')
  reject(sub)
  const target = path.join(cwd, 'secret-target')
  const local = path.join(target, '.nebis')
  fs.mkdirSync(local, { recursive: true })
  fs.symlinkSync(target, path.join(cwd, 'secret-alias'), 'junction')
  reject('secret-alias')
  fs.mkdirSync(path.join(target, 'nested', '.nebis'), { recursive: true })
  reject('secret-alias/nested')
  const privatePrices = path.join(home, '.nebis', 'prices.json')
  fs.writeFileSync(privatePrices, '{"prices":[]}')
  fs.symlinkSync(privatePrices, path.join(local, 'prices.json'))
  reject(target)
  fs.symlinkSync(privatePrices, path.join(cwd, 'secret-linked.json'))
  run(['insights', '--projects', '.', '--prices', 'secret-linked.json'], { status: 2 })
  run(['insights', '--projects', '.', '--prices', privatePrices], { status: 2 })
  const skills = path.join(cwd, 'secret-skills', '.nebis', 'skills')
  fs.mkdirSync(skills, { recursive: true })
  fs.symlinkSync(home, path.join(skills, 'secret-link'), 'junction')
  reject('secret-skills')
})


test('独立任务收益依赖单个样本时，报告复核建议优先于保留收益', (t) => {
  const { cwd, json, run } = sandbox(t)
  const arm = (tokens) => ({ tokens, model: 'm', corrections: 0, humanMinutes: 0, acceptance: 'same', passed: true })
  const pairs = [100, 5, -10].map((n, i) => ({ taskId: `test-${i}`, baseline: arm(200), candidate: arm(200 - n) }))
  fs.writeFileSync(path.join(cwd, 'pairs.json'), JSON.stringify({ source: 'real', overhead: { tokens: 20, humanMinutes: 0 }, pairs }))
  const args = ['insights', '--impact', 'pairs.json']
  const report = json(args)
  assert.equal(report.impact.sensitivity.withoutBestNet, -25)
  assert(report.suggestions.some((s) => s.action === 'review-sensitivity'))
  assert(!report.suggestions.some((s) => s.action === 'keep-monitoring'))
  assert.match(run([...args, '--locale', 'zh', '--html']), /移除最大正收益任务后.*-25/)
})
