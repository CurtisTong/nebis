/**
 * SPEC-29: graded security policy presets and effective-policy explanation.
 *
 * Pure leaf module: no imports, so `risk-config.ts` and `team-policy.ts` can
 * both depend on it without creating an import cycle.
 */

export const SECURITY_PRESETS = ['strict', 'balanced', 'permissive'] as const
export type SecurityPreset = (typeof SECURITY_PRESETS)[number]
export const DEFAULT_SECURITY_PRESET: SecurityPreset = 'balanced'

export interface PresetDefinition {
  requireSignature: boolean
  requirePackageDigest: boolean
  requireDigest: boolean
  staticFindings: 'block' | 'warn'
  dependencyLock: 'require' | 'warn' | 'off'
  capabilityDefault: 'deny-undeclared' | 'restricted-baseline' | 'warn'
  runtimeViolationAction: 'quarantine' | 'alert' | 'log'
  skillVerification: 'replay' | 'before-after'
  description: string
}

export const PRESET_DEFINITIONS: Record<SecurityPreset, PresetDefinition> = {
  strict: {
    requireSignature: true,
    requirePackageDigest: true,
    requireDigest: true,
    staticFindings: 'block',
    dependencyLock: 'require',
    capabilityDefault: 'deny-undeclared',
    runtimeViolationAction: 'quarantine',
    skillVerification: 'replay',
    description: 'Require signatures, package digests and pinned dependency locks; block heuristic findings, deny undeclared capabilities and quarantine runtime violations.',
  },
  balanced: {
    requireSignature: false,
    requirePackageDigest: true,
    requireDigest: true,
    staticFindings: 'warn',
    dependencyLock: 'warn',
    capabilityDefault: 'restricted-baseline',
    runtimeViolationAction: 'alert',
    skillVerification: 'before-after',
    description: 'Require package and content digests, surface heuristic findings and lock drift as warnings, apply a restricted baseline to undeclared capabilities and alert on runtime violations.',
  },
  permissive: {
    requireSignature: false,
    requirePackageDigest: false,
    requireDigest: false,
    staticFindings: 'warn',
    dependencyLock: 'off',
    capabilityDefault: 'warn',
    runtimeViolationAction: 'log',
    skillVerification: 'before-after',
    description: 'Advisory posture: warn on heuristic findings, leave dependency locking off, treat undeclared capabilities as warnings and only log runtime violations.',
  },
}

/** Normalize a raw config/manifest value into a presets enum member, or null. */
export function normalizeSecurityPreset(value: unknown): SecurityPreset | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return (SECURITY_PRESETS as readonly string[]).includes(normalized)
    ? (normalized as SecurityPreset)
    : null
}

export function isValidSecurityPreset(value: unknown): value is SecurityPreset {
  return normalizeSecurityPreset(value) !== null
}

export function getPresetDefinition(preset: unknown): PresetDefinition {
  const normalized = normalizeSecurityPreset(preset) ?? DEFAULT_SECURITY_PRESET
  return { ...PRESET_DEFINITIONS[normalized] }
}

const PRESET_RANK: Record<SecurityPreset, number> = {
  strict: 3,
  balanced: 2,
  permissive: 1,
}

/** Return the stricter of two presets (`strict > balanced > permissive`). */
export function stricterPreset(a: unknown, b: unknown): SecurityPreset | undefined {
  const left = normalizeSecurityPreset(a)
  const right = normalizeSecurityPreset(b)
  if (left === null) return right ?? undefined
  if (right === null) return left
  return PRESET_RANK[left] >= PRESET_RANK[right] ? left : right
}

export interface EffectivePolicyValues extends Omit<PresetDefinition, 'description'> {
  [key: string]: unknown
  revocationMaxAgeHours?: number
}

export type EffectivePolicyField =
  | 'requireSignature'
  | 'requirePackageDigest'
  | 'requireDigest'
  | 'staticFindings'
  | 'dependencyLock'
  | 'capabilityDefault'
  | 'runtimeViolationAction'
  | 'skillVerification'
  | 'revocationMaxAgeHours'

