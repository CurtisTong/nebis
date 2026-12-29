# RFC-0004：Monorepo 全面迁移至 TypeScript 实施计划

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RFC-0004 |
| **状态** | Draft（核心决策已对齐，待启动 Phase 0） |
| **编写日期** | 2026-12-29 |
| **基线提交** | `f6aba75`（v0.6.8） |
| **相关文档** | [AGENTS.md](../AGENTS.md) · [RFC-0002](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [.github/workflows/test.yml](../.github/workflows/test.yml) · [.github/workflows/release.yml](../.github/workflows/release.yml) |

> **本文档是什么**：定义 `nebis` monorepo 从纯 JS/ESM（`.mjs`/`.js`）渐进迁移到完整 TypeScript 的技术方案、包级映射、CI/守卫适配与分阶段验收标准。本 RFC **只做语言与构建工程迁移，不改变 CLI 命令面、数据存储格式、离线边界或运行时行为**。

---

## 0. 决策总表（一页纸结论）

| 编号 | 议题 | 已拍板结论 | 关键边界 |
| --- | --- | --- | --- |
| **T0** | 迁移目标 | **完整的 `.ts` 开发体验**：源码统一迁为 `.ts`，经 `tsc -b` 编译产出 `dist/` + `.d.ts` | 不采用仅 JSDoc 方案；同时严格保留“对外零运行时依赖” |
| **T1** | Node.js 下限 | **保留 `engines.node >= 20`**（CI 矩阵维持 Node 20 / 22） | 发布产物和 CI 运行编译后的 JS；开发依赖锁定 `@types/node@^20` 防止误用高版本 API |
| **T2** | 语法子集 | 开启 **`erasableSyntaxOnly: true`** 与 **`verbatimModuleSyntax: true`** | 禁用 `enum`/`namespace`/参数属性，保证编译产物干净 1:1 映射，并兼容本地 Node 22.18+/24 原生 type stripping |
| **T3** | 渐进过渡策略 | **`.mjs` → `.js`（纯改名）→ 逐批 `.ts`**，`tsc` 开启 `allowJs: true` 输出到 `dist/` | 因各包已声明 `"type": "module"`，`.js` 与 `.ts` 编译后同为 `dist/*.js`，单文件迁移对其他模块与测试零破坏 |
| **T4** | `packages/dsh/client-parts/` | **顺手改造**：拆分文本拼接片段为标准 TS 模块，改用 `esbuild` 打包生成单文件 `client.js` | 保持 `window.__ModuleLoader__.load({ id: '@nebis/dsh', factory(require) { ... } })` 宿主契约不变 |
| **T5** | 测试文件 | **暂保留 `.mjs` 作为迁移护栏**（约 131 个测试文件、5.8 万行） | 测试导入统一切换到 `dist/`，确保迁移期回归基线不动；后续新测试按需用 TS |
| **T6** | 严格模式 | 初期 `strict: false` 保进度，**按包完成后逐包开启 `strict: true`** | 最终所有已迁包均需通过 `strict: true`（`noImplicitAny`、`strictNullChecks` 等） |

---

## 1. 背景与现状盘点

### 1.1 仓库规模基线

| 包目录 | 包名 | 源码文件数（不含 test） | 测试文件数 | 特殊形态 / 约束 |
| --- | --- | --- | --- | --- |
| `packages/cli` | `@nebis/cli` | ~154（`src/` 150 + `bin/` + `ui/`） | 131 | 零运行时依赖、离线守卫、`builtin/` 非代码资产、`nebis-ui` 本机桥接 |
| `packages/dsh` | `@nebis/dsh` | 25（Node 侧 + 13 个 `client-parts/*.js`） | 在 `cli/test/` 中覆盖 | `client-parts/` 目前靠 `build-client.mjs` 纯文本拼接为 `client.js` |
| `packages/registry` | `@nebis/registry` | 11 | 3 | 独立 bin `nebis-registry` |
| `packages/provider-gbrain` | `@nebis/provider-gbrain` | 8 | 2 | 独立 bin `nebis-provider-gbrain` |
| `packages/nebis` | `@nebis/nebis` | 1 | 0 | `npx` 转发壳，依赖 `@nebis/cli` |
| `packages/opencode` | `@nebis/opencode` | 1（`nebis.js`） | 集成在 `cli/test/` | 会被 `nebis adapters` 直接拷贝至 `.opencode/plugin/nebis.js` |
| `packages/skill` | `@nebis/skill` | 0（纯 Markdown） | 0 | 无需改造 |

全仓源码约 **68.8k 行**，测试约 **58.2k 行**。

### 1.2 必须守住的既有硬约束

1. **零运行时依赖**：`@nebis/cli` 等子包 `dependencies` 为空（仅 `@nebis/nebis` 依赖 `@nebis/cli`），由 `packages/cli/test/rfc-guards.mjs` 强制守卫。
2. **离线内核边界**：`packages/cli/src` 与 `packages/cli/bin` 不得引入网络模块或发起网络调用，由 `rfc-guards.mjs` 与 `.github/workflows/test.yml` 双重守卫。
3. **测试与脚本直引路径**：
   - `packages/cli/test/` 中存在 **343 处** `from '../src/*.mjs'` 导入；
   - 测试、脚本与 CI 中存在 **57 处** 直接调用 `packages/cli/bin/nebis.mjs`。
4. **打包与离线安装验证**：`scripts/verify-install.mjs` 与 `test.yml` 的 `packaged` job 会对所有非 private 包执行 `npm pack`，在离线环境中安装并检查全部 6 个 `bin`、`builtin/defaults.json` 与 `opencode` 插件拷贝。

---

## 2. 技术方案与工具链设计

### 2.1 根目录 `devDependencies` 与脚本

仅在根 `package.json` 添加开发依赖，任何发布包不新增运行时依赖：

```json
{
  "devDependencies": {
    "typescript": "^5.8.0",
    "@types/node": "^20.17.0",
    "esbuild": "^0.25.0",
    "@types/react": "^18.3.0"
  },
  "scripts": {
    "build": "tsc -b && npm run client:build && node packages/opencode/tools/build.mjs",
    "typecheck": "tsc -b --noEmit",
    "clean": "tsc -b --clean"
  }
}
```

### 2.2 `tsconfig` 分层设计

1. **根目录 `tsconfig.base.json`**（共享基线）：
   ```json
   {
     "compilerOptions": {
       "target": "ES2022",
       "module": "NodeNext",
       "moduleResolution": "NodeNext",
       "lib": ["ES2023"],
       "composite": true,
       "declaration": true,
       "declarationMap": true,
       "sourceMap": true,
       "allowJs": true,
       "erasableSyntaxOnly": true,
       "verbatimModuleSyntax": true,
       "forceConsistentCasingInFileNames": true,
       "skipLibCheck": true,
       "strict": false
     }
   }
   ```
2. **根目录 `tsconfig.json`**（Solution tsconfig，`files: []`，`references` 列出参与编译的包）。
3. **各包 `packages/<pkg>/tsconfig.json`**：
   - 继承 `../../tsconfig.base.json`；
   - `rootDir: "src"`、`outDir: "dist"`（`packages/cli` 如包含 `ui/`，可将 `ui/server.ts` 归入 `src/ui/server.ts` 或设置 `rootDir: "."`）；
   - 按包完成度独立切换 `"strict": true`；
   - `packages/dsh` 前端单独配 `tsconfig.client.json`（`lib: ["ES2022", "DOM"]`、`noEmit: true`，仅做类型检查，产物由 `esbuild` 输出）。

### 2.3 扩展名与零痛点渐进机制

- **为什么选 `.mjs` → `.js` → `.ts`（而非长期保留 `.mts`）**：
  - 全部包已声明 `"type": "module"`，`.js` 即标准 ESM，社区工具链（IDE、linter、bundler）支持最好。
  - 在某个包进入迁移前，先做一次**纯改名提交**：将 `src/**/*.mjs` 改名为 `.js`，并将该包测试的 `../src/*.mjs` 切到 `../dist/*.js`。
  - 此后每次把任意 `src/foo.js` 改为 `src/foo.ts`，其编译产物依然是 `dist/foo.js`——**其余未迁文件与 131 个测试的 import 路径完全不变**，支持按小 PR 分批合入、随时全量回归。
- **`bin/` 薄壳保留**：
  - `packages/cli/bin/nebis.mjs`、`bin/nebis-mcp.mjs`、`ui/server.mjs` 仅 20 行左右（EPIPE 处理与 `main()` 入口），保留薄壳指向 `../dist/...`，避免大面积改动外部文档与 57 处测试命令路径；待主体迁完后再按需决定是否一并迁为 TS 编译产物。
- **非代码资产路径同构**：
  - `packages/cli/src/` 中通过 `new URL('../builtin/...', import.meta.url)` 读取 `packages/cli/builtin/`。
  - 因为 `packages/cli/dist/` 与 `packages/cli/src/` 处于同一目录层级，`../builtin/...` 在构建后依然准确命中，无需额外拷贝 `builtin/` 到 `dist/`。

---

## 3. 各包改造清单

| 包 | 源码布局 | 构建工具 | `package.json` 关键变更 |
| --- | --- | --- | --- |
| **`packages/cli`** | `src/**/*.ts`（含原 `ui/server` 逻辑） | `tsc -b` | `exports["."]` → `{ "types": "./dist/api.d.ts", "default": "./dist/api.js" }`；`files` 改为 `["bin/", "dist/", "builtin/", "ui/", "examples/", "README.md"]` |
| **`packages/nebis`** | 保留极薄 `bin/nebis.mjs` 或迁 `src/nebis.ts` → `dist/nebis.js` | `tsc -b`（若迁） | 仅 1 文件，优先保持 `bin/nebis.mjs` 指向 `@nebis/cli` 不变或直接编 `dist/` |
| **`packages/registry`** | `src/**/*.ts`，`bin/nebis-registry.mjs` 薄壳 | `tsc -b` | `files` 改为 `["bin/", "dist/", "README.md"]` |
| **`packages/provider-gbrain`** | `src/**/*.ts`，`bin/nebis-provider-gbrain.mjs` 薄壳 | `tsc -b` | `files` 改为 `["bin/", "dist/", "README.md", "README.zh-CN.md"]` |
| **`packages/opencode`** | `src/nebis.ts` | `esbuild`（单文件 ESM 输出 `./nebis.js`） | `files` 仍打 `nebis.js` + `nebis-adapter.json`；宿主拷贝契约完全不变 |
| **`packages/dsh`** | Node 侧：`src/*.ts` → `dist/*.js`<br>前端：`src/client/**/*.ts` → `client.js` | Node 侧 `tsc -b`<br>前端 `esbuild` | `main`/`exports` Node 侧指向 `./dist/*.js`；`./client` 仍指向 `./client.js`；`files` 改打 `dist/` + `client.js` + 静态资源 |
| **`packages/skill`** | 无代码 | 无 | 不变 |

### 3.1 `packages/dsh/client-parts/` 改造细则

现状：13 个 `client-parts/*.js` 共享外层 `factory(require)` 词法作用域，由 `tools/build-client.mjs` 直接字符串拼接生成 `client.js`。

改造目标：
1. 在 `packages/dsh/src/client/` 下拆分为正规 ESM TypeScript 模块：
   - `host.ts`：集中声明并导出宿主注入依赖（`react`、`@deepseek-ai/dsh-client-*`）及其类型；
   - `constants.ts`、`i18n/en.ts`、`i18n/zh.ts`、`styles.ts`；
   - `store.ts`（`createStore`、`request` 及完整 `PanelState` 类型）；
   - `views/chains.ts`、`views/proposals.ts`、`views/assets.ts`、`views/shortcuts.ts`、`views/workspace.ts`、`views/panel.ts`；
   - `index.ts`：注册入口。
2. 改造 `packages/dsh/tools/build-client.mjs` 为基于 `esbuild` 的确定性构建：
   - `bundle: true`、`format: 'cjs'`、`platform: 'browser'`、`target: 'es2020'`；
   - 将 `react` 与 `@deepseek-ai/dsh-client-*` 标记为 `external`，保留对 `require(...)` 的调用；
   - 通过 `banner` / `footer` 包裹为：
     ```js
     window.__ModuleLoader__.load({
       id: '@nebis/dsh',
       factory(require) {
         // esbuild bundle
       },
     });
     ```
   - 继续支持 `--check` 校验构建产物与 `client.js` 一致（保持 `npm run client:build` / `npm run client:check` 既有工作流；后续如确认无需入库 `client.js`，可在 Phase 4 结束时再决定是否移入 `.gitignore`）。

---

## 4. CI、发布、守卫与脚本适配清单

| 文件 | 当前行为 | 需要做的适配 |
| --- | --- | --- |
| `.github/workflows/test.yml` | 无 `npm ci` 步骤；直接运行测试与打包 | ① 各 job（`test`、`docker-replay-integration`、`packaged`、`registry`、`windows-e2e`）增加 `npm ci` + `npm run build`；② 主 `test` job 增加 `npm run typecheck`；③ `kernel stays offline` 同步扫描 `packages/cli/src`、`packages/cli/dist`、`packages/cli/bin` |
| `.github/workflows/release.yml` | 直接跑 `npm test` 并 `npm publish` | `publish` job 增加 `npm ci && npm run build`；检查待发布包 `dist/` 存在 |
| `packages/cli/test/rfc-guards.mjs` | 仅扫描 `.mjs`，`REMOVED_SOURCES` 硬编码 `.mjs` 后缀 | ① 源码扫描同时覆盖 `.ts`/`.js`/`.mjs`（排除 `dist/`）；② `REMOVED_SOURCES` 改为按去后缀名或双后缀检查；③ 保持对 `@nebis/cli` 零运行时依赖的严格断言 |
| `scripts/quality-report.mjs` | `CODE_EXTS` 仅含 `.mjs/.js/.cjs`；对所有源码跑 `node --check` | ① `CODE_EXTS` 加入 `.ts`（已自动跳过 `dist/`）；② `checkSyntax` 仅对 `.mjs/.js/.cjs` 执行 `node --check`，`.ts` 交由 `tsc --noEmit` 检查，避免 Node 20 下 `node --check *.ts` 报错 |
| `scripts/verify-install.mjs` | 离线 `npm pack` + 全局/npx 安装验证 | 验证 `dist/` 与 `bin/` 打包完整性；确认离线安装仍零外部依赖拉取 |
| `.gitignore` | 未忽略 TS 构建产物 | 增加 `packages/*/dist/`、`*.tsbuildinfo` |
| `AGENTS.md` | 写明源码位置与验证命令 | 更新目录速查与本地构建/类型检查说明（`npm run build`、`npm run typecheck`） |

---

## 5. 分阶段实施路线（Phase 0 ~ Phase 4）

每个 Phase 独立合入主干，**不允许出现“半迁移导致主干红灯”的窗口期**。

### Phase 0：基础设施与构建链路
- **范围**：根 `package.json`（`devDependencies` + `build`/`typecheck`/`clean`）、`tsconfig.base.json`、根 `tsconfig.json`、`.gitignore`、`test.yml`、`release.yml`、`scripts/quality-report.mjs`、`rfc-guards.mjs` 扩展名兼容。
- **退出标准**：
  - `npm ci && npm run typecheck && npm run build && npm test && npm run quality` 在本地与 CI（Node 20 / 22 + Windows E2E + `packaged`）全绿。

### Phase 1：外围小包试点（4 个包）
- **顺序**：`packages/provider-gbrain`（8 文件）→ `packages/registry`（11 文件）→ `packages/opencode`（1 文件 + `esbuild`）→ `packages/nebis`（1 文件）。
- **目标**：在小范围内跑通 `tsc -b`、`dist/` 打包、`bin` 权限、跨平台路径与 `strict: true`。
- **退出标准**：
  - 4 个包全部启用 `strict: true`；
  - `npm run verify:install` 与 CI `registry` / `packaged` / `windows-e2e` 全绿。

### Phase 2：`packages/cli` 切换 `dist/` 与核心类型立柱
- **动作**：
  1. 一次纯机械改名提交：`packages/cli/src/*.mjs` → `.js`，`bin/` 薄壳与 343 处测试导入统一切至 `../dist/*.js`，验证零行为变更；
  2. 新增 `packages/cli/src/types.ts`（或按领域拆分 `types/*.ts`），为最高频共享数据契约建立权威类型定义：
     - 信号与记录（`Signal`、`TurnRecord`、`CorrectionCandidate`）
     - 存储与账本（`ScopeLayout`、`LedgerEntry`、`PendingTx`）
     - 提案、风险与回放（`Proposal`、`RiskClassification`、`ReplayCard`、`ReplayResult`）
     - 团队策略与签名（`TeamManifest`、`TeamPolicy`、`TrustReport`）
     - 对外编程接口（`api.ts` 导出签名）
- **退出标准**：
  - `npm run build && npm test` 全绿（131 个测试全部运行在 `dist/` 产物上）。

### Phase 3：`packages/cli` 分层迁移 150 个源码文件
按依赖图**自底向上**分 4 批迁 `.js` → `.ts`，每批一个或多个独立 PR：

| 批次 | 模块范围 | 重点 |
| --- | --- | --- |
| **3A：L1 原语与存储层** | `util`、`days`、`limits`、`scope`、`task-log`、`task-summary`、`ranking-policy`、`exposure-key`、`store*`、`ledger`、`zip` | 落地最底层类型，消除隐式 `any` |
| **3B：业务内核与治理** | `hook`、`correction*`、`record`、`lifecycle`、`proposal*`、`risk*`、`replay*`、`governance`、`govern-*`、`knowledge-review`、`recall*`、`team*`、`publish*`、`validate`、`secrets` | 复用 Phase 2 核心类型，重点校验事务与 fail-closed 边界 |
| **3C：CLI 分发与命令族** | `cli-core`、`cli-flags`、`cli-stdin`、`commands-*.ts`、`cli`、`api` | 为对外 `exports["."]` 输出完整 `.d.ts` |
| **3D：宿主适配与资产 UI** | `adapters`、`wire*`、`export*`、`assets-ui*`、`ui/server` | 收尾剩余文件后，在 `packages/cli/tsconfig.json` 开启 `strict: true` |

- **退出标准**：
  - `packages/cli` 无残留 `.js`/`.mjs` 源码，开启 `strict: true`；
  - `npm run typecheck && npm run build && npm test && npm run eval:gate` 全绿。

### Phase 4：`packages/dsh` 改造与收官
- **动作**：
  1. Node 侧（`index`、`panel`、`panel-kernel`、`panel-validation`、`assistant`、`reflection`、`shortcuts`、`receipts`、`turn-usage`）迁至 `src/*.ts` → `dist/*.js`，开启 `strict: true`；
  2. `client-parts/*.js` 拆分为 `src/client/**/*.ts`，以 `esbuild` 驱动 `tools/build-client.mjs` 生成 `client.js`；
  3. 更新 `AGENTS.md`、贡献文档，并清理过渡期遗留配置（如全仓统一开启 `strict: true`、关闭 `allowJs`）。
- **退出标准**：
  - `npm run client:check`、`panel.mjs`、`dsh-*.mjs`、`e2e-hosts.mjs` 全绿；
  - 全仓所有非文档包均为 `strict: true` TypeScript，CI 全矩阵通过。

---

## 6. 风险与缓解措施

| 风险 | 表现 | 缓解措施 |
| --- | --- | --- |
| **误用 Node 22/24 新 API** | 本地 Node 24 通过，CI Node 20 运行时报 `not a function` | 锁定 `@types/node@^20` 作为编译期类型墙，配合 CI Node 20 矩阵兜底 |
| **相对路径 / 资产丢失** | `builtin/defaults.json` 或 `ui` 文件在 `npm pack` 后找不到 | `dist/` 与 `src/` 保持目录层级一致；每阶段跑 `npm run verify:install` 和 CI `packaged` job |
| **`dsh` 浏览器面板回归** | 拆模块后 `esbuild` 打包产物与宿主 `__ModuleLoader__` 不兼容 | 用 `format: 'cjs'` + external `require` + `banner/footer` 1:1 复刻包装格式，先在本地 DSH 宿主实测验证再删旧 `client-parts/` |
| **发包前忘跑 `build`** | `npm pack` 打进过期的 `dist/` | CI `release.yml` 与 `test.yml` 强制先 `npm run build`；各包按需配置 `prepack` 校验 |
| **迁类型时顺手改了逻辑** | 引入难以定位的行为差异 | 严格遵守“先纯改名切 `dist/` → 再加类型不改逻辑”，用保留的 131 个 `.mjs` 测试做不变量护栏 |

---

## 7. 明确不做的事（Non-goals）

1. **不借迁移重构业务逻辑或拆分大文件**（除非 `dsh/client-parts` 模块化所必需），避免语义变更与类型迁移混在一起。
2. **不一次性重写 131 个测试文件为 TS**，测试继续作为稳定的黑盒/白盒回归护栏。
3. **不引入任何运行时依赖**（如 `zod`、`commander`、`chalk` 等），保持 `@nebis/cli` 零运行时依赖定位。
4. **不改变 CLI 命令面、JSON 输出契约、存储目录结构与 team manifest 格式**。
