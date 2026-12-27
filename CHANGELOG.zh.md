# 更新记录

> [English](CHANGELOG.md)

每次发布，最新在最上面。项目自己的规则 —— 哪些已实测、哪些刻意不做 —— 在
[AGENTS.zh.md](AGENTS.zh.md) 与 [docs/](docs/) 里；这个文件只写给想知道「变了什么」的读者。

---
---

## 未发布

- **`service stop` 不再把 Linux 僵尸进程当成活着的服务。** 在 PID 1 不回收孤儿的容器上
  （在 5090 机器上实测），服务其实已死、注册也已删除，但 `kill(pid, 0)` 仍回答“存在”；
  `isAlive` 现在读 `/proc` 的进程状态，把 `Z` 当作已退出。
- **helper 专属功能现在会明确报不支持，而不是看起来成功。** `artifacts`、`blob`、`automation`、`push`、
  `machine`、`space` 路由返回 `501 UnsupportedFeatureError`，带可读消息和
  `x-oc-acp-client-unsupported` 头；客户端可以显示消息而不是空列表/静默成功。Plugin RPC 仍返回
  `{output:null}`，因为 TUI 在每次会话切换时都会探测它。
- **每个 agent 一个 helper；project 与 worktree 都由 helper 拥有。** service 为每个 agent 启动独立的
  `opencode serve`，`state/data/cache`（包括 `opencode.db` 和 worktree 存储）隔离，config 共享。
  `/api/location`、`/api/project`、`/api/project/current`、`/api/worktree*` 直接代理到该 agent 的
  helper；project ID 使用 opencode 的确定性 `sha1("directory:" + canonical)`，session 也用同一套 ID，
  不再有第二套 project registry 或 ID 映射。添加项目、项目列表、worktree 创建/删除/refresh 都是
  helper 自己的行为。plugin/MCP 的定义共享，但运行时、MCP 认证状态和 provider auth 按 helper 独立。
  helper 不可用时 project/worktree/fs 返回 503。
- **项目设置和本地运行时始终归 helper。** `PATCH /api/project/{id}`、`/api/location/reload`、
  config/plugin/MCP/reference/websearch 现在始终代理到 per-agent helper（不再只在 desktop
  sandbox）。`GET /api/config` 仍用 ACP 模型替换 helper 文档里的 `info.model`；
  provider auth/credential/integration 仍不实现，因为它们不是 ACP 凭证。
- **VCS 代理到 helper。** `/api/vcs*`（status/diff/branch/base/init）由 sandbox helper 提供，
  `src/vcs.ts` 及其测试删除；TUI 没有 git 面板，所以只影响 desktop/web。
- **helper 状态按所有者分目录。** 每个 service helper 使用
  `<state>/opencode/agents/<agent-hash>/{state,data,cache}`；`serve`/`--standalone` helper 使用
  `<state>/opencode/standalone-<pid>/{state,data,cache}`。它们不再共享 `opencode.db`、project/worktree
  存储、认证、锁或缓存（config 仍共享，除非设置了 sandbox config root）。
- **`--web-proxy` 从 CLI 移除。** `serve`/`--standalone` 自己启动 helper，service bridge 向 service
  要；内部的 `BridgeServer.webProxy` 选项保留给单测注入。`scripts/e2e-web.mjs` 改为走正常的自动 helper
  路径（16 项检查，仍覆盖页面/API/认证/fs）。`--web-password` 保留为内部/高级参数。
- **实现 `--completions <bash|zsh|fish|powershell|sh|pwsh>`。** 打印本 CLI 自己的静态补全脚本
  （service 动作/配置项、session list、pair、serve、upgrade 及 `--completions` 取值），同时注册
  `oc-acp-client` 和 `opencode-acp-client`，无需 agent 即可退出。shell 名称与 opencode 对齐；
  命令数据是本产品的，因为 opencode 的脚本会补全我们拒绝的命令。`--wizard` 仍按 opencode 自己的
  工具拒绝。
- **service 重启后，选中的 tab 不再被误报无法恢复。** agent 池在 `initialize()` 完成前就可见，
  两个 tab 同时重连时，第二个 tab 读到默认的 `loadSession: false`，显示“Cannot restore: this agent
  does not support reopening an existing session”，而第一个 tab 几毫秒后加载了同一个会话。现在 tab
  会先等待池中 client 初始化完成再判断。回归测试：`tests/pooled-agent-init.test.ts`。
- **本地 helper 只启动一次，响应只解码一次。** 并发的首次 fs/list 共享同一个 helper 启动；
  `serve`/`--standalone` 在启动时预热自己的 helper，不再借用后台 service 的 helper；代理在
  Node 解码后丢弃上游 `content-encoding`。这修复了 TUI `/cd` 目录补全的
  “Could not search directories” 和客户端直连 gzip/br 响应时的 `incorrect header check`。
- **文件 read/list/find 只走 helper。** native 实现和回退都删除了：`serve`/`--standalone` 按需启动
  本地 helper，service 用它自己的；helper 不可用时桥返回 503 并说明原因，不再切换实现。规范探针
  列表去掉两个由桥自己实现的 fs/read 探针（现在 57 个）。
- **文件 read/list/find 改用 helper 的实现。** service 会主动预热 helper（与 TUI/agent 并行，
  多约 150MB），把 `fs/read`、`fs/list`、`fs/find` 代理过去，让 TUI/desktop/web 共用同一份参考
  实现；`serve`/`--standalone` 或 helper 起不来时回退 native。
- **sandbox 的 config/plugin 管理代理到 helper。** 设置 `OPENCODE_ACP_CLIENT_HELPER_CONFIG`
  （desktop sandbox）时，`GET /api/config` 返回 sandbox document 并把 model 换成 ACP 的（不是
  opencode 的），`PATCH /api/experimental/config` 写 sandbox config，插件 list/check/gui/update、MCP（list/resource/connect/app）、reference 搜索和 websearch 走
  helper；正常 service/TUI 保持 native。
