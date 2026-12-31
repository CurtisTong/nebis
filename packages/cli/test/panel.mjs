#!/usr/bin/env node
/**
 * The DSH panel, both halves, without a Host and without a browser.
 *
 * The Host half is exercised with its two outside edges injected (`run`, `watch`),
 * which is the only way to assert the properties that matter: that a second poll
 * at the same revision starts no process, that a ref from the browser cannot
 * become a kernel flag, and that unloading closes the watcher.
 *
 * The browser half is loaded through a fake module loader with a React stub, so
 * the real `client.js` runs — including its dictionaries — and the registrations
 * it makes can be inspected. What this cannot prove is that the page *looks*
 * right in a running GUI; that is reported as unverified rather than claimed.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { initScope, listProposals, writeProposal } from '../dist/store.js'
import { exampleAssetView } from '../dist/assets-ui.js'
import { apply } from '../../dsh/dist/index.js'
import { createPanel, createRootResolver, kernelEnv, runKernelJson, safeCaptureInput, safeLocale, safeRef, watchStore } from '../../dsh/dist/panel.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DSH = path.resolve(HERE, '..', '..', 'dsh')
const CLIENT = path.join(DSH, 'client.js')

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

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-panel-'))

/** A script the panel can spawn instead of the kernel, printing one document. */
function fakeKernel(name, { stdout, status = 0, hang = false }) {
  const file = path.join(sandbox, `${name}.mjs`)
  fs.writeFileSync(
    file,
    hang
      ? 'setTimeout(() => {}, 60000)\n'
      : `process.stdout.write(${JSON.stringify(stdout)})\nprocess.exit(${status})\n`,
  )
  return file
}

/**
 * What `fetch` answers with in a browser: a `Response` whose body is JSON.
 *
 * The page calls `response.json()`, so a stub that answers with a bare object
 * is not a stub of `fetch` — it is a stub of a `fetch` that always throws, and
 * a test built on one passes by never reaching its own assertions.
 */
function jsonResponse(body, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  )
}

process.stdout.write('\nnebis DSH panel\n\n')

/* ------------------------------------------------------------------ fenced refs */

check('a ref from the browser cannot become a kernel flag', () => {
  for (const good of ['p-20261210-101', 'nebis-memory', 'session-eaf1fd7f-56ac-4fba-b393-b6f9103357c3']) {
    assert(safeRef(good) === good, `refused a legal ref: ${good}`)
  }
  // A leading dash would be read as an option by the kernel even though spawn has
  // no shell: `nebis trace --force --json` is a different command.
  for (const bad of ['--force', '-x', 'p-1 --force', 'a b', '../memory.jsonl', '', null, 42, 'x'.repeat(200)]) {
    assert(safeRef(bad) === null, `accepted ${JSON.stringify(bad)}`)
  }
})

/* ------------------------------------------------------------- spawning the kernel */

await checkAsync('a JSON document from the kernel becomes a value, not a string', async () => {
  const script = fakeKernel('ok', { stdout: '{"format":"nebis.report","formatVersion":1}' })
  const run = runKernelJson({ command: process.execPath, commandArgs: [script] })
  const result = await run(['report'])
  assert(result.ok === true, `ok=${result.ok} error=${result.error}`)
  assert(result.value.format === 'nebis.report', JSON.stringify(result.value))
})

await checkAsync('a kernel refusal keeps its sentence and its exit code', async () => {
  const script = fakeKernel('refused', { stdout: '{"error":"no user store at /nowhere","code":2}', status: 2 })
  const result = await runKernelJson({ command: process.execPath, commandArgs: [script] })(['report'])
  assert(result.ok === false, 'a refusal was reported as success')
  // The panel renders this sentence; losing it leaves a blank screen with a number.
  assert(result.error === 'no user store at /nowhere', result.error)
  assert(result.code === 2, `code=${result.code}`)
})

await checkAsync('a command that prints nothing is a named failure, not an empty value', async () => {
  const script = fakeKernel('silent', { stdout: 'not json', status: 0 })
  const result = await runKernelJson({ command: process.execPath, commandArgs: [script] })(['report'])
  assert(result.ok === false, 'unparseable output became a value')
  assert(/without a JSON document/.test(result.error), result.error)
})

await checkAsync('a hung kernel is killed instead of holding the page', async () => {
  const script = fakeKernel('hang', { hang: true })
  const result = await runKernelJson({ command: process.execPath, commandArgs: [script], timeoutMs: 300 })(['report'])
  assert(result.ok === false, 'a hung kernel was reported as success')
  assert(/did not answer within/.test(result.error), result.error)
})

await checkAsync('a kernel that is not installed says which problem it is', async () => {
  const result = await runKernelJson({ command: 'nebis-not-installed-anywhere', commandArgs: [] })(['report'])
  assert(result.ok === false, 'a missing binary was reported as success')
  assert(/not on PATH/.test(result.error), result.error)
})

check('the DSH plugin hands its profile root to the kernel as a generic adapter path', () => {
  const profile = path.join(sandbox, 'profile-env')
  const root = path.join(profile, 'node_modules')
  const derived = kernelEnv({ DSH_PROFILE_DIR: profile })
  assert(derived.NEBIS_ADAPTER_PATHS === root, `NEBIS_ADAPTER_PATHS=${derived.NEBIS_ADAPTER_PATHS}`)
  // Existing entries are preserved and keep their priority; the profile root is appended.
  const withExisting = kernelEnv({ DSH_PROFILE_DIR: profile, NEBIS_ADAPTER_PATHS: '/opt/one:/opt/two' })
  assert(
    withExisting.NEBIS_ADAPTER_PATHS === ['/opt/one', '/opt/two', root].join(':'),
    `existing paths lost: ${withExisting.NEBIS_ADAPTER_PATHS}`,
  )
  // Already present: not duplicated.
  assert(kernelEnv(derived).NEBIS_ADAPTER_PATHS === derived.NEBIS_ADAPTER_PATHS, 'profile root was duplicated')
  // Without a profile the environment is passed through untouched.
  const plain = { HOME: '/tmp/plain' }
  assert(kernelEnv(plain) === plain, 'environment was changed without a DSH profile')
})

/* ---------------------------------------------------------------- the revision cache */

await checkAsync('a poll at the same revision spawns nothing, and a change refetches once', async () => {
  const calls = []
  let revision = 1
  let now = 1000
  let onBump = null
  let closed = false
  const panel = createPanel({
    run: async (args) => {
      calls.push(args.join(' '))
      return { ok: true, value: { format: 'nebis.report', marker: revision }, ms: 1 }
    },
    watch: (_dir, cb) => {
      onBump = cb
      return { watching: true, watchers: 3, close: () => (closed = true) }
    },
    resolveRoot: async () => '/tmp/fake-store',
    debounceMs: 0,
    now: () => now,
  })
  await panel.start()
  await tick()

  const first = await panel.report()
  assert(first.ok && first.value.marker === 1, JSON.stringify(first))
  assert(calls.length === 1, `calls=${calls.join(',')}`)

  // Two more polls at the same revision: the cached report, no process.
  now += 1000
  const second = await panel.report()
  assert(second.cached === true, 'a repeated poll spawned a kernel')
  assert(calls.length === 1, `calls=${calls.join(',')}`)

  // A change bumps the revision, and the next fetch is a new document.
  revision += 1
  onBump('change', 'memory.jsonl')
  await new Promise((resolve) => setTimeout(resolve, 5))
  now += 1000
  const third = await panel.report()
  assert(third.ok && third.value.marker === 2, `stale report after a change: ${JSON.stringify(third)}`)
  assert(calls.length === 2, `calls=${calls.join(',')}`)

  // The debounce is what turns one write's several events into one revision.
  panel.start()
  const before = panel.revision
  onBump('change', 'queue/2026-12-10.jsonl')
  onBump('change', 'queue/2026-12-10.jsonl')
  onBump('change', 'queue/2026-12-10.jsonl')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert(panel.revision === before + 1, `three events produced ${panel.revision - before} revisions`)

  const dispose = panel.start()
  dispose()
  assert(closed === true, 'the watcher was not closed on unload')
})

await checkAsync('an unload that lands mid-resolution leaves no watcher behind', async () => {
  // The resolver is a kernel spawn, so disposal can happen before it answers. A
  // watcher attached after that would be a handle nothing ever closes.
  let attachCalls = 0
  let closed = false
  const panel = createPanel({
    run: async () => ({ ok: true, value: { format: 'nebis.report' }, ms: 1 }),
    resolveRoot: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return '/tmp/late-store'
    },
    watch: () => {
      attachCalls += 1
      return { watching: true, watchers: 1, close: () => (closed = true) }
    },
  })
  const stop = panel.start()
  stop()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert(attachCalls === 0, `a watcher was attached after disposal (${attachCalls})`)
  assert(closed === false, 'the panel closed a watcher it never opened')
})

await checkAsync('the lock file does not look like a change', async () => {
  const seen = []
  const store = path.join(sandbox, 'watched-store')
  fs.mkdirSync(path.join(store, 'queue'), { recursive: true })
  const watcher = watchStore(store, (event, file) => seen.push(file))
  assert(watcher.watching === true, 'the watcher did not start on a real directory')
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  // macOS delivers a change made in the instant a watch is created unreliably,
  // and `fs.watch` has a latency of its own. What this check is about is the
  // lock filter, not how fast FSEvents is: let the watch settle, then write,
  // then wait for the first event rather than for a fixed time.
  await pause(150)
  // A real write bumps; the lock is the one name that must not. The lock is
  // written and removed twice, so that a watcher which dropped one event still
  // had the chance to report the other.
  fs.writeFileSync(path.join(store, 'queue', '2026-12-10.jsonl'), '{}\n')
  fs.writeFileSync(path.join(store, '.lock'), 'pid\n')
  fs.rmSync(path.join(store, '.lock'))
  await pause(60)
  fs.writeFileSync(path.join(store, '.lock'), 'pid\n')
  fs.rmSync(path.join(store, '.lock'))
  for (let waited = 0; waited < 3000 && seen.length === 0; waited += 50) await pause(50)
  // Long enough for a lock event to have arrived too, if it were going to.
  await pause(150)
  watcher.close()
  assert(seen.length > 0, 'a real write produced no event')
  assert(
    seen.every((file) => !String(file).endsWith('.lock')),
    `the lock was reported as a change: ${seen.join(', ')}`,
  )
})

await checkAsync('a throttled answer never claims to be the current revision', async () => {
  // Two reloads inside the throttle window share one spawn; the second answer is
  // the *older* document, and it must say so — otherwise the page records "I am
  // current" and stops asking.
  let now = 1000
  let onBump = null
  const panel = createPanel({
    run: async () => ({ ok: true, value: { format: 'nebis.report', marker: 'first' }, ms: 1 }),
    watch: (_dir, cb) => {
      onBump = cb
      return { watching: true, watchers: 1, close: () => {} }
    },
    resolveRoot: async () => '/tmp/fake-store',
    debounceMs: 0,
    now: () => now,
  })
  await panel.start()
  onBump('change', 'memory.jsonl')
  await new Promise((resolve) => setTimeout(resolve, 5))
  const fresh = await panel.report()          // spawns, revision 2
  assert(fresh.ok && fresh.revision === 2, JSON.stringify(fresh))
  onBump('change', 'memory.jsonl')            // revision 3
  await new Promise((resolve) => setTimeout(resolve, 5))
  const throttled = await panel.report()      // inside the 400ms window
  assert(throttled.throttled === true, JSON.stringify(throttled))
  assert(throttled.stale === true, 'a throttled answer claimed to be current')
  assert(throttled.revision === fresh.revision, `it claims revision ${throttled.revision}, describes ${fresh.revision}`)
  assert(throttled.targetRevision === 3, JSON.stringify(throttled))
  // Past the window, the same poll fetches the new revision.
  now += 1000
  const later = await panel.report()
  assert(later.cached !== true && later.revision === 3, JSON.stringify(later))
})

await checkAsync('one reload does not fork two kernels', async () => {
  let calls = 0
  let release = null
  const panel = createPanel({
    run: () =>
      new Promise((resolve) => {
        calls += 1
        release = () => resolve({ ok: true, value: { format: 'nebis.report' }, ms: 1 })
      }),
  })
  const first = panel.report()
  const second = panel.report()
  await tick()
  assert(calls === 1, `two concurrent polls spawned ${calls} kernels`)
  release()
  const [a, b] = await Promise.all([first, second])
  assert(a.ok && b.ok, 'a concurrent poll lost the answer')
})

await checkAsync('a language switch does not get the document of the language still being read', async () => {
  // Two reads overlap: the interface switches language while the first report
  // is still being produced. The second question is a different question, and
  // the sentences in the first document were written for another reader.
  const calls = []
  const releases = []
  const panel = createPanel({
    run: (args) => {
      calls.push(args.join(' '))
      return new Promise((resolve) => {
        releases.push(() => resolve({ ok: true, value: { format: 'nebis.report', locale: args.includes('zh') ? 'zh' : 'en' }, ms: 1 }))
      })
    },
    resolveRoot: async () => '/tmp/fake-store',
    watch: () => ({ watching: true, watchers: 1, close: () => {} }),
    debounceMs: 0,
  })
  await panel.start()
  const first = panel.report('zh')
  await tick()
  const second = panel.report('en')
  await tick()
  assert(calls.length === 2, `a second language shared the first spawn: ${calls.join(', ')}`)
  for (const release of releases) release()
  const [a, b] = await Promise.all([first, second])
  assert(a.ok && a.value.locale === 'zh', `the first reader got ${JSON.stringify(a)}`)
  assert(b.ok && b.value.locale === 'en', `the second reader got ${JSON.stringify(b)}`)
  // And the cache holds one of them under its own language, so the next read of
  // the other language is a spawn rather than the wrong document.
  const third = panel.report('zh')
  await tick()
  assert(calls.length === 3, `the other language's document was handed over: ${calls.join(', ')}`)
  for (const release of releases) release()
  assert((await third).value.locale === 'zh', 'the third read answered in another language')
})

await checkAsync('a failure in one language is not the answer for a reader in another', async () => {
  // The kernel writes its refusal for the reader who asked, so the failure of
  // one language is not what the other language is told — not even inside the
  // gap that keeps a broken install from forking a process per poll.
  const calls = []
  let now = 1000
  const panel = createPanel({
    run: async (args) => {
      calls.push(args.join(' '))
      return { ok: false, error: args.includes('zh') ? '存储库读不了' : 'the store could not be read', code: 2, ms: 1 }
    },
    now: () => now,
  })
  const first = await panel.report('zh')
  assert(first.ok === false && first.error === '存储库读不了', JSON.stringify(first))
  now += 50
  const again = await panel.report('zh')
  assert(again.throttled === true && calls.length === 1, `a failing kernel was retried inside the gap: ${calls.join(', ')}`)
  const other = await panel.report('en')
  assert(other.ok === false && other.error === 'the store could not be read', JSON.stringify(other))
  assert(calls.length === 2, `the other language's failure was handed over: ${calls.join(', ')}`)
})

await checkAsync('a rejected ref is answered without spawning anything', async () => {
  const calls = []
  const panel = createPanel({ run: async (args) => (calls.push(args.join(' ')), { ok: true, value: {} }) })
  const answer = await panel.trace('--force')
  assert(answer.ok === false && answer.code === 400, JSON.stringify(answer))
  assert(calls.length === 0, `a rejected ref reached the kernel: ${calls.join(',')}`)
  await panel.trace('p-20261210-101')
  assert(calls[0] === 'trace p-20261210-101', calls[0])
})

await checkAsync('the routes answer with the envelope the client unwraps', async () => {
  const panel = createPanel({
    run: async (args) =>
      args[0] === 'trace'
        ? { ok: true, value: { format: 'nebis.trace', kind: 'proposal', ref: args[1] }, ms: 1 }
        : args[0] === 'explain'
          ? { ok: true, value: { format: 'nebis.explain', kind: 'proposal', ref: args[1] }, ms: 1 }
          : { ok: true, value: { format: 'nebis.report' }, ms: 1 },
    resolveRoot: async () => '/tmp/fake-store',
    watch: () => ({ watching: true, watchers: 1, close: () => {} }),
  })
  const routes = panel.routes()
  const revisionResponse = await routes['/api/nebis/revision']()
  const revision = await revisionResponse.json()
  assert(revision.ok === true && revision.value.revision === 1, JSON.stringify(revision))
  const reportResponse = await routes['/api/nebis/report']()
  const report = await reportResponse.json()
  assert(report.ok === true, JSON.stringify(report))
  const ok = new Request('http://host/api/nebis/trace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ref: 'p-20261210-101' }),
  })
  const traced = await routes['/api/nebis/trace'](ok)
  assert(traced.status === 200, `status=${traced.status}`)
  const body = await traced.json()
  assert(body.ok === true && body.value.ref === 'p-20261210-101', JSON.stringify(body))
  // A malformed body is a bad request, not a 200 with an empty chain.
  const bad = new Request('http://host/api/nebis/trace', { method: 'POST', body: 'not json' })
  const badResponse = await routes['/api/nebis/trace'](bad)
  assert(badResponse.status === 400, 'a non-JSON body was accepted')
  // The explanation route answers the same envelope, and asks the kernel for the
  // command the terminal would run — with the same id fence.
  const asked = await routes['/api/nebis/explain'](
    new Request('http://host/api/nebis/explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'p-20261210-101', locale: 'zh' }),
    }),
  )
  assert(asked.status === 200, `status=${asked.status}`)
  const explained = await asked.json()
  assert(explained.ok === true && explained.value.format === 'nebis.explain', JSON.stringify(explained))
  const fenced = await routes['/api/nebis/explain'](
    new Request('http://host/api/nebis/explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '--force' }),
    }),
  )
  assert(fenced.status === 400, 'an id that is not a proposal id was accepted')
})

await checkAsync('the store root is asked of the kernel once, and remembered', async () => {
  let calls = 0
  let now = 0
  const resolve = createRootResolver({
    scope: 'user',
    now: () => now,
    run: async () => {
      calls += 1
      return {
        ok: true,
        value: { scopes: [{ scope: 'project', root: '/tmp/repo/.nebis', exists: false }, { scope: 'user', root: '/tmp/home/.nebis', exists: true }] },
      }
    },
  })
  assert((await resolve()) === '/tmp/home/.nebis', 'the user store was not chosen')
  now += 100000
  assert((await resolve()) === '/tmp/home/.nebis', 'the cached root was not reused')
  assert(calls === 1, `status was spawned ${calls} times`)

  // A store that does not exist yet: retry is throttled rather than per poll.
  let missing = 0
  now = 0
  const retrying = createRootResolver({
    scope: 'user',
    now: () => now,
    run: async () => (missing += 1, { ok: true, value: { scopes: [{ scope: 'user', root: '/tmp/x', exists: false }] } }),
  })
  await retrying()
  await retrying()
  await retrying()
  assert(missing === 1, `an absent store was asked ${missing} times in one window`)
  now += 20000
  await retrying()
  assert(missing === 2, 'the retry never happened')
})

await checkAsync('Web 宿主注册十个面板路由，含资产库、捕获与独立的快捷操作入口', async () => {
  // The registration path itself, with a Cordis-shaped context: `inject` hands the
  // callback a scoped context only when `connection` is present, which is what
  // makes the panel optional for a composition without a browser.
  const routes = []
  const effects = []
  const ctx = {
    on() {},
    inject(deps, callback) {
      if (deps.includes('llm')) {
        assert(deps.includes('agentDefaultModel'), '复盘需使用宿主所选模型')
        return () => {}
      }
      assert(deps.includes('connection'), `the panel does not declare its dependency: ${deps.join(',')}`)
      callback({
        effect(fn, label) {
          const dispose = fn()
          effects.push({ label, dispose })
          return dispose
        },
        connection: {
          fetch: {
            register(route) {
              routes.push(route)
              return () => {}
            },
          },
        },
      })
      return () => {}
    },
  }
  apply(ctx, { command: 'nebis-not-installed-anywhere', panel: { enabled: true } })

  assert(routes.length === 10, `registered ${routes.length} route(s)`)
  const paths = routes.map((route) => route.path).sort()
  assert(
    paths.join(',') ===
      '/api/nebis/action,/api/nebis/assets,/api/nebis/capture,/api/nebis/explain,/api/nebis/proposal,/api/nebis/report,/api/nebis/revision,/api/nebis/shortcut,/api/nebis/team,/api/nebis/trace',
    JSON.stringify(paths),
  )
  for (const route of routes) {
    // POST only: a write method on a read route would widen what the page can do.
    assert(route.methods.length === 1 && route.methods[0] === 'POST', `${route.path} answers ${route.methods.join(',')}`)
    assert(route.requestBody === 'buffered', `${route.path} reads its body as ${route.requestBody}`)
    assert(typeof route.fetch === 'function', `${route.path} has no handler`)
  }
  assert(effects.some((row) => /store watcher/.test(row.label)), 'no watcher effect was installed')

  // With no kernel on PATH the panel must not throw into the Host: it answers with
  // the sentence a person needs, which is what the page renders.
  const revision = routes.find((route) => route.path.endsWith('/revision'))
  const response = await revision.fetch(new Request('http://host/api/nebis/revision', { method: 'POST', body: '{}' }))
  const payload = await response.json()
  assert(payload.ok === true, JSON.stringify(payload))
  assert(typeof payload.value.revision === 'number', JSON.stringify(payload.value))
  const report = routes.find((route) => route.path.endsWith('/report'))
  const reportPayload = await (await report.fetch(new Request('http://host/api/nebis/report', { method: 'POST', body: '{}' }))).json()
  assert(reportPayload.ok === false, `a missing kernel was reported as success: ${JSON.stringify(reportPayload)}`)
  assert(/not on PATH/.test(reportPayload.error), reportPayload.error)

  // `panel.enabled: false` must register nothing at all.
  const quiet = []
  apply({ on() {}, inject: (_deps, callback) => callback({ effect: (fn) => fn(), connection: { fetch: { register: (route) => quiet.push(route) } } }) }, { panel: { enabled: false } })
  assert(quiet.length === 0, `a disabled panel registered ${quiet.length} route(s)`)
})

/* ---------------------------------------------------------------- the browser half */

const REACT_STUB = {
  createElement: (...args) => ({ $$element: args }),
  Fragment: 'fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useMemo: (factory) => factory(),
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
}

function loadClient() {
  let registration = null
  const sandboxGlobal = {
    window: {
      __ModuleLoader__: {
        load: (entry) => {
          registration = entry
        },
      },
    },
    fetch: () => Promise.reject(new Error('no network in this test')),
    document: { visibilityState: 'visible' },
  }
  const module = { exports: {} }
  const source = fs.readFileSync(CLIENT, 'utf8')
  // The bundle is a registration side effect; evaluating it in a function scope
  // with a fake global is exactly what the browser loader does, one step earlier.
  const run = new Function('window', 'fetch', 'document', 'module', `${source}\n`)
  run(sandboxGlobal.window, sandboxGlobal.fetch, sandboxGlobal.document, module)
  assert(registration !== null, 'the client never registered itself')
  return registration
}

