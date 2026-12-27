import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/index.js';
import { ALLOWED_ROUTES } from '../src/policy.js';

const WORKER_ORIGIN = 'https://worker.example.com';
const ALLOWED = 'https://example.com';
const SECOND_ALLOWED = 'http://127.0.0.1:8080';
const ENV = Object.freeze({
  ALLOWED_ORIGINS: 'https://example.com, http://127.0.0.1:8080',
  UPSTREAM_TIMEOUT_MS: '5000',
  MAX_BODY_BYTES: '1024',
});
const ALLOWED_REQUEST_HEADERS = 'accept, authorization, content-type, x-xbl-contract-version';

function routeBy(host, path) {
  const route = ALLOWED_ROUTES.find((candidate) => candidate.host === host && candidate.path === path);
  assert.ok(route, `route table is missing ${host}${path}`);
  return route;
}

function workerUrl(route, query = '') {
  return `${WORKER_ORIGIN}/v1/auth/${route.host}${route.path}${query}`;
}

const DEVICE_CODE = routeBy('login.microsoftonline.com', '/consumers/oauth2/v2.0/devicecode');
const MS_TOKEN = routeBy('login.microsoftonline.com', '/consumers/oauth2/v2.0/token');
const XBL = routeBy('user.auth.xboxlive.com', '/user/authenticate');
const XSTS = routeBy('xsts.auth.xboxlive.com', '/xsts/authorize');
const MC_LOGIN = routeBy('api.minecraftservices.com', '/authentication/login_with_xbox');
const PROFILE = routeBy('api.minecraftservices.com', '/minecraft/profile');
const CERTIFICATES = routeBy('api.minecraftservices.com', '/player/certificates');
const JOIN = routeBy('sessionserver.mojang.com', '/session/minecraft/join');

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Replace global fetch for the duration of the test; returns a call recorder. */
function mockFetch(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (input, init) => {
    calls.push({ input, init });
    return handler(input, init);
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

/**
 * Track real timers created during the test. The wrapper deletes a handle before
 * invoking its callback, so a fired timer does not count as leaked. t.after
 * restores the globals and clears anything still active.
 */
function trackActiveTimers(t) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const active = new Set();
  globalThis.setTimeout = (callback, delay, ...args) => {
    const handle = originalSetTimeout(() => {
      active.delete(handle);
      callback(...args);
    }, delay);
    active.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    active.delete(handle);
    originalClearTimeout(handle);
  };
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    for (const handle of active) originalClearTimeout(handle);
  });
  return active;
}

/** Capture setTimeout/clearTimeout calls made inside `callback` without waiting. */
async function withCapturedTimers(callback) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const scheduled = [];
  const cleared = [];
  let nextId = 0;
  globalThis.setTimeout = (callbackFn, delay) => {
    nextId += 1;
    scheduled.push({ id: nextId, fn: callbackFn, delay });
    return nextId;
  };
  globalThis.clearTimeout = (id) => {
    cleared.push(id);
  };
  try {
    const result = await callback();
    return { result, scheduled, cleared };
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

function assertSecurityHeaders(res, { cors = null } = {}) {
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('vary'), 'Origin');
  assert.equal(res.headers.get('access-control-allow-origin'), cors);
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.equal(res.headers.get('location'), null);
}

async function readError(res) {
  assert.match(res.headers.get('content-type') ?? '', /^application\/json\b/);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message']);
  assert.equal(typeof body.error.message, 'string');
  return body.error;
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

test('preflight OPTIONS succeeds for every allowed route and allowed origin', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('fetch must not be called for a preflight');
  });
  for (const route of ALLOWED_ROUTES) {
    const res = await worker.fetch(
      new Request(workerUrl(route), {
        method: 'OPTIONS',
        headers: {
          Origin: ALLOWED,
          'Access-Control-Request-Method': route.method,
          'Access-Control-Request-Headers': 'Accept, Authorization, Content-Type, X-XBL-Contract-Version',
        },
      }),
      ENV,
    );
    assert.equal(res.status, 204);
    assert.equal(await res.text(), '');
    assertSecurityHeaders(res, { cors: ALLOWED });
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED);
    assert.equal(res.headers.get('access-control-allow-methods'), route.method);
    assert.equal(
      res.headers.get('access-control-allow-headers'),
      'Accept, Authorization, Content-Type, X-XBL-Contract-Version',
    );
    assert.equal(res.headers.get('access-control-max-age'), '600');
    assert.equal(res.headers.get('allow'), `OPTIONS, ${route.method}`);
  }
  assert.equal(calls.length, 0);
});

test('preflight without requested headers is allowed and never uses a wildcard', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('fetch must not be called for a preflight');
  });
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      method: 'OPTIONS',
      headers: { Origin: SECOND_ALLOWED, 'Access-Control-Request-Method': 'GET' },
    }),
    ENV,
  );
  assert.equal(res.status, 204);
  assertSecurityHeaders(res, { cors: SECOND_ALLOWED });
  assert.equal(res.headers.get('access-control-allow-methods'), 'GET');
  assert.equal(res.headers.get('access-control-allow-headers'), 'Accept, Authorization, Content-Type, X-XBL-Contract-Version');
  assert.equal(calls.length, 0);
});

test('preflight rejects requested headers outside the allowlist', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('fetch must not be called for a preflight');
  });
  for (const requested of ['authorization, cookie', 'x-custom-header', 'authorization, origin']) {
    const res = await worker.fetch(
      new Request(workerUrl(PROFILE), {
        method: 'OPTIONS',
        headers: {
          Origin: ALLOWED,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': requested,
        },
      }),
      ENV,
    );
    assert.equal(res.status, 403, requested);
    assertSecurityHeaders(res, { cors: ALLOWED });
    assert.equal(res.headers.get('access-control-allow-methods'), null);
    assert.equal(res.headers.get('access-control-allow-headers'), null);
    assert.equal(res.headers.get('allow'), 'OPTIONS, GET');
    const error = await readError(res);
    assert.equal(error.code, 'header_not_allowed');
  }
  assert.equal(calls.length, 0);
});

