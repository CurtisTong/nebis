/**
 * `hook` and `record` command implementations.
 *
 * The host-facing entry points: `cmdHook` swallows every failure so a host
 * turn is never blocked, and `cmdRecord`/`ingestRecord` advance the counter
 * and reflection batch shared with the hook path.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { allAdapters, getAdapter } from './adapters.js'
import { translateHook } from './hook.js'
import { INDEX_SKILL, MEMORY_SKILL } from './export.js'
import { RecordError, decideTrigger, isLearnable, normalize, summarize } from './record.js'
import { defaultWriteScope, discoverProjectRoot, findProjectRoot } from './scope.js'
import { SKILL_NAME } from './validate.js'
import { appendUsage, appendQueue, bumpCounter, layout, recordDroppedTurn, readBatch, readCounter, readQueueSince, resetCounter, writeBatch, withStoreLock } from './store.js'
import { nowIso, oneLine, sha256, shortSessionId } from './util.js'
import { KERNEL_ROOT, die, loadConfig, out, resolvedScope } from './cli-core.js'
import { exposureKey, projectDigest } from './exposure-key.js'
import { recordDecision } from './decisions.js'
import { promptContext } from './recall.js'
import { configErrors } from './views.js'
import { readStdin } from './cli-stdin.js'
import { newBatchId } from './commands-reflect.js'
import { evaluatePreToolUse, recordGuardEvent } from './pre-tool-guard.js'
import type { HookTranslation } from './hook.js'
import type { NormalizedRecord, TriggerDecision } from './record.js'
import type { QueueRecord, StoreError, UsageRecord } from './store.js'
import type { CliFlags } from './types.js'

/** The scope a hook may write to, or the reason it writes nowhere. */
type HookScopeChoice = { error: string } | { scope: string }

interface HookToolInput {
  file_path?: unknown
  filePath?: unknown
  [key: string]: unknown
}

interface HookToolResponse {
  is_error?: unknown
  isError?: unknown
  [key: string]: unknown
}

/** A native hook payload as a host emits it; fields are untrusted. */
interface HookPayload {
  tool_name?: unknown
  toolName?: unknown
  tool_input?: HookToolInput
  toolInput?: HookToolInput
  tool_response?: HookToolResponse
  toolResponse?: HookToolResponse
  session_id?: unknown
  sessionId?: unknown
  error?: unknown
  task_id?: unknown
  taskId?: unknown
  turn_id?: unknown
  turnId?: unknown
  hook_event_name?: unknown
  hookEventName?: unknown
  prompt?: unknown
  [key: string]: unknown
}

interface IngestResult {
  queued: boolean
  scope: string
  summary: string
  reflect: boolean
  reason: string
  counter: number
  batch: string | null
  reflectionDue: boolean
  warnings: string[]
}

type HookSkip = (reason: string, detail?: string) => void

/** A hook whose command is not on PATH fails silently — the exact failure
 *  mode this tool exists to make visible. */
/**
 * The scope a hook should write to, or a reason not to write at all.
 *
 * `resolvedScope` and `assertProjectDirectory` call `die`, which for a `hook`
 * means a non-zero exit — and Claude Code reads exit 2 on a `Stop` hook as
 * "block the conversation". So a wired `--scope project` fired from the home
 * directory would interrupt the user because of a configuration detail. The
 * hook asks for a reason instead and skips quietly.
 */
function hookScope(flags: CliFlags, cwd: string): HookScopeChoice {
  if (flags.scope) {
    if (flags.scope === 'team') return { error: 'team-scope-is-read-only' }
    if (!['project', 'user'].includes(flags.scope)) return { error: 'invalid-scope' }
    if (flags.scope === 'project') {
      const home = os.homedir()
      if (discoverProjectRoot(cwd, { home }) === discoverProjectRoot(home, { home })) {
        return { error: 'project-scope-in-home' }
      }
    }
    return { scope: flags.scope }
  }
  return { scope: defaultWriteScope({ cwd }) }
}

/**
 * Shared by `record` (normalized input) and `hook` (native input). It is the
 * only place the counter and the durable reflection batch are advanced, so the
 * two entry points cannot drift.
 */
/**
 * Which project a record belongs to.
 *
 * A project store holds one project, so the label is that store — not wherever
 * the payload says the turn ran. Filing a record into `repo`'s store while
 * labelling it `other` makes the queue file contradict itself, and any later
 * grouping by `project` would follow the wrong one. The user store is different:
 * it aggregates every repository, so there the payload's project is the useful
 * provenance and is kept.
 */
