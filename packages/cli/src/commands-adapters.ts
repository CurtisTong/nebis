/**
 * `adapters` command implementation.
 *
 * Lists adapters and their verification matrix, and applies wiring plans.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import os from 'node:os'
import { allAdapters, hostCapabilityLevelOf, hostCapabilityMatrixOf, hostDegradationOf, inspectAll, verificationBadge } from './adapters.js'
import { applyPlan, formatPlan, planUnwiring, planWiring } from './wire.js'
import { discoverProjectRoot } from './scope.js'
import { EXIT_CODES, KERNEL_ROOT, assertProjectDirectory, die, finish, out } from './cli-core.js'
import type { CliFlags } from './types.js'
import type { AppliedPlan, WirePlan } from './wire.js'

export function cmdAdapters(flags: CliFlags, cwd: string) {
  const adapters = allAdapters({ cwd, kernelRoot: KERNEL_ROOT })
  if (flags['auto-recall']) {
    const chosen = adapters.find((a) => a.id === flags.tool || a.label === flags.tool)
    if (!flags.apply || flags.uninstall || !chosen?.capabilities?.autoRecall) {
      const recallHosts = adapters.filter((a) => a.capabilities?.autoRecall).map((a) => a.id).join(', ')
      die(`--auto-recall requires adapters --apply --tool ${recallHosts}`, 2)
    }
  }

  if (flags.apply || flags.uninstall) {
    const selected = flags.tool
      ? adapters.filter((a) => a.id === flags.tool || a.label === flags.tool)
      : adapters
    if (selected.length === 0) die(`unknown --tool: ${flags.tool}`, 2)

    // Hooks are a personal tool preference, not a project asset. Defaulting to
    // the user scope keeps `--apply` from silently editing a config that gets
    // committed and forced on the rest of the team.
    const scope = flags.scope ?? 'user'
    if (!['project', 'user'].includes(scope)) die(`invalid --scope: ${scope}`, 2)
    if (scope === 'project') assertProjectDirectory(scope, cwd)
    const home = os.homedir()
    // A project hook belongs at the repo root, not the subdirectory a shell
    // happened to start in.
    const planCwd = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd

    const explicitTool = Boolean(flags.tool)
    const plans: WirePlan[] = selected.map((a) =>
      flags.uninstall
        ? planUnwiring(a, { cwd: planCwd, home, scope, explicit: explicitTool })
         : planWiring(a, { cwd: planCwd, home, scope, command: flags['command'], autoRecall: flags['auto-recall'], kernelRoot: KERNEL_ROOT, explicit: explicitTool }),
    )
    const results: AppliedPlan[] = plans.map((plan) =>
      // `--uninstall` takes its own backups back out: it says "remove what nebis put
      // here", and a trail of `.nebis-*.bak` files is part of what it put there.
      applyPlan(plan, { write: flags.write, pruneBackups: Boolean(flags.uninstall) }),
    )

    // `action` describes the intent; `error` says the write did not happen. A failed
    // backup leaves the plan `update` with `applied: false`, and counting it as
    // written would report a file changed that is untouched.
    const errors = results.filter((r) => r.action === 'error' || r.error)
    const changed = results.filter(
      (r) => !r.error && ['create', 'update', 'remove'].includes(r.action),
    )

    const verb = flags.uninstall ? 'unwiring' : 'wiring'
    const lines = [
      flags.write ? `${verb} adapters (files written)` : `${verb} plan (dry run — add --write to apply)`,
      `scope: ${scope}`,
      '',
      ...results.map(formatPlan),
      '',
      changed.length === 0 && errors.length === 0
        ? 'nothing to change.'
        : flags.write
          ? `${changed.length} file(s) written; a .nebis-<ts>.bak backup was left beside each.`
          : `${changed.length} file(s) would change. Re-run with --write to apply.`,
    ]
    if (errors.length > 0) lines.push('', `${errors.length} adapter(s) refused — see the reason above.`)
    for (const failure of results.filter((r) => r.error)) lines.push(`  ${failure.label}: ${failure.error}`)
    const backups = results.filter((r) => r.backup).map((r) => r.backup)
    if (backups.length > 0) lines.push('', ...backups.map((b) => `backup: ${b}`))
    const pruned = results.reduce((sum, r) => sum + (r.prunedBackups ?? 0), 0)
    if (pruned > 0) {
      lines.push('', `${pruned} earlier .nebis-*.bak backup(s) removed; the file as it was before nebis is kept`)
    }

    const payload = {
      scope,
      dryRun: !flags.write,
      uninstall: Boolean(flags.uninstall),
        plans: results.map((r) => ({
          id: r.id,
          action: r.action,
          file: r.file ?? null,
          command: r.command ?? null,
          mechanism: r.mechanism ?? null,
          server: r.server ?? null,
          args: Array.isArray(r.args) ? r.args : null,
          reason: r.reason ?? null,
          // How many hook entries an unwiring removed: the text view says it, and
          // a script reading the JSON should not have to infer it from the action.
          removed: Number.isInteger(r.removed) ? r.removed : null,
          verified: r.verified ?? null,
          documented: r.documented ?? null,
          needsTrust: r.needsTrust ?? false,
          note: r.note ?? null,
          applied: r.applied ?? false,
          backup: r.backup ?? null,
        })),
    }
    finish(
      payload,
      flags.json,
      lines.join('\n'),
      errors.length > 0
        ? { code: EXIT_CODES.PARTIAL, error: `${errors.length} adapter(s) refused` }
        : {},
    )
    return
  }

  // The listing used to ignore `--tool` entirely: `adapters --tool nope` printed
  // all six rows and exited 0 while `adapters --apply --tool nope` refused the
  // same value — one command, two answers. Filtering is the honest reading of the
  // flag, and an id that matches nothing is a bad invocation here too.
  const listed = flags.tool
    ? adapters.filter((a) => a.id === flags.tool || a.label === flags.tool)
    : adapters
  if (flags.tool && listed.length === 0) {
    die(`unknown --tool: ${flags.tool} (known: ${adapters.map((a) => a.id).join(', ')})`, 2)
  }

  // `inspect` is what carries the verification matrix and the gaps; `allAdapters`
  // alone knows the tier but not what has been exercised.
  const inspected = inspectAll({ cwd, kernelRoot: KERNEL_ROOT })
  const rows = listed.map((a) => {
    const detail = inspected.find((row) => row.id === a.id)
    return {
      id: a.id,
      label: a.label,
      supportLevel: detail?.supportLevel ?? a.supportLevel ?? 'unverified',
      supportLabel: detail?.supportLabel ?? null,
      tier: a.tier,
      capabilityLevel: detail?.capabilityLevel ?? hostCapabilityLevelOf(a.tier),
      capabilities: a.capabilities ?? {},
      capabilityMatrix: detail?.capabilityMatrix ?? hostCapabilityMatrixOf(a.id),
      degradation: detail?.degradation ?? hostDegradationOf(a.id),
      mechanism: a.mechanism,
      source: a.source,
      package: a.packageName,
      version: a.packageVersion,
      resume: a.resume,
      verification: detail?.verification ?? { schema: false, runtime: false, events: false, e2e: false },
      verified: detail?.verified ?? 0,
      verifiedOn: detail?.verifiedOn ?? null,
      testedVersion: detail?.testedVersion ?? null,
      testedAt: detail?.testedAt ?? null,
      supportEvidence: detail?.supportEvidence ?? [],
      gaps: detail?.gaps ?? [],
      autoRecall: detail?.autoRecall,
    }
  })
  out(
    rows,
    flags.json,
    [
      'id                  support     cap   mechanism  source    pkg version  s r e 2e',
      ...rows.map(
        (r) =>
          `${r.id.padEnd(20)} ${String(r.supportLevel).padEnd(11)} ${String(r.capabilityLevel ?? '—').padEnd(5)} ${r.mechanism!.padEnd(10)} ${r.source!.padEnd(9)} ${(r.version ?? '-').padEnd(10)} ${verificationBadge(r.verification)} ${r.resume ?? ''}  ${r.autoRecall?.supported ? `recall ${r.autoRecall.event} (${r.autoRecall.optIn})` : r.autoRecall?.gap ?? ''}`,
      ),
      '',
      'capability matrix (SPEC-45):',
      ...rows.map((r) => {
        const matrix = r.capabilityMatrix
        const hooks = matrix?.supportedHooks?.length ? matrix.supportedHooks.join(',') : 'none'
        return `  ${r.id.padEnd(18)} hooks=${hooks}  pre=${matrix?.preExecutionBlock ?? 'n/a'}  post=${matrix?.postExecutionCapture ?? 'n/a'}  context=${matrix?.contextInjection ?? 'n/a'}  revoke=${matrix?.realtimeRevocation ?? 'n/a'}  isolation=${matrix?.taskIsolation ?? 'n/a'}  targets=${matrix?.policyCompileTargets?.length ? matrix.policyCompileTargets.join(',') : 'none'}  pretoolGuard=${matrix?.supportsPreToolGuard ? 'yes' : 'no'}`
      }),
      ...rows.flatMap((r) => [
        ...(r.degradation?.length
          ? [
              `  degradation ${r.id}:`,
              ...r.degradation.map((rule) =>
                `    - ${rule.capability}: ${rule.limitation} -> ${rule.fallbackBehavior}${rule.userAction ? ` [action: ${rule.userAction}]` : ''}`,
              ),
            ]
          : []),
      ]),
      '',
      'support=committed|verified-auxiliary|preview|unverified  cap=H0(full-hooks)|H0*(turn-hooks)|H1(plugin/mcp)  (preview/unverified rows show no committed level)',
      's=schema  r=runtime  e=events  2e=end to end — checks actually performed on this machine',
      'a dot is "not verified", not "broken"; `nebis doctor` names what is missing',
      '',
      'run `nebis adapters --apply` to see what wiring would change',
    ].join('\n'),
  )
}
