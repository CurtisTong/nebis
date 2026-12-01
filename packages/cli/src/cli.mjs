import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { allAdapters, getAdapter, inspectAll } from './adapters.mjs'
import { applyPlan, formatPlan, planUnwiring, planWiring } from './wire.mjs'
import { RecordError, decideTrigger, isLearnable, normalize, summarize } from './record.mjs'
import { RiskError, classify, passesGate, validateBudget } from './risk.mjs'
import { defaultWriteScope, resolveConfig, resolutionOrder } from './scope.mjs'
import {
  appendMemory,
  appendQueue,
  bumpCounter,
  initScope,
  layout,
  listProposals,
  listSkills,
  moveProposal,
  readCounter,
  readMemory,
  readQueue,
  resetCounter,
  skillVersions,
  writeProposal,
  writeSkill,
} from './store.mjs'
import { exists, readJson, today, writeJson } from './util.mjs'

const KERNEL_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const KERNEL_PKG = readJson(path.join(KERNEL_ROOT, 'package.json'), {})
const VERSION = KERNEL_PKG.version ?? '0.0.0'

const HELP = `nebis ${VERSION} — a self-iterating loop for AI coding agents

Usage: nebis <command> [options]

  init                    create the store for a scope (default: project)
  record                  read a normalized record on stdin, queue it, decide trigger
  status                  show resolved scopes, config and counter
  doctor                  check every adapter's real activation state
  adapters                list adapters and their capability tier
  adapters --apply        show what hook wiring would change (dry run)
  adapters --apply --write  write the hook entries (leaves a .bak backup)
  adapters --uninstall    remove the hook entries again
  proposal list           list pending proposals
  proposal accept <id>    apply a pending proposal (low risk only, gate enforced)
  proposal reject <id>    reject with a reason
  proposal rollback <id>  roll back an applied proposal
  skills                  list skills across scopes
  versions <skill>        list stored versions of a skill

Options:
  --scope <project|user>  which state root to act on
  --apply                 with adapters: plan hook wiring
  --write                 with --apply: actually write (default is dry run)
  --uninstall             remove the nebis hook entries instead of adding them
  --command <cmd>         override the hook command (default: nebis record ...)
  --tool <id>             adapter id (claude-code, codex, cursor, zcode, opencode, deepseek-harness)
  --json                  machine-readable output
  -h, --help
  -v, --version
`

function die(message, code = 1) {
  process.stderr.write(`nebis: ${message}\n`)
  process.exit(code)
}

function out(value, asJson, raw) {
  if (asJson) process.stdout.write(JSON.stringify(value, null, 2) + '\n')
  else process.stdout.write((raw ?? JSON.stringify(value, null, 2)) + '\n')
}

async function readStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').trim()
}

/** A hook whose command is not on PATH fails silently — the exact failure
 *  mode this tool exists to make visible. */
function resolveOnPath(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      /* keep looking */
    }
  }
  return null
}

function resolvedScope(flags, cwd) {
  if (flags.scope) {
    if (!['project', 'user'].includes(flags.scope)) die(`invalid --scope: ${flags.scope}`)
    return flags.scope
  }
  return defaultWriteScope({ cwd })
}

/* -------------------------------------------------------------- commands */

