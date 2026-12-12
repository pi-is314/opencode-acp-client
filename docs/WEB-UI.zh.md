# 桥如何提供 web UI

opencode v2.2 起自带一个 **web UI** —— 和 TUI、desktop 同一套界面，只是以普通网页的形式发出来。值得支持，
因为它在人坐的那台机器上什么都不用装：打开一个 URL 就开始和 agent 对话。

桥没法自己提供它。页面是编译产物，打进这个包里就等于把界面钉死在某一个 opencode 版本上 —— 上游每改一次
界面，我们就要发一次版。**所以桥从一个真实的 `opencode serve` 借用 bundle，在自己的 origin 上把它和桥
已经实现的路由一起发出。** 这一页记录为什么是这个形状、代价是什么，以及那些冲突是怎么定的。

---

## 1. 真实 web UI 对它的 origin 有什么要求

对 `opencode serve`（v2.4.1，监听在一个 loopback 端口上）实测：

| 请求 | 应答 | 备注 |
|---|---|---|
| `GET /` | `200 text/html` | 整个应用外壳；**不需要认证** |
| `GET /_assets/*` | `200`，文件名带哈希 | 编译后的 bundle；**不需要认证** |
| `GET /site.webmanifest`、`/favicon.ico`、`/robots.txt` | `200` | 同一类公开资源 |
| `GET /api/*` | 带 `Authorization: Basic …` 时 `200`，**不带时 `401`** | `WWW-Authenticate: Basic realm="Secure Area"` |
| 任何未知路径 | `200 text/html` | SPA 回退 —— `/ws`、`/pty` 返回的是 HTML，不是路由 |

两个事实决定了设计：

★ **前端只认 `location.origin`。** bundle 用它解析服务器地址
（`currentServerUrl: () => location.origin + <前缀>`），CSP 是 `connect-src 'self'`。所以从 `A` 发出的
页面无法指向 `B` 上的 API —— 没有配置项，没有 CORS origin，什么都没有。**页面和 API 必须同一个 origin。**

★ **凭证走 URL 或 header，从不走 cookie。** 服务端接受 `Authorization: Basic <base64(user:pass)>`
**或者** `?auth_token=<同一个 base64>`（`packages/server/src/middleware/authorization.ts`）；
`opencode pair` 生成的链接就是 query 形式，bundle 读到之后会把参数从地址栏抹掉。整个交换里除了页面自己
的 `fetch`（天然同源）之外，没有任何东西绑定 origin。

合起来：**桥必须从自己的 origin 发这个页面，并且必须把它收到的凭证转发出去。** 这就是它做的事。

---

## 2. 形状：再一个代理，默认关闭

```
浏览器 ──GET /──────────▶ 桥 ──普通 GET──────────▶ opencode serve（loopback，私有）
       ──GET /api/*─────▶ 桥  （自己的应答 —— 页面的 API 是我们的）
       ──GET /_assets/*─▶ 桥 ──普通 GET──────────▶ opencode serve
```

- **`/api/*` 永不代理。** 页面是客户端；它的 API 是桥自己的 —— 和 TUI、desktop 用的是同一批路由。代理它们
  等于把 opencode 自己的会话端出去，而不是 agent 的，正好把这个产品的意义倒过来。
- **其余全部从 helper 取**，再从这个 origin 发出。桥自己不做超出 helper `cache-control` 的缓存：文件名是
  内容哈希，所以重新取一次的成本只是每次加载页面每个资源多一次往返，而升级之后也不会把两个版本的产物
  混在一个页面里。
- **`serve` 才发页面。** 带 TUI 的启动不发任何页面 —— 跑 TUI 的人不应该在自己的端口上多出一个他没要求的
  浏览器界面。`serve` 是 opencode 里"起 v2 API **和 web server**"的那条命令，所以它发。

---

## 3. helper 怎么起

```bash
oc-acp-client serve --port 8765 . -- qwen --acp
```

**就这样。** 没有地址、没有密码、没有第二个终端 —— `serve` 在第一次有人要页面时自己起一个
`opencode serve` 去取页面字节，并在自己的地址上转发。

