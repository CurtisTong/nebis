# @nebis/opencode

[English](README.md) | **简体中文**

nebis 的 opencode 适配器。

opencode 不提供阻塞式的轮次结束钩子。一轮以 `session.execution.succeeded`、
`.failed` 或 `.interrupted` 结束，交互式会话随后进入 `session.idle`；本适配器订阅这几类
事件，按轮次去重，每轮产出一条记录——干净的会话也算，这样 `N_TASKS` 统计的就是任务数。
无头模式 `opencode run` 只发出执行生命周期事件，不会发出 `session.idle`，所以单靠
`session.idle` 不够。

OpenCode 2.x 返回累计上下文。适配器在内存中为每个会话保留消息边界，每轮只统计新增的工具失败、
用户纠正和助手消息的 `tokens.in` / `tokens.out`。只要助手此前有过动作，新一轮开头的纠正也能识别。
首次接入或消息边界失效时，适配器从能识别的最近一条用户请求开始统计。

计费要求每条助手消息都有 `providerID`、`modelID` 和 `tokens` 中的 `input`（非缓存输入）、
`cache.read`、`cache.write`、`output`。1.x 从 `info` 读取，2.x 从消息本身读取。
供应商或模型混用、计数不全时省略 `billing`。同轮重复的请求或消息 ID 只计费一次。
单请求有明确请求 ID 时仅保留 SHA-256 摘要。纠正引用只保留分类和摘要。
轮次结束不能推断用户验收和人工耗时。内核逐轮累加带 `usageKind: "turn"` 的用量，包括 2.x 缺少完整账单时的 Token 增量。1.x 仅有 Token 的记录仍按累计快照处理。

执行失败记为 `failed`，中断记为 `aborted`，即使读不到上下文也保留这两个状态。其他情况下，
工具失败记为 `partial`，消息缺失、不可读或为空时记为 `unknown`。1.x 空闲钩子保留原有的
全会话汇总方式，读取失败同样记为 `unknown`。

CLI 和两个插件都把“错了，应该用 pnpm”归为明确纠正，把“以后提交前都要跑 npm test”归为长期偏好。
单独出现的“不对称加密”和“以后再讨论这个”不触发信号。

同一个默认导出同时服务两代插件 API。在 opencode 2.x 上是 `{ id: "nebis", setup }`：
`setup` 用 `event.subscribe({ types: [...] })` 订阅执行开始、结束和空闲事件（负载在 `data.sessionID`），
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

轮次记录超时为 30 秒。设置 `NEBIS_DEBUG=1` 可在记录失败时查看子进程退出状态和最后一行标准错误。

## OpenCode 1.x 可选的任务前召回

在项目中运行 `nebis init`，然后用 `NEBIS_OPENCODE_AUTO_RECALL=1 opencode` 启动，或在插件选项中设置 `autoRecall: true`。显式指定 `false` 优先于环境变量。两者均省略时默认关闭。OpenCode 2.x 的事件订阅尚未确认有发送请求前附加上下文的接口，仍只记录轮次。

1.x 插件通过会话和消息 ID 关联 `chat.message` 与 `experimental.chat.messages.transform`。仅在同一工作目录的主会话中，插件才会将新用户消息的文本经标准输入交给本地 `nebis hook --tool opencode --source plugin`。任务摘要不保存提示原文。插件只向模型请求追加合成的参考文本，宿主模型可能收到这些内容。插件不改写已存消息。宿主不兼容、无命中、发生错误或查询超过 2.5 秒时，保持原请求。该路径已用 1.18.23 运行时代码和隔离测试核对。

要求 PATH 上有 `@nebis/cli`。它不是依赖项；插件只启动命令，从不 import 内核。

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。

明确纠正包含临时限定时，引用使用 `temporary#` 摘要。`nebis corrections --json` 不将这些请求用于长期建议。
