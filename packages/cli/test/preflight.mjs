import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cmdPreflight, preflight } from '../src/preflight.mjs'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-preflight-')))
const at = name => path.join(root, name)
const write = (name, data) => fs.writeFileSync(at(name), data)
const hash = data => createHash('sha256').update(data).digest('hex')
const check = 'throw Error("never execute this acceptance file")'
const pair = { id: 1, baseline: 'b', candidate: 'c', target: 'src/app.js' }
const manifest = { acceptance: { file: 'check.mjs', sha256: hash(check) }, tasks: [pair] }
const run = (...tasks) => preflight({ ...manifest, tasks }, root)
function reject(report, reason) {
  assert.equal(report.ok, false)
  assert.deepEqual(report.dispatch, [])
  assert.match(report.errors.join('\n'), reason)
}
function cli(flags, args = []) {
  const original = process.stdout.write
  const previous = process.exitCode
  let text = ''
  try {
    process.stdout.write = chunk => { text += chunk; return true }
    process.exitCode = 0
    cmdPreflight({ json: true, ...flags }, args, root)
    const result = JSON.parse(text)
    assert.equal(process.exitCode, result.ok === false ? 1 : 0)
    return result
  } finally {
    process.stdout.write = original
    process.exitCode = previous
  }
}
try {
  write('check.mjs', check)
  for (const dir of ['b', 'c', 'b2', 'c2']) {
    fs.mkdirSync(at(`${dir}/src`), { recursive: true })
    write(`${dir}/task.txt`, 'fix it\n')
    write(`${dir}/src/app.js`, 'initial')
  }
  const second = { ...pair, round: 2, baseline: 'b2', candidate: 'c2', context: 'context.txt' }
  write('c2/context.txt', 'extra')
  write('b2/prior.txt', 'history')
  write('c2/prior.txt', 'history')
  const good = run(pair, second)
  assert.deepEqual(good.errors, [])
  assert.equal(good.ok, true)
  assert.equal(good.dispatch.length, 4)
  assert.deepEqual(good.dispatch[3], {
    id: 1, round: 2, arm: 'candidate', dir: at('c2'), target: at('c2/src/app.js'),
    task: at('c2/task.txt'), prior: at('c2/prior.txt'), context: at('c2/context.txt'),
  })
  reject(run(), /tasks/)
  reject(run(pair, { ...second, round: 1 }), /duplicate/)
  reject(run({ ...pair, candidate: undefined }), /candidate/)
  reject(run({ ...pair, candidate: 'b' }), /overlap/)
  reject(run(pair, { ...second, baseline: 'b/src' }), /overlap/)
  reject(run({ ...pair, target: '../check.mjs' }), /target/)
  reject(run({ ...pair, target: 'task.txt' }), /target/)
  reject(run({ ...pair, baseline: 'check.mjs' }), /directory/)
  const missing = run({ ...pair, baseline: 'absent' }, { ...second, candidate: 'missing' })
  reject(missing, /baseline/)
  assert.match(missing.errors.join('\n'), /candidate/)
  fs.symlinkSync(at('b'), at('alias'), 'dir')
  reject(run({ ...pair, baseline: 'alias' }), /link/)
  fs.symlinkSync(root, at('parent'), 'dir')
  reject(run({ ...pair, baseline: 'parent/b' }), /link/)
  fs.chmodSync(at('b'), 0)
  try { reject(run(pair), /read|EACCES/) } finally { fs.chmodSync(at('b'), 0o755) }
  write('c/task.txt', 'fix it\n\ncontext')
  reject(run(pair), /task.txt/)
  const appended = { ...pair, append: '\ncontext' }
  assert.equal(run(appended).ok, true)
  write('c/task.txt', 'other\n\ncontext')
  reject(run(appended), /task.txt/)
  write('c/task.txt', 'fix it\n')
  write('b/prior.txt', 'before')
  reject(run(pair), /prior.txt/)
  write('c/prior.txt', 'after')
  reject(run(pair), /prior.txt/)
  write('c/prior.txt', 'before')
  write('c/src/app.js', 'changed')
  reject(run(pair), /app.js/)
  write('b/src/app.js', 'changed')
  reject(run({ ...pair, hashes: { 'src/app.js': hash('initial') } }), /app.js/)
  write('b/answer.txt', 'unexpected')
  reject(run(pair), /unexpected/)
  fs.unlinkSync(at('b/answer.txt'))
  write('c2/context.txt', `hint\n${check}\n`)
  reject(run(pair, second), /acceptance/)
  write('c2/context.txt', 'extra')
  for (const dir of ['b', 'c']) write(`${dir}/config`, 'safe')
  const locked = { ...pair, hashes: { config: hash('safe') } }
  assert.equal(run(locked).ok, true)
  write('manifest.json', JSON.stringify({ ...manifest, tasks: [locked] }))
  assert.deepEqual(cli({ file: 'manifest.json' }), run(locked))
  assert.ok(cli({ examples: true }).tasks.length)
  reject(cli({}), /--file/)
  reject(cli({ file: 'manifest.json' }, ['extra']), /usage/i)
  write('check.mjs', 'tampered')
  reject(cli({ file: 'manifest.json' }), /acceptance/)
  write('check.mjs', check)
  write('manifest.json', '{')
  reject(cli({ file: 'manifest.json' }), /JSON/)
  fs.unlinkSync(at('c/src/app.js'))
  fs.linkSync(at('b/src/app.js'), at('c/src/app.js'))
  reject(run(locked), /link/)
  fs.unlinkSync(at('c/src/app.js'))
  fs.symlinkSync(at('b/src/app.js'), at('c/src/app.js'))
  reject(run(locked), /link/)
  assert.equal(fs.readFileSync(at('b/src/app.js'), 'utf8'), 'changed')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
console.log('preflight ok')
