/**
 * P0-09: P0 documentation sync guards.
 *
 * Covers:
 *   - README.md / README.zh-CN.md required P0 sections, positioning and links;
 *   - commands named in external docs exist in the current CLI source;
 *   - prohibited overclaims (skill safety, proven runtime conformance, general
 *     prompt-injection detection) are not asserted without negation;
 *   - known-limitations, product-validation, version matrix, READMEs, docs
 *     index and plan agree on support levels, evidence boundaries and state.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { PILOT_HOSTS, SUPPORT_LEVELS, VERIFICATION } from '../src/adapters.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const readText = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(repoRoot, rel))

const KNOWN_LIMITATIONS = 'docs/product/known-limitations.zh-CN.md'
const PRODUCT_VALIDATION = 'docs/testing/product-validation.zh-CN.md'
const VERSION_MATRIX = 'docs/testing/version-compatibility.zh-CN.md'
const PLAN = 'docs/plan-2026-12-26-product-capability-remediation.zh-CN.md'

const P0_DOCS = [
  'docs/guides/first-value.zh-CN.md',
  'docs/guides/recovery.zh-CN.md',
  'docs/guides/backup-restore.zh-CN.md',
  'docs/archive/spec-18-recall-result-contract.zh-CN.md',
  PRODUCT_VALIDATION,
  VERSION_MATRIX,
  KNOWN_LIMITATIONS,
  PLAN,
]

const README_REQUIRED_DOCS = [
  'docs/guides/first-value.zh-CN.md',
  'docs/guides/recovery.zh-CN.md',
  'docs/guides/backup-restore.zh-CN.md',
  'docs/archive/spec-18-recall-result-contract.zh-CN.md',
  PRODUCT_VALIDATION,
  VERSION_MATRIX,
  KNOWN_LIMITATIONS,
  'docs/README.md',
]

const DOCS_INDEX_REQUIRED = [
  'guides/first-value.zh-CN.md',
  'guides/recovery.zh-CN.md',
  'guides/backup-restore.zh-CN.md',
  'testing/product-validation.zh-CN.md',
  'testing/version-compatibility.zh-CN.md',
  'spec-18-recall-result-contract.zh-CN.md',
  'product/known-limitations.zh-CN.md',
  'plan-2026-12-26-product-capability-remediation.zh-CN.md',
]

const EXTERNAL_DOCS = [
  'README.md',
  'README.zh-CN.md',
  'docs/README.md',
  ...P0_DOCS,
  'docs/platform-integration.zh-CN.md',
  'docs/team-git-repo.zh-CN.md',
  'docs/workbuddy-quickstart.zh-CN.md',
  'docs/pilot-feedback-template.zh-CN.md',
  'packages/cli/README.md',
  'packages/cli/README.zh-CN.md',
  'packages/nebis/README.md',
  'packages/nebis/README.zh-CN.md',
  'packages/skill/skills/nebis/SKILL.md',
]

// Prose words that can follow `nebis` in a sentence rather than as a command.
const PROSE_WORDS = new Set(['review', 'entries', 'entry', 'could', 'looks', 'marker', 'put', 'writes', 'into', 'records', 'icon', 'gates'])

function cliSurface() {
  const source = readText('packages/cli/src/cli.mjs')
  const body = /switch \(command\) \{([\s\S]*?)\n  \}/.exec(source)?.[1] ?? ''
  const commands = new Set([...body.matchAll(/case '([a-z][a-z-]*)'/g)].map((match) => match[1]))
  assert.ok(commands.size >= 30, `parsed only ${commands.size} CLI commands`)

  const groupStart = source.indexOf('const COMMAND_GROUPS = {')
  const groupEnd = source.indexOf('\n}\n', groupStart)
  assert.ok(groupStart >= 0 && groupEnd > groupStart, 'COMMAND_GROUPS block is present')
  const groupBlock = source.slice(groupStart, groupEnd)
  const groupCommands = {}
  for (const group of ['asset', 'remote', 'ops']) {
    const match = new RegExp(`\\b${group}:\\s*\\{[\\s\\S]*?commands:\\s*\\[([^\\]]+)\\]`).exec(groupBlock)
    assert.ok(match, `COMMAND_GROUPS.${group} is parseable`)
    groupCommands[group] = new Set([...match[1].matchAll(/'([a-z][a-z-]*)'/g)].map((m) => m[1]))
  }
  return { commands, groupCommands }
}

function localLinks(file) {
  const text = readText(file)
  const links = []
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1].trim()
    if (/^(?:https?:|mailto:|#)/.test(raw)) continue
    links.push(raw.split('#')[0])
  }
  return links.filter(Boolean)
}

test('P0-09: README EN/ZH carry positioning, required sections and P0 documentation links', () => {
  const en = readText('README.md')
  const zh = readText('README.zh-CN.md')

  const enSections = [
    '## Problem, audience and value',
    '## Quick start',
    '## Install',
    '## Doctor states',
    '## Host support levels',
    '### Capability tiers',
    '## Version compatibility',
    '## Known limitations',
    '## Verifying on a real host',
  ]
  const zhSections = [
    '## 问题定位、适合谁与价值',
    '## 快速上手',
    '## 安装',
    '## Doctor 状态',
    '## 宿主支持等级',
    '### 能力层级',
    '## 版本兼容矩阵',
    '## 已知局限',
    '## 在真实宿主上验证',
  ]
  for (const heading of enSections) assert.ok(en.includes(heading), `README.md is missing section ${heading}`)
  for (const heading of zhSections) assert.ok(zh.includes(heading), `README.zh-CN.md is missing section ${heading}`)

  for (const needle of [
    '**The problem.**',
    '**Who it is for.**',
    '**The value.**',
    'Node.js 20+',
    'npx @nebis/nebis',
    'nebis init',
    'nebis setup',
    'diagnosis',
    'diagnostics[]',
    'nextCommand',
    'expectedExitCode',
    'guide',
    'Official commitment',
    'Verified auxiliary',
    'Preview (config only)',
    'Unverified',
    'heuristic',
    'runtimeConformance',
    'unobserved',
    'prompt-injection detection',
  ]) {
    assert.ok(en.includes(needle), `README.md is missing required P0 wording: ${needle}`)
  }
  for (const needle of [
    '**问题定位。**',
    '**适合谁。**',
    '**价值。**',
    'Node.js 20+',
    'npx @nebis/nebis',
    'nebis init',
    'nebis setup',
    'diagnosis',
    'diagnostics[]',
    'nextCommand',
    'expectedExitCode',
    'guide',
    '正式承诺',
    '已验证辅助',
    '预览（仅配置生成）',
    '未验证',
    'heuristic',
    'runtimeConformance',
    'unobserved',
    'prompt-injection 检测',
  ]) {
    assert.ok(zh.includes(needle), `README.zh-CN.md is missing required P0 wording: ${needle}`)
  }

  for (const doc of README_REQUIRED_DOCS) {
    assert.ok(en.includes(doc), `README.md does not link ${doc}`)
    assert.ok(zh.includes(doc), `README.zh-CN.md does not link ${doc}`)
    assert.ok(exists(doc), `linked P0 doc exists: ${doc}`)
  }
  for (const doc of P0_DOCS) {
    assert.ok(readText('docs/README.md').includes(path.basename(doc)) ||
      readText('docs/README.md').includes(doc.replace(/^docs\//, './')), `docs/README.md indexes ${doc}`)
  }
  for (const fragment of DOCS_INDEX_REQUIRED) {
    assert.ok(readText('docs/README.md').includes(fragment), `docs/README.md is missing ${fragment}`)
  }
})

test('P0-09: every command named in external docs exists in the current CLI', () => {
  const { commands, groupCommands } = cliSurface()
  const problems = []

  for (const file of EXTERNAL_DOCS) {
    assert.ok(exists(file), `external doc exists: ${file}`)
    const text = readText(file)
    for (const match of text.matchAll(/\bnebis ([a-z][a-z-]*)/g)) {
      const word = match[1]
      if (word.length <= 3 || PROSE_WORDS.has(word) || commands.has(word)) continue
      problems.push(`${file}: nebis ${word}`)
    }
    for (const match of text.matchAll(/\bnebis (asset|remote|ops) ([a-z][a-z-]*)/g)) {
      const [, group, sub] = match
      if (!groupCommands[group]?.has(sub)) problems.push(`${file}: nebis ${group} ${sub}`)
    }
  }
  assert.deepEqual([...new Set(problems)], [], `external docs name commands missing from the CLI:\n${[...new Set(problems)].join('\n')}`)
})

test('P0-09: external docs do not assert prohibited skill-safety or runtime-compliance claims', () => {
  const risky = [
    { label: 'skill safety', re: /技能(?:本身|内容)?安全|skills?\s+(?:are|is)\s+safe|proven\s+safe|proof\s+of\s+safety|安全证明|安全评分/gi },
    { label: 'runtime conformance', re: /运行时合规|运行时权限符合性|runtime\s+(?:permission\s+)?(?:conformance|compliance)/gi },
    { label: 'prompt-injection detection', re: /prompt[- ]injection\s*(?:已?检测|detected|detection)|通用\s*prompt[- ]injection\s*检测/gi },
  ]
  const negation = /(?:不|未|非|无|禁止|不得|不能|并非|没有|勿|免于|不等于|不再|not\b|no\b|never\b|without\b|doesn'?t|don'?t|isn'?t|cannot|can'?t|rather\s+than|instead\s+of|forbidden|unobserved|未观测)/i

  const failures = []
  for (const file of EXTERNAL_DOCS) {
    const text = readText(file)
    for (const { label, re } of risky) {
      re.lastIndex = 0
      for (const match of text.matchAll(re)) {
        const start = Math.max(0, match.index - 90)
        const end = Math.min(text.length, match.index + match[0].length + 90)
        const context = text.slice(start, end)
        if (negation.test(context)) continue
        failures.push(`${file}: "${match[0]}" (${label})`)
      }
    }
  }
  assert.deepEqual(failures, [], `docs contain prohibited overclaims without a negation:\n${failures.join('\n')}`)

  // The consolidated limitations list must keep the explicit non-claims and the
  // 已核验/未验证/启发式发现/未观测 vocabulary.
  const known = readText(KNOWN_LIMITATIONS)
  for (const needle of ['未验证', '启发式', '未观测', 'heuristic', 'unobserved', '不宣称技能安全', '运行时合规已证明', 'prompt-injection 已检测']) {
    assert.ok(known.includes(needle), `known-limitations is missing calibration phrase: ${needle}`)
  }
})

test('P0-09: known-limitations, product-validation, version matrix, READMEs and plan agree', () => {
  const known = readText(KNOWN_LIMITATIONS)
  const validation = readText(PRODUCT_VALIDATION)
  const matrix = readText(VERSION_MATRIX)
  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  const plan = readText(PLAN)
  const docsIndex = readText('docs/README.md')

  const texts = {
    'known-limitations': known,
    'product-validation': validation,
    'version-compatibility': matrix,
    'README.md': readmeEn,
    'README.zh-CN.md': readmeZh,
  }

  // Four support levels and Cursor preview must be consistent everywhere.
  for (const [name, text] of Object.entries(texts)) {
    assert.match(text, /Cursor/, `${name} names Cursor`)
    assert.match(text, /预览（仅配置生成）|Preview \(config only\)|preview \(config only\)/, `${name} marks Cursor as preview`)
    assert.doesNotMatch(text, /\|\s*Cursor\s*\|\s*\*{0,2}T0\*{0,2}\s*\|/, `${name} must not present Cursor as T0`)
    assert.match(text, /未验证|Unverified/, `${name} keeps the unverified level visible`)
    assert.ok(text.includes('>=20'), `${name} states Node >=20`)
    assert.match(text, /Windows/, `${name} records the Windows verification boundary`)
  }
  for (const [name, text] of [['known-limitations', known], ['product-validation', validation], ['version-compatibility', matrix]]) {
    for (const level of Object.keys(SUPPORT_LEVELS)) {
      assert.ok(text.includes(level), `${name} names support level ${level}`)
    }
  }
  for (const [name, text] of [['known-limitations', known], ['product-validation', validation], ['version-compatibility', matrix], ['README.zh-CN.md', readmeZh]]) {
    assert.ok(text.includes(SUPPORT_LEVELS.committed.labelZh), `${name} includes 正式承诺`)
    assert.ok(text.includes(SUPPORT_LEVELS['verified-auxiliary'].labelZh), `${name} includes 已验证辅助`)
    assert.ok(text.includes(SUPPORT_LEVELS.preview.labelZh), `${name} includes 预览（仅配置生成）`)
    assert.ok(text.includes(SUPPORT_LEVELS.unverified.labelZh), `${name} includes 未验证`)
  }
  for (const [name, text] of [['known-limitations', known], ['version-compatibility', matrix], ['README.md', readmeEn]]) {
    for (const level of ['committed', 'verified-auxiliary', 'preview', 'unverified']) {
      assert.ok(text.includes(SUPPORT_LEVELS[level].label), `${name} includes ${SUPPORT_LEVELS[level].label}`)
    }
  }

  // Committed pilots and auxiliary hosts match adapter metadata; auxiliary
  // evidence is explicitly historical and not re-run in P0-06/P0-07.
  for (const id of PILOT_HOSTS) {
    const row = VERIFICATION[id]
    for (const [name, text] of Object.entries(texts)) {
      assert.ok(text.includes(row.testedVersion), `${name} names committed version ${row.testedVersion} for ${id}`)
      assert.ok(text.includes(row.testedAt), `${name} names committed date ${row.testedAt} for ${id}`)
    }
  }
  for (const id of ['zcode', 'deepseek-harness', 'workbuddy']) {
    assert.equal(VERIFICATION[id].supportLevel, 'verified-auxiliary')
    for (const [name, text] of [['known-limitations', known], ['product-validation', validation], ['version-compatibility', matrix]]) {
      assert.ok(text.includes(VERIFICATION[id].testedVersion), `${name} names historical version for ${id}`)
      assert.match(text, /历史/, `${name} marks ${id} as historical evidence`)
      assert.match(text, /未复跑/, `${name} says ${id} was not re-run`)
      assert.match(text, new RegExp(`${id === 'deepseek-harness' ? 'DeepSeek Harness' : id === 'zcode' ? 'ZCode' : 'WorkBuddy'}[^\\n]*已验证辅助|已验证辅助[^\\n]*${id === 'deepseek-harness' ? 'DeepSeek Harness' : id === 'zcode' ? 'ZCode' : 'WorkBuddy'}`), `${name} keeps ${id} as verified auxiliary`)
    }
  }

  // Fixture tests are not real host E2E; static findings and runtime are distinct.
  assert.match(known, /夹具测试不是真实宿主 E2E/)
  assert.match(validation, /夹具测试/)
  assert.match(validation, /不是\*\*真实宿主|不是真实宿主|不得称其为“真实宿主 E2E”/)
  assert.match(readmeEn, /are \*\*not\*\* real host E2E evidence/)
  assert.match(readmeZh, /\*\*不是\*\*真实宿主 E2E 证据/)
  assert.match(matrix, /夹具测试[^\n]*不构成真实宿主 E2E/)
  for (const [name, text] of Object.entries(texts)) {
    assert.match(text, /heuristic|启发式/, `${name} distinguishes heuristic findings`)
    assert.match(text, /未观测|unobserved/, `${name} keeps runtime conformance unobserved`)
  }
  assert.match(known, /runtimeConformance/)
  assert.match(known, /Prompt-injection|prompt-injection/)
  assert.match(known, /备份范围有限/)
  assert.match(known, /恢复不是清理工具/)
  assert.match(known, /反馈不会静默改变排序/)
  assert.match(known, /真实新用户 15 分钟人工试用与反馈尚未执行/)
  assert.match(known, /NEBIS_TEST_DOCKER=1/)
  assert.match(known, /未在真实 Windows 环境运行验证/)

  // Docs index and plan state.
  for (const doc of P0_DOCS) {
    assert.ok(docsIndex.includes(path.basename(doc)) || docsIndex.includes(doc.replace(/^docs\//, './')), `docs/README.md links ${doc}`)
  }
  assert.match(plan, /P0-01[^\n]*P0-09 均已完成/)
  assert.match(plan, /P0 任务全部完成/)
  assert.match(plan, /\| P0-09 P0 文档同步 \| 已完成（2026-12-27） \|/)
  assert.match(plan, /P0-09 完成/)
  assert.ok(plan.includes('docs-sync.mjs'))
})

test('P0-09: local markdown links in the synchronized P0 documentation resolve', () => {
  const files = [
    'README.md',
    'README.zh-CN.md',
    'docs/README.md',
    KNOWN_LIMITATIONS,
    PRODUCT_VALIDATION,
    VERSION_MATRIX,
    'docs/guides/first-value.zh-CN.md',
    'docs/guides/recovery.zh-CN.md',
    'docs/guides/backup-restore.zh-CN.md',
    'docs/archive/spec-18-recall-result-contract.zh-CN.md',
    PLAN,
  ]
  const broken = []
  for (const file of files) {
    const dir = path.dirname(path.join(repoRoot, file))
    for (const link of localLinks(file)) {
      const target = path.resolve(dir, link)
      if (!fs.existsSync(target)) broken.push(`${file} -> ${link}`)
    }
  }
  assert.deepEqual(broken, [], `broken local doc links:\n${broken.join('\n')}`)
})
