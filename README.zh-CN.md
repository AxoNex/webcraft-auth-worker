# WebCraft 身份认证代理（Cloudflare Worker）

[English](README.md) | **简体中文**

这是一个无第三方运行时依赖的小型 Cloudflare Worker：为 WebCraft 浏览器端所需的八条微软、Xbox 和 Minecraft 身份认证请求补充 CORS 响应头。上游不返回浏览器可用的 CORS 头，所以页面不能直接调用；本 Worker 只转发到**硬编码的八个 HTTPS 上游端点**。

它**不是**通用代理：不支持任意 URL、开放重定向、转发 Cookie、跟随上游重定向、日志、遥测、存储或第三方依赖。

> 本文档与英文版覆盖相同功能；实际部署前请以当前仓库代码与配置为准。下方“验证状态”严格区分已测与未测内容，本地模拟成功不等于已经完成真实微软账户登录。

## 威胁模型与隐私

**Worker 会处理真实凭据。** 为转发请求，它在终止 TLS 后可以看到：

- 请求路径和查询串；
- `Authorization`，例如 Minecraft Bearer token、Xbox/XSTS token；
- 请求体，例如 OAuth 访问/刷新令牌、设备码、Xbox token、Minecraft 会话加入载荷；
- 响应体，例如新访问/刷新令牌、玩家证书。

只在你信任运维者和 Cloudflare 账户的地方部署。不要使用公共或第三方的本代码部署来处理自己的账户 token。源码不写日志、无遥测或分析，但托管平台仍会处理流量：**关闭** Workers Logs、Tail Workers、Logpush、Tracing 及任何请求/响应体采集；检查额外添加的 WAF/代理功能，避免开启内容记录。

`ALLOWED_ORIGINS` 是浏览器 CORS 边界，不是身份认证。与所有 CORS 代理一样，不带 `Origin` 的非浏览器客户端可以直接调用（详见下文）。Worker 没有服务端秘密，这八个上游本身是公开端点；他人可能借助你的部署额度获取 CORS 头。需要限制滥用时，可在 Cloudflare 边缘添加不记录请求体的限流。Worker 不验证上游 JSON 语义，也不防范恶意上游或被攻破的 Cloudflare 账户；每个允许方向最多在内存中缓冲 `MAX_BODY_BYTES`（默认 16 KiB）。

仓库不含凭据。`ALLOWED_ORIGINS` 不是秘密。不要把 `.dev.vars` 或 `.wrangler/` 提交到 Git。

## 仓库结构

```text
src/policy.js       路由表、请求头白名单、Origin 解析、数值限制
src/index.js        Worker fetch 处理器：CORS、校验、转发、响应头清理
test/policy.test.js policy 单元测试
test/worker.test.js 使用模拟 fetch 的 Worker 契约测试
scripts/workerd-smoke.mjs 本地 workerd 运行时烟雾测试
wrangler.toml       部署示例配置（仅占位值）
package.json        ESM、测试脚本、无运行时依赖
README.md           英文说明与部署流程
README.zh-CN.md     本中文说明与部署流程
LICENSE             MIT
```

## 路由契约

公开 URL 格式：

```text
<worker-origin>/v1/auth/<upstream-host>/<exact-upstream-path>[?<raw-query>]
```

`<upstream-host>` 与 `<exact-upstream-path>` 必须与下表某一行**逐字符完全匹配**（区分大小写，无尾斜杠，无多余段）。查询串原样复制，不能改变目标主机或路径。上游始终是固定的 `https://` 主机与路径，再加原始查询串。

| 方法 | Worker 路径（`/v1/auth/` 后） | 固定上游 URL | 用途 |
| --- | --- | --- | --- |
| `POST` | `login.microsoftonline.com/consumers/oauth2/v2.0/devicecode` | `https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode` | 发起微软设备码登录 |
| `POST` | `login.microsoftonline.com/consumers/oauth2/v2.0/token` | 同左 | 设备码轮询、刷新令牌交换 |
| `POST` | `user.auth.xboxlive.com/user/authenticate` | 同左 | Xbox Live 用户认证（XBL） |
| `POST` | `xsts.auth.xboxlive.com/xsts/authorize` | 同左 | Xbox XSTS 授权 |
| `POST` | `api.minecraftservices.com/authentication/login_with_xbox` | 同左 | Xbox token 换 Minecraft 访问令牌 |
| `GET` | `api.minecraftservices.com/minecraft/profile` | 同左 | 读取 Minecraft 档案 |
| `POST` | `api.minecraftservices.com/player/certificates` | 同左 | 获取玩家证书 |
| `POST` | `sessionserver.mojang.com/session/minecraft/join` | 同左 | 加入多人服务器会话 |

