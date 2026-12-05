# 常用 ACP agent 的能力缺失 → 在本项目里掉什么功能

> English: [AGENT-CAPABILITIES.md](AGENT-CAPABILITIES.md)

> 本文件只记录**实测的 agent 能力**，以及它在本项目（`oc-acp-client`）里造成的**用户可见后果**。
> 通用降级规则见 [ACP-COMPAT.md](ACP-COMPAT.md)；协议方法清单见 [ACP-MATRIX.md](ACP-MATRIX.md)；
> 会话机制（双 id、恢复链路，以及「失败的 load 绝不新建」）见 [SESSION-LIFECYCLE.zh.md](SESSION-LIFECYCLE.zh.md)。

## 0. 怎么读（证据等级）

| 级别 | 含义 |
|---|---|
| **①** | **本仓实测**：在开发机上直接起该 agent、发 `initialize`，读回 `agentCapabilities` |
| **②** | **发布源码**：读该 agent 发布的源码（本机有 checkout / 解包） |
| **③** | **调研记录**：只有外部调研写过，**本仓没复核** |

没写证据的格子是 **①**。**能力位是协商结果，不是常量**——agent 升级就会变，读完这张表要重新测一次。

## 0.5 认 agent 看 `agentInfo`，不要看 profile 名

dsh 的 ACP 入口是内置 ACP app（`@deepseek-ai/dsh-acp-app`），命令行上是 `dsh --profile acp`。
profile 名可以被改、被删、被指向别的实现。**判据是 `initialize` 回来的 `agentInfo`
（name + version）与 `agentCapabilities`**，不是命令行里的 profile 名。

| agent（身份） | 包 / 来源 | `agentInfo` | 端到端充分度 |
|---|---|---|---|
| dsh 官方 ACP | `@deepseek-ai/dsh-acp-app` | 名称与版本由 agent 自己报，以 `initialize` 回包为准 | ✅ 多次 `e2e:dsh-acp` 全流程 |
| opencode | 官方 `opencode acp` 子命令 | `OpenCode 2.0.32` | 🟡 初始化、TUI 探针、录帧已做；真实模型端到端待补 |
| claude | `@agentclientprotocol/claude-agent-acp` | `0.93.0`（title: Claude Agent） | ⬜ **仅 initialize**，端到端待补（位置保留） |
| codex | `@agentclientprotocol/codex-acp` | `2.2.2`（title: Codex） | ⬜ **仅 initialize**，端到端待补（位置保留） |

## 1. 总表（实测）

### 1.0 覆盖到的 13 个 agent

| agent | 命令 | 谁跑过它 | 深度 |
|---|---|---|---|
| dsh 官方 ACP | `dsh --profile acp` | `e2e:dsh-acp` + `e2e:matrix` | ✅ 全流程，反复跑 |
| opencode | `opencode acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 端到端，多 TUI 版本 |
| agy（Antigravity）| `agy acp` | `e2e:matrix` | ✅ macOS；Linux 卡在 agent 内部 |
| qwen-code | `qwen --acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 端到端，3 平台 |
| codex | `@agentclientprotocol/codex-acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 端到端 |
| claude | `@agentclientprotocol/claude-agent-acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 端到端 |
| pi | `pi-acp` | `e2e:matrix` | ✅ 3 平台全过 |
| gemini | `gemini --acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 端到端（需 settings 文件）|
| copilot | `copilot --acp` | `e2e:matrix` | ✅ 端到端 |
| qoder（国内版）| `qoderclicn --acp` | `e2e:matrix` | ✅ 端到端 |
| kimi | `kimi acp` | `e2e:matrix` | ✅ 端到端（有上游轮次 bug，见 2.11）|
| Hermes Agent | `hermes acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 三轮对话（2026-12-02）|
| Kiro CLI | `kiro-cli acp` | `e2e:matrix`、`e2e-agent-matrix` | ✅ 三轮对话（2026-12-02）|

下面那张能力表只覆盖**逐个读过 `initialize` 回包**的前四个 —— 其余九个的原始回包没有逐字段记录，
所以**不在这里填格子**，免得把"跑通了"写成"读过每一项能力"。

