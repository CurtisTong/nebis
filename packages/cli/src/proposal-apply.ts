/**
 * Proposal accept/reject/rollback persistence.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { replayTaskHash, validateReplayTask } from './replay.js'
import { findRelatedAssets } from './recall.js'
import { RiskError, classify, passesGate, resolveSkillVerification, runBlocker, touchesProtected } from './risk.js'
import { discoverProjectRoot, findProjectRoot } from './scope.js'
import { ValidationError, assertProposalId, assertProposalShape, assertProposalSkillName } from './validate.js'
import { acquireStoreLock, amendMemory, appendLedger, appendProposalMemory, appliedMemory, assertLedgerWritable, memoryWrites, listProposals, listReplayRuns, memoryFence, moveProposal, memoryHash, readMemory, readSkill, removeSkill, showVersion, readReplayRun, readReplayTask, retireMemory, writeProposal, writeSkill } from './store.js'
import { LedgerWriteError } from './ledger.js'
import { rejectProposalTx } from './tx-recovery.js'
import { refusalOf } from './refusal.js'
import { exists, oneLine, sha256, today } from './util.js'
import { die, loadConfig, out, resolveContext } from './cli-core.js'
import { preflightTeamHostExport } from './skill-admission.js'
import { observedSessions, pendingInOtherScopes, proposalElsewhere, rollbackMergedProposal, skillDescriptionUsage } from './views.js'
import { MEMORY_SKILL, generateMemorySkill } from './export.js'
import { applyMemoryHistory, claimWords, judgeProposal, noProposalHere, settledCopy, skillFence } from './proposal-validate.js'
import type { JudgeMerge } from './proposal-validate.js'
import type { CliFlags } from './types.js'
import type { ResolvedConfig } from './scope.js'
import type { SkillRead, StoredProposal } from './store.js'

interface EligibleProposal {
  proposal: StoredProposal
  decision: JudgeMerge
  token: string
}

interface WithheldProposal {
  id: string
  kind: string
  target: string
  reason: string | undefined
}

interface MemorySkillRefreshBase {
  written: boolean
  removed: boolean
  refused?: false
  reason?: undefined
  blockingReasons?: undefined
  skillTrust?: undefined
}

interface MemorySkillRefreshRefused {
  written: false
  removed: false
  refused: true
  reason: string
  blockingReasons: unknown[]
  skillTrust: unknown
}

export type MemorySkillRefresh = MemorySkillRefreshBase | MemorySkillRefreshRefused | null

export async function acceptAllInteractively(scope: string, cwd: string, config: ResolvedConfig, flags: CliFlags): Promise<void> {
  if (flags.json) die('proposal accept --all is interactive and does not support --json', 2)
  if (flags.force) die('proposal accept --all never overrides the risk or replay gate; accept a reviewed proposal individually with --force', 2)
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    die('proposal accept --all requires an interactive terminal; review with `proposal list` and accept individual ids instead', 2)
  }
  const pending = listProposals(scope, 'pending', { cwd })
  const eligible: EligibleProposal[] = []
  const withheld: WithheldProposal[] = []
  const claims = new Set<string>()
  for (const proposal of pending) {
    // 判定会补全回放与历史信息，确认摘要必须取自判定前的原始提案。
    const token = sha256(JSON.stringify(proposal))
    const decision = judgeProposal(scope, proposal, { cwd, config })
    const claim = proposal.scope === 'memory' && proposal.action === 'add' ? claimWords(proposal.claim) : null
    if (decision.merge && !(claim !== null && claims.has(claim))) {
      eligible.push({ proposal, decision, token })
      if (claim !== null) claims.add(claim)
    } else {
      withheld.push({ id: proposal.id, kind: `${proposal.scope}/${proposal.action}`, target: proposal.target,
        reason: decision.merge ? 'duplicate-claim (same batch)' : decision.reason })
    }
  }
  if (eligible.length === 0) {
    out({ storeScope: scope, eligible: [], withheld }, flags.json, 'No pending proposals currently pass the adoption gate.')
    return
  }
  process.stdout.write(`\n${eligible.length} proposal(s) will be applied in ${scope} scope and exported:\n`)
  for (const { proposal, decision } of eligible) {
    process.stdout.write(`  ${proposal.id}  ${proposal.scope}/${proposal.action}  ${proposal.target}  ${oneLine(proposal.claim)}\n`)
    process.stdout.write(`    risk: ${decision.risk?.risk ?? proposal.risk ?? 'unknown'}${decision.risk?.escalate?.length ? ` (${decision.risk.escalate.join(', ')})` : ''}\n`)
    const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
    for (const item of evidence) {
      process.stdout.write(`    evidence: ${oneLine(item.session, 100)} / ${oneLine(item.step, 100)} / ${oneLine(item.signal, 100)}\n`)
    }
    if (proposal.scope === 'skill' && proposal.patch?.after) {
      process.stdout.write(`    proposed skill body (sha256 ${sha256(proposal.patch.after).slice(0, 12)}):\n`)
      for (const line of proposal.patch.after.split(/\r?\n/)) process.stdout.write(`      ${oneLine(line, 500)}\n`)
    } else if (proposal.scope === 'memory') {
      process.stdout.write(`    memory claim: ${oneLine(proposal.claim, 500)}\n`)
      if (proposal.action === 'amend') process.stdout.write(`    replaces: ${proposal.target}\n`)
    }
  }
  if (withheld.length) {
    process.stdout.write(`\n${withheld.length} proposal(s) withheld because they do not pass the gate:\n`)
    for (const item of withheld) process.stdout.write(`  ${item.id}  ${item.kind}  ${item.target}  ${oneLine(item.reason, 240)}\n`)
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  let answer: string
  try {
    answer = await prompt.question('\nApply these proposals and export the resulting skills and memory? [y/N] ')
  } finally {
    prompt.close()
  }
  if (!/^y(es)?$/i.test(answer.trim())) {
    out({ storeScope: scope, confirmed: false, applied: [], withheld }, flags.json, 'No changes applied.')
    return
  }
  const cli = process.argv[1]
  const applied: string[] = []
  const failed: { id: string; status: number }[] = []
  for (const { proposal, token } of eligible) {
    const result = spawnSync(process.execPath, [cli, '--scope', scope, 'proposal', 'accept', proposal.id, '--review-token', token], {
      cwd,
      stdio: 'inherit',
    })
    if (result.status === 0) applied.push(proposal.id)
    else {
      failed.push({ id: proposal.id, status: result.status ?? 1 })
      break
    }
  }
  let exported = false
  if (applied.length) {
    const result = spawnSync(process.execPath, [cli, '--scope', scope, 'export', '--write'], { cwd, stdio: 'inherit' })
    exported = result.status === 0
    if (!exported) failed.push({ id: 'export', status: result.status ?? 1 })
  }
  const result = { storeScope: scope, confirmed: true, applied, failed, withheld, exported }
  const recovery = failed.length
    ? failed[0].id === 'export'
      ? '; proposals are merged, retry with `nebis export --write`'
      : '; fix the failure and rerun `nebis proposal accept --all` for the still-pending proposals'
    : ''
  out(result, false, `${applied.length}/${eligible.length} proposal(s) applied${exported ? ' and exported' : ''}${recovery}.`)
  if (failed.length) process.exit(2)
}

/**
 * Rebuild the generated `nebis-memory` after a change that the file renders.
 *
 * `nebis-memory` is a rendering of `memory.jsonl`, and only `export --write`
 * rebuilds it, so every command that changes which claims are live leaves a file
 * that says something the store no longer does. For a rollback that is the wrong
 * direction: the point is to take the claim out of the agent's context, and the
 * agent reads the file.
 *
 * Returns `null` when the export cannot be refreshed (an unreadable
 * `memory.jsonl`, or a `nebis-memory` that nebis did not write), so the caller
 * reports the rollback as done and the refresh as outstanding rather than
 * failing a rollback that already happened. Never throws: the store change is
 * committed by the time this runs.
 */