★ **`--web-proxy` 已从 CLI 移除。** `serve`/`--standalone` 自己启动本地 helper；service bridge 向
service 要 helper。`BridgeServer` 的内部选项仍保留给注入 fake helper 的单测，但 argv 不再暴露它。

★ **它曾经需要用户自己起。** 原来的设计把 helper 交给用户（`--web-proxy <url>` + `--web-password`），
理由是：代起就得多管一个进程的生命周期、端口和密码，而且桥解析到的 `opencode` 二进制未必是用户想用的那个
bundle。**这两个顾虑是真的，但代价选错了**：它让用户去了解我们的管道，还把两个 opencode 根本没有的 flag
摆在了 help 里 —— 而 opencode 的 `serve` 自己就带着页面，从来不需要这类参数。统一 service 之后，那个
"多管一个进程"的位置本来就已经存在（service 持有 helper），所以现在：

- **谁起**：service 起一个，全机共用；没有 service 时（单跑 `serve`）自己起一个，随 `serve` 一起退出。
- **端口**：`freePort()` 自己挑，不外露。
- **密码**：每次生成，和 opencode 自己那个一起记进 `service.json` 的 `password`；本机 loopback 从不带它。
- **版本**：`readHelperVersion` 仍然把关，v1 的 helper 会被明确拒绝并说出装的是哪个版本 —— 那条顾虑
  没有被"代起"消掉，它被检查接住了。
- **状态目录**：service helper 使用 `<state>/opencode/service/{state,data,cache}`；
  `serve`/`--standalone` 的 helper 使用 `<state>/opencode/standalone-<pid>/{state,data,cache}`。
  两者不共享 `opencode.db`、认证或缓存；config 仍共享，除非设置了 sandbox config root。
- **`--web-proxy` 已从 CLI 移除**：`serve`/`--standalone` 自己启动 helper，service bridge 向 service 要。
  内部的 `BridgeServer.webProxy` 选项只留给单测注入 fake helper；`--web-password` 仍作为内部参数接受，
  但两者都不在 help 里。

★ **helper 需要一个只用于它自己 API 的密码。** 它只监听 loopback，但 `/api/*` 按上游规则要求
Basic auth。service 为每个 helper 生成一个密码，通过 `OPENCODE_PASSWORD` 传入，并记录在 `0600` 的
`<state>/helper-secret`；桥只在代理本地白名单（文件写/watch、PTY、config/plugin、MCP、reference、
websearch）时读取它。页面静态字节仍然公开，浏览器从不直连 helper。对外的是桥自己的端口，认证也在桥上。

## 3.5 从别的机器访问

三条路，按本项目的推荐顺序：

1. **SSH 转发**（不暴露端口、不需要密码 —— 请求从 loopback 进来）：
   `ssh -N -L 4096:127.0.0.1:<agent 端口> <host>`，然后打开 `http://127.0.0.1:4096`。
   agent 端口是 `service status` 里列在该 agent 后面的那个，不是第一行的 service 端口。
2. **自己的反向代理**放在 agent 端口前面，再用 `pair --url https://<你的域名>` 让打印出来的链接
   指向你真正访问的地址。
3. **`serve --hostname`**（端口本身必须可达时）：必须配 `--web-password`，而且它守的是 `/api/*`，
   不只是页面（见 §4.2 —— 这个区别一度是个真实的漏洞）。

`service set hostname 0.0.0.0` 是第 3 条的持久形态：它移动由 service 托管的 bridge，密码来自
`service set password …`，于是"重启后仍然有效"和"局域网可达"可以同时成立。

**未实现**：opencode 的 `pair --remote` 隧道。

## 4. 那些冲突是怎么定的

### 4.1 两个 server，一个 origin

页面由桥发出；它的 API 调用落在桥上。helper 的 API 通过桥的 origin 根本不可达，所以"`/api/session` 是谁
答的"只有一个答案。从 helper 那里只取静态字节。

### 4.2 认证

页面假设自己可以认证：真实服务器上每个 `/api/*` 调用都带 Basic 凭证，页面拿到 `401` 就显示登录页。而桥
今天完全没有认证（见 `docs/DESKTOP.md` 的 `serve --hostname`）。**在这个基础上提供一个浏览器 UI，等于把
agent 的执行权交给任何能连上端口的东西** —— 比 desktop 的情况更糟，因为 desktop 至少不是一个人会收藏的 URL。

