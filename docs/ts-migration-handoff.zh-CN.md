# TS 迁移执行交接记录

> **状态**：已完成并合并到 `main`（`c4a322c`–`e5f200f`，含 M0–M4 迁移与后续类型硬化）；本文件作为实施交接与验证记录保留。

本文件记录 RFC-0004（TypeScript 迁移）按模块执行的进度、已完成改动、验证证据与下一模块交接说明。**每个模块完成后更新本文件，再执行下一个模块**；下一会话先读本文件与 [RFC-0004](./rfc-0004-typescript-migration.zh-CN.md)。

## 模块顺序

| 模块 | 对应 RFC | 状态 | 交接产物 |
| --- | --- | --- | --- |
| M0 | Phase 0：基础设施与构建链路 | 已完成 | 本文件 M0 小节 |
| M1 | Phase 1a：`packages/provider-gbrain` | 已完成 | 本文件 M1 小节 |
| M2 | Phase 1b：`packages/registry` | 已完成 | 本文件 M2 小节 |
| M3 | Phase 2 + Phase 3：`packages/cli` | 已完成（Phase 2、3A、3B、3C、3D-1、3D-2a、3D-2b、strict 收尾全部完成） | 本文件 M3 小节 |
| M4 | Phase 4：`packages/dsh` | 已完成（Node 9 文件、client TS 模块、esbuild、真实宿主验证、版本 bump、旧 `client-parts/` 删除） | 本文件 M4 小节 |

明确例外（不迁 TS，见 RFC T7）：`packages/cli/ui/server.mjs`、`packages/cli/bin/*.mjs`、`packages/nebis/bin/nebis.mjs`、`packages/opencode/nebis.js`、`packages/cli/examples/remote-provider-dir.mjs`、全部测试 `.mjs`。

## 工作区注意事项（交接前必读）

- 当前工作区可能同时存在其它会话的未提交改动与提交（例如 `0597bda`、`5963f69` 的 DSH 验证/Cursor 文档调整，以及 `packages/cli/src`、`packages/cli/test` 中不属于 TS 迁移的改动）。**不要 revert 或覆盖这些改动**；开始模块前先 `git status --short` 并核对 diff。
- 本次迁移的改动未提交（按 AGENTS.md 未明确要求不执行提交）。交接时保留工作区改动。
- `node_modules/` 已安装根 `devDependencies`；若在干净环境执行，先 `npm ci`。npm 缓存如需临时目录，使用 `npm_config_cache=/tmp/npm-cache`。

## M0：Phase 0 基础设施与构建链路

### 已完成改动

- `package.json`：新增根 `devDependencies`（`typescript`、`@types/node`、`esbuild@0.25.12`、`react`/`react-dom`、`@types/react`/`@types/react-dom`）与脚本 `build`、`typecheck`、`clean`、`pretest`、`pretest:governance`、`preeval:gate`、`preverify:install`、`prebench`。
- `package-lock.json`：随根 devDependencies 更新。
- 新增 `tsconfig.base.json`、根 `tsconfig.json`（references 指向 `cli`、`registry`、`provider-gbrain`），以及 `packages/cli/tsconfig.json`、`packages/registry/tsconfig.json`、`packages/provider-gbrain/tsconfig.json`（显式 `include: ["src/**/*"]`，`rootDir: "src"`，`outDir: "dist"`，`noEmitOnError: true`，`strict: false`，`allowJs: true`）。
- `.gitignore`：新增 `packages/*/dist/`；`*.tsbuildinfo` 原本已存在。
- `.github/workflows/test.yml`：`test`/`docker-replay-integration`/`packaged`/`registry`/`windows-e2e` 增加 `npm ci` + `npm run build`（`test` job 另加 `npm run typecheck`）；`disclosure` 保持不加 npm；`kernel stays offline` 改为扫描 `src`、`dist`、`bin`，排除 `*.d.ts`/`*.map`，修正 `node:http` 正则（`node:(https?|http2|net|tls|dgram|dns)`），并先断言 `packages/cli/dist` 存在。
- `.github/workflows/release.yml`：`publish` job 在测试/发布前增加 `npm ci`、`npm run build`、`npm run typecheck`。
- `packages/cli/test/rfc-guards.mjs`：扫描器扩展为 `.mjs/.js/.ts`、递归并排除 `dist`/`test`/`node_modules`；`REMOVED_SOURCES` 检查三种后缀；模块图支持 `.mjs`/`.js`/`.ts` 说明符解析。保留工作区中已有的 Cursor 文档守卫改动。
- `scripts/quality-report.mjs`：`CODE_EXTS` 加入 `.ts`，新增 `SYNTAX_EXTS`，`checkSyntax` 只对 `.mjs`/`.js`/`.cjs` 执行 `node --check`。
- `packages/cli/test/smoke-contracts-cli.mjs`：源码遍历排除 `dist`/`test`/`node_modules`，接受 `.mjs`/`.js`/`.ts`（构建后 `dist/*.mjs` 曾被误扫为“未消毒的 `nebis:` 写入者”）。
- `.github/scripts/release.mjs` 与 `scripts/verify-install.mjs`：当包 `files` 包含 `dist/` 时，在 pack 前断言 `dist/` 存在并给出明确错误；当前包尚未含 `dist/`，检查为 Phase 2/4 预留。
- `docs/README.md`：已加入 RFC-0004 索引（上一轮完成）。

### 验证证据（本机 Node v24.22.3）

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过（exit 0） |
| `npm run build` | 通过（exit 0；生成 `packages/*/dist/` 与 `client.js`，client.js 无 diff） |
| `node packages/cli/test/rfc-guards.mjs` | 12/12 通过 |
| `node packages/cli/test/version-compatibility.mjs` | 5/5 通过 |
| `node packages/cli/test/docs-sync.mjs` | 9/9 通过 |
| `node packages/cli/test/risk-hardening.mjs` | 5/5 通过 |
| `node --test .github/scripts/release.test.mjs` | 25/25 通过 |
| `npm run quality` | 通过（exit 0） |
| `npm test` | 通过（exit 0；含 pretest build、verify-install、全部测试与 release.test） |

### 已知边界 / 留给下一模块

- 当前 `tsc -b` 把现有 `.mjs` 输入编译为 `dist/*.mjs`（符合实测行为）；Phase 2 必须先把 `src/*.mjs` 改名为 `.js`，并把内部导入与测试引用切到 `.js`/`dist`。
- `typecheck:client` 脚本尚未加入，按 RFC 在 Phase 4 加入；Phase 0–3 的 `typecheck` 为 `tsc -b --noEmit`。
- `release.mjs`/`verify-install.mjs` 已有 dist 存在性前置检查；tarball 内逐文件清单强校验随 Phase 2/4 的 `files` 改动补齐。
- `packages/dsh/tsconfig.json` 在 Phase 4 建；opencode/nebis/examples/ui-server 不迁。
- `packages/cli/test/rfc-guards.mjs` 中的 `.mjs` 字面量断言（exposure/correction/README/adapters、`cli.mjs` 解析、动态 import）将在 Phase 2/3 随源码改名更新；Phase 0 只做扫描器兼容。

## M1：`packages/provider-gbrain`

### 已完成改动

