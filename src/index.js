// WebCraft authentication proxy - Cloudflare Worker entry point.
//
// A fixed-destination relay for browser credentials that the Microsoft, Xbox,
// and Mojang endpoints refuse to serve with CORS headers, plus signaling-only
// HTTP/WebSocket routes for temporary P2P LAN rooms (one Durable Object per
// room). The auth proxy does no logging, telemetry, or storage; the P2P room
// object stores only room hashes and bounded signaling metadata as described
// in src/room-do.js. No third-party runtime dependency.

import {
  FORWARDED_REQUEST_HEADERS,
  matchRoute,
  parseAllowedOrigins,
  resolveMaxBodyBytes,
  resolveTimeoutMs,
} from './policy.js';
import {
  baseHeaders,
  cancelReadable,
  declaredLengthExceeds,
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  readStreamBytes,
} from './http.js';
import {
  P2P_LIMITS,
  P2P_VERSION,
  isPlainObject,
  matchP2PRoute,
  randomInviteCode,
  randomToken,
  roomIdForInviteCode,
  sha256Hex,
} from './room.js';

export { P2PRoom } from './room-do.js';

const ALLOWED_REQUEST_HEADER_SET = new Set(FORWARDED_REQUEST_HEADERS);
const ALLOWED_REQUEST_HEADER_LIST = 'Accept, Authorization, Content-Type, X-XBL-Contract-Version';
const PREFLIGHT_MAX_AGE_SECONDS = '600';

function handlePreflight(request, method, origin) {
  const allow = `OPTIONS, ${method}`;

  // No Origin header: not a browser CORS preflight. Reply without CORS headers.
  if (origin === null) {
    const headers = baseHeaders(null);
    headers.set('Allow', allow);
    return new Response(null, { status: 204, headers });
  }

  const requestedMethod = request.headers.get('Access-Control-Request-Method');
  if (requestedMethod !== null && requestedMethod !== method) {
    return errorResponse(405, 'method_not_allowed', 'Method not allowed for this route.', origin, { Allow: allow });
  }

  const requestedHeaders = request.headers.get('Access-Control-Request-Headers');
  if (requestedHeaders !== null) {
    const names = requestedHeaders
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name.length > 0);
    if (names.some((name) => !ALLOWED_REQUEST_HEADER_SET.has(name))) {
      return errorResponse(403, 'header_not_allowed', 'A requested header is not allowed.', origin, { Allow: allow });
    }
  }

  const headers = baseHeaders(origin);
  headers.set('Allow', allow);
  headers.set('Access-Control-Allow-Methods', method);
  headers.set('Access-Control-Allow-Headers', ALLOWED_REQUEST_HEADER_LIST);
  headers.set('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);
  return new Response(null, { status: 204, headers });
}

async function readP2PJsonBody(request) {
  if (declaredLengthExceeds(request.headers, P2P_LIMITS.maxHttpBodyBytes)) {
    await cancelReadable(request.body);
    return { ok: false, status: 413, code: 'payload_too_large', message: 'Request body is too large.' };
  }
  const read = await readStreamBytes(request.body, P2P_LIMITS.maxHttpBodyBytes);
  if (!read.ok) {
    if (read.reason === 'too_large') {
      return { ok: false, status: 413, code: 'payload_too_large', message: 'Request body is too large.' };
    }
    return { ok: false, status: 400, code: 'invalid_request', message: 'Request body could not be read.' };
  }
  if (read.bytes.byteLength === 0) return { ok: true, value: undefined };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Request body must be UTF-8 JSON.' };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Request body must be valid JSON.' };
  }
  return { ok: true, value };
}

