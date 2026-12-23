# @nebis/provider-gbrain

**English** | [简体中文](README.zh-CN.md)

The gbrain remote provider for [nebis](../../README.md). It adapts the platform's
`gbrain-put-smart` / `gbrain-query-smart` wrappers to the
`remote-provider/v1` stdin/stdout JSON protocol, so the nebis kernel can publish
to and read from a gbrain team brain without importing any gbrain code.

This package is **separate from `@nebis/cli`**: the kernel has no built-in remote
backend and does not depend on this package. It can be installed, replaced or
left out independently.

## Install and configure

```bash
npm install -g @nebis/provider-gbrain
export NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"
nebis remote provider list
nebis remote provider doctor
```

The same executable is the whole entry point: it reads one JSON request from
stdin and writes one JSON response to stdout, which is exactly what
`NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER` expects. If `nebis-provider-gbrain`
is on `PATH`, `NEBIS_REMOTE_PROVIDER=nebis-provider-gbrain` also works. The
config file alternative is `"REMOTE_PROVIDER": "nebis-provider-gbrain"` in
`~/.nebis/config.json` or `<repo>/.nebis/config.json`.

`remote-provider/v1` has one external slot, so the kernel lists this provider
under the id `custom`:

```bash
nebis remote provider doctor custom
nebis remote pull "keyword"
nebis remote publish <proposal-id> --write
```

## What it needs on the machine

The provider is the only part that knows gbrain's files and wrappers; the kernel
just speaks JSON to it. It shells out to:

| Piece | Where |
|---|---|
| put wrapper | `~/.local/bin/gbrain-put-smart.sh`, `NEBIS_GBRAIN_PUT`, or `gbrain-put-smart` on `PATH` |
| query wrapper | `~/.local/bin/gbrain-query-smart.sh`, `NEBIS_GBRAIN_QUERY`, or `gbrain-query-smart` on `PATH` |
| team routing | `~/.gbrain/team-routing.yaml` |
| user-bound token cache | `~/.gbrain/oauth-token-cache.json` |
| personal-brain CLI | `gbrain` on `PATH`, or `GBRAIN_BIN` |

It never installs wrappers, never registers a member and never runs a login flow.
Run the platform's own installer (`setup-team-gbrain`) and
`gbrain-oauth-helper.py ensure-login` for that; `nebis remote provider doctor`
only reports what it finds and how to fix it. The provider itself opens no
socket — the platform wrappers are the only programs that talk to the team
server.

## Protocol actions

`bin/nebis-provider-gbrain.mjs` implements every `remote-provider/v1` action:

| Action | Behaviour |
|---|---|
| `detect` | whether both wrappers, routing and credentials are present |
| `doctor` | read-only checks with fixes; `probe: false` skips the team query |
| `query` | team search through `gbrain-query-smart`; `ok`/`teamSeen`/`hits` |
| `listPages` | recent pages through `gbrain-query-smart --list` (no body) |
| `verify` | read-back verification of a proposal id + body hash: `verified` / `conflict` / `missing` / `unchecked` / `unreachable` |
| `publish` | one `gbrain-put-smart --slug <slug> --type <type>` run with the body on stdin |
| `withdraw` | reports that the wrapper has no delete path (a person removes the page) |

The publish result may carry `terminalRefusal: "revision_required"` and a human
`reason` when the wrapper prints a `revision_required` refusal. The kernel parks
such a job as `needs-review` instead of retrying it, and never parses gbrain's
stderr itself. Verification also reports `consulted: false` when the team query
was not routed to the team.

`publish` pins `GBS_POLICY=mandatory_dual` (unless already set) and still never
treats a zero exit code as proof: the kernel verifies by reading the page back.
`listPages` has no body, so a recent-page listing is never reported as
`verified`: it can only be a clue to retry or review, never proof that this
proposal's marker and hash are on the page.

## Migration from the built-in adapter (0.7.x)

Before 0.7.x the gbrain adapter lived inside `@nebis/cli` (`packages/cli/src/gbrain.mjs`)
and was the default when no provider was configured. That file is gone and the
kernel no longer mentions gbrain:

- **No default.** With neither `NEBIS_REMOTE_PROVIDER` nor `REMOTE_PROVIDER`
  set, `resolveRemoteProvider()` is `null`; `nebis pull`, `nebis publish all --write`,
  `nebis publish <id> --write` and `nebis remote provider doctor` stop with “no remote provider configured”.
  `nebis publish plan` / `nebis publish status` stay local and report
  `provider: null`.
- **Install this package and point the kernel at it** with
  `NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"` (or the config
  key `REMOTE_PROVIDER`). `nebis remote provider list` then lists exactly one
  provider, `custom`.
- **Existing job files keep working.** A job written by the old built-in adapter
  records `provider: "gbrain"`; jobs written after the migration record the
  resolved provider id (`custom`). `provider` is descriptive — job integrity and
  retry do not depend on it — and old verified jobs are re-checked through the
  configured provider before they are trusted again.
- **Behaviour that moved with the adapter:** the doctor checks
  (`put-wrapper`, `query-wrapper`, `routing-file`, `oauth-token`,
  `personal-cli`, `team-query`), `revision_required` → `needs-review` with the
  `gbrain delete <slug>` hint, the read-back verification states, and the
  `NEBIS_GBRAIN_PUT` / `NEBIS_GBRAIN_QUERY` / `GBRAIN_BIN` overrides.
- **Docs that still name gbrain** are migration notes or the platform's own
  measurement records (for example `docs/archive/team-knowledge-publish.md`).

## Tests

The package's own tests cover the adapter contract (wrapper stdout parsing,
routing/token cache, doctor, terminal refusals) and the protocol executable:

```bash
node --test packages/provider-gbrain/test/adapter.mjs packages/provider-gbrain/test/protocol.mjs
```

They also run as part of the repository's `npm test`. `test/support/team-stub.mjs`
is a manual, non-network-wire stand-in for the gbrain team server used for
real-wrapper contract runs.

MIT. See [the main README](../../README.md).