所以这个功能自带一个密码：

- **密码自动生成**（除非设了 `OPENCODE_WEB_PASSWORD`），记在 `service.json` 的 `password` 里，和
  opencode 自己的那个字段同一个位置、同一个用途。只对**非 loopback** 请求校验 —— 这是 `opencode serve`
  的同一条规则，本机的浏览器、TUI、desktop 都走 loopback，从不带它。
- 对 `/api/*`，除非请求带上了密码，桥回 `401` 加 `WWW-Authenticate: Basic realm="Secure Area"`。密码
  以 Basic 形式给，或 `?auth_token=<base64("opencode:<pass>")>` 的形式给 —— 正是页面和 pair 链接已经在用的
  两种。按 helper 的同一条规则实现，所以一个能对着 `opencode serve` 工作的 bundle 在这里不用改。
- **范围：只到 `/api/*`。** 静态资源保持公开，和真实服务器一样，这样页面能先把登录界面画出来。资源里没有
  任何秘密。

### 4.3 桥自己的客户端

TUI 和 desktop **不带凭证** —— 它们走 loopback，而且是那么验证的。要求它们出示密码会破坏每一个现有部署。

分界画在请求从哪里来，不画在它是哪个客户端：

| 请求来源 | 密码 |
|---|---|
| loopback（`127.0.0.1`、`::1`） | 不要求 |
| 其它任何地方 | 要求 |

★ 这和桥其它部分一直遵守的是同一条规则：`serve --hostname` 默认 `127.0.0.1` 就是因为没有认证；一旦它接受
其它机器，就要求了。同机的 TUI 不用任何配置继续工作，别的机器上的浏览器必须登录。

### 4.4 页面自己的路由 vs 我们的

对未知路径，helper 回 SPA 回退（`200 text/html`）。而桥对未知 `/api/*` 一直是回一个形状正确的空信封
（TUI 期待的 200/204），这条规则不变：**`/api/*` 的会话/agent 路由永远是我们的。** 只有机器本地白名单（文件写/watch、PTY、
config/plugin、MCP、reference、websearch）会代理到 helper，它们都不是会话状态。在 `/api/*` 之外，SPA 回退是对的，
直接透传；桥不认领那些路径。

### 4.5 流式

页面会开一条事件流。它必须是**我们** origin 上的 `/api/event` —— 桥自己的 SSE，已经实现，也正是 TUI 和
desktop 订阅的那一条。没什么要代理的。helper 自己的 SSE 路由永远到不了；helper 的 `/api/*` 需要 Basic auth，但那只用于
桥代理的本地白名单，SSE 不走它。

★ 依赖它之前已实测：bundle 的 `EventSource` 和 `fetch` 打的是同一个 origin（`location.origin`），没有
第二条隐藏连接需要重定向。

---

## 5. 失败时的行为

| 情况 | 结果 |
|---|---|
| 带 TUI 的启动（没有 `serve`）| 没有页面；每条路径的行为和以前一模一样 |
| helper 的版本是 opencode v1 | **启动即拒绝**，并说出装的是哪个版本（v1 的页面说 v1 API）|
| helper 连不上 | `GET /` 回 `502` 加一行文字；`/api/*` 不受影响 —— 那个桥上的 TUI 和 desktop 继续工作 |
| helper 对某个资源回 404 | 那个资源就是 `404`；页面显示它自己的破损状态 |
| helper 是另一个 opencode 版本 | 页面能加载并与**我们的** API 对话；bundle 期望而我们不答的那些 `/api/*` 是普通的兼容性问题，不是这个功能的问题 |

★ 第三行是刻意的：**helper 不在不能把桥拖下水。** 用 TUI 的人从没要求过 web UI，而代理是唯一依赖另一个
进程的部分。

---

## 5.5 Windows 曾经“看不到项目行” —— 那是**错误屏**，不是空状态

**结论：桥从来没有问题，页面也没有平台差异。错的是 harness 递给浏览器的一个 URL。**

