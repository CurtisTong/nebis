/**
 * Help text for the CLI entry point (extracted from cli.ts to keep the
 * dispatcher thin). Exports the same HELP_SHORT and HELP strings.
 */
import { VERSION } from './cli-core.js'

export const HELP_SHORT = `nebis ${VERSION}: a local, auditable supply-chain and adoption gate for Agent Skills and rules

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
  demo [--mode loop|team|control-plane] try the learning loop, signed team gate or 30s control-plane demo in a temp dir

Command groups:
  asset <cmd>             skills, knowledge, proposal, replay, versions, gaps, health
  remote <cmd>            provider, publish, pull, promote, team
  ops <cmd>               init, adapters, doctor, gc, backup, restore, ledger, audit, schedule, trace, explain, report, hook

Run \`nebis --help --all\` to list all top-level commands and every flag.
`

export const HELP = `nebis ${VERSION}: a local, auditable supply-chain and adoption gate for Agent Skills and rules

Usage: nebis <command> [options]

  asset <cmd>             group: skills, knowledge, proposal, replay, quality checks
  remote <cmd>            group: provider, publish, pull, promote, team
  ops <cmd>               group: init, adapters, doctor, gc, backup, restore, ledger, audit, schedule, report, hook

  init                    create the store for a scope (default: project)
  init --preset <strict|balanced|permissive>  write SECURITY_PRESET into .nebis/config.json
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
  export --policy-target <claude-code|codex|openshell|mcp-gateway|ahp|all>
                          preview or compile host/sandbox policy files (--write to apply)
  export --apply-host-policy
                          wire Tier 1 compiled policy into claude-code/codex host config
                          (--write applies with .bak backup; --uninstall removes nebis entries)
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
  skills pin [<name>] [--write]   pin one or all local skills into <store>/skills.lock.json
  skills unpin <name> [--write]   remove a pinned skill entry
  skills verify                   verify pinned skills (drift/corrupt/unpinned exits 3)
  skills quarantine <name> --reason <text> [--write]   quarantine a skill, remove host exports and revoke tokens
  skills unquarantine <name> --reason <text> [--write] lift a quarantine with an explicit reason
  skills ingest --file <path> [--write]  ingest SARIF/advisory/runtime evidence, diff declared vs observed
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
  remote team validate --explain    print preset baseline, explicit overrides and effective policy

Options:
  --scope <project|user>  which state root to act on
  --auto-recall           with adapters --apply --tool <id>: add task hooks (adapter-declared support)
  --apply                 with adapters: plan hook wiring
  --write                 with --apply: actually write (default is dry run)
  --uninstall             remove the nebis hook entries instead of adding them
  --command <cmd>         override the hook command (default: nebis hook --tool ...);
                          taken verbatim, so a path with spaces must be quoted
  --tool <id>             adapter id (claude-code, codex, cursor, zcode, opencode, deepseek-harness, workbuddy)
  --mode <loop|team|control-plane>  with demo: run the learning loop (default), signed team supply-chain gate or 30s control-plane demo
  --host <id>             with mcp: default source host for capture (default mcp; workbuddy recommended for WorkBuddy)
  --pack <host>           with export: write uploadable skill packs for a host (currently workbuddy)
  --policy-target <t>     with export: compile policies for claude-code, codex, openshell,
                          mcp-gateway, ahp (comma-separated) or all; --write applies
  --apply-host-policy    with export: wire Tier 1 compiled policy into host-native
                          claude-code/codex config (--write applies; --uninstall removes)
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
  --provenance            with report --skill-admissions: emit offline nebis-admission-provenance/v1 JSON
  --preset <strict|balanced|permissive>  with init: set SECURITY_PRESET in .nebis/config.json
  --explain               with remote team validate: explain the effective policy from preset and overrides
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
  --file <path>           read local input for propose, import, add, stale or skills ingest
  --force                 override risk and the replay gate, or single-item publish drift/personal-scope (never hash fences or rule-tampering)
  --reason <text>         with proposal reject/rollback, skills quarantine/unquarantine, audit --rollback or knowledge govern: recorded on the record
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
