import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { BATCH_ID } from './store.mjs'
import { oneLine } from './util.mjs'
import { VERSION, die, dieBlock, out, reportCrash, resolvedScope, setJsonRequested, warn } from './cli-core.mjs'
import { cmdProposal, cmdPropose } from './proposal.mjs'
import { LOCALES, normalizeLocale, resolveLocale } from './locale.mjs'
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
import { cmdReflect, cmdReflectionUsage, cmdReflectSubmit } from './commands-reflect.mjs'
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
  today [--review]        show pending items and review deliveries interactively
  recall <text…>          search local rules and skill descriptions
  status                  show active scopes, counts and pending batches
  ui [--write]            open/save the offline AI asset library page (--examples)
  import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
  reflect                 open or inspect the pending reflection batch
  proposal list|show|accept  review and adopt pending proposals
  export [--write]        export active rules and skills into host directories
  setup [--tool <id>]     connect a host (claude-code, codex, zcode, etc.)
  mcp [--list|--examples] run the stdio MCP server (recall, capture, list_assets)
  demo                    try the full loop in an isolated temp directory

Command groups:
  asset <cmd>             skills, knowledge, proposals, replay, versions, gaps, health
  eval <cmd>              experiments, ROI, cost, feedback, reports, insights (frozen)
  remote <cmd>            provider, publish, pull, promote
  ops <cmd>               init, adapters, doctor, gc, audit, schedule, trace, explain

Run \`nebis --help --all\` to list all legacy top-level commands and every flag.
`

const COMMAND_GROUPS = {
  asset: {
    status: 'active',
    description: 'Manage assets, proposals, skills, replay verification and quality checks.',
    commands: ['skills', 'knowledge', 'propose', 'proposal', 'replay', 'versions', 'gaps', 'health', 'conflicts', 'stale', 'corrections', 'improve', 'patterns', 'recurrence'],
  },
  eval: {
    status: 'frozen',
    description: 'Evaluation, experiments, cost, feedback and BI reports (frozen; planned for @nebis/eval).',
    commands: ['experiment', 'pilot', 'preflight', 'roi', 'impact', 'cost', 'tasks', 'feedback', 'sync', 'daily', 'weekly', 'insights', 'report', 'analytics', 'outcomes', 'effects', 'compare', 'lessons', 'ranking', 'today'],
  },
  remote: {
    status: 'active',
    description: 'Team and remote knowledge provider operations.',
    commands: ['provider', 'publish', 'pull', 'promote'],
  },
  ops: {
    status: 'active',
    description: 'Store initialization, adapter wiring, maintenance, audit and low-level hooks.',
    commands: ['init', 'adapters', 'doctor', 'gc', 'audit', 'schedule', 'trace', 'explain', 'usage', 'hook', 'record', 'reflect-submit', 'reflection-usage'],
  },
}

/**
 * The deprecation line for a frozen command reached through a legacy route.
 *
 * Only the old top-level aliases of the frozen `eval` group and
 * `reflection-usage` qualify: `nebis eval <cmd>` is the forward path and stays
 * silent, and `reflection-usage` has no replacement route yet, so both its
 * top-level form and `nebis ops reflection-usage` carry the notice. A pure
 * string (or null) keeps the wording testable without spawning the CLI; the
 * caller decides whether the notice is printed (never under `--json`).
 *
 * `today` is deliberately absent: it is also a core help entry and D2 — whether
 * it stays in `eval` or moves to the core — is unresolved in the RFC.
 */
export function deprecationHint(command, args = [], locale = 'en') {
  const chinese = locale === 'zh'
  if (command === 'reflection-usage' || (command === 'ops' && args[0] === 'reflection-usage')) {
    return chinese
      ? "'reflection-usage' 在 0.7.x 已冻结，计划迁入 @nebis/dsh"
      : "'reflection-usage' is frozen in 0.7.x; planned to move to @nebis/dsh"
  }
  if (command === 'today' || !COMMAND_GROUPS.eval.commands.includes(command)) return null
  return chinese
    ? `'${command}' 在 0.7.x 已冻结；请改用 'nebis eval ${command}'`
    : `'${command}' is frozen in 0.7.x; use 'nebis eval ${command}'`
}

