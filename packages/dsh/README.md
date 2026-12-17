# @nebis/dsh

**English** | [简体中文](README.zh-CN.md)

DeepSeek Harness adapter for nebis.

DSH has no `hooks.json` surface, so the only way to observe the end of a turn
from outside the agent is a Cordis plugin. This package is that plugin.

```bash
npm i -D @nebis/dsh
```

Tier **T1**: a plugin can lose an event, a hook cannot be lost. `nebis doctor`
reports DSH as live only after it has produced a real record.

Measured on DSH 0.2.2-rc.5 (where a real turn wrote a record):

- `agent/turn-stopping` is dispatched with `{ turn: <number>, signal }` — no
  session id and no events. A listener cannot summarise a turn from it.
- `session/event` carries `(session, event)`. The record is written once per
  `turn/end`, from the events accumulated since the previous one;
  `session.header.id` is the session id, and a tool failure is `data.error` on
  `tool/result`.
- The plugin spawns the kernel with `cwd` set to `$HOME`, so records land in the
  user store whatever directory the app was started in.

The plugin never parses the session log itself: that format is zstd JSONL, not a
public contract. `alwaysRecord: true` counts clean turns too, so `N_TASKS` means
tasks rather than only failing turns. If `nebis` is not on the app's PATH (DSH's
shell is a clean one), set an absolute `command` and `commandArgs` — see the
comments in `cordis.patch.yml`. The pure summariser is covered by
`packages/cli/test/plugins.mjs` with the measured event shapes.

Optional measurements come only from `turn/end` event data. A host can supply
`billing` or `usage` with `provider`, `model`, `input` (uncached), `cacheRead`,
`cacheWrite` and `output`. All four counts must be explicit, including zeros.
For mixed models omit the breakdown. The host can also send `requestId`,
boolean `accepted` and measured `humanMinutes` independently. A measured turn
is recorded even when clean. These fields are optional extensions and may be
absent on DSH. Turn completion never implies acceptance or human time. Request
IDs and user corrections are sent to the kernel as digests. Complete turn bills carry `usageKind: "turn"`. The kernel deduplicates known request IDs and counts each anonymous turn separately.

DSH reports usage per message, not per turn: each `assistant/message` carries
`data.usage` (`inputTokens` uncached, `outputTokens`, optional
`cacheReadTokens`/`cacheWriteTokens`). The route comes from `model/selection`
when the turn has one, otherwise from `request/header.data.header.config`, and
otherwise from the route the previous turn used — `model/selection` fires when
the model *changes*, so most turns have none. The summariser adds the messages
and emits `billing` only when every message reports input and output and the turn
did not run on two routes; otherwise the turn is recorded without a bill. Measured
on 189 retained turns: 3.2% carried `model/selection`, and accumulating from it
alone billed 1.1% of turns. Without that accumulation every DSH turn reached
`nebis cost` as `incompleteBilling`.

Recording runs asynchronously with a 30-second timeout. Set `NEBIS_DEBUG=1`
to see the exit status and last stderr line when recording fails.

## Optional recall before a task

Initialize the user store with `nebis init --scope user`. Set `autoRecall: true`
in the `@nebis/dsh` plugin's `config` in `cordis.patch.yml` and reload the
profile. Omit the option or set it to `false` to keep recording without recall.

On step 1 the `agent/pre-step` middleware waits for an `enter` decision and
checks the root agent with `subagents.rootOf`. Only `source.kind: user` text
travels over stdin to the local `nebis hook --tool deepseek-harness --source plugin
--scope user` process. The task summary omits the prompt. Turn records include
the session working directory for attribution. DSH may retain the appended
`nebis-dsh` reference message and send it to its model. The adapter excludes
that message from user corrections.

Missing host support, rejected steps, no matches, errors or a 2.5-second
lookup timeout leave the decision unchanged. The middleware contract was
checked against the host code and isolated fixtures. The live turn test above
covers recording only.

## Chinese feedback

After an agent action, `错了，应该用 pnpm` and `这次你算错了` count as explicit
corrections (S2). `以后提交前都要跑 npm test` and `以后别直接改 shared DTO` count
as standing preferences. `不对称加密` and `以后再讨论这个` alone raise no signal.
The CLI and OpenCode adapter use the same rules.

## Which skills a turn read