### 1.1 能力表

| 能力 | dsh 官方 ACP | opencode acp | claude-agent-acp | codex-acp |
|---|---|---|---|---|
| `loadSession`（恢复时**回放历史**） | **✗** | ✓ | ✓（①，E2E 待补） | ✓（①，E2E 待补） |
| `sessionCapabilities.resume` | ✓ | ✓ | ✓ | ✓ |
| `sessionCapabilities.list`（发现旧会话 / 取标题） | ✓ | ✓ | ✓ | ✓ |
| `sessionCapabilities.close` | ✓ | ✓ | ✓ | ✓ |
| `sessionCapabilities.delete` | **✗** | ✓ | ✓ | ✓ |
| `sessionCapabilities.fork` | ✗ | ✓ | ✓ | ✓ |
| `sessionCapabilities.additionalDirectories` | ✗ | ✓ | ✓ | ✓ |
| `promptCapabilities.image` | **✗（显式 false）** | ✓ | ✓ | ✓ |
| `promptCapabilities.embeddedContext` | **✗（显式 false）** | ✓ | ✓ | ✓ |
| `session/set_config_option`（切模型） | ✓ | ✓ | ✓ | ✓ |
| `session_info_update`（agent 主动改标题） | **✗（实测 0 次）** | **✗（② 源码）** | ✓（③） | ✓（③） |
| `session/list` 条目带 `title` | **✗（条目无 title）** | ✓（② `withTimestampedFallback`） | 未确认 | 未确认 |
| 认证方法 | 无（`authMethods: []`） | `opencode auth login` | `auth.logout`（登录走自己的渠道） | `api-key` / `chat-gpt` |

一句话：**dsh 官方 ACP 缺三大件（`loadSession`、图片、标题）**；opencode v2 的能力面最全。
claude / codex 的**初始化**能力已读回，但端到端（真回合、TUI、恢复）尚未充分验证——位置保留。

## 2. 逐个 agent：在本项目里掉什么

### 2.1 dsh 官方 ACP（`@deepseek-ai/dsh-acp-app`）

```bash
oc-acp-client -- dsh --profile acp      # profile 名只是本机示例
```

| 缺的能力 | 在本项目里的表现 |
|---|---|
| `loadSession` | **恢复成功但没有历史**：`-s` 走 `session/resume`（重连同一会话、不重放），tab **保留真名**（无标记），会话区多一条 `◈ Notice`：**`Resumed without showing history: this agent "<agent command>" has no session/load capability`**。上下文是否还在**不保证**：同一 profile 实测两种都有（换模型后一次记得、一次不记得）。 |
| 标题面 | 不推 `session_info_update`，`session/list` 条目也没有 `title` → 标题只能用**第一条 prompt 派生**（会写进映射表，所以恢复后仍是真名；没有 prompt 时是目录名）。 |
| `promptCapabilities.image` / `embeddedContext` | 带图/带嵌入上下文的 prompt，那些块**被丢掉并记日志**，文本照常发送。 |
| `sessionCapabilities.delete` | TUI 的删除只能删本地（映射表条目 + tab）；**agent 侧会话还在**。桥会在后台尝试一次 `session/delete`，这个 agent 甚至可能不答，超时后记 `agent could not release <id>`。 |
| fork / additionalDirectories | 没有；本桥也不宣告这些，用户看不到。 |

### 2.2 opencode acp

```bash
oc-acp-client -- opencode acp
```

| 能力 | 在本项目里的表现 |
|---|---|
| `loadSession` ✓ | **恢复 = 回放历史**，看得到原来的对话——与 dsh 官方 `acp` 的体验相反。 |
| `session/list` 带 title ✓ | 标题取 list 的 `title`（`applyBackendTitle`），即使 agent 不推 `session_info_update`。 |
| image / embeddedContext ✓ | 附件与嵌入上下文可用。 |
| delete / fork / close ✓ | 删除会真的删到 agent 侧（fork 仍受本桥不调用 unstable 方法的限制）。 |
| usage | **只发 prompt 结果里的 unstable `usage`**，不发 `usage_update`；桥两边都读（见 ACP-MATRIX §4）。 |

