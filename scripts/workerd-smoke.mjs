import assert from 'node:assert/strict';

// Run this against a Worker already listening under `wrangler dev --local`.
// By default only paths rejected before the upstream fetch are exercised, so
// this smoke test makes no outbound request. Set WORKERD_LIVE=1 to add one
// unauthenticated GET that is relayed to the real Minecraft profile endpoint.
const base = process.env.WORKERD_URL ?? 'http://127.0.0.1:8791';
const live = process.env.WORKERD_LIVE === '1';
const route = '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode';
const allowed = 'https://example.com';
const checks = [];

async function check(name, path, init, verify) {
  let response;
  try {
    response = await fetch(base + path, init);
  } catch (error) {
    throw new Error(`Cannot reach local workerd at ${base}: ${error.message}`, { cause: error });
  }
  await verify(response);
  checks.push(`${name} -> ${response.status}`);
}

await check('allowed preflight', route, {
  method: 'OPTIONS',
  headers: {
    Origin: allowed,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'accept, authorization, content-type, x-xbl-contract-version',
  },
}, async response => {
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), allowed);
  assert.equal(response.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(
    response.headers.get('access-control-allow-headers'),
    'Accept, Authorization, Content-Type, X-XBL-Contract-Version',
  );
  assert.equal(response.headers.get('access-control-max-age'), '600');
  assert.equal(response.headers.get('allow'), 'OPTIONS, POST');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('vary'), 'Origin');
  assert.equal(await response.text(), '');
});

await check('disallowed origin', route, {
  method: 'POST',
  headers: { Origin: 'https://evil.example' },
  body: 'x',
}, async response => {
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal((await response.json()).error.code, 'origin_not_allowed');
});

await check('unknown fixed-route prefix', '/v1/auth/example.com/anything', {
  headers: { Origin: allowed },
}, async response => {
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('access-control-allow-origin'), allowed);
  assert.equal((await response.json()).error.code, 'not_found');
});

await check('wrong method', route, {
  method: 'GET',
  headers: { Origin: allowed },
}, async response => {
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'OPTIONS, POST');
  assert.equal((await response.json()).error.code, 'method_not_allowed');
});

await check('forbidden preflight header', route, {
  method: 'OPTIONS',
  headers: {
    Origin: allowed,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'x-evil',
  },
}, async response => {
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, 'header_not_allowed');
});

await check('oversized request rejected before upstream', route, {
  method: 'POST',
  headers: {
    Origin: allowed,
    'Content-Type': 'application/x-www-form-urlencoded',
  },
  body: 'a'.repeat(16385),
}, async response => {
  assert.equal(response.status, 413);
  assert.equal((await response.json()).error.code, 'payload_too_large');
});

if (live) {
  await check('live unauthenticated profile request', '/v1/auth/api.minecraftservices.com/minecraft/profile', {
    headers: { Origin: allowed },
  }, async response => {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('access-control-allow-origin'), allowed);
    assert.equal(response.headers.get('access-control-allow-credentials'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.equal(response.headers.get('vary'), 'Origin');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('server'), null);
    const body = await response.json();
    assert.equal(body.path, '/minecraft/profile');
  });
}

for (const line of checks) console.log(line);
