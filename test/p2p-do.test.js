// Fake-Durable-Object tests for the Cloudflare adapter (src/room-do.js) and the
// Worker entry's P2P routing (src/index.js). No workerd dependency: a minimal
// in-memory ctx/storage/alarm/WebSocketPair doubles stand in for the platform.
// Node integration over real HTTP+WebSocket lives in test/p2p-fly.test.js.

import baseTest from 'node:test';
import assert from 'node:assert/strict';

import { P2PRoom } from '../src/room-do.js';
import { P2P_LIMITS, randomToken, sha256Hex } from '../src/room.js';
import worker from '../src/index.js';

const ORIGIN = 'https://app.example';

let lastPairs = [];

class FakeResponse {
  constructor(body = null, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.headers = new Headers(init.headers);
    this.webSocket = init.webSocket ?? null;
  }
  async json() {
    return JSON.parse(this.body);
  }
  async text() {
    return this.body;
  }
}

class FakeSocket {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.closeCalls = [];
    this.attachment = undefined;
  }
  send(text) {
    if (this.readyState !== 1) throw new Error('socket is closed');
    this.sent.push(text);
  }
  close(code, reason) {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
    if (typeof this.onClosed === 'function') this.onClosed();
  }
  serializeAttachment(value) {
    this.attachment = value;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  frames() {
    return this.sent.map((text) => JSON.parse(text));
  }
  errors() {
    return this.frames().filter((m) => m.type === 'error').map((m) => m.code);
  }
  signals() {
    return this.frames().filter((m) => m.type === 'signal');
  }
}

class FakeWebSocketPair {
  constructor() {
    this[0] = {};
    this[1] = new FakeSocket();
    lastPairs.push(this);
  }
}

class FakeStorage {
  constructor() {
    this.map = new Map();
    this.alarm = null;
  }
  async get(key) {
    return this.map.has(key) ? structuredClone(this.map.get(key)) : undefined;
  }
  async put(key, value) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key) {
    return this.map.delete(key);
  }
  async setAlarm(at) {
    this.alarm = at;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

class FakeCtx {
  constructor() {
    this.storage = new FakeStorage();
    this.sockets = new Set();
  }
  acceptWebSocket(ws) {
    this.sockets.add(ws);
    ws.onClosed = () => this.sockets.delete(ws);
  }
  getWebSockets() {
    return [...this.sockets];
  }
}

// The worker/DO entry points construct `Response` and `WebSocketPair` as
// globals. Install the fakes only for the duration of each test so other test
// files sharing this process (`node --test --test-isolation=none`) never see
// the stubs.
function withFakeGlobals(fn) {
  return async (t) => {
    const savedResponse = globalThis.Response;
    const savedWebSocketPair = globalThis.WebSocketPair;
    globalThis.Response = FakeResponse;
    globalThis.WebSocketPair = FakeWebSocketPair;
    try {
      return await fn(t);
    } finally {
      globalThis.Response = savedResponse;
      if (savedWebSocketPair === undefined) delete globalThis.WebSocketPair;
      else globalThis.WebSocketPair = savedWebSocketPair;
    }
  };
}

const test = (name, fn) => baseTest(name, withFakeGlobals(fn));

const INVITE_CODE = randomToken(20);
const HOST_TOKEN = randomToken(32);
const GUEST_TOKEN = randomToken(32);
const ROOM_ID = randomToken(16);
const BAD_TOKEN = randomToken(32);

function makeEnv(overrides = {}) {
  return {
    ALLOWED_ORIGINS: ORIGIN,
    P2P_INVITE_TTL_MS: '1000',
    P2P_SESSION_TTL_MS: '2000',
    P2P_RECONNECT_GRACE_MS: '150',
    P2P_TOMBSTONE_TTL_MS: '400',
    ...overrides,
  };
}

function makeRoom(env = makeEnv()) {
  const ctx = new FakeCtx();
  return { room: new P2PRoom(ctx, env), ctx, env };
}

function post(path, body, headers = {}) {
  return new Request(`https://room.internal${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function wsRequest(roomId, origin = ORIGIN) {
  const headers = { Upgrade: 'websocket' };
  if (origin !== undefined) headers.Origin = origin;
  return new Request(`https://room.internal/v1/p2p/rooms/${roomId}/ws`, { method: 'GET', headers });
}

async function seedRoom(room, { join = true, now } = {}) {
  const inviteHash = await sha256Hex(INVITE_CODE);
  const hostHash = await sha256Hex(HOST_TOKEN);
  const created = await room.fetch(post('/internal/create', { roomId: ROOM_ID, inviteHash, hostTokenHash: hostHash }));
  assert.equal(created.status, 200);
  if (join) {
    // The DO receives the raw guest token from the Worker and hashes it itself.
    const joined = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken: GUEST_TOKEN }));
    assert.equal(joined.status, 200);
  }
  if (now !== undefined) assert.ok(now >= 0);
}

async function connectSocket(room, ctx, roomId = ROOM_ID) {
  lastPairs = [];
  const response = await room.fetch(wsRequest(roomId));
  assert.equal(response.status, 101);
  assert.equal(response.webSocket, lastPairs[0][0]);
  const ws = lastPairs[0][1];
  assert.ok(ctx.sockets.has(ws));
  return ws;
}

async function send(room, ws, message) {
  await room.webSocketMessage(ws, JSON.stringify(message));
}

async function withClock(start, fn) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  try {
    await fn({
      advance(ms) {
        now += ms;
      },
      set(value) {
        now = value;
      },
      now: () => now,
    });
  } finally {
    Date.now = realNow;
  }
}

