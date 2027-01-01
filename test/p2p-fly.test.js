// End-to-end integration tests for the Node/Fly adapter: real HTTP over
// loopback plus real RFC 6455 WebSocket connections (Node's global WebSocket).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { createFlyServer } from '../src/fly.js';

const ORIGIN = 'https://app.example';

async function startServer(envOverrides = {}) {
  const env = {
    ALLOWED_ORIGINS: `${ORIGIN}, null`,
    P2P_INVITE_TTL_MS: '5000',
    P2P_SESSION_TTL_MS: '5000',
    P2P_RECONNECT_GRACE_MS: '500',
    P2P_TOMBSTONE_TTL_MS: '500',
    ...envOverrides,
  };
  const server = createFlyServer({ env });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function jsonRequest(base, method, path, { origin = ORIGIN, token, body, contentType = 'application/json' } = {}) {
  const headers = {};
  if (origin !== null) headers.Origin = origin;
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    if (contentType !== null) headers['Content-Type'] = contentType;
  }
  return fetch(base + path, { method, headers, body: payload });
}

async function createRoom(base, body = { version: 1 }) {
  const response = await jsonRequest(base, 'POST', '/v1/p2p/rooms', { body });
  assert.equal(response.status, 201);
  return response.json();
}

function wsUrl(base, roomId) {
  return `${base}/v1/p2p/rooms/${roomId}/ws`;
}

/** Minimal promise-based WebSocket client that records decoded JSON messages in arrival order. */
class Client {
  constructor(url) {
    this.messages = [];
    this.waiters = [];
    this.closeWaiters = [];
    this.pending = [];
    this.closed = null;
    this.ws = new WebSocket(url);
    this.ws.addEventListener('open', () => {
      for (const text of this.pending.splice(0)) this.ws.send(text);
    });
    this.ws.addEventListener('message', (event) => {
      assert.equal(typeof event.data, 'string');
      this.messages.push(JSON.parse(event.data));
      this._flush();
    });
    this.ws.addEventListener('close', (event) => {
      this.closed = { code: event.code, reason: event.reason };
      for (const waiter of this.closeWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.resolve(this.closed);
      }
    });
  }
  _flush() {
    for (let index = 0; index < this.waiters.length; index += 1) {
      const waiter = this.waiters[index];
      const found = this.messages.findIndex(waiter.predicate);
      if (found >= 0) {
        const [message] = this.messages.splice(found, 1);
        this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        index -= 1;
      }
    }
  }
  send(message) {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    // Frames sent before the handshake finishes are queued and flushed in order.
    if (this.ws.readyState === 1) this.ws.send(text);
    else this.pending.push(text);
  }
  waitFor(predicate, label = 'message', timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`Timed out waiting for ${label}; buffered=${JSON.stringify(this.messages)} closed=${JSON.stringify(this.closed)}`));
      }, timeoutMs);
      this.waiters.push(waiter);
      this._flush();
    });
  }
  waitClose(timeoutMs = 4000) {
    if (this.closed) return Promise.resolve(this.closed);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, timer: setTimeout(() => reject(new Error('Timed out waiting for close')), timeoutMs) };
      this.closeWaiters.push(waiter);
    });
  }
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

async function connectHost(base, room) {
  const client = new Client(wsUrl(base, room.roomId));
  client.send({ type: 'auth', memberToken: room.memberToken });
  const ready = await client.waitFor((m) => m.type === 'ready', 'host ready');
  return { client, ready };
}