The plugin also answers the consumption half of the loop. Two event shapes mean
a skill was read, both measured on DSH 0.2.2-rc.5: the model calling the `skill`
tool and getting a result (`tool/call` with `name: 'skill'` and a JSON
`arguments`, then a `tool/result` whose `toolCallId` is that call and which
carries no error), and the user invoking one directly (a `user/message` whose
`source.kind` is `skill-invocation`). The skill catalog is not a read, and a
call that failed loaded nothing.

At `turn/end` the plugin runs `nebis usage skill <names…> --session <id>
--any-scope --tool <id> --source plugin` in the session's own working directory, which is where the host
looked for skills. The tool and the source are what let that row count as host
evidence in Knowledge impact; without them it is excluded and reported, and it
stays only in the read log. The row is otherwise the same one a person writes by
hand, so `audit`, `analytics`, `report` and `trace` need no change; a name the store does not hold
(`dsh-doc`, `graphify`…) is reported and skipped. The reads are tracked outside
the capped event window, so a skill read at the start of a long turn is not
dropped with the oldest events. Set `usage: false` to record turns without a log
of what was opened.

## The panel

Open the panel from the Web UI sidebar. When the host provides `assistant`, the
current mode and **Check status** stay in the top bar across all three tabs.
Older hosts keep their existing controls.

- **Inbox** suggests a next action based on the current status. Review tasks and
  pending proposals here. Open **More** for **Reflect now** or **Preview DSH export**.
- **Knowledge** lets you switch between **Search experience**, **Knowledge impact**
  and **Source lookup**.
- **Activity** shows reflection usage and lets you undo eligible memory additions
  in **Activity history**. It also shows recent decisions, the run overview,
  the team ledger when configured and technical details.

### Task reviews, knowledge impact and reflection history

Automation is off by default and can be paused at any time. Enabling it binds the host model and common dependency manifest and lockfile digests. Unverifiable identity, model or dependency changes, uncertain sources or submission results and export conflicts require manual review. Check activity and current versions and reassess on independent new tasks before reauthorizing. Saving limits leaves paused automation paused. Reversible changes survive beyond the latest 30 events. Governance suggestions require manual confirmation.

An open batch that automation already read is not retried: reflect it manually or cancel it (`nebis reflect --cancel`) before resuming automation.

**Knowledge governance.** In Knowledge → Knowledge impact, or `governance` in `nebis knowledge --json`, review the leading suggestion before expanding others. Check conflicts, expiry, duplicate claims, overlapping skill descriptions and uncertain effects. Only independent sessions with adoption proof and explicit rejection of that version count as sustained negative evidence. Two suggest lower priority, three suggest a pause and five suggest archiving a memory. These are manual checks. Overlapping descriptions do not prove identical behavior. Reads or corrections following exposure alone cannot change policy.

Send `{"ids":["<full version ID>"]}` on stdin to `nebis knowledge inspect --json` to inspect local content. Preview `nebis knowledge govern --json` with `{"action":"revise","ids":["<full version ID>"],"text":"Complete new text","reason":"Reason for the edit"}`. Review, add `reviewToken` to the same object, then repeat with `--write`. Use two versions of the same kind for `merge`, primary first. Omit `text` for `archive`, `restore`, `demote`, `pause` and `resume`. Memory merges preserve sources. Restore either eligible old ID in `governance.history` to undo the entire merge, newest changes first. Before rolling back an older proposal, undo later governance edits and proposals in reverse order. Skill edits create pending proposals or return manual guidance for missing sources. Review replay and acceptance separately. Pause a secondary skill separately and use `versions` to inspect or restore prior content. A pause affects automatic recall only. Resume removes the manual override. Preview exports separately.

**Repeated corrections and follow-up.** Open Knowledge → Repeated corrections in DSH. The last 30 days are grouped by project, host and independent session. Verify the scope even for equal fingerprints. Pairs among the five latest singleton fingerprints per source can help spot paraphrases, but older matches may be missed. Temporary requests, tool failures and retries in one session cannot establish recurrence. A historical digest cannot recover the original words or their duration. Edit the object, constraint and change manually or explicitly authorize the host model to classify just two summaries you provide. This consumes reflection quota. Manual review remains available offline.

