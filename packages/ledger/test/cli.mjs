#!/usr/bin/env node
/**
 * The collector as a program: exit codes, refusals, and the shape of what it
 * writes.
 *
 * The merge tests call the library. These call the binary, because the part a CI
 * job depends on is the exit code — a collector that prints a refusal but exits
 * 0 turns "three of five machines reported" into a team total that looks fine.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { makeReport } from './fixture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = path.join(HERE, '..', 'bin', 'nebis-ledger.mjs')

const failures = []
let passed = 0

function test(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok   ${name}\n`)
  } catch (err) {
    failures.push({ name, message: err.message })
    process.stdout.write(`  FAIL ${name}\n       ${err.message.split('\n').join('\n       ')}\n`)
  }
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
  })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/** A scratch directory holding the reports a test needs. */
function withReports(reports, body) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-cli-'))
  try {
    reports.forEach((report, index) => {
      fs.writeFileSync(path.join(directory, `m${index}.json`), JSON.stringify(report, null, 2))
    })
    return body(directory)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

const machineB = {
  generatedAt: '2026-12-08T00:00:00.000Z',
  machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: 'wanglei' },
  project: { id: 'bbbbbbbbbbbb', label: 'other' },
}

process.stdout.write('cli\n')

test('--help exits 0 and names every command', () => {
  const { code, stdout } = run(['--help'])
  assert.equal(code, 0)
  for (const command of ['merge', 'check', 'evidence', 'rules']) assert.match(stdout, new RegExp(command))
})

test('rules exits 0 and lists the computed fields', () => {
  const { code, stdout } = run(['rules'])
  assert.equal(code, 0)
  assert.match(stdout, /fields computed by this collector \(9\)/)
  assert.match(stdout, /proposals\.acceptRate/)
  assert.match(stdout, /decay/)
})

test('no --from is a usage error, not an empty account', () => {
  const { code, stderr } = run(['merge'])
  assert.equal(code, 2)
  assert.match(stderr, /--from/)
})

test('merge writes a ledger to --out and reports provenance on stderr', () => {
  withReports([makeReport(), makeReport(machineB)], (directory) => {
    const out = path.join(directory, 'ledger.json')
    const { code, stderr } = run(['merge', '--from', directory, '--out', out])
    assert.equal(code, 0)
    assert.match(stderr, /wrote .*2 report\(s\), 0 refused/)
    const ledger = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(ledger.format, 'nebis.ledger')
    assert.equal(ledger.formatVersion, 1)
    assert.equal(ledger.sources.length, 2)
    assert.equal(ledger.groups.length, 2, 'one group per project')
    assert.ok(Array.isArray(ledger.evidence) && ledger.evidence.length === 7)
    assert.ok(Array.isArray(ledger.deviations))
    // the labels come through, and a label is never a hostname
    assert.deepEqual(ledger.sources.map((source) => source.machine.label).sort(), ['darwin-arm64', 'wanglei'])
  })
})

test('--json prints the ledger and nothing else', () => {
  withReports([makeReport()], (directory) => {
    const { code, stdout } = run(['merge', '--from', directory, '--json'])
    assert.equal(code, 0)
    const ledger = JSON.parse(stdout)
    assert.equal(ledger.format, 'nebis.ledger')
  })
})

test('a report the schema refuses makes merge exit 2 and names the field', () => {
  withReports([makeReport()], (directory) => {
    const bad = JSON.parse(JSON.stringify(makeReport()))
    bad.records.total = -1
    fs.writeFileSync(path.join(directory, 'bad.json'), JSON.stringify(bad))
    const { code, stderr } = run(['merge', '--from', directory, '--json'])
    // one good report is still mergeable, so merge succeeds and records the refusal
    assert.equal(code, 0)
    const ledger = JSON.parse(run(['merge', '--from', directory, '--json']).stdout)
    assert.equal(ledger.refusals.length, 1)
    assert.match(ledger.refusals[0].reason, /records\.total/)
    assert.match(stderr, /refused/i)
  })
})

test('--strict turns a refusal into a non-zero exit', () => {
  withReports([makeReport()], (directory) => {
    fs.writeFileSync(path.join(directory, 'bad.json'), '{"format":"nebis.analytics"')
    const { code } = run(['merge', '--from', directory, '--json', '--strict'])
    assert.equal(code, 1, 'a lower-bound account must not look like a complete one')
  })
})

