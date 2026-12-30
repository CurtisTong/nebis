# The team knowledge provider

Nebis owns two knowledge levels — project (`.nebis/`) and personal (`~/.nebis/`).
A wider level (a team, an organisation) is **not** built in: publishing,
approval, release state, revocation and analytics belong to a registry, not to a
file store that must work offline. What the kernel reserves is the boundary.

This file is the contract. A team system that produces the directory described
here gives its members skills with no change to the kernel.

## What the kernel reads

A team source is a directory with one manifest and the same skill shape a store
uses:

```text
<team dir>/
  nebis-team.json           # required; marks the directory as a team source (+ optional policy)
  assets/                   # published memory/skill pages + index.json (managed by directory provider)
  skills/
    <name>/
      SKILL.md              # required for each skill
```

Nothing else in the directory is read. There is no `memory.jsonl` at this level:
claims are personal or project experience, and a team that wants to publish a
rule should publish it as a skill.

## Where it is configured

| Setting | Wins | Example |
|---|---|---|
| `NEBIS_TEAM_DIR` (environment) | first | `/srv/nebis/team` |
| `TEAM_DIR` (project or user `config.json`) | second | `~/team-knowledge` |
| `NEBIS_REMOTE_DIR` (environment, if root or parent of `assets/` has `nebis-team.json`) | third | `/srv/nebis/team` |

`~/` is expanded; a relative path resolves against the working directory. With
neither set, the team level does not exist and every command behaves exactly as
before.

## The manifest

```json
{
  "schema": 1,
  "id": "platform",
  "name": "Platform Team",
  "version": "2026.12",
  "publishedAt": "2026-12-01T00:00:00Z",
  "provider": "git+https://example.internal/team-knowledge",
  "description": "Rules the platform team maintains."
}
```

