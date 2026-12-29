import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { ASSETS_ROUTE, PROPOSAL_ROUTE, SHORTCUT_ROUTE, SMALL_SAMPLE } from './constants.js'

/* ------------------------------------------------------------------ shared types */

/** A dictionary lookup: `ctx.locale.bind(NS)` in the Host. */
export type Translator = (key: string) => string
/** The panel's own language, or null when the Host has none. */
export type LocaleOf = () => string | null
/** Open a chain by ref, remembering the control that asked for it. */
export type OnChain = (ref: string, opener: HTMLElement | null) => void
/** A click on one of the page's buttons. */
export type ButtonClick = (event: ReactMouseEvent<HTMLButtonElement>) => void

/** The envelope the Host half answers every route with. */
export type Envelope<T = unknown> =
  | { ok: true; value: T; error?: undefined; errorKey?: undefined; revision?: unknown }
  | { ok: false; value?: undefined; error?: unknown; errorKey?: unknown; revision?: unknown }

export interface FailureState {
  error: string | null
  errorKey: string | null
}

export type Page = 'assets' | 'inbox' | 'knowledge' | 'activity'
export type KnowledgeView = 'search' | 'knowledge' | 'corrections' | 'source'
export type Filter = 'all' | 'pass' | 'refused'
export type ActionKind = 'approve' | 'reject'
export type OpenKind = 'action' | 'trace' | 'chain' | 'shortcut' | 'asset'
export type CaptureMode = 'manual' | 'import'
export type DeferredMark = true | 'dismissed'

/* ------------------------------------------------------------------ report document */

export interface Veto {
  type?: string | null
  settles?: boolean | null
  code?: string | null
  category?: string | null
  tone?: string | null
  detail?: string | null
  advice?: string | null
}

export interface PendingRow {
  id: string
  scope?: string | null
  action?: string | null
  target?: string | null
  claim?: string | null
  risk?: string | null
  confidence?: string | null
  ageDays?: number | null
  veto?: Veto | null
}

export interface PendingSummary {
  total?: number
  outsideWindow?: number
  wouldPass?: number
  refused?: number
  oldestDays?: number
  rows?: PendingRow[]
}

export interface RecentRow {
  id?: string | null
  bucket?: string | null
  scope?: string | null
  action?: string | null
  target?: string | null
  claim?: string | null
  risk?: string | null
  at?: string | null
  forced?: boolean
  autoMerged?: boolean
  code?: string | null
  category?: string | null
  tone?: string | null
  advice?: string | null
  reason?: string | null
  reasonSource?: string | null
}

export interface RecentSummary {
  total?: unknown
  rows?: RecentRow[]
  more?: unknown
  truncated?: unknown
}

export interface RefusalCodeRow {
  code?: string | null
  category?: string | null
  tone?: string | null
  label?: string | null
  count?: unknown
  lastAt?: string | null
  example?: string | null
  advice?: string | null
}

export interface RejectedSummary {
  total?: unknown
  byCode?: RefusalCodeRow[]
  unclassified?: unknown
  unrecorded?: unknown
}

export interface ByToolRow {
  tool?: unknown
  records?: unknown
  failed?: unknown
  corrections?: unknown
}

export interface MergedSummary {
  total?: number
  forced?: number
  autoMerged?: number
  forcedRate?: unknown
  acceptRate?: unknown
}

export interface RolledBackSummary {
  total?: number
  rate?: unknown
}

export interface BatchesSummary {
  closed?: number
  productive?: number
  empty?: number
  undecided?: number
  unreadable?: number
}

export interface OpenBatch {
  attempts?: unknown
  records?: unknown
  produced?: unknown
  producedUnknown?: unknown
}

export interface ReflectionSummary {
  batches?: BatchesSummary
  proposalsFiled?: unknown
  proposalsPerBatch?: unknown
  batch?: OpenBatch | null
}

export interface DroppedSummary {
  total?: unknown
  byReason?: Record<string, number>
}

export interface CaptureSummary {
  records?: unknown
  learnable?: unknown
  malformed?: unknown
  learnableRate?: unknown
  signals?: unknown
  corrections?: unknown
  byTool?: ByToolRow[]
  dropped?: DroppedSummary
}

export interface CoverageWindow {
  first?: string | null
  firstDay?: string | null
  complete?: boolean | null
}

export interface CoverageSummary {
  queue?: CoverageWindow
  usage?: CoverageWindow
  batches?: CoverageWindow
  stats?: { firstDay?: string | null; lastDay?: string | null; rows?: unknown }
}

export interface SkillsSummary {
  names?: unknown[]
  total?: unknown
  read?: unknown
  neverRead?: unknown[]
  readRate?: unknown
}

