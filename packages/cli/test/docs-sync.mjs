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

import { PILOT_HOSTS, SUPPORT_LEVELS, VERIFICATION } from '../dist/adapters.js'

const repoRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const readText = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(repoRoot, rel))

const KNOWN_LIMITATIONS = 'docs/product/known-limitations.zh-CN.md'
const PRODUCT_VALIDATION = 'docs/testing/product-validation.zh-CN.md'
const VERSION_MATRIX = 'docs/testing/version-compatibility.zh-CN.md'
const PLAN = 'docs/plan-2026-12-26-product-capability-remediation.zh-CN.md'
const SCENARIO_DOC = 'docs/product/problem-scenarios.zh-CN.md'
const REPLAY_PROMOTION = 'docs/guides/replay-and-promotion.zh-CN.md'
const RECALL_QUALITY = 'docs/testing/recall-quality.zh-CN.md'
const CROSS_AGENT_REUSE = 'docs/testing/cross-agent-reuse-validation.zh-CN.md'
const TEAM_MULTI_GOVERNANCE = 'docs/team-multi-team-governance.zh-CN.md'
const SCENARIO_VALIDATION = 'docs/product/scenario-validation.md'
const RUNTIME_CONFORMANCE = 'docs/testing/runtime-conformance.md'
const TEAM_ONBOARDING = 'docs/guides/team-onboarding.md'
const TROUBLESHOOTING = 'docs/operations/troubleshooting.md'
const NEW_DOCS = [SCENARIO_VALIDATION, RUNTIME_CONFORMANCE, TEAM_ONBOARDING, TROUBLESHOOTING]

const P0_DOCS = [
  'docs/guides/first-value.zh-CN.md',
  'docs/guides/recovery.zh-CN.md',
  'docs/guides/backup-restore.zh-CN.md',
  'docs/archive/spec-18-recall-result-contract.zh-CN.md',
  RECALL_QUALITY,
  PRODUCT_VALIDATION,
  CROSS_AGENT_REUSE,
  TEAM_MULTI_GOVERNANCE,
  VERSION_MATRIX,
  KNOWN_LIMITATIONS,
  PLAN,
]

const README_REQUIRED_DOCS = [
  'docs/guides/first-value.zh-CN.md',
  'docs/guides/recovery.zh-CN.md',
  'docs/guides/backup-restore.zh-CN.md',
  'docs/archive/spec-18-recall-result-contract.zh-CN.md',
  RECALL_QUALITY,
  PRODUCT_VALIDATION,
  CROSS_AGENT_REUSE,
  TEAM_MULTI_GOVERNANCE,
  VERSION_MATRIX,
  KNOWN_LIMITATIONS,
  SCENARIO_DOC,
  REPLAY_PROMOTION,
  ...NEW_DOCS,
  'docs/README.md',
]

const DOCS_INDEX_REQUIRED = [
  'guides/first-value.zh-CN.md',
  'guides/recovery.zh-CN.md',
  'guides/backup-restore.zh-CN.md',
  'testing/product-validation.zh-CN.md',
  'testing/cross-agent-reuse-validation.zh-CN.md',
  'testing/version-compatibility.zh-CN.md',
  'testing/recall-quality.zh-CN.md',
  'spec-18-recall-result-contract.zh-CN.md',
  'product/known-limitations.zh-CN.md',
  'product/problem-scenarios.zh-CN.md',
  'guides/replay-and-promotion.zh-CN.md',
  'team-multi-team-governance.zh-CN.md',
  'plan-2026-12-26-product-capability-remediation.zh-CN.md',
  'product/scenario-validation.md',
  'testing/runtime-conformance.md',
  'guides/team-onboarding.md',
  'operations/troubleshooting.md',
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
  SCENARIO_DOC,
  REPLAY_PROMOTION,
  RECALL_QUALITY,
  CROSS_AGENT_REUSE,
  TEAM_MULTI_GOVERNANCE,
  ...NEW_DOCS,
  'packages/cli/README.md',
  'packages/cli/README.zh-CN.md',
  'packages/nebis/README.md',
  'packages/nebis/README.zh-CN.md',
  'packages/skill/skills/nebis/SKILL.md',
]

// Prose words that can follow `nebis` in a sentence rather than as a command.
const PROSE_WORDS = new Set(['review', 'entries', 'entry', 'could', 'looks', 'marker', 'put', 'writes', 'into', 'records', 'icon', 'gates'])

