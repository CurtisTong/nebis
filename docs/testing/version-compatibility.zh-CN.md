# 版本兼容矩阵

| 字段 | 内容 |
| --- | --- |
| **文档编号** | VERSION-COMPATIBILITY |
| **状态** | Active（2026-12-27 建立，对应 P0-07） |
| **适用范围** | 工作区 7 个包的版本关系、6 个公开文档宿主（另含 1 个内部 preview 宿主 `cursor`）的支持等级与实测版本、Node.js 基线、已知限制 |
| **单一事实源** | 包版本与 Node engines：`package.json`、`packages/*/package.json`、`package-lock.json`；宿主元数据：`packages/cli/src/adapters-catalog.ts`（经 `adapters.ts` 暴露）；本文档是集中可核对的矩阵视图，由测试校验不得漂移 |
| **相关文档** | [产品验证与真实宿主 E2E](./product-validation.zh-CN.md) · [跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md) · [已知局限与能力边界](../product/known-limitations.zh-CN.md) · [SPEC-01](../spec-01-adapter-matrix-sync.zh-CN.md) · [RFC-0002](../rfc-0002-long-term-positioning-and-slimming.zh-CN.md) · [P0 能力补齐计划](../plan-2026-12-26-product-capability-remediation.zh-CN.md) |

> **口径**：本矩阵只记录可追溯的验证与配置事实。每个正式支持组合都带版本、日期和证据来源；没有证据的宿主或版本只标注为 `preview` / `unverified`（未验证），不得写成已验证、已实测或正式承诺。真实宿主证据使用本地回环模型桩，证明链路触发/采集/处理/返回，不证明真实模型质量或供应商网络。

---

## 1. 版本策略与兼容边界

- **核心绑定组（lockstep）**：`@nebis/cli`（内核）与 `@nebis/nebis`（`npx` 入口）必须保持同一版本；`@nebis/nebis` 对 `@nebis/cli` 使用精确版本依赖，不允许 `^` / `~` / `latest` 漂移；根工作区 `package.json` 与 `package-lock.json` 同步该版本。
- **外围独立 SemVer（RFC-0002 V1）**：`@nebis/skill`、`@nebis/dsh`、`@nebis/opencode`、`@nebis/registry`、`@nebis/provider-gbrain` 各自独立发布与升版，版本号可以与 `@nebis/cli` 不同；它们通过稳定协议（`nebis-adapter/v1` 清单、CLI `--json` 契约、`nebis-data/v1`、`remote-provider/v1`）与内核解耦。
- **插件不导入内核**：`@nebis/dsh` 与 `@nebis/opencode` 不声明对 `@nebis/cli` 的 peer dependency，只通过 `PATH` 或显式命令调用 `nebis`；DSH 在 CLI 版本低于插件版本时提示升级，opencode 不做版本协商。`@nebis/dsh` 另行声明可选的 `react >= 18` peer dependency（由 DSH 宿主提供，不随包安装），这不构成对内核的依赖。
- **Node.js 基线**：根工作区与全部 7 个包声明 `engines.node = ">=20"`；Node `<20` 明确不支持。CI 测试矩阵为 Node `20`、`22`；发布任务使用 Node `24`（OIDC 受信任发布要求 `node >=22.14.0`、`npm >=11.5.1`）。
- **宿主支持等级**：与 [产品验证记录](./product-validation.zh-CN.md) 的四级口径一致：`committed` 正式承诺、`verified-auxiliary` 已验证辅助、`preview` 预览（仅配置生成）、`unverified` 未验证。能力层级（`H0` / `H0*` / `H1`；JSON `tier` 旧别名 `T0` / `T0*` / `T1`）只描述宿主能力，不等于验证状态或版本承诺。
- **发布一致性与历史异常（2026-12-30，SPEC-27）**：`release.yml` 要求 tag 指向 `HEAD` 且提交是 `origin/main` 祖先；`release.mjs` 直接校验 `package-lock.json`（根版本、7 个工作区版本、`@nebis/nebis` 精确依赖、`node_modules` 链接），`npm publish` 使用 `--ignore-scripts`，同版本但本地 tarball 摘要变化会报 `version-reused-with-changed-content` 并要求升版；`verify` 后产出 `release-manifest.json`（`tag`/`ref`/`gitSha`/包版本/`integrity`/`gitHead`/`provenance`/`files`/`packageDigest`）。历史 `v0.6.3` tag 因发布失败没有 cli/nebis/skill 产物；`v0.6.4`/`v0.6.5` 已发布 npm 产物的 `gitHead` 不在当前 `main`，其 tag 指向重写后的提交；这些历史产物不重写，修复路径是发布 `0.6.9+` 并由维护者配置 GitHub tag ruleset（禁止移动/删除 `v*`）、`main` 保护与可选的 `release` 环境审批（外部操作）。`@nebis/provider-gbrain@0.6.2` 历史上缺少 `gitHead`/provenance，仅在内容摘要一致时按 legacy 历史版本跳过。