| Field | Required | Meaning |
|---|---|---|
| `schema` | yes | exactly `1`; a number the kernel does not know makes the source unusable, it does not guess |
| `id` | yes | stable identifier, one per team source |
| `name` | yes | what `nebis doctor` and `nebis skills` print |
| `version` | no | the provider's version string; compared only for versioned revocation matching |
| `publishedAt` | no | ISO timestamp, exposed by `doctor`/`export`/`validate` and bound into the release digest/signature when present (legacy manifests without it still verify) |
| `provider` | no | where the directory comes from, for a human reading `doctor` |
| `description` | no | one line, informational |
| `skills` | no | per-skill governance: `{ "<name>": { "status": "published" \| "deprecated" \| "revoked", "reason": "…", "since": "…", "revokedAt": "…", "version": "…", "sha256": "…", "packageDigest": "sha256:…" } }` |
| `revokedVersions` / `tombstones` | no | optional arrays of revoked-version tombstones (`name`, `version`, `sha256`, `packageDigest`, `reason`, `revokedAt`/`since`) preserved across same-name republishes |
| `policy` | no | team security & publish policy (`replay.requireIsolation`, `replay.requireImageDigest`, `autoMergeMemoryAdd`, `publish.{enabled,allowSkills,denyProjects,slugPrefix}`, optional `skills.{requireDigest,requireMandatoryDigest,requireSignature,trustedPublicKeys,verification,verificationRules}`). When omitted in team mode, strict defaults apply (fail-closed); unknown or invalid keys inside `policy` invalidate the manifest and override/block local `config.json` switches. |
| `extends` | no | optional array (≤4) of relative parent team paths; parent mandatory/revoked policy propagates downward, parent security policy can only tighten, and when both parent and child pin `trustedPublicKeys` only the intersection remains. |
| `digest` | no | registry release digest; required when `policy.skills.requireSignature: true`. The kernel recomputes it from the manifest (including skill bodies' hashes) before trusting `nebis-team.sig`; a stale digest left after editing the manifest fails closed. |

Unknown top-level fields outside `policy` are ignored so providers can add their
own metadata without breaking older kernels; inside `policy`, unknown or invalid
fields fail closed. A directory without the manifest is **not** a team source —
otherwise pointing `TEAM_DIR` at the wrong checkout would silently promote
scratch work.

## What each skill must satisfy

The same rules a store skill has, because the content is read-only input from
outside this machine:

- the directory name is a valid skill name (lowercase letters, digits, hyphens,
  max 64);
- `SKILL.md` exists and is at most 256 KiB, valid UTF-8;
- frontmatter parses and its `name` equals the directory name;
- no unresolved git merge markers outside fenced code blocks.

A skill that fails is skipped and named by `doctor`; it does not invalidate the
rest of the source. A bad **manifest** does: the kernel cannot tell what the
directory is, so it reads no skills from it.

## Withdrawal and deprecation

The `skills` map is how a provider changes its mind about a skill it published:

| Status | The kernel |
|---|---|
| `published` (default) | loads it, exports it |
| `deprecated` | still loads it; `doctor` names it and the reason, and export keeps the link |
| `revoked` | does not load it; `export --write` removes managed links/copies made while it was published, `doctor` reports stale links/copies/packs, and export/pack returns a refusal (exit `3`, ledger `ok:false`, non-admit `admissionResult`) while stale cleanup still runs |

A revoked skill that is still on disk is not loaded on the next load/export.
That boundary is **next load/export or a new session**, not immediate runtime
withdrawal: a running agent may retain a `SKILL.md` it already loaded, and host
copies uploaded/copied earlier are not recalled automatically. After cleanup,
reload the host (or start a new session) so it picks up the change;
`runtimeConformance` stays `unobserved`.

Revocations are versioned: an entry with `version`/`sha256`/`packageDigest`
only blocks that exact version/digest (and stays in `revokedVersions` after a
newer same-name version is published), while a name-level `revoked` entry
without version/digest blocks the whole name. A parent team's name-level
revocation blocks a child's explicit `published` override; a parent versioned
tombstone only blocks the matching version/digest. A skill name in the map that
does not exist is ignored; a status the kernel does not recognise is a manifest
problem and makes the source unusable — guessing would either keep a withdrawn
rule or drop a published one.

That is the whole governance surface. Approval trails, release channels,
per-project assignment, expiry and usage analytics belong to the registry that
produces the directory, and this map is how its decisions reach the kernel.

### Offline Ed25519 signatures

When `policy.skills.requireSignature` is `true`, the team directory may carry a
`nebis-team.sig` produced by `nebis-registry sign`:

```json
{ "schema": 1, "algorithm": "ed25519", "keyId": "…", "id": "platform",
  "version": "1.2.0", "digest": "<release digest>", "signature": "<base64>",
  "signedAt": "…", "provenance": { "publisher": "…", "approver": "…" } }
```

The kernel verifies the signature over `nebis-team/v1:<id>:<version>:<digest>`
using **only** the PEM public keys in `policy.skills.trustedPublicKeys` (a local
`NEBIS_TEAM_PUBLIC_KEY` environment variable is ignored). It re-computes the
release digest from the manifest (including `publishedAt` when present and
revocation metadata) instead of trusting the `digest` field, so any
manifest/skill/policy edit invalidates the old signature until re-signed; legacy
manifests without `publishedAt` still verify. Missing signature, no trusted key,
digest mismatch and signature failure all fail closed
(`signature-missing` / `signature-untrusted` / `signature-invalid`). When the
source or its signature is unavailable, locally cached revocations from the last
successful load are still used for stale-link scanning and a
`team-source-unavailable` warning is reported.
`publisher`/`approver` are optional provenance metadata, not an identity/RBAC
approval gate.

## Precedence

```text
project  >  team  >  personal  >  builtin
```

`nebis skills` lists every level and marks the shadowed copies
(`(shadowed by project — this copy is not loaded)`). `nebis export --write`
links one copy per name: the project's, else the team's, else the personal one.
When the project shadows a team skill, the export plan for the project copy says
`shadows the team copy`.

The team level is consumed where the project is. `nebis export --scope user`
is the developer's personal view and does not pull team skills, but when a team
source is configured it still runs the same team admission preflight: a local
user/project skill whose name collides with a team-revoked or team-denied skill
is refused (`ERR_SKILL_ADMISSION`) instead of silently
bypassing the team decision, and `nebis recall` does not surface it.

## Read-only, always

No command writes into the team directory: `--scope team` is refused by every
write command, and `nebis export` only creates links that point *at* it. The
kernel's own test asserts that a full export leaves the source unchanged.

If a team skill disappears from the source between two exports, the link points
at nothing. `doctor` reports it (`team links that point at a skill the source no
longer publishes`) and `nebis export --write` prunes it, because the link
resolves inside the configured source root. The kernel still does not guess about
links that point anywhere else — those are yours or another tool's.

Revoked artifacts are tracked locally: managed host exports are recorded in the
store's host manifest, snapshots are content-addressed as `sha256-<hex>` (legacy
`sha256:<hex>` directories are still read), revoked snapshots get a local
revocation marker/tombstone so a manifest rollback cannot reactivate them, and
pack manifests embed the revocation snapshot, timestamps and a self-digest for
offline reading. Host copies are only removed when recorded as managed and their
digest still matches; unmanaged copies are reported as `host-copy-unmanaged` and
never deleted. Offline/copied packs can only say “may be stale” because their
embedded snapshot is from generation time; verify against the current team
source when online. `gc` preserves snapshots still referenced by active links or
managed exports and prunes unreferenced ones.

