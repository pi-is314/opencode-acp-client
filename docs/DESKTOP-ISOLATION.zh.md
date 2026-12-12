# desktop 隔离：sandbox 共享什么、代理什么、隔离什么

> [English](DESKTOP-ISOLATION.md)

`oc-acp-client desktop` 会在一个**沙箱 profile**里启动已安装的 desktop。这一页是契约：有哪些进程、
它们和用户真实 desktop/TUI 共享什么、桥把哪些请求代理给本地 `opencode serve`、以及哪些不在沙箱里。

原版 app 保持不变：双击 **OpenCode** 打开的是用户自己的正常 desktop。沙箱只能通过命令进入。

```bash
oc-acp-client desktop [--root <dir>] [--no-open] -- <agent>
```

默认根：`~/.opencode-acp-client/desktop`。命令先为 agent 启动 service，然后用上游的
`OPENCODE_DESKTOP_TEST_ROOT` 启动同一个 desktop 二进制，并打印 agent 的 bridge URL
（在 sandbox 的 **Settings → Servers** 里添加一次）。

## 1. 进程与目录

```
sandbox desktop（同一个 OpenCode.app / opencode-desktop 二进制）
  userData                 <root>/desktop
  XDG_CONFIG_HOME          <root>/config
  XDG_DATA_HOME            <root>/data
  XDG_STATE_HOME           <root>/state
  XDG_CACHE_HOME           <root>/cache
  自带 local opencode service   channel "local"（49375），使用上面同一组根

oc-acp-client service（sandbox supervisor）
  OPENCODE_ACP_CLIENT_STATE  <root>/acp
  service.json / sessions.json / agents/ / log/ 都在 <root>/acp

web-UI helper（该 service 拉起的 `opencode serve`）
  config                    <root>/config          （与 sandbox desktop 相同）
  state/data/cache          <root>/acp/opencode/service/{state,data,cache}

ACP agent（service 启动）
  继承 service 的环境；不会被重定向进 <root>
```

helper 是**第二个** opencode server；它既不是 desktop 自带的 local service，也不是用户真实的
`opencode serve`。

service 在 listen 时**主动预热** helper（与 TUI/agent 并行启动），因为文件 read/list/find 代理到它。
代价是 service 生命周期内多一个本地 `opencode serve`（实测约 150MB）；owner 选择用这个换取单一参考
实现。helper 起不来时，桥回退到 native fs 路由；没有 helper 的模式（`serve`、`--standalone`）始终用
native。

## 2. 和原版 desktop 共享什么

只有**二进制/版本**和 OS 用户/机器。其余都不共享：

| 项目 | 原版 desktop | sandbox | 共享？ |
|---|---|---|---|
| app 二进制 / opencode 版本 | 已安装 app | 同一个二进制 | ✅ |
| userData、tabs、项目选择 | app 自己管理 | `<root>/desktop` | ❌ |
| XDG config（设置/插件/MCP 定义） | `~/.config/opencode` | `<root>/config` | ❌ |
| XDG data/state/cache（DB、日志、认证文件） | 真实 opencode 数据 | `<root>/…` | ❌ |
| local service 端口 / 单实例锁 | `latest`（49374） | `local`（49375），独立锁 | ❌ |
| `opencode://` 协议注册 | 已注册 | sandbox 内禁用 | ❌ |
| bridge / agent 进程 | 不参与 | `<root>/acp` | ❌ |

sandbox 是一个**全新的 opencode profile**：不继承用户的设置、插件、凭据、会话或 MCP 配置；反过来，
sandbox 里的修改也不影响 TUI 或原版 desktop。

## 3. sandbox 内部谁和谁共享

| 之间 | 共享 | 不共享 |
|---|---|---|
| sandbox desktop ⇄ helper | `<root>/config`（同一份 config、插件/MCP 定义） | state/data/cache（不同 SQLite） |
| sandbox desktop ⇄ bridge | 命令打印的 server URL；会话在 bridge 里 | profile、config、DB |
| bridge ⇄ helper | 代理目标；桥自己的 `/api/config`、`/api/mcp` 也读 `<root>/config` | service state 与 helper state |

`OPENCODE_ACP_CLIENT_HELPER_CONFIG` 让 helper 和 desktop 的 local service 对 config 达成一致；
桥的 `opencodeConfigBase()` 也用它，否则 sandbox 里的 `/api/mcp` 会读用户真实配置。同一个 env
也开启 config/plugin 代理：sandbox 的设置/插件面板读写 sandbox config，而不是桥的合成答案
（model 字段仍是 ACP catalog 的，不是 opencode 的）。

## 4. 桥代理给 helper 的请求

只代理"机器本地、且桥自己没实现"的路由：

