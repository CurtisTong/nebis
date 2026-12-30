/**
 * RFC-0002 architectural, slimming, and offline-boundary guards.
 *
 * Enforces:
 *   - Offline zero-network kernel: `packages/cli/src` and `packages/cli/bin`
 *     never import/call network modules or APIs, and `@nebis/cli` has zero
 *     runtime dependencies.
 *   - Local UI bridge (D4): `ui/server.mjs` is the only HTTP listener in the
 *     package, binds strictly to 127.0.0.1, and is exposed via `nebis-ui` bin.
 *   - D1 removal: the `eval` command group, the 19 removed commands, the 25
 *     removed eval modules, `analytics.schema.json`, and `packages/ledger` are
 *     gone.
 *   - D2 slim `today`: `today` is a core L1 command free of `roi`/`experiment`/
 *     `feedback` dependencies.
 *   - D3 machine aliases: `hook`, `record`, `usage`, `reflect-submit`, and
 *     `propose` stay callable as top-level aliases and stay hidden from default
 *     12-command `--help`.
 *   - Thin `cli.mjs` dispatcher with 3 command groups (`asset`, `remote`, `ops`).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const cliRoot = fileURLToPath(new URL('../', import.meta.url))
const repoRoot = path.resolve(cliRoot, '..', '..')
const srcDir = path.join(cliRoot, 'src')
const cli = path.join(cliRoot, 'bin', 'nebis.mjs')

/** RFC-0002 D1: removed CLI commands (18 eval commands + reflection-usage). */
export const REMOVED_COMMANDS = [
  'experiment', 'pilot', 'preflight', 'roi', 'impact', 'cost', 'tasks', 'feedback', 'sync', 'daily',
  'weekly', 'insights', 'analytics', 'outcomes', 'effects', 'compare', 'lessons', 'ranking',
  'reflection-usage',
]

/** RFC-0002 D1: removed source modules from packages/cli/src/. */
export const REMOVED_SOURCES = [
  'experiment.mjs', 'pilot.mjs', 'preflight.mjs', 'roi.mjs', 'impact.mjs',
  'cost.mjs', 'feedback.mjs', 'sync.mjs', 'sqlite-usage.mjs',
  'dashboard.mjs', 'daily-evidence.mjs', 'insights.mjs', 'insights-html.mjs',
  'analytics.mjs', 'outcomes.mjs', 'compare.mjs', 'lessons.mjs', 'ranking.mjs',
  'review-sampling.mjs', 'savings.mjs', 'score.mjs', 'test-results.mjs',
  'usage-tasks.mjs', 'reflection-usage.mjs', 'commands-eval.mjs',
]

/** RFC-0002 D3: low-level machine aliases permanently kept at top level. */
export const MACHINE_ALIASES = ['hook', 'record', 'usage', 'reflect-submit', 'propose']

const NETWORK_MODULES = new Set(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'undici', 'ws', 'node-fetch'])
const SOURCE_EXTS = new Set(['.mjs', '.js', '.ts'])

function isSourceFile(name) {
  return SOURCE_EXTS.has(path.extname(name)) && !name.endsWith('.d.ts')
}

function isNetworkModule(spec) {
  const bare = spec.startsWith('node:') ? spec.slice(5) : spec
  return NETWORK_MODULES.has(bare) || NETWORK_MODULES.has(bare.split('/')[0])
}

const REGEX_KEYWORDS = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'])
const REGEX_PUNCTUATION = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '<', '>', '~', '^', '}'])
const regexAllowed = (prev) => REGEX_KEYWORDS.has(prev) || REGEX_PUNCTUATION.has(prev)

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

export function networkViolations(source) {
  const views = sourceViews(source)
  const violations = []
  const lineOf = (index) => source.slice(0, index).split('\n').length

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

function walkSourceFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'dist' || entry.name === 'test' || entry.name === 'node_modules') return []
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return walkSourceFiles(full, base)
    return entry.isFile() && isSourceFile(entry.name)
      ? [path.relative(base, full).split(path.sep).join('/')]
      : []
  })
}

function srcFiles() {
  return walkSourceFiles(srcDir).sort()
}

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
    if (entry.isDirectory()) return entry.name === 'test' || entry.name === 'dist' || entry.name === 'node_modules' ? [] : moduleFiles(full)
    return entry.isFile() && isSourceFile(entry.name) ? [full] : []
  })
}

function runCli(args, cwd, home = cwd) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NEBIS_LANG: 'en' },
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
  assert.deepEqual(violations, [], 'the CLI kernel must stay offline: remove the network use or keep it outside src/')
})

