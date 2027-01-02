/**
 * Generic, offline CI validation for a team knowledge repository.
 *
 * The kernel cannot stop a member from editing files and pushing directly;
 * this module is the deterministic check a CI job runs on the resulting repo.
 * It reads only files under the target directory and never calls git, Docker
 * or the network.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { die, out } from './cli-core.js'
import { descriptionOf, tierOf } from './export.js'
import { bodyHashOf, localPathIn } from './publish.js'
import { evaluateMandatoryBudget } from './recall.js'
import { findSecrets } from './secrets.js'
import { diagnoseTeamSkills, reportBlocking } from './skill-trust.js'
import {
  loadTeamNode,
  manifestRevocations,
  readManifest,
  readTeamSkills,
  revocationUpdatedAt,
  teamPolicyHash,
  type TeamManifestData,
  type TeamNode,
  type TeamProblem,
  type TeamSkill,
} from './team.js'
import { verifyTeamNodeSignatureResult } from './team-signature.js'
import { explainEffectivePolicy, type EffectivePolicyExplanation } from './policy-presets.js'
import {
  mergeStrictTeamPolicy,
  policyTighteningConflicts,
  type CanonicalTeamPolicy,
  type PolicyTighteningConflict,
  type TeamSkillExemption,
} from './team-policy.js'
import type { CliFlags } from './types.js'
import { oneLine } from './util.js'

const SIGNATURE_CODES = new Set([
  'signature-missing',
  'signature-invalid',
  'signature-untrusted',
  'signature-denied',
  'signature-key-mismatch',
  'signature-key-id-invalid',
])

/** One validation finding, named by code, file and human detail. */
export interface TeamValidationProblem {
  code: string
  file: string
  detail: string
}

export interface ValidateTeamRepoInput {
  dir?: string | null
  trustedPolicyHash?: string | null
  changed?: string[] | null
  explain?: boolean
  cwd?: string
}

export interface PolicyInheritanceLayer {
  id: string
  teamId: string
  manifestId: string
  name: string
  source: string
  role: 'child' | 'parent'
  inherited: boolean
  policyHash: string
}

export interface PolicyExemptionIntersection {
  skill: string
  code: string
  approvedBy: string
  approvedAt: string
  expiresAt: string
  ticket?: string
  sources: string[]
}

export interface PolicyRevocationPropagation {
  name: string
  skill: string
  status: 'revoked' | 'tombstone'
  source: string | null
  sourceTeamId: string | null
  from: string | null
  to: string
  inherited: boolean
  version: string | null
  sha256: string | null
  packageDigest: string | null
  revokedAt: string | null
  versioned: boolean
}

export interface PolicyInheritance {
  chain: PolicyInheritanceLayer[]
  tighteningConflicts: PolicyTighteningConflict[]
  exemptionIntersection: PolicyExemptionIntersection[]
  revocationPropagation: PolicyRevocationPropagation[]
}

export interface ValidateTeamPayload {
  ok: boolean
  dir: string
  policyHash: string | null
  trustedPolicyHash: string | null
  publishedAt?: string | null
  revocationUpdatedAt?: string | null
  checked: { pages: number; skills: number }
  errors: TeamValidationProblem[]
  warnings: TeamValidationProblem[]
  skillTrust: unknown
  policyExplanation?: EffectivePolicyExplanation
  policyInheritance?: PolicyInheritance
}

export interface ValidateTeamResult {
  ok: boolean
  payload: ValidateTeamPayload
}

interface IndexedPage {
  slug: string
  meta: Record<string, unknown>
  rel: string
}

interface ValidatePageInput {
  page: IndexedPage
  dir: string
  assetsDir: string
  manifest: TeamManifestData
  effectivePolicy: TeamManifestData['policy']
  currentPolicyHash: string
  scoped: boolean
  fullText: string
}

interface WalkedAssets {
  pages: string[]
  symlinks: string[]
}

interface SafeAssetTarget {
  ok: boolean
  full?: string
  reason?: string
  missing?: boolean
  symlink?: boolean
}

function isDirectory(value: string): boolean {
  try {
    return fs.statSync(value).isDirectory()
  } catch {
    return false
  }
}