/** Re-wrap a room-object JSON response with this Worker's CORS headers. */
function relayRoomResponse(upstream, corsOrigin) {
  if (upstream.status === 101) return upstream;
  const headers = baseHeaders(corsOrigin);
  const contentType = upstream.headers.get('content-type');
  if (contentType !== null) headers.set('Content-Type', contentType);
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter !== null) headers.set('Retry-After', retryAfter);
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function handleP2PCreate(request, stub, roomId, corsOrigin, inviteCode) {
  const read = await readP2PJsonBody(request);
  if (!read.ok) return errorResponse(read.status, read.code, read.message, corsOrigin);
  if (read.value !== undefined) {
    if (!isPlainObject(read.value)) {
      return errorResponse(400, 'invalid_request', 'Request body must be a JSON object.', corsOrigin);
    }
    if (read.value.version !== undefined && read.value.version !== 1) {
      return errorResponse(400, 'unsupported_version', 'Unsupported protocol version.', corsOrigin);
    }
  }
  const memberToken = randomToken(32);
  const [inviteHash, hostTokenHash] = await Promise.all([sha256Hex(inviteCode), sha256Hex(memberToken)]);
  let upstream;
  try {
    upstream = await stub.fetch('https://room.internal/internal/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId, inviteHash, hostTokenHash }),
    });
  } catch {
    return errorResponse(503, 'p2p_unavailable', 'P2P signaling is unavailable.', corsOrigin);
  }
  if (upstream.status !== 200) {
    await cancelReadable(upstream.body);
    return errorResponse(503, 'p2p_unavailable', 'P2P signaling is unavailable.', corsOrigin);
  }
  let created;
  try {
    created = await upstream.json();
  } catch {
    return errorResponse(502, 'p2p_bad_response', 'P2P signaling returned an unexpected response.', corsOrigin);
  }
  if (created === null || typeof created !== 'object'
    || !Number.isFinite(created.inviteExpiresAt) || !Number.isFinite(created.expiresAt) || !Number.isFinite(created.serverNow)) {
    return errorResponse(502, 'p2p_bad_response', 'P2P signaling returned an unexpected response.', corsOrigin);
  }
  return jsonResponse(201, {
    version: P2P_VERSION,
    roomId,
    inviteCode,
    memberToken,
    role: 'host',
    inviteExpiresAt: created.inviteExpiresAt,
    expiresAt: created.expiresAt,
    serverNow: created.serverNow,
  }, corsOrigin);
}

async function handleP2PJoin(request, stub, roomId, corsOrigin) {
  const read = await readP2PJsonBody(request);
  if (!read.ok) return errorResponse(read.status, read.code, read.message, corsOrigin);
  const payload = read.value;
  if (!isPlainObject(payload) || typeof payload.inviteCode !== 'string') {
    return errorResponse(400, 'invalid_request', 'Request body must include an inviteCode string.', corsOrigin);
  }
  // The guest token is always generated server-side; anything the client sends
  // under a token-like field is ignored.
  const guestToken = randomToken(32);
  const upstream = await stub.fetch(`https://room.internal/v1/p2p/rooms/${roomId}/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: payload.inviteCode, guestToken }),
  });
  return relayRoomResponse(upstream, corsOrigin);
}

async function handleP2PCancel(request, stub, roomId, corsOrigin) {
  const forwardHeaders = { 'content-type': 'application/json' };
  const authorization = request.headers.get('Authorization');
  if (authorization !== null) forwardHeaders.authorization = authorization;
  const upstream = await stub.fetch(`https://room.internal/v1/p2p/rooms/${roomId}/cancel`, {
    method: 'POST',
    headers: forwardHeaders,
  });
  return relayRoomResponse(upstream, corsOrigin);
}

async function handleP2PWs(request, stub, roomId, corsOrigin) {
  if (request.headers.get('Upgrade') === null) {
    return errorResponse(426, 'upgrade_required', 'This endpoint requires a WebSocket upgrade.', corsOrigin);
  }
  const forwardHeaders = new Headers();
  for (const name of ['Upgrade', 'Connection', 'Sec-WebSocket-Key', 'Sec-WebSocket-Version', 'Origin']) {
    const value = request.headers.get(name);
    if (value !== null) forwardHeaders.set(name, value);
  }
  const upstream = await stub.fetch(`https://room.internal/v1/p2p/rooms/${roomId}/ws`, {
    method: 'GET',
    headers: forwardHeaders,
  });
  if (upstream.status === 101) return upstream;
  return relayRoomResponse(upstream, corsOrigin);
}