const HELP = `nebis ${VERSION}: a local, auditable asset layer for AI collaboration

Usage: nebis <command> [options]

  asset <cmd>             group: skills, knowledge, proposals, replay, quality checks
  eval <cmd>              group: experiments, ROI, cost, feedback, reports (frozen)
  remote <cmd>            group: provider, publish, pull, promote
  ops <cmd>               group: init, adapters, doctor, gc, audit, schedule, hooks

  init                    create the store for a scope (default: project)
  add <text…>             record a rule or skill (--skill), accept and export it (--draft, --no-export)
  hook --tool <id>        translate a native tool hook payload from stdin, queue it
  record                  read a normalized record on stdin, queue it, decide trigger
  setup [--tool <id>]     auto-detect a unique host or preview install or upgrade for zcode, claude-code or codex (project by default)
  setup --uninstall       preview removal of managed commands, --write applies it
  setup --tool <id> --write  initialize storage and apply the reviewed hooks
  preflight --file <path> verify paired directories and acceptance hashes before dispatch
  preflight --examples    print an editable evaluation manifest
  ranking [--file <path>] preview weights and manual-only versions, --write applies, --uninstall --write clears
  conflicts               check active rules for incompatible requirements (read-only)
  recall <text…>          find relevant local memory and skill descriptions (read-only)
  reflect --compact       only learnable records, once, with batch counts
  reflect                 show the durable reflection batch (creates one if due)
  reflect --done          mark the open batch consumed
  reflect --cancel        discard the open batch
  reflection-usage        record a DSH reflection request from stdin (--scope and --json required)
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
  ui [--write]            summarize or save the offline AI asset library page (--html, --examples)
  import [--file <path>]  import JSON/text notes or chat snippets (--draft, --write)
  mcp [--list|--examples] run the stdio MCP server (recall, capture, list_assets)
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
  lessons --file <path>   distill review drafts from paired acceptance checks
  cost [--days <n>]       estimate retained usage by model, price version and currency
  cost --examples         print editable offline prices per million tokens
  sync --tool zcode --db <path>  preview local project usage, --write imports metadata
  tasks [--days <n>]      inspect task boundaries, host usage and explicit acceptance
  feedback --pending [--sample <percent>]  list deliveries awaiting review
  feedback --task <id> --review-token <hash> --displayed --write  confirm a visible sampled card
  feedback --latest --accepted  preview a review and get a pinned task ID
  feedback --batch <id,id> --accepted  preview several reviews, --write saves them
  feedback --task <id> --test-result <path>  attach a local test summary
  feedback --accepted|--rejected|--corrected|--skip  preview a task review, --write saves it
  experiment plan|start|stop|report  inspect or manage the project recall study
  roi [--file <path>]     check net savings and sensitivity, or review coverage without pairs
  today                   review outstanding work, recall and experiment progress
  today --review          interactively review the featured pending task (terminal only)
  pilot --file <path>     compare independent weekly strategy pairs offline (--examples for input)
  knowledge inspect       read selected local versions by IDs from stdin
  knowledge govern        preview versioned changes from stdin, --write requires reviewToken
  knowledge [--days <n>]  review knowledge versions, recurring issues and skill changes
  daily                   report usage, costs and issues over the last 24 hours
  weekly                  review seven days of outcomes and knowledge evidence
  stale                   review possibly outdated guidance without changing it
  corrections             check repeated explicit corrections and follow-up tasks
  corrections review      preview a JSON decision from stdin, --write requires reviewToken
  patterns                review likely common causes across sessions
  compare --file <path>   prepare a skill comparison without executing the checker
  demo                    try a complete example in a temporary store
  impact --file <path>    compare paired task quality, human minutes and tokens offline
  impact --examples       print an editable example for paired tasks
  effects                 observational exposure, reads and later signals per knowledge version
  insights                one read-only view: gaps, skill health, knowledge effects and paired costs
  recurrence <id>         compare matching signals before and after a proposal was applied
  outcomes                compare observed sessions across two windows (default 7 days each)
  analytics               what the loop produced: records, batches, proposals, skill reads, replay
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

Options:
  --scope <project|user>  which state root to act on
  --auto-recall           with adapters --apply --tool <id>: add task hooks (adapter-declared support)
  --apply                 with adapters: plan hook wiring
  --write                 with --apply: actually write (default is dry run)
  --uninstall             remove the nebis hook entries instead of adding them
  --command <cmd>         override the hook command (default: nebis hook --tool ...);
                          taken verbatim, so a path with spaces must be quoted
  --tool <id>             adapter id (claude-code, codex, cursor, zcode, opencode, deepseek-harness)
  --source <id>           with record: native-hook, plugin or agent (default: agent);
                          with usage: plugin or agent, and only beside --session
  --all                   with export: every known skill target, not just detected ones
  --runs <n>              with replay run: executions per variant (3..10, default 3)
  --examples              with preflight, cost, replay or impact: print examples without writing files
  --restore <hash>        with versions: restore a 12-char version hash
  --no-probe              with provider doctor: read local files, skip the team query
  --verify                with publish status: ask the team brain whether each page is still there
  --show <hash>           with gaps: show up to 3 local session references
                          with versions: print a stored version's body without applying it
  --projects <a,b>        with promote or insights: comma-separated project roots
  --session <id>          with usage: session id to attach
  --delivery <digest>     with usage skill --any-scope: task- or turn-digest reference to attach
  --any-scope             with usage skill: record each read in whichever store holds the skill;
                          pass --tool and --source so the row can count as host evidence
  --list                  with pull: the team's most recently updated pages instead of a search
  --db <path>             local ZCode SQLite database for sync
  --task <id>             task digest from tasks for feedback
  --pending               list tasks awaiting feedback
  --displayed             confirm visibility of the sampled task card
  --latest                preview feedback for the latest task
  --sample <percent>      stable share of pending tasks (1..100)
  --batch <id,id>         explicit task digests for feedback
  --review-token <hash>   require an unchanged feedback --task or proposal accept <id> snapshot
  --test-result <path>    technical test evidence for one task
  --accepted              mark the selected delivery accepted
  --rejected              mark the selected delivery rejected
  --corrected             record an explicit correction
  --skip                  defer feedback for this task snapshot (requires --task and --review-token)
  --review                with today: interactively review the featured pending task in a terminal
  --minutes <n>           human review minutes for feedback
  --purpose <kind>        feedback cost category: delivery, maintenance or experiment
  --maintenance <n>       knowledge maintenance minutes for feedback
  --proof <file>          verify a project artifact manifest for feedback
  --knowledge <id>        versioned knowledge reference for feedback
  --evidence <kind>       user, test, ci or commit evidence for feedback
  --dir <path>            additional skills directory for a read-only skill audit
  --skill <name>          select a skill for improve
  --draft                 request an evidence-based change draft from improve
  --prices <path>         local prices for cost, tasks, experiment report, insights, roi, daily, weekly, ranking, today and knowledge
  --model <id>            exact billing model for cost or tasks
  --task-type <type>      with ranking or recall --preview: simple-qa, bugfix, complex-dev or default (auto for preview)
  --preview               with recall: explain selection and skips without recording exposure
  --html                  with insights: render offline HTML (add --write to save a copy)
  --impact <path>         with insights, daily or weekly: attach one local paired-task file (read-only)
  --limit <n>             with recall or gaps: top matches (1..50, defaults 3 and 10)
                          with pull: how many hits or pages to ask for (1..50, default 10)
  --days <n>              with analytics, report, outcomes, recurrence, health, gaps or effects: window
  --write                 with report: write a self-contained HTML copy into reports/ and print its path
  --locale <en|zh>        with setup, status, doctor, insights and reports: the language the sentences are
                          written in (default: the environment, then English)
  --kind <proposal|skill|session>  with trace: what the ref is, when it is not obvious
  --schema                with analytics: print the report's JSON Schema and exit
  --projects <a,b>        with analytics: also report claims seen in two or more of these stores
  --rollback              with schedule: opt into rolling back stale items during audit
  --emit <cron|launchd>   with schedule: print a unit to stdout (never installs it)
  --job <reflect|replay|audit>  with schedule --emit: which job the unit runs
  --compact               with reflect: return only S1/S2 rows and a batch summary
  --expect-batch <id>     with reflect --compact: require this open batch
  --expect-attempt <n>    with --expect-batch: require this attempt count before reading
  --check                 with reflect-submit: check support without reading or writing
  --done                  with reflect: close the open batch as consumed
  --cancel                with reflect: discard the open batch
  --file <path>           read local input for propose, preflight, ranking, lessons, stale, compare, roi or impact
  --force                 override risk and the replay gate (never a hash fence or rule-tampering)
  --reason <text>         with proposal reject/rollback and audit --rollback: recorded on the record
  --rollback              with audit: roll back the items it reports stale
  --no-export             with add or proposal accept: skip refreshing exported nebis-memory/links
  --title <text>          with add: optional human-readable title for a skill
  --before <text>         with add --skill: original undesired output example (T2 before-after)
  --after <text>          with add --skill: expected improved output example (T2 before-after)
  --json                  machine-readable output
  -h, --help
  -v, --version
`


