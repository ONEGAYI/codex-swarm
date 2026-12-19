# Codex Swarm：共享服务与会话隔离

在同一仓库开两条聊天，各自用 `$swarm` 分派任务。两条聊天可以使用相同的成员名，也可以共用一个服务进程。它们不再因为目录相同而接管对方的看板。**文件隔离仍需另行安排**：两个团队要同时写同一仓库时，优先为写入成员选择 `share` 并核对各自工作树、基线和合并目标。

## 不替换现有版本的验证方式

在独立检出的仓库根执行，使用 Node.js 22.13+、pnpm、Git 和支持连接租约的 Codex。PowerShell：

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build:plugin
node scripts/check-shared-host.mjs (Get-Command codex).Source
node scripts/check-shared-host.mjs (Get-Command codex).Source --plugin
```

验证脚本使用临时 Codex 配置、临时仓库及独立 SQLite，直接调用 App Server，不发送模型回合。第二条验证还会在临时配置里安装本地插件，增加另一仓库的聊天，检查宿主能否列出入口、读取 HTML，以及每个团队的实际目录。完整插件目录查询可能短暂启动额外进程；测试要求其自行退出，且所有聊天工具调用落在同一个服务进程。验证不改变日常 Codex 的插件注册。

## 桌面入口

本地市场名为 `swarm-local`，插件名为 `swarm`。构建产物位于 `dist/plugin`，清单记录构建机的 Codex 和数据目录，不应上传或分发。更换机器或配置后需在目标环境重建。插件数据位于 `CODEX_SWARM_HOME` 下的 `swarm-local` 子目录，不接管旧库；未设置时以 `~/.codex-swarm` 为父目录。

仅在选定的测试配置中使用 `codex plugin marketplace add <本仓库绝对路径>` 和 `codex plugin add swarm@swarm-local`。不要把插件与原来的同名 stdio MCP、同名 Skill 注册在同一配置中。上游的 `node dist/cli.js install` 会改写全局注册，不是这一步的入口。

打开 Codex 右侧栏新标签页的“打开 → …”，查找 Swarm（工具名 `swarm_dashboard`）。侧栏只读，显示当前聊天的成员和最近 30 条消息；可手动刷新，可见时每 5 秒更新。没有团队时不创建团队。完整历史、关系图与人工干预仍使用原有 Web 看板。面板不返回 Web 看板令牌，也不推进消息游标。

## 路由与边界

- 通过 `server/discover` 声明 2026-07-28 协议及 `codex/connection-lease`。租约限定当前连接的调用与取消范围；释放租约不等于结束团队。历史归属由宿主的 `_meta.threadId` 识别。
- 传统 `initialize` 仍支持独立连接。未提供线程 ID 时，独立连接仅沿用自己的桥接标识，不从目录猜测团队。缺少身份信息的旧团队不能按路径自动恢复。
- 插件启动目录可能是插件缓存。创建团队时用 `thread/read` 解析项目目录，不能确认时拒绝创建。只有已持久化且相同 Codex 配置可读取的线程才支持这种绑定。
- 隔离针对协调者调用、消息和侧栏视图，不是本机不同用户之间的安全边界。持有完整 Web 看板令牌的人仍具备原有 Web 管理权限。独立宿主实例、不同连接配置或旧协议不保证共用一个进程。
- 真实模型并发、内存节约比例及桌面菜单最终显示需要在独立桌面配置内验收。
