# RFC-0004：Monorepo 渐进迁移至 TypeScript 实施计划

| 字段 | 内容 |
| --- | --- |
| **文档编号** | RFC-0004 |
| **状态** | 已完成（2026-12-29，Phase 0–4 与类型硬化均已落地，见提交 `c4a322c..e5f200f`；实施记录见 [ts-migration-handoff.zh-CN.md](./ts-migration-handoff.zh-CN.md)） |
| **编写日期** | 2026-12-29 |
| **基线提交** | `456bb13`（v0.6.8，含 SPEC-20 收尾） |
| **相关文档** | [AGENTS.md](../AGENTS.md) · [RFC-0002](./rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [RFC-0003](./rfc-0003-agent-skills-trust-positioning.zh-CN.md) · [README.md](../README.md) · [README.zh-CN.md](../README.zh-CN.md) · [docs/README.md](./README.md) · [SPEC-14](./spec-14-ui-version-diff-audit-and-rollback.zh-CN.md) · [.github/workflows/test.yml](../.github/workflows/test.yml) · [.github/workflows/release.yml](../.github/workflows/release.yml) · [.github/scripts/release.mjs](../.github/scripts/release.mjs) |

> **本文档是什么**：定义 `nebis` monorepo 从纯 JS/ESM（`.mjs`/`.js`）渐进迁移到 TypeScript 的技术方案、包级映射、CI/守卫适配与分阶段验收标准。本 RFC **只做语言与构建工程迁移，不改变 CLI 命令面、数据存储格式、离线边界或运行时行为**。
>
> **2026-12-29 修订说明**：初稿基于 `f6aba75` 编写，但与 `456bb13` 的仓库实测存在多处偏差。本次修订修正了基线、规模与引用面统计；明确 `ui/server.mjs`、bin 薄壳、`packages/opencode/nebis.js`、`packages/nebis`、`examples/` 等例外；修正 dsh 客户端 esbuild 包装与 React 类型；补全 Phase 0/1/2/4 的原子改动清单、发布/版本策略、测试源码读取适配与文档同步矩阵。

---

## 0. 决策总表（一页纸结论）

| 编号 | 议题 | 已拍板结论 | 关键边界 |
| --- | --- | --- | --- |
| **T0** | 迁移目标 | **完整的 `.ts` 开发体验**：可迁移源码统一迁为 `.ts`，经 `tsc -b` 编译产出 `dist/` + `.d.ts` | 不采用仅 JSDoc 方案；严格保留“对外零运行时依赖”；明确列出的例外（见 T7）不迁 TS |
| **T1** | Node.js 下限 | **保留 `engines.node >= 20`**（CI 矩阵维持 Node 20 / 22，发布 Node 24） | 发布产物和 CI 运行编译后的 JS；开发依赖锁定 `@types/node@^20` 防止误用高版本 API |
| **T2** | 语法子集 | 开启 **`erasableSyntaxOnly: true`** 与 **`verbatimModuleSyntax: true`** | 禁用 `enum`/`namespace`/参数属性，保证编译产物干净 1:1 映射；类型导入必须使用 `import type`（或 `import { type X }`） |
| **T3** | 渐进过渡策略 | **`.mjs` → `.js`（改名 + 全量改导入）→ 逐批 `.ts`**，`tsc` 开启 `allowJs: true` 输出到 `dist/` | 改名必须与 910 处源码内部 `.mjs` 导入、361 处测试引用、5 处 bin/ui 导入及 `exports`/`files` **同一原子提交**；`.mjs` 输入仍会产出 `.mjs`，不能跳过改名 |
| **T4** | `packages/dsh/client-parts/` | **拆分为标准 TS 模块，改用 `esbuild` 打包生成单文件 `client.js`** | 保持 `window.__ModuleLoader__.load({ id: '@nebis/dsh', factory(require) { ... } })` 契约；factory 必须返回插件对象（`{ name, inject, apply }`）；当前只 external `react`；使用与宿主匹配的 React 19 类型 |
| **T5** | 测试文件 | **暂保留 `.mjs` 作为迁移护栏** | 运行时导入统一切换到 `dist/`；**直接读取/扫描源码的测试必须同步改造**（不能只改 import，否则会失败或静默空转）；后续新测试按需用 TS |
| **T6** | 严格模式 | 初期 `strict: false` 保进度，**按包完成后逐包开启 `strict: true`** | `allowJs` 阶段 JS 不被 `checkJs` 检查，Phase 2 的 0 errors 不代表类型已就绪；Phase 3A 只建立类型骨架与 `any` 清单，`strict` 开启在 3D 统一清零 |
| **T7** | 明确例外与生成物 | 以下保持现状、不迁 TS：`packages/cli/ui/server.mjs`、`packages/cli/bin/*.mjs`、`packages/nebis/bin/nebis.mjs`、`packages/opencode/nebis.js`、`packages/cli/examples/remote-provider-dir.mjs`、全部测试 `.mjs` | `ui/server.mjs` 必须留在 `src/` 外（RFC-0002 D4 / SPEC-14）；`opencode/nebis.js` 保留手写 ESM，避免破坏 marker 与命令注入精确替换；`dsh/client.js` 默认继续入库并用 `client:check` 校验，是否移出 git 在 Phase 4 结束前另行决定 |

---

## 1. 背景与现状盘点

### 1.1 基线

- 本 RFC 在 `456bb13`（`fix(hardening): finalize SPEC-20 review fixes and sync docs`）中加入。`git log f6aba75..HEAD` 只有 `456bb13` 一个提交，`git diff --stat f6aba75..HEAD` 为 26 files changed、+974/−90，涉及 8 个 cli 源文件、10 个 cli 测试、两份 README、docs 与技能参考文档。
- 本文所有数字以 **`456bb13`** 为准。初稿标注的 `f6aba75` 是 SPEC-20 之前的提交，且初稿的 68.8k/58.2k 更接近 HEAD 而非该基线。

### 1.2 仓库规模基线

| 包目录 | 包名 | 源码文件数（不含 test） | 测试文件数 | 说明 |
| --- | --- | --- | --- | --- |
| `packages/cli` | `@nebis/cli` | **160** | 181（含 support） | 160 = `src/` 156 + `bin/` 2 + `ui/` 1 + `examples/` 1；`test/` 有 179 个顶层 `.mjs` + `support/` 2 个 helper；根 `npm test` 实际执行其中 174 个（`json-contract`、`revocation-helpers`、`smoke-harness`、`spec24-helpers` 为 helper，`zcode-desktop` 为可选手动测试） |
| `packages/dsh` | `@nebis/dsh` | **28** | 在 `cli/test/` 中覆盖 | 28 = 9 个 Node 根文件 + 17 个 `src/client/**/*.ts`（含 `views/`、`i18n/`）+ 2 个 `tools/*.mjs` + 1 个生成 `client.js` |
| `packages/registry` | `@nebis/registry` | **8** | 3 | 8 = `src/` 7 + `bin/` 1；初稿的 11 实际是 8 + 3 个测试 |
| `packages/provider-gbrain` | `@nebis/provider-gbrain` | **5** | 2 + support 1 | 5 = `src/` 4 + `bin/` 1；初稿的 8 实际包含 2 个测试 + 1 个 support |
| `packages/nebis` | `@nebis/nebis` | **1** | 0 | `bin/nebis.mjs` 转发壳，不迁 TS |
| `packages/opencode` | `@nebis/opencode` | **1**（`nebis.js`） | 集成在 `cli/test/` | 手写 ESM，不迁 TS（T7） |
| `packages/skill` | `@nebis/skill` | **0**（纯 Markdown + JSON schema） | 0 | 无需改造 |

**行数口径**：

- 按 `scripts/quality-report.mjs` 口径（不含生成 `packages/dsh/client.js`、不含 `examples/`）：**192 个源码文件 / 62,063 行**。
- 若把生成 `packages/dsh/client.js`（6,519 行）与 `examples/remote-provider-dir.mjs`（177 行）计入：**194 个文件 / 68,759 行**。初稿的“约 68.8k 行”属于此口径，不应与 quality-report 的 62.1k 混用。
- 测试：`packages/*/test/` 共 **187 个文件**（cli 181 含 2 support + provider-gbrain 3 含 1 support + registry 3）；另有 `.github/scripts/release.test.mjs` 与 `scripts/check-actions-pinned.test.mjs`。根 `npm test` 由 `scripts/run-tests.mjs` 自动发现并执行 **181 个测试文件**（174 个 cli + 2 个 provider-gbrain + 3 个 registry + 2 个 release/CI），另有 `build-client.mjs --check`、`verify-install.mjs`、`scripts/check-actions-pinned.mjs` 三个非测试入口。（上文 §1.2 的 127/133 为 `456bb13` 基线数字；后续审计修复与安全硬化新增测试后已按当前工作区更新。）

### 1.3 必须守住的既有硬约束

1. **零运行时依赖**：`@nebis/cli` 等子包 `dependencies` 为空（仅 `@nebis/nebis` 精确依赖 `@nebis/cli`），由 `packages/cli/test/rfc-guards.mjs` 强制守卫。新增的 TypeScript/esbuild/React 类型仅放根 `devDependencies`。
2. **离线内核边界**：`packages/cli/src` 与 `packages/cli/bin` 不得引入网络模块或发起网络调用，由 `rfc-guards.mjs` 与 `.github/workflows/test.yml` 双重守卫。`packages/cli/ui/server.mjs` 是全包唯一 HTTP 监听点，**必须留在 `src/` 外**（RFC-0002 D4、SPEC-14）。
3. **`ui/server.mjs` 现状**：实际 **511 行**完整写回桥（`node:http`、`spawnSync`、token/路由），不是“20 行薄壳”；`bin/nebis.mjs` 22 行、`bin/nebis-mcp.mjs` 16 行才是薄壳。`ui/server.mjs:29` 导入 `../src/scope.mjs`，`ui/server.mjs:31` 用 `path.resolve(dirname(import.meta.url), '..', 'bin', 'nebis.mjs')` 定位 CLI。
4. **直接引用面（初稿 343/57 严重低估）**：
   - `packages/cli/src`：**895 处**静态 `from './*.mjs'` + **15 处**动态 `import('./*.mjs')` = **910 处**内部 `.mjs` 导入；另有 5 处 bin/ui 对 `../src/*.mjs` 的导入。
   - `packages/cli/test`：**343 处**静态 `from '../src/*.mjs'` + **3 处**动态 import + **15 处** `new URL('../src/...')` = **361 处 / 106 个文件**；另有 dsh 约 22 处、registry `src` 4 处、opencode 4 处、`ui/server.mjs` 1 处、registry 测试→cli `src` 1 处、benchmarks 2 处。
   - 测试 bin 引用：`packages/cli/test` 中 **92 处**（含 40 处 `path.join(..., 'bin', 'nebis.mjs')`）；tests/scripts/CI 合计 **103 处**。初稿的 57 只覆盖了部分字面量写法。
   - **源码内容读取**：至少 11 个测试文件直接读取或扫描 `src`（39 处 `readFileSync` + 7 处 `readSrc` + 1 处 `readText` + 3 处目录扫描）；详见附录 A。
   - 文档：非 archive 文档中源码路径引用约 **166 处、95 个 Markdown 链接、13 份 active SPEC**；`docs/archive/` 另有约 221 处（按归档政策保留历史路径）。
5. **测试与脚本直引路径**：测试、脚本与 CI 中存在 92 处 `bin/nebis.mjs` 相关引用（cli/test），但 bin 薄壳保留后这些路径大多无需改动；真正需要改的是 `../src/` 引用与读取源码的测试。
6. **打包与离线安装验证**：`scripts/verify-install.mjs` 与 `test.yml` 的 `packaged` job 会对所有非 private 包执行 `npm pack`，在离线环境中安装并检查全部 6 个 `bin`、`builtin/defaults.json` 与 `opencode` 插件拷贝。现状 `packaged` 只检查 6 个 bin 文件存在、实际只运行 3 个；`verify-install` 只运行 `nebis` 与 `@nebis/nebis`，迁移时需补 dist 文件清单与更多 bin 运行。
7. **资产与路径**：
   - `packages/cli/builtin/` 共 7 个资产：`defaults.json`、3 个 replay JSON、3 个 workbuddy Markdown；`files` 不得删除 `builtin/`。
   - cli 源码用 `path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')` 计算 `KERNEL_ROOT` / `builtin`（`cli-core.mjs:20`、`scope.mjs:19`、`risk-gates.mjs:13`、`export-primitives.mjs:10`），**不是**初稿写的 `new URL('../builtin/...')`；从 `dist/` 同层仍命中包根，无需拷贝 `builtin/`。
   - `packages/dsh` 的 `locale/`、`docs/DETAIL.md`、`icon.svg`、`cordis.patch.yml`、`nebis-adapter.json` 是运行时/宿主资产，必须保留在包根与 `files`。
8. **`.gitignore` 现状**：已包含 `*.tsbuildinfo`，只缺 `packages/*/dist/`；`packages/dsh/client.js` 与 `packages/opencode/nebis.js` 当前都已入库。
9. **包版本与发布**：`cli`/`nebis` 为 lockstep（0.6.8），外围包独立 SemVer（`skill` 0.6.7、`dsh`/`registry`/`provider-gbrain` 0.6.5、`opencode` 0.6.3）。迁移后要发布被迁外围包，必须 bump 各自版本；否则 `v0.6.8` 标签会按“历史已发布独立版本”跳过。
10. **当前无任何依赖**：根 `package.json` 与所有子包均无 `dependencies`/`devDependencies`；根 `package-lock.json` 仅含 workspace 链接，没有任何 TypeScript/esbuild/React 条目。

---

## 2. 技术方案与工具链设计

### 2.1 根目录 `devDependencies` 与脚本

仅在根 `package.json` 添加开发依赖，任何发布包不新增运行时依赖；**同步执行 `npm install` 更新并提交 `package-lock.json`**。

```json
{
  "devDependencies": {
    "typescript": "^5.8.0",
    "@types/node": "^20.17.0",
    "esbuild": "0.25.12",
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0"
  },
  "scripts": {
    "build": "tsc -b --force && npm run client:build",
    "typecheck": "tsc -b --noEmit",
    "typecheck:client": "tsc -p packages/dsh/tsconfig.client.json --noEmit",
    "clean": "tsc -b --clean",
    "pretest": "npm run build",
    "pretest:governance": "npm run build",
    "preeval:gate": "npm run build",
    "preverify:install": "npm run build",
    "prebench": "npm run build"
  }
}
```

说明：

- **`esbuild` 必须固定精确版本**（示例 `0.25.12`），不用 `^`；`--check` 依赖字节级确定性。`typescript` 可用 `^5.8.0`（`erasableSyntaxOnly` 自 5.8 起提供；实测 5.8.3 与 5.9.3 均可）。
- **React 版本以宿主为准**：本机 DSH 0.4.0-rc.1 的宿主 React 为 19.x，故使用 `react`/`react-dom`/`@types/react`/`@types/react-dom` 的 19.x；若仍需兼容 DSH 0.2.2-rc.5，先在 Phase 4 核对并记录兼容范围。客户端仅 `require('react')`，不需要运行时引入 `@deepseek-ai/dsh-client-*`。
- **`typecheck:client` 在 Phase 4 引入**；Phase 0–3 的 `typecheck` 为 `tsc -b --noEmit`，Phase 4 起 CI 的类型检查步骤执行 `npm run typecheck && npm run typecheck:client`。
- **`tsc -b --noEmit` 已实测可用**（TS 5.8.3 / 5.9.3；会写 `tsconfig.tsbuildinfo`，不产出 dist；后续 `tsc -b` 正常 emit；`composite: true` + `noEmit` 的引用工程也可用）。`build` 使用 `--force`，避免“dist 被删但 tsbuildinfo 还在”时静默跳过 emit。
- **`pretest` 等前置脚本**保证本地 `npm test`/`test:governance`/`eval:gate`/`verify:install`/`bench` 不会在缺 dist 或过期 dist 上运行；CI 仍显式 `npm ci && npm run build`，不依赖 npm lifecycle 顺序。`npm run quality` 不需要 dist，但 CI 中仍排在 build 之后。
- **不把 `packages/opencode/tools/build.mjs` 放进 Phase 0 的 `build`**：本 RFC 不迁 opencode（T7）。若未来迁移 opencode，再单独加该脚本与 `--check`。
- **不依赖 `prepack` 生成 dist**：`.github/scripts/release.mjs` 使用 `npm pack --ignore-scripts`；发布/打包前由 CI 或调用方显式 `npm run build`。若未来改用 `prepack`，必须同时移除 `--ignore-scripts` 并更新 `release.test.mjs`，否则 dry-run 与 publish 的 tarball integrity 会不一致。

### 2.2 `tsconfig` 分层设计

1. **根目录 `tsconfig.base.json`**（共享基线）：

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2023"],
    "types": ["node"],
    "composite": true,
    "declaration": true,
    "declarationMap": false,
    "sourceMap": false,
    "allowJs": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "noEmitOnError": true,
    "strict": false
  }
}
```

- `sourceMap`/`declarationMap` 默认关闭：发布包 `files` 不再含 `src/`，开启后 map 会指向不存在的 `../src`（实测 cli dist 约 6.0M vs src 2.3M）；若开发期需要，可本地覆盖并确保发布前剔除或随包提供 `src/`。
- `types: ["node"]` 防止 `@types/react` 污染 Node 工程；dsh 客户端工程单独覆盖 `types: ["react"]`。
- `noEmitOnError: true`：类型错误时不写出半成品 dist（默认 false 时实测仍会 emit）。

2. **根目录 `tsconfig.json`**（Solution tsconfig）：`files: []`，`references` 只列**已经创建了 tsconfig 且参与编译**的包；未到阶段的包（如 Phase 4 前的 dsh）不要提前列入，否则 `tsc -b` 报找不到项目。opencode 不列入（不迁 TS）。

3. **各包 `packages/<pkg>/tsconfig.json`**：必须显式写 `include`，不能依赖默认 `**/*`（实测会把 `bin/`、`ui/`、`tools/` 拉入并报 `TS5055`/`TS6059`）：

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist",
    "strict": false
  },
  "include": ["src/**/*"],
  "exclude": ["dist", "test", "node_modules"]
}
```

- `rootDir` 统一为 `src`，`outDir` 为 `dist`；**不要使用 `rootDir: "."`**：实测会输出 `dist/src/*.js`，破坏 `exports`、`KERNEL_ROOT`、`../builtin`、bin 与测试路径。
- `packages/cli` 的 `ui/server.mjs`、`bin/*.mjs`、`examples/` 不进入 tsconfig；`packages/dsh` 的 `client-parts/`、`client.js`、`tools/` 不进入 Node tsconfig（`tools` 保持 `.mjs`，`client` 走单独的 `tsconfig.client.json`）。
- `packages/cli` 的 `src/` 保持扁平；若 Phase 2 新增 `src/types/*.ts`，注意 `KERNEL_ROOT` 只在顶层模块使用，子目录文件不得使用 `import.meta.url` 的 `..` 推导包根；守卫扫描需递归（见 §4）。
- 按包完成度开启 `strict: true`；`packages/cli` 在 Phase 3D 开启，`packages/dsh` 在 Phase 4 开启，外围两包在 Phase 1 开启。

4. **`packages/dsh/tsconfig.client.json`**：前端单独配置，`composite: false`、`noEmit: true`，由 `typecheck:client` 单独执行（也可加入根 references；实测两种方式均可）：

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "composite": false,
    "noEmit": true,
    "lib": ["ES2022", "DOM"],
    "types": ["react"],
    "strict": true
  },
  "include": ["src/client/**/*.ts"]
}
```

5. **Phase 0 的编译范围**：先为 `packages/cli`、`packages/registry`、`packages/provider-gbrain` 建 tsconfig（`allowJs` 编译现有 `.mjs`）；`packages/dsh` 的 Node tsconfig 在 Phase 4 建；opencode 不建。`tsc -b --noEmit` 的 `references` 随阶段追加。

### 2.3 扩展名与零痛点渐进机制

- **为什么选 `.mjs` → `.js` → `.ts`（而非长期保留 `.mts`）**：
  - 全部包已声明 `"type": "module"`，`.js` 即标准 ESM，社区工具链支持最好。
  - 实测 `allowJs` 下 `.mjs` 输入输出 `.mjs`/`.d.mts`，`.js`/`.ts` 输入输出 `.js`/`.d.ts`；因此**必须先改名 `.mjs` → `.js`**，否则 `dist/*.mjs` 与 `exports`/测试期望的 `.js` 不一致。
- **Phase 2 的“纯机械改名”必须是一个原子提交**（不能只改文件名）：
  1. 150 个 `packages/cli/src/*.mjs` → `.js`；
  2. 重写 **895 处静态 + 15 处动态**内部导入 `.mjs` → `.js`；
  3. 重写 **343 处静态 + 3 处动态 + 15 处 `new URL`** 测试引用到 `../dist/*.js`；
  4. 更新 **5 处 bin/ui 导入**：`bin/nebis.mjs` → `../dist/cli.js`、`bin/nebis-mcp.mjs` → `../dist/mcp.js`、`ui/server.mjs` → `../dist/scope.js`、`registry/bin/nebis-registry.mjs` → `../dist/cli.js`、`provider-gbrain/bin/nebis-provider-gbrain.mjs` → `../dist/protocol.js`（后两个在 Phase 1 完成）；
  5. 更新 `packages/cli/package.json`：`exports["."]` → `{ "types": "./dist/api.d.ts", "default": "./dist/api.js" }`（保留 `"./package.json": "./package.json"`），`files` → `["bin/", "dist/", "builtin/", "ui/", "examples/", "README.md", "README.zh-CN.md"]`（顺带补中文 README，当前未在 `files` 中）；
  6. 更新源码读取测试与 benchmarks（见 §4/附录 A）。
- **`bin/` 薄壳保留**：`bin/nebis.mjs`、`bin/nebis-mcp.mjs`、`packages/nebis/bin/nebis.mjs` 保留 `.mjs`；前两者仅把 import 改到 `../dist/...`，后者继续 `import { main } from '@nebis/cli'`，不迁 TS、不改路径，避免改动 92 处测试 bin 引用与 `verify-install.mjs`/`release.mjs` 的硬编码。
- **`ui/server.mjs` 例外**：保留在 `packages/cli/ui/`，不进入 `src/`、不进入 tsconfig；只把 `../src/scope.mjs` 改为 `../dist/scope.js`。`bin.nebis-ui` 保持 `./ui/server.mjs`，`files` 保留 `"ui/"`。不得采用初稿的“归入 `src/ui/server.ts`”或 `rootDir: "."` 方案（会破坏 RFC-0002 D4、离线守卫、`CLI_BIN` 与 dist 布局）。`nebis-ui` 的 `CLI_BIN` 继续从 `ui/` 解析 `../bin/nebis.mjs`，因此 bin 薄壳必须保留。
- **`examples/remote-provider-dir.mjs` 例外**：保持 `.mjs`（文档与测试按该路径引用），不迁 TS；Phase 3 的“无残留”退出标准只针对 `src/`。
- **非代码资产路径同构**：
  - `packages/cli/src/` 通过 `path.resolve(dirname(import.meta.url), '..')` 读取 `packages/cli/builtin/`、`package.json` 与 `bin/nebis.mjs`；`dist/` 与 `src/` 同层，路径仍准确，无需拷贝 `builtin/`。
  - `packages/dsh` 的 Node 文件从包根迁到 `src/` → `dist/` 后，`shortcuts.js:33` 的 `new URL('./package.json', import.meta.url)` 必须改为 `new URL('../package.json', import.meta.url)`（否则读 `dist/package.json`，版本检测静默为 `null`）。
  - `packages/registry/src/cli.mjs:65` 的 `new URL('../package.json', import.meta.url)` 在 `dist/cli.js` 下仍指向包根，无需改。

### 2.4 `packages/dsh/client-parts/` 改造细则

现状：13 个 `client-parts/*.js`（共 6,519 行）共享同一个 `window.__ModuleLoader__.load({ id: '@nebis/dsh', factory(require) { ... } })` 词法作用域，由 `tools/build-client.mjs` 直接字符串拼接生成 `client.js`；`factory` 末尾 `return { name: 'nebis', inject: ['slots', 'locale'], apply(ctx) { ... } }`。当前只调用 `require('react')`。

改造目标：

1. 在 `packages/dsh/src/client/` 下拆分为正规 ESM TypeScript 模块：
   - `host.ts`：宿主注入的最小类型（`ctx`、`require('react')`、`window.__ModuleLoader__`）；不要新增对 `@deepseek-ai/dsh-client-*` 的运行时 import；若只做类型引用，使用 `import type` 并声明最小接口；
   - `constants.ts`、`i18n/en.ts`、`i18n/zh.ts`、`styles.ts`；
   - `store.ts`（`createStore`、`request` 及完整 `PanelState` 类型）；
   - `views/chains.ts`、`views/proposals.ts`、`views/assets.ts`、`views/shortcuts.ts`、`views/workspace.ts`、`views/panel.ts`；
   - `index.ts`：注册入口，默认导出插件对象 `{ name, inject, apply }`。
2. `packages/dsh/tools/build-client.mjs` 改为基于 `esbuild` 的确定性构建：
   - `bundle: true`、`format: 'cjs'`、`platform: 'browser'`、`target: 'es2020'`；
   - `external: ['react']`（当前仅此一个；不要无依据列出未使用的宿主模块）；
   - **包装必须提供 CJS 运行时并返回插件对象**（实测裸 `factory(require) { /* CJS bundle */ }` 会报 `module is not defined`）：

     ```js
     // banner
     window.__ModuleLoader__.load({
       id: '@nebis/dsh',
       factory(require) {
         const module = { exports: {} };
         const exports = module.exports;

     // footer
         return module.exports.default ?? module.exports;
       },
     });
     ```

     esbuild CJS 产物会引用 `module.exports`；若 `index.ts` 用 `export default plugin`，必须像上面这样返回 `.default`，否则 `factory()` 返回 `{ default: plugin }`，`plugin.apply` 不存在。
   - 固定 `esbuild` 精确版本、`absWorkingDir` 为仓库根、入口写相对路径，避免路径注释随 cwd/平台变化；输出统一 LF。
   - 继续支持 `--check` 校验构建产物与 `client.js` 一致（保持 `npm run client:build` / `npm run client:check` 既有工作流）；`client.js` 默认继续入库；是否移入 `.gitignore` 在 Phase 4 结束前另行决定，若移出需同步 `panel.mjs`、`risk-hardening.mjs`、`quality-report.mjs` 与所有 build 前置。
3. **测试适配**：
   - `panel.mjs` 的 `loadClient()`/`preview.mjs` 通过 `entry.factory(require)` 取插件对象；新包装必须保持该行为，并补一条断言 `plugin.name/inject/apply` 与 `ctx.slots.register` 的宿主模拟测试。
   - `panel.mjs` 现有单引号源码正则（如 `const ... = '...'`、`method: 'POST'`、字典 key 统计）在 esbuild 双引号输出下会失败或假阴性；需改为双引号/运行时断言，不能只改构建。
   - `risk-hardening.mjs:205-207` 断言 `client-parts/` 出现在 `oversizedTop10`；迁移到 `src/client/` 后改为新路径或删除该断言。
   - `quality-report.mjs` 的 `GENERATED_SOURCES` 保持 `packages/dsh/client.js`；`client-parts` 扫描改为 `src/client`（或依赖 `src` 递归）；`checkSyntax` 只检查 `.mjs/.js/.cjs`（见 §4）。
4. 在真实 DSH 宿主验证新 `client.js` 之前，不删除旧 `client-parts/`；Phase 4 退出前完成切换。

### 2.5 `packages/opencode` 例外

- `packages/opencode/nebis.js` 保持手写 ESM，不迁 TS、不引入 esbuild：
  - 首行 `// nebis-plugin: installed by ...` 是 `wire.mjs` 卸载归属判断的 marker；
  - `wire-hosts.mjs:625-630` 用精确字符串 `.replace("const command = process.env.NEBIS_CMD ?? options.command ?? 'nebis'", ...)` 把解析到的绝对 `nebis` 命令烘进插件；esbuild 会把单引号改成双引号并重排代码，导致替换失效；
  - `files` 仍为 `["nebis.js", "nebis-adapter.json", "README.md"]`，`main`/`exports` 不变；`wire-hosts.mjs:490` 继续从 `../opencode/nebis.js` 拷贝。
