/**
 * P2: Offline Knowledge Effectiveness A/B Experiment Evaluator.
 *
 * Quantifies actual rework savings and fix-rate lift for paired Control
 * (no knowledge injected) vs Treatment (recalled knowledge injected) task
 * trials, with per-knowledge attribution (`effective` / `neutral` / `harmful`).
 *
 * Pure, deterministic, zero external dependencies.
 */

function round4(n) {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 0
}

/**
 * Evaluate paired Control vs Treatment trials.
 *
 * Each trial has shape:
 * {
 *   taskId: string,
 *   control:   { passed: boolean, reworkCount: number, tokens?: number },
 *   treatment: { passed: boolean, reworkCount: number, tokens?: number, knowledgeUsed?: string[] }
 * }
 */
export function evaluateKnowledgeAB(trials = []) {
  const valid = Array.isArray(trials)
    ? trials.filter((t) => t && typeof t.taskId === 'string' && t.control && t.treatment)
    : []
  const n = valid.length
  if (n === 0) {
    return {
      trials: 0,
      control: { fixRate: 0, meanRework: 0, totalRework: 0 },
      treatment: { fixRate: 0, meanRework: 0, totalRework: 0 },
      delta: { fixRateLift: 0, reworkSaved: 0, reworkReductionRate: 0, meanTokenOverhead: 0 },
      attribution: [],
    }
  }

  let ctrlPass = 0
  let treatPass = 0
  let ctrlRework = 0
  let treatRework = 0
  let tokenOverheadSum = 0
  const byKnowledge = new Map()

  for (const trial of valid) {
    const cPass = trial.control.passed === true ? 1 : 0
    const tPass = trial.treatment.passed === true ? 1 : 0
    const cRework = Math.max(0, Number(trial.control.reworkCount) || 0)
    const tRework = Math.max(0, Number(trial.treatment.reworkCount) || 0)
    const cTok = Math.max(0, Number(trial.control.tokens) || 0)
    const tTok = Math.max(0, Number(trial.treatment.tokens) || 0)

    ctrlPass += cPass
    treatPass += tPass
    ctrlRework += cRework
    treatRework += tRework
    tokenOverheadSum += tTok - cTok

    const used = Array.isArray(trial.treatment.knowledgeUsed)
      ? [...new Set(trial.treatment.knowledgeUsed.filter((k) => typeof k === 'string' && k.trim()))]
      : []
    for (const id of used) {
      if (!byKnowledge.has(id)) {
        byKnowledge.set(id, { id, trials: 0, ctrlPass: 0, treatPass: 0, ctrlRework: 0, treatRework: 0 })
      }
      const acc = byKnowledge.get(id)
      acc.trials += 1
      acc.ctrlPass += cPass
      acc.treatPass += tPass
      acc.ctrlRework += cRework
      acc.treatRework += tRework
    }
  }

  const controlFixRate = round4(ctrlPass / n)
  const treatmentFixRate = round4(treatPass / n)
  const reworkSaved = ctrlRework - treatRework
  const reworkReductionRate = ctrlRework > 0 ? round4(reworkSaved / ctrlRework) : 0

  const attribution = [...byKnowledge.values()]
    .map((acc) => {
      const fixRateLift = round4((acc.treatPass - acc.ctrlPass) / acc.trials)
      const saved = acc.ctrlRework - acc.treatRework
      let verdict = 'neutral'
      if (fixRateLift > 0 || (fixRateLift >= 0 && saved > 0)) verdict = 'effective'
      else if (fixRateLift < 0 || saved < 0) verdict = 'harmful'
      return {
        id: acc.id,
        trials: acc.trials,
        fixRateLift,
        reworkSaved: saved,
        verdict,
      }
    })
    .sort((a, b) => b.reworkSaved - a.reworkSaved || b.fixRateLift - a.fixRateLift || a.id.localeCompare(b.id))

  return {
    trials: n,
    control: { fixRate: controlFixRate, meanRework: round4(ctrlRework / n), totalRework: ctrlRework },
    treatment: { fixRate: treatmentFixRate, meanRework: round4(treatRework / n), totalRework: treatRework },
    delta: {
      fixRateLift: round4(treatmentFixRate - controlFixRate),
      reworkSaved,
      reworkReductionRate,
      meanTokenOverhead: round4(tokenOverheadSum / n),
    },
    attribution,
  }
}
