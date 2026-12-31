// Node/Fly single-process in-memory room store. Implements the same room
// contract as the Cloudflare Durable Object adapter without persistence:
// rooms live only in this process and are lost on restart. Single instance only.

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
import { jsonResponse } from './http.js';
import { NodeWebSocket } from './ws-node.js';

function rawHttpError(socket, status, code, message) {
  const body = JSON.stringify({ error: { code, message } });
  const text = {
    400: 'Bad Request',
    403: 'Forbidden',
    404: 'Not Found',
    426: 'Upgrade Required',
    503: 'Service Unavailable',
  }[status] ?? 'Error';
  const head = [
    `HTTP/1.1 ${status} ${text}`,
    'Content-Type: application/json; charset=utf-8',
    'Cache-Control: no-store',
    'Connection: close',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    '',
  ].join('\r\n');
  try {
    socket.end(head + body);
  } catch {
    // ignore
  }
}

export class MemoryP2PRooms {
  constructor({ env = {}, now = Date.now } = {}) {
    this.env = env;
    this.config = resolveP2PConfig(env);
    this.now = now;
    this.rooms = new Map();
    this.disposed = false;
  }

  // ------------------------------------------------------------ helpers

  _newEntry(record) {
    const entry = { engine: null, sockets: { host: null, guest: null }, timer: null, roomId: record.roomId };
    entry.engine = new RoomEngine(record, this.config, (role) => {
      const conn = entry.sockets[role];
      return Boolean(conn && conn.ws && conn.ws.open && !conn.replaced);
    });
    this.rooms.set(record.roomId, entry);
    return entry;
  }