Run `nebis corrections --json` for candidate IDs, evidence and reviewed rules. Send `{"action":"accept","id":"<id>","sameScope":true,"object":"Production config","constraint":"Preserve files","solution":"rule","text":"Keep existing settings"}` on stdin to `nebis corrections review --json`. Check the preview, add the returned `reviewToken` to the same input and repeat with `--write`. An `ignore` decision needs only `action` and `id` at preview. Preferences (`memory`), project rules (`rule`) and skills (`skill`) require separate proposal review. Project rules and skills in user scope, regression tests (`test`) and check tools (`lint`) remain manual actions. For follow-up use `action=check`, `id`, `taskId`, boolean `applicable`, `repeated` and `adopted`. The last two allow `null`. Recurrence uses applicable independent tasks with explicit feedback. Only tasks started after a proposal took effect count toward missed recalls for that version. Earlier manual reviews are retained. Inspect matching, provision, adoption, acceptance, suspected false matches, misses and unresolved tasks separately.

The DSH inbox shows the time and receipt for the current turn. It distinguishes a missing event, a pending write, a configured skip, a failed command and an unconfirmed result. Only a successful command with a matching receipt confirms recording. First observation may differ from first installation. Open the connection check from the inbox to investigate.

`recordTimeoutMs` accepts a positive integer with a default and maximum of 30000 ms. The first eligible receipt is stored under `~/.dsh/nebis/` by profile digest. Skip and missing counts start at plugin startup. A new turn can reveal a missing end event for the preceding turn. With recall off, reviews use host task IDs or turn IDs when available and fall back to session grouping when both are missing. The plugin passes a digest to `usage skill --any-scope --delivery` to bind late reads.

**Review from a DSH receipt.** This shortcut uses the user store with the 0.6.1 plugin and CLI. The host matches the project, session, task or turn ID and corresponding queue entry locally. A unique match to the pending snapshot lets you click **Review this delivery** within five minutes of receipt. The click only opens that card. If the receipt expires, is ambiguous or fails to match, select the task manually in **Inbox → Review tasks**. A late receipt for an order export cannot replace a login page task under review.


**Version self-check.** A mixed plugin and CLI silently work with the older capability, which reads as missing data. When their versions differ, the inbox and the status view name both versions and ask for a matching upgrade. An unreadable kernel version stays unknown rather than being reported as a mismatch.

Choose **Pass**, **Fail**, **Needs correction** or **Skip**. Check the project, time and task ID in the preview, then click **Confirm decision**. The panel checks both the task ID and `reviewToken` at preview and write time. If the snapshot changes or the receipt expires, preview again from the manual list. Skipping leaves acceptance unknown. A passing test alone cannot establish acceptance.

**Add details in a terminal.** In the same project and scope, use `nebis today` or `nebis feedback --pending` for a fixed task ID, `reviewToken` and a preview command you can copy. Include `--minutes`, `--maintenance` and `--purpose` in the verdict preview as needed, then check the pinned confirmation command before saving. For proof of adoption, `--knowledge` must match an exact version shown or read in this task. Set `--evidence` to `test`, `ci` or `commit` and supply a verifiable artifact manifest with `--proof`. After checking a preview with file paths, add `--write` to the original command. Check `taskEvidence` and unassigned exposures by version in `nebis effects --json`. Other tasks in the session cannot establish adoption here.

**Experiment prompts and reporting.** DSH windows share at most one proactive prompt per user per local calendar day. During an experiment only sampled tasks qualify for prompts. The manual list stays available. Each arm samples tasks at assignment with probability 20%. Assignments stay fixed and there are no retrospective draws. `feedback --pending --sample` only filters the list.

Only a host that can confirm the sampled review card was visible to the user may run `nebis feedback --task <id> --review-token <hash> --displayed --write`. Background queries, prefetches and preview commands do not count as displays. Leave visibility unknown if unconfirmed. Record displays and responses independently. Neither implies the other.

Check `reviewSampling` by arm in `nebis experiment report --json` for sampled tasks, confirmed displays, explicit responses, skips and missing responses. The display rate lower bound and response rate both use the original sampled count, including unknown displays, skips and nonresponses. Manual feedback without `--review-token`, feedback on unsampled tasks and diagnostic reviews are reported separately from sampled responses. `reviewSampling.displayChannel` names the arm host's display channel: `panel` for hosts with a card panel, `none` for hosts without one (such as ZCode), and `mixed` or `unknown` when it cannot be told. With a channel and zero sampled responses, **stop assessing effects** and investigate visibility and missing responses first. Without a channel the warning says to judge effects from explicit acceptance and correction evidence; zero responses no longer imply refusal. `--displayed` remains the only trusted record of a user-confirmed display; printed lists do not count.

