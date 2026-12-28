#!/usr/bin/env node
/* ============================================================================
 * test-net.js — 联机服务器自检（不需要浏览器）
 *
 * 起一个临时端口的 tools/server.js，用两个 Node WebSocket 客户端跑完整流程：
 *   建房 → 加入 → 未准备时拒绝开局 → 准备后开局 → 快照同步 → 移动同步
 *   → 掉线 AI 接管 → 静态文件越界防护
 *
 * 用法：node tools/test-net.js [端口]     默认随机端口
 * ========================================================================== */
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const net = require('net');

const ROOT = path.join(__dirname, '..');
const PORT = parseInt(process.argv[2], 10) || (18000 + Math.floor(Math.random() * 2000));
const URL_HTTP = 'http://127.0.0.1:' + PORT;
const URL_WS = 'ws://127.0.0.1:' + PORT + '/ws';

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? '（' + extra + '）' : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 服务器
function startServer(port, env) {
  const p = port || PORT;
  const base = 'http://127.0.0.1:' + p;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), String(p), '127.0.0.1'], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, env || {}),
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('exit', (code) => { reject(new Error('服务器退出，code=' + code + '\n' + out)); });
    // 不依赖控制台文字（不同终端编码会把中文变成乱码），直接轮询 /api/status
    const deadline = Date.now() + 5000;
    (async function poll() {
      while (Date.now() < deadline) {
        try {
          const res = await fetch(base + '/api/status');
          if (res.ok) { resolve(child); return; }
        } catch (e) { /* 还没起来 */ }
        await sleep(100);
      }
      reject(new Error('服务器 5 秒内没有启动：\n' + out));
    })();
  });
}

// ---------------------------------------------------------------- 客户端
class Client {
  constructor(name, token, url) {
    this.name = name;
    this.token = token || '';
    this.url = url || URL_WS;
    this.msgs = [];
    this.closed = false;
    this.closeCode = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      const timer = setTimeout(() => reject(new Error(this.name + ' 连接超时')), 4000);
      this.ws.onopen = () => {
        clearTimeout(timer);
        this.send({ t: 'hello', name: this.name, token: this.token });
        resolve();
      };
      this.ws.onerror = (e) => { clearTimeout(timer); reject(new Error(this.name + ' 连接失败')); };
      this.ws.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch (err) { return; }
        this.msgs.push(m);
        if (this.waiter && this.waiter.pred(m)) { const w = this.waiter; this.waiter = null; w.resolve(m); }
      };
      this.ws.onclose = (ev) => { this.closed = true; this.closeCode = (ev && ev.code) || null; };
    });
  }
  send(obj) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  wait(pred, ms, label) {
    const hit = this.msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error(this.name + ' 等待超时：' + (label || '消息')));
      }, ms || 3000);
      this.waiter = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
    });
  }
  last(pred) {
    for (let i = this.msgs.length - 1; i >= 0; i--) if (pred(this.msgs[i])) return this.msgs[i];
    return null;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

function getRaw(rawPath) {
  return getRawOn(PORT, rawPath);
}
function getRawOn(port, rawPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: rawPath }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function rawUpgrade(port, headers) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      const lines = ['GET /ws HTTP/1.1', 'Host: 127.0.0.1:' + port, 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='];
      for (const [k, v] of Object.entries(headers || {})) lines.push(k + ': ' + v);
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    let data = '';
    sock.on('data', (d) => {
      data += d.toString('latin1');
      if (data.includes('\r\n\r\n')) { sock.destroy(); resolve(data.split('\r\n')[0]); }
    });
    sock.on('error', reject);
    sock.setTimeout(3000, () => { sock.destroy(); resolve('TIMEOUT'); });
  });
}

