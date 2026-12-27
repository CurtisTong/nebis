# @nebis/opencode

[English](README.md) | **简体中文**

nebis 的 opencode 适配器（**T1 层级**）。通过调用 `PATH` 中的 `@nebis/cli` 工作（可用 `NEBIS_CMD` / `NEBIS_CMD_ARGS` 覆盖），不直接引入内核代码。

## 安装

```bash
npm i -D @nebis/opencode
```

也可直接在项目根目录运行 `nebis adapters --apply --tool opencode --write` 自动生成插件文件（`.opencode/plugin/nebis.js` 或 `~/.config/opencode/plugin/nebis.js`）。单次记录超时 30 秒，设 `NEBIS_DEBUG=1` 可输出错误详情。

## 工作机制

- **轮次订阅**：同时订阅 `session.execution.succeeded`、`.failed`、`.interrupted` 与 `session.idle`，按轮次去重并每轮写入一条记录（包含无报错轮次）；2.x 中消息列表越过已记录边界（`recordedLength`/`recordedLastKey`）时会重新开始一轮，连续只有 `session.idle` 的轮次也能各记一次。
- **2.x 与 1.x 兼容**：同时支持 opencode 2.x（`{ id: "nebis", setup }`、`event.subscribe`、`session.context`，按消息边界统计增量）与旧版 1.x（`server()`、`session.messages`）。
- **信号与计费**：非零 bash 退出（`status: "completed"` 且 `metadata.exit` 非零）触发 S1；助手动作后的用户纠正触发 S2（如「错了，应该用 pnpm」计为明确纠正、「以后提交前都要跑 npm test」计为长期偏好；含临时限定的使用 `temporary#` 摘要）。宿主注入块（`<skill_content>`、`<skill_resources>`、`<system-reminder>`、定时提醒等）在 S2 识别与召回提示中都会被忽略；问句或否定子句（`What is wrong…?`、`That is not wrong`、`不用重做`）不计 S2，但同一消息的其他子句仍可构成纠正（`这里不用重做，但另一处重做` 计为明确纠正）。当同轮单一模型且 `providerID`、`modelID` 与四项 Token 计数完整时写入 `billing`。
- **2.6.x 无头模式退出**：`opencode run` 在轮次结束后立即关闭服务，可能向插件非 detached 子进程发送 `SIGTERM`，导致异步事件处理里的记录丢失；一次性 `nebis record` 子进程现在以 detached 方式启动，确保记录仍能写入队列。它仍是短生命周期本地进程，保留既有 30 秒超时。已在 opencode 2.6.4 上通过[宿主验证记录](../../docs/testing/product-validation.zh-CN.md)验证。

## OpenCode 1.x 可选任务前召回

在项目中运行 `nebis init`，并设置 `NEBIS_OPENCODE_AUTO_RECALL=1` 或插件选项 `autoRecall: true`（显式 `false` 优先于环境变量）。仅将新增用户文本传给 `nebis hook`（2.5 秒超时），将命中内容以参考文本附加给模型且不修改已存消息。OpenCode 2.x 当前仅支持轮次记录。

MIT。见 [主 README](../../README.zh-CN.md)。
