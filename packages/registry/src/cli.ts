import fs from 'node:fs'
import path from 'node:path'

import { checkReview, feedback, notices, receipt, skillConsumers, verifyRelease } from './governance.js'
import { buildManifest, loadResolution, OWNER_PATTERN, planPublish, previousGovernance } from './plan.js'
import { applyPlan, revokeSkill, rollbackSkill } from './publish.js'
import { generateSigningKeyPair, signRelease, verifyReleaseSignature } from './sign.js'
import { RegistryError, readStore, storeRoot } from './store.js'

/**
 * `nebis-registry` — the reference implementation of the team knowledge
 * registry the kernel reserves a level for.
 *
 * It does the three things the kernel deliberately does not: collect across
 * machines, decide what is fit to publish, and write the directory a member's
 * `TEAM_DIR` points at. It never talks to the network and never calls a model,
 * so it can run in CI next to the stores.
 */

const HELP = `nebis-registry ${version()}: publish a team knowledge directory from nebis stores

Usage: nebis-registry <command> [options]

  plan                    show what would be published, and why the rest is not
  publish                 write the team directory (dry run unless --write)
  revoke                  revoke a published skill and remove its active body
  rollback                restore a skill from verified .history snapshot
  pr-summary              render a Markdown PR review summary for CI/Git PRs
  keygen                  generate an offline Ed25519 signing keypair (PEM)
  sign                    sign a verified team release manifest (nebis-team.sig)
  status                  show what the directory currently publishes
  verify                  check the release digest, bodies, governance notices (and --public-key sig)
  receipt                 print a verified JSON receipt for one consumer
  feedback                compare local receipts against the verified directory

Options:
  --from <paths>          comma-separated stores, or receipt files for feedback
  --review <file>         require an approved JSON decision for this plan digest
  --resolution <file>     explicit conflict decisions for plan/publish (schema: 1)
  --expect <digest>       pin verify, receipt or feedback to a trusted SHA-256
  --consumer <alias>      consumer alias for a receipt
  --out <dir>             the team directory to write
  --id <id>               stable id for this team source (kept from an existing manifest)
  --name <name>           human name (kept from an existing manifest)
  --version-string <v>    version label (default derived from the bodies)
  --min-stores <n>        how many stores must carry the same body (default 2)
  --allow <names>         publish these even from one store (comma-separated)
  --deny <names>          never publish these (comma-separated)
  --owner <skill=owner>   optional team-side owner metadata (repeatable)
  --skill <name>          target skill for revoke or rollback
  --to <ver|sha256>       target version or digest prefix for rollback
  --reason <text>         audit reason for revoke or rollback
  --key <path>            PEM private key file for sign
  --public-key <path>     PEM public key file for verify signature check
  --publisher <name>      optional publisher identity for sign provenance
  --approver <name>       optional approver identity for sign provenance
  --write                 actually write (default is a dry run)
  --json                  machine-readable output
  --help                  this text
  --version               print the version
`

interface Options {
  write: boolean
  json: boolean
  help: boolean
  version: boolean
  owners: string[]
  [key: string]: any
}

function version(): string {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  } catch {
    return '0.0.0'
  }
}

function die(message: unknown, code = 2): never {
  process.stderr.write(`nebis-registry: ${String(message).replace(/\s+/g, ' ').trim()}\n`)
  process.exit(code)
}

function parse(argv: string[]): { options: Options; positional: string[] } {
  const options: Options = { write: false, json: false, help: false, version: false, owners: [] }
  const positional: string[] = []
  const take = (index: number, flag: string): string => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) die(`${flag} needs a value`)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--write') options.write = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--version' || arg === '-v') options.version = true
    else if (arg === '--owner') {
      options.owners.push(take(i, arg))
      i += 1
    } else if (['--from', '--review', '--expect', '--consumer', '--resolution', '--skill', '--to', '--reason', '--key', '--public-key', '--publisher', '--approver'].includes(arg)) {
      const key = arg === '--public-key' ? 'publicKey' : arg.slice(2)
      if (options[key] !== undefined) die(`duplicate flag: ${arg}`)
      options[key] = take(i, arg)
      i += 1
    } else if (arg === '--out') {
      options.out = take(i, '--out')
      i += 1
    } else if (arg === '--id') {
      options.id = take(i, '--id')
      i += 1
    } else if (arg === '--name') {
      options.name = take(i, '--name')
      i += 1
    } else if (arg === '--version-string') {
      options.versionString = take(i, '--version-string')
      i += 1
    } else if (arg === '--min-stores') {
      options.minStores = Number(take(i, '--min-stores'))
      i += 1
    } else if (arg === '--allow') {
      options.allow = take(i, '--allow')
      i += 1
    } else if (arg === '--deny') {
      options.deny = take(i, '--deny')
      i += 1
    } else if (arg.startsWith('--')) die(`unknown flag: ${arg}`)
    else positional.push(arg)
  }
  return { options, positional }
}