- `packages/provider-gbrain/src/{gbrain-doctor,gbrain,protocol,util}.mjs` 迁为 `.ts`，内部导入改为 `.js` 说明符；`bin/nebis-provider-gbrain.mjs` 改为 `../dist/protocol.js`；`test/adapter.mjs` 改为 `../dist/gbrain.js`。
- `packages/provider-gbrain/package.json`：`files` 改为 `["bin/", "dist/", "README.md", "README.zh-CN.md"]`；版本 bump 到 `0.6.6`。
- `packages/provider-gbrain/tsconfig.json`：开启 `strict: true`。
- `README.md`、`README.zh-CN.md` 包表与 `docs/testing/version-compatibility.zh-CN.md` 同步到 `0.6.6`；`package-lock.json` 已更新。

### 验证证据

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过；`packages/provider-gbrain/dist/` 产出 4 个 `.js` + 4 个 `.d.ts` |
| `node --test packages/provider-gbrain/test/adapter.mjs packages/provider-gbrain/test/protocol.mjs` | 32/32 通过 |
| `node packages/cli/test/version-compatibility.mjs` | 5/5 通过 |
| `node --test .github/scripts/release.test.mjs` | 25/25 通过 |
| `npm run verify:install` | 通过（7 packages，CLI 0.6.8） |
| `npm test` | 通过（exit 0；全量套件含 provider、cli、dsh、registry、release） |

### 已知边界

- `packages/provider-gbrain/test/support/team-stub.mjs` 是手动 harness，不参与 `npm test`，保持 `.mjs`。
- `packages/registry/test/stage3-registry-lifecycle.mjs` 仍导入 `../../cli/src/team.mjs`；该引用在 M2 保持不动，待 Phase 2 迁移 cli 时改为 cli `dist`。

## M2：`packages/registry`

### M2 已完成改动

- `packages/registry/src/{cli,governance,plan-manifest,plan,publish,sign,store}.mjs` 迁为 `.ts`，15 处内部导入改为 `.js` 说明符；`bin/nebis-registry.mjs` 改为 `../dist/cli.js`。
- `packages/registry/test/{registry,stage3-registry-lifecycle}.mjs` 改到 `../dist/*.js`；4 个 cli 测试对 registry `src` 的引用改到 `registry/dist`：`next-round-governance.mjs`、`p1-governance-enhancements.mjs`、`risk-hardening.mjs`、`security-malicious-skills.mjs`。
- `packages/registry/package.json`：`files` 改为 `["bin/", "dist/", "README.md", "README.zh-CN.md"]`；版本 bump 到 `0.6.6`。
- `packages/registry/tsconfig.json`：开启 `strict: true`。
- `README.md`、`README.zh-CN.md` 包表与 `docs/testing/version-compatibility.zh-CN.md` 同步到 `0.6.6`；`package-lock.json` 已更新。

### M2 验证证据

| 命令 | 结果 |
| --- | --- |
| `./node_modules/.bin/tsc -b packages/registry --noEmit` | 0 errors（strict） |
| `npm run typecheck` / `npm run build` | 通过；`packages/registry/dist/` 产出 7 个 `.js` + 7 个 `.d.ts` |
| `node packages/registry/test/registry.mjs` | 23/23 通过 |
| `node --test packages/registry/test/governance.mjs packages/registry/test/stage3-registry-lifecycle.mjs` | 9/9 通过 |
| 4 个 cli 跨包测试 | 全部通过 |
| `node packages/cli/test/version-compatibility.mjs` | 5/5 通过 |
| `node --test .github/scripts/release.test.mjs` | 25/25 通过 |
| `npm run verify:install` | 通过（7 packages，CLI 0.6.8） |
| `docs-sync` / `rfc-guards` / `npm run quality` | 通过 |
| `npm test` | 通过（exit 0；全量套件） |

### M2 已知边界

- `packages/registry/test/stage3-registry-lifecycle.mjs` 仍导入 `../../cli/src/team.mjs`；Phase 2 迁移 cli 时必须同步改为 cli `dist`（或 `../../cli/dist/team.js`）。
- registry 源码中为 strict 模式补充了显式类型/`any`；后续可在 3A/3B 阶段按需收敛为更精确的类型，不改变运行时行为。
- `packages/registry/test/governance.mjs` 只通过 bin 测试，未直接 import src。

## M3：`packages/cli`（Phase 2 已完成）

### Phase 2 已完成改动

- 150 个 `packages/cli/src/*.mjs` 改名为 `.js`；895 处静态 + 15 处动态内部导入改为 `.js` 说明符（修复了 sed 替换动态 import 时产生的多余括号）。
- 测试运行时引用改为 `../dist/*.js`：343 处静态 + 3 处动态 + 15 处 `new URL`；bin/ui 入口改指向 `../dist/*.js`。
- `packages/cli/package.json`：`exports["."]` 改为 `{ types: "./dist/api.d.ts", default: "./dist/api.js" }`（保留 `./package.json`）；`files` 改为 `bin/ + dist/ + builtin/ + ui/ + examples/ + README.md + README.zh-CN.md`。
- 新增 `packages/cli/src/types.ts`：核心数据契约（`Signal`、`TurnRecord`、`CorrectionCandidate`、`ScopeLayout`、`LedgerEntry`、`PendingTx`、`Proposal`、`RiskClassification`、`ReplayCard`、`ReplayResult`、`TeamManifest`、`TeamPolicy`、`TrustReport`、`ApiExports`）。
- 更新源码读取/扫描测试：`rfc-guards.mjs`（`.js` 源、dist 动态导入、README 路径、group 模块）、`docs-sync.mjs`、`security-limits.mjs`、`pending-tx-contract.mjs`、`smoke-contracts-cli.mjs`、`smoke.mjs`、`smoke-scope-team.mjs`、`smoke-adapters.mjs`、`panel.mjs`、`report.mjs`、`p1-provider-ui-bridge.mjs`、`recall-sources.mjs`（临时 kernel 副本改复制 `dist/`）、`spec-16-stage2-governance.mjs`（文档断言 `.js`）。
- 更新 benchmarks 2 处 import 到 `packages/cli/dist/*.js`；`packages/registry/test/stage3-registry-lifecycle.mjs` 改为导入 cli `dist/team.js`。
- 更新 active 文档中 `packages/cli/src/*.mjs` 完整路径为 `.js`；README/README.zh-CN/AGENTS 增加 `npm ci && npm run build` 前置与 `npm run typecheck` 说明。

### Phase 2 验证证据

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过；`packages/cli/dist/` 产出 150 个 `.js` + 对应 `.d.ts`（含 `types`） |
| `node packages/cli/test/rfc-guards.mjs` | 12/12 通过 |
| `node packages/cli/test/docs-sync.mjs` | 9/9 通过 |
| `smoke` / `smoke-contracts-cli` / `smoke-scope-team` / `smoke-adapters` | 通过 |
| `panel.mjs` | 100/100 通过 |
| `eval:gate` | 通过 |
| `npm run verify:install` | 通过（7 packages，CLI 0.6.8） |
| `node --test .github/scripts/release.test.mjs` | 25/25 通过 |
| `npm test` | 通过（exit 0；全量套件） |

### Phase 2 遗留与注意事项