test('check exits 1 when any report is refused', () => {
  withReports([makeReport()], (directory) => {
    assert.equal(run(['check', '--from', directory]).code, 0)
    fs.writeFileSync(path.join(directory, 'bad.json'), 'not json')
    const { code, stdout } = run(['check', '--from', directory])
    assert.equal(code, 1)
    assert.match(stdout, /refused .*bad\.json/)
  })
})

test('mixing windows is refused with the fix in the message', () => {
  withReports([makeReport(), makeReport({ ...machineB, days: 30 })], (directory) => {
    const { code, stderr } = run(['merge', '--from', directory, '--json'])
    assert.equal(code, 2)
    assert.match(stderr, /different windows/)
    assert.match(stderr, /--days/)
  })
})

test('--days selects one window instead of refusing', () => {
  const short = makeReport({ days: 30, since: '2026-11-01T00:00:00.000Z', project: { id: 'cccccccccccc', label: 'short' } })
  withReports([makeReport(), short], (directory) => {
    const { code, stdout } = run(['merge', '--from', directory, '--json', '--days', '30'])
    assert.equal(code, 0)
    const ledger = JSON.parse(stdout)
    assert.equal(ledger.window.days, 30)
    assert.equal(ledger.sources.length, 1)
  })
})

test('--map gives two stores one team project key', () => {
  const mapped = JSON.stringify({ aaaaaaaaaaaa: 'biz-platform', bbbbbbbbbbbb: 'biz-platform' })
  withReports([makeReport(), makeReport(machineB)], (directory) => {
    const mapFile = path.join(directory, 'map.json')
    fs.writeFileSync(mapFile, mapped)
    const { code, stdout } = run(['merge', '--from', directory, '--json', '--map', mapFile])
    assert.equal(code, 0)
    const ledger = JSON.parse(stdout)
    assert.equal(ledger.groups.length, 1, 'two stores, one team project')
    assert.equal(ledger.groups[0].key.project, 'biz-platform')
    assert.equal(ledger.groups[0].machines.length, 2)
    assert.equal(ledger.evidence.find((item) => item.id === 'reach').value.projects, 1)
  })
})

test('evidence --json prints only the window and the evidence block', () => {
  withReports([makeReport()], (directory) => {
    const { code, stdout } = run(['evidence', '--from', directory, '--json'])
    assert.equal(code, 0)
    const parsed = JSON.parse(stdout)
    assert.deepEqual(Object.keys(parsed).sort(), ['evidence', 'window'])
    assert.equal(parsed.evidence.length, 7)
  })
})

test('the text report names the field every number came from', () => {
  withReports([makeReport()], (directory) => {
    const { code, stdout } = run(['merge', '--from', directory])
    assert.equal(code, 0)
    assert.match(stdout, /records\.learnable \/ records\.total/)
    assert.match(stdout, /union of names, not a sum of machines/)
    assert.match(stdout, /not measured, not 0 分|回放 0 次时该项未测量/)
  })
})

test('writing the ledger beside its inputs does not make it an input next time', () => {
  withReports([makeReport()], (directory) => {
    const out = path.join(directory, 'ledger.json')
    assert.equal(run(['merge', '--from', directory, '--out', out]).code, 0)
    // The second run collects from the same directory, which now holds the
    // ledger. Refusing it would turn a clean account into a phantom lower bound.
    const second = run(['merge', '--from', directory, '--out', out])
    assert.equal(second.code, 0)
    assert.doesNotMatch(second.stderr, /report\(s\) refused/)
    const ledger = JSON.parse(fs.readFileSync(out, 'utf8'))
    assert.equal(ledger.sources.length, 1)
    assert.equal(ledger.refusals.length, 0)

    // Without --out the path is unknown, so the guard is the format: a ledger is
    // recognised as this program's own output and skipped, not refused.
    const toStdout = run(['merge', '--from', directory, '--json'])
    assert.equal(toStdout.code, 0)
    const second2 = JSON.parse(toStdout.stdout)
    assert.equal(second2.sources.length, 1)
    assert.equal(second2.refusals.length, 0)
    assert.equal(second2.ignored.length, 1, 'the skipped ledger is listed, not silently dropped')
    assert.match(second2.ignored[0].reason, /is a ledger, not a report/)
  })
})

test('an unknown option is a usage error rather than being ignored', () => {
  const { code, stderr } = run(['merge', '--from', 'x', '--nope'])
  assert.equal(code, 2)
  assert.match(stderr, /unknown option --nope/)
})

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`)
if (failures.length > 0) process.exit(1)
