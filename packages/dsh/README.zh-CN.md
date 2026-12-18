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
      scope: user              # 或 project（若 DSH 从 $HOME 启动则需填 `root`）
      root: null
      ledger: null             # 可选，指向 `nebis-ledger merge --out` 输出文件
      # cwd: /absolute/path/to/project
      timeoutMs: 15000
```

## 采集与召回机制

- **轮次采集（T1 层级）**：监听 `session/event`（`turn/end`），将存储写入 `$HOME`（个人库）并记录会话工作目录作为项目归属；在路由和计数字段完整时按消息累加 `billing`/`usage`（`alwaysRecord: true` 时也记录无报错轮次）。默认超时 30 秒（`recordTimeoutMs` 上限 30000 ms）；设置 `NEBIS_DEBUG=1` 可查看失败日志。
- **技能读取追踪**：当模型成功调用 `skill` 工具或用户直接触发技能（`source.kind: "skill-invocation"`）时，调用 `nebis usage skill ... --any-scope --tool <id> --source plugin` 记录读取；设 `usage: false` 可关闭。
- **可选任务前召回（`autoRecall: true`）**：根智能体第 1 步将用户文本（`source.kind: "user"`）传给本地 `nebis hook`（2.5 秒超时）；插件附加的 `nebis-dsh` 参考消息不计入用户纠正。
- **中文反馈识别**：与 CLI 及 OpenCode 适配器一致，识别明确纠正（如「错了，应该用 pnpm」）与长期偏好（如「以后提交前都要跑 npm test」）。

## 面板功能

从 Web UI 侧边栏打开（由 `client.js` 与 `panel.js` 驱动，可见时轮询 `/api/nebis/revision`）：

- **Inbox（收件箱）**：显示连接状态、本轮回执、待验收任务（5 分钟内唯一匹配可直接点 **Review this delivery**，否则走手动列表）及待审提案；底层调用 `nebis feedback` 与 `nebis proposal accept`（不提供 `--force` 或批量合入）。
- **Knowledge（知识）**：包含经验检索、**Knowledge impact**（30 天曝光/读取/采纳/复发与治理建议）、**Repeated corrections**（重复纠正归类与跟进）及 **Source lookup**（`nebis trace` 链路追踪）。
- **Activity（活动）**：展示复盘用量、**Reflect now**（以及默认关闭的 **Fully automatic** 全自动模式，默认每日最多 3 次、连续失败 2 次自动暂停）、可撤销记忆的 **Undo**、近期决策、漏斗概览及可选 **Team ledger**。

说明：
- **实验抽样**：同一用户每个自然日最多主动弹出 1 次验收提示，且仅向实验各组 20% 抽样任务展示。
- **版本匹配**：请保持 `@nebis/dsh` 与 `@nebis/cli` 版本一致（`0.6.1`），版本不一致时收件箱与状态栏会提示升级。
- **与通用资产页的关系**：当前侧边栏保留 Inbox / Knowledge / Activity 以兼容既有验收与回执流程；如需跨宿主或面向职能同事展示，可直接运行 `nebis ui --write`（离线只读）或 `node packages/cli/ui/server.mjs`（本机 `127.0.0.1` 写回模式），后续版本将逐步复用同一套 `nebis ui` 数据模型（`nebis ui --json`）。

MIT。见 [主 README](../../README.zh-CN.md)。
