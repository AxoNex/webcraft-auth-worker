// WebCraft authentication proxy - Cloudflare Worker entry point.
//
// A fixed-destination relay for browser credentials that the Microsoft, Xbox,
// and Mojang endpoints refuse to serve with CORS headers. There is no logging,
// no telemetry, no storage, and no third-party runtime dependency.

import {
  FORWARDED_REQUEST_HEADERS,
  matchRoute,
  parseAllowedOrigins,
  resolveMaxBodyBytes,
  resolveTimeoutMs,
} from './policy.js';

const ALLOWED_REQUEST_HEADER_SET = new Set(FORWARDED_REQUEST_HEADERS);
const ALLOWED_REQUEST_HEADER_LIST = 'Accept, Authorization, Content-Type, X-XBL-Contract-Version';
const ERROR_CONTENT_TYPE = 'application/json; charset=utf-8';
const PREFLIGHT_MAX_AGE_SECONDS = '600';

/**
 * Headers common to every Worker-generated response.
 * `origin` is the exact, already-validated Origin value to echo, or null when
 * the response must not carry CORS permission (including disallowed origins).
 */
function baseHeaders(origin) {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Vary', 'Origin');
  if (origin !== null) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}

// All messages are static. Never interpolate request data, upstream errors, or tokens.
function errorResponse(status, code, message, origin, extraHeaders = {}) {
  const headers = baseHeaders(origin);
  headers.set('Content-Type', ERROR_CONTENT_TYPE);
  for (const name of Object.keys(extraHeaders)) headers.set(name, extraHeaders[name]);
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers });
}

function methodNotAllowed(route, origin, bodyless) {
  const allow = `OPTIONS, ${route.method}`;
  if (bodyless) {
    const headers = baseHeaders(origin);
    headers.set('Allow', allow);
    return new Response(null, { status: 405, headers });
  }
  return errorResponse(405, 'method_not_allowed', 'Method not allowed for this route.', origin, { Allow: allow });
}

async function cancelReadable(stream) {
  if (!stream || typeof stream.cancel !== 'function') return;
  try {
    await stream.cancel();
  } catch {
    // best effort only
  }
}

/**
 * Read a byte stream into memory, enforcing an optional byte cap.
 * limit === 0 means unlimited. On overflow the reader is cancelled immediately.
 */
async function readStreamBytes(stream, limit) {
  if (stream === null || stream === undefined) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        try {
          await reader.cancel();
        } catch {
          // best effort only
        }
        return { ok: false, reason: 'read_error' };
      }
      total += value.byteLength;
      if (limit > 0 && total > limit) {
        try {
          await reader.cancel();
        } catch {
          // best effort only
        }
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read_error' };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

function declaredLengthExceeds(headers, limit) {
  if (limit <= 0) return false;
  const raw = headers.get('content-length');
  if (raw === null) return false;
  const value = Number(raw.trim());
  return Number.isFinite(value) && value > limit;
}

function handlePreflight(request, route, origin) {
  const allow = `OPTIONS, ${route.method}`;

  // No Origin header: not a browser CORS preflight. Reply without CORS headers.
  if (origin === null) {
    const headers = baseHeaders(null);
    headers.set('Allow', allow);
    return new Response(null, { status: 204, headers });
  }

  const requestedMethod = request.headers.get('Access-Control-Request-Method');
  if (requestedMethod !== null && requestedMethod !== route.method) {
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
  headers.set('Access-Control-Allow-Methods', route.method);
  headers.set('Access-Control-Allow-Headers', ALLOWED_REQUEST_HEADER_LIST);
  headers.set('Access-Control-Max-Age', PREFLIGHT_MAX_AGE_SECONDS);
  return new Response(null, { status: 204, headers });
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

    const route = matchRoute(url.pathname);
    if (route === null) {
      return errorResponse(404, 'not_found', 'Not found.', corsOrigin);
    }

    if (requestOrigin !== null && !originAllowed) {
      return errorResponse(403, 'origin_not_allowed', 'Origin is not allowed.', null);
    }

    if (request.method === 'OPTIONS') {
      return handlePreflight(request, route, corsOrigin);
    }

    if (request.method !== route.method) {
      return methodNotAllowed(route, corsOrigin, request.method === 'HEAD');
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
