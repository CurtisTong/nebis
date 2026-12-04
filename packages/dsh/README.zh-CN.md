# @nebis/dsh

[English](README.md) | **简体中文**

nebis 的 DeepSeek Harness 适配器。

DSH 没有 `hooks.json` 这类接口，因此从智能体外部观察轮次结束的唯一方式，就是一个
Cordis 插件。本包就是这个插件。

```bash
npm i -D @nebis/dsh
```

层级 **T1**：插件可能丢事件，钩子则不会丢。只有在产出真实记录之后，`nebis doctor`
才会把 DSH 报告为 live。

在 DSH 0.2.2-rc.5 上实测（该版本里一个真实轮次写出了记录）：

- `agent/turn-stopping` 分发时携带 `{ turn: <number>, signal }`——没有会话 id，也
  没有事件。监听者无法据此总结一个轮次。
- `session/event` 携带 `(session, event)`。每个 `turn/end` 写一次记录，内容取自
  上一个 `turn/end` 以来累积的事件；`session.header.id` 是会话 id，工具失败体现为
  `tool/result` 上的 `data.error`。
- 插件启动内核时把 `cwd` 设为 `$HOME`，因此无论应用从哪个目录启动，记录都会落进
  用户存储库。

插件从不自行解析会话日志：那种格式是 zstd JSONL，不是公开契约。`alwaysRecord: true`
也会计入干净的轮次，因此 `N_TASKS` 指的是任务数，而不只是失败的轮次。如果 `nebis`
不在应用的 PATH 上（DSH 的 shell 是干净的），请把 `command` 与 `commandArgs` 设为
绝对路径——见 `cordis.patch.yml` 里的注释。纯总结器由
`packages/cli/test/plugins.mjs` 按实测的事件形态覆盖。

**它从不阻塞轮次。** 适配器坏掉时只会退化为“没有记录”，绝不会变成“用户的轮次卡住”：
30 秒超时，然后 SIGKILL。这种沉默有代价：装错的安装（`nebis` 不在 PATH、存储库只读、`command` 写错）什么也不记录、什么也不说。设置 `NEBIS_DEBUG=1` 可以让每次失败在 stderr 上输出一行，带上子进程的退出状态与最后一行 stderr。

要求 PATH 上有 `@nebis/cli`（或提供绝对路径的 `command`/`commandArgs`）。它不是依赖项；
插件只启动命令，从不 import 内核。

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
