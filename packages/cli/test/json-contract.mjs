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
 *
 * `emit` produces the response the check runs against. It takes a prepared `env`
 * (a store with one skill, one merged memory entry and one completed replay run)
 * and the `run` helper.
 */
export const JSON_CONTRACT = {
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
      'verification', 'verified', 'verifiedOn', 'gaps',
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
    allowed: ['id', 'applied', 'risk', 'rollbackWarning', 'shadowWarning'],
  },
  replay: { required: ['tasks', 'runs', 'unreadable'], allowed: ['tasks', 'runs', 'unreadable'] },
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
  report: {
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
  trace: {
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
  explain: {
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
  reflect: {
    required: ['due', 'records'],
    allowed: ['due', 'records', 'batch', 'counter', 'reason'],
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
  'provider list': { required: ['providers'], allowed: ['providers'] },
  // `preflight` answers a different question from `ok`: whether a write would be
  // attempted. A failing network probe leaves pre-flight true and `ok` false.
  'provider doctor': {
    required: ['provider', 'ok', 'preflight', 'checks', 'contract'],
    allowed: ['provider', 'ok', 'preflight', 'checks', 'contract'],
  },
  // `policy` is echoed so a plan is self-describing: the same item under a
  // different config is a different decision.
  'publish plan': {
    required: ['provider', 'storeScope', 'policy', 'items', 'notApproved', 'jobs', 'unreadable'],
    allowed: ['provider', 'storeScope', 'policy', 'items', 'notApproved', 'jobs', 'unreadable'],
  },
  // `state` and `remote` are separate on purpose: "the wrapper ran" and "the
  // team can read it" are different facts, and `remote` is null until verified.
  // `remoteNow` is present only with `--verify`: the recorded state is what the
  // job file says, `remoteNow` is what the team brain answers today.
  'publish status': {
    required: ['provider', 'storeScope', 'jobs', 'counts', 'unreadable'],
    allowed: ['provider', 'storeScope', 'jobs', 'counts', 'unreadable', 'remoteNow'],
  },
  'publish <id>': {
    required: ['provider', 'storeScope', 'policy', 'item', 'job', 'write'],
    allowed: ['provider', 'storeScope', 'policy', 'item', 'job', 'write'],
  },
  'publish <id> --write': {
    required: ['provider', 'storeScope', 'policy', 'item', 'write', 'state', 'job'],
    allowed: ['provider', 'storeScope', 'policy', 'item', 'write', 'state', 'reason', 'remote', 'wrapper', 'alreadyVerified', 'job'],
  },
  'publish retry': {
    required: ['provider', 'storeScope', 'retried', 'skipped'],
    allowed: ['provider', 'storeScope', 'retried', 'skipped'],
  },
  'failure with --json': { required: ['error', 'code'], allowed: ['error', 'code'] },
}
