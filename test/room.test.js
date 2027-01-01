// Unit tests for the pure P2P signaling state machine (src/room.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RoomEngine,
  P2P_LIMITS,
  P2P_DEFAULTS,
  P2P_AUTH_TIMEOUT_MS,
  createRoomRecord,
  resolveP2PConfig,
  sha256Hex,
  matchP2PRoute,
  parseBearerToken,
  constantTimeEqual,
  randomToken,
  randomInviteCode,
  roomIdForInviteCode,
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  byteLength,
} from '../src/room.js';

const HOST_TOKEN = 'host-token-abcdef';
const GUEST_TOKEN = 'guest-token-abcdef';
const INVITE = 'invite-code-abcdef';

async function setup({ config: overrides = {}, now = 1_000, joined = false, joinAt = 2_000 } = {}) {
  const config = { ...resolveP2PConfig({}), ...overrides };
  const record = createRoomRecord({
    roomId: 'room-aaaaaaaaaaaaaaaa',
    inviteHash: await sha256Hex(INVITE),
    hostTokenHash: await sha256Hex(HOST_TOKEN),
    now,
    config,
  });
  const connected = { host: false, guest: false };
  const engine = new RoomEngine(record, config, (role) => connected[role]);
  if (joined) {
    const result = engine.attemptJoin(await sha256Hex(INVITE), await sha256Hex(GUEST_TOKEN), joinAt);
    assert.equal(result.ok, true);
  }
  return { engine, record, config, connected };
}

async function connect(engine, connected, role, now) {
  connected[role] = true;
  const conn = { role: null, windowStart: 0, windowCount: 0 };
  const token = role === 'host' ? HOST_TOKEN : GUEST_TOKEN;
  const result = await engine.handleClientText(conn, JSON.stringify({ type: 'auth', memberToken: token }), now);
  return { conn, ...result };
}

async function send(engine, conn, message, now) {
  return engine.handleClientText(conn, typeof message === 'string' ? message : JSON.stringify(message), now);
}

function sentTo(actions, to) {
  return actions.filter((a) => a.type === 'send' && a.to === to).map((a) => a.message);
}
function closedTo(actions, to) {
  return actions.filter((a) => a.type === 'close' && a.to === to);
}

test('resolveP2PConfig applies defaults, clamps and ignores invalid values', () => {
  assert.deepEqual(resolveP2PConfig({}), P2P_DEFAULTS);
  assert.deepEqual(resolveP2PConfig(undefined), P2P_DEFAULTS);
  assert.deepEqual(resolveP2PConfig({ P2P_INVITE_TTL_MS: 'abc', P2P_SESSION_TTL_MS: '-1', P2P_RECONNECT_GRACE_MS: '1.5' }), P2P_DEFAULTS);
  assert.equal(resolveP2PConfig({ P2P_INVITE_TTL_MS: '1' }).inviteTtlMs, 100);
  assert.equal(resolveP2PConfig({ P2P_INVITE_TTL_MS: '99999999' }).inviteTtlMs, 3_600_000);
  assert.equal(resolveP2PConfig({ P2P_SESSION_TTL_MS: '99999999' }).sessionTtlMs, 86_400_000);
  assert.equal(resolveP2PConfig({ P2P_RECONNECT_GRACE_MS: '0' }).reconnectGraceMs, 0);
  assert.equal(resolveP2PConfig({ P2P_RECONNECT_GRACE_MS: '99999999' }).reconnectGraceMs, 60_000);
  assert.equal(resolveP2PConfig({ P2P_TOMBSTONE_TTL_MS: '5' }).tombstoneTtlMs, 100);
  assert.equal(resolveP2PConfig({ P2P_SESSION_TTL_MS: '45000' }).sessionTtlMs, 45_000);
  assert.equal(P2P_AUTH_TIMEOUT_MS, 5_000);
});

test('matchP2PRoute matches only the exact signaling routes', () => {
  assert.deepEqual(matchP2PRoute('/v1/p2p/rooms'), { action: 'create', method: 'POST' });
  assert.deepEqual(matchP2PRoute('/v1/p2p/rooms/abcdefghijklmnop/join'), { action: 'join', method: 'POST', roomId: 'abcdefghijklmnop' });
  assert.deepEqual(matchP2PRoute('/v1/p2p/rooms/abcdefghijklmnop/cancel'), { action: 'cancel', method: 'POST', roomId: 'abcdefghijklmnop' });
  assert.deepEqual(matchP2PRoute('/v1/p2p/rooms/abcdefghijklmnop/ws'), { action: 'ws', method: 'GET', roomId: 'abcdefghijklmnop' });
  for (const path of [
    '/v1/p2p/rooms/',
    '/v1/p2p/rooms/abcde/join',
    '/v1/p2p/rooms/short/join',
    '/v1/p2p/rooms/abcdefghijklmnop/join/',
    '/v1/p2p/rooms/abcdefghijklmnop/unknown',
    '/v1/p2p/rooms/abcdefghijklmnop/ws/extra',
    '/v1/p2p/rooms/abc def ghijklmnop/ws',
    '/v1/p2p/rooms/../rooms/abcdefghijklmnop/join',
    '/v1/p2p/room/abcdefghijklmnop/ws',
    '/v1/auth/start',
    null,
  ]) {
    assert.equal(matchP2PRoute(path), null, String(path));
  }
});

