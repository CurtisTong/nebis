import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { buildAssetView, exampleAssetView, isExpiredOn, parseTagInputValue, renderAssetsHtml } from '../dist/assets-ui.js'
import { governPreviewLines } from '../dist/assets-ui-script-tabs.js'
import { memoryHash } from '../dist/store.js'
import { sha256 } from '../dist/util.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const BIN = path.join(REPO, 'packages', 'cli', 'bin', 'nebis.mjs')

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-assets-ui-'))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home, NEBIS_TEAM_DIR: '', DSH_PROFILE_DIR: '' }
  delete env.NEBIS_TEAM_DIR
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_REMOTE_DIR
  return { root, home, project, env }
}

function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' })
}

test('buildAssetView handles empty/uninitialized project store safely', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const view = buildAssetView('project', project, { home, env, locale: 'zh' })
    assert.equal(view.source, 'store')
    assert.equal(view.summary.totalAssets, 0)
    assert.equal(view.summary.pendingCount, 0)
    assert.equal(view.audit.storeExists, false)
    assert.deepEqual(view.assets, [])
    assert.deepEqual(view.pending, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('asset UI applicability helpers keep valid tags and follow the kernel expiry day', () => {
  assert.deepEqual(parseTagInputValue('constructor, API, api，docs'), ['constructor', 'api', 'docs'])
  assert.equal(isExpiredOn('2026-12-22', '2026-12-22'), false)
  assert.equal(isExpiredOn('2026-12-22', '2026-12-23'), true)
  assert.equal(isExpiredOn('2026-12-22T23:59:59Z', '2026-12-22'), false)
})

test('buildAssetView reads memory, skills, usage, replay tier, pending proposal and open batch signals', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const init = runCli(['init', '--scope', 'project'], { cwd: project, env })
    assert.equal(init.status, 0, init.stderr)

    const store = path.join(project, '.nebis')
    const nowIso = new Date().toISOString()

    // 1. Memory with evidence (T1) and memory without evidence (T0)
    fs.writeFileSync(path.join(store, 'memory.jsonl'), [
      JSON.stringify({
        id: 'm-1',
        ts: nowIso,
        scope: 'project',
        kind: 'gotcha',
        claim: '调用写入脚本后必须回读确认结果，不能只看退出码。',
        when: '双写远端知识库脚本',
        notWhen: '纯本地文件原子写',
        tags: ['io', 'verify'],
        validUntil: '2099-12-31',
        evidence: [{ session: 's-1', step: 1, signal: 'S1' }],
        status: 'merged',
      }),
      JSON.stringify({
        id: 'm-2',
        ts: nowIso,
        scope: 'project',
        kind: 'preference',
        claim: '会议纪要末尾必须列出负责人和截止日期。',
        evidence: [],
        status: 'merged',
      }),
    ].join('\n') + '\n')

    // 2. Real skill + generated nebis-memory skill (should be skipped)
    fs.mkdirSync(path.join(store, 'skills', 'weekly-check'), { recursive: true })
    fs.writeFileSync(path.join(store, 'skills', 'weekly-check', 'SKILL.md'), '---\nname: weekly-check\ndescription: 周报检查模板\n---\n先写阻塞项，再写完成项。\n')
    fs.mkdirSync(path.join(store, 'skills', 'nebis-memory'), { recursive: true })
    fs.writeFileSync(path.join(store, 'skills', 'nebis-memory', 'SKILL.md'), '---\nname: nebis-memory\ndescription: generated\n---\n')

    // 3. Merged replay proposal (promotes skill to T3)
    fs.writeFileSync(path.join(store, 'proposals', 'merged', 'p-merged-1.json'), JSON.stringify({
      id: 'p-merged-1',
      scope: 'skill',
      target: 'weekly-check',
      replay: { passed: true, runs: 3 },
      appliedAt: nowIso,
    }))

    // 4. Pending proposal
    fs.writeFileSync(path.join(store, 'proposals', 'pending', 'p-pend-1.json'), JSON.stringify({
      id: 'p-pend-1',
      ts: nowIso,
      scope: 'memory',
      action: 'add',
      claim: '对外报价必须标注含税价与有效期。',
      when: '面向外部客户的报价邮件',
      notWhen: '内部预算估算草稿',
      validUntil: '2099-06-30',
      evidence: [{ session: 's-2', step: 2, signal: 'S2' }],
    }))

    // 5. Open batch with 1 learnable S2 record and 1 non-learnable record
    fs.writeFileSync(path.join(store, 'batch.json'), JSON.stringify({
      id: 'b-test-1',
      created: nowIso,
      records: [
        {
          ts: nowIso,
          source: 'native-hook',
          tool: 'claude-code',
          session: 's-3',
          outcome: 'partial',
          signals: [{ type: 'S2', name: 'user_correction', count: 1, refs: ['不要使用内部缩写'] }],
        },
        {
          ts: nowIso,
          source: 'native-hook',
          tool: 'codex',
          session: 's-4',
          outcome: 'success',
          signals: [],
        },
      ],
      attempts: 0,
    }))

    // 6. Usage rows
    fs.writeFileSync(path.join(store, 'usage.jsonl'), [
      JSON.stringify({ ts: nowIso, scope: 'project', kind: 'skill', name: 'weekly-check' }),
      JSON.stringify({ ts: nowIso, scope: 'project', kind: 'skill', name: 'weekly-check' }),
      JSON.stringify({ ts: nowIso, scope: 'project', kind: 'memory', name: 'm-1' }),
      JSON.stringify({ ts: nowIso, scope: 'project', kind: 'skill', name: 'nebis-memory' }),
    ].join('\n') + '\n')

    const view = buildAssetView('project', project, { home, env, locale: 'zh' })
    assert.equal(view.summary.totalAssets, 3)
    assert.equal(view.summary.rules, 2)
    assert.equal(view.summary.playbooks, 1)
    assert.equal(view.summary.generatedSkipped, 1)
    assert.equal(view.summary.pendingCount, 2)
    assert.equal(view.summary.verifiedCount, 2)

    const skill = view.assets.find((a) => a.id === 'skill:weekly-check')
    assert.equal(skill.tier, 'T3')
    assert.equal(skill.reusesTotal, 2)
    assert.equal(skill.shareReady, true)

    const mem1 = view.assets.find((a) => a.id === 'm-1')
    assert.equal(mem1.tier, 'T1')
    assert.equal(mem1.reusesTotal, 1)
    assert.equal(mem1.when, '双写远端知识库脚本')
    assert.equal(mem1.notWhen, '纯本地文件原子写')
    assert.deepEqual(mem1.tags, ['io', 'verify'])
    assert.equal(mem1.validUntil, '2099-12-31')

    const mem2 = view.assets.find((a) => a.id === 'm-2')
    assert.equal(mem2.tier, 'T0')
    assert.equal(mem2.shareReady, false)
    // The generated nebis-memory skill is read as one bundle and cannot be
    // attributed to any single asset: it must not inflate the reuse totals.
    // The headline numbers are exactly the sum of the per-asset counts.
    assert.equal(view.summary.reusesInWindow, 3)
    assert.equal(view.summary.reusesTotal, 3)
    assert.equal(view.summary.reusesTotal, view.assets.reduce((n, a) => n + a.reusesTotal, 0))
    assert.equal(view.audit.memorySkillReads, 1)
    // A summary that only repeats the title adds no second line on the card.
    assert.equal(mem2.title, '会议纪要末尾必须列出负责人和截止日期')
    assert.equal(mem2.summary, '')
    assert.equal(mem2.body, '会议纪要末尾必须列出负责人和截止日期。')

    const pendingProp = view.pending.find((p) => p.sourceType === 'proposal' && p.id === 'p-pend-1')
    assert.ok(pendingProp)
    assert.equal(pendingProp.when, '面向外部客户的报价邮件')
    assert.equal(pendingProp.notWhen, '内部预算估算草稿')
    assert.equal(pendingProp.validUntil, '2099-06-30')
    assert.equal(view.pending.some((p) => p.sourceType === 'signal' && p.body.includes('不要使用内部缩写')), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('asset labels are clipped on a word boundary and summaries never repeat the title', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })
    const store = path.join(project, '.nebis')
    const nowIso = new Date().toISOString()
    fs.writeFileSync(path.join(store, 'memory.jsonl'), [
      JSON.stringify({ id: 'm-short', ts: nowIso, scope: 'project', kind: 'rule', claim: '会议纪要末尾必须列出负责人和截止日期。', evidence: [], status: 'merged' }),
      JSON.stringify({ id: 'm-long', ts: nowIso, scope: 'project', kind: 'rule', claim: 'DSH 的 web_search/web_fetch 在本机经常返回 WEB_PROVIDER_ERROR（同一窗口内 3 个会话共 7 次）。web 工具报错时先按网络可达性排查。', evidence: [], status: 'merged' }),
      JSON.stringify({ id: 'm-en', ts: nowIso, scope: 'project', kind: 'rule', claim: 'A tool call failed during a DSH session; check the tool result before assuming the edit landed.', evidence: [], status: 'merged' }),
    ].join('\n') + '\n')

    const view = buildAssetView('project', project, { home, env, locale: 'zh' })
    const short = view.assets.find((a) => a.id === 'm-short')
    assert.equal(short.title, '会议纪要末尾必须列出负责人和截止日期')
    assert.equal(short.summary, '', 'a summary equal to the title must not be rendered twice')
    assert.equal(short.body, '会议纪要末尾必须列出负责人和截止日期。', 'the stored body keeps its punctuation')

    const long = view.assets.find((a) => a.id === 'm-long')
    assert.ok(long.title.endsWith('WEB_PROVIDER_ERROR…'), `the identifier was cut in half: ${long.title}`)
    assert.ok(!long.title.endsWith('ERR…'), long.title)
    assert.ok(long.body.includes('WEB_PROVIDER_ERROR'), 'the body must stay intact')

    const en = view.assets.find((a) => a.id === 'm-en')
    assert.equal(en.title, 'A tool call failed during a DSH session')
    assert.ok(en.summary.startsWith('A tool call failed during a DSH session;'), en.summary)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('renderAssetsHtml escapes script-breaking characters, stays CSP-locked, and emits valid JS', () => {
  const view = exampleAssetView('zh')
  view.assets[0].title = '</script><img src=x onerror=alert(1)> & "test"'
  const html = renderAssetsHtml(view)
  assert.ok(html.includes("default-src 'none'"))
  assert.ok(!html.includes('</script><img src=x'))
  assert.ok(html.includes('\\u003c/script\\u003e\\u003cimg src=x'))
  // Manual modal applicability drawer exists and defaults to collapsed (no `open` attr)
  assert.ok(html.includes('<details id="m-bounds-wrap" class="optional-drawer">'))
  assert.ok(html.includes('id="m-when"'))
  assert.ok(html.includes('id="m-not-when"'))
  assert.ok(html.includes('id="m-tags"'))
  assert.ok(html.includes('id="m-valid-until"'))
  assert.ok(html.includes('id="m-hint"'))
  assert.ok(html.includes('id="modal-export"'))
  assert.ok(html.includes('id="x-confirm"'))

  const dataMatch = /<script type="application\/json" id="nebis-data">([\s\S]*?)<\/script>/.exec(html)
  assert.ok(dataMatch, 'missing nebis-data script block')
  const parsed = JSON.parse(dataMatch[1])
  assert.equal(parsed.initialMode, 'example')
  assert.equal(parsed.example.assets[0].title, '</script><img src=x onerror=alert(1)> & "test"')

  const jsMatch = /<\/script>\s*<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(html)
  assert.ok(jsMatch, 'missing inline client script block')
  assert.doesNotThrow(() => new vm.Script(jsMatch[1]))

  // Example view showcases when/notWhen/validUntil and embeds them in copyPrompt
  const zhRule = view.assets.find((a) => a.id === 'ex-no-jargon')
  assert.ok(zhRule.when && zhRule.notWhen)
  assert.ok(zhRule.copyPrompt.includes(zhRule.when))
  assert.ok(zhRule.copyPrompt.includes(zhRule.notWhen))
  const zhExpiry = view.assets.find((a) => a.id === 'ex-exit-code')
  assert.match(zhExpiry.validUntil, /^\d{4}-\d{2}-\d{2}$/)

  const enView = exampleAssetView('en')
  const enRule = enView.assets.find((a) => a.id === 'ex-no-jargon')
  assert.ok(enRule.when && enRule.notWhen)
  assert.ok(enRule.copyPrompt.includes(enRule.when))
  assert.ok(enRule.copyPrompt.includes(enRule.notWhen))
})

test('nebis ui CLI supports --json, --html, --examples, --write and rejects bad flag combos', () => {
  const { root, project, env } = makeTempEnv()
  try {
    runCli(['init', '--scope', 'project'], { cwd: project, env })

    const jsonRes = runCli(['ui', '--scope', 'project', '--json'], { cwd: project, env })
    assert.equal(jsonRes.status, 0, jsonRes.stderr)
    const parsed = JSON.parse(jsonRes.stdout)
    assert.equal(parsed.source, 'store')
    assert.equal(parsed.summary.totalAssets, 0)

    const exRes = runCli(['ui', '--examples', '--html', '--locale', 'zh'], { cwd: project, env })
    assert.equal(exRes.status, 0, exRes.stderr)
    assert.ok(exRes.stdout.includes('<!doctype html>'))
    assert.ok(exRes.stdout.includes('nebis-data'))

    const outFile = path.join(root, 'custom', 'assets.html')
    const writeRes = runCli(['ui', '--scope', 'project', '--write', '--file', outFile, '--json'], { cwd: project, env })
    assert.equal(writeRes.status, 0, writeRes.stderr)
    const written = JSON.parse(writeRes.stdout).written
    assert.equal(written.path, outFile)
    assert.ok(fs.existsSync(outFile))
    assert.ok(fs.readFileSync(outFile, 'utf8').includes('<!doctype html>'))
    // Without --file the report belongs in the store's own reports directory.
    // This branch used to call a layout() that the module split forgot to import.
    const defaultWrite = runCli(['ui', '--scope', 'project', '--write', '--json'], { cwd: project, env })
    assert.equal(defaultWrite.status, 0, defaultWrite.stderr)
    const defaultWritten = JSON.parse(defaultWrite.stdout).written
    assert.equal(fs.realpathSync(path.dirname(defaultWritten.path)), fs.realpathSync(path.join(project, '.nebis', 'reports')))
    assert.ok(fs.existsSync(defaultWritten.path))

    // Default store memory untouched
    const memBefore = fs.readFileSync(path.join(project, '.nebis', 'memory.jsonl'), 'utf8')
    assert.equal(memBefore, '')

    // Invalid flag combinations
    const bad1 = runCli(['ui', '--file', outFile], { cwd: project, env })
    assert.equal(bad1.status, 2)
    const bad2 = runCli(['ui', '--html', '--json'], { cwd: project, env })
    assert.equal(bad2.status, 2)
    const bad3 = runCli(['ui', 'extra-arg'], { cwd: project, env })
    assert.equal(bad3.status, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})


test('SPEC-14: version history, line diffs, audit entries and decay suggestions render offline with copyable commands', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const init = runCli(['init', '--scope', 'project'], { cwd: project, env })
    assert.equal(init.status, 0, init.stderr)
    const store = path.join(project, '.nebis')
    const today = new Date().toISOString().slice(0, 10)
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10)
    const nowIso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString()

    const oldMemory = { id: 'm-old-v1', scope: 'project', status: 'superseded', kind: 'rule', claim: 'Old revision rule.',
      ts: nowIso(20), evidence: [] }
    const newMemory = { id: 'm-v2', scope: 'project', status: 'merged', kind: 'rule', claim: 'New revision rule.',
      sourceIds: [`memory:m-old-v1@${memoryHash(oldMemory)}`], supersedes: 'm-old-v1', ts: nowIso(5),
      evidence: [{ session: 's-mem', step: 1, signal: 'S1' }] }
    const expiredMemory = { id: 'm-expired', scope: 'project', status: 'merged', kind: 'rule',
      claim: 'Expired rule for audit.', validUntil: yesterday, ts: nowIso(40),
      evidence: [{ session: 's-old', step: 1, signal: 'S1' }] }
    fs.writeFileSync(path.join(store, 'memory.jsonl'), [oldMemory, newMemory, expiredMemory].map((row) => JSON.stringify(row)).join('\n') + '\n')

    const oldBody = '---\nname: weekly-check\ndescription: old weekly checklist\n---\nOld step: collect notes.\\n'
    const newBody = '---\nname: weekly-check\ndescription: new weekly checklist\n---\nNew step: collect blockers.\\n'
    const oldHash = sha256(oldBody).slice(0, 12)
    const newHash = sha256(newBody).slice(0, 12)
    fs.mkdirSync(path.join(store, 'skills', 'weekly-check'), { recursive: true })
    fs.writeFileSync(path.join(store, 'skills', 'weekly-check', 'SKILL.md'), newBody)
    fs.mkdirSync(path.join(store, 'versions', 'weekly-check'), { recursive: true })
    fs.writeFileSync(path.join(store, 'versions', 'weekly-check', `${oldHash}.md`), oldBody)
    fs.mkdirSync(path.join(store, 'proposals', 'merged'), { recursive: true })
    fs.writeFileSync(path.join(store, 'proposals', 'merged', 'p-20261201-001.json'), JSON.stringify({
      id: 'p-20261201-001', scope: 'skill', action: 'amend', target: 'weekly-check', status: 'merged',
      baseHash: '000000000000', afterHash: oldHash, patch: { after: oldBody }, ts: nowIso(20), appliedAt: nowIso(20),
      beforeAfter: { before: 'Old before sample', after: 'Old after sample' },
      evidence: [{ session: 's-old', step: 1, signal: 'S1' }],
    }))
    fs.writeFileSync(path.join(store, 'proposals', 'merged', 'p-20261224-001.json'), JSON.stringify({
      id: 'p-20261224-001', scope: 'skill', action: 'amend', target: 'weekly-check', status: 'merged',
      baseHash: oldHash, afterHash: newHash, patch: { after: newBody }, ts: nowIso(2), appliedAt: nowIso(2),
      replay: { runId: 'r-20261224-001', passed: true },
      evidence: [{ session: 's-new', step: 1, signal: 'S1' }, { session: 's-new-2', step: 2, signal: 'S2' }],
    }))
    fs.writeFileSync(path.join(store, 'proposals', 'merged', 'p-20261201-002.json'), JSON.stringify({
      id: 'p-20261201-002', scope: 'memory', action: 'add', target: 'memory.jsonl', memoryId: 'm-expired',
      status: 'merged', ts: nowIso(10), appliedAt: nowIso(10), claim: 'Expired rule for audit.',
      evidence: [{ session: 's-old', step: 1, signal: 'S1' }],
    }))

    const view = buildAssetView('project', project, { home, env, locale: 'zh' })
    const skill = view.assets.find((asset) => asset.id === 'skill:weekly-check')
    assert.ok(skill && Array.isArray(skill.versions))
    assert.equal(skill.versions.length, 2)
    const [oldVersion, currentVersion] = skill.versions
    assert.equal(oldVersion.current, false)
    assert.equal(oldVersion.hash, oldHash)
    assert.equal(oldVersion.tier, 'T2')
    assert.equal(oldVersion.beforeAfter.before, 'Old before sample')
    assert.equal(oldVersion.diffFromPrevious, null)
    assert.equal(currentVersion.current, true)
    assert.equal(currentVersion.hash, newHash)
    assert.equal(currentVersion.tier, 'T3')
    assert.equal(currentVersion.replay.runId, 'r-20261224-001')
    assert.equal(currentVersion.evidenceCount, 2)
    assert.ok(currentVersion.diffFromPrevious.added > 0 && currentVersion.diffFromPrevious.removed > 0)
    assert.ok(currentVersion.diffFromPrevious.lines.some((line) => line.type === 'add'))
    assert.ok(currentVersion.diffFromPrevious.lines.some((line) => line.type === 'del'))

    const memory = view.assets.find((asset) => asset.id === 'm-v2')
    assert.ok(memory && Array.isArray(memory.versions))
    assert.equal(memory.versions.length, 2)
    assert.equal(memory.versions[0].text, 'Old revision rule.')
    assert.equal(memory.versions[1].current, true)
    assert.equal(memory.versions[1].text, 'New revision rule.')
    assert.ok(memory.versions[1].diffFromPrevious.added > 0)
    assert.ok(memory.versions[1].diffFromPrevious.removed > 0)

    assert.ok(Array.isArray(view.auditEntries))
    assert.ok(view.auditEntries.some((row) => row.id === 'p-20261201-002' && row.stale && row.lifecycle === 'expired'),
      JSON.stringify({ auditEntries: view.auditEntries, warnings: view.warnings }))
    assert.ok(Array.isArray(view.decaySuggestions))
    const expired = view.decaySuggestions.find((item) => item.knowledgeId.startsWith('memory:m-expired@'))
    assert.ok(expired, `decode suggestions=${JSON.stringify(view.decaySuggestions)}`)
    assert.equal(expired.recommendedAction, 'archive')
    assert.ok(expired.reasonCodes.includes('expired'))
    assert.match(expired.nextCommand, /^nebis knowledge govern /)
    assert.ok(view.governanceHistory && Array.isArray(view.governanceHistory.memory) && Array.isArray(view.governanceHistory.policies))

    const html = renderAssetsHtml(view)
    assert.ok(!html.includes('/bridge.js'), 'offline page must not mount the local bridge')
    const dataMatch = /<script type="application\/json" id="nebis-data">([\s\S]*?)<\/script>/.exec(html)
    assert.ok(dataMatch)
    const bundle = JSON.parse(dataMatch[1])
    assert.equal(bundle.real.decaySuggestions[0].nextCommand, expired.nextCommand)
    assert.equal(bundle.real.assets.find((a) => a.id === 'skill:weekly-check').versions.length, 2)
    assert.equal(bundle.real.auditEntries.length, view.auditEntries.length)
    const jsMatch = /<\/script>\s*<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(html)
    assert.ok(jsMatch)
    assert.doesNotThrow(() => new vm.Script(jsMatch[1]))
    assert.ok(jsMatch[1].includes('renderVersionPanel'))
    assert.ok(jsMatch[1].includes('renderAuditCell'))
    assert.ok(jsMatch[1].includes('governPreview'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-14: version history skips symlinked skill snapshots', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const init = runCli(['init', '--scope', 'project'], { cwd: project, env })
    assert.equal(init.status, 0, init.stderr)
    const store = path.join(project, '.nebis')
    const now = new Date().toISOString()

    const currentBody = (name) => `---\nname: ${name}\ndescription: current\n---\nCurrent body.\n`
    const oldBody = (name) => `---\nname: ${name}\ndescription: old\n---\nOUTSIDE SECRET\n`
    const addSkill = (name) => {
      fs.mkdirSync(path.join(store, 'skills', name), { recursive: true })
      fs.writeFileSync(path.join(store, 'skills', name, 'SKILL.md'), currentBody(name))
    }

    // A regular file reached through a symlinked name in versions/ is also not
    // a local snapshot. Both a file link and a directory link must be skipped.
    addSkill('linked-file')
    const fileBody = oldBody('linked-file')
    const fileHash = sha256(fileBody).slice(0, 12)
    fs.writeFileSync(path.join(root, 'outside.md'), fileBody)
    fs.mkdirSync(path.join(store, 'versions', 'linked-file'), { recursive: true })
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(store, 'versions', 'linked-file', `${fileHash}.md`))

    addSkill('linked-dir')
    const dirBody = oldBody('linked-dir')
    const dirHash = sha256(dirBody).slice(0, 12)
    fs.mkdirSync(path.join(root, 'outside-versions'), { recursive: true })
    fs.writeFileSync(path.join(root, 'outside-versions', `${dirHash}.md`), dirBody)
    fs.mkdirSync(path.join(store, 'versions'), { recursive: true })
    fs.symlinkSync(path.join(root, 'outside-versions'), path.join(store, 'versions', 'linked-dir'), 'dir')

    const view = buildAssetView('project', project, { home, env, locale: 'zh', now: Date.parse(now) })
    for (const name of ['linked-file', 'linked-dir']) {
      const asset = view.assets.find((item) => item.id === `skill:${name}`)
      assert.ok(asset, `missing ${name} asset`)
      assert.equal(asset.versions.length, 1, `${name} must only expose its real current version`)
      assert.equal(asset.versions[0].current, true)
      assert.ok(!JSON.stringify(asset.versions).includes('OUTSIDE SECRET'), `${name} leaked external content`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('SPEC-14: governance preview renders the previous policy impact', () => {
  const T = { beforeLabel: '之前', afterLabel: '之后', governReason: '原因' }
  const previousId = `memory:m-policy@${'a'.repeat(12)}`
  const lines = governPreviewLines({
    previous: [{
      id: previousId,
      action: 'demote',
      reason: 'stale rule',
      at: '2026-12-20T00:00:00.000Z',
      reasonCodes: ['unused-stale'],
    }],
    reviewToken: 'f'.repeat(64),
  }, { id: previousId, action: 'resume', reason: 'reviewed' }, T, 'zh')
  assert.ok(lines.some((line) => line.includes('当前策略：') && line.includes('demote') &&
    line.includes('stale rule') && line.includes('unused-stale')), JSON.stringify(lines))
  assert.ok(lines.some((line) => line.includes('操作：resume') && line.includes(previousId)))

  const firstPause = governPreviewLines({
    previous: [null],
    reviewToken: 'e'.repeat(64),
  }, { id: `memory:m-new@${'b'.repeat(12)}`, action: 'pause', reason: 'decay: unused-stale' }, T, 'zh')
  assert.ok(firstPause.some((line) => line.includes('当前策略：无（写入后生效）')), JSON.stringify(firstPause))

  const english = governPreviewLines({ previous: [null] }, { action: 'pause' }, T, 'en')
  assert.ok(english.some((line) => line.includes('Previous policy: none')), JSON.stringify(english))
})

test('SPEC-28: asset view projections expose runMissing/wouldRefuse/evidenceStatus and superseded state consistently', () => {
  const { root, home, project, env } = makeTempEnv()
  try {
    const init = runCli(['init', '--scope', 'project'], { cwd: project, env })
    assert.equal(init.status, 0, init.stderr)
    const store = path.join(project, '.nebis')
    fs.mkdirSync(path.join(store, 'skills', 'pending-skill'), { recursive: true })
    fs.writeFileSync(
      path.join(store, 'skills', 'pending-skill', 'SKILL.md'),
      '---\nname: pending-skill\ndescription: pending projected skill\n---\nbody\n',
    )
    const nowIso = new Date().toISOString()
    fs.mkdirSync(path.join(store, 'proposals', 'pending'), { recursive: true })
    fs.writeFileSync(
      path.join(store, 'proposals', 'pending', 'p-20261230-901.json'),
      JSON.stringify({
        id: 'p-20261230-901',
        ts: nowIso,
        scope: 'skill',
        status: 'pending',
        action: 'add',
        target: 'pending-skill',
        claim: 'adopt pending projected skill',
        confidence: 'high',
        risk: 'high',
        evidence: [{ session: 'missing-session', step: 1, signal: 'S1' }],
        patch: { before: null, after: '---\nname: pending-skill\ndescription: pending projected skill\n---\nbody\n' },
        verification: 'before-after',
        beforeAfter: { before: 'old', after: 'new' },
        replay: { runId: 'rt-20261230-999', verdict: 'improved', runMissing: true },
      }),
    )
    fs.mkdirSync(path.join(store, 'skills', 'merged-skill'), { recursive: true })
    fs.writeFileSync(
      path.join(store, 'skills', 'merged-skill', 'SKILL.md'),
      '---\nname: merged-skill\ndescription: merged projected skill\n---\nnew live body\n',
    )
    fs.mkdirSync(path.join(store, 'proposals', 'merged'), { recursive: true })
    fs.writeFileSync(
      path.join(store, 'proposals', 'merged', 'p-20261230-902.json'),
      JSON.stringify({
        id: 'p-20261230-902',
        ts: nowIso,
        scope: 'skill',
        status: 'merged',
        action: 'add',
        target: 'merged-skill',
        claim: 'merged projected skill',
        evidence: [],
        patch: { before: null, after: '---\nname: merged-skill\ndescription: merged projected skill\n---\nold body\n' },
        afterHash: '000000000000',
        appliedAt: nowIso,
      }),
    )

    const view = buildAssetView('project', project, { home, env, locale: 'en', now: Date.parse(nowIso) })
    const pending = view.pending.find((item) => item.id === 'p-20261230-901')
    assert.ok(pending, JSON.stringify(view.pending.map((item) => item.id)))
    assert.equal(pending.runMissing, true)
    assert.equal(pending.wouldRefuse, true)
    assert.equal(typeof pending.evidenceStatus, 'string')
    assert.equal(pending.verificationStatus?.verificationLevel, 'unverified')
    assert.equal(pending.knowledgeState?.evidenceStatus, pending.evidenceStatus)
    const merged = view.assets.find((item) => item.id === 'skill:merged-skill')
    assert.ok(merged)
    assert.equal(merged.superseded, true)
    assert.equal(typeof merged.evidenceStatus, 'string')
    assert.equal(merged.knowledgeState?.evidenceStatus, merged.evidenceStatus)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