一段长期存在的结论说 Windows 上“`/` 渲染出空状态、`/project/<dir>` 里什么都没有”，因此判定这是
**一个无法在无头环境下完成的交互检查**。那个判定是错的，而错的原因是一行我们从来没有读过其文字的东西：

页面自己有一块错误屏。`错误详情` 是个 `<label>`，堆栈是它下面 `<textarea>` 的 **`.value`** —— 用
`.innerText` 读是**空的**，这正是“细节不在那儿”的全部原因。读对了就是：

```
Error: Unrecognised route!
    at ml (.../_assets/current-pI1oTbKy.js:3:25484)     ← bundle 的路由器
```

**页面渲染的是它自己的错误屏，不是空状态。**

### 真因：一个编码错误

harness 在 Windows 上打开的是

```js
`${bridgeUrl}/project/${encodeURIComponent(workDir)}`
```

`encodeURIComponent` 把整条目录变成**一个路径段**（`%2FUsers%2Fpoet%2F…`）。而 bundle 的路由器要的是
真实的分段：`/project/<dir>` 是它接受的路由，`%2F` 编码过的不是。

**产品在两个平台上一模一样。** 实测真实 `opencode serve`（v2.4.3）：`/`、`/project/<dir>` 和一条
**随手编的**路径，都返回**同一份 9401 字节**的文档 —— 这就是 SPA fallback，路径由**文档内部**的路由器读，
不由服务器决定。我们的桥转发这些路径，逐字节和它一致。

`scripts/e2e-web.mjs` 现在每个平台都打开 `/`，并按页面自己的方式打开会话，而不是往它脸上塞一个路由。

### 顺带推翻的三个假设（都测过）

| 假设 | 实测 |
|---|---|
| 路径的反斜杠 / 盘符大小写 | ❌ 页面自己就做 `replaceAll('\\','/')` |
| `/api/project` 的 JSON 形状 | ❌ 实测完全正确，`canonical` 是真实的 Windows 路径 |
| 无头浏览器做不到 | ❌ 同一个无头 Chrome 能正常渲染 home → 会话行 → 输入框，并跑通一轮对话 |

**这个教训值得留着**：`错误详情` 的堆栈在 `.value` 里。**当一个页面“什么都没画”时，先去读它的
`<textarea>.value`，再猜平台差异。**

## 5.5 唯一真正的要求：helper 必须是 opencode v2

★ **这个教训是付出很大代价才换来的。** 一台 Windows 虚拟机上装的是 **opencode 1.19.6**，它的
web UI 是另一个程序：它请求 `/project`、`/session/status`、`/provider`、`/path` —— **没有 `/api/`
前缀** —— 而本桥实现的是 v2 接口面。结果是页面加载了、画出了它的框架，`<main>` 却是空的，而它
发出的每个请求都返回 200。花了好几个小时去怀疑浏览器（先 Edge 后 Chrome）、launcher、路径分隔符、
目录和 DOM，最后是页面自己的请求列表一行就给出了答案。

桥现在在启动时拒绝 v1 的 helper，并把版本写进错误信息。它没法让 v1 的页面说 v2 的话，而一个什么都
不渲染的页面看起来和桥的 bug 一模一样。

### 这对 Windows 的 web UI e2e 意味着什么

那台 Windows 虚拟机上装的还是 v1，所以它的 web UI 运行报 11 项里的 8 项 —— **harness 是对的，
环境不对**。同一个桥、同一个页面、同一组断言在装了 v2 的 macOS（15/15）和 Linux（15/15）上全部
通过。在那边装上 opencode v2 之后重跑即可。

### 机器上完全没有 opencode

实测（`OPENCODE_BIN=/nonexistent/opencode`）：

```
GET /api/health -> 200                                  桥自己的工作不受影响
GET /            -> 404 "not implemented: GET /"
日志: [web] could not start the web-UI helper: … spawn /nonexistent/opencode ENOENT
```

★ **第一版比 404 更糟**：`spawn` 失败会在子进程上发 `error` 事件，而 ChildProcess 上未处理的
`error` 是一次抛出 —— `serve` 就死在那上面，**把 `/api/*` 一起带走了**。页面的失败绝不该是桥的
失败，所以现在 spawn 错误只让"这次页面请求"失败，其余照常应答。

