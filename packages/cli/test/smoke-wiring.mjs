/**
 * Host wiring and adapter smoke subsystem (split from smoke.mjs).
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { correctionCategory } from '../dist/hook.js'
import { applyPlan } from '../dist/wire.js'
import { BIN, REPO, sandbox, work, run, observe, check, rec, finish } from './smoke-harness.mjs'

/* --------------------------------------------------------------- wiring */

const wire = path.join(sandbox, 'wire')
const fakeBin = path.join(sandbox, 'fake bin')
fs.mkdirSync(wire, { recursive: true })
fs.mkdirSync(fakeBin, { recursive: true })

// A stand-in `nebis` so the PATH probe passes without a global install. It
// delegates to the real kernel: the hook e2e below executes the command the
// wiring wrote, and a stub that only `exit 0`s would hide the exact bug this
// test exists to catch.
const fakeNebis = path.join(fakeBin, 'nebis')
fs.writeFileSync(fakeNebis, `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 })
const envWithNebis = { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` }
const envWithoutNebis = { ...process.env, PATH: '/usr/bin:/bin' }

check('project wiring from a subdirectory lands at the repo root', () => {
  const repo = path.join(sandbox, 'wirerepo')
  fs.mkdirSync(repo)
  fs.mkdirSync(path.join(repo, '.git'))
  fs.mkdirSync(path.join(repo, 'sub'))
  run(['init', '--json'], { cwd: repo })
  run(['adapters', '--apply', '--write', '--scope', 'project', '--tool', 'claude-code', '--json'], {
    cwd: path.join(repo, 'sub'),
    env: envWithNebis,
  })
  if (!fs.existsSync(path.join(repo, '.claude', 'settings.json'))) throw new Error('repo-root hook config missing')
  if (fs.existsSync(path.join(repo, 'sub', '.claude'))) throw new Error('nested .claude was created')
})

const wt = (args, opts = {}) => run([...args, '--scope', 'project', '--json'], { cwd: wire, ...opts })

check('an override naming a program that is not there is called out', () => {
  const home = path.join(sandbox, 'overridepath-home')
  fs.mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home }
  const plan = (command) =>
    JSON.parse(
      wt(['adapters', '--apply', '--tool', 'claude-code', '--command', command, '--json'], { env }).stdout,
    ).plans[0]

  // The default command is refused when `nebis` does not resolve; an override is
  // taken verbatim and was never checked, so a typo was written without a word.
  const missing = plan('/nope/nebis hook --tool claude-code')
  if (missing.action !== 'create') throw new Error(`action=${missing.action}`)
  if (!/names \/nope\/nebis, which does not exist/.test(missing.note ?? '')) {
    throw new Error(`note=${missing.note}`)
  }
  // The easy mistake the note is really for: a path with spaces, unquoted. The
  // shell runs `/tmp/hs/dir` and stops.
  const spaced = plan('/nope dir with space/nebis hook --tool claude-code')
  if (!/names \/nope, which does not exist/.test(spaced.note ?? '')) {
    throw new Error(`spaced note=${spaced.note}`)
  }
  if (!/Paths with spaces must be quoted/.test(spaced.note ?? '')) throw new Error('no advice given')

  // Both problems at once: a bare path *and* one that is missing. `note` is a
  // single field, and the second used to overwrite the first.
  const both = plan('/nope/nebis')
  if (!/does not mention/.test(both.note ?? '')) throw new Error('the inert note was overwritten')
  if (!/does not exist/.test(both.note ?? '')) throw new Error('the missing-program note was dropped')

  // No false positives: a bare program (npx, env, a shell builtin), a quoted path
  // that exists, and a command the suite can actually run.
  for (const command of [
    'nebis hook --tool claude-code',
    'npx -y @nebis/cli hook --tool claude-code',
    'env FOO=1 nebis hook --tool claude-code',
    'true hook',
    `'${BIN}' hook --tool claude-code`,
    '/bin/sh hook --tool claude-code',
  ]) {
    if (plan(command).note) throw new Error(`a valid command was flagged: ${plan(command).note}`)
  }
})

check('an explicit --command repoints the entry it already wired', () => {
  const home = path.join(sandbox, 'repoint-home')
  const repo = path.join(sandbox, 'repoint-repo')
  for (const dir of [home, repo]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  const files = {
    'claude-code': path.join(home, '.claude', 'settings.json'),
    codex: path.join(home, '.codex', 'hooks.json'),
    cursor: path.join(home, '.cursor', 'hooks.json'),
    zcode: path.join(home, '.zcode', 'cli', 'config.json'),
  }
  const wiredCommand = (file) => {
    const text = fs.readFileSync(file, 'utf8')
    return /"command": "([^"]*)"/.exec(text)?.[1] ?? null
  }

  for (const [tool, file] of Object.entries(files)) {
    run(['adapters', '--apply', '--write', '--tool', tool, '--command', `nebis hook --tool ${tool}`], { cwd: repo, env })
    if (wiredCommand(file) !== `nebis hook --tool ${tool}`) throw new Error(`${tool}: not wired`)
    // Every merge short-circuits on "an entry of ours is already here", so a new
    // --command was reported `unchanged` and silently dropped — while the docs tell
    // you to re-trust Codex *after* a --command change.
    const second = JSON.parse(
      run(['adapters', '--apply', '--write', '--tool', tool, '--command', `nebis hook --tool ${tool} --changed`, '--json'], {
        cwd: repo,
        env,
      }).stdout,
    ).plans[0]
    if (second.action !== 'update') throw new Error(`${tool}: second wiring was ${second.action}`)
    if (wiredCommand(file) !== `nebis hook --tool ${tool} --changed`) {
      throw new Error(`${tool}: the new command did not land (${wiredCommand(file)})`)
    }
  }

  // Without an override, a command a human edited stays theirs.
  const claude = files['claude-code']
  const edited = JSON.parse(fs.readFileSync(claude, 'utf8'))
  edited.hooks.SessionEnd[0].hooks[0].command = 'nebis hook --tool claude-code --edited-by-hand'
  fs.writeFileSync(claude, JSON.stringify(edited, null, 2))
  const untouched = JSON.parse(
    run(['adapters', '--apply', '--write', '--tool', 'claude-code', '--json'], { cwd: repo, env }).stdout,
  ).plans[0]
  if (untouched.action !== 'unchanged') throw new Error(`a hand-edited command was rewritten (${untouched.action})`)
  if (!/edited-by-hand/.test(fs.readFileSync(claude, 'utf8'))) throw new Error('the hand edit was lost')

  // An explicit repoint keeps the sibling fields on that entry.
  const siblings = JSON.parse(fs.readFileSync(claude, 'utf8'))
  siblings.hooks.SessionEnd[0].hooks[0].custom = 'keep me'
  siblings.hooks.SessionEnd[0].hooks[0].timeout = 9
  fs.writeFileSync(claude, JSON.stringify(siblings, null, 2))
  run(['adapters', '--apply', '--write', '--tool', 'claude-code', '--command', 'nebis hook --tool claude-code --v2'], {
    cwd: repo,
    env,
  })
  const after = JSON.parse(fs.readFileSync(claude, 'utf8')).hooks.SessionEnd[0].hooks[0]
  if (after.command !== 'nebis hook --tool claude-code --v2') throw new Error(`command=${after.command}`)
  if (after.custom !== 'keep me' || after.timeout !== 9) throw new Error(`siblings lost: ${JSON.stringify(after)}`)
})

