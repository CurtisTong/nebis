/**
 * SPEC-34: Tier 1 host-native policy controlled wiring.
 *
 * Compiles/consumes Tier 1 policy artifacts (`claude-code`, `codex`) and wires
 * them into the host's own configuration without overwriting unmanaged user
 * settings. Managed state is tracked in `<store>/policies/host-policy-state.json`
 * so `--uninstall` removes only the entries nebis added.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, hostCapabilityMatrixOf } from './adapters-catalog.js'
import { layout } from './store.js'
import { writeJsonAtomic, writeTextAtomic } from './util.js'
import type { CompiledPolicyArtifact } from './policy-compiler.js'

export const HOST_POLICY_STATE_FORMAT = 'nebis-host-policy-state/v1'
export const HOST_POLICY_STATE_SCHEMA = 1
export type Tier1HostTarget = 'claude-code' | 'codex' | 'codex-rules' | 'opencode'
// SPEC-45: derive the Tier 1 target list from the catalog capability matrices
// instead of maintaining a second hard-coded host list here.
export const TIER1_HOST_TARGETS: readonly Tier1HostTarget[] = [
  ...new Set(
    [...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL]
      .flatMap((adapter) => hostCapabilityMatrixOf(adapter.id)?.policyCompileTargets ?? []),
  ),
] as Tier1HostTarget[]

/** Return whether a Tier 1 host target supports controlled PreToolUse guard hook wiring. */
export function supportsPreToolGuardWiring(target: Tier1HostTarget): boolean {
  return hostCapabilityMatrixOf(target)?.supportsPreToolGuard === true
}

export interface ManagedHostPolicyState {
  target: Tier1HostTarget
  targetFile: string
  policyHash: string | null
  managedAllow?: string[]
  managedDeny?: string[]
  managedSandbox?: boolean
  managedPreToolHook?: boolean
  managedPreToolHookCommand?: string | null
  preToolHookCreatedHooks?: boolean
  managedPermissions?: string[]
  managedPolicies?: string[]
  permissionsCreated?: boolean
  policiesCreated?: boolean
  targetFileExisted?: boolean
  appliedSha256?: string | null
  updatedAt: string
  [key: string]: unknown
}

export interface HostPolicyState {
  format: typeof HOST_POLICY_STATE_FORMAT
  schema: typeof HOST_POLICY_STATE_SCHEMA
  hosts: Record<string, ManagedHostPolicyState>
}

export interface HostPolicyWiringOptions {
  scope: string
  cwd?: string
  home?: string
  compiledArtifacts: readonly CompiledPolicyArtifact[]
  /** Opt-in Claude Code PreToolUse guard hook wiring (default false). */
  wirePreToolGuard?: boolean
  /** Optional override for the wired PreToolUse hook command. */
  preToolGuardCommand?: string
}

export interface HostPolicyUnwiringOptions {
  scope: string
  cwd?: string
  home?: string
  targets?: readonly string[]
}

export interface HostPolicyTargetResult {
  target: Tier1HostTarget
  targetFile: string
  backupFile: string | null
  exists: boolean
  action: 'create' | 'update' | 'unchanged' | 'remove' | 'skip' | 'refuse'
  added: string[]
  removed: string[]
  wouldWrite: boolean
  written: boolean
  policyHash: string | null
  reason?: string
  error?: string
}

export interface HostPolicyWiringResult {
  ok: boolean
  dryRun: boolean
  written: boolean
  wouldWrite: boolean
  scope: string
  stateFile: string
  targets: HostPolicyTargetResult[]
  added: string[]
  removed: string[]
  targetFile: string | null
  backupFile: string | null
  errors: string[]
  error?: string
}

