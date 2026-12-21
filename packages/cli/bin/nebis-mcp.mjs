#!/usr/bin/env node
import { parseMcpOptions, serveMcpStdio } from '../src/mcp.mjs'

let options
try {
  options = parseMcpOptions(process.argv.slice(2), process.env)
} catch (err) {
  process.stderr.write(`nebis-mcp: ${err.message}\n`)
  process.exit(2)
}

await serveMcpStdio({
  cwd: process.cwd(),
  defaultScope: options.scope,
  host: options.host,
})
