// Cloudflare Durable Object adapter for one P2P signaling room.
//
// Durable state: the room record under the single storage key 'room' (hashes,
// state machine, current offer/answer bounded by the SDP caps). Ephemeral
// candidate/attempt signals are relayed FIFO and never persisted. A DO alarm is
// scheduled for the earliest deadline (invite expiry, session expiry, reconnect
// grace expiry, tombstone purge, pending WebSocket auth timeout).
//
// Uses the WebSocket Hibernation API so idle sockets do not keep the object
// billed; attachments hold only role + counters, never tokens or SDP.

import {
  baseHeaders,
  errorResponse,
  jsonResponse,
  readStreamBytes,
  declaredLengthExceeds,
} from './http.js';
import {
  P2P_AUTH_TIMEOUT_MS,
  P2P_LIMITS,
  P2P_VERSION,
  RoomEngine,
  byteLength,
  createRoomRecord,
  inviteInvalidBody,
  isPlainObject,
  isValidRoomId,
  parseBearerToken,
  resolveP2PConfig,
  sha256Hex,
} from './room.js';
import { parseAllowedOrigins } from './policy.js';

const ROOM_KEY = 'room';
const CLOSE_REPLACED = 4001;

function isWebSocketUpgrade(request) {
  const upgrade = request.headers.get('Upgrade');
  return typeof upgrade === 'string' && upgrade.trim().toLowerCase() === 'websocket';
}

function attachmentOf(ws) {
  try {
    return typeof ws.deserializeAttachment === 'function' ? ws.deserializeAttachment() : null;
  } catch {
    return null;
  }
}

function attachmentSet(ws, value) {
  try {
    if (typeof ws.serializeAttachment === 'function') ws.serializeAttachment(value);
  } catch {
    // attachment is advisory for counters; ignore serialization failures
  }
}

function socketOpen(ws) {
  if (!ws) return false;
  if (typeof ws.readyState === 'number') return ws.readyState === 1;
  return true;
}

function roleOf(ws) {
  const att = attachmentOf(ws);
  return isPlainObject(att) && typeof att.role === 'string' ? att.role : null;
}

async function readJsonBody(request) {
  if (declaredLengthExceeds(request.headers, P2P_LIMITS.maxHttpBodyBytes)) {
    return { ok: false, status: 413, code: 'payload_too_large', message: 'Request body is too large.' };
  }
  const read = await readStreamBytes(request.body, P2P_LIMITS.maxHttpBodyBytes);
  if (!read.ok) {
    if (read.reason === 'too_large') {
      return { ok: false, status: 413, code: 'payload_too_large', message: 'Request body is too large.' };
    }
    return { ok: false, status: 400, code: 'invalid_request', message: 'Request body could not be read.' };
  }
  if (read.bytes.byteLength === 0) return { ok: true, value: undefined };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Request body must be UTF-8 JSON.' };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, code: 'invalid_request', message: 'Request body must be valid JSON.' };
  }
  return { ok: true, value };
}

