# opencode-local-proxy

给小工具、网页工具用的 **本地 OpenCode API 代理**。

工具只需要拿一个本地签发的工具 key；代理负责：

1. 把工具 key 换成你的 OpenCode Go（或 Console 按量付费）API key；
2. 自动补上 OpenCode 现在强制要求的 `x-opencode-session` 请求头；
3. 把 OpenAI / Anthropic / Gemini 兼容请求转发到 `opencode.ai`，SSE 流式原样透传。

```
小工具 ──(工具 key, 可选会话提示)──▶ 本代理 ──(OpenCode key + x-opencode-session)──▶ opencode.ai/inference/go
```

## 为什么需要它

OpenCode Go 在 2026 年 9 月之后要求每个请求携带 `x-opencode-session`，否则直接返回：

```json
HTTP 400
{"type":"error","error":{"type":"MissingSessionID","message":"Request is missing x-opencode-session and cannot be routed efficiently."}}
```

这个头用于把同一段对话路由到同一后端并复用 prompt 缓存。很多小工具、网页工具、SDK 不会发这个头，或者每次请求随机生成一个值——前者直接被拒，后者虽然能过检查，但每次都是新会话，缓存和路由优化全部失效。

本代理的兜底策略：**没有会话头时，按工具 key 生成一个稳定的 `ses_...`**；工具能提供会话提示时优先用提示，让不同对话分开。

## 快速开始

运行构建产物需要 Node.js >= 20.19；直接运行 TypeScript 源码需要 Node.js >= 24。包管理器使用 pnpm 12.29（`package.json` 的 `packageManager` 已锁定版本）。运行依赖只有 `ink` 和 `react`（终端状态面板用）；`typescript`、`@types/node`、`@types/react`、`@biomejs/biome` 是 devDependencies。

```powershell
pnpm install      # 安装运行与开发依赖

# 1. 编译到 dist/
pnpm build

# 2. 创建配置
node dist/cli.js init

# 3. 提供上游 OpenCode key（三选一）
$env:OPENCODE_API_KEY = 'oc_sk_...'
# 或者复制 .env.example 为 .env，写入 OPENCODE_API_KEY=oc_sk_...
# 或者编辑 config.json 的 upstream.apiKey

# 4. 给每个工具签发一个本地 key
node dist/cli.js key add my-web-tool

# 5. 启动代理
pnpm start
```

开发时也可以跳过构建，直接运行 TypeScript 源码：`pnpm dev`（或 `node src/cli.ts serve`，需要 Node 24+）。

在有 TTY 的终端里，`pnpm start` / `pnpm dev` 默认显示 Ink 实时状态面板；非 TTY（管道、CI）会自动回退为请求日志；`--no-dashboard` 可强制日志模式。

启动后会打印：

```text
opencode-local-proxy 0.1.0
  配置   D:\mine\workspace\opencode-local-proxy\config.json
  监听   http://127.0.0.1:8787
  上游   https://opencode.ai/inference/go（key oc_sk_…abcd）
  工具   1 个（1 启用）
  接入   OpenAI 兼容   http://127.0.0.1:8787/v1
         Anthropic      http://127.0.0.1:8787
         Gemini         http://127.0.0.1:8787
按 Ctrl+C 停止
```

## 工具接入

| 工具类型                                                                 | Base URL                   | API key                                   |
| ------------------------------------------------------------------------ | -------------------------- | ----------------------------------------- |
| OpenAI 兼容（`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`） | `http://127.0.0.1:8787/v1` | 工具 key                                  |
| Anthropic SDK（`/v1/messages`）                                          | `http://127.0.0.1:8787`    | 工具 key（走 `x-api-key` 或 Bearer 都行） |
| Gemini SDK（`/v1beta/models/...`）                                       | `http://127.0.0.1:8787`    | 工具 key                                  |
| curl / 任意 HTTP 客户端                                                  | `http://127.0.0.1:8787`    | `Authorization: Bearer <工具 key>`        |

模型 ID 从 `GET /v1/models` 取，例如 `glm-5.3`、`kimi-k3`、`deepseek-v4.1-flash`。OpenCode Go 会随订阅调整模型列表，以接口返回为准。

