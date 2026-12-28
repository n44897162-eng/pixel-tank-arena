/**
 * server.js —— 像素坦克竞技场“联机版”服务器（零依赖）
 *
 * 同时提供：
 *   1) 静态站点（和 serve.js 一样，带 no-store 头，改完刷新即生效）
 *   2) WebSocket 联机接口：/ws
 *   3) 只读状态接口：GET /api/status、GET /api/rooms
 *
 * 用法：
 *   node tools/server.js                # 读取 tools/server.config.json（默认 0.0.0.0:8931）
 *   node tools/server.js 9000           # 指定端口
 *   node tools/server.js 9000 127.0.0.1 # 指定端口与监听地址（只给本机用）
 *
 * 局域网联机：服务器监听 0.0.0.0，其他电脑打开 http://<这台电脑的局域网IP>:8931/
 * 公网联机：在路由器上把 8931/TCP 转发到这台电脑，并放行 Windows 防火墙（README 有命令）。
 *
 * 对局模型：服务器权威模拟（30 tick/s），客户端每 1/15 秒收到一次快照做插值渲染，
 * 玩家只上报“鼠标目标点 + 左键状态”。掉线玩家的坦克立刻由内置策略 AI 接管。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { attachWebSocket } = require('./net/ws');
const { loadBuiltins, createBot } = require('./net/bots');

const ROOT = path.join(__dirname, '..');
const VERSION = '1.7.4';
const TICK = 30;                                  // 服务器模拟频率（与游戏引擎一致）
const SNAPSHOT_EVERY = 2;                         // 每 2 个 tick 发一次快照
const SNAPSHOT_HZ = TICK / SNAPSHOT_EVERY;        // = 15Hz
const STATS_EVERY_MS = 300;                       // 统计/效果明细 3.3Hz
const MSG_BUDGET = 60;                            // 每个连接每秒最多处理的消息数（输入 30Hz + 聊天/心跳留余量）
const ROOM_IDLE_MS = 20 * 60 * 1000;              // 空房间/结束后房间保留时长
const MAX_EVENTS = 80;                            // 单次快照最多携带的事件数

function loadConfig() {
  const defaults = { port: 8931, host: '0.0.0.0', name: '像素坦克竞技场 · 联机服务器', maxRooms: 30, maxPlayersPerRoom: 8, maxSpectatorsPerRoom: 12, roomIdleMs: ROOM_IDLE_MS };
  const toInt = (v, lo, hi, d) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= lo && n <= hi ? n : d;
  };
  let file = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'server.config.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed;
  } catch (e) { /* 没有配置文件就用默认值 */ }
  const cfg = Object.assign({}, defaults, file);
  cfg.port = toInt(cfg.port, 1, 65535, defaults.port);
  cfg.host = typeof cfg.host === 'string' && cfg.host.trim() ? cfg.host.trim() : defaults.host;
  cfg.name = typeof cfg.name === 'string' && cfg.name.trim() ? cfg.name.trim().slice(0, 80) : defaults.name;
  cfg.maxRooms = toInt(cfg.maxRooms, 1, 1000, defaults.maxRooms);
  cfg.maxPlayersPerRoom = toInt(cfg.maxPlayersPerRoom, 1, 300, defaults.maxPlayersPerRoom);
  cfg.maxSpectatorsPerRoom = toInt(cfg.maxSpectatorsPerRoom, 0, 300, defaults.maxSpectatorsPerRoom);
  const idleMs = Number(cfg.roomIdleMs);
  cfg.roomIdleMs = typeof cfg.roomIdleMs !== 'boolean' && Number.isFinite(idleMs) && idleMs > 0 ? idleMs : defaults.roomIdleMs;
  if (process.argv[2]) {
    const p = Number(process.argv[2]);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) cfg.port = p;
  }
  if (process.argv[3]) cfg.host = process.argv[3];
  // 自检用：用环境变量把空闲回收时间调短，避免测一次要等 20 分钟
  if (process.env.PTA_ROOM_IDLE_MS) {
    const v = Number(process.env.PTA_ROOM_IDLE_MS);
    if (Number.isFinite(v) && v > 0) cfg.roomIdleMs = Math.max(100, v);
  }
  return cfg;
}

const CFG = loadConfig();
const engine = require(path.join(ROOT, 'js', 'engine.js'))();
const runtime = require(path.join(ROOT, 'js', 'runtime.js'))();
runtime.useEngine(engine);
const BUILTINS = loadBuiltins();
const BUILTIN_BY_ID = Object.create(null);
for (const b of BUILTINS) BUILTIN_BY_ID[b.id] = b;
const BUILTIN_LIST = BUILTINS.map((b) => ({ id: b.id, name: b.name, author: b.author || 'AI' }));

// ------------------------------------------------------------------ 静态站点
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
const startedAt = Date.now();

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function roomsPublic() {
  const list = [];
  for (const room of rooms.values()) {
    if (room.phase === 'playing') continue;
    const humans = connectedClients(room).length;
    list.push({ code: room.code, host: room.hostName, phase: room.phase, players: humans, tankCount: room.settings.tankCount, mode: room.settings.mode, mapSize: room.settings.mapSize });
  }
  return list;
}

const server = http.createServer((req, res) => {
  try {
    serveStatic(req, res);
  } catch (e) {
    // 畸形 URL（如 /% 的非法百分号编码）会抛 URIError：绝不能让它冒到进程级把服务器打崩
    try { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('400 Bad Request'); } catch (e2) { /* 连接可能已断开 */ }
  }
});
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.on('clientError', (err, socket) => {
  try {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  } catch (e) { /* 忽略 */ }
});

