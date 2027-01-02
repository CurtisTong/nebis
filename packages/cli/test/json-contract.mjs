/**
 * The machine-readable output contract.
 *
 * `--json` output is an interface: scripts depend on these keys, and removing or
 * renaming one breaks them silently — nothing in the kernel can tell that a
 * consumer existed. So every command's shape is written down here and asserted by
 * the smoke suite. Adding a key is fine, but it has to be added here first, which
 * is the moment to ask whether it belongs.
 *
 *   required — present in every successful response
 *   allowed  — every key that response may carry
 *   probes   — the nested types a renderer reads (report, trace, explain)
 *
 * `emit` produces the response the check runs against. It takes a prepared `env`
 * (a store with one skill, one merged memory entry and one completed replay run)
 * and the `run` helper.
 *
 * The probes exist because the first two only look at the top level of a
 * document: `warnings: 3`, a `byCode` row whose `tone` was dropped, and a `veto`
 * that lost `settles` all passed the key check and then blanked a row in the
 * panel. A probe is `[path, kind]`:
 *
 *   path  dot-separated. A segment ending in `[]` means "for every element":
 *         `gate.pending.rows[].veto.code`.
 *   kind  string | number | boolean | object | array | string[] | number[], plus
 *         `enum:a|b|c`, with `|null` appended where the kernel answers "unknown"
 *         on purpose (an empty store, a proposal that would pass).
 *
 * A probe whose parent is `null` is skipped, not failed: the `object|null` probe
 * on that parent is what pins that answer down. `probePayload` is its only
 * reader.
 */

/* The two enums that come from `refusal.mjs`. Spelled once each: a probe that
 * names a category by hand is a third copy of a table, and it would go stale
 * the run after the table grew. */
const CATEGORY = 'enum:quality|manual|evidence|stale|malformed|repeat|policy|budget|unrecorded|unknown'
const TONE = 'enum:expected|defect|policy|unknown'

const skillAuditKeys = ['scope', 'mode', 'window', 'summary', 'skills', 'overlaps', 'recommendations', 'warnings', 'note']
const skillAudit = { required: skillAuditKeys, allowed: skillAuditKeys, probes: [['summary.total', 'number'], ['overlaps', 'array']] }

const TRUST_ENUMS = {
  scope: 'enum:team|project|user|builtin',
  status: 'enum:published|deprecated|revoked|invalid',
  admission: 'enum:admitted|denied|excluded|unknown|not-applicable',
  signature: 'enum:verified|failed|not-required|unknown|not-applicable',
  digest: 'enum:matched|mismatched|missing|not-required|unknown|not-applicable',
  policy: 'enum:allowed|denied|unknown|not-applicable',
  frontmatter: 'enum:valid|invalid|unknown|not-applicable',
  declaration: 'enum:mapped|partially-mapped|invalid|unknown|not-applicable',
}

const trustReportProbes = (prefix) => [
  [`${prefix}.schema`, 'number'],
  [`${prefix}.ok`, 'boolean'],
  [`${prefix}.source.kind`, 'enum:team|store'],
  [`${prefix}.source.usable`, 'boolean'],
  [`${prefix}.source.problems`, 'array'],
  [`${prefix}.summary.total`, 'number'],
  [`${prefix}.summary.admitted`, 'number'],
  [`${prefix}.summary.denied`, 'number'],
  [`${prefix}.summary.excluded`, 'number'],
  [`${prefix}.summary.unknown`, 'number'],
  [`${prefix}.summary.notApplicable`, 'number'],
  [`${prefix}.summary.withStaticFindings`, 'number'],
  [`${prefix}.skills[].skill`, 'string'],
  [`${prefix}.skills[].scope`, TRUST_ENUMS.scope],
  [`${prefix}.skills[].status`, TRUST_ENUMS.status],
  [`${prefix}.skills[].admission`, TRUST_ENUMS.admission],
  [`${prefix}.skills[].checks.releaseSignature`, TRUST_ENUMS.signature],
  [`${prefix}.skills[].checks.digest`, TRUST_ENUMS.digest],
  [`${prefix}.skills[].checks.policy`, TRUST_ENUMS.policy],
  [`${prefix}.skills[].checks.frontmatter`, TRUST_ENUMS.frontmatter],
  [`${prefix}.skills[].checks.staticFindings`, 'array'],
  [`${prefix}.skills[].checks.staticFindings[].code`, 'string'],
  [`${prefix}.skills[].checks.staticFindings[].severity`, 'enum:high|medium|low'],
  [`${prefix}.skills[].checks.staticFindings[].source`, 'enum:heuristic'],
  [`${prefix}.skills[].checks.runtimeConformance`, 'enum:unobserved|observed-conformant|observed-violation'],
  [`${prefix}.enforcementTier`, 'enum:tier0-admission-only|tier1-host-native|tier2-compiled-backends'],
  [`${prefix}.skills[].declarations.status`, TRUST_ENUMS.declaration],
  [`${prefix}.skills[].exemptions`, 'array'],
  [`${prefix}.skills[].reasons`, 'array'],
  [`${prefix}.skills[].quarantined`, 'boolean'],
  [`${prefix}.skills[].runtimeViolations`, 'array'],
  [`${prefix}.skills[].advisoryFindings`, 'array'],
]

const HANDLINESS = 'enum:healthy|degraded|unobserved|blocked'
const OBSERVABILITY_DIMENSION_PROBES = (prefix) =>
  ['agentConnection', 'hookTrigger', 'eventCapture', 'knowledgeInjection', 'policyEnforcement', 'ledgerIntegrity'].flatMap((key) => [
    [`${prefix}.dimensions.${key}.status`, HANDLINESS],
    [`${prefix}.dimensions.${key}.code`, 'string'],
    [`${prefix}.dimensions.${key}.summary`, 'string'],
    [`${prefix}.dimensions.${key}.metrics`, 'object'],
    [`${prefix}.dimensions.${key}.nextCommand`, 'string|null'],
  ])
const observabilityProbes = [
  ['observability.schema', 'enum:nebis-health/v1'],
  ['observability.scope', 'string'],
  ['observability.generatedAt', 'string'],
  ['observability.overallHealth', HANDLINESS],
  ['observability.nextActions', 'array'],
  ['observability.nextActions[].dimension', 'string'],
  ['observability.nextActions[].code', 'string'],
  ['observability.nextActions[].command', 'string'],
  ...OBSERVABILITY_DIMENSION_PROBES('observability'),
]

const skillAdmissionsProbes = [
  ['schema', 'number'],
  ['source.scope', 'string'],
  ['source.file', 'string'],
  ['source.sha256', 'string|null'],
  ['source.eventsScanned', 'number'],
  ['source.admissionEvents', 'number'],
  ['source.outsideWindow', 'number'],
  ['window.days', 'number'],
  ['window.since', 'string'],
  ['window.until', 'string'],
  ['summary.events', 'number'],
  ['summary.admitted', 'number'],
  ['summary.denied', 'number'],
  ['summary.excluded', 'number'],
  ['summary.unknown', 'number'],
  ['summary.decisions', 'number'],
  ['summary.skills', 'number'],
  ['summary.exemptedDecisions', 'number'],
  ['events', 'array'],
  ['bySkill', 'array'],
  ['warnings', 'array'],
]