check('an override that runs the kernel with no subcommand is called out', () => {
  // `--command` replaces the whole hook command. Its own error message used to
  // advise "an explicit path", which produces exactly this: a hook that prints
  // help, records nothing, and looks wired.
  const inert = JSON.parse(
    wt(['adapters', '--apply', '--tool', 'claude-code', '--command', '/tmp/bin/nebis', '--json']).stdout,
  )
  if (inert.plans[0].action !== 'create') throw new Error(`action=${inert.plans[0].action}`)
  if (!/hook --tool claude-code/.test(inert.plans[0].note ?? '')) {
    throw new Error(`no note about the inert command: ${JSON.stringify(inert.plans[0])}`)
  }
  const text = wt(['adapters', '--apply', '--tool', 'claude-code', '--command', '/tmp/bin/nebis']).stdout
  if (!/does not mention/.test(text)) throw new Error('the note is missing from the text view')

  // A working override stays quiet. The program has to exist: a `--command`
  // naming a path that is not there gets its own note now, and a placeholder like
  // `/tmp/bin/nebis` would exercise that instead of this.
  const good = JSON.parse(
    wt([
      'adapters',
      '--apply',
      '--tool',
      'claude-code',
      '--command',
      `${BIN} hook --tool claude-code`,
      '--json',
    ]).stdout,
  )
  if (good.plans[0].note) throw new Error(`a valid command was flagged: ${good.plans[0].note}`)

  // And the PATH-probe error says what to pass, not just "a path".
  // An error plan is a refusal, so the command exits 5.
  const missing = JSON.parse(
    wt(['adapters', '--apply', '--tool', 'claude-code', '--json'], { env: envWithoutNebis, expectExit: 5 }).stdout,
  )
  if (!/hook --tool claude-code/.test(missing.plans[0].reason)) {
    throw new Error(`the advice is still unusable: ${missing.plans[0].reason}`)
  }
})

check('adapters --apply is a dry run by default', () => {
  const out = JSON.parse(wt(['adapters', '--apply'], { env: envWithNebis }).stdout)
  if (out.dryRun !== true) throw new Error('not a dry run')
  if (out.scope !== 'project') throw new Error(`scope ${out.scope}`)
  const create = out.plans.filter((p) => p.action === 'create' || p.action === 'unsupported')
  if (create.length !== 7) throw new Error(`expected 7 adapters planned, got ${create.length}`)
  for (const plan of create) if (fs.existsSync(plan.file)) throw new Error(`dry run wrote ${plan.file}`)
})

check('wiring defaults to the user scope, not the project', () => {
  const out = JSON.parse(
    run(['adapters', '--apply', '--json'], { cwd: wire, env: envWithNebis }).stdout,
  )
  if (out.scope !== 'user') throw new Error(`default scope is ${out.scope}, expected user`)
  const claude = out.plans.find((p) => p.id === 'claude-code')
  if (!claude.file.includes('/.claude/settings.json') || claude.file.includes(wire)) {
    throw new Error(`user scope resolved to ${claude.file}`)
  }
})

check('wiring refuses when the command is not on PATH', () => {
  const out = JSON.parse(
    wt(['adapters', '--apply', '--tool', 'claude-code'], { env: envWithoutNebis, expectExit: 5 }).stdout,
  )
  const plan = out.plans[0]
  if (plan.action !== 'error') throw new Error(`expected error, got ${plan.action}`)
  if (!/not on PATH/.test(plan.reason ?? '')) throw new Error('reason does not explain the PATH problem')
})

check('an explicit --command is idempotent and removable', () => {
  const dir = path.join(sandbox, 'cmdwire')
  fs.mkdirSync(dir)
  const command = 'node /abs/nebis.mjs record --tool claude-code'
  const wireArgs = [
    'adapters',
    '--apply',
    '--write',
    '--scope',
    'project',
    '--tool',
    'claude-code',
    '--command',
    command,
    '--json',
  ]
  const first = JSON.parse(run(wireArgs, { cwd: dir, env: envWithNebis }).stdout)
  if (first.plans[0].action !== 'create') throw new Error(`first action=${first.plans[0].action}`)
  const second = JSON.parse(run(wireArgs, { cwd: dir, env: envWithNebis }).stdout)
  if (second.plans[0].action !== 'unchanged') throw new Error(`second action=${second.plans[0].action}`)

  const removed = JSON.parse(
    run(['adapters', '--uninstall', '--write', '--scope', 'project', '--tool', 'claude-code', '--json'], {
      cwd: dir,
      env: envWithNebis,
    }).stdout,
  )
  if (removed.plans[0].action !== 'update') throw new Error(`uninstall action=${removed.plans[0].action}`)
  const config = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8')
  if (config.includes('nebis.mjs record')) throw new Error('custom command survived uninstall')
})

check('an explicit --command bypasses the PATH probe', () => {
  const out = JSON.parse(
    wt(['adapters', '--apply', '--tool', 'claude-code', '--command', 'node /abs/nebis.mjs record'], {
      env: envWithoutNebis,
    }).stdout,
  )
  if (out.plans[0].action !== 'create') throw new Error(`expected create, got ${out.plans[0].action}`)
})

check('a plugin adapter without a shipped plugin file reports unsupported', () => {
  const out = JSON.parse(wt(['adapters', '--apply'], { env: envWithNebis }).stdout)
  const plan = out.plans.find((p) => p.id === 'deepseek-harness')
  if (plan.action !== 'unsupported') throw new Error(`deepseek-harness: expected unsupported, got ${plan.action}`)
})

