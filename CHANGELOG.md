# Changelog

All notable changes to `codex-swarm` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### 性能

- Windows 版在构建时预编译只读权限检查组件，批量派工不再为每名成员重复启动 PowerShell 和编译探针。启动超时与文件拒绝访问分别报告。
- 大批量子会话和完整清理在本机按团队分组并行，面板同步显示每个处理中的团队与当前目标。保留逐项核验、团队内删除顺序和失败后的登记。

### 修复

- Windows 的独立成员报完成和团队收尾前，宿主先检查删除权限与文件占用，包括被 Git 忽略的产物。受阻时返回成员和具体路径，保留现场供原成员修复，避免到清理时才发现。
- 独立工作区仍有成员写入或检查中发生变动时，收尾会提示稍后重试。排队中的派工和换模不再重启已关闭的团队。
- 绑定前及派工、合并前检查分支是否被其他工作树占用。建树后中断可按原参数重试；集成树移走后仍从主仓库核对成员工作树登记和锁。
- 并行清理按工作区实际完成时间放行下一组，面板回执按预览顺序显示，保留原接口的结果顺序。

- 存储统计、子会话和完整清理识别 Codex 压缩后的 `.jsonl.zst`，按实际大小预览。模板仍核验内容，宿主删除后复查两种文件，避免误报清理成功。
- Windows 独立工作区预防 Java 性能目录残留，删除前检查权限与文件占用。工作区预览排除受阻副本，列出成员、会话、路径、原因和建议。
- Git 拒绝移除工作树时不再退回递归删除。批量停止成员时保留成功和失败的逐项结果。

- 单项和批量清理清单的确认有效期从 2 分钟延长至 12 小时。待确认入口和预览页显示到期日期与时间。
- 存储管理已打开时，Agent 新生成的清单自动出现。核对中的清单不会被替换，旧预览的取消操作也不会取消新清单。
- 并行读取目录和核对独立工作区，减少重复的 Git 进程与数据库查询。实际清理仍逐项核验后执行。
- 大型存储库使用短时工作线程扫描。Windows 和 macOS 面板在文件监听正常时可复用最近一分钟内未变化的目录统计；手动刷新、Agent 查询、清理预览和执行核验仍读取当前数据。

- 调整成员档位时不再忽略宿主拒绝或回读不符。只改思考模式或速度时保留成员模型，首名成员的覆盖设置不再影响后续成员。

- 已结束团队的历史工作、等待标记不再阻止归档或清理。服务已断开时，主会话未登记或会话未加载只影响自动归档，可直接手动归档或单独清缓存。
- 聊天内嵌卡片最高 480 像素，内容在卡片内滚动；侧栏与全屏使用可用高度。服务启动时保留本版面板页面，避免升级移除旧文件后原聊天无法再打开看板。

### 新功能

**从当前聊天绑定任意本地项目**（0.12.0）

- `bind` 传一个 `workspace_path` 即可选择同级仓库、其他盘上的工作树或普通目录。已有工作树无需再填写主仓路径。
- 从主仓创建独立集成树时，不再要求聊天所在仓库忽略 `.worktrees/`。已有独立树保留未提交的修改。
- 指定子目录时，成员只在该目录内共享工作。看板相对图片路径、变更审计和存储清单使用所选位置。唤醒或恢复共享成员前重新核验绑定。

**Windows 成员默认使用 MXC**（0.11.0）

- 新建和恢复受限成员时使用原生进程隔离，减少不同 Windows 账号导致的私有产物权限冲突。只读和可写分工保持不变。
- 派工前检查本机是否支持 MXC。失败时明确提示，保留由用户选择宿主策略的入口，不自动降低隔离。
- 子目录租约同时限制线程和沙箱的写入根目录。若宿主未确认指定范围，停止启动或恢复。

> MXC 前台命令结束时，子进程也会停止。请把开发服务和依赖它的测试放在同一条命令中。

**在当前聊天绑定集成树**：协调者可用 `bind` 从总目录选择子仓库，新建或复用独立 Git 工作树。正常收尾的只读审查可用 `resume_swarm_id` 续用原团队和看板，后续派工、合并和验收使用同一集成树。

**成员思考模式和速度**：按模型目录选择 `max`、`ultra`、`persistent` 等模式，支持按名称或标称倍数选择速度。可继承父会话、按批次和成员覆盖，也可在工作中调整。成员详情显示速度、倍数及宿主回执。

**清理进度**：存储管理显示当前团队、目标、执行阶段、剩余项数和预计大小。重新打开面板可继续查看同一连接的清理进度，失败时保留已完成项目的统计。

**核验并修复已结束团队的历史状态**（侧栏与主控工具，#7）

- 在「历史状态异常」中核对结束消息、等待游标和各线程最近回合，查看阻塞原因。
- 使用 `swarm_manage` 的 `verify_repair` 和 `repair` 两步操作。修复前重新核验，只有证据一致时才校正协调者的运行标记。不会归档团队或删除缓存。

## [0.7.1] - 2026-12-24

修正已结束团队的等待状态。缓存清理预览分别显示纳入清单的大小和因保护或状态冲突而跳过的目录。

### Bug 修复

**结束后的等待与缓存预览**（MCP 与侧栏，#7）