/* ------------------------------------------------------------------ main */

/**
 * Reject a value flag given twice.
 *
 * `parseArgs` keeps the last value and says nothing, so `export --tool agents
 * --tool codex` exported codex and dropped agents without a word — the same
 * "two flags ask for different things" problem as `--tool` with `--all`, which
 * is already refused. Every value flag is single-valued here.
 */
function assertNoRepeatedFlags(argv) {
  const seen = new Map()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (typeof arg !== 'string' || !arg.startsWith('--')) continue
    // `--flag=value` and `--flag value` are both accepted by parseArgs.
    const name = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    // Short aliases are booleans in this CLI; skipping them keeps `-h` from
    // being counted as a value flag.
    if (name === '-h' || name === '-v') continue
    const valued = !['--apply', '--write', '--uninstall', '--json', '--force', '--done', '--cancel', '--compact', '--check', '--preview', '--examples', '--pending', '--displayed', '--latest', '--accepted', '--rejected', '--corrected', '--skip', '--review', '--draft', '--no-export', '--html', '--auto-recall', '--all', '--rollback', '--help', '--version', '-h', '-v'].includes(name)
    if (!valued) continue
    const value = arg.includes('=') ? arg.slice(name.length + 1) : (argv[i + 1] ?? '')
    if (seen.has(name)) {
      if (name === '--file' && argv.includes('impact')) throw new Error('--file was given twice')
      throw new Error(`${name} was given twice (${seen.get(name)}, ${value}); pass it once`)
    }
    seen.set(name, value)
  }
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
        source: { type: 'string' },
        days: { type: 'string' },
        locale: { type: 'string' },
        kind: { type: 'string' },
        schema: { type: 'boolean', default: false },
        file: { type: 'string' },
        reason: { type: 'string' },
        command: { type: 'string' },
        apply: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        uninstall: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        'auto-recall': { type: 'boolean', default: false },
        preview: { type: 'boolean', default: false },
        html: { type: 'boolean', default: false },
        impact: { type: 'string' },
        prices: { type: 'string' },
        db: { type: 'string' },
        task: { type: 'string' },
        pending: { type: 'boolean' },
        displayed: { type: 'boolean' },
        latest: { type: 'boolean' },
        sample: { type: 'string' },
        batch: { type: 'string' },
        'review-token': { type: 'string' },
        'test-result': { type: 'string' },
        minutes: { type: 'string' },
        purpose: { type: 'string' },
        maintenance: { type: 'string' },
        proof: { type: 'string' },
        knowledge: { type: 'string' },
        evidence: { type: 'string' },
        dir: { type: 'string' },
        skill: { type: 'string' },
        accepted: { type: 'boolean' },
        rejected: { type: 'boolean' },
        corrected: { type: 'boolean' },
        skip: { type: 'boolean' },
        review: { type: 'boolean' },
        draft: { type: 'boolean' },
        'no-export': { type: 'boolean', default: false },
        title: { type: 'string' },
        before: { type: 'string' },
        after: { type: 'string' },
        model: { type: 'string' },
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
    // 宽松解析只用于定位命令；缺值的 --days 可能吞掉后面的 --json。
    const [command] = parse(false).positionals
    const end = argv.indexOf('--')
    const json = argv.slice(0, end < 0 ? argv.length : end).includes('--json')
    if (command === 'hook') return reportHookSkip(json, 'invalid-arguments')
    if (command === 'analytics') setJsonRequested(json)
    die(err.message, 2)
  }

  const flags = parsed.values
  setJsonRequested(flags.json, flags.locale)
  const [command, ...args] = parsed.positionals

  // `--scope nope` is a bad invocation whatever the command is — and four of them
  // (`doctor`, `skills`, `adapters`, `schedule`) used to accept it silently: they
  // never call `resolvedScope`, so the value went unchecked and the command ran as
  // if it had been typed correctly. Validated once, here, so no command can be the
  // exception; `hook` keeps its own path because it must never exit non-zero.
  if (flags.scope !== undefined && command !== 'hook') {
    // The team level is read-only and belongs to someone else. Saying "invalid"
    // would send the reader looking for a typo in a scope that exists by design.
    if (flags.scope === 'team') die('the team source is read-only; nothing writes to it', 2)
    if (!['project', 'user'].includes(flags.scope)) die(`invalid --scope: ${flags.scope}`, 2)
  }
  // `--locale` names the language the kernel's sentences are written in. A tag
  // it has no words for is refused here rather than silently answered in
  // English: a reader who asked for a language and got another one has no way
  // to know.
  if (flags.locale !== undefined && normalizeLocale(flags.locale) === null) {
    if (command === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(`invalid --locale: ${flags.locale} (known: ${LOCALES.join(', ')})`, 2)
  }
  const cwd = process.cwd()

  if (flags.version) return out(VERSION, flags.json, VERSION)
  if (flags.help || !command) {
    process.stdout.write(flags.all ? HELP : HELP_SHORT)
    return
  }

  // Frozen legacy aliases stay callable in 0.7.x; this is the only change on
  // the way in. Print at most one human line to stderr, never under --json (the
  // JSON contract has no place for it), and never for the group form, which is
  // the forward path. `today` and `reflection-usage` exceptions live in the
  // helper next to COMMAND_GROUPS. `reflection-usage` only succeeds WITH
  // --json, so its notice still goes to stderr there: stdout stays a pure JSON
  // document, and a frozen command that never told its caller would not be
  // deprecated in any useful sense.
  const hint = deprecationHint(command, args, resolveLocale(flags.locale))
  const reflectionUsage = command === 'reflection-usage' || (command === 'ops' && args[0] === 'reflection-usage')
  if (hint && (!flags.json || reflectionUsage)) warn(hint)

  try {
    await dispatch(command, flags, args, cwd)
  } catch (err) {
    reportCrash(err)
  }
}