function fakeContext() {
  const effects = []
  const registrations = []
  const dictionaries = {}
  let bound = null
  const ctx = {
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
    locale: {
      register(namespace, dicts) {
        dictionaries[namespace] = dicts
        return () => delete dictionaries[namespace]
      },
      bind(namespace) {
        bound = namespace
        return (key) => dictionaries[namespace]?.en?.[key] ?? key
      },
    },
    slots: {
      inject(owner, callback) {
        registrations.push({ owner })
        return callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  return { ctx, effects, registrations, dictionaries, bound: () => bound }
}

/**
 * The page, mounted against a scripted Host.
 *
 * `routes` maps a route's last segment to a function of the parsed request body
 * that returns the document the Host would answer with; every request is
 * recorded in `requests`. React is a stub that renders a function component by
 * calling it, which is enough to drive the page's own state and to read what it
 * would paint — the order of the page, the words on it, the controls and what
 * they do. `timers` collects the page's own `setTimeout` calls, so a test that
 * cares about the poll loop can step it; `effects` collects its effects, so a
 * test that does not can leave them unrun.
 */
function mountPage({
  routes = {},
  locale = 'en',
  report = null,
  meta = { revision: 1, watching: true },
  page = 'inbox',
  timers = null,
  effects = [],
  // Folded sections are folded by state this stub never changes; `open`
  // starts them open so the tests can read what is inside.
  open = false,
  // The document the page runs in. A test that checks where focus lands
  // hands in one whose `getElementById` answers with its own nodes.
  document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
} = {}) {
  const requests = []
  const react = {
    // `children` also goes into props, the way React does it: the page's own
    // components read `props.children`, and a stub that dropped it would hide a
    // whole section from every test.
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => [open ? true : typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => effects.push(fn),
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  let registration = null
  const source = fs.readFileSync(CLIENT, 'utf8')
  new Function('window', 'fetch', 'document', 'setTimeout', 'clearTimeout', 'module', source)(
    { __ModuleLoader__: { load: (entry) => (registration = entry) } },
    (route, options) => {
      const name = route.slice(route.lastIndexOf('/') + 1)
      const body = options?.body === undefined ? null : JSON.parse(options.body)
      requests.push({ route, name, body })
      const answer = routes[name] === undefined ? { ok: true, value: {} } : routes[name](body, requests)
      // A route may answer later (the kernel takes a moment to apply a
      // proposal), so a promise is resolved before it becomes a response.
      return Promise.resolve(answer).then(jsonResponse)
    },
    document,
    timers === null ? () => {} : (fn) => (timers.push(fn), timers.length),
    () => {},
    {},
  )
  const plugin = registration.factory((name) => (name === 'react' ? react : {}))
  const { ctx, registrations, dictionaries } = fakeContext()
  let active = locale
  ctx.locale.getSnapshot = () => ({ active })
  ctx.locale.bind = (ns) => (key) => dictionaries[ns]?.[active]?.[key] ?? dictionaries[ns]?.en?.[key] ?? key
  plugin.apply(ctx)

  const main = registrations.find((row) => row.options && row.options.name === 'main')
  const element = main.component({})
  const store = element.props.store
  if (report !== null) store.set({ phase: 'ready', report, meta })
  // Most of these tests are about the review flow, which lives on the inbox
  // page. The asset library is the real default; tests that exercise it ask for
  // it by name instead of making every older test start on a different page.
  if (page !== null) store.set({ page })

  const render = () => {
    const tree = element.type(element.props)
    const nodes = []
    const walk = (node) => {
      if (node === null || node === undefined) return
      if (Array.isArray(node)) {
        for (const child of node) walk(child)
        return
      }
      if (typeof node === 'string' || typeof node === 'number') {
        nodes.push({ type: '#text', props: {}, children: [], text: String(node) })
        return
      }
      if (typeof node !== 'object') return
      // A component is rendered by calling it, the way a renderer would; its
      // children are only *elements* until then.
      if (typeof node.type === 'function') {
        walk(node.type(node.props))
        return
      }
      nodes.push(node)
      // The stylesheet is a text node too, and a phrase a test looks for could
      // just as well be a class name in it.
      if (node.type === 'style') return
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
    const withClass = (name) => nodes.filter((node) => String(node.props?.className ?? '').split(' ').includes(name))
    const buttons = nodes
      .filter((node) => node.type === 'button' && typeof node.props?.children?.[0] === 'string')
      .map((node) => ({ label: node.props.children[0], props: node.props }))
    return {
      nodes,
      withClass,
      buttons,
      text: nodes.map((node) => node.text ?? '').join(' ').replace(/\s+/g, ' '),
      button: (label) => buttons.find((button) => button.label === label),
    }
  }
  return {
    element,
    store,
    requests,
    render,
    effects,
    setLocale: (next) => {
      active = next
    },
  }
}

/** Let every promise the page is waiting on settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

await checkAsync('a failing kernel is not re-spawned per request', async () => {
  // With no cache to answer from, the old throttle condition fell through and
  // every request forked a process — a broken install (`nebis` off PATH) spawned
  // one per poll, forever.
  let calls = 0
  let now = 1000
  const panel = createPanel({
    run: async () => {
      calls += 1
      return { ok: false, error: 'nebis is not on PATH', code: null, ms: 1 }
    },
    now: () => now,
  })
  const first = await panel.report()
  assert(first.ok === false, JSON.stringify(first))
  now += 50
  const second = await panel.report()
  assert(second.ok === false && second.throttled === true, JSON.stringify(second))
  assert(calls === 1, `two requests inside the gap spawned ${calls} kernels`)
  now += 1000
  await panel.report()
  assert(calls === 2, `the kernel was not retried after the gap: ${calls}`)
})

await checkAsync('the watcher count is capped, and a directory created later is watched', async () => {
  const store = path.join(sandbox, 'cap-store')
  fs.mkdirSync(store, { recursive: true })
  for (let i = 0; i < 8; i += 1) fs.mkdirSync(path.join(store, `versions/skill-${i}`), { recursive: true })
  const seen = []
  const capped = watchStore(store, (event, file) => seen.push(file), { maxWatchers: 3 })
  assert(capped.watchers <= 3, `opened ${capped.watchers} watchers with a cap of 3`)
  assert(capped.truncated === true, 'the cap was not reported')
  capped.close()
  assert(capped.watching === false, 'close left the store watchable')

  // A skill created after the tree was walked gets its own watcher, so the *next*
  // write into it is seen — otherwise the first write into a new skill directory
  // was the last event the page would ever receive from it.
  const live = watchStore(store, (event, file) => seen.push(file), { maxWatchers: 50 })
  const initial = live.watchers
  const fresh = path.join(store, 'versions/fresh-skill')
  const file = path.join(fresh, 'aaaaaaaaaaaa.md')
  const waitFor = async (ready) => {
    for (let i = 0; i < 100 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
  }
  try {
    fs.mkdirSync(fresh, { recursive: true })
    await waitFor(() => live.watchers > initial)
    assert(live.watchers === initial + 1, `新增目录未被监听，监听数 ${initial} → ${live.watchers}`)
    // 目录事件不能替代文件事件。给新监听器留出启动时间后单独核对文件名。
    await new Promise((resolve) => setTimeout(resolve, 150))
    fs.writeFileSync(file, 'v1\n')
    await waitFor(() => seen.includes(file))
    assert(seen.includes(file), `新增目录中的文件写入未触发事件: ${seen.join(', ')}`)
  } finally {
    live.close()
  }
})

check('a panel that cannot register does not stop the recorder', () => {
  // `installPanel` runs inside `apply()`, before `ctx.on('session/event')`. An
  // escaping throw there would silently stop every future record — the one failure
  // this package exists to prevent — so the registration is guarded.
  const events = []
  const ctx = {
    on(event, handler) {
      events.push({ event, handler })
    },
    inject(_deps, callback) {
      callback({
        effect(fn) {
          // A Host whose webserver refuses the route throws here.
          return fn()
        },
        connection: {
          fetch: {
            register() {
              throw new Error('route already claimed')
            },
          },
        },
      })
      return () => {}
    },
  }
  apply(ctx, { command: 'nebis', panel: { enabled: true } })
  assert(events.some((row) => row.event === 'session/event'), 'recording was skipped because the panel failed')
})

await checkAsync('a project-scoped panel asks the kernel from inside that project', async () => {
  // The kernel refuses project scope from `$HOME`, so a panel configured with a
  // project store must spawn it in that project. The watcher and the report then
  // describe the same store instead of one watching while the other refuses.
  const project = path.join(sandbox, 'proj-scope')
  fs.mkdirSync(path.join(project, '.nebis'), { recursive: true })
  const echo = path.join(sandbox, 'echo-cwd.mjs')
  fs.writeFileSync(echo, 'process.stdout.write(JSON.stringify({ cwd: process.cwd() }))\n')
  const routes = []
  const ctx = {
    on() {},
    inject(_deps, cb) {
      cb({
        effect: (fn) => fn(),
        connection: { fetch: { register: (route) => (routes.push(route), () => {}) } },
      })
      return () => {}
    },
  }
  apply(ctx, {
    command: process.execPath,
    commandArgs: [echo],
    panel: { scope: 'project', root: path.join(project, '.nebis') },
  })
  const report = routes.find((route) => route.path.endsWith('/report'))
  const payload = await (await report.fetch(new Request('http://h/api/nebis/report', { method: 'POST', body: '{}' }))).json()
  assert(payload.ok === true, JSON.stringify(payload))
  assert(
    fs.realpathSync(payload.value.cwd) === fs.realpathSync(project),
    `the kernel ran in ${payload.value.cwd}, not in ${project}`,
  )
})

await checkAsync('用户库仅从配置的工作目录读取知识复核，报告范围保持不变', async () => {
  const project = path.join(sandbox, 'review-project')
  fs.mkdirSync(project)
  const script = path.join(sandbox, 'task-cwd.mjs')
  fs.writeFileSync(script, `
    const task = process.argv[2] === 'knowledge'
    const scope = process.argv[process.argv.indexOf('--scope') + 1]
    const expected = task ? ${JSON.stringify(fs.realpathSync(project))} : ${JSON.stringify(fs.realpathSync(os.homedir()))}
    if (scope !== 'user' || process.cwd() !== expected) process.exit(2)
    process.stdout.write(JSON.stringify({ scope, versions: [] }))
  `)
  const routes = []
  const cleanups = []
  const ctx = { on() {}, inject: (_, callback) => callback({
    effect: (fn) => cleanups.push(fn()), connection: { fetch: { register: (route) => routes.push(route) } },
  }) }
  apply(ctx, { command: process.execPath, commandArgs: [script], panel: { scope: 'user', cwd: project } })
  try {
    for (const name of ['report', 'shortcut']) {
      const route = routes.find((item) => item.path.endsWith(`/${name}`))
      const response = await route.fetch(new Request(`http://host${route.path}`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(name === 'report' ? {} : { op: 'knowledge' }) }))
      const payload = await response.json()
      assert(payload.ok, JSON.stringify(payload))
      if (name === 'shortcut') assert(payload.value.taskProject === 'review-project', '任务目录应只展示末级名称')
    }
  } finally {
    for (const close of cleanups) if (typeof close === 'function') close()
  }
})

check('a language from the browser cannot become an argv element', () => {
  for (const good of ['zh', 'en', 'zh-CN', 'en_US.UTF-8']) {
    assert(safeLocale(good) !== null, `refused a legal locale: ${good}`)
  }
  // Anything that is not a language the kernel has words for is refused, so it
  // never reaches the kernel as an argument.
  for (const bad of ['fr', '--force', 'zh; rm -rf /', '', null, 42, 'a'.repeat(200)]) {
    assert(safeLocale(bad) === null, `accepted ${JSON.stringify(bad)}`)
  }
  assert(safeLocale('zh-CN') === 'zh', 'a tag is not reduced to a language')
})

await checkAsync('the report is read in the language the page asked for', async () => {
  const calls = []
  const panel = createPanel({
    run: async (args) => {
      calls.push(args.join(' '))
      return { ok: true, value: { format: 'nebis.report', locale: args.includes('zh') ? 'zh' : 'en' }, ms: 1 }
    },
    resolveRoot: async () => '/tmp/fake-store',
    watch: () => ({ watching: true, watchers: 1, close: () => {} }),
    debounceMs: 0,
  })
  await panel.start()
  const routes = panel.routes()
  const ask = async (locale) => {
    const response = await routes['/api/nebis/report'](
      new Request('http://host/api/nebis/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(locale === null ? {} : { locale }),
      }),
    )
    return (await response.json()).value
  }
  assert((await ask('zh')).locale === 'zh', 'the kernel was not asked in Chinese')
  assert(calls[0].includes('--locale zh'), `the kernel was asked ${calls[0]}`)
  // The same language again is the cached answer, not a second spawn.
  assert((await ask('zh')).locale === 'zh', 'the second read')
  assert(calls.length === 1, `one language asked for twice spawned ${calls.length} kernels: ${calls.join(',')}`)
  // A different language is a different document: the sentences inside it are
  // written in the reader's language, so the cache cannot answer for it.
  assert((await ask('en')).locale === 'en', 'the kernel was not asked in English')
  assert(calls.length === 2, `a second language did not refetch: ${calls.join(',')}`)
  // A language the kernel has no words for falls back to the kernel's own
  // default rather than being passed through.
  await ask('fr')
  assert(!calls[2].includes('--locale'), `an unknown locale was passed on: ${calls[2]}`)
})

await checkAsync('the page asks the host in the language the interface is in', async () => {
  // The panel's own words come from the host's locale service, so the sentences
  // the kernel writes have to come from the same place: a Chinese interface
  // over an English report would put one Chinese clause under English headings.
  const timers = []
  const page = mountPage({
    // The host is in Chinese; the panel falls back to English for a language it
    // has no dictionary for, and the kernel has to be asked the same way.
    locale: 'zh',
    timers,
    routes: {
      revision: () => ({ ok: true, value: { revision: 1, watching: true, scope: 'user' } }),
      // The kernel answers in the language it was asked in — the contract the
      // page relies on, and the one a wrong-language answer breaks.
      report: (body) => ({ ok: true, revision: 1, value: { format: 'nebis.report', days: 90, locale: body?.locale ?? 'en' } }),
    },
  })
  page.element.type(page.element.props)
  assert(page.effects.length === 1, `expected one poll effect, got ${page.effects.length}`)
  const cleanup = page.effects[0]()
  await settle() // the first tick runs on mount

  const asked = page.requests.filter((entry) => entry.name === 'report')
  assert(asked.length === 1, `a cold page asked for ${asked.length} reports`)
  assert(asked[0].body.locale === 'zh', `the page asked in ${asked[0].body.locale}`)

  // A language the panel has no dictionary for is English, in the page and in
  // the request alike. The next tick is the first one that can notice.
  page.setLocale('ja')
  const next = timers.shift()
  assert(typeof next === 'function', 'the loop stopped scheduling itself')
  next()
  await settle()
  const later = page.requests.filter((entry) => entry.name === 'report').at(-1)
  assert(later.body.locale === 'en', `the page asked in ${later.body.locale}`)
  // …and what is on screen is the document that was asked for, not the one
  // that happened to be cached.
  const shown = page.store.get().report
  assert(shown.locale === 'en', `the page is showing a ${shown.locale} report under an English interface`)
  cleanup()
})

await checkAsync('a report in another language is not an answer', async () => {
  // A Host that hands back the document of the language that was asked for a
  // moment ago — the spawn for it is still in flight — is a race, not a broken
  // kernel. The page must not show it, must not record it as current, and must
  // not stop asking because of it.
  const timers = []
  const page = mountPage({
    timers,
    routes: {
      revision: () => ({ ok: true, value: { revision: 1, watching: true, scope: 'user' } }),
      report: () => ({ ok: true, revision: 1, value: { format: 'nebis.report', days: 90, locale: 'zh' } }),
    },
  })
  page.element.type(page.element.props)
  const cleanup = page.effects[0]()
  const step = async () => {
    const next = timers.shift()
    assert(typeof next === 'function', 'the loop stopped scheduling itself')
    next()
    await settle()
  }
  const reports = () => page.requests.filter((entry) => entry.name === 'report').length

  await settle()
  assert(page.store.get().report === null, 'a report in another language was shown')
  await step()
  assert(reports() === 2, 'the page accepted a wrong-language answer and stopped asking')
  assert(page.store.get().report === null, 'a wrong-language answer reached the page on the retry')
  // Three in a row is not a race: it is a kernel that is not doing what it was
  // asked, and the page says so instead of spinning quietly.
  await step()
  assert(page.store.get().errorKey === 'error.language', `the page says ${JSON.stringify(page.store.get().errorKey)}`)
  cleanup()
})

await checkAsync('the page can apply a proposal, and only through the kernel', async () => {
  const calls = []
  const panel = createPanel({
    run: async (args) => {
      calls.push(args.join(' '))
      return { ok: true, value: { id: 'p-20261210-900', applied: true }, ms: 1 }
    },
    resolveRoot: async () => '/tmp/fake-store',
    watch: () => ({ watching: true, watchers: 1, close: () => {} }),
  })
  await panel.start()
  const routes = panel.routes()
  const post = async (path, body, headers = {}) => {
    const response = await routes[path](
      new Request(`http://host${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    )
    return { status: response.status, body: await response.json() }
  }

  // The argv is assembled by the host from an allow-list: the browser sends a
  // verb and an id, and nothing else can become an option of its own.
  const applied = await post('/api/nebis/action', { action: 'accept', id: 'p-20261210-900' })
  assert(applied.body.ok === true, JSON.stringify(applied.body))
  assert(calls.at(-1) === 'proposal accept p-20261210-900', calls.at(-1))
  // A page that could force a merge would be a page with a bypass in it.
  assert(!calls.at(-1).includes('--force'), calls.at(-1))

  const refused = await post('/api/nebis/action', {
    action: 'reject',
    id: 'p-20261210-900',
    reason: 'this one is not the change I wanted',
  })
  assert(refused.body.ok === true, JSON.stringify(refused.body))
  assert(
    calls.at(-1) === 'proposal reject p-20261210-900 --reason=this one is not the change I wanted',
    calls.at(-1),
  )

  // The summary the human approves is the kernel's own `proposal show`.
  const shown = await post('/api/nebis/proposal', { id: 'p-20261210-900' })
  assert(shown.body.ok === true, JSON.stringify(shown.body))
  assert(calls.at(-1) === 'proposal show p-20261210-900', calls.at(-1))
})

await checkAsync('面板拒绝理由以短横线开头时，内核按原文保存并移出待审列表', async () => {
  const cwd = path.join(sandbox, 'reject-project')
  const home = path.join(sandbox, 'reject-home')
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
  fs.mkdirSync(home)
  const scope = 'project'
  initScope(scope, { cwd })
  const id = 'p-20261210-900'
  const reason = '-请简短 --force'
  writeProposal(scope, { id, scope: 'memory', action: 'add', claim: '待审建议' }, { cwd })
  const run = runKernelJson({
    command: process.execPath, commandArgs: [path.resolve(HERE, '../bin/nebis.mjs')],
    scope, cwd, env: { HOME: home, USERPROFILE: home },
  })
  const panel = createPanel({ scope, run })
  const reject = () => panel.action({ action: 'reject', id, reason }, 'zh')
  const result = await reject()
  assert(result.ok && result.value.reason === reason, JSON.stringify(result))
  assert(listProposals(scope, 'pending', { cwd }).length === 0, '拒绝后仍在待审列表')
  const again = await reject()
  assert(!again.ok, '同一提案可以重复拒绝')
  const rejected = listProposals(scope, 'rejected', { cwd })
  assert(rejected.length === 1 && rejected[0].reason === reason && rejected[0].reasonSource === 'human', JSON.stringify(rejected))
})

await checkAsync('the action route refuses everything the allow-list does not name', async () => {
  const calls = []
  const panel = createPanel({
    run: async (args) => {
      calls.push(args)
      return { ok: true, value: {}, ms: 1 }
    },
    resolveRoot: async () => '/tmp/fake-store',
    watch: () => ({ watching: true, watchers: 1, close: () => {} }),
  })
  await panel.start()
  const routes = panel.routes()
  const post = async (path, body, headers = {}) => {
    const response = await routes[path](
      new Request(`http://host${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    )
    return { status: response.status, body: await response.json() }
  }

  // 非法动作和提案编号在调用内核前拦截。
  for (const body of [
    { action: 'rollback', id: 'p-20261210-900' },
    { action: 'accept', id: '--force' },
    { action: 'accept', id: 'p-20261210-900; rm -rf /' },
    { action: 'accept', id: 'p-20261210-900 --force' },
    { action: '', id: 'p-20261210-900' },
    { id: 'p-20261210-900' },
  ]) {
    const answer = await post('/api/nebis/action', body)
    assert(answer.body.ok === false, `${JSON.stringify(body)} was accepted`)
    assert(answer.status === 400, `${JSON.stringify(body)} answered ${answer.status}`)
  }
  assert(calls.length === 0, `the kernel was reached: ${calls.join(',')}`)

  // 看似选项的理由也只能作为一个参数的值传给内核。
  for (const reason of ['two words', '-请简短', '--force', '--scope=user']) {
    await post('/api/nebis/action', { action: 'reject', id: 'p-20261210-900', reason })
    const args = calls.at(-1)
    assert(args.length === 4 && args[3] === `--reason=${reason}`, JSON.stringify(args))
  }
})

await checkAsync('the action route is same-origin only', async () => {
  const calls = []
  const panel = createPanel({
    run: async (args) => {
      calls.push(args.join(' '))
      return { ok: true, value: {}, ms: 1 }
    },
    resolveRoot: async () => '/tmp/fake-store',
    watch: () => ({ watching: true, watchers: 1, close: () => {} }),
  })
  await panel.start()
  const routes = panel.routes()
  const post = async (path, body, headers = {}) => {
    const response = await routes[path](
      new Request(`http://host${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    )
    return { status: response.status, body: await response.json() }
  }
  // A page on another origin must not be able to merge a proposal with the
  // reader's cookie. The browser's rules already stop the obvious attack (the
  // route needs a JSON content type, which needs a preflight the Host does not
  // answer); this is the second fence.
  const cross = await post(
    '/api/nebis/action',
    { action: 'accept', id: 'p-20261210-900' },
    { origin: 'http://elsewhere.example' },
  )
  assert(cross.status === 403, `a cross-origin action answered ${cross.status}`)
  assert(calls.length === 0, `the kernel was reached: ${calls.join(',')}`)
  // The same request from this origin is the page's own.
  const own = await post('/api/nebis/action', { action: 'accept', id: 'p-20261210-900' }, { origin: 'http://host' })
  assert(own.body.ok === true, JSON.stringify(own.body))
})

/** One proposal waiting, in the shape the report's pending rows take. */
function pendingRow(overrides = {}) {
  return {
    id: 'p-20261210-900',
    scope: 'memory',
    action: 'add',
    target: 'w',
    claim: 'a claim',
    risk: 'low',
    ageDays: 1,
    veto: null,
    ...overrides,
  }
}

const oneWaiting = (row = pendingRow()) => ({ days: 90, gate: { pending: { total: 1, rows: [row] } } })

await checkAsync('the page sends only what the action route takes, and never a force', async () => {
  // The whole flow, driven the way a person drives it: press review, read
  // what the host answers, press confirm. What the page puts on the wire is
  // the contract, so it is checked here rather than in a comment.
  const page = mountPage({
    report: oneWaiting(),
    routes: {
      proposal: () => ({
        ok: true,
        value: {
          bucket: 'pending',
          proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [{ session: 's-1', step: 0, signal: 'S2' }] },
          evidenceProvenance: [{ session: 's-1', step: 0, signal: 'S2', observed: 2, layers: { 'native-hook': 2 } }],
        },
      }),
      action: () => ({ ok: true, value: { id: 'p-20261210-900', applied: true, risk: 'low' } }),
    },
  })

  const review = page.render().button('Review')
  assert(review !== undefined, 'the row has no review control')
  await review.props.onClick()
  await settle()
  const summary = page.requests.find((entry) => entry.name === 'proposal')
  assert(summary !== undefined, 'the page never asked for the summary')
  assert(summary.body.id === 'p-20261210-900', JSON.stringify(summary.body))
  assert(summary.body.locale === 'en', JSON.stringify(summary.body))

  // The document is on screen before the control that acts on it: the claim,
  // the evidence and where it was observed, what would be written, and the
  // command that will run.
  const opened = page.render()
  assert(opened.text.includes('a claim'), 'the summary does not show the claim')
  // The session it cites is a control: a session is a chain of its own.
  const cited = opened.nodes.find((node) => String(node.props?.className ?? '').includes('nb-btn--ref') && node.children.join('') === 's-1')
  assert(cited !== undefined, `the cited session is not a control: ${opened.text}`)
  assert(opened.text.includes(':0:S2 · seen 2× (native-hook 2)'), `the evidence is not shown with its provenance: ${opened.text}`)
  assert(opened.text.includes('the claim above — it is written as the memory entry'), 'a memory entry shows no body and no reason why')
  assert(opened.text.includes('nebis proposal accept p-20261210-900'), 'the command that will run is not shown')

  const confirm = opened.button('confirm and merge')
  assert(confirm !== undefined, 'the summary has no confirm button')
  await confirm.props.onClick()
  await settle()

  const acted = page.requests.find((entry) => entry.name === 'action')
  assert(acted !== undefined, 'the page never sent the action')
  // The body carries a verb, an id and a language. Nothing else — in
  // particular no way to ask the kernel to skip its own gate.
  assert(Object.keys(acted.body).sort().join(',') === 'action,id,locale', JSON.stringify(acted.body))
  assert(acted.body.action === 'accept', JSON.stringify(acted.body))
  assert(!('force' in acted.body), JSON.stringify(acted.body))

  // It cannot be confirmed a second time, and the page says what happened.
  const after = page.render()
  assert(after.button('confirm and merge') === undefined, 'the merge can be confirmed twice')
  assert(after.text.includes('p-20261210-900 was merged (low risk)'), `the outcome is not on the page: ${after.text}`)
})

await checkAsync('a refusal is not sent without the human’s own reason', async () => {
  const page = mountPage({
    report: oneWaiting(pendingRow({ scope: 'skill' })),
    routes: { action: (body) => ({ ok: true, value: { id: body.id, rejected: true, reason: body.reason } }) },
  })
  const refuse = page.render().button('Refuse')
  assert(refuse !== undefined, 'the row has no refuse control')
  await refuse.props.onClick()
  await settle()

  const opened = page.render()
  const field = opened.nodes.find((node) => node.type === 'textarea')
  assert(field !== undefined, 'the refusal form has no reason field')
  assert(field.props.maxLength === 500, 'the form does not say where the Host truncates a reason')
  const empty = opened.button('confirm the refusal')
  assert(empty !== undefined, 'the refusal form has no confirm button')
  assert(empty.props.disabled === true, 'a refusal can be confirmed with no reason')
  await empty.props.onClick()
  await settle()
  assert(!page.requests.some((entry) => entry.name === 'action'), 'a refusal without a reason was sent')

  field.props.onChange({ target: { value: '   ' } })
  assert(page.render().button('confirm the refusal').props.disabled === true, 'whitespace was accepted as a reason')
  field.props.onChange({ target: { value: 'this is not the change I wanted' } })
  const ready = page.render().button('confirm the refusal')
  assert(ready.props.disabled === false, 'a written reason did not enable the refusal')
  await ready.props.onClick()
  await settle()

  const acted = page.requests.find((entry) => entry.name === 'action')
  assert(acted !== undefined, 'the page never sent the refusal')
  assert(Object.keys(acted.body).sort().join(',') === 'action,id,locale,reason', JSON.stringify(acted.body))
  assert(acted.body.action === 'reject', JSON.stringify(acted.body))
  assert(acted.body.reason === 'this is not the change I wanted', JSON.stringify(acted.body))
  const after = page.render()
  assert(after.text.includes('p-20261210-900 was refused'), 'the page does not say the proposal was refused')
  assert(after.text.includes('your reason: this is not the change I wanted'), 'the stored reason is not shown back')
})

await checkAsync('what a merge warned about outlives the row it merged', async () => {
  // The proposal leaves the table on the next report, about a second and a half
  // after the merge. A warning the kernel gave about that merge ("this merge
  // cannot be rolled back") has to still be readable after it does.
  const page = mountPage({
    report: oneWaiting(pendingRow({ scope: 'skill', risk: 'high' })),
    routes: {
      proposal: () => ({
        ok: true,
        value: { bucket: 'pending', proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'skill', action: 'amend', target: 'w', risk: 'high', evidence: [], patch: { after: 'body\n' } } },
      }),
      action: () => ({
        ok: true,
        value: { id: 'p-20261210-900', applied: true, risk: 'high', rollbackWarning: 'this merge cannot be rolled back: version abc of w is unrestorable' },
      }),
    },
  })
  await page.render().button('Review').props.onClick()
  await settle()
  await page.render().button('confirm and merge').props.onClick()
  await settle()
  assert(page.render().text.includes('this merge cannot be rolled back'), 'the kernel’s warning is not on the page')

  page.store.set({ report: { days: 90, gate: { pending: { total: 0, rows: [] } } } })
  const after = page.render()
  assert(after.withClass('nb-inbox').length === 0, 'an empty table is still drawn')
  assert(after.text.includes('this merge cannot be rolled back'), 'the warning vanished with the row')
  assert(after.button('dismiss') !== undefined, 'the outcome cannot be dismissed')
  after.button('dismiss').props.onClick()
  assert(page.render().withClass('nb-outcome').length === 0, 'the outcome is still on the page after being dismissed')
})

await checkAsync('a merge that lands after its panel was closed is still reported', async () => {
  // The kernel takes a moment to apply a proposal, and a reader can close the
  // panel while it does. The merge happened; what the kernel said about it
  // cannot be dropped because nobody was looking.
  let release = null
  const page = mountPage({
    report: oneWaiting(),
    routes: {
      proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-900', claim: 'a claim', evidence: [] } } }),
      action: () =>
        new Promise((resolve) => {
          release = () => resolve({ ok: true, value: { id: 'p-20261210-900', applied: true, risk: 'low', shadowWarning: 'w is stored in user scope, but project also has it and loads first' } })
        }),
    },
  })
  await page.render().button('Review').props.onClick()
  await settle()
  const pendingMerge = page.render().button('confirm and merge').props.onClick()
  await settle()
  // Closed while the kernel is working.
  page.render().withClass('nb-drawer')[0].props.onKeyDown({ key: 'Escape', stopPropagation() {} })
  assert(page.store.get().action === null, 'Escape did not close the panel')
  release()
  await pendingMerge
  await settle()
  const text = page.render().text
  assert(text.includes('p-20261210-900 was merged (low risk)'), `the merge is not reported: ${text}`)
  assert(text.includes('project also has it and loads first'), 'the kernel’s warning was dropped with the panel')
})

await checkAsync('the summary a human approves carries the verdict, the measurement and what would be written', async () => {
  let reads = 0
  const page = mountPage({
    report: oneWaiting(
      pendingRow({
        id: 'p-20261210-901',
        scope: 'skill',
        action: 'amend',
        target: 'precommit',
        risk: 'high',
        ageDays: 2,
        veto: {
          type: 'risk',
          code: 'evidence-not-observed',
          category: 'evidence',
          tone: 'defect',
          detail: 'evidence-not-observed(s)',
          advice: 'the cited session is not in the retained queue',
        },
      }),
    ),
    routes: {
      proposal: () => {
        reads += 1
        if (reads === 1) return { ok: false, error: 'the proposal could not be read' }
        return {
          ok: true,
          value: {
            bucket: 'pending',
            proposal: {
              id: 'p-20261210-901',
              claim: 'a claim',
              scope: 'skill',
              action: 'amend',
              target: 'precommit',
              risk: 'high',
              evidence: [],
              patch: { after: '---\nname: precommit\n---\nbody\n' },
            },
            measured: { task: 'rt-example-exit', score: 'exit', runs: 3, baseline: 'false', candidate: 'true' },
          },
        }
      },
    },
  })
  await page.render().button('View issue').props.onClick()
  await settle()
  // A read that failed is not a panel that is still reading.
  let opened = page.render()
  assert(opened.text.includes('the proposal could not be read'), `a failed read shows: ${opened.text}`)
  assert(opened.text.includes('reading the proposal') === false, 'a failed read still says it is reading')
  assert(opened.button('confirm and merge') === undefined, 'a summary that was never read offers to merge')
  assert(opened.button('try again') !== undefined, 'a failed read cannot be tried again')
  await opened.button('try again').props.onClick()
  await settle()
  assert(reads === 2, `the retry did not read again (${reads} reads)`)

  opened = page.render()
  // The verdict the row already carries, repeated where the decision is made.
  assert(opened.text.includes('blocked by the risk table'), 'the verdict the row carries is not in the summary')
  assert(opened.text.includes('the cited session is not in the retained queue'), 'the advice is not in the summary')
  assert(opened.text.includes('the gate would refuse this now'), 'the summary does not say the gate would refuse it')
  // The kernel is the judge: the page says what would happen and still asks.
  assert(opened.button('confirm and merge') !== undefined, 'the page refused on its own')
  // What the gate will read for a skill: the run that measured this body.
  assert(opened.text.includes('rt-example-exit · scored by exit · 3 runs'), `the replay run is not shown: ${opened.text}`)
  assert(opened.text.includes('baseline false') && opened.text.includes('candidate true'), 'the measured commands are not shown')
  assert(opened.text.includes('name: precommit'), 'the body that would be written is not shown')
})

await checkAsync('Escape closes an open panel and hands focus back to the control that opened it', async () => {
  const page = mountPage({ report: oneWaiting() })
  const opener = { isConnected: true, focused: 0, focus() { this.focused += 1 } }

  await page.render().button('Review').props.onClick({ currentTarget: opener })
  await settle()
  const drawer = page.render().withClass('nb-drawer')[0]
  assert(drawer !== undefined, 'the review control opened no panel')
  assert(drawer.props.tabIndex === -1, 'the panel cannot take keyboard focus')
  assert(page.render().button('Review').props['aria-expanded'] === 'true', 'the control does not say it opened something')
  assert(page.render().button('Refuse').props['aria-expanded'] === 'false', 'a control that opened nothing says it did')

  const event = { key: 'Escape', stopped: false, stopPropagation() { this.stopped = true } }
  drawer.props.onKeyDown(event)
  assert(page.store.get().action === null, 'Escape did not close the panel')
  assert(event.stopped, 'Escape was left to bubble')
  assert(opener.focused === 1, 'focus did not go back to the control that opened the panel')
  assert(page.render().withClass('nb-drawer').length === 0, 'the panel is still drawn')

  // A key that is not Escape closes nothing.
  await page.render().button('Review').props.onClick({ currentTarget: opener })
  await settle()
  page.render().withClass('nb-drawer')[0].props.onKeyDown({ key: 'Enter', stopPropagation() {} })
  assert(page.store.get().action !== null, 'a key that is not Escape closed the panel')

  // The same control again closes it; a different one on the same row switches
  // it rather than throwing away the document being read.
  await page.render().button('Review').props.onClick({ currentTarget: opener })
  await settle()
  assert(page.store.get().action === null, 'the same control did not close the panel')
  await page.render().button('Review').props.onClick({ currentTarget: opener })
  await settle()
  await page.render().button('Refuse').props.onClick({ currentTarget: opener })
  await settle()
  assert(page.store.get().action?.kind === 'reject', 'refuse closed the review panel instead of switching it')
})

await checkAsync('a reason being written survives looking at where the proposal came from', async () => {
  const page = mountPage({ report: oneWaiting() })
  await page.render().button('Refuse').props.onClick()
  await settle()
  const reason = 'the evidence does not say what the claim says'
  page.render().nodes.find((node) => node.type === 'textarea').props.onChange({ target: { value: reason } })

  // The natural check before refusing: where did this come from?
  await page.render().button('Source').props.onClick()
  await settle()
  assert(page.store.get().action === null, 'the chain did not replace the refusal form')
  await page.render().button('Refuse').props.onClick()
  await settle()
  const reopened = page.render().nodes.find((node) => node.type === 'textarea')
  assert(reopened !== undefined, 'the refusal form did not come back')
  assert(reopened.props.value === reason, `the reason was thrown away: ${JSON.stringify(reopened.props.value)}`)
  // …and it is the sentence that gets sent.
  await page.render().button('confirm the refusal').props.onClick()
  await settle()
  const acted = page.requests.find((entry) => entry.name === 'action')
  assert(acted.body.reason === reason, JSON.stringify(acted.body))
})

await checkAsync('a summary being read is not taken away when its row leaves the table', async () => {
  // Another window, or a terminal, decides the proposal while somebody is
  // reading it. The document stays, says what became of the proposal, and the
  // button that would act on a decided proposal is gone.
  const timers = []
  let revision = 1
  let report = oneWaiting()
  const page = mountPage({
    timers,
    routes: {
      revision: () => ({ ok: true, value: { revision, watching: true, scope: 'user' } }),
      report: () => ({ ok: true, revision, value: { ...report, locale: 'en' } }),
      proposal: () => ({
        ok: true,
        value: {
          bucket: revision === 1 ? 'pending' : 'merged',
          proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [] },
        },
      }),
    },
  })
  page.element.type(page.element.props)
  const cleanup = page.effects[0]()
  const tick = async () => {
    const next = timers.shift()
    assert(typeof next === 'function', 'the loop stopped scheduling itself')
    next()
    await settle()
  }
  const reads = () => page.requests.filter((entry) => entry.name === 'proposal').length

  await settle()
  await page.render().button('Review').props.onClick()
  await settle()
  assert(page.render().button('confirm and merge') !== undefined, 'the summary did not open')
  assert(reads() === 1, `the summary was read ${reads()} times`)

  // The store moves, and the proposal is no longer waiting.
  revision = 2
  report = { days: 90, gate: { pending: { total: 0, rows: [] } } }
  await tick()
  const after = page.render()
  assert(after.withClass('nb-inbox').length === 0, 'the table is still drawn')
  assert(after.withClass('nb-drawer').length === 1, 'the panel vanished with its row')
  assert(after.text.includes('a claim'), 'the document is no longer on the page')
  assert(
    after.text.includes('this proposal is no longer waiting for a decision — it is merged'),
    `the panel does not say what became of the proposal: ${after.text}`,
  )
  assert(after.button('confirm and merge') === undefined, 'a decided proposal can still be merged')
  assert(reads() === 2, `the proposal was not read again (${reads()} reads)`)

  // It is asked once, not on every report that arrives afterwards.
  revision = 3
  await tick()
  assert(reads() === 2, `the proposal was read again for the same answer (${reads()} reads)`)
  cleanup()
})

await checkAsync('a refusal form for a row that left cannot be confirmed', async () => {
  const timers = []
  let revision = 1
  let report = oneWaiting()
  const page = mountPage({
    timers,
    routes: {
      revision: () => ({ ok: true, value: { revision, watching: true, scope: 'user' } }),
      report: () => ({ ok: true, revision, value: { ...report, locale: 'en' } }),
    },
  })
  page.element.type(page.element.props)
  const cleanup = page.effects[0]()
  await settle()
  await page.render().button('Refuse').props.onClick()
  await settle()
  page.render().nodes.find((node) => node.type === 'textarea').props.onChange({ target: { value: 'not now' } })
  assert(page.render().button('confirm the refusal').props.disabled === false, 'a written reason did not enable the refusal')

  revision = 2
  report = { days: 90, gate: { pending: { total: 0, rows: [] } } }
  const next = timers.shift()
  next()
  await settle()
  const after = page.render()
  assert(after.withClass('nb-drawer').length === 1, 'the form vanished with its row')
  assert(after.text.includes('this proposal is no longer waiting for a decision'), `the form does not say the proposal is gone: ${after.text}`)
  assert(after.button('confirm the refusal').props.disabled === true, 'a proposal that is gone can still be refused')
  cleanup()
})

await checkAsync('after a merge the reader is left on the next row, unless the kernel warned', async () => {
  const focused = []
  const document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    getElementById: (id) => (id === 'nb-review-p-20261210-902' ? { focus: () => focused.push(id) } : null),
  }
  const two = {
    days: 90,
    gate: {
      pending: {
        total: 2,
        rows: [pendingRow({ id: 'p-20261210-901' }), pendingRow({ id: 'p-20261210-902', claim: 'another claim' })],
      },
    },
  }
  const summary = { ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-901', claim: 'a claim', evidence: [] } } }
  const merge = async (value) => {
    const page = mountPage({ report: two, document, routes: { proposal: () => summary, action: () => ({ ok: true, value }) } })
    await page.render().button('Review').props.onClick()
    await settle()
    await page.render().button('confirm and merge').props.onClick()
    await settle()
    return page
  }

  // A plain result: nothing takes focus, and the reader is on the next row.
  focused.length = 0
  const plain = await merge({ id: 'p-20261210-901', applied: true, risk: 'low' })
  assert(focused.join(',') === 'nb-review-p-20261210-902', `focus went to ${focused.join(',') || 'nowhere'}`)
  assert(plain.store.get().outcomes[0].focus === false, 'a plain result asks for attention')
  assert(plain.render().text.includes('p-20261210-901 was merged (low risk)'), 'the outcome is not on the page')

  // A result the kernel warned about has to be read, so it takes focus.
  focused.length = 0
  const warned = await merge({ id: 'p-20261210-901', applied: true, risk: 'high', rollbackWarning: 'this merge cannot be rolled back' })
  assert(focused.length === 0, 'a warning left the reader on the next row')
  assert(warned.store.get().outcomes[0].focus === true, 'a warning does not ask for attention')
  assert(warned.render().text.includes('this merge cannot be rolled back'), 'the warning is not on the page')
})

check('待办直接展示操作，按检查结果区分审阅和查看原因', () => {
  const row = pendingRow({ ageDays: 0 })
  const ready = mountPage({ report: oneWaiting(row), locale: 'zh' }).render()
  assert(ready.text.includes('1 条待审阅') && ready.text.includes('不足 1 天'), ready.text)
  assert(ready.button('审阅') && ready.button('拒绝') && ready.button('来源'), '缺少行内操作')
  assert(!ready.button('确认并合并') && !ready.button('去看'), '列表不应直接合并或要求二次跳转')
  const report = oneWaiting({ ...row, veto: { type: 'target', code: 'base-hash-mismatch', advice: '先核对最新内容' } })
  report.gate.pending.outsideWindow = 1
  const blocked = mountPage({ report, locale: 'zh' }).render()
  assert(blocked.button('查看原因') && !blocked.button('审阅'), '受阻的提案应突出原因')
  assert(blocked.text.includes('先核对最新内容') && blocked.text.includes('1 条早于统计周期'), blocked.text)
})

check('the answer says what the loop needs next, and only while it is needed', () => {
  // The loop's human steps, in the loop's order: reflect, decide, export,
  // close the batch. Which of them is still open is the kernel's state, not a
  // guess: `attempts: 0` is a batch nobody has reflected on.
  const veto = { type: 'risk', code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' }
  const loop = {
    days: 90,
    capture: { records: 100, learnable: 20, learnableRate: 0.2 },
    reflection: { batches: { closed: 2, productive: 1, empty: 1 }, proposalsFiled: 3 },
    gate: {
      filed: 3,
      merged: { total: 1, acceptRate: 1 },
      rejected: { total: 0, byCode: [] },
      rolledBack: { total: 0 },
      pending: {
        total: 2,
        wouldPass: 1,
        refused: 1,
        oldestDays: 1,
        rows: [pendingRow({ id: 'p-20261210-901', claim: 'first' }), pendingRow({ id: 'p-20261210-902', claim: 'second', veto })],
      },
    },
    consumption: { skills: { total: 1, read: 1, neverRead: [], readRate: 1, names: ['demo-skill'] }, memory: { active: 1 } },
    history: { days: 0, records: 0 },
    coverage: { queue: { complete: true }, usage: { complete: true }, batches: { complete: true } },
    warnings: [],
  }
  const nothingWaiting = { ...loop, gate: { ...loop.gate, pending: { total: 0, wouldPass: 0, refused: 0, oldestDays: 0, rows: [] } } }
  const batch = (overrides) => ({ id: 'b-20261210-open', created: '2026-12-10T06:00:00.000Z', records: 12, attempts: 0, lastAttempt: null, ageHours: 3, produced: 0, ...overrides })
  const textOf = (report, outcomes = []) => {
    const page = mountPage({ report })
    page.store.set({ outcomes })
    return page.render().text
  }

  const fresh = textOf({ ...nothingWaiting, reflection: { ...nothingWaiting.reflection, batch: batch({}) } })
  assert(fresh.includes('run nebis reflect --scope user in a new session — 12 records are waiting in the open batch'), `a batch nobody reflected on: ${fresh}`)
  assert(!fresh.includes('reflect --done'), 'a batch nobody reflected on is told to close it')

  const deciding = textOf({
    ...loop,
    reflection: { ...loop.reflection, batch: batch({ attempts: 2, lastAttempt: '2026-12-10T07:00:00.000Z', produced: 2 }) },
  })
  assert(deciding.includes('2 proposals to review'), `proposals waiting: ${deciding}`)
  assert(!deciding.includes('run nebis reflect in a new session'), 'a batch that was reflected on is told to reflect again')
  // Closing is the last step of the loop and does not lose a proposal that is
  // already a file, so it is listed even while decisions are still open.
  assert(deciding.includes('run nebis reflect --done --scope user to close the batch — it produced 2 proposals'), `a batch with proposals waiting does not say it can be closed: ${deciding}`)


  const done = textOf({ ...nothingWaiting, reflection: { ...nothingWaiting.reflection, batch: batch({ attempts: 2, produced: 3 }) } })
  assert(done.includes('run nebis reflect --done --scope user to close the batch — it produced 3 proposals'), `a batch whose proposals are decided: ${done}`)
  assert(done.includes('No pending proposals'), 'nothing is waiting, and the card says to decide')

  const empty = textOf({ ...nothingWaiting, reflection: { ...nothingWaiting.reflection, batch: batch({ attempts: 1, produced: 0 }) } })
  assert(empty.includes('this batch has produced no proposal yet'), `a batch that produced nothing: ${empty}`)

  const unknown = textOf({ ...nothingWaiting, reflection: { ...nothingWaiting.reflection, batch: batch({ attempts: 1, produced: null }) } })
  assert(unknown.includes('run nebis reflect --done --scope user to close the batch') && !unknown.includes('it produced'), `a batch whose count is unknown: ${unknown}`)

  // Proposals that could not be placed in the batch are said, not left for the
  // reader to infer from a count that looks exact.
  const unplaced = textOf({ ...nothingWaiting, reflection: { ...nothingWaiting.reflection, batch: batch({ attempts: 2, produced: 3, producedUnknown: 2 }) } })
  assert(unplaced.includes('2 proposals have no readable time, so whether they belong to this batch is unknown'), `unplaced proposals: ${unplaced}`)
  assert(!done.includes('no readable time'), 'a batch with nothing unplaced is told about unplaced proposals')

  const idle = textOf(nothingWaiting)
  for (const phrase of ['nebis reflect', 'decide the', 'export --write']) {
    assert(!idle.includes(phrase), `a loop with nothing to do still says "${phrase}": ${idle}`)
  }

  // Export is the step after a merge, and only a merge this page made is one it
  // knows about.
  const merged = textOf(nothingWaiting, [{ kind: 'approve', id: 'p-20261209-960', value: { applied: true, risk: 'low' }, reason: '', focus: false }])
  assert(merged.includes('run nebis export --write --scope user so what was just merged is read by the next session'), `after a merge: ${merged}`)
  const refused = textOf(nothingWaiting, [{ kind: 'reject', id: 'p-20261209-960', value: {}, reason: 'no', focus: false }])
  assert(!refused.includes('export --write'), 'a refusal is followed by an export')
  // A merge the kernel refused is not a merge: nothing was written, so there
  // is nothing to export.
  const failed = textOf(nothingWaiting, [{ kind: 'approve', id: 'p-20261209-960', value: {}, reason: '', failed: true, error: 'base hash mismatch', focus: true }])
  assert(!failed.includes('export --write'), 'a merge the kernel refused is followed by an export')

  // Every command names the store it acts on, and a project store says where
  // to run it: the reader is not necessarily in that directory.
  const project = textOf({
    ...nothingWaiting,
    store: { scope: 'project' },
    project: { label: 'acme' },
    reflection: { ...nothingWaiting.reflection, batch: batch({ attempts: 2, produced: 3 }) },
  })
  assert(project.includes('nebis reflect --done --scope project') && !project.includes('--scope user'), `a project store is given a user command: ${project}`)
  assert(project.includes('run it inside acme — a project command run elsewhere acts on another store'), `a project command does not say where to run it: ${project}`)
  assert(!fresh.includes('run it inside'), 'a user store is told to run a command somewhere else')
})

await checkAsync('a merge says what has to happen before it is read', async () => {
  const page = mountPage({
    report: oneWaiting(),
    routes: {
      proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [] } } }),
      action: () => ({ ok: true, value: { id: 'p-20261210-900', applied: true, risk: 'low' } }),
    },
  })
  await page.render().button('Review').props.onClick()
  await settle()
  await page.render().button('confirm and merge').props.onClick()
  await settle()
  // The store is lazy until it is exported, and the page does not export.
  assert(page.render().text.split('nebis export --write --scope user').length === 2, '合并后应只出现一次导出命令')
})