- 若未来决定迁移，必须另立变更并满足：保留首行 marker；把命令注入改为占位符/正则；设 `absWorkingDir` 防路径泄漏；新增 `tools/build.mjs --check` 与 tsconfig 类型检查；同步更新 `plugins.mjs`、`adapter-contracts.mjs`、`host-recall.mjs`、`spec-03-evidence-v2.mjs` 等测试。

---

## 3. 各包改造清单

| 包 | 源码布局 | 构建工具 | `package.json` 关键变更 | 版本/发布 |
| --- | --- | --- | --- | --- |
| **`packages/cli`** | `src/**/*.ts`（150 文件）；`bin/*.mjs` 保留；`ui/server.mjs` 保留；`examples/*.mjs` 保留 | `tsc -b`（Node 侧） | `exports["."]` → `{ "types": "./dist/api.d.ts", "default": "./dist/api.js" }`，保留 `"./package.json"`；`files` → `["bin/", "dist/", "builtin/", "ui/", "examples/", "README.md", "README.zh-CN.md"]`；`bin` 不变 | 与 `nebis` lockstep bump |
| **`packages/nebis`** | 保留 `bin/nebis.mjs` | 无 | 不迁 TS；`files`/`bin` 不变；继续 `import { main } from '@nebis/cli'` | 与 `cli` 同版本 |
| **`packages/registry`** | `src/**/*.ts`（7 文件），`bin/nebis-registry.mjs` 薄壳 | `tsc -b` | `files` → `["bin/", "dist/", "README.md", "README.zh-CN.md"]`；`bin` 不变 | 独立 SemVer bump |
| **`packages/provider-gbrain`** | `src/**/*.ts`（4 文件），`bin/nebis-provider-gbrain.mjs` 薄壳 | `tsc -b` | `files` → `["bin/", "dist/", "README.md", "README.zh-CN.md"]`；`bin` 不变 | 独立 SemVer bump |
| **`packages/opencode`** | 保留手写 `nebis.js` | 无（不迁） | `files`/`main`/`exports` 不变 | 不 bump（未改代码） |
| **`packages/dsh`** | Node 侧 `src/*.ts`（9 文件）→ `dist/*.js`；前端 `src/client/**/*.ts` → `client.js`；`client.js`、`locale/`、`docs/`、`icon.svg`、`cordis.patch.yml`、`nebis-adapter.json`、README 保留根 | Node 侧 `tsc -b`；前端 `esbuild` | `main`/`exports["."]` → `./dist/index.js`；`exports["./panel"]` → `./dist/panel.js`；`./client` 仍 `./client.js`；`./locale/*.json`、`./icon`、`./package.json` 不变；`files` → `["dist/", "client.js", "cordis.patch.yml", "nebis-adapter.json", "locale", "docs", "icon.svg", "README.md", "README.zh-CN.md"]` | 独立 SemVer bump |
| **`packages/skill`** | 无代码 | 无 | 不变 | 不变 |

