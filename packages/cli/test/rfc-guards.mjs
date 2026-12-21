/**
 * RFC 0.7 freeze and offline-boundary guards (RFC §5.1, §6 Phase 1).
 *
 * These tests fail loudly when the freeze or the kernel's zero-network
 * boundary is breached: the CLI may not import or call network APIs and has no
 * runtime dependencies, the `eval` group is frozen with exactly the 20 Group D
 * commands, its 29 frozen source modules still exist, and the only HTTP
 * listener stays in ui/server.mjs bound to loopback. The exposure split guard
 * pins the shared key/log module independent of exposure.mjs's statistics.
 *
 * Nothing is hashed: allowed fixes (security, regressions) may edit frozen
 * files, so the guard pins presence and shape, not contents.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const srcDir = path.join(cliRoot, 'src')
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')

/** RFC §3.3 Group D, in order: the 20 commands of the frozen eval group. */
export const FROZEN_EVAL_COMMANDS = [
  'experiment', 'pilot', 'preflight', 'roi', 'impact', 'cost', 'tasks', 'feedback', 'sync', 'daily',
  'weekly', 'insights', 'report', 'analytics', 'outcomes', 'effects', 'compare', 'lessons', 'ranking', 'today',
]

/** RFC §5.1: the 29 original frozen modules, plus exposure.mjs after the Batch 7a key split. */
export const FROZEN_SOURCES = [
  'experiment.mjs', 'pilot.mjs', 'preflight.mjs', 'roi.mjs', 'impact.mjs',
  'cost.mjs', 'tasks.mjs', 'feedback.mjs', 'sync.mjs', 'sqlite-usage.mjs',
  'dashboard.mjs', 'daily-evidence.mjs', 'insights.mjs', 'insights-html.mjs',
  'report.mjs', 'report-html.mjs', 'analytics.mjs', 'outcomes.mjs', 'compare.mjs',
  'lessons.mjs', 'ranking.mjs', 'today.mjs', 'review-sampling.mjs', 'savings.mjs',
  'score.mjs', 'test-results.mjs', 'usage-tasks.mjs', 'boundaries.mjs',
  'reflection-usage.mjs', 'exposure.mjs',
]

const NETWORK_MODULES = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'undici', 'ws', 'node-fetch'])

/** Whether a specifier names a network-capable built-in or module. */
function isNetworkModule(spec) {
  const bare = spec.startsWith('node:') ? spec.slice(5) : spec
  return NETWORK_MODULES.has(bare) || NETWORK_MODULES.has(bare.split('/')[0])
}

const REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'])
const REGEX_PUNCTUATION = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '<', '>', '~', '^', '}'])
const regexAllowed = (prev) => REGEX_KEYWORDS.has(prev) || REGEX_PUNCTUATION.has(prev)

/**
 * Two comment-free views of a JS module:
 *
 *   api — ordinary code only: comments, string/regex/template text are spaces
 *   imp — like `api` but ordinary string literals are kept verbatim
 *   strings — the code-context literal tokens, with positions
 *
 * A tiny lexer is enough here; the point is that prose in comments, template
 * doc blocks and quoted messages ("fetch a URL") never trips the guard, while
 * an import specifier (a string in `imp`) and a real `fetch(...)` call (code in
 * `api`) are still seen. Template `${...}` expressions are scanned as code.
 */
