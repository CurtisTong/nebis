// 可选真机验证。传入本机 ZCode 的 Resources 目录，仅使用临时配置和回环模型替身。
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const resources = process.argv[2]
if (!resources || !path.isAbsolute(resources)) throw new Error('Pass the installed ZCode Resources directory')
const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const host = path.join(resources, 'glm', 'zcode.cjs')
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-desktop-')))
const cwd = path.join(root, 'project')
const home = path.join(root, 'home')
const provider = path.join(root, 'provider.json')
fs.mkdirSync(cwd)
fs.mkdirSync(home)
const marker = `page-orders-${randomUUID()}`
let sawRecall = false
let requests = 0
const skillFile = path.join(cwd, '.nebis/skills/orders/SKILL.md')
let requestedRead = 0
let sawReadResult = false
const server = http.createServer(async (req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const input = JSON.parse(body)
  requests++
  if (JSON.stringify(input.messages).includes(marker)) sawRecall = true
  if (input.messages.some((message) => message.role === 'tool')) sawReadResult = true
  const read = input.tools?.find((tool) => tool.function?.name === 'Read')
  const call = read && requestedRead < 2
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: `probe-${requestedRead}`, type: 'function', function: {
    name: 'Read', arguments: JSON.stringify({ file_path: requestedRead === 0 ? skillFile : path.join(cwd, 'missing.txt') }),
  } }] } : { role: 'assistant', content: 'done' }
  if (call) requestedRead++
  const chunk = (data, reason) => ({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: input.model,
    choices: [{ index: 0, delta: data, finish_reason: reason }] })
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(`data: ${JSON.stringify(chunk(delta, null))}\n\n`)
  const usage = { ...chunk({}, null), choices: [], usage: { prompt_tokens: 100, completion_tokens: 4,
    total_tokens: 104, prompt_tokens_details: { cached_tokens: 80 } } }
  res.end(`data: ${JSON.stringify(chunk({}, call ? 'tool_calls' : 'stop'))}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
try {
  const base = `http://127.0.0.1:${server.address().port}`
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: root, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    TERM: 'dumb', NO_COLOR: '1', ZCODE_DATA_BASE_DIR: home, ZCODE_BASE_URL: base,
    ZCODE_MODEL_TELEMETRY_ENABLED: 'false', ZCODE_MODEL_RETRY_MAX_RETRIES: '0',
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: path.join(resources, 'config', 'provider', 'zcode-builtin.json'),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: provider,
  }
  const providerId = 'local-test'
  const modelId = 'fixture'
  fs.writeFileSync(provider, JSON.stringify({ schemaVersion: 1, config: {
    defaultModelSelection: { providerId, modelId },
    providerConfigRules: { providerRules: [{ providerId, enabled: true, providerName: 'Local test', config: {
      group: 'standard-personal', access: { type: 'api-key', apiKey: randomUUID() },
      api: { type: 'openai-chat-completions', baseUrl: `${base}/v1` }, personalModelIds: [modelId],
    } }] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
  } }))
  const options = { cwd, env, timeout: 30000, encoding: 'utf8' }
  const nebis = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], options))
  const zcode = async (...args) => (await promisify(execFile)(process.execPath, [host, ...args], options)).stdout
  console.log(`ZCode runtime ${(await zcode('--version')).trim()}`)
  const plan = nebis('setup', '--tool', 'zcode')
  assert.equal(plan.store.initialized, false)
  assert.equal(plan.wiring.status, 'missing')
  const hooks = ['adapters', '--tool', 'zcode', '--write']
  assert.equal(nebis('setup', '--tool', 'zcode', '--write').wiring.verified, true)
  const review = JSON.parse(await zcode('hooks', 'trust', 'review', '--workspace', cwd, '--json'))
  assert.deepEqual(review.items.map((item) => item.event).sort(), ['PostToolUse', 'PostToolUseFailure', 'Stop', 'UserPromptSubmit'])
  nebis(...hooks, '--uninstall', '--scope', 'project')
  assert.equal(nebis('setup', '--tool', 'zcode', '--scope', 'user', '--write').wiring.verified, true)
  assert.equal(nebis('setup', '--tool', 'zcode', '--scope', 'user').wiring.action, 'unchanged')
  fs.writeFileSync(path.join(cwd, '.nebis/memory.jsonl'), JSON.stringify({ id: 'm-orders', status: 'merged', claim: `订单导出 ${marker}` }) + '\n')
  fs.mkdirSync(path.dirname(skillFile), { recursive: true })
  fs.writeFileSync(skillFile, '---\nname: orders\ndescription: 订单导出\ntier: domain\n---\n分页读取。\n')
  const prompt = (...args) => zcode('--surface', 'desktop', '--mode', 'guarded', '--cwd', cwd, ...args)
  await prompt('--prompt', '订单导出')
  const queue = path.join(cwd, '.nebis/queue')
  const rows = () => fs.readdirSync(queue).filter((file) => file.endsWith('.jsonl')).flatMap((f) =>
    fs.readFileSync(path.join(queue, f), 'utf8').split('\n').filter(Boolean).map(JSON.parse))
  const first = rows()
  console.log({ sawRecall, requestedRead, sawReadResult, records: first.length })
  assert(sawRecall && requestedRead && sawReadResult)
  assert(first.some((row) => row.signals.some((s) => s.type === 'S1' && /^Read:failure#[a-f0-9]{16}$/.test(s.refs[0]))))
  assert(first.some((row) => row.signals.length === 0))
  const id = 'p-20261214-001'
  fs.writeFileSync(path.join(cwd, 'proposal.json'), JSON.stringify({
    id, scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'medium',
    claim: '本项目的订单示例文件可能不存在。', evidence: [{ session: first[0].session, step: 1, signal: 'S1' }],
  }))
  nebis('propose', '--file', 'proposal.json')
  nebis('proposal', 'accept', id)
  await prompt('--resume', first[0].session, '--prompt', '错了，订单导出应该分页')
  const records = rows()
  assert(records.some((row) => row.signals.some((s) => s.type === 'S2' && s.categories.explicit === 1)))
  assert(!JSON.stringify(records).includes('订单导出'))
  assert.equal(nebis('status').counter.n, 1)
  requestedRead = 0
  await prompt('--prompt', '再检查一次订单导出')
  const recurrence = nebis('recurrence', id)
  assert.equal(recurrence.status, 'observed', JSON.stringify(recurrence))
  assert.equal(recurrence.after.matchedSessions, 1)
  console.log('recurrence', recurrence.status, recurrence.after)
  const health = nebis('health').skills.find((skill) => skill.name === 'orders')
  assert.equal(health.sessions, 2)
  assert.equal(health.failedSessions, 2)
  assert.equal(health.correctedSessions, 1)
  assert.equal(health.priority, 'review')
  const effects = nebis('effects').items.find((item) => item.knowledgeId.startsWith('skill:orders@'))
  assert.equal(effects.sessions, 2)
  assert.equal(effects.readSessions, 2)
  assert.equal(effects.postReadFlaggedSessions, 2)
  assert.equal(nebis('insights').health[0].flaggedSessions, 2)
  const draft = nebis('improve', 'orders').suggestions[0]
  assert.equal(draft.sessions, 2)
  assert.equal(draft.fingerprint, recurrence.fingerprints[0].hash)
  assert.equal(nebis('insights').improvements[0].version, draft.version)
  const gaps = nebis('gaps')
  assert.equal(gaps.total, 1)
  assert.equal(gaps.groups[0].hash, recurrence.fingerprints[0].hash)
  assert.equal(gaps.groups[0].next, 'recurrence')
  console.log('health', health.priority, 'sessions', health.sessions, 'gaps', gaps.total)
  const db = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
  const sync = ['sync', '--tool', 'zcode', '--db', db]
  const preview = nebis(...sync)
  assert.equal(preview.sessions, 2)
  assert.equal(preview.requests, requests)
  assert.equal(nebis('sync', '--tool', 'zcode').requests, 0)
  assert.equal(nebis(...sync, '--write').inserted, requests)
  assert.equal(nebis(...sync, '--write').unchanged, requests)
  fs.writeFileSync(path.join(cwd, '.nebis/prices.json'), JSON.stringify({ basis: 'scenario', prices: [{
    provider: providerId, model: modelId, currency: 'USD', effectiveFrom: '2020-01-01', input: 1, cacheRead: 0.1, cacheWrite: 1, output: 5,
  }] }))
  const daily = nebis('daily')
  assert.equal(daily.tasks.tasks, 2)
  assert.equal(daily.tasks.averageTurns, 1.5)
  assert.equal(daily.tasks.acceptance.known, 0)
  assert.equal(daily.tasks.reportedTokens, 104 * requests)
  assert.equal(daily.cost.coverage.priced, requests)
  assert.equal(daily.cost.subtotals[0].amount, 48 * requests / 1000000)
  assert.equal(daily.efficiency.score, null)
  const activity = nebis('setup', '--tool', 'zcode', '--scope', 'project').activity
  assert.equal(activity.events.UserPromptSubmit.count, 3)
  assert.equal(activity.events.Stop.count, 3)
  console.log('ZCode usage', requests, daily.tasks.reportedTokens, daily.cost.subtotals)
  const captured = rows()
  nebis(...hooks, '--uninstall', '--scope', 'user')
  await prompt('--prompt', '新的任务')
  assert.deepEqual(rows(), captured)
  console.log('ZCode desktop hook lifecycle ok')
} finally {
  server.close()
  server.closeAllConnections()
  fs.rmSync(root, { recursive: true, force: true })
}
