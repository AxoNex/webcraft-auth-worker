// WebCraft P2P LAN-room signaling protocol engine.
//
// Pure, dependency-free state machine shared by the Cloudflare Durable Object
// adapter (src/room-do.js) and the Node in-memory adapter (src/p2p-memory.js).
// It performs no I/O and writes no logs. Every method mutates `record` and
// returns transport actions for the adapter to execute:
//
//   { type: 'send',  to: 'self'|'host'|'guest'|'both', message: object }
//   { type: 'close', to: 'self'|'host'|'guest'|'both', code: number, reason: string }
//
// Adapters persist `record` whenever `changed` is true, delete it when `purge`
// is true, and schedule their timer/alarm using `nextDeadline()`.

export const P2P_VERSION = 1;
export const P2P_ROLE_HOST = 'host';
export const P2P_ROLE_GUEST = 'guest';

export const P2P_LIMITS = Object.freeze({
  maxWsMessageBytes: 48 * 1024,
  maxSdpBytes: 32 * 1024,
  maxCandidateBytes: 4 * 1024,
  maxStrategyBytes: 128,
  maxNatBytes: 8 * 1024,
  maxReasonBytes: 256,
  maxCandidateTypeBytes: 64,
  maxSdpMidBytes: 256,
  maxUsernameFragmentBytes: 256,
  maxTokenBytes: 512,
  maxInviteCodeBytes: 256,
  maxHttpBodyBytes: 4 * 1024,
  maxRound: 1_000_000,
  maxFailedJoins: 10,
  joinBlockMs: 60_000,
  maxMessagesPerWindow: 300,
  messageWindowMs: 10_000,
});

export const P2P_DEFAULTS = Object.freeze({
  inviteTtlMs: 120_000,
  sessionTtlMs: 90_000,
  reconnectGraceMs: 10_000,
  tombstoneTtlMs: 300_000,
});

const CLAMPS = Object.freeze({
  inviteTtlMs: [100, 3_600_000],
  sessionTtlMs: [100, 86_400_000],
  reconnectGraceMs: [0, 60_000],
  tombstoneTtlMs: [100, 3_600_000],
});

