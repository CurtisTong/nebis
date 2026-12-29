/**
 * Deterministic bounds for untrusted input and derived evidence.
 *
 * This is a dependency-free leaf on purpose: the hook translator, importer,
 * record normalizer, task log and exposure key all read untrusted payloads and
 * must agree on the same caps without depending on storage, commands or each
 * other. Keeping the numbers here makes a bound auditable in one place and
 * leaves the module graph acyclic.
 *
 * These are validation/truncation limits, not configuration knobs. Callers keep
 * their own shaping semantics — `oneLine(value, max)` cuts to exactly `max`,
 * while import reference/claim helpers append an ellipsis after `max - 1`.
 */

/** Transcripts can be large, but a hook must not block a turn for long. 32 MiB. */
export const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024

/** Largest accepted `nebis import` file/stdin payload. 256 KiB. */
export const MAX_IMPORT_BYTES = 256 * 1024

/** Imports keep this many entries; the remainder are reported as truncated. */
export const MAX_IMPORT_ITEMS = 20

/**
 * Imported claims are truncated to 300 characters. Note this is the import
 * cap; `export.mjs` renders memory claims with its own separate 500-char bound.
 */
export const MAX_CLAIM_CHARS = 300

/** Imported evidence refs are sliced to this length (no ellipsis). */
export const MAX_REF_CHARS = 280

/** A line-oriented record signal name is shaped to at most this many chars. */
export const MAX_SIGNAL_NAME_LENGTH = 64

/** A record keeps at most this many refs per signal; hooks cap refs the same way. */
export const MAX_SIGNAL_REFS = 10

/** A normalized/imported ref string is shaped to this many chars. */
export const MAX_REF_LENGTH = 200

/** Session ids are stored at most this long; longer ones are shortened by hash. */
export const MAX_SESSION_ID_LENGTH = 128

/** Tool/adapter ids are 1..64 `[a-z0-9][a-z0-9._-]` chars (case-insensitive). */
export const MAX_TOOL_NAME_LENGTH = 64

/**
 * Correction detection ignores messages longer than this. 2,000 chars covers a
 * real correction with transcript context without regex work over a pasted log.
 */
export const MAX_CORRECTION_CHARS = 2000

/** Default hook snippet cap for a reference/detail string (adds an ellipsis). */
export const MAX_REF_SNIPPET_CHARS = 96

/** Hook snippets for error/correction details are capped at this many chars. */
export const MAX_DETAIL_SNIPPET_CHARS = 80

/** Summary rendering shows at most this many refs per signal. */
export const MAX_SUMMARY_REFS = 2

/** Summary-rendered refs are capped to this many chars for scannability. */
export const MAX_SUMMARY_REF_CHARS = 60

/**
 * Timestamps further than this into the future are implausible (clock skew is
 * tolerated). A future-stamped record would otherwise re-enter every later
 * reflection window forever.
 */
export const FUTURE_TOLERANCE_MS = 60_000

/**
 * Shared tool/adapter id shape: a plain identifier, not a closed host list.
 * Dots are included so third-party adapter ids (for example `acme.host`) stay
 * readable everywhere they are written and later parsed.
 */
export const TOOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i

/** True when `value` is a string with the shared tool/adapter id shape. */
export function isValidToolId(value: unknown): boolean {
  return typeof value === 'string' && TOOL_ID_PATTERN.test(value)
}
