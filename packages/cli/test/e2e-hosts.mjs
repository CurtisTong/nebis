/**
 * Cross-platform (Windows-safe) + Cursor + OpenCode (1.x & 2.x) simulated host E2E tests.
 *
 * Exercises the full wired artifacts (hooks.json / installed plugin copy),
 * simulated host runtime payloads, recall injection, deduplication, and store
 * persistence without requiring proprietary desktop binaries.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { initScope, readQueueSince, writeSkill } from '../src/store.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')

function makeSandbox(t, { spacedDir = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-e2e-host-')))
  const home = path.join(base, spacedDir ? 'User Home' : 'home')
  const project = path.join(base, spacedDir ? 'My Project Repo' : 'project')
  const binDir = path.join(base, 'bin')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  fs.mkdirSync(binDir, { recursive: true })
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'nebis.cmd'), `@echo off\r\n"${process.execPath}" "${cliBin}" %*\r\n`, 'utf8')
  } else {
    const stub = path.join(binDir, 'nebis')
    fs.writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${cliBin}" "$@"\n`, 'utf8')
    fs.chmodSync(stub, 0o755)
  }
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))

  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` }
  for (const key of [
    'DSH_PROFILE_DIR',
    'NEBIS_TEAM_DIR',
    'NEBIS_REMOTE_DIR',
    'NEBIS_REMOTE_PROVIDER',
    'NEBIS_CMD',
    'NEBIS_CMD_ARGS',
    'NEBIS_OPENCODE_AUTO_RECALL',
  ]) {
    delete env[key]
  }

  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env: opts.env ?? env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 20_000,
    })

  initScope('project', { cwd: project })
  return { base, home, project, env, run }
}

/**
 * Wait until queue count reaches expected length (for async plugin child spawns).
 */
async function waitForQueue(project, minCount, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const records = readQueueSince('project', 0, { cwd: project })
    if (records.length >= minCount) return records
    await new Promise((r) => setTimeout(r, 50))
  }
  return readQueueSince('project', 0, { cwd: project })
}

test('Windows/cross-platform E2E: spaced paths, USERPROFILE isolation, init/record/recall/doctor/export', (t) => {
  const fx = makeSandbox(t, { spacedDir: true })

  writeSkill(
    'project',
    'win-path-safety',
    '---\nname: win-path-safety\ndescription: Always quote spaced Windows paths and use path.join in Node scripts.\n---\n\nUse path.join and avoid hardcoded POSIX slashes.\n',
    { reason: 'e2e-test' },
    { cwd: fx.project },
  )

  const rec = fx.run(['record', '--json'], {
    input: JSON.stringify({
      tool: 'cursor',
      session: 'win-s1',
      outcome: 'partial',
      signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1, refs: ['powershell(exit 1)'] }],
    }),
  })
  assert.equal(rec.status, 0, rec.stderr)

  const recall = fx.run(['recall', 'spaced Windows paths path.join', '--json'])
  assert.equal(recall.status, 0, recall.stderr)
  const recallOut = JSON.parse(recall.stdout)
  assert.ok(
    recallOut.hits?.some((m) => m.id === 'win-path-safety'),
    `expected win-path-safety in recall hits, got ${JSON.stringify(recallOut)}`,
  )

  const status = fx.run(['status', '--json'])
  assert.equal(status.status, 0, status.stderr)
  const statusOut = JSON.parse(status.stdout)
  assert.equal(statusOut.counter?.n, 1)

  const doctor = fx.run(['doctor', '--json'])
  assert.equal(doctor.status, 0, doctor.stderr)

  const exported = fx.run(['export', '--tool', 'cursor', '--scope', 'project', '--write', '--json'])
  assert.equal(exported.status, 0, exported.stderr)
  assert.equal(
    fs.existsSync(path.join(fx.project, '.cursor', 'skills', 'win-path-safety', 'SKILL.md')),
    true,
    'expected exported Cursor skill inside spaced project path',
  )
})