test('token helpers: random tokens, constant-time compare, bearer parsing', async () => {
  const token = randomToken(32);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(randomToken(32), /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(token, randomToken(32));
  assert.equal((await sha256Hex('abc')).length, 64);
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.equal(constantTimeEqual('abc', 'abcd'), false);
  assert.equal(constantTimeEqual(null, 'abc'), false);
  assert.equal(parseBearerToken('Bearer abc.DEF-123'), 'abc.DEF-123');
  assert.equal(parseBearerToken('bearer   tok'), 'tok');
  assert.equal(parseBearerToken('Basic abc'), null);
  assert.equal(parseBearerToken('Bearer'), null);
  assert.equal(parseBearerToken(undefined), null);
});

test('room invite codes are ten unambiguous characters with a derived route id', () => {
  assert.equal(ROOM_CODE_LENGTH, 10);
  assert.equal(ROOM_CODE_ALPHABET, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const codes = Array.from({ length: 64 }, () => randomInviteCode());
  for (const code of codes) {
    assert.match(code, /^[0-9A-Z]{10}$/);
    assert.equal(roomIdForInviteCode(code), `w${code.slice(0, 5)}`);
    assert.match(roomIdForInviteCode(code), /^[A-Za-z0-9_-]{6,64}$/);
  }
  assert.ok(new Set(codes).size > 60, 'random room codes should not repeat');
  for (const invalid of [null, undefined, '', 'short', 'ABCDEFGHI', 'ABCDEFGHIJK',
    'abcdefghij', 'ABCDE-FGHI', 'ABCDE_FGHI', 1234567890]) {
    assert.equal(roomIdForInviteCode(invalid), null, String(invalid));
  }
});

test('createRoomRecord stores only hashes and starts waiting with invite expiry', async () => {
  const { engine, record, config } = await setup({ now: 5_000 });
  assert.equal(record.v, 1);
  assert.equal(record.roomId, 'room-aaaaaaaaaaaaaaaa');
  assert.equal(record.state, 'waiting');
  assert.equal(record.inviteHash, await sha256Hex(INVITE));
  assert.equal(record.inviteHash.includes(INVITE), false);
  assert.equal(record.tokens.host, await sha256Hex(HOST_TOKEN));
  assert.equal(record.tokens.guest, null);
  assert.equal(JSON.stringify(record).includes(INVITE), false);
  assert.equal(JSON.stringify(record).includes(HOST_TOKEN), false);
  assert.equal(record.inviteExpiresAt, 5_000 + config.inviteTtlMs);
  assert.equal(record.expiresAt, record.inviteExpiresAt);
  assert.equal(engine.nextDeadline(), record.inviteExpiresAt);
  assert.equal(engine.authenticate(await sha256Hex(HOST_TOKEN)), 'host');
  assert.equal(engine.authenticate(await sha256Hex(GUEST_TOKEN)), null);
  assert.equal(engine.authenticate(await sha256Hex('other')), null);
});

test('join: wrong invite is uniform, bounded attempts throttle, success is single-use and extends expiry', async () => {
  const { engine, record, config } = await setup({ now: 1_000 });
  const wrongHash = await sha256Hex('wrong-invite');
  const guestHash = await sha256Hex(GUEST_TOKEN);
  const inviteHash = await sha256Hex(INVITE);

  for (let attempt = 1; attempt <= P2P_LIMITS.maxFailedJoins; attempt += 1) {
    const result = engine.attemptJoin(wrongHash, guestHash, 10_000 + attempt);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'invite_invalid');
    assert.equal(result.status, undefined);
    assert.equal(record.failedJoins, attempt === P2P_LIMITS.maxFailedJoins ? 0 : attempt);
  }
  assert.equal(record.joinBlockedUntil, 10_000 + P2P_LIMITS.maxFailedJoins + P2P_LIMITS.joinBlockMs);
  const blocked = engine.attemptJoin(inviteHash, guestHash, 20_000);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'too_many_attempts');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers['Retry-After'], String(Math.ceil((record.joinBlockedUntil - 20_000) / 1000)));
  assert.equal(record.state, 'waiting');

  const joinTime = record.joinBlockedUntil;
  const ok = engine.attemptJoin(inviteHash, guestHash, joinTime);
  assert.equal(ok.ok, true);
  assert.equal(ok.expiresAt, joinTime + config.sessionTtlMs);
  assert.equal(record.state, 'open');
  assert.equal(record.tokens.guest, guestHash);
  assert.equal(record.expiresAt, joinTime + config.sessionTtlMs);
  assert.equal(engine.authenticate(guestHash), 'guest');

  // The same invite code can never be redeemed twice, and a joined room is not waiting.
  const reuse = engine.attemptJoin(inviteHash, await sha256Hex('other-guest'), joinTime + 1);
  assert.equal(reuse.ok, false);
  assert.equal(reuse.error.code, 'invite_invalid');
  const wrongAfter = engine.attemptJoin(wrongHash, guestHash, joinTime + 1);
  assert.equal(wrongAfter.ok, false);
  assert.equal(wrongAfter.error.code, 'invite_invalid');
  assert.equal(record.tokens.guest, guestHash);
  // The first guest's token is unaffected by the rejected retries.
  assert.equal(engine.authenticate(await sha256Hex('other-guest')), null);
});

test('join after invite expiry yields uniform invite_invalid and terminal expired', async () => {
  const { engine, record, config } = await setup({ now: 1_000 });
  const late = 1_000 + config.inviteTtlMs + 1;
  const result = engine.attemptJoin(await sha256Hex(INVITE), await sha256Hex(GUEST_TOKEN), late);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'invite_invalid');
  assert.equal(record.terminal.reason, 'expired');
  assert.equal(record.state, 'closed');
  assert.equal(record.tokens.guest, null);
  assert.deepEqual(sentTo(result.actions, 'both'), [{ type: 'room-closed', reason: 'expired' }]);
  assert.equal(closedTo(result.actions, 'both').length, 1);
  assert.equal(record.purgeAt, late + config.tombstoneTtlMs);
  // Already expired: another join attempt stays uniform and does not re-notify.
  const again = engine.attemptJoin(await sha256Hex(INVITE), await sha256Hex(GUEST_TOKEN), late + 5);
  assert.equal(again.error.code, 'invite_invalid');
  assert.deepEqual(again.actions, []);
});

