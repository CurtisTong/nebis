# nebis

**English** | [简体中文](README.zh-CN.md)

`npx nebis` entry point.

`npx nebis` resolves a package literally named `nebis`; the kernel lives in
`@nebis/cli`. This package exists only to make that invocation work and to pin
a compatible kernel version.

```bash
npx nebis init
npx nebis doctor
```

Equivalent to:

```bash
npm i -g @nebis/cli
nebis init
```

MIT. See the [main README](https://github.com/CurtisTong/nebis#readme).
