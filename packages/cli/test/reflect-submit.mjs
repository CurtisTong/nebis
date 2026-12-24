import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-reflect-submit-'))
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const signal = { type: 'S1', name: 'tool_exit_nonzero', count: 1 }

function fixture(name, scope = 'project') {
  const cwd = path.join(tmp, name, 'project')
  const home = path.join(tmp, name, 'home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  delete env.NEBIS_TEAM_DIR
  const run = (args, input, fail = false) => {
    const res = spawnSync(process.execPath, [cli, ...args, '--scope', scope, '--json'], {
      cwd, env, encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input),
    })
    assert.equal(res.status === 0, !fail, `${args.join(' ')} ${res.stdout} ${res.stderr}`)
    const data = JSON.parse(res.stdout)
    if (fail) {
      assert.equal(data.code, res.status)
      assert.ok(data.error)
    }
    return data
  }
  assert.deepEqual(run(['reflect-submit', '--check']), { supported: true })
  assert.ok(!fs.existsSync(path.join(cwd, '.nebis')) && !fs.existsSync(path.join(home, '.nebis')))
  const { root } = run(['init'])
  const batch = path.join(root, 'batch.json')
  const config = (options) => fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ N_TASKS: 30, ...options }))
  config({})
  const record = (session, signals = [signal], source = 'plugin') =>
    run(['record', '--source', source], { session, signals, outcome: 'failed', tool: 'dsh' })
  const compact = (...args) => run(['reflect', '--compact', ...args])
  const submit = (input, fail = false) => run(['reflect-submit'], input, fail)
  const list = () => run(['proposal', 'list'])
  const memory = () => fs.readFileSync(path.join(root, 'memory.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const compete = (input) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, 'reflect-submit', '--scope', scope, '--json'], { cwd, env },
      (err, stdout) => err && err.code !== 3 ? reject(err) : resolve(stdout))
    child.stdin.end(JSON.stringify(input))
  })
  return { run, config, cwd, root, batch, record, compact, submit, compete, list, memory }
}

function draft(rows, claim = '检查本地测试用例。') {
  return {
    scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', claim,
    evidence: rows.map(({ session, signals }, index) => ({ session, step: index + 1, signal: signals[0].type })),
  }
}
const payload = ({ batch }, drafts, auto = false) => ({ batchId: batch.id, attempt: batch.attempts, auto, drafts })

