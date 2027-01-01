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

// --- P2P signaling smoke (Durable Object + SQLite storage + hibernatable WS) ---
// Runs without outbound traffic: rooms live entirely in the local workerd object.
// Tokens and invite codes stay in this process and are never printed.
function p2pJsonBody(body, headers = {}) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (error) {
      reject(error);
      return;
    }
    const inbox = [];
    const waiters = [];
    const closeWaiters = [];
    let closed = null;
    const settle = () => {
      for (let i = 0; i < waiters.length; i += 1) {
        const waiter = waiters[i];
        const index = inbox.findIndex(waiter.match);
        if (index !== -1) {
          const [message] = inbox.splice(index, 1);
          waiters.splice(i, 1);
          i -= 1;
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    };
    socket.addEventListener('message', (event) => {
      try {
        inbox.push(JSON.parse(String(event.data)));
      } catch {
        inbox.push({ type: 'invalid_json_from_server' });
      }
      settle();
    });
    socket.addEventListener('close', (event) => {
      closed = { code: event.code, reason: event.reason };
      for (const waiter of closeWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(closed);
      }
    });
    socket.addEventListener('error', () => {});
    socket.addEventListener('open', () => {
      resolve({
        socket,
        send(message) {
          socket.send(JSON.stringify(message));
        },
        waitFor(match, label, timeoutMs = 5000) {
          return new Promise((resolveWait, rejectWait) => {
            const waiter = {
              match,
              resolve: resolveWait,
              timer: setTimeout(() => {
                const index = waiters.indexOf(waiter);
                if (index !== -1) waiters.splice(index, 1);
                rejectWait(new Error(`timed out waiting for ${label} in P2P WS smoke`));
              }, timeoutMs),
            };
            waiters.push(waiter);
            settle();
          });
        },
        waitClose(timeoutMs = 5000) {
          if (closed !== null) return Promise.resolve(closed);
          return new Promise((resolveClose, rejectClose) => {
            const waiter = {
              resolve: resolveClose,
              timer: setTimeout(() => {
                const index = closeWaiters.indexOf(waiter);
                if (index !== -1) closeWaiters.splice(index, 1);
                rejectClose(new Error('timed out waiting for P2P WS close in smoke'));
              }, timeoutMs),
            };
            closeWaiters.push(waiter);
          });
        },
      });
    });
  });
}

const p2pRoomsUrl = base + '/v1/p2p/rooms';
const p2pWsBase = p2pRoomsUrl.replace(/^http/, 'ws');
const opened = [];