- **`oc-acp-client desktop`**：启动**沙箱** desktop；原版 app 保留自己的 profile 和双击入口。
  沙箱用上游 `OPENCODE_DESKTOP_TEST_ROOT`（userData + XDG 根），web-UI helper 共用同一份 config、
  state/data 分开。实验性，见 DESKTOP.md。

- **可被外部访问的桥，浏览器页面又能用了。** CORS **预检**在密码检查之前被答成 `401`，于是另一个 origin
  上的页面永远发不出带认证的请求 —— 浏览器不会在 `OPTIONS` 上带 `Authorization`。实测：密码正确的桥 +
  desktop 的"添加服务器"对话框，预检拿到 `401` 且没有 CORS 头，浏览器拒绝随后的 `GET /api/info`，对话框
  报连接失败。现在预检在闸门之前回答（它不执行任何动作）；它放行的那个请求仍然要自己过密码。
- **`scripts/e2e-desktop.mjs` 会认证了。** 它有意绑非回环地址（只有"远程"服务器才会用页内项目选择器），
  这会让桥处在密码规则之下 —— 脚本于是卡在自己第一条 `POST /api/session` 的 `401` 上。现在它自己给桥
  设密码、把它填进"添加服务器"对话框，并给自己的探针签名。密码规则打开时，对话路径与
  `MODE=permission` 均通过（剩下的不稳定是走位没离开设置页，记在 KNOWN-ISSUES）。
- **重载后的记录保住"这一轮花了多少"。** `cost`/`tokens` 原先只在 `session.step.ended` 上，重连或重新
  打开对话的客户端拿不到 `message.tokens`，上下文计量因此什么都不显示。现在一轮结束时写进 assistant 行
  —— 这两个字段已发布的 `Session.Message.Assistant` 本来就声明了。
- **web/desktop 面板会读的设置面已提供**：`GET /api/provider/:id`、
  `GET /api/permission/saved`（空；写操作回规范的 `PermissionSavedNotFoundError`）、
  `GET /api/credential`（空；remove 回规范声明的 `InvalidRequestError`）、
  `GET /api/websearch/provider`（空）、`GET /api/experimental/skill/:id/file/*` 的技能同目录文件字节、
  `GET /api/session/:id/context`（活动上下文，旧到新）与
  `GET /api/session/:id/permission/:requestID`。七条都有 `tests/routes.test.ts` 覆盖与规范探针
  （69 探针，45 通过 / 24 备注 / 0 失败）。

- **`service` 拒绝它无法执行的词。** `service status -- dsh` 以前会回答 `stopped` 并退出 0（agent
  被解析后从未被使用）；生命周期命令现在拒绝 `-- <agent>`、多余单词和不相关 flag，`service set`
  只接受一个值，不再把多余单词拼进值里。
- **`service` 配置命令现在就是 opencode 自己的代码。** `service get | set | unset` 运行从钉住的
  上游 tag（tag + sha256，构建时拉取，源码不进仓库）编译出来的 handler：校验、输出、`set env`
  位置参数、密码脱敏、写前停服务，都是上游行为。`disabled` 生效，`port` 是 service 自己的端口；
  配置在 `<state>/config/service.json`（旧文件自动迁移一次；`ports`/`remote` 扩展移到
  `service-extras.json`）。
- **supervisor 使用 opencode 的 `@opencode/client` `Service`**：`ensure`/`discover`/`stop`
  （注册、contender、版本不匹配重启、POSIX 的 SIGTERM→SIGKILL）来自已发布包；我们的 service 应答
  它的 `/api/info` 探针；Windows 的 stop 保留我们的 `taskkill /T`（detached 的 Windows 进程不会跑
  shutdown handler）。
- **service 重启会自己恢复 agent。** 端点记录在 shutdown 后保留，service 启动时按记录端口重新接上
  每个桥；所以手动 `service restart` 和版本变更触发的自动重启都能让屏幕上的 TUI 自行重连，CLI 不再
  逐个 requestAgent。

- **首帧没带名字的工具，不再永远显示成 `tool`。** 名字在第一次见到时锁定（避免后续 title 把 shell 卡改名），
  但兜底名 `"tool"` 也被一起锁死了：一个 metabase 长会话里有 20 个后台 `job_output` 调用（docker/uberjar
  日志）因此一直显示成通用的 `✓ tool`，尽管后面的帧已经带了 title。现在兜底名会在后续帧继续推断；真正的
  名字仍然锁定。

这是 0.4.0 正式版。包含 `v0.4.0-rc.0` 的全部内容，以及 RC 之后的兼容性、MCP/helper、回放、
Windows gate 和发布验证修复。

- **opencode v2.6.7 兼容。** bridge 支持 opencode v2.6 的 pairing、prompt 和 interrupt 流程；
  在隔离的 opencode `service.json` 中登记服务 URL；记录真实 bridge pid，并在 `--server` 时
  清理过期登记；同时保持 service 控制与验证 harness 与 opencode v2.6 对齐。
- **暴露 ACP agent 的 MCP 状态，不再读取 opencode 配置。** `/api/mcp` 返回支持该能力的
  agent（包括 qwen）的真实 MCP 状态，其他 agent 返回空列表；helper 不再代理 opencode
  config/plugin/MCP 路由，共享的 reference/websearch 能力仍然代理。
- **helper 隔离。** service helper 不再继承 fake-TUI 测试环境变量，避免测试运行把真实 helper
  误认为测试替身。
