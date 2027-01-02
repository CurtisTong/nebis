#!/usr/bin/env node
/**
 * The kernel's language layer.
 *
 * What this suite defends:
 *
 *   1. **A code is an identifier; a sentence is for a person.** The code keeps
 *      one spelling in every language; the sentence beside it changes. A code
 *      that changed with the interface would break every script that reads it.
 *   2. **Every sentence has both languages.** A table with a missing translation
 *      is a page that silently falls back to English for exactly one refusal —
 *      the one a reader needs most.
 *   3. **The language asked for is the language delivered.** `--locale zh` on
 *      the command line, and in the environment, both reach the document, and
 *      the document says which language it is in.
 *   4. **A language the kernel has no words for is refused, not guessed.** A
 *      reader who asked for French and got English has no way to know.
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_LOCALE, LOCALES, normalizeLocale, resolveLocale } from '../dist/locale.js'
import { adviceFor, categoryLabel, REFUSAL_ADVICE, REFUSAL_CATEGORIES } from '../dist/refusal.js'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const BIN = path.join(ROOT, 'bin', 'nebis.mjs')
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-locale-'))
const home = path.join(sandbox, 'home')
fs.mkdirSync(home, { recursive: true })
const baseEnv = { HOME: home, USERPROFILE: home, PATH: path.join(sandbox, 'bin') }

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

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/** Run the CLI and return both streams without asserting a status. */
function runAny(args, { env = baseEnv } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      env,
      cwd: sandbox,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    return { stdout, stderr: '', status: 0 }
  } catch (err) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', status: err.status ?? 1 }
  }
}

process.stdout.write('\nnebis locale\n\n')

/* ------------------------------------------------------------------- the tags */

check('a language tag is reduced to a language the kernel has', () => {
  assert(normalizeLocale('zh') === 'zh', 'zh')
  assert(normalizeLocale('zh-CN') === 'zh', 'zh-CN')
  assert(normalizeLocale('zh_CN.UTF-8') === 'zh', 'zh_CN.UTF-8')
  assert(normalizeLocale('zh-Hans-CN') === 'zh', 'zh-Hans-CN')
  assert(normalizeLocale('en-US') === 'en', 'en-US')
  assert(normalizeLocale('EN') === 'en', 'EN')
  // A language with no words is null, not a silent fallback to English.
  assert(normalizeLocale('fr') === null, 'fr')
  assert(normalizeLocale('ja-JP') === null, 'ja-JP')
  assert(normalizeLocale('') === null, 'an empty tag')
  assert(normalizeLocale('   ') === null, 'a blank tag')
  assert(normalizeLocale(null) === null, 'null')
  assert(normalizeLocale(42) === null, 'a number')
})

check('the environment decides the language, in the order a reader expects', () => {
  assert(resolveLocale(undefined, {}) === DEFAULT_LOCALE, 'nothing said')
  assert(resolveLocale(undefined, { LANG: 'zh_CN.UTF-8' }) === 'zh', 'LANG')
  assert(resolveLocale(undefined, { LC_MESSAGES: 'zh_CN.UTF-8' }) === 'zh', 'LC_MESSAGES')
  assert(resolveLocale(undefined, { LC_ALL: 'zh_CN.UTF-8' }) === 'zh', 'LC_ALL')
  // The tool's own setting wins over the session's.
  assert(resolveLocale(undefined, { NEBIS_LANG: 'zh', LANG: 'en_US.UTF-8' }) === 'zh', 'NEBIS_LANG')
  assert(resolveLocale(undefined, { LC_ALL: 'en_US.UTF-8', LANG: 'zh_CN.UTF-8' }) === 'en', 'LC_ALL beats LANG')
  // An explicit flag wins over everything.
  assert(resolveLocale('zh', { LANG: 'en_US.UTF-8' }) === 'zh', 'the flag')
  assert(resolveLocale('en', { LANG: 'zh_CN.UTF-8' }) === 'en', 'the flag over the environment')
  // A flag the kernel cannot honour is not honoured: it falls through to the
  // environment, and the CLI refuses it before it gets this far.
  assert(resolveLocale('fr', { LANG: 'zh_CN.UTF-8' }) === 'zh', 'an unknown flag falls through')
})

/* -------------------------------------------------------------- the vocabulary */

check('every refusal sentence exists in every language the kernel speaks', () => {
  for (const [code, entry] of Object.entries(REFUSAL_ADVICE)) {
    for (const locale of LOCALES) {
      const sentence = entry[locale]
      assert(typeof sentence === 'string' && sentence.length > 0, `${code} has no ${locale} sentence`)
    }
    // A sentence in one language must not be a copy of the other: an untranslated
    // entry is the failure this check exists to catch.
    assert(entry.zh !== entry.en, `${code} has the same sentence in both languages`)
  }
  for (const [category, entry] of Object.entries(REFUSAL_CATEGORIES)) {
    for (const locale of LOCALES) {
      assert(typeof entry.label?.[locale] === 'string' && entry.label[locale].length > 0, `${category} has no ${locale} label`)
    }
    assert(entry.label.zh !== entry.label.en, `${category} has the same label in both languages`)
  }
})

check('the sentence beside a code is the one the reader is reading', () => {
  const english = adviceFor('evidence-not-observed', { locale: 'en' })
  const chinese = adviceFor('evidence-not-observed', { locale: 'zh' })
  assert(typeof english === 'string' && english.includes('retained queue'), english)
  assert(typeof chinese === 'string' && chinese.includes('保留'), chinese)
  // English is the default: a reader who asked for nothing gets the canonical
  // vocabulary, which is what scripts and terminals read.
  assert(adviceFor('evidence-not-observed') === english, 'the default is not English')
  // A code nobody wrote a sentence for has none, in either language.
  assert(adviceFor('no-such-code', { locale: 'zh' }) === null, 'a sentence for a code that does not exist')
  assert(categoryLabel('evidence', { locale: 'zh' }).length > 0, 'no Chinese label')
})