- 对已结束或已归档团队再次调用 `swarm_wait`，直接返回当前游标，不将协调者写回等待或工作状态。正在进行的等待结束时也会检查团队状态。
- 在缓存预览中列出已跳过团队的缓存类型、路径、大小和原因。这些目录仅供查看，不属于本次清理目标。

> **升级提示**：已存在的冲突状态不会被自动改写。遇到「团队已结束、协调者仍在工作」时请先核对原会话。

## [0.7.0] - 2026-12-24

可以直接问 Agent 哪些团队占用空间、哪些会话阻止了归档，再到侧栏核对清理范围。归档保留全部数据；释放空间时可以只清理构建缓存。

### 新功能

**跨会话管理与自动归档**（协调者与侧栏，3357dff、df1207e）

- 通过 `swarm_manage` 查询团队占用，按项目、成员或会话定位阻塞原因和处理建议。支持批量归档、恢复、设置保护和生成清理预览。
- 当前库默认空闲 7 天后归档，旧库单独开启。启动和每小时检查，不能确认会话空闲时保留原状。恢复回到已结束，不重启成员。
- 侧栏区分主聊天归档与团队归档。可按库和项目筛选，查看逐项处理结果。

**构建缓存和分级清理**（存储管理，#2、#3、3357dff）

- 一处查看新旧库，分别清理工作空间、附属会话或整个团队。保留主聊天，支持限期或永久保护。
- 可只清理已核验的 Cargo 编译目录和本地 Node 依赖，保留独立副本、分支和会话。缓存大小已包含在工作空间统计中。
- 清理清单绑定聊天连接，限时两分钟，执行前重新核对。删除整个工作空间需要单独确认丢弃成果。

**原生看板与共享服务**（Codex 插件，#1、#4）

- 在侧栏查看计划、实时讨论、成员活动和关系图。多个聊天可以复用同一个服务，同仓库的团队分别绑定各自聊天。

### Bug 修复

**Windows 工作区与变更归属**（Worker，#5、#6）

- 在创建或恢复成员前预建授权目录，分别检查沙箱刷新和新建文件权限。预检失败保留原有成果。
- 仅把成功的文件写入归到具体成员，共享变更无法确认作者时按团队提示。

### 其他改进

- 发布包排除本机生成的插件目录。桌面插件请在目标机从源码执行 `pnpm run build:plugin`，再从本地市场安装。

> **升级提示**：自动归档不会删除文件或聊天。确认缓存清理前请停止构建并核对目录。共享依赖和硬链接可能使实际释放空间小于清单大小。

## [0.6.0] - 2026-12-15

Initial public open-source release of `codex-swarm`.

### Added
- **Zero-Daemon Single-Process Stdio MCP Server (`dist/mcp-server.js`)**: Coordinates OpenAI Codex CLI and Desktop sessions over `codex app-server` v2 (`stdio://` or `ws://`) with lazy startup and clean `stdin` EOF teardown.
- **Attached Persistent Worker Threads**: `thread/fork(attachToSource: true)` worker lifecycle with three dynamic tools (`swarm`, `post_message`, `read_board`), zero-token idle parking, `skills` attachment (`SkillUserInput`), and configurable `mcp_allowlist`.
- **Relational SQLite WAL Store (`state-v3.sqlite`)**: Built-in `node:sqlite` (`DatabaseSync`) storage with indexed recipient lookups, incremental `read_board` byte-budget pagination, piggybacked `unread_mentions`, and offline CLI inspection (`list`, `export`, `board`, `watch`, `clean`).
- **Adaptive Workspace Isolation & Batch Primitives**:
  - `inherit` + `owned_paths` glob lease conflict detection, sandbox `writableRoots` narrowing, and post-turn `fileChange`/diff auditing.
  - `share` Git worktrees with automatic Git-ignored dependency junctions (`node_modules`, `.venv`, `venv`) and `branch` standalone clones.
  - Batch `add{members}`, gated batch `merge{names, acceptance_cmd}` with atomic rollback, and batch `kill{names | all_workers}` with dirty-worktree archival (`refs/swarm-archive/...`).
- **Adversarial Verification & Reliability Engine**: Built-in Adversarial Verifier Protocol for read-only reviewers, bounded `AppServerClient` startup retries, in-place `thread/settings/update` model hot-swap, `steer`/`interrupt` delivery modes, and zero-token `DeterministicMonitor`.
- **Bilingual Web Board & Terminal Watch**: Session-local `127.0.0.1` HTTP+SSE Web UI with Overview, Discussion Board, Members, Hive/Mentions Graph playback, offline read-only SQLite fallback, and live English / Simplified Chinese (`EN` / `中文`) switching, alongside reconnecting `codex-swarm watch`.
- **Cross-Platform Installer & Doctor**: Backup-safe `~/.codex/config.toml` patching and `$swarm` skill sync via `codex-swarm install`, `uninstall`, and `doctor`.
- **Open-Source Repository Infrastructure**: Apache-2.0 `LICENSE`, English & Simplified Chinese READMEs, architecture guide, GitHub Actions CI/Release workflows, issue/PR templates, Dependabot, `CONTRIBUTING.md`, and `SECURITY.md`.

<!-- 变更链接 -->
[Unreleased]: https://github.com/ONEGAYI/codex-swarm/compare/v0.7.1...main
[0.7.1]: https://github.com/ONEGAYI/codex-swarm/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/ONEGAYI/codex-swarm/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/ONEGAYI/codex-swarm/commits/v0.6.0