export const JSON_CONTRACT = {
  'skills audit': skillAudit,
  'skills overlap': skillAudit,
  'skills optimize': skillAudit,
  today: {
    required: ['scope', 'window', 'proposals', 'proposalIds', 'corrections', 'retireSuggestions', 'freshness', 'priority', 'reflection', 'actions', 'warnings'],
    allowed: ['scope', 'window', 'proposals', 'proposalIds', 'corrections', 'retireSuggestions', 'freshness', 'priority', 'reflection', 'actions', 'warnings'],
    probes: [['proposals', 'number'], ['proposalIds', 'string[]'], ['corrections', 'number'], ['retireSuggestions', 'number'],
      ['freshness.stale', 'number'], ['freshness.expired', 'number'], ['freshness.expiringSoon', 'number'],
      ['freshness.retirementCandidates', 'number'], ['freshness.commands', 'string[]'], ['priority', 'array'],
      ['reflection.due', 'boolean'], ['reflection.batchId', 'string|null'], ['reflection.records', 'number'], ['reflection.learnableInWindow', 'number'],
      ['reflection.reflectWouldOpen', 'boolean'], ['actions', 'array'], ['warnings', 'string[]']],
  },
  knowledge: {
    required: ['scope', 'window', 'issues', 'versions', 'workflows', 'retireSuggestions', 'priority', 'priorityTotal', 'truncated', 'governance', 'warnings', 'note'],
    allowed: ['scope', 'window', 'issues', 'versions', 'workflows', 'retireSuggestions', 'priority', 'priorityTotal', 'truncated', 'governance', 'warnings', 'note'],
    probes: [['issues', 'array'], ['versions', 'array'], ['workflows', 'array'], ['retireSuggestions', 'array'], ['priority', 'array'], ['priorityTotal', 'number'], ['truncated', 'boolean'],
      ['governance.items', 'array'], ['governance.items[].kind', 'enum:negative|conflict|expired|duplicate|stale|uncertain'],
      ['governance.items[].action', 'enum:merge|revise|archive|inspect|demote|pause|resume'],
      ['governance.items[].ids', 'string[]'], ['governance.items[].knowledgeStates', 'object'],
      ['versions[].decay', 'object'], ['versions[].decay.status', 'enum:healthy|warning|retire-recommended'],
      ['versions[].decay.reasonCodes', 'string[]'], ['versions[].decay.scopeWarnings', 'string[]']],
  },
  stale: {
    required: ['scope', 'window', 'checked', 'total', 'items', 'warnings', 'note'],
    allowed: ['scope', 'window', 'checked', 'total', 'items', 'warnings', 'note'],
    probes: [['items', 'array'],
      ['items[].freshnessState', 'enum:fresh|aging|stale|expired'],
      ['items[].recommendedAction', 'enum:renew|archive|review']],
  },
  corrections: {
    required: ['scope', 'project', 'candidates', 'rules', 'ignored', 'ignoredItems', 'warnings'],
    allowed: ['scope', 'project', 'candidates', 'rules', 'ignored', 'ignoredItems', 'warnings'],
    probes: [['candidates', 'array'], ['rules', 'array'], ['ignored', 'number'], ['ignoredItems', 'array'],
      ['candidates[].itemId', 'string'], ['candidates[].feedbackKind', 'enum:correction'],
      ['rules[].itemId', 'string'], ['ignoredItems[].itemId', 'string'], ['ignoredItems[].feedbackKind', 'enum:rejection']],
  },
  patterns: {
    required: ['scope', 'window', 'total', 'groups', 'warnings', 'note'],
    allowed: ['scope', 'window', 'total', 'groups', 'warnings', 'note'],
    probes: [['groups', 'array']],
  },
  demo: {
    required: ['format', 'formatVersion', 'example', 'locale', 'steps', 'report', 'cleaned'],
    allowed: ['format', 'formatVersion', 'example', 'locale', 'steps', 'report', 'cleaned'],
    probes: [['steps', 'array']],
  },
  init: {
    required: ['created', 'root', 'scope'],
    allowed: ['created', 'root', 'scope', 'preset', 'warnings'],
    probes: [['warnings', 'array']],
  },
  record: {
    required: ['queued', 'scope', 'counter', 'reflect', 'reason'],
    allowed: ['queued', 'scope', 'counter', 'reflect', 'reason', 'batch', 'summary', 'warnings', 'reflectionDue'],
  },
  hook: {
    // A skipped hook is still a successful response: `queued: false` plus why.
    required: ['queued', 'reason'],
    allowed: ['queued', 'reason', 'scope', 'counter', 'reflect', 'batch', 'summary', 'warnings', 'reflectionDue'],
  },
  // Nested `tokens.retentionDays` and `usage.retentionDays` both name the queue/log
  // retention; `audit.windowDays` is audit's own T+N window. The contract covers
  // top-level keys, so this note is where the nested distinction is recorded.
  // `reflectionDue` is "a batch is open"; `reflectWouldOpen`/`learnableInWindow` are
  // what the *scheduled* `nebis reflect` will do, which it decides by a different
  // rule (any learnable record in the window, not the N_TASKS counter).
  status: {
    required: [
      'version', 'activeScope', 'scopes', 'counter', 'counters', 'reflectionDue',
      'reflectWouldOpen', 'learnableInWindow', 'lifecycle', 'config', 'team', 'observability',
    ],
    allowed: [
      'version', 'activeScope', 'scopes', 'counter', 'counters', 'reflectionDue',
      'reflectWouldOpen', 'learnableInWindow', 'lifecycle', 'team', 'securityControlPlane',
      'observability', 'batch', 'config', 'configErrors', 'configWarnings', 'configTiers', 'basicConfigKeys',
    ],
    // `scopes[].knowledgeStates` (SPEC-19) is nested under `scopes`, which is
    // already allowed; `lifecycle` is the additive P1-02 stage summary and
    // next-step hint layer.
    probes: [
      ['scopes[].channels', 'object'],
      ['scopes[].channels.capture.captured', 'number'],
      ['scopes[].channels.capture.dropped', 'number'],
      ['scopes[].channels.capture.total', 'number'],
      ['scopes[].channels.capture.successRate', 'number|null'],
      ['scopes[].channels.recall.sessionsWithCapture', 'number'],
      ['scopes[].channels.recall.sessionsWithRecall', 'number'],
      ['scopes[].channels.recall.usageEvents', 'number'],
      ['scopes[].channels.recall.injectionRate', 'number|null'],
      ['lifecycle.stages.capture.recorded', 'number'],
      ['lifecycle.stages.reflect.due', 'boolean'],
      ['lifecycle.stages.propose.pending', 'number'],
      ['lifecycle.stages.verify.pending', 'number'],
      ['lifecycle.stages.verify.levels.L1', 'number'],
      ['lifecycle.stages.verify.levels.L2', 'number'],
      ['lifecycle.stages.review.pending', 'number'],
      ['lifecycle.stages.recall.activeMemory', 'number'],
      ['lifecycle.nextActions', 'array'],
      ['lifecycle.coreWorkflow', 'array'],
      ['lifecycle.coreWorkflow[].stage', 'enum:init|doctor|work|review|improve'],
      ['lifecycle.coreWorkflow[].command', 'string'],
      ['configTiers.SECURITY_PRESET', 'enum:basic'],
      ['basicConfigKeys', 'string[]'],
      ['securityControlPlane.preset', 'string'],
      ['securityControlPlane.enforcementTier', 'string'],
      ['securityControlPlane.pinnedSkills', 'number'],
      ['securityControlPlane.quarantinedSkills', 'number'],
      ...observabilityProbes,
    ],
  },
  doctor: {
    required: ['kernel', 'adapters', 'defects', 'problems', 'budget', 'reflectionDue', 'team', 'observability', 'ledgerReconciliation', 'staleExports'],
    allowed: ['kernel', 'adapters', 'defects', 'diagnostics', 'problems', 'budget', 'reflectionDue', 'batch', 'queueByTool', 'team', 'skillTrust', 'observability', 'ledgerReconciliation', 'staleExports'],
    probes: [
      ['ledgerReconciliation.project.ok', 'boolean'],
      ['ledgerReconciliation.project.mismatches', 'array'],
      ['defects.ledgerReconciliation', 'array'],
      ['staleExports.revokedLinks', 'array'],
      ['staleExports.revokedPacks', 'array'],
      ['staleExports.hostCacheWarning', 'string|null'],
      ...observabilityProbes,
    ],
  },
  'doctor --skills': {
    required: ['kernel', 'adapters', 'defects', 'problems', 'budget', 'reflectionDue', 'team', 'observability', 'skillTrust', 'ledgerReconciliation', 'staleExports'],
    allowed: ['kernel', 'adapters', 'defects', 'diagnostics', 'problems', 'budget', 'reflectionDue', 'batch', 'queueByTool', 'team', 'observability', 'skillTrust', 'ledgerReconciliation', 'staleExports'],
    probes: [
      ['skillTrust.schema', 'number'],
      ['skillTrust.ok', 'boolean'],
      ['skillTrust.generatedAt', 'string'],
      ['skillTrust.enforcementTier', 'enum:tier0-admission-only|tier1-host-native|tier2-compiled-backends'],
      ['skillTrust.team', 'object|null'],
      ['skillTrust.local', 'array'],
      ['ledgerReconciliation.project.ok', 'boolean'],
      ['ledgerReconciliation.project.mismatches', 'array'],
      ['defects.ledgerReconciliation', 'array'],
      ['staleExports.revokedLinks', 'array'],
      ['staleExports.revokedPacks', 'array'],
      ['staleExports.hostCacheWarning', 'string|null'],
      ...trustReportProbes('skillTrust.team'),
      ...trustReportProbes('skillTrust.local[]'),
      ...observabilityProbes,
    ],
  },
  skills: { array: true, required: ['scope', 'skills', 'notes', 'tiers'], allowed: ['scope', 'skills', 'notes', 'tiers'] },
  adapters: {
    array: true,
    required: ['id', 'label', 'tier', 'source', 'mechanism', 'version', 'verification', 'verified', 'gaps'],
    allowed: [
      'id', 'label', 'supportLevel', 'supportLabel', 'supportLabelZh', 'tier', 'capabilityLevel', 'capabilities',
      'capabilityMatrix', 'degradation', 'source', 'mechanism', 'version', 'package', 'resume',
      'verification', 'verified', 'verifiedOn', 'testedVersion', 'testedAt', 'supportEvidence', 'gaps', 'autoRecall',
    ],
  },
  versions: { required: ['versions', 'foreign'], allowed: ['versions', 'foreign'] },
  'versions --restore': { required: ['name', 'hash', 'skill'], allowed: ['name', 'hash', 'skill'] },
  // `scope` on a proposal is the *kind* of change (skill/memory); `storeScope` is
  // the store it lives in. Both are present so the two can never be confused.
  propose: {
    required: ['id', 'scope', 'storeScope', 'action', 'target', 'claim', 'confidence', 'risk', 'status', 'evidence', 'knowledgeState'],
    allowed: [
      'id', 'scope', 'storeScope', 'action', 'target', 'claim', 'confidence', 'risk', 'status', 'evidence',
      'ts', 'baseHash', 'escalate', 'duplicates', 'nearDuplicates', 'revives', 'repeatRejected', 'aliases', 'applicability', 'related',
      'knowledgeState',
      // SPEC-24: evidence snapshot/digest are frozen with the proposal, and the
      // store-scope evidence status is surfaced beside the projection.
      'evidenceSnapshot', 'evidenceDigest', 'evidenceStatusAtPropose', 'evidenceStatus',
    ],
    probes: [
      ['knowledgeState.state', 'enum:Captured|Proposed|Active|Expiring|Paused|Archived|Revoked'],
      ['knowledgeState.verification.level', 'enum:L1|L2|L3|unverified|not-applicable'],
      ['knowledgeState.verification.verified', 'boolean'],
      ['knowledgeState.verification.evidence.kind', 'enum:before-after|replay|observed-evidence|none|not-applicable'],
    ],
  },
  // `notes` is always present (an empty array when there is nothing to say), so
  // it is part of the shape a script can rely on rather than an occasional key.
  'proposal list': {
    required: ['storeScope', 'pending', 'merged', 'rejected', 'rolledBack', 'knowledgeStates', 'elsewhere', 'unreadable', 'notes'],
    allowed: ['storeScope', 'pending', 'merged', 'rejected', 'rolledBack', 'knowledgeStates', 'elsewhere', 'unreadable', 'notes'],
    probes: [['knowledgeStates', 'object'], ['knowledgeStates.Proposed', 'number'], ['knowledgeStates.Active', 'number']],
  },
  // `measured` is the commands the cited replay run executed. The gate proves a
  // body was present, not that the commands read it, so the commands are part of
  // what a reviewer has to see; absent when the proposal cites no readable run.
  'proposal show': {
    required: ['bucket', 'storeScope', 'proposal', 'knowledgeState'],
    allowed: [
      'bucket', 'storeScope', 'proposal', 'knowledgeState', 'measured', 'evidenceProvenance', 'evidenceTrust',
      'notes', 'verificationRequired', 'verificationStatus', 'related',
      // SPEC-24: live revalidation and evidence availability.
      'evidenceStatus', 'evidenceIncomplete', 'evidenceLegacy', 'riskAtPropose', 'riskNow', 'vetoes', 'wouldMerge',
      'wouldRefuse', 'runMissing',
      'liveState', 'liveHash', 'superseded', 'replayRunMissing',
    ],
    probes: [
      ['verificationStatus.status', 'string'],
      ['verificationStatus.level', 'enum:behavioral|structural|unverified|not-applicable'],
      ['verificationStatus.verificationLevel', 'enum:L1|L2|L3|unverified|not-applicable'],
      ['verificationStatus.verified', 'boolean'],
      ['verificationStatus.label', 'string'],
      ['verificationStatus.boundary', 'string'],
      ['verificationStatus.evidence.kind', 'enum:before-after|replay|observed-evidence|none|not-applicable'],
      ['knowledgeState.state', 'enum:Captured|Proposed|Active|Expiring|Paused|Archived|Revoked'],
      ['knowledgeState.verification.level', 'enum:L1|L2|L3|unverified|not-applicable'],
      ['knowledgeState.verification.verified', 'boolean'],
      ['knowledgeState.verification.evidence.kind', 'enum:before-after|replay|observed-evidence|none|not-applicable'],
      ['evidenceTrust.highest', 'enum:unseen|agent-claim|host-hook|user-confirmed|replay-measured'],
      ['evidenceTrust.schema', 'number'],
      ['wouldRefuse', 'boolean'],
      ['runMissing', 'boolean'],
    ],
  },
  // SPEC-24: the digest check against the ledger. `status`/`evidenceDigestStatus`
  // are `ok`, `legacy` (old proposal with no digest) or `mismatch`.
  'proposal verify': {
    required: ['id', 'bucket', 'status', 'proposalDigest', 'ledgerDigest', 'evidenceDigest', 'evidenceDigestStatus'],
    allowed: ['id', 'bucket', 'status', 'proposalDigest', 'ledgerDigest', 'evidenceDigest', 'evidenceDigestStatus'],
    probes: [
      ['status', 'enum:ok|legacy|mismatch'],
      ['evidenceDigestStatus', 'enum:ok|legacy|mismatch'],
    ],
  },
  'proposal accept': {
    required: ['id', 'applied', 'risk'],
    allowed: ['id', 'applied', 'risk', 'memoryRefreshed', 'rollbackWarning', 'shadowWarning'],
  },
  // `ledger` is what the append-only ledger remembers about replay runs, which is
  // the only history that survives `REPLAY_RETENTION_DAYS`; `pruned` is how much
  // of it `replay/runs/` no longer covers. `null` ledger = an unreadable ledger,
  // and then `pruned` is null too rather than a number that was not measured.
  replay: {
    required: ['tasks', 'runs', 'ledger', 'pruned', 'unreadable'],
    allowed: ['tasks', 'runs', 'ledger', 'pruned', 'unreadable'],
    probes: [
      ['tasks', 'array'],
      ['runs', 'array'],
      ['ledger', 'object|null'],
      ['ledger.runs', 'number'],
      ['ledger.unplaced', 'number'],
      ['ledger.measurements[].runs', 'number'],
      ['ledger.measurements[].taskHash', 'string'],
      ['ledger.measurements[].candidateHash', 'string|null'],
      ['ledger.measurements[].targetHash', 'string|null'],
      ['pruned', 'number|null'],
      ['runs[].verification.level', 'enum:L2|unverified'],
      ['runs[].verification.evidence.kind', 'enum:replay-run'],
    ],
  },
  // The starter cards are a different payload from the listing: `--examples`
  // prints the bundled cards and never touches the store.
  'replay --examples': { required: ['examples'], allowed: ['examples'] },
  'replay run': {
    required: [
      'id', 'task', 'target', 'verdict', 'score', 'sigma', 'candidateHash',
      'baseline', 'candidate', 'runs', 'started', 'finished',
    ],
    allowed: [
      'id', 'task', 'target', 'verdict', 'score', 'sigma', 'sigmaBaseline', 'sigmaCandidate',
      'baseline', 'candidate', 'runs', 'runsRequested', 'runsOverridden',
      'runsExecuted', 'runsSucceeded', 'runsFailed', 'runsTimedOut', 'runsSkipped',
      'effectivePolicy', 'effectivePolicyHash',
      'started', 'finished',
      'cwd', 'warnings', 'parseErrors', 'delta', 'targetHash', 'candidateHash', 'passes',
      'taskHash', 'env', 'executor', 'evidence', 'se', 'ci', 'runOrder', 'environment', 'environmentHash', 'minEffect',
      'scoreSpec', 'contract', 'verification',
      'runDigest', 'taskDigest', 'candidateDigest', 'baselineDigest', 'inputDigestBefore', 'inputDigestAfter',
      'hashAlgo', 'hashLength',
      'orderSeed', 'minPassDelta', 'sigmaMultiplier', 'evaluator', 'test', 'robust', 'outliers',
      'stateChanged', 'stateContaminated', 'sampleIsolation', 'workdirDigest',
    ],
    probes: [
      ['verification.level', 'enum:L2|unverified'],
      ['verification.status', 'enum:behavioral|unverified'],
      ['verification.evidence.kind', 'enum:replay-run'],
      ['verification.evidence.runId', 'string'],
    ],
  },
  // `unmanagedReports`: directories in reports/ are outside the retention window,
  // because gc removes files and never a tree a tool manages.
  // `stats` is what the pruned files held: `planned` rows were worth recording,
  // `recorded` of them were written. A gap between the two is a store whose report
  // will under-count, so the two numbers stay separate instead of one "ok".
  gc: {
    required: ['dryRun', 'scope', 'plans', 'counts', 'removed', 'failed', 'warnings', 'unmanagedReports', 'stats', 'usage'],
    allowed: [
      'dryRun', 'scope', 'plans', 'counts', 'removed', 'failed', 'warnings',
      'usage', 'unmanagedReports', 'stats', 'pinned',
    ],
  },
  // The funnel: four stages, the gate's refusals, and the honesty blocks
  // (`coverage`, `history`, `warnings`) that keep a pruned window from reading as
  // an empty one. `mergeable: false` is part of the payload because its detail is
  // per-identity and must never be unioned with another machine's.
  // The types a renderer reads. Key names alone let `warnings: 3` and a `byCode`
  // row without a `tone` through; both then render as a blank or a throw.
  report: {
    probes: [
      ['warnings', 'string[]'],
      ['locale', 'string'],
      ['coverage.queue.complete', 'boolean|null'],
      ['coverage.queue.days', 'number'],
      ['coverage.queue.firstDay', 'string|null'],
      ['coverage.usage.complete', 'boolean|null'],
      ['coverage.batches.complete', 'boolean|null'],
      ['coverage.stats.rows', 'number'],
      ['capture.records', 'number'],
      ['capture.learnable', 'number'],
      ['capture.malformed', 'number'],
      ['capture.learnableRate', 'number'],
      ['capture.signals', 'object'],
      ['capture.corrections', 'object'],
      ['capture.byTool[].tool', 'string'],
      ['capture.byTool[].records', 'number'],
      ['capture.byTool[].failed', 'number'],
      ['capture.byTool[].corrections', 'number'],
      ['capture.dropped.total', 'number'],
      ['capture.dropped.byReason', 'object'],
      ['reflection.batches.closed', 'number'],
      ['reflection.batches.productive', 'number'],
      ['reflection.batches.empty', 'number'],
      ['reflection.batches.undecided', 'number'],
      ['reflection.batches.unreadable', 'number'],
      ['reflection.proposalsFiled', 'number'],
      ['reflection.proposalsPerBatch', 'number|null'],
      ['reflection.batch', 'object|null'],
      ['reflection.batch.id', 'string'],
      ['reflection.batch.created', 'string'],
      ['reflection.batch.records', 'number'],
      ['reflection.batch.attempts', 'number'],
      ['reflection.batch.lastAttempt', 'string|null'],
      ['reflection.batch.ageHours', 'number|null'],
      ['reflection.batch.produced', 'number|null'],
      ['reflection.batch.producedUnknown', 'number|null'],
      ['gate.filed', 'number'],
      ['gate.merged.total', 'number'],
      ['gate.merged.forced', 'number'],
      ['gate.merged.autoMerged', 'number'],
      ['gate.merged.acceptRate', 'number|null'],
      ['gate.rejected.total', 'number'],
      ['gate.rejected.unclassified', 'number'],
      ['gate.rejected.byCode[].code', 'string'],
      ['gate.rejected.byCode[].category', CATEGORY],
      ['gate.rejected.byCode[].tone', TONE],
      ['gate.rejected.byCode[].count', 'number'],
      ['gate.rejected.byCode[].lastAt', 'string|null'],
      ['gate.rejected.byCode[].example', 'string|null'],
      ['gate.rejected.byCode[].advice', 'string|null'],
    ['gate.rejected.byCode[].label', 'string'],
      ['gate.rejected.byCategory[].category', CATEGORY],
      ['gate.rejected.byCategory[].tone', TONE],
      ['gate.rejected.byCategory[].count', 'number'],
      ['gate.rolledBack.total', 'number'],
      ['gate.pending.total', 'number'],
      ['gate.pending.wouldPass', 'number'],
      ['gate.pending.refused', 'number'],
      ['gate.pending.oldestDays', 'number'],
      ['gate.pending.rows[].id', 'string'],
      ['gate.pending.rows[].ageDays', 'number|null'],
      ['gate.pending.rows[].confidence', 'string|null'],
      ['gate.pending.rows[].veto', 'object|null'],
      ['gate.pending.rows[].veto.type', 'enum:risk|gate|target|rule|unreadable'],
      ['gate.pending.rows[].veto.settles', 'boolean'],
      ['gate.pending.rows[].veto.code', 'string'],
      ['gate.pending.rows[].veto.category', CATEGORY],
      ['gate.pending.rows[].veto.tone', TONE],
      ['gate.pending.rows[].veto.detail', 'string'],
      ['gate.pending.rows[].veto.advice', 'string|null'],
      ['gate.recent.total', 'number'],
      ['gate.recent.truncated', 'boolean'],
      ['gate.recent.more', 'number'],
      ['gate.recent.rows[].bucket', 'enum:merged|rejected|rolled_back'],
      ['gate.recent.rows[].at', 'string|null'],
      ['gate.recent.rows[].forced', 'boolean'],
      ['gate.recent.rows[].autoMerged', 'boolean'],
      ['gate.recent.rows[].code', 'string|null'],
    ['gate.recent.rows[].category', CATEGORY + '|null'],
      ['gate.recent.rows[].tone', TONE + '|null'],
      ['gate.recent.rows[].reasonSource', 'enum:human|kernel|null'],
      ['consumption.skills.total', 'number'],
      ['consumption.skills.read', 'number'],
      ['consumption.skills.names', 'string[]'],
      ['consumption.skills.neverRead', 'string[]'],
      ['consumption.reads.all', 'number'],
      ['consumption.reads.byKind', 'object'],
      ['consumption.memory.active', 'number'],
      ['history.days', 'number'],
      ['history.rows', 'number'],
      ...observabilityProbes,
    ],
    required: [
      'format', 'formatVersion', 'mergeable', 'generatedAt', 'kernel', 'machine', 'project',
      'store', 'locale', 'days', 'since', 'retention', 'coverage', 'capture', 'reflection', 'gate',
      'consumption', 'history', 'observability', 'warnings',
    ],
    allowed: [
      'format', 'formatVersion', 'mergeable', 'generatedAt', 'kernel', 'machine', 'project',
      'store', 'locale', 'days', 'since', 'retention', 'coverage', 'capture', 'reflection', 'gate',
      'consumption', 'history', 'observability', 'warnings', 'skillAdmissions', 'provenance', 'provenanceEnvelope', 'sbom',
    ],
  },
  // One ref, resolved to one kind. The kind-specific payload is additive, so the
  // envelope is what a script can rely on for every ref.
  // `gaps` and `warnings` are the two channels a renderer prints word for word,
  // and one of them once shipped as a list of single characters. `refusal` is the
  // one object a settled proposal carries.
  trace: {
    probes: [
      ['locale', 'string'],
      ['kind', 'enum:proposal|skill|session'],
      ['found', 'boolean'],
      ['gaps', 'string[]'],
      ['warnings', 'string[]'],
      ['refusal', 'object|null'],
      ['refusal.code', 'string'],
      ['refusal.category', CATEGORY],
      ['refusal.tone', TONE],
      ['refusal.advice', 'string|null'],
      ['refusalAgeDays', 'number|null'],
      ['evidence[].session', 'string'],
      ['evidence[].step', 'number'],
      ['evidence[].signal', 'string'],
      ['reads.count', 'number'],
      ['reads.last', 'string|null'],
      ['history', 'array'],
      ['unifiedEvents', 'array'],
      ['evidenceChainSummary.total', 'number'],
      ['evidenceChainSummary.guardDenies', 'number'],
      ['proposal', 'object|null'],
      ['proposal.id', 'string'],
    ],
    required: ['format', 'formatVersion', 'generatedAt', 'kernel', 'ref', 'kind', 'storeScope', 'locale', 'found', 'gaps', 'warnings'],
    allowed: [
      'format', 'formatVersion', 'generatedAt', 'kernel', 'ref', 'kind', 'storeScope', 'locale', 'found', 'gaps', 'warnings',
      'elsewhere', 'bucket', 'proposal', 'refusal', 'refusalAgeDays', 'evidence', 'evidenceChainSummary', 'unifiedEvents',
      'merge', 'reads', 'history', 'skill', 'session', 'observedIn',
    ],
  },
  // One refusal, explained in one document: the code path and the proposal path
  // share every key, so a script can read `code`/`category`/`advice` without
  // branching on `kind`. The mode-specific payload is null on the other side.
  // The code path and the proposal path share every key; the modes differ in
  // which one is null, so every nullable probe here is a real answer.
  explain: {
    probes: [
      ['kind', 'enum:code|proposal'],
      ['code', 'string|null'],
      ['category', CATEGORY + '|null'],
      ['tone', TONE + '|null'],
      ['label', 'string|null'],
      ['advice', 'string|null'],
      ['count', 'number|null'],
      ['lastAt', 'string|null'],
      ['days', 'number|null'],
      ['proposal', 'object|null'],
      ['proposal.id', 'string'],
      ['veto', 'object|null'],
      ['veto.type', 'enum:risk|gate|target|rule|unreadable'],
      ['veto.settles', 'boolean'],
      ['verdict', 'enum:refused|would-pass|not-evaluated|merged|rejected|rolled_back|null'],
      ['error', 'string|null'],
      ['gaps', 'string[]'],
      ['warnings', 'string[]'],
    ],
    required: [
      'format', 'formatVersion', 'generatedAt', 'kernel', 'kind', 'ref', 'storeScope', 'locale',
      'code', 'category', 'tone', 'label', 'advice', 'count', 'lastAt', 'example',
      'days', 'proposal', 'veto', 'verdict', 'error', 'gaps', 'warnings',
    ],
    allowed: [
      'format', 'formatVersion', 'generatedAt', 'kernel', 'kind', 'ref', 'storeScope', 'locale',
      'code', 'category', 'tone', 'label', 'advice', 'count', 'lastAt', 'example',
      'days', 'proposal', 'veto', 'verdict', 'error', 'gaps', 'warnings',
    ],
  },
  audit: {
    required: ['windowDays', 'rows', 'usageTruncated', 'usageUnreadable', 'unreadable', 'usageRetentionDays', 'governance'],
    allowed: ['windowDays', 'rows', 'usageTruncated', 'usageUnreadable', 'unreadable', 'usageRetentionDays', 'governance', 'proposalIntegrity', 'memorySkillRefreshed', 'hostExport'],
    probes: [['governance', 'object'], ['governance.memory', 'array'], ['governance.policies', 'array'],
      ['memorySkillRefreshed', 'boolean|null'], ['hostExport', 'object|null'],
      ['hostExport.refused', 'boolean'], ['hostExport.reason', 'string|null'], ['hostExport.blockingReasons', 'string[]'], ['hostExport.code', 'string|null']],
  },
  // `retentionDays` here is the usage-log retention; `audit` reports its own
  // window as `windowDays` and the same retention as `usageRetentionDays`. One
  // name used for two quantities in sibling commands was a trap.
  usage: {
    required: ['retentionDays', 'summary', 'usage', 'unreadable', 'note'],
    allowed: ['retentionDays', 'summary', 'usage', 'unreadable', 'note'],
    probes: [['summary[].itemId', 'string'], ['summary[].feedbackKind', 'enum:adoption'], ['summary[].review', 'object']],
  },
  // `audit` is the T+7 rollback slot (B2). `emit` is the hint a reader follows to
  // turn the plan into a unit; the unit itself is its own response below.
  schedule: {
    required: ['daily', 'weekly', 'audit', 'note', 'emit'],
    allowed: ['daily', 'weekly', 'audit', 'note', 'emit'],
  },
  // B3: the kernel prints the unit and never writes it. `job` is null for cron,
  // where one block carries every job.
  'schedule --emit': { required: ['emit', 'job', 'unit', 'note'], allowed: ['emit', 'job', 'unit', 'note'] },
  export: {
    required: ['dryRun', 'scope', 'targets', 'plans', 'memory', 'uninstall', 'index'],
    allowed: ['dryRun', 'scope', 'targets', 'plans', 'memory', 'uninstall', 'index', 'skillTrust', 'admissionResult', 'revocation', 'revocationUpdatedAt', 'localSkillLock', 'localSkillQuarantine', 'localSkillClosure', 'compiledPolicies', 'hostPolicyWiring'],
    probes: [
      ['skillTrust', 'object|null'],
      ...trustReportProbes('skillTrust'),
    ],
  },
  'remote team validate': {
    required: ['ok', 'dir', 'policyHash', 'trustedPolicyHash', 'checked', 'errors', 'warnings', 'skillTrust'],
    allowed: ['ok', 'dir', 'policyHash', 'trustedPolicyHash', 'publishedAt', 'revocationUpdatedAt', 'checked', 'errors', 'warnings', 'skillTrust', 'policyExplanation', 'policyInheritance'],
    probes: [
      ['ok', 'boolean'],
      ['dir', 'string'],
      ['policyHash', 'string'],
      ['trustedPolicyHash', 'string|null'],
      ['checked.pages', 'number'],
      ['checked.skills', 'number'],
      ['errors', 'array'],
      ['warnings', 'array'],
      ...trustReportProbes('skillTrust'),
    ],
  },
  // Uploadable skill packages are a separate shape from directory export: the
  // file list is derived archives, and skipped/unusable skills are reported
  // without failing the whole run.
  'export --pack': {
    required: ['pack', 'scope', 'dryRun', 'outDir', 'memory', 'files', 'skipped', 'warnings'],
    allowed: ['pack', 'scope', 'dryRun', 'outDir', 'memory', 'files', 'skipped', 'warnings', 'skillTrust', 'admissionResult', 'revocationUpdatedAt', 'localSkillLock', 'localSkillQuarantine', 'localSkillClosure'],
    probes: [
      ['pack', 'string'],
      ['memory', 'object'],
      ['files', 'array'],
      ['skipped', 'array'],
      ['warnings', 'array'],
      ['skillTrust', 'object|null'],
      ...trustReportProbes('skillTrust'),
    ],
  },
  gaps: {
    required: ['scope', 'window', 'total', 'truncated', 'groups', 'warnings', 'note'],
    allowed: ['scope', 'window', 'total', 'truncated', 'groups', 'warnings', 'note'],
    probes: [['total', 'number'], ['truncated', 'boolean'], ['groups', 'array'], ['window.days', 'number']],
  },
  health: {
    required: ['scope', 'window', 'skills', 'excluded', 'warnings', 'feedback', 'note'],
    allowed: ['scope', 'window', 'skills', 'excluded', 'warnings', 'feedback', 'note'],
    probes: [['skills', 'array'], ['excluded', 'number'], ['window.days', 'number'],
      ['skills[].itemId', 'string'], ['skills[].review', 'object'],
      ['feedback', 'object'], ['feedback.items', 'array'], ['feedback.counts.adoption', 'number'],
      ['feedback.counts.rejection', 'number'], ['feedback.counts.correction', 'number'], ['feedback.counts.failure', 'number']],
  },
  recurrence: {
    required: ['scope', 'proposalId', 'status', 'window', 'fingerprints', 'before', 'after', 'warnings', 'note'],
    allowed: ['scope', 'proposalId', 'status', 'window', 'fingerprints', 'before', 'after', 'warnings', 'note'],
    probes: [['status', 'enum:observed|not-observed|insufficient-data'], ['fingerprints', 'array'],
      ['before.sessions', 'number'], ['after.rate', 'number|null']],
  },
  improve: {
    required: ['scope', 'window', 'suggestions', 'warnings', 'note'], allowed: ['scope', 'window', 'suggestions', 'warnings', 'note'],
    probes: [['suggestions', 'array'], ['suggestions[].itemId', 'string'],
      ['suggestions[].feedbackKind', 'enum:failure|correction'], ['suggestions[].healthItemId', 'string'], ['suggestions[].review', 'object']],
  },
  setup: {
    required: ['version', 'tool', 'scope', 'write', 'store', 'wiring', 'activity', 'suggestions', 'controlPlane', 'preflight'],
    allowed: ['version', 'tool', 'scope', 'write', 'store', 'wiring', 'activity', 'suggestions', 'controlPlane', 'preflight'],
    probes: [
      ['wiring.status', 'string'],
      ['wiring.verified', 'boolean'],
      ['suggestions', 'array'],
      ['controlPlane', 'object'],
      ['controlPlane.preset', 'string'],
      ['controlPlane.presetExplicit', 'boolean'],
      ['controlPlane.presetChanged', 'boolean'],
      ['controlPlane.unpinnedSkills', 'string[]'],
      ['controlPlane.hostPolicyApplied', 'boolean'],
      ['controlPlane.nextCommands', 'string[]'],
      ['preflight.kernelOnPath', 'boolean'],
      ['preflight.npxRisk', 'boolean'],
      ['preflight.remediationCommand', 'string|null'],
      ['preflight.capabilitySummary', 'object|null'],
      ['preflight.degradationNotes', 'string[]'],
      ['preflight.postSetupChecklist', 'array'],
      ['preflight.postSetupChecklist[].step', 'enum:init|doctor|work|review|improve'],
      ['preflight.postSetupChecklist[].command', 'string'],
      ['preflight.postSetupChecklist[].expected', 'string'],
    ],
  },
  conflicts: {
    required: ['scope', 'total', 'items', 'warnings', 'note'], allowed: ['scope', 'total', 'items', 'warnings', 'note'],
    probes: [
      ['items', 'array'], ['total', 'number'],
      ['items[].conflictKind', 'enum:team-mandatory-override|cross-scope-contradiction|same-scope-contradiction|cross-scope-shadow'],
      ['items[].scopes', 'string[]'],
      ['items[].resolution', 'object'],
      ['items[].resolution.overridable', 'boolean'],
      ['items[].resolution.rationale', 'string'],
      ['items[].resolution.suggestedCommands', 'string[]'],
    ],
  },
  ui: {
    required: ['scope', 'locale', 'source', 'generatedAt', 'days', 'projectName', 'summary', 'assets', 'pending', 'team', 'audit', 'warnings', 'note', 'health', 'conflicts', 'auditEntries', 'decaySuggestions', 'governanceHistory'],
    allowed: ['scope', 'locale', 'source', 'generatedAt', 'days', 'projectName', 'summary', 'assets', 'pending', 'team', 'audit', 'warnings', 'note', 'written', 'health', 'conflicts', 'governance', 'controlPlane', 'auditEntries', 'decaySuggestions', 'governanceHistory'],
    probes: [['source', 'enum:store|example'], ['summary.totalAssets', 'number'], ['assets', 'array'], ['pending', 'array'], ['team.assets', 'array'], ['governance', 'object'], ['governance.channels', 'object'], ['governance.team', 'object'], ['governance.ineffectiveSkills', 'array'], ['controlPlane', 'object'], ['controlPlane.preset', 'string'], ['controlPlane.enforcementTier', 'enum:tier0-admission-only|tier1-host-native|tier2-compiled-backends'], ['controlPlane.pinnedSkills', 'number'], ['controlPlane.quarantinedSkills', 'number'], ['controlPlane.observedViolations', 'number'], ['controlPlane.skills', 'array'], ['controlPlane.skills[].name', 'string'], ['controlPlane.skills[].scope', 'string'], ['controlPlane.skills[].admission', 'enum:admitted|denied|excluded|unknown|not-applicable'], ['controlPlane.skills[].lockStatus', 'string'], ['controlPlane.skills[].capabilityStatus', 'string'], ['controlPlane.skills[].deterministicDeps', 'number'], ['controlPlane.skills[].heuristicDeps', 'number'], ['controlPlane.skills[].runtimeConformance', 'enum:unobserved|observed-conformant|observed-violation'], ['controlPlane.skills[].advisoryCount', 'number'], ['controlPlane.skills[].quarantined', 'boolean'], ['controlPlane.skills[].quarantineReason', 'string|null'], ['auditEntries', 'array'], ['decaySuggestions', 'array'], ['governanceHistory', 'object']],
  },
  add: {
    required: ['scope', 'id', 'kind', 'target', 'claim', 'applied', 'exported'],
    allowed: ['scope', 'id', 'kind', 'target', 'claim', 'draft', 'validUntil', 'risk', 'forced', 'applied', 'exported', 'exportNote'],
    probes: [['applied', 'boolean'], ['exported', 'boolean'], ['validUntil', 'string|null']],
  },
  import: {
    required: ['scope', 'source', 'write', 'draft', 'tool', 'format', 'count', 'total', 'truncated', 'items', 'written', 'warnings', 'note'],
    allowed: ['scope', 'source', 'write', 'draft', 'tool', 'format', 'count', 'total', 'truncated', 'items', 'written', 'warnings', 'note'],
    probes: [['source', 'enum:human|agent'], ['write', 'boolean'], ['draft', 'boolean'], ['count', 'number'], ['total', 'number'], ['truncated', 'boolean'], ['items', 'array']],
  },
  mcp: {
    required: ['name', 'version', 'transport', 'protocolVersion', 'tools', 'configExample'],
    allowed: ['name', 'version', 'transport', 'protocolVersion', 'tools', 'configExample'],
    probes: [['transport', 'enum:stdio'], ['tools', 'array'], ['configExample', 'object']],
  },
  asset: {
    required: ['group', 'status', 'description', 'commands'],
    allowed: ['group', 'status', 'description', 'commands'],
    probes: [['status', 'enum:active|frozen'], ['commands', 'string[]']],
  },
  remote: {
    required: ['group', 'status', 'description', 'commands'],
    allowed: ['group', 'status', 'description', 'commands'],
    probes: [['status', 'enum:active|frozen'], ['commands', 'string[]']],
  },
  ops: {
    required: ['group', 'status', 'description', 'commands'],
    allowed: ['group', 'status', 'description', 'commands'],
    probes: [['status', 'enum:active|frozen'], ['commands', 'string[]']],
  },
  'recall --preview': {
    required: ['text', 'selected', 'bytes', 'headerBytes', 'estimatedTokens', 'limit', 'policy', 'decision', 'total', 'truncated', 'warnings'],
    allowed: ['contract', 'text', 'selected', 'bytes', 'headerBytes', 'estimatedTokens', 'limit', 'policy', 'mandatoryBudget', 'decision', 'total', 'truncated', 'warnings'],
    probes: [['contract.name', 'string'], ['contract.version', 'number'], ['contract.mode', 'enum:search|preview'],
      ['text', 'string|null'], ['selected', 'array'], ['estimatedTokens', 'number'], ['total', 'number'], ['truncated', 'boolean'],
      ['decision.action', 'enum:inject|skip'], ['decision.reason', 'string'], ['decision.skipped', 'object']],
  },
  recall: {
    required: ['hits', 'limit', 'total', 'truncated', 'warnings'],
    allowed: ['contract', 'hits', 'limit', 'total', 'truncated', 'warnings'],
    probes: [['contract.name', 'string'], ['contract.version', 'number'], ['contract.mode', 'enum:search|preview'],
      ['hits', 'array'], ['limit', 'number'], ['total', 'number'], ['truncated', 'boolean'], ['warnings', 'array']],
  },
  'reflect-submit --check': {
    required: ['supported'], allowed: ['supported'], probes: [['supported', 'boolean']],
  },
  'reflect-submit': {
    required: ['closed', 'id', 'proposals', 'autoMerge'],
    allowed: ['closed', 'id', 'proposals', 'autoMerge'],
    probes: [['closed', 'boolean'], ['id', 'string'], ['proposals', 'array'],
      ['autoMerge.enabled', 'boolean'], ['autoMerge.merged', 'array'], ['autoMerge.skipped', 'array']],
  },
  reflect: {
    required: ['due', 'records'],
    allowed: ['due', 'records', 'batch', 'counter', 'reason', 'repeated', 'nextCommand'],
  },
  // `skipped` carries a `reason` per claim: a claim only one project holds, or one
  // already decided in the user store. Without it `nothing to promote.` covered
  // both "no claims anywhere" and "claims that do not qualify".
  promote: {
    required: ['dryRun', 'roots', 'promotions', 'skipped'],
    allowed: ['dryRun', 'roots', 'promotions', 'skipped'],
  },
  // The provider surface is read-only. `checks` is the whole point: every row
  // names one thing that must be true and, when it is not, how to fix it.
  // `providers` lists only the configured provider: it is `[]` when neither
  // NEBIS_REMOTE_PROVIDER nor REMOTE_PROVIDER is set (there is no built-in one).
  'provider list': { required: ['providers'], allowed: ['providers'] },
  // `preflight` answers a different question from `ok`: whether a write would be
  // attempted. A failing network probe leaves pre-flight true and `ok` false.
  'provider doctor': {
    required: ['provider', 'ok', 'preflight', 'checks', 'contract'],
    allowed: ['provider', 'ok', 'preflight', 'checks', 'contract'],
    probes: [['ok', 'boolean'], ['preflight', 'boolean'], ['checks', 'array'], ['contract', 'string']],
  },
  // Provider identity in a publish payload is the resolved provider's id, or
  // `null` when none is configured: `plan` / `status` are local and still work
  // without one, while the actions that need the remote refuse before writing.
  'publish plan': {
    required: ['provider', 'storeScope', 'policy', 'items', 'notApproved', 'jobs', 'unreadable'],
    allowed: ['provider', 'storeScope', 'policy', 'items', 'notApproved', 'jobs', 'unreadable'],
    probes: [['provider', 'string|null']],
  },
  // `state` and `remote` are separate on purpose: "the wrapper ran" and "the
  // team can read it" are different facts, and `remote` is null until verified.
  // `remoteNow` is present only with `--verify`: the recorded state is what the
  // job file says, `remoteNow` is what the team brain answers today.
  'publish status': {
    required: ['provider', 'storeScope', 'jobs', 'counts', 'unreadable'],
    allowed: ['provider', 'storeScope', 'jobs', 'counts', 'unreadable', 'remoteNow'],
    probes: [['provider', 'string|null']],
  },
  'publish <id>': {
    required: ['provider', 'storeScope', 'policy', 'item', 'job', 'write'],
    allowed: ['provider', 'storeScope', 'policy', 'item', 'job', 'write'],
    probes: [['provider', 'string|null']],
  },
  'publish <id> --write': {
    required: ['provider', 'storeScope', 'policy', 'item', 'write', 'state', 'job'],
    allowed: ['provider', 'storeScope', 'policy', 'item', 'write', 'state', 'reason', 'remote', 'wrapper', 'alreadyVerified', 'job'],
    probes: [['provider', 'string|null']],
  },
  // The batch is the same decision applied to every merged proposal: `ready` is
  // what a dry run would publish, `results` is what `--write` attempted, and
  // `skipped` names every item it left alone with the reason. Nothing in it can
  // override a gate, so there is no `overrode` to report.
  'publish all': {
    required: ['provider', 'storeScope', 'policy', 'write', 'ready', 'skipped', 'unreadable'],
    allowed: ['provider', 'storeScope', 'policy', 'write', 'ready', 'skipped', 'unreadable'],
    probes: [['provider', 'string|null']],
  },
  'publish all --write': {
    required: ['provider', 'storeScope', 'policy', 'write', 'results', 'skipped', 'unreadable'],
    allowed: ['provider', 'storeScope', 'policy', 'write', 'results', 'skipped', 'unreadable'],
    probes: [['provider', 'string|null']],
  },
  'publish retry': {
    required: ['provider', 'storeScope', 'retried', 'skipped'],
    allowed: ['provider', 'storeScope', 'retried', 'skipped'],
    probes: [['provider', 'string|null']],
  },
  // `state` answers "did the team brain answer", and `ok` is only true for
  // `answered`: not-consulted, unreachable and unreadable are different
  // failures with different fixes, and none of them means "nothing is there".
  // `text` and `full` belong to a search and are absent from a listing.
  pull: {
    required: ['provider', 'mode', 'limit', 'state', 'teamSeen', 'ok', 'detail', 'durationMs', 'hits', 'pages', 'unreadableJobs', 'note'],
    allowed: ['provider', 'mode', 'text', 'limit', 'state', 'teamSeen', 'ok', 'detail', 'durationMs', 'full', 'hits', 'pages', 'unreadableJobs', 'note'],
    probes: [['provider', 'string'], ['state', 'enum:answered|not-consulted|unreachable|unreadable']],
  },
  'failure with --json': {
    required: ['error', 'code'],
    allowed: ['error', 'code', 'errorCode'],
    probes: [['errorCode', 'string']],
  },
}

  // The same document as `report`, plus where it was written. It is built from
  // the entry above rather than copied: a key added to the report is a key of the
  // written report, and two lists would drift the first time one changed.
  // `written` is the only thing this variant adds, and a renderer that ignored it
  // would print the loop and never tell the reader it has a file.
  for (const name of ['report --write']) {
    const base = JSON_CONTRACT.report
    JSON_CONTRACT[name] = {
      required: [...base.required, 'written'],
      allowed: [...base.allowed, 'written'],
      probes: [
        ...base.probes,
        ['written', 'object'],
        ['written.path', 'string'],
        ['written.bytes', 'number'],
      ],
    }
  }
  {
    const base = JSON_CONTRACT.report
    const reportAdmissionProbes = [
      ...base.probes,
      ...skillAdmissionsProbes.map(([path, kind]) => [`skillAdmissions.${path}`, kind]),
    ]
    JSON_CONTRACT['report --skill-admissions'] = {
      required: [...base.required, 'skillAdmissions'],
      allowed: [...base.allowed, 'skillAdmissions'],
      probes: reportAdmissionProbes,
    }
    JSON_CONTRACT['report --write --skill-admissions'] = {
      required: [...base.required, 'written', 'skillAdmissions'],
      allowed: [...base.allowed, 'written', 'skillAdmissions'],
      probes: [
        ...reportAdmissionProbes,
        ['written', 'object'],
        ['written.path', 'string'],
        ['written.bytes', 'number'],
      ],
    }
  }