- `packages/cli` 与 `packages/nebis` 版本仍为 `0.6.8`；M3 收尾（3D 完成后）再 bump lockstep 并同步 README/版本矩阵/lockfile。
- 白盒源码断言当前读 `src/*.js`；Phase 3 每批转 `.ts` 时，必须同步把对应测试的源文件名从 `.js` 改为 `.ts`（或改为读 dist 的稳健断言）。
- `pending-tx-contract.mjs` 当前只扫描 `src/*.js`；3A 转换 `store*`/`ledger` 后需改为同时扫描 `.js`/`.ts` 并更新 exempt 映射键。
- `rfc-guards.mjs` 的 `exposure`/`correction` 断言当前读 `recall.js`/`exposure-key.js`/`exposure.js`/`correction.js`/`hook.js`；3A/3B 转换后同步。
- `smoke-contracts-cli.mjs` 的 allowed 列表仍是 `cli-core.js`/`commands-hook.js`（3C/3D 转换时更新）。
- `packages/cli/src/types.ts` 为宽松骨架；3A/3B 可在不改变运行时行为的前提下逐步收敛。

## M3 Phase 3A：L1 原语与存储层（已完成）

### 3A 已完成改动

- 13 个 `packages/cli/src/*.js` 迁为 `.ts`：`days`、`exposure-key`、`ledger`、`limits`、`ranking-policy`、`scope`、`store`、`store-lock`、`store-memory`、`task-log`、`task-summary`、`util`、`zip`；内部导入说明符保持 `.js`。
- 为 strict 过渡补充了显式类型/`any`（`strict` 仍为 `false`，未承诺消除隐式 any）：`util` 的选项参数、`scope` 的 `merged/sources`、`ledger` 的选项与 `reconcileLedgerWithStore`、`store-lock` 的 `StoreRecoveryError.txState` 与 `recoverStoreTx`、`store-memory` 的选项参数、`store` 的 `writeSkill`/`moveProposal`/`settleProposalIdempotent` 等。
- 白盒源码测试同步：
  - `rfc-guards.mjs`：`exposure-key.js` → `exposure-key.ts`；`statsImporters` 仍为 `knowledge-review.js`；
  - `security-limits.mjs`：`task-log.ts`、`exposure-key.ts`、`util.ts`（`hook/import/record/correction` 仍 `.js`）；
  - `pending-tx-contract.mjs`：walk 同时覆盖 `.js`/`.ts`，`store*.ts` 豁免键更新；
  - `smoke-contracts-cli.mjs`：`store.ts`、`limits.ts` 源码读取；
  - `smoke.mjs`：`util.ts` 源码读取。
- active 文档中 `spec-10`、`spec-15` 的 3A 文件完整路径改为 `.ts`。

### 3A 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `security-limits` / `pending-tx-contract` / `smoke-contracts-cli` / `smoke` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3A 注意事项

- `smoke-contracts-cli.mjs` 的 allowed 列表仍是 `cli-core.js`/`commands-hook.js`；3C/3D 转换时更新。
- `rfc-guards.mjs` 的 `correction`/`hook`/`recall`/`exposure` 读取仍为 `.js`；3B 转换对应文件时同步改为 `.ts`。
- `pending-tx-contract.mjs` 的豁免映射中 `proposal-apply.js`、`proposal.js`、`views.js`、`export.js`、`commands-hook.js`、`decisions.js`、`recall.js`、`lifecycle.js`、`export-links.js` 仍为 `.js`，3B/3C 转换时更新。
- 3A 中 `store`/`store-memory`/`store-lock` 等仍有大量显式 `any`，可在 3D 开启 strict 前后收敛；不改变运行时行为。

## M3 Phase 3B-1：采集/纠正/记录/校验（已完成）

### 3B-1 已完成改动

- 11 个 `.js` 迁为 `.ts`：`hook`、`correction`、`correction-candidates`、`correction-followup`、`correction-history`、`correction-proposal`、`corrections`、`record`、`lifecycle`、`secrets`、`validate`；内部导入说明符保持 `.js`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`hook` 的 accumulator/usage/parseLines、`record` 的 `requestDigest`/`measurements`、`correction*` 的选项/报告/候选/任务类型、`corrections` 的 `entry`/`candidate`/`task`、`lifecycle`/`secrets`/`validate` 按报错收敛。
- 白盒源码测试同步：`rfc-guards.mjs` 读取 `correction.ts`/`hook.ts`；`security-limits.mjs` 的 `hook.ts`/`record.ts`/`correction.ts`；`pending-tx-contract.mjs` 的 `lifecycle.ts` 豁免键；`smoke-contracts-cli.mjs` 的 `validate.ts`；`smoke-adapters.mjs` 的 `hook.ts`。
- active 文档中 3B-1 文件完整路径更新为 `.ts`（`AGENTS.md`、`rfc-0003`、`spec-03`、`spec-08`、`spec-15` 等）。

### 3B-1 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `security-limits` / `pending-tx-contract` / `smoke-contracts-cli` / `smoke-adapters` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3B-1 注意事项

- `smoke-contracts-cli.mjs` 的 allowed 列表仍是 `cli-core.js`/`commands-hook.js`；3C/3D 转换时更新。
- `pending-tx-contract.mjs` 的豁免键中 `proposal-apply.js`、`proposal.js`、`views.js`、`export.js`、`commands-hook.js`、`decisions.js`、`recall.js`、`export-links.js` 仍为 `.js`；3B-2/3B-3/3C 转换时更新。
- `rfc-guards.mjs` 仍读取 `recall.js`/`exposure.js`；`recall` 属 3B-3，`exposure` 属 3C/3D，转换时同步。
- `security-limits.mjs` 仍读取 `import.js`（3C 命令族）。
- `smoke-contracts-cli.mjs` 仍读取 `cli.js`、`risk.js`、`export.js`、`commands-reflect.js`、`commands-replay.js` 等，随对应批次更新。

## M3 Phase 3B-2：proposal / risk / replay（已完成）

### 3B-2 已完成改动

- 18 个 `.js` 迁为 `.ts`：`proposal-apply`、`proposal-propose`、`proposal-validate`、`proposal`、`risk-config`、`risk-evidence`、`risk-executor`、`risk-gates`、`risk`、`replay-contract`、`replay-docker`、`replay-error`、`replay-path`、`replay-policy`、`replay-semantic`、`replay-snapshot`、`replay-stats`、`replay`；内部导入说明符保持 `.js`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`risk-config.checkConfigValues` 与配置校验、`risk.classify` 的 usage/observed 结构、`replay-contract`/`replay-docker`/`replay-policy`/`replay` 的选项与 executor、`proposal-validate.judgeProposal` 返回值、`proposal-apply`/`proposal-propose`/`proposal` 的选项与 `decision`。
- 白盒源码测试同步：`pending-tx-contract` 的 `proposal-apply.ts`/`proposal.ts`；`report.mjs` 的 `proposal.ts`；`smoke-contracts-cli` 与 `smoke.mjs` 的 `risk.ts`；`smoke-scope-team` 的 `replay.ts`。
- active 文档中 3B-2 文件完整路径更新为 `.ts`（`rfc-0003`、`spec-02/03/04/05/07/10/15`、`guides/replay-and-promotion` 等）。