test('auth: host ready, guest ready plus peer-joined to host, bad token fails uniformly', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  const host = await connect(engine, connected, 'host', 2_100);
  assert.equal(host.conn.role, 'host');
  assert.deepEqual(sentTo(host.actions, 'self'), [
    { type: 'ready', role: 'host', state: 'open', round: 0, expiresAt: record.expiresAt },
  ]);
  assert.equal(host.authRole, 'host');

  const guest = await connect(engine, connected, 'guest', 2_200);
  assert.equal(guest.conn.role, 'guest');
  assert.deepEqual(sentTo(guest.actions, 'self'), [
    { type: 'ready', role: 'guest', state: 'open', round: 0, expiresAt: record.expiresAt },
  ]);
  assert.deepEqual(sentTo(guest.actions, 'host'), [{ type: 'peer-joined' }]);
  assert.equal(record.paired, true);

  // A third connection reusing the host token gets a fresh ready but no second peer-joined.
  const hostAgain = await connect(engine, connected, 'host', 2_300);
  assert.equal(hostAgain.conn.role, 'host');
  assert.equal(sentTo(hostAgain.actions, 'self').some((m) => m.type === 'peer-joined'), false);
});

test('auth failures: wrong token and non-auth first frame', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  const conn = { role: null, windowStart: 0, windowCount: 0 };
  const wrong = await send(engine, conn, { type: 'auth', memberToken: 'not-a-token' }, 2_100);
  assert.equal(conn.role, null);
  assert.deepEqual(wrong.actions, [
    { type: 'send', to: 'self', message: { type: 'error', code: 'auth_failed', message: 'Authentication failed.' } },
    { type: 'close', to: 'self', code: 1008, reason: 'authentication failed' },
  ]);
  const notAuth = await send(engine, { role: null, windowStart: 0, windowCount: 0 }, { type: 'ping' }, 2_100);
  assert.equal(notAuth.actions[0].message.code, 'auth_required');
  assert.equal(notAuth.actions[1].type, 'close');
  const noToken = await send(engine, { role: null, windowStart: 0, windowCount: 0 }, { type: 'auth' }, 2_100);
  assert.equal(noToken.actions[0].message.code, 'auth_failed');
  const hugeToken = await send(engine, { role: null, windowStart: 0, windowCount: 0 }, { type: 'auth', memberToken: 'x'.repeat(513) }, 2_100);
  assert.equal(hugeToken.actions[0].message.code, 'auth_failed');
  assert.equal(record.state, 'open');
  assert.equal(connected.host, false);
  // The guest's token is valid only after join; before join the same value fails.
  const waiting = await setup({ now: 1_000 });
  const guestBefore = await send(waiting.engine, { role: null, windowStart: 0, windowCount: 0 }, { type: 'auth', memberToken: GUEST_TOKEN }, 1_100);
  assert.equal(guestBefore.actions[0].message.code, 'auth_failed');
  assert.deepEqual(guestBefore.actions[1], { type: 'close', to: 'self', code: 1008, reason: 'authentication failed' });
});

test('disconnect emits peer-offline, reconnect within grace emits peer-online, grace expiry yields peer-left', async () => {
  const { engine, record, config, connected } = await setup({ joined: true, joinAt: 2_000, config: { reconnectGraceMs: 10_000 } });
  await connect(engine, connected, 'host', 2_100);
  const guest = await connect(engine, connected, 'guest', 2_200);
  const t = 3_000;

  connected.guest = false;
  const drop = engine.handleDisconnect('guest', t);
  assert.equal(record.terminal, null);
  assert.equal(record.state, 'open');
  assert.deepEqual(sentTo(drop.actions, 'host'), [{ type: 'peer-offline' }]);
  assert.deepEqual(sentTo(drop.actions, 'guest'), []);
  assert.equal(record.offline.guest.graceUntil, t + config.reconnectGraceMs);
  // Duplicate close for the same offline member must not extend the grace window.
  const dup = engine.handleDisconnect('guest', t + 5_000);
  assert.equal(record.offline.guest.graceUntil, t + config.reconnectGraceMs);
  assert.deepEqual(dup.actions, []);
  // Before the deadline nothing happens.
  assert.deepEqual(engine.tick(t + config.reconnectGraceMs - 1).actions, []);

  // Reconnect within grace: guest gets ready, host gets peer-online, grace cleared.
  const reconnectTime = t + 4_000;
  const guestAgain = await connect(engine, connected, 'guest', reconnectTime);
  assert.equal(guestAgain.conn.role, 'guest');
  assert.deepEqual(sentTo(guestAgain.actions, 'self'), [
    { type: 'ready', role: 'guest', state: 'open', round: 0, expiresAt: record.expiresAt },
  ]);
  assert.deepEqual(sentTo(guestAgain.actions, 'host'), [{ type: 'peer-online' }]);
  assert.equal(record.offline.guest, null);
  assert.equal(record.terminal, null);

  // Drop again and let the grace window expire: peer-left, never cancelled.
  connected.guest = false;
  engine.handleDisconnect('guest', reconnectTime + 1_000);
  const expiryTime = reconnectTime + 1_000 + config.reconnectGraceMs;
  assert.deepEqual(engine.tick(expiryTime - 1).actions, []);
  const expired = engine.tick(expiryTime);
  assert.equal(expired.transitioned, true);
  assert.deepEqual(sentTo(expired.actions, 'both'), [{ type: 'room-closed', reason: 'peer-left' }]);
  assert.equal(closedTo(expired.actions, 'both').length, 1);
  assert.equal(record.terminal.reason, 'peer-left');
  assert.equal(record.terminal.by, undefined);
  assert.equal(record.terminal.round, undefined);
  assert.equal(JSON.stringify(record).includes('cancelled'), false);
  assert.equal(record.offer, null);
  assert.equal(record.answer, null);
  // Later tick/cancel cannot override the terminal state.
  assert.deepEqual(engine.tick(expiryTime + 1).actions, []);
  assert.deepEqual(engine.httpCancel('host', expiryTime + 2).actions, []);
  assert.deepEqual(engine.httpCancel('host', expiryTime + 2).body, { state: 'peer-left' });
  assert.equal(guest.conn.role, 'guest');
});

