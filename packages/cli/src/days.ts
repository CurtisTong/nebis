import { die } from './cli-core.js'

// `--days` 参数校验：只把窗口值校验为 1–3650 的整数天，出错即 die。
// 纯解耦拆分自冻结模块 report.mjs：活跃 L1 模块共用这个原语，
// 不应为它静态导入整个 L3 报表模块。report.mjs 仍原样 re-export。

/**
 * `--days` is a window, or it is a mistake.
 *
 * The first version passed anything through `Number()` and fell back to the
 * default on `NaN`, so `--days 7d` printed a 90-day report with nothing on screen
 * saying the window had been ignored — the reader believed a number that was not
 * the one they asked for.
 */
export function assertDays(value: unknown, command: string): void {
  if (value === undefined) return
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > 3650) {
    die(`${command} --days must be a whole number of days from 1 to 3650 (got ${JSON.stringify(String(value))})`, 2)
  }
}
