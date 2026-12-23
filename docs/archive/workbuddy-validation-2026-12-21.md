# WorkBuddy 5.13.2 实机验证记录

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

- **日期**：2026-12-21
- **宿主**：WorkBuddy 桌面包 **5.13.2**（macOS）
- **内核**：仓库源码 `node packages/cli/bin/nebis.mjs`
- **结论**：`VERIFICATION.workbuddy` 四层（schema / runtime / events / e2e）均通过；配置路径、首次信任、技能上传流程均按生成结果实机确认。

## 验证步骤与结果

1. **配置写入与 schema**
   - `nebis adapters --apply --tool workbuddy --write` 生成 `~/.workbuddy/mcp.json`，只含 `mcpServers.nebis`（绝对 Node 路径 + `nebis.mjs mcp --scope user --host workbuddy`）。
   - WorkBuddy「插件 → MCP 服务器 → 配置 MCP」显示的配置文件路径与生成路径一致；「我的 MCP」识别到 `nebis`，首次连接点击「信任」后状态为绿色，显示 **3/3 个工具已启用**：`recall`、`capture`、`list_assets`。
2. **runtime / events**
   - 在 WorkBuddy 新任务中让模型调用 `recall` 与 `capture(write: true)`；待审提案写入 `~/.nebis/proposals/pending/`，队列记录为 `tool: "workbuddy"`、`source: "agent"`，`cwd` 位于 WorkBuddy 任务目录。
   - `nebis doctor --json` 的 WorkBuddy 行从 `configured-mcp-awaiting-use` 变为 `live`，`recorded: 1`，`defects.mcpConfigInvalid: []`。
3. **接受、导出与上传**
   - `nebis proposal accept <id> --scope user --force --no-export` 后运行 `nebis export --pack workbuddy --write`，生成 `nebis-workbuddy.zip`、`nebis-memory.zip` 与 `workbuddy-project-instruction.md`。
   - 在 WorkBuddy「插件 → 技能 → 添加技能 → 上传技能」拖拽上传两个 zip：安全扫描显示「未检出风险行为」，安装后位于 `~/.workbuddy/skills/nebis-workbuddy/` 与 `~/.workbuddy/skills/nebis-memory/`（保留 `references/`）。
4. **下一任务召回（e2e）**
   - 新任务中模型通过 Skill 工具读取 `nebis-memory` 全文并看到刚接受的规则；随后 `recall` 查询「报价」命中该记忆（`hits[0]` 返回 `scope: user`、`text` 含规则原文）。
   - 实机同时发现并修复：WorkBuddy 任务工作目录在 `~/WorkBuddy/<时间戳>` 下没有仓库标记，用户作用域记忆被打上其他仓库 `project` 后此前会被 `recall` 过滤；修复后仓库外任务目录可正常召回，进入另一个仓库仍按来源隔离。
5. **卸载**
   - `nebis adapters --uninstall --tool workbuddy --write` 只移除 `mcpServers.nebis`，保留文件为 `{}`，受管备份被清理；重启 WorkBuddy 后「MCP 服务管理」显示暂无 MCP 服务器。

## 安全与边界观察

- 用户级自定义 MCP 首次连接需要在 WorkBuddy 内点击「信任」；`adapters` 不自动修改安全中心或信任状态。
- 技能上传会先走 WorkBuddy 安全扫描，界面提示「未检出风险行为」后再安装；zip 根级 `SKILL.md` + `references/` 的结构被接受。
- 验证结束后测试写入的个人存储、WorkBuddy MCP 配置和上传技能均已恢复/移除，WorkBuddy 中仅保留 3 条验证对话记录供人工查看。