function commandFlagError(command, flags, args) {
  const owners = { delivery: 'usage', check: 'reflect-submit', db: 'sync', task: 'feedback', minutes: 'feedback', evidence: 'feedback', knowledge: 'feedback',
    pending: 'feedback', displayed: 'feedback', latest: 'feedback', batch: 'feedback', sample: 'feedback', 'test-result': 'feedback',
    purpose: 'feedback', maintenance: 'feedback', proof: 'feedback', accepted: 'feedback', rejected: 'feedback', corrected: 'feedback', skip: 'feedback', review: 'today', dir: 'skills', title: 'add', before: 'add', after: 'add' }
  for (const [flag, owner] of Object.entries(owners)) {
    if (flags[flag] !== undefined && command !== owner) return `--${flag} is only for ${owner}`
  }
  if (flags.skill !== undefined && command !== 'improve' && command !== 'add') {
    return '--skill is only for improve or add'
  }
  if (flags.draft !== undefined && command !== 'improve' && command !== 'import' && command !== 'add') {
    return '--draft is only for improve, import or add'
  }
  if (flags['no-export'] && command !== 'add' && command !== 'proposal') {
    return '--no-export is only for add or proposal accept'
  }
  if (flags['review-token'] !== undefined && command !== 'feedback' &&
      !(command === 'proposal' && args[0] === 'accept' && args.length === 2 && !flags.all)) {
    return '--review-token requires feedback --task or proposal accept <id>'
  }
  if (flags.html && command !== 'insights' && command !== 'ui') return '--html is only for insights or ui'
  if (flags.impact !== undefined && !['insights', 'daily', 'weekly'].includes(command)) return '--impact is only for insights, daily or weekly'
  if (flags.prices !== undefined && !['cost', 'roi', 'daily', 'weekly', 'ranking', 'tasks', 'experiment', 'insights', 'today', 'knowledge'].includes(command)) return 'unsupported --prices'
  if (flags.model !== undefined && !['cost', 'tasks'].includes(command)) return '--model is only for cost or tasks'
  if (flags['task-type'] !== undefined && command !== 'ranking' && (command !== 'recall' || !flags.preview)) return '--task-type requires recall --preview or ranking'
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
    return dispatch(sub, flags, rest, cwd)
  }
  const error = commandFlagError(command, flags, args)
  if (error) {
    if (command === 'hook') return reportHookSkip(flags.json, 'invalid-arguments')
    die(error, 2)
  }
  switch (command) {
    case 'asset':
    case 'eval':
    case 'remote':
    case 'ops':
      return dispatch(command, flags, args, cwd)
    case 'today': {
      const { cmdToday } = await import('./today.mjs')
      return cmdToday(flags, args, cwd)
    }
    case 'pilot': {
      const { cmdPilot } = await import('./commands-eval.mjs')
      return cmdPilot(flags, args, cwd)
    }
    case 'knowledge':
      if (['govern', 'inspect'].includes(args[0])) {
        const { cmdGovern } = await import('./governance.mjs')
        return cmdGovern(flags, args, cwd, readStdin)
      }
      return cmdKnowledgeReview(flags, args, cwd)
    case 'compare': {
      const { cmdCompare } = await import('./compare.mjs')
      return cmdCompare(flags, args, cwd)
    }
    case 'demo':
      return cmdDemo(flags, args, cwd)
    case 'corrections':
      return cmdCorrections(flags, args, cwd, readStdin)
    case 'patterns':
      return cmdPatterns(flags, args, cwd)
    case 'stale':
      return cmdStale(flags, args, cwd)
    case 'roi':
    case 'daily':
    case 'weekly': {
      const { cmdReview } = await import('./roi.mjs')
      return cmdReview(command, flags, args, cwd)
    }
    case 'cost': {
      const { cmdCost } = await import('./cost.mjs')
      return cmdCost(flags, args, cwd)
    }
    case 'sync': {
      const { cmdSync } = await import('./sync.mjs')
      return cmdSync(flags, args, cwd)
    }
    case 'feedback': {
      const { cmdFeedback } = await import('./feedback.mjs')
      return cmdFeedback(flags, args, cwd)
    }
    case 'experiment': {
      const [{ cmdExperiment }, { buildMeasuredTasks }] = await Promise.all([
        import('./experiment.mjs'),
        import('./usage-tasks.mjs'),
      ])
      return cmdExperiment(flags, args, cwd, ({ scope, days, now, onTask }) =>
        buildMeasuredTasks(scope, cwd, { days, now, onTask, pricesFile: flags.prices }).tasks)
    }
    case 'tasks': {
      const [{ cmdTasks }, { buildMeasuredTasks }] = await Promise.all([
        import('./tasks.mjs'),
        import('./usage-tasks.mjs'),
      ])
      return cmdTasks(flags, args, cwd, buildMeasuredTasks)
    }
    case 'setup':
      return cmdSetup(flags, args, cwd)
    case 'preflight': {
      const { cmdPreflight } = await import('./preflight.mjs')
      return cmdPreflight(flags, args, cwd)
    }
    case 'ranking': {
      const { cmdRanking } = await import('./ranking.mjs')
      return cmdRanking(flags, args, cwd)
    }
    case 'conflicts':
      return cmdConflicts(flags, args, cwd)
    case 'insights': {
      const { cmdInsights } = await import('./insights.mjs')
      return cmdInsights(flags, args, cwd)
    }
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
    case 'effects': {
      const { cmdEffects } = await import('./commands-eval.mjs')
      return cmdEffects(flags, args, cwd)
    }
    case 'gaps':
      return cmdGaps(flags, args, cwd)
    case 'health':
      return cmdHealth(flags, args, cwd)
    case 'improve':
      return cmdImprove(flags, args, cwd)
    case 'lessons': {
      const { cmdLessons } = await import('./lessons.mjs')
      return cmdLessons(flags, args, cwd)
    }
    case 'impact': {
      const { cmdImpact } = await import('./impact.mjs')
      return cmdImpact(flags, args, cwd)
    }
    case 'recurrence':
      return cmdRecurrence(flags, args, cwd)
    case 'outcomes': {
      const { cmdOutcomes } = await import('./outcomes.mjs')
      return cmdOutcomes(flags, cwd)
    }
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
    case 'reflection-usage':
      return cmdReflectionUsage(flags, args, cwd)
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
    case 'analytics': {
      const { cmdAnalytics } = await import('./analytics.mjs')
      return cmdAnalytics(flags, cwd)
    }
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
