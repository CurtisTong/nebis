# nebis Offline Evaluation Benchmarks

Dev-time evaluation datasets and scripts for measuring core quality before and after changes. They are not a CLI command or package (kept outside `packages/cli/src/` per RFC-0002); the default E2E driver is a deterministic mock with no model or network calls.

## Suites

1. **Correction Detection (`benchmarks/eval-corrections.mjs`)**
   - Imports the pure detection primitives from `packages/cli/dist/correction.js` (compiled from `packages/cli/src/correction.ts`, dependency-free leaf module, re-exported by `hook.ts`).
   - Dataset: `benchmarks/corrections/dataset.jsonl` (240 anonymized CN/EN/mixed utterances).
   - Labels: `isCorrection`, `category` (`explicit` / `preference` / `instruction` / `negation` / `null`), `temporary`, `slice`.
   - Metrics: Precision, Recall, F1, Accuracy, Category Accuracy on TP, layered capture (`strict` vs loose `candidate`), Temporary-flag F1 (scoped to detected corrections: `looksLikeCorrection && isTemporaryCorrection`), per-slice breakdown, and top FP/FN list.
   - Main P/R uses loose `looksLikeCorrection` as the positive prediction; `strict` metrics use `isStrictCorrection`. Category accuracy is computed on TP rows that have a label.

2. **Recall Quality & Effectiveness (`benchmarks/eval-recall.mjs`)**
   - Default corpus: `benchmarks/recall/corpus.json` (12 memory rules + 4 skills, shared with `eval-e2e.mjs`) + `benchmarks/recall/queries.jsonl` (48 queries across `lexical`, `synonym`, `bilingual`, `negative`); `benchmarks/recall/corpus-aliases.json` adds aliases for explicit alias-lift evaluation.
   - Effectiveness stress suite: `benchmarks/recall/corpus-effectiveness.json` (16 memory rules with `when`/`notWhen`/`applicability.paths`/distractor pairs + 4 skills) + `benchmarks/recall/queries-effectiveness.jsonl` (36 queries across `lexical`, `synonym`, `bilingual`, `path_scoped`, `not_when_guard`, `negative`, with `forbidden` distractor labels).
   - Metrics: Recall@1, Recall@3, MRR, nDCG@K, returned-item precision (`relevantReturned / totalReturned` on positive queries, with `avgReturnedOnPos`), False-Recall Rate on negative queries, Distractor Suppression Rate on `forbidden`-guarded queries, average recalled bytes/tokens, and p50/p95 CLI latency in ms.
   - P1-03 additions: `notWhen` exclusion, trailing `/**` directory matching, curated bilingual concept coverage, and weak-tail pruning. Before/after numbers and evidence boundaries are recorded in [docs/testing/recall-quality.zh-CN.md](../docs/testing/recall-quality.zh-CN.md).
   - `--corpus <path>` and `--queries <path>` override the default fixtures, e.g. `--corpus benchmarks/recall/corpus-effectiveness.json --queries benchmarks/recall/queries-effectiveness.jsonl`. `benchmarks/run-all.mjs` reports `suites.recall`, `suites.recallAliases`, and `suites.recallEffectiveness` separately.

