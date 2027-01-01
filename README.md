# WebCraft Auth Proxy (Cloudflare Worker / Fly.io)

[English](README.md) | [简体中文](README.zh-CN.md)

A small, dependency-free authentication relay for a fixed set of browser requests from WebCraft, plus a signaling-only backend for temporary two-person P2P LAN rooms. Microsoft, Xbox, and Minecraft authentication endpoints do not send CORS headers, so a browser page cannot call them directly. The relay adds CORS responses for explicitly allowed origins while forwarding only to eight hard-coded HTTPS endpoints. The same handler also serves the `/v1/p2p/rooms...` signaling API: one Cloudflare Durable Object per room on Workers, or an in-memory room store inside the single Node.js/Fly.io process (`src/fly.js`, `Dockerfile`, `fly.toml`). Unless a section explicitly says Fly.io, “Worker” below refers to the shared request handler.

It is **not** a general-purpose proxy: there is no arbitrary URL forwarding, no open redirect, no cookie forwarding, no redirect following, no logging, no telemetry, and no third-party runtime dependency. P2P rooms are **signaling only**: there is no TURN server and no relay of game data or media; after signaling, browsers connect directly to each other.

## Threat model and privacy

**The Worker handles live credentials.** To relay requests it terminates TLS and can see:

- request paths and query strings;
- `Authorization` headers such as `Bearer` Minecraft tokens and Xbox/XSTS tokens;
- request bodies such as Microsoft OAuth access/refresh tokens and device codes, Xbox tokens, and Minecraft session-join payloads;
- response bodies such as new access/refresh tokens and player certificates.

Deploy this Worker only where you trust the operator and the Cloudflare account. Never use a public or third-party deployment of this code for your account tokens. The Worker source writes no logs and contains no telemetry or analytics, but the hosting platform still processes the traffic. Keep Workers Logs, Tail Workers, Logpush, tracing, and any other request/body capture **disabled**. Also check any dashboard, WAF, or proxy features you add: request-content logging would defeat this design.

