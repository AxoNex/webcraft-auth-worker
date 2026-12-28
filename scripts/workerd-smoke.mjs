import assert from 'node:assert/strict';

// Run this against a Worker already listening under `wrangler dev --local`.
// By default only paths rejected before the upstream fetch are exercised, so
// this smoke test makes no outbound request. Set WORKERD_LIVE=1 to add an
// unauthenticated profile GET and a device-code request to the real endpoints.
const base = process.env.WORKERD_URL ?? 'http://127.0.0.1:8791';
const live = process.env.WORKERD_LIVE === '1';
const route = '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode';
const allowed = 'https://example.com';
const clientId = 'c36a9fb6-4f2a-41ff-90bd-ae7cc92031eb';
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

function assertLiveSanitizedHeaders(response) {
  assert.equal(response.headers.get('access-control-allow-origin'), allowed);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('vary'), 'Origin');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('server'), null);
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

  await check('live device-code request', '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode', {
    method: 'POST',
    headers: {
      Origin: allowed,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ client_id: clientId, scope: 'XboxLive.signin offline_access' }),
  }, async response => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), allowed);
    assert.equal(response.headers.get('access-control-allow-credentials'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
    assert.equal(response.headers.get('vary'), 'Origin');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('server'), null);
    const body = await response.json();
    assert.ok(typeof body.device_code === 'string' && body.device_code.length >= 20);
    assert.ok(typeof body.user_code === 'string' && body.user_code.length > 0);
    assert.ok(typeof body.verification_uri === 'string' && body.verification_uri.startsWith('https://'));
    assert.ok(Number.isInteger(body.expires_in) && body.expires_in > 0);
    assert.ok(Number.isInteger(body.interval) && body.interval > 0);
  });

  // The remaining authenticated routes are deliberately sent invalid input.
  // They must still reach their fixed upstream through workerd, relay its
  // ordinary error status/body, and never expose upstream headers or secrets.
  const jsonHeaders = { Origin: allowed, Accept: 'application/json' };
  await check('live token poll with invalid device code', '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/token', {
    method: 'POST',
    headers: {
      ...jsonHeaders,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: clientId,
      device_code: '_local-smoke-invalid-device-code_',
    }),
  }, async response => {
    assert.equal(response.status, 400);
    assertLiveSanitizedHeaders(response);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
    assert.equal((await response.json()).error, 'invalid_grant');
  });

  await check('live XBL request with invalid ticket', '/v1/auth/user.auth.xboxlive.com/user/authenticate', {
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: 'd=_local-smoke-invalid_' },
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT',
    }),
  }, async response => {
    assert.equal(response.status, 401);
    assertLiveSanitizedHeaders(response);
    assert.equal(await response.text(), '');
  });

  await check('live XSTS request with invalid user token', '/v1/auth/xsts.auth.xboxlive.com/xsts/authorize', {
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Properties: { SandboxId: 'RETAIL', UserTokens: ['_local-smoke-invalid_'] },
      RelyingParty: 'rp://api.minecraftservices.com/',
      TokenType: 'JWT',
    }),
  }, async response => {
    assert.equal(response.status, 400);
    assertLiveSanitizedHeaders(response);
    assert.equal(await response.text(), '');
  });

  await check('live Minecraft login with invalid identity token', '/v1/auth/api.minecraftservices.com/authentication/login_with_xbox', {
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ identityToken: '_local-smoke-invalid_' }),
  }, async response => {
    assert.equal(response.status, 401);
    assertLiveSanitizedHeaders(response);
    const body = await response.json();
    assert.equal(body.path, '/authentication/login_with_xbox');
    assert.equal(body.error, 'UNAUTHORIZED');
  });

  await check('live certificates without authorization', '/v1/auth/api.minecraftservices.com/player/certificates', {
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  }, async response => {
    assert.equal(response.status, 401);
    assertLiveSanitizedHeaders(response);
    assert.equal((await response.json()).path, '/player/certificates');
  });

  await check('live session join with invalid payload', '/v1/auth/sessionserver.mojang.com/session/minecraft/join', {
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accessToken: '_local-smoke-invalid_',
      selectedProfile: '00000000000000000000000000000000',
      serverId: '00000000000000000000000000000000',
    }),
  }, async response => {
    assert.equal(response.status, 403);
    assertLiveSanitizedHeaders(response);
    const body = await response.json();
    assert.equal(body.path, '/session/minecraft/join');
    assert.equal(body.error, 'ForbiddenOperationException');
  });
}

for (const line of checks) console.log(line);