test('Cursor simulated host E2E: wire .cursor/hooks.json, run sessionEnd hook with transcript, persist signals, and uninstall cleanly', (t) => {
  const fx = makeSandbox(t)
  const hooksFile = path.join(fx.project, '.cursor', 'hooks.json')

  const wired = fx.run([
    'adapters', '--apply', '--write',
    '--scope', 'project',
    '--tool', 'cursor',
    '--command', `${process.execPath} ${cliBin} hook --tool cursor --source hook`,
    '--json',
  ])
  assert.equal(wired.status, 0, wired.stderr)
  assert.equal(fs.existsSync(hooksFile), true)

  const cfg = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
  assert.equal(cfg.version, 1)
  assert.ok(Array.isArray(cfg.hooks?.sessionEnd) && cfg.hooks.sessionEnd.length === 1)
  const hookCmd = cfg.hooks.sessionEnd[0].command
  assert.ok(hookCmd.includes('hook') && hookCmd.includes('cursor'), `unexpected wired command: ${hookCmd}`)

  // Simulate Cursor invoking the hook with a JSONL session transcript containing a failure + user correction.
  const transcriptPath = path.join(fx.base, 'cursor-session.jsonl')
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ role: 'user', content: 'Run the build script.' }),
      JSON.stringify({ role: 'assistant', content: 'Running npm run build.' }),
      JSON.stringify({ role: 'tool', tool_name: 'terminal', exit_code: 2, is_error: true, content: 'Build failed' }),
      JSON.stringify({ role: 'user', content: 'No, that is wrong. Redo it with the production flag instead.' }),
    ].join('\n') + '\n',
    'utf8',
  )

  // Invoke the CLI hook entrypoint directly with the same args the wired command carries.
  const invoked = fx.run(['hook', '--tool', 'cursor', '--source', 'hook'], {
    input: JSON.stringify({
      hook_event_name: 'sessionEnd',
      session_id: 'cursor-e2e-001',
      reason: 'completed',
      transcript_path: transcriptPath,
    }),
  })
  assert.equal(invoked.status, 0, invoked.stderr)

  const records = readQueueSince('project', 0, { cwd: fx.project })
  assert.equal(records.length, 1, `expected 1 queued record from Cursor hook, got ${records.length}`)
  assert.equal(records[0].tool, 'cursor')
  assert.equal(records[0].session, 'cursor-e2e-001')

  // Uninstall restores clean state without leaving nebis entries behind.
  const uninstalled = fx.run(['adapters', '--uninstall', '--write', '--scope', 'project', '--tool', 'cursor', '--json'])
  assert.equal(uninstalled.status, 0, uninstalled.stderr)
  if (fs.existsSync(hooksFile)) {
    const after = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
    assert.equal(after.hooks?.sessionEnd?.length ?? 0, 0)
  }
})

test('OpenCode 2.x simulated host E2E: install plugin copy, stream execution events, dedupe turns, isolate subagents/dirs', async (t) => {
  const fx = makeSandbox(t)
  const wired = fx.run(['adapters', '--apply', '--write', '--scope', 'project', '--tool', 'opencode', '--json'])
  assert.equal(wired.status, 0, wired.stderr)

  const installedPlugin = path.join(fx.project, '.opencode', 'plugin', 'nebis.js')
  assert.equal(fs.existsSync(installedPlugin), true, 'expected installed .opencode/plugin/nebis.js')

  const mod = await import(`${pathToFileURL(installedPlugin).href}?v2=${Date.now()}`)
  const plugin = mod.default
  assert.equal(plugin.id, 'nebis')

  const turn1Messages = [
    { id: 'm1', type: 'user', text: 'Deploy the service' },
    {
      id: 'm2',
      type: 'assistant',
      providerID: 'anthropic',
      modelID: 'claude-sonnet',
      tokens: { input: 1200, output: 300, cache: { read: 0, write: 0 } },
      content: [
        { type: 'tool', name: 'bash', state: { status: 'completed', metadata: { exit: 2 } } },
      ],
    },
  ]
  const turn2Messages = [
    ...turn1Messages,
    { id: 'm3', type: 'user', text: '不对，改成先跑 dry-run 再部署' },
    { id: 'm4', type: 'user', synthetic: true, text: 'wrong redo instead (injected block must be ignored)' },
    {
      id: 'm5',
      type: 'assistant',
      providerID: 'anthropic',
      modelID: 'claude-sonnet',
      tokens: { input: 800, output: 200, cache: { read: 0, write: 0 } },
      content: [],
    },
  ]

  let mainTurn = 1
  const sessionsMeta = new Map([
    ['oc2-main', { id: 'oc2-main', location: { directory: fx.project } }],
    ['oc2-subagent', { id: 'oc2-subagent', parentID: 'oc2-main', location: { directory: fx.project } }],
    ['oc2-other-dir', { id: 'oc2-other-dir', location: { directory: path.join(fx.base, 'elsewhere') } }],
  ])

  const events = [
    { type: 'session.execution.started', data: { sessionID: 'oc2-main' } },
    { type: 'session.execution.succeeded', data: { sessionID: 'oc2-main' } },
    // Duplicate idle immediately after succeeded with identical messages must be deduped.
    { type: 'session.idle', data: { sessionID: 'oc2-main' } },
    // Turn 2 adds a real user correction + a synthetic block.
    { type: 'session.execution.started', data: { sessionID: 'oc2-main' } },
    { type: 'session.execution.succeeded', data: { sessionID: 'oc2-main' } },
    // Subagent and foreign directory sessions must be ignored.
    { type: 'session.execution.succeeded', data: { sessionID: 'oc2-subagent' } },
    { type: 'session.execution.succeeded', data: { sessionID: 'oc2-other-dir' } },
  ]

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = fx.home
  process.env.USERPROFILE = fx.home
  t.after(() => {
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
  })

  let startedCount = 0
  const teardown = await plugin.setup({
    options: { command: process.execPath, commandArgs: [cliBin] },
    location: { directory: fx.project },
    event: {
      async *subscribe() {
        for (const ev of events) {
          if (ev.type === 'session.execution.started' && ev.data?.sessionID === 'oc2-main') {
            startedCount += 1
            mainTurn = startedCount
          }
          yield ev
        }
      },
    },
    session: {
      async get({ sessionID }) {
        return { data: sessionsMeta.get(sessionID) }
      },
      async context({ sessionID }) {
        if (sessionID === 'oc2-main') return mainTurn === 1 ? turn1Messages : turn2Messages
        return [{ id: 'x1', type: 'user', text: 'isolated' }, { id: 'x2', type: 'assistant', content: [] }]
      },
    },
  })
  t.after(() => teardown?.())

  await waitForQueue(fx.project, 2)
  // Give a brief settle window to verify duplicates/subagents/other-dir did not emit extra records.
  await new Promise((r) => setTimeout(r, 250))
  const finalRecords = readQueueSince('project', 0, { cwd: fx.project })

  assert.equal(finalRecords.length, 2, `expected exactly 2 deduped turn records, got ${finalRecords.length}`)
  const [rec1, rec2] = finalRecords
  assert.equal(rec1.tool, 'opencode')
  assert.equal(rec1.session, 'oc2-main')
  assert.equal(rec1.outcome, 'partial')
  const s1 = rec1.signals.find((s) => s.type === 'S1')
  assert.equal(s1?.count, 1)
  assert.deepEqual(s1?.refs, ['bash(exit 2)'])
  assert.equal(rec1.billing?.provider, 'anthropic')
  assert.equal(rec1.billing?.model, 'claude-sonnet')

  assert.equal(rec2.tool, 'opencode')
  assert.equal(rec2.session, 'oc2-main')
  const s2 = rec2.signals.find((s) => s.type === 'S2')
  assert.equal(s2?.count, 1, 'synthetic user message must not be counted as a second correction')
})

