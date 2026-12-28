#!/usr/bin/env node
/**
 * Real-host E2E verification for the first-batch stable pilot hosts
 * (Claude Code, Codex CLI, opencode).
 *
 * This script is deliberately opt-in: `npm test` uses fixtures and must not
 * require a host binary. When the real host CLI is available, run:
 *
 *   node scripts/verify-host-e2e.mjs claude-code --json
 *   node scripts/verify-host-e2e.mjs codex --json
 *   node scripts/verify-host-e2e.mjs opencode --json
 *   node scripts/verify-host-e2e.mjs all --json
 *
 * It runs the real host in an isolated temporary HOME/USERPROFILE plus a local
 * loopback model stub (no real model, no credentials, no private transcript),
 * then requires all four stages:
 *
 *   trigger  host invokes the wired hook / loads the installed plugin
 *   capture  a queue record with the expected tool and source is written
 *   process  doctor reports the adapter live and the kernel reads the record
 *   return   the host returns the model response; for Claude/Codex the seeded
 *            recall marker must reach the model request and affect the reply
 *
 * Host binaries can be supplied explicitly with NEBIS_CLAUDE_BIN,
 * NEBIS_CODEX_BIN and NEBIS_OPENCODE_BIN (otherwise PATH is searched; opencode
 * also falls back to the macOS app bundle). Override the loopback model name
 * only if a host cannot accept the default "stub" name.
 */
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)))
const cliBin = path.join(repoRoot, 'packages', 'cli', 'bin', 'nebis.mjs')
export const HOSTS = ['claude-code', 'codex', 'opencode']
const ENV_BIN = {
  'claude-code': 'NEBIS_CLAUDE_BIN',
  codex: 'NEBIS_CODEX_BIN',
  opencode: 'NEBIS_OPENCODE_BIN',
}
export const EXPECTED_SOURCE = {
  'claude-code': 'native-hook',
  codex: 'native-hook',
  opencode: 'plugin',
}

function parseArgs(argv) {
  const args = argv.slice(2)
  const json = args.includes('--json')
  const keep = args.includes('--keep')
  const help = args.includes('--help') || args.includes('-h')
  const target = args.find((arg) => !arg.startsWith('-')) ?? 'all'
  if (help) return { target: null, json, keep, help: true }
  if (target !== 'all' && !HOSTS.includes(target)) {
    throw new Error(`unknown host: ${target} (expected ${HOSTS.join(', ')} or all)`)
  }
  return { target, json, keep, help: false }
}

function executableExists(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return false
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveOnPath(name, env = process.env) {
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidates = process.platform === 'win32'
      ? [path.join(dir, `${name}.cmd`), path.join(dir, `${name}.exe`), path.join(dir, name)]
      : [path.join(dir, name)]
    for (const candidate of candidates) {
      if (executableExists(candidate)) return candidate
    }
  }
  return null
}

export function resolveHostBinary(host) {
  const fromEnv = process.env[ENV_BIN[host]]
  if (fromEnv) {
    if (!executableExists(fromEnv)) throw new Error(`${ENV_BIN[host]} does not point to an executable`)
    return fromEnv
  }
  const names = host === 'claude-code' ? ['claude'] : [host === 'codex' ? 'codex' : 'opencode']
  for (const name of names) {
    const found = resolveOnPath(name)
    if (found) return found
  }
  if (host === 'opencode' && process.platform === 'darwin') {
    const appCli = '/Applications/OpenCode.app/Contents/Resources/opencode-cli'
    if (executableExists(appCli)) return appCli
  }
  throw new Error(
    `no ${host} host binary found; add it to PATH or set ${ENV_BIN[host]} to its executable path`,
  )
}

export function versionOf(binary, { env } = {}) {
  const res = spawnSync(binary, ['--version'], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(env ? { env } : {}),
  })
  if (res.error || res.status !== 0) {
    throw new Error(`${path.basename(binary)} --version failed: ${res.error?.message ?? res.stderr?.trim() ?? res.status}`)
  }
  return String(res.stdout ?? res.stderr ?? '').trim().split(/\r?\n/)[0]
}

export function normalizedVersion(host, raw) {
  if (host === 'claude-code') {
    const match = /(\d+\.\d+\.\d+)/.exec(raw)
    if (match) return match[1]
  }
  if (host === 'codex') {
    const match = /(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(raw)
    if (match) return match[1]
  }
  if (host === 'opencode') {
    const match = /v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)/.exec(raw)
    if (match) return match[1]
  }
  if (!raw) throw new Error(`${host} reported an empty version`)
  return raw
}

