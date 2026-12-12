# 常驻桥：比 TERMINAL 活得更久的 daemon

> [English](DAEMON.md)

`oc-acp-client -- <agent>` 过去把桥跑在 TUI 自己的进程里。TUI 是唯一客户端时这没问题；一旦不是，
就错了：关掉终端，desktop 的连接和浏览器页面一起断。

现在桥是一个 **daemon**，TUI 连它。这一页讲清变了什么、进程之间是什么关系、什么时候该用哪个。

---

## 有哪些进程在跑

```
service                        一台机器一个，**所有 agent 的桥都在它里面**
 ├── 端口 A → qwen  的 BridgeServer ──▶ qwen --acp
 ├── 端口 B → claude 的 BridgeServer ──▶ claude-agent-acp
 └── helper (opencode serve)    只有有人要 web UI 时才启动
```

**一个进程，每 agent 一个端口。** 这和 opencode 原版是同一个形状：它的后台 server 就是一个进程、
一个端口；我们是同一个进程、按 agent 分端口。

`oc-acp-client service status` 会列出 service、它服务的 agent，并在它们下面列出共享的
web UI helper —— helper 是唯一一个**没有 agent 名字**的子进程（`web UI helper  http://…`），
而别的途径都看不到它：`ps` 里它就是一个普通的 `opencode serve`，和用户自己起的那个分不开，
`pair` 也只打印 agent 的桥。

### 为什么是现在这个形状

**先是一个进程跑一个桥**（`oc-acp-client -- <agent>` 在 TUI 进程内起桥）→ 关掉 TUI 就断，desktop
和浏览器一起死。

**然后是一 agent 一 daemon**：supervisor 管着一堆子进程。桥活得比 TUI 长了，但形态和 opencode 的
后台 server 不一致，而且多了一层要管的东西。

**现在是 service 持有所有桥。** 实测过再合并的，不是拍脑袋：一个进程里跑两个 `BridgeServer`（两个
端口、两个目录、两份 session map）时，各自的 `location` 正确、各自的会话互相看不见、回复不会串
—— `BridgeServer.state` 本来就是实例级的，代码里也没有一处读 `process.cwd()`。所以以前靠操作系统
拿到的那种隔离，对象本身就提供了。

★ **代价说清楚**：以前一个 agent 崩了只死它一个 daemon，现在会带着整个 service 走。为此 service
装了进程级的兜底：`unhandledRejection` 和 `uncaughtException` 只记录、**不退出**，日志里写明是哪
个 agent。它兜不住段错误和 OOM —— 那两个仍然由操作系统决定，这一点不打算粉饰。

### service 死了，桥跟着死

没有子进程可以遗留。桥在 service 进程里，service 没了它们也就没了 —— 同时 `service.json` 的 pid
检查让下一个客户端知道该重起了。以前那条"每 500ms `kill(ppid, 0)`、父进程没了就收尾"的盯父逻辑，
在这个形状下不再需要。

---

## 怎么用

| 命令 | 做什么 |
|---|---|
| `oc-acp-client -- <agent>` | 让 service 为该 agent 开一个端口（没有 service 就起一个），把 TUI 连上去。**TUI 退出后桥继续跑。** |
| `oc-acp-client --server <url>` | 把 TUI 连到已经在跑的桥（先探测；版本不同是警告）|
| `oc-acp-client --standalone -- <agent>` | 本进程里的**私有**桥：随 TUI 结束，绝不打扰 service |
| `oc-acp-client serve -- <agent>` | 在前台当那个桥（`serve` 是它的旧名字，仍然可用）|
| `oc-acp-client service start` / `stop` / `status` | service：启动、连同它拥有的一切停掉、或看哪些 agent 在被服务 |
| `oc-acp-client pair [-- <agent>]` | service 密码，以及每个在跑 agent 的 `?auth_token=` 链接 |
| `oc-acp-client daemon -- <agent>` | 内部命令：单跑一个桥（不带 service），调试时用 |
| `oc-acp-client supervisor` | 在前台跑 service（`supervisor` 是它的旧名字）|
| `oc-acp-client service status` | service、它的 agent、以及所有桥记录 |
| `oc-acp-client service stop` | 有 service 时，**`stop` 收掉整棵树** |

★ **`serve` 没变。** 它仍然在本进程里前台跑一个 server：每个 e2e 脚本、每个 systemd
单元、每个"把 desktop 指向这个 URL"的流程都依赖它。把它改成 daemon 会改变它们的语义，而对任何人都
没有好处。

### "同一个 agent" 是怎么判断的

daemon 按 agent 分，所以第二次启动同一个 agent 会接上已在跑的那个，而不是再起一个（每个约 150 MB，
实测）。

身份就是你敲的命令，但**先规范化**：裸名先在 `PATH` 上解析，结果再做一次 `realpath`，所以
`qwen --acp` 和 `/opt/homebrew/bin/qwen --acp` 是同一个 agent，软链和它的目标也一致。参数原样保留。