补充：

- `packages/cli` 的 `exports` 条件中 `"types"` 必须排在 `"default"` 前；`@nebis/nebis/bin/nebis.mjs` 通过包名导入 `main`，`dist/api.js` 存在即可正常工作，不需要改 `nebis`。
- `packages/cli` 的 `files` 新增 `dist/`、保留 `bin/`/`builtin/`/`ui/`/`examples/`；`builtin/` 的 7 个资产全部随包。
- `packages/dsh` 的 `dsh.bundle.patch` 仍指向 `./cordis.patch.yml`；`dsh.client.inject` 不变；`panel.mjs:3702-3713` 对 `exports['./client']`、`files`、`locale/en.json`、`docs/DETAIL.md`、`icon.svg` 的断言需同步为新的 `files` 条目。
- `packages/dsh` 的 `shortcuts.js` 版本探测改 `../package.json`；`dsh-shortcuts.mjs:220-236` 的 `matching.pluginVersion === plugin` 断言需保留并通过。
- `packages/registry` 的 `src/cli.mjs` 版本读取 `new URL('../package.json')` 在 `dist/cli.js` 下仍正确。
- 版本 bump 必须同步：`README.md` / `README.zh-CN.md` 包表、`docs/testing/version-compatibility.zh-CN.md`、`package-lock.json`、`.github/scripts/release.test.mjs` 相关 fixture；标签按 `v*`（核心/里程碑）或 `@nebis/<pkg>@<ver>`（单包）约定。