check('opencode plugin installs into the directory the host scans', () => {
  const dir = path.join(sandbox, 'pluginlab')
  fs.mkdirSync(dir)
  const args = ['adapters', '--apply', '--scope', 'project', '--tool', 'opencode', '--json']
  const first = JSON.parse(run(args, { cwd: dir, env: envWithNebis }).stdout)
  if (first.plans[0].action !== 'create') throw new Error(`first action=${first.plans[0].action}`)
  const file = path.join(dir, '.opencode', 'plugin', 'nebis.js')
  if (fs.existsSync(file)) throw new Error('dry run wrote the plugin')

  run([...args, '--write'], { cwd: dir, env: envWithNebis })
  const text = fs.readFileSync(file, 'utf8')
  if (!text.includes('nebis-plugin')) throw new Error('installed plugin has no ownership marker')
  if (!text.includes('hook --tool opencode') && !text.includes("'opencode'")) {
    throw new Error('installed plugin is not the opencode adapter')
  }

  const again = JSON.parse(run([...args, '--write'], { cwd: dir, env: envWithNebis }).stdout)
  if (again.plans[0].action !== 'unchanged') throw new Error(`second action=${again.plans[0].action}`)

  const removed = JSON.parse(
    run(['adapters', '--uninstall', '--write', '--scope', 'project', '--tool', 'opencode', '--json'], {
      cwd: dir,
      env: envWithNebis,
    }).stdout,
  )
  if (removed.plans[0].action !== 'remove') throw new Error(`uninstall action=${removed.plans[0].action}`)
  if (fs.existsSync(file)) throw new Error('plugin file survived uninstall')
})

check('uninstall leaves a hand-written file at the plugin path alone', () => {
  const dir = path.join(sandbox, 'pluginforeign')
  fs.mkdirSync(path.join(dir, '.opencode', 'plugin'), { recursive: true })
  const file = path.join(dir, '.opencode', 'plugin', 'nebis.js')
  fs.writeFileSync(file, 'export default async function handWritten() { return {} }\n')
  const out = JSON.parse(
    run(['adapters', '--uninstall', '--write', '--scope', 'project', '--tool', 'opencode', '--json'], {
      cwd: dir,
      env: envWithNebis,
    }).stdout,
  )
  if (out.plans[0].action !== 'unchanged') throw new Error(`action=${out.plans[0].action}`)
  if (!fs.existsSync(file)) throw new Error('a hand-written plugin was deleted')
})

check('--write creates every config file as valid JSON', () => {
  wt(['adapters', '--apply', '--write'], { env: envWithNebis })
  const expected = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.zcode/config.json']
  for (const rel of expected) {
    const file = path.join(wire, rel)
    if (!fs.existsSync(file)) throw new Error(`missing ${rel}`)
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      throw new Error(`${rel} is not valid JSON`)
    }
  }
})

check('the wired hook command actually records a session', () => {
  const hookWire = path.join(sandbox, 'hookwire')
  const hookStore = path.join(sandbox, 'hookstore')
  fs.mkdirSync(hookWire, { recursive: true })
  fs.mkdirSync(hookStore, { recursive: true })

  run(['adapters', '--apply', '--write', '--scope', 'project', '--tool', 'claude-code', '--json'], {
    cwd: hookWire,
    env: envWithNebis,
  })
  const cfg = JSON.parse(fs.readFileSync(path.join(hookWire, '.claude', 'settings.json'), 'utf8'))
  const command = cfg.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command
  if (!command) throw new Error('no command was wired')
  if (command.includes('--stdin')) throw new Error(`wired command uses a flag the CLI does not accept: ${command}`)
  if (!command.includes('fake bin')) throw new Error(`wired command is not the resolved absolute path: ${command}`)

  run(['init', '--json'], { cwd: hookStore })
  const payload = JSON.stringify({ session_id: 'hook-e2e', hook_event_name: 'SessionEnd', cwd: hookStore })
  try {
    execFileSync('/bin/sh', ['-c', command], {
      cwd: hookStore,
      env: envWithNebis,
      input: payload,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (err) {
    throw new Error(`wired hook failed (exit ${err.status}): ${String(err.stderr).trim()}`)
  }

  const queueDir = path.join(hookStore, '.nebis', 'queue')
  const files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.jsonl'))
  if (files.length !== 1) throw new Error(`expected one queue file, got ${files.length}`)
  const records = fs
    .readFileSync(path.join(queueDir, files[0]), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
  if (records.length !== 1) throw new Error(`expected one record, got ${records.length}`)
  if (records[0].tool !== 'claude-code') throw new Error(`tool=${records[0].tool}`)
  if (records[0].session !== 'hook-e2e') throw new Error(`session=${records[0].session}`)
  // The hook parsed this itself; an agent asserting the same record would say so.
  if (records[0].source !== 'native-hook') throw new Error(`source=${records[0].source}`)
})

check('a native Claude transcript is translated into S1/S2', () => {
  const dir = path.join(sandbox, 'translated')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })

  const transcript = path.join(work, 'claude-session.jsonl')
  const lines = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'run the tests' }] }, sessionId: 'hook-s1' },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] },
      sessionId: 'hook-s1',
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: '1 failing' }] }],
      },
      toolUseResult: { stdout: '', stderr: '1 failing', is_error: true },
      sessionId: 'hook-s1',
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '不对，重做' }] }, sessionId: 'hook-s1' },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: 'x' } }] },
      sessionId: 'hook-s1',
    },
  ]
  fs.writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')

  const result = JSON.parse(
    run(['hook', '--tool', 'claude-code', '--json'], {
      cwd: dir,
      input: JSON.stringify({
        session_id: 'hook-s1',
        transcript_path: transcript,
        cwd: dir,
        hook_event_name: 'SessionEnd',
      }),
    }).stdout,
  )
  if (!result.summary.includes('S1') || !result.summary.includes('S2')) {
    throw new Error(`summary did not carry both signals: ${result.summary}`)
  }

  const queueDir = path.join(dir, '.nebis', 'queue')
  const queueFile = fs.readdirSync(queueDir).find((file) => file.endsWith('.jsonl'))
  const record = JSON.parse(fs.readFileSync(path.join(queueDir, queueFile), 'utf8').trim())
  if (record.outcome !== 'partial') throw new Error(`outcome=${record.outcome}`)
  if (record.session !== 'hook-s1') throw new Error(`session=${record.session}`)
  const s1 = record.signals.find((signal) => signal.type === 'S1')
  const s2 = record.signals.find((signal) => signal.type === 'S2')
  if (!s1 || s1.name !== 'tool_error') throw new Error('S1/tool_error missing')
  if (!s2 || s2.name !== 'user_correction') throw new Error('S2/user_correction missing')
  if (record.artifacts.files_written !== 1) throw new Error(`files_written=${record.artifacts.files_written}`)
})