async function joinRoom(base, roomId, inviteCode) {
  const response = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${roomId}/join`, { body: { inviteCode } });
  return { status: response.status, body: await response.json() };
}

async function connectGuest(base, roomId, memberToken, expectPeerJoined = true, hostClient = null) {
  const client = new Client(wsUrl(base, roomId));
  client.send({ type: 'auth', memberToken });
  const ready = await client.waitFor((m) => m.type === 'ready', 'guest ready');
  if (expectPeerJoined && hostClient) {
    await hostClient.waitFor((m) => m.type === 'peer-joined', 'peer-joined');
  }
  return { client, ready };
}

function withServer(envOverrides, run) {
  return async () => {
    const server = await startServer(envOverrides);
    const clients = [];
    const track = (client) => { clients.push(client); return client; };
    try {
      await run({ ...server, track });
    } finally {
      for (const client of clients) {
        if (!client.closed) {
          client.close();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      await server.close();
    }
  };
}

function rawUpgrade(port, path, origin) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const key = randomBytes(16).toString('base64');
      let request = `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`;
      if (origin !== undefined) request += `Origin: ${origin}\r\n`;
      request += '\r\n';
      socket.write(request);
    });
    let buffer = '';
    socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('rawUpgrade timeout')); });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd >= 0) {
        const head = buffer.slice(0, headerEnd);
        socket.destroy();
        resolve({ status: Number(head.split(' ')[1]), head });
      }
    });
    socket.on('error', reject);
  });
}

test('HTTP surface: CORS allowlist, preflight, validation, not-configured and method errors', async () => {
  const server = await startServer();
  try {
    // Preflight from allowed origin (no wildcard).
    const preflight = await fetch(`${server.base}/v1/p2p/rooms`, {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, authorization' },
    });
    assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
    assert.notEqual(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);

    // Explicit null origin is allowed only because it is configured.
    const nullOrigin = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { origin: 'null', body: {} });
    assert.equal(nullOrigin.status, 201);
    assert.equal(nullOrigin.headers.get('access-control-allow-origin'), 'null');

    // Disallowed origin is rejected without CORS headers.
    const badOrigin = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { origin: 'https://evil.example', body: {} });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers.get('access-control-allow-origin'), null);
    assert.equal((await badOrigin.json()).error.code, 'origin_not_allowed');

    // No Origin header (non-browser client) is allowed but gets no CORS permission.
    const noOrigin = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { origin: null, body: {} });
    assert.equal(noOrigin.status, 201);
    assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);

    // Create: optional version, validation errors, no-store.
    const created = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { body: { version: 1 } });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    assert.equal(created.headers.get('access-control-allow-origin'), ORIGIN);
    const body = await created.json();
    assert.equal(body.version, 1);
    assert.equal(body.role, 'host');
    assert.match(body.roomId, /^w[0-9A-Z]{5}$/);
    assert.match(body.inviteCode, /^[0-9A-Z]{10}$/);
    assert.equal(body.roomId, `w${body.inviteCode.slice(0, 5)}`);
    assert.ok(body.memberToken.length >= 42);
    assert.equal(body.expiresAt, body.inviteExpiresAt);
    assert.equal(typeof body.serverNow, 'number');
    assert.ok(body.inviteExpiresAt > body.serverNow);

    const emptyCreate = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { body: '' });
    assert.equal(emptyCreate.status, 201);
    const wrongVersion = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { body: { version: 2 } });
    assert.equal(wrongVersion.status, 400);
    assert.equal((await wrongVersion.json()).error.code, 'unsupported_version');
    const arrayBody = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { body: [] });
    assert.equal(arrayBody.status, 400);
    const invalidJson = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms', { body: '{bad' });
    assert.equal(invalidJson.status, 400);
    assert.equal((await invalidJson.json()).error.code, 'invalid_request');

    // Method and route errors.
    const wrongMethod = await jsonRequest(server.base, 'GET', '/v1/p2p/rooms');
    assert.equal(wrongMethod.status, 405);
    const wsNoUpgrade = await jsonRequest(server.base, 'GET', `/v1/p2p/rooms/${body.roomId}/ws`);
    assert.equal(wsNoUpgrade.status, 426);
    assert.equal((await wsNoUpgrade.json()).error.code, 'upgrade_required');
    const noSuchRoute = await jsonRequest(server.base, 'POST', `/v1/p2p/rooms/${body.roomId}/nope`, { body: {} });
    assert.equal(noSuchRoute.status, 404);

    // Join input validation and uniform invite failure.
    const badJoin = await jsonRequest(server.base, 'POST', `/v1/p2p/rooms/${body.roomId}/join`, { body: { inviteCode: 5 } });
    assert.equal(badJoin.status, 400);
    const wrongInvite = await jsonRequest(server.base, 'POST', `/v1/p2p/rooms/${body.roomId}/join`, { body: { inviteCode: 'wrong-code' } });
    assert.equal(wrongInvite.status, 403);
    const wrongBody = await wrongInvite.json();
    assert.equal(wrongBody.error.code, 'invite_invalid');
    assert.equal(wrongBody.error.message, 'Invite is not available.');
    const unknownRoom = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms/unknownroomunknownroom/join', { body: { inviteCode: 'x' } });
    // Unknown room and wrong invite share the same non-enumerating failure.
    assert.equal(unknownRoom.status, 403);
    assert.equal((await unknownRoom.json()).error.code, 'invite_invalid');
    const unknownCancel = await jsonRequest(server.base, 'POST', '/v1/p2p/rooms/unknownroomunknownroom/cancel', { token: 'x' });
    assert.equal(unknownCancel.status, 404);

    // Cancel auth failures.
    const noAuth = await jsonRequest(server.base, 'POST', `/v1/p2p/rooms/${body.roomId}/cancel`, {});
    assert.equal(noAuth.status, 401);
    const badAuth = await jsonRequest(server.base, 'POST', `/v1/p2p/rooms/${body.roomId}/cancel`, { token: 'nope' });
    assert.equal(badAuth.status, 401);
    assert.equal((await badAuth.json()).error.code, 'unauthorized');
  } finally {
    await server.close();
  }
});

test('worker returns 503 p2p_not_configured when the P2P_ROOMS binding is absent, auth routes keep working', async () => {
  const { default: worker } = await import('../src/index.js');
  const env = { ALLOWED_ORIGINS: ORIGIN };
  const response = await worker.fetch(new Request('https://worker.example/v1/p2p/rooms', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: '{}',
  }), env);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'p2p_not_configured');
  // Unknown auth route still 404.
  const authUnknown = await worker.fetch(new Request('https://worker.example/v1/auth/unknown', {
    method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: '{}',
  }), env);
  assert.equal(authUnknown.status, 404);
});

test('full two-client flow: create, join, auth, offer/answer/candidates FIFO, connected first-wins', withServer({}, async ({ base, wsBase, port, track }) => {
  const room = await createRoom(base);
  const host = track(new Client(wsUrl(wsBase, room.roomId)));
  host.send({ type: 'auth', memberToken: room.memberToken });
  const hostReady = await host.waitFor((m) => m.type === 'ready', 'host ready');
  assert.deepEqual(hostReady, { type: 'ready', role: 'host', state: 'waiting', round: 0, expiresAt: room.inviteExpiresAt });

  // Wrong invite -> uniform invite_invalid; host stays waiting.
  const wrong = await joinRoom(base, room.roomId, 'not-the-code');
  assert.equal(wrong.status, 403);
  assert.deepEqual(wrong.body, { error: { code: 'invite_invalid', message: 'Invite is not available.' } });
  assert.equal(host.messages.length, 0);

  const joined = await joinRoom(base, room.roomId, room.inviteCode);
  assert.equal(joined.status, 200);
  assert.equal(joined.body.version, 1);
  assert.equal(joined.body.roomId, room.roomId);
  assert.equal(joined.body.role, 'guest');
  assert.equal(typeof joined.body.memberToken, 'string');
  assert.notEqual(joined.body.memberToken, room.memberToken);
  assert.equal(typeof joined.body.expiresAt, 'number');
  assert.equal(typeof joined.body.serverNow, 'number');
  assert.ok(joined.body.expiresAt > joined.body.serverNow);

  // Invite is single-use.
  const reuse = await joinRoom(base, room.roomId, room.inviteCode);
  assert.equal(reuse.status, 403);
  assert.deepEqual(reuse.body, wrong.body);

  // Guest connects: ready, host gets peer-joined.
  const guest = track(new Client(wsUrl(wsBase, room.roomId)));
  guest.send({ type: 'auth', memberToken: joined.body.memberToken });
  const guestReady = await guest.waitFor((m) => m.type === 'ready', 'guest ready');
  assert.deepEqual(guestReady, { type: 'ready', role: 'guest', state: 'open', round: 0, expiresAt: joined.body.expiresAt });
  const peerJoined = await host.waitFor((m) => m.type === 'peer-joined', 'peer-joined');
  assert.deepEqual(peerJoined, { type: 'peer-joined' });

  // Ping/pong.
  host.send({ type: 'ping' });
  assert.deepEqual(await host.waitFor((m) => m.type === 'pong', 'pong'), { type: 'pong' });

  // Role enforcement over the wire: guest cannot offer.
  guest.send({ type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'local' } });
  const roleErr = await guest.waitFor((m) => m.type === 'error', 'role error');
  assert.equal(roleErr.code, 'invalid_signal');
  assert.equal(host.messages.length, 0);

  // Host offer round 1 with nat -> guest receives the full object unchanged.
  const offerNat = { v: 1, n: 'cone', a: '203.0.113.10', p: [], h: [40000] };
  host.send({ type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 host-offer', strategy: 'stun', nat: offerNat } });
  const offer = await guest.waitFor((m) => m.type === 'signal', 'offer signal');
  assert.deepEqual(offer, {
    type: 'signal', from: 'host', data: { type: 'offer', round: 1, sdp: 'v=0 host-offer', strategy: 'stun', nat: offerNat },
  });

  // Non-increasing offer rounds are rejected.
  host.send({ type: 'signal', data: { type: 'offer', round: 1, sdp: 'again', strategy: 'stun' } });
  assert.equal((await host.waitFor((m) => m.type === 'error', 'offer round error')).code, 'invalid_signal');
  assert.equal(guest.messages.length, 0);

  // Guest answer round 1 with strategy + nat -> host receives it.
  const answerNat = { v: 1, n: 'symmetric', a: '198.51.100.20', p: [41000, 41001], h: [41000] };
  guest.send({ type: 'signal', data: { type: 'answer', round: 1, sdp: 'v=0 guest-answer', strategy: 'stun', nat: answerNat } });
  const answer = await host.waitFor((m) => m.type === 'signal', 'answer signal');
  assert.deepEqual(answer, {
    type: 'signal', from: 'guest', data: { type: 'answer', round: 1, sdp: 'v=0 guest-answer', strategy: 'stun', nat: answerNat },
  });

  // Candidates are forwarded in FIFO order with all fields preserved.
  const candidates = [];
  for (let index = 0; index < 6; index += 1) {
    candidates.push(`candidate:${index} 1 udp 100 ${index} 10.0.0.${index} 5000 typ host`);
    guest.send({ type: 'signal', data: { type: 'candidate', round: 1, candidate: candidates[index], sdpMid: '0', sdpMLineIndex: 0 } });
  }
  for (let index = 0; index < 6; index += 1) {
    const forwarded = await host.waitFor((m) => m.type === 'signal' && m.data.type === 'candidate', `candidate ${index}`);
    assert.equal(forwarded.from, 'guest');
    assert.equal(forwarded.data.candidate, candidates[index]);
    assert.equal(forwarded.data.sdpMid, '0');
    assert.equal(forwarded.data.sdpMLineIndex, 0);
    assert.equal(forwarded.data.round, 1);
  }
  // End-of-candidates with null sdpMid/sdpMLineIndex is allowed.
  host.send({ type: 'signal', data: { type: 'candidate', round: 1, candidate: '', sdpMid: null, sdpMLineIndex: null } });
  const eoc = await guest.waitFor((m) => m.type === 'signal' && m.data.type === 'candidate', 'eoc');
  assert.deepEqual(eoc, { type: 'signal', from: 'host', data: { type: 'candidate', round: 1, candidate: '', sdpMid: null, sdpMLineIndex: null } });

  // attempt-failed round 1 relays to both roles.
  guest.send({ type: 'signal', data: { type: 'attempt-failed', round: 1, reason: 'round-failed' } });
  assert.deepEqual(await host.waitFor((m) => m.type === 'signal' && m.data.type === 'attempt-failed', 'attempt-failed'), {
    type: 'signal', from: 'guest', data: { type: 'attempt-failed', round: 1, reason: 'round-failed' },
  });

  // Round 2 supersedes round 1; stale round-1 answer is rejected.
  host.send({ type: 'signal', data: { type: 'offer', round: 2, sdp: 'v=0 host-offer-2', strategy: 'local' } });
  await guest.waitFor((m) => m.type === 'signal' && m.data.type === 'offer' && m.data.round === 2, 'offer 2');
  guest.send({ type: 'signal', data: { type: 'answer', round: 1, sdp: 'stale' } });
  assert.equal((await guest.waitFor((m) => m.type === 'error', 'stale answer error')).code, 'invalid_signal');
  assert.equal(host.messages.length, 0);

  // Guest marks connected for round 2: both receive room-closed and are closed cleanly.
  guest.send({ type: 'signal', data: { type: 'connected', round: 2, candidateType: 'srflx' } });
  const hostClosed = await host.waitFor((m) => m.type === 'room-closed', 'host room-closed');
  const guestClosed = await guest.waitFor((m) => m.type === 'room-closed', 'guest room-closed');
  assert.deepEqual(hostClosed, { type: 'room-closed', reason: 'completed', round: 2 });
  assert.deepEqual(guestClosed, { type: 'room-closed', reason: 'completed', round: 2 });
  assert.equal((await host.waitClose()).code, 1000);
  assert.equal((await guest.waitClose()).code, 1000);

  // Terminal is sticky: HTTP cancel reports completed, a second cancel does not re-notify.
  const cancel = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: joined.body.memberToken });
  assert.equal(cancel.status, 200);
  assert.deepEqual(await cancel.json(), { state: 'completed', round: 2 });

  // Reconnect to a terminal room still gets the terminal notification.
  const reconnect = track(new Client(wsUrl(wsBase, room.roomId)));
  reconnect.send({ type: 'auth', memberToken: room.memberToken });
  const reconnectReady = await reconnect.waitFor((m) => m.type === 'ready', 'reconnect ready');
  assert.equal(reconnectReady.state, 'closed');
  assert.deepEqual(await reconnect.waitFor((m) => m.type === 'room-closed', 'reconnect room-closed'), { type: 'room-closed', reason: 'completed', round: 2 });
  await reconnect.waitClose();

  // A late join after completion is uniformly rejected.
  const lateJoin = await joinRoom(base, room.roomId, room.inviteCode);
  assert.equal(lateJoin.status, 403);
  assert.deepEqual(lateJoin.body, wrong.body);
  assert.ok(port > 0);
}));

test('WebSocket auth failures: wrong token, non-auth first frame, disallowed origin', withServer({}, async ({ base, wsBase, port, track }) => {
  const room = await createRoom(base);

  const wrongToken = track(new Client(wsUrl(wsBase, room.roomId)));
  wrongToken.send({ type: 'auth', memberToken: 'wrong-token' });
  const err = await wrongToken.waitFor((m) => m.type === 'error', 'auth error');
  assert.equal(err.code, 'auth_failed');
  assert.equal(typeof err.message, 'string');
  assert.equal(JSON.stringify(err).includes('wrong-token'), false);
  const closed = await wrongToken.waitClose();
  assert.equal(closed.code, 1008);

  const notAuth = track(new Client(wsUrl(wsBase, room.roomId)));
  notAuth.send({ type: 'ping' });
  assert.equal((await notAuth.waitFor((m) => m.type === 'error', 'auth_required')).code, 'auth_required');
  assert.equal((await notAuth.waitClose()).code, 1008);

  // Origin is checked before the upgrade: disallowed origin gets HTTP 403, allowed gets 101.
  const evil = await rawUpgrade(port, `/v1/p2p/rooms/${room.roomId}/ws`, 'https://evil.example');
  assert.equal(evil.status, 403);
  const good = await rawUpgrade(port, `/v1/p2p/rooms/${room.roomId}/ws`, ORIGIN);
  assert.equal(good.status, 101);
  const nullOrigin = await rawUpgrade(port, `/v1/p2p/rooms/${room.roomId}/ws`, 'null');
  assert.equal(nullOrigin.status, 101);
  // Upgrade on a non-P2P route is not handled here.
  const wrongRoute = await rawUpgrade(port, '/v1/auth/start', ORIGIN);
  assert.equal(wrongRoute.status, 404);
  const badId = await rawUpgrade(port, '/v1/p2p/rooms/short/ws', ORIGIN);
  assert.equal(badId.status, 404);
}));

test('WebSocket cancel is relayed to both, reports by, and HTTP cancel is idempotent', withServer({}, async ({ base, wsBase, track }) => {
  const room = await createRoom(base);
  const host = track(new Client(wsUrl(wsBase, room.roomId)));
  host.send({ type: 'auth', memberToken: room.memberToken });
  await host.waitFor((m) => m.type === 'ready', 'host ready');
  const joined = await joinRoom(base, room.roomId, room.inviteCode);
  const guest = track(new Client(wsUrl(wsBase, room.roomId)));
  guest.send({ type: 'auth', memberToken: joined.body.memberToken });
  await guest.waitFor((m) => m.type === 'ready', 'guest ready');
  await host.waitFor((m) => m.type === 'peer-joined', 'peer-joined');

  guest.send({ type: 'cancel' });
  assert.deepEqual(await host.waitFor((m) => m.type === 'room-closed', 'host closed'), { type: 'room-closed', reason: 'cancelled', by: 'guest' });
  assert.deepEqual(await guest.waitFor((m) => m.type === 'room-closed', 'guest closed'), { type: 'room-closed', reason: 'cancelled', by: 'guest' });
  await host.waitClose();
  await guest.waitClose();

  const byHostToken = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: room.memberToken });
  assert.equal(byHostToken.status, 200);
  assert.deepEqual(await byHostToken.json(), { state: 'cancelled', by: 'guest' });
  const byGuestToken = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: joined.body.memberToken });
  assert.deepEqual(await byGuestToken.json(), { state: 'cancelled', by: 'guest' });
}));

test('reconnect within grace yields peer-online; grace expiry yields peer-left, never cancelled', withServer({ P2P_RECONNECT_GRACE_MS: '700' }, async ({ base, wsBase, track }) => {
  const room = await createRoom(base);
  const host = track(new Client(wsUrl(wsBase, room.roomId)));
  host.send({ type: 'auth', memberToken: room.memberToken });
  await host.waitFor((m) => m.type === 'ready', 'host ready');
  const joined = await joinRoom(base, room.roomId, room.inviteCode);
  const guest1 = track(new Client(wsUrl(wsBase, room.roomId)));
  guest1.send({ type: 'auth', memberToken: joined.body.memberToken });
  await guest1.waitFor((m) => m.type === 'ready', 'guest ready');
  await host.waitFor((m) => m.type === 'peer-joined', 'peer-joined');

  // First unexpected drop: peer-offline, not a cancel.
  guest1.close();
  assert.deepEqual(await host.waitFor((m) => m.type === 'peer-offline', 'peer-offline'), { type: 'peer-offline' });
  const stillOpen = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: 'bogus' });
  assert.equal(stillOpen.status, 401);

  // Reconnect with the same member token within grace: ready + peer-online.
  const guest2 = track(new Client(wsUrl(wsBase, room.roomId)));
  guest2.send({ type: 'auth', memberToken: joined.body.memberToken });
  const ready2 = await guest2.waitFor((m) => m.type === 'ready', 'guest ready 2');
  assert.equal(ready2.role, 'guest');
  assert.equal(ready2.state, 'open');
  assert.deepEqual(await host.waitFor((m) => m.type === 'peer-online', 'peer-online'), { type: 'peer-online' });

  // Second drop is not reconnect(ed): after grace the room ends with peer-left.
  guest2.close();
  assert.deepEqual(await host.waitFor((m) => m.type === 'peer-offline', 'peer-offline 2'), { type: 'peer-offline' });
  const peerLeft = await host.waitFor((m) => m.type === 'room-closed', 'peer-left', 4000);
  assert.deepEqual(peerLeft, { type: 'room-closed', reason: 'peer-left' });
  assert.equal((await host.waitClose()).code, 1000);

  const cancel = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: room.memberToken });
  assert.equal(cancel.status, 200);
  assert.deepEqual(await cancel.json(), { state: 'peer-left' });
}));

test('host reconnect keeps the room alive and guest gets peer-online; host drop expiry yields peer-left', withServer({ P2P_RECONNECT_GRACE_MS: '700' }, async ({ base, wsBase, track }) => {
  const room = await createRoom(base);
  const host1 = track(new Client(wsUrl(wsBase, room.roomId)));
  host1.send({ type: 'auth', memberToken: room.memberToken });
  await host1.waitFor((m) => m.type === 'ready', 'host ready');
  const joined = await joinRoom(base, room.roomId, room.inviteCode);
  const guest = track(new Client(wsUrl(wsBase, room.roomId)));
  guest.send({ type: 'auth', memberToken: joined.body.memberToken });
  await guest.waitFor((m) => m.type === 'ready', 'guest ready');
  await host1.waitFor((m) => m.type === 'peer-joined', 'peer-joined');

  host1.close();
  assert.deepEqual(await guest.waitFor((m) => m.type === 'peer-offline', 'peer-offline'), { type: 'peer-offline' });
  const host2 = track(new Client(wsUrl(wsBase, room.roomId)));
  host2.send({ type: 'auth', memberToken: room.memberToken });
  await host2.waitFor((m) => m.type === 'ready', 'host ready 2');
  assert.deepEqual(await guest.waitFor((m) => m.type === 'peer-online', 'peer-online'), { type: 'peer-online' });

  host2.close();
  await guest.waitFor((m) => m.type === 'peer-offline', 'peer-offline 2');
  assert.deepEqual(await guest.waitFor((m) => m.type === 'room-closed', 'peer-left', 4000), { type: 'room-closed', reason: 'peer-left' });
  await guest.waitClose();
  host1.ws.terminate?.();
  host2.ws.terminate?.();
}));

test('invite expiry without a guest notifies the waiting host with expired and rejects later joins', withServer({ P2P_INVITE_TTL_MS: '200' }, async ({ base, wsBase, track }) => {
  const room = await createRoom(base);
  const host = track(new Client(wsUrl(wsBase, room.roomId)));
  host.send({ type: 'auth', memberToken: room.memberToken });
  const ready = await host.waitFor((m) => m.type === 'ready', 'host ready');
  assert.equal(ready.state, 'waiting');

  const closedMsg = await host.waitFor((m) => m.type === 'room-closed', 'expired', 4000);
  assert.deepEqual(closedMsg, { type: 'room-closed', reason: 'expired' });
  assert.equal((await host.waitClose()).code, 1000);

  const join = await joinRoom(base, room.roomId, room.inviteCode);
  assert.equal(join.status, 403);
  assert.equal(join.body.error.code, 'invite_invalid');
  const cancel = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: room.memberToken });
  assert.deepEqual(await cancel.json(), { state: 'expired' });
}));

test('session expiry notifies both clients with timed-out and rejects late cancel/connected', withServer({ P2P_INVITE_TTL_MS: '5000', P2P_SESSION_TTL_MS: '450' }, async ({ base, wsBase, track }) => {
  const room = await createRoom(base);
  const host = track(new Client(wsUrl(wsBase, room.roomId)));
  host.send({ type: 'auth', memberToken: room.memberToken });
  await host.waitFor((m) => m.type === 'ready', 'host ready');
  const joined = await joinRoom(base, room.roomId, room.inviteCode);
  const guest = track(new Client(wsUrl(wsBase, room.roomId)));
  guest.send({ type: 'auth', memberToken: joined.body.memberToken });
  await guest.waitFor((m) => m.type === 'ready', 'guest ready');
  await host.waitFor((m) => m.type === 'peer-joined', 'peer-joined');
  assert.equal(joined.body.expiresAt - joined.body.serverNow, 450);

  host.send({ type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'local' } });
  await guest.waitFor((m) => m.type === 'signal' && m.data.type === 'offer', 'offer');

  assert.deepEqual(await host.waitFor((m) => m.type === 'room-closed', 'host timed-out', 4000), { type: 'room-closed', reason: 'timed-out' });
  assert.deepEqual(await guest.waitFor((m) => m.type === 'room-closed', 'guest timed-out', 4000), { type: 'room-closed', reason: 'timed-out' });
  await host.waitClose();
  await guest.waitClose();

  const cancel = await jsonRequest(base, 'POST', `/v1/p2p/rooms/${room.roomId}/cancel`, { token: joined.body.memberToken });
  assert.deepEqual(await cancel.json(), { state: 'timed-out' });

  const late = track(new Client(wsUrl(wsBase, room.roomId)));
  late.send({ type: 'auth', memberToken: room.memberToken });
  const lateReady = await late.waitFor((m) => m.type === 'ready', 'late ready');
  assert.equal(lateReady.state, 'closed');
  assert.deepEqual(await late.waitFor((m) => m.type === 'room-closed', 'late room-closed'), { type: 'room-closed', reason: 'timed-out' });
}));