const names = (value: unknown): string[] =>
  typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : []

function collect(options: Options, cwd: string) {
  const given = names(options.from)
  if (given.length === 0) die('--from is required: one or more store roots, comma-separated')
  const roots: string[] = []
  const problems: Array<{ value: string; detail: string }> = []
  for (const value of given) {
    const root = storeRoot(value, { cwd })
    if (root === null) {
      // A root that is not a store is a typo, not an input to skip: publishing on
      // partial evidence is exactly the "seen in two stores" claim being faked.
      problems.push({ value, detail: 'no skills/ or memory.jsonl — not a nebis store' })
      continue
    }
    roots.push(root)
  }
  if (problems.length > 0) {
    die(
      `not a nebis store: ${problems.map((item) => `${item.value} (${item.detail})`).join('; ')}`,
    )
  }
  // Canonicalise before de-duplicating: /tmp/x and /private/tmp/x are one
  // directory on macOS, and counting them as two satisfied the rule with one
  // store — the same mistake `promote` had to fix.
  const unique: string[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    let real: string
    try {
      real = fs.realpathSync(root)
    } catch {
      real = root
    }
    if (seen.has(real)) continue
    seen.add(real)
    unique.push(real)
  }
  return unique.map((root) => readStore(root))
}

function main(argv: string[] = process.argv.slice(2)) {
  const { options, positional } = parse(argv)
  if (options.help) {
    process.stdout.write(HELP)
    return
  }
  if (options.version) {
    process.stdout.write(`${version()}\n`)
    return
  }
  const command = positional[0] ?? 'plan'
  if (positional.length > 1) die(`unexpected argument: ${positional[1]}`)
  if (options.review !== undefined && !['plan', 'publish'].includes(command)) die('--review requires plan or publish')
  if (options.resolution !== undefined && !['plan', 'publish'].includes(command)) die('--resolution requires plan or publish')
  if (options.owners.length > 0 && !['plan', 'publish'].includes(command)) die('--owner requires plan or publish')
  if (options.expect !== undefined && !['verify', 'receipt', 'feedback'].includes(command)) die('--expect requires verify, receipt or feedback')
  if (options.consumer !== undefined && command !== 'receipt') die('--consumer requires receipt')
  try {
    execute(command, options)
  } catch (err: any) {
    if (!(err instanceof RegistryError)) throw err
    const code = Number.isInteger(err.code) ? err.code : 3
    if (!options.json) die(err.message, code)
    process.stdout.write(`${JSON.stringify({ command, ok: false, error: err.message, ...(err.code ? { code } : {}) })}\n`)
    process.exitCode = code
  }
}