function cmdInit(flags, cwd) {
  // `init` creates a store, so it defaults to project rather than following
  // the write heuristic (which would look for an already-initialised root).
  const scope = flags.scope ?? 'project'
  if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`)
  const { created, root } = initScope(scope, { cwd })
  out({ scope, root, created }, flags.json, `${created ? 'created' : 'exists'}  ${scope}  ${root}`)
}

async function cmdRecord(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const adapter = flags.tool ? getAdapter(flags.tool, { cwd, kernelRoot: KERNEL_ROOT }) : null
  if (flags.tool && !adapter)
    die(`unknown --tool: ${flags.tool} (known: ${allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => a.id).join(', ')})`)

  const text = await readStdin()
  if (!text) die('record expects a JSON object on stdin')

  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    die('stdin is not valid JSON')
  }

  let record
  try {
    record = normalize(raw, { tool: adapter?.id ?? 'unknown', cwd })
  } catch (err) {
    if (err instanceof RecordError) die(err.message, 2)
    throw err
  }
  record.project = record.project ?? path.basename(cwd)

  appendQueue(scope, record, { cwd })
  const before = readCounter(scope, { cwd })
  const counter = bumpCounter(scope, { cwd })

  const since = new Date(before.since ?? 0).getTime()
  const windowRecords = readQueue(scope, today(), { cwd }).filter(
    (r) => new Date(r.ts).getTime() >= since,
  )
  const hasLearnableInWindow = windowRecords.some(isLearnable)

  const decision = decideTrigger(record, before, { hasLearnableInWindow })

  const result = {
    queued: true,
    scope,
    summary: summarize(record),
    reflect: decision.reflect,
    reason: decision.reason,
    counter: decision.counter,
  }
  if (decision.reflect || decision.reset) resetCounter(scope, { cwd })
  out(result, flags.json, `queued  ${result.summary}  ->  reflect=${result.reflect} (${result.reason})`)
}

function cmdStatus(flags, cwd) {
  const config = resolveConfig({ cwd })
  const scopes = resolutionOrder({ cwd }).map(({ scope, root }) => ({
    scope,
    root,
    exists: exists(root),
    skills: listSkills(scope, { cwd }).length,
    memory: readMemory(scope, { cwd }).length,
  }))
  const payload = { version: VERSION, scopes, counter: readCounter('project', { cwd }), config }
  out(
    payload,
    flags.json,
    [
      `nebis ${VERSION}`,
      '',
      ...scopes.map(
        (s) => `${s.exists ? '*' : ' '} ${s.scope.padEnd(8)} ${s.root}  skills=${s.skills} memory=${s.memory}`,
      ),
      '',
      `counter: ${payload.counter.n} task(s) since last reflection`,
    ].join('\n'),
  )
}

function cmdDoctor(flags, cwd) {
  const reports = inspectAll({ cwd, kernelRoot: KERNEL_ROOT })
  const queueByTool = {}
  for (const dir of [layout('project', { cwd }).queue, layout('user', { cwd }).queue]) {
    if (!exists(dir)) continue
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
      for (const rec of readQueue('project', file.replace(/\.jsonl$/, ''), { cwd })) {
        queueByTool[rec.tool] = (queueByTool[rec.tool] ?? 0) + 1
      }
    }
  }

  const rows = reports.map((r) => ({
    ...r,
    recorded: queueByTool[r.id] ?? 0,
    verdict: r.status === 'configured' ? (queueByTool[r.id] ? 'live' : 'configured-never-triggered') : r.status,
  }))

  const kernelOnPath = resolveOnPath('nebis')
  const pluginMissing = rows.filter((r) => r.status === 'plugin-not-installed')
  const neverTriggered = rows.filter((r) => r.verdict === 'configured-never-triggered')

  const asText = [
    `nebis ${VERSION}  (kernel @nebis/cli)`,
    kernelOnPath
      ? `binary on PATH: ${kernelOnPath}`
      : 'binary on PATH: NOT FOUND — every hook below would fail silently',
    '',
    'adapter            tier  source    pkg version  status',
    ...rows.map(
      (r) =>
        `${r.label.padEnd(18)} ${r.tier.padEnd(5)} ${r.source.padEnd(9)} ${(r.packageVersion ?? '-').padEnd(12)} ${r.verdict}`,
    ),
    '',
    ...(pluginMissing.length > 0
      ? [
          'missing adapter packages:',
          ...pluginMissing.map((r) => `  ${r.label}: npm i -D ${r.packageName ?? '@nebis/<adapter>'}`),
          '',
        ]
      : []),
    ...(neverTriggered.length > 0
      ? [
          'WARNING — configured but never triggered. This is a defect, not a success:',
          ...neverTriggered.map((r) => `  ${r.label}`),
          '',
        ]
      : []),
    ...rows
      .filter((r) => r.notes.length > 0 || r.status !== 'configured')
      .flatMap((r) => [`${r.label}:`, ...r.notes.map((n) => `  - ${n}`), ...(r.resume ? [`  resume: ${r.resume}`] : [])]),
  ].join('\n')

  out(
    {
      kernel: {
        version: VERSION,
        package: '@nebis/cli',
        onPath: kernelOnPath,
        // Hooks invoke `nebis record`; if that does not resolve, the loop is
        // dead and every adapter reports configured-never-triggered forever.
        pathWarning: kernelOnPath ? null : 'nebis is not on PATH — hooks will fail silently',
      },
      adapters: rows,
      queueByTool,
      defects: { pluginNotInstalled: pluginMissing.map((r) => r.id), configuredNeverTriggered: neverTriggered.map((r) => r.id) },
    },
    flags.json,
    asText,
  )
}

function cmdAdapters(flags, cwd) {
  const adapters = allAdapters({ cwd, kernelRoot: KERNEL_ROOT })

  if (flags.apply || flags.uninstall) {
    const selected = flags.tool
      ? adapters.filter((a) => a.id === flags.tool || a.label === flags.tool)
      : adapters
    if (selected.length === 0) die(`unknown --tool: ${flags.tool}`)

    // Hooks are a personal tool preference, not a project asset. Defaulting to
    // the user scope keeps `--apply` from silently editing a config that gets
    // committed and forced on the rest of the team.
    const scope = flags.scope ?? 'user'
    if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`)
    const home = os.homedir()

    const plans = selected.map((a) =>
      flags.uninstall
        ? planUnwiring(a, { cwd, home, scope })
        : planWiring(a, { cwd, home, scope, command: flags.command }),
    )
    const results = plans.map((plan) => applyPlan(plan, { write: flags.write }))

    const changed = results.filter((r) => r.action === 'create' || r.action === 'update')
    const errors = results.filter((r) => r.action === 'error')

    const verb = flags.uninstall ? 'unwiring' : 'wiring'
    const lines = [
      flags.write ? `${verb} hooks (files written)` : `${verb} plan (dry run — add --write to apply)`,
      `scope: ${scope}`,
      '',
      ...results.map(formatPlan),
      '',
      changed.length === 0
        ? 'nothing to change.'
        : flags.write
          ? `${changed.length} file(s) written; a .nebis-<ts>.bak backup was left beside each.`
          : `${changed.length} file(s) would change. Re-run with --write to apply.`,
    ]
    if (errors.length > 0) lines.push('', `${errors.length} adapter(s) refused — see the reason above.`)
    const backups = results.filter((r) => r.backup).map((r) => r.backup)
    if (backups.length > 0) lines.push('', ...backups.map((b) => `backup: ${b}`))

    out(
      {
        scope,
        dryRun: !flags.write,
        uninstall: Boolean(flags.uninstall),
        plans: results.map((r) => ({
          id: r.id,
          action: r.action,
          file: r.file ?? null,
          command: r.command ?? null,
          reason: r.reason ?? null,
          verified: r.verified ?? null,
          applied: r.applied ?? false,
          backup: r.backup ?? null,
        })),
      },
      flags.json,
      lines.join('\n'),
    )
    return
  }

  const rows = allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => ({
    id: a.id,
    label: a.label,
    tier: a.tier,
    mechanism: a.mechanism,
    source: a.source,
    package: a.packageName,
    version: a.packageVersion,
    resume: a.resume,
  }))
  out(
    rows,
    flags.json,
    [
      'id                  tier  mechanism  source    pkg version',
      ...rows.map(
        (r) =>
          `${r.id.padEnd(20)} ${r.tier.padEnd(5)} ${r.mechanism.padEnd(10)} ${r.source.padEnd(9)} ${(r.version ?? '-').padEnd(10)} ${r.resume ?? ''}`,
      ),
      '',
      'run `nebis adapters --apply` to see what wiring would change',
    ].join('\n'),
  )
}

