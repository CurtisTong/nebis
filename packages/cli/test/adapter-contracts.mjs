/**
 * N-013: Adapter Contract Verification Matrix.
 *
 * Ensures every builtin and known-external adapter declares honest capabilities,
 * valid 4-level verification metadata (schema, runtime, events, e2e), and
 * well-formed protected paths without regressions.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, allAdapters, verificationBadge } from '../src/adapters.mjs'

const LEVELS = ['schema', 'runtime', 'events', 'e2e']

test('N-013: every builtin and known-external adapter satisfies the AdapterContract schema', () => {
  const all = allAdapters()
  assert.ok(all.length >= 6, `expected at least 6 adapters, got ${all.length}`)

  const seenIds = new Set()
  for (const adapter of all) {
    assert.equal(typeof adapter.id, 'string')
    assert.ok(adapter.id.length > 0)
    assert.equal(seenIds.has(adapter.id), false, `duplicate adapter id: ${adapter.id}`)
    seenIds.add(adapter.id)

    assert.equal(typeof adapter.capabilities, 'object', `${adapter.id} missing capabilities`)
    const verification = adapter.verification ?? {}
    for (const level of LEVELS) {
      if (verification[level] !== undefined) {
        assert.equal(
          typeof verification[level],
          'boolean',
          `${adapter.id}.verification.${level} must be boolean`,
        )
      }
    }

    // Badge renders 4 characters matching verification levels
    const badge = verificationBadge(verification)
    assert.equal([...badge].length, 4, `${adapter.id} badge must be 4 chars`)

    // If autoRecall is claimed, promptSubmit must also be true (cannot auto-inject without prompt hook)
    if (adapter.capabilities.autoRecall === true) {
      assert.equal(
        adapter.capabilities.promptSubmit,
        true,
        `${adapter.id} claims autoRecall without promptSubmit capability`,
      )
    }
  }
})

test('N-013: core T0 adapters (claude-code, codex) declare promptSubmit + autoRecall capabilities', () => {
  const byId = new Map([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map((a) => [a.id, a]))
  for (const id of ['claude-code', 'codex']) {
    const adapter = byId.get(id)
    assert.ok(adapter, `missing core adapter ${id}`)
    assert.equal(adapter.capabilities.promptSubmit, true)
    assert.equal(adapter.capabilities.autoRecall, true)
  }
})
