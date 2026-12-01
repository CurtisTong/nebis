#!/usr/bin/env node
import { main } from '../src/cli.mjs'

/**
 * A closed pipe is not a failure.
 *
 * `nebis proposal show | head` is a normal thing to type; without this, node
 * raises EPIPE on the next write and the whole command dies with a stack trace
 * over output the reader had already chosen to stop reading.
 */
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0)
    throw err
  })
}

main().catch((err) => {
  if (err?.code === 'EPIPE') process.exit(0)
  process.stderr.write(`nebis: ${err?.stack ?? err}\n`)
  process.exit(1)
})
