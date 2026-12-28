/**
 * Stable IDs for the local feedback -> improvement-item mapping.
 *
 * One item has one ID across `health`, `usage`, `improve` and `corrections`,
 * so a reviewer can follow the same reference from the feedback evidence to
 * the review command. These are plain strings derived from existing local
 * identifiers; nothing here reads or writes storage, and no ID contains a raw
 * session, reference, claim or rejection reason.
 */

export function healthItemId(scope, name) {
  return `health:${scope}:${name}`
}

export function adoptionItemId(scope, kind, name) {
  return `adoption:${scope}:${kind}:${name}`
}

export function improveItemId(scope, { skill, version, signal, fingerprint }) {
  return `improve:${scope}:${skill}@${version}:${signal}:${fingerprint}`
}

export function correctionItemId(scope, id) {
  return `correction:${scope}:${id}`
}

export function rejectionItemId(scope, proposalId) {
  return `rejection:${scope}:${proposalId}`
}

export function ignoredCorrectionItemId(scope, id) {
  return `rejection:${scope}:ignore:${id}`
}