function resolveDuration(raw, fallback, [min, max]) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return fallback;
  const value = Number(text);
  if (!Number.isSafeInteger(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

/** Resolve P2P_* durations from env. Invalid values use the default; values are clamped. */
export function resolveP2PConfig(env) {
  return {
    inviteTtlMs: resolveDuration(env?.P2P_INVITE_TTL_MS, P2P_DEFAULTS.inviteTtlMs, CLAMPS.inviteTtlMs),
    sessionTtlMs: resolveDuration(env?.P2P_SESSION_TTL_MS, P2P_DEFAULTS.sessionTtlMs, CLAMPS.sessionTtlMs),
    reconnectGraceMs: resolveDuration(env?.P2P_RECONNECT_GRACE_MS, P2P_DEFAULTS.reconnectGraceMs, CLAMPS.reconnectGraceMs),
    tombstoneTtlMs: resolveDuration(env?.P2P_TOMBSTONE_TTL_MS, P2P_DEFAULTS.tombstoneTtlMs, CLAMPS.tombstoneTtlMs),
  };
}

export const P2P_AUTH_TIMEOUT_MS = 5_000;

const UTF8 = new TextEncoder();
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;
export const ROOM_CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const ROOM_CODE_LENGTH = 10;
const ROOM_ROUTE_PREFIX = 'w';
const ROOM_ROUTE_PART_LENGTH = 5;
const ROOM_CODE_RE = /^[0-9A-Z]{10}$/;

export function byteLength(value) {
  return UTF8.encode(value).byteLength;
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Optional advisory NAT metadata (`nat`). Validated as a bounded plain JSON
 * object and forwarded unchanged; `undefined`/`null` means "absent". Anything
 * else (wrong type, oversized, non-serializable) is rejected by the caller.
 */
function normalizeNat(value) {
  if (value === undefined || value === null) return { ok: true, present: false };
  if (!isPlainObject(value)) return { ok: false };
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    return { ok: false };
  }
  if (typeof json !== 'string' || byteLength(json) > P2P_LIMITS.maxNatBytes) return { ok: false };
  return { ok: true, present: true, value };
}

function validStrategy(value) {
  return typeof value === 'string' && value.length > 0 && byteLength(value) <= P2P_LIMITS.maxStrategyBytes;
}

export function isValidRoomId(roomId) {
  return typeof roomId === 'string' && ROOM_ID_PATTERN.test(roomId);
}

/**
 * Exact lookup for the P2P signaling routes. Returns null for every other path
 * (including look-alikes, trailing slashes, and malformed room ids).
 */
export function matchP2PRoute(pathname) {
  if (typeof pathname !== 'string') return null;
  const parts = pathname.split('/');
  if (parts.length === 4 && parts[0] === '' && parts[1] === 'v1' && parts[2] === 'p2p' && parts[3] === 'rooms') {
    return { action: 'create', method: 'POST' };
  }
  if (parts.length === 6 && parts[0] === '' && parts[1] === 'v1' && parts[2] === 'p2p' && parts[3] === 'rooms') {
    const roomId = parts[4];
    if (!ROOM_ID_PATTERN.test(roomId)) return null;
    if (parts[5] === 'join') return { action: 'join', method: 'POST', roomId };
    if (parts[5] === 'cancel') return { action: 'cancel', method: 'POST', roomId };
    if (parts[5] === 'ws') return { action: 'ws', method: 'GET', roomId };
  }
  return null;
}

/**
 * A room code is ten uppercase base-36 characters. Its first five characters
 * select the Durable Object / room route; only the full code is the invite
 * credential and only its SHA-256 hash is stored. The literal prefix keeps
 * room ids inside the same URL-safe shape as member tokens without putting
 * the whole invite in a URL.
 */
export function roomIdForInviteCode(inviteCode) {
  if (typeof inviteCode !== 'string' || !ROOM_CODE_RE.test(inviteCode)) return null;
  return ROOM_ROUTE_PREFIX + inviteCode.slice(0, ROOM_ROUTE_PART_LENGTH);
}

export function randomInviteCode() {
  // 252 = 36 * 7; rejecting bytes >= 252 removes modulo bias without bias
  // toward any alphanumeric character. Always produce exactly ten characters.
  let code = '';
  while (code.length < ROOM_CODE_LENGTH) {
    const bytes = new Uint8Array(ROOM_CODE_LENGTH);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= 252) continue;
      code += ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length];
      if (code.length === ROOM_CODE_LENGTH) break;
    }
  }
  return code;
}

export function randomToken(byteCount) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', UTF8.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let index = 0; index < bytes.length; index += 1) hex += bytes[index].toString(16).padStart(2, '0');
  return hex;
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return diff === 0;
}

/** Parse "Authorization: Bearer <token>". Returns the token or null. */
export function parseBearerToken(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const match = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]+)[ \t]*$/i.exec(headerValue);
  return match === null ? null : match[1];
}

export const INVITE_INVALID_MESSAGE = 'Invite is not available.';

export function inviteInvalidBody() {
  return { error: { code: 'invite_invalid', message: INVITE_INVALID_MESSAGE } };
}

/** Build the durable room record. Only hashes of the invite code and member tokens are stored. */
export function createRoomRecord({ roomId, inviteHash, hostTokenHash, now, config }) {
  const inviteExpiresAt = now + config.inviteTtlMs;
  return {
    v: 1,
    roomId,
    createdAt: now,
    inviteHash,
    inviteExpiresAt,
    expiresAt: inviteExpiresAt,
    state: 'waiting',
    tokens: { host: hostTokenHash, guest: null },
    joinedAt: null,
    paired: false,
    round: 0,
    offer: null,
    answer: null,
    terminal: null,
    purgeAt: null,
    offline: { host: null, guest: null },
    failedJoins: 0,
    joinBlockedUntil: 0,
  };
}

function otherRole(role) {
  return role === P2P_ROLE_HOST ? P2P_ROLE_GUEST : P2P_ROLE_HOST;
}

function sendSelfError(code, message) {
  return { type: 'send', to: 'self', message: { type: 'error', code, message } };
}

function closeSelf(code, reason) {
  return { type: 'close', to: 'self', code, reason };
}

const ROOM_CLOSED_CLOSE_REASON = 'room closed';

export class RoomEngine {
  /**
   * @param {object} record durable room record
   * @param {object} config resolved P2P config
   * @param {(role: string) => boolean} isConnected whether a member currently has an open socket
   */
  constructor(record, config, isConnected = () => false) {
    this.record = record;
    this.config = config;
    this.isConnected = isConnected;
  }

