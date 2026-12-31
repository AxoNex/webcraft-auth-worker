// Shared Fetch-API HTTP helpers for the authentication proxy and the P2P
// signaling endpoints. No runtime dependencies, no logging, no I/O.

export const ERROR_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * Headers common to every Worker-generated response.
 * `origin` is the exact, already-validated Origin value to echo, or null when
 * the response must not carry CORS permission (including disallowed origins).
 */
export function baseHeaders(origin) {
  const headers = new Headers();
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Vary', 'Origin');
  if (origin !== null) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}

// All messages are static. Never interpolate request data, upstream errors, or tokens.
export function errorResponse(status, code, message, origin, extraHeaders = {}) {
  const headers = baseHeaders(origin);
  headers.set('Content-Type', ERROR_CONTENT_TYPE);
  for (const name of Object.keys(extraHeaders)) headers.set(name, extraHeaders[name]);
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers });
}

export function jsonResponse(status, payload, origin, extraHeaders = {}) {
  const headers = baseHeaders(origin);
  headers.set('Content-Type', ERROR_CONTENT_TYPE);
  for (const name of Object.keys(extraHeaders)) headers.set(name, extraHeaders[name]);
  return new Response(JSON.stringify(payload), { status, headers });
}

export function methodNotAllowed(method, origin, bodyless) {
  const allow = `OPTIONS, ${method}`;
  if (bodyless) {
    const headers = baseHeaders(origin);
    headers.set('Allow', allow);
    return new Response(null, { status: 405, headers });
  }
  return errorResponse(405, 'method_not_allowed', 'Method not allowed for this route.', origin, { Allow: allow });
}

export async function cancelReadable(stream) {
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
export async function readStreamBytes(stream, limit) {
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

export function declaredLengthExceeds(headers, limit) {
  if (limit <= 0) return false;
  const raw = headers.get('content-length');
  if (raw === null) return false;
  const value = Number(raw.trim());
  return Number.isFinite(value) && value > limit;
}