await checkAsync('the review summary shows what a memory entry would carry, and what the agent claimed', async () => {
  const page = mountPage({
    report: oneWaiting(pendingRow({ id: 'p-20261210-903', confidence: 'medium' })),
    routes: {
      proposal: () => ({
        ok: true,
        value: {
          bucket: 'pending',
          proposal: {
            id: 'p-20261210-903',
            claim: 'a claim',
            scope: 'memory',
            action: 'add',
            target: 'w',
            risk: 'low',
            confidence: 'high',
            kind: 'preference',
            tags: ['jdk', 'build'],
            validFrom: '2026-12-01',
            validUntil: '2026-12-31',
            evidence: [],
          },
        },
      }),
    },
  })
  await page.render().button('Review').props.onClick()
  await settle()
  const { text } = page.render()
  // A memory entry is more than its claim: the kind, the tags and the dates it
  // applies between are written with it.
  assert(text.includes('preference'), `the kind is missing: ${text}`)
  assert(text.includes('jdk, build'), `the tags are missing: ${text}`)
  assert(text.includes('applies from 2026-12-01 · applies through 2026-12-31'), `the dates are missing: ${text}`)
  // The word the agent wrote beside the word the kernel computed.
  assert(text.includes('declared high · the kernel computes medium'), `the two confidences are missing: ${text}`)
})

await checkAsync('a blocked summary offers the refusal, and the kernel still decides', async () => {
  const veto = {
    type: 'risk',
    code: 'evidence-not-observed',
    category: 'evidence',
    tone: 'defect',
    detail: 'evidence-not-observed(s)',
    advice: 'the cited session is not in the retained queue',
  }
  const page = mountPage({
    report: oneWaiting(pendingRow({ id: 'p-20261210-904', risk: 'high', veto })),
    routes: {
      proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-904', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'high', evidence: [] } } }),
      action: (body) => ({ ok: true, value: { id: body.id, rejected: true, reason: body.reason } }),
    },
  })
  await page.render().button('View issue').props.onClick()
  await settle()
  let opened = page.render()
  // The page never refuses on its own: the merge is still there to be tried.
  assert(opened.button('confirm and merge') !== undefined, 'the page refused on its own')
  assert(opened.text.includes('if it should not stay, refuse it here'), 'the hint does not say what can be done')
  const refuse = opened.button('refuse this one')
  assert(refuse !== undefined, 'a blocked summary offers no refusal')
  await refuse.props.onClick()
  await settle()
  opened = page.render()
  const field = opened.nodes.find((node) => node.type === 'textarea')
  assert(field !== undefined, 'the refusal form did not open')
  assert(opened.button('confirm and merge') === undefined, 'the merge is still offered beside the refusal')
  assert(opened.button('Refuse').props['aria-expanded'] === 'true', "the row's refuse control does not say it opened something")
  field.props.onChange({ target: { value: 'the evidence is not there' } })
  await page.render().button('confirm the refusal').props.onClick()
  await settle()
  const acted = page.requests.find((entry) => entry.name === 'action')
  assert(acted.body.action === 'reject' && acted.body.reason === 'the evidence is not there', JSON.stringify(acted.body))
})

