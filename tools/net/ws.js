/**
 * ws.js —— 零依赖的 WebSocket 服务端实现（RFC 6455 的最小可用子集）
 *
 * 只做本游戏联机需要的事：
 *   - 握手（Sec-WebSocket-Accept、Sec-WebSocket-Version: 13、同源 Origin 校验）
 *   - 收文本帧（含分片）、回 pong、处理 close
 *   - 发文本帧（不压缩、不分片）
 *   - 连接上限（全局 + 单 IP）、握手超时、单条消息上限 64KB
 *
 * 用法：
 *   const { attachWebSocket } = require('./net/ws');
 *   attachWebSocket(server, { path: '/ws', onConnection(client) { client.send({t:'hi'}); client.on('message', ...); client.on('close', ...); } });
 */
'use strict';
const crypto = require('crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 64 * 1024;       // 单条消息上限（本游戏协议消息都很小）
const PING_EVERY = 25000;
const PONG_TIMEOUT = 60000;          // 超过 60 秒没有任何数据（含 pong）→ 判定半开连接，断开
const MAX_BUFFERED = 512 * 1024;     // 发送缓冲高水位：慢客户端持续积压就断开，别把内存吃满
const HANDSHAKE_TIMEOUT = 10000;     // 升级握手超时
const MAX_CONNECTIONS = 200;         // 全局连接上限
const MAX_CONNECTIONS_PER_IP = 32;   // 单 IP 连接上限（同一 NAT 后的多名玩家也能进来）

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
    this.chunks = [];                // 接收缓冲分块队列：避免 Buffer.slice 让大块内存长期存活
    this.buffered = 0;
    this.fragOpcode = 0;
    this.fragments = [];
    this.fragmentBytes = 0;          // 分片累计大小：每片单独 ≤ 上限不代表消息总量 ≤ 上限
    this.closed = false;
    this.lastSeen = Date.now();
    this.listeners = { message: [], close: [] };
    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      // 半开连接检测：超过 PONG_TIMEOUT 没收到任何数据就断开，快照不会往死连接里无限积压
      if (Date.now() - this.lastSeen > PONG_TIMEOUT) { this.close(1001); return; }
      try { socket.write(frame(0x9, Buffer.alloc(0))); } catch (e) { /* 已断开 */ }
    }, PING_EVERY);
    socket.setNoDelay(true);
    socket.on('data', (d) => {
      this.lastSeen = Date.now();
      if (this.closed) return;
      this.chunks.push(d);
      this.buffered += d.length;
      if (this.buffered > MAX_MESSAGE + 14) { this.close(1009); return; }
      try { this._parse(); } catch (e) { this.close(1002); }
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
    let text;
    try { text = JSON.stringify(obj); } catch (e) { return; }
    this.sendRaw(text);
  }

  sendRaw(text) {
    if (this.closed) return;
    try {
      this.socket.write(frame(0x1, Buffer.from(String(text), 'utf8')));
      // 慢客户端（不读数据）会让内核发送缓冲无限增长：超过高水位就断开自保
      if (this.socket.bufferSize > MAX_BUFFERED) this.close(1008);
    } catch (e) { this.close(); }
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

  _peek(n) {
    if (this.chunks.length === 1) return this.chunks[0].subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    for (const c of this.chunks) {
      const take = Math.min(c.length, n - off);
      c.copy(out, off, 0, take);
      off += take;
      if (off >= n) break;
    }
    return out;
  }

  // 取出并消费最前面的 n 字节；剩余数据复制成独立小 Buffer，不保留底层大块内存
  _take(n) {
    let out;
    if (this.chunks.length === 1) {
      const c = this.chunks[0];
      out = Buffer.from(c.subarray(0, n));
      if (c.length === n) { this.chunks.length = 0; this.buffered = 0; }
      else { this.chunks[0] = Buffer.from(c.subarray(n)); this.buffered -= n; }
    } else {
      out = Buffer.allocUnsafe(n);
      let off = 0;
      while (off < n) {
        const c = this.chunks[0];
        const take = Math.min(c.length, n - off);
        c.copy(out, off, 0, take);
        off += take;
        if (take === c.length) this.chunks.shift();
        else this.chunks[0] = Buffer.from(c.subarray(take));
      }
      this.buffered -= n;
    }
    return out;
  }

  _parse() {
    for (;;) {
      if (this.buffered < 2) return;
      const h = this._peek(Math.min(this.buffered, 14));
      const fin = (h[0] & 0x80) !== 0;
      const opcode = h[0] & 0x0f;
      const masked = (h[1] & 0x80) !== 0;
      // 协议合规（RFC 6455 §5.2/5.4）：RSV 位必须为 0（不支持扩展）、保留 opcode 必须拒绝、
      // 客户端→服务端的帧必须掩码、控制帧必须 FIN 且 ≤125 字节。不合规一律 1002 断开，
      // 否则这类帧会以“静默忽略”的方式混过去，对端等不到回应又不知道原因。
      if ((h[0] & 0x70) !== 0) { this.close(1002); return; }
      if ((opcode >= 0x3 && opcode <= 0x7) || opcode >= 0xB) { this.close(1002); return; }
      if (!masked) { this.close(1002); return; }
      if ((opcode & 0x8) && (!fin || (h[1] & 0x7f) > 125)) { this.close(1002); return; }
      if (opcode === 0x0 && !this.fragOpcode) { this.close(1002); return; }   // 孤立的续帧
      let len = h[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buffered < 4) return;
        len = h.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buffered < 10) return;
        const big = h.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) { this.close(1009); return; }
        len = Number(big);
        off = 10;
      }
      if (len > MAX_MESSAGE) { this.close(1009); return; }
      let mask = null;
      if (masked) {
        if (this.buffered < off + 4) return;
        mask = Buffer.from(h.subarray(off, off + 4));
        off += 4;
      }
      if (this.buffered < off + len) return;
      const frameBuf = this._take(off + len);
      let payload = frameBuf.subarray(off, off + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x0) {              // 分片续帧
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_MESSAGE) { this.close(1009); return; }
        this.fragments.push(payload);
        if (fin) {
          const all = Buffer.concat(this.fragments);
          const op = this.fragOpcode;
          this.fragments = []; this.fragmentBytes = 0; this.fragOpcode = 0;
          this._message(op, all);
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragments.length) { this.close(1002); return; }   // 上一条分片消息还没结束
        if (fin) this._message(opcode, payload);
        else {
          this.fragOpcode = opcode; this.fragments = [payload]; this.fragmentBytes = payload.length;
        }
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
    // 非法 UTF-8 会被 toString 静默替换成 U+FFFD 再当 JSON 解析，等于放过畸形输入。
    // 回编码比对一次，不相等就按 1007（消息不是合法 UTF-8）断开。
    if (!Buffer.from(text, 'utf8').equals(payload)) { this.close(1007); return; }
    for (const fn of this.listeners.message) { try { fn(text); } catch (e) { /* 解析失败忽略 */ } }
  }
}

