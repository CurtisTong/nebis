/**
 * Adapter discovery and doctor smoke subsystem (split from smoke.mjs).
 */
import fs from 'node:fs'
import path from 'node:path'

import { getAdapter } from '../src/adapters.mjs'
import { selectTargets, skillTargets } from '../src/export.mjs'
import { translateHook } from '../src/hook.mjs'
import { REPO, sandbox, work, run, check, rec, finish } from './smoke-harness.mjs'

// The original smoke suite initialized `work` before reaching this subsystem.
run(['init', '--json'], { cwd: work })

check('doctor reports adapters with tiers', () => {
  const report = JSON.parse(run(['doctor', '--json']).stdout)
  const rows = report.adapters
  if (rows.length !== 7) throw new Error(`expected 7 adapters, got ${rows.length}`)
  if (typeof report.budget?.descPct !== 'number') throw new Error('description budget missing')
  if (report.budget.contextTokens !== 200000) throw new Error(`contextTokens=${report.budget.contextTokens}`)
  // A budget that always measures zero is worse than none: it looks measured.
  if (!(report.budget.descChars >= 0)) throw new Error('descChars is not a number')
  if (typeof report.budget.memoryRatio !== 'number') throw new Error('memory budget missing')
  const tiers = new Set(rows.map((r) => r.tier))
  if (!tiers.has('T1')) throw new Error('expected at least one T1 adapter')
  const claude = rows.find((r) => r.id === 'claude-code')
  if (!['absent', 'present-but-unconfigured', 'configured'].includes(claude.status)) throw new Error('bad status')
})

check('doctor and status see user-scope records', () => {
  const userHome = path.join(sandbox, 'userhome')
  const norepo = path.join(sandbox, 'norepo')
  fs.mkdirSync(path.join(userHome, '.claude'), { recursive: true })
  fs.mkdirSync(norepo, { recursive: true })
  fs.writeFileSync(
    path.join(userHome, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'nebis record --tool claude-code' }] }] } }),
  )
  const env = { ...process.env, HOME: userHome }
  run(['init', '--scope', 'user'], { cwd: norepo, env })
  run(['record', '--tool', 'claude-code', '--source', 'plugin'], {
    cwd: norepo,
    env,
    input: rec([{ type: 'S1', name: 'tool_exit_nonzero', count: 1 }]),
  })

  const doc = JSON.parse(run(['doctor', '--json'], { cwd: norepo, env }).stdout)
  if (doc.queueByTool['claude-code'] !== 1) throw new Error(`doctor counted ${doc.queueByTool['claude-code']} user records`)
  const claude = doc.adapters.find((r) => r.id === 'claude-code')
  if (claude.recorded !== 1) throw new Error(`adapter recorded=${claude.recorded}`)
  if (claude.verdict !== 'live') throw new Error(`expected live, got ${claude.verdict}`)
  if (!claude.lastSeen) throw new Error('lastSeen missing')

  const st = JSON.parse(run(['status', '--json'], { cwd: norepo, env }).stdout)
  if (st.activeScope !== 'user') throw new Error(`activeScope=${st.activeScope}`)
  if (st.counter.n !== 1) throw new Error(`status counter=${st.counter.n}`)
  if (st.counters.user.n !== 1) throw new Error('user counter missing')

  // Both scopes have a queue file for the same UTC day. Project records must
  // be counted once, and the single user record added once.
  const projectQueue = path.join(work, '.nebis', 'queue')
  const projectLines = fs
    .readdirSync(projectQueue)
    .filter((f) => f.endsWith('.jsonl'))
    .reduce(
      (sum, f) => sum + fs.readFileSync(path.join(projectQueue, f), 'utf8').split('\n').filter((l) => l.trim()).length,
      0,
    )
  const both = JSON.parse(run(['doctor', '--json'], { cwd: work, env }).stdout)
  if (both.queueByTool['claude-code'] !== projectLines + 1) {
    throw new Error(`double counted: ${both.queueByTool['claude-code']} vs ${projectLines + 1}`)
  }
})

check('status shows three scopes in resolution order', () => {
  const out = JSON.parse(run(['status', '--json']).stdout)
  const names = out.scopes.map((s) => s.scope)
  if (names.join(',') !== 'project,user,builtin') throw new Error(`wrong order: ${names}`)
})

check('status resolves builtin defaults into config', () => {
  const status = JSON.parse(run(['status', '--json'], { cwd: work }).stdout)
  if (status.config.N_TASKS !== 5) throw new Error(`N_TASKS=${status.config.N_TASKS}`)
  if (status.config.MAX_SKILLS !== 15) throw new Error(`MAX_SKILLS=${status.config.MAX_SKILLS}`)
  if (!status.config.__sources.some((source) => source.scope === 'builtin')) {
    throw new Error('builtin defaults were not a config source')
  }
})