### OpenAI SDK

```js
import OpenAI from "openai";

const client = new OpenAI({
	baseURL: "http://127.0.0.1:8787/v1",
	apiKey: "sk-ocproxy-...", // key add 生成，只显示一次
});

const stream = await client.chat.completions.create({
	model: "glm-5.3",
	messages: [{ role: "user", content: "你好" }],
	stream: true,
});
```

### Anthropic SDK

```js
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
	baseURL: "http://127.0.0.1:8787",
	apiKey: "sk-ocproxy-...",
});

await client.messages.create({
	model: "minimax-m3",
	max_tokens: 1024,
	messages: [{ role: "user", content: "你好" }],
});
```

### 网页工具 / 浏览器 fetch

代理已处理 CORS 预检，允许 `Authorization`、`content-type`、`x-*` 等常用请求头：

```js
const response = await fetch("http://127.0.0.1:8787/v1/chat/completions", {
	method: "POST",
	headers: {
		Authorization: `Bearer ${toolKey}`,
		"Content-Type": "application/json",
		// 推荐：让同一段对话稳定命中同一 session
		"x-conversation-id": conversationId,
	},
	body: JSON.stringify({
		model: "glm-5.3",
		messages,
		stream: true,
	}),
});
```

> 浏览器直连意味着 key 会出现在前端代码里。给每个网页工具单独签一个 key，泄露时用 `key remove` 吊销并重新签发即可，不要复用同一个 key。

### curl

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $TOOL_KEY" \
  -H "Content-Type: application/json" \
  -H "x-conversation-id: demo-conversation-1" \
  -d '{"model":"glm-5.3","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

## 会话（x-opencode-session）规则

按优先级：

| 优先级 | 来源                                                                                                  | 结果                                                           |
| ------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1      | 客户端自带合法的 `x-opencode-session`                                                                 | **原样透传**，绝不覆盖                                         |
| 2      | `x-session-id` / `x-conversation-id` / `x-chat-id` / `x-thread-id`                                    | `ses_` + SHA-256(工具名 + 提示) 前 32 位十六进制               |
| 3      | 请求体 JSON 的 `metadata.session_id` → `metadata.user_id` → `session_id` → `conversation_id` → `user` | 同上                                                           |
| 4      | 以上都没有                                                                                            | `ses_` + SHA-256(工具名) 前 32 位，即同一工具 key 一个稳定会话 |

会话值是 `ses_` + 32 个小写十六进制字符，和 OpenCode 官方客户端的形状一致；哈希里不包含任何明文，工具名只作为命名空间。

命名空间用工具名而不是工具 key 本身：一个工具 key 唯一对应一条工具配置，所以效果就是“一个工具 key 一个稳定会话”，同时不会把 key 或其哈希发给上游。

每次代理响应都会带上两个便于排查的响应头：

- `x-opencode-session`：本次实际发给上游的会话 ID；
- `x-opencode-proxy-session-source`：`client` / `header:x-conversation-id` / `body:metadata.user_id` / `tool`。

**建议**：如果工具本身有对话 ID，尽量通过 `x-conversation-id`（或请求体里的 `user` 等字段）传给代理。只按工具 key 兜底虽然稳定，但同一工具的所有对话会共用一个上游 session，不同对话之间的缓存收益会差一些。

## 配置

`config.json` 支持 JSONC 注释和尾逗号（`init` 生成纯 JSON；CLI 修改后会重写成规范 JSON）。

```json
{
	"listen": { "host": "127.0.0.1", "port": 8787 },
	"upstream": {
		"baseUrl": "https://opencode.ai/inference/go",
		"apiKey": "",
		"timeoutMs": 600000,
		"userAgent": "opencode-local-proxy/0.1.0"
	},
	"session": {
		"hintHeaders": [
			"x-session-id",
			"x-conversation-id",
			"x-chat-id",
			"x-thread-id"
		],
		"bodyKeys": [
			"metadata.session_id",
			"metadata.user_id",
			"session_id",
			"conversation_id",
			"user"
		]
	},
	"cors": { "origins": ["*"] },
	"limits": { "maxBodyBytes": 33554432 },
	"stats": {
		"enabled": true,
		"file": "data/usage.jsonl",
		"injectStreamUsage": true
	},
	"tools": [{ "name": "my-web-tool", "key": "sk-ocproxy-...", "enabled": true }]
}
```

