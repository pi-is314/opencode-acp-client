# 命令设计与 opencode v2 对标（含升级路径）

> 状态：**设计稿，待确认后实现**。
> 本文覆盖四件事：命令面与 opencode 的对标、哪些命令要 `-- <agent>`、从当前 release 升到
> daemon 版路径、以及未来改成全局统一 daemon 时的兼容性。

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
| `opencode serve` | `oc-acp-client serve -- <agent>` | **改名的 `--bridge-port`** ✅ 已实现（别名保留并警告）|
| `opencode service start/stop/status` | `oc-acp-client service start/stop/status` | **新增** ✅ 已实现 |
| `opencode pair` | `oc-acp-client pair` | **新增** ✅ 已实现 |
| `opencode -c` / `-s <id>` | `oc-acp-client -c` / `-s <id>` | 已有，**不变** |
| `opencode models` | `oc-acp-client models -- <agent>` | 已有 |
| `opencode upgrade` | `oc-acp-client upgrade` | 已有 |
| — | `oc-acp-client ps` / `stop` / `sessions` | 我们独有（多 agent 才需要） |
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
oc-acp-client serve [--port N] [--host H] [--web] -- <agent>
oc-acp-client service start|stop|status [-- <agent>]
oc-acp-client pair [-- <agent>]
oc-acp-client ps [-- <agent>]
oc-acp-client stop [<pid> | --all]
oc-acp-client sessions

# ── 内部 ─────────────────────────────────────────────────
oc-acp-client daemon -- <agent>           # supervisor 用
oc-acp-client supervisor                  # 前台跑 supervisor
```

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
| `sessions` | 纯历史 |
| `upgrade` | 升级包本身 |
| `supervisor` | 管理进程 |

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
| **`service status`** | supervisor + 所有 agent | 只那个 agent |

**过滤一律用 `-- <agent>`，不用裸名字参数** —— 和主命令一致，避免两套解析规则，也不会和
"目录"这个位置参数打架。

### 3.4 为什么不做"可以加也可以不加但无副作用"

**没有这种命令。** 一个命令要么需要 agent 来创建上下文，要么已经有上下文（session / URL /
pid），要么是按 agent 过滤的管理命令。**"加了没反应"是最糟的选项** —— 用户会以为它生效了。

---

## 3.5 过滤：统一 `-- <agent>`，精确匹配

### 决定

**`sessions`、`ps`、`pair` 三个命令的 agent 过滤，写法统一为 `-- <agent>`，比较方式是精确相等。**

```bash
oc-acp-client sessions -- kimi acp     # 只列 kimi 的会话
oc-acp-client ps -- kimi acp           # 只列 kimi 的 daemon
oc-acp-client pair -- kimi acp         # 打印 kimi 那个 daemon 的链接
```

### 旧写法被删除

`sessions --agent <q>` / `-A <q>` **原地删除**，并且**报错而不是忽略**：

```
--agent is gone: name the agent after `--`, exactly as you launch it
(e.g. `oc-acp-client sessions -- kimi acp`).
For a partial match, pipe through grep: `oc-acp-client sessions | grep kimi`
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
| `sessions` | 只列这个 agent 创建的会话（和 session map 里记录的完全相等） |
| `ps` | 只列这个 agent 的 daemon；配合 `--kill` 时只杀它们 |
| `pair` | 只打印这个 agent 的 daemon 链接（不带则打印 supervisor 级别的信息） |

## 4. 从当前 release（0.3.0）升级到 daemon 版

### 4.1 用户会看到什么变化

| 项 | 0.3.0 | daemon 版 |
|---|---|---|
| `oc-acp-client -- agent` | 桥在 TUI 进程里，**TUI 退出桥也没了** | **桥变 daemon，TUI 退出桥继续** |
| desktop / web 能否连 | 只能趁 TUI 开着，且要知道端口 | **随时可连** |
| `--bridge-port N` | 前台桥 | **改名 `serve`**（保留别名） |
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

  检测到 1 个用旧版本运行的桥：
    47330  kimi acp  charon  （0.3.0，19 小时前）

  旧桥占着会话，新版无法接续。已停止。

  已启动 daemon（pid 51234，http://127.0.0.1:8765）
  提示：oc-acp-client ps 查看，oc-acp-client stop 停止