function cmdProposal(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const action = args[0] ?? 'list'
  const id = args[1]

  if (action === 'list') {
    const pending = listProposals(scope, 'pending', { cwd })
    const merged = listProposals(scope, 'merged', { cwd })
    out(
      { pending, merged },
      flags.json,
      [
        `pending (${pending.length})`,
        ...pending.map((p) => `  ${p.id}  ${p.risk.padEnd(4)}  ${p.scope}/${p.action}  ${p.target}  ${p.claim ?? ''}`),
        '',
        `merged (${merged.length})`,
        ...merged.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
      ].join('\n'),
    )
    return
  }

  if (!id) die(`proposal ${action} requires an id`)

  if (action === 'accept') {
    const proposal = listProposals(scope, 'pending', { cwd }).find((p) => p.id === id)
    if (!proposal) die(`no pending proposal ${id}`)

    let risk
    try {
      risk = classify(proposal)
    } catch (err) {
      if (err instanceof RiskError) {
        moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
        die(`${id} rejected: ${err.message}`, 3)
      }
      throw err
    }
    if (risk.risk === 'high' && !flags.force) {
      die(`${id} is high risk (${risk.escalate.join(', ') || 'rule'}) — needs a human; re-run with --force after reviewing`, 3)
    }
    const gate = passesGate(proposal)
    if (!gate.pass && !flags.force) die(`${id} blocked by replay gate: ${gate.reason}`, 3)

    if (proposal.scope === 'skill') {
      const text = proposal.patch?.after
      if (!text) die(`${id} has no patch.after to apply`)
      writeSkill(scope, proposal.target, text, { reason: `proposal:${id}` }, { cwd })
    } else if (proposal.scope === 'memory') {
      appendMemory(scope, { claim: proposal.claim, evidence: proposal.evidence, status: 'merged' }, { cwd })
    } else {
      die(`${id}: preset changes are never applied by the kernel — edit the profile yourself`, 4)
    }

    moveProposal(scope, id, 'pending', 'merged', { reason: 'accepted', risk: risk.risk }, { cwd })
    out({ id, applied: true, risk: risk.risk }, flags.json, `${id} applied (${risk.risk})`)
    return
  }

  if (action === 'reject') {
    const reason = flags.reason ?? 'manual'
    const moved = moveProposal(scope, id, 'pending', 'rejected', { reason }, { cwd })
    if (!moved) die(`no pending proposal ${id}`)
    out({ id, rejected: true, reason }, flags.json, `${id} rejected (${reason})`)
    return
  }

  if (action === 'rollback') {
    const merged = listProposals(scope, 'merged', { cwd }).find((p) => p.id === id)
    if (!merged) die(`no merged proposal ${id}`)
    moveProposal(scope, id, 'merged', 'rolled_back', { reason: flags.reason ?? 'manual' }, { cwd })
    out({ id, rolledBack: true }, flags.json, `${id} rolled back — restore the prior version from the versions/ directory`)
    return
  }

  die(`unknown proposal action: ${action}`)
}

