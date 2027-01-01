# WebCraft 身份认证代理（Cloudflare Worker / Fly.io）

[English](README.md) | **简体中文**

这是一个无第三方运行时依赖的小型 WebCraft 身份认证中继，同时提供临时两人 P2P 局域网房间的**纯信令**后端：为 WebCraft 浏览器端所需的八条微软、Xbox 和 Minecraft 身份认证请求补充 CORS 响应头，并在 `/v1/p2p/rooms...` 下提供房间信令 API。上游不返回浏览器可用的 CORS 头，所以页面不能直接调用；认证代理只转发到**硬编码的八个 HTTPS 上游端点**。同一套处理器既可作为 Cloudflare Worker（`src/index.js`）运行（每个房间一个 Durable Object），也可作为普通 Node.js HTTP + WebSocket 服务运行并已配置 Fly.io 镜像（`src/fly.js`、`Dockerfile`、`fly.toml`，房间保存在单个进程的内存中）。除特别说明 Fly.io 的章节外，下文“Worker”泛指共享请求处理器。

它**不是**通用代理：不支持任意 URL、开放重定向、转发 Cookie、跟随上游重定向、日志、遥测或第三方依赖。P2P 房间只做**信令**：不提供 TURN、不中继游戏数据或媒体，信令完成后浏览器直接互连。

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

### P2P 信令房间

- 信令后端会看到房间 ID、加入尝试以及中转中的瞬时信令消息（SDP offer/answer 与 ICE candidate，可附带策略/NAT 提示）。SDP 和 candidate 可能包含本机或反射 IP 地址与端口；除 HTTPS/WSS 之外没有端到端加密，因此 Worker/Fly 运维者在消息中转期间可以看到这些元数据，即使源码不写任何日志。请同样保持平台日志/Tracing 关闭。
- 邀请码和成员 token 只以 SHA-256 哈希形式存储；两者只出现在 JSON 响应体、`Authorization` 头或 WebSocket 首帧中，绝不放进 URL。Worker 源码不记录请求头、请求体、token、邀请码或信令载荷，错误消息均为固定短文本。
- 不签发 TURN 凭据，也不中继任何媒体/游戏流量。STUN 配置（如有）完全在客户端，与本服务无关。房间对象只保存有界的信令元数据（见 `src/room.js` 的 `P2P_LIMITS`），房间结束后清除 offer/answer 状态。
- `ALLOWED_ORIGINS` 仍然只用于浏览器边界；房间授权靠邀请码和成员 token。任何在有效期内拿到邀请码（尚未被使用）或成员 token 的人都可以使用房间，请把它们当作房间凭据。

## 仓库结构