test('preflight with a method the route does not allow returns 405 and Allow', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('fetch must not be called for a preflight');
  });
  const cases = [
    [DEVICE_CODE, 'GET'],
    [DEVICE_CODE, 'PUT'],
    [DEVICE_CODE, 'DELETE'],
    [PROFILE, 'POST'],
    [PROFILE, 'DELETE'],
    [XBL, 'GET'],
  ];
  for (const [route, requestedMethod] of cases) {
    const res = await worker.fetch(
      new Request(workerUrl(route), {
        method: 'OPTIONS',
        headers: {
          Origin: ALLOWED,
          'Access-Control-Request-Method': requestedMethod,
          'Access-Control-Request-Headers': 'authorization',
        },
      }),
      ENV,
    );
    assert.equal(res.status, 405, `${requestedMethod} ${route.path}`);
    assertSecurityHeaders(res, { cors: ALLOWED });
    assert.equal(res.headers.get('allow'), `OPTIONS, ${route.method}`);
    assert.equal(res.headers.get('access-control-allow-methods'), null);
    assert.equal(res.headers.get('access-control-allow-headers'), null);
    assert.equal((await readError(res)).code, 'method_not_allowed');
  }
  assert.equal(calls.length, 0);
});

test('OPTIONS without Origin gets no CORS grant; OPTIONS from a disallowed origin gets 403', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('fetch must not be called for a preflight');
  });

  const noOrigin = await worker.fetch(new Request(workerUrl(DEVICE_CODE), { method: 'OPTIONS' }), ENV);
  assert.equal(noOrigin.status, 204);
  assert.equal(await noOrigin.text(), '');
  assertSecurityHeaders(noOrigin, { cors: null });
  assert.equal(noOrigin.headers.get('allow'), 'OPTIONS, POST');
  assert.equal(noOrigin.headers.get('access-control-allow-methods'), null);
  assert.equal(noOrigin.headers.get('access-control-allow-headers'), null);

  const denied = await worker.fetch(
    new Request(workerUrl(DEVICE_CODE), {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization',
      },
    }),
    ENV,
  );
  assert.equal(denied.status, 403);
  assertSecurityHeaders(denied, { cors: null });
  assert.equal(denied.headers.get('access-control-allow-methods'), null);
  assert.equal(denied.headers.get('access-control-allow-headers'), null);
  assert.equal((await readError(denied)).code, 'origin_not_allowed');

  assert.equal(calls.length, 0);
});

test('allowed Origin is echoed exactly with Vary: Origin and no credentials grant', async (t) => {
  mockFetch(t, () => jsonResponse({ id: 'profile-id', name: 'Player' }));
  for (const origin of [ALLOWED, SECOND_ALLOWED]) {
    const res = await worker.fetch(
      new Request(workerUrl(PROFILE), { headers: { Origin: origin, Authorization: 'Bearer abc' } }),
      ENV,
    );
    assert.equal(res.status, 200);
    assertSecurityHeaders(res, { cors: origin });
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.deepEqual(await res.json(), { id: 'profile-id', name: 'Player' });
  }
});

test('disallowed Origin is rejected with 403 and never reaches upstream', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for a disallowed origin');
  });
  for (const origin of ['https://evil.example', `${ALLOWED}.evil.example`, 'https://example.com:8443', 'HTTP://EXAMPLE.COM', '']) {
    const res = await worker.fetch(
      new Request(workerUrl(PROFILE), {
        headers: { Origin: origin, Authorization: 'Bearer SECRET-TOKEN-403' },
      }),
      ENV,
    );
    assert.equal(res.status, 403, `origin ${JSON.stringify(origin)}`);
    assertSecurityHeaders(res, { cors: null });
    const text = await res.text();
    const parsed = JSON.parse(text);
    assert.equal(parsed.error.code, 'origin_not_allowed');
    assert.equal(text.includes('SECRET-TOKEN-403'), false);
    assert.equal(text.includes('evil.example'), false);
    assert.equal(text.includes('example.com:8443'), false);
  }
  assert.equal(calls.length, 0);
});

test('spoofable request headers do not influence the Origin decision or get forwarded', async (t) => {
  const calls = mockFetch(t, () => jsonResponse({ ok: true }));

  const denied = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      headers: {
        Origin: 'https://evil.example',
        'X-Forwarded-Host': 'example.com',
        'X-Forwarded-Origin': ALLOWED,
        'X-Forwarded-For': '127.0.0.1',
        'X-Real-IP': '127.0.0.1',
        Referer: `${ALLOWED}/`,
        'Sec-Fetch-Site': 'same-origin',
        Forwarded: 'host=example.com;proto=https',
      },
    }),
    ENV,
  );
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, 'origin_not_allowed');
  assert.equal(calls.length, 0);

  const allowed = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      headers: {
        Origin: ALLOWED,
        'X-Forwarded-Host': 'evil.example',
        'X-Forwarded-Origin': 'https://evil.example',
        'X-Forwarded-For': '203.0.113.9',
        Referer: 'https://evil.example/',
        'Sec-Fetch-Site': 'cross-site',
        Forwarded: 'host=evil.example',
      },
    }),
    ENV,
  );
  assert.equal(allowed.status, 200);
  assertSecurityHeaders(allowed, { cors: ALLOWED });
  assert.equal(calls.length, 1);
  const forwarded = new Headers(calls[0].init.headers);
  assert.deepEqual([...forwarded.keys()], []);
});