- **回放与附件修复。** 回放中的 staged 图片附件会提升为用户消息文件并保留元数据；prompt
  dialect 切换时清理 provisional usage 快照；用户消息图片保留用于 transcript 缩略图。
- **Windows gate 与验证。** Windows gate 现在能在正式三平台验证路径上通过：Windows service
  启动确定化、修正远程脚本路径、修复 vendor 缓存处理、Windows 安全的 pipe/进程清理，以及
  隔离且可移植的单元测试。
- **Service 与 TUI 修复。** 覆盖 service stop、continue 标题、显式用户重命名、pooled
  初始化、load 后元数据，以及剩余的 TUI/模型切换边界情况。
- **验证覆盖。** 单元测试为 69 个文件、877 个测试；OpenAPI 一致性检查为 57 个探针
  （36 pass、21 note、0 fail）；smoke/entry/protocol/commands/e2e gate 全部通过；real-agent
  验证 harness 支持 fresh 13-agent DeepSeek 运行。

## v0.4.0-rc.0 — 2026-12-15

- **Web UI 会话 URL 刷新保持登录（兼容 opencode v2.1–v2.6）。** 静态页面公开（API 仍受密码保护），桥 cookie 有效期 400 天并由有效 Basic/配对凭证补发，未带 cookie 的 401 不再清掉其它标签页的 cookie，`/server/<base64>/session/<id>` 刷新后保持登录。
- **新 Rust CLI 的 feature-flag 探测返回规范形状。** `GET /api/experimental/flag` 返回
  `{location,data:{full_codemode:false,mcp_apps:false}}`，不再落到未知路由的 `[]`；新 Rust CLI
  不再记录 unhandled route，Code Mode/MCP Apps 在具备 ACP 后端实现前不会被宣告为可用。
- **模式/模型切换改为切换时确认，排队 prompt 在取消后保留。** 已有会话上成对的
  `POST /agent` + `POST /model` 现在会在下一条 prompt 运行前询问 Keep/Switch。Keep、Esc 和
  `/interrupt` 会保留 agent 的模型与 turn baseline、校正 TUI/Web 选择器，并把已经交付中的排队
  prompt 留在 inbox 并给出明确 notice，而不是静默丢弃。mid-turn 切换会立即发给支持的 agent；
  被拒绝时通过两步 `session.agent.selected` 校正 footer，并把目标模式延迟到 turn 结束。
  同时，同时暴露两种 mode 面的 agent 在 config/model 更新后仍保留 `standardModes`。（PR #39）
- **新会话不再闪现“Loading session history…”或提前 spawn。** 当 `session/new`/config reconcile
  仍在进行时，`GET /api/session/:id/message` 返回 `200 []`，不再发 synthetic loading notice；
  对 lazy 新会话的只读读取也不会提前创建 ACP session。失败的恢复和 `--resume` 记录仍按原路径
  加载。回归测试：`tests/startup-storm.test.ts`。（PR #40）
- **`service stop` 不再把 Linux 僵尸进程当成活着的服务。** 在 PID 1 不回收孤儿的容器上
  （在 5090 机器上实测），服务其实已死、注册也已删除，但 `kill(pid, 0)` 仍回答“存在”；
  `isAlive` 现在读 `/proc` 的进程状态，把 `Z` 当作已退出。
- **“添加项目”会记住没有会话的目录。** web UI 先通过 `GET /api/location` 注册目录，再刷新
  `/api/project`；后者之前只认识 session/map 里的目录，所以新打开的空项目不会出现在侧栏。现在
  `/api/location` 解析到的目录会按 agent 存到 session map 旁的 `projects/`，并在 `/api/project`
  中返回，重启后仍然存在。
- **helper 状态按所有者分目录。** service helper 使用
  `<state>/opencode/service/{state,data,cache}`；`serve`/`--standalone` helper 使用
  `<state>/opencode/standalone-<pid>/{state,data,cache}`。两者不再共享 `opencode.db`、认证、锁或
  缓存（config 仍共享，除非设置了 sandbox config root）。
- **`--web-proxy` 从 CLI 移除。** `serve`/`--standalone` 自己启动 helper，service bridge 向 service
  要；内部的 `BridgeServer.webProxy` 选项保留给单测注入。`scripts/e2e-web.mjs` 改为走正常的自动 helper
  路径（16 项检查，仍覆盖页面/API/认证/fs）。`--web-password` 保留为内部/高级参数。
- **实现 `--completions <bash|zsh|fish|powershell|sh|pwsh>`。** 打印本 CLI 自己的静态补全脚本
  （service 动作/配置项、session list、pair、serve、upgrade 及 `--completions` 取值），同时注册
  `oc-acp-client` 和 `opencode-acp-client`，无需 agent 即可退出。shell 名称与 opencode 对齐；
  命令数据是本产品的，因为 opencode 的脚本会补全我们拒绝的命令。`--wizard` 仍按 opencode 自己的
  工具拒绝。
- **service 重启后，选中的 tab 不再被误报无法恢复。** agent 池在 `initialize()` 完成前就可见，
  两个 tab 同时重连时，第二个 tab 读到默认的 `loadSession: false`，显示“Cannot restore: this agent
  does not support reopening an existing session”，而第一个 tab 几毫秒后加载了同一个会话。现在 tab
  会先等待池中 client 初始化完成再判断。回归测试：`tests/pooled-agent-init.test.ts`。
- **本地 helper 只启动一次，响应只解码一次。** 并发的首次 fs/list 共享同一个 helper 启动；
  `serve`/`--standalone` 在启动时预热自己的 helper，不再借用后台 service 的 helper；代理在
  Node 解码后丢弃上游 `content-encoding`。这修复了 TUI `/cd` 目录补全的
  “Could not search directories” 和客户端直连 gzip/br 响应时的 `incorrect header check`。
