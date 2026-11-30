# 我们和 opencode 原版命令不一致的地方

> [English](UPSTREAM-DELTAS.md)

命令面是刻意照着 opencode 长的：一样的词、一样的 flag、一样的含义。**这一页登记每一处刻意的
不一致**，连同原因和用户实际会看到什么。[COMMAND-DESIGN.md](../COMMAND-DESIGN.md) 记的是设计
和决策过程；这一页只记差异，让"这到底是 bug 还是决定"有唯一的地方可查。

★ **把一处差异当 bug 报之前先读这一页**，并且在**有意引入**一处差异时补一行。一行里如果既没有
实测也没有理由，那不是决定，是漂移。

---

## 所有差异的共同来源

下面几乎每一行都来自同一个事实：**ACP 是一个 agent 程序一条连接**，而 agent 是一个独立进程，
**会话存在它自己的存储里**。

opencode 的后台 server **本身就是那个 agent** —— 会话在一个 SQLite 库里
（`~/.local/share/opencode/opencode-local.db`，本机实测 15 MB），每个 server 进程读的都是这个
文件。所以它的 `--standalone` 意思是"一个不连后台服务的 server"，**不是**"一个独立的世界"。

在我们这里 agent 在外面。一个桥持有到**一个** agent 程序的 ACP 连接，**对话存在 agent 自己的
存储里**，桥只在 `sessions.json` 里留住 id 的配对。于是第二个桥就是第二个 agent 进程，而 agent
后端对同一个会话只允许一个写入者。

---

## 登记表

| # | opencode | 我们 | 为什么 | 用户会看到什么 |
|---|---|---|---|---|
| 1 | `--session/-s <id>` 遇到未知 id 会**新建**会话 | `-s <id>` 必须存在于 `sessions.json`，且不能同时给 `-- <agent>` | agent 由会话决定，而只有映射表知道是哪一个。一个编造的 id 没有 agent 可驱动，而"凭空造一个"正是以前那个"空白标签页顶着真实对话的名字"的来源。 | 对未知 id 用 `-s` 会失败：`not in the session map; start a new session with -- <agent>`，而不是悄悄开一个空对话。 |
| 2 | `--standalone -s <id>` 可用；`-s` 自己就能点名会话 | `--standalone -s <id>` 可用，**因为** agent 从映射表来；裸 `--standalone` 仍要求 `-- <agent>` | 私有桥必须知道驱动谁。`-s` 已经回答了这件事（映射表里的 `agent: {command, args}`），所以要求是"**agent 已知**"，不是"**agent 被敲出来**"。 | `--standalone -s` 与原版一致；裸 `--standalone` 会拒绝，而原版会开一个根本没有 agent 的 server。 |
| 3 | `--standalone` = 一个跳过后台服务的 server；**对话是共享的**（通过 db） | `--standalone` = **一个独立的 agent 进程**，带自己的内存状态 | 见"共同来源"。没有可加入的共享存储：对话是 agent 的。 | `--standalone` 启动会多一个 agent 进程（约 150 MB），并且**同一个会话不能同时开在两个桥里** —— 第二次 `session/load` 会被单写入者的后端回以 `Internal error`。 |
| 4 | `-s <id>` 单独就能开会话 | 有些命令要 `-- <agent>`；`-s`/`-c` **拒绝**它 | 一个客户端一个 agent：会话决定 agent，所以同时给命令要么冗余、要么就是以前那个歧义。 | `oc-acp-client -s ses_x -- qwen --acp` 是错误，不是偏好。 |
| 5 | 一个后台 server，一个端口 | 一个 **service** 进程，**每个 agent 一个端口**（`service.json` 的 `agents`） | 同一个来源：一个端口就是一条 ACP 连接。 | `service status` 会列出多个 URL，而原版只打印一个。 |
| 6 | `serve` 起的是那个拥有一切的 server；**不带任何参数也能起**（实测：`server listening on http://127.0.0.1:4096`）| `serve` 是**单 agent** 的前台桥（`serve ... -- <agent>`）；**不带 agent 时打印 help 并以 0 退出**，不是一个正在服务的进程 | 它和 service 里的桥是同一个对象，只是直接跑，而桥必须有 ACP 对端。原版不需要，因为 server 自己就是 agent。 | 脚本里写 `oc-acp-client serve &` 会「成功」（退出 0）但**什么都没起**，之后连不上；原版同样的行会留下一个正在监听的端口。 |
| 7 | 会话存储：`opencode-local.db` | `sessions.json`（只有 id 配对） | 对话属于 agent。文件只记客户端见过的 id、它背后 agent 自己的 id、目录、以及创建它的那条命令。 | 删掉 `sessions.json` 丢的是**标签页**，**不是对话** —— agent 那边还在，用新 id 能通过它自己的存储找回来。 |

---

## 已经消掉的差异

**`--web-proxy` / `--web-password`（v0.3.x → 统一 service 之后）**

原版 opencode 的 `serve` **自己就是那个 web server**，页面在它的二进制里，所以它没有任何"页面从哪来"
的参数。我们曾经有——因为桥不是那个 server，页面要借。两个 flag 摆在 help 里，是唯一"多出来"的参数。

现在 `serve` 默认发页面：service 起一个 `opencode serve` 取字节（单跑 `serve` 时自己起一个），端口自己
挑，密码每次生成并记进 `service.json` 的 `password`。**两个 flag 从 help 里删掉了**，只作为内部参数
保留（service 用它给每个 bridge 传地址；`scripts/e2e-web.mjs` 用它注入一个 v1 helper，验证版本门控会
拒绝它）。

**结果：我们的 help 里现在没有任何原版不存在的参数。**

---

## 看着像差异、其实不是

- **`-- <agent>`**。原版没有这个 flag，因为它的 agent 是内建的。除此之外，每个词、每个含义都和
  原版一样。
- **`pair` 和 `service status` 会列出多个 agent**。原版的 `pair` 只打印一个链接，因为它只服务
  一个东西；我们有几个在服务就打印几个。命令一样，答案多了几部分。
- **`--print-logs` 需要 `--standalone`**。原版自己的 help 也是这么写的
  （"server logs require `--standalone`"）。

---

## 怎么加一行

一行要有三样东西，否则它不是决定：

1. **opencode 的行为**，且是**实测**的 —— 贴命令和输出，或者源码行；
2. **我们的行为**，以及这处差异为什么是**被迫**的（不是偏好）；
3. **用户会看到什么**，用"屏幕上是怎样"或"什么不能用了"来说。

如果差异不是被迫的 —— 如果只是偏好 —— 那该去 [COMMAND-DESIGN.md](../COMMAND-DESIGN.md) 里论证。
**这一页记的是"不可能对齐"的，不是"我们选择不对齐"的。**