check('a correction is classified, and weak evidence needs a human', () => {
  // What kind of feedback each sentence is. The gate cares because "the user
  // rejected the work" and "the user said what to do next" are not the same
  // evidence about the agent.
  const cases = [
    ['不对，重做', 'explicit'],
    ["That's not what I asked", 'explicit'],
    ['以后都用 mvn -pl x -am', 'preference'],
    ['always do it this way', 'preference'],
    ['把这个字段改成 userId', 'instruction'],
    ['use the other module instead', 'instruction'],
    ['no', 'negation'],
    ['nope', 'negation'],
  ]
  for (const [text, expected] of cases) {
    const actual = correctionCategory(text)
    if (actual !== expected) throw new Error(`${JSON.stringify(text)} classified ${actual}, expected ${expected}`)
  }

  // The native reader records the classification on the S2 signal.
  const dir = path.join(sandbox, 'correctionkinds')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const assistant = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
  }
  const user = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
  const transcriptFor = (name, lines) => {
    const file = path.join(dir, `${name}.jsonl`)
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    return file
  }
  const sessionOf = (session, file) => {
    run(['hook', '--tool', 'claude-code', '--json'], {
      cwd: dir,
      input: JSON.stringify({ session_id: session, transcript_path: file, cwd: dir }),
    })
  }
  sessionOf('kind-weak', transcriptFor('weak', [user('run it'), assistant, user('以后都用 mvn -pl x -am')]))
  sessionOf('kind-strong', transcriptFor('strong', [user('run it'), assistant, user('不对，重做')]))

  const queueDir = path.join(dir, '.nebis', 'queue')
  const rows = fs
    .readdirSync(queueDir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) =>
      fs
        .readFileSync(path.join(queueDir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    )
  const weakRow = rows.find((row) => row.session === 'kind-weak')
  const strongRow = rows.find((row) => row.session === 'kind-strong')
  const weakS2 = weakRow?.signals.find((signal) => signal.type === 'S2')
  const strongS2 = strongRow?.signals.find((signal) => signal.type === 'S2')
  if (weakS2?.categories?.preference !== 1) throw new Error(`weak categories=${JSON.stringify(weakS2?.categories)}`)
  if (strongS2?.categories?.explicit !== 1) throw new Error(`strong categories=${JSON.stringify(strongS2?.categories)}`)

  const propose = (id, session) => {
    const file = path.join(dir, `${id}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        id,
        scope: 'memory',
        action: 'add',
        target: 'memory.jsonl',
        confidence: 'high',
        claim: `claim ${id}`,
        evidence: [{ session, step: 1, signal: 'S2' }],
      }),
    )
    return JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  }
  // A preference is not the user rejecting the agent's work.
  const weak = propose('p-20261203-910', 'kind-weak')
  if (!(weak.escalate ?? []).some((reason) => reason.startsWith('evidence-correction-weak'))) {
    throw new Error(`a preference-only correction was not escalated: ${JSON.stringify(weak.escalate)}`)
  }
  const strong = propose('p-20261203-911', 'kind-strong')
  if ((strong.escalate ?? []).some((reason) => reason.startsWith('evidence-correction-weak'))) {
    throw new Error('an explicit correction was called weak')
  }

  const report = JSON.parse(run(['report', '--json'], { cwd: dir }).stdout)
  if (report.capture.corrections.preference !== 1 || report.capture.corrections.explicit !== 1) {
    throw new Error(`report corrections=${JSON.stringify(report.capture.corrections)}`)
  }
})

check('a correction only counts after the agent has acted', () => {
  const dir = path.join(sandbox, 'correctionorder')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const user = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
  const assistant = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] },
  }
  const transcript = (name, lines) => {
    const file = path.join(dir, `${name}.jsonl`)
    fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    return file
  }
  const summaryFor = (session, file) =>
    JSON.parse(
      run(['hook', '--tool', 'claude-code', '--json'], {
        cwd: dir,
        input: JSON.stringify({ session_id: session, transcript_path: file, cwd: dir }),
      }).stdout,
    ).summary

  // The opening message is the request, even when it reads like a correction.
  const first = transcript('first', [user('不对，重做，只改当前模块')])
  if (summaryFor('c-first', first).includes('S2')) {
    throw new Error('the opening message was counted as a correction')
  }
  // After the agent acted, the same words are feedback.
  const later = transcript('later', [user('run the tests'), assistant, user('不对，重做')])
  if (!summaryFor('c-later', later).includes('S2')) {
    throw new Error('a correction after an agent action was missed')
  }
})

check('each tool gets the hook in its own nesting shape', () => {
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(wire, rel), 'utf8'))
  const claude = read('.claude/settings.json')
  if (!claude.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command?.includes('claude-code')) throw new Error('claude shape')
  const zcode = read('.zcode/config.json')
  if (zcode.hooks?.enabled !== true) throw new Error('zcode hooks.enabled not set')
  if (!zcode.hooks?.events?.Stop?.[0]?.hooks?.[0]?.command?.includes('zcode')) throw new Error('zcode shape')
  const cursor = read('.cursor/hooks.json')
  if (!cursor.hooks?.sessionEnd?.[0]?.command?.includes('cursor')) throw new Error('cursor shape')
  const codex = read('.codex/hooks.json')
  if (!codex.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command?.includes('codex')) throw new Error('codex shape')
})

check('Cursor stays config-only preview; verified hosts report their wiring schema', () => {
  const cursor = JSON.parse(wt(['adapters', '--apply', '--tool', 'cursor'], { env: envWithNebis }).stdout)
  if (cursor.plans[0].verified !== false) throw new Error('cursor should not claim a real run')
  if (cursor.plans[0].documented !== true) throw new Error('cursor should be marked documented')
  for (const id of ['codex', 'zcode']) {
    const out = JSON.parse(wt(['adapters', '--apply', '--tool', id], { env: envWithNebis }).stdout)
    if (out.plans[0].verified !== true) throw new Error(`${id} should be marked verified`)
  }
})

check('Codex wiring tells the user the hook needs /hooks trust', () => {
  const home = path.join(sandbox, 'codextrust')
  fs.mkdirSync(home)
  const env = { ...process.env, HOME: home }
  const args = ['adapters', '--apply', '--tool', 'codex', '--command', 'node /abs/nebis.mjs hook --tool codex']
  const plan = JSON.parse(run([...args, '--json'], { cwd: work, env }).stdout)
  if (plan.plans[0].needsTrust !== true) throw new Error('codex plan does not flag the trust requirement')
  const text = run(args, { cwd: work, env }).stdout
  if (!text.includes('/hooks')) throw new Error('the plan does not tell the user to trust it')
})

check('Codex wiring stays inside the 3s SessionEnd cap', () => {
  const home = path.join(sandbox, 'codexhome')
  fs.mkdirSync(home)
  const out = JSON.parse(
    run(
      ['adapters', '--apply', '--write', '--scope', 'user', '--tool', 'codex', '--command', 'node /abs/nebis.mjs hook --tool codex', '--json'],
      { cwd: work, env: { ...process.env, HOME: home } },
    ).stdout,
  )
  if (out.plans[0].action !== 'create') throw new Error(`codex action=${out.plans[0].action}`)
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'))
  const hook = cfg.hooks?.SessionEnd?.[0]?.hooks?.[0]
  if (!hook?.command?.includes('nebis')) throw new Error('codex SessionEnd hook missing')
  if (hook.timeout > 3) throw new Error(`codex SessionEnd timeout=${hook.timeout}, Codex clamps at 3s`)
})

check('Cursor wiring uses the flat {command} entry under hooks.sessionEnd', () => {
  const home = path.join(sandbox, 'cursorhome')
  fs.mkdirSync(home)
  run(
    ['adapters', '--apply', '--write', '--scope', 'user', '--tool', 'cursor', '--command', 'node /abs/nebis.mjs hook --tool cursor', '--json'],
    { cwd: work, env: { ...process.env, HOME: home } },
  )
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'hooks.json'), 'utf8'))
  if (cfg.version !== 1) throw new Error(`cursor version=${cfg.version}`)
  const entry = cfg.hooks?.sessionEnd?.[0]
  if (!entry?.command?.includes('nebis')) throw new Error('cursor sessionEnd entry missing')
  if ('hooks' in entry) throw new Error('cursor entries must be flat, not Claude-style nested')
})

check('ZCode user config uses the real Stop/hooks.events shape', () => {
  const home = path.join(sandbox, 'zcodehome')
  fs.mkdirSync(home)
  const env = { ...process.env, HOME: home }
  const out = JSON.parse(
    run(
      [
        'adapters',
        '--apply',
        '--write',
        '--scope',
        'user',
        '--tool',
        'zcode',
        '--command',
        'node /abs/nebis.mjs hook --tool zcode',
        '--json',
      ],
      { cwd: work, env },
    ).stdout,
  )
  if (out.plans[0].action !== 'create') throw new Error(`zcode action=${out.plans[0].action}`)
  const file = path.join(home, '.zcode', 'cli', 'config.json')
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (cfg.hooks.enabled !== true) throw new Error('hooks.enabled not true')
  const entry = cfg.hooks.events.Stop?.[0]
  if (!entry || !entry.hooks?.[0]?.command.includes('nebis')) throw new Error('Stop hook missing')
  if ('matcher' in entry) throw new Error('Stop must not carry a matcher')

  const uninstall = JSON.parse(
    run(['adapters', '--uninstall', '--write', '--scope', 'user', '--tool', 'zcode', '--json'], {
      cwd: work,
      env,
    }).stdout,
  )
  if (uninstall.plans[0].action !== 'update') throw new Error('zcode uninstall did not update')
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (Object.keys(after).length !== 0) throw new Error(`zcode config not pristine after uninstall: ${JSON.stringify(after)}`)

  const disabledHome = path.join(sandbox, 'zcodeoff')
  fs.mkdirSync(path.join(disabledHome, '.zcode', 'cli'), { recursive: true })
  fs.writeFileSync(
    path.join(disabledHome, '.zcode', 'cli', 'config.json'),
    JSON.stringify({ hooks: { enabled: false, events: {} } }),
  )
  const blocked = JSON.parse(
    run(
      ['adapters', '--apply', '--scope', 'user', '--tool', 'zcode', '--command', 'node /abs/nebis.mjs hook', '--json'],
      { cwd: work, env: { ...process.env, HOME: disabledHome }, expectExit: 5 },
    ).stdout,
  )
  if (blocked.plans[0].action !== 'error') throw new Error('explicit hooks.enabled=false was overwritten')
})

check('hook refuses an unknown tool instead of filing an unattributable record', () => {
  const dir = path.join(sandbox, 'hookunknown')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  // Exit 0 on purpose: a Stop hook that exits non-zero can block the host's
  // turn, and a typo in a wired command must never do that.
  run(['hook', '--tool', 'not-a-tool'], { cwd: dir, input: rec([]) })
  const queue = path.join(dir, '.nebis', 'queue')
  const files = fs.existsSync(queue) ? fs.readdirSync(queue) : []
  const lines = files.reduce(
    (sum, file) => sum + fs.readFileSync(path.join(queue, file), 'utf8').split('\n').filter(Boolean).length,
    0,
  )
  if (lines !== 0) throw new Error(`${lines} record(s) were queued for an unknown tool`)
})

check('a real ZCode Stop payload records through the hook translator', () => {
  const dir = path.join(sandbox, 'zcode-hooklab')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const transcript = path.join(dir, 'transcript.jsonl')
  fs.writeFileSync(
    transcript,
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }) + '\n',
  )
  const payload = {
    cwd: dir,
    hook_event_name: 'Stop',
    hookEventName: 'Stop',
    session_id: 'sess-zcode',
    sessionId: 'sess-zcode',
    transcript_path: transcript,
    transcriptPath: transcript,
    last_assistant_message: 'OK',
    stop_hook_active: false,
  }
  run(['hook', '--tool', 'zcode', '--json'], { cwd: dir, input: JSON.stringify(payload) })
  const queue = path.join(dir, '.nebis', 'queue')
  const file = fs.readdirSync(queue).find((name) => name.endsWith('.jsonl'))
  const record = JSON.parse(fs.readFileSync(path.join(queue, file), 'utf8').trim())
  if (record.tool !== 'zcode') throw new Error(`tool=${record.tool}`)
  if (record.session !== 'sess-zcode') throw new Error(`session=${record.session}`)
  // ZCode's transcript carries only the assistant's last message. There is no
  // user turn and no tool result in it, so the record cannot claim the turn was
  // clean: it counts toward N_TASKS and nothing else.
  if (record.outcome !== 'unknown') throw new Error(`outcome=${record.outcome}, expected unknown for a bare transcript`)
  if (record.signals.length !== 0) throw new Error(`signals=${JSON.stringify(record.signals)}`)
})

check('a transcript with a user turn is still allowed to be success', () => {
  const dir = path.join(sandbox, 'evidencelab')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const transcript = path.join(dir, 't.jsonl')
  fs.writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do it' }] } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } }),
    ].join('\n') + '\n',
  )
  run(['hook', '--tool', 'codex', '--json'], {
    cwd: dir,
    input: JSON.stringify({ session_id: 'cx', cwd: dir, transcript_path: transcript }),
  })
  const queue = path.join(dir, '.nebis', 'queue')
  const file = fs.readdirSync(queue).find((name) => name.endsWith('.jsonl'))
  const record = JSON.parse(fs.readFileSync(path.join(queue, file), 'utf8').trim())
  if (record.outcome !== 'success') throw new Error(`outcome=${record.outcome}`)
})

check('wiring is idempotent', () => {
  const file = path.join(wire, '.claude/settings.json')
  const before = fs.readFileSync(file, 'utf8')
  const out = JSON.parse(wt(['adapters', '--apply', '--write', '--tool', 'claude-code'], { env: envWithNebis }).stdout)
  if (out.plans[0].action !== 'unchanged') throw new Error(`expected unchanged, got ${out.plans[0].action}`)
  if (fs.readFileSync(file, 'utf8') !== before) throw new Error('file changed on a no-op run')
})

check('wiring preserves unrelated keys in an existing config', () => {
  const file = path.join(wire, '.claude', 'settings.json')
  const original = { permissions: { allow: ['Bash(npm test*)'] }, env: { FOO: 'bar' }, hooks: {} }
  fs.writeFileSync(file, JSON.stringify(original, null, 2))
  wt(['adapters', '--apply', '--write', '--tool', 'claude-code'], { env: envWithNebis })
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (cfg.permissions?.allow?.[0] !== 'Bash(npm test*)') throw new Error('permissions clobbered')
  if (cfg.env?.FOO !== 'bar') throw new Error('env clobbered')
  if (!JSON.stringify(cfg.hooks).includes('hook --tool')) throw new Error('hook not added')
})

check('two writes in the same millisecond cannot share a backup', () => {
  // `now` is a parameter so two calls can be made to collide on purpose: the
  // timestamp alone named both backups the same, and the second write replaced the
  // first — a safety net that can be overwritten is not one.
  const file = path.join(sandbox, 'collide-settings.json')
  fs.writeFileSync(file, '{}')
  const plan = { action: 'update', file, exists: true, before: '{"a":1}', after: '{"a":2}' }
  const written = []
  for (let index = 0; index < 4; index += 1) {
    const result = applyPlan({ ...plan, before: `{"run":${index}}` }, { write: true, now: 1234567 })
    if (!result.backup) throw new Error('no backup written')
    written.push([result.backup, fs.readFileSync(result.backup, 'utf8')])
  }
  if (new Set(written.map(([name]) => name)).size !== written.length) {
    throw new Error(`shared backup names: ${written.map(([name]) => name).join(', ')}`)
  }
  // And each one still holds what it was given.
  const lost = written.filter(([, body], index) => body !== `{"run":${index}}`)
  if (lost.length > 0) throw new Error(`a backup was overwritten: ${JSON.stringify(lost)}`)
})

check('backups are unique, and uninstall takes its own back out', () => {
  const home = path.join(sandbox, 'backups-home')
  const repo = path.join(sandbox, 'backups-repo')
  for (const dir of [home, repo]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  const file = path.join(home, '.claude', 'settings.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark' }, null, 2))

  // Each rewrite leaves a backup; two in the same millisecond used to ask for the
  // same name and the second silently replaced the first.
  const stamps = []
  for (let i = 1; i <= 4; i += 1) {
    const out = JSON.parse(
      run(['adapters', '--apply', '--write', '--tool', 'claude-code', '--command', `nebis hook --tool claude-code # v${i}`, '--json'], {
        cwd: repo,
        env,
      }).stdout,
    )
    if (out.plans[0].backup) stamps.push(out.plans[0].backup)
  }
  // The file existed before the first wiring, so every one of the four writes has
  // something to save.
  if (stamps.length !== 4) throw new Error(`backups reported: ${stamps.length}`)
  if (new Set(stamps).size !== stamps.length) throw new Error('two rewrites shared a backup name')
  const onDisk = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.bak'))
  if (onDisk.length !== 4) throw new Error(`backup files: ${onDisk.join(', ')}`)
  // Every one of them is a complete file, not a half-written one.
  for (const name of onDisk) JSON.parse(fs.readFileSync(path.join(path.dirname(file), name), 'utf8'))

  // `--uninstall` says "take it back out": the backups holding a nebis-era snapshot
  // go, and the one that is the file as it was before nebis stays — that is the
  // only copy worth keeping.
  const result = JSON.parse(run(['adapters', '--uninstall', '--write', '--tool', 'claude-code', '--json'], { cwd: repo, env }).stdout)
  void result
  const survivors = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.bak'))
  if (survivors.length !== 1) throw new Error(`backups after uninstall: ${survivors.join(', ')}`)
  const kept = fs.readFileSync(path.join(path.dirname(file), survivors[0]), 'utf8')
  if (JSON.stringify(JSON.parse(kept)) !== JSON.stringify({ theme: 'dark' })) {
    throw new Error(`the surviving backup is not the pre-nebis file: ${kept}`)
  }
  // The config loses our entry. It keeps an empty `hooks: {}` when it had none
  // before: recovering the exact pre-nebis text would mean restoring the oldest
  // backup, which would also discard anything the user changed after wiring. Every
  // other key is untouched, and a `hooks` object the user did have comes back
  // unchanged (the check above asserts that case byte for byte).
  const restored = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (restored.theme !== 'dark') throw new Error(`config not restored: ${JSON.stringify(restored)}`)
  if (JSON.stringify(restored.hooks) !== '{}') throw new Error(`our entry survived: ${JSON.stringify(restored)}`)
  if (Object.keys(restored).length !== 2) throw new Error(`unexpected keys: ${JSON.stringify(restored)}`)
})

