# nebis Offline Evaluation Benchmarks

Dev-time evaluation datasets and scripts for measuring core quality before and after changes. They are not a CLI command or package (kept outside `packages/cli/src/` per RFC-0002); the default E2E driver is a deterministic mock with no model or network calls.

## Suites

1. **Correction Detection (`benchmarks/eval-corrections.mjs`)**
   - Dataset: `benchmarks/corrections/dataset.jsonl` (240 anonymized CN/EN/mixed utterances).
   - Labels: `isCorrection`, `category` (`explicit` / `preference` / `instruction` / `negation` / `null`), `temporary`, `slice`.
   - Metrics: Precision, Recall, F1, Accuracy, Category Accuracy on TP, layered capture (`strict` vs loose `candidate`), Temporary-flag F1 (scoped to detected corrections: `looksLikeCorrection && isTemporaryCorrection`), per-slice breakdown, and top FP/FN list.
   - Main P/R uses loose `looksLikeCorrection` as the positive prediction; `strict` metrics use `isStrictCorrection`. Category accuracy is computed on TP rows that have a label.

2. **Recall Quality (`benchmarks/eval-recall.mjs`)**
   - Corpus: `benchmarks/recall/corpus.json` by default (12 memory rules + 4 skills, shared with `eval-e2e.mjs`); `benchmarks/recall/corpus-aliases.json` adds aliases for explicit alias-lift evaluation.
   - Queries: `benchmarks/recall/queries.jsonl` (48 queries across `lexical`, `synonym`, `bilingual`, `negative`).
   - Metrics: Recall@1, Recall@3, MRR, returned-item precision (`relevantReturned / totalReturned` on positive queries, with `avgReturnedOnPos`), False-Recall Rate on negative queries, and average recalled bytes/tokens.
   - `--corpus <path>` and `--queries <path>` override the default fixtures, e.g. `--corpus benchmarks/recall/corpus-aliases.json`. `benchmarks/run-all.mjs` reports both the `corpus.json` baseline and the `corpus-aliases.json` lift separately.

3. **E2E On/Off Comparison (`benchmarks/eval-e2e.mjs`)**
   - Tasks: `benchmarks/e2e/tasks.json` (10 deterministic tasks with `antiPattern` recurrence checks and `requiredPattern` pass checks).
   - Modes: `off` vs `on`, N runs per task in isolated temp workspaces. Both seed memory and skills from `benchmarks/recall/corpus.json` by default (overridable via `--corpus`, with memory `notWhen`/`keywords`/`aliases` preserved).
   - Scoring: pass = `requiredPattern` matches and `antiPattern` does not; recurrence is tracked separately. Tokens are estimated as UTF-8 bytes / 4. With mock ON, recalled tokens are added to input tokens.
   - Drivers:
     - `--driver mock` (default): deterministic offline driver for CI/baseline wiring only. Mock ON only emits the good answer when the expected rule is recalled, so its pass rate mirrors expected-rule recall and is not evidence of real effectiveness.
     - `--driver "<cmd>"`: external agent/LLM wrapper reading JSON from stdin and printing `{ "output": "...", "inputTokens": 0, "outputTokens": 0 }`. Payload: `{ mode, nebisEnabled, runIndex, task, recalledIds, recalledText, recalledTokens }`; `task` is redacted to `{ id, title, prompt }` so scoring fields (`expectedRuleId`, `antiPattern`, `requiredPattern`, `mockOffOutput`, `mockOnOutput`) never reach the driver. Use an independent model/agent for meaningful effectiveness evidence and record the driver command with the report.

## Running

```bash
# Run all offline baselines (report only; regression gates live in packages/cli/test/eval-benchmarks.mjs)
npm run eval:offline
node --test packages/cli/test/eval-benchmarks.mjs

# Individual suites with detailed error inspection
node benchmarks/eval-corrections.mjs --show-errors 15
node benchmarks/eval-recall.mjs --show-errors 15
node benchmarks/eval-e2e.mjs --runs 3 --driver mock
```