function originAllowed(req, options) {
  const origin = req.headers.origin;
  if (!origin) return true;                       // 非浏览器客户端（Node 测试/脚本）不带 Origin
  if (origin === 'null') return options.allowNullOrigin !== false;   // file:// 本地页面
  let u;
  try { u = new URL(origin); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = String(req.headers.host || '').toLowerCase();
  if (host && u.host.toLowerCase() === host) return true;
  const allow = options.allowedOrigins;
  if (typeof allow === 'function') { try { return !!allow(origin, req); } catch (e) { return false; } }
  if (Array.isArray(allow)) {
    for (const a of allow) {
      if (typeof a !== 'string') continue;
      if (a === origin) return true;
      try { if (new URL(a).host.toLowerCase() === u.host.toLowerCase()) return true; } catch (e) { /* 忽略非法条目 */ }
    }
  }
  return false;
}

function attachWebSocket(server, opts) {
  const options = opts || {};
  const pathname = options.path || '/ws';
  const maxConnections = options.maxConnections == null ? MAX_CONNECTIONS : options.maxConnections;
  const maxPerIp = options.maxConnectionsPerIp == null ? MAX_CONNECTIONS_PER_IP : options.maxConnectionsPerIp;
  const active = new Set();
  const perIp = new Map();
  const reject = (socket, status, extra) => {
    try { socket.write('HTTP/1.1 ' + status + '\r\nConnection: close\r\n' + (extra || '') + '\r\n'); } catch (e) { /* 忽略 */ }
    try { socket.destroy(); } catch (e) { /* 忽略 */ }
  };
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    socket.setTimeout(HANDSHAKE_TIMEOUT, () => { try { socket.destroy(); } catch (e) { /* 忽略 */ } });
    const url = (req.url || '').split('?')[0];
    if (url !== pathname) { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      reject(socket, '400 Bad Request');
      return;
    }
    if (String(req.headers['sec-websocket-version'] || '') !== '13') {
      reject(socket, '426 Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
      return;
    }
    if (!originAllowed(req, options)) {
      reject(socket, '403 Forbidden');
      return;
    }
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
    if (maxConnections > 0 && active.size >= maxConnections) { reject(socket, '503 Service Unavailable'); return; }
    if (maxPerIp > 0 && (perIp.get(ip) || 0) >= maxPerIp) { reject(socket, '503 Service Unavailable'); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
      );
    } catch (e) { socket.destroy(); return; }
    const client = new WsClient(socket, req);
    socket.setTimeout(0);
    active.add(client);
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    client.on('close', () => {
      if (!active.delete(client)) return;
      const n = (perIp.get(ip) || 1) - 1;
      if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
    });
    if (options.onConnection) {
      try { options.onConnection(client, req); } catch (e) { client.close(1011); }
    }
  });
}

module.exports = { attachWebSocket, WsClient, frame, MAX_MESSAGE };