test('requests without Origin are processed without CORS headers', async (t) => {
  const calls = mockFetch(t, () => jsonResponse({ id: 'profile-id' }));
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Authorization: 'Bearer token' } }),
    ENV,
  );
  assert.equal(res.status, 200);
  assertSecurityHeaders(res, { cors: null });
  assert.equal(calls.length, 1);
  assert.deepEqual(await res.json(), { id: 'profile-id' });
});

test('Origin: null is denied unless ALLOWED_ORIGINS explicitly contains null', async (t) => {
  const calls = mockFetch(t, () => jsonResponse({ ok: true }));

  const denied = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: 'null', Authorization: 'Bearer SECRET-NULL' } }),
    ENV,
  );
  assert.equal(denied.status, 403);
  assertSecurityHeaders(denied, { cors: null });
  const text = await denied.text();
  assert.equal(JSON.parse(text).error.code, 'origin_not_allowed');
  assert.equal(text.includes('SECRET-NULL'), false);

  const preflightDenied = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      method: 'OPTIONS',
      headers: { Origin: 'null', 'Access-Control-Request-Method': 'GET' },
    }),
    ENV,
  );
  assert.equal(preflightDenied.status, 403);
  assert.equal(preflightDenied.headers.get('access-control-allow-origin'), null);
  assert.equal(calls.length, 0);

  const envWithNull = { ...ENV, ALLOWED_ORIGINS: 'https://example.com, null' };
  const allowed = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: 'null' } }),
    envWithNull,
  );
  assert.equal(allowed.status, 200);
  assertSecurityHeaders(allowed, { cors: 'null' });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'null');

  const preflightAllowed = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      method: 'OPTIONS',
      headers: {
        Origin: 'null',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    }),
    envWithNull,
  );
  assert.equal(preflightAllowed.status, 204);
  assertSecurityHeaders(preflightAllowed, { cors: 'null' });
  assert.equal(preflightAllowed.headers.get('access-control-allow-methods'), 'GET');
  assert.equal(preflightAllowed.headers.get('access-control-allow-headers'), 'Accept, Authorization, Content-Type, X-XBL-Contract-Version');

  // A configured "null" must not make the string "Null" or "NULL" acceptable.
  // (HTTP header values are whitespace-trimmed by the runtime before reaching the Worker.)
  for (const bogus of ['Null', 'NULL', 'https://example.com/', 'null.evil.example']) {
    const rejected = await worker.fetch(
      new Request(workerUrl(PROFILE), { headers: { Origin: bogus } }),
      envWithNull,
    );
    assert.equal(rejected.status, 403, JSON.stringify(bogus));
  }

  assert.equal(calls.length, 1);
});

test('missing, wildcard, or malformed ALLOWED_ORIGINS fails closed with 503', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called without a valid allowlist');
  });
  const badEnvs = [
    undefined,
    {},
    { ALLOWED_ORIGINS: '' },
    { ALLOWED_ORIGINS: '   ' },
    { ALLOWED_ORIGINS: '*' },
    { ALLOWED_ORIGINS: 'https://example.com, *' },
    { ALLOWED_ORIGINS: 'https://*.example.com' },
    { ALLOWED_ORIGINS: 'https://example.com/' },
    { ALLOWED_ORIGINS: 'https://example.com/path' },
    { ALLOWED_ORIGINS: 'nonsense' },
  ];
  for (const env of badEnvs) {
    for (const origin of [ALLOWED, undefined]) {
      const headers = origin === undefined ? {} : { Origin: origin };
      const res = await worker.fetch(new Request(workerUrl(PROFILE), { headers }), env);
      assert.equal(res.status, 503, JSON.stringify({ env, origin }));
      assertSecurityHeaders(res, { cors: null });
      assert.equal((await readError(res)).code, 'proxy_not_configured');
    }
    const preflight = await worker.fetch(
      new Request(workerUrl(PROFILE), { method: 'OPTIONS', headers: { Origin: ALLOWED, 'Access-Control-Request-Method': 'GET' } }),
      env,
    );
    assert.equal(preflight.status, 503);
    assertSecurityHeaders(preflight, { cors: null });
  }
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

test('unknown paths return 404 and never reach upstream', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for unknown paths');
  });
  const unknownPaths = [
    '/',
    '/v1',
    '/v1/auth',
    '/v1/auth/',
    '/v1/auth/login.microsoftonline.com',
    '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode/',
    '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode/extra',
    '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/token2',
    '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/device',
    '/v1/auth/evil.example/consumers/oauth2/v2.0/devicecode',
    '/v1/auth/login.microsoftonline.com.evil.example/consumers/oauth2/v2.0/devicecode',
    '/v1/other/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode',
    '/v1/auth/LOGIN.MICROSOFTOONLINE.COM/consumers/oauth2/v2.0/devicecode',
    '/v1/auth/user.auth.xboxlive.com/user/authenticate/',
    '/v1/auth/user.auth.xboxlive.com/user/authenticate/extra',
    '/v1/auth/sessionserver.mojang.com/session/minecraft/join/extra',
    '/v1/auth/api.minecraftservices.com/minecraft/profile/',
    '/v1/auth/api.minecraftservices.com/minecraft/profile%2f',
    '/v1/auth/user.auth.xboxlive.com/user/authenticate%2f..%2f..%2fevil',
    '/v1/auth/user.auth.xboxlive.com/user/%252e%252e/authenticate',
    '/v1/auth/user.auth.xboxlive.com/user/%2e%2e/authenticate',
    '/v1/auth/user.auth.xboxlive.com/user/authenticate/..',
  ];
  for (const path of unknownPaths) {
    for (const method of ['GET', 'POST']) {
      const res = await worker.fetch(
        new Request(`${WORKER_ORIGIN}${path}`, {
          method,
          headers: { Origin: ALLOWED, Authorization: 'Bearer SECRET-404' },
        }),
        ENV,
      );
      assert.equal(res.status, 404, `${method} ${path}`);
      assertSecurityHeaders(res, { cors: ALLOWED });
      const text = await res.text();
      assert.equal(JSON.parse(text).error.code, 'not_found');
      assert.equal(text.includes('SECRET-404'), false);
    }
  }
  assert.equal(calls.length, 0);
});

