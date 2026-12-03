# Roadmap — 已知要做的、以及每件事现在到哪一步

> English: [ROADMAP.md](ROADMAP.md)

> 这一页的用途：把「我们知道自己欠什么」写下来，并且写清**为什么现在不做**。
> 每一条都带「现在是什么状态」和「动手前要重新确认的事实」——避免下次动手时再从零调研。
>
> 状态：**第 1 项已完成**（opencode desktop，2026-11-28）；第 2、3 项 **未开始**。

---

## 1. opencode desktop —— 已支持，只剩一个属于 desktop 自己的限制

**现状**：desktop 能对着桥正常对话，`scripts/e2e-desktop.mjs` 证明了这一点（15 项，含工具卡片、
agent 选择器、plan 面板、终端面板、审批对话框）。怎么跑一个桥见 [DESKTOP.zh.md](DESKTOP.zh.md)。

这一节原来提出的问题都有答案了：

| 问题 | 答案 |
|---|---|
| desktop 会从 HTTP 拿到状态目录吗？ | 不需要。隔离是按**桥**分的，不是按客户端：一个桥驱动一个 agent，它自己的状态布局本来就按 agent 分 |
| 必须实现哪些路由？ | 它真正解析的那些 —— `/api/project`、`/api/config`、`/api/session`、`/api/model`、`/api/agent`、`/api/health`、`/api/info`。**其中四个答得比 schema 要求的少**，每一个都在不同的地方把 desktop 弄崩；见 `318a5e7` |
| “添加 server”那张卡片还会卡在健康探测上吗？ | 不会；两个端点都有应答 |

★ **唯一在这里修不了的事。** 一个自己维护项目列表的客户端（desktop 就是），只会显示它被告知过的
项目，而被告知的途径是它自己的选择器。桥没法替它加 —— 那是 desktop 的模型，对任何 server 都一样，
不是这个桥引入的。它是 desktop 正常用法里的一步，不是需要文档绕着写的限制。

★ **给下一个客户端的提醒。** TUI 忽略的字段，desktop 会不加防护地读。一个“TUI 能渲染”的路由照样
能把 desktop 弄崩，所以新路由的验收标准不是“界面显示出来了”—— 要拿真实的 `opencode serve` 对照
（DESKTOP.zh.md 的「桥为 desktop 回答了哪些」）。


## 2. 实现 ACP v2

**现在是什么状态**：只实现 **ACP v1（stable，schema v1.25.0）**。
`docs/ACP-MATRIX.md` 逐条登记了我们宣告/实现了哪些 v1 方法。

**v2 已经发布**：

- 文档：<https://agentclientprotocol.com/protocol/v2/overview.md>（页面加 `.md` 取纯文本）
- **有一页专门的迁移指南**：<https://agentclientprotocol.com/protocol/v2/migration.md>
- schema release 的命名与 v1 不同：`schema-v2.0.0` 这个 URL **是 404**，
  动手时先按 `meta.json` 或 `llms.txt` 找到 v2 schema 的**真实**发布位置。

★ **已知的变化**（从 v2 overview 读到的，动手前以 migration 页为准）：

- `initialize` 之后多了**认证流程**（`auth/login`），走 Agent 的 method 或"启动并重连"的终端方式；
- 会话建立是 `session/new` **或 `session/resume`**（v1 里 `resume` 是 capability 门控的，
  v2 把它摆到了主流程上）；
- 新增/独立成页的有 **Session Delete**、**Slash Commands**、**Errors**。

**动手前要先答的问题：**

1. **我们宣告的是 v1，v2 是否要求同时支持两者？** 规范里有没有协商（version negotiation）？
2. v2 是否**移除**了我们依赖的东西？（v1 的 14 个 `session/update` 变体在 v2 里对应什么）
3. **opencode v2 的面（`/api/*`）不需要动**——它只是界面适配层，与 ACP 版本无关。
   所以这次改动的边界很清楚：**只动 `src/acp/**` 和翻译层**，但翻译层是"最核心的一个文件"。
4. v1 的 `docs/ACP-MATRIX.md` 是**逐条实测**得来的；v2 要重做一遍同样的实测，不要照抄结论。

**风险**：翻译层是单点，改它等于动所有渲染路径。按 AGENTS.md 铁律 6，**先对规范、再动手**；
按铁律 8，**每个变化都要在真 TUI 里按屏幕验收**。