---

## 4. CI、发布、守卫与脚本适配清单

### 4.1 `.github/workflows/test.yml`

| Job | 需要的适配 |
| --- | --- |
| `test`（Node 20/22 矩阵） | 固定顺序：`checkout → setup-node → npm ci → npm run build → npm run typecheck（Phase 4 起再加 npm run typecheck:client）→ npm run test:governance → npm run eval:gate → npm test → npm run quality → kernel stays offline`。`typecheck` 放在任何测试之前；`build` 必须在 `test:governance`/`eval:gate` 之前 |
| `docker-replay-integration` | 增加 `npm ci` + `npm run build`（该测试导入源码/dist）；再跑 Docker 集成测试 |
| `disclosure` | **不加** `npm ci`/build；保持 `git grep` 追踪树语义（`dist/` 被忽略，新 TS 源码与 `package-lock.json` 会被扫描，不得含私有地址/凭据） |
| `packaged` | 增加 `npm ci` + `npm run build`；`npm pack` 前确认每包 `dist/` 存在；校验 tarball 文件清单含 `dist/`；保留 6 个 bin 存在性检查，并实际运行 `nebis`、`nebis-registry`、`nebis-ui --help`；对 `nebis-mcp`/`nebis-provider-gbrain` 用受控短输入做入口 smoke（`nebis-mcp --help` 预期 usage 退出 2，provider 空 stdin 预期协议错误退出 1），不启动常驻服务；`@nebis/nebis` 由 verify-install/release 覆盖；更新 `packages/registry/bin/nebis-registry.mjs`、`packages/cli/bin/nebis.mjs` 等硬编码路径（若路径不变则无需改） |
| `registry` | 增加 `npm ci` + `npm run build`；继续运行 registry 测试与 kernel 读取往返；注意 registry 测试里对 cli `src` 的引用需在 Phase 2 更新 |
| `windows-e2e` | 增加 `npm ci` + `npm run build`，且 `npm run client:check` 必须在 `npm ci` 之后、测试之前；更新 dsh/opencode 测试 import 到 dist（Phase 4 后）；保持 Windows 路径 |
| `kernel stays offline` | 扫描 `packages/cli/src`、`packages/cli/dist`、`packages/cli/bin`；**不扫描** `packages/cli/ui`（唯一 HTTP 监听点例外）；先 `test -d packages/cli/dist`；扫描 `dist` 时排除 `*.map`/`.d.ts` 或只扫 `*.js`；修正现有正则：`node:https?>` 匹配不到 `node:http`，改为 `node:(https?|http2|net|tls|dgram|dns)`，或复用 `rfc-guards` 的 `networkViolations` |