- **Review tasks** lists pending work for the configured directory. Preview confirmations expire after five minutes and can be used once. Reviews opened from a receipt also require that receipt to remain valid. New activity, test results or feedback in another window invalidate the preview. Corrected tasks stay pending. An older CLI without review digests is read-only here.
- **Knowledge impact** filters by name, version, task ID, skill, memory or maintenance priority. Expand the evidence to see the last 30 days of exposure, reads, adoption, recurrence, cost and up to ten linked tasks. Shared tasks are excluded from per-version costs. Missing amounts and ratios appear as a dash.
- **Activity history** shows the trigger, review mode, usage, duration, draft count and outcome of a reflection. The 24-hour subtotal uses local prices and lists unpriced attempts separately. Unsent calls do not consume quota. Failed receipts are retried with the original ID. A new model call counts separately. Automatic mode requires confirmation. Returning to manual mode preserves the daily count.

The user store filters pending reviews by the plugin startup directory. Set `panel.cwd` to an absolute project path in trusted host configuration to choose another directory. Project scope follows `panel.root`. The browser cannot supply a path. Records still go to the user store and use the session directory for project attribution even with automatic recall disabled. The plugin records `SKILL_UNAVAILABLE` only when the host message matches a specific skill call. Skill names and error text stay out of the reflection request.

### Review workflow

- **Manual review (default).** Click **Reflect now**. The plugin uses
  `agentDefaultModel` to select the configured model and `llm` to send compact
  observations in a separate context without tools. This consumes model quota.
  Observations contain only row numbers, temporary session numbers, signals and
  filtered error types or feedback categories. The plugin drafts memory additions
  only. Successful submission closes the batch and leaves proposals for review.
- **Fully automatic.** Click **Manual review** at the top of the panel, choose
  **Fully automatic** and confirm. Pause or switch back to manual review at any time. The plugin runs
  with DSH and needs no separate daemon. It takes over only unprocessed open
  batches and never opens one on its own below `N_TASKS`. The daily limit is
  three runs (adjustable from 1 to 20). Automation pauses after two consecutive
  failures (adjustable from 1 to 5).
- **Review and export.** Only new memory additions from this submission with
  independent trusted sessions, declared and derived `high` confidence, low risk
  and no escalations qualify for automatic merging. Other proposals stay pending.
  Automatic export can only create or update DSH's `nebis-memory` without
  conflicts. Preview other skills, removals and conflicts manually. Resolve
  conflicts and preview again before confirming.
- **Undo.** The trusted host user's `~/.dsh/nebis/` directory holds settings
  and the latest 30 activity entries. In **Activity history**, only reversible
  memory additions offer **Undo memory**. Give a reason and confirm. The panel checks for remaining export changes and clears the reminder when none remain.

Model reflection needs both `llm` and `agentDefaultModel` from DSH. Review,
diagnostics and search remain available without them. Run
`nebis reflect-submit --check --json` with the CLI used by the host. Upgrade
that CLI first if an older npm installation lacks the command.

**Pending proposals** include those filed before the reporting window. Each row starts with the
proposal title and wraps on narrow screens. Select **Review** (**View issue**
for a blocked proposal) to open the summary, **Source** to trace the proposal,
or **Refuse** to give a reason.

On the **Activity** tab, **Recent decisions** lists merges, refusals and rollbacks
in the reporting window. Refusals show the kernel's code and advice or the
reviewer's reason.

For terminal reflection, run `nebis reflect` and close the batch with
`nebis reflect --done` after filing proposals. Review pending items individually.
After merging, preview and confirm the DSH export here or run `nebis export --write`.
Every command names the store it acts on (`--scope user` / `--scope project`),
and a project store says which directory to run it in.

The run overview on **Activity** covers four stages (Conversations, Reviews,
Proposals and Skill usage). Each stage uses its own unit and total. The relevant
stage flags dropped turns, unreadable records or batch files, merges with
`--force` (including automatic merges) and unread skills. If retention has
pruned part of the window, a note below the overview marks the counts as lower
bounds. **Memory** groups claims by status (active, scheduled, expired, retired,
rolled back or superseded). Expiration and manual retirement count separately.

**Source lookup** takes a proposal id, skill name or session id. The kernel
identifies the type. A skill's chain is its live body, the copies shadowed here, every stored
version with the proposal that wrote it, and its reads; a session's is the turns
it produced, the batches they opened and the proposals that cite it. Skill names,
session ids in evidence rows and proposal ids inside a chain open the chain they
name, and a chain opened from another chain has a way back to the one that was
open last (read again, not restored).