有些情况任何字符串规则都判不了 —— 一个 wrapper 脚本和它包住的程序。那就给它一个名字：

```bash
oc-acp-client --name qwen -- ./scripts/qwen-wrapper
```

---

## 升级

`oc-acp-client upgrade` **不碰任何正在跑的东西** —— 它跑完包管理器就结束了。磁盘上的文件变了，
进程没变。所有打开着的 TUI、desktop、浏览器都继续工作，跑的还是旧构建。

切换发生在**下一次有东西需要 service** 的时候。已经在跑的 service 还是旧版本，于是版本不一致时会
换掉整棵树再起一棵，并且说出来：

```
0.0.1-old -> 0.3.0; restarting
```

★ **只停 service 起的桥。** `serve` 或 `--standalone` 起的桥也登记在同一张表里（所以 `ps` 看得到），
但它的生死归启它的那个人，不归 service。opencode 划的是同一条线 —— 它的 `ensure` 只看
`service.json` 里那一条记录，所以 standalone server（某个 TUI 的私有子进程）对它完全不可见，升级
也永远不会替换它。记录里用 `supervised: true` 标出 service 可以停的那些；更早的记录、或者没有
这个标记的，一律不碰。

★ 合并之后这条更简单了：service 里的桥就是它自己的对象，版本不符时重启 service 就等于换掉了全部。

---

## web UI 的 helper

**`serve` 发页面**（`oc-acp-client serve`，和 opencode 的 `serve` 一样），在那之前什么都不变：
第一次 `GET /` 才会请 service 起一个 `opencode serve`，并从它那里转发页面。一个 helper 服务所有
daemon，因为它提供的东西 —— 一份编译产物 —— 与哪个 agent 在驱动会话毫无关系。

★ **以前是用户自己起那个 `opencode serve`**（`--web-proxy` + `--web-password`）。`--web-proxy` 已从
CLI 完全移除：`serve`/`--standalone` 自己启动 helper，service bridge 向 service 要。内部的
`BridgeServer.webProxy` 选项仍保留给单测注入 fake helper。`--web-password` 仍作为内部/高级参数接受，
但不在 help 里。

"这是 service 起的"这个标记是 `--cors oc-acp-client-helper://<supervisor-pid>`，它出现在
helper 的命令行上。`serve` 拒绝未知参数，所以造一个专用参数不是选项；而**环境变量在 Windows 上读
不回来**（实测：`ps eww` 在 macOS 和 Linux 可用，Windows 没有可行办法），命令行因此是唯一在三个
平台都成立的位置。

页面本身见 [WEB-UI.zh.md](WEB-UI.zh.md)。

---

## 还没有的

- ~~一台机器一个 supervisor、一个 agent 一个 daemon~~ —— **已做**：都合并成一个 `service` 进程，
  每 agent 一个端口。上面那条"崩溃会带走所有人"的顾虑是真的，用进程级兜底换的，代价写在进程那节。
- **Windows 上 service 在真实桌面会话里的存活**：合并之后不再需要那条 stdin 租约（没有子进程可
  遗留），但 service 自己仍要从 SSH 的 session 0 之外的地方启动才验证得了。
- **Windows：已解决，靠的是不需要 Windows 服务。**

  第一次失败的原因值得记下：从 SSH 会话启动的 supervisor 会随会话的 job object 一起被拆掉，
  它启动的一切也是如此 —— `Start-Process`、`start /min cmd /c`、以及从该会话注册的计划任务，
  全都随之消失。

  ★ 修法其实早就在 opencode 里，读它的源码胜过靠猜：它的后台 server 用 `stdin: "pipe"` 启动，
  并把**那条管道上的 EOF 当作所有权租约的结束**。**父进程无论怎么死** —— 正常退出、SIGKILL、
  终端关闭、job object 被拆 —— OS 都会关掉写端，于是子进程读到 EOF 并自行关闭。不需要服务、
  不需要管理员权限、不需要轮询、不需要平台分支。

  两个平台都实测过：macOS 上 `kill -9` supervisor，daemon 一秒内消失；Windows 上，一个
  `os._exit(9)` 的租约持有者会带走它的 daemon（`/api/health` 不再应答，pid 不存在了）。

  ★ **Windows 的测试没有覆盖到什么，直说。** 那些测试是通过 SSH 跑的，而 SSH 登录落在
  **session 0** —— 服务会话，没有 `explorer.exe`，没有交互式桌面（实测）。在那里启动的进程会随
  会话被回收，这也是管道出现之前每一种 detach 手段都失败的原因。真实用户是在自己桌面的终端里跑
  `oc-acp-client`，那是 session 1，而这个环境在这里没有被验证过。管道让失败方式在两种情况下都安全
  —— supervisor 无论因为什么没了，daemon 都跟着走 —— 但"daemon 能在桌面会话中存活"是
  **未验证**，不是已验证。