### 4.2 `.github/workflows/release.yml` 与 `.github/scripts/release.mjs`

- `verify` job 通过 `uses: ./.github/workflows/test.yml` 复用完整测试（含 build），无需重复配置；`publish` job 必须自行增加 `npm ci` + `npm run build` + `npm run typecheck`，并放在 `npm test` 与 `release.mjs` 之前。
- `release.mjs` 的 `localPackages()` 在 `npm pack --workspaces --offline --dry-run --ignore-scripts` 之前增加每个发布包的 `dist/`（及 `files` 清单）检查；`dry-run` 也必须能拦截 dist 缺失。
- **`prepack` 与 `--ignore-scripts` 二选一**：本 RFC 采用“CI/发布前显式 build + `release.mjs` 检查 dist”，不依赖 `prepack` 生成产物；若未来加 `prepack`，必须移除 `--ignore-scripts` 并更新 `release.test.mjs` 的 pack 参数断言（当前 `:53-55` 固定 `--offline`/`--dry-run`，`:92` 固定 `node_modules/@nebis/nebis/bin/nebis.mjs`，`:114` 固定 `dry-run → publish → verify` 顺序）。
- `release.mjs:243` 与 `verify-install.mjs:159` 的 `@nebis/nebis/bin/nebis.mjs` 路径保持（本 RFC 不迁 `packages/nebis`）；若未来迁移需同步三处。
- 版本策略：见 §3 补充；`v*` 标签不会覆盖已发布的同版本外围包，被迁移的外围包必须 bump 并走 `@nebis/<pkg>@<ver>` 或下一次 `v*` 里程碑。

### 4.3 `packages/cli/test/rfc-guards.mjs`

不能只改扩展名与 `REMOVED_SOURCES`，需逐项改造：

1. `srcFiles()`/`moduleFiles()` 支持 `.ts`/`.js`/`.mjs`，递归扫描 `src` 并排除 `dist`、`test`；`src/types/*.ts` 不能漏。
2. `REMOVED_SOURCES` 对每个名字检查 `.mjs`/`.js`/`.ts` 三种后缀；保留 25 项数量断言。
3. 零网络测试扫描 `src` + `bin`（+ 必要时 `dist`），保持 `ui/server.mjs` 为唯一 HTTP 监听点例外；`bin['nebis-ui'] === './ui/server.mjs'` 断言保持不变。
4. exposure/correction 断言中的说明符改为 `.js`（源码或 dist）；`recall.mjs` 等文件读取改为实际源文件扩展名；`knowledge-review` 期望列表同步。
5. `benchmarks/eval-corrections.mjs` 的 import 断言改为 `../packages/cli/dist/correction.js`（与 Phase 2 的 benchmark 改动一致）。
6. 模块图：按去后缀名建图，或把 `./x.js` 解析为 `src/x.ts`/`src/x.js`；否则 TS 下边被丢弃、环检测空转。
7. `SPEC-01` 与 `cli split` 的运行时 import 指向 `dist/`（CI Node 20 不能直接 import `.ts`）；`cli.mjs` 源码读取改 `dist/cli.js` 或类型容忍的 `src/cli.ts` 正则；`COMMAND_GROUPS` 解析不能被类型注解破坏。
8. README 断言 `packages/cli/src/adapters.mjs` 改为迁移后的实际路径（`packages/cli/src/adapters.ts` 或 `dist/adapters.js`），并同步 README 中英文。
9. 为 TS 语法加 scanner 单测：`import type`、类型注解、泛型、`.ts`/`.js` 扩展名；避免守卫因扩展名变更静默通过。

### 4.4 `scripts/quality-report.mjs` 与相关测试

- 拆分 `CODE_EXTS` 与 `SYNTAX_EXTS`：`.ts` 计入源码统计，但 `checkSyntax` 只对 `.mjs`/`.js`/`.cjs` 执行 `node --check`（Node 24 对 `.ts` 也报错）；`.ts` 交由 `npm run typecheck`。
- `GENERATED_SOURCES` 当前只有 `packages/dsh/client.js`；本 RFC 不迁 opencode，`packages/opencode/nebis.js` 继续作为手写源统计。若未来 opencode 改为生成物，再加入该列表。
- `srcDirs` 的 `client-parts` 在 Phase 4 改为 `src/client` 或依赖 `src` 递归；`allSyntaxFiles` 对客户端 TS 的跳过条件同步调整。
- `risk-hardening.mjs:205-207` 的 `client-parts/` 断言同步改为新路径或删除；保留 `client.js` 的 generated 断言。
- `--coverage` 仍只选 `.mjs` 测试（T5 暂不改测试语言）；未来新增 TS 测试时再扩展。
- `quality` 本身不调用 `tsc`，CI 必须保留独立的 `npm run typecheck`。

### 4.5 `scripts/verify-install.mjs`、benchmarks 与其它脚本

- `verify-install.mjs`：在 `npm pack` 前确认根 `build` 已完成；检查每个 tarball 的文件清单包含 `dist/`（或 `files` 中声明的产物）；除 `nebis`/`@nebis/nebis` 外，至少检查 `nebis-ui --help`；对 `nebis-mcp`/`nebis-provider-gbrain` 用受控短输入做入口 smoke（不启动常驻服务）；保持离线安装与零运行时依赖验证。
- `benchmarks/eval-corrections.mjs:20`、`benchmarks/eval-e2e.mjs:30` 改为导入 `packages/cli/dist/*.js`；`rfc-guards.mjs` 对应断言同步；`preeval:gate` 确保 build 在前。
- `benchmarks/eval-recall.mjs`、`eval-e2e.mjs` 通过 `CLI_BIN` 调 `bin/nebis.mjs`，bin 薄壳保留则路径不变。
- `scripts/check-eval-regression.mjs` 无需改 import，但本地运行前需 build（或通过 `preeval:gate`）。
- `scripts/verify-host-e2e.mjs`、`verify-team-governance.mjs` 等若引用 `packages/cli/bin/nebis.mjs`，本 RFC 不改其路径。