test('zero-network: packages/cli has no runtime dependencies and exposes nebis-ui bin (D4)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], 'the kernel is zero-dependency')
  assert.equal(pkg.bin['nebis-ui'], './ui/server.mjs', 'D4 exposes nebis-ui pointing to ui/server.mjs')
})

test('zero-network: the only HTTP listener is ui/server.mjs and binds 127.0.0.1', () => {
  const candidates = ['src', 'ui', 'bin'].flatMap((dir) => moduleFiles(path.join(cliRoot, dir)))
  assert.ok(candidates.length >= 100, 'HTTP listener scan must cover src, ui, and bin modules')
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
    'export type FetchHint<T extends Record<string, unknown>> = { url: string; data: T }',
    "import type { IncomingMessage } from './types.js'",
    'export const annotate = <T>(value: T): FetchHint<Record<string, unknown>> => ({ url: "local", data: { value } })',
  ].join('\n')
  assert.deepEqual(networkViolations(prose), [], 'comments, strings and TS type syntax must not trip the network scanner')
  const tsReal = [
    "import type { Signal } from './types.js'",
    "import http from 'node:http'",
    'export async function bad<T extends Signal>(url: string, _s: T): Promise<unknown> {',
    '  return fetch(url) || http',
    '}',
  ].join('\n')
  const tsKinds = networkViolations(tsReal).map((item) => item.kind)
  assert.ok(tsKinds.some((k) => /node:http/.test(k)), 'TS file importing node:http must be caught')
  assert.ok(tsKinds.some((k) => /fetch\(/.test(k)), 'TS file calling fetch() must be caught')
  assert.deepEqual(networkViolations('export const render = (u) => fetch(u)').map((v) => v.kind), ["uses network API 'fetch('"])
  assert.match(networkViolations("import http from 'node:http'")[0].kind, /node:http/)
  assert.match(networkViolations("const http = require('https')")[0].kind, /'https'/)
  assert.match(networkViolations("export const load = () => import('node:net')")[0].kind, /'node:net'/)
  assert.match(networkViolations('const call = `${fetch(url)}`')[0].kind, /fetch\(/)
})

test('D1 removal: eval group, removed commands, removed source modules, analytics schema and ledger package are gone', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rfc-guards-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  assert.equal(REMOVED_SOURCES.length, 25)
  const stillPresent = REMOVED_SOURCES.filter((name) => {
    const base = name.replace(/\.mjs$/, '')
    return [...SOURCE_EXTS].some((ext) => fs.existsSync(path.join(srcDir, base + ext)))
  })
  assert.deepEqual(stillPresent, [], 'all 25 removed eval modules must stay deleted')
  assert.equal(fs.existsSync(path.join(cliRoot, 'builtin', 'analytics.schema.json')), false, 'analytics.schema.json removed with ledger/analytics')
  assert.equal(fs.existsSync(path.join(repoRoot, 'packages', 'ledger')), false, '@nebis/ledger archived and removed')

  const evalResult = runCli(['eval'], root)
  assert.equal(evalResult.status, 2, 'eval group must no longer exist')
  for (const cmd of REMOVED_COMMANDS) {
    const res = runCli([cmd], root)
    assert.equal(res.status, 2, `removed command '${cmd}' must fail as unknown`)
    assert.match(res.stderr, /unknown command/i, `removed command '${cmd}' reports unknown command`)
  }
  const desktopTest = fs.readFileSync(path.join(cliRoot, 'test', 'zcode-desktop.mjs'), 'utf8')
  const staleCalls = REMOVED_COMMANDS.filter((cmd) => new RegExp(`nebis\\(['"]${cmd}['"]`).test(desktopTest))
  assert.deepEqual(staleCalls, [], 'optional ZCode desktop test must not call removed commands')
})

test('D2 slim today: core L1 command returns actionable summary without BI/feedback dependencies', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rfc-today-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home)
  fs.mkdirSync(project)
  assert.equal(runCli(['init', '--scope', 'project'], project, home).status, 0)

  const res = runCli(['today', '--scope', 'project', '--json'], project, home)
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.scope, 'project')
  assert.equal(payload.proposals, 0)
  assert.equal(payload.corrections, 0)
  assert.deepEqual(payload.actions, [])
  assert.equal('accounting' in payload, false)
  assert.equal('experiment' in payload, false)
  assert.equal('pending' in payload, false)

  const reviewRes = runCli(['today', '--review'], project, home)
  assert.equal(reviewRes.status, 2, 'today --review was removed with feedback')
})

