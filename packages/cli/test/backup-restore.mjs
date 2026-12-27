/**
 * P0-04: preview-first store backup/restore, integrity checks and non-destructive restore.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const BIN = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-backup-restore-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of Object.keys(env)) if (/^NEBIS_/.test(key)) delete env[key]
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) delete env[key]
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? project,
      env: { ...env, ...(opts.env ?? {}) },
      input: opts.input,
      encoding: 'utf8',
      timeout: 30000,
    })
  const init = run(['init', '--scope', 'project', '--json'])
  assert.equal(init.status, 0, init.stderr)
  return { root, home, project, env, run }
}

function json(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('P0-04: project backup excludes locks/temp, previews first and restores all core store files', (t) => {
  const fx = makeFixture(t)
  const store = path.join(fx.project, '.nebis')
  assert.equal(fx.run(['add', 'Always state tax on quotes.', '--no-export', '--json']).status, 0)
  const drafted = json(fx.run(['add', 'Draft rule sample.', '--draft', '--json']))
  const skillFile = path.join(store, 'skills', 'recovery-demo', 'SKILL.md')
  fs.mkdirSync(path.dirname(skillFile), { recursive: true })
  fs.writeFileSync(skillFile, '---\nname: recovery-demo\ndescription: backup demo\n---\nFollow the checklist.\n')
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ N_TASKS: 7, CUSTOM_FLAG: true }, null, 2) + '\n')
  assert.ok(fs.existsSync(path.join(store, 'proposals', 'pending', `${drafted.id}.json`)))
  assert.ok(fs.readFileSync(path.join(store, 'ledger.jsonl'), 'utf8').trim().length > 0)

  // Volatile files must never enter the snapshot.
  fs.writeFileSync(path.join(store, '.lock'), '999999 1 live\n')
  fs.writeFileSync(path.join(store, '.lock.steal'), 'steal\n')
  fs.mkdirSync(path.join(store, 'publish', 'locks'), { recursive: true })
  fs.writeFileSync(path.join(store, 'publish', 'locks', 'job.lock'), 'lock\n')
  fs.mkdirSync(path.join(store, '.tx'), { recursive: true })
  fs.writeFileSync(path.join(store, '.tx', 'active.json'), '{"txId":"x"}\n')
  fs.writeFileSync(path.join(store, '.tx', 'ledger-append.lock'), '123 1 token\n')
  fs.writeFileSync(path.join(store, 'memory.jsonl.tmp-123-abc'), 'temp\n')
  const outside = path.join(fx.root, 'outside.txt')
  fs.writeFileSync(outside, 'outside\n')
  fs.symlinkSync(outside, path.join(store, 'linked-file.txt'))

  const backupDir = path.join(fx.root, 'backups', 'project-1')
  const preview = fx.run(['ops', 'backup', backupDir, '--json'])
  assert.equal(preview.status, 0, preview.stderr)
  const previewPayload = JSON.parse(preview.stdout)
  assert.equal(previewPayload.dryRun, true)
  assert.equal(previewPayload.written, false)
  assert.equal(previewPayload.targetExists, false)
  assert.ok(previewPayload.count > 0)
  assert.ok(!fs.existsSync(backupDir), 'backup preview must not create the target')
  const paths = previewPayload.files.map((entry) => entry.path)
  for (const expected of [
    'memory.jsonl', 'config.json', 'ledger.jsonl',
    'skills/recovery-demo/SKILL.md', `proposals/pending/${drafted.id}.json`,
  ]) assert.ok(paths.includes(expected), `backup misses ${expected}: ${JSON.stringify(paths)}`)
  const skipped = Object.fromEntries(previewPayload.skipped.map((item) => [item.path, item.reason]))
  assert.equal(skipped['.lock'], 'lock')
  assert.equal(skipped['.lock.steal'], 'lock')
  assert.equal(skipped['publish/locks'], 'lock')
  assert.equal(skipped['.tx/active.json'], 'active-transaction')
  assert.equal(skipped['.tx/ledger-append.lock'], 'lock')
  assert.equal(skipped['memory.jsonl.tmp-123-abc'], 'temp')
  assert.equal(skipped['linked-file.txt'], 'symlink')
  // A live lock would block the writer's own lock; the backup writer's lock is
  // excluded from the snapshot, so remove the fixture lock before writing.
  fs.rmSync(path.join(store, '.lock'))
  fs.rmSync(path.join(store, '.lock.steal'))

  const written = json(fx.run(['ops', 'backup', backupDir, '--write', '--json']))
  assert.equal(written.dryRun, false)
  assert.equal(written.written, true)
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.format, 'nebis.backup')
  assert.equal(manifest.scope, 'project')
  assert.ok(manifest.excludedPatterns.includes('.lock'))
  const manifestPaths = manifest.entries.map((entry) => entry.path)
  for (const forbidden of [
    '.lock', '.lock.steal', 'publish/locks/job.lock', '.tx/active.json', '.tx/ledger-append.lock',
    'memory.jsonl.tmp-123-abc', 'linked-file.txt',
  ]) assert.ok(!manifestPaths.includes(forbidden), `snapshot includes excluded ${forbidden}`)
  assert.ok(!fs.existsSync(path.join(backupDir, 'store', '.lock')))
  assert.ok(!fs.existsSync(path.join(backupDir, 'store', 'memory.jsonl.tmp-123-abc')))
  const manifestBefore = fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8')

  // Existing backup targets are never overwritten.
  const refusedAgain = fx.run(['ops', 'backup', backupDir, '--write', '--json'])
  assert.equal(refusedAgain.status, 3)
  assert.equal(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'), manifestBefore)
  const inside = fx.run(['ops', 'backup', path.join(store, 'inside-backup'), '--write', '--json'])
  assert.equal(inside.status, 3)
  assert.ok(!fs.existsSync(path.join(store, 'inside-backup')))

  // Save originals, then simulate corruption/loss of memory, proposal, skill, ledger and config.
  const originals = {
    memory: fs.readFileSync(path.join(store, 'memory.jsonl')),
    config: fs.readFileSync(path.join(store, 'config.json')),
    ledger: fs.readFileSync(path.join(store, 'ledger.jsonl')),
    skill: fs.readFileSync(skillFile),
    proposal: fs.readFileSync(path.join(store, 'proposals', 'pending', `${drafted.id}.json`)),
  }
  fs.writeFileSync(path.join(store, 'memory.jsonl'), '{broken\n')
  fs.writeFileSync(path.join(store, 'config.json'), '{broken')
  fs.writeFileSync(path.join(store, 'ledger.jsonl'), '{"ts":"cut')
  fs.writeFileSync(skillFile, '<<<<<<< HEAD\nbroken\n')
  fs.rmSync(path.join(store, 'proposals', 'pending', `${drafted.id}.json`))
  const extraFile = path.join(store, 'new-after-backup.txt')
  fs.writeFileSync(extraFile, 'newer data must survive restore\n')
  // Clean the volatile fixtures so restore does not hit a pending transaction.
  for (const name of ['.lock', '.lock.steal', 'publish/locks/job.lock', '.tx/active.json', '.tx/ledger-append.lock', 'memory.jsonl.tmp-123-abc', 'linked-file.txt']) {
    fs.rmSync(path.join(store, name), { force: true })
  }

  // A tampered backup fails integrity checks before touching the store.
  const backupMemory = path.join(backupDir, 'store', 'memory.jsonl')
  const backupMemoryBytes = fs.readFileSync(backupMemory)
  fs.appendFileSync(backupMemory, 'tamper\n')
  const tampered = fx.run(['ops', 'restore', backupDir, '--json'])
  assert.equal(tampered.status, 3)
  assert.match(tampered.stdout + tampered.stderr, /integrity check/)
  fs.writeFileSync(backupMemory, backupMemoryBytes)

  // Restore preview changes nothing and lists creates/updates/preserved extras.
  const restorePreview = fx.run(['ops', 'restore', backupDir, '--json'])
  assert.equal(restorePreview.status, 0, restorePreview.stderr)
  const plan = JSON.parse(restorePreview.stdout)
  assert.equal(plan.dryRun, true)
  assert.equal(plan.written, false)
  assert.ok(plan.counts.create >= 1, JSON.stringify(plan.counts))
  assert.ok(plan.counts.update >= 4, JSON.stringify(plan.counts))
  const actions = Object.fromEntries(plan.changes.map((change) => [change.path, change.action]))
  assert.equal(actions['memory.jsonl'], 'update')
  assert.equal(actions['config.json'], 'update')
  assert.equal(actions['ledger.jsonl'], 'update')
  assert.equal(actions['skills/recovery-demo/SKILL.md'], 'update')
  assert.equal(actions[`proposals/pending/${drafted.id}.json`], 'create')
  assert.ok(plan.extra.some((item) => item.path === 'new-after-backup.txt'))
  assert.equal(fs.readFileSync(path.join(store, 'memory.jsonl'), 'utf8'), '{broken\n')
  assert.ok(!fs.existsSync(path.join(store, 'proposals', 'pending', `${drafted.id}.json`)))

  // Explicit confirmation applies the restore and preserves newer extra files.
  const restored = json(fx.run(['ops', 'restore', backupDir, '--write', '--json']))
  assert.equal(restored.dryRun, false)
  assert.equal(restored.written, true)
  assert.equal(restored.restored, plan.counts.create + plan.counts.update)
  assert.deepEqual(fs.readFileSync(path.join(store, 'memory.jsonl')), originals.memory)
  assert.deepEqual(fs.readFileSync(path.join(store, 'config.json')), originals.config)
  assert.deepEqual(fs.readFileSync(path.join(store, 'ledger.jsonl')), originals.ledger)
  assert.deepEqual(fs.readFileSync(skillFile), originals.skill)
  assert.deepEqual(fs.readFileSync(path.join(store, 'proposals', 'pending', `${drafted.id}.json`)), originals.proposal)
  assert.equal(fs.readFileSync(extraFile, 'utf8'), 'newer data must survive restore\n')

  // Restore refuses while a transaction journal is pending.
  fs.mkdirSync(path.join(store, '.tx'), { recursive: true })
  fs.writeFileSync(path.join(store, '.tx', 'active.json'), '{"txId":"pending"}\n')
  const blocked = fx.run(['ops', 'restore', backupDir, '--write', '--json'])
  assert.equal(blocked.status, 3)
  assert.match(blocked.stdout + blocked.stderr, /unfinished transaction journal/)
  fs.rmSync(path.join(store, '.tx'), { recursive: true, force: true })

  // No new top-level command was added.
  const topLevel = fx.run(['backup', backupDir, '--json'])
  assert.equal(topLevel.status, 2)
  const missing = fx.run(['ops', 'restore', path.join(fx.root, 'missing-backup'), '--write', '--json'])
  assert.equal(missing.status, 3)
})

test('P0-04: user-scope backup/restore works in an isolated HOME', (t) => {
  const fx = makeFixture(t)
  const store = path.join(fx.home, '.nebis')
  const initUser = fx.run(['init', '--scope', 'user', '--json'])
  assert.equal(initUser.status, 0, initUser.stderr)
  const widened = fx.run(['add', 'User scope rule.', '--scope', 'user', '--no-export', '--json'])
  assert.equal(widened.status, 0, widened.stderr || widened.stdout)
  fs.writeFileSync(path.join(store, 'config.json'), JSON.stringify({ N_TASKS: 3 }, null, 2) + '\n')
  const backupDir = path.join(fx.root, 'backups', 'user-1')
  const created = json(fx.run(['ops', 'backup', backupDir, '--scope', 'user', '--write', '--json']))
  assert.equal(created.scope, 'user')
  assert.equal(created.written, true)
  const memoryBefore = fs.readFileSync(path.join(store, 'memory.jsonl'))
  const configBefore = fs.readFileSync(path.join(store, 'config.json'))
  fs.writeFileSync(path.join(store, 'memory.jsonl'), 'broken\n')
  fs.writeFileSync(path.join(store, 'config.json'), '{bad')
  const plan = json(fx.run(['ops', 'restore', backupDir, '--scope', 'user', '--json']))
  assert.equal(plan.scope, 'user')
  assert.equal(plan.dryRun, true)
  const restored = json(fx.run(['ops', 'restore', backupDir, '--scope', 'user', '--write', '--json']))
  assert.equal(restored.written, true)
  assert.deepEqual(fs.readFileSync(path.join(store, 'memory.jsonl')), memoryBefore)
  assert.deepEqual(fs.readFileSync(path.join(store, 'config.json')), configBefore)
  const mismatch = fx.run(['ops', 'restore', backupDir, '--scope', 'project', '--json'])
  assert.equal(mismatch.status, 3)
  assert.match(mismatch.stderr, /does not match --scope/)
})