### 4.6 `.gitignore`、锁文件与文档

- `.gitignore`：只新增 `packages/*/dist/`；`*.tsbuildinfo` 已存在（第 31 行附近），无需重复添加。`packages/dsh/client.js` 与 `packages/opencode/nebis.js` 保持入库。
- `package-lock.json`：根 devDependencies 变更后必须重新生成并提交；`version-compatibility.mjs` 检查的 `lock.packages['']` engines/version 与 7 个包版本必须保持同步。
- **文档同步矩阵**（必须与对应 Phase 同 PR）：
  - `README.md`、`README.zh-CN.md`：源码路径（`:265/:269` 的 `packages/cli/src/adapters.mjs`）、直接运行 bin 的说明（`:558/:559`）、`client-parts/` 描述、`npm ci && npm run build` 前置；
  - `AGENTS.md`：目录速查全部 `.mjs` 路径、验证命令（build/typecheck、build 后再跑 bin）；
  - `packages/cli/README*.md`、`packages/dsh/README*.md`、`packages/provider-gbrain/README*.md`、`packages/registry/README*.md`、`packages/nebis/README*.md`、`packages/opencode/README*.md`；
  - `packages/skill/skills/nebis/SKILL.md`（`:9` 的源码 bin 路径）与 `references/risk-rules.md`、`references/eval-and-governance.md` 中的源码路径；
  - `docs/README.md`（增加 RFC-0004 条目）、`docs/testing/version-compatibility.zh-CN.md`、`docs/platform-integration.zh-CN.md`、`docs/guides/*`、`docs/product/*`、`docs/plan-*`；
  - 13 份 active SPEC 中的 95 个源码链接：更新或加“迁移前路径”注记；`docs/archive/**` 按归档政策保留历史路径，不批量改；
  - `benchmarks/README.md` 的 `packages/cli/src/correction.mjs` 说明改为 `dist/correction.js` 或源码 `.ts`；
  - `docs/spec-14`、`docs/spec-05` 的“不引入前端构建链”与 T4 的关系：明确 esbuild 只用于 `@nebis/dsh` 客户端，`@nebis/cli` 的 `assets-ui`/`ui/server.mjs` 保持无构建、无第三方运行时依赖，不触发 RFC-0002 D4 的 `@nebis/ui` 拆分红线。

---

## 5. 分阶段实施路线（Phase 0 ~ Phase 4）

每个 Phase 独立合入主干，**不允许出现“半迁移导致主干红灯”的窗口期**。跨包引用（registry/cli、dsh/cli、benchmarks/cli）必须在同一 Phase 的提交中同步更新；做不到就不是该 Phase 的完成状态。

### Phase 0：基础设施与构建链路

- **范围**：
  - 根 `package.json`：devDependencies、`build`/`typecheck`/`clean`、`pretest` 等前置脚本；`build` 不包含 opencode 构建；
  - `package-lock.json` 更新；
  - `tsconfig.base.json`、根 `tsconfig.json`（references 仅列已建 tsconfig 的包）；
  - 为 `packages/cli`、`packages/registry`、`packages/provider-gbrain` 建最小 `tsconfig.json`（`include: ["src/**/*"]`，`allowJs`）；
  - `.gitignore` 增加 `packages/*/dist/`；
  - `.github/workflows/test.yml`：各 job 加 `npm ci` + `npm run build` 与顺序；`kernel stays offline` 正则修正、`dist` 扫描与 `ui` 例外；`disclosure` 不加 npm；
  - `.github/workflows/release.yml`：publish job 加 `npm ci` + `npm run build` + typecheck；
  - `rfc-guards.mjs` 扩展名兼容（`.ts/.js/.mjs`、`REMOVED_SOURCES` 多后缀、递归排除 dist）；
  - `quality-report.mjs` 拆分 `CODE_EXTS`/`SYNTAX_EXTS`，`checkSyntax` 跳过 `.ts`；
  - `scripts/verify-install.mjs` 与 `release.mjs` 增加 dist/文件清单检查的骨架（具体清单随 Phase 2/4 完善）。
- **退出标准**：
  - `npm ci && npm run typecheck && npm run build && npm test && npm run quality` 在本地与 CI（Node 20/22 + Windows E2E + `packaged`）全绿；
  - 删除 `dist/` 后从干净克隆执行上述命令可自动 build 并通过；
  - `npm run build` 不因不存在的 `packages/opencode/tools/build.mjs` 失败（本 RFC 不迁 opencode）。

### Phase 1：外围小包试点（`provider-gbrain`、`registry`）

- **顺序**：`packages/provider-gbrain`（4 src + bin）→ `packages/registry`（7 src + bin）。
- **每个包的原子动作**：
  1. `src/*.mjs` → `.js`，重写内部 `.mjs` 导入（provider 4 处、registry 15 处）；
  2. `bin` 薄壳导入改 `../dist/*.js`；包 `files` 改为 `bin/` + `dist/` + README（含中文 README）；
  3. 包内测试 `../src/*.mjs` → `../dist/*.js`；
  4. registry 还需同步更新 4 个 cli 测试对 `registry/src` 的引用到 `registry/dist`，以及 `packages/registry/test/registry.mjs` 的 `../src` 导入；
  5. 逐批 `.js` → `.ts`，包内 `strict: true`，处理类型错误（不要按“纯改名”估工）；
  6. bump 包版本，更新 README 包表、版本矩阵、lockfile 与 release fixture。
- **不在本 Phase 做**：`packages/nebis`（不迁）、`packages/opencode`（不迁）。
- **退出标准**：
  - `provider-gbrain`、`registry` 均为 `strict: true` TypeScript，`dist/` 打包完整；
  - `npm run verify:install` 与 CI `registry`/`packaged`/`windows-e2e` 全绿；
  - 被迁移包版本已 bump，`release.mjs dry-run` 能产出包含新版本的新 tarball。

### Phase 2：`packages/cli` 切换 `dist/` 与核心类型立柱

- **动作 1（原子机械提交）**：
  1. 150 个 `src/*.mjs` → `.js`；
  2. 重写 895 处静态 + 15 处动态内部导入到 `.js`；
  3. 重写 343 处静态 + 3 处动态 + 15 处 `new URL` 测试引用到 `../dist/*.js`；
  4. 更新 `bin/nebis.mjs`、`bin/nebis-mcp.mjs`、`ui/server.mjs` 的 import 到 `../dist/*.js`；
  5. `packages/cli/package.json` 的 `exports`/`files` 切到 `dist/`（保留 `./package.json`、`bin/`、`builtin/`、`ui/`、`examples/`）；
  6. 更新源码读取/扫描测试：`rfc-guards.mjs`、`docs-sync.mjs`、`security-limits.mjs`、`pending-tx-contract.mjs`、`smoke-contracts-cli.mjs`、`smoke-scope-team.mjs`、`smoke.mjs`、`smoke-adapters.mjs`、`panel.mjs`、`report.mjs`、`p1-provider-ui-bridge.mjs`、`risk-hardening.mjs`（按附录 A 清单）；运行时导入走 `dist`，白盒源码断言统一选择读 `src/*.ts` 并改稳健正则，或读 `dist`；
  7. 更新 benchmarks 2 处 import 与 `rfc-guards` 对应断言；
  8. 更新 `packages/cli` 相关文档与 `AGENTS.md` 的源码路径/运行说明。
- **动作 2（核心类型立柱）**：新增 `packages/cli/src/types.ts`（或 `types/*.ts`），建立最高频共享数据契约的权威类型定义：
  - 信号与记录（`Signal`、`TurnRecord`、`CorrectionCandidate`）
  - 存储与账本（`ScopeLayout`、`LedgerEntry`、`PendingTx`）
  - 提案、风险与回放（`Proposal`、`RiskClassification`、`ReplayCard`、`ReplayResult`）
  - 团队策略与签名（`TeamManifest`、`TeamPolicy`、`TrustReport`）
  - 对外编程接口（`api.ts` 导出签名）
  - 若新增 `src/types/` 子目录，rfc-guards 递归扫描与 `KERNEL_ROOT` 假设同步验证。