test('dot-segment and backslash traversal cannot escape the route table', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for traversal attempts');
  });
  const rawUrls = [
    `${WORKER_ORIGIN}/v1/auth/user.auth.xboxlive.com/user/authenticate/%2e%2e/%2e%2e/%2e%2e/%2e%2e/evil.example/steal`,
    `${WORKER_ORIGIN}/v1/auth/user.auth.xboxlive.com/user/authenticate/../../../../evil.example/steal`,
    `${WORKER_ORIGIN}/v1/auth/user.auth.xboxlive.com/user/authenticate%2f..%2f..%2f..%2fevil.example%2fsteal`,
    `${WORKER_ORIGIN}/v1/auth/user.auth.xboxlive.com/user/%252e%252e/%252e%252e/evil.example/steal`,
    `${WORKER_ORIGIN}/v1/auth/user.auth.xboxlive.com/user/authenticate\\..\\..\\..\\..\\evil.example\\steal`,
    `${WORKER_ORIGIN}/v1/auth/evil.example/user/authenticate/../../user.auth.xboxlive.com/user/authenticate/extra`,
  ];
  for (const raw of rawUrls) {
    const request = new Request(raw, {
      method: 'POST',
      headers: { Origin: ALLOWED, Authorization: 'Bearer x', 'Content-Type': 'application/json' },
      body: '{}',
    });
    // The traversal may normalize to a different path, but never to an allowed route that is not the raw target.
    const res = await worker.fetch(request, ENV);
    assert.equal(res.status, 404, `${raw} -> ${new URL(raw).pathname}`);
    assertSecurityHeaders(res, { cors: ALLOWED });
  }
  assert.equal(calls.length, 0);
});