function execute(command: string, options: Options) {
  const cwd = process.cwd()
  if (['verify', 'receipt', 'feedback'].includes(command)) {
    if (!options.out) die('--out is required')
    if (command === 'receipt' && !options.consumer) die('--consumer is required')
    const files = names(options.from)
    if (command === 'feedback' && !files.length) die('--from requires receipt files')
    const outDir = path.resolve(cwd, options.out)
    const release = verifyRelease(outDir, options.expect)
    let signatureResult = null
    if (command === 'verify' && options.publicKey) {
      const pubPem = fs.readFileSync(path.resolve(cwd, options.publicKey), 'utf8')
      signatureResult = verifyReleaseSignature(outDir, { publicKeys: [pubPem] })
    }
    if (command === 'receipt') {
      process.stdout.write(`${JSON.stringify(receipt(release, options.consumer), null, 2)}\n`)
      return
    }
    const { id, version, digest } = release
    const result: any = {
      command, ok: true, id, version, digest, notices: notices(release),
      ...(signatureResult ? { signature: { verified: true, keyId: signatureResult.keyId, provenance: signatureResult.provenance } } : {}),
      ...(command === 'feedback' ? feedback(release, files) : {}),
    }
    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }
    const messages = (rows: any[]) => rows.map((n: any) => `  ${n.name}: ${n.status}${n.reason ? ` — ${n.reason}` : ''}`)
    const lines: string[] = [`verified: ${id} ${version} ${digest}`, ...messages(result.notices)]
    if (command === 'feedback') {
      lines.push(`current: ${result.current}, outdated: ${result.outdated}`)
      for (const item of result.consumers) {
        lines.push(`${item.consumer}: ${item.current ? 'current' : 'outdated'} ${item.version} ${item.digest}`, ...messages(item.notices))
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`)
    return
  }

  if (command === 'plan' || command === 'publish') {
    const outDir = options.out ? path.resolve(cwd, options.out) : null
    if (outDir === null) die('--out is required: the team directory to write')
    const previous: any = previousGovernance(outDir)
    if (!(options.id ?? previous?.id)?.trim()) die('--id is required for a new team directory')
    if (!(options.name ?? previous?.name)?.trim()) die('--name is required for a new team directory')
    if (options.versionString !== undefined && !options.versionString.trim()) die('--version-string must not be empty')

    const stores = collect(options, cwd)
    const minStores =
      Number.isInteger(options.minStores) && options.minStores > 0
        ? options.minStores
        : 2
    const owners: Record<string, string> = {}
    for (const raw of options.owners) {
      const index = raw.indexOf('=')
      const skill = index > 0 ? raw.slice(0, index).trim() : ''
      const owner = index > 0 ? raw.slice(index + 1).trim() : ''
      if (!skill || !owner || !OWNER_PATTERN.test(owner)) die(`invalid --owner ${raw} (expected <skill>=<owner>)`)
      if (Object.hasOwn(owners, skill)) die(`duplicate --owner for ${skill}`)
      owners[skill] = owner
    }
    const resolution = options.resolution !== undefined
      ? loadResolution(options.resolution, { cwd })
      : null
    const plan: any = planPublish({
      stores,
      previous,
      allow: names(options.allow),
      deny: names(options.deny),
      minStores,
      resolution,
      outDir,
    })
    if (plan.resolution && resolution) plan.resolution.file = resolution.file
    const storeSkillNames = new Set(plan.promotions.filter((item: any) => item.kind === 'skill').map((item: any) => item.id))
    for (const skill of Object.keys(owners)) {
      if (!storeSkillNames.has(skill)) die(`--owner references a skill not found in the given stores: ${skill}`)
    }

    // The version is derived from what is published unless the operator names
    // one: the same set of bodies then keeps the same version, which is what
    // makes a republish a no-op instead of a diff.
    // `defer` keeps the old published version, so its body still belongs in the
    // derived version label: a defer must not churn the manifest version.
    const digest = [
      ...plan.publish.map((item: any) => `${item.name}@${item.hash}`),
      ...(plan.deferred ?? []).flatMap((item: any) => {
        const sha = previous?.skills?.[item.name]?.sha256
        return typeof sha === 'string' ? [`${item.name}@${sha.slice(0, 12)}`] : []
      }),
    ].join(',')
    const derived = digest === '' ? 'empty' : simpleHash(digest)
    const identity: any = {
      plan,
      previous,
      id: options.id ?? previous.id,
      name: options.name ?? previous.name,
      version: options.versionString ?? derived,
      description: previous?.description ?? null,
      owners: Object.keys(owners).length > 0 ? owners : null,
    }

    // `publishedAt` is stamped only when the content actually changes, so a
    // scheduled republish of the same stores writes nothing. The candidate is
    // built with the previous timestamp first; if that already differs, the
    // change is real and gets now.
    const withPreviousStamp: any = buildManifest({
      ...identity,
      publishedAt: previous?.publishedAt ?? null,
    })
    // 冲突或读错误让整次发布停下：出问题的技能不在 plan.publish 里，若继续
    // 应用，清理步骤会删掉已上线的那个技能，退出码 5 也救不回缺页。审批模式
    // 同样不能把未冲突的部分当成已审版本。
    const resolutionBlocked = Boolean(plan.resolution &&
      (plan.resolution.errors.length > 0 || plan.resolution.unresolved.length > 0))
    const blocked = plan.conflicts.length > 0 || plan.problems.length > 0 || resolutionBlocked
    const review: any = options.review !== undefined && !blocked
      ? checkReview(options.review, withPreviousStamp.digest)
      : undefined
    const write = command === 'publish' && options.write && !blocked
    const dry: any = applyPlan(plan, withPreviousStamp, { outDir, write: false })
    const manifest: any = dry.changed.length === 0
      ? withPreviousStamp
      : { ...withPreviousStamp, publishedAt: new Date().toISOString() }
    const applied: any = applyPlan(plan, manifest, { outDir, write })
    report({ command, options, plan, manifest, applied, outDir, review })
    if (plan.conflicts.length > 0 || resolutionBlocked || (command === 'publish' && plan.problems.length > 0)) process.exitCode = 5
    return
  }

  if (command === 'revoke') {
    const outDir = options.out ? path.resolve(cwd, options.out) : null
    if (outDir === null) die('--out is required')
    const res = revokeSkill({ outDir, skill: options.skill, reason: options.reason, write: options.write })
    if (options.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    else process.stdout.write(`${res.written ? 'revoked' : 'would revoke'} ${res.skill} (${res.reason}) digest=${res.digest}\n`)
    return
  }

  if (command === 'rollback') {
    const outDir = options.out ? path.resolve(cwd, options.out) : null
    if (outDir === null) die('--out is required')
    const res = rollbackSkill({ outDir, skill: options.skill, to: options.to ?? null, reason: options.reason, write: options.write })
    if (options.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    else process.stdout.write(`${res.written ? 'rolled back' : 'would roll back'} ${res.skill}: ${res.fromVersion ?? '?'} -> ${res.restoredVersion} (as ${res.newVersion}) digest=${res.digest}\n`)
    return
  }

  if (command === 'keygen') {
    const kp = generateSigningKeyPair()
    if (options.json) {
      process.stdout.write(`${JSON.stringify(kp, null, 2)}\n`)
    } else {
      process.stdout.write(`keyId: ${kp.keyId}\n${kp.publicKeyPem}\n${kp.privateKeyPem}\n`)
    }
    return
  }

  if (command === 'sign') {
    const outDir = options.out ? path.resolve(cwd, options.out) : null
    if (outDir === null) die('--out is required')
    if (!options.key) die('--key <private-key-pem> is required')
    const privateKeyPem = fs.readFileSync(path.resolve(cwd, options.key), 'utf8')
    const res = signRelease(outDir, {
      privateKeyPem,
      publisher: options.publisher ?? null,
      approver: options.approver ?? null,
      write: options.write,
    })
    if (options.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    else process.stdout.write(`${res.written ? 'signed' : 'would sign'} ${res.file} keyId=${res.envelope.keyId} digest=${res.envelope.digest}\n`)
    return
  }

  if (command === 'pr-summary') {
    const outDir = options.out ? path.resolve(cwd, options.out) : null
    if (outDir === null) die('--out is required')
    const verified = verifyRelease(outDir, options.expect)
    const manifest: any = previousGovernance(outDir)
    const entries = Object.entries(manifest?.skills ?? {}) as Array<[string, any]>
    entries.sort(([a], [b]) => a.localeCompare(b))
    const policies = entries.filter(([, s]) => s?.mandatory === true || s?.kind === 'policy')
    const revoked = entries.filter(([, s]) => s?.status === 'revoked')
    const lines: string[] = [
      `## Nebis Team Knowledge Release — \`${manifest?.name ?? manifest?.id ?? 'team'}\``,
      '',
      `- **Release Version**: \`${manifest?.version ?? 'unknown'}\``,
      `- **Release Digest**: \`${verified.digest}\``,
      ...(Array.isArray(manifest?.extends) && manifest.extends.length > 0 ? [`- **Inherits**: ${manifest.extends.map((e: any) => `\`${e}\``).join(', ')}`] : []),
      `- **Published Skills**: ${entries.filter(([, s]) => s?.status === 'published').length} (Mandatory Policies: ${policies.length}, Revoked: ${revoked.length})`,
      '',
      '| Skill | Class | Status | Version | Owner | Digest |',
      '| --- | --- | --- | --- | --- | --- |',
      ...entries.map(([name, s]) => {
        const cls = s?.mandatory === true || s?.kind === 'policy' ? 'policy (mandatory)' : (s?.kind ?? 'knowledge')
        const sha = typeof s?.sha256 === 'string' ? `\`${s.sha256.slice(0, 12)}\`` : '—'
        return `| \`${name}\` | ${cls} | ${s?.status ?? 'published'} | ${s?.version ?? '—'} | ${s?.owner ?? '—'} | ${sha} |`
      }),
      '',
      '### Reviewer Checklist',
      '- [ ] Verified `nebis remote team validate --changed --trusted-policy-hash` passed',
      '- [ ] Verified `@nebis/registry verify` digest matches PR release digest',
      '- [ ] Reviewed any `policy (mandatory)` or `revoked` governance changes',
    ]
    const markdown = `${lines.join('\n')}\n`
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ id: manifest?.id, version: manifest?.version, digest: verified.digest, markdown }, null, 2)}\n`)
    } else {
      process.stdout.write(markdown)
    }
    return
  }

  if (command === 'status') {
    const outDir = options.out ? path.resolve(cwd, options.out) : null
    if (outDir === null) die('--out is required')
    const previous: any = previousGovernance(outDir)
    if (previous === null) die(`no ${'nebis-team.json'} in ${outDir}`)
    const receiptFiles = names(options.from)
    let consumers: any = null
    if (receiptFiles.length > 0) {
      consumers = skillConsumers(verifyRelease(outDir), receiptFiles)
    }
    const skills = Object.fromEntries(Object.entries(previous.skills ?? {}).map(([name, state]: [string, any]) => {
      if (consumers) return [name, { ...state, consumers: consumers[name] ?? { total: 0, upToDate: 0, outdated: [] } }]
      // SPEC-13 §3.2: consumers come only from receipts. A hand-written
      // manifest field must not leak into `status --json` without `--from`.
      const clean = { ...(state ?? {}) }
      delete clean.consumers
      return [name, clean]
    }))
    const enriched = { ...previous, skills }
    const skillsDir = path.join(outDir, 'skills')
    const present = fs.existsSync(skillsDir)
      ? fs.readdirSync(skillsDir, { withFileTypes: true }).filter((entry: any) => entry.isDirectory()).map((entry: any) => entry.name).sort()
      : []
    const text: string = [
      `team: ${previous.name ?? '(unnamed)'}${previous.version ? ` ${previous.version}` : ''}`,
      `id: ${previous.id ?? '(none)'}`,
      `skills on disk: ${present.length ? present.join(', ') : '(none)'}`,
      ...Object.entries(skills)
        .filter(([, state]: [string, any]) => state?.status && state.status !== 'published')
        .map(([skill, state]: [string, any]) => `  ${skill}: ${state.status}${state.reason ? ` — ${state.reason}` : ''}`),
      ...Object.entries(skills)
        .filter(([, state]: [string, any]) => state?.owner || state?.consumers)
        .map(([skill, state]: [string, any]) => `  ${skill}: owner=${state.owner ?? '—'}${state.consumers ? ` consumers=${state.consumers.total} upToDate=${state.consumers.upToDate} outdated=${state.consumers.outdated.join(',') || '—'}` : ''}`),
    ].join('\n')
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ ...enriched, present, outDir }, null, 2)}\n`,
      )
    } else {
      process.stdout.write(`${text}\n`)
    }
    return
  }

  die(`unknown command: ${command} (see --help)`)
}