test('D3 machine aliases: hidden from default help but callable at top level and in groups', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rfc-aliases-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const shortHelp = runCli(['--help'], root).stdout
  const allHelp = runCli(['--help', '--all'], root).stdout
  assert.doesNotMatch(shortHelp, /^\s+eval\s+</m)
  for (const alias of MACHINE_ALIASES) {
    assert.doesNotMatch(shortHelp, new RegExp(`^\\s+${alias}\\b`, 'm'), `${alias} stays out of default 12-command help`)
    assert.match(allHelp, new RegExp(`^\\s+${alias}\\b`, 'm'), `${alias} stays documented in --help --all`)
  }
  const check = runCli(['reflect-submit', '--check', '--json'], root)
  assert.equal(check.status, 0, check.stderr)
  assert.equal(JSON.parse(check.stdout).supported, true)

  const hookRes = runCli(['hook', '--json'], root)
  assert.doesNotMatch(hookRes.stderr, /unknown command/i, 'hook top-level alias resolves')
  for (const alias of ['record', 'usage', 'propose']) {
    const res = runCli([alias, '--json'], root)
    assert.doesNotMatch(res.stderr, /unknown command/i, `${alias} top-level alias resolves`)
    assert.doesNotMatch(res.stdout, /unknown command/i, `${alias} top-level alias resolves`)
  }
  const opsGroup = JSON.parse(runCli(['ops', '--json'], root).stdout)
  const assetGroup = JSON.parse(runCli(['asset', '--json'], root).stdout)
  for (const alias of ['hook', 'record', 'usage', 'reflect-submit']) {
    assert.ok(opsGroup.commands.includes(alias), `${alias} is exposed under ops group`)
  }
  assert.ok(assetGroup.commands.includes('propose'), 'propose is exposed under asset group')
})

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
  const recallSpecifiers = importedSpecifiers(read('recall.ts'))
  const keySpecifiers = importedSpecifiers(read('exposure-key.ts'))
  const exposureSpecifiers = importedSpecifiers(read('exposure.ts'))
  assert.ok(recallSpecifiers.includes('./exposure-key.js'), 'recall.js records through exposure-key.js')
  assert.ok(!recallSpecifiers.includes('./exposure.js'), 'recall.js must not import the statistics module')
  assert.ok(!keySpecifiers.includes('./exposure.js'), 'exposure-key.js must not depend on exposure.js')
  assert.ok(exposureSpecifiers.includes('./exposure-key.js'), 'exposure.js builds on the shared key module')
  const sources = srcFiles()
  assert.ok(sources.length >= 100, 'exposure split scan must cover packages/cli/src modules')
  const statsImporters = sources.filter((name) => importedSpecifiers(read(name)).includes('./exposure.js')).sort()
  assert.deepEqual(statsImporters, ['knowledge-review.ts'])
})

test('correction primitives: pure leaf module is decoupled from hook internals', () => {
  const read = (name) => fs.readFileSync(path.join(srcDir, name), 'utf8')
  assert.deepEqual(importedSpecifiers(read('correction.ts')), ['./limits.js'], 'correction.js depends only on the pure limits leaf')
  assert.ok(importedSpecifiers(read('hook.ts')).includes('./correction.js'), 'hook.js builds on correction.js')
  const evalSpecifiers = importedSpecifiers(fs.readFileSync(path.join(repoRoot, 'benchmarks', 'eval-corrections.mjs'), 'utf8'))
  assert.ok(
    evalSpecifiers.includes('../packages/cli/dist/correction.js'),
    'eval-corrections imports the public correction primitive',
  )
  assert.ok(!evalSpecifiers.some((specifier) => specifier.endsWith('/hook.js')), 'eval-corrections does not import hook internals')
})

