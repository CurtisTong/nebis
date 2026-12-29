import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
// `oneLine` and `conflictMarker` live in a leaf module so `risk.mjs` and
// `validate.mjs` — which import nothing — can use the same helpers.
import { MAX_SESSION_ID_LENGTH } from './limits.js'
import { conflictMarker, oneLine } from './text.js'

export { conflictMarker, oneLine }

export function ensureDir(dir: any) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function exists(p: any) {
  try {
    fs.accessSync(p)
    return true
  } catch {
    return false
  }
}

export function readJson(p: any, fallback: any = null) {
  let text: any
  try {
    text = fs.readFileSync(p, 'utf8')
  } catch (err: any) {
    // A missing file has a caller-provided default. A corrupt one must not be
    // indistinguishable from "nothing happened".
    if (err.code === 'ENOENT') return fallback
    throw err
  }
  try {
    return JSON.parse(text)
  } catch (err: any) {
    // A merge conflict is a corrupt file too, but "Unexpected token '<'" sends
    // the reader to their JSON when the cause is an unresolved merge.
    const conflict = conflictMarker(text)
    throw new Error(
      conflict
        ? `corrupt JSON in ${p}: a git merge conflict is left in this file (<<<<<<< at line ${conflict}); resolve it and re-run`
        : `corrupt JSON in ${p}: ${err.message}`,
    )
  }
}

export function writeJson(p: any, value: any, opts: any = {}) {
  return writeJsonAtomic(p, value, opts)
}

/**
 * Move a temp file onto its destination.
 *
 * POSIX rename replaces atomically. Windows refuses to replace a file another
 * process has open (antivirus, an editor), and the old code deleted the
 * destination first — which loses the previous copy if the rename then fails.
 * Retry instead: the reader closes, the rename goes through, and the old file is
 * never removed before the new one is in place. Every writer uses this, because
 * the fix landed in `writeTextAtomic` only while `writeJsonAtomic` kept the
 * delete-then-rename path and `writeJsonl` had no handling at all.
 */
function renameIntoPlace(tmp: any, p: any) {
  try {
    fs.renameSync(tmp, p)
    return
  } catch (err: any) {
    if (!['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
      cleanup(tmp)
      throw err
    }
  }
  let last = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    sleepMs(20)
    try {
      fs.renameSync(tmp, p)
      return
    } catch (retryErr: any) {
      last = retryErr
    }
  }
  cleanup(tmp)
  throw last
}

/**
 * tmp + rename for state that must survive a kill -9.
 *
 * The counter and the reflection batch decide whether work is lost. A direct
 * write can leave a truncated JSON file that `readJson` silently treats as
 * missing, which is indistinguishable from "nothing happened".
 */
function applyMode(file: any, mode: any) {
  if (!mode) return
  try { fs.chmodSync(file, mode) } catch { /* Windows ACLs are not POSIX modes */ }
}

