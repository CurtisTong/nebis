/**
 * Deprecation notices for the frozen `eval` aliases (RFC 0.7 §3.4).
 *
 * The notice is one stderr line on the legacy top-level route, never on stdout,
 * never with `--json` for the eval aliases, never for the `nebis eval <cmd>`
 * group form, and never for `today` (D2 is unresolved). `reflection-usage` is
 * frozen too, so both of its routes carry the notice — including under
 * `--json`, the only mode in which it succeeds (stdout stays pure JSON). A cheap command
 * (`preflight --examples`) keeps each spawn offline and store-free.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deprecationHint } from '../src/cli.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-deprecation-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  for (const dir of [home, cwd]) fs.mkdirSync(dir)
  const run = (args) => spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NEBIS_LANG: 'en' },
  })
  return { run, cwd, home }
}

test('non-json top-level eval alias prints the hint to stderr and still succeeds', (t) => {
  const { run } = sandbox(t)
  const legacy = run(['preflight', '--examples'])
  assert.equal(legacy.status, 0, legacy.stderr)
  assert.match(legacy.stderr, /^nebis: 'preflight' is frozen in 0\.7\.x; use 'nebis eval preflight'$/m)
  assert.equal(legacy.stderr.match(/is frozen in 0\.7\.x/g).length, 1, 'exactly one notice per invocation')
  assert.ok(legacy.stdout.length > 0, 'stdout still carries the report')

  const group = run(['eval', 'preflight', '--examples'])
  assert.equal(group.status, 0, group.stderr)
  assert.equal(group.stdout, legacy.stdout, 'the notice changes neither stdout nor its wording')
  assert.doesNotMatch(group.stderr, /frozen/)
})

test('--json suppresses the hint and leaves the JSON document untouched', (t) => {
  const { run } = sandbox(t)
  const result = run(['preflight', '--examples', '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /frozen/)
  assert.doesNotMatch(result.stderr, /nebis:/)
  const payload = JSON.parse(result.stdout)
  assert.equal(typeof payload, 'object')

  const group = run(['eval', 'preflight', '--examples', '--json'])
  assert.equal(group.status, 0, group.stderr)
  assert.equal(group.stdout, result.stdout, '--json output is identical with and without the legacy alias')
})

test('group form nebis eval <cmd> never prints the hint', (t) => {
  const { run } = sandbox(t)
  const group = run(['eval', 'preflight', '--examples'])
  assert.equal(group.status, 0, group.stderr)
  assert.equal(group.stderr, '')
})

test('today top-level is a core help entry and stays silent (D2 unresolved)', (t) => {
  const { run } = sandbox(t)
  const result = run(['today'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /frozen|deprecat|eval today/i)
})

test('reflection-usage prints the hint on both top-level and ops routes, and under --json', (t) => {
  const { run, cwd, home } = sandbox(t)
  assert.equal(run(['init', '--json']).status, 0)
  for (const args of [['reflection-usage', '--scope', 'project'], ['ops', 'reflection-usage', '--scope', 'project']]) {
    // No --json: the notice is human-only, and without --json this command
    // deliberately fails with its usage error after the warning.
    const result = run(args)
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, /^nebis: 'reflection-usage' is frozen in 0\.7\.x; planned to move to @nebis\/dsh$/m)
    assert.equal(result.stderr.match(/is frozen in 0\.7\.x/g).length, 1)
  }
  // The command only succeeds with --json; the notice must reach that caller
  // on stderr while stdout remains the JSON document.
  for (const args of [['reflection-usage', '--scope', 'project', '--json'], ['ops', 'reflection-usage', '--scope', 'project', '--json']]) {
    const receipt = JSON.stringify({ id: '11111111-2222-4333-8444-555555555555', mode: 'auto', outcome: 'started' })
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd, input: receipt, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NEBIS_LANG: 'en' },
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.match(result.stderr, /^nebis: 'reflection-usage' is frozen in 0\.7\.x; planned to move to @nebis\/dsh$/m)
    assert.equal(result.stderr.match(/is frozen in 0\.7\.x/g).length, 1)
    assert.equal(typeof JSON.parse(result.stdout), 'object')
  }
})

test('the hint helper covers the frozen eval aliases and respects locale', () => {
  const evalCommands = ['experiment', 'pilot', 'preflight', 'roi', 'impact', 'cost', 'tasks', 'feedback', 'sync', 'daily', 'weekly', 'insights', 'report', 'analytics', 'outcomes', 'effects', 'compare', 'lessons', 'ranking']
  for (const command of evalCommands) {
    assert.equal(deprecationHint(command), `'${command}' is frozen in 0.7.x; use 'nebis eval ${command}'`)
  }
  assert.equal(deprecationHint('today'), null)
  assert.equal(deprecationHint('eval', ['experiment']), null)
  assert.equal(deprecationHint('recall'), null)
  assert.match(deprecationHint('pilot', [], 'zh'), /已冻结.*nebis eval pilot/)
  assert.match(deprecationHint('reflection-usage'), /planned to move to @nebis\/dsh/)
})