```text
src/policy.js         路由表、请求头白名单、Origin 解析、数值限制
src/index.js          共享 fetch 处理器：CORS、校验、转发、响应头清理
src/http.js           共享的 JSON/CORS 响应辅助与有界请求体读取
src/room.js           P2P 房间状态机（纯 JS）、限制、配置、WS 消息校验
src/room-do.js        Cloudflare Durable Object 适配器（每房间一个 P2PRoom、alarm、休眠 WebSocket）
src/p2p-memory.js     Node/Fly 单进程内的内存房间命名空间与定时器
src/ws-node.js        极简 RFC 6455 Node WebSocket 服务端适配（无第三方依赖）
src/fly.js            Node.js HTTP + WebSocket 适配器 / Fly.io 进程入口
test/policy.test.js   policy 单元测试
test/worker.test.js   使用模拟 fetch 的 Worker 契约测试
test/fly.test.js      在回环套接字上测试 Fly.io Node 适配器
test/room.test.js     P2P 房间状态机单元测试（协议、轮次、定时器、重连宽限）
test/p2p-do.test.js   使用伪 Durable Object state/storage 的 DO 适配器测试
test/p2p-fly.test.js  Fly 适配器真实 HTTP + WebSocket 集成测试
scripts/workerd-smoke.mjs 本地 workerd 烟雾测试（认证 + P2P 信令）
wrangler.toml         Cloudflare 部署示例配置（仅占位值）
fly.toml              Fly.io 部署示例配置（app 为占位名）
Dockerfile            Node 22 镜像，无构建步骤、无依赖
package.json          ESM、测试脚本、无运行时依赖
README.md             英文说明与部署流程
README.zh-CN.md       本中文说明与部署流程
LICENSE               MIT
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

通过环境变量配置（Cloudflare 的 `[vars]`/仪表板，或 Fly.io 的 `[env]`/`fly secrets`）。认证部分不需要 KV、D1、R2、服务绑定或构建步骤；P2P 需要 Worker 配置一个 Durable Object 命名空间绑定（`P2P_ROOMS`），Node/Fly 版不需要任何外部存储。

| 变量 | 必需 | 默认 | 含义 |
| --- | --- | --- | --- |
| `ALLOWED_ORIGINS` | 是 | 无 | 逗号分隔的精确页面 Origin；字面量 `null` 仅为离线 HTML 显式开启。缺失、为空、含通配符或格式错误时以 `503` 禁用 Worker。 |
| `UPSTREAM_TIMEOUT_MS` | 否 | `12000` | 上游交换时限，包括读完整个响应体。仅正整数；非法/非正值退回 `12000`，大于 `30000` 夹到 `30000`。 |
| `MAX_BODY_BYTES` | 否 | `16384` | 分别应用于请求体与上游响应体的字节上限。仅非负整数，非法值退回 `16384`；`0` 取消限制（无界内存缓冲，不建议）。 |
| `P2P_INVITE_TTL_MS` | 否 | `120000` | 邀请码有效期（100 ms..1 小时），见“P2P 局域网房间”一节。 |
| `P2P_SESSION_TTL_MS` | 否 | `90000` | guest 加入后的会话有效期（100 ms..24 小时）。 |
| `P2P_RECONNECT_GRACE_MS` | 否 | `10000` | WebSocket 断开后的重连宽限（0..60 秒）。 |
| `P2P_TOMBSTONE_TTL_MS` | 否 | `300000` | 终态房间保留时长（100 ms..1 小时）。 |

超时从上游 fetch 前开始，响应完整或失败时清除；计时器 abort 上游 `AbortSignal`（同时中止 body 读取），客户端断开（`request.signal`）也会中止上游。尚在读取的请求体不包含在上游超时内。默认情况下一次请求两方向最多各缓冲 16 KiB（合计 32 KiB，另加运行时开销）。

Fly.io Node 适配器把客户端请求体作为流交给同一个处理器，因此 `MAX_BODY_BYTES` 在读取过程中生效，不会先完整缓冲客户端上传。它把客户端断开映射到处理器的 `AbortSignal`，并复用完全相同的路由、来源检查、超时、响应头清理、错误 JSON 与 `HEAD` 行为。对 `/v1/p2p/` 路径，适配器还负责 WebSocket 升级（`src/ws-node.js`）并在同一端口提供内存房间。适配器不写请求日志。`PORT`（默认 `8080`）和 `HOST`（默认 `0.0.0.0`）只控制 Node 监听。

## WebCraft 如何调用

浏览器认证库本身不需要改源码；缺少有效网关配置时，登录会报告“未配置认证网关”，没有直连或第三方中转回退。

主要部署方式是在主仓库根 `webcraft-version.json` 设置基础地址后再构建：

```json
{
  "authProxyUrl": "https://<your-worker>.<your-subdomain>.workers.dev"
}
```

`scripts/stage_site.py` 将值写入暂存 HTML 的 `<meta name="webcraft-auth-proxy-url" ...>`；`scripts/make_offline.py` 把同一设置嵌入离线单文件 HTML。单次离线打包可用 `python scripts/make_offline.py --web site --auth-proxy-url https://webcraft-auth.example.workers.dev` 覆盖暂存元数据，无需修改生成文件；不传 `--auth-proxy-url` 时沿用暂存值，传空字符串 `--auth-proxy-url ""` 则不输出该标签。不要手改生成的 `site/` 或离线产物，不要仅为配置网关而升级 `webcraft-version.json` 的发布版本。部署也可在认证库初始化前设置运行时全局 `window.__webcraftAuthProxyUrl`；认证库优先它，其次 meta 标签。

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

## P2P 局域网房间（仅信令）

房间功能只在信令层面工作：服务端为房间配对、授权两个成员（一个 `host`、一个 `guest`）、在两个 WebSocket 之间按 FIFO 转发 SDP/ICE 信令，并执行轮次与状态机规则；之后浏览器直接建立 P2P 连接。**服务端不转发游戏数据或媒体，不提供 TURN 凭据，也不参与 ICE 连接本身。** 适用于临时、同局域网/小范围使用的房间；跨 NAT 连通性取决于客户端自己的 STUN/网络环境。

### 房间格式

- `inviteCode`：创建响应返回的随机 **10 位大写字母/数字邀请码**（字符集 `0-9A-Z`，单次使用、默认 120 秒有效）。它是玩家在 WebCraft 中复制的完整房间码。**加入时通过 JSON 请求体承载**：`POST /v1/p2p/rooms/{roomId}/join`，体为 `{ "inviteCode": "<创建响应中的 inviteCode>" }`。完整邀请码不放在 URL、头或 WebSocket 中。
- `roomId`：创建响应返回的 `w` 加邀请码前 5 位（共 6 字符，路由接受 `[A-Za-z0-9_-]{6,64}`），出现在 HTTP/WebSocket 的 URL 路径中。它只用于把请求路由到房间，本身不作为秘密，也不出现在日志里。由于 URL 会暴露前 5 位，真正的邀请秘密是后 5 位（约 25.8 bit）；整个 10 位码空间约 51.7 bit，因此短码只适合作为一次性、短时有效的房间凭据，不能当作长期密码或高熵 token。
- `memberToken`：创建（host）或加入（guest）响应返回的随机 43 字符 base64url 成员 token。之后放入 `Authorization: Bearer <memberToken>`（HTTP）或 WebSocket 首帧 `{ "type":"auth", "memberToken":"..." }`。
- 服务端只存邀请码与成员 token 的 SHA-256 哈希；邀请码在成功使用后立即失效。处理成功后 guest 加入时，会话到期时间延长为加入时间 + `P2P_SESSION_TTL_MS`，host 保持等待。

