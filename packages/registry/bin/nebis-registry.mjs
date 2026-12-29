#!/usr/bin/env node
import { main } from '../dist/cli.js'

try {
  main()
} catch (err) {
  process.stderr.write(`nebis-registry: ${err?.message ?? err}\n`)
  process.exit(1)
}
