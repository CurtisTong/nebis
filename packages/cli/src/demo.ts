import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { die, KERNEL_ROOT, out } from './cli-core.js'
import { resolveLocale } from './locale.js'
import type { CliFlags } from './types.js'

interface DemoReportResult {
  format: string
  capture: { records: number }
  reflection: unknown
  gate: { filed: number }
}

interface DemoRunResult {
  id: string
  verdict: string
  passes: { baseline: number; candidate: number }
  runs: number
}

interface DemoExampleResult {
  steps: [
    { command: 'record'; session: string; summary?: string },
    { command: 'recall'; hits: number; target: string },
    { command: 'reflect'; batch: string; records: number },
    { command: 'propose'; id: string; claim: string; bucket?: string; runId: string },
    { command: 'replay'; id: string; verdict: string; passes: { baseline: number; candidate: number }; runs: number },
    { command: 'report'; records: number; proposals: number },
  ]
  report: { format: string; locale: string; capture: { records: number }; reflection: unknown; gate: { filed: number } }
}

const checker = `const bytes = require('node:fs').readFileSync(0)
process.exitCode = bytes.toString().includes('npm test') ? 0 : 1
console.log(require('node:crypto').createHash('sha256').update(bytes).digest('hex'))
`

function example(root: string, locale: string): DemoExampleResult {
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  fs.mkdirSync(home)
  fs.mkdirSync(cwd)
  // 固定项目边界及子进程环境，避免继承上层存储、宿主插件、Node 预加载或外部检查器。
  fs.mkdirSync(path.join(cwd, '.git'))
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath), TMPDIR: root, TEMP: root, TMP: root }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function invoke<T = unknown>(args: string[], input: unknown = undefined): T {
    const child = spawnSync(process.execPath, [path.join(KERNEL_ROOT, 'bin/nebis.mjs'), ...args, '--scope', 'project', '--json'], {
      cwd, env, input: JSON.stringify(input), encoding: 'utf8', timeout: 15000,
    })
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error(`demo ${args[0]}: ${child.stderr || child.stdout}`)
    return JSON.parse(child.stdout) as T
  }
  const put = (name: string, value: unknown) => fs.writeFileSync(path.join(cwd, name), typeof value === 'string' ? value : JSON.stringify(value))
  invoke(['init'])
  const zh = locale === 'zh'
  const target = 'example-build'
  const session = 'example-session'
  const description = zh ? '构建项目并检查结果' : 'Build the project and verify the result'
  const before = `---\nname: ${target}\ndescription: ${description}\n---\nnpm run build\n`
  const after = before + 'npm test\n'
  fs.mkdirSync(path.join(cwd, '.nebis/skills', target))
  put(`.nebis/skills/${target}/SKILL.md`, before)
  const record = invoke<{ summary?: string }>(['record'], {
    session, tool: 'claude-code', outcome: 'failed', signals: [{ type: 'S1', name: 'missing-test', count: 1 }],
  })
  const recall = invoke<{ hits: unknown[] }>(['recall', description])
  const reflection = invoke<{ records: Array<{ session?: string }>; batch: { id: string } }>(['reflect'])
  const evidence = reflection.records.find((row) => row.session === session)
  if (!recall.hits.length || !evidence) throw new Error('demo: missing recall or reflection evidence')

  // 只运行这里定义的摘要检查器，技能正文始终作为标准输入。
  put('check.cjs', checker)
  put('before.md', before)
  put('after.md', after)
  const id = 'rt-example-build'
  const cmd = 'node check.cjs'
  put(`.nebis/replay/tasks/${id}.json`, {
    id, target, input: 'artifact-stdin', score: { type: 'exit' }, runs: 3,
    baseline: { cmd, artifact: 'before.md' }, candidate: { cmd, artifact: 'after.md' },
  })
  const run = invoke<DemoRunResult>(['replay', 'run', id, '--allow-unsafe-local'])
  const claim = zh ? '构建后运行 npm test' : 'Run npm test after building'
  put('proposal.json', {
    id: 'p-20260101-001', kind: 'example', scope: 'skill', action: 'amend', target, claim, confidence: 'high',
    evidence: [{ session: evidence.session, signal: 'S1', step: 1 }], patch: { before, after }, replay: { runId: run.id },
  })
  const proposal = invoke<{ id: string }>(['propose', '--file', 'proposal.json'])
  const review = invoke<{ measured?: { task?: string }; bucket?: string }>(['proposal', 'show', proposal.id])
  if (review.measured?.task !== id || run.verdict !== 'improved') throw new Error('demo: example replay did not improve')
  invoke(['reflect', '--done'])
  const report = invoke<DemoReportResult>(['report', '--locale', locale])
  const steps: DemoExampleResult['steps'] = [
    { command: 'record', session, summary: record.summary },
    { command: 'recall', hits: recall.hits.length, target },
    { command: 'reflect', batch: reflection.batch.id, records: reflection.records.length },
    { command: 'propose', id: proposal.id, claim, bucket: review.bucket, runId: run.id },
    { command: 'replay', id: run.id, verdict: run.verdict, passes: run.passes, runs: run.runs },
    { command: 'report', records: report.capture.records, proposals: report.gate.filed },
  ]
  return { steps, report: { format: report.format, locale, capture: report.capture, reflection: report.reflection, gate: report.gate } }
}

export function cmdDemo(flags: CliFlags, args: string[], cwd: string) {
  if (args.length || Object.entries(flags).some(([key, value]) =>
    !['locale', 'json'].includes(key) && value !== false && value !== undefined)) die('demo [--locale en|zh] [--json]', 2)
  const locale = resolveLocale(flags.locale)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-demo-'))
  let result: DemoExampleResult
  try {
    result = example(root, locale)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  const [record, recall, reflect, propose, replay, report] = result.steps
  const { baseline, candidate } = replay.passes
  const lines = locale === 'zh' ? [
    '示例 (example) · 临时项目和主目录已清理', `采集 ${record.summary}`, `召回 ${recall.target}（${recall.hits} 条）`,
    `复盘 ${reflect.records} 条记录`, `提案 ${propose.claim}（待审阅）`, `验证 ${baseline}/${replay.runs} → ${candidate}/${replay.runs} 通过`,
    `报告 ${report.records} 条记录，${report.proposals} 份提案`,
  ] : [
    'Example · temporary project and home removed', `Record ${record.summary}`, `Recall ${recall.target} (${recall.hits} hits)`,
    `Reflect on ${reflect.records} record(s)`, `Propose ${propose.claim} (pending)`, `Replay ${baseline}/${replay.runs} → ${candidate}/${replay.runs} passed`,
    `Report ${report.records} record(s), ${report.proposals} proposal(s)`,
  ]
  out({ format: 'nebis.demo', formatVersion: 1, example: true, locale, ...result, cleaned: true }, flags.json, lines.join('\n'))
}