### HTTP API（JSON，均在 `/v1/p2p/` 下）

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| `POST` | `/v1/p2p/rooms` | 可选 `{ "version": 1 }`；空体亦可 | `201 { "version":1, "roomId", "inviteCode", "memberToken", "role":"host", "inviteExpiresAt", "expiresAt", "serverNow" }`（`expiresAt` 初始等于邀请到期） |
| `POST` | `/v1/p2p/rooms/{roomId}/join` | `{ "inviteCode": "<邀请码>" }` | `200 { "version":1, "roomId", "memberToken", "role":"guest", "expiresAt", "serverNow" }` |
| `POST` | `/v1/p2p/rooms/{roomId}/cancel` | `Authorization: Bearer <memberToken>`，无体 | 幂等 `200`：取消时 `{ "state":"cancelled", "by":"host"|"guest" }`；已终态返回 `{ "state":"completed"|"cancelled"|"timed-out"|"peer-left"|"expired", "by"?, "round"? }` |
| `GET` | `/v1/p2p/rooms/{roomId}/ws` | `Upgrade: websocket`（经 HTTPS 时用 `wss://`） | 101 后走 WebSocket 信令 |

`cancel` 是 WebSocket 不可用时的回退手段；取消成功会向仍连接的双方广播 `room-closed`。已是终态时返回原终态（取消仍报 `cancelled` 及原 `by`）。

所有 `/v1/p2p/` 响应复用 `ALLOWED_ORIGINS` 的 CORS 规则（含显式 `null`；绝不通配），每个响应也带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Vary: Origin`。HTTP 错误统一为 `{ "error": { "code", "message" } }`：

| 状态 | `error.code` | 含义 |
| --- | --- | --- |
| 400 | `invalid_request` / `unsupported_version` / `invalid_room_id` | JSON 非法、版本不是 1、roomId 格式不符或字段缺失/超限 |
| 401 | `unauthorized` | `cancel` 缺少或携带无效/非该房间成员 token |
| 403 | `origin_not_allowed` | `Origin` 不在 `ALLOWED_ORIGINS` |
| 403 | `invite_invalid` | 邀请码错误、已用、已过期或房间不可加入（统一非枚举错误，不区分原因） |
| 404 | `not_found` | 未知房间或路径 |
| 405 | `method_not_allowed` | 方法不符；带 `Allow` |
| 413 | `payload_too_large` | 请求体超过 4 KiB |
| 429 | `too_many_attempts` | 加入失败次数过多（默认 10 次/10 分钟后封 60 秒；带 `Retry-After`）；或 WebSocket 消息过于频繁/过大 |
| 503 | `p2p_not_configured` / `p2p_unavailable` / `p2p_bad_response` | 未配置 `P2P_ROOMS` 绑定（Node 版不会出现）；Durable Object 调用失败；DO 返回了意外的响应 |
| 426 | `upgrade_required` | 访问 `/ws` 时未带有效 Upgrade 头 |

### WebSocket 协议

连接 `/v1/p2p/rooms/{roomId}/ws`（浏览器经 HTTPS 页面时使用 `wss://`；本地 `http` 页面可用 `ws://`）。带 `Origin` 的连接必须命中 `ALLOWED_ORIGINS`（含显式 `null`），否则握手阶段 `403`；无 `Origin` 的非浏览器客户端被允许（与 CORS 一样不是身份认证）。服务器不记录任何帧内容。

1. 客户端连接后 **5 秒内**发送首帧 `{ "type":"auth", "memberToken":"..." }`。成功则服务端发送 `{ "type":"ready", "role":"host"|"guest", "state":"waiting"|"open"|…, "round": <n>, "expiresAt": <epochMs> }`。
2. 当双方均已认证时，向 host 发送 `{ "type":"peer-joined" }`（guest 只收到自己的 `ready`），房间进入 `open`，轮次 `round` 从 0 开始；host 随后发起 `offer` 回合。
3. 任一方 WebSocket 非预期断开：对端收到 `{ "type":"peer-offline" }`，该成员有 `P2P_RECONNECT_GRACE_MS`（默认 10000ms）宽限。宽限内同一 `memberToken` 重连：先收 `ready`，对端收到 `{ "type":"peer-online" }`，随后可继续信令（轮次保留）。宽限耗尽则房间进入终态 `reason:"peer-left"`（这是自动超时，**不会**被记录或广播为手动 `cancelled`）。首个意外断开本身不会结束房间。
4. 客户端发送信令：`{ "type":"signal", "data": <inner> }`；服务端校验后按到达顺序（FIFO）转发给对端：`{ "type":"signal", "from":"host"|"guest", "data": <inner> }`。允许的 `<inner>`：

   | `inner.type` | 发送方 | 字段与规则 |
   | --- | --- | --- |
   | `offer` | 仅 host | `round` 为严格递增整数（≥1，从 1 开始），`sdp` 字符串 ≤32 KiB，`strategy` 字符串 ≤128 字节（可缺省），可选 `nat` 提示对象（≤8 KiB） |
   | `answer` | 仅 guest | `round` 必须等于当前 `offer` 的轮次，`sdp` 同上，可选 `strategy`/`nat` |
   | `candidate` | 双方 | `round` 等于当前轮次，`candidate` 字符串 ≤4 KiB，`sdpMid` 为字符串或 `null`，`sdpMLineIndex` 为整数或 `null`，可选 `usernameFragment` 字符串或 `null`；允许空 `candidate`（end-of-candidates） |
   | `attempt-failed` | 双方 | `round` 等于当前轮次，可选 `reason`（≤256 字节） |
   | `connected` | 双方 | `round` 等于当前轮次，可选 `candidateType`（≤64 字节）；**必须包在 `signal` 信封内** |

   角色不符、轮次不是当前轮次（或非整数/越界）、字段缺失/类型错误/超限的消息不会被转发或缓冲，服务端返回 `{ "type":"error", "code":"invalid_signal"|"wrong_role"|"wrong_round"|"missing_field"|"message_too_large", "message": "..." }`。已转发但后到的旧轮次 candidate 同样被 `wrong_round` 拒绝。
