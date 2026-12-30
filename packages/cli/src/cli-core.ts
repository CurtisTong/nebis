/**
 * The primitives every command shares.
 *
 * `cli.mjs` used to hold these next to the commands, which made it the landing
 * point for every new feature and left it a single file where a 700-line
 * `cmdDoctor` sat beside the dispatcher. They are here instead so the command
 * modules can import them without importing each other: output and refusal
 * writers, scope resolution and config. Nothing here knows what a command is.
 */

import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { oneLine, readJson } from './util.js'
import { chineseError, chineseText } from './locale.js'
import { LedgerWriteError } from './ledger.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, scopeRoot, type ResolvedConfig } from './scope.js'
import { applyTeamPolicy, resolveTeamMode } from './team.js'
import type { CliFlags } from './types.js'

export const KERNEL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const KERNEL_PKG = readJson<{ version?: string }>(path.join(KERNEL_ROOT, 'package.json'), {})
export const VERSION = KERNEL_PKG.version ?? '0.0.0'

/**
 * A filesystem failure the operator can act on.
 *
 * `EACCES: permission denied, mkdir '.../skills'` plus "set NEBIS_DEBUG=1 to see
 * the stack trace" invites a stack trace for a cause the stack cannot explain —
 * the directory is not writable. One line that names the path and the fix is
 * more useful than a trace, so these codes get their own wording and no hint.
 */
export const FS_ADVICE: Record<string, string> = {
  // Covers both directions: `skills` lists a directory, `export` writes one, and
  // telling a list command the store is "not writable" names the wrong problem.
  EACCES: 'permission denied on the store (or a tool directory) — check its mode',
  EPERM: 'operation not permitted',
  EROFS: 'the filesystem is read-only',
  ENOSPC: 'no space left on device',
  EISDIR: 'a directory is in the way',
  ENOTDIR: 'a path component is not a directory',
  ENAMETOOLONG: 'the path is too long',
}

/**
 * Whether `--json` was requested. Set once, right after parsing, so `die` can
 * honour it without 86 call sites passing the flag down.
 *
 * Module state rather than a parameter, so a command module cannot forget to
 * thread it: `setJsonRequested` is called by the dispatcher before any command
 * runs.
 */
let jsonRequested = false

let chinese = chineseText({})

export function setJsonRequested(value: unknown, locale: unknown) {
  jsonRequested = Boolean(value)
  chinese = chineseText({ json: jsonRequested, locale })
}

/**
 * Stable machine-readable code for a failed `--json` invocation. `error` and
 * `code` stay unchanged for existing scripts; `errorCode` is additive and
 * classifies the failure without parsing the human message.
 */
export function errorCodeFor(message: unknown, code: number = 1): string {
  const text = String(message ?? '')
  if (/incomplete ledger\.jsonl final line|ledger\.jsonl final line/i.test(text)) return 'ERR_LEDGER_TORN'
  if (/corrupt JSONL in .*ledger\.jsonl/i.test(text)) return 'ERR_LEDGER_CORRUPT'
  if (/ledger hash chain does not verify/i.test(text)) return 'ERR_LEDGER_CHAIN'
  if (/ledger append lock/i.test(text)) return 'ERR_LEDGER_LOCK'
  if (/ledger write failed|ledger\.jsonl is not writable/i.test(text)) return 'ERR_LEDGER_IO'
  if (/incomplete memory\.jsonl final line/i.test(text)) return 'ERR_MEMORY_TORN'
  if (/unfinished [a-z_]* ?store transaction|unfinished [a-z_]+ transaction|pending store transaction/i.test(text)) {
    return 'ERR_TX_PENDING'
  }
  if (/store transaction|transaction journal/i.test(text)) {
    if (/unfinished|pending|prepared|committed/i.test(text)) return 'ERR_TX_PENDING'
    return 'ERR_TX_CORRUPT'
  }
  const evidence = /\bevidence-([a-z][a-z-]*)/i.exec(text)
  if (evidence) return `ERR_EVIDENCE_${evidence[1].toUpperCase().replace(/-/g, '_')}`
  if (/team skill admission refused|skill admission gate/i.test(text)) return 'ERR_SKILL_ADMISSION'
  if (code === 2) return 'ERR_USAGE'
  if (code === 3) return 'ERR_REFUSED'
  if (code === 4) return 'ERR_ALREADY_SETTLED'
  if (code === 5) return 'ERR_PARTIAL'
  return 'ERR_FAILURE'
}

interface ErrorDetails {
  code?: unknown
  path?: unknown
  message?: unknown
  stack?: unknown
}