// “绝对不对外”的静态路径：泄露的是仓库历史和服务器细节，不是游戏资源。
// 注意不要屏蔽 docs/——README 里的截图和 AI 策略说明就放在那儿，是需要公开的。
const SENSITIVE = /(^|\/)(\.git|\.github|\.vscode|\.idea|node_modules)(\/|$)|(^|\/)(\.gitignore|\.gitattributes|package\.json|package-lock\.json|server\.config\.json)$|\.local\.json$/i;
function isSensitivePath(rel) {
  let p = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  // Windows 会忽略路径段末尾的点和空格（package.json. 等价于 package.json），匹配前统一去掉
  p = p.split('/').map((seg) => seg.replace(/[. ]+$/, '')).join('/');
  return SENSITIVE.test(p);
}

function serveStatic(req, res) {
  const url = (req.url || '/').split('?')[0];
  if (url === '/api/status') {
    return json(res, 200, {
      ok: true, name: CFG.name, version: VERSION, uptime: Math.round((Date.now() - startedAt) / 1000),
      tick: TICK, snapshotHz: TICK / SNAPSHOT_EVERY, players: clients.size, rooms: roomsPublic(),
    });
  }
  if (url === '/api/rooms') return json(res, 200, { ok: true, rooms: roomsPublic() });

  let rel;
  try { rel = decodeURIComponent(url); }
  catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('400 Bad Request'); return; }
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0')) { res.writeHead(400); res.end('400 Bad Request'); return; }
  // 先规范化路径，再按“相对仓库根的规范路径”做敏感路径匹配：
  // 否则 /package.json/. 这类尾部 /. 能绕过按 $ 结尾的规则，normalize 后却会读到真实文件。
  const file = path.normalize(path.join(ROOT, rel));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) { res.writeHead(403); res.end('Forbidden'); return; }
  const relNorm = path.relative(ROOT, file).replace(/\\/g, '/');
  if (isSensitivePath(relNorm)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found: ' + rel); return; }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

// ------------------------------------------------------------------ 工具
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const int = (v) => (isFinite(parseFloat(v)) ? Math.floor(parseFloat(v)) : 0);
const num = (v) => (isFinite(parseFloat(v)) ? parseFloat(v) : 0);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (let tries = 0; tries < 500; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0];
    if (!rooms.has(code)) return code;
  }
  return 'R' + Date.now().toString(36).toUpperCase().slice(-5);
}
function cleanName(raw, fallback) {
  let s = String(raw == null ? '' : raw).replace(/[\u0000-\u001f<>&"'`]/g, '').trim().slice(0, 12);
  return s || fallback;
}
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
function mapJSON(map) {
  return { cols: map.cols, rows: map.rows, cellSize: map.cellSize, width: map.width, height: map.height, open: !!map.open, walls: map.walls.map((w) => [w.x, w.y, w.w, w.h]) };
}
function sanitizeSettings(s) {
  const src = s || {};
  const mode = src.mode === 'survival' ? 'survival' : src.mode === 'score' ? 'score' : 'arena';
  return {
    mode,
    mapSize: ['small', 'medium', 'large'].indexOf(src.mapSize) >= 0 ? src.mapSize : 'medium',
    tankCount: clamp(int(src.tankCount) || 10, 2, engine.MAX_TANKS),
    items: src.items !== false,
    lava: src.lava !== false,
    lavaSpeed: clamp(num(src.lavaSpeed) || 1, 0.5, 3),
    rounds: clamp(int(src.rounds) || 3, 1, 20),
    // 无限积分模式只看“场上独存 5 秒”，roundTime 仅用来给熔岩收圈定节奏
    roundTime: mode === 'score' ? 90 : clamp(num(src.roundTime) || 60, 15, 600),
    duration: clamp(num(src.duration) || 180, 30, 1800),
    scoreCap: clamp(int(src.scoreCap) || 0, 0, 999),
    ai: Array.isArray(src.ai) ? src.ai.filter((id) => typeof id === 'string' && Object.hasOwn(BUILTIN_BY_ID, id)).slice(0, 40) : [],
  };
}

// ------------------------------------------------------------------ 连接 / 房间
const rooms = new Map();
const clients = new Map();      // id -> client
let nextClientId = 1;

function send(client, obj) { if (client && client.ws && !client.ws.closed) client.ws.send(obj); }
function sendRaw(client, text) { if (client && client.ws && !client.ws.closed) client.ws.sendRaw(text); }

// 同一票据（token）的另一条存活连接：立刻下线，腾出座位/房间设置权限。
// onlyRoom 传入时只处理位于该房间的那条连接（join 场景），否则处理全部（hello 场景）。
// 返回被踢的旧连接数。
function kickPreviousConnection(client, token, onlyRoom) {
  let n = 0;
  for (const other of clients.values()) {
    if (other === client || !other.token || other.token !== token) continue;
    if (onlyRoom && other.roomCode !== onlyRoom) continue;
    const room = other.roomCode ? rooms.get(other.roomCode) : null;
    // 房间状态（大厅阶段也好、对局中也好）都要整理：memberIds 里留着已关连接会让
    // “房间人数”“房主交接”都算错——原来只在 room.state 存在时才处理。
    if (room) {
      if (room.state) {
        const seat = room.seats.find((s) => s.clientId === other.id);
        if (seat) {
          // 座位交还给 AI（新连接稍后用同一个 token 坐回来，AI 会被撤掉）
          seat.clientId = 0;
          if (!seat.botName) seat.botName = takeOverWithBot(room, seat.tankId);
        }
      }
      room.memberIds = room.memberIds.filter((id) => id !== other.id);
      if (room.hostId === other.id) {
        const next = connectedClients(room).filter((c) => !c.spectator)[0];
        room.hostId = next ? next.id : 0;
        room.hostName = next ? next.name : '';
      }
      if (!connectedClients(room).length) { if (!room.emptySince) room.emptySince = Date.now(); }
      else { room.emptySince = 0; pushRoomInfo(room); }
    }
    // 先清状态再关连接：close 回调看到 roomCode 为空就不会再走一次 leaveRoom
    other.roomCode = null; other.ready = false; other.spectator = false; other.input = null;
    if (other.ws && !other.ws.closed) {
      send(other, { t: 'err', msg: '你的账号在另一个窗口重新连接了，这个窗口已断开', fatal: true });
      other.ws.close(1008);
    }
    n++;
  }
  if (n) pushRoomList();
  return n;
}

function connectedClients(room) {
  const out = [];
  for (const id of room.memberIds) {
    const c = clients.get(id);
    if (c && c.ws && !c.ws.closed) out.push(c);
  }
  return out;
}
function broadcast(room, obj) {
  const text = JSON.stringify(obj);
  for (const c of connectedClients(room)) sendRaw(c, text);
}
function roomInfo(room, forClient) {
  const humans = connectedClients(room);
  return {
    code: room.code, hostId: room.hostId, hostName: room.hostName,
    youAreHost: !!(forClient && forClient.id === room.hostId),
    youAreSpectator: !!(forClient && forClient.spectator),
    phase: room.phase, settings: room.settings,
    players: humans.map((c) => ({ id: c.id, name: c.name, ready: !!c.ready, spec: !!c.spectator })),
    maxPlayers: Math.min(CFG.maxPlayersPerRoom, room.settings.tankCount),
    spectators: humans.filter((c) => c.spectator).length,
  };
}
function pushRoomInfo(room) {
  for (const c of connectedClients(room)) send(c, { t: 'room', room: roomInfo(room, c) });
}
function pushRoomList() {
  const list = roomsPublic();
  for (const c of clients.values()) if (!c.roomCode) send(c, { t: 'rooms', rooms: list });
}

function leaveRoom(client, reason) {
  const room = rooms.get(client.roomCode);
  client.roomCode = null;
  client.ready = false;
  client.spectator = false;
  if (!room) return;
  room.memberIds = room.memberIds.filter((id) => id !== client.id);
  // 对局中离开：AI 接管这辆坦克
  if (room.phase === 'playing' && room.state) {
    const seat = room.seats.find((s) => s.clientId === client.id);
    if (seat) {
      seat.clientId = 0;
      seat.botName = takeOverWithBot(room, seat.tankId);
      room.pendingEvents.push({ type: 'netLeave', name: client.name, bot: seat.botName });
    }
  }
  // 房主离开：顺位交给下一个真人（观战者不能接任房主）
  if (room.hostId === client.id) {
    const next = connectedClients(room).filter((c) => !c.spectator)[0];
    room.hostId = next ? next.id : 0;
    room.hostName = next ? next.name : '';
  }
  if (!connectedClients(room).length) {
    // 空房不立即删除：给断线重连留一段宽限期（对局中尤其重要——单人+AI 刷新页面就该能凭 token 回来）。
    // 宽限期由主循环统一检查（见 emptySince），过期才删。
    if (!room.emptySince) room.emptySince = Date.now();
    pushRoomList();
    return;
  }
  room.emptySince = 0;
  pushRoomInfo(room);
  pushRoomList();
}
function takeOverWithBot(room, tankId) {
  // 大场面房间本来就不跑沙箱策略，接管也交给简易 AI（否则会白编译一个用不上的 bot）
  if (room.swarm) return '简易 AI';
  const state = room.state;
  const idx = state.tanks.findIndex((t) => t.id === tankId);
  if (idx < 0) return '';
  const entry = BUILTINS.length ? BUILTINS[(Math.random() * BUILTINS.length) | 0] : null;
  if (!entry) return '';
  const bot = createBot(entry, state.map, (state.config.seed ^ ((idx + 1) * 0x9e3779b9)) >>> 0, { timeout: 120 });
  room.bots[tankId] = bot;
  if (room.botLast) room.botLast[tankId] = null;
  bot.onStart();
  return bot.name;
}

// 给一个客户端发“开局 + 地图”：真人座位带自己的 tankId，观战者 tankId=0
function seatSendStart(c, room, seat) {
  const s = room.settings, state = room.state;
  send(c, {
    t: 'start',
    code: room.code,
    you: { tankId: seat ? seat.tankId : 0, name: c.name, host: c.id === room.hostId, spectator: !seat },
    config: {
      mode: s.mode, mapSize: s.mapSize, seed: state.config.seed, rounds: s.rounds, roundTime: s.roundTime, duration: s.duration,
      items: s.items, lava: s.lava, lavaSpeed: s.lavaSpeed, cols: state.config.cols, rows: state.config.rows,
      scoreCap: state.config.scoreCap, winBonus: state.config.winBonus, soloHold: state.config.soloHold,
    },
    tanks: state.tanks.map((t) => ({ id: t.id, name: t.name, author: t.author, color: t.color, human: !!room.seats.find((x) => x.tankId === t.id && x.clientId) })),
  });
  send(c, { t: 'map', map: mapJSON(state.map) });
}

function startMatch(room) {
  const humans = connectedClients(room).filter((c) => !c.spectator).slice(0, room.settings.tankCount);
  if (!humans.length) return false;
  const s = room.settings;
  const total = Math.max(2, s.tankCount);
  const picks = shuffle(s.ai && s.ai.length
    ? s.ai.filter((id) => Object.hasOwn(BUILTIN_BY_ID, id)).map((id) => BUILTIN_BY_ID[id])
    : BUILTINS);
  const names = {};
  const tankCfgs = humans.map((c) => ({ name: c.name, author: '玩家' }));
  const botEntries = [];
  for (let i = humans.length; i < total; i++) {
    if (!picks.length) break;
    const entry = picks[(i - humans.length) % picks.length];
    names[entry.name] = (names[entry.name] || 0) + 1;
    const nm = names[entry.name] > 1 ? entry.name + '·' + names[entry.name] : entry.name;
    tankCfgs.push({ name: nm, author: entry.author || 'AI' });
    botEntries.push(entry);
  }
  const seed = (Date.now() ^ ((Math.random() * 0x7fffffff) | 0)) >>> 0;
  const state = engine.createMatch({
    seed, mapSize: s.mapSize, mode: s.mode, duration: s.duration, rounds: s.rounds, roundTime: s.roundTime,
    items: s.items, lava: s.lava, lavaSpeed: s.lavaSpeed, tanks: tankCfgs, scoreCap: s.scoreCap,
  });
  room.state = state;
  room.phase = 'playing';
  room.bots = {};
  room.botLast = {};
  room.seats = [];
  room.env = {};
  room.pendingEvents = [];
  room.result = null;
  room.seq = 0;
  room.lastStats = 0;
  room.lastSnapAt = 0;
  room.startedAt = Date.now();
  room.nextTick = Date.now();
  room.mapSig = '';
  room.swarm = state.tanks.length > SWARM_TANKS;    // 太多坦克：不跑策略，用内置简易行为
  for (const t of state.tanks) room.env[t.id] = { lava: 0, idle: 0, sudden: 0 };
  // 真人座位（坦克 0 号位起）
  humans.forEach((c, i) => {
    const t = state.tanks[i];
    if (!t) return;
    c.roomCode = room.code;
    c.ready = true;
    room.seats.push({ clientId: c.id, name: c.name, tankId: t.id, botName: '', token: c.token || '' });
  });
  // 机器人（补足到 tankCount）
  botEntries.forEach((entry, k) => {
    const t = state.tanks[humans.length + k];
    if (!t) return;
    if (room.swarm) {
      room.seats.push({ clientId: 0, name: t.name, tankId: t.id, botName: '简易 AI' });
      return;
    }
    const bot = createBot(entry, state.map, (seed ^ ((humans.length + k + 1) * 0x9e3779b9)) >>> 0, { timeout: 120 });
    room.bots[t.id] = bot;
    room.botLast[t.id] = null;
    bot.onStart();
    room.seats.push({ clientId: 0, name: t.name, tankId: t.id, botName: bot.name });
  });
  // 每个人都收到一份带自己坦克 id 的开局消息（观战者 tankId=0）
  for (const c of connectedClients(room)) {
    seatSendStart(c, room, room.seats.find((x) => x.clientId === c.id));
  }
  pushRoomInfo(room);
  pushRoomList();
  return true;
}

// ------------------------------------------------------------------ 模拟
const HUMAN_DEADZONE = 12;
// 超过这个数量：不跑策略沙箱，改用内置简易 AI。
// 服务端所有房间共用同一个事件循环，阈值比浏览器端（80）低得多，避免 30 辆以上房间拖慢全部玩家。
const SWARM_TANKS = 30;
const BOT_BUDGET_MS = 12;    // 单 tick 花在机器人策略上的时间预算（超过后其余机器人复用上次动作）
const CONTROL_EVENTS = new Set(['roundStart', 'wallsOpen', 'roundEnd', 'matchEnd', 'kill', 'netLeave', 'netReconnect']);

function humanAction(state, tank, input) {
  // 注意：JSON 里 NaN 会变成 null，而 isFinite(null) === true。必须严格要求 number，
  // 否则“鼠标移出画布”会被当成瞄准 (0,0)，坦克一直往左上角开。
  if (!input || typeof input.x !== 'number' || typeof input.y !== 'number') return { move: 0, turn: 0, fire: false };
  if (!isFinite(input.x) || !isFinite(input.y)) return { move: 0, turn: 0, fire: false };
  const dx = input.x - tank.x, dy = input.y - tank.y;
  const dist = Math.hypot(dx, dy);
  let turn = 0, move = 0;
  if (dist > 0.5) {
    let diff = Math.atan2(dy, dx) - tank.angle;
    diff = ((diff + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    turn = clamp(diff / (engine.PHYS.turnSpeed * engine.DT), -1, 1);
    if (dist > HUMAN_DEADZONE) {
      const ad = Math.abs(diff);
      const thr = Number.isFinite(input.throttle) ? clamp(input.throttle, 0, 1) : null;
      // 平滑油门：方向越准开得越快；目标在正后方且很近时先倒车拉开空间
      if (thr !== null) {
        // 手机摇杆：推得越轻开得越慢，朝向没对准时先慢慢转
        if (thr <= 0.02) move = 0;
        else if (ad > 2.6 && dist < 46) move = -0.5 * thr;
        else move = thr * (ad > 1.4 ? 0.35 : Math.max(0.45, 0.45 + 0.55 * Math.cos(ad)));
      } else if (ad > 2.6 && dist < 46) move = -0.6;
      else if (ad > 1.4) move = 0.35;
      else move = clamp(0.45 + 0.55 * Math.cos(ad), 0.45, 1);
    }
  }
  return { move, turn, fire: !!input.fire };
}

// 大场面简易 AI：追最近的敌人、对准就开火
function swarmAction(state, t) {
  let best = null, bd = Infinity;
  for (const e of state.tanks) {
    if (!e.alive || e.id === t.id) continue;
    const dx = e.x - t.x, dy = e.y - t.y, d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = e; }
  }
  if (!best) return { move: 0.5, turn: 0.7, fire: false };
  const dx = best.x - t.x, dy = best.y - t.y;
  const dist = Math.sqrt(bd);
  let diff = Math.atan2(dy, dx) - t.angle;
  diff = ((diff + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  const ad = Math.abs(diff);
  const turn = clamp(diff / (engine.PHYS.turnSpeed * engine.DT), -1, 1);
  let move = ad > 1.2 ? 0.3 : dist > 90 ? 1 : 0.45;
  if (t.blocked) move = -0.5;
  return { move, turn, fire: ad < 0.16 && dist < 480 };
}

function queueEvents(room, evs) {
  const pending = room.pendingEvents;
  // 控制事件优先：队列满时挤掉最旧的装饰性事件，保证 roundStart / wallsOpen / roundEnd / matchEnd / kill 不丢
  for (const ev of evs) {
    if (!CONTROL_EVENTS.has(ev.type)) continue;
    if (pending.length >= MAX_EVENTS) {
      const idx = pending.findIndex((e) => !CONTROL_EVENTS.has(e.type));
      if (idx < 0) break;
      pending.splice(idx, 1);
    }
    pending.push(ev);
  }
  for (const ev of evs) {
    if (CONTROL_EVENTS.has(ev.type)) continue;
    if (pending.length >= MAX_EVENTS) break;
    pending.push(ev);
  }
}

function simulate(room) {
  const state = room.state;
  if (!state || room.phase !== 'playing') return;
  if (state.over) { finishMatch(room); return; }
  const actions = new Array(state.tanks.length);
  const many = state.tanks.length > 16;               // 大场面：机器人分帧思考
  const stride = many ? 2 : 1;
  const botStart = performance.now();
  // 座位索引：每 tick 对每个坦克 find 一遍是 O(n²)，300 辆时很可观。
  // 每 tick 重建一次 Map 是 O(n)，比 find 便宜得多，也不用担心“座位变了忘了标脏”。
  const seatByTank = new Map();
  for (const s of room.seats) if (s.clientId) seatByTank.set(s.tankId, s);
  for (let i = 0; i < state.tanks.length; i++) {
    const t = state.tanks[i];
    if (!t.alive) { actions[i] = null; continue; }     // 阵亡坦克不再调用策略（淘汰赛不复活；混战复活等待期也不思考）
    const seat = seatByTank.get(t.id);
    if (seat) {
      const c = clients.get(seat.clientId);
      // 输入超过 2 秒没刷新（切后台 / 网络卡住）就停车，避免坦克带着旧目标一直跑
      const fresh = c && c.ws && !c.ws.closed && c.input && (Date.now() - (c.input.at || 0) < 2000);
      actions[i] = fresh ? humanAction(state, t, c.input) : null;
    } else if (room.swarm) {
      actions[i] = swarmAction(state, t);
    } else {
      const bot = room.bots[t.id];
      if (!bot) { actions[i] = null; continue; }
      const cached = room.botLast[t.id];
      const due = !many || (state.tick + t.id) % stride === 0 || cached === undefined;
      if (!due) { actions[i] = cached; continue; }
      // 单 tick 预算：超过预算后其余机器人复用上次动作，把思考摊到后续 tick，避免 >33ms 的事件循环卡顿
      if (many && cached !== undefined && performance.now() - botStart > BOT_BUDGET_MS) {
        actions[i] = cached;
        continue;
      }
      const act = bot.think(engine.getView(state, t.id));
      room.botLast[t.id] = act;
      actions[i] = act;
    }
  }
  engine.step(state, actions);

  const evs = state.events;
  if (evs.length) {
    for (const ev of evs) {
      if (ev.type === 'kill' && (ev.kind === 'zone' || ev.kind === 'idle' || ev.kind === 'sudden')) {
        const env = room.env[ev.victimId];
        if (env) env[ev.kind === 'zone' ? 'lava' : ev.kind === 'idle' ? 'idle' : 'sudden']++;
      } else if (ev.type === 'roundStart') {
        // 新回合是一张新地图：同步给所有客户端与机器人
        for (const bot of Object.values(room.bots)) { bot.resetMap(state.map); bot.onStart(); }
        broadcast(room, { t: 'map', map: mapJSON(state.map) });
      } else if (ev.type === 'wallsOpen') {
        // 决胜时刻隔墙全部消失：机器人换图，客户端也要收到新地图（否则还在画/撞已拆掉的墙）
        for (const bot of Object.values(room.bots)) bot.resetMap(state.map);
        broadcast(room, { t: 'map', map: mapJSON(state.map) });
      }
    }
    queueEvents(room, evs);
  }
  if (state.over) finishMatch(room);
}

function finishMatch(room) {
  if (room.phase === 'ended') return;
  room.phase = 'ended';
  const state = room.state;
  room.result = {
    reason: state.result ? state.result.reason : (state.endReason || 'time'),
    time: state.time,
    standings: state.result ? state.result.standings : engine.getStandings(state),
    env: room.env,
  };
  room.bots = {};
  room.botLast = {};
  broadcast(room, { t: 'over', result: room.result });
  // 结算后再补一份完整快照，客户端可以把最后一帧画完
  sendSnapshot(room, true);
  pushRoomInfo(room);
  pushRoomList();
}

// ------------------------------------------------------------------ 快照
const KIND_CODE = { bullet: 0, big: 1, missile: 2 };

function tankRow(t) {
  let flags = t.alive ? 1 : 0;
  if (t.effects.shield) flags |= 2;
  if (t.effects.cloak) flags |= 4;
  if (t.effects.rapid) flags |= 8;
  if (t.effects.speed) flags |= 16;
  return [
    t.id, Math.round(t.x), Math.round(t.y), r2(t.angle), t.hp, flags,
    r2(t.cooldown), r1(t.idle), r1(t.burn), r1(t.protect), r1(t.flash), r1(t.move),
    t.alive ? 0 : r1(t.respawn || 0),
  ];
}

function sendSnapshot(room, force) {
  if (!room.state || (room.phase !== 'playing' && room.phase !== 'ended')) return;
  const state = room.state;
  const z = state.zone;
  const snap = {
    t: 'snap', tick: state.tick, time: r2(state.time), round: state.round, roundTime: r2(state.roundTime), phase: state.phase,
    zone: z ? [z.level, z.maxLevel, (function () { const n = engine.zoneNextIn(state); return n == null ? null : r2(Math.max(0, n)); })()] : null,
    sudden: state.sudden ? [r1(state.sudden.left), r1(state.sudden.nextDrain)] : null,
    solo: state.mode === 'score' ? r2(Math.max(0, state.config.soloHold - state.soloTimer)) : null,
    tanks: state.tanks.map(tankRow),
    bullets: state.bullets.map((b) => [b.id, b.owner, Math.round(b.x), Math.round(b.y), r2(b.angle), KIND_CODE[b.kind] || 0, b.ghost ? 1 : 0]),
    items: state.items.map((it) => [it.type, Math.round(it.x), Math.round(it.y), it.id, r1(it.ttl)]),
    beams: state.beams.map((bm) => [bm.owner, r1(bm.ttl), bm.points.map((p) => [Math.round(p.x), Math.round(p.y)])]),
    ev: [],
  };
  if (room.pendingEvents.length) {
    snap.ev = room.pendingEvents.slice(0, MAX_EVENTS);
    room.pendingEvents = room.pendingEvents.slice(snap.ev.length);
  }
  const payload = JSON.stringify(snap);
  for (const c of connectedClients(room)) sendRaw(c, payload);

  // 统计（击杀/命中/道具）与效果剩余时间：3Hz 就够了，省带宽
  const now = Date.now();
  if (force || now - room.lastStats >= STATS_EVERY_MS) {
    room.lastStats = now;
    const rows = state.tanks.map((t) => [
      t.id, t.kills, t.deaths, t.wins, t.damageDealt, t.shots, t.hits, t.items, t.selfKills,
      t.effects && Object.keys(t.effects).length ? Object.keys(t.effects).map((k) => [k, r1(t.effects[k])]) : 0,
    ]);
    broadcast(room, { t: 'stats', rows });
  }
}

// ------------------------------------------------------------------ 主循环
setInterval(() => {
  const now = Date.now();
  const stepMs = 1000 / TICK;
  for (const room of rooms.values()) {
    if (room.phase !== 'playing' || !room.state) continue;
    if (room.nextTick < now - 250) room.nextTick = now - 250;   // 卡顿后不要疯狂追帧
    let guard = 0;
    while (now >= room.nextTick && guard < 3 && room.phase === 'playing') {
      room.nextTick += stepMs;
      guard++;
      try { simulate(room); } catch (e) { console.error('[room ' + room.code + '] 模拟异常：' + e.message); }
      if (room.phase !== 'playing') break;   // 对局已结束：不要在对局结束后继续追赶模拟
    }
    room.seq++;
    if (now - room.lastSnapAt >= 1000 / SNAPSHOT_HZ) {
      room.lastSnapAt = now;
      try { sendSnapshot(room); } catch (e) { console.error('[room ' + room.code + '] 快照异常：' + e.message); }
    }
  }
  // 清理太久没人管的房间 + 空房重连宽限期
  for (const room of rooms.values()) {
    const emptyMs = now - (room.emptySince || 0);
    // 空房宽限：对局中给断线玩家留 90 秒重连窗口，普通空房 30 秒
    const grace = room.phase === 'playing' ? 90 * 1000 : 30 * 1000;
    if (room.emptySince && connectedClients(room).length === 0 && emptyMs > grace) {
      if (room.phase === 'playing') room.phase = 'ended';
      rooms.delete(room.code);
      pushRoomList();
      continue;
    }
    // 结算后没人回来坐下的房间：30 秒后开始计“空房”，不再等 idle 20 分钟
    // （否则玩家在结算页挂着不退，房间会一直占着一个名额）
    if (room.phase === 'ended' && !room.emptySince && connectedClients(room).length === 0) room.emptySince = now;
    const idle = now - room.lastTouch;
    // 对局中的房间由保活定时器续期；ended 房间要真正按“结束后保留时长”清理
    if (idle > (CFG.roomIdleMs || ROOM_IDLE_MS)) {
      // 删房前必须通知房里的人，并清掉每条连接上的房间状态：
      // 否则客户端收到 fatal 后本地已回大厅，服务端仍认为它在已删除的房间里，
      // 之后的 create/join 会被 client.roomCode 静默拦住（点“加入房间”永远没反应）。
      broadcast(room, { t: 'err', msg: '房间长时间无活动，已关闭', fatal: true });
      for (const id of room.memberIds) {
        const c = clients.get(id);
        if (!c) continue;
        c.roomCode = null; c.ready = false; c.spectator = false; c.input = null;
      }
      rooms.delete(room.code);
      pushRoomList();
    }
  }
}, 8);

// 房间保活：每次有人说话就刷新
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.phase === 'playing') room.lastTouch = Date.now();
  }
}, 30000);

// ------------------------------------------------------------------ WebSocket 行为
function handleMessage(client, text) {
  const now = Date.now();
  client.msgCount = (now - client.msgWindowStart > 1000) ? 1 : client.msgCount + 1;
  if (now - client.msgWindowStart > 1000) client.msgWindowStart = now;
  if (client.msgCount > MSG_BUDGET) return;

  let msg;
  try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg !== 'object') return;
  const room = rooms.get(client.roomCode);

  // 大厅里的聊天、准备、心跳也算“房间活跃”：不能只靠 settings/start 续期，
  // 否则一屋子人在大厅聊得正欢，20 分钟后房间照样被当空闲回收。
  if (room && (msg.t === 'ping' || msg.t === 'rooms' || msg.t === 'chat' || msg.t === 'ready')) room.lastTouch = now;

  switch (msg.t) {
    case 'hello': {
      client.name = cleanName(msg.name, '玩家' + client.id);
      // 重连票据：客户端在 sessionStorage 里保存，重连时原样带回来。
      // 首次握手用客户端生成的票据，之后连接沿用服务端记录的票据（欢迎消息会回带，避免两边不一致）。
      client.token = String(msg.token || client.token || '').slice(0, 64);
      send(client, { t: 'welcome', id: client.id, name: client.name, server: CFG.name, version: VERSION, token: client.token, rooms: roomsPublic(), ais: BUILTIN_LIST });
      break;
    }
    case 'ping':
      send(client, { t: 'pong', n: msg.n });
      break;
    case 'rooms':
      send(client, { t: 'rooms', rooms: roomsPublic() });
      break;
    case 'create': {
      // 房间可能已被空闲回收：清掉悬空的 roomCode，避免玩家在大厅点“创建”永远没反应
      if (client.roomCode && !rooms.has(client.roomCode)) client.roomCode = null;
      if (client.roomCode) return;
      if (rooms.size >= CFG.maxRooms) { send(client, { t: 'err', msg: '房间太多了，稍后再试' }); return; }
      const code = newCode();
      const settings = sanitizeSettings(msg.settings);
      const room = {
        code, hostId: client.id, hostName: client.name, settings,
        phase: 'lobby', memberIds: [client.id], seats: [], bots: {}, state: null,
        env: {}, pendingEvents: [], result: null, seq: 0, nextTick: 0, lastStats: 0, lastSnapAt: 0, lastTouch: Date.now(), emptySince: 0,
      };
      rooms.set(code, room);
      client.roomCode = code; client.ready = false;
      send(client, { t: 'room', room: roomInfo(room, client) });
      pushRoomList();
      break;
    }
    case 'join': {
      if (client.roomCode && !rooms.has(client.roomCode)) client.roomCode = null;
      if (client.roomCode) return;
      const target = rooms.get(String(msg.code || '').toUpperCase());
      if (!target) { send(client, { t: 'err', msg: '房间不存在（代码可能过期了）' }); return; }
      // 观战意图最先解析：带 spectator 的 join 绝不能被“token 恢复”分支抢走座位
      const wantSpec = !!(msg.spectator || client.spectator);
      // 先校验再加入：同 token 的旧连接会被踢掉，不占新连接的名额；
      // 若新连接随后因房间满/已开局被拒，绝不能已经把旧窗口踢下线。
      const allConnected = connectedClients(target);
      const humans = allConnected.filter((c) => !c.spectator);
      const sameToken = (c) => !!(client.token && c.token === client.token);
      const sameHuman = humans.find(sameToken);
      const sameSpec = allConnected.find((c) => c.spectator && sameToken(c));
      const playing = target.phase === 'playing';
      const canResume = !wantSpec && playing && !!target.state && !!client.token &&
        target.seats.some((x) => x.token === client.token);
      const humansAfter = humans.length - (sameHuman ? 1 : 0);
      const specsAfter = allConnected.filter((c) => c.spectator).length - (sameSpec ? 1 : 0);
      const full = humansAfter >= Math.min(CFG.maxPlayersPerRoom, target.settings.tankCount);
      // 观战人数也要有上限：不限制的话一个房间可以无限堆观战连接，快照广播把带宽和内存吃满
      if (wantSpec && specsAfter >= CFG.maxSpectatorsPerRoom) { send(client, { t: 'err', msg: '观战人数已满' }); return; }
      if (playing && !wantSpec && !canResume) { send(client, { t: 'err', msg: '这局已经在打了，等结束再来（也可以点“观战”）' }); return; }
      if (full && !wantSpec && !canResume) { send(client, { t: 'err', msg: '房间满了（也可以观战）' }); return; }
      // 同一玩家（同 token）在本房间开第二条连接时，旧连接必须先下线：
      // 否则两条连接都能操控同一辆坦克、都能刷屏，也是“把旧连接留在后台继续输入”的漏洞。
      if (client.token) kickPreviousConnection(client, client.token, target.code);
      // 断线重连：凭 token 回到原来的座位（AI 会把坦克交还）。只对非观战连接生效。
      if (!wantSpec && target.phase === 'playing' && target.state && client.token) {
        const seat = target.seats.find((x) => x.token && x.token === client.token && !x.clientId);
        if (seat) {
          seat.clientId = client.id; seat.botName = '';
          // 旧房主被同 token 第二连接踢掉后 hostId 会变成 0：坐回来的这连接要接管房主，
          // 否则对局结束后没人能开始下一局 / 改设置。
          if (!target.hostId) { target.hostId = client.id; target.hostName = client.name; }
          delete target.bots[seat.tankId];
          delete target.botLast[seat.tankId];
          if (target.memberIds.indexOf(client.id) < 0) target.memberIds.push(client.id);
          client.roomCode = target.code; client.ready = true; client.spectator = false;
          target.lastTouch = Date.now(); target.emptySince = 0;
          target.pendingEvents.push({ type: 'netReconnect', name: client.name });
          seatSendStart(client, target, seat);
          pushRoomInfo(target);
          pushRoomList();
          return;
        }
      }
      // 同名自动加后缀
      const names = connectedClients(target).map((c) => c.name);
      if (names.indexOf(client.name) >= 0) {
        let n = 2;
        while (names.indexOf(client.name + '·' + n) >= 0) n++;
        client.name = client.name + '·' + n;
      }
      target.memberIds.push(client.id);
      // 房主自己的第二个窗口把旧连接踢掉后，房间里可能一个带房主身份的连接都不剩
      // （极端情况：建房后只开了两个自己的窗口）。新加入的真人补位当房主。
      if (!wantSpec && !target.hostId) { target.hostId = client.id; target.hostName = client.name; }
      target.lastTouch = Date.now(); target.emptySince = 0;
      client.roomCode = target.code; client.ready = false; client.spectator = wantSpec;
      // 对局中作为观战者加入：立刻补一份开局镜像（配置 + 地图），后续靠快照
      if (playing && target.state) seatSendStart(client, target, null);
      pushRoomInfo(target);
      pushRoomList();
      break;
    }
    case 'leave':
      leaveRoom(client, 'leave');
      send(client, { t: 'left' });
      pushRoomList();
      break;
    case 'chat': {
      if (!room) return;
      const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!text) return;
      const now = Date.now();
      if (now - (client.lastChatAt || 0) < 500) { send(client, { t: 'err', msg: '发得太快了，稍等一下' }); return; }
      client.lastChatAt = now;
      broadcast(room, { t: 'chat', from: client.name || ('玩家' + client.id), text, at: now });
      break;
    }
    case 'ready': {
      if (!room || client.spectator) return;   // 观战者不参与准备（否则房间面板会出现“观战中 · 已准备”）
      client.ready = !!msg.on;
      pushRoomInfo(room);
      break;
    }
    case 'ai': {
      if (!room || room.phase === 'playing') return;
      if (client.id !== room.hostId) { send(client, { t: 'err', msg: '只有房主能选择电脑策略' }); return; }
      room.settings.ai = sanitizeSettings(Object.assign({}, room.settings, { ai: msg.ids })).ai;
      pushRoomInfo(room);
      break;
    }
    case 'settings': {
      if (!room || room.phase === 'playing') return;
      if (client.id !== room.hostId) { send(client, { t: 'err', msg: '只有房主能修改房间设置' }); return; }
      const src = msg.settings || {};
      const patch = {};
      ['mode', 'scoreCap', 'tankCount', 'mapSize', 'items', 'lava', 'lavaSpeed', 'rounds', 'roundTime', 'duration'].forEach((k) => {
        if (src[k] !== undefined) patch[k] = src[k];
      });
      room.settings = sanitizeSettings(Object.assign({}, room.settings, patch));
      // 已在房间里的真人都必须有座位：观战者不占坦克，不计入下限
      const need = connectedClients(room).filter((c) => !c.spectator).length;
      if (room.settings.tankCount < need) room.settings.tankCount = need;
      pushRoomInfo(room);
      break;
    }
    case 'start': {
      if (!room || room.phase === 'playing') return;
      if (client.id !== room.hostId) { send(client, { t: 'err', msg: '只有房主能开始对局' }); return; }
      if (client.spectator) { send(client, { t: 'err', msg: '观战者不能开始对局' }); return; }
      const waiting = connectedClients(room).filter((c) => !c.spectator && c.id !== room.hostId && !c.ready);
      if (waiting.length) {
        send(client, { t: 'err', msg: '还有玩家没准备：' + waiting.map((c) => c.name || ('玩家' + c.id)).join('、') });
        return;
      }
      room.lastTouch = Date.now();
      if (!startMatch(room)) { send(client, { t: 'err', msg: '房间里没有可参战的真人玩家' }); return; }
      break;
    }
    case 'in': {
      if (!room || room.phase !== 'playing') return;
      if (client.spectator) return;                     // 观战者不操控坦克（防御性双保险：观战连接本来就没有 seat）
      const seat = room.seats.find((s) => s.clientId === client.id);
      if (!seat) return;
      client.input = {
        // 严格 number 判断：JSON 会把 NaN 序列化成 null，isFinite(null) 却是 true，
        // 不拦住的话“鼠标移出画布”会被当成瞄准 (0,0)。
        x: typeof msg.x === 'number' && isFinite(msg.x) ? clamp(msg.x, -10000, 10000) : NaN,
        y: typeof msg.y === 'number' && isFinite(msg.y) ? clamp(msg.y, -10000, 10000) : NaN,
        fire: !!msg.fire,
        // 手机摇杆油门（0..1）：不保存的话服务器永远走桌面鼠标分支，轻推≠低速、
        // 客户端预测与权威模拟也会持续漂移
        throttle: (typeof msg.throttle === 'number' && isFinite(msg.throttle)) ? clamp(msg.throttle, 0, 1) : null,
        at: Date.now(),
      };
      break;
    }
    default:
      break;
  }
}