5. 任一方发送 `{ "type":"signal", "data":{ "type":"connected", "round": <当前轮次> } }`：房间**先到者获胜**进入 `completed`，清空 offer/answer/candidate 状态并停止信令，向双方广播 `{ "type":"room-closed", "reason":"completed", "round": n }`，随后以 1000 正常关闭连接。`connected` 之后的其他信令（含对方迟到的 `connected`）被忽略。
6. 任一方发送 `{ "type":"cancel" }`：房间以发送者的角色作为 `by` 进入 `cancelled`，双方收到 `{ "type":"room-closed", "reason":"cancelled", "by":"host"|"guest" }`。`completed`、`cancelled`、`timed-out`、`peer-left`、`expired` 一旦发生即不可被后续 `connected`/`cancel` 覆盖；重复 `cancel` 返回原终态（重连或 HTTP 查询同）。
7. 超时由服务端绝对时间 `expiresAt` 决定：会话到期 → `{ "type":"room-closed", "reason":"timed-out" }`；host 等待期间邀请到期（无 guest 成功加入）→ `reason:"expired"`。`expiresAt` 在 `ready` 中给出；每次 `peer-online`/`ready` 携带最新值。
8. `{ "type":"ping" }` → `{ "type":"pong" }`。其它常见错误：`{ "type":"error", "code":"auth_required"|"auth_failed"|"auth_timeout"|"invalid_message"|"invalid_signal"|"wrong_role"|"wrong_round"|"missing_field"|"message_too_large"|"rate_limited"|"peer_offline"|"room_not_found", "message": "..." }`；认证失败或限流后服务端以 1008 关闭，消息过大以 1009 关闭；同一成员发起新连接会以 4001 关闭旧连接。

服务端永不在错误消息中回显 SDP、token、邀请码或原始载荷。认证失败、超时、角色错误、轮次错误都不会被转发。

### 默认配置与上限

所有 P2P 配置都通过环境变量提供（Cloudflare 的 `[vars]`/仪表板或 Fly.io 的 `[env]`；见 `wrangler.toml`/`fly.toml` 示例）。非法值回退默认值；超出范围的数值会被夹取：

| 变量 | 默认 | 夹取范围 | 说明 |
| --- | --- | --- | --- |
| `P2P_INVITE_TTL_MS` | `120000` | 100 ms .. 1 小时 | 邀请码有效时长；`expiresAt` 初始等于邀请到期 |
| `P2P_SESSION_TTL_MS` | `90000` | 100 ms .. 24 小时 | guest 成功加入后的会话有效期；到期为 `timed-out` |
| `P2P_RECONNECT_GRACE_MS` | `10000` | 0 .. 60 秒 | 断开后的重连宽限 |
| `P2P_TOMBSTONE_TTL_MS` | `300000` | 100 ms .. 1 小时 | 终态房间保留（供幂等查询/重连）后清理的时长 |

硬上限（`src/room.js` 的 `P2P_LIMITS`）：WebSocket 单帧 48 KiB、SDP 32 KiB、candidate 4 KiB、strategy 128 字节、nat 8 KiB、reason 256 字节、candidateType 64 字节、`sdpMid`/`usernameFragment` 256 字节、token 512 字节、邀请码最多 256 字节（新房间格式固定为 10 位 `0-9A-Z`，仍拒绝超限输入）、HTTP 请求体 4 KiB、轮次 1..1,000,000；每 10 秒最多 300 条客户端消息，超出报 `rate_limited`；5 秒内未认证即 `auth_timeout`；邀请/聊天帧超限直接报错而不缓冲。

### 存储与清理