function projectLabel(scope: string, record: NormalizedRecord, cwd: string): string | null {
  // NEBIS-013: project provenance is derived from the trusted runtime `cwd`
  // (canonicalised via realpath + git/store root discovery), never from
  // untrusted payload fields. For a user-scope plugin invoked from outside any
  // repository (e.g. DSH from $HOME), `record.cwd` already holds the validated
  // plugin origin.
  const rootOf = (where: string) => {
    const root = findProjectRoot(where, { home: os.homedir() })
    return root ? path.basename(root) : null
  }
  const fromRuntime = rootOf(cwd)
  if (scope === 'project' || fromRuntime !== null) return fromRuntime
  return record.source === 'plugin' ? rootOf(record.cwd) : null
}

function ingestRecord(scope: string, record: NormalizedRecord, cwd: string, { lockTimeoutMs }: { lockTimeoutMs?: number } = {}): IngestResult {
  return withStoreLock(scope, () => {
  // A torn counter is derived state, not history: the queue already holds the
  // record. `bumpCounter` rewrites the file whole, so reading it tolerantly here
  // both keeps the front door open and heals it.
  const counterProblems: StoreError[] = []
  const before = readCounter(scope, { cwd, onError: (err) => counterProblems.push(err) })

  // The window is a time range across day files, not today's filename, so a
  // failure at 23:50 is not lost when the date rolls over.
  const sinceMs = new Date(before.since ?? 0).getTime()
  const since = Number.isFinite(sinceMs) ? sinceMs : 0
  // A torn queue file is skipped rather than fatal: `record` is the loop's front
  // door, and one bad line in an old day must not stop new turns being recorded.
  const queueProblems: StoreError[] = []
  const priorWindow = readQueueSince(scope, since, {
    cwd,
    onError: (err) => queueProblems.push(err),
  })
  // One task is one session, whatever granularity the adapter reports at. A
  // session-end hook writes one record per session while a turn hook writes one
  // per turn, and opencode's `session.idle` can fire several times for the same
  // session: counting records made N_TASKS five sessions on Claude and five
  // turns on ZCode, so the same threshold meant different amounts of work.
  const isNewSession = !priorWindow.some(
    (row) => typeof row?.session === 'string' && row.session === record.session,
  )

  appendQueue(scope, record, { cwd })
  const counter = isNewSession ? bumpCounter(scope, { cwd }) : before
  // `normalize` fills the fields a queue row needs; the row is written and read
  // back as a `QueueRecord` in every other path.
  const queueRecord = record as unknown as QueueRecord
  const windowRecords: QueueRecord[] = isNewSession ? [...priorWindow, queueRecord] : priorWindow
  const hasLearnableInWindow = windowRecords.some(isLearnable)
  const config = loadConfig(cwd)
  const configuredN = Number(config.N_TASKS)
  const n = Number.isInteger(configuredN) && configuredN > 0 ? configuredN : 5
  const batchProblems: StoreError[] = []
  const openBatch = readBatch(scope, { cwd, onError: (err) => batchProblems.push(err) })

  let decision: TriggerDecision
  let batchId: string | null = openBatch?.id ?? null
  if (openBatch) {
    // Do not open a second batch while one is waiting for a fresh session.
    decision = { reflect: false, reason: `batch-open(${openBatch.id})`, counter: counter.n }
  } else {
    decision = isNewSession
      ? decideTrigger(record, before, { n, hasLearnableInWindow })
      : {
          // A second record for a session already counted is not a second task.
          // It is still queued (the window needs every row) and still updates
          // nothing else.
          reflect: false,
          reason: `same-session(${oneLine(record.session)})`,
          counter: before.n ?? 0,
        }
    if (decision.reflect) {
      // Write the batch before resetting the counter: a crash leaves either
      // "batch + old counter" (retryable) or the batch; never a lost window.
      const batch = writeBatch(
        scope,
        {
          id: newBatchId(),
          created: nowIso(),
          reason: decision.reason,
          since: before.since ?? null,
          records: windowRecords,
          attempts: 0,
        },
        { cwd },
      )
      resetCounter(scope, { cwd })
      batchId = batch.id
      // The counter is gone, so reporting the pre-reset value described a file
      // state that no longer existed.
      decision.counter = 0
    } else if (decision.reset) {
      resetCounter(scope, { cwd })
      decision.counter = 0
    }
  }

  return {
    queued: true,
    scope,
    summary: summarize(record),
    reflect: decision.reflect,
    reason: decision.reason,
    counter: decision.counter,
    batch: batchId,
    reflectionDue: Boolean(openBatch) || decision.reflect,
    // The record is already queued at this point, so a torn batch file must not
    // turn into a failed ingest the caller might retry (duplicating the row).
    warnings: [
      // The thresholds that decide `reflect` come from config. A file that does
      // not parse falls back to the defaults, so the decision below may not be
      // the one the operator configured — say so where the decision is reported.
      ...configErrors(cwd).map(
        (item) => `${oneLine(item.file)} does not parse; thresholds are at their defaults for this decision`,
      ),
      ...counterProblems.map(
        (err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); the reflection counter restarted at 0`,
      ),
      ...queueProblems.map(
        (err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); its rows are not counted here`,
      ),
      ...batchProblems.map((err) => `${oneLine(err.file)} could not be read (${oneLine(err.message)}); treated as no open batch`),
    ],
  }
  }, { cwd, timeoutMs: lockTimeoutMs })
}