async function handleP2P(request, env, p2p, corsOrigin) {
  const binding = env?.P2P_ROOMS;
  if (!binding || typeof binding.get !== 'function' || typeof binding.idFromName !== 'function') {
    return errorResponse(503, 'p2p_not_configured', 'P2P signaling is not configured.', corsOrigin);
  }
  if (p2p.action === 'create') {
    // The Durable Object id must be derived from the same roomId that is
    // returned to the client. The ten-character invite is the only code the
    // player sees; only its first five characters select the room route.
    const inviteCode = randomInviteCode();
    const roomId = roomIdForInviteCode(inviteCode);
    const stub = binding.get(binding.idFromName(roomId));
    return handleP2PCreate(request, stub, roomId, corsOrigin, inviteCode);
  }
  const stub = binding.get(binding.idFromName(p2p.roomId));
  if (p2p.action === 'join') return handleP2PJoin(request, stub, p2p.roomId, corsOrigin);
  if (p2p.action === 'cancel') return handleP2PCancel(request, stub, p2p.roomId, corsOrigin);
  return handleP2PWs(request, stub, p2p.roomId, corsOrigin);
}

async function handleRequest(request, env) {
  // Exact Origin value to echo in Access-Control-Allow-Origin, or null for "no CORS grant".
  let corsOrigin = null;

  try {
    const allowedOrigins = parseAllowedOrigins(env?.ALLOWED_ORIGINS);
    if (allowedOrigins === null) {
      // Fail closed: a missing, empty, wildcard, or malformed allowlist disables the proxy.
      return errorResponse(503, 'proxy_not_configured', 'The proxy is not configured.', null);
    }

    // The Origin header is the only input used for the CORS decision. Proxy-style
    // headers such as Host, X-Forwarded-Host, Referer, or Sec-Fetch-* are ignored.
    const requestOrigin = request.headers.get('Origin');
    const originAllowed = requestOrigin !== null && allowedOrigins.has(requestOrigin);
    if (originAllowed) corsOrigin = requestOrigin;

    let url;
    try {
      url = new URL(request.url);
    } catch {
      return errorResponse(404, 'not_found', 'Not found.', corsOrigin);
    }

    // Existing auth proxy routes keep their exact behavior; P2P routes are
    // matched only when the auth route table has no match.
    const route = matchRoute(url.pathname);
    const p2p = route === null ? matchP2PRoute(url.pathname) : null;
    if (route === null && p2p === null) {
      return errorResponse(404, 'not_found', 'Not found.', corsOrigin);
    }
    const matched = route !== null ? route : p2p;

    if (requestOrigin !== null && !originAllowed) {
      return errorResponse(403, 'origin_not_allowed', 'Origin is not allowed.', null);
    }

    if (request.method === 'OPTIONS') {
      return handlePreflight(request, matched.method, corsOrigin);
    }

    if (request.method !== matched.method) {
      return methodNotAllowed(matched.method, corsOrigin, request.method === 'HEAD');
    }

    if (p2p !== null) {
      return await handleP2P(request, env, p2p, corsOrigin);
    }

    const timeoutMs = resolveTimeoutMs(env?.UPSTREAM_TIMEOUT_MS);
    const maxBodyBytes = resolveMaxBodyBytes(env?.MAX_BODY_BYTES);

    // GET routes never read or forward a request body.
    let bodyBytes;
    if (route.method !== 'GET') {
      if (declaredLengthExceeds(request.headers, maxBodyBytes)) {
        await cancelReadable(request.body);
        return errorResponse(413, 'payload_too_large', 'Request body is too large.', corsOrigin);
      }
      const read = await readStreamBytes(request.body, maxBodyBytes);
      if (!read.ok) {
        if (read.reason === 'too_large') {
          return errorResponse(413, 'payload_too_large', 'Request body is too large.', corsOrigin);
        }
        return errorResponse(400, 'invalid_request_body', 'Request body could not be read.', corsOrigin);
      }
      bodyBytes = read.bytes;
    }

    // Build forwarded request headers from the allowlist only.
    const upstreamHeaders = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) upstreamHeaders.set(name, value);
    }

    // Preserve the raw query string byte-for-byte. It never influences the destination.
    const rawUrl = request.url;
    const queryStart = rawUrl.indexOf('?');
    let rawQuery = queryStart === -1 ? '' : rawUrl.slice(queryStart);
    const hashStart = rawQuery.indexOf('#');
    if (hashStart !== -1) rawQuery = rawQuery.slice(0, hashStart);
    const upstreamUrl = route.upstreamUrl + rawQuery;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    // Propagate a client disconnect to the upstream request when the runtime exposes it.
    const clientSignal = request.signal;
    const abortFromClient = () => controller.abort();
    let clientAbortLinked = false;
    if (clientSignal && typeof clientSignal.addEventListener === 'function') {
      if (clientSignal.aborted) {
        controller.abort();
      } else {
        clientSignal.addEventListener('abort', abortFromClient, { once: true });
        clientAbortLinked = true;
      }
    }

    try {
      const init = {
        method: route.method,
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: controller.signal,
      };
      if (route.method !== 'GET') init.body = bodyBytes;

      let upstreamResponse;
      try {
        upstreamResponse = await fetch(upstreamUrl, init);
      } catch {
        if (timedOut) {
          return errorResponse(504, 'upstream_timeout', 'The upstream request timed out.', corsOrigin);
        }
        return errorResponse(502, 'upstream_unreachable', 'The upstream request failed.', corsOrigin);
      }

      const status = upstreamResponse.status;

      // Never relay a redirect: redirect:'manual' means any 3xx (or an opaque redirect) is a failure.
      if (upstreamResponse.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
        await cancelReadable(upstreamResponse.body);
        return errorResponse(502, 'upstream_redirect', 'The upstream returned an unexpected redirect.', corsOrigin);
      }
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        await cancelReadable(upstreamResponse.body);
        return errorResponse(502, 'upstream_bad_response', 'The upstream returned an unexpected response.', corsOrigin);
      }
      if (timedOut) {
        await cancelReadable(upstreamResponse.body);
        return errorResponse(504, 'upstream_timeout', 'The upstream request timed out.', corsOrigin);
      }

      const bodylessStatus = status === 204 || status === 205;
      let responseBody = null;
      if (bodylessStatus) {
        await cancelReadable(upstreamResponse.body);
      } else {
        if (declaredLengthExceeds(upstreamResponse.headers, maxBodyBytes)) {
          await cancelReadable(upstreamResponse.body);
          return errorResponse(502, 'upstream_response_too_large', 'The upstream response was too large.', corsOrigin);
        }
        const read = await readStreamBytes(upstreamResponse.body, maxBodyBytes);
        if (!read.ok) {
          if (timedOut) {
            return errorResponse(504, 'upstream_timeout', 'The upstream request timed out.', corsOrigin);
          }
          if (read.reason === 'too_large') {
            return errorResponse(502, 'upstream_response_too_large', 'The upstream response was too large.', corsOrigin);
          }
          return errorResponse(502, 'upstream_unreachable', 'The upstream request failed.', corsOrigin);
        }
        responseBody = read.bytes;
      }

      // Response headers are rebuilt from scratch. Only Content-Type is relayed;
      // Set-Cookie, Server, Location, upstream CORS headers, etc. are never copied.
      const responseHeaders = baseHeaders(corsOrigin);
      if (responseBody !== null) {
        const contentType = upstreamResponse.headers.get('content-type');
        if (contentType !== null && contentType.trim() !== '') {
          responseHeaders.set('Content-Type', contentType);
        }
      }
      return new Response(responseBody, { status, headers: responseHeaders });
    } finally {
      clearTimeout(timer);
      if (clientAbortLinked) clientSignal.removeEventListener('abort', abortFromClient);
    }
  } catch {
    // Generic response only: never expose exception text, stack traces, or request data.
    return errorResponse(500, 'internal_error', 'Internal error.', corsOrigin);
  }
}

export default {
  async fetch(request, env) {
    const response = await handleRequest(request, env);
    // HTTP HEAD responses never carry a body, including error responses.
    if (request.method !== 'HEAD' || response.body === null) return response;
    await cancelReadable(response.body);
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  },
};
