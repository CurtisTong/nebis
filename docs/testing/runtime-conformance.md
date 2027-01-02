# Runtime Controls & Unified Event Evidence Chain

| Field | Value |
| --- | --- |
| **Document ID** | RUNTIME-CONFORMANCE |
| **Status** | Active (SPEC-44) |
| **Scope** | Runtime security control tiers, `nebis-event/v1` evidence protocol, Declared vs Observed verdicts, reproducible offline verification |
| **Related** | [SPEC-44](../spec-44-unified-event-and-evidence-chain.zh-CN.md) · [Product validation](./product-validation.zh-CN.md) · [Version compatibility](./version-compatibility.zh-CN.md) · [Known limitations](../product/known-limitations.md) |

> **Boundary**: This document defines how `nebis` records and verifies runtime
> security controls offline. Kernel code makes no network or model calls, starts
> no daemon, and never claims live enforcement that it did not observe.

## 1. Execution Tiers

Runtime controls are layered. A higher tier does not upgrade the evidence of a
lower tier automatically; each layer records its own observed event.

| Tier | Name | Control point | What the kernel can prove offline | Evidence recording |
| --- | --- | --- | --- | --- |
| **Tier 0** | Admission / Lock / Quarantine | Local store: admission gate, `skills.lock.json`, quarantine and revoked-tokens files | The kernel refused, pinned, locked, quarantined or revoked a skill in this store | Ledger, lock/revocation/quarantine files; static/admission decisions are not runtime telemetry |
| **Tier 1** | Host Policy | Host-native compiled policy (for example `.claude/settings.json`, `.codex/rules`, `opencode.json`) | The compiled policy bytes were generated, wired and are parseable by the host contract | Compiled policy artifacts, host-policy state, host validation output; actual host enforcement remains host-dependent |
| **Tier 1.5** | `PreToolUse` Guard | Deterministic offline hook (`nebis hook`, `evaluatePreToolUse`) | The kernel evaluated a concrete `PreToolUse` payload and returned `allow` / `ask` / `deny` | `<store>/evidence/guard-events.jsonl` with `nebis-event/v1` fields (`eventType: guard.pre_tool_use`) |
| **Tier 2** | External Sandbox / Gateway | OpenShell, MCP Gateway / Conduit or a similar external runtime control | Only recorded runtime events imported from the external backend; real backend enforcement is verified only with `--real` when the binary exists | `evidence/*.json` runtime events (`openshell` / `mcp-gateway`), never synthesized from heuristics |

Admission, heuristic scans and external `advisory` scans never masquerade as
verified execution evidence.

## 2. Unified Event Protocol `nebis-event/v1`

Every runtime event projects into the internal zero-dependency protocol
(`packages/cli/src/event-protocol.ts`). Its nine required core fields plus the
explicit evidence tier and schema are:

| Field | Type | Meaning |
| --- | --- | --- |
| `eventId` | `string` | Deterministic id `ev-<16 hex>` derived from seed parts with SHA-256 |
| `sessionId` | `string \| null` | Session identifier when one was observed, otherwise `null` |
| `host` | `string` | Host or producer identifier (`claude-code`, `codex`, `openshell`, …) |
| `projectId` | `string \| null` | Project identifier/digest when available, otherwise `null` |
| `eventType` | `string` | Domain event type (`record.observation`, `guard.pre_tool_use`, `runtime.fs_write`, …) |
| `timestamp` | `string` | ISO timestamp |
| `source` | `string` | Producer/source (`pre-tool-guard`, `openshell`, `mcp-gateway`, `native-hook`, `advisory`, …) |
| `evidence` | `object` | Structured redacted payload (decision, code, skill, target, signals, …) |
| `outcome` | `string` | One of `allow`, `deny`, `ask`, `observed`, `violation`, `error`, `unknown` |
| `eventTier` | `'raw' \| 'normalized' \| 'inferred'` | Evidence tier (mandatory distinction) |
| `schema` | `'nebis-event/v1'` | Protocol schema marker |

### 2.1 Evidence Tiers

| Tier | Meaning | Examples | Trust rule |
| --- | --- | --- | --- |
| `raw` | Unprocessed observed payload | `raw-*` sources | Preserved as raw input; not treated as normalized policy proof |
| `normalized` | Observed event parsed/mapped by a concrete producer | `pre-tool-guard`, `native-hook`, `openshell`, `mcp-gateway`, `plugin`, `host` | May support runtime evidence, still scoped to what was actually recorded |
| `inferred` | Inferred, heuristic, advisory or unclassified input | `advisory`, `heuristic`, `agent`, unknown source, invalid `eventTier` | **Never** presented or counted as verified execution evidence |

