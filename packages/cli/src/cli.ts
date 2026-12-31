import { parseArgs } from 'node:util'
import { oneLine } from './util.js'
import { commandFlagError } from './cli-flags.js'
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
import { cmdUsage } from './commands-usage.js'
import type { CliFlags } from './types.js'
const HELP_SHORT = `nebis ${VERSION}: a local, auditable supply-chain and adoption gate for Agent Skills and rules

Usage: nebis <command> [options]

Core commands:
  add <text…>             record a rule or skill (--skill) and apply it right away
  today                   show pending proposals, repeated corrections and review items
  recall <text…>          search local rules and skill descriptions
  status                  show active scopes, counts and pending batches
  ui [--write]            open/save the offline AI asset library page (--examples)
  import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
  reflect                 open or inspect the pending reflection batch
  proposal list|show|accept  review and adopt pending proposals
  export [--write]        export active rules and skills into host directories
  setup [--tool <id>]     connect a host (claude-code, codex, zcode, etc.)
  mcp [--scope|--host|--list|--examples] run the stdio MCP server (recall, capture, list_assets)
  demo [--mode loop|team] try the learning loop or signed team supply-chain gate in a temp dir

Command groups:
  asset <cmd>             skills, knowledge, proposal, replay, versions, gaps, health
  remote <cmd>            provider, publish, pull, promote, team
  ops <cmd>               init, adapters, doctor, gc, backup, restore, ledger, audit, schedule, trace, explain, report, hook

Run \`nebis --help --all\` to list all top-level commands and every flag.
`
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

