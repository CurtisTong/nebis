import { parseArgs } from 'node:util'
import { BATCH_ID } from './store.mjs'
import { oneLine } from './util.mjs'
import { VERSION, die, dieBlock, out, reportCrash, resolvedScope, setJsonRequested } from './cli-core.mjs'
import { cmdProposal, cmdPropose } from './proposal.mjs'
import { LOCALES, normalizeLocale } from './locale.mjs'
import { cmdProvider, cmdPublish } from './publish.mjs'
import { cmdPull } from './pull.mjs'
import { cmdGaps } from './gaps.mjs'
import { cmdHealth } from './health.mjs'
import { cmdImprove } from './improve.mjs'
import { cmdDemo } from './demo.mjs'
import { cmdCorrections } from './corrections.mjs'
import { cmdPatterns } from './patterns.mjs'
import { cmdStale } from './stale.mjs'
import { cmdKnowledgeReview } from './knowledge-review.mjs'
import { cmdSkillAudit } from './skill-audit.mjs'
import { cmdSetup } from './setup.mjs'
import { cmdConflicts } from './conflicts.mjs'
import { cmdRecall } from './recall.mjs'
import { cmdRecurrence } from './recurrence.mjs'
import { cmdDoctor, cmdStatus, cmdAudit } from './inspect.mjs'
import { cmdExplain } from './explain.mjs'
import { cmdTrace } from './trace.mjs'
import { readStdin } from './cli-stdin.mjs'
import { cmdReflect, cmdReflectSubmit } from './commands-reflect.mjs'
import { cmdAdapters } from './commands-adapters.mjs'
import { cmdExport } from './commands-export.mjs'
import { cmdRecord, cmdHook, reportHookSkip } from './commands-hook.mjs'
import { cmdGc, cmdInit } from './commands-maintenance.mjs'
import { cmdReplay } from './commands-replay.mjs'
import { cmdSchedule } from './commands-schedule.mjs'
import { cmdSkills, cmdVersions, cmdPromote } from './commands-skills.mjs'
import { cmdUsage } from './commands-usage.mjs'
const HELP_SHORT = `nebis ${VERSION}: a local, auditable asset layer for AI collaboration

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
  demo                    try the full loop in an isolated temp directory

Command groups:
  asset <cmd>             skills, knowledge, proposal, replay, versions, gaps, health
  remote <cmd>            provider, publish, pull, promote
  ops <cmd>               init, adapters, doctor, gc, audit, schedule, trace, explain, report, hook

Run \`nebis --help --all\` to list all top-level commands and every flag.
`
const COMMAND_GROUPS = {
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
    commands: ['init', 'adapters', 'doctor', 'gc', 'audit', 'schedule', 'trace', 'explain', 'report', 'usage', 'hook', 'record', 'reflect-submit'],
  },
}

const HELP = `nebis ${VERSION}: a local, auditable asset layer for AI collaboration

Usage: nebis <command> [options]

  asset <cmd>             group: skills, knowledge, proposal, replay, quality checks
  remote <cmd>            group: provider, publish, pull, promote, team
  ops <cmd>               group: init, adapters, doctor, gc, audit, schedule, report, hook

  init                    create the store for a scope (default: project)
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
  doctor                  check every adapter's real activation state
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
  --host <id>             with mcp: default source host for capture (default mcp; workbuddy recommended for WorkBuddy)
  --pack <host>           with export: write uploadable skill packs for a host (currently workbuddy)
  --out <dir>             with export --pack: output directory (default <store>/exports/<host>)
  --source <id>           with record: native-hook, plugin or agent (default: agent);
                          with usage: plugin or agent, and only beside --session
  --all                   with export: every known skill target, not just detected ones
  --runs <n>              with replay run: executions per variant (3..10, default 3); --allow-unsafe-local permits unisolated host shell
  --examples              with replay, ui or mcp: print examples without writing files
  --restore <hash>        with versions: restore a 12-char version hash
  --no-probe              with provider doctor: read local files, skip the team query
  --verify                with publish status: ask the team brain whether each page is still there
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
  --reason <text>         with proposal reject/rollback and audit --rollback: recorded on the record
  --no-export             with add or proposal accept: skip refreshing exported nebis-memory/links
  --title <text>          with add: optional human-readable title for a skill
  --before <text>         with add --skill: original undesired output example (T2 before-after)
  --after <text>          with add --skill: expected improved output example (T2 before-after)
  --when <text>           with add (memory): applicability condition or stack (max 200 chars)
  --not-when <text>       with add (memory): counter-example or where it does not apply
  --tags <a,b>            with add (memory): comma-separated short lowercase tags
  --aliases <a,b>         with add (memory): comma-separated keywords, synonyms, or bilingual aliases
  --valid-until <date>    with add (memory): expiry date YYYY-MM-DD
  --json                  machine-readable output
  -h, --help
  -v, --version
`
/* ------------------------------------------------------------------ main */
function assertNoRepeatedFlags(argv) {
  const seen = new Map()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    // Everything after `--` is positional text, not options.
    if (arg === '--') break
    if (typeof arg !== 'string' || !arg.startsWith('--')) continue
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (name === '-h' || name === '-v') continue
    const valued = !['--apply', '--write', '--uninstall', '--json', '--force', '--done', '--cancel', '--compact', '--check', '--preview', '--examples', '--draft', '--no-export', '--html', '--auto-recall', '--all', '--rollback', '--list', '--no-probe', '--verify', '--any-scope', '--allow-unsafe-local', '--help', '--version', '-h', '-v'].includes(name)
    if (!valued) continue
    const value = arg.includes('=') ? arg.slice(name.length + 1) : (argv[i + 1] ?? '')
    if (seen.has(name) && name !== '--changed') {
      throw new Error(`${name} was given twice (${seen.get(name)}, ${value}); pass it once`)
    }
    seen.set(name, value)
  }
}
/** The command a group path ends at (`ops hook` → `hook`). */
function leafCommand(command, args) {
  let current = command
  let rest = args
  while (Object.prototype.hasOwnProperty.call(COMMAND_GROUPS, current) && rest.length > 0) {
    current = rest[0]
    rest = rest.slice(1)
  }
  return current
}