3. **E2E On/Off Comparison (`benchmarks/eval-e2e.mjs`)**
   - Tasks: `benchmarks/e2e/tasks.json` (10 deterministic tasks with `antiPattern` recurrence checks and `requiredPattern` pass checks). Held-out fixtures: `benchmarks/e2e/holdout-tasks.json` (7 tasks) + `benchmarks/e2e/holdout-corpus.json`, disjoint from the default fixtures and secret-scanned; pass them with `--tasks` / `--corpus`.
   - Modes: `off` vs `on`, N runs per task in isolated temp workspaces. Both seed memory and skills from `benchmarks/recall/corpus.json` by default (overridable via `--corpus`, with memory `notWhen`/`keywords`/`aliases` preserved).
   - Scoring: pass = `requiredPattern` matches and `antiPattern` does not; recurrence is tracked separately. Tokens are estimated as UTF-8 bytes / 4. With mock ON, recalled tokens are added to input tokens.
   - Drivers:
     - `--driver mock` (default): deterministic offline driver for CI/baseline wiring only. Mock ON only emits the good answer when the expected rule is recalled, so its pass rate mirrors expected-rule recall and is not evidence of real effectiveness.
     - `--driver "<cmd>"`: external agent/LLM wrapper reading JSON from stdin and printing `{ "output": "...", "inputTokens": 0, "outputTokens": 0 }`. Payload: `{ mode, nebisEnabled, runIndex, task, recalledIds, recalledText, recalledTokens }`; `task` is redacted to `{ id, title, prompt }` so scoring fields (`expectedRuleId`, `antiPattern`, `requiredPattern`, `mockOffOutput`, `mockOnOutput`) never reach the driver. The command is split into argv and spawned without a shell (no command injection). `benchmarks/drivers/cli-driver.mjs` forwards stdin to `NEBIS_DRIVER_CMD` or runs a deterministic `--simulate-agent` protocol fixture. Use an independent model/agent for meaningful effectiveness evidence and record the driver command with the report.
     - **Causal validity label**: `causalValidity` is `mock-non-causal` for both `driver=mock` and any driver command containing `--simulate-agent` (such as the CLI simulator fixture), with a `mock-non-causal:` warning; only a non-mock, non-simulated driver is labeled `external-driver`. Simulator results exercise the protocol and are never causal proof.
   - **A/B attribution (`abAttribution`)**: paired OFF/ON trials per `(taskId, runIndex)` with `control`/`treatment` `{ passed, reworkCount, tokens }` and treatment `knowledgeUsed=recalledIds`. Metrics are counts/rates, not percentages: `trials`; `control` / `treatment` `fixRate` (`passed/trials`), `meanRework` (`totalRework/trials`), `totalRework`; `delta.fixRateLift` (`treatment.fixRate - control.fixRate`), `delta.reworkSaved` (`control.totalRework - treatment.totalRework`), `delta.reworkReductionRate` (`reworkSaved/control.totalRework`, 0 when no control rework), `delta.meanTokenOverhead` (mean `treatment.tokens - control.tokens`); per-knowledge `attribution[]` (`id`, `trials`, `fixRateLift`, `reworkSaved`, `verdict` = `effective` / `neutral` / `harmful`). Implemented in `benchmarks/eval-ab.mjs` (benchmark code stays outside `packages/cli/src/`).

4. **Knowledge A/B Attribution (`benchmarks/eval-ab.mjs`)**
   - Pure deterministic evaluator `evaluateKnowledgeAB(trials)` used by `eval-e2e.mjs`; remains benchmark-only and is not exported from the CLI kernel SDK or `--json` command surface.

5. **Three-Arm Task Effect Evaluation (`benchmarks/eval-task-effect.mjs`, SPEC-48)**
   - Deterministic, zero-dependency evaluator for `nebis-task-effect/v1` comparing `no-nebis`, `knowledge-only`, and `full-nebis` trials aligned by `taskId`.
   - Metrics per arm: `trials`, `passRate`, `repeatedErrorRate`, `meanHumanInterventions`, `medianDurationMs`, `p90DurationMs`, `meanTokens`, `securityRefusalRate`, `securityPrecision`, `falsePositiveBlockRate`, plus per-difficulty summaries (`byDifficulty`) and pairwise deltas (`knowledgeOnlyVsBaseline`, `fullNebisVsBaseline`, `fullNebisVsKnowledgeOnly`).
   - Controls: same-task `host`, `hostVersion`, `modelId`, and `taskDifficulty` mismatches mark `controls.confounded: true` and emit `confoundingIssues[]`; fewer than 5 paired trials per arm marks `controls.underpowered: true`. Verdicts use a deterministic one-sided Fisher exact test for pass rates and Welch's t test for continuous outcomes, with `significant-improvement`, `inconclusive`, `confounded`, and `regressed` labels.
   - Per-knowledge attribution classifies each `knowledgeUsed` id as `effective`, `neutral`, or `harmful` against paired baseline trials.
   - Sample dataset: `benchmarks/e2e/task-effect-sample.jsonl` (6 synthetic tasks across `easy` / `medium` / `hard`, 18 rows, all explicitly `evidenceClass: "synthetic-offline"`).
   - Runner: `scripts/run-task-effect-eval.mjs` (`npm run eval:task-effect -- --json` / `-- --markdown`; `--file <path.jsonl>` overrides the sample). The default sample is synthetic offline data, not real-task L3 evidence; real trials must carry `evidenceClass: "real-task-l3"` and record the matched model/host versions and raw trials.

## Unified report (`schema: 1`)

`benchmarks/run-all.mjs` emits a unified JSON report (0–100 percentage values):