这八条正是 WebCraft 浏览器认证库（`minecraft-web-auth-vault.js`）设备码登录、轮询/刷新、XBL、XSTS、Minecraft 登录、档案、证书和会话加入所用的端点。客户端只向配置的认证网关发送这些步骤，不会退回直连上游。

### 方法与路径

- 已知路由使用错误方法返回 `405 method_not_allowed` 与 `Allow: OPTIONS, <该路由方法>`；`HEAD` 不属于允许方法，也不返回响应体（包括 `403`/`404`/`405`/`500`/`503` 错误）。
- `OPTIONS` 按 CORS 预检处理。
- 其他路径（相似前缀、额外路径段、尾斜杠、大小写不符、编码或原始点段逃逸）均返回 `404 not_found`。路径名在 URL 规范化后匹配；即使点段解析到已知路由，也只能访问该路由固定的上游。
- `GET profile` 不读取也不转发请求体。`POST` 请求体逐字节转发，包括二进制或空体；超过 `MAX_BODY_BYTES` 返回 `413 payload_too_large`。

### 向上游转发的请求头

只考虑以下四个，缺失则省略：`Accept`、`Authorization`、`Content-Type`、`X-XBL-Contract-Version`，值按原样保留。其余全部丢弃，包括 `Cookie`、`Origin`、`Referer`、`Host`、`X-Forwarded-*`、`X-Real-IP`、`Forwarded`、`Sec-Fetch-*`、`User-Agent` 和自定义头。`Content-Length` 不复制，由运行时按转发的字节数组重新成帧。Worker 不添加默认请求头，不向上游发送凭据，也不使用上游设置的 Cookie。

### 上游响应

- 上游 `3xx`（300–399）及 opaque redirect 不转发、不跟随：上游 fetch 使用 `redirect: 'manual'`，最终返回 `502 upstream_redirect`。
- 上游非 `3xx` 的非 2xx 响应（如 OAuth `400`/`401`/`429` 或 `5xx`）保留状态码和 body，让客户端处理 `authorization_pending` 等错误；其响应头仍被清理。错误 body 由上游生成，请勿记录日志。
- `204`、`205` 返回空 body。
- 响应头从头重建；非空上游响应只复制 `Content-Type`。丢弃 `Set-Cookie`、`Server`、`Location`、上游 CORS 头、`Cache-Control` 等。
- Worker 自己产生的每个响应（成功、错误、预检或转发的上游响应）均带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Vary: Origin`。只有 `Origin` 精确匹配 `ALLOWED_ORIGINS` 时才添加 `Access-Control-Allow-Origin`；从不发送 `Access-Control-Allow-Credentials`。

### 错误格式

错误为静态 JSON 形状 `{ "error": { "code":"...", "message":"..." } }`，不回显 token、请求体、异常字符串、堆栈或上游头。

| 状态 | `error.code` | 含义 |
| --- | --- | --- |
| 400 | `invalid_request_body` | 无法读取请求体流 |
| 403 | `origin_not_allowed` | `Origin` 不在 `ALLOWED_ORIGINS` |
| 403 | `header_not_allowed` | 预检请求了四头白名单之外的请求头 |
| 404 | `not_found` | 路径不精确匹配八条路由 |
| 405 | `method_not_allowed` | 方法既不是路由方法也不是 `OPTIONS`；带 `Allow` |
| 413 | `payload_too_large` | `Content-Length` 或流式请求体超过 `MAX_BODY_BYTES` |
| 500 | `internal_error` | 非预期内部错误 |
| 502 | `upstream_unreachable` | 上游 fetch 失败或读不到响应体 |
| 502 | `upstream_redirect` | 上游返回重定向 |
| 502 | `upstream_bad_response` | 上游状态码不在 200–599 |
| 502 | `upstream_response_too_large` | 上游响应体超过 `MAX_BODY_BYTES` |
| 503 | `proxy_not_configured` | `ALLOWED_ORIGINS` 缺失、为空、含通配符或格式无效 |
| 504 | `upstream_timeout` | 完整读取上游响应体前超过 `UPSTREAM_TIMEOUT_MS` |

## CORS 行为

- **允许的 Origin：** 与解析后的 `ALLOWED_ORIGINS` 条目逐字符比较；匹配时每个响应（含错误、预检）携带精确原值的 `Access-Control-Allow-Origin` 和 `Vary: Origin`，绝不通配。
- **不允许的 Origin：** 已知路由收到其他任何 `Origin` 返回 `403 origin_not_allowed` 且无 ACAO，不访问上游。
- **预检：** 允许 Origin 的 `OPTIONS` 返回空体 `204`，带 `Access-Control-Allow-Methods: <该路由方法>`（不是列表或 `*`）、`Access-Control-Allow-Headers: Accept, Authorization, Content-Type, X-XBL-Contract-Version`、`Access-Control-Max-Age: 600`、`Allow: OPTIONS, <路由方法>`。`Access-Control-Request-Method` 不符返回 `405`；`Access-Control-Request-Headers` 任一项不在白名单（大小写不敏感）返回 `403 header_not_allowed`，不授予 CORS。没有 `Origin` 的 `OPTIONS` 返回带 `Allow` 但没有 CORS 授权的 `204`。
- **没有 `Origin`：** 视为非浏览器调用并正常处理，不附加 ACAO。`curl`、测试与原生客户端不发送 `Origin`，这也是 CORS 不能当访问控制的原因。
- **伪造头无效：** 只看 `Origin`；`Host`、`X-Forwarded-Host/Origin/For`、`Referer`、`Sec-Fetch-Site` 等不能提升信任，也不会转发。
- `ALLOWED_ORIGINS` 采用 fail-closed 解析：逗号分隔、去空白及空项；每项必须是浏览器序列化形式的精确 `http://`/`https://` Origin（scheme+host+可选非默认端口，小写 scheme/host，无尾斜杠、路径、查询、片段、userinfo），或字面量 `null`。任一项非法、含 `*`、缺失或为空，则整个配置无效，所有请求都 `503 proxy_not_configured` 且无 CORS 头。

