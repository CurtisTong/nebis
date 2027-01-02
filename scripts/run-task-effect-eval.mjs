#!/usr/bin/env node
/**
 * Run the SPEC-48 three-arm task-effect evaluation.
 *
 * Usage:
 *   node scripts/run-task-effect-eval.mjs [--file <path.jsonl>] [--json] [--markdown]
 *
 * Defaults to benchmarks/e2e/task-effect-sample.jsonl (evidenceClass:
 * synthetic-offline). This script performs no network or model calls.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ARMS,
  TASK_EFFECT_SCHEMA,
  evaluateTaskEffect,
  formatTaskEffectMarkdown,
} from '../benchmarks/eval-task-effect.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const DEFAULT_FILE = path.join(REPO_ROOT, 'benchmarks', 'e2e', 'task-effect-sample.jsonl')

const HELP = `Usage: node scripts/run-task-effect-eval.mjs [--file <path.jsonl>] [--json] [--markdown]

Evaluates paired three-arm task trials (${ARMS.join(', ')}) and emits ${TASK_EFFECT_SCHEMA}.

Options:
  --file <path>   JSONL trial file (default: benchmarks/e2e/task-effect-sample.jsonl)
  --json          Print the JSON report
  --markdown      Print the Markdown report (default when --json is absent)
  --help          Show this help
`

let jsonMode = false

function fail(message, code = 2) {
  process.stderr.write(`nebis-task-effect: ${String(message).replace(/\s+/g, ' ').trim()}\n`)
  if (jsonMode) process.stdout.write(`${JSON.stringify({ error: String(message), code }, null, 2)}\n`)
  process.exit(code)
}

function parseArgs(argv) {
  const options = { file: DEFAULT_FILE, json: false, markdown: false, help: false }
  const take = (index, flag) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`${flag} needs a value`)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--markdown') options.markdown = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--file') {
      options.file = path.resolve(take(i, arg))
      i += 1
    } else if (arg.startsWith('--file=')) {
      options.file = path.resolve(arg.slice('--file='.length))
    } else {
      fail(`unknown argument: ${arg}`)
    }
  }
  return options
}

function readJsonl(file) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch {
    fail(`file not found: ${file}`)
  }
  if (!stat.isFile()) fail(`file must be a regular file: ${file}`)
  const records = []
  for (const [index, line] of fs.readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row
    try {
      row = JSON.parse(trimmed)
    } catch {
      fail(`invalid JSON at ${file}:${index + 1}`)
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      fail(`invalid trial record at ${file}:${index + 1}: expected an object`)
    }
    if (typeof row.taskId !== 'string' || !row.taskId.trim()) {
      fail(`invalid trial record at ${file}:${index + 1}: taskId must be a non-empty string`)
    }
    if (!ARMS.includes(row.arm)) {
      fail(`invalid trial record at ${file}:${index + 1}: arm must be one of ${ARMS.join(', ')}`)
    }
    records.push(row)
  }
  if (records.length === 0) fail(`no trial records found in ${file}`)
  return records
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(HELP)
    return
  }
  jsonMode = options.json
  const records = readJsonl(options.file)
  const report = evaluateTaskEffect(records)
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else if (options.markdown) process.stdout.write(`${formatTaskEffectMarkdown(report)}\n`)
  else process.stdout.write(`${formatTaskEffectMarkdown(report)}\n`)
}

main()