原因写在日志里而不是页面上：两个真相里这是更吵的那个，也是运维能据以行动的那个 —— 把
`OPENCODE_BIN` 指向一个 v2 安装就能拿到页面。

## 5.7 侧栏的「项目」列表是**客户端状态**，不是 `/api/project`

实测：`GET /api/project` 返回 **3 个**项目，页面自己的 Network 面板里也是 3 条，而侧栏只显示 **2 个**。
这不是桥的 bug —— 侧栏渲染的是客户端的**持久化 layout**，而往里面加项目只有三条路径：

```ts
// packages/app/src/home/projects/controller.tsx —— home.project.add 的唯一调用方
pickDirectory({ … onSelect: (result) => home.project.add(conn, homeProjectDirectories(result)) })
// home/model.ts → home/projects/add.ts: addProjects(context, directories) → context.projects.open(item)
// shell/state/layout.tsx: LocalProject = Partial<Project> & { worktree, expanded }; Persist.global("layout")
```

1. **「添加项目」的目录选择器**（侧栏标题旁的文件夹＋图标）；
2. **Settings → Workspaces → Projects**；
3. 添加/编辑服务器时选中的目录。

**打开会话不会把它的项目加进来。** layout 写进 `localStorage`、按浏览器 profile 存，并且**不会**从服务端重新播种。排查前先记住这几条：

| 现象 | 解释 |
|---|---|
| 服务端有这个项目，侧栏却没有 | 这个浏览器里**从没加过**它（layout 早于它） |
| 同一个地址换浏览器 / 无痕窗口列表不同 | layout 是 per profile 的，空的是正常 |
| 项目不在，但它的**会话**都列出来了（带项目徽标） | 会话来自 `/api/session`，项目来自 layout |
| 手动加一次后就一直在 | 这就是设计上的持久化 |

**十秒自证**：DevTools → Application → Local Storage → 该 origin → `…layout` 这个键。目录不在里面，
就说明侧栏是对的、服务端也是对的。

**桥这边没有要修的。** `/api/project` 把所有已知目录都答出来就是正确行为；要让侧栏自动显示服务端项目，
得改 opencode 的 app 逻辑，而本项目刻意不做这种改动。

## 6. 测了什么，用什么测

`scripts/e2e-web.mjs` —— 一个真实的 `opencode serve` 当 helper，桥挡在前面，无头浏览器驱动页面：需要登录
就登录，开会话，发一句话，从屏幕上读到回复。它不在 `pnpm verify` 里（需要 `opencode` 二进制和浏览器），
缺东西时它会明说而不是悄悄通过。

desktop harness 的教训在这里同样适用，也是这里每一条断言都从**屏幕**上取、而不从桥日志取的原因：被应答的
请求不等于渲染出来的页面，而 desktop 那九次失败里有三次正是 harness 在断言自己的假设。
那些冲突是怎么定的

### 4.1 两个 server，一个 origin

页面由桥发出；它的 API 调用落在桥上。helper 的 API 通过桥的 origin 根本不可达，所以"`/api/session` 是谁
答的"只有一个答案。从 helper 那里只取静态字节。

### 4.2 认证

页面假设自己可以认证：真实服务器上每个 `/api/*` 调用都带 Basic 凭证，页面拿到 `401` 就显示登录页。而桥
今天完全没有认证（见 `docs/DESKTOP.md` 的 `serve --hostname`）。**在这个基础上提供一个浏览器 UI，等于把
agent 的执行权交给任何能连上端口的东西** —— 比 desktop 的情况更糟，因为 desktop 至少不是一个人会收藏的 URL。

所以这个功能自带一个密码：

- **密码自动生成**（除非设了 `OPENCODE_WEB_PASSWORD`），记在 `service.json` 的 `password` 里，和
  opencode 自己的那个字段同一个位置、同一个用途。只对**非 loopback** 请求校验 —— 这是 `opencode serve`
  的同一条规则，本机的浏览器、TUI、desktop 都走 loopback，从不带它。