## A reference implementation

`@nebis/registry` does exactly this: `plan` and `publish` read several project
stores, publish a skill only when two or more arrived at the same body, report
disagreements as conflicts instead of picking one, carry a human's `deprecated`
and `revoked` decisions across republishes, and write the manifest last. It is a
starting point, not the only shape — anything that produces the directory below
is a valid provider.

## Publishing, safely

The kernel reads the directory while people work. A provider that replaces files
in place can be read half-written — in particular, write the **manifest last**
when publishing a new version, or publish to a fresh directory and rename it into
place. The kernel validates what it reads, so a torn skill is skipped and named,
but it cannot reconstruct an intent it never saw.

A provider that needs atomicity, signing, approval trails, per-project
assignment or usage analytics should keep that state in its own system and
publish only the resulting directory. That is the interface this level was
reserved for.

## External remote provider (`NEBIS_REMOTE_PROVIDER`)

For hosted team backends (Git PR bots, wikis, internal knowledge bases) used by
`nebis remote pull` / `nebis remote provider` / `nebis remote publish`, point
`NEBIS_REMOTE_PROVIDER` (or `REMOTE_PROVIDER` in `config.json`) at any
executable script. The kernel communicates strictly over stdin/stdout JSON and
never makes network calls of its own:

```json
{ "schema": 1, "action": "detect|doctor|query|listPages|verify|publish|withdraw", "payload": {} }
```

The wrapper returns a single JSON object on stdout (e.g. `{ "ok": true, "checks": [...] }`
for `doctor`, or `{ "ok": true, "teamSeen": true, "hits": [...] }` for `query`).

With neither `NEBIS_REMOTE_PROVIDER` nor `REMOTE_PROVIDER` set there is no remote
provider: `resolveRemoteProvider()` is `null`, `nebis remote provider list` is
empty, and the commands that need one (`pull`, `publish all --write`, `publish <id> --write`, `remote
provider doctor`) say “no remote provider configured”. The kernel has no
built-in backend. The former built-in gbrain adapter is now the separate package
[`@nebis/provider-gbrain`](../../../../../packages/provider-gbrain/README.md),
which speaks this protocol; configure it like any other provider:

```bash
export NEBIS_REMOTE_PROVIDER="$(command -v nebis-provider-gbrain)"
nebis remote provider doctor
```

Two optional response fields carry information the kernel must not hardcode:

- `publish` may return `terminalRefusal: "<code>"` with a human `reason` when the
  same body will meet the same refusal on every retry. The kernel parks the job
  as `needs-review` (`wrapper-refused(<code>): <reason>`) instead of retrying it.
  The gbrain provider returns this for its wrapper's `revision_required` refusal.
- `verify` may return `consulted: false` when the remote was not actually asked
  (for example the team query was not routed). The kernel then records the miss
  as `team-not-consulted`, not as evidence that the page is absent.