check('the list can be narrowed by the verdict, and the counts are the kernel\'s', () => {
  const veto = { type: 'risk', code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' }
  const rows = [
    pendingRow({ id: 'p-20261210-901', claim: 'first', veto: null }),
    pendingRow({ id: 'p-20261210-902', claim: 'second', veto }),
    pendingRow({ id: 'p-20261210-903', claim: 'third', veto: null }),
  ]
  const page = mountPage({ report: { days: 90, gate: { pending: { total: 3, wouldPass: 2, refused: 1, rows } } } })
  // The filter's own chips: they are pressed-state buttons, and the team control
  // (also a chip) is not one.
  const chips = () => page.render().buttons.filter((button) => button.props['aria-pressed'] !== undefined)
  assert(chips().map((chip) => chip.label).join('|') === 'All 3|Ready 2|Blocked 1', chips().map((chip) => chip.label).join('|'))
  assert(chips()[0].props['aria-pressed'] === 'true', 'the filter does not say which one is on')
  let view = page.render()
  assert(view.text.includes('first') && view.text.includes('second') && view.text.includes('third'), 'the unfiltered table lost a row')

  view.button('Ready 2').props.onClick()
  view = page.render()
  assert(view.text.includes('first') && view.text.includes('third') && !view.text.includes('second'), 'the passing proposals are not the ones shown')
  assert(view.button('Ready 2').props['aria-pressed'] === 'true', 'the filter that is on is not marked')
  assert(view.button('All 3').props['aria-pressed'] === 'false', 'two filters claim to be on')

  view.button('Blocked 1').props.onClick()
  view = page.render()
  assert(view.text.includes('second') && !view.text.includes('first'), 'the refused proposals are not the ones shown')

  // A filter with nothing under it is a sentence, not an empty table — and
  // the filter stays on screen, or there would be no way to turn it off.
  view.button('Ready 2').props.onClick()
  page.store.set({ report: { days: 90, gate: { pending: { total: 1, wouldPass: 0, refused: 1, rows: [rows[1]] } } } })
  view = page.render()
  assert(view.text.includes('no proposal matches this filter'), `an empty filter shows: ${view.text}`)
  assert(view.withClass('nb-inbox').length === 0, 'an empty table is drawn under the filter')
  assert(view.button('All 1') !== undefined, 'a filter that is on disappeared with its rows')
  view.button('All 1').props.onClick()
  assert(page.render().text.includes('second'), 'turning the filter off did not bring the row back')

  // A short list with one verdict needs no filter.
  const plain = mountPage({ report: { days: 90, gate: { pending: { total: 1, wouldPass: 0, refused: 1, rows: [rows[1]] } } } }).render()
  assert(!plain.buttons.some((button) => button.props['aria-pressed'] !== undefined), 'a filter nobody needs is shown')
})

await checkAsync('a chain can be asked for by name, and the kernel decides what it is', async () => {
  const skill = {
    format: 'nebis.trace',
    kind: 'skill',
    ref: 'demo-skill',
    found: true,
    storeScope: 'user',
    skill: {
      name: 'demo-skill',
      live: { scope: 'user', hash: 'abc123', bytes: 120, description: 'a rule somebody reads' },
      shadowed: [{ scope: 'project', hash: 'def456' }],
      versions: [{ hash: 'abc123', at: '2026-12-09T05:00:00.000Z', reason: 'proposal:p-20261209-960' }],
      proposals: [{ id: 'p-20261209-960', bucket: 'merged', action: 'add', at: '2026-12-09T05:00:00.000Z', forced: false, refusal: null }],
      reads: { count: 3, last: '2026-12-10T01:00:00.000Z', inWindow: 3 },
    },
    gaps: ['this store keeps 50 versions of a skill'],
    warnings: [],
  }
  const session = {
    format: 'nebis.trace',
    kind: 'session',
    ref: 's-1',
    found: true,
    storeScope: 'user',
    observedIn: ['user'],
    session: {
      id: 's-1',
      learnable: true,
      records: [
        {
          store: 'user',
          ts: '2026-12-09T05:51:27.134Z',
          tool: 'deepseek-harness',
          outcome: 'failed',
          source: 'native-hook',
          signals: [{ type: 'S1', name: 'tool_exit_nonzero', count: 1, refs: ['exit code 1'] }],
        },
      ],
      batches: [{ id: 'b-1', created: '2026-12-09T06:00:00.000Z', closedAt: null, closeReason: null, produced: null }],
      proposals: [{ id: 'p-20261209-960', storeScope: 'user', bucket: 'merged', scope: 'memory', action: 'add', target: 'w', risk: 'low', signals: ['S1'] }],
    },
    gaps: [],
    warnings: [],
  }
  const proposal = {
    format: 'nebis.trace',
    kind: 'proposal',
    ref: 'p-20261209-960',
    found: true,
    storeScope: 'user',
    bucket: 'rejected',
    proposal: {
      id: 'p-20261209-960',
      ts: '2026-12-09T05:51:27.134Z',
      scope: 'memory',
      action: 'add',
      target: 'w',
      claim: 'a claim',
      risk: 'high',
      status: 'rejected',
      escalate: [],
      forced: false,
      overrode: [],
      rejectedAt: '2026-12-09T06:00:00.000Z',
      reason: 'the evidence is gone',
    },
    refusal: { code: 'evidence-not-observed', category: 'evidence', tone: 'defect', advice: 'the cited session is not in the retained queue' },
    evidence: [{ session: 's-1', step: 0, signal: 'S1', observed: false }],
    merge: null,
    reads: { count: 0, last: null },
    history: [],
    gaps: [],
    warnings: [],
  }
  const traces = { 'demo-skill': skill, 's-1': session, 'p-20261209-960': proposal }
  const focused = []
  const inputNode = { focus: () => focused.push('input') }
  const page = mountPage({
    report: {
      days: 90,
      gate: { pending: { total: 0, rows: [] } },
      consumption: { skills: { total: 1, read: 1, neverRead: [], readRate: 1, names: ['demo-skill'] }, memory: { active: 1 } },
    },
    document: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      getElementById: (id) => (id === 'nb-chain-ref' ? inputNode : null),
    },
    routes: { trace: (body) => (traces[body.ref] ? { ok: true, value: traces[body.ref] } : { ok: false, error: 'no session named nope' }) },
  })
  const form = () => page.render().nodes.find((node) => node.type === 'form')
  const asked = () => page.requests.filter((entry) => entry.name === 'trace').map((entry) => entry.body.ref)
  const refButton = (view, ref) => view.nodes.find((node) => String(node.props?.className ?? '').includes('nb-btn--ref') && node.children.join('') === ref)

  // Nothing is open, and asking for nothing asks the kernel nothing.
  assert(page.render().withClass('nb-chain').length === 0, 'a chain panel is drawn before anything was asked')
  form().props.onSubmit({ preventDefault() {} })
  await settle()
  assert(asked().length === 0, 'an empty lookup reached the kernel')

  // A skill name in the consumption card opens that skill's chain.
  const chip = page.render().nodes.find((node) => node.type === 'button' && node.children.join('') === 'demo-skill')
  assert(chip !== undefined && String(chip.props.className).includes('nb-btn--chip'), 'the skill is not named in the consumption card')
  await chip.props.onClick({ currentTarget: null })
  await settle()
  assert(asked().join(',') === 'demo-skill', asked().join(','))
  let view = page.render()
  assert(view.text.includes('skill') && view.text.includes('demo-skill'), `the skill chain is not shown: ${view.text}`)
  assert(view.text.includes('user:abc123 · 120 bytes'), 'the live body is missing')
  assert(view.text.includes('a rule somebody reads'), 'the description is missing')
  assert(view.text.includes('3 · last 2026-12-10 · 3 in the usage window'), 'the reads are missing')
  assert(view.text.includes('project:def456'), 'the shadowed copy is missing')
  assert(view.text.includes('abc123 · 2026-12-09 · proposal:p-20261209-960'), 'the versions are missing')
  assert(view.text.includes('this store keeps 50 versions of a skill'), 'the gap is missing')
  // The sentence is the kernel's, and it is English: the page says so once rather
  // than leaving a Chinese reader to guess which half is missing.
  assert(view.text.includes('written by the kernel in its own words, in English'), `the kernel's text is not labelled: ${view.text}`)
  assert(view.text.indexOf('written by the kernel') < view.text.indexOf('this store keeps 50 versions'), 'the label comes after the sentence it explains')
  assert(view.button('back') === undefined, 'a chain opened from the page has a way back to nothing')

  // A proposal that touched the skill, followed from the skill's own chain.
  assert(refButton(view, 'p-20261209-960') !== undefined, 'the proposal that wrote the skill is not a control')
  await refButton(view, 'p-20261209-960').props.onClick({ currentTarget: null })
  await settle()
  view = page.render()
  assert(view.text.includes('the evidence is gone'), `the reason a person gave is missing: ${view.text}`)
  assert(view.text.includes('evidence-not-observed · the cited session is not in the retained queue'), 'the refusal is missing')
  assert(view.text.includes('s-1') && view.text.includes('not in the retained queue'), 'the evidence is missing')
  assert(view.button('back') !== undefined, 'no way back to the skill')

  // A third chain, from the proposal's own evidence. The way back is a stack:
  // it returns to the chain that was open last, not to the first one opened.
  await refButton(view, 's-1').props.onClick({ currentTarget: null })
  await settle()
  view = page.render()
  assert(view.text.includes('carried a learnable signal'), `the session chain did not open from the evidence: ${view.text}`)
  view.button('back').props.onClick()
  await settle()
  view = page.render()
  assert(view.text.includes('the evidence is gone') && view.text.includes('evidence-not-observed'), `back from the session did not return to the proposal: ${view.text}`)
  // And back again, to the skill — which is read again rather than restored
  // from a snapshot, because what it says may have changed meanwhile.
  view.button('back').props.onClick()
  await settle()
  view = page.render()
  assert(view.text.includes('a rule somebody reads') && view.button('back') === undefined, 'back did not return to the skill')
  assert(asked().slice(-2).join(',') === 'p-20261209-960,demo-skill', `back did not re-read the chain it returned to: ${asked().join(',')}`)

  // A session, asked for by name: what it produced, and what cites it.
  page.render().nodes.find((node) => node.type === 'input').props.onChange({ target: { value: '  s-1  ' } })
  form().props.onSubmit({ preventDefault() {} })
  await settle()
  assert(asked().at(-1) === 's-1', `the ref was not trimmed: ${asked().at(-1)}`)
  view = page.render()
  assert(view.text.includes('session') && view.text.includes('carried a learnable signal'), `the session chain is not shown: ${view.text}`)
  assert(view.text.includes('2026-12-09 05:51') && view.text.includes('deepseek-harness') && view.text.includes('failed'), 'the turn is missing')
  assert(view.text.includes('S1:tool_exit_nonzero ×1 — exit code 1'), `the signal is missing: ${view.text}`)
  assert(view.text.includes('b-1 · open'), 'the batch is missing')
  assert(view.button('back') === undefined, 'a chain asked for by name has a way back to nothing')

  // A ref the store does not hold is the kernel's sentence, not a blank panel.
  page.render().nodes.find((node) => node.type === 'input').props.onChange({ target: { value: 'nope' } })
  form().props.onSubmit({ preventDefault() {} })
  await settle()
  view = page.render()
  assert(view.text.includes('no session named nope'), `the kernel's sentence is missing: ${view.text}`)

  // Escape closes it, and focus goes back to the control that asked.
  view.withClass('nb-drawer')[0].props.onKeyDown({ key: 'Escape', stopPropagation() {} })
  assert(page.store.get().chain === null, 'Escape did not close the chain')
  assert(focused.join(',') === 'input', `focus went to ${focused.join(',') || 'nowhere'}`)
})

check('recent decisions show what the gate decided, and every row opens its chain', () => {
  const recent = {
    rows: [
      { id: 'p-20261209-961', bucket: 'merged', scope: 'skill', action: 'amend', target: 'precommit', claim: 'a merged claim', risk: 'high', at: '2026-12-09T10:00:00.000Z', forced: true, autoMerged: false, code: null, reason: null, tone: null },
      { id: 'p-20261209-960', bucket: 'rejected', scope: 'memory', action: 'add', target: 'w', claim: 'a refused claim', risk: 'low', at: '2026-12-09T09:00:00.000Z', forced: false, autoMerged: false, code: 'manual', category: 'manual', tone: 'expected', advice: null, reason: 'not the change I wanted', reasonSource: 'human' },
      { id: 'p-20261208-101', bucket: 'rejected', scope: 'skill', action: 'amend', target: 'demo', claim: 'a claim the gate refused', risk: 'high', at: '2026-12-08T10:00:00.000Z', forced: false, autoMerged: false, code: 'below-noise-floor', category: 'quality', tone: 'expected', advice: 'the gain was smaller than the noise', reason: 'below-noise-floor(delta=0.03, 2σ=0.08)', reasonSource: 'kernel' },
      { id: 'p-20261208-100', bucket: 'rolled_back', scope: 'memory', action: 'add', target: 'w', claim: 'a rolled back claim', risk: 'low', at: '2026-12-08T09:00:00.000Z', forced: false, autoMerged: false, code: null, reason: null, tone: null },
      // What an older kernel sends: no sentence for the code, and no record of
      // who refused it.
      { id: 'p-20261208-102', bucket: 'rejected', scope: 'memory', action: 'add', target: 'w', claim: 'a claim refused without advice', risk: 'low', at: '2026-12-08T08:00:00.000Z', forced: false, autoMerged: false, code: 'evidence-not-observed', category: 'evidence', tone: 'defect', advice: null, reason: 'evidence-not-observed(s-old)', reasonSource: null },

    ],
    more: 4,
  }
  const page = mountPage({ open: true, report: { days: 90, gate: { pending: { total: 0, rows: [] }, recent } } })
  const view = page.render()
  assert(view.nodes.some((node) => node.type === 'caption' && node.children.join('') === 'Recent decisions'), 'the table of decisions is missing')
  assert(view.text.includes('a merged claim') && view.text.includes('a refused claim') && view.text.includes('a rolled back claim'), 'a decision is missing')
  assert(view.text.includes('forced') && view.text.includes('not the change I wanted'), `the how and why are missing: ${view.text}`)
  // A person's refusal is their sentence; the badge already says a human decided
  // it, so the kernel's word for that ("manual") is not printed beside it.
  assert(!view.text.split('not the change I wanted')[0].includes('manual'), `a human refusal is labelled with a kernel code: ${view.text}`)
  // A badge is one word and must not wrap. A table cell shrinks to min-content,
  // and for CJK that is a single character: the rendered page showed 已拒 / 绝
  // split across two lines inside the pill, which is the first thing a reader
  // sees and the last thing they can parse.
  const client = fs.readFileSync(CLIENT, 'utf8')
  const verdictRule = /\.nb-verdict\{([^}]*)\}/.exec(client)?.[1] ?? ''
  assert(verdictRule.includes('white-space:nowrap'), 'the verdict badge can wrap inside a narrow column')
  // A refusal by the kernel is shown in the kernel's sentence, not as its raw
  // message; a refusal by a person is shown in that person's words.
  assert(view.text.includes('the gain was smaller than the noise'), 'the kernel\'s sentence for a refusal is missing')
  assert(!view.text.includes('delta=0.03'), `a kernel message is shown as if a person had written it: ${view.text}`)
  assert(view.text.includes('evidence-not-observed(s-old)'), `a refusal this page has no sentence for shows nothing: ${view.text}`)

  assert(view.text.includes('2026-12-09') && view.text.includes('2026-12-08'), 'the dates are missing')
  assert(view.text.includes('4 more in this window'), 'the cap is not admitted')
  // Green on this page means "this one can go through" (the pending verdict). A
  // green pill reading 已拒绝 would mean the opposite of that, so a rejection is
  // coloured by its fault tone or left neutral, and a merge keeps the green.
  const badgeClasses = view.nodes
    .filter((node) => String(node.props?.className ?? '').includes('nb-verdict'))
    .map((node) => String(node.props.className))
  assert(badgeClasses.filter((name) => name.includes('nb-verdict--unknown')).length >= 2, `a rejection or a rollback is coloured like a pass: ${badgeClasses.join(' | ')}`)
  assert(badgeClasses.some((name) => name.includes('nb-verdict--expected')), `the merge lost its green: ${badgeClasses.join(' | ')}`)
  assert(!badgeClasses.some((name) => name.includes('nb-verdict--undefined')), `a badge got no tone: ${badgeClasses.join(' | ')}`)
  const refs = view.nodes.filter((node) => String(node.props?.className ?? '').includes('nb-btn--ref')).map((node) => node.children.join(''))
  assert(refs.join(',') === 'p-20261209-961,p-20261209-960,p-20261208-101,p-20261208-100,p-20261208-102', refs.join(','))

  // Nothing decided: no fold at all.
  const empty = mountPage({ report: { days: 90, gate: { pending: { total: 0, rows: [] }, recent: { rows: [], more: 0 } } } }).render()
  assert(!empty.text.includes('Recent decisions'), 'a fold with nothing in it is drawn')
})