- **退出标准**：
  - `npm run build && npm test` 全绿（根 `npm test` 执行的 cli 测试文件全部运行在 `dist/` 产物上）；
  - `npm run eval:gate` 全绿（benchmarks 已切 dist）；
  - `npm run verify:install`、`packaged` job 全绿；
  - `docs-sync`、`rfc-guards`、`smoke-*`、`security-limits`、`pending-tx-contract` 不再有任何 `.mjs` 源路径假设或空转扫描。

### Phase 3：`packages/cli` 分层迁移 150 个源码文件

按依赖图**自底向上**分 4 批迁 `.js` → `.ts`，每批一个或多个独立 PR：

| 批次 | 模块范围 | 重点 |
| --- | --- | --- |
| **3A：L1 原语与存储层** | `util`、`days`、`limits`、`scope`、`task-log`、`task-summary`、`ranking-policy`、`exposure-key`、`store*`、`ledger`、`zip` | 落地最底层类型与 `any` 清单；`strict` 仍为 `false`，不承诺此时已消除隐式 any |
| **3B：业务内核与治理** | `hook`、`correction*`、`record`、`lifecycle`、`proposal*`、`risk*`、`replay*`、`governance`、`govern-*`、`knowledge-review`、`recall*`、`team*`、`publish*`、`validate`、`secrets` | 复用 Phase 2 核心类型，重点校验事务与 fail-closed 边界 |
| **3C：CLI 分发与命令族** | `cli-core`、`cli-flags`、`cli-stdin`、`commands-*.ts`、`cli`、`api` | 为对外 `exports["."]` 输出完整 `.d.ts`；`docs-sync`/`rfc-guards` 的源码解析同步 |
| **3D：宿主适配与资产 UI** | `adapters`、`wire*`、`export*`、`assets-ui*`（`ui/server.mjs` 除外） | 收尾剩余文件后，在 `packages/cli/tsconfig.json` 开启 `strict: true` 并清零错误 |

- **退出标准**：
  - `packages/cli/src` 无残留 `.js`/`.mjs` 源码，`strict: true` 通过；`bin/*.mjs`、`ui/server.mjs`、`examples/*.mjs` 作为明确例外保留；
  - `npm run typecheck && npm run build && npm test && npm run eval:gate` 全绿；
  - 源码读取测试与文档（active 文档）同步更新，不留下指向 `.mjs` 的 active 链接。

### Phase 4：`packages/dsh` 改造与收官

- **动作**：
  1. Node 侧 9 个根 JS（`index`、`panel`、`panel-kernel`、`panel-validation`、`assistant`、`reflection`、`shortcuts`、`receipts`、`turn-usage`）迁到 `src/*.ts` → `dist/*.js`；`package.json` 的 `main`/`exports["."]`/`exports["./panel"]`/`files` 更新（`./client`、`./locale/*.json`、`./icon`、`./package.json` 与静态资源保留）；`shortcuts.js` 改 `../package.json`；开启 `strict: true`；
  2. 14 个 cli 测试文件、约 22 处 `../../dsh/*.js` import 改到 `../../dsh/dist/*.js`（或新增 exports）；`panel.mjs:3702-3713` 的 `files` 断言改为新清单；`plugins.mjs` 等同步；
  3. `client-parts/*.js` 拆分为 `src/client/**/*.ts`，按 §2.4 改造 `tools/build-client.mjs`（esbuild、`module`/`exports` 预置、返回插件对象、固定版本、`--check`）；更新 `panel.mjs` 单引号断言、`risk-hardening.mjs`、`quality-report.mjs`；
  4. 更新 `AGENTS.md`、README、`packages/dsh/README*.md`、`docs/` active 文档；`docs/README.md` 索引；清理 `client-parts/` 仅在新 `client.js` 真实宿主验证通过后；
  5. bump `@nebis/dsh` 版本并同步版本矩阵/README/lockfile/release fixture；
  6. 决定 `client.js` 是否继续入库：默认继续入库并保持 `client:check`；若改为忽略，需同步 `panel.mjs`、`risk-hardening.mjs`、`quality-report.mjs`、`pretest`/`prepack`/release。
- **退出标准**：
  - `npm run client:check`、`npm run typecheck:client`、`panel.mjs`、`dsh-*.mjs`、`plugins.mjs`、`e2e-hosts.mjs` 全绿；
  - `npm run build && npm run typecheck && npm test` 全绿；
  - 全仓明确列出的例外之外，`src/` 均为 `strict: true` TypeScript；CI 全矩阵通过；
  - `release.mjs dry-run` 在 clean build 后产出完整 tarball；被迁移包版本已 bump；
  - active 文档不再引用已删除的 `client-parts/` 或根级 dsh JS 路径；`docs/archive/**` 保留历史路径。

---

## 6. 风险与缓解措施

| 风险 | 表现 | 缓解措施 |
| --- | --- | --- |
| **误用 Node 22/24 新 API** | 本地 Node 24 通过，CI Node 20 运行时报 `not a function` | 锁定 `@types/node@^20` 作为编译期类型墙，配合 CI Node 20 矩阵兜底 |
| **相对路径 / 资产丢失** | `builtin/`、`ui/`、dsh `locale/`/`docs/`/`icon.svg`/`cordis.patch.yml`/`nebis-adapter.json` 在 `npm pack` 后找不到 | `dist/` 与 `src/` 保持同层；`files` 显式列出全部资产；每阶段跑 `npm run verify:install` 和 CI `packaged` job；`shortcuts.js` 改 `../package.json` |
| **`ui/server.mjs` 被误迁入 `src/`** | 离线守卫红灯、D4 违规、`CLI_BIN` 失效、bin 指向错误 | 明确保留在 `ui/`；只改 `../dist/scope.js`；`rfc-guards`/test.yml 保持 UI 例外；任何迁移先修订 RFC-0002 D4 |
| **dsh 客户端包装不兼容** | `module is not defined`、factory 返回 `{default: plugin}` 导致 `plugin.apply` 不存在、esbuild 双引号破坏 panel 源码断言 | banner 预置 `module`/`exports`，footer 返回 `.default ?? module.exports`；固定 esbuild 精确版本与 `absWorkingDir`；更新 panel 源码断言；真实宿主验证后再删旧片段 |
| **opencode 插件契约破坏** | marker 丢失、绝对命令替换失效、路径注释泄漏 | 本 RFC 不迁 opencode；若未来迁移，保留 marker、改占位符/正则、`absWorkingDir`、`--check` 与测试 |
| **dist 缺失/过期** | 新克隆直接 `npm test`/`npm pack` 失败，或测到旧 dist | `pretest`/`preeval:gate`/`preverify:install`/`prebench` 先 build；CI 固定 `npm ci → build → typecheck → test`；`build` 用 `tsc -b --force`；`noEmitOnError: true`；`verify-install`/`release.mjs` 检查 dist 清单 |
| **`tsbuildinfo` 残留** | 删除 `dist/` 后 `tsc -b` 静默不 emit | `build` 使用 `--force`，或 `clean` 后重建；CI 用干净 checkout |
| **测试源码读取空转** | `pending-tx-contract`/`rfc-guards`/`smoke-contracts` 只扫 `.mjs`，改 `.ts` 后循环为空、守卫静默通过 | 统一源码路径/扩展名 helper；遍历覆盖 `.ts/.js` 且排除 `dist`；为 TS 语法加 scanner 单测；逐文件列附录 A 清单 |
| **发布版本未 bump** | `v*` 标签把同版本外围包当历史版本跳过，迁移代码不发布 | Phase 1/4 bump 各被迁包；同步 README 包表、版本矩阵、lockfile、release fixture；明确 `v*`/`@nebis/<pkg>@<ver>` 标签 |
| **`prepack` 与 `--ignore-scripts` 冲突** | dry-run integrity 与 publish tarball 不一致 | 不依赖 prepack；CI/发布显式 build；若用 prepack 则移除 `--ignore-scripts` 并更新 release.test |
| **类型迁移工作量** | `strict:false` 下转 `.ts` 仍出现大量 TS2339/TS2345；strict 下更多 | 逐文件补类型、先建 types.ts、按实际错误量排期；Phase 3A 只建骨架与 `any` 清单，3D 统一清零 |
| **文档漂移** | README/技能/SPEC 仍给旧源码路径或“直接跑 bin 验证源码” | 按 §4.6 文档同步矩阵同 PR 更新；`rfc-guards`/`docs-sync` 断言同步；archive 保留历史 |
| **React 类型与宿主不匹配** | `@types/react@18` 与 DSH React 19 冲突，客户端类型检查失败 | 按宿主使用 React 19 devDeps；base `types: ["node"]`，client 单独 `types: ["react"]`；兼容旧宿主时记录范围 |

