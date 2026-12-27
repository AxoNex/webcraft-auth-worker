// Public policy for the WebCraft authentication proxy.
// This module has no runtime dependencies and performs no I/O.

export const DEFAULT_TIMEOUT_MS = 12000;
export const MAX_TIMEOUT_MS = 30000;
export const DEFAULT_MAX_BODY_BYTES = 16384;

function freezeRoute(host, path, method) {
  return Object.freeze({ host, path, method });
}

// The complete set of upstream endpoints. Anything not listed here is never contacted.
export const ALLOWED_ROUTES = Object.freeze([
  freezeRoute('login.microsoftonline.com', '/consumers/oauth2/v2.0/devicecode', 'POST'),
  freezeRoute('login.microsoftonline.com', '/consumers/oauth2/v2.0/token', 'POST'),
  freezeRoute('user.auth.xboxlive.com', '/user/authenticate', 'POST'),
  freezeRoute('xsts.auth.xboxlive.com', '/xsts/authorize', 'POST'),
  freezeRoute('api.minecraftservices.com', '/authentication/login_with_xbox', 'POST'),
  freezeRoute('api.minecraftservices.com', '/minecraft/profile', 'GET'),
  freezeRoute('api.minecraftservices.com', '/player/certificates', 'POST'),
  freezeRoute('sessionserver.mojang.com', '/session/minecraft/join', 'POST'),
]);

const ROUTE_BY_WORKER_PATH = new Map(
  ALLOWED_ROUTES.map((route) => [
    `/v1/auth/${route.host}${route.path}`,
    Object.freeze({
      host: route.host,
      path: route.path,
      method: route.method,
      upstreamUrl: `https://${route.host}${route.path}`,
    }),
  ]),
);

// Only these client request headers may reach an upstream. Everything else
// (Cookie, Origin, Referer, Sec-*, X-Forwarded-*, CF-*, etc.) is dropped.
export const FORWARDED_REQUEST_HEADERS = Object.freeze([
  'accept',
  'authorization',
  'content-type',
  'x-xbl-contract-version',
]);

/**
 * Exact, case-sensitive lookup against the fixed route table.
 * Returns null for every unknown path, including look-alike prefixes.
 */
export function matchRoute(pathname) {
  return ROUTE_BY_WORKER_PATH.get(pathname) ?? null;
}

/**
 * Parse ALLOWED_ORIGINS. Returns a Set of exact origin strings, or null when
 * the configuration is missing, empty, or invalid (fail closed).
 * A literal "null" entry is kept so file:// callers can be opted in explicitly.
 */
export function parseAllowedOrigins(raw) {
  if (typeof raw !== 'string') return null;
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return null;

  const origins = new Set();
  for (const entry of entries) {
    if (entry === 'null') {
      origins.add('null');
      continue;
    }
    // Any wildcard in the list invalidates the whole configuration.
    if (entry.includes('*')) return null;
    // Must be an http(s) origin in the exact serialized form browsers send
    // (scheme://host[:port], lowercase, no trailing slash, path, query, or userinfo).
    let parsed;
    try {
      parsed = new URL(entry);
    } catch {
      return null;
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== entry) {
      return null;
    }
    origins.add(entry);
  }
  return origins.size > 0 ? origins : null;
}

/**
 * UPSTREAM_TIMEOUT_MS: positive integer, default 12000, clamped to 30000.
 * Missing, non-numeric, fractional, zero, and negative values use the default.
 */
export function resolveTimeoutMs(raw) {
  if (raw === undefined || raw === null) return DEFAULT_TIMEOUT_MS;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return DEFAULT_TIMEOUT_MS;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(value, MAX_TIMEOUT_MS);
}

/**
 * MAX_BODY_BYTES: non-negative integer, default 16384.
 * Zero disables the cap for both request and upstream response bodies.
 * Missing, non-numeric, fractional, negative, and unsafe values use the default.
 */
export function resolveMaxBodyBytes(raw) {
  if (raw === undefined || raw === null) return DEFAULT_MAX_BODY_BYTES;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return DEFAULT_MAX_BODY_BYTES;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return DEFAULT_MAX_BODY_BYTES;
  return value;
}
