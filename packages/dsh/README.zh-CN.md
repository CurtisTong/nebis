# @nebis/dsh

[English](README.md) | **简体中文**

nebis 的 DeepSeek Harness（DSH）Cordis 适配器：负责采集轮次信号、追踪技能读取、可选的任务前召回以及 Web UI 侧边栏面板。依赖 `PATH` 中的 `@nebis/cli`（或配置绝对路径 `command`）。

## 安装与配置

```bash
npm i -D @nebis/dsh
```

在 `cordis.patch.yml` 中注册（修改后需重载配置；更新已安装包需重启 DSH）：

```yaml
- id: nebis-dsh
  name: '@nebis/dsh'
  config:
    command: nebis
    commandArgs: []
    autoRecall: false          # 运行 `nebis init --scope user` 后可设为 true
    panel:
      enabled: true
      scope: user              # 面板查看与审阅/写回使用的库；采集与召回固定使用 user 库
      root: null
      ledger: null             # 可选，指向已生成的 `nebis.ledger` JSON 文件
      # cwd: /absolute/path/to/project
      timeoutMs: 15000
```

## 采集与召回机制

- **轮次采集（能力层级 H1）**：监听 `session/event`（`turn/end`），将存储写入 `$HOME`（个人库）并记录会话工作目录作为项目归属；在路由和计数字段完整时按消息累加 `billing`/`usage`（`alwaysRecord` 默认 false，只保留信号、计费与验收轮次；设为 true 才把无信号干净轮次计入 `N_TASKS`）。默认超时 30 秒（`recordTimeoutMs` 上限 30000 ms）；设置 `NEBIS_DEBUG=1` 可查看失败日志。
- **技能读取追踪**：当模型成功调用 `skill` 工具或用户直接触发技能（`source.kind: "skill-invocation"`）时，调用 `nebis usage skill ... --any-scope --tool <id> --source plugin` 记录读取；设 `usage: false` 可关闭。
- **可选任务前召回（`autoRecall: true`）**：根智能体第 1 步将用户文本（`source.kind: "user"`）传给本地 `nebis hook`（2.5 秒超时）；插件附加的 `nebis-dsh` 参考消息不计入用户纠正。采集与召回都固定在 user 库，`panel.scope` 决定面板查看、审阅与写回提案使用哪个库。若要让项目作用域会话召回已晋升的用户记忆，在项目配置中设置 `RECALL_SOURCES: ["user"]`。
- **中文反馈识别**：与 CLI 及 OpenCode 适配器一致，识别明确纠正（如「错了，应该用 pnpm」）与长期偏好（如「以后提交前都要跑 npm test」）。

## 面板功能

从 Web UI 侧边栏打开（由 `client.js` 与 `dist/panel.js` 驱动，可见时轮询 `/api/nebis/revision`）：

- **资产库（默认）**：与独立 AI 资产库页共用同一份 `nebis ui --json` 数据模型，在宿主插槽内以 React 视图呈现。包含摘要卡（已沉淀资产、近 30 天复用、待沉淀线索、核验依据）、**我的资产**（场景/类型筛选与搜索）、**待沉淀**（收进线索、编辑草稿、收进资产库或拒绝）和**团队与流转**（可推荐资产、团队目录、管理者审计）。收进走 `nebis import --draft --write`，只生成待审提案；采纳提案仍先打开完整摘要，再走原有的确认动作。摘要卡里的「近 30 天复用」只计单条资产的复用；生成的 `nebis-memory` 整包读取单列并标明不计入复用。点「待沉淀线索」直接进入待沉淀页签；筛选条会显示当前结果数、提供「清除筛选」，没有匹配时说明是筛选所致。
- **Inbox（收件箱）**：显示连接状态、本轮回执及待审提案；底层调用 `nebis proposal accept` / `reject`（不提供 `--force` 或批量合入）。
- **Knowledge（知识）**：包含经验检索、**Knowledge impact**（30 天曝光/读取/采纳/复发与治理建议）、**Repeated corrections**（重复纠正归类与跟进）及 **Source lookup**（`nebis trace` 链路追踪）。
- **Activity（活动）**：展示 **Reflect now**（以及新安装默认开启的 **Fully automatic** 全自动模式，默认每日最多 3 次；瞬时失败自动退避重试，达到连续失败上限后等待 6 小时而不永久暂停）、可撤销记忆的 **Undo**、近期决策、漏斗概览及可选 **Team ledger**（当 `panel.ledger` 指向 `nebis.ledger` 文件时）。可随时暂停或切回人工审阅。复盘失败时问题卡直接提供**切回人工审阅**与**立即复盘**；手动尝试会保留本窗口的本次读取回执，显式切回全自动后可续接该批次，不再直接按 stale 暂停。

说明：
- **版本策略**：`@nebis/dsh` 按 RFC-0002 V1 采用独立 SemVer，与 `@nebis/cli` 版本不同本身不是问题；只有 CLI 比插件旧（可能缺少插件调用的命令）时，收件箱与状态栏才提示升级 CLI。
- **与通用资产页的关系**：侧边栏的资产库直接读取 `nebis ui --json`（宿主按修订号与语言缓存），不另立一套资产、核验档位或复用次数的定义；Inbox / Knowledge / Activity 继续保留以兼容既有审阅与回执流程。跨宿主或面向职能同事展示时，仍可运行 `nebis ui --write`（离线只读）或 `nebis-ui`（`packages/cli/ui/server.mjs`，本机 `127.0.0.1` 写回模式）。

MIT。见 [主 README](../../README.zh-CN.md)。
