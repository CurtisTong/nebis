/**
 * SPEC-43: offline forensic bundle export.
 *
 * Packs sanitized incident context for one skill into a deterministic zip using
 * the zero-dependency zip writer. Nothing is executed and no absolute local
 * paths or secret tokens leave the sanitized bundle.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { readIngestedRuntimeEvidence, readRuntimeEvidenceChain } from './runtime-evidence.js'
import { buildAdmissionProvenance } from './skill-admission.js'
import { readSkillLock } from './skill-lock.js'
import { computeSkillPackage } from './skill-package.js'
import { appendLedger, layout, withStoreLock } from './store.js'
import { ensureDir, exists, sha256Bytes } from './util.js'
import { assertSkillName } from './validate.js'
import { createZip } from './zip.js'

export const FORENSICS_BUNDLE_FORMAT = 'nebis-forensic-bundle/v1'

export interface ForensicsFileDigest {
  name: string
  sha256: string
  bytes: number
}

export interface BuildForensicBundleOptions {
  cwd?: string
  home?: string
  outPath?: string
  write?: boolean
  now?: number | string
}

export interface BuildForensicBundleResult {
  ok: boolean
  dryRun: boolean
  written: boolean
  format: typeof FORENSICS_BUNDLE_FORMAT
  scope: string
  skill: string
  outPath: string
  entries: string[]
  files?: ForensicsFileDigest[]
  bytes?: number
  bundleSha256?: string
  ledgerEvent?: Record<string, unknown>
  error?: string
}

interface RedactionContext {
  storeRoot: string
  home: string
  cwd: string
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isoTime(now: number | string | undefined): string {
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now).toISOString()
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return new Date(Date.parse(now)).toISOString()
  return new Date().toISOString()
}

function replaceLiteral(text: string, needle: string, replacement: string): string {
  if (!needle) return text
  return text.split(needle).join(replacement)
}

/** Redact local paths and common secret token shapes from free text. */
export function redactForensicText(text: string, { storeRoot, home, cwd }: RedactionContext): string {
  let out = text
  const expandVariants = (root: string): string[] => {
    if (!root) return []
    const set = new Set<string>([root, path.resolve(root)])
    try {
      set.add(fs.realpathSync(root))
    } catch {
      /* path may not exist yet (preview) */
    }
    for (const candidate of [...set]) {
      const slash = candidate.replace(/\\/g, '/')
      if (slash !== candidate) set.add(slash)
    }
    return [...set]
  }
  const replacements: Array<{ needle: string; replacement: string }> = [
    ...expandVariants(storeRoot).map((needle) => ({ needle, replacement: '<store>' })),
    ...expandVariants(home).map((needle) => ({ needle, replacement: '<home>' })),
    ...expandVariants(cwd).map((needle) => ({ needle, replacement: '<home>' })),
  ].sort((a, b) => b.needle.length - a.needle.length)
  // Longest first so <store> wins over a parent <home>/<project> match.
  for (const { needle, replacement } of replacements) {
    out = replaceLiteral(out, needle, replacement)
  }
  // Any remaining user-home or generic absolute local path is redacted too.
  out = out.replace(/(?<![\w/])\/(?:Users|home)\/[^/\s"'`<>]+/g, '<home>')
  out = out.replace(/(?<![\w])(?:[A-Za-z]:[\\/])Users[\\/][^\\/\s"'`<>]+/gi, '<home>')
  out = out.replace(/(^|[\s"'`=:([{,;])(\/(?!\/)[^\s"'`<>\\|]+)/g, '$1<home>')
  out = out.replace(/(^|[\s"'`=:([{,;])([A-Za-z]:[\\/][^\s"'<>|]+)/g, '$1<home>')
  out = out.replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9._-]{6,}/g, '<redacted>')
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}\b/g, '<redacted>')
  out = out.replace(/\bAKIA[0-9A-Z]{12,}\b/g, '<redacted>')
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer <redacted>')
  return out
}

function redactValue(value: unknown, ctx: RedactionContext): unknown {
  if (typeof value === 'string') return redactForensicText(value, ctx)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, ctx))
  if (plainObject(value)) {
    const source =
      typeof (value as { toJSON?: unknown }).toJSON === 'function'
        ? (value as { toJSON: () => unknown }).toJSON()
        : value
    const out: Record<string, unknown> = {}
    if (plainObject(source)) {
      for (const [key, item] of Object.entries(source)) {
        out[redactForensicText(key, ctx)] = redactValue(item, ctx)
      }
    }
    return out
  }
  return value
}

function jsonText(value: unknown, ctx: RedactionContext): string {
  return `${JSON.stringify(redactValue(value, ctx), null, 2)}\n`
}

function eventMentionsSkill(event: Record<string, unknown>, name: string): boolean {
  if (event.skill === name || event.name === name) return true
  for (const key of ['skills', 'names', 'targets']) {
    if (Array.isArray(event[key]) && event[key].some((item) => item === name)) return true
  }
  if (Array.isArray(event.decisions)) {
    if (event.decisions.some((decision) => plainObject(decision) && decision.skill === name)) return true
  }
  return false
}

function filterRuntimeEvidenceForSkill(record: Record<string, unknown>, name: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record }
  const events = Array.isArray(record.events)
    ? record.events.filter((event) => plainObject(event) && event.skill === name)
    : undefined
  if (events) out.events = events
  const advisoryFindings = Array.isArray(record.advisoryFindings)
    ? record.advisoryFindings.filter((finding) => plainObject(finding) && finding.skill === name)
    : undefined
  if (advisoryFindings) out.advisoryFindings = advisoryFindings
  if (plainObject(record.evaluation)) {
    const evaluation: Record<string, unknown> = { ...record.evaluation }
    if (Array.isArray(record.evaluation.skillResults)) {
      evaluation.skillResults = record.evaluation.skillResults.filter(
        (result) => plainObject(result) && result.skill === name,
      )
    }
    if (plainObject(record.evaluation.skills)) {
      const skills = record.evaluation.skills
      evaluation.skills = Object.prototype.hasOwnProperty.call(skills, name) ? { [name]: skills[name] } : {}
    }
    if (Array.isArray(record.evaluation.violations)) {
      evaluation.violations = record.evaluation.violations.filter(
        (violation) => plainObject(violation) && violation.skill === name,
      )
    }
    if (Array.isArray(record.evaluation.advisoryNotes)) {
      evaluation.advisoryNotes = record.evaluation.advisoryNotes.filter(
        (note) => plainObject(note) && note.skill === name,
      )
    }
    if (advisoryFindings) evaluation.advisoryFindings = advisoryFindings
    if (events) evaluation.events = events
    out.evaluation = evaluation
  }
  return out
}

function writeBufferAtomic(file: string, buffer: Buffer): void {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeSync(fd, buffer)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmp, file)
  } catch (err: unknown) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* best-effort cleanup */
    }
    throw err
  }
}