  terminalMessage() {
    const terminal = this.record.terminal;
    const message = { type: 'room-closed', reason: terminal.reason };
    if (terminal.by) message.by = terminal.by;
    if (terminal.round !== undefined && terminal.round !== null) message.round = terminal.round;
    return message;
  }

  terminalBody() {
    const terminal = this.record.terminal;
    const body = { state: terminal.reason };
    if (terminal.by) body.by = terminal.by;
    if (terminal.round !== undefined && terminal.round !== null) body.round = terminal.round;
    return body;
  }

  /** Earliest absolute deadline the adapter must wake up for, or null. */
  nextDeadline() {
    const record = this.record;
    if (record.terminal) return record.purgeAt ?? null;
    let next = null;
    const consider = (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      if (next === null || value < next) next = value;
    };
    if (record.state === 'waiting') {
      consider(record.inviteExpiresAt);
      consider(record.offline.host?.graceUntil ?? null);
      consider(record.offline.guest?.graceUntil ?? null);
    } else if (record.state === 'open') {
      consider(record.expiresAt);
      consider(record.offline.host?.graceUntil ?? null);
      consider(record.offline.guest?.graceUntil ?? null);
    }
    return next;
  }

  _finish(reason, extra, now) {
    const record = this.record;
    if (record.terminal) return { actions: [], changed: false, purge: false, transitioned: false };
    record.state = 'closed';
    record.terminal = { reason, at: now, ...extra };
    record.purgeAt = now + this.config.tombstoneTtlMs;
    // Signaling data is ephemeral: drop it as soon as the room becomes terminal.
    record.offer = null;
    record.answer = null;
    record.round = 0;
    record.offline = { host: null, guest: null };
    record.inviteHash = null;
    record.paired = false;
    const message = this.terminalMessage();
    return {
      actions: [
        { type: 'send', to: 'both', message },
        { type: 'close', to: 'both', code: 1000, reason: ROOM_CLOSED_CLOSE_REASON },
      ],
      changed: true,
      purge: false,
      transitioned: true,
    };
  }

  /**
   * Apply authoritative server deadlines: invite expiry while waiting, session
   * expiry once joined, reconnect grace expiry for an offline member, and the
   * post-terminal tombstone purge. Returns actions, whether state changed, and
   * whether the room record should be deleted now.
   */
  tick(now) {
    const record = this.record;
    if (record.terminal) {
      if (record.purgeAt !== null && now >= record.purgeAt) {
        return { actions: [], changed: false, purge: true, transitioned: false };
      }
      return { actions: [], changed: false, purge: false, transitioned: false };
    }
    const deadlines = [];
    if (record.state === 'waiting') {
      deadlines.push({ at: record.inviteExpiresAt, reason: 'expired', priority: 0 });
      for (const role of [P2P_ROLE_HOST, P2P_ROLE_GUEST]) {
        const offline = record.offline[role];
        if (offline) deadlines.push({ at: offline.graceUntil, reason: 'peer-left', priority: 1 });
      }
    } else if (record.state === 'open') {
      deadlines.push({ at: record.expiresAt, reason: 'timed-out', priority: 0 });
      for (const role of [P2P_ROLE_HOST, P2P_ROLE_GUEST]) {
        const offline = record.offline[role];
        if (offline) deadlines.push({ at: offline.graceUntil, reason: 'peer-left', priority: 1 });
      }
    }
    deadlines.sort((a, b) => a.at - b.at || a.priority - b.priority);
    if (deadlines.length === 0 || deadlines[0].at > now) {
      return { actions: [], changed: false, purge: false, transitioned: false };
    }
    return this._finish(deadlines[0].reason, {}, now);
  }

  /** Verify a member token hash. Returns 'host', 'guest', or null. */
  authenticate(tokenHash) {
    const tokens = this.record.tokens;
    if (constantTimeEqual(tokenHash, tokens.host)) return P2P_ROLE_HOST;
    if (typeof tokens.guest === 'string' && constantTimeEqual(tokenHash, tokens.guest)) return P2P_ROLE_GUEST;
    return null;
  }

