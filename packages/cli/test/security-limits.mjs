/**
 * Security/untrusted-input limits: one leaf, shared predicates, deterministic use.
 *
 * The constants are asserted by value so a silent loosening fails here; the
 * behavior probes pin the exact boundary semantics (slice vs ellipsis, future
 * timestamp tolerance) and the source checks keep each module wired to the
 * shared leaf instead of growing a private copy.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { isStrictCorrection, looksLikeCorrection } from '../src/correction.mjs'
import {
  FUTURE_TOLERANCE_MS,
  MAX_CLAIM_CHARS,
  MAX_CORRECTION_CHARS,
  MAX_DETAIL_SNIPPET_CHARS,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ITEMS,
  MAX_REF_CHARS,
  MAX_REF_LENGTH,
  MAX_REF_SNIPPET_CHARS,
  MAX_SESSION_ID_LENGTH,
  MAX_SIGNAL_NAME_LENGTH,
  MAX_SIGNAL_REFS,
  MAX_SUMMARY_REF_CHARS,
  MAX_SUMMARY_REFS,
  MAX_TOOL_NAME_LENGTH,
  MAX_TRANSCRIPT_BYTES,
  TOOL_ID_PATTERN,
  isValidToolId,
} from '../src/limits.mjs'
import { normalize } from '../src/record.mjs'
import { validTool } from '../src/task-log.mjs'
import { sha256, shortSessionId } from '../src/util.mjs'

const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
const readSrc = (name) => fs.readFileSync(path.join(srcDir, name), 'utf8')

test('limits: exported bounds keep their exact security values', () => {
  assert.equal(MAX_TRANSCRIPT_BYTES, 32 * 1024 * 1024)
  assert.equal(MAX_IMPORT_BYTES, 256 * 1024)
  assert.equal(MAX_IMPORT_ITEMS, 20)
  assert.equal(MAX_CLAIM_CHARS, 300)
  assert.equal(MAX_REF_CHARS, 280)
  assert.equal(MAX_SIGNAL_NAME_LENGTH, 64)
  assert.equal(MAX_SIGNAL_REFS, 10)
  assert.equal(MAX_REF_LENGTH, 200)
  assert.equal(MAX_SESSION_ID_LENGTH, 128)
  assert.equal(MAX_TOOL_NAME_LENGTH, 64)
  assert.equal(MAX_CORRECTION_CHARS, 2000)
  assert.equal(MAX_REF_SNIPPET_CHARS, 96)
  assert.equal(MAX_DETAIL_SNIPPET_CHARS, 80)
  assert.equal(MAX_SUMMARY_REFS, 2)
  assert.equal(MAX_SUMMARY_REF_CHARS, 60)
  assert.equal(FUTURE_TOLERANCE_MS, 60_000)
})

test('limits: tool id pattern and predicate agree at the 64-char boundary', () => {
  const min = 'a'
  const max = 'a'.repeat(MAX_TOOL_NAME_LENGTH)
  const tooLong = 'a'.repeat(MAX_TOOL_NAME_LENGTH + 1)
  const accepted = [min, max, 'zcode', 'acme.host', 'A1_b-c.d']
  const rejected = ['', '.hidden', '-dash', 'has space', 'bad/path', '中文', tooLong, 42, null, undefined]
  for (const value of accepted) {
    assert.equal(TOOL_ID_PATTERN.test(value), true, `pattern accepts ${JSON.stringify(value)}`)
    assert.equal(isValidToolId(value), true, `predicate accepts ${JSON.stringify(value)}`)
  }
  for (const value of rejected) {
    assert.equal(isValidToolId(value), false, `predicate rejects ${JSON.stringify(value)}`)
    if (typeof value === 'string') assert.equal(TOOL_ID_PATTERN.test(value), false, `pattern rejects ${JSON.stringify(value)}`)
  }
  // task-log's exported validator is the shared predicate, not a driftable copy.
  for (const value of [...accepted, ...rejected]) assert.equal(validTool(value), isValidToolId(value))
})

test('limits: record normalization caps names, refs, tool length and future timestamps', () => {
  const now = Date.now()
  const future = new Date(now + FUTURE_TOLERANCE_MS + 60 * 60 * 1000).toISOString()
  const tolerated = new Date(now + Math.floor(FUTURE_TOLERANCE_MS / 2)).toISOString()
  const longName = 'n'.repeat(MAX_SIGNAL_NAME_LENGTH + 20)
  const refs = Array.from({ length: MAX_SIGNAL_REFS + 3 }, (_, index) => `${index}-${'r'.repeat(MAX_REF_LENGTH + 20)}`)
  const record = normalize(
    {
      ts: future,
      tool: 't'.repeat(MAX_TOOL_NAME_LENGTH + 20),
      signals: [{ type: 'S1', name: longName, refs }],
    },
    { source: 'agent', cwd: process.cwd() },
  )
  assert.equal(record.tool.length, MAX_TOOL_NAME_LENGTH)
  assert.equal(record.signals[0].name.length, MAX_SIGNAL_NAME_LENGTH)
  assert.equal(record.signals[0].refs.length, MAX_SIGNAL_REFS)
  assert.ok(record.signals[0].refs.every((ref) => ref.length === MAX_REF_LENGTH))
  assert.notEqual(record.ts, future, 'implausible future timestamp is replaced')
  assert.ok(Date.parse(record.ts) <= Date.now() + FUTURE_TOLERANCE_MS)

  const skewed = normalize(
    { ts: tolerated, signals: [{ type: 'S1', name: 'ok' }] },
    { source: 'agent', cwd: process.cwd() },
  )
  assert.equal(skewed.ts, tolerated, 'within-tolerance clock skew is preserved')
})

test('limits: session ids stay bounded without collapsing shared prefixes', () => {
  const prefix = 's'.repeat(MAX_SESSION_ID_LENGTH)
  const a = `${prefix}-one`
  const b = `${prefix}-two`
  const short = shortSessionId(a)
  const other = shortSessionId(b)
  assert.equal(short.length, MAX_SESSION_ID_LENGTH)
  assert.equal(other.length, MAX_SESSION_ID_LENGTH)
  assert.notEqual(short, other)
  assert.equal(short, `${a.slice(0, MAX_SESSION_ID_LENGTH - 9)}~${sha256(a).slice(0, 8)}`)
})

test('limits: correction detection rejects text over the shared 2000-char cap', () => {
  const atCap = `重做${'a'.repeat(MAX_CORRECTION_CHARS - 2)}`
  const overCap = `重做${'a'.repeat(MAX_CORRECTION_CHARS - 1)}`
  assert.equal(atCap.length, MAX_CORRECTION_CHARS)
  assert.equal(isStrictCorrection(atCap), true)
  assert.equal(isStrictCorrection(overCap), false)
  assert.equal(looksLikeCorrection(atCap), true)
  assert.equal(looksLikeCorrection(overCap), false)
})

test('limits: untrusted-input modules import the shared leaf instead of local copies', () => {
  const expected = {
    'hook.mjs': ['MAX_TRANSCRIPT_BYTES', 'MAX_SIGNAL_REFS', 'MAX_DETAIL_SNIPPET_CHARS', 'MAX_REF_SNIPPET_CHARS'],
    'import.mjs': ['MAX_IMPORT_BYTES', 'MAX_IMPORT_ITEMS', 'MAX_CLAIM_CHARS', 'MAX_REF_CHARS', 'MAX_SESSION_ID_LENGTH', 'TOOL_ID_PATTERN'],
    'record.mjs': ['MAX_SIGNAL_NAME_LENGTH', 'MAX_SIGNAL_REFS', 'MAX_REF_LENGTH', 'MAX_TOOL_NAME_LENGTH', 'FUTURE_TOLERANCE_MS'],
    'task-log.mjs': ['isValidToolId'],
    'exposure-key.mjs': ['isValidToolId'],
    'correction.mjs': ['MAX_CORRECTION_CHARS'],
    'util.mjs': ['MAX_SESSION_ID_LENGTH'],
  }
  for (const [file, names] of Object.entries(expected)) {
    const source = readSrc(file)
    assert.match(source, /from '\.\/limits\.mjs'/, `${file} imports limits.mjs`)
    for (const name of names) assert.match(source, new RegExp(`\\b${name}\\b`), `${file} uses ${name}`)
  }
  const hook = readSrc('hook.mjs')
  assert.doesNotMatch(hook, /const MAX_TRANSCRIPT_BYTES =/, 'hook no longer keeps a private transcript bound')
  const importer = readSrc('import.mjs')
  assert.doesNotMatch(importer, /const (?:MAX_IMPORT_BYTES|MAX_ITEMS|MAX_CLAIM|MAX_REF|SAFE_TOOL) =/, 'import no longer keeps private bounds')
  const record = readSrc('record.mjs')
  assert.doesNotMatch(record, /const FUTURE_TOLERANCE_MS =/, 'record no longer keeps a private tolerance')
  for (const file of ['task-log.mjs', 'exposure-key.mjs']) {
    assert.doesNotMatch(readSrc(file), /const toolId = \/\^/, `${file} no longer duplicates the tool id regex`)
  }
})
