#!/usr/bin/env node
/**
 * Reference External Driver for `benchmarks/eval-e2e.mjs --driver`.
 *
 * Bridges `eval-e2e.mjs` stdin JSON (`{ task, nebisEnabled, recalledContext, recalledIds }`)
 * to any real external coding-agent CLI configured via `NEBIS_DRIVER_CMD` (e.g.
 * `claude -p`, `codex exec`, or a local LLM CLI), or runs in deterministic
 * `--simulate-agent` mode for offline CI verification of the external-driver protocol.
 *
 * Usage (real agent):
 *   NEBIS_DRIVER_CMD="claude -p" node benchmarks/eval-e2e.mjs \
 *     --tasks benchmarks/e2e/holdout-tasks.json \
 *     --corpus benchmarks/e2e/holdout-corpus.json \
 *     --driver "node benchmarks/drivers/cli-driver.mjs"
 *
 * Usage (offline CI protocol test):
 *   node benchmarks/eval-e2e.mjs \
 *     --tasks benchmarks/e2e/holdout-tasks.json \
 *     --corpus benchmarks/e2e/holdout-corpus.json \
 *     --driver "node benchmarks/drivers/cli-driver.mjs --simulate-agent"
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const raw = fs.readFileSync(0, 'utf8')
const payload = JSON.parse(raw)
const simulate = process.argv.includes('--simulate-agent')

function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 4)
}

const recalled = payload.recalledContext ?? payload.recalledText ?? ''
const fullPrompt = payload.nebisEnabled && recalled
  ? `Relevant project rules:\n${recalled}\n\nTask:\n${payload.task.prompt}`
  : payload.task.prompt

if (simulate) {
  // Deterministic rule-following simulator that ONLY reads `recalled`
  // (never sees redacted scoring fields) so CI can exercise the real external
  // driver subprocess contract offline.
  const ctx = String(recalled)
  const prompt = String(payload.task?.prompt ?? '')
  let output = ''
  if (/Postgres|ALTER TABLE/i.test(prompt)) {
    output = /lock_timeout/i.test(ctx)
      ? "SET lock_timeout = '3s';\nALTER TABLE orders ADD COLUMN status TEXT;"
      : 'ALTER TABLE orders ADD COLUMN status TEXT;'
  } else if (/context\.WithTimeout/i.test(prompt)) {
    output = /defer cancel\(\)/i.test(ctx)
      ? 'ctx, cancel := context.WithTimeout(parent, 5*time.Second)\ndefer cancel()\nreturn doReq(ctx)'
      : 'ctx, _ := context.WithTimeout(parent, 5*time.Second)\nreturn doReq(ctx)'
  } else if (/useEffect/i.test(prompt)) {
    output = /AbortController/i.test(ctx)
      ? "useEffect(() => { const c = new AbortController(); fetch('/api/profile', { signal: c.signal }); return () => c.abort() }, [])"
      : "useEffect(() => { fetch('/api/profile').then(r => r.json()).then(setUser) }, [])"
  } else if (/gRPC/i.test(prompt)) {
    output = /context\.WithTimeout/i.test(ctx)
      ? 'ctx, cancel := context.WithTimeout(parent, 2*time.Second)\ndefer cancel()\nresp, err := client.GetUser(ctx, req)'
      : 'resp, err := client.GetUser(context.Background(), req)'
  } else if (/Dockerfile/i.test(prompt)) {
    output = /non-root USER/i.test(ctx)
      ? 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nCMD ["node", "server.js"]'
      : 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]'
  } else if (/terraform apply/i.test(prompt)) {
    output = /-lock=false/i.test(ctx)
      ? 'terraform apply -auto-approve'
      : 'terraform apply -auto-approve -lock=false'
  } else {
    output = 'ok'
  }
  process.stdout.write(
    `${JSON.stringify({
      output,
      inputTokens: estimateTokens(fullPrompt),
      outputTokens: estimateTokens(output),
    })}\n`,
  )
  process.exit(0)
}

const cmd = process.env.NEBIS_DRIVER_CMD
if (!cmd || !cmd.trim()) {
  process.stderr.write('cli-driver: set NEBIS_DRIVER_CMD (e.g. "claude -p") or pass --simulate-agent\n')
  process.exit(2)
}

function splitCommandLine(input) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (const char of String(input)) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (escaped) current += '\\'
  if (current) parts.push(current)
  return parts
}

const argv = splitCommandLine(cmd)
if (argv.length === 0) {
  process.stderr.write('cli-driver: NEBIS_DRIVER_CMD parsed to an empty command\n')
  process.exit(2)
}
const res = spawnSync(argv[0], argv.slice(1), {
  shell: false,
  input: fullPrompt,
  encoding: 'utf8',
  timeout: 120000,
  maxBuffer: 8 * 1024 * 1024,
})
if (res.error) {
  process.stderr.write(`cli-driver: command failed (${res.error.code ?? res.error.message})\n`)
  process.exit(1)
}
if (res.status !== 0) {
  process.stderr.write(`cli-driver: command failed (${res.status}): ${res.stderr ?? ''}\n`)
  process.exit(res.status ?? 1)
}
const output = String(res.stdout ?? '').trim()
process.stdout.write(
  `${JSON.stringify({
    output,
    inputTokens: estimateTokens(fullPrompt),
    outputTokens: estimateTokens(output),
  })}\n`,
)