test('wrong methods return 405 with Allow and never reach upstream', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for wrong methods');
  });
  const cases = [
    [PROFILE, 'POST'],
    [PROFILE, 'PUT'],
    [PROFILE, 'PATCH'],
    [PROFILE, 'DELETE'],
    [DEVICE_CODE, 'GET'],
    [DEVICE_CODE, 'PUT'],
    [DEVICE_CODE, 'DELETE'],
    [MS_TOKEN, 'GET'],
    [XBL, 'GET'],
    [XSTS, 'PUT'],
    [MC_LOGIN, 'GET'],
    [CERTIFICATES, 'GET'],
    [JOIN, 'GET'],
    [JOIN, 'DELETE'],
    [JOIN, 'HEAD'],
    [PROFILE, 'HEAD'],
  ];
  for (const [route, method] of cases) {
    const res = await worker.fetch(
      new Request(workerUrl(route), {
        method,
        headers: { Origin: ALLOWED, Authorization: 'Bearer SECRET-405' },
      }),
      ENV,
    );
    assert.equal(res.status, 405, `${method} ${route.path}`);
    assert.equal(res.headers.get('allow'), `OPTIONS, ${route.method}`);
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('vary'), 'Origin');
    if (method === 'HEAD') {
      assert.equal(await res.text(), '');
      assert.equal(res.body, null);
    } else {
      const text = await res.text();
      assert.equal(JSON.parse(text).error.code, 'method_not_allowed');
      assert.equal(text.includes('SECRET-405'), false);
    }
  }

  const headNoOrigin = await worker.fetch(new Request(workerUrl(PROFILE), { method: 'HEAD' }), ENV);
  assert.equal(headNoOrigin.status, 405);
  assert.equal(headNoOrigin.headers.get('allow'), 'OPTIONS, GET');
  assert.equal(headNoOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal(headNoOrigin.headers.get('cache-control'), 'no-store');
  assert.equal(headNoOrigin.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await headNoOrigin.text(), '');

  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Upstream contract
// ---------------------------------------------------------------------------

test('each allowed route reaches exactly its fixed HTTPS upstream with method and allowlisted headers', async (t) => {
  const calls = mockFetch(t, (input) => {
    if (input === `https://${JOIN.host}${JOIN.path}`) {
      return new Response(null, {
        status: 204,
        headers: { 'Set-Cookie': 'leak=1', Server: 'upstream-secret' },
      });
    }
    return new Response(JSON.stringify({ echoed: true }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': 'leak=1; HttpOnly',
        Server: 'upstream-secret',
        Location: 'https://evil.example/leave',
        'X-Upstream-Secret': 'do-not-relay',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600',
      },
    });
  });

  const sentHeaders = {
    Accept: 'application/json',
    Authorization: 'Bearer test-marker-token',
    'Content-Type': 'application/json; charset=utf-8',
    'X-XBL-Contract-Version': '2022.05.05',
    Cookie: 'session=must-not-forward',
    Origin: ALLOWED,
    Referer: `${ALLOWED}/game`,
    'X-Forwarded-For': '203.0.113.9',
    'X-Evil': 'drop-me',
  };

  for (const route of ALLOWED_ROUTES) {
    calls.length = 0;
    const payload = JSON.stringify({ route: route.path, value: '5' });
    const init = { method: route.method, headers: sentHeaders };
    if (route.method !== 'GET') init.body = payload;
    const res = await worker.fetch(new Request(workerUrl(route), init), ENV);

    assert.equal(calls.length, 1, route.path);
    const { input, init: upstreamInit } = calls[0];
    assert.equal(input, `https://${route.host}${route.path}`);
    assert.equal(upstreamInit.method, route.method);
    assert.equal(upstreamInit.redirect, 'manual');
    assert.ok(upstreamInit.signal instanceof AbortSignal, 'an AbortSignal is passed upstream');
    assert.equal(upstreamInit.signal.aborted, false);

    const forwarded = new Headers(upstreamInit.headers);
    assert.deepEqual([...forwarded.keys()].sort(), [
      'accept',
      'authorization',
      'content-type',
      'x-xbl-contract-version',
    ]);
    assert.equal(forwarded.get('accept'), 'application/json');
    assert.equal(forwarded.get('authorization'), 'Bearer test-marker-token');
    assert.equal(forwarded.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(forwarded.get('x-xbl-contract-version'), '2022.05.05');
    for (const forbiddenName of ['cookie', 'origin', 'referer', 'x-forwarded-for', 'x-evil', 'host', 'content-length']) {
      assert.equal(forwarded.has(forbiddenName), false, `${forbiddenName} must not be forwarded`);
    }

    if (route.method === 'GET') {
      assert.equal(upstreamInit.body, undefined);
    } else {
      assert.ok(upstreamInit.body instanceof Uint8Array);
      assert.equal(new TextDecoder().decode(upstreamInit.body), payload);
    }

    assertSecurityHeaders(res, { cors: ALLOWED });
    for (const stripped of ['set-cookie', 'server', 'location', 'x-upstream-secret', 'access-control-allow-credentials']) {
      assert.equal(res.headers.get(stripped), null, `${stripped} must be stripped`);
    }
    assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    if (route.path === JOIN.path) {
      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
      assert.equal(res.headers.get('content-type'), null);
    } else {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.deepEqual(await res.json(), { echoed: true });
    }
  }
});

test('query strings are preserved verbatim and never change the upstream destination', async (t) => {
  const calls = mockFetch(t, () => jsonResponse({ ok: true }));
  const rawQueries = [
    '?client_id=abc&scope=XboxLive.signin%20offline_access&x=1+2&empty=&flag&dup=1&dup=2',
    '?encoded=%2F%26%3D%25&plus=a+b&unicode=%E4%B8%AD',
    '?url=https://evil.example/steal&host=evil.example&redirect_uri=https%3A%2F%2Fevil.example',
    '?',
  ];
  for (const rawQuery of rawQueries) {
    calls.length = 0;
    const res = await worker.fetch(
      new Request(workerUrl(DEVICE_CODE, rawQuery), {
        method: 'POST',
        headers: { Origin: ALLOWED, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'client_id=abc&scope=XboxLive.signin+offline_access',
      }),
      ENV,
    );
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input, `https://${DEVICE_CODE.host}${DEVICE_CODE.path}${rawQuery}`);
  }
});

test('GET profile success relays the upstream status and body with sanitized headers', async (t) => {
  const profile = { id: 'uuid-1', name: 'Player', skins: [{ state: 'ACTIVE', url: 'https://example.com/skin.png' }] };
  const calls = mockFetch(t, () => jsonResponse(profile, 200, {
    'Set-Cookie': 'leak=1',
    Server: 'upstream-secret',
    Location: 'https://evil.example/',
    'X-Upstream-Secret': 'no',
  }));
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED, Authorization: 'Bearer mc-token' } }),
    ENV,
  );
  assert.equal(res.status, 200);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.deepEqual(await res.json(), profile);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'https://api.minecraftservices.com/minecraft/profile');
  assert.equal(calls[0].init.body, undefined);
  const forwarded = new Headers(calls[0].init.headers);
  assert.equal(forwarded.get('authorization'), 'Bearer mc-token');
});

// ---------------------------------------------------------------------------
// Request body limits
// ---------------------------------------------------------------------------

test('request body at the configured limit is forwarded byte-for-byte', async (t) => {
  // The cap applies to the response body too, so keep this upstream reply within 8 bytes.
  const calls = mockFetch(t, () => new Response('true', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
  const env = { ...ENV, MAX_BODY_BYTES: '8' };
  const binary = new Uint8Array([0, 255, 1, 254, 2, 253, 3, 4]);
  const res = await worker.fetch(
    new Request(workerUrl(MC_LOGIN), {
      method: 'POST',
      headers: { Origin: ALLOWED, 'Content-Type': 'application/octet-stream' },
      body: binary,
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].init.body instanceof Uint8Array);
  assert.deepEqual(new Uint8Array(calls[0].init.body), binary);
});

test('request body over the limit is rejected with 413 from a streaming body', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for an oversized request body');
  });
  let cancelled = false;
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(8).fill(pulls));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request(workerUrl(MC_LOGIN), {
    method: 'POST',
    headers: {
      Origin: ALLOWED,
      'Content-Type': 'application/json',
      Authorization: 'Bearer SECRET-BODY-TOKEN',
    },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(request, { ...ENV, MAX_BODY_BYTES: '10' });
  assert.equal(res.status, 413);
  assertSecurityHeaders(res, { cors: ALLOWED });
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'payload_too_large');
  assert.equal(text.includes('SECRET-BODY-TOKEN'), false);
  assert.equal(calls.length, 0);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 3, `worker kept pulling an unbounded body (${pulls} pulls)`);
});

