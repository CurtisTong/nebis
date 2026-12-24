#!/usr/bin/env node
/**
 * `nebis pull` tests.
 *
 * The team brain is stood in by the generic `remote-provider/v1` stub in
 * `support/remote-provider-stub.mjs`, reached by absolute path with PATH
 * narrowed. No network, no credential, no backend-specific wrapper.
 *
 * What is asserted here is the part the kernel owns: that the four answers to
 * "did the team brain answer" stay apart, that a hit is printed as the excerpt
 * it is, that the local publish record is attached only when it really matches,
 * and that nothing is written to the store. What the platform does with a query
 * (ranking, chunking, dedup) is not the kernel's to promise.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { annotate, parseLimit } from '../src/pull.mjs'

const BIN = path.resolve(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'nebis.mjs')

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-pull-'))
const home = path.join(sandbox, 'home')
const work = path.join(sandbox, 'work')
const fake = path.join(sandbox, 'fake')
fs.mkdirSync(home, { recursive: true })
fs.mkdirSync(work, { recursive: true })
fs.mkdirSync(fake, { recursive: true })
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.NEBIS_REMOTE_DIR
process.env.PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`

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

/** The generic `remote-provider/v1` stub: query/listPages answer from the fake team files. */
const STUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'support', 'remote-provider-stub.mjs')