- **文件 read/list/find 只走 helper。** native 实现和回退都删除了：`serve`/`--standalone` 按需启动
  本地 helper，service 用它自己的；helper 不可用时桥返回 503 并说明原因，不再切换实现。规范探针
  列表去掉两个由桥自己实现的 fs/read 探针（现在 57 个）。
- **文件 read/list/find 改用 helper 的实现。** service 会主动预热 helper（与 TUI/agent 并行，
  多约 150MB），把 `fs/read`、`fs/list`、`fs/find` 代理过去，让 TUI/desktop/web 共用同一份参考
  实现；`serve`/`--standalone` 或 helper 起不来时回退 native。
- **sandbox 的 config/plugin 管理代理到 helper。** 设置 `OPENCODE_ACP_CLIENT_HELPER_CONFIG`
  （desktop sandbox）时，`GET /api/config` 返回 sandbox document 并把 model 换成 ACP 的（不是
  opencode 的），`PATCH /api/experimental/config` 写 sandbox config，插件 list/check/gui/update、MCP（list/resource/connect/app）、reference 搜索和 websearch 走
  helper；正常 service/TUI 保持 native。
- **`oc-acp-client desktop`**：从本 CLI 启动已安装的 desktop。默认使用用户真实的 desktop
  profile（server 添加一次后，双击图标也能用）；`--root <dir>` 通过上游
  `OPENCODE_DESKTOP_TEST_ROOT` 使用隔离 profile，web-UI helper 共用同一份 config、state/data
  分开。实验性，见 DESKTOP.md。

- **可被外部访问的桥，浏览器页面又能用了。** CORS **预检**在密码检查之前被答成 `401`，于是另一个 origin
  上的页面永远发不出带认证的请求 —— 浏览器不会在 `OPTIONS` 上带 `Authorization`。实测：密码正确的桥 +
  desktop 的"添加服务器"对话框，预检拿到 `401` 且没有 CORS 头，浏览器拒绝随后的 `GET /api/info`，对话框
  报连接失败。现在预检在闸门之前回答（它不执行任何动作）；它放行的那个请求仍然要自己过密码。
- **`scripts/e2e-desktop.mjs` 会认证了。** 它有意绑非回环地址（只有"远程"服务器才会用页内项目选择器），
  这会让桥处在密码规则之下 —— 脚本于是卡在自己第一条 `POST /api/session` 的 `401` 上。现在它自己给桥
  设密码、把它填进"添加服务器"对话框，并给自己的探针签名。密码规则打开时，对话路径与
  `MODE=permission` 均通过（剩下的不稳定是走位没离开设置页，记在 KNOWN-ISSUES）。
- **重载后的记录保住"这一轮花了多少"。** `cost`/`tokens` 原先只在 `session.step.ended` 上，重连或重新
  打开对话的客户端拿不到 `message.tokens`，上下文计量因此什么都不显示。现在一轮结束时写进 assistant 行
  —— 这两个字段已发布的 `Session.Message.Assistant` 本来就声明了。
- **web/desktop 面板会读的设置面已提供**：`GET /api/provider/:id`、
  `GET /api/permission/saved`（空；写操作回规范的 `PermissionSavedNotFoundError`）、
  `GET /api/credential`（空；remove 回规范声明的 `InvalidRequestError`）、
  `GET /api/websearch/provider`（空）、`GET /api/experimental/skill/:id/file/*` 的技能同目录文件字节、
  `GET /api/session/:id/context`（活动上下文，旧到新）与
  `GET /api/session/:id/permission/:requestID`。七条都有 `tests/routes.test.ts` 覆盖与规范探针
  （69 探针，45 通过 / 24 备注 / 0 失败）。

- **`service` 拒绝它无法执行的词。** `service status -- dsh` 以前会回答 `stopped` 并退出 0（agent
  被解析后从未被使用）；生命周期命令现在拒绝 `-- <agent>`、多余单词和不相关 flag，`service set`
  只接受一个值，不再把多余单词拼进值里。
- **`service` 配置命令现在就是 opencode 自己的代码。** `service get | set | unset` 运行从钉住的
  上游 tag（tag + sha256，构建时拉取，源码不进仓库）编译出来的 handler：校验、输出、`set env`
  位置参数、密码脱敏、写前停服务，都是上游行为。`disabled` 生效，`port` 是 service 自己的端口；
  配置在 `<state>/config/service.json`（旧文件自动迁移一次；`ports`/`remote` 扩展移到
  `service-extras.json`）。
- **supervisor 使用 opencode 的 `@opencode/client` `Service`**：`ensure`/`discover`/`stop`
  （注册、contender、版本不匹配重启、POSIX 的 SIGTERM→SIGKILL）来自已发布包；我们的 service 应答
  它的 `/api/info` 探针；Windows 的 stop 保留我们的 `taskkill /T`（detached 的 Windows 进程不会跑
  shutdown handler）。
- **service 重启会自己恢复 agent。** 端点记录在 shutdown 后保留，service 启动时按记录端口重新接上
  每个桥；所以手动 `service restart` 和版本变更触发的自动重启都能让屏幕上的 TUI 自行重连，CLI 不再
  逐个 requestAgent。

- **首帧没带名字的工具，不再永远显示成 `tool`。** 名字在第一次见到时锁定（避免后续 title 把 shell 卡改名），
  但兜底名 `"tool"` 也被一起锁死了：一个 metabase 长会话里有 20 个后台 `job_output` 调用（docker/uberjar
  日志）因此一直显示成通用的 `✓ tool`，尽管后面的帧已经带了 title。现在兜底名会在后续帧继续推断；真正的
  名字仍然锁定。

## v0.4.0-alpha.0 — 2026-12-09

