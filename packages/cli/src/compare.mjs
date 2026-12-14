import fs from 'node:fs'
import path from 'node:path'

import { die, out, resolvedScope } from './cli-core.mjs'
import { resolveLocale } from './locale.mjs'
import { exitVerdict, replayTaskHash, validateReplayTask } from './replay.mjs'
import { runBlocker } from './risk.mjs'
import { layout, readSkill } from './store.mjs'
import { sha256Bytes } from './util.mjs'
import { assertReplayRunId, assertReplayTaskId, REPLAY_RUN_ID } from './validate.mjs'

function readFile(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`expected a regular file: ${file}`)
  return fs.readFileSync(file)
}

function snapshot(cwd, file) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('baseline and candidate must be file paths')
  const full = path.resolve(cwd, file)
  const relative = path.relative(fs.realpathSync(cwd), fs.realpathSync(full))
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('artifact must be inside the working directory')
  }
  const bytes = readFile(full)
  if (!bytes.toString('utf8').trim()) throw new Error('empty artifact')
  return sha256Bytes(bytes).slice(0, 12)
}

// 写入前逐层检查，避免 replay 或 tasks 链接把卡片重定向到存储外。
function checkDirectory(dir, create = false) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!stat && create) fs.mkdirSync(dir)
  if (stat && !stat.isDirectory()) throw new Error(`unsafe store directory: ${dir}`)
}

function assess(dir, runId, expected) {
  const invalid = (reason) => ({ quality: 'invalid', regressed: null, reason, measurement: null })
  checkDirectory(dir)
  let run
  if (fs.existsSync(dir)) {
    const files = runId ? [`${runId}.json`] : fs.readdirSync(dir).filter((file) => file.endsWith('.json') && REPLAY_RUN_ID.test(file.slice(0, -5)))
    for (const file of files) {
      let row
      try {
        row = JSON.parse(readFile(path.join(dir, file)))
      } catch {
        return invalid('unreadable-run')
      }
      if (!row || `${row.id}.json` !== file) return invalid('invalid-run')
      if (!runId && row.task !== expected.card.id) continue
      if (!run || String(row.finished ?? row.id) >= String(run.finished ?? run.id)) run = row
    }
  }
  if (!run) return runId ? invalid('missing-run') : { quality: 'unmeasured', regressed: null, reason: null, measurement: null }
  const { card, taskHash, baselineHash, candidateHash, targetHash } = expected
  if (run.task !== card.id || run.taskHash !== taskHash || run.target !== card.target || run.input !== card.input ||
      run.baselineHash !== baselineHash || run.candidateHash !== candidateHash || run.targetHash !== targetHash ||
      run.baseline?.cmd !== card.baseline.cmd || run.runs < card.runs || !Number.isInteger(run.runs) || run.runs > 10) {
    return invalid('measurement-mismatch')
  }
  const blocker = runBlocker(run)
  if (blocker) return invalid(blocker.label)
  // 逐次回执才是依据，不能只信 run.verdict 或汇总的通过数。
  const passes = (side) => side.results.filter((entry) => entry.exit === 0).length
  const baseline = passes(run.baseline)
  const candidate = passes(run.candidate)
  const quality = exitVerdict(baseline, candidate, run.runs)
  if (quality !== run.verdict || baseline !== run.passes?.baseline || candidate !== run.passes?.candidate) return invalid('inconsistent-run')
  return { quality, regressed: quality === 'regressed', reason: null, measurement: { id: run.id, runs: run.runs, passes: { baseline, candidate }, verdict: quality } }
}

function prepare(flags, scope, cwd) {
  const manifest = JSON.parse(readFile(path.resolve(cwd, flags.file)))
  const { id, target, baseline, candidate, checker, runs = 3, runId } = manifest
  assertReplayTaskId(id)
  if (runId !== undefined) assertReplayRunId(runId)
  if (Object.keys(manifest).some((key) => !['id', 'target', 'baseline', 'candidate', 'checker', 'runs', 'runId'].includes(key))) {
    throw new Error('unknown compare manifest field')
  }
  const card = validateReplayTask({
    id, target, input: 'artifact-stdin', score: { type: 'exit' }, runs,
    baseline: { artifact: baseline, cmd: checker }, candidate: { artifact: candidate, cmd: checker },
  }, id)
  const baselineHash = snapshot(cwd, baseline)
  const candidateHash = snapshot(cwd, candidate)
  if (baselineHash === candidateHash) throw new Error('artifacts must differ')
  const paths = layout(scope, { cwd })
  const dirs = [paths.root, path.dirname(paths.replayTasks), paths.replayTasks]
  for (const dir of dirs) checkDirectory(dir)
  const targetHash = readSkill(scope, target, { cwd })?.hash.slice(0, 12) ?? null
  if (targetHash && targetHash !== baselineHash) throw new Error('baseline does not match the installed skill')
  const expected = { card, taskHash: replayTaskHash(card), baselineHash, candidateHash, targetHash }
  const result = assess(paths.replayRuns, runId, expected)
  const written = flags.write === true
  if (written) {
    for (const dir of dirs) checkDirectory(dir, true)
    fs.writeFileSync(path.join(paths.replayTasks, `${id}.json`), `${JSON.stringify(card, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  }
  return { format: 'nebis.compare', formatVersion: 1, scope, locale: resolveLocale(flags.locale), ...expected, written, executed: false, ...result }
}

export function cmdCompare(flags, args, cwd) {
  if (args.length || !flags.file || Object.entries(flags).some(([key, value]) =>
    !['file', 'write', 'scope', 'locale', 'json'].includes(key) && value !== false && value !== undefined)) {
    die('compare --file <manifest> [--write] [--scope project|user] [--locale en|zh] [--json]', 2)
  }
  const scope = resolvedScope({ scope: flags.scope ?? 'project' }, cwd)
  let result
  try {
    result = prepare(flags, scope, cwd)
  } catch (err) {
    die(`compare: ${err.message}`, 2)
  }
  const { card, baselineHash, candidateHash, quality, reason, written, locale } = result
  const zh = locale === 'zh'
  const labels = { improved: '提升', tie: '未分胜负', regressed: '退化', invalid: '测量无效', unmeasured: '尚未测量' }
  out(result, flags.json, [
    zh ? `${written ? '已保存验证卡' : '只读预览'}，未执行命令` : `${written ? 'Card saved' : 'Preview only'}, no command executed`,
    JSON.stringify(card, null, 2), `${baselineHash} → ${candidateHash}`,
    `${zh ? `质量 ${labels[quality]}` : `Quality ${quality}`}${reason ? ` (${reason})` : ''}`,
  ].join('\n'))
}