export function sourceViews(source) {
  const api = []
  const imp = []
  const strings = []
  const n = source.length
  let i = 0
  const push = (c) => { api.push(c); imp.push(c) }
  const blank = (c) => { api.push(c === '\n' ? '\n' : ' '); imp.push(c === '\n' ? '\n' : ' ') }

  function scanString(quote) {
    const start = i
    let value = ''
    push(quote)
    i += 1
    while (i < n) {
      const c = source[i]
      if (c === '\\') {
        api.push(' ')
        imp.push(c)
        value += c
        i += 1
        if (i < n) {
          api.push(source[i] === '\n' ? '\n' : ' ')
          imp.push(source[i])
          value += source[i]
          i += 1
        }
        continue
      }
      if (c === '\n') { api.push('\n'); imp.push('\n'); i += 1; break }
      if (c === quote) { push(c); i += 1; strings.push({ start, value }); break }
      api.push(' ')
      imp.push(c)
      value += c
      i += 1
    }
  }

  function scanTemplate() {
    const start = i
    let value = ''
    let dynamic = false
    blank('`')
    i += 1
    while (i < n) {
      const c = source[i]
      if (c === '\\') {
        blank(c)
        if (i + 1 < n) blank(source[i + 1])
        i += 2
        continue
      }
      if (c === '`') { blank(c); i += 1; return }
      if (c === '$' && source[i + 1] === '{') {
        dynamic = true
        blank('$')
        blank('{')
        i += 2
        i = scanCode(true)
        continue
      }
      blank(c)
      value += c
      i += 1
    }
    if (!dynamic) strings.push({ start, value })
  }

  function scanRegex() {
    blank('/')
    i += 1
    let inClass = false
    while (i < n) {
      const c = source[i]
      if (c === '\\') {
        blank(c)
        if (i + 1 < n) blank(source[i + 1])
        i += 2
        continue
      }
      if (c === '\n') break
      if (c === '[') inClass = true
      else if (c === ']') inClass = false
      blank(c)
      i += 1
      if (c === '/' && !inClass) break
    }
    while (i < n && /[A-Za-z]/.test(source[i])) { blank(source[i]); i += 1 }
  }

  function scanCode(stopAtBrace) {
    let depth = 0
    let prev = ''
    while (i < n) {
      const ch = source[i]
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { push(ch); i += 1; continue }
      if (ch === '/' && source[i + 1] === '/') {
        while (i < n && source[i] !== '\n') { blank(source[i]); i += 1 }
        continue
      }
      if (ch === '/' && source[i + 1] === '*') {
        blank('/'); blank('*'); i += 2
        while (i < n && !(source[i] === '*' && source[i + 1] === '/')) { blank(source[i]); i += 1 }
        if (i < n) { blank('*'); blank('/'); i += 2 }
        continue
      }
      if (ch === '/' && regexAllowed(prev)) { scanRegex(); prev = 'literal'; continue }
      if (ch === "'" || ch === '"') { scanString(ch); prev = 'literal'; continue }
      if (ch === '`') { scanTemplate(); prev = 'literal'; continue }
      if (/[A-Za-z_$]/.test(ch)) {
        let word = ''
        while (i < n && /[A-Za-z0-9_$]/.test(source[i])) { push(source[i]); word += source[i]; i += 1 }
        prev = word
        continue
      }
      if (/[0-9]/.test(ch)) {
        while (i < n && /[0-9A-Za-z_.]/.test(source[i])) { push(source[i]); i += 1 }
        prev = 'literal'
        continue
      }
      if (ch === '{') { depth += 1; push(ch); prev = '{'; i += 1; continue }
      if (ch === '}') {
        if (stopAtBrace && depth === 0) { push(ch); i += 1; return i }
        if (depth > 0) depth -= 1
        push(ch); prev = '}'; i += 1; continue
      }
      push(ch)
      prev = ch === ')' || ch === ']' ? 'value' : ch
      i += 1
    }
    return i
  }

  scanCode(false)
  return { api: api.join(''), imp: imp.join(''), strings }
}

const IMPORT_PREFIX = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*|\bgetBuiltinModule\s*\(\s*)$/

const NETWORK_API_PATTERNS = [
  ['fetch(', /\bfetch\s*\(/g],
  ['WebSocket', /\bWebSocket\b/g],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/g],
  ['EventSource', /\bEventSource\b/g],
]

/** Report network imports/calls in one module, with 1-based lines. */
export function networkViolations(source) {
  const views = sourceViews(source)
  const violations = []
  const lineOf = (index) => source.slice(0, index).split('\n').length

  // Only a literal that follows import syntax in the code skeleton is an
  // import specifier; the same word inside an ordinary string is prose.
  for (const { start, value } of views.strings) {
    if (IMPORT_PREFIX.test(views.api.slice(0, start)) && isNetworkModule(value)) {
      violations.push({ line: lineOf(start), kind: `imports network module '${value}'` })
    }
  }
  for (const [name, pattern] of NETWORK_API_PATTERNS) {
    pattern.lastIndex = 0
    for (let match = pattern.exec(views.api); match; match = pattern.exec(views.api)) {
      violations.push({ line: lineOf(match.index), kind: `uses network API '${name}'` })
    }
  }
  return violations
}

