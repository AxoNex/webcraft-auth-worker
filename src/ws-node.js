// Minimal RFC 6455 server-side WebSocket implementation for the Node/Fly
// single-process adapter. No dependencies. Supports: handshake, masked client
// frames, fragmentation, text messages, ping/pong, close handshake. Binary
// messages and protocol violations close the socket.

import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export class NodeWebSocket {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{ onText?: (text: string) => void, onClose?: () => void }} handlers
   */
  constructor(socket, handlers = {}) {
    this.socket = socket;
    this.onText = typeof handlers.onText === 'function' ? handlers.onText : () => {};
    this.onClose = typeof handlers.onClose === 'function' ? handlers.onClose : () => {};
    this.buffer = Buffer.alloc(0);
    this.fragments = null;
    this.fragmentBytes = 0;
    this.closeSent = false;
    this.finished = false;
    this.queue = Promise.resolve();
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._finish());
    socket.on('error', () => this._finish());
    socket.on('end', () => this._finish());
  }

  get open() {
    return !this.closeSent && !this.finished && this.socket.writable;
  }

  _finish() {
    if (this.finished) return;
    this.finished = true;
    // http.Server sockets are allowHalfOpen: a peer FIN alone leaves the
    // server side writable, which would keep the upgraded socket (and
    // server.close()) alive forever. Release it once either side is gone.
    try {
      if (!this.socket.destroyed) this.socket.destroy();
    } catch {
      // already gone
    }
    this.queue.then(() => this.onClose(), () => this.onClose());
  }

  _writeRaw(buffer) {
    try {
      if (this.socket.writable) this.socket.write(buffer);
    } catch {
      // socket gone
    }
  }

  _sendFrame(opcode, payload) {
    if (this.closeSent) return;
    this._writeRaw(encodeFrame(opcode, payload));
  }

  sendText(text) {
    if (this.closeSent) return;
    this._sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (this.closeSent) return;
    this.closeSent = true;
    let reasonBytes = Buffer.from(String(reason), 'utf8');
    if (reasonBytes.length > 123) reasonBytes = reasonBytes.subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBytes.length);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    this._writeRaw(encodeFrame(0x8, payload));
    try {
      this.socket.end();
    } catch {
      // ignore
    }
  }

  _protocolError(code = 1002, reason = 'protocol error') {
    if (!this.closeSent) this.close(code, reason);
    this.buffer = Buffer.alloc(0);
  }

  _onData(chunk) {
    if (this.closeSent && this.finished) return;
    if (this.closeSent) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.closeSent) return;
      if (this.buffer.length < 2) return;
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (rsv !== 0 || !masked) {
        this._protocolError();
        return;
      }
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > 1_000_000n) {
          this._closeOversize();
          return;
        }
        length = Number(big);
        offset = 10;
      }
      const isControl = (opcode & 0x8) !== 0;
      if (isControl && (length > 125 || !fin)) {
        this._protocolError();
        return;
      }
      if (length > 65536) {
        this._closeOversize();
        return;
      }
      if (this.buffer.length < offset + 4 + length) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(length);
      for (let index = 0; index < length; index += 1) payload[index] = this.buffer[offset + index] ^ mask[index & 3];
      this.buffer = this.buffer.subarray(offset + length);

      if (opcode === 0x8) {
        // Close: echo and end.
        let code = 1000;
        if (payload.length >= 2) code = payload.readUInt16BE(0);
        this.close(code === 1005 || code === 1006 ? 1000 : code, '');
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) {
          if (this.fragments !== null) {
            this._protocolError();
            return;
          }
          if (fin) {
            this._deliver(payload);
          } else {
            this.fragments = [payload];
            this.fragmentBytes = payload.length;
          }
        } else {
          if (this.fragments === null) {
            this._protocolError();
            return;
          }
          this.fragmentBytes += payload.length;
          if (this.fragmentBytes > 65536) {
            this._closeOversize();
            return;
          }
          this.fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(this.fragments);
            this.fragments = null;
            this.fragmentBytes = 0;
            this._deliver(full);
          }
        }
        continue;
      }
      if (opcode === 0x2) {
        this.close(1003, 'unsupported data');
        return;
      }
      this._protocolError();
      return;
    }
  }

  _closeOversize() {
    this.sendText(JSON.stringify({ type: 'error', code: 'message_too_large', message: 'Message is too large.' }));
    this.close(1009, 'message too large');
  }

  _deliver(payload) {
    let text;
    try {
      text = UTF8_DECODER.decode(payload);
    } catch {
      this._protocolError(1007, 'invalid payload');
      return;
    }
    this.queue = this.queue
      .then(() => {
        if (this.finished) return;
        return this.onText(text);
      })
      .catch(() => {});
  }

  /**
   * Complete the HTTP upgrade on `socket` and return a NodeWebSocket, or null
   * if the request is not a valid WebSocket handshake (the socket is rejected).
   */
  static accept(req, socket, head, handlers = {}) {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
    const version = String(req.headers['sec-websocket-version'] ?? '');
    if (upgrade !== 'websocket' || typeof key !== 'string' || key.length === 0 || version !== '13') {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {
        // ignore
      }
      return null;
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));
    const ws = new NodeWebSocket(socket, handlers);
    if (head && head.length > 0) ws._onData(head);
    return ws;
  }
}
