import { parseArgs } from 'node:util'
import { oneLine } from './util.js'
import { commandFlagError } from './cli-flags.js'
import { HELP, HELP_SHORT } from './cli-help.js'
import { VERSION, die, dieBlock, out, reportCrash, resolvedScope, setJsonRequested } from './cli-core.js'
import { cmdProposal, cmdPropose } from './proposal.js'
import { LOCALES, normalizeLocale } from './locale.js'
import { cmdProvider, cmdPublish } from './publish.js'
import { cmdPull } from './pull.js'
import { cmdGaps } from './gaps.js'
import { cmdHealth } from './health.js'
import { cmdImprove } from './improve.js'
import { cmdDemo } from './demo.js'
import { cmdCorrections } from './corrections.js'
import { cmdPatterns } from './patterns.js'
import { cmdStale } from './stale.js'
import { cmdKnowledgeReview } from './knowledge-review.js'
import { cmdSkillAudit } from './skill-audit.js'
import { cmdSetup } from './setup.js'
import { cmdConflicts } from './conflicts.js'
import { cmdRecall } from './recall.js'
import { cmdRecurrence } from './recurrence.js'
import { cmdDoctor, cmdStatus, cmdAudit } from './inspect.js'
import { cmdExplain } from './explain.js'
import { cmdTrace } from './trace.js'
import { readStdin } from './cli-stdin.js'
import { cmdReflect, cmdReflectSubmit } from './commands-reflect.js'
import { cmdAdapters } from './commands-adapters.js'
import { cmdExport } from './commands-export.js'
import { cmdRecord, cmdHook, reportHookSkip } from './commands-hook.js'
import { cmdGc, cmdInit } from './commands-maintenance.js'
import { cmdBackup, cmdRestore } from './commands-backup.js'
import { cmdLedger } from './commands-ledger.js'
import { cmdReplay } from './commands-replay.js'
import { cmdSchedule } from './commands-schedule.js'
import { cmdSkills, cmdVersions, cmdPromote } from './commands-skills.js'
import { cmdSkillsGovernance } from './commands-skills-governance.js'
import { cmdUsage } from './commands-usage.js'
import type { CliFlags } from './types.js'
interface CommandGroup {
  status: string
  description: string
  commands: string[]
}

const COMMAND_GROUPS: Record<string, CommandGroup> = {
  asset: {
    status: 'active',
    description: 'Manage assets, proposals, skills, replay verification and quality checks.',
    commands: ['skills', 'knowledge', 'propose', 'proposal', 'replay', 'versions', 'gaps', 'health', 'conflicts', 'stale', 'corrections', 'improve', 'patterns', 'recurrence'],
  },
  remote: {
    status: 'active',
    description: 'Team and remote knowledge provider operations.',
    commands: ['provider', 'publish', 'pull', 'promote', 'team'],
  },
  ops: {
    status: 'active',
    description: 'Store initialization, adapter wiring, maintenance, audit, diagnostics and low-level hooks.',
    commands: ['init', 'adapters', 'doctor', 'gc', 'backup', 'restore', 'ledger', 'audit', 'schedule', 'trace', 'explain', 'report', 'usage', 'hook', 'record', 'reflect-submit'],
  },
}

