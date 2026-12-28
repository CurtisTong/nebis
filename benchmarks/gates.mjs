/**
 * Shared offline evaluation floors for P1-03 recall quality gates.
 *
 * Kept in benchmark code (outside packages/cli/src) so the CI gate script and
 * benchmark tests agree on the same thresholds.
 */
export const EVAL_FLOORS = Object.freeze({
  corrections: Object.freeze({
    precision: 95,
    recall: 90,
    f1: 92,
  }),
  recall: Object.freeze({
    recallAt3: 95,
    mrr: 0.85,
    ndcgAt3: 0.88,
    precision: 62,
    lexicalRecallAt3: 95,
    lexicalPrecision: 60,
    falseRecallMax: 10,
  }),
  recallAliases: Object.freeze({
    recallAt3: 98,
    synonymRecallAt3: 98,
    bilingualRecallAt3: 98,
    ndcgAt3: 0.96,
    falseRecallMax: 10,
  }),
  recallEffectiveness: Object.freeze({
    recallAt1: 90,
    recallAt3: 95,
    mrr: 0.93,
    ndcgAt3: 0.93,
    precision: 85,
    falseRecallMax: 10,
    distractorSuppressionRate: 95,
    pathScopedRecallAt3: 90,
    notWhenGuardRecallAt3: 90,
  }),
  e2e: Object.freeze({
    expectedRuleRecallRate: 85,
    passRateOn: 85,
    recurrenceRateMax: 15,
    knowledgeFixRate: 80,
    regressionRate: 0,
  }),
  project: Object.freeze({
    knowledgeFixRate: 60,
    regressionRate: 0,
    falseRecallMax: 20,
  }),
})
