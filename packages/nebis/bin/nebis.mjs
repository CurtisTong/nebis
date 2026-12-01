#!/usr/bin/env node
// `npx nebis` resolves a package literally named `nebis`. The kernel lives in
// @nebis/cli, so this metapackage exists only to make that invocation work.
import { main } from '@nebis/cli'

main().catch((err) => {
  process.stderr.write(`nebis: ${err?.stack ?? err}\n`)
  process.exit(1)
})
