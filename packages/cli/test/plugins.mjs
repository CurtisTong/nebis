#!/usr/bin/env node
/**
 * Adapter summariser + event-forwarding tests. No network and no model: the
 * pure logic is covered first, then a fake kernel command captures the record
 * that the DSH/opencode event handlers actually spawn.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, correctionCategory as dshCategory, looksLikeCorrection as dshCorrection, summarizeTurn } from '../../dsh/index.js'
import nebisPlugin from '../../opencode/nebis.js'

// The plugin exports exactly one function — opencode calls every function export
// as a plugin, so exporting the detectors too stops opencode from starting at
// all. They hang off the default export instead.
const { correctionCategory: opencodeCategory, isToolFailure, looksLikeCorrection: opencodeCorrection, summarize } =
  nebisPlugin.detectors
import { correctionCategory as kernelCategory, looksLikeCorrection as kernelCorrection } from '../src/hook.mjs'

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
  const argv = path.join(dir, 'argv.txt')
  // Both the payload and the arguments: the kernel trusts the stdin shape, but
  // `--source plugin` is what tells it an adapter, not an agent, asserted this.
  fs.writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argv)}\ncat > ${JSON.stringify(capture)}\n`, { mode: 0o755 })
  return { dir, script, capture, argv }
}

/** Poll until `read()` returns a truthy value, or fail after two seconds. */
async function waitFor(read) {
  const deadline = Date.now() + 2000
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() > deadline) throw new Error('the adapter never forwarded a record')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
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
  // Shapes measured on DSH 0.2.2-rc.5: session events carry `data`, a tool
  // result's failure is `data.error`, and a user message is content blocks.
  const record = summarizeTurn({
    sessionId: 'dsh-clean',
    events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/result', data: { message: { toolCallId: 'c1' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'thanks, looks good' }] } },
      { type: 'turn/end', data: { turn: 1 } },
    ],
  })
  if (record.signals.length !== 0) throw new Error(`signals=${record.signals.length}`)
  if (record.outcome !== 'success') throw new Error(`outcome=${record.outcome}`)
  if (record.session !== 'dsh-clean') throw new Error(`session=${record.session}`)
})

check('a DSH tool error and correction produce S1/S2', () => {
  const record = summarizeTurn({
    sessionId: 'dsh-bad',
    events: [
      { type: 'tool/result', data: { message: { toolCallId: 'c1' }, error: { name: 'BashError', code: 'ENOENT' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '不对，重做' }] } },
      { type: 'turn/end', data: { turn: 1 } },
    ],
  })
  const s1 = record.signals.find((signal) => signal.type === 'S1')
  const s2 = record.signals.find((signal) => signal.type === 'S2')
  if (!s1 || !s2) throw new Error(`signals=${JSON.stringify(record.signals)}`)
  if (record.outcome !== 'partial') throw new Error(`outcome=${record.outcome}`)
})