> **常驻桥的首个公开发布 alpha。** 改动很大 —— 一个常驻 service、每个 agent 一个桥、关终端会话仍在 ——
> 因此以 alpha 发布；它支持的范围就是 TUI 实际用到的部分，三个平台都有门控覆盖。

### 要点

#### 一个桥，四种运行方式

同一个 `BridgeServer` 服务 TUI（默认：附加到常驻 service）、`serve`（前台）、`--standalone`（进程内私有）
和 `service`（一个进程、每个 agent 一个桥、各自端口、登记在 `service.json`）。一套实现、一张会话映射表、
一条 agent 绑定规则 —— 一个客户端建的会话就是另一个客户端看到的会话，关终端不会杀掉它。

#### 与原生 opencode 一致的会话语义

`session/load` / `session/resume` 失败**绝不新建会话**：tab 保持"记得但未绑定"，标题不动，用一条 notice
说明原因，只有第一次 prompt 才会真正创建立；池化 ACP 连接上的逐帧所有权保证未绑定的 tab 不会吃别的会话的
回放；删除一个会话只释放它自己（同 agent 的其他标签页继续可用）；仅仅"读取"转录不再把 `time.updated`
刷成现在，`/resume` 的日期因此是真实日期。

#### 边流边渲染的转录

`session.text.*` / `session.reasoning.*` 现在带上协议要求的 `ordinal`，中间文字在流式过程中就出现，而不是
等到回合结束。权限/表单弹窗打开前会先 flush 开着的文本与思考片段（弹窗上方的说明可见），出 turn 的唤醒
（后台任务、定时器）会自行结算，不再被折进已完成的消息。子会话是真正的 `SessionRecord`：`<Subagent>` 卡、
SubagentsTab、子转录与其工具调用、按子会话中断、返回父级都可用。

空的 `agent_message_chunk` 不再开启一条 assistant 行。实测 qwen 会话：一轮对话结束后到达三个空
frame，每个都建了一条消息、又被 300ms 的 out-of-turn settle 关掉，TUI 因此在回复下面多画了三行
`Qwen Code · model · 300 ms`。没有文字的 frame 现在不算消息：什么都不创建，会话也不会进入 busy。

#### HTTP 面在真实客户端需要的地方补齐

`GET /api/fs/read/*`（按字节精确读取文件，输入框的文件引用会用到）和
`GET /api/vcs/{status,diff,branch,base}` 与 `POST /api/vcs/init`（git 面板的真实数据）。两者都是下一版的
地基；本版不声称 TUI 之外的客户端支持。

#### `service get | set | unset` 与 opencode v2.4.6 对齐

`service` 的配置半边现在与上游一致：`service get` 输出**去掉 password** 的漂亮 JSON（remote 路由脱敏为
`{}`），`get remote` 输出 `true`/`false`，`get env NAME` 输出单个变量，`set env KEY VALUE` 用上游的三个
位置参数（`--env-value` 保留为别名），`cors` 只接受 http(s) origin，`set` / `unset` 会**先停掉运行中的
service** 再写配置，下次启动生效 —— 以前改 `port` 只是写文件，旧服务仍在旧端口上跑。`service-config.json`
里的 password 现在就是 service 自己用的那一个，`pair`、`get password` 与各 agent 桥不会再互相矛盾。登记差异：
`disabled` 带原因拒绝（没有"不自动启动"开关）、`ports` 可钉多个 agent 的端口、`port` 指**agent** 默认端口、
`remote` 存每个 agent 的 salt。

#### 可复核的验证

单测 **790 / 60 文件 / 0 skipped**；真实 TUI **25 个模式**（屏幕级），含 `delete`、`cancel`、`subagent`、
`restore-tab`、`restore-turn`、`cd`、`epilogue`、`patrol`，以及 daemon 的两条生命周期：`service-restart`
（另一个 shell 里 `service restart`，已连接的 TUI 会重连、新桥在同一端口重新接上 agent、经 ACP 回放会话、
之后还能继续发 prompt）和 `standalone`（`--standalone` 是 launcher 内的私有桥：没有 `service.json`、
桥的 pid 就是 launcher 的、退出 TUI 端口即关闭，而会话仍因共享 map 能通过 service 恢复）；service 步骤 **17 项**（一个进程里两个 agent
两个端口、第二个客户端看到第一个的会话、杀掉一个 agent 的 ACP 子进程后另一个仍应答）；命令面单独一步 **31 项**（`service start|stop|status|restart` 幂等、`pair`、各类拒绝、
死注册恢复）。规范符合性 59 个探针：本条线 **38 pass / 21 note / 0 fail**。

门控在**三个平台**都是绿的 —— macOS（顺序跑两次）、Debian 12、Windows 11；另外在 macOS 上**对
opencode v2.4.6**也跑通了完整门控（`pnpm verify:version 2.4.6`：同样 790 个单测、25 个 TUI 模式全部在
2.4.6 自己的屏幕上通过，含 `/usage`）。Windows 跑 14 步：上面除 tmux 专属外的步骤，加 `protocol`、
四个 PTY 模式（`todo`、`permission`、`cancel`、`restore-tab`），以及"本次运行没有留下任何桥/agent/假 TUI"。

### 验证矩阵新增两个真实 agent

`hermes acp` 与 `kiro-cli acp` 现在同时出现在两个真实 agent 矩阵里（屏幕级的 `e2e-agent-matrix.sh` 与
跨 TUI 的 `e2e-matrix-real.mjs`）。两者都端到端跑过：各三轮、历史完整、每行都记录了真实模型。配置说明在
README 与 [docs/AGENT-CAPABILITIES.zh.md](docs/AGENT-CAPABILITIES.zh.md)：Hermes 从 `~/.hermes` 读 provider，
Kiro 复用 `kiro-cli login`（或 `KIRO_API_KEY`），未登录的 Kiro 可能在 `initialize` 上挂住而不是回认证错误。
两者都可在验证器里**私有安装**（`OAC_VERIFY_INSTALLER_AGENTS`），矩阵用临时的 `HERMES_HOME` / `KIRO_HOME`
隔离状态。

