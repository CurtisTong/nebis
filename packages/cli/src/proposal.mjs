/**
 * Filing, reviewing and rolling back a proposal: `propose`, `proposal *`.
 *
 * The largest command group after `doctor`, and the one that owns the hash
 * fences, so it reads better on its own than in the middle of a dispatcher.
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

/**
 * Honest verification status for a proposal: distinguishes rules backed by a
 * verified scripted replay run from text-only before/after pairs or unverified
 * claims so non-scripted rules are never mistaken for script-verified ones.
 */
export function verificationStatusOf(proposal) {
  if (proposal?.action === 'retire') {
    return { status: 'not-applicable', verified: true, label: 'retire' }
  }
  if (proposal?.scope === 'skill') {
    const replay = proposal.replay
    const selection = replay?.selection
    const selected =
      Number(selection?.attempt) > 1 ||
      Number(selection?.unreadable) > 0 ||
      (Array.isArray(selection?.copies) && selection.copies.length > 0)
    if (
      !selected &&
      replay?.verdict === 'improved' &&
      replay?.stale !== true &&
      replay?.verifiable !== false &&
      replay?.candidateVerified === true &&
      replay?.taskChanged !== true &&
      passesGate(proposal, {}, replay).pass
    ) {
      return { status: 'verified-replay', verified: true, label: 'verified (scripted replay)' }
    }
    if (
      !replay &&
      proposal.verification === 'before-after' &&
      typeof proposal.beforeAfter?.before === 'string' &&
      typeof proposal.beforeAfter?.after === 'string' &&
      proposal.beforeAfter.before.trim() &&
      proposal.beforeAfter.after.trim()
    ) {
      return {
        status: 'unverified-before-after',
        verified: false,
        label: 'unverified (before-after only; no check script)',
      }
    }
    return { status: 'unverified', verified: false, label: 'unverified (no check script)' }
  }
  if (Array.isArray(proposal?.escalate) && proposal.escalate.some((r) => String(r).startsWith('evidence-'))) {
    return { status: 'unverified', verified: false, label: 'unverified (no observed/scripted check)' }
  }
  return { status: 'unverified-evidence-only', verified: false, label: 'unverified (observed evidence only; no check script)' }
}

