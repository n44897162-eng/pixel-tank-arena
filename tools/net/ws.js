/**
 * ws.js —— 零依赖的 WebSocket 服务端实现（RFC 6455 的最小可用子集）
 *
 * 只做本游戏联机需要的事：
 *   - 握手（Sec-WebSocket-Accept）
 *   - 收文本帧（含分片）、回 pong、处理 close
 *   - 发文本帧（不压缩、不分片）
 *
 * 用法：
 *   const { attachWebSocket } = require('./net/ws');
 *   attachWebSocket(server, { path: '/ws', onConnection(client) { client.send({t:'hi'}); client.on('message', ...); client.on('close', ...); } });
 */
'use strict';
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 512 * 1024;      // 单条消息上限（防止恶意大帧）
const PING_EVERY = 25000;

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;   // FIN + opcode
  return Buffer.concat([head, payload]);
}

class WsClient {
  constructor(socket, req) {
    this.socket = socket;
    this.req = req;
    this.buf = Buffer.alloc(0);
    this.fragOpcode = 0;
    this.fragments = [];
    this.closed = false;
    this.lastSeen = Date.now();
    this.listeners = { message: [], close: [] };
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      try { socket.write(frame(0x9, Buffer.alloc(0))); } catch (e) { /* 已断开 */ }
    }, PING_EVERY);
    socket.setNoDelay(true);
    socket.on('data', (d) => {
      this.lastSeen = Date.now();
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      if (this.buf.length > MAX_MESSAGE + 14) { this.close(); return; }
      try { this._parse(); } catch (e) { this.close(); }
    });
    socket.on('error', () => this._fire('close'));
    socket.on('close', () => this._fire('close'));
    socket.on('end', () => this._fire('close'));
  }

  on(ev, fn) { if (this.listeners[ev]) this.listeners[ev].push(fn); return this; }
  _fire(ev) {
    if (this.closed) return;
    if (ev === 'close') {
      this.closed = true;
      clearInterval(this.pingTimer);
    }
    for (const fn of this.listeners[ev]) { try { fn(); } catch (e) { /* 回调异常不影响别的连接 */ } }
  }

  send(obj) {
    if (this.closed) return;
    try { this.socket.write(frame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))); } catch (e) { this.close(); }
  }

  close(code) {
    if (this.closed) return;
    try {
      const p = Buffer.alloc(2);
      p.writeUInt16BE(code || 1000, 0);
      this.socket.write(frame(0x8, p));
    } catch (e) { /* 忽略 */ }
    this._fire('close');
    try { this.socket.destroy(); } catch (e) { /* 忽略 */ }
  }

  _parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) { this.close(1009); return; }
        len = Number(big);
        off = 10;
      }
      if (len > MAX_MESSAGE) { this.close(1009); return; }
      let mask = null;
      if (masked) {
        if (b.length < off + 4) return;
        mask = b.slice(off, off + 4);
        off += 4;
      }
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buf = b.slice(off + len);

      if (opcode === 0x0) {              // 分片续帧
        this.fragments.push(payload);
        if (fin) { const all = Buffer.concat(this.fragments); this.fragments = []; this._message(this.fragOpcode, all); }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (fin) this._message(opcode, payload);
        else { this.fragOpcode = opcode; this.fragments = [payload]; }
      } else if (opcode === 0x8) {       // close
        this.close(1000);
        return;
      } else if (opcode === 0x9) {       // ping → pong
        try { this.socket.write(frame(0xA, payload)); } catch (e) { this.close(); return; }
      } else if (opcode === 0xA) {       // pong
        this.lastSeen = Date.now();
      }
    }
  }

  _message(opcode, payload) {
    if (opcode !== 0x1) return;          // 本游戏只用文本帧
    const text = payload.toString('utf8');
    for (const fn of this.listeners.message) { try { fn(text); } catch (e) { /* 解析失败忽略 */ } }
  }
}

function attachWebSocket(server, opts) {
  const options = opts || {};
  const pathname = options.path || '/ws';
  server.on('upgrade', (req, socket) => {
    const url = (req.url || '').split('?')[0];
    if (url !== pathname) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    const client = new WsClient(socket, req);
    if (options.onConnection) options.onConnection(client, req);
  });
}

module.exports = { attachWebSocket, WsClient, frame };