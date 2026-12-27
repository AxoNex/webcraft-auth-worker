import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALLOWED_ROUTES,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  FORWARDED_REQUEST_HEADERS,
  MAX_TIMEOUT_MS,
  matchRoute,
  parseAllowedOrigins,
  resolveMaxBodyBytes,
  resolveTimeoutMs,
} from '../src/policy.js';

test('the route table is exactly the eight required upstream endpoints', () => {
  assert.deepEqual(
    ALLOWED_ROUTES.map(({ host, path, method }) => `${method} ${host}${path}`),
    [
      'POST login.microsoftonline.com/consumers/oauth2/v2.0/devicecode',
      'POST login.microsoftonline.com/consumers/oauth2/v2.0/token',
      'POST user.auth.xboxlive.com/user/authenticate',
      'POST xsts.auth.xboxlive.com/xsts/authorize',
      'POST api.minecraftservices.com/authentication/login_with_xbox',
      'GET api.minecraftservices.com/minecraft/profile',
      'POST api.minecraftservices.com/player/certificates',
      'POST sessionserver.mojang.com/session/minecraft/join',
    ],
  );
  assert.ok(Object.isFrozen(ALLOWED_ROUTES));
  for (const route of ALLOWED_ROUTES) assert.ok(Object.isFrozen(route));
  assert.equal(new Set(ALLOWED_ROUTES.map((route) => route.host + route.path)).size, 8);
});

test('matchRoute accepts only exact allowlisted worker paths', () => {
  for (const route of ALLOWED_ROUTES) {
    const workerPath = `/v1/auth/${route.host}${route.path}`;
    const matched = matchRoute(workerPath);
    assert.deepEqual(matched, {
      host: route.host,
      path: route.path,
      method: route.method,
      upstreamUrl: `https://${route.host}${route.path}`,
    });
    assert.ok(matched.upstreamUrl.startsWith('https://'));
    assert.equal(matchRoute(`${workerPath}/`), null);
    assert.equal(matchRoute(`${workerPath}/extra`), null);
    assert.equal(matchRoute(workerPath.slice(0, -1)), null);
    assert.equal(matchRoute(`${workerPath}?x=1`), null);
  }
  assert.equal(matchRoute(ALLOWED_ROUTES[0].path), null);
  assert.equal(matchRoute('/v1/auth/'), null);
  assert.equal(matchRoute('/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode'.toUpperCase()), null);
  assert.equal(matchRoute('/v1/auth/evil.example/consumers/oauth2/v2.0/devicecode'), null);
  assert.equal(matchRoute('/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/token/../devicecode'), null);
  assert.equal(matchRoute('/v1/auth/user.auth.xboxlive.com@evil.example/user/authenticate'), null);
  assert.equal(matchRoute('/v1/auth/user.auth.xboxlive.com/user/authenticate%2f..%2f..%2fevil'), null);
  assert.equal(matchRoute('/v1/auth/user.auth.xboxlive.com/user/%252e%252e/authenticate'), null);
  assert.equal(matchRoute('/v1/auth/user.auth.xboxlive.com/user/authenticate/.'), null);
  assert.equal(matchRoute('/v1/auth/user.auth.xboxlive.com/user/./authenticate'), null);
});

test('forwarded request headers are the four-header allowlist', () => {
  assert.deepEqual([...FORWARDED_REQUEST_HEADERS], [
    'accept',
    'authorization',
    'content-type',
    'x-xbl-contract-version',
  ]);
  for (const forbidden of ['cookie', 'origin', 'referer', 'host', 'x-forwarded-for', 'sec-fetch-site']) {
    assert.equal(FORWARDED_REQUEST_HEADERS.includes(forbidden), false);
  }
});

test('parseAllowedOrigins accepts exact http(s) origins and explicit null', () => {
  const origins = parseAllowedOrigins(
    ' https://example.com , http://127.0.0.1:8080, null ,https://example.com , https://example.com:8443, http://[::1]:8787 ',
  );
  assert.ok(origins instanceof Set);
  assert.deepEqual([...origins].sort(), [
    'http://127.0.0.1:8080',
    'http://[::1]:8787',
    'https://example.com',
    'https://example.com:8443',
    'null',
  ]);
  assert.equal(parseAllowedOrigins('null').has('null'), true);
  assert.equal(parseAllowedOrigins('null').size, 1);
  assert.equal(parseAllowedOrigins('http://localhost:3000').has('http://localhost:3000'), true);
});

test('parseAllowedOrigins fails closed for missing, empty, wildcard, or malformed config', () => {
  const invalid = [
    undefined,
    null,
    '',
    '   ',
    ',',
    ' , , ',
    '*',
    ' * ',
    'https://*.example.com',
    'https://example.com/*',
    'https://example.com,*',
    'https://example.com, https://*.example.com',
    'https://example.com/',
    'https://example.com/path',
    'https://example.com?x=1',
    'https://example.com#x',
    'https://example.com:',
    'example.com',
    '//example.com',
    'ftp://example.com',
    'javascript:alert(1)',
    'https://exa mple.com',
    'https://user@example.com',
    'https://user:pass@example.com',
    'HTTPS://EXAMPLE.COM',
    'https://example.com:443',
    'http://127.0.0.1:08080',
    42,
    {},
    ['https://example.com'],
  ];
  for (const raw of invalid) {
    assert.equal(parseAllowedOrigins(raw), null, `expected null for ${JSON.stringify(raw)}`);
  }
});

test('resolveTimeoutMs defaults to 12000 and clamps to 30000', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 12000);
  assert.equal(MAX_TIMEOUT_MS, 30000);
  assert.equal(resolveTimeoutMs(undefined), 12000);
  assert.equal(resolveTimeoutMs(null), 12000);
  assert.equal(resolveTimeoutMs(''), 12000);
  assert.equal(resolveTimeoutMs('1500'), 1500);
  assert.equal(resolveTimeoutMs(' 1500 '), 1500);
  assert.equal(resolveTimeoutMs(1500), 1500);
  assert.equal(resolveTimeoutMs('1'), 1);
  assert.equal(resolveTimeoutMs('30000'), 30000);
  assert.equal(resolveTimeoutMs('30001'), 30000);
  assert.equal(resolveTimeoutMs('999999999'), 30000);
  for (const raw of ['0', '-1', '-5', 'abc', '12.5', '1e3', '0x10', '9007199254740993']) {
    assert.equal(resolveTimeoutMs(raw), 12000, `expected default for ${JSON.stringify(raw)}`);
  }
});

test('resolveMaxBodyBytes defaults to 16384, allows 0 to disable, and rejects junk', () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 16384);
  assert.equal(resolveMaxBodyBytes(undefined), 16384);
  assert.equal(resolveMaxBodyBytes(null), 16384);
  assert.equal(resolveMaxBodyBytes(''), 16384);
  assert.equal(resolveMaxBodyBytes('0'), 0);
  assert.equal(resolveMaxBodyBytes(' 0 '), 0);
  assert.equal(resolveMaxBodyBytes(0), 0);
  assert.equal(resolveMaxBodyBytes('512'), 512);
  assert.equal(resolveMaxBodyBytes('16384'), 16384);
  assert.equal(resolveMaxBodyBytes('9007199254740991'), 9007199254740991);
  for (const raw of ['-1', '-5', 'abc', '1.5', '1e3', '0x10', '0.0', '9007199254740993']) {
    assert.equal(resolveMaxBodyBytes(raw), 16384, `expected default for ${JSON.stringify(raw)}`);
  }
});