export type MemorySummary = Record<string, number>

export interface ConsumptionSummary {
  skills?: SkillsSummary
  reads?: unknown
  memory?: MemorySummary
}

export interface HistorySummary {
  days: number
  from?: string | null
  to?: string | null
  records?: number
  learnable?: number
  batches?: number
  productiveBatches?: number
}

export interface RetentionSummary {
  queue?: unknown
  replay?: unknown
  batches?: unknown
  usage?: unknown
  reports?: unknown
}

export interface GateSummary {
  filed?: unknown
  fixtures?: unknown
  merged?: MergedSummary
  rejected?: RejectedSummary
  rolledBack?: RolledBackSummary
  pending?: PendingSummary
  recent?: RecentSummary
}

export interface Report {
  format?: string
  formatVersion?: number
  generatedAt?: string
  kernel?: { version?: string }
  project?: { id?: string; label?: string | null }
  store?: { scope?: string | null; path?: string | null }
  locale?: string
  days?: unknown
  since?: unknown
  retention?: RetentionSummary
  coverage?: CoverageSummary
  capture?: CaptureSummary
  reflection?: ReflectionSummary
  gate?: GateSummary
  consumption?: ConsumptionSummary
  history?: HistorySummary
  warnings?: string[]
}

/* ------------------------------------------------------------------ host state */

export interface ReceiptEntry {
  status?: string | null
  receivedAt?: string | null
  reason?: string | null
}

export interface Receipt {
  status?: string | null
  at?: string | null
  reason?: string | null
  first?: ReceiptEntry | null
  skipped?: number | null
  missing?: number | null
}

export interface HistoryEntry {
  kind?: string
  id?: string | null
  at?: string | null
  outcome?: string | null
  count?: unknown
  claim?: string | null
  reason?: string | null
  canRollback?: boolean
  mode?: string | null
  trigger?: string | null
  tokens?: unknown
  durationMs?: unknown
}

export interface Assistant {
  version: number
  phase: string
  scope: string
  settingsRevision: number | null
  available: boolean
  mode: string
  dailyLimit: number
  failureLimit: number
  used: number
  failures: number
  error: string | null
  needsExport: boolean
  history: HistoryEntry[]
  handoff: string | null
  reversible: HistoryEntry[]
}

export interface Meta {
  revision?: number
  scope?: string
  root?: string
  watching?: boolean
  watchers?: number
  due?: unknown
  receipt?: Receipt | null
  assistant?: Assistant | null
  error?: string | null
}

export interface TodayValue {
  scope?: string | null
  counter?: number | null
  threshold?: number | null
  due?: unknown
  batch?: string | null
  learnable?: number | null
  corrections?: number | null
  taskProject?: string | null
  proposals?: unknown
  actions?: unknown
  warnings?: string[] | null
  degraded?: boolean
  versionMismatch?: boolean
  pluginVersion?: string | null
  kernelVersion?: string | null
}

export interface TodayState {
  key: string
  date: string
  loading: boolean
  value?: TodayValue
  error?: string | null
  errorKey?: string | null
}

export interface ProposalPatch {
  after?: unknown
  before?: unknown
}

export interface ProposalEvidence {
  session?: string | null
  step?: unknown
  signal?: unknown
}

export interface ProposalDetail {
  id?: string | null
  scope?: string | null
  action?: string | null
  target?: string | null
  risk?: string | null
  claim?: unknown
  patch?: ProposalPatch | null
  kind?: unknown
  tags?: unknown[]
  validFrom?: unknown
  validUntil?: unknown
  confidence?: unknown
  evidence?: ProposalEvidence[]
}

export interface ProvenanceRow {
  session?: unknown
  signal?: unknown
  layers?: Record<string, unknown>
  observed?: unknown
}

export interface Measured {
  task?: unknown
  score?: unknown
  runs?: unknown
  baseline?: unknown
  candidate?: unknown
}

export interface ProposalSummary {
  proposal?: ProposalDetail
  bucket?: unknown
  rollbackWarning?: unknown
  shadowWarning?: unknown
  notes?: unknown[]
  evidenceProvenance?: ProvenanceRow[]
  measured?: Measured | null
}

export interface ActionState {
  kind: ActionKind
  id: string
  summary?: ProposalSummary | null
  loading: boolean
  busy: boolean
  checked?: boolean
  error: string | null
  errorKey: string | null
  reason: string
}

export interface OutcomeValue {
  rollbackWarning?: string | null
  shadowWarning?: string | null
  risk?: string | null
}

export interface Outcome {
  kind: ActionKind
  id: string
  value?: OutcomeValue
  reason?: string
  focus?: boolean
  failed?: boolean
  error?: string
}