```

**为什么必须停旧桥**：同一个 agent 后端**只能有一个写入者**。旧桥在跑时，新桥去 `session/load`
会得到 `Internal error`（`AGENTS.md` 里记过的孤儿占锁问题）。

**没有逃生口**（原先设想的 `OC_ACP_CLIENT_KEEP_OLD` 已删除）：版本不同就必然接不上，留一个开关只会让
人以为"保留旧桥还能用"，实际是接了也白接。

### 4.4 ★ `-s` / `-c` 在新版里必须显式传下去（今天不成立，是设计的一部分）

**这是升级路径上最容易漏掉的一环，也是实测发现的缺陷。**

`-s` / `-c` 的接续意图走的是 `BridgeServer({ resumeSession, resumeVisibleSessionId })` ——
**只有本进程创建桥时才生效**。新版里 `-s` / `-c` 不创建桥，它让 supervisor 起一个 daemon，而
`requestAgent` 的请求体里**没有 resume 字段**：

```ts
request: { command, args, directory, name }    // ← 没有 resumeSession
```

**实测结果**：`oc-acp-client -c` 在新版里**静默起了一个空 daemon**，历史会话根本没加载，
ready 行报的还是目录名而不是那个会话。

**所以实现必须做**：把接续意图带进 `requestAgent`，supervisor 转发给 daemon：

```
oc-acp-client -s <ses_id>
  → 从 map 取出 agent 和它自己的 session id
  → requestAgent({ ..., resume: <agent's own id>, resumeVisible: <ses_id> })
  → supervisor 起 daemon 时带 --session <agent's own id>
  → daemon 的 BridgeServer 收到 resumeSession
```

★ **和今天一样，不需要新的设计。** 现在的 `-s` 就是"起一个桥去 `session/load` 那个会话"，
而新版里它依然是"起一个 daemon 去 load" —— **只是那个 daemon 是独立进程，不在这条命令里而已**。

**一个已经跑着的 daemon 没有加载你要接的会话时**，`-s` 起一个新的桥去接它 —— 和今天的
`--bridge-port` 多开一个端口是同一件事。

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

★ **风险点**：`supervisor.json` 里有 `webPassword`（明文）。这是**桥自己生成的**，不是用户的
`--web-password`；文件权限应当是 `0600`，并且它落在用户主目录下 —— **需要实现时确认权限**。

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

### 5.2 那什么时候重启

**下一次有命令需要 supervisor 时。** 具体是：

| 命令 | 会触发检查吗 |
|---|---|
| `oc-acp-client -- <agent>`（新起 TUI） | **会** —— `ensureSupervisor` 比对版本 |
| `oc-acp-client pair` | **会** |
| `oc-acp-client serve -- <agent>` | 不会（不起 supervisor） |
| `oc-acp-client ps` / `sessions` / `stop` | 不会（只读） |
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

★ 这条要写进实现：supervisor 重启时，从 `supervisor.json` / `agents/<slug>.json` 里**读回端口**
再用，而不是重新挑一个空闲端口。**只要端口不变，TUI 的 SSE 会在一秒内自己接回来。**

★ **desktop 和 web UI 更需要这条** —— 它们连的是 URL，浏览器不会自己换端口。

### 端口复用不了的时候

| 情况 | 结果 |
|---|---|
| 端口被别的进程占了 | 只能换端口 → TUI 的 SSE 重试永远失败（它试的还是老 URL）→ 用户看到"断开" |
| 用户改了 `--bridge-port` | 同上 |

**这就是为什么端口必须持久化，而不能每次随机。**

### 5.4 必须用 `oc-acp-client` 命令才能触发吗

**是的。** 版本检查写在 `ensureSupervisor` 里，而它只被 `oc-acp-client` 自己的命令调用。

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

## 7. 实现顺序（建议）

| # | 内容 | 风险 | 价值 |
|---|---|---|---|
| 1 | **升级时自动停旧桥** | 低 | 高（否则升级直接卡住） |
| 2 | **`--server <url>`** | 低 | 高（对齐 opencode） |
| 3 | **`serve` 改名（`--bridge-port` 保留别名）** | 低 | 中 |
| 4 | **`--standalone`** | 低 | 中（可复用的管道租约） |
| 5 | **`pair`** | 低 | 中（web UI 登录方便） |
| 6 | **`service start/stop/status`** | 中 | 中（对齐 opencode） |
| 7 | `ps` / `pair` 的 `-- <agent>` 过滤 | 低 | 低 |

---

## 8. 已确认与待确认

### 已确认

| # | 决定 |
|---|---|
| 1 | `sessions` 的 `--agent` **删除**，改用 `-- <agent>` 精确匹配；旧用法**报错**并提示用 `grep` |
| 2 | `sessions` / `ps` / `pair` 的过滤写法**统一**为 `-- <agent>`，**精确匹配** |
| 3 | `--server` / `-s` / `-c` 带 agent 时**报错** |
| 4 | `ps -- <agent> --kill` 只杀被过滤出来的，并打印确认行 |
| 5 | 升级时**自动停旧桥**，**不保留** `OC_ACP_CLIENT_KEEP_OLD` |

### 待确认

| # | 问题 | 建议 |
|---|---|---|
**已确认：**

| # | 决定 |
|---|---|
| 1 | `--bridge-port` 保留为 `serve` 的别名，**但打印一行 warning**（`--bridge-port is now \`serve\`; it kept working`），文档只写 `serve` |
| 2 | `--standalone` **绑定 TUI 生命周期**（TUI 死则桥死），和 opencode 一致 |
| 3 | 实现顺序按 §7 |

**新增的硬性要求（来自 §5.3 的实测）：**

| # | 要求 |
|---|---|
| 7 | **daemon 重启后必须复用同一个端口** —— 从 `supervisor.json` / `agents/<slug>.json` 读回。端口变了，TUI 的 SSE 重试会永远打向旧 URL，desktop 和浏览器更没法自己换 |
**4、5、6 已结案：**

| # | 结论 |
|---|---|
| 4 | **不需要新设计** —— `-s` 起一个新桥去 load，和今天一样；被别的 TUI 占用的会话本来就接不上（单写入者后端），新版不改变 |
| 5 | **`upgrade` 不重启 supervisor** —— 原版 opencode 的 upgrade handler 只跑安装器，我们照做 |
| 6 | **不推 `server.shutting_down`** —— opencode 的 `server.*` 只有 `server.get` / `server.server`，没有关闭通知；我们不发明原生没有的行为 |