/* ----------------------------------------------------------------- the commands */

check('核心命令的中文显示不改变英文 JSON', () => {
  for (const [args, pattern] of [
    [['setup', '--tool', 'zcode'], /预览[\s\S]*--write/],
    [['status'], /技能[\s\S]*复盘/],
    [['doctor'], /适配器[\s\S]*问题[\s\S]*PATH/],
  ]) {
    const text = runAny([...args, '--locale', 'zh-CN'])
    assert(text.status === 0 && pattern.test(text.stdout), text.stderr + text.stdout)
    const env = { ...baseEnv, NEBIS_LANG: 'zh' }
    assert(pattern.test(runAny(args, { env }).stdout), args.join(' '))
    assert(!pattern.test(runAny([...args, '--locale', 'en'], { env }).stdout), '语言覆盖失败')
    const en = runAny([...args, '--json'])
    const zh = runAny([...args, '--json', '--locale', 'zh'])
    assert(en.status === 0 && zh.status === 0, args.join(' '))
    const normalizeVolatile = (raw) => {
      const parsed = JSON.parse(raw)
      if (parsed?.observability) {
        if (typeof parsed.observability.generatedAt === 'string') {
          assert(Number.isFinite(Date.parse(parsed.observability.generatedAt)), `${args.join(' ')} generatedAt`)
          parsed.observability.generatedAt = '<ts>'
        }
        const ki = parsed.observability.dimensions?.knowledgeInjection?.metrics
        if (ki && typeof ki.asOf === 'string') {
          assert(Number.isFinite(Date.parse(ki.asOf)), `${args.join(' ')} asOf`)
          ki.asOf = '<ts>'
        }
      }
      return JSON.stringify(parsed)
    }
    assert(normalizeVolatile(zh.stdout) === normalizeVolatile(en.stdout), args.join(' '))
  }
})

check('错误提示保留退出码和 JSON 英文错误', () => {
  for (const args of [['status', '--scope', 'bad'], ['setup'], ['setup', '--tool', 'cursor']]) {
    const text = runAny([...args, '--locale', 'zh'])
    assert(text.status === 2 && /请/.test(text.stderr), text.stderr)
    const en = runAny([...args, '--json'])
    const zh = runAny([...args, '--json', '--locale', 'zh'])
    assert(zh.status === 2 && JSON.parse(zh.stdout).code === 2 && en.stdout === zh.stdout, zh.stdout)
  }
})

check('a store is read in the language that was asked for', () => {
  // A store with one refused proposal, so the document carries a sentence.
  const scope = path.join(home, '.nebis')
  fs.mkdirSync(scope, { recursive: true })
  fs.writeFileSync(
    path.join(scope, 'counter.json'),
    JSON.stringify({ turns: 1, learnable: 1, dropped: 0, day: new Date().toISOString().slice(0, 10) }),
  )
  const refused = {
    ts: new Date().toISOString(),
    id: 'p-20261210-900',
    scope: 'memory',
    action: 'add',
    target: 'w',
    claim: 'a claim',
    risk: 'high',
    evidence: [],
    baseHash: null,
    revives: [],
    duplicates: [],
    escalate: [],
    status: 'rejected',
    reason: 'evidence-not-observed: the cited session is not in the retained queue',
    rejectedAt: new Date().toISOString(),
  }
  fs.mkdirSync(path.join(scope, 'proposals', 'rejected'), { recursive: true })
  fs.writeFileSync(path.join(scope, 'proposals', 'rejected', 'p-20261210-900.json'), JSON.stringify(refused))

  const env = { ...baseEnv, NEBIS_LANG: 'zh' }
  const chinese = JSON.parse(runAny(['report', '--json', '--scope', 'user'], { env }).stdout)
  assert(chinese.locale === 'zh', `the document says ${chinese.locale}`)
  const code = (chinese.gate.rejected.byCode ?? [])[0]
  assert(code?.code === 'evidence-not-observed', JSON.stringify(chinese.gate.rejected))
  assert(typeof code.advice === 'string' && code.advice.includes('保留'), code.advice)

  const english = JSON.parse(runAny(['report', '--json', '--scope', 'user', '--locale', 'en'], { env }).stdout)
  assert(english.locale === 'en', `the document says ${english.locale}`)
  const englishCode = (english.gate.rejected.byCode ?? [])[0]
  assert(englishCode.advice.includes('retained queue'), englishCode.advice)
  // The code is the same in both: it is an identifier, not a sentence.
  assert(englishCode.code === code.code, 'the code changed with the language')
})

check('a language the kernel has no words for is refused', () => {
  const answer = runAny(['report', '--json', '--scope', 'user', '--locale', 'fr'])
  assert(answer.status === 2, `exit ${answer.status}`)
  assert(/invalid --locale/.test(answer.stderr), answer.stderr)
})

check('the environment reaches the document without a flag', () => {
  const chinese = JSON.parse(runAny(['report', '--json', '--scope', 'user'], { env: { ...baseEnv, LANG: 'zh_CN.UTF-8' } }).stdout)
  assert(chinese.locale === 'zh', `the document says ${chinese.locale}`)
  const english = JSON.parse(runAny(['report', '--json', '--scope', 'user'], { env: baseEnv }).stdout)
  assert(english.locale === 'en', `the document says ${english.locale}`)
})

fs.rmSync(sandbox, { recursive: true, force: true })
process.stdout.write(`\n${passed} passed, ${failed} failed\n`)
process.exit(failed > 0 ? 1 : 0)
