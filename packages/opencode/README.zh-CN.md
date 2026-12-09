# @nebis/opencode

[English](README.md) | **简体中文**

nebis 的 opencode 适配器。

opencode 不提供阻塞式的轮次结束钩子。一轮以 `session.execution.succeeded`、
`.failed` 或 `.interrupted` 结束，交互式会话随后进入 `session.idle`；本适配器订阅这几类
事件，按轮次去重，每轮产出一条记录——干净的会话也算，这样 `N_TASKS` 统计的就是任务数。
无头模式 `opencode run` 只发出执行生命周期事件，不会发出 `session.idle`，所以单靠
`session.idle` 不够。

助手消息带有 `tokens`，因此对本适配器来说，记录里的 `tokens.in` / `tokens.out`
是真实的——`nebis status` 会把它们加总起来。

同一个默认导出同时服务两代插件 API。在 opencode 2.x 上是 `{ id: "nebis", setup }`：
`setup` 用 `event.subscribe({ types: ["session.idle"] })` 订阅（负载在 `data.sessionID`），
并用 `session.context({ sessionID })` 读取消息——2.x 的记录是扁平的：用户消息是
`{ type: "user", text }`，助手消息是 `{ type: "assistant", content, tokens }`。
在 opencode 1.x 上它还提供 `server()`，返回旧的 `event` 钩子，并用
`session.messages({ path: { id } })` 读取 `{ data: [{ info, parts }] }`；这条路径仅为
兼容保留，未再在 1.x 宿主上复测。两种消息形状都接受。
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