/** The base types a kind may name. `object` is a record, never an array. */
const BASE_KINDS = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value),
}

function describeValue(value) {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return `array(${value.length})`
  return typeof value
}

/** Whether one value is the kind a probe asks for. */
export function fitsKind(value, kind) {
  const nullable = kind.endsWith('|null')
  if (value === null) return nullable
  const base = nullable ? kind.slice(0, -'|null'.length) : kind
  if (base.startsWith('enum:')) {
    const allowed = base.slice('enum:'.length).split('|')
    return typeof value === 'string' && allowed.includes(value)
  }
  if (base.endsWith('[]')) {
    const inner = base.slice(0, -2)
    return Array.isArray(value) && value.every((entry) => fitsKind(entry, inner))
  }
  const check = BASE_KINDS[base]
  // An unknown kind in the list is a typo in the contract, and a typo that
  // silently passed everything would be the vacuous check this replaces.
  return check === undefined ? false : check(value)
}

function walkProbe(value, segments, kind, path, failures) {
  const [head, ...rest] = segments
  const every = head.endsWith('[]')
  const key = every ? head.slice(0, -2) : head
  if (value === null || value === undefined) return
  if (typeof value !== 'object' || Array.isArray(value)) {
    failures.push(`${path}: ${key} is unreachable (parent is ${describeValue(value)})`)
    return
  }
  if (!Object.prototype.hasOwnProperty.call(value, key)) {
    failures.push(`${path}: no ${key} (the shape a renderer reads)`)
    return
  }
  const child = value[key]
  if (every) {
    if (!Array.isArray(child)) {
      failures.push(`${path}: ${key} is ${describeValue(child)}, expected an array`)
      return
    }
    child.forEach((entry, index) => {
      const where = `${path}[${index}]`
      if (rest.length === 0) {
        if (!fitsKind(entry, kind)) failures.push(`${where}: expected ${kind}, got ${describeValue(entry)}`)
      } else if (entry !== null && entry !== undefined) {
        walkProbe(entry, rest, kind, where, failures)
      }
    })
    return
  }
  if (rest.length === 0) {
    if (!fitsKind(child, kind)) failures.push(`${path}: expected ${kind}, got ${describeValue(child)}`)
    return
  }
  // A null on the way down is an answer, not a gap: the parent's own
  // `object|null` probe pins it, and a null cannot hold the field below.
  if (child === null) return
  walkProbe(child, rest, kind, path, failures)
}

/**
 * Every probe in `probes` that the document does not satisfy.
 *
 * Returns sentences rather than throwing, so a caller can report all of them at
 * once: one failing probe usually means one field moved, and fixing them one run
 * at a time is how a contract check becomes something to skip.
 */
export function probePayload(payload, probes = []) {
  const failures = []
  for (const [path, kind] of probes) walkProbe(payload, path.split('.'), kind, path, failures)
  return failures
}