export async function cmdRecord(flags: CliFlags, cwd: string) {
  const scope = resolvedScope(flags, cwd)
  const adapter = flags.tool ? getAdapter(flags.tool, { cwd, kernelRoot: KERNEL_ROOT }) : null
  if (flags.tool && !adapter)
    die(
      `unknown --tool: ${flags.tool} (known: ${allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => a.id).join(', ')})`,
      2,
    )

  // `native-hook` is the one label the kernel can stand behind, because the hook
  // path parsed the payload itself. `record` is an outside caller; letting it
  // claim that level would make the distinction meaningless.
  if (flags.source === 'native-hook') {
    die('--source native-hook is written by `nebis hook`; `record` takes plugin or agent', 2)
  }
  if (flags.source === 'human') {
    die('--source human is written by `nebis add` or `nebis import`; `record` takes plugin or agent', 2)
  }

  const text = await readStdin()
  if (!text) die('record expects a JSON object on stdin', 2)

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    die('stdin is not valid JSON', 2)
  }

  let record: NormalizedRecord
  try {
    record = normalize(raw, { tool: adapter?.id ?? 'unknown', cwd, source: flags.source })
  } catch (err) {
    if (err instanceof RecordError) die(err.message, 2)
    throw err
  }
  record.project = projectLabel(scope, record, cwd)

  const result = ingestRecord(scope, record, cwd)
  const suffix = result.batch ? `  batch=${result.batch}` : ''
  out(result, flags.json, `queued  ${result.summary}  ->  reflect=${result.reflect} (${result.reason})${suffix}`)
}

export function reportHookSkip(json: boolean | undefined, reason: string, detail: string = '') {
  if (process.env.NEBIS_DEBUG === '1') {
    process.stderr.write(`nebis: hook skipped: ${oneLine(reason)}${detail ? ` ${oneLine(detail)}` : ''}\n`)
  }
  if (json) out({ queued: false, reason }, true)
}

export async function cmdHook(flags: CliFlags, cwd: string) {
  // A hook runs inside another tool's lifecycle. Claude Code treats exit code 2
  // on a Stop hook as "block the conversation, continue it", so any failure here
  // — an old wired command, a malformed payload, a read-only store — must never
  // leave a non-zero status. Everything is reported on stderr only when
  // NEBIS_DEBUG=1; the host's turn is never affected.
  //
  // The scope is resolved here, not inside `hookInner`, so a skipped turn can
  // name the store it failed to write to.
  const scopeChoice = hookScope(flags, cwd)
  const dropScope = (() => {
    if ('scope' in scopeChoice) return scopeChoice.scope
    try {
      // `--scope project` from the home directory is the common refusal; the
      // store that would have been used is the user one.
      return defaultWriteScope({ cwd })
    } catch {
      return null
    }
  })()

  const skip: HookSkip = (reason, detail = '') => {
    // A skipped turn is a turn the kernel did not record. Staying quiet on the
    // host's streams is right; staying quiet in the store was not — three
    // dropped turns used to leave nothing behind for `doctor` to find.
    // `empty-payload` is the exception: there was no turn to record.
    if (reason !== 'empty-payload') {
      // `recordDroppedTurn` ignores every scope other than project/user, including null.
      recordDroppedTurn(dropScope as string, { tool: flags.tool ?? null, reason, detail }, { cwd })
    }
    reportHookSkip(flags.json, reason, detail)
  }

  try {
    return await hookInner(flags, cwd, skip, scopeChoice)
  } catch (err) {
    // Nothing may escape: an unexpected throw would leave a non-zero status and
    // the host would treat this as a blocked turn.
    const failure = err as NodeJS.ErrnoException
    return skip('hook-failed', failure?.code ?? failure?.message)
  }
}

