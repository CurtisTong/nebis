import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function exists(p) {
  try {
    fs.accessSync(p)
    return true
  } catch {
    return false
  }
}

export function readJson(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(p, value) {
  ensureDir(path.dirname(p))
  fs.writeFileSync(p, JSON.stringify(value, null, 2) + '\n', 'utf8')
  return p
}

export function writeText(p, text) {
  ensureDir(path.dirname(p))
  fs.writeFileSync(p, text, 'utf8')
  return p
}

export function appendJsonl(p, value) {
  ensureDir(path.dirname(p))
  fs.appendFileSync(p, JSON.stringify(value) + '\n', 'utf8')
  return p
}

export function readJsonl(p) {
  if (!exists(p)) return []
  return fs
    .readFileSync(p, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function today(date = new Date()) {
  return date.toISOString().slice(0, 10)
}

export function nowIso(date = new Date()) {
  return date.toISOString()
}

/**
 * Resolve an executable on PATH.
 *
 * Hooks invoke `nebis record` by name. If that name does not resolve, every
 * hook fails silently forever and doctor can only ever report
 * configured-never-triggered — so wiring refuses to write such a command.
 */
export function resolveOnPath(name, env = process.env) {
  const sep = process.platform === 'win32' ? ';' : ':'
  for (const dir of (env.PATH ?? '').split(sep)) {
    if (!dir) continue
    const candidate = `${dir}/${name}`
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      /* keep looking */
    }
  }
  return null
}