/** A flag's value from raw argv, for the parse-failure path before `parse` succeeds. */
function rawFlagValue(argv, name) {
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
export async function main(argv = process.argv.slice(2)) {
  function parse(strict) {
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
        'task-type': { type: 'string' },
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
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    })
  }

  let parsed
  try {
    assertNoRepeatedFlags(argv)
    parsed = parse(true)
  } catch (err) {
    const lenient = parse(false).positionals
    const end = argv.indexOf('--')
    const json = argv.slice(0, end < 0 ? argv.length : end).includes('--json')
    // A parse failure still has to honour `--json` and `--locale`: the error
    // envelope and the language are part of the documented contract for every
    // failure, not only for failures after parsing succeeded.
    setJsonRequested(json, rawFlagValue(argv, '--locale'))
    if (leafCommand(lenient[0], lenient.slice(1)) === 'hook') return reportHookSkip(json, 'invalid-arguments')
    die(err.message, 2)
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
  } catch (err) {
    reportCrash(err)
  }
}
function commandFlagError(command, flags, args) {
  const owners = {
    delivery: 'usage', check: 'reflect-submit',
    title: 'add', before: 'add', after: 'add', when: 'add', 'not-when': 'add', tags: 'add', aliases: 'add', 'valid-until': 'add',
    runs: 'replay', emit: 'schedule', job: 'schedule', restore: 'versions', projects: 'promote',
    'any-scope': 'usage', 'no-probe': 'provider', verify: 'publish', 'trusted-policy-hash': 'team', changed: 'team',
    compact: 'reflect', done: 'reflect', cancel: 'reflect', 'expect-batch': 'reflect', 'expect-attempt': 'reflect',
    'task-type': 'recall', 'auto-recall': 'adapters', command: 'adapters',
    reason: 'proposal', html: 'ui', preview: 'recall', host: 'mcp', pack: 'export', out: 'export',
  }
  // Boolean parser options default to false, so "set" is `=== true` for them;
  // string options are unset only when undefined.
  const active = (flag) => (typeof flags[flag] === 'boolean' ? flags[flag] : flags[flag] !== undefined)
  for (const [flag, owner] of Object.entries(owners)) {
    if (active(flag) && command !== owner) return `--${flag} is only for ${owner}`
  }
  if (active('dir') && command !== 'skills' && command !== 'team') return '--dir is only for skills or remote team'
  // Flags several commands share. A flag nobody consumes on this command used
  // to be accepted silently (`status --runs 5`, `gc --days 7`), so a typo or a
  // wrong command looked like it had taken effect.
  const shared = {
    show: ['versions', 'gaps'],
    session: ['usage', 'recall'],
    limit: ['gaps', 'pull', 'recall'],
    list: ['mcp', 'pull', 'recall'],
    examples: ['ui', 'replay', 'mcp'],
    kind: ['add', 'import', 'trace'],
    days: ['ui', 'explain', 'gaps', 'health', 'improve', 'knowledge', 'patterns', 'recurrence', 'report', 'skills', 'stale'],
    file: ['add', 'import', 'proposal', 'propose', 'improve', 'patterns', 'skill-audit', 'stale', 'ui', 'knowledge'],
    tool: ['add', 'adapters', 'export', 'hook', 'record', 'usage', 'gaps', 'import', 'recall', 'setup'],
    source: ['hook', 'record', 'usage', 'import'],
    write: ['ui', 'adapters', 'export', 'setup', 'gc', 'promote', 'corrections', 'knowledge', 'import', 'mcp', 'publish', 'recall', 'report'],
    force: ['proposal', 'publish', 'promote', 'knowledge'],
    all: ['export', 'proposal', 'publish'],
    rollback: ['audit', 'schedule', 'knowledge'],
    uninstall: ['adapters', 'export', 'setup'],
    apply: ['adapters', 'knowledge'],
  }
  for (const [flag, allowed] of Object.entries(shared)) {
    if (active(flag) && !allowed.includes(command)) return `--${flag} is not for ${command} (only for ${allowed.join(', ')})`
  }
  if (flags.host !== undefined && command !== 'mcp') return '--host is only for mcp'
  if (flags.pack !== undefined && command !== 'export') return '--pack is only for export'
  if (flags.out !== undefined && !(command === 'export' && flags.pack !== undefined)) {
    return '--out requires export --pack'
  }
  if (flags.skill !== undefined && command !== 'improve' && command !== 'add' && !(command === 'export' && flags.pack !== undefined)) {
    return '--skill is only for improve, add or export --pack'
  }
  if (flags.draft !== undefined && command !== 'improve' && command !== 'import' && command !== 'add') {
    return '--draft is only for improve, import or add'
  }
  if (flags['no-export'] && command !== 'add' && command !== 'proposal') {
    return '--no-export is only for add or proposal accept'
  }
  if (flags['review-token'] !== undefined &&
      !(command === 'proposal' && args[0] === 'accept' && args.length === 2 && !flags.all)) {
    return '--review-token requires proposal accept <id>'
  }
  if (flags.html && command !== 'ui') return '--html is only for ui'
  if (flags['task-type'] !== undefined && (command !== 'recall' || !flags.preview)) return '--task-type requires recall --preview'
  if (flags.preview && command !== 'recall') return '--preview is only for recall'
  if (flags['auto-recall'] && command !== 'adapters') return '--auto-recall is for adapters --apply'
  if (flags.compact && (command !== 'reflect' || flags.done || flags.cancel)) {
    return '--compact is only for opening or reading a reflection batch'
  }
  if (flags['expect-batch'] !== undefined && (!flags.compact || !BATCH_ID.test(flags['expect-batch']))) {
    return '--expect-batch requires reflect --compact and a batch id'
  }
  if (flags['expect-attempt'] !== undefined && (!flags['expect-batch'] || !/^\d+$/.test(flags['expect-attempt']))) {
    return '--expect-attempt requires --expect-batch and a nonnegative integer'
  }
}
async function dispatch(command, flags, args, cwd) {
  if (Object.prototype.hasOwnProperty.call(COMMAND_GROUPS, command)) {
    const group = COMMAND_GROUPS[command]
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
    if (command === 'remote' && sub === 'team') return (await import('./team-validate.mjs')).cmdRemoteTeam(flags, rest, cwd)
    return dispatch(sub, flags, rest, cwd)
  }
  const error = commandFlagError(command, flags, args)
  if (error) {
    if (command === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(error, 2)
  }
  switch (command) {
    case 'asset':
    case 'remote':
    case 'ops':
      return dispatch(command, flags, args, cwd)
    case 'today': {
      const { cmdToday } = await import('./today.mjs')
      return cmdToday(flags, args, cwd)
    }
    case 'knowledge':
      if (['govern', 'inspect'].includes(args[0])) {
        const { cmdGovern } = await import('./governance.mjs')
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
      const { cmdUi } = await import('./assets-ui.mjs')
      return cmdUi(flags, args, cwd)
    }
    case 'add': {
      const { cmdAdd } = await import('./add.mjs')
      return cmdAdd(flags, args, cwd, readStdin)
    }
    case 'import': {
      const { cmdImport } = await import('./import.mjs')
      return cmdImport(flags, args, cwd, readStdin)
    }
    case 'mcp': {
      const { cmdMcp } = await import('./mcp.mjs')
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
      const { cmdReport } = await import('./report.mjs')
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