await checkAsync('a merge that would settle the proposal is not offered, and the summary says what accept does', async () => {
  // `settles` is the kernel's answer to "what does accept do with a proposal it
  // refuses" — move it to rejected/ with its own sentence, or leave it waiting.
  // The page offers the merge only for the second kind, and follows the flag
  // rather than a table of its own: the two disagreeing cases below are types
  // this kernel never writes, and are here to pin that the flag wins.
  const vetoes = {
    target: { type: 'target', settles: true, code: 'base-hash-mismatch', category: 'stale', tone: 'defect', detail: 'base hash mismatch', advice: 'the body changed' },
    rule: { type: 'rule', settles: true, code: 'second-control-layer', category: 'policy', tone: 'policy', detail: 'x', advice: 'a body may not instruct its own reviewer' },
    unreadable: { type: 'unreadable', settles: false, code: 'not-evaluated', category: 'unknown', tone: 'unknown', detail: 'the kernel could not judge it', advice: null },
    stated: { type: 'risk', settles: true, code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' },
    waiting: { type: 'target', settles: false, code: 'base-hash-mismatch', category: 'stale', tone: 'defect', detail: 'base hash mismatch', advice: 'the body changed' },
  }
  for (const [name, veto] of Object.entries(vetoes)) {
    const page = mountPage({
      report: oneWaiting(pendingRow({ id: 'p-20261210-905', veto })),
      routes: {
        proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-905', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [] } } }),
      },
    })
    await page.render().button('View issue').props.onClick()
    await settle()
    const opened = page.render()
    // `accept` moves a settling proposal to rejected/ with the kernel's own
    // sentence; a button labelled "merge" would do the opposite of its label.
    const offered = opened.button('confirm and merge') !== undefined
    assert(offered === (name === 'waiting'), `${name}: merge offered=${offered}`)
    assert(opened.button('refuse this one') !== undefined, `${name}: the refusal is not offered`)
    if (name === 'unreadable') {
      assert(opened.text.includes('the kernel could not judge this proposal'), `${name}: ${opened.text}`)
      assert(!opened.text.includes('nebis proposal accept'), `${name}: the command is shown for a proposal the kernel could not judge`)
    } else if (veto.settles) {
      assert(opened.text.includes('the kernel refuses this and moves the proposal to rejected'), `${name}: the summary does not say what accept does: ${opened.text}`)
      assert(!opened.text.includes('nebis proposal accept'), `${name}: the command that would settle it is shown as the one that will run`)
    } else {
      assert(opened.text.includes('the gate would refuse this now'), `${name}: the hint does not say what can be done: ${opened.text}`)
    }
  }
  // An older kernel states no flag; the types then say which is which.
  const older = mountPage({
    report: oneWaiting(pendingRow({ id: 'p-20261210-907', veto: { type: 'target', code: 'base-hash-mismatch', category: 'stale', tone: 'defect', detail: 'x', advice: 'y' } })),
    routes: { proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-907', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [] } } }) },
  })
  await older.render().button('View issue').props.onClick()
  await settle()
  assert(older.render().button('confirm and merge') === undefined, 'a target fence from a kernel that states no flag is offered a merge')
  // A risk or gate veto leaves the proposal waiting: the page offers the merge
  // and lets the kernel say no.
  const risk = mountPage({
    report: oneWaiting(pendingRow({ id: 'p-20261210-906', veto: { type: 'risk', settles: false, code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' } })),
    routes: {
      proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-906', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'high', evidence: [] } } }),
    },
  })
  await risk.render().button('View issue').props.onClick()
  await settle()
  assert(risk.render().button('confirm and merge') !== undefined, 'the page refused on its own for a veto a human could wave through')
})

await checkAsync('the summary can ask the kernel why, and shows what it answered', async () => {
  const veto = { type: 'risk', settles: false, code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' }
  const page = mountPage({
    report: oneWaiting(pendingRow({ id: 'p-20261210-908', veto })),
    routes: {
      proposal: () => ({
        ok: true,
        value: {
          bucket: 'pending',
          proposal: { id: 'p-20261210-908', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'high', evidence: [] },
        },
      }),
      explain: () => ({
        ok: true,
        value: {
          format: 'nebis.explain',
          formatVersion: 1,
          kind: 'proposal',
          ref: 'p-20261210-908',
          code: 'replay-run-missing',
          category: 'evidence',
          tone: 'defect',
          label: 'the evidence does not describe this change',
          advice: 'cite a run that measured this body',
          verdict: 'refused',
          error: null,
          veto,
          proposal: { id: 'p-20261210-908' },
          count: null,
          lastAt: null,
          example: null,
          days: null,
        },
      }),
    },
  })
  await page.render().button('View issue').props.onClick()
  await settle()
  // Not asked for until the reader asks: it is a kernel spawn.
  assert(!page.requests.some((entry) => entry.name === 'explain'), 'the page asked the kernel before the reader did')
  const control = page.render().button('why this verdict')
  assert(control !== undefined, 'the summary offers no explanation')
  assert(control.props['aria-expanded'] === 'false', 'a closed explanation says it is open')
  await control.props.onClick()
  await settle()
  const asked = page.requests.filter((entry) => entry.name === 'explain')
  assert(asked.length === 1, `asked ${asked.length} times`)
  assert(asked[0].body.id === 'p-20261210-908' && asked[0].body.locale === 'en', JSON.stringify(asked[0].body))
  let view = page.render()
  // The verdict sentence is the page's; the label and the advice are the kernel's.
  assert(view.text.includes('refused — the sentence below is the kernel'), `no verdict sentence: ${view.text}`)
  assert(view.text.includes('the evidence does not describe this change'), 'the category label is missing')
  assert(view.text.includes('cite a run that measured this body'), 'the advice is missing')
  assert(view.button('why this verdict').props['aria-expanded'] === 'true', 'an open explanation says it is closed')
  // Asking again closes it, and asks nothing more.
  await view.button('why this verdict').props.onClick()
  await settle()
  assert(page.store.get().why === null, 'the explanation did not close')
  assert(page.requests.filter((entry) => entry.name === 'explain').length === 1, 'closing the explanation asked again')
  assert(!page.render().text.includes('cite a run that measured this body'), 'a closed explanation is still on the page')

  // A kernel that refuses to answer says so, in its own sentence.
  const refused = mountPage({
    report: oneWaiting(pendingRow({ id: 'p-20261210-909', veto })),
    routes: {
      proposal: () => ({
        ok: true,
        value: { bucket: 'pending', proposal: { id: 'p-20261210-909', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'high', evidence: [] } },
      }),
      explain: () => ({ ok: false, error: 'no proposal named p-20261210-909' }),
    },
  })
  await refused.render().button('View issue').props.onClick()
  await settle()
  await refused.render().button('why this verdict').props.onClick()
  await settle()
  assert(refused.render().text.includes('no proposal named p-20261210-909'), `the kernel's sentence is missing: ${refused.render().text}`)
})

await checkAsync('each panel remembers its own opener, and a chain falls back to the one under it', async () => {
  const focused = []
  const node = (name, connected = true) => ({ focus: () => focused.push(name), isConnected: connected })
  const mount = () =>
    mountPage({
      report: oneWaiting(),
      routes: {
        proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [{ session: 's-1', step: 0, signal: 'S2' }] } } }),
        trace: () => ({ ok: true, value: { format: 'nebis.trace', kind: 'session', ref: 's-1', found: true, session: { id: 's-1', learnable: false, records: [], batches: [], proposals: [] }, gaps: [], warnings: [] } }),
      },
    })
  const refOf = (page) => page.render().nodes.find((n) => String(n.props?.className ?? '').includes('nb-btn--ref') && n.children.join('') === 's-1')
  const escapeChain = (page) => page.render().withClass('nb-chain')[0].props.onKeyDown({ key: 'Escape', stopPropagation() {} })

  // The chain's own opener is still on the page: closing it returns to that,
  // and the summary's own opener is untouched by it.
  const page = mount()
  await page.render().button('Review').props.onClick({ currentTarget: node('review') })
  await settle()
  await refOf(page).props.onClick({ currentTarget: node('ref') })
  await settle()
  assert(page.render().withClass('nb-chain').length === 1, 'the chain did not open')
  escapeChain(page)
  assert(focused.join(',') === 'ref', `closing the chain moved focus to ${focused.join(',') || 'nowhere'}`)
  page.render().button('cancel').props.onClick()
  assert(focused.join(',') === 'ref,review', `closing the summary moved focus to ${focused.join(',')}`)

  // The chain was opened from a control that is gone with the document it was
  // in: focus falls back to the control that opened the summary rather than
  // to the body.
  const orphaned = mount()
  await orphaned.render().button('Review').props.onClick({ currentTarget: node('review') })
  await settle()
  await refOf(orphaned).props.onClick({ currentTarget: node('gone', false) })
  await settle()
  escapeChain(orphaned)
  orphaned.render().button('cancel').props.onClick()
  assert(focused.join(',') === 'ref,review,review,review', `focus after two closes: ${focused.join(',')}`)
})

await checkAsync('a filter does not take away the document being read, and is dropped when its rows are gone', async () => {
  const timers = []
  let revision = 1
  let report = {
    days: 90,
    gate: {
      pending: {
        total: 2,
        wouldPass: 1,
        refused: 1,
        rows: [pendingRow({ id: 'p-20261210-901', claim: 'first' }), pendingRow({ id: 'p-20261210-902', claim: 'second', veto: { type: 'risk', code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' } })],
      },
    },
  }
  const page = mountPage({
    timers,
    report,
    routes: {
      revision: () => ({ ok: true, value: { revision, watching: true, scope: 'user' } }),
      report: () => ({ ok: true, revision, value: { ...report, locale: 'en' } }),
      proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-902', claim: 'second', scope: 'memory', action: 'add', target: 'w', risk: 'high', evidence: [] } } }),
    },
  })
  page.element.type(page.element.props)
  const cleanup = page.effects[0]()
  const tick = async () => {
    const next = timers.shift()
    assert(typeof next === 'function', 'the loop stopped scheduling itself')
    next()
    await settle()
  }
  await settle()
  page.render().button('Blocked 1').props.onClick()
  await page.render().button('View issue').props.onClick()
  await settle()
  assert(page.render().button('confirm and merge') !== undefined, 'the summary did not open')
  // The filter now says "would pass". The row is not one of them, and it
  // stays anyway: narrowing a list must not take away a document being read.
  page.render().button('Ready 1').props.onClick()
  let view = page.render()
  assert(view.text.includes('second') && view.button('confirm and merge') !== undefined, `the open panel was filtered out: ${view.text}`)
  // The store moves and nothing matches the filter: it is turned off rather
  // than left to greet the next proposals with "nothing matches".
  revision = 2
  report = { days: 90, gate: { pending: { total: 0, wouldPass: 0, refused: 0, rows: [] } } }
  await tick()
  view = page.render()
  assert(view.button('Ready 1') === undefined && !view.text.includes('no proposal matches this filter'), `a filter outlived its rows: ${view.text}`)
  assert(page.store.get().filter === 'all', `the filter is still ${page.store.get().filter} with nothing left to filter`)
  // …and the next proposals are not greeted by a filter nobody can see.
  revision = 3
  report = { days: 90, gate: { pending: { total: 1, wouldPass: 0, refused: 1, rows: [pendingRow({ id: 'p-20261210-903', claim: 'third', veto: { type: 'risk', code: 'replay-run-missing', category: 'evidence', tone: 'defect', detail: '', advice: 'no run' } })] } } }
  await tick()
  assert(page.render().text.includes('third'), `the next proposals were filtered out by a filter that is not on screen: ${page.render().text}`)
  cleanup()
})

await checkAsync('a write the kernel refused after its panel closed is still reported', async () => {
  let answer = null
  const page = mountPage({
    report: oneWaiting(),
    routes: {
      proposal: () => ({ ok: true, value: { bucket: 'pending', proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'low', evidence: [] } } }),
      action: () =>
        new Promise((resolve) => {
          answer = () => resolve({ ok: false, error: 'p-20261210-900 rejected: base hash mismatch' })
        }),
    },
  })
  await page.render().button('Review').props.onClick()
  await settle()
  const sent = page.render().button('confirm and merge').props.onClick()
  // The reader closes the panel while the kernel is deciding.
  page.render().withClass('nb-drawer')[0].props.onKeyDown({ key: 'Escape', stopPropagation() {} })
  assert(page.render().withClass('nb-drawer').length === 0, 'Escape did not close the panel')
  answer()
  await sent
  await settle()
  const view = page.render()
  assert(view.text.includes('p-20261210-900 was not merged'), `a refused merge is not reported: ${view.text}`)
  assert(view.text.includes('p-20261210-900 rejected: base hash mismatch'), `the kernel's sentence is missing: ${view.text}`)
  assert(!view.text.includes('export --write'), 'a merge that did not happen is followed by an export')
})

await checkAsync("kernel values are named in the reader's language, and a long session is capped", async () => {
  const turns = (n) => Array.from({ length: n }, (_, index) => ({ ts: `2026-12-09T05:${String(index).padStart(2, '0')}:00.000Z`, tool: 'deepseek-harness', outcome: 'ok', source: 'native-hook', signals: [] }))
  const session = {
    format: 'nebis.trace',
    kind: 'session',
    ref: 's-1',
    found: true,
    storeScope: 'user',
    observedIn: ['user'],
    session: {
      id: 's-1',
      learnable: false,
      records: turns(25),
      batches: [{ id: 'b-1', created: '2026-12-09T06:00:00.000Z', closedAt: '2026-12-09T07:00:00.000Z', closeReason: 'done', produced: 2 }, { id: 'b-2', created: '2026-12-09T08:00:00.000Z', closedAt: '2026-12-09T09:00:00.000Z', closeReason: 'cancelled', produced: 0 }, { id: 'b-3', created: '2026-12-09T10:00:00.000Z', closedAt: null, closeReason: null, produced: null }],
      proposals: [{ id: 'p-1', storeScope: 'user', bucket: 'merged', scope: 'preset', action: 'config', target: 'profile', risk: 'high', signals: [] }, { id: 'p-2', storeScope: 'user', bucket: 'merged', scope: 'memory', action: 'add', target: 'w', risk: 'low', signals: [] }],
    },
    gaps: [],
    warnings: [],
  }
  const proposal = (id, merge) => ({
    format: 'nebis.trace',
    kind: 'proposal',
    ref: id,
    found: true,
    storeScope: 'user',
    bucket: 'merged',
    proposal: { id, ts: '2026-12-09T05:00:00.000Z', scope: 'skill', action: 'amend', target: 'demo-skill', claim: 'a claim', risk: 'low', status: 'merged', forced: false, overrode: [] },
    refusal: null,
    evidence: [],
    merge,
    reads: { count: 0, last: null },
    history: [],
    gaps: [],
    warnings: [],
  })
  const traces = { 's-1': session, 'p-1': proposal('p-1', { kind: 'skill', target: 'demo-skill', live: true }), 'p-2': proposal('p-2', { kind: 'memory', id: 'm-1', lifecycle: 'rolled_back' }) }
  const wanted = {
    en: { back: 'back', never: 'never read', earlier: '5 earlier turns are not shown', done: 'b-1 · closed · produced 2', cancelled: 'b-2 · cancelled', open: 'b-3 · open', object: 'preset/config', live: 'demo-skill · this body is live', lifecycle: 'memory m-1 · rolled back' },
    zh: { back: '返回', never: '没人读过', earlier: '更早的 5 轮没有显示', done: 'b-1 · 已关闭 · 产出 2 条', cancelled: 'b-2 · 已取消', open: 'b-3 · 打开', object: '预设/配置', live: 'demo-skill · 这个正文仍是当前生效的', lifecycle: '记忆 m-1 · 被回滚' },
  }
  for (const locale of ['en', 'zh']) {
    const page = mountPage({
      locale,
      report: {
        days: 90,
        gate: { pending: { total: 0, rows: [] }, recent: { rows: [{ id: 'p-3', bucket: 'rejected', scope: 'preset', action: 'config', target: 'profile', claim: 'a preset change', risk: 'high', at: '2026-12-09T05:00:00.000Z', forced: false, autoMerged: false, code: 'preset-changes-are-never-applied', category: 'policy', tone: 'policy', advice: null, reason: 'never applied', reasonSource: 'kernel' }], more: 0 } },
        consumption: { skills: { total: 1, read: 0, neverRead: ['demo-skill'], readRate: 0, names: ['demo-skill'] }, memory: { active: 1 } },
      },
      routes: { trace: (body) => (traces[body.ref] ? { ok: true, value: traces[body.ref] } : { ok: false, error: 'no such ref' }) },
    })
    const words = wanted[locale]
    let view = page.render()
    const chip = view.nodes.find((n) => n.type === 'button' && n.children.join('') === 'demo-skill')
    assert(chip !== undefined, `${locale}: the skill is not a chip: ${view.text}`)
    assert(chip.props.title === words.never, `${locale}: the never-read chip says "${chip.props.title}"`)
    assert(view.text.includes(locale === 'zh' ? '预设 · 配置' : 'preset · config'), `${locale}: a preset change is not named: ${view.text}`)
    const ref = (name) => view.nodes.find((n) => String(n.props?.className ?? '').includes('nb-btn--ref') && n.children.join('') === name)
    view.nodes.find((n) => n.type === 'input').props.onChange({ target: { value: 's-1' } })
    view.nodes.find((n) => n.type === 'form').props.onSubmit({ preventDefault() {} })
    await settle()
    view = page.render()
    for (const phrase of [words.earlier, words.done, words.cancelled, words.open, words.object]) {
      assert(view.text.includes(phrase), `${locale}: the session chain is missing "${phrase}": ${view.text}`)
    }
    // The skill a merge wrote is a chain of its own, not a word.
    assert(ref('p-1') !== undefined, `${locale}: the proposal that cites the session is not a control: ${view.text}`)
    await ref('p-1').props.onClick({ currentTarget: null })
    await settle()
    view = page.render()
    assert(ref('demo-skill') !== undefined && view.text.includes(words.live), `${locale}: the merged skill is not a control: ${view.text}`)
    const back = view.buttons.find((button) => button.label === words.back)
    assert(back !== undefined, `${locale}: no way back to the session`)
    back.props.onClick()
    await settle()
    view = page.render()
    assert(ref('p-2') !== undefined, `${locale}: back did not return to the session: ${view.text}`)
    await ref('p-2').props.onClick({ currentTarget: null })
    await settle()
    view = page.render()
    assert(view.text.includes(words.lifecycle), `${locale}: the memory entry's state is not named: ${view.text}`)
  }
})

check('the browser half registers one page and one sidebar entry', () => {  const entry = loadClient()

  const pkg = JSON.parse(fs.readFileSync(path.join(DSH, 'package.json'), 'utf8'))
  // The loader keys modules by package name; a mismatch silently loads nothing.
  assert(entry.id === pkg.name, `id=${entry.id}, package=${pkg.name}`)
  const plugin = entry.factory((name) => (name === 'react' ? REACT_STUB : {}))
  assert(Array.isArray(plugin.inject) && plugin.inject.includes('slots') && plugin.inject.includes('locale'), JSON.stringify(plugin.inject))
  const { ctx, effects, registrations, dictionaries } = fakeContext()
  plugin.apply(ctx)

  const slots = registrations.filter((row) => row.options !== undefined).map((row) => row.options)
  const main = slots.find((row) => row.name === 'main')
  const sidebar = slots.find((row) => row.name === 'sidebar.panellist')
  assert(main && main.key === 'nebis', `main=${JSON.stringify(main)}`)
  // The same id addresses the main entry: a mismatch throws in the layout at
  // click time, which is the worst moment to find out.
  assert(sidebar && sidebar.id === main.key, `sidebar=${JSON.stringify(sidebar)}`)
  assert(typeof sidebar.label() === 'string' && sidebar.label().length > 0, 'the sidebar label is empty')
  assert(effects.length >= 3, `effects=${effects.length}`)
  assert(effects.every((row) => typeof row.label === 'string' && row.label.startsWith('nebis:')), 'an effect has no owner label')
  assert(dictionaries.nebis !== undefined, 'no dictionary was registered')

  // Unloading must dispose everything the effects returned.
  for (const row of effects) {
    if (typeof row.dispose === 'function') row.dispose()
  }
})

await checkAsync('the page keeps asking when there is no watcher, and retries after a failure', async () => {
  // A client that only refetches when a watcher bumps the revision freezes the
  // page on any store that cannot be watched; a client that records the revision
  // before the fetch stops retrying after one failure. Both are silent — the page
  // looks alive while showing old numbers — so they are driven here with fake
  // timers and a scripted Host.
  const timers = []
  let failing = false
  const page = mountPage({
    timers,
    routes: {
      // A store nobody can watch: the revision never moves.
      revision: () => ({ ok: true, value: { revision: 1, watching: false, scope: 'user' } }),
      report: () =>
        failing
          ? { ok: false, error: 'the kernel did not answer' }
          : { ok: true, revision: 1, value: { format: 'nebis.report', days: 90, store: { path: '/x' }, locale: 'en' } },
    },
  })
  page.element.type(page.element.props) // runs the hooks, including the poll effect
  assert(page.effects.length === 1, `expected one poll effect, got ${page.effects.length}`)
  const cleanup = page.effects[0]()
  const step = async () => {
    const next = timers.shift()
    assert(typeof next === 'function', 'the loop stopped scheduling itself')
    next()
    await settle()
  }
  const reports = () => page.requests.filter((entry) => entry.name === 'report').length
  /** Step until the page asks for a report again, or give up after its cadence. */
  const stepUntilAsked = async (from) => {
    for (let i = 0; i < 4 && reports() === from; i += 1) await step()
    return reports() > from
  }

  await settle() // the first tick runs on mount
  assert(reports() === 1, `cold page fetched ${reports()} reports`)
  assert(page.store.get().phase === 'ready', `the page is in phase ${page.store.get().phase}`)

  // Five more ticks with no watcher and no change. The page must refetch on its
  // own cadence (every 4th tick) rather than sit on the first answer forever.
  for (let i = 0; i < 5; i += 1) await step()
  assert(reports() >= 2, `no watcher and no refetch: ${reports()} report(s) in 6 ticks`)

  // Now a failed report: the page must try again rather than accept the failure
  // as the current state and go quiet.
  failing = true
  assert(await stepUntilAsked(reports()), 'a failed report was never retried')
  assert(page.store.get().error === 'the kernel did not answer', 'the failure is not shown')
  // A healthy revision poll is not a fresh report: the banner stays while the
  // numbers on the page are still the old ones.
  await step()
  assert(page.store.get().error === 'the kernel did not answer', 'a stale page dropped its warning')
  // …and a report that reads again clears it.
  failing = false
  assert(await stepUntilAsked(reports()), 'the retry never happened')
  assert(page.store.get().error === null && page.store.get().phase === 'ready', 'a successful retry left the failure banner up')
  cleanup()
})

await checkAsync('a failed report is tried again even when the store is watched', async () => {
  // With a watcher the revision moves on a change, and nothing else — so a
  // report that failed while the store sat still would be the page's last
  // answer until the next change, however long that is.
  const timers = []
  let failing = false
  let revision = 7
  const page = mountPage({
    timers,
    routes: {
      revision: () => ({ ok: true, value: { revision, watching: true, scope: 'user' } }),
      report: () =>
        failing
          ? { ok: false, error: 'the kernel did not answer' }
          : { ok: true, revision, value: { format: 'nebis.report', days: 90, locale: 'en' } },
    },
  })
  page.element.type(page.element.props)
  const cleanup = page.effects[0]()
  const step = async () => {
    const next = timers.shift()
    assert(typeof next === 'function', 'the loop stopped scheduling itself')
    next()
    await settle()
  }
  const reports = () => page.requests.filter((entry) => entry.name === 'report').length

  await settle()
  assert(reports() === 1, `cold page fetched ${reports()} reports`)
  assert(page.store.get().report !== null && page.store.get().error === null, 'the first report did not load')

  // The store changes, and the report that would describe it fails.
  revision = 8
  failing = true
  await step()
  const asked = reports()
  assert(asked === 2, `the page did not refetch after the store changed (${asked})`)
  assert(page.store.get().error === 'the kernel did not answer', 'the failure is not shown')

  // Nothing changes after that. A page that recorded the failed attempt as its
  // current answer would sit on the old numbers until the next change, however
  // long that is.
  failing = false
  for (let i = 0; i < 4 && reports() === asked; i += 1) await step()
  assert(reports() === asked + 1, 'a failed report was never tried again on a watched store')
  assert(page.store.get().error === null && page.store.get().report !== null, 'the retry did not replace the failure')
  cleanup()
})

/**
 * The page's tree against a fixture report, for the tests that only read it.
 *
 * The React stub in this file cannot run a real render, so the page is walked
 * 按渲染顺序检查摘要、待办和统计，避免操作区再次被统计挤到下方。
 */
function renderPage(report, meta = {}) {
  const page = mountPage({ report, meta: { revision: 1, watching: true, ...meta } })
  return page.element.type(page.element.props)
}

/** Every element of a rendered tree, in the order it was painted. */
function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    visit({ type: '#text', props: {}, children: [], text: String(node) })
    return
  }
  if (typeof node !== 'object') return
  // A component is rendered by calling it, the way a renderer would; its
  // children are only *elements* until then.
  if (typeof node.type === 'function') {
    walk(node.type(node.props), visit)
    return
  }
  visit(node)
  // The stylesheet is a text node too, and a phrase a test looks for could just
  // as well be a class name in it.
  if (node.type === 'style') return
  for (const child of node.children ?? []) walk(child, visit)
}

const FIXTURE_REPORT = {
  format: 'nebis.report',
  days: 90,
  generatedAt: '2026-12-10T09:00:00.000Z',
  kernel: { version: '0.1.10' },
  store: { scope: 'user', path: '/tmp/store' },
  retention: { queue: 90, replay: 90, batches: 90, usage: 180 },
  capture: { records: 762, learnable: 137, learnableRate: 0.18 },
  reflection: { batches: { closed: 6, productive: 2, empty: 4 }, proposalsFiled: 7 },
  gate: {
    filed: 7,
    merged: { total: 2, acceptRate: 0.4 },
    rejected: { total: 0, byCode: [] },
    rolledBack: { total: 3 },
    pending: {
      total: 2,
      outsideWindow: 0,
      wouldPass: 0,
      refused: 2,
      oldestDays: 1,
      rows: [
        {
          id: 'p-20261209-960',
          scope: 'memory',
          action: 'add',
          target: 'w',
          claim: 'no-project root test',
          risk: 'high',
          confidence: 'medium',
          ageDays: 1,
          veto: {
            type: 'risk',
            code: 'evidence-not-observed',
            category: 'evidence',
            tone: 'defect',
            detail: 'evidence-not-observed(s)',
            advice: 'the cited session is not in the retained queue',
          },
        },
      ],
    },
  },
  consumption: { skills: { total: 1, read: 1, neverRead: [], readRate: 1, names: ['nebis-memory'] }, memory: { active: 2 } },
  history: { days: 0 },
  coverage: { queue: { complete: true }, usage: { complete: true } },
  warnings: [],
}

check('首屏依次展示摘要、待审阅列表和运行概况', () => {
  const tree = renderPage(FIXTURE_REPORT)
  const nodes = []
  walk(tree, (node) => nodes.push(node))
  const withClass = (name) => nodes.filter((n) => String(n.props?.className ?? '').split(' ').includes(name))
  const text = nodes.map((n) => n.text ?? '').join(' ')

  const at = (name) => nodes.findIndex((n) => String(n.props?.className ?? '').split(' ').includes(name))
  assert(at('nb-summary') >= 0 && at('nb-inbox') > at('nb-summary'), '摘要应紧邻待办之前')
  assert(at('nb-actions') > at('nb-inbox') && at('nb-flow') > at('nb-actions'), '提案操作必须排在运行概况之前')
  assert(withClass('nb-inbox')[0].type === 'ul' && withClass('nb-entry')[0].type === 'li', '待办应使用语义化列表')
  assert(at('nb-claim') < at('nb-verdict') && at('nb-verdict') < at('nb-id'), '先展示提案，再展示状态与编号')
  assert(withClass('nb-id')[0].children.join('') === 'p-20261209-960', '提案编号丢失')

  // Four stages, each with its own bar: a chain of stages, not a narrowing funnel.
  assert(withClass('nb-stage').length === 4, `${withClass('nb-stage').length} stages`)
  assert(withClass('nb-bar').length === 4, `${withClass('nb-bar').length} bars`)

  // The facts a reader needs are on the page.
  assert(text.includes('2 proposals to review'), 'the count waiting is missing')
  assert(text.includes('Oldest · 1 day'), 'the longest wait is missing')
  assert(text.includes('no-project root test'), 'the proposal text is missing')
  assert(text.includes('blocked by the risk table'), 'the verdict is missing')
  assert(text.includes('the cited session is not in the retained queue'), 'the advice is missing')
  // How well the evidence supports the claim, as the kernel computed it.
  assert(text.includes('confidence: medium'), `the row does not carry its confidence: ${text}`)
  // The refusal code used to be printed twice, once as the code and once again
  // inside the detail; it must appear once.
  assert(text.split('evidence-not-observed').length - 1 === 1, 'the refusal code is printed more than once')

  // The row's three controls open something; none of them is the merge, which
  // lives in the summary the first of them opens.
  const labels = nodes.filter((n) => n.type === 'button').map((n) => n.children.join(''))
  assert(
    labels.includes('View issue') && labels.includes('Refuse') && labels.includes('Source'),
    `the row's controls: ${labels.join(', ')}`,
  )
  assert(!labels.includes('confirm and merge'), 'the merge button is on the row')
  assert(!text.includes('go to them'), '不再重复提示跳转到待办')

  const idle = []
  walk(
    renderPage({ ...FIXTURE_REPORT, gate: { ...FIXTURE_REPORT.gate, pending: { total: 0, wouldPass: 0, refused: 0, oldestDays: 0, rows: [] } } }),
    (node) => idle.push(node),
  )
  const idleText = idle.map((n) => n.text ?? '').join(' ')
  assert(idleText.includes('No pending proposals'), 'the first card does not say nothing is waiting')
  assert(!idle.some((n) => String(n.props?.className ?? '').split(' ').includes('nb-inbox')), 'an empty table is drawn')
})

check('what the loop loses is on the page, and a healthy loop is not cluttered with it', () => {
  const paintOf = (report) => {
    const nodes = []
    walk(renderPage(report), (node) => nodes.push(node))
    return { nodes, text: nodes.map((n) => n.text ?? '').join(' ').replace(/\s+/g, ' ') }
  }
  const textOf = (report) => paintOf(report).text
  const lossy = {
    ...FIXTURE_REPORT,
    capture: {
      records: 100,
      learnable: 20,
      learnableRate: 0.2,
      malformed: 2,
      dropped: { total: 3, byReason: { 'lock-timeout': 2, 'unknown-tool': 1 } },
    },
    reflection: { batches: { closed: 4, productive: 2, empty: 1, undecided: 1, unreadable: 1 }, proposalsFiled: 5 },
    gate: { ...FIXTURE_REPORT.gate, merged: { total: 4, forced: 2, autoMerged: 1, acceptRate: 0.5 } },
    consumption: {
      skills: { total: 3, read: 1, neverRead: ['old-skill', 'unused-skill'], names: ['old-skill', 'read-skill', 'unused-skill'], readRate: 0.333 },
      memory: { active: 5, scheduled: 1, expired: 2, retired: 1, rolled_back: 0, superseded: 0, proposed: 0 },
    },
  }
  const lossyPaint = paintOf(lossy)
  const text = lossyPaint.text
  assert(text.includes('3 dropped, not recorded (lock-timeout ×2, unknown-tool ×1)'), `dropped turns: ${text}`)
  assert(text.includes('78 not learnable') && text.includes('2 unreadable'), `the capture split does not separate unreadable records: ${text}`)
  assert(text.includes('batches with no recorded outcome: 1'), 'batches with no recorded outcome')
  assert(text.includes('batch files that could not be read: 1'), 'batch files that could not be read')
  // A merge the kernel recorded as forced is either a person overriding a rule
  // or the store's own auto-merge, which it writes in the same shape. The page
  // prints both counts, and says which is which.
  assert(text.includes('2 merged with --force'), 'forced merges')
  assert(text.includes('of those, 1 automatically (AUTO_MERGE_MEMORY_ADD)'), 'automatic merges')
  // A count of skills nobody opened is a budget question, and a budget question
  // needs names: the skills are listed, and the ones nobody opened are marked.
  const never = lossyPaint.nodes.filter((node) => String(node.props?.className ?? '').includes('nb-skill--never'))
  assert(never.map((node) => node.children.join('')).join(',') === 'old-skill,unused-skill', `the skills nobody read are not named (${never.length})`)
  const read = lossyPaint.nodes.filter((node) => node.type === 'button' && node.children.join('') === 'read-skill')
  assert(read.length === 1 && !String(read[0].props.className).includes('nb-skill--never'), 'a skill that was read is marked as unread')
  // Memory, by where each claim is in its life — and the two ways a claim
  // stops applying are not added back together.
  assert(text.includes('5 active') && text.includes('1 scheduled'), 'active and scheduled memory')
  assert(text.includes('2 expired') && text.includes('1 retired'), 'expired and retired memory')
  assert(text.includes('expired: its date passed and nobody retired it'), 'what expired means')

  const calm = textOf(FIXTURE_REPORT)
  for (const phrase of ['dropped', 'could not be read', 'unreadable', '--force', 'expired']) {
    assert(!calm.includes(phrase), `a loop that lost nothing still says "${phrase}"`)
  }
  assert(calm.includes('memory 2 active'), 'a loop with nothing to flag still says what it holds')

  // A count of zero is still a fact a reader looks for, but it is not a part of
  // the bar: the legend entry has no swatch.
  const gateLegend = []
  walk(renderPage(FIXTURE_REPORT), (node) => {
    if (String(node.props?.className ?? '').split(' ').includes('nb-legend__key')) gateLegend.push(node)
  })
  const zero = gateLegend.find((node) => node.children.join('').includes('0 rejected'))
  assert(zero !== undefined, 'the gate legend does not say how many were rejected')
  assert(zero.children.filter((child) => child !== null && child !== undefined).length === 1, 'a count of zero is drawn with a swatch')
})

check('the folded sections carry the rest of the loop', () => {
  // The folds are closed by default, so nothing inside them is on the first
  // screen; a test that only reads the first screen would not notice if they
  // were emptied.
  const page = mountPage({
    open: true,
    report: {
      ...FIXTURE_REPORT,
      capture: { ...FIXTURE_REPORT.capture, byTool: [{ tool: 'deepseek-harness', records: 745, failed: 38, corrections: 95 }] },
      gate: {
        ...FIXTURE_REPORT.gate,
        rejected: {
          total: 2,
          unclassified: 0,
          byCode: [
            { code: 'below-noise-floor', category: 'quality', tone: 'expected', label: 'measured and did not clear the bar', count: 2, example: 'the gain was inside the noise', advice: 'measure a bigger change' },
            // A human's refusal: its code is the kernel's *name for the person*, and
            // its "advice" is the same sentence again.
            { code: 'manual', category: 'manual', tone: 'expected', label: 'a human said no', count: 1, example: 'not now', advice: 'a human rejected it' },
          ],
        },
      },
      history: { days: 3, records: 40, learnable: 6, batches: 2, productiveBatches: 1, from: '2026-09-01', to: '2026-09-03' },
      warnings: ['/tmp/store/queue/2026-12-01.jsonl could not be read (bad JSON); its rows are not counted'],
    },
  })
  const { text, withClass } = page.render()
  const folds = withClass('nb-toggle')
  assert(folds.length === 2, `${folds.length} folds`)
  assert(folds.every((fold) => fold.props['aria-expanded'] === 'true'), 'a fold is not open')
  assert(text.includes('2 refused'), 'the fold does not say how many were refused')
  assert(text.includes('below-noise-floor') && text.includes('measure a bigger change'), 'the refusal and its advice are missing')  // The category is shown as the kernel's sentence, once. The code `manual` under a
  // heading that already says "a human said no" was an identifier with no meaning,
  // printed twice, and its "advice" is the same statement again.
  assert(text.includes('measured and did not clear the bar'), `the category sentence is missing: ${text}`)
  assert(!/\bmanual\s+×/.test(text), `the human-refusal code is printed as a metric: ${text}`)
  assert(/1 refusal\(s\)/.test(text), `a human refusal does not say how many, in words: ${text}`)
  assert(text.includes('a human said no') && !text.includes('a human rejected it'), `a human refusal is told twice, once as advice: ${text}`)
  // …and the person's own words are still there.
  assert(text.includes('not now'), `the person's sentence is missing: ${text}`)

  assert(text.includes('the gain was inside the noise'), 'the words of whoever refused it are missing')
  assert(text.includes('deepseek-harness') && text.includes('745'), 'the turns by tool are missing')
  assert(text.includes('2026-09-01 … 2026-09-03 · 40 turns · 6 learnable · 2 batches (1 productive)'), `the pruned history is missing: ${text}`)
  assert(text.includes('2026-12-01.jsonl could not be read'), 'the unreadable file is missing')
  // The kernel writes its diagnostics in English on purpose, so the page says
  // which sentences are not translated rather than letting a reader guess.
  assert(text.includes('written by the kernel in its own words, in English'), `the kernel's text is not labelled: ${text}`)
  // …and it is above the sentences it explains, not under them (the section
  // title contains the same words, so the sentence is what is compared).
  assert(text.indexOf('written by the kernel') < text.indexOf('2026-12-01.jsonl could not be read'), 'the label comes after the sentence it explains')
  assert(text.includes('0.1.10') && text.includes('/tmp/store'), 'the technical details are missing')
  assert(text.includes('nebis report --json --scope user'), 'the command that prints the same numbers is missing')
  assert(text.includes('queue 90d · replay 90d · batches 90d · usage 180d'), 'the retention is missing')
})

check('a store that has never recorded a turn draws no chain of zeros', () => {
  const nothing = {
    ...FIXTURE_REPORT,
    capture: { records: 0, learnable: 0, learnableRate: null },
    reflection: { batches: { closed: 0, productive: 0, empty: 0 }, proposalsFiled: 0 },
    gate: {
      filed: 0,
      merged: { total: 0, acceptRate: null },
      rolledBack: { total: 0 },
      rejected: { total: 0, byCode: [] },
      pending: { total: 0, rows: [] },
    },
    consumption: { skills: { total: 0, read: 0, neverRead: [], readRate: null }, memory: {} },
    history: { days: 0, records: 0 },
  }
  const paint = (report) => {
    const nodes = []
    walk(renderPage(report), (node) => nodes.push(node))
    return {
      nodes,
      has: (name) => nodes.some((n) => String(n.props?.className ?? '').split(' ').includes(name)),
      text: nodes.map((n) => n.text ?? '').join(' '),
    }
  }
  const none = paint({
    ...nothing,
    // No queue day file at all, which is what the kernel reports for a store
    // that has never recorded a turn.
    coverage: { queue: { complete: null }, usage: { complete: null }, batches: { complete: null } },
  })
  assert(!none.has('nb-stage'), 'four cards of zeros are drawn')
  assert(!none.has('nb-memory'), 'a memory strip is drawn for no memory')
  assert(none.text.includes('no turn has been recorded yet'), `the page does not say the loop has not started: ${none.text}`)

  // A window with no turns in it is a different store: the kernel can tell them
  // apart, so the page draws the zeros and does not claim the loop never ran.
  for (const complete of [true, false]) {
    const quiet = paint({ ...nothing, coverage: { queue: { complete, firstDay: '2026-12-10' }, usage: { complete: true }, batches: { complete: true } } })
    assert(quiet.has('nb-stage'), `a quiet window (complete=${complete}) draws no chain`)
    assert(!quiet.text.includes('no turn has been recorded yet'), `a quiet window (complete=${complete}) is called a store that never recorded`)
  }
  // An older kernel that reports no coverage at all gets the zeros too.
  const unknown = paint({ ...nothing, coverage: undefined })
  assert(unknown.has('nb-stage'), 'a report without coverage draws no chain')

  // The same store with one merged proposal is not empty: a page that said so
  // would be hiding the one thing that is in it.
  const withWork = []
  walk(
    renderPage({
      ...FIXTURE_REPORT,
      capture: { records: 0, learnable: 0, learnableRate: null },
      gate: { ...FIXTURE_REPORT.gate, filed: 1, merged: { total: 1, acceptRate: 1 }, pending: { total: 0, rows: [] } },
      history: { days: 0, records: 0 },
      coverage: { queue: { complete: null }, usage: { complete: null }, batches: { complete: null } },
    }),
    (node) => withWork.push(node),
  )
  const workText = withWork.map((n) => n.text ?? '').join(' ')
  assert(withWork.some((n) => String(n.props?.className ?? '').split(' ').includes('nb-stage')), 'a store with a merged proposal draws no chain')
  assert(workText.includes('the store holds no queued turns at all'), `the page does not say why capture is zero: ${workText}`)

  // A queue retention pruned away is the other store that reaches zero, and
  // the kernel refuses to call it one that never recorded anything.
  const pruned = []
  walk(
    renderPage({
      ...FIXTURE_REPORT,
      capture: { records: 0, learnable: 0, learnableRate: null },
      gate: { ...FIXTURE_REPORT.gate, filed: 0, merged: { total: 0, acceptRate: null }, pending: { total: 0, rows: [] } },
      history: { days: 3, records: 40, from: '2026-09-01', to: '2026-09-03' },
      coverage: { queue: { complete: null }, usage: { complete: null }, batches: { complete: null } },
    }),
    (node) => pruned.push(node),
  )
  const prunedText = pruned.map((n) => n.text ?? '').join(' ')
  assert(!prunedText.includes('no turn has been recorded yet'), 'a pruned store is called one that never recorded a turn')
  assert(prunedText.includes('earlier days were pruned'), `the page does not say the queue was pruned: ${prunedText}`)
})

check('both baseline locales define the same keys', () => {
  const entry = loadClient()
  const plugin = entry.factory(() => REACT_STUB)
  const { ctx, dictionaries } = fakeContext()
  plugin.apply(ctx)
  const dict = dictionaries.nebis
  const en = Object.keys(dict.en).sort()
  const zh = Object.keys(dict.zh).sort()
  assert(en.length > 20, `only ${en.length} keys`)
  const missing = en.filter((key) => !(key in dict.zh))
  assert(missing.length === 0, `zh is missing ${missing.join(', ')}`)
  const extra = zh.filter((key) => !(key in dict.en))
  assert(extra.length === 0, `zh has keys en does not: ${extra.join(', ')}`)
  // A label that falls back to its key is invisible to this test but obvious in
  // the UI, so the keys a person actually reads are checked by name.
  for (const key of [
    'tab.label',
    'title',
    'stage.gate',
    'pending.wouldPass',
    'trace.evidence',
    // The three the redrawn page is built on: the answer, the list, the stages.
    'summary.pending',
    'section.flow',
    'section.pending',
    'summary.single',
    'th.object',
    'pending.underDay',
    // What the redesign rounds added: the loop's next step, what it lost, what
    // it holds, what a decision did, and the chains behind any of it.
    'next.reflect',
    'act.reasonReview',
    'next.export',
    'next.close',
    'warn.dropped',
    'warn.forced',
    'memory.expired',
    'memory.note',
    'act.review',
    'act.measured',
    'act.blocked',
    'act.refuseHere',
    'outcome.merged',
    'error.language',
    'filter.pass',
    'chain.open',
    'chain.kind.skill',
    'recent.title',
  ]) {
    assert(typeof dict.en[key] === 'string' && dict.en[key].length > 0, `en is missing ${key}`)
    assert(typeof dict.zh[key] === 'string' && dict.zh[key].length > 0, `zh is missing ${key}`)
  }

  // Every key the page asks for by name is in both dictionaries. A missing
  // key falls back to itself, which no test of the rendered text notices and
  // every reader of the page does. Keys built from data (`risk.${value}`) are
  // not literal; those are covered by the fallback `word` applies.
  const source = fs.readFileSync(CLIENT, 'utf8')
  const asked = new Set()
  for (const match of source.matchAll(/\b(?:t\(|word\(t, )['"]([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*)['"]/g)) asked.add(match[1])
  assert(asked.size > 100, `only ${asked.size} literal keys were found; the pattern is wrong`)
  const absent = [...asked].filter((key) => typeof dict.en[key] !== 'string' || typeof dict.zh[key] !== 'string')
  assert(absent.length === 0, `the page asks for keys no dictionary has: ${absent.join(', ')}`)
})

await checkAsync('the team route reads the configured ledger, and refuses what is not one', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-team-'))
  const ledger = {
    format: 'nebis.ledger',
    formatVersion: 1,
    generatedAt: '2026-12-10T00:00:00.000Z',
    window: { days: 180, since: '2026-06-13T00:00:00.000Z' },
    sources: [
      { file: '/a/m0.json', machine: { label: 'wanglei', platform: 'linux', arch: 'x64', projectKey: 'alpha' }, kernel: '0.1.10', generatedAt: '2026-12-09T00:00:00.000Z', warnings: [] },
      { file: '/b/m1.json', machine: { label: 'curtis', platform: 'darwin', arch: 'arm64', projectKey: 'alpha' }, kernel: '0.1.10', generatedAt: '2026-12-09T00:00:00.000Z', warnings: [] },
    ],
    refusals: [{ file: '/c/bad.json', reason: 'format is "nebis.report"' }],
    team: {
      records: { total: 1200, learnable: 240, signals: { S1: 100, S2: 140, S3: 0 } },
      skills: { total: 6, read: 4, neverRead: ['a', 'b'] },
      proposals: { merged: 9, rejected: 3, rolled_back: 1, acceptRate: 0.75 },
      trend: [{ week: '2026-W49', records: 600, learnable: 120, merges: 5, rollbacks: 0 }],
      agents: [],
      decay: { fresh: [], aging: [], dormant: [], never: [] },
    },
    evidence: [{ label: 'records', value: 1200, status: 'measured', source: 'team.records.total' }],
  }
  const file = path.join(directory, 'ledger.json')
  fs.writeFileSync(file, JSON.stringify(ledger))
  const post = () =>
    new Request('http://host/api/nebis/team', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  try {
    // Not configured is an answer, not a failure: a team is a thing a team decides
    // to have, and a page that treated "no ledger" as an error would cry wolf on
    // every fresh install.
    const empty = createPanel({ run: async () => ({ ok: true, value: {}, ms: 1 }), resolveRoot: async () => null, watch: null })
    const unconfigured = await empty.routes()['/api/nebis/team'](post())
    assert(unconfigured.status === 200, `status=${unconfigured.status}`)
    const none = await unconfigured.json()
    assert(none.ok === true && none.value.configured === false, JSON.stringify(none))

    const panel = createPanel({ run: async () => ({ ok: true, value: {}, ms: 1 }), ledger: file, watch: null })
    const read = await panel.routes()['/api/nebis/team'](post())
    const body = await read.json()
    assert(body.ok === true && body.value.configured === true, JSON.stringify(body))
    assert(body.value.file === file, body.value.file)
    assert(body.value.ledger.sources.length === 2 && body.value.ledger.team.records.total === 1200, 'the ledger was not passed through')

    // A document that is not a ledger is refused rather than rendered as a team
    // account: a page that printed any JSON would show a wrong number confidently.
    const wrong = path.join(directory, 'not.json')
    fs.writeFileSync(wrong, JSON.stringify({ format: 'nebis.report' }))
    const wrongPanel = createPanel({ run: async () => ({ ok: true, value: {}, ms: 1 }), ledger: wrong, watch: null })
    const refused = await (await wrongPanel.routes()['/api/nebis/team'](post())).json()
    assert(refused.ok === false && /not a nebis\.ledger document/.test(refused.error), JSON.stringify(refused))

    const torn = path.join(directory, 'torn.json')
    fs.writeFileSync(torn, '{oops')
    const tornPanel = createPanel({ run: async () => ({ ok: true, value: {}, ms: 1 }), ledger: torn, watch: null })
    const broken = await (await tornPanel.routes()['/api/nebis/team'](post())).json()
    assert(broken.ok === false && /not valid JSON/.test(broken.error), JSON.stringify(broken))

    const missing = createPanel({ run: async () => ({ ok: true, value: {}, ms: 1 }), ledger: path.join(directory, 'absent.json'), watch: null })
    const gone = await (await missing.routes()['/api/nebis/team'](post())).json()
    assert(gone.ok === false && /could not read the team ledger/.test(gone.error), JSON.stringify(gone))
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

await checkAsync('the team account is its own section, and is never added to the loop', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-team-'))
  const ledger = {
    format: 'nebis.ledger',
    generatedAt: '2026-12-10T00:00:00.000Z',
    window: { days: 180, since: '2026-06-13T00:00:00.000Z' },
    sources: [{ file: '/a/m0.json', kernel: '0.1.10', generatedAt: 'x', warnings: [] }],
    refusals: [{ file: '/c/bad.json', reason: 'format is "nebis.report"' }],
    team: {
      records: { total: 1200, learnable: 240, signals: { S1: 100, S2: 140, S3: 0 } },
      skills: { total: 6, read: 4, neverRead: ['a', 'b'] },
      proposals: { merged: 9, rejected: 3, rolled_back: 1, acceptRate: 0.75 },
      trend: [{ week: '2026-W49', records: 600, learnable: 120, merges: 5, rollbacks: 0 }],
      agents: [],
      decay: { fresh: [], aging: [], dormant: [], never: [] },
    },
    evidence: [{ label: 'records', value: 1200, status: 'measured', source: 'team.records.total' }],
  }
  const file = path.join(directory, 'ledger.json')
  fs.writeFileSync(file, JSON.stringify(ledger))
  try {
    const page = mountPage({
      report: { days: 90, gate: { pending: { total: 0, rows: [] } }, consumption: { skills: { total: 1, read: 1, neverRead: [], readRate: 1, names: ['demo'] }, memory: { active: 1 } } },
      routes: { team: () => ({ ok: true, value: { configured: true, file, ledger } }) },
    })
    // Not read until the reader asks: it is a file read, and most visits are about
    // this machine.
    assert(!page.requests.some((entry) => entry.name === 'team'), 'the page read the ledger before the reader asked')
    const view = page.render()
    assert(view.text.includes('Team ledger'), 'the section is missing')
    assert(view.text.includes('never added to the numbers above'), `the section does not say what it is: ${view.text}`)
    await view.button('read the team ledger').props.onClick()
    await settle()
    const asked = page.requests.filter((entry) => entry.name === 'team')
    assert(asked.length === 1, `asked ${asked.length} times`)
    const shown = page.render()
    for (const phrase of ['1,200', '240 learnable', '6', '75.0%', '2026-W49', 'team.records.total', 'read from', file]) {
      assert(shown.text.includes(phrase), `the team account is missing ${phrase}: ${shown.text}`)
    }
    // The refused report is named, and the account is called what it is.
    assert(shown.text.includes('1 report(s) refused'), `the lower bound is missing: ${shown.text}`)
    assert(shown.button('read it again') !== undefined, 'the account cannot be refreshed')
    // The loop above keeps its own shape: four stages and no fifth, because the
    // team account is a different measurement and adding it to the chain would draw
    // a comparison the data does not support.
    assert(shown.withClass('nb-stage').length === 4, `the stage chain has ${shown.withClass('nb-stage').length} cards`)
    assert(shown.withClass('nb-team__card').length === 4, `the team section has ${shown.withClass('nb-team__card').length} cards`)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

const reviewTask = { taskId: 'a'.repeat(24), reviewToken: 'b'.repeat(64), type: 'bugfix', tool: 'codex',
  startedAt: '2026-12-01T12:10:00Z', endedAt: '2026-12-01T12:45:00Z', testResult: { status: 'passed', path: '/private' }, prompt: 'secret' }

function reviewPage({ run, runFeedback, locale = 'zh', history = [] }) {
  const panel = createPanel({ scope: 'user', run, runFeedback, taskProject: 'demo', reflector: async () => [] })
  const route = panel.routes()['/api/nebis/shortcut']
  const post = async (body, origin = 'http://host') => (await route(new Request('http://host/api/nebis/shortcut', {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body),
  }))).json()
  const assistant = { ...panel.assistant.snapshot(), history }
  const page = mountPage({ locale, report: FIXTURE_REPORT, meta: { assistant }, routes: { shortcut: (body) => post(body) } })
  const click = async (label) => {
    const button = page.render().button(label)
    assert(button && !button.props.disabled, `缺少可用操作 ${label}`)
    await button.props.onClick()
    await settle()
  }
  return { page, click, panel, post }
}

check('待办回执随本轮事件更新，未收到或超时不能沿用成功提示', () => {
  const { page } = reviewPage({})
  const meta = page.store.get().meta
  for (const [status, label] of Object.entries({ recording: '正在记录', recorded: '已记录', waiting: '尚未收到本轮记录',
    skipped: '已跳过', unknown: '记录状态未知', failed: '记录失败' })) {
    page.store.set({ meta: { ...meta, receipt: { status, reason: status === 'failed' ? 'timeout' : null, at: new Date().toISOString() } } })
    const view = page.render()
    assert(view.text.includes(label), label)
    if (status === 'failed') assert(view.text.includes('写入超时') && view.button('检查记录'), '超时缺少恢复入口')
    if (status === 'waiting') assert(!view.text.includes('已记录'), '沿用了上一轮成功提示')
  }
})

await checkAsync('已记录回执不再展示已移除的任务验收入口，失败回执保留诊断入口', async () => {
  const receipt = { id: 'current', status: 'recorded', canReview: true }
  const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT,
    meta: { assistant: createPanel().assistant.snapshot(), receipt } })
  assert(!page.render().button('验收本次交付') && !page.render().button('审阅任务'), '已移除的任务验收入口不得再出现')
  page.store.set({ meta: { ...page.store.get().meta, receipt: { id: 'err-1', status: 'failed', reason: 'timeout' } } })
  assert(page.render().button('检查记录'), '失败回执应保留诊断入口')
})

await checkAsync('快捷路由拒绝已移除的验收操作、额外参数与跨源访问', async () => {
  const calls = []
  const { post } = reviewPage({
    run: async () => { throw new Error('未使用指定任务目录') },
    runFeedback: async (args) => { calls.push(args); return { ok: true, value: { scope: 'user', versions: [] } } },
  })
  for (const body of [{ op: 'pending' }, { op: 'feedbackPreview', command: 'reflect' },
    { op: 'feedbackConfirm', token: 'x' }, { op: 'knowledge', path: '/private' }]) {
    assert(!(await post(body)).ok, '不得允许已移除操作或附加参数')
  }
  assert(!(await post({ op: 'knowledge' }, 'https://elsewhere')).ok, '跨域不能查看知识')
  assert(!calls.length, '无效请求不应进入内核')
})

await checkAsync('知识治理从一个建议进入，检查高风险预览并核对一次性确认', async () => {
  const ids = ['memory:a@123456789abc', 'memory:b@123456789abc']
  const writes = []
  const { page, click, post } = reviewPage({ runFeedback: async (args, input) => {
    const scope = 'user'
    if (args[1] === '--days') return { ok: true, value: { scope, versions: [], governance: {
      items: [{ kind: 'duplicate', ids, action: 'merge' }, { kind: 'uncertain', ids: [ids[0]], action: 'inspect' }] } } }
    if (args[1] === 'inspect') return { ok: true, value: { scope, sources: ids.map((id) => ({ id, text: '核对订单字段' })), written: false } }
    if (args.includes('--write')) writes.push(input)
    return { ok: true, value: { scope, ids, action: 'merge', written: args.includes('--write'), reviewToken: 'd'.repeat(64), risk: 'high' } }
  } })
  await click('知识')
  await click('知识效果')
  assert(page.render().text.includes('疑似重复') && page.render().text.includes('其他治理建议'), '未突出首条建议')
  await click('审阅合并')
  assert(page.render().text.includes('核对订单字段'), '合并前应读取实际来源')
  await click('审阅合并')
  assert(page.render().button('预览知识变更').props.disabled, '缺少理由不可提交')
  page.render().nodes.find((node) => node.type === 'input' && node.props.maxLength === 300).props.onChange({ target: { value: '合并相同约束' } })
  await click('预览知识变更')
  assert(page.render().text.includes('高风险') && !writes.length, '遗漏风险或预览发生写入')
  await click('确认知识变更')
  assert(writes.length === 1 && writes[0].reviewToken === 'd'.repeat(64), '未使用确认快照')
  assert(!(await post(page.requests.at(-1).body)).ok && writes.length === 1, '不应复用令牌')
  assert(!(await post({ op: 'governPreview', decision: {}, cwd: '/tmp' })).ok, '拒绝跨目录操作')
})

await checkAsync('重复纠正候选不能按指纹直接采纳，忽略需要一次性确认', async () => {
  const id = 'a'.repeat(24)
  const evidence = ['a', 'b'].map((letter) => ({ session: letter.repeat(24), at: '2026-01-01T00:00:00Z', fingerprint: 'e'.repeat(16) }))
  const { page, click, post } = reviewPage({ runFeedback: async (args, input) => ({ ok: true,
    value: args[1] === 'review' ? { scope: 'user', decision: input, written: args.includes('--write'), reviewToken: 'f'.repeat(64) }
      : { scope: 'user', project: id, candidates: [{ id, kind: 'exact', evidence, tool: 'zcode' }], rules: [] } }) })
  await click('知识')
  await click('重复纠正')
  assert(page.render().text.includes('多次出现相同指纹') && page.render().button('审阅改进').props.disabled, '必须先核对范围')
  assert(!(await post({ op: 'correctionSuggest', context: 'private' })).ok, '未授权不得发送')
  await click('忽略本条')
  await click('确认决定')
  const { body } = page.requests.at(-1)
  assert(body.op === 'correctionConfirm' && !(await post(body)).ok, '禁止重放确认')
  await click('返回纠正列表')
  assert(page.render().text.includes('多次出现相同指纹'), '应可再次打开候选')
})

await checkAsync('纠正正文按方案限长，切换方案不截断，预览失败后能继续修改', async () => {
  const id = 'a'.repeat(24)
  const { page, click } = reviewPage({ runFeedback: async (args, input) => {
    if (args[1] !== 'review') return { ok: true, value: { scope: 'user', project: id, rules: [],
      candidates: [{ id, kind: 'exact', evidence: [], tool: 'zcode' }] } }
    if (input.text.length === 300) return { ok: false, code: 3 }
    return { ok: true, value: { scope: 'user', decision: input, written: false, reviewToken: 'c'.repeat(64) } }
  } })
  await click('知识')
  await click('重复纠正')
  const field = (length) => page.render().nodes.find((node) => node.type === 'input' && node.props.maxLength === length)?.props
  const agree = () => page.render().nodes.find((node) => node.type === 'input' && node.props.type === 'checkbox').props.onChange({ target: { checked: true } })
  await click('固定操作技能')
  field(120).onChange({ target: { value: '生产配置' } })
  field(240).onChange({ target: { value: '禁止覆盖' } })
  field(500).onChange({ target: { value: '文'.repeat(301) } })
  for (const solution of ['偏好记忆', '项目规则']) {
    await click(solution)
    agree()
    assert(field(300)?.value.length === 301 && page.render().button('审阅改进').props.disabled, '切换方案后应保留超长正文并禁止提交')
  }
  field(300).onChange({ target: { value: '文'.repeat(300) } })
  agree()
  await click('审阅改进')
  assert(field(300)?.value.length === 300 && field(120)?.value === '生产配置' && field(240)?.value === '禁止覆盖', '失败后应保留编辑表单')
  field(300).onChange({ target: { value: '保留已有配置文件' } })
  agree()
  await click('审阅改进')
  assert(page.render().button('确认决定') && page.render().text.includes('保留已有配置文件'), '修改后应可重新预览')
})

await checkAsync('跨范围的知识结果不展示', async () => {
  const { post } = reviewPage({ locale: 'en', run: async () => ({ ok: true, value: { scope: 'project', versions: [] } }) })
  assert(!(await post({ op: 'knowledge' })).ok, '拒绝跨存储范围读取')
})

await checkAsync('知识效果按版本和任务本地检索，提供只读证据和维护建议', async () => {
  const calls = []
  const { page, click } = reviewPage({ run: async (args) => {
    calls.push(args)
    return { ok: true, value: { scope: 'user', versions: [
      { knowledgeId: 'skill:review@123456789abc', action: 'review-quality', state: 'active', effects: { sessions: 2 },
        readSessions: 1, adoption: { adopted: 1, followUpSessions: 0, recurringSessions: 0 }, tasks: { count: 1, mixed: 2, acceptance: { known: 1, accepted: 1 },
          rows: [{ ...reviewTask, accepted: true }] }, command: 'private-command' },
      { knowledgeId: 'memory:m-two@123456789abc', action: 'collect-more-data', state: 'active' },
    ] } }
  } })
  await click('知识')
  assert(calls.length === 0, '进入知识页不应自动检索或加载效果')
  await click('知识效果')
  const text = () => page.render().text
  assert(text().includes('检查质量下降') && text().includes('通过 1/1') && text().includes(reviewTask.taskId), '缺少单版本证据')
  assert(!text().includes('0/0'), '没有可比较后续会话时不能显示 0/0')
  assert(!/secret|private|reviewToken/.test(JSON.stringify(page.store.get().shortcut)), '不应下发命令、凭证或提示词')
  await click('需维护')
  assert(!text().includes('m-two') && text().includes('skill:review'), '维护筛选错误')
  await click('全部')
  const search = page.render().nodes.find((node) => node.props['aria-label'] === '搜索名称、版本或任务编号')
  search.props.onChange({ target: { value: reviewTask.taskId } })
  assert(!text().includes('m-two') && text().includes('skill:review'), '按任务编号找不到关联版本')
  search.props.onChange({ target: { value: 'M-TWO' } })
  assert(text().includes('m-two') && !text().includes('skill:review'), '知识筛选失败')
  await click('活动')
  await click('知识')
  assert(text().includes('m-two') && !text().includes('skill:review'), '切换视图丢失知识筛选')
  assert(calls.length === 1 && calls[0].join(' ') === 'knowledge --days 30', '筛选不应启动额外查询或写入')
})

await checkAsync('复盘详情区分触发原因、耗时、结果与未知用量', async () => {
  const { page, click } = reviewPage({ history: [
    { kind: 'reflection', trigger: 'background', mode: 'auto', outcome: 'failed', durationMs: 321, tokens: null, count: 0 },
    { kind: 'reflection', trigger: 'manual', mode: 'manual', outcome: 'success', durationMs: 90, tokens: 123, count: 1 },
  ] })
  await click('全自动')
  await click('操作历史')
  const { text } = page.render()
  for (const label of ['后台触发', '手动发起', '失败', '已完成', '耗时 321 毫秒', 'Token —', 'Token 123']) {
    assert(text.includes(label), `复盘详情缺少 ${label}`)
  }
  assert(!page.requests.length, '查看复盘详情不得开启自动化')
})

await checkAsync('待办根据当前工作选择主行动，并与知识和活动分区', async () => {
  const { page, click } = reviewPage({ run: async () => { throw new Error('切页不应写入') } })
  const main = () => page.render().withClass('nb-main-action')[0]?.children[0]
  assert(page.render().button('待办').props['aria-current'] === 'page', '应从待办开始')
  assert(!page.render().withClass('nb-flow').length && !page.render().button('知识效果'), '首页堆叠了统计和知识筛选')
  const report = { ...FIXTURE_REPORT, gate: { pending: { rows: [], total: 0 } } }
  page.store.set({ report, today: { value: { learnable: 4 } } })
  assert(main() === '立即复盘', '有可复盘记录时缺少复盘入口')
  const { meta } = page.store.get()
  page.store.set({ meta: { ...meta, assistant: { ...meta.assistant, needsExport: true } } })
  assert(main() === '预览导出到 DSH', '已合并更新必须先预览')
  await click('活动')
  assert(page.render().withClass('nb-stage').length === 4 && page.render().text.includes('操作历史'), '活动页缺少概况或历史')
  await click('知识')
  assert(page.render().button('知识效果') && page.render().button('来源查询'), '知识页入口不完整')
  await click('来源查询')
  assert(page.render().nodes.some((node) => node.props?.id === 'nb-chain-ref'), '无法按编号追溯')
  assert(!page.requests.length, '浏览只读分区不应自动执行命令')
})

await checkAsync('离开页面后迟到的搜索结果只更新原视图，拒绝草稿与筛选仍保留', async () => {
  let finish
  const assistant = { mode: 'manual', available: true, scope: 'user', phase: 'idle', dailyLimit: 3, used: 0, history: [] }
  const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta: { assistant }, routes: {
    shortcut: () => new Promise((resolve) => { finish = resolve }),
  } })
  const click = (name) => page.render().button(name).props.onClick()
  await click('拒绝')
  const reason = () => page.render().nodes.find((node) => node.type === 'textarea')
  reason().props.onChange({ target: { value: '需提供新的证据' } })
  await click('知识')
  page.render().nodes.find((node) => node.props?.type === 'search').props.onChange({ target: { value: '文件路径' } })
  const search = click('搜索')
  await click('活动')
  finish({ ok: true, value: { hits: [{ scope: 'user', name: 'm-example', kind: 'memory', text: '检查工作目录' }] } })
  await search
  assert(!page.render().text.includes('检查工作目录'), '搜索结果抢占其他页面')
  await click('知识')
  assert(page.render().text.includes('检查工作目录') && page.store.get().shortcut.query === '文件路径', '返回后丢失结果')
  await click('待办')
  assert(reason()?.props.value === '需提供新的证据', '返回后拒绝草稿消失')
  assert(page.requests.length === 1, '切页不应写入或重复检索')
})

await checkAsync('存储变化后已显示和迟到的搜索结果都失效，保留搜索词', async () => {
  for (const scenario of ['active', 'cached', 'late']) {
    let finish
    const meta = { revision: 1, assistant: { mode: 'manual', scope: 'user', history: [] } }
    const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta, routes: {
      shortcut: () => new Promise((resolve) => { finish = resolve }),
    } })
    const click = (name) => page.render().button(name).props.onClick()
    await click('知识')
    page.render().nodes.find((node) => node.props.type === 'search').props.onChange({ target: { value: '目录' } })
    const search = click('搜索')
    const respond = () => finish({ ok: true, value: { hits: [{ kind: 'memory', scope: 'user', name: 'm-old', text: '已撤销的内容' }] } })
    if (scenario !== 'late') {
      respond()
      await search
      assert(page.render().text.includes('已撤销的内容'), '原版本应有命中')
    }
    if (scenario !== 'active') await click('活动')
    page.store.set({ meta: { ...meta, revision: 2 } })
    if (scenario === 'late') {
      respond()
      await search
    }
    if (scenario !== 'active') await click('知识')
    const view = page.render()
    assert(!view.text.includes('已撤销的内容') && view.text.includes('重新搜索'), `${scenario} 仍显示旧结果或缺少提示`)
    assert(page.store.get().shortcut.query === '目录' && !view.button('搜索').props.disabled, '应保留可直接重搜的关键词')
    const retry = click('搜索')
    finish({ ok: true, value: { hits: [] } })
    await retry
    assert(page.render().text.includes('未找到相关经验') && !page.render().text.includes('重新搜索'), '重新查询后应显示最新结果')
  }
})

await checkAsync('撤销成功后立即使搜索失效，不等待下次轮询', async () => {
  const entry = { id: 'p-20261210-001', kind: 'merged', canRollback: true, claim: '旧的文件路径' }
  const assistant = { mode: 'manual', scope: 'user', history: [entry] }
  const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta: { assistant, revision: 1 }, routes: {
    shortcut: ({ op }) => op === 'search'
      ? { ok: true, value: { hits: [{ name: 'm-old', kind: 'memory', scope: 'user', text: entry.claim }] } }
      : { ok: true, value: { id: entry.id, rolledBack: true } },
  } })
  const click = (label) => page.render().button(label).props.onClick()
  await click('知识')
  page.render().nodes.find((node) => node.props.type === 'search').props.onChange({ target: { value: '路径' } })
  await click('搜索')
  assert(page.render().text.includes(entry.claim), '缺少原始搜索结果')
  await click('活动')
  await click('撤销新增记忆')
  page.render().nodes.find((node) => node.props.id === 'nb-undo-reason').props.onChange({ target: { value: '已过期' } })
  await click('确认撤销')
  await click('知识')
  assert(page.store.get().meta.revision === 1 && !page.render().text.includes(entry.claim), '撤销后仍显示旧记忆')
  assert(page.render().text.includes('重新搜索') && page.store.get().shortcut.query === '路径', '应保留关键词并提示重搜')
})

check('只有确认今日状态正常且无待办时才显示清空，降级和加载中单独呈现', () => {
  const { page } = reviewPage({ run: async () => ({ ok: false }) })
  page.store.set({ report: { ...FIXTURE_REPORT, gate: { pending: { total: 0, rows: [] } } } })
  for (const [today, title] of [[null, '正在检查待办…'], [{ loading: true }, '正在检查待办…'],
    [{ value: { degraded: true } }, '有待办信息暂时无法读取'], [{ error: 'timeout' }, '有待办信息暂时无法读取'],
    [{ value: { degraded: false } }, '待办已处理完']]) {
    page.store.set({ today })
    assert(page.render().withClass('nb-summary__title')[0].children[0] === title, `预期 ${title}`)
  }
})

await checkAsync('首份报告失败不阻断更多操作、知识和活动，恢复后保留上下文', async () => {
  const timers = []
  let failed = true
  const page = mountPage({ locale: 'zh', timers, routes: {
    revision: () => ({ ok: true, value: { revision: 1, watching: true, assistant: { mode: 'manual', scope: 'user', history: [] } } }),
    report: () => failed ? { ok: false, error: 'report timeout' } : { ok: true, value: FIXTURE_REPORT },
    shortcut: ({ op }) => ({ ok: true, value: { knowledge: { versions: [] }, search: { hits: [] } }[op] ?? {} }),
  } })
  page.render()
  const stop = page.effects[0]()
  const click = async (name) => {
    const button = page.render().button(name)
    assert(button, `缺少 ${name}`)
    await button.props.onClick()
  }
  try {
    await settle()
    assert(page.render().text.includes('report timeout') && !page.render().text.includes('待办已处理完'), '报告错误应可见')
    await click('更多')
    await click('活动')
    assert(page.render().text.includes('操作历史') && !page.render().withClass('nb-flow').length, '不可伪造空统计')
    await click('知识')
    await click('知识效果')
    await click('搜索经验')
    page.render().nodes.find((node) => node.props.type === 'search').props.onChange({ target: { value: '本地' } })
    await click('搜索')
    assert(page.render().text.includes('未找到相关经验'), '独立搜索失败')
    failed = false
    await timers.shift()()
    await settle()
    assert(page.store.get().page === 'knowledge' && page.store.get().shortcut.query === '本地', '报告恢复后丢失知识页')
    await click('待办')
    assert(page.render().withClass('nb-inbox').length === 1, '报告恢复后应可审阅')
  } finally { stop() }
})

await checkAsync('查看活动后聚焦活动导航，取消和 Escape 返回刚才的撤销按钮', async () => {
  const focused = []
  const history = ['001', '002'].map((id) => ({ kind: 'merged', id: `p-20261210-${id}`, canRollback: true }))
  const page = mountPage({ locale: 'zh', report: { ...FIXTURE_REPORT, gate: { pending: { total: 0, rows: [] } } },
    meta: { assistant: { mode: 'manual', scope: 'user', history } },
    document: { getElementById: (id) => ({ focus: () => focused.push(id) }) },
  })
  page.store.set({ today: { value: { pending: 0 } } })
  const click = (label) => page.render().button(label).props.onClick()
  page.render().button('人工审阅').props.onClick({ currentTarget: { focus: () => focused.push('mode') } })
  await click('关闭')
  await click('查看活动')
  assert(focused.at(-1) === 'nb-nav-activity', '原入口卸载后焦点应转到活动导航')
  for (const escape of [false, true]) {
    const undo = () => page.render().buttons.filter((button) => button.label === '撤销新增记忆')
    await undo()[1].props.onClick()
    if (escape) page.render().withClass('nb-drawer')[0].props.onKeyDown({ key: 'Escape', stopPropagation() {} })
    else await click('取消')
    assert(undo()[1].props.autoFocus && !undo()[0].props.autoFocus && focused.at(-1) !== 'mode', '应回到第二条记录，不能跳到之前的模式入口')
  }
  await click('撤销新增记忆')
  const { meta } = page.store.get()
  page.store.set({ meta: { assistant: { ...meta.assistant, history: history.slice(1) } } })
  focused.length = 0
  await click('关闭')
  assert(focused[0] === 'nb-nav-activity', '原记录已移除时应回到活动导航')
})

await checkAsync('没有匹配的提案时可清除筛选，运行中可直接暂停自动化', async () => {
  const assistant = { version: 1, scope: 'user', mode: 'auto', available: true, phase: 'idle', dailyLimit: 3, used: 1, history: [] }
  const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta: { assistant }, routes: {
    shortcut: () => ({ ok: true, value: { ...assistant, version: 2, mode: 'paused' } }),
  } })
  page.store.set({ filter: 'pass' })
  assert(page.render().button('查看全部提案') && !page.render().text.includes('待办已处理完'), '筛选结果为空不代表没有待办')
  page.render().button('查看全部提案').props.onClick()
  assert(page.store.get().filter === 'all', '未清除筛选')
  page.store.set({ meta: { assistant: { ...assistant, phase: 'analyzing' } } })
  await page.render().button('暂停自动化').props.onClick()
  assert(page.requests.length === 1 && page.requests[0].body.mode === 'paused' && page.requests[0].body.op === 'settings', '暂停按钮应当直接暂停')
  assert(page.render().button('自动化已暂停'), '模式未更新')
})

await checkAsync('环境变化自动更新基线，不暂停也不阻断保存上限', async () => {
  let environment = 'first'
  const panel = createPanel({ environment: () => environment, reflector: async () => [],
    run: async () => ({ ok: true, value: { supported: true } }) })
  const { assistant } = panel
  assistant.start()
  try {
    await assistant.configure({ mode: 'auto', confirmed: true })
    const handle = panel.routes()['/api/nebis/shortcut']
    const shortcut = async (body) => (await handle(new Request('http://host/api/nebis/shortcut', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))).json()
    const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta: { assistant: assistant.snapshot() }, routes: { shortcut } })
    const click = (label) => page.render().button(label).props.onClick()
    await click('全自动')
    page.render().nodes.find((node) => node.props.name === 'dailyLimit').props.onChange({ target: { value: '4' } })
    environment = 'second'
    assistant.check()
    assert(assistant.snapshot().mode === 'auto' && !assistant.snapshot().handoff, '环境变化不应暂停自动化')
    page.store.set({ meta: { assistant: assistant.snapshot() } })
    await click('保存上限')
    assert(assistant.snapshot().mode === 'auto' && assistant.snapshot().dailyLimit === 4, '保存上限应生效')
    assert(!page.requests.at(-1).body.confirmed, '保存上限不应携带授权')
  } finally { assistant.stop() }
})

await checkAsync('切换模式需单独确认，暂停和切回人工不授权自动执行', async () => {
  const assistant = { version: 1, mode: 'manual', available: true, scope: 'user', phase: 'idle', dailyLimit: 3, failureLimit: 2, used: 0, failures: 0, history: [] }
  const page = mountPage({
    locale: 'zh', report: FIXTURE_REPORT, meta: { assistant },
    routes: { shortcut: (body) => ({ ok: true, value: { ...assistant, version: page.requests.length + 1, mode: body.mode } }) },
  })
  const click = async (label) => {
    const button = page.render().button(label)
    assert(button && !button.props.disabled, `缺少可用操作 ${label}`)
    await button.props.onClick()
    await settle()
  }
  await click('人工审阅')
  await click('全自动')
  assert(page.requests.length === 0, '未确认时不应发出请求')
  assert(page.render().text.includes('模型额度'), '需要提示模型费用')
  await click('确认开启全自动')
  assert(page.requests[0].name === 'shortcut' && page.requests[0].body.confirmed === true, '未使用显式授权')
  await click('全自动')
  await click('暂停自动化')
  await click('自动化已暂停')
  await click('切回人工审阅')
  assert(page.requests.map(({ body }) => body.mode).join(',') === 'auto,paused,manual', '切换顺序不正确')
  assert(page.requests.slice(1).every(({ body }) => !body.confirmed), '暂停或退出不应传开启标志')
  assert(page.render().button('人工审阅'), '没有返回人工模式')
})

await checkAsync('复盘失败后在卡片上可直接切回人工审阅或重试', async () => {
  const base = { version: 1, mode: 'auto', available: true, scope: 'user', phase: 'idle', dailyLimit: 3, failureLimit: 2, used: 1, failures: 1, error: 'DSH 复盘响应没有可验证的草稿', history: [] }
  const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta: { assistant: base }, routes: {
    shortcut: (body) => ({ ok: true, value: { ...base, version: page.requests.length + 1,
      mode: body.mode ?? base.mode, phase: body.op === 'reflect' ? 'reading' : 'idle', error: body.mode === 'manual' ? null : base.error } }),
  } })
  const click = async (label) => {
    const button = page.render().button(label)
    assert(button && !button.props.disabled, `缺少可用操作 ${label}`)
    await button.props.onClick()
    await settle()
  }
  await click('切回人工审阅')
  assert(page.requests[0].body.op === 'settings' && page.requests[0].body.mode === 'manual', '失败卡片应直接发出切回人工审阅')
  assert(page.store.get().meta.assistant.mode === 'manual' && page.store.get().meta.assistant.error === null, '切回后应立即回到人工模式')
  // 人工复盘失败的状态下，错误卡片还要给出直接重试入口。
  const failed = { ...page.store.get().meta.assistant, error: 'DSH 复盘响应没有可验证的草稿' }
  page.store.set({
    meta: { ...page.store.get().meta, assistant: failed },
    report: { ...FIXTURE_REPORT, gate: { ...FIXTURE_REPORT.gate, pending: { total: 0, rows: [] } },
      reflection: { ...FIXTURE_REPORT.reflection, batch: { id: 'b-test', records: 1, attempts: 1 } } },
  })
  await click('立即复盘')
  assert(page.requests[1].body.op === 'reflect', '人工模式下失败卡片应可直接重试复盘')
})

