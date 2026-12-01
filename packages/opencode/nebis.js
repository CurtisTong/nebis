/**
 * nebis adapter for opencode.
 *
 * opencode exposes no end-of-turn hook. The nearest thing is the `session.idle`
 * event, so this adapter listens for it and emits one record per idle session.
 *
 * Drop this file in `.opencode/plugin/nebis.js` (project scope) or
 * `~/.config/opencode/plugin/nebis.js` (user scope).
 *
 * STATUS: starter. Validate the event payload against the installed opencode
 * version before relying on the field names below.
 */

import { spawn } from 'node:child_process'

const CORRECTION_PATTERNS = [
  /不对/, /不是这样/, /重做/, /重新来/, /还是不行/, /又错了?/, /以后都/, /不要再/,
  /\bwrong\b/i, /\bredo\b/i, /\bthat'?s not\b/i, /\bnot what\b/i, /\balways do\b/i,
  /\binstead\b/i, /\bno[,.]\s/i, /\bnope\b/i, /\bdon'?t\b/i,
]
const NON_CORRECTION_PATTERNS = [
  /\bno problem\b/i, /\bno worries\b/i, /\bnot sure\b/i, /\bno idea\b/i, /\bnot now\b/i,
]
const STRONG_CORRECTION = /重做|重新|不对|错了|wrong|redo|instead/i

export function looksLikeCorrection(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > 2000) return false
  if (NON_CORRECTION_PATTERNS.some((re) => re.test(trimmed)) && !STRONG_CORRECTION.test(trimmed)) {
    return false
  }
  return CORRECTION_PATTERNS.some((re) => re.test(trimmed))
}

export function summarize(messages, sessionId, command) {
  let toolErrors = 0
  let corrections = 0

  for (const message of messages ?? []) {
    for (const part of message.parts ?? []) {
      if (part.type === 'tool' && part.state?.status === 'error') toolErrors += 1
      if (part.type === 'text' && message.role === 'user' && looksLikeCorrection(part.text)) corrections += 1
    }
  }

  const signals = []
  if (toolErrors > 0) signals.push({ type: 'S1', name: 'tool_error', count: toolErrors })
  if (corrections > 0) signals.push({ type: 'S2', name: 'user_correction', count: corrections })

  return {
    tool: 'opencode',
    session: String(sessionId ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
  }
}

function emit(record, command, commandArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(command, [...commandArgs, 'record', '--tool', 'opencode', '--json'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    child.stdin.end(JSON.stringify(record))
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('close', () => {
      clearTimeout(timer)
      resolve()
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * opencode plugin entry. The exact export shape depends on the installed
 * version: this follows the documented "plugin is a function taking the
 * plugin context" convention.
 */
export default function nebisPlugin({ project, client }) {
  const command = process.env.NEBIS_CMD ?? 'nebis'
  const commandArgs = process.env.NEBIS_CMD_ARGS
    ? process.env.NEBIS_CMD_ARGS.split(' ').filter(Boolean)
    : []

  return {
    event: async ({ event }) => {
      if (event?.type !== 'session.idle') return
      try {
        const messages = await client?.session?.messages?.(event.properties?.sessionID)
        const record = summarize(messages, event.properties?.sessionID, command)
        await emit(record, command, commandArgs)
      } catch {
        // a broken adapter must never break the user's session
      }
    },
  }
}
