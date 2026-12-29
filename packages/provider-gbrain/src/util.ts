/**
 * The two helpers the gbrain adapter needs from the kernel's util module.
 *
 * Copied rather than imported: `@nebis/provider-gbrain` is an independent
 * package, and an external provider must not depend on the kernel's internal
 * module layout to keep working when the kernel moves a file.
 */
import fs from 'node:fs'
import path from 'node:path'

/**
 * Free text forced onto one line, for output that is a *list*.
 *
 * Claims, signal names and evidence ids are written by an agent, and the
 * material they derive from — a transcript, a tool result — is not trusted. A
 * newline in any of them forged a second entry in line-oriented output. The
 * JSON views keep the original text: this is about what a line renderer may
 * claim, not about rewriting what was stored.
 */
export function oneLine(value: unknown, max = 0): string {
  const text = String(value ?? '')
    // C0/C1 controls, DEL, and the Unicode line and paragraph separators.
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return max > 0 && text.length > max ? text.slice(0, max) : text
}

/** Resolve an executable by name on PATH, with the platform's extension rules. */
export function resolveOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const isWindows = process.platform === 'win32'
  const sep = isWindows ? ';' : ':'
  const exts = isWindows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : ['']
  const mode = isWindows ? fs.constants.F_OK : fs.constants.X_OK
  for (const dir of (env.PATH ?? '').split(sep)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`)
      try {
        fs.accessSync(candidate, mode)
        return candidate
      } catch {
        /* keep looking */
      }
    }
  }
  return null
}