function writeFileSyncMaybeFsync(file: any, content: any, fsync: any = false) {
  if (!fsync) {
    fs.writeFileSync(file, content, 'utf8')
    return
  }
  const fd = fs.openSync(file, 'w')
  try {
    fs.writeSync(fd, content, undefined, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export function writeJsonAtomic(p: any, value: any, { mode, fsync = false }: any = {}) {
  ensureDir(path.dirname(p))
  const tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  writeFileSyncMaybeFsync(tmp, JSON.stringify(value, null, 2) + '\n', fsync)
  applyMode(tmp, mode)
  renameIntoPlace(tmp, p)
  return p
}

export function writeText(p: any, text: any, { mode }: any = {}) {
  ensureDir(path.dirname(p))
  fs.writeFileSync(p, text, 'utf8')
  applyMode(p, mode)
  return p
}

export function writeTextAtomic(p: any, text: any, { mode, fsync = false }: any = {}) {
  ensureDir(path.dirname(p))
  const tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  writeFileSyncMaybeFsync(tmp, text, fsync)
  applyMode(tmp, mode)
  renameIntoPlace(tmp, p)
  return p
}

/** Remove a temp file, ignoring a failure: the caller is already throwing. */
function cleanup(file: any) {
  try {
    fs.unlinkSync(file)
  } catch {
    /* nothing useful to do while unwinding */
  }
}

/* ------------------------------------------------------------------ locks */

const heldLocks = new Map()
let exitHookInstalled = false

function releaseAllLocks() {
  for (const [lock, token] of heldLocks) {
    try {
      // Do not delete a lock that a stale-breaker already replaced.
      if (fs.readFileSync(lock, 'utf8').trim() === token) fs.unlinkSync(lock)
    } catch {
      /* already gone */
    }
  }
  heldLocks.clear()
}

function sleepMs(ms: any) {
  // Synchronous CLI, zero dependencies: block without a busy loop.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Remove a lock we judged stale, without deleting a newer lock somebody else
 * just created. Two waiters can read the same dead lock; the old code let both
 * unlink it, so the second unlink removed the first waiter's fresh lock and
 * both entered the critical section.
 *
 * The steal itself is serialized by an exclusive `<lock>.steal` marker. Inside
 * it we re-read the lock and only unlink it if it still holds the exact bytes
 * we judged stale. The marker is removed in `finally`; a marker left by a
 * crashed stealer is aged out so it cannot wedge the lock forever.
 */
function removeStaleLock(lockPath: any, observed: any) {
  const claimPath = `${lockPath}.steal`
  let fd = null
  try {
    fd = fs.openSync(claimPath, 'wx')
    fs.writeSync(fd, `${process.pid} ${Date.now()}\n`)
    fs.closeSync(fd)
    fd = null
  } catch (err: any) {
    if (err.code === 'EEXIST') {
      try {
        const stat = fs.statSync(claimPath)
        if (Date.now() - stat.mtimeMs > 5000) fs.unlinkSync(claimPath)
      } catch {
        /* the other stealer finished or vanished */
      }
      return false
    }
    if (fd !== null) {
      try { fs.closeSync(fd) } catch { /* nothing to do */ }
    }
    return false
  }
  try {
    let current: any
    try {
      current = fs.readFileSync(lockPath, 'utf8')
    } catch {
      return false
    }
    if (current !== observed) return false
    try {
      fs.unlinkSync(lockPath)
    } catch {
      /* already gone */
    }
    return true
  } finally {
    try { fs.unlinkSync(claimPath) } catch { /* already gone */ }
  }
}

/**
 * Advisory lock for read-modify-write sequences (counter, batch, proposal
 * apply). `wx` creation is atomic; a lock left by a killed process is broken
 * after `staleMs`. An exit hook removes locks held by `die()`'s process.exit.
 *
 * Both windows are short on purpose: a holder does a handful of file
 * operations, so two seconds is generous, while a host waiting on `hook` or a
 * plugin waiting on `record` cannot afford thirty. Waiting that long turns a
 * concurrent write into a stalled agent turn.
 */
export function acquireFileLock(lockPath: any, { timeoutMs = 2000, staleMs = 30000, onStale }: any = {}) {
  const key = path.resolve(lockPath)
  ensureDir(path.dirname(lockPath))
  if (!exitHookInstalled) {
    process.once('exit', releaseAllLocks)
    exitHookInstalled = true
  }
  // `sleepMs` blocks the event loop via `Atomics.wait`: waiting on a lock this
  // same process already holds (e.g. an in-flight async `withFileLock`) would
  // starve its own `.finally(release)` until timeout. Fail fast instead.
  if (heldLocks.has(key)) {
    throw new Error(`lock already held by this process: ${lockPath}`)
  }
  const started = Date.now()
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      const token = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}`
      fs.writeSync(fd, `${token}\n`)
      fs.closeSync(fd)
      heldLocks.set(key, token)
      let released = false
      return () => {
        if (released) return
        released = true
        heldLocks.delete(key)
        try {
          if (fs.readFileSync(lockPath, 'utf8').trim() === token) fs.unlinkSync(lockPath)
        } catch {
          /* already gone or replaced */
        }
      }
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err
      // The owner decides: a dead owner is broken at once, a live one is only
      // overruled after `staleMs`. Age alone is not enough — a legitimate writer
      // that happens to take longer than the wait window would otherwise have
      // its lock stolen while it is still working, and two writers would run.
      let ownerAlive = false
      let ownerKnown = false
      let ownerPid = null
      let observed = null
      try {
        observed = fs.readFileSync(lockPath, 'utf8')
        const owner = Number(observed.trim().split(/\s+/)[0])
        if (Number.isInteger(owner) && owner > 0) {
          ownerKnown = true
          ownerPid = owner
          try {
            process.kill(owner, 0)
            ownerAlive = true
          } catch (killErr: any) {
            // ESRCH: no such process → dead. EPERM: it exists but is not ours.
            ownerAlive = killErr.code !== 'ESRCH'
          }
        }
      } catch {
        /* lock is being written or disappeared */
      }
      if (observed !== null) {
        let age = null
        try {
          age = Date.now() - fs.statSync(lockPath).mtimeMs
        } catch {
          /* lock disappeared between open and stat */
        }
        // Unknown owner (unparsable content) falls back to age alone.
        const stale = (ownerKnown && !ownerAlive) || (age !== null && age > staleMs && !(ownerKnown && ownerAlive))
        if (stale && removeStaleLock(lockPath, observed)) {
          if (typeof onStale === 'function') {
            try {
              onStale({
                lockPath,
                ownerPid: ownerKnown ? ownerPid : null,
                ownerKnown,
                ageMs: age,
                reason: ownerKnown && !ownerAlive ? 'dead-owner' : 'stale-age',
              })
            } catch {
              /* an audit hook must never break lock recovery */
            }
          }
          continue
        }
        // Not removed: either somebody replaced the lock between our read and
        // the steal, or another waiter is stealing it right now. Fall through
        // to the normal wait so the next attempt sees the new lock.
      }
      // Checked before sleeping as well as after: `sleepMs` is `Atomics.wait`, and on
      // a throttled process (macOS App Nap, a loaded machine) a 10ms wait has been
      // observed to return after **47 seconds**. One such oversleep blows any budget,
      // so the deadline is consulted before the wait and the wait itself is capped by
      // what remains — and the hook path passes `timeoutMs: 0` so it never sleeps at
      // all. A timer is not a deadline.
      const waited = Date.now() - started
      const remaining = timeoutMs - waited
      if (remaining <= 0) {
        // Report what actually elapsed, not only the budget. A throttled process can
        // oversleep one wait by tens of seconds, and a message saying "after 700ms"
        // then describes a wait the caller did not experience — the operator reads it
        // as a kernel that waited politely instead of a machine that stalled.
        throw new Error(
          waited > timeoutMs + 1000
            ? `lock timeout: gave up after ${waited}ms (budget ${timeoutMs}ms — the wait overslept, which a throttled process does): ${lockPath}`
            : `lock timeout after ${timeoutMs}ms: ${lockPath}`,
        )
      }
      sleepMs(Math.min(10, remaining))
    }
  }
}

export function withFileLock(lockPath: any, fn: any, opts: any = {}) {
  const release = acquireFileLock(lockPath, opts)
  let result: any
  try {
    result = fn()
  } catch (err: any) {
    release()
    throw err
  }
  // An async callback keeps the lock until its promise settles; sync callers
  // keep the original return value and release path.
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release)
  release()
  return result
}

export function appendJsonl(p: any, value: any, { mode }: any = {}) {
  ensureDir(path.dirname(p))
  fs.appendFileSync(p, JSON.stringify(value) + '\n', 'utf8')
  applyMode(p, mode)
  return p
}

export function writeJsonl(p: any, values: any, { mode }: any = {}) {
  ensureDir(path.dirname(p))
  const text = values.map((value: any) => JSON.stringify(value)).join('\n') + (values.length > 0 ? '\n' : '')
  const tmp = `${p}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const fd = fs.openSync(tmp, 'w', mode ?? 0o666)
  try {
    fs.writeSync(fd, text, 0, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  applyMode(tmp, mode)
  renameIntoPlace(tmp, p)
  return p
}

export function readJsonl(p: any, { sinceMs }: any = {}) {
  if (!exists(p)) return []
  const text = fs.readFileSync(p, 'utf8')
  const lines = text.split('\n')
  const endsWithNewline = text.endsWith('\n')
  const records: any[] = []
  const since = Number.isFinite(sinceMs) ? sinceMs : null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    // Windowed reads (usage logs on the hook path) skip old rows without
    // JSON.parse-ing the whole line. Only the leading `"ts"` is inspected;
    // a row without it is parsed as usual and filtered by the caller.
    if (since !== null) {
      const stamp = /^\s*\{\s*"ts"\s*:\s*"([^"]+)"/.exec(line)
      if (stamp) {
        const ts = Date.parse(stamp[1])
        if (Number.isFinite(ts) && ts < since) continue
      }
    }
    try {
      records.push(JSON.parse(line))
    } catch (err: any) {
      // A conflict defeats the torn-tail rule: the file was written whole by a
      // merge, not cut short by a kill -9, and every line after it fails too.
      const conflict = conflictMarker(text)
      if (conflict) {
        throw new Error(
          `corrupt JSONL in ${p}: a git merge conflict is left in this file (<<<<<<< at line ${conflict}); resolve it and re-run`,
        )
      }
      // A kill -9 during append can tear only the final, unterminated line.
      if (index === lines.length - 1 && !endsWithNewline) continue
      throw new Error(`corrupt JSONL in ${p} at line ${index + 1}: ${err.message}`)
    }
  }
  return records
}

/**
 * Shorten a session id without letting two ids become the same one.
 *
 * A bare `slice(0, 128)` is a rename: two ids that share a prefix — which is
 * what a namespaced id looks like — collapse into one session, and evidence is
 * tied to a session id.
 */
export function shortSessionId(value: any) {
  const text = String(value ?? 'unknown')
  if (text.length <= MAX_SESSION_ID_LENGTH) return text
  return `${text.slice(0, MAX_SESSION_ID_LENGTH - 9)}~${sha256(text).slice(0, 8)}`
}

export function sha256(text: any) {
  return createHash('sha256').update(text).digest('hex')
}

/** Hash raw bytes: a version file must name itself by what is in it. */
export function sha256Bytes(buffer: any) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function today(date: any = new Date()) {
  return date.toISOString().slice(0, 10)
}

export function nowIso(date: any = new Date()) {
  return date.toISOString()
}

/**
 * Resolve an executable on PATH.
 *
 * Hooks invoke `nebis record` by name. If that name does not resolve, every
 * hook fails silently forever and doctor can only ever report
 * configured-never-triggered: so wiring refuses to write such a command.
 */
export function resolveOnPath(name: any, env: any = process.env) {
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