/* ------------------------------------------------------------------ main */
function assertNoRepeatedFlags(argv: string[]) {
  const seen = new Map<string, string>()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    // Everything after `--` is positional text, not options.
    if (arg === '--') break
    if (typeof arg !== 'string' || !arg.startsWith('--')) continue
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (name === '-h' || name === '-v') continue
    const valued = !['--apply', '--write', '--uninstall', '--json', '--force', '--done', '--cancel', '--compact', '--check', '--preview', '--examples', '--draft', '--no-export', '--html', '--auto-recall', '--all', '--rollback', '--list', '--no-probe', '--verify', '--recover-tx', '--repair-ledger', '--abandon', '--strict', '--exact', '--skills', '--skill-admissions', '--any-scope', '--allow-unsafe-local', '--explain', '--provenance', '--sbom', '--apply-host-policy', '--help', '--version', '-h', '-v'].includes(name)
    if (!valued) continue
    const value = arg.includes('=') ? arg.slice(name.length + 1) : (argv[i + 1] ?? '')
    if (seen.has(name) && name !== '--changed' && name !== '--id') {
      throw new Error(`${name} was given twice (${seen.get(name)}, ${value}); pass it once`)
    }
    seen.set(name, value)
  }
}
/** The command a group path ends at (`ops hook` → `hook`). */
function leafCommand(command: string | undefined, args: string[]): string | undefined {
  let current = command
  let rest = args
  while (current !== undefined && Object.prototype.hasOwnProperty.call(COMMAND_GROUPS, current) && rest.length > 0) {
    current = rest[0]
    rest = rest.slice(1)
  }
  return current
}

/** A flag's value from raw argv, for the parse-failure path before `parse` succeeds. */
function rawFlagValue(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') break
    if (arg === name) {
      const next = argv[i + 1]
      return typeof next === 'string' && !next.startsWith('-') ? next : ''
    }
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
  }
  return undefined
}
interface ParsedCli {
  values: CliFlags
  positionals: string[]
}

