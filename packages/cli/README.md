# @nebis/cli

**English** | [简体中文](README.zh-CN.md)

`@nebis/cli` is the local command-line kernel for nebis. It captures session signals, validates proposals and generates reports. It makes no model calls, opens no network connections and holds no credentials.

Use Node.js 20 or newer. Install the npm release and verify capture, reflection and replay in a temporary directory. The demo cleans up when it finishes.

```bash
npm i -g @nebis/cli
nebis --version
nebis demo --locale en
```

> **Version requirements.** Use 0.6.1 or the corresponding checkout for these features. npm 0.2.0 predates `today`, `knowledge`, `setup --uninstall`, `sync`, `feedback`, `experiment` and some task, skill and cost report extensions. This guide describes the current checkout. Check `node packages/cli/bin/nebis.mjs --help` from the repository root. To try this build elsewhere, run the examples in the target project and replace `nebis` with `node /path/to/nebis/packages/cli/bin/nebis.mjs`.

**Review a delivery in 0.6.0.** Open the review card from the current DSH receipt. In ZCode or a terminal, run `nebis today` or `nebis feedback --pending`, check the project, time and task ID, then copy the preview command. Confirm to save your verdict or choose Skip.

**0.5.1 fixes**

- **Task reviews.** Turning on DSH recall mid-session preserves earlier identifiable deliveries. Ambiguous tasks in other projects no longer block review. Retrying a correction in the same turn keeps completed reviews intact.
- **Repeated corrections.** DSH filters host notices in legacy events. Tasks started before a proposal took effect no longer count as recall misses for that version. Failed previews preserve edits, and the form shows the length limit for the selected solution.
- **Knowledge management.** Undo later changes before rolling back an older proposal. After renaming a project, you can still inspect its history and preview a restore. Saving limits from a stale window leaves paused automation paused.