export interface WhyValue {
  verdict?: unknown
  kind?: unknown
  label?: unknown
  advice?: unknown
  error?: unknown
}

export interface WhyState {
  id: string
  loading: boolean
  value?: WhyValue | null
  error?: string | null
}

export interface TraceProposal {
  claim?: unknown
  risk?: unknown
  forced?: boolean
  status?: unknown
  appliedAt?: unknown
  rejectedAt?: unknown
  rolledBackAt?: unknown
  reason?: unknown
  overrode?: unknown[]
}

export interface TraceRefusal {
  code?: unknown
  advice?: unknown
}

export interface TraceEvidence {
  session?: string | null
  step?: unknown
  signal?: unknown
  observed?: boolean | null
}

export interface TraceMerge {
  kind?: string | null
  id?: string | null
  lifecycle?: string | null
  target?: string | null
  live?: boolean
}

export interface TraceReads {
  last?: unknown
  count?: unknown
}

export interface TraceHistoryRow {
  ts?: unknown
  event?: unknown
  reason?: unknown
}

export interface SkillLive {
  scope?: string | null
  hash?: string | null
  bytes?: unknown
  description?: unknown
}

export interface SkillShadowRow {
  scope?: string | null
  hash?: string | null
}

export interface SkillVersionRow {
  hash?: unknown
  at?: unknown
  reason?: unknown
}

export interface SkillProposalRow {
  id?: string | null
  bucket?: string | null
  at?: unknown
  action?: string | null
  forced?: boolean
  refusal?: unknown
}

export interface SkillTrace {
  live?: SkillLive | null
  shadowed?: SkillShadowRow[]
  versions?: SkillVersionRow[]
  proposals?: SkillProposalRow[]
  reads?: {
    count?: unknown
    last?: unknown
    inWindow?: unknown
  }
}

export interface SessionSignal {
  type?: string | null
  name?: string | null
  count?: unknown
  refs?: unknown[]
}

export interface SessionRecord {
  ts?: unknown
  tool?: unknown
  outcome?: unknown
  source?: unknown
  signals?: SessionSignal[]
}

export interface SessionBatch {
  id?: unknown
  closeReason?: string | null
  produced?: unknown
  closedAt?: unknown
  created?: unknown
}

export interface SessionProposal {
  id?: string | null
  bucket?: string | null
  scope?: string | null
  action?: string | null
  target?: unknown
}

export interface SessionTrace {
  learnable?: boolean
  records?: SessionRecord[]
  batches?: SessionBatch[]
  proposals?: SessionProposal[]
}

export interface Trace {
  kind?: string
  found?: boolean
  proposal?: TraceProposal | null
  refusal?: TraceRefusal | null
  evidence?: TraceEvidence[]
  merge?: TraceMerge | null
  reads?: TraceReads
  history?: TraceHistoryRow[]
  gaps?: unknown
  warnings?: unknown
  skill?: SkillTrace | null
  session?: SessionTrace | null
}

export interface ChainState {
  ref: string
  page: Page
  trace: Trace | null
  loading: boolean
  error: string | null
  errorKey: string | null
  back: string[]
}

export interface EvidenceRow {
  status?: unknown
  label?: unknown
  value?: unknown
  source?: unknown
}

export interface TrendRow {
  week?: unknown
  records?: unknown
  learnable?: unknown
  merges?: unknown
  rollbacks?: unknown
}

export interface TeamAccount {
  records?: { total?: unknown; learnable?: unknown }
  skills?: { total?: unknown; read?: unknown; neverRead?: unknown[] }
  proposals?: { merged?: unknown; rejected?: unknown; rolled_back?: unknown; acceptRate?: unknown }
  trend?: TrendRow[]
}

export interface TeamLedger {
  window?: { days?: unknown; since?: unknown }
  sources?: unknown[]
  refusals?: unknown[]
  team?: TeamAccount | null
  error?: unknown
  evidence?: EvidenceRow[]
}

export interface TeamDoc {
  configured?: boolean
  file?: unknown
  ledger?: TeamLedger
}

export interface TeamState {
  loading: boolean
  value?: TeamDoc | null
  error: string | null
}

/* ------------------------------------------------------------------ asset document */

export interface AssetBeforeAfterValue {
  before?: string | null
  after?: string | null
}

export interface AssetEvidence {
  session?: unknown
  signal?: unknown
  step?: unknown
}