  /**
   * Attempt to redeem the invite. `inviteHash` and `guestTokenHash` are SHA-256
   * hex digests. On failure the caller must respond with the uniform
   * invite_invalid error (or 429 too_many_attempts while throttled).
   */
  attemptJoin(inviteHash, guestTokenHash, now) {
    const record = this.record;
    const tickResult = this.tick(now);
    if (tickResult.purge) return { ok: false, ...inviteInvalidBody(), actions: [], changed: tickResult.changed, purge: true };
    if (record.terminal) {
      return { ok: false, ...inviteInvalidBody(), actions: tickResult.actions, changed: tickResult.changed, purge: false, transitioned: tickResult.transitioned };
    }
    if (record.joinBlockedUntil && now < record.joinBlockedUntil) {
      const retryAfter = Math.max(1, Math.ceil((record.joinBlockedUntil - now) / 1000));
      return {
        ok: false,
        error: { code: 'too_many_attempts', message: 'Too many join attempts.' },
        status: 429,
        headers: { 'Retry-After': String(retryAfter) },
        actions: tickResult.actions,
        changed: tickResult.changed,
        purge: false,
      };
    }
    if (record.state !== 'waiting' || record.tokens.guest !== null) {
      // Single-use: a joined room never accepts the invite again.
      return { ok: false, ...inviteInvalidBody(), actions: tickResult.actions, changed: tickResult.changed, purge: false };
    }
    if (!constantTimeEqual(inviteHash, record.inviteHash)) {
      record.failedJoins += 1;
      if (record.failedJoins >= P2P_LIMITS.maxFailedJoins) {
        record.failedJoins = 0;
        record.joinBlockedUntil = now + P2P_LIMITS.joinBlockMs;
      }
      return { ok: false, ...inviteInvalidBody(), actions: tickResult.actions, changed: true, purge: false };
    }
    record.tokens.guest = guestTokenHash;
    record.state = 'open';
    record.joinedAt = now;
    record.expiresAt = now + this.config.sessionTtlMs;
    record.failedJoins = 0;
    record.joinBlockedUntil = 0;
    return { ok: true, expiresAt: record.expiresAt, actions: tickResult.actions, changed: true, purge: false };
  }

  /**
   * Called by the adapter after a socket successfully authenticated as `role`
   * and was registered as that role's live connection. Produces ready and
   * peer presence messages, or the terminal notification for a closed room.
   */
  welcome(role, now) {
    const tickResult = this.tick(now);
    if (tickResult.purge) return { actions: tickResult.actions, changed: tickResult.changed, purge: true };
    const ready = {
      type: 'ready',
      role,
      state: this.record.state,
      round: this.record.round,
      expiresAt: this.record.expiresAt,
    };
    if (this.record.terminal) {
      const actions = [{ type: 'send', to: 'self', message: ready }, ...tickResult.actions];
      if (!tickResult.transitioned) {
        actions.push({ type: 'send', to: 'both', message: this.terminalMessage() });
        actions.push({ type: 'close', to: 'both', code: 1000, reason: ROOM_CLOSED_CLOSE_REASON });
      }
      return { actions, changed: tickResult.changed, purge: false };
    }
    const actions = [{ type: 'send', to: 'self', message: ready }];
    let changed = tickResult.changed;
    const other = otherRole(role);
    const wasOffline = this.record.offline[role] !== null;
    if (wasOffline) {
      this.record.offline[role] = null;
      changed = true;
    }
    if (this.record.state === 'open') {
      if (this.isConnected(other)) {
        if (!this.record.paired) {
          this.record.paired = true;
          changed = true;
          actions.push({ type: 'send', to: 'host', message: { type: 'peer-joined' } });
        }
        if (wasOffline) actions.push({ type: 'send', to: other, message: { type: 'peer-online' } });
      } else if (this.record.offline[other] !== null) {
        actions.push({ type: 'send', to: 'self', message: { type: 'peer-offline' } });
      }
    }
    return { actions, changed, purge: false };
  }

  /** Socket loss: never a manual cancel. Starts the reconnect grace window. */
  handleDisconnect(role, now) {
    const tickResult = this.tick(now);
    if (tickResult.purge) return { actions: tickResult.actions, changed: tickResult.changed, purge: true };
    if (this.record.terminal) {
      return { actions: tickResult.actions, changed: tickResult.changed, purge: false };
    }
    if (this.record.offline[role] !== null) {
      // Duplicate close for the same offline member must not extend the grace window.
      return { actions: tickResult.actions, changed: tickResult.changed, purge: false };
    }
    if (this.config.reconnectGraceMs <= 0) {
      return this._finish('peer-left', {}, now);
    }
    this.record.offline[role] = { since: now, graceUntil: now + this.config.reconnectGraceMs };
    const actions = [...tickResult.actions];
    if (this.record.state === 'open') {
      actions.push({ type: 'send', to: otherRole(role), message: { type: 'peer-offline' } });
    }
    return { actions, changed: true, purge: false };
  }