### `null` Origin 与 `file://`

单文件离线 HTML 从 `file://` 打开时，浏览器发送 `Origin: null`。只有明确配置时才允许，例如 `ALLOWED_ORIGINS=https://example.com, null`。注意 `null` 被所有不透明 Origin 共用：本机任何 `file://` 文档（包括恶意下载的 HTML）、沙箱 iframe 及部分隐私/重定向场景都会得到 `Access-Control-Allow-Origin: null`。只有确实需要离线 HTML 登录并接受此风险时才添加；正常 `https://` 页面不需要。未配置 `null` 时，`Origin: null` 得到 `403`，`file://` 浏览器登录会因 CORS 失败，但不带 Origin 的调用仍可工作。预检可缓存最多 10 分钟，修改白名单后浏览器可能暂时沿用旧缓存。

## 配置

通过 Worker 环境变量配置（`wrangler.toml` 的 `[vars]` 或 Cloudflare 仪表板），不需要 KV、D1、R2、Durable Objects、服务绑定或密钥。

| 变量 | 必需 | 默认 | 含义 |
| --- | --- | --- | --- |
| `ALLOWED_ORIGINS` | 是 | 无 | 逗号分隔的精确页面 Origin；字面量 `null` 仅为离线 HTML 显式开启。缺失、为空、含通配符或格式错误时以 `503` 禁用 Worker。 |
| `UPSTREAM_TIMEOUT_MS` | 否 | `12000` | 上游交换时限，包括读完整个响应体。仅正整数；非法/非正值退回 `12000`，大于 `30000` 夹到 `30000`。 |
| `MAX_BODY_BYTES` | 否 | `16384` | 分别应用于请求体与上游响应体的字节上限。仅非负整数，非法值退回 `16384`；`0` 取消限制（无界内存缓冲，不建议）。 |

超时从上游 fetch 前开始，响应完整或失败时清除；计时器 abort 上游 `AbortSignal`（同时中止 body 读取），客户端断开（`request.signal`）也会中止上游。尚在读取的请求体不包含在上游超时内。默认情况下一次请求两方向最多各缓冲 16 KiB（合计 32 KiB，另加运行时开销）。

## WebCraft 如何调用

浏览器认证库本身不需要改源码；缺少有效网关配置时，登录会报告“未配置认证网关”，没有直连或第三方中转回退。

主要部署方式是在主仓库根 `webcraft-version.json` 设置基础地址后再构建：