### 3B-2 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `security-limits` / `pending-tx-contract` / `smoke-contracts-cli` / `smoke-scope-team` / `smoke-adapters` / `report` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3B-2 注意事项

- `rfc-guards.mjs` 仍读取 `recall.js`（3B-3）与 `exposure.js`（3C/3D）；`statsImporters` 期望 `knowledge-review.js`（3B-3 转 `.ts` 后更新）。
- `pending-tx-contract.mjs` 豁免键中 `recall.js` 仍为 `.js`，3B-3 转 `.ts` 后更新；`views.js`/`export.js`/`commands-hook.js`/`decisions.js`/`export-links.js` 留待 3C/3D。
- `smoke-contracts-cli.mjs` 仍读取 `cli.js`、`export.js`、`commands-reflect.js`、`commands-replay.js` 等（3C/3D）；`smoke.mjs` 仍读取 `wire.js`、`commands-*` 等（3C/3D）。
- 3B-2 中 `proposal.ts`/`risk.ts`/`replay.ts` 等仍有显式 `any`，3D 开启 strict 前可继续收敛。

## M3 Phase 3B-3：治理/团队/发布/召回（已完成）

### 3B-3 已完成改动

- 19 个 `.js` 迁为 `.ts`：`govern-memory`、`govern-policy`、`govern-skill`、`governance`、`knowledge-review`、`publish-command`、`publish-core`、`publish-gates`、`publish-plan`、`publish-render`、`publish`、`recall-contract`、`recall-helpers`、`recall-hybrid`、`recall`、`team-policy`、`team-signature`、`team-validate`、`team`；内部导入说明符保持 `.js`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`team-policy`/`team`/`team-validate`/`team-signature` 的策略与 manifest 结构，`recall*` 的配置/适用性/预算，`publish*` 的 policy/preflight/plan 选项，`govern-*`/`governance` 的 input/state/proposal，`knowledge-review` 的 observed/effects/health 结构；`ValidationError`/`TeamPolicyError` 补充可选字段/默认参数。
- 白盒源码测试同步：`rfc-guards.mjs` 读取 `recall.ts`、`statsImporters` 期望 `knowledge-review.ts`；`pending-tx-contract.mjs` 的 `recall.ts` 豁免键。
- active 文档中 3B-3 文件完整路径更新为 `.ts`（`plan-*`、`rfc-0003`、`spec-05/06/07/08/10/15/16`、`testing/recall-quality` 等）。

### 3B-3 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `security-limits` / `pending-tx-contract` / `smoke-contracts-cli` / `smoke` / `smoke-scope-team` / `smoke-adapters` / `report` / `panel` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3B-3 注意事项

- Phase 3B 的 48 个文件已全部完成；剩余 `packages/cli/src` 非 `.ts` 文件属于 3C/3D。
- `smoke-contracts-cli.mjs` 的 allowed 列表仍是 `cli-core.js`/`commands-hook.js`（3C 转换时改 `.ts`）；仍读取 `cli.js`、`commands-reflect.js`、`commands-replay.js`、`export.js`（3C/3D）。
- `smoke.mjs` 仍读取 `cli.js`、`commands-hook.js`、`commands-reflect.js`、`commands-schedule.js`、`wire.js`（3C/3D）。
- `pending-tx-contract.mjs` 的 `commands-hook.js`（3C）、`views.js`/`export.js`/`decisions.js`/`export-links.js`（3D）豁免键待更新。
- `rfc-guards.mjs` 的 `README` 断言仍是 `packages/cli/src/adapters.ts`（3D 改 `.ts`）。
- `docs-sync.mjs` 仍读取 `packages/cli/src/cli.ts`（3C 改 `.ts`）。

## M3 Phase 3C：CLI 分发与命令族（已完成）

### 3C 已完成改动

- 15 个 `.js` 迁为 `.ts`：`api`、`cli-core`、`cli-flags`、`cli-stdin`、`cli`、`commands-adapters`、`commands-backup`、`commands-export`、`commands-hook`、`commands-maintenance`、`commands-reflect`、`commands-replay`、`commands-schedule`、`commands-skills`、`commands-usage`；内部导入说明符保持 `.js`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`cli-core` 的 `out`/`writeErrorLine`/`die` 可选参数，`commands-hook` 的 record/ingest 选项，`commands-maintenance` 的 gc result，`commands-reflect` 的 preview/preflight/result，`commands-schedule` 的 jobs 与 cron/launchd 参数，`commands-skills` 的 rows，`commands-usage` 的 record 等。
- 白盒源码测试同步：`rfc-guards.mjs` 读取 `cli.ts`（动态 import 仍走 `dist/`，模块名仍为 `.js`）、`docs-sync.mjs` 读取 `cli.ts`、`smoke-contracts-cli.mjs` 的 `cli.ts`/`commands-reflect.ts`/`commands-replay.ts` 与 allowed 列表、`smoke.mjs` 的 `cli.ts`/`commands-hook.ts`/`commands-reflect.ts`/`commands-schedule.ts`、`pending-tx-contract.mjs` 的 `commands-hook.ts`。
- active 文档中 3C 文件完整路径更新为 `.ts`。

### 3C 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `docs-sync` / `pending-tx-contract` / `security-limits` / `smoke-contracts-cli` / `smoke` / `smoke-scope-team` / `smoke-adapters` / `report` / `panel` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3C 注意事项

- 剩余 `packages/cli/src/*.js` 共 74 个，属于 3D；`src/types.ts` 已是 `.ts`。
- `rfc-guards.mjs` 仍读取 `exposure.js`（3D）并断言 README 含 `packages/cli/src/adapters.ts`（3D 改 `.ts`）；`security-limits.mjs` 仍读取 `import.js`（3D）；`smoke-contracts-cli.mjs` 仍读取 `export.js`（3D）；`smoke-scope-team.mjs` 仍读取 `export.js`/`wire.js`/`export-primitives.js`（3D）；`smoke.mjs` 仍读取 `wire.js`（3D）；`report.mjs` 仍读取 `report.js`（3D）；`panel.mjs` 仍读取 `assets-ui.js`/`report-html.js`（3D）；`p1-provider-ui-bridge.mjs` 仍读取 `remote-provider.js`（3D）；`pending-tx-contract.mjs` 仍含 `views.js`/`export.js`/`decisions.js`/`export-links.js` 豁免键（3D）。

## M3 Phase 3D-1：宿主接入与导出/导入（已完成）

### 3D-1 已完成改动

- 17 个 `.js` 迁为 `.ts`：`adapters`、`adapters-catalog`、`add`、`demo`、`export-links`、`export-pack`、`export-primitives`、`export`、`import`、`mcp`、`pull`、`reflect-submit`、`remote-provider`、`setup`、`wire-hosts`、`wire-mcp`、`wire`；内部导入说明符保持 `.js`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`adapters` 的 node_modules root 集合，`wire-hosts` 的 `adapterWire`/策略与 merge 选项，`wire`/`wire-mcp` 的 wiring 选项，`remote-provider` 的 invoke/doctor/query 选项，`setup` 的 wiring/activity，`export-links` 的 entries/plans，`export-pack` 的 collect/zip，`import`/`add`/`mcp` 的 entry/proposal，`demo` 的 invoke 等。
- 白盒源码测试同步：`rfc-guards` README 断言 `adapters.ts`；`security-limits` 的 `import.ts`；`smoke-adapters` 的 `setup.ts`；`smoke-contracts-cli` 的 `export.ts`；`smoke-scope-team` 的 `export.ts`/`wire.ts`/`export-primitives.ts`；`smoke.mjs` 的 `wire.ts`（provenance 正则容忍类型注解）；`p1-provider-ui-bridge` 的 `remote-provider.ts`；`pending-tx-contract` 的 `export.ts`/`export-links.ts`。
- active 文档中 3D-1 文件完整路径更新为 `.ts`。