坑（agent 侧，不是桥）：`opencode acp` 子命令**自身没有 provider 凭证**，`opencode auth login`
没做过时回合会失败；错误会如实上屏。

### 2.3 claude-agent-acp（位置保留，端到端待补）

```bash
oc-acp-client -- npx -y @agentclientprotocol/claude-agent-acp
```

- 目前只有 **initialize 实测**（`agentInfo 0.93.0`）：`loadSession` / `resume` / `list` / `close` /
  `delete` / `fork` / `additionalDirectories` / `systemPrompt` / `image` / `embeddedContext` /
  `auth.logout` / `mcp http+sse` 都宣告了。
- 标题：调研记录说会推 `session_info_update`（③，本仓未复核）。
- **端到端（真回合、TUI、恢复）未充分验证**：以上结论只说明"它宣告了"，不说明"在本项目里走得通"。
  待补的验收：`AGENT="npx -y @agentclientprotocol/claude-agent-acp" bash scripts/e2e-real-agent.sh`
  与一次真 TUI 回合。

### 2.4 codex-acp（位置保留，端到端待补）

```bash
oc-acp-client -- npx -y @agentclientprotocol/codex-acp
```

- initialize 实测（`agentInfo 2.2.2`）：能力同样齐全（还多一个 `subagents` 变体）；
  `current_mode_update` **故意不发**（改用 `config_option_update`）——本桥两者都处理，无影响。
- 认证：`api-key` 与 `chat-gpt` 两种。
- **端到端未充分验证**（同上）。待补：`AGENT="npx -y @agentclientprotocol/codex-acp" ...`
  加一次真 TUI 回合。

### 2.5 `agy acp`（Antigravity）：macOS 可以，Linux 卡在 agent 内部

`agy acp` 在 **macOS** 上能跑完 3 轮对话（5 个 TUI 版本 5/5，`gemini-3.1-pro-low`）。
它需要三个指向 gateway 的变量 —— `NO_PROXY`、`GOOGLE_GEMINI_BASE_URL=<host>/antigravity`、
36 位的 `GEMINI_API_KEY` —— **外加 `~/.gemini/antigravity-cli/settings.json` 里的
`modelProvider: "gemini"`**。缺了 settings 里那一项，它会去连 Google，然后在 `session/new` 上回
`Authentication required`。

**Linux 上也能跑，5/5** —— 但前提是请求**串行**。`agy` 会**并发**处理 `initialize` 与
`session/new`（日志里 `ACP Request received: session/new` 先于 `initialize` 把后端启动完就出现），
而后端还在 boot 时到达的 `session/new` 会被取消：日志先 `Booting backend`，随后
`failed to create conversation: canceled: context canceled`。所以**把两帧 JSON 一次性灌进 stdin 的
手写探针能复现一个桥永远不会触发的失败** —— `AcpClient` 会 `await initialize()` 之后才
`newSession()`。实测：同一支探针改成等 boot 日志出现后再发 `session/new`，返回的 `{"id":2}` 与 macOS
一模一样。

Linux 上它同样需要 `~/.gemini/antigravity-cli/settings.json`（`modelProvider: "gemini"`），以及一个
**真的提供 `/antigravity` 的 gateway** —— 那台 Linux 上的网关（同一端口）就是
（`/v1/models` 与 `/antigravity` 都应答）。⚠️ 探错端口时 `/antigravity` 返回 404 而 `/v1/models`
仍返回 200，看起来像「这代理没有 antigravity」，其实只是端口不对。

### 2.7 `pi-acp`（pi coding agent）—— 三个平台全过

`pi-acp`（0.0.35）是 `pi`（`@earendil-works/pi-coding-agent`，1.6.1）的 ACP 适配器：它拉起
`pi --mode rpc`，在两者之间转发请求与事件。它声明 `loadSession: true`、
`promptCapabilities.image`、`sessionCapabilities {list, delete}`，会话通过
`~/.pi/pi-acp/session-map.json` 重挂。