- **Cloudflare Durable Object（`src/room-do.js`，类 `P2PRoom`）**：每个房间一个 DO，房间状态机及终态墓碑保存在 DO 存储的单个 `room` 键下（含邀请码/成员 token 的哈希、到期时间；offer/answer 仅当前轮次的 SDP/策略/nat 元数据，受大小上限约束）。candidate 与其它瞬时信令只在两个 WebSocket 间按 FIFO 转发、**不写入存储**；房间终态时立即清除 offer/answer/邀请码哈希，墓碑保留 `P2P_TOMBSTONE_TTL_MS` 后由 alarm 清理。DO 的 alarm 取下一个最近截止时间（邀请到期、会话到期、断线宽限、认证超时、清理）。WebSocket 通过 Durable Object Hibernation API 接收，socket attachment 只保存角色与限流/认证计数；休眠唤醒后从 `ctx.getWebSockets()` 恢复。
- **Node / Fly（`src/fly.js` + `src/p2p-memory.js` + `src/ws-node.js`）**：房间保存在单进程的 `Map` 中，由进程内定时器驱动；无 Redis、无跨进程共享、无持久化。单实例（`fly.toml` 示例已固定 `min_machines_running=1`、`max_machines_running=1` 并关闭自动停机）。进程重启/崩溃会丢失全部房间及墓碑，已连接双方会断开；客户端应把它视为房间失效并重新创建。不要在 P2P 场景使用多实例或自动扩缩容。
- 客户端在旧版仅认证 Worker 上请求 `/v1/p2p/...` 会得到 `404`；客户端应把 404 当成“服务端不支持 P2P，回退到本地模式”的信号。

## 本地测试

需要 Node.js 20+（本项目在 Node v26.7.0 上测过），无依赖、无需安装。测试模拟 `globalThis.fetch`，不访问外网上游、不需要凭据。Fly 适配器测试（`test/fly.test.js` 与 `test/p2p-fly.test.js`）会在本机回环地址启动临时 HTTP + WebSocket 服务，实际走通 Node 的请求/响应与升级/信令桥接；`test/p2p-do.test.js` 用伪 Durable Object state/storage/socket API 测试 `P2PRoom` 适配器：

```sh
npm test
# 或
node --test
```

有些受限沙箱禁止 Node 默认测试隔离所需的子进程启动；此时用单进程运行同一套测试：

```sh
node --test --test-isolation=none
```

只跑本次新增的 P2P 测试（单进程，约 4 秒）：

```sh
node --test --test-isolation=none test/room.test.js test/p2p-do.test.js test/p2p-fly.test.js
```

语法与脚本检查：

```sh
npm run check
```

有 Wrangler 时先做不部署、不用账户的本地打包检查：

```sh
npx wrangler deploy --dry-run --outdir ../_work/worker-dry-run
```

### 用真实本地 `workerd` 运行（需要 Wrangler/workerd）

在一个终端启动本地 Wrangler/workerd，在另一个终端跑默认烟雾测试（不需要 Cloudflare 账户，也不访问上游）：

```sh
npx wrangler dev --port 8792
WORKERD_URL=http://127.0.0.1:8792 npm run test:workerd
```

默认检查认证部分的允许/不允许来源预检、未知路径、错误方法、禁止的预检头和超限请求，以及 P2P 部分：创建房间、错误/复用邀请码被拒、host+guest 经真实 WebSocket 完成 `offer`/`answer`/`candidate`/`connected` 并收到 `room-closed`、HTTP `cancel` 回退与幂等。本工作区在 P2P 改造后未安装 Wrangler/workerd，因此该脚本的 P2P 部分只在本地 `node src/fly.js` 上运行过（见“验证状态”）。

若还要验证真实上游转发，设置 `WORKERD_LIVE=1`：

```sh
WORKERD_URL=http://127.0.0.1:8792 WORKERD_LIVE=1 npm run test:workerd
```

活测走本地 `workerd` 到真实微软/Xbox/Mojang 上游，但在八条路由中只用未认证请求或故意无效的非账户输入：未认证 profile `GET` 得 `401`；有效设备码启动得 `200` 及预期字段；无效设备码轮询得 `400 invalid_grant`；无效 XBL ticket `401`；无效 XSTS token `400`；无效 Minecraft 令牌登录/证书 `401`；无效会话加入载荷 `403`。每项核对状态及清理后的 CORS/安全头。脚本只打印用例名和状态，不打印/保存临时 device code、user code，不使用微软账户、有效 token 或成功登录；设备码到期自然失效。它不会验证成功认证后的真实响应、证书大小或完整 OAuth 流程。

单元/集成测试覆盖八条路由精确匹配、相似前缀、主机大小写、编码穿越及反斜杠点段；每条允许路由的固定 HTTPS 上游、方法、转发头集合、字节体、`redirect: 'manual'` 与 `AbortSignal`；查询串原样保留；CORS Origin 校验及伪造头；请求上限/流式溢出/声明的 Content-Length 虚假/不可读流；上游重定向、网络错误、超时、超限响应及安全头清理；超时配置夹取/取消/清理；`HEAD` 的无 body 错误等。

Fly 适配器额外覆盖：不访问上游的允许来源预检；经共享处理器转发允许的 POST（查询串、头、字节体原样）；上游响应头清理；拒绝不允许的来源；读取请求流时执行大小上限；上游超时返回 `504`；缺少配置时 fail-closed；`HEAD` 无响应体；监听配置校验。