### 测试基础设施

场景测试拆成四个可并行的域文件（155 个测试，约 25s，原 ~75s）；把"等时长"的断言换成了成文的**等待策略**
（这类断言此前让门控红了六次）；并行门控的每个槽位有自己的 HOME 与状态根；并修掉负载暴露的三个 harness
缺陷（就绪探针接受了外来服务器的 404、epilogue 截图抢在改写前、headless Chrome 泄漏了 462 个进程组）。

---


### 真 agent 验证矩阵多了两个 agent

`hermes acp`（Hermes Agent）与 `kiro-cli acp`（Kiro CLI）现在同时进入两个真 agent 矩阵：
按屏幕断言的 `scripts/e2e-agent-matrix.sh`，以及跨 TUI 版本的 `scripts/e2e-matrix-real.mjs`。
两者都在 2026-12-02 跑通：各自通过桥完成三轮对话，历史完整，每一行都记录真实模型
（Hermes 为 `custom:deepseek-v4-pro`，Kiro 为 `deepseek-3.2`）。README 与
[docs/AGENT-CAPABILITIES.zh.md](docs/AGENT-CAPABILITIES.zh.md) 记录了它们的配置方式：
Hermes 的 provider 来自 `~/.hermes`，Kiro 复用 `kiro-cli login`（或 `KIRO_API_KEY`）；
未登录的 Kiro 可能卡在 `initialize` 而不是返回鉴权错误。

两者都**可以私有安装**：把 `hermes` / `kiro` 加进 `OAC_VERIFY_INSTALLER_AGENTS`
（Hermes 克隆固定版本源码并同步 ACP extra；Kiro 用假的 `HOME` 跑官方安装器，有 `python3` 时
并行下载 zip，因为 CDN 会卡住单连接）。没有私有安装时，
除非显式 `OAC_VERIFY_ALLOW_GLOBAL=1`，否则该 cell 跳过，所以默认不会落到机器上的全局 CLI。
真正运行时，矩阵用一次性的 `HERMES_HOME` / `KIRO_HOME` 隔离状态，只按引用共享操作者的配置/登录态，
不写真实 agent 的存储。

---

## v0.4.0-alpha.1（内部构建，未发布）— 2026-12-07

> 已被上面的 `v0.4.0-alpha.0` 取代；保留作为它之前那次构建的记录。

> **预发布版本。** 不会发到 `latest`；稳定线仍停在 v0.3.1。

### 亮点

#### 一个进程服务所有 agent

`supervisor` 和每个 agent 各自的 daemon 现在是**一个 `service` 进程**。它持有每个 agent 一个桥，
各自在自己的端口上应答，并把它们列在 `service.json` 的 `agents` 里。文件保留了 opencode 自己的
五个字段（`id`、`version`、`url`、`password`、`pid`），一字不差 —— 已经认得 opencode 那个
`service.json` 的读取方不需要任何新代码。

`--standalone` 和 `serve` 仍然是各自进程里的独立 server，和 opencode 一样。其余情况都挂到共享的
service 上。

代价是真的，也写下来了：现在一个 agent 崩溃可能带走整个 service —— 正因为如此，它装了进程级的兜底
守卫，只记日志、绝不退出。段错误和 OOM 杀掉仍然是操作系统的事。

#### `serve` 自带 web UI

opencode 的 `serve` **本身就是**那个 web server —— 页面就在它的二进制里 —— 所以它从来不需要一个
"页面从哪来"的 flag。我们有，而且那两个（`--web-proxy`、`--web-password`）是我们的 help 里唯一
opencode 没有的东西。

`serve` 现在自己发页面：它为一个 `opencode serve` 取字节（有 service 在跑时全机共用一个，否则自己
起一个），自己挑端口，自己生成密码写进 `service.json`。loopback 调用方从不带它 —— 这是
`opencode serve` 自己的规则 —— 所以 TUI、desktop 和本机浏览器都直接能用。

**help 里现在没有任何 opencode 没有的 flag。** 那两个仍然可解析，作为内部参数：service 用它们告诉
每个桥页面从哪来，web 测试用它们注入一个 v1 helper 去证明版本门控会拒绝它。

### 同时修掉的

- `oc-acp-client daemon -- <agent>` 宣布了一个叫 `node-no-tui` 的 agent：它把已删除的 `--no-tui`
  塞进 argv，解析器把那个裸词当成了 agent。
- `--standalone -s <id>` 根本起不来。`-s` 禁止 `-- <agent>`（会话决定 agent），而 `--standalone`
  又要求一个，两者互斥，于是每一种 resume 形态的私有启动都在第一行就死了。agent 现在从会话映射表取。
- 没有 `opencode` 二进制会把整个 `serve` 带走：`spawn` 失败会在子进程上发 `error`，而未处理的
  `error` 事件是一次抛出。现在页面自己失败，`/api/*` 照常应答。

### 验证

完整门控，macOS：类型检查、**566 个单测 / 0 跳过**、355 个文档链接、spec conformance（32 通过 /
20 说明 / 0 失败）、smoke（20 场景）、entry、service 端到端那一步（**17 项**，包括杀掉一个 agent
的 ACP 子进程并证明另一个照常应答）、无头浏览器里的 web UI（15 项）、所有真 TUI 模式、以及
epilogue（12/0）。真 agent 矩阵跑了 9 个 agent，0 失败。

