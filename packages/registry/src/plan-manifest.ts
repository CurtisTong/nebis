import { packageDigestFromFiles, skillHash } from './store.js'

export const SCHEMA = 1

export function bumpSkillVersion(prevVersion: unknown, kind = 'minor'): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(prevVersion ?? ''))
  if (!m) return '1.0.0'
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`
  return `${major}.${minor + 1}.0`
}

function nextSkillVersion(prior: any, hash: string) {
  const prevHistory = Array.isArray(prior?.history)
    ? prior.history.filter((h: any) => h && typeof h.version === 'string' && typeof h.sha256 === 'string')
    : []
  if (prior?.sha256 === hash && typeof prior?.version === 'string') {
    const history = prevHistory.length > 0 ? prevHistory : [{ version: prior.version, sha256: hash }]
    return { version: prior.version, history }
  }
  const version = prior?.version ? bumpSkillVersion(prior.version, 'minor') : '1.0.0'
  const history = [...prevHistory]
  if (prior?.sha256 && history.length === 0) {
    history.push({ version: prior.version ?? '1.0.0', sha256: prior.sha256 })
  }
  history.push({ version, sha256: hash })
  return { version, history }
}

export function buildManifest({ plan, previous = null, id, name, version, description = null, publishedAt = null, owners = null }: {
  plan: any
  previous?: any
  id?: string
  name?: string
  version?: string
  description?: string | null
  publishedAt?: string | null
  owners?: Record<string, string> | null
}) {
  const skills: Record<string, any> = {}
  const ownerFor = (skillName: string) => {
    if (owners && Object.hasOwn(owners, skillName)) return owners[skillName]
    const prior = previous?.skills?.[skillName]?.owner
    return typeof prior === 'string' ? prior : undefined
  }
  for (const item of plan.publish) {
    // A previous decision of `deprecated` is a human's judgement about a skill
    // that still exists; keep it rather than resetting to `published`.
    const prior = previous?.skills?.[item.name]
    const state = item.previousStatus === 'deprecated'
      ? prior ?? { status: 'deprecated' }
      : {
          status: 'published',
          ...(prior?.mandatory === true ? { mandatory: true } : {}),
          ...(prior?.kind ? { kind: prior.kind } : {}),
        }
    const owner = ownerFor(item.name)
    const hash = skillHash(item.text)
    const ver = nextSkillVersion(prior, hash)
    skills[item.name] = {
      ...governanceState(state),
      ...(owner ? { owner } : {}),
      version: ver.version,
      sha256: hash,
      packageDigest: packageDigestFromFiles([{ path: 'SKILL.md', data: Buffer.from(item.text, 'utf8') }]),
      history: ver.history,
    }
  }
  // A defer is a no-op on the published skill: restore the previous manifest
  // entry exactly (status, sha256, reason, owner) instead of dropping it. This
  // matters when the prior state was `deprecated` with no body left on disk.
  for (const item of plan.deferred ?? []) {
    const prior = previous?.skills?.[item.name]
    if (!prior || prior.status === 'revoked') continue
    const owner = ownerFor(item.name)
    skills[item.name] = {
      ...governanceState({ status: 'published', ...prior }),
      ...(typeof prior.sha256 === 'string' ? { sha256: prior.sha256 } : {}),
      ...(typeof prior.packageDigest === 'string' ? { packageDigest: prior.packageDigest } : {}),
      ...(owner ? { owner } : {}),
    }
  }
  // Resolution deprecations: mark deprecated and let applyPlan remove the body.
  for (const item of plan.deprecated ?? []) {
    if (Object.hasOwn(skills, item.name)) continue
    if (previous?.skills?.[item.name]?.status === 'revoked') continue
    const prior = previous?.skills?.[item.name] ?? {}
    const owner = ownerFor(item.name)
    skills[item.name] = { ...governanceState({ ...prior, status: 'deprecated', reason: item.reason }), ...(owner ? { owner } : {}) }
  }
  // Revocations outlive the skill. If a revoked name is still in some store the
  // plan skipped it; if it is in no store at all, the decision still has to be
  // in the manifest, because the skill can come back from an old checkout and
  // the next publish must refuse it again.
  for (const [skillName, state] of Object.entries(previous?.skills ?? {}) as Array<[string, any]>) {
    if (state?.status !== 'revoked') continue
    if (Object.hasOwn(skills, skillName)) continue
    const owner = ownerFor(skillName)
    skills[skillName] = { ...governanceState(state), ...(owner ? { owner } : {}) }
  }
  const provenance: Record<string, any> = Object.fromEntries(
    plan.publish.map((item: any) => [item.name, { stores: item.stores, evidence: item.evidence }]),
  )
  for (const item of plan.deferred ?? []) {
    const prior = previous?.provenance?.[item.name]
    if (prior !== undefined && !Object.hasOwn(provenance, item.name)) provenance[item.name] = prior
  }
  const manifest: any = {
    schema: SCHEMA,
    id,
    name,
    version: version ?? null,
    description: description ?? null,
    publishedAt: publishedAt ?? null,
    ...(previous?.policy ? { policy: previous.policy } : {}),
    ...(Array.isArray(previous?.extends) && previous.extends.length > 0 ? { extends: previous.extends } : {}),
    generatedBy: '@nebis/registry',
    sources: plan.stores,
    skills,
    // Provenance per published skill: how many stores arrived at this body.
    provenance,
  }
  const resolutions = { ...(previous?.resolutions ?? {}), ...(plan.resolutions ?? {}) }
  if (Object.keys(resolutions).length > 0) {
    manifest.resolutions = Object.fromEntries(
      Object.keys(resolutions).sort().map((name) => [name, resolutions[name]]),
    )
  }
  return { ...manifest, digest: releaseDigest(snapshot(manifest)) }
}

function governanceState({ status, mandatory, kind, reason, since, version, history }: any) {
  return {
    status,
    ...(mandatory === true ? { mandatory: true } : {}),
    ...(kind === 'policy' || kind === 'knowledge' ? { kind } : {}),
    ...(typeof version === 'string' ? { version } : {}),
    ...(Array.isArray(history) && history.length > 0 ? { history } : {}),
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(typeof since === 'string' ? { since } : {}),
  }
}

// 对象按键排序，数组保序。发布时间不参与审批，来源路径和治理信息只以摘要进入收据。
function hashJson(value: any): string {
  return skillHash(JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]))
      : v,
  ))
}

export function snapshot(manifest: any) {
  const { schema, id, version, digest, publishedAt, ...metadata } = manifest
  const skills = Object.fromEntries(Object.entries(metadata.skills)
    .filter(([, state]: [string, any]) => state.status !== 'revoked' && typeof state.sha256 === 'string')
    .map(([name, state]: [string, any]) => [name, state.sha256]))
  return { schema, id, version, metadataHash: hashJson(metadata), skills }
}

export function releaseDigest({ schema, id, version, metadataHash, skills }: any): string {
  return hashJson({ schema, id, version, metadataHash, skills })
}

/** A manifest string with sorted keys at the top level, so it diffs cleanly. */
export function manifestText(manifest: any): string {
  return `${JSON.stringify(manifest, null, 2)}\n`
}
