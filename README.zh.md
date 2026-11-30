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

## 安装

### 第一步：先装 opencode v2

本工具**不自带 TUI**，它驱动的是你自己装的 **opencode v2**（`>=2.0.0`，建议最新版）。
**已经装了就跳过这一步**（用 `opencode --version` 确认是 v2.x）；没装则任选一种：

```bash
curl -fsSL https://opencode.ai/v2/install | bash   # 官方安装脚本
npm install -g @opencode/cli                      # 或者用 npm（包名是 @opencode/cli）
```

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
oc-acp-client -- dsh --profile acp     # 用 dsh 的内置 ACP profile
oc-acp-client -- qwen --acp            # 用 qwen-code
oc-acp-client -- opencode acp          # 用我们的桥把 opencode acp 转成 opencode 自己的 http 协议 :)
```

`--` 后面那条命令就是 agent，说 ACP、走 stdio 的东西都能用。一条命令起 TUI + 适配层；
退出 TUI（或 Ctrl-C）会把 agent 一起停掉，不留残余进程。

除上面几个，还能驱动很多实现了 ACP 的 agent，例如
[gemini-cli](https://github.com/google-gemini/gemini-cli)（`gemini --acp`）、
[Pi](https://github.com/badlogic/pi-mono)（经 [pi-acp](https://github.com/svkozak/pi-acp) 适配）、
[GitHub Copilot](https://github.com/features/copilot)、
[Kimi CLI](https://github.com/MoonshotAI/kimi-cli)、
[Goose](https://block.github.io/goose/)、[Cursor](https://cursor.com/docs/cli/acp)、
[Kiro CLI](https://kiro.dev/docs/cli/acp/)、[Cline](https://cline.bot/)、
[OpenHands](https://docs.openhands.dev/openhands/usage/run-openhands/acp) 等。
**更多 ACP agent 见这个列表**：<https://agentclientprotocol.com/get-started/agents>。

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

### 使用 opencode web UI

同一套界面也是一个网页。桥从自己的 origin 发它，页面借自一个运行中的 `opencode serve` —— API 仍然是
桥的，所以页面是在和你的 agent 对话，而不是和 opencode 自己的会话。所以两个进程都要有：

```bash
opencode serve --hostname 127.0.0.1 --port 4096 &
oc-acp-client serve --port 8765 --web-proxy http://127.0.0.1:4096 \
  --web-password "$(openssl rand -hex 16)" . -- qwen --acp
```

打开 `http://127.0.0.1:8765/`，用起来和 desktop 一样。带 `--web-proxy` 时**必须给密码** —— 这个页面
能驱动 agent，而且它是一个会被收藏的 URL。只有其它机器发来的请求会被要求，本机的 TUI 和 desktop 走
loopback，不受影响。也可以用 `OPENCODE_WEB_PASSWORD`，免得留在 shell 历史里。

### 使用 opencode desktop

desktop 说的是和 TUI 同一套 HTTP 接口，所以它也可以连这个桥。起一个桥，然后把 desktop 指过来：

```bash
oc-acp-client serve --port 8765 . -- qwen --acp
```

它会打印一行带地址的输出 —— `http://127.0.0.1:8765` —— 那就是要在 desktop 里添加的 server。
之后就是 desktop 的正常用法：加项目、开会话。

**桥会一直跑着，直到你把它停掉。** 它没有任何办法知道 desktop 已经关了，所以用完要收尾：

```bash
oc-acp-client service status            # 当前有哪些：pid、agent、目录、URL
oc-acp-client service stop          # 停掉它（有多个时加 <pid> 或 --all）
```

`stop` 会把 agent 和桥一起关掉，不留残余进程。

**一个桥一个 agent**，和 TUI 一样 —— 两个 agent 就是两个端口上的两个桥，这也正是 desktop 里
它们显示成两个 server 的原因。

★ `serve --hostname 0.0.0.0` 会接受其它机器的连接，**而且没有鉴权**；除非你确定网络可信，否则保持
默认的 `127.0.0.1`。

### 桥在后台运行

`oc-acp-client -- <agent>` 会把 TUI 连到一个 **service** —— 一个后台进程，每个 agent 在它里面各占
一个端口 —— 所以关掉终端不会再断掉连着同一个 agent 的 desktop 或浏览器：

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
| `pair [-- <agent>]` | 打印 service 密码，以及每个在跑 agent 的 `?auth_token=` 链接 —— 打开链接浏览器就登录了 |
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
- [docs/SESSION-LIFECYCLE.zh.md](docs/SESSION-LIFECYCLE.zh.md) —— 会话、映射表、恢复链路
- [docs/DEVELOPMENT.zh.md](docs/DEVELOPMENT.zh.md) —— 开发笔记与坑
- [AGENTS.zh.md](AGENTS.zh.md) —— 开发本仓的入口

## 许可证

[Apache-2.0](LICENSE)。本项目把 opencode v2 二进制作为独立进程启动、走它公开的 HTTP 接口面，
**不链接任何第三方源码**，所以许可独立成立。
