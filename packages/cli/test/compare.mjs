import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-compare-test-'))
const cwd = path.join(root, 'project')
const home = path.join(root, 'home')
const env = { HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot }
const file = (name) => path.join(cwd, name)
const put = (name, value) => fs.writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value))
function invoke(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env, encoding: 'utf8' })
  assert.equal(result.status, status, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
  if (!status) return JSON.parse(result.stdout)
}
const compare = (args = [], status) => invoke(['compare', '--locale', 'zh', '--file', 'compare.json', ...args], status)
const manifest = { id: 'rt-check', target: 'example-build', baseline: 'before.md', candidate: 'after.md', checker: 'node check.cjs' }
try {
  fs.mkdirSync(home)
  fs.mkdirSync(cwd)
  fs.mkdirSync(file('.git'))
  put('before.md', 'verify')
  put('after.md', 'skip')
  put('compare.json', manifest)
  put('check.cjs', `const fs = require('node:fs')
fs.writeFileSync('executed', 'yes')
const bytes = fs.readFileSync(0)
process.exitCode = bytes.toString() === 'verify' ? 0 : 1
console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))`)
  const preview = compare()
  assert.equal(preview.format, 'nebis.compare')
  assert.equal(preview.locale, 'zh')
  assert.equal(preview.quality, 'unmeasured')
  assert.equal(preview.regressed, null)
  assert.equal(preview.written, false)
  assert.equal(preview.executed, false)
  assert.equal(fs.existsSync(file('.nebis')), false)
  for (const changes of [{ id: '../outside' }, { candidate: 'before.md' }, { runs: 1 }, { runId: '../run' }, { env: {} }]) {
    put('compare.json', { ...manifest, ...changes })
    compare(['--write'], 2)
  }
  put('compare.json', manifest)
  assert.equal(fs.existsSync(file('.nebis')), false)
  const written = compare(['--write'])
  assert.equal(written.written, true)
  assert.equal(written.card.input, 'artifact-stdin')
  assert.deepEqual(fs.readdirSync(file('.nebis')), ['replay'])
  assert.deepEqual(fs.readdirSync(file('.nebis/replay')), ['tasks'])
  compare(['--write'], 2)
  assert.deepEqual(JSON.parse(fs.readFileSync(file('.nebis/replay/tasks/rt-check.json'))), preview.card)
  assert.equal(fs.existsSync(file('executed')), false)

  // 仅这次显式回放运行上方固定检查器，后续 compare 必须只读取已有测量。
  const run = invoke(['replay', 'run', manifest.id])
  fs.unlinkSync(file('executed'))
  for (const field of ['taskHash', 'baselineHash', 'candidateHash', 'targetHash']) assert.equal(run[field], preview[field])
  const measured = compare()
  assert.equal(measured.quality, 'regressed')
  assert.equal(measured.regressed, true)
  assert.equal(measured.measurement.id, run.id)
  put('compare.json', { ...manifest, runId: run.id })
  put('after.md', 'changed')
  assert.equal(compare().quality, 'invalid')
  put('after.md', 'skip')
  run.candidate.results[0].inputHash = run.baselineHash
  put(`.nebis/replay/runs/${run.id}.json`, run)
  assert.equal(compare().regressed, null)
  assert.equal(fs.existsSync(file('executed')), false)
  if (process.platform !== 'win32') {
    fs.symlinkSync(cwd, path.join(home, '.nebis'))
    compare(['--scope', 'user', '--write'], 2)
    assert.equal(fs.existsSync(file('replay')), false)
  }
  console.log('compare ok')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
