# 命令设计与 opencode v2 对标（含升级路径）

> 状态：**已实现**（`feat/bridge-as-service-and-multi-client`，528 单测通过）。
> 本文覆盖四件事：命令面与 opencode 的对标、哪些命令要 `-- <agent>`、从 0.3.0 升到
> daemon 版的路径、以及未来改成全局统一 daemon 时的兼容性。
>
> ★ 下面每一条都是**对着代码写下来的结果**，不是计划。实现期间改过的判断，在正文里标了
> **（实测后修正）**，因为那些正是后来会被误当成"设计意图"的东西。

---

## 0. 一句话

**我们的命令尽量长得和 `opencode` 一样，唯一的系统性差异是：凡是需要一个具体 agent 的命令，都在
末尾多一个 `-- <acp agent>`，因为我们的每个 daemon 都以 agent 为身份。**

---

## 1. opencode v2 的命令面（实测，v2.4.1）

```
opencode                       找后台服务，没有就起一个，然后起 TUI 连它
opencode --server <url>        连已有的 server（不再起自己的）
opencode --standalone          起一个私有 server（TUI 的子进程），TUI 死了它也死
opencode -c / -s <id>          继续会话
opencode serve [--hostname] [--port] [--cors]   前台起 server（含 web UI）
opencode service <sub>         管理后台服务（start/stop/status/set）
opencode pair                  打印一次性的连接链接（带密码）
opencode api / models / session / debug / auth / mcp / plugin / run / mini / stats
```

**三个 server 形态，语义各不相同：**

| 形态 | 谁拥有它 | 生命周期 | 写 `service.json` 吗 |
|---|---|---|---|
| 后台服务（默认） | 机器 | 常驻，直到 `service stop` | 是 |
| `--standalone` | **当前 TUI 进程** | **TUI 死则死**（stdin 管道 EOF） | 否 |
| `serve` | 当前前台进程 | 按 Ctrl-C | 否 |

★ `--standalone` 的 server 是 TUI 的**子进程**，通过 stdin 管道租约绑定（`standalone.ts` 里
`stdin: "pipe"` + `waitForStdinClose`）。所以**起多少个 standalone 都不会干扰全局服务**：
`opencode`（无参数）和 `opencode pair` 永远只认 `service.json` 里那一个。

---

## 2. 我们的命令面（设计）

### 2.1 对照表

| opencode | 我们 | 状态 |
|---|---|---|
| `opencode` | `oc-acp-client -- <agent>` | 已有，行为改为 daemon |
| `opencode --server <url>` | `oc-acp-client --server <url>` | **新增** ✅ 已实现 |
| `opencode --standalone` | `oc-acp-client --standalone -- <agent>` | **新增** ✅ 已实现 |
| `opencode serve` | `oc-acp-client serve -- <agent>` | **改名的 `serve`** ✅ 已实现（别名保留并警告）|
| `opencode service start/stop/status` | `oc-acp-client service start/stop/status` | **新增** ✅ 已实现 |
| `opencode pair` | `oc-acp-client pair` | **新增** ✅ 已实现 |
| `opencode -c` / `-s <id>` | `oc-acp-client -c` / `-s <id>` | 已有，**不变** |
| `opencode models` | `oc-acp-client models -- <agent>` | 已有 |
| `opencode upgrade` | `oc-acp-client upgrade` | 已有 |
| — | `oc-acp-client service status` / `stop` / `session list` | 我们独有（多 agent 才需要） |
| — | `oc-acp-client daemon` / `supervisor` | 我们独有（内部命令） |

### 2.2 三种 server 形态（对齐后）

| 形态 | 命令 | 谁拥有 | 生命周期 |
|---|---|---|---|
| **后台 daemon**（默认） | `oc-acp-client -- <agent>` | supervisor | 常驻；supervisor 死则死（stdin 管道 EOF） |
| **私有桥** | `--standalone -- <agent>` | **当前 TUI 进程** | **TUI 死则死** |
| **前台桥** | `serve -- <agent>` | 当前进程 | Ctrl-C |

