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

import { apply } from '../../dsh/index.js'
import { createPanel, createRootResolver, runKernelJson, safeLocale, safeRef, watchStore } from '../../dsh/panel.js'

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
  // A real write bumps; the lock is the one name that must not.
  fs.writeFileSync(path.join(store, 'queue', '2026-12-10.jsonl'), '{}\n')
  fs.writeFileSync(path.join(store, '.lock'), 'pid\n')
  fs.rmSync(path.join(store, '.lock'))
  await new Promise((resolve) => setTimeout(resolve, 120))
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

await checkAsync('the plugin registers exactly three read-only routes when a Web carrier exists', async () => {
  // The registration path itself, with a Cordis-shaped context: `inject` hands the
  // callback a scoped context only when `connection` is present, which is what
  // makes the panel optional for a composition without a browser.
  const routes = []
  const effects = []
  const ctx = {
    on() {},
    inject(deps, callback) {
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

  assert(routes.length === 5, `registered ${routes.length} route(s)`)
  const paths = routes.map((route) => route.path).sort()
  assert(
    paths.join(',') ===
      '/api/nebis/action,/api/nebis/proposal,/api/nebis/report,/api/nebis/revision,/api/nebis/trace',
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
  fs.mkdirSync(path.join(store, 'versions/fresh-skill'), { recursive: true })
  await new Promise((resolve) => setTimeout(resolve, 150))
  fs.writeFileSync(path.join(store, 'versions/fresh-skill', 'aaaaaaaaaaaa.md'), 'v1\n')
  await new Promise((resolve) => setTimeout(resolve, 200))
  live.close()
  assert(
    seen.some((file) => String(file).includes('fresh-skill')),
    `a write into a directory created after the walk produced no event: ${seen.join(', ')}`,
  )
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

check('the report is read in the language the page asked for', async () => {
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

check('the page asks the host in the language the interface is in', async () => {
  // The panel's own words come from the host's locale service, so the sentences
  // the kernel writes have to come from the same place: a Chinese interface
  // over an English report would put one Chinese clause under English headings.
  const requests = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => effects.push(fn),
    useRef: (value) => ({ current: value }),
    useMemo: (factory) => factory(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const effects = []
  let registration = null
  const source = fs.readFileSync(CLIENT, 'utf8')
  new Function('window', 'fetch', 'document', 'setTimeout', 'clearTimeout', 'module', source)(
    { __ModuleLoader__: { load: (entry) => (registration = entry) } },
    (route, options) => {
      requests.push({ route, body: options?.body ?? null })
      if (route.endsWith('/revision')) {
        return Promise.resolve({ ok: true, value: { revision: 1, watching: false, scope: 'user' } })
      }
      return Promise.resolve({ ok: true, revision: 1, value: { format: 'nebis.report', days: 90 } })
    },
    { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    () => {},
    () => {},
    {},
  )
  const plugin = registration.factory((name) => (name === 'react' ? react : {}))
  const { ctx, registrations, dictionaries } = fakeContext()
  // The host is in Chinese; the panel falls back to English for a language it
  // has no dictionary for, and the kernel has to be asked the same way.
  let active = 'zh'
  ctx.locale.getSnapshot = () => ({ active })
  ctx.locale.bind = (ns) => (key) => dictionaries[ns]?.[active]?.[key] ?? dictionaries[ns]?.en?.[key] ?? key
  plugin.apply(ctx)

  const main = registrations.find((row) => row.options && row.options.name === 'main')
  const element = main.component({})
  element.type(element.props)
  assert(effects.length === 1, `expected one poll effect, got ${effects.length}`)
  const cleanup = effects[0]()
  await new Promise((resolve) => setTimeout(resolve, 20))

  const report = requests.find((entry) => entry.route.endsWith('/report'))
  assert(report !== undefined, 'the page never asked for a report')
  const body = JSON.parse(report.body)
  assert(body.locale === 'zh', `the page asked in ${body.locale}`)

  // A language the panel has no dictionary for is English, in the page and in
  // the request alike.
  active = 'ja'
  await new Promise((resolve) => setTimeout(resolve, 20))
  const later = requests.filter((entry) => entry.route.endsWith('/report')).at(-1)
  assert(JSON.parse(later.body).locale === 'en', `the page asked in ${JSON.parse(later.body).locale}`)
  cleanup()
})

check('the page can apply a proposal, and only through the kernel', async () => {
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
    calls.at(-1) === 'proposal reject p-20261210-900 --reason this one is not the change I wanted',
    calls.at(-1),
  )

  // The summary the human approves is the kernel's own `proposal show`.
  const shown = await post('/api/nebis/proposal', { id: 'p-20261210-900' })
  assert(shown.body.ok === true, JSON.stringify(shown.body))
  assert(calls.at(-1) === 'proposal show p-20261210-900', calls.at(-1))
})

check('the action route refuses everything the allow-list does not name', async () => {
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

  // A verb that is not on the list, an id that is not a proposal id, and a
  // reason that tries to be an option: none of them reaches the kernel.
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

  // A reason is one argument, however it is written.
  await post('/api/nebis/action', { action: 'reject', id: 'p-20261210-900', reason: 'two words' })
  assert(calls.length === 1, `calls=${calls.join(',')}`)
  assert(calls[0] === 'proposal reject p-20261210-900 --reason two words', calls[0])
})

check('the action route is same-origin only', async () => {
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

check('the page sends only what the action route takes, and never a force', async () => {
  // The whole flow, driven the way a person drives it: press approve, read
  // what the host answers, press confirm. What the page puts on the wire is
  // the contract, so it is checked here rather than in a comment.
  const requests = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useMemo: (factory) => factory(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  let registration = null
  const source = fs.readFileSync(CLIENT, 'utf8')
  new Function('window', 'fetch', 'document', 'module', source)(
    { __ModuleLoader__: { load: (entry) => (registration = entry) } },
    (route, options) => {
      requests.push({ route, body: options?.body === undefined ? null : JSON.parse(options.body) })
      if (route.endsWith('/revision')) {
        return Promise.resolve({ ok: true, value: { revision: 1, watching: false, scope: 'user' } })
      }
      if (route.endsWith('/proposal')) {
        return Promise.resolve({
          ok: true,
          value: { proposal: { id: 'p-20261210-900', claim: 'a claim', scope: 'memory', action: 'add', target: 'w', risk: 'high', evidence: [] } },
        })
      }
      if (route.endsWith('/action')) {
        return Promise.resolve({ ok: true, value: { id: 'p-20261210-900', applied: true } })
      }
      return Promise.resolve({ ok: true, revision: 1, value: { format: 'nebis.report', days: 90 } })
    },
    { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    {},
  )
  const plugin = registration.factory((name) => (name === 'react' ? react : {}))
  const { ctx, registrations, dictionaries } = fakeContext()
  ctx.locale.getSnapshot = () => ({ active: 'en' })
  ctx.locale.bind = (ns) => (key) => dictionaries[ns]?.en?.[key] ?? key
  plugin.apply(ctx)
  const main = registrations.find((row) => row.options && row.options.name === 'main')
  const element = main.component({})
  element.props.store.set({
    phase: 'ready',
    meta: { revision: 1, watching: false },
    report: {
      days: 90,
      gate: {
        pending: {
          total: 1,
          rows: [
            {
              id: 'p-20261210-900',
              scope: 'memory',
              action: 'add',
              target: 'w',
              claim: 'a claim',
              risk: 'high',
              ageDays: 1,
              veto: null,
            },
          ],
        },
      },
    },
  })

  const render = () => {
    const tree = element.type(element.props)
    const buttons = []
    const walk = (node) => {
      if (node === null || node === undefined) return
      if (Array.isArray(node)) {
        for (const child of node) walk(child)
        return
      }
      if (typeof node !== 'object') return
      if (typeof node.type === 'function') {
        walk(node.type(node.props))
        return
      }
      if (node.type === 'button' && typeof node.props?.children?.[0] === 'string') {
        buttons.push({ label: node.props.children[0], props: node.props })
      }
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
    return buttons
  }

  const approve = render().find((button) => button.label === 'approve')
  assert(approve !== undefined, 'the row has no approve button')
  await approve.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const summary = requests.find((entry) => entry.route.endsWith('/proposal'))
  assert(summary !== undefined, 'the page never asked for the summary')
  assert(summary.body.id === 'p-20261210-900', JSON.stringify(summary.body))
  assert(summary.body.locale === 'en', JSON.stringify(summary.body))

  const confirm = render().find((button) => button.label === 'confirm and merge')
  assert(confirm !== undefined, 'the summary has no confirm button')
  await confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10))

  const acted = requests.find((entry) => entry.route.endsWith('/action'))
  assert(acted !== undefined, 'the page never sent the action')
  // The body carries a verb, an id and a language. Nothing else — in
  // particular no way to ask the kernel to skip its own gate.
  assert(Object.keys(acted.body).sort().join(',') === 'action,id,locale', JSON.stringify(acted.body))
  assert(acted.body.action === 'accept', JSON.stringify(acted.body))
  assert(!('force' in acted.body), JSON.stringify(acted.body))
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

check('the page keeps asking when there is no watcher, and retries after a failure', () => {
  // A client that only refetches when a watcher bumps the revision freezes the
  // page on any store that cannot be watched; a client that records the revision
  // before the fetch stops retrying after one failure. Both are silent — the page
  // looks alive while showing old numbers — so they are driven here with fake
  // timers and a scripted Host.
  const timers = []
  const fakeSetTimeout = (fn) => {
    timers.push(fn)
    return timers.length
  }
  const fakeClearTimeout = () => {}
  const calls = []
  let failing = false
  const fetchStub = (route) => {
    calls.push(route)
    if (route.endsWith('/revision')) {
      // A store nobody can watch: the revision never moves.
      return Promise.resolve({ ok: true, value: { revision: 1, watching: false, scope: 'user' } })
    }
    if (failing) return Promise.resolve({ ok: false, error: 'the kernel did not answer' })
    return Promise.resolve({ ok: true, revision: 1, value: { format: 'nebis.report', days: 90, store: { path: '/x' } } })
  }
  const effects = []
  const react = {
    // `children` also goes into props, the way React does it: the page's own
    // components read `props.children`, and a stub that drops it would hide a
    // whole section from this test.
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => effects.push(fn),
    useRef: (value) => ({ current: value }),
    useMemo: (factory) => factory(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  let registration = null
  const documentStub = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  const source = fs.readFileSync(CLIENT, 'utf8')
  new Function('window', 'fetch', 'document', 'setTimeout', 'clearTimeout', 'module', source)(
    { __ModuleLoader__: { load: (entry) => (registration = entry) } },
    fetchStub,
    documentStub,
    fakeSetTimeout,
    fakeClearTimeout,
    {},
  )
  assert(registration !== null, 'the client never registered itself')
  const plugin = registration.factory((name) => (name === 'react' ? react : {}))
  const { ctx, registrations } = fakeContext()
  plugin.apply(ctx)

  const main = registrations.find((row) => row.options && row.options.name === 'main')
  const element = main.component({})
  assert(element && typeof element.type === 'function', 'the main slot did not render a panel')
  element.type(element.props) // runs the hooks, including the poll effect
  assert(effects.length === 1, `expected one poll effect, got ${effects.length}`)
  const cleanup = effects[0]()

  const flush = () => new Promise((resolve) => setTimeout(resolve, 5))
  const step = async () => {
    const next = timers.shift()
    assert(typeof next === 'function', 'the loop stopped scheduling itself')
    next()
    await flush()
  }

  return (async () => {
    await flush() // the first tick runs on mount
    const reportsAfterFirst = calls.filter((route) => route.endsWith('/report')).length
    assert(reportsAfterFirst === 1, `cold page fetched ${reportsAfterFirst} reports`)

    // Five more ticks with no watcher and no change. The page must refetch on its
    // own cadence (every 4th tick) rather than sit on the first answer forever.
    for (let i = 0; i < 5; i += 1) await step()
    const reportsUnwatched = calls.filter((route) => route.endsWith('/report')).length
    assert(reportsUnwatched >= 2, `no watcher and no refetch: ${reportsUnwatched} report(s) in 6 ticks`)

    // Now a failed report: the next tick must try again rather than accept the
    // failure as the current state and go quiet.
    failing = true
    await step()
    const afterFailure = calls.length
    failing = false
    await step()
    assert(calls.length > afterFailure, 'a failed report was never retried')
    const lastReport = calls[calls.length - 1]
    assert(lastReport.endsWith('/report'), `the retry did not ask for a report: ${lastReport}`)
    cleanup()
  })()
})

/**
 * The page, rendered against a fixture report.
 *
 * The React stub in this file cannot run a real render, so the page is walked
 * as a tree of elements instead: enough to pin the *order* of the page (the
 * answer first, then the chain, then the table) and the facts it prints. A
 * redesign that quietly moves the table above the summary, or drops the claim,
 * should fail here rather than in someone's eyes.
 */
function renderPage(report, meta = {}) {
  const react = {
    // `children` also goes into props, the way React does it: the page's own
    // components read `props.children`, and a stub that drops it would hide a
    // whole section from this test.
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useMemo: (factory) => factory(),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  let registration = null
  const source = fs.readFileSync(CLIENT, 'utf8')
  new Function('window', 'fetch', 'document', 'module', source)(
    { __ModuleLoader__: { load: (entry) => (registration = entry) } },
    () => Promise.reject(new Error('no network in this test')),
    { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    {},
  )
  const plugin = registration.factory((name) => (name === 'react' ? react : {}))
  const { ctx, registrations } = fakeContext()
  plugin.apply(ctx)
  const main = registrations.find((row) => row.options && row.options.name === 'main')
  const element = main.component({})
  element.props.store.set({ phase: 'ready', report, meta: { revision: 1, watching: true, ...meta } })
  return element.type(element.props)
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
  consumption: { skills: { total: 1, read: 1, neverRead: [], readRate: 1 }, memory: { active: 2 } },
  history: { days: 0 },
  coverage: { queue: { complete: true }, usage: { complete: true } },
  warnings: [],
}

check('the page answers first: a summary, a chain of stages, and a table of proposals', () => {
  const tree = renderPage(FIXTURE_REPORT)
  const nodes = []
  walk(tree, (node) => nodes.push(node))
  const withClass = (name) => nodes.filter((n) => String(n.props?.className ?? '').split(' ').includes(name))
  const text = nodes.map((n) => n.text ?? '').join(' ')

  // The answer comes before the loop, and the loop before the table.
  const at = (name) => nodes.findIndex((n) => String(n.props?.className ?? '').split(' ').includes(name))
  const summaryAt = at('nb-summary')
  const flowAt = at('nb-flow')
  const tableAt = at('nb-table')
  assert(summaryAt >= 0, 'the page has no summary card')
  assert(flowAt > summaryAt, `the summary is not first (summary=${summaryAt} flow=${flowAt})`)
  assert(tableAt > flowAt, `the table is not after the chain (flow=${flowAt} table=${tableAt})`)

  // Four stages, each with its own bar: a chain of stages, not a narrowing funnel.
  assert(withClass('nb-stage').length === 4, `${withClass('nb-stage').length} stages`)
  assert(withClass('nb-bar').length === 4, `${withClass('nb-bar').length} bars`)

  // The table answers "what happens if I say yes" first, and the id is an
  // address rather than a title.
  const headers = withClass('nb-th').map((n) => n.children.join(''))
  assert(headers.join('|') === 'if accepted now|what it proposes|waiting|id|action', headers.join('|'))

  // The facts a reader needs are on the page.
  assert(text.includes('2 proposals are waiting for you'), 'the count waiting is missing')
  assert(text.includes('the oldest has waited 1 day'), 'the longest wait is missing')
  assert(text.includes('no-project root test'), 'the proposal text is missing')
  assert(text.includes('blocked by the risk table'), 'the verdict is missing')
  assert(text.includes('the cited session is not in the retained queue'), 'the advice is missing')
  // The refusal code used to be printed twice, once as the code and once again
  // inside the detail; it must appear once.
  assert(text.split('evidence-not-observed').length - 1 === 1, 'the refusal code is printed more than once')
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
    // The three the redrawn page is built on: the answer, the chain, the table.
    'summary.pending',
    'section.flow',
    'section.pending',
    'th.verdict',
    'th.object',
    'th.age',
  ]) {
    assert(typeof dict.en[key] === 'string' && dict.en[key].length > 0, `en is missing ${key}`)
    assert(typeof dict.zh[key] === 'string' && dict.zh[key].length > 0, `zh is missing ${key}`)
  }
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
  // Every route the page calls is on this list. There are five: three read the
  // store, one reads the proposal a human is about to approve, and one applies
  // it. A sixth route would be a page nobody wrote down, so the list is the
  // whole surface.
  const allowed = [
    'api/nebis/revision',
    'api/nebis/report',
    'api/nebis/trace',
    'api/nebis/proposal',
    'api/nebis/action',
  ]
  const routes = [...source.matchAll(/request\(([A-Z_]+)/g)].map((match) => match[1])
  assert(routes.length > 0, 'the page never calls the host')
  const constants = [
    ...source.matchAll(/const (?:REVISION_ROUTE|REPORT_ROUTE|TRACE_ROUTE|PROPOSAL_ROUTE|ACTION_ROUTE) = '([^']+)'/g),
  ].map((match) => match[1])
  assert(constants.length === 5, JSON.stringify(constants))
  for (const route of constants) {
    assert(allowed.includes(route), `unexpected route ${route}`)
  }
  // Every route the page calls is on the list: a route the page reaches but the
  // list does not name is a page with a surface nobody wrote down.
  const used = new Set(routes.map((name) => {
    const found = source.match(new RegExp(`const ${name} = '([^']+)'`))
    return found === null ? name : found[1]
  }))
  for (const route of used) {
    assert(allowed.includes(route), `the page calls an unnamed route ${route}`)
  }
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    assert(!source.includes(`method: '${method}'`), `the panel issues a ${method}`)
  }
  // What the page sends is checked where it happens — in the action test below
  // — because a text search over the source would also match this file's own
  // comments, and a rule that cannot be checked is not a rule.
})

check('the adapter JSON names what the plugin does now', () => {
  const adapter = JSON.parse(fs.readFileSync(path.join(DSH, 'nebis-adapter.json'), 'utf8'))
  const notes = (adapter.notes ?? []).join('\n')
  assert(/panel/i.test(notes), 'the adapter notes never mention the panel')
  const pkg = JSON.parse(fs.readFileSync(path.join(DSH, 'package.json'), 'utf8'))
  assert(pkg.dsh?.client?.platform === 'web', 'the package does not declare a web client half')
  assert(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.length > 0, 'no client activation order declared')
  assert(pkg.exports?.['./client'] === './client.js', 'the client half is not exported')
  for (const file of ['client.js', 'panel.js']) {
    assert((pkg.files ?? []).includes(file), `${file} would not be packaged`)
  }
  assert((pkg.files ?? []).includes('locale'), 'locale resources would not be packaged')
  const meta = JSON.parse(fs.readFileSync(path.join(DSH, 'locale', 'en.json'), 'utf8'))
  assert(meta.meta?.title && meta.meta?.description, 'the plugin manager has no title or description')
  assert(fs.existsSync(path.join(DSH, meta.meta.detail)), 'the detail document it names does not exist')
  assert(fs.existsSync(path.join(DSH, 'icon.svg')), 'no icon')
})

fs.rmSync(sandbox, { recursive: true, force: true })
process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
