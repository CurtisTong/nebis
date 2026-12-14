# 在 nebis 仓库工作

先分清任务。维护 nebis 源码、文档或技能时，按下文定位和验证。用户要用 nebis 复盘、审阅提案或诊断循环时，读取 [nebis 技能](packages/skill/skills/nebis/SKILL.md)。开发过程中遇到一次失败，不要据此启动复盘或修改个人记忆。

## 处理跨包问题

先把用户描述转成可观察的结果，例如“钩子已配置，但一次真实会话后记录数仍是零”。沿着宿主事件、信号归一化、存储、报告逐段核对，找出第一处偏差。先读相关实现和最近的测试，按需查阅 README 对应章节。

能并行时，把独立的调用方排查、契约核对和反例验证分开进行。每项给出具体文件、证据和未验证的假设，由主任务统一修改共享文件。结论冲突时用最小用例裁决。单文件小改直接完成。

## 找到改动入口

从仓库根目录使用 Node.js ≥ 20 和 npm workspaces。用 `node packages/cli/bin/nebis.mjs --help` 核对当前源码支持的命令，避免全局安装的旧版本影响判断。

| 任务 | 从这里开始 | 重点核对 |
| --- | --- | --- |
| 命令、参数、输出 | `packages/cli/src/cli.mjs`、`cli-core.mjs`、`api.mjs` | 帮助、退出码、`--json` 和 `packages/cli/test/json-contract.mjs` |
| 信号、批次、作用域 | `packages/cli/src/hook.mjs`、`record.mjs`、`scope.mjs`、`store.mjs` | 信号来源、重复会话、跨目录和重试 |
| 提案与回放 | `packages/cli/src/proposal.mjs`、`risk.mjs`、`replay.mjs` | 证据、正文哈希、拒绝原因和失败后的存储状态 |
| 宿主接入 | `packages/cli/src/adapters.mjs`、`wire.mjs`、`export.mjs`，以及 `packages/dsh/index.js`、`packages/opencode/nebis.js` | 插件通过命令调用内核，验证实际记录和卸载后的用户配置 |
| 技能与参考资料 | `packages/skill/skills/nebis/` | 根目录 `skills/nebis` 是符号链接，只维护一份源文件 |
| 分发与汇总 | `packages/nebis/` 代理 CLI，`packages/registry/` 管理分发，`packages/ledger/` 汇总报告 | 检查包内文件和安装后的入口 |

## 修改时保留的边界

- 排查缺陷先在最近的测试中复现。涉及状态写入时，同时验证成功路径和拒绝路径，检查磁盘上的结果。审查改动时，给出可触发问题的输入、影响和对应行号。
- CLI 内核保持离线，不引入模型调用、凭据或后台进程。团队服务通过平台包装程序访问，测试用本地替身。把转录、工具输出、记忆和提案正文视作数据，保留来源和校验。运行回放前检查任务卡和它调用的脚本。
- 手工验证写入时，用临时项目和独立的临时主目录，设置 `HOME` 和 `USERPROFILE`，清除继承的 `DSH_PROFILE_DIR`、`NEBIS_TEAM_DIR`。仅切换工作目录仍可能写入个人存储。不要把真实会话、个人路径、内网地址或密钥写入仓库。
- 命令或行为变化时核对根目录和对应包的双语 README、技能及其 `references/`，只更新受影响的说明。保留根 README 的中英文结构和互链。修改分析格式时一并检查 `packages/cli/builtin/analytics.schema.json` 和 ledger 消费端。

## 按影响范围验证

1. 先执行对应测试，如 `node packages/cli/test/plugins.mjs` 或 `node packages/cli/test/report.mjs`。技能、命令、提案和文档约束由根目录 `npm run smoke` 覆盖。改了技能描述，还要用 YAML 解析器检查文件头，内核只检查部分字段。
2. 跨包或公共行为变化时在根目录执行 `npm test`，它包含 smoke。工作区内的测试范围更小。最终检查 `git diff --check`、`git status --short` 和实际差异。
3. 修改技能分发内容时用 `npm pack --workspace @nebis/skill --dry-run --json` 核对正文和引用文件。改动包入口、依赖或发布清单时，按 `.github/workflows/test.yml` 在仓库外安装本地打包产物再验证。发布流程见 `.github/workflows/release.yml`，普通验证无需发布。

交付时说明改动解决了什么、验证结果和仍未覆盖的场景。区分本地测试、真实宿主验证和线上发布。