function asErrorDetails(err: unknown): ErrorDetails | null {
  return err !== null && typeof err === 'object' ? (err as ErrorDetails) : null
}

function writeErrorLine(line: string, err: unknown = undefined) {
  process.stderr.write(`nebis: ${oneLine(chinese ? chineseError(line, asErrorDetails(err)) : line)}\n`)
}

export function jsonWasRequested() {
  return jsonRequested
}

/**
 * The machine-readable half of a failure, when `--json` was asked for.
 *
 * Both refusal paths (`die` and `reportCrash`) go through this, so a script sees
 * one shape whatever went wrong: `{error, code}` on stdout with the exit code
 * unchanged, and the human line still on stderr.
 */
export function writeJsonError(message: string, code: number, errorCode: string | null = null) {
  if (!jsonRequested) return
  try {
    const resolved = errorCode ?? errorCodeFor(message, code)
    const payload = { error: message, code, ...(resolved ? { errorCode: resolved } : {}) }
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  } catch {
    /* a closed stdout must not turn a failure into a crash */
  }
}

export function die(message: unknown, code: number = 1, errorCode: string | null = null): never {
  // One line, always. 91 call sites interpolate a value that came from a payload,
  // an argument or a file name, and a newline in one of them produced a second
  // `nebis:` line — which reads as a second, independent error:
  //
  //   nebis: patch.after frontmatter names "x" but it is stored as "no
  //   nebis: fake error line"
  //
  // Sanitised here rather than at each site, because the site that is forgotten is
  // the one that matters. The one message that is multi-line on purpose is the
  // unknown-command help dump, and it passes its own text through `die` with a
  // marker below.
  const line = oneLine(String(message))
  writeErrorLine(line)
  writeJsonError(line, code, errorCode)
  process.exit(code)
}

/** A refusal whose text is meant to span lines (the help dump). */
export function dieBlock(message: unknown, code: number = 2): never {
  writeErrorLine(oneLine(String(message).split('\n')[0]))
  process.stderr.write(String(message).split('\n').slice(1).join('\n') + '\n')
  writeJsonError(String(message).split('\n')[0], code)
  process.exit(code)
}

/**
 * One sanitised line on stderr, for a command that still prints its report.
 *
 * `die` is for a command that stops. This is for one that answers and exits
 * non-zero anyway — `pull` when the team brain did not answer, whose document is
 * on stdout and whose reason belongs on stderr too. Same prefix, same
 * sanitiser: a second writer that skipped either would be a second `nebis:` line
 * nobody can tell from the first.
 */
export function warn(message: unknown) {
  const line = oneLine(`${chinese ? '警告  ' : ''}${String(message)}`)
  process.stderr.write(`nebis: ${line}\n`)
}

/**
 * Turn an unexpected failure into one line.
 *
 * Filesystem errors (read-only store, full disk, missing directory) are
 * ordinary operating conditions, and they were reaching the user as a Node
 * stack trace from whichever call site happened to throw first. `NEBIS_DEBUG=1`
 * keeps the trace for when the failure really is a bug.
 */
export function reportCrash(err: unknown) {
  const details = asErrorDetails(err)
  // A ledger write failure is a refusal of the write (exit 3), not an
  // unexpected crash: the audit log could not record the change.
  const ledgerFailure = err instanceof LedgerWriteError
  const exitCode = ledgerFailure ? 3 : 1
  if (process.env.NEBIS_DEBUG === '1') {
    process.stderr.write(`${details?.stack ?? String(err)}\n`)
    // The stack is for a human; the contract "with --json a failure is a
    // document" holds in debug mode too, or a script that sets NEBIS_DEBUG=1
    // silently gets nothing on stdout.
    writeJsonError(String(details?.message ?? err).replace(/^Error:\s*/, ''), exitCode)
    process.exit(exitCode)
  }
  // Same reason as `die`: a path or a payload value can put a newline in here, and
  // a second unprefixed line reads as output the kernel did not produce.
  const message = oneLine(String(details?.message ?? err).replace(/^Error:\s*/, ''))
  const errCode = details?.code
  const advice = errCode ? FS_ADVICE[String(errCode)] : null
  if (advice) {
    const target = details?.path ? ` (${String(details.path)})` : ''
    const explained = oneLine(`${advice}${target}`)
    writeErrorLine(explained, err)
    writeJsonError(explained, exitCode)
    process.exit(exitCode)
  }
  // Node already prefixes the code ("EACCES: permission denied ..."), so only
  // add it when the message does not carry it.
  const code = errCode && !message.startsWith(`${String(errCode)}:`) ? `${String(errCode)}: ` : ''
  writeErrorLine(`${code}${message}`)
  process.stderr.write(chinese ? 'nebis: 设置 NEBIS_DEBUG=1 查看调用栈\n' : 'nebis: set NEBIS_DEBUG=1 to see the stack trace\n')
  writeJsonError(`${code}${message}`, exitCode)
  process.exit(exitCode)
}