check('both adapters name what failed, not just that something did', () => {
  // `refs` is what a reflection reads to say "the Bash tool kept failing with
  // ENOENT" instead of "there were three tool errors". `hook.mjs` has always
  // filled it; both plugins shipped without it, so every S1 from DSH or opencode
  // arrived as `refs: []` and no proposal could name the failure it was built
  // on. A count with no reference is a number the reader cannot act on.
  const dsh = summarizeTurn({
    sessionId: 'dsh-refs',
    events: [
      { type: 'tool/result', data: { message: { toolCallId: 'c1' }, error: { name: 'BashError', code: 'ENOENT' } } },
      { type: 'tool/result', data: { message: { toolCallId: 'c2' }, error: { name: 'ReadError' } } },
      { type: 'tool/result', data: { message: { toolCallId: 'c3' }, exitCode: 127 } },
      { type: 'tool/result', data: { message: { toolCallId: 'c4' }, error: { name: 'BashError', code: 'EACCES' } } },
      { type: 'turn/end', data: { turn: 1 } },
    ],
  })
  const dshS1 = dsh.signals.find((signal) => signal.type === 'S1')
  if (!dshS1) throw new Error('no S1 from dsh')
  if (dshS1.count !== 4) throw new Error(`dsh count=${dshS1.count}`)
  if (!Array.isArray(dshS1.refs) || dshS1.refs.length !== 4) {
    throw new Error(`dsh refs=${JSON.stringify(dshS1.refs)}`)
  }
  if (dshS1.refs[0] !== 'BashError(ENOENT)') throw new Error(`dsh ref[0]=${dshS1.refs[0]}`)
  if (dshS1.refs[1] !== 'ReadError') throw new Error(`dsh ref[1]=${dshS1.refs[1]}`)
  if (dshS1.refs[2] !== 'exit 127') throw new Error(`dsh ref[2]=${dshS1.refs[2]}`)

  // The count and the reference list are one fact; they must not disagree.
  if (dshS1.refs.length !== dshS1.count) {
    throw new Error(`dsh refs ${dshS1.refs.length} vs count ${dshS1.count}`)
  }

  const oc = summarize(
    [
      { role: 'assistant', parts: [{ type: 'tool', tool: 'bash', state: { status: 'completed', metadata: { exit: 7 } } }] },
      { role: 'assistant', parts: [{ type: 'tool', tool: 'read', state: { status: 'error' } }] },
    ],
    'oc-refs',
  )
  const ocS1 = oc.signals.find((signal) => signal.type === 'S1')
  if (!ocS1) throw new Error('no S1 from opencode')
  if (ocS1.count !== 2) throw new Error(`opencode count=${ocS1.count}`)
  if (!Array.isArray(ocS1.refs) || ocS1.refs.length !== 2) {
    throw new Error(`opencode refs=${JSON.stringify(ocS1.refs)}`)
  }
  if (ocS1.refs[0] !== 'bash(exit 7)') throw new Error(`opencode ref[0]=${ocS1.refs[0]}`)
  if (ocS1.refs[1] !== 'read(error)') throw new Error(`opencode ref[1]=${ocS1.refs[1]}`)

  // A result carrying no detail still produces one entry, so the two fields
  // cannot disagree about how many calls failed.
  const bare = summarizeTurn({
    sessionId: 'dsh-bare',
    events: [{ type: 'tool/result', data: { message: { toolCallId: 'c' }, error: {} } }, { type: 'turn/end', data: { turn: 1 } }],
  })
  const bareS1 = bare.signals.find((signal) => signal.type === 'S1')
  if (bareS1?.refs?.[0] !== 'tool:error') throw new Error(`bare refs=${JSON.stringify(bareS1?.refs)}`)
  // `refs` is capped the way the kernel caps it, so a pathological turn cannot
  // grow the record without bound.
  const many = summarizeTurn({
    sessionId: 'dsh-many',
    events: [
      ...Array.from({ length: 15 }, (_, i) => ({
        type: 'tool/result',
        data: { message: { toolCallId: `c${i}` }, error: { name: 'BashError' } },
      })),
      { type: 'turn/end', data: { turn: 1 } },
    ],
  })
  const manyS1 = many.signals.find((signal) => signal.type === 'S1')
  if (manyS1.refs.length !== 10) throw new Error(`refs cap=${manyS1.refs.length}`)
})

check('the opening message is a request, not a correction', () => {
  const dshOnly = summarizeTurn({
    sessionId: 'dsh-first',
    events: [{ type: 'user/message', data: { content: [{ type: 'text', text: '不对，重做' }] } }],
  })
  if (dshOnly.signals.some((signal) => signal.type === 'S2')) {
    throw new Error('a DSH opening message was counted as a correction')
  }
  const dshLater = summarizeTurn({
    sessionId: 'dsh-later',
    priorTurns: 1,
    events: [{ type: 'user/message', data: { content: [{ type: 'text', text: '不对，重做' }] } }],
  })
  if (!dshLater.signals.some((signal) => signal.type === 'S2')) {
    throw new Error('a DSH message after a finished turn was missed')
  }
  const ocFirst = summarize([{ role: 'user', parts: [{ type: 'text', text: '不是这样' }] }], 'oc-first')
  if (ocFirst.signals.some((signal) => signal.type === 'S2')) {
    throw new Error('an opencode opening message was counted as a correction')
  }
  const ocLater = summarize(
    [
      { role: 'user', parts: [{ type: 'text', text: 'run the tests' }] },
      { role: 'assistant', parts: [{ type: 'tool', state: { status: 'completed' } }] },
      { role: 'user', parts: [{ type: 'text', text: '不是这样' }] },
    ],
    'oc-later',
  )
  if (!ocLater.signals.some((signal) => signal.type === 'S2')) {
    throw new Error('an opencode message after an action was missed')
  }
})

