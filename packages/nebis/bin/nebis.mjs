#!/usr/bin/env node
// The bare name `nebis` is refused by npm as too similar to existing packages
// (`redis`, `tebs`), so the metapackage lives under the scope as
// `@nebis/nebis`. The kernel is @nebis/cli; this package only pins a compatible
// version so `npx @nebis/nebis` works.
import { main } from '@nebis/cli'

main().catch((err) => {
  process.stderr.write(`nebis: ${err?.stack ?? err}\n`)
  process.exit(1)
})