export class P2PRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.config = resolveP2PConfig(env);
    this.engine = null;
    this.queue = Promise.resolve();
  }

  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  allSockets() {
    return typeof this.ctx.getWebSockets === 'function' ? this.ctx.getWebSockets() : [];
  }

  socketForRole(role) {
    for (const ws of this.allSockets()) {
      if (roleOf(ws) === role && socketOpen(ws)) return ws;
    }
    return null;
  }

  isConnected(role) {
    return this.socketForRole(role) !== null;
  }

  makeEngine(record) {
    return new RoomEngine(record, this.config, (role) => this.isConnected(role));
  }

  async load() {
    if (this.engine !== null) return this.engine;
    const record = await this.ctx.storage.get(ROOM_KEY);
    if (!isPlainObject(record) || record.v !== 1) return null;
    this.engine = this.makeEngine(record);
    return this.engine;
  }

  async persist(engine, changed) {
    if (engine !== null && changed) await this.ctx.storage.put(ROOM_KEY, engine.record);
  }

  async purge() {
    this.engine = null;
    await this.ctx.storage.delete(ROOM_KEY);
  }

  async reschedule() {
    const deadlines = [];
    if (this.engine !== null) {
      const next = this.engine.nextDeadline();
      if (next !== null) deadlines.push(next);
    }
    for (const ws of this.allSockets()) {
      const att = attachmentOf(ws);
      if (isPlainObject(att) && att.role === null && typeof att.authDeadline === 'number') {
        deadlines.push(att.authDeadline);
      }
    }
    if (deadlines.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    let earliest = deadlines[0];
    for (const value of deadlines) if (value < earliest) earliest = value;
    await this.ctx.storage.setAlarm(earliest);
  }

  execute(actions) {
    for (const action of actions) {
      if (!action) continue;
      let targets;
      if (action.to === 'self') continue;
      if (action.to === 'both') {
        targets = [this.socketForRole('host'), this.socketForRole('guest')];
      } else {
        targets = [this.socketForRole(action.to)];
      }
      for (const ws of targets) {
        if (!ws || !socketOpen(ws)) continue;
        try {
          if (action.type === 'send') ws.send(JSON.stringify(action.message));
          else if (action.type === 'close') ws.close(action.code, action.reason);
        } catch {
          // socket already gone; close events drive state
        }
      }
    }
  }

  executeForConnection(actions, self) {
    for (const action of actions) {
      if (!action) continue;
      if (action.type === 'send' && action.to === 'self') {
        if (self && socketOpen(self)) {
          try {
            self.send(JSON.stringify(action.message));
          } catch {
            // ignore
          }
        }
        continue;
      }
      if (action.type === 'close' && action.to === 'self') {
        if (self) {
          try {
            self.close(action.code, action.reason);
          } catch {
            // ignore
          }
        }
        continue;
      }
      let targets;
      if (action.to === 'both') targets = [this.socketForRole('host'), this.socketForRole('guest')];
      else if (action.to === 'host' || action.to === 'guest') targets = [this.socketForRole(action.to)];
      else continue;
      for (const ws of targets) {
        if (!ws || !socketOpen(ws)) continue;
        try {
          if (action.type === 'send') ws.send(JSON.stringify(action.message));
          else if (action.type === 'close') ws.close(action.code, action.reason);
        } catch {
          // ignore
        }
      }
    }
  }

  // ---------------------------------------------------------------- HTTP

  async fetch(request) {
    return this.enqueue(() => this.handleFetch(request));
  }

  async handleFetch(request) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return errorResponse(400, 'invalid_request', 'Invalid request URL.', null);
    }
    const path = url.pathname;
    if (path === '/internal/create' && request.method === 'POST') {
      return this.handleCreate(request);
    }
    const parts = path.split('/');
    const roomId = parts.length === 6 ? parts[4] : null;
    if (parts[1] === 'v1' && parts[2] === 'p2p' && parts[3] === 'rooms' && isValidRoomId(roomId)) {
      const action = parts[5];
      if (action === 'join' && request.method === 'POST') return this.handleJoin(request, roomId);
      if (action === 'cancel' && request.method === 'POST') return this.handleCancel(request, roomId);
      if (action === 'ws' && request.method === 'GET') return this.handleWsFetch(request, roomId);
    }
    return errorResponse(404, 'not_found', 'Not found.', null);
  }

  async handleCreate(request) {
    const body = await readJsonBody(request);
    if (!body.ok) return errorResponse(body.status, body.code, body.message, null);
    const payload = body.value;
    if (!isPlainObject(payload) || !isValidRoomId(payload.roomId)
      || typeof payload.inviteHash !== 'string' || typeof payload.hostTokenHash !== 'string'
      || payload.inviteHash.length !== 64 || payload.hostTokenHash.length !== 64) {
      return errorResponse(400, 'invalid_request', 'Invalid create payload.', null);
    }
    const now = Date.now();
    const record = createRoomRecord({
      roomId: payload.roomId,
      inviteHash: payload.inviteHash,
      hostTokenHash: payload.hostTokenHash,
      now,
      config: this.config,
    });
    this.engine = this.makeEngine(record);
    await this.ctx.storage.put(ROOM_KEY, record);
    await this.reschedule();
    return jsonResponse(200, {
      inviteExpiresAt: record.inviteExpiresAt,
      expiresAt: record.expiresAt,
      serverNow: now,
    }, null);
  }

  async handleJoin(request, roomId) {
    const body = await readJsonBody(request);
    if (!body.ok) return errorResponse(body.status, body.code, body.message, null);
    const payload = body.value;
    if (!isPlainObject(payload) || typeof payload.inviteCode !== 'string') {
      return errorResponse(400, 'invalid_request', 'Request body must include an inviteCode string.', null);
    }
    const engine = await this.load();
    if (engine === null || engine.record.roomId !== roomId) {
      return jsonResponse(403, inviteInvalidBody(), null);
    }
    if (byteLength(payload.inviteCode) > P2P_LIMITS.maxInviteCodeBytes) {
      return jsonResponse(403, inviteInvalidBody(), null);
    }
    const now = Date.now();
    const inviteHash = await sha256Hex(payload.inviteCode);
    const guestToken = payload.guestToken;
    if (typeof guestToken !== 'string' || guestToken.length === 0) {
      return errorResponse(400, 'invalid_request', 'Request body must include a guestToken string.', null);
    }
    const guestTokenHash = await sha256Hex(guestToken);
    const result = engine.attemptJoin(inviteHash, guestTokenHash, now);
    if (result.actions.length > 0) this.execute(result.actions);
    if (result.purge) {
      await this.purge();
      await this.reschedule();
    } else if (result.changed) {
      await this.persist(engine, true);
      await this.reschedule();
    }
    if (result.ok) {
      return jsonResponse(200, {
        version: P2P_VERSION,
        roomId,
        memberToken: guestToken,
        role: 'guest',
        expiresAt: result.expiresAt,
        serverNow: now,
      }, null);
    }
    if (result.status === 429) {
    return jsonResponse(429, { error: result.error }, null, { 'Retry-After': String(result.headers['Retry-After']) });
    }
    return jsonResponse(403, inviteInvalidBody(), null);
  }

  async handleCancel(request, roomId) {
    const engine = await this.load();
    if (engine === null || engine.record.roomId !== roomId) {
      return errorResponse(404, 'not_found', 'Room not found.', null);
    }
    const token = parseBearerToken(request.headers.get('Authorization'));
    if (token === null || byteLength(token) > P2P_LIMITS.maxTokenBytes) {
      return errorResponse(401, 'unauthorized', 'A valid room member token is required.', null);
    }
    const tokenHash = await sha256Hex(token);
    const role = engine.authenticate(tokenHash);
    if (role === null) {
      return errorResponse(401, 'unauthorized', 'A valid room member token is required.', null);
    }
    const now = Date.now();
    const result = engine.httpCancel(role, now);
    if (result.actions.length > 0) this.execute(result.actions);
    if (result.purge) {
      await this.purge();
      await this.reschedule();
    } else if (result.changed) {
      await this.persist(engine, true);
      await this.reschedule();
    }
    return jsonResponse(result.status, result.body, null);
  }

  async handleWsFetch(request, roomId) {
    const origin = request.headers.get('Origin');
    const allowlist = parseAllowedOrigins(this.env?.ALLOWED_ORIGINS);
    if (allowlist === null) {
      return errorResponse(503, 'p2p_not_configured', 'ALLOWED_ORIGINS must be a valid allowlist.', null);
    }
    if (!isWebSocketUpgrade(request)) {
      return errorResponse(426, 'upgrade_required', 'This endpoint requires a WebSocket upgrade.', origin !== null && allowlist.has(origin) ? origin : null);
    }
    if (origin !== null && !allowlist.has(origin)) {
      return errorResponse(403, 'origin_not_allowed', 'Origin is not allowed.', null);
    }
    const engine = await this.load();
    if (engine === null || engine.record.roomId !== roomId) {
      return errorResponse(404, 'not_found', 'Room not found.', null);
    }
    const now = Date.now();
    const tick = engine.tick(now);
    if (tick.purge) {
      await this.purge();
      await this.reschedule();
      return errorResponse(404, 'not_found', 'Room not found.', null);
    }
    if (tick.changed) await this.persist(engine, true);
    if (tick.actions.length > 0) this.execute(tick.actions);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    attachmentSet(pair[1], {
      role: null,
      authDeadline: now + P2P_AUTH_TIMEOUT_MS,
      windowStart: 0,
      windowCount: 0,
    });
    await this.reschedule();
    if (tick.transitioned) await this.reschedule();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // ------------------------------------------------------------ WebSocket

  async webSocketMessage(ws, message) {
    return this.enqueue(() => this.onMessage(ws, message));
  }

  async onMessage(ws, message) {
    const engine = await this.load();
    if (engine === null) {
      try {
        ws.close(1000, 'room closed');
      } catch {
        // ignore
      }
      return;
    }
    let att = attachmentOf(ws);
    if (!isPlainObject(att)) att = { role: null, authDeadline: Date.now() + P2P_AUTH_TIMEOUT_MS, windowStart: 0, windowCount: 0 };
    const now = Date.now();
    if (att.role === null && typeof att.authDeadline === 'number' && att.authDeadline > 0 && now > att.authDeadline + 50) {
      this.executeForConnection([{ type: 'send', to: 'self', message: { type: 'error', code: 'auth_timeout', message: 'Authentication timed out.' } }, { type: 'close', to: 'self', code: 1008, reason: 'authentication timeout' }], ws);
      return;
    }
    if (typeof message !== 'string') {
      this.executeForConnection([{ type: 'send', to: 'self', message: { type: 'error', code: 'invalid_message', message: 'Only text frames are supported.' } }, { type: 'close', to: 'self', code: 1003, reason: 'unsupported data' }], ws);
      return;
    }
    const pending = att.role === null;
    const conn = { role: att.role, windowStart: att.windowStart, windowCount: att.windowCount };
    const result = await engine.handleClientText(conn, message, now);
    // Persist updated counters and, on successful auth, the role attachment.
    att.role = conn.role;
    att.windowStart = conn.windowStart;
    att.windowCount = conn.windowCount;
    if (pending && result.authRole) {
      // Replace any previous live socket for the same member.
      for (const other of this.allSockets()) {
        if (other === ws) continue;
        if (roleOf(other) === result.authRole && socketOpen(other)) {
          try {
            other.close(CLOSE_REPLACED, 'replaced');
          } catch {
            // ignore
          }
        }
      }
      att.authDeadline = 0;
    }
    attachmentSet(ws, att);
    if (result.purge) {
      await this.purge();
      await this.reschedule();
      try {
        ws.close(1000, 'room closed');
      } catch {
        // ignore
      }
      return;
    }
    if (result.actions.length > 0) this.executeForConnection(result.actions, ws);
    if (result.changed) {
      await this.persist(engine, true);
      await this.reschedule();
    } else if (pending && result.authRole) {
      await this.reschedule();
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    return this.enqueue(() => this.onClose(ws));
  }

  async onClose(ws) {
    const att = attachmentOf(ws);
    const role = isPlainObject(att) && typeof att.role === 'string' ? att.role : null;
    try {
      if (typeof ws.close === 'function') ws.close(1000, 'closed');
    } catch {
      // already closed
    }
    if (role === null) {
      await this.reschedule();
      return;
    }
    // If another live socket for the same role exists, this close belongs to a
    // replaced/unattached socket and must not start the reconnect grace window.
    for (const other of this.allSockets()) {
      if (other === ws) continue;
      if (roleOf(other) === role && socketOpen(other)) return;
    }
    const engine = await this.load();
    if (engine === null) return;
    const now = Date.now();
    const result = engine.handleDisconnect(role, now);
    if (result.actions.length > 0) this.executeForConnection(result.actions, null);
    if (result.purge) {
      await this.purge();
      await this.reschedule();
      return;
    }
    if (result.changed) await this.persist(engine, true);
    await this.reschedule();
  }

  async webSocketError(ws, error) {
    return this.enqueue(() => this.onClose(ws));
  }

  async alarm() {
    return this.enqueue(() => this.onAlarm());
  }

  async onAlarm() {
    const now = Date.now();
    // Close connections that failed to authenticate within the deadline.
    for (const ws of this.allSockets()) {
      const att = attachmentOf(ws);
      if (isPlainObject(att) && att.role === null && typeof att.authDeadline === 'number'
        && att.authDeadline > 0 && att.authDeadline <= now) {
        try {
          ws.send(JSON.stringify({ type: 'error', code: 'auth_timeout', message: 'Authentication timed out.' }));
        } catch {
          // ignore
        }
        try {
          ws.close(1008, 'authentication timeout');
        } catch {
          // ignore
        }
      }
    }
    const engine = await this.load();
    if (engine === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const result = engine.tick(now);
    if (result.actions.length > 0) this.execute(result.actions);
    if (result.purge) {
      await this.purge();
      await this.reschedule();
      return;
    }
    if (result.changed) await this.persist(engine, true);
    await this.reschedule();
  }
}