用 `pnpm e2e:matrix --agents pi` 实测 —— **5 个 TUI 构建 × 3 平台，15/15 全 PASS**，每个细胞都
报出真实目录 `<provider>/<model>`（走内网代理），3 轮对话、历史完整：
macOS 15.8.3、Debian 12、Windows 11。

**有两个设置决定这个“通过”有没有意义。** 都在 `~/.pi/agent/settings.json`：

```json
{
  "quietStartup": true,
  "defaultProvider": "<provider>",
  "defaultModel": "deepseek-v4-flash"
}
```

- **`quietStartup: true` 不是美化项。** 没有它，`pi-acp` 会把 pi 的启动横幅 —— 版本号加上每个
  已装 skill 一行 —— 当成第一轮的文本发出来。在这台机器上是 **27 条 `SKILL.md` 路径**。于是
  一个只看“有没有文本”的细胞会 **PASS**，同时引用了一堆没人问的路径；矩阵是**读了答案而不是
  数了答案**之后才发现的。
- **`defaultProvider` 和 `defaultModel` 是两个字段。** `defaultModel` 是裸模型 id，不是
  `provider/model`。写成 `"defaultModel": "<provider>/<model>"` 时，ACP 的 `model`
  configOption 仍停在内置默认值（`anthropic/claude-opus-5-5`），于是在没有 Anthropic 凭据的
  机器上每个细胞都四秒内失败、既无文本也无工具调用 —— 而同一台机器上
  `pi -p … --model <provider>/<model>` 却是通的，这会让它看起来像适配器的 bug。