| 字段                          | 说明                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `listen.host` / `listen.port` | 监听地址与端口，默认 `127.0.0.1:8787`                                                                          |
| `upstream.baseUrl`            | OpenCode API 根地址。Go：`https://opencode.ai/inference/go`；按量付费/Console：`https://opencode.ai/inference` |
| `upstream.apiKey`             | OpenCode Console 的个人 API key 或服务账号 key；留空则用环境变量                                               |
| `upstream.timeoutMs`          | 上游空闲超时（毫秒），`0` 表示不限制；流式响应在有数据时不会触发                                               |
| `upstream.userAgent`          | 发给上游的 User-Agent。OpenCode 要求客户端表明身份，默认已带版本号                                             |
| `session.hintHeaders`         | 参加会话派生的请求头，按顺序取第一个非空值                                                                     |
| `session.bodyKeys`            | 参加会话派生的请求体字段（点号路径），按顺序取第一个非空值                                                     |
| `cors.origins`                | 允许的网页来源，`["*"]` 表示全部；也可写 `["https://tool.example"]`                                            |
| `limits.maxBodyBytes`         | 请求体上限，默认 32 MiB                                                                                        |
| `stats.enabled`               | 是否记录用量统计，默认 `true`                                                                                  |
| `stats.file`                  | 统计 JSONL 文件路径，默认 `data/usage.jsonl`（相对当前工作目录）                                               |
| `stats.injectStreamUsage`     | 是否给流式 Chat Completions 自动补 `stream_options.include_usage`，默认 `true`                                 |
| `tools`                       | 工具列表；`enabled: false` 可临时停用而不删除 key                                                              |

环境变量（进程变量与 `.env`）覆盖配置文件：

| 环境变量                                              | 对应配置                      |
| ----------------------------------------------------- | ----------------------------- |
| `OPENCODE_API_KEY` / `OPENCODE_GO_API_KEY`            | `upstream.apiKey`             |
| `OPENCODE_PROXY_CONFIG`                               | 配置文件路径                  |
| `OPENCODE_PROXY_HOST` / `OPENCODE_PROXY_PORT`         | `listen.host` / `listen.port` |
| `OPENCODE_PROXY_BASE_URL` / `OPENCODE_PROXY_UPSTREAM` | `upstream.baseUrl`            |
| `OPENCODE_PROXY_TIMEOUT_MS`                           | `upstream.timeoutMs`          |
| `OPENCODE_PROXY_MAX_BODY_BYTES`                       | `limits.maxBodyBytes`         |

`key add` 等管理命令不会把环境变量或 `.env` 里的上游 key 写进配置文件。

## 环境变量与 .env

`serve`、`check`、`key`、`stats` 命令启动时会自动读取工作目录的 `.env`。解析使用 Node 内置实现，支持注释、引号和 `export` 前缀：

```bash
cp .env.example .env
```

```dotenv
OPENCODE_API_KEY=oc_sk_...
# OPENCODE_PROXY_PORT=8787
```

优先级：**已存在的进程环境变量 > `.env` > `config.json`**。`.env` 不会覆盖你已经设置的系统环境变量；但会覆盖配置文件里的同名项。

| 选项                             | 说明                                                 |
| -------------------------------- | ---------------------------------------------------- |
| `--env-file <路径>`              | 指定其他 `.env` 文件；显式指定但文件不存在会直接报错 |
| `OPENCODE_PROXY_ENV_FILE=<路径>` | 同上，适合长期使用自定义路径                         |
| `--no-env`                       | 跳过 `.env`，只用进程环境变量和配置文件              |

`.env` 已在 `.gitignore` 中；不要把上游 key 提交到仓库。

## 用量统计

代理会在**透传响应的同时**旁路解析推理请求的 usage，按工具 key、模型、日期累计；不会保存 prompt 或响应内容。数据默认写入 `data/usage.jsonl`（`data/` 已加入 `.gitignore`），可在 `stats.file` 修改或设 `stats.enabled: false` 关闭。

