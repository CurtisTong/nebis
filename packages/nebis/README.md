# nebis

**English** | [简体中文](README.zh-CN.md)

`npx @nebis/nebis` entry point.

The bare name `nebis` is refused by npm as too similar to existing packages (`redis`,
`tebs`), so this metapackage lives under the scope. The kernel lives in
`@nebis/cli`. This package exists only to make that invocation work and to pin
a compatible kernel version.

```bash
npx @nebis/nebis init
npx @nebis/nebis doctor
```

Equivalent to:

```bash
npm i -g @nebis/cli
nebis init
```

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
