#!/usr/bin/env node
/**
 * F-04: Static supply-chain guard ensuring all external GitHub Actions
 * references in workflows, composite actions, and workflow templates are pinned
 * to immutable full 40-character commit SHAs (or sha256 digests for Docker
 * actions). Local repository references (`./...`) are permitted.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const FULL_SHA = /^[0-9a-f]{40}$/i
const DOCKER_DIGEST = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/i
const USES_LINE = /^(\s*)(?:-\s+)?uses:\s*(.+?)\s*$/

function stripInlineCommentAndQuotes(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1)
    return end > 0 ? trimmed.slice(1, end).trim() : trimmed.slice(1).trim()
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1)
    return end > 0 ? trimmed.slice(1, end).trim() : trimmed.slice(1).trim()
  }
  const hashIdx = trimmed.indexOf(' #')
  return (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim()
}

/**
 * Validate a single GitHub Actions `uses:` value.
 *
 * Rules:
 *  - Local paths (`./.github/workflows/...`, `./.github/actions/...`): allowed.
 *  - Docker actions (`docker://...`): must pin an immutable `@sha256:<64-hex>` digest.
 *  - External actions & external reusable workflows (`owner/repo[/path]@ref`):
 *    `ref` must be a full 40-character hexadecimal commit SHA.
 */
export function checkUsesValue(rawUses) {
  const value = stripInlineCommentAndQuotes(rawUses)
  if (!value) {
    return { ok: false, kind: 'invalid', value, reason: 'empty uses reference' }
  }
  if (value.startsWith('./')) {
    return { ok: true, kind: 'local', value, reason: null }
  }
  if (value.startsWith('docker://')) {
    if (DOCKER_DIGEST.test(value)) {
      return { ok: true, kind: 'docker', value, reason: null }
    }
    return {
      ok: false,
      kind: 'docker',
      value,
      reason: 'docker action must be pinned to an immutable @sha256:<64-hex> digest',
    }
  }
  const at = value.lastIndexOf('@')
  if (at <= 0 || at === value.length - 1) {
    return {
      ok: false,
      kind: 'external',
      value,
      reason: 'external action/reusable workflow must specify @<40-char-commit-sha>',
    }
  }
  const target = value.slice(0, at)
  const ref = value.slice(at + 1)
  const isReusable = target.includes('/.github/workflows/')
  const kind = isReusable ? 'reusable-workflow' : 'external-action'
  if (!FULL_SHA.test(ref)) {
    return {
      ok: false,
      kind,
      value,
      reason: `${kind} ref "${ref}" must be a full 40-character commit SHA`,
    }
  }
  return { ok: true, kind, value, reason: null }
}

/**
 * Scan a YAML document (workflow or composite action) for `uses:` lines,
 * ignoring YAML comments and indented block scalars (`|` / `>`).
 */
export function checkActionsPinnedInText(yamlText, fileLabel = '<inline>') {
  const lines = String(yamlText ?? '').replace(/\r\n/g, '\n').split('\n')
  const checked = []
  const violations = []
  let blockScalarIndent = null

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const lineNo = i + 1
    const trimmed = line.trim()

    if (blockScalarIndent !== null) {
      if (trimmed === '') continue
      const indent = line.match(/^(\s*)/)[1].length
      if (indent > blockScalarIndent) continue
      blockScalarIndent = null
    }

    if (trimmed === '' || trimmed.startsWith('#')) continue

    // Detect start of a YAML block scalar (`run: |`, `- run: |`, `script: >-`, etc.)
    // Use the key's column (including any `- ` list-item prefix) so sibling keys
    // inside the same list item are never swallowed into the block scalar.
    const blockStart = /^(\s*(?:-\s+)?)[A-Za-z0-9_.-]+:\s*[|>][+-]?\d*\s*(?:#.*)?$/.exec(line)
    if (blockStart) {
      blockScalarIndent = blockStart[1].length
      continue
    }

    const match = USES_LINE.exec(line)
    if (!match) continue
    const rawValue = match[2]
    const result = checkUsesValue(rawValue)
    const entry = { file: fileLabel, line: lineNo, ...result }
    checked.push(entry)
    if (!result.ok) violations.push(entry)
  }

  return { ok: violations.length === 0, checked, violations }
}

function walkYamlFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkYamlFiles(full, out)
    } else if (st.isFile() && /\.(ya?ml)$/i.test(name)) {
      out.push(full)
    }
  }
  return out
}

/**
 * Scan all GitHub Actions workflows, composite actions, and workflow templates
 * under `rootDir`.
 */
export function scanRepositoryActions(rootDir, { includeTemplates = true } = {}) {
  const files = [
    ...walkYamlFiles(path.join(rootDir, '.github', 'workflows')),
    ...walkYamlFiles(path.join(rootDir, '.github', 'actions')),
    ...(includeTemplates ? walkYamlFiles(path.join(rootDir, 'docs', 'templates')) : []),
  ]
  const checked = []
  const violations = []
  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/')
    const text = readFileSync(file, 'utf8')
    const res = checkActionsPinnedInText(text, rel)
    checked.push(...res.checked)
    violations.push(...res.violations)
  }
  return {
    ok: violations.length === 0,
    files: files.map((file) => path.relative(rootDir, file).split(path.sep).join('/')),
    checked,
    violations,
  }
}

function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const result = scanRepositoryActions(repoRoot)
  if (!result.ok) {
    console.error(`GitHub Actions SHA pinning check FAILED (${result.violations.length} violation(s)):`)
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}: uses: ${v.value} — ${v.reason}`)
    }
    process.exitCode = 1
    return
  }
  console.log(
    `GitHub Actions SHA pinning ok (${result.files.length} file(s), ${result.checked.length} uses reference(s) verified).`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