### 统计口径

| 字段                              | 含义                                                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `requests`                        | 已进入上游转发的推理请求次数（含上游 4xx/5xx、超时与客户端中止；被代理提前拒绝的鉴权失败、请求体超限等不计入） |
| `ok` / `failed` / `aborted`       | 成功（完整返回且状态码 < 400）/ 失败 / 客户端中止                                                              |
| `usageRequests`                   | 拿到 usage 的请求数                                                                                            |
| `uncachedInput`                   | 未缓存输入：`opencode.tokens.input`（不含缓存写入/读取）                                                       |
| `cacheRead`                       | 缓存读取：`opencode.tokens.cache_read`                                                                         |
| `cacheWrite`                      | 缓存写入：`cache_write_5m + cache_write_1h`；另有 `cacheWrite5m`、`cacheWrite1h` 明细                          |
| `output` / `reasoning`            | 输出（含推理）/ 其中的推理 tokens（`opencode.tokens.reasoning`）                                               |
| `total`                           | `uncachedInput + output + cacheRead + cacheWrite`                                                              |
| `cacheHitRate`                    | `cacheRead / (uncachedInput + cacheRead + cacheWrite)`，输入侧为 0 时为 `null`                                 |
| `cacheHitRequests`                | 至少有缓存读取的请求数                                                                                         |
| `cost` / `listCost` / `allowance` | 上游返回的实际费用 / 列表价 / Go 用量额度（美元）；`costKnownRequests` 为有费用数据的请求数                    |
| `byKey`                           | 按工具 key 汇总的同一组指标，含 `tool`（工具名）与 `keyMask`（脱敏 key）                                       |
| `byModel` / `byDay`               | 按模型 / 本地日期（`YYYY-MM-DD`）汇总                                                                          |

优先使用上游的 `usage.opencode.tokens`；缺失时按 OpenAI Chat / Responses、Anthropic Messages、Gemini 的 usage 字段回退归一化。流式 Chat Completions 默认自动补 `stream_options.include_usage: true`（客户端显式传 `false` 时不覆盖；可用 `stats.injectStreamUsage: false` 全局关闭）；Responses、Anthropic、Gemini 的流式 usage 直接从各自事件采集。

### 三种查看方式

1. **终端状态面板（Ink）**：在 TTY 终端里运行 `pnpm start` / `pnpm dev`，默认显示实时状态框，每 1 秒刷新：监听/上游/工具信息、请求次数与成功/失败/中止、未缓存输入/缓存读取/缓存写入/输出/推理/合计、缓存命中率、费用，按工具 key 汇总以及最近请求。`Ctrl+C` 退出；`--no-dashboard` 或 `--quiet` 关闭面板；非 TTY 自动使用普通请求日志。面板运行时使用 `ink` + `react`（仅有的运行时第三方依赖）。
2. **HTTP JSON**：`GET /stats`（仅本机回环地址可访问，不发送 CORS 头；支持 `?days=N` 与 `?tool=<工具名或脱敏 key>`）。返回 `{ enabled, generatedAt, days, tool, totals, byKey, byModel, byDay }`；无效 `days` 返回 `400`。
3. **CLI**：`node dist/cli.js stats [--days N] [--tool 工具名或脱敏key] [--key ...] [--json]`；默认输出可读表格，`--json` 与 `/stats` 结构相同并额外带 `file`。

统计文件没有自动轮转/清理；需要清零时停止代理后删除 `data/usage.jsonl`。写入失败只记错误日志，不影响代理转发。

## CLI

```text
node dist/cli.js serve [--config 路径] [--host 地址] [--port 端口] [--quiet]
node dist/cli.js init [--config 路径] [--force]
node dist/cli.js key add <名称> [--key 自定义 key] [--json]
node dist/cli.js key list [--json]
node dist/cli.js key show <名称> [--json]
node dist/cli.js key remove <名称或 key>
node dist/cli.js check [--online]
node dist/cli.js stats [--days 天数] [--tool 名称或脱敏key] [--json]
node dist/cli.js version
```