**Team ledger** (when configured). `panel.ledger` names a file
`nebis-ledger merge --out` wrote; a separate section shows that document as it is —
window, how many reports went in, the team's records/skills/proposals, the weekly
trend and the evidence block — and says which file it read. It is never added to
the numbers above: this page's loop is one machine, and the ledger is the thing
that many machines were merged into carefully.

The refusals are grouped by the kernel's own sentence for the kind of no, with the
sentence to act on beside each code; a refusal by a person shows how many and in
whose words, not a code. On **Activity**, the turns by tool, the history before the
retained window and unreadable files are folded into “more”, whose button says how many were refused
when any were; the kernel version, the revision, the store path, the retention,
the watcher and the command that prints the same numbers in a terminal sit in
“technical details”, under a line that says this is one machine's data.

The host watches the store with `fs.watch` and bumps the revision 150 ms after
the last change. While visible, the page normally polls `/api/nebis/revision`
every 1.5 seconds for the revision, watcher and reflection status. It refreshes
the report on first load, revision or language changes, and periodically if
watching is unavailable. Shortcuts send same-origin JSON to
`POST /api/nebis/shortcut`. Supported `op` values include `today`, `doctor`,
`search`, `pending`, `receiptReview`, `reviewDisplayed`, `feedbackPreview`, `feedbackConfirm`, `knowledge`, `preview`, `apply`, `settings`, `reflect` and `rollback`.

On macOS, the plugin checks for new directories once 150 ms after startup to catch directory events missed during watcher initialization. The usual depth and watcher limits apply. Unloading cancels the check and closes the watchers.

Each proposal shows the current verdict, any diagnostic code and advice, and
the confidence the kernel computed from the evidence. Only the review summary
can offer a merge. It shows the claim, what it changes, the evidence and which layer observed
it, the replay run a skill proposal was measured by, what would be written and
the command that will run.
The summary repeats the verdict the row already carries, because the decision is
made here; it also shows what a memory entry would carry and the confidence the
agent declared beside the one the kernel computed, and a summary whose verdict is
a veto offers the refusal the proposal is actually waiting for. The merge stays
for a risk or replay-gate veto, which `accept` refuses while leaving the proposal
waiting; it is not offered for a target fence or a structural rule, which
`accept` settles by moving the proposal to `rejected/` with the kernel's own
sentence, nor for a proposal the kernel could not evaluate. The gate keeps its
cost, in attention rather than in the absence of a control. The panel saves your refusal reason as text, even when it starts with `-`. A panel that
is open when its proposal leaves the list stays where it is and says what became
of the proposal; a reason being written is kept while the reader checks where the
proposal came from.

What it applies is the kernel's own command: `proposal accept` runs the same risk
table, replay gate and hash fences the terminal does, and refuses what it
refuses. The page has no `--force` or bulk approval. After a merge the panel closes and the outcome remains
visible until dismissed. A warning the
kernel gave about that merge (“this merge cannot be rolled back”) must not vanish
with the row, and a plain result leaves the reader on the next row. A write the
kernel refused after its panel was closed is kept the same way, with the kernel's
sentence. From the
keyboard, an opened panel takes focus, Escape closes it, and focus goes back to
the control that opened it. Reports, traces and proposal summaries come from
`nebis report --json`, `nebis trace --json` and `nebis proposal show --json`.
The panel rejects a report returned in the wrong language.

```yaml
- id: nebis-dsh
  name: '@nebis/dsh'
  config:
    command: nebis
    commandArgs: []
    panel:
      enabled: true
      scope: user          # records land in the user store; see below
      root: null           # explicit store root, when the scope rules are not enough
      ledger: null         # absolute path to a nebis-ledger merge --out file, for the team view
      # cwd: /absolute/path/to/project  # User-store task reviews
      timeoutMs: 15000
```

`scope: project` reads a project store, and the Host usually starts from the home
directory — that mode needs `root` (or a Host started elsewhere) to be useful.
The page still says which directory a project command has to be run in.
Replacing an installed copy reloads the Host half only after DSH restarts; the
client half is served from the package on the next page load.

> The panel is JS both halves, with no build step: `client.js` is the browser
> module the loader asks for, `panel.js` is the Host side. Neither imports a
> `@deepseek-ai/dsh-client-*` package — controls are written here and styled with
> the `--dsw-alias-*` tokens, because a renamed upstream primitive would blank the
> slot instead of degrading.

Requires `@nebis/cli` on PATH (or an absolute `command`/`commandArgs`). It is not
a dependency; the plugin only spawns the command, it never imports the kernel.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