check('both adapters classify what kind of correction they saw', () => {
  for (const classify of [dshCategory, opencodeCategory]) {
    if (classify('不对，重做') !== 'explicit') throw new Error('explicit correction not classified')
    if (classify('以后都用 mvn -pl x -am') !== 'preference') throw new Error('preference not classified')
    if (classify('改成 order-service') !== 'instruction') throw new Error('instruction not classified')
    if (classify('no') !== 'negation') throw new Error('negation not classified')
  }
  const dsh = summarizeTurn({
    sessionId: 'dsh-kinds',
    events: [
      { type: 'tool/result', data: { message: { toolCallId: 'c1' } } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '不对，重做' }] } },
    ],
  })
  const s2 = dsh.signals.find((signal) => signal.type === 'S2')
  if (s2?.categories?.explicit !== 1) throw new Error(`dsh categories=${JSON.stringify(s2?.categories)}`)

  const oc = summarize(
    [
      { role: 'assistant', parts: [{ type: 'tool', state: { status: 'completed' } }] },
      { role: 'user', parts: [{ type: 'text', text: '以后都用 -am' }] },
    ],
    'oc-kinds',
  )
  const ocS2 = oc.signals.find((signal) => signal.type === 'S2')
  if (ocS2?.categories?.preference !== 1) throw new Error(`opencode categories=${JSON.stringify(ocS2?.categories)}`)
})