/**
 * Build a sanitized offline forensic bundle for `name` in `scope`.
 * Without `write` this is a preview only.
 */
export function buildForensicBundle(
  scope: string,
  name: string,
  {
    cwd = process.cwd(),
    home = os.homedir(),
    outPath,
    write = false,
    now,
  }: BuildForensicBundleOptions = {},
): BuildForensicBundleResult {
  assertSkillName(name)
  const opts = { cwd, home }
  const storeRoot = layout(scope, opts).root
  const generatedAt = isoTime(now)
  const stamp = generatedAt.replace(/[^0-9A-Za-z._-]/g, '-')
  const targetOutPath = outPath !== undefined && outPath.trim() !== ''
    ? path.resolve(cwd, outPath)
    : path.join(layout(scope, opts).reports, `forensics-${name}-${stamp}.zip`)
  const ctx: RedactionContext = { storeRoot, home, cwd }
  const entries = new Map<string, string>()

  // quarantine record for this skill
  const quarantineFile = path.join(storeRoot, 'quarantine', `${name}.json`)
  if (exists(quarantineFile)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(quarantineFile, 'utf8'))
      entries.set('quarantine.json', jsonText(parsed, ctx))
    } catch (err: unknown) {
      entries.set(
        'quarantine.json',
        jsonText({ format: 'invalid-quarantine-record', error: errorMessage(err) }, ctx),
      )
    }
  }

  // revoked tokens filtered to this skill
  const revokedPath = path.join(storeRoot, 'policies', 'revoked-tokens.json')
  if (exists(revokedPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(revokedPath, 'utf8'))
      const record = plainObject(parsed) ? parsed : {}
      const tokens = Array.isArray(record.tokens)
        ? record.tokens.filter((token) => plainObject(token) && token.skill === name)
        : []
      entries.set(
        'revoked-tokens.json',
        jsonText(
          {
            format: typeof record.format === 'string' ? record.format : 'nebis-revoked-tokens/v1',
            schema: 1,
            tokens,
          },
          ctx,
        ),
      )
    } catch (err: unknown) {
      entries.set(
        'revoked-tokens.json',
        jsonText({ format: 'invalid-revoked-tokens', error: errorMessage(err) }, ctx),
      )
    }
  }

  // lockfile filtered to this skill + pinned MCP tools
  const lockRead = readSkillLock(scope, opts)
  if (lockRead.exists) {
    if (lockRead.ok && lockRead.lock) {
      const lock = lockRead.lock
      entries.set(
        'skills-lock.json',
        jsonText(
          {
            format: lock.format,
            schema: 1,
            skills: Object.prototype.hasOwnProperty.call(lock.skills, name) ? { [name]: lock.skills[name] } : {},
            ...(lock.mcpTools !== undefined ? { mcpTools: lock.mcpTools } : {}),
          },
          ctx,
        ),
      )
    } else {
      entries.set('skills-lock.json', jsonText({ format: 'invalid-skill-lock', error: lockRead.error ?? 'corrupt' }, ctx))
    }
  }

  // ledger slice
  const ledgerFile = path.join(storeRoot, 'ledger.jsonl')
  const rawLedgerEvents: Record<string, unknown>[] = []
  if (exists(ledgerFile)) {
    const text = fs.readFileSync(ledgerFile, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (plainObject(parsed)) rawLedgerEvents.push(parsed)
      } catch {
        /* torn/foreign ledger lines are not part of the sanitized slice */
      }
    }
  }
  const ledgerSlice = rawLedgerEvents
    .filter((event) => eventMentionsSkill(event, name))
    .map((event) => JSON.stringify(redactValue(event, ctx)))
  entries.set('ledger-slice.jsonl', `${ledgerSlice.join('\n')}${ledgerSlice.length > 0 ? '\n' : ''}`)

  // latest ingested runtime evidence filtered to this skill
  const latestEvidence = readIngestedRuntimeEvidence(storeRoot)
  if (latestEvidence) {
    entries.set(
      'runtime-evidence.json',
      jsonText(filterRuntimeEvidenceForSkill(latestEvidence as Record<string, unknown>, name), ctx),
    )
  }

  // SPEC-44: uncounted evidence chain + redacted guard events (when present).
  let guardEventCount = 0
  const guardFile = path.join(storeRoot, 'evidence', 'guard-events.jsonl')
  if (exists(guardFile)) {
    try {
      const guardRows: string[] = []
      const guardText = fs.readFileSync(guardFile, 'utf8')
      for (const line of guardText.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!plainObject(parsed)) continue
          guardRows.push(JSON.stringify(redactValue(parsed, ctx)))
          guardEventCount += 1
        } catch {
          /* torn/foreign guard lines are not part of the sanitized bundle */
        }
      }
      entries.set(
        'guard-events.jsonl',
        `${guardRows.join('\n')}${guardRows.length > 0 ? '\n' : ''}`,
      )
    } catch {
      /* an unreadable guard log is omitted rather than failing the bundle */
    }
  }
  const unifiedEventCount = readRuntimeEvidenceChain(storeRoot).length

  // admission provenance filtered to this skill's admission events
  const admissionEvents = rawLedgerEvents
    .filter((event) => event.event === 'skill:admission' && Array.isArray(event.decisions))
    .map((event) => ({
      ...event,
      decisions: (event.decisions as unknown[]).filter(
        (decision) => plainObject(decision) && decision.skill === name,
      ),
    }))
    .filter((event) => event.decisions.length > 0)
  const provenance = buildAdmissionProvenance(
    { events: admissionEvents },
    { scope, generatedAt },
  )
  entries.set('admission-provenance.json', jsonText(provenance, ctx))

  // skill files manifest (metadata only, nothing executed)
  const skillRoot = path.join(layout(scope, opts).skills, name)
  const pkg = computeSkillPackage(skillRoot)
  entries.set(
    'skill-files-manifest.json',
    jsonText(
      {
        schema: 1,
        skill: name,
        scope,
        generatedAt,
        packageDigest: pkg.digest,
        ok: pkg.ok,
        totalBytes: pkg.totalBytes,
        files: pkg.files,
        issues: pkg.issues,
      },
      ctx,
    ),
  )

  const files: ForensicsFileDigest[] = [...entries.entries()]
    .map(([entryName, text]) => {
      const buffer = Buffer.from(text, 'utf8')
      return { name: entryName, sha256: sha256Bytes(buffer), bytes: buffer.length }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  entries.set(
    'manifest.json',
    `${JSON.stringify(
      {
        format: FORENSICS_BUNDLE_FORMAT,
        schema: 1,
        generatedAt,
        scope,
        skill: name,
        unifiedEventCount,
        guardEventCount,
        files,
      },
      null,
      2,
    )}\n`,
  )

  const orderedNames = [...entries.keys()].sort()
  if (!write) {
    return {
      ok: true,
      dryRun: true,
      written: false,
      format: FORENSICS_BUNDLE_FORMAT,
      scope,
      skill: name,
      outPath: targetOutPath,
      entries: orderedNames,
      files,
    }
  }

  try {
    const zipBuffer = createZip(
      orderedNames.map((entryName) => ({
        name: entryName,
        data: entries.get(entryName) ?? '',
      })),
    )
    const bundleSha256 = sha256Bytes(zipBuffer)
    let ledgerEvent: Record<string, unknown> | undefined
    withStoreLock(
      scope,
      () => {
        writeBufferAtomic(targetOutPath, zipBuffer)
        ledgerEvent = {
          ts: generatedAt,
          scope,
          event: 'skill:forensics-exported',
          skill: name,
          name,
          format: FORENSICS_BUNDLE_FORMAT,
          outPath: targetOutPath,
          entries: orderedNames,
          bundleSha256,
        }
        appendLedger(scope, ledgerEvent, opts)
      },
      opts,
    )
    return {
      ok: true,
      dryRun: false,
      written: true,
      format: FORENSICS_BUNDLE_FORMAT,
      scope,
      skill: name,
      outPath: targetOutPath,
      entries: orderedNames,
      files,
      bytes: zipBuffer.length,
      bundleSha256,
      ...(ledgerEvent ? { ledgerEvent } : {}),
    }
  } catch (err: unknown) {
    return {
      ok: false,
      dryRun: false,
      written: false,
      format: FORENSICS_BUNDLE_FORMAT,
      scope,
      skill: name,
      outPath: targetOutPath,
      entries: orderedNames,
      files,
      error: errorMessage(err),
    }
  }
}