## 2. 工作区包版本矩阵

| 包 | 版本 | 版本关系 | Node engines | 验证日期 | 证据 / 说明 |
| --- | --- | --- | --- | --- | --- |
| `@nebis/cli` | `0.7.0` | 核心绑定（lockstep） | `>=20` | `2027-01-02` | `package.json` / `package-lock.json`；`smoke-wiring`、`.github/scripts/release.test.mjs` 与 `npm test` 校验同版本和精确依赖（稳定版，发布至 npm `latest` tag）。 |
| `@nebis/nebis` | `0.7.0` | 核心绑定（lockstep；精确依赖 `@nebis/cli`） | `>=20` | `2027-01-02` | `package.json` 的 `dependencies["@nebis/cli"]` 与 `@nebis/cli` 版本一致；`release.test.mjs` 与 `npm test` 校验入口安装（稳定版，发布至 npm `latest` tag）。 |
| `@nebis/skill` | `0.6.9` | 外围独立 SemVer | `>=20` | `2027-01-02` | `package.json` / `package-lock.json`；与 `@nebis/cli` 版本不同属正常，随仓库与 `npm test` 校验。因 RFC-0005/0006 技能正文更新升至稳定版 `0.6.9`（npm `latest` tag）。 |
| `@nebis/dsh` | `0.6.7` | 外围独立 SemVer | `>=20` | `2027-01-02` | `package.json` / `package-lock.json`；`nebis-adapter.json` 与插件源码经 `npm test`；CLI 更旧时由插件提示。因 `v0.6.9` 后客户端与元数据更新升至稳定版 `0.6.7`（npm `latest` tag）。 |
| `@nebis/opencode` | `0.6.5` | 外围独立 SemVer | `>=20` | `2027-01-02` | `package.json` / `package-lock.json`；`nebis-adapter.json` 与插件源码经 `npm test`；不声明 CLI 版本下限。因 `v0.6.9` 后插件与清单更新升至稳定版 `0.6.5`（npm `latest` tag）。 |
| `@nebis/registry` | `0.6.7` | 外围独立 SemVer | `>=20` | `2027-01-02` | `package.json` / `package-lock.json`；独立 `nebis-registry` CLI，经 `npm test` 的 registry 套件校验。因 `v0.6.9` 后签名模块与清单更新升至稳定版 `0.6.7`（npm `latest` tag）。 |
| `@nebis/provider-gbrain` | `0.6.7` | 外围独立 SemVer | `>=20` | `2027-01-02` | `package.json` / `package-lock.json`；独立 `remote-provider/v1` 程序，内核不导入；经 `npm test` 的 provider 套件校验。因 `v0.6.9` 后清单元数据更新升至稳定版 `0.6.7`（npm `latest` tag）。 |

> 版本关系与 `package-lock.json` 工作区记录一致；`@nebis/cli`、`@nebis/nebis` 与根 `package.json` 版本必须相等，其余五个外围包允许独立版本号。

## 3. 宿主兼容矩阵