test('fake DO: create/join HTTP stores only hashes, invite is single-use, uniform errors, cancel idempotent', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom();

    const createRes = await room.fetch(post('/internal/create', {
      roomId: ROOM_ID,
      inviteHash: await sha256Hex(INVITE_CODE),
      hostTokenHash: await sha256Hex(HOST_TOKEN),
    }));
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.deepEqual(created, { inviteExpiresAt: clock.now() + 1000, expiresAt: clock.now() + 1000, serverNow: clock.now() });
    assert.equal(ctx.storage.alarm, clock.now() + 1000);

    let record = ctx.storage.map.get('room');
    assert.equal(record.state, 'waiting');
    assert.equal(record.inviteHash, await sha256Hex(INVITE_CODE));
    assert.equal(record.tokens.host, await sha256Hex(HOST_TOKEN));
    assert.equal(record.tokens.guest, null);
    const persistedAtRest = JSON.stringify(record);
    assert.ok(!persistedAtRest.includes(INVITE_CODE));
    assert.ok(!persistedAtRest.includes(HOST_TOKEN));

    // Wrong invite, unknown room, and malformed bodies get uniform errors.
    const wrong = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: 'wrong-invite', guestToken: GUEST_TOKEN }));
    assert.equal(wrong.status, 403);
    assert.deepEqual(await wrong.json(), { error: { code: 'invite_invalid', message: 'Invite is not available.' } });
    assert.equal(ctx.storage.map.get('room').failedJoins, 1);

    const unknownRoom = await room.fetch(post(`/v1/p2p/rooms/${randomToken(16)}/join`, { inviteCode: INVITE_CODE, guestToken: GUEST_TOKEN }));
    assert.equal(unknownRoom.status, 403);
    assert.deepEqual(await unknownRoom.json(), { error: { code: 'invite_invalid', message: 'Invite is not available.' } });

    const tooLong = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: 'x'.repeat(P2P_LIMITS.maxInviteCodeBytes + 1), guestToken: GUEST_TOKEN }));
    assert.equal(tooLong.status, 403);
    assert.equal((await tooLong.json()).error.code, 'invite_invalid');
    assert.equal(ctx.storage.map.get('room').failedJoins, 1);

    const missingInvite = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { guestToken: GUEST_TOKEN }));
    assert.equal(missingInvite.status, 400);
    assert.equal((await missingInvite.json()).error.code, 'invalid_request');

    // Successful join: guest token is the one generated by the Worker; the
    // session expiry is extended to joinTime + session TTL and the host stays waiting.
    const guestToken = randomToken(32);
    const guestHash = await sha256Hex(guestToken);
    clock.advance(250);
    const joinRes = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken }));
    assert.equal(joinRes.status, 200);
    assert.deepEqual(await joinRes.json(), {
      version: 1,
      roomId: ROOM_ID,
      memberToken: guestToken,
      role: 'guest',
      expiresAt: clock.now() + 2000,
      serverNow: clock.now(),
    });
    record = ctx.storage.map.get('room');
    assert.equal(record.state, 'open');
    assert.equal(record.tokens.host, await sha256Hex(HOST_TOKEN));
    assert.equal(record.tokens.guest, guestHash);
    assert.equal(record.expiresAt, clock.now() + 2000);
    assert.equal(ctx.storage.alarm, record.expiresAt);
    const afterJoinAtRest = JSON.stringify(record);
    assert.ok(!afterJoinAtRest.includes(INVITE_CODE));
    assert.ok(!afterJoinAtRest.includes(guestToken));

    // Invite is single-use: same code with a fresh guest token is rejected uniformly.
    const reuse = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken: randomToken(32) }));
    assert.equal(reuse.status, 403);
    assert.deepEqual(await reuse.json(), { error: { code: 'invite_invalid', message: 'Invite is not available.' } });
    assert.equal(ctx.storage.map.get('room').tokens.guest, guestHash);

    // Cancel: missing/bad token -> 401; wrong role token can't be used; valid
    // token cancels once, later cancels report the existing terminal state.
    assert.equal((await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, {}))).status, 401);
    assert.equal((await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: 'Bearer nope' }))).status, 401);
    assert.equal((await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: 'Basic abc' }))).status, 401);
    const cancelled = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }));
    assert.equal(cancelled.status, 200);
    assert.deepEqual(await cancelled.json(), { state: 'cancelled', by: 'host' });
    record = ctx.storage.map.get('room');
    assert.equal(record.state, 'closed');
    assert.equal(record.terminal.reason, 'cancelled');
    assert.equal(record.terminal.by, 'host');
    assert.equal(record.round, 0);
    assert.equal(record.offer, null);
    assert.equal(record.answer, null);
    assert.equal(record.inviteHash, null);
    assert.equal(ctx.storage.alarm, clock.now() + 400);
    assert.ok(!JSON.stringify(record).includes(HOST_TOKEN));
    assert.ok(!JSON.stringify(record).includes(guestToken));

    const againGuest = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${guestToken}` }));
    assert.equal(againGuest.status, 200);
    assert.deepEqual(await againGuest.json(), { state: 'cancelled', by: 'host' });
    const againHost = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }));
    assert.deepEqual(await againHost.json(), { state: 'cancelled', by: 'host' });

    // Invite no longer works once terminal.
    const joinAfterCancel = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken: randomToken(32) }));
    assert.equal(joinAfterCancel.status, 403);
    assert.equal((await joinAfterCancel.json()).error.code, 'invite_invalid');

    // Tombstone purge at purgeAt: record and alarm are deleted.
    clock.advance(399);
    await room.alarm();
    assert.ok(ctx.storage.map.has('room'));
    assert.equal(ctx.storage.alarm, clock.now() + 1);
    clock.advance(1);
    await room.alarm();
    assert.equal(ctx.storage.map.has('room'), false);
    assert.equal(ctx.storage.alarm, null);
    assert.equal((await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }))).status, 404);
  });
});

test('fake DO: join throttling after repeated failures and invite expiry while waiting', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom();
    await seedRoom(room, { join: false });
    const attempts = [];
    for (let i = 0; i < P2P_LIMITS.maxFailedJoins; i += 1) {
      const r = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: `bad-${i}`, guestToken: randomToken(32) }));
      attempts.push(r.status);
      assert.deepEqual(await r.json(), { error: { code: 'invite_invalid', message: 'Invite is not available.' } });
    }
    assert.deepEqual(attempts, Array(P2P_LIMITS.maxFailedJoins).fill(403));
    const blocked = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken: randomToken(32) }));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('retry-after'), '60');
    assert.deepEqual(await blocked.json(), { error: { code: 'too_many_attempts', message: 'Too many join attempts.' } });
    assert.equal(ctx.storage.map.get('room').state, 'waiting');
    assert.equal(ctx.storage.map.get('room').tokens.guest, null);

    // After the block window the invite has expired (invite TTL 1000ms < 60s block).
    clock.advance(1000);
    const lateJoin = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken: randomToken(32) }));
    assert.equal(lateJoin.status, 403);
    const record = ctx.storage.map.get('room');
    assert.equal(record.state, 'closed');
    assert.equal(record.terminal.reason, 'expired');
    assert.equal(ctx.storage.alarm, record.purgeAt);
  });
});

test('fake DO: WebSocket auth, presence, signal relay with nat metadata, role/round/size enforcement, completed first wins', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom();
    await seedRoom(room, { join: true });
    const sessionExpiresAt = clock.now() + 2000;

    // Fully unaudited sockets: non-auth first frame -> auth_required + close; bad token -> auth_failed + close.
    const anon = await connectSocket(room, ctx);
    await send(room, anon, { type: 'ping' });
    assert.deepEqual(anon.errors(), ['auth_required']);
    assert.equal(anon.closeCalls.at(-1).code, 1008);
    assert.equal(anon.attachment.role, null);

    const bad = await connectSocket(room, ctx);
    await send(room, bad, { type: 'auth', memberToken: BAD_TOKEN });
    assert.deepEqual(bad.errors(), ['auth_failed']);
    assert.equal(bad.closeCalls.at(-1).code, 1008);

    // Host authenticates first: ready only (guest not connected yet).
    const host = await connectSocket(room, ctx);
    await send(room, host, { type: 'auth', memberToken: HOST_TOKEN });
    assert.deepEqual(host.frames(), [{ type: 'ready', role: 'host', state: 'open', round: 0, expiresAt: sessionExpiresAt }]);
    assert.equal(host.attachment.role, 'host');
    assert.equal(host.attachment.authDeadline, 0);
    assert.ok(!JSON.stringify(host.attachment).includes(HOST_TOKEN));

    // Host cannot offer before the guest is connected.
    await send(room, host, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 offer', strategy: 'flat' } });
    assert.deepEqual(host.errors(), ['peer_offline']);
    assert.equal(ctx.storage.map.get('room').round, 0);

    // Guest authenticates: guest ready; host gets peer-joined once.
    const guest = await connectSocket(room, ctx);
    await send(room, guest, { type: 'auth', memberToken: GUEST_TOKEN });
    assert.deepEqual(guest.frames(), [{ type: 'ready', role: 'guest', state: 'open', round: 0, expiresAt: sessionExpiresAt }]);
    assert.deepEqual(host.frames().at(-1), { type: 'peer-joined' });
    assert.equal(host.frames().filter((m) => m.type === 'peer-joined').length, 1);
    assert.equal(guest.attachment.role, 'guest');
    assert.equal(ctx.storage.map.get('room').paired, true);

    // Re-auth or top-level connected outside the signal envelope is rejected.
    await send(room, guest, { type: 'auth', memberToken: GUEST_TOKEN });
    assert.deepEqual(guest.errors().at(-1), 'invalid_message');
    const hostFramesBefore = host.sent.length;
    await send(room, guest, { type: 'connected', round: 1 });
    assert.deepEqual(guest.errors().at(-1), 'invalid_message');
    assert.equal(host.sent.length, hostFramesBefore);
    assert.equal(ctx.storage.map.get('room').state, 'open');

    // ping/pong.
    await send(room, host, { type: 'ping' });
    assert.deepEqual(host.frames().at(-1), { type: 'pong' });

    // Role, round and field validation for offer/answer.
    await send(room, guest, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'x', strategy: 'flat' } });
    assert.deepEqual(guest.errors().at(-1), 'invalid_signal');
    await send(room, host, { type: 'signal', data: { type: 'answer', round: 1, sdp: 'x' } });
    assert.deepEqual(host.errors().at(-1), 'invalid_signal');
    const badOffers = [
      { type: 'offer', sdp: 'x', strategy: 'flat' },
      { type: 'offer', round: 0, sdp: 'x', strategy: 'flat' },
      { type: 'offer', round: 2, sdp: 'x', strategy: 'flat' },
      { type: 'offer', round: 1, sdp: '', strategy: 'flat' },
      { type: 'offer', round: 1, sdp: 'x', strategy: '' },
      { type: 'offer', round: 1, sdp: 'x', strategy: 'f'.repeat(P2P_LIMITS.maxStrategyBytes + 1) },
      { type: 'offer', round: 1, sdp: 's'.repeat(P2P_LIMITS.maxSdpBytes + 1), strategy: 'flat' },
      { type: 'offer', round: 1, sdp: 'x', strategy: 'flat', nat: 'nope' },
      { type: 'offer', round: 1, sdp: 'x', strategy: 'flat', nat: { v: 1, pad: 'p'.repeat(P2P_LIMITS.maxNatBytes) } },
    ];
    for (const offer of badOffers) {
      await send(room, host, { type: 'signal', data: offer });
      assert.deepEqual(host.errors().at(-1), 'invalid_signal', `expected invalid_signal for ${JSON.stringify(offer).slice(0, 80)}`);
    }
    assert.equal(guest.signals().length, 0);
    assert.equal(ctx.storage.map.get('room').round, 0);

    const nat = { v: 1, n: 'cone', a: '192.168.1.5:5000', p: [1234], h: [11, 22] };
    await send(room, host, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 offer-1', strategy: 'flat', nat } });
    assert.deepEqual(guest.signals().at(-1), {
      type: 'signal',
      from: 'host',
      data: { type: 'offer', round: 1, sdp: 'v=0 offer-1', strategy: 'flat', nat },
    });
    let record = ctx.storage.map.get('room');
    assert.equal(record.round, 1);
    assert.deepEqual(record.offer, { round: 1, sdp: 'v=0 offer-1', strategy: 'flat', nat });

    await send(room, host, { type: 'signal', data: { type: 'answer', round: 1, sdp: 'x' } });
    assert.deepEqual(host.errors().at(-1), 'invalid_signal');
    await send(room, guest, { type: 'signal', data: { type: 'answer', round: 2, sdp: 'x' } });
    assert.deepEqual(guest.errors().at(-1), 'invalid_signal');
    await send(room, guest, { type: 'signal', data: { type: 'answer', round: 1 } });
    assert.deepEqual(guest.errors().at(-1), 'invalid_signal');
  });
});

test('fake DO: candidates FIFO, attempt-failed, connected completes once and clears signaling', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom();
    await seedRoom(room, { join: true });
    const host = await connectSocket(room, ctx);
    await send(room, host, { type: 'auth', memberToken: HOST_TOKEN });
    const guest = await connectSocket(room, ctx);
    await send(room, guest, { type: 'auth', memberToken: GUEST_TOKEN });

    const answerNat = { v: 1, n: 'symmetric', a: '10.0.0.9:6000', p: [], h: [] };
    await send(room, host, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 offer-1', strategy: 'flat' } });
    await send(room, guest, { type: 'signal', data: { type: 'answer', round: 1, sdp: 'v=0 answer-1', strategy: 'flat', nat: answerNat } });
    assert.deepEqual(host.signals().at(-1), {
      type: 'signal',
      from: 'guest',
      data: { type: 'answer', round: 1, sdp: 'v=0 answer-1', strategy: 'flat', nat: answerNat },
    });
    let record = ctx.storage.map.get('room');
    assert.deepEqual(record.answer, { round: 1, sdp: 'v=0 answer-1', strategy: 'flat', nat: answerNat });

    // A second answer for the same round is rejected; a new offer round clears it.
    await send(room, guest, { type: 'signal', data: { type: 'answer', round: 1, sdp: 'v=0 answer-again' } });
    assert.deepEqual(guest.errors().at(-1), 'invalid_signal');
    await send(room, host, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 offer-again', strategy: 'flat' } });
    assert.deepEqual(host.errors().at(-1), 'invalid_signal');
    await send(room, host, { type: 'signal', data: { type: 'offer', round: 3, sdp: 'v=0 offer-3', strategy: 'symmetric' } });
    record = ctx.storage.map.get('room');
    assert.equal(record.round, 3);
    assert.equal(record.answer, null);
    assert.equal(record.offer.round, 3);
    await send(room, guest, { type: 'signal', data: { type: 'answer', round: 1, sdp: 'v=0 stale-answer' } });
    assert.deepEqual(guest.errors().at(-1), 'invalid_signal');
    await send(room, guest, { type: 'signal', data: { type: 'answer', round: 3, sdp: 'v=0 answer-3' } });
    assert.equal(host.signals().at(-1).data.type, 'answer');
    assert.equal(host.signals().at(-1).data.round, 3);

    // Candidates from both sides are relayed FIFO in the wrapper and not persisted.
    const c1 = { type: 'candidate', round: 3, candidate: 'candidate:1 1 udp 1 192.168.1.5 5001 typ host', sdpMid: null, sdpMLineIndex: 0, usernameFragment: 'ufrag1' };
    const c2 = { type: 'candidate', round: 3, candidate: 'candidate:2 1 udp 1 203.0.113.7 6001 typ srflx', sdpMid: '0', sdpMLineIndex: null };
    await send(room, host, { type: 'signal', data: c1 });
    await send(room, host, { type: 'signal', data: c2 });
    await send(room, guest, { type: 'signal', data: { type: 'candidate', round: 3, candidate: 'candidate:g 1 tcp 1 10.0.0.2 7001 typ host', sdpMid: '0', sdpMLineIndex: 1, usernameFragment: null } });
    const guestCandidates = guest.signals().filter((m) => m.data.type === 'candidate').map((m) => m.data);
    assert.deepEqual(guestCandidates, [
      { type: 'candidate', round: 3, candidate: c1.candidate, sdpMid: null, sdpMLineIndex: 0, usernameFragment: 'ufrag1' },
      { type: 'candidate', round: 3, candidate: c2.candidate, sdpMid: '0', sdpMLineIndex: null },
    ]);
    const hostCandidates = host.signals().filter((m) => m.data.type === 'candidate').map((m) => m.data);
    assert.deepEqual(hostCandidates, [
      // usernameFragment is optional and omitted when the sender passed null.
      { type: 'candidate', round: 3, candidate: 'candidate:g 1 tcp 1 10.0.0.2 7001 typ host', sdpMid: '0', sdpMLineIndex: 1 },
    ]);
    record = ctx.storage.map.get('room');
    assert.ok(!JSON.stringify(record).includes('candidate:1'));
    assert.ok(!JSON.stringify(record).includes('candidate:g'));

    // Candidate validation: wrong round, wrong type fields, oversize and invalid mid/index.
    const badCandidates = [
      { type: 'candidate', round: 1, candidate: 'c', sdpMid: null, sdpMLineIndex: 0 },
      { type: 'candidate', round: 3, sdpMid: null, sdpMLineIndex: 0 },
      { type: 'candidate', round: 3, candidate: 'c'.repeat(P2P_LIMITS.maxCandidateBytes + 1), sdpMid: null, sdpMLineIndex: 0 },
      { type: 'candidate', round: 3, candidate: 'c', sdpMid: '0' },
      { type: 'candidate', round: 3, candidate: 'c', sdpMid: null, sdpMLineIndex: -1 },
      { type: 'candidate', round: 3, candidate: 'c', sdpMid: '', sdpMLineIndex: 0 },
    ];
    for (const candidate of badCandidates) {
      await send(room, host, { type: 'signal', data: candidate });
      assert.deepEqual(host.errors().at(-1), 'invalid_signal', `expected invalid_signal for ${JSON.stringify(candidate).slice(0, 80)}`);
    }
    assert.equal(guest.signals().filter((m) => m.data.type === 'candidate').length, 2);
    // End-of-candidates (empty candidate string with null mid/index) is forwarded.
    await send(room, guest, { type: 'signal', data: { type: 'candidate', round: 3, candidate: '', sdpMid: null, sdpMLineIndex: null } });
    assert.deepEqual(host.signals().at(-1), {
      type: 'signal', from: 'guest', data: { type: 'candidate', round: 3, candidate: '', sdpMid: null, sdpMLineIndex: null },
    });

    // attempt-failed current round is relayed; stale round rejected.
    await send(room, guest, { type: 'signal', data: { type: 'attempt-failed', round: 1, reason: 'timeout' } });
    assert.deepEqual(guest.errors().at(-1), 'invalid_signal');
    await send(room, guest, { type: 'signal', data: { type: 'attempt-failed', round: 3, reason: 'timeout' } });
    assert.deepEqual(host.signals().at(-1), { type: 'signal', from: 'guest', data: { type: 'attempt-failed', round: 3, reason: 'timeout' } });
    assert.equal(ctx.storage.map.get('room').state, 'open');

    // First connected completes the room: both get room-closed(completed, round 3), sockets close 1000.
    await send(room, host, { type: 'signal', data: { type: 'connected', round: 2 } });
    assert.deepEqual(host.errors().at(-1), 'invalid_signal');
    await send(room, guest, { type: 'signal', data: { type: 'connected', round: 3, candidateType: 'srflx' } });
    assert.deepEqual(host.frames().at(-1), { type: 'room-closed', reason: 'completed', round: 3 });
    assert.deepEqual(guest.frames().at(-1), { type: 'room-closed', reason: 'completed', round: 3 });
    assert.equal(host.closeCalls.at(-1).code, 1000);
    assert.equal(guest.closeCalls.at(-1).code, 1000);
    record = ctx.storage.map.get('room');
    assert.equal(record.state, 'closed');
    assert.deepEqual(record.terminal, { reason: 'completed', at: clock.now(), round: 3 });
    assert.equal(record.offer, null);
    assert.equal(record.answer, null);
    assert.equal(record.round, 0);
    assert.equal(record.inviteHash, null);
    assert.equal(record.purgeAt, clock.now() + 400);
    assert.equal(ctx.storage.alarm, record.purgeAt);

    // Late signals (including a second connected and cancel) cannot override completed.
    const hostLen = host.sent.length;
    const guestLen = guest.sent.length;
    await send(room, host, { type: 'signal', data: { type: 'connected', round: 3 } });
    await send(room, guest, { type: 'cancel' });
    assert.equal(host.sent.length, hostLen);
    assert.equal(guest.sent.length, guestLen);
    assert.equal(ctx.storage.map.get('room').terminal.reason, 'completed');

    // HTTP cancel is idempotent and reports the completed terminal state.
    const cancel = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }));
    assert.equal(cancel.status, 200);
    assert.deepEqual(await cancel.json(), { state: 'completed', round: 3 });
  });
});

test('fake DO: unexpected drop -> peer-offline, reconnect within grace -> peer-online, grace expiry -> peer-left (never cancelled)', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom();
    await seedRoom(room, { join: true });
    const host = await connectSocket(room, ctx);
    await send(room, host, { type: 'auth', memberToken: HOST_TOKEN });
    const guest = await connectSocket(room, ctx);
    await send(room, guest, { type: 'auth', memberToken: GUEST_TOKEN });
    assert.equal(host.frames().at(-1).type, 'peer-joined');

    // First unexpected drop: no cancel, state stays open, grace window starts.
    clock.advance(10);
    const dropAt = clock.now();
    host.readyState = 3;
    await room.webSocketClose(host, 1006, '', false);
    assert.deepEqual(guest.frames().at(-1), { type: 'peer-offline' });
    let record = ctx.storage.map.get('room');
    assert.equal(record.state, 'open');
    assert.equal(record.terminal, null);
    assert.deepEqual(record.offline.host, { since: dropAt, graceUntil: dropAt + 150 });
    assert.equal(ctx.storage.alarm, dropAt + 150);
    const offlineCount = guest.frames().filter((m) => m.type === 'peer-offline').length;

    // Duplicate close event for the same offline member must not extend grace or re-notify.
    clock.advance(50);
    await room.webSocketClose(host, 1006, '', false);
    assert.equal(guest.frames().filter((m) => m.type === 'peer-offline').length, offlineCount);
    assert.equal(ctx.storage.map.get('room').offline.host.graceUntil, dropAt + 150);

    // Reconnect with the same member token inside grace: ready + peer-online, no peer-left.
    const host2 = await connectSocket(room, ctx);
    await send(room, host2, { type: 'auth', memberToken: HOST_TOKEN });
    assert.deepEqual(host2.frames(), [{ type: 'ready', role: 'host', state: 'open', round: 0, expiresAt: record.expiresAt }]);
    assert.deepEqual(guest.frames().at(-1), { type: 'peer-online' });
    record = ctx.storage.map.get('room');
    assert.equal(record.offline.host, null);
    assert.equal(record.state, 'open');
    assert.equal(record.paired, true);
    assert.equal(host2.frames().filter((m) => m.type === 'peer-joined').length, 0);
    assert.equal(ctx.storage.alarm, record.expiresAt);

    // Second drop is left to expire the grace window; alarm produces peer-left.
    clock.advance(10);
    host2.readyState = 3;
    await room.webSocketClose(host2, 1006, '', false);
    assert.deepEqual(guest.frames().at(-1), { type: 'peer-offline' });
    const secondGraceUntil = ctx.storage.map.get('room').offline.host.graceUntil;
    assert.equal(secondGraceUntil, clock.now() + 150);
    clock.advance(149);
    await room.alarm();
    assert.equal(ctx.storage.map.get('room').terminal, null);
    clock.advance(1);
    await room.alarm();
    assert.deepEqual(guest.frames().at(-1), { type: 'room-closed', reason: 'peer-left' });
    assert.equal(guest.closeCalls.at(-1).code, 1000);
    record = ctx.storage.map.get('room');
    assert.equal(record.state, 'closed');
    assert.equal(record.terminal.reason, 'peer-left');
    assert.equal(record.terminal.by, undefined);
    assert.equal(record.purgeAt, clock.now() + 400);
    assert.equal(ctx.storage.alarm, record.purgeAt);

    // HTTP cancel only reports the existing terminal state.
    const cancel = await room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${GUEST_TOKEN}` }));
    assert.equal(cancel.status, 200);
    assert.deepEqual(await cancel.json(), { state: 'peer-left' });

    clock.advance(400);
    await room.alarm();
    assert.equal(ctx.storage.map.has('room'), false);
    assert.equal(ctx.storage.alarm, null);
  });
});

