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

## 面板

同一个包还会在 Web UI 里注册一个页面——侧栏一项。页面第一屏先回答问题，再画循环：
**结论卡**告诉你有没有东西在等你、等了多久、现在会被什么挡下；**阶段链**把循环拆成采集 /
反思 / 闸门 / 消费四张卡，每张卡只拆自己内部的比例（四个阶段的单位不同，所以它是一条链，
不是一条越收越窄的漏斗——那种形状会画出数据不支持的比较）；**待处理表**每行给出提案正文、
“现在会怎样”的判定药丸、诊断码和该怎么做的那句话，点一行就在这一行下面展开它的来路。

被拒原因、保留窗口之前、数据覆盖、读不了的文件收在「更多」里；内核版本、修订号、存储库
路径、保留期收在「技术信息」里，并注明“这是一台机器的数据”。待处理是存量、不随窗口清零，
所以它画在阶段链之外的虚线卡片上，而不是链上的一条。

实时不靠推送服务：Host 半身用 `fs.watch` 监视存储库——由插件的 effect 持有，卸载即关闭——
在最后一次变更 150 ms 后把内存里的修订号加一。浏览器轮询 `api/nebis/revision`，它整个回答
就是这个整数；只有整数变了才重新取报告。报告是一次内核启动，所以空转的面板每 1.5 秒只花一个
小 JSON 响应、不起进程；在 99 000 行队列的存储库上，背后的数字耗时 0.12 秒（没有待处理提案）
到 0.19 秒（20 条）。

页面可以合并提案——这是它唯一会写的东西。每一条待处理提案都有**批准**和**拒绝**：点「批准」
先打开摘要（主张、会改什么、背后的证据、将写入的正文、以及将运行的命令），只有那个面板里
才有真正合并的按钮。闸门的代价还在，只是从「没有按钮」换成了「要读一遍」。

它执行的是内核自己的命令：`proposal accept` 走终端同样的风险表、回放闸门和哈希围栏，该拒的
还是拒。页面没有 `--force`、没有回滚、没有批量批准，因此绕不过它自己展示的那个闸门。它打印的
每个值都来自 `nebis report --json` / `nebis trace --json` / `nebis proposal show --json`，
因此不可能与命令本身不一致。

```yaml
- id: nebis-dsh
  name: '@nebis/dsh'
  config:
    command: nebis
    commandArgs: []
    panel:
      enabled: true
      scope: user          # 记录落在用户存储库
      root: null           # 作用域规则不够用时，显式指定存储库根
      timeoutMs: 15000
```

`scope: project` 读项目存储库，而 Host 通常从家目录启动——这一档需要 `root`（或从别处启动的
Host）才有用。替换已安装的副本后，Host 半身要等 DSH 重启才会重新加载；客户端半身在下一次
页面加载时生效。

> 面板两端都是 JS，没有构建步骤：`client.js` 是加载器会要的浏览器模块，`panel.js` 是 Host 侧。
> 两者都不 import 任何 `@deepseek-ai/dsh-client-*` 包——控件在这里自己写，样式只用
> `--dsw-alias-*` token，因为上游基础组件一旦改名，会直接把 slot 条目打空，而不是降级。

要求 PATH 上有 `@nebis/cli`（或提供绝对路径的 `command`/`commandArgs`）。它不是依赖项；
插件只启动命令，从不 import 内核。面板遵守同一条规则：它启动 `nebis report --json`，
自己不算任何东西。

MIT。见[主 README](https://github.com/CurtisTong/nebis#readme)。
