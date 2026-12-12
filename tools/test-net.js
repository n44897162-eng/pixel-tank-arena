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
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), String(PORT)], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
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
          const res = await fetch(URL_HTTP + '/api/status');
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
  constructor(name, token) {
    this.name = name;
    this.token = token || '';
    this.msgs = [];
    this.closed = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(URL_WS);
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
      this.ws.onclose = () => { this.closed = true; };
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
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: rawPath }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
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
    await A.wait((m) => m.t === 'room' && m.room.players.every((p) => p.ready || p.id === roomA.room.hostId), 2000, '全员准备');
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
    await sleep(1500);
    const afterBot = A.last((m) => m.t === 'snap').tanks.find((r) => r[0] === 2);
    const botMoved = Math.hypot(afterBot[1] - tank2Before[1], afterBot[2] - tank2Before[2]);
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

    // 静态文件越界防护
    const bad = await getRaw('/..%2f..%2fpackage.json');
    ok('静态文件路径穿越被拒绝', bad === 403 || bad === 404, 'HTTP ' + bad);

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