// PostToolUse 只记录已成功打开、且真实路径属于当前存储的技能正文。命中列表不算读取。
async function observedSkillRead(raw: HookPayload, scope: string, tool: string, cwd: string) {
  const input = raw.tool_input ?? raw.toolInput
  const response = raw.tool_response ?? raw.toolResponse
  const sessionId = raw.session_id ?? raw.sessionId
  const file = input?.file_path ?? input?.filePath
  if ((raw.tool_name ?? raw.toolName) !== 'Read' || raw.error || response?.is_error || response?.isError ||
      typeof sessionId !== 'string' || !sessionId.trim() || typeof file !== 'string' || path.basename(file) !== 'SKILL.md') return false
  const name = path.basename(path.dirname(file))
  if (!SKILL_NAME.test(name) || name === INDEX_SKILL || name === MEMORY_SKILL) return false
  const expected = path.join(layout(scope, { cwd }).skills, name, 'SKILL.md')
  try {
    if (!fs.statSync(expected).isFile() || fs.realpathSync(expected) !== fs.realpathSync(path.resolve(cwd, file))) return false
  } catch {
    return false
  }
  // 版本绑定到实际打开过的正文，供曝光和读取归因核对。
  const version = sha256(fs.readFileSync(expected, 'utf8')).slice(0, 12)
  const row: UsageRecord = { ts: nowIso(), scope, tool, source: 'native-hook', kind: 'skill', name, version, session: shortSessionId(sessionId), projectHash: projectDigest(cwd) }
  const key = exposureKey(tool, sessionId, cwd)
  const rawTaskId = raw.task_id ?? raw.taskId
  const rawTurnId = raw.turn_id ?? raw.turnId
  if ((key && rawTaskId) || rawTurnId) {
    const { explicitTaskKey, turnDigest } = await import('./boundaries.js')
    const id = key && explicitTaskKey(key, rawTaskId)
    const turn = turnDigest(rawTurnId)
    if (id) row.taskId = id
    if (turn) row.turn = turn
  }
  withStoreLock(scope, () => appendUsage(scope, row, { cwd }), { cwd, timeoutMs: 0 })
  return true
}