test('host disconnect while waiting and while open uses grace, then peer-left', async () => {
  const waiting = await setup({ now: 1_000, config: { reconnectGraceMs: 5_000 } });
  await connect(waiting.engine, waiting.connected, 'host', 1_100);
  waiting.connected.host = false;
  const drop = waiting.engine.handleDisconnect('host', 1_200);
  assert.deepEqual(drop.actions, []);
  assert.equal(waiting.record.offline.host.graceUntil, 6_200);
  assert.deepEqual(waiting.engine.tick(6_200).actions[0].message, { type: 'room-closed', reason: 'peer-left' });
  assert.equal(waiting.record.terminal.reason, 'peer-left');

  const open = await setup({ joined: true, joinAt: 2_000, config: { reconnectGraceMs: 5_000 } });
  await connect(open.engine, open.connected, 'host', 2_100);
  await connect(open.engine, open.connected, 'guest', 2_200);
  open.connected.host = false;
  const hostDrop = open.engine.handleDisconnect('host', 3_000);
  assert.deepEqual(sentTo(hostDrop.actions, 'guest'), [{ type: 'peer-offline' }]);
  const back = await connect(open.engine, open.connected, 'host', 3_500);
  assert.deepEqual(sentTo(back.actions, 'guest'), [{ type: 'peer-online' }]);
  assert.deepEqual(sentTo(back.actions, 'self').map((m) => m.type), ['ready']);
});

test('zero reconnect grace ends the room immediately as peer-left on socket loss', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000, config: { reconnectGraceMs: 0 } });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  connected.host = false;
  const result = engine.handleDisconnect('host', 3_000);
  assert.equal(record.terminal.reason, 'peer-left');
  assert.deepEqual(sentTo(result.actions, 'both'), [{ type: 'room-closed', reason: 'peer-left' }]);
});

test('role and round enforcement for offer, answer, candidate, attempt-failed', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  const guest = await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };
  const now = 3_000;
  const signal = (conn, data) => send(engine, conn, { type: 'signal', data }, now);
  const errCode = (result) => result.actions[0]?.message?.code;

  // Nothing is valid before the first offer.
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 1, candidate: 'c' })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'answer', round: 1, sdp: 'a' })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'offer', round: 1, sdp: 's', strategy: 'st' })), 'invalid_signal');
  assert.equal(record.round, 0);

  // First offer must be round 1.
  for (const round of [0, 2, -1, 1.5, '1', null, undefined, 1_000_001]) {
    const bad = await signal(hostConn, { type: 'offer', round, sdp: 'sdp1', strategy: 'ice' });
    assert.equal(errCode(bad), 'invalid_signal', `round=${String(round)}`);
  }
  assert.equal(record.offer, null);

  const offer1 = await signal(hostConn, { type: 'offer', round: 1, sdp: 'v=0 host', strategy: 'all' });
  assert.deepEqual(sentTo(offer1.actions, 'guest'), [
    { type: 'signal', from: 'host', data: { type: 'offer', round: 1, sdp: 'v=0 host', strategy: 'all' } },
  ]);
  assert.equal(offer1.changed, true);
  assert.equal(record.round, 1);
  assert.equal(record.offer.round, 1);
  // Host cannot answer its own offer; answer requires matching current round.
  assert.equal(errCode(await signal(hostConn, { type: 'answer', round: 1, sdp: 'a' })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'answer', round: 2, sdp: 'a' })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'answer', sdp: 'a' })), 'invalid_signal');

  const answer1 = await signal(guestConn, { type: 'answer', round: 1, sdp: 'v=0 guest' });
  assert.deepEqual(sentTo(answer1.actions, 'host'), [
    { type: 'signal', from: 'guest', data: { type: 'answer', round: 1, sdp: 'v=0 guest' } },
  ]);
  assert.equal(answer1.changed, true);
  assert.equal(record.answer.round, 1);
  // Duplicate answer for the same round is rejected after the first answer.
  assert.equal(errCode(await signal(guestConn, { type: 'answer', round: 1, sdp: 'v=0 guest2' })), 'invalid_signal');

  // Candidates flow both ways for the current round; null sdpMid/sdpMLineIndex allowed.
  const cand1 = await signal(guestConn, {
    type: 'candidate', round: 1, candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd',
  });
  assert.deepEqual(sentTo(cand1.actions, 'host'), [{
    type: 'signal',
    from: 'guest',
    data: { type: 'candidate', round: 1, candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' },
  }]);
  const eoc = await signal(hostConn, { type: 'candidate', round: 1, candidate: '', sdpMid: null, sdpMLineIndex: null });
  assert.deepEqual(sentTo(eoc.actions, 'guest'), [{
    type: 'signal', from: 'host', data: { type: 'candidate', round: 1, candidate: '', sdpMid: null, sdpMLineIndex: null },
  }]);
  assert.equal(errCode(await signal(hostConn, { type: 'candidate', round: 2, candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'candidate', round: 1, candidate: 'c', sdpMLineIndex: 0 })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'candidate', round: 1, candidate: 'c', sdpMid: 7, sdpMLineIndex: 0 })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'candidate', round: 1, candidate: 'c', sdpMid: '0', sdpMLineIndex: 1.5 })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'candidate', round: 1, candidate: null, sdpMid: '0', sdpMLineIndex: 0 })), 'invalid_signal');

  // Round 2 supersedes round 1: stale answers/candidates/attempt-failed/connected are rejected.
  const offer2 = await signal(hostConn, { type: 'offer', round: 2, sdp: 'v=0 host2', strategy: 'relay' });
  assert.equal(offer2.changed, true);
  assert.equal(record.round, 2);
  assert.equal(record.offer.round, 2);
  assert.equal(record.answer, null);
  for (const stale of [
    { type: 'answer', round: 1, sdp: 'a' },
    { type: 'candidate', round: 1, candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 },
    { type: 'attempt-failed', round: 1 },
    { type: 'connected', round: 1 },
  ]) {
    assert.equal(errCode(await signal(guestConn, stale)), 'invalid_signal', stale.type);
  }
  // Offer rounds must strictly increase.
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 2, sdp: 's', strategy: 'st' })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 1, sdp: 's', strategy: 'st' })), 'invalid_signal');

  const failed = await signal(guestConn, { type: 'attempt-failed', round: 2, reason: 'ice timeout' });
  assert.deepEqual(sentTo(failed.actions, 'host'), [
    { type: 'signal', from: 'guest', data: { type: 'attempt-failed', round: 2, reason: 'ice timeout' } },
  ]);
  const failedNoReason = await signal(hostConn, { type: 'attempt-failed', round: 2 });
  assert.deepEqual(sentTo(failedNoReason.actions, 'guest'), [
    { type: 'signal', from: 'host', data: { type: 'attempt-failed', round: 2 } },
  ]);
  assert.equal(errCode(await signal(hostConn, { type: 'attempt-failed', round: 2, reason: 'x'.repeat(257) })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'attempt-failed', round: 1 })), 'invalid_signal');

  const answer2 = await signal(guestConn, { type: 'answer', round: 2, sdp: 'v=0 guest2' });
  assert.equal(sentTo(answer2.actions, 'host')[0].data.round, 2);
  assert.equal(record.answer.round, 2);
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 2, candidate: 'c', sdpMid: '', sdpMLineIndex: 0 })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 2, candidate: 'c', sdpMid: '0', sdpMLineIndex: 65536 })), 'invalid_signal');
  assert.equal(guest.conn.role, 'guest');
  assert.equal(record.terminal, null);
});