provider 本身就是 `~/.pi/agent/models.json` 里一条普通的 OpenAI 兼容项：

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "<provider>": {
      "baseUrl": "http://<gateway>/v1",
      "api": "openai-completions",
      "apiKey": "<key>",
      "models": [{ "id": "deepseek-v4-flash" }]
    }
  }
}
```

⚠️ `pi` 把自己的会话写在 `~/.pi/agent/sessions/` 下；跑完真实 agent 测试后，按 dsh 的方式归档。

### 2.6 `gemini --acp`（gemini-cli）：能跑，但**必须有 settings 文件**

★ **只要 `~/.gemini/settings.json` 就位，`gemini --acp` 在三个平台上全过。**
这个文件不是可选的：缺了它，agent 会用内置 `chat-base` 预设发出 `topK: 64`，而把 `topK`
上限定在 40 的网关回：

    body field generationConfig.topK must less than or equal 40

解法是一条 `customAliases`，用它的 `generateContentConfig` 覆盖：

```json
{
  "security": { "auth": { "selectedType": "gemini-api-key" } },
  "model": { "name": "cm-gemini" },
  "modelConfigs": {
    "customAliases": {
      "cm-gemini": {
        "extends": "chat-base-3",
        "modelConfig": {
          "model": "gemini-3.1-pro",
          "generateContentConfig": { "topK": 40 }
        }
      }
    }
  }
}
```

实测：每平台跑一次 `pnpm e2e:matrix --tui 2.4.1 --agents gemini`。

| 平台 | gemini-cli | `~/.gemini/settings.json` | 结果 |
|---|---|---|---|
| macOS 15.8.3 | 0.71.1 | 有 | **PASS** |
| Debian 12 | 0.70.0 | 有（本次运行里写的）| **PASS** |
| Windows 11 | 0.71.1 | 有（本次运行里写的）| **PASS** |
| Windows 11 | 0.71.1 | **没有** | BLOCKED，就是上面那个 `topK` 400 |

**以后 gemini 的细胞报 BLOCKED，第一件事就是查这个文件。** 它属于 agent 自己的配置，不是桥的问题：
桥只按 ACP 的定义发 `session/set_config_option`，请求体里放什么由 agent 决定。

★ 一条值得记下的更正：本页早先写着“ACP 路径**忽略** `customAliases`、只用内置预设”。那是错的 ——
它是从 bundle 里一段“遍历 `customAliases` 收集合法模型**名字**”的代码推断出来的，那是另一个用途。
alias 在 ACP 下**确实生效**；之前的失败是 Linux/Windows 缺文件、macOS 那边是别的原因。

#### “约 20% 不稳定”是我们自己测试的两个错误，不是这个 agent

有一段时间 gemini 的细胞大约每四次失败一次 —— 三个平台都是同样的比例，同一个 TUI 构建
有时过、有时不过。看起来像启动竞态，后来又像是网关把 `topK` 丢了。**两个判断都错了。**

ACP 帧显示的真实情况是：gemini-cli **每轮开头会先调一个内部记账工具**
（`update_tactical_intent`、`update_topic`），而**有些时候它调完就结束这一轮，从没发过
`agent_message_chunk`**。这一轮跑了，工具执行了，行完成了（`time.completed` 有值、
有一个 `tool` part、但没有文本）。

然后 `scripts/e2e-matrix-real.mjs` 里的两件事把它变成了红色格子：

1. **提示有歧义。** `"In one short sentence: what is a protocol?"` 大约四分之一的概率被读成
   一条关于会话本身的指令 —— 模型拿这个问题去调了 `update_topic`。现在改成让它复述一个词。
2. **判据只把文本算作输出。** `text` 为空就判 `FAIL`，哪怕工具真的跑过。现在 `rows()` 带上了
   `tools` 计数：第 1 轮**有文本或有工具调用**都算过；第 2/3 轮的存在意义是证明记忆，模型
   什么都没说时报 `UNKNOWN` 而不是 `FAIL`。

两处都改完后实测：**10 次，9 PASS / 1 UNKNOWN / 0 FAIL**（改前 6 PASS / 2 FAIL）。

★ 这条经验可以推广：一个细胞**时好时坏**、而且**改了不相干的东西就好了**，那大概率是
**测试**的问题，不是 agent 的。先读 ACP 帧再怀疑链路 —— 线上的 `tool_call` 帧把发生的事
说得清清楚楚，而那份失败日志（只有 HTTP 轮询记录）什么都没说。

★ 每个平台还需要：给网关主机配 `NO_PROXY`、`GOOGLE_GEMINI_BASE_URL` 指向
`<gateway>/antigravity`、36 位的 `GEMINI_API_KEY`，以及无头运行时加
`GEMINI_CLI_TRUST_WORKSPACE=true` —— 否则 agent 会拒绝一个不受信任的目录。

### 2.8 `qwen --acp`（qwen-code）

`qwen` 自带 ACP 入口，不需要适配器包。**启动时先往 stderr 打一段噪声**（版本、配置加载），
然后才开始说 JSON-RPC —— 桥只读 stdout，所以这不影响协议。

**实测**（`e2e:matrix`，5 个 TUI 构建 × 3 平台）：全部 PASS，每个细胞都报出真实模型
`acp/qwen4-max`，3 轮对话、历史完整。

★ 一个已经踩过的坑：矩阵早期版本取 agent 命令时**把 `--acp` 丢了**，于是 qwen 以普通 CLI
启动、从不说 ACP，每个细胞都超时等 `initialize`（实测每格挂 117–119 秒）——看起来像“agent 很慢”，
实际是**参数丢了**。`discoverAgents` 现在明确把 caller 的 flags 透传。

### 2.9 `copilot --acp`（GitHub Copilot CLI）

BYOK 走的是**旧的 `COPILOT_PROVIDER_*` 环境变量**（见 `copilot help providers-env`），
**不是** `~/.copilot/providers.json`：在没有 individual-model 权限的账号上，文件那条路会答
`only Copilot Fusion mode is available on your plan`，而环境变量这条路可用，且**不需要 GitHub 登录**。

四个变量从矩阵启动时的环境里读，所以**脚本里没有任何凭据**。

**实测**：`e2e:matrix` 覆盖，端到端 PASS。

### 2.10 `qoderclicn --acp`（Qoder CLI，国内版）

国内 `qoderclicn` 和国际 `qodercli` 是**两个产品、两套账号**：CN token 会被国际版拒绝，
反之亦然；CN 的配置在 `~/.qoder-cn/`。

★ 认证只要一个变量、不用浏览器。但 **BYOK 模型必须写在 `~/.qoder-cn/settings.json` 的顶层**
（`providers` + `model`）—— 二进制自己的 schema 里那个 `modelConfigs` 块**单独写不生效**。

**实测**：`e2e:matrix` 覆盖，端到端 PASS。

### 2.11 `kimi acp`（Kimi Code CLI）

`kimi acp` 是官方文档里的 ACP 入口。provider 放在 `~/.kimi-code/config.toml`：
`[providers.<name>]` 里 `type = "openai"`，`api_key_env` 指定**环境变量名**，所以 key 不必写进文件。

★ 安装器把二进制放进 `~/.kimi-code/bin`，并且加到 **`.bashrc` 而不是 PATH** —— GUI 或脚本
继承的环境里可能找不到它，矩阵因此直接调命令。

★ **已知的上游 bug**：kimi 自己发起的轮次（autonomous turn）不发 `session/update`，这期间发进去
的 prompt 会被立刻以空 `end_turn` 答复。上游 issue 与两个未合并的修复 PR 记在
[docs/KNOWN-ISSUES.zh.md](KNOWN-ISSUES.zh.md)；**不是本桥的问题，桥只是把 ACP 上收到的原样转出**。

**实测**：`e2e:matrix` 覆盖，端到端 PASS。

### 2.12 `hermes acp`（Hermes Agent，Nous Research）

`hermes acp` 是官方 ACP stdio server（日志走 stderr，stdout 只走 JSON-RPC）。provider 与 model
来自 agent 自己的 `~/.hermes/config.yaml`（`model.provider: custom`、`base_url`、`default`、
`api_key`）或 `hermes model`，不是命令行参数，也不由本桥注入：`hermes acp` 只接受
`--version` / `--check` / `--setup`。

★ ACP 入口会**自动拉起 Hermes 的 gateway daemon**（同一个 `HERMES_HOME`，空闲自退），所以第一轮
包含 daemon 启动时间；daemon 与 `hermes acp` 这个 viewer 是两个进程。若它活过了测试，
用 `hermes gateway stop --all --yes`（限定该 home）停掉。

★ 用 `uv sync --extra acp` 装的源码 checkout，需要先跑一次 **`hermes pm repair`**，否则 daemon
起不来（报 "no dependency environment is committed for this install"）；官方安装脚本已经处理过。

**实测（2026-12-02）**：通过桥跑通三轮（`e2e:real-conversation`），历史完整，每一行都记录真实模型
`custom:deepseek-v4-pro`（由 `~/.hermes/config.yaml` 里配置的 OpenAI 兼容端点提供）。

★ **可私有安装**：`OAC_VERIFY_INSTALLER_AGENTS=hermes bash scripts/verify-provision.sh`
会把固定版本的 Hermes 源码克隆到缓存并同步 ACP extra（需要 `uv`）；`verify-run.sh` 用同一个环境变量
运行它。若没有私有安装，除非显式 `OAC_VERIFY_ALLOW_GLOBAL=1`，否则该 cell 跳过；无论哪种方式，矩阵
都给它一个一次性的 `HERMES_HOME`，只把操作者的 config 链接进去，所以测试不会写真实的 `~/.hermes` 状态。

### 2.13 `kiro-cli acp`（Kiro CLI，AWS）

`kiro-cli acp` 是文档里的 ACP 入口（stdout 走 JSON-RPC）。它复用 CLI 自己的登录态：
`kiro-cli login`（浏览器；本次用 GitHub device flow）或 headless Pro 订阅的 `KIRO_API_KEY`。
`kiro-cli whoami --format json` 是鉴权检查——`{"account":null}` 就是没登录。

★ 未登录的 `kiro-cli acp` 可能**卡在 `initialize`** 而不是返回鉴权错误，所以"超时"不能证明是桥的
bug；先看 `whoami`。

★ 它接受 `--agent` / `--model` / `--agent-engine`；本桥不发 `session/set_model`
（AGENTS.md 规则 6），所以细胞拿到的是 CLI 默认模型（Auto）。免费 license 的模型选择有限；
验收标准是一轮真实对话，不是模型目录大小。

★ `KIRO_HOME` 会搬走 settings/agents/sessions，但**不动凭证库**（仍在
`~/.local/share/kiro-cli`），所以矩阵把它指到一次性工作目录，既复用操作者的登录，又不会把测试
session 写进他的存储。

**实测（2026-12-02）**：通过桥跑通三轮，历史完整，模型记录为 `deepseek-3.2`。

★ **可私有安装**：`OAC_VERIFY_INSTALLER_AGENTS=kiro bash scripts/verify-provision.sh`
用假的 `HOME` 跑官方安装器（它唯一支持的 relocation 方式；有 `python3` 时 provisioner 会用并行
分段下载那个 142 MB 的 zip，因为 CDN 会卡住单连接；安装器仍会校验 manifest 的 SHA-256），
`verify-run.sh` 用同一个环境变量运行。
若没有私有安装，除非显式 `OAC_VERIFY_ALLOW_GLOBAL=1`，否则该 cell 跳过。无论哪种方式，runner 都把
登录存储链接到 `<XDG_DATA_HOME>/kiro-cli`（引用，不是拷贝），矩阵再把 `KIRO_HOME` 指向一次性工作区，
所以不碰操作者的 session。

## 3. 通用映射：缺一个能力，用户看到什么

| agent 缺 | 仍然可用 | 现成例子 |
|---|---|---|
| `session/load` | 恢复成功（同一会话，上下文**可能**继续） | dsh 官方 ACP |
| `resume` 也没有 | 会话照常能新建 | 假 agent 夹具 |
| 标题面（`session_info_update` 与 list 的 `title`） | 会话照常 | dsh 官方 ACP |
| `promptCapabilities.image` | 文本 prompt | dsh 官方 ACP |
| `promptCapabilities.embeddedContext` | 文本 prompt | dsh 官方 ACP |
| `sessionCapabilities.delete` | 本地删掉 tab | dsh 官方 ACP |
| `sessionCapabilities.close` | 会话可用 | 未测到 |
| `sessionCapabilities.list` | 会话可用 | 假 agent |
| `session/set_config_option` | 默认模型 | 未测到 |

## 4. 自己复核（一行命令，不改代码）

```bash
# 把 <agent 命令> 换成上表任意一个，读回 agentCapabilities
python3 - <<'PY'
import json, subprocess
cmd = ["dsh", "--profile", "acp"]          # 例：["opencode", "acp"]
p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     stderr=subprocess.DEVNULL, text=True, cwd="/tmp")
p.stdin.write(json.dumps({"jsonrpc":"2.0","id":1,"method":"initialize",
                          "params":{"protocolVersion":1,"clientCapabilities":{}}}) + "\n")
