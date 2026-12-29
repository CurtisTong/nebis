/**
 * `schedule` command implementation.
 *
 * Plans the reflect/replay/audit jobs and emits cron or launchd units.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import os from 'node:os'
import { parseSchedule } from './risk.js'
import { discoverProjectRoot } from './scope.js'
import { oneLine } from './util.js'
import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import type { ResolvedConfig } from './scope.js'
import type { CliFlags } from './types.js'

interface ScheduleJob {
  id: string
  at: string
  args: string[]
  purpose: string
  command?: string
}

interface ScheduleJobs {
  daily: ScheduleJob
  weekly: ScheduleJob
  audit: ScheduleJob
  [name: string]: ScheduleJob
}

/** The three external jobs, in the order a reader should wire them. */
function scheduleJobs(config: ResolvedConfig, scope: string, rollback: boolean | undefined): ScheduleJobs {
  const daily = String(config.DAILY_BATCH ?? '22:00')
  const weekly = String(config.WEEKLY_REPLAY ?? 'SUN 21:00')
  const jobs: ScheduleJobs = {
    daily: {
      id: 'reflect',
      at: daily,
      args: ['reflect'],
      purpose: 'open a reflection batch when the queue has a learnable failure',
    },
    weekly: {
      id: 'replay',
      at: weekly,
      args: ['replay'],
      purpose: 'review replay tasks/runs; run `replay run <task>` for each',
    },
    // B2: the T+7 rollback is a command, not a daemon. It belongs in the plan
    // beside the other two, or "nobody runs the audit" stays the default.
    audit: {
      id: 'audit',
      at: weekly,
      args: rollback ? ['audit', '--rollback'] : ['audit'],
      purpose: rollback ? 'roll back stale merged items' : 'report stale merged items without rolling back',
    },
  }
  for (const job of Object.values(jobs)) {
    job.args.push('--scope', scope)
    job.command = `nebis ${job.args.join(' ')}`
  }
  return jobs
}

const SCHEDULE_JOB_IDS = ['reflect', 'replay', 'audit']

/**
 * A crontab block for every job (or one, when `--job` names it).
 *
 * The schedule is validated at config load, but `--emit` hands the result to
 * another program that will run it: a value `parseSchedule` cannot read is
 * refused here rather than printed as a line cron silently ignores.
 */
function cronBlock(jobs: ScheduleJobs, directory: string, onlyJob: string | null) {
  // cron 在 shell 解析引号之前处理百分号。
  const quoted = directory.replaceAll("'", "'\\''").replaceAll('%', '\\%')
  const lines: string[] = []
  for (const job of Object.values(jobs)) {
    if (onlyJob && job.id !== onlyJob) continue
    const at = parseSchedule(job.at)
    if (!at) die(`cannot emit ${job.id}: ${JSON.stringify(job.at)} is not a schedule time`, 3)
    lines.push(`# nebis: ${oneLine(job.id)} — ${oneLine(job.purpose)}`)
    lines.push(`${at.minute} ${at.hour} * * ${at.weekday ?? '*'} cd '${quoted}' && ${job.command}`)
  }
  return lines.join('\n')
}

/**
 * A launchd plist for one job.
 *
 * One plist runs one program, so this takes a job rather than all three.
 * ProgramArguments starts with `nebis`, which launchd's minimal PATH may not
 * resolve; the XML comment says so instead of burying a unit that never runs.
 */
function launchdUnit(jobs: ScheduleJobs, directory: string, jobId: string | null) {
  // The caller validates `--job` against the scheduled jobs before emitting.
  const job = Object.values(jobs).find((entry) => entry.id === jobId)!
  const escaped = directory.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const at = parseSchedule(job.at)
  if (!at) die(`cannot emit ${job.id}: ${JSON.stringify(job.at)} is not a schedule time`, 3)
  const interval = [
    '  <dict>',
    '    <key>Minute</key>',
    `    <integer>${at.minute}</integer>`,
    '    <key>Hour</key>',
    `    <integer>${at.hour}</integer>`,
    ...(at.weekday === null ? [] : ['    <key>Weekday</key>', `    <integer>${at.weekday}</integer>`]),
    '  </dict>',
  ].join('\n')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<!-- launchd runs with a minimal PATH; if `nebis` does not resolve there, replace it with the absolute path -->',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>com.nebis.${job.id}</string>`,
    '  <key>WorkingDirectory</key>',
    `  <string>${escaped}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>nebis</string>',
    ...job.args.map((arg) => `    <string>${arg}</string>`),
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    interval,
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '</dict>',
    '</plist>',
  ].join('\n')
}

export function cmdSchedule(flags: CliFlags, cwd: string) {
  const scope = resolvedScope(flags, cwd)
  const directory = scope === 'project' ? discoverProjectRoot(cwd) : fs.realpathSync(os.homedir())
  if (/[\u0000-\u001f\u007f]/.test(directory)) die('cannot schedule in a path containing control characters', 2)
  if (flags.rollback && flags.job && flags.job !== 'audit') die('--rollback only applies to the audit job', 2)
  const plan = scheduleJobs(loadConfig(directory), scope, flags.rollback)

  // B3: emit the unit, never write it. The kernel's "plain files, no daemon"
  // promise is what makes it safe to wire into six tools; a scheduler file it
  // wrote would be the first thing it left running on a machine by itself.
  if (flags.emit !== undefined) {
    const emit = String(flags.emit)
    if (!['cron', 'launchd'].includes(emit)) {
      die(`invalid --emit: ${oneLine(emit)} (expected cron or launchd)`, 2)
    }
    const jobId = flags.job === undefined ? null : String(flags.job)
    if (jobId !== null && !SCHEDULE_JOB_IDS.includes(jobId)) {
      die(`invalid --job: ${oneLine(jobId)} (expected ${SCHEDULE_JOB_IDS.join(', ')})`, 2)
    }
    if (emit === 'launchd' && jobId === null) {
      die('--emit launchd needs --job (one plist runs one command)', 2)
    }
    const unit = emit === 'cron' ? cronBlock(plan, directory, jobId) : launchdUnit(plan, directory, jobId)
    const note =
      emit === 'cron'
        ? 'stdout only — add these lines with `crontab -e`; the kernel does not write or install them'
        : `stdout only — save it as ~/Library/LaunchAgents/com.nebis.${jobId}.plist and load it with launchctl; the kernel does not write or install it`
    out({ emit, job: jobId, unit, note }, flags.json, unit)
    return
  }
  if (flags.job !== undefined) die('--job only applies with --emit cron|launchd', 2)

  const options = `--scope ${scope}${flags.rollback ? ' --rollback' : ''}`
  const payload = {
    daily: plan.daily,
    weekly: plan.weekly,
    audit: plan.audit,
    note: `Working directory ${oneLine(directory)}. The kernel only prints this plan and never installs it.`,
    emit: {
      cron: `nebis schedule ${options} --emit cron`,
      launchd: `nebis schedule ${options} --emit launchd --job ${flags.rollback ? 'audit' : '<reflect|replay|audit>'}`,
    },
  }
  out(
    payload,
    flags.json,
    [
      `daily   ${plan.daily.at}   ${plan.daily.command}`,
      `weekly  ${plan.weekly.at}   ${plan.weekly.command}`,
      `audit   ${plan.audit.at}   ${plan.audit.command}`,
      '',
      payload.note,
      `emit:   ${payload.emit.cron}`,
      `        ${payload.emit.launchd}`,
    ].join('\n'),
  )
}