### 3D-1 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `security-limits` / `pending-tx-contract` / `smoke-contracts-cli` / `smoke` / `smoke-scope-team` / `smoke-adapters` / `report` / `panel` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3D-1 注意事项

- 剩余 `packages/cli/src/*.js` 共 57 个；建议拆为 3D-2a（资产 UI/报告/检查/追踪，39 个）与 3D-2b（其余 18 个）。
- `rfc-guards.mjs` 仍读取 `exposure.js`（3D-2a）；`panel.mjs` 仍读取 `assets-ui.js`/`report-html.js`（3D-2a）；`report.mjs` 仍读取 `report.js`（3D-2a）；`pending-tx-contract.mjs` 仍含 `views.js`/`decisions.js` 豁免键（3D-2a/3D-2b）。

## M3 Phase 3D-2a：资产 UI/报告/检查/追踪（已完成）

### 3D-2a 已完成改动

- 39 个 `.js` 迁为 `.ts`：`assets-ui*`（10）、`report*`（5）、`inspect*`（6）、`trace*`（2）、`locale`、`text`、`views`、`refusal`、`exposure`、`observations`、`observed`、`patterns`、`recurrence`、`tasks`、`today`、`gaps`、`improve`、`health`、`doctor-diagnosis`、`explain`；内部导入说明符保持 `.js`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`assets-ui-view` 的 view/team/health/conflicts 对象与 asset 数组，`assets-ui` 的示例资产数组，`inspect-audit` 的 rows/usageProblems/standalone/preflight，`report` 的 payload/retention/proposals/pendingRows/skillAdmissions，`inspect-doctor` 的 rows/team diagnosis，`inspect-status` 的 projects 集合与 lifecycle，`views` 的 layers/byScope/categories，`refusal` 的 `RULES`/`MALFORMED`/`CODE_CATEGORY` tuple，`explain`/`health`/`improve`/`tasks`/`today`/`patterns`/`recurrence` 的调用返回与局部状态等。
- 修复批量替换造成的两处运行时回归：`inspect-doctor.ts` 的 `diagnoseTeamSkills({...} as any)` 参数被多行正则吞掉，已恢复 `root`/`home`/`env`/`manifest`/`effectivePolicy`/`sourceProblems`；`improve.ts` 的 `draft: \`${where} ${draft}\`` 模板字面量被替换成空白，已恢复。
- 白盒源码测试同步：`rfc-guards.mjs` 的 `exposure.ts`；`panel.mjs` 的 `assets-ui.ts`/`report-html.ts`；`report.mjs` 的 `report.ts`；`pending-tx-contract.mjs` 的 `views.ts`。
- active 文档中 3D-2a 文件完整路径更新为 `.ts`（plan/rfc-0003/spec-02/03/05/10/14/15/16/guides-recovery）。

### 3D-2a 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `rfc-guards` / `docs-sync` / `pending-tx-contract` / `security-limits` / `smoke-contracts-cli` / `smoke` / `smoke-scope-team` / `smoke-adapters` / `report` / `panel` | 全部通过 |
| `improve` / `spec-15-skill-trust-report` / `spec-16-stage2-governance` | 全部通过（修复回归后） |
| `npm test` | 通过（exit 0；全量套件） |

### 3D-2a 注意事项

- 剩余 `packages/cli/src/*.js` 共 18 个，全部属于 3D-2b。
- `pending-tx-contract.mjs` 仍含 `decisions.js` 豁免键（3D-2b 改 `.ts`）；其余测试已无 3D-2a 源文件名引用。
- 多行 perl 替换加 `as any` 时容易吞掉调用参数；本批曾因此产生 `inspect-doctor.ts` 回归，后续批次应逐处用 `apply_patch` 或非贪婪、限定行的替换，并在改后对照 HEAD 的 `.mjs` 检查被删除的代码行。

## M3 Phase 3D-2b：剩余 18 个源文件（已完成）

### 3D-2b 已完成改动

- 18 个 `.js` 迁为 `.ts`：`admission-result`、`backup`、`boundaries`、`conflicts`、`decisions`、`evidence-trust`、`feedback-ids`、`feedback-loop`、`gc`、`knowledge-state`、`lifecycle-flow`、`skill-admission-audit`、`skill-admission`、`skill-audit`、`skill-package`、`skill-trust`、`stale`、`verification-contract`；内部导入说明符保持 `.js`。至此 `packages/cli/src` 已无残留 `.js`/`.mjs`。
- 补充过渡期显式类型/`any`（`strict` 仍为 `false`）：`BackupError.exitCode` 字段与 restore `byPath` Map；`task-log.readSession` 的 `onIncomplete` 可选参数；`conflicts.documents`、`decisions` 的校验/`byTime`/`reasons`/`skipped`、`evidence-trust` 的 `counts`/入参、`gc` 的 `planGc`/`usage`/`applyGc`/`formatGc`、`knowledge-state.projectCapturedState` 可选入参与 `projectKnowledgeState`、`lifecycle-flow` 入参、`skill-admission-audit` 的 `SkillAuditError`/decision/报表入参、`skill-admission` 两个入口、`skill-audit` 的 `names`/`notices`/入参、`skill-trust` 的 `diagnoseTeamSkills` 入参与 `report`、`stale` 的 `buildStale` 与 `O_NOFOLLOW` flag、`governance` 的 Map/Set 与冲突 ids、`health` 的 feedback counts 等。
- 白盒源码测试同步：`pending-tx-contract.mjs` 的 `decisions.ts` 豁免键；`spec-16-stage2-governance.mjs` 的文档断言 `skill-admission-audit.ts`。
- active 文档中 3D-2b 文件完整路径更新为 `.ts`（plan/research/spec-05/10/15/16/17/guides-replay-and-promotion）。

### 3D-2b 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit` | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `pending-tx-contract` / `conflicts` / `gc-and-restore-consistency` / `skill-audit` / `spec-15` / `spec-16` / `spec-17` / `stale` / `verification-contract` / `attribution` / `correction-*` / `knowledge-review` / `knowledge-state` / `evidence-quarantine` / `task-attribution` / `team-export-snapshot-revocation` / `rfc-guards` / `docs-sync` / `security-limits` / `smoke*` / `report` / `panel` / `improve` | 全部通过 |
| `npm test` | 通过（exit 0；全量套件） |

### 3D-2b 注意事项