- 对 `/api/*`，除非请求带上了密码，桥回 `401` 加 `WWW-Authenticate: Basic realm="Secure Area"`。密码
  以 Basic 形式给，或 `?auth_token=<base64("opencode:<pass>")>` 的形式给 —— 正是页面和 pair 链接已经在用的
  两种。按 helper 的同一条规则实现，所以一个能对着 `opencode serve` 工作的 bundle 在这里不用改。
- **范围：只到 `/api/*`。** 静态资源保持公开，和真实服务器一样，这样页面能先把登录界面画出来。资源里没有
  任何秘密。

### 4.3 桥自己的客户端

TUI 和 desktop **不带凭证** —— 它们走 loopback，而且是那么验证的。要求它们出示密码会破坏每一个现有部署。

分界画在请求从哪里来，不画在它是哪个客户端：

| 请求来源 | 密码 |
|---|---|
| loopback（`127.0.0.1`、`::1`） | 不要求 |
| 其它任何地方 | 要求 |

★ 这和桥其它部分一直遵守的是同一条规则：`serve --hostname` 默认 `127.0.0.1` 就是因为没有认证；一旦它接受
其它机器，就要求了。同机的 TUI 不用任何配置继续工作，别的机器上的浏览器必须登录。

### 4.4 页面自己的路由 vs 我们的

对未知路径，helper 回 SPA 回退（`200 text/html`）。而桥对未知 `/api/*` 一直是回一个形状正确的空信封
（TUI 期待的 200/204），这条规则不变：**`/api/*` 永远是我们的。** 在 `/api/*` 之外，SPA 回退是对的，
直接透传；桥不认领那些路径。

### 4.5 流式

页面会开一条事件流。它必须是**我们** origin 上的 `/api/event` —— 桥自己的 SSE，已经实现，也正是 TUI 和
desktop 订阅的那一条。没什么要代理的。helper 自己的 SSE 路由永远到不了，这也是 helper 不需要密码的原因：
它只发文件，别的什么都不问它。

★ 依赖它之前已实测：bundle 的 `EventSource` 和 `fetch` 打的是同一个 origin（`location.origin`），没有
第二条隐藏连接需要重定向。

---

## 5. 失败时的行为

| 情况 | 结果 |
|---|---|
| 带 TUI 的启动（没有 `serve`）| 没有页面；每条路径的行为和以前一模一样 |
| helper 的版本是 opencode v1 | **启动即拒绝**，并说出装的是哪个版本（v1 的页面说 v1 API）|
| helper 连不上 | `GET /` 回 `502` 加一行文字；`/api/*` 不受影响 —— 那个桥上的 TUI 和 desktop 继续工作 |
| helper 对某个资源回 404 | 那个资源就是 `404`；页面显示它自己的破损状态 |
| helper 是另一个 opencode 版本 | 页面能加载并与**我们的** API 对话；bundle 期望而我们不答的那些 `/api/*` 是普通的兼容性问题，不是这个功能的问题 |

★ 第三行是刻意的：**helper 不在不能把桥拖下水。** 用 TUI 的人从没要求过 web UI，而代理是唯一依赖另一个
进程的部分。

---

## 5.5 Windows 曾经“看不到项目行” —— 那是**错误屏**，不是空状态

**结论：桥从来没有问题，页面也没有平台差异。错的是 harness 递给浏览器的一个 URL。**

一段长期存在的结论说 Windows 上“`/` 渲染出空状态、`/project/<dir>` 里什么都没有”，因此判定这是
**一个无法在无头环境下完成的交互检查**。那个判定是错的，而错的原因是一行我们从来没有读过其文字的东西：

页面自己有一块错误屏。`错误详情` 是个 `<label>`，堆栈是它下面 `<textarea>` 的 **`.value`** —— 用
`.innerText` 读是**空的**，这正是“细节不在那儿”的全部原因。读对了就是：

```
Error: Unrecognised route!
    at ml (.../_assets/current-pI1oTbKy.js:3:25484)     ← bundle 的路由器
```

**页面渲染的是它自己的错误屏，不是空状态。**

### 真因：一个编码错误

harness 在 Windows 上打开的是

```js
`${bridgeUrl}/project/${encodeURIComponent(workDir)}`
```