export async function main(argv: string[] = process.argv.slice(2)) {
  function parse(strict: boolean): ParsedCli {
    return parseArgs({
      args: argv,
      strict,
      allowPositionals: true,
      options: {
        scope: { type: 'string' },
        tool: { type: 'string' },
        host: { type: 'string' },
        pack: { type: 'string' },
        out: { type: 'string' },
        source: { type: 'string' },
        days: { type: 'string' },
        locale: { type: 'string' },
        mode: { type: 'string' },
        kind: { type: 'string' },
        file: { type: 'string' },
        reason: { type: 'string' },
        command: { type: 'string' },
        apply: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        uninstall: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        'auto-recall': { type: 'boolean', default: false },
        'allow-unsafe-local': { type: 'boolean', default: false },
        preview: { type: 'boolean', default: false },
        html: { type: 'boolean', default: false },
        'review-token': { type: 'string' },
        dir: { type: 'string' },
        'trusted-policy-hash': { type: 'string' },
        changed: { type: 'string', multiple: true },
        skill: { type: 'string' },
        draft: { type: 'boolean' },
        'no-export': { type: 'boolean', default: false },
        title: { type: 'string' },
        before: { type: 'string' },
        after: { type: 'string' },
        when: { type: 'string' },
        'not-when': { type: 'string' },
        tags: { type: 'string' },
        aliases: { type: 'string' },
        'valid-until': { type: 'string' },
        ttl: { type: 'string' },
        action: { type: 'string' },
        id: { type: 'string', multiple: true },
        text: { type: 'string' },
        'reason-codes': { type: 'string' },
        context: { type: 'string' },
        'task-type': { type: 'string' },
        path: { type: 'string' },
        compact: { type: 'boolean', default: false },
        'expect-batch': { type: 'string' },
        'expect-attempt': { type: 'string' },
        check: { type: 'boolean' },
        done: { type: 'boolean', default: false },
        cancel: { type: 'boolean', default: false },
        all: { type: 'boolean', default: false },
        runs: { type: 'string' },
        examples: { type: 'boolean', default: false },
        restore: { type: 'string' },
        show: { type: 'string' },
        projects: { type: 'string' },
        session: { type: 'string' },
        delivery: { type: 'string' },
        'any-scope': { type: 'boolean', default: false },
        list: { type: 'boolean', default: false },
        limit: { type: 'string' },
        emit: { type: 'string' },
        job: { type: 'string' },
        rollback: { type: 'boolean' },
        'no-probe': { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        'recover-tx': { type: 'boolean', default: false },
        'repair-ledger': { type: 'boolean', default: false },
        abandon: { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
        in: { type: 'string' },
        checkpoint: { type: 'string' },
        'private-key': { type: 'string' },
        'public-key': { type: 'string' },
        'key-id': { type: 'string' },
        exact: { type: 'boolean', default: false },
        skills: { type: 'boolean', default: false },
        'skill-admissions': { type: 'boolean', default: false },
        preset: { type: 'string' },
        'policy-target': { type: 'string' },
        'apply-host-policy': { type: 'boolean', default: false },
        explain: { type: 'boolean', default: false },
        provenance: { type: 'boolean', default: false },
        sbom: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    }) as ParsedCli
  }

  let parsed: ParsedCli
  try {
    assertNoRepeatedFlags(argv)
    parsed = parse(true)
  } catch (err: unknown) {
    const lenient = parse(false).positionals
    const end = argv.indexOf('--')
    const json = argv.slice(0, end < 0 ? argv.length : end).includes('--json')
    // A parse failure still has to honour `--json` and `--locale`: the error
    // envelope and the language are part of the documented contract for every
    // failure, not only for failures after parsing succeeded.
    setJsonRequested(json, rawFlagValue(argv, '--locale'))
    if (leafCommand(lenient[0], lenient.slice(1)) === 'hook') return reportHookSkip(json, 'invalid-arguments')
    const message = err !== null && typeof err === 'object' ? (err as { message?: unknown }).message : undefined
    die(message, 2)
  }

  const flags = parsed.values
  setJsonRequested(flags.json, flags.locale)
  const [command, ...args] = parsed.positionals
  const leaf = leafCommand(command, args)

  if (flags.scope !== undefined && leaf !== 'hook') {
    if (flags.scope === 'team') die('the team source is read-only; nothing writes to it', 2)
    if (!['project', 'user'].includes(flags.scope)) die(`invalid --scope: ${flags.scope}`, 2)
  }
  if (flags.locale !== undefined && normalizeLocale(flags.locale) === null) {
    if (leaf === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(`invalid --locale: ${flags.locale} (known: ${LOCALES.join(', ')})`, 2)
  }
  const cwd = process.cwd()

  if (flags.version) return out(VERSION, flags.json, VERSION)
  if (flags.help || !command) {
    process.stdout.write(flags.all ? HELP : HELP_SHORT)
    return
  }

  try {
    await dispatch(command, flags, args, cwd)
  } catch (err: unknown) {
    reportCrash(err)
  }
}
async function dispatch(command: string, flags: CliFlags, args: string[], cwd: string): Promise<unknown> {
  const group = Object.prototype.hasOwnProperty.call(COMMAND_GROUPS, command) ? COMMAND_GROUPS[command] : undefined
  if (group) {
    const [sub, ...rest] = args
    if (!sub) {
      const payload = { group: command, status: group.status, description: group.description, commands: group.commands }
      const text = [
        `nebis ${command} (${group.status}) — ${group.description}`,
        '',
        'Subcommands:',
        ...group.commands.map((c) => `  nebis ${command} ${c}`),
      ].join('\n')
      return out(payload, flags.json, text)
    }
    if (!group.commands.includes(sub)) {
      die(`unknown ${command} subcommand: ${oneLine(sub)} (known: ${group.commands.join(', ')})`, 2)
    }
    if (command === 'remote' && sub === 'team') return (await import('./team-validate.js')).cmdRemoteTeam(flags, rest, cwd)
    if (command === 'ops' && sub === 'ledger') {
      const error = commandFlagError('ledger', flags, rest)
      if (error) die(error, 2)
      return cmdLedger(flags, rest, cwd)
    }
    if (command === 'ops' && (sub === 'backup' || sub === 'restore')) {
      const error = commandFlagError(sub, flags, rest)
      if (error) die(error, 2)
      return sub === 'backup' ? cmdBackup(flags, rest, cwd) : cmdRestore(flags, rest, cwd)
    }
    return dispatch(sub, flags, rest, cwd)
  }
  const error = commandFlagError(command, flags, args)
  if (error) {
    if (command === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(error, 2)
  }
  switch (command) {
    // Group names are intercepted by COMMAND_GROUPS above; kept here for static
    // command discovery in contract tests.
    case 'asset':
    case 'remote':
    case 'ops':
      return dispatch(command, flags, args, cwd)
    case 'today': {
      const { cmdToday } = await import('./today.js')
      return cmdToday(flags, args, cwd)
    }
    case 'knowledge':
      if (['govern', 'inspect'].includes(args[0])) {
        const { cmdGovern } = await import('./governance.js')
        return cmdGovern(flags, args, cwd, readStdin)
      }
      return cmdKnowledgeReview(flags, args, cwd)
    case 'demo':
      return cmdDemo(flags, args, cwd)
    case 'corrections':
      return cmdCorrections(flags, args, cwd, readStdin)
    case 'patterns':
      return cmdPatterns(flags, args, cwd)
    case 'stale':
      return cmdStale(flags, args, cwd)
    case 'setup':
      return cmdSetup(flags, args, cwd)
    case 'conflicts':
      return cmdConflicts(flags, args, cwd)
    case 'ui': {
      const { cmdUi } = await import('./assets-ui.js')
      return cmdUi(flags, args, cwd)
    }
    case 'add': {
      const { cmdAdd } = await import('./add.js')
      return cmdAdd(flags, args, cwd, readStdin)
    }
    case 'import': {
      const { cmdImport } = await import('./import.js')
      return cmdImport(flags, args, cwd, readStdin)
    }
    case 'mcp': {
      const { cmdMcp } = await import('./mcp.js')
      return cmdMcp(flags, args, cwd)
    }
    case 'gaps':
      return cmdGaps(flags, args, cwd)
    case 'health':
      return cmdHealth(flags, args, cwd)
    case 'improve':
      return cmdImprove(flags, args, cwd)
    case 'recurrence':
      return cmdRecurrence(flags, args, cwd)
    case 'recall':
      return cmdRecall(flags, args, cwd)
    case 'init':
      return cmdInit(flags, cwd)
    case 'record':
      return cmdRecord(flags, cwd)
    case 'hook':
      return cmdHook(flags, cwd)
    case 'reflect':
      return cmdReflect(flags, cwd)
    case 'reflect-submit':
      return cmdReflectSubmit(flags, args, cwd)
    case 'replay':
      return cmdReplay(flags, args, cwd)
    case 'status':
      return cmdStatus(flags, cwd)
    case 'doctor':
      return cmdDoctor(flags, cwd)
    case 'adapters':
      return cmdAdapters(flags, cwd)
    case 'export':
      return cmdExport(flags, cwd)
    case 'gc':
      return cmdGc(flags, cwd)
    case 'schedule':
      return cmdSchedule(flags, cwd)
    case 'usage':
      return cmdUsage(flags, args, cwd)
    case 'audit':
      return cmdAudit(flags, cwd)
    case 'report': {
      const { cmdReport } = await import('./report.js')
      return cmdReport(flags, cwd)
    }
    case 'trace':
      return cmdTrace(flags, args, cwd)
    case 'explain':
      return cmdExplain(flags, args, cwd)
    case 'promote':
      return cmdPromote(flags, cwd)
    case 'propose':
      return cmdPropose(flags, args, cwd)
    case 'proposal':
      return cmdProposal(flags, args, cwd)
    case 'skills':
      if (['pin', 'unpin', 'verify', 'quarantine', 'unquarantine', 'ingest', 'draft-caps', 'rollback', 'forensics'].includes(args[0])) return cmdSkillsGovernance(flags, args, cwd)
      if (args.length) return cmdSkillAudit(flags, args, cwd)
      if (flags.dir !== undefined) die('--dir requires skills audit, overlap or optimize', 2)
      return cmdSkills(flags, cwd)
    case 'versions':
      return cmdVersions(flags, args, cwd)
    case 'provider':
      return cmdProvider(flags, args, cwd)
    case 'publish':
      return cmdPublish(flags, args, cwd)
    case 'pull':
      return cmdPull(flags, args, cwd)
    default:
      dieBlock(`unknown command: ${oneLine(command)}\n\n${HELP}`, 2)
  }
}
