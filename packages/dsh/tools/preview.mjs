#!/usr/bin/env node
/**
 * Render the panel to a static HTML file, without a browser.
 *
 * A design review of a page that only exists inside an app is a review of a
 * screenshot of a guess. So this renders the *real* component: `client.js` is
 * loaded the way the browser loads it, the plugin registers its slot the way
 * the Host does, and the markup comes out of the component itself. The only
 * thing this file adds is a theme, sampled out of a screenshot of the host.
 *
 *   node packages/dsh/tools/preview.mjs out.html [--report report.json] [--locale zh]
 *
 * `react` and `react-dom` have to be resolvable (they are the host's, not
 * this package's dependency): `npm i react react-dom` in a scratch folder with
 * NODE_PATH pointing at it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.resolve(HERE, '..', 'client.js')

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  return index > 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

const out = path.resolve(process.argv[2] ?? 'nebis-panel-preview.html')
const reportFile = arg('report', null)
const locale = arg('locale', 'zh')

let React
let renderToStaticMarkup
try {
  React = (await import('react')).default
  ;({ renderToStaticMarkup } = await import('react-dom/server'))
} catch {
  process.stderr.write(
    'react and react-dom are not resolvable here.\n' +
      'They are the host\'s dependency, not this package\'s: install them somewhere\n' +
      'and point NODE_PATH at it, e.g.\n' +
      '  mkdir -p .tmp/preview && cd .tmp/preview && npm i react react-dom\n' +
      '  NODE_PATH=$PWD/node_modules node packages/dsh/tools/preview.mjs out.html\n',
  )
  process.exit(2)
}

const report = reportFile
  ? JSON.parse(fs.readFileSync(path.resolve(reportFile), 'utf8'))
  : JSON.parse(
      (await import('node:child_process')).execFileSync(
        process.env.NEBIS_BIN ?? 'nebis',
        ['report', '--json', '--scope', 'user'],
        { encoding: 'utf8' },
      ),
    )

const source = fs.readFileSync(CLIENT, 'utf8')
/** @type {any} */
let registration = null
new Function('window', 'fetch', 'document', 'module', source)(
  { __ModuleLoader__: { load: (entry) => (registration = entry) } },
  () => Promise.reject(new Error('offline preview')),
  { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
  {},
)

const plugin = registration.factory((name) => (name === 'react' ? React : {}))
const dictionaries = {}
const registrations = []
const ctx = {
  effect: (fn) => fn(),
  locale: {
    register: (ns, dicts) => {
      dictionaries[ns] = dicts
      return () => {}
    },
    bind: (ns) => (key) => dictionaries[ns]?.[locale]?.[key] ?? dictionaries[ns]?.en?.[key] ?? key,
  },
  slots: {
    inject: (_owner, callback) => callback(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  },
}
plugin.apply(ctx)

const main = registrations.find((row) => row.options && row.options.name === 'main')
const element = main.component({})
element.props.store.set({
  phase: 'ready',
  report,
  meta: { revision: 1, watching: true, due: true, scope: report.store?.scope ?? 'user' },
})
const markup = renderToStaticMarkup(element)

// The host's dark palette, sampled out of a screenshot of the panel.
const THEME = `
:root{
  color-scheme: dark;
  --dsw-alias-bg-base:#151517;
  --dsw-alias-bg-layer-1:#1a1a1c;
  --dsw-alias-bg-layer-2:#232323;
  --dsw-alias-border-l1:#2c2c2e;
  --dsw-alias-border-l2:#3a3a3d;
  --dsw-alias-label-primary:#ffffff;
  --dsw-alias-label-secondary:#c6c6c9;
  --dsw-alias-label-tertiary:#8e8e93;
  --dsw-alias-brand-primary:#6ea8fe;
  --dsw-alias-state-success-primary:#22c75d;
  --dsw-alias-state-warn-primary:#e0a33e;
  --dsw-alias-state-error-primary:#ce7779;
  --dsh-frame-top-clearance:48px;
  --dsh-content-font-size:14px;
  --dsh-font-family-code:ui-monospace,SFMono-Regular,Menlo,monospace;
}
html,body{margin:0;padding:0;background:#151517;}
`

fs.writeFileSync(
  out,
  `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><style>${THEME}</style></head><body>${markup}</body></html>`,
)
process.stdout.write(`${out}\n`)