**和 opencode 一一对应。** 差别只有：每个形态都绑定一个 agent。

### 2.3 完整命令清单

```bash
# ── 起客户端 ─────────────────────────────────────────────
oc-acp-client -- <agent>                  # TUI（daemon 形态）
oc-acp-client --standalone -- <agent>     # TUI（私有桥形态）
oc-acp-client --server <url>              # TUI（连已有桥）
oc-acp-client -c                          # 继续最近会话
oc-acp-client -s <ses_id>                 # 继续指定会话

# ── 起/管 server ─────────────────────────────────────────
# ★ `serve` 用的是 opencode 的拼法：--port / --hostname / --cors。
#   opencode 顶层**没有** --port（`opencode --help` 实测），所以 `--port` 是 serve 子命令的参数，
#   不存在"抢 TUI 参数"的问题 —— 早期的判断只对顶层成立。`serve` / `serve --hostname` 保留为
#   旧名字。
oc-acp-client serve [--port N] [--hostname H] [--cors ORIGIN]… -- <agent>
oc-acp-client serve [serve --port N] [--bridge-host H] -- <agent>   # 旧名字，仍然可用
oc-acp-client service start|stop|status
oc-acp-client pair [-- <agent>]
oc-acp-client ps [-- <agent>]
oc-acp-client stop [<pid> | --all]
oc-acp-client session list

# ── 内部 ─────────────────────────────────────────────────
oc-acp-client daemon -- <agent>           # supervisor 用
oc-acp-client supervisor                  # 前台跑 supervisor
```

---

## 2.4 命名的规矩

**我们实现的每一项，拼写都和 opencode 一样**；opencode 有而我们不实现的，**不做**（不是换个名字，
是明确拒绝并说明为什么）。

| opencode | 我们 | 说明 |
|---|---|---|
| `serve --hostname/--port/--cors` | ✅ 同名同参数 | |
| `service start/stop/status` | ✅ 同名 | |
| `pair` | ✅ 同名 | |
| `session list` | ✅ 同名 | `session list`、`ls` 保留为别名 |
| `session delete/export/import` | ❌ **拒绝** | 它们管的是 opencode 自己的 store，不是这个桥的 |
| `serve --service/--stdio` | ❌ 不暴露 | 内部租约机制，用户不需要 |

★ 两个例外，都有理由：

- **`ps`**：opencode 没有这个概念，而多 agent 必须有地方看"现在在跑哪些桥"。
- **`--web-proxy` / `--web-password`**：opencode 的 server **自己提供**页面；我们借用
  `opencode serve` 的页面，所以必须告诉桥去哪儿拿。

---

## 3. 哪些命令要 `-- <agent>`

### 3.1 **必需**

| 命令 | 为什么 |
|---|---|
| `oc-acp-client -- <agent>` | 要建立一个新的 agent 上下文 |
| `--standalone -- <agent>` | 同上 |
| `serve -- <agent>` | 同上 |
| `daemon -- <agent>` | daemon 的身份就是 agent |
| `models -- <agent>` | 模型目录来自具体 agent |

**没有 agent 时报错，并给出正确的用法** —— 不猜。

### 3.2 **禁止**（加了报错）

| 命令 | 为什么 |
|---|---|
| `-s <id>` / `-c` | agent 由 session map 决定（**今天已经拒绝**，保持） |
| `--server <url>` | 桥已绑定 agent |
| `stop` | 按 pid / supervisor 操作 |
| `upgrade` | 升级包本身 |
| `supervisor` | 管理进程 |

★ `session list` **不在这里** —— 它能过滤，见 §3.5。原先把它列进来是错的。

**现有错误信息（保持）：**

```
do not pass an agent command with -s/-c: the session (or -c's newest session)
fixes the agent; use -- <agent> only to start a new session
```

### 3.3 **可选，且行为不同**

| 命令 | 不带 | 带 `-- <agent>` |
|---|---|---|
| **`ps`** | 列出全部 daemon | **只列那个 agent 的** |
| **`pair`** | 打印 supervisor 的链接 + 密码 | **打印那个 agent 的 daemon 链接** |