test('fake DO: zero grace config turns an unexpected drop into peer-left immediately', async () => {
  await withClock(1_700_000_000_000, async () => {
    const { room, ctx } = makeRoom(makeEnv({ P2P_RECONNECT_GRACE_MS: '0' }));
    await seedRoom(room, { join: true });
    const host = await connectSocket(room, ctx);
    await send(room, host, { type: 'auth', memberToken: HOST_TOKEN });
    const guest = await connectSocket(room, ctx);
    await send(room, guest, { type: 'auth', memberToken: GUEST_TOKEN });
    guest.readyState = 3;
    await room.webSocketClose(guest, 1006, '', false);
    assert.deepEqual(host.frames().at(-1), { type: 'room-closed', reason: 'peer-left' });
    const record = ctx.storage.map.get('room');
    assert.equal(record.state, 'closed');
    assert.equal(record.terminal.reason, 'peer-left');
  });
});

test('fake DO: WS cancel by guest, session timeout, connected-vs-timeout race, invite expiry and closed-room reattach', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    // --- WS cancel by guest: both get room-closed(cancelled, by guest); HTTP cancel reports it.
    const a = makeRoom();
    await seedRoom(a.room, { join: true });
    const hostA = await connectSocket(a.room, a.ctx);
    await send(a.room, hostA, { type: 'auth', memberToken: HOST_TOKEN });
    const guestA = await connectSocket(a.room, a.ctx);
    await send(a.room, guestA, { type: 'auth', memberToken: GUEST_TOKEN });
    await send(a.room, guestA, { type: 'cancel' });
    assert.deepEqual(hostA.frames().at(-1), { type: 'room-closed', reason: 'cancelled', by: 'guest' });
    assert.deepEqual(guestA.frames().at(-1), { type: 'room-closed', reason: 'cancelled', by: 'guest' });
    assert.ok(a.ctx.storage.map.get('room').terminal.by === 'guest');
    const cancelA = await a.room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }));
    assert.deepEqual(await cancelA.json(), { state: 'cancelled', by: 'guest' });

    // --- Session timeout wins when the clock passes expiresAt before any client completes.
    const b = makeRoom();
    await seedRoom(b.room, { join: true });
    const hostB = await connectSocket(b.room, b.ctx);
    await send(b.room, hostB, { type: 'auth', memberToken: HOST_TOKEN });
    const guestB = await connectSocket(b.room, b.ctx);
    await send(b.room, guestB, { type: 'auth', memberToken: GUEST_TOKEN });
    await send(b.room, hostB, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 o', strategy: 'flat' } });
    clock.advance(2000);
    await b.room.alarm();
    assert.deepEqual(hostB.frames().at(-1), { type: 'room-closed', reason: 'timed-out' });
    assert.deepEqual(guestB.frames().at(-1), { type: 'room-closed', reason: 'timed-out' });
    assert.equal(hostB.closeCalls.at(-1).code, 1000);
    const recordB = b.ctx.storage.map.get('room');
    assert.equal(recordB.state, 'closed');
    assert.equal(recordB.terminal.reason, 'timed-out');
    assert.equal(recordB.offer, null);
    assert.equal(recordB.round, 0);
    assert.equal(recordB.terminal.by, undefined);
    // Late connected / cancel cannot override timed-out.
    const hostBLen = hostB.sent.length;
    await send(b.room, hostB, { type: 'signal', data: { type: 'connected', round: 1 } });
    await send(b.room, guestB, { type: 'cancel' });
    assert.equal(hostB.sent.length, hostBLen);
    assert.equal(b.ctx.storage.map.get('room').terminal.reason, 'timed-out');
    const cancelB = await b.room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${GUEST_TOKEN}` }));
    assert.deepEqual(await cancelB.json(), { state: 'timed-out' });
    // A brand-new socket reattaching to the terminal room gets ready + room-closed.
    const late = await connectSocket(b.room, b.ctx);
    await send(b.room, late, { type: 'auth', memberToken: HOST_TOKEN });
    const lateFrames = late.frames();
    assert.equal(lateFrames[0].type, 'ready');
    assert.equal(lateFrames[0].role, 'host');
    assert.equal(lateFrames[0].state, 'closed');
    assert.deepEqual(lateFrames[1], { type: 'room-closed', reason: 'timed-out' });
    assert.equal(late.closeCalls.at(-1).code, 1000);

    // --- connected one millisecond before expiry wins; alarm at expiresAt leaves completed intact.
    const c = makeRoom();
    await seedRoom(c.room, { join: true });
    const hostC = await connectSocket(c.room, c.ctx);
    await send(c.room, hostC, { type: 'auth', memberToken: HOST_TOKEN });
    const guestC = await connectSocket(c.room, c.ctx);
    await send(c.room, guestC, { type: 'auth', memberToken: GUEST_TOKEN });
    await send(c.room, hostC, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 o', strategy: 'flat' } });
    clock.advance(1999);
    await send(c.room, hostC, { type: 'signal', data: { type: 'connected', round: 1 } });
    assert.deepEqual(hostC.frames().at(-1), { type: 'room-closed', reason: 'completed', round: 1 });
    assert.deepEqual(guestC.frames().at(-1), { type: 'room-closed', reason: 'completed', round: 1 });
    clock.advance(1);
    await c.room.alarm();
    assert.equal(c.ctx.storage.map.get('room').terminal.reason, 'completed');
    const cancelC = await c.room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }));
    assert.deepEqual(await cancelC.json(), { state: 'completed', round: 1 });

    // --- Invite expiry with no guest: waiting host gets room-closed(expired), late join rejected.
    const d = makeRoom();
    await seedRoom(d.room, { join: false });
    const hostD = await connectSocket(d.room, d.ctx);
    await send(d.room, hostD, { type: 'auth', memberToken: HOST_TOKEN });
    assert.deepEqual(hostD.frames(), [{ type: 'ready', role: 'host', state: 'waiting', round: 0, expiresAt: clock.now() + 1000 }]);
    clock.set(clock.now() + 1000);
    await d.room.alarm();
    assert.deepEqual(hostD.frames().at(-1), { type: 'room-closed', reason: 'expired' });
    assert.equal(hostD.closeCalls.at(-1).code, 1000);
    const recordD = d.ctx.storage.map.get('room');
    assert.equal(recordD.state, 'closed');
    assert.equal(recordD.terminal.reason, 'expired');
    const lateJoin = await d.room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/join`, { inviteCode: INVITE_CODE, guestToken: randomToken(32) }));
    assert.equal(lateJoin.status, 403);
    assert.equal((await lateJoin.json()).error.code, 'invite_invalid');
    const cancelD = await d.room.fetch(post(`/v1/p2p/rooms/${ROOM_ID}/cancel`, {}, { Authorization: `Bearer ${HOST_TOKEN}` }));
    assert.deepEqual(await cancelD.json(), { state: 'expired' });
  });
});

