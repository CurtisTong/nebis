/**
 * Replay selection-guard smoke subsystem (split from smoke.mjs).
 */
import fs from 'node:fs'
import path from 'node:path'

import { REPO, sandbox, run, observe, check, finish } from './smoke-harness.mjs'

/* ------------------------------------------------ replay: selection guard */

const writeSkillBody = (dir, name) => {
  const body = `---\nname: ${name}\ndescription: x\n---\nb\n`
  const file = path.join(dir, '.nebis', 'replay', 'candidates', `${name}.md`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  return body
}

const writeTask = (dir, task) => {
  fs.writeFileSync(path.join(dir, '.nebis', 'replay', 'tasks', `${task.id}.json`), JSON.stringify(task))
}

// These checks exercise the pre-SPEC-23 selection/history behaviour with
// contract-less cards; opt into the explicit legacy evaluator mode so the old
// gate rules stay under test. SPEC-23's contract path has its own test files.
const allowLegacy = (dir) => {
  fs.writeFileSync(path.join(dir, '.nebis', 'config.json'), JSON.stringify({ REPLAY_ALLOW_LEGACY_EVALUATOR: true }))
}

const skillProposal = (id, target, body, runId) => ({
  id,
  scope: 'skill',
  action: 'add',
  target,
  confidence: 'high',
  claim: 'c',
  evidence: [{ session: 's', step: 1, signal: 'S1' }],
  patch: { after: body },
  replay: { runId },
})

check('a repeated replay run is escalated as selected evidence', () => {
  const dir = path.join(sandbox, 'runselected')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  observe(dir)
  const body = writeSkillBody(dir, 'selected')
  writeTask(dir, {
    id: 'rt-sel',
    target: 'selected',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/selected.md' },
  })

  const first = JSON.parse(run(['replay', 'run', 'rt-sel', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  // No `--json` here: the attempt line is for the agent reading the run, and a
  // machine-readable payload keeps the shape it always had.
  const again = run(['replay', 'run', 'rt-sel', '--allow-unsafe-local'], { cwd: dir })
  if (!/attempt 2 of 2/.test(again.stdout)) throw new Error(`no attempt line: ${again.stdout}`)
  const secondId = /"runId": "(r-[a-z0-9-]+)"/.exec(again.stdout)?.[1]
  if (!secondId) throw new Error(`no run id in: ${again.stdout}`)

  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-900', 'selected', body, secondId)))
  const selected = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (selected.risk !== 'high') throw new Error(`risk=${selected.risk}`)
  if (!selected.escalate.includes('run-selected(2/2)')) {
    throw new Error(`escalate=${JSON.stringify(selected.escalate)}`)
  }
  if (selected.replay.selection?.attempt !== 2 || selected.replay.selection?.total !== 2) {
    throw new Error(`selection=${JSON.stringify(selected.replay.selection)}`)
  }
  const list = run(['proposal', 'list'], { cwd: dir }).stdout
  if (!/\[run-selected\(2\/2\)\]/.test(list)) throw new Error(`proposal list does not name it: ${list}`)

  const refused = run(['proposal', 'accept', 'p-20261201-900'], { cwd: dir, expectExit: 3 })
  if (!/run-selected/.test(refused.stderr)) throw new Error(`accept did not name it: ${refused.stderr}`)

  // The same group's first run is not a selection and stays acceptable.
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-901', 'selected', body, first.id)))
  const plain = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (plain.risk !== 'low') throw new Error(`risk=${plain.risk} escalate=${JSON.stringify(plain.escalate)}`)
  if ((plain.escalate ?? []).some((reason) => reason.startsWith('run-selected'))) {
    throw new Error(`the first run was called selected: ${JSON.stringify(plain.escalate)}`)
  }
})

check('a run that never ran is not counted as an attempt', () => {
  const dir = path.join(sandbox, 'runfailed')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  writeTask(dir, {
    id: 'rt-fail',
    target: 'failedprobe',
    runs: 3,
    score: { type: 'number' },
    baseline: { cmd: 'echo 10' },
    candidate: { cmd: 'if [ -f flag.txt ]; then echo 12; else touch flag.txt; exit 2; fi' },
  })
  const bad = JSON.parse(run(['replay', 'run', 'rt-fail', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  if (!(bad.warnings ?? []).some((warning) => warning.startsWith('command-failed'))) {
    throw new Error(`the broken run is not named: ${JSON.stringify(bad.warnings)}`)
  }
  const good = JSON.parse(run(['replay', 'run', 'rt-fail', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  const body = '---\nname: failedprobe\ndescription: x\n---\nb\n'
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-902', 'failedprobe', body, good.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if ((proposed.escalate ?? []).some((reason) => reason.startsWith('run-selected'))) {
    throw new Error(`a run that never ran was counted: ${JSON.stringify(proposed.escalate)}`)
  }
})

check('a new candidate body starts a new measurement group', () => {
  const dir = path.join(sandbox, 'runregroup')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  observe(dir)
  writeSkillBody(dir, 'regroup')
  writeTask(dir, {
    id: 'rt-regroup',
    target: 'regroup',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/regroup.md' },
  })
  run(['replay', 'run', 'rt-regroup', '--json', '--allow-unsafe-local'], { cwd: dir })
  const secondBody = '---\nname: regroup\ndescription: x\n---\nsecond body\n'
  fs.writeFileSync(path.join(dir, '.nebis', 'replay', 'candidates', 'regroup.md'), secondBody)
  const second = JSON.parse(run(['replay', 'run', 'rt-regroup', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-903', 'regroup', secondBody, second.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (proposed.risk !== 'low') throw new Error(`risk=${proposed.risk} escalate=${JSON.stringify(proposed.escalate)}`)
  if ((proposed.escalate ?? []).some((reason) => reason.startsWith('run-selected'))) {
    throw new Error(`a different body was counted as the same measurement: ${JSON.stringify(proposed.escalate)}`)
  }
})

check('editing the card does not start a new measurement', () => {
  const dir = path.join(sandbox, 'runrotated')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const body = writeSkillBody(dir, 'rotated')
  const card = {
    id: 'rt-rot',
    target: 'rotated',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/rotated.md' },
  }
  writeTask(dir, card)
  run(['replay', 'run', 'rt-rot', '--json', '--allow-unsafe-local'], { cwd: dir })

  // `taskHash` was the group key first, and it is not an identity: adding a
  // field that does not change what runs (a note for humans) produced a new hash
  // and reset the count to one, so a one-field edit walked past the guard.
  writeTask(dir, { ...card, description: 'notes for humans' })
  const again = run(['replay', 'run', 'rt-rot', '--allow-unsafe-local'], { cwd: dir })
  if (!/attempt 2 of 2/.test(again.stdout)) throw new Error(`an edited card restarted the count: ${again.stdout}`)

  const cited = JSON.parse(run(['replay', 'run', 'rt-rot', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-950', 'rotated', body, cited.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (!(proposed.escalate ?? []).includes('run-selected(3/3)')) {
    throw new Error(`editing the card escaped the count: ${JSON.stringify(proposed.escalate)}`)
  }
})

check('unreadable run history is named instead of assumed', () => {
  const dir = path.join(sandbox, 'rununreadable')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const body = writeSkillBody(dir, 'unreadable')
  writeTask(dir, {
    id: 'rt-unreadable',
    target: 'unreadable',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/unreadable.md' },
  })
  const only = JSON.parse(run(['replay', 'run', 'rt-unreadable', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  fs.writeFileSync(path.join(dir, '.nebis', 'replay', 'runs', 'r-broken.json'), '{ not json\n')
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-904', 'unreadable', body, only.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (!(proposed.escalate ?? []).includes('run-history-unreadable(1)')) {
    throw new Error(`escalate=${JSON.stringify(proposed.escalate)}`)
  }
})

check('a second card on the same body is reported, not escalated', () => {
  const dir = path.join(sandbox, 'runcards')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  observe(dir)
  const body = writeSkillBody(dir, 'twocards')
  const card = (id, candidate) => ({
    id,
    target: 'twocards',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: candidate, artifact: '.nebis/replay/candidates/twocards.md' },
  })
  writeTask(dir, card('rt-c1', 'true'))
  run(['replay', 'run', 'rt-c1', '--json', '--allow-unsafe-local'], { cwd: dir })

  // Two cards for one body is how a team measures two *aspects* of the same
  // change — which means different commands. That is a new measurement, not a
  // repeat, so it is reported and not escalated. (A copy of the card, i.e. the
  // same commands under a second name, is the `card-copy` case and does escalate.)
  writeTask(dir, card('rt-c2', 'true # second aspect'))
  const second = JSON.parse(run(['replay', 'run', 'rt-c2', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  if (second.runs !== 3) throw new Error(`runs=${second.runs}`)

  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-951', 'twocards', body, second.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (proposed.risk !== 'low') throw new Error(`risk=${proposed.risk} escalate=${JSON.stringify(proposed.escalate)}`)
  if ((proposed.escalate ?? []).some((reason) => reason.startsWith('run-selected'))) {
    throw new Error(`a second card was called a repeat run: ${JSON.stringify(proposed.escalate)}`)
  }
  if (proposed.replay.selection?.cards !== 2) {
    throw new Error(`cards=${JSON.stringify(proposed.replay.selection)}`)
  }

  const shown = run(['proposal', 'show', 'p-20261201-951'], { cwd: dir }).stdout
  if (!/also measured by another card \(rt-c1\)/.test(shown)) {
    throw new Error(`no cross-card note in the text view: ${shown}`)
  }
  const json = JSON.parse(run(['proposal', 'show', 'p-20261201-951', '--json'], { cwd: dir }).stdout)
  if (!(json.notes ?? []).some((note) => /also measured by another card/.test(note))) {
    throw new Error(`no cross-card note in --json: ${JSON.stringify(json.notes)}`)
  }
})

check('the cross-card note names each card, and caps the list', () => {
  const dir = path.join(sandbox, 'runcardnames')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const body = writeSkillBody(dir, 'manycards')
  const card = (id) => ({
    id,
    target: 'manycards',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/manycards.md' },
  })
  // `Array.map(oneLine)` passes the index as `oneLine`'s `max`, which truncated
  // the second and third names to "r" and "rt". Four cards make the list long
  // enough to exercise both the names and the "+N more" tail.
  let cited = null
  for (const id of ['rt-n1', 'rt-n2', 'rt-n3', 'rt-n4', 'rt-n5']) {
    writeTask(dir, card(id))
    cited = JSON.parse(run(['replay', 'run', id, '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  }
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-952', 'manycards', body, cited.id)))
  run(['propose', '--file', file], { cwd: dir })
  const shown = run(['proposal', 'show', 'p-20261201-952'], { cwd: dir }).stdout
  const line = shown.split('\n').find((entry) => /also measured by/.test(entry)) ?? ''
  if (!line.includes('(rt-n1, rt-n2, rt-n3, +1 more)')) {
    throw new Error(`the note did not name the cards: ${line}`)
  }
})

check('a copied card running the same commands is the same measurement', () => {
  const dir = path.join(sandbox, 'runcopies')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  observe(dir)
  const body = writeSkillBody(dir, 'copied')
  const card = (id) => ({
    id,
    target: 'copied',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/copied.md' },
  })
  // A new card id resets the attempt count, so copying the card is how a
  // selection would get a clean "attempt 1" back. The commands do not change,
  // and the run records them, so the copy is still the same measurement.
  let cited = null
  for (const id of ['rt-cp1', 'rt-cp2', 'rt-cp3']) {
    writeTask(dir, card(id))
    cited = JSON.parse(run(['replay', 'run', id, '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  }
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-953', 'copied', body, cited.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (!(proposed.escalate ?? []).includes('card-copy(rt-cp1, rt-cp2)')) {
    throw new Error(`a copied card was not named: ${JSON.stringify(proposed.escalate)}`)
  }
  if (proposed.risk !== 'high') throw new Error(`risk=${proposed.risk}`)
  const refused = run(['proposal', 'accept', 'p-20261201-953'], { cwd: dir, expectExit: 3 })
  if (!/card-copy/.test(refused.stderr)) throw new Error(`accept did not name it: ${refused.stderr}`)

  // And the batch index says both things without opening the proposal.
  const list = run(['proposal', 'list'], { cwd: dir }).stdout
  if (!/\[card-copy\(rt-cp1, rt-cp2\) measured-by-3-cards\]/.test(list)) {
    throw new Error(`the list hides the copy: ${list}`)
  }
})

check('two cards measuring different things are not copies', () => {
  const dir = path.join(sandbox, 'runaspects')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  observe(dir)
  const body = writeSkillBody(dir, 'aspects')
  // Two aspects of one change: same body, different commands. That is a
  // legitimate reason to keep two cards, so it is reported and not escalated.
  writeTask(dir, {
    id: 'rt-aspect-one',
    target: 'aspects',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true', artifact: '.nebis/replay/candidates/aspects.md' },
  })
  writeTask(dir, {
    id: 'rt-aspect-two',
    target: 'aspects',
    score: { type: 'exit' },
    runs: 3,
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true # second aspect', artifact: '.nebis/replay/candidates/aspects.md' },
  })
  run(['replay', 'run', 'rt-aspect-one', '--json', '--allow-unsafe-local'], { cwd: dir })
  const second = JSON.parse(run(['replay', 'run', 'rt-aspect-two', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)

  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-954', 'aspects', body, second.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  if (proposed.risk !== 'low') throw new Error(`risk=${proposed.risk} escalate=${JSON.stringify(proposed.escalate)}`)
  if ((proposed.escalate ?? []).some((reason) => reason.startsWith('card-copy'))) {
    throw new Error(`two different measurements were called copies: ${JSON.stringify(proposed.escalate)}`)
  }
  // Visible, but not a verdict.
  const list = run(['proposal', 'list'], { cwd: dir }).stdout
  if (!/\[measured-by-2-cards\]/.test(list)) throw new Error(`the second card is invisible: ${list}`)
})

check('proposal list warns when several gate proposals are read together', () => {
  const dir = path.join(sandbox, 'batchnote')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const file = path.join(dir, 'p.json')
  for (const [id, target] of [['p-20261201-905', 'batchone'], ['p-20261201-906', 'batchtwo']]) {
    fs.writeFileSync(
      file,
      JSON.stringify({
        id, scope: 'skill', action: 'add', target, confidence: 'high', claim: 'c',
        evidence: [{ session: 's', step: 1, signal: 'S1' }],
        patch: { after: `---\nname: ${target}\ndescription: x\n---\nb\n` },
      }),
    )
    run(['propose', '--file', file], { cwd: dir })
  }
  const list = run(['proposal', 'list'], { cwd: dir }).stdout
  if (!/note: 2 pending skill proposals/.test(list)) throw new Error(`no batch note: ${list}`)
  const json = JSON.parse(run(['proposal', 'list', '--json'], { cwd: dir }).stdout)
  if (!Array.isArray(json.notes) || json.notes.length !== 1) throw new Error(`notes=${JSON.stringify(json.notes)}`)
})

check('a target that keeps coming back is named as a repeat', () => {
  const dir = path.join(sandbox, 'repeat')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const file = path.join(dir, 'p.json')
  const fileIt = (id) => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        id, scope: 'skill', action: 'add', target: 'repeatme', confidence: 'high', claim: 'c',
        evidence: [{ session: 's', step: 1, signal: 'S1' }],
        patch: { after: '---\nname: repeatme\ndescription: x\n---\nb\n' },
      }),
    )
    return JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  }
  for (const id of ['p-20261201-910', 'p-20261201-911', 'p-20261201-912']) {
    fileIt(id)
    run(['proposal', 'reject', id, '--reason', 'not yet'], { cwd: dir })
  }
  const fourth = fileIt('p-20261201-913')
  if (!(fourth.escalate ?? []).includes('repeat-rejected(3)')) {
    throw new Error(`escalate=${JSON.stringify(fourth.escalate)}`)
  }
})

check('replay --examples prints starter cards and writes nothing', () => {
  const dir = path.join(sandbox, 'examples')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const text = run(['replay', '--examples'], { cwd: dir }).stdout
  for (const name of ['rt-example-exit', 'rt-example-number', 'rt-example-docker']) {
    if (!text.includes(name)) throw new Error(`${name} is missing from the examples: ${text}`)
  }
  const json = JSON.parse(run(['replay', '--examples', '--json'], { cwd: dir }).stdout)
  if (!Array.isArray(json.examples) || json.examples.length !== 3) {
    throw new Error(`examples=${JSON.stringify(json.examples)}`)
  }
  const tasks = path.join(dir, '.nebis', 'replay', 'tasks')
  const written = fs.existsSync(tasks) ? fs.readdirSync(tasks) : []
  if (written.length !== 0) throw new Error(`--examples wrote into the store: ${written.join(', ')}`)

  // A starter card is only useful if it is a *card*: id matches its file name,
  // the target is a usable skill name, and the score type is one the runner
  // knows. The kernel does not validate them until `replay run`, so a typo in a
  // bundled card would be found by the person it was meant to help.
  const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
  for (const entry of json.examples) {
    const id = path.basename(entry.file, '.json')
    if (entry.task?.id !== id) throw new Error(`${entry.file}: id is ${JSON.stringify(entry.task?.id)}, not ${id}`)
    if (!SKILL_NAME.test(String(entry.task?.target ?? ''))) {
      throw new Error(`${entry.file}: unusable target ${JSON.stringify(entry.task?.target)}`)
    }
    if (!['exit', 'number'].includes(entry.task?.score?.type)) {
      throw new Error(`${entry.file}: unknown score type ${JSON.stringify(entry.task?.score)}`)
    }
    if (typeof entry.task?.baseline?.cmd !== 'string' || entry.task.baseline.cmd === '') {
      throw new Error(`${entry.file}: no baseline command`)
    }
  }

  // `--examples` prints cards; it does not take the subcommand of the thing it
  // documents, and saying so is cheaper than running `replay run --examples`.
  for (const args of [['replay', '--examples', 'run'], ['replay', '--examples', 'list']]) {
    const misuse = run(args, { cwd: dir, expectExit: 2 })
    if (!/takes no command or task id/.test(misuse.stderr)) throw new Error(`${args.join(' ')}: ${misuse.stderr}`)
  }

  // And the exit card actually runs: the templates are executable, not just
  // parseable JSON. The number card needs a `node` on PATH (it has one), the
  // container card needs a docker image, so only the portable one is executed.
  fs.mkdirSync(tasks, { recursive: true })
  // Prefer the portable exit card; the Docker example also uses exit scoring
  // now (its receipt is printed on stdout) and is not runnable without a daemon.
  const exitCard = json.examples.find((entry) => entry.task.score.type === 'exit' && !entry.task.executor)
  fs.copyFileSync(
    path.join(REPO, 'packages', 'cli', 'builtin', 'replay-tasks', exitCard.file),
    path.join(tasks, exitCard.file),
  )
  const ran = JSON.parse(run(['replay', 'run', exitCard.task.id, '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  if (ran.verdict !== 'improved') throw new Error(`the exit template ran as ${ran.verdict}`)
  if (ran.runs !== exitCard.task.runs) throw new Error(`runs=${ran.runs}`)
})

check('min_effect is refused where it cannot mean anything', () => {
  const dir = path.join(sandbox, 'mineffectinvalid')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const tasks = path.join(dir, '.nebis', 'replay', 'tasks')

  // A zero threshold is not a threshold: it would silently admit everything,
  // which is the same as not asking.
  writeTask(dir, {
    id: 'rt-zero',
    target: 'zeromin',
    min_effect: 0,
    runs: 3,
    score: { type: 'number' },
    baseline: { cmd: 'echo 1' },
    candidate: { cmd: 'echo 2' },
  })
  const zero = run(['replay', 'run', 'rt-zero', '--allow-unsafe-local'], { cwd: dir, expectExit: 2 })
  if (!/min_effect must be a positive number/.test(zero.stderr)) throw new Error(`zero: ${zero.stderr}`)
  // The same rule for the other two ways to write a threshold that is not one:
  // a negative gain and a string the gate would have to coerce.
  for (const [label, value] of [['negative', -1], ['string', '"5"']]) {
    writeTask(dir, {
      id: `rt-${label}`,
      target: 'zeromin',
      runs: 3,
      score: { type: 'number' },
      baseline: { cmd: 'echo 1' },
      candidate: { cmd: 'echo 2' },
    })
    const file = path.join(tasks, `rt-${label}.json`)
    const card = JSON.parse(fs.readFileSync(file, 'utf8'))
    card.min_effect = value === '"5"' ? '5' : value
    fs.writeFileSync(file, JSON.stringify(card))
    const refused = run(['replay', 'run', `rt-${label}`, '--allow-unsafe-local'], { cwd: dir, expectExit: 2 })
    if (!/min_effect must be a positive number/.test(refused.stderr)) {
      throw new Error(`${label}: ${refused.stderr}`)
    }
  }

  // A pass/fail card has no effect size to compare against, so accepting the
  // field would promise a check that never runs.
  writeTask(dir, {
    id: 'rt-exitmin',
    target: 'exitmin',
    min_effect: 5,
    runs: 3,
    score: { type: 'exit' },
    baseline: { cmd: 'false' },
    candidate: { cmd: 'true' },
  })
  const exitiv = run(['replay', 'run', 'rt-exitmin', '--allow-unsafe-local'], { cwd: dir, expectExit: 2 })
  if (!/only applies to a number card/.test(exitiv.stderr)) throw new Error(`exit card: ${exitiv.stderr}`)
  if (!fs.existsSync(tasks)) throw new Error('the task directory vanished')
})

check('memory proposals are counted by claim, not by the shared target', () => {
  const dir = path.join(sandbox, 'repeatmemory')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  observe(dir)
  const file = path.join(dir, 'p.json')
  const fileIt = (id, claim) => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        id, scope: 'memory', action: 'add', target: 'memory.jsonl', confidence: 'high', claim,
        evidence: [{ session: 's', step: 1, signal: 'S1' }],
      }),
    )
    return JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  }

  // Every memory proposal targets `memory.jsonl`, so a target-based count would
  // treat unrelated claims as one loop and escalate a brand-new claim to high
  // risk — the one change that is supposed to stay additive and low risk.
  for (const [id, claim] of [
    ['p-20261201-934', 'unrelated claim one'],
    ['p-20261201-935', 'unrelated claim two'],
    ['p-20261201-936', 'unrelated claim three'],
  ]) {
    fileIt(id, claim)
    run(['proposal', 'reject', id, '--reason', 'no'], { cwd: dir })
  }
  const fresh = fileIt('p-20261201-937', 'a genuinely new claim')
  if ((fresh.escalate ?? []).some((reason) => reason.startsWith('repeat-rejected'))) {
    throw new Error(`another claim's rejections were counted: ${JSON.stringify(fresh.escalate)}`)
  }
  if (fresh.risk !== 'low') throw new Error(`an unrelated memory add became ${fresh.risk}`)

  // The same claim coming back is still named: that is the loop this rule is for.
  for (const [id, claim] of [
    ['p-20261201-938', 'the same claim again'],
    ['p-20261201-939', 'the same claim again'],
    ['p-20261201-940', 'the same claim again'],
  ]) {
    fileIt(id, claim)
    run(['proposal', 'reject', id, '--reason', 'no'], { cwd: dir })
  }
  const again = fileIt('p-20261201-941', 'the same claim again')
  if (!(again.escalate ?? []).includes('repeat-rejected(3)')) {
    throw new Error(`a repeated claim was not counted: ${JSON.stringify(again.escalate)}`)
  }
})

check('a rejection outside the window does not count as a repeat', () => {
  const dir = path.join(sandbox, 'repeatwindow')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const file = path.join(dir, 'p.json')
  const fileIt = (id) => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        id, scope: 'skill', action: 'add', target: 'windowed', confidence: 'high', claim: 'c',
        evidence: [{ session: 's', step: 1, signal: 'S1' }],
        patch: { after: '---\nname: windowed\ndescription: x\n---\nb\n' },
      }),
    )
    return JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  }
  const rejectedDir = path.join(dir, '.nebis', 'proposals', 'rejected')
  for (const id of ['p-20261201-930', 'p-20261201-931', 'p-20261201-932']) {
    fileIt(id)
    run(['proposal', 'reject', id, '--reason', 'no'], { cwd: dir })
    // Age the file past the audit window that `propose` counts inside.
    const stored = JSON.parse(fs.readFileSync(path.join(rejectedDir, `${id}.json`), 'utf8'))
    stored.rejectedAt = new Date(Date.now() - 90 * 86400000).toISOString()
    fs.writeFileSync(path.join(rejectedDir, `${id}.json`), JSON.stringify(stored))
  }
  const fresh = fileIt('p-20261201-933')
  if ((fresh.escalate ?? []).some((reason) => reason.startsWith('repeat-rejected'))) {
    throw new Error(`a rejection from 90 days ago was counted: ${JSON.stringify(fresh.escalate)}`)
  }
})

check('a card that asks for a smallest effect is held to it', () => {
  const dir = path.join(sandbox, 'mineffect')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  observe(dir)
  const body = writeSkillBody(dir, 'mineff')
  // Counters live outside the workspace: a sample that writes into the shared
  // workspace is state-contaminated (even in legacy mode) and would not reach
  // the min_effect gate this check is about.
  const baseCounter = path.join(sandbox, 'mineff-base.txt')
  const candCounter = path.join(sandbox, 'mineff-cand.txt')
  writeTask(dir, {
    id: 'rt-mineff',
    target: 'mineff',
    runs: 5,
    min_effect: 5,
    score: { type: 'number' },
    env: { NEBIS_TEST_BASE: baseCounter, NEBIS_TEST_CAND: candCounter },
    baseline: {
      cmd: `node -e "const fs=require('node:fs');const f=process.env.NEBIS_TEST_BASE;let n=0;try{n=Number(fs.readFileSync(f,'utf8'))||0}catch{};fs.writeFileSync(f,String(n+1));console.log(10+n%2)"`,
    },
    candidate: {
      cmd: `node -e "const fs=require('node:fs');const f=process.env.NEBIS_TEST_CAND;let n=0;try{n=Number(fs.readFileSync(f,'utf8'))||0}catch{};fs.writeFileSync(f,String(n+1));console.log(11+n%2)"`,
      artifact: '.nebis/replay/candidates/mineff.md',
    },
  })
  const recorded = JSON.parse(run(['replay', 'run', 'rt-mineff', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  if (recorded.verdict !== 'improved') throw new Error(`fixture is not improved: ${recorded.verdict}`)
  if (recorded.minEffect !== 5) throw new Error(`minEffect=${recorded.minEffect}`)
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-920', 'mineff', body, recorded.id)))
  const proposed = JSON.parse(run(['propose', '--file', file, '--json'], { cwd: dir }).stdout)
  // The legacy card still gets the old 2-SE verdict, but min_effect is checked
  // by classify, show and the gate alike; the proposal is escalated, not low.
  if (proposed.risk !== 'high') throw new Error(`risk=${proposed.risk} escalate=${JSON.stringify(proposed.escalate)}`)
  if (!(proposed.escalate ?? []).some((reason) => reason.startsWith('below-min-effect'))) {
    throw new Error(`escalate=${JSON.stringify(proposed.escalate)}`)
  }
  const blocked = run(['proposal', 'accept', 'p-20261201-920'], { cwd: dir, expectExit: 3 })
  if (!/below-min-effect/.test(blocked.stderr)) throw new Error(`accept did not name it: ${blocked.stderr}`)
  run(['proposal', 'accept', 'p-20261201-920', '--force'], { cwd: dir })
})

check('a correction the host wrote is counted apart from one a person made', () => {
  // Until 444f08e DSH delivered every context block as a `user/message`, so a
  // `Round 2/256 continue working` was recorded as the user objecting, under a
  // `source: plugin` record the gate treats as evidence. The adapter stopped
  // writing them; the rows already in the queue are an audit trail and are not
  // rewritten, so they are counted beside the real corrections instead.
  const dir = path.join(sandbox, 'hostinjected')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  run(['init', '--scope', 'user', '--json'], { cwd: dir })
  const queueDay = path.join(dir, '.nebis', 'queue', `${new Date().toISOString().slice(0, 10)}.jsonl`)
  fs.mkdirSync(path.dirname(queueDay), { recursive: true })
  const row = (session, refs, categories) =>
    JSON.stringify({
      ts: new Date().toISOString(),
      source: 'plugin',
      tool: 'deepseek-harness',
      session,
      outcome: 'success',
      signals: [{ type: 'S2', name: 'user_correction', count: 1, refs, categories }],
    })
  fs.writeFileSync(
    queueDay,
    [
      row('host-1', ['<goal_round> Objective: "x" Round: 2/256 Continue working'], { instruction: 1 }),
      row('host-2', ['<goal_complete> Objective: "y"'], { instruction: 1 }),
      row('host-3', ['<skill_content name="nebis-memory">'], { instruction: 1 }),
      row('host-4', ['Background subagent review finished and will do no further work'], {}),
      // A real correction: the pointer is what the person typed.
      row('real-1', ['不对，这里应该用 npm test'], { explicit: 1 }),
    ].join('\n') + '\n',
  )

  const report = JSON.parse(run(['report', '--json'], { cwd: dir }).stdout)
  if (report.capture.signals.S2 !== 5) throw new Error(`signals.S2=${report.capture.signals.S2}`)
  if (report.capture.corrections.explicit !== 1) throw new Error(`explicit=${report.capture.corrections.explicit}`)
})

check('a fixture proposal is counted apart from what the loop learned', () => {
  // A maintainer filing `no-project root test` to exercise the kernel made the
  // one store report two merges and three rollbacks, most of them probes. The
  // mark is explicit (`kind: 'fixture'`) because the store cannot tell a real
  // claim from a test one, and sniffing short session ids would also catch this
  // suite — every check here cites `session: 's'`.
  const dir = path.join(sandbox, 'fixtures')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  const file = (name) => path.join(dir, name)
  const write = (name, proposal) => {
    fs.writeFileSync(file(name), JSON.stringify(proposal))
    return run(['propose', '--file', file(name)], { cwd: dir })
  }
  write('real.json', {
    id: 'p-20261201-701',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    kind: 'rule',
    claim: 'The workspace test script is the one CI runs.',
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
  })
  write('probe.json', {
    id: 'p-20261201-702',
    scope: 'memory',
    action: 'add',
    target: 'memory.jsonl',
    confidence: 'high',
    kind: 'fixture',
    claim: 'no-project root test',
    evidence: [{ session: 's', step: 1, signal: 'S1' }],
  })
  run(['proposal', 'accept', 'p-20261201-701', '--force'], { cwd: dir })
  run(['proposal', 'rollback', 'p-20261201-701'], { cwd: dir })

  // The funnel is the place a reader judges the gate, so it excludes them too —
  // and names the count so the totals still reconcile.
  const report = JSON.parse(run(['report', '--json'], { cwd: dir }).stdout)
  if (report.gate.fixtures !== 1) throw new Error(`report.gate.fixtures=${report.gate.fixtures}`)
  if (report.gate.filed !== 1) throw new Error(`report.gate.filed=${report.gate.filed}`)
  if (!/1 fixture\(s\) not counted/.test(run(['report'], { cwd: dir }).stdout)) {
    throw new Error('report text does not name the fixture')
  }
})

check('a card whose baseline never scored does not pass the gate', () => {
  // The shape the README warns about, and the one this repo's own only skill was
  // adopted on: the baseline command reads a file that does not exist yet
  // (`cannot read …` → exit 1, 0/3), the candidate reads the answer (3/3). The
  // delta is a fact about the file, not about the change. The run still records
  // `improved` — the comparison did happen — and the run says `baselineUnscored`
  // so the gate can refuse it instead of trusting the verdict.
  const dir = path.join(sandbox, 'baselineunscored')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  allowLegacy(dir)
  const body = '---\nname: vacuous-probe\ndescription: x\n---\nreadme three words\n'
  fs.mkdirSync(path.join(dir, '.nebis', 'replay', 'candidates'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.nebis', 'replay', 'candidates', 'vacuous-probe.md'), body)
  fs.writeFileSync(path.join(dir, 'check.mjs'), [
    "import fs from 'node:fs'",
    'let body = \'\'',
    'try { body = fs.readFileSync(process.argv[2], \'utf8\') } catch { console.log(\'cannot read\'); process.exit(1) }',
    "console.log('3/3'); process.exit(0)",
    '',
  ].join('\n'))
  writeTask(dir, {
    id: 'rt-vacuous',
    target: 'vacuous-probe',
    runs: 3,
    score: { type: 'exit' },
    // The live skill, which does not exist yet — exactly the real card's mistake.
    baseline: { cmd: 'node check.mjs .nebis/skills/vacuous-probe/SKILL.md' },
    candidate: { cmd: 'node check.mjs .nebis/replay/candidates/vacuous-probe.md', artifact: '.nebis/replay/candidates/vacuous-probe.md' },
  })
  const recorded = JSON.parse(run(['replay', 'run', 'rt-vacuous', '--json', '--allow-unsafe-local'], { cwd: dir }).stdout)
  if (recorded.verdict !== 'improved') throw new Error(`verdict=${recorded.verdict}`)
  if (recorded.baselineUnscored !== true) throw new Error(`baselineUnscored not recorded: ${JSON.stringify(recorded)}`)

  run(['record', '--json', '--source', 'plugin'], {
    cwd: dir,
    input: JSON.stringify({ tool: 'claude-code', session: 'vacuous-s', outcome: 'failed', signals: [{ type: 'S1', name: 'x', count: 1 }] }),
  })
  const file = path.join(dir, 'p.json')
  // Evidence on an observed session, so the refusal under test is the gate's and
  // not the risk table's `evidence-not-observed`.
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...skillProposal('p-20261201-955', 'vacuous-probe', body, recorded.id),
      evidence: [{ session: 'vacuous-s', step: 1, signal: 'S1' }],
    }),
  )
  run(['propose', '--file', file], { cwd: dir })
  const refused = run(['proposal', 'accept', 'p-20261201-955'], { cwd: dir, expectExit: 3 })
  if (!/replay-baseline-unmeasured\(0\/3 passes\)/.test(refused.stderr)) {
    throw new Error(`a vacuous baseline cleared the gate: ${refused.stderr}`)
  }
  // `--force` still admits it, and the override is recorded — the same rule the
  // other measurement-shaped refusals follow.
  run(['proposal', 'accept', 'p-20261201-955', '--force'], { cwd: dir })
  const merged = JSON.parse(fs.readFileSync(path.join(dir, '.nebis', 'proposals', 'merged', 'p-20261201-955.json'), 'utf8'))
  if (!merged.forced) throw new Error('the forced merge was not recorded as forced')
  if (!(merged.overrode ?? []).some((reason) => /gate:replay-baseline-unmeasured/.test(reason))) {
    throw new Error(`the override does not name the rule it crossed: ${JSON.stringify(merged.overrode)}`)
  }
})

check('proposal show says a card measures nothing when both commands are the same', () => {
  const dir = path.join(sandbox, 'samecommand')
  fs.mkdirSync(dir)
  run(['init', '--json'], { cwd: dir })
  // A card that names an artifact and runs the same command for both sides is
  // refused before the replay starts: it is measuring one file with one program
  // twice, and calling the difference a measurement. That is a fact about the
  // card, so `replay run` says it rather than producing numbers.
  writeTask(dir, {
    id: 'rt-same',
    target: 'sameprobe',
    runs: 5,
    score: { type: 'number' },
    baseline: { cmd: 'echo 10' },
    candidate: { cmd: 'echo 10', artifact: '.nebis/replay/candidates/sameprobe.md' },
  })
  const refused = run(['replay', 'run', 'rt-same', '--json', '--allow-unsafe-local'], { cwd: dir, expectExit: 2 })
  if (!/same command/.test(refused.stderr)) throw new Error(`a tautological card was not refused: ${refused.stderr}`)
  // A card with no artifact is not claiming to measure a body, so it still runs;
  // `proposal show` keeps the shape hint for the runs an older kernel recorded.
  writeTask(dir, {
    id: 'rt-same',
    target: 'sameprobe',
    runs: 5,
    score: { type: 'number' },
    baseline: { cmd: 'echo 10' },
    candidate: { cmd: 'echo 10' },
  })
  // A run recorded by a kernel that predates the refusal, written by hand so the
  // hint still has a shape to describe.
  const runsDir = path.join(dir, '.nebis', 'replay', 'runs')
  fs.mkdirSync(runsDir, { recursive: true })
  fs.writeFileSync(
    path.join(runsDir, 'r-same-command01.json'),
    JSON.stringify({
      id: 'r-same-command01',
      task: 'rt-same',
      target: 'sameprobe',
      verdict: 'improved',
      runs: 5,
      delta: 0,
      sigma: 0,
      candidateHash: null,
      baseline: { cmd: 'echo 10' },
      candidate: { cmd: 'echo 10' },
    }),
  )
  const recorded = { id: 'r-same-command01' }
  const body = '---\nname: sameprobe\ndescription: x\n---\nb\n'
  const file = path.join(dir, 'p.json')
  fs.writeFileSync(file, JSON.stringify(skillProposal('p-20261201-921', 'sameprobe', body, recorded.id)))
  run(['propose', '--file', file], { cwd: dir })
  const shown = run(['proposal', 'show', 'p-20261201-921'], { cwd: dir }).stdout
  if (!/note: baseline and candidate are the same command/.test(shown)) {
    throw new Error(`no shape hint: ${shown}`)
  }
  const json = JSON.parse(run(['proposal', 'show', 'p-20261201-921', '--json'], { cwd: dir }).stdout)
  if (!Array.isArray(json.notes) || json.notes.length !== 1) throw new Error(`notes=${JSON.stringify(json.notes)}`)
})

check('usage --any-scope records each read in the store that holds the skill', () => {
  const home = path.join(sandbox, 'usagehome')
  const repo = path.join(sandbox, 'usagerepo')
  // A directory that is not a repository: the user store is the only store.
  const plain = path.join(sandbox, 'usageplain')
  for (const dir of [home, repo, plain]) fs.mkdirSync(dir, { recursive: true })
  const env = { ...process.env, HOME: home }
  run(['init', '--json'], { cwd: repo, env })
  run(['init', '--scope', 'user', '--json'], { cwd: repo, env })
  const skill = (root, name) => {
    const file = path.join(root, '.nebis', 'skills', name, 'SKILL.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: d\n---\nbody\n`)
  }
  skill(repo, 'project-only')
  skill(repo, 'both')
  skill(home, 'both')
  skill(home, 'user-only')
  const rows = (root) =>
    fs.existsSync(path.join(root, '.nebis', 'usage.jsonl'))
      ? fs.readFileSync(path.join(root, '.nebis', 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : []

  // Inside the project: the project's copy wins where both have the skill (it
  // is the one the host loads), a user-only skill falls back, and a name in
  // neither store is not a nebis item at all.
  const first = JSON.parse(
    run(['usage', 'skill', 'project-only', 'both', 'user-only', 'dsh-doc', 'Bad_Name', '--any-scope', '--session', 's-1', '--json'], {
      cwd: repo,
      env,
    }).stdout,
  )
  const landed = first.recorded.map((row) => `${row.name}:${row.scope}`).join(',')
  if (landed !== 'project-only:project,both:project,user-only:user') throw new Error(`recorded=${landed}`)
  if (first.recorded.some((row) => row.session !== 's-1' || row.kind !== 'skill')) {
    throw new Error(`row shape=${JSON.stringify(first.recorded)}`)
  }
  if (first.unknown.join(',') !== 'dsh-doc' || first.invalid.join(',') !== 'Bad_Name') {
    throw new Error(`unknown=${first.unknown} invalid=${first.invalid}`)
  }
  // The rows are the ones a person writes, in the files the readers already read.
  if (rows(repo).map((row) => row.name).join(',') !== 'project-only,both') throw new Error(`project rows=${JSON.stringify(rows(repo))}`)
  if (rows(home).map((row) => row.name).join(',') !== 'user-only') throw new Error(`user rows=${JSON.stringify(rows(home))}`)
  const report = JSON.parse(run(['report', '--json'], { cwd: repo, env }).stdout)
  if (report.consumption.skills.read !== 2) {
    throw new Error(`report skills.read=${report.consumption.skills.read}`)
  }

  // With no project store, the user store is first and the project-only skill is
  // simply not here — the kernel does not go looking for a repository.
  const second = JSON.parse(run(['usage', 'skill', 'both', 'project-only', '--any-scope', '--json'], { cwd: plain, env }).stdout)
  if (second.recorded.map((row) => `${row.name}:${row.scope}`).join(',') !== 'both:user') throw new Error(`plain recorded=${JSON.stringify(second.recorded)}`)
  if (second.unknown.join(',') !== 'project-only') throw new Error(`plain unknown=${second.unknown}`)

  // 宿主插件连出处一起写：没有 tool 和 source，这行读取永远进不了采纳证据。
  const hosted = JSON.parse(run(['usage', 'skill', 'both', '--any-scope', '--session', 's-2', '--tool', 'deepseek-harness',
    '--source', 'plugin', '--json'], { cwd: repo, env }).stdout)
  const hostedRow = hosted.recorded[0]
  if (hostedRow.tool !== 'deepseek-harness' || hostedRow.source !== 'plugin') {
    throw new Error(`hosted row=${JSON.stringify(hostedRow)}`)
  }
  // 没有会话就没有可核对的出处，工具和来源不单独写入。
  const anonymous = JSON.parse(run(['usage', 'skill', 'both', '--any-scope', '--tool', 'deepseek-harness',
    '--source', 'plugin', '--json'], { cwd: repo, env }).stdout)
  if (anonymous.recorded[0].tool !== undefined || anonymous.recorded[0].source !== undefined) {
    throw new Error(`anonymous row=${JSON.stringify(anonymous.recorded[0])}`)
  }
  // --delivery 只补任务/轮次引用，不再替调用方把工具写成 deepseek-harness。
  const delivered = JSON.parse(run(['usage', 'skill', 'both', '--any-scope', '--session', 's-4', '--tool', 'deepseek-harness',
    '--source', 'plugin', '--delivery', `turn-${'a'.repeat(24)}`, '--json'], { cwd: repo, env }).stdout).recorded[0]
  if (delivered.tool !== 'deepseek-harness' || delivered.turn !== 'a'.repeat(24)) {
    throw new Error(`delivery row=${JSON.stringify(delivered)}`)
  }
  const unnamed = JSON.parse(run(['usage', 'skill', 'both', '--any-scope', '--session', 's-5', '--source', 'plugin',
    '--delivery', `task-${'b'.repeat(24)}`, '--json'], { cwd: repo, env }).stdout).recorded[0]
  if (unnamed.tool !== undefined || unnamed.taskHash !== 'b'.repeat(24)) {
    throw new Error(`delivery without tool=${JSON.stringify(unnamed)}`)
  }
  // `native-hook` 只能由 `nebis hook` 写，人工调用不能自称宿主观测。
  run(['usage', 'skill', 'both', '--any-scope', '--session', 's-3', '--source', 'native-hook'], { cwd: repo, env, expectExit: 2 })
  run(['usage', 'skill', 'both', '--any-scope', '--session', 's-3', '--source', 'guess'], { cwd: repo, env, expectExit: 2 })

  // An explicit --scope is a constraint, not a preference: no fallback.
  const third = JSON.parse(run(['usage', 'skill', 'user-only', 'both', '--any-scope', '--scope', 'project', '--json'], { cwd: repo, env }).stdout)
  if (third.recorded.map((row) => `${row.name}:${row.scope}`).join(',') !== 'both:project') throw new Error(`scoped recorded=${JSON.stringify(third.recorded)}`)
  if (third.unknown.join(',') !== 'user-only') throw new Error(`scoped unknown=${third.unknown}`)

  // Nothing recorded is a failed call, not an empty success.
  const none = run(['usage', 'skill', 'dsh-doc', '--any-scope'], { cwd: repo, env, expectExit: 1 })
  if (!/not a store skill/.test(none.stdout)) throw new Error(`no reason printed: ${none.stdout}`)

  // One name without the flag is exactly what it was: strict, and it names the
  // scope that has it.
  const strict = run(['usage', 'skill', 'user-only'], { cwd: repo, env, expectExit: 2 })
  if (!/it is in user/.test(strict.stderr)) throw new Error(`strict error=${strict.stderr}`)
  // Several names without it is a bad invocation, not a silent first-only.
  run(['usage', 'skill', 'both', 'project-only'], { cwd: repo, env, expectExit: 2 })
  // The flag is for skill reads; a memory id names one item in one scope.
  run(['usage', 'memory', 'm-x', '--any-scope'], { cwd: repo, env, expectExit: 2 })
})


finish()