★ `service status` **不接受** `-- <agent>`：它回答的是"supervisor 在不在、在服务谁"，那是全局
事实，过滤它只会藏掉刚好想看的那个。"哪个 agent 在跑"由 `ps -- <agent>` 回答。

**过滤一律用 `-- <agent>`，不用裸名字参数** —— 和主命令一致，避免两套解析规则，也不会和
"目录"这个位置参数打架。

### 3.4 为什么不做"可以加也可以不加但无副作用"

**没有这种命令。** 一个命令要么需要 agent 来创建上下文，要么已经有上下文（session / URL /
pid），要么是按 agent 过滤的管理命令。**"加了没反应"是最糟的选项** —— 用户会以为它生效了。

---

## 3.5 过滤：统一 `-- <agent>`，精确匹配

### 决定

**`session list`、`ps`、`pair` 三个命令的 agent 过滤，写法统一为 `-- <agent>`，比较方式是精确相等。**

```bash
oc-acp-client session list -- kimi acp     # 只列 kimi 的会话
oc-acp-client ps -- kimi acp           # 只列 kimi 的 daemon
oc-acp-client pair -- kimi acp         # 打印 kimi 那个 daemon 的链接
```

### 旧写法被删除

`sessions --agent <q>` / `-A <q>` **原地删除**，并且**报错而不是忽略**：

```
--agent is gone: name the agent after `--`, exactly as you launch it
(e.g. `oc-acp-client session list -- kimi acp`).
For a partial match, pipe through grep: `oc-acp-client session list | grep kimi`
```

**为什么报错而不是静默忽略**：忽略会把"我的过滤失效了"变成"这命令列得太多了"，是那种查半天
才发现根因的故障。

### 为什么去掉模糊匹配

旧的 `matchesAgent` 是**精确优先，找不到再退化子串**：

```ts
if (label === query) return true;
return label.includes(query);     // ← 这一行被删掉
```

它当初是为 `dsh --profile acp` 这类长命令设计的 —— 用户只记得 profile 名。但实际代价是：

| 输入 | 会匹配到 |
|---|---|
| `acp` | `kimi acp`、`qwen --acp`、`dsh --profile acp` —— **一次全中** |
| `kimi` | `kimi acp`（好）但也会中 `kimi-old acp` 之类 |

**用户分不清自己要的是哪几行**，而 `grep` 做这件事更好：它**显示匹配了什么**，还能继续收窄，
且不用学第二套匹配规则。

### 保留的细节

- 过滤值**规范化空白**：`kimi   acp` 与 `kimi acp` 相等（手打可能带多余空格）
- **大小写敏感** —— 命令名本来就有大小写（`opencode` vs `OpenCode`），不猜
- 空过滤（不写 `-- <agent>`）等于不过滤

### `ps --kill` 与过滤的关系

```bash
oc-acp-client ps -- kimi acp --kill
```

**杀的是"被过滤出来的那些"**，并且打印一行确认：

```
--kill limited to: kimi acp (1 process(es))
```

这是唯一讲的通读法 —— 否则过滤就成了陷阱（"我筛了再杀，怎么全杀了"）。

### 各命令的 `-- <agent>` 语义汇总

| 命令 | 语义 |
|---|---|
| `session list` | 只列这个 agent 创建的会话（和 session map 里记录的完全相等） |
| `ps` | 只列这个 agent 的 daemon；配合 `--kill` 时只杀它们 |
| `pair` | 只打印这个 agent 的 daemon 链接（不带则打印 supervisor 级别的信息） |

## 4. 从当前 release（0.3.0）升级到 daemon 版

### 4.1 用户会看到什么变化

| 项 | 0.3.0 | daemon 版 |
|---|---|---|
| `oc-acp-client -- agent` | 桥在 TUI 进程里，**TUI 退出桥也没了** | **桥变 daemon，TUI 退出桥继续** |
| desktop / web 能否连 | 只能趁 TUI 开着，且要知道端口 | **随时可连** |
| `serve --port N` | 前台桥 | **改名 `serve`**（保留别名） |
| `--server` | **明确拒绝** | **接受** |
| `-s` / `-c` | 可用 | **不变** |