check('uninstall removes our entry and restores the previous config exactly', () => {
  const file = path.join(wire, '.claude', 'settings.json')
  const original = { permissions: { allow: ['Bash(npm test*)'] }, env: { FOO: 'bar' }, hooks: {} }
  fs.writeFileSync(file, JSON.stringify(original, null, 2))
  wt(['adapters', '--apply', '--write', '--tool', 'claude-code'], { env: envWithNebis })
  const out = JSON.parse(wt(['adapters', '--uninstall', '--write', '--tool', 'claude-code']).stdout)
  if (out.plans[0].action !== 'update') throw new Error(`expected update, got ${out.plans[0].action}`)
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (JSON.stringify(after) !== JSON.stringify(original)) {
    throw new Error(`config not restored:\n${JSON.stringify(after)}`)
  }
})

check('uninstall on a config without our entry is a no-op', () => {
  const file = path.join(wire, '.claude', 'settings.json')
  const before = fs.readFileSync(file, 'utf8')
  const out = JSON.parse(wt(['adapters', '--uninstall', '--write', '--tool', 'claude-code']).stdout)
  if (out.plans[0].action !== 'unchanged') throw new Error(`expected unchanged, got ${out.plans[0].action}`)
  if (fs.readFileSync(file, 'utf8') !== before) throw new Error('file changed')
})

