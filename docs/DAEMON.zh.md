# 常驻桥：比 TERMINAL 活得更久的 daemon

> [English](DAEMON.md)

`oc-acp-client -- <agent>` 过去把桥跑在 TUI 自己的进程里。TUI 是唯一客户端时这没问题；一旦不是，
就错了：关掉终端，desktop 的连接和浏览器页面一起断。

现在桥是一个 **daemon**，TUI 连它。这一页讲清变了什么、进程之间是什么关系、什么时候该用哪个。

---

## 有哪些进程在跑

```
supervisor                     一台机器一个
 ├── daemon  (qwen --acp)      一个 agent 一个，各自一个端口
 ├── daemon  (claude)          …
 └── helper  (opencode serve)  只有有人要 web UI 时才启动
```

`oc-acp-client ps` 会把 supervisor 和它驱动的 agent 显示在桥表格上方。

**supervisor 拥有这些子进程。** 它存在的全部理由就是这个：当"谁关掉一切"、"谁启动 web-UI
helper"、"daemon 死掉时 agent 怎么办"都没有所有者时，每条都退化成一次进程表扫描，而且三个平台答
案各不相同。

### daemon 不会比 supervisor 活得久

被 SIGKILL 的 supervisor 否则会把 daemon 留在那里跑 —— 而孤儿进程占着 workspace 锁，让下一次
`session/load` 报 "Internal error"，同时每一份日志看起来都健康。所以每个 daemon 都盯着自己的父进
程（每 500 ms `kill(ppid, 0)`），父没了就走正常信号路径收尾 —— 那条路会 dispose agent。

已验证：`kill -9` supervisor，daemon 一秒内消失；SIGTERM，三者一起走。

---

## 怎么用

| 命令 | 做什么 |
|---|---|
| `oc-acp-client -- <agent>` | 拿到该 agent 的 daemon（没有 supervisor 就起一个），把 TUI 连上去。**TUI 退出后 daemon 继续跑。** |
| `oc-acp-client --server <url>` | 把 TUI 连到已经在跑的桥（先探测；版本不同是警告）|
| `oc-acp-client --standalone -- <agent>` | 本进程里的**私有**桥：随 TUI 结束，绝不打扰 supervisor 的 |
| `oc-acp-client serve -- <agent>` | 在前台当那个桥（`--bridge-port` 是它的旧名字，仍然可用）|
| `oc-acp-client service start` / `stop` / `status` | supervisor：启动、连同它拥有的一切停掉、或看哪些 agent 在被服务 |
| `oc-acp-client pair [-- <agent>]` | supervisor 密码，以及每个在跑 agent 的 `?auth_token=` 链接 |
| `oc-acp-client daemon -- <agent>` | 内部命令：`service` 启动的就是它，调试时用 |
| `oc-acp-client supervisor` | 在前台跑 supervisor |
| `oc-acp-client ps` | supervisor、它的 agent、以及所有桥记录 |
| `oc-acp-client stop` / `stop <pid>` / `stop --all` | 有 supervisor 时，**`stop` 收掉整棵树** |

★ **`--bridge-port` 没变。** 它仍然在本进程里前台跑一个 server：每个 e2e 脚本、每个 systemd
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

切换发生在**下一次有东西需要 supervisor** 的时候。已经在跑的 supervisor 还是旧版本，而它起的每个
daemon 都继承那个版本，所以版本不一致时会停掉整棵树再起一棵，并且说出来：

```
0.0.1-old -> 0.3.0; restarting
```

★ 同一次启动里，**由 supervisor 启动、且记录的版本与本进程不同的 daemon 会先被停掉**。这不是洁癖：
后端只允许一个写入者，一个还在服务该 agent 的旧 daemon 会让新 daemon 的 `session/load` 得到
`Internal error` —— 实测过，一个跑了 19 小时的旧桥卡着新版要接续的那个会话。

★ **只停 daemon。** `serve` 或 `--standalone` 起的桥也登记在同一张表里（所以 `ps` 看得到），但它
的生死归启它的那个人，不归 supervisor。opencode 划的是同一条线 —— 它的 `ensure` 只看
`service.json` 里那一条记录，所以 standalone server（某个 TUI 的私有子进程）对它完全不可见，升级
也永远不会替换它。记录里用 `supervised: true` 标出 supervisor 可以停的那些；更早的记录、或者没有
这个标记的，一律不碰。

★ 这个"停"是普通的关闭流程，而且是**等待完成**的：SIGTERM、子进程收到。直接 kill 会把 daemon
—— 以及它们的 agent —— 留在那里。

---

## web UI 的 helper

`--web-password`（或 `OPENCODE_WEB_PASSWORD`）把页面打开，**在那之前什么都不变**：第一次
`GET /` 才会请 supervisor 起一个 `opencode serve`，并从它那里转发页面。一个 helper 服务所有
daemon，因为它提供的东西 —— 一份编译产物 —— 与哪个 agent 在驱动会话毫无关系。

"这是 supervisor 起的"这个标记是 `--cors oc-acp-client-helper://<supervisor-pid>`，它出现在
helper 的命令行上。`serve` 拒绝未知参数，所以造一个专用参数不是选项；而**环境变量在 Windows 上读
不回来**（实测：`ps eww` 在 macOS 和 Linux 可用，Windows 没有可行办法），命令行因此是唯一在三个
平台都成立的位置。

页面本身见 [WEB-UI.zh.md](WEB-UI.zh.md)。

---

## 还没有的

- **一台机器一个 supervisor、一个 agent 一个 daemon。** 把 daemon 合并成一个进程监听多个端口，对
  desktop 用户毫无区别（它本来就是按 agent 一个 URL 指过去），却会把"某个 agent 崩了"变成"所有人
  都崩了"。而且那需要一个多租户的 `BridgeServer`；今天的形状原封不动地复用了单租户那个。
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