export interface AssetAudit {
  storageKind?: string | null
  hash?: string | null
  proposalId?: string | null
  version?: string | null
  storePath?: string | null
  batch?: { id?: string | null; records?: unknown; learnable?: unknown } | null
  usageRows?: unknown
  memorySkillReads?: unknown
  queueTokensIn?: unknown
  queueTokensOut?: unknown
  queueRecords?: unknown
  mergedProposals?: unknown
}

export interface AssetItem {
  id: string
  kind?: string | null
  subkind?: string | null
  title?: string | null
  summary?: string | null
  body?: string | null
  category?: string | null
  tier?: string | null
  tierDetail?: string | null
  reusesTotal?: number | null
  lastUsedAt?: string | null
  updatedAt?: unknown
  evidence?: AssetEvidence[]
  beforeAfter?: AssetBeforeAfterValue | null
  shareReady?: boolean
  shareReason?: string | null
  copyPrompt?: string | null
  audit?: AssetAudit | null
}

export interface PendingAsset {
  id: string
  sourceType?: string | null
  kind?: string | null
  title: string
  body: string
  reason?: string | null
  tier?: string | null
  tool?: string | null
  signalType?: string | null
  createdAt?: string | null
  evidence?: AssetEvidence[]
  beforeAfter?: AssetBeforeAfterValue | null
  commandHint?: string | null
  draftProposal?: unknown
}

export interface TeamAsset {
  id: string
  kind?: string | null
  title?: string | null
  summary?: string | null
  body?: string | null
  tier?: string | null
  tierDetail?: string | null
  copyPrompt?: string | null
}

export interface AssetTeam {
  configured?: boolean
  usable?: boolean
  assets?: TeamAsset[]
}

export interface AssetSummary {
  totalAssets?: unknown
  rules?: unknown
  playbooks?: unknown
  reusesInWindow?: unknown
  reusesTotal?: unknown
  pendingCount?: unknown
  verifiedCount?: unknown
}

export interface AssetDoc {
  scope?: string | null
  projectName?: string | null
  generatedAt?: string | null
  days?: number
  summary?: AssetSummary
  assets?: AssetItem[]
  pending?: PendingAsset[]
  team?: AssetTeam | null
  audit?: AssetAudit | null
  warnings?: string[]
}

export interface AssetCapture {
  mode: CaptureMode
  kind: string
  title: string
  body: string
  before: string
  after: string
  host: string
  text: string
  busy: boolean
  error: string | null
}

export interface AssetEdit {
  title: string
  body: string
}

/* ------------------------------------------------------------------ shortcut panels */

export interface ExportChange {
  skill: string
  action: string
  dest: string
  reason?: string | null
}

export interface SearchHit {
  kind?: string | null
  name?: string | null
  scope?: string | null
  text?: string | null
  score?: unknown
}

export interface CorrectionTask {
  taskId: string
  type?: string | null
  tool?: string | null
  startedAt?: unknown
  endedAt?: unknown
  corrected?: boolean
  test?: string | null
  recheck?: boolean
  accepted?: boolean | null
  reviewKind?: string | null
  sampleProbability?: number | null
  applicable?: boolean | null
  repeated?: boolean | null
  adopted?: boolean | null
  matched?: boolean | null
  provided?: boolean | null
  reason?: string | null
  fingerprintHit?: boolean
  suspectedMerge?: boolean
  suspectedMiss?: boolean
}

export interface CorrectionEvidence {
  session?: string | null
  at?: unknown
  taskId?: string | null
  fingerprint?: string | null
}

export interface CorrectionCandidate {
  id: string
  kind?: string | null
  tool?: string | null
  source?: string | null
  fingerprints: string[]
  evidence: CorrectionEvidence[]
}

export interface CorrectionRule {
  id: string
  object?: string | null
  solution?: string | null
  constraint?: string | null
  text?: string | null
  knowledgeId?: string | null
  next?: string | null
  followup: { tasks: CorrectionTask[]; summary: Record<string, unknown> }
}

export interface CorrectionDecision {
  action?: string | null
  id?: string | null
  taskId?: string | null
  solution?: string | null
  object?: string | null
  constraint?: string | null
  text?: string | null
  applicable?: boolean | null
  repeated?: boolean | null
  adopted?: boolean | null
}

export interface KnowledgeTaskRow {
  taskId?: unknown
  startedAt?: unknown
  endedAt?: unknown
  tool?: unknown
  type?: unknown
  corrected?: unknown
  accepted?: unknown
  test?: unknown
  [key: string]: unknown
}

export interface KnowledgeVersion {
  knowledgeId: string
  state?: string | null
  action?: string | null
  basis?: string | null
  currency?: string | null
  amount?: number | null
  known?: number | null
  followed?: number | null
  accepted?: number | null
  recurring?: number | null
  rows?: CorrectionTask[] | null
  [key: string]: unknown
}