function run(args, { env = {}, expectExit = 0, cwd = work } = {}) {
  const result = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, NEBIS_REMOTE_PROVIDER: STUB, NEBIS_FAKE_DIR: fake, ...env },
  })
  const code = result.status ?? 1
  if (code !== expectExit) {
    throw new Error(`expected exit ${expectExit}, got ${code}\n${result.stderr ?? ''}`)
  }
  return { code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const json = (args, options) => JSON.parse(run([...args, '--json'], options).stdout)

/** The hit shape the live team brain returns: snake_case, one chunk per row. */
const hit = (overrides = {}) => ({
  slug: 'gotcha/remittance-match-filter',
  page_id: 2481,
  title: '充值单收款 queryRemittance 三条件匹配的真实口径',
  type: 'gotcha',
  chunk_text: '1. **sync 会自动把 bases 新 bundle 吸收成平台草稿**，changedCount=1。',
  chunk_source: 'compiled_truth',
  chunk_id: 5835,
  chunk_index: 0,
  score: 0.9045,
  stale: false,
  ...overrides,
})

run(['init', '--json'])

process.stdout.write('\nnebis pull\n\n')

check('--limit is an integer in range, or nothing', () => {
  if (parseLimit(undefined) !== 10) throw new Error(`default=${parseLimit(undefined)}`)
  if (parseLimit('1') !== 1 || parseLimit('50') !== 50) throw new Error('a value in range was refused')
  for (const bad of ['0', '51', '-1', '1.5', 'ten', '', ' ']) {
    if (parseLimit(bad) !== null) throw new Error(`${JSON.stringify(bad)} was accepted`)
  }
})

check('a hit is marked nebis only when the page says so, and local only when a job matches', () => {
  const jobs = [
    { proposalId: 'p-20261210-101', state: 'verified', slug: 'nebis/p-20261210-101', remote: { slug: 'nebis/p-20261210-101', verifiedAt: '2026-12-10T01:20:00.000Z' } },
    { proposalId: 'p-20261209-200', state: 'retryable-failure', slug: 'nebis/p-20261209-200', remote: null },
  ]
  const context = { prefix: 'nebis', jobs }

  const bySlug = annotate({ slug: 'nebis/p-20261210-101', text: '' }, context)
  if (bySlug.origin !== 'nebis' || bySlug.local?.state !== 'verified') throw new Error(`by slug=${JSON.stringify(bySlug)}`)

  // The provenance line `renderBody` writes at the end of a page is the other
  // marker, and it can land in a chunk whose slug was changed by the platform.
  const byMarker = annotate({ slug: 'convention/merged-into-an-old-page', text: '来源：Nebis 提案 `p-20261209-200` · 类型 memory' }, context)
  if (byMarker.origin !== 'nebis' || byMarker.proposalId !== 'p-20261209-200') throw new Error(`by marker=${JSON.stringify(byMarker)}`)
  if (byMarker.local?.state !== 'retryable-failure' || byMarker.local?.verifiedAt !== null) {
    throw new Error(`an unverified job was reported as verified: ${JSON.stringify(byMarker.local)}`)
  }

  // Somebody else's page: no marker, no prefix, no job. Nothing is inferred
  // from the topic or the title.
  const foreign = annotate({ slug: 'decision/prompt-release-reliability', text: '本次另核实：promptRouting 不在同步范围。' }, context)
  if (foreign.origin !== null || foreign.proposalId !== null || foreign.local !== null) {
    throw new Error(`a foreign page was annotated: ${JSON.stringify(foreign)}`)
  }

  // A marker-shaped string that is not a proposal id is not a marker.
  const almost = annotate({ slug: 'x/y', text: '来源：Nebis 提案 p-2026121-1' }, context)
  if (almost.origin !== null) throw new Error(`a malformed marker was believed: ${JSON.stringify(almost)}`)
})

check('a query prints the chunks the team brain ranked, and says they are excerpts', () => {
  fs.writeFileSync(path.join(fake, 'team.json'), JSON.stringify([hit(), hit({ slug: 'decision/second', chunk_index: 3, score: 0.61, chunk_text: '第二条' })]))
  const doc = json(['pull', 'remittance', 'match'])
  if (doc.mode !== 'query' || doc.text !== 'remittance match' || doc.state !== 'answered' || !doc.ok || !doc.teamSeen) {
    throw new Error(`envelope=${JSON.stringify(doc)}`)
  }
  if (doc.hits.length !== 2 || doc.pages.length !== 0) throw new Error(`hits=${doc.hits.length} pages=${doc.pages.length}`)
  const first = doc.hits[0]
  if (first.slug !== 'gotcha/remittance-match-filter' || first.chunkIndex !== 0 || first.chunkId !== 5835) {
    throw new Error(`hit=${JSON.stringify(first)}`)
  }
  if (first.score !== 0.9045 || !first.text.includes('sync 会自动')) throw new Error(`excerpt lost: ${JSON.stringify(first)}`)
  if (doc.hits[1].chunkIndex !== 3) throw new Error(`chunk index=${doc.hits[1].chunkIndex}`)
  // Two hits under a limit of ten is a short answer; a full one would say so.
  if (doc.full !== false) throw new Error(`full=${doc.full}`)
  if (!/not whole pages/.test(doc.note) || !/not proven absent/.test(doc.note)) throw new Error(`note=${doc.note}`)

  // The words reach the provider as one `text` and the limit is passed through
  // rather than left at the default.
  const requests = fs.readFileSync(path.join(fake, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const last = requests.filter((entry) => entry.action === 'query').at(-1)
  if (last?.text !== 'remittance match' || last.limit !== 10) {
    throw new Error(`provider request=${JSON.stringify(last)}`)
  }
})

check('a full page of hits is reported as full, and --limit reaches the wrapper', () => {
  fs.writeFileSync(path.join(fake, 'team.json'), JSON.stringify(Array.from({ length: 3 }, (_, i) => hit({ slug: `x/${i}`, chunk_index: i }))))
  fs.rmSync(path.join(fake, 'requests.jsonl'), { force: true })
  const doc = json(['pull', 'anything', '--limit', '3'])
  if (doc.limit !== 3 || doc.full !== true || doc.hits.length !== 3) throw new Error(`limit=${doc.limit} full=${doc.full} hits=${doc.hits.length}`)
  const last = JSON.parse(fs.readFileSync(path.join(fake, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1))
  if (last.action !== 'query' || last.limit !== 3) throw new Error(`provider request=${JSON.stringify(last)}`)
})

check('no words is the recent-page listing, which carries no body', () => {
  fs.writeFileSync(
    path.join(fake, 'team-index.json'),
    JSON.stringify([
      { slug: 'decision/spec123-workbench', type: 'decision', title: 'Spec123 Workbench', updated_at: '2026-12-10T11:27:05.498Z' },
      { slug: 'nebis/p-20261210-101', type: 'convention', title: 'A published claim', updated_at: '2026-12-10T01:20:00.000Z' },
    ]),
  )
  const doc = json(['pull'])
  if (doc.mode !== 'list' || doc.text !== undefined || doc.full !== undefined) throw new Error(`envelope=${JSON.stringify(doc)}`)
  if (doc.pages.length !== 2 || doc.hits.length !== 0) throw new Error(`pages=${doc.pages.length} hits=${doc.hits.length}`)
  if (doc.pages[0].updatedAt !== '2026-12-10T11:27:05.498Z' || doc.pages[0].title !== 'Spec123 Workbench') {
    throw new Error(`page=${JSON.stringify(doc.pages[0])}`)
  }
  if ('text' in doc.pages[0]) throw new Error('a listing row was given a body')
  if (!/no body/.test(doc.note)) throw new Error(`note=${doc.note}`)
  // The published page is recognised by its slug prefix, with no job on disk.
  if (doc.pages[1].origin !== 'nebis' || doc.pages[1].local !== null) throw new Error(`origin=${JSON.stringify(doc.pages[1])}`)
})

check('a hit is tied to the local publish job that names it', () => {
  const jobs = path.join(work, '.nebis', 'publish', 'jobs')
  fs.mkdirSync(jobs, { recursive: true })
  fs.writeFileSync(
    path.join(jobs, 'p-20261210-101.json'),
    JSON.stringify({
      schema: 1,
      proposalId: 'p-20261210-101',
      provider: 'custom',
      storeScope: 'project',
      kind: 'memory',
      slug: 'nebis/p-20261210-101',
      title: 'A published claim',
      bodyHash: 'abcdef123456',
      state: 'verified',
      remote: { slug: 'nebis/p-20261210-101', bodyHash: 'abcdef123456', verifiedAt: '2026-12-10T01:20:00.000Z' },
    }),
  )
  fs.writeFileSync(path.join(fake, 'team.json'), JSON.stringify([hit({ slug: 'nebis/p-20261210-101', chunk_text: '正文 sha256:abcdef123456' })]))
  const doc = json(['pull', 'published', 'claim'])
  const local = doc.hits[0].local
  if (local?.proposalId !== 'p-20261210-101' || local.state !== 'verified' || local.verifiedAt !== '2026-12-10T01:20:00.000Z') {
    throw new Error(`local=${JSON.stringify(local)}`)
  }
  const text = run(['pull', 'published', 'claim']).stdout
  if (!/published here as p-20261210-101 \(verified, verified 2026-12-10T01:20:00\.000Z\)/.test(text)) {
    throw new Error(`terminal view did not say it: ${text}`)
  }
  fs.rmSync(jobs, { recursive: true, force: true })
})

check('an unreadable publish job is named, not left out', () => {
  const jobs = path.join(work, '.nebis', 'publish', 'jobs')
  fs.mkdirSync(jobs, { recursive: true })
  fs.writeFileSync(path.join(jobs, 'p-20261210-102.json'), '{broken')
  fs.writeFileSync(path.join(fake, 'team.json'), JSON.stringify([hit({ slug: 'nebis/p-20261210-102' })]))
  const doc = json(['pull', 'x'])
  if (doc.unreadableJobs.length !== 1 || !doc.unreadableJobs[0].file.endsWith('p-20261210-102.json')) {
    throw new Error(`unreadableJobs=${JSON.stringify(doc.unreadableJobs)}`)
  }
  // The page is still recognised as a nebis page by its slug; what cannot be
  // said is whether this store published it.
  if (doc.hits[0].origin !== 'nebis' || doc.hits[0].local !== null) throw new Error(`hit=${JSON.stringify(doc.hits[0])}`)
  const text = run(['pull', 'x']).stdout
  if (!/WARNING — 1 publish job file\(s\) could not be read/.test(text)) throw new Error(`no warning: ${text}`)
  fs.rmSync(jobs, { recursive: true, force: true })
})

check('the four answers to "did the team brain answer" stay apart', () => {
  fs.writeFileSync(path.join(fake, 'team.json'), JSON.stringify([hit()]))

  const consulted = json(['pull', 'x'])
  if (consulted.state !== 'answered') throw new Error(`answered case=${consulted.state}`)

  // No [team] section: the wrapper never routed the question to the team. That
  // is neither presence nor absence, and it is not the same as an empty answer.
  const notConsulted = run(['pull', 'x', '--json'], { env: { NEBIS_FAKE_NO_TEAM: '1' }, expectExit: 1 })
  const notConsultedDoc = JSON.parse(notConsulted.stdout)
  if (notConsultedDoc.state !== 'not-consulted' || notConsultedDoc.ok || notConsultedDoc.teamSeen) {
    throw new Error(`not-consulted=${JSON.stringify(notConsultedDoc)}`)
  }
  if (notConsultedDoc.hits.length !== 0 || notConsultedDoc.pages.length !== 0) throw new Error('a team that was not asked returned rows')
  if (!/^nebis: pull: not-consulted: /m.test(notConsulted.stderr)) throw new Error(`stderr=${notConsulted.stderr}`)

  // A team section that is not a hit list: asked, answered, unreadable.
  const garbage = run(['pull', 'x', '--json'], { env: { NEBIS_FAKE_GARBAGE: '1' }, expectExit: 1 })
  const garbageDoc = JSON.parse(garbage.stdout)
  if (garbageDoc.state !== 'unreadable' || !garbageDoc.teamSeen) throw new Error(`unreadable=${JSON.stringify(garbageDoc)}`)

  // No provider executable at all: the machine cannot ask. This is the real
  // "not runnable" case rather than a fallback to another provider.
  const missing = run(['pull', 'x', '--json'], {
    env: { NEBIS_REMOTE_PROVIDER: path.join(sandbox, 'no-such-provider') },
    expectExit: 1,
  })
  const missingDoc = JSON.parse(missing.stdout)
  if (missingDoc.state !== 'unreachable' || !/remote provider failed to run/.test(missingDoc.detail ?? '')) {
    throw new Error(`missing provider=${JSON.stringify(missingDoc)}`)
  }
})

check('a bad invocation is exit 2, and never reaches the team', () => {
  fs.rmSync(path.join(fake, 'requests.jsonl'), { force: true })
  const withWords = run(['pull', '--list', 'words'], { expectExit: 2 })
  if (!/--list takes no words/.test(withWords.stderr)) throw new Error(`stderr=${withWords.stderr}`)
  for (const bad of ['0', '51', 'many']) {
    const refused = run(['pull', 'x', '--limit', bad], { expectExit: 2 })
    if (!/--limit must be an integer from 1 to 50/.test(refused.stderr)) throw new Error(`stderr=${refused.stderr}`)
  }
  if (fs.existsSync(path.join(fake, 'requests.jsonl'))) throw new Error('a refused invocation still called the provider')
})

check('without a configured provider pull says how to configure one', () => {
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.NEBIS_REMOTE_PROVIDER
  delete env.REMOTE_PROVIDER
  const result = spawnSync(process.execPath, [BIN, 'pull', 'anything', '--json'], { cwd: work, encoding: 'utf8', env })
  if (result.status !== 2) throw new Error(`exit=${result.status}`)
  if (!/no remote provider configured/.test(result.stderr)) throw new Error(`stderr=${result.stderr}`)
  if (!/NEBIS_REMOTE_PROVIDER/.test(result.stdout) || !/REMOTE_PROVIDER/.test(result.stdout)) throw new Error(`stdout=${result.stdout}`)
  const doc = JSON.parse(result.stdout)
  if (doc.code !== 2 || !doc.error) throw new Error(JSON.stringify(doc))
})

check('untrusted team text cannot forge a line in the terminal view', () => {
  fs.writeFileSync(
    path.join(fake, 'team.json'),
    JSON.stringify([
      hit({
        slug: 'evil/slug\nnebis: fake error line',
        title: 'title\nnebis: another',
        chunk_text: 'body\nnebis: forged\nsecond line',
      }),
    ]),
  )
  const text = run(['pull', 'x']).stdout
  if (/^nebis:/m.test(text)) throw new Error(`a forged line reached stdout: ${text}`)
  if (!/body nebis: forged second line/.test(text)) throw new Error(`the excerpt was not folded onto one line: ${text}`)
  // The JSON view keeps the original text; only the line-oriented view folds it.
  const doc = JSON.parse(run(['pull', 'x', '--json']).stdout)
  if (!doc.hits[0].text.includes('\n')) throw new Error('the JSON view rewrote the excerpt')
})

check('pull writes nothing to the store', () => {
  const before = fs.readdirSync(path.join(work, '.nebis')).sort().join(',')
  json(['pull', 'anything'])
  json(['pull'])
  const after = fs.readdirSync(path.join(work, '.nebis')).sort().join(',')
  if (before !== after) throw new Error(`the store changed: ${before} -> ${after}`)
  for (const file of ['usage.jsonl', 'ledger.jsonl']) {
    const full = path.join(work, '.nebis', file)
    if (fs.existsSync(full) && fs.readFileSync(full, 'utf8').trim() !== '') throw new Error(`${file} was written`)
  }
  const memory = fs.readFileSync(path.join(work, '.nebis', 'memory.jsonl'), 'utf8').trim()
  if (memory !== '') throw new Error(`memory.jsonl was written: ${memory}`)
  for (const bucket of ['pending', 'merged', 'rejected', 'rolled_back']) {
    const dir = path.join(work, '.nebis', 'proposals', bucket)
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) throw new Error(`a proposal was filed in ${bucket}`)
  }
})

process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
fs.rmSync(sandbox, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