function isFile(value: string): boolean {
  try {
    return fs.statSync(value).isFile()
  } catch {
    return false
  }
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function expandHome(value: string, home: string = os.homedir()): string {
  return value.startsWith('~/') ? path.join(home, value.slice(2)) : value
}

function teamDirFromFlags(flags: CliFlags, cwd: string, env: NodeJS.ProcessEnv, home: string = os.homedir()): string {
  const raw =
    typeof flags.dir === 'string' && flags.dir.trim() !== ''
      ? flags.dir
      : typeof env.NEBIS_TEAM_DIR === 'string' && env.NEBIS_TEAM_DIR.trim() !== ''
        ? env.NEBIS_TEAM_DIR
        : cwd
  return path.resolve(cwd, expandHome(raw, home))
}

function relFile(root: string, file: string): string {
  if (typeof file !== 'string' || file === '') return file
  const rel = path.relative(root, file)
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/')
}

function err(code: string, file: string, detail: string): TeamValidationProblem {
  return { code, file, detail }
}

function normalizeRel(value: unknown): string {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/')
}

function parseFrontmatter(text: unknown): { meta: Record<string, string>; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? ''))
  if (!match) return null
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (!pair) continue
    const key = pair[1]
    let value = pair[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      try {
        value = value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1)
      } catch {
        /* keep raw value so validation reports the field */
      }
    }
    meta[key] = value
  }
  return { meta, body: String(text).slice(match[0].length) }
}