| Goal | Start here |
|---|---|
| Connect or remove a host | [Setup and review](#setup-transfer-and-review) · [Install by host](../../README.md#install) |
| Investigate repeated corrections | [Check failures and skill reads](#investigate-repeated-signals-and-measure-costs) · [Track recurrence](#automatic-recall-and-recurring-errors) |
| Record task outcomes | [Tasks and feedback](#import-local-usage-and-review-tasks) · [Automatic recall experiment](#observe-automatic-recall-in-normal-work) |
| Interpret costs and savings | [Offline reports](#offline-reports-and-task-costs) · [Efficiency score](#reading-the-efficiency-score) |
| Check flags or investigate proposals | [Commands](#commands) · [Reports and tracing](#seeing-the-loop) |

## Why the kernel is inert

Reflection needs a model. Putting one inside the kernel would mean a second API
key, an unauditable spend and an agent grading its own work. The kernel handles
capture, classification, gating and recording; the `nebis` skill tells the agent
how to think in a fresh session.

`grep -rE "fetch\(|node:https?>|node:net|node:tls|https?://" src/` returns nothing outside
Apple's plist DTD URL, which `schedule --emit launchd` prints as an XML header.

## What it refuses to do

- write a proposal with no evidence (`evidence[]` is required)
- adopt a skill change without a kernel-written replay run (`replay.runId`)
- adopt a run whose candidate hash is not `sha256(patch.after)` (`candidateHash`)
- score a number printed by a command that exited non-zero (`command-failed`)
- trust a σ an agent typed into a proposal instead of measured with `nebis replay`
- let a proposal touch the risk rules themselves (`rule-tampering`)
- write to the team knowledge level (`--scope team`; that source is read-only)
- publish anything that is not a merged proposal, a private project, a personal
  claim with no project of origin, or a body that names a local path
- install a hook whose command is not on PATH
- write a proposal id or skill name outside the store
- drop a reflection window when nobody shows up (it stays in `batch.json`)
- overwrite a real skill directory during export (conflict, not copy)
- accept an `add` over an existing skill, or an amend whose `baseHash` changed
- amend/retire memory without a `memoryId` and a matching `baseHash`
- treat a corrupt counter/batch/proposal as an empty store

## Setup, transfer and review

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

## Investigate repeated signals and measure costs

```bash
nebis gaps --days 30 --limit 10
nebis health --days 30 --json
nebis impact --examples
nebis impact --file pairs.json --json
```

`gaps` groups concrete S1 and explicit S2 references by project, host and source. It counts distinct observed sessions, ignoring retries, host markup and vague references. Use `--tool` to filter a host and `--limit` for 1–50 groups. `nebis gaps --show <hash>` also returns up to three local session IDs and dates for `nebis trace <session> --kind session`. Keep these IDs private. `investigate` suggests checking evidence, `review` points to pending proposals, and `recurrence` points to merged proposals. Shared evidence alone cannot identify a root cause. `reflect --compact --json` lists up to three `repeated` groups in the snapshot. Each zero-based `recordIndexes` entry points into the returned `records` array.

`health` associates current skills with retained host sessions and session-linked reads in one store. Two distinct sessions with S1 or explicit S2 prompt review. Same-session signals alone cannot establish causation. A last recorded read outside the window at least 30 days ago can be `stale` if history is available. Check coverage when evidence is missing. Reapply `--auto-recall` after preview to add the `PostToolUse` matcher for `Read`. Only a successful read resolving to a managed `SKILL.md` in the active store counts. Suggestions, ordinary files, failed reads and generated indexes are excluded. No skills are edited or retired.

Save `impact --examples` output to a private file outside version control. Replace all values and use `source` of `real` only for measured tasks. Use a unique combination of `taskId` and `round`. Compare `baseline` and `candidate` under identical starting conditions, `model` and `acceptance`. Record `passed`, `corrections`, `humanMinutes` and `tokens`. Put additional review and maintenance minutes and tokens in `overhead` once per batch. Quality covers every pair. Corrections and cost deltas cover pairs passing both runs. Net savings subtract the entire overhead. Any regression takes priority, fewer than three distinct tasks with a double pass give insufficient evidence, and no double passes means unknown savings. Results depend on the supplied data and cannot establish causality.

## Automatic recall and recurring errors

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

## Find guidance before work and compare observed sessions

```bash
nebis recall --limit 3 --json -- "order export pagination"
nebis outcomes --days 7 --tool opencode
```

`recall` matches active memory and skill descriptions using adjacent Chinese character pairs and English terms. Tags and skill names carry more weight. Choose 1–50 hits with `--limit`. Open relevant `file` paths only and check claims against the current code. Treat cases as history. The query stays local and records no usage. Run `nebis usage memory <id> --scope <project|user>` only after using a claim. Restrict lookup with `--scope project` or `--scope user`. Otherwise skill names resolve in project, configured team directory, user, builtin order. Single-project user memories from other repositories are excluded.

`reflect --compact --json` returns the snapshot size in `batch.records` and one copy of the S1/S2 rows in `records`. With no batch, `due` is false and `records` remains a count. Omit `--compact` to reopen the full snapshot. Both forms can open a batch and count an attempt. Use `status` for a read-only check.

Hosts can use `nebis reflect --compact --expect-batch ID [--expect-attempt N] --json` to read a specific open batch. `N` is the attempt count before the read. A missing batch or mismatch fails without opening a batch or counting an attempt. Probe support with `nebis reflect-submit --check --json`. If an older npm install lacks this command, upgrade the CLI the host runs.

`nebis reflect-submit --scope user|project --json` reads `{batchId, attempt, auto, drafts}` from stdin. Use `batch.id` and `batch.attempts` returned by the read for `batchId` and `attempt`. Success closes the batch, so omit `reflect --done`. Set `auto: false` for human review. Use `auto: true` only with user consent. It considers only eligible memory additions from this submission. Ordinary `reflect --done` still follows `AUTO_MERGE_MEMORY_ADD`.

`drafts` may be empty. Each draft contains only `scope: memory`, `action: add`, `target: memory.jsonl`, `claim`, `confidence` and `evidence`. Each `{session, step, signal}` uses a one-based `step` into the compact `records` array. The kernel checks the batch, attempt and evidence and assigns proposal IDs. Automatic merges require both declared and derived `high` confidence, low risk, no escalations and evidence from distinct observed sessions with `plugin` or `native-hook` sources. Proposals that miss the automatic checks stay pending with reasons in `autoMerge.skipped`. If submission is interrupted, inspect pending proposals before finishing manually.

`doctor` keeps all records in `queueByTool`. Only `native-hook` and `plugin` sources contribute to adapter `recorded`, `lastSeen` and `live`. Manual and unattributed rows cannot confirm activation. OpenCode 2.x tracks turn deltas in memory. The 1.x adapter retains its original totals.

`outcomes` compares the last N days with the preceding N days. Each window counts sessions by tool and project, including sessions spanning both windows. Rates count sessions with S1 and explicit S2 signals from hooks and plugins. Token totals include positive reports only, alongside coverage. Missing totals are unknown. Capture coverage, retention and task mix affect the comparison. It cannot establish time saved.

Use `nebis recall --preview --tool zcode --session <id> -- "order export"` to preview a specific session without recording another exposure. Omit the session to preview a fresh one. In `nebis effects --json`, `fixedBytes` sums all headers. `failedSessions` and `correctedSessions` follow exposure. `postReadSessions` counts sessions with observations after a matching version was read. `postReadFlaggedSessions` counts each such session with a failure or explicit correction once.

`nebis insights --impact pairs.json` summarizes quality, coverage and costs. Annotate pairs with `round`, `difficulty` or `knowledgeIds` to see `breakdown.overall.allRuns` in the impact report. It includes failed attempts on both sides. `tokens.netSaved` compares double passes and subtracts maintenance once. The raw difference in consumption cannot establish savings.

`analytics` counts merge events by time in `proposals.mergedInWindow`. `replay.window` excludes unscored baselines, execution errors and parse failures. Cumulative buckets and verdicts remain available. Ledger reports `not-carried` for missing window metrics.

Schedule templates pin the working directory and `--scope`. Audit is read-only unless `schedule --rollback` is requested. Existing jobs stay unchanged. `export --write` removes managed links after a change to on-demand loading. Budgets count visible descriptions and the index. Exit cards may set `input: "artifact-stdin"` to feed snapshots to one checker and verify its SHA-256 receipt each time.

## Commands

If a memory write succeeds but the proposal stays pending, repair the store and retry `proposal accept <id>` with the original review requirements. The kernel checks the proposal link, content and version chain before completing the merge without rewriting memory. Conflicts and older writes without a verifiable proposal digest stay pending for manual inspection of `memory.jsonl`. To undo the change, finish acceptance and run `proposal rollback <id>`. If the memory was rolled back but the proposal is still marked as merged, repair the store and retry the same command. The kernel checks the memory ID, content and version history. It refuses to change a different memory with the same proposal ID after a branch switch. Skill restores and rollbacks verify the snapshot hash against the filename.

`analytics --days` accepts decimal digits for a window of 1 to 3650 days. Invalid values exit with code 2.

```
init                    create the store for a scope
hook --tool <id>        translate a native tool hook payload and queue it
record                  read a normalized record on stdin, queue, decide trigger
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
reflect --done          close the batch after the proposals are written
reflect --cancel        discard the open batch
replay                  list replay tasks and recorded runs
replay run <task>       execute baseline/candidate and record a run
replay show <run>       show a recorded run
replay --examples       print starter task cards (never writes them)
status                  resolved scopes, config, counter, reflection batch
doctor                  per-adapter activation state and defects
adapters                capability tiers and package versions
adapters --apply        plan hook/plugin wiring (dry run); --write to apply
adapters --uninstall    remove the hook entries again
export                  plan skill/memory export (dry run)
export --write          symlink store skills + generate nebis-memory
export --uninstall      remove the exported symlinks again
promote --projects <a,b>  promote claims seen in >=2 project stores
gc                      plan history retention (dry run)
gc --write              remove old queue/versions/replay/batches/reports
usage [kind] <name>     record that a skill/memory/proposal was read
usage skill <name…> --any-scope  record skill reads in whichever store holds each skill
audit                   report merged items past the T+7 window without usage
audit --rollback        roll back stale merged items explicitly
analytics               what the loop produced: records, batches, proposals, skill reads, replay
report                  the loop as one funnel, and refusals grouped by the kind of no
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
provider list           knowledge providers and whether this machine can write
provider doctor [gbrain]  publish prerequisites; read-only, never installs
publish plan            eligible work with kind, hash, slug, policy and reasons
publish <id>            plan one approved proposal; nothing is written
publish <id> --write    publish through the team wrapper, then verify by query
publish all [--write]   every eligible item that is not published yet (never overrides)
publish status [--verify]  local publish jobs; --verify re-reads the team brain
publish retry [--all]   retry jobs whose failure was believed temporary
publish withdraw <id>   mark a page for removal; the platform has no delete path
pull [text…]            read the team brain: excerpts for a query, or --list for recent pages
```

Config is resolved `builtin/defaults.json` < `~/.nebis/config.json` <
`<repo>/.nebis/config.json`; `N_TASKS`, `MIN_CONFIDENCE`, `SIGMA_MULTIPLIER`,
`MAX_PROPOSALS_PER_BATCH`, `MAX_SKILLS` and `AUTO_MERGE_MEMORY_ADD` (false by
default) are enforced. `schedule --emit` prints a unit and never installs one.

## Seeing the loop

`nebis analytics` answers "how much"; `nebis report` answers "where did it stop".
It prints the loop as one funnel — captured, learnable, reflected, gated, consumed —
then the refusals by *kind of no*: `expected` (measured, did not clear the bar),
`defect` (the evidence or the target does not line up) and `policy` (a structural
rule, which `--force` cannot carry). Pending proposals are judged by the same two
predicates `proposal accept` uses, so the report says what would happen now.

`nebis trace <ref>` follows one id end to end: the sessions a proposal cites (and
whether the queue still holds them), the ledger lines, the memory row or skill
body it became, and how often it was read. A link that retention removed is
printed as a gap naming the window, never as an empty stage.

`nebis report --write` renders the same payload into one self-contained HTML file
under `reports/` and prints its path: no script, no network, no external stylesheet,
so it opens in a meeting room that has neither the store nor a connection. `gc`
prunes those files after `REPORT_RETENTION_DAYS` like every other artifact, and it
is the only thing that removes them. The page is a rendering, not a second
computation — its numbers are the payload's, and its claims are escaped text.

`report`, `trace` and `explain` write their *sentences* in a language, and their
*codes* in one spelling forever: `--locale en|zh` picks the language of the
sentence beside a refusal (`evidence-not-observed` stays `evidence-not-observed`
in both), and without the flag the environment decides — `NEBIS_LANG`, then
`LC_ALL`, `LC_MESSAGES`, `LANG`, then English. The document says which language
it is in (`locale`), so a consumer never has to guess.

Neither command writes. `report --json` is `nebis.report` v1 and is deliberately
**not** mergeable: its detail is per-identity, which is what the team-level
aggregates exist to avoid. `gc --write` records what it prunes into
`stats/daily.jsonl` (counts, no identities), which is how a window older than the
retention horizon can still be described.

`--force` overrides the risk classification and the replay gate. It does **not**
override:

- a hash fence — `baseHash` after a human edited the body, or an `add` whose target
  now exists;
- `rule-tampering` — matched on the proposal's *target path* (`risk-rules.md`,
  `config.json`, `defaults.json`, `risk.mjs`, `cordis.patch.yml`), not on skill
  text, so a skill that documents `config.json` is not editing it;
- a structural refusal — a body over 256 KiB, with unusable frontmatter, or one
  that carries a `second-control-layer` (instructions addressed to its own
  reviewer, a pre-approval claim, or a quoted policy that pre-approves the change);
  these are format/shape rules, not judgement calls, so `--force` does not apply.

The merged proposal records `forced: true` and the `risk:`/`gate:` reasons it
overrode. `nebis --help` lists every command and option.

## Reading the team brain back

`nebis pull [words]` is a read-only look at the team brain, and it is read-only.
Through the platform's query wrapper the team brain answers with **chunks** — one
passage of a page, ranked by similarity, with no frontmatter — or, with `--list`,
with the most recently updated pages and no body at all. There is no wrapper
that returns a whole page, and asking for a known slug does not find it. So
`pull` prints what the team brain actually returned, each hit with its chunk
index and score, and says so in the output; it writes nothing to the store. A
hit is marked when it is a page this store published (`origin`, `local`), and
the exit status tells the four cases apart: `0` the team answered, `1` it was
not consulted / unreachable / unreadable, `2` a bad invocation.

Team knowledge does not enter the store — not memory, not a skill, not a
proposal. That is the direction (my knowledge into the team), not a missing
feature; a proposal would need session evidence a team page does not have.

## Publishing everything that is waiting

`nebis publish all` applies the same decision to every merged proposal: each one
the policy allows that has no job yet, or a retryable one, is published under its
own lock and verified by reading it back. `--write` is required, as it is for one
item. It never overrides anything — a job parked for a person, a page whose body
changed since it was published, a job file nobody can read and a policy refusal
are listed with their reason and left alone, and `--force` is refused — and an
item already recorded as `verified` is skipped rather than re-asked of the team.
One failure does not stop the rest; the exit status is the worst outcome in the
run (`0` verified, `1` retryable, `3` needs a person).

## Recording reads

`nebis usage skill <name> --session <id>` is what a person types when they read
a merged skill. Adapters cannot answer a scope question the way a person can, so
`--any-scope` records each name in whichever store holds it — the resolved scope
first, then the other — and reports the names that are in neither (`unknown`) or
not skill names (`invalid`) instead of refusing the whole call. The DSH adapter
uses it to record what the host actually loaded each turn, and passes `--tool`
and `--source plugin` so the row can count as adoption evidence: a read without
a source is excluded from Knowledge impact, and stays only in the read log.
`--source` accepts `plugin` or `agent` here; `native-hook` belongs to
`nebis hook` and exits 2, so a manual call cannot impersonate a host
observation.

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
