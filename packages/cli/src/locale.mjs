/**
 * The kernel's language layer.
 *
 * One kind of string is localized: the sentence that says what to do about a
 * refusal code (`REFUSAL_ADVICE`) and the label that names a kind of refusal
 * (`REFUSAL_CATEGORIES`). Everything else the kernel prints — command names,
 * field names, the report's own vocabulary — is canonical English, because
 * scripts and terminals read those.
 *
 * That split is deliberate. A refusal code like `evidence-not-observed` is an
 * identifier and must never change; the sentence beside it is for a person,
 * and a person reading a Chinese interface should not have to read it in
 * English. So the words live in the kernel (one table, no second copy in a
 * renderer) and the language is a parameter of the read.
 *
 * The default is the environment, not a guess: `NEBIS_LANG` first, then the
 * usual `LC_ALL` / `LC_MESSAGES` / `LANG`, then English. An explicit
 * `--locale` overrides all of them, and the DSH panel passes the host
 * interface's language that way, because the interface's language is not the
 * shell's.
 */

/** The languages the kernel has words for. */
export const LOCALES = ['en', 'zh']

/** The language used when nothing else says. */
export const DEFAULT_LOCALE = 'en'

/**
 * A language tag, reduced to a language the kernel has.
 *
 * `zh`, `zh-CN`, `zh_CN.UTF-8` and `zh-Hans` all mean the same thing here: the
 * kernel has one Chinese vocabulary, not several. A tag it has no words for is
 * `null` rather than a silent fallback, because a reader who asked for a
 * language and got another one has no way to know.
 */
export function normalizeLocale(value) {
  if (typeof value !== 'string') return null
  const tag = value.trim().replace(/_/g, '-').toLowerCase()
  if (tag === '') return null
  const base = tag.split('-')[0]
  return LOCALES.includes(base) ? base : null
}

/**
 * The language one invocation speaks.
 *
 * An explicit flag wins over the environment, and the environment is read in
 * the order a reader expects: an explicit setting for this tool, then the
 * session's language, then the shell's.
 */
export function resolveLocale(flag = undefined, env = undefined) {
  if (typeof flag === 'string' && flag.trim() !== '') {
    const named = normalizeLocale(flag)
    if (named !== null) return named
  }
  const source = env ?? (typeof process === 'undefined' ? {} : (process.env ?? {}))
  for (const key of ['NEBIS_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const found = normalizeLocale(source[key])
    if (found !== null) return found
  }
  return DEFAULT_LOCALE
}

/** The sentence a reader can act on, in the language they are reading in. */
export function pick(entry, locale = DEFAULT_LOCALE) {
  if (entry === null || entry === undefined) return null
  if (typeof entry === 'string') return entry
  return entry[locale] ?? entry[DEFAULT_LOCALE] ?? null
}
