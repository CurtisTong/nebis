# @nebis/opencode

[English](README.md) | **简体中文**

nebis 的 opencode 适配器。

opencode 不提供轮次结束钩子。最接近的是 `session.idle` 事件，因此本适配器监听它，
并为每个空闲会话产出一条记录——干净的会话也算，这样 `N_TASKS` 统计的就是任务数。

助手消息带有 `info.tokens`，因此对本适配器来说，记录里的 `tokens.in` / `tokens.out`
是真实的——`nebis status` 会把它们加总起来。

已针对 opencode 1.19.6 验证。适配器依赖三条宿主事实：`Plugin` 是异步的并返回
`Hooks`；`session.messages({ path: { id } })` 返回 `{ data: [{ info, parts }] }`；
失败的 bash 调用是 `status: "completed"` 加 `metadata.exit`，所以是退出码非零触发
S1（`status: "error"` 表示工具被抛出或被拒绝）。内核不在 PATH 上时，可用
`NEBIS_CMD` / `NEBIS_CMD_ARGS` 覆盖命令。纯总结器由
`packages/cli/test/plugins.mjs` 覆盖。

```bash
npm i -D @nebis/opencode
```

然后从 `.opencode/plugin/nebis.js` 引用它，或把它安装到
`~/.config/opencode/plugin/`。

层级 **T1**：不存在轮次结束钩子，因此反思由空闲事件或外部调度器触发。

**它从不阻塞会话。** 适配器坏掉时只会退化为“没有记录”：30 秒超时，然后 SIGKILL。这种沉默有代价：装错的安装（`nebis` 不在 PATH、存储库只读）什么也不记录、什么也不说。设置 `NEBIS_DEBUG=1` 可以让每次失败在 stderr 上输出一行，带上子进程的退出状态与最后一行 stderr。

要求 PATH 上有 `@nebis/cli`。它不是依赖项；插件只启动命令，从不 import 内核。

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
