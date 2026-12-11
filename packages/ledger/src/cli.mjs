import fs from 'node:fs'
import path from 'node:path'

import { assertCoverage, COMPUTED } from './rules.mjs'
import { loadSchema } from './schema.mjs'
import { Refusal, buildLedger, readReports, collectReportFiles, LEDGER_FORMAT, LEDGER_FORMAT_VERSION } from './ledger.mjs'
import { renderGroups, renderTeam } from './render.mjs'
import { renderLedgerHtml } from './render-html.mjs'

/**
 * `nebis-ledger` — the collector the analytics format reserves a level for.
 *
 * It is the one program in the suite that reads several machines at once, and it
 * does that by reading files: no socket, no model call, so a CI job can run it
 * beside the stores and the result can be attached to a 路演 as evidence.
 */

const HELP = `nebis-ledger ${version()}: merge nebis analytics reports into one team account

Usage: nebis-ledger <command> [options]

  merge                   merge the reports into a ledger (stdout, or --out)
  render --out <file>     write the same ledger as one self-contained HTML page
                          (--from the reports, or --in an existing ledger JSON)
  check                   validate reports without merging; exit 1 if any is refused
  evidence                print only the 上报 evidence block
  rules                   show the merge rules the loaded schema requires

Options:
  --from <paths>          reports or directories of reports (comma-separated, repeatable)
  --out <file>            write the ledger JSON (merge) or the HTML page (render) here
  --json                  machine-readable output
  --days <n>              require one window; refuses a mix
  --scope <name>          require one scope (project|user); refuses a mix
  --clock <iso>           the clock used to recompute decay buckets (default: now)
  --map <file>            JSON object mapping project.id → team project key
  --in <file>             with render: an existing ledger JSON to render instead of merging
  --strict                treat a refusal as a failure even when merging (exit 1)
  --help                  this text
  --version               print the version

Why --days and --scope exist: a 30-day report and a 180-day report are not the
same measurement, and a user-scope report spans repositories while a project
report does not. Merging them reports a bigger number and a lie. The fix is to
re-run the kernel with one window and merge those.
`

function version() {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  } catch {
    return '0.0.0'
  }
}

function die(message, code = 2) {
  process.stderr.write(`nebis-ledger: ${String(message).replace(/\s+/g, ' ').trim()}\n`)
  process.exit(code)
}

function parseArgs(argv) {
  const flags = { from: [] }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const key = arg.slice(2)
    switch (key) {
      case 'json':
      case 'strict':
      case 'help':
      case 'version':
        flags[key] = true
        break
      case 'from':
        flags.from.push(...String(argv[++index] ?? '').split(',').filter((part) => part !== ''))
        break
      case 'out':
        flags.out = argv[++index]
        break
      case 'days':
        flags.days = Number(argv[++index])
        break
      case 'scope':
        flags.scope = argv[++index]
        break
      case 'clock':
        flags.clock = argv[++index]
        break
      case 'map':
        flags.map = argv[++index]
        break
      case 'in':
        flags.in = argv[++index]
        break
      default:
        die(`unknown option --${key} (try --help)`, 2)
    }
  }
  return { command: positional[0] ?? null, flags }
}

function readMap(file) {
  if (!file) return new Map()
  const resolved = path.resolve(process.cwd(), file)
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'))
  } catch (err) {
    die(`cannot read --map ${file} (${err.code ?? err.message})`, 2)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    die('--map must be a JSON object of project.id → team project key', 2)
  }
  return new Map(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
}

function clockOf(flags) {
  if (flags.clock === undefined) return new Date()
  const when = new Date(flags.clock)
  if (Number.isNaN(when.getTime())) die(`--clock must be an ISO timestamp, got ${JSON.stringify(flags.clock)}`, 2)
  return when
}

function requireFrom(flags) {
  if (flags.from.length === 0) die('no reports: pass --from <report.json|dir> (see --help)', 2)
}

function build(flags) {
  requireFrom(flags)
  let result
  try {
    result = buildLedger({
      inputs: flags.from,
      projectMap: readMap(flags.map),
      clock: clockOf(flags),
      days: flags.days,
      scope: flags.scope,
      // Never read the file we are about to write: the common invocation writes
      // the ledger into the directory it collects from.
      exclude: flags.out === undefined ? [] : [flags.out],
    })
  } catch (err) {
    if (err instanceof Refusal) die(`${err.file}: ${err.message}`, 2)
    throw err
  }
  return result
}

function cmdMerge(flags) {
  const { error, ledger, refusals } = build(flags)
  if (error !== null) {
    for (const refusal of refusals) process.stderr.write(`nebis-ledger: refused ${refusal.file}: ${refusal.reason}\n`)
    die(error, 2)
  }
  const text = JSON.stringify(ledger, null, 2) + '\n'
  if (flags.out === undefined && flags.json && ledger.refusals.length > 0) {
    process.stderr.write(`nebis-ledger: ${ledger.refusals.length} report(s) refused; this account is a lower bound\n`)
  }
  if (flags.out !== undefined) {
    const target = path.resolve(process.cwd(), flags.out)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, text)
    process.stderr.write(`nebis-ledger: wrote ${target} (${ledger.sources.length} report(s), ${ledger.refusals.length} refused)\n`)
  } else if (flags.json) {
    process.stdout.write(text)
  } else {
    if (ledger.refusals.length > 0) {
      // A report that was dropped makes every number smaller. Saying so on
      // stderr keeps the human view honest without polluting the JSON.
      process.stderr.write(
        `nebis-ledger: ${ledger.refusals.length} report(s) refused; this account is a lower bound (use --json for reasons)\n`,
      )
    }
    process.stdout.write(renderTeam(ledger) + '\n')
    if (flags.strict || process.env.NEBIS_LEDGER_GROUPS === '1') {
      process.stdout.write('\n' + renderGroups(ledger) + '\n')
    }
  }
  if (flags.strict && ledger.refusals.length > 0) {
    process.stderr.write(`nebis-ledger: --strict and ${ledger.refusals.length} report(s) were refused\n`)
    process.exit(1)
  }
}

