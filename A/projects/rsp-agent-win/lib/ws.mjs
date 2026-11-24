// Minimal RFC6455 WebSocket server — zero dependencies.
// Only the subset RSP/1 needs: server sends unmasked text/binary frames,
// receives masked client frames (small JSON), answers ping with pong,
// and performs the closing handshake. Fragmentation is supported.
//
// Exports:
//   acceptKey(key)                 -> Sec-WebSocket-Accept value
//   WsConn.upgrade(req, socket, head, opts) -> WsConn (writes the 101 response)
//   new WsConn(socket, opts)       -> wrap an already-upgraded socket
//
// WsConn events: 'message' (data:Buffer, isBinary:boolean), 'close' (code, reason),
//                'error' (err), 'pong'.
// Methods: sendText(str), sendBinary(buf), send(buf, isBinary), close(code, reason),
//          ping(payload), terminate(), get bufferedAmount, get readyState.

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';

export const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptKey(key) {
  return createHash('sha1').update(String(key) + GUID).digest('base64');
}

const OP_CONT = 0x0, OP_TEXT = 0x1, OP_BIN = 0x2, OP_CLOSE = 0x8, OP_PING = 0x9, OP_PONG = 0xa;

// Build an unmasked server frame header + payload as a single buffer.
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    // writeUInt32BE high/low (lengths here fit well under 2^53)
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}

export class WsConn extends EventEmitter {
  constructor(socket, opts = {}) {
    super();
    this.socket = socket;
    this.readyState = 1; // OPEN
    this._buf = Buffer.alloc(0);
    this._fragOp = null;
    this._fragChunks = [];
    this._fragLen = 0;
    this._closeSent = false;
    this._maxPayload = opts.maxPayload ?? 16 * 1024 * 1024;
    this._dropped = 0;
    this._backpressureLimit = opts.backpressureLimit ?? 16 * 1024 * 1024;
    this.isAlive = true;
    this._hb = null;

    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('error', (err) => {
      // Re-emit only when someone listens: EventEmitter THROWS on an unhandled
      // 'error' event, which used to crash the whole host process when a client
      // disconnect reset the TCP connection (read ECONNRESET). Always clean up
      // so 'close' still fires (§5.5 release-on-close).
      if (this.listenerCount('error') > 0) this.emit('error', err);
      this._cleanup(1006, '');
    });
    socket.on('close', () => this._cleanup(this._closeCode ?? 1005, this._closeReason ?? ''));
    socket.on('end', () => {
      // Peer half-closed (FIN). Upgraded sockets don't auto-close, so without
      // this the connection lingers half-open and 'close' never fires — which
      // would skip §5.5 release-on-close on an abrupt client disconnect.
      this.socket.destroy();
      this._cleanup(this._closeCode ?? 1006, this._closeReason ?? '');
    });

    if (opts.heartbeatMs) {
      const interval = opts.heartbeatMs;
      this._hb = setInterval(() => {
        if (!this.isAlive) { this.terminate(); return; }
        this.isAlive = false;
        this.ping();
      }, interval);
      this._hb.unref?.();
    }
  }