await checkAsync('导出需预览并确认，不能从浏览器传入命令、目录或工具', async () => {
  const assistant = { version: 1, scope: 'user', mode: 'manual', needsExport: true, available: true, phase: 'idle', history: [] }
  const page = mountPage({
    report: FIXTURE_REPORT, meta: { assistant },
    routes: { shortcut: () => ({ ok: true, value: { tool: 'deepseek-harness', token: 'nonce', changes: [{ action: 'update', skill: 'nebis-memory' }] } }) },
  })
  await page.render().button('Preview DSH export').props.onClick()
  await settle()
  assert(page.requests.length === 1 && page.requests[0].body.op === 'preview', '预览不应自动确认')
  const confirm = page.render().button('Confirm DSH export')
  await Promise.all([confirm.props.onClick(), confirm.props.onClick()])
  assert(page.requests.length === 2, '重复确认发生了两次写入')
  const { body } = page.requests[1]
  assert(body.op === 'apply' && body.token === 'nonce' && Object.keys(body).sort().join(',') === 'locale,op,token', '只允许传入预览令牌与语言')
})

check('the browser half keeps to the client-plugin rules', () => {
  const source = fs.readFileSync(CLIENT, 'utf8')
  // Claims, targets and reasons come from transcripts. React escapes text; raw
  // HTML would be the one place a stored claim could become markup.
  assert(!source.includes('dangerouslySetInnerHTML'), 'raw HTML is set from kernel data somewhere')
  // No second network path, no CDN, no UMD shim: the module table supplies React.
  assert(!/https?:\/\//.test(source), 'the bundle carries an absolute URL')
  assert(!/document\.body/.test(source), 'the bundle writes outside its slot')
  assert(!/\beval\(|new Function\(/.test(source), 'the bundle evaluates strings')
  // 浏览器只能调用已注册的面板接口。
  const allowed = [
    'api/nebis/revision',
    'api/nebis/report',
    'api/nebis/trace',
    'api/nebis/proposal',
    'api/nebis/explain',
    'api/nebis/team',
    'api/nebis/action',
    'api/nebis/shortcut',
    'api/nebis/assets',
    'api/nebis/capture',
  ]
  const routes = [...source.matchAll(/request\(([A-Z_]+)/g)].map((match) => match[1])
  assert(routes.length > 0, 'the page never calls the host')
  const constants = [
    ...source.matchAll(/(?:const|var) (?:REVISION_ROUTE|REPORT_ROUTE|TRACE_ROUTE|PROPOSAL_ROUTE|EXPLAIN_ROUTE|TEAM_ROUTE|ACTION_ROUTE|SHORTCUT_ROUTE|ASSETS_ROUTE|CAPTURE_ROUTE) = ["']([^"']+)["']/g),
  ].map((match) => match[1])
  assert(constants.length === allowed.length, JSON.stringify(constants))
  for (const route of constants) {
    assert(allowed.includes(route), `unexpected route ${route}`)
  }
  // Every route the page calls is on the list: a route the page reaches but the
  // list does not name is a page with a surface nobody wrote down.
  const used = new Set(routes.map((name) => {
    const found = source.match(new RegExp(`(?:const|var) ${name} = ["']([^"']+)["']`))
    return found === null ? name : found[1]
  }))
  for (const route of used) {
    assert(allowed.includes(route), `the page calls an unnamed route ${route}`)
  }
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    assert(!source.includes(`method: '${method}'`) && !source.includes(`method: "${method}"`), `the panel issues a ${method}`)
  }
  // What the page sends is checked where it happens — in the action test below
  // — because a text search over the source would also match this file's own
  // comments, and a rule that cannot be checked is not a rule.
})

check('the panel wears the brand mark and paints it with host theme tokens', () => {
  // The mark has three homes: the plugin icon, the standalone asset page and
  // the written report. The panel must share every shape and stroke parameter
  // with them, not merely the two check paths, and its paint must follow the
  // host's theme tokens instead of fixing the brand colours.
  const svgShapes = (markup) => [...markup.matchAll(/<(rect|circle|path)\b([^>]*?)\/?\s*>/g)].map(([, tag, raw]) => {
    const attrs = {}
    for (const match of raw.matchAll(/([\w-]+)="([^"]*)"/g)) {
      const name = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
      attrs[name] = match[2]
    }
    return { tag, attrs }
  })
  const geometry = (shapes) => shapes.map(({ tag, attrs }) => [
    tag,
    ...['width', 'height', 'rx', 'cx', 'cy', 'r', 'd', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeMiterlimit']
      .map((name) => attrs[name] ?? ''),
  ])

  const icon = svgShapes(fs.readFileSync(path.join(DSH, 'icon.svg'), 'utf8'))
  const standaloneSource = fs.readFileSync(path.join(HERE, '..', 'src', 'assets-ui.ts'), 'utf8')
  const encoded = /const ICON_DATA_URI =\s*'([^']+)'/.exec(standaloneSource)?.[1] ?? ''
  assert(encoded.startsWith('data:image/svg+xml,'), 'the standalone asset page has no embedded mark')
  const standalone = svgShapes(decodeURIComponent(encoded).replace(/'/g, '"'))
  const reportSource = fs.readFileSync(path.join(HERE, '..', 'src', 'report-html.ts'), 'utf8')
  const inline = /const INLINE_ICON_SVG =\s*'([^']+)'/.exec(reportSource)?.[1] ?? ''
  const report = svgShapes(inline)

  // Render the real sidebar entry from client.js through a minimal React stub.
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const plugin = loadClient().factory((name) => (name === 'react' ? react : {}))
  const { ctx, registrations } = fakeContext()
  plugin.apply(ctx)
  const sidebar = registrations.find((row) => row.options?.name === 'sidebar.panellist')
  assert(sidebar !== undefined, 'no sidebar entry was registered')
  const entry = sidebar.component({ size: 16 })
  const rendered = typeof entry.type === 'function' ? entry.type(entry.props) : entry
  assert(rendered.type === 'svg' && rendered.props.viewBox === '0 0 512 512', 'the sidebar entry is not the brand mark')
  assert(rendered.props.width === 16 && rendered.props.height === 16, 'the icon does not follow the host size')
  assert(rendered.props['aria-hidden'] === 'true', 'the decorative icon is announced')
  const shapes = rendered.children.map((child) => ({
    tag: child.type,
    attrs: Object.fromEntries(Object.entries(child.props)
      .filter(([name]) => name !== 'style' && name !== 'children')
      .map(([name, value]) => [name, String(value)])),
  }))

  assert(icon.length === 5 && shapes.length === icon.length, `the panel draws ${shapes.length} shapes, icon.svg ${icon.length}`)
  assert(JSON.stringify(geometry(shapes)) === JSON.stringify(geometry(icon)), 'the panel shapes do not follow icon.svg')
  assert(JSON.stringify(geometry(standalone)) === JSON.stringify(geometry(icon)), 'the standalone page shapes do not follow icon.svg')
  assert(JSON.stringify(geometry(report)) === JSON.stringify(geometry(icon)), 'the report shapes do not follow icon.svg')

  // Each shape's paint comes from a host token; a hex value may only be its
  // fallback. The present-day light theme maps these tokens onto the brand
  // roles: ink tile and check outline, paper ring, blue accent, amber check.
  const expected = [
    { fill: 'var(--dsw-alias-brand-primary, #0F172A)' },
    { stroke: 'var(--dsw-alias-bg-base, #F8FAFC)' },
    { stroke: 'var(--dsw-alias-state-business-primary, #38BDF8)' },
    { stroke: 'var(--dsw-alias-brand-primary, #0F172A)' },
    { stroke: 'var(--dsw-alias-state-warn-primary, #FBBF24)' },
  ]
  for (const [index, want] of expected.entries()) {
    const paint = rendered.children[index].props.style ?? {}
    for (const [property, value] of Object.entries(want)) {
      assert(paint[property] === value, `shape ${index} ${property} is ${paint[property]}, want ${value}`)
    }
  }
  for (const child of rendered.children) {
    for (const property of ['fill', 'stroke']) {
      assert(!/^#/.test(String(child.props[property] ?? '')), `shape ${child.type} paints ${property} with a literal colour`)
    }
  }

  // The standalone page and the report keep the fixed brand colours; they are
  // documents with their own palette, not slots inside the host theme.
  for (const hex of ['#0F172A', '#F8FAFC', '#38BDF8', '#FBBF24']) {
    assert(icon.some(({ attrs }) => [attrs.fill, attrs.stroke].some((paint) => paint === hex)), `icon.svg is missing ${hex}`)
    assert(standalone.some(({ attrs }) => [attrs.fill, attrs.stroke].some((paint) => paint === hex)), `the standalone page is missing ${hex}`)
    assert(inline.includes(hex), `the report is missing ${hex}`)
  }
  assert(!fs.readFileSync(CLIENT, 'utf8').includes('M2 2.5h12'), 'the panel still draws the old funnel glyph')
})

check('the adapter JSON names what the plugin does now', () => {
  const adapter = JSON.parse(fs.readFileSync(path.join(DSH, 'nebis-adapter.json'), 'utf8'))
  const notes = (adapter.notes ?? []).join('\n')
  assert(/panel/i.test(notes), 'the adapter notes never mention the panel')
  const pkg = JSON.parse(fs.readFileSync(path.join(DSH, 'package.json'), 'utf8'))
  assert(pkg.dsh?.client?.platform === 'web', 'the package does not declare a web client half')
  assert(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.length > 0, 'no client activation order declared')
  assert(pkg.exports?.['./client'] === './client.js', 'the client half is not exported')
  assert(pkg.main === 'dist/index.js', 'the Node entry is not the built dist entry')
  const exportTarget = (entry) => (typeof entry === 'string' ? entry : entry?.default)
  assert(exportTarget(pkg.exports?.['.']) === './dist/index.js', 'the Node export is not the built dist entry')
  assert(pkg.exports?.['.']?.types === './dist/index.d.ts', 'the Node export is missing its TypeScript declaration')
  assert(exportTarget(pkg.exports?.['./panel']) === './dist/panel.js', 'the panel export is not the built dist entry')
  assert(pkg.exports?.['./panel']?.types === './dist/panel.d.ts', 'the panel export is missing its TypeScript declaration')
  assert((pkg.files ?? []).includes('dist'), 'dist would not be packaged')
  assert((pkg.files ?? []).includes('client.js'), 'client.js would not be packaged')
  for (const file of ['panel.js', 'reflection.js', 'assistant.js', 'shortcuts.js', 'receipts.js']) {
    assert(fs.existsSync(path.join(DSH, 'dist', file)), `${file} would not be packaged`)
  }
  assert((pkg.files ?? []).includes('locale'), 'locale resources would not be packaged')
  const meta = JSON.parse(fs.readFileSync(path.join(DSH, 'locale', 'en.json'), 'utf8'))
  assert(meta.meta?.title && meta.meta?.description, 'the plugin manager has no title or description')
  assert(fs.existsSync(path.join(DSH, meta.meta.detail)), 'the detail document it names does not exist')
  assert(fs.existsSync(path.join(DSH, 'icon.svg')), 'no icon')
})

/* ------------------------------------------------------------------ asset library */

await checkAsync('the asset route is nebis ui --json, cached per revision and language', async () => {
  const calls = []
  const panel = createPanel({
    run: async (args) => {
      calls.push(args.join(' '))
      return { ok: true, value: { locale: args.includes('zh') ? 'zh' : 'en', marker: calls.length }, ms: 1 }
    },
    watch: null,
    resolveRoot: async () => null,
  })
  const first = await panel.assets()
  assert(first.ok === true && first.value.marker === 1, JSON.stringify(first))
  assert(calls.length === 1 && calls[0] === 'ui', calls.join(' | '))
  const again = await panel.assets()
  assert(again.cached === true && calls.length === 1, 'a repeated asset poll spawned a kernel')
  const zh = await panel.assets('zh')
  assert(zh.ok && zh.value.locale === 'zh', JSON.stringify(zh))
  assert(calls.length === 2 && calls[1] === 'ui --locale zh', calls.join(' | '))

  // The registered route answers the same document, and refuses another origin.
  const route = panel.routes()['/api/nebis/assets']
  const answer = await (await route(new Request('http://host/api/nebis/assets', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ locale: 'zh' }),
  }))).json()
  assert(answer.ok === true && answer.value.locale === 'zh', JSON.stringify(answer))
  const cross = await route(new Request('http://host/api/nebis/assets', {
    method: 'POST', headers: { origin: 'http://evil.example' }, body: '{}',
  }))
  assert(cross.status === 403, `cross-origin asset read: ${cross.status}`)

  const broken = createPanel({ run: async () => ({ ok: false, error: 'unknown command: ui', code: 2, ms: 1 }), watch: null })
  const failed = await broken.assets()
  assert(failed.ok === false && /unknown command: ui/.test(failed.error), JSON.stringify(failed))
})

