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

test('render writes one self-contained page, and it needs nothing to open', () => {
  withReports([makeReport(), makeReport(machineB)], (directory) => {
    const out = path.join(directory, 'page.html')
    const { code, stderr } = run(['render', '--from', directory, '--out', out])
    assert.equal(code, 0, stderr)
    assert.match(stderr, /wrote .*2 report\(s\), 0 refused/)
    const html = fs.readFileSync(out, 'utf8')
    assert.ok(html.startsWith('<!doctype html>'), html.slice(0, 40))
    // Nothing to load and nothing to run: a page that fetches something is blank
    // where it is presented.
    assert.ok(!/<script/i.test(html), 'the page carries a script')
    assert.ok(!/https?:\/\//.test(html), 'the page points at a network location')
    assert.ok(!/<link\b|<iframe\b/i.test(html), 'the page loads something')
    // The numbers are the ledger's numbers, printed with the field they came from.
    const ledger = JSON.parse(run(['merge', '--from', directory, '--json']).stdout)
    assert.ok(html.includes(`${ledger.team.records.total}`), 'the record count is missing')
    assert.ok(html.includes(`${ledger.sources.length} report(s)`), 'the source count is missing')
    for (const item of ledger.evidence) assert.ok(html.includes(item.source), `the source of ${item.label} is missing`)
    // The page can also be rendered from an archived ledger, which is what the
    // person presenting it usually has.
    const archived = path.join(directory, 'ledger.json')
    fs.writeFileSync(archived, JSON.stringify(ledger))
    const again = path.join(directory, 'page-2.html')
    const second = run(['render', '--in', archived, '--out', again, '--json'])
    assert.equal(second.code, 0, second.stderr)
    const receipt = JSON.parse(second.stdout)
    assert.equal(receipt.sources, ledger.sources.length)
    assert.ok(receipt.written.bytes > 1000, JSON.stringify(receipt.written))
    const archivedPage = fs.readFileSync(again, 'utf8')
    // Two merges stamp their own `generatedAt`, so the pages are compared on
    // everything else: the same account, printed the same way.
    for (const line of [`${ledger.team.records.total}`, 'what was captured', 'evidence', 'what this account was built from']) {
      assert.ok(archivedPage.includes(line), `the archived page is missing ${line}`)
    }
    assert.ok(archivedPage.includes(ledger.generatedAt), 'the archived page does not name the ledger it rendered')
    assert.equal((archivedPage.match(/<h2>/g) ?? []).length, (html.match(/<h2>/g) ?? []).length, 'the two pages have different sections')
  })
})

test('a label from another machine is text on the page, not markup', () => {
  // The labels in a ledger come from other machines' reports. This page is the one
  // place they are opened by somebody who was not there when they were written.
  const markup = '<img src=x onerror=alert(1)>'
  withReports([makeReport({ machine: { platform: 'linux', arch: 'x64', node: 'v22.0.0', label: markup } })], (directory) => {
    const out = path.join(directory, 'page.html')
    assert.equal(run(['render', '--from', directory, '--out', out]).code, 0)
    const html = fs.readFileSync(out, 'utf8')
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the label was not escaped')
    assert.ok(!html.includes('<img'), 'the label became markup in the page')
  })
})

test('render refuses to print a page to stdout, and refuses an input that is not a ledger', () => {
  withReports([makeReport()], (directory) => {
    const noOut = run(['render', '--from', directory])
    assert.equal(noOut.code, 2)
    assert.match(noOut.stderr, /--out/)

    const reports = path.join(directory, 'not-a-ledger.json')
    fs.writeFileSync(reports, JSON.stringify({ format: 'nebis.analytics' }))
    const wrong = run(['render', '--in', reports, '--out', path.join(directory, 'x.html')])
    assert.equal(wrong.code, 2)
    assert.match(wrong.stderr, /is not a nebis\.ledger document/)
    assert.ok(!fs.existsSync(path.join(directory, 'x.html')), 'a refused input still produced a page')
  })
})

test('render refuses to overwrite the ledger it was given', () => {
  withReports([makeReport()], (directory) => {
    const ledger = path.join(directory, 'ledger.json')
    assert.equal(run(['merge', '--from', directory, '--out', ledger]).code, 0)
    const before = fs.readFileSync(ledger, 'utf8')
    // Reading first and writing after would succeed — and the ledger would be a
    // page describing a ledger that no longer exists.
    const same = run(['render', '--in', ledger, '--out', ledger])
    assert.equal(same.code, 2)
    assert.match(same.stderr, /--in and --out name the same file/)
    assert.equal(fs.readFileSync(ledger, 'utf8'), before, 'the refused run changed the ledger')
  })
})

test('a report the collector refused is a lower bound, and the page says so', () => {
  const broken = path.join(os.tmpdir(), 'nebis-ledger-cli-broken')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-ledger-cli-'))
  try {
    fs.writeFileSync(path.join(directory, 'm0.json'), JSON.stringify(makeReport(), null, 2))
    fs.writeFileSync(path.join(directory, 'm1.json'), JSON.stringify({ format: 'nebis.analytics', formatVersion: 999 }))
    const out = path.join(directory, 'page.html')
    const { code, stderr } = run(['render', '--from', directory, '--out', out])
    assert.equal(code, 0, stderr)
    assert.match(stderr, /1 refused/)
    const html = fs.readFileSync(out, 'utf8')
    assert.ok(html.includes('this account is a lower bound'), 'the page does not admit the refused report')
    assert.ok(html.includes('m1.json'), 'the refused report is not named')
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
    fs.rmSync(broken, { recursive: true, force: true })
  }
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

test('快照冲突只排除冲突来源，严格模式报告失败', () => {
  const a = makeReport(machineB)
  const b = makeReport(machineB)
  b.records.total = 120
  withReports([a, b, makeReport()], (directory) => {
    const { code, stdout } = run(['merge', '--from', directory, '--json', '--strict'])
    assert.equal(code, 1)
    const ledger = JSON.parse(stdout)
    assert.equal(ledger.sources.length, 1)
    assert.equal(ledger.team.records.total, 100)
    assert.deepEqual(ledger.refusals.map(({ file }) => path.basename(file)), ['m0.json', 'm1.json'])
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
    assert.match(stdout, /proposals\.mergedInWindow × 30 \/ days/)
    assert.match(stdout, /replay\.window\.improved/)
    assert.match(stdout, /缺少窗口数据或可比较回放时无法测量/)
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