{
  const preflight = await checkP2P('allowed P2P preflight', p2pRoomsUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: allowed,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), allowed);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /content-type/i);
  assert.equal(await preflight.text(), '');

  const denied = await checkP2P('P2P disallowed origin', p2pRoomsUrl, {
    method: 'POST',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  assert.equal((await denied.json()).error.code, 'origin_not_allowed');

  const createdRes = await checkP2P('P2P create room', p2pRoomsUrl, {
    method: 'POST',
    headers: { Origin: allowed, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1 }),
  });
  assert.equal(createdRes.status, 201);
  assert.equal(createdRes.headers.get('access-control-allow-origin'), allowed);
  assert.equal(createdRes.headers.get('cache-control'), 'no-store');
  const created = await createdRes.json();
  assert.equal(created.version, 1);
  assert.equal(created.role, 'host');
  assert.match(created.roomId, /^w[0-9A-Z]{5}$/);
  assert.match(created.inviteCode, /^[0-9A-Z]{10}$/);
  assert.equal(created.roomId, `w${created.inviteCode.slice(0, 5)}`);
  assert.match(created.memberToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.expiresAt, created.inviteExpiresAt);
  assert.ok(created.inviteExpiresAt > created.serverNow);

  const roomUrl = `${p2pRoomsUrl}/${created.roomId}`;
  const wrongInvite = await checkP2P('P2P join with wrong invite', `${roomUrl}/join`, p2pJsonBody({ inviteCode: 'X'.repeat(10) }, { Origin: allowed }));
  assert.equal(wrongInvite.status, 403);
  assert.equal(wrongInvite.headers.get('access-control-allow-origin'), allowed);
  assert.deepEqual(await wrongInvite.json(), { error: { code: 'invite_invalid', message: 'Invite is not available.' } });

  const host = await openSocket(`${p2pWsBase}/${created.roomId}/ws`);
  opened.push(host);
  host.send({ type: 'auth', memberToken: created.memberToken });
  const hostReady = await host.waitFor((m) => m.type === 'ready', 'host ready');
  assert.equal(hostReady.role, 'host');
  assert.equal(hostReady.state, 'waiting');
  assert.equal(hostReady.round, 0);

  const joinedRes = await checkP2P('P2P join with invite', `${roomUrl}/join`, p2pJsonBody({ inviteCode: created.inviteCode }, { Origin: allowed }));
  assert.equal(joinedRes.status, 200);
  const joined = await joinedRes.json();
  assert.equal(joined.version, 1);
  assert.equal(joined.roomId, created.roomId);
  assert.equal(joined.role, 'guest');
  assert.match(joined.memberToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(joined.expiresAt - joined.serverNow, 90000);

  const reuseInvite = await checkP2P('P2P reused invite', `${roomUrl}/join`, p2pJsonBody({ inviteCode: created.inviteCode }, { Origin: allowed }));
  assert.equal(reuseInvite.status, 403);
  assert.equal((await reuseInvite.json()).error.code, 'invite_invalid');

  const guest = await openSocket(`${p2pWsBase}/${created.roomId}/ws`);
  opened.push(guest);
  guest.send({ type: 'auth', memberToken: joined.memberToken });
  const guestReady = await guest.waitFor((m) => m.type === 'ready', 'guest ready');
  assert.equal(guestReady.role, 'guest');
  assert.equal(guestReady.state, 'open');
  assert.equal(guestReady.round, 0);
  assert.deepEqual(await host.waitFor((m) => m.type === 'peer-joined', 'host peer-joined'), { type: 'peer-joined' });

  host.send({ type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 smoke offer', strategy: 'flat' } });
  const offer = await guest.waitFor((m) => m.type === 'signal', 'guest offer');
  assert.deepEqual(offer, { type: 'signal', from: 'host', data: { type: 'offer', round: 1, sdp: 'v=0 smoke offer', strategy: 'flat' } });

  guest.send({ type: 'signal', data: { type: 'answer', round: 1, sdp: 'v=0 smoke answer', strategy: 'flat' } });
  const answer = await host.waitFor((m) => m.type === 'signal', 'host answer');
  assert.deepEqual(answer, { type: 'signal', from: 'guest', data: { type: 'answer', round: 1, sdp: 'v=0 smoke answer', strategy: 'flat' } });

  guest.send({ type: 'signal', data: { type: 'candidate', round: 1, candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
  const candidate = await host.waitFor((m) => m.type === 'signal', 'host candidate');
  assert.equal(candidate.from, 'guest');
  assert.deepEqual(candidate.data, { type: 'candidate', round: 1, candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host', sdpMid: '0', sdpMLineIndex: 0 });

  guest.send({ type: 'signal', data: { type: 'connected', round: 1, candidateType: 'host' } });
  assert.deepEqual(await host.waitFor((m) => m.type === 'room-closed', 'host room-closed'), { type: 'room-closed', reason: 'completed', round: 1 });
  assert.deepEqual(await guest.waitFor((m) => m.type === 'room-closed', 'guest room-closed'), { type: 'room-closed', reason: 'completed', round: 1 });
  await host.waitClose();
  await guest.waitClose();

  const afterTerminal = await checkP2P('P2P cancel after completed', `${roomUrl}/cancel`, {
    method: 'POST',
    headers: { Origin: allowed, Authorization: `Bearer ${created.memberToken}` },
  });
  assert.equal(afterTerminal.status, 200);
  assert.deepEqual(await afterTerminal.json(), { state: 'completed', round: 1 });

  // Auth failure over WS, then HTTP cancel as the fallback for the second room.
  const secondRes = await checkP2P('P2P create second room', p2pRoomsUrl, {
    method: 'POST',
    headers: { Origin: allowed, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(secondRes.status, 201);
  const second = await secondRes.json();
  const bad = await openSocket(`${p2pWsBase}/${second.roomId}/ws`);
  opened.push(bad);
  bad.send({ type: 'auth', memberToken: 'not-a-real-token' });
  const authError = await bad.waitFor((m) => m.type === 'error', 'auth error');
  assert.equal(authError.code, 'auth_failed');
  assert.equal((await bad.waitClose()).code, 1008);
  const cancelled = await checkP2P('P2P HTTP cancel fallback', `${p2pRoomsUrl}/${second.roomId}/cancel`, {
    method: 'POST',
    headers: { Origin: allowed, Authorization: `Bearer ${second.memberToken}` },
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { state: 'cancelled', by: 'host' });
  const cancelledAgain = await checkP2P('P2P HTTP cancel idempotent', `${p2pRoomsUrl}/${second.roomId}/cancel`, {
    method: 'POST',
    headers: { Origin: allowed, Authorization: `Bearer ${second.memberToken}` },
  });
  assert.deepEqual(await cancelledAgain.json(), { state: 'cancelled', by: 'host' });
}

async function checkP2P(name, url, init) {
  const path = url.startsWith(base) ? url.slice(base.length) : url;
  let response;
  try {
    response = await fetch(base + path, init);
  } catch (error) {
    throw new Error(`Cannot reach local workerd at ${base}: ${error.message}`, { cause: error });
  }
  checks.push(`${name} -> ${response.status}`);
  return response;
}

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