test('oversize and malformed signals are rejected without buffering', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };
  const signal = (conn, data) => send(engine, conn, { type: 'signal', data }, 3_000);
  const errCode = (result) => result.actions[0]?.message?.code;
  const maxSdp = P2P_LIMITS.maxSdpBytes;
  const maxCand = P2P_LIMITS.maxCandidateBytes;

  // Exactly at the cap is accepted; one byte above is rejected.
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 1, sdp: 'x'.repeat(maxSdp + 1), strategy: 'st' })), 'invalid_signal');
  assert.equal(record.offer, null);
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 1, sdp: '', strategy: 'st' })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 1, sdp: 's', strategy: 'x'.repeat(129) })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 1, sdp: 's', strategy: '' })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'offer', round: 1, sdp: 's' })), 'invalid_signal');
  const okOffer = await signal(hostConn, { type: 'offer', round: 1, sdp: 'x'.repeat(maxSdp), strategy: 'st' });
  assert.equal(sentTo(okOffer.actions, 'guest').length, 1);
  assert.equal(record.offer.sdp.length, maxSdp);

  assert.equal(errCode(await signal(guestConn, { type: 'answer', round: 1, sdp: 'x'.repeat(maxSdp + 1) })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'answer', round: 1, sdp: 42 })), 'invalid_signal');
  assert.equal(record.answer, null);
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 1, candidate: 'x'.repeat(maxCand + 1), sdpMid: '0', sdpMLineIndex: 0 })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 1, candidate: 'c', sdpMid: 'm'.repeat(257), sdpMLineIndex: 0 })), 'invalid_signal');
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 1, candidate: 'c', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'u'.repeat(257) })), 'invalid_signal');
  const okCandidate = await signal(guestConn, { type: 'candidate', round: 1, candidate: 'x'.repeat(maxCand), sdpMid: '0', sdpMLineIndex: 0 });
  assert.equal(sentTo(okCandidate.actions, 'host').length, 1);
  assert.equal(errCode(await signal(guestConn, { type: 'candidate', round: 1, candidate: 'c', sdpMid: '0' })), 'invalid_signal');

  // Malformed wrappers and non-object data.
  for (const data of [null, 'offer', 1, [], undefined]) {
    const bad = await signal(hostConn, data);
    assert.equal(errCode(bad), 'invalid_signal');
  }
  assert.equal(errCode(await signal(hostConn, { type: 'connected', round: 1, candidateType: 'x'.repeat(65) })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'connected', round: 1, candidateType: 5 })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'connected', round: '1' })), 'invalid_signal');
  assert.equal(errCode(await signal(hostConn, { type: 'bogus', round: 1 })), 'invalid_signal');
  assert.equal(record.terminal, null);
  assert.equal(record.round, 1);
});

