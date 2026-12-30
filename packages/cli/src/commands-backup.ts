/**
 * `nebis ops backup` and `nebis ops restore`: preview-first local store backups.
 *
 * Both are subcommands of the existing `ops` group (no new top-level command).
 */
import os from 'node:os'
import path from 'node:path'

import { BackupError, applyRestore, planBackup, planRestore, readBackup, writeBackup } from './backup.js'
import { VERSION, die, out } from './cli-core.js'
import { defaultWriteScope } from './scope.js'
import { ensureMachineIgnore, layout, withStoreLock } from './store.js'
import { exists } from './util.js'
import type { BackupPlan, BackupSkippedEntry, BackupWriteResult, RestoreApplyResult, RestorePlan } from './backup.js'
import type { CliFlags } from './types.js'

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function defaultTarget(scope: string, home: string, now: Date = new Date()) {
  const stamp = now.toISOString().replace(/[-:.]/g, '')
  return path.join(home, '.nebis-backups', `nebis-${scope}-${stamp}`)
}

function skippedText(skipped: BackupSkippedEntry[]) {
  if (!skipped.length) return null
  const byReason = new Map<string, string[]>()
  for (const item of skipped) {
    const list = byReason.get(item.reason) ?? []
    list.push(item.path)
    byReason.set(item.reason, list)
  }
  return `skipped: ${[...byReason.entries()].map(([reason, items]) => `${items.join(', ')} (${reason})`).join('; ')}`
}