/**
 * The ledger as a page a person can carry: `render --html`.
 *
 * The document is the one `merge` builds — or one that was archived earlier and
 * is passed with `--in` — so the page cannot disagree with the JSON. Two inputs
 * because the two audiences are different: a CI job merges and renders in one
 * step, while the person who presents the page may only have the ledger file.
 */
function cmdRender(flags) {
  if (flags.out === undefined) die('render needs --out <file.html>: a page printed to stdout is not a takeaway', 2)
  let ledger
  if (flags.in !== undefined) {
    const source = path.resolve(process.cwd(), flags.in)
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(source, 'utf8'))
    } catch (err) {
      die(`cannot read --in ${flags.in} (${err.code ?? err.message})`, 2)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.format !== LEDGER_FORMAT) {
      die(`--in ${flags.in} is not a ${LEDGER_FORMAT} document`, 2)
    }
    ledger = parsed
  } else {
    const built = build(flags)
    if (built.error !== null) {
      for (const refusal of built.refusals) process.stderr.write(`nebis-ledger: refused ${refusal.file}: ${refusal.reason}\n`)
      die(built.error, 2)
    }
    ledger = built.ledger
  }
  const html = renderLedgerHtml(ledger)
  const target = path.resolve(process.cwd(), flags.out)
  // `--in` and `--out` naming one file would replace the ledger with the page
  // that describes it: the document is read first, so the read succeeds and the
  // write destroys it. `merge` excludes its `--out` from the inputs for the same
  // reason; here the file is the input itself.
  if (flags.in !== undefined && path.resolve(process.cwd(), flags.in) === target) {
    die('--in and --out name the same file: that would replace the ledger with the page', 2)
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, html)
  const bytes = Buffer.byteLength(html, 'utf8')
  if (flags.json) {
    process.stdout.write(
      JSON.stringify({ written: { path: target, bytes }, sources: ledger.sources.length, refusals: ledger.refusals.length }, null, 2) + '\n',
    )
    return
  }
  process.stderr.write(
    `nebis-ledger: wrote ${target} (${ledger.sources.length} report(s), ${ledger.refusals.length} refused, ${bytes} bytes)\n`,
  )
}

function cmdCheck(flags) {
  requireFrom(flags)
  const schema = loadSchema()
  let files
  try {
    files = collectReportFiles(flags.from)
  } catch (err) {
    if (err instanceof Refusal) die(`${err.file}: ${err.message}`, 2)
    throw err
  }
  const { accepted, refusals } = readReports(files, schema)
  if (flags.json) {
    process.stdout.write(
      JSON.stringify({ accepted: accepted.length, refused: refusals.length, refusals }, null, 2) + '\n',
    )
  } else {
    process.stdout.write(`nebis-ledger: ${accepted.length} report(s) match ${'nebis.analytics'} v1\n`)
    for (const refusal of refusals) process.stdout.write(`  refused ${refusal.file}: ${refusal.reason}\n`)
  }
  if (refusals.length > 0) process.exit(1)
}

function cmdEvidence(flags) {
  const { error, ledger, refusals } = build(flags)
  if (error !== null) {
    for (const refusal of refusals) process.stderr.write(`nebis-ledger: refused ${refusal.file}: ${refusal.reason}\n`)
    die(error, 2)
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify({ window: ledger.window, evidence: ledger.evidence }, null, 2) + '\n')
    return
  }
  const lines = [`evidence ${ledger.generatedAt}  window ${ledger.window.days}d`]
  for (const item of ledger.evidence) {
    const value =
      item.value === null || item.value === undefined
        ? 'n/a'
        : typeof item.value === 'object'
          ? Object.entries(item.value)
              .map(([key, inner]) => `${key}=${inner}`)
              .join(' ')
          : String(item.value)
    lines.push(`  [${item.status}] ${item.label}: ${value}`)
    lines.push(`             from ${item.source}`)
  }
  process.stdout.write(lines.join('\n') + '\n')
}

/**
 * Print the load-bearing rules, so that "which fields need an opinion" is a
 * question the program answers rather than one a reader has to derive.
 */
function cmdRules() {
  const schema = loadSchema()
  assertCoverage(schema)
  const rows = Object.entries(COMPUTED)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([pointer]) => `  ${pointer}`)
  process.stdout.write(
    `nebis-ledger ${version()}  ·  reads ${LEDGER_FORMAT === 'nebis.ledger' ? 'nebis.analytics' : ''} v1, writes nebis.ledger v${LEDGER_FORMAT_VERSION}\n` +
      `schema-driven: every other node is merged by its own x-nebis-aggregate rule\n\n` +
      `fields computed by this collector (${rows.length}):\n${rows.join('\n')}\n`,
  )
}

export function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv)
  if (flags.help || command === 'help') {
    process.stdout.write(HELP)
    return
  }
  if (flags.version) {
    process.stdout.write(`${version()}\n`)
    return
  }
  switch (command) {
    case 'merge':
      cmdMerge(flags)
      return
    case 'render':
      cmdRender(flags)
      return
    case 'check':
      cmdCheck(flags)
      return
    case 'evidence':
      cmdEvidence(flags)
      return
    case 'rules':
      cmdRules()
      return
    case null:
      process.stdout.write(HELP)
      return
    default:
      die(`unknown command ${JSON.stringify(command)} (try --help)`, 2)
  }
}
