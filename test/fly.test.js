import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { afterEach, describe, test } from 'node:test';
import worker from '../src/index.js';
import { createFlyServer, resolveHost, resolvePort } from '../src/fly.js';

const DEVICE_CODE_PATH = '/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode';
const ORIGIN = 'https://webcraft.example';
const BASE_ENV = Object.freeze({
  ALLOWED_ORIGINS: ORIGIN,
  UPSTREAM_TIMEOUT_MS: '500',
  MAX_BODY_BYTES: '64',
});

const originalFetch = globalThis.fetch;
const openServers = new Set();

afterEach(async () => {
  globalThis.fetch = originalFetch;
  for (const server of openServers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  openServers.clear();
});

async function startFly(env) {
  const server = createFlyServer({ env, fetchImpl: worker.fetch });
  openServers.add(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('Fly.io Node adapter', () => {
  test('answers CORS preflight without contacting an upstream', async () => {
    let upstreamCalls = 0;
    globalThis.fetch = async () => {
      upstreamCalls += 1;
      throw new Error('preflight must not reach an upstream');
    };
    const port = await startFly(BASE_ENV);
    const response = await request(port, {
      method: 'OPTIONS',
      path: DEVICE_CODE_PATH,
      headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type, authorization',
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
    assert.equal(response.headers['access-control-allow-methods'], 'POST');
    assert.match(response.headers['access-control-allow-headers'], /Authorization/);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(upstreamCalls, 0);
  });

  test('forwards an allowed POST through the shared fixed-route handler', async () => {
    let forwarded;
    globalThis.fetch = async (url, init) => {
      forwarded = { url, init };
      return new Response('{"error":"invalid_grant"}', {
        status: 400,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': 'upstream_session=must-not-pass',
          Location: 'https://unexpected.example/redirect',
          Server: 'upstream-server',
        },
      });
    };
    const port = await startFly(BASE_ENV);
    const response = await request(port, {
      method: 'POST',
      path: `${DEVICE_CODE_PATH}?client_id=abc&scope=display%20name`,
      headers: {
        Origin: ORIGIN,
        Authorization: 'Bearer test-value',
        'Content-Type': 'application/x-www-form-urlencoded',
        Connection: 'keep-alive',
      },
      body: 'hello',
    });

    assert.equal(forwarded.url,
      'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode?client_id=abc&scope=display%20name');
    assert.equal(forwarded.init.method, 'POST');
    assert.equal(forwarded.init.headers.get('authorization'), 'Bearer test-value');
    assert.equal(forwarded.init.headers.get('content-type'), 'application/x-www-form-urlencoded');
    assert.equal(forwarded.init.headers.get('origin'), null);
    assert.equal(Buffer.from(forwarded.init.body).toString('utf8'), 'hello');

    assert.equal(response.status, 400);
    assert.equal(response.body, '{"error":"invalid_grant"}');
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.headers.location, undefined);
    assert.equal(response.headers.server, undefined);
  });

  test('rejects a disallowed browser Origin before calling upstream', async () => {
    let upstreamCalls = 0;
    globalThis.fetch = async () => {
      upstreamCalls += 1;
      throw new Error('disallowed origin must not reach an upstream');
    };
    const port = await startFly(BASE_ENV);
    const response = await request(port, {
      method: 'POST',
      path: DEVICE_CODE_PATH,
      headers: { Origin: 'https://attacker.example', 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    const parsed = JSON.parse(response.body);

    assert.equal(response.status, 403);
    assert.equal(parsed.error.code, 'origin_not_allowed');
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.equal(upstreamCalls, 0);
  });

  test('enforces MAX_BODY_BYTES and does not buffer the whole request first', async () => {
    let upstreamCalls = 0;
    globalThis.fetch = async () => {
      upstreamCalls += 1;
      throw new Error('oversized body must not reach an upstream');
    };
    const port = await startFly({ ...BASE_ENV, MAX_BODY_BYTES: '8' });
    const response = await request(port, {
      method: 'POST',
      path: DEVICE_CODE_PATH,
      headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' },
      body: 'x'.repeat(1024),
    });

    assert.equal(response.status, 413);
    assert.equal(JSON.parse(response.body).error.code, 'payload_too_large');
    assert.equal(upstreamCalls, 0);
  });

  test('maps an aborted upstream request to the shared 504 timeout response', async () => {
    globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
      const abort = () => reject(new DOMException('Aborted', 'AbortError'));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener('abort', abort, { once: true });
    });
    const port = await startFly({ ...BASE_ENV, UPSTREAM_TIMEOUT_MS: '25' });
    const response = await request(port, {
      method: 'POST',
      path: DEVICE_CODE_PATH,
      headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' },
      body: 'x',
    });

    assert.equal(response.status, 504);
    assert.equal(JSON.parse(response.body).error.code, 'upstream_timeout');
    assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
  });

  test('fails closed without ALLOWED_ORIGINS and returns no body for HEAD', async () => {
    const port = await startFly({ ALLOWED_ORIGINS: '' });
    const getResponse = await request(port, { path: DEVICE_CODE_PATH });
    assert.equal(getResponse.status, 503);
    assert.equal(JSON.parse(getResponse.body).error.code, 'proxy_not_configured');

    const headResponse = await request(port, { method: 'HEAD', path: '/' });
    assert.equal(headResponse.status, 503);
    assert.equal(headResponse.body, '');
    assert.equal(headResponse.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(headResponse.headers['content-length'], undefined);
    assert.equal(headResponse.headers['cache-control'], 'no-store');
  });

  test('validates the listening configuration', () => {
    assert.equal(resolvePort(undefined), 8080);
    assert.equal(resolvePort('9090'), 9090);
    assert.throws(() => resolvePort('0'), /1 to 65535/);
    assert.throws(() => resolvePort('not-a-port'), /1 to 65535/);
    assert.throws(() => resolvePort('70000'), /1 to 65535/);
    assert.equal(resolveHost(undefined), '0.0.0.0');
    assert.equal(resolveHost('  '), '0.0.0.0');
    assert.equal(resolveHost('127.0.0.1'), '127.0.0.1');
  });
});