interface InternalTargetPlan {
  result: HostPolicyTargetResult
  targetChange: boolean
  stateChange: boolean
  nextState: ManagedHostPolicyState | null
  removeState?: boolean
  settings?: Record<string, unknown>
  existingText?: string | null
  codexContent?: string | null
  textContent?: string | null
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringArray(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') return null
    out.push(item)
  }
  return out
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

function removeManagedEntries(current: readonly string[], managed: readonly string[]): { kept: string[]; removed: string[] } {
  if (managed.length === 0) return { kept: [...current], removed: [] }
  const remaining = new Map<string, number>()
  for (const value of managed) remaining.set(value, (remaining.get(value) ?? 0) + 1)
  const keptReversed: string[] = []
  const removed: string[] = []
  for (let i = current.length - 1; i >= 0; i -= 1) {
    const value = current[i]
    const count = remaining.get(value) ?? 0
    if (count > 0) {
      remaining.set(value, count - 1)
      removed.unshift(value)
      continue
    }
    keptReversed.unshift(value)
  }
  return { kept: keptReversed, removed: unique(removed) }
}

function stateFileFor(scope: string, cwd: string, home: string): string {
  return path.join(layout(scope, { cwd, home }).root, 'policies', 'host-policy-state.json')
}

/** Persist one canonical target path spelling (spaces preserved, separators normalized). */
function normalizeStatePath(value: string): string {
  if (typeof value !== 'string' || value.trim() === '') return ''
  return path.resolve(value)
}

function readHostPolicyState(file: string): HostPolicyState {
  const empty: HostPolicyState = {
    format: HOST_POLICY_STATE_FORMAT,
    schema: HOST_POLICY_STATE_SCHEMA,
    hosts: {},
  }
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return empty
    throw err
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err: unknown) {
    throw new Error(`corrupt host policy state ${file}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!plainObject(parsed) || !plainObject(parsed.hosts)) {
    throw new Error(`invalid host policy state ${file}: expected an object with hosts`)
  }
  const hosts: Record<string, ManagedHostPolicyState> = {}
  for (const [target, raw] of Object.entries(parsed.hosts)) {
    if (!plainObject(raw)) continue
    hosts[target] = {
      ...raw,
      target: (typeof raw.target === 'string' ? raw.target : target) as Tier1HostTarget,
      targetFile: normalizeStatePath(typeof raw.targetFile === 'string' ? raw.targetFile : ''),
      policyHash: typeof raw.policyHash === 'string' ? raw.policyHash : null,
      managedAllow: stringArray(raw.managedAllow) ?? [],
      managedDeny: stringArray(raw.managedDeny) ?? [],
      managedSandbox: raw.managedSandbox === true,
      managedPreToolHook: raw.managedPreToolHook === true,
      managedPreToolHookCommand:
        typeof raw.managedPreToolHookCommand === 'string' ? raw.managedPreToolHookCommand : null,
      preToolHookCreatedHooks: raw.preToolHookCreatedHooks === true,
      managedPermissions: stringArray(raw.managedPermissions) ?? [],
      managedPolicies: stringArray(raw.managedPolicies) ?? [],
      permissionsCreated: raw.permissionsCreated === true,
      policiesCreated: raw.policiesCreated === true,
      ...(typeof raw.targetFileExisted === 'boolean' ? { targetFileExisted: raw.targetFileExisted } : {}),
      appliedSha256: typeof raw.appliedSha256 === 'string' ? raw.appliedSha256 : null,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    }
  }
  return { format: HOST_POLICY_STATE_FORMAT, schema: HOST_POLICY_STATE_SCHEMA, hosts }
}

function targetBase(scope: string, cwd: string, home: string): string {
  return scope === 'user' ? home : cwd
}

function claudeTargetFile(scope: string, cwd: string, home: string): string {
  return path.join(targetBase(scope, cwd, home), '.claude', 'settings.local.json')
}

function codexTargetFile(scope: string, cwd: string, home: string): string {
  return path.join(targetBase(scope, cwd, home), '.codex', 'nebis-policy.json')
}

function codexRulesTargetFile(scope: string, cwd: string, home: string): string {
  return path.join(targetBase(scope, cwd, home), '.codex', 'rules', 'nebis.rules')
}

function opencodeTargetFile(scope: string, cwd: string, home: string): string {
  if (scope === 'user') return path.join(home, '.config', 'opencode', 'opencode.json')
  return path.join(cwd, 'opencode.json')
}

const CODEX_RULES_MANAGED_HEADER = '# nebis-managed-policy: nebis-compiled-policy/v1'

function canonicalEntry(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize)
    if (plainObject(input)) {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(input).sort()) out[key] = normalize(input[key])
      return out
    }
    return input
  }
  return JSON.stringify(normalize(value))
}

function parseArtifactJson(artifact: CompiledPolicyArtifact): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(artifact.content)
    return plainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function policyHashOf(artifact: CompiledPolicyArtifact): string | null {
  const parsed = parseArtifactJson(artifact)
  if (parsed) {
    const meta = plainObject(parsed.nebisMeta) ? parsed.nebisMeta : null
    if (meta && typeof meta.policyHash === 'string' && meta.policyHash.trim() !== '') return meta.policyHash
  }
  const headerMatch = /^(?:#|\/\/)\s*policyHash:\s*([A-Za-z0-9._-]+)\s*$/m.exec(artifact.content)
  return headerMatch ? headerMatch[1] : null
}

function readExistingText(file: string): { exists: boolean; text: string | null } {
  try {
    return { exists: true, text: fs.readFileSync(file, 'utf8') }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { exists: false, text: null }
    throw err
  }
}

function refusePlan(
  target: Tier1HostTarget,
  targetFile: string,
  exists: boolean,
  policyHash: string | null,
  previous: ManagedHostPolicyState | undefined,
  message: string,
): InternalTargetPlan {
  return {
    targetChange: false,
    stateChange: false,
    nextState: previous ?? null,
    result: {
      target,
      targetFile,
      backupFile: null,
      exists,
      action: 'refuse',
      added: [],
      removed: [],
      wouldWrite: false,
      written: false,
      policyHash,
      error: message,
    },
  }
}

/** Build the Claude Code hook entry that runs the nebis PreToolUse guard. */
export function buildPreToolGuardHookEntry(command: string): Record<string, unknown> {
  return {
    matcher: '*',
    hooks: [{ type: 'command', command, timeout: 5 }],
  }
}

function isNebisClaudePreToolCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false
  return (
    /nebis(?:\.mjs|\.cmd|\.exe)?['"]?\s+hook\b/.test(command) &&
    /--tool[=\s]+claude-code\b/.test(command)
  )
}

function removeOwnedPreToolHandlers(
  groups: readonly unknown[],
  previousCommand: string | null,
  matchNebisPattern: boolean,
): { groups: unknown[]; removed: string[] } {
  const next: unknown[] = []
  const removed: string[] = []
  for (const group of groups) {
    if (!plainObject(group) || !Array.isArray(group.hooks)) {
      next.push(group)
      continue
    }
    const kept: unknown[] = []
    for (const handler of group.hooks) {
      const command =
        plainObject(handler) && typeof handler.command === 'string' ? handler.command : null
      const owned =
        command !== null &&
        ((previousCommand !== null &&
          previousCommand !== '' &&
          command === previousCommand) ||
          (matchNebisPattern && isNebisClaudePreToolCommand(command)))
      if (owned) {
        removed.push(command as string)
        continue
      }
      kept.push(handler)
    }
    if (kept.length === group.hooks.length) next.push(group)
    else if (kept.length > 0) next.push({ ...(group as Record<string, unknown>), hooks: kept })
  }
  return { groups: next, removed }
}

function planClaudeCodeWiring(
  artifact: CompiledPolicyArtifact,
  previous: ManagedHostPolicyState | undefined,
  targetFile: string,
  now: string,
  preTool: { scope?: string; wirePreToolGuard?: boolean; preToolGuardCommand?: string } = {},
): InternalTargetPlan {
  const policyHash = policyHashOf(artifact)
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  let existing: Record<string, unknown> = {}
  if (exists) {
    if (existingText !== null && existingText.trim() !== '') {
      let parsed: unknown
      try {
        parsed = JSON.parse(existingText)
      } catch (err: unknown) {
        const message = `refusing to modify ${targetFile}: existing file is not valid JSON (${
          err instanceof Error ? err.message : String(err)
        })`
        return {
          targetChange: false,
          stateChange: false,
          nextState: previous ?? null,
          result: {
            target: 'claude-code',
            targetFile,
            backupFile: null,
            exists,
            action: 'refuse',
            added: [],
            removed: [],
            wouldWrite: false,
            written: false,
            policyHash,
            error: message,
          },
        }
      }
      if (!plainObject(parsed)) {
        const message = `refusing to modify ${targetFile}: existing JSON is not an object`
        return {
          targetChange: false,
          stateChange: false,
          nextState: previous ?? null,
          result: {
            target: 'claude-code',
            targetFile,
            backupFile: null,
            exists,
            action: 'refuse',
            added: [],
            removed: [],
            wouldWrite: false,
            written: false,
            policyHash,
            error: message,
          },
        }
      }
      existing = parsed
    }
  }

  const compiled = parseArtifactJson(artifact)
  const compiledPermissions = compiled && plainObject(compiled.permissions) ? compiled.permissions : null
  if (!compiledPermissions) {
    const message = `invalid compiled claude-code policy artifact: missing permissions`
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash,
        error: message,
      },
    }
  }
  const compiledAllow = stringArray(compiledPermissions.allow)
  const compiledDeny = stringArray(compiledPermissions.deny)
  if (compiledAllow === null || compiledDeny === null) {
    const message = 'invalid compiled claude-code policy artifact: permissions allow/deny must be string arrays'
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash,
        error: message,
      },
    }
  }

  const existingPermissionsRaw = existing.permissions
  if (existingPermissionsRaw !== undefined && !plainObject(existingPermissionsRaw)) {
    const message = `refusing to modify ${targetFile}: existing permissions is not an object`
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash,
        error: message,
      },
    }
  }
  const existingPermissions = existingPermissionsRaw === undefined ? {} : { ...existingPermissionsRaw }
  const existingAllow = stringArray(existingPermissions.allow)
  const existingDeny = stringArray(existingPermissions.deny)
  if (existingAllow === null || existingDeny === null) {
    const message = `refusing to modify ${targetFile}: existing permissions allow/deny must be string arrays`
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash,
        error: message,
      },
    }
  }

  const previousAllow = stringArray(previous?.managedAllow) ?? []
  const previousDeny = stringArray(previous?.managedDeny) ?? []
  const userAllow = removeManagedEntries(existingAllow, previousAllow).kept
  const userDeny = removeManagedEntries(existingDeny, previousDeny).kept
  const userAllowSet = new Set(userAllow)
  const userDenySet = new Set(userDeny)
  const nextManagedAllow = unique(compiledAllow.filter((entry) => !userAllowSet.has(entry)))
  const nextManagedDeny = unique(compiledDeny.filter((entry) => !userDenySet.has(entry)))
  const mergedAllow = [...userAllow, ...nextManagedAllow]
  const mergedDeny = [...userDeny, ...nextManagedDeny]

  const mergedPermissions: Record<string, unknown> = {
    ...existingPermissions,
    allow: mergedAllow,
    deny: mergedDeny,
  }
  const merged: Record<string, unknown> = { ...existing, permissions: mergedPermissions }
  const compiledSandbox = compiled && plainObject(compiled.sandbox) ? compiled.sandbox : null
  let managedSandbox = false
  if (compiledSandbox && (existing.sandbox === undefined || previous?.managedSandbox === true)) {
    merged.sandbox = compiledSandbox
    managedSandbox = true
  } else if (previous?.managedSandbox === true) {
    managedSandbox = true
  } else {
    managedSandbox = false
  }
  const permissionsCreated =
    existing.permissions === undefined ? true : previous?.permissionsCreated === true

  const explicitWirePre = preTool.wirePreToolGuard
  const preservePreviousPre = previous?.managedPreToolHook === true
  const wirePre = explicitWirePre === true || (explicitWirePre === undefined && preservePreviousPre)
  const cleanupPreviousPre = wirePre || (explicitWirePre === false && preservePreviousPre)
  const defaultPreCommand = `nebis hook --tool claude-code${preTool.scope === 'project' ? ' --scope project' : ''}`
  const preCommand =
    typeof preTool.preToolGuardCommand === 'string' && preTool.preToolGuardCommand.trim() !== ''
      ? preTool.preToolGuardCommand.trim()
      : (previous?.managedPreToolHookCommand ?? defaultPreCommand)
  let managedPreToolHook = previous?.managedPreToolHook === true
  let managedPreToolHookCommand = previous?.managedPreToolHookCommand ?? null
  let preToolHookCreatedHooks = previous?.preToolHookCreatedHooks === true
  if (cleanupPreviousPre) {
    const hooksRaw = existing.hooks
    if (hooksRaw !== undefined && !plainObject(hooksRaw)) {
      return refusePlan(
        'claude-code',
        targetFile,
        exists,
        policyHash,
        previous,
        `refusing to modify ${targetFile}: existing hooks is not an object`,
      )
    }
    const existingHooks: Record<string, unknown> =
      hooksRaw === undefined ? {} : (structuredClone(hooksRaw) as Record<string, unknown>)
    if (existingHooks.PreToolUse !== undefined && !Array.isArray(existingHooks.PreToolUse)) {
      return refusePlan(
        'claude-code',
        targetFile,
        exists,
        policyHash,
        previous,
        `refusing to modify ${targetFile}: existing hooks.PreToolUse must be an array`,
      )
    }
    const createdHooks = hooksRaw === undefined || previous?.preToolHookCreatedHooks === true
    const currentGroups = Array.isArray(existingHooks.PreToolUse)
      ? (existingHooks.PreToolUse as unknown[])
      : []
    const removal = removeOwnedPreToolHandlers(
      currentGroups,
      previous?.managedPreToolHookCommand ?? null,
      true,
    )
    let nextGroups = removal.groups
    if (wirePre) {
      const entry = buildPreToolGuardHookEntry(preCommand)
      const serialized = canonicalEntry(entry)
      if (!nextGroups.some((group) => canonicalEntry(group) === serialized)) {
        nextGroups = [...nextGroups, entry]
      }
      managedPreToolHook = true
      managedPreToolHookCommand = preCommand
      preToolHookCreatedHooks = createdHooks
      existingHooks.PreToolUse = nextGroups
      merged.hooks = existingHooks
    } else {
      managedPreToolHook = false
      managedPreToolHookCommand = null
      preToolHookCreatedHooks = false
      if (nextGroups.length > 0) existingHooks.PreToolUse = nextGroups
      else delete existingHooks.PreToolUse
      if (Object.keys(existingHooks).length > 0) merged.hooks = existingHooks
      else if (previous?.preToolHookCreatedHooks === true) delete merged.hooks
      else merged.hooks = existingHooks
    }
  }

  const existingAllowSet = new Set(existingAllow)
  const existingDenySet = new Set(existingDeny)
  const mergedAllowSet = new Set(mergedAllow)
  const mergedDenySet = new Set(mergedDeny)
  const added = unique([
    ...mergedAllow.filter((entry) => !existingAllowSet.has(entry)),
    ...mergedDeny.filter((entry) => !existingDenySet.has(entry)),
  ])
  const removed = unique([
    ...existingAllow.filter((entry) => !mergedAllowSet.has(entry)),
    ...existingDeny.filter((entry) => !mergedDenySet.has(entry)),
  ])

  const targetChange = !isDeepStrictEqual(existing, merged)
  const stateTargetFile = normalizeStatePath(targetFile)
  // Remember whether the file existed before nebis first wired it: later
  // refreshes must not turn a nebis-created file into a "pre-existing" one.
  const targetFileExisted =
    typeof previous?.targetFileExisted === 'boolean' ? previous.targetFileExisted : exists
  const nextState: ManagedHostPolicyState = {
    target: 'claude-code',
    targetFile: stateTargetFile,
    policyHash,
    managedAllow: nextManagedAllow,
    managedDeny: nextManagedDeny,
    managedSandbox,
    managedPreToolHook,
    managedPreToolHookCommand: managedPreToolHook ? managedPreToolHookCommand : null,
    preToolHookCreatedHooks: managedPreToolHook ? preToolHookCreatedHooks : false,
    permissionsCreated,
    targetFileExisted,
    updatedAt: now,
  }
  const stateChange =
    !previous ||
    !isDeepStrictEqual(previous.managedAllow ?? [], nextManagedAllow) ||
    !isDeepStrictEqual(previous.managedDeny ?? [], nextManagedDeny) ||
    Boolean(previous.managedSandbox) !== managedSandbox ||
    Boolean(previous.managedPreToolHook) !== managedPreToolHook ||
    (previous.managedPreToolHookCommand ?? null) !==
      (managedPreToolHook ? managedPreToolHookCommand : null) ||
    Boolean(previous.preToolHookCreatedHooks) !==
      Boolean(managedPreToolHook && preToolHookCreatedHooks) ||
    Boolean(previous.permissionsCreated) !== permissionsCreated ||
    previous.targetFileExisted !== targetFileExisted ||
    (previous.policyHash ?? null) !== policyHash ||
    previous.targetFile !== stateTargetFile
  const wouldWrite = targetChange || stateChange
  const backupFile = exists && targetChange ? `${targetFile}.bak` : null
  const action: HostPolicyTargetResult['action'] = targetChange ? (exists ? 'update' : 'create') : 'unchanged'

  return {
    targetChange,
    stateChange,
    nextState,
    settings: merged,
    existingText,
    result: {
      target: 'claude-code',
      targetFile,
      backupFile,
      exists,
      action,
      added,
      removed,
      wouldWrite,
      written: false,
      policyHash,
    },
  }
}

function planCodexWiring(
  artifact: CompiledPolicyArtifact,
  previous: ManagedHostPolicyState | undefined,
  targetFile: string,
  now: string,
): InternalTargetPlan {
  const policyHash = policyHashOf(artifact)
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  if (exists) {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingText ?? '')
    } catch (err: unknown) {
      const message = `refusing to modify ${targetFile}: existing file is not valid JSON (${
        err instanceof Error ? err.message : String(err)
      })`
      return {
        targetChange: false,
        stateChange: false,
        nextState: previous ?? null,
        result: {
          target: 'codex',
          targetFile,
          backupFile: null,
          exists,
          action: 'refuse',
          added: [],
          removed: [],
          wouldWrite: false,
          written: false,
          policyHash,
          error: message,
        },
      }
    }
    const meta = plainObject(parsed) && plainObject(parsed.nebisMeta) ? parsed.nebisMeta : null
    if (!meta || meta.schema !== 'nebis-compiled-policy/v1') {
      const message = `refusing to overwrite unmanaged file ${targetFile}: existing file is not a nebis-compiled-policy/v1 policy`
      return {
        targetChange: false,
        stateChange: false,
        nextState: previous ?? null,
        result: {
          target: 'codex',
          targetFile,
          backupFile: null,
          exists,
          action: 'refuse',
          added: [],
          removed: [],
          wouldWrite: false,
          written: false,
          policyHash,
          error: message,
        },
      }
    }
  }
  const targetChange = !exists || existingText !== artifact.content
  const stateTargetFile = normalizeStatePath(targetFile)
  const nextState: ManagedHostPolicyState = {
    target: 'codex',
    targetFile: stateTargetFile,
    policyHash,
    managedAllow: [],
    managedDeny: [],
    appliedSha256: artifact.sha256,
    updatedAt: now,
  }
  const stateChange =
    !previous ||
    (previous.policyHash ?? null) !== policyHash ||
    (previous.appliedSha256 ?? null) !== artifact.sha256 ||
    previous.targetFile !== stateTargetFile
  const wouldWrite = targetChange || stateChange
  const backupFile = exists && targetChange ? `${targetFile}.bak` : null
  const action: HostPolicyTargetResult['action'] = targetChange ? (exists ? 'update' : 'create') : 'unchanged'

  return {
    targetChange,
    stateChange,
    nextState,
    existingText,
    codexContent: artifact.content,
    result: {
      target: 'codex',
      targetFile,
      backupFile,
      exists,
      action,
      added: [],
      removed: [],
      wouldWrite,
      written: false,
      policyHash,
    },
  }
}

function removeManagedSerialized(
  current: readonly unknown[],
  managed: readonly string[],
): { kept: unknown[]; removed: string[] } {
  if (managed.length === 0) return { kept: [...current], removed: [] }
  const remaining = new Map<string, number>()
  for (const value of managed) remaining.set(value, (remaining.get(value) ?? 0) + 1)
  const keptReversed: unknown[] = []
  const removed: string[] = []
  for (let i = current.length - 1; i >= 0; i -= 1) {
    const value = current[i]
    const key = canonicalEntry(value)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
      removed.unshift(key)
      continue
    }
    keptReversed.unshift(value)
  }
  return { kept: keptReversed, removed: unique(removed) }
}

function planCodexRulesWiring(
  artifact: CompiledPolicyArtifact,
  previous: ManagedHostPolicyState | undefined,
  targetFile: string,
  now: string,
): InternalTargetPlan {
  const policyHash = policyHashOf(artifact)
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  if (exists && !(existingText ?? '').startsWith(CODEX_RULES_MANAGED_HEADER)) {
    const message = `refusing to overwrite unmanaged file ${targetFile}: existing file is not a nebis-compiled-policy/v1 codex rules policy`
    return refusePlan('codex-rules', targetFile, exists, policyHash, previous, message)
  }
  const targetChange = !exists || existingText !== artifact.content
  const stateTargetFile = normalizeStatePath(targetFile)
  const nextState: ManagedHostPolicyState = {
    target: 'codex-rules',
    targetFile: stateTargetFile,
    policyHash,
    managedAllow: [],
    managedDeny: [],
    appliedSha256: artifact.sha256,
    updatedAt: now,
  }
  const stateChange =
    !previous ||
    (previous.policyHash ?? null) !== policyHash ||
    (previous.appliedSha256 ?? null) !== artifact.sha256 ||
    previous.targetFile !== stateTargetFile
  const wouldWrite = targetChange || stateChange
  const backupFile = exists && targetChange ? `${targetFile}.bak` : null
  const action: HostPolicyTargetResult['action'] = targetChange ? (exists ? 'update' : 'create') : 'unchanged'
  return {
    targetChange,
    stateChange,
    nextState,
    existingText,
    textContent: artifact.content,
    result: {
      target: 'codex-rules',
      targetFile,
      backupFile,
      exists,
      action,
      added: [],
      removed: [],
      wouldWrite,
      written: false,
      policyHash,
    },
  }
}

function planOpencodeWiring(
  artifact: CompiledPolicyArtifact,
  previous: ManagedHostPolicyState | undefined,
  targetFile: string,
  now: string,
): InternalTargetPlan {
  const policyHash = policyHashOf(artifact)
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  let existing: Record<string, unknown> = {}
  if (exists && existingText !== null && existingText.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingText)
    } catch (err: unknown) {
      const message = `refusing to modify ${targetFile}: existing file is not valid JSON (${
        err instanceof Error ? err.message : String(err)
      })`
      return refusePlan('opencode', targetFile, exists, policyHash, previous, message)
    }
    if (!plainObject(parsed)) {
      return refusePlan('opencode', targetFile, exists, policyHash, previous, `refusing to modify ${targetFile}: existing JSON is not an object`)
    }
    existing = parsed
  }
  const compiled = parseArtifactJson(artifact)
  if (!compiled || !Array.isArray(compiled.permissions) || !Array.isArray(compiled.policies)) {
    return refusePlan(
      'opencode',
      targetFile,
      exists,
      policyHash,
      previous,
      'invalid compiled opencode policy artifact: permissions and policies must be arrays',
    )
  }
  if (existing.permissions !== undefined && !Array.isArray(existing.permissions)) {
    return refusePlan('opencode', targetFile, exists, policyHash, previous, `refusing to modify ${targetFile}: existing permissions is not an array`)
  }
  if (existing.policies !== undefined && !Array.isArray(existing.policies)) {
    return refusePlan('opencode', targetFile, exists, policyHash, previous, `refusing to modify ${targetFile}: existing policies is not an array`)
  }
  const currentPermissions = existing.permissions === undefined ? [] : (existing.permissions as unknown[])
  const currentPolicies = existing.policies === undefined ? [] : (existing.policies as unknown[])
  const previousPermissions = stringArray(previous?.managedPermissions) ?? []
  const previousPolicies = stringArray(previous?.managedPolicies) ?? []
  const permissionRemoval = removeManagedSerialized(currentPermissions, previousPermissions)
  const policyRemoval = removeManagedSerialized(currentPolicies, previousPolicies)
  const userPermissions = permissionRemoval.kept
  const userPolicies = policyRemoval.kept
  const seenPermissionKeys = new Set(userPermissions.map((entry) => canonicalEntry(entry)))
  const nextManagedPermissions: string[] = []
  const appendedPermissions: unknown[] = []
  for (const entry of compiled.permissions as unknown[]) {
    const key = canonicalEntry(entry)
    if (seenPermissionKeys.has(key)) continue
    seenPermissionKeys.add(key)
    appendedPermissions.push(entry)
    nextManagedPermissions.push(key)
  }
  const mergedPermissions = [...userPermissions, ...appendedPermissions]
  const compiledPolicies = compiled.policies as unknown[]
  const mergedPoliciesInput = [...userPolicies]
  const seenPolicyKeys = new Set(userPolicies.map((entry) => canonicalEntry(entry)))
  const nextManagedPolicies: string[] = []
  for (const entry of compiledPolicies) {
    const key = canonicalEntry(entry)
    if (seenPolicyKeys.has(key)) continue
    seenPolicyKeys.add(key)
    mergedPoliciesInput.push(entry)
    nextManagedPolicies.push(key)
  }
  const mergedPolicies = mergedPoliciesInput
  const merged: Record<string, unknown> = { ...existing }
  const shouldWritePermissions = existing.permissions !== undefined || mergedPermissions.length > 0
  const shouldWritePolicies =
    existing.policies !== undefined || mergedPolicies.length > 0 || compiledPolicies.length > 0
  if (shouldWritePermissions) merged.permissions = mergedPermissions
  else delete merged.permissions
  if (shouldWritePolicies) merged.policies = mergedPolicies
  else delete merged.policies
  const permissionsCreated =
    existing.permissions === undefined ? mergedPermissions.length > 0 : previous?.permissionsCreated === true
  const policiesCreated =
    existing.policies === undefined
      ? mergedPolicies.length > 0 || compiledPolicies.length > 0
      : previous?.policiesCreated === true
  const existingPermissionKeys = new Set(currentPermissions.map((entry) => canonicalEntry(entry)))
  const existingPolicyKeys = new Set(currentPolicies.map((entry) => canonicalEntry(entry)))
  const mergedPermissionKeys = new Set(mergedPermissions.map((entry) => canonicalEntry(entry)))
  const mergedPolicyKeys = new Set(mergedPolicies.map((entry) => canonicalEntry(entry)))
  const added = unique([
    ...[...mergedPermissionKeys].filter((key) => !existingPermissionKeys.has(key)),
    ...[...mergedPolicyKeys].filter((key) => !existingPolicyKeys.has(key)),
  ])
  const removed = unique([
    ...[...existingPermissionKeys].filter((key) => !mergedPermissionKeys.has(key)),
    ...[...existingPolicyKeys].filter((key) => !mergedPolicyKeys.has(key)),
  ])
  const targetChange = !isDeepStrictEqual(existing, merged)
  const stateTargetFile = normalizeStatePath(targetFile)
  const nextState: ManagedHostPolicyState = {
    target: 'opencode',
    targetFile: stateTargetFile,
    policyHash,
    managedAllow: [],
    managedDeny: [],
    managedPermissions: nextManagedPermissions,
    managedPolicies: nextManagedPolicies,
    permissionsCreated,
    policiesCreated,
    updatedAt: now,
  }
  const stateChange =
    !previous ||
    !isDeepStrictEqual(previous.managedPermissions ?? [], nextManagedPermissions) ||
    !isDeepStrictEqual(previous.managedPolicies ?? [], nextManagedPolicies) ||
    Boolean(previous.permissionsCreated) !== permissionsCreated ||
    Boolean(previous.policiesCreated) !== policiesCreated ||
    (previous.policyHash ?? null) !== policyHash ||
    previous.targetFile !== stateTargetFile
  const wouldWrite = targetChange || stateChange
  const backupFile = exists && targetChange ? `${targetFile}.bak` : null
  const action: HostPolicyTargetResult['action'] = targetChange ? (exists ? 'update' : 'create') : 'unchanged'
  return {
    targetChange,
    stateChange,
    nextState,
    settings: merged,
    existingText,
    result: {
      target: 'opencode',
      targetFile,
      backupFile,
      exists,
      action,
      added,
      removed,
      wouldWrite,
      written: false,
      policyHash,
    },
  }
}

function parseArtifactForTarget(
  compiledArtifacts: readonly CompiledPolicyArtifact[],
  target: Tier1HostTarget,
): CompiledPolicyArtifact | null {
  return compiledArtifacts.find((artifact) => artifact.target === target) ?? null
}

function finalizeResult(
  scope: string,
  stateFile: string,
  targets: HostPolicyTargetResult[],
  errors: string[],
  dryRun: boolean,
  written: boolean,
): HostPolicyWiringResult {
  const added = unique(targets.flatMap((target) => target.added))
  const removed = unique(targets.flatMap((target) => target.removed))
  const wouldWrite = targets.some((target) => target.wouldWrite)
  const single = targets.length === 1 ? targets[0] : null
  return {
    ok: errors.length === 0,
    dryRun,
    written,
    wouldWrite,
    scope,
    stateFile,
    targets,
    added,
    removed,
    targetFile: single ? single.targetFile : null,
    backupFile: single ? single.backupFile : null,
    errors,
    ...(errors.length > 0 ? { error: errors[0] } : {}),
  }
}

/**
 * Preview Tier 1 host-native policy wiring. Never writes or creates
 * directories.
 */
export function planHostPolicyWiring({
  scope,
  cwd = process.cwd(),
  home = os.homedir(),
  compiledArtifacts,
  wirePreToolGuard,
  preToolGuardCommand,
}: HostPolicyWiringOptions): HostPolicyWiringResult {
  return applyHostPolicyWiring({
    scope,
    cwd,
    home,
    compiledArtifacts,
    wirePreToolGuard,
    preToolGuardCommand,
    write: false,
  })
}

/**
 * Preview or apply Tier 1 host-native policy wiring. Preview never writes or
 * creates directories. On write, existing host files are backed up to `.bak`
 * before modification and unmanaged entries/files are never clobbered.
 */
export function applyHostPolicyWiring({
  scope,
  cwd = process.cwd(),
  home = os.homedir(),
  compiledArtifacts,
  wirePreToolGuard,
  preToolGuardCommand,
  write = false,
}: HostPolicyWiringOptions & { write?: boolean }): HostPolicyWiringResult {
  const stateFile = stateFileFor(scope, cwd, home)
  let state: HostPolicyState
  try {
    state = readHostPolicyState(stateFile)
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return finalizeResult(scope, stateFile, [], [message], !write, false)
  }
  const selected = TIER1_HOST_TARGETS.filter((target) => parseArtifactForTarget(compiledArtifacts, target) !== null)
  if (selected.length === 0) {
    return finalizeResult(scope, stateFile, [], ['no Tier 1 host policy target in compiled artifacts'], !write, false)
  }
  const now = new Date().toISOString()
  const plans: InternalTargetPlan[] = []
  for (const target of selected) {
    const artifact = parseArtifactForTarget(compiledArtifacts, target)
    if (!artifact) continue
    const previous = state.hosts[target]
    if (target === 'claude-code') {
      plans.push(
        planClaudeCodeWiring(artifact, previous, claudeTargetFile(scope, cwd, home), now, {
          scope,
          wirePreToolGuard,
          preToolGuardCommand,
        }),
      )
    } else if (target === 'codex') {
      plans.push(planCodexWiring(artifact, previous, codexTargetFile(scope, cwd, home), now))
    } else if (target === 'codex-rules') {
      plans.push(planCodexRulesWiring(artifact, previous, codexRulesTargetFile(scope, cwd, home), now))
    } else {
      plans.push(planOpencodeWiring(artifact, previous, opencodeTargetFile(scope, cwd, home), now))
    }
  }
  const errors = plans.map((plan) => plan.result.error).filter((error): error is string => typeof error === 'string')
  const results = plans.map((plan) => plan.result)
  if (errors.length > 0) {
    return finalizeResult(scope, stateFile, results, errors, !write, false)
  }
  if (!write) {
    return finalizeResult(scope, stateFile, results, [], true, false)
  }

  let wroteAny = false
  let stateChanged = false
  const nextHosts: Record<string, ManagedHostPolicyState> = { ...state.hosts }
  for (const plan of plans) {
    const result = plan.result
    if (plan.targetChange) {
      if (result.exists && result.backupFile && plan.existingText !== null && plan.existingText !== undefined) {
        writeTextAtomic(result.backupFile, plan.existingText)
      }
      if ((result.target === 'claude-code' || result.target === 'opencode') && plan.settings) {
        writeJsonAtomic(result.targetFile, plan.settings)
      } else if (result.target === 'codex' && plan.codexContent !== null && plan.codexContent !== undefined) {
        writeTextAtomic(result.targetFile, plan.codexContent, { mode: 0o600 })
      } else if (
        result.target === 'codex-rules' &&
        plan.textContent !== null &&
        plan.textContent !== undefined
      ) {
        writeTextAtomic(result.targetFile, plan.textContent, { mode: 0o600 })
      }
      result.written = true
      wroteAny = true
    }
    if (plan.nextState && (plan.targetChange || plan.stateChange)) {
      nextHosts[result.target] = plan.nextState
      stateChanged = true
    }
  }
  if (stateChanged) {
    writeJsonAtomic(stateFile, {
      format: HOST_POLICY_STATE_FORMAT,
      schema: HOST_POLICY_STATE_SCHEMA,
      hosts: nextHosts,
    } satisfies HostPolicyState)
    wroteAny = true
  }
  return finalizeResult(scope, stateFile, results, [], false, wroteAny)
}

function planClaudeCodeUnwiring(
  previous: ManagedHostPolicyState | undefined,
  targetFile: string,
): InternalTargetPlan {
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  const prevAllow = stringArray(previous?.managedAllow) ?? []
  const prevDeny = stringArray(previous?.managedDeny) ?? []
  const hasManaged =
    prevAllow.length > 0 ||
    prevDeny.length > 0 ||
    previous?.managedSandbox === true ||
    previous?.managedPreToolHook === true
  const stateChange = Boolean(previous)
  if (!exists) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'unchanged',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
      },
    }
  }
  let existing: Record<string, unknown>
  if (existingText !== null && existingText.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingText)
    } catch (err: unknown) {
      const message = `refusing to modify ${targetFile}: existing file is not valid JSON (${
        err instanceof Error ? err.message : String(err)
      })`
      return {
        targetChange: false,
        stateChange: false,
        nextState: previous ?? null,
        result: {
          target: 'claude-code',
          targetFile,
          backupFile: null,
          exists,
          action: 'refuse',
          added: [],
          removed: [],
          wouldWrite: false,
          written: false,
          policyHash: previous?.policyHash ?? null,
          error: message,
        },
      }
    }
    if (!plainObject(parsed)) {
      const message = `refusing to modify ${targetFile}: existing JSON is not an object`
      return {
        targetChange: false,
        stateChange: false,
        nextState: previous ?? null,
        result: {
          target: 'claude-code',
          targetFile,
          backupFile: null,
          exists,
          action: 'refuse',
          added: [],
          removed: [],
          wouldWrite: false,
          written: false,
          policyHash: previous?.policyHash ?? null,
          error: message,
        },
      }
    }
    existing = parsed
  } else {
    existing = {}
  }
  if (!hasManaged) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'unchanged',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
      },
    }
  }
  const permissionsRaw = existing.permissions
  if (permissionsRaw !== undefined && !plainObject(permissionsRaw)) {
    const message = `refusing to modify ${targetFile}: existing permissions is not an object`
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash: previous?.policyHash ?? null,
        error: message,
      },
    }
  }
  const permissions = permissionsRaw === undefined ? {} : { ...permissionsRaw }
  const existingAllow = stringArray(permissions.allow)
  const existingDeny = stringArray(permissions.deny)
  if (existingAllow === null || existingDeny === null) {
    const message = `refusing to modify ${targetFile}: existing permissions allow/deny must be string arrays`
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'claude-code',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash: previous?.policyHash ?? null,
        error: message,
      },
    }
  }
  const allowResult = removeManagedEntries(existingAllow, prevAllow)
  const denyResult = removeManagedEntries(existingDeny, prevDeny)
  const mergedPermissions: Record<string, unknown> = { ...permissions }
  if (permissions.allow !== undefined) mergedPermissions.allow = allowResult.kept
  if (permissions.deny !== undefined) mergedPermissions.deny = denyResult.kept
  const merged: Record<string, unknown> = { ...existing }
  if (permissionsRaw !== undefined) {
    const permissionKeys = Object.keys(mergedPermissions)
    const onlyEmptyAllowDeny =
      permissionKeys.length > 0 &&
      permissionKeys.every((key) => {
        const value = mergedPermissions[key]
        return (key === 'allow' || key === 'deny') && Array.isArray(value) && value.length === 0
      })
    if (
      previous?.permissionsCreated === true &&
      previous?.targetFileExisted === true &&
      onlyEmptyAllowDeny
    ) {
      delete merged.permissions
    } else {
      merged.permissions = mergedPermissions
    }
  }
  if (previous?.managedSandbox === true) delete merged.sandbox
  const removedPreTool: string[] = []
  if (previous?.managedPreToolHook === true) {
    const hooksRaw = existing.hooks
    if (hooksRaw !== undefined && !plainObject(hooksRaw)) {
      return refusePlan(
        'claude-code',
        targetFile,
        exists,
        previous?.policyHash ?? null,
        previous,
        `refusing to modify ${targetFile}: existing hooks is not an object`,
      )
    }
    if (hooksRaw !== undefined) {
      const hooks = structuredClone(hooksRaw) as Record<string, unknown>
      if (hooks.PreToolUse !== undefined) {
        if (!Array.isArray(hooks.PreToolUse)) {
          return refusePlan(
            'claude-code',
            targetFile,
            exists,
            previous?.policyHash ?? null,
            previous,
            `refusing to modify ${targetFile}: existing hooks.PreToolUse must be an array`,
          )
        }
        const removal = removeOwnedPreToolHandlers(
          hooks.PreToolUse as unknown[],
          previous.managedPreToolHookCommand ?? null,
          true,
        )
        removedPreTool.push(...removal.removed)
        if (removal.groups.length > 0) hooks.PreToolUse = removal.groups
        else delete hooks.PreToolUse
        if (Object.keys(hooks).length === 0 && previous.preToolHookCreatedHooks === true) {
          delete merged.hooks
        } else {
          merged.hooks = hooks
        }
      } else if (previous.preToolHookCreatedHooks === true && Object.keys(hooks).length === 0) {
        delete merged.hooks
      }
    }
  }
  const targetChange = !isDeepStrictEqual(existing, merged)
  const removed = unique([
    ...allowResult.removed,
    ...denyResult.removed,
    ...removedPreTool.map((command) => `PreToolUse:${command}`),
  ])
  return {
    targetChange,
    stateChange,
    nextState: null,
    removeState: true,
    settings: merged,
    existingText,
    result: {
      target: 'claude-code',
      targetFile,
      backupFile: targetChange ? `${targetFile}.bak` : null,
      exists,
      action: targetChange ? 'update' : 'unchanged',
      added: [],
      removed,
      wouldWrite: targetChange || stateChange,
      written: false,
      policyHash: previous?.policyHash ?? null,
    },
  }
}

function planCodexUnwiring(previous: ManagedHostPolicyState | undefined, targetFile: string): InternalTargetPlan {
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  const stateChange = Boolean(previous)
  if (!exists) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'codex',
        targetFile,
        backupFile: null,
        exists,
        action: 'unchanged',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
      },
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(existingText ?? '')
  } catch (err: unknown) {
    const message = `refusing to modify ${targetFile}: existing file is not valid JSON (${
      err instanceof Error ? err.message : String(err)
    })`
    return {
      targetChange: false,
      stateChange: false,
      nextState: previous ?? null,
      result: {
        target: 'codex',
        targetFile,
        backupFile: null,
        exists,
        action: 'refuse',
        added: [],
        removed: [],
        wouldWrite: false,
        written: false,
        policyHash: previous?.policyHash ?? null,
        error: message,
      },
    }
  }
  const meta = plainObject(parsed) && plainObject(parsed.nebisMeta) ? parsed.nebisMeta : null
  if (!meta || meta.schema !== 'nebis-compiled-policy/v1') {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'codex',
        targetFile,
        backupFile: null,
        exists,
        action: 'skip',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
        reason: 'existing file is not a nebis-managed compiled policy; leaving it untouched',
      },
    }
  }
  return {
    targetChange: true,
    stateChange,
    nextState: null,
    removeState: true,
    existingText,
    result: {
      target: 'codex',
      targetFile,
      backupFile: `${targetFile}.bak`,
      exists,
      action: 'remove',
      added: [],
      removed: [],
      wouldWrite: true,
      written: false,
      policyHash: previous?.policyHash ?? null,
    },
  }
}

function planCodexRulesUnwiring(previous: ManagedHostPolicyState | undefined, targetFile: string): InternalTargetPlan {
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  const stateChange = Boolean(previous)
  if (!exists) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'codex-rules',
        targetFile,
        backupFile: null,
        exists,
        action: 'unchanged',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
      },
    }
  }
  if (!(existingText ?? '').startsWith(CODEX_RULES_MANAGED_HEADER)) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'codex-rules',
        targetFile,
        backupFile: null,
        exists,
        action: 'skip',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
        reason: 'existing file is not a nebis-managed compiled policy; leaving it untouched',
      },
    }
  }
  return {
    targetChange: true,
    stateChange,
    nextState: null,
    removeState: true,
    existingText,
    result: {
      target: 'codex-rules',
      targetFile,
      backupFile: `${targetFile}.bak`,
      exists,
      action: 'remove',
      added: [],
      removed: [],
      wouldWrite: true,
      written: false,
      policyHash: previous?.policyHash ?? null,
    },
  }
}

function planOpencodeUnwiring(previous: ManagedHostPolicyState | undefined, targetFile: string): InternalTargetPlan {
  const existsInfo = readExistingText(targetFile)
  const exists = existsInfo.exists
  const existingText = existsInfo.text
  const stateChange = Boolean(previous)
  if (!exists) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'opencode',
        targetFile,
        backupFile: null,
        exists,
        action: 'unchanged',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
      },
    }
  }
  let existing: Record<string, unknown>
  if (existingText !== null && existingText.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(existingText)
    } catch (err: unknown) {
      const message = `refusing to modify ${targetFile}: existing file is not valid JSON (${
        err instanceof Error ? err.message : String(err)
      })`
      return refusePlan('opencode', targetFile, exists, previous?.policyHash ?? null, previous, message)
    }
    if (!plainObject(parsed)) {
      const message = `refusing to modify ${targetFile}: existing JSON is not an object`
      return refusePlan('opencode', targetFile, exists, previous?.policyHash ?? null, previous, message)
    }
    existing = parsed
  } else {
    existing = {}
  }
  const prevPermissions = stringArray(previous?.managedPermissions) ?? []
  const prevPolicies = stringArray(previous?.managedPolicies) ?? []
  if (!previous || (prevPermissions.length === 0 && prevPolicies.length === 0 && !previous.permissionsCreated && !previous.policiesCreated)) {
    return {
      targetChange: false,
      stateChange,
      nextState: null,
      removeState: true,
      result: {
        target: 'opencode',
        targetFile,
        backupFile: null,
        exists,
        action: 'unchanged',
        added: [],
        removed: [],
        wouldWrite: stateChange,
        written: false,
        policyHash: previous?.policyHash ?? null,
      },
    }
  }
  if (existing.permissions !== undefined && !Array.isArray(existing.permissions)) {
    return refusePlan(
      'opencode',
      targetFile,
      exists,
      previous?.policyHash ?? null,
      previous,
      `refusing to modify ${targetFile}: existing permissions is not an array`,
    )
  }
  if (existing.policies !== undefined && !Array.isArray(existing.policies)) {
    return refusePlan(
      'opencode',
      targetFile,
      exists,
      previous?.policyHash ?? null,
      previous,
      `refusing to modify ${targetFile}: existing policies is not an array`,
    )
  }
  const currentPermissions = existing.permissions === undefined ? [] : (existing.permissions as unknown[])
  const currentPolicies = existing.policies === undefined ? [] : (existing.policies as unknown[])
  const permissionRemoval = removeManagedSerialized(currentPermissions, prevPermissions)
  const policyRemoval = removeManagedSerialized(currentPolicies, prevPolicies)
  const merged: Record<string, unknown> = { ...existing }
  if (existing.permissions !== undefined) {
    if (previous.permissionsCreated === true && permissionRemoval.kept.length === 0) delete merged.permissions
    else merged.permissions = permissionRemoval.kept
  }
  if (existing.policies !== undefined) {
    if (previous.policiesCreated === true && policyRemoval.kept.length === 0) delete merged.policies
    else merged.policies = policyRemoval.kept
  }
  const targetChange = !isDeepStrictEqual(existing, merged)
  const removed = unique([...permissionRemoval.removed, ...policyRemoval.removed])
  return {
    targetChange,
    stateChange,
    nextState: null,
    removeState: true,
    settings: merged,
    existingText,
    result: {
      target: 'opencode',
      targetFile,
      backupFile: targetChange ? `${targetFile}.bak` : null,
      exists,
      action: targetChange ? 'update' : 'unchanged',
      added: [],
      removed,
      wouldWrite: targetChange || stateChange,
      written: false,
      policyHash: previous?.policyHash ?? null,
    },
  }
}

function normalizeUnwireTargets(targets: readonly string[] | undefined): Tier1HostTarget[] {
  if (!targets) return [...TIER1_HOST_TARGETS]
  const requested = new Set(targets)
  return TIER1_HOST_TARGETS.filter((target) => requested.has(target))
}

/**
 * Preview Tier 1 host-native policy unwiring. Never writes or creates
 * directories.
 */
export function planHostPolicyUnwiring({
  scope,
  cwd = process.cwd(),
  home = os.homedir(),
  targets,
}: HostPolicyUnwiringOptions): HostPolicyWiringResult {
  return applyHostPolicyUnwiring({ scope, cwd, home, targets, write: false })
}

/**
 * Preview or apply Tier 1 host-native policy unwiring. Only entries recorded in
 * `host-policy-state.json` are removed from Claude Code settings; the Codex
 * policy file is deleted only when it is a nebis-managed compiled policy.
 */
export function applyHostPolicyUnwiring({
  scope,
  cwd = process.cwd(),
  home = os.homedir(),
  targets,
  write = false,
}: HostPolicyUnwiringOptions & { write?: boolean }): HostPolicyWiringResult {
  const stateFile = stateFileFor(scope, cwd, home)
  let state: HostPolicyState
  try {
    state = readHostPolicyState(stateFile)
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return finalizeResult(scope, stateFile, [], [message], !write, false)
  }
  const selected = normalizeUnwireTargets(targets)
  if (selected.length === 0) {
    return finalizeResult(scope, stateFile, [], ['no Tier 1 host policy target selected'], !write, false)
  }
  const plans: InternalTargetPlan[] = []
  for (const target of selected) {
    const previous = state.hosts[target]
    if (target === 'claude-code') {
      plans.push(planClaudeCodeUnwiring(previous, claudeTargetFile(scope, cwd, home)))
    } else if (target === 'codex') {
      plans.push(planCodexUnwiring(previous, codexTargetFile(scope, cwd, home)))
    } else if (target === 'codex-rules') {
      plans.push(planCodexRulesUnwiring(previous, codexRulesTargetFile(scope, cwd, home)))
    } else {
      plans.push(planOpencodeUnwiring(previous, opencodeTargetFile(scope, cwd, home)))
    }
  }
  const errors = plans.map((plan) => plan.result.error).filter((error): error is string => typeof error === 'string')
  const results = plans.map((plan) => plan.result)
  if (errors.length > 0) {
    return finalizeResult(scope, stateFile, results, errors, !write, false)
  }
  if (!write) {
    return finalizeResult(scope, stateFile, results, [], true, false)
  }

  let wroteAny = false
  let stateChanged = false
  const nextHosts: Record<string, ManagedHostPolicyState> = { ...state.hosts }
  for (const plan of plans) {
    const result = plan.result
    if (plan.targetChange) {
      if (result.exists && result.backupFile && plan.existingText !== null && plan.existingText !== undefined) {
        writeTextAtomic(result.backupFile, plan.existingText)
      }
      if ((result.target === 'claude-code' || result.target === 'opencode') && plan.settings) {
        writeJsonAtomic(result.targetFile, plan.settings)
      } else if (result.target === 'codex' || result.target === 'codex-rules') {
        fs.rmSync(result.targetFile, { force: true })
      }
      result.written = true
      wroteAny = true
    }
    if (plan.removeState && state.hosts[result.target]) {
      delete nextHosts[result.target]
      stateChanged = true
    }
  }
  if (stateChanged) {
    writeJsonAtomic(stateFile, {
      format: HOST_POLICY_STATE_FORMAT,
      schema: HOST_POLICY_STATE_SCHEMA,
      hosts: nextHosts,
    } satisfies HostPolicyState)
    wroteAny = true
  }
  return finalizeResult(scope, stateFile, results, [], false, wroteAny)
}