try {
  {
    const f = fixture('manual', 'user')
    f.config({ AUTO_MERGE_MEMORY_ADD: true, N_TASKS: 5 })
    f.record('clean', [])
    f.record('a')
    f.run(['reflect', '--compact', '--expect-batch', 'b-missing'], null, true)
    assert.ok(!fs.existsSync(f.batch))
    for (const id of ['b', 'c', 'd']) f.record(id)
    const original = read(f.batch)
    assert.equal(original.attempts, 0)
    f.run(['reflect', '--compact', '--expect-batch', 'b-stale'], null, true)
    assert.deepEqual(read(f.batch), original)
    const guarded = ['--expect-batch', original.id, '--expect-attempt', '0']
    const view = f.compact(...guarded)
    assert.equal(view.records.length, 4)
    assert.equal(view.batch.records, 5)
    f.run(['reflect', '--compact', ...guarded], null, true)
    assert.equal(read(f.batch).attempts, 1)
    const input = payload(view, [draft(view.records)])
    const next = f.compact('--expect-batch', original.id)
    f.submit(input, true)
    input.attempt = next.batch.attempts
    const result = f.submit(input)
    const [saved] = f.list().pending
    assert.deepEqual(result, { closed: true, id: original.id, proposals: [{ id: saved.id, claim: saved.claim }],
      autoMerge: { enabled: false, merged: [], skipped: [] } })
    assert.deepEqual(f.memory(), [])
    assert.equal(read(path.join(f.root, 'batches', `${original.id}.json`)).produced, 1)
    f.submit(input, true)
    f.record('new')
    f.run(['reflect', '--compact', ...guarded], null, true)
    assert.ok(!fs.existsSync(f.batch))
    const switched = f.compact()
    f.submit({ ...input, attempt: switched.batch.attempts, drafts: [] }, true)
    assert.equal(read(f.batch).id, switched.batch.id)
    assert.deepEqual(f.submit(payload(switched, [])).proposals, [])
  }
  {
    const f = fixture('validation')
    f.record('first')
    f.record('second', [{ ...signal, type: 'S2' }])
    const view = f.compact()
    const valid = draft(view.records)
    const input = payload(view, [valid], true)
    const snapshot = read(f.batch)
    const evidence = valid.evidence[0]
    for (const patch of [
      { id: 'p-20000101-001' }, { risk: 'low' }, { force: true }, { promotedFrom: ['x', 'y'] },
      { scope: 'skill' }, { target: 'other' }, { action: 'amend' }, { claim: ' ' }, { claim: 'x'.repeat(301) },
      { confidence: 'sure' }, { confidence: undefined }, { evidence: [] }, { evidence: [evidence, evidence] },
      ...[{ step: 0 }, { step: 2 }, { step: 3 }, { session: 'outside' }, { signal: 'S2' }, { source: 'plugin' }]
        .map((item) => ({ evidence: [{ ...evidence, ...item }] })),
    ]) f.submit({ ...input, drafts: [valid, { ...valid, claim: 'another', ...patch }] }, true)
    for (const bad of ['{', ' '.repeat(70000) + JSON.stringify(input), { ...input, auto: 'true' },
      { ...input, auto: undefined }, { ...input, force: true }, { ...input, attempt: 0 },
      { ...input, drafts: [valid, { ...valid, claim: ` ${valid.claim} ` }] },
      { ...input, drafts: Array.from({ length: 4 }, (_, i) => ({ ...valid, claim: `claim ${i}` })) },
    ]) f.submit(bad, true)
    f.run(['reflect-submit', '--force'], input, true)
    assert.deepEqual(read(f.batch), snapshot)
    assert.deepEqual(f.list().pending, [])
    assert.deepEqual(f.memory(), [])
    const result = f.submit(input)
    assert.equal(result.autoMerge.skipped.length, 1)
    assert.equal(f.list().pending.length, 1)
  }
  {
    const f = fixture('auto')
    f.config({ MAX_PROPOSALS_PER_BATCH: 8 })
    for (const id of ['one', 'two', 'three', 'four']) f.record(id)
    f.record('one')
    f.record('untrusted', [signal], 'agent')
    f.record('untrusted')
    f.record('feedback', [{ type: 'S2', categories: { preference: 1 } }])
    f.record('feedback', [{ type: 'S2', categories: { explicit: 1 } }])
    const view = f.compact()
    const strong = draft(view.records.slice(0, 4))
    const old = { ...strong, claim: 'Already pending', id: `p-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-001` }
    const file = path.join(f.root, 'old.json')
    fs.writeFileSync(file, JSON.stringify(old))
    f.run(['propose', '--file', file])
    f.submit(payload(view, [{ ...strong, claim: 'already  PENDING' }], true), true)
    const weak = draft(view.records, 'weak')
    const drafts = [strong, { ...strong, claim: 'skip review' }, { ...strong, claim: 'low', confidence: 'medium' },
      { ...weak, claim: 'same session', evidence: weak.evidence.slice(1, 3).concat(weak.evidence[0], weak.evidence[4]) },
      { ...weak, claim: 'agent', evidence: weak.evidence.slice(0, 3).concat(weak.evidence[5]) },
      { ...weak, claim: 'preference', evidence: weak.evidence.slice(0, 3).concat(weak.evidence[7]) }]
    const result = f.submit(payload(view, drafts, true))
    const memories = f.memory()
    assert.equal(memories.length, 2)
    assert.equal(memories[0].claim, strong.claim)
    assert.equal(memories[1].claim, 'low')
    assert.deepEqual(result.autoMerge.merged, [
      { id: result.proposals[0].id, memoryId: memories[0].id },
      { id: result.proposals[2].id, memoryId: memories[1].id },
    ])
    assert.equal(result.autoMerge.enabled, true)
    assert.equal(result.autoMerge.skipped.length, 4)
    assert.ok(result.autoMerge.skipped.every((item) => item.reason))
    const { pending, merged } = f.list()
    assert.equal(pending.length, 5)
    assert.deepEqual(result.autoMerge.skipped.slice(-3).map((item) => item.reason),
      ['evidence-not-independent', 'evidence-untrusted-source', 'evidence-correction-weak'])
    assert.equal(pending.find((p) => p.id === old.id).claim, old.claim)
    assert.deepEqual(merged[0].overrode, ['auto-merge'])
    f.record('next')
    const next = f.compact()
    f.submit(payload(next, [draft(next.records)], true), true)
    assert.equal(f.memory().length, 2)
    assert.equal(f.run(['reflect', '--done']).closed, true)
  }
  {
    const f = fixture('auto-medium')
    f.config({ MAX_PROPOSALS_PER_BATCH: 8 })
    for (const id of ['s1', 's2', 's3', 's4']) f.record(id)
    f.record('s5', [{ type: 'S2', categories: { explicit: 1 } }])
    const view = f.compact()
    const evidence = (...sessions) => sessions.map((session) => {
      const index = view.records.findIndex((row) => row.session === session)
      assert.ok(index >= 0, session)
      return { session, step: index + 1, signal: view.records[index].signals[0].type }
    })
    const make = (claim, confidence, entries) => ({
      scope: 'memory', action: 'add', target: 'memory.jsonl', claim, confidence, evidence: entries,
    })
    const result = f.submit(payload(view, [
      make('两条独立机械证据', 'medium', evidence('s1', 's2')),
      make('单条机械证据', 'medium', evidence('s3')),
      make('声明过高', 'high', evidence('s1', 's2')),
      make('单条弱反馈', 'low', evidence('s5')),
    ], true))
    assert.deepEqual(result.autoMerge.merged.map((item) => result.proposals.find((p) => p.id === item.id).claim),
      ['两条独立机械证据', '单条机械证据'])
    const skipped = Object.fromEntries(result.autoMerge.skipped.map((item) => {
      const proposal = result.proposals.find((p) => p.id === item.id)
      return [proposal.claim, item.reason]
    }))
    assert.equal(skipped['声明过高'], 'confidence-not-earned(medium)')
    assert.equal(skipped['单条弱反馈'], 'confidence-below-threshold')
    assert.equal(f.memory().length, 2)
  }
  {
    const f = fixture('auto-history-ids')
    for (const id of ['auto-a', 'auto-b', 'auto-c', 'auto-d']) f.record(id)
    const view = f.compact()
    const prefix = `p-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-`
    // 共享记忆可能来自另一个副本，本机没有对应提案文件。
    const old = { id: 'm-old', claim: '旧规则', status: 'retired', proposal: `${prefix}001`, retiredBy: `${prefix}002` }
    fs.appendFileSync(path.join(f.root, 'memory.jsonl'), JSON.stringify(old) + '\n')
    const result = f.submit(payload(view, [draft(view.records)], true))
    const [original, added] = f.memory()
    assert.deepEqual(original, old)
    assert.equal(result.proposals[0].id, `${prefix}003`)
    assert.equal(added.proposal, `${prefix}003`)
    assert.deepEqual(result.autoMerge.merged, [{ id: added.proposal, memoryId: added.id }])
  }
  {
    const f = fixture('auto-lifecycle')
    f.config({ AUTO_MERGE_MEMORY_ADD: true })
    for (const id of ['auto-a', 'auto-b', 'auto-c', 'auto-d']) f.record(id)
    const id = 'p-20261216-107'
    const proposal = { ...draft(f.compact().records), id, kind: 'rule', tags: ['base'],
      validFrom: '2026-01-01', validUntil: '2026-12-31' }
    const file = path.join(f.root, 'auto.json')
    fs.writeFileSync(file, JSON.stringify(proposal))
    f.run(['propose', '--file', file])
    // 让记忆先落盘，再阻塞提案结算。重试批次不能重复写入，人工采纳应能复验原行。
    const merged = path.join(f.root, 'proposals', 'merged', `${id}.json`)
    fs.mkdirSync(merged)
    f.run(['reflect', '--done'], null, true)
    fs.rmdirSync(merged)
    const [entry] = f.memory()
    for (const key of ['claim', 'kind', 'evidence', 'tags', 'validFrom', 'validUntil']) {
      assert.deepEqual(entry[key], proposal[key], key)
    }
    assert.equal(entry.status, 'merged')
    assert.equal(entry.project, fs.realpathSync(f.cwd))
    assert.equal(entry.proposal, id)
    assert.deepEqual(f.run(['reflect', '--done']).autoMerge, {
      enabled: true, merged: [], skipped: [{ id, reason: 'interrupted-memory-change' }],
    })
    assert.equal(f.list().pending[0].id, id)
    assert.equal(f.run(['proposal', 'accept', id]).risk, 'low')
    assert.equal(read(merged).memoryId, entry.id)
    assert.deepEqual(f.memory(), [entry])
    f.run(['proposal', 'rollback', id])
    assert.equal(f.memory()[0].status, 'rolled_back')
  }
  {
    const f = fixture('history')
    for (const id of ['a', 'b', 'c', 'd']) f.record(id)
    const view = f.compact()
    const retired = draft(view.records, 'Retired')
    const rejected = draft(view.records, 'Rejected')
    fs.appendFileSync(path.join(f.root, 'memory.jsonl'), JSON.stringify({ id: 'm-old', claim: 'retired', status: 'retired' }) + '\n')
    for (const n of [1, 2, 3]) {
      const id = `p-20261201-00${n}`
      fs.writeFileSync(path.join(f.root, 'proposals', 'rejected', `${id}.json`),
        JSON.stringify({ ...rejected, id, rejectedAt: new Date().toISOString() }))
    }
    const result = f.submit(payload(view, [retired, rejected], true))
    assert.deepEqual(result.autoMerge.merged, [])
    assert.match(result.autoMerge.skipped[0].reason, /revives-retired/)
    assert.match(result.autoMerge.skipped[1].reason, /repeat-rejected/)
    assert.equal(f.list().pending.length, 2)
    assert.equal(f.memory().length, 1)
  }
  {
    const f = fixture('concurrent')
    const transcript = path.join(f.cwd, 'fixture.jsonl')
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: {
      role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'exit 7' }],
    } }) + '\n')
    f.run(['hook', '--tool', 'claude-code'], { cwd: f.cwd, session_id: 'native', transcript_path: transcript })
    for (const id of ['a', 'b', 'c']) f.record(id)
    const view = f.compact()
    assert.equal(view.records[0].source, 'native-hook')
    const input = payload(view, [draft(view.records)], true)
    const results = (await Promise.all([f.compete(input), f.compete(input)])).map(JSON.parse)
    assert.equal(results.filter((r) => r.closed).length, 1)
    assert.equal(results.filter((r) => r.code === 3).length, 1)
    assert.equal(f.list().merged.length, 1)
    assert.equal(f.memory().length, 1)
  }
  {
    const f = fixture('interrupted')
    f.record('s')
    const view = f.compact()
    const archive = path.join(f.root, 'batches')
    fs.rmdirSync(archive)
    fs.writeFileSync(archive, '阻止批次归档')
    f.submit(payload(view, [draft(view.records)]), true)
    fs.unlinkSync(archive)
    assert.equal(f.list().pending.length, 1)
    f.submit(payload(view, [draft(view.records, '另一条主张')]), true)
    f.submit(payload(view, [], true), true)
    assert.equal(f.list().pending.length, 1)
    assert.ok(fs.existsSync(f.batch))
    assert.equal(f.run(['reflect', '--cancel']).closed, true)
  }
  console.log('reflect-submit ok')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