test('declared Content-Length over the limit returns 413 before reading the body stream', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for an oversized request body');
  });
  const request = new Request(workerUrl(MC_LOGIN), {
    method: 'POST',
    headers: {
      Origin: ALLOWED,
      'Content-Type': 'application/json',
      Authorization: 'Bearer SECRET-CL-TOKEN',
      'Content-Length': '1000',
    },
    body: '{}',
  });
  let reads = 0;
  let cancels = 0;
  const fakeStream = {
    getReader() {
      reads += 1;
      throw new Error('worker must check Content-Length before reading');
    },
    cancel() {
      cancels += 1;
      return Promise.resolve();
    },
  };
  Object.defineProperty(request, 'body', { value: fakeStream, configurable: true });

  const res = await worker.fetch(request, { ...ENV, MAX_BODY_BYTES: '10' });
  assert.equal(res.status, 413);
  assertSecurityHeaders(res, { cors: ALLOWED });
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'payload_too_large');
  assert.equal(text.includes('SECRET-CL-TOKEN'), false);
  assert.equal(reads, 0);
  assert.equal(cancels, 1);
  assert.equal(calls.length, 0);
});

test('an understated Content-Length does not bypass the streaming cap', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for an oversized request body');
  });
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(8).fill(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request(workerUrl(MC_LOGIN), {
    method: 'POST',
    headers: {
      Origin: ALLOWED,
      'Content-Type': 'application/json',
      'Content-Length': '1',
    },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(request, { ...ENV, MAX_BODY_BYTES: '10' });
  assert.equal(res.status, 413);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal((await res.json()).error.code, 'payload_too_large');
  assert.equal(cancelled, true);
  assert.equal(calls.length, 0);
});

test('a request body stream that errors returns a generic 400 without upstream call', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error('upstream must not be called for an unreadable request body');
  });
  const stream = new ReadableStream({
    pull() {
      throw new Error('secret-internal-detail-400');
    },
  });
  const request = new Request(workerUrl(MC_LOGIN), {
    method: 'POST',
    headers: { Origin: ALLOWED, 'Content-Type': 'application/json', Authorization: 'Bearer SECRET-STREAM-400' },
    body: stream,
    duplex: 'half',
  });
  const res = await worker.fetch(request, ENV);
  assert.equal(res.status, 400);
  assertSecurityHeaders(res, { cors: ALLOWED });
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'invalid_request_body');
  assert.equal(text.includes('secret-internal-detail-400'), false);
  assert.equal(text.includes('SECRET-STREAM-400'), false);
  assert.equal(calls.length, 0);
});

test('the default MAX_BODY_BYTES is 16384 for both request and upstream response', async (t) => {
  const calls = mockFetch(t, (input) =>
    new Response('y'.repeat(input.endsWith('/minecraft/profile') ? 16385 : 16384), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  const env = { ALLOWED_ORIGINS: ALLOWED };

  const exact = await worker.fetch(
    new Request(workerUrl(MC_LOGIN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(16384),
    }),
    env,
  );
  assert.equal(exact.status, 200);
  assert.equal((await exact.text()).length, 16384);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.body.byteLength, 16384);

  const tooBigRequest = await worker.fetch(
    new Request(workerUrl(MC_LOGIN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(16385),
    }),
    env,
  );
  assert.equal(tooBigRequest.status, 413);
  assertSecurityHeaders(tooBigRequest, { cors: null });
  assert.equal((await tooBigRequest.json()).error.code, 'payload_too_large');
  assert.equal(calls.length, 1);

  const oversizedUpstream = await worker.fetch(new Request(workerUrl(PROFILE)), env);
  assert.equal(oversizedUpstream.status, 502);
  assertSecurityHeaders(oversizedUpstream, { cors: null });
  assert.equal((await oversizedUpstream.json()).error.code, 'upstream_response_too_large');
  assert.equal(calls.length, 2);
});

test('MAX_BODY_BYTES=0 disables the cap for request and upstream response bodies', async (t) => {
  const big = 40000;
  const calls = mockFetch(t, () =>
    new Response('r'.repeat(big), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }),
  );
  const env = { ...ENV, MAX_BODY_BYTES: '0' };
  const requestBody = 'q'.repeat(big - 2);
  const res = await worker.fetch(
    new Request(workerUrl(MC_LOGIN), {
      method: 'POST',
      headers: { Origin: ALLOWED, 'Content-Type': 'application/octet-stream' },
      body: requestBody,
    }),
    env,
  );
  assert.equal(res.status, 200);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.body.byteLength, big - 2);
  assert.equal((await res.text()).length, big);
});

// ---------------------------------------------------------------------------
// Upstream response handling
// ---------------------------------------------------------------------------

test('upstream 3xx responses are rejected as 502 and never relayed', async (t) => {
  const statuses = [300, 301, 302, 303, 304, 307, 308];
  const calls = mockFetch(t, () => {
    const status = queue.shift();
    return new Response(status === 304 ? null : 'redirect body', {
      status,
      headers: {
        Location: 'https://evil.example/redirect-target',
        'Set-Cookie': 'leak=1',
        Server: 'upstream-secret',
      },
    });
  });
  const queue = [];
  for (const status of statuses) {
    queue.push(status);
    const res = await worker.fetch(
      new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED, Authorization: 'Bearer SECRET-3XX' } }),
      ENV,
    );
    assert.equal(res.status, 502, `upstream ${status}`);
    assertSecurityHeaders(res, { cors: ALLOWED });
    const text = await res.text();
    assert.equal(JSON.parse(text).error.code, 'upstream_redirect');
    assert.equal(text.includes('evil.example'), false);
    assert.equal(text.includes('redirect body'), false);
    assert.equal(text.includes('SECRET-3XX'), false);
  }
  assert.equal(calls.length, statuses.length);
  assert.equal(calls.every((call) => call.init.redirect === 'manual'), true);
});