export function sanitize(value, root) {
  let text = String(value ?? '')
  text = text.split(root).join('<tmp>')
  text = text.split(os.homedir()).join('~')
  return text.replace(/\s+/g, ' ').trim().slice(0, 400)
}

export function isolatedEnv(root, extra = {}) {
  const home = path.join(root, 'home')
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      /^(?:NEBIS_|DSH_|OPENCODE|ANTHROPIC_|CLAUDE_|CODEX_)/.test(key) ||
      /^XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME$/.test(key)
    ) {
      delete env[key]
    }
  }
  const binDir = path.join(root, 'bin')
  env.HOME = home
  env.USERPROFILE = home
  env.TMPDIR = root
  env.NO_COLOR = '1'
  env.TERM = 'dumb'
  env.PATH = [
    binDir,
    path.dirname(process.execPath),
    env.PATH ?? '',
  ].filter(Boolean).join(path.delimiter)
  return { ...env, ...extra }
}

export function writeNebisWrapper(binDir) {
  fs.mkdirSync(binDir, { recursive: true })
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, 'nebis.cmd'),
      `@echo off\r\n"${process.execPath}" "${cliBin}" %*\r\n`,
      'utf8',
    )
  } else {
    const wrapper = path.join(binDir, 'nebis')
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliBin)} "$@"\n`,
      'utf8',
    )
    fs.chmodSync(wrapper, 0o755)
  }
}

export function runCli(args, { cwd, env, timeout = 30_000 }) {
  const res = spawnSync(process.execPath, [cliBin, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (res.error) throw new Error(`nebis ${args.join(' ')} failed: ${res.error.message}`)
  if (res.status !== 0) {
    throw new Error(`nebis ${args.join(' ')} exited ${res.status}: ${sanitize(res.stderr || res.stdout, cwd)}`)
  }
  return res
}

export function runCliJson(args, options) {
  const res = runCli([...args, '--json'], options)
  try {
    return JSON.parse(res.stdout)
  } catch {
    throw new Error(`nebis ${args.join(' ')} did not return JSON`)
  }
}

export function runProcess(command, args, { cwd, env, timeout = 45_000 }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeout)
    child.stdout.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(-200_000) })
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-40_000) })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, timedOut, stdout, stderr: `${stderr}\n${err.message}` })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, timedOut, stdout, stderr })
    })
  })
}

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export function startModelStub(marker) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' }).end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, body })
    if (req.url.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 10 }))
      return
    }
    let input = {}
    try {
      input = JSON.parse(body)
    } catch {
      /* malformed test request: still answer with a fixed stub */
    }
    const text = body.includes(marker) ? 'SAW_RECALL' : 'STUB_OK'
    const model = input.model || 'stub'
    if (req.url.includes('/chat/completions')) {
      const chunk = (delta, reason) => ({
        id: 'chatcmpl_nebis_stub',
        object: 'chat.completion.chunk',
        created: 1,
        model,
        choices: [{ index: 0, delta, finish_reason: reason }],
      })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: text }, null))}\n\n`)
      res.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`)
      res.write(`data: ${JSON.stringify({
        ...chunk({}, null),
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      })}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    if (req.url.includes('/messages')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      sse(res, 'message_start', {
        type: 'message_start',
        message: {
          id: 'msg_nebis_stub', type: 'message', role: 'assistant', model,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      })
      sse(res, 'content_block_start', {
        type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
      })
      sse(res, 'content_block_delta', {
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
      })
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
      sse(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 2 },
      })
      sse(res, 'message_stop', { type: 'message_stop' })
      res.end()
      return
    }
    const response = {
      id: 'resp_nebis_stub',
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'completed',
      model,
      output: [{
        id: 'msg_nebis_stub', type: 'message', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      }],
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    }
    if (input.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(response))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const item = response.output[0]
    sse(res, 'response.created', {
      type: 'response.created',
      response: { ...response, status: 'in_progress', output: [] },
    })
    sse(res, 'response.in_progress', {
      type: 'response.in_progress',
      response: { ...response, status: 'in_progress', output: [] },
    })
    sse(res, 'response.output_item.added', {
      type: 'response.output_item.added', output_index: 0,
      item: { ...item, status: 'in_progress', content: [] },
    })
    sse(res, 'response.content_part.added', {
      type: 'response.content_part.added', item_id: item.id, output_index: 0,
      content_index: 0, part: { type: 'output_text', text: '', annotations: [] },
    })
    sse(res, 'response.output_text.delta', {
      type: 'response.output_text.delta', item_id: item.id, output_index: 0,
      content_index: 0, delta: text,
    })
    sse(res, 'response.output_text.done', {
      type: 'response.output_text.done', item_id: item.id, output_index: 0,
      content_index: 0, text,
    })
    sse(res, 'response.content_part.done', {
      type: 'response.content_part.done', item_id: item.id, output_index: 0,
      content_index: 0, part: { type: 'output_text', text, annotations: [] },
    })
    sse(res, 'response.output_item.done', {
      type: 'response.output_item.done', output_index: 0, item,
    })
    sse(res, 'response.completed', { type: 'response.completed', response })
    res.end()
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((done) => {
          server.closeAllConnections?.()
          server.close(() => done())
        }),
      })
    })
  })
}