### 4.2 会话连续性（关键）

**session map 格式不变**，所以升级后：

```bash
oc-acp-client -s ses_dddf29759ffezUErTHchpk9fsw
```

**直接接续，不需要任何迁移。**

### 4.3 首次运行新版时会发生什么

```
$ oc-acp-client ~/PycharmProjects/charon -- kimi acp

  [upgrade] 1 bridge(s) from another version are still running; stopping them so this one can serve the same agents
  [upgrade]   47330  kimi acp  （0.3.0）
  bridge for kimi acp is running in the background at http://127.0.0.1:8765
  (it outlives this terminal; `oc-acp-client service status` lists it, `oc-acp-client service stop` stops it)
```

**为什么必须停旧 daemon**：同一个 agent 后端**只能有一个写入者**。旧 daemon 在跑时，新 daemon 去
`session/load` 会得到 `Internal error`（`AGENTS.md` 里记过的孤儿占锁问题）。

★ **范围只到 `supervised: true` 的那些** —— 也就是 supervisor 自己起的。`serve` 和 `--standalone`
起的桥也登记在同一张表里（`ps` 要看得到），但它们的生死归启它的那个人。opencode 划的是同一条线：
它的 `ensure` 只看 `service.json` 里那一条，standalone server 对它完全不可见。

★ 上面那段示例输出只会出现在**受管的 daemon** 上。如果你用 `serve` 起过一个旧版本的桥，升级后
**它不会被停** —— 那正是你让它独立的方式。

**没有逃生口**（原先设想的 `OC_ACP_CLIENT_KEEP_OLD` 已删除）：版本不同就必然接不上，留一个开关只会让
人以为"保留旧桥还能用"，实际是接了也白接。

### 4.4 ★ `-s` / `-c` 怎么把会话带到 daemon（已实现）

**这是升级路径上最容易漏掉的一环，也是实测发现的缺陷 —— 现在是修好的状态，记下来免得回退。**

`-s` / `-c` 的接续意图走的是 `BridgeServer({ resumeSession, resumeVisibleSessionId })` ——
**只有本进程创建桥时才生效**。新版里 `-s` / `-c` 不创建桥，它让 supervisor 起一个 daemon，而
`requestAgent` 的请求体里**没有 resume 字段**：

```ts
request: { command, args, directory, name }    // ← 没有 resumeSession
```

**实测结果**：`oc-acp-client -c` 在新版里**静默起了一个空 daemon**，历史会话根本没加载，
ready 行报的还是目录名而不是那个会话。

**实现**：把接续意图带进 `requestAgent`，supervisor 转发给 daemon：

```
oc-acp-client -s <ses_id>
  → 从 map 取出 agent 和它自己的 session id（`args.agentCommand` 已被回填）
  → requestAgent({ ..., resume: { agentSessionId, visibleSessionId } })
  → supervisor 起 daemon 时带 --resume-agent-session <agent's own id>
  → daemon 的 BridgeServer 收到 resumeSession
```

**（实测后修正）不能走 `--session`。** 第一版就是这么传的，结果 daemon **一启动就自己退出**：

```
--session` 的语义是"用户可见的 `ses_…`"，而 CLI 明确禁止它和 `-- <agent>` 同时出现，
   daemon 的 argv 永远带着 `-- <agent>`