test('module graph: packages/cli/src imports are acyclic', () => {
  const sources = srcFiles()
  assert.ok(sources.length >= 100, 'module graph scan must not be vacuous')
  const graph = new Map()
  for (const name of sources) {
    const specifiers = importedSpecifiers(fs.readFileSync(path.join(srcDir, name), 'utf8'))
    graph.set(name, specifiers
      .filter((specifier) => /^\.\/.+\.(?:mjs|js|ts)$/.test(specifier))
      .map((specifier) => {
        const target = specifier.slice(2)
        const candidates = [target]
        if (target.endsWith('.js')) candidates.push(`${target.slice(0, -3)}.ts`)
        if (target.endsWith('.mjs')) candidates.push(`${target.slice(0, -4)}.mts`, `${target.slice(0, -4)}.ts`)
        return candidates.find((candidate) => graph.has(candidate) || fs.existsSync(path.join(srcDir, candidate)))
      })
      .filter(Boolean))
  }
  const visiting = new Set()
  const visited = new Set()
  const trail = []
  let cycle = null
  const visit = (name) => {
    if (cycle || visited.has(name)) return
    if (visiting.has(name)) {
      cycle = trail.slice(trail.indexOf(name)).concat(name)
      return
    }
    visiting.add(name)
    trail.push(name)
    for (const next of graph.get(name) ?? []) visit(next)
    trail.pop()
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of graph.keys()) visit(name)
  assert.equal(cycle, null, cycle ? `import cycle: ${cycle.join(' -> ')}` : '')
})

