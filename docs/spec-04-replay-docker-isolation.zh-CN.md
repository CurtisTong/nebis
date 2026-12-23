# SPEC-04：Replay 容器隔离加固与真实 Docker Daemon 集成测试

| 字段 | 内容 |
| --- | --- |
| **编号** | SPEC-04 |
| **状态** | 已完成（2026-12-22） |
| **优先级** | P1 |
| **所属计划** | [SPEC-PLAN-2026-12-22](./spec-plan-2026-12-22.zh-CN.md) |
| **预估规模** | M（2–3 人日） |

---

## 1. 背景与问题

经核查 [packages/cli/src/replay.mjs](../packages/cli/src/replay.mjs#L200-L318)，Replay 的 Docker 执行路径目前已具备参数白名单、默认 `--network none`、非 root `--user uid:gid`、`HOME=/tmp` 与环境变量白名单，但仍存在三项明确短板：

1. **宿主目录可被直接改写**：`dockerArgs()` 使用 `-v ${cwd}:${cwd}` 读写挂载，恶意或异常任务卡可直接修改开发者当前工作区文件；
2. **默认资源与权限上限未固化**：`--cap-drop ALL`、`--pids-limit`、`--memory` 等仅作为可选 `extraArgs` 白名单项，而非默认基线；
3. **缺少真实 Docker daemon 验证**：现有测试仅用桩 `docker` 脚本验证 argv，未在真实容器引擎上验证边界是否真正生效。

---

## 2. 目标与非目标

### 目标

- 为 Docker 执行路径提供工作区隔离模式（只读挂载或临时快照副本挂载），确保容器无法污染宿主项目原目录。
- 为 Docker 执行路径设定默认安全基线（`--cap-drop ALL`、默认 `--pids-limit`、`--memory`），并记录镜像与隔离模式到运行结果中。
- 在 CI（Linux runner）中落地真实 Docker daemon 的正/负向集成测试。

### 非目标

- 不取消个人开发者本地默认 `local` 模式（无 Docker 环境仍可正常开发与单测；团队/CI 通过 `REPLAY_REQUIRE_ISOLATION: true` 强制隔离）。
- 不引入 Docker SDK 或任何第三方运行时依赖（继续通过 `spawnSync('docker', argv)` 调用）。

---

## 3. 核心契约设计

### 3.1 工作区隔离挂载（`executor.mount`）

在 `task.executor`（`type === 'docker'`）中新增可选字段 `mount`：

- `"ro"`：只读挂载 `-v ${cwd}:${cwd}:ro`，配合 `-e TMPDIR=/tmp`；
- `"snapshot"`：运行前将 `cwd` 复制到临时目录（排除 `.git` 大对象或使用 `git worktree` / 过滤复制，避免泄露 `.env` 等未跟踪敏感文件），将临时目录挂进容器，跑完即清理；
- `"rw"`：兼容既有行为（直接读写挂载 `cwd`）。

默认策略：
- 当 `config.REPLAY_REQUIRE_ISOLATION === true` 时：禁止 `mount: "rw"`（默认采用 `"ro"`，需要写构建产物时卡片可显式声明 `"snapshot"`）；
- 当 `config.REPLAY_REQUIRE_ISOLATION === false` 时：默认保持向后兼容或推荐 `"ro"`（需在实现前确认是否将非隔离模式默认维持 `"rw"` 以免破坏存量卡片）。

### 3.2 默认容器安全基线

`dockerArgs()` 默认附加（资源上限允许 `extraArgs` 覆盖，但 `--cap-drop ALL` 与 `--security-opt` 为内核固定基线）：

- `--cap-drop ALL`（不可覆盖，`--cap-drop` 不在 `DOCKER_EXTRA_ARGS` 中）
- `--security-opt no-new-privileges`（仅由内核固定追加，不放进用户可控 `DOCKER_EXTRA_ARGS`）
- `--pids-limit 256`
- `--memory 1g`

`DOCKER_EXTRA_ARGS` 白名单收紧：移除 `--tmpfs` 与 `--add-host`（防止覆盖只读挂载或改写容器 hosts 映射）。

当 `config.REPLAY_REQUIRE_ISOLATION === true` 时：
- 强制 `network === 'none'`（已有）；
- 强制 `mount !== 'rw'`；
- 可选配置 `REPLAY_REQUIRE_IMAGE_DIGEST: true`（默认 `false`），开启时要求 `image` 必须含 `@sha256:<64hex>`；该配置仅在隔离开启时生效。

### 3.3 失败关闭与运行记录

- Docker 二进制缺失、daemon 未启动、镜像拉取失败、OOM（exit 137）、超时（`ETIMEDOUT`）时，均写入带明确错误码与 `environmentDigest` 的失败运行记录，闸门一律拒绝。
- 运行记录中补充 `executor.mount` 与实际生效的 `securityBaseline` 摘要，方便审计追溯。

### 3.4 真实 Docker Daemon 集成测试

- 新增 `packages/cli/test/replay-docker.integration.mjs`：
  - 本地无 Docker 或未设置 `NEBIS_TEST_DOCKER=1` 时自动跳过（不破坏离线 `npm test`）；
  - 在 `.github/workflows/` 中增加独立 job（如 `docker-replay-integration`），在 Ubuntu runner 上以 `NEBIS_TEST_DOCKER=1` 运行，使用轻量官方镜像（如 `alpine:3.20` 或 `node:22-alpine`）。
- 必须覆盖 1 个正向 + 4 个负向用例：
  1. **正向**：合法 `exit` 与 `number` 卡片在容器内完成交错运行并产出 `improved`；
  2. **负向 1（防改宿主目录）**：卡片尝试在 `${cwd}` 写入文件，`ro` 模式报错失败，`snapshot` 模式宿主原目录无任何改动；
  3. **负向 2（防出网）**：卡片尝试访问外部 IP/域名，在 `--network none` 下失败；
  4. **负向 3（防读凭据）**：宿主环境设置 `GITHUB_TOKEN=secret` 与 `$HOME/.ssh`，容器内读取均为空/不存在；
  5. **负向 4（防参数逃逸与资源耗尽）**：传入 `--privileged` / `-v /:/host` 被 `validateReplayTask` 拒绝；超内存/超 PID 进程被容器终止并触发失败关闭。

---

## 4. 涉及文件

- [packages/cli/src/replay.mjs](../packages/cli/src/replay.mjs)
- [packages/cli/src/risk.mjs](../packages/cli/src/risk.mjs)
- `packages/cli/test/replay-docker.integration.mjs`（新增）
- `.github/workflows/`（新增或扩展集成测试 job）
- `README.md` / [README.zh-CN.md](../README.zh-CN.md)（更新容器验证状态说明）

---

## 5. 验收标准

1. GitHub Actions CI 上 `docker-replay-integration` 真实容器正/负向用例全部绿灯。
2. 隔离模式下运行任意卡片后，宿主项目目录文件零变更。
3. 离线环境执行 `npm test` 仍 0 失败、不访问网络。
4. `packages/cli/test/rfc-guards.mjs` 全部通过。

## 6. 评审补强（2026-12-23）

- `--cap-drop ALL` 改为内核固定基线，`executor.args` 不再接受 `--cap-drop`，门禁复核的运行记录也只按 `ALL` 判定。
- `"snapshot"` 改为每个基线和候选样本各自新建并清理一份快照，前一样本写入不会污染后一样本。
- 快照默认只复制 Git 已跟踪文件，未跟踪的自定义凭证文件不会进入容器；`executor.snapshot.exclude` 可排除更多已跟踪文件，非 Git 目录若未提供 `executor.snapshot.include` 则 fail-closed。
- 发布工作流调用完整测试工作流（含 Node 20/22 矩阵、真实 Docker 集成测试、打包安装与 registry 冒烟）作为发布前的硬门禁。