  static upgrade(req, socket, head, opts = {}) {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return null; }
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '\r\n',
    ];
    socket.write(lines.join('\r\n'));
    const conn = new WsConn(socket, opts);
    if (head && head.length) conn._onData(head);
    return conn;
  }

  get bufferedAmount() { return this.socket.writableLength ?? 0; }

  // Cumulative frames dropped by sendBinaryDroppable (backpressure). Exposed so
  // the agent can report delivery loss as an adaptive-quality signal (S4).
  get dropped() { return this._dropped; }

  _onData(chunk) {
    this.isAlive = true;
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    // Extract as many complete frames as available.
    for (;;) {
      const buf = this._buf;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off); off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        const hi = buf.readUInt32BE(off);
        const lo = buf.readUInt32BE(off + 4);
        len = hi * 0x100000000 + lo; off += 8;
      }
      if (len > this._maxPayload) { this.close(1009, 'message too big'); return; }
      let mask = null;
      if (masked) {
        if (buf.length < off + 4) return;
        mask = buf.subarray(off, off + 4); off += 4;
      }
      if (buf.length < off + len) return; // wait for more
      let payload = buf.subarray(off, off + len);
      if (mask) {
        payload = Buffer.from(payload); // copy so we can unmask in place
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this._buf = buf.subarray(off + len);
      this._handleFrame(fin, opcode, payload);
      if (this.readyState >= 2) return; // closing/closed
    }
  }

  _handleFrame(fin, opcode, payload) {
    if (opcode === OP_CLOSE) {
      let code = 1005, reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      this._closeCode = code; this._closeReason = reason;
      if (!this._closeSent) { this._sendClose(code, reason); }
      this.readyState = 3;
      this.socket.end();
      setTimeout(() => this.socket.destroy(), 250).unref?.();
      this._cleanup(code, reason);
      return;
    }
    if (opcode === OP_PING) { this._write(encodeFrame(OP_PONG, payload)); return; }
    if (opcode === OP_PONG) { this.isAlive = true; this.emit('pong', payload); return; }

    if (opcode === OP_CONT) {
      if (this._fragOp === null) { this.close(1002, 'unexpected continuation'); return; }
      this._fragChunks.push(payload); this._fragLen += payload.length;
      if (this._fragLen > this._maxPayload) { this.close(1009, 'message too big'); return; }
      if (fin) {
        const full = Buffer.concat(this._fragChunks, this._fragLen);
        const op = this._fragOp;
        this._fragOp = null; this._fragChunks = []; this._fragLen = 0;
        this.emit('message', full, op === OP_BIN);
      }
      return;
    }
    if (opcode === OP_TEXT || opcode === OP_BIN) {
      if (fin) { this.emit('message', payload, opcode === OP_BIN); return; }
      this._fragOp = opcode; this._fragChunks = [payload]; this._fragLen = payload.length;
      return;
    }
    this.close(1002, 'bad opcode');
  }

  _write(frame) {
    if (this.readyState !== 1) return false;
    try { this.socket.write(frame); return true; }
    catch { return false; }
  }

  sendText(str) { return this._write(encodeFrame(OP_TEXT, Buffer.from(str, 'utf8'))); }

  sendBinary(buf) { return this._write(encodeFrame(OP_BIN, buf)); }

  send(data, isBinary) {
    return isBinary ? this.sendBinary(data) : this.sendText(String(data));
  }

  // Send with backpressure awareness: if the peer is too slow, drop instead of
  // buffering unboundedly. Returns false when dropped. Used for live screen frames.
  sendBinaryDroppable(buf) {
    if (this.readyState !== 1) return false;
    if (this.bufferedAmount > this._backpressureLimit) { this._dropped++; return false; }
    return this.sendBinary(buf);
  }

  ping(payload = Buffer.alloc(0)) { return this._write(encodeFrame(OP_PING, payload)); }

  _sendClose(code, reason) {
    this._closeSent = true;
    const r = Buffer.from(reason ?? '', 'utf8');
    const p = Buffer.allocUnsafe(2 + r.length);
    p.writeUInt16BE(code ?? 1000, 0);
    r.copy(p, 2);
    // Write directly: close() flips readyState to CLOSING before calling us,
    // and _write() would otherwise refuse to emit the close frame.
    try { this.socket.write(encodeFrame(OP_CLOSE, p)); } catch {}
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this._closeCode = code; this._closeReason = reason;
    this._sendClose(code, reason);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 500).unref?.();
  }

  terminate() {
    this.readyState = 3;
    try { this.socket.destroy(); } catch {}
    this._cleanup(this._closeCode ?? 1006, this._closeReason ?? '');
  }

  _cleanup(code, reason) {
    if (this._cleaned) return;
    this._cleaned = true;
    this.readyState = 3;
    if (this._hb) { clearInterval(this._hb); this._hb = null; }
    this.emit('close', code, reason);
  }
}
