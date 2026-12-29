/**
 * One membership predicate for "did the retained queue see this session?".
 *
 * The queue projection is a list, and several callers used to build their own
 * `Set` from it. Keeping the conversion here makes every gate and view ask the
 * same question of the same shape, and gives a single place to add completeness
 * metadata if the projection ever becomes windowed again.
 */
export function observedSessionSet(usage: any) {
  return new Set(Array.isArray(usage?.observedSessions) ? usage.observedSessions : [])
}

export function observedSessionMembership(usage: any) {
  const sessions = Array.isArray(usage?.observedSessions) ? usage.observedSessions : null
  const set = new Set(sessions ?? [])
  return {
    complete: sessions !== null,
    size: set.size,
    has: (session: any) => typeof session === 'string' && session !== '' && set.has(session),
  }
}