- `packages/cli/tsconfig.json` 当前仍为 `strict: false`；`tsc -p packages/cli/tsconfig.json --noEmit --strict` 基线约 3030 个错误（TS7006 2014、TS18046 155、TS7031 150、TS2339 136、TS7053 124、TS7005 109 等），是下一批 strict 收尾的起点。
- 对照 HEAD `.mjs` 检查过本批被删行，均为导入/签名/类型注解行，无运行时参数被吞。

## M3 收尾：strict 开启、版本 bump 与最终回归（已完成）

### strict 开启与类型清零

- `packages/cli/tsconfig.json` 的 `strict` 设为 `true`；`packages/cli/src` 全部 151 个 `.ts` 文件在 strict 下 0 errors。
- 以 TypeScript Compiler API 脚本为 143 个文件批量补显式 `any` 参数/变量与空对象/空数组标注（约 4533 处）；移除 `for...of` 变量上不合法的类型注解（TS2483），再逐文件处理剩余 `unknown`、可空、`never[]`、索引与递归返回类型错误。
- 少量运行时等价修正：`selectTargets(...) ?? []`、`Object.assign` 合并 tail 信息、`die`/`dieBlock`/`invalid`/`missing` 标注 `never`、`(produced ?? 0) > 0`、`pruned === null || ledger === null` 等。
- 白盒源码正则测试容忍类型注解：`rfc-guards.mjs` 的 `COMMAND_GROUPS`、`docs-sync.mjs` 的 `COMMAND_GROUPS` 查找、`smoke-contracts-cli.mjs` 的 `skillDirNames(scope` 断言。

### 版本 bump 与文档清理

- `@nebis/cli`、`@nebis/nebis` 及根 `package.json` 从 `0.6.8` bump 到 `0.6.9`；`@nebis/nebis` 的 `@nebis/cli` 精确依赖与 `package-lock.json` 同步。
- README 包表/lockstep 声明、`docs/testing/version-compatibility.zh-CN.md` 当前版本行、`docs/product/*`/`docs/guides/first-value.zh-CN.md` 的当前版本引用同步为 `0.6.9`；历史宿主验证记录保留当时版本 `0.6.8`。`version-compatibility.mjs` 改为读取当前 `packages/cli/package.json` 版本，避免下次 bump 硬编码失败。
- `AGENTS.md` 目录速查中 CLI 源文件名改为 `.ts`（dsh/opencode/ui/bin 例外保持 `.js`/`.mjs`）；README 中英文的 `adapters-catalog.ts`；技能文档 `risk-rules.md` 的 `src/risk.ts`、`adapters.ts`。
- 活跃文档中 CLI 源码链接文字、可无歧义识别的源码 `.mjs` 引用改为 `.ts`；spec-05/07/10/14/16 与 `recall-quality` 的源码引用同步；测试 `.mjs` 引用、`bin/*.mjs`、`ui/server.mjs`、`examples/*.mjs`、dsh/opencode 源文件与 `docs/archive/**`、RFC-0004、本交接历史记录保持原样。

### M3 最终验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/cli --noEmit`（strict: true） | 0 errors |
| `npm run typecheck` / `npm run build` | 通过 |
| `npm test`（strict 后） | 通过（exit 0；全量套件） |
| `npm run eval:gate` | PASS（recall R@3=100%、Precision=66.67%、bilingual R@3=100%、FalseRecall=0%、effectiveness R@3=100%、suppression=100%、FixRate=100%） |
| `npm run verify:install` | 通过（7 packages，CLI 0.6.9） |
| `node --test .github/scripts/release.test.mjs` | 25/25 通过 |
| `node packages/cli/test/version-compatibility.mjs` | 5/5 通过 |
| 版本 bump 与文档清理后 `npm test` | 通过（exit 0；全量套件） |

### M3 注意事项

- `strict: true` 下大量类型为显式 `any`（迁移期策略）；后续可按模块逐步收紧具体类型，但不得改变运行时行为。
- `packages/cli/src` 已无 `.js`/`.mjs` 残留；`packages/cli/bin/*.mjs`、`packages/cli/ui/server.mjs`、`packages/cli/examples/*.mjs` 为 RFC T7 明确例外。
- 工作区改动仍未提交；不要 revert 其它会话的未提交改动。

## M4 Phase 4：`packages/dsh`（已完成）

### M4 已完成改动

- **Node 侧 9 个根文件迁 TS**：`index`、`panel`、`panel-kernel`、`panel-validation`、`assistant`、`reflection`、`shortcuts`、`receipts`、`turn-usage` → `packages/dsh/src/*.ts`；新增 `packages/dsh/tsconfig.json`（`rootDir: src`、`outDir: dist`、`strict: true`，排除 `src/client`），并加入根 `tsconfig.json` references。`main`、`exports["."]`、`exports["./panel"]` 指向 `dist/`，`files` 改为 `dist` + `client.js` + 静态资源；`shortcuts.ts` 的 `new URL('../package.json', import.meta.url)` 适配 dist 位置。全部 9 文件 strict 下 0 errors。
- **客户端拆分为 TS 模块**：`client-parts/*.js`（13 片段）重组为 `packages/dsh/src/client/` 下 15 个 TS 模块：`host.ts`、`constants.ts`、`i18n/en.ts`、`i18n/zh.ts`、`styles.ts`、`store.ts`、`views/common.ts`、`views/flow.ts`、`views/chains.ts`、`views/proposals.ts`、`views/assets.ts`、`views/shortcuts.ts`、`views/workspace.ts`、`views/panel.ts`、`index.ts`；模块间通过 ESM import/export 组织，`index.ts` 默认导出插件对象。
- **esbuild 构建**：`packages/dsh/tools/build-client.mjs` 改为 esbuild 确定性打包（`bundle: true`、`format: 'cjs'`、`platform: 'browser'`、`target: 'es2020'`、`external: ['react']`、`absWorkingDir` 仓库根、LF 输出、`--check`）；banner 预置 `module`/`exports`，footer `return module.exports.default ?? module.exports;`。新增 `packages/dsh/tsconfig.client.json`（`composite: false`、`noEmit: true`、`lib: ["ES2022","DOM","DOM.Iterable"]`、`types: ["react"]`、`strict: true`）；根脚本新增 `typecheck:client` 并纳入 `npm run typecheck`。
- **测试与脚本适配**：14 个 cli 测试的 `../../dsh/*.js` 导入改为 `../../dsh/dist/*.js`；`panel.mjs` 的 dsh `files`/`exports` 断言改 `dist`，源码正则容忍 esbuild 双引号/`var` 常量；`risk-hardening.mjs` 的 oversized 断言改 `src/client/`；`quality-report.mjs` 扫描 `src` 递归并移除 `client-parts` 特判；`p1-hybrid-recall-quality.mjs` 的路径夹具同步。
- **真实宿主验证**：在隔离 `DSH_HOME=/tmp/dsh-verify` 下从默认 web 模板创建临时 profile，链接本地 `packages/dsh`，用真实 DSH 0.4.0-rc.1 启动临时 web 宿主（未改动现有 profile/服务）。宿主页面引用 `@nebis/dsh/client.js`；从宿主拉取的合并插件 bundle 含新 esbuild 特征 `function request(route, body = void 0)` 与 `api/nebis/revision`；真实宿主 `POST /api/nebis/revision` 返回 200（只读请求）。临时宿主已停止。随后按 RFC 删除 `packages/dsh/client-parts/`。
- **版本与文档**：`@nebis/dsh` 从 `0.6.5` bump 到 `0.6.6`；README 中英文包表、`docs/testing/version-compatibility.zh-CN.md`、`package-lock.json` 同步；README/AGENTS/dsh README 与活跃 docs 的 dsh 路径与 `client-parts/` 描述更新为 `src/*.ts`/`src/client/`；历史 DSH 验证记录仍保留当时版本 `0.6.5`。`docs/archive/**`、RFC-0004 与本交接历史记录保留历史路径。