```json
{
  "authProxyUrl": "https://<your-worker>.<your-subdomain>.workers.dev"
}
```

`scripts/stage_site.py` 将值写入暂存 HTML 的 `<meta name="webcraft-auth-proxy-url" ...>`；`scripts/make_offline.py` 把同一设置嵌入离线单文件 HTML。不要手改生成的 `site/` 或离线产物，不要仅为配置网关而升级 `webcraft-version.json` 的发布版本。部署也可在认证库初始化前设置运行时全局 `window.__webcraftAuthProxyUrl`；认证库优先它，其次 meta 标签。

基础地址必须是 `https://…`（本地开发仅允许 `http://localhost`、`http://127.0.0.1`、`http://[::1]`），不能含查询、片段或点段路径。不要在 `authProxyUrl` 后加 `/v1/auth`，客户端会按每次请求自行追加固定上游路径与原始查询串。

**两个 Origin 不要混淆：** `ALLOWED_ORIGINS` 填的是 WebCraft 页面在浏览器中的 Origin；`authProxyUrl` 填的是 Worker 的 **HTTPS 根地址**。例如：

```toml
# wrangler.toml
[vars]
ALLOWED_ORIGINS = "https://webcraft.example.com"
```

`webcraft-version.json` 中的对应字段如下（实际文件还包含版本、更新地址等字段，部署时保留它们）：

```json
{
  "authProxyUrl": "https://webcraft-auth.example.workers.dev"
}
```

页面 Origin 与 Worker Origin 通常不同：浏览器自动带页面 `Origin`，Worker 拿它对照白名单并回显。只有页面真的由 Worker Origin 提供时才把 Worker Origin 加进白名单。若通过自有反向代理把 Worker 挂在同源子路径，`authProxyUrl` 填那个公开的基础路径，并按 `/v1/auth/...` 路由到该 Worker。

### 接入注意

- 不要手动设置 `Origin`、`Referer`、`Cookie`；`Origin` 由浏览器给出，其余属于禁止头，浏览器会忽略或拒绝。
- 客户端用 `mode: 'cors'`、`credentials: 'omit'`；Worker 不发送凭据授权，不支持跨源 `credentials: 'include'` 或 `'same-origin'`。
- 只转发四个白名单请求头，不要添加自定义头；预检会因额外 `Access-Control-Request-Headers` 返回 `403`，实际请求也会被丢弃多余头。
- 保留客户端 `redirect: 'error'`；上游 `redirect: 'manual'`，任何 `3xx` 都转成 `502 upstream_redirect`，不会把重定向交给浏览器。
- 上游 OAuth 非 `3xx` 错误保留状态和 JSON body，现有 `authorization_pending` / `slow_down` / `expired_token` 轮询逻辑无需改变。
- `player/certificates` 预计是最大响应。默认 16 KiB 上限来自任务约束，已测边界处理，但未测真实响应体大小；若合法响应超过上限，可把 `MAX_BODY_BYTES` 提高到如 `32768` 并重新部署，其他路由增长亦然。
- 从 `file://` 登录时浏览器发 `Origin: null`；仅在理解上述风险后添加字面量 `null`。正常 `https://` 页面不需要。
- 用 `window.__webcraftAuthProxyUrl` 时尽量不带尾斜杠；认证库会规范化尾斜杠，但干净 Origin 更容易审计。

## 本地测试

需要 Node.js 20+（本项目在 Node v26.7.0 上测过），无依赖、无需安装。单元测试模拟 `globalThis.fetch`，不访问真实网络、不需要凭据：

```sh
npm test
# 或
node --test
```

有些受限沙箱禁止 Node 默认测试隔离所需的子进程启动；此时用单进程运行同一套测试：

```sh
node --test --test-isolation=none
```

语法与脚本检查：

```sh
npm run check
```

有 Wrangler 时先做不部署、不用账户的本地打包检查：

```sh
npx wrangler deploy --dry-run --outdir ../_work/worker-dry-run
```

### 用真实本地 `workerd` 运行

在一个终端启动本地 Wrangler/workerd，在另一个终端跑默认烟雾测试（不需要 Cloudflare 账户，也不访问上游）：

```sh
npx wrangler dev --port 8792
WORKERD_URL=http://127.0.0.1:8792 npm run test:workerd
```

默认检查允许的来源预检、不允许的来源、未知路径、错误方法、禁止的预检头和超限请求。

若还要验证真实上游转发，设置 `WORKERD_LIVE=1`：

