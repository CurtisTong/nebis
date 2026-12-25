#!/usr/bin/env node
/**
 * Assemble packages/dsh/client.js from its source fragments.
 *
 * The browser loads one file through the DSH module loader, so the shipped
 * artifact stays a single script while the source is split by subsystem. Run
 * with --check to verify client.js matches the fragments without writing.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const dshRoot = path.resolve(here, '..')
const partsDir = path.join(dshRoot, 'client-parts')
export const CLIENT_PARTS = [
  '01a-shell-en.js',
  '01b-shell-zh.js',
  '01c-shell-css.js',
  '02a-store-flow.js',
  '02a2-store-views.js',
  '02b-chains-recent.js',
  '02c-proposals-controls.js',
  '03a-assets-page.js',
  '03a2-assets-page-view.js',
  '03b-shortcuts-views.js',
  '04a-workspace.js',
  '04b-panel.js',
  '04c-panel-render.js',
]

export function buildClientSource() {
  return CLIENT_PARTS.map((name) => fs.readFileSync(path.join(partsDir, name), 'utf8')).join('')
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const target = path.join(dshRoot, 'client.js')
  const next = buildClientSource()
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
    if (current !== next) {
      process.stderr.write('client.js does not match client-parts/; run node packages/dsh/tools/build-client.mjs\n')
      process.exit(1)
    }
    process.stdout.write('client.js matches client-parts/\n')
  } else {
    fs.writeFileSync(target, next)
    process.stdout.write('wrote client.js from client-parts/\n')
  }
}
