/**
 * Benchmark-only CLI runner.
 *
 * Hosts occasionally stall a fresh Node child process even when the CLI itself
 * is fast (observed as spawnSync ETIMEDOUT on an otherwise <1s recall). Retry
 * only that host-side timeout a bounded number of times; real command failures
 * and non-timeout spawn errors are returned unchanged.
 */
import { spawnSync } from 'node:child_process'

export const CLI_SPAWN_RETRIES = 2

export function runCliSync(command, args, options = {}, retries = CLI_SPAWN_RETRIES) {
  let result
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    result = spawnSync(command, args, options)
    if (result?.error?.code !== 'ETIMEDOUT') return result
  }
  return result
}

export function isTimeoutFailure(result) {
  return result?.error?.code === 'ETIMEDOUT'
}