test('OpenCode 1.x simulated host E2E: autoRecall injects synthetic context and session.idle records without false S2', async (t) => {
  const fx = makeSandbox(t)
  writeSkill(
    'project',
    'opencode-migrations',
    '---\nname: opencode-migrations\ndescription: Database schema migration checklist for PostgreSQL zero-downtime rollout.\n---\n\nAlways run expand-and-contract migrations; never drop columns in the same release.\n',
    { reason: 'e2e-test' },
    { cwd: fx.project },
  )

  const wired = fx.run(['adapters', '--apply', '--write', '--scope', 'project', '--tool', 'opencode', '--json'])
  assert.equal(wired.status, 0, wired.stderr)
  const installedPlugin = path.join(fx.project, '.opencode', 'plugin', 'nebis.js')
  const mod = await import(`${pathToFileURL(installedPlugin).href}?v1=${Date.now()}`)
  const plugin = mod.default

  const prevHome = process.env.HOME
  const prevUserProfile = process.env.USERPROFILE
  process.env.HOME = fx.home
  process.env.USERPROFILE = fx.home
  t.after(() => {
    process.env.HOME = prevHome
    process.env.USERPROFILE = prevUserProfile
  })

  const v1Messages = [
    {
      info: { id: 'u1', role: 'user', sessionID: 'oc1-s1' },
      parts: [{ type: 'text', text: 'Plan a PostgreSQL schema migration rollout' }],
    },
  ]

  const hooks = await plugin.server(
    {
      directory: fx.project,
      client: {
        session: {
          async get({ path: p }) {
            return { data: { id: p.id, directory: fx.project } }
          },
          async messages() {
            return { data: v1Messages }
          },
        },
      },
    },
    { autoRecall: true, command: process.execPath, commandArgs: [cliBin] },
  )

  assert.equal(typeof hooks['chat.message'], 'function')
  assert.equal(typeof hooks['experimental.chat.messages.transform'], 'function')
  assert.equal(typeof hooks.event, 'function')

  // Step 1: chat.message registers pending user message, transform injects synthetic recall.
  await hooks['chat.message'](
    { sessionID: 'oc1-s1' },
    { message: { id: 'u1', role: 'user', sessionID: 'oc1-s1' } },
  )
  const transformReq = { messages: [v1Messages[0]] }
  await hooks['experimental.chat.messages.transform']({}, transformReq)

  const transformedParts = transformReq.messages[0].parts
  const injected = transformedParts.find((p) => p.synthetic === true)
  assert.ok(injected, 'expected synthetic recall part injected by experimental.chat.messages.transform')
  assert.match(injected.text, /opencode-migrations/)

  // Step 2: assistant replies, then session.idle records the turn without treating injected recall as S2.
  v1Messages[0] = transformReq.messages[0]
  v1Messages.push({
    info: { id: 'a1', role: 'assistant', sessionID: 'oc1-s1', tokens: { input: 500, output: 150 } },
    parts: [{ type: 'text', text: 'Using expand-and-contract migration.' }],
  })
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'oc1-s1' } } })

  const records = await waitForQueue(fx.project, 1)
  assert.equal(records.length, 1)
  assert.equal(records[0].tool, 'opencode')
  assert.equal(records[0].session, 'oc1-s1')
  assert.equal(records[0].outcome, 'success')
  assert.equal(records[0].signals.some((s) => s.type === 'S2'), false, 'injected recall must not trigger S2')
})