- `key add` 会打印完整 key；配置里保存完整值，`key list` 默认脱敏，`key show` 可查看。
- `check --online` 会用上游 key 请求一次 `/v1/models`，验证 key 和网络是否可用。
- `--env-file <路径>` 和 `--no-env` 对 `serve`、`check`、`key`、`stats` 都有效。
- `serve` 的 `--no-dashboard` 强制使用普通请求日志。
- `pnpm start` 运行 `dist/cli.js serve`，需要先执行 `pnpm build`；开发时可直接用 `node src/cli.ts ...`（Node 24+）。

## 端点

| 本地路径                                                         | 上游路径                                 | 说明                                                 |
| ---------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------- |
| `POST /v1/chat/completions`                                      | `/openai/v1/chat/completions`            | OpenAI Chat Completions                              |
| `POST /v1/responses`                                             | `/openai/v1/responses`                   | OpenAI Responses（含 `/v1/responses/compact`）       |
| `POST /v1/embeddings`                                            | `/openai/v1/embeddings`                  | OpenAI Embeddings                                    |
| `POST /v1/messages`                                              | `/anthropic/v1/messages`                 | Anthropic Messages（含 `/v1/messages/count_tokens`） |
| `POST /v1beta/models/<model>:<action>`                           | `/google/v1beta/models/<model>:<action>` | Gemini                                               |
| `POST /openai/v1/...`、`/anthropic/v1/...`、`/google/v1beta/...` | 原样拼接                                 | 给已经带完整路径的客户端                             |
| `GET /v1/models`                                                 | `/v1/models`                             | 模型列表                                             |
| `GET /v1/usage`                                                  | `/v1/usage`                              | Go 用量（rolling / weekly / monthly）                |
| `GET /healthz`                                                   | 无                                       | 本地健康检查（无需鉴权）                             |
| `GET /`                                                          | 无                                       | 接入信息与工具列表（key 脱敏）                       |
| `GET /stats`                                                     | 无                                       | 本地用量统计 JSON（仅本机；`days`、`tool` 过滤）     |

`Authorization: Bearer <key>`、`x-api-key`、`api-key`、`x-goog-api-key`、`?key=` / `?api_key=` 都可以用来提交工具 key；工具 key 不会转发给上游，`?key=` 也会从上游 URL 中删除。

## 安全说明

- 默认只监听 `127.0.0.1`。改成 `0.0.0.0` 会打印警告：任何拿到工具 key 的客户端都能消耗你的 OpenCode 额度。
- 工具 key 是 bearer 能力凭证，不是账号体系。给每个工具单独签发；不用了用 `key remove` 吊销。
- 网页工具默认允许任意来源跨域（`cors.origins: ["*"]`）。如果只想让自己的站点调用，把来源写死。
- `config.json` 含上游 key，已加入 `.gitignore`。不要提交、不要放进前端。
- 需要从公网访问时，放到 HTTPS 反向代理之后，并限制网络入口；不要直接暴露明文 HTTP 端口。
- OpenCode Go 面向编码 agent 类流量并会做滥用监测；本代理只负责转发，不提供绕过限额、共享账号或规避检测的能力，请遵守 OpenCode 的使用条款。

## 故障排查

