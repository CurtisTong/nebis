import { spawn } from 'node:child_process'

/**
 * nebis adapter for DeepSeek Harness.
 *
 * The plugin's only job is to summarise a finished turn into the normalized
 * record shape and hand it to the kernel on stdin. It does not read the
 * session log itself: DSH stores it as zstd JSONL and the format is not a
 * public contract, so parsing it here would silently rot.
 *
 * Everything that needs judgement happens later, in a fresh session.
 */

export const name = 'nebis-dsh'

export const inject = ['agents']

const PLAYWRIGHT_LIKE_ERROR = /\b(ENOENT|EACCES|command not found|exit(?:ed)? (?:with )?(?:code )?[1-9]\d*)\b/

/** Collapse a finished turn into the signals the kernel understands. */
export function summarizeTurn(turn, config = {}) {
  const events = turn?.events ?? turn?.steps ?? []
  const signals = []
  let toolErrors = 0
  let userCorrections = 0

  for (const event of events) {
    if (event?.type === 'tool/result' && (event.error || event.exitCode > 0)) toolErrors += 1
    if (event?.type === 'user/message' && looksLikeCorrection(event.text)) userCorrections += 1
  }

  if (toolErrors > 0) signals.push({ type: 'S1', name: 'tool_error', count: toolErrors })
  if (userCorrections > 0) signals.push({ type: 'S2', name: 'user_correction', count: userCorrections })

  return {
    tool: config.tool ?? 'deepseek-harness',
    session: String(turn?.sessionId ?? turn?.session ?? 'unknown'),
    outcome: toolErrors > 0 ? 'partial' : 'success',
    signals,
    artifacts: { skills_used: turn?.skillsUsed ?? [], files_written: turn?.filesWritten ?? 0 },
  }
}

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

function emit(record, command, commandArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(command, [...commandArgs, 'record', '--tool', record.tool, '--json'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    child.stdin.end(JSON.stringify(record))
    // Never block a turn on the adapter failing: a broken hook must degrade to
    // "no record", never to "the user's turn hangs".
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

export function apply(ctx, config = {}) {
  const command = config.command ?? 'nebis'
  const commandArgs = Array.isArray(config.commandArgs) ? config.commandArgs.map(String) : []

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      const record = summarizeTurn(payload, config)
      if (record.signals.length === 0 && !config.alwaysRecord) return
      await emit(record, command, commandArgs)
    } catch {
      // swallowed on purpose: see emit()
    }
  })
}

export { PLAYWRIGHT_LIKE_ERROR }