Legacy data remains readable: old `queue/*.jsonl` records, old
`evidence/*.json` files and old `guard-events.jsonl` rows are projected on read
without rewriting or invalidating them. New writes only add fields and keep all
existing keys.

## 3. Declared vs Observed Decision Matrix

`evaluateRuntimeEvidence` compares a skill's declared capability manifest with
observed runtime events. Missing telemetry is always `unobserved` — it is never
silently upgraded to conformant.

| Declared | Observed runtime event | Verdict | `runtimeConformance` |
| --- | --- | --- | --- |
| Yes / capability allowed | Matching event within declared capability | Conformant | `observed-conformant` |
| Yes | No matching runtime telemetry at all | Not observed (telemetry gap) | `unobserved` |
| Yes | Event outside declared capability, or denied/blocked event | Violation | `observed-violation` |
| No declaration (`declared: false`) | Observed event in restricted baseline | Conformant baseline or violation per preset/baseline rules | `observed-conformant` / `observed-violation` |
| No declaration | No runtime telemetry | Not observed | `unobserved` |
| Advisory / heuristic finding only | No concrete runtime event | `advisory` note / finding only; **not** an observed violation pass/fail proof | `unobserved` for runtime conformance |

Additional rules:

- External SARIF / advisory JSON is always tagged `source: 'advisory'` and is
  never `verified`.
- `l2_escalate` / `l3_finding` supervision events are advisory notes, not L1
  runtime conformance proof.
- `PreToolUse` deny/ask rows in `guard-events.jsonl` enter the unified evidence
  chain (`eventType: guard.pre_tool_use`, `eventTier: normalized`) and are
  summarized through `evidenceChainSummary.guardDenies`; they do not by
  themselves prove a host executed a block if the host never invoked the hook.
- Forensics bundles carry `unifiedEventCount` and `guardEventCount` in
  `manifest.json`; a present `guard-events.jsonl` is included only as a redacted
  copy.

## 4. Reproducible Offline Verification

All verification below runs in isolated temporary stores and never touches the
network, real sessions or credentials.

```bash
# Build and typecheck the kernel
npm run build && npm run typecheck

# SPEC-44 unit/integration suite (protocol, guard chain, evidence chain, forensics, trace)
node --test packages/cli/test/spec-44-unified-event-and-evidence-chain.mjs

# Zero-regression guards for offline/runtime contracts
node --test \
  packages/cli/test/rfc-guards.mjs \
  packages/cli/test/spec-40-pre-tool-use-guard.mjs \
  packages/cli/test/spec-43-otel-transcript-lkg-forensics-dsse.mjs

# Offline Tier 2 backend contract / round-trip harness
npm run verify:runtime-backends
```

The spec-44 test covers deterministic `eventId` creation, invalid-tier
normalization into `inferred`, record projection, `PreToolUse` guard event
persistence + legacy read normalization, `runtime-evidence` unified projection
and chain aggregation, forensic bundle counts/redaction, and `trace` lookup by
`ev-...` `eventId`.

### 4.1 `--real` Unverified Boundaries

`node scripts/verify-runtime-backends.mjs --backend all --real --json` (and
`--backend openshell|conduit --real`) probes external binaries only when they
are actually installed. The following remain **unverified** in offline runs and
must be reported honestly:

- Any `--real` backend run when `openshell` or `conduit` is absent — reported as
  `skipped`, never as a fake pass.
- Real external sandbox/gateway enforcement and its kernel/OS policy semantics.
- Real host enforcement of Tier 1 compiled policies beyond parse/contract checks.
- Real `PreToolUse` firing by a live host process; hook payload fixtures only
  prove deterministic evaluation and event logging.
- Real model behavior, network endpoints, credentials, Windows real-hardware
  behavior and any L3 task-effect claim.

## 5. Glossary / 术语表

| English | 中文 | Meaning |
| --- | --- | --- |
| Admission | 准入 | Gate deciding whether a skill may be used/exported |
| Declared capability | 声明能力 | Manifest/frontmatter permission declaration |
| Observed event | 观测事件 | Runtime event actually recorded from telemetry |
| Unobserved | 未观测 | No matching runtime telemetry; never treated as conformant |
| Evidence tier | 证据层级 | `raw` / `normalized` / `inferred` trust distinction |
| PreToolUse guard | 工具调用前守卫 | Tier 1.5 deterministic offline hook guard |
| Advisory finding | 提示性发现 | External/scanner finding, never verified execution proof |
