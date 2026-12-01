#!/usr/bin/env node
/**
 * Adapter summariser + event-forwarding tests. No network and no model: the
 * pure logic is covered first, then a fake kernel command captures the record
 * that the DSH/opencode event handlers actually spawn.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, looksLikeCorrection as dshCorrection, summarizeTurn } from '../../dsh/index.js'
import nebisPlugin, { isToolFailure, looksLikeCorrection as opencodeCorrection, summarize } from '../../opencode/nebis.js'

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ok    ${name}\n`)
  } catch (err) {
    failed += 1
    process.stdout.write(`  FAIL  ${name}\n        ${String(err.message).split('\n')[0]}\n`)
  }
}

function captureCommand() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-plugin-'))
  const script = path.join(dir, 'capture.sh')
  const capture = path.join(dir, 'record.json')
  fs.writeFileSync(script, `#!/bin/sh\ncat > ${JSON.stringify(capture)}\n`, { mode: 0o755 })
  return { dir, script, capture }
}

process.stdout.write('\nnebis adapter summarisers\n\n')

check('both adapters ignore polite "no"', () => {
  for (const looksLike of [dshCorrection, opencodeCorrection]) {
    if (looksLike('no problem, looks good')) throw new Error('no problem counted')
    if (looksLike('I have no idea')) throw new Error('no idea counted')
    if (!looksLike('不对，重做')) throw new Error('real correction missed')
    if (!looksLike('No, use the other file instead')) throw new Error('English correction missed')
  }
})

check('a clean DSH turn produces no signals', () => {
  const record = summarizeTurn({
    sessionId: 'dsh-clean',
    steps: [
      { type: 'tool/result', exitCode: 0 },
      { type: 'user/message', text: 'thanks, looks good' },
    ],
  })
  if (record.signals.length !== 0) throw new Error(`signals=${record.signals.length}`)
  if (record.outcome !== 'success') throw new Error(`outcome=${record.outcome}`)
})

check('a DSH tool error and correction produce S1/S2', () => {
  const record = summarizeTurn({
    sessionId: 'dsh-bad',
    steps: [
      { type: 'tool/result', error: '1 failing' },
      { type: 'user/message', text: '不对，重做' },
    ],
  })
  const s1 = record.signals.find((signal) => signal.type === 'S1')
  const s2 = record.signals.find((signal) => signal.type === 'S2')
  if (!s1 || !s2) throw new Error(`signals=${JSON.stringify(record.signals)}`)
  if (record.outcome !== 'partial') throw new Error(`outcome=${record.outcome}`)
})

check('a clean opencode session produces no signals', () => {
  const record = summarize([{ role: 'assistant', parts: [{ type: 'text', text: 'done' }] }], 'oc-clean')
  if (record.signals.length !== 0) throw new Error(`signals=${record.signals.length}`)
})

check('an opencode tool error and correction produce S1/S2', () => {
  const record = summarize(
    [
      { role: 'assistant', parts: [{ type: 'tool', state: { status: 'error' } }] },
      { role: 'user', parts: [{ type: 'text', text: '不是这样' }] },
    ],
    'oc-bad',
  )
  const types = record.signals.map((signal) => signal.type).sort()
  if (types.join(',') !== 'S1,S2') throw new Error(`signals=${types.join(',')}`)
  if (record.outcome !== 'partial') throw new Error(`outcome=${record.outcome}`)
})

check('opencode sums the token usage it can actually see', () => {
  const record = summarize(
    [
      { info: { role: 'assistant', tokens: { input: 120, output: 30, reasoning: 5, cache: { read: 0, write: 0 } } }, parts: [] },
      { info: { role: 'user' }, parts: [] },
      { info: { role: 'assistant', tokens: { input: 80, output: 20, reasoning: 0, cache: { read: 10, write: 0 } } }, parts: [] },
    ],
    'ses-tokens',
  )
  if (record.tokens.in !== 200) throw new Error(`tokens.in=${record.tokens.in}, expected 200`)
  if (record.tokens.out !== 50) throw new Error(`tokens.out=${record.tokens.out}, expected 50`)
  const empty = summarize([], 'ses-none')
  if (empty.tokens.in !== 0 || empty.tokens.out !== 0) throw new Error('missing usage is not zero')
})

check('opencode counts a non-zero exit, not just status=error', () => {
  // Real opencode 1.19.6: a failing bash call is status "completed" with
  // metadata.exit; only a thrown/denied tool is "error".
  if (!isToolFailure({ status: 'completed', metadata: { exit: 7 } })) throw new Error('exit 7 missed')
  if (isToolFailure({ status: 'completed', metadata: { exit: 0 } })) throw new Error('exit 0 counted')
  if (!isToolFailure({ status: 'error' })) throw new Error('error status missed')
  if (isToolFailure({ status: 'pending' })) throw new Error('pending counted')
  if (isToolFailure(undefined)) throw new Error('missing state counted')

  const record = summarize(
    [
      {
        info: { role: 'assistant' },
        parts: [{ type: 'tool', tool: 'bash', state: { status: 'completed', metadata: { exit: 7 } } }],
      },
      { info: { role: 'user' }, parts: [{ type: 'text', text: '不对，重做' }] },
    ],
    'ses-real-shape',
  )
  const types = record.signals.map((signal) => signal.type).sort()
  if (types.join(',') !== 'S1,S2') throw new Error(`signals=${types.join(',')}`)
  if (record.outcome !== 'partial') throw new Error(`outcome=${record.outcome}`)
})

await checkAsync('opencode reads the { data } wrapper from session.messages', async () => {
  const { dir, script, capture } = captureCommand()
  const previous = process.env.NEBIS_CMD
  process.env.NEBIS_CMD = script
  const calls = []
  try {
    const plugin = await nebisPlugin({
      project: {},
      client: {
        session: {
          messages: async (input) => {
            calls.push(input)
            return {
              data: [
                {
                  info: { role: 'assistant' },
                  parts: [{ type: 'tool', tool: 'bash', state: { status: 'completed', metadata: { exit: 1 } } }],
                },
              ],
            }
          },
        },
      },
    })
    await plugin.event({ event: { type: 'session.idle', properties: { sessionID: 'ses-wrapper' } } })
    if (calls[0]?.path?.id !== 'ses-wrapper') throw new Error(`messages called with ${JSON.stringify(calls[0])}`)
    const record = JSON.parse(fs.readFileSync(capture, 'utf8'))
    if (record.tool !== 'opencode') throw new Error(`tool=${record.tool}`)
    if (!record.signals.some((signal) => signal.type === 'S1')) throw new Error('S1 missing from wrapped record')
  } finally {
    if (previous === undefined) delete process.env.NEBIS_CMD
    else process.env.NEBIS_CMD = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('DSH apply forwards a turn to the kernel command', async () => {
  const { dir, script, capture } = captureCommand()
  try {
    const ctx = {
      handlers: {},
      on(event, handler) {
        this.handlers[event] = handler
      },
    }
    apply(ctx, { command: script, alwaysRecord: true, tool: 'deepseek-harness' })
    const handler = ctx.handlers['agent/turn-stopping']
    if (!handler) throw new Error('DSH did not register agent/turn-stopping')
    await handler({ sessionId: 'dsh-e2e', steps: [{ type: 'tool/result', exitCode: 1 }] })
    const record = JSON.parse(fs.readFileSync(capture, 'utf8'))
    if (record.tool !== 'deepseek-harness') throw new Error(`tool=${record.tool}`)
    if (!record.signals.some((signal) => signal.type === 'S1')) throw new Error('S1 missing from forwarded record')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('opencode plugin forwards session.idle to the kernel command', async () => {
  const { dir, script, capture } = captureCommand()
  const previous = process.env.NEBIS_CMD
  process.env.NEBIS_CMD = script
  try {
    const plugin = await nebisPlugin({
      project: {},
      client: {
        session: {
          messages: async () => [
            { role: 'user', parts: [{ type: 'text', text: '不对，重做' }] },
          ],
        },
      },
    })
    await plugin.event({ event: { type: 'session.idle', properties: { sessionID: 'oc-e2e' } } })
    const record = JSON.parse(fs.readFileSync(capture, 'utf8'))
    if (record.tool !== 'opencode') throw new Error(`tool=${record.tool}`)
    if (!record.signals.some((signal) => signal.type === 'S2')) throw new Error('S2 missing from forwarded record')
  } finally {
    if (previous === undefined) delete process.env.NEBIS_CMD
    else process.env.NEBIS_CMD = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
