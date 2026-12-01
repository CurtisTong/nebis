#!/usr/bin/env node
import { main } from '../src/cli.mjs'

main().catch((err) => {
  process.stderr.write(`nebis: ${err?.stack ?? err}\n`)
  process.exit(1)
})