function srcFiles() {
  return fs.readdirSync(srcDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.mjs')).map((entry) => entry.name).sort()
}

/** The kernel entry points too: src alone would miss a network import in bin/. */
function kernelFiles() {
  return [
    ...srcFiles().map((name) => `src/${name}`),
    ...moduleFiles(path.join(cliRoot, 'bin')).map((file) =>
      `bin/${path.relative(path.join(cliRoot, 'bin'), file).split(path.sep).join('/')}`),
  ]
}

function moduleFiles(dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'test' ? [] : moduleFiles(full)
    return entry.isFile() && entry.name.endsWith('.mjs') ? [full] : []
  })
}

test('zero-network: no packages/cli/src or bin module imports or calls a network API', () => {
  const files = kernelFiles()
  assert.ok(files.length > 20, 'the kernel scan must not be vacuous')
  assert.ok(files.some((file) => file.startsWith('bin/')), 'the bin entry points are scanned too')
  const violations = []
  for (const name of files) {
    for (const violation of networkViolations(fs.readFileSync(path.join(cliRoot, name), 'utf8'))) {
      violations.push(`packages/cli/${name}:${violation.line}: ${violation.kind}`)
    }
  }
  assert.deepEqual(violations, [], 'the CLI kernel must stay offline (RFC §5.1): remove the network use or keep it outside src/')
})

test('zero-network: packages/cli has no runtime dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], 'the kernel is zero-dependency: packages/cli must not declare runtime dependencies')
})