attachWebSocket(server, {
  path: '/ws',
  onConnection(ws) {
    const client = {
      id: nextClientId++, name: '', ws, roomCode: null, ready: false, input: null,
      msgCount: 0, msgWindowStart: Date.now(),
    };
    clients.set(client.id, client);
    send(client, { t: 'welcome', id: client.id, name: '', server: CFG.name, version: VERSION, rooms: roomsPublic() });
    ws.on('message', (text) => handleMessage(client, text));
    ws.on('close', () => {
      clients.delete(client.id);
      // 双连接场景：这条连接可能已经被同 token 的新连接顶替（leaveRoom 里已把它踢出房间），
      // 此时 roomCode 为空，不能再去“离开”一次，否则会把新连接的座位清掉
      if (client.roomCode) leaveRoom(client, 'disconnect');
      pushRoomList();
    });
  },
});

// ------------------------------------------------------------------ 启动
function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

server.on('error', (e) => {
  const msg = e && e.code === 'EADDRINUSE' ? `端口 ${CFG.port} 已被占用，请换一个端口或先关闭占用它的程序`
    : e && e.code === 'EACCES' ? `没有权限监听 ${CFG.host}:${CFG.port}`
      : (e && e.message ? e.message : String(e));
  console.error('服务器启动失败：' + msg);
  process.exit(1);
});

server.listen(CFG.port, CFG.host, () => {
  console.log('▦ ' + CFG.name + ' 已启动（v' + VERSION + '）');
  console.log('   本机：    http://127.0.0.1:' + CFG.port + '/');
  for (const ip of lanAddresses()) console.log('   内网/局域网：http://' + ip + ':' + CFG.port + '/');
  console.log('   接口：    WS /ws · GET /api/status · GET /api/rooms');
  if (CFG.host !== '127.0.0.1') {
    console.log('   提示：别人连不上时，检查云安全组与本机防火墙是否放行 TCP ' + CFG.port + '（README 有说明）。');
  }
  console.log('   Ctrl+C 停止。');
});