---

## 3. 实现常驻桥进程

**现在是什么状态**：**桥随 TUI 生、随 TUI 死**。默认模式下一个进程同时管桥和 TUI；
`serve` 可以让桥单独跑，但**它是前台的**，常驻要靠用户自己 `&`。

**已经查清 opencode 怎么做**（源码 `packages/client/src/service-contender.ts`）：

| 机制 | opencode 的做法 |
|---|---|
| 独立进程 | `spawn(..., { detached: true })` + `child.unref()`，与父进程彻底脱钩 |
| 找到它 | 一个**注册文件**（XDG state 目录）：`{ id, version, url, pid, password }` |
| **更新怎么办** | `Service.ensure()` 比较注册文件里的 `version` 与本进程的版本，**不一致就杀掉重启** |
| 安全停止 | `StopOptions.pty: "clear" \| "handoff"`——持久终端可以交接，不是硬杀 |

**为什么现在不做**（不是"没想到"，是**代价明确**）：

1. **更新语义更复杂**：opencode 只需比它自己的版本；我们要比**两个**——
   桥的版本 **和**它 spawn 的 agent 命令。agent 换了怎么办？
2. **一个常驻桥只驱动一个 agent**（架构决定：一条 ACP 连接对应一个 agent 程序）。
   换 agent 就得换桥 ⇒ 注册文件不能只有一份，或者要按 agent 分文件。
3. **配置与目录固定**：桥绑在一个目录 + 一个 agent 上，所有连它的客户端都得接受这一点。
4. **安全**：agent 能跑任意命令，常驻等于"一直在跑"，退出策略必须明确（空闲超时？手动 stop？）。
5. **停不下来就是灾难**：需要 `service start/stop/restart/status` 一整套子命令。

**一个顺带的相关事实**：
**桥退出时 agent 子进程一起退出**，所以任何"关掉 TUI 之后还要继续跑"的 agent 能力
（定时任务、后台 subagent、长任务）都不会继续。这不是 bug，是当前架构的边界。

**动手前要先答的问题：**

1. 注册文件里放什么？至少要有**桥版本**和**agent 命令的指纹**。
2. `ensure` 的规则：版本/agent 不一致时是**杀掉重启**还是**并存**？
3. TUI 怎么连上一个既有的桥？需要 `--attach <url>` 之类的入口（当前**没有**）。
4. 空闲多久退出？谁来回收崩溃留下的注册文件？

---

## 4. 支持 ACP 的 HTTP transport

**做什么**：现在 `oc-acp-client -- <命令>` **只能接能以命令启动、说 ACP stdio 的 agent** ——
桥把那条命令进程的 stdin/stdout 当作 ACP 通道。ACP 规范里还有第二种 transport（HTTP），我们没有实现，
所以**只提供 HTTP 的 ACP agent 接不了**。

**为什么不做（现在）**：

1. **几乎所有 ACP agent 都提供 stdio**：ACP 的主要客户端是 Zed，它走 stdio，所以 agent 侧的 stdio
   支持是常态；我们列出的 13 个全是 stdio。
2. **一个 session 只有一种 transport**：接 HTTP 不是"多一条管道"，而是另一套连接生命周期（谁监听、
   谁重连、断开算不算结束）—— 和 stdio 那条"进程在，通道就在；进程死，立刻知道"的模型完全不同，
   要重新想清楚整条错误处理链。
3. **没有真实的 HTTP-only agent 可以用来验证**。按本仓的规矩，没验证过的能力不写进宣称
   （`AGENTS.md` 非协商条款 1）。

**动手前要先答的问题**：

1. 谁起这个 HTTP 端点？用户自己起（我们只连），还是我们也负责起？
2. `-s`/`-c` 用的 session map 是"我们记得的 id → agent 的 id"，HTTP 那边有没有同样的概念？
3. 断线重连算不算新会话？ACP 的 HTTP transport 有没有 resume 语义？
4. 一个 agent 同时提供两种 transport 时，怎么选、要不要让用户选？

**参考**：<https://agentclientprotocol.com/protocol/v1/overview>（transport 一节）。

## 记录之外

这三件事**互不依赖**，可以按需要单独做。若以后有了更多待办，加在这一页而不是散落在各文档里
——`KNOWN-ISSUES.zh.md` 记的是**已经发生、还没修好**的问题，这一页记的是**还没开始**的功能。