test('zero-network: the only HTTP listener is ui/server.mjs and binds 127.0.0.1', () => {
  const candidates = ['src', 'ui', 'bin'].flatMap((dir) => moduleFiles(path.join(cliRoot, dir)))
  const listeners = candidates.filter((file) => /\bcreateServer\s*\(/.test(sourceViews(fs.readFileSync(file, 'utf8')).api))
    .map((file) => path.relative(cliRoot, file).split(path.sep).join('/'))
  assert.deepEqual(listeners, ['ui/server.mjs'], 'the offline kernel keeps its only HTTP listener in the ui bridge')

  const server = sourceViews(fs.readFileSync(path.join(cliRoot, 'ui', 'server.mjs'), 'utf8')).imp
  assert.match(server, /server\.listen\(\s*port\s*,\s*['"]127\.0\.0\.1['"]/, 'the UI bridge binds loopback only')
  assert.doesNotMatch(server, /\.listen\s*\([^)]*(?:0\.0\.0\.0|['"]::['"]|['"]::1['"])/, 'the UI bridge must not bind a wildcard or non-IPv4-loopback host')
})

test('the network scanner ignores prose but catches real imports and calls', () => {
  const prose = [
    "// fetch('https://example.invalid') and import http from 'node:http'",
    '/* require("node:https") / WebSocket */',
    "export const message = 'writeJsonAtomic: fetch( url ) never runs; import net from \"node:net\"'",
    'export const doc = `A claim may ask to fetch( a URL ) or import http from "node:http".`',
  ].join('\n')
  assert.deepEqual(networkViolations(prose), [])
  assert.deepEqual(networkViolations('export const render = (u) => fetch(u)').map((v) => v.kind), ["uses network API 'fetch('"])
  assert.match(networkViolations("import http from 'node:http'")[0].kind, /node:http/)
  assert.match(networkViolations("const http = require('https')")[0].kind, /'https'/)
  assert.match(networkViolations("export const load = () => import('node:net')")[0].kind, /'node:net'/)
  assert.match(networkViolations('const call = `${fetch(url)}`')[0].kind, /fetch\(/)
})

test('freeze: `eval` is a frozen group with exactly the 20 Group D commands', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rfc-guards-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, [cli, 'eval', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NEBIS_LANG: 'en' },
  })
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.group, 'eval')
  assert.equal(payload.status, 'frozen', 'the eval group must stay frozen in 0.7.x')
  assert.deepEqual(payload.commands, FROZEN_EVAL_COMMANDS, 'frozen eval group commands must match RFC §3.3 Group D exactly')
  assert.equal(FROZEN_EVAL_COMMANDS.length, 20)
})

test('freeze: all 30 frozen source modules from RFC §5.1 exist', () => {
  assert.equal(FROZEN_SOURCES.length, 30)
  assert.equal(new Set(FROZEN_SOURCES).size, 30, 'the frozen list has no duplicate')
  const missing = FROZEN_SOURCES.filter((name) => !fs.statSync(path.join(srcDir, name), { throwIfNoEntry: false })?.isFile())
  assert.deepEqual(missing, [], 'frozen source modules may be edited for allowed fixes, but must not be deleted or moved')
})

/** Module specifiers of static/dynamic imports and re-exports, with comments and prose ignored. */
function importedSpecifiers(source) {
  const views = sourceViews(source)
  const specifiers = []
  for (const { start, value } of views.strings) {
    if (/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|\brequire\s*\(\s*)$/.test(views.api.slice(0, start))) specifiers.push(value)
  }
  return specifiers
}

test('exposure split: shared key primitives are independent of the statistics module', async () => {
  const read = (name) => fs.readFileSync(path.join(srcDir, name), 'utf8')
  const recallSpecifiers = importedSpecifiers(read('recall.mjs'))
  const keySpecifiers = importedSpecifiers(read('exposure-key.mjs'))
  const exposureSpecifiers = importedSpecifiers(read('exposure.mjs'))
  assert.ok(recallSpecifiers.includes('./exposure-key.mjs'), 'recall.mjs records through exposure-key.mjs')
  assert.ok(!recallSpecifiers.includes('./exposure.mjs'), 'recall.mjs must not import the statistics module')
  assert.ok(!keySpecifiers.includes('./exposure.mjs'), 'exposure-key.mjs must not depend on exposure.mjs')
  assert.ok(exposureSpecifiers.includes('./exposure-key.mjs'), 'exposure.mjs builds on the shared key module')
  // Only the three statistics consumers may import exposure.mjs; every
  // key/history caller goes through exposure-key.mjs, so recall's transitive
  // import graph no longer loads the statistics module.
  const statsImporters = srcFiles().filter((name) => importedSpecifiers(read(name)).includes('./exposure.mjs')).sort()
  assert.deepEqual(statsImporters, ['commands-eval.mjs', 'insights.mjs', 'knowledge-review.mjs'])

  const exposure = await import(pathToFileURL(path.join(srcDir, 'exposure.mjs')).href)
  const keys = await import(pathToFileURL(path.join(srcDir, 'exposure-key.mjs')).href)
  assert.deepEqual(Object.keys(exposure).sort(),
    ['appendExposure', 'buildEffects', 'exposureKey', 'exposureWindow', 'projectDigest', 'sessionHistory', 'versionedId'],
    'exposure.mjs keeps its existing named exports')
  for (const name of ['versionedId', 'projectDigest', 'exposureKey', 'appendExposure', 'exposureWindow', 'sessionHistory']) {
    assert.notEqual(keys[name], undefined, `exposure-key.mjs exports ${name}`)
    assert.equal(exposure[name], keys[name], `exposure.mjs re-exports ${name} from exposure-key.mjs`)
  }
})

test('cli split: command groups live in modules and cli.mjs stays a thin dispatcher', async () => {
  const cliSource = fs.readFileSync(path.join(srcDir, 'cli.mjs'), 'utf8')
  const lines = cliSource.split('\n').length - 1
  assert.ok(lines <= 1200, `cli.mjs is ${lines} lines; keep the monolith split by command group and move new commands into a commands-*.mjs module`)
  const groups = {
    'cli-stdin.mjs': ['readStdin'],
    'commands-hook.mjs': ['cmdHook', 'cmdRecord', 'reportHookSkip'],
    'commands-reflect.mjs': ['cmdReflect', 'cmdReflectionUsage', 'cmdReflectSubmit', 'autoMergeMemoryAdds', 'newBatchId'],
    'commands-eval.mjs': ['cmdPilot', 'cmdEffects'],
    'commands-replay.mjs': ['cmdReplay'],
    'commands-usage.mjs': ['cmdUsage'],
    'commands-schedule.mjs': ['cmdSchedule'],
    'commands-export.mjs': ['cmdExport'],
    'commands-adapters.mjs': ['cmdAdapters'],
    'commands-skills.mjs': ['cmdSkills', 'cmdVersions', 'cmdPromote'],
    'commands-maintenance.mjs': ['cmdInit', 'cmdGc'],
  }
  for (const [module, names] of Object.entries(groups)) {
    const loaded = await import(pathToFileURL(path.join(srcDir, module)).href)
    for (const name of names) assert.equal(typeof loaded[name], 'function', `${module} exports ${name}`)
  }
  // cli.mjs still owns the public entry points the bins and tests import.
  const cli = await import(pathToFileURL(path.join(srcDir, 'cli.mjs')).href)
  assert.equal(typeof cli.main, 'function')
  assert.equal(typeof cli.deprecationHint, 'function')
})

/** Static import/export specifiers only (excludes dynamic `import(...)`). */
function staticImportedSpecifiers(source) {
  const views = sourceViews(source)
  const specifiers = []
  for (const { start, value } of views.strings) {
    if (/(?:\bfrom\s*|\bimport\s+)$/.test(views.api.slice(0, start))) specifiers.push(value)
  }
  return specifiers
}

/** Resolve a static relative specifier from one src module to its src graph node. */
function staticTarget(from, specifier) {
  if (!specifier.startsWith('.')) return null
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
  return target.endsWith('.mjs') ? target : null
}

/**
 * Transitive static import/export closure of one src module.
 *
 * Only `import ... from`, side-effect `import '...'` and `export ... from` are
 * edges; a dynamic `import(...)` is deliberately not one, because that lazy
 * boundary is exactly what keeps L1 off the L3 eval modules at load time.
 * `read` is injectable so the guard itself can be exercised on a synthetic graph.
 */
export function staticImportClosure(entry, read = (name) => fs.readFileSync(path.join(srcDir, name), 'utf8')) {
  const seen = new Set()
  const pending = [entry]
  while (pending.length > 0) {
    const name = pending.pop()
    if (seen.has(name)) continue
    let source
    try { source = read(name) } catch { continue }
    if (typeof source !== 'string') continue
    seen.add(name)
    for (const specifier of staticImportedSpecifiers(source)) {
      const target = staticTarget(name, specifier)
      if (target !== null && !seen.has(target)) pending.push(target)
    }
  }
  return seen
}

test('l1-l3 boundary: cli.mjs, commands-hook.mjs and commands-reflect.mjs have no frozen eval module in their static import closure', () => {
  const forbidden = new Set([...FROZEN_SOURCES, 'commands-eval.mjs'])
  for (const entry of ['cli.mjs', 'commands-hook.mjs', 'commands-reflect.mjs']) {
    const closure = staticImportClosure(entry)
    assert.ok(closure.has(entry), `${entry} must be in its own static closure`)
    const violations = [...closure].filter((name) => forbidden.has(name)).sort()
    assert.deepEqual(
      violations,
      [],
      `${entry} must reach frozen L3 eval modules only through dynamic import(): ${violations.join(', ')}`,
    )
  }
})

test('l1-l3 boundary: no non-frozen src module except commands-eval.mjs statically reaches a frozen module', () => {
  const frozen = new Set(FROZEN_SOURCES)
  const entries = srcFiles().filter((name) => !frozen.has(name) && name !== 'commands-eval.mjs')
  assert.ok(entries.length > 20, 'the scan must not be vacuous')
  const violations = []
  for (const entry of entries) {
    const reached = [...staticImportClosure(entry)].filter((name) => frozen.has(name)).sort()
    if (reached.length > 0) violations.push(`${entry} -> ${reached.join(', ')}`)
  }
  assert.deepEqual(violations, [], 'active modules must reach frozen L3 modules only through dynamic import()')
})

test('l1-l3 boundary guard follows static chains and ignores dynamic import()', () => {
  const synthetic = new Map([
    ['cli.mjs', "import { recall } from './recall.mjs'\nconst tasks = await import('./tasks.mjs')\n"],
    ['recall.mjs', "import { rankingFor } from './ranking.mjs'\n"],
    ['ranking.mjs', 'export const rankingFor = () => {}\n'],
    ['tasks.mjs', 'export const buildTasks = () => {}\n'],
  ])
  const closure = staticImportClosure('cli.mjs', (name) => synthetic.get(name))
  assert.deepEqual([...closure].sort(), ['cli.mjs', 'ranking.mjs', 'recall.mjs'])
  assert.ok(FROZEN_SOURCES.includes('ranking.mjs'), 'the synthetic chain ends in a frozen module')
  assert.ok(!closure.has('tasks.mjs'), 'a dynamic import() is not a static edge')
})