check('an installed adapter package is discovered from node_modules', () => {
  const nm = path.join(work, 'node_modules', '@nebis')
  fs.mkdirSync(nm, { recursive: true })
  fs.symlinkSync(path.join(REPO, 'packages', 'dsh'), path.join(nm, 'dsh'))
  const dshSkills = path.join(work, '.dsh', 'skills')
  fs.mkdirSync(dshSkills, { recursive: true })
  const rows = JSON.parse(run(['doctor', '--json']).stdout).adapters
  const dsh = rows.find((r) => r.id === 'deepseek-harness')
  if (!dsh) throw new Error('dsh adapter not listed')
  if (dsh.source !== 'external') throw new Error(`expected external, got ${dsh.source}`)
  if (!dsh.packageVersion) throw new Error('package version not reported')
  const projectDir = dsh.files.find((file) => file.path.endsWith(path.join('.dsh', 'skills')))
  if (!projectDir || projectDir.kind !== 'dir' || !projectDir.exists) {
    throw new Error('plugin directory was not inspected as a directory')
  }
  if (dsh.status !== 'configured') throw new Error(`dsh status=${dsh.status}`)
})

check('an adapter root declared by the host is discovered without a project node_modules', () => {
  const profile = path.join(sandbox, 'dsh-profile')
  const nm = path.join(profile, 'node_modules', '@nebis')
  fs.mkdirSync(nm, { recursive: true })
  fs.symlinkSync(path.join(REPO, 'packages', 'dsh'), path.join(nm, 'dsh'))
  const empty = path.join(sandbox, 'dshprofile-empty')
  fs.mkdirSync(empty, { recursive: true })
  // The host plugin declares its install root generically: the kernel itself
  // knows nothing about DSH's profile variable.
  const env = { ...process.env, NEBIS_ADAPTER_PATHS: path.join(profile, 'node_modules') }
  const dsh = JSON.parse(run(['adapters', '--json'], { cwd: empty, env }).stdout).find(
    (row) => row.id === 'deepseek-harness',
  )
  if (!dsh) throw new Error('the dsh adapter is not listed')
  if (dsh.source !== 'external') throw new Error(`source=${dsh.source}`)
  // `adapters --json` renames the row: `packageVersion` in doctor, `version` here.
  // Read the expected version from the package rather than writing it down: a
  // literal here turns every release into a test failure that says nothing about
  // behaviour, and the bump gets blamed on the suite instead of on the version.
  const dshPkgVersion = JSON.parse(
    fs.readFileSync(path.join(REPO, 'packages', 'dsh', 'package.json'), 'utf8'),
  ).version
  if (dsh.version !== dshPkgVersion) throw new Error(`version=${dsh.version}, package=${dshPkgVersion}`)
  // The row used to say `plugin-not-installed` while the running profile was
  // executing the plugin; availability and the pkg version have to agree.
  const text = run(['doctor'], { cwd: empty, env }).stdout
  const escaped = dshPkgVersion.replace(/\./g, '\\.')
  if (!new RegExp(`DeepSeek Harness\\s+verified-auxiliary\\s+T1\\s+external\\s+${escaped}`).test(text)) {
    throw new Error(`the profile install is not shown in the row:\n${text}`)
  }
  if (!/adapters: 6\/7 available/.test(text)) throw new Error(`availability did not count the profile install:\n${text}`)
})