p.stdin.flush()
print(json.dumps(json.loads(p.stdout.readline()), indent=2, ensure_ascii=False))
p.kill()
PY
```

读 `result.agentInfo` 与 `result.agentCapabilities`：`loadSession` / `promptCapabilities` /
`sessionCapabilities`。**先看 `agentInfo` 确认身份**，再下结论——profile 名不可靠。

端到端层面（真终端、真回合、按屏幕断言）用：

```bash
bash scripts/e2e-agent-matrix.sh     # 八个 agent 的完整回合矩阵，agent 自己的凭证问题记为 BLOCKED
```

★ 本桥的日志里 `[acp] initialized: {…}` 那行是**能力矩阵的 ground truth**——排查"某个功能没反应"先看它，
不要靠猜，也不要靠 grep 别的项目的源码。

## 5. 私有安装 + BYOK：不碰机器上的全局环境跑矩阵

平时矩阵直接用机器上已装的 agent。做一次性检查没问题，但两件事会混在一起：**是桥坏了，还是这台机器缺东西？** 以及 **这次测试有没有改动操作者的环境？** 把 agent 全部挡在全局命名空间之外、让矩阵指向私有 wrapper，这两个问题就都消失了。

```bash
mkdir -p ~/oc-private/{bin,hermes}                       # 每个需要的 agent 一个目录
npm i --prefix ~/oc-private/hermes hermes-agent          # 不是 `-g`：全局前缀里什么都不装
printf '#!/bin/sh\nexec "%s/oc-private/hermes/node_modules/.bin/hermes" "$@"\n' "$HOME" > ~/oc-private/bin/hermes
chmod +x ~/oc-private/bin/hermes
# ……每个 agent 一个 wrapper，名字与矩阵期望的完全一致（`hermes`、`kimi`、`kiro-cli` …）

