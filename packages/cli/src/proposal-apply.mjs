/**
 * Proposal accept/reject/rollback persistence.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { replayTaskHash, validateReplayTask } from './replay.mjs'
import { findRelatedAssets } from './recall.mjs'
import { RiskError, classify, passesGate, resolveSkillVerification, runBlocker, touchesProtected } from './risk.mjs'
import { discoverProjectRoot, findProjectRoot } from './scope.mjs'
import { ValidationError, assertProposalId, assertProposalShape, assertProposalSkillName } from './validate.mjs'
import { acquireStoreLock, amendMemory, appendProposalMemory, appliedMemory, memoryWrites, listProposals, listReplayRuns, memoryFence, moveProposal, memoryHash, readMemory, readSkill, removeSkill, showVersion, readReplayRun, readReplayTask, retireMemory, writeProposal, writeSkill } from './store.mjs'
import { refusalOf } from './refusal.mjs'
import { exists, oneLine, sha256, today } from './util.mjs'
import { die, out, resolveContext } from './cli-core.mjs'
import { observedSessions, pendingInOtherScopes, proposalElsewhere, rollbackMergedProposal, skillDescriptionUsage } from './views.mjs'
import { MEMORY_SKILL, generateMemorySkill } from './export.mjs'
import { applyMemoryHistory, claimWords, judgeProposal, noProposalHere, settledCopy, skillFence } from './proposal-validate.mjs'

export async function acceptAllInteractively(scope, cwd, config, flags) {
  if (flags.json) die('proposal accept --all is interactive and does not support --json', 2)
  if (flags.force) die('proposal accept --all never overrides the risk or replay gate; accept a reviewed proposal individually with --force', 2)
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    die('proposal accept --all requires an interactive terminal; review with `proposal list` and accept individual ids instead', 2)
  }
  const pending = listProposals(scope, 'pending', { cwd })
  const eligible = []
  const withheld = []
  const claims = new Set()
  for (const proposal of pending) {
    // 判定会补全回放与历史信息，确认摘要必须取自判定前的原始提案。
    const token = sha256(JSON.stringify(proposal))
    const decision = judgeProposal(scope, proposal, { cwd, config })
    const claim = proposal.scope === 'memory' && proposal.action === 'add' ? claimWords(proposal.claim) : null
    if (decision.merge && !claims.has(claim)) {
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
  let answer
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
  const applied = []
  const failed = []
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
function refreshMemorySkill(scope, cwd) {
  try {
    // Only keep an *existing* rendering honest. A store that never exported has
    // no `nebis-memory` for a rollback to invalidate, and creating one here would
    // be a rollback doing an export's job — it also made `export` report
    // `unchanged` afterwards, because the file was already current.
    if (readSkill(scope, MEMORY_SKILL, { cwd, home: os.homedir() }) === null) return null
    const result = generateMemorySkill(scope, { cwd, home: os.homedir() })
    if (result?.error) return null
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
function undoSkillWrite(scope, target, previous, cwd) {
  try {
    if (previous === null) removeSkill(scope, target, { reason: 'accept:settle-failed' }, { cwd })
    else writeSkill(scope, target, previous.text, { reason: 'accept:settle-failed' }, { cwd })
    return null
  } catch (err) {
    return err.code ?? err.message
  }
}

export function acceptProposal(scope, id, flags, cwd, config) {
    const proposal = listProposals(scope, 'pending', { cwd }).find((p) => p.id === id)
    if (!proposal) {
      // "Already merged" is the settled case the exit-code table reserves `4`
      // for; an id that exists nowhere is a bad invocation (`2`). Both used to
      // be a plain `die`, which reported `1` and told the caller nothing.
      const done = settledCopy(scope, id, cwd)
      if (done) die(`${id} is already ${done.bucket}; nothing to accept`, 4)
      die(noProposalHere(id, scope, cwd), 2)
    }
    if (flags['review-token'] !== undefined && flags['review-token'] !== sha256(JSON.stringify(proposal))) {
      die(`${id} changed after review. Review the pending proposal again.`, 3)
    }
    if (proposal.id !== id) die(`proposal ${id} is stored under a different id (${proposal.id})`, 3)
    const settled = settledCopy(scope, id, cwd)
    if (settled) {
      die(
        `${id} is already ${settled.bucket}; the pending copy is a duplicate (an interrupted move). ` +
          `Inspect ${id}.json in both directories before deleting either`,
        4,
      )
    }

    // One definition of "what would accept do with this", shared with `report`
    // and `explain`: the preview cannot drift from the command it previews,
    // because there is no second copy of the order for it to drift into.
    const decision = judgeProposal(scope, proposal, { cwd, config, force: Boolean(flags.force) })
    if (!decision.merge) {
      // A refusal that settles frees the pending slot with the kernel's own
      // sentence; one that does not leaves the proposal waiting for a human.
      if (decision.settle) moveProposal(scope, id, 'pending', 'rejected', { reason: decision.reason }, { cwd })
      die(decision.message, decision.exit)
    }
    const { risk, overrode: overrideReason } = decision

    let beforeHash = null
    let afterHash = null
    let memoryId = null
    // The body `accept` replaced, kept so a settle that fails can put it back.
    let previousSkill = null
    // False when the target already held this patch: an apply that died between the
    // write and the settle. There is then nothing to put back, and saying so is the
    // difference between a rollback and a claim of one.
    let wroteSkill = false
    if (proposal.scope === 'skill') {
      const text = proposal.patch?.after
      if (!text) die(`${id} has no patch.after to apply`)
      // What the target holds now, captured before the write: it is the only copy
      // of the previous body that does not depend on the version snapshot landing,
      // and it is what an interrupted apply has to put back.
      previousSkill = readSkill(scope, proposal.target, { cwd })
      try {
        if (previousSkill !== null && previousSkill.text === text) {
          // This proposal's own body is already on disk: finish it with the hashes
          // apply would have recorded, without writing again. For `add` there is no
          // prior body, so a rollback still removes the skill instead of restoring
          // an identical one; for `amend` the prior body is the one the proposal
          // recorded, and the interrupted write already stored it as a version — so
          // a rollback restores that instead of rewriting what it means to undo.
          afterHash = previousSkill.hash.slice(0, 12)
          beforeHash = proposal.action === 'amend' ? (proposal.baseHash ?? null) : null
        } else {
          const written = writeSkill(scope, proposal.target, text, { reason: `proposal:${id}` }, { cwd })
          beforeHash = written.before
          afterHash = written.after
          wroteSkill = true
        }
      } catch (err) {
        if (err instanceof ValidationError) {
          // Defence in depth: the judge already refuses an unusable body, so
          // nothing reaches here today. It stays because `writeSkill` guards
          // every writer, and a body that can never be applied must not keep a
          // pending slot — the same reason a refusal the judge settles moves the
          // proposal to `rejected/` before it dies.
          moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
          die(`${id} rejected: ${err.message}`, 3)
        }
        // A read-only or full store is a normal failure, not a bug: print the
        // cause instead of a stack trace, and say where the proposal stands.
        die(
          `${id} not applied: could not write skill ${proposal.target} (${err.code ?? err.message}). ` +
            `The proposal is still pending; fix the store and re-run.`,
          2,
        )
      }
    } else if (decision.appliedId) {
      memoryId = decision.appliedId
    } else if (proposal.scope === 'memory') {
      if (proposal.action === 'add') {
        const project = proposal.project ?? findProjectRoot(cwd, { home: os.homedir() })
        const entry = appendProposalMemory(scope, proposal, project, { cwd })
        memoryId = entry.id
      } else if (proposal.action === 'amend') {
        const amended = amendMemory(scope, proposal, { cwd })
        if (amended.error) {
          moveProposal(scope, id, 'pending', 'rejected', { reason: amended.error }, { cwd })
          die(`${id} rejected: ${amended.error}`, 3)
        }
        memoryId = amended.id
      } else if (proposal.action === 'retire') {
        const retired = retireMemory(scope, proposal, { cwd })
        if (retired.error) {
          moveProposal(scope, id, 'pending', 'rejected', { reason: retired.error }, { cwd })
          die(`${id} rejected: ${retired.error}`, 3)
        }
        memoryId = retired.id
      } else {
        die(`${id}: unknown memory action: ${proposal.action}`, 3)
      }
    }

    try {
      moveProposal(
        scope,
        id,
        'pending',
        'merged',
        {
          reason: 'accepted',
          risk: risk.risk,
          beforeHash,
          afterHash,
          memoryId,
          // 合并后的 memoryId 指向生效行，另存原提案的目标以便核验修订来源。
          ...(proposal.scope === 'memory' && proposal.action === 'amend' ? { sourceMemoryId: proposal.memoryId } : {}),
          // `--force` is a human override, not a pass. Record which rule was
          // overridden, or a forced merge is indistinguishable afterwards from
          // one that cleared the gate on its own evidence.
          forced: Boolean(flags.force),
          overrode: overrideReason,
        },
        { cwd },
      )
    } catch (err) {
      // 目标文件已落盘后，删除源文件或追加账本仍可能失败。此时不得撤销已合并的正文。
      if (settledCopy(scope, id, cwd)?.bucket === 'merged') {
        die(`${id} merged, but cleanup or ledger write failed (${err.code ?? err.message}). Inspect the proposal buckets and ledger.`, 2)
      }
      // The change is already in the store and the proposal is not settled. Left
      // there, it is live but the record says it never happened: the next `accept`
      // refuses it as `add-over-existing` and files it under `rejected/`, and a
      // rollback that only looks at `merged/` will never find it. Put the target
      // back so the retry starts from the store the proposal was reviewed against.
      //
      // Only a skill has a good inverse here. A memory entry is append-only, so it
      // is left in place and named instead — claiming a rollback that did not
      // happen would be worse than the failure.
      const left = proposal.scope !== 'skill' ? 'not-undoable'
        : wroteSkill ? undoSkillWrite(scope, proposal.target, previousSkill, cwd) : 'nothing-to-undo'
      const where = `${id} not settled: the store could not record the merge (${err.code ?? err.message}). `
      die(
        where +
          (proposal.scope !== 'skill'
            ? `The ${proposal.scope} change was written but the proposal is still pending; ` +
              `fix the store and retry accept to verify and settle the existing change.`
            : left === 'nothing-to-undo'
              ? `Skill ${proposal.target} already carried this patch before this run; the proposal is still ` +
                `pending. Fix the store and re-run to settle it.`
              : left === null
                ? `Skill ${proposal.target} was put back; the proposal is still pending. Fix the store and re-run.`
                : `Skill ${proposal.target} could not be put back either (${left}) — it now carries this patch ` +
                  `while the proposal is still pending. Inspect it before re-running.`),
        2,
      )
    }
    // Accepting over a body that cannot be restored creates a merge that can
    // never be undone. Nothing said so at write time, and `doctor` only found it
    // afterwards — an operator should hear it while the change is in front of
    // them, not in a later report.
    const rollbackNote = (() => {
      if (proposal.scope !== 'skill' || typeof beforeHash !== 'string') return null
      let shown = null
      try {
        shown = showVersion(scope, proposal.target, beforeHash, { cwd })
      } catch {
        shown = null
      }
      if (shown === null) {
        return `this merge unpins ${beforeHash}, which is no longer stored — it cannot be rolled back`
      }
      if (!shown.restorable) {
        // The version is already named in this sentence; the problem detail
        // starts by naming it again, so drop that prefix.
        const detail = String(shown.problems[0] ?? 'unusable').replace(
          new RegExp(`^version ${beforeHash} of ${proposal.target}\\s*`),
          '',
        )
        return `this merge cannot be rolled back: version ${beforeHash} of ${proposal.target} is unrestorable (${detail})`
      }
      return null
    })()
    // A skill accepted into a scope that the *current* repository shadows is dead
    // on arrival here. Propose-time recording cannot know: the shadowing copy may
    // have appeared while the proposal waited. Same warning `export` gives, at the
    // moment it matters.
    const shadowNote = (() => {
      if (proposal.scope !== 'skill') return null
      // NOTE: `proposal.scope` is the *kind* of change (skill/memory), not the
      // store scope, which is the outer `scope`. Mixing the two made every
      // comparison against it meaningless.
      //
      // Resolution order is project -> user -> builtin, most specific first, so
      // the first scope in that list holding the name is the copy that loads.
      const order = ['project', 'user', 'builtin']
      const winner = order.find((other) => readSkill(other, proposal.target, { cwd }))
      if (!winner || winner === scope) return null
      if (order.indexOf(winner) > order.indexOf(scope)) return null
      return (
        `${proposal.target} is stored in ${scope} scope, but ${winner} also has it and ` +
        'loads first, so this copy is not read in this repository'
      )
    })()
    const memoryRefreshed = proposal.scope === 'memory' && !flags['no-export'] ? refreshMemorySkill(scope, cwd) : undefined
    out(
      {
        id,
        applied: true,
        risk: risk.risk,
        ...(memoryRefreshed !== undefined ? { memoryRefreshed } : {}),
        ...(rollbackNote ? { rollbackWarning: rollbackNote } : {}),
        ...(shadowNote ? { shadowWarning: shadowNote } : {}),
      },
      flags.json,
      `${id} applied (${risk.risk})` +
        (memoryRefreshed?.written ? '\nExported nebis-memory.' : '') +
        (memoryRefreshed === null ? '\nRun `nebis export --write` once to expose it to hosts.' : '') +
        (rollbackNote ? `\nWARNING: ${rollbackNote}` : '') +
        (shadowNote ? `\nWARNING: ${shadowNote}` : ''),
    )
    return
  }

export function rejectPendingProposal(scope, id, flags, cwd) {
    const pending = listProposals(scope, 'pending', { cwd }).find((row) => row.id === id)
    if (pending?.scope === 'memory' && memoryWrites(readMemory(scope, { cwd }), id).length) {
      die(`${id} already has a memory change. Verify and finish acceptance before rollback.`, 3)
    }
    const reason = flags.reason ?? 'manual'
    // `reasonSource: 'human'`: the sentence is the operator's, so it is not
    // classified into the kernel's refusal vocabulary even when it happens to
    // start with a phrase from it. Their words stay in `reason`.
    const moved = moveProposal(scope, id, 'pending', 'rejected', { reason, reasonSource: 'human' }, { cwd })
    if (!moved) {
      const done = settledCopy(scope, id, cwd)
      if (done) die(`${id} is already ${done.bucket}; nothing to reject`, 4)
      die(noProposalHere(id, scope, cwd), 2)
    }
    out({ id, rejected: true, reason }, flags.json, `${id} rejected (${reason})`)
    return
  }

export function rollbackProposal(scope, id, flags, cwd) {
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
          : `\n${refreshed.removed ? 'nebis-memory removed (no active claims left)' : 'nebis-memory rebuilt'}` +
            (refreshed.written ? '' : ' (already current)')),
    )
    return
  }