export function refreshMemorySkill(scope: string, cwd: string): MemorySkillRefresh {
  try {
    const home = os.homedir()
    // Only keep an *existing* rendering honest. A store that never exported has
    // no `nebis-memory` for a rollback to invalidate, and creating one here would
    // be a rollback doing an export's job — it also made `export` report
    // `unchanged` afterwards, because the file was already current.
    if (readSkill(scope, MEMORY_SKILL, { cwd, home }) === null) return null
    const preflight = preflightTeamHostExport({
      config: loadConfig(cwd, home),
      scope,
      cwd,
      home,
      source: 'auto-export',
    })
    if (preflight.applicable && !preflight.blocking.ok) {
      appendLedger(scope, preflight.ledgerRecord, { cwd, home })
      return {
        written: false,
        removed: false,
        refused: true,
        reason: 'team-admission-refused',
        blockingReasons: preflight.blocking.blockingReasons,
        skillTrust: preflight.skillTrust,
      }
    }
    const result = generateMemorySkill(scope, { cwd, home })
    if (result?.error) return null
    if (preflight.applicable) appendLedger(scope, preflight.ledgerRecord, { cwd, home })
    return { written: Boolean(result?.written), removed: Boolean(result?.removed) }
  } catch {
    return null
  }
}


/**
 * Put a skill back the way `accept` found it, after a settle that failed.
 *
 * Returns `null` when the store is where the review left it, or the reason it is
 * not. The caller must not claim a rollback it did not perform: a half-restored
 * store reported as clean is worse than the failure itself.
 */