→ daemon 抛 "do not pass an agent command with -s/-c"
→ supervisor 超时："the daemon for node never started answering on port …"
```

于是给 daemon 一个**内部专用**参数 `--resume-agent-session`：用户永远不用敲它，语义精确对应
`BridgeServer.resumeSession`。

**验证**：`oc-acp-client -s <ses_…>` 起的 daemon，argv 里是
`--resume-agent-session fake-session-1`，而 `GET /api/session` 列出的正是那个会话。

★ **和今天一样，不需要新的设计。** 现在的 `-s` 就是"起一个桥去 `session/load` 那个会话"，
而新版里它依然是"起一个 daemon 去 load" —— **只是那个 daemon 是独立进程，不在这条命令里而已**。

**一个已经跑着的 daemon 没有加载你要接的会话时**，`-s` 起一个新的桥去接它 —— 和今天的
`serve` 多开一个端口是同一件事。

**那如果另一个 TUI 正开着同一个会话呢？** 今天也接不上，而且原因写在代码里：

> dsh (one writer per session) refused the second load and the TUI opened an empty
> conversation wearing a title this bridge had marked as not-resumed.

**单写入者后端只允许一个加载者。** 新版不改变这一点，也不试图修复 —— 那是后端的能力边界。

### 4.5 ★ 新版新增写出哪些文件

旧版只写一个文件（session map）。新版多三类：

| 路径 | 内容 | 谁写 | 何时删 |
|---|---|---|---|
| `~/.opencode-acp-client/sessions.json` | session map（**旧版已有，格式不变**） | 桥 | 从不（除手动） |
| `~/.opencode-acp-client/supervisor.json` | `{pid, host, port, version, webPassword}` | supervisor | supervisor 正常退出时；`ps` 发现 pid 已死时 |
| `~/.opencode-acp-client/agents/<slug>.json` | 每个 daemon 的 `{agent, host, port, pid, directory}` | supervisor | daemon 退出时；`ps` 发现 pid 已死时 |
| `~/.opencode-acp-client/daemons/<pid>.json` | 桥的记录（`ps` 读的那张表，**旧版已有**） | 每个桥 | 桥正常退出时 |

**三个新文件的共同点**：都是**运行状态的镜像**，不是数据。删掉任何一个，下次运行会重建
（`supervisor.json` 和 `agents/*` 删了就是"没有 supervisor"，重新起一个）。

★ **`agents/<slug>.json` 在 planned shutdown 时会被保留**（实测后修正）。它同时是"我在哪"和
"上次用哪个端口"，而端口必须复用（见 §5.3）；pid 已经死了这一条足以让客户端不当它活着。
**daemon 崩溃或 `stop <pid>` 时才删** —— 那时没有"下一次运行"需要它。

★ **`supervisor.json` 现在是 `0600`**（实测：`-rw-------`）。它带 `webPassword`，虽然是 supervisor
自己生成的、不是用户的 `--web-password`，但读到它就能打开页面。**Windows 忽略 mode**，所以这道
保护只在 Unix 上成立。

---

## 5. daemon 版的后续升级

### 5.1 `oc-acp-client upgrade` 本身会重启 supervisor 吗

**不会 —— 原版 opencode 也不重启，所以我们不重启。**

opencode 的 `upgrade` handler 全部内容就是：检测安装方式 → 跑安装器 → 打印 `Done`
（`commands/handlers/upgrade.ts`）。**没有 `service.stop`、没有重启、没有信号。**

★ 对比：opencode 的 `service set` 每个分支**都**调用 `Service.stop()` —— 改配置才停服务，升级不停。

`oc-acp-client upgrade` 只做一件事：检测包管理器、跑 `npm i -g` / `pnpm add -g` / …. 它**不发送任何信号**，
也不看 supervisor。

**结果**：磁盘上的文件换了，**运行中的 supervisor 和 daemon 仍是旧代码**。已经打开的 TUI、desktop、
web UI **继续用旧代码跑，会话不受影响** —— 它们连的是一个活着的桥，桥的代码在内存里。

### 5.1.1 ★ `upgrade` 不碰任何正在跑的桥

**这条要和下一节的"停异版本"分清，因为很容易读串。**

| 动作 | 碰不碰运行中的桥 |
|---|---|
| `oc-acp-client upgrade` | **不碰**。它只跑包管理器；`src/upgrade.ts` 里没有 supervisor、没有 daemon、没有任何信号 |
| **supervisor 启动时**（`Supervisor.listen()`） | **会停**：扫描桥记录表，把 `version` 不等于自己的那些停掉 |

**为什么是后者**：单写入者后端只允许一个加载者。旧 daemon 还活着时，新 daemon 去 `session/load`
得到 `Internal error` —— 报的是新版的一个 bug，实际是两台桥在抢同一个后端（实测：一个跑了 19 小时的
0.3.0 桥卡着 `-s`）。所以"留一个"不是清理癖好，而是**不这么做会话就接不上**。

**范围只到受管的 daemon**（`DaemonRecord.supervised`）。`serve` 和 `--standalone` 起的东西也登记在
同一张表里（`ps` 要能看到它们），但它们归启它的人拥有 —— opencode 的 `ensure` 同样只看
`service.json` 那一条，standalone server 对它完全不可见。

**升级本身仍然是安静的**：`upgrade` 跑完，磁盘换了，进程没换，已打开的客户端继续工作 —— 直到下一次
有人起 supervisor。

### 5.2 那什么时候重启

**下一次有命令需要 supervisor 时。** 具体是：

| 命令 | 会触发检查吗 |
|---|---|
| `oc-acp-client -- <agent>`（新起 TUI） | **会** —— `Supervisor.listen()` 比对版本 |
| `oc-acp-client service start` | **会** —— 走同一个 `ensureSupervisor` |
| `oc-acp-client pair` | **不会**（实测后修正）—— 它只读 `supervisor.json`，不碰 supervisor |
| `oc-acp-client serve -- <agent>` | 不会（不起 supervisor） |
| `oc-acp-client service status` / `session list` / `stop` | 不会（只读） |
| 已经打开的 TUI / desktop / web UI | **不会** —— 它们不重新找 supervisor |

**所以：升级后第一个新开的客户端会触发重启，旧的已经打开的不会。**

### 5.3 重启时已经打开的客户端会怎样

**先纠正一个我之前的错误结论：会断，但会自己接回来 —— 前提是端口不变。**

opencode 的做法（实测源码）：

| 层 | 行为 |
|---|---|
| 服务 | 会停、会重启 |
| **TUI 的 SSE 连接** | **自己重试**，`reconnectDelay = 1000`，状态走 `connected → reconnecting → connected`（`client/src/solid/connection.ts`）|
| **TUI 的 `service.reconnect`** | 可选回调，**用来拿新 URL**。没有它就纯重试同一个 URL |

**所以 opencode 的"丝滑"不是服务不断开，而是：**

1. 端口不变（`service.json` 里记着，重连时 `version: undefined` —— 不校验版本）
2. TUI 的 SSE 自己重试

### 我们的情况

**我们的 TUI 就是 opencode 的 TUI，它会重试。** 差别在：

| | opencode | 我们 |
|---|---|---|
| `service.reconnect` 回调 | **有**（CLI 注入，用来找新端口） | **没有**（我们不启动它的 managed service）|
| 端口重启后 | 可变，靠回调找 | **必须不变** |

**所以我们的要求很明确：重启后必须复用同一个端口。**

**已实现**（`reusablePort`）：supervisor 起 daemon 时先读 `agents/<slug>.json` 里的端口，**空着才用**。
实测：重启前 63698，重启后 63698。

★ **两处都在扔这条记忆，而且各自看着都合理**（实测后修正）：
- `shutdown()` 删了 endpoint 文件 —— 但它同时是"上次用哪个端口"，而里面的 pid 已经足以让客户端
  知道 daemon 没了；
- child 的 `exit` 处理器也删 —— 现在**计划内关闭时保留**，崩溃或 `stop <pid>` 时照删。

★ 只在端口**空闲**时复用。被人占了就退回收一个空闲端口：在一个坏端口上 `listen` 失败，报错读起来
是"supervisor 起不来"而不是"端口没了"，而端口变了客户端本来就找不到我们。

★ **desktop 和 web UI 更需要这条** —— 它们连的是 URL，浏览器不会自己换端口。

### 端口复用不了的时候

| 情况 | 结果 |
|---|---|
| 端口被别的进程占了 | 只能换端口 → TUI 的 SSE 重试永远失败（它试的还是老 URL）→ 用户看到"断开" |
| 用户改了 `serve` | 同上 |

**这就是为什么端口必须持久化，而不能每次随机。**

### 5.4 必须用 `oc-acp-client` 命令才能触发吗

**是的。** 版本检查在 `Supervisor.listen()` 里，而它只被 `oc-acp-client` 自己的命令调用。

★ **（实测后修正）** 它原先写在 `ensureSupervisor`（客户端那条路径）里，于是手敲
`oc-acp-client supervisor` 会跳过它 —— 而升级清理也一并跳过。挪到 `listen()` 之后两条启动路径都过。
教训：**同一件事有两个入口时，逻辑要放在它们都必经的地方，而不是其中一个旁边。**

**没有任何后台线程在轮询版本** —— 这是有意为之：一个常驻进程不该每隔几秒去看磁盘上的文件变没变。

### 5.5 这个设计的问题

| 问题 | 影响 |
|---|---|
| 升级后旧客户端被无声断开 | 用户困惑 |
| 只有"下一个新客户端"才触发升级 | 如果用户不再开新客户端，旧代码一直跑 |
| 断开是"脏"的（请求失败）而非优雅 | 可能有半截的 turn |

★ **不做"升级结束主动重启"**：原版 opencode 不这么做，做了就比它多一个用户没要求的断开。
与 §0 的规矩一致 —— 和原生行为一致的事，不加开关、不加文档。

---

## 6. 未来：全局统一 daemon

### 6.1 那是什么

现在：**一个 agent 一个 daemon**（各占一个端口）。
未来可能：**一个 daemon 监听多个端口**，或者**按路径路由**。

### 6.2 对用户命令的影响

**几乎没有。** 因为：

| 命令 | 依赖什么 | 全局 daemon 后 |
|---|---|---|
| `oc-acp-client -- agent` | "找到能服务这个 agent 的 URL" | 同一件事 |
| `--server <url>` | URL 后面是什么 | **不关心** |
| `-s` / `-c` | session map | 不变 |
| `ps` | 列出 daemon | 变成列"一个 daemon 的多个 agent" |
| `stop` | 停 supervisor | 不变 |
| `pair` | 打印 URL + 密码 | 可能只打印一个 |

**唯一会变的是 `ps` 的展示**，不是命令本身。

### 6.3 现在就做的兼容性保证

| 保证 | 怎么做到 |
|---|---|
| **session map 与 daemon 形态无关** | 它按 `ses_` → `{agent, directory}` 存，和进程模型无关 |
| **`--server <url>` 只认 HTTP 接口** | 只要 `/api/*` 一致，URL 背后是一个还是多个 daemon 无所谓 |
| **`pair` 输出的是 URL + 密码** | 同上 |
| **升级是"版本不同就重启"** | 全局 daemon 就是"重启那一个" |
| **不把端口写进任何持久状态** | 端口从 supervisor 的记录和 endpoint 文件读，随时可变 |

### 6.4 会需要改的

| 项 | 影响 |
|---|---|
| `ps` 的输出格式 | 从"N 行 daemon"变成"1 行 + N 个 agent" |
| `stop <pid>` | 语义从"停一个 daemon"变成"停整个 daemon" |
| 损坏隔离 | **一个 agent 崩了会带走全部** —— 这是全局 daemon 的真正代价 |

★ **这也是为什么现在不做**：现在的形状一个 agent 崩了只影响它自己。

---

## 7. 实现记录

全部完成，按实际做的顺序（和当初建议的顺序几乎一致，只有 5 和 7 合并进了 6 的提交）：

| # | 内容 | 提交 | 验的是什么 |
|---|---|---|---|
| 0 | 统一 agent 过滤（`-- <agent>` 精确） | `ea5a341` | `acp` 不再一次命中所有 agent |
| 1 | **supervisor 启动时**停掉别的版本的 daemon（只停受管的） | `625f6ea` | 伪造 `0.3.0-old` 记录后，下次启动它消失 |
| 2 | `--server <url>` | `b7f2305` | 连上在跑的桥，版本不同只警告 |
| 3 | `serve`（`serve` 别名 + warning） | `11cce55` | 两种写法都起得来 |
| 4 | `--standalone` | `e5aa5c4` | supervisor 目录前后都是 0 个文件 |
| 5+6+7 | `service` / `pair` / `ps` 过滤 | `e5aa5c4` | `status` 列出 agent；`pair` 的 token 解出 `opencode:<password>` |
| — | **daemon 重启复用端口**（§5.3） | `c162076` | 63698 → 63698 |
| — | **`-s`/`-c` 传给 daemon**（§4.4） | `6227c6d` | daemon argv 里有 `--resume-agent-session` |

**最终 528 单测通过**（`npx vitest run`）。

### 实现期间被测试/实测推翻的判断

记下来，因为它们看起来都像是"本来就该这样"：

| 判断 | 真相 |
|---|---|
| `--port` 可以拿来当 serve 的端口 | ✗ 那是 opencode TUI 自己的参数，抢过来会改掉我们启动的客户端的语义 |
| `-s`/`-c` 不会走 supervisor（守卫要求 `args.agentCommand`） | ✗ 启动器早已从 session map **回填**了 `agentCommand`，所以守卫本来就成立；真正缺的是把会话 id 传下去 |
| 给 daemon 传 `--session` 最直接 | ✗ 它和 `-- <agent>` 互斥，daemon 启动即自杀 |
| 升级清理放 `ensureSupervisor` | ✗ 手敲 `oc-acp-client supervisor` 不走那里 |
| `service`/`pair` 只是加个命令名 | ✗ 它们还在"拒绝 opencode 子命令"的 `Set` 里，所有 `service <action>` 都答"needs an action" |
| 删除 endpoint 文件是天经地义的清理 | ✗ 它同时是端口记忆，删了绑定的客户端就断 |

---

## 8. 决定表

### 已确认并落地

| # | 决定 |
|---|---|
| 1 | `session list` 的 `--agent` **删除**，改用 `-- <agent>` 精确匹配；旧用法**报错**并提示用 `grep` |
| 2 | `session list` / `ps` / `pair` 的过滤写法**统一**为 `-- <agent>`，**精确匹配** |
| 3 | `--server` / `-s` / `-c` 带 agent 时**报错** |
| 4 | `ps -- <agent> --kill` 只杀被过滤出来的，并打印确认行 |
| 5 | **supervisor 启动时**停掉异版本的 **受管 daemon**（不是 `upgrade` 干的；`serve`/`--standalone` 不碰，和 opencode 一致），**不保留** `OC_ACP_CLIENT_KEEP_OLD` |
| 6 | `serve` 保留为 `serve` 的别名，**并打印一行提示** |
| 7 | `--standalone` **绑定 TUI 生命周期**，和 opencode 一致 |
| 8 | **daemon 重启后复用同一个端口**，从 `agents/<slug>.json` 读回 |

### 按"原版怎么做"结案的

| # | 问题 | 结论 | 依据 |
|---|---|---|---|
| 9 | `-s`/`-c` 要接的会话在别的 TUI 手里 | **不需要新设计**；单写入者后端本来就只允许一个加载者 | `src/server.ts` 的注释与实测 |
| 10 | `upgrade` 要不要重启 supervisor | **不重启** | opencode 的 upgrade handler 只跑安装器 |
| 11 | 重启时要不要推 `server.shutting_down` | **不推** | opencode 的 `server.*` 只有 `server.get` / `server.server` |

### 仍然开放

| # | 问题 | 状态 |
|---|---|---|
| 12 | **Windows 桌面会话（session 1）未验证** | 管道租约让失败方式在两种世界里都安全，但"daemon 能在 Windows 桌面会话里存活"是**未验证**。测试只跑过 SSH 的 session 0（`docs/DAEMON.md`） |
| 13 | **`--standalone` 的 `serve` 语义混用** | `serve` 是前台桥，`--standalone` 是本进程私有桥 —— 两者都是"这个进程拥有它"，但一个会起 TUI、一个不起。如果有人要"私有桥 + 控制台"，那是 `serve` |
| 14 | **全局统一 daemon**（§6） | 未做。做完后 `ps` 的展示会变，其余命令不变 |