test('fake DO: pending WebSocket auth timeout is enforced by the alarm', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom(makeEnv({ P2P_INVITE_TTL_MS: '60000', P2P_SESSION_TTL_MS: '60000' }));
    await seedRoom(room, { join: false });
    const pending = await connectSocket(room, ctx);
    assert.equal(ctx.storage.alarm, clock.now() + 5000);
    clock.advance(4999);
    await room.alarm();
    assert.equal(pending.sent.length, 0);
    assert.equal(pending.readyState, 1);
    clock.advance(1);
    await room.alarm();
    assert.deepEqual(pending.frames(), [{ type: 'error', code: 'auth_timeout', message: 'Authentication timed out.' }]);
    assert.equal(pending.closeCalls.at(-1).code, 1008);
    assert.equal(ctx.storage.map.get('room').state, 'waiting');
    assert.equal(ctx.storage.alarm, clock.now() + 55000);
  });
});

test('fake DO: oversized WS frame and message flood are rejected', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room, ctx } = makeRoom();
    await seedRoom(room, { join: true });
    const big = await connectSocket(room, ctx);
    await room.webSocketMessage(big, 'x'.repeat(P2P_LIMITS.maxWsMessageBytes + 1));
    assert.deepEqual(big.errors(), ['message_too_large']);
    assert.equal(big.closeCalls.at(-1).code, 1009);

    const flood = await connectSocket(room, ctx);
    await send(room, flood, { type: 'auth', memberToken: HOST_TOKEN });
    // The auth frame already consumed one slot of the current window.
    for (let i = 0; i < P2P_LIMITS.maxMessagesPerWindow - 1; i += 1) await send(room, flood, { type: 'ping' });
    assert.equal(flood.closeCalls.length, 0);
    assert.equal(flood.frames().filter((m) => m.type === 'pong').length, P2P_LIMITS.maxMessagesPerWindow - 1);
    await send(room, flood, { type: 'ping' });
    assert.deepEqual(flood.errors().at(-1), 'rate_limited');
    assert.equal(flood.closeCalls.at(-1).code, 1008);
    // After the window resets the room is still usable.
    clock.advance(P2P_LIMITS.messageWindowMs);
    assert.equal(ctx.storage.map.get('room').state, 'open');
  });
});