PATH="$HOME/oc-private/bin:$PATH" \
OAC_VERIFY_BIN="$HOME/oc-private/bin" OAC_VERIFY_ALLOW_GLOBAL=1 \
node scripts/e2e-matrix-real.mjs --tui <version>
```

`OAC_VERIFY_BIN` 是本次运行的 wrapper 目录：在那里找到的 agent 视为"已私有安装"。`OAC_VERIFY_ALLOW_GLOBAL=1` 让已在 PATH 上的 agent（TUI 本身，以及你**有意**装的）也参与；去掉它，这次运行就**只**跑私有 wrapper。

### 5.1 每个 agent 的前置条件（2026-12-06 实测）

下表每一行都曾被误读成"桥坏了"，其实都不是。

| agent | 前置条件 | 缺失时的现象 |
|---|---|---|
| `copilot` | **GitHub CLI 且已登录**：它的 ACP 凭据来源是 `gh auth token` | `Authentication required` —— **哪怕刚 `copilot login` 过**。Windows：`winget install --id GitHub.cli -e` 再 `gh auth login`；被拉起的桥也要能在 PATH 上看到它 |
| `kiro`（Windows）| **VC++ 2015-2022 x64 运行库** | 二进制以 `0xC0000135`（`STATUS_DLL_NOT_FOUND`）退出，且**一个字都不输出** —— `--version`、`acp`、`login` 全都"静默"，极易误判成"登录没反应" |
| `kiro`（任何平台）| 该机**自己的**登录，或它的 API key 环境变量 | `Authentication required. Not logged in.` |
| `hermes` | 配置在 `~/.hermes`（POSIX）或 `%LOCALAPPDATA%\hermes`（Windows），且 provider 的 base URL **从该机可达** | 第一轮 `Internal error`，而同一条命令手工跑却正常 |
| `kimi` | 装在 `~/.kimi-code/bin`，安装器只写进 shell rc，**被拉起的桥看不到**；它的配置只写 key 变量名 | `agent not found: kimi acp (ENOENT) — is it installed and on PATH?` |
| `agy`、`gemini`、`copilot` | **BYOK**：运行前导出 `ACP_E2E_GATEWAY` + `ACP_E2E_KEY` | 这些 cell 会带着 agent 自己的凭据错误报 `BLOCKED` —— 形状正确，但掩盖了**桥**是否可用 |

★ **BYOK 才是矩阵的意义**：设了 `ACP_E2E_GATEWAY` 与 `ACP_E2E_KEY`，矩阵会自己注入 provider 环境（Gemini 家族用 `GOOGLE_GEMINI_*`，Copilot 用 `COPILOT_PROVIDER_*`），这些 agent 就能不经浏览器登录地验证桥。**不设时矩阵不给任何默认值**，cell 就该 BLOCKED —— 这恰恰是"照文档装完的用户能不能用"的诚实回答。

★★ **绝不要把某个 agent 的登录态在机器之间复制。** 血的教训：把某 provider 的身份目录拷到第二台机器后，它把这判定为异常活动并**临时封禁了该用户 ID**，而原机器仍然正常。每台机器各自登录（`<agent> login --use-device-flow`），或改用该 agent 的 API key 变量。

### 5.2 绿了的矩阵长什么样

| 平台 | TUI | 结果 |
|---|---|---|
| Linux | 2.4.2 | **13 / 13 PASS** |
| Windows | 2.1.4 | **13 / 13 PASS**（补齐上面的前置条件之后）|
| macOS | 2.4.1 | **12 / 13** —— 差的那格是上面那条 provider 侧封禁，不是桥 |

每个 PASS 都表示该 cell 跑了**三轮真实对话**、历史完整、模型不是占位；agent 列表由矩阵自己发现，不是硬编码子集。