---

## v0.3.1

### 重点

#### 工具卡片真的显示出内容了

写文件只显示一行空的 `1`；编辑只有标题没有 diff；读取丢了 `:start-end`；Shell 命令丢了
`$ command` 那一行 —— 重启之后整段记录还会塌缩成纯文本行。这些全部修好了，针对的是会触发它们的
agent：任何发送 PascalCase 参数键（`Path`、`Content`、`Target`、`Replacement` ……）或标准 ACP
`diff` 块的 agent，也就是除 opencode 自己之外的大多数 agent（PR #8，[@poppyer9](https://github.com/poppyer9)）。

#### 切模式不会再让会话卡死

在 `qwen --acp` 上选 `yolo`（或任何模式）会让会话整个冻住。qwen 把模式**声明了两遍** —— ACP 的
`modes` 和 opencode 形状的 `configOptions` 各一份 —— 而它对后者的
`session/set_config_option` **从来不回应**。桥优先用了 config option，于是请求挂住，
`session/prompt` 根本没发出去，那一轮什么也没有产生。

现在只要 agent 声明了 `modes`，就走 `session/set_mode`，config option 保留为回退。对真实 agent
实测：切到 `yolo` 后，**跑了 2 个工具调用，权限请求 0 次**。

#### 开一次没用的客户端不再留下一个会话

`oc-acp-client -- qwen --acp`，什么都不输入，Ctrl-C —— 然后 `oc-acp-client ls` 里躺着一条空会话。
预热 agent（让模型列表在第一轮之前就就绪）会真的创建 ACP 会话，而它被当成了你开过的对话。

现在 `ls` 会跳过**从未被输入过**的会话，判据是它本来就在记的时间戳：只有被接受的 prompt 才会推进。
真正用过的会话照常显示。

#### 推理强度变体跨重启保留

`Ctrl+T` → `· max` 在 Home 界面还亮着，一发 prompt 就没了；重开会话又没了。现在这个变体跟着会话走，
创建、切模型、重启都不丢（PR #11，[@poppyer9](https://github.com/poppyer9)）。

#### 真实 agent 矩阵覆盖到 11 个

`agy`、`gemini`、`copilot`、`qoder`、`kimi` 加了进来。**11 个 agent × 5 个 TUI 构建 × 3 个平台
= 165 个细胞，0 失败。**

### 其他修复

- **模式列表**会把 agent 当前真正所在的模式排在第一个，并显示它的真实名称
- **模型选择**读 agent 的 `currentModelId`，不再只看 config option
- **工具名称**按 TUI 认识的名称渲染，从 agent 发来的内容推断（跨 7 个 agent 实测）
- **`/api/project`** 带上 `sandboxes` —— 缺了它 TUI 自己的 `/open` 对话框会崩

### 移除

- **`ps` 和 `stop`** —— 它们是给常驻桥用的，那批工作在另一个分支发布
- **`/api/project` 上的 `worktree` / `expanded` / `directory`** —— 桌面端专有的字段，已发布规范里没有

### 文档

- README 列出本仓**真正驱动过的 11 个 agent**，每个都带自己的主页链接
- `docs/AGENT-CAPABILITIES.zh.md` 覆盖全部 11 个，每个都写了当初花时间才弄明白的细节

### 已知限制

- **`agy` 在 ACP 模式下无法指定模型。** 三条路都试过，没有一条可用，它跑在自己的默认模型上。
- **矩阵不评判模型名** —— 一个细胞证明的是「三轮对话 + 历史完整」，不是「模型是指定的那个」。


---

## v0.3.0

### 本次亮点

#### ACP 模式切换

`Shift+Tab` 和 `/agents` 现在会切换 agent 自身的模式（`plan`、`accept-edits`、`auto`、`yolo` 等），
而不是什么都不做。`agy acp` 启动时是 `default` 模式，过去每次工具调用都要手工批准、且无法切换；
现在可以切到 `accept-edits`。`claude`、`codex`、`opencode acp`、`gemini --acp` 也都暴露了模式。
所选模式按会话记忆，所以 `-c`、`--session` 和重开 tab 都会回到离开时的模式
（PR #4，[@poppyer9](https://github.com/poppyer9)）。

两种 ACP 形态都支持 —— `configOptions` 和旧版 `SessionModeState` —— 当 agent 两者都声明时以
`configOptions` 为准，这也正是规范指明的方向。

#### pi + pi-acp，三平台实测