| 现象                                           | 原因与处理                                                                                                                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 missing_api_key` / `invalid_api_key`      | 工具没带 key，或 key 不在 `tools` 里。用 `key list` 核对，`key add` 重新签发。                                                                                              |
| `401 Invalid credential`（来自上游，原样透传） | 上游 OpenCode key 无效/过期。到 Console → Account → Personal API keys 重新创建，更新 `OPENCODE_API_KEY` 或配置。                                                            |
| `403 EntitlementError`（来自上游）             | 这个 key 所在 workspace 没有有效的 Go 订阅，或该 key 不被 Go 覆盖。                                                                                                         |
| `403` 且提示免费模型                           | 免费模型只允许在 OpenCode 客户端内使用，外部工具即使有 key 也会被拒；换付费/Go 模型。                                                                                       |
| `429`                                          | Go 限额：5 小时窗口 20%、每周 50%、每月 100%；可在 Console 打开 Use balance 或用更便宜的模型。                                                                              |
| `400 ModelProtocolUnsupported`                 | 该模型只在 Responses 协议上提供（例如部分 Grok/GPT 模型），不要用 `/v1/chat/completions` 调它；改用 `/v1/responses`，或换 Chat Completions 可用的模型。本代理不做协议转换。 |
| 仍然看到 `400 MissingSessionID`                | 说明请求绕过了本代理，或中间还有别的代理把 `x-opencode-session` 删掉了。看响应头 `x-opencode-proxy-session-source` 确认。                                                   |
| `404 unknown_path`                             | Base URL 配错。OpenAI 兼容工具应填 `http://127.0.0.1:8787/v1`；Anthropic/Gemini 填 `http://127.0.0.1:8787`。                                                                |
| 浏览器报 CORS                                  | 检查 `cors.origins`；预检已放行常用头，若工具发送了自定义头，确认它出现在预检的 `access-control-request-headers` 里。                                                       |
| `EADDRINUSE`                                   | 端口被占用：换 `--port`，或停掉旧的代理进程。                                                                                                                               |
| 启动报“上游 key 未配置”                        | 设置 `OPENCODE_API_KEY`，或填写 `config.json` 的 `upstream.apiKey`。                                                                                                        |

## 开发

```powershell
pnpm install
pnpm build       # tsc -p tsconfig.build.json：输出到 dist/
pnpm clean       # 删除 dist/
pnpm dev         # 直接运行 TypeScript 源码（Node 24+，无需构建）
pnpm typecheck   # tsc --noEmit：src 与 test 全量类型检查
pnpm format      # biome check --write：格式化 + 安全修复 + import 排序
pnpm test        # node:test，内置假上游，不需要真实 key
pnpm start       # 运行 dist/cli.js（需先 build）
```

源码全部是 TypeScript（`.ts`）。`pnpm build` 用 tsc 把 `src/` 编译成 `dist/` 的 ESM JavaScript；Node 24 也可以直接运行 `.ts` 源码（`pnpm dev` / `node src/cli.ts`）。`tsconfig.json` 负责类型检查（`noEmit`），`tsconfig.build.json` 负责构建输出。

代码风格与 lint 由 Biome（`biome.json`）统一（tab 缩进、双引号）。只检查不写入时用 `pnpm exec biome check .`。

```text
src/config.ts    JSONC 配置、环境变量、工具 key 管理
src/session.ts   x-opencode-session 派生
src/router.ts    客户端路径 -> 上游路径映射
src/errors.ts    按 API 家族的错误结构
src/env.ts       .env 加载
src/usage.ts     usage 旁路解析与归一化（JSON / SSE / include_usage）
src/stats.ts     JSONL 用量记录、按 key/模型/日期聚合
src/dashboard.ts Ink 终端状态面板
src/server.ts    HTTP 代理、鉴权、CORS、SSE 透传
src/cli.ts       serve / init / key / check / stats
test/            单元测试与代理集成测试（.ts）
dist/            tsc 构建产物（已 gitignore）
tsconfig.json    类型检查配置（noEmit，含 test）
tsconfig.build.json 构建配置（输出 dist/）
```

## 构建与部署

```powershell
pnpm build
node dist/cli.js serve --config config.json
```

构建产物在 `dist/`（入口 `dist/cli.js`），发布/部署时带上 `dist/`、`package.json`、`pnpm-lock.yaml` 以及 `config.json`（或 `.env`），执行 `pnpm install --prod` 安装 `ink` / `react` 后运行。运行时需要 Node.js >= 20.19。`pnpm pack` 会通过 `prepack` 自动先构建。

## 设计取舍（最小版）

按需求只做“鉴权转发 + session 注入 + 用量统计”，刻意没有实现：

- 模型白名单 / 模型别名；
- 用量限额/预算拦截与账单（只记录与汇总，不阻止请求）；
- 请求重试、多上游 key 轮换、协议互转；
- WebSocket、管理后台。

请求体会完整读入内存后再转发（默认上限 32 MiB），响应体（包括 SSE）逐块透传，不做缓冲。

## License

[MIT](LICENSE) © 2026 MUEDSA