export interface GovernanceItem {
  kind?: string | null
  ids: string[]
  action: string
  tool?: string | null
  sessions?: number | null
}

export interface GovernanceRow {
  id: string
  at?: unknown
  action?: string | null
  canRestore?: boolean
}

export interface KnowledgeGovernance {
  items?: GovernanceItem[]
  policies?: GovernanceRow[]
  history?: GovernanceRow[]
}

export interface GovernanceDecision {
  action: string
  ids: string[]
  text?: string | null
  reason?: string | null
}

export interface GovernanceSource {
  id: string
  text: string
}

export interface GovernanceChange {
  action: string
  ids: string[]
}

export interface GovernanceRestored {
  id: string
  text: string
}

export interface Draft {
  solution?: string
  object?: string
  constraint?: string
  text?: string
  [key: string]: unknown
}

export interface CheckState {
  applicable?: boolean | null
  repeated?: boolean | null
  adopted?: boolean | null
}

/**
 * The payload of one shortcut view. Each view reads its own fields; every field
 * is optional because the same state slot holds all of them.
 */
export type ShortcutValue = {
  // automation snapshot (settings / reflect)
  version?: number
  phase?: string | null
  scope?: string | null
  settingsRevision?: number | null
  available?: boolean
  mode?: string | null
  dailyLimit?: number
  failureLimit?: number
  used?: number
  failures?: number
  error?: string | null
  needsExport?: boolean
  history?: HistoryEntry[]
  handoff?: string | null
  reversible?: HistoryEntry[]
  // today / doctor
  counter?: number | null
  threshold?: number | null
  due?: unknown
  batch?: string | null
  learnable?: number | null
  corrections?: number | null
  taskProject?: string | null
  proposals?: unknown
  actions?: unknown
  warnings?: string[] | null
  degraded?: boolean
  versionMismatch?: boolean
  pluginVersion?: string | null
  kernelVersion?: string | null
  verdict?: string | null
  status?: string | null
  recorded?: unknown
  lastSeen?: unknown
  // search
  hits?: SearchHit[] | null
  // knowledge impact
  versions?: KnowledgeVersion[]
  incomplete?: boolean
  governance?: KnowledgeGovernance | null
  // corrections
  project?: string | null
  proposalId?: string | null
  next?: string | null
  decision?: CorrectionDecision | GovernanceDecision
  claim?: string | null
  token?: string | null
  candidates?: CorrectionCandidate[]
  rules?: CorrectionRule[]
  // governance
  risk?: string | null
  restored?: GovernanceRestored[] | null
  sources?: GovernanceSource[]
  ids?: string[]
  action?: string | null
  // export preview / apply
  tool?: string | null
  changes?: ExportChange[]
  conflicts?: ExportChange[]
  memory?: Record<string, unknown> | null
  applied?: unknown
  // rollback
  id?: string
}

export interface ShortcutState {
  view: string
  value?: ShortcutValue | null
  busy?: boolean
  writing?: boolean
  error?: string | null
  errorKey?: string | null
  expired?: boolean
  revision?: number
  query?: string
  draft?: Draft
  context?: string
  sameScope?: boolean
  checks?: Record<string, CheckState>
  selected?: string
  reason?: string
  focusId?: string | null
  id?: string | null
  change?: GovernanceChange | null
  revisionText?: string | null
  filter?: string
  dailyLimit?: number | string
  failureLimit?: number | string
}

export interface ShortcutControls {
  show: (view: string, patch?: Partial<ShortcutState>) => Promise<void> | void
  toggle: (view: string) => ButtonClick
  edit: (patch: Partial<ShortcutState>) => void
  close: () => void
  run: (op: string, params?: Record<string, unknown>) => Promise<void> | void
  navigate: (page: Page, knowledgeView?: KnowledgeView) => Promise<void> | void
  pause: (event?: ReactMouseEvent<HTMLButtonElement>) => void
  manual: (event?: ReactMouseEvent<HTMLButtonElement>) => void
}

export interface PanelState {
  phase: 'loading' | 'ready' | 'error'
  report: Report | null
  meta: Meta | null
  today: TodayState | null
  shortcut: ShortcutState | null
  page: Page
  knowledgeView: KnowledgeView
  savedPanels: Record<string, ShortcutState>
  error: string | null
  errorKey: string | null
  trace: Trace | null
  traceFor: string | null
  traceError: string | null
  traceErrorKey: string | null
  tracing: boolean
  action: ActionState | null
  reasons: Record<string, string>
  outcomes: Outcome[]
  chain: ChainState | null
  chainQuery: string
  filter: Filter
  why: WhyState | null
  team: TeamState | null
  assets: AssetDoc | null
  assetsAttemptKey: string | null
  assetsLoadingKey: string | null
  assetsError: string | null
  assetsErrorKey: string | null
  assetTab: string
  assetCat: string
  assetKind: string
  assetQuery: string
  assetOpen: Record<string, boolean>
  assetDeferred: Record<string, DeferredMark>
  assetEdits: Record<string, AssetEdit>
  assetCapture: AssetCapture | null
  assetDigest: boolean
  assetToast: string | null
  assetBusy: boolean
}