```sh
WORKERD_URL=http://127.0.0.1:8792 WORKERD_LIVE=1 npm run test:workerd
```

活测走本地 `workerd` 到真实微软/Xbox/Mojang 上游，但在八条路由中只用未认证请求或故意无效的非账户输入：未认证 profile `GET` 得 `401`；有效设备码启动得 `200` 及预期字段；无效设备码轮询得 `400 invalid_grant`；无效 XBL ticket `401`；无效 XSTS token `400`；无效 Minecraft 令牌登录/证书 `401`；无效会话加入载荷 `403`。每项核对状态及清理后的 CORS/安全头。脚本只打印用例名和状态，不打印/保存临时 device code、user code，不使用微软账户、有效 token 或成功登录；设备码到期自然失效。它不会验证成功认证后的真实响应、证书大小或完整 OAuth 流程。

单元/集成测试覆盖八条路由精确匹配、相似前缀、主机大小写、编码穿越及反斜杠点段；每条允许路由的固定 HTTPS 上游、方法、转发头集合、字节体、`redirect: 'manual'` 与 `AbortSignal`；查询串原样保留；CORS Origin 校验及伪造头；请求上限/流式溢出/声明的 Content-Length 虚假/不可读流；上游重定向、网络错误、超时、超限响应及安全头清理；超时配置夹取/取消/清理；`HEAD` 的无 body 错误等。

## 部署（由部署者完成）

本仓库交付时**未部署到 Cloudflare**，没有使用 Cloudflare 账户、凭据或远程资源；本地实测运行时为 Wrangler `4.169.1`。下面由你用自有账户操作，仓库不需要秘密。

1. **准备。** 安装 Node.js 20+，准备已启用 Workers 的 Cloudflare 账户。Wrangler 故意不是本包依赖，由 `npx` 获取。在仓库目录检查：

   ```sh
   node --version
   npx wrangler whoami
   ```

   未登录则执行 `npx wrangler login`，在你自己的浏览器中批准。不要提交 `.wrangler/`、`.dev.vars` 或 API token。
2. **修改 `wrangler.toml`。** 保留 `main = "src/index.js"`；`name` 选账户内唯一 Worker 名；`compatibility_date` 保持 Wrangler 支持的日期。把 `[vars] ALLOWED_ORIGINS` 的 `https://example.com` 占位值换为精确页面 Origin，可逗号多值，例如 `"https://game.example.com,http://localhost:8000"`；仅离线 `file://` 确实需要时追加 `, null`，绝不用 `*`。`UPSTREAM_TIMEOUT_MS` 默认 `12000`、`MAX_BODY_BYTES` 默认 `16384`。`workers_dev = true` 可直接得到默认 `workers.dev` 地址，不需要自定义域、路由记录、账户 id 或 API token。
3. **关闭日志。** 示例已设 `[observability] enabled = false`。不要为该 Worker 开启 Workers Logs、Tail Workers、Logpush、Tracing 或仪表板/WAF 请求体采集，也不要加日志中间件，因为请求/响应包含真实令牌。若所用 Wrangler 不识别该表，可删表但要在仪表板确认关闭。Cloudflare 自身的边缘请求元数据不在 Worker 控制内。
4. **校验并部署。** 先跑不消耗账户额度的本地检查：

   ```sh
   npm test
   npm run check
   npx wrangler deploy --dry-run
   npx wrangler deploy
   ```

   最后一条按当前目录修改后的配置校验并上传 `src/index.js`。首次用新名称部署正常会输出类似 `https://webcraft-auth-proxy.<your-subdomain>.workers.dev` 的地址；以你的账户实际输出为准，**只保留 Worker 根地址**，客户端会自行加 `/v1/auth/...`。以后更新变量后重新 `npx wrangler deploy` 即可；Worker 不存用户数据，无数据库迁移或存储绑定。需要回退时用 `npx wrangler rollback` 或仪表板。