check('the kernel and both adapters agree on every correction', () => {
  // The three implementations are duplicated rather than shared, because each
  // adapter ships as its own package. That makes drift invisible: a message the
  // kernel counts as S2 evidence would be dropped by one adapter, so the same
  // conversation would produce different evidence on different hosts — and S2
  // feeds risk classification and analytics, so the divergence reaches the gate.
  // This corpus is the pin. Add a phrase to `hook.mjs` and forget an adapter,
  // and this fails.
  const corpus = [
    // Chinese corrections, including the four the adapters used to miss.
    '不对，重做',
    '不是这样',
    '不是这个',
    '重新做一遍',
    '改一下这里',
    '改成用 vitest',
    '还是不行',
    '又错了',
    '以后都用 pnpm',
    '不要再用 lodash',
    // English corrections.
    'that is wrong',
    'redo it',
    "that's not what I asked",
    'use pnpm instead',
    'no, the other file',
    'nope',
    "don't do that",
    'always do X',
    // Polite negatives and non-corrections, including the one the adapters
    // used to miscount.
    'no problem',
    'no worries',
    'not sure',
    'no idea',
    'not now',
    "I don't know",
    'looks good',
    'thanks',
    '继续',
    '好的',
  ]
  for (const text of corpus) {
    const kernel = kernelCorrection(text)
    const kernelKind = kernelCategory(text)
    for (const [label, fn, kind] of [
      ['dsh', dshCorrection, dshCategory],
      ['opencode', opencodeCorrection, opencodeCategory],
    ]) {
      if (fn(text) !== kernel) {
        throw new Error(`${label} says looksLikeCorrection(${JSON.stringify(text)})=${fn(text)}, kernel=${kernel}`)
      }
      if (kind(text) !== kernelKind) {
        throw new Error(`${label} says correctionCategory(${JSON.stringify(text)})=${kind(text)}, kernel=${kernelKind}`)
      }
    }
  }
  // A guard against the corpus testing nothing: the two ends must disagree
  // within the corpus, or a regression that makes every heuristic return the
  // same constant would pass.
  if (kernelCorrection('不对，重做') !== true) throw new Error('corpus has no positive case')
  if (kernelCorrection('looks good') !== false) throw new Error('corpus has no negative case')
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

await checkAsync('DSH apply records a turn on session/event turn/end', async () => {
  const { dir, script, capture, argv: argvFile } = captureCommand()
  try {
    const ctx = {
      handlers: {},
      on(event, handler) {
        this.handlers[event] = handler
      },
    }
    apply(ctx, { command: script, alwaysRecord: true, tool: 'deepseek-harness' })
    const handler = ctx.handlers['session/event']
    if (!handler) throw new Error('DSH did not register session/event')
    const session = { header: { id: 'dsh-e2e' } }
    handler(session, { type: 'turn/start', data: { turn: 1 } })
    handler(session, {
      type: 'tool/result',
      data: { message: { toolCallId: 'c1' }, error: { name: 'BashError', code: 'ENOENT' } },
    })
    handler(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    // `emit` is fire-and-forget: wait for the fake kernel to write its capture.
    const record = await waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(capture, 'utf8'))
      } catch {
        return null
      }
    })
    if (record.tool !== 'deepseek-harness') throw new Error(`tool=${record.tool}`)
    if (record.session !== 'dsh-e2e') throw new Error(`session=${record.session}`)
    if (!record.signals.some((signal) => signal.type === 'S1')) throw new Error('S1 missing from forwarded record')
    const argv = fs.readFileSync(argvFile, 'utf8').split('\n')
    if (!argv.includes('--source') || !argv.includes('plugin')) throw new Error(`adapter argv=${JSON.stringify(argv)}`)

    // A second turn in the same session must not carry the first turn's events.
    fs.rmSync(capture, { force: true })
    handler(session, { type: 'turn/start', data: { turn: 2 } })
    handler(session, { type: 'turn/end', data: { turn: 2 } })
    const clean = await waitFor(() => {
      try {
        return JSON.parse(fs.readFileSync(capture, 'utf8'))
      } catch {
        return null
      }
    })
    if (clean.signals.length !== 0) throw new Error(`a clean turn inherited signals: ${JSON.stringify(clean.signals)}`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('opencode plugin forwards session.idle to the kernel command', async () => {
  const { dir, script, capture, argv: argvFile } = captureCommand()
  const previous = process.env.NEBIS_CMD
  process.env.NEBIS_CMD = script
  try {
    const plugin = await nebisPlugin({
      project: {},
      client: {
        session: {
          messages: async () => [
            { role: 'user', parts: [{ type: 'text', text: 'run the tests' }] },
            { role: 'assistant', parts: [{ type: 'tool', state: { status: 'completed' } }] },
            { role: 'user', parts: [{ type: 'text', text: '不对，重做' }] },
          ],
        },
      },
    })
    await plugin.event({ event: { type: 'session.idle', properties: { sessionID: 'oc-e2e' } } })
    const record = JSON.parse(fs.readFileSync(capture, 'utf8'))
    if (record.tool !== 'opencode') throw new Error(`tool=${record.tool}`)
    if (!record.signals.some((signal) => signal.type === 'S2')) throw new Error('S2 missing from forwarded record')
    const argv = fs.readFileSync(argvFile, 'utf8').split('\n')
    if (!argv.includes('--source') || !argv.includes('plugin')) throw new Error(`adapter argv=${JSON.stringify(argv)}`)
  } finally {
    if (previous === undefined) delete process.env.NEBIS_CMD
    else process.env.NEBIS_CMD = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await checkAsync('a failing kernel command is silent unless NEBIS_DEBUG is set', async () => {
  // The adapters swallow every failure so a broken install cannot stall a turn.
  // The price is that a misconfigured install is invisible: `nebis` off PATH, a
  // read-only store, a wrong `--command`, and the store never grows with nothing
  // to explain why. NEBIS_DEBUG=1 has to turn that into one line.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-plugin-fail-'))
  const script = path.join(dir, 'fail.sh')
  fs.writeFileSync(script, '#!/bin/sh\ncat > /dev/null\necho "store is read-only" >&2\nexit 7\n', { mode: 0o755 })
  const captured = []
  const originalWrite = process.stderr.write.bind(process.stderr)
  const previousDebug = process.env.NEBIS_DEBUG
  try {
    const ctx = { handlers: {}, on(event, handler) { this.handlers[event] = handler } }
    const session = { header: { id: 'dsh-fail' } }
    const fire = () => {
      const handler = ctx.handlers['session/event']
      handler(session, { type: 'turn/start', data: { turn: 1 } })
      handler(session, { type: 'tool/result', data: { message: { toolCallId: 'c1' }, error: { name: 'BashError', code: 'ENOENT' } } })
      handler(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    }

    // Silent by default: nothing reaches stderr, because a broken adapter must
    // not interrupt the host's turn.
    delete process.env.NEBIS_DEBUG
    apply(ctx, { command: script, alwaysRecord: true, tool: 'deepseek-harness' })
    process.stderr.write = (chunk) => { captured.push(String(chunk)); return true }
    fire()
    await new Promise((resolve) => setTimeout(resolve, 400))
    if (captured.length !== 0) throw new Error(`a failure was reported without NEBIS_DEBUG: ${JSON.stringify(captured)}`)

    // Reported with it, and the reason the child actually gave.
    captured.length = 0
    process.env.NEBIS_DEBUG = '1'
    fire()
    await waitFor(() => captured.find((line) => /nebis adapter/.test(line)) ?? null)
    const line = captured.find((entry) => /nebis adapter/.test(entry))
    if (!/exited 7/.test(line)) throw new Error(`the exit code is missing: ${line}`)
    if (!/store is read-only/.test(line)) throw new Error(`the child's reason is missing: ${line}`)
  } finally {
    process.stderr.write = originalWrite
    if (previousDebug === undefined) delete process.env.NEBIS_DEBUG
    else process.env.NEBIS_DEBUG = previousDebug
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