P2P 新增测试覆盖：房间创建/加入/认证、`inviteCode` 单次使用与非枚举 `invite_invalid`、发起者重复加入被拒、角色/轮次校验（旧轮次、乱序、非整数、越界）、offer/answer/candidate/attempt-failed/connected 转发与 candidate FIFO 顺序、`nat` 提示透传、超限/字段缺失/非法 JSON、`connected` 先到先得且不被后续消息覆盖、`cancel` 与超时竞争及幂等、首次意外断线不记为取消、宽限内重连 `peer-offline`→`peer-online`、宽限耗尽 `peer-left`、邀请到期 `expired`、会话到期 `timed-out`、按需 alarm/清理与墓碑、Durable Object 存储恢复与 WebSocket 休眠恢复、CORS/Origin/非浏览器连接、认证 5 秒超时、限流与超大消息、真实 HTTP + WebSocket 端到端流程（Node）。测试使用可控时钟与极短 TTL（如 100 ms），`test/p2p-fly.test.js` 约 3 秒完成。

手动在回环地址验证 P2P 信令（不需要 workerd）：一个终端执行 `ALLOWED_ORIGINS='https://example.com' PORT=8791 node src/fly.js`，另一个终端执行 `WORKERD_URL=http://127.0.0.1:8791 WORKERD_ORIGIN=https://example.com npm run test:workerd`（脚本会打印 16 项检查状态，不打印 token/SDP）。

## 部署（由部署者完成）

本仓库交付时**未部署到 Cloudflare**，没有使用 Cloudflare 账户、凭据或远程资源；本地实测运行时为 Wrangler `4.169.1`。下面由你用自有账户操作，仓库不需要秘密。

1. **准备。** 安装 Node.js 20+，准备已启用 Workers 的 Cloudflare 账户。Wrangler 故意不是本包依赖，由 `npx` 获取。在仓库目录检查：

   ```sh
   node --version
   npx wrangler whoami
   ```

   未登录则执行 `npx wrangler login`，在你自己的浏览器中批准。不要提交 `.wrangler/`、`.dev.vars` 或 API token。
2. **修改 `wrangler.toml`。** 保留 `main = "src/index.js"`；`name` 选账户内唯一 Worker 名；`compatibility_date` 保持 Wrangler 支持的日期。把 `[vars] ALLOWED_ORIGINS` 的 `https://example.com` 占位值换为精确页面 Origin，可逗号多值，例如 `"https://game.example.com,http://localhost:8000"`；仅离线 `file://` 确实需要时追加 `, null`，绝不用 `*`。`UPSTREAM_TIMEOUT_MS` 默认 `12000`、`MAX_BODY_BYTES` 默认 `16384`。保留 `[[durable_objects.bindings]]`（`name = "P2P_ROOMS"`、`class_name = "P2PRoom"`）与 `[[migrations]]`（`tag = "v1"`、`new_sqlite_classes = ["P2PRoom"]`）：首次部署会创建 SQLite 后端的 Durable Object 类，之后每个房间对应一个 `P2PRoom` 实例；删除绑定或类名改错会使 P2P 请求返回 `503 p2p_not_configured`。P2P 可选计时器 `P2P_INVITE_TTL_MS`、`P2P_SESSION_TTL_MS`、`P2P_RECONNECT_GRACE_MS` 在示例 `[vars]` 中按默认值给出，`P2P_TOMBSTONE_TTL_MS` 默认 `300000`。`workers_dev = true` 可直接得到默认 `workers.dev` 地址，不需要自定义域、路由记录、账户 id 或 API token；自定义域/反向代理时同样需要支持 WebSocket 升级，HTTPS 页面须使用 `wss://`，并确保代理转发 `Upgrade`/`Connection` 且不会因缓冲/超时中断信令连接。
3. **关闭日志。** 示例已设 `[observability] enabled = false`。不要为该 Worker 开启 Workers Logs、Tail Workers、Logpush、Tracing 或仪表板/WAF 请求体采集，也不要加日志中间件，因为认证请求/响应包含真实令牌，P2P 房间也会中转带 IP 的 SDP/candidate 与成员凭据；源码不打印它们。若所用 Wrangler 不识别该表，可删表但要在仪表板确认关闭。Cloudflare 自身的边缘请求元数据不在 Worker 控制内。
4. **校验并部署。** 先跑不消耗账户额度的本地检查：

   ```sh
   npm test
   npm run check
   npx wrangler deploy --dry-run
   npx wrangler deploy
   ```

   最后一条按当前目录修改后的配置校验并上传 `src/index.js`，并在首次部署（或迁移变更）时应用 Durable Object 迁移 `v1`。已部署过的旧版仅认证 Worker 不包含 `P2PRoom` 类，必须用这些文件重新部署才能启用 P2P；客户端应对 `/v1/p2p/...` 的 `404` 做回退处理。首次用新名称部署正常会输出类似 `https://webcraft-auth-proxy.<your-subdomain>.workers.dev` 的地址；以你的账户实际输出为准，**只保留 Worker 根地址**，客户端会自行加 `/v1/auth/...` 与 `/v1/p2p/...`。以后更新变量后重新 `npx wrangler deploy` 即可；认证部分不存用户数据，P2P 仅在每个房间的 `P2PRoom` 中保存哈希凭据与有界信令元数据，墓碑到期后清理。已上线后不要删除绑定或迁移；回退到不含该绑定的旧版本会使 P2P 返回 `503 p2p_not_configured` 并丢失进行中的房间。需要回退时用 `npx wrangler rollback` 或仪表板。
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