5. **让 WebCraft 构建指向 Worker。** 在主仓库根 `webcraft-version.json` 设 `"authProxyUrl": "https://webcraft-auth-proxy.<your-subdomain>.workers.dev"`，不要附带 `/v1/auth/`、路由或微软端点。运行 `python scripts/stage_site.py` 重新暂存站点，脚本把该值写进 `webcraft-auth-proxy-url` meta；`scripts/make_offline.py` 重新打包离线 HTML 时也会嵌入。不要手改生成物，不要仅因配置网关而修改版本发布号。`authProxyUrl` 是部署构建设置，不是秘密，也不能取代上游认证。只改 Worker 的 `ALLOWED_ORIGINS`/限额时无需重建客户端；改了 Worker URL 才需重新 stage/打包。
6. **从外部验证部署。** 打开暂存站点的浏览器 Network 面板，登录时确认认证请求发往你的 Worker Origin 并完成；仍指向旧构建、没有 meta 的页面会显示未配置网关。快速 CORS 验证可替换自己的地址与允许 Origin：

   ```sh
   WORKER_URL='https://webcraft-auth-proxy.example.workers.dev'
   APP_ORIGIN='https://game.example.com'
   curl -i -X OPTIONS \
     "$WORKER_URL/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode" \
     -H "Origin: $APP_ORIGIN" \
     -H 'Access-Control-Request-Method: POST' \
     -H 'Access-Control-Request-Headers: content-type'
   curl -i -X OPTIONS \
     "$WORKER_URL/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode" \
     -H 'Origin: https://not-allowed.example' \
     -H 'Access-Control-Request-Method: POST'
   ```

   允许的预检应返回精确的 `Access-Control-Allow-Origin`，且无 `Access-Control-Allow-Credentials`（本地 `workerd` 为 `204`）；不允许的来源应为 `403 origin_not_allowed` 且无 ACAO。浏览器显示 `403` 通常是页面确切 Origin 漏配（`file://` 为 `null`）；`404` 通常是传给浏览器的 URL 已多写了 `/v1/auth/`。不要把设备码、令牌或响应体贴进问题报告或日志系统。

本地开发可在被 Git 忽略的 `.dev.vars` 写 `ALLOWED_ORIGINS=https://example.com` 等本地值，不要提交。用 `npx wrangler dev --port 8792` 启动，另一终端运行 `WORKERD_URL=http://127.0.0.1:8792 npm run test:workerd`。要验证真实本地运行时的上游转发，再加 `WORKERD_LIVE=1`（仅上述非账户探针）。

`.wrangler/`、`.dev.vars`、`node_modules/`、`coverage/` 被 Git 忽略。示例配置不含账户 id、真实域名、路由模式或秘密。

## 验证状态与限制

已在本地验证：

- Node 内置测试套件针对模拟 `fetch` 全部通过；源码与脚本语法检查通过；
- `wrangler deploy --dry-run` 用 Wrangler `4.169.1` 成功打包 `src/index.js`（约 13.7 KiB，gzip 约 3.7 KiB）并识别三个变量，只验证打包/配置，**未上传、未用 Cloudflare 账户**；
- `npm run test:workerd` 对 Wrangler `4.169.1` 驱动的真实本地 `workerd` 通过：允许预检 `204`、不允许来源 `403`、未知固定路由前缀 `404`、错误方法 `405`、预检禁止头 `403`、超限请求 `413`，状态与头/错误码符合预期；默认烟雾不发上游；
- `WORKERD_LIVE=1 npm run test:workerd` 对本地 `workerd` 通过全部八路由：profile `401`、设备码发起 `200`、无效设备码轮询 `400 invalid_grant`、无效票 XBL `401`、无效 token XSTS `400`、无效 Minecraft 令牌登录 `401`、未认证玩家证书 `401`、无效会话加入 `403`。设备码响应字段完整；每个转发响应保留允许的 Origin 及 no-store/no-referrer/nosniff，移除 `Set-Cookie`、`Server`、上游 CORS 头与凭据授权。临时码未打印或保存。

未验证或不包含：

- 未部署到 Cloudflare，未测生产运行时；本地 `workerd` 转发行为已实测，Cloudflare 生产限制（如子请求数量、CPU 时间）与边缘行为未测；
- 未用真实微软账户完成浏览器登录；没有有效令牌被请求、兑换或用于成功 Xbox/Minecraft 认证响应、玩家证书响应，未测量成功流程响应大小/重定向/其余头；无完整真实 OAuth 或证书 payload 验证；
- `player/certificates` 及其他真实响应体相对默认 `MAX_BODY_BYTES` 的大小未实测；
- 未从 `https://` 页面或 `file://` 页面进行完整浏览器端到端登录；主仓库只有本地 JS/红队测试覆盖网关代码路径；
- 未在仓库保存任何账户、令牌、设备码或私有部署地址。

## 许可证

MIT，详见 `LICENSE`。