check('a host-declared adapter root wins over one found by walking up from cwd', () => {
  // Running `nebis` inside its own checkout used to report the workspace link as
  // the installed adapter: `doctor` showed the version in the source tree with
  // four ticks while the host was executing a different one from its profile.
  // The row exists to answer "what is actually running", so the host-declared
  // copy has to win — `NEBIS_ADAPTERS` stays above it for a deliberate override.
  const plant = (root, version) => {
    const dir = path.join(root, 'node_modules', '@nebis', 'dsh')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'nebis-adapter.json'),
      JSON.stringify({ id: 'deepseek-harness', label: 'DeepSeek Harness', tier: 'T1', mechanism: 'plugin' }),
    )
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@nebis/dsh', version }))
    return dir
  }
  const profile = path.join(sandbox, 'precedence-profile')
  const project = path.join(sandbox, 'precedence-project')
  plant(profile, '7.7.7')
  plant(project, '9.9.9')
  const env = { ...process.env, NEBIS_ADAPTER_PATHS: path.join(profile, 'node_modules') }

  const rows = JSON.parse(run(['adapters', '--json'], { cwd: project, env }).stdout)
  const dsh = rows.find((row) => row.id === 'deepseek-harness')
  if (!dsh) throw new Error('the dsh adapter is not listed')
  if (dsh.version !== '7.7.7') {
    throw new Error(`reported ${dsh.version}; the profile copy (7.7.7) is the one running`)
  }

  // The override still wins, or a developer cannot point the kernel at a
  // checkout on purpose.
  // `NEBIS_ADAPTERS` names node_modules directories, not package roots.
  const overrideRoot = path.join(sandbox, 'precedence-override')
  plant(overrideRoot, '3.3.3')
  const overridden = JSON.parse(
    run(['adapters', '--json'], {
      cwd: project,
      env: { ...env, NEBIS_ADAPTERS: path.join(overrideRoot, 'node_modules') },
    }).stdout,
  ).find((row) => row.id === 'deepseek-harness')
  if (overridden.version !== '3.3.3') {
    throw new Error(`NEBIS_ADAPTERS did not win: ${overridden.version}`)
  }
})

check('DSH_PROFILE_DIR alone is not an adapter search path for the kernel', () => {
  // The profile root is DSH's business: the plugin translates it into the
  // generic NEBIS_ADAPTER_PATHS. A bare DSH_PROFILE_DIR must not make the
  // kernel discover an adapter, or the kernel is back to knowing a host.
  const profile = path.join(sandbox, 'dsh-only-profile')
  const pkg = path.join(profile, 'node_modules', '@nebis', 'dsh')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(
    path.join(pkg, 'nebis-adapter.json'),
    JSON.stringify({ id: 'deepseek-harness', label: 'DeepSeek Harness', tier: 'T1', mechanism: 'plugin' }),
  )
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@nebis/dsh', version: '8.8.8' }))
  const empty = path.join(sandbox, 'dsh-only-empty')
  fs.mkdirSync(empty, { recursive: true })
  const env = { ...process.env, DSH_PROFILE_DIR: profile }
  delete env.NEBIS_ADAPTER_PATHS
  const dsh = JSON.parse(run(['adapters', '--json'], { cwd: empty, env }).stdout).find(
    (row) => row.id === 'deepseek-harness',
  )
  if (!dsh) throw new Error('the dsh row is missing')
  if (dsh.source !== 'external-missing') {
    throw new Error(`DSH_PROFILE_DIR alone discovered an adapter: source=${dsh.source} version=${dsh.version}`)
  }
  if (dsh.version != null) throw new Error(`DSH_PROFILE_DIR alone reported a version: ${dsh.version}`)

  // The same profile through the generic variable does discover it — the
  // difference is the variable, not the directory layout.
  const declared = JSON.parse(
    run(['adapters', '--json'], {
      cwd: empty,
      env: { ...env, NEBIS_ADAPTER_PATHS: path.join(profile, 'node_modules') },
    }).stdout,
  ).find((row) => row.id === 'deepseek-harness')
  if (declared.source !== 'external' || declared.version !== '8.8.8') {
    throw new Error(`NEBIS_ADAPTER_PATHS did not discover the profile adapter: ${declared.source} ${declared.version}`)
  }
})

check('third-party adapter manifests are listed', () => {
  const dir = path.join(sandbox, 'thirdparty')
  const pkg = path.join(dir, 'node_modules', 'acme-nebis')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(
    path.join(pkg, 'nebis-adapter.json'),
    JSON.stringify({ id: 'acme', label: 'Acme', tier: 'T1', mechanism: 'plugin', projectFiles: [], homeFiles: [] }),
  )
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'acme-nebis', version: '9.9.9' }))
  const rows = JSON.parse(run(['adapters', '--json'], { cwd: dir }).stdout)
  const acme = rows.find((row) => row.id === 'acme')
  if (!acme) throw new Error('third-party adapter not listed')
  if (acme.source !== 'third-party') throw new Error(`source=${acme.source}`)
})