### M4 验证证据

| 命令 | 结果 |
| --- | --- |
| `tsc -b packages/dsh --noEmit`（strict: true） | 0 errors |
| `npm run typecheck:client` | 0 errors |
| `npm run typecheck` / `npm run build` / `npm run client:check` | 通过 |
| `npm test`（M4 后、清理 `client-parts/` 前后） | 通过（exit 0；全量套件） |
| `npm run quality` | 通过（`client.js` 仍为 generated source；`src/client` 纳入统计） |
| `panel.mjs`（100/100）、`dsh-assistant`、`dsh-reflection`、`dsh-shortcuts`、`dsh-receipts`、`plugins`、`risk-hardening`、`e2e-hosts` | 全部通过 |
| `npm run eval:gate` | PASS |
| `npm run verify:install` | 通过（7 packages，CLI 0.6.9） |
| `node .github/scripts/release.mjs dry-run`（`npm_config_cache=/tmp/npm-cache`） | 7 包 dry-run 通过（`@nebis/dsh@0.6.6`） |
| `node --test .github/scripts/release.test.mjs` | 25/25 |
| `node packages/cli/test/version-compatibility.mjs` | 5/5 |

### M4 注意事项

- 真实宿主验证覆盖：真实 DSH web 宿主加载本地插件、引用并下发新 `client.js`、Node 侧路由 200；后续已补充隔离 DSH 桌面端的真实 UI 走查与迁移后复核，见下文“后续加固”。
- `packages/dsh/src/client` 下模块使用显式 `any` 参数/局部类型以保持迁移期 strict 通过；`host.ts` 通过 `declare const require` 保留宿主 `require('react')` 注入。
- `docs/rfc-0004-typescript-migration.zh-CN.md` 与本文件的历史 M4 交接说明仍含 `client-parts/` 字样，属于迁移历史记录；`docs/archive/**` 同样保留。

## 后续加固：DSH 桌面 UI 走查、验证重跑与显式 `any` 收紧（2026-12-29）

### 真实 DSH 桌面 UI 走查与迁移后复核

- **隔离环境**：临时 `DSH_HOME=/tmp/dsh-ui-verify`（桌面 profile 链接本地 `packages/dsh`，CLI 指向 `packages/cli/bin/nebis.mjs` 0.6.9）、独立 Electron `user-data-dir=/tmp/dsh-ui-userdata`、临时 `HOME=/tmp/dsh-ui-home`；未改动现有桌面 profile 或个人真实存储。
- **桌面 UI 走查**：真实 DSH 0.4.0-rc.1 桌面窗口加载新 `client.js`；侧边栏出现 `nebis` 入口，打开后显示资产库/待办/知识/活动视图，临时库 3 条资产全部列出；资产“详情”内联展开正文、依据来源、复制/下载与信任审计入口；待沉淀页、知识搜索（输入 `shell` 返回 3 条）、活动页操作历史与运行概况均正常显示。全程只读，未点击写回/复制/下载按钮。`检查状态` 按钮已点击，但本次隔离环境未观察到额外结果，不计入通过项。
- **真实会话链路**：使用本地回环模型桩（127.0.0.1:59091）与 `autoRecall: true`，在临时 HOME 中创建 3 条与 DSH 默认工作区项目匹配的用户记忆；真实桌面会话经 `agent/pre-step` 注入 3 条记忆（158 bytes / 40 estimated tokens each），`stats/recalls` 写入对应记录，模型请求含 `nebis 参考数据` 注入消息；`session/event`（`turn/end`）在临时队列写入 `tool=deepseek-harness, source=plugin`；`nebis doctor --scope user --json` 返回 `deepseek-harness` `status=configured, verdict=live`、`ledgerReconciliation.user.ok=true`，版本 0.6.9。
- **项目上下文观察**：从 DSH 默认工作区发起首轮时，临时记忆的项目路径与该工作区不一致，hook 返回 `no-match`（未注入）；补充匹配该工作区的 3 条记忆后下一轮成功注入。这符合用户库按项目上下文筛选的既有语义，不是 hook 失败。
- **验证记录更新**：`docs/testing/product-validation.zh-CN.md` 新增 §3.6 与修订记录；`docs/testing/version-compatibility.zh-CN.md`、`docs/product/known-limitations.zh-CN.md`、README 中英文与 `packages/cli/src/adapters-catalog.ts` 的 DSH 当前证据更新为 `@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`（仍为 `verified-auxiliary`，不升级正式承诺）。

### 显式 `any` 收紧（第一批）

将以下模块的显式 `any` 替换为具体类型/接口，并保持运行时语义：

- CLI：`days`、`limits`、`observed`、`text`、`feedback-ids`、`exposure-key`（`ExposureKey`/`ExposureRow`/`ExposureItem`）、`ranking-policy`（`RankingRow`/`RankingEvidence`/`RankingPolicy`）、`task-summary`（`TaskLike`）、`boundaries`（`TaskBoundary`/`ObserveInput`）、`locale`、`knowledge-state`（`KnowledgeState`/`InternalStateMap`）、`verification-contract`（`EffectReport` 等）。
- DSH：`panel-validation`（`RequestBody`，保留 1 处请求体索引签名）、`receipts`（`Receipt`/`ReceiptState`）、`turn-usage`（`JsonRecord`/`Route`，显式 `any` 31 → 0）。
- 计数变化（当时工作区快照，存在并发会话改动）：`packages/cli/src` 显式 `any` 5461 → 5031；`packages/dsh/src` 966 → 903；客户端 `packages/dsh/src/client` 保持 489。后续可按模块继续收紧，尤其是 `knowledge-review`、`team-policy`、`tasks`、`store`、`skill-trust` 与客户端大文件。

### 本轮验证

| 命令 | 结果 |
| --- | --- |
| `npm run build`（`tsc -b --force`） | 通过；期间修复 `commands-export.ts` 的 `ledgerRecord` 非空断言 |
| `npm run typecheck`（含 `typecheck:client`） | 0 errors |
| `version-compatibility` / `host-support` / `docs-sync` / `rfc-guards` | 全部通过 |
| `panel` / `dsh-assistant` / `dsh-reflection` / `dsh-shortcuts` / `dsh-receipts` / `plugins` | 全部通过 |
| `knowledge-state` / `attribution` / `task-attribution` / `smoke` / `smoke-adapters` | 全部通过 |
| 全量 `npm test` | 通过（修复 `commands-export.ts` 并避开并发构建后重跑，exit 0） |

### 显式 `any` 清零（第二轮，2026-12-29）

