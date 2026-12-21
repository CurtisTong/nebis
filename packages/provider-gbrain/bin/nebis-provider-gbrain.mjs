#!/usr/bin/env node
/**
 * `nebis-provider-gbrain` — the `@nebis/provider-gbrain` executable that speaks
 * the nebis `remote-provider/v1` stdin/stdout JSON protocol.
 *
 * Configure it where the kernel looks for a remote provider:
 *
 *   export NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"
 *   # or, in config.json: { "REMOTE_PROVIDER": "nebis-provider-gbrain" }
 *   nebis remote provider doctor
 *   nebis remote pull "keyword"
 *   nebis remote publish <proposal-id> --write
 *
 * No network code lives here: the gbrain wrappers (`gbrain-put-smart`,
 * `gbrain-query-smart`) are the only programs that talk to the team server.
 */
import { runProtocol } from '../src/protocol.mjs'

await runProtocol()
