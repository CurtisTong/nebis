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

const reviewKeys = ['period', 'scope', 'window', 'tasks', 'adoptedTasks', 'recall', 'periodFeedback', 'sessionUsage', 'cost', 'efficiency', 'priority', 'accounting', 'adoption', 'paired', 'gaps', 'health', 'effects', 'outcomes', 'suggestions', 'warnings', 'note']
const review = { required: reviewKeys, allowed: reviewKeys, probes: [['tasks.tasks', 'number'], ['cost.coverage', 'object'], ['efficiency.score', 'number|null'], ['priority', 'array'], ['adoption', 'array'], ['paired', 'object|null']] }

const skillAuditKeys = ['scope', 'mode', 'window', 'summary', 'skills', 'overlaps', 'recommendations', 'warnings', 'note']
const skillAudit = { required: skillAuditKeys, allowed: skillAuditKeys, probes: [['summary.total', 'number'], ['overlaps', 'array']] }
// `costBasis` is the price basis of the amounts in the report: `estimate`,
// `scenario`, `unknown` or `mixed`. It is a first-class field because an
// amount without its basis can be a hypothetical one read as a measured one.
const experimentKeys = ['action', 'scope', 'status', 'write', 'experiment', 'arms', 'delta', 'strata', 'daily', 'progress', 'linkage', 'uncertainty', 'costBasis', 'warnings', 'note']
const syncKeys = ['scope', 'tool', 'days', 'write', 'sessions', 'requests', 'inserted', 'updated', 'unchanged', 'warnings']
const feedbackKeys = ['scope', 'taskId', 'status', 'source', 'evidence', 'minutes', 'knowledgeId', 'written', 'duplicate']

const reviewProbes = (key) => [
  [key, 'object|null'], [`${key}.taskId`, 'string'], [`${key}.reviewToken`, 'string'], [`${key}.project`, 'string'],
  [`${key}.tokens`, 'number|null'], [`${key}.humanMinutes`, 'number|null'], [`${key}.syncPreview`, 'string|null'],
  ...['knowledgeIds', 'readIds', 'adoptedIds'].map((name) => [`${key}.${name}`, 'array']),
  ...['accepted', 'corrected', 'rejected', 'skip'].map((name) => [`${key}.previewCommands.${name}`, 'string']),
]
const displayKeys = ['scope', 'taskId', 'status', 'written', 'duplicate']
const samplingProbes = ['baseline', 'candidate'].flatMap((arm) =>
  ['eligible', 'unobserved', 'sampled', 'displayed', 'displayUnknown', 'responded', 'skipped', 'unknown', 'missing',
    'other.responded', 'diagnostic.responded', 'displayRate', 'responseRate'].map((name) =>
    [`arms.${arm}.reviewSampling.${name}`, name.endsWith('Rate') ? 'number|null' : 'number']))