### Fly.io 部署（由部署者完成）

仓库已包含 Fly.io 配置并在本机用 Node.js 验证过适配器，但本工作区**未执行 Docker 构建、未部署到 Fly.io、也未使用任何 Fly.io 凭据或 secrets**。Node 适配器只依赖内置模块，无需 `npm install`。

1. **安装并登录 Fly.io CLI。** 安装 `flyctl`，执行 `fly auth login` 与 `fly auth whoami` 检查权限。API token 不要写进仓库或命令历史。使用 Fly.io 远程构建机不需要本机安装 Docker；如要本机构建镜像则安装 Docker。
2. **选择 app 名与区域。** 编辑 `fly.toml`，把全局唯一的占位名 `app = "webcraft-auth-proxy-change-me"` 换成你的名称，并把 `primary_region` 改为适合访问的地区（示例 `sin`）。保留 [`Dockerfile`](Dockerfile) 和 `internal_port = 8080`；`force_https = true` 让 Fly.io 终止公网 TLS 并重定向明文 HTTP。示例已固定单台常驻机器（`auto_stop_machines = "off"`、`min_machines_running = 1`、`max_machines_running = 1`），因为 P2P 房间保存在进程内存中；不要为 P2P 使用多实例或自动停机，否则不同机器/重启会丢失或分裂房间状态。HTTPS 页面用 `wss://` 连接（Fly 终止 TLS）；若前置自己的反向代理，必须转发 `Upgrade`/`Connection` 头并避免会切断空闲 WebSocket 的缓冲/超时设置。
3. **设置浏览器来源，不写进公开配置。** `fly.toml` 故意不提供 `ALLOWED_ORIGINS`，未配置的机器会 fail-closed（`503 proxy_not_configured`）。用 Fly.io secret 设置为精确页面 Origin（只有协议、主机、可选端口）：

   ```sh
   fly secrets set ALLOWED_ORIGINS='https://game.example.com'
   # 多个精确来源：逗号分隔且整体由 shell 引用
   fly secrets set ALLOWED_ORIGINS='https://game.example.com,http://localhost:8000'
   # 只有确实要允许 file:// 构建认证时才添加显式 null
   fly secrets set ALLOWED_ORIGINS='https://game.example.com,null'
   ```

   绝不能使用 `*`、带路径或末尾斜杠的 Origin。`ALLOWED_ORIGINS` 是 CORS 边界，不是用户认证，也不是机密；放在 Fly.io secret 是为了不把具体部署值提交到仓库。`fly secrets set` 更新后会重启机器。可选的 `UPSTREAM_TIMEOUT_MS` 与 `MAX_BODY_BYTES` 已在 `[env]` 写为共享默认值；P2P 计时器 `P2P_INVITE_TTL_MS`、`P2P_SESSION_TTL_MS`、`P2P_RECONNECT_GRACE_MS` 同样在 `[env]` 中，可按需用 `fly secrets set` 或修改 `fly.toml` 覆盖（`P2P_TOMBSTONE_TTL_MS` 默认 `300000`）。Fly.io 通过 `[env]` 注入 `PORT=8080`，缺失时进程也默认 `8080`；HTTP 与 WebSocket 共用这一个端口。
4. **隐私与运维控制。** 服务不打印请求、头、响应体或异常日志，但流量含实时令牌，P2P 中还会中转 `auth` 首帧里的成员 token 以及带 IP 的 SDP/candidate，不要加请求日志中间件、body 采集或 APM agent。Fly.io 机器/边缘必须处理 TLS 终止后的流量并保留平台运维日志；请检查组织的日志与保留设置，只让可信运维者访问机器。镜像以非特权 `node` 用户运行。`force_https` 防止公网明文入口，但不能代替访问控制。与 Cloudflare 版一样，不带 `Origin` 的非浏览器调用者可直接调用固定路由，CORS 不认证调用者；若担心额度被滥用，可在平台边缘加不记录 body 的限流。
5. **部署前本地验证。** 在本仓库执行：

   ```sh
   npm test
   npm run check
   ```

   也可在回环地址直接启动 Node 版本（换成自己的来源与端口）：

   ```sh
   ALLOWED_ORIGINS='https://game.example.com' PORT=8787 npm start
   ```

   在另一终端测试允许与不允许的预检：

   ```sh
   curl -i -X OPTIONS \
     'http://127.0.0.1:8787/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode' \
     -H 'Origin: https://game.example.com' \
     -H 'Access-Control-Request-Method: POST' \
     -H 'Access-Control-Request-Headers: content-type'
   curl -i -X OPTIONS \
     'http://127.0.0.1:8787/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode' \
     -H 'Origin: https://not-allowed.example' \
     -H 'Access-Control-Request-Method: POST'
   ```

   第一条应为 `204` 并精确回显 Origin；第二条应为 `403 origin_not_allowed` 且无允许来源头。不要把活 token、设备码或响应体保存进检查产物。若本机已装 Docker 且想先验证镜像，可执行 `docker build -t webcraft-auth-proxy .`，再执行 `docker run --rm -p 8787:8080 -e ALLOWED_ORIGINS=https://game.example.com webcraft-auth-proxy`；本工作区未运行 Docker 构建。