/** Extract the knowledge body `renderBody` wrapped, for body hash recomputation. */
export function extractKnowledgeText(pageText: unknown, kind: unknown): string | null {
  const parsed = parseFrontmatter(pageText)
  if (!parsed) return null
  let body = parsed.body.replace(/^\r?\n+/, '')
  let cut = body.lastIndexOf('\n---\n来源：')
  if (cut < 0) cut = body.lastIndexOf('\n---\n')
  if (cut >= 0) body = body.slice(0, cut)
  body = body.replace(/\r?\n+$/, '')
  const lines = body.split(/\r?\n/)
  if (lines[0]?.startsWith('# ')) lines.shift()
  if (kind === 'skill') {
    const heading = lines.findIndex((line) => line.trim() === '## Skill body')
    if (heading < 0) return null
    let index = heading + 1
    while (index < lines.length && lines[index].trim() === '') index += 1
    const fenceMatch = /^(`{3,})markdown$/.exec(lines[index] ?? '')
    if (!fenceMatch) return null
    const fence = fenceMatch[1]
    const content: string[] = []
    for (index += 1; index < lines.length; index += 1) {
      if (lines[index] === fence) return content.join('\n')
      content.push(lines[index])
    }
    return null
  }
  while (lines[0] === '') lines.shift()
  return lines.join('\n')
}

function safeAssetTarget(assetsDir: string, rel: string): SafeAssetTarget {
  if (!rel || rel.includes('\0') || path.posix.isAbsolute(rel)) return { ok: false, reason: 'escapes assets/' }
  const parts = rel.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return { ok: false, reason: 'escapes assets/' }
  }
  let current = assetsDir
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index])
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(current)
    } catch {
      return { ok: false, missing: true, full: current }
    }
    if (stat.isSymbolicLink()) return { ok: false, symlink: true, full: current }
    if (index < parts.length - 1 && !stat.isDirectory()) return { ok: false, missing: true, full: current }
    if (index === parts.length - 1 && !stat.isFile()) return { ok: false, missing: true, full: current }
  }
  const full = path.resolve(assetsDir, ...parts)
  if (full !== assetsDir && !full.startsWith(path.resolve(assetsDir) + path.sep)) {
    return { ok: false, reason: 'escapes assets/' }
  }
  return { ok: true, full }
}

function walkAssetMarkdown(
  assetsDir: string,
  current: string = assetsDir,
  found: WalkedAssets = { pages: [], symlinks: [] },
): WalkedAssets {
  if (!isDirectory(current)) return found
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name)
    if (entry.isSymbolicLink()) {
      if (entry.name.endsWith('.md')) {
        found.symlinks.push(path.relative(assetsDir, full).split(path.sep).join('/'))
      }
      continue
    }
    if (entry.isDirectory()) {
      walkAssetMarkdown(assetsDir, full, found)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      found.pages.push(path.relative(assetsDir, full).split(path.sep).join('/'))
    }
  }
  return found
}

const FIELD_RULES: Array<[string, (value: string) => boolean]> = [
  ['title', (value: string) => typeof value === 'string' && value.trim() !== ''],
  ['type', (value: string) => typeof value === 'string' && value.trim() !== ''],
  ['project', (value: string) => typeof value === 'string' && value.trim() !== ''],
  ['nebis_proposal', (value: string) => /^p-\d{8}-\d{3}$/.test(value)],
  ['nebis_hash', (value: string) => /^[a-f0-9]{12}$/.test(value)],
  ['nebis_kind', (value: string) => value === 'memory' || value === 'skill'],
  ['nebis_project', (value: string) => /^[a-f0-9]{12}$/.test(value)],
  ['nebis_policy_hash', (value: string) => /^[a-f0-9]{64}$/.test(value)],
  ['nebis_auto_merged', (value: string) => value === 'true' || value === 'false'],
  ['source', (value: string) => value === 'nebis'],
]

function validatePage({
  page,
  dir,
  assetsDir,
  manifest,
  effectivePolicy,
  currentPolicyHash,
  scoped,
  fullText,
}: ValidatePageInput): TeamValidationProblem[] {
  const errors: TeamValidationProblem[] = []
  const file = `assets/${page.rel}`
  const parsed = parseFrontmatter(fullText)
  if (!parsed) {
    errors.push(err('frontmatter-missing', file, 'the asset page has no YAML frontmatter'))
    return errors
  }
  const meta: Record<string, string> = parsed.meta
  for (const [key, valid] of FIELD_RULES) {
    if (!(key in meta) || meta[key] === '') {
      errors.push(err('frontmatter-field-missing', file, `frontmatter is missing required field "${key}"`))
      continue
    }
    if (!valid(meta[key])) {
      errors.push(
        err(
          key === 'source' ? 'page-source-invalid' : 'frontmatter-field-invalid',
          file,
          `frontmatter field "${key}" has an invalid value`,
        ),
      )
    }
  }
  if (meta.nebis_auto_merged !== undefined && meta.nebis_auto_merged !== 'false') {
    errors.push(err('auto-merged-not-allowed', file, 'auto-merged entries may not be published to a team repository'))
  }
  if (scoped && /^[a-f0-9]{64}$/.test(meta.nebis_policy_hash ?? '') && meta.nebis_policy_hash !== currentPolicyHash) {
    errors.push(
      err(
        'page-policy-hash-mismatch',
        file,
        `page policy hash ${meta.nebis_policy_hash} does not match current ${currentPolicyHash}`,
      ),
    )
  }
  const kind = meta.nebis_kind
  if ((kind === 'memory' || kind === 'skill') && /^[a-f0-9]{12}$/.test(meta.nebis_project ?? '')) {
    const text = extractKnowledgeText(fullText, kind)
    if (text === null) {
      errors.push(err('body-hash-mismatch', file, 'the knowledge body could not be extracted for hashing'))
    } else {
      const expected = bodyHashOf({ kind, text, projectId: meta.nebis_project })
      if (/^[a-f0-9]{12}$/.test(meta.nebis_hash ?? '') && expected !== meta.nebis_hash) {
        errors.push(err('body-hash-mismatch', file, `recorded hash ${meta.nebis_hash} does not match body ${expected}`))
      }
    }
  }
  const localPath = localPathIn(fullText)
  if (localPath) errors.push(err('local-path', file, `page contains a local path: ${oneLine(localPath)}`))
  const secretKinds = findSecrets(fullText)
  if (secretKinds.length > 0) {
    errors.push(err('secret', file, `page contains secret-like content: ${secretKinds.join(', ')}`))
  }
  if (kind === 'skill') {
    // POLICY-006: page checks use the merged effective policy (parent + child),
    // not the child manifest's raw policy.
    if (effectivePolicy.publish.allowSkills !== true) {
      errors.push(err('skill-publish-disabled', file, 'team policy does not allow publishing skills'))
    }
    if (effectivePolicy.replay.requireIsolation === true) {
      if (!meta.nebis_replay_run) {
        errors.push(err('skill-replay-missing', file, 'skill page is missing nebis_replay_run'))
      }
      if (meta.nebis_replay_executor !== 'docker') {
        errors.push(err('skill-replay-not-isolated', file, 'skill replay executor must be docker'))
      }
      if (meta.nebis_replay_network !== 'none') {
        errors.push(err('skill-replay-not-isolated', file, 'skill replay network must be none'))
      }
      if (!['ro', 'snapshot'].includes(meta.nebis_replay_mount)) {
        errors.push(err('skill-replay-not-isolated', file, 'skill replay mount must be ro or snapshot'))
      }
    }
    if (effectivePolicy.replay.requireImageDigest === true) {
      if (!/@sha256:[a-f0-9]{64}$/i.test(meta.nebis_replay_image ?? '')) {
        errors.push(err('skill-replay-no-image-digest', file, 'skill replay image must be pinned with @sha256:<64hex>'))
      }
    }
  }
  return errors
}

interface InternalPolicyLayer {
  id: string
  name: string
  policy: CanonicalTeamPolicy
  revocations: ReturnType<typeof manifestRevocations>
}

function resolveTeamPath(value: string, base: string): string {
  return path.resolve(base, value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value)
}

function collectPolicyLayers(
  rootDir: string,
  manifest: TeamManifestData,
  depth: number = 0,
  visited: Set<string> = new Set(),
): { layers: InternalPolicyLayer[]; effective: CanonicalTeamPolicy; tightening: PolicyTighteningConflict[] } {
  let canonical = rootDir
  try {
    canonical = fs.realpathSync(rootDir)
  } catch {
    /* missing roots are reported by the main validator */
  }
  const nextVisited = new Set(visited)
  if (!nextVisited.has(canonical)) nextVisited.add(canonical)
  const own: InternalPolicyLayer = {
    id: manifest.id,
    name: manifest.name,
    policy: manifest.policy,
    revocations: manifestRevocations(manifest),
  }
  const parentLayers: InternalPolicyLayer[] = []
  const tightening: PolicyTighteningConflict[] = []
  let effective = manifest.policy
  for (const rel of manifest.extends ?? []) {
    if (depth >= 4) break
    const parentDir = resolveTeamPath(rel, rootDir)
    let parentReal = parentDir
    try {
      parentReal = fs.realpathSync(parentDir)
    } catch {
      continue
    }
    if (nextVisited.has(parentReal)) continue
    const { manifest: parentManifest } = readManifest(parentDir)
    if (!parentManifest) continue
    const parent = collectPolicyLayers(parentDir, parentManifest, depth + 1, nextVisited)
    tightening.push(...parent.tightening)
    tightening.push(...policyTighteningConflicts(parent.effective, effective))
    effective = mergeStrictTeamPolicy(parent.effective, effective)
    parentLayers.push(...parent.layers)
  }
  return { layers: [own, ...parentLayers], effective, tightening }
}

function buildPolicyInheritance(
  rootDir: string,
  manifest: TeamManifestData,
): PolicyInheritance {
  const collected = collectPolicyLayers(rootDir, manifest)
  const chain: PolicyInheritanceLayer[] = collected.layers.map((layer, index) => ({
    id: layer.id,
    teamId: layer.id,
    manifestId: layer.id,
    name: layer.name,
    source: layer.id,
    role: index === 0 ? 'child' : 'parent',
    inherited: index > 0,
    policyHash: teamPolicyHash(layer.policy),
  }))
  const exemptions: TeamSkillExemption[] = collected.effective.skills?.exemptions ?? []
  const exemptionIntersection: PolicyExemptionIntersection[] = exemptions.map((exemption) => {
    const serialized = JSON.stringify(exemption)
    const sources = collected.layers
      .filter((layer) =>
        (layer.policy.skills?.exemptions ?? []).some((entry) => JSON.stringify(entry) === serialized))
      .map((layer) => layer.id)
    return {
      skill: exemption.skill,
      code: exemption.code,
      approvedBy: exemption.approvedBy,
      approvedAt: exemption.approvedAt,
      expiresAt: exemption.expiresAt,
      ...(exemption.ticket ? { ticket: exemption.ticket } : {}),
      sources,
    }
  })
  const propagated = new Map<string, PolicyRevocationPropagation>()
  for (const layer of collected.layers.slice(1)) {
    for (const entry of layer.revocations) {
      const source = entry.sourceTeamId ?? layer.id
      const status = entry.status === 'tombstone' ? 'tombstone' : 'revoked'
      const revokedAt = entry.revokedAt ?? entry.since ?? null
      const key = [entry.name, entry.version ?? '', entry.sha256 ?? '', entry.packageDigest ?? '', status, source].join('|')
      if (propagated.has(key)) continue
      propagated.set(key, {
        name: entry.name,
        skill: entry.name,
        status,
        source,
        sourceTeamId: source,
        from: source,
        to: manifest.id,
        inherited: true,
        version: entry.version ?? null,
        sha256: entry.sha256 ?? null,
        packageDigest: entry.packageDigest ?? null,
        revokedAt,
        versioned: Boolean(entry.version || entry.sha256 || entry.packageDigest),
      })
    }
  }
  const revocationPropagation = [...propagated.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || String(a.source).localeCompare(String(b.source)))
  return {
    chain,
    tighteningConflicts: collected.tightening,
    exemptionIntersection,
    revocationPropagation,
  }
}

export function validateTeamRepo({
  dir,
  trustedPolicyHash = null,
  changed = null,
  explain = false,
  cwd = process.cwd(),
}: ValidateTeamRepoInput = {}): ValidateTeamResult {
  const root = path.resolve(cwd, dir ?? '.')
  const errors: TeamValidationProblem[] = []
  const hasTrusted = trustedPolicyHash !== null && trustedPolicyHash !== undefined
  const rawTrusted = hasTrusted ? String(trustedPolicyHash).trim() : null
  let normalizedTrusted: string | null = null
  if (hasTrusted) {
    if (!/^[a-f0-9]{64}$/.test(rawTrusted!)) {
      errors.push(
        err('trusted-policy-hash-invalid', '(trusted-policy-hash)', 'trusted policy hash must be 64 lowercase hex characters'),
      )
    } else {
      normalizedTrusted = rawTrusted
    }
  }
  if (!isDirectory(root)) {
    errors.push(err('root-missing', root, `the team repository directory does not exist (${root})`))
    return {
      ok: false,
      payload: {
        ok: false,
        dir: root,
        policyHash: null,
        trustedPolicyHash: normalizedTrusted ?? rawTrusted,
        publishedAt: null,
        revocationUpdatedAt: null,
        checked: { pages: 0, skills: 0 },
        errors,
        warnings: [],
        skillTrust: null,
      },
    }
  }
  const { manifest, problems } = readManifest(root)
  if (manifest === null) {
    for (const item of problems) {
      errors.push(err(item.kind, relFile(root, item.file), item.detail))
    }
    return {
      ok: false,
      payload: {
        ok: false,
        dir: root,
        policyHash: null,
        trustedPolicyHash: normalizedTrusted ?? rawTrusted,
        publishedAt: null,
        revocationUpdatedAt: null,
        checked: { pages: 0, skills: 0 },
        errors,
        warnings: [],
        skillTrust: null,
      },
    }
  }
  let effectivePolicy = manifest.policy
  let inheritedProblems: TeamProblem[] = []
  let inheritedNode: TeamNode | null = null
  if (Array.isArray(manifest.extends) && manifest.extends.length > 0) {
    inheritedNode = loadTeamNode(root)
    // POLICY-003/004: parent problems and skills are always part of the
    // diagnosis, whether or not the parent node is usable.
    inheritedProblems = inheritedNode.problems
    if (!inheritedNode.usable) {
      for (const item of inheritedNode.problems) {
        errors.push(err(item.kind, relFile(root, item.file), item.detail))
      }
    } else if (inheritedNode.effectivePolicy) {
      effectivePolicy = inheritedNode.effectivePolicy
    }
  }
  const sigResult = verifyTeamNodeSignatureResult(root, manifest, effectivePolicy)
  const sigProblem = sigResult.problem
  if (sigProblem) {
    errors.push(err(sigProblem.kind, relFile(root, sigProblem.file), sigProblem.detail))
  }
  const currentPolicyHash = teamPolicyHash(effectivePolicy)
  if (normalizedTrusted !== null && normalizedTrusted !== currentPolicyHash) {
    errors.push(
      err(
        'policy-hash-mismatch',
        'nebis-team.json',
        `policy hash ${currentPolicyHash} does not match trusted ${normalizedTrusted}`,
      ),
    )
  }

  const assetsDir = path.join(root, 'assets')
  const changedSet =
    Array.isArray(changed) && changed !== null
      ? new Set(changed.map((entry) => normalizeRel(String(entry).trim())).filter(Boolean))
      : null
  const indexed: IndexedPage[] = []
  const registered = new Set<string>()
  const indexFile = path.join(assetsDir, 'index.json')
  if (fs.existsSync(assetsDir) && fs.lstatSync(assetsDir).isSymbolicLink()) {
    errors.push(err('index-symlink', 'assets', 'the assets directory may not be a symbolic link'))
  } else if (fs.existsSync(indexFile) && fs.lstatSync(indexFile).isSymbolicLink()) {
    errors.push(err('index-symlink', 'assets/index.json', 'assets/index.json may not be a symbolic link'))
  } else if (!isFile(indexFile)) {
    errors.push(err('index-missing', 'assets/index.json', 'the team repository has no assets/index.json'))
  } else {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    } catch (readErr) {
      errors.push(err('index-invalid', 'assets/index.json', `assets/index.json is not valid JSON (${(readErr as Error).message})`))
    }
    if (parsed !== null) {
      if (!plainObject(parsed) || !plainObject(parsed.pages)) {
        errors.push(err('index-invalid', 'assets/index.json', 'assets/index.json must contain a "pages" object'))
      } else {
        for (const [slug, meta] of Object.entries(parsed.pages)) {
          if (!plainObject(meta) || typeof meta.file !== 'string' || meta.file.trim() === '') {
            errors.push(err('index-entry-invalid', 'assets/index.json', `page "${oneLine(slug)}" has no valid file entry`))
            continue
          }
          const rel = normalizeRel(meta.file)
          if (!rel.endsWith('.md')) {
            errors.push(err('index-entry-invalid', 'assets/index.json', `page "${oneLine(slug)}" does not point to a .md file`))
            continue
          }
          const target = safeAssetTarget(assetsDir, rel)
          if (!target.ok) {
            if (target.symlink) {
              errors.push(err('index-symlink', `assets/${rel}`, 'asset pages may not be symbolic links'))
            } else if (target.reason) {
              errors.push(err('index-path-escape', `assets/${rel}`, `indexed file ${target.reason}`))
            } else {
              errors.push(err('index-target-missing', `assets/${rel}`, 'the indexed asset page does not exist'))
            }
            registered.add(rel)
            continue
          }
          registered.add(rel)
          indexed.push({ slug, meta, rel })
        }
      }
    }
  }
  const walked = walkAssetMarkdown(assetsDir)
  for (const rel of walked.symlinks) {
    errors.push(err('index-symlink', `assets/${rel}`, 'asset pages may not be symbolic links'))
  }
  for (const rel of walked.pages) {
    if (!registered.has(rel)) {
      errors.push(err('orphan-page', `assets/${rel}`, 'page is not registered in assets/index.json'))
    }
  }

  let checkedPages = 0
  for (const page of indexed) {
    checkedPages += 1
    const file = `assets/${page.rel}`
    let text: string
    try {
      text = fs.readFileSync(path.join(assetsDir, ...page.rel.split('/')), 'utf8')
    } catch (readErr) {
      const error = readErr as NodeJS.ErrnoException
      errors.push(err('index-target-missing', file, `the indexed asset page could not be read (${error.code ?? error.message})`))
      continue
    }
    const scoped = changedSet === null || changedSet.has(file) || changedSet.has(page.rel)
    errors.push(
      ...validatePage({
        page,
        dir: root,
        assetsDir,
        manifest,
        effectivePolicy,
        currentPolicyHash,
        scoped,
        fullText: text,
      }),
    )
  }

  const skillProblems: TeamProblem[] = []
  const skillSourceProblems: TeamProblem[] = [...inheritedProblems]
  let loadedTeamSkills: TeamSkill[] = []
  const skillsDir = path.join(root, 'skills')
  if (isDirectory(skillsDir)) {
    try {
      loadedTeamSkills = readTeamSkills(root, skillProblems, manifest.governed ?? {}, effectivePolicy)
    } catch (skillErr) {
      const error = skillErr as NodeJS.ErrnoException
      const detail = `the skills directory could not be validated (${error.code ?? error.message})`
      errors.push(err('skill-unreadable', 'skills', detail))
      skillSourceProblems.push({ kind: 'skill-unreadable', file: skillsDir, detail })
    }
  } else if (fs.existsSync(skillsDir)) {
    errors.push(err('skill-unreadable', 'skills', 'skills is not a directory'))
    skillSourceProblems.push({ kind: 'skill-unreadable', file: skillsDir, detail: 'skills is not a directory' })
  }
  const skillTrust = diagnoseTeamSkills({
    root,
    manifest,
    effectivePolicy,
    sourceProblems: skillSourceProblems,
    loadedSkills: loadedTeamSkills,
    skillProblems,
    ...(inheritedNode ? { node: inheritedNode } : {}),
    signature: {
      status: effectivePolicy?.skills?.requireSignature === true
        ? (sigProblem || !sigResult.ok ? 'failed' : 'verified')
        : 'not-required',
      problem: sigProblem,
      signerKeyId: sigResult.ok ? sigResult.signerKeyId : null,
      signerFingerprint: sigResult.ok ? sigResult.signerFingerprint : null,
      keyIdStatus: sigResult.ok ? (sigResult.keyIdStatus ?? null) : null,
    },
  })
  const blocking = reportBlocking(skillTrust)
  for (const sourceProblem of skillTrust.source?.problems ?? []) {
    if (sourceProblem.code === 'revocation-stale') {
      errors.push(err(sourceProblem.code, sourceProblem.file ?? 'nebis-team.json', sourceProblem.detail))
    }
  }
  const warnings: TeamValidationProblem[] = [...blocking.warnings]
  const revocationEntries = inheritedNode ? (inheritedNode.revoked ?? []) : manifestRevocations(manifest)
  const revocationUpdated = revocationUpdatedAt(revocationEntries)
  if (revocationEntries.length > 0 && !revocationUpdated) {
    warnings.push({
      code: 'revocation-time-unknown',
      file: 'nebis-team.json',
      detail: 'revoked entries have no revokedAt/since timestamp; offline revocation last-updated time is unknown',
    })
  }
  for (const skill of skillTrust.skills) {
    for (const reason of skill.reasons ?? []) {
      if (reason.code === 'skill-revoked') continue
      if (SIGNATURE_CODES.has(reason.code)) continue
      if (reason.code === 'declaration-invalid') {
        warnings.push({ code: reason.code, file: reason.file, detail: reason.detail })
        continue
      }
      if (reason.code === 'external-lock-mismatch' && skill.admission !== 'denied') {
        warnings.push({ code: reason.code, file: reason.file, detail: reason.detail })
        continue
      }
      errors.push(err(reason.code, reason.file, reason.detail))
    }
  }
  const mandatoryPool = inheritedNode?.usable ? inheritedNode.skills : loadedTeamSkills
  const activeMandatory = mandatoryPool
    .filter((skill) => skill.mandatory === true && skill.status !== 'deprecated')
    .map((skill) => {
      const line = JSON.stringify({
        scope: 'team',
        kind: tierOf(skill.text ?? '') ?? 'skill',
        assetClass: 'policy',
        mandatory: true,
        id: skill.name,
        text: descriptionOf(skill.text ?? ''),
        file: `$NEBIS_TEAM_DIR/skills/${skill.name}/SKILL.md`,
      })
      return { bytes: Buffer.byteLength(line) + 1 }
    })
  if (activeMandatory.length > 0) {
    const budgetCheck = evaluateMandatoryBudget(activeMandatory)
    if (budgetCheck.exceeded.length > 0) {
      errors.push(
        err(
          'mandatory-budget-exceeded',
          'nebis-team.json',
          `mandatory team skills (${budgetCheck.count} items, ${budgetCheck.bytes} bytes, ~${budgetCheck.estimatedTokens} tokens) ` +
            `exceed default recall mandatory caps (${budgetCheck.exceeded.join(', ')})`,
        ),
      )
    }
  }

  let checkedSkills = 0
  if (isDirectory(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      checkedSkills += 1
    }
  }

  const payload: ValidateTeamPayload = {
    ok: errors.length === 0,
    dir: root,
    policyHash: currentPolicyHash,
    trustedPolicyHash: normalizedTrusted ?? rawTrusted,
    publishedAt: manifest.publishedAt ?? null,
    revocationUpdatedAt: revocationUpdated,
    checked: { pages: checkedPages, skills: checkedSkills },
    errors,
    warnings,
    skillTrust,
  }
  if (explain) {
    payload.policyExplanation = explainEffectivePolicy({ teamPolicy: effectivePolicy })
    payload.policyInheritance = buildPolicyInheritance(root, manifest)
  }
  return {
    ok: errors.length === 0,
    payload,
  }
}

const TEAM_FLAGS = new Set(['dir', 'json', 'locale', 'scope', 'trusted-policy-hash', 'changed', 'explain', 'help', 'version'])

export function cmdRemoteTeam(flags: CliFlags, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  for (const [key, value] of Object.entries(flags)) {
    if (!TEAM_FLAGS.has(key) && value !== undefined && value !== false) {
      die(`--${key} is not for remote team`, 2)
    }
  }
  const action = args[0]
  if (action === 'policy-hash') {
    if (args.length > 1) die('remote team policy-hash takes no positional arguments', 2)
    if (flags.changed !== undefined || flags['trusted-policy-hash'] !== undefined) {
      die('--changed and --trusted-policy-hash are only for remote team validate', 2)
    }
    if (flags.explain) die('--explain is only for remote team validate', 2)
    const dir = teamDirFromFlags(flags, cwd, env)
    if (!isDirectory(dir)) die(`team repository directory does not exist: ${dir}`, 1)
    const { manifest, problems } = readManifest(dir)
    if (manifest === null) {
      die(`invalid team manifest: ${problems.map((item) => oneLine(item.detail)).join('; ')}`, 1)
    }
    let effectivePolicy = manifest.policy
    if (Array.isArray(manifest.extends) && manifest.extends.length > 0) {
      const node = loadTeamNode(dir)
      if (!node.usable) {
        die(`invalid inherited team policy: ${node.problems.map((item) => oneLine(item.detail)).join('; ')}`, 1)
      }
      if (node.effectivePolicy) effectivePolicy = node.effectivePolicy
    }
    const policyHash = teamPolicyHash(effectivePolicy)
    out({ dir, policyHash }, flags.json, policyHash)
    return
  }
  if (action === 'validate') {
    if (args.length > 1) die('remote team validate takes no positional arguments', 2)
    const dir = teamDirFromFlags(flags, cwd, env)
    const trusted =
      flags['trusted-policy-hash'] !== undefined ? flags['trusted-policy-hash'] : env.NEBIS_TRUSTED_POLICY_HASH
    const changedRaw = flags.changed
    const changed =
      changedRaw === undefined
        ? null
        : (Array.isArray(changedRaw) ? changedRaw : [changedRaw])
            .flatMap((value) => String(value).split(','))
            .map((value) => value.trim())
            .filter(Boolean)
    const result = validateTeamRepo({ dir, trustedPolicyHash: trusted, changed, explain: Boolean(flags.explain) })
    const { payload } = result
    const lines = payload.ok
      ? [`team repository valid: ${payload.dir} (${payload.checked.pages} page(s), ${payload.checked.skills} skill(s)) policy=${payload.policyHash}`]
      : [
          `team repository invalid: ${payload.dir} (${payload.errors.length} error(s))`,
          ...payload.errors.map(
            (item) => `  ${oneLine(item.code)}  ${oneLine(item.file)}  ${oneLine(item.detail)}`,
          ),
        ]
    if ((payload.warnings ?? []).length > 0) {
      lines.push(
        `warnings: ${payload.warnings.length} (heuristic static findings; default warn unless team policy sets policy.skills.staticFindings: block)`,
        ...payload.warnings.map(
          (item) => `  ${oneLine(item.code)}  ${oneLine(item.file)}  ${oneLine(item.detail)}`,
        ),
      )
    }
    const explanation = payload.policyExplanation
    if (explanation) {
      const overrideFor = (field: string): string => {
        const entries = explanation.overrides.filter((entry) => entry.field === field && entry.value !== undefined)
        if (entries.length === 0) return '—'
        return entries
          .map((entry) => `${oneLine(String(entry.value), 64)} (${entry.source})`)
          .join(', ')
      }
      const fields: Array<'requireSignature' | 'requirePackageDigest' | 'requireDigest' | 'staticFindings' | 'dependencyLock' | 'capabilityDefault' | 'runtimeViolationAction' | 'skillVerification'> = [
        'requireSignature',
        'requirePackageDigest',
        'requireDigest',
        'staticFindings',
        'dependencyLock',
        'capabilityDefault',
        'runtimeViolationAction',
        'skillVerification',
      ]
      lines.push(
        '',
        'policy explanation:',
        `  preset: ${explanation.preset}`,
        `  baseline: ${explanation.baseline.description}`,
        `  ${'field'.padEnd(24)} ${'baseline'.padEnd(20)} ${'override'.padEnd(28)} effective`,
        ...fields.map((field) =>
          `  ${String(field).padEnd(24)} ${String(explanation.baseline[field]).padEnd(20)} ${overrideFor(String(field)).padEnd(28)} ${String(explanation.effective[field])}`,
        ),
        ...(explanation.revocationMaxAgeHours !== undefined
          ? [
              `  ${'revocationMaxAgeHours'.padEnd(24)} ${'—'.padEnd(20)} ${overrideFor('revocationMaxAgeHours').padEnd(28)} ${String(explanation.revocationMaxAgeHours)}`,
            ]
          : []),
      )
    }
    const inheritance = payload.policyInheritance
    if (inheritance) {
      const value = (input: unknown) => input === null || input === undefined
        ? 'null'
        : typeof input === 'string' ? input : JSON.stringify(input)
      lines.push(
        '',
        'policy inheritance (policyInheritance):',
        `  chain: ${inheritance.chain.map((layer) => `${layer.id}(${layer.role})`).join(' -> ') || '—'}`,
        '  tighteningConflicts:',
        ...(inheritance.tighteningConflicts.length === 0
          ? ['    none']
          : inheritance.tighteningConflicts.map((item) =>
              `    ${item.field}: parent=${value(item.parentValue)} child=${value(item.childValue)} effective=${value(item.effectiveValue)} (${item.reason})`)),
        `  exemptionIntersection: ${inheritance.exemptionIntersection.length === 0
          ? 'none'
          : inheritance.exemptionIntersection.map((item) => `${item.skill}/${item.code}[${item.sources.join(',')}]`).join(', ')}`,
        `  revocationPropagation: ${inheritance.revocationPropagation.length === 0
          ? 'none'
          : inheritance.revocationPropagation.map((item) => `${item.name}(${item.status}${item.versioned ? ',versioned' : ',name-level'} from ${item.source ?? 'unknown'})`).join(', ')}`,
      )
    }
    const text = lines.join('\n')
    out(payload, flags.json, text)
    if (!payload.ok) process.exitCode = 1
    return
  }
  die(`unknown remote team subcommand: ${oneLine(action ?? '(none)')} (use policy-hash or validate)`, 2)
}
