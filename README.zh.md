# opencode-acp-client

> English: [README.md](README.md)

<img src="docs/images/home-screen.png" alt="opencode v2 的 TUI，正在驱动一个 ACP agent" width="640">

用 **opencode v2 的 TUI** 当界面，去驱动**任意 ACP agent**（一个终端
**[ACP](https://agentclientprotocol.com) 客户端**）。

```
opencode v2 TUI ──HTTP + SSE──▶ opencode-acp-client ──ACP stdio──▶ 任意 ACP agent
   （界面）
                                  （ACP 客户端）
                                                                   dsh --profile acp /
                                                                   opencode acp / qwen --acp /
                                                                   claude-acp / codex-acp /
                                                                   gemini --acp / agy acp /
                                                                   pi-acp …
```

**适合谁用**：喜欢、习惯了 opencode v2 的 TUI 的人 —— 熟悉它的按键、命令面板、会话 tab ——
希望继续用这套界面，同时驱动一个**不是 opencode 自己的** agent。

## 如果你本来就用 opencode v2

命令面和 opencode v2 **逐字一致**，只多**一条**规则：凡是"启动一个上下文"的命令，末尾加
`-- <acp agent>` —— 因为这里没有内建 agent。记住这一条，你原来会敲的命令就都还是那样。

| 你今天敲的 | 这里 |
|---|---|
| `opencode` | `oc-acp-client -- dsh --profile acp` |
| `opencode serve` | `oc-acp-client serve -- qwen --acp` |
| `opencode -c` / `opencode -s ses_…` | `oc-acp-client -c` / `oc-acp-client -s ses_…` —— **不加 `--`**：agent 从会话映射表里取 |
| `opencode service start\|status\|restart\|stop` | 完全一致 |
| `opencode pair` | 完全一致（每个 agent 一条链接，因为这里同时服务多个） |
| `opencode upgrade`、`session list`、`--server`、`--standalone`、`--auto`、`--prompt`、`--log-level` | 完全一致 |

那些操作 **opencode 自己**服务端/数据的命令（`models`、`api`、`mcp`、`plugin`、`debug`、`auth`、
`session delete|export|import` …）在这里要么不存在，要么**点名拒绝并说明原因** —— 转发过去只会让
opencode 回答它自己的服务器，那是另一个产品。逐行对照表在
[docs/UPSTREAM-DELTAS.zh.md](docs/UPSTREAM-DELTAS.zh.md)。

## 桥是一个常驻 daemon

`oc-acp-client -- <agent>` **不会**把桥塞进 TUI 的进程里。它会确保一个后台 **service** ——
一个进程、每个 agent 一个桥、各自端口 —— 然后把 TUI 接上去：

- **关掉终端不会结束对话。** agent 和它的会话继续跑；新开一个终端，`-s <id>` / `-c` 随时接回。
  这是"一个 ACP 客户端"和"一个恰好会说 ACP 的 TUI"的区别。
- `service start | status | restart | stop` 管理它。`restart` 会把每个 agent 放回客户端正在重试的端口；
  已连接的 TUI 会重连、经 ACP 回放会话并继续可用 —— 已实测，且已是一个门控模式（`service-restart`）。
- `pair` 打印 service 密码和每个 agent 的带 token 链接。
- **`--standalone` 是退出这套机制的开关**：launcher 进程内的私有桥，只服务一个 TUI，TUI 退出即消失。
  这就是 daemon 之前（0.3.1）的行为，为这个用途保留；它的会话仍写共享映射表，之后可被 service 恢复。

## 安装

### 第一步：先装 opencode v2

本工具**不自带 TUI**，它驱动的是你自己装的 **opencode v2**（`>=2.0.0`，建议最新版）。
**已经装了就跳过这一步**（用 `opencode --version` 确认是 v2.x）；没装的话去
**<https://opencode.ai/>** 按你那台机器的平台安装即可。

### 第二步：装本工具

需要 **Node ≥ 20**。

```bash
# 方式一：从 npm 装（推荐，装的是构建好的包）
npm install -g opencode-acp-client

# 方式二：直接从源码装（指定 Git 仓库即可；npm 会拉代码并在本地构建好）
npm install -g git+https://github.com/pi-is314/opencode-acp-client.git
```

装出两个命令名，指向同一入口：**`opencode-acp-client`**（主名）和 **`oc-acp-client`**（短 alias）。

TUI 不在 `PATH` 上时，用 `$OPENCODE_BIN` 指过去；启动时会检查版本并报出来，而不是猜。

## 使用

```bash
oc-acp-client -- dsh --profile acp
oc-acp-client -- opencode acp
oc-acp-client -- agy acp
oc-acp-client -- qwen --acp
```

上面的命令只是示例。**本客户端支持任何兼容 ACP 的 agent**；下面列出的只是测试脚本已经跑过的 agent，不是支持范围：

[codex-acp](https://github.com/agentclientprotocol/codex-acp)、
[claude-acp](https://github.com/agentclientprotocol/claude-agent-acp)、
[pi-acp](https://github.com/svkozak/pi-acp)、
[gemini --acp](https://geminicli.com/)、
[copilot --acp](https://docs.github.com/en/copilot/how-tos/copilot-cli)、
[qodercli --acp](https://qoder.com/cli)（国内版 [qoder.cn/cli](https://qoder.cn/cli)）、
[kimi acp](https://www.kimi.com/code)、
[hermes acp](https://hermes-agent.nousresearch.com/)、
[kiro-cli acp](https://kiro.dev/docs/cli/acp/)、
[kit acp](https://github.com/speakeasy-api/kit#install)。查看兼容 ACP 的 agent 目录：<https://agentclientprotocol.com/get-started/agents>。

**恢复会话**：

```bash
opencode-acp-client -c                  # 当前目录最近的一条
opencode-acp-client -s ses_xxxxx        # 指定会话
```

`-s` / `-c` **不接受** `--` 加 agent 命令 —— 用哪个 agent 由会话映射表决定，CLI 替你启动它。
会话 id 从哪来？退出 TUI 时打印的 `Continue` 行已被改写成可直接复制的一条命令：

<img src="docs/images/at-exit.png" alt="退出 TUI 时打印的 Continue 行" width="640">

也可以：

```bash
python3 scripts/list-sessions.py            # 最新 20 条：id、多久之前、标题、目录
python3 scripts/list-sessions.py my-project # 按标题/目录/id 子串过滤
```

**一个 client 只服务一个 agent。** 这是设计而非缺失：模型/provider 属于 agent，把两个 agent 的
tab 混在一个 TUI 里，正是「新 tab 显示成另一个 agent 的模型」的来源。所以 TUI 的 tab 布局按
agent 隔离（`~/.opencode-acp-client/opencode/<agent-slug>/`），属于其它 agent 的会话会被拒绝
（`404`）。`--` 只用于**新建**会话。

★ `serve --hostname 0.0.0.0` 会接受其它机器的连接，**而且没有鉴权**；除非你确定网络可信，否则保持
默认的 `127.0.0.1`。

### 桥在后台运行

`oc-acp-client -- <agent>` 会把 TUI 连到一个 **service** —— 一个后台进程，每个 agent 在它里面各占
一个端口 —— 所以关掉终端不会结束对话；隔一小时再 `-s <id>` 仍然接得回来：

```bash
oc-acp-client -- qwen --acp          # TUI + 一个比它活得久的 service
oc-acp-client service status         # 在跑什么：service 本身、每个 agent、各自的 URL
oc-acp-client service stop           # 停掉 service 和它里面的所有 agent
```

形状和 opencode 一致：一个后台 server，`--standalone` 给一个私有的，`serve` 在前台跑 server。差别只
在 `agents` —— ACP 是一个 agent 程序一条连接，所以这个 service 按 agent 各答一个端口，而不是只有一个。

**`serve` 没变** —— 它仍然在前台跑一个 server，这是脚本和 systemd 单元期待的。想让桥与某个进程同
生共死时，用它或 `--standalone`。

同一个 agent 的第二次启动会复用已有的端口，而不是再起一个（每个约 150 MB）。agent 由你敲的命令识别，
但先做解析，所以 `qwen --acp` 和 `/opt/homebrew/bin/qwen --acp` 是同一个 agent；任何规则都判不了的
情况（一个 wrapper 和它包住的程序）用 `--name`。详见 [docs/DAEMON.zh.md](docs/DAEMON.zh.md)。

## Web UI 和 desktop

这个桥提供 opencode v2 的 **Web UI**，也接受 **opencode desktop** 作为客户端。日常使用时，可以把它理解成
opencode v2 的用法模型：界面、会话、项目、权限、模型和 agent 的语义都和原版一致。额外规则也和 TUI 一样
—— 这里没有内建 agent，所以启动桥时需要在命令末尾指定你的 ACP agent。

### Web UI

Web UI 就是 opencode v2 的浏览器界面。桥从真实的 `opencode serve` 借用页面 bundle，再在自己的 origin 上
提供页面；它由 **`serve`** 提供（也可以访问 service 管理的每个 agent bridge），不通过终端 TUI 提供：

```bash
# 启动 API + Web UI，并指定 ACP agent
oc-acp-client serve --port 8765 ~/project -- qwen --acp
# 在浏览器中打开 http://127.0.0.1:8765/
```

已经由 service 启动的 agent 也可以直接访问。`oc-acp-client service status` 会列出每个 agent 的 URL；
`oc-acp-client pair -- <agent>` 会打印该 agent bridge 的带 `?auth_token=` 的认证链接。不管是哪种方式，
页面发往 `/api/*` 的请求都由**我们的桥**处理，而不是由 helper 里的 opencode 进程处理。

Web UI 和 opencode v2 的 Web UI 是同一套界面，但有几个本产品特有的要点：

- **一个 bridge 只服务一个 agent。** ACP 是每个 agent 程序一条连接，所以一个 bridge 对应一个 agent；
  第二个 agent 需要另一个 bridge/端口（或者使用 `service status` 中它的 URL）。
- **认证由桥负责。** 同一台机器上保持默认的 `127.0.0.1` 即可；如果端口需要从其他机器访问，使用 SSH 隧道
  或反向代理；如果使用 `serve --hostname`，按需设置 `--web-password`（或 `OPENCODE_WEB_PASSWORD`）。
  `pair` 打印的 `?auth_token=` 链接就是同一密码的浏览器登录形式。
- **页面需要 opencode v2。** helper 必须是真实的 opencode v2 二进制；如果 `opencode` 是 v1，桥会直接
  在错误中说明版本，而不是给出一个空白页面。
- 桥**不实现** opencode 自己的服务/数据命令，如 `models`、`api`、`mcp`、`plugin`、`debug`、`auth`、
  `session delete|export|import`；这些命令如果会变成 opencode 自己服务器的语义，会被按名字拒绝并说明原因。

### Desktop

opencode desktop 和 TUI 使用同一套 HTTP/SSE 接口，所以用法模型也一样：启动一个 bridge，把 desktop 指向
它的 URL，然后照常使用 desktop 自己的项目、会话、模型、agent 和权限界面。

```bash
# 为 desktop 启动常驻 bridge（也可以直接用 service status 找到已有的 bridge）
oc-acp-client serve --port 8765 ~/project -- qwen --acp
```

如果要使用**隔离的 sandbox desktop**，用桥提供的 desktop 命令，而不是原版桌面：

```bash
oc-acp-client desktop [--root <dir>] [--no-open] -- <agent>
```

它会用隔离 profile 启动同一个 opencode desktop 二进制（默认 userData 和 XDG state/data/config/cache 位于
`~/.opencode-acp-client/desktop`），启动该 agent 的 bridge，并打印需要在 **Settings → Servers** 中添加
一次的 URL。直接双击原来的 OpenCode 应用仍然打开普通 desktop，不会受影响。sandbox 内 bridge 和 desktop
共享 config 目录，但 ACP 会话状态由 bridge 管理。

和 opencode v2 原版用法不同的地方：

- **bridge 是按 agent 分的，不是按 opencode server 分的。** `serve -- <agent>` 服务一个 ACP agent；
  第二个 agent 需要第二个 bridge/端口。`oc-acp-client desktop -- <agent>` 会自动启动 service 和对应的
  bridge。
- **sandbox 是显式启用的。** `oc-acp-client desktop` 才会使用隔离 profile；在 desktop 里添加服务器是 desktop
  自己的 UI，桥会打印准确的 URL，并启动它需要的 service。
- **认证遵循桥的密码规则**，不是 opencode 本地 service 的规则。回环地址不需要密码；非回环 desktop 需要在
  “添加服务器”对话框中填写密码、使用 SSH 隧道，或使用 `oc-acp-client pair` 输出的配对链接。
- **停止是显式的。** desktop 窗口关闭不会结束 bridge；使用 `oc-acp-client service status` / `service stop`
  （或停掉指定 PID/agent）来结束它和它的 agent。

完整契约见 [docs/WEB-UI.zh.md](docs/WEB-UI.zh.md)、
[docs/DESKTOP.zh.md](docs/DESKTOP.zh.md) 和 [docs/DESKTOP-ISOLATION.zh.md](docs/DESKTOP-ISOLATION.zh.md)。

## 常用参数

| 参数 | 含义 |
|---|---|
| `<directory>` | 工作目录（opencode 的拼写；`--directory` / `-C` 也透传给 TUI）|
| `-s <id>` / `--session <id>` | 恢复指定会话 |
| `-c` / `--continue` | 恢复当前目录最近的会话 |
| `serve` | 只提供 HTTP/SSE 面，不起 TUI |
| `serve` | 在前台当那个桥（无 TUI）。接受 opencode 的 `--port` / `--hostname` / `--cors`；`serve` / `serve --hostname` 仍是它的旧名字 |
| `serve --port <n>` | 固定端口且不启动 TUI —— `serve` 的旧名字，仍然接受 |
| `--server <url>` | 让 TUI 连一个已经在跑的桥 |
| `--standalone` | 在本进程里跑私有桥，而不是共享 service 的那个 |
| `OPENCODE_ACP_CLIENT_LOG=<path>` | 桥日志位置 |
| `$OPENCODE_BIN` | opencode v2 二进制路径 |

**能到 TUI 的参数就这么几个**（语义是 opencode v2 的，不是我们的）：

| 参数 | 怎么到 TUI |
|---|---|
| `--auto` | 原样转发（自动批准未被显式拒绝的权限）|
| `--prompt <text>` | 原样转发（起 TUI 前先填好这句）|
| `--print-logs` | 原样转发 |
| `--log-level <level>` | 原样转发 |
| `-c` / `--continue` | 原样转发 —— 由 TUI 自己去读它记的会话列表 |
| `-s <id>` / `--session <id>` | **桥先解析**：认你看到的 `ses_…`，再以 `--session` 交给 TUI |

`--server <url>` 和 `--standalone` 由本工具接管，**不转发**：

| 参数 | 做什么 |
|---|---|
| `--server <url>` | 让 TUI 连一个已经在跑的桥。连之前**先探测**（一次 `/api/health`，5 秒超时），所以拼错地址会说 `could not reach a bridge at …`，而不是让屏幕上全是失败请求。opencode 版本不同只**警告**、不拒绝 —— 和 opencode 一样。桥需要密码时从 `OPENCODE_PASSWORD` 取。 |
| `--standalone` | 在**本进程**里跑一个**私有**桥，而不是共享 service 的那个。TUI 退出它就结束，也绝不碰共享 service —— 所以一台机器上已经在服务的 agent 不受打扰。和 `--server` 同时给会被拒绝。 |

其余参数不转给 TUI：`auth`、`plugin`、`upgrade` 这类子命令是**原样直通给 opencode 可执行文件本身**（见下）。

`--help` 先打印 opencode v2 自己的帮助，再追加本工具的参数段。

**子命令**：`models` / `api` / `session` 走桥（答案属于你接的 agent），其余（`auth`、`plugin`、
`upgrade`、`debug`…）原样直通给 opencode。

本工具自己的子命令，全都围绕后台 service：

| 命令 | 做什么 |
|---|---|
| `serve` | 在前台当那个桥（就是原来的 `serve`）|
| `service start` / `stop` / `status` | 管理那个装着每个 agent 桥的 service。`status` 是唯一能看到「哪些 agent 在被服务、在哪个端口」的地方 |
| `pair [-- <agent>]` | 打印 service 密码，以及每个在跑 agent 的 `?auth_token=` 链接 |
| `ps [-- <agent>]` | 当前在跑的桥 |
| `stop [<pid> \| --all]` | 停掉它们（有 service 时，`stop` 收掉它拥有的一切）|
| `session list [-- <agent>]` | 本工具记得的会话（`session list`、`ls` 是别名）|
| `upgrade` | 升级本包 |

按 agent 过滤的写法是 `-- <agent>`，**精确匹配**，用在 `ps`、`session list`、`pair` 上。
它以前接受片段匹配（`--agent kimi` 能找到 `kimi acp`），代价是 `acp` 会一次命中所有 agent；
`--agent` 现在被拒绝并说明原因，片段匹配交给 `grep`，它做得更好。

## 已实测的平台与版本

**完整门控**（typecheck、单测、52 探针的 OpenAPI 校验、tmux 里的全部真 TUI 模式）在
**macOS** 与 **Debian 12** 上各跑过：两边都是 **v2.0.0、v2.1.0、v2.2.0、v2.3.0**，
macOS 上另有 v2.2.7 等中间版本。Windows 上跑 typecheck 与单测，TUI 未实测（没有 tmux）。
16 个 release 逐个记录在 [docs/COMPAT-OPENCODE.zh.md](docs/COMPAT-OPENCODE.zh.md)。

## 文档

- [docs/DETAILS.zh.md](docs/DETAILS.zh.md) — 它写了哪些文件、恢复出来是什么样、设计准则、已知缺口
- [docs/ARCHITECTURE.zh.md](docs/ARCHITECTURE.zh.md) —— 进程模型与一个回合的时序
- [docs/PROTOCOL.zh.md](docs/PROTOCOL.zh.md) —— 我们实现的 opencode v2 接口面
- [docs/ACP-MATRIX.zh.md](docs/ACP-MATRIX.zh.md) —— ACP 方法矩阵、事件变体、故意偏离
- [docs/ACP-COMPAT.zh.md](docs/ACP-COMPAT.zh.md) —— 运行时能力降级规则
- [docs/COMPAT-OPENCODE.zh.md](docs/COMPAT-OPENCODE.zh.md) —— 版本策略与逐版本实测记录
- [docs/WEB-UI.zh.md](docs/WEB-UI.zh.md) —— 桥如何提供 opencode web UI
- [docs/DESKTOP.zh.md](docs/DESKTOP.zh.md) —— 用 opencode desktop 驱动桥
- [docs/DESKTOP-ISOLATION.zh.md](docs/DESKTOP-ISOLATION.zh.md) —— 隔离 desktop sandbox 的契约
- [docs/SESSION-LIFECYCLE.zh.md](docs/SESSION-LIFECYCLE.zh.md) —— 会话、映射表、恢复链路
- [docs/DEVELOPMENT.zh.md](docs/DEVELOPMENT.zh.md) —— 开发笔记与坑
- [AGENTS.zh.md](AGENTS.zh.md) —— 开发本仓的入口

## 许可证

[Apache-2.0](LICENSE)。本项目把 opencode v2 二进制作为独立进程启动、走它公开的 HTTP 接口面，
**不链接任何第三方源码**，所以许可独立成立。
