/**
 * Shared harness for the smoke test subsystems.
 *
 * Keeps the sandbox, CLI runner, check counters and failure log in one place so
 * smoke.mjs and its subsystem files run the same way.
 */
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const BIN = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'nebis.mjs')
export const REPO = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
// A sandbox with no .nebis/.git at its root. Every fixture that needs its own
// project store lives in a sibling of `work`, never underneath it: after A5 a
// child directory correctly inherits the parent's store.
export const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-smoke-'))
export const work = path.join(sandbox, 'work')
fs.mkdirSync(work, { recursive: true })

// Every child runs with HOME pointing inside the sandbox by default.
//
// `run` inherits `process.env`, so a check that performs a *user-scope* write
// without passing its own `env` used to write to the developer's real
// `~/.claude/settings.json` — which happened during this project's development and
// had to be restored from the tool's own `.bak`. Sandboxing the default makes that
// class of mistake impossible rather than merely unlikely; checks that build a
// more specific `env` still override it.
const sandboxHome = path.join(sandbox, 'home')
fs.mkdirSync(sandboxHome, { recursive: true })
process.env.HOME = sandboxHome
process.env.USERPROFILE = sandboxHome
// Same reason as HOME, for adapter discovery: a suite run from inside a DSH
// session inherits its profile, and a developer may have pointed the kernel at
// an adapter checkout. Either would change every availability count, so the
// suite starts with no extra adapter roots. Checks that care set them explicitly.
delete process.env.DSH_PROFILE_DIR
delete process.env.NEBIS_ADAPTER_PATHS
delete process.env.NEBIS_TEAM_DIR
delete process.env.NEBIS_REMOTE_DIR

let passed = 0
let failed = 0

/**
 * Run and return stdout, whatever the exit status.
 *
 * `run` asserts a status because most tests care; a view comparison does not.
 */
export function runAny(args, { cwd = work, env = process.env } = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return result.stdout ?? ''
}

export function run(args, { input = null, expectExit = 0, cwd = work, env = process.env } = {}) {
  // spawnSync, not execFileSync: a warning printed on a *successful* run is
  // evidence too, and execFileSync throws that stream away.
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    input: input ?? undefined,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const code = result.status ?? 1
  if (code !== expectExit) {
    throw new Error(`expected exit ${expectExit}, got ${code}\n${result.stderr ?? ''}`)
  }
  return { code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

/**
 * Give a store one observation of `session`, so a proposal citing it is backed by
 * something the kernel can check.
 *
 * The evidence gate refuses to vouch for a session when the store retains no
 * observations at all (`evidence-unverifiable`). A fixture that only cares about
 * a later step — export, audit, rollback — still has to start from a store where
 * the evidence it cites is real, or it is testing a proposal the gate correctly
 * sends to a human.
 */
export function observe(dir, session = 's', env = process.env) {
  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    env,
    input: JSON.stringify({
      tool: 'claude-code',
      session,
      outcome: 'failed',
      signals: [{ type: 'S1', name: 'x', count: 1 }],
    }),
  })
}

/**
 * The quoting rule under test, mirrored here so the test does not import the very
 * function it is checking the output of.
 *
 * POSIX: single quotes are literal; `'` becomes `'\''`.
 */
export function wireQuote(value) {
  const text = String(value)
  return /[^\w@%+=:,./-]/.test(text) ? `'${text.replace(/'/g, `'\\''`)}'` : text
}

const failures = []

export function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    // The message alone is not enough to chase an intermittent failure later:
    // keep the name and the first stack frame inside the harness.
    const message = String(err.message).split('\n')[0]
    const frame = String(err.stack ?? '')
      .split('\n')
      .find((line) => /at .*smoke[^/\\]*\.mjs:\d+/.test(line))
      ?.trim()
    failures.push({ name, message, frame })
    process.stdout.write(`  FAIL  ${name}\n        ${message}\n`)
  }
}

export async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

export function runAsync(args, { input = null, cwd = work, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { cwd, env, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) reject(new Error(`async run failed: ${stderr || err.message}`))
        else resolve(stdout)
      },
    )
    child.stdin.end(input ?? '')
  })
}

/** Run without asserting the exit status; races produce honest refusals. */
export function runAnyAsync(args, { input = null, cwd = work, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { cwd, env, encoding: 'utf8' },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: stdout ?? '', stderr: stderr ?? '' }),
    )
    child.stdin.end(input ?? '')
  })
}


export const rec = (signals, extra = {}) =>
  JSON.stringify({
    tool: 'claude-code',
    session: 'smoke',
    outcome: signals.length ? 'partial' : 'success',
    signals,
    ...extra,
  })

export function finish() {
  process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
  if (failed === 0) {
    try {
      fs.rmSync(path.join(REPO, 'smoke-failures.json'), { force: true })
    } catch {
      /* a read-only checkout is not a test failure */
    }
  }
  if (failures.length > 0) {
    process.stdout.write('\nfailed:\n')
    for (const failure of failures) {
      process.stdout.write(`  - ${failure.name}\n      ${failure.message}\n`)
      if (failure.frame) process.stdout.write(`      ${failure.frame}\n`)
    }
    try {
      fs.writeFileSync(
        path.join(REPO, 'smoke-failures.json'),
        JSON.stringify({ at: new Date().toISOString(), platform: process.platform, failures }, null, 2) + '\n',
      )
    } catch {
      /* a read-only checkout should not turn a test failure into a crash */
    }
  }
  fs.rmSync(sandbox, { recursive: true, force: true })
  process.exit(failed > 0 ? 1 : 0)
}

export function parserOptions(source) {
  const block = /return parseArgs\(\{[\s\S]*?^([ \t]+)options: \{\r?\n([\s\S]*?)\r?\n\1\},/m.exec(source)?.[2]
  if (!block) throw new Error('parseArgs options block not found')
  const options = new Set()
  for (const line of block.split('\n')) {
    const match = /^\s*(['"]?)([a-zA-Z][a-zA-Z0-9-]*)\1:\s*\{\s*type:/.exec(line)
    if (!match) throw new Error(`unrecognized parser option: ${line}`)
    options.add(match[2])
  }
  if (options.size < 15) throw new Error(`parsed only ${options.size} options`)
  return options
}