test('fake DO: a fresh object instance (hibernation/restart) reloads durable room state and reattaches sockets', async () => {
  await withClock(1_700_000_000_000, async (clock) => {
    const { room: first, ctx, env } = makeRoom();
    await seedRoom(first, { join: true });
    const host = await connectSocket(first, ctx);
    await send(first, host, { type: 'auth', memberToken: HOST_TOKEN });

    const second = new P2PRoom(ctx, env);
    const guest = await connectSocket(second, ctx);
    await send(second, guest, { type: 'auth', memberToken: GUEST_TOKEN });
    assert.deepEqual(host.frames().at(-1), { type: 'peer-joined' });
    await send(second, host, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'v=0 offer', strategy: 'flat' } });
    assert.deepEqual(guest.signals().at(-1), {
      type: 'signal',
      from: 'host',
      data: { type: 'offer', round: 1, sdp: 'v=0 offer', strategy: 'flat' },
    });
    assert.equal(ctx.storage.map.get('room').round, 1);
    clock.advance(100);
  });
});

test('fake DO + Worker: create/join return raw tokens only in responses; DO stores hashes; routes, CORS and WS upgrade wiring', async () => {
  const binding = {
    rooms: new Map(),
    idFromName(name) {
      return name;
    },
    get(id) {
      if (!this.rooms.has(id)) {
        const ctx = new FakeCtx();
        this.rooms.set(id, { room: new P2PRoom(ctx, env), ctx });
      }
      const entry = this.rooms.get(id);
      return {
        async fetch(input, init) {
          const request = input instanceof Request ? input : new Request(input, init);
          return entry.room.fetch(request);
        },
      };
    },
  };
  const env = {
    ALLOWED_ORIGINS: `${ORIGIN}, null`,
    P2P_ROOMS: binding,
    P2P_INVITE_TTL_MS: '1000',
    P2P_SESSION_TTL_MS: '2000',
    P2P_RECONNECT_GRACE_MS: '150',
    P2P_TOMBSTONE_TTL_MS: '400',
  };

  // Preflight for P2P create uses the existing allowlist and never wildcard.
  const preflight = await worker.fetch(new Request('https://worker.example/v1/p2p/rooms', {
    method: 'OPTIONS',
    headers: {
      Origin: ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
  assert.ok(!preflight.headers.get('access-control-allow-headers').includes('*'));

  // Existing auth route preflight still behaves as before.
  const authPreflight = await worker.fetch(new Request('https://worker.example/v1/auth/login.microsoftonline.com/consumers/oauth2/v2.0/devicecode', {
    method: 'OPTIONS',
    headers: {
      Origin: ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type, x-xbl-contract-version',
    },
  }), env);
  assert.equal(authPreflight.status, 204);
  assert.equal(authPreflight.headers.get('access-control-allow-origin'), ORIGIN);

  // Create: optional body; invalid version rejected; raw tokens only in the response.
  const badVersion = await worker.fetch(new Request('https://worker.example/v1/p2p/rooms', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 2 }),
  }), env);
  assert.equal(badVersion.status, 400);
  assert.equal((await badVersion.json()).error.code, 'unsupported_version');

  const before = Date.now();
  const createRes = await worker.fetch(new Request('https://worker.example/v1/p2p/rooms', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1 }),
  }), env);
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get('access-control-allow-origin'), ORIGIN);
  const created = await createRes.json();
  assert.equal(created.version, 1);
  assert.equal(created.role, 'host');
  assert.match(created.roomId, /^w[0-9A-Z]{5}$/);
  assert.match(created.inviteCode, /^[0-9A-Z]{10}$/);
  assert.equal(created.roomId, `w${created.inviteCode.slice(0, 5)}`);
  assert.match(created.memberToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.expiresAt, created.inviteExpiresAt);
  assert.ok(created.inviteExpiresAt - created.serverNow === 1000);
  assert.ok(created.serverNow >= before && created.serverNow <= Date.now());
  // A rejected create may still have addressed (but not initialized) an object.
  assert.ok(binding.rooms.has(created.roomId));
  const entry = binding.rooms.get(created.roomId);
  const room = entry.room;
  let record = entry.ctx.storage.map.get('room');
  assert.equal(record.state, 'waiting');
  assert.equal(record.inviteHash, await sha256Hex(created.inviteCode));
  assert.equal(record.tokens.host, await sha256Hex(created.memberToken));
  assert.equal(record.tokens.guest, null);
  const atRest = JSON.stringify(record);
  assert.ok(!atRest.includes(created.inviteCode));
  assert.ok(!atRest.includes(created.memberToken));
  assert.equal(entry.ctx.storage.alarm, created.inviteExpiresAt);

  // Join: wrong invite is uniform; correct invite returns a server-generated guest token;
  // the client cannot choose its own token (a token-like field is ignored).
  const wrongJoin = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${created.roomId}/join`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: 'wrong-invite-code' }),
  }), env);
  assert.equal(wrongJoin.status, 403);
  assert.equal((await wrongJoin.json()).error.code, 'invite_invalid');

  const joinRes = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${created.roomId}/join`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: created.inviteCode, memberToken: 'chosen-by-client', guestToken: 'chosen-by-client' }),
  }), env);
  assert.equal(joinRes.status, 200);
  const joined = await joinRes.json();
  assert.equal(joined.version, 1);
  assert.equal(joined.roomId, created.roomId);
  assert.equal(joined.role, 'guest');
  assert.match(joined.memberToken, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(joined.memberToken, created.memberToken);
  assert.notEqual(joined.memberToken, 'chosen-by-client');
  assert.equal(joined.expiresAt, joined.serverNow + 2000);
  record = entry.ctx.storage.map.get('room');
  assert.equal(record.state, 'open');
  assert.equal(record.tokens.guest, await sha256Hex(joined.memberToken));
  assert.ok(!JSON.stringify(record).includes(joined.memberToken));
  assert.ok(!JSON.stringify(record).includes(created.inviteCode));

  const secondJoin = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${created.roomId}/join`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: created.inviteCode }),
  }), env);
  assert.equal(secondJoin.status, 403);
  assert.equal((await secondJoin.json()).error.code, 'invite_invalid');

  // Disallowed Origin cannot cancel even with a valid token.
  const evilCancel = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${created.roomId}/cancel`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example', Authorization: `Bearer ${joined.memberToken}` },
  }), env);
  assert.equal(evilCancel.status, 403);
  assert.equal(evilCancel.headers.get('access-control-allow-origin'), null);

  // WS upgrade through the Worker reaches the DO: Origin-checked at both layers,
  // 101 passthrough, and the DO socket is accepted with the shared socket list.
  const evilWs = await worker.fetch(wsRequest(created.roomId, 'https://evil.example').clone(), env);
  assert.equal(evilWs.status, 403);
  assert.equal((await evilWs.json()).error.code, 'origin_not_allowed');

  lastPairs = [];
  const upgrade = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${created.roomId}/ws`, {
    method: 'GET',
    headers: { Upgrade: 'websocket', Connection: 'Upgrade', Origin: ORIGIN, 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' },
  }), env);
  assert.equal(upgrade.status, 101);
  assert.equal(upgrade.webSocket, lastPairs[0][0]);
  const guestSocket = lastPairs[0][1];
  await send(room, guestSocket, { type: 'auth', memberToken: joined.memberToken });
  assert.deepEqual(guestSocket.frames(), [{ type: 'ready', role: 'guest', state: 'open', round: 0, expiresAt: joined.expiresAt }]);
  assert.equal(guestSocket.attachment.role, 'guest');

  // HTTP cancel through the Worker with the guest token succeeds and is idempotent.
  const cancel1 = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${created.roomId}/cancel`, {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${joined.memberToken}` },
  }), env);
  assert.equal(cancel1.status, 200);
  assert.equal(cancel1.headers.get('access-control-allow-origin'), ORIGIN);
  assert.deepEqual(await cancel1.json(), { state: 'cancelled', by: 'guest' });
  assert.deepEqual(guestSocket.frames().at(-1), { type: 'room-closed', reason: 'cancelled', by: 'guest' });
  assert.equal(guestSocket.closeCalls.at(-1).code, 1000);

  // Unknown room -> 404 not_found (a fresh empty DO instance); missing binding -> 503 p2p_not_configured.
  const unknownCancel = await worker.fetch(new Request(`https://worker.example/v1/p2p/rooms/${randomToken(16)}/cancel`, {
    method: 'POST',
    headers: { Origin: ORIGIN, Authorization: `Bearer ${joined.memberToken}` },
  }), env);
  assert.equal(unknownCancel.status, 404);
  assert.equal((await unknownCancel.json()).error.code, 'not_found');

  const noBinding = await worker.fetch(new Request('https://worker.example/v1/p2p/rooms', {
    method: 'POST',
    headers: { Origin: ORIGIN },
  }), { ALLOWED_ORIGINS: ORIGIN });
  assert.equal(noBinding.status, 503);
  assert.equal((await noBinding.json()).error.code, 'p2p_not_configured');

  // Worker-level 404 for an invalid roomId shape on P2P GET (not matched as a route).
  const invalidId = await worker.fetch(new Request('https://worker.example/v1/p2p/rooms/short/ws', {
    method: 'GET',
    headers: { Origin: ORIGIN },
  }), env);
  assert.equal(invalidId.status, 404);
});