`ALLOWED_ORIGINS` is a browser CORS boundary, not authentication. Like any CORS proxy, this endpoint is callable by non-browser clients that simply omit the `Origin` header (see [CORS behavior](#cors-behavior)); the Worker holds no secret and the eight upstream endpoints are public. Others can use your deployment's quota to obtain CORS headers for those same public endpoints. This Worker does not replace upstream authentication. If quota abuse matters, add rate limiting at the Cloudflare edge, without request-body logging.

The Worker does not verify the semantics of upstream JSON and does not protect against a malicious upstream or a compromised Cloudflare account. It buffers each allowed request or response body up to `MAX_BODY_BYTES` (default 16 KiB) in memory.

No credentials belong in this repository. `ALLOWED_ORIGINS` is not a secret. Keep local `.dev.vars` files and `.wrangler/` state out of git (they are ignored).

### P2P signaling rooms

- The signaling backend sees room identifiers, join attempts, and the transient signaling messages (SDP offers/answers and ICE candidates with optional strategy/NAT hints). SDP and candidates can contain local/reflexive IP addresses and ports. They are not end-to-end encrypted beyond HTTPS/WSS, so the Worker/Fly operator can observe them while in flight even though the source writes no logs. Keep platform logging/tracing off as described above.
- Invite codes and member tokens are stored only as SHA-256 hashes; both are delivered in JSON bodies/headers/first WebSocket frame, never in URLs. The Worker source does not log request headers, bodies, tokens, invite codes, or signaling payloads, and error messages are static strings.
- No TURN credentials are issued and no media/game traffic is relayed. STUN configuration (if any) is entirely client-side and independent of this service. The room object only holds bounded signaling metadata (`P2P_LIMITS` in `src/room.js`) and clears offer/answer state when the room ends.
- `ALLOWED_ORIGINS` still only restricts browsers; invite codes and member tokens are the room authorization. Anyone who obtains an invite code before it expires (or is used), or a member token, can use the room; treat both as room credentials.

## Repository layout

```text
src/policy.js        route table, header allowlist, origin parsing, numeric limits
src/index.js         shared fetch handler: CORS, validation, relay, sanitization
src/http.js          shared JSON/CORS response helpers and bounded body reading
src/room.js          P2P room state machine (pure JS), limits, config, WS message validation
src/room-do.js       Cloudflare Durable Object adapter (one P2PRoom per room, alarms, hibernated WebSockets)
src/p2p-memory.js    in-memory room namespace + timers for the Node/Fly process
src/ws-node.js       minimal RFC 6455 WebSocket server adapter for Node (no dependencies)
src/fly.js           Node.js HTTP + WebSocket adapter / Fly.io process entry point
test/policy.test.js  policy unit tests
test/worker.test.js  Worker contract tests using a mocked global fetch
test/fly.test.js     Fly.io Node adapter integration tests on loopback sockets
test/room.test.js    P2P room state machine unit tests (protocol, rounds, timers, reconnect grace)
test/p2p-do.test.js  Durable Object adapter tests with a fake Durable Object state/storage
test/p2p-fly.test.js Node integration tests: real HTTP + WebSocket through the Fly adapter
scripts/workerd-smoke.mjs  local workerd smoke assertions (auth + P2P signaling)
wrangler.toml        example Cloudflare deployment configuration (placeholders only)
fly.toml             example Fly.io configuration (placeholder app name)
Dockerfile           Node 22 image for Fly.io; no build step or dependencies
package.json         type: module, test scripts, no dependencies
LICENSE              MIT
```

## Route contract

The public URL format is:

```text
<worker-origin>/v1/auth/<upstream-host>/<exact-upstream-path>[?<raw-query>]
```

`<upstream-host>` and `<exact-upstream-path>` must match one of the rows below exactly (case-sensitive, no trailing slash, no extra segments). The query string is copied verbatim from the request URL and never changes the destination. The upstream URL is always `https://` followed by the fixed host and path from the table, plus the raw query.

| Method | Worker path (after `/v1/auth/`) | Fixed upstream URL | Used for |
| --- | --- | --- | --- |
| `POST` | `login.microsoftonline.com/consumers/oauth2/v2.0/devicecode` | `https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode` | Start Microsoft device-code sign-in |
| `POST` | `login.microsoftonline.com/consumers/oauth2/v2.0/token` | `https://login.microsoftonline.com/consumers/oauth2/v2.0/token` | Device-code polling and refresh-token exchange |
| `POST` | `user.auth.xboxlive.com/user/authenticate` | `https://user.auth.xboxlive.com/user/authenticate` | Xbox Live user authentication (XBL) |
| `POST` | `xsts.auth.xboxlive.com/xsts/authorize` | `https://xsts.auth.xboxlive.com/xsts/authorize` | Xbox XSTS authorization |
| `POST` | `api.minecraftservices.com/authentication/login_with_xbox` | `https://api.minecraftservices.com/authentication/login_with_xbox` | Exchange Xbox tokens for a Minecraft access token |
| `GET` | `api.minecraftservices.com/minecraft/profile` | `https://api.minecraftservices.com/minecraft/profile` | Read the Minecraft profile |
| `POST` | `api.minecraftservices.com/player/certificates` | `https://api.minecraftservices.com/player/certificates` | Fetch player certificates |
| `POST` | `sessionserver.mojang.com/session/minecraft/join` | `https://sessionserver.mojang.com/session/minecraft/join` | Join a multiplayer server session |

These eight endpoints are exactly the ones used by WebCraft's browser auth vault (`minecraft-web-auth-vault.js`) for device-code sign-in, token polling/refresh, XBL, XSTS, Minecraft login, profile, certificates, and session join. WebCraft sends these calls through its configured authentication gateway; the Worker is one such gateway. The calls send `Accept`, `Content-Type`, and (after login) `Authorization`. The Worker also forwards `X-XBL-Contract-Version` for compatibility.

### Method and path handling

- An allowed route with a different method returns `405 method_not_allowed` with an `Allow: OPTIONS, <route-method>` header. `HEAD` is not an allowed method; a `HEAD` request to an allowed route returns `405` with an empty body. Every response to a `HEAD` request is bodyless, including `404`, `403`, `503`, and `500` error responses; headers such as `Allow` and the CORS/security headers are preserved.
- `OPTIONS` is handled as CORS preflight (see below).
- Every other path, including similar prefixes, extra segments, trailing slashes, wrong host casing, and encoded/raw traversal attempts, returns `404 not_found`. The pathname is matched after URL normalization, so dot segments either resolve to an unknown path (404) or to the same fixed route, which still can only reach that route's fixed upstream.
- `GET /minecraft/profile` never reads or forwards a request body. For `POST` routes, the request body is forwarded byte-for-byte, including binary data; an empty body is allowed. Request bodies above `MAX_BODY_BYTES` return `413 payload_too_large`.

### Forwarded request headers

Only these four client headers are considered; missing ones are omitted:

| Header | Notes |
| --- | --- |
| `Accept` | Forwarded verbatim when present |
| `Authorization` | Forwarded verbatim when present (for example `Bearer <minecraft-token>`) |
| `Content-Type` | Required by some upstream calls; forwarded verbatim when present |
| `X-XBL-Contract-Version` | Forwarded when present; not required by the current WebCraft calls |

Everything else is dropped, including `Cookie`, `Origin`, `Referer`, `Host`, `X-Forwarded-*`, `X-Real-IP`, `Forwarded`, `Sec-Fetch-*`, `User-Agent`, and any custom header. `Content-Length` is not copied; the request body is relayed as a byte array and the runtime decides how to frame it. No default headers are added.

The Worker never sends credentials to upstream and never uses an upstream-set cookie.

### Response handling

- Upstream `3xx` responses (300–399) and opaque redirects are never relayed or followed. The upstream fetch uses `redirect: 'manual'`, and any redirect becomes `502 upstream_redirect`.
- Upstream non-2xx responses other than redirects (for example OAuth `400`/`401`/`429` or upstream `5xx`) are relayed with their status and body so the client can handle errors such as `authorization_pending`. Their headers are still sanitized. Upstream error bodies are generated by Microsoft/Xbox/Mojang, not by this Worker; do not log them.
- `204` and `205` upstream responses are returned with an empty body.
- Response headers are rebuilt from scratch. Only `Content-Type` is copied from a non-empty upstream response. `Set-Cookie`, `Server`, `Location`, upstream CORS headers, `Cache-Control`, and every other upstream header are discarded.
- Every response produced by the Worker (success, error, preflight, or relayed upstream response) carries:

  ```text
  Cache-Control: no-store
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Vary: Origin
  ```

  `Access-Control-Allow-Origin` is added only when the request's `Origin` exactly matches an entry in `ALLOWED_ORIGINS`. `Access-Control-Allow-Credentials` is never sent. `Access-Control-Expose-Headers` is not needed because only the CORS-safelisted `Content-Type` is exposed.

### Error format

Worker-generated errors are JSON with static messages and a fixed shape:

```json
{ "error": { "code": "origin_not_allowed", "message": "Origin is not allowed." } }
```

No error message echoes a token, a request body, an exception string, a stack trace, or an upstream header. The codes are:

| Status | `error.code` | Meaning |
| --- | --- | --- |
| `400` | `invalid_request_body` | The request body stream could not be read |
| `403` | `origin_not_allowed` | `Origin` is present but not in `ALLOWED_ORIGINS` |
| `403` | `header_not_allowed` | A preflight requested a header outside the four-header allowlist |
| `404` | `not_found` | Pathname is not exactly one of the eight routes |
| `405` | `method_not_allowed` | Method is not the route's method or `OPTIONS`; `Allow` is set |
| `413` | `payload_too_large` | Request `Content-Length` or streamed request body exceeds `MAX_BODY_BYTES` |
| `500` | `internal_error` | Unexpected internal failure |
| `502` | `upstream_unreachable` | Upstream fetch rejected or its response body could not be read |
| `502` | `upstream_redirect` | Upstream answered with a redirect |
| `502` | `upstream_bad_response` | Upstream status was not in the 200–599 range |
| `502` | `upstream_response_too_large` | Upstream response body exceeds `MAX_BODY_BYTES` |
| `503` | `proxy_not_configured` | `ALLOWED_ORIGINS` is missing, empty, wildcarded, or malformed |
| `504` | `upstream_timeout` | `UPSTREAM_TIMEOUT_MS` elapsed before the upstream body was fully read |

## CORS behavior

- **Allowed origin:** the request's `Origin` header is compared as an exact string with entries parsed from `ALLOWED_ORIGINS`. On a match, every response, including errors and preflights, carries `Access-Control-Allow-Origin: <that exact origin>` and `Vary: Origin`. Wildcards are never emitted.
- **Disallowed origin:** a request to a known route that carries any other `Origin` value returns `403 origin_not_allowed` without `Access-Control-Allow-Origin`. It never reaches upstream and the Worker does no work beyond the allowlist check.
- **Preflight:** an `OPTIONS` request with an allowed `Origin` returns `204` with an empty body and:
  - `Access-Control-Allow-Methods: <the route's method>` (never a list and never `*`);
  - `Access-Control-Allow-Headers: Accept, Authorization, Content-Type, X-XBL-Contract-Version`;
  - `Access-Control-Max-Age: 600`;
  - `Allow: OPTIONS, <the route's method>`.

  If `Access-Control-Request-Method` is present and is not the route's method, the preflight returns `405 method_not_allowed` with `Allow`. If `Access-Control-Request-Headers` is present, every requested header name must be in the four-header allowlist (comparison is case-insensitive); otherwise the preflight returns `403 header_not_allowed` and does not grant CORS. `OPTIONS` without an `Origin` header returns `204` with `Allow` but no CORS grant.
- **No `Origin` header:** the request is treated as a non-browser call and processed normally, with no `Access-Control-Allow-Origin` header. This is intentional: `curl`, tests, and native clients do not send `Origin`. It is also why CORS is not access control.
- **Spoofed headers do not matter:** only the `Origin` header is consulted. `Host`, `X-Forwarded-Host`, `X-Forwarded-Origin`, `X-Forwarded-For`, `Referer`, `Sec-Fetch-Site`, and similar headers cannot make a request trusted, and none of them are forwarded.
- `ALLOWED_ORIGINS` parsing is fail-closed. The value is comma-separated; entries are trimmed and empty entries are dropped. Every entry must be an exact `http://` or `https://` origin in the form browsers serialize (`scheme://host[:port]`, lowercase scheme and host, no default port, no trailing slash, path, query, fragment, or userinfo), or the literal string `null`. If **any** entry is invalid or contains `*`, or if the list is missing/empty, the whole configuration is rejected and every request returns `503 proxy_not_configured` without CORS headers.

### `null` origins (`file://`)

WebCraft can be opened as a single offline HTML file from `file://`, where the browser sends `Origin: null`. The Worker allows `null` only when it is explicitly listed in `ALLOWED_ORIGINS`, for example:

```text
ALLOWED_ORIGINS=https://example.com, null
```

With that configuration the Worker replies `Access-Control-Allow-Origin: null` for `Origin: null`. Be aware that `null` is shared by **all** opaque origins: every `file://` document on the machine (including a malicious downloaded HTML file), sandboxed iframes, and some redirect/privacy contexts also send `Origin: null`. Adding `null` therefore lets any such local document use your Worker. Add it only if you need offline HTML sign-in and accept that tradeoff; otherwise serve WebCraft from an `https://` origin and do not include `null`. Omitting `null` makes `Origin: null` requests receive `403 origin_not_allowed`, so browser sign-in from `file://` fails CORS while the Worker itself remains callable without an `Origin` header.

Preflight cache is up to 10 minutes (`Access-Control-Max-Age: 600`); allowlist changes can take that long to affect a browser that already cached a preflight.

## Configuration

Configured through environment variables (Cloudflare `[vars]`/dashboard, or Fly.io `[env]`/`fly secrets`). The auth relay itself needs no storage. P2P rooms use the `P2P_ROOMS` Durable Object binding declared in `wrangler.toml` (class `P2PRoom`, SQLite-backed, migration `v1`), or the in-memory store inside the single Node/Fly process. No KV, D1, R2, service bindings, external database, or build step is required.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `ALLOWED_ORIGINS` | Yes | none | Comma-separated exact origins allowed in `Access-Control-Allow-Origin`; literal `null` is allowed explicitly. Missing, empty, wildcarded, or malformed values disable the Worker with `503`. |
| `UPSTREAM_TIMEOUT_MS` | No | `12000` | Time limit for the upstream exchange, including reading the full upstream response body. Positive integers only; invalid or non-positive values fall back to `12000`; values above `30000` are clamped to `30000`. |
| `MAX_BODY_BYTES` | No | `16384` | Byte cap applied separately to the request body and the upstream response body. Non-negative integers only; invalid values fall back to `16384`. `0` disables the cap (unbounded buffering; not recommended). |
| `P2P_INVITE_TTL_MS` | No | `120000` | Invite lifetime while the room is waiting for a guest. Integer milliseconds; invalid values fall back to `120000`; clamped to `100..3600000`. |
| `P2P_SESSION_TTL_MS` | No | `90000` | Session lifetime measured from the guest's successful join. Integer milliseconds; invalid values fall back to `90000`; clamped to `100..86400000`. |
| `P2P_RECONNECT_GRACE_MS` | No | `10000` | Time a dropped member may reconnect before the room ends with `peer-left`. Integer milliseconds; invalid values fall back to `10000`; clamped to `0..60000`. `0` ends the room immediately on socket loss. |
| `P2P_TOMBSTONE_TTL_MS` | No | `300000` | How long a terminal room keeps its outcome for idempotent retries/reconnects before its state is deleted. Integer milliseconds; invalid values fall back to `300000`; clamped to `100..3600000`. |

`UPSTREAM_TIMEOUT_MS` starts just before the upstream fetch and is cleared when the response is complete or fails. The timer aborts the upstream `AbortSignal`, which also stops body reads; a client disconnect (`request.signal`) aborts the upstream request as well. A request body that is still being read is not covered by the upstream timeout.

The Worker performs at most one buffered copy of the request body and one of the upstream response body. With defaults, a single request buffers at most 32 KiB across both directions, on top of runtime overhead. Response status codes and all non-`Content-Type` headers from upstream are not buffered or relayed.

The Fly.io adapter passes Node request bodies as a stream to the same handler, so `MAX_BODY_BYTES` is enforced while reading rather than after buffering the whole client upload. It maps client disconnects to the handler's `AbortSignal` and reuses the same routes, origin checks, timeouts, response header sanitizer, error JSON, and `HEAD` behavior. For P2P it also handles HTTP `upgrade` events on the same listener: `/v1/p2p/rooms/{roomId}/ws` upgrades are handed to the in-memory room store (`src/p2p-memory.js` via `src/ws-node.js`), and the HTTP P2P endpoints use an in-memory `P2P_ROOMS` namespace passed to the shared handler. No second port is opened. The adapter writes no request logs. `PORT` (default `8080`) and `HOST` (default `0.0.0.0`) control only the Node listener.

## Calling from WebCraft

No source edit is required. WebCraft's browser auth vault already sends every allowlisted Microsoft/Xbox/Minecraft request to the configured gateway. It validates the original upstream URL first, then appends the fixed suffix `/v1/auth/<upstream-host><upstream-path-and-query>`. There is no direct-upstream or third-party carrier fallback; without a valid gateway configuration, sign-in reports that the authentication gateway is not configured.

Set the gateway base in `webcraft-version.json` before staging or packaging the WebCraft site:

```json
{
  "authProxyUrl": "https://<your-worker>.<your-subdomain>.workers.dev"
}
```

`scripts/stage_site.py` stamps that value into the staged page's `webcraft-auth-proxy-url` meta tag. `scripts/make_offline.py` carries the same setting into the single-file HTML. For a one-off offline build, override the metadata without editing generated files: `python scripts/make_offline.py --web site --auth-proxy-url https://webcraft-auth.example.workers.dev`. Without `--auth-proxy-url`, the staged value is used; `--auth-proxy-url ""` omits the tag. A deployment may instead set the runtime global `window.__webcraftAuthProxyUrl` before the auth vault initializes. The vault prefers that global, then the meta tag. The base must be `https://…` (or `http://localhost`, `http://127.0.0.1`, or `http://[::1]` for local development) and must not contain query/fragment or dot-segment paths. Do not append `/v1/auth` to this setting: WebCraft adds it per request.

For the Worker in this repository, configure `ALLOWED_ORIGINS` with the exact WebCraft page origin. For example:

```text
# Worker variable
ALLOWED_ORIGINS=https://webcraft.example.com

# WebCraft webcraft-version.json
"authProxyUrl": "https://webcraft-auth.example.workers.dev"
```

The WebCraft page origin and the Worker origin are normally different. The browser adds the page `Origin`; the Worker checks it against `ALLOWED_ORIGINS` and returns that exact origin in CORS headers. The Worker origin is configured on the WebCraft side, not placed in `ALLOWED_ORIGINS` unless the pages are actually served from that origin. If the gateway is served under a same-origin path via your own routing/reverse proxy, set that public base in `authProxyUrl` and route it to this Worker's `/v1/auth/...` path.

Integration notes:

- Do not set `Origin`, `Referer`, or `Cookie` manually; the browser sets `Origin` (and a forbidden header would be ignored or rejected by the browser anyway).
- Use `mode: 'cors'` and `credentials: 'omit'`. The Worker sends no `Access-Control-Allow-Credentials`; `credentials: 'include'` or `'same-origin'` behavior is not supported for cross-origin calls.
- Only the four allowlisted request headers are forwarded. Do not add custom headers to these calls: the preflight rejects any additional `Access-Control-Request-Headers` value with `403`, and actual requests would simply drop extra headers.
- Keep the client's `redirect: 'error'`. The Worker uses `redirect: 'manual'` upstream and turns any `3xx` into `502 upstream_redirect`, so redirects never reach the browser as redirects.
- Upstream OAuth error responses (non-`3xx`) keep their status and JSON body, so existing device-code polling logic for `authorization_pending` / `slow_down` / `expired_token` can keep working unchanged.
- `player/certificates` is the largest expected response. The default 16 KiB cap was chosen from the task requirements and is covered by tests, but live response sizes were not measured; if a legitimate response is larger, raise `MAX_BODY_BYTES` (for example to `32768`) and redeploy. The same applies to any other route that grows past the cap.
- From `file://`, the browser sends `Origin: null`; include the literal `null` in `ALLOWED_ORIGINS` only under the tradeoff described above. A page served from a normal `https://` origin does not need it.
- Keep the gateway base free of trailing slashes if setting it via `window.__webcraftAuthProxyUrl`; the vault normalizes trailing slashes, but a clean origin is easier to audit. Paths under `/v1/auth` must stay exact: no trailing slash and no URL-encoded path separators.

## P2P LAN rooms (signaling only)

WebCraft can create a temporary two-person room: one host and at most one guest. This backend is a **signaling relay only**. It never relays game data or media (no TURN, no relay), and it does not itself open WebRTC data channels. The two clients connect directly to each other using whatever direct/ICE configuration they choose. STUN is independent of this backend and is not provided here. SDP and ICE candidates transit the server only while being relayed; they are not end-to-end encrypted beyond HTTPS/WSS.

Base path: `/v1/p2p/rooms`. All HTTP endpoints are JSON `POST` except the WebSocket upgrade. Responses use the same CORS allowlist as the auth proxy (`ALLOWED_ORIGINS`, exact match, never `*`; `null` only when explicitly listed) and never send `Access-Control-Allow-Credentials`. WebSocket upgrades check `Origin` against the same allowlist when the platform exposes it; a non-browser client without `Origin` is processed but receives no CORS grant.

### HTTP endpoints

| Method and path | Authorization | Request | Success response |
| --- | --- | --- | --- |
| `POST /v1/p2p/rooms` | none | empty body or `{ "version": 1 }` | `201` `{ "version":1, "roomId", "inviteCode", "memberToken", "role":"host", "inviteExpiresAt", "expiresAt", "serverNow" }` (`expiresAt` initially equals `inviteExpiresAt`) |
| `POST /v1/p2p/rooms/{roomId}/join` | invite code | `{ "inviteCode": "..." }` | `200` `{ "version":1, "roomId", "memberToken", "role":"guest", "expiresAt", "serverNow" }` |
| `POST /v1/p2p/rooms/{roomId}/cancel` | `Authorization: Bearer <memberToken>` | none | `200` `{ "state":"cancelled", "by":"host"\|"guest" }`, or the existing terminal state if already terminal; idempotent |
| `GET /v1/p2p/rooms/{roomId}/ws` | first WebSocket frame | `Upgrade: websocket` | `101`, then JSON frames |

- `inviteCode` is the complete room code a player copies in WebCraft: **ten random uppercase letters/digits** from `0-9A-Z`, single-use and valid for 120 seconds by default. It is carried only in the JSON join body; it is never placed in a URL, header, or WebSocket frame.
- `roomId` is the literal `w` followed by the invite's first five characters (six characters; routes accept 6–64 of `[A-Za-z0-9_-]`). It identifies the room in HTTP/WebSocket URL paths and is not treated as a secret. Because the URL exposes those first five characters, the remaining five-character secret has about 25.8 bits of entropy; the full ten-character code space is about 51.7 bits. Treat the short code as a single-use, short-lived room credential, not a password or high-entropy token.
- `memberToken` is a 43-character URL-safe base64url string. It is carried only in the JSON create/join response, the `cancel` `Authorization` header, or the first WebSocket `auth` frame; it is not placed in a URL.
- A successful join consumes the invite immediately and extends the session expiry to `joinTime + P2P_SESSION_TTL_MS`; `inviteExpiresAt` stays the earlier deadline. The host remains waiting until the guest authenticates over WebSocket.
- Wrong, expired, used, or unknown invite codes, and any room not in the `waiting` state (already joined or terminal), all return the same non-enumerating `403` `{ "error": { "code": "invite_invalid", "message": "Invite is not available." } }`. After 10 failed joins for a room, further attempts are throttled with `429 too_many_attempts` and `Retry-After: 60`; throttling does not consume the invite.
- Cancel with a missing or invalid token returns `401 unauthorized`. Cancelling an already-terminal room reports the existing terminal state (`state`, plus `by` for cancelled rooms and `round` for completed rooms).
- Never-created rooms and rooms purged after `P2P_TOMBSTONE_TTL_MS` return `404 not_found`. Workers deployed before this feature also return `404` on P2P paths, so clients must treat `404` from the P2P endpoints as “signaling not available” and fall back (for example to manual direct connection).
- `503 p2p_not_configured` means the `P2P_ROOMS` binding is absent (for example a Worker deployed without the Durable Object binding). `503 p2p_unavailable` and `502 p2p_bad_response` are transient backend failures.

### WebSocket protocol

Connect to `/v1/p2p/rooms/{roomId}/ws`. Browsers must use `wss://` from `https://` pages; `ws://`/`http://` is fine for local development. The URL contains only the room ID. The first client frame must be `{ "type": "auth", "memberToken": "..." }` within 5 seconds; any other first frame receives `auth_required`, a bad token receives `auth_failed`, and the socket closes with code 1008. After authentication the server sends `{ "type": "ready", "role": "host"|"guest", "state", "round", "expiresAt" }`. A waiting room reports `state: "waiting"`; `round` is the current offer round (0 before any offer). When the guest has authenticated and the room is open, the host receives `{ "type": "peer-joined" }` (and both members get a `ready` reflecting the open state).

Signaling uses a wrapper: client → server `{ "type": "signal", "data": <inner> }`; server → other client `{ "type": "signal", "from": "host"|"guest", "data": <inner> }`. Relay preserves arrival order (FIFO), in particular for candidates. The inner object types are:

| Inner `type` | Allowed sender | Fields | Rules |
| --- | --- | --- | --- |
| `offer` | host only | `round` (integer ≥ 1), `sdp` (string), `strategy` (string) | Host offer rounds must strictly increase, starting at round 1, and only while the guest has joined. Optional `nat` (plain object, ≤ 8 KiB serialized) is forwarded unchanged when present. |
| `answer` | guest only | `round`, `sdp` (string) | `round` must equal the current offer round. Optional `strategy` and `nat` are forwarded unchanged when present. |
| `candidate` | both | `round` (current), `candidate` (string; empty string is allowed for end-of-candidates), `sdpMid` (string or null), `sdpMLineIndex` (integer or null), optional `usernameFragment` (string or null) | Relayed in FIFO order; never persisted. |
| `attempt-failed` | both | `round` (current), optional `reason` (string) | Relay only. |
| `connected` | both | `round` (current), optional `candidateType` (string) | Marks the room `completed` (first wins) and broadcasts `room-closed` with `reason: "completed"` and `round` to both members, then closes both sockets cleanly. |

Other client frames: `{ "type": "ping" }` → `{ "type": "pong" }`; `{ "type": "cancel" }` marks the room `cancelled` with `by` equal to the sender's role. A top-level `connected` frame outside the `signal` wrapper is rejected (`invalid_message`); only the wrapper form is accepted. Wrong role, wrong or non-current round, non-increasing host round, missing or oversized fields, and signals before the guest joined are rejected with a per-connection `error` frame and are never forwarded.

### Final state and reconnects

The authoritative final state is broadcast to both members as `{ "type": "room-closed", "reason": "completed"|"cancelled"|"timed-out"|"peer-left"|"expired", "by"?: "host"|"guest", "round"?: integer }` and then both sockets close with code 1000 (`room closed`). The first terminal outcome wins and cannot be overridden:

- `completed`: either member sent `connected`; `round` is included.
- `cancelled`: `cancel` over WebSocket, or the HTTP cancel fallback; `by` is the cancelling member's role.
- `timed-out`: the server-authoritative `expiresAt` passed after a guest joined (`P2P_SESSION_TTL_MS` from the join time).
- `expired`: the invite deadline passed while the host was still waiting for a guest.
- `peer-left`: a member's socket dropped and that member did not reconnect within the reconnect grace period.

An unexpected socket drop is **not** a manual cancel and does not by itself end the room. The other member receives `{ "type": "peer-offline" }`; the room waits up to `P2P_RECONNECT_GRACE_MS` (default 10 s) for the same member to reconnect with the same member token. If that member reconnects during grace, the other member receives `{ "type": "peer-online" }`. If grace expires, the room closes with `reason: "peer-left"`. Reconnecting while an older socket for the same role is still open replaces the old socket (close code 4001). Terminal rooms remember their outcome for `P2P_TOMBSTONE_TTL_MS`, so a late WebSocket `auth` or HTTP `cancel` returns the same terminal state (`ready`/`room-closed` over WebSocket, JSON over HTTP) instead of resurrecting the room.

Errors from the server are `{ "type": "error", "code": "<stable>", "message": "<short fixed text>" }`. Codes: `auth_required`, `auth_failed`, `auth_timeout`, `invalid_message`, `invalid_signal`, `message_too_large` (close 1009), `rate_limited` (close 1008), `peer_offline`. Errors never echo tokens, invite codes, SDP, candidates, or exception text. Per-connection message rate is limited to 300 messages per 10-second window; excess closes with 1008.

### Limits, secrets, and storage

- Limits (byte-based, UTF-8): WebSocket text frame ≤ 48 KiB, SDP ≤ 32 KiB, candidate ≤ 4 KiB, strategy ≤ 128 B, `nat` ≤ 8 KiB, `reason` ≤ 256 B, `candidateType` ≤ 64 B, `sdpMid` / `usernameFragment` ≤ 256 B, token ≤ 512 B, invite code ≤ 256 B (new rooms use exactly ten `0-9A-Z` characters; oversized input is still rejected), HTTP JSON body ≤ 4 KiB, round in 1..1,000,000. Oversized HTTP bodies return `413 payload_too_large`; oversized WebSocket messages get `message_too_large` and close 1009.
- Secrets: invite codes and member tokens are stored only as SHA-256 hex digests; plaintext exists only in the HTTP response to the client that created or joined the room. Join compares the hashed invite code in constant time. Room IDs are derived from the invite's routing prefix, appear in URLs, and are not treated as secrets. The default 120-second TTL, single-use invite, and per-room failed-join throttle limit online guessing; a short code does not provide the strength of the previous 27-character token.
- **Cloudflare Durable Objects:** one `P2PRoom` Durable Object per room, addressed with `idFromName(roomId)` through the `P2P_ROOMS` binding. Durable state is one DO SQLite storage key `room`: token hashes, state machine, deadlines, failed-join counter, and the current round's offer/answer (bounded by the SDP cap) so the round can continue after a WebSocket hibernation/eviction. Candidates, `attempt-failed`, `connected`, pings, and errors are relayed only and never persisted. A DO alarm is scheduled for the earliest deadline (invite expiry, session expiry, reconnect grace, pending auth timeout, tombstone purge). WebSockets use the Durable Object Hibernation API; each socket attachment holds only `{ role, authDeadline, windowStart, windowCount }`, never tokens or SDP. On terminal state the offer/answer and invite hash are cleared, the terminal summary is kept for `P2P_TOMBSTONE_TTL_MS`, then the storage key is deleted.
- **Node/Fly:** rooms live in an in-memory `Map` inside the single process (`src/p2p-memory.js`) with the same state machine and timers; `src/fly.js` handles HTTP upgrades through `src/ws-node.js`. State is not shared between processes and there is no Redis or external store: run exactly one instance, keep scale-to-zero off, and accept that a restart/crash drops in-flight rooms (sockets close; later reconnects get `404`). `fly.toml` pins one warm machine (`auto_stop_machines = "off"`, `min_machines_running = 1`, `max_machines_running = 1`).
- Timers (milliseconds; invalid values fall back to the default): `P2P_INVITE_TTL_MS` default 120000 (clamped 100..3,600,000; invite lifetime while waiting), `P2P_SESSION_TTL_MS` default 90000 (clamped 100..86,400,000; session lifetime from the guest's successful join), `P2P_RECONNECT_GRACE_MS` default 10000 (clamped 0..60,000; 0 ends the room immediately when a socket drops), `P2P_TOMBSTONE_TTL_MS` default 300000 (clamped 100..3,600,000; closed-room idempotency window). Server `expiresAt`/`serverNow` are authoritative; clients should not rely on local clocks.

## Local testing

Requirements: Node.js 20 or newer (tested on Node v26.7.0). There are no dependencies, so no install step is needed.

```sh
npm test
# or
node --test
```

Some restricted sandboxes forbid the child-process spawning that Node's default test-file isolation uses. In such an environment, run the same suite in one process:

```sh
node --test --test-isolation=none
```

The auth proxy suites mock `globalThis.fetch`, so they make no outbound network requests and need no credentials. The Fly adapter tests start temporary loopback HTTP servers to exercise the real Node request/response bridge, and `test/p2p-fly.test.js` drives the real HTTP + WebSocket listeners end to end with two clients. `test/room.test.js` covers the pure-JS room state machine and `test/p2p-do.test.js` covers the Durable Object adapter with an in-memory fake of the DO state/storage/WebSocket API (no Cloudflare account or runtime needed). None of the tests prints tokens, invite codes, or SDP.

If Wrangler is installed, a local bundle dry run checks the deployment entry point and example
bindings without deploying or requiring account credentials:

```sh
wrangler deploy --dry-run --outdir ../_work/worker-dry-run
```

The Worker can also be exercised under the real local `workerd` runtime without an account or
an outbound request. Start the local server in one terminal, then run the smoke assertions in a
second terminal:

```sh
npx wrangler dev --local --ip 127.0.0.1 --port 8791 --show-interactive-dev-session=false
npm run test:workerd
```

Set `WORKERD_URL` if the local server uses another address. The smoke script exercises the
example origin `https://example.com` and only cases that the Worker rejects or answers before
calling upstream: CORS preflight, denied origin/header, fixed-route miss, wrong method, and the
body-size cap. It also runs P2P signaling checks entirely inside the local room object (no outbound
traffic): CORS preflight/denied origin, room creation, wrong/used invite, host + guest WebSocket
authentication, `ready`/`peer-joined`, one round of offer/answer/candidates, `connected`
first-wins, `room-closed`, and the HTTP cancel fallback with idempotent repeat. The P2P smoke
checks expect `ALLOWED_ORIGINS` to include `https://example.com` and default P2P timers (session
TTL 90000 ms). To additionally exercise one real outbound relay, set `WORKERD_LIVE=1`:

```sh
WORKERD_LIVE=1 npm run test:workerd
```

The live cases go through local `workerd` to the real Microsoft/Xbox/Mojang endpoints on all eight
fixed routes. They use only unauthenticated requests or deliberately invalid, non-account inputs:
an unauthenticated profile GET (`401`), a valid device-code initiation (`200` with the expected
response shape), an invalid device-code poll (`400 invalid_grant`), an invalid XBL ticket (`401`),
an invalid XSTS token (`400`), invalid Minecraft identity tokens (`401` on the login and
certificates routes), and an invalid session-join payload (`403`). Each case checks the relayed
status and sanitized CORS/security headers; the script prints only case names and statuses. It
does not print or persist the transient device code/user code and does not use a Microsoft
account, valid token, or successful login. The device code expires normally.

Coverage includes:

- the eight-route table, exact path matching, similar prefixes, wrong host casing, encoded traversal and backslash dot-segment attempts;
- every allowed route: fixed HTTPS upstream URL, method, forwarded header set, body bytes, `redirect: 'manual'`, and an `AbortSignal`;
- raw query preservation (encoding, `+`, duplicates, bare `?`) without changing the destination;
- CORS: allowed origins echoed exactly, disallowed origins, spoofed trust headers, preflight method/header checks, wildcard and malformed allowlists failing closed, missing `Origin`, and explicit `null` origin allowed only when configured;
- request body limits: exact limit, streaming overflow, predeclared `Content-Length`, understated `Content-Length`, unreadable body stream, default 16 KiB, and `0` disabling the cap;
- upstream response handling: redirect statuses 300–308 and opaque redirects, network failures, timeouts including body-read stalls, oversized bodies (declared and streamed), non-2xx relay, and header stripping (`Set-Cookie`, `Location`, `Server`, upstream CORS headers, cache headers);
- timeout configuration and clamping, timer cleanup on success/timeout/client abort, client abort propagating upstream, and no console output;
- `HEAD` requests: `405` on allowed routes, bodyless error responses (`404`, `403`, `503`) with their headers preserved, and no upstream call.
- Fly.io adapter: allowed CORS preflight without upstream, allowed POST with raw query/header/body forwarding through the shared handler, sanitized upstream response headers, disallowed-origin rejection, streaming request-size enforcement, timeout mapped to `504`, fail-closed missing configuration, bodyless `HEAD`, and listener configuration validation.
- P2P state machine (`test/room.test.js`): create/join payload validation, invite hashing and single use, uniform invalid-invite response, join throttling after repeated failures, uniform error for non-waiting rooms, role/round enforcement for offer/answer/candidate/attempt-failed/connected, FIFO candidate relay, offer/answer clearing on round end and terminal, completed first-wins, cancel vs timeout ordering and idempotence, invite expiry → `expired`, session expiry → `timed-out`, reconnect grace → `peer-offline`/`peer-online` then `peer-left`, host and guest drops never reported as manual cancel, oversized/rate-limited frame rejection, tombstone purge, and terminal auth returning the stored outcome.
- Durable Object adapter (`test/p2p-do.test.js`, fake DO state/storage/socket API): create/join/cancel HTTP surface, hashes-only storage, alarm scheduling for the earliest deadline, WebSocket hibernation handshake (`webSocketMessage`/`webSocketClose`), auth timeout and `auth_timeout`, origin enforcement on upgrade, socket replacement, terminal broadcast + clean close, storage cleanup at terminal and after tombstone purge, and recovery from DO eviction with fresh in-memory sockets.
- Node/Fly integration (`test/p2p-fly.test.js`, real HTTP + WebSocket on loopback): HTTP surface (CORS allowlist/preflight/validation/404/503), full two-client flow with FIFO candidates and first-wins `connected`, WebSocket auth failures (bad token, non-auth first frame, disallowed/`null` Origin), cancel relay with `by` and idempotent HTTP repeat, reconnect grace (`peer-offline` → `peer-online`, then `peer-left`), host reconnect, invite expiry notifying the waiting host with `expired`, session expiry notifying both with `timed-out`, and late cancel/connected rejected after terminal.

## Deployment (done by you, not by this repository)

This repository was delivered without being deployed to Cloudflare. The deployment below is run by
you with your own account; it uses no repository secret. The tested local runtime was Wrangler
`4.169.1`; the commands are the same for a recent Wrangler release that supports this
`wrangler.toml`.

1. **Prerequisites.** Install Node.js 20 or newer and sign in to a Cloudflare account with Workers
   enabled. Wrangler is intentionally not a dependency here, so `npx` fetches it. Check the CLI and
   your account from this directory:

   ```sh
   node --version
   npx wrangler whoami
   ```

   If you are not signed in yet, run `npx wrangler login` and approve it in your own browser. Never
   commit a `.wrangler/` directory, a `.dev.vars` file, or an API token.
2. **Edit `wrangler.toml` for your deployment.** Keep `main = "src/index.js"`, choose a Worker
   `name` that is unique in your account, and keep a `compatibility_date` supported by your
   Wrangler. Set `[vars] ALLOWED_ORIGINS` to the exact browser origin(s) of the WebCraft pages:
   scheme + host + port, with no path and no trailing slash. Replace the placeholder, for example
   `ALLOWED_ORIGINS = "https://game.example.com,http://localhost:8000"`. Append `, null` only when
   you deliberately serve offline `file://` builds that must use this Worker. Never use `*`.
   `UPSTREAM_TIMEOUT_MS` defaults to `12000`, and `MAX_BODY_BYTES` defaults to `16384`; the sample
   values are optional. The `[[durable_objects.bindings]]` block declares binding `P2P_ROOMS` for
   class `P2PRoom`, and `[[migrations]]` with `tag = "v1"`, `new_sqlite_classes = ["P2PRoom"]`
   creates the SQLite-backed Durable Object class on first deploy. Keep both blocks (and
   `P2P_ROOMS` in place) or P2P requests return `503 p2p_not_configured`. The optional P2P timer
   variables `P2P_INVITE_TTL_MS`, `P2P_SESSION_TTL_MS`, and `P2P_RECONNECT_GRACE_MS` are shown at
   their defaults in `[vars]`; `P2P_TOMBSTONE_TTL_MS` defaults to `300000`. `workers_dev = true` gives the default `workers.dev` URL without a custom
   domain or route record. An account id, API token, and custom domain are not required for it.
3. **Keep logging off.** The sample has `[observability] enabled = false`. Do not enable Workers
   Logs, Tail Workers, Logpush, tracing, or dashboard/WAF request-body capture for this Worker, and
   do not add logging middleware: requests and responses contain live tokens. If your Wrangler
   version does not recognize `[observability]`, remove that table and verify the setting is off in
   the dashboard. P2P rooms additionally relay transient SDP/candidates (which include IP
   addresses) and credentials; the source logs none of them. Cloudflare's edge-level request
   metadata is outside this Worker's control.
4. **Validate and deploy.** Run the local checks before spending account quota:

   ```sh
   npm test
   npm run check
   npx wrangler deploy --dry-run
   npx wrangler deploy
   ```

   The last command validates and uploads `src/index.js` using the edited configuration and applies
   the Durable Object migration (`v1`) on first deploy or when it changes. An existing WebCraft
   deployment that was created before P2P support only has the old auth-only Worker: redeploy it
   with these files to add the `P2PRoom` class. Clients should treat `404` on `/v1/p2p/...` from an
   old deployment as a fallback signal. A
   first deployment to a new name normally prints a URL like
   `https://webcraft-auth-proxy.<your-subdomain>.workers.dev`; use the exact HTTPS URL printed for
   your account. Keep the Worker URL root only: the browser client adds `/v1/auth/...` itself.
   Deploying again with edited variables is the update procedure. The auth relay stores no user
   data; P2P rooms are durable only inside their per-room `P2PRoom` Durable Objects (hashed room
   credentials and bounded signaling metadata, deleted after the tombstone window). Do not delete
   the binding or the migration once deployed; rolling back to a version without the binding makes
   P2P endpoints return `503 p2p_not_configured` and loses in-flight rooms. Roll back with
   `npx wrangler rollback` (or the dashboard) if needed.
5. **Point the WebCraft build at the Worker.** In the main repository's root
   `webcraft-version.json`, set `authProxyUrl` to that Worker base URL, for example
   `"authProxyUrl": "https://webcraft-auth-proxy.example.workers.dev"`. Do not append `/v1/auth/`,
   a route path, or a Microsoft endpoint to it. Then rebuild/stage the site with
   `python scripts/stage_site.py`; it stamps `<meta name="webcraft-auth-proxy-url" ...>` into the
   staged HTML. Offline packaging through `scripts/make_offline.py` embeds the same value. Do not
   edit generated `site/` or offline artifacts by hand, and do not bump `webcraft-version.json`'s
   release `version` just to configure a gateway. `authProxyUrl` is a build setting for your
   deployment, not a secret and not a replacement for upstream authentication. Re-stage/rebuild
   when you change the Worker URL; changing only `ALLOWED_ORIGINS` or limits does not require a
   client rebuild.
6. **Verify the deployed pair from the outside.** For a staged site, open the browser Network panel
   during Microsoft sign-in and confirm the auth requests go to your Worker origin and complete;
   a stale staged artifact without the meta tag reports that the gateway is not configured. For a
   quick CORS check, substitute your URL and allowed origin:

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

   The allowed preflight should return the exact `Access-Control-Allow-Origin` and no credentials
   grant (`204` in local `workerd` tests). The disallowed origin should return `403` with
   `origin_not_allowed`, without an allow-origin header. A `403` in the browser usually means the
   page's exact `Origin` is missing from `ALLOWED_ORIGINS` (for `file://`, that origin is `null`).
   A `404` usually means the browser was given a URL ending in `/v1/auth/` already. Do not paste
   device codes, tokens, or response bodies into a bug report or log collector.

For local development you can put local-only values in `.dev.vars` (ignored by git), for example
`ALLOWED_ORIGINS=https://example.com`; never commit that file. Start Wrangler with
`npx wrangler dev --port 8792`, then in another terminal run
`WORKERD_URL=http://127.0.0.1:8792 npm run test:workerd`; this exercises the real local runtime.
The opt-in `WORKERD_LIVE=1` run makes the non-account upstream probes described above.

`.wrangler/`, `.dev.vars`, `node_modules/`, and `coverage/` are gitignored. No account id, real domain, route pattern, or secret is present in `wrangler.toml`.

### Fly.io deployment (done by you)

The repository ships the Fly.io configuration and has been exercised locally with Node.js, but it has **not** been built with Docker, launched on Fly.io, or given any Fly.io credentials or secrets here. The Node adapter uses only built-in modules; `npm install` is not required.

1. **Install and sign in to the Fly.io CLI.** Install `flyctl`, then authenticate and check access with `fly auth login` and `fly auth whoami`. Keep your API token out of this repository and command history. Docker is not required for a remote Fly.io builder; if you build locally, install Docker too.
2. **Choose the app name and region.** Edit `fly.toml`: replace the globally unique placeholder `app = "webcraft-auth-proxy-change-me"` and choose a nearby `primary_region` (the example uses `sin`). Keep [`Dockerfile`](Dockerfile) as the builder and `internal_port = 8080`; `force_https = true` makes Fly.io terminate public TLS and redirect plain HTTP. The checked-in config pins one always-warm machine (`auto_stop_machines = "off"`, `min_machines_running = 1`, `max_machines_running = 1`) because P2P rooms live in process memory. Do not scale out or enable auto-stop for P2P use: a second machine or a stopped/restarted process loses rooms and splits room state. HTTPS pages need `wss://` (Fly terminates TLS for `/v1/p2p/.../ws` upgrades); if you put your own reverse proxy in front, it must forward the `Upgrade`/`Connection` headers and disable proxy buffering/timeouts that would cut idle WebSockets.
3. **Configure the browser origin without committing it.** `fly.toml` intentionally has no `ALLOWED_ORIGINS`, so a machine with no configuration fails closed (`503 proxy_not_configured`). Set it as a Fly.io secret, using the exact page origin(s) with scheme, host, and optional port only:

   ```sh
   fly secrets set ALLOWED_ORIGINS='https://game.example.com'
   # Multiple exact origins, with a shell-quoted comma-separated value:
   fly secrets set ALLOWED_ORIGINS='https://game.example.com,http://localhost:8000'
   # Only when you deliberately want file:// builds to authenticate:
   fly secrets set ALLOWED_ORIGINS='https://game.example.com,null'
   ```

   Never use `*`, a path, or a trailing slash in an origin. `ALLOWED_ORIGINS` is a CORS policy, not a secret and not user authentication; Fly.io secrets prevent committing deployment-specific values. `fly secrets set` restarts machines when values change. The optional `UPSTREAM_TIMEOUT_MS` and `MAX_BODY_BYTES` variables are in `[env]` with the shared defaults; the P2P timer defaults (`P2P_INVITE_TTL_MS`, `P2P_SESSION_TTL_MS`, `P2P_RECONNECT_GRACE_MS`) are also in `[env]`. Override them with `fly secrets set` or `fly.toml` as needed. Fly.io injects `PORT=8080` via `[env]`; the process also defaults to `8080` if it is absent. Both HTTP and WebSocket signaling are served on that single port.
4. **Privacy and operator controls.** The service writes no request, header, body, or error logs. Requests and responses still contain live tokens, and P2P WebSocket frames carry member tokens during `auth` and transient SDP/candidates (with IP addresses) during signaling, so do not add logging middleware, request-body capture, or an APM agent. Fly.io machines and its edge necessarily process TLS-terminated traffic and retain platform operational logs; review your organization's logging and retention settings and limit machine access to operators you trust. The process runs as the unprivileged `node` user in the image. `force_https` prevents a public plaintext endpoint but does not replace access control. The relay is intentionally callable by non-browser clients without an `Origin`; CORS does not authenticate callers. Add platform-level rate limiting without body logging if abuse of your account quota matters.
5. **Validate before deployment.** In this repository run the local suite and syntax checks:

   ```sh
   npm test
   npm run check
   ```

   A direct local Node deployment can be probed on loopback (pick your own origin and port):

   ```sh
   ALLOWED_ORIGINS='https://game.example.com' PORT=8787 npm start
   ```

   In another terminal, send an allowed preflight and a disallowed one:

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

   Expect `204` with the exact echoed origin for the first and `403 origin_not_allowed` with no allow-origin header for the second. Never include live tokens, device codes, or response bodies in a check artifact. If Docker is installed and you want to verify the image before pushing it, `docker build -t webcraft-auth-proxy .` followed by `docker run --rm -p 8787:8080 -e ALLOWED_ORIGINS=https://game.example.com webcraft-auth-proxy` runs the same process; Docker build was not run in this workspace.
6. **Create and deploy the app.** From the repository root, review `fly.toml` with `fly launch --no-deploy` (or inspect it directly), then deploy with `fly deploy`. If the app does not exist yet, run `fly apps create <globally-unique-name>`, update `fly.toml`'s `app`, then deploy; you can also use `fly launch` and let it create the app from the checked-in config. The first deploy builds the pinned Node 22 slim image, starts one machine, and prints the public `https://<your-app>.fly.dev` hostname. Verify with `fly status` and `fly logs`. To roll back, use `fly releases` / `fly deploy --image <previous-image>` or redeploy an earlier commit; there is no database or persistent volume to migrate.
7. **Point WebCraft at the Fly.io URL.** Set `authProxyUrl` in the main repository's `webcraft-version.json` to the public Fly.io origin only, for example `"authProxyUrl": "https://your-app.fly.dev"` (do not append `/v1/auth`). Re-stage/rebuild WebCraft as described above; changing a secret or region does not require a client rebuild, but changing the public hostname does. Configure `ALLOWED_ORIGINS` with the WebCraft page's origin, not the Fly.io app origin. Verify the deployed preflight from outside with `curl`, then use the browser Network panel for the real sign-in. You can switch between a Cloudflare Worker URL and a Fly.io URL by changing only this build setting; the protocol and relay contract are identical.

Do not commit `.fly/` or local Docker state. Machine `/app` contains only `package.json`, `src/`, and the base image; `node_modules` is absent because there are no dependencies.

## Verification status and limitations

Verified locally in this repository:

- the full Node built-in test suite passes (93 tests): 50 existing auth tests (43 Worker/policy tests with a mocked `fetch` plus 7 Fly.io adapter tests on loopback sockets), 23 room state-machine tests, 11 Durable Object adapter tests against a fake DO state/storage/socket API, and 9 Node integration tests driving real HTTP + WebSocket through `src/fly.js` on loopback with no outbound network;
- syntax checks for the source files pass (`npm run check`);
- the `scripts/workerd-smoke.mjs` script (auth checks plus the new P2P signaling checks: create, wrong/reused invite, host+guest WebSocket auth, offer/answer/candidates/`connected`, `room-closed`, HTTP cancel fallback) passes all 16 checks when run on loopback against `node src/fly.js` with `ALLOWED_ORIGINS=https://example.com` and the default P2P timers;
- `src/fly.js` handles WebSocket upgrades on the same port as HTTP; a real two-client session was exercised in the Node integration tests (FIFO candidates, first-wins `connected`, reconnect grace `peer-offline`/`peer-online`/`peer-left`, invite expiry and session expiry notifications).

Not verified or not included here:

- Wrangler/`workerd` were not installed in the environment used for the P2P work, so the updated Durable Object adapter (`P2PRoom`, alarms, hibernated WebSockets) and the P2P smoke checks were **not** run on real local `workerd` or deployed to Cloudflare. The DO adapter was verified only through `test/p2p-do.test.js` with a fake Durable Object API. Earlier auth-only smoke runs against Wrangler `4.169.1`/real local `workerd` (pre-P2P) passed; nothing was uploaded and no Cloudflare account was used;
- no real browser WebRTC session (offer/answer/candidate gathering/`connected`) was run end to end; the Node integration tests use scripted signaling clients, not a browser's RTCPeerConnection, and no TURN/STUN path was exercised;
- the Fly.io deployment was not performed, the Docker image was not built here, and Fly.io machine/platform behavior (TLS termination, `wss://` upgrade handling at the edge, logging, limits) was not measured; only the Node HTTP/WebSocket adapter and shared handler were exercised locally on loopback HTTP/WS;
- no live Worker deployment or browser end-to-end sign-in was run for the auth relay here; no valid Xbox/Minecraft token or player-certificate payload was obtained, so successful-flow response sizes are not measured;
- Cloudflare runtime-specific limits and behavior (CPU time, Durable Object alarm/hibernation billing, WebSocket limits) were not measured.

## License

MIT. See `LICENSE`.
