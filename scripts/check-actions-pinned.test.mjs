import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  checkActionsPinnedInText,
  checkUsesValue,
  scanRepositoryActions,
} from './check-actions-pinned.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const VALID_SHA = '08c6903cd8c0fde910a37f88322edcfb5dd907a8'

test('F-04: rejects mutable tags, branches, short SHAs, and unpinned docker actions', () => {
  for (const bad of [
    'actions/checkout@v5',
    'actions/setup-node@v5',
    'actions/upload-artifact@v4',
    'owner/repo@main',
    'owner/repo@master',
    'owner/repo@08c6903',
    'owner/repo@08c6903cd8c0fde910a37f88322edcfb5dd907a', // 39 chars
    'owner/repo@08c6903cd8c0fde910a37f88322edcfb5dd907a8z', // non-hex
    'owner/repo/.github/workflows/ci.yml@v2',
    'docker://alpine:3.20',
    'docker://ghcr.io/org/tool:latest',
    'owner/repo',
  ]) {
    const res = checkUsesValue(bad)
    assert.equal(res.ok, false, `expected failure for ${bad}`)
  }
})

test('F-04: accepts full 40-char commit SHAs, local reusable workflows, local actions, and digest-pinned docker actions', () => {
  for (const good of [
    `actions/checkout@${VALID_SHA}`,
    `actions/checkout@${VALID_SHA} # v5.0.0`,
    `"actions/checkout@${VALID_SHA}"`,
    `'actions/checkout@${VALID_SHA}'`,
    `owner/repo/subpath@${VALID_SHA} # v1.2.3`,
    `owner/repo/.github/workflows/reusable.yml@${VALID_SHA} # v1`,
    './.github/workflows/reusable.yml',
    './.github/actions/local-helper',
    `docker://alpine@sha256:${'a'.repeat(64)}`,
  ]) {
    const res = checkUsesValue(good)
    assert.equal(res.ok, true, `expected pass for ${good}: ${JSON.stringify(res)}`)
  }
})

test('F-04: parses multi-uses workflows, comments, composite actions, and ignores run block scalars', () => {
  const compositeAction = `
name: Custom Composite Action
runs:
  using: composite
  steps:
    # A comment mentioning uses: actions/checkout@v5 must be ignored
    - uses: actions/checkout@${VALID_SHA} # v5.0.0
    - uses: ./.github/actions/helper
    - name: script mentioning uses
      shell: bash
      run: |
        echo "uses: actions/checkout@v5"
    - uses: actions/setup-node@v5
`
  const res = checkActionsPinnedInText(compositeAction, '.github/actions/demo/action.yml')
  assert.equal(res.ok, false)
  assert.equal(res.checked.length, 3)
  assert.equal(res.violations.length, 1)
  assert.equal(res.violations[0].value, 'actions/setup-node@v5')
  assert.equal(res.violations[0].line, 13)

  // List item starting directly with `- run: |` must not swallow a sibling `uses:` key.
  const listItemBlockScalar = `
jobs:
  test:
    steps:
      - run: |
          echo "uses: actions/checkout@v5"
        uses: actions/checkout@v5
`
  const siblingRes = checkActionsPinnedInText(listItemBlockScalar, '.github/workflows/edge.yml')
  assert.equal(siblingRes.ok, false)
  assert.equal(siblingRes.violations.length, 1)
  assert.equal(siblingRes.violations[0].value, 'actions/checkout@v5')
  assert.equal(siblingRes.violations[0].line, 7)
})

test('F-04: all repository workflows, composite actions, and templates pass SHA pinning check', () => {
  const scan = scanRepositoryActions(REPO_ROOT)
  assert.equal(scan.ok, true, JSON.stringify(scan.violations, null, 2))
  assert.ok(scan.files.includes('.github/workflows/release.yml'))
  assert.ok(scan.files.includes('.github/workflows/test.yml'))
  assert.ok(scan.files.includes('docs/templates/team-repo-pr-gate.yml'))
  assert.ok(scan.checked.length >= 14, `expected at least 14 uses refs, got ${scan.checked.length}`)
})