test('an opaque redirect response is rejected as 502', async (t) => {
  const calls = mockFetch(t, () => ({
    type: 'opaqueredirect',
    status: 0,
    headers: new Headers({ Location: 'https://evil.example/' }),
    body: null,
  }));
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }),
    ENV,
  );
  assert.equal(res.status, 502);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal((await res.json()).error.code, 'upstream_redirect');
  assert.equal(res.headers.get('location'), null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'manual');
});

test('upstream network failures return a generic 502 without leaking details', async (t) => {
  mockFetch(t, () =>
    Promise.reject(
      new TypeError('fetch failed: connect ECONNREFUSED 203.0.113.9:443 token=SECRET-TOKEN-502'),
    ),
  );
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      headers: { Origin: ALLOWED, Authorization: 'Bearer SECRET-BEARER-502' },
    }),
    ENV,
  );
  assert.equal(res.status, 502);
  assertSecurityHeaders(res, { cors: ALLOWED });
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'upstream_unreachable');
  for (const leak of ['ECONNREFUSED', '203.0.113.9', 'SECRET-TOKEN-502', 'SECRET-BEARER-502', 'TypeError', 'fetch failed']) {
    assert.equal(text.includes(leak), false, leak);
  }
});

test('upstream timeout aborts the passed AbortSignal, returns 504, and clears its timer', async (t) => {
  const active = trackActiveTimers(t);
  let seenSignal = null;
  let aborted = false;
  let calls = 0;
  mockFetch(t, (input, init) => {
    calls += 1;
    seenSignal = init.signal;
    return new Promise((resolve, reject) => {
      init.signal.addEventListener(
        'abort',
        () => {
          aborted = true;
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        },
        { once: true },
      );
    });
  });
  const env = { ...ENV, UPSTREAM_TIMEOUT_MS: '25' };
  const started = Date.now();
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), {
      headers: { Origin: ALLOWED, Authorization: 'Bearer SECRET-BEARER-504' },
    }),
    env,
  );
  const elapsed = Date.now() - started;
  assert.equal(res.status, 504);
  assertSecurityHeaders(res, { cors: ALLOWED });
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'upstream_timeout');
  for (const leak of ['AbortError', 'aborted', '25', 'SECRET-BEARER-504', 'timed out at']) {
    assert.equal(text.includes(leak), false, leak);
  }
  assert.equal(seenSignal.aborted, true);
  assert.equal(aborted, true);
  assert.equal(calls, 1);
  assert.ok(elapsed >= 15, `timeout fired too early (${elapsed}ms)`);
  assert.equal(active.size, 0, 'timer must be cleared after timeout');
});

test('timeout also covers reading the upstream response body', async (t) => {
  const active = trackActiveTimers(t);
  let upstreamSignal = null;
  mockFetch(t, (input, init) => {
    upstreamSignal = init.signal;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([123]));
        init.signal.addEventListener(
          'abort',
          () => {
            try {
              controller.error(new DOMException('The operation was aborted.', 'AbortError'));
            } catch {
              // already closed or errored
            }
          },
          { once: true },
        );
      },
      cancel() {},
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const env = { ...ENV, UPSTREAM_TIMEOUT_MS: '25' };
  const res = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }),
    env,
  );
  assert.equal(res.status, 504);
  assertSecurityHeaders(res, { cors: ALLOWED });
  const text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'upstream_timeout');
  assert.equal(text.includes('AbortError'), false);
  assert.equal(upstreamSignal.aborted, true);
  assert.equal(active.size, 0, 'timer must be cleared after a timeout during body read');
});

test('oversized upstream responses are rejected as 502 without relaying partial data', async (t) => {
  const env = { ...ENV, MAX_BODY_BYTES: '10' };
  let mode = 'declared';
  let cancelledCount = 0;
  const calls = mockFetch(t, () => {
    if (mode === 'declared') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(20).fill(65));
        },
        cancel() {
          cancelledCount += 1;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Length': '20' },
      });
    }
    if (mode === 'stream') {
      const stream = new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(8).fill(65));
        },
        cancel() {
          cancelledCount += 1;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('0123456789', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  });

  // Declared Content-Length over the limit.
  let res = await worker.fetch(new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }), env);
  assert.equal(res.status, 502);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  let text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'upstream_response_too_large');
  assert.equal(text.includes('AAAA'), false);
  assert.equal(cancelledCount, 1);

  // Streaming body without a Content-Length header.
  mode = 'stream';
  res = await worker.fetch(new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }), env);
  assert.equal(res.status, 502);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  text = await res.text();
  assert.equal(JSON.parse(text).error.code, 'upstream_response_too_large');
  assert.equal(text.includes('AAAA'), false);
  assert.equal(cancelledCount, 2);

  // Exactly at the limit is relayed unchanged.
  mode = 'exact';
  res = await worker.fetch(new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }), env);
  assert.equal(res.status, 200);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal(res.headers.get('content-type'), 'text/plain');
  assert.equal(await res.text(), '0123456789');
  assert.equal(calls.length, 3);
});

test('upstream error statuses and bodies are relayed with sanitized headers', async (t) => {
  mockFetch(t, () =>
    new Response(JSON.stringify({ error: 'authorization_pending', correlation_id: 'abc' }), {
      status: 400,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': 'ms=sensitive',
        Server: 'Microsoft-IIS/10.0',
        Location: 'https://evil.example/',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600',
      },
    }),
  );
  const res = await worker.fetch(
    new Request(workerUrl(MS_TOKEN), {
      method: 'POST',
      headers: { Origin: ALLOWED, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token',
    }),
    ENV,
  );
  assert.equal(res.status, 400);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.equal(res.headers.get('server'), null);
  assert.equal(res.headers.get('location'), null);
  assert.equal(res.headers.get('access-control-allow-origin'), ALLOWED);
  assert.deepEqual(await res.json(), { error: 'authorization_pending', correlation_id: 'abc' });
});