---

## 7. 明确不做的事（Non-goals）

1. **不借迁移重构业务逻辑或拆分大文件**（`dsh/client-parts` 的模块化是 T4 明确例外），避免语义变更与类型迁移混在一起。
2. **不一次性重写测试文件为 TS**；测试继续作为回归护栏，但源码读取/动态 import/跨包 import 的测试必须按附录 A 改造。
3. **不引入任何运行时依赖**（如 `zod`、`commander`、`chalk` 等），保持 `@nebis/cli` 零运行时依赖定位；新增 TypeScript/esbuild/React 类型全部是根 `devDependencies`。
4. **不改变 CLI 命令面、JSON 输出契约、存储目录结构与 team manifest 格式**。
5. **不迁移明确例外**：`packages/cli/ui/server.mjs`、`packages/cli/bin/*.mjs`、`packages/nebis/bin/nebis.mjs`、`packages/opencode/nebis.js`、`packages/cli/examples/remote-provider-dir.mjs`、测试 `.mjs`。不得为了“全 TS”改变 `ui/server.mjs` 归属、`opencode` 插件加载/命令注入契约或 bin 路径。
6. **不在本 RFC 内为 `@nebis/cli` 的 UI 引入构建链**；esbuild 仅用于 `@nebis/dsh` 客户端，`assets-ui`/`ui/server.mjs` 保持零构建、零第三方运行时依赖，不触发 RFC-0002 D4 的 `@nebis/ui` 拆分。

---

## 附录 A：迁移引用面清单（必须同步处理）

### A.1 源码内部导入

- `packages/cli/src`：895 处 `from './*.mjs'` + 15 处 `import('./*.mjs')`；改名时全部改为 `.js`。
- `packages/registry/src`：15 处内部 `.mjs`；`packages/provider-gbrain/src`：4 处内部 `.mjs`。
- `packages/dsh`：9 个根 JS 之间的相对导入（`./assistant.js`、`./panel.js` 等）；迁 `src/*.ts` 后保持 `./*.js` 说明符，编译到 `dist/` 同目录可解析。
- bin/ui：`packages/cli/bin/nebis.mjs`、`bin/nebis-mcp.mjs`、`ui/server.mjs`、`packages/registry/bin/nebis-registry.mjs`、`packages/provider-gbrain/bin/nebis-provider-gbrain.mjs` 共 5 处 `../src/*.mjs` 导入。

### A.2 测试引用

- 静态 `from '../src/*.mjs'`：343 处 / 106 个文件。
- 动态 `import('../src/...')`：3 处；`new URL('../src/...')`：15 处（`setup.mjs`、`conflicts.mjs`、`spec-17-trust-integrity.mjs`、`p1-p2-fixes.mjs`、`recurrence.mjs`、`health.mjs`、`knowledge-review.mjs`、`skill-audit.mjs`、`improve.mjs`、`structural-helpers.mjs`、`next-round-governance.mjs` 等）。
- 跨包/其它：dsh 约 22 处（14 个测试文件：`panel.mjs`、`auto-handoff.mjs`、`gaps.mjs`、`dsh-shortcuts.mjs`、`p1-p2-fixes.mjs`、`perf-panel.mjs`、`dsh-reflection.mjs`、`dsh-assistant.mjs`、`host-recall.mjs`、`governance.mjs`、`correction-assistant.mjs`、`dsh-receipts.mjs`、`corrections.mjs`、`plugins.mjs`）；opencode 4 处；registry `src` 4 处（`next-round-governance.mjs`、`p1-governance-enhancements.mjs`、`risk-hardening.mjs`、`security-malicious-skills.mjs`）；`ui/server.mjs` 1 处（`p1-provider-ui-bridge.mjs`）；`packages/registry/test/stage3-registry-lifecycle.mjs` 导入 `../../cli/src/team.mjs` 1 处；`packages/registry/test/registry.mjs` 的 `../src` 导入；`packages/provider-gbrain/test/adapter.mjs` 的 `../src` 导入。

### A.3 读取/扫描源码的测试（不能只改 import）

- `packages/cli/test/smoke.mjs`：`4224, 4725, 4871-4872, 4903, 4941, 4949` 等读取 `src/*.mjs` 并做格式敏感断言。
- `packages/cli/test/smoke-contracts-cli.mjs`：`632-633, 665, 690, 737, 1630, 2397, 2481, 3521-3523`；`3473-3475` 允许列表与 `3493-3503` 的 `.mjs` 遍历。
- `packages/cli/test/smoke-scope-team.mjs`：`2176, 2287, 2329, 2383`。
- `packages/cli/test/smoke-adapters.mjs`：`313, 320`。
- `packages/cli/test/panel.mjs`：`3624, 3628`（`assets-ui.mjs`/`report-html.mjs`），以及 `3702-3713` 的 dsh `files`/`exports` 断言、单引号源码正则。
- `packages/cli/test/report.mjs`：`685, 689`。
- `packages/cli/test/p1-provider-ui-bridge.mjs`：`123`（`remote-provider.mjs`）。
- `packages/cli/test/docs-sync.mjs`：`18`（import `src/adapters.mjs`）、`105`（读 `src/cli.mjs`）。
- `packages/cli/test/security-limits.mjs`：`40-41`、`130-153`（`readSrc` 多个文件）。
- `packages/cli/test/pending-tx-contract.mjs`：`20`、`170`（`srcDir` + `.mjs` 过滤 + exempt 映射）。
- `packages/cli/test/rfc-guards.mjs`：见 §4.3 全部条目。
- `packages/cli/test/risk-hardening.mjs`：`20`（registry src）、`205-207`（`client-parts/`）。
- `packages/cli/test/dsh-shortcuts.mjs`：`220-236`（`pluginVersion`）。
- `benchmarks/eval-corrections.mjs`、`benchmarks/eval-e2e.mjs`：直接导入 cli src。

### A.4 bin 引用

- `packages/cli/test`：92 处 `bin/nebis.mjs` 相关引用（含 `path.join` 形式）；tests/scripts/CI 合计 103 处。bin 薄壳保留后大多不需要改，但 `packages/cli/test` 中涉及 `new URL('../src/...')` 的仍需按 A.2 改。
- 其它硬编码：`scripts/verify-install.mjs:159`、`.github/scripts/release.mjs:243`、`.github/scripts/release.test.mjs:92`、`.github/workflows/test.yml:179, 302, 317, 324, 378`、`scripts/verify-host-e2e.mjs`、`scripts/verify-team-governance.mjs`、`benchmarks/eval-e2e.mjs`、`benchmarks/eval-recall.mjs`。本 RFC 保留 `bin` 路径，除 dsh/registry 测试外不改这些硬编码。

---

## 附录 B：验证命令与干净环境检查

```bash
# Phase 0 起，每个阶段都应从无 dist 的干净状态验证
rm -rf packages/*/dist packages/*/*.tsbuildinfo tsconfig.tsbuildinfo
npm ci
npm run typecheck
npm run build
npm test
npm run quality

# 发布/打包前
npm run verify:install
node .github/scripts/release.mjs dry-run

# DSH 客户端（Phase 4）
npm run client:check
npm run typecheck:client
node packages/cli/test/panel.mjs
node packages/cli/test/plugins.mjs
node --test packages/cli/test/e2e-hosts.mjs

# 离线/守卫
node packages/cli/test/rfc-guards.mjs
node packages/cli/test/docs-sync.mjs
node packages/cli/test/pending-tx-contract.mjs
node packages/cli/test/security-limits.mjs
```

**验收注意**：

- 删除 `dist/` 后必须能自动 build 并通过；若直接 `npm test`/`npm pack`/`release.mjs dry-run` 在缺 dist 时静默成功，视为不满足 Phase 0 退出标准。
- `node packages/cli/bin/nebis.mjs --help` 在迁移后运行的是 `dist/` 产物，不再是源码；README/AGENTS 必须改成“先 `npm ci && npm run build`，再运行 bin 或 `npm run typecheck`”。
- `docs-sync`/`rfc-guards` 等测试必须断言它们实际扫描到了预期的源文件数量，避免 `.mjs` → `.ts` 后循环为空却显示通过。