check('a capture can only carry the closed capture document', () => {
  assert(safeCaptureInput({ title: 't', body: 'b', scope: 'memory', kind: 'rule', tool: 'ui-manual' }) !== null)
  assert(safeCaptureInput({ title: 't', body: 'b', command: '--force' }) === null, 'an extra key was accepted')
  assert(safeCaptureInput({ title: 't', body: 'b', tool: '--force' }) === null, 'a flag-shaped tool was accepted')
  assert(safeCaptureInput({ title: '', body: 'b' }) === null, 'an empty title was accepted')
  assert(safeCaptureInput({ title: 't', body: 'b', beforeAfter: { before: 'a', after: 'a' } }) === null, 'an identical pair was accepted')
  assert(safeCaptureInput({ title: 't', body: 'b', beforeAfter: { before: 'a', after: 'b', extra: 1 } }) === null, 'an extra pair key was accepted')
  const ok = safeCaptureInput({
    title: ' t ', claim: ' c ', scope: 'skill', kind: 'playbook', tool: 'UI-Manual',
    beforeAfter: { before: 'a', after: 'b' }, locale: 'zh',
  })
  assert(ok !== null && ok.title === 't' && ok.claim === 'c' && ok.tool === 'ui-manual', JSON.stringify(ok))
  assert(ok.beforeAfter.after === 'b' && !('locale' in ok), JSON.stringify(ok))
})