check('a config file that is not valid JSON is refused, not overwritten', () => {
  const file = path.join(wire, '.cursor', 'hooks.json')
  fs.writeFileSync(file, '{ this is not json')
  const out = JSON.parse(
    wt(['adapters', '--apply', '--tool', 'cursor'], { env: envWithNebis, expectExit: 5 }).stdout,
  )
  if (out.plans[0].action !== 'error') throw new Error(`expected error, got ${out.plans[0].action}`)
  if (fs.readFileSync(file, 'utf8') !== '{ this is not json') throw new Error('file was modified')
  fs.unlinkSync(file)
})

check('writing leaves a backup beside the original', () => {
  const file = path.join(wire, '.zcode', 'config.json')
  const prior = JSON.stringify({ hooks: { enabled: true, events: {} } }, null, 2)
  fs.writeFileSync(file, prior)
  const out = JSON.parse(wt(['adapters', '--apply', '--write', '--tool', 'zcode'], { env: envWithNebis }).stdout)
  if (!out.plans[0].backup) throw new Error('no backup recorded')
  if (!fs.existsSync(out.plans[0].backup)) throw new Error('backup file missing')
  if (fs.readFileSync(out.plans[0].backup, 'utf8') !== prior) throw new Error('backup content wrong')
})

check('the repo-root skill resolves to the packaged skill', () => {
  // `npx skills add CurtisTong/nebis` reads `skills/nebis` at the root; the npm
  // package ships `packages/skill/skills/nebis`. The root entry is a symlink, so
  // checking that it exists proved almost nothing: a link rewritten to point at a
  // scratch copy still exists and still reads as a skill — the wrong one.
  const root = path.join(REPO, 'skills', 'nebis')
  const packed = path.join(REPO, 'packages', 'skill', 'skills', 'nebis')
  let real
  try {
    real = fs.realpathSync(root)
  } catch {
    throw new Error('root skills/nebis is missing')
  }
  const expected = fs.realpathSync(packed)
  if (real !== expected) throw new Error(`skills/nebis resolves to ${real}, expected ${expected}`)
  if (!fs.existsSync(path.join(real, 'SKILL.md'))) throw new Error('the resolved skill has no SKILL.md')
})