function cliSurface() {
  const source = readText('packages/cli/src/cli.ts')
  const body = /switch \(command\) \{([\s\S]*?)\n  \}/.exec(source)?.[1] ?? ''
  const commands = new Set([...body.matchAll(/case '([a-z][a-z-]*)'/g)].map((match) => match[1]))
  assert.ok(commands.size >= 30, `parsed only ${commands.size} CLI commands`)

  const groupStart = source.search(/const COMMAND_GROUPS(?:: [^=]+)? = \{/)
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
    '## Daily workflows',
    '## Adoption paths',
    '## Knowledge levels',
    '## Promotion',
    '## Retention',
    '## The audit trail',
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
    '## 日常工作流',
    '## 采用路径',
    '## 知识层级',
    '## 提升',
    '## 保留',
    '## 审计线索',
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

  // Support levels and boundaries must be consistent everywhere; Cursor is kept
  // internal in code and omitted from external host-support descriptions.
  for (const [name, text] of Object.entries(texts)) {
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

test('P1-09: problem scenarios cover individual, team and multi-agent paths with honest evidence boundaries', () => {
  const text = readText(SCENARIO_DOC)
  for (const needle of ['个人', '团队', '多 Agent', '适用', '不适用', '可复现命令', '成功判定', '限制', '证据边界', '未验证', '真实用户试用']) {
    assert.ok(text.includes(needle), `problem-scenarios is missing ${needle}`)
  }
  const sections = text.split(/^## 场景 \d+/m).slice(1)
  assert.ok(sections.length >= 4 && sections.length <= 6, `problem-scenarios has ${sections.length} scenarios`)
  for (const [index, section] of sections.entries()) {
    assert.match(section, /\*\*适用\*\*/, `scenario ${index + 1} has 适用`)
    assert.match(section, /\*\*不适用\*\*/, `scenario ${index + 1} has 不适用`)
    assert.match(section, /\*\*可复现命令\*\*/, `scenario ${index + 1} has reproducible commands`)
    assert.match(section, /```/, `scenario ${index + 1} has a command block`)
    assert.match(section, /\*\*成功判定\*\*/, `scenario ${index + 1} has success criteria`)
    assert.match(section, /\*\*限制\*\*/, `scenario ${index + 1} has limitations`)
    assert.match(section, /\*\*证据边界\*\*/, `scenario ${index + 1} has an evidence boundary`)
  }
  assert.match(text, /真实用户[^\n]*(?:尚未收集|未收集|未执行|未验证)|(?:尚未收集|未收集|未执行|未验证)[^\n]*真实用户/)
})

test('P1-03: recall quality record contains before/after data, gates and evidence boundaries', () => {
  const text = readText(RECALL_QUALITY)
  for (const needle of [
    '改动前',
    '改动后',
    'Recall@3',
    'Precision',
    'Distractor Suppression',
    'eval:gate',
    'notWhen',
    '证据边界',
    '不是真实用户收益',
    '真实宿主 E2E',
  ]) {
    assert.ok(text.includes(needle), `recall-quality record is missing ${needle}`)
  }
  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  assert.ok(readmeEn.includes(RECALL_QUALITY), 'README.md links the recall quality record')
  assert.ok(readmeZh.includes(RECALL_QUALITY), 'README.zh-CN.md links the recall quality record')
})

test('P1-05: replay/promotion guide separates L1–L3 from T0–T3 and marks mock as non-L3', () => {
  const text = readText(REPLAY_PROMOTION)
  for (const needle of [
    'L1',
    'L2',
    'L3',
    'T0',
    'T1',
    'T2',
    'T3',
    'T2 ≠ L2',
    'T3 ≠ L3',
    'mock-non-causal',
    'not-claimed',
    'held-out',
    'baseline',
    'verification',
  ]) {
    assert.ok(text.includes(needle), `replay/promotion guide is missing ${needle}`)
  }
  assert.match(text, /beforeAfter[^\n]*L1|L1[^\n]*beforeAfter/)
  assert.match(text, /mock[^\n]*(?:不是|不得|not)[^\n]*L3|(?:不是|不得|not)[^\n]*L3[^\n]*mock/i)
  for (const [name, readme] of [['README.md', readText('README.md')], ['README.zh-CN.md', readText('README.zh-CN.md')]]) {
    assert.match(readme, /T2 (?:is )?not L2|T2 不是 L2|T2 ≠ L2/, `${name} states T2 is not L2`)
    assert.match(readme, /T3 (?:is )?not L3|T3 不是 L3|T3 ≠ L3/, `${name} states T3 is not L3`)
  }
})

test('P1-04/P1-06: cross-agent reuse and multi-team governance records keep real-host and approval boundaries', () => {
  const cross = readText(CROSS_AGENT_REUSE)
  for (const needle of [
    'Claude Code', '2.1.358', 'Codex CLI', '0.179.0', 'opencode', '2.6.4',
    'SAW_RECALL', 'opencode 2.x', '回环模型桩', '不回退',
  ]) {
    assert.ok(cross.includes(needle), `cross-agent reuse record is missing ${needle}`)
  }
  assert.match(cross, /真实宿主|真实 Claude Code/)
  assert.match(cross, /不证明真实模型|不是真实模型|回环模型桩/)
  assert.ok(exists('scripts/verify-cross-agent-reuse.mjs'), 'cross-agent verification script exists')

  const team = readText(TEAM_MULTI_GOVERNANCE)
  for (const needle of [
    '多团队', 'extends', '--scope team', 'approvedBy', '不是已认证身份', 'Git',
    '27 步', 'verify-team-governance.mjs', '真实试点反馈未收集',
  ]) {
    assert.ok(team.includes(needle), `multi-team governance record is missing ${needle}`)
  }
  assert.match(team, /没有内置 RBAC|不提供账号体系|不是内置 RBAC/)
  assert.ok(exists('scripts/verify-team-governance.mjs'), 'team governance rehearsal script exists')
  assert.ok(exists('packages/cli/test/multi-team-governance.mjs'), 'team governance test exists')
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
    RECALL_QUALITY,
    CROSS_AGENT_REUSE,
    TEAM_MULTI_GOVERNANCE,
    PLAN,
    SCENARIO_DOC,
    REPLAY_PROMOTION,
    ...NEW_DOCS,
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

test('SPEC-52: six-layer docs index lists all four new docs and SPEC-44..SPEC-52', () => {
  const docsIndex = readText('docs/README.md')
  for (const heading of [
    '## 01 产品介绍',
    '## 02 快速开始',
    '## 03 使用手册',
    '## 04 安全机制',
    '## 05 团队部署',
    '## 06 验证与运维',
  ]) {
    assert.ok(docsIndex.includes(heading), `docs/README.md is missing layer heading ${heading}`)
  }
  assert.ok(docsIndex.includes('维护者与审计参考'), 'docs/README.md keeps the maintainer/audit reference section')

  const readmeEn = readText('README.md')
  const readmeZh = readText('README.zh-CN.md')
  for (const doc of NEW_DOCS) {
    assert.ok(exists(doc), `new documentation exists: ${doc}`)
    const linked = doc.replace(/^docs\//, './')
    assert.ok(docsIndex.includes(linked), `docs/README.md links ${doc}`)
    assert.ok(docsIndex.includes(path.basename(doc)), `docs/README.md names ${path.basename(doc)}`)
    assert.ok(readmeEn.includes(doc), `README.md links ${doc}`)
    assert.ok(readmeZh.includes(doc), `README.zh-CN.md links ${doc}`)
  }
  for (let number = 44; number <= 52; number += 1) {
    assert.match(docsIndex, new RegExp(`spec-${number}-`), `docs/README.md lists SPEC-${number}`)
  }

  // doctor RECOVERY_GUIDE stays on docs/guides/recovery.zh-CN.md and
  // troubleshooting cross-links it without replacing doctor guide paths.
  assert.ok(readText('packages/cli/src/doctor-diagnosis.ts').includes("'docs/guides/recovery.zh-CN.md'"))
  assert.ok(readText('docs/guides/recovery.zh-CN.md').includes('operations/troubleshooting.md'))
  assert.ok(readText(TROUBLESHOOTING).includes('recovery.zh-CN.md'))

  const agents = readText('AGENTS.md')
  for (const needle of [
    'rfc-guards.mjs', 'docs-sync.mjs', 'event-protocol.ts', 'adapters-catalog.ts',
    'observability.ts', 'verify:scenarios', 'eval:task-effect',
  ]) {
    assert.ok(agents.includes(needle), `AGENTS.md records development constraint/test guidance: ${needle}`)
  }
})

test('SPEC-28: product docs close the audit-remediation semantics without overclaiming', () => {
  const en = readText('README.md')
  const zh = readText('README.zh-CN.md')
  const known = readText(KNOWN_LIMITATIONS)
  assert.ok(!en.includes('owned by SPEC-26'), 'README must describe implemented revocation features, not future ownership')
  assert.ok(!zh.includes('由 SPEC-26 负责'), 'README.zh-CN must describe implemented revocation features')
  assert.ok(/allow_bootstrap_token=true/.test(en) && /allow_bootstrap_token=true/.test(zh))
  assert.match(en, /version-reused-with-changed-content/)
  assert.match(known, /发布一致性门禁与历史异常（SPEC-27）/)
  assert.match(known, /运行中 Agent 边界/)
  assert.match(known, /v0\.6\.3/)
  assert.match(known, /tag ruleset/)
  // The old user-scope boundary is superseded by the SPEC-26 gate.
  assert.ok(!known.includes('user scope 不套用团队 Effective Policy'))
  const guide = readText(REPLAY_PROMOTION)
  const provider = readText('packages/skill/skills/nebis/references/team-provider.md')
  for (const text of [en, zh, known, guide, provider]) {
    assert.ok(!/立即撤销运行中 Agent|instant(?:ly)? revoke[^\n]*running agent/i.test(text))
    assert.ok(!/静态扫描证明安全|static scan proves?[^\n]*safe/i.test(text))
    assert.ok(!/本地(?:哈希)?链(?:能)?防整链重写|local (?:hash )?chain prevents? (?:whole|full)[- ]chain rewrite/i.test(text))
    assert.ok(!/v\*\s*只发(?:布)?同版本包|v\*[^\n]*only[^\n]*same-version packages/i.test(text))
  }
  assert.ok(!guide.includes('展示收口见后续 Spec'))
  assert.ok(!provider.includes('agent stops seeing it'))
})
