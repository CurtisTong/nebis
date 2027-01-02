import { BATCH_ID } from './store.js'
import type { CliFlags } from './types.js'

/** Validate flags against the command that owns them. */
export function commandFlagError(command: string, flags: CliFlags, args: string[]): string | undefined {
  const owners: Record<string, string | string[]> = {
    delivery: 'usage', check: 'reflect-submit',
    title: 'add', before: 'add', after: 'add', when: 'add', 'not-when': 'add', tags: 'add', aliases: 'add', ttl: 'add',
    runs: 'replay', 'allow-unsafe-local': 'replay', emit: 'schedule', job: 'schedule', restore: 'versions', projects: 'promote', mode: 'demo',
    'any-scope': 'usage', 'no-probe': 'provider', verify: 'publish', 'trusted-policy-hash': 'team', changed: 'team',
    compact: 'reflect', done: 'reflect', cancel: 'reflect', 'expect-batch': 'reflect', 'expect-attempt': 'reflect',
    'task-type': 'recall', path: 'recall', 'auto-recall': 'adapters', command: 'adapters',
    html: 'ui', preview: 'recall', host: 'mcp', pack: 'export',
    'recover-tx': 'doctor',
    'repair-ledger': 'doctor',
    abandon: 'doctor',
    strict: 'doctor',
    in: 'ledger',
    checkpoint: 'ledger',
    'private-key': ['ledger', 'report'],
    'public-key': 'ledger',
    'key-id': ['ledger', 'report'],
    exact: 'restore',
    skills: 'doctor',
    'skill-admissions': 'report',
    'policy-target': 'export',
    'apply-host-policy': 'export',
    explain: 'team',
    provenance: 'report',
    sbom: 'report',
  }
  // Boolean parser options default to false, so "set" is `=== true` for them;
  // string options are unset only when undefined.
  const active = (flag: string): boolean =>
    typeof flags[flag] === 'boolean' ? flags[flag] : flags[flag] !== undefined
  for (const [flag, owner] of Object.entries(owners)) {
    const allowed = Array.isArray(owner) ? owner : [owner]
    if (active(flag) && !allowed.includes(command)) {
      return `--${flag} is only for ${allowed.join(' or ')}`
    }
  }
  if (active('dir') && command !== 'skills' && command !== 'team') return '--dir is only for skills or remote team'
  // Flags several commands share. A flag nobody consumes on this command used
  // to be accepted silently (`status --runs 5`, `gc --days 7`), so a typo or a
  // wrong command looked like it had taken effect.
  const shared = {
    preset: ['init', 'setup'],
    show: ['versions', 'gaps'],
    session: ['usage', 'recall'],
    limit: ['gaps', 'pull', 'recall'],
    list: ['mcp', 'pull', 'recall'],
    examples: ['ui', 'replay', 'mcp'],
    kind: ['add', 'import', 'trace'],
    days: ['ui', 'explain', 'gaps', 'health', 'improve', 'knowledge', 'patterns', 'recurrence', 'report', 'skills', 'stale'],
    file: ['add', 'import', 'proposal', 'propose', 'improve', 'patterns', 'skill-audit', 'stale', 'ui', 'knowledge', 'ledger', 'skills'],
    tool: ['add', 'adapters', 'export', 'hook', 'record', 'usage', 'gaps', 'import', 'recall', 'setup'],
    source: ['hook', 'record', 'usage', 'import'],
    write: ['ui', 'adapters', 'export', 'setup', 'gc', 'backup', 'restore', 'promote', 'corrections', 'knowledge', 'import', 'mcp', 'publish', 'recall', 'report', 'doctor', 'skills'],
    force: ['proposal', 'publish', 'promote', 'knowledge'],
    all: ['export', 'proposal', 'publish'],
    rollback: ['audit', 'schedule', 'knowledge'],
    uninstall: ['adapters', 'export', 'setup'],
    apply: ['adapters', 'knowledge'],
  }
  for (const [flag, allowed] of Object.entries(shared)) {
    if (!active(flag) || allowed.includes(command)) continue
    if (flag === 'preset') return '--preset is only for init or setup'
    return `--${flag} is not for ${command} (only for ${allowed.join(', ')})`
  }
  if (flags.host !== undefined && command !== 'mcp') return '--host is only for mcp'
  if (flags.pack !== undefined && command !== 'export') return '--pack is only for export'
  if (flags.out !== undefined && !(command === 'export' && flags.pack !== undefined) && command !== 'ledger' && command !== 'skills') {
    return '--out requires export --pack'
  }
  if (flags.skill !== undefined && command !== 'improve' && command !== 'add' && !(command === 'export' && flags.pack !== undefined)) {
    return '--skill is only for improve, add or export --pack'
  }
  if (flags.draft !== undefined && command !== 'improve' && command !== 'import' && command !== 'add') {
    return '--draft is only for improve, import or add'
  }
  if (flags['no-export'] && command !== 'add' && command !== 'proposal') {
    return '--no-export is only for add or proposal accept'
  }
  if (flags['review-token'] !== undefined &&
      !(command === 'proposal' && args[0] === 'accept' && args.length === 2 && !flags.all) &&
      !(command === 'knowledge' && args[0] === 'govern')) {
    return '--review-token requires proposal accept <id> or knowledge govern'
  }
  if (flags['valid-until'] !== undefined && command !== 'add' && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--valid-until is only for add or knowledge govern'
  }
  if (flags.reason !== undefined && command !== 'proposal' && command !== 'skills' && !(command === 'audit' && flags.rollback) && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--reason is only for proposal, audit --rollback or knowledge govern, or skills quarantine/unquarantine/rollback'
  }
  if (flags.action !== undefined && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--action is only for knowledge govern'
  }
  if (flags.id !== undefined && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--id is only for knowledge govern'
  }
  if (flags.text !== undefined && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--text is only for knowledge govern'
  }
  if (flags['reason-codes'] !== undefined && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--reason-codes is only for knowledge govern'
  }
  if (flags.context !== undefined && !(command === 'knowledge' && args[0] === 'govern')) {
    return '--context is only for knowledge govern'
  }
  if (flags.html && command !== 'ui') return '--html is only for ui'
  if (flags['task-type'] !== undefined && (command !== 'recall' || !flags.preview)) return '--task-type requires recall --preview'
  if (flags.preview && command !== 'recall') return '--preview is only for recall'
  if (flags['auto-recall'] && command !== 'adapters') return '--auto-recall is for adapters --apply'
  if (flags.compact && (command !== 'reflect' || flags.done || flags.cancel)) {
    return '--compact is only for opening or reading a reflection batch'
  }
  if (flags['expect-batch'] !== undefined && (!flags.compact || !BATCH_ID.test(flags['expect-batch']))) {
    return '--expect-batch requires reflect --compact and a batch id'
  }
  if (flags['expect-attempt'] !== undefined && (!flags['expect-batch'] || !/^\d+$/.test(flags['expect-attempt']))) {
    return '--expect-attempt requires --expect-batch and a nonnegative integer'
  }
  if (command === 'report' && !flags.provenance) {
    if (active('private-key')) return '--private-key requires report --provenance'
    if (active('key-id')) return '--key-id requires report --provenance'
  }
  if (flags.provenance && !flags['skill-admissions']) {
    return '--provenance requires report --skill-admissions'
  }
  if (flags.sbom && !flags['skill-admissions']) {
    return '--sbom requires report --skill-admissions'
  }
}