function simpleHash(text: string): string {
  // Not a security hash: a short, stable label for "this exact set of bodies".
  let hash = 0
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0
  }
  return hash.toString(36).padStart(7, '0').slice(0, 7)
}

function report({ command, options, plan, manifest, applied, outDir, review }: {
  command: string
  options: Options
  plan: any
  manifest: any
  applied: any
  outDir: string
  review: any
}) {
  let verb = 'plan'
  if (command === 'publish') {
    verb = applied.write ? 'publish (files written)' : 'publish plan (dry run — add --write to apply)'
    if (options.write && !applied.write) verb = 'publish blocked by conflicts or unreadable items'
  }
  const lines: string[] = [
    `${verb}`,
    `digest: ${manifest.digest}`,
    ...(review ? [`approved by: ${review.reviewer}`] : []),
    `out: ${outDir}`,
    `stores: ${plan.stores.length}`,
    '',
    `publish (${plan.publish.length}):`,
    ...(plan.publish.length === 0
      ? ['  (none)']
      : plan.publish.map(
          (item: any) => `  ${item.name.padEnd(24)} ${item.hash}  from ${item.evidence} store(s)`,
        )),
    ...(plan.skipped.length > 0
      ? ['', `skipped (${plan.skipped.length}):`, ...plan.skipped.map((item: any) => `  ${item.name.padEnd(24)} ${item.reason}`)]
      : []),
    ...(plan.conflicts.length > 0
      ? [
          '',
          `conflicts (${plan.conflicts.length}) — the stores disagree; a human has to pick:`,
          ...plan.conflicts.flatMap((item: any) => [
            `  ${item.name}`,
            ...item.groups.flatMap((group: any) => [
              `    ${group.hash}  ${group.digest ?? ''}  ${group.stores.join(', ')}`,
              ...(group.copies ?? []).map((copy: any) => `      ${copy.alias ?? ''}  ${copy.store}  ${copy.digest}`),
            ]),
            ...(item.diffs ?? []).map((diff: any) => `    diff ${diff.from.store} -> ${diff.to.store}: +${diff.added} -${diff.removed}${diff.truncated ? ' (truncated)' : ''}`),
          ]),
        ]
      : []),
    ...(plan.resolution
      ? [
          '',
          `resolution: ${plan.resolution.decisions} decision(s), ${plan.resolution.applied.length} applied, ${plan.resolution.unresolved.length} unresolved`,
          ...plan.resolution.applied.map((item: any) => `  ${item.action.padEnd(9)} ${item.name}${item.winnerStore ? `  ${item.winnerStore}` : ''}  ${item.reason ?? ''}`),
          ...plan.resolution.errors.map((item: any) => `  BLOCKED   ${item.name}  ${item.code}`),
        ]
      : []),
    ...(plan.promotions?.length > 0
      ? [
          '',
          `promotions (${plan.promotions.length}):`,
          ...plan.promotions.map((item: any) => `  ${item.kind.padEnd(6)} ${item.id.padEnd(28)} ${item.readiness.padEnd(12)} ${item.verificationTier} ${item.decayStatus}${item.blockers.length ? `  blockers=${item.blockers.join(',')}` : ''}`),
        ]
      : []),
    ...(plan.claims.length > 0
      ? [
          '',
          `promotion candidates (${plan.claims.length}) — claims in 2+ stores, not published here:`,
          ...plan.claims.slice(0, 10).map((item: any) => `  ${item.claim.slice(0, 68)}  (${item.stores.length})`),
        ]
      : []),
    ...(plan.problems.length > 0
      ? [
          '',
          `WARNING — ${plan.problems.length} unreadable or unusable item(s):`,
          ...plan.problems.map((item: any) => `  ${item.root}  ${item.name}: ${item.detail}`),
        ]
      : []),
    '',
    `changes: ${applied.changed.length === 0 ? 'none' : `${applied.changed.length} file(s)`}`,
    ...applied.changed.map((item: any) => `  ${item.action.padEnd(9)} ${item.kind}  ${item.name}`),
  ]
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          command,
          dryRun: !applied.write,
          review,
          out: outDir,
          publish: plan.publish,
          skipped: plan.skipped,
          conflicts: plan.conflicts,
          claims: plan.claims,
          promotions: plan.promotions,
          resolution: plan.resolution ?? null,
          problems: plan.problems,
          stores: plan.stores,
          manifest,
          changes: applied.changed.map((item: any) => ({ action: item.action, kind: item.kind, name: item.name, file: item.file })),
        },
        null,
        2,
      )}\n`,
    )
    return
  }
  process.stdout.write(`${lines.join('\n')}\n`)
}

export { main, planPublish, readStore, storeRoot, RegistryError }