  _schedule(entry) {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (this.disposed) return;
    const deadline = entry.engine.nextDeadline();
    if (deadline === null) return;
    const delay = Math.max(1, deadline - this.now());
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this._onTimer(entry);
    }, delay);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  _purge(entry) {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.rooms.delete(entry.roomId);
    for (const role of ['host', 'guest']) {
      const conn = entry.sockets[role];
      const ws = conn ? conn.ws : null;
      entry.sockets[role] = null;
      if (ws && ws.open) {
        try {
          ws.close(1000, 'room closed');
        } catch {
          // ignore
        }
      }
    }
  }

  // `self` is the originating connection wrapper ({ ws, replaced, ... }).
  _execute(entry, actions, self) {
    for (const action of actions) {
      if (!action) continue;
      let targets;
      if (action.to === 'self') targets = self ? [self] : [];
      else if (action.to === 'both') targets = [entry.sockets.host, entry.sockets.guest];
      else if (action.to === 'host' || action.to === 'guest') targets = [entry.sockets[action.to]];
      else targets = [];
      for (const conn of targets) {
        if (!conn || conn.replaced) continue;
        const ws = conn.ws;
        if (!ws || !ws.open) continue;
        try {
          if (action.type === 'send') ws.sendText(JSON.stringify(action.message));
          else if (action.type === 'close') ws.close(action.code, action.reason);
        } catch {
          // socket gone
        }
      }
    }
  }

  _onTimer(entry) {
    if (this.disposed || this.rooms.get(entry.roomId) !== entry) return;
    const result = entry.engine.tick(this.now());
    if (result.actions.length > 0) this._execute(entry, result.actions, null);
    if (result.purge) {
      this._purge(entry);
      return;
    }
    this._schedule(entry);
  }

  // --------------------------------------------------- room-object emulation

  /**
   * Returns a DurableObjectNamespace-shaped object backed by this memory store
   * so the Worker entry point (src/index.js) runs unmodified on Node.
   */
  namespace() {
    return {
      idFromName: (name) => ({ name: String(name) }),
      get: (id) => ({
        fetch: (input, init) => this.fetchRoom(id.name, input, init),
      }),
    };
  }

  async fetchRoom(roomId, input, init) {
    let url;
    let method;
    let headers;
    let bodyText;
    if (typeof input === 'string') {
      url = input;
      method = init?.method ?? 'GET';
      headers = new Headers(init?.headers ?? {});
      bodyText = init?.body ?? null;
    } else {
      url = input.url;
      method = init?.method ?? input.method ?? 'GET';
      headers = new Headers(init?.headers ?? input.headers ?? {});
      bodyText = init?.body ?? null;
      if (bodyText === null && input.body !== null && typeof input.text === 'function') {
        bodyText = await input.clone().text();
      }
    }
    if (bodyText !== null && typeof bodyText !== 'string') bodyText = String(bodyText);
    const path = new URL(url).pathname;
    if (path === '/internal/create' && method === 'POST') return this._handleCreate(bodyText);
    const parts = path.split('/');
    const pathRoom = parts.length === 6 ? parts[4] : null;
    if (parts[1] === 'v1' && parts[2] === 'p2p' && parts[3] === 'rooms' && isValidRoomId(pathRoom) && pathRoom === roomId) {
      if (parts[5] === 'join' && method === 'POST') return this._handleJoin(roomId, bodyText);
      if (parts[5] === 'cancel' && method === 'POST') return this._handleCancel(roomId, headers);
      if (parts[5] === 'ws') return jsonResponse(426, { error: { code: 'upgrade_required', message: 'WebSocket upgrades are handled by the Node adapter.' } }, null);
    }
    return jsonResponse(404, { error: { code: 'not_found', message: 'Not found.' } }, null);
  }

  _handleCreate(bodyText) {
    let payload;
    try {
      payload = JSON.parse(bodyText ?? '');
    } catch {
      return jsonResponse(400, { error: { code: 'invalid_request', message: 'Invalid create payload.' } }, null);
    }
    if (!isPlainObject(payload) || !isValidRoomId(payload.roomId)
      || typeof payload.inviteHash !== 'string' || typeof payload.hostTokenHash !== 'string'
      || payload.inviteHash.length !== 64 || payload.hostTokenHash.length !== 64) {
      return jsonResponse(400, { error: { code: 'invalid_request', message: 'Invalid create payload.' } }, null);
    }
    const existing = this.rooms.get(payload.roomId);
    if (existing) this._purge(existing);
    const now = this.now();
    const record = createRoomRecord({
      roomId: payload.roomId,
      inviteHash: payload.inviteHash,
      hostTokenHash: payload.hostTokenHash,
      now,
      config: this.config,
    });
    const entry = this._newEntry(record);
    this._schedule(entry);
    return jsonResponse(200, {
      inviteExpiresAt: record.inviteExpiresAt,
      expiresAt: record.expiresAt,
      serverNow: now,
    }, null);
  }

  async _handleJoin(roomId, bodyText) {
    let payload;
    try {
      payload = JSON.parse(bodyText ?? '');
    } catch {
      return jsonResponse(400, { error: { code: 'invalid_request', message: 'Request body must be valid JSON.' } }, null);
    }
    if (!isPlainObject(payload) || typeof payload.inviteCode !== 'string') {
      return jsonResponse(400, { error: { code: 'invalid_request', message: 'Request body must include an inviteCode string.' } }, null);
    }
    const entry = this.rooms.get(roomId);
    if (!entry) return jsonResponse(403, inviteInvalidBody(), null);
    if (byteLength(payload.inviteCode) > P2P_LIMITS.maxInviteCodeBytes) return jsonResponse(403, inviteInvalidBody(), null);
    const guestToken = payload.guestToken;
    if (typeof guestToken !== 'string' || guestToken.length === 0) {
      return jsonResponse(400, { error: { code: 'invalid_request', message: 'Request body must include a guestToken string.' } }, null);
    }
    const now = this.now();
    const inviteHash = await sha256Hex(payload.inviteCode);
    const guestTokenHash = await sha256Hex(guestToken);
    const result = entry.engine.attemptJoin(inviteHash, guestTokenHash, now);
    if (result.actions.length > 0) this._execute(entry, result.actions, null);
    if (result.purge) {
      this._purge(entry);
    } else if (result.changed) {
      if (this.rooms.get(roomId) === entry) this._schedule(entry);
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

  async _handleCancel(roomId, headers) {
    const entry = this.rooms.get(roomId);
    if (!entry) return jsonResponse(404, { error: { code: 'not_found', message: 'Room not found.' } }, null);
    const token = parseBearerToken(headers.get('Authorization'));
    if (token === null || byteLength(token) > P2P_LIMITS.maxTokenBytes) {
      return jsonResponse(401, { error: { code: 'unauthorized', message: 'A valid room member token is required.' } }, null);
    }
    const tokenHash = await sha256Hex(token);
    const role = entry.engine.authenticate(tokenHash);
    if (role === null) {
      return jsonResponse(401, { error: { code: 'unauthorized', message: 'A valid room member token is required.' } }, null);
    }
    const now = this.now();
    const result = entry.engine.httpCancel(role, now);
    if (result.actions.length > 0) this._execute(entry, result.actions, null);
    if (result.purge) {
      this._purge(entry);
    } else if (result.changed) {
      this._schedule(entry);
    }
    return jsonResponse(result.status, result.body, null);
  }

  // --------------------------------------------------------- WebSocket attach

  /**
   * Accept an upgraded socket for `roomId`. `req` is the raw node request,
   * already validated for method/Origin/allowlist by the caller. Returns the
   * NodeWebSocket or null (an HTTP error was written to the socket).
   */
  connect(roomId, req, socket, head) {
    const allowlist = parseAllowedOrigins(this.env?.ALLOWED_ORIGINS);
    if (allowlist === null) {
      rawHttpError(socket, 503, 'p2p_not_configured', 'ALLOWED_ORIGINS must be a valid allowlist.');
      return null;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowlist.has(origin)) {
      rawHttpError(socket, 403, 'origin_not_allowed', 'Origin is not allowed.');
      return null;
    }
    const entry = this.rooms.get(roomId);
    if (!entry) {
      rawHttpError(socket, 404, 'not_found', 'Room not found.');
      return null;
    }
    const now = this.now();
    const result = entry.engine.tick(now);
    if (result.purge) {
      this._purge(entry);
      rawHttpError(socket, 404, 'not_found', 'Room not found.');
      return null;
    }
    if (result.actions.length > 0) this._execute(entry, result.actions, null);
    if (result.changed) this._schedule(entry);

    const conn = {
      ws: null,
      role: null,
      replaced: false,
      windowStart: 0,
      windowCount: 0,
      queue: Promise.resolve(),
      authTimer: null,
      entry,
      closed: false,
    };
    const ws = NodeWebSocket.accept(req, socket, head, {
      onText: (text) => this._onText(conn, text),
      onClose: () => this._onClose(conn),
    });
    if (ws === null) return null;
    conn.ws = ws;
    conn.authTimer = setTimeout(() => {
      conn.authTimer = null;
      this._enqueue(conn, async () => {
        if (conn.role !== null) return;
        if (ws.open) {
          ws.sendText(JSON.stringify({ type: 'error', code: 'auth_timeout', message: 'Authentication timed out.' }));
          ws.close(1008, 'authentication timeout');
        }
      });
    }, P2P_AUTH_TIMEOUT_MS);
    if (typeof conn.authTimer.unref === 'function') conn.authTimer.unref();
    return ws;
  }

  _enqueue(conn, task) {
    conn.queue = conn.queue
      .then(task)
      .catch(() => {});
    return conn.queue;
  }

  _onText(conn, text) {
    if (conn.replaced || this.disposed) return;
    this._enqueue(conn, async () => {
      if (conn.closed || conn.replaced) return;
      const entry = conn.entry;
      if (this.rooms.get(entry.roomId) !== entry) {
        if (conn.ws.open) conn.ws.close(1000, 'room closed');
        return;
      }
      const now = this.now();
      const pending = conn.role === null;
      const result = await entry.engine.handleClientText(conn, text, now);
      if (pending && result.authRole) {
        if (conn.authTimer !== null) {
          clearTimeout(conn.authTimer);
          conn.authTimer = null;
        }
        const previous = entry.sockets[result.authRole];
        if (previous && previous !== conn) {
          previous.replaced = true;
          try {
            previous.ws.close(4001, 'replaced');
          } catch {
            // ignore
          }
        }
        entry.sockets[result.authRole] = conn;
      }
      if (result.purge) {
        this._execute(entry, result.actions, conn);
        this._purge(entry);
        return;
      }
      if (result.actions.length > 0) this._execute(entry, result.actions, conn);
      if (result.changed) this._schedule(entry);
    });
  }

  _onClose(conn) {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.authTimer !== null) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }
    if (conn.replaced || this.disposed) return;
    this._enqueue(conn, async () => {
      const entry = conn.entry;
      if (conn.role === null || entry.sockets[conn.role] !== conn) return;
      entry.sockets[conn.role] = null;
      if (this.rooms.get(entry.roomId) !== entry) return;
      const result = entry.engine.handleDisconnect(conn.role, this.now());
      if (result.actions.length > 0) this._execute(entry, result.actions, null);
      if (result.purge) {
        this._purge(entry);
        return;
      }
      if (result.changed) this._schedule(entry);
    });
  }

  /** Close all sockets and clear all timers. */
  dispose() {
    this.disposed = true;
    for (const entry of Array.from(this.rooms.values())) this._purge(entry);
    this.rooms.clear();
  }
}