function cmdPropose(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const text = flags.file ? fs.readFileSync(flags.file, 'utf8') : null
  if (!text) die('propose expects --file <path> (a proposal JSON written by the reflecting agent)')
  const proposal = JSON.parse(text)
  if (!proposal.id || !proposal.scope || !proposal.action) die('proposal needs id, scope, action')
  if (!Array.isArray(proposal.evidence) || proposal.evidence.length === 0) {
    die('proposal has no evidence — proposals without evidence are discarded by rule', 3)
  }
  let risk
  try {
    risk = classify(proposal)
  } catch (err) {
    if (err instanceof RiskError) die(err.message, 3)
    throw err
  }
  const saved = writeProposal(scope, { ...proposal, risk: risk.risk, escalate: risk.escalate }, { cwd })
  out(saved, flags.json, `${saved.id}  ${saved.risk}  ${saved.scope}/${saved.action}  ${saved.target}`)
}

function cmdSkills(flags, cwd) {
  const rows = resolutionOrder({ cwd }).map(({ scope }) => ({ scope, skills: listSkills(scope, { cwd }) }))
  out(
    rows,
    flags.json,
    rows.map((r) => `${r.scope.padEnd(8)} ${r.skills.length ? r.skills.join(', ') : '(none)'}`).join('\n'),
  )
}

function cmdVersions(flags, args, cwd) {
  const scope = resolvedScope(flags, cwd)
  const name = args[0]
  if (!name) die('versions requires a skill name')
  const rows = skillVersions(scope, name, { cwd })
  out(rows, flags.json, rows.map((r) => `${r.hash}  ${r.file}`).join('\n') || `no stored versions for ${name}`)
}

/* ------------------------------------------------------------------ main */

export async function main(argv = process.argv.slice(2)) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        scope: { type: 'string' },
        tool: { type: 'string' },
        file: { type: 'string' },
        reason: { type: 'string' },
        command: { type: 'string' },
        apply: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        uninstall: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    })
  } catch (err) {
    die(err.message, 2)
  }

  const flags = parsed.values
  const [command, ...args] = parsed.positionals
  const cwd = process.cwd()

  if (flags.version) return out(VERSION, flags.json, VERSION)
  if (flags.help || !command) {
    process.stdout.write(HELP)
    return
  }

  switch (command) {
    case 'init':
      return cmdInit(flags, cwd)
    case 'record':
      return cmdRecord(flags, cwd)
    case 'status':
      return cmdStatus(flags, cwd)
    case 'doctor':
      return cmdDoctor(flags, cwd)
    case 'adapters':
      return cmdAdapters(flags, cwd)
    case 'propose':
      return cmdPropose(flags, args, cwd)
    case 'proposal':
      return cmdProposal(flags, args, cwd)
    case 'skills':
      return cmdSkills(flags, cwd)
    case 'versions':
      return cmdVersions(flags, args, cwd)
    default:
      die(`unknown command: ${command}\n\n${HELP}`, 2)
  }
}