`encodeURIComponent` 把整条目录变成**一个路径段**（`%2FUsers%2Fpoet%2F…`）。而 bundle 的路由器要的是
真实的分段：`/project/<dir>` 是它接受的路由，`%2F` 编码过的不是。

**产品在两个平台上一模一样。** 实测真实 `opencode serve`（v2.4.3）：`/`、`/project/<dir>` 和一条
**随手编的**路径，都返回**同一份 9401 字节**的文档 —— 这就是 SPA fallback，路径由**文档内部**的路由器读，
不由服务器决定。我们的桥转发这些路径，逐字节和它一致。

`scripts/e2e-web.mjs` 现在每个平台都打开 `/`，并按页面自己的方式打开会话，而不是往它脸上塞一个路由。

### 顺带推翻的三个假设（都测过）

| 假设 | 实测 |
|---|---|
| 路径的反斜杠 / 盘符大小写 | ❌ 页面自己就做 `replaceAll('\\','/')` |
| `/api/project` 的 JSON 形状 | ❌ 实测完全正确，`canonical` 是真实的 Windows 路径 |
| 无头浏览器做不到 | ❌ 同一个无头 Chrome 能正常渲染 home → 会话行 → 输入框，并跑通一轮对话 |

**这个教训值得留着**：`错误详情` 的堆栈在 `.value` 里。**当一个页面“什么都没画”时，先去读它的
`<textarea>.value`，再猜平台差异。**

## 5.5 唯一真正的要求：helper 必须是 opencode v2

★ **这个教训是付出很大代价才换来的。** 一台 Windows 虚拟机上装的是 **opencode 1.19.6**，它的
web UI 是另一个程序：它请求 `/project`、`/session/status`、`/provider`、`/path` —— **没有 `/api/`
前缀** —— 而本桥实现的是 v2 接口面。结果是页面加载了、画出了它的框架，`<main>` 却是空的，而它
发出的每个请求都返回 200。花了好几个小时去怀疑浏览器（先 Edge 后 Chrome）、launcher、路径分隔符、
目录和 DOM，最后是页面自己的请求列表一行就给出了答案。

桥现在在启动时拒绝 v1 的 helper，并把版本写进错误信息。它没法让 v1 的页面说 v2 的话，而一个什么都
不渲染的页面看起来和桥的 bug 一模一样。

### 这对 Windows 的 web UI e2e 意味着什么

那台 Windows 虚拟机上装的还是 v1，所以它的 web UI 运行报 11 项里的 8 项 —— **harness 是对的，
环境不对**。同一个桥、同一个页面、同一组断言在装了 v2 的 macOS（15/15）和 Linux（15/15）上全部
通过。在那边装上 opencode v2 之后重跑即可。

### 机器上完全没有 opencode

实测（`OPENCODE_BIN=/nonexistent/opencode`）：

```
GET /api/health -> 200                                  桥自己的工作不受影响
GET /            -> 404 "not implemented: GET /"
日志: [web] could not start the web-UI helper: … spawn /nonexistent/opencode ENOENT
```

★ **第一版比 404 更糟**：`spawn` 失败会在子进程上发 `error` 事件，而 ChildProcess 上未处理的
`error` 是一次抛出 —— `serve` 就死在那上面，**把 `/api/*` 一起带走了**。页面的失败绝不该是桥的
失败，所以现在 spawn 错误只让"这次页面请求"失败，其余照常应答。

原因写在日志里而不是页面上：两个真相里这是更吵的那个，也是运维能据以行动的那个 —— 把
`OPENCODE_BIN` 指向一个 v2 安装就能拿到页面。

## 6. 测了什么，用什么测

`scripts/e2e-web.mjs` —— 一个真实的 `opencode serve` 当 helper，桥挡在前面，无头浏览器驱动页面：需要登录
就登录，开会话，发一句话，从屏幕上读到回复。它不在 `pnpm verify` 里（需要 `opencode` 二进制和浏览器），
缺东西时它会明说而不是悄悄通过。

desktop harness 的教训在这里同样适用，也是这里每一条断言都从**屏幕**上取、而不从桥日志取的原因：被应答的
请求不等于渲染出来的页面，而 desktop 那九次失败里有三次正是 harness 在断言自己的假设。
