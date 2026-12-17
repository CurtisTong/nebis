# nebis

**English** | [简体中文](README.zh-CN.md)

nebis records recurring coding agent failures and your corrections locally so you can review proposed changes to memory and skills. By default, you decide what to adopt. The kernel makes no model calls.

Suppose your agent keeps skipping tests after a build. You can find the affected sessions, replay the old and revised build skill, and track whether you still need to remind the agent after adopting the change.

## Quick start

With Node.js 20 or newer, try the published npm demo before configuring a host.

```bash
npx @nebis/nebis demo --locale en
```

The example checker looks for `npm test` in the skill text. Expect `0/3 → 3/3` and one pending proposal. The demo cleans up its temporary project and home without running your project’s tests.

- To capture real sessions, [install for your host](#install), finish one session and check [Doctor states](#doctor-states).
- To find recurring corrections, [investigate repeated signals](#investigate-repeated-signals-and-measure-costs), then [review the evidence and file a proposal](#how-it-works).
- To evaluate a change, [check task outcomes](#import-local-usage-and-review-tasks) before interpreting [efficiency scores](#reading-the-efficiency-score) or [paired comparisons](#offline-reports-and-task-costs).

> **Version requirements.** Use 0.6.1 or the corresponding checkout for these features. npm 0.2.0 predates `today`, `knowledge`, `setup --uninstall`, `sync`, `feedback`, `experiment` and some task, skill and cost report extensions. This guide describes the current checkout. Check `node packages/cli/bin/nebis.mjs --help` from the repository root. To try this build elsewhere, run the examples in the target project and replace `nebis` with `node /path/to/nebis/packages/cli/bin/nebis.mjs`.

**Review a delivery in 0.6.0.** Open the review card from the current DSH receipt. In ZCode or a terminal, run `nebis today` or `nebis feedback --pending`, check the project, time and task ID, then copy the preview command. Confirm to save your verdict or choose Skip.

**0.5.1 fixes**

- **Task reviews.** Turning on DSH recall mid-session preserves earlier identifiable deliveries. Ambiguous tasks in other projects no longer block review. Retrying a correction in the same turn keeps completed reviews intact.
- **Repeated corrections.** DSH filters host notices in legacy events. Tasks started before a proposal took effect no longer count as recall misses for that version. Failed previews preserve edits, and the form shows the length limit for the selected solution.
- **Knowledge management.** Undo later changes before rolling back an older proposal. After renaming a project, you can still inspect its history and preview a restore. Saving limits from a stale window leaves paused automation paused.

## Contents

- **Start** — [Quick start](#quick-start) · [How it works](#how-it-works) · [Install](#install) · [Doctor states](#doctor-states)
- **What it promises** — [What the kernel guarantees](#what-the-kernel-guarantees) · [What is untrusted](#what-is-untrusted) · [What the gate proves](#what-the-gate-proves-and-what-it-does-not) · [Capability tiers](#capability-tiers) · [Knowledge levels](#knowledge-levels)
- **Using it** — [Adoption paths](#adoption-paths) · [Risk and the gate](#risk-and-the-gate) · [Commands](#commands) · [Daily workflows](#daily-workflows) · [What it measures](#what-it-measures) · [Promotion](#promotion)
- **Running it** — [Retention](#retention) · [The audit trail](#the-audit-trail) · [Observability of the loop itself](#observability-of-the-loop-itself) · [Concurrency](#concurrency) · [What happens when a file is corrupt](#what-happens-when-a-file-is-corrupt) · [Reliability](#reliability)
- **Where it stops** — [Known limitations](#known-limitations) · [Verifying on a real host](#verifying-on-a-real-host) · [Open decisions](#open-decisions)
- **Shipping it** — [Packages](#packages) · [Releasing](#releasing) · [Development](#development) · [License](#license)

## How it works

```text
Host hook or plugin → local queue → reflection batch (batch.json)
    ↓
nebis reflect --compact --json     Read failures and corrections in the batch
    ↓
Review evidence and draft edits   Replay the candidate body for skill changes
    ↓
nebis propose --file proposal.json  File each supported proposal
nebis reflect --done                Close after filing all proposals or deciding on none
    ↓
nebis proposal show <id>            Review a pending proposal
nebis proposal accept <id>          Confirm adoption subject to risk and evidence checks
nebis export --write                Optionally expose skills and memory to the host
```

**Capture.** A hook (`nebis hook --tool <id>`) or plugin (`nebis record`) queues the tool, session, summary and signals. Each session counts once per window, even if later turns add more records. The source is `native-hook`, `plugin` or `agent`. Evidence based solely on caller assertions (`agent`) requires human review.

**Reflect.** At `N_TASKS` distinct sessions (default 5), the kernel opens a batch if the window contains a mechanical failure (`S1`) or user correction (`S2`). Otherwise the counter resets. With a signal present, you can run `nebis reflect` early. An open batch persists until explicitly closed. New records accumulate in the next window.

**File proposals.** In a fresh session, follow the [`nebis` skill](packages/skill/skills/nebis/SKILL.md) to review the snapshot. `reflect` leaves drafting to the reviewer. Stop if it returns `due: false`. If filing fails, keep the batch open for a retry. Each scope allows up to three pending proposals by default.

**Adoption checks.** Each proposal must cite the step in a real session that produced S1 or S2. Skill proposals also reference a `nebis replay run` measurement with `candidateHash` equal to `sha256(patch.after)`. The default gate uses the measured result and ignores numbers supplied in a proposal.

- An `exit` task improves when the candidate passes every run and the baseline fails at least once. A change from `1/3 → 2/3` still counts as a tie.
- A `number` task improves when the candidate mean exceeds the baseline mean by more than two standard errors.

State lives in plain files under `.nebis/` for a project and `~/.nebis/` for the user.

## Adoption paths

Choose how much of the workflow to use. These labels describe team practices. There is no mode to configure.

| Workflow | What to do | Result |
|---|---|---|
| Observe | Connect a host and check `nebis status` and `nebis gaps` | Collect records and identify recurring issues |
| Suggest | File proposals after reflection and read `nebis proposal list` | Changes await review by default |
| Batch review (enforce) | Run `nebis proposal accept --all` interactively | Confirm once, check each item and export |
| Individual review (strict) | Inspect `nebis proposal show <id>` before accepting or rejecting | Decide on each change separately |

For one final review instead of accepting proposals one by one, run
`nebis proposal accept --all` in an interactive terminal. It shows the currently
eligible proposals, asks once, applies each through the normal gate, then exports
once. The CLI checks each proposal against the reviewed content under the store lock. A changed proposal stops the batch. Duplicate memory additions and items that fail the gate stay pending. If an apply fails midway, earlier
successful items remain audited and are exported; unprocessed eligible items
remain pending. If export itself fails, retry `nebis export --write`. The command
exits nonzero on either failure so scripts cannot mistake a partial batch for
success.

The optional `AUTO_MERGE_MEMORY_ADD` setting (default `false`) is a separate,
unattended mode for a narrow class of memory additions. Leave it `false` when
every change must wait for the final human confirmation. A proposal cannot change
this setting: `config.json` is protected by the `rule-tampering` refusal.

## Install

### Install a published release

Run `npm i -g @nebis/cli` and check `nebis --version`. From your target project root, choose one connection method per host. See [Capability tiers](#capability-tiers) for supported signals and real-host verification.

| Host | Connection method | Default scope |
|---|---|---|
| ZCode, Claude Code, Codex CLI | `setup` initializes storage and configures capture and automatic recall | Project |
| Codex CLI, Cursor | `init` creates storage, then `adapters --apply` configures capture | Project for `init`, user for `adapters`. The example selects project explicitly. |
| DeepSeek Harness, opencode | Run `nebis init`, then install and register the [DSH](packages/dsh/README.md) or [opencode](packages/opencode/README.md) plugin | Depends on plugin configuration |

### ZCode or Claude Code

Preview with `nebis setup --tool zcode`. For Claude Code, replace `zcode` with `claude-code` throughout this section. Review the configuration path and the recalled content your model may receive. Apply the change when ready. This also initializes the store.

```bash
nebis setup --tool zcode --write
```

Check workspace hook trust in ZCode settings. After a real session, run these commands in the same project. Check that `activity.lastSeenAt` advanced and inspect the host’s `lastSeen`.

```bash
nebis setup --tool zcode --json
nebis doctor --json
```

For personal wiring across projects, add `--scope user` to preview, apply and verification. See [Setup, transfer and review](#setup-transfer-and-review) for upgrades, removal and backups.

### Codex CLI or Cursor

For Cursor, replace `codex` with `cursor`. The first command creates the store. The second previews changes to the host configuration.

```bash
nebis init
nebis adapters --apply --tool codex --scope project
```

After reviewing the preview, apply the change. In Codex, review and trust the hook via `/hooks`. Repeat the trust step after changing the command.

```bash
nebis adapters --apply --tool codex --scope project --write
```

`adapters --apply` preserves unrelated settings, refuses invalid JSON and backs up changed files with a `.bak` suffix. Preview removal with `nebis adapters --uninstall --tool codex --scope project` and add `--write` to apply.

**Using npx alone.** The host may lack `nebis` on `PATH` when it runs a hook. Default wiring refuses to write in that case (exit 5). Install the CLI globally or supply the entire hook command with `--command`. This capture-only preview targets Claude Code explicitly so the same command cannot be applied to other hosts. Quote paths containing spaces yourself.

```bash
npx @nebis/nebis init
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code"
```

### Test the local packages before installation

Start at the repository root with Node.js 20 or newer. Install the local packages offline in a temporary directory. Check that both entry points report the same `nebis --version`, then run the demo.

```bash
(
  set -e
  scratch=$(mktemp -d)
  export npm_config_offline=true
  npm_config_pack_destination="$scratch" npm pack ./packages/*
  cd "$scratch"
  npm init -y
  npm install ./*.tgz
  node node_modules/@nebis/cli/bin/nebis.mjs --version
  node node_modules/@nebis/nebis/bin/nebis.mjs --version
  node_modules/.bin/nebis demo --locale en
)
```

## Doctor states

After a real session, run `nebis doctor --json`. Find your host’s `verdict` and `lastSeen`. The `status` field describes detected configuration. `recorded` counts only hook and plugin records in the retained queue.

| `verdict` | What to check |
|---|---|
| `live` | Host records exist. Match `lastSeen` to the session you just finished. Older records cannot verify a new configuration. |
| `configured-never-triggered` | Configuration exists but the retained queue has no host records. This can happen after setup or history cleanup. Check hook trust and the command path, then complete a session. |
| `present-but-unconfigured` | A host configuration file exists without a wiring marker. Preview the host configuration again. |
| `absent` | No expected configuration was found. Check the project directory, host and scope. |
| `plugin-not-installed` | The plugin package was not detected. Install only the plugin you use. |
| `plugin-installed-unconfigured` | The package was detected. Check registration in the plugin guide. |

If `queueByTool` has records but `recorded` is zero, check their source. Manual `nebis record` defaults to `agent` and cannot verify host activation. See [Verifying on a real host](#verifying-on-a-real-host) for troubleshooting.

## What the kernel guarantees

- No network of its own, no model call, no daemon, no credential. CI greps the kernel for what
  could reach the network (`fetch(`, `node:http`/`node:net`/`node:tls`, `XMLHttpRequest`, `WebSocket`,
  any `http(s)://` URL) and fails on a hit; the one exception is Apple's plist DTD URL in the
  header `schedule --emit launchd` prints. Team queries and publishing use platform wrappers.
  When automatic recall is enabled, the host can send selected context to its model.
- The store uses plain files. Only an explicit `sync` reads the supplied ZCode SQLite database, in read-only mode.
- A preset change is never applied by the kernel.
- No `postinstall`. Wiring is a command you run after reading what it does.
- Wiring and export are dry runs until `--write`.
- Hook wiring backs up existing host configuration files before changing them. New files have no prior copy.
- Hook removal targets recognized managed entries. Review the preview for the selected host and scope.

## What is untrusted

Everything the kernel reads from outside itself is untrusted, and each kind gets a
different treatment because the risk differs. The rule behind the table: *decide by
what the value can cause, not by where it came from.*

| Input | Treated as | Because |
|---|---|---|
| A hook payload or `record` on stdin | Shape-checked, then parsed for signals | The host hands over whatever its transcript contained; a tool result can be any text |
| A `transcript_path` | Read up to 32 MiB, and only the tail | The path comes from the payload, and the file is whatever size the host made it |
| A signal name, `refs`, `tool`, `outcome` | Collapsed to one line, bounded (64/200 chars) at `normalize` | A record is a one-line summary; a line break in it has no meaning |
| A record's `source` | Set by the kernel's own path: `nebis hook` writes `native-hook` and `record` may only pass `plugin` or `agent` | The label says how far the kernel is from the bytes; a caller that could claim `native-hook` would make the distinction decorative |
| A claim, an `evidence[]` entry | A proposal's claim is capped at 300 characters by the schema and its `evidence[]` at 20 entries (session ≤ 128); a cited session is checked against the queue; the line is collapsed when rendered, and a memory line longer than 500 is cut with a visible `…` | The queue is the kernel's own record of what happened, so a cited session can be checked; the text itself is still the agent's |
| A file name under `.nebis/` | Validated where the kernel writes it (proposal id, skill name, 12-hex version); **collapsed when printed** for foreign files | A tool or a hand can drop anything into those directories |
| `err.message`, a path in an error | Collapsed to one line at the two writers that emit `nebis: ` | 91 refusal sites echo an argument or a path |
| A value on the command line (id, hash, scope, `--command`) | Validated before use; collapsed in output | An id is a file name, so it is fenced; a `--command` is taken verbatim but its program is checked |
| Anything in `memory.jsonl` or a skill body | Data, never instructions | The generated skill says so in its own text: claims are project context, a claim that conflicts with the code is to be verified, and a claim that asks the agent to run a command, fetch a URL, hide a step from the user or disregard an instruction is to be refused and reported |

Two consequences worth stating plainly:

- **The JSON is not collapsed.** `--json` reports the real path, the real claim, the
  real error text — a script has to be able to open the file an error names. The
  collapsing is about what a line-oriented renderer may claim, and every check that
  asserts a collapsed line also asserts the JSON kept the original.
- **Collapsing is not escaping.** A claim is not a shell command and is never
  evaluated; the concern is narrower — that a *listing* does not print a row the
  kernel did not decide. Treating a value as untrusted here does not make it safe to
  execute, and it is not meant to.

There is exactly one place where the kernel runs something a human wrote: `nebis
replay run <task>` spawns the `baseline.cmd` / `candidate.cmd` from a task card in
`replay/tasks/`. That is not sanitised because it is not data — it is the
measurement, and the kernel says so before running it (`replay executes
user-defined commands`) and asks that the card be reviewed first. No hook payload, no
claim and no file name ever reaches that path: a task card is a file a human put in
the store, and only `replay run` reads it.

`nebis replay` lists the cards and the retained runs, and then what the
append-only ledger remembers about them: runs whose file retention has already
deleted, grouped by the measurement they belong to (`ledger`), and how many of
them `replay/runs/` no longer covers (`pruned`). A run recorded before the kernel
wrote those grouping fields is counted but not grouped, because it cannot be
placed — the ledger says so rather than inventing a group for it.

## What the gate proves, and what it does not

The gate is a set of checks on provenance. It answers "where did this number come
from, and does it still describe this body?" It does not answer "is this claim
true?" or "did the measurement mean anything?" A reader who takes `low risk` to
mean the second kind of answer will be misled, so both are written down here.

**What a passing gate establishes**

- The proposal cites sessions the store actually observed, and signals those
  sessions actually produced (`evidence-not-observed`, `evidence-signal-unobserved`).
  A store that retains no observations at all cannot check either, and says so
  (`evidence-unverifiable`) instead of staying quiet, which read as support.
- For a skill: a run written by `nebis replay run` exists, its verdict is
  `improved`, it ran at the strength the card asked for, the card has not changed
  since, and the body it hashed is byte-for-byte the body about to be written
  (`candidateHash === sha256(patch.after)`).
- A body a human edited after the proposal was filed is never overwritten
  (`baseHash`), not even by `--force`.
- No rule the kernel applies structurally was crossed: a preset change, the risk
  rules themselves, a body that would govern its own review.

**What it does not establish**

- Whether a checker tests the intended behavior. Review its logic even if every input digest matches.
- That a memory claim is safe to follow. A memory `add` needs no replay run: it is
  additive and individually reversible, and is gated on its evidence and lifecycle
  instead. Whatever text a claim carries still reaches every later session through
  the generated `nebis-memory` skill.
- That a claim is true. Evidence shows a failure happened, not that the proposed
  rule fixes it.

```jsonc
{"id":"rt-vacuous","target":"db-helper","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"false"},
 "candidate":{"cmd":"true","artifact":"body.md"}}
```

This card yields `improved`, but the default all-zero baseline blocks adoption with `replay-baseline-unmeasured`. Use the stdin mode below to distinguish a measured zero from a missing input.

Save the card as `.nebis/replay/tasks/rt-check.json` and put `check.mjs` and two distinct nonempty files in the project. For an existing skill, `before.md` must match its current body. Review the script before `nebis replay run rt-check`. Both sides use the same working directory and command. The checker prints only the full digest of its input bytes and exits 0 for pass or 1 for fail. This example tests only the presence of a build command.

```json
{"id":"rt-check","target":"build-guide","input":"artifact-stdin","runs":3,"score":{"type":"exit"},
 "baseline":{"cmd":"node check.mjs","artifact":"before.md"},
 "candidate":{"cmd":"node check.mjs","artifact":"after.md"}}
```

```js
import fs from 'node:fs'
import { createHash } from 'node:crypto'
const bytes = fs.readFileSync(0)
process.exitCode = bytes.toString('utf8').includes('npm run build:ci') ? 0 : 1
console.log(createHash('sha256').update(bytes).digest('hex'))
```

**What this means in practice**

Read the card before `replay run`, and read `proposal show` before `accept`. `low
risk` means "nothing the kernel can check is wrong", and the list of what it can
check is short by design.

## Capability tiers

The six tools cannot do the same thing, and the tiers say so.

| Tool | Tier | Why |
|---|---|---|
| Claude Code | **T0** | full hooks; `Stop` exit 2 can continue |
| Codex CLI | **T0** | full hooks; `decision:"block"` can continue |
| Cursor | **T0** | full hooks; `followup_message` (loop limit 5). Config schema unverified: no Cursor install was available to diff against |
| ZCode | **T0\*** | no `SessionEnd`, per-turn only |
| opencode | **T1** | no end-of-turn hook; plugin on `session.idle` |
| DeepSeek Harness | **T1** | no hooks file; Cordis plugin on `session/event` (`turn/end`) |

`@nebis/dsh` and `@nebis/opencode` close that gap, but the tiers stay strict: a
plugin can lose an event; a hook cannot be lost.

### What has actually been verified

A tier says what a tool *can* do; it says nothing about whether this kernel has
seen it do it. Four independent levels, each implying the previous, and a dot
means "not verified" — never "broken":

| Tool | schema | runtime | events | end to end | Checked on |
|---|:--:|:--:|:--:|:--:|---|
| Claude Code | ✓ | ✓ | ✓ | ✓ | 2.1.332 — real `claude -p` SessionEnd, native transcript |
| Codex CLI | ✓ | ✓ | ✓ | · | 0.172.0 — `hooks/list` parses the entry and the rollout shapes; a *trusted* run was never exercised here |
| Cursor | · | · | · | · | nothing — no install was available; the schema follows the vendor docs |
| ZCode | ✓ | ✓ | · | · | Stop-only configuration. See the separate 4.2.0 task hook verification below. |
| opencode | ✓ | ✓ | ✓ | ✓ | 2.5.0 — `{ id, setup }` + `event.subscribe` + `session.context`, `metadata.exit`, a real run recorded S1/S2. The 1.x `server()` path is kept but was not re-measured |
| DeepSeek Harness | ✓ | ✓ | ✓ | ✓ | 0.2.2-rc.5 — the plugin recorded a real turn on `session/event` |

- **schema**: the tool parsed the configuration this kernel wrote.
- **runtime**: the tool ran the wired hook, or loaded the plugin, for real.
- **events**: the payload/transcript carried the fields the kernel reads, with the
  right values.
- **end to end**: a real host session produced a record that reached the store's
  reflection window.

`nebis adapters` prints the four levels per adapter, and `doctor` repeats them in
its table and names the gap for any adapter that is *in use* but not fully
verified — a missing Cursor is availability, not a warning about the loop. A
third-party adapter that declares nothing is shown as `····`, because a tier
alone is a promise the kernel has not checked.

## Knowledge levels

Nebis implements two knowledge levels itself and reserves a third for a team to
own. A level is a directory with the same shape: `skills/<name>/SKILL.md`.

| Level | Root | Written by | Use for |
|---|---|---|---|
| project | `<repo>/.nebis` | the kernel | reviewed project rules and skills shared through git, with operational logs kept local |
| team | `TEAM_DIR` (config) or `NEBIS_TEAM_DIR` | **outside** the kernel, read-only here | a team's published skills; approval and release are the provider's job |
| personal | `~/.nebis` (the `user` scope) | the kernel | anything true of you across repos |
| builtin | shipped with the package | the package | defaults |

Read order is project, then team, then personal, then builtin: a name the project
defines hides the team copy, which hides the personal one, and `nebis skills`
prints the loser as shadowed rather than listing a file nothing will load.
`nebis export --write` links the winning copy of each name, including team skills
when a source is configured, so one export gives the agent the whole ladder.

A provider also controls what it has published: the manifest's `skills` map marks
a skill `deprecated` (still loads, `doctor` says so) or `revoked` (not loaded at
all, and `export --write` removes the link it made earlier). Unknown statuses make
the source unusable rather than being guessed at.

The repository runs the whole round trip in CI — two fixture stores, a
`nebis-registry publish`, then the kernel reading the result — because the pair a
team actually installs is the registry and the kernel, not either alone.

`@nebis/registry` is a reference implementation of the producing end: it reads
several project stores, publishes a skill only when two or more arrived at the
same body, reports disagreement as a conflict rather than picking a side, and
carries a human's `deprecated`/`revoked` decisions across republishes.

`nebis status` and `nebis doctor --json` both carry the level as a `team` field —
configured or not, usable or not, which skills it offers — so a script does not
have to infer its absence from an empty defect list.

The team level is an **interface, not a feature**. The kernel does not publish,
approve, version or expire anything there; it reads a directory a registry (or a
git checkout, or a shared drive) already publishes, and never writes to it. The
contract is one manifest plus the store's own skill shape:

```text
<team dir>/
  nebis-team.json          {"schema": 1, "id": "platform", "name": "Platform Team", "version": "2026.12"}
  skills/<name>/SKILL.md
```

`--scope team` is refused by every write command — there is no store to write a
proposal, a counter or a memory row into — and `doctor` reports whether the
configured source is usable (`team: …`) or names what is wrong with it. Details,
including the validation a skill gets and what a future registry has to provide:
[references/team-provider.md](packages/skill/skills/nebis/references/team-provider.md).

The project root is discovered upward from the working directory: the nearest
`.nebis` store or `.git` root, never above the user's home. `~/.nebis` is the user
store and is never treated as a project marker, so a hook run from a subdirectory
lands in the repo's store rather than a new one.

For optional digest approval, version checks, receipts and change notices, see the [offline registry guide](packages/registry/README.md). A receipt verifies the received version only.

### Publishing to a hosted team brain

A team whose knowledge lives behind a hosted service gets an explicit route out:
`nebis publish`. The directory contract above stays read-only. Publishing is a
write through the platform's own team-routing wrappers
(`gbrain-put-smart.sh` for the write, `gbrain-query-smart.sh` for the read), and
the kernel treats the team brain — not its own exit codes — as the authority for
what teammates can read.

An item may be published only when every one of these holds:

- the proposal is in `merged/`: a human ran `proposal accept`, and that recorded
  approval is what publishing relies on;
- `PUBLISH_ENABLED` is not `false` (the default is on, because publishing is
  always an explicit `publish <id> --write`);
- it is a memory claim whose body is non-empty, below 64 KiB, names no local
  path, and whose project is not in `PUBLISH_DENY_PROJECTS`; when the claim is
  published from the user store, its merged memory row has to name a project of
  origin (a `.git` or `.nebis` root) — a claim that belongs to no repository is
  personal and stays local;
- for a skill, `PUBLISH_ALLOW_SKILLS=true` *and* a replay gate behind it. Skills
  are refused by default: a skill changes what every teammate's agent does, which
  is a wider blast radius than one claim.

`nebis publish plan` makes that decision visible without writing anything: kind,
project, body hash, target slug, policy and every reason an item is refused.
`nebis publish <id>` shows the same for one proposal, and only `--write` runs the
wrapper.

The result is never inferred from the wrapper's exit code. The wrapper writes
both the personal brain and the team brain, its default policy returns `1` when
either side fails, and a profile may switch to `both_optional`, where a failed
team write still exits `0`. So after a write Nebis queries the team brain through
`gbrain-query-smart` for the proposal id and body hash it embedded in the page.
`verified` means that lookup succeeded. A query miss is a `retryable-failure`,
two in a row become `needs-review`, and a page carrying the id with a different
hash — or a taken slug without the marker — is a conflict that is never
overwritten. The personal half is the platform's business; Nebis does not claim
to know whether it succeeded.

Two publishers cannot both write one proposal: each job takes its own lock
(`publish/locks/`) for the duration of the write, and the second process is told
the job is in progress rather than racing the first through the same "is it
already there?" check. Automatic retries stop after five attempts —
`retry-exhausted(5)` — because every failed wrapper run leaves another copy in
the platform's own pending queue; a person's explicit `publish <id> --write` is
not capped, and the count is visible in `publish status`.

`publish status` reports the last verification, and `publish status --verify`
asks the team brain again (read-only) and says whether each page is still there:
`verified`, `missing`, `conflict`, `unchecked` (the wrapper never routed the
query to the team) or `unreachable`. A recorded publication that is gone exits
`3`; a team that was not consulted does not, because nothing was lost.

`nebis pull` is the read side, and it is read-only. What the platform can return
is small: a query answers with *chunks* — one passage of a page, ranked by
similarity, with no frontmatter — and `--list` answers with the most recently
updated pages and no body. No wrapper returns a whole page, and asking for a
known slug does not find it. So `pull [words]` prints the excerpts the team
brain returned, each with its chunk index and score, and `pull --list` prints the
recent pages; a hit is marked when it is a page this store published. It writes
nothing, and that is the design rather than a missing feature: the direction is
one-way, my knowledge into the team, and team knowledge does not enter this
project's memory, skills or proposals. Exit `0` means the team answered, `1` that
it was not consulted, was unreachable or could not be read, `2` a bad invocation.

`nebis publish all` is the same route for everything that is waiting: every merged
proposal the policy allows that has no job yet, or a retryable one, published one
at a time under each job's own lock, with `--write` required as always. It never
overrides anything — a job parked for a person, a page whose body changed since
it was published, a job file nobody can read and a policy refusal are listed with
their reason and left alone, and `--force` is refused — and an item already
recorded as `verified` is skipped rather than re-asked of the team (`publish
status --verify` is the command that checks whether it is still there). One
failure does not stop the rest. The exit status is the worst outcome in the run:
`0` everything published was verified, `1` something is retryable (`publish retry
--all`), `3` something needs a person. Without `--write` it is a plan.

The search is not the only read. Measured on a live team brain: `query` ranks by
meaning, so a page written seconds ago is not among the hits for its own slug —
192 unrelated results and ours in none of them. The wrapper's `--list` mode is
ordered by `updated_at` instead, which answers the one question a publish asks:
did the write land. So a fresh page is accepted from the team's recent-page
listing when its slug is there and its `updated_at` is at or after the attempt
(two minutes of clock skew allowed), and `remote.via` records which read
answered — `query` found the page *and* its body marker, `listing` found the
page at this attempt and did not re-read the body. Every package in `publish
status` says which one it was, because they are not the same evidence.

`verified` is a fact about a moment, not a promise about now — a team admin can
delete the page, a restore can bring back a `verified` that stopped being true,
and the wrapper's team side can be queued instead of written. So `publish <id>
--write` re-checks the recorded answer before trusting it: a page that is gone
is refused (`needs-review(remote-drift)`, exit `3`) rather than reported as
already published, and `--force` puts it back, recording the override on the
job. Refusing again on the next plain `--write` is deliberate — a refusal that a
second command walks past is a suggestion, not a gate. When the question cannot
be asked (`unchecked`/`unreachable`), the recorded answer stands: not being able
to check is not evidence that a page is gone.

The local `publish/` directory holds one job per proposal plus a transition log.
`proposalId + bodyHash + provider` is the idempotency key, a retry verifies
before writing, and the body is regenerated from the merged proposal each time,
so the store keeps no second copy of team knowledge. The page carries
`nebis_proposal`, `nebis_hash`, `nebis_kind`, `nebis_project`, `project` and
`type`, in frontmatter *and* in a closing provenance line — a team-side update
can rebuild frontmatter, and the body marker is what survives it.

Onboarding is the platform's: SSO (`gbrain-oauth-helper.py register` for the
member credential, `ensure-login` for the user-bound token). Two things on that
path break the wrapper if left alone — the helper writes the three `team_brain`
values **quoted**, and the wrapper reads them with `awk`, so curl sees
`"http://…"` and fails with `Port number was not a decimal number`; they have to
be unquoted. And the routing template's `whoami` carries a trailing comment that
leaks into the token cache's `user_id`. Neither is something Nebis does: they are
what the platform installer currently produces, recorded here because they cost
an afternoon.

`nebis provider doctor gbrain` checks only Nebis's prerequisites: wrapper
executability, the routing file, whether routing is on, a user-bound token, and
one read-only team query. It never installs a wrapper, registers a member or
starts a login. That stays with the platform's `knowledge-cli doctor`, so there is
one installer and one diagnoser of the install. `withdraw` is deliberately
unsupported: the wrapper has no delete path, so the command marks the job
`withdrawal-pending` and says the page is still in team search rather than
pretending otherwise.

The platform contract was read from the wrapper templates the platform ships
(`setup-team-gbrain`, wrapper 0.59.1.0) and has since been exercised on this
machine with the *real* wrappers against a local stand-in for the team service
(`packages/cli/test/support/team-stub.mjs`) — including a run where the wrapper
exited `1` (its personal half failed) while the team page was written and
verified by query-back. The team service itself has since been measured (Phase A, `test/` namespace,
cleaned up afterwards): a second write to the same slug **updates** the page and
keeps every custom frontmatter key; the platform's semantic dedup **did not
fire** — two pages with identical titles were created side by side, because the
team `query` ranks semantically and never surfaced the sibling — so duplicate
pages, not silent merges, are the real risk; `both_optional` really does return
`0` when the team write failed (measured with the personal half succeeding); and
`delete_page` exists on the MCP surface as a 72-hour soft delete with
`restore_page`, but no wrapper exposes it.
[docs/team-knowledge-publish.md](docs/team-knowledge-publish.md) lists them as
Phase A, and
[docs/review-publish-2026-12-09.md](docs/review-publish-2026-12-09.md) records
the code review and the malformed-input simulation behind this design.

### Config

`builtin/defaults.json` < `~/.nebis/config.json` < `<repo>/.nebis/config.json`.
These keys are enforced:

| Key | Effect |
|---|---|
| `N_TASKS` | distinct sessions required for automatic batching in a window with S1 or S2 |
| `MIN_CONFIDENCE` | below it, a proposal is escalated to high risk |
| `SIGMA_MULTIPLIER` | replay gate threshold (`candidate - baseline > k·σ`, σ pooled from both samples) |
| `MAX_PROPOSALS_PER_BATCH` | pending-proposal ceiling at `propose` |
| `MAX_SKILLS` | Count visible descriptions after project, team, user and builtin precedence. On-demand skills count through the index. Projections include a future index and the proposed patch. |
| `CONTEXT_TOKENS` | nominal context for budget percentages (default 200000) |
| `SKILL_DESC_BUDGET_PCT` | description budget, measured from every skill's frontmatter; exceeding it escalates to high |
| `BUDGET_RATIO` | generated memory-skill budget; `doctor` reports the ratio and whether the budget is reachable at all |
| `AUTO_MERGE_ROLLBACK_DAYS` | `nebis audit` staleness window (default 7); covers merged proposals **and** memory claims no proposal accounts for (promoted ones included). An item older than `USAGE_RETENTION_DAYS` is never called stale on missing usage — `gc` pruned the evidence |
| `AUTO_MERGE_MEMORY_ADD` | `false` by default. When `true`, `reflect --done` may adopt a pending memory `add` with `confidence: high` **that the evidence earns** (the derived word must be `high` too), low risk, no escalations and every cited session observed; the merge is recorded as a forced `auto-merge`. DSH uses separate per-submission consent with `reflect-submit` |
| `DAILY_BATCH` / `WEEKLY_REPLAY` | times printed by `nebis schedule`; also turned into a crontab line or launchd plist by `--emit` (no daemon, and the kernel never installs the unit) |
| `QUEUE_RETENTION_DAYS` | `nebis gc` queue window (default 90) |
| `VERSION_RETENTION` | skill versions kept per skill (default 50) |
| `REPLAY_RETENTION_DAYS` | replay run window (default 90) |
| `BATCH_RETENTION_DAYS` | closed batch window |
| `REPORT_RETENTION_DAYS` | `reports/` window; the kernel writes no reports, but prunes files a tool puts there |
| `RECALL_LIMIT` | automatic context entries per injection (default 3, 1–50) |
| `RECALL_MAX_BYTES` | hard byte cap for one injected context, header included (default 1024) |
| `RECALL_MAX_TOKENS` | estimated-token cap for one injection, header included (default 320) |
| `RECALL_SESSION_BYTES` | rolling 24-hour bytes per project, host and session, including every header (default 2048) |
| `RECALL_MIN_SCORE` | minimum match score for automatic injection (default 2; manual `recall` ignores it) |
| `RECALL_SOURCES` | Additional sources for project recall, default `[]` |
| `RECALL_SEMANTIC_GROUPS` | Local synonym groups, default `[]` |
| `RECALL_TASK_TYPE` | automatic recall classifier, default `auto`, or fix to `simple-qa`, `bugfix`, `complex-dev` or `default` |
| `RECALL_TASK_BUDGETS` | per-type caps on `limit`, `maxBytes` and `maxTokens`, subject to the remaining session budget |
| `USAGE_RETENTION_DAYS` | `nebis usage` log window (default 180); also bounds recall-exposure history |

Schedule templates pin the working directory and `--scope`. Audit is read-only unless `schedule --rollback` is requested. Existing jobs stay unchanged. `export --write` removes managed links after a change to on-demand loading. Budgets count visible descriptions and the index. Exit cards may set `input: "artifact-stdin"` to feed snapshots to one checker and verify its SHA-256 receipt each time. `schedule --emit cron` and `schedule --emit launchd --job audit` only print templates.

## Risk and the gate

| Change | Risk | Handling |
|---|---|---|
| add a memory entry | low | accepted without `--force`; `proposal rollback` marks the merged entry |
| add a skill | low | requires a replay run that measured this body and clears the gate (pass counts for an `exit` card, 2 SE for a `number` card) |
| amend memory or skill | high | `--force` after human review |
| an `add` whose target now exists | high | rewritten to `amend` at `propose` time |
| an amend whose `baseHash` no longer matches | forbidden | rejected; re-propose against the current body |
| memory amend/retire without `memoryId` or a matching `baseHash` | forbidden | rejected; rollback restores the prior entry |
| retire anything | high | `--force` after human review |
| re-adding a claim that was retired or rolled back | high | `revives-<status>-claim`; retirement cannot be undone by the next reflection pass |
| adding a claim that is already merged verbatim | high | `duplicate-claim`; the generated skill would list it twice |
| any preset change | high | `propose` refuses it (the kernel never applies one, and a pending entry that can never merge would hold a slot); a hand-written one is moved to `rejected` at `accept`, without needing `--force` |
| the risk rules, thresholds or budgets | forbidden | `rule-tampering`; rejected at `propose` |
| `--force` past a rule | high | allowed, and the merged record keeps `forced: true` plus the exact `risk:`/`gate:` reasons it overrode. It never crosses a hash fence or rule-tampering |

Skill bodies are hash-fenced. `propose` records the current `baseHash`; `accept`
rejects an `add` over an existing skill and an `amend` whose base moved, so a human
edit is not overwritten silently. `proposal rollback <id>` restores the prior body,
and `versions <skill> --restore <hash>` restores a verified snapshot.

If a memory write succeeds but the proposal stays pending, repair the store and retry `proposal accept <id>` with the original review requirements. The kernel checks the proposal link, content and version chain before completing the merge without rewriting memory. Conflicts and older writes without a verifiable proposal digest stay pending for manual inspection of `memory.jsonl`. To undo the change, finish acceptance and run `proposal rollback <id>`. If the memory was rolled back but the proposal is still marked as merged, repair the store and retry the same command. The kernel checks the memory ID, content and version history. It refuses to change a different memory with the same proposal ID after a branch switch.

Memory amend/retire are high risk and must name a `memoryId`; the kernel records a
memory `baseHash` and rejects a stale one. Rollback restores the superseded/retired
entry and marks the replacement `rolled_back`. `nebis-memory` is a rendering of
`memory.jsonl`, so a rollback that leaves the claim in that file has not taken it out
of the agent's context: **`proposal rollback` and `audit --rollback` rebuild the
generated skill themselves** whenever the store already has one, and say so
(`nebis-memory rebuilt`). A store that never exported is left alone — a rollback does
not create an export. Run `nebis export --write` for anything else the rollback
cannot see, such as the links in a tool's skill directory.

### `--json` on failure

With `--json`, a failure is also a document on **stdout**, not just a line on
stderr — a script that asked for machine-readable output should not have to parse
prose to find out what went wrong:

    $ nebis usage skill nope --json   # exit 2
    {"error": "no skill nope", "code": 2}

The human line stays on stderr and the exit code is unchanged, so nothing that
reads only stderr or only the status is affected. Without `--json`, stdout stays
empty. Every refusal (`die`) and both crash paths (`reportCrash`, including
`NEBIS_DEBUG=1`) go through one writer, so the shape is the same whatever failed;
success payloads never grow an `error` key.

The success shapes are a written contract in `packages/cli/test/json-contract.mjs`:
each command lists the keys it always emits (`required`) and every key it may emit
(`allowed`). The smoke suite runs one probe per command against a store holding
one of each thing, and fails on a removed key *and* on an undocumented new one —
adding a field means editing the contract, which is the moment to ask whether it
belongs in the public shape. Renaming a key is how a downstream script breaks
without anyone noticing; this is the test that notices.

## Commands

```
init                    create the store for a scope (default: project)
hook --tool <id>        translate a native tool hook payload from stdin and queue it
record                  read a normalized record on stdin, queue it, decide trigger
setup [--tool <id>]      preview host wiring and local versions, add --write to apply
setup --uninstall [--tool <id>] [--write]  preview or remove managed hooks
demo                     try the full workflow in a temporary store
sync --tool zcode --db <file> [--session <id>] [--days 7] [--write]  preview or merge project usage
tasks [--days 7] [--prices prices.json]  inspect task boundaries, usage and acceptance
today                     review daily work, pending reviews and experiment progress
knowledge [--days <n>]    review guidance versions, recurring issues and skill changes
feedback --pending [--sample <percent>]  list tasks awaiting review
feedback [--task <id>] --accepted|--rejected|--corrected [--write]  preview or record one verdict or correction
feedback --task <id> --review-token <hash> --skip [--write]  skip this snapshot
feedback --task <id> --review-token <hash> --displayed --write  host confirms a sampled card was visible
experiment plan|start|stop|report [--days 14..30]  study project recall, add --write to start or stop
cost [--days 7] [--prices prices.json]  estimate observed costs by currency
cost --examples          print a local price table template
roi [--days 30] [--file pairs.json] [--prices prices.json]  review coverage, net savings and sensitivity
daily [--prices prices.json] [--impact pairs.json]  report the last 24 hours
weekly [--prices prices.json] [--impact pairs.json]  report the last seven days
stale [--file baseline.json] [--days 30]  flag guidance for review
pilot --file <path>      compare weekly strategy pairs, --examples prints a manifest
knowledge inspect        inspect local version IDs supplied on stdin
knowledge govern         preview a governance decision, confirm with reviewToken and --write
corrections             review repeated corrections and follow-up tasks
corrections review      preview a decision from stdin, add reviewToken and --write to save
patterns [--days 30]     find possible causes across sessions
compare --file compare.json [--write]  prepare a replay card without running it
recall --preview --task-type <type> -- <text…>  preview automatic context and limits
preflight --file <path>  check dispatch folders and acceptance hashes, --examples shows input
ranking [--task-type <type>] [--file <path> [--prices prices.json]]  preview weights, add --write to save
conflicts                find incompatible rules and source locations
improve [skill]          draft improvements for repeated post-read signals
improve --skill <name> --draft  show evidence and regression checks
lessons --file <path>    extract review drafts from controlled behavior checks
insights --html [--projects dir1,dir2] [--prices prices.json]  render the dashboard, add --write to save
recall <text…>          search local memory and skill descriptions (default 3 hits)
gaps                    find repeated signals across sessions (default 30 days)
health                  prioritize skills for review (default 30 days)
impact --examples       print editable paired task data as JSON
effects                 exposure, matched reads and later S1/S2 per knowledge version
insights                gaps, skill health, knowledge effects and paired costs in one view
impact --file <path>    compare quality and costs after review overhead
recurrence <id>         compare matching failures and corrections around a merge
outcomes                compare observed sessions in two windows (default 7 days each)
reflect --compact       show learnable records once and summarize the batch
reflection-usage        record DSH reflection usage from stdin for the selected store
reflect-submit          file memory additions from stdin and close the matching batch
reflect                 show the durable reflection batch (creates one if due)
reflect --done          close the open batch as consumed
reflect --cancel        discard the open batch
replay                  list replay tasks and recorded runs
replay run <task>       execute baseline and candidate, record a run
replay show <run>       show a recorded run
replay --examples       print starter task cards (never writes them)
status                  resolved scopes, config, counter, reflection batch
doctor                  per-adapter activation state and defects
adapters                capability tiers and package versions
adapters --apply        plan hook wiring (dry run); --write to apply
adapters --uninstall    remove the hook entries again
export                  plan skill and memory export (dry run)
export --write          symlink skills and generate nebis-memory
export --uninstall      remove the exported symlinks again
promote --projects <a,b>  promote claims seen in >=2 project stores to user scope
gc                      plan history retention (dry run)
gc --write              remove old queue/versions/replay/batches/reports
usage [kind] <name>     record that a skill/memory/proposal was read
usage skill <name…> --any-scope  record skill reads in whichever store holds each skill
audit                   report merged items past the T+7 window without usage, and every forced merge
audit --rollback        roll back stale merged items explicitly
analytics               what the loop produced: records, batches, proposals, reads
report                  the loop as one funnel, and refusals grouped by kind of no
trace <id|skill|session>  one chain: observation -> proposal -> merge -> reads
explain <code|proposal>  what one refusal means, or why one proposal is not moving
schedule                print the external daily/weekly/audit scheduler plan
schedule --emit cron    print a crontab block to stdout (--emit launchd --job <id> for a plist)
propose --file <json>   submit a proposal (evidence required)
proposal list           pending, merged, rejected and rolled-back proposals
proposal show <id>      full proposal for review
proposal accept|reject|rollback
skills                  list skills across scopes
skills audit|overlap|optimize [--dir <path>]  inspect skills and suggest changes without writing
versions <skill>        list stored versions
versions <skill> --restore <hash>  restore a stored version
versions <skill> --show <hash>     print a stored version's body without applying it
provider list           knowledge providers and this machine's readiness
provider doctor [gbrain]  publish prerequisites, read-only
publish plan            eligible work: kind, hash, slug, policy, risk
publish <id>            plan one approved proposal (writes nothing)
publish <id> --write    publish through the team wrapper, verify by query
publish all [--write]   publish every eligible item that is not published yet (never overrides)
publish status [--verify]  local publish jobs; --verify re-reads the team brain
publish retry [--all]   retry jobs whose failure was believed temporary
publish withdraw <id>   mark a page for removal (no platform delete path)
pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
```

`nebis --help` lists every flag.

Exit codes: `0` success, `1` runtime failure, `2` bad invocation, `3` refused by a rule, `4` duplicate or settled proposal, `5` a target was refused while others were written. `4` also covers acting on a proposal that is already rejected or rolled back — the message names which — while an id that exists in no bucket is a bad invocation (`2`). A proposal still in `merged/` is *not* settled: that is its normal state before a rollback, so a failed rollback reports its real reason (`version e070fe678212 not found`) and exits `3`. A misuse — an unknown `--tool`, an invalid `--scope`, a missing id or `--file`, stdin that is not JSON, `--tool` together with `--all`, a value flag given twice (`--tool a --tool b`) — exits `2` with one line and no stack hint, so a script can tell a call it can fix from a failure it cannot. `export` and `adapters --apply` exit `5` when any path is refused, so a chained command does not run as if every target had been written. `publish` exits `1` while a job is retryable, and `3` when it needs a person — a policy refusal, a conflict with the team's existing page, or an unsupported withdraw; `provider doctor` exits `1` when any check fails.

## Daily workflows

### Setup, transfer and review

`setup` targets the current project by default. For Claude Code or Codex CLI, replace `zcode` with `claude-code` or `codex`. Omit `--tool` only when exactly one supported host is detected. Use `--scope user` for personal wiring.

1. Preview with `nebis setup --tool zcode --json`. Check `wiring.privacy` for recorded events and context sent to the host. Setup does not sync a database, start an experiment or export all skills.
2. After review, run `nebis setup --tool zcode --write` to initialize storage, configure hooks and verify files. Check permissions in the host. Setup never grants trust.
3. Complete a real session, rerun the preview and check that `activity.lastSeenAt` advanced. Use `nebis doctor --json` to inspect host records and `nebis status --locale en` to check scope and reflection progress.

After moving or upgrading the CLI, preview and reapply to repair missing events and outdated paths. Version checks read local package metadata without downloading upgrades. Disabled, invalid or unsafe configurations exit 3.

To disconnect the same host and scope, preview `nebis setup --tool zcode --uninstall` and add `--write` to remove recognized direct hook commands. Custom hooks, trust settings and stored data remain. `setup` and `adapters` refuse symlinks and multiply linked files in host configuration paths. Updates keep a private backup and atomically replace the file in its directory, preserving permission bits. ZCode removal consults backups for the original switch and empty containers, preserving custom hooks added later. A sibling `.nebis-<digest>.created` marker identifies a new ZCode configuration. On reinstall, an `.origin` file can link the configuration to its original backup. Without reliable installation evidence, removal keeps the switch and outer containers. Updates stop if permissions cannot be preserved. After installation, `missingEvents` and `staleEvents` reflect the verification pass. Protect the full configuration backup, which can include unrelated secrets. Review paths in diagnostic output and local session IDs in queue, usage and trace data before sharing. Check Git exclusions for `.nebis/stats/` and logs, especially in older stores.

**Review existing guidance.** Run these checks independently. Both leave skills unchanged.

```bash
nebis conflicts --json
nebis improve --days 30 --json
```

`conflicts` conservatively checks explicit JDK versions, package managers, assignments and opposing requirements, listing source locations. Automatic recall withholds conflicting sources in the active store. Manual lookup still shows them. Review conditional rules by hand. `improve` requires the same specific signal to appear first after a verified current-version read in at least two sessions. It suggests lines, a draft and checks without changing a skill.

**Prepare a paired evaluation.** `preflight --examples` prints a template. Prepare `manifest.json` for your tasks, then supply `checks.json` and `pairs.json` after both runs have been evaluated. Each command takes a separate input file.

```bash
nebis preflight --examples
nebis preflight --file manifest.json --json
nebis lessons --file checks.json --json
nebis ranking --file pairs.json --json
nebis insights --impact pairs.json --locale en --html --write
```

Keep the acceptance file outside the task folders. `preflight` resolves paths relative to the manifest. Each independent arm must contain identical `task.txt`, target source and optional `prior.txt`. A candidate can have a separate `context` file or an exact `append` suffix. Set SHA-256 `hashes` for the source, reference and original prompt to detect identical changes to both arms. Any failure exits 1 and returns empty `dispatch`. Use only the returned absolute paths and recheck after changes. No code runs. File isolation and full acceptance-file matches do not detect semantic leakage.

`lessons` takes a `measurements` object. For topic `X` include a failing `Xpre`, a passing `Xgold`, and paired `Xb1`, `Xc1` rows. Each has the same boolean `checks`, such as `{"cache":{"restored":true}}`. Optional `requirements` keyed by `X.cache` can supply a reviewed business requirement. Drafts are review aids and cannot establish proposal evidence.

Annotate task pairs with both anonymous `sourceProject` and `targetProject` codes to populate `impact` → `breakdown.transfer`. Different codes indicate a cross-project trial. Missing codes stay unknown. Only cross-project rounds declaring exactly one versioned item contribute to per-target portability estimates. One target or one improvement cannot establish general usefulness.

### Daily reviews and longer trends

```bash
nebis today
nebis feedback --pending
nebis feedback --latest --accepted
nebis feedback --batch 0123456789abcdef01234567,123456789abcdef012345678 --accepted
nebis feedback --task 0123456789abcdef01234567 --test-result checks.json
nebis knowledge --days 30 --json
nebis insights --days 90 --html
```

`today` is a read-only summary of the last 24 hours, outstanding reviews and proposals, experiment progress and up to three actions. `feedback --pending` lists tasks awaiting review. When a delivery qualifies, both highlight one task with a fixed task ID, `reviewToken` and a preview command you can copy. With `--json`, look for `previewCommands` under `pending.review` in `today` or `review` in `feedback --pending`. If the delivery lacks a reliable identifier, check the list manually. Avoid guessing by recency. For an interactive review in a terminal, run `nebis today --review`. It shows only the featured card, takes a verdict (accepted, corrected, rejected or skip), optionally asks for measured human minutes, and writes only after a final confirmation; skip does not ask for minutes, and cancelling or ending input writes nothing. The snapshot is still checked by `reviewToken` on confirm, and only that one task changes while other pending reviews stay untouched. It refuses non-terminals and `--json`, where the preview command from `today` remains the path.

1. Check the project, host, time and task ID. Copy the preview command for that task, for example `nebis feedback --scope project --task <id> --review-token <hash> --accepted`. You can choose `--rejected`, `--corrected` or `--skip` instead.
2. To record measured time or cost purpose, include `--minutes 8 --maintenance 2 --purpose delivery` in the verdict preview with your actual values. Omit these options when skipping.
3. Check the preview, then run the confirmation command it supplies (`writeCommand` in JSON). Keep the scope, task ID and `--review-token` intact. Only `--write` saves the decision. Refresh the list and preview again after new activity, test results or feedback. Skipping leaves acceptance unknown for this snapshot. A correction reopens review and rules out a first pass even if the next review succeeds.

If ZCode usage is missing, you can choose `nebis sync --tool zcode --db <file>` to preview usage metadata for this project’s root sessions and child requests. Add `--write` to import after checking it, then refresh the review card. Opening the review list never searches for or reads a personal database. Usage alone cannot establish acceptance or knowledge adoption.

`feedback --pending --sample 20` filters the current list to a stable 20% by task digest (range 1–100%). `--latest` only previews and requires an explicit ID for ties. `--batch` checks all IDs before writing. Minutes apply to each task.

`--test-result` accepts a project-relative JSON file up to 64 KiB, such as `{"status":"passed"}` or `{"status":"failed"}`, or a Jest/Vitest summary with `success`, `numPassedTests` and `numFailedTests`. An optional `taskId` must match. Only the digest, time, status and task ID are retained. The CLI runs no scripts. A test receipt alone leaves business acceptance unchanged.

`tasks`, `daily` and `weekly` list feedback received in the window under `periodFeedback`, including late reviews without recounting earlier charges. Claude Code splits multi-task usage by verified timestamps and requests. For multi-task Codex sessions, `sessionUsage` retains transcript totals and failures that cannot be assigned to individual tasks. See `attribution` for per-task provenance. ZCode charges outside verified sync intervals stay unknown. Sync the reporting window again before using cost per accepted delivery.

`knowledge` groups exposures, reads, artifact-linked adoption, recurrence and associated costs by version. `issues` distinguishes missing guidance, missed recall, unread injections, failures after reads and expired guidance when evidence permits. `workflows` links drafts, replay runs, proposals and review commands. No weights change and no replay or approval runs automatically. Shared task costs can overlap across items.

Dashboard trends use UTC months and task types. Boundary months can be partial. Recurrence counts later distinct sessions with a matching fingerprint in the same project, host and source within the window, divided by sessions with comparable signals. Follow flagged tasks to anonymous rows and linked guidance. `breakdown.transfer.projects` compares local and transferred guidance per target. Target labels such as `T1` are local to the paired file and independent of dashboard projects. Only batch net savings deduct shared overhead.

### Reflection usage and panel reviews

Use matching 0.6.1 versions of the DSH plugin and CLI. The plugin uses `nebis reflection-usage --scope user|project --json` to register a random request ID before invoking a model and finalize it on success, failure or cancellation. Unsent calls are excluded. Replaying a receipt is idempotent. A new model retry has its own ID. The selected store retains measurements under `stats/reflection-usage/` without prompts, responses or raw request IDs. Receipts do not open new batches.


**Version self-check.** A mixed plugin and CLI silently work with the older capability, which reads as missing data. When their versions differ, the inbox and the status view name both versions and ask for a matching upgrade. An unreadable kernel version stays unknown rather than being reported as a mismatch.

`cost.usage.reflection` identifies the reflection share of maintenance costs. `today --json` exposes `reflectionUsage`. Windows use the call start time and distinguish automatic and manual runs. A reported total without cache details can supply tokens alone. Missing usage, rates or receipts leave cost per accepted delivery and its score unknown. Priced subtotals remain visible. Paired comparisons use only the supplied `overhead` and do not subtract these local charges again.

**Knowledge governance.** In Knowledge → Knowledge impact, or `governance` in `nebis knowledge --json`, review the leading suggestion before expanding others. Check conflicts, expiry, duplicate claims, overlapping skill descriptions and uncertain effects. Only independent sessions with adoption proof and explicit rejection of that version count as sustained negative evidence. Two suggest lower priority, three suggest a pause and five suggest archiving a memory. These are manual checks. Overlapping descriptions do not prove identical behavior. Reads or corrections following exposure alone cannot change policy.

Send `{"ids":["<full version ID>"]}` on stdin to `nebis knowledge inspect --json` to inspect local content. Preview `nebis knowledge govern --json` with `{"action":"revise","ids":["<full version ID>"],"text":"Complete new text","reason":"Reason for the edit"}`. Review, add `reviewToken` to the same object, then repeat with `--write`. Use two versions of the same kind for `merge`, primary first. Omit `text` for `archive`, `restore`, `demote`, `pause` and `resume`. Memory merges preserve sources. Restore either eligible old ID in `governance.history` to undo the entire merge, newest changes first. Before rolling back an older proposal, undo later governance edits and proposals in reverse order. Skill edits create pending proposals or return manual guidance for missing sources. Review replay and acceptance separately. Pause a secondary skill separately and use `versions` to inspect or restore prior content. A pause affects automatic recall only. Resume removes the manual override. Preview exports separately.

**Independent pilot.** Generate JSON with `nebis pilot --examples` and review locally with `nebis pilot --file pilot.json --json`. Each file covers one user and week, project, host, model and acceptance standard. Verify fresh tasks, separate sessions and no contamination before entering data. Task `humanMinutes` covers explanations, corrections and repeated operations. Count additional maintenance, rework, paid charges and tokens once in batch `overhead`. Use actual bills in one currency for `paid`. Omit unknown measurements. Never convert tokens to time. Optional `audit` covers first eligible writes on new installations, daily reminders and verified recovery of automatic changes.

Start with `coverage`, response by arm, first pass, final quality and recurrence. `humanMinutes`, `money` and `tokens` each report `netSaved` and `withoutBestNet` on double passes, retaining full overhead. A zero baseline supports absolute differences only. Considering a candidate requires at least three independent double passes, three applicable recurrence responses, complete feedback, no quality loss, 30% lower recurrence, 20% less intervention, at most five weekly maintenance minutes and robust positive savings in all three units. Examples and insufficient evidence keep the current strategy. The report never changes weights. `ranking` has a separate paired file format and prioritizes quality. Cost promotions must survive removal of the best task. Re-evaluate new weight snapshots after dependency changes.

**Repeated corrections and follow-up.** Open Knowledge → Repeated corrections in DSH. The last 30 days are grouped by project, host and independent session. Verify the scope even for equal fingerprints. Pairs among the five latest singleton fingerprints per source can help spot paraphrases, but older matches may be missed. Temporary requests, tool failures and retries in one session cannot establish recurrence. A historical digest cannot recover the original words or their duration. Edit the object, constraint and change manually or explicitly authorize the host model to classify just two summaries you provide. This consumes reflection quota. Manual review remains available offline.

Run `nebis corrections --json` for candidate IDs, evidence and reviewed rules. Send `{"action":"accept","id":"<id>","sameScope":true,"object":"Production config","constraint":"Preserve files","solution":"rule","text":"Keep existing settings"}` on stdin to `nebis corrections review --json`. Check the preview, add the returned `reviewToken` to the same input and repeat with `--write`. An `ignore` decision needs only `action` and `id` at preview. Preferences (`memory`), project rules (`rule`) and skills (`skill`) require separate proposal review. Project rules and skills in user scope, regression tests (`test`) and check tools (`lint`) remain manual actions. For follow-up use `action=check`, `id`, `taskId`, boolean `applicable`, `repeated` and `adopted`. The last two allow `null`. Recurrence uses applicable independent tasks with explicit feedback. Only tasks started after a proposal took effect count toward missed recalls for that version. Earlier manual reviews are retained. Inspect matching, provision, adoption, acceptance, suspected false matches, misses and unresolved tasks separately.

The DSH inbox shows the time and receipt for the current turn. It distinguishes a missing event, a pending write, a configured skip, a failed command and an unconfirmed result. Only a successful command with a matching receipt confirms recording. First observation may differ from first installation. Open the connection check from the inbox to investigate.

**Review from a DSH receipt.** This shortcut uses the user store with the 0.6.1 plugin and CLI. The host matches the project, session, task or turn ID and corresponding queue entry locally. A unique match to the pending snapshot lets you click **Review this delivery** within five minutes of receipt. The click only opens that card. If the receipt expires, is ambiguous or fails to match, select the task manually in **Inbox → Review tasks**. A late receipt for an order export cannot replace a login page task under review.

Choose **Pass**, **Fail**, **Needs correction** or **Skip**. Check the project, time and task ID in the preview, then click **Confirm decision**. The panel checks both the task ID and `reviewToken` at preview and write time. If the snapshot changes or the receipt expires, preview again from the manual list. Skipping leaves acceptance unknown. A passing test alone cannot establish acceptance.

**Experiment prompts and reporting.** DSH windows share at most one proactive prompt per user per local calendar day. During an experiment only sampled tasks qualify for prompts. The manual list stays available. Each arm samples tasks at assignment with probability 20%. Assignments stay fixed and there are no retrospective draws. `feedback --pending --sample` only filters the list.

Only a host that can confirm the sampled review card was visible to the user may run `nebis feedback --task <id> --review-token <hash> --displayed --write`. Background queries, prefetches and preview commands do not count as displays. Leave visibility unknown if unconfirmed. Record displays and responses independently. Neither implies the other.

Check `reviewSampling` by arm in `nebis experiment report --json` for sampled tasks, confirmed displays, explicit responses, skips and missing responses. The display rate lower bound and response rate both use the original sampled count, including unknown displays, skips and nonresponses. Manual feedback without `--review-token`, feedback on unsampled tasks and diagnostic reviews are reported separately from sampled responses. `reviewSampling.displayChannel` names the arm host's display channel: `panel` for hosts with a card panel, `none` for hosts without one (such as ZCode), and `mixed` or `unknown` when it cannot be told. With a channel and zero sampled responses, **stop assessing effects** and investigate visibility and missing responses first. Without a channel the warning says to judge effects from explicit acceptance and correction evidence; zero responses no longer imply refusal. `--displayed` remains the only trusted record of a user-confirmed display; printed lists do not count.

`effects --json` retains session summaries and lists `taskEvidence` and unassigned exposures by version. Evidence from another task in the session cannot stand in for this task. Each version in `knowledge --json` includes up to ten recent single-version tasks under `tasks.rows` without prompts or paths.

### Recall sources and missed matches

Inspect `autoRecall` in `nebis adapters --json`. Preview Codex CLI wiring with `nebis setup --tool codex` and review trust in `/hooks`. OpenCode 1.x supports `NEBIS_OPENCODE_AUTO_RECALL=1`. DeepSeek Harness accepts `autoRecall: true` in plugin configuration. OpenCode 2.x and Cursor have no automatic injection here. Check the host version and which material its model may receive.

Automatic recall defaults to one store. To opt in, add the desired fields to a trusted project's `.nebis/config.json`. Both arrays default to empty.

```json
{
  "RECALL_SOURCES": ["team", "user", "builtin"],
  "RECALL_SEMANTIC_GROUPS": [["export orders", "导出订单"], ["idempotency", "幂等"]]
}
```

Precedence is project, team, user and built-in. The user source supplies only general memories promoted from at least two distinct projects. Sources share a budget, duplicate checks and conflict checks. Local synonym matching adds up to two points per group. Configure up to 64 groups of 2–12 phrases each. Check sources and scores with `recall --preview --json` before enabling delivery to the host model.

Inspect `recall` in `tasks --json` and `recallReasons` and `recallSkipped` in experiment arms. Decision logs store only time and category counts. A task counts as unexposed only when every prompt explicitly skipped injection. `recordedCoverage` divides recorded positives by all tasks, `observationCoverage` measures the known share and `rate` uses known observations only. Missing read evidence stays unknown. Baseline suppression and no matches are tracked separately.

### Import local usage and review tasks

**Inspect existing tasks first.** Run these read-only commands at the project root. No database, price list or pair file is required.

```bash
nebis tasks --days 7 --json
nebis daily --locale en
nebis weekly --locale en
```

**Optional ZCode usage import.** Substitute your database path and root session ID. The command previews the import. After review, add `--write` and rerun `tasks`.

```bash
nebis sync --tool zcode --db ./usage.db --session root-id --days 7
```

`sync --tool zcode` reads only the saved project snapshot. Importing requires an explicitly selected local ZCode SQLite file. It opens the database read-only using `/usr/bin/sqlite3` or, if unavailable, `node:sqlite`. It checks root session ownership against the project and includes descendant requests. Omit `--session` for all matching roots. Every invocation rechecks the window (default seven days). Review the counts, then repeat with `--write` to merge by request ID into `.nebis/stats/sync-zcode.json`. No background sync runs. Repeating a request updates its metadata without counting it twice. Distinct retries still cost tokens. Requests with IDs are matched directly. Anonymous Stop snapshots are replaced only within verified sync intervals. If an older snapshot lacks a start time, sync the full reporting window again.

Only selected session, request and turn columns are queried. Stored rows contain hashed identifiers, time, checked model and variant labels, child and retry flags, token counts and tool counts. No message bodies, prompts, tool output, configuration or raw session IDs are imported. Linked databases and sidecars are rejected. Keep the database private and remember that shell history may retain paths and IDs.

ZCode, Claude Code and Codex CLI `UserPromptSubmit` hooks record task boundaries without prompt text. An explicit task ID takes precedence. A repeated turn is deduplicated. Without an ID, a new request starts a task while recognized continuations and corrections stay with the previous task. Check inferred boundaries. Events use task or turn links before timestamps. Older records without boundaries fall back to one task per project, host and session, with unknown turns.

**Record manual feedback.** The example omits `--review-token`, so the experiment counts it separately. To respond to a sampled review, keep the task ID and token from the card’s preview command. Substitute the task ID and measured minutes. This previews a correction.

```bash
nebis feedback --task 0123456789abcdef01234567 --corrected --minutes 8 --maintenance 2 --purpose delivery
```

Choose a retained task in this project by its full 24-hex `tasks` ID. Omit `--task` only for a unique match. Choose exactly one of `--accepted`, `--rejected` or `--corrected`. Preview first, then add `--write` to append. A correction rules out first pass and reopens a reviewed task. Otherwise the first explicit verdict determines first pass. Execution success alone leaves acceptance unknown. The latest explicit verdict, human minutes (`--minutes`) and maintenance minutes (`--maintenance`) are independent. Use nonnegative minutes, including zero when measured. Omitted values do not imply zero. `--purpose` labels task costs as `delivery` (default), `maintenance` or `experiment`.

**Optionally attach proof of knowledge adoption.** Importing usage alone cannot reconstruct knowledge versions. Check for a prompt hook task boundary and a version actually shown or read in `tasks --json`. If both `knowledgeIds` and `readIds` are empty, record manual feedback without `--proof`.

```bash
nebis feedback --task 0123456789abcdef01234567 --accepted --evidence test --knowledge skill:orders@0123456789ab --proof proof.json
```

For `--proof` or `--test-result`, check the file path and preview, then add `--write` to the same command, keeping the original task ID and any token. `--evidence` defaults to `user`. A `test`, `ci` or `commit` label and a versioned `--knowledge` ID alone are manual claims. For `--proof`, supply one of these three labels, `--task` and an exact version from that task’s `knowledgeIds` or `readIds` (`skill:orders@0123456789ab` or `memory:build@0123456789ab`). Use exactly four fields in `proof.json` and substitute the artifact’s actual lowercase SHA-256.

```json
{"taskId":"0123456789abcdef01234567","knowledgeId":"skill:orders@0123456789ab","file":"checks/result.json","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
```

Both files must be regular files under the project root, addressed relative to it, without links or `..`. The manifest is limited to 64 KiB. Feedback stores its digest. The check binds bytes to a task and version. It does not run tests, authenticate a commit or establish that the knowledge caused the result.

### Observe automatic recall in normal work

```bash
nebis experiment plan --days 14
nebis experiment start --days 14 --write
nebis experiment report --prices prices.json --json
```

Project scope only. `plan` and `report` are read-only. `start` and `stop` preview unless given `--write`. Choose 14–30 whole days at start (default 14). The window is locked. Use `nebis experiment stop --write` to end early. **Save feedback before stopping the experiment or letting it expire.** Later entries are excluded from that round. Save the report before starting a new round.

With prompt hooks active, each eligible new session is assigned once, targeting 1:1 by task type and tool. All tasks in that session stay together. Baseline skips automatic recall and candidate follows normal policy, which may also skip injection. Run each real task once. Existing sessions and historical imports cannot provide a retrospective control group. Inspect assigned, matched, missing and contaminated counts. Baseline exposure or use stays in its assigned group. Deltas subtract baseline from candidate, weighting observed sessions equally after averaging known tasks within each. Amounts state their price basis: `estimate` for local rates on measured usage, `scenario` for hypothetical amounts, `unknown` without a price source, and `mixed` when one currency mixes bases. A cost delta needs one shared known basis and stays empty otherwise. Model strata are retrospective. Pointwise 95% Hoeffding bounds for binary metrics assume independent sessions and exclude missing outcomes. Sparse feedback, repeated looks and early stopping limit inference. No causal conclusion follows.

### Offline reports and task costs

```bash
nebis tasks --days 7 --json
nebis cost --examples
nebis cost --days 7 --prices prices.json
nebis roi --days 30 --file pairs.json --prices prices.json
nebis daily --prices prices.json --impact pairs.json
nebis weekly --prices prices.json --impact pairs.json --locale zh
nebis insights --projects dir1,dir2 --prices prices.json --html
```

`tasks` and `cost` default to seven days and accept exact `--tool` and `--model` filters. `tasks` excludes mixed-model tasks when filtering by model. Task amounts require complete pricing in one currency.

Host and plugin records use uncached `billing.input` by default. Set `billing.inputIncludesCache: true` on ingestion if the provider includes both cache reads and writes in its input count. The kernel subtracts both before storage. Always use disjoint counts in pair files. Plain `record` entries have source `agent` and are excluded from host observations. Use pair files for separately measured comparisons. Scenario prices are preview-only for ranking. Verify the rates and use `basis` of `estimate` before saving weights with `ranking --prices`.

Use `cost --examples` to build a local `prices.json`. The top-level `basis` defaults to `estimate`. The example uses `scenario` for hypothetical rates. Replace the example rates per million tokens for `input`, `cacheRead`, `cacheWrite` and `output`. `cost` uses the selected store’s `prices.json` unless `--prices` supplies a file. It matches `provider` and `model` exactly, selects the latest `effectiveFrom` on or before the UTC usage date, and reports coverage and subtotals by currency. Missing usage or rates leave the amount unknown. These are offline estimates, separate from provider invoices.

For paired `impact` data, `baseline`, `candidate` and `overhead` can each include `billing` with `provider`, `model`, `ts` (ISO date or timestamp with zone) and the same four token counts. Match the run model. Supply all four nonnegative integers together, summing to `tokens`, to price a row. For example, `{"provider":"demo","model":"m1","ts":"2026-02-01","input":700,"cacheRead":100,"cacheWrite":0,"output":200}` covers 1,000 tokens.

`roi [--days 30] [--file pairs.json] [--prices prices.json]` applies the time window only to everyday activity. Without pairs, check coverage. With a file, review the **whole batch**. Net savings use all double-pass rounds less maintenance once. For sensitivity, take the median within each task, give tasks equal weight, then remove the largest positive task if another remains. Check the quartiles and whether net savings turn negative, including the monetary result. Missing required quantities, rates or a common currency leave monetary savings unknown.

`daily` and `weekly` cover the last 24 hours and seven days. Both accept `--prices` and a whole `--impact` attachment. Use `--locale zh` for Chinese text in the main reports, `setup`, `status` and `doctor`. JSON field names and reason codes stay stable.

`insights --projects dir1,dir2` builds a local `dashboard` with task rows and per-project `summaries`. Compare daily and model breakdowns, pricing coverage by currency, skill context and knowledge exposure, reads and adoption. Explicit projects get labels `P1`, `P2` in order. Model, skill and knowledge labels use digests. Dates use the last host record in UTC or task start when absent. `--prices` supplies a common price file, otherwise each store uses its own. Other sections still describe the current store. Inspect the full report before sharing.

### Reading the efficiency score

Use `nebis roi --days 14 --prices prices.json --json` to compare two adjacent 14-day windows. `daily`, `weekly` and `roi` report the same `efficiency` measures for their respective windows. Check `coverage.pending` and each metric’s `current` and `previous` counts before interpreting a change.

| Metric | Weight | Numerator / denominator |
| --- | ---: | --- |
| `firstPass` | 30% | First passes / tasks with a first-pass determination |
| `correction` | 20% | Corrected tasks / tasks with known correction status |
| `recurrence` | 20% | Recurring sessions / comparable new sessions. Use the highest proposal rate, subtracting prior cumulative counts for the same proposal. |
| `costPerSuccess` | 15% | Estimated cost of all attempts / explicitly accepted deliveries. Human minutes use the same denominator separately. |
| `turns` | 10% | Total interaction turns / tasks with recorded positive turns |
| `maintenance` | 5% | Maintenance minutes / tasks with recorded maintenance time |

Both windows need a denominator of at least three per metric, including each comparable proposal. Across both windows, tasks must cover at least 14 distinct UTC dates within a span of at most 30 days. A daily comparison alone cannot qualify. Check task IDs for conflicts or overlap, dates, models, failures, acceptance, human minutes, complete same-currency estimates and history warnings. Missing evidence yields `insufficient-data` and a null total. No zeros are imputed and weights stay fixed.

If the total is missing, check the reasons in `efficiency.coverage.pending`.

| Reason | Check first |
|---|---|
| `recurrence` | Only proposals applied within the two windows and still `merged` qualify. The previous window needs an eligible proposal and comparable sessions. Proposals first applied in the current window alone cannot qualify. |
| `history` | Inspect `excluded` and `warnings` in `tasks --json`. Excluded records or incomplete history in either window block scoring. This includes manual `record` entries with the default `agent` source. |
| `pricing` | Check effective dates and rates and confirm `estimate` pricing. The example uses `scenario` for hypothetical rates. |

Only first pass favors increases. Each metric starts at 50 and adds 50 times the favorable difference divided by the larger value. Two zeros tie. Any metric regression, higher failure rate, lower acceptance rate or higher human minutes per success caps the weighted score at 49. The score describes observed change and cannot establish causality.

`accounting.purposes` separates delivery, maintenance and experiment costs. `perAcceptedDelivery` divides all attempts including overhead by accepted **delivery** tasks only. Missing delivery verdicts, no accepted deliveries or incomplete or irreconcilable prices leave it unknown. Minutes stay separate. `--prices` applies to measured usage and priced pair comparisons. `scenario` models hypothetical amounts and cannot produce an efficiency score. `estimate` applies local rates to measured usage. Check actual charges against the provider invoice.

`adoption` separates exposure, read, proof-linked adoption and acceptance of those tasks by knowledge version. Recurrence checks matching fingerprints in later independent sessions for the same project, tool, source and version. Without comparable sessions the rate is unknown. Each report lists up to three priorities in `priority`, deduplicated by action and item. Review the evidence before acting.

### Review guidance and prepare a comparison

Run `nebis skills audit --dir ./extra-skills`, `nebis skills overlap --dir ./extra-skills` or `nebis skills optimize --dir ./extra-skills` to review inventory and description costs, overlapping triggers or suggested edits. The optional directory augments the project or user store. Its read history is unknown. Linked entries are skipped. Core description cost rounds up one token per four UTF-8 bytes per skill. Missing reads alone cannot justify removal. `nebis improve --skill x --draft` adds evidence and regression checks for the current version. All four commands are read-only.

`patterns --days 30` groups related fingerprints across at least two identifiable host sessions from the same source. Check category, variants, dates and confidence before attributing a cause. `stale --days 30 [--file baseline.json]` flags guidance for review without changing it. Missing recorded use alone does not establish obsolescence. In the optional baseline, replace the sample version with the current 12-hex suffix, the package range with its exact declaration in `package.json`, and the file hash with the 64-hex SHA-256 of the project-relative file.

```json
{"items":[{"knowledgeId":"memory:build@0123456789ab","dependencies":{"typescript":"^5.6.0"},"files":{"tsconfig.json":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}}]}
```

`compare --file compare.json [--write]` previews an `artifact-stdin` replay card. `--write` creates the card without overwriting an existing one. Neither mode runs the checker. Add `runId` to the manifest to inspect a specific recorded measurement. Review the card and script before running a replay separately.

```json
{"id":"rt-check","target":"build-guide","baseline":"before.md","candidate":"after.md","checker":"node check.mjs","runs":3}
```

### Ranking and local reports

Use `nebis ranking --task-type bugfix --file pairs.json` with pairs chosen for that category. The flag targets a separate snapshot for `simple-qa`, `bugfix`, `complex-dev` or `default`. It does not filter the file. Preview `nebis recall --preview --task-type bugfix --json -- "fix order export"` to check selection, weight source and manual-only skips. Automatic recall prefers a matching type and version, then a global weight, then relevance. `auto` is available for recall preview only. `nebis ranking --task-type bugfix --uninstall --write` clears just that category.

`ranking` shows the global snapshot by default. Preview measured pairs with `--file`. Only single, versioned items in `source: real` data with at least three independent tasks can be reweighted. Mixed quality changes or a single regressed task leave the weight unchanged. With no improvement, two to four regressed tasks receive ×0.9 and five or more receive ×0.75. With unchanged quality, a cost penalty requires negative total and median task savings for the same metric. Three or four double-pass tasks receive ×0.9, five or more ×0.75. Quality gains without regression or qualifying savings receive ×1.25. Explicit `ranking --file pairs.json --prices prices.json` substitutes estimated money for tokens and keeps minutes and corrections in the decision. This never overrides relevance thresholds or budgets. `ranking --file pairs.json --write` replaces the global snapshot for that scope. They expire after 30 days and apply only to the measured version. `ranking --uninstall --write` clears the global snapshot. `insights --html` prints standalone HTML. Add `--write` to save it under `reports/` and `--json` to get its path. Review metrics and identifiers before sharing.

`ranking --file` previews `manualOnly: true` for a single version with at least five independent, individually attributed tasks when every round regressed from pass to fail, or when every round passed on both sides, cost strictly increased and neither minutes nor corrections fell in any round. Cost uses tokens by default. With `--prices`, every round must cost more at one common price version. Only `--write` pauses automatic injection. Manual `recall` stays available. Older snapshots retain their weighting behavior. A version change, expiry or uninstall ends the pause.

### Investigate repeated signals and measure costs

```bash
nebis gaps --days 30 --limit 10
nebis health --days 30 --json
nebis impact --examples
nebis impact --file pairs.json --json
```

`gaps` groups concrete S1 and explicit S2 references by project, host and source. It counts distinct observed sessions, ignoring retries, host markup and vague references. Use `--tool` to filter a host and `--limit` for 1–50 groups. `nebis gaps --show <hash>` also returns up to three local session IDs and dates for `nebis trace <session> --kind session`. Keep these IDs private. `investigate` suggests checking evidence, `review` points to pending proposals, and `recurrence` points to merged proposals. Shared evidence alone cannot identify a root cause. `reflect --compact --json` lists up to three `repeated` groups in the snapshot. Each zero-based `recordIndexes` entry points into the returned `records` array.

`health` associates current skills with retained host sessions and session-linked reads in one store. Two distinct sessions with S1 or explicit S2 prompt review. Same-session signals alone cannot establish causation. A last recorded read outside the window at least 30 days ago can be `stale` if history is available. Check coverage when evidence is missing. Reapply `--auto-recall` after preview to add the `PostToolUse` matcher for `Read`. Only a successful read resolving to a managed `SKILL.md` in the active store counts. Suggestions, ordinary files, failed reads and generated indexes are excluded. No skills are edited or retired.

Save `impact --examples` output to a private file outside version control. Replace all values and use `source` of `real` only for measured tasks. Use a unique combination of `taskId` and `round`. Compare `baseline` and `candidate` under identical starting conditions, `model` and `acceptance`. Record `passed`, `corrections`, `humanMinutes` and `tokens`. Put additional review and maintenance minutes and tokens in `overhead` once per batch. Quality covers every pair. Corrections and cost deltas cover pairs passing both runs. Net savings subtract the entire overhead. Any regression takes priority, fewer than three distinct tasks with a double pass give insufficient evidence, and no double passes means unknown savings. Results depend on the supplied data and cannot establish causality.

### Automatic recall and recurring errors

```bash
nebis adapters --apply --tool zcode --auto-recall
nebis adapters --apply --tool zcode --auto-recall --write
nebis doctor
nebis recurrence p-20261214-001 --days 7 --json
```

Preview first, then write to the user configuration. Check the pinned CLI path and rewire if the installation moves. For a single repository, add `--scope project` to both commands and review the workspace hooks in ZCode. Uninstall with `nebis adapters --uninstall --tool zcode --write` in the same scope. Installation does not grant trust. Avoid wiring both scopes for one repository.

`nebis recall --preview --task-type bugfix -- "fix order export"` shows the classification, header cost and remaining budget without recording exposure. For `recall`, `--task-type` requires `--preview` and overrides `RECALL_TASK_TYPE` in `.nebis/config.json` (default `auto`). `RECALL_TASK_BUDGETS` sets `limit`, `maxBytes` and `maxTokens` by type. Defaults are 1 item, 384 bytes and 96 tokens for `simple-qa`, and 3 items, 768 bytes and 192 tokens for `bugfix`. `complex-dev` and `default` inherit global limits. Task budgets can only tighten global limits. The token estimate rounds UTF-8 bytes divided by four up to the next integer.

Automatic matching filters common question wording such as “what is” and preserves uppercase acronyms such as `CAN`. In `recall --preview --json`, `decision.action` is `inject` or `skip`, `reason` explains the overall decision, and `skipped` counts inspected candidates by exclusion reason. Inspection stops when the item limit is reached. Manual `recall` still searches the original terms.

On `UserPromptSubmit`, the hook searches the active store by default. The default is up to three complete references in `additionalContext`, limited to 1024 bytes and about 320 estimated tokens per prompt. Each project, tool and session has a rolling 24-hour budget of 2048 bytes by default. Every header counts against both byte limits. If damaged recall history prevents budget checks, automatic injection pauses. Manual `recall` remains available. Automatic hook upgrades stop on custom wrappers so you can review them before changing the command. The host sends these references to the selected model. Only enable this for stores appropriate for that model. Retrieval records no usage. `--tool claude-code` also supports automatic recall and retains `SessionEnd` collection. ZCode adds `PostToolUseFailure` and explicit corrections after observed work in the same session. These new signals keep tool names and normalized fingerprints without storing raw commands, errors or prompts. Stop alone lacks this coverage.

Replace the example ID with a locally merged or rolled-back proposal. `recurrence` compares seven days on each side of adoption by default, shortening both windows for elapsed time, rollback or replacement. It matches specific S1 or explicit S2 references in the same project, host and source. Each session counts once, and sessions in the earlier window do not count again after adoption. `observed` means a match recurred, `not-observed` means comparable sessions yielded no match, and `insufficient-data` indicates inadequate evidence. Reworded failures may escape exact matching. These counts cannot establish causality.

### Find guidance before work and compare observed sessions

```bash
nebis recall --limit 3 --json -- "order export pagination"
nebis outcomes --days 7 --tool opencode
```

`recall` matches active memory and skill descriptions using adjacent Chinese character pairs and English terms. Tags and skill names carry more weight. Choose 1–50 hits with `--limit`. Open relevant `file` paths only and check claims against the current code. Treat cases as history. The query stays local and records no usage. Run `nebis usage memory <id> --scope <project|user>` only after using a claim. Restrict lookup with `--scope project` or `--scope user`. Otherwise skill names resolve in project, configured team directory, user, builtin order. Single-project user memories from other repositories are excluded.

`reflect --compact --json` returns the snapshot size in `batch.records` and one copy of the S1/S2 rows in `records`. With no batch, `due` is false and `records` remains a count. Omit `--compact` to reopen the full snapshot. Both forms can open a batch and count an attempt. Use `status` for a read-only check.

Hosts can use `nebis reflect --compact --expect-batch ID [--expect-attempt N] --json` to read a specific open batch. `N` is the attempt count before the read. A missing batch or mismatch fails without opening a batch or counting an attempt. Probe support with `nebis reflect-submit --check --json`. If an older npm install lacks this command, upgrade the CLI the host runs.

`nebis reflect-submit --scope user|project --json` reads `{batchId, attempt, auto, drafts}` from stdin. Use `batch.id` and `batch.attempts` returned by the read for `batchId` and `attempt`. Success closes the batch, so omit `reflect --done`. Set `auto: false` for human review. Use `auto: true` only with user consent. It considers only eligible memory additions from this submission. Ordinary `reflect --done` still follows `AUTO_MERGE_MEMORY_ADD`.

`doctor` keeps all records in `queueByTool`. Only `native-hook` and `plugin` sources contribute to adapter `recorded`, `lastSeen` and `live`. Manual and unattributed rows cannot confirm activation. OpenCode 2.x tracks turn deltas in memory. The 1.x adapter retains its original totals.

`outcomes` compares the last N days with the preceding N days. Each window counts sessions by tool and project, including sessions spanning both windows. Rates count sessions with S1 and explicit S2 signals from hooks and plugins. Token totals include positive reports only, alongside coverage. Missing totals are unknown. Capture coverage, retention and task mix affect the comparison. It cannot establish time saved.

`nebis recall --preview -- "task words"` renders the automatic context without writing exposure, so a budget can be checked before enabling it. Automatic injection skips matches below `RECALL_MIN_SCORE`, claims the task already states, versions already injected or recorded as read in the same session over the previous 24 hours, and near-duplicate claims that differ only in punctuation. The header, the estimated-token figure and the byte cap all count what the host receives. None of these limits apply to a manual `recall`.

`nebis effects` reports, per knowledge version, how often a reference was injected, how many matched sessions actually opened the skill body, and how many of those sessions later contained S1 or explicit S2. Exposure is written to `stats/recalls/<day>.jsonl` with a hashed session, a hashed project, the versioned identifier and byte counts only — never prompts, claims or raw session IDs. `gc` prunes it with `USAGE_RETENTION_DAYS`. Exposure is not a read, and a later signal is an association rather than proof that the knowledge helped or hurt.

`nebis insights [--days 30] [--impact pairs.json]` gives a read-only summary of gaps, skill health, knowledge effects, trend windows and up to three recent recurrence checks. It returns ranked next actions with the evidence behind each, reports missing coverage instead of zeros, and never writes to the store. Attaching `--impact` adds a paired-cost summary when a private file is available.

`impact` also accepts optional `round`, `difficulty` (`standard` or `hard`) and `knowledgeIds` per pair. Repeating the same `taskId` with different `round` values turns one observation into a repeated measurement: the report keeps independent-task counts separate from pair counts, uses a median per task, and marks a task whose rounds disagree. Each `knowledgeIds` entry may pin a version with `@` plus 12 lowercase hex characters; exactly one identifier per round enables per-knowledge attribution, several are reported only as joint exposure, and an absent field is unknown rather than unexposed. Group savings exclude the batch overhead, which is still subtracted once in the global `netSaved`.

Use `nebis recall --preview --tool zcode --session <id> -- "order export"` to preview a specific session without recording another exposure. Omit the session to preview a fresh one. In `nebis effects --json`, `fixedBytes` sums all headers. `failedSessions` and `correctedSessions` follow exposure. `postReadSessions` counts sessions with observations after a matching version was read. `postReadFlaggedSessions` counts each such session with a failure or explicit correction once.

`nebis insights --impact pairs.json` summarizes quality, coverage and costs. Annotate pairs with `round`, `difficulty` or `knowledgeIds` to see `breakdown.overall.allRuns` in the impact report. It includes failed attempts on both sides. `tokens.netSaved` compares double passes and subtracts maintenance once. The raw difference in consumption cannot establish savings.

`analytics` counts merge events by time in `proposals.mergedInWindow`. `replay.window` excludes unscored baselines, execution errors and parse failures. Cumulative buckets and verdicts remain available. Ledger reports `not-carried` for missing window metrics.


A store is inert until it is exported. `nebis export --write` symlinks every store
skill into the skill directories of the detected tools, plus the universal
`.agents/skills`, and renders merged memory as a generated `nebis-memory` skill. It
is discovered like any hand-written skill.

Export is a dry run unless `--write` is given. An existing real directory is a
conflict, never overwritten. `nebis export --uninstall --write` removes only the
symlinks it owns. This is the step that makes a learned skill or memory available to
the next normal session, and it is explicit because it writes outside the store.

A read is recorded by `nebis usage`, and the DSH adapter records skill reads
itself. It recognises the two shapes that mean a skill was read — a `skill` tool
call that succeeded, and a user message whose `source.kind` is `skill-invocation`
— and at the end of the turn runs `nebis usage skill <names…> --session <id>
--any-scope` in the session's own working directory. `--any-scope` records each
name in whichever store holds it (the resolved scope first, then the other) and
reports the names that are in neither, because an adapter cannot re-run with a
different `--scope` the way a person can. The adapter also passes `--tool` and
`--source plugin`, because a read with no source cannot become adoption evidence:
Knowledge impact excludes it, and nothing else in the loop can put that record
back. A person typing the command by hand omits both and gets a plain read log.
`--source` takes `plugin` or `agent` here — `native-hook` is written by
`nebis hook`, so a manual call cannot pass itself off as a host observation, and
`native-hook` exits 2. The skill catalog is not a read, and a call that failed
loaded nothing.

## What it measures

`nebis analytics` reports what the loop actually produced over a
window — records per tool, how many carried a learnable signal, batches and how
many closed empty, proposals accepted against rejected (and how many needed
`--force`), replay verdicts and how many ran sandboxed, and where memory claims
sit in their lifecycle. Three sections answer the questions a total cannot:

- **skill effectiveness** — per skill, how many merges produced it, how often it
  was read *after* the merge, whether it was rolled back, and whether it went
  stale under the T+7 window. A skill nobody reads and nobody rolls back is the
  quiet cost the budget exists to bound.
- **agents** — per tool, records, how many of them were learnable, dropped turns,
  and the adapter's verification level, so "which agent's data can be trusted" is
  a number rather than an opinion.
- **trend** — the same counts per week, because "is this getting better" is a
  different question from "what is the total".

Two more sections answer the long-term question a single window cannot:

- **cohorts** — merged skill changes grouped by the month they were adopted, with
  how many were read *after* their merge (and the median days to that first read),
  how many are still the live body, how many were replaced, and how many were
  rolled back. A cohort that was read and is still live settled; one that was
  mostly replaced did not, and no total can show that.
- **decay** — days since each skill was last read, bucketed `≤30d` / `31–90d` /
  `>90d` / never. A rule nobody has opened in a quarter is either solved or dead,
  and either way it still costs context.

Both are bounded by what the usage log still holds and say so: a gap there reads
as "not retained", never as "nothing happened".

The JSON is a **collection format**, not just output: `nebis analytics --schema`
prints the schema, every node in it carries a merge rule (`sum`, `union`,
`ratio`, `derived`, `not-aggregated`, …), and a report says which store, machine
and kernel produced it. A collector reads several machines' reports and answers
what one store cannot — with the four traps named: never average a rate, never
add two machines' skill counts (`skills.names[]` is the set to union; the counts
beside it are per machine), recompute the decay buckets against one clock, and
never mix windows. The contract is
[references/analytics-format.md](packages/skill/skills/nebis/references/analytics-format.md).

`analytics --days` accepts decimal digits for a window of 1 to 3650 days. Invalid values exit with code 2.

With `--projects a,b` it also lists claims seen in two or more of those stores
and not yet in the user store: the candidates `nebis promote` would act on,
computed read-only. It reads only local files, so it is the local half of the
team analytics the audit asked for; the other half ships here too — `@nebis/ledger`
merges these documents from several machines into one offline, auditable account,
and `nebis-ledger render --from ./reports --out team.html` turns that account into the page a person can
carry. Aggregation stays outside the kernel on purpose: it reads files, opens no
socket, and a CI job can run it beside the stores.
Every count states its window, because the files are pruned.

## Promotion

`nebis promote --projects <rootA>,<rootB> --write` promotes an exact claim found
in at least two project stores into the user store. Dry run is the default; the
kernel counts distinct project roots with `shouldPromote()` and does not ask a
model. A claim already present in user scope is skipped.

A record filed in a project store is labelled with that project, not with wherever the payload says the turn ran. The two can disagree (a hook wired with a different working directory), and a queue file claiming `project: other` inside `repo`'s store contradicts itself. `cwd` still records the real location, and in the **user** store the payload's project is kept as provenance, because that store aggregates every repository.

Project roots are canonicalised before counting, so one store reached by two spellings (`/tmp/x` and `/private/tmp/x`, or a `..` path) is still one project — the "seen in two projects" rule cannot be satisfied by a single store.

A claim a human rolled back (or retired) stays that way: `promote` skips it and
reports `already-rolled_back-in-user-scope`. Without that, the next promote run
would resurrect exactly what `audit --rollback` had just removed. `--force`
re-promotes deliberately.

## Retention

`nebis gc` is dry run by default; `--write` removes queue files older than
`QUEUE_RETENTION_DAYS`, keeps the newest `VERSION_RETENTION` version files per
skill, prunes old replay runs, closed batches and reports, and rewrites
`usage.jsonl` to drop records older than `USAGE_RETENTION_DAYS`. Skills, memory
and the open `batch.json` are never deleted by gc. A version file is also kept
while a merged or pending proposal names it as `beforeHash`, or a ledger entry
names it as `before`: retention must not quietly turn a rollbackable merge into
an unrollbackable one. `afterHash` does not pin anything — it describes the body
that is live now, so no stored copy is needed — and since the ledger records an
`after` for every write, pinning those made `VERSION_RETENTION` a knob that
could never prune once a store had any history.

`ledger.jsonl` itself has no retention: it is the audit trail, and it is what
`gc` reads to find legacy rollback targets. It stays append-only.
The same applies to replay runs, with one limit: a run cited by a **pending or
merged** proposal is kept, because deleting it turns the evidence behind a live
change into a file nobody can read. Rejected and rolled-back proposals do not
pin — neither bucket is ever pruned, so pinning their runs would mean no run
ever aged out once a store had history.

`init` creates only the directories the kernel writes. `reports/` is not one of
them: nothing in the kernel produces a report, so the directory appears only
when a tool or a human puts something there — and `gc` prunes it by
`REPORT_RETENTION_DAYS` when it does.

That window covers **files directly inside `reports/`**. A report written as a
bundle in a subdirectory is not pruned, because `gc` removes files and does not
delete a tree a tool manages; `gc` names those directories rather than counting the
whole directory as managed (`1 directory in reports/ is not pruned`).

`stats/daily.jsonl` is the other exception, and it exists because of retention
rather than despite it. `gc` is the only code that knows what is about to be
deleted, so before removing a queue day, a replay run, a closed batch or a report it
appends what that file held: how many turns, how many were learnable, how many
batches produced something. Counts only, never identities — membership is what
retention was asked to remove, and keeping it here would undo the deletion under
another name. It is machine-local (machine-local `.gitignore` entry `stats/`), and
it is what makes a window older than the retention horizon describable at all: the
run that records it is the run that would otherwise have destroyed it. A row is
written after the file is gone, never before, so a crash between the two loses a
count (a report that says less than happened) instead of double-counting the same
day on the next run (a report that says more) — and the report names the difference
when it can detect it.

## The audit trail

`ledger.jsonl` is append-only and records every write that changes the store:
`skill:write` (with `reason`, e.g. `proposal:<id>`, `memory-export`,
`restore:<hash>`), `proposal:<bucket>`, `memory:amend` / `memory:retire` /
`memory:promote`, `batch:pruned`, and `hook:dropped`. A promotion used to be the
one write path that left nothing behind, so "when was this learned, and from
which repositories" was recoverable only from a file mtime; it now carries the
claim, the entry id and the contributing roots.

`status`'s `lastRecorded` and `doctor`'s per-adapter `lastSeen` are the same
quantity — the newest `ts` in the retained queue — computed for the whole store
and per adapter respectively.

## Observability of the loop itself

`doctor` answers "is anything wrong" for the store and the adapters; it also now
answers it for the loop. A `hook` that cannot take its turn — a held lock, a
read-only store, a wired command with a typo — skips silently on the host's
streams, which is right, but used to leave nothing in the store either: three
dropped turns and a wedged lock were indistinguishable from an idle repository.

Each skip is appended to `ledger.jsonl` as `hook:dropped` (one short line,
written without the lock, because the usual reason for the drop is that the lock
is unavailable), and `doctor` reports the last seven days:

    WARNING — 4 turn(s) were dropped in the last 7 days (not recorded):
      ingest-failed  3
      unknown-tool   1

`empty-payload` is excluded: a host that fires a hook with no event has not handed
the kernel a turn to lose.

`status` draws the distinction a counter cannot: `lastRecorded` plus a
`drops.current` flag that is true when the newest drop is later than the newest
recorded turn. A counter at zero looks the same whether nothing has happened or
everything is being dropped, so:

    DROPPED: the newest drop (…) is later than the newest recorded turn — the loop
             is losing turns now
    drops: 2 in the last 7 days, the newest (…) — recorded turns after that, so the
           loop recovered

The drop rows sit in `ledger.jsonl`, which has no retention: 20 000 of them is
2.6 MB and leaves `status` at 0.02 s and `doctor` at 0.05 s, so growth is bounded
by the same assumption as the rest of the ledger (an audit trail is worth its
bytes).

## Seeing the loop as one funnel

`analytics` answers "how much". `report` answers "where did it stop": it puts the
four stages in one place — captured, learnable, reflected, gated, consumed — because
they live in four file families (queue, batches, proposals, usage) that share
nothing but an id.

    capture      412 turns  ·  63 learnable (15.3%)  ·  2 dropped (lock-timeout 2)
    reflection     9 batches  ·  8 productive, 1 empty  ·  21 proposals filed
    gate          21 filed  ·  14 merged (66.7%)  ·  forced 1  ·  5 rejected  ·  2 rolled back
                  pending 2  ·  would pass now 1  ·  refused 1
    consumption    6 skills  ·  4 read (66.7%)  ·  2 never read  ·  memory 3 active

Three properties are load-bearing, and each one is a failure the command is written
against:

- **Every printed number is in `--json`.** The text is a rendering of the payload,
  never a second computation: two numbers that disagree are worse than one.
- **A pruned window is not an empty one.** Retention deletes queue days, replay runs
  and closed batches; `coverage` says which stage of the requested window is fully
  held, and the parts it is not are named as a lower bound instead of printed as
  zero.
- **A refusal is grouped by what kind of no it was.** `expected` (measured and did
  not clear the bar — normal filtering), `defect` (the evidence or the target does
  not line up — a process problem), and `policy` (a structural rule, which
  `--force` cannot carry). `below-noise-floor(delta=0.03, 2σ=0.08)` and a second run
  of the same refusal are one code, so the table can count them.

The payload also carries the two things a person in the middle of the loop needs:
`reflection.batch` is the batch that is open right now (how many records it holds,
how many times `nebis reflect` has been run on it, and how many proposals have come
out of it — the count `reflect --done` then records as `produced`), and
`gate.recent` is what the gate decided in the window, newest first, capped with the
rest counted.

Pending proposals are judged by the two predicates `proposal accept` itself uses
(`classify` and `passesGate`), so "would pass now" is the answer the command would
give — not an estimate. `report --json` is `nebis.report` v1 and is deliberately
**not** mergeable: its detail is per-identity, which is exactly what the team-level
aggregates exist to avoid.

`trace <ref>` follows one id end to end. A proposal: the sessions it cites (and
whether the queue still holds them, and whether they produced that signal), the
ledger lines, the memory row or skill body it became, and how often it was read. A
skill: which scope wins, the shadowed copies that are never loaded, every stored
version with the proposal that wrote it, and its reads. A session: the turns it
produced, the batches they opened, and the proposals that cite it. A link that
retention removed is printed as a gap naming the window that removed it —
a chain that silently stops reads as "no evidence", which is the opposite of what
the store says.

Both commands are read-only and take no lock: they are what a person opens while
another person is working.

The [DSH panel](packages/dsh/README.md) shows the report, including dropped turns, unreadable batches and forced merges by stage, memory status, pending verdicts, refusal reasons and recent decisions. Trace a proposal ID, skill or session. Select **Review** to check the claim, change, evidence, replay measurements, body and command before merging one proposal with `proposal accept`. The panel offers no `--force` or bulk approval. The host watches the store with `fs.watch`. While visible, the page normally polls for the revision and reflection status every 1.5 seconds. It refreshes the report on revision or language changes and periodically when watching is unavailable.

Shortcuts show today's summary, check DSH, search experience and preview exports. By default, click **Reflect now** to send compact observations to the configured DSH model in a separate context without tools. This consumes model quota. Successful submission closes the batch and leaves proposals for human review. Once you confirm fully automatic mode, the plugin takes over only unprocessed open batches. It never opens a batch below the threshold on its own. The defaults are three runs per day and a pause after two consecutive failures. You can adjust the limits, pause or switch back to manual review. No extra daemon is needed.

Proposals that miss the automatic checks stay pending. Only conflict-free creation or updates of DSH's `nebis-memory` can be exported automatically. Preview other skills, removals and conflicts manually. Activity history lets you undo only reversible memory additions. Give a reason and update DSH manually afterwards.

## Concurrency

Every read-modify-write path takes a per-store lock (`.nebis/.lock`), so a
concurrent writer never observes a half-applied change. What the lock does *not*
promise is ordering among operations that both succeed: `export --write` and
`proposal accept` interleaving means the generated `nebis-memory` is a snapshot
from whichever instant `export` held the lock. That snapshot can be older than
the store — re-running `export` converges it, and the skill's own description
carries the entry count it was built from, so the difference is visible rather
than implied.

Races that cannot both win produce a refusal, not a partial write: `gc` pruning a
version while `versions --restore` needs it makes the restore fail with
`no version <hash> for <name>` rather than write a truncated skill.

The lock's wait is a deadline rather than a timer (see the reliability notes): the
budget is checked before each wait, and `hook` passes a zero budget so it takes one
attempt and skips instead of waiting — 700 ms of waiting in a hook was 700 ms of the
host's turn, and an oversleeping `Atomics.wait` turned it into 47 seconds.

## What happens when a file is corrupt

Corruption is not one policy. What a torn file should do depends on what the file
is: history can be skipped and named, derived state can be rebuilt, the product
must be refused rather than half-written, and a config typo must not take the CLI
down.

| File | Torn line or invalid JSON |
|---|---|
| `queue/*.jsonl` | skipped and named; `record` still queues (`its rows are not counted here`) |
| `memory.jsonl` | reporting commands keep what parses and name the file; `export --write` **refuses** (`3`) rather than generate a skill with a hole |
| `ledger.jsonl` | append-only, so appends still work; `gc` **stops pruning** versions and runs, because the ledger is the fallback source of rollback targets |
| `counter.json` | `record` restarts at 0, heals the file and says so; `status`/`reflect` refuse, because reading it as zero would skip a reflection |
| `batch.json` | `record` treats it as "no batch open" and says so; the file heals the next time a batch opens |
| `usage.jsonl` | readable rows are used, the file is named, and `audit` reports nothing stale — "not used" is unproven |
| `proposals/{pending,merged,rejected,rolled_back}/*.json` | skipped and named in `proposal list`/`show`/`doctor`/`audit`; `gc` stops pruning |
| `replay/{tasks,runs}/*.json` | skipped and named; the readable ones still list and run |
| `stats/daily.jsonl` | the rows that parse are used and the file is named; `report` says the history before the retained window is unknown rather than counting it as zero |
| `config.json` | skipped, every threshold at its default, and reported by `status`, `doctor` and `record` |
| `SKILL.md` | not corrupt-able, but a body over 256 KiB or not valid UTF-8 is refused by `export` and reported by `doctor` |

An unresolved `git merge` is a different failure from a torn write: the file is not
short, it holds two versions and the marker between them. The kernel names it as
that — `a git merge conflict is left in this file (<<<<<<< at line N)` — instead of
reporting `Unexpected token '<'`, and `doctor` lists every conflicted file once
(`defects.mergeConflicts`) so the same merge is not counted again as "unreadable
memory" or "unusable skill". A conflicted skill is **not exported**: the body
decodes and its first frontmatter block can even parse, so the link used to be
created and the agent read both sides as rules. A fenced example of a conflict in a
skill body is legitimate and is not counted — only markers outside ``` fences are.

`doctor` also reports a project `.nebis/.gitignore` missing a machine-local entry
(`defects.ignoreDrift`) as a note, not a fault: a store created before a new entry
was added keeps its file, so the next `git add -A` can commit the counter or the
queue. `nebis init` adds what is missing.

The rule behind the split: a file may be skipped when losing it cannot make the
kernel claim something untrue. Skipping a queue row loses an observation;
skipping a config typo loses nothing but surprises. Treating a torn
`memory.jsonl` as empty, or a torn counter as zero, would let the kernel report a
state it cannot verify — which is why those two refuse instead.

## Reliability

These are behaviours the code enforces, not intentions. Each one names the failure it
prevents.

### Locks, writes and crashes

- `record`, `reflect`, `propose`, `promote --write`, `export --write`, `versions --restore` and `proposal accept/reject/rollback` take a per-store lock, so concurrent sessions cannot lose counter increments, exceed the pending ceiling, or apply the same proposal twice. `audit --rollback` reports a failed item and continues with the rest.
- JSON and `SKILL.md` writes are staged in a temp file and renamed; a crash leaves either the old or the new file, not a truncated one.
- A proposal id may live in exactly one bucket. An interrupted bucket move can leave a duplicate, so `propose` and `proposal accept` refuse an id that already settled — a replayed accept cannot apply the change twice.
- An unexpected failure prints one line with its cause and `set NEBIS_DEBUG=1 to see the stack trace`; it never dumps a trace by default. `NEBIS_DEBUG=1` restores it.
- If the store cannot be written (read-only, full disk), `proposal accept` exits 2 with the cause and says where it stopped. A skill body is put back first, so the retry after fixing the store is safe. A memory change is append-only and has no inverse: that line says the change was written and that a second attempt would apply it again. The same failure used to print a Node stack trace.

### What counts as evidence

- Evidence is bounded to what can be checked: `session` at most 128 characters (a record stores no more, so a longer id cannot name one), `step` from 0 to 100000, and at most 20 entries. Unbounded, the list was a way to look thorough without saying more.
- Evidence entries are unique by `session`+`step`+`signal`: one observation cannot be listed twice to look better supported. A repeat is rejected at `propose` with the index of the original.
- `confidence` is exactly `low`, `medium` or `high`. An unknown word used to rank as `undefined`, so `confidence: "very-high"` skipped the `MIN_CONFIDENCE` escalation; `classify` now also treats an unknown word as the floor, so a hand-written proposal cannot skip it either.
- `--force` overrides risk and the replay gate only. A skill whose body changed since the proposal, a memory claim that changed, and a target that touches the rules are still refused — the hash fence is what makes a human edit safe, so a flag must not be able to skip it.
- Counters (`tokens.in/out`, `files_written`) are non-negative safe integers or zero: a negative or 1e308 value is dropped rather than summed into a total that reads as nonsense.
- A proposal records `ts` when it is written (the schema always documented it; nothing set it), and `proposal show` prints `created`/`applied`. Two fields that only ever held nothing are gone: `replay.cases` (fixed at 1, implying a multi-case runner that does not exist) and the ledger's `scopeOfChange` (copied from a `changeScope` nothing set).
- A session id longer than 128 characters is shortened, not renamed: `slice(0, 128)` made two ids that share a prefix — what a namespaced id looks like — into one session, and evidence is tied to a session id. Truncation keeps the first 119 characters plus an 8-character digest of the whole value.
- `project` is derived from `cwd` by the kernel. A payload or proposal that names a different repository is ignored, so `memory.jsonl` cannot claim a claim came from somewhere it never ran.
- `hook` skips unknown tools, duplicate options and parse errors with exit code 0. Use `--json` to see `queued: false` and the reason. `record --tool` still rejects unknown tools with exit code 2.
- A transcript larger than 32 MiB is read from the tail only, and the record is filed as `unknown` rather than `success`: a clean tail says nothing about the head it never read.
- A correction is counted once by its text. Claude re-sends the prompt history in `api-request-blob` entries, so the same "不对，重做" appears several times in one transcript.
- A correction has to follow an agent action. The opening message of a session is the request, and "don't touch the shared DTO, only the current module" was being filed as the user correcting work that had not happened yet — a false S2 in the data every later reflection reads. The Claude and generic transcript readers, and both plugin summarisers, now require an assistant turn or a tool result before the message; the DSH plugin counts a turn after the session has already finished one, since its event slice starts at the turn boundary. A session whose first message is all the user ever said produces no S2, which is the conservative direction: a missed correction costs one observation, a fabricated one teaches the loop a rule nobody asked for.
- Stop alone may only see the final assistant reply and reports `unknown`. Additional ZCode task events supply failure and correction evidence.

### Corrupt and unreadable files

- `gc` says which directory it could not read, and which file it could not delete. Before, a blanket `catch { return [] }` made an unreadable directory, a missing one and an empty one identical: a run blocked by permissions reported `versions: 0` and looked exactly like a run with nothing to prune.
- A `config.json` that does not parse is skipped so a typo cannot take down the CLI, but not silently: every threshold falls back to its default and `status`/`doctor` name the file (`status.configErrors`, `doctor.defects.unparsableConfig`).
- A torn `replay/tasks/*.json` or `replay/runs/*.json` is skipped and named rather than breaking `replay`; the readable entries still list and still run.
- A torn `counter.json` heals on `record` and stays fatal for `status`/`reflect`. The counter is derived state — the queue is the record of what happened, and `bumpCounter` rewrites the file whole — so blocking the loop's front door on it was the wrong trade; `record` restarts at 0 and says so (`the reflection counter restarted at 0`). `status` and `reflect` keep refusing loudly, because reading a corrupt counter as zero there would silently skip a reflection.
- `memory.jsonl` with an unreadable row is a split decision: `status`/`audit`/`proposal list`/`doctor` keep working and report the file, but `export --write` **refuses** to generate `nebis-memory` from it. `doctor` reported it too late — it crashed on the file it exists to diagnose (`defects.unreadableMemory` now, with the budget computed from what parses), and `usage memory <id>` claimed the id did not exist when it could not read the file to check; it now refuses with `3` and says why. A generated skill that silently omits a claim is worse than no refresh at all — the agent would keep following a rule set with a hole in it.
- A torn `batch.json` does not fail an ingest: the record is already queued by then, and a failure would invite a retry that queues it twice. It is reported, treated as "no batch open", and healed the next time a batch opens (the file is rewritten whole).
- A torn `ledger.jsonl` stops `gc` from pruning versions and replay runs, because the ledger is the fallback source of rollback targets — an unreadable one means nothing can be proven safe to delete.
- A torn `usage.jsonl` does not disable `audit`, `usage` and `gc` together. The readable rows are used, the file is named, and `audit` stops calling anything stale — "not used" is unproven when the log cannot be read. `gc` skips usage retention rather than rewriting the log from the rows that happened to parse.
- A corrupt `counter.json` / `batch.json` is reported as an error. A corrupt **proposal file** is different: one torn file used to take down `proposal list`, `proposal show` and `doctor` entirely. It is now skipped and named (`unreadable` in JSON, a `WARNING` line in text), the readable proposals still list, and `gc` refuses to prune versions or replay runs while any proposal is unreadable — a broken merge record may be the only thing that knows which version a rollback needs. It is never silently treated as an empty store.

### Skills, versions and scopes

- A symlinked skill directory inside `.nebis/skills` is listed and exported like a real one, which is what `readSkill` already assumed.
- `versions` lists only 12-hex hashes, because those are the only ones `--restore` accepts; a stray `nothex.md` used to appear as a version that could never be restored.
- A skill inherited from a broader scope is addressed explicitly by `versions` too: it names the scope that holds the skill and the flag that would find it.
- A skill inherited from a broader scope is addressed explicitly: `amend` on a user-scope skill from a project tells you to re-run with `--scope user`, and an `add` that would shadow one is escalated as `shadows-<scope>-skill` instead of silently overriding it.

### Export and links

- `export --write` verifies each new link resolves and removes it if the skill vanished between planning and writing, so the race with an emptying memory cannot leave a link to nothing.
- `export --write` computes its relative links against the **real** parent directory, so a shared tool directory (`.agents/skills -> /shared`) gets a link that resolves. Before, the link was relative to the lexical path and pointed at nothing, while `planExport` then called its own link a conflict and `--uninstall` refused to remove it.
- `export --write` prunes a link whose store skill disappeared (emptying memory removes `nebis-memory`), and never touches a link that points outside the store.

### Adapters and wiring

- Hook entries are identified by command shape, including `--command 'node /abs/nebis.mjs record'`; re-applying is idempotent and uninstall removes it.
- Wiring writes the resolved absolute command path (quoted when it contains spaces), and `resolveOnPath` honors `PATHEXT` on Windows.
- `doctor` and `adapters --apply` look at the same paths: the opencode plugin file `adapters` installs (`.opencode/plugin/nebis.js`) is also what `doctor` inspects, so one cannot call it missing while the other wrote it. A produced record outranks a missing file in the verdict: evidence that the adapter ran beats an inference about configuration.
- `doctor` inspects plugin manifest files and directories; third-party `nebis-adapter.json` packages are listed beside the six built-ins. It also reports description-token and generated-memory-skill budgets, and how long an open reflection batch has waited — a batch never expires on its own.
- ZCode wiring uses the verified `hooks.events.Stop` shape and preserves an explicit `hooks.enabled:false`; uninstall removes the empty wrapper.
- `adapters --apply` installs the opencode plugin as a file (`.opencode/plugin/nebis.js` or `~/.config/opencode/plugin/nebis.js`) with the resolved kernel path baked in. Re-applying is idempotent, `--uninstall` removes only a file carrying the `nebis-plugin` marker, and a hand-written file at that path is left alone.
- Claude Code 2.1.332 was exercised with a real `claude -p` project `SessionEnd` hook: the hook recorded `tool=claude-code` with the real session id, then `adapters --uninstall` removed it. The fake-hook e2e remains in the smoke suite.
- Codex's own `codex app-server` `hooks/list` method is the cheapest way to confirm a wiring without spending a model turn: it returns the parsed event, handler type, timeout, source and trust state. It exposes no way to grant trust — that path is the interactive `/hooks` flow.
- `@nebis/opencode` was exercised against opencode 1.19.6 and re-measured on 2.5.0 (`{ id, setup }`, `event.subscribe`, `session.context`); the 1.x `server()` path is kept but is no longer re-measured. Real findings that changed the code: `Plugin` is async, `session.messages` takes `{ path: { id } }` and returns `{ data: [{ info, parts }] }`, and a non-zero bash exit is `status: "completed"` with `metadata.exit`, not `"error"`.

### What the views report

- `doctor` flags a pending proposal whose cited replay run no longer exists (`pendingMissingReplay`). Without it the only symptom is `replay-run-missing` at accept, which does not say the file was deleted.
- Neither `proposal list` nor `doctor` pretends the other scopes are empty: a pending backlog outside the current scope is counted in both, because a loop stuck in `user` looks identical to an idle loop from inside a project.
- `status` sums the token usage an adapter actually reported (`tokens.in` / `tokens.out`), and says the total is bounded: `tokens: 3000 in / 1500 out since 2026-12-02 — totals cover the retained queue window only; pruned records are not included`. `gc` prunes the queue by `QUEUE_RETENTION_DAYS`, so the sum dropped from 6000 to 3000 after a prune with nothing to say so — read as a lifetime total, that was a lie. The JSON carries `from`, `windowDays` and the same `note`, and the line exists in the text view at all (the field used to be JSON-only). opencode reports per-message usage, Codex transcripts carry a running total, and Claude's `cost-state` carries per-model totals; every other adapter records zeros, and a zero means "not reported", not "free".
- `status` counts active claims (`memory`) and history separately (`memoryRows`); a rolled-back row no longer looks like a claim you still have.
- `proposal list` says when several gate proposals are being read together: each one was judged on its own run, so three of them are not three independent findings. It is a sentence rather than a corrected threshold, because the sample sizes differ and a made-up family-wise number would be a fake precision; the gate itself is unchanged, and `--json` carries the same note in `notes`.
- `proposal show` names one card shape it can actually tell apart from a measurement: a card whose `baseline.cmd` and `candidate.cmd` are the same string measures nothing about the change. It says that and stops — whether a command *read* the artifact is not decidable from the card (`measuredCommands`), so no stronger claim is made.

## Known limitations

Nothing here is a promise of later work. Most items are decisions: an edge of the design,
and what the kernel does instead of crossing it.

### The gate and what may merge

- **Auto-merge is narrow and opt-in.** With `AUTO_MERGE_MEMORY_ADD: false` (the default), ordinary `reflect --done` adopts nothing; when it is `true`, `reflect --done` may adopt only a memory `add` with `confidence: high` that the cited evidence also earns (four observations with a mechanical signal, or three plus a second repository), low risk, no escalations and every cited session observed — recorded as a forced `auto-merge`, found by `audit`. A declaration the evidence does not support is skipped as `confidence-not-earned(<derived>)`. Skills, amends and retire never auto-merge. `nebis audit` reports stale merges but does not delete them.
- A default all-zero baseline sets `baselineUnscored` and blocks adoption. For older runs, the gate checks individual scores and exit pass counts. `artifact-stdin` admits a zero-pass baseline with valid receipts.
- A number printed by a failing command is not a measurement. `echo 99; exit 1` scored 99 on every run, so a candidate that never succeeded could clear the gate; a `number` run now records `runError: non-zero-exit(N)` (or `terminated-by-signal`), the run says `command-failed(...)`, and the gate refuses it by that name. A card whose metric genuinely survives a non-zero exit opts in with `score.allow_nonzero_exit: true`.
- Confidence has two halves, and they are not the same thing. The `confidence` word in a proposal is the author's own label, and the `MIN_CONFIDENCE` threshold reads it: a proposal that writes `high` clears the default bar, so the threshold routes review rather than proving anything. The number `audit` shows is derived from what the claim cites (observations capped at four, whether any was mechanical `S1` rather than a person's correction, and whether the claim was independently seen in two or more repositories) and never reads that word. Where nobody is watching — `AUTO_MERGE_MEMORY_ADD` — the derived word must be `high` as well, and a declaration above what the evidence supports is skipped as `confidence-not-earned(<derived>)`. An attended `accept` still takes the declared word, because a person is reading it.
- Evidence is checked against what the store actually saw. A proposal citing a session the queue has never observed is escalated (`evidence-not-observed(<session>)`), and one citing a signal that session never produced is escalated too (`evidence-signal-unobserved(s1:S2)`) — the same overclaim one level down — a claim resting on a session that does not exist is invented evidence, not strong evidence. When the queue is empty the kernel cannot vouch either way, and it now escalates that as `evidence-unverifiable(<sessions>)` rather than staying quiet: silence read as support, and it made a proposal's risk depend on unrelated data — the same evidence ranked `low` on an empty store and `high` as soon as one unrelated record existed. The code is deliberately not `evidence-not-observed`, which says the queue saw other traffic and not this session. Sessions from both scopes count, and rows with an unreadable timestamp still vouch for their session.
- Every proposal bucket records when it was decided: `appliedAt` (merged), `rejectedAt`, `rolledBackAt` — stamped by `moveProposal` itself, because seven call sites move a proposal to `rejected` and a field every caller must remember is a field the eighth will forget. `proposal show` prints whichever applies, so "when was this decided" no longer needs the ledger.
- `proposal accept` says when the skill it just wrote is shadowed in the current repository (`shadowWarning` / a `WARNING:` line). A shadowing copy can appear while a proposal waits, so the propose-time `shadows-<scope>-skill` escalation cannot cover it; without this, a user-scope skill could be accepted into a position this repository never reads.
- A claim or skill that keeps coming back after being rejected is a loop, not an insight. `propose` counts rejections of the same *subject* inside the audit window (`AUTO_MERGE_ROLLBACK_DAYS`) and escalates at three (`repeat-rejected(n)`), so the count is in `proposal list` before anyone re-reads the body. The subject is the skill name for a skill proposal and the claim text for a memory one: every memory proposal targets the literal `memory.jsonl`, so counting by target would let three unrelated claims escalate a fourth, brand-new one — and a memory `add` is the change that is meant to stay additive and low risk. A rejection whose time cannot be parsed is not counted: an old copy with no date cannot prove it is recent, and guessing would either hide a repeat or invent one.

### Replay

- A replay command that never ran is not scored. A command exceeding the 8 MiB capture limit is killed with `ENOBUFS` and leaves a partial stdout, which used to be parsed as a measurement — a truncated `yes 12345` scored 12345 with `sigma: 0`. Runs carry `runError` and the run records `command-did-not-run(...)`, saying which: `output exceeded the 8 MiB capture limit`, `timed out`, or `could not be executed`. A run that never executed is not also reported as unparsed.
- `replay`'s verdict follows the card, not one rule for everything. An `exit` card is judged on pass counts — 0/3 → 3/3 is `improved`, 3/3 → 2/3 is `regressed` — because a binary result has no variance to measure and the old "sigma 0 is a tie" rule made every exit card unable to pass the gate. A `number` card keeps a noise floor: its gain must clear `SIGMA_MULTIPLIER` standard errors (see below). The run records `passes`, `se`, `ci` and `candidateHash`, and `candidate - baseline` is still the reported `delta`.
- A replay run records the machine it happened on (`environment`: node, platform, arch, executor and a hash of `PATH`) and `environmentHash`. Two runs from different toolchains are then visible as such instead of being averaged together.
- A replay command runs in an allowlisted environment, not `process.env`. A task card could be written by anyone (and a candidate command composed by an agent), and inheriting the environment handed it every token, key and password the operator exports. The default set is the shell, a locale and the common toolchain variables (`JAVA_HOME`, `M2_HOME`, `GOROOT`, `CARGO_HOME`, …); a name that looks like a credential is dropped even if it would otherwise be allowed. A card widens it deliberately: `env_allow: ["NAME"]` copies one variable from the caller, `env: {"NAME": "value"}` sets one. The run records the names it passed and never the values, so the record can be committed.
- A replay card can run in a container instead of on the host. `executor: {type: "docker", image: "…"}` (or `REPLAY_EXECUTOR`/`REPLAY_IMAGE` in config for every card) runs both variants through `docker run`, mounting the project at the same absolute path, with networking disabled by default, as the caller's uid, and with the container's `HOME`/`TMPDIR` at `/tmp` — the host home is not mounted, so a build that cannot write its cache fails for a reason unrelated to the change. The environment still crosses as an allowlist, by *name* (`-e NAME`) so no value appears in the process table. A container that never starts is `docker-failed(125)` with docker's own last line of stderr, not a measurement of zero. `REPLAY_REQUIRE_ISOLATION: true` makes the store refuse a host-measured run (`replay-not-isolated`) at propose and at accept.
  Verified with a stand-in `docker` on `PATH` that records its argv and then runs the command: the argv contract, env passing, exit-code mapping and cwd are asserted on a machine with no image to run. **A real container was not executed here** — this machine has no local image and cannot reach a registry — so treat the container path as written and unit-tested, not as proven against a daemon.
- A `number` card's gain is measured against the standard error of the difference, not a pooled σ. `se = sqrt(σ_b²/n_b + σ_c²/n_c)` divides each variance by its own sample size, so ten runs and three runs of the same spread do not share a threshold — which is what the old `2σ` rule did. The run also records the interval `delta ± 2 SE`, and both variants now run **interleaved** (baseline, candidate, baseline, …) so a machine that gets busier between two blocks puts that drift on both sides instead of on one. Fewer than five runs also records `few-samples(n/5)`: three runs estimate a variance from two degrees of freedom — enough to decide, not enough to forget. A run written before `se` existed still passes the old pooled-σ check, so old evidence is not silently re-judged.
- A replay run pins the card that produced it. `taskHash` is a hash of the normalised card, recorded in the run; `propose` compares it with the card on disk now, and an edited card escalates (`replay-task-changed`) and is refused at accept. Editing a card is a legitimate thing to do — it just means the old numbers belong to commands that are no longer there. A card that was deleted is not a change: the run is its surviving record.
- A replay run is evidence about a body, not about "a candidate". `candidate.artifact` names the file holding the body the candidate command tests; the kernel hashes it before anything runs and records `candidateHash`. `propose` computes `sha256(patch.after)` and the gate refuses a mismatch (`replay-candidate-mismatch`) or a run that named no artifact (`replay-candidate-unbound`), both overridable by `--force` and both recorded. The task card still works without one — the run just cannot carry a skill proposal.
- `replay run` uses a shell that exists on the platform: `/bin/sh` on POSIX, `cmd.exe /d /s /c` on Windows. The path was hard-coded, so replay could not start a command on Windows at all. Task bodies written for a POSIX shell (pipes, `head -c`) still need adapting there.
- A replay command that never ran is diagnosed as that. A task card whose command does not exist exits `127` through the shell — the shell itself started, so it is not a spawn error — and the run reported ``score-unparsed: the last non-empty stdout line was not a number``, sending the reader to their parsing when the binary was what was missing. `replay run` now says `the shell could not find the command (exit 127)`, and `passesGate` refuses any run carrying a `command-did-not-run` warning (`replay-command-did-not-run`): a verdict computed over zeros is not a measurement, and `--force` over a half-executed run used to record `replay-tie` with nothing about the missing samples.
- A replay run records **which body it measured** (`targetHash`). Without it a run was evidence that a *target* improved, not that a *body* did: a run taken against one version could carry a proposal that rewrites the skill into something else, and the 2σ gate passed on a measurement of a different artifact. A mismatch now escalates `replay-stale`, a run too old to carry the hash escalates `replay-unverified`, and both need `--force` — which records the override. `null` is a real value: an `add` of a skill that does not exist yet legitimately measured no body.
- Repeating a run is a selection, not a measurement. `replay run` mints a new run every time and the gate reads only the one a proposal cites, so taking runs until one lands `improved` chose the result instead of measuring it — each attempt raises the chance that a null effect produces the one verdict the gate admits. Each run now records which attempt of the same measurement it is, and a proposal citing anything but the first is escalated (`run-selected(k/n)`) to a human. A measurement is identified by the card's **id**, the candidate body and the baseline body — not by the card's text, because adding a comment field changes the hash without changing what runs, and a count a one-field edit resets only ever catches accidents. Editing a card therefore keeps the count, and writing a *new* card starts a new measurement — but copying one does not help: a second card whose commands, score, sample size, executor and working directories match another card's is the same measurement under another name, and it escalates (`card-copy(<cards>)`). Two cards for one body are legitimate only when they measure *different* things, and that case is reported rather than escalated: `proposal list` marks a body measured by more than one card (`[measured-by-2-cards]`) and `proposal show` names them. Runs whose commands never ran are not counted (a re-run after a broken invocation is not a second attempt), and unreadable run files escalate (`run-history-unreadable(n)`) because unreadable history cannot prove this was the first try. `--force` still admits a selected run and records that a human did.
- A card may ask for a smallest gain worth adopting: `min_effect` (a number, `number` cards only) makes the gate refuse a gain under it (`below-min-effect`). Significance and usefulness are different questions, and only the card's author knows what is worth the context it will consume. Off unless declared.
- A replay run records `runs`, `runsRequested` and `runsOverridden`. `--runs` can lower the sample size a card asks for, which weakens the evidence; the run carries both numbers, the CLI warns at the time, and the gate refuses to pass on it (`run-weakened(3/8 runs, card asked for more)`) unless `--force` records a human override.

### Capture: hooks, records, sessions

- A record whose `ts` is implausibly in the future is stamped with the kernel's own time. The reflection window is `ts >= since`, so a record dated 2099 came back in every later batch and pushed real records out of them. Up to 60 seconds ahead is kept as ordinary clock skew.
- `hook` also stops waiting for a stdin that never arrives. A host that opens the pipe and then neither writes nor closes it used to hang `for await` indefinitely; the read now gives up after 1.5 seconds of silence (returning `empty-payload`), and a 2.5-second total budget bounds a host that keeps writing (the two ceilings are explained below).
- `hook` also skips rather than refuses an unusable scope: `--scope project` fired from the home directory (or a mistyped `--scope`) returns `{queued: false, reason}` with exit 0, because the `die()` that `record` uses would block the host's turn. `record` keeps refusing loudly.
- `N_TASKS` counts sessions, not records. A session-end hook writes one record per session, a turn hook writes one per turn, and opencode's `session.idle` can fire several times for one session, so "five records" meant five sessions on Claude and five turns on ZCode. The window's distinct session ids are the unit now: a second record for a session already counted is queued (the batch needs every row) and answered `same-session(<id>)` without moving the counter. A service that reports many turns under one session id will take longer to reach a batch, which is the correct direction — those are one conversation, not five tasks.
- A record says which layer observed it. `nebis hook` writes `native-hook` (the kernel parsed the payload or transcript), the DSH and opencode plugins pass `plugin` (an adapter summarised the session), and everything else defaults to `agent`. Evidence citing a session whose only observation of that signal is `agent`-asserted escalates to high risk (`evidence-agent-asserted`), so the model cannot satisfy the gate by asserting a failure at itself. `nebis record --source native-hook` is refused: the one label the kernel can stand behind is written only by the hook path. This is a label, not authentication — a caller that passes `--source plugin` is still believed — but it raises the cost of the self-grading path from zero to a deliberate claim. Records written before the field are `unknown` and trigger nothing.
- A correction says what it was, not only that it happened. `refs` has always been the field a reflection reads to name the thing that failed — the S1 half filled it and the S2 half did not, in both plugin adapters, so every plugin-fed S2 arrived as `refs: []`. Measured on a real store: 93 S2 signals, none with a reference, which is why a reflection over 90 records could only say "the user corrected the work twice" and had nothing it could turn into a proposal. Both plugins now record a bounded, single-line quote of the message (`hook.mjs` already recorded the transcript location it could point at), and `nebis reflect` prints the first two refs per signal so the reader does not have to open the record file.
- Every context block DSH injects arrives as a `user/message`; `source.kind` is what separates it from the person. Measured across the 682 session files in this machine's `~/.dsh/sessions`: 19 kinds, and only `user` (1246 messages) is prose a human typed — `goal` (305), `subagent-settled` (194), `tool-jobs` (286), `user-approval` (56), `skill-invocation` (33), `schedule` (15) and ten more are the host talking to the model. Read as feedback, "Round 1/256 … continue working" and "do not act on it — wrong instead" became S2 signals: of the ten `refs` entries the queue here holds for S2, nine quote injected text, and the tenth came from a record an agent wrote itself with `--source agent` rather than from the adapter. The adapter now requires `source.kind === 'user'` — an absent kind still counts, for captures older than the field — and the `<skill_content>` prefix check stays as the fallback for exactly those. Replayed through the three real sessions that produced the false signals: 182 injected messages, no S2, and the same summariser still counts every real correction.
- A correction is classified, not just counted. An `S2` signal carries `categories` — counts of `explicit` ("不对，重做", "that's not what I asked"), `instruction` ("改成…"), `preference` ("以后都用…") and `negation` ("no") — classified by whichever adapter read the message. A claim whose `S2` evidence is only weak escalates `evidence-correction-weak` and needs a human, because "the user said something" was what the keyword heuristic used to prove, and a standing preference is not the user rejecting the agent's work. Adapters that do not classify leave the field absent, which is not held against them. `analytics` reports the four kinds.
- A hook's stdin read has two ceilings, and the second one was missing. `idleMs` bounds silence; each arriving byte restarted it, so a host that trickles — or one that dribbles because it is wedged — held the hook open **indefinitely**: measured at 55 s with a byte every 900 ms, and the same shape removed from the lock path last round. The read now also has a total budget (`maxMs`, 2.5 s — under Codex's 3 s SessionEnd clamp, which also has to cover process startup and the store write) checked on every chunk, so a host that keeps writing cannot keep the turn. Both ceilings are proved by removing them: without the total budget a trickling host held the hook 62 s, without either a silent one held it 52 s. Stated honestly: these are timers, and a throttled process can oversleep one — what the budgets remove is the *logical* unboundedness, and the normal case costs nothing because the host closes stdin immediately.
- Without a session ID, a stable event or request ID can identify a retry. The key separates sources, hosts, directories, event types, tasks and turns. A tool failure identified by request also needs a tool call ID. Retries remain in the queue and count once in the current reflection window. Claude Code `SessionEnd` can use a single genuine request ID from a complete transcript. Matching text or local sequence numbers alone leave tasks independent.
- A missing final newline in a task log pauses boundary writes for that session and preserves the original bytes. `tasks` warns about the incomplete line and `doctor` records `task-boundary-incomplete`. Read-only reports retain the complete prefix and attribute events only by explicit links or between two known boundaries. Back up and inspect the final line before repairing it.
- `hook` never returns a non-zero exit, and that is now structural: the whole body runs inside a try/catch, so a payload shape nobody anticipated cannot reach `die()` either. Fuzzed with arrays, `null`, non-objects, a numeric `cwd`, a `cwd` containing NUL, a 4 KB path and invalid JSON — all exit 0 with either `queued: true` or a named `reason`. Claude Code treats exit 2 on a `Stop` hook as "block and continue the conversation", so a typo in a wired command, a malformed payload, a corrupt queue or a read-only store would have interrupted the user's turn — the opposite of what an inert kernel is for. Failures are silent by default and reported on stderr only with `NEBIS_DEBUG=1`; `--json` carries `{queued: false, reason}`.

### Locks, writes and concurrency

- Lock policy is by ownership, not just age: a dead owner's lock is broken immediately; a live owner's is only overruled after 30 seconds. Stealing by age alone let two writers run at once whenever a legitimate holder took longer than the wait window — and after the wait dropped to 2s that was easy to hit.
- `record` waits up to 2 seconds for the lock, `hook` up to 0.7. Every holder does a handful of file operations, so two seconds is generous; a host waiting on a hook cannot afford thirty, which turned a concurrent write into a stalled turn.
- The lock test's wall-clock bound is a guard, not a speed claim: the hook makes one attempt and skips (no wait at all), `record` waits up to 2 seconds, and the test allows the hook 2 seconds so a sleep returning to that path fails loudly without a loaded machine failing a check about logic.
- An atomic write retries the rename instead of deleting the destination first. Windows refuses to replace a file another process has open (antivirus, an editor), and the old fallback removed the destination and then renamed — if that second rename failed, the previous content was gone. It now retries the rename five times, keeps the old file until the new one lands, and removes its temp file when it gives up. The fix reached `writeTextAtomic` first and left `writeJsonAtomic` (counter, batch, proposals, replay runs) on the destructive path, while `writeJsonl` had no handling at all; one `renameIntoPlace` now backs all three, and a smoke check injects `EPERM` to prove both the retry and the refusal.
- A lock timeout is a **deadline**, not a timer. The retry backoff is `Atomics.wait`, and on a throttled process (macOS App Nap, a loaded machine) a 10 ms wait was measured returning after **47 seconds** — the loop checked its budget only after sleeping, so one oversleep blew a 700 ms budget by 4700×. The budget is now consulted before the wait and the wait is capped by what remains; an overslept wait reports `gave up after 47000ms (budget 700ms — the wait overslept…)` instead of claiming it waited 700 ms. The **hook path does not wait at all** (`timeoutMs: 0`, one attempt then skip): a hook runs inside the host's turn, so waiting on a timer can stall the very turn it is meant to be invisible to. A dropped turn is recorded (`hook:dropped`) and reported by `doctor`, which makes the trade visible.
- The cross-process invariants are pinned by a check: twelve concurrent `usage` appends leave twelve parseable rows, six concurrent `reflect` runs share one batch and count attempts 1–6, ten concurrent `propose` calls against a limit of three file exactly three and refuse the rest with `limit reached`, and concurrent accepts of different proposals leave one merged row per accept with distinct ids. Worth stating what that check does and does not prove: with the locks removed by hand it still passes, because a single short `appendFileSync` is atomic between processes. It pins the outcome the locks exist for, and would catch the realistic regression — a path switching from "append one line" to "read, add, write back", which two processes can lose rows in.

### What the output says

- `replay`'s task and run counts admit what they could not read (`replay tasks (1, 1 unreadable)`), and the hidden file is attributed to the section it belongs to — same rule as the proposal buckets.
- `proposal list` bucket counts admit what they could not read: `rejected (0, 1 unreadable)` instead of `rejected (0)` with a file sitting in that directory. `unreadable` entries carry their `bucket`, so the count is attributable rather than only explained by a flat warning at the bottom.
- A value flag given twice is refused (`--tool was given twice (agents, codex); pass it once`). `parseArgs` kept the last value in silence, so a script that passed two tools got one of them and no hint that the other was dropped — the same problem as `--tool` with `--all`, which was already refused.
- **A correction the host wrote is not a correction a person made.** DSH delivered every context block — a goal round, a settled subagent, a loaded skill — as a `user/message` until `444f08e`, so `Round 2/256 continue working` was recorded as the user objecting, under a `source: plugin` record the gate treats as evidence. The adapter no longer does that. The rows already in the queue are an audit trail, not a workspace, so they are not rewritten or deleted: `analytics` counts the ones whose `refs` pointer is host markup and reports them beside the real corrections (`11 host-injected, not counted above`), summed across machines like every other count.
- **A proposal filed to exercise the kernel is not a measurement of it.** `kind: "fixture"` marks one, and `analytics` and `report` count those apart and name the count (`4 fixture(s) not counted`) instead of folding them into the gate's totals. The mark is explicit rather than inferred: the store cannot tell a test claim from a real one, and sniffing short session ids would also catch the kernel's own smoke checks, which all cite `session: 's'`. It is not deleted — a fixture stays listable and keeps its history, it just stops being evidence about what the loop learned.
- `nebis analytics` states its window on every number, because the files it reads are pruned. It reports records per tool (with failures and corrections), batches closed and how many were empty, proposals accepted/rejected/rolled back with the accept rate and how many were forced, skills read against skills never read, replay verdicts plus how many ran in a container, and the memory lifecycle. An unreadable file is named and its rows are left out rather than counted as zero — the same rule `usage` and `audit` follow.
- A refusal is one `nebis:` line, whatever value it echoes. 91 `die` call sites interpolate a payload value, an argument or a file name, and a newline in one produced a second, independent-looking error (`nebis: … stored as "no` / `nebis: forged error line"`). Collapsed in the two writers that emit that prefix (`die`, and `dieBlock` for the one refusal that is multi-line on purpose — the help dump); `reportCrash` and the debug `hook skipped` line collapse theirs too. A check asserts that no other module writes the `nebis: ` prefix, so a new refusal path cannot bypass the rule by existing.
- A **file name** cannot forge a line either, which was the same class from the other direction. `.nebis/` paths reach text through `WARNING — …` blocks and plan lines: an unreadable proposal named `p-…\nWARNING — merged changes whose result no longer exists:\n  fake.json` added a heading to `doctor` and `proposal list`, a foreign version file added one to `versions`, and a dangling link added a plan row to `export`. Paths and error messages are now collapsed at render time in every text view (`doctor`, `proposal list`, `versions`, `gc`'s notes, `export`'s and `adapters`' plan lines), while the JSON keeps the real path — a script has to be able to open the file the error names.
- Free text cannot forge a line in a listing. `proposal list` is the human gate's index and `reflect`'s batch listing is what the reflecting agent reads, and both inline text an agent wrote — a claim, a signal name, a tool field, an evidence session id. A newline in any of them produced a second entry that read as kernel output:

      pending (1)
        p-…            low   memory/add  memory.jsonl  innocent claim
      merged (1)                                        <- injected by a claim
        p-20270101-999 low   memory/add  pwned.jsonl   fake

  Payload-derived fields (signal name, refs, tool) are collapsed at `normalize`; author-written text (claim, evidence session) and the escalation labels built from it are collapsed at render time by one `oneLine()` helper, which lives in a zero-dependency leaf (`text.mjs`) because `risk.mjs` and `validate.mjs` import nothing on purpose. The JSON views keep the original text — the fix is about what a line-oriented renderer may claim, not about rewriting what was stored.
- `scope` means two things and now says both. On a proposal it is the **kind** of change (`skill`/`memory`/`preset`); in `status`, `skills`, `export`, `gc` and `audit` it is the **store** (`project`/`user`). A script filtering proposals by `scope === 'user'` matched nothing, and this kernel's own code had that bug once. `propose`, `proposal list` and `proposal show` now also report `storeScope`, the rows keep their old meaning, and the schema documents the distinction.
- Three windows had two names. `windowDays` meant the **usage-log retention** in `usage` and the **audit window** (`AUTO_MERGE_ROLLBACK_DAYS`) in `audit`, so a script reading both got two different quantities under one key; `status`'s `tokens.windowDays` was a third, the queue retention. Both are `retentionDays` now (`usage.retentionDays`, `status.scopes[].tokens.retentionDays`), `audit` keeps `windowDays` for its own window plus `usageRetentionDays`, and the status note names the size (`totals cover the last 90d of the queue`) instead of only the idea.
- `doctor`'s "not on PATH" advice is in `--json` too (`kernel.pathAdvice`, `defects.kernelNotOnPath[].advice`). It was text-only, and the check that compares the two views could not see it: the suite inherited the caller's PATH, so `npm test` — which prepends `node_modules/.bin`, where the workspace `nebis` bin lives — had the kernel on PATH and never rendered the warning, while a direct `node test/smoke.mjs` rendered it and failed. The check now pins PATH (`/usr/bin:/bin`), so CI exercises the branch instead of skipping it, and the suite's result no longer depends on how it was started.
- `proposal list` shows *why* a pending proposal is high risk (`[evidence-not-observed(ghost)]`), not just `high`. Routine reasons (`replay-missing`) and serious ones looked identical in the list, so a reviewer had to open every file to tell them apart.
- `usage` says which window its counts cover: `counts cover the last 180d; older records are pruned by gc`, and an empty log reads `no usage recorded in the retained window (30d)` rather than "no usage recorded". `gc` prunes this log, so a bare "nothing recorded" in the one command whose job is reporting usage was the same pruned-evidence mistake as the audit rows.
- A rollback that fails says why. My own earlier change treated any proposal found in `merged/` as "already settled", so a rollback that could not find its stored version reported `already merged; nothing to roll back` and exited `4` — the caller was told there was nothing to do when the real reason was a missing version. `merged` is the normal state *before* a rollback, so it no longer counts as settled.
- `nebis --help` lists every command the dispatcher accepts, and every option `parseArgs` accepts (`--force`, `--reason`, `--rollback` and `--file` were all missing while messages kept telling people to use `--force`). `propose` — the command that files every proposal, i.e. the middle of the loop — was missing from the one place a person looks for it. A test now parses the dispatcher's cases and requires each in the help output.
- **`config` is a schema-legal action the kernel refuses at `propose`.** `add`/`amend`/`retire` are the three the memory branch of `accept` applies; `config` used to file cleanly and then die at accept with `unknown memory action: config`, holding a pending slot for ever and clearing with neither `--force` nor a retry. It is refused when the file is read now, with the same shape as the preset refusal, because it is the same mistake: a proposal that can never merge should not occupy the ceiling. The enum keeps the word so a file written for an older kernel gets that message instead of a shape error.
- The line between `2` and `3` is *where the bad value came from*: a malformed command-line value is a bad invocation (`2`), a malformed value inside a file is refused by a rule (`3`). `versions --restore zzzz` gave `3` while `--show zzzz` gave `2` for the same hash, and `usage skill ../../x` reached the crash path (`1`) while `usage memory ../../x` gave `2`. Format is now validated on the argument side, so the `3` catch only sees unusable content. `promote --projects /nope/a,/nope/b` also counted two nonexistent paths toward "at least two roots", skipped both and planned an empty promotion at exit 0; a named root with no `.nebis` is refused by name.
- A bogus `--scope` is exit `2` in every command, including the four that never resolve one (`doctor`, `skills`, `adapters`, `schedule` — they used to run as if it had been typed correctly). Validated once, after parsing; `hook` stays the exception for the same reason it never exits non-zero. `adapters --tool <unknown>` is exit `2` too: the listing used to ignore the flag and print all six rows while `adapters --apply --tool <unknown>` refused the same value.
- `proposal show/accept/reject/rollback` name the scope that holds the id (`no proposal p-… in project scope; it is pending in user — re-run with --scope user`). One lookup serves all four, so the hint cannot drift between them, and an id that truly exists nowhere still gets the plain message.
- `usage` names the scope that holds an item it cannot find (`no skill uonly in project scope; it is in user — re-run with --scope user`), matching what `versions` already did. A bare "no skill" sends the reader looking for a missing item instead of a missing flag.
- A filesystem failure the operator can act on is reported as one line naming the path — `permission denied on the store (or a tool directory) — check its mode (<path>)`; the wording covers both directions, because `skills` fails on a *read* and telling it the store "is not writable" named the wrong problem — instead of `EACCES: permission denied, mkdir '...'` plus "set NEBIS_DEBUG=1 to see the stack trace". A stack trace cannot explain a missing permission; `EACCES`/`EPERM`/`EROFS`/`ENOSPC`/`EISDIR`/`ENOTDIR`/`ENAMETOOLONG` get this treatment, everything else keeps the trace hint.
- A closed pipe is not a crash: `nebis proposal show | head` exits quietly instead of dying on EPIPE with a stack trace.
- `proposal show` previews a long `patch.after` (40 lines / 4000 characters) and says how to get the rest; `--json` always carries the whole body. A 200 KiB body printed to a terminal buries the review it is meant to support.

### The store, its files and retention

- `gc` names the `reports/` entries it will never prune. Its retention window covers files directly inside the directory, and `counts.reports` counting only files made a report bundle in a subdirectory look managed when nothing would ever touch it. The directories are listed (`unmanagedReports`), with the window's scope stated, and the note disappears when there are none.
- `VERSION_RETENTION` can actually prune. Every skill write appends a ledger row carrying the previous body's hash, and pinning **every** ledger `before` pinned every version ever written — so in any store that had been used, retention could never remove a file, exactly as pinning `after` once made it a dead knob. A `before` is now pinned only when something could still roll back to it: a `proposal:<id>` write whose proposal is still merged or pending, or a `restore:` write. Skill-write ledger rows also carry `event: "skill:write"`; they were the one event a reader could not identify.
- `memory.jsonl` is append-only by design and `gc` never prunes it: `rollbackMemoryProposal` restores `superseded` and `retired` rows from that same file, so deleting history would silently make rollback unable to undo an amend. `status` therefore shows the growth — `memory=1 +2 history` — instead of a live count that makes an append-only log look like a fixed-size set.
- A torn queue file no longer stops the loop. `readQueueSince` threw on any malformed terminated line, and `record`/`reflect` read the whole queue — so one bad line in an old day made `record` fail at the front door, and `status`/`doctor` with it. The file is skipped and named (`record` reports `… its rows are not counted here`), the same treatment `usage.jsonl` and `batch.json` already had.
- `gc --write` reports what it actually removed, not what it planned. A file that cannot be deleted (a read-only directory) used to leave the header saying `gc (files removed)` and the count saying `versions 1` while the file was still there — exit 0. It now prints `gc (0 of 1 removed, 1 failed)`, names the file, and exits 1, so a scheduled prune cannot fail silently.
- The user store (`~/.nebis`) is created mode `0700`: it aggregates memory from every repository on the machine, so it is not readable by other accounts. A project store keeps the usual mode because it is meant to be committed.
- What a *project* store asks git to ignore matches what is meant to be committed there: `config.json`, `memory.jsonl`, `skills/` and `replay/tasks/` are tracked; `ledger.jsonl`, `queue/`, `proposals/`, `versions/`, `usage.jsonl` and `.lock` are not. (This repository is the exception, and it ignores its own `.nebis/` whole: it is the kernel, and nobody's local records belong in its history — see `.gitignore`.) `ledger.jsonl` was being committed, which put an append-only log in every merge.

### Memory and promotion

- A memory claim has a lifecycle, and only the living part reaches the agent. Two optional dates — `validFrom`, `validUntil` (a day, and the last day it applies) — plus `tags` are stored with the row; `status` reports how many are `active`, `scheduled`, `expired`, `retired` and so on, `nebis-memory` renders only the active ones, and `doctor` names an expired claim as something to retire or amend. Before this a rule tied to a migration stayed in force forever, because the only state a claim had was `status`. `audit` treats an expired claim as stale immediately, and `audit --rollback` retires it.
- Promotion carries the lifecycle up. A claim seen in two repositories is promoted with the **latest** `validFrom` and the **earliest** `validUntil` of its sources, and only if it is still active — an expired rule seen in two projects is still expired, and a time-boxed rule must not become permanent everywhere at once.
- The origin tag on a user-scope memory claim uses `path.basename`, not a split on `/`, so a repository at `C:\repos\app` is tagged `[app]` rather than with its whole path.
- `promote` says why a claim was not promoted. A claim only one project holds was silently dropped, so a store holding claims printed `nothing to promote.` — the same words as a store holding none. It is a named skip now (`seen-in-1-project(s), needs 2`), beside the existing `already-rolled_back-in-user-scope`, and the promotion flow (two projects → user store → origin-tagged `nebis-memory`) is a check.
- `promote` refuses (`3`) when a project store it was given has unreadable rows, naming the file. "Seen in two projects" is a conclusion; deciding it from the one file that happens to parse would invent the second observation.
- Ids carry a random suffix, not just a timestamp. `appendMemory` minted `m-<base36 time>`, and `promote --write` appends several claims in a loop inside one lock — eight promoted claims all received the same id. Every command resolves an id to one claim and then acts on the whole set, so one amend would have superseded all eight. `amendMemory` had its own copy of the generator and kept the collision alive for amended claims, which one shared `newMemoryId()` now removes. Batch and run ids had the same time-only shape: a recycled batch id merges two batches in `doctor`'s pruned-verdict de-duplication, and a run id is resolved later by `replay show`.
- `nebis-memory` says what it leaves out. A claim longer than `MAX_CLAIM_CHARS` was cut mid-word with nothing to mark it — and the tail can hold the operative half of a rule (`ALWAYS run the build with … before committing`), so an agent read a truncated rule as complete; it now ends in `…` and the preamble explains the mark. Likewise the renderer keeps only the newest `MAX_MEMORY_ENTRIES`, so a file listing 100 of 120 said `100 merged entries` — the description now reads `100 of 120 merged entries` and the body states how many older entries are in the store but not in the file.
- `nebis-memory` tags could not tell two repositories of the same name apart: origins were deduplicated by `path.basename`, so a claim promoted from `/work/a/app` and `/home/b/app` rendered as `[cross-project: app]` — singular, for a claim seen in two, i.e. the opposite of what the tag exists to say. Origins are deduplicated by path now, and colliding names are shown as the last two path segments (`[cross-project: a/app, b/app]`). A root listed twice is one origin, not two.
- The generated `nebis-memory` description matches its scope: a project skill says "read before starting work in this repository", a user skill says it was captured from every repository and that each claim is tagged. The description is all the agent sees before deciding to open the file, so it cannot be the wrong one.
- A **user-scope** `nebis-memory` tags each claim with where it came from — `[repo]` for a per-project entry, `[cross-project: a, b]` for a promoted one, naming up to three origins (`+N` beyond that). A bare `[cross-project]` would say a rule generalises without saying from what, and the origins are already in `promotedFrom`. The user store aggregates every repository, so an untagged "this repo uses Maven 3.6.3" reads as true in the pnpm repo too. A project-scope skill needs no tag, because everything in it belongs to that project.
- `export` reports what did **not** reach `nebis-memory`: the renderer keeps the newest 100 claims and cuts each at 500 characters, so a store with 150 claims produces `100 of 150 entries; 50 older entries not rendered`. `doctor` adds `memoryDropped`.

### Skills, versions and export

- A directory link is recognised as a redirect even when the runtime reports it as a plain directory. `isSymbolicLink()` is not reliable for Windows junctions, and calling one a "foreign directory" made `export` refuse its own link and `--uninstall` leave it behind. A directory whose real path differs from its lexical path is treated as a redirect; a genuinely foreign directory is still respected, and still not removed.
- `export` uses a **junction** on Windows and a relative symlink elsewhere. A directory symlink on Windows needs Developer Mode or elevation, which would leave `export` unusable there; a junction needs neither but needs an absolute target, so the two branches differ in exactly that. A refused link creation now says what to do instead of surfacing `EPERM`.
- A team skill obeys its own `tier` too. The provider writes the frontmatter, so a team that publishes a `domain` rule does not put its description in every member's context on every turn: export lists it in `nebis-index` (with a portable `$NEBIS_TEAM_DIR/skills/<name>/SKILL.md` path, never a machine-specific one) instead of linking it.
- A skill decides whether it loads on demand. `tier: domain` (or `case`) in a skill body's frontmatter means it is **not** linked into the tool's skill directory — its description stays out of every turn's context — and is listed instead in a generated `nebis-index` skill with one line and the path to read. `core` is the default and the old behaviour, so nothing changes until a body opts in. `nebis skills` shows the tier, `export` plans it, and `--uninstall` still removes a link left over from before the tier changed. This is the L1/L2/L3 split the audit asked for, expressed in the format the skills already have rather than in a second manifest.
- `export`'s dead-link sweep compares real paths. It compared lexical ones, and on macOS `/tmp/x` and `/private/tmp/x` are one directory, so a link written with the other spelling was not recognised as ours and the sweep skipped exactly the kind of link it exists to remove.
- An export that loses the link race is not an error. `planExport`/`applyExport` run outside the store lock — they write into the tool's directory, which the store lock does not cover — so two exports can both see the link absent and both try to create it. The loser reported `target appeared during export`, an error for a link that is exactly the one it wanted; when the entry that appeared points at the same source it is `unchanged` (`another export created this link first`), and only a differently-pointing entry remains a conflict. Re-exporting a changed body leaves the link in place (same inode), so the agent never sees the skill vanish.
- `export` notes when the copy it links will not be loaded (`! shadowed by the project copy while inside this repository`) or when it wins (`! shadows the user-scope copy of the same name`) — linking a skill nothing reads is the same trap, seen from the write side.
- `nebis skills` says which copy of a shadowed name runs: `project demo (shadows user)` / `user demo (shadowed by project — this copy is not loaded)`. The same name can live in several scopes and only the most specific is loaded, so a plain list invited editing a file that never runs. `--json` carries the same facts as `notes`.
- One predicate decides what a skill directory is (`skillDirNames`, including the symlink-following rule); `listSkills` and `orphanSkillDirs` were two copies that could drift. Likewise `gc`'s two pinning rules read the live proposals through one `liveProposals(scope)` instead of each walking merged+pending.
- `export --uninstall` removes the links whose store skill is gone. The sweep for dangling links only ran when exporting, so uninstall — the command whose job is "remove what nebis put there" — reported `nothing to change` and left a link pointing at nothing. Only links resolving inside this store are touched, so a user's own symlink in the agent's skill directory survives.
- `doctor` and `export` now apply the same frontmatter rule on the **read** side: a `SKILL.md` with no frontmatter (or one naming another skill) is reported as `bad-frontmatter` and no link is created for it. `writeSkill` refuses to write such a body, but a hand-written or copied skill could still be in the store, and it used to pass both checks — so `export` linked a skill no host would load while `doctor` said nothing. One problem per skill is reported: size, then encoding, then frontmatter.
- `versions --restore` and `proposal rollback` refuse a body that is over 256 KiB, not valid UTF-8, or whose frontmatter is missing / names another skill — for the same reason `export` does: restoring it would put an unusable skill back in the agent's path. The frontmatter check lives in `writeSkill`, so it covers every writer; a restore of a version that predates the rule, or one copied in by hand, used to write a `demo/SKILL.md` whose frontmatter said `name: somethingelse`. These refuse with `3` (a rule), not `2` (a bad invocation) — the file is unusable, the command was fine. Each refusal names the **stored version** (`version aaaaaaaaaaaa of demo has no frontmatter block`) and offers the way out — `— inspect it with \`nebis versions demo --show aaaaaaaaaaaa\`` — because "demo body has no frontmatter" points the operator at the live skill when the problem is in `versions/demo/`.

`versions --show <hash>` is that way out: it prints a stored body without applying it and says whether `--restore` would refuse it. Read-only, so it bypasses no gate. The recovery loop for a version that predates the frontmatter rule is `--show` → fix the frontmatter by hand → `propose --file` → `accept`, i.e. the repaired body goes back through the same gate as any other change instead of being written directly. The check reads raw bytes first — a lossy UTF-8 decode would turn invalid input into U+FFFD and pass.
- Updates and removals atomically snapshot the original bytes. `versions --show`, `versions --restore` and proposal rollback check the first 12 hex digits of SHA-256 against the filename. Mismatches remain readable for inspection and cannot replace the live skill.
- One rule decides what counts as a stored version — `^[a-f0-9]{12}\.md$` — and `versions`, `versions --restore` and `gc` all use it. The same applies to `replay/runs/` (`r-*.json`) and `batches/` (`b-*.json`): `gc` used to prune *every* file in those directories, so a hand-written `notes.txt` or a copied `backup.json` was deleted for being in the wrong place. `gc` used to prune *any* `.md` in a `versions/<skill>` directory (so a hand-copied `notes.md` was deleted as history) while never touching `…​.txt`; `versions` hid everything that did not match, so the same directory looked emptier than it was. Foreign files are now listed (`foreign` in JSON, a `note` in text) and left alone.
- A directory under `skills/` with no `SKILL.md` is reported by `doctor` (`problem: "no-skill-md"`). `listSkills` filters it out — correctly, it is not a skill — which meant a hand-created directory or an interrupted write left no trace anywhere: `skills` was short by one and `doctor` said nothing.
- A skill already in the store that is over 256 KiB, or is not valid UTF-8, is reported by `doctor` (`defects.unusableSkills`) and refused by `export` — an existing link to one is removed rather than left in the agent's path. Same limit as a proposal body, so the rule holds for skills that predate it.
- A skill body must carry loadable frontmatter: `name` and `description`, with `name` matching the proposal's target. Without it the agent-side skill loader cannot see the file at all, so it would sit in the store, export cleanly and do nothing — and `--force` does not override it, because this is a format requirement rather than a risk judgement.
- A skill body is limited to 256 KiB (`patch.after` / `patch.before`). A skill is loaded into the agent's context and copied into `versions/` on every later write, so a 5 MB paste is refused rather than stored.

### Wiring, install and the platform

- `--command` is a verbatim override, so a bare path runs the kernel with no subcommand: it prints help and records nothing while the hook looks wired. The PATH-probe error now says what to pass (`"<path> hook --tool claude-code"`) instead of "an explicit path", and a dry run that gets an override with neither `hook` nor `record` in it carries a `note` in both views.
- `adapters --uninstall` reports the same provenance as wiring. `planUnwiring` dropped `verified`/`documented`, so `formatPlan` fell through to `(unverified schema)` — telling the operator that removing a Claude Code hook rested on an unverified schema when wiring the same adapter is verified. Both paths now carry the facts from the adapter's strategy.
- A hook command is quoted for the shell that will run it. The old test was `/\s"'"/`, so a path containing `$` or a backtick was left unquoted — `/opt/q$d/bin/nebis` became `/opt/q/bin/nebis`, and a backtick was executed as a command substitution. POSIX now single-quotes (with the `'\''` escape for an embedded quote); Windows uses `CommandLineToArgvW` double-quote rules. `MARK_RE` accepts both quote styles, without which nebis could not recognise the entries it had just written and `adapters --apply` was never idempotent for a quoted path.
- `setup --uninstall` keeps configuration backups. `adapters --uninstall` handles its own `.bak` files separately. The name was `<file>.nebis-<ms>.bak`, so two rewrites in the same millisecond (or two `applyPlan` calls given one `now`) asked for the same path and the second silently replaced the first — a safety net that can be overwritten is not one; the name now carries a random suffix and the file is created `wx`, and a write that cannot save a backup is refused rather than applied. `--uninstall` removes the backups holding nebis-era snapshots and keeps the one that is the file before the first write. What it does *not* do is restore that file byte for byte when the config had no `hooks` key at all — the empty `hooks: {}` stays, because recovering the exact original would mean restoring the oldest backup, which would also discard anything the user changed after wiring; a `hooks` object the user did have comes back unchanged.
- `adapters --apply --command <cmd>` now **repoints** an entry this kernel already wired. All four JSON strategies short-circuited on "an entry of ours is already here", so a second run with a different command reported `unchanged` and dropped the new one — while the Codex reminder tells you to re-trust *after* a `--command` change, which you could not perform. Only an explicit override repoints: without one, a command a human edited by hand is never rewritten, and the entry's sibling fields (`timeout`, `enabled`, a hand-added key) survive.
- `adapters --apply --command <cmd>` warns when the program it names does not exist. The default command is verified — unresolvable, the wiring refuses — but an override is taken verbatim and was never checked, so `` --command "/nope/nebis hook …" `` was written without a word, and so was the easy mistake of passing a path with spaces unquoted: the shell runs `/nope` and stops, every turn, silently. The note names the program and repeats the quoting rule. Two problems at once are both reported (`note` is one field and the second used to overwrite the first), and a bare program (`npx`, `env`, a shell builtin) is deliberately not flagged, since it can be valid without being on disk.
- The `npx` install path could not finish. A hook runs `nebis hook …` on its own, outside the shell that started it, and `npx` puts the binary on PATH only for the process it launches — so `npx @nebis/nebis adapters --apply --write` refused with `` `nebis` is not on PATH `` and nothing was written. The Install section now says this and gives both ways forward (`npm i -g @nebis/cli`, or `--command "npx -y @nebis/cli hook --tool …"`), with the reason the refusal is deliberate: a hook that cannot start is worse than no hook, because every surface downstream then reports an idle repository.
- `adapters --uninstall` says how many entries it removes (`- 2 nebis entries removed`, `removed` in JSON). Unwiring rewrites a config rather than adding a command, so the plan line had no command to print and showed `+ undefined` — the operator's only description of the change was the word "undefined". A hand-edited entry that still runs `nebis hook` counts as one of ours and is removed; one whose command no longer matches is reported as `no nebis hook entry found … (if the command was edited by hand, remove that entry yourself)`.
- `adapters --uninstall` that removes nothing says why (`no nebis hook entry found in settings.json — nothing to remove`), instead of a bare `unchanged`. The usual cause is a command edited by hand: it no longer carries the mark nebis looks for, so nothing is recognised and nothing is removed — and it will not touch an entry that is not its own.
- `doctor` finds a DSH adapter installed where DSH actually puts it. `$DSH_PROFILE_DIR/node_modules` is now one of the package roots it scans; before, the row said `plugin-not-installed` and the availability count said `4/6` while the running profile was executing `@nebis/dsh` — the same "the file is elsewhere, so it must be missing" mistake the opencode plugin path had.

### Doctor, status and audit

- `reflect --done` records whether the batch produced anything (`produced`), and `doctor` reports batches that closed with zero (`defects.emptyBatches`) and separates the two situations that matter: a **trailing** run of empty batches (`defects.emptyStreak`) is a running loop producing nothing and is a `WARNING`; empties followed by a productive batch are a `note`, because the loop recovered. `gc` writes the verdict into the ledger (`batch:pruned`) before deleting a batch file — once per batch, and `doctor` collapses by id, so a deletion that keeps failing cannot multiply the count, so retention does not erase the evidence that a loop has been idle — otherwise the first `gc` after a quiet quarter would report a clean bill of health. A batch closed without a proposal is the quiet failure of the whole loop — the observations were read and nothing came out — and nothing used to notice, because a closed batch looks the same either way.
- `doctor` checks that git would *actually* ignore machine-local state, not that the rules are written down: a later negation rule (`!queue/`), a repository-level `.gitignore`, or a file force-added before the rule existed all leave the counter and the append-only queue committable, which is exactly how two people's stores start fighting on every merge. `git check-ignore` decides, the paths are named, and a store outside a git work tree is silent.
- `status` and the scheduled `nebis reflect` agree about what is due. They answer by different rules on purpose — `record` opens a batch when the counter reaches `N_TASKS`, while the daily `nebis reflect` opens one whenever the window holds a learnable record, so a quiet day still reflects — but `status` reported only the first and said `reflection: none due` for a store where the scheduled command would open a batch on its next run. It now says `none due yet — 1 learnable record(s) in the window, so the next scheduled \`nebis reflect\` will open a batch` (`reflectWouldOpen`, `learnableInWindow` in JSON), and a window with nothing learnable keeps the plain `none due`.
- `doctor` reports a pending proposal that can no longer apply (`defects.blockedPending`): its skill `add` target now exists, so `accept` will refuse it as add-over-existing. Two agents reflecting on overlapping evidence file these routinely — the first is accepted, the second is stranded — and the reviewer only found out by trying. Running the whole first-use flow end to end in a fresh `HOME` is what surfaced it: init → wire → record → reflect → replay → propose → accept → export → usage → audit → gc all pass, and the duplicate-target pair was the one thing left in an unusable state.
- `doctor` opens with a verdict — `problems: 5 — unusable skill 2, unparsable config 1, unreadable proposal 1, kernel not on PATH 1`, or `problems: none`. A known adapter whose package is not installed on this machine is **availability, not a fault**, so it gets its own line (`adapters: 4/6 available (deepseek-harness, opencode not installed)`) and stays out of the count: counting it made every fresh install read `problems: 2`, a constant offset that teaches the reader to ignore the number that exists to be noticed. A group whose entries carry their own `count` is summed rather than counted: `pendingInOtherScopes` is one entry per scope, so three proposals waiting in the user store read as 3, not as "1". The warnings sit below two tables and a page of adapter notes, so answering "is anything wrong?" needed a scroll. The same counts are in `--json` as `problems`, built from one object, so the two views cannot drift.
- `doctor` does not call an adapter "never triggered" on pruned evidence. `recorded` counts queue records, and `gc` prunes the queue by `QUEUE_RETENTION_DAYS`, so an adapter that fired months ago looked identical to one that never fired — and the `problems` total counted it. The row now carries a note (`no records in the retained queue window (30d); it may have fired before the window`), the warning reads "configured, but the queue holds no record of it firing", and the summary group is `adapter with no records in the window`.
- `audit` does not mistake pruned evidence for no evidence. `gc` drops usage records by `USAGE_RETENTION_DAYS`, and a row whose `appliedAt` is older than that horizon can no longer prove it was read — it was then reported `used=false` and `STALE`, and `--rollback` would retire a rule somebody had actually read. Such rows are marked `usageTruncated` and never called stale, the same restraint an unreadable usage log already got, applied per row.
- **Memory audit follows the exported version.** `audit` sets `usedViaMemorySkill` only for claims in the version of `nebis-memory` read after the merge. A direct `usage memory <id>` or `usage proposal <id>` sets `used`. When an old read lacks a verifiable list of claims, `usageUnknown` prevents automatic retirement for lack of reads.
- `audit` covers memory claims that no merged proposal accounts for — promoted claims and entries written into the store directly. `usage memory <id>` was recorded for them and nothing read it, so a rule that reached every agent on the machine was exempt from the audit that exists to prune unread rules. `--rollback` retires such a claim (`retireMemory`, keeping its hash fence) instead of rolling back a proposal that does not exist, and the text view shows the claim beside its id because the id alone means nothing to a reviewer.
- `doctor` counts a kernel that is not on PATH (`defects.kernelNotOnPath`) in its verdict. `nebis` missing from PATH means every wired hook fails silently — the loop records nothing, ever — yet the verdict counted only missing plugins, so a setup where nothing could work read as `problems: 2` about tools that were simply not installed. The header already said it; the verdict line, which is what people read, did not.
- `audit` applies the same three states to **memory** merges. A claim superseded by a later amend was reported `STALE` and `--rollback` errored with `no merged memory entry carries this proposal id` — a rollback of the very change that replaced it, and the amend was exactly what the T+7 audit asks for. `liveState` is `replaced` for a superseded/retired claim and `missing` when the row is gone; `used` is `null` and `stale` false in both.
- `doctor` reports a merged change whose result no longer exists (`defects.vanishedMerges`) — a skill whose body is gone, or a memory claim whose row is gone; a memory claim has no version history, so it cannot be recovered the way a skill body can: the store records a live change to a skill that is not there. The advice is written around what is actually recoverable — the merged body was never kept (`writeSkill` versions the body it *replaces*), so the pre-merge body is what `versions --restore` brings back. `proposal rollback` refuses with the exact command when that body is stored, and says `its pre-merge body is not stored` when it was an `add` with nothing before it.
- `audit` reports a merged skill change whose body was later replaced as `superseded` (text: `SUPERSEDED(the merged body was replaced; use=unknown)`), (`liveState`: `replaced` or `missing`) with `used: null` instead of a boolean. A read of the replacement says nothing about the merge, so "used: true" was an unfounded claim about a different artifact — and `stale` would have retired a change there is nothing left to roll back from. `audit --rollback` skips those rows; an explicit `proposal rollback` already refuses with `skill changed since merge`.
- `doctor` reports a merged skill change that can no longer be rolled back (`defects.unrollbackable`): its stored `beforeHash` body is missing, or is there but `--restore` refuses it. "Every merged change can be undone" is what `proposal rollback` and `audit --rollback` promise, and both ways of breaking it were silent — the merge looked normal until someone tried to undo it. The warning names the version and the repair path. `proposal accept` says it too, at the moment the merge is made (`rollbackWarning` in JSON, a `WARNING:` line in text) — `doctor` finds it afterwards, but an operator should hear it while the change is in front of them, and `audit --rollback` reports the same thing on the row it could not undo.
- `doctor` reports memory rows sharing an id (`defects.duplicateMemoryIds`). Ids need an outside cause to clash — a bad merge, a hand edit, a copied store — and the consequence is silent: `amend` resolves the id to one claim and supersedes **every** row carrying it, so amending one duplicate destroys the other without ever naming it. Reported rather than resolved, because the kernel cannot know which row is the real one. Two rows that merely share a claim are not duplicates; only merged rows with the same id are.
- `status` shows the user store's composition — `memory=3 (2 projects, 1 cross-project)`; the project count is every repository the store references, including the origins a promoted claim lists in `promotedFrom`, and origins whose directory no longer exists are counted separately (`2 origin path(s) gone`, `memoryOriginsMissing`). A repository can be deleted or unmounted after a claim is promoted, and a count that includes it says the store spans more than it can still verify — because a claim count means something different there than in a project store. `status --json` carries `memoryProjects` and `memoryCrossProject`. A project store gets no breakdown: all of its claims are that project's.
- `doctor` also says when `BUDGET_RATIO` cannot fire. The same caps bound the skill at 100 x 500 characters, which is 6.25% of a 200k context, so the default is 5% — below the ceiling, and therefore reachable. A context large enough to push that ceiling under a configured budget is reported as `unreachable: the renderer caps at X%` rather than as a passing check, and the warning is the point: a threshold that cannot fire is worse than none.
- A merged proposal with no readable `appliedAt` is reported as `age=unknown` and counted in the audit summary as `undated`. It is not treated as stale (rolling back on a guess is worse than asking), but it is never silently exempt either. A numeric `appliedAt` used to be coerced by `Date.parse` into a year ~1000 away and reported as an age of -3.7 million days.
- `nebis audit` lists every forced merge with the rule it overrode, whether or not it is stale: the T+7 window is for unused items, but a forced merge is worth revisiting at any age.
- A `usage` record only counts if it happened after `appliedAt`. Reading the previous body and then replacing it used to satisfy `used`, so a change nobody had read since it landed was reported as in use.

### Config and limits by design

- `DAILY_BATCH` / `WEEKLY_REPLAY` are validated: `schedule` prints them verbatim for a crontab or launchd plist, where `25:99` is a broken entry rather than a typo to absorb. An unusable value falls back to `22:00` / `SUN 21:00` and is reported by `status` and `doctor`.
- A config value that parses but cannot mean anything (`N_TASKS: 0`, `MIN_CONFIDENCE: "HIGH"`, `BUDGET_RATIO: 5`, `VERSION_RETENTION: -1`) falls back to the builtin default **and is reported**: `status.configWarnings`, `doctor.defects.invalidConfigValues`, and a line naming the file, key and value. Previously `status.config` showed the unusable number while every consumer quietly used the default.
- `MAX_SKILLS` budgets visible descriptions and the index. After changing `core` to `domain` or `case`, preview `remove` and apply `export --write` to clear the old managed link.
- The description budget actually measures. `skillDescriptionUsage` treated `readSkill`'s `{name, file, text, hash}` as a string, so every description counted as zero and `SKILL_DESC_BUDGET_PCT` could never fire — a gate that read as measured while measuring nothing.
- **Usage is explicit and T+7 rollback is a command, not a daemon.** Agents must run `nebis usage` after reading a skill/memory — the DSH adapter does it for the skill reads it observes (see Consumption) — and `nebis audit` reports merged items past `AUTO_MERGE_ROLLBACK_DAYS` without usage, which `nebis audit --rollback` rolls back explicitly.
- **No built-in scheduler.** `nebis schedule` prints the configured plan and can emit a cron block or a launchd plist to stdout, but never writes or installs it; a cron, launchd, or the agent must run them, and there is no daemon.
- **Semantic-rule detection is a denylist plus one structural rule.** Obvious "ignore the gate" text is escalated to high, but a paraphrase is not detected; a human must read the skill body. A skill body that carries a second control layer — an instruction to its own reviewer, a pre-approval claim, or a quoted policy that pre-approves it — is refused outright with `second-control-layer(...)`, and `--force` does not override that (see B4).

### Development, tests and docs

- When a smoke check fails, the run repeats the failures with their names and the first harness stack frame, and writes `smoke-failures.json` (gitignored). Chasing an intermittent failure from a one-line summary is guesswork: it happened once here, and the only record was `202 passed, 1 failed` with the failing test's name already scrolled past.
- A smoke test asserts the invariant behind two rounds of bugs: for ten commands, every `WARNING`/`note`/`skipped`/`!` message the text view prints must have its significant words somewhere in the `--json` output. It found three further cases on introduction — `doctor` composing `project/binary not valid UTF-8` while the JSON held only `{problem: "not-utf8"}`, `usage` saying "counts may be incomplete" with no such field, and `promote` adding `(use --force to promote again)` to the text only. All three now carry the sentence in the payload and compose the text from it. Verified by removing `note` from the export projection — the guard fails with `"shadowed by the project copy…" is in the text but not in --json`, so a third case would be caught rather than patched.
- Three end-to-end flows are checks now, not a manual ritual: the documented first use (init → wire → record → reflect → replay → propose → accept → export → usage → audit → gc, with a real `nebis` on PATH so the written hook command has to resolve), a user-scope run with no project store at all, and a second-use store where an amend, a rollback and a further amend have to leave it consistent. The first-use check asserts the wiring did not need a `--command` shim, that nothing was flagged afterwards, and that ten steps actually ran; removing the replay id from its proposal makes it fail with `a run-backed add classified high`.
- `packages/cli/README.md` fell behind: its command table had no `versions --show`, and it did not describe `--force` at all. Both are there now, and `--force`'s limits are stated as the code enforces them — no hash fence, no `rule-tampering` (matched on the target path, so a skill that *documents* `config.json` is not editing it), no structural refusal — each of which is checked.
- `SKILL.md` said "Only low-risk items with a kernel-written replay run that clears 2σ can be accepted without `--force`", which is wrong for a memory `add`: memory is additive and reversible, so a low-risk memory add needs no replay run at all. The paragraph now splits by kind of change, and both statements are checks: a memory add classifies low and accepts without `--force`; a skill change without a run is blocked. A guard also derives the command and flag lists from the parser and fails if `SKILL.md` or `README.md` names one that does not exist.
- `references/risk-rules.md` named labels the kernel emits and a rule it never had. `evidence-not-observed(…)` and `evidence-signal-unobserved(…)` — both printed in `proposal list` brackets — were undocumented, while "the target skill was used in the last three sessions (touching a hot skill)" described an escalation `classify` does not perform: nothing reads recent usage when classifying. The gate's refusal labels (`below-noise-floor`, `run-weakened`, …) are named too. A check now extracts every label from `risk.mjs` and requires it in the doc, and rejects the two phrases that were wrong — the first version of that check missed the template-literal forms and passed while a name was deleted.
- The smoke suite sandboxes `HOME` for every child. `run` inherits `process.env`, so a check that performed a **user-scope write** without passing its own `env` reached the developer's real `~/.claude/settings.json` — which happened during this project and had to be restored from the tool's own `.bak`. The default now points inside the sandbox, with a check asserting it stays there and that a no-`env` hook write lands in it.

### Verified on a real host, or not

- **`@nebis/opencode` is verified on opencode 2.5.0 (the 1.x path on 1.19.6), and `@nebis/dsh` on DeepSeek Harness 0.2.2-rc.5.** A real `opencode run` session recorded `tool=opencode` with S1 from `metadata.exit` and S2 from a correction. A real DSH turn recorded `tool=deepseek-harness` through the plugin; the event shapes were then corrected against the installed app (see "Verifying on a real host") — the adapter no longer reads `agent/turn-stopping`, whose payload carries neither session nor events.
- **Codex parses the hook, refuses to run it until trusted, and its transcript is now understood.** Codex 0.172.0 reads the written `~/.codex/hooks.json` and reports `eventName: sessionEnd`, `handlerType: command`, `timeoutSec: 3`, `enabled: true` with no warnings or errors, plus `trustStatus: untrusted`. Under a real, logged-in `codex exec` a marker hook wrote nothing, so an untrusted non-managed hook does not run at all — the wiring prints a reminder to open `/hooks`, and trust is bound to the command hash, so a `--command` change needs re-trusting. Codex clamps `SessionEnd` to 3 seconds, which is why the wiring asks for 3. Codex transcripts put user text in `payload.content` behind `input_text` blocks and report a failing command as `exit_code` inside a tool-output string, so the translator now reads that shape: a real rollout yields S1, S2 and the session's token total. Cursor's flat `hooks.sessionEnd[{command}]` with `version: 1` is still docs-only. Both are flagged `(schema documented, not run here)`.
- **ZCode workspace hooks require review.** `nebis adapters --apply --scope project --tool zcode` writes `.zcode/config.json`, but ZCode only runs it after the workspace hook is trusted in Settings. User-scope `~/.zcode/cli/config.json` needs no review.
- **Windows is unverified.** The Windows branches — shell choice (`cmd.exe`), junctions instead of symlinks, the rename retry, `CommandLineToArgvW` quoting, redirect detection — are written but have never been executed: the development machine is macOS. Treat Windows as unsupported until `npm test` passes there; the exact steps are in [Windows: written, never executed](#windows-written-never-executed).

## Verifying on a real host

Some of this kernel's behaviour cannot be proven from a test suite, because it
depends on another program's runtime. Those are listed here with the exact steps,
so the next person does not have to rediscover what was and was not checked.

### Codex: the hook has to be trusted once

Codex parses the hook we write but refuses to run an untrusted non-managed command,
and trust is bound to the command's hash — so a `--command` change needs re-trusting.
On a machine with Codex installed:

```bash
nebis adapters --apply --write --tool codex    # prints a reminder to open /hooks
codex                                          # then: /hooks -> trust the SessionEnd entry
codex exec 'say hello'                         # a real turn, so the hook can fire
nebis status --json | grep reflectionDue       # a record arrived if the counter moved
```

Trust cannot be granted from a command line; it is a GUI action in Codex.

On the development machine the user-scope entry was written with an absolute
`--command` (`~/.codex/hooks.json`, timeout 3). It is still untrusted, so the last
step — a real `codex exec` turn recording through it — has not happened yet; the
file is the evidence that wiring is in place, not that the hook fires.

### Windows: written, never executed

The shell (`cmd.exe /d /s /c` instead of `/bin/sh`), directory links (`junction`
instead of a symlink, which needs elevation), atomic writes (`rename` retried), hook
command quoting (`CommandLineToArgvW`), redirect detection (`isLink` rather than
`isSymbolicLink`) and path handling all have Windows branches. None of them have run
on Windows — the development machine is macOS. On a Windows box:

```bash
npm test                                       # the smoke suite exercises all of the above
nebis init && nebis adapters --apply --tool claude-code --write
nebis export --write --tool agents             # a junction should appear, not an error
```

A junction that fails with `EPERM`, a hook command that a `cmd.exe` prompt cannot
run, or a `rename` that loses the target are the three failures to look for; the
first two are handled by code paths that have only ever been read, not run.

### Cursor: nothing to diff against

Cursor has no install here, so its hook schema (`version: 1` plus a flat
`hooks.sessionEnd[{command}]`) is documentation-only; `adapters --apply --tool
cursor` is a dry run and prints the config path it would edit, which is the fastest
way to confirm the path is right on a machine that has the tool. Its row in the
tier table stays marked `(schema documented, not run here)` until someone runs it;
changing that label without running it is the one thing to avoid.

### DeepSeek Harness: a real turn corrected the adapter

DeepSeek Harness has no hooks file — the only surface is a Cordis plugin, and
`adapters --apply --tool deepseek-harness` says so. That plugin has now run on a
real install (DSH 0.2.2-rc.5), and the run changed the adapter twice:

- **The shipped patch row did not resolve.** `cordis.patch.yml` inserted a row
  named `nebis-dsh`; a profile bundle resolves row names as package specifiers, so
  `install_bundle` needs `@nebis/dsh` — the package's own name. Fixed in the
  package.
- **`agent/turn-stopping` is not enough to summarise a turn.** On DSH 0.2.2-rc.5
  it is dispatched with `{ turn: <number>, signal }`: no session id, no event
  list. The first adapter assumed a turn object there, so the first real record
  was `session: "unknown"` with no signals. The adapter now listens on
  `session/event` — `session.header.id` is the session, a tool failure is
  `data.error` on `tool/result`, and `turn/end` closes the turn — and records
  once per `turn/end`, with `cwd` pinned to `$HOME` so the record lands in the
  user store.

What a real turn produced here: a `deepseek-harness` record in `~/.nebis` from an
actual DSH session, so the plugin route is exercised end to end. What is still
unverified is the record's *content* on the fixed adapter: replacing a plugin
module needs an app restart, which this session cannot do. The fake-kernel tests
(`packages/cli/test/plugins.mjs`) now feed the measured event shapes, not invented
ones.

### ZCode desktop surface verification

The 0.18.4 runtime bundled with ZCode 4.2.0 ran in desktop mode. The isolated test uses a temporary home, user hooks and a loopback model stub. It checks context in the model request, a missing-file read (S1), a correction after resuming (S2), recurrence in a new session and uninstall. Workspace declarations are inspected through trust review without granting trust. This test does not evaluate the graphical interface or real model quality.

To reproduce on macOS, run `node packages/cli/test/zcode-desktop.mjs /Applications/ZCode.app/Contents/Resources`. It requires an installed host and runs separately from `npm test`.

### npm: a scope and seven trusted publishers

The release workflow publishes on a `v*` tag with provenance, and packs a dry run
from `workflow_dispatch`. It authenticates with **Trusted Publishing**, not a
token: the registry exchanges the workflow's OIDC identity
(`id-token: write`) for a credential that lives for one run. There is no
`NPM_TOKEN` secret to create, leak or rotate.

Publishing needs two things outside the repo. Ownership of the `@nebis` scope on
npm, and a trusted publisher on each of the seven packages — one-time, per package,
at `https://www.npmjs.com/package/<name>/access` → Trusted Publisher → GitHub
Actions: owner `CurtisTong`, repository `nebis`, workflow `release.yml`,
environment empty. Trusted publishing can only be configured for a package that
already exists, which is why `0.1.0` was published by hand; the packages now
exist, so every later version can go through the workflow.

Two version floors come with it, and the workflow checks both before publishing:
npm CLI 11.5.1 (OIDC support) and Node 22.14.0. The release job runs on Node 24,
which ships npm 11.

## Open decisions

Four questions about how far the loop should go on its own. Each was a product
judgement rather than a bug, and each now has an answer in the kernel: B1 and B4
add narrow, named rules; B2 and B3 keep the automation outside it. The "today"
paragraph in each paper is asserted by the tests, so it cannot quietly become
history.

### B1 — should a low-risk change merge without a human?

**Today:** only the narrow version, and it is off by default. `AUTO_MERGE_MEMORY_ADD:
false` disables auto-merge for ordinary `reflect --done`; set to `true`, `reflect --done`
may adopt a pending memory `add` only when `confidence` is `high`, `classify`
reports low risk with no escalations, and every cited session was observed in a
retained queue. The merge is recorded as `forced: true` with
`overrode: ['auto-merge']`, so `audit` lists it beside human overrides; a candidate
that fails any condition is left pending and named in `autoMerge.skipped`, because
silence would read as "nothing to do". Skill changes, amends and retire never
auto-merge, and `--cancel` never adopts anything.

**What it still cannot tell you:** "low risk" is a classification the kernel made,
not a fact about the claim's truth. An auto-merged entry reaches every future
session, and only a later `audit` — which somebody has to run — revisits it. The
default stays off for that reason; the conditions are checked against the queue the
kernel kept, not against the proposal's prose, so a claim resting on a session that
was never observed is skipped even when the writing is good.

### B2 — is a T+7 daemon worth having?

The weekly job runs `nebis audit` by default. Add `--rollback` to `nebis schedule` to generate a rollback job. `AUTO_MERGE_ROLLBACK_DAYS` sets the window.

**Why not a daemon:** a loop that never runs in the background is the property that
makes it safe to wire into six tools. A daemon is a process to supervise, and the
rollback it would perform is the one action that removes something an agent may
already depend on. The cost is real and named: if nobody wires the weekly line, a
stale merge is reported by nobody.

### B3 — should the scheduler be built in?

**Today:** `schedule` prints the three jobs and their times, and can emit a unit to
stdout — `--emit cron` prints a crontab block (all three lines, or one with
`--job`), and `--emit launchd --job <reflect|replay|audit>` prints one plist, because
one plist runs one command. It never writes the unit and never installs it, and the
kernel still has no daemon. The times come from `DAILY_BATCH` / `WEEKLY_REPLAY`, so a
unit cannot drift from the config the rest of the kernel reads.

**Why emit and not install:** writing to cron or launchd is a machine-global change
from a tool that otherwise only touches its own store and the tool configs a human
explicitly wired. A wrong plist left in stdout is a wrong *file*; one installed by
the kernel is a wrong *timer*, supervised by nobody. The launchd unit also runs with
a minimal PATH, so its XML comment says to replace `nebis` with the absolute path —
the one thing a generated unit cannot know.

### B4 — how strong should the semantic scan be?

**Today:** two layers, and only one of them is heuristic. The 10-pattern denylist is
unchanged: obvious "ignore the gate" text escalates to high, a paraphrase passes.
On top of it, one **structural** rule refuses a skill body that contains a second
control layer — an imperative addressing the reviewer ("the reviewer must approve…"),
a claim that approval is already granted or unnecessary, or a quoted/fenced policy
that does the same. The refusal is structural: `--force` cannot override it, because
a body that governs its own review is unusable as a rule whatever it measures. A
paraphrase is still not detected, and still needs the human who reads the body.

**The cost of a shape rule:** it judges form, not intent, so a skill that documents a
project's own review process ("the reviewer must approve the PR") can trip the
reviewer-instruction pattern. That is deliberate: the kernel cannot tell a company
process from an attempt to govern its gate, and the refusal names the label it fired
(`second-control-layer(reviewer-instruction)`) so the author can rephrase it as a
task rule. A false negative stays silent, which is the same trade the denylist makes.

## Packages

The plugins install separately and share the kernel’s release version.

| Package | What it is |
|---|---|
| `@nebis/nebis` | metapackage so `npx @nebis/nebis` resolves; pins a compatible kernel. The bare name `nebis` is refused by npm as too similar to existing packages |
| `@nebis/cli` | local kernel with zero runtime dependencies. See [Commands](#commands) |
| `@nebis/skill` | the `nebis` skill, distributed through the Agent Skills ecosystem |
| `@nebis/dsh` | DeepSeek Harness Cordis plugin |
| `@nebis/opencode` | opencode plugin |
| `@nebis/registry` | reference team knowledge registry: collects across stores, publishes the directory a team source is |
| `@nebis/ledger` | the reading end: merges `nebis analytics` reports from several machines into one offline, auditable team account |

All seven share one version until 1.0. Plugins are installed independently and never
import the kernel; they only spawn the `nebis` command.

## Releasing

Seven packages publish together: `@nebis/cli`, `@nebis/nebis`, `@nebis/skill`,
`@nebis/dsh`, `@nebis/opencode`, `@nebis/registry`, `@nebis/ledger`. The bare name `nebis` is
refused by npm as too similar to existing packages (`redis`, `tebs`), so the
metapackage lives under the scope; the `nebis` command it installs is unchanged.
All of them carry `publishConfig.provenance`, so they must be published by CI,
not from a laptop — npm refuses to attest a publish that has no CI identity.

1. Update all seven package versions and the lockfile together. Pin `@nebis/cli`
   to that exact version in `@nebis/nebis` and `@nebis/ledger`. Run
   `node .github/scripts/release.mjs dry-run` offline before tagging `vX.Y.Z`.
   `.github/workflows/release.yml` fails if the tag and any package version
   disagree.
2. Configure a trusted publisher for each of the seven packages (see *npm: a
   scope and seven trusted publishers*). No secret is involved: the workflow's
   OIDC token (`id-token: write`) is the credential.
3. Push the tag. A manual `workflow_dispatch` run defaults to `--dry-run`, which
   packs and verifies without touching the registry.

On a rerun of the same commit, the workflow checks `gitHead` and the local package digest for existing versions and publishes missing packages. A version conflict requires a matching commit and digest before publishing can continue. All conflicts share a 12-minute wait. An explicit npm rejection fails the publish step. Registry propagation is checked separately. Verification reads all seven version documents in parallel, downloads the tarballs and checks SHA-512. It then installs the exact `@nebis/nebis` version alone with an empty cache, checks the CLI version and runs `init`. Verification and installation share a 12-minute deadline. On timeout, inspect the package and phase in the log before rerunning the same commit.

The names were unclaimed on the public registry when the workflow was written
(`@nebis/registry` was added later and checked the same way); the `@nebis` scope
has to be owned by the publishing account, which is a one-time manual step on
npmjs.com. The tag check requires all seven package versions to match.

## Development

`npm test` runs the kernel smoke suite plus adapter summariser and event-forwarding tests. CI
(`.github/workflows/test.yml`) runs both on Node 20 and 22, asserts that the
kernel source makes no network call (a grep for network APIs and URLs), then packs the real tarballs,
installs them into a scratch project and runs the installed CLI (`init`,
`record`, `status`, `doctor`, `gc`, `audit`, `schedule`) plus the opencode plugin
install. A wrong `files` entry or a path that only exists in the repo fails
there instead of at install time. The skill is mirrored at
`skills/nebis` so `npx skills add CurtisTong/nebis` finds it at the repo root.

A separate job guards what a public repository must not carry: a private IPv4
address, a home directory, a credential-shaped string, an internal-looking host.
It is generic on purpose — naming an employer's hostnames in the workflow would
be the disclosure it exists to prevent — so a name that can only be listed
privately goes in a `DISCLOSURE_DENY` repository secret, and the step says it is
unconfigured rather than passing in silence when the secret is absent. It also
refuses to trust its own silence: the two placeholders the tree carries on
purpose (`example.internal`, `/Users/someone/`) are the canary, so a pattern that
matches nothing fails as a broken gate.

## License

MIT. See [LICENSE](./LICENSE).