[pi](https://github.com/badlogic/pi-mono) 经 [pi-acp](https://github.com/svkozak/pi-acp) 适配器
进入矩阵：**5 个 TUI 构建 × macOS 15.8.3 / Debian 12 / Windows 11，15/15 全过**。

#### 用量统计不再丢数据

`PromptResponse.usage` 是 agent 单轮的累计处理量。过去被原样发出，于是 `session.get().tokens`
总是回退到相邻两轮中较小的那个；而轮次中途的 `usage_update`（output 与 cache 置零）会把已累计的
缓存读量清零。现在改为累加。**超过上下文窗口的轮次也不再被丢弃** —— 过去这些最重的多步轮次会从
用量插件里整体消失。代价已记入文档：内置上下文表可能暂时显示超过 100%，直到下一个较小的轮次落定
（PR #5，[@poppyer9](https://github.com/poppyer9)）。

#### `@` 提到的文件可以转发了

从 TUI 的 `@` 菜单选文件或目录过去会直接 `400 attachment not supported`，还连带让首页提交显示成
“Failed to create session”。非图片的 `file://` URI 现在作为 ACP `resource_link` 转发，这是每个
agent 都必须接受的能力（PR #6，[@poppyer9](https://github.com/poppyer9)）。

#### 冷启动的 `GET /api/agent` 直接返回真实模式

过去会退回一个合成 primary agent，直到某个会话碰巧预热，导致刚启动的客户端根本看不到模式（PR #4）。

### 修复

- **恢复的会话遇到“只调工具”的回复不再转圈**：有些 agent 每轮开头先调一个内部记账工具、然后
  结束这一轮；矩阵现在把它算作一轮，而不是失败。
- **`/api/project` 与 `/api/location` 补上了 `worktree`**，opencode desktop 正是按它给会话分组的。

### 已验证

| 平台 | 门禁 | 真实 agent 矩阵 |
|---|---|---|
| macOS 15.8.3 | ✅ | 5 构建 × 8 agent |
| Debian 12 | ✅ | **40/40 PASS** |
| Windows 11 | ✅ | 39 PASS / 1 UNKNOWN |

480 个单测，0 跳过。

---

## v0.2.1

### 修复

- **恢复的会话不再一直转圈。** `session/load` 之后到达的 `usage_update`、`session_info_update`
  原来被当成对话输出，开启了一个永远不会关闭的 turn。现在只有真正的 agent 输出才会开启
  （PR #3，作者 [@poppyer9](https://github.com/poppyer9)）。
- **模型列表在真正就绪时才播报。** `session/load` 还在进行时，`/api/model` 可能仍回
  `acp/default` 占位；现在每一条能产生 catalog 的路径之后都会播报一次。
- **`/api/command` 不再重放目录里每一个记着的会话**来发现 agent 的斜杠命令 —— 只启动一个。
- **重放的历史保留工具结果**：失败与被取消的历史调用渲染成错误，重放的思考带上了时间，
  不再转圈。

---

## v0.2.0

### 本次亮点

#### Windows 上可以用了

1. **启动规则统一到一处**：`.mjs` / `.cmd` / `.bat` 脚本文件、经 `PATHEXT` 解析的裸命令名、
   镜像按原样使用。`agent command not found: node` 就是 `PATHEXT` 那一环缺失；`spawn EFTYPE`
   是把脚本文件直接交给 `spawn` 的结果。
2. **`pnpm verify:win`**：同一套门禁的 Windows 入口 —— 类型检查、单测、e2e smoke、协议往返。
3. **修掉 Windows 上 9 个单测失败、2 个 JSON 转义断言，以及 `--help` 丢掉整段转发旗标**
   （opencode 在 Windows 上回的是 CRLF，而 npm 把它装成 `.cmd`，`execFileSync` 起不来）。

#### 换用官方 ACP SDK

1. **不再手写 wire 协议** —— 改用 `@agentclientprotocol/sdk`。
2. **每一帧都对照官方 schema 校验**（`tests/acp-schema.test.ts`），拼错字段在测试里就失败，
   而不是等到第一个真实 agent。

#### 思考与推理档位接通了

1. **`/thinking` 的 `model.variant` 现在会转发到 agent 的 effort 选项。**
2. **agent 报上来的 effort 选项会出现在选择器里。**
3. ★ 这条值得记下来，因为它花了一天：**dsh 官方 `acp` profile 把这个选项叫
   `reasoning_effort`**，不是 `effort`。

#### 修复了连按 Esc 无法暂停当前 turn 的 bug

连按两下 Esc 过去之后 spinner 还在转。根因是一条带空 `content: []` 的
`session.tool.failed`：v2.3+ 的客户端会重写 tool content，遇到空数组直接抛异常，把它后面的
中断事件一起吞掉了。

#### 会话历史与恢复

1. **恢复的会话保留历史时间戳**（PR #2，作者
   [@poppyer9](https://github.com/poppyer9)）—— 旧会话不再全堆在「Today」。
2. **恢复后模型列表也会刷新**，从卡片到输入框底部全部一致。
3. **不再把 agent 自己的私有会话导入成 `ses_acp_…` 幽灵 tab。**

#### 结束时的词标与 logo 美化

词标补齐了它一直缺的四个字母（`a`、`i`、`l`、`t`），项目也有了 `logo.png` / `logo.svg` ——
由同一张字形表生成（`scripts/make-logo.py`）。

#### 新增 `agy acp` 与 `gemini --acp` 的真实 agent 验证

矩阵从五个 agent 扩到七个。

### 已验证

| 平台 | 门禁 | 真实 agent 矩阵 |
|---|---|---|
| macOS | ✅ | 34 passed / 1 blocked |
| Linux (Debian 12) | ✅ | 30 passed / 5 blocked |
| Windows 11 | ✅ | 30 passed / 5 blocked |

矩阵是 **5 个 TUI 版本 × 7 个 agent**（`opencode acp`、`claude`、`codex`、`qwen`、`dsh`、
`agy`、`gemini`），每个格子跑 3 轮真实对话。

- **`agy acp`** 三个平台全部通过。
- **`gemini --acp`** 的格子全部 BLOCKED，原因在 gemini-cli 自身：网关把 `topK` 上限定在 40，
  而它内建的 `chat-base` 预设硬编码 64；文档给的 `customAliases` 绕过办法**在 CLI 模式有效、
  在 ACP 模式被忽略** —— bundle 只把 alias 的名字收进 `validModels`，从不应用 alias 的配置。
  详见 [docs/AGENT-CAPABILITIES.zh.md](docs/AGENT-CAPABILITIES.zh.md)。

### 升级说明

- **无破坏性变更。** `~/.opencode-acp-client/sessions.json` 的 schema 未变；环境变量仍然只有
  `OPENCODE_BIN` 与 `OPENCODE_ACP_CLIENT_*` —— **没有别名**。

---

## v0.1.0

首个发布版本：用 opencode v2 的 TUI 驱动任意 ACP agent，每个 agent 程序一条 ACP 连接、会话在其上复用。