async function acceptAllInteractively(scope, cwd, config, flags) {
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

export function cmdProposal(flags, args, cwd) {
  const { scope, config } = resolveContext({ flags, cwd })
  const action = args[0] ?? 'list'
  const id = args[1]

  // One attended decision for the current set of proposals that independently
  // pass the ordinary gate. Each write still goes through `accept <id>` in a
  // fresh process, preserving its lock, hash fences, and audit record.
  if (action === 'accept' && flags.all) {
    if (id !== undefined) die('proposal accept --all cannot be combined with a proposal id', 2)
    return acceptAllInteractively(scope, cwd, config, flags)
  }

  if (action === 'list') {
    const broken = []
    const read = (bucket) => listProposals(scope, bucket, { cwd, onError: (err) => broken.push(err) })
    const pending = read('pending')
    const merged = read('merged')
    const rejected = read('rejected')
    const rolledBack = read('rolled_back')
    const elsewhere = pendingInOtherScopes(scope, cwd)
    // Each proposal is judged on its own run, but a reviewer reads them together:
    // three proposals that each cleared a one-sided test are not three independent
    // 95% findings. Say so where the reviewer is looking, and do not try to price
    // it exactly — the sample sizes differ and a fake "16%" is worse than a
    // sentence.
    const gatePending = pending.filter((entry) => entry?.scope === 'skill')
    const notes =
      gatePending.length > 1
        ? [
            `${gatePending.length} pending skill proposals were each judged on their own; judging several at once raises the chance that at least one is noise`,
          ]
        : []
    // `rejected (0)` while a file sits in rejected/ reads as an empty bucket. The
    // unreadable files are named at the bottom, but the count has to admit them
    // where it is read.
    const heading = (bucket, count, label = bucket) => {
      const hidden = broken.filter((err) => err.bucket === bucket).length
      return hidden > 0 ? `${label} (${count}, ${hidden} unreadable)` : `${label} (${count})`
    }
    out(
      {
        // `scope` on a proposal means the *kind* of change (`skill`/`memory`); the
        // store it lives in had no name in this payload at all, so a script
        // filtering proposals by `scope === 'user'` silently matched nothing — the
        // exact confusion this kernel's own code hit once. `storeScope` is the
        // unambiguous one, and every `scope` field below keeps its old meaning.
        storeScope: scope,
        pending,
        merged,
        rejected,
        rolledBack,
        elsewhere,
        notes,
        // `bucket` makes the count attributable: "rejected (0)" while a file sits
        // in rejected/ is only understandable next to the bucket it could not be
        // read from.
        unreadable: broken.map((err) => ({
          file: err.file,
          bucket: err.bucket ?? null,
          message: err.message,
        })),
      },
      flags.json,
      [
        heading('pending', pending.length),
        ...pending.map((p) => {
          // `high` alone sends the reviewer into every file to find out whether
          // this is routine (`replay-missing`) or serious (evidence citing a
          // session nobody saw). The reason is one short field; put it here.
          // The batch index is where a reviewer decides what to open, so the
          // two facts that say "this run is not an independent measurement" have
          // to be visible here and not only in `show`: a body measured by more
          // than one card. `selection` was computed when the proposal was filed
          // — the list says so rather than re-reading every run file per row,
          // and `accept` re-hydrates before deciding.
          const measured = Number(p.replay?.selection?.cards ?? 0)
          const vStatus = p.scope === 'skill' ? verificationStatusOf(p) : null
          const tags = [
            ...(Array.isArray(p.escalate) ? p.escalate : []),
            ...(measured > 1 ? [`measured-by-${measured}-cards`] : []),
          ]
          const replayTag = tags.some((tag) => /^(?:measured-by-|replay-|run-selected|run-history|card-copy)/.test(String(tag)))
          if (vStatus && !vStatus.verified && !replayTag) tags.push('unverified')
          const why = tags.length > 0 ? `  [${tags.join(' ')}]` : ''
          // `claim` is agent-written and can carry a newline; `proposal list` is the
          // human gate's index, where a forged line reads as kernel output.
          return `  ${p.id}  ${String(p.risk ?? '?').padEnd(4)}  ${p.scope}/${p.action}  ${p.target}  ${oneLine(p.claim)}${why}`
        }),
        '',
        heading('merged', merged.length),
        ...merged.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
        '',
        heading('rejected', rejected.length),
        ...rejected.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}  ${p.reason ?? ''}`),
        '',
        heading('rolled_back', rolledBack.length, 'rolled back'),
        ...rolledBack.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
        ...(elsewhere.length > 0
          ? ['', `pending in other scopes: ${elsewhere.map((e) => `${e.scope}=${e.count}`).join(', ')}  (add --scope <name> to review them)`]
          : []),
        ...(notes.length > 0 ? ['', ...notes.map((note) => `note: ${note}`)] : []),
        ...(broken.length > 0
          ? [
              '',
              `WARNING — ${broken.length} proposal file(s) could not be read and are not listed:`,
              ...broken.map((err) => `  ${oneLine(err.file)}  (${oneLine(err.message)})`),
            ]
          : []),
      ].join('\n'),
    )
    return
  }

  if (!id) die(`proposal ${action} requires an id`, 2)
  try {
    assertProposalId(id)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }

  if (action === 'show') {
    const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
    const found = buckets
      .flatMap((bucket) => listProposals(scope, bucket, { cwd }).map((proposal) => ({ ...proposal, bucket })))
      .find((proposal) => proposal.id === id)
    if (!found) die(noProposalHere(id, scope, cwd), 2)
    const measured = measuredCommands(scope, found, { cwd })
    // What actually stands behind each cited signal.
    //
    // The gate asks "was this session observed producing this signal", and the
    // answer is a set of layers: the kernel parsed four corrections out of a
    // transcript, and the model typed a fifth. Both make the signal "observed",
    // so a reviewer who wants to know which one this claim leans on has to see
    // the split. It is reported here and not escalated: deciding that a typed
    // observation is weaker evidence is a judgement, and the gate does not make
    // judgements about content.
    const observed = observedSessions(scope, cwd)
    const evidenceProvenance = (Array.isArray(found.evidence) ? found.evidence : []).map((entry) => {
      const counts = observed.observedLayerCounts?.[entry?.session]?.[entry?.signal] ?? {}
      const observedTotal = Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0)
      return {
        session: entry?.session ?? null,
        step: entry?.step ?? null,
        signal: entry?.signal ?? null,
        observed: observedTotal,
        layers: counts,
      }
    })
    const notes = []
    // One thing the kernel *can* tell apart from a real measurement: a card whose
    // two commands are the same string. It measures nothing about the change, and
    // saying so is a fact about the card, not a guess about whether the commands
    // read the artifact.
    if (measured && measured.input !== 'artifact-stdin' && typeof measured.baseline === 'string' && measured.baseline === measured.candidate) {
      notes.push('baseline and candidate are the same command — this run measures nothing about the change')
    }
    // Counted live rather than read back from the proposal: the field stored at
    // `propose` time is a snapshot, and "how many cards measured this body" is
    // exactly the kind of fact a reviewer needs to see as it stands *now*.
    const history = measured ? replayRunHistory(scope, found.replay?.runId, { cwd }) : null
    if (history && history.cards > 1) {
      // `map(oneLine)` would pass the index as `oneLine`'s `max` and truncate
      // the second and third card names to one and two characters.
      const shown = history.otherCards.slice(0, 3).map((card) => oneLine(card)).join(', ')
      const rest = history.otherCards.length > 3 ? `, +${history.otherCards.length - 3} more` : ''
      notes.push(
        `this body was also measured by ${history.otherCards.length === 1 ? 'another card' : `${history.otherCards.length} other cards`} (${shown}${rest}); each card counts as its own measurement, so compare them before trusting this run`,
      )
    }
    const verificationRequired = found.scope === 'skill' ? resolveSkillVerification(found, config) : null
    const verificationStatus = verificationStatusOf(found)
    const verificationLine = verificationRequired
      ? `verification required: ${verificationRequired.required}${verificationRequired.ruleIndex !== null ? ` (rule #${verificationRequired.ruleIndex})` : ' (store config)'}`
      : null
    const verificationStatusLine = `verification status: ${verificationStatus.label}`
    const relatedQuery = [
      found.claim,
      found.when,
      ...(Array.isArray(found.aliases) ? found.aliases : []),
      ...(Array.isArray(found.tags) ? found.tags : []),
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' ')
    const related =
      found.bucket === 'pending' && found.action !== 'retire'
        ? findRelatedAssets(relatedQuery, scope, cwd, {
            limit: 3,
            excludeMemoryId: found.memoryId ?? null,
            excludeSkill: found.scope === 'skill' ? found.target : null,
            excludeClaims: [found.claim],
            config,
          })
        : Array.isArray(found.related)
          ? found.related
          : []
    out(
      {
        bucket: found.bucket,
        storeScope: scope,
        proposal: found,
        ...(measured ? { measured } : {}),
        ...(evidenceProvenance.length > 0 ? { evidenceProvenance } : {}),
        ...(notes.length > 0 ? { notes } : {}),
        ...(verificationRequired ? { verificationRequired } : {}),
        verificationStatus,
        ...(related.length > 0 ? { related } : {}),
      },
      flags.json,
      [
        `${found.id}  ${found.bucket}  ${found.scope}/${found.action}  ${found.target}`,
        // Each bucket now carries the time it was decided; show whichever applies,
        // so "when" never has to be read out of the ledger by hand.
        found.ts
          ? [
              `created: ${found.ts}`,
              found.appliedAt ? `applied: ${found.appliedAt}` : null,
              found.rejectedAt ? `rejected: ${found.rejectedAt}` : null,
              found.rolledBackAt ? `rolled back: ${found.rolledBackAt}` : null,
            ]
              .filter(Boolean)
              .join('  ')
          : null,
        `claim: ${oneLine(found.claim)}`,
        `risk: ${found.risk ?? '?'}${found.escalate?.length ? ` (${found.escalate.join(', ')})` : ''}`,
        verificationLine,
        verificationStatusLine,
        ...(related.length > 0
          ? [
              'related (check for conflicts):',
              ...related.map((item) => `  [${item.scope}/${item.kind}] ${item.id} (score=${item.score}) — ${oneLine(item.text)}`),
            ]
          : []),
        `evidence: ${(found.evidence ?? []).map((entry) => `${oneLine(entry.session)}:${entry.step}:${entry.signal}`).join(', ')}`,
        ...(evidenceProvenance.length > 0
          ? [
              `provenance: ${evidenceProvenance
                .map((entry) => {
                  if (entry.observed === 0) return `${oneLine(entry.signal)} never observed`
                  const split = Object.entries(entry.layers)
                    .map(([layer, n]) => `${layer} ${n}`)
                    .join(', ')
                  return `${oneLine(entry.signal)} seen ${entry.observed}× (${split})`
                })
                .join(' · ')}`,
            ]
          : []),
        `replay: ${found.replay ? JSON.stringify(found.replay) : 'none'}`,
        measured
          ? `measured: baseline \`${oneLine(measured.baseline ?? '(none)', 200)}\`  candidate \`${oneLine(measured.candidate ?? '(none)', 200)}\`` +
            `${measured.task ? `  (card ${oneLine(measured.task)}, ${measured.score ?? '?'}, ${measured.runs ?? '?'} runs)` : ''}`
          : null,
        ...(measured?.input === 'artifact-stdin' ? ['input: distinct artifact snapshots on stdin'] : []),
        ...notes.map((note) => `note: ${note}`),
        found.forced
          ? `forced: yes — overrode ${(found.overrode ?? []).join(', ') || 'nothing recorded'}`
          : null,
        found.patch?.after ? `\n--- patch.after ---\n${previewPatch(found.patch.after)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    return
  }

  const release = acquireStoreLock(scope, { cwd })
  try {
  if (action === 'accept') {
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

  if (action === 'reject') {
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

  if (action === 'rollback') {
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

  die(`unknown proposal action: ${action}`, 2)
  } catch (error) {
    if (error instanceof ValidationError) die(error.message, 3)
    throw error
  } finally {
    release()
  }
}

export const claimWords = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

export function applyMemoryHistory(proposal, memory) {
  proposal.baseHash = null
  // Retiring a claim is a human decision. Re-adding the same words used to
  // come back as a plain low-risk add, so retirement could be undone by the
  // next reflection pass without anyone noticing — the same hole `promote`
  // had with rolled-back claims.
  const wanted = claimWords(proposal.claim)
  const existing = memory.filter((entry) => entry && claimWords(entry.claim) === wanted)
  proposal.revives = existing
    .filter((entry) => entry.status === 'retired' || entry.status === 'rolled_back')
    .map((entry) => ({ id: entry.id, status: entry.status }))
  proposal.duplicates = existing
    .filter((entry) => entry.status === 'merged')
    .map((entry) => entry.id)
}

export function applyRejectionHistory(proposal, config, rejected) {
  // A target that keeps coming back after being rejected is a loop, not an
  // insight. Counting it here puts the number in `proposal list` before anyone
  // re-reads the body; the window is the audit window, because "recently" has to
  // mean the same thing in both places.
  //
  // What counts as "the same thing" depends on the scope. `target` is the skill
  // name for a skill proposal, so it identifies the subject. For memory it is
  // the literal string `memory.jsonl` on every proposal, so counting by target
  // would let three unrelated claims escalate a fourth, brand-new one — and a
  // memory `add` is the one change that is meant to stay additive and low risk.
  // There the claim text is the subject.
  const rejectWindowDays = Number(config.AUTO_MERGE_ROLLBACK_DAYS) > 0 ? Number(config.AUTO_MERGE_ROLLBACK_DAYS) : 7
  const since = Date.now() - rejectWindowDays * 86400000
  const wantedClaim = claimWords(proposal.claim)
  const repeated = rejected.filter((entry) => {
    if (!entry || entry.scope !== proposal.scope) return false
    if (proposal.scope === 'skill') {
      if (entry.target !== proposal.target) return false
    } else if (claimWords(entry.claim) !== wantedClaim) {
      return false
    }
    const at = Date.parse(entry.rejectedAt ?? entry.ts ?? '')
    return Number.isFinite(at) && at >= since
  })
  if (repeated.length > 0) proposal.repeatRejected = repeated.length
}

export function checkProposalLimit(config, pending, incoming) {
  const configuredMax = Number(config.MAX_PROPOSALS_PER_BATCH)
  const maxProposals = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : 3
  if (pending + incoming > maxProposals) {
    die(`proposal limit reached (${pending}/${maxProposals} pending); review or reject pending proposals first`, 3)
  }
}

export function cmdPropose(flags, args, cwd) {
  const { scope, config } = resolveContext({ flags, cwd })
  const text = flags.file ? fs.readFileSync(flags.file, 'utf8') : null
  if (!text) die('propose expects --file <path> (a proposal JSON written by the reflecting agent)', 2)

  let proposal
  try {
    proposal = JSON.parse(text)
  } catch (err) {
    die(`proposal file is not valid JSON: ${err.message}`, 2)
  }

  try {
    assertProposalShape(proposal)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 3)
    throw err
  }

  // The kernel refuses every preset change at accept, so filing one only
  // creates a pending entry that can never be merged — and it occupies a slot
  // in MAX_PROPOSALS_PER_BATCH while it waits.
  if (proposal.scope === 'preset') {
    die(
      'the kernel never applies preset changes: edit the profile yourself and do not file a proposal',
      3,
    )
  }

  // `config` is an action the schema allows and the kernel never applies: the
  // memory branch of `accept` handles add/amend/retire and dies on anything
  // else. A filed one therefore held a pending slot for ever — the same
  // deadlock the preset refusal above exists to prevent, reached by another
  // route. Refused with the same shape rather than left to fail at accept,
  // because `--force` cannot clear it either.
  if (proposal.action === 'config') {
    die(
      'the kernel never applies a config change: edit config.json yourself, or file a memory add/amend/retire',
      3,
    )
  }

  if (touchesProtected(proposal, { cwd })) {
    die('rule-tampering: proposals may not modify risk rules, thresholds or budgets', 3)
  }

  // Same rule as `record`: the kernel knows which repository it is in; a
  // proposal does not get to name a different one.
  delete proposal.project
  hydrateReplay(scope, proposal, { cwd, strict: true })

  let existing = null
  if (proposal.scope === 'skill') {
    try {
      assertProposalSkillName(proposal.target)
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 3)
      throw err
    }
    existing = readSkill(scope, proposal.target, { cwd })
    const inherited = existing ? null : inheritedSkill(scope, proposal.target, cwd)
    if (proposal.action === 'amend' && !existing) {
      die(
        inherited
          ? `amend target is a ${inherited.scope}-scope skill, not ${scope}: re-run with --scope ${inherited.scope}`
          : `amend target does not exist: ${proposal.target}`,
        3,
      )
    }
    if (proposal.action === 'add' && existing) proposal.action = 'amend'
    proposal.baseHash = existing ? existing.hash.slice(0, 12) : null
    // Shadowing is allowed — a project may legitimately override a user skill —
    // but it must be a decision, not an accident of scope resolution.
    proposal.shadows = inherited ? { scope: inherited.scope, hash: inherited.hash } : null
  } else if (proposal.scope === 'memory') {
    if (proposal.action === 'amend' || proposal.action === 'retire') {
      if (typeof proposal.memoryId !== 'string' || proposal.memoryId === '') {
        die(`${proposal.action} needs memoryId (the id of a merged memory entry)`, 3)
      }
      const target = readMemory(scope, { cwd }).find(
        (entry) => entry && entry.id === proposal.memoryId && entry.status === 'merged',
      )
      if (!target) die(`memory entry not found or not merged: ${proposal.memoryId}`, 3)
      proposal.baseHash = memoryHash(target)
    } else if (proposal.action === 'add') {
      delete proposal.memoryId
      applyMemoryHistory(proposal, readMemory(scope, { cwd }))
    }
  }

  applyRejectionHistory(proposal, config, listProposals(scope, 'rejected', { cwd }))

  const release = acquireStoreLock(scope, { cwd })
  try {
  const settled = settledCopy(scope, proposal.id, cwd)
  if (settled) {
    die(`${proposal.id} was already ${settled.bucket}; proposal ids are not reusable`, 3)
  }

  const pending = listProposals(scope, 'pending', { cwd })
  if (pending.some((row) => row.id === proposal.id) ||
      (proposal.scope === 'memory' && memoryWrites(readMemory(scope, { cwd }), proposal.id).length)) {
    die(`${proposal.id} already exists in pending proposals or memory history. Choose another id.`, 3)
  }
  checkProposalLimit(config, pending.length, 1)

  const usage = proposalUsage(scope, proposal, cwd, config)
  let risk
  try {
    risk = classify(proposal, config, usage, { cwd })
  } catch (err) {
    if (err instanceof RiskError) die(err.message, 3)
    throw err
  }

  const relatedQuery = [
    proposal.claim,
    proposal.when,
    ...(Array.isArray(proposal.aliases) ? proposal.aliases : []),
    ...(Array.isArray(proposal.tags) ? proposal.tags : []),
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ')
  const related =
    proposal.action !== 'retire'
      ? findRelatedAssets(relatedQuery, scope, cwd, {
          limit: 3,
          excludeMemoryId: proposal.memoryId ?? null,
          excludeSkill: proposal.scope === 'skill' ? proposal.target : null,
          excludeClaims: [proposal.claim],
          config,
        })
      : []

  const saved = writeProposal(
    scope,
    { ...proposal, risk: risk.risk, escalate: risk.escalate, ...(related.length > 0 ? { related } : {}) },
    { cwd },
  )
  // `storeScope`, so the payload never leaves the reader guessing whether `scope`
  // is the kind of change or the store. `scope` keeps its documented meaning.
  const lines = [`${saved.id}  ${saved.risk}  ${saved.scope}/${saved.action}  ${saved.target}`]
  if (related.length > 0) {
    lines.push('related (check for conflicts):')
    for (const item of related) {
      lines.push(`  [${item.scope}/${item.kind}] ${item.id} (score=${item.score}) — ${oneLine(item.text)}`)
    }
  }
  out({ ...saved, storeScope: scope }, flags.json, lines.join('\n'))
  } finally {
    release()
  }
}

/** The "not here" message, with the scope that has it when there is one. */
export function noProposalHere(id, scope, cwd) {
  const other = proposalElsewhere(id, scope, cwd)
  return other
    ? `no proposal ${id} in ${scope} scope; it is ${other.bucket} in ${other.scope} — re-run with --scope ${other.scope}`
    : `no proposal ${id} in ${scope} scope`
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

/**
 * The target-state fences an accepted skill change has to clear.
 *
 * These are not risk rules — `--force` cannot carry them either — because they
 * describe a store that no longer matches the proposal: the body changed under
 * it, the name appeared, or the target it promised to edit is gone. Applying it
 * anyway would overwrite a human's edit or resurrect a deleted skill.
 *
 * One definition, because the judge and the store both need it: `judgeProposal`
 * refuses on it, and `report`/`explain` print that refusal. A preview that
 * re-derived these five checks would eventually disagree with the command it
 * previews, which is the one thing a "would pass now" answer may not do.
 *
 * `currentSkill` is passed in (null when the name is free) rather than read here,
 * so the predicate stays pure and testable.
 */
export function skillFence(proposal, currentSkill) {
  if (proposal?.scope !== 'skill') return null
  if (proposal.action === 'add' && currentSkill) {
    // A body identical to the patch is this proposal's own interrupted apply, not
    // a target a human took meanwhile. Refusing that as `add-over-existing` filed
    // a change that is already live under `rejected/` — finishing it is the only
    // outcome that leaves the record matching the store. Anything else is the
    // fence's job.
    if (proposal.patch?.after === currentSkill.text) return null
    return 'add-over-existing: the target now exists; re-propose it as amend'
  }
  if (proposal.action === 'amend' && !currentSkill) {
    return `amend target does not exist: ${proposal.target}`
  }
  if ((proposal.baseHash === null || proposal.baseHash === undefined) && currentSkill) {
    return 'base hash is null but the target exists'
  }
  // The same interrupted apply one action over: an `amend` that wrote its body and
  // died before the settle. The store now holds the patch, so the recorded base
  // hash cannot match — that mismatch is this proposal's own doing, not a human's
  // edit. Without this the change stays live and the record says `rejected`, which
  // is the state the `add` branch above exists to prevent. A body that differs
  // from the patch is still the fence's job.
  if (proposal.action === 'amend' && proposal.baseHash && currentSkill &&
      proposal.patch?.after === currentSkill.text) {
    return null
  }
  if (proposal.baseHash) {
    if (!currentSkill) return `base hash ${proposal.baseHash} was recorded but the target is missing`
    if (currentSkill.hash.slice(0, 12) !== proposal.baseHash) {
      return (
        `base hash mismatch: current ${currentSkill.hash.slice(0, 12)} != proposal ${proposal.baseHash}; ` +
        'the skill changed since the proposal'
      )
    }
  }
  return null
}

function proposalUsage(scope, proposal, cwd, config, usage) {
  const observations = usage ?? observedSessions(scope, cwd)
  if (proposal.scope !== 'skill') return observations
  const budget = skillDescriptionUsage(scope, cwd, config, { proposal, sources: usage?.skillSources })
  return { ...observations, ...budget }
}

/**
 * What `proposal accept` would decide about one pending proposal, without doing it.
 *
 * The one place the order of checks lives. `accept` calls it and acts on the
 * answer; `report` and `explain` call it and print the answer. A preview that
 * kept its own copy of the sequence would drift from the command it previews —
 * and the panel turns the answer into a button, so a drift is a button that does
 * the opposite of what it says.
 *
 * `{ merge: true, risk, overrode }` — accept would apply the proposal.
 * `{ merge: false, type, settle, reason, message, exit, code, category, tone }`
 * — accept would refuse it:
 *
 *   settle: true   accept moves the proposal to `rejected/` with `reason`. A
 *                  structural rule or a target fence; `--force` cannot reach it.
 *   settle: false  accept leaves the proposal waiting (risk, replay gate).
 *                  `--force` carries it past, and `overrode` then names what
 *                  the human overrode.
 *
 * `reason` is the sentence the kernel stores or prints, `message` the line
 * `accept` dies with and `exit` its code, so neither side re-writes them.
 * `code`/`category`/`tone` are `refusal.mjs`'s names for the refusal — for a
 * settling one they are what `moveProposal` will stamp, because both derive
 * from the same sentence.
 *
 * `report` 共享会话与技能快照，依次计算每份提案生效后的预算。
 * `accept` 则在判定时读取最新快照。
 *
 * Throws what reading the store throws. A caller that must not fail (`report`)
 * catches it and says the kernel could not judge the proposal.
 */
export function judgeProposal(scope, proposal, { cwd, config = {}, force = false, usage = null, memory = null } = {}) {
  const id = proposal?.id
  // `memory` is an optional snapshot a caller that judges many proposals
  // already holds; without it every pending memory proposal re-reads the file.
  const entries = proposal?.scope === 'memory' && id ? (memory ?? readMemory(scope, { cwd })) : []
  const writes = memoryWrites(entries, id)
  const refuse = (type, settle, reason, message, exit = 3, named = refusalOf(reason)) => ({
    merge: false,
    type,
    settle: settle && !writes.length,
    reason,
    message,
    exit,
    ...named,
  })
  // 1. Shape. A proposal filed by an older kernel, by hand, or by an agent that
  //    skipped validation is settled here rather than left waiting forever.
  try {
    assertProposalShape(proposal)
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err
    return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
  }
  if (config?.teamPolicyInvalid === true) {
    return refuse(
      'policy',
      false,
      'team-manifest-invalid(the configured team manifest is invalid)',
      `${id} refused: team-manifest-invalid(the configured team manifest is invalid)`,
    )
  }
  // 2. Hydrate the cited replay run before anything reads `proposal.replay`:
  //    `classify` reads `proposal.replay.verdict`, which only exists after
  //    hydration. Classifying first reported `replay-run-missing` for a proposal
  //    whose run was present and whose real refusal was something else entirely.
  const replayRun = hydrateReplay(scope, proposal, { cwd, strict: false })
  // 3. Structural risk, before the store is consulted: a body that governs its
  //    own review is unusable whatever the store says about its target.
  try {
    classify(proposal, config, {}, { cwd })
  } catch (err) {
    if (!(err instanceof RiskError)) throw err
    return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
  }
  // 4. The skill's name and the target fence: the store may have moved under the
  //    proposal (the body edited, the name taken, the target deleted).
  let currentSkill = null
  if (proposal.scope === 'skill') {
    try {
      assertProposalSkillName(proposal.target)
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
    }
    currentSkill = readSkill(scope, proposal.target, { cwd })
    const fence = skillFence(proposal, currentSkill)
    if (fence !== null) return refuse('target', true, fence, `${id} rejected: ${fence}`)
  }
  // 5. Preset changes are never applied, so `--force` must not be a prerequisite
  //    for getting rid of one: free the slot and say why, before the risk gate.
  if (proposal.scope === 'preset') {
    const reason = 'preset-changes-are-never-applied: edit the profile yourself'
    return refuse(
      'rule',
      true,
      reason,
      `${id} rejected: preset changes are never applied by the kernel — edit the profile yourself`,
      4,
    )
  }
  const appliedId = writes.length ? appliedMemory(scope, proposal, entries, writes) : null
  if (writes.length && !appliedId) {
    const reason = 'cannot verify interrupted memory change'
    return refuse('target', false, reason, `${id}: ${reason}. Inspect memory.jsonl before retrying.`)
  }
  // 提案等待期间可能已有相同内容被采纳或退役。仅排除本次已核实的写入。
  if (proposal.scope === 'memory' && proposal.action === 'add') {
    applyMemoryHistory(proposal, entries.filter((row) => row !== writes[0]))
  }
  // 6. 与提交提案时相同，按应用这份补丁后的常驻描述计算预算。
  const counted = proposalUsage(scope, proposal, cwd, config, usage)
  let risk
  try {
    risk = classify(proposal, config, counted, { cwd })
  } catch (err) {
    if (!(err instanceof RiskError)) throw err
    return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
  }
  // 7. The two a human can wave through. Neither settles the proposal.
  const overrode = []
  if (risk.risk === 'high') {
    const why = risk.escalate.join(', ') || 'rule'
    if (!force) {
      return refuse(
        'risk',
        false,
        why,
        `${id} is high risk (${why}) — needs a human; re-run with --force after reviewing`,
        3,
        refusalOf(risk.escalate[0] ?? 'high-risk'),
      )
    }
    overrode.push(`risk:${risk.escalate.join('+') || 'rule'}`)
  }
  const gate = passesGate(proposal, config, replayRun)
  if (!gate.pass) {
    if (!force) return refuse('gate', false, gate.reason, `${id} blocked by replay gate: ${gate.reason}`)
    overrode.push(`gate:${gate.reason}`)
  }
  // 8. A memory amend or retire rewrites one named claim. `accept` checks the
  //    fence at the moment it writes, which is after the two a human can wave
  //    through — so it belongs here, after them, and not among the structural
  //    refusals above. Reading it does not change the answer for a proposal
  //    nobody forces: the risk table already made every amend and retire high.
  if (!appliedId && proposal.scope === 'memory' && (proposal.action === 'amend' || proposal.action === 'retire')) {
    const fence = memoryFence(proposal, entries)
    if (fence.error !== null) return refuse('target', true, fence.error, `${id} rejected: ${fence.error}`)
  }
  return { merge: true, risk, overrode, ...(appliedId ? { appliedId } : {}) }
}

export function settledCopy(scope, id, cwd) {
  for (const bucket of ['merged', 'rolled_back', 'rejected']) {
    const found = listProposals(scope, bucket, { cwd }).find((proposal) => proposal?.id === id)
    if (found) return { bucket, proposal: found }
  }
  return null
}

// A skill body may be up to 256 KiB. Printing all of it in a terminal buries
// the review it is meant to support; `--json` still carries the whole thing.
export const PATCH_PREVIEW_LINES = 40

export const PATCH_PREVIEW_CHARS = 4000


export function previewPatch(text) {
  const lines = text.split('\n')
  if (lines.length <= PATCH_PREVIEW_LINES && text.length <= PATCH_PREVIEW_CHARS) return text
  const shown = lines.slice(0, PATCH_PREVIEW_LINES).join('\n').slice(0, PATCH_PREVIEW_CHARS)
  // Count what was actually cut: the limit can bite on characters inside the
  // first line, so subtracting the line budget would report a negative number.
  const shownLines = shown.split('\n').length
  const restLines = Math.max(0, lines.length - shownLines)
  return (
    `${shown}\n[... ${restLines} more line(s) and ` +
    `${Math.max(0, text.length - shown.length)} character(s); use --json for the full body]`
  )
}

/**
 * How many usable runs of the same measurement precede the cited one.
 *
 * A proposal cites one run; the gate checks that the run measured this body and
 * improved. Nothing in that asks how many runs the author had to take before one
 * improved — and each attempt raises the chance that a null effect produces the
 * one result the gate admits. Running the same measurement again is a *selection*
 * once you cite the later run, so the second one is escalated to a human rather
 * than merged silently.
 *
 * A measurement is identified by the card **id**, the candidate body and the
 * baseline body — not by the card's text. `taskHash` was tried and it is not an
 * identity: adding a comment field to a card changes the hash without changing
 * what runs, so a one-field edit reset the attempt count and the guard only ever
 * caught accidents. Editing a card keeps it the same card; writing a *new* card
 * is what starts a new measurement, and a new card is a new file in a directory
 * the store tracks.
 *
 * `cards`/`otherCards` count the *other* cards that measured this same body. They
 * are reported, never escalated: two cards for one body is also how a team
 * measures two aspects of the same change, and a reviewer can tell the two apart
 * by reading the cards.
 *
 * `environmentHash` is deliberately excluded from the identity — it hashes
 * `PATH`, so a card could reset its own attempt count by changing an environment
 * variable. Runs whose commands never ran are not measurements and do not count:
 * re-running after a broken invocation is not a second attempt at the same
 * measurement.
 */
export function replayRunHistory(scope, citedId, { cwd } = {}) {
  let unreadable = 0
  const runs = listReplayRuns(scope, { cwd, onError: () => { unreadable += 1 } })
  const cited = runs.find((entry) => entry?.id === citedId)
  if (!cited) return { attempt: 1, total: 0, unreadable, cards: 0, otherCards: [], copies: [] }
  const named = (value) => (typeof value === 'string' && value !== '' ? value : 'none')
  const bodyKey = (entry) => `${named(entry.candidateHash)}:${named(entry.targetHash)}`
  const cardOf = (entry) => named(entry.task)
  const usable = runs.filter((entry) => runBlocker(entry) === null)
  const sameBody = usable.filter((entry) => bodyKey(entry) === bodyKey(cited))
  const sameCard = sameBody
    .filter((entry) => cardOf(entry) === cardOf(cited))
    .sort((a, b) => String(a.finished ?? a.started ?? a.id).localeCompare(String(b.finished ?? b.started ?? a.id)))
  const index = sameCard.findIndex((entry) => entry.id === citedId)
  const cards = [...new Set(sameBody.map(cardOf))].sort()
  // The same measurement under a second name. The group key is the card id, so
  // writing a *new* card file resets the attempt count — and an agent that wants
  // a run that improved can copy its own card and get attempt 1 back. What that
  // cannot hide is that both cards ran the *same commands*: a definition is the
  // two commands, the score, the sample size, the executor and the cwds, all of
  // which the run already records. Two cards with one definition on one body are
  // the same measurement whatever they are called.
  //
  // A team measuring two aspects of one change gives the two cards different
  // commands, so this does not fire on that. Legacy runs (no `candidateHash`)
  // are excluded: `none:none` would group unrelated old measurements together.
  const definitionKey = (entry) =>
    JSON.stringify([
      entry.baseline?.cmd ?? null,
      entry.candidate?.cmd ?? null,
      entry.score ?? null,
      entry.runs ?? null,
      entry.executor?.type ?? null,
      entry.executor?.image ?? null,
      entry.baseline?.cwd ?? null,
      entry.candidate?.cwd ?? null,
    ])
  const copies = cited.candidateHash
    ? [...new Set(sameBody.filter((entry) => definitionKey(entry) === definitionKey(cited)).map(cardOf))]
        .filter((card) => card !== cardOf(cited))
        .sort()
    : []
  return {
    attempt: index < 0 ? 1 : index + 1,
    total: sameCard.length,
    unreadable,
    cards: cards.length,
    otherCards: cards.filter((card) => card !== cardOf(cited)),
    copies,
  }
}

export function hydrateReplay(scope, proposal, { cwd, strict = false } = {}) {
  const runId = proposal?.replay?.runId
  if (!runId) return null

  let run
  try {
    run = readReplayRun(scope, runId, { cwd })
  } catch (err) {
    if (err instanceof ValidationError) {
      if (strict) die(err.message, 3)
      return null
    }
    throw err
  }
  if (!run) {
    if (strict) die(`replay run not found: ${runId}`, 3)
    return null
  }
  if (proposal.scope === 'skill' && (!run.target || run.target !== proposal.target)) {
    if (strict) die(`replay run ${runId} targets ${run.target ?? 'nothing'}, not ${proposal.target}`, 3)
    return null
  }
  // The run measured a *body*, not a name. Compared against the body the
  // proposal will change — read here rather than from `proposal.baseHash`,
  // because `hydrateReplay` runs before that is computed.
  //
  // Four cases, and only the first two are usable evidence:
  //   run has no `targetHash` key  -> written before the field, unverifiable
  //   hash === current body        -> measured this body (or measured its absence)
  //   hash !== current body        -> stale: the body changed after the run
  //   null and a body exists now   -> the body appeared after the run
  const current = proposal.scope === 'skill' ? readSkill(scope, proposal.target, { cwd }) : null
  const currentHash = current ? current.hash.slice(0, 12) : null
  const recordsHash = Object.prototype.hasOwnProperty.call(run, 'targetHash')
  const stale = proposal.scope !== 'skill' || !recordsHash ? null : run.targetHash !== currentHash

  // What the candidate command was pointed at, and what accept is about to
  // write. A run that cannot name its candidate body measured "a candidate",
  // which is not the change under review — `candidateVerified` is `null` then,
  // and the gate refuses it the same way it refuses a stale body. A run written
  // before the field and a card that named no artifact are the same case here:
  // neither can vouch for a body.
  const candidateHash = typeof run.candidateHash === 'string' ? run.candidateHash : null
  const bodyAfter =
    proposal.scope === 'skill' && typeof proposal.patch?.after === 'string' ? proposal.patch.after : null
  const candidateExpected = bodyAfter === null ? null : sha256(bodyAfter).slice(0, 12)
  const candidateVerified =
    candidateHash === null || candidateExpected === null ? null : candidateHash === candidateExpected

  // The card that produced the numbers, compared with the card on disk now. A
  // run pins the exact commands it executed; editing the card afterwards changes
  // what "this task" means, so the numbers describe a task that no longer exists.
  // `null` means the run predates the field — unverifiable, not changed.
  const taskChanged = (() => {
    if (typeof run.taskHash !== 'string') return null
    let currentTask = null
    try {
      currentTask = readReplayTask(scope, run.task, { cwd })
    } catch {
      currentTask = null
    }
    // A deleted card is not a change: the run is the surviving record of it.
    if (currentTask === null) return null
    try {
      return replayTaskHash(validateReplayTask(currentTask, run.task)) !== run.taskHash
    } catch {
      // A card that no longer validates is changed past recognition.
      return true
    }
  })()

  proposal.replay = {
    runId,
    // No `cases` key: the runner executes one baseline/candidate pair, and a
    // field fixed at 1 implied a multi-case feature that does not exist.
    runs: run.runs,
    // Carried through so the gate can tell a full-strength run from one that
    // was executed with fewer samples than the card asked for.
    runsRequested: run.runsRequested ?? run.runs,
    runsOverridden: Boolean(run.runsOverridden),
    baseline: run.baseline?.mean ?? 0,
    candidate: run.candidate?.mean ?? 0,
    sigma: run.sigma ?? 0,
    verdict: run.verdict ?? 'not_run',
    // Enough of the run's gate inputs for read-only views (`proposal list/show`)
    // to report the same verified/unverified conclusion as `accept`.
    target: run.target ?? null,
    score: run.score ?? null,
    delta: Number.isFinite(run.delta) ? run.delta : (run.candidate?.mean ?? 0) - (run.baseline?.mean ?? 0),
    ...(Number.isFinite(run.se) ? { se: run.se } : {}),
    ...(Number.isFinite(run.minEffect) ? { minEffect: run.minEffect } : {}),
    warnings: Array.isArray(run.warnings) ? run.warnings : [],
    parseErrors: Number(run.parseErrors ?? 0),
    baselineUnscored: run.baselineUnscored === true,
    ...(run.passes ? { passes: run.passes } : {}),
    ...(typeof run.input === 'string' ? { input: run.input } : {}),
    ...(typeof run.baselineHash === 'string' ? { baselineHash: run.baselineHash } : {}),
    // Which card produced the numbers, and whether it still says the same thing.
    task: typeof run.task === 'string' ? run.task : null,
    taskHash: typeof run.taskHash === 'string' ? run.taskHash : null,
    taskChanged: taskChanged === true,
    // Which attempt of this measurement this run was. Derived here, from the
    // runs the store still holds, so `accept` sees a proposal waiting while more
    // runs appeared; `classify` reads it and never touches the filesystem.
    selection: replayRunHistory(scope, runId, { cwd }),
    // Which executor produced the numbers, so an isolation policy can be applied
    // at `propose` (visible in the list) and again at accept.
    executor: run.executor ?? null,
    executorType: typeof run.executor?.type === 'string' ? run.executor.type : null,
    // `targetHash` is what the run measured (`null` = no body existed); `stale`
    // is the comparison, and `verifiable` says whether the run recorded enough to
    // make one at all.
    ...(proposal.scope === 'skill'
      ? {
          targetHash: recordsHash ? run.targetHash : null,
          verifiable: recordsHash,
          stale: stale === true,
          candidateHash,
          candidateBound: candidateHash !== null,
          candidateVerified,
          ...(candidateExpected === null ? {} : { candidateExpected }),
        }
      : {}),
  }
  return run
}

/**
 * Replace a proposal's self-reported replay block with the kernel-written run
 * it cites. Strict mode is for `propose` (a cited-but-missing run is a
 * fabrication); accept mode is non-strict so a deleted run becomes a gate
 * failure that --force can still override by a human.
 */
/**
 * The commands a proposal's replay run actually executed.
 *
 * The gate binds a run to a body by hash: `candidateHash === sha256(patch.after)`
 * proves which bytes were on disk when the run started, not that the commands
 * read them. A card whose baseline is `false` and whose candidate is `true`
 * passes an `exit` gate cleanly while measuring nothing at all, and no check the
 * kernel can make tells that apart from a real measurement — the commands are
 * arbitrary programs. So `proposal show` prints them: the reviewer, who can read
 * `false` against `true`, is the control here, not the kernel.
 *
 * Deliberately not a heuristic. "The candidate command mentions the artifact" is
 * neither necessary (a script reads the file without naming it) nor sufficient
 * (a command can name a path and ignore it), so a warning built on it would be
 * noise that reads like a guarantee.
 */
export function measuredCommands(scope, proposal, { cwd } = {}) {
  const runId = proposal?.replay?.runId
  if (typeof runId !== 'string' || runId === '') return null
  let run
  try {
    run = readReplayRun(scope, runId, { cwd })
  } catch {
    // A run this proposal cites but the store can no longer read is already
    // reported by the gate; `show` must not fail over a missing detail.
    return null
  }
  if (!run || typeof run !== 'object') return null
  const baseline = typeof run.baseline?.cmd === 'string' ? run.baseline.cmd : null
  const candidate = typeof run.candidate?.cmd === 'string' ? run.candidate.cmd : null
  if (baseline === null && candidate === null) return null
  return {
    task: typeof run.task === 'string' ? run.task : null,
    ...(run.input === 'artifact-stdin' ? { input: run.input } : {}),
    score: typeof run.score === 'string' ? run.score : null,
    runs: Number.isInteger(run.runs) ? run.runs : null,
    baseline,
    candidate,
  }
}

/**
 * The same skill name can exist in several scopes. Writes default to one scope,
 * but reads resolve project -> user -> builtin, so a proposal can target a body
 * it cannot see. `add` over an inherited skill silently shadows it; `amend`
 * reports "does not exist" while `nebis skills` lists it.
 */
export function inheritedSkill(scope, name, cwd) {
  for (const other of ['project', 'user', 'builtin']) {
    if (other === scope) continue
    const found = readSkill(other, name, { cwd })
    if (found) return { scope: other, hash: found.hash.slice(0, 12) }
  }
  return null
}