test('optional nat metadata is validated, bounded, forwarded unchanged both ways, and extras are stripped', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };
  const signal = (conn, data) => send(engine, conn, { type: 'signal', data }, 3_000);
  const errCode = (result) => result.actions[0]?.message?.code;
  const hostNat = { v: 1, n: 'symmetric', a: '203.0.113.10', p: [40000, 40001, 40002], h: [40000, 40002] };

  // Invalid nat values are rejected before the offer is accepted or stored.
  for (const nat of ['string', 7, ['a'], { v: 1, pad: 'x'.repeat(P2P_LIMITS.maxNatBytes) }]) {
    const bad = await signal(hostConn, { type: 'offer', round: 1, sdp: 'v=0 host', strategy: 'stun', nat });
    assert.equal(errCode(bad), 'invalid_signal');
  }
  assert.equal(record.offer, null);
  assert.equal(record.round, 0);

  // Offer nat survives unchanged; arbitrary extra fields are NOT forwarded.
  const offer = await signal(hostConn, {
    type: 'offer', round: 1, sdp: 'v=0 host', strategy: 'stun', nat: hostNat, extra: 'must-not-forward', sdpMid: 'x',
  });
  const offerData = sentTo(offer.actions, 'guest')[0].data;
  assert.deepEqual(offerData, { type: 'offer', round: 1, sdp: 'v=0 host', strategy: 'stun', nat: hostNat });
  assert.deepEqual(Object.keys(offerData).sort(), ['nat', 'round', 'sdp', 'strategy', 'type']);
  assert.equal('extra' in offerData, false);
  assert.deepEqual(record.offer.nat, hostNat);

  // Answer nat + strategy survive unchanged; invalid answer nat is rejected and not answered.
  const guestNat = { v: 1, n: 'cone', a: '198.51.100.7', p: [], h: [41000, 41001] };
  for (const nat of ['string', 7, ['a'], { v: 1, pad: 'x'.repeat(P2P_LIMITS.maxNatBytes) }]) {
    const bad = await signal(guestConn, { type: 'answer', round: 1, sdp: 'v=0 guest', strategy: 'stun', nat });
    assert.equal(errCode(bad), 'invalid_signal');
  }
  assert.equal(record.answer, null);
  const answer = await signal(guestConn, {
    type: 'answer', round: 1, sdp: 'v=0 guest', strategy: 'stun', nat: guestNat, extra: 'must-not-forward',
  });
  const answerData = sentTo(answer.actions, 'host')[0].data;
  assert.deepEqual(answerData, { type: 'answer', round: 1, sdp: 'v=0 guest', strategy: 'stun', nat: guestNat });
  assert.equal('extra' in answerData, false);
  assert.deepEqual(record.answer.nat, guestNat);

  // nat is optional: omitting it (or sending null) forwards no nat key at all.
  const room2 = await setup({ joined: true, joinAt: 2_000 });
  await connect(room2.engine, room2.connected, 'host', 2_100);
  await connect(room2.engine, room2.connected, 'guest', 2_200);
  const h2 = { role: 'host', windowStart: 0, windowCount: 0 };
  const g2 = { role: 'guest', windowStart: 0, windowCount: 0 };
  const offerNoNat = await room2.engine.handleClientText(h2, JSON.stringify({
    type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'local', nat: null },
  }), 3_000);
  const noNatData = sentTo(offerNoNat.actions, 'guest')[0].data;
  assert.deepEqual(noNatData, { type: 'offer', round: 1, sdp: 's', strategy: 'local' });
  assert.equal('nat' in noNatData, false);
  const answerNoNat = await room2.engine.handleClientText(g2, JSON.stringify({
    type: 'signal', data: { type: 'answer', round: 1, sdp: 'a' },
  }), 3_100);
  assert.deepEqual(sentTo(answerNoNat.actions, 'host')[0].data, { type: 'answer', round: 1, sdp: 'a' });
  // Invalid optional answer strategy is rejected.
  const room3 = await setup({ joined: true, joinAt: 2_000 });
  await connect(room3.engine, room3.connected, 'host', 2_100);
  await connect(room3.engine, room3.connected, 'guest', 2_200);
  const h3 = { role: 'host', windowStart: 0, windowCount: 0 };
  await room3.engine.handleClientText(h3, JSON.stringify({
    type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'local' },
  }), 3_000);
  const badStrategy = await room3.engine.handleClientText({ role: 'guest', windowStart: 0, windowCount: 0 }, JSON.stringify({
    type: 'signal', data: { type: 'answer', round: 1, sdp: 'a', strategy: 'x'.repeat(129) },
  }), 3_100);
  assert.equal(badStrategy.actions[0].message.code, 'invalid_signal');
  assert.equal(room3.record.answer, null);
});

test('signals from a member while the peer is offline return peer_offline and are not buffered', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };
  connected.guest = false;
  const offer = await send(engine, hostConn, { type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'st' } }, 3_000);
  assert.equal(offer.actions[0].message.code, 'peer_offline');
  assert.equal(record.round, 0);
  assert.equal(record.offer, null);
  connected.guest = true;
  await send(engine, hostConn, { type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'st' } }, 3_100);
  connected.host = false;
  const candidate = await send(engine, guestConn, { type: 'signal', data: { type: 'candidate', round: 1, candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 } }, 3_200);
  assert.equal(candidate.actions[0].message.code, 'peer_offline');
  // Connected from guest while host is offline cannot complete the room.
  const connectedMsg = await send(engine, guestConn, { type: 'signal', data: { type: 'connected', round: 1 } }, 3_300);
  assert.equal(connectedMsg.actions[0].message.code, 'peer_offline');
  assert.equal(record.terminal, null);
});

test('connected is first-wins, completes the room, clears signaling and cannot be overridden', async () => {
  const { engine, record, config, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };
  await send(engine, hostConn, { type: 'signal', data: { type: 'offer', round: 1, sdp: 'SDP-MARKER', strategy: 'st' } }, 3_000);
  await send(engine, guestConn, { type: 'signal', data: { type: 'answer', round: 1, sdp: 'ANSWER-MARKER' } }, 3_100);
  assert.notEqual(record.offer, null);
  assert.notEqual(record.answer, null);

  const t = 4_000;
  const first = await send(engine, guestConn, { type: 'signal', data: { type: 'connected', round: 1, candidateType: 'srflx' } }, t);
  assert.deepEqual(sentTo(first.actions, 'both'), [{ type: 'room-closed', reason: 'completed', round: 1 }]);
  assert.equal(closedTo(first.actions, 'both').length, 1);
  assert.equal(first.changed, true);
  assert.equal(record.state, 'closed');
  assert.deepEqual(record.terminal, { reason: 'completed', at: t, round: 1 });
  assert.equal(record.offer, null);
  assert.equal(record.answer, null);
  assert.equal(record.round, 0);
  assert.equal(record.paired, false);
  assert.equal(record.inviteHash, null);
  assert.equal(record.purgeAt, t + config.tombstoneTtlMs);
  assert.equal(JSON.stringify(record).includes('SDP-MARKER'), false);
  assert.equal(JSON.stringify(record).includes('ANSWER-MARKER'), false);
  assert.equal(engine.nextDeadline(), t + config.tombstoneTtlMs);

  // Second connected (race) is ignored entirely.
  const second = await send(engine, hostConn, { type: 'signal', data: { type: 'connected', round: 1 } }, t + 1);
  assert.deepEqual(second.actions, []);
  assert.equal(second.changed, false);
  assert.equal(record.terminal.reason, 'completed');
  assert.equal(record.terminal.at, t);

  // No manual cancel, timeout, or peer-left can override it.
  const http = engine.httpCancel('host', t + 2);
  assert.deepEqual(http.body, { state: 'completed', round: 1 });
  assert.deepEqual(http.actions, []);
  assert.deepEqual(engine.tick(t + config.sessionTtlMs + 10_000).actions, []);
  assert.deepEqual(engine.handleDisconnect('guest', t + 3).actions, []);
  assert.equal(record.terminal.reason, 'completed');
  assert.equal(record.state, 'closed');
  // Invite is gone and a new join is refused uniformly.
  const join = engine.attemptJoin(await sha256Hex(INVITE), await sha256Hex(GUEST_TOKEN), t + 4);
  assert.equal(join.ok, false);
  assert.equal(join.error.code, 'invite_invalid');
  // Tombstone purge at purgeAt.
  assert.equal(engine.tick(t + config.tombstoneTtlMs - 1).purge, false);
  assert.equal(engine.tick(t + config.tombstoneTtlMs).purge, true);
});