const HELP = `nebis ${VERSION}: a local, auditable supply-chain and adoption gate for Agent Skills and rules

Usage: nebis <command> [options]

  asset <cmd>             group: skills, knowledge, proposal, replay, quality checks
  remote <cmd>            group: provider, publish, pull, promote, team
  ops <cmd>               group: init, adapters, doctor, gc, backup, restore, ledger, audit, schedule, report, hook

  init                    create the store for a scope (default: project)
  ops backup [dir]        preview or create a store backup outside the store (--write)
  ops restore <dir>       preview or restore a store backup (--write, --exact)
  ops ledger checkpoint create|sign|verify  external Ed25519 checkpoint for the ledger chain
  add <text…>             record a rule or skill (--skill), accept and export it (--draft, --no-export)
  hook --tool <id>        translate a native tool hook payload from stdin, queue it
  record                  read a normalized record on stdin, queue it, decide trigger
  setup [--tool <id>]     auto-detect a unique host or preview install or upgrade for zcode, claude-code or codex (project by default)
  setup --uninstall       preview removal of managed commands, --write applies it
  setup --tool <id> --write  initialize storage and apply the reviewed hooks
  conflicts               check active rules for incompatible requirements (read-only)
  recall <text…>          find relevant local memory and skill descriptions (read-only)
  reflect --compact       only learnable records, once, with batch counts
  reflect                 show the durable reflection batch (creates one if due)
  reflect --done          mark the open batch consumed
  reflect --cancel        discard the open batch
  reflect-submit          submit memory drafts from stdin and close the matching batch
  propose --file <path>   file a proposal written from a reflection batch
  replay                  list replay tasks and recorded runs
  replay --examples       print starter task cards (never writes them)
  replay run <task>       execute baseline/candidate runs and record a run
  replay show <run>       show a recorded run
  status                  show resolved scopes, config and counter
  doctor [--recover-tx]   check adapter/store state, quarantine a stuck tx journal (--write)
  doctor --skills         include the per-skill trust report (signature, digest, policy, frontmatter, static findings)
  doctor --repair-ledger  preview or repair a torn ledger.jsonl tail (--write)
  adapters                list adapters and their capability tier
  adapters --apply        show what hook wiring would change (dry run)
  adapters --apply --write  write the hook entries (leaves a .bak backup)
  adapters --uninstall    remove the hook entries again
  export                  show what skill export would change (dry run)
  export --write          symlink store skills into tool dirs + generate nebis-memory
  export --uninstall      remove the exported symlinks again
  export --pack <host>    package uploadable skills (currently workbuddy; --skill, --out, --write)
  ui [--write]            summarize or save the offline AI asset library page (--html, --examples)
  import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
  mcp [--scope project|user] [--host <id>] run the stdio MCP server (recall, capture, list_assets; --examples for WorkBuddy setup)
  gc                      plan history retention (dry run)
  gc --write              remove old queue/versions/replay/batches/reports
  schedule                print the external daily/weekly/audit scheduler plan
  schedule --emit cron    print a crontab block to stdout (never installs it)
  usage [skill|memory|proposal] <name>  record that a merged item was read
  usage skill <name…> --any-scope  record skill reads in whichever store holds each skill (adapters)
  audit                   report merged items older than the T+7 window without usage
  gaps                    find repeated failure and correction evidence (default 30 days)
  health                  prioritize skills for review using session evidence (default 30 days)
  improve [skill]         suggest edits and checks for repeated post-read failures
  today                   show pending proposals, repeated corrections and knowledge review actions
  knowledge inspect       read selected local versions by IDs from stdin
  knowledge govern        preview versioned changes from stdin, --write requires reviewToken
  knowledge [--days <n>]  review knowledge versions, recurring issues and skill changes
  stale                   review possibly outdated guidance without changing it
  corrections             check repeated explicit corrections and follow-up tasks
  corrections review      preview a JSON decision from stdin, --write requires reviewToken
  patterns                review likely common causes across sessions
  demo                    try a complete example in a temporary store
  recurrence <id>         compare matching signals before and after a proposal was applied
  report                  the loop as one funnel, and the gate's refusals by kind (read-only)
  trace <id|skill|session>  one causal chain: observation -> proposal -> merge -> reads
  explain <code|proposal>  what one refusal means, or why one proposal is not moving
  pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
  promote --projects <a,b>  promote claims seen in >=2 project stores to user scope
  proposal list           pending, merged, rejected and rolled-back proposals
  proposal show <id>      show one proposal for review
  proposal accept <id>    apply a pending proposal (low risk only, gate enforced)
  proposal accept --all   review eligible proposals, confirm once, apply and export (interactive; no --force)
  proposal reject <id>    reject with a reason
  proposal rollback <id>  roll back an applied proposal
  proposal verify <id>    recompute the proposal/evidence digest against the ledger
  skills                  list skills across scopes
  skills audit|overlap|optimize  inspect skill costs, shared triggers and review priorities
  versions <skill>        list stored versions of a skill
  versions <skill> --restore <hash>  restore a stored version
  versions <skill> --show <hash>     print a stored version's body (read-only)
  provider list           the configured remote provider and whether this machine can write
  provider doctor [name]  check the configured provider's prerequisites, read-only
  publish plan            what could be published: kind, hash, slug, policy, risk
  publish <proposal-id>   show the plan for one approved proposal (writes nothing)
  publish <id> --write    publish it through the configured provider, then verify by query
  publish all [--write]   publish every eligible item that is not published yet (never overrides)
  publish status [--verify]  local publish jobs; --verify re-reads the team brain
  publish retry [--all]   retry jobs whose failure was believed temporary
  publish withdraw <id>   mark a page for removal; the platform has no delete path
  remote team policy-hash|validate  canonical policy SHA-256 / CI validation of a team repo

Options:
  --scope <project|user>  which state root to act on
  --auto-recall           with adapters --apply --tool <id>: add task hooks (adapter-declared support)
  --apply                 with adapters: plan hook wiring
  --write                 with --apply: actually write (default is dry run)
  --uninstall             remove the nebis hook entries instead of adding them
  --command <cmd>         override the hook command (default: nebis hook --tool ...);
                          taken verbatim, so a path with spaces must be quoted
  --tool <id>             adapter id (claude-code, codex, cursor, zcode, opencode, deepseek-harness, workbuddy)
  --mode <loop|team>      with demo: run the learning loop (default) or signed team supply-chain gate demo
  --host <id>             with mcp: default source host for capture (default mcp; workbuddy recommended for WorkBuddy)
  --pack <host>           with export: write uploadable skill packs for a host (currently workbuddy)
  --out <dir>             with export --pack: output directory (default <store>/exports/<host>);
                          with ops ledger checkpoint create|sign: output file outside the store
  --source <id>           with record: native-hook, plugin or agent (default: agent);
                          with usage: plugin or agent, and only beside --session
  --all                   with export: every known skill target, not just detected ones
  --runs <n>              with replay run: executions per variant (3..10, default 3); --allow-unsafe-local permits unisolated host shell
  --examples              with replay, ui or mcp: print examples without writing files
  --restore <hash>        with versions: restore a 12-char version hash
  --no-probe              with provider doctor: read local files, skip the team query
  --verify                with publish status: ask the team brain whether each page is still there
  --recover-tx            with doctor: preview or quarantine (--write) a stuck/corrupted transaction journal
  --repair-ledger         with doctor: preview or repair (--write) a torn ledger.jsonl final line
  --abandon               with doctor --recover-tx: discard a VALID journal without recovery (may leave partial store state)
  --strict                with doctor: exit non-zero when Store↔Ledger reconciliation reports drift
  --in <path>             with ops ledger checkpoint sign: checkpoint JSON to sign
  --checkpoint <path>     with ops ledger checkpoint verify: checkpoint JSON to verify
  --private-key <pem>     with ops ledger checkpoint sign: Ed25519 private key (read only; never written to the store)
  --public-key <pem>      with ops ledger checkpoint verify: trusted Ed25519 public key
  --key-id <id>           with ops ledger checkpoint: key identifier
  --exact                 with ops restore: quarantine extra files not in the backup into .restore-quarantine/
  --skills                with doctor: include the per-skill trust report (JSON and text)
  --skill-admissions      with report: include the offline skill admission audit from ledger.jsonl
  --show <hash>           with gaps: show up to 3 local session references
                          with versions: print a stored version's body without applying it
  --projects <a,b>        with promote: comma-separated project roots
  --session <id>          with usage: session id to attach
  --delivery <digest>     with usage skill --any-scope: task- or turn-digest reference to attach
  --any-scope             with usage skill: record each read in whichever store holds the skill;
                          pass --tool and --source so the row can count as host evidence
  --list                  with pull or mcp: list recent remote pages or MCP tools
  --review-token <hash>   require an unchanged proposal accept <id> snapshot
  --dir <path>            with skills: extra audit dir; with remote team: team repo root (default NEBIS_TEAM_DIR/cwd)
  --trusted-policy-hash <hex>  with remote team validate: expected policy SHA-256 (or NEBIS_TRUSTED_POLICY_HASH)
  --changed <paths>       with remote team validate: comma-separated or repeated changed paths
  --allow-unsafe-local    with replay run: permit an unisolated local shell
  --skill <name>          select a skill for improve, add or export --pack
  --draft                 request a change draft (improve, import, add)
  --task-type <type>      with recall --preview: simple-qa, bugfix, complex-dev, default or auto
  --path <files>          with recall: comma-separated file paths for applicability filtering
  --preview               with recall: explain selection and skips without recording exposure
  --html                  with ui: render offline HTML (add --write to save a copy)
  --limit <n>             with recall or gaps: top matches (1..50, defaults 3 and 10)
                          with pull: how many hits or pages to ask for (1..50, default 10)
  --days <n>              with report, recurrence, health, gaps, stale or knowledge: window
  --write                 with report: write a self-contained HTML copy into reports/ and print its path
  --locale <en|zh>        with setup, status, doctor, today, ui and report: output language
  --kind <proposal|skill|session>  with trace: what the ref is, when it is not obvious
  --rollback              with audit or schedule: roll back stale items
  --emit <cron|launchd>   with schedule: print a unit to stdout (never installs it)
  --job <reflect|replay|audit>  with schedule --emit: which job the unit runs
  --compact               with reflect: return only S1/S2 rows and a batch summary
  --expect-batch <id>     with reflect --compact: require this open batch
  --expect-attempt <n>    with --expect-batch: require this attempt count before reading
  --check                 with reflect-submit: check support without reading or writing
  --done                  with reflect: close the open batch as consumed
  --cancel                with reflect: discard the open batch
  --file <path>           read local input for propose, import, add or stale
  --force                 override risk and the replay gate, or single-item publish drift/personal-scope (never hash fences or rule-tampering)
  --reason <text>         with proposal reject/rollback, audit --rollback or knowledge govern: recorded on the record
  --no-export             with add or proposal accept: skip refreshing exported nebis-memory/links
  --title <text>          with add: optional human-readable title for a skill
  --before <text>         with add --skill: original undesired output example (T2 before-after)
  --after <text>          with add --skill: expected improved output example (T2 before-after)
  --when <text>           with add (memory): applicability condition or stack (max 200 chars)
  --not-when <text>       with add (memory): counter-example or where it does not apply
  --tags <a,b>            with add (memory): comma-separated short lowercase tags
  --aliases <a,b>         with add (memory): comma-separated keywords, synonyms, or bilingual aliases
  --valid-until <date>    with add (memory) or knowledge govern --action revise: expiry date YYYY-MM-DD
  --action <action>       with knowledge govern: merge, revise, archive, restore, pause, demote or resume
  --id <knowledgeId>      with knowledge govern: target knowledge version (repeatable)
  --text <body>           with knowledge govern --action revise: revised memory or skill body
  --reason-codes <codes>  with knowledge govern: comma-separated decay reason codes recorded in the audit event
  --context <json>        with knowledge govern: JSON trigger snapshot recorded in the audit event
  --json                  machine-readable output
  -h, --help
  -v, --version
`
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
    const valued = !['--apply', '--write', '--uninstall', '--json', '--force', '--done', '--cancel', '--compact', '--check', '--preview', '--examples', '--draft', '--no-export', '--html', '--auto-recall', '--all', '--rollback', '--list', '--no-probe', '--verify', '--recover-tx', '--repair-ledger', '--abandon', '--strict', '--exact', '--skills', '--skill-admissions', '--any-scope', '--allow-unsafe-local', '--help', '--version', '-h', '-v'].includes(name)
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