function workspacePackages() {
  return fs.readdirSync(path.join(REPO, 'packages'))
    .filter((name) => fs.existsSync(path.join(REPO, 'packages', name, 'package.json')))
}

check('core lockstep pair matches root and every workspace package carries valid SemVer', () => {
  const root = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'))
  const cli = JSON.parse(fs.readFileSync(path.join(REPO, 'packages', 'cli', 'package.json'), 'utf8'))
  const nebis = JSON.parse(fs.readFileSync(path.join(REPO, 'packages', 'nebis', 'package.json'), 'utf8'))
  const semverRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
  if (!semverRe.test(String(root.version || ''))) throw new Error(`root: invalid semver: ${root.version}`)
  if (cli.version !== root.version) throw new Error(`cli: version drift: ${cli.version} != ${root.version}`)
  if (nebis.version !== cli.version) throw new Error(`nebis: version drift: ${nebis.version} != ${cli.version}`)
  if (nebis.dependencies?.['@nebis/cli'] !== cli.version) {
    throw new Error(`nebis: @nebis/cli dependency drift: ${nebis.dependencies?.['@nebis/cli']} != ${cli.version}`)
  }
  for (const name of workspacePackages()) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'packages', name, 'package.json'), 'utf8'))
    if (!semverRe.test(String(pkg.version || ''))) throw new Error(`${name}: invalid semver: ${pkg.version}`)
  }
})

check('no package declares a peer dependency on the kernel', () => {
  for (const n of ['dsh', 'opencode']) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'packages', n, 'package.json'), 'utf8'))
    if (pkg.peerDependencies?.['@nebis/cli']) {
      throw new Error(`${n} still peers on @nebis/cli — plugins only spawn the command, they never import it`)
    }
  }
})

check('the docs count the packages that actually exist, in both languages', () => {
  const workspace = workspacePackages()
  const names = workspace.map((name) => JSON.parse(fs.readFileSync(path.join(REPO, 'packages', name, 'package.json'), 'utf8')).name)
  if (workspace.length < 7) throw new Error(`parsed ${workspace.length} packages; the check would be weak`)

  const words = { 5: 'Five', 6: 'Six', 7: 'Seven', 8: 'Eight' }
  const zhWords = { 5: '五', 6: '六', 7: '七', 8: '八' }
  for (const [label, file, expected, policyPhrase] of [
    ['README.md', path.join(REPO, 'README.md'), `${words[workspace.length]} packages`, 'lockstep'],
    ['README.zh-CN.md', path.join(REPO, 'README.zh-CN.md'), `${zhWords[workspace.length]}个包`, '独立 SemVer'],
  ]) {
    const text = fs.readFileSync(file, 'utf8')
    // Every count claim in the file has to agree with the workspace.
    const counts = [...text.matchAll(/(Five|Six|Seven|Eight|五|六|七|八)个?\s*packages?|(五|六|七|八)个包/g)].map((m) => m[0])
    for (const claim of counts) {
      const number = /Five|五/.test(claim) ? 5 : /Six|六/.test(claim) ? 6 : /Seven|七/.test(claim) ? 7 : /Eight|八/.test(claim) ? 8 : null
      if (number !== workspace.length) {
        throw new Error(`${label} says "${claim}" but the workspace has ${workspace.length} packages`)
      }
    }
    if (!text.includes(expected)) throw new Error(`${label} never states ${expected}`)
    if (!text.includes(policyPhrase)) throw new Error(`${label} does not document the RFC-0002 versioning policy (${policyPhrase})`)
    // The Releasing section is where someone acts on the count: every package
    // has to be named there, or a release silently leaves one out.
    const start = text.search(/^## (Releasing|发布)/m)
    if (start < 0) throw new Error(`${label} has no Releasing section`)
    const rest = text.slice(start)
    const next = rest.slice(4).search(/^## /m)
    const section = next < 0 ? rest : rest.slice(0, next + 4)
    for (const name of names) {
      const bare = name.replace('@nebis/', '')
      if (!section.includes(name) && !(name === 'nebis' && /`nebis`/.test(section))) {
        throw new Error(`${label}: the Releasing section does not name ${name} (${bare})`)
      }
    }
  }

  // And the release script lists exactly the workspace, so the two cannot drift.
  const releaseScript = fs.readFileSync(path.join(REPO, '.github', 'scripts', 'release.mjs'), 'utf8')
  const match = releaseScript.match(/export const WORKSPACE_PACKAGES = \[([^\]]+)\]/)
  const listed = new Set(match ? [...match[1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]) : [])
  for (const dir of workspace) {
    if (!listed.has(dir)) throw new Error(`release.mjs does not list packages/${dir}`)
  }
  for (const dir of listed) {
    if (!workspace.includes(dir)) throw new Error(`release.mjs names packages/${dir}, which does not exist`)
  }
})

check('CI packs and installs every publishable package, without a list to forget', () => {
  // The packaged job named five packages in a literal for a while, and drifted
  // twice: `@nebis/nebis` and `@nebis/ledger` were both added to the workspace
  // and never to the job, so neither was ever packed or installed by CI. A list
  // that has to be remembered is a list that will be wrong, so the job derives
  // it — and this check keeps it deriving rather than trusting the comment.
  const workflow = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'test.yml'), 'utf8')
  const packagedStart = workflow.indexOf('  packaged:')
  if (packagedStart < 0) throw new Error('test.yml has no packaged job')
  const rest = workflow.slice(packagedStart + '  packaged:'.length)
  const next = rest.search(/^  [a-z][a-z-]*:$/m)
  const job = next < 0 ? rest : rest.slice(0, next)

  // Deriving: it walks `packages/*/`.
  if (!/for dir in packages\/\*\//.test(job)) {
    throw new Error('the packaged job does not walk packages/*/; a literal list would drift again')
  }
  // And it must not ALSO carry a hand-written list of names, which is how the
  // last two packages were missed.
  const literals = [...job.matchAll(/for pkg in ([a-z -]+); do/g)].flatMap((m) => m[1].trim().split(/\s+/))
  if (literals.length > 0) {
    throw new Error(`the packaged job still names packages literally: ${literals.join(', ')}`)
  }

  // Every publishable package must be reachable by that walk, and there has to
  // be more than a token few or the walk proves nothing.
  const publishable = fs
    .readdirSync(path.join(REPO, 'packages'))
    .filter((name) => fs.existsSync(path.join(REPO, 'packages', name, 'package.json')))
    .filter((name) => {
      const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'packages', name, 'package.json'), 'utf8'))
      return pkg.private !== true
    })
  if (publishable.length < 7) {
    throw new Error(`only ${publishable.length} publishable packages parsed; the walk would be weak`)
  }
  // The install step takes every tarball, not a chosen few — that is what proves
  // the metapackage's `@nebis/cli` range resolves from local tarballs.
  if (!/packages\/\*\/\*\.tgz/.test(job)) {
    throw new Error('the packaged job does not install every tarball')
  }
  // RFC-0002 D4: `nebis-ui` ships inside `@nebis/cli/ui/` and must be exercised from the tarball.
  if (!/nebis-ui --help/.test(job)) {
    throw new Error('the packaged job never exercises nebis-ui')
  }
  if (/nebis-ledger/.test(job)) {
    throw new Error('the packaged job still references removed nebis-ledger')
  }
})