export interface PolicyOverride {
  field: EffectivePolicyField
  value: unknown
  source: 'teamPolicy' | 'localConfig' | 'preset'
}

export interface EffectivePolicyExplanation {
  preset: SecurityPreset
  baseline: PresetDefinition
  overrides: PolicyOverride[]
  effective: EffectivePolicyValues
  /** Active offline revocation freshness limit (SPEC-39); omitted when disabled. */
  revocationMaxAgeHours?: number
  sources: {
    preset: string
    teamPreset: SecurityPreset | null
    localPreset: SecurityPreset | null
    explicitPreset: SecurityPreset | null
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const BOOLEAN_FIELDS = ['requireSignature', 'requirePackageDigest', 'requireDigest'] as const

function stricterFieldValue<
  K extends 'staticFindings' | 'dependencyLock' | 'capabilityDefault' | 'runtimeViolationAction' | 'skillVerification',
>(field: K, current: PresetDefinition[K], candidate: unknown): PresetDefinition[K] {
  const orders: Record<string, readonly string[]> = {
    staticFindings: ['block', 'warn'],
    dependencyLock: ['require', 'warn', 'off'],
    capabilityDefault: ['deny-undeclared', 'restricted-baseline', 'warn'],
    runtimeViolationAction: ['quarantine', 'alert', 'log'],
    skillVerification: ['replay', 'before-after'],
  }
  if (typeof candidate !== 'string') return current
  const order = orders[field]
  if (!order.includes(candidate)) return current
  return (order.indexOf(candidate) <= order.indexOf(String(current)) ? candidate : current) as PresetDefinition[K]
}

function applyOverride(
  effective: EffectivePolicyValues,
  field: PolicyOverride['field'],
  value: unknown,
): void {
  if (field === 'revocationMaxAgeHours') {
    const next =
      typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 87600 ? value : undefined
    if (next !== undefined && next > 0) {
      const current = effective.revocationMaxAgeHours
      effective.revocationMaxAgeHours =
        typeof current === 'number' && current > 0 ? Math.min(current, next) : next
    }
    return
  }
  if ((BOOLEAN_FIELDS as readonly string[]).includes(field)) {
    if (typeof value === 'boolean') {
      const key = field as (typeof BOOLEAN_FIELDS)[number]
      effective[key] = effective[key] || value
    }
    return
  }
  const key = field as Exclude<PolicyOverride['field'], (typeof BOOLEAN_FIELDS)[number] | 'revocationMaxAgeHours'>
  ;(effective as unknown as Record<string, unknown>)[key] = stricterFieldValue(key, effective[key], value)
}

function collectTeamPolicyOverrides(teamPolicy: unknown): PolicyOverride[] {
  const overrides: PolicyOverride[] = []
  if (!plainObject(teamPolicy)) return overrides
  const rawPolicy = plainObject(teamPolicy.policy) ? teamPolicy.policy : teamPolicy
  const skills = plainObject(rawPolicy.skills) ? rawPolicy.skills : {}
  const push = (field: PolicyOverride['field'], value: unknown) => {
    if (value !== undefined) overrides.push({ field, value, source: 'teamPolicy' })
  }
  // Canonical policies always materialise false for legacy digest switches;
  // only `true` is an explicit tightening override worth listing.
  if (skills.requireSignature === true) push('requireSignature', true)
  if (skills.requirePackageDigest === true) push('requirePackageDigest', true)
  if (skills.requireDigest === true) push('requireDigest', true)
  push('staticFindings', skills.staticFindings)
  push('dependencyLock', rawPolicy.dependencyLock ?? skills.dependencyLock)
  push('capabilityDefault', rawPolicy.capabilityDefault ?? skills.capabilityDefault)
  push('runtimeViolationAction', rawPolicy.runtimeViolationAction ?? skills.runtimeViolationAction)
  if (skills.verification !== undefined) push('skillVerification', skills.verification)
  if (skills.revocationMaxAgeHours !== undefined) push('revocationMaxAgeHours', skills.revocationMaxAgeHours)
  return overrides
}

function collectLocalConfigOverrides(localConfig: unknown): PolicyOverride[] {
  const overrides: PolicyOverride[] = []
  if (!plainObject(localConfig)) return overrides
  const push = (field: PolicyOverride['field'], value: unknown) => {
    if (value !== undefined) overrides.push({ field, value, source: 'localConfig' })
  }
  for (const field of BOOLEAN_FIELDS) {
    if (localConfig[field] === true) push(field, true)
  }
  push('staticFindings', localConfig.staticFindings ?? localConfig.STATIC_FINDINGS)
  push('dependencyLock', localConfig.dependencyLock ?? localConfig.DEPENDENCY_LOCK)
  push('capabilityDefault', localConfig.capabilityDefault ?? localConfig.CAPABILITY_DEFAULT)
  push('runtimeViolationAction', localConfig.runtimeViolationAction ?? localConfig.RUNTIME_VIOLATION_ACTION)
  if (localConfig.skillVerification !== undefined) push('skillVerification', localConfig.skillVerification)
  if (localConfig.SKILL_VERIFICATION !== undefined) push('skillVerification', localConfig.SKILL_VERIFICATION)
  if (localConfig.REVOCATION_MAX_AGE_HOURS !== undefined) {
    push('revocationMaxAgeHours', localConfig.REVOCATION_MAX_AGE_HOURS)
  }
  return overrides
}

/**
 * Explain the baseline + explicit overrides + effective values of a policy.
 * Presets are monotonic: a weaker local or child value never relaxes a
 * stricter baseline or team override.
 */
export function explainEffectivePolicy({
  preset,
  teamPolicy,
  localConfig,
}: {
  preset?: unknown
  teamPolicy?: unknown
  localConfig?: unknown
} = {}): EffectivePolicyExplanation {
  const explicitPreset = normalizeSecurityPreset(preset)
  const rawPolicy = plainObject(teamPolicy)
    ? (plainObject(teamPolicy.policy) ? teamPolicy.policy : teamPolicy)
    : {}
  const teamPreset = normalizeSecurityPreset(rawPolicy.preset)
  const localPreset = normalizeSecurityPreset(
    plainObject(localConfig) ? localConfig.SECURITY_PRESET : undefined,
  )
  let chosenPreset: SecurityPreset | undefined
  let presetSource = 'default'
  if (explicitPreset !== null) {
    chosenPreset = explicitPreset
    presetSource = 'explicit'
  }
  for (const [candidate, source] of [
    [teamPreset, 'teamPolicy'],
    [localPreset, 'localConfig'],
  ] as const) {
    const next = stricterPreset(chosenPreset, candidate)
    if (next !== undefined && next !== chosenPreset) presetSource = source
    else if (chosenPreset === undefined && next !== undefined) presetSource = source
    chosenPreset = next
  }
  const effectivePreset = chosenPreset ?? DEFAULT_SECURITY_PRESET
  if (chosenPreset === undefined) presetSource = 'default'

  const baseline = getPresetDefinition(effectivePreset)
  const overrides: PolicyOverride[] = [
    ...collectTeamPolicyOverrides(teamPolicy),
    ...collectLocalConfigOverrides(localConfig),
  ]
  const effective: EffectivePolicyValues = {
    requireSignature: baseline.requireSignature,
    requirePackageDigest: baseline.requirePackageDigest,
    requireDigest: baseline.requireDigest,
    staticFindings: baseline.staticFindings,
    dependencyLock: baseline.dependencyLock,
    capabilityDefault: baseline.capabilityDefault,
    runtimeViolationAction: baseline.runtimeViolationAction,
    skillVerification: baseline.skillVerification,
  }
  for (const override of overrides) {
    if (override.value !== undefined) applyOverride(effective, override.field, override.value)
  }
  return {
    preset: effectivePreset,
    baseline,
    overrides,
    effective,
    ...(effective.revocationMaxAgeHours !== undefined
      ? { revocationMaxAgeHours: effective.revocationMaxAgeHours }
      : {}),
    sources: {
      preset: presetSource,
      teamPreset,
      localPreset,
      explicitPreset,
    },
  }
}
