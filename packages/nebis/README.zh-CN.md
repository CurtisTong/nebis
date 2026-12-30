# nebis

[English](README.md) | **简体中文**

`npx @nebis/nebis` 入口 —— **nebis** 是 Agent Skills / Rules 的本地、可审计安全供应链与复核闸门。

裸名 `nebis` 被 npm 以“与既有包过于相似”（`redis`、`tebs`）为由拒绝，所以本元包放在 scope 下。离线内核位于 `@nebis/cli`，本包仅用于提供 `npx @nebis/nebis` 调用入口并锁定兼容的内核版本。

无需安装即可体验离线闭环：

```bash
npx @nebis/nebis demo --locale zh
```

初始化项目：

```bash
npx @nebis/nebis --version
npx @nebis/nebis init
```

`npx` 只对本次进程生效：宿主 shell 之后找不到 `nebis`，因此宿主钩子必须显式传入 `--command` 并加 `--write`：

```bash
npx @nebis/nebis adapters --apply --tool claude-code --scope project --command "npx -y @nebis/cli hook --tool claude-code" --write
```

需要长期使用时请全局安装内核：

```bash
npm i -g @nebis/cli
nebis init
nebis setup --tool claude-code --write
```

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