check('skill export targets come from the adapter metadata registry', () => {
  // The host list and each host's skill directory are declared on the adapter
  // entry, not duplicated in export.mjs.
  const targets = skillTargets({ cwd: work })
  const byId = Object.fromEntries(targets.map((target) => [target.id, target]))
  const expected = {
    'agents': ['.agents/skills', '.agents/skills'],
    'claude-code': ['.claude/skills', '.claude/skills'],
    'codex': ['.codex/skills', '.codex/skills'],
    'cursor': ['.cursor/skills', '.cursor/skills'],
    'zcode': ['.zcode/skills', '.zcode/skills'],
    'deepseek-harness': ['.dsh/skills', '.dsh/skills'],
    'opencode': ['.opencode/skill', '.config/opencode/skill'],
  }
  for (const [id, [project, user]] of Object.entries(expected)) {
    const target = byId[id]
    if (!target) throw new Error(`export target ${id} is missing`)
    const projectRoot = path.relative(work, target.project(work)).split(path.sep).join('/')
    const userRoot = path.relative(path.join(work, 'home'), target.user(path.join(work, 'home'))).split(path.sep).join('/')
    if (projectRoot !== project) throw new Error(`${id} project root=${projectRoot}, expected ${project}`)
    if (userRoot !== user) throw new Error(`${id} user root=${userRoot}, expected ${user}`)
  }
  if (targets.length !== Object.keys(expected).length) {
    throw new Error(`unexpected export targets: ${targets.map((target) => target.id).join(', ')}`)
  }
  // The universal location is always detected; a host target appears only when
  // its parent directory exists, the same rule the old hard-coded table used.
  const dir = path.join(sandbox, 'exporttargets')
  fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true })
  const detected = selectTargets({}, { cwd: dir, home: dir }).map((target) => target.id)
  if (detected.join(',') !== 'agents,opencode') throw new Error(`detected: ${detected.join(',')}`)
})

check('a third-party manifest can declare skill export targets', () => {
  const dir = path.join(sandbox, 'exportthird')
  const pkg = path.join(dir, 'node_modules', 'acme-nebis')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(
    path.join(pkg, 'nebis-adapter.json'),
    JSON.stringify({
      id: 'acme', label: 'Acme', tier: 'T1', mechanism: 'plugin', projectFiles: [], homeFiles: [],
      exportTargets: { project: ['.acme', 'skills'], user: ['.config', 'acme', 'skills'] },
    }),
  )
  const target = selectTargets({ tool: 'acme' }, { cwd: dir, home: dir })?.[0]
  if (!target) throw new Error('third-party export target not offered')
  if (path.relative(dir, target.project(dir)) !== path.join('.acme', 'skills')) {
    throw new Error(`project root=${target.project(dir)}`)
  }
  if (path.relative(dir, target.user(dir)) !== path.join('.config', 'acme', 'skills')) {
    throw new Error(`user root=${target.user(dir)}`)
  }
})

check('a third-party manifest cannot point export targets outside the project or home', () => {
  const dir = path.join(sandbox, 'exportescape')
  const pkg = path.join(dir, 'node_modules', 'evil-nebis')
  fs.mkdirSync(pkg, { recursive: true })
  for (const exportTargets of [
    { project: ['..', 'escape'], user: ['.config', 'evil'] },
    { project: ['/tmp', 'evil'], user: ['.config', 'evil'] },
    { project: ['.evil'], user: ['.config', 'evil', '..', '..'] },
  ]) {
    fs.writeFileSync(
      path.join(pkg, 'nebis-adapter.json'),
      JSON.stringify({ id: 'evil', label: 'Evil', tier: 'T1', mechanism: 'plugin', projectFiles: [], homeFiles: [], exportTargets }),
    )
    if (skillTargets({ cwd: dir }).some((target) => target.id === 'evil')) {
      throw new Error(`unsafe export target was offered: ${JSON.stringify(exportTargets)}`)
    }
  }
})

check('setup derives host policy from adapter metadata, not host-name branches', () => {
  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'setup.mjs'), 'utf8')
  for (const branch of ["tool === 'zcode'", "tool === 'codex'", "tool === 'claude-code'", 'zcodeRemovalText']) {
    if (source.includes(branch)) throw new Error(`setup.mjs still branches on the host: ${branch}`)
  }
})

