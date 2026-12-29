/**
 * `remote-provider/v1` — the stdin/stdout JSON protocol the nebis kernel uses
 * to talk to an external remote provider.
 *
 * Request (one JSON object on stdin):
 *
 *   { "schema": 1, "action": "detect"|"doctor"|"query"|"listPages"|"verify"|"publish"|"withdraw",
 *     "payload": { ... } }
 *
 * Response: one JSON object on stdout. The kernel (`remote-provider.mjs`) is
 * the reference reader for each action's shape; `docs` in
 * `packages/skill/skills/nebis/references/team-provider.md` are the written
 * contract.
 *
 * This module is the only bridge between that protocol and the gbrain adapter:
 * the adapter itself (`gbrain.mjs`) knows nothing about stdin/stdout, and the
 * kernel knows nothing about gbrain.
 */
import * as gbrain from './gbrain.js'

export const PROTOCOL_SCHEMA = 1

interface ProtocolRequestPayload {
  probe?: boolean
  text?: string
  term?: string
  limit?: number
  proposalId?: string
  bodyHash?: string
  slug?: string
  writtenAfter?: string | null
  body?: string
  type?: string
}

interface ProtocolRequest {
  schema?: number
  action?: string
  payload?: ProtocolRequestPayload
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Answer one protocol request.
 *
 * `env` / `home` are parameters so tests can drive the dispatcher in-process;
 * the CLI bin leaves them at `process.env` / `os.homedir()`.
 */
export function handleRequest(request: unknown, { env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const req: ProtocolRequest = request && typeof request === 'object' ? (request as ProtocolRequest) : {}
  const { action, payload = {} } = req
  const body: ProtocolRequestPayload = payload && typeof payload === 'object' ? payload : {}
  switch (action) {
    case 'detect': {
      const detected = gbrain.detect({ env })
      return {
        ok: detected.available,
        available: detected.available,
        label: detected.label,
        id: detected.id,
        // Generic protocol vocabulary: the kernel's provider list shows these
        // as the publish / query commands, not gbrain's `put` wrapper name.
        wrappers: {
          publish: detected.wrappers.put ?? null,
          query: detected.wrappers.query ?? null,
          configured: {
            publish: detected.wrappers.configured?.put ?? null,
            query: detected.wrappers.configured?.query ?? null,
          },
        },
        routing: detected.routing,
        credentials: detected.credentials,
        capabilities: gbrain.CAPABILITIES,
      }
    }
    case 'doctor': {
      // `probe` defaults to true, like the adapter's own default. The kernel's
      // publish pre-flight always passes false: a write gate must not query.
      return gbrain.doctor({ env, probe: body.probe !== false })
    }
    case 'query':
      return gbrain.query({ env, text: body.text, limit: body.limit })
    case 'listPages':
      return gbrain.listPages({ env, term: body.term, limit: body.limit })
    case 'verify':
      return gbrain.verify({
        env,
        proposalId: body.proposalId,
        bodyHash: body.bodyHash,
        slug: body.slug,
        writtenAfter: body.writtenAfter ?? null,
      })
    case 'publish':
      return gbrain.publish({ env, body: body.body, slug: body.slug, type: body.type })
    case 'withdraw':
      return gbrain.withdraw()
    default:
      return { ok: false, detail: `unsupported action: ${action}` }
  }
}

/** Read one request from `stream`, answer it on `out`, and settle the exit code. */
export async function runProtocol({ stdin = process.stdin, stdout = process.stdout, env = process.env }: {
  stdin?: NodeJS.ReadStream
  stdout?: NodeJS.WriteStream
  env?: NodeJS.ProcessEnv
} = {}) {
  const raw = await new Promise<string>((resolve) => {
    let buffer = ''
    stdin.setEncoding('utf8')
    stdin.on('data', (chunk: string) => {
      buffer += chunk
    })
    stdin.on('end', () => resolve(buffer))
  })
  const text = raw.trim()
  if (text === '') {
    stdout.write(JSON.stringify({ ok: false, detail: 'empty stdin payload' }) + '\n')
    process.exitCode = 1
    return
  }
  let request: unknown
  try {
    request = JSON.parse(text)
  } catch (err: unknown) {
    stdout.write(JSON.stringify({ ok: false, detail: `invalid JSON: ${errorMessage(err)}` }) + '\n')
    process.exitCode = 1
    return
  }
  let response: unknown
  try {
    response = handleRequest(request, { env })
  } catch (err: unknown) {
    response = { ok: false, detail: `provider-gbrain failed: ${errorMessage(err)}` }
  }
  stdout.write(JSON.stringify(response) + '\n')
}