export const JSON_CONTRACT = {
  sync: { required: syncKeys, allowed: [...syncKeys, 'snapshotOnly'], probes: [['requests', 'number'], ['write', 'boolean']] },
  feedback: { required: feedbackKeys, allowed: [...feedbackKeys, 'maintenanceMinutes', 'purpose', 'proofHash', 'writeCommand'],
    probes: [['written', 'boolean'], ['taskId', 'string'], ['status', 'enum:accepted|rejected|corrected|skip']] },
  'feedback --displayed': { required: displayKeys, allowed: displayKeys,
    probes: [['taskId', 'string'], ['status', 'enum:displayed'], ['written', 'boolean'], ['duplicate', 'boolean']] },
  experiment: { required: experimentKeys, allowed: [...experimentKeys, 'plan'], probes: [['status', 'string'], ['plan.days', 'number'], ['costBasis', 'enum:estimate|scenario|unknown|mixed']] },
  'experiment report': { required: experimentKeys, allowed: experimentKeys, probes: [['daily', 'array'], ['arms', 'object|null'], ...samplingProbes, ['costBasis', 'enum:estimate|scenario|unknown|mixed']] },
  'skills audit': skillAudit,
  'skills overlap': skillAudit,
  'skills optimize': skillAudit,
  roi: review,
  today: {
    required: ['scope', 'window', 'tasks', 'adoptedTasks', 'recall', 'accounting', 'reflectionUsage', 'periodFeedback', 'pending', 'proposals', 'experiment', 'actions', 'warnings'],
    allowed: ['scope', 'window', 'tasks', 'adoptedTasks', 'recall', 'accounting', 'reflectionUsage', 'periodFeedback', 'pending', 'proposals', 'experiment', 'actions', 'warnings'],
    probes: [['recall.exposed.known', 'number'], ['pending.recent', 'array'], ...reviewProbes('pending.review'), ['actions', 'array']],
  },
  knowledge: {
    required: ['scope', 'window', 'issues', 'versions', 'workflows', 'priority', 'governance', 'warnings', 'note'],
    allowed: ['scope', 'window', 'issues', 'versions', 'workflows', 'priority', 'governance', 'warnings', 'note'],
    probes: [['issues', 'array'], ['versions', 'array'], ['workflows', 'array']],
  },
  'feedback --pending': {
    required: ['scope', 'total', 'sample', 'tasks', 'review', 'warnings'], allowed: ['scope', 'total', 'sample', 'tasks', 'review', 'warnings'],
    probes: [['total', 'number|null'], ['tasks', 'array'], ['tasks[].deliveryKey', 'string|null'], ...reviewProbes('review')],
  },
  daily: review,
  weekly: review,
  cost: {
    required: ['scope', 'window', 'basis', 'status', 'coverage', 'unpriced', 'subtotals', 'usage', 'groups', 'warnings', 'note'],
    allowed: ['scope', 'window', 'basis', 'status', 'coverage', 'unpriced', 'subtotals', 'usage', 'groups', 'warnings', 'note'],
    probes: [['coverage.priced', 'number']],
  },
  'cost --examples': {
    required: ['basis', 'prices'],
    allowed: ['basis', 'prices'],
    probes: [['prices', 'array']],
  },
  tasks: {
    required: ['scope', 'window', 'summary', 'tools', 'tasks', 'excluded', 'warnings', 'note'],
    allowed: ['scope', 'window', 'summary', 'tools', 'tasks', 'excluded', 'warnings', 'note', 'periodFeedback', 'sessionUsage'],
    probes: [['summary.acceptance.known', 'number']],
  },
  stale: {
    required: ['scope', 'window', 'checked', 'total', 'items', 'warnings', 'note'],
    allowed: ['scope', 'window', 'checked', 'total', 'items', 'warnings', 'note'],
    probes: [['items', 'array']],
  },
  corrections: {
    required: ['scope', 'project', 'candidates', 'rules', 'ignored', 'warnings'],
    allowed: ['scope', 'project', 'candidates', 'rules', 'ignored', 'warnings'],
    probes: [['candidates', 'array'], ['rules', 'array'], ['ignored', 'number']],
  },
  patterns: {
    required: ['scope', 'window', 'total', 'groups', 'warnings', 'note'],
    allowed: ['scope', 'window', 'total', 'groups', 'warnings', 'note'],
    probes: [['groups', 'array']],
  },
  compare: {
    required: ['format', 'formatVersion', 'scope', 'locale', 'card', 'taskHash', 'baselineHash', 'candidateHash', 'targetHash', 'written', 'executed', 'measurement', 'quality', 'regressed', 'reason'],
    allowed: ['format', 'formatVersion', 'scope', 'locale', 'card', 'taskHash', 'baselineHash', 'candidateHash', 'targetHash', 'written', 'executed', 'measurement', 'quality', 'regressed', 'reason'],
    probes: [['executed', 'boolean']],
  },
  demo: {
    required: ['format', 'formatVersion', 'example', 'locale', 'steps', 'report', 'cleaned'],
    allowed: ['format', 'formatVersion', 'example', 'locale', 'steps', 'report', 'cleaned'],
    probes: [['steps', 'array']],
  },
  init: { required: ['created', 'root', 'scope'], allowed: ['created', 'root', 'scope'] },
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
      'reflectWouldOpen', 'learnableInWindow', 'config', 'team',
    ],
    allowed: [
      'version', 'activeScope', 'scopes', 'counter', 'counters', 'reflectionDue',
      'reflectWouldOpen', 'learnableInWindow', 'team',
      'batch', 'config', 'configErrors', 'configWarnings',
    ],
  },
  doctor: {
    required: ['kernel', 'adapters', 'defects', 'problems', 'budget', 'reflectionDue', 'team'],
    allowed: ['kernel', 'adapters', 'defects', 'problems', 'budget', 'reflectionDue', 'batch', 'queueByTool', 'team'],
  },
  skills: { array: true, required: ['scope', 'skills', 'notes', 'tiers'], allowed: ['scope', 'skills', 'notes', 'tiers'] },
  adapters: {
    array: true,
    required: ['id', 'label', 'tier', 'source', 'mechanism', 'version', 'verification', 'verified', 'gaps'],
    allowed: [
      'id', 'label', 'tier', 'source', 'mechanism', 'version', 'package', 'resume',
      'verification', 'verified', 'verifiedOn', 'gaps', 'autoRecall',
    ],
  },
  versions: { required: ['versions', 'foreign'], allowed: ['versions', 'foreign'] },
  'versions --restore': { required: ['name', 'hash', 'skill'], allowed: ['name', 'hash', 'skill'] },
  // `scope` on a proposal is the *kind* of change (skill/memory); `storeScope` is
  // the store it lives in. Both are present so the two can never be confused.
  propose: {
    required: ['id', 'scope', 'storeScope', 'action', 'target', 'claim', 'confidence', 'risk', 'status', 'evidence'],
    allowed: [
      'id', 'scope', 'storeScope', 'action', 'target', 'claim', 'confidence', 'risk', 'status', 'evidence',
      'ts', 'baseHash', 'escalate', 'duplicates', 'revives', 'repeatRejected',
    ],
  },
  // `notes` is always present (an empty array when there is nothing to say), so
  // it is part of the shape a script can rely on rather than an occasional key.
  'proposal list': {
    required: ['storeScope', 'pending', 'merged', 'rejected', 'rolledBack', 'elsewhere', 'unreadable', 'notes'],
    allowed: ['storeScope', 'pending', 'merged', 'rejected', 'rolledBack', 'elsewhere', 'unreadable', 'notes'],
  },
  // `measured` is the commands the cited replay run executed. The gate proves a
  // body was present, not that the commands read it, so the commands are part of
  // what a reviewer has to see; absent when the proposal cites no readable run.
  'proposal show': {
    required: ['bucket', 'storeScope', 'proposal'],
    allowed: ['bucket', 'storeScope', 'proposal', 'measured', 'evidenceProvenance', 'notes'],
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
      'baseline', 'candidate', 'runs', 'runsRequested', 'runsOverridden', 'started', 'finished',
      'cwd', 'warnings', 'parseErrors', 'delta', 'targetHash', 'candidateHash', 'passes',
      'taskHash', 'env', 'executor', 'se', 'ci', 'runOrder', 'environment', 'environmentHash', 'minEffect',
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
      'usage', 'unmanagedReports', 'stats',
    ],
  },
  // The envelope is part of the contract, not decoration: a collector decides
  // whether two reports may be merged from `format`/`formatVersion`/`scope`/
  // `days`, and `builtin/analytics.schema.json` describes the whole document.
  analytics: {
    required: [
      'format', 'formatVersion', 'generatedAt', 'kernel', 'machine', 'project',
      'scope', 'days', 'since', 'records', 'batches', 'proposals', 'skills',
      'cohorts', 'decay', 'agents', 'trend', 'promotion', 'replay', 'memory', 'warnings',
    ],
    allowed: [
      'format', 'formatVersion', 'generatedAt', 'kernel', 'machine', 'project',
      'scope', 'days', 'since', 'records', 'batches', 'proposals', 'skills',
      'cohorts', 'decay', 'agents', 'trend', 'promotion', 'replay', 'memory', 'warnings',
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
    ],
    required: [
      'format', 'formatVersion', 'mergeable', 'generatedAt', 'kernel', 'machine', 'project',
      'store', 'locale', 'days', 'since', 'retention', 'coverage', 'capture', 'reflection', 'gate',
      'consumption', 'history', 'warnings',
    ],
    allowed: [
      'format', 'formatVersion', 'mergeable', 'generatedAt', 'kernel', 'machine', 'project',
      'store', 'locale', 'days', 'since', 'retention', 'coverage', 'capture', 'reflection', 'gate',
      'consumption', 'history', 'warnings',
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
      ['proposal', 'object|null'],
      ['proposal.id', 'string'],
    ],
    required: ['format', 'formatVersion', 'generatedAt', 'kernel', 'ref', 'kind', 'storeScope', 'locale', 'found', 'gaps', 'warnings'],
    allowed: [
      'format', 'formatVersion', 'generatedAt', 'kernel', 'ref', 'kind', 'storeScope', 'locale', 'found', 'gaps', 'warnings',
      'elsewhere', 'bucket', 'proposal', 'refusal', 'refusalAgeDays', 'evidence', 'merge', 'reads',
      'history', 'skill', 'session', 'observedIn',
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
    required: ['windowDays', 'rows', 'usageTruncated', 'usageUnreadable', 'unreadable', 'usageRetentionDays'],
    allowed: ['windowDays', 'rows', 'usageTruncated', 'usageUnreadable', 'unreadable', 'usageRetentionDays'],
  },
  // `retentionDays` here is the usage-log retention; `audit` reports its own
  // window as `windowDays` and the same retention as `usageRetentionDays`. One
  // name used for two quantities in sibling commands was a trap.
  usage: { required: ['retentionDays', 'summary', 'usage', 'unreadable', 'note'], allowed: ['retentionDays', 'summary', 'usage', 'unreadable', 'note'] },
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
    allowed: ['dryRun', 'scope', 'targets', 'plans', 'memory', 'uninstall', 'index'],
  },
  gaps: {
    required: ['scope', 'window', 'total', 'groups', 'warnings', 'note'],
    allowed: ['scope', 'window', 'total', 'groups', 'warnings', 'note'],
    probes: [['total', 'number'], ['groups', 'array'], ['window.days', 'number']],
  },
  health: {
    required: ['scope', 'window', 'skills', 'excluded', 'warnings', 'note'],
    allowed: ['scope', 'window', 'skills', 'excluded', 'warnings', 'note'],
    probes: [['skills', 'array'], ['excluded', 'number'], ['window.days', 'number']],
  },
  pilot: {
    required: ['source', 'status', 'recommendation', 'reasons', 'coverage', 'quality', 'humanMinutes', 'money', 'tokens'],
    allowed: ['source', 'status', 'recommendation', 'reasons', 'thresholds', 'coverage', 'quality', 'firstPass', 'acceptance',
      'recurrence', 'humanMinutes', 'money', 'tokens', 'audit', 'note'],
    probes: [['coverage.tasks', 'number'], ['humanMinutes.withoutBestNet', 'number|null'], ['recommendation', 'enum:keep_current|consider_candidate']],
  },
  'pilot --examples': {
    required: ['source', 'pairs', 'overhead'], allowed: ['source', 'pairs', 'overhead', 'audit'],
    probes: [['source', 'enum:example'], ['pairs', 'array']],
  },
  impact: {
    required: ['source', 'status', 'pairs', 'quality', 'corrections', 'humanMinutes', 'tokens', 'warnings', 'note'],
    allowed: ['source', 'status', 'pairs', 'quality', 'corrections', 'humanMinutes', 'tokens', 'warnings', 'note'],
    probes: [['quality.bothPassed', 'number'], ['tokens.netSaved', 'number|null'], ['humanMinutes.netSaved', 'number|null']],
  },
  'impact --examples': {
    required: ['source', 'overhead', 'pairs'], allowed: ['source', 'overhead', 'pairs'],
    probes: [['source', 'enum:example'], ['pairs', 'array']],
  },
  recurrence: {
    required: ['scope', 'proposalId', 'status', 'window', 'fingerprints', 'before', 'after', 'warnings', 'note'],
    allowed: ['scope', 'proposalId', 'status', 'window', 'fingerprints', 'before', 'after', 'warnings', 'note'],
    probes: [['status', 'enum:observed|not-observed|insufficient-data'], ['fingerprints', 'array'],
      ['before.sessions', 'number'], ['after.rate', 'number|null']],
  },
  outcomes: {
    required: ['scope', 'window', 'tools', 'excluded', 'warnings', 'note'],
    allowed: ['scope', 'window', 'tools', 'excluded', 'warnings', 'note'],
    probes: [['window.days', 'number'], ['tools', 'array'], ['excluded', 'number']],
  },
  improve: {
    required: ['scope', 'window', 'suggestions', 'warnings', 'note'], allowed: ['scope', 'window', 'suggestions', 'warnings', 'note'],
    probes: [['suggestions', 'array']],
  },
  lessons: {
    required: ['cases', 'interfaceOnly', 'lessons', 'note'], allowed: ['cases', 'interfaceOnly', 'lessons', 'note'],
    probes: [['cases', 'number'], ['lessons', 'array']],
  },
  setup: {
    required: ['version', 'tool', 'scope', 'write', 'store', 'wiring', 'activity', 'suggestions'],
    allowed: ['version', 'tool', 'scope', 'write', 'store', 'wiring', 'activity', 'suggestions'],
    probes: [['wiring.status', 'string'], ['wiring.verified', 'boolean'], ['suggestions', 'array']],
  },
  preflight: {
    required: ['ok', 'errors', 'dispatch'], allowed: ['ok', 'errors', 'dispatch'],
    probes: [['ok', 'boolean'], ['errors', 'array'], ['dispatch', 'array']],
  },
  'preflight --examples': { required: ['acceptance', 'tasks'], allowed: ['acceptance', 'tasks'] },
  ranking: {
    required: ['scope', 'mode', 'items', 'warnings'], allowed: ['scope', 'mode', 'items', 'warnings', 'taskType'],
    probes: [['items', 'array'], ['mode', 'enum:active|saved|preview']],
  },
  conflicts: {
    required: ['scope', 'total', 'items', 'warnings', 'note'], allowed: ['scope', 'total', 'items', 'warnings', 'note'],
    probes: [['items', 'array'], ['total', 'number']],
  },
  insights: {
    required: ['scope', 'window', 'counts', 'suggestions', 'improvements', 'gaps', 'health', 'effects', 'outcomes', 'recurrence', 'impact', 'dashboard', 'coverage', 'warnings', 'note'],
    allowed: ['scope', 'window', 'counts', 'suggestions', 'improvements', 'gaps', 'health', 'effects', 'outcomes', 'recurrence', 'impact', 'dashboard', 'coverage', 'warnings', 'note'],
    probes: [['counts.suggestions', 'number'], ['suggestions', 'array'], ['impact', 'object|null']],
  },
  ui: {
    required: ['scope', 'locale', 'source', 'generatedAt', 'days', 'projectName', 'summary', 'assets', 'pending', 'team', 'audit', 'warnings', 'note'],
    allowed: ['scope', 'locale', 'source', 'generatedAt', 'days', 'projectName', 'summary', 'assets', 'pending', 'team', 'audit', 'warnings', 'note', 'written'],
    probes: [['source', 'enum:store|example'], ['summary.totalAssets', 'number'], ['assets', 'array'], ['pending', 'array'], ['team.assets', 'array']],
  },
  add: {
    required: ['scope', 'id', 'kind', 'target', 'claim', 'applied', 'exported'],
    allowed: ['scope', 'id', 'kind', 'target', 'claim', 'draft', 'risk', 'forced', 'applied', 'exported', 'exportNote'],
    probes: [['applied', 'boolean'], ['exported', 'boolean']],
  },
  import: {
    required: ['scope', 'source', 'write', 'draft', 'tool', 'format', 'count', 'items', 'written', 'warnings', 'note'],
    allowed: ['scope', 'source', 'write', 'draft', 'tool', 'format', 'count', 'items', 'written', 'warnings', 'note'],
    probes: [['source', 'enum:human|agent'], ['write', 'boolean'], ['draft', 'boolean'], ['count', 'number'], ['items', 'array']],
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
  eval: {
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
  effects: {
    required: ['scope', 'window', 'items', 'fixedBytes', 'warnings', 'note'],
    allowed: ['scope', 'window', 'items', 'fixedBytes', 'warnings', 'note'],
    probes: [['items', 'array'], ['fixedBytes', 'number'], ['window.days', 'number']],
  },
  'recall --preview': {
    required: ['text', 'selected', 'bytes', 'headerBytes', 'estimatedTokens', 'limit', 'policy', 'decision', 'warnings'],
    allowed: ['text', 'selected', 'bytes', 'headerBytes', 'estimatedTokens', 'limit', 'policy', 'decision', 'warnings'],
    probes: [['text', 'string|null'], ['selected', 'array'], ['estimatedTokens', 'number'],
      ['decision.action', 'enum:inject|skip'], ['decision.reason', 'string'], ['decision.skipped', 'object']],
  },
  recall: {
    required: ['hits', 'limit', 'warnings'],
    allowed: ['hits', 'limit', 'warnings'],
    probes: [['hits', 'array'], ['limit', 'number'], ['warnings', 'array']],
  },
  'reflection-usage': {
    required: ['recorded', 'duplicate'], allowed: ['recorded', 'duplicate'], probes: [['recorded', 'boolean'], ['duplicate', 'boolean']],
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
    allowed: ['due', 'records', 'batch', 'counter', 'reason', 'repeated'],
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
  'failure with --json': { required: ['error', 'code'], allowed: ['error', 'code'] },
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