async function hookInner(flags: CliFlags, cwd: string, skip: HookSkip, scopeChoice: HookScopeChoice) {
  if ('error' in scopeChoice) return skip(scopeChoice.error)
  const scope = scopeChoice.scope

  if (!flags.tool) return skip('missing-tool')
  const adapter = getAdapter(flags.tool, { cwd, kernelRoot: KERNEL_ROOT })
  if (!adapter) return skip('unknown-tool', flags.tool)
  const tool = adapter.id

  let text: string
  try {
    text = await readStdin()
  } catch (err) {
    return skip('stdin-unreadable', (err as Error).message)
  }
  if (!text) return skip('empty-payload')

  let raw: HookPayload
  try {
    raw = JSON.parse(text)
  } catch {
    return skip('payload-not-json')
  }

  const event = raw?.hook_event_name ?? raw?.hookEventName
  if (event === 'PreToolUse') {
    // SPEC-40: deterministic offline guard. It runs before translation and
    // never falls through to the record pipeline.
    const evaluation = evaluatePreToolUse(raw, {
      scope,
      cwd,
      home: os.homedir(),
      config: loadConfig(cwd),
    })
    if (evaluation.decision === 'deny' || evaluation.decision === 'ask') {
      recordGuardEvent(layout(scope, { cwd }).root, evaluation, {
        session: raw.session_id ?? raw.sessionId,
        home: os.homedir(),
        host: tool,
        projectId: projectDigest(cwd),
      })
    }
    if (flags.json) {
      out(evaluation, true)
    } else if (evaluation.decision !== 'allow' && evaluation.hookSpecificOutput) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: evaluation.hookSpecificOutput }) + '\n')
    }
    return
  }
  const capabilities = adapter.capabilities ?? {}
  if (capabilities.skillRead && event === 'PostToolUse') {
    const read = await observedSkillRead(raw, scope, tool, cwd)
    if (flags.json) out({ queued: false, reason: read ? 'skill-read' : 'not-managed-skill' }, true)
    return
  }
  const submitted = event === 'UserPromptSubmit' && capabilities.promptSubmit === true
  if (submitted) {
    // stdout 属于宿主协议；--json 仅用于离线诊断，不能把查询内容也写进去。
    if (!flags.json) {
      const session = raw.session_id ?? raw.sessionId
      const now = Date.now()
      const { observeTask } = await import('./boundaries.js')
      const task = observeTask(scope, cwd, { tool, session, now, prompt: raw.prompt,
        taskId: raw.task_id ?? raw.taskId, turnId: raw.turn_id ?? raw.turnId })
      let decision: { reason: string; skipped: Record<string, number> } | null = null
      const key = exposureKey(tool, session, cwd)
      const rendered = promptContext(raw.prompt, scope, cwd, loadConfig(cwd),
        key && { ...key, taskId: task?.id ?? null }, now, (result) => { decision = result.decision })
      recordDecision(scope, cwd, task, now, decision)
      if (rendered) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: rendered.text } }) + '\n')
    }
    // 只有声明 promptIngest 的宿主才把提示提交继续采集为记录；其余宿主只注入上下文。
    if (!capabilities.promptIngest) return flags.json ? out({ queued: false, reason: 'prompt-only' }, true) : undefined
  }

  let translated: HookTranslation | null
  try {
    translated = translateHook(raw, { tool, cwd, kernelRoot: KERNEL_ROOT })
  } catch (err) {
    return skip('translation-failed', (err as Error).message)
  }

  if (submitted && (!translated || !readQueueSince(scope, 0, { cwd, onError: () => {} }).some((row) =>
    row.tool === tool && row.source === 'native-hook' && row.session === translated.session &&
    (scope === 'project' || row.cwd === translated.cwd)))) {
    if (flags.json) out({ queued: false, reason: 'prompt-only' }, true)
    return
  }
  if (!translated) return skip('unsupported-event')
  let record: NormalizedRecord
  try {
    record = normalize(translated, { tool, cwd, source: 'native-hook' })
  } catch (err) {
    if (err instanceof RecordError) return skip('invalid-record', err.message)
    return skip('normalize-failed', (err as Error).message)
  }
  record.project = projectLabel(scope, record, cwd)
  if (capabilities.taskIds) {
    if (['Stop', 'SessionEnd', 'PostToolUseFailure'].includes(event as string)) record.event = event as string
    const key = exposureKey(tool, raw.session_id ?? raw.sessionId, cwd)
    const rawTaskId = raw.task_id ?? raw.taskId
    const rawTurnId = raw.turn_id ?? raw.turnId
    if ((key && rawTaskId) || rawTurnId) {
      const { explicitTaskKey, turnDigest } = await import('./boundaries.js')
      const id = key && explicitTaskKey(key, rawTaskId)
      const turn = turnDigest(rawTurnId)
      if (id) record.taskId = id
      if (turn) record.turn = turn
    }
  }

  let result: IngestResult
  try {
    // A hook cannot wait: if another writer holds the store, this turn is
    // dropped rather than stalling the host. `record` (the plugins' entry
    // point) keeps the normal window.
    // No wait at all: a hook runs inside the host's turn, and the lock's retry
    // backoff is `Atomics.wait` — which on a throttled process has been measured
    // returning after 47 seconds instead of 10ms. A hook that waits on a timer can
    // therefore stall the turn it is supposed to be invisible to. One attempt, then
    // skip; a dropped turn is recorded (`hook:dropped`) and reported by `doctor`, so
    // the trade is visible rather than silent.
    result = ingestRecord(scope, record, cwd, { lockTimeoutMs: 0 })
  } catch (err) {
    // A locked or read-only store is the classic case: the tool keeps working,
    // this turn is simply not recorded.
    const failure = err as NodeJS.ErrnoException
    return skip('ingest-failed', failure.code ?? failure.message)
  }
  if (flags.json) out(result, true)
}
