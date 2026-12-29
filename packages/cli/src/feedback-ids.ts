/**
 * Stable IDs for the local feedback -> improvement-item mapping.
 *
 * One item has one ID across `health`, `usage`, `improve` and `corrections`,
 * so a reviewer can follow the same reference from the feedback evidence to
 * the review command. These are plain strings derived from existing local
 * identifiers; nothing here reads or writes storage, and no ID contains a raw
 * session, reference, claim or rejection reason.
 */

export function healthItemId(scope: string, name: string): string {
  return `health:${scope}:${name}`
}

export function adoptionItemId(scope: string, kind: string, name: string): string {
  return `adoption:${scope}:${kind}:${name}`
}

export function improveItemId(
  scope: string,
  { skill, version, signal, fingerprint }: { skill: string; version: string; signal: string; fingerprint: string },
): string {
  return `improve:${scope}:${skill}@${version}:${signal}:${fingerprint}`
}

export function correctionItemId(scope: string, id: string): string {
  return `correction:${scope}:${id}`
}

export function rejectionItemId(scope: string, proposalId: string): string {
  return `rejection:${scope}:${proposalId}`
}

export function ignoredCorrectionItemId(scope: string, id: string): string {
  return `rejection:${scope}:ignore:${id}`
}