- `suites.corrections`, `suites.recall` (with `bySlice.lexical|synonym|bilingual|negative` and per-slice `precision` / `falseRecallRate`), optional `suites.recallAliases`, and `suites.e2e` (`knowledgeFixRate`, `regressionRate`, `passRateOff`, `passRateOn`, `counts`, `driver`, `causalValidity`, `abAttribution`);
- `e2e` pairs each `(taskId, runIndex)` across OFF/ON: **Knowledge Fix Rate** = fixedOn / offFailing (`null` when `offFailing === 0`); **Regression Rate** = regressedOn / offPassing (`0` when `offPassing === 0`);
- `projects[]` runs the built-in multi-stack manifest (`benchmarks/projects/manifest.json`, `backend-api` + `web-ui`, each with at least 2 fix tasks and 2 regression-guard tasks);
- legacy top-level `corrections` / `recall` / `recallAliases` / `e2e` mirrors remain for existing scripts.

`baselineDiff` tracks `suites.recallEffectiveness` (`recallAt3`, `precision`, `falseRecallRate`, `distractorSuppressionRate`) alongside the baseline/alias recall metrics, so effectiveness regressions appear in the same diff and alerts table.

`baselineDiff.alerts` also emits `baseline-project-missing` (once per project, with its metric paths listed in `missing[]`) when the baseline contains a project absent from the current report; `--fail-on-regression` exits 1 for this alert too. Malformed baselines (`schema !== 1`, non-object `suites`, non-array `projects` or project entries) and malformed `--projects` manifests (duplicate task ids, invalid corpus entries) exit 2. `--markdown --baseline` prints the full `baselineDiff.metrics` delta table, missing metrics and the alerts table.

## Verification levels and baseline comparisons (P1-05)

`eval-e2e.mjs` reports `heldOut` and a `verification` overlay: `mock`/`--simulate-agent` → `not-claimed` (`mock-non-causal`); an external driver on the built-in default tasks → `not-claimed` (`tasks-not-marked-held-out`); an external independent driver on a held-out task set with ≥3 runs/task and recorded off/on counts → `L3` (`verified-effect`, `evidence.kind: "effect-benchmark"`). `run-all.mjs` always runs `driver: "mock"`; its top-level, `suites.e2e` and `e2e` mirror carry `verification` as `not-claimed (mock-non-causal)` and are never an L3 effect proof.

T0–T3 are gate/evidence tiers (T3 replay = L2 behavior), not L1–L3 proof levels. For real effect evidence use the holdout tasks with an external independent driver and record the driver command, task/corpus set, baseline/control (off) and treatment (on) results; see [Replay, verification levels and promotion](../docs/guides/replay-and-promotion.zh-CN.md). Reproducible mock baseline comparison:

```bash
node benchmarks/run-all.mjs --json --out baseline.json
node benchmarks/run-all.mjs --json --baseline baseline.json --fail-on-regression
```

```bash
# Run all baselines with multi-project comparison and unified schema
npm run eval:offline
node benchmarks/run-all.mjs --json --out offline-report.json

# Baseline diff + alerts; --fail-on-regression exits 1 when alerts exist
node benchmarks/run-all.mjs --json --baseline previous.json --fail-on-regression
node benchmarks/run-all.mjs --markdown --baseline previous.json

# Custom project manifest
node benchmarks/run-all.mjs --projects benchmarks/projects/manifest.json --markdown

# Individual suites with detailed error inspection
node benchmarks/eval-corrections.mjs --show-errors 15
node benchmarks/eval-recall.mjs --show-errors 15
node benchmarks/eval-e2e.mjs --runs 3 --driver mock
node benchmarks/eval-e2e.mjs --tasks benchmarks/e2e/holdout-tasks.json --corpus benchmarks/e2e/holdout-corpus.json --driver "node benchmarks/drivers/cli-driver.mjs"  # with NEBIS_DRIVER_CMD set to a real agent CLI
```

Benchmark CLI spawns go through `benchmarks/cli-runner.mjs`, which retries only host-side `spawnSync` `ETIMEDOUT` stalls (up to two additional attempts) and never retries real non-zero command failures; this keeps synthetic recall/effectiveness runs reproducible under transient scheduler pauses without changing scoring or thresholds.

Shared regression floors live in `benchmarks/gates.mjs` and are enforced by `scripts/check-eval-regression.mjs` (`npm run eval:gate`), `packages/cli/test/eval-benchmarks.mjs`, and `packages/cli/test/recall-effectiveness-benchmark.mjs`. They lock corrections P/R/F1, recall metrics (R@3 / MRR / nDCG@3 / precision / lexical slices / false recall), alias corpus lift, the recall-effectiveness stress suite (R@1/R@3, MRR, nDCG@3, precision, false recall, distractor suppression, path-scoped and notWhen slices), e2e fix rate ≥ 80 and regression rate `0`, and per-project fix rate ≥ 60 / false recall ≤ 20 / regression rate `0`, plus schema, multi-project, `recallEffectiveness` mirror and baseline alerts. These offline synthetic metrics are regression guards, not real-host or L3 causal evidence.
