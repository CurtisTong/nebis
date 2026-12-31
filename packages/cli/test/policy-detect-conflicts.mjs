/**
 * POLICY-007: detectPolicyConflicts keeps trust anchors and verification rules
 * in the merged policy, records how they were resolved, and fails closed when
 * pinned keys have no common anchor. The merge agrees with mergeStrictTeamPolicy.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { detectPolicyConflicts, mergeStrictTeamPolicy, teamPolicyHash } from '../dist/team-policy.js'

const key = (name) => `-----BEGIN PUBLIC KEY-----\n${name}\n-----END PUBLIC KEY-----`
const A = key('A')
const B = key('B')
const C = key('C')
const D = key('D')

test('POLICY-007: trustedPublicKeys and verificationRules survive the merge and record resolved entries', () => {
  const parent = {
    skills: {
      trustedPublicKeys: [A, B],
      verificationRules: [{ match: { namePrefix: 'sec-' }, require: 'replay' }],
    },
  }
  const child = {
    skills: {
      trustedPublicKeys: [B, D],
      verificationRules: [{ match: { namePrefix: 'doc-' }, require: 'before-after' }],
    },
  }
  const report = detectPolicyConflicts([
    { source: 'org', policy: parent },
    { source: 'team', policy: child },
  ])
  assert.equal(report.ok, true, JSON.stringify(report.conflicts))
  assert.deepEqual(report.merged.skills.trustedPublicKeys, [B])
  assert.ok(Array.isArray(report.merged.skills.verificationRules))
  assert.equal(report.merged.skills.verificationRules.length, 2)
  assert.ok(report.merged.skills.verificationRules.some((rule) => rule.match.namePrefix === 'sec-' && rule.require === 'replay'))
  assert.ok(report.merged.skills.verificationRules.some((rule) => rule.match.namePrefix === 'doc-' && rule.require === 'before-after'))
  assert.ok(report.resolved.some((item) => item.field === 'skills.trustedPublicKeys'))
  assert.ok(report.resolved.some((item) => item.field === 'skills.verificationRules'))

  // Same fields and ordering as strict inheritance merging.
  const strict = mergeStrictTeamPolicy(parent, child)
  assert.deepEqual(report.merged.skills.trustedPublicKeys, strict.skills.trustedPublicKeys)
  assert.deepEqual(report.merged.skills.verificationRules, strict.skills.verificationRules)
})

test('POLICY-007: both layers explicitly requiring replay keep only parent before-after exceptions in both paths', () => {
  const parent = {
    skills: {
      verification: 'replay',
      verificationRules: [{ match: { namePrefix: 'parent-' }, require: 'before-after' }],
    },
  }
  const child = {
    skills: {
      verification: 'replay',
      verificationRules: [
        { match: { namePrefix: 'child-' }, require: 'before-after' },
        { match: { namePrefix: 'strict-' }, require: 'replay' },
      ],
    },
  }
  const report = detectPolicyConflicts([
    { source: 'org', policy: parent },
    { source: 'team', policy: child },
  ])
  const strict = mergeStrictTeamPolicy(parent, child)
  assert.deepEqual(report.merged.skills.verificationRules, strict.skills.verificationRules)
  assert.deepEqual(strict.skills.verificationRules, [
    { match: { namePrefix: 'strict-' }, require: 'replay' },
    { match: { namePrefix: 'parent-' }, require: 'before-after' },
  ])
})

test('POLICY-007: trustedPublicKeys empty array keeps the legacy canonical hash', () => {
  assert.equal(teamPolicyHash({ skills: { trustedPublicKeys: [] } }), teamPolicyHash({}))
})

test('POLICY-007: disjoint pinned keys fail closed as a conflict', () => {
  const report = detectPolicyConflicts([
    { source: 'org', policy: { skills: { trustedPublicKeys: [A, B] } } },
    { source: 'team', policy: { skills: { trustedPublicKeys: [C, D] } } },
  ])
  assert.equal(report.ok, false)
  assert.ok(report.conflicts.some((item) => item.field === 'skills.trustedPublicKeys'), JSON.stringify(report.conflicts))
  assert.equal(report.merged.skills?.trustedPublicKeys, undefined)
})

test('POLICY-007: verification rules cannot be downgraded by a layer that does not require replay', () => {
  const parent = {
    skills: {
      verification: 'replay',
      verificationRules: [{ match: { namePrefix: 'sec-' }, require: 'replay' }],
    },
  }
  const child = {
    skills: {
      verificationRules: [{ match: { namePrefix: 'doc-' }, require: 'before-after' }],
    },
  }
  const report = detectPolicyConflicts([
    { source: 'org', policy: parent },
    { source: 'team', policy: child },
  ])
  assert.ok(report.merged.skills.verificationRules.every((rule) => rule.require === 'replay'), JSON.stringify(report.merged.skills.verificationRules))
  assert.equal(report.merged.skills.verificationRules.length, 1)
  const strict = mergeStrictTeamPolicy(parent, child)
  assert.deepEqual(report.merged.skills.verificationRules, strict.skills.verificationRules)
  assert.deepEqual(strict.skills.verificationRules, [{ match: { namePrefix: 'sec-' }, require: 'replay' }])

  // A stricter child replay rule runs before a broader parent before-after rule.
  const parentRule = { skills: { verificationRules: [{ match: { namePrefix: 'doc-' }, require: 'before-after' }] } }
  const childReplay = {
    skills: {
      verification: 'replay',
      verificationRules: [{ match: { namePrefix: 'doc-' }, require: 'replay' }],
    },
  }
  const mixed = detectPolicyConflicts([
    { source: 'org', policy: parentRule },
    { source: 'team', policy: childReplay },
  ])
  assert.deepEqual(mixed.merged.skills.verificationRules, [{ match: { namePrefix: 'doc-' }, require: 'replay' }])
  assert.deepEqual(mixed.merged.skills.verificationRules, mergeStrictTeamPolicy(parentRule, childReplay).skills.verificationRules)
})
