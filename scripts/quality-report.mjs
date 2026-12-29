#!/usr/bin/env node
/**
 * Quantified code quality report for the nebis monorepo.
 *
 * Zero external dependencies — uses Node.js built-ins only.
 * Measures:
 *   - Source & test file counts and physical line counts per package
 *   - Test-to-source line ratio
 *   - Syntax check (`node --check`) across all source files
 *   - Oversized source files (> 500 lines / > 1000 lines) for refactoring visibility
 *   - Optional V8 coverage sample for a selected set of CLI unit tests
 *     (`--coverage`); it is not whole-repository coverage.
 *
 * Usage:
 *   node scripts/quality-report.mjs [--json] [--coverage] [--out <file>]
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages')
const CODE_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts'])
// Node can syntax-check JS, but not TypeScript; `.ts` is checked by `npm run typecheck`.
const SYNTAX_EXTS = new Set(['.mjs', '.js', '.cjs'])
const WARN_LINES = 500
const CRITICAL_LINES = 1000
// Assembled by packages/dsh/tools/build-client.mjs from src/client/. Counting
// the generated bundle as hand-maintained source both inflates the numbers and
// points reviewers at a file they must not edit.
const GENERATED_SOURCES = ['packages/dsh/client.js']
const GENERATED_SOURCE_SET = new Set(GENERATED_SOURCES)

function walkCodeFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkCodeFiles(full, out)
    else if (CODE_EXTS.has(path.extname(entry.name))) out.push(full)
  }
  return out
}

function countLines(file) {
  const text = fs.readFileSync(file, 'utf8')
  if (!text) return 0
  const lines = text.split(/\r?\n/)
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
}

function checkSyntax(files) {
  const failures = []
  for (const file of files.filter((candidate) => SYNTAX_EXTS.has(path.extname(candidate)))) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', timeout: 10000 })
    if (res.status !== 0) {
      failures.push({
        file: path.relative(REPO_ROOT, file),
        error: String(res.stderr || res.stdout || `exit ${res.status}`).trim().split(/\r?\n/)[0],
      })
    }
  }
  return failures
}

function parseCoverageTable(output) {
  // Node's --experimental-test-coverage prints a line like:
  // ℹ all files                                  |   82.14 |    74.50 |   85.20 |
  const match = /all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/.exec(output)
  if (!match) return null
  return {
    linePct: Number(match[1]),
    branchPct: Number(match[2]),
    functionPct: Number(match[3]),
  }
}

function runCoverageSample() {
  const testDir = path.join(PACKAGES_DIR, 'cli', 'test')
  const unitTests = fs
    .readdirSync(testDir)
    .filter(
      (name) =>
        name.endsWith('.mjs') &&
        !name.startsWith('smoke') &&
        !name.startsWith('perf-') &&
        !name.endsWith('.integration.mjs') &&
        !['panel.mjs', 'plugins.mjs', 'publish.mjs', 'pull.mjs', 'malformed.mjs', 'report.mjs', 'locale.mjs', 'replay-measurement.mjs', 'json-contract.mjs', 'zcode-desktop.mjs'].includes(name),
    )
    .sort()
    .map((name) => path.join(testDir, name))

  const res = spawnSync(
    process.execPath,
    ['--test', '--experimental-test-coverage', ...unitTests],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
  )
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  return {
    ok: res.status === 0,
    testFiles: unitTests.length,
    summary: parseCoverageTable(combined),
  }
}

export function buildQualityReport({ coverage = false } = {}) {
  const pkgNames = fs
    .readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(PACKAGES_DIR, entry.name, 'package.json')))
    .map((entry) => entry.name)
    .sort()

  const packages = []
  const allSrcFiles = []
  const allSyntaxFiles = []
  const oversized = []

  let totalSrcFiles = 0
  let totalSrcLines = 0
  let totalTestFiles = 0
  let totalTestLines = 0

  for (const name of pkgNames) {
    const pkgDir = path.join(PACKAGES_DIR, name)
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
    const srcDirs = ['src', 'bin', 'ui', 'tools'].map((sub) => path.join(pkgDir, sub))
    const srcFiles = srcDirs.flatMap((dir) => walkCodeFiles(dir))
    // Include top-level .js/.mjs entry files (e.g. packages/opencode/nebis.js)
    for (const entry of fs.readdirSync(pkgDir, { withFileTypes: true })) {
      if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name))) {
        srcFiles.push(path.join(pkgDir, entry.name))
      }
    }
    const sourceFiles = srcFiles.filter((file) =>
      !GENERATED_SOURCE_SET.has(path.relative(REPO_ROOT, file).split(path.sep).join('/')))
    const testFiles = walkCodeFiles(path.join(pkgDir, 'test'))

    let srcLines = 0
    for (const file of sourceFiles) {
      const lines = countLines(file)
      srcLines += lines
      allSrcFiles.push(file)
      // TypeScript sources are checked by `npm run typecheck`; only emitted JS
      // and the assembled client bundle are checked with `node --check` below.
      allSyntaxFiles.push(file)
      if (lines > WARN_LINES) {
        oversized.push({
          file: path.relative(REPO_ROOT, file),
          lines,
          severity: lines > CRITICAL_LINES ? 'critical' : 'warning',
        })
      }
    }
    for (const emitted of walkCodeFiles(path.join(pkgDir, 'dist'))) {
      allSyntaxFiles.push(emitted)
    }
    let testLines = 0
    for (const file of testFiles) testLines += countLines(file)

    totalSrcFiles += sourceFiles.length
    totalSrcLines += srcLines
    totalTestFiles += testFiles.length
    totalTestLines += testLines

    packages.push({
      name: pkgJson.name ?? name,
      version: pkgJson.version ?? null,
      srcFiles: sourceFiles.length,
      srcLines,
      testFiles: testFiles.length,
      testLines,
      testToSrcRatio: srcLines > 0 ? Number((testLines / srcLines).toFixed(2)) : 0,
    })
  }

  oversized.sort((a, b) => b.lines - a.lines)
  for (const generated of GENERATED_SOURCES) {
    const file = path.join(REPO_ROOT, generated)
    if (fs.existsSync(file)) allSyntaxFiles.push(file)
  }
  const syntaxFailures = checkSyntax(allSyntaxFiles)
  const coverageResult = coverage ? runCoverageSample() : null

  return {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    totals: {
      packages: packages.length,
      srcFiles: totalSrcFiles,
      srcLines: totalSrcLines,
      testFiles: totalTestFiles,
      testLines: totalTestLines,
      testToSrcRatio: totalSrcLines > 0 ? Number((totalTestLines / totalSrcLines).toFixed(2)) : 0,
      syntaxFailures: syntaxFailures.length,
      oversizedWarning: oversized.filter((item) => item.severity === 'warning').length,
      oversizedCritical: oversized.filter((item) => item.severity === 'critical').length,
    },
    packages,
    generatedExcluded: GENERATED_SOURCES.filter((file) => fs.existsSync(path.join(REPO_ROOT, file))),
    syntaxFailures,
    oversizedTop10: oversized.slice(0, 10),
    ...(coverageResult ? { coverage: coverageResult } : {}),
  }
}

function formatText(report) {
  const lines = [
    `nebis Code Quality Report (${report.generatedAt}, Node ${report.nodeVersion})`,
    '',
    `Totals: ${report.totals.packages} packages · ${report.totals.srcFiles} src files (${report.totals.srcLines} lines) · ` +
      `${report.totals.testFiles} test files (${report.totals.testLines} lines) · test/src ratio ${report.totals.testToSrcRatio}x`,
    `Syntax check: ${report.totals.syntaxFailures === 0 ? 'PASS (0 failures)' : `FAIL (${report.totals.syntaxFailures} failures)`}`,
    `Oversized source files: ${report.totals.oversizedCritical} critical (>${CRITICAL_LINES}L), ${report.totals.oversizedWarning} warning (>${WARN_LINES}L)`,
    ...(report.generatedExcluded.length > 0 ? [`Generated artifacts excluded: ${report.generatedExcluded.join(', ')}`] : []),
    '',
    'Per package:',
    ...report.packages.map(
      (pkg) =>
        `  ${pkg.name.padEnd(26)} v${String(pkg.version ?? '?').padEnd(7)} src=${String(pkg.srcFiles).padStart(2)} (${String(pkg.srcLines).padStart(5)}L)  ` +
        `test=${String(pkg.testFiles).padStart(2)} (${String(pkg.testLines).padStart(5)}L)  ratio=${pkg.testToSrcRatio}x`,
    ),
  ]
  if (report.oversizedTop10.length > 0) {
    lines.push('', 'Largest source files (top 10):')
    for (const item of report.oversizedTop10) {
      lines.push(`  [${item.severity.padEnd(8)}] ${String(item.lines).padStart(5)}L  ${item.file}`)
    }
  }
  if (report.coverage) {
    lines.push('')
    if (report.coverage.summary) {
      const c = report.coverage.summary
      lines.push(
        `V8 CLI unit-test sample coverage (${report.coverage.testFiles} selected node:test files, ${report.coverage.ok ? 'PASS' : 'FAIL'}): ` +
          `lines ${c.linePct}% · branches ${c.branchPct}% · functions ${c.functionPct}%`,
      )
    } else {
      lines.push(`V8 Unit Coverage (${report.coverage.testFiles} files): unavailable (status ok=${report.coverage.ok})`)
    }
  }
  if (report.syntaxFailures.length > 0) {
    lines.push('', 'Syntax failures:')
    for (const fail of report.syntaxFailures) lines.push(`  ${fail.file}: ${fail.error}`)
  }
  return lines.join('\n')
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      json: { type: 'boolean', default: false },
      coverage: { type: 'boolean', default: false },
      out: { type: 'string' },
    },
  })
  const report = buildQualityReport({ coverage: values.coverage })
  if (values.out) fs.writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`)
  process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatText(report)}\n`)
  if (report.totals.syntaxFailures > 0 || (report.coverage && !report.coverage.ok)) process.exit(1)
}