// ---------------------------------------------------------------- 主流程
(async () => {
  console.log('联机服务器自检 · 端口 ' + PORT);
  let server = null;
  try {
    server = await startServer();
    console.log('  ✓ 服务器启动');

    const A = new Client('测试A');
    const B = new Client('测试B', 'tok-test-b');
    await A.connect();
    await B.connect();
    await A.wait((m) => m.t === 'welcome', 2000, 'welcome');
    await B.wait((m) => m.t === 'welcome', 2000, 'welcome');
    ok('两个客户端完成握手', true);

    // 建房
    A.send({
      t: 'create', settings: {
        mode: 'survival', mapSize: 'small', tankCount: 2, rounds: 1, roundTime: 15,
        items: false, lava: false, lavaSpeed: 1, seed: 12345,
      },
    });
    const roomA = await A.wait((m) => m.t === 'room', 2000, 'room');
    const code = roomA.room.code;
    ok('建房成功（4 位房间码）', /^[A-Z0-9]{4}$/.test(code), code);
    ok('房主标记正确', roomA.room.youAreHost === true);

    // 加入
    B.send({ t: 'join', code });
    await B.wait((m) => m.t === 'room', 2000, 'room');
    const roomBoth = await A.wait((m) => m.t === 'room' && m.room.players.length === 2, 2000, '两人房间');
    ok('玩家加入后房间人数为 2', roomBoth.room.players.length === 2);
    ok('新玩家默认未准备', roomBoth.room.players.some((p) => p.id === B.msgs.find((m) => m.t === 'welcome').id && !p.ready));

    // 房间聊天（发送者自己也会收到广播）
    B.send({ t: 'chat', text: '  你好   世界  ' });
    const chatSelf = await B.wait((m) => m.t === 'chat', 2000, 'chat 回显');
    const chatPeer = await A.wait((m) => m.t === 'chat', 2000, 'chat 广播');
    ok('聊天空白被整理', chatSelf.text === '你好 世界', JSON.stringify(chatSelf.text));
    ok('聊天广播给同房间玩家', chatPeer.text === '你好 世界' && chatPeer.from === '测试B', JSON.stringify(chatPeer));
    A.send({ t: 'chat', text: '太快了吗' });
    A.send({ t: 'chat', text: '再来一条' });
    const chatErr = await A.wait((m) => m.t === 'err' && /太快/.test(m.msg), 2000, 'chat 限流');
    ok('聊天限流（0.5 秒 1 条）', !!chatErr);
    await sleep(600);
    A.send({ t: 'chat', text: '限流之后' });
    const chatOk = await B.wait((m) => m.t === 'chat' && m.text === '限流之后', 2000, 'chat 恢复');
    ok('限流结束后可继续发言', !!chatOk);

    // 未准备时拒绝开局
    A.send({ t: 'start' });
    const err = await A.wait((m) => m.t === 'err' && /准备/.test(m.msg), 2000, 'err');
    ok('有玩家未准备时拒绝开局', /准备/.test(err.msg), err.msg);

    // 准备 → 开局
    B.send({ t: 'ready', on: true });
    await A.wait((m) => m.t === 'room' && m.room.players.length === 2 && m.room.players.every((p) => p.ready || p.id === roomA.room.hostId), 2000, '全员准备');
    A.send({ t: 'start' });
    const startA = await A.wait((m) => m.t === 'start', 3000, 'start');
    const startB = await B.wait((m) => m.t === 'start', 3000, 'start');
    ok('双方收到开局消息', startA.you.tankId === 1 && startB.you.tankId === 2);
    ok('开局列出 2 辆坦克（全部真人）', startA.tanks.length === 2 && startA.tanks.every((t) => t.human));

    const mapA = await A.wait((m) => m.t === 'map', 2000, 'map');
    ok('收到地图（有墙体）', mapA.map.walls.length > 0 && mapA.map.width > 0);

    const snap1 = await A.wait((m) => m.t === 'snap', 2000, 'snap');
    ok('收到第一份快照（2 辆坦克）', snap1.tanks.length === 2);
    ok('快照里的坦克都活着', snap1.tanks.every((r) => (r[5] & 1) === 1));

    // 移动同步：依次尝试 8 个方向（出生点可能贴墙，单一方向容易被挡住），取最大位移与最大转角
    const reach = (mapA.map.cellSize || 32) * 8;
    let bestDist = 0, bestAng = 0;
    for (let k = 0; k < 8; k++) {
      const dir = (Math.PI / 4) * k;
      const start = A.last((m) => m.t === 'snap').tanks.find((r) => r[0] === 1);
      const target = { x: start[1] + Math.cos(dir) * reach, y: start[2] + Math.sin(dir) * reach };
      const mover = setInterval(() => A.send({ t: 'in', x: target.x, y: target.y, fire: false }), 33);
      await sleep(700);
      clearInterval(mover);
      const now = A.last((m) => m.t === 'snap').tanks.find((r) => r[0] === 1);
      bestDist = Math.max(bestDist, Math.hypot(now[1] - start[1], now[2] - start[2]));
      bestAng = Math.max(bestAng, Math.abs(Math.atan2(Math.sin(now[3] - start[3]), Math.cos(now[3] - start[3]))));
      if (bestDist > 5 && bestAng > 0.5) break;
    }
    const snapNow = A.last((m) => m.t === 'snap');
    const tank1A = snapNow.tanks.find((r) => r[0] === 1);
    ok('服务器按输入转动坦克（角度变化 > 0.5 rad）', bestAng > 0.5, '转角 ' + bestAng.toFixed(2) + ' rad');
    ok('服务器按输入移动坦克（位移 > 5px）', bestDist > 5, '位移 ' + Math.round(bestDist) + 'px');
    const snapB = B.last((m) => m.t === 'snap');
    const tank1B = snapB.tanks.find((r) => r[0] === 1);
    ok('两个客户端看到同一份世界（误差 ≤ 1px）',
      Math.hypot(tank1A[1] - tank1B[1], tank1A[2] - tank1B[2]) <= 1,
      JSON.stringify([tank1A[1], tank1A[2], tank1B[1], tank1B[2]]));

    // 掉线 AI 接管
    const beforeLeave = A.last((m) => m.t === 'snap');
    const tank2Before = beforeLeave.tanks.find((r) => r[0] === 2);
    B.close();
    const leaveEv = await A.wait((m) => m.t === 'snap' && (m.ev || []).some((e) => e && e.type === 'netLeave'), 4000, 'netLeave');
    const ev = leaveEv.ev.find((e) => e && e.type === 'netLeave');
    ok('掉线后广播 netLeave（含接管者名字）', ev && ev.name === '测试B' && !!ev.bot, JSON.stringify(ev));
    await sleep(1200);
    const midBot = A.last((m) => m.t === 'snap').tanks.find((r) => r[0] === 2);
    await sleep(1500);
    const afterBot = A.last((m) => m.t === 'snap').tanks.find((r) => r[0] === 2);
    // 策略可能先原地转向再起步，取两个时间窗口里位移较大的一个，避免偶发误报
    const movedEarly = Math.hypot(midBot[1] - tank2Before[1], midBot[2] - tank2Before[2]);
    const movedLate = Math.hypot(afterBot[1] - tank2Before[1], afterBot[2] - tank2Before[2]);
    const botMoved = Math.max(movedEarly, movedLate);
    ok('AI 接管后坦克继续行动（位移 > 5px）', botMoved > 5, '位移 ' + Math.round(botMoved) + 'px');

    // 观战：房间已满（2/2）且进行中，仍可加入，拿到 tankId=0 的开局镜像
    const C = new Client('观战C');
    await C.connect();
    C.send({ t: 'join', code, spectator: true });
    const cStart = await C.wait((m) => m.t === 'start', 3000, '观战 start');
    ok('观战中可加入进行中的满员房间', !!cStart && cStart.you.spectator === true && cStart.you.tankId === 0, JSON.stringify(cStart && cStart.you));
    await C.wait((m) => m.t === 'snap', 2000, '观战 snap');
    ok('观战者能收到快照', true);

    // 断线重连：同一个 token 回来后拿回原来的坦克
    const B2 = new Client('测试B', 'tok-test-b');
    await B2.connect();
    B2.send({ t: 'join', code, token: 'tok-test-b' });
    const b2Start = await B2.wait((m) => m.t === 'start', 3000, '重连 start');
    ok('断线重连回到原座位（tankId 不变）', !!b2Start && b2Start.you.tankId === 2, JSON.stringify(b2Start && b2Start.you));
    const rejoinEv = await A.wait((m) => m.t === 'snap' && (m.ev || []).some((e) => e && e.type === 'netReconnect'), 3000, 'netReconnect');
    ok('重连后广播 netReconnect', !!rejoinEv);

    // 同 token 第二连接（两个窗口同时在线）：旧连接必须被踢掉，新连接回原座位，人数不重复
    const B3 = new Client('测试B', 'tok-test-b');
    await B3.connect();
    B3.send({ t: 'join', code, token: 'tok-test-b' });
    const b3Start = await B3.wait((m) => m.t === 'start', 3000, '双连接 start');
    ok('同 token 第二连接回到原座位（tankId=2）', !!b3Start && b3Start.you.tankId === 2, JSON.stringify(b3Start && b3Start.you));
    const kickMsg = await B2.wait((m) => m.t === 'err' && /另一个窗口/.test(m.msg), 3000, '踢下线通知');
    ok('旧连接收到踢下线通知（fatal，客户端不再自动重连）', !!kickMsg && kickMsg.fatal === true, kickMsg && JSON.stringify(kickMsg));
    await sleep(300);
    ok('旧连接已关闭（1008）', B2.closed && B2.closeCode === 1008, 'closed=' + B2.closed + ' code=' + B2.closeCode);
    await sleep(400);
    const roomKick = A.last((m) => m.t === 'room');
    const humanKick = roomKick ? roomKick.room.players.filter((p) => !p.spec) : [];
    ok('踢旧连接后真人仍为 2 人', humanKick.length === 2 && roomKick.room.spectators === 1, roomKick && JSON.stringify(roomKick.room.players.map((p) => p.name + (p.spec ? '(观战)' : ''))));

    // 房主自己的第二个窗口：旧连接被踢后不能留下 0 号房主（否则永远没人能开局）
    const D = new Client('房主D', 'tok-test-d');
    const D2 = new Client('房主D', 'tok-test-d');
    await D.connect();
    D.send({ t: 'create', settings: { mode: 'survival', mapSize: 'small', tankCount: 2, rounds: 1, roundTime: 15, items: false, lava: false, lavaSpeed: 1, seed: 7 } });
    const dRoom = await D.wait((m) => m.t === 'room', 2000, '房主D 建房');
    await D2.connect();
    D2.send({ t: 'join', code: dRoom.room.code });
    const d2Room = await D2.wait((m) => m.t === 'room', 2000, '房主D 第二连接');
    ok('房主第二窗口接管房主', d2Room.room.youAreHost === true && d2Room.room.hostId === d2Room.room.players[0].id, JSON.stringify(d2Room.room));
    D2.send({ t: 'start' });
    const dStart = await D2.wait((m) => m.t === 'start', 3000, '房主D 开局');
    ok('新连接以房主身份能开始对局', !!dStart, dStart ? '' : '没有收到 start');
    D2.close();

    // 空闲回收：删房时必须清掉连接上的 roomCode，否则同一连接再建房会被静默锁死
    const idlePort = PORT + 1;
    const idleSrv = await startServer(idlePort, { PTA_ROOM_IDLE_MS: '1200' });
    const E = new Client('空闲E', 'tok-test-e', 'ws://127.0.0.1:' + idlePort + '/ws');
    await E.connect();
    const idleSettings = { mode: 'survival', mapSize: 'small', tankCount: 2, rounds: 1, roundTime: 15, items: false, lava: false, lavaSpeed: 1, seed: 9 };
    E.send({ t: 'create', settings: idleSettings });
    const eRoom = await E.wait((m) => m.t === 'room', 2000, '空闲建房');
    ok('空闲测试房已建', !!eRoom);
    const eFatal = await E.wait((m) => m.t === 'err' && m.fatal, 5000, '空闲回收');
    ok('空闲房被回收并通知（fatal）', !!eFatal);
    E.msgs.length = 0;
    E.send({ t: 'create', settings: idleSettings });
    const eAgain = await E.wait((m) => m.t === 'room', 2000, '回收后重新建房');
    ok('空闲回收后同一连接能重新建房', !!eAgain, eAgain ? '' : '被 client.roomCode 锁死');
    E.close();
    idleSrv.kill();
    await sleep(150);

    // 静态文件越界防护
    const bad = await getRaw('/..%2f..%2fpackage.json');
    ok('静态文件路径穿越被拒绝', bad === 403 || bad === 404, 'HTTP ' + bad);

    // 敏感路径过滤：先规范化再匹配，尾部 /. 不能绕过
    const pkgPlain = await getRaw('/package.json');
    const pkgDot = await getRaw('/package.json/.');
    const gitignoreDot = await getRaw('/.gitignore/.');
    const gitHead = await getRaw('/.git/HEAD');
    const indexOk = await getRaw('/index.html');
    ok('/package.json 返回 404', pkgPlain === 404, 'HTTP ' + pkgPlain);
    ok('/package.json/. 不能绕过敏感路径过滤（404）', pkgDot === 404, 'HTTP ' + pkgDot);
    ok('/.gitignore/. 不能绕过敏感路径过滤（404）', gitignoreDot === 404, 'HTTP ' + gitignoreDot);
    ok('/.git/HEAD 返回 404', gitHead === 404, 'HTTP ' + gitHead);
    ok('/index.html 正常返回 200', indexOk === 200, 'HTTP ' + indexOk);

    // tools/serve.js：畸形 URL 返回 400 且进程不崩溃；敏感路径同样 404
    const servePort = await freePort();
    const serveChild = spawn(process.execPath, [path.join(__dirname, 'serve.js'), String(servePort)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let serveExited = false;
    serveChild.on('exit', () => { serveExited = true; });
    let serveReady = false;
    for (let i = 0; i < 50 && !serveReady; i++) {
      try { serveReady = (await getRawOn(servePort, '/index.html')) === 200; } catch (e) { /* 还没起来 */ }
      if (!serveReady) await sleep(100);
    }
    ok('serve.js 启动并返回首页', serveReady);
    if (serveReady) {
      const sBad = await getRawOn(servePort, '/%');
      const sBad2 = await getRawOn(servePort, '/%E0%A4%A');
      const sGit = await getRawOn(servePort, '/.git/HEAD');
      const sPkg = await getRawOn(servePort, '/package.json');
      const sPkgDot = await getRawOn(servePort, '/package.json/.');
      ok('serve.js 畸形 URL /% 返回 400', sBad === 400, 'HTTP ' + sBad);
      ok('serve.js 畸形 URL /%E0%A4%A 返回 400', sBad2 === 400, 'HTTP ' + sBad2);
      ok('serve.js 拒绝 /.git/HEAD', sGit === 404, 'HTTP ' + sGit);
      ok('serve.js 拒绝 /package.json 与 /package.json/.', sPkg === 404 && sPkgDot === 404, 'HTTP ' + sPkg + '/' + sPkgDot);
      await sleep(150);
      ok('serve.js 遇到畸形 URL 后进程仍存活', !serveExited);
    }
    try { serveChild.kill(); } catch (e) { /* 忽略 */ }
    await sleep(100);

    // WebSocket 升级校验：版本、Origin、消息上限
    const wsMod = require(path.join(__dirname, 'net', 'ws.js'));
    ok('WebSocket 单条消息上限降到 64KB', wsMod.MAX_MESSAGE === 64 * 1024, String(wsMod.MAX_MESSAGE));
    const upNoVer = await rawUpgrade(PORT, {});
    const upBadVer = await rawUpgrade(PORT, { 'Sec-WebSocket-Version': '8' });
    const upEvilOrigin = await rawUpgrade(PORT, { 'Sec-WebSocket-Version': '13', Origin: 'http://evil.example' });
    const upSameOrigin = await rawUpgrade(PORT, { 'Sec-WebSocket-Version': '13', Origin: 'http://127.0.0.1:' + PORT });
    ok('缺少 Sec-WebSocket-Version 返回 426', /^HTTP\/1\.1 426/.test(upNoVer), upNoVer);
    ok('错误 Sec-WebSocket-Version 返回 426', /^HTTP\/1\.1 426/.test(upBadVer), upBadVer);
    ok('跨站 Origin 升级被拒绝（403）', /^HTTP\/1\.1 403/.test(upEvilOrigin), upEvilOrigin);
    ok('同源 Origin 升级成功（101）', /^HTTP\/1\.1 101/.test(upSameOrigin), upSameOrigin);

    // 观战者不能接任房主；无真人时 start 返回 err；真人加入后补位房主
    const H1 = new Client('房主H', 'tok-h1');
    const S1 = new Client('观战S', 'tok-s1');
    await H1.connect();
    await S1.connect();
    H1.send({ t: 'create', settings: { mode: 'survival', mapSize: 'small', tankCount: 2, rounds: 1, roundTime: 15, items: false, lava: false, lavaSpeed: 1, seed: 5 } });
    const hRoom = await H1.wait((m) => m.t === 'room', 2000, 'H1 建房');
    const hCode = hRoom.room.code;
    S1.send({ t: 'join', code: hCode, spectator: true });
    const sRoom = await S1.wait((m) => m.t === 'room', 2000, 'S1 观战加入');
    ok('观战者加入后不是房主', sRoom.room.youAreHost === false && sRoom.room.youAreSpectator === true);
    H1.send({ t: 'leave' });
    const sAfter = await S1.wait((m) => m.t === 'room' && m.room.players.length === 1 && m.room.players[0].spec === true, 2000, '房主离开后的房间');
    ok('房主离开后观战者不接任房主（hostId=0）', sAfter.room.youAreHost === false && sAfter.room.hostId === 0, JSON.stringify({ hostId: sAfter.room.hostId, youAreHost: sAfter.room.youAreHost }));
    S1.send({ t: 'start' });
    const sErr = await S1.wait((m) => m.t === 'err', 2000, '观战者 start 被拒');
    ok('观战者房主 start 返回 err（不再静默失败）', !!sErr && /房主|观战|真人/.test(sErr.msg || ''), sErr && sErr.msg);
    const H2 = new Client('真人H2', 'tok-h2');
    await H2.connect();
    H2.send({ t: 'join', code: hCode });
    const h2Room = await H2.wait((m) => m.t === 'room', 2000, 'H2 加入');
    ok('真人加入无房主的房间后补位成为房主', h2Room.room.youAreHost === true, JSON.stringify({ hostId: h2Room.room.hostId, youAreHost: h2Room.room.youAreHost }));
    H2.send({ t: 'start' });
    const h2Start = await H2.wait((m) => m.t === 'start', 3000, 'H2 开局');
    ok('补位房主可以正常开始对局', !!h2Start);
    H2.close();
    S1.close();

    // BUILTIN_BY_ID 原型链键过滤
    const P1 = new Client('原型P', 'tok-p1');
    await P1.connect();
    P1.send({ t: 'create', settings: { mode: 'survival', mapSize: 'small', tankCount: 2, rounds: 1, roundTime: 15, items: false, lava: false, lavaSpeed: 1, seed: 6, ai: ['constructor', '__proto__', 'toString'] } });
    const pRoom = await P1.wait((m) => m.t === 'room', 2000, '原型键建房');
    ok('AI 列表里的原型链键全部被过滤', Array.isArray(pRoom.room.settings.ai) && pRoom.room.settings.ai.length === 0, JSON.stringify(pRoom.room.settings.ai));
    P1.send({ t: 'ai', ids: ['constructor', '__proto__', 'toString', 'hunter'] });
    const pRoom2 = await P1.wait((m) => m.t === 'room' && m.room.settings.ai.length === 1, 2000, 'AI 设置更新');
    ok('AI 列表只保留合法内置策略 hunter', pRoom2.room.settings.ai[0] === 'hunter', JSON.stringify(pRoom2.room.settings.ai));
    P1.send({ t: 'start' });
    const pStart = await P1.wait((m) => m.t === 'start', 3000, '原型键开局');
    const pSnap = await P1.wait((m) => m.t === 'snap', 2000, '原型键快照');
    ok('含原型键的 AI 设置仍能正常开局并模拟', !!pStart && !!pSnap && pSnap.tanks.length === 2, pStart ? '' : '没有 start');
    P1.close();

    // 决胜时刻 wallsOpen 后广播新地图（open=true，只剩 4 面边界墙）
    const W1 = new Client('决胜W1', 'tok-w1');
    const W2 = new Client('决胜W2', 'tok-w2');
    await W1.connect();
    await W2.connect();
    W1.send({ t: 'create', settings: { mode: 'survival', mapSize: 'small', tankCount: 10, rounds: 1, roundTime: 15, items: false, lava: true, lavaSpeed: 1, seed: 4242 } });
    const wRoom = await W1.wait((m) => m.t === 'room', 2000, 'wallsOpen 建房');
    const wCode = wRoom.room.code;
    W2.send({ t: 'join', code: wCode });
    await W2.wait((m) => m.t === 'room', 2000, 'wallsOpen 加入');
    W2.send({ t: 'ready', on: true });
    await W1.wait((m) => m.t === 'room' && m.room.players.length === 2 && m.room.players.every((p) => p.ready || p.id === wRoom.room.hostId), 2000, 'wallsOpen 准备');
    W1.send({ t: 'start' });
    await W1.wait((m) => m.t === 'start', 3000, 'wallsOpen 开局');
    const wMap1 = await W1.wait((m) => m.t === 'map', 2000, 'wallsOpen 初始地图');
    ok('wallsOpen 测试房初始地图有内墙', wMap1.map.walls.length > 4, 'walls=' + wMap1.map.walls.length);
    const wMover = setInterval(() => {
      const cx = wMap1.map.width / 2, cy = wMap1.map.height / 2;
      W1.send({ t: 'in', x: cx, y: cy, fire: false });
      W2.send({ t: 'in', x: cx, y: cy, fire: false });
    }, 50);
    let wMap2 = null;
    try {
      wMap2 = await W1.wait((m) => m.t === 'map' && m.map && m.map.open === true, 16000, 'wallsOpen 地图广播');
    } catch (e) { /* 超时由下面的 ok 记录失败 */ }
    clearInterval(wMover);
    ok('wallsOpen 后广播新地图（open=true，只剩 4 面边界墙）', !!wMap2 && wMap2.map.open === true && wMap2.map.walls.length === 4, wMap2 ? JSON.stringify({ open: wMap2.map.open, walls: wMap2.map.walls.length }) : '超时');
    W1.close();
    W2.close();

    A.close();
    console.log('\n联机自检：' + passed + ' 项通过，' + failed + ' 项失败');
  } catch (e) {
    failed++;
    console.log('\n✗ 自检中断：' + (e && e.message ? e.message : e));
  } finally {
    if (server) server.kill();
    await sleep(150);
    process.exit(failed ? 1 : 0);
  }
})();