6. **创建并部署应用。** 在仓库根可用 `fly launch --no-deploy` 审核或直接查看 `fly.toml`，再执行 `fly deploy`。若 app 尚不存在，可先 `fly apps create <globally-unique-name>` 并同步修改 `fly.toml` 的 `app`，或使用 `fly launch` 按已提交配置创建。首次部署构建固定 Node 22 slim 镜像、启动一台机器并输出公网 `https://<your-app>.fly.dev` 地址。用 `fly status` 与 `fly logs` 检查。回退可用 `fly releases` / `fly deploy --image <previous-image>` 或重新部署旧提交；没有数据库或持久卷需要迁移。
7. **让 WebCraft 指向 Fly.io 地址。** 在主仓库根 `webcraft-version.json` 把 `authProxyUrl` 设为公开 Fly.io 根地址，例如 `"authProxyUrl": "https://your-app.fly.dev"`，不要加 `/v1/auth`。按前文重新 stage/构建 WebCraft；改 secret 或区域不需重建客户端，但改公网主机名需要。`ALLOWED_ORIGINS` 写 WebCraft 页面的 Origin，不是 Fly.io app 的 Origin。部署后先用 `curl` 验证公网预检，再在浏览器 Network 面板确认实际登录。Cloudflare Worker 与 Fly.io 两个入口可只切换这个构建设置；协议与路由契约完全相同。

不要把 `.fly/` 或本机 Docker 状态提交进仓库。机器内的 `/app` 只包含 `package.json`、`src/` 和基础镜像；由于没有依赖，不打包 `node_modules`。

## 验证状态与限制

已在本地验证：

- Node 内置测试套件全部通过（93 项）：50 项既有认证测试（43 项针对模拟 `fetch` 的 Worker/policy 测试，7 项回环套接字上的 Fly.io 适配器集成测试）、23 项房间状态机单元测试、11 项使用伪 Durable Object state/storage/socket API 的 `P2PRoom` 适配器测试、9 项经 `src/fly.js` 的真实 HTTP + WebSocket 回环集成测试（不访问外网）；`npm run check` 语法检查通过；
- `scripts/workerd-smoke.mjs`（认证检查 + P2P 信令检查：创建、10 位短码与路由前缀一致性、错误/复用邀请码被拒、host+guest WebSocket 认证、offer/answer/candidate/`connected`、`room-closed`、HTTP cancel 回退）在回环地址对 `node src/fly.js`（`ALLOWED_ORIGINS=https://example.com`、默认 P2P 计时器）通过全部 16 项检查；
- `src/fly.js` 在同一端口处理 WebSocket 升级；Node 集成测试实际走通双客户端流程（candidate FIFO、`connected` 先到先得、重连宽限 `peer-offline`/`peer-online`/`peer-left`、邀请到期与会话到期通知）；
- 认证部分早期交付（P2P 改造之前）曾在 Wrangler `4.169.1`/真实本地 `workerd` 上通过 `npm run test:workerd` 及 `WORKERD_LIVE=1` 全部八路由非账户探针，并做过 `wrangler deploy --dry-run`；这些是历史记录，本次 P2P 改动后**未**在真实 workerd 上重跑。

未验证或不包含：

- 本次 P2P 环境未安装 Wrangler/`workerd`，`P2PRoom` Durable Object 适配器（alarm、Hibernation WebSocket）**未**在真实本地 `workerd` 上运行，也未部署到 Cloudflare；只用 `test/p2p-do.test.js` 的伪 DO API 验证。未使用 Cloudflare 账户，未上传任何内容；
- 未用真实浏览器 `RTCPeerConnection` 做端到端 WebRTC 测试；Node 集成测试使用脚本化信令客户端，未验证真实 offer/answer/candidate 收集、STUN 或 NAT 穿透；
- 未部署到 Fly.io，未在本工作区构建 Docker 镜像，未实测 Fly.io 的 TLS 终止、`wss://` 边缘升级、日志或平台限制；只在回环地址实测了 Node HTTP/WebSocket 适配器和共享处理器；
- 未用真实微软账户完成浏览器登录，未获取有效 Xbox/Minecraft 令牌或玩家证书，未测量成功流程的响应体大小；
- Cloudflare 运行时限制与行为（CPU 时间、Durable Object alarm/休眠计费、WebSocket 限制）未实测。

## 许可证

MIT，详见 `LICENSE`。