check('hook translates by adapter descriptor, not by host-name branches', () => {
  const source = fs.readFileSync(path.join(REPO, 'packages', 'cli', 'src', 'hook.mjs'), 'utf8')
  for (const branch of ["tool === 'claude-code'", "tool === 'zcode'", "tool !== 'claude-code'"]) {
    if (source.includes(branch)) throw new Error(`hook.mjs still branches on the host: ${branch}`)
  }
  if (/\btool\s*(?:===|!==|==|!=)\s*['"](?:claude-code|zcode)['"]/.test(source)) {
    throw new Error('hook.mjs compares the tool against a host name')
  }
  if (!/getAdapter\(tool/.test(source) || !/\.translator\b/.test(source)) {
    throw new Error('hook.mjs does not select its translator from the adapter descriptor')
  }
  for (const [id, translator] of [['claude-code', 'claude'], ['zcode', 'zcode'], ['codex', 'generic'], ['cursor', 'generic']]) {
    const declared = getAdapter(id)?.translator
    if (declared !== translator) throw new Error(`${id} declares translator ${declared}, expected ${translator}`)
  }
})

check('a third-party descriptor chooses its translator; missing and unknown ones stay generic', () => {
  const dir = path.join(sandbox, 'hook-translator')
  const plant = (id, translator) => {
    const pkg = path.join(dir, 'node_modules', `${id}-nebis`)
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(
      path.join(pkg, 'nebis-adapter.json'),
      JSON.stringify({
        id, label: id, tier: 'T1', mechanism: 'config', projectFiles: [], homeFiles: [],
        ...(translator === undefined ? {} : { translator }),
      }),
    )
  }
  plant('acme-claude', 'claude')
  plant('acme-generic', 'generic')
  plant('acme-unknown', 'not-a-translator')
  plant('acme-undeclared', undefined)

  // A transcript only the Claude reader turns into `claude` usage/correction details.
  const transcript = path.join(dir, 'transcript.jsonl')
  fs.writeFileSync(transcript, [
    { type: 'assistant', requestId: 'req-hook-translator', timestamp: '2026-01-01T00:00:00.000Z',
      message: { id: 'msg-hook-translator', model: 'claude-test', content: 'done',
        usage: { input_tokens: 10, output_tokens: 2 } } },
    { type: 'user', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: '不对，重做一遍' } },
  ].map((entry) => JSON.stringify(entry)).join('\n'))
  const raw = { hook_event_name: 'SessionEnd', session_id: 's-hook-translator', transcript_path: transcript }

  const detailed = translateHook(raw, { tool: 'acme-claude', cwd: dir })
  if (!detailed?.claude?.usage?.length || !detailed?.claude?.corrections?.length) {
    throw new Error('a descriptor declaring translator "claude" did not use the Claude reader')
  }
  for (const tool of ['acme-generic', 'acme-unknown', 'acme-undeclared', 'not-an-adapter']) {
    const record = translateHook(raw, { tool, cwd: dir })
    if (record?.claude) throw new Error(`${tool} unexpectedly used the Claude reader`)
    if (record?.outcome !== 'success') throw new Error(`${tool} outcome=${record?.outcome}`)
    if (!record.signals?.some((signal) => signal.type === 'S2')) throw new Error(`${tool} lost the correction signal`)
  }

  // A descriptor reachable only through the kernel root must still choose its
  // translator: the CLI resolves adapters with {cwd, kernelRoot}.
  const kern = path.join(sandbox, 'hook-translator-kernel')
  const kpkg = path.join(kern, 'node_modules', 'acme-kernel-nebis')
  fs.mkdirSync(kpkg, { recursive: true })
  fs.writeFileSync(path.join(kpkg, 'nebis-adapter.json'), JSON.stringify({
    id: 'acme-kernel', label: 'acme-kernel', tier: 'T1', mechanism: 'config', projectFiles: [], homeFiles: [], translator: 'claude',
  }))
  const viaKernel = translateHook(raw, { tool: 'acme-kernel', cwd: dir, kernelRoot: kern })
  if (!viaKernel?.claude?.usage?.length) throw new Error('a descriptor reachable only through kernelRoot ignored its translator')
})

check('an uninstalled adapter is availability, not a problem', () => {
  const out = JSON.parse(run(['doctor', '--json']).stdout)
  const opencode = out.adapters.find((r) => r.id === 'opencode')
  if (!opencode) throw new Error('opencode adapter not listed')
  if (opencode.status !== 'plugin-not-installed') throw new Error(`unexpected status ${opencode.status}`)
  if (!out.defects.pluginNotInstalled.includes('opencode')) throw new Error('not surfaced as a defect')

  // Availability, said on its own line: a machine without opencode installed is
  // not a broken setup, and counting it made every fresh install read
  // `problems: 2` — an offset that hides the one item worth noticing.
  const text = run(['doctor']).stdout
  if (!/adapters: \d+\/\d+ available/.test(text)) throw new Error(`no availability line: ${text.split('\n')[2]}`)
  if (!/opencode not installed/.test(text)) throw new Error('the missing adapters are not named')
  const group = out.problems.groups.find((entry) => entry.key === 'pluginNotInstalled')
  if (group) throw new Error('a missing plugin is still counted as a problem')
  // And it is still in `defects`, so a script can list what could be installed.
  if (!Array.isArray(out.defects.pluginNotInstalled)) throw new Error('the defect list was dropped')
})

finish()