| 路由 | 方法 | 说明 |
|---|---|---|
| `/api/vcs*` | GET/POST | helper 的参考 git 实现 |
| `/api/worktree`、`/api/worktree/refresh` | GET/POST/DELETE | helper 管理的 worktree |
| `/api/fs/read/*`、`/api/fs/list`、`/api/fs/find` | GET | 使用 opencode 的参考实现（相对 `path` 按 location 解析）；仅 helper，没有 native 回退；不可用时 503 并说明原因 |
| `/api/experimental/fs/write` | POST | 原始 body 逐字节转发 |
| `/api/experimental/fs/watch` | POST/DELETE | SSE 流式 |
| `/api/pty` | GET/POST | 列出/创建 |
| `/api/pty/{id}` | GET/PUT/DELETE | 终端生命周期 |
| `/api/pty/{id}/connect-token` | POST | 单次票据 |
| `/api/pty/{id}/connect` | **WebSocket upgrade** | 终端双向数据 |
| `/api/experimental/persistent-pty*` | 全部 | create/read/update/delete、snapshot、connect-token、connect、handoff、shutdown |
| `/api/config` | GET | sandbox config document；`info.model` 换成 ACP catalog 的（没有则不写） |
| `/api/config/shell` | GET | sandbox 的 shell 列表 |
| `/api/experimental/config` | PATCH | 写 sandbox config |
| `/api/plugin` | GET | sandbox 插件列表 |
| `/api/plugin/check`、`/api/plugin/gui`、`/api/plugin/update` | POST/GET/POST | sandbox 插件检查/UI/更新 |
| `/api/mcp`、`/api/mcp/resource` | GET | sandbox MCP 列表/资源 |
| `/api/experimental/mcp/{server}`（含 `/connect`、`/disconnect`、`/app/call`、`/app/resource`） | PUT/DELETE/POST | sandbox MCP 操作 |
| `/api/reference` | GET | sandbox reference 搜索 |
| `/api/websearch`、`/api/websearch/provider` | POST/GET | sandbox 搜索 provider |
| `GET /` 与静态资源 | GET | web 页面（不在 `/api/` 下） |

helper 只监听 loopback；桥的密码和 CORS allowlist 在代理前生效，桥自己的
`Authorization`/cookie 不转发；路径、query（含 `location[directory]`）和 body 原样保留。

## 5. 保持 native（或声明不支持）的请求

| 路由 | 为什么不代理 |
|---|---|
| `/api/shell*` | TUI 的 `!command` |
| `/api/session*`、消息、prompt、permission、form、model、agent | 会话/agent 面是我们的；代理会答成 opencode 自己的会话状态 |
| `/api/project*` | 由本桥的会话推导 |
| `/api/credential`、`/api/integration*` | 空/声明式拒绝；它们是 opencode provider 的认证，不驱动 ACP 模型 |

不在 sandbox 时（TUI/正常 service）没有 `OPENCODE_ACP_CLIENT_HELPER_CONFIG`，config/plugin/MCP/
reference/websearch 保持 native/空——TUI 启动不能依赖 helper。这些都是**仅 sandbox** 的代理规则。

## 6. 隔离了什么、没隔离什么

隔离：desktop profile/userData、四个 XDG 根、local service 端口与单实例锁、协议注册、sandbox
service state、helper 的 state/data/cache，以及 sandbox 自己那份 opencode config。

**没有**隔离：

- 通过 `/api/fs/*`、`/api/pty*` 访问的**文件系统和 shell**——它们按设计操作真实机器；
- **ACP agent 进程**——它继承 service 的环境（真实 `HOME`、真实 agent 配置）；sandbox 隔离的是
  opencode/desktop 状态，不是 agent；
- OS 账号、网络，以及共享的 opencode/desktop 二进制。

## 7. desktop 和 TUI 能共享同一个会话吗？

能，**前提是连到同一个 BridgeServer**。隔离不隔离桥。

```
TUI ──────┐
          ├── 同一个 BridgeServer（一个 agent、一份 session map、一个 SSE hub）── ACP agent
desktop ──┘
```

- 同一个 URL ⇒ 同一个 `ses_…`、同一份 transcript、同一套 SSE 事件和权限队列；各自的 tabs/设置独立。
- 默认 `desktop` 命令会启动**自己的** sandbox service/bridge，TUI 的 service 是另一个；两个桥不共享
  会话。选一个：
  - **A.** 把 TUI 的 bridge URL（`service status`）加到 sandbox desktop 的 server 列表；
  - **B.** TUI 用 `--server <url>` attach 到 sandbox bridge；
  - **C.** 只跑一个 `oc-acp-client serve -- <agent>`，两边都连它。
- **不要**用两个**不同桥**打开同一个 ACP 会话：agent 后端是 one-writer，第二次 `session/load` 会
  `Internal error`。
- 两个客户端可以安全地看同一个会话；同时只能有一个 prompt 在跑，第二个由桥/agent 排队或拒绝，
  与 profile 隔离无关。

## 8. 注意事项

- `OPENCODE_DESKTOP_TEST_ROOT` 是上游的**测试**开关；请固定你支持的 desktop 版本。
- sandbox 从空的 opencode profile 开始；server 添加一次后保存在 sandbox profile 里。
- desktop 的 server 条目要求 service 正在运行。命令会启动它；`service start` 只启动 service。
  停止用命令打印的 env：
  `OPENCODE_ACP_CLIENT_STATE=<root>/acp OPENCODE_ACP_CLIENT_HELPER_CONFIG=<root>/config oc-acp-client service stop`。
- 打包版 desktop 的 local service 用 `local`（49375），避开常见的 `latest`（49374）；不要再启动一个
  同 channel 的 desktop。
- agent 进程不在 sandbox 里；不要假设它的文件/凭据被隔离。
