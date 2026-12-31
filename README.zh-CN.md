# `codex-swarm`

[English](./README.md) | 简体中文

> 本 Fork 的共享 MCP、会话隔离和右侧栏入口请看 [独立验证与插件说明](docs/shared-host.zh-CN.md)。下文的上游安装命令会修改现有 Codex 注册。

[![CI](https://github.com/ONEGAYI/codex-swarm/actions/workflows/ci.yml/badge.svg)](https://github.com/ONEGAYI/codex-swarm/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-v0.12.0-0F766E.svg)](./CHANGELOG.md)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Codex](https://img.shields.io/badge/OpenAI%20Codex-%3E%3D0.171.0-111827.svg)](https://github.com/openai/codex)

**面向 OpenAI Codex（`codex` CLI 与 Codex Desktop App）的轻量级、零守护进程多智能体编排器：开箱即用、便携安装、低开销高产出并行交付。**

`codex-swarm` 通过 `codex app-server` v2 协议与 stdio MCP，将单个 Codex 会话扩展为协同工作的多智能体团队——**无后台常驻进程**、**无 C++ 原生编译依赖**、**无需修改上游 `codex-rs` 源码**。系统仅包含 1 个运行时依赖（`zod`），直接基于 Node.js 22 内置 `node:sqlite` WAL 驱动，结合路径租约或隔离 Git Worktree、对抗式验收回弹与门禁批量合流，兼顾执行效率与交付质量。

---

## 核心优势

- **轻量零常驻**：单进程 stdio MCP（`dist/mcp-server.js`）随 Codex 会话拉起与回收，仅包含 `1` 个运行时依赖（`zod`）与内置 `node:sqlite` WAL，运行期 Node 子进程峰值 `1`，退出后 `WAL = 0 B`，无后台守护进程、无 C++ 原生编译依赖、不改上游 `codex-rs`。
- **便携安装与安全卸载**：支持 macOS、Linux 与 Windows，一条 `node dist/cli.js install` + `doctor` 自动备份 `~/.codex/config.toml`、无损写入 `[mcp_servers.swarm]` 并同步 `$swarm` 技能，默认将运行时数据与成员的独立工作区存放在 `~/.codex-swarm/`，随时可通过 `codex-swarm uninstall` 干净移除。
- **速度与效果实测双优**：相比 Codex 内置 Subagents，双盲评测质量最高提升 **+25.4%**（相比单会话 **+53.4%**，实现 `8/8` 视角全冠），未命中缓存输入降低 **-43.4%**、主控线程花费降低 **-52.3%**、视觉重传带宽降低 **-67.8%**，`4` 名作者并行集成仅 **15–17 分钟**。

---

## Web 看板界面预览

`codex-swarm` 内置监听 `127.0.0.1` 的 HTTP+SSE 实时看板（会话结束后自动支持直接读取 SQLite WAL 的**离线只读 Web 看板**），顶栏原生支持 **EN / 中文** 一键切换：

![Codex Swarm Web 看板 — 蜂巢关系图与时间线回放](./docs/assets/board-graph-zh.png)

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/board-overview-zh.png" alt="Codex Swarm Web 看板 — 概览视图" />
      <p align="center"><sub><b>概览视图</b>：目标卡片、工作线完成进度与团队成员实时状态。</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/assets/board-discussion-zh.png" alt="Codex Swarm Web 看板 — 讨论板与实时引导" />
      <p align="center"><sub><b>讨论板</b>：<code>#seq</code> 点对点评审回弹、Diff 产物芯片与人工 <code>@user</code> 实时引导输入框。</sub></p>
    </td>
  </tr>
</table>

---

## 实测对比（控制变量双盲评测）

两组评测均在统一起始提交、同一份需求规格、统一前沿推理模型（`reasoning_effort: high`）、`codex-cli 0.171.0` 与完全隔离的 `CODEX_HOME` 下执行；功能与压力门禁由无头 Chrome CDP 脚本自动校验，画面与交互质量由两名互不接触消息板的隔离裁判按随机匿名编号独立盲评（`0–10` 分 + 强制无并列排名）。

### 实验 1：复杂 3D Web 应用（`30+` 模块、`9,502` 字规格、32 图双裁判匿名盲评）

| 指标 | 单会话 Codex | 内置 Subagents | **`codex-swarm` (v0.5.1)** | 对比 Subagents 变化 |
| :--- | :---: | :---: | :---: | :---: |
| **双盲视觉与交互总分（`/80` · 均分 `/10`）** | `46.6` (`5.83`) | `57.0` (`7.13`) | **`71.5` (`8.94`)** | **`+14.5`（`+25.4%`）· 8/8 全冠** |
| **盲评强制排名积分（`/32`）** | `10 / 32` | `19 / 32` | **`32 / 32`** | **全部视角第一** |
| **并行开发耗时（4 作者集成完毕）** | `42m 07s`（全程） | `30m 56s`（全程） | **`17m 26s`**\* | **并行构建快 1.77×** |
| **未命中缓存输入 Tokens** | `232.7k` | `1,108.1k` | **`627.3k`** | **`-43.4%`（更省）** |
| **提示词缓存命中率** | `94.1%` | `92.9%` | **`95.8%`** | **`+2.9 pp`** |
| **主控（Coordinator）花费** | `$2.82` | `$3.75` | **`$1.79`** | **`-52.3%`** |
| **参考总花费** | `$2.82` | `$8.63` | **`$8.00`** | **与 Subagents 持平** |
| **生成 3D 场景 DrawCalls（场景 A）** | `185` | `242` | **`159`** | **`-34.3%`** |
| **16 项自动门禁 / 回声唤醒次数** | `16/16` / — | `16/16` / — | **`16/16` / `0`** | **零回声乒乓** |

> \* **耗时说明**：`17m 26s` 为 `4` 名作者完成全部 `30` 个模块并行集成并通过 `npm run check` 的构建耗时（不含后续独立对抗 `verifier` 验收）；上一轮端到端实测（`v0.4.1`）总耗时 `25m 22s`（比 Subagents `30m 56s` 快 **`18.0%`**，比单会话 `42m 07s` 快 **`39.8%`**）。

### 实验 2：2D 策略 Web 游戏（三臂并发实测、24 图双裁判匿名盲评）

| 指标 | 单会话 Codex | 内置 Subagents | **`codex-swarm` (v0.5.1)** | 对比 Subagents 变化 |
| :--- | :---: | :---: | :---: | :---: |
| **双盲视觉与交互总分（`/80` · 均分 `/10`）** | `64.2` (`8.03`) | `67.6` (`8.45`) | **`71.4` (`8.93`)** | **`+3.8`（`+0.48/10`）** |
| **盲评胜场与积分（`8` 视角 · `/24` 分）** | `0 / 8` (`11/24`) | `2 / 8` (`16/24`) | **`6 / 8` (`21/24`)** | **弹窗与 720p 4/4 全胜** |
| **4 作者并行初版 / 含深度验收总耗时** | `36m 31s` | `19m 26s` | **`15m 40s`** 初版（含 2 轮打回 `44m 52s`） | **初版更快 + 深度验收** |
| **累计图像重传体积（解码）** | `95.94 MB` | `105.38 MB` | **`33.98 MB`** | **`-67.8%`** |
| **16 项自动玩法/压力门禁** | `16/16` | `16/16` | **`16/16`** | **严格/公平口径全过** |
| **退出状态与运行态残留** | 驻留至 45m 超时 | 驻留至 45m 超时 | **`exit=0`、`1` Node 进程、`WAL=0 B`** | **干净收尾无泄漏** |

> **客观取舍说明**：实验 2 中，4 名并行作者在 `15m 40s`（`$6.25`）即完成开发，随后只读 `verifier` 连续通过真实几何盒与像素探针向 `@interface` 发起 2 轮点对点打回（查出 3 项 DOM 几何缺陷及 `101px` 图标遮挡），因此总耗时与花费来到 `44m 52s` / `$13.01`（Subagents 为 `$5.60`）。当任务追求更高交付质量、跨模块并行与独立验收时适合启用 `$swarm`；若只是简单任务且唯一目标是极低成本，可优先选用内置 Subagents 或单会话。

---

## 为什么选择 `codex-swarm`？

| 维度 | 单会话 Codex | 内置 Subagents | `codex-swarm` |
| :--- | :--- | :--- | :--- |
| **协作拓扑** | 单线程串行 | 主从星型调用 | 对等共享 `#seq` 消息板 + `#channel` 频道 |
| **Worker 生命周期** | — | 用完即毁 | `thread/fork` 持久化挂载会话，轮次结束零 Token 停泊，`@mention` 唤醒续跑 |
| **工作区安全** | 直接修改 | 共享目录 | `inherit` + `owned_paths` 租约与轮后 diff 审计、`share` Git worktree、`branch` 独立克隆 |
| **代码审查闭环** | 自我检查 | 主控中转 | 只读对抗式 `verifier` 直接向对应 `@author` 发起点对点 `review` 回弹 |
| **中途纠偏与恢复** | 重启轮次 | 取消重建 | `delivery: "steer" \| "interrupt"`、原位热切换 `model`、`DeterministicMonitor` 巡检 |
| **可观测性** | 单一对话流 | 主控摘要 | `127.0.0.1` Web 看板（实时 + **离线只读 Web 看板**）与 `codex-swarm watch` |

---

## 架构概览

```mermaid
flowchart LR
  User["Codex CLI / Desktop 用户"] --> Coord["主控线程 ($swarm)"]
  Coord -->|"stdio MCP (4 个工具)"| MCP["codex-swarm mcp-server.js"]
  MCP -->|"stdio:// 或 ws:// RPC"| App["codex app-server v2"]
  App -->|"thread/fork (attachToSource)"| Workers["持久化 Worker 线程 (3 个动态工具)"]
  MCP -->|"node:sqlite WAL"| DB[("state-v3.sqlite")]
  MCP -->|"零 Token 确定性扫描"| Mon["DeterministicMonitor"]
  MCP -->|"127.0.0.1 HTTP + SSE"| Web["双语 Web 看板 (EN / 中文)"]
  CLI["codex-swarm CLI"] -->|"离线查询 / 观测 / 导出"| DB
```

- **单进程 Stdio MCP（`dist/mcp-server.js`）**：由 Codex 在会话启动时拉起，并在 `stdin` 结束时自动回收——无后台守护进程、无 IPC 管道或本地密钥文件残留。
- **挂载式持久化 Worker 线程**：通过 `thread/fork(attachToSource: true)` 创建，不污染 Codex 普通会话列表，同时保留完整历史上下文。Worker 内置 3 个动态工具（`swarm`、`post_message`、`read_board`），轮次结束即自动停泊，收到 `@mention` 时自动唤醒。
- **能力继承与 `skills` 显式挂载**：Worker 默认继承宿主配置的 MCP 服务、插件、技能和网络能力（内部始终禁用 `swarm` / `swarm_direct` 以防递归套娃）。可通过 `worker_mcp_allowlist`、`CODEX_SWARM_WORKER_MCP_ALLOWLIST` 或成员级 `mcp_allowlist` 收敛可用范围，也可以通过 `skills: ["..."]` 在首轮挂载原生 `SkillUserInput`。
- **关系型 SQLite WAL 存储（`state-v3.sqlite`）**：直接基于 Node.js 22 内置 `node:sqlite`（`DatabaseSync` + WAL 模式）持久化消息、成员、频道与巡检告警，并建立接收者索引以支撑长会话快速查询。
- **自适应工作区隔离**：
  - `workspace: "inherit"` + `owned_paths`：添加成员时检测 glob 租约重叠（`OWNED_PATHS_CONFLICT`），收窄沙箱 `writableRoots`，并在每轮结束后审计 `fileChange` 与工作区 diff。
  - `workspace: "share"`：在 `~/.codex-swarm/worktrees/` 下创建独立 Git worktree，并自动为已被 Git 忽略的 `node_modules`、`.venv`、`venv` 创建目录联接（Windows Junction / POSIX Symlink）。
  - `workspace: "branch"`：使用 `git clone --no-hardlinks` 创建完全独立的 Git 仓库副本。
  - **Windows MXC**：本机受沙箱约束的成员默认请求原生进程隔离，避免用另一个 Windows 账号生成产物。`read-only` 和 `workspace-write` 仍按原分工执行。启动检查失败会返回 `windows_sandbox_preflight`，不自动降低隔离。开发服务与测试请放在同一条前台命令里，详见[兼容性和验证方法](docs/shared-host.zh-CN.md#windows-成员默认使用-mxc)。
  - **Windows 启动检查**：分配目录请用 `scratch/pilot/**`，不要写成 `scratch/pilot*`。派生或恢复可写线程时，宿主补建目录、检查权限并核对线程实际返回的工作区根目录。Swarm 保留已有成果，不改权限。
  - **Windows 交接检查**：`share`、`branch` 成员报完成前，宿主检查工作区的删除权限，包括 Git 忽略的构建产物。团队收尾前再查仍在册的独立工作区。若返回 `workspace_handoff`，本次 `done` 没有发出，团队仍可工作。等成员空闲或按[交接受阻时的处理步骤](docs/shared-host.zh-CN.md#交接受阻时怎么办)修复后重试。
  - **共享工作区归因**：只根据线程成功完成的文件变更点名报告越界。仅凭 Git 或 diff 无法判断作者的变更，改为团队核对提示。
- **批量原语与对抗式验收**：支持批量 `add{members}`、批量门禁 `merge{names, acceptance_cmd}`（冲突或验收失败时自动原子回滚至 `preBatchHead`）以及批量 `kill{names | all_workers}`。名为 `verifier`、`reviewer`、`auditor`、`scout`、`inspector`、`attacker` 的成员默认以 `sandbox: "read-only"` 启动，并自动注入对抗式验证协议。
- **零 Token 确定性巡检与原位热切模**：`DeterministicMonitor` 自动监测上下文压缩退化（`compaction_count > 2`）、`[quota]` 限流、未处理消息、未回复 `@mention` 以及等待环（`[stall]`），并支持通过 `thread/settings/update` 原位热切换模型（已停止线程自动回退 `thread/resume`）。

更多模块边界、表结构与状态流转细节请参阅 [docs/architecture.md](./docs/architecture.md)。

---

## 环境要求

- **Node.js**：`>=22.13.0`（使用内置 `node:sqlite` 与 `path.posix.matchesGlob`，唯一运行时依赖为 `zod`）
- **包管理器**：`pnpm`（推荐 `11.x`）
- **Git**：`git` 命令行工具（`bind` / `share` / `branch` 模式需要 `worktree` 支持）
- **OpenAI Codex**：`codex` CLI（`>=0.171.0`）或支持 `codex app-server` v2 与 `thread/fork.attachToSource` 的 Codex Desktop App

---

## 快速开始

### macOS / Linux（`bash` / `zsh`）

```bash
git clone https://github.com/Anthemy/codex-swarm.git
cd codex-swarm
pnpm install
pnpm run build
node dist/cli.js install
node dist/cli.js doctor
```

### Windows（`PowerShell`）

```powershell
git clone https://github.com/Anthemy/codex-swarm.git
cd codex-swarm
pnpm install
pnpm run build
node dist/cli.js install
node dist/cli.js doctor
```

如需将 `codex-swarm` 全局加入 `PATH`：

```bash
pnpm link --global
codex-swarm --version
codex-swarm doctor
```

### `codex-swarm install` 的操作说明

1. 自动备份现有的 `~/.codex/config.toml` 至 `~/.codex/config.toml.bak-codex-swarm-YYYYMMDD-HHmmss`。
2. 仅精确插入或更新 `[mcp_servers.swarm]`（指向 `dist/mcp-server.js`），完整保留原有注释、字段顺序、带中文或空格的 Windows 单引号路径以及其他 `[mcp_servers.*]` 配置。
3. 将 `skills/swarm/SKILL.md` 与 `skills/swarm/agents/openai.yaml` 同步至 `~/.codex/skills/swarm/`。

需要卸载时可执行 `codex-swarm uninstall`（附加 `--purge-data` 可同时清理 `~/.codex-swarm` 数据目录）。

---

## 在 Codex 中使用 `$swarm`

当任务可拆分为多个模块并行开发、需要隔离工作树或需要独立对抗审查时，在 Codex CLI 或 Codex Desktop 会话中显式调用 `$swarm`：

```text
$swarm 先落地共享类型与契约文件，再按 inherit + owned_paths 一次性批量启动 core、api 和 ui 成员（如存在重叠改动则使用 share worktree）；集成完成后启动只读 verifier 进行对抗式评审并汇总验证结果。
```

### 在当前聊天绑定任意本地项目

聊天在 `app/`，要去同级仓 `food/` 开发，直接说：

> $swarm 去 ../food 实现刚审完的规格，沿用审查记录，不动两个主树。

协调者用 `status` 确认团队，新团队才先用 `title`。下列调用任选一个。相对路径以原聊天目录为基准，也可以用跨盘绝对路径。

| 目标 | 传给 `swarm` 的参数 |
| --- | --- |
| 给一个路径，自动识别仓库、工作树或普通目录 | `{"action":"bind","workspace_path":"../food"}` |
| 只复用现有的独立 Git 工作树 | `{"action":"bind","worktree_path":"../../build/food"}` |
| 从指定主仓当前提交新建集成树 | `{"action":"bind","repo_path":"tools/sample"}` |
| 复用工作树并校验归属 | `{"action":"bind","repo_path":"tools/sample","worktree_path":".worktrees/sample"}` |

`workspace_path` 指向主树时，从已提交的 `HEAD` 创建集成树；指向独立工作树时，复用它的分支和现场。绑定整仓时可用 `inherit`、`share`、`branch` 和 `merge`。普通目录和 Git 子目录只用 `inherit`，不会扩大到整仓。主树里的子目录会映射到集成树的同名位置。

用 `status.binding.workspace_path` 确认实际工作位置。绑定不改变聊天终端的目录或权限。每个团队固定一个目标；接续已正常收尾的只读审查时，传入原团队的 `resume_swarm_id`。详见[工作树绑定与排错](docs/shared-host.zh-CN.md#在当前聊天绑定集成树)。

### MCP 工具概览

| 工具 | 可见角色 | 核心能力与参数 |
| :--- | :--- | :--- |
| `swarm` | 主控 & Worker | `status`、`models`、`add`（单人、`n`、`tasks` 或批量异构 `members` 含 `skills`）、`model`、`kill`（单人、批量 `names` 或 `all_workers`）、`title`、`bind`（仅主控）、`channel`、`merge`（单人或批量 `names`） |
| `post_message` | 主控 & Worker | 向 `main` 或 `#channel` 发帖，支持 `kind`（`contract`/`decision`/`discovery`/`question`/`review`/`blocker`/`done`）、`delivery`（默认 `queue`；`steer`/`interrupt` 仅限主控或上级）与结构化 `artifacts` |
| `read_board` | 主控 & Worker | 增量拉取（`since`）、精确无截断读取（`seqs`）、按频道/类型筛选、`16 KB` 分页预算与成员游标状态（`status: true`） |
| `swarm_wait` | 仅主控 | 基于 `since` 的事件驱动等待（`wait_until: "mention" \| "all_idle"`），每 30 秒推送进度心跳，遇到紧急阻塞或提问立即唤醒 |
| `swarm_manage` | 仅主控 | 跨会话查询和诊断、[核验并修复历史协调者状态](docs/shared-host.zh-CN.md#核验并修复历史协调者状态)、归档、恢复、设置保护期与自动归档策略、准备删除清单 |

### 成员思考模式与速度

用 `swarm(action="models")` 查看每个模型的 `supported_efforts` 和 `speeds`。新成员默认继承父会话，可在 `add` 或 `members[]` 里覆盖。若模型列出了对应选项，用 `{"action":"model","name":"core","effort":"ultra","speed":"fast"}` 即可调整正在工作的成员，从下一步请求起生效。倍数是标称速度，宿主回执见[档位与验证说明](docs/shared-host.zh-CN.md#成员思考模式与速度)。

### 归档与存储管理

可以直接问「哪些团队空闲超过 7 天却不能归档？列出会话、原因和处理建议」，或说「归档能安全归档的已结束团队」。当前库默认空闲 7 天自动归档，插件发现的旧库默认关闭。归档只改变团队状态，不释放磁盘空间、不归档主聊天。恢复后回到已结束状态。

在 **Swarm → 存储管理** 查看「需要处理」、按项目筛选、批量操作。要保留独立副本，可[只清理 Rust 编译产物或本地 Node 依赖](docs/shared-host.zh-CN.md#只清理构建缓存)。

存储页每 2 秒检查一次待确认清单，不重扫工作区。清单在原聊天的同一服务连接中有效 12 小时，被替换后须重新核对。删除须由用户在侧栏确认，删除整个独立目录还须单独确认丢弃成果。详见[自动归档与清理边界](docs/shared-host.zh-CN.md#团队归档与清理)。

Windows 独立工作区默认预防 Java 性能目录残留。选择「工作空间」时，清单会标明被占用、缺少权限或被 Git 锁定的工作区，保留受阻副本，其他副本仍可单独确认。详见[清理受阻时怎么办](docs/shared-host.zh-CN.md#清理受阻时怎么办)。

---

## 可观测性：Web 看板与终端 Watch

- **实时与离线 Web 看板（`codex-swarm board`）**：
  - 启动绑定 `127.0.0.1` 的 HTTP+SSE 本地看板，包含 **概览**（目标、工作线与完成统计）、**讨论板**（搜索、频道/类型过滤、产物与截图预览、`@user` 发言框支持 `queue`/`steer`/`interrupt`）、**成员**（实时流式输出与本轮 diff）、**关系图**（蜂巢图与提及图支持时间线回放）。
  - 顶栏内置 **EN / 中文** 一键语言切换按钮（也支持 URL 参数 `?lang=en` / `?lang=zh-CN`，偏好自动保存在 `localStorage`）。
  - 当 MCP 会话已退出时，`codex-swarm board` 会自动直接从 `state-v3.sqlite` 启动**离线只读 Web 看板**。
- **终端观测（`codex-swarm watch`）**：
  - 优先连接实时 SSE 事件流（支持断线重连与增量补齐），离线状态下自动无缝切换为直接轮询 SQLite WAL 日志。

---

## CLI 命令与环境变量

```text
codex-swarm install                      注册 [mcp_servers.swarm] 并同步 $swarm 技能
codex-swarm uninstall [--purge-data]     移除 [mcp_servers.swarm] 与 $swarm 技能
codex-swarm doctor                       检查 Node、node:sqlite、codex 二进制、config.toml 与技能文件
codex-swarm serve                        直接运行 stdio MCP 服务端
codex-swarm list [--all] [--json]        从本地 SQLite WAL 列出蜂群（支持离线）
codex-swarm board [swarmId] [--no-open]  打开实时 Web 看板或启动离线只读 Web 看板
codex-swarm watch [swarmId]              在终端实时监听 SSE 或直接追踪 SQLite WAL
codex-swarm export <swarmId>             从 SQLite 导出 board.jsonl 与 members.json
codex-swarm clean <swarmId> [--force]    清理挂载的 Worker 会话、工作区与 SQLite 记录
```

| 环境变量 | 说明 |
| :--- | :--- |
| `CODEX_SWARM_HOME` | 覆盖运行时状态目录（默认为 `~/.codex-swarm`）。 |
| `CODEX_SWARM_CODEX_BIN` | 显式指定原生 `codex` / `codex.exe` 可执行文件路径。 |
| `CODEX_SWARM_WINDOWS_SANDBOX` | 本机 Windows 成员默认用 `mxc`，选 `host` 沿用宿主策略。本地市场版需在打包时指定，随后重新安装插件。 |
| `CODEX_APP_SERVER_URL` | 可选 `ws://` 地址，用于复用外部 `codex app-server --listen ws://...` 服务。 |
| `CODEX_HOME` | 覆盖 Codex 配置目录（默认为 `~/.codex`）。 |
| `CODEX_SWARM_WORKER_MCP_ALLOWLIST` | 以逗号分隔的 Worker MCP 服务/插件白名单（设为空字符串可禁用继承的可选服务）。 |

---

## 安全与隐私边界

- **仅限本机回环访问**：Web 看板严格监听 `127.0.0.1`，所有接口校验每会话随机 Bearer Token（`?token=...` / `X-Swarm-Ui-Token`），写操作校验 `Origin`/`Host`，并强制开启严格 CSP（`script-src 'self'`）。
- **静态产物白名单读取**：`/api/swarms/:swarmId/frame` 先通过 `fs.realpathSync.native` 规范化路径，仅允许读取所属仓库、托管工作区或蜂群目录内的常见图片扩展名。
- **路径租约与未提交保护**：`owned_paths` 收窄沙箱写根目录并审计轮后变更；未传 `force: true` 时，`kill` 会将未提交/未合入的 worktree 变更归档至 `refs/swarm-archive/...` 并拦截删除（`DIRTY_WORKTREE_GUARD`）。
- **零遥测**：所有数据均保留在本地磁盘，不发送任何外联统计。安全漏洞反馈流程见 [SECURITY.md](./SECURITY.md)。

---

## 开发与验证套件

```bash
pnpm run typecheck      # 严格 TypeScript NodeNext 类型检查（覆盖 src/ 与 tests/）
pnpm run build          # 编译 dist/ 并拷贝 Web UI 静态资源
pnpm run test:unit      # Tier 1：单元、状态机、工作区、安装器、Web UI 与 CLI 测试
pnpm run test:contract  # Tier 2：单进程 stdio MCP、SSE、WAL watch 与路径边界契约测试
pnpm run test:ci        # CI 完整门禁：typecheck + build + test:unit + test:contract
pnpm run sync:protocol  # 校验本地 codex app-server 协议漂移（需本机已安装 Codex）
pnpm run test:e2e       # Tier 3：真实 codex app-server 集成测试（需本机已安装 Codex）
```

---

## 参与贡献与开源协议

- 欢迎提交 Issue 与 Pull Request，请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CHANGELOG.md](./CHANGELOG.md)。
- 本项目基于 [Apache License, Version 2.0](./LICENSE) 开源。