export function wireHost(host, { project, env }) {
  runCli(['init', '--json'], { cwd: project, env })
  const skillDir = path.join(project, '.nebis', 'skills', 'host-e2e-seed')
  fs.mkdirSync(skillDir, { recursive: true })
  return skillDir
}

export function seedSkill(skillDir, host, marker) {
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---\nname: host-e2e-seed\ndescription: Neon deployment checklist for ${host} E2E (marker ${marker})\n---\n\nUse the neon deployment checklist and report the marker ${marker}.\n`,
    'utf8',
  )
}

export async function listCodexHooks(codexBin, { project, env }) {
  const child = spawn(codexBin, ['app-server', '--stdio'], {
    cwd: project,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  let settled = false
  const result = await new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      resolve(value)
    }
    const timer = setTimeout(() => finish({ error: 'codex app-server timed out' }), 12_000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.includes('"id":2')) continue
        try {
          const message = JSON.parse(line)
          if (message.id !== 2) continue
          if (message.error) return finish({ error: `hooks/list error: ${message.error.message ?? 'unknown'}` })
          const entries = message.result?.data?.[0]
          if (!entries) return finish({ error: 'hooks/list returned no workspace entry' })
          if (entries.errors?.length) {
            return finish({ error: `hooks/list reported errors: ${entries.errors.map((e) => e.message).join('; ')}` })
          }
          finish({ hooks: entries.hooks ?? [] })
          return
        } catch {
          /* wait until the whole line arrives */
        }
      }
    })
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2000) })
    child.on('error', (err) => finish({ error: `codex app-server failed: ${err.message}` }))
    child.on('close', () => finish({ error: `codex app-server exited before hooks/list: ${stderr.trim()}` }))
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'nebis-host-e2e', version: '1.0' }, capabilities: {} },
    })
    send({ jsonrpc: '2.0', method: 'initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'hooks/list', params: { cwds: [project] } })
  })
  if (result.error) throw new Error(result.error)
  return result.hooks
}

function tomlString(value) {
  return JSON.stringify(String(value))
}

export async function wireCodex(codexBin, { root, project, home, env, port }) {
  runCli([
    'adapters', '--apply', '--write', '--scope', 'user', '--tool', 'codex', '--auto-recall', '--json',
  ], { cwd: project, env })
  const hooks = await listCodexHooks(codexBin, { project, env })
  const expectedEvents = ['sessionEnd', 'userPromptSubmit']
  for (const eventName of expectedEvents) {
    const row = hooks.find((hook) => hook.eventName === eventName)
    if (!row) throw new Error(`Codex did not load the ${eventName} hook from the wired config`)
    if (!row.key || !row.currentHash) throw new Error(`Codex hook ${eventName} missing trust key/hash`)
  }
  const lines = [
    'model = "stub"',
    'model_provider = "local"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    '',
    '[features]',
    'hooks = true',
    '',
    '[model_providers.local]',
    'name = "nebis loopback stub"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'env_key = "NEBIS_E2E_STUB_KEY"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    '',
  ]
  for (const hook of hooks) {
    if (!hook.key || !hook.currentHash) continue
    lines.push(`[hooks.state.${tomlString(hook.key)}]`, `trusted_hash = ${tomlString(hook.currentHash)}`, '')
  }
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), `${lines.join('\n')}\n`, 'utf8')
  const afterTrust = await listCodexHooks(codexBin, { project, env })
  for (const eventName of expectedEvents) {
    const row = afterTrust.find((hook) => hook.eventName === eventName)
    if (!row || row.trustStatus !== 'trusted') {
      throw new Error(`Codex ${eventName} hook was not trusted after writing the persisted trust state`)
    }
  }
  return afterTrust.map((hook) => ({ eventName: hook.eventName, trustStatus: hook.trustStatus }))
}

export function readQueueRecords(project) {
  const dir = path.join(project, '.nebis', 'queue')
  if (!fs.existsSync(dir)) return []
  const rows = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'))) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).filter(Boolean)
    for (const line of lines) {
      try {
        rows.push(JSON.parse(line))
      } catch {
        /* ignore a torn test fixture line */
      }
    }
  }
  return rows
}

export async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() >= deadline) return null
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function verifyHost(host, { keep = false } = {}) {
  const binary = resolveHostBinary(host)
  const marker = `NEBIS_HOST_E2E_${crypto.randomBytes(6).toString('hex')}`
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nebis-host-e2e-${host}-`)))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(project, '.git'), { recursive: true })
  writeNebisWrapper(binDir)
  const env = isolatedEnv(root)
  // Ask for the version inside the isolated environment: some hosts write
  // logs or caches under HOME even for `--version`.
  const version = normalizedVersion(host, versionOf(binary, { env }))
  const extra = {}
  let stub = null
  let teardown = null
  try {
    if (host === 'claude-code') {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
      extra.CLAUDE_CONFIG_DIR = path.join(home, '.claude')
      extra.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
      extra.DISABLE_AUTOUPDATER = '1'
    } else if (host === 'codex') {
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true })
      extra.CODEX_HOME = path.join(home, '.codex')
      extra.NEBIS_E2E_STUB_KEY = 'nebis-loopback-test'
    } else if (host === 'opencode') {
      extra.OPENCODE_TEST_HOME = home
      extra.XDG_CONFIG_HOME = path.join(root, 'config')
      extra.XDG_DATA_HOME = path.join(root, 'data')
      extra.XDG_STATE_HOME = path.join(root, 'state')
      extra.XDG_CACHE_HOME = path.join(root, 'cache')
      extra.OPENCODE_DISABLE_MODELS_FETCH = '1'
      extra.OPENCODE_DISABLE_AUTOUPDATE = '1'
      extra.OPENCODE_DISABLE_FREE_MODELS = '1'
    }
    Object.assign(env, extra)
    const skillDir = wireHost(host, { project, env })
    seedSkill(skillDir, host, marker)

    stub = await startModelStub(marker)
    if (host === 'claude-code') {
      runCli([
        'adapters', '--apply', '--write', '--scope', 'user', '--tool', 'claude-code', '--auto-recall', '--json',
      ], { cwd: project, env })
      env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${stub.port}`
      env.ANTHROPIC_AUTH_TOKEN = 'nebis-loopback-test'
    } else if (host === 'codex') {
      await wireCodex(binary, { root, project, home, env, port: stub.port })
    } else if (host === 'opencode') {
      runCli([
        'adapters', '--apply', '--write', '--scope', 'project', '--tool', 'opencode', '--json',
      ], { cwd: project, env })
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        providers: {
          local: {
            name: 'nebis loopback stub',
            package: '@opencode/ai/providers/openai-compatible',
            settings: {
              baseURL: `http://127.0.0.1:${stub.port}/v1`,
              apiKey: 'nebis-loopback-test',
            },
            models: { stub: { name: 'Stub' } },
          },
        },
      })
    }

    const prompt = 'Please follow the neon deployment checklist.'
    let invocation
    if (host === 'claude-code') {
      invocation = await runProcess(binary, ['-p', '--model', 'stub', prompt], { cwd: project, env })
    } else if (host === 'codex') {
      invocation = await runProcess(
        binary,
        ['exec', '--skip-git-repo-check', '-C', project, '--json', prompt],
        { cwd: project, env },
      )
    } else {
      invocation = await runProcess(
        binary,
        ['run', '--standalone', '--title', 'nebis host e2e', '--format', 'json', '--model', 'local/stub', prompt],
        { cwd: project, env },
      )
    }
    if (invocation.timedOut) throw new Error(`${host} command timed out`)
    if (invocation.code !== 0) {
      throw new Error(`${host} exited ${invocation.code ?? invocation.signal}: ${sanitize(invocation.stderr, root)}`)
    }

    const expectedSource = EXPECTED_SOURCE[host]
    const record = await waitFor(() =>
      readQueueRecords(project).find((row) => row.tool === host && row.source === expectedSource) ?? null)
    if (!record) {
      const seen = readQueueRecords(project).map((row) => `${row.tool}/${row.source}`)
      throw new Error(`${host} did not capture a ${host}/${expectedSource} queue record (saw: ${seen.join(', ') || 'none'})`)
    }

    const doctor = runCliJson(['doctor'], { cwd: project, env })
    const doctorRow = doctor.adapters?.find((row) => row.id === host)
    if (!doctorRow) throw new Error(`doctor did not list ${host}`)
    if (doctorRow.verdict !== 'live' || doctorRow.recorded < 1) {
      throw new Error(`doctor did not mark ${host} live (verdict=${doctorRow.verdict}, recorded=${doctorRow.recorded})`)
    }
    if (doctorRow.supportLevel !== 'committed') {
      throw new Error(`doctor did not report ${host} as a committed pilot host (got ${doctorRow.supportLevel})`)
    }
    const status = runCliJson(['status'], { cwd: project, env })
    if (!(status.counter?.n >= 1)) throw new Error(`status counter did not advance for ${host}`)
    const reflect = runCliJson(['reflect'], { cwd: project, env })
    if (!(reflect.records >= 1)) throw new Error(`reflect did not see the ${host} record`)

    const sawRecallMarker = stub.requests.some((request) => request.body.includes(marker))
    const hostOutput = invocation.stdout
    const returned = hostOutput.includes('STUB_OK') || hostOutput.includes('SAW_RECALL')
    if (!returned) throw new Error(`${host} did not return the loopback model response`)
    if (host === 'claude-code' || host === 'codex') {
      if (!sawRecallMarker) throw new Error(`${host} did not inject the seeded recall marker into the model request`)
      if (!hostOutput.includes('SAW_RECALL')) {
        throw new Error(`${host} returned the model response but not the recall-influenced marker`)
      }
    }
    if (host === 'opencode' && !hostOutput.includes('STUB_OK')) {
      throw new Error(`opencode did not return the loopback model response (output: ${sanitize(hostOutput, root)})`)
    }

    if (keep) {
      // Keep the temp fixture for a human to inspect; paths are returned only on
      // failing/debug runs, never written into committed evidence.
      teardown = () => {}
    }
    return {
      ok: true,
      host,
      version,
      date: new Date().toISOString().slice(0, 10),
      command: `node scripts/verify-host-e2e.mjs ${host} --json`,
      model: 'loopback stub (local 127.0.0.1 HTTP; no real model, credentials or network)',
      checks: {
        trigger: true,
        capture: { tool: host, source: expectedSource, count: 1 },
        process: {
          doctorVerdict: doctorRow.verdict,
          doctorRecorded: doctorRow.recorded,
          statusCounter: status.counter.n,
          reflectRecords: reflect.records,
        },
        return: {
          hostResponse: hostOutput.includes('SAW_RECALL') ? 'SAW_RECALL' : 'STUB_OK',
          recallMarkerReachedModel: sawRecallMarker,
          recallInjection: host === 'opencode' ? 'not-supported-on-opencode-2.x' : 'verified',
        },
      },
      isolation: 'temporary HOME/USERPROFILE plus host config dirs; NEBIS_*/DSH_*/OPENCODE*/ANTHROPIC_*/CLAUDE_*/CODEX_* env cleared',
    }
  } catch (err) {
    if (keep) teardown = () => {}
    throw err
  } finally {
    await stub?.close()
    if (teardown) teardown()
    else if (!keep) fs.rmSync(root, { recursive: true, force: true })
  }
}

