# nebis

[English](README.md) | **简体中文**

`npx @nebis/nebis` 入口。

裸名 `nebis` 被 npm 以“与既有包过于相似”（`redis`、`tebs`）为由拒绝，所以本元包放在 scope 下。内核位于 `@nebis/cli`。本包的存在只是
为了让这种调用方式可用，并固定一个兼容的内核版本。

```bash
npx @nebis/nebis init
npx @nebis/nebis doctor
```

等价于：

```bash
npm i -g @nebis/cli
nebis init
```

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
