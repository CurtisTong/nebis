/**
 * Bounded stdin reading shared by the CLI commands.
 *
 * Reads a payload from stdin for `record`, `hook`, `add`, `import`, the
 * governance commands and the reflection endpoints, never waiting forever.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import { die } from './cli-core.js'

/**
 * Read stdin, but never wait forever.
 *
 * A hook is invoked inside another tool's lifecycle. If the host opens the pipe
 * and then neither writes nor closes it, `for await` waits indefinitely and the
 * hook becomes the stall it exists to avoid.
 *
 * Two ceilings, because one is not enough: `idleMs` bounds *silence*, and `maxMs`
 * bounds the whole read. The idle timer alone was unbounded — each arriving byte
 * restarted it, so a host that trickles (or a wedged one that dribbles) could hold
 * the hook open indefinitely; measured at 55 seconds with a byte every 900ms, and
 * the timer can also oversleep on a throttled process (see `sleepMs`).
 *
 * Codex clamps its SessionEnd hook to 3 seconds *including node startup and the
 * store write*, so the budget is 2.5s rather than 3: equal budgets let Codex kill
 * the hook at the same instant the read would have given up, and a kill records
 * nothing — not even the dropped turn that `doctor` reports.
 */
export async function readStdin(
  { idleMs = 1500, maxMs = 2500, maxBytes = null }: { idleMs?: number; maxMs?: number; maxBytes?: number | null } = {},
): Promise<string> {
  let bytes = 0
  if (process.stdin.isTTY) return ''
  const chunks: Buffer[] = []
  const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | null = null
  const done = () => process.stdin.destroy()
  const arm = () => {
    if (timer) clearTimeout(timer)
    // Whichever comes first: this much silence, or the absolute budget.
    const left = maxMs - (Date.now() - started)
    timer = setTimeout(done, Math.max(0, Math.min(idleMs, left)))
    timer.unref?.()
  }
  arm()
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (maxBytes !== null && bytes > maxBytes) die(`stdin exceeds ${maxBytes} bytes`, 2)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      if (Date.now() - started >= maxMs) {
        // A host that keeps writing must not keep the turn. Use what arrived; the
        // payload is very likely truncated, which `JSON.parse` will report as such.
        done()
        break
      }
      arm()
    }
  } catch {
    /* destroyed by a deadline: use what arrived */
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (maxBytes !== null && !process.stdin.readableEnded) die('incomplete stdin', 2)
  return Buffer.concat(chunks).toString('utf8').trim()
}