- 起点（工作区快照，TypeScript AST `AnyKeyword` 计数）：`packages/cli/src` 4,783 个 / 118 文件；`packages/dsh/src` 893 个 / 18 文件（含客户端 482 个 / 11 文件）。与口头进度（CLI 4,742/117、DSH 891/16）的小差异来自统计口径与工作区快照。
- 结果：`packages/cli/src` **0 个 / 0 文件**；`packages/dsh/src` **0 个 / 0 文件**。
- 方法：按模块分批收紧（store/task-log/record/lifecycle、knowledge/governance、health/inspect/corrections、recall/trace/tasks、team/publish、proposal/risk/replay、wire/adapters/export/import、commands、assets/report/views/gc/backup、dsh Node、dsh client），并处理公共基座：`util.ts` 的 `readJson`/`readJsonl` 默认泛型由 `any` 改为 `unknown`；`types.ts` 新增 `CliFlags`/`CliFlagValue`/`JsonObject` 与 risk 输入类型；`scope.ts` 的 `ResolvedConfig` 补充已知配置键可选类型；`cli-core.ts` 新增 `TeamStateLike`/`ResolvedContext` 等。
- 禁止手段：未新增 `@ts-ignore`/`@ts-expect-error`/`eslint-disable`，未定义 any 别名或 `T = any` 默认泛型；统一使用具体接口、联合类型、类型谓词、`unknown` + 窄化，保持 `import type`、`verbatimModuleSyntax` 与 `erasableSyntaxOnly` 约束。
- 运行时等价：各批次逐文件对照 HEAD 复核；只读复核代理对 CLI 与 DSH 完成批次做类型剥离后的 JS 对比，未发现真实运行时行为变化（等价改写包括 `typeof` 前置守卫、`Object.assign` 合并、`??`/可选链；`replay-docker` 镜像校验保留原 `RegExp.test` 的字符串化语义，`export-pack` 私有函数保留唯一调用点参数）。
- 循环依赖修复：类型收口引入的 7 个 type-only 循环（`risk` ↔ `risk-config`/`risk-gates`、`skill-trust` ↔ `inspect-shared`、`publish-plan` ↔ `remote-provider`、`trace` ↔ `trace-format`、`report` ↔ `report-html`/`report-format`）通过把共享类型/纯函数移到无依赖模块消除（`types.ts`、`trace-format.ts`、`report-helpers.ts`、`remote-provider.ts`，`skillFileIssues` 归入 `skill-trust.ts`）；`rfc-guards.mjs` 12/12 通过。
- 测试适配：`smoke-contracts-cli.mjs` 的 batch id 源码断言容忍 `newBatchId(): string` 的返回类型注解（行为断言不变）。

#### 第二轮验证

| 命令 | 结果 |
| --- | --- |
| `node .tmp/any-count.mjs`（AST `AnyKeyword`） | CLI 0/0 文件、DSH 0/0 文件 |
| `npm run typecheck`（含 `typecheck:client`） | 0 errors |
| `npm run build` / `npm run client:check` | 通过；`client.js` 与 `src/client/` 一致 |
| `npm test` | 通过（exit 0；含 `smoke-contracts-cli` 65/65、全量套件） |
| `npm run quality` / `npm run eval:gate` / `npm run verify:install` | 通过 / PASS / 7 packages，CLI 0.6.9 |
| `rfc-guards` / `smoke` / `report` / `risk-hardening` / `pending-tx-contract` / `docs-sync` | 全部通过 |

## 最终验证记录

- Phase 0 完成后（2026-12-29）：`npm run typecheck`、`npm run build`、`npm test`（exit 0）、`npm run quality`、`node packages/cli/test/rfc-guards.mjs`、`version-compatibility.mjs`、`docs-sync.mjs`、`risk-hardening.mjs`、`node --test .github/scripts/release.test.mjs`、`npm run verify:install` 全部通过。
- M1 完成后（2026-12-29）：`npm run typecheck`、`npm run build`、provider 测试 32/32、`version-compatibility.mjs` 5/5、`docs-sync.mjs` 9/9、`rfc-guards.mjs` 12/12、`release.test.mjs` 25/25、`npm run verify:install`、`npm run quality`、`npm test`（exit 0）全部通过。
- M2 完成后（2026-12-29）：`tsc -b packages/registry --noEmit` 0 errors；`npm run typecheck`、`npm run build`、registry 测试 23/23 + 9/9、4 个 cli 跨包测试、`version-compatibility.mjs` 5/5、`release.test.mjs` 25/25、`npm run verify:install`、`docs-sync.mjs` 9/9、`rfc-guards.mjs` 12/12、`npm run quality`、`npm test`（exit 0）全部通过。
- M3 完成后（2026-12-29）：`packages/cli` `strict: true` 下 `tsc -b packages/cli --noEmit` 0 errors；`npm run typecheck`、`npm run build`、`npm test`（exit 0，strict 后）、`npm run eval:gate`（PASS）、`npm run verify:install`（7 packages，CLI 0.6.9）、`node --test .github/scripts/release.test.mjs`（25/25）、`version-compatibility.mjs`（5/5）、版本 bump 与文档清理后 `npm test`（exit 0）全部通过。
- M4 完成后（2026-12-29）：`packages/dsh` Node 侧 strict 0 errors、`npm run typecheck:client` 0 errors；`npm run typecheck`、`npm run build`、`npm run client:check`、`npm run quality`、`panel.mjs`（100/100）、`dsh-*`、`plugins.mjs`、`risk-hardening.mjs`、`e2e-hosts.mjs`、`npm run eval:gate`（PASS）、`npm run verify:install`（7 packages）、`release.mjs dry-run`（7 包，`@nebis/dsh@0.6.6`）、`release.test.mjs`（25/25）、`version-compatibility.mjs`（5/5）、清理 `client-parts/` 后 `npm test`（exit 0）全部通过；隔离真实 DSH 0.4.0-rc.1 web 宿主加载本地插件并下发新 `client.js`，`POST /api/nebis/revision` 返回 200。
- 后续加固完成后（2026-12-29）：隔离 DSH 0.4.0-rc.1 桌面端真实 UI 走查（资产/详情/待沉淀/知识搜索/活动）与真实会话链路（`agent/pre-step` 注入 3 条记忆、`turn/end` 写入 `plugin`、doctor `verdict=live` 且 `ledgerReconciliation` ok）通过；第一批显式 `any` 收紧（CLI 5461→5031、dsh 966→903；含 `turn-usage` 31→0）后 `npm run build`、`npm run typecheck`、`npm run eval:gate`、`npm run client:check`、相关定向测试与全量 `npm test` 通过（exit 0）。期间遇到并发会话重建 `dist/` 导致的一次瞬时失败，重新构建后重跑通过。
- 显式 `any` 清零完成后（2026-12-29）：CLI 4,783→0（含 `any` 文件 118→0）、DSH 893→0（含 `any` 文件 18→0）；`npm run typecheck`、`npm run build`、`npm run client:check`、`npm run quality`、`npm run eval:gate`（PASS）、`npm run verify:install`（7 packages，CLI 0.6.9）、`rfc-guards`（12/12）、全量 `npm test`（exit 0）全部通过。
- 注意：并发提交 `5963f69` 已把 Cursor 文档调整合并；当前工作区仍保留 TS 迁移改动与其他未提交改动，交接时不要覆盖。
