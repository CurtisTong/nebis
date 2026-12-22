import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { EXIT_CODES, finish, resolveContext } from '../src/cli-core.mjs'
import { layout, readQueueSince } from '../src/store.mjs'

test('resolveContext resolves scope, root and merged config from one place', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-context-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const subdir = path.join(project, 'packages', 'app')
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(path.join(project, '.nebis'), { recursive: true })
  fs.mkdirSync(subdir, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(project, '.nebis', 'config.json'), JSON.stringify({ N_TASKS: 7 }))

  const context = resolveContext({ flags: { scope: 'project' }, cwd: subdir, home })
  assert.equal(context.scope, 'project')
  assert.equal(context.root, fs.realpathSync(path.join(project, '.nebis')))
  assert.equal(context.cwd, subdir)
  assert.equal(context.home, home)
  assert.equal(context.config.N_TASKS, 7)
  assert.equal(context.config.SKILL_VERIFICATION, 'before-after')
})

test('finish emits one JSON failure envelope and sets the exit code', () => {
  const previousExit = process.exitCode
  const previousWrite = process.stdout.write
  let written = ''
  process.stdout.write = (chunk) => {
    written += String(chunk)
    return true
  }
  try {
    finish({ ok: false, detail: 'kept' }, true, 'text', {
      code: EXIT_CODES.PARTIAL,
      error: 'two paths refused',
    })
    assert.equal(process.exitCode, 5)
    assert.deepEqual(JSON.parse(written), {
      ok: false,
      detail: 'kept',
      error: 'two paths refused',
      code: 5,
    })
  } finally {
    process.stdout.write = previousWrite
    process.exitCode = previousExit
  }
})

test('readQueueSince skips dated day files older than its window', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-queue-window-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'project')
  const queue = layout('project', { cwd }).queue
  fs.mkdirSync(queue, { recursive: true })
  const now = Date.parse('2026-12-22T12:00:00.000Z')
  // If the old file were read, its malformed line would be reported or throw.
  fs.writeFileSync(path.join(queue, '2020-01-01.jsonl'), '{not json\n')
  fs.writeFileSync(path.join(queue, '2026-12-22.jsonl'), JSON.stringify({ ts: '2026-12-22T10:00:00.000Z', session: 's' }) + '\n')
  const errors = []
  const rows = readQueueSince('project', now - 86400000, { cwd, onError: (err) => errors.push(err) })
  assert.deepEqual(errors, [])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].session, 's')
})

test('finish leaves success payloads untouched and clears no prior state', () => {
  const previousExit = process.exitCode
  const previousWrite = process.stdout.write
  let written = ''
  process.stdout.write = (chunk) => {
    written += String(chunk)
    return true
  }
  try {
    process.exitCode = undefined
    finish({ ok: true }, true, 'text')
    assert.equal(process.exitCode, undefined)
    assert.deepEqual(JSON.parse(written), { ok: true })
    assert.equal(EXIT_CODES.OK, 0)
    assert.equal(EXIT_CODES.USAGE, 2)
  } finally {
    process.stdout.write = previousWrite
    process.exitCode = previousExit
  }
})