test('SPEC-01: adapter verification matrix is the single source of truth and README tables match it', async () => {
  const { VERIFICATION, SUPPORT_LEVELS, PILOT_HOSTS } = await import(pathToFileURL(path.join(cliRoot, 'dist', 'adapters.js')).href)
  const levels = ['schema', 'runtime', 'events', 'e2e']
  const ids = ['claude-code', 'codex', 'cursor', 'zcode', 'deepseek-harness', 'opencode', 'workbuddy']
  assert.deepEqual(Object.keys(VERIFICATION).sort(), [...ids].sort(), 'VERIFICATION lists all 7 hosts')
  assert.deepEqual([...PILOT_HOSTS].sort(), ['claude-code', 'codex', 'opencode'], 'first-batch pilot hosts are explicit')
  for (const id of ids) {
    const row = VERIFICATION[id]
    assert.ok(Object.hasOwn(SUPPORT_LEVELS, row.supportLevel), `${id} has a support level`)
    assert.ok(
      row.supportLevel === 'committed' || row.supportLevel === 'verified-auxiliary'
        ? ['T0', 'T0*', 'T1'].includes(row.tier)
        : row.tier === null,
      `${id} preview/unverified rows must not expose a committed capability tier`,
    )
    assert.equal(typeof row.testedVersion === 'string' || row.testedVersion === null, true, `${id} testedVersion`)
    assert.equal(typeof row.testedAt === 'string' || row.testedAt === null, true, `${id} testedAt`)
    if (row.testedAt !== null) assert.match(row.testedAt, /^\d{4}-\d{2}-\d{2}$/, `${id} testedAt is ISO day`)
    for (const level of levels) {
      assert.equal(typeof row.levels[level], 'boolean', `${id}.levels.${level}`)
      if (!row.levels[level]) {
        assert.ok(
          row.gaps.some((gap) => gap.toLowerCase().includes(level)),
          `${id} has no gap sentence for unverified level ${level}`,
        )
      }
    }
    if (row.supportLevel === 'committed') {
      assert.ok(row.testedVersion && row.testedAt && row.verifiedOn, `${id} committed host names version/date/evidence`)
      assert.deepEqual(row.levels, { schema: true, runtime: true, events: true, e2e: true }, `${id} committed host is 4/4`)
      assert.equal(row.evidence.length > 0, true, `${id} committed host carries sanitized evidence`)
      for (const entry of row.evidence) {
        for (const field of ['version', 'date', 'command', 'result']) {
          assert.equal(typeof entry[field], 'string', `${id} evidence.${field}`)
          assert.ok(entry[field].trim().length > 0, `${id} evidence.${field} is empty`)
        }
        assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/, `${id} evidence.date is ISO day`)
        assert.equal(entry.sanitized, true, `${id} evidence must be sanitized`)
        for (const secretPath of ['/Users/', '/home/']) {
          assert.equal(entry.command.includes(secretPath), false, `${id} evidence command leaks a local path`)
          assert.equal(entry.result.includes(secretPath), false, `${id} evidence result leaks a local path`)
        }
      }
    }
  }
  for (const id of PILOT_HOSTS) {
    assert.equal(VERIFICATION[id].supportLevel, 'committed', `${id} is a first-batch committed pilot host`)
  }
  assert.equal(VERIFICATION.cursor.supportLevel, 'preview', 'Cursor stays preview (config generation only)')
  assert.notEqual(VERIFICATION.cursor.tier, 'T0', 'Cursor must not be presented as T0')
  const labels = {
    'Claude Code': 'claude-code',
    'Codex CLI': 'codex',
    Cursor: 'cursor',
    ZCode: 'zcode',
    opencode: 'opencode',
    'DeepSeek Harness': 'deepseek-harness',
    'WorkBuddy desktop': 'workbuddy',
    'WorkBuddy 桌面端': 'workbuddy',
  }
  const tables = {}
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const text = fs.readFileSync(path.join(repoRoot, file), 'utf8')
    assert.match(text, /packages\/cli\/src\/adapters\.ts/, `${file} names adapters.js as the source`)
    const rows = {}
    for (const line of text.split(/\r?\n/)) {
      const match = /^\|\s*([^|]+?)\s*\|\s*([✓·])\s*\|\s*([✓·])\s*\|\s*([✓·])\s*\|\s*([✓·])\s*\|/.exec(line)
      if (!match) continue
      const label = match[1].replace(/`/g, '').trim()
      const id = labels[label]
      if (!id) continue
      rows[id] = [match[2], match[3], match[4], match[5]].map((mark) => mark === '✓')
    }
    tables[file] = rows
  }
  const documentedIds = ids.filter((id) => id !== 'cursor')
  for (const [file, rows] of Object.entries(tables)) {
    assert.deepEqual(Object.keys(rows).sort(), [...documentedIds].sort(), `${file} verification table has all documented hosts`)
    for (const id of documentedIds) {
      const expected = levels.map((level) => VERIFICATION[id].levels[level])
      assert.deepEqual(rows[id], expected, `${file} ${id} marks match adapters.mjs`)
    }
  }
  const grill = fs.readFileSync(path.join(repoRoot, 'docs', 'archive', 'value-grill.zh-CN.md'), 'utf8')
  assert.match(grill, /基线说明（2026-12-22 补注）/, 'value-grill carries the baseline note')
  assert.match(grill, /@nebis\/ledger/, 'value-grill note names the removed ledger package')
  assert.match(grill, /WorkBuddy 5\.13\.2/, 'value-grill note names WorkBuddy 5.13.2')
})

test('cli split: 3 active command groups live in modules and cli.js stays a thin dispatcher', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-rfc-groups-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cliSource = fs.readFileSync(path.join(srcDir, 'cli.ts'), 'utf8')
  const lines = cliSource.split('\n').length - 1
  assert.ok(lines <= 600, `cli.js is ${lines} lines; keep the dispatcher thin`)
  const groupBlock = cliSource.match(/const COMMAND_GROUPS(?:: [^=]+)? = \{([\s\S]*?)\n\}/)
  assert.ok(groupBlock, 'cli.js declares COMMAND_GROUPS')
  const declaredGroups = [...groupBlock[1].matchAll(/^\s{2}([a-z]+):\s*\{/gm)].map((m) => m[1])
  assert.deepEqual(declaredGroups, ['asset', 'remote', 'ops'], 'COMMAND_GROUPS has exactly the 3 active groups')
  for (const [group, expectedCount] of [['asset', 14], ['remote', 5], ['ops', 16]]) {
    const res = runCli([group, '--json'], root)
    assert.equal(res.status, 0, res.stderr)
    const payload = JSON.parse(res.stdout)
    assert.equal(payload.group, group)
    assert.equal(payload.status, 'active')
    assert.equal(payload.commands.length, expectedCount, `${group} group has ${expectedCount} commands`)
  }
  const groups = {
    'cli-stdin.js': ['readStdin'],
    'commands-hook.js': ['cmdHook', 'cmdRecord', 'reportHookSkip'],
    'commands-reflect.js': ['cmdReflect', 'cmdReflectSubmit', 'autoMergeMemoryAdds', 'newBatchId'],
    'commands-replay.js': ['cmdReplay'],
    'commands-usage.js': ['cmdUsage'],
    'commands-schedule.js': ['cmdSchedule'],
    'commands-export.js': ['cmdExport'],
    'commands-adapters.js': ['cmdAdapters'],
    'commands-skills.js': ['cmdSkills', 'cmdVersions', 'cmdPromote'],
    'commands-maintenance.js': ['cmdInit', 'cmdGc'],
  }
  for (const [module, names] of Object.entries(groups)) {
    const loaded = await import(pathToFileURL(path.join(cliRoot, 'dist', module)).href)
    for (const name of names) assert.equal(typeof loaded[name], 'function', `${module} exports ${name}`)
  }
  const cliMod = await import(pathToFileURL(path.join(cliRoot, 'dist', 'cli.js')).href)
  assert.equal(typeof cliMod.main, 'function')
})