export interface SetOptions {
  knowledgeChanged?: boolean
}

export interface Store {
  get: () => PanelState
  subscribe: (listener: () => void) => () => boolean
  set: (patch: Partial<PanelState>, options?: SetOptions) => void
  rememberOpener: (kind: OpenKind, node: HTMLElement | null | undefined) => void
  opener: (kind: OpenKind) => HTMLElement | null
}

/* ------------------------------------------------------------------ helpers */

/**
 * One POST, one JSON document. The envelope is the Host half's contract.
 *
 * A body that is not JSON is answered with a key rather than a sentence:
 * the page's own words come from the dictionary, and this function has none.
 */
export function request<T = unknown>(route: string, body: unknown = undefined): Promise<Envelope<T>> {
  return fetch(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body === undefined ? {} : body),
    credentials: 'same-origin',
  }).then((response) =>
    response.json().catch(() =>
      response.ok
        ? { ok: false, errorKey: 'error.notJson' }
        : { ok: false, error: `HTTP ${response.status}` },
    ),
  )
}

/**
 * The page's whole state, in one subscribable object.
 *
 * `useSyncExternalStore` wants a stable snapshot, so the object is replaced on
 * every change rather than mutated. The poll loop lives in an effect so that
 * unmounting the panel (the user switches to the Conversation) stops it: a
 * panel nobody is looking at must not keep spawning kernels.
 */
export function createStore(): Store {
  let state: PanelState = {
    phase: 'loading',
    report: null,
    meta: null,
    today: null,
    shortcut: null,
    page: 'assets',
    knowledgeView: 'search',
    savedPanels: {},
    // A failure is either the kernel's own sentence (`error`) or a key for
    // one of this page's (`errorKey`); nothing outside the render has the
    // dictionary, so the key is stored and the render resolves it.
    error: null,
    errorKey: null,
    trace: null,
    traceFor: null,
    traceError: null,
    traceErrorKey: null,
    tracing: false,
    // The action a human is in the middle of: which proposal, which verb,
    // the summary it is reading, and what came of it.
    action: null,
    // The reason being written for each proposal, kept by id: a reader who
    // checks where a proposal came from before refusing it must not lose
    // the sentence they already wrote.
    reasons: {},
    // What was done, newest first, until it is dismissed.
    outcomes: [],
    // The chain that was asked for by name, and what was typed to ask.
    chain: null,
    chainQuery: '',
    // Which waiting proposals the table shows: all, pass, refused.
    filter: 'all',
    // The one proposal whose kernel explanation is open, and what came back.
    why: null,
    // The team account: absent until the reader asks, because reading it is a
    // file read and most visits are about this machine.
    team: null,
    // The asset library document (`nebis ui --json`) and the page state the
    // asset view owns. `assetsAttemptKey` is the one-attempt latch: a failed
    // read is retried when the revision or language changes, not per poll.
    assets: null,
    assetsAttemptKey: null,
    assetsLoadingKey: null,
    assetsError: null,
    assetsErrorKey: null,
    assetTab: 'assets',
    assetCat: 'all',
    assetKind: 'all',
    assetQuery: '',
    assetOpen: {},
    assetDeferred: {},
    assetEdits: {},
    assetCapture: null,
    assetDigest: false,
    assetToast: null,
    assetBusy: false,
  }
  // One opener per kind of panel: a chain opened from inside a summary must
  // not take the summary's own way back.
  const openers: Record<OpenKind, HTMLElement | null> = { action: null, trace: null, chain: null, shortcut: null, asset: null }
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(patch: Partial<PanelState>, { knowledgeChanged = false }: SetOptions = {}) {
      const changed = knowledgeChanged || (patch.meta && patch.meta.revision !== state.meta?.revision)
      state = { ...state, ...patch }
      if (changed) {
        // 替换在途请求持有的对象，迟到的响应就无法再写回当前页或缓存。
        const current = state.shortcut?.view === 'search'
        const search = current ? state.shortcut : state.savedPanels.search
        if (search?.busy || search?.value) {
          const expired = { view: 'search', query: search.query, expired: true }
          if (current) state.shortcut = expired
          else state.savedPanels = { ...state.savedPanels, search: expired }
        }
      }
      for (const listener of listeners) listener()
    },
    /** The control that opened a panel of this kind, so closing it can hand focus back. */
    rememberOpener(kind: OpenKind, node: HTMLElement | null | undefined) {
      if (kind in openers) openers[kind] = node ?? null
    },
    opener: (kind: OpenKind) => openers[kind] ?? null,
  }
}