  _signalError(message) {
    return { actions: [sendSelfError('invalid_signal', message)], changed: false, purge: false };
  }

  _peerOfflineError() {
    return { actions: [sendSelfError('peer_offline', 'The peer is not connected.')], changed: false, purge: false };
  }

  /** Validate and relay one inner signal object from an authenticated role. */
  handleSignal(role, inner, now) {
    const tickResult = this.tick(now);
    if (tickResult.transitioned || this.record.terminal) {
      return { actions: tickResult.actions, changed: tickResult.changed, purge: tickResult.purge };
    }
    const record = this.record;
    if (!isPlainObject(inner)) return this._signalError('Signal data must be an object.');
    const other = otherRole(role);

    const forward = (data) => {
      if (!this.isConnected(other)) return this._peerOfflineError();
      return {
        actions: [{ type: 'send', to: other, message: { type: 'signal', from: role, data } }],
        changed: false,
        purge: false,
      };
    };

    if (inner.type === 'offer') {
      if (role !== P2P_ROLE_HOST) return this._signalError('Only the host may send an offer.');
      if (!Number.isInteger(inner.round) || inner.round < 1 || inner.round > P2P_LIMITS.maxRound) {
        return this._signalError('Offer round must be an integer between 1 and 1000000.');
      }
      if (record.round === 0 ? inner.round !== 1 : inner.round <= record.round) {
        return this._signalError('Offer round must be 1 for the first offer and strictly increase afterwards.');
      }
      if (record.state !== 'open') return this._signalError('The guest has not joined.');
      if (typeof inner.sdp !== 'string' || inner.sdp.length === 0 || byteLength(inner.sdp) > P2P_LIMITS.maxSdpBytes) {
        return this._signalError('Offer SDP must be a non-empty string within the size limit.');
      }
      if (!validStrategy(inner.strategy)) {
        return this._signalError('Offer strategy must be a non-empty string within the size limit.');
      }
      const offerNat = normalizeNat(inner.nat);
      if (!offerNat.ok) return this._signalError('Offer nat metadata must be a plain object within the size limit.');
      if (!this.isConnected(other)) return this._peerOfflineError();
      record.round = inner.round;
      record.offer = { round: inner.round, sdp: inner.sdp, strategy: inner.strategy };
      if (offerNat.present) record.offer.nat = offerNat.value;
      record.answer = null;
      const offerData = { type: 'offer', round: inner.round, sdp: inner.sdp, strategy: inner.strategy };
      if (offerNat.present) offerData.nat = offerNat.value;
      return {
        actions: [{
          type: 'send',
          to: other,
          message: { type: 'signal', from: role, data: offerData },
        }],
        changed: true,
        purge: false,
      };
    }

    if (inner.type === 'answer') {
      if (role !== P2P_ROLE_GUEST) return this._signalError('Only the guest may send an answer.');
      if (!Number.isInteger(inner.round) || inner.round !== record.round || record.round < 1 || record.offer === null) {
        return this._signalError('Answer round does not match the current round.');
      }
      if (record.answer !== null) return this._signalError('The current round has already been answered.');
      if (typeof inner.sdp !== 'string' || inner.sdp.length === 0 || byteLength(inner.sdp) > P2P_LIMITS.maxSdpBytes) {
        return this._signalError('Answer SDP must be a non-empty string within the size limit.');
      }
      // Optional companion fields sent by WebCraft's guest: `strategy` and advisory `nat`.
      let answerStrategy;
      if (inner.strategy !== undefined && inner.strategy !== null) {
        if (!validStrategy(inner.strategy)) {
          return this._signalError('Answer strategy must be a non-empty string within the size limit.');
        }
        answerStrategy = inner.strategy;
      }
      const answerNat = normalizeNat(inner.nat);
      if (!answerNat.ok) return this._signalError('Answer nat metadata must be a plain object within the size limit.');
      if (!this.isConnected(other)) return this._peerOfflineError();
      record.answer = { round: inner.round, sdp: inner.sdp };
      if (answerStrategy !== undefined) record.answer.strategy = answerStrategy;
      if (answerNat.present) record.answer.nat = answerNat.value;
      const answerData = { type: 'answer', round: inner.round, sdp: inner.sdp };
      if (answerStrategy !== undefined) answerData.strategy = answerStrategy;
      if (answerNat.present) answerData.nat = answerNat.value;
      return {
        actions: [{
          type: 'send',
          to: other,
          message: { type: 'signal', from: role, data: answerData },
        }],
        changed: true,
        purge: false,
      };
    }

    if (inner.type === 'candidate') {
      if (!Number.isInteger(inner.round) || inner.round !== record.round || record.round < 1 || record.offer === null) {
        return this._signalError('Candidate round does not match the current round.');
      }
      if (typeof inner.candidate !== 'string' || byteLength(inner.candidate) > P2P_LIMITS.maxCandidateBytes) {
        return this._signalError('Candidate must be a string within the size limit.');
      }
      const sdpMidValid = inner.sdpMid === null
        || (typeof inner.sdpMid === 'string' && inner.sdpMid.length > 0 && byteLength(inner.sdpMid) <= P2P_LIMITS.maxSdpMidBytes);
      if (!sdpMidValid) return this._signalError('sdpMid must be null or a non-empty string within the size limit.');
      const sdpMLineIndex = inner.sdpMLineIndex;
      if (!(sdpMLineIndex === null || (Number.isInteger(sdpMLineIndex) && sdpMLineIndex >= 0 && sdpMLineIndex <= 65535))) {
        return this._signalError('sdpMLineIndex must be null or an integer from 0 to 65535.');
      }
      let usernameFragment;
      if (inner.usernameFragment !== undefined && inner.usernameFragment !== null) {
        if (typeof inner.usernameFragment !== 'string' || byteLength(inner.usernameFragment) > P2P_LIMITS.maxUsernameFragmentBytes) {
          return this._signalError('usernameFragment must be null or a string within the size limit.');
        }
        usernameFragment = inner.usernameFragment;
      }
      if (!this.isConnected(other)) return this._peerOfflineError();
      const data = {
        type: 'candidate',
        round: inner.round,
        candidate: inner.candidate,
        sdpMid: inner.sdpMid,
        sdpMLineIndex,
      };
      if (usernameFragment !== undefined) data.usernameFragment = usernameFragment;
      return {
        actions: [{ type: 'send', to: other, message: { type: 'signal', from: role, data } }],
        changed: false,
        purge: false,
      };
    }

    if (inner.type === 'attempt-failed') {
      if (!Number.isInteger(inner.round) || inner.round !== record.round || record.round < 1) {
        return this._signalError('attempt-failed round does not match the current round.');
      }
      let reason;
      if (inner.reason !== undefined && inner.reason !== null) {
        if (typeof inner.reason !== 'string' || byteLength(inner.reason) > P2P_LIMITS.maxReasonBytes) {
          return this._signalError('reason must be null or a string within the size limit.');
        }
        reason = inner.reason;
      }
      if (!this.isConnected(other)) return this._peerOfflineError();
      const data = { type: 'attempt-failed', round: inner.round };
      if (reason !== undefined) data.reason = reason;
      return {
        actions: [{ type: 'send', to: other, message: { type: 'signal', from: role, data } }],
        changed: false,
        purge: false,
      };
    }

    if (inner.type === 'connected') {
      if (!Number.isInteger(inner.round) || inner.round !== record.round || record.round < 1) {
        return this._signalError('connected round does not match the current round.');
      }
      let candidateType;
      if (inner.candidateType !== undefined && inner.candidateType !== null) {
        if (typeof inner.candidateType !== 'string' || byteLength(inner.candidateType) > P2P_LIMITS.maxCandidateTypeBytes) {
          return this._signalError('candidateType must be null or a string within the size limit.');
        }
        candidateType = inner.candidateType;
      }
      if (!this.isConnected(other)) return this._peerOfflineError();
      // First connected wins. The room becomes terminal and signaling is cleared.
      const result = this._finish('completed', { round: inner.round }, now);
      return { actions: result.actions, changed: true, purge: false };
    }

    return this._signalError('Unknown signal type.');
  }

