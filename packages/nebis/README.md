# nebis

**English** | [简体中文](README.zh-CN.md)

`npx @nebis/nebis` entry point for **nebis** — the local, auditable security supply-chain and verification gate for Agent Skills and rules.

The bare name `nebis` is refused by npm as too similar to existing packages (`redis`,
`tebs`), so this metapackage lives under the scope. The offline kernel lives in
`@nebis/cli`; this package exists only to make `npx @nebis/nebis` work and pin
a compatible kernel version.

Try the offline loop without installing anything:

```bash
npx @nebis/nebis demo --locale en
```

Initialize a project:

```bash
npx @nebis/nebis --version
npx @nebis/nebis init
```

`npx` is temporary: the host shell cannot resolve `nebis` later, so host hooks
need an explicit `--command` and `--write`:

```bash
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code" --write
```

For global use, install the kernel instead:

```bash
npm i -g @nebis/cli
nebis init
nebis setup --tool claude-code --write
```

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