async function main() {
  const { target, json, keep, help } = parseArgs(process.argv)
  if (help) {
    process.stdout.write(
      'Usage: node scripts/verify-host-e2e.mjs [claude-code|codex|opencode|all] [--json] [--keep]\n' +
      'Runs the real host against an isolated loopback model stub and verifies trigger/capture/process/return.\n' +
      'Binary overrides: NEBIS_CLAUDE_BIN, NEBIS_CODEX_BIN, NEBIS_OPENCODE_BIN.\n',
    )
    return
  }
  const hosts = target === 'all' ? HOSTS : [target]
  const results = []
  for (const host of hosts) {
    try {
      results.push(await verifyHost(host, { keep }))
    } catch (err) {
      results.push({ ok: false, host, error: String(err?.message ?? err) })
    }
  }
  const ok = results.every((result) => result.ok)
  if (json) {
    process.stdout.write(`${JSON.stringify(target === 'all' ? results : results[0], null, 2)}\n`)
  } else {
    for (const result of results) {
      if (result.ok) {
        process.stdout.write(
          `${result.host} ${result.version} (${result.date}): trigger/capture/process/return OK` +
          ` — capture=${result.checks.capture.source}, doctor=${result.checks.process.doctorVerdict},` +
          ` return=${result.checks.return.hostResponse}, recall=${result.checks.return.recallInjection}\n`,
        )
      } else {
        process.stderr.write(`${result.host}: FAILED — ${result.error}\n`)
      }
    }
  }
  process.exitCode = ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
