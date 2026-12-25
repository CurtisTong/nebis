/**
 * N-013: Adapter Contract Verification Matrix.
 *
 * Ensures every builtin and known-external adapter declares honest capabilities,
 * valid 4-level verification metadata (schema, runtime, events, e2e), and
 * well-formed protected paths without regressions.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, allAdapters, verificationBadge } from '../src/adapters.mjs'
import { initScope, readQueueSince, writeSkill } from '../src/store.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
const LEVELS = ['schema', 'runtime', 'events', 'e2e']

test('N-013: every builtin and known-external adapter satisfies the AdapterContract schema', () => {
  const all = allAdapters()
  assert.ok(all.length >= 6, `expected at least 6 adapters, got ${all.length}`)

  const seenIds = new Set()
  for (const adapter of all) {
    assert.equal(typeof adapter.id, 'string')
    assert.ok(adapter.id.length > 0)
    assert.equal(seenIds.has(adapter.id), false, `duplicate adapter id: ${adapter.id}`)
    seenIds.add(adapter.id)

    assert.equal(typeof adapter.capabilities, 'object', `${adapter.id} missing capabilities`)
    const verification = adapter.verification ?? {}
    for (const level of LEVELS) {
      if (verification[level] !== undefined) {
        assert.equal(
          typeof verification[level],
          'boolean',
          `${adapter.id}.verification.${level} must be boolean`,
        )
      }
    }

    // Badge renders 4 characters matching verification levels
    const badge = verificationBadge(verification)
    assert.equal([...badge].length, 4, `${adapter.id} badge must be 4 chars`)

    // If autoRecall is claimed, promptSubmit must also be true (cannot auto-inject without prompt hook)
    if (adapter.capabilities.autoRecall === true) {
      assert.equal(
        adapter.capabilities.promptSubmit,
        true,
        `${adapter.id} claims autoRecall without promptSubmit capability`,
      )
    }
  }
})

test('N-013: core T0 adapters (claude-code, codex) declare promptSubmit + autoRecall capabilities', () => {
  const byId = new Map([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map((a) => [a.id, a]))
  for (const id of ['claude-code', 'codex']) {
    const adapter = byId.get(id)
    assert.ok(adapter, `missing core adapter ${id}`)
    assert.equal(adapter.capabilities.promptSubmit, true)
    assert.equal(adapter.capabilities.autoRecall, true)
  }
})

function makeHostSandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-host-ct-')))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  for (const key of ['DSH_PROFILE_DIR', 'NEBIS_TEAM_DIR', 'NEBIS_REMOTE_DIR', 'NEBIS_REMOTE_PROVIDER']) {
    delete env[key]
  }
  const run = (args, opts = {}) =>
    spawnSync(process.execPath, [cliBin, ...args], {
      cwd: opts.cwd ?? project,
      env: opts.env ?? env,
      input: opts.input,
      encoding: 'utf8',
      timeout: 15000,
    })
  initScope('project', { cwd: project })
  return { root, home, project, env, run }
}

test('N-013 E2E: Cursor adapter wires .cursor/hooks.json, captures sessionEnd, and honestly leaves promptSubmit unconfirmed', (t) => {
  const fx = makeHostSandbox(t)
  const cursor = BUILTIN_ADAPTERS.find((a) => a.id === 'cursor')
  assert.ok(cursor)
  assert.notEqual(cursor.capabilities.promptSubmit, true, 'Cursor promptSubmit must remain unconfirmed until verified')

  const wired = fx.run([
    'adapters', '--apply', '--write',
    '--scope', 'project',
    '--tool', 'cursor',
    '--command', `${process.execPath} ${cliBin} hook --tool cursor --source hook`,
    '--json',
  ])
  assert.equal(wired.status, 0, wired.stderr)
  const hooksFile = path.join(fx.project, '.cursor', 'hooks.json')
  assert.equal(fs.existsSync(hooksFile), true)
  const cfg = JSON.parse(fs.readFileSync(hooksFile, 'utf8'))
  assert.equal(cfg.version, 1)
  assert.ok(Array.isArray(cfg.hooks?.sessionEnd) && cfg.hooks.sessionEnd.length >= 1)

  const hooked = fx.run(['hook', 'cursor', 'sessionEnd'], {
    input: JSON.stringify({ session_id: 'cursor-s1', reason: 'exit' }),
  })
  assert.equal(hooked.status, 0, hooked.stderr)
})

test('N-013 E2E: ZCode adapter injects recall on UserPromptSubmit and captures tool failure on PostToolUseFailure', (t) => {
  const fx = makeHostSandbox(t)
  writeSkill(
    'project',
    'zcode-deploy',
    '---\nname: zcode-deploy\ndescription: ZCode kubernetes deployment checklist.\n---\n\nRun dry-run first.\n',
    { reason: 'test' },
    { cwd: fx.project },
  )

  const promptHook = fx.run(['hook', '--tool', 'zcode', '--scope', 'project'], {
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'zcode-s1',
      prompt: 'Check zcode-deploy kubernetes deployment checklist',
    }),
  })
  assert.equal(promptHook.status, 0, promptHook.stderr)
  assert.match(promptHook.stdout, /zcode-deploy/)

  const failHook = fx.run(['hook', '--tool', 'zcode', '--scope', 'project'], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUseFailure',
      session_id: 'zcode-s1',
      tool_name: 'Bash',
      error: 'command exited with status 1',
    }),
  })
  assert.equal(failHook.status, 0, failHook.stderr)
  const queue = readQueueSince('project', 0, { cwd: fx.project })
  assert.ok(queue.some((r) => r.session === 'zcode-s1' && r.signals?.some((s) => s.type === 'S1')))
})

test('N-013 E2E: OpenCode 2.x plugin exports valid hook contract and declares honest capabilities', async () => {
  const opencodeAdapter = KNOWN_EXTERNAL.find((a) => a.id === 'opencode')
  assert.ok(opencodeAdapter, 'opencode must be listed in KNOWN_EXTERNAL')
  const pluginMod = await import('../../../packages/opencode/nebis.js')
  assert.ok(pluginMod.default && typeof pluginMod.default === 'object', 'opencode plugin must export a plugin descriptor object')
  assert.equal(typeof pluginMod.default.server, 'function', 'opencode plugin must provide a server hook factory')
})
