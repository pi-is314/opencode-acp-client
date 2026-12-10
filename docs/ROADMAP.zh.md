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

## 3. ~~实现常驻桥进程~~ —— v0.4.0-alpha.0 已交付

**现状**：常驻 service 已经存在。`oc-acp-client -- <agent>` 把 TUI 接到后台 `service`（一个进程、每个 agent
一个桥、各自端口、登记在 `service.json`）；`service start|stop|status|restart` 与 `pair` 管理它；版本变更会
重启整棵树，service 装了进程级守卫，agent 崩溃不会带走它。运维说明见 [DAEMON.zh.md](DAEMON.zh.md)。

当初难在哪（保留下来，因为它解释了设计）：注册是**按 agent** 的（一条 ACP 连接对应一个 agent 程序）、
创建会话时用的 agent 命令是会话身份的一部分、目录按会话固定 —— 见 DAEMON.zh.md 的"What runs"与
SESSION-LIFECYCLE.zh.md。

## 4. 下一个版本：完善 web/desktop 的面

**这一节的规则**：TUI 完全支持；web UI 与 desktop 在"它们有、TUI 没有的那些面"实现**并**在它们自己的页面上
验收通过之前，一律是**实验性**。

**2026-12-10 实测**（对已发布规范 `https://opencode.ai/docs/openapi.json`，OpenAPI 3.1.0；旧的
`/v2/openapi.json` 已 301 到它）：**171 条路径 / 211 个操作**。把每个操作都打到一个运行中的桥上、读它的
`unhandled route` 日志后，仍有 **88 条路径（117 个操作）落在"形状正确的空信封"**，79 条路径完全可答、3 条
部分可答。这是按路径数出来的，不等于"用户会感觉到什么" —— 后者看下面这张表。

| 组 | 路由 | 用户代价 |
|---|---|---|
| `vcs` | status、diff、branch、base、init | v0.4.0-alpha.0 **已完成**（真 git）；剩下的是面板 UI 侧的打磨 |
| `file` | `fs/read/*` | v0.4.0-alpha.0 **已完成** |
| `session` 读 | `context`、`permission/{id}` | 2026-12-10 **已完成**（活动上下文、按 id 取一条待批权限） |
| `skill` | `/api/skill`、`experimental/skill/{id}/file/*` | 2026-12-10 **已完成** |
| `provider` | `{providerID}` | 2026-12-10 **已完成**（设置/提供商详情页） |
| `permission/saved` | list、update、delete | 2026-12-10 **已完成** —— 空列表；写操作回规范声明的 `PermissionSavedNotFoundError`（本桥不存规则） |
| `credential` | list、remove | 2026-12-10 **已完成** —— 本桥不存凭据（agent 自己管认证）；remove 回规范声明的 `InvalidRequestError` |
| `websearch` | provider 列表 | 2026-12-10 **已完成**（空）；`POST /api/websearch` 未实现 |
| `plugin` | check、update、gui | 插件管理器不可用 |
| `project` | `{projectID}` update | 项目重命名（本桥没有项目存储） |
| `integration` | `{id}` 与 `connect/*` 流程 | 账号连接 |
| `config` | `/api/experimental/config` update | shell 设置存不下来 |
| `pty` / `persistent-pty` / `session/{id}/terminal*` | 全部 | desktop 的终端标签（需要 PTY + websocket，是剩余最大的一块） |
| `experimental/*` 实验面 | artifacts、automation、blob、client-mcp、generate、job、machine、media、push、secret、space、voice、flag、fs watch/write | 只有 lab/desktop/移动端功能用 |
| `pair`、`debug/*` | 全部 | 诊断 |

**建议顺序**：先设置页（多数只需如实回答：空、404 或声明状态），再 pty/terminal，最后 lab 面。每加一条路由
都要配规范探针、单测、web 页面断言 —— `fs/read`、`vcs` 与 2026-12-10 这一批都是这个规矩。

★ **desktop 路径是在密码规则打开的情况下验收的**：`scripts/e2e-desktop.mjs` 16/16（对话路径）、
`MODE=permission` 14/14 —— 脚本现在自己给桥设密码、把它填进"添加服务器"对话框、并给自己的探针签名，
也正是这样才暴露出 CORS 预检那个缺陷（另一个 origin 上的浏览器页面根本发不出带认证的请求）。

★ **仍然脆弱的是脚本的 UI 走位，不是桥**；两次没点中（首启 splash、加完服务器后离开设置页）都已实测并
加固。到不了项目列表的运行等于没验收对话路径 —— 见 [KNOWN-ISSUES.md](KNOWN-ISSUES.md)。

**不做**：重新实现 opencode 自己的产品功能（推送、共享空间、云会话）—— 那属于 agent/服务端，不属于本桥。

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
