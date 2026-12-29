#!/usr/bin/env node
/**
 * Bundle packages/dsh/client.js from packages/dsh/src/client/index.ts.
 *
 * The browser loads one file through the DSH module loader, so the shipped
 * artifact stays a single script while the source is split into TypeScript
 * modules. Run with --check to verify client.js matches the bundle without
 * writing.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const dshRoot = path.resolve(here, '..')
const repoRoot = path.resolve(dshRoot, '..', '..')
export const CLIENT_ENTRY = 'packages/dsh/src/client/index.ts'

const BANNER = [
  'window.__ModuleLoader__.load({',
  "  id: '@nebis/dsh',",
  '  factory(require) {',
  '    const module = { exports: {} };',
  '    const exports = module.exports;',
  '',
].join('\n')

const FOOTER = [
  '',
  '    return module.exports.default ?? module.exports;',
  '  },',
  '});',
  '',
].join('\n')

/** Deterministic single-file browser bundle, wrapped for the DSH module loader. */
export async function buildClientSource() {
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: [CLIENT_ENTRY],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    external: ['react'],
    write: false,
    logLevel: 'silent',
    charset: 'utf8',
    legalComments: 'none',
    banner: { js: BANNER },
    footer: { js: FOOTER },
  })
  return result.outputFiles[0].text.replace(/\r\n/g, '\n')
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const target = path.join(dshRoot, 'client.js')
  const next = await buildClientSource()
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null
    if (current !== next) {
      process.stderr.write('client.js does not match src/client/; run node packages/dsh/tools/build-client.mjs\n')
      process.exit(1)
    }
    process.stdout.write('client.js matches src/client/\n')
  } else {
    fs.writeFileSync(target, next)
    process.stdout.write('wrote client.js from src/client/\n')
  }
}