check('the release authenticates with OIDC, not a stored token', () => {
  // Trusted Publishing replaces the long-lived npm token: the workflow's OIDC
  // identity is exchanged for a credential that lives for one run. Three things
  // make that work, and each is silent when it regresses — the publish still
  // looks like it ran, it just authenticates some other way:
  //
  //   1. `id-token: write`, without which GitHub mints no OIDC token.
  //   2. No `NODE_AUTH_TOKEN` reaching npm. setup-node writes
  //      `_authToken=${NODE_AUTH_TOKEN}` into .npmrc from `registry-url`; if that
  //      variable holds anything at all, npm uses a token instead of asking the
  //      registry for one.
  //   3. A toolchain that can do OIDC at all: npm 11.5.1+, Node 22.14+. Node 22
  //      ships npm 10, so the publish job has to be on 24 (or upgrade npm).
  const workflow = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'release.yml'), 'utf8')

  if (!/id-token:\s*write/.test(workflow)) {
    throw new Error('release.yml has no `id-token: write`, so no OIDC token is minted')
  }
  // OIDC is the default path. `secrets.NPM_TOKEN` may only be passed through as
  // `NPM_PUBLISH_TOKEN` for the one-shot first-publish fallback in release.mjs,
  // and only when workflow_dispatch explicitly enables allow_bootstrap_token
  // (new packages cannot configure Trusted Publisher before they exist on npm);
  // never as `NODE_AUTH_TOKEN` or unconditionally into npm.
  const tokenRefs = workflow
    .split('\n')
    .filter((line) => /secrets\s*\.\s*NPM_TOKEN|secrets\s*\[\s*['"]NPM_TOKEN/.test(line))
  for (const line of tokenRefs) {
    if (!/^\s*NPM_PUBLISH_TOKEN:\s*\$\{\{[^}]*allow_bootstrap_token[^}]*secrets\.NPM_TOKEN[^}]*\}\}\s*$/.test(line)) {
      throw new Error(`release.yml passes secrets.NPM_TOKEN without an explicit allow_bootstrap_token gate: ${line.trim()}`)
    }
  }
  if (!/allow_bootstrap_token/.test(workflow)) {
    throw new Error('release.yml has no allow_bootstrap_token input gating the one-shot fallback')
  }
  if (/^\s*NODE_AUTH_TOKEN:\s*\$\{\{/m.test(workflow)) {
    throw new Error('release.yml still sets NODE_AUTH_TOKEN from a secret, which stops npm using OIDC')
  }
  // setup-node's placeholder has to be cleared inside the publish step, not just
  // omitted from `env`.
  if (!/unset NODE_AUTH_TOKEN/.test(workflow)) {
    throw new Error('release.yml does not `unset NODE_AUTH_TOKEN` before publishing')
  }
  // The version floor, and the Node line that satisfies it.
  if (!/11\.5\.1/.test(workflow)) throw new Error('release.yml does not state the npm 11.5.1 floor')
  const nodeVersion = /node-version:\s*(\d+)/.exec(workflow)
  if (!nodeVersion) throw new Error('release.yml pins no node-version')
  const major = Number(nodeVersion[1])
  const upgradesNpm = /npm install -g npm@/.test(workflow)
  // Node 24 ships npm 11; Node 22 ships npm 10.
  if (major < 24 && !upgradesNpm) {
    throw new Error(
      `release.yml publishes on Node ${major} without upgrading npm; that ships npm 10, which cannot do OIDC`,
    )
  }
  // And the docs must not promise a secret that is no longer used.
  for (const [label, file] of [
    ['README.md', 'README.md'],
    ['README.zh-CN.md', 'README.zh-CN.md'],
  ]) {
    const text = fs.readFileSync(path.join(REPO, file), 'utf8')
    if (/添加\s*`?NPM_TOKEN`?\s*密钥|Add an\s+`?NPM_TOKEN`?\s+secret/.test(text)) {
      throw new Error(`${label} still tells the reader to add an NPM_TOKEN secret`)
    }
    if (!/Trusted Publisher|受信任发布者/.test(text)) {
      throw new Error(`${label} does not describe the trusted publisher setup`)
    }
  }
})

check('every publishable package carries the metadata provenance needs', () => {
  for (const n of workspacePackages()) {
    const dir = path.join(REPO, 'packages', n)
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    if (pkg.private === true) continue
    if (!pkg.repository?.url) throw new Error(`${n}: missing repository.url (required for provenance)`)
    if (pkg.publishConfig?.access !== 'public' || pkg.publishConfig.provenance !== true) {
      throw new Error(`${n}: expected public access and provenance`)
    }
    if (!fs.existsSync(path.join(dir, 'README.md'))) throw new Error(`${n}: missing README.md`)
    for (const entry of pkg.files ?? []) {
      const target = path.join(dir, entry)
      if (!fs.existsSync(target)) throw new Error(`${n}: files[] names missing path ${entry}`)
    }
  }
})



finish()