await checkAsync('the capture route writes a pending proposal through import --draft --write', async () => {
  const calls = []
  const panel = createPanel({
    run: async (args, input) => {
      calls.push({ args, input })
      return { ok: true, value: { written: { queue: 1, proposals: ['p-20261218-101'] } }, ms: 1 }
    },
    watch: null,
  })
  const route = panel.routes()['/api/nebis/capture']
  const post = (body, headers = {}) => route(new Request('http://host/api/nebis/capture', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://host', ...headers },
    body: JSON.stringify(body),
  }))
  const cross = await post({ title: 't', body: 'b' }, { origin: 'http://evil.example' })
  assert(cross.status === 403, `cross-origin capture: ${cross.status}`)
  const noJson = await route(new Request('http://host/api/nebis/capture', {
    method: 'POST', headers: { origin: 'http://host' }, body: '{}',
  }))
  assert(noJson.status === 415, `missing content-type: ${noJson.status}`)
  const bad = await post({ title: 't', body: 'b', force: true })
  assert(bad.status === 400 && calls.length === 0, `an extra key reached the kernel: ${bad.status}`)
  const res = await post({ title: 'T', claim: 'C', body: 'B', scope: 'memory', kind: 'rule', tool: 'ui-manual', locale: 'zh' })
  const payload = await res.json()
  assert(payload.ok === true, JSON.stringify(payload))
  assert(calls.length === 1, `capture spawned ${calls.length} kernels`)
  assert(calls[0].args.join(' ') === 'import --draft --write --locale zh', calls[0].args.join(' '))
  assert(!calls[0].args.includes('--force'), 'capture passed --force')
  assert(calls[0].input.title === 'T' && calls[0].input.locale === undefined, JSON.stringify(calls[0].input))
})

const assetFixture = exampleAssetView('zh')
const ASSET_META = { revision: 1, watching: true, assistant: { mode: 'manual', scope: 'user', history: [] } }

check('the asset library is the panel default and renders the nebis ui document', () => {
  const fresh = mountPage({ locale: 'zh', page: null, report: FIXTURE_REPORT, meta: ASSET_META })
  assert(fresh.store.get().page === 'assets', `default page is ${fresh.store.get().page}`)
  fresh.store.set({ assets: assetFixture })
  const view = fresh.render()
  assert(view.text.includes('AI 资产库'), view.text.slice(0, 200))
  assert(view.button('资产库'), 'no asset navigation entry')
  assert(view.withClass('nb-atab').length === 3, `tabs=${view.withClass('nb-atab').length}`)
  assert(view.withClass('nb-acard').length >= 6, `cards=${view.withClass('nb-acard').length}`)
  assert(view.text.includes('已沉淀资产') && view.text.includes('待沉淀线索'), view.text.slice(0, 200))
  // Every colour is a host token, never a standalone page's literal palette.
  const source = fs.readFileSync(CLIENT, 'utf8')
  assert(!/\.nb-assets\{[^}]*background:#/.test(source), 'asset styles hard-code a background colour')
})

check('the asset filters, details and team tab use the same fields as nebis ui', () => {
  const page = mountPage({ locale: 'zh', page: 'assets', report: FIXTURE_REPORT, meta: ASSET_META })
  page.store.set({ assets: assetFixture })
  const search = page.render().nodes.find((node) => node.type === 'input' && node.props.type === 'search')
  assert(search, 'no asset search control')
  search.props.onChange({ target: { value: '合同' } })
  let view = page.render()
  assert(view.withClass('nb-acard').length === 1 && view.text.includes('合同初审'), `filter: ${view.withClass('nb-acard').length}`)
  const details = view.button('详情')
  assert(details, 'no details control')
  details.props.onClick()
  view = page.render()
  assert(view.text.includes('信任与审计信息') && view.text.includes('proposal:'), view.text.slice(0, 300))
  view.button('团队与流转').props.onClick()
  view = page.render()
  assert(view.text.includes('可推荐给团队的资产') && view.text.includes('团队资产库'), 'team tab is missing')
  assert(view.withClass('nb-acard').length >= 2, `team cards=${view.withClass('nb-acard').length}`)
})

await checkAsync('pending capture goes through the capture route; accepting a proposal still reads its summary first', async () => {
  const page = mountPage({
    locale: 'zh', page: 'assets', report: FIXTURE_REPORT, meta: ASSET_META,
    routes: {
      assets: () => ({ ok: true, value: assetFixture }),
      capture: () => ({ ok: true, value: { written: { queue: 1, proposals: ['p-20261218-101'] } } }),
      proposal: () => ({ ok: true, value: {} }),
    },
  })
  page.store.set({ assets: assetFixture })
  const tab = page.render().button('待沉淀')
  assert(tab, 'no pending tab')
  tab.props.onClick()
  let view = page.render()
  let accept = view.buttons.filter((button) => button.label === '收进资产库')
  assert(accept.length === 2, `accept buttons=${accept.length}`)
  // A second click while the first capture is in flight must not queue another.
  accept[0].props.onClick()
  accept[0].props.onClick()
  await settle()
  const captureRequests = page.requests.filter((entry) => entry.name === 'capture')
  assert(captureRequests.length === 1, `two clicks queued ${captureRequests.length} captures`)
  const capture = captureRequests[0]
  assert(capture, 'a signal capture sent no capture request')
  assert(capture.body.scope === 'memory' && capture.body.kind === 'rule' && capture.body.tool === 'workbuddy', JSON.stringify(capture.body))
  assert(capture.body.title.includes('含税价') && capture.body.body.includes('含税'), JSON.stringify(capture.body).slice(0, 200))
  assert(page.requests.some((entry) => entry.name === 'assets'), 'capture did not refresh the asset library')

  view = page.render()
  assert(!view.nodes.some((node) => node.props?.id === 'nb-asset-title-ex-p-2'), 'a proposal-backed row offers edits it will discard')
  accept = view.buttons.filter((button) => button.label === '收进资产库')
  assert(accept.length === 1, `after capture there should be one pending item, got ${accept.length}`)
  accept[0].props.onClick({ currentTarget: null })
  const action = page.store.get().action
  assert(action && action.kind === 'approve' && action.id === 'ex-p-2', JSON.stringify(action))
  assert(!page.requests.some((entry) => entry.name === 'action'), 'accept wrote before the summary was confirmed')
})

await checkAsync('manual capture creates a pending proposal and never merges', async () => {
  const page = mountPage({
    locale: 'zh', page: 'assets', report: FIXTURE_REPORT, meta: ASSET_META,
    routes: {
      assets: () => ({ ok: true, value: assetFixture }),
      capture: () => ({ ok: true, value: { written: { queue: 1, proposals: ['p-20261218-101'] } } }),
    },
  })
  page.store.set({ assets: assetFixture })
  const add = page.render().button('+ 手动记一条')
  assert(add, 'no manual capture control')
  add.props.onClick()
  assert(page.store.get().assetCapture?.mode === 'manual', JSON.stringify(page.store.get().assetCapture))
  page.store.set({
    assetCapture: { ...page.store.get().assetCapture, title: '报价口径', body: '对外报价写明含税与有效期' + '。'.repeat(2500), before: '旧', after: '新' },
  })
  const save = page.render().button('保存为待审提案')
  assert(save, 'no save control in the capture modal')
  await save.props.onClick()
  await settle()
  const capture = page.requests.find((entry) => entry.name === 'capture')
  assert(capture && capture.body.scope === 'memory' && capture.body.kind === 'rule', JSON.stringify(capture?.body))
  assert(capture.body.claim.length === 2000 && capture.body.body.length > 2000, 'claim is capped without truncating the body')
  assert(capture.body.beforeAfter.before === '旧' && capture.body.beforeAfter.after === '新', JSON.stringify(capture.body))
  assert(page.store.get().assetCapture === null, 'the capture modal stayed open after saving')
  assert(page.render().text.includes('已生成待审提案'), 'no captured feedback')
})

check('the asset summary keeps reuse apart from aggregate bundle reads and the pending stat opens its tab', () => {
  const page = mountPage({ locale: 'zh', page: 'assets', report: FIXTURE_REPORT, meta: ASSET_META })
  page.store.set({ assets: assetFixture })
  const view = page.render()
  assert(view.text.includes('累计 55 次') && view.text.includes('汇总记忆读取 12 次（不计入复用）'), view.text.slice(0, 500))
  // The pending tile is the one summary control that opens something.
  const tile = view.nodes.find((node) => node.type === 'button' && String(node.props?.className ?? '').includes('nb-astat--link'))
  assert(tile, 'the pending stat is not a button')
  tile.props.onClick()
  assert(page.store.get().assetTab === 'pending', `tab=${page.store.get().assetTab}`)
})

check('asset filters announce the result count, clear back to the full list and keep their own names', () => {
  const focused = []
  const document = {
    visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
    getElementById: (id) => (id === 'nb-asset-search' ? { focus: () => focused.push(id) } : null),
  }
  const page = mountPage({ locale: 'zh', page: 'assets', report: FIXTURE_REPORT, meta: ASSET_META, document })
  page.store.set({ assets: assetFixture })
  let view = page.render()
  const resultText = () => view.withClass('nb-aresult')[0].children.join('')
  assert(view.withClass('nb-aresult')[0].props.role === 'status' && view.withClass('nb-aresult')[0].props['aria-live'] === 'polite', 'the result count is not announced')
  assert(resultText().includes('显示 6 / 6 条'), resultText())
  const select = view.nodes.find((node) => node.type === 'select' && node.props.className === 'nb-select')
  const search = view.nodes.find((node) => node.type === 'input' && node.props.type === 'search')
  assert(select.props['aria-label'] === '资产类型', select.props['aria-label'])
  assert(search.props['aria-label'] === '搜索资产', search.props['aria-label'])
  assert(view.withClass('nb-apills')[0].props['aria-label'] === '资产分类', 'the category group has no own name')
  search.props.onChange({ target: { value: '合同' } })
  view = page.render()
  assert(resultText().includes('显示 1 / 6 条'), resultText())
  const clear = view.button('清除筛选')
  assert(clear, 'no clear-filters control')
  clear.props.onClick()
  view = page.render()
  assert(page.store.get().assetQuery === '' && page.store.get().assetCat === 'all' && page.store.get().assetKind === 'all', 'filters were not cleared')
  assert(resultText().includes('显示 6 / 6 条'), resultText())
  assert(focused[0] === 'nb-asset-search', 'focus did not return to the search field')
  page.store.set({ assetQuery: 'zzzz-no-match' })
  view = page.render()
  assert(view.text.includes('没有符合当前筛选的资产') && !view.text.includes('还没有匹配的资产'), 'wrong empty state for a filtered-out list')
  assert(view.text.includes('全部 6 条资产'), 'the empty state should name the way back')
})

check('copy feedback sticks to the viewport and a truncated title keeps its full text beside it', () => {
  const page = mountPage({ locale: 'zh', page: 'assets', report: FIXTURE_REPORT, meta: ASSET_META })
  page.store.set({ assets: assetFixture })
  const source = fs.readFileSync(CLIENT, 'utf8')
  assert(/\.nb-atoast\{[^}]*position:sticky[^}]*bottom:12px/.test(source), 'the toast is not sticky at the bottom')
  assert(/\.nb-hub \.nb-nav\{[^}]*position:sticky/.test(source), 'the primary navigation is not sticky')
  page.store.set({ assetToast: '已复制' })
  const view = page.render()
  const toast = view.withClass('nb-atoast')[0]
  assert(toast && toast.props.role === 'status', 'no status toast')
  const panelIndex = view.nodes.findIndex((node) => node.props?.id === 'nb-asset-panel')
  assert(view.nodes.indexOf(toast) > panelIndex, 'the toast is above the list and scrolls away with it')
  const title = view.withClass('nb-acard__title')[0]
  assert(title.props.title === assetFixture.assets[0].body, 'the full claim is not available beside the title')
})

check('asset scope, tier badges and captions use label tokens rather than the bright status colours as text', () => {
  const source = fs.readFileSync(CLIENT, 'utf8')
  assert(/\.nb-assets__scope\{[^}]*color:color-mix\(in srgb,var\(--dsw-alias-state-success-primary/.test(source), 'scope still uses the bright green on its own')
  assert(/\.nb-abadge--t1\{[^}]*color:var\(--dsw-alias-label-primary/.test(source), 'T1 badge still uses the amber label as its text colour')
  assert(/\.nb-abadge--t3\{[^}]*color:var\(--dsw-alias-label-primary/.test(source), 'T3 badge still uses the bright green as its text colour')
  assert(/\.nb-astat__sub\{[^}]*color:var\(--nb-muted/.test(source), 'stat captions still use the tertiary label')
  assert(/\.nb-areason\{[^}]*color:var\(--nb-ink/.test(source), 'capture reasons still use amber as text')
})

fs.rmSync(sandbox, { recursive: true, force: true })
process.stdout.write(`\n${passed} passed, ${failed} failed\n`)

await checkAsync('插件与 CLI 版本不一致时，首页和检查状态都点名两版并提示一起升级', async () => {
  const summary = { scope: 'user', counter: 0, threshold: 5, tasks: 0, pending: 0, proposals: 0, warnings: [], degraded: false }
  const answer = (body) => ({ ok: true, value: body.op === 'doctor'
    ? { status: 'live', verdict: 'live', recorded: 1, lastSeen: null, version: '0.5.1', pluginVersion: '0.6.1', kernelVersion: '0.5.1', versionMismatch: true, warnings: [] }
    : { ...summary, pluginVersion: '0.6.1', kernelVersion: '0.5.1', versionMismatch: true } })
  const assistant = { version: 1, scope: 'user', mode: 'manual', available: true, phase: 'idle', dailyLimit: 3, used: 0, failures: 0, history: [] }
  const page = mountPage({ locale: 'zh', report: FIXTURE_REPORT, meta: { assistant }, routes: { shortcut: answer } })
  // 模拟 readToday 已写入的汇总；渲染本身不等待内核。
  page.store.set({ today: { value: { ...summary, pluginVersion: '0.6.1', kernelVersion: '0.5.1', versionMismatch: true } } })
  const inbox = page.render().text
  assert(inbox.includes('插件为 0.6.1') && inbox.includes('CLI 为 0.5.1'), inbox)
  assert(inbox.split('插件为 0.6.1').length === 2, `同一页重复提示：${inbox}`)
  const click = (label) => page.render().button(label).props.onClick()
  await click('更多')
  const doctor = page.render().button('检查状态')
  assert(doctor, page.render().text)
  await doctor.props.onClick()
  assert(page.render().text.includes('请把 CLI 升级到不低于插件的版本'), page.render().text)
})

process.exit(failed > 0 ? 1 : 0)