| 宿主 | 支持等级 | 能力层级 | 实测版本 | 验证日期 | 状态与证据 |
| --- | --- | --- | --- | --- | --- |
| Claude Code (`claude-code`) | `committed` 正式承诺 | `H0` | `2.1.358` | `2026-12-27` | 已实测（真实宿主 + 回环模型桩）：`node scripts/verify-host-e2e.mjs claude-code --json`；证据详见 [产品验证记录](./product-validation.zh-CN.md#31-claude-code)。 |
| Codex CLI (`codex`) | `committed` 正式承诺 | `H0` | `0.179.0` | `2026-12-27` | 已实测（`/hooks` 授信后的真实宿主 + 回环模型桩）：`node scripts/verify-host-e2e.mjs codex --json`；证据详见 [产品验证记录](./product-validation.zh-CN.md#32-codex-cli)。 |
| opencode (`opencode`) | `committed` 正式承诺 | `H1` | `2.6.4` | `2026-12-27` | 已实测（`opencode run --standalone` + 回环模型桩）：`node scripts/verify-host-e2e.mjs opencode --json`；证据详见 [产品验证记录](./product-validation.zh-CN.md#33-opencode)。2.x 仅记录轮次，不支持自动召回注入。 |
| ZCode (`zcode`) | `verified-auxiliary` 已验证辅助 | `H0*` | `0.18.0` | `2026-12-21` | 历史辅助证据：`zcode -p` Stop 载荷；4.2.0 桌面端回环测试；P0-06 未复跑。 |
| DeepSeek Harness (`deepseek-harness`) | `verified-auxiliary` 已验证辅助 | `H1` | `0.4.0-rc.1` | `2026-12-29` | 隔离桌面端实测（`@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`、`autoRecall: true`、本地回环模型桩）：`agent/pre-step` 注入 3 条记忆写入 `stats/recalls`，`session/event`（`turn/end`）写入实时轮次观测，`doctor` `ledgerReconciliation` 通过。 |
| WorkBuddy 桌面端 (`workbuddy`) | `verified-auxiliary` 已验证辅助 | `H1` | `5.13.2` | `2026-12-21` | 历史辅助证据：MCP 配置被接受、3/3 工具启用、真实 capture 与导出上架；P0-06 未复跑。 |

**四级支持等级定义**（`SUPPORT_LEVELS`）：

| 代码值 | 中文 | 英文 | 含义 |
| --- | --- | --- | --- |
| `committed` | 正式承诺 | Official commitment | 首批稳定试点宿主，具备真实宿主“触发 → 采集 → 处理 → 返回结果”证据。 |
| `verified-auxiliary` | 已验证辅助 | Verified auxiliary | 有历史验证记录，但不属于首批稳定试点承诺。 |
| `preview` | 预览（仅配置生成） | Preview (config only) | 可依据厂商文档生成配置，但没有真实宿主运行证据。 |
| `unverified` | 未验证 | Unverified | 仅用于发现列表；运行行为与配置结构均未在本地验证。当前没有宿主标记为 `unverified`；任何未验证项都不得展示为已验证或正式承诺。 |

**边界提醒**：首批正式承诺宿主固定为 Claude Code、Codex CLI、opencode；上表版本是已观察到的证据版本，不代表所有未来补丁/次版本自动成立。opencode 1.x 路径保留兼容代码但未重新实测；夹具测试、`demo` 与静态契约检查不构成真实宿主 E2E。第三方或未列入本表的适配器不在正式支持范围内。

**跨 Agent 复用补充（P1-04，2026-12-28）**：在上述三个版本上另以 `node scripts/verify-cross-agent-reuse.mjs all --json` 验证同一本地 store 迁移/导出至 Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4` 后召回同一知识版本且无过期/跨项目泄漏；Claude Code 与 Codex CLI 自动召回注入成立，opencode 2.x 仅记录轮次并以宿主项目内手动召回验证，详见[跨 Agent 知识复用验证记录](./cross-agent-reuse-validation.zh-CN.md)。该补充证据不改变上表支持等级、测试版本或验证日期，也不外推到其他版本。

## 4. Node.js 兼容矩阵

| 场景 | 版本范围 | 证据 / 配置 | 验证日期 | 限制 |
| --- | --- | --- | --- | --- |
| 运行时与开发（根工作区及全部 7 个包 `engines.node`） | `>=20`；本机实测 `v22.23.1`；CI 测试矩阵 `20`、`22` | `package.json`、`packages/*/package.json`、`.github/workflows/test.yml`、`scripts/verify-install.mjs`、`scripts/verify-host-e2e.mjs`；2026-12-27 在 Node `v22.23.1` 运行 `npm test` | `2026-12-27` | Node `<20` 明确不支持；本轮未在本地复跑 Node 20 或 Node 24，CI 矩阵按工作流配置记录。 |
| 发布流水线 | 运行时基线 `>=20`；发布任务使用 `24`；OIDC 受信任发布要求 `node >=22.14.0`、`npm >=11.5.1` | `.github/workflows/release.yml`、`.github/scripts/release.mjs`（`buildReleaseManifest().node = ">=20"`、`validatePackageLock`、`release-manifest.json`） | `2026-12-30` | 发布门禁/清单/lock/dispatch/tag 保护由 `.github/scripts/release.test.mjs` 与 `packages/cli/test/release-{gate,manifest}.test.mjs` 静态或替身覆盖；不真实 npm publish/推 tag；GitHub ruleset/main protection/`release` environment 需维护者外部配置。 |

## 5. 已知限制与未支持项

1. **包版本不要求全等**：按 RFC-0002 V1，仅核心绑定组 `@nebis/cli` + `@nebis/nebis` 强制同版本；外围包版本不同不是故障，但跨版本组合未经逐一矩阵实测。
2. **插件与 CLI 无自动版本协商**：`@nebis/dsh`、`@nebis/opencode` 通过 `PATH`/显式命令调用 CLI，未声明对 `@nebis/cli` 的 peer dependency（`@nebis/dsh` 仅声明可选的 `react >= 18` 宿主 peer dependency）；CLI 过旧时可能缺少插件调用的命令。DSH 会在 CLI 版本低于插件版本时提示，opencode 没有此类提示。
3. **技能包无版本绑定**：`@nebis/skill` 通过 Agent Skills 仓库分发，与特定 CLI 版本没有依赖约束；使用前应先确认 `nebis --version` 与文档一致。
4. **宿主版本证据仅覆盖已验证版本**：Claude Code `2.1.358`、Codex CLI `0.179.0`、opencode `2.6.4` 的正式承诺基于 2026-12-27 的隔离验证；更高或更低版本未验证，不得外推。Codex 新命令需在 `/hooks` 重新授信。
5. **已验证辅助宿主状态区分**：ZCode、WorkBuddy 仍保持 2026-12-21 历史证据（未在 P0-06 复跑）；DeepSeek Harness 已于 2026-12-29 在隔离的 `0.4.0-rc.1` 桌面端复核 `autoRecall` 注入与 `turn/end` 采集（`@nebis/dsh@0.6.6` + `@nebis/cli@0.6.9`），仍保持 `verified-auxiliary` 不自动升级为正式承诺。
6. **opencode 版本差异**：2.x 仅记录轮次，不支持自动召回注入；1.x 的 `server()` 与召回路径保留代码但未重测。
7. **Node 与模型边界**：Node `<20` 不支持；宿主验证使用本地回环模型桩，不代表真实模型推理质量、真实供应商网络或账号行为，仓库 CI 的离线红线与零运行时依赖不变。
8. **额外第三方适配器**：通过 `NEBIS_ADAPTERS` / `NEBIS_ADAPTER_PATHS` 发现的第三方清单不在本矩阵正式支持范围内，即使声明 `supportLevel` 也需自行验证。
9. **Windows 未在实机验证**：Windows 分支（目录联接、`cmd.exe`、命令引号与重定向检测）仅在 macOS 下测试覆盖，尚未在真实 Windows 环境运行；具体边界见[已知局限与能力边界](../product/known-limitations.zh-CN.md)。
10. **静态启发式不等同运行时观测**：静态发现标注 `heuristic`，运行时权限符合性 `runtimeConformance` 固定 `unobserved`；本矩阵中的宿主验证只覆盖链路契约，不代表技能安全、运行时合规或通用 prompt-injection 检测。证据与非目标边界见[已知局限与能力边界](../product/known-limitations.zh-CN.md)。

## 6. 更新与验证清单

1. 升版时先更新目标 `packages/<dir>/package.json` 与 `package-lock.json`；发布内核时同步 `@nebis/cli`、`@nebis/nebis`、根 `package.json` 与 `@nebis/nebis` 对 `@nebis/cli` 的精确依赖。
2. 更新宿主证据时同步 `packages/cli/src/adapters-catalog.ts` 的 `VERIFICATION`（`supportLevel`、`testedVersion`、`testedAt`、`evidence[]`）、[产品验证记录](./product-validation.zh-CN.md)、根中英文 README、`nebis-adapter.json`（若宿主是插件包）与本矩阵。
3. 更新 Node 基线或 CI 矩阵时同步所有 `package.json` 的 `engines`、`.github/workflows/test.yml` / `release.yml`、`.github/scripts/release.mjs` 与本矩阵。
4. 运行 `node --test packages/cli/test/version-compatibility.mjs` 与根目录 `npm test`；一致性测试会校验本矩阵、`package.json`/`package-lock.json`、适配器元数据、README 与文档索引同步，并断言预览/未验证项没有被写成已验证。
5. 命令面保持不变：本矩阵不新增顶层命令，也不改变既有 `--json` 输出契约。

## 7. 修订记录

- **2026-12-27（P0-07）**：建立版本兼容矩阵；集中列出 7 个工作区包的 lockstep / 独立 SemVer 关系与当前版本、7 个宿主的支持等级/能力层级/实测版本/验证日期/证据来源、Node.js 基线（全部包声明 `>=20`，CI Node 20/22，发布 Node 24）与已知限制；新增 `packages/cli/test/version-compatibility.mjs` 自动核对矩阵与包清单、锁文件、适配器元数据、README 和文档引用。
- **2026-12-27（P0-09）**：补充 Windows 实机未验证、静态启发式与 `runtimeConformance: unobserved` 口径及[已知局限与能力边界](../product/known-limitations.zh-CN.md)链接，与 P0-06 验证记录和根 README 中英文保持一致；未新增或改写宿主实测证据。
- **2026-12-28（P1-04）**：补充跨 Agent 知识复用验证链接与三宿主版本边界说明（Claude Code 2.1.358 / Codex CLI 0.179.0 / opencode 2.6.4，2026-12-28；opencode 2.x 仅手动召回），宿主矩阵行的支持等级、实测版本与验证日期保持 P0-06/P0-07 原记录不变。
- **2026-12-30（SPEC-27）**：记录发布一致性门禁与历史异常（`v0.6.3` 无产物、`v0.6.4`/`v0.6.5` gitHead/tag 脱钩、`provider-gbrain@0.6.2` 无 gitHead）；更新发布流水线证据与 skill/opencode 待升版说明；历史产物不重写，GitHub 保护为维护者外部操作。
- **2026-12-31（v0.6.9 发布准备）**：`@nebis/skill` 0.6.7 → 0.6.8、`@nebis/opencode` 0.6.3 → 0.6.4，同步 `package-lock.json`、中英文 README 包表与本矩阵；`@nebis/dsh`、`@nebis/registry`、`@nebis/provider-gbrain` 保持 0.6.6。
- **2027-01-02（v0.7.0-beta.0 → v0.7.0-beta.1 预发布）**：按 RFC-0005 / RFC-0006 落地与 SPEC-27 门禁，首次标签 `v0.7.0-beta.0` 因 `windows-e2e` RFC-0006 套件 Windows 路径/命令桩问题被门禁阻断未发包；修复 `windows-e2e`（`70bfd52`）全绿后保持不可变标签原则，核心锁步组 `@nebis/cli` / `@nebis/nebis` 升至 `0.7.0-beta.1`，外围 5 包保持未发布的 `0.6.x-beta.0`（`@nebis/skill` `0.6.9-beta.0`、`@nebis/dsh` `0.6.7-beta.0`、`@nebis/opencode` `0.6.5-beta.0`、`@nebis/registry` `0.6.7-beta.0`、`@nebis/provider-gbrain` `0.6.7-beta.0`），由 `release.yml` 统一以 OIDC 发布至 npm `next` dist-tag，不改动稳定线 `latest`。
- **2027-01-02（v0.7.0 正式版发布）**：按 P0 #3 将核心锁步组 `@nebis/cli` / `@nebis/nebis` 从 `0.7.0-beta.1` 转正至 `0.7.0`，外围 5 包从预发布转正为稳定版（`@nebis/skill` `0.6.9`、`@nebis/dsh` `0.6.7`、`@nebis/opencode` `0.6.5`、`@nebis/registry` `0.6.7`、`@nebis/provider-gbrain` `0.6.7`）；同步 `package-lock.json`、中英文 README、已知局限、多团队治理与平台集成文档版本，通过 `release.mjs` 锁文件与 dry-run 门禁后推送 `v0.7.0` 触发 `release.yml` 以 OIDC 发布至 npm `latest` 稳定线；历史 `2026-12-27` 宿主与 `2027-01-02` 预发布证据记录保持不变。