test('connected requires the current round and an authenticated peer', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const conn = { role: 'guest', windowStart: 0, windowCount: 0 };
  const noRound = await send(engine, conn, { type: 'signal', data: { type: 'connected' } }, 3_000);
  assert.equal(noRound.actions[0].message.code, 'invalid_signal');
  const round0 = await send(engine, conn, { type: 'signal', data: { type: 'connected', round: 0 } }, 3_000);
  assert.equal(round0.actions[0].message.code, 'invalid_signal');
  assert.equal(record.terminal, null);
  await send(engine, { role: 'host', windowStart: 0, windowCount: 0 }, { type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'st' } }, 3_000);
  const future = await send(engine, conn, { type: 'signal', data: { type: 'connected', round: 2 } }, 3_100);
  assert.equal(future.actions[0].message.code, 'invalid_signal');
  assert.equal(record.terminal, null);
  const ok = await send(engine, conn, { type: 'signal', data: { type: 'connected', round: 1, candidateType: 'host' } }, 3_200);
  assert.deepEqual(sentTo(ok.actions, 'both'), [{ type: 'room-closed', reason: 'completed', round: 1 }]);
});

test('WS and HTTP cancel: first wins, reports by, idempotent, terminal is sticky', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };

  // HTTP cancel by guest first.
  const http = engine.httpCancel('guest', 3_000);
  assert.equal(http.status, 200);
  assert.deepEqual(http.body, { state: 'cancelled', by: 'guest' });
  assert.deepEqual(sentTo(http.actions, 'both'), [{ type: 'room-closed', reason: 'cancelled', by: 'guest' }]);
  assert.equal(closedTo(http.actions, 'both').length, 1);
  assert.deepEqual(record.terminal, { reason: 'cancelled', at: 3_000, by: 'guest' });
  assert.equal(record.round, 0);

  // WS cancel from the other member does nothing and does not notify again.
  const ws = await send(engine, hostConn, { type: 'cancel' }, 3_100);
  assert.deepEqual(ws.actions, []);
  // HTTP cancel is idempotent and keeps the original by.
  const again = engine.httpCancel('host', 3_200);
  assert.deepEqual(again.body, { state: 'cancelled', by: 'guest' });
  assert.deepEqual(again.actions, []);
  // Signals after terminal are ignored (even a would-be connected).
  const late = await send(engine, guestConn, { type: 'signal', data: { type: 'connected', round: 1 } }, 3_300);
  assert.deepEqual(late.actions, []);
  assert.equal(record.terminal.reason, 'cancelled');
  // Session timeout after a cancel cannot override it.
  assert.deepEqual(engine.tick(3_000 + 90_000).actions, []);
  assert.equal(record.terminal.reason, 'cancelled');

  // WS cancel by the host on a fresh room reports by host to both.
  const second = await setup({ joined: true, joinAt: 2_000 });
  await connect(second.engine, second.connected, 'host', 2_100);
  await connect(second.engine, second.connected, 'guest', 2_200);
  const wsFirst = await send(second.engine, { role: 'host', windowStart: 0, windowCount: 0 }, { type: 'cancel' }, 5_000);
  assert.deepEqual(sentTo(wsFirst.actions, 'both'), [{ type: 'room-closed', reason: 'cancelled', by: 'host' }]);
  assert.deepEqual(second.engine.httpCancel('guest', 5_100).body, { state: 'cancelled', by: 'host' });
  assert.deepEqual(sentTo(second.engine.httpCancel('guest', 5_100).actions, 'both'), []);
});