/** `{name}` substitution for a localized template. */
export function fill(template: string, params: Record<string, unknown>): string {
  return String(template).replace(/\{(\w+)\}/g, (whole, key) => (params[key] === undefined ? '' : String(params[key])))
}

/**
 * A word from the dictionary, or the fallback when it has no such key.
 *
 * The locale service answers a missing key with the key itself, so a value
 * built from data (`risk.high`, `status.merged`) would otherwise print
 * `risk.high` on the page the first time the kernel grew a value.
 */
export function word(t: Translator, key: string, fallback: ReactNode): ReactNode {
  const value = t(key)
  return typeof value === 'string' && value !== '' && value !== key ? value : fallback
}

export const pad2 = (value: unknown) => String(value).padStart(2, '0')

export const formatters = {
  percent: (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—'),
  count: (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—'),
  day: (value: unknown) => (typeof value === 'string' && value.length >= 10 ? value.slice(0, 10) : '—'),
  time: (value: unknown) => {
    if (typeof value !== 'string' || value.length < 16) return '—'
    const when = new Date(value)
    if (Number.isNaN(when.getTime())) return '—'
    const clock = `${pad2(when.getHours())}:${pad2(when.getMinutes())}`
    // A clock alone makes a report from yesterday look current.
    const now = new Date()
    const today = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate()
    return today ? clock : `${pad2(when.getMonth() + 1)}-${pad2(when.getDate())} ${clock}`
  },
  text: (value: unknown, max?: number) => {
    const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
    const trimmed = text.replace(/\s+/g, ' ').trim()
    return max !== undefined && trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
  },
}

/** A finite number or 0 — the shape every count in this page takes. */
export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * A share worth printing, or nothing.
 *
 * The denominator decides: below SMALL_SAMPLE the two numbers are printed
 * beside the bar instead, and the card says no ratio at all.
 */
export function ratioText(ratio: unknown, total: number): string {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return ''
  if (total < SMALL_SAMPLE) return ''
  return formatters.percent(ratio)
}

/** Whether a poll's meta says anything the page is not already showing. */
export function sameMeta(a: Meta | null | undefined, b: Meta | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false
  return (
    a.revision === b.revision &&
    a.watching === b.watching &&
    a.due === b.due &&
    a.scope === b.scope &&
    a.root === b.root &&
    a.error === b.error &&
    JSON.stringify(a.receipt) === JSON.stringify(b.receipt) &&
    JSON.stringify(a.assistant) === JSON.stringify(b.assistant)
  )
}

export async function shortcutRequest(op: string, locale: string | null, params: Record<string, unknown> = {}): Promise<Envelope<ShortcutValue>> {
  try {
    return await request<ShortcutValue>(SHORTCUT_ROUTE, { op, locale, ...params })
  } catch (err) {
    return { ok: false, error: String((err as { message?: unknown } | null | undefined)?.message || err) }
  }
}

// 由报告刷新触发。无监听器时忽略生成时间，避免每次读到相同报告都再启动一次内核。
export async function readToday(store: Store, localeOf: LocaleOf, revision: unknown, force: boolean = false): Promise<void> {
  const { meta, report, today } = store.get()
  if (!meta?.assistant) return
  const locale = localeOf()
  const date = new Date().toDateString()
  const key = JSON.stringify([date, locale, meta.root, meta.assistant.scope, revision, meta.due,
    meta.watching === false ? [report?.capture, report?.reflection, report?.gate?.pending?.total] : null])
  if (!force && today?.key === key) return
  const loading = { key, date, loading: true }
  store.set({ today: loading })
  const answer = await shortcutRequest('today', locale)
  if (store.get().today !== loading) return
  if (localeOf() !== locale) return store.set({ today: null })
  store.set({ today: { key, date, loading: false, ...(answer.ok ? { value: answer.value } : failure(answer, 'quick.failed')) } })
}

/**
 * Read the asset library for this revision and language.
 *
 * This is `nebis ui --json`, the same document the standalone asset page is
 * built from. The attempt key makes a failed read one attempt per revision
 * and language rather than one kernel spawn per poll; a forced read is how
 * a capture asks again immediately after its write.
 */
export async function readAssets(store: Store, localeOf: LocaleOf, revision: unknown, force: boolean = false): Promise<void> {
  const current = store.get()
  const locale = localeOf()
  const key = JSON.stringify([
    revision,
    locale,
    current.meta?.root ?? null,
    current.meta?.assistant?.scope ?? null,
  ])
  if (!force && current.assetsAttemptKey === key) return
  if (current.assetsLoadingKey === key) return
  store.set({ assetsAttemptKey: key, assetsLoadingKey: key })
  try {
    const answer = await request<AssetDoc>(ASSETS_ROUTE, { locale })
    if (store.get().assetsLoadingKey !== key) return
    if (localeOf() !== locale) {
      store.set({ assetsLoadingKey: null, assetsAttemptKey: null })
      return
    }
    if (answer.ok) {
      store.set({ assets: answer.value, assetsLoadingKey: null, assetsError: null, assetsErrorKey: null })
    } else {
      store.set({
        assetsLoadingKey: null,
        assetsError: typeof answer.error === 'string' ? answer.error : null,
        assetsErrorKey: typeof answer.error === 'string' ? null : (typeof answer.errorKey === 'string' ? answer.errorKey : 'assets.failed'),
      })
    }
  } catch (err) {
    if (store.get().assetsLoadingKey === key) {
      store.set({ assetsLoadingKey: null, assetsError: String((err as { message?: unknown } | null | undefined)?.message || err), assetsErrorKey: null })
    }
  }
}

/** A document written for a reader in another language is not an answer. */
export function wrongLanguage(value: { locale?: unknown } | null | undefined, locale: string | null): boolean {
  return locale !== null && typeof value?.locale === 'string' && value.locale !== locale
}

/**
 * Whether a waiting row is one the filter shows.
 *
 * The verdict is the kernel's own field, so the filter counts and narrows
 * by it without a second opinion on what "would pass" means.
 */
export function rowShown(row: { veto?: Veto | null } | null | undefined, filter: string): boolean {
  const passes = row?.veto === null || row?.veto === undefined
  return filter === 'pass' ? passes : filter === 'refused' ? !passes : true
}

/** A failed answer as state: the kernel's own sentence, or a key for ours. */
export function failure(answer: { error?: unknown; errorKey?: unknown }, fallbackKey: string): FailureState {
  return typeof answer.error === 'string'
    ? { error: answer.error, errorKey: null }
    : { error: null, errorKey: typeof answer.errorKey === 'string' ? answer.errorKey : fallbackKey }
}

/** The id of the element a proposal's row is addressed by. */
export function slugOf(id: unknown): string {
  return String(id ?? '').replace(/[^A-Za-z0-9_-]/g, '')
}

/** One of this page's own elements, by id — never another plugin's. */
export function ownElement(id: string): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null
  return document.getElementById(id)
}

/**
 * Read the document a human approves.
 *
 * Approving is a decision about a document: the page fetches the same
 * `proposal show` the terminal would print, and the button that applies it
 * only appears once that document is on screen. The same read answers a
 * second question — what became of a proposal whose row has left the table
 * while its panel was open — so it lives here, where the poll loop can
 * reach it without a dictionary.
 */
export async function readSummary(store: Store, localeOf: LocaleOf, id: string, { recheck = false }: { recheck?: boolean } = {}): Promise<void> {
  try {
    const answer = await request<ProposalSummary>(PROPOSAL_ROUTE, localeOf() === null ? { id } : { id, locale: localeOf() })
    const action = store.get().action
    // The reader may have closed or switched the panel while this was read.
    if (action === null || action.id !== id || action.kind !== 'approve') return
    // `checked` marks a panel whose proposal has left the table: the read
    // that follows is asked once, not on every report that arrives after.
    const checked = recheck || action.checked === true
    if (answer.ok) {
      store.set({ action: { ...action, summary: answer.value, loading: false, checked, error: null, errorKey: null } })
    } else {
      store.set({ action: { ...action, loading: false, checked, ...failure(answer, 'error.proposalFailed') } })
    }
  } catch (err) {
    const action = store.get().action
    if (action === null || action.id !== id || action.kind !== 'approve') return
    const checked = recheck || action.checked === true
    store.set({ action: { ...action, loading: false, checked, error: String((err as { message?: unknown } | null | undefined)?.message || err), errorKey: null } })
  }
}

/**
 * Bring something that just opened into view and put keyboard focus in it.
 *
 * A stable function, so React calls it once per mount: an inline arrow
 * would be a new ref on every render and would take focus on every poll.
 */
export function reveal(node: HTMLElement | null | undefined): void {
  if (node === null || node === undefined) return
  if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  if (typeof node.focus === 'function') node.focus({ preventScroll: true })
}
