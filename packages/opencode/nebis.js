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
  /不对/, /不是这样/, /重做/, /重新来/, /还是不行/, /错了/,
  /\bno\b/i, /\bwrong\b/i, /\bredo\b/i, /\bthat's not\b/i, /always do/i, /以后都/,
]

export function looksLikeCorrection(text) {
  return typeof text === 'string' && CORRECTION_PATTERNS.some((re) => re.test(text))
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

function emit(record, command) {
  return new Promise((resolve) => {
    const child = spawn(command, ['record', '--tool', 'opencode', '--json'], { stdio: ['pipe', 'ignore', 'ignore'] })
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
 * version — this follows the documented "plugin is a function taking the
 * plugin context" convention.
 */
export default function nebisPlugin({ project, client }) {
  const command = process.env.NEBIS_CMD ?? 'nebis'

  return {
    event: async ({ event }) => {
      if (event?.type !== 'session.idle') return
      try {
        const messages = await client?.session?.messages?.(event.properties?.sessionID)
        const record = summarize(messages, event.properties?.sessionID, command)
        if (record.signals.length === 0) return
        await emit(record, command)
      } catch {
        // a broken adapter must never break the user's session
      }
    },
  }
}
