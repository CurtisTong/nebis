/**
 * Stable IDs for the local feedback -> improvement-item mapping.
 *
 * One item has one ID across `health`, `usage`, `improve` and `corrections`,
 * so a reviewer can follow the same reference from the feedback evidence to
 * the review command. These are plain strings derived from existing local
 * identifiers; nothing here reads or writes storage, and no ID contains a raw
 * session, reference, claim or rejection reason.
 */

export function healthItemId(scope: any, name: any) {
  return `health:${scope}:${name}`
}

export function adoptionItemId(scope: any, kind: any, name: any) {
  return `adoption:${scope}:${kind}:${name}`
}

export function improveItemId(scope: any, { skill, version, signal, fingerprint }: any) {
  return `improve:${scope}:${skill}@${version}:${signal}:${fingerprint}`
}

export function correctionItemId(scope: any, id: any) {
  return `correction:${scope}:${id}`
}

export function rejectionItemId(scope: any, proposalId: any) {
  return `rejection:${scope}:${proposalId}`
}

export function ignoredCorrectionItemId(scope: any, id: any) {
  return `rejection:${scope}:ignore:${id}`
}
