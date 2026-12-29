/**
 * The kernel's language layer.
 *
 * 本地化面向人的命令输出和拒绝建议。命令名、JSON 字段、状态码和拒绝码保持原样。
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
export const LOCALES = ['en', 'zh'] as const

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
export function normalizeLocale(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const tag = value.trim().replace(/_/g, '-').toLowerCase()
  if (tag === '') return null
  const base = tag.split('-')[0]
  return (LOCALES as readonly string[]).includes(base) ? base : null
}

/**
 * The language one invocation speaks.
 *
 * An explicit flag wins over the environment, and the environment is read in
 * the order a reader expects: an explicit setting for this tool, then the
 * session's language, then the shell's.
 */
export function resolveLocale(
  flag: unknown = undefined,
  env: Record<string, string | undefined> | undefined = undefined,
): string {
  if (typeof flag === 'string' && flag.trim() !== '') {
    const named = normalizeLocale(flag)
    if (named !== null) return named
  }
  const source: Record<string, string | undefined> = env ?? (typeof process === 'undefined' ? {} : (process.env ?? {}))
  for (const key of ['NEBIS_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const found = normalizeLocale(source[key])
    if (found !== null) return found
  }
  return DEFAULT_LOCALE
}

/** The sentence a reader can act on, in the language they are reading in. */
export function pick(entry: unknown, locale: string = DEFAULT_LOCALE): string | null {
  if (entry === null || entry === undefined) return null
  if (typeof entry === 'string') return entry
  if (typeof entry !== 'object') return null
  const values = entry as Record<string, unknown>
  const localized = values[locale]
  const fallback = values[DEFAULT_LOCALE]
  return typeof localized === 'string' ? localized : typeof fallback === 'string' ? fallback : null
}

export function chineseText(flags: { json?: unknown; locale?: unknown }): boolean {
  return !flags.json && resolveLocale(flags.locale) === 'zh'
}

const fsAdvice: Record<string, string> = {
  EACCES: '无法访问存储或工具目录，请检查读写权限',
  EPERM: '操作被拒绝，请检查目录权限',
  EROFS: '文件系统只读，请改用可写目录',
  ENOSPC: '磁盘空间不足，请清理后重试',
  EISDIR: '目标是目录，请检查文件路径',
  ENOTDIR: '路径中存在非目录项，请检查父目录',
  ENAMETOOLONG: '路径过长，请缩短后重试',
}

export function chineseError(line: string, err: { code?: unknown; path?: unknown } | null | undefined): string {
  if (typeof err?.code === 'string' && Object.hasOwn(fsAdvice, err.code)) {
    return fsAdvice[err.code] + (err.path ? ` (${err.path})` : '')
  }
  if (line.startsWith('invalid --scope:')) return `作用域无效，请使用 --scope project 或 --scope user（${line.slice(16).trim()}）`
  if (line.startsWith('invalid --locale:')) return '语言无效，请使用 --locale en 或 --locale zh'
  if (line.startsWith('refusing project scope')) return '主目录仅支持用户作用域，请进入项目目录或指定 --scope user'
  if (line.startsWith('the team source is read-only')) return '团队知识源只读，请使用项目或用户作用域'
  if (line.startsWith('unknown command:')) return `未知命令 ${line.slice(16).trim()}，请运行 nebis --help 查看可用命令`
  if (line.startsWith('usage: ')) return `请按以下用法重试  ${line.slice(7)}`
  if (line.startsWith('Cannot determine a unique host')) return '无法确定唯一宿主，请指定 --tool zcode 或 --tool claude-code'
  if (line.startsWith('Unknown option')) return `未知选项，请运行 nebis --help 检查参数（${line}）`
  return `操作失败，请检查参数或运行 nebis doctor 排查（${line}）`
}