// ---------------------------------------------------------------------------
// Timeout configuration, timer/abort cleanup, and absence of logging
// ---------------------------------------------------------------------------

test('UPSTREAM_TIMEOUT_MS defaults to 12000 and is clamped to 30000', async (t) => {
  const calls = mockFetch(t, () => jsonResponse({ ok: true }));
  const cases = [
    [undefined, 12000],
    ['250', 250],
    ['30000', 30000],
    ['30001', 30000],
    ['999999', 30000],
    ['0', 12000],
    ['-5', 12000],
    ['abc', 12000],
  ];
  for (const [value, expectedDelay] of cases) {
    calls.length = 0;
    const env = value === undefined ? { ALLOWED_ORIGINS: ALLOWED } : { ...ENV, UPSTREAM_TIMEOUT_MS: value };
    const { result, scheduled, cleared } = await withCapturedTimers(() =>
      worker.fetch(new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }), env),
    );
    assert.equal(result.status, 200);
    assert.equal(calls.length, 1);
    const timer = scheduled.find((entry) => entry.delay === expectedDelay);
    assert.ok(timer, `expected a timer with delay ${expectedDelay}, got ${JSON.stringify(scheduled.map((entry) => entry.delay))}`);
    assert.equal(cleared.includes(timer.id), true, 'timer must be cleared after success');
  }
});

test('timer is cleared after a successful upstream exchange', async (t) => {
  const active = trackActiveTimers(t);
  const calls = mockFetch(t, () => jsonResponse({ ok: true }));
  const res = await worker.fetch(new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED } }), ENV);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(active.size, 0);
});

test('aborting the client request aborts the upstream fetch and clears the timer', async (t) => {
  const active = trackActiveTimers(t);
  let upstreamSignal = null;
  let markCalled;
  const called = new Promise((resolve) => {
    markCalled = resolve;
  });
  mockFetch(t, (input, init) => {
    upstreamSignal = init.signal;
    markCalled();
    return new Promise((resolve, reject) => {
      init.signal.addEventListener(
        'abort',
        () => reject(new DOMException('The operation was aborted.', 'AbortError')),
        { once: true },
      );
    });
  });
  const client = new AbortController();
  const request = new Request(workerUrl(PROFILE), {
    headers: { Origin: ALLOWED },
    signal: client.signal,
  });
  const pending = worker.fetch(request, ENV);
  await called;
  client.abort();
  const res = await pending;
  assert.equal(res.status, 502);
  assertSecurityHeaders(res, { cors: ALLOWED });
  assert.equal((await res.json()).error.code, 'upstream_unreachable');
  assert.equal(upstreamSignal.aborted, true);
  assert.equal(active.size, 0);
});

test('the worker never writes to console', async (t) => {
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = {};
  let logged = 0;
  for (const name of methods) {
    originals[name] = console[name];
    console[name] = () => {
      logged += 1;
    };
  }
  t.after(() => {
    for (const name of methods) console[name] = originals[name];
  });
  mockFetch(t, () => jsonResponse({ ok: true }));

  const ok = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: ALLOWED, Authorization: 'Bearer SECRET-NO-LOG' } }),
    ENV,
  );
  assert.equal(ok.status, 200);
  await ok.text();

  const denied = await worker.fetch(
    new Request(workerUrl(PROFILE), { headers: { Origin: 'https://evil.example', Authorization: 'Bearer SECRET-NO-LOG' } }),
    ENV,
  );
  assert.equal(denied.status, 403);
  await denied.text();

  assert.equal(logged, 0);
});

test('HEAD responses never carry a body, including error responses', async (t) => {
  let upstreamCalls = 0;
  mockFetch(t, () => {
    upstreamCalls += 1;
    return jsonResponse({ should: 'never be used' });
  });

  // Unknown path with an allowed origin: 404, empty body, security headers intact.
  const notFound = await worker.fetch(
    new Request(workerUrl('/v1/auth/example.com/not-a-route'), { method: 'HEAD', headers: { Origin: ALLOWED } }),
    ENV,
  );
  assert.equal(notFound.status, 404);
  assert.equal(notFound.body, null);
  assert.equal(await notFound.text(), '');
  assertSecurityHeaders(notFound, { cors: ALLOWED });

  // Disallowed origin on an allowed route: 403, empty body, no CORS grant.
  const denied = await worker.fetch(
    new Request(workerUrl(PROFILE), { method: 'HEAD', headers: { Origin: 'https://evil.example' } }),
    ENV,
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.body, null);
  assert.equal(await denied.text(), '');
  assertSecurityHeaders(denied, { cors: null });

  // Missing configuration: 503, empty body, still fails closed.
  const unconfigured = await worker.fetch(
    new Request(workerUrl(PROFILE), { method: 'HEAD', headers: { Origin: ALLOWED } }),
    {},
  );
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.body, null);
  assert.equal(await unconfigured.text(), '');
  assertSecurityHeaders(unconfigured, { cors: null });

  // Plain HEAD on an allowed route: 405, empty body, Allow header preserved.
  const wrongMethod = await worker.fetch(
    new Request(workerUrl(PROFILE), { method: 'HEAD', headers: { Origin: ALLOWED } }),
    ENV,
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.body, null);
  assert.equal(await wrongMethod.text(), '');
  assert.equal(wrongMethod.headers.get('allow'), 'OPTIONS, GET');
  assertSecurityHeaders(wrongMethod, { cors: ALLOWED });

  assert.equal(upstreamCalls, 0);
});
