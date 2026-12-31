#!/usr/bin/env node
/**
 * Monorepo test runner with automatic test discovery.
 *
 * Replaces the hand-maintained 7.5 KB single-line `npm test` string in
 * `package.json` so newly added test files cannot be silently orphaned.
 *
 * Usage:
 *   node scripts/run-tests.mjs [--only cli] [--list] [--json]
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(__dirname, '..')

// Non-runnable test helpers and intentionally opt-in manual desktop tests.
export const CLI_HELPER_FILES = new Set([
  'json-contract.mjs',
  'revocation-helpers.mjs',
  'smoke-harness.mjs',
  'spec24-helpers.mjs',
])
export const CLI_MANUAL_OPT_IN_FILES = new Set(['zcode-desktop.mjs'])

// Standalone script-style CLI suites (not `node:test`), kept in deterministic order.
export const CLI_STANDALONE_BEFORE = [
  'smoke.mjs',
  'smoke-scope-team.mjs',
  'smoke-contracts-cli.mjs',
  'smoke-wiring.mjs',
  'smoke-replay-selection.mjs',
  'smoke-adapters.mjs',
]

export const CLI_STANDALONE_AFTER = [
  'replay-measurement.mjs',
  'plugins.mjs',
  'publish.mjs',
  'pull.mjs',
  'malformed.mjs',
  'report.mjs',
  'locale.mjs',
  'panel.mjs',
]

const CLI_DSH_TESTS = [
  'dsh-assistant.mjs',
  'dsh-reflection.mjs',
  'dsh-shortcuts.mjs',
  'reflect-submit.mjs',
]

const CLI_RELEASE_TESTS = ['release-gate.test.mjs', 'release-manifest.test.mjs']

function listMjs(relDir) {
  const full = path.join(REPO_ROOT, relDir)
  if (!fs.existsSync(full)) return []
  return fs
    .readdirSync(full, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => entry.name)
    .sort()
}

export function discoverTestPlan({ only = null } = {}) {
  const cliDir = 'packages/cli/test'
  const allCli = listMjs(cliDir)
  const classified = new Set([
    ...CLI_HELPER_FILES,
    ...CLI_MANUAL_OPT_IN_FILES,
    ...CLI_STANDALONE_BEFORE,
    ...CLI_STANDALONE_AFTER,
    ...CLI_DSH_TESTS,
    ...CLI_RELEASE_TESTS,
  ])

  const cliNodeTests = allCli
    .filter((name) => !classified.has(name))
    .map((name) => `${cliDir}/${name}`)

  const cliStandaloneBefore = CLI_STANDALONE_BEFORE
    .filter((name) => allCli.includes(name))
    .map((name) => `${cliDir}/${name}`)

  const cliStandaloneAfter = CLI_STANDALONE_AFTER
    .filter((name) => allCli.includes(name))
    .map((name) => `${cliDir}/${name}`)

  const cliDshTests = CLI_DSH_TESTS
    .filter((name) => allCli.includes(name))
    .map((name) => `${cliDir}/${name}`)

  const cliReleaseTests = CLI_RELEASE_TESTS
    .filter((name) => allCli.includes(name))
    .map((name) => `${cliDir}/${name}`)

  const gbrainTests = listMjs('packages/provider-gbrain/test')
    .map((name) => `packages/provider-gbrain/test/${name}`)

  const allRegistry = listMjs('packages/registry/test')
  const registryStandalone = allRegistry.includes('registry.mjs')
    ? ['packages/registry/test/registry.mjs']
    : []
  const registryNodeTests = allRegistry
    .filter((name) => name !== 'registry.mjs')
    .map((name) => `packages/registry/test/${name}`)

  const rootReleaseAndCiTests = [
    ...listMjs('.github/scripts').filter((name) => name.endsWith('.test.mjs')).map((name) => `.github/scripts/${name}`),
    ...cliReleaseTests,
    ...listMjs('scripts').filter((name) => name.endsWith('.test.mjs')).map((name) => `scripts/${name}`),
  ]

  const steps = []
  if (only !== 'cli') {
    steps.push({ name: 'client-bundle-check', args: ['packages/dsh/tools/build-client.mjs', '--check'] })
    steps.push({ name: 'verify-install', args: ['scripts/verify-install.mjs'] })
  }
  for (const file of cliStandaloneBefore) {
    steps.push({ name: path.basename(file, '.mjs'), args: [file] })
  }
  if (cliNodeTests.length > 0) {
    steps.push({ name: 'cli-node-tests', args: ['--test', ...cliNodeTests] })
  }
  for (const file of cliStandaloneAfter) {
    steps.push({ name: path.basename(file, '.mjs'), args: [file] })
  }
  if (only !== 'cli') {
    if (cliDshTests.length > 0) {
      steps.push({ name: 'dsh-tests', args: ['--test', ...cliDshTests] })
    }
    if (gbrainTests.length > 0) {
      steps.push({ name: 'provider-gbrain-tests', args: ['--test', ...gbrainTests] })
    }
    for (const file of registryStandalone) {
      steps.push({ name: 'registry-smoke', args: [file] })
    }
    if (registryNodeTests.length > 0) {
      steps.push({ name: 'registry-node-tests', args: ['--test', ...registryNodeTests] })
    }
    if (rootReleaseAndCiTests.length > 0) {
      steps.push({ name: 'release-and-ci-tests', args: ['--test', ...rootReleaseAndCiTests] })
    }
    steps.push({ name: 'actions-pinned-check', args: ['scripts/check-actions-pinned.mjs'] })
  }

  const allFiles = steps.flatMap((step) => step.args.filter((arg) => arg.endsWith('.mjs')))
  return {
    only,
    steps,
    files: allFiles,
    counts: {
      steps: steps.length,
      files: allFiles.length,
      cliNodeTests: cliNodeTests.length,
    },
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      only: { type: 'string' },
      list: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })
  if (values.only !== undefined && values.only !== 'cli') {
    process.stderr.write(`run-tests: unsupported --only value ${JSON.stringify(values.only)} (expected "cli")\n`)
    process.exit(2)
  }
  const plan = discoverTestPlan({ only: values.only ?? null })
  if (values.list) {
    if (values.json) {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    } else {
      for (const step of plan.steps) {
        process.stdout.write(`${step.name}: node ${step.args.join(' ')}\n`)
      }
    }
    process.exit(0)
  }
  for (const step of plan.steps) {
    const res = spawnSync(process.execPath, step.args, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    })
    if (res.error) {
      process.stderr.write(`run-tests: failed to launch ${step.name}: ${res.error.message}\n`)
      process.exit(1)
    }
    if (res.status !== 0) {
      process.exit(res.status ?? 1)
    }
  }
}