export function undoSkillWrite(scope: string, target: string, previous: SkillRead | null, cwd: string): string | null | undefined {
  try {
    if (previous === null) removeSkill(scope, target, { reason: 'accept:settle-failed' }, { cwd })
    else writeSkill(scope, target, previous.text, { reason: 'accept:settle-failed' }, { cwd })
    return null
  } catch (err) {
    const failure = err as NodeJS.ErrnoException
    return failure.code ?? failure.message
  }
}

export function rejectPendingProposal(scope: string, id: string, flags: CliFlags, cwd: string): void {
    const pending = listProposals(scope, 'pending', { cwd }).find((row) => row.id === id)
    // A rolled-back or still-pending row is not a live change: a prepared
    // transaction that was recovered leaves `rolled_back` history behind, and
    // a pending row was never committed. Only merged/retired writes block.
    const liveMemoryWrites = pending?.scope === 'memory'
      ? memoryWrites(readMemory(scope, { cwd }), id).filter(
          (row) => row && row.status !== 'rolled_back' && row.status !== 'pending',
        )
      : []
    if (liveMemoryWrites.length > 0) {
      die(
        `${id} already has a memory change. Verify and finish acceptance before rollback: ` +
          `retry \`nebis proposal accept ${id}\` to settle the existing change; ` +
          'if a transaction journal remains, run `nebis doctor --recover-tx --write` first.',
        3,
      )
    }
    // Fail before moving the file when the ledger cannot record the rejection.
    assertLedgerWritable(scope, { cwd })
    const reason = flags.reason ?? 'manual'
    // `reasonSource: 'human'`: the sentence is the operator's, so it is not
    // classified into the kernel's refusal vocabulary even when it happens to
    // start with a phrase from it. Their words stay in `reason`.
    let moved = false
    try {
      moved = rejectProposalTx(scope, id, { reason, reasonSource: 'human' }, { cwd }).moved
    } catch (err) {
      if (err instanceof LedgerWriteError) {
        die(
          `${id} not rejected: ledger write failed (${err.code}): ${err.message}. ` +
            'The rejected file was written and the committed transaction journal kept; ' +
            `fix ledger.jsonl and re-run \`nebis proposal reject ${id}\` (or \`nebis doctor --recover-tx --write\`).`,
          3,
          err.code,
        )
      }
      throw err
    }
    if (!moved) {
      const done = settledCopy(scope, id, cwd)
      if (done) die(`${id} is already ${done.bucket}; nothing to reject`, 4)
      die(noProposalHere(id, scope, cwd), 2)
    }
    out({ id, rejected: true, reason }, flags.json, `${id} rejected (${reason})`)
    return
  }

export function rollbackProposal(scope: string, id: string, flags: CliFlags, cwd: string): void {
    const result = rollbackMergedProposal(scope, id, cwd, flags.reason ?? 'manual')
    if (!result.ok) {
      // 记忆已经回滚，即使提案移动失败，也不能继续导出旧规则。
      if (result.memoryChanged) refreshMemorySkill(scope, cwd)
      // Rolling back something already rolled back is settled, not a rule
      // refusal: "no merged proposal" hid the fact that the proposal is one
      // directory away, in `rolled_back/`. `merged` does NOT count — that is the
      // normal state before a rollback, so treating it as settled reported a
      // failed rollback as "nothing to do" and hid the real reason (a missing
      // stored version).
      const done = settledCopy(scope, id, cwd)
      if (done && done.bucket !== 'merged') die(`${id} is already ${done.bucket}; nothing to roll back`, 4)
      die(result.error, 3)
    }
    // A rolled-back memory claim is still in `nebis-memory` until the generated
    // skill is rebuilt, because that file is a rendering of `memory.jsonl` and
    // nothing keeps the two in step. The rollback's whole purpose is to take the
    // claim out of the agent's context, so it is not finished until the file the
    // agent actually reads has stopped carrying it. `export --write` is the only
    // thing that rebuilds it; calling it here is the same step, made atomic with
    // the decision that invalidated it.
    const refreshed = refreshMemorySkill(scope, cwd)
    out(
      {
        id,
        rolledBack: true,
        beforeHash: result.beforeHash,
        afterHash: result.afterHash,
        ...(refreshed === null ? {} : { memorySkill: refreshed }),
      },
      flags.json,
      `${id} rolled back${result.beforeHash ? ` to ${result.beforeHash}` : ''}` +
        (refreshed === null
          ? ''
          : refreshed.refused
            ? `\nhost export refused by team admission gate: ${refreshed.blockingReasons.join(', ') || 'unknown'} (run \`nebis doctor --skills\`)`
            : `\n${refreshed.removed ? 'nebis-memory removed (no active claims left)' : 'nebis-memory rebuilt'}` +
              (refreshed.written ? '' : ' (already current)')),
    )
    return
  }