function resolveBackupScope(flags: CliFlags, cwd: string, home: string) {
  const scope = flags.scope ?? defaultWriteScope({ cwd, home })
  if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`, 2)
  const root = layout(scope, { cwd, home }).root
  if (!exists(root)) die(`no ${scope} store at ${root} — run nebis init first`, 2)
  return { scope, root }
}

export function cmdBackup(flags: CliFlags, args: string[], cwd: string) {
  if (args.length > 1) die('usage: nebis ops backup [backup-dir] [--scope project|user] [--write] [--json]', 2)
  const home = os.homedir()
  const { scope, root } = resolveBackupScope(flags, cwd, home)
  const backupDir = args[0] !== undefined ? path.resolve(cwd, args[0]) : defaultTarget(scope, home)
  try {
    const plan = planBackup({ root, backupDir, scope })
    const result: BackupPlan | BackupWriteResult = flags.write
      ? withStoreLock(scope, () => writeBackup({ root, backupDir, scope, kernelVersion: VERSION }), { cwd, home })
      : plan
    const files = result.entries.map((entry) => ({ path: entry.path, size: entry.size, sha256: entry.sha256 }))
    const lines = [
      result.dryRun ? 'backup plan (dry run — add --write to create)' : 'backup created',
      `scope: ${scope}`,
      `source: ${root}`,
      `target: ${backupDir}`,
      `files: ${result.count} (${formatBytes(result.bytes)})`,
      ...(result.skipped.length > 0 ? [skippedText(result.skipped)] : []),
      ...(result.dryRun && result.targetExists ? [`WARNING — target already exists; --write would refuse to overwrite it: ${backupDir}`] : []),
      ...(result.dryRun
        ? ['no files were written. re-run with --write to create this backup.']
        : [`manifest: ${result.manifestFile}`]),
    ]
    out(
      {
        dryRun: result.dryRun,
        scope,
        root,
        backupDir,
        createdAt: result.createdAt,
        format: result.format,
        schema: result.schema,
        count: result.count,
        bytes: result.bytes,
        files,
        skipped: result.skipped,
        targetExists: result.dryRun ? Boolean(result.targetExists) : false,
        written: !result.dryRun,
        manifestFile: result.dryRun ? null : result.manifestFile,
      },
      flags.json,
      lines.join('\n'),
    )
  } catch (err) {
    if (err instanceof BackupError) die(err.message, err.exitCode)
    throw err
  }
}

export function cmdRestore(flags: CliFlags, args: string[], cwd: string) {
  if (args.length !== 1) die('usage: nebis ops restore <backup-dir> [--scope project|user] [--exact] [--write] [--json]', 2)
  const home = os.homedir()
  const backupDir = path.resolve(cwd, args[0])
  const exact = Boolean(flags.exact)
  try {
    const verified = readBackup(backupDir)
    const manifestScope = verified.manifest.scope
    if (flags.scope !== undefined && flags.scope !== manifestScope) {
      throw new BackupError(`backup scope ${manifestScope} does not match --scope ${flags.scope}; restore into a store of the same scope`)
    }
    const scope = manifestScope
    const root = layout(scope, { cwd, home }).root
    const freshPlan = () => {
      const plan = planRestore({ backupDir, root, exact })
      if (flags.write && plan.pendingTransaction) {
        throw new BackupError(
          `store has an unfinished transaction journal at ${path.join(root, '.tx', 'active.json')}; ` +
            'run `nebis doctor --recover-tx --write` before restoring',
        )
      }
      if (flags.write && plan.pendingRestoreJournal) {
        throw new BackupError(
          `store has an unfinished restore journal at ${path.join(root, '.restore-journal', 'active.json')}; ` +
            'run `nebis doctor --recover-tx --write` before restoring',
        )
      }
      return plan
    }
    const result: RestorePlan | RestoreApplyResult = flags.write
      ? withStoreLock(scope, () => {
          // A store created by an older kernel lacks newer machine-local
          // entries (notably `.restore-quarantine/`); restore is a write path,
          // so backfill the ignore rules before it can create that directory.
          ensureMachineIgnore(root, scope)
          return applyRestore({ plan: freshPlan(), backupDir, exact })
        }, { cwd, home })
      : freshPlan()
    const changed = result.changes.filter((entry) => entry.action !== 'unchanged')
    const modeLabel = result.mode === 'exact' ? 'exact (extra files quarantined)' : 'safe (extra files preserved)'
    const ledgerCheckpointNote =
      'restore replaces ledger.jsonl with the backup copy (history rolls back to the backup point); ' +
      'verify an externally stored checkpoint with `nebis ops ledger checkpoint verify` to detect a rewritten or truncated history'
    const lines = [
      result.dryRun ? `restore plan (${modeLabel}, dry run — add --write to apply)` : `restore complete (${modeLabel})`,
      `scope: ${scope}`,
      `backup: ${backupDir} (created ${result.manifest.createdAt ?? 'unknown'})`,
      `target: ${root}`,
      `ledger history: ${ledgerCheckpointNote}`,
      `changes: create ${result.counts.create}, update ${result.counts.update}, unchanged ${result.counts.unchanged}, ${result.mode === 'exact' ? 'quarantine' : 'preserved'} extra ${result.counts.extra}`,
      ...changed.map((entry) => `  ${entry.action} ${entry.path} (${entry.size} bytes${entry.action === 'update' ? `, was ${entry.currentSize} bytes` : ''})`),
      ...(result.extra.length > 0
        ? [
            result.mode === 'exact'
              ? 'extra files (not in backup; moved to .restore-quarantine/ in exact mode):'
              : 'preserved (not in backup; left untouched in safe mode — use --exact to quarantine them):',
            ...result.extra.map((entry) => `  ${entry.path} (${entry.size} bytes)`),
          ]
        : []),
      ...(result.mode === 'exact'
        ? ['exact quarantine: extra files are retained in .restore-quarantine/ (machine-local, gitignored); delete manually only after audit review']
        : []),
      ...(result.pendingTransaction
        ? [
            `WARNING — target has an unfinished transaction journal at ${path.join(root, '.tx', 'active.json')}; --write will refuse until \`nebis doctor --recover-tx --write\` runs`,
          ]
        : []),
      ...(!result.dryRun && result.consistency
        ? [
            `post-restore consistency: ${result.consistency.ok ? 'ok' : 'issues detected'} ` +
              `(store=${result.consistency.store.ok ? 'ok' : result.consistency.store.issues.length}, ` +
              `proposals=${result.consistency.proposals.ok ? 'ok' : result.consistency.proposals.issues.length}, ` +
              `ledger=${result.consistency.ledger.ok ? 'ok' : 'mismatch/damaged'})`,
          ]
        : []),
      ...(result.dryRun
        ? ['no files were changed. re-run with --write to apply.']
        : [`restored: ${result.restored} file(s)`]),
    ]
    out(
      {
        dryRun: result.dryRun,
        mode: result.mode,
        scope,
        root,
        backupDir,
        manifest: result.manifest,
        manifestFile: result.manifestFile,
        counts: result.counts,
        changes: result.changes,
        extra: result.extra,
        quarantinedExtra: result.dryRun ? [] : (result.quarantinedExtra ?? []),
        quarantineDir: result.dryRun ? null : (result.quarantineDir ?? null),
        consistency: result.dryRun ? null : (result.consistency ?? null),
        pendingTransaction: result.pendingTransaction,
        ledgerCheckpointNote,
        verified: true,
        written: !result.dryRun,
        restored: result.dryRun ? 0 : result.restored,
      },
      flags.json,
      lines.join('\n'),
    )
  } catch (err) {
    if (err instanceof BackupError) die(err.message, err.exitCode)
    throw err
  }
}