test('authoritative session timeout yields timed-out and cannot be overridden by cancel or connected', async () => {
  const { engine, record, config, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  const hostConn = { role: 'host', windowStart: 0, windowCount: 0 };
  const guestConn = { role: 'guest', windowStart: 0, windowCount: 0 };
  await send(engine, hostConn, { type: 'signal', data: { type: 'offer', round: 1, sdp: 's', strategy: 'st' } }, 2_500);
  await send(engine, hostConn, { type: 'signal', data: { type: 'candidate', round: 1, candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 } }, 2_600);
  const expiresAt = record.expiresAt;
  assert.equal(expiresAt, 2_000 + config.sessionTtlMs);

  // One millisecond before expiry the room is still alive.
  assert.deepEqual(engine.tick(expiresAt - 1).actions, []);
  const timeout = engine.tick(expiresAt);
  assert.equal(timeout.transitioned, true);
  assert.deepEqual(sentTo(timeout.actions, 'both'), [{ type: 'room-closed', reason: 'timed-out' }]);
  assert.equal(closedTo(timeout.actions, 'both').length, 1);
  assert.deepEqual(record.terminal, { reason: 'timed-out', at: expiresAt });
  assert.equal(record.state, 'closed');
  assert.equal(record.offer, null);
  assert.equal(record.round, 0);
  assert.equal(engine.nextDeadline(), expiresAt + config.tombstoneTtlMs);

  // Late cancel/connected can't override.
  const cancel = await send(engine, hostConn, { type: 'cancel' }, expiresAt + 10);
  assert.deepEqual(cancel.actions, []);
  assert.deepEqual(engine.httpCancel('guest', expiresAt + 20).body, { state: 'timed-out' });
  const lateConnect = await send(engine, guestConn, { type: 'signal', data: { type: 'connected', round: 1 } }, expiresAt + 30);
  assert.deepEqual(lateConnect.actions, []);
  assert.equal(record.terminal.reason, 'timed-out');
  // Even a tick far past expiry leaves the terminal reason intact.
  assert.equal(engine.tick(expiresAt + 1_000_000).purge, true);
  assert.equal(record.terminal.reason, 'timed-out');
});

test('cancel just before expiry wins over timeout; timeout just before cancel wins over cancel', async () => {
  const first = await setup({ joined: true, joinAt: 2_000 });
  await connect(first.engine, first.connected, 'host', 2_100);
  await connect(first.engine, first.connected, 'guest', 2_200);
  const expiresAt = first.record.expiresAt;
  const cancelled = first.engine.httpCancel('host', expiresAt - 1);
  assert.deepEqual(cancelled.body, { state: 'cancelled', by: 'host' });
  assert.deepEqual(first.engine.tick(expiresAt).actions, []);
  assert.equal(first.record.terminal.reason, 'cancelled');

  const second = await setup({ joined: true, joinAt: 2_000 });
  await connect(second.engine, second.connected, 'host', 2_100);
  await connect(second.engine, second.connected, 'guest', 2_200);
  assert.equal(second.engine.tick(second.record.expiresAt).transitioned, true);
  const lateCancel = second.engine.httpCancel('host', second.record.expiresAt);
  assert.deepEqual(lateCancel.body, { state: 'timed-out' });
  assert.deepEqual(lateCancel.actions, []);
  assert.equal(second.record.terminal.reason, 'timed-out');
  assert.equal(second.record.terminal.by, undefined);
});

test('welcome on a terminal room sends ready, room-closed and closes both', async () => {
  const { engine, record, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  await connect(engine, connected, 'guest', 2_200);
  await send(engine, { role: 'host', windowStart: 0, windowCount: 0 }, { type: 'cancel' }, 3_000);
  const reconnected = { role: null, windowStart: 0, windowCount: 0 };
  const result = await engine.handleClientText(reconnected, JSON.stringify({ type: 'auth', memberToken: GUEST_TOKEN }), 3_500);
  assert.equal(reconnected.role, 'guest');
  assert.deepEqual(sentTo(result.actions, 'self'), [
    { type: 'ready', role: 'guest', state: 'closed', round: 0, expiresAt: record.expiresAt },
  ]);
  assert.equal(closedTo(result.actions, 'both').length, 1);
  assert.deepEqual(sentTo(result.actions, 'both'), [{ type: 'room-closed', reason: 'cancelled', by: 'host' }]);
});

test('client text: ping/pong, malformed JSON, unknown types, message size and rate limit', async () => {
  const { engine, connected } = await setup({ joined: true, joinAt: 2_000 });
  await connect(engine, connected, 'host', 2_100);
  const conn = { role: 'host', windowStart: 0, windowCount: 0 };

  const ping = await send(engine, conn, { type: 'ping' }, 3_000);
  assert.deepEqual(ping.actions, [{ type: 'send', to: 'self', message: { type: 'pong' } }]);
  const badJson = await send(engine, conn, '{not json', 3_000);
  assert.equal(badJson.actions[0].message.code, 'invalid_message');
  assert.equal(badJson.actions.length, 1);
  const nonObject = await send(engine, conn, '["ping"]', 3_000);
  assert.equal(nonObject.actions[0].message.code, 'invalid_message');
  const unknown = await send(engine, conn, { type: 'nope' }, 3_000);
  assert.equal(unknown.actions[0].message.code, 'invalid_message');
  const reauth = await send(engine, conn, { type: 'auth', memberToken: HOST_TOKEN }, 3_000);
  assert.equal(reauth.actions[0].message.code, 'invalid_message');
  const signalNoData = await send(engine, conn, { type: 'signal' }, 3_000);
  assert.equal(signalNoData.actions[0].message.code, 'invalid_signal');
  const binary = await engine.handleClientText(conn, new Uint8Array([1, 2, 3]), 3_000);
  assert.equal(binary.actions[0].message.code, 'invalid_message');
  assert.deepEqual(binary.actions[1], { type: 'close', to: 'self', code: 1003, reason: 'unsupported data' });

  // Oversize raw text (> 48 KiB) yields error + close 1009 without forwarding.
  const limit = P2P_LIMITS.maxWsMessageBytes;
  const atLimit = JSON.stringify({ type: 'ping', pad: 'x'.repeat(limit - 30) });
  assert.ok(byteLength(atLimit) <= limit);
  const atLimitResult = await send(engine, conn, atLimit, 3_000);
  assert.deepEqual(atLimitResult.actions, [{ type: 'send', to: 'self', message: { type: 'pong' } }]);
  const overLimit = JSON.stringify({ type: 'ping', pad: 'x'.repeat(limit) });
  assert.ok(byteLength(overLimit) > limit);
  const overResult = await send(engine, conn, overLimit, 3_000);
  assert.equal(overResult.actions[0].message.code, 'message_too_large');
  assert.deepEqual(overResult.actions[1], { type: 'close', to: 'self', code: 1009, reason: 'message too large' });

  // Rate limit: 300 accepted messages per 10 s window, then rate_limited + close 1008.
  const limited = { role: 'host', windowStart: 0, windowCount: 0 };
  let accepted = 0;
  let limitedResult = null;
  for (let index = 0; index < 400; index += 1) {
    const result = await send(engine, limited, { type: 'ping' }, 5_000);
    if (result.actions[0]?.message?.type === 'pong') {
      accepted += 1;
    } else if (result.actions[0]?.message?.code === 'rate_limited') {
      limitedResult = result;
      break;
    } else {
      assert.fail(`unexpected action ${JSON.stringify(result.actions)}`);
    }
  }
  assert.equal(accepted, P2P_LIMITS.maxMessagesPerWindow);
  assert.equal(limited.windowCount, P2P_LIMITS.maxMessagesPerWindow + 1);
  assert.deepEqual(limitedResult.actions[1], { type: 'close', to: 'self', code: 1008, reason: 'rate limited' });
  // A new window after 10 s resets the counter.
  const afterWindow = await send(engine, limited, { type: 'ping' }, 5_000 + P2P_LIMITS.messageWindowMs);
  assert.deepEqual(afterWindow.actions, [{ type: 'send', to: 'self', message: { type: 'pong' } }]);
});