export function out(value: unknown, asJson: unknown, raw: unknown = undefined): void {
  if (asJson) process.stdout.write(JSON.stringify(value, null, 2) + '\n')
  else process.stdout.write(String(raw ?? JSON.stringify(value, null, 2)) + '\n')
}

/** The resolved team state attached to a config by `applyTeamPolicy`. */
export interface TeamProblem {
  code?: string
  path?: string
  detail?: string
}

export interface TeamStateLike {
  teamMode: boolean
  valid: boolean
  root: string | null
  manifest: unknown
  policy: unknown
  effectivePolicy: unknown
  policyHash: string | null
  replayPolicyHash?: string
  problems: unknown[]
  source: string | null
  team: unknown
  [key: string]: unknown
}

function loadConfigWithTeam(cwd: string, home: string, env: NodeJS.ProcessEnv) {
  const { __sources, ...raw } = resolveConfig({ cwd, home })
  const teamState: TeamStateLike = resolveTeamMode({ cwd, home, env, config: raw })
  const config = applyTeamPolicy(raw, teamState) as ResolvedConfig
  return { config, teamState }
}

export function loadConfig(cwd: string, home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
  return loadConfigWithTeam(cwd, home, env).config
}

/**
 * Resolve the scope, store root and merged config together.
 *
 * Commands used to hand-write `resolvedScope` + `loadConfig` + `layout(...).root`
 * in different orders; one helper keeps the project/home guard and config
 * precedence identical everywhere.
 */
export interface ResolvedContext {
  scope: string
  root: string
  config: ResolvedConfig
  teamState: TeamStateLike
  cwd: string
  home: string
}

export function resolveContext(
  { flags = {}, cwd = process.cwd(), home = os.homedir(), env = process.env }: {
    flags?: CliFlags
    cwd?: string
    home?: string
    env?: NodeJS.ProcessEnv
  } = {},
): ResolvedContext {
  const scope = resolvedScope(flags, cwd)
  const { config, teamState } = loadConfigWithTeam(cwd, home, env)
  return { scope, root: scopeRoot(scope, { cwd, home }), config, teamState, cwd, home }
}

/** Process exit codes shared by commands that report a partial failure. */
export const EXIT_CODES = {
  OK: 0,
  FAILURE: 1,
  USAGE: 2,
  REFUSED: 3,
  ALREADY_SETTLED: 4,
  PARTIAL: 5,
}

/**
 * Emit a final payload and exit code in one place.
 *
 * For commands that still print a structured result on failure (export,
 * adapters, gc, usage), `error` is folded into the same `{error, code}` JSON
 * envelope `die` uses, so a non-zero exit and `--json` always agree.
 */
export function finish(
  value: unknown,
  asJson: unknown,
  raw: unknown,
  { code = EXIT_CODES.OK, error = null, errorCode = null }: { code?: number; error?: unknown; errorCode?: string | null } = {},
): unknown {
  let payload: unknown = value
  if (error !== null && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const resolved = errorCode ?? errorCodeFor(error, code)
    payload = {
      ...payload,
      error,
      code,
      ...(resolved ? { errorCode: resolved } : {}),
    }
  }
  out(payload, asJson, raw)
  if (code !== EXIT_CODES.OK) process.exitCode = code
  return payload
}

export function assertProjectDirectory(scope: string, cwd: string) {
  if (scope !== 'project') return
  const home = os.homedir()
  // Compare discovered roots, so /var vs /private/var (or a symlinked home)
  // cannot smuggle the user store in as a project.
  if (discoverProjectRoot(cwd, { home }) === discoverProjectRoot(home, { home })) {
    die('refusing project scope in the home directory (it is the user scope); run from a project directory or use --scope user', 2)
  }
}

export function resolvedScope(flags: { scope?: string }, cwd: string): string {
  if (flags.scope) {
    // The team level is a read-only source owned by someone else; it has no
    // store to write a proposal, a counter or a memory row into.
    if (flags.scope === 'team') die('the team source is read-only; nothing writes to it', 2)
    if (!['project', 'user'].includes(flags.scope)) die(`invalid --scope: ${flags.scope}`, 2)
    assertProjectDirectory(flags.scope, cwd)
    return flags.scope
  }
  return defaultWriteScope({ cwd })
}