  wsCancel(role, now) {
    const tickResult = this.tick(now);
    if (this.record.terminal) {
      return { actions: tickResult.actions, changed: tickResult.changed, purge: tickResult.purge };
    }
    const result = this._finish('cancelled', { by: role }, now);
    return { actions: result.actions, changed: result.changed, purge: false };
  }

  /** HTTP cancel: idempotent; reports the existing terminal state if already closed. */
  httpCancel(role, now) {
    const tickResult = this.tick(now);
    if (this.record.terminal) {
      return { status: 200, body: this.terminalBody(), actions: tickResult.actions, changed: tickResult.changed, purge: tickResult.purge };
    }
    const result = this._finish('cancelled', { by: role }, now);
    return { status: 200, body: { state: 'cancelled', by: role }, actions: result.actions, changed: true, purge: false };
  }

  /**
   * Process one raw WebSocket text frame for a connection state object
   * `{ role, windowStart, windowCount }`. Returns actions plus `authRole` when
   * authentication succeeds; the adapter must register the socket under that
   * role before executing the actions.
   */
  async handleClientText(conn, rawText, now) {
    if (typeof rawText !== 'string') {
      return { actions: [sendSelfError('invalid_message', 'Only text frames are supported.'), closeSelf(1003, 'unsupported data')], changed: false };
    }
    if (!Number.isFinite(conn.windowStart) || now < conn.windowStart || now - conn.windowStart >= P2P_LIMITS.messageWindowMs) {
      conn.windowStart = now;
      conn.windowCount = 0;
    }
    conn.windowCount += 1;
    if (conn.windowCount > P2P_LIMITS.maxMessagesPerWindow) {
      return {
        actions: [sendSelfError('rate_limited', 'Too many messages.'), closeSelf(1008, 'rate limited')],
        changed: false,
      };
    }
    if (rawText.length > P2P_LIMITS.maxWsMessageBytes || byteLength(rawText) > P2P_LIMITS.maxWsMessageBytes) {
      return {
        actions: [sendSelfError('message_too_large', 'Message is too large.'), closeSelf(1009, 'message too large')],
        changed: false,
      };
    }
    let message;
    try {
      message = JSON.parse(rawText);
    } catch {
      return { actions: [sendSelfError('invalid_message', 'Messages must be JSON.')], changed: false };
    }
    if (!isPlainObject(message)) {
      return { actions: [sendSelfError('invalid_message', 'Messages must be JSON objects.')], changed: false };
    }

    if (conn.role === null || conn.role === undefined) {
      if (message.type !== 'auth') {
        return {
          actions: [sendSelfError('auth_required', 'Authenticate first.'), closeSelf(1008, 'authentication required')],
          changed: false,
        };
      }
      if (typeof message.memberToken !== 'string' || message.memberToken.length === 0 || byteLength(message.memberToken) > P2P_LIMITS.maxTokenBytes) {
        return {
          actions: [sendSelfError('auth_failed', 'Authentication failed.'), closeSelf(1008, 'authentication failed')],
          changed: false,
        };
      }
      const tokenHash = await sha256Hex(message.memberToken);
      const role = this.authenticate(tokenHash);
      if (role === null) {
        return {
          actions: [sendSelfError('auth_failed', 'Authentication failed.'), closeSelf(1008, 'authentication failed')],
          changed: false,
        };
      }
      conn.role = role;
      const result = this.welcome(role, now);
      return { actions: result.actions, changed: result.changed, purge: result.purge, authRole: role };
    }

    const role = conn.role;
    if (message.type === 'ping') {
      return { actions: [{ type: 'send', to: 'self', message: { type: 'pong' } }], changed: false };
    }
    if (message.type === 'cancel') {
      const result = this.wsCancel(role, now);
      return { actions: result.actions, changed: result.changed, purge: result.purge };
    }
    if (message.type === 'signal') {
      if (!isPlainObject(message.data)) {
        return { actions: [sendSelfError('invalid_signal', 'Signal data must be an object.')], changed: false };
      }
      const result = this.handleSignal(role, message.data, now);
      return { actions: result.actions, changed: result.changed, purge: result.purge };
    }
    if (message.type === 'auth') {
      return { actions: [sendSelfError('invalid_message', 'Already authenticated.')], changed: false };
    }
    return { actions: [sendSelfError('invalid_message', 'Unsupported message type.')], changed: false };
  }
}
