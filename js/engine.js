/**
 * engine.js —— 像素坦克竞技场 · 确定性模拟引擎（纯逻辑，不依赖 DOM / 浏览器）
 *
 * 浏览器：<script src="engine.js"> 之后得到全局函数 createTankEngine()
 * Node  ：const createTankEngine = require('./js/engine.js')
 *
 * 用法：
 *   const E = createTankEngine();
 *   const state = E.createMatch({ seed: 42, mapSize: 'medium', mode: 'arena', duration: 180,
 *                                 tanks: [{ name: 'A' }, { name: 'B' }] });
 *   E.step(state, [{ move: 1, turn: 0, fire: false }, null]);   // 每个 tick 调用一次，30 tick/s
 *   state.events 里是本 tick 发生的事件（射击、爆炸、击杀、拾取……），供渲染与日志使用
 *
 * 约定：世界坐标以像素为单位，x 向右、y 向下；角度为弧度，0 表示朝右，顺时针为正。
 */
function createTankEngine() {
  'use strict';

  const CELL = 32;            // 单个迷宫格子的边长（世界像素）
  const WALL_T = 4;           // 墙体厚度
  const TICK_RATE = 30;       // 模拟频率
  const DT = 1 / TICK_RATE;
  const MAX_TANKS = 300;     // 引擎实际模拟上限（界面里的“上限”可以填任意值，但超过它的部分不会上场）
  const ZONE_BURN = 1.5;       // 熔岩：站在里面每满这么久扣 1 点生命
  const ZONE_COOL = 0.5;       // 熔岩热量：离开熔岩后按这个比例慢慢冷却（在边缘反复进出照样会烧起来）
  // 决胜时刻（淘汰赛 + 熔岩蔓延）：最后一圈熔岩涌入的瞬间，迷宫内部隔墙全部消失，回合不再受时限约束，
  // 改为最多再进行 SUDDEN_TIME 秒；期间所有存活坦克每 SUDDEN_DRAIN 秒失去 1 点生命，保证能决出胜者
  const SUDDEN_TIME = 45;
  const SUDDEN_DRAIN = 5;
  const TAU = Math.PI * 2;

  // 物理与战斗参数（策略侧可通过 api.physics 读到同样的数值）
  const PHYS = {
    tankRadius: 7,        // 坦克碰撞半径（圆形碰撞体）
    tankSpeed: 48,        // 前进速度 px/s（1.5 格/秒）
    reverseFactor: 0.6,   // 倒车速度比例
    turnSpeed: 3.2,       // 转向速度 rad/s
    maxHp: 3,
    bulletRadius: 1.5,
    bulletSpeed: 120,     // 子弹速度 px/s
    bulletLife: 9,        // 子弹最长存活秒数
    bulletBounces: 6,     // 子弹可反弹次数（再撞一次墙则消失）
    fireCooldown: 0.35,   // 射击间隔
    maxBullets: 3,        // 单辆坦克同时在场的子弹上限
    selfHitGrace: 0.25,   // 自己的子弹在这段时间内不会打到自己
    spawnProtect: 1.5,    // 出生保护（开火会立即解除）
    respawnDelay: 3.0,    // 限时混战模式的复活等待
    // 罚站规则：离开锚点半径 idleRadius 像素才算“动过”。原地不动满 idleBurn 秒开始掉血，
    // 之后每 idlePeriod 秒扣 1 点生命；idleWarn 秒起界面给出警告。
    idleRadius: 24,
    idleWarn: 5,
    idleBurn: 8,
    idlePeriod: 2,
  };

  const MAP_SIZES = {
    small: { label: '小', cols: 19, rows: 11 },
    medium: { label: '中', cols: 25, rows: 15 },
    large: { label: '大', cols: 31, rows: 19 },
  };

  // 道具：duration 为 0 表示立即生效
  const ITEM_TYPES = {
    rapid:  { name: '速射',   desc: '射速大幅提升，同时在场子弹上限提高到 6', duration: 10, weight: 14, color: '#ffcd75' },
    spread: { name: '散射',   desc: '每次射击打出 3 发扇形子弹',             duration: 10, weight: 10, color: '#ef7d57' },
    big:    { name: '重炮',   desc: '子弹更大、可穿透坦克、可反弹 4 次',     duration: 10, weight: 8,  color: '#b13e53' },
    laser:  { name: '激光',   desc: '射击变为瞬间命中的反弹激光束',           duration: 6,  weight: 6,  color: '#73eff7' },
    homing: { name: '追踪弹', desc: '子弹会自动转向视野内的敌人',             duration: 10, weight: 8,  color: '#b085f5' },
    shield: { name: '护盾',   desc: '抵挡一次伤害',                           duration: 20, weight: 12, color: '#41a6f6' },
    speed:  { name: '加速',   desc: '移动速度 ×1.55，转向速度 ×1.35',         duration: 10, weight: 12, color: '#a7f070' },
    bounce: { name: '弹跳',   desc: '子弹可反弹 8 次，存活 12 秒',            duration: 12, weight: 8,  color: '#2fd1b5' },
    ghost:  { name: '穿墙弹', desc: '子弹无视墙体直线飞行 1.5 秒',            duration: 8,  weight: 5,  color: '#d8e6e0' },
    cloak:  { name: '隐身',   desc: '敌方策略看不见你（子弹仍会被看见）',     duration: 8,  weight: 5,  color: '#8a97d6' },
    repair: { name: '维修',   desc: '立即恢复 2 点生命',                      duration: 0,  weight: 12, color: '#38b764' },
  };
  const ITEM_KEYS = Object.keys(ITEM_TYPES);
  const ITEM_TOTAL_WEIGHT = ITEM_KEYS.reduce((s, k) => s + ITEM_TYPES[k].weight, 0);

  const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]]; // 上、右、下、左（dir 编号 0..3）
  const NO_ACTION = { move: 0, turn: 0, fire: false };

  // ---------------------------------------------------------------- 基础工具
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
  function normAngle(a) { a = a % TAU; if (a > Math.PI) a -= TAU; else if (a < -Math.PI) a += TAU; return a; }
  function angleDiff(from, to) { return normAngle(to - from); }

  // 可复现的伪随机数（mulberry32）
  function makeRng(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hashSeed(str) {
    let h = 2166136261;
    str = String(str);
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function deriveSeed(seed, n) {
    return (Math.imul((seed ^ 0x9e3779b9) >>> 0, 2654435761) + Math.imul(n + 1, 40503)) >>> 0;
  }
  // 第 round 回合的地图种子。引擎与策略沙箱都必须经由这两个函数拿地图，保证双方看到同一张迷宫
  function roundMapSeed(seed, round) {
    return deriveSeed(seed >>> 0, Math.max(1, Math.round(round || 1)) - 1);
  }
  function buildRoundMap(seed, cols, rows, round, maze) {
    return buildMap(cols, rows, roundMapSeed(seed, round), maze || null);
  }

  // ---------------------------------------------------------------- 迷宫生成
  function generateMaze(rng, cols, rows, opts) {
    opts = opts || {};
    const braid = opts.braid != null ? opts.braid : 0.55;                 // 打通死胡同的概率
    const rooms = opts.rooms != null ? opts.rooms : Math.max(2, Math.round(cols * rows / 70));
    const v = new Uint8Array(cols * rows).fill(1); // v[cy*cols+cx]：(cx,cy) 与 (cx+1,cy) 之间的墙
    const h = new Uint8Array(cols * rows).fill(1); // h[cy*cols+cx]：(cx,cy) 与 (cx,cy+1) 之间的墙
    const idx = (cx, cy) => cy * cols + cx;
    const removeBetween = (cx, cy, nx, ny) => {
      if (nx === cx + 1) v[idx(cx, cy)] = 0;
      else if (nx === cx - 1) v[idx(nx, cy)] = 0;
      else if (ny === cy + 1) h[idx(cx, cy)] = 0;
      else h[idx(cx, ny)] = 0;
    };

    // 1) 递归回溯：生成一棵生成树（完美迷宫，任意两格连通）
    const visited = new Uint8Array(cols * rows);
    const start = (rng() * cols * rows) | 0;
    const stack = [start];
    visited[start] = 1;
    while (stack.length) {
      const cur = stack[stack.length - 1];
      const cx = cur % cols, cy = (cur / cols) | 0;
      const cand = [];
      for (let d = 0; d < 4; d++) {
        const nx = cx + DIRS[d][0], ny = cy + DIRS[d][1];
        if (nx >= 0 && ny >= 0 && nx < cols && ny < rows && !visited[idx(nx, ny)]) cand.push(d);
      }
      if (!cand.length) { stack.pop(); continue; }
      const d = cand[(rng() * cand.length) | 0];
      const nx = cx + DIRS[d][0], ny = cy + DIRS[d][1];
      removeBetween(cx, cy, nx, ny);
      visited[idx(nx, ny)] = 1;
      stack.push(idx(nx, ny));
    }

    // 2) 打通一部分死胡同，形成环路，让地图有多条路线
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const closed = [];
        let border = 0;
        for (let d = 0; d < 4; d++) {
          const nx = cx + DIRS[d][0], ny = cy + DIRS[d][1];
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) { border++; continue; }
          if (hasWallBetween(v, h, cols, cx, cy, nx, ny)) closed.push(d);
        }
        if (closed.length + border === 3 && closed.length && rng() < braid) {
          const d = closed[(rng() * closed.length) | 0];
          removeBetween(cx, cy, cx + DIRS[d][0], cy + DIRS[d][1]);
        }
      }
    }

    // 3) 挖几个小房间（开阔区域，便于周旋）
    for (let r = 0; r < rooms; r++) {
      const rw = 2 + ((rng() * 2) | 0), rh = 2 + ((rng() * 2) | 0);
      const x0 = (rng() * (cols - rw + 1)) | 0, y0 = (rng() * (rows - rh + 1)) | 0;
      for (let y = y0; y < y0 + rh; y++) {
        for (let x = x0; x < x0 + rw; x++) {
          if (x + 1 < x0 + rw) v[idx(x, y)] = 0;
          if (y + 1 < y0 + rh) h[idx(x, y)] = 0;
        }
      }
    }
    // 3b) 中央竞技场：地图正中这一圈（熔岩收完后的最终安全区，见 setupZone）保证互相连通，
    //     否则幸存者会被墙隔开、隔着熔岩干等到时间结束。中间一行完全打通，上下两行每一格都能
    //     通到中间一行；上下两行之间的竖墙原样保留，当作掩体
    {
      const L = Math.max(1, Math.floor((Math.min(cols, rows) - 3) / 2));
      const x0 = L, x1 = cols - 1 - L, y0 = L, y1 = rows - 1 - L, ym = ((y0 + y1) / 2) | 0;
      for (let x = x0; x <= x1; x++) {
        if (x < x1) v[idx(x, ym)] = 0;
        h[idx(x, y0)] = 0;
        h[idx(x, ym)] = 0;
      }
    }
    // 3c) 熔岩圈每收一圈，剩下的安全区都必须连通：迷宫大体是树形的，去掉最外面一圈格子会把
    //     里面切碎成好几块，坦克会被困在小块里出不来（踩熔岩掉血，或者被罚站规则烧死）。
    //     从最里面一圈往外逐圈处理：把这一圈安全区分成互不相连的几块，每块只打通一堵墙，
    //     连到已经连通的那部分上（生成树），这样既能连成一片，又不多开墙
    {
      const full = Math.max(1, Math.floor((Math.min(cols, rows) - 3) / 2));
      for (let lv = full - 1; lv >= 1; lv--) {
        const inZone = (x, y) => x >= lv && y >= lv && x < cols - lv && y < rows - lv;
        const label = new Int16Array(cols * rows).fill(-1);
        const queue = [];
        // 0 号块 = 更里面那一圈（由 3b 和上一轮处理保证连通）
        for (let y = lv + 1; y < rows - lv - 1; y++) for (let x = lv + 1; x < cols - lv - 1; x++) { label[y * cols + x] = 0; queue.push(x, y); }
        for (let head = 0; head < queue.length; head += 2) {
          const x = queue[head], y = queue[head + 1];
          for (let d = 0; d < 4; d++) {
            const nx = x + DIRS[d][0], ny = y + DIRS[d][1];
            if (inZone(nx, ny) && label[ny * cols + nx] < 0 && !hasWallBetween(v, h, cols, x, y, nx, ny)) { label[ny * cols + nx] = 0; queue.push(nx, ny); }
          }
        }
        // 其余各块依次编号
        let blocks = 0;
        for (let y = lv; y < rows - lv; y++) for (let x = lv; x < cols - lv; x++) {
          if (label[y * cols + x] >= 0) continue;
          blocks++;
          label[y * cols + x] = blocks;
          queue.push(x, y);
          for (let head = queue.length - 2; head < queue.length; head += 2) {
            const qx = queue[head], qy = queue[head + 1];
            for (let d = 0; d < 4; d++) {
              const nx = qx + DIRS[d][0], ny = qy + DIRS[d][1];
              if (inZone(nx, ny) && label[ny * cols + nx] < 0 && !hasWallBetween(v, h, cols, qx, qy, nx, ny)) { label[ny * cols + nx] = blocks; queue.push(nx, ny); }
            }
          }
        }
        if (!blocks) continue;
        // 相邻两块之间的墙（每一对只记第一堵）
        const link = new Map();
        for (let y = lv; y < rows - lv; y++) for (let x = lv; x < cols - lv; x++) {
          for (let d = 1; d < 3; d++) {
            const nx = x + DIRS[d][0], ny = y + DIRS[d][1];
            if (!inZone(nx, ny)) continue;
            const a = label[y * cols + x], b = label[ny * cols + nx];
            if (a === b || !hasWallBetween(v, h, cols, x, y, nx, ny)) continue;
            const key = Math.min(a, b) * 4096 + Math.max(a, b);
            if (!link.has(key)) link.set(key, [x, y, nx, ny]);
          }
        }
        // 从 0 号块出发走一遍生成树，树上的每条边打通一堵墙
        const joined = new Uint8Array(blocks + 1);
        joined[0] = 1;
        for (let grew = true; grew; ) {
          grew = false;
          for (const [key, w] of link) {
            const a = Math.floor(key / 4096), b = key % 4096;
            if (joined[a] === joined[b]) continue;
            removeBetween(w[0], w[1], w[2], w[3]);
            joined[a] = joined[b] = 1;
            grew = true;
          }
        }
      }
    }
    return { v, h };
  }

  function hasWallBetween(v, h, cols, cx, cy, nx, ny) {
    if (nx === cx + 1) return !!v[cy * cols + cx];
    if (nx === cx - 1) return !!v[cy * cols + nx];
    if (ny === cy + 1) return !!h[cy * cols + cx];
    return !!h[ny * cols + cx];
  }

  // dir：0 上、1 右、2 下、3 左；返回从 (cx,cy) 沿 dir 走是否没有墙
  function cellOpen(map, cx, cy, dir) {
    const cols = map.cols, rows = map.rows;
    if (cx < 0 || cy < 0 || cx >= cols || cy >= rows) return false;
    if (dir === 0) return cy > 0 && !map.h[(cy - 1) * cols + cx];
    if (dir === 2) return cy < rows - 1 && !map.h[cy * cols + cx];
    if (dir === 1) return cx < cols - 1 && !map.v[cy * cols + cx];
    return cx > 0 && !map.v[cy * cols + cx - 1];
  }

  function buildMap(cols, rows, seed, opts) {
    const rng = makeRng(seed);
    const maze = generateMaze(rng, cols, rows, opts);
    const S = CELL, T = WALL_T, W = cols * S, H = rows * S;
    const walls = [
      { x: -T / 2, y: -T / 2, w: T, h: H + T },
      { x: W - T / 2, y: -T / 2, w: T, h: H + T },
      { x: -T / 2, y: -T / 2, w: W + T, h: T },
      { x: -T / 2, y: H - T / 2, w: W + T, h: T },
    ];
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const i = cy * cols + cx;
        if (cx < cols - 1 && maze.v[i]) walls.push({ x: (cx + 1) * S - T / 2, y: cy * S - T / 2, w: T, h: S + T });
        if (cy < rows - 1 && maze.h[i]) walls.push({ x: cx * S - T / 2, y: (cy + 1) * S - T / 2, w: S + T, h: T });
      }
    }
    const map = {
      cols, rows, cellSize: S, wallThickness: T, width: W, height: H,
      v: maze.v, h: maze.h, walls, buckets: null, gw: 0, gh: 0, seed, open: false,
    };
    rebuildBuckets(map);
    return map;
  }

  // 空间索引：每个格子对应所有与该格相交的墙（含边界外一圈）
  function rebuildBuckets(map) {
    const { cols, rows, walls } = map, S = map.cellSize;
    const gw = cols + 2, gh = rows + 2;
    const buckets = new Array(gw * gh);
    for (let i = 0; i < buckets.length; i++) buckets[i] = [];
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const x0 = Math.max(-1, Math.floor(w.x / S)), x1 = Math.min(cols, Math.floor((w.x + w.w) / S));
      const y0 = Math.max(-1, Math.floor(w.y / S)), y1 = Math.min(rows, Math.floor((w.y + w.h) / S));
      for (let by = y0; by <= y1; by++) {
        for (let bx = x0; bx <= x1; bx++) buckets[(by + 1) * gw + (bx + 1)].push(w);
      }
    }
    map.buckets = buckets; map.gw = gw; map.gh = gh;
  }

  // 决胜时刻：拆掉迷宫内部所有隔墙，只留下地图四周的边界。
  // 原地修改（v、h 清零，walls 只留前 4 面边界墙），map 对象的引用保持不变，已拿到它的策略沙箱不会失效
  function openWalls(map) {
    if (map.open) return false;
    map.v.fill(0); map.h.fill(0);
    map.walls.length = 4;            // buildMap 最先放进去的 4 面正是边界墙
    rebuildBuckets(map);
    map.open = true;
    return true;
  }

  function wallsNear(map, x, y) {
    const S = map.cellSize;
    let bx = Math.floor(x / S) + 1, by = Math.floor(y / S) + 1;
    if (bx < 0) bx = 0; else if (bx >= map.gw) bx = map.gw - 1;
    if (by < 0) by = 0; else if (by >= map.gh) by = map.gh - 1;
    return map.buckets[by * map.gw + bx];
  }

  // ---------------------------------------------------------------- 碰撞几何
  // 把半径 r 的圆从墙里推出来；返回 { x, y, hit, nx, ny }（nx,ny 为最后一次推出的法线）
  function resolveCircle(map, x, y, r) {
    let hit = false, nx = 0, ny = 0;
    for (let iter = 0; iter < 4; iter++) {
      let moved = false;
      const list = wallsNear(map, x, y);
      for (let i = 0; i < list.length; i++) {
        const w = list[i];
        const px = clamp(x, w.x, w.x + w.w), py = clamp(y, w.y, w.y + w.h);
        const dx = x - px, dy = y - py, d2 = dx * dx + dy * dy;
        if (d2 >= r * r) continue;
        hit = true; moved = true;
        if (d2 > 1e-9) {
          const d = Math.sqrt(d2), push = r - d + 0.001;
          nx = dx / d; ny = dy / d;
          x += nx * push; y += ny * push;
        } else {
          // 圆心在墙内部：沿最浅的方向推出
          const l = x - w.x, rr = w.x + w.w - x, tt = y - w.y, bb = w.y + w.h - y;
          const m = Math.min(l, rr, tt, bb);
          if (m === l) { x = w.x - r; nx = -1; ny = 0; }
          else if (m === rr) { x = w.x + w.w + r; nx = 1; ny = 0; }
          else if (m === tt) { y = w.y - r; nx = 0; ny = -1; }
          else { y = w.y + w.h + r; nx = 0; ny = 1; }
        }
      }
      if (!moved) break;
    }
    return { x, y, hit, nx, ny };
  }

  function circleHitsWall(map, x, y, r) {
    const list = wallsNear(map, x, y);
    for (let i = 0; i < list.length; i++) {
      const w = list[i];
      const px = clamp(x, w.x, w.x + w.w), py = clamp(y, w.y, w.y + w.h);
      const dx = x - px, dy = y - py;
      if (dx * dx + dy * dy < r * r) return true;
    }
    return false;
  }

  // 射线求交（slab 法）。返回最近的墙体命中 { t, x, y, nx, ny }，没有则返回 null
  function castRay(map, x, y, dx, dy, maxDist) {
    let best = null;
    const walls = map.walls;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      let tmin = 0.05, tmax = maxDist, nx = 0, ny = 0, ok = true;
      if (Math.abs(dx) < 1e-12) {
        if (x < w.x || x > w.x + w.w) continue;
      } else {
        let t1 = (w.x - x) / dx, t2 = (w.x + w.w - x) / dx, n = -1;
        if (t1 > t2) { const s = t1; t1 = t2; t2 = s; n = 1; }
        if (t1 > tmin) { tmin = t1; nx = n; ny = 0; }
        if (t2 < tmax) tmax = t2;
        if (tmin > tmax) ok = false;
      }
      if (ok) {
        if (Math.abs(dy) < 1e-12) {
          if (y < w.y || y > w.y + w.h) ok = false;
        } else {
          let t1 = (w.y - y) / dy, t2 = (w.y + w.h - y) / dy, n = -1;
          if (t1 > t2) { const s = t1; t1 = t2; t2 = s; n = 1; }
          if (t1 > tmin) { tmin = t1; nx = 0; ny = n; }
          if (t2 < tmax) tmax = t2;
          if (tmin > tmax) ok = false;
        }
      }
      if (!ok || nx === 0 && ny === 0) continue;
      if (!best || tmin < best.t) best = { t: tmin, x: x + dx * tmin, y: y + dy * tmin, nx, ny };
    }
    return best;
  }

  // 子弹扫掠求交：与 castRay 相同的 slab 法，但墙体按子弹半径 r 膨胀（圆心不得进入），
  // 且允许 t=0 的贴面命中。返回 { t, x, y, nx, ny } 或 null。
  // 有了它子弹就不再“先穿进墙再被推出来”——4px 薄墙能真正挡住普通弹。
  function castBullet(map, x, y, dx, dy, maxDist, r) {
    let best = null;
    const walls = map.walls;
    const ex = x + dx * maxDist, ey = y + dy * maxDist;
    const sx = Math.min(x, ex) - 1, bx = Math.max(x, ex) + 1;
    const sy = Math.min(y, ey) - 1, by = Math.max(y, ey) + 1;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const wx = w.x - r, wy = w.y - r, ww = w.w + 2 * r, wh = w.h + 2 * r;
      if (bx < wx || sx > wx + ww || by < wy || sy > wy + wh) continue;   // 远离扫掠段的墙直接跳过
      let tmin = 0, tmax = maxDist, nx = 0, ny = 0, ok = true;
      if (Math.abs(dx) < 1e-12) {
        if (x < wx || x > wx + ww) continue;
      } else {
        let t1 = (wx - x) / dx, t2 = (wx + ww - x) / dx, n = -1;
        if (t1 > t2) { const s = t1; t1 = t2; t2 = s; n = 1; }
        if (t1 >= tmin) { tmin = t1; nx = n; ny = 0; }   // t=0 也算：贴面出发的子弹要在当前位置反弹
        if (t2 < tmax) tmax = t2;
        if (tmin > tmax) ok = false;
      }
      if (ok) {
        if (Math.abs(dy) < 1e-12) {
          if (y < wy || y > wy + wh) ok = false;
        } else {
          let t1 = (wy - y) / dy, t2 = (wy + wh - y) / dy, n = -1;
          if (t1 > t2) { const s = t1; t1 = t2; t2 = s; n = 1; }
          if (t1 >= tmin) { tmin = t1; nx = 0; ny = n; }
          if (t2 < tmax) tmax = t2;
          if (tmin > tmax) ok = false;
        }
      }
      // 圆心已在膨胀区内部（t1<0 且没有可记录的入射面）：不判定，交给 resolveCircle 兜底
      if (!ok || (nx === 0 && ny === 0) || tmin < 0) continue;
      if (!best || tmin < best.t) best = { t: tmin, x: x + dx * tmin, y: y + dy * tmin, nx, ny };
    }
    return best;
  }

  // 预测一颗子弹的完整弹道（含反弹）。返回 { points, length, contacts, ended }
  function tracePath(map, x, y, angle, maxBounces, maxDist, throughWalls) {
    const pts = [{ x, y }];
    let cx = x, cy = y, dx = Math.cos(angle), dy = Math.sin(angle);
    let remaining = maxDist, length = 0, contacts = 0;
    let ended = 'range';
    if (throughWalls) {
      pts.push({ x: x + dx * maxDist, y: y + dy * maxDist });
      return { points: pts, length: maxDist, contacts: 0, ended };
    }
    for (let guard = 0; guard < 64; guard++) {
      const hit = castRay(map, cx, cy, dx, dy, remaining);
      if (!hit) {
        pts.push({ x: cx + dx * remaining, y: cy + dy * remaining });
        length += remaining;
        ended = 'range';
        break;
      }
      pts.push({ x: hit.x, y: hit.y });
      length += hit.t;
      remaining -= hit.t;
      contacts++;
      if (contacts > maxBounces || remaining <= 0.05) { ended = 'wall'; break; }
      const dot = dx * hit.nx + dy * hit.ny;
      dx -= 2 * dot * hit.nx;
      dy -= 2 * dot * hit.ny;
      cx = hit.x + hit.nx * 0.02;
      cy = hit.y + hit.ny * 0.02;
    }
    return { points: pts, length, contacts, ended };
  }

  function lineOfSight(map, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < 1e-6) return true;
    return !castRay(map, x1, y1, dx / d, dy / d, d);
  }

  // 点到线段的最短距离，返回 { d, t }（t ∈ [0,1] 为最近点在线段上的位置）
  function segPointDist(ax, ay, bx, by, px, py) {
    const vx = bx - ax, vy = by - ay;
    const len2 = vx * vx + vy * vy;
    let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
    t = clamp(t, 0, 1);
    const qx = ax + vx * t, qy = ay + vy * t;
    const dx = px - qx, dy = py - qy;
    return { d: Math.sqrt(dx * dx + dy * dy), t };
  }

  // ---------------------------------------------------------------- 对局
  function createMatch(cfg) {
    cfg = cfg || {};
    const mode = cfg.mode === 'survival' ? 'survival' : cfg.mode === 'score' ? 'score' : 'arena';
    const sizeKey = MAP_SIZES[cfg.mapSize] ? cfg.mapSize : 'medium';
    const size = MAP_SIZES[sizeKey];
    const seed = typeof cfg.seed === 'number' ? cfg.seed >>> 0 : hashSeed(cfg.seed == null ? 'random' : cfg.seed);
    const tankCfgs = (cfg.tanks || []).slice(0, MAX_TANKS);
    const state = {
      config: {
        seed, mapSize: sizeKey, cols: size.cols, rows: size.rows, mode,
        duration: clamp(num(cfg.duration) || 180, 10, 3600),
        rounds: mode === 'arena' ? 1 : clamp(Math.round(num(cfg.rounds)) || 5, 1, 50),
        roundTime: clamp(num(cfg.roundTime) || 60, 10, 3600),
        items: cfg.items !== false,
        lava: cfg.lava !== false,      // 熔岩蔓延：两种模式都可以开关
        lavaSpeed: clamp(num(cfg.lavaSpeed) || 1, 0.25, 4),   // 熔岩推进速度倍率（1 = 默认节奏）
        // 无限积分：击杀 +1 分、活到最后 +1 分；soloHold 秒内场上仅剩 1 人才会结束本局
        winBonus: mode === 'score' ? 1 : WIN_BONUS,
        soloHold: 5,
        scoreCap: clamp(Math.round(num(cfg.scoreCap)) || 0, 0, 999),   // 0 = 不设上限，一直打下去
        maze: cfg.maze || null,
      },
      mode, tick: 0, time: 0, over: false, endReason: null, result: null,
      round: 1, roundTime: 0, phase: 'playing', phaseTimer: 0,
      map: null, tanks: [], bullets: [], beams: [], items: [], events: [],
      nextId: 1, itemTimer: 1.0, byId: {}, sudden: null, soloTimer: 0,   // sudden 非 null 表示回合已进入决胜时刻；soloTimer 记录“场上仅剩 1 人”的持续时间
      rng: makeRng(seed ^ 0x5bd1e995),
    };
    state.map = buildRoundMap(seed, size.cols, size.rows, 1, state.config.maze);
    setupZone(state);
    for (let i = 0; i < tankCfgs.length; i++) {
      const t = makeTank(state, tankCfgs[i], i);
      state.tanks.push(t);
      state.byId[t.id] = t;
    }
    spawnAll(state);
    state.events.push({ type: mode === 'arena' ? 'matchStart' : 'roundStart', round: 1 });
    return state;
  }

  function makeTank(state, cfg, i) {
    return {
      id: i + 1, index: i,
      name: String(cfg.name || ('坦克' + (i + 1))), author: String(cfg.author || ''),
      color: cfg.color != null ? ((cfg.color % 20) + 20) % 20 : i % 20,
      x: 0, y: 0, angle: 0, hp: PHYS.maxHp, alive: true,
      move: 0, turn: 0, fire: false, vx: 0, vy: 0, blocked: false, flash: 0,
      cooldown: 0, effects: {}, protect: PHYS.spawnProtect, respawn: 0, burn: 0,
      kills: 0, deaths: 0, selfKills: 0, damageDealt: 0, items: 0, shots: 0, hits: 0, wins: 0,
      disabled: false, disabledReason: '',
      idle: 0, idleBurn: 0, ax: 0, ay: 0, hasAnchor: false, idleWarned: false,   // 罚站计时
    };
  }

  function resetTankForSpawn(state, t) {
    t.hp = PHYS.maxHp; t.alive = true; t.move = t.turn = 0; t.fire = false; t.vx = t.vy = 0;
    t.cooldown = 0; t.effects = {}; t.protect = PHYS.spawnProtect; t.respawn = 0; t.flash = 0; t.blocked = false; t.burn = 0;
    t.idle = 0; t.idleBurn = 0; t.hasAnchor = false; t.idleWarned = false;
  }

  // ---------------------------------------------------------------- 熔岩圈（可以在设置里关闭）
  // 开局时计时进行到 30% 的时刻，最外圈格子变成熔岩；之后每隔 interval 秒再向里收一圈，
  // 到 80% 时刻收完，逼迫所有人向中心决战。站在熔岩里每 ZONE_BURN 秒扣 1 点生命。
  // 计时基准：限时混战用整局时长，淘汰赛用单回合时长。
  function setupZone(state) {
    if (!state.config.lava) { state.zone = null; return; }
    const map = state.map, rt = zoneClockTotal(state);
    const speed = state.config.lavaSpeed || 1;                     // >1 收得更快，<1 更慢；默认节奏不受影响
    const full = Math.max(1, Math.floor((Math.min(map.cols, map.rows) - 3) / 2));   // 这张图最多能收多少圈
    // 时间太短就少收几圈：保证每圈至少 3.5 秒（够走 5 个格子），否则在迷宫里绕路的坦克根本逃不掉
    // 注意：这里按“默认节奏”算圈数，熔岩速度只压缩每圈的时间间隔
    let maxLevel = Math.min(full, Math.max(1, Math.floor((rt * 0.5) / 3.5) + 1));
    // 限时混战里坦克会复活，熔岩只用来压缩战场：剩余面积不足地图 42% 就不再往里收，免得最后挤成一团；
    // 淘汰赛则一直收到最里面，逼出最后的胜者
    if (state.mode === 'arena') {
      while (maxLevel > 1 && (map.cols - 2 * maxLevel) * (map.rows - 2 * maxLevel) < 0.42 * map.cols * map.rows) maxLevel--;
    }
    // 默认（1×）：第 1 圈在 30% 时刻，最后一圈正好在 80% 时刻；倍率只缩放这两段时间
    const startAt = (rt * 0.3) / speed;
    const interval = (rt * 0.5) / Math.max(1, maxLevel - 1) / speed;
    state.zone = { level: 0, maxLevel, startAt, interval, timer: interval };
  }

  function zoneClockTotal(state) {
    return state.mode === 'arena' ? state.config.duration : state.config.roundTime;
  }
  function zoneClock(state) {
    return state.mode === 'arena' ? state.time : state.roundTime;
  }

  // 距离下一圈熔岩涌入还有多少秒（没有熔岩圈、已经收完、或不在交战中时为 null）
  // roundEnd 的 2.5 秒等待里熔岩不会继续收，返回 null 比返回一个基于旧时钟的假数值更诚实
  function zoneNextIn(state) {
    const z = state.zone;
    if (!z || z.level >= z.maxLevel || state.phase !== 'playing') return null;
    const now = zoneClock(state);
    return now >= z.startAt ? z.interval - z.timer : z.startAt - now;
  }

  function inZone(state, x, y) {
    const z = state.zone;
    if (!z || z.level <= 0) return false;
    const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
    return cx < z.level || cy < z.level || cx >= state.map.cols - z.level || cy >= state.map.rows - z.level;
  }

  function updateZone(state) {
    const z = state.zone;
    if (!z || z.level <= 0 || state.phase !== 'playing') return;
    for (const t of state.tanks) {
      if (!t.alive) continue;
      if (!inZone(state, t.x, t.y)) { t.burn = Math.max(0, t.burn - DT * ZONE_COOL); continue; }
      t.burn += DT;
      if (t.burn < ZONE_BURN) continue;
      t.burn -= ZONE_BURN;
      t.hp -= 1; t.flash = 0.2;
      state.events.push({ type: 'hit', tankId: t.id, attackerId: 0, x: t.x, y: t.y, kind: 'zone', color: t.color });
      if (t.hp <= 0) kill(state, t, null, 'zone');
    }
  }

  // 罚站规则：坦克必须离开锚点半径 PHYS.idleRadius 才算“动过”（原地打转、来回抖动都算没动）。
  // 原地不动满 PHYS.idleBurn 秒开始掉血，之后每 PHYS.idlePeriod 秒扣 1 点；
  // 被罚站烧毁不算自灭，也没有人拿到击杀。复活点重置后重新计时。
  function updateIdle(state) {
    if (state.phase !== 'playing') return;
    const r2 = PHYS.idleRadius * PHYS.idleRadius;
    // 熔岩把能活动的范围压得很小（不足地图 40%）时，坦克想动也动不开，罚站规则暂停
    const z = state.zone, map = state.map;
    const cramped = !!z && z.level > 0 && (map.cols - 2 * z.level) * (map.rows - 2 * z.level) < 0.4 * map.cols * map.rows;
    for (const t of state.tanks) {
      if (!t.alive) continue;
      if (!t.hasAnchor) { t.hasAnchor = true; t.ax = t.x; t.ay = t.y; }
      if (cramped) { t.idle = 0; t.idleBurn = 0; t.idleWarned = false; continue; }
      const dx = t.x - t.ax, dy = t.y - t.ay;
      if (dx * dx + dy * dy > r2) {
        t.ax = t.x; t.ay = t.y; t.idle = 0; t.idleBurn = 0; t.idleWarned = false;
        continue;
      }
      t.idle += DT;
      if (t.idle >= PHYS.idleWarn && !t.idleWarned) {
        t.idleWarned = true;
        state.events.push({ type: 'idleWarn', tankId: t.id, tankName: t.name, x: t.x, y: t.y, color: t.color });
      }
      if (t.idle < PHYS.idleBurn) continue;
      t.idleBurn += DT;
      if (t.idleBurn < PHYS.idlePeriod) continue;
      t.idleBurn -= PHYS.idlePeriod;
      t.hp -= 1; t.flash = 0.2;
      state.events.push({ type: 'hit', tankId: t.id, attackerId: 0, x: t.x, y: t.y, kind: 'idle', color: t.color });
      if (t.hp <= 0) kill(state, t, null, 'idle');
    }
  }

  // 用“最远点采样”把坦克尽量分散地放在地图上（距离按迷宫中的实际路程计算）
  function placeSpawns(state, list) {
    const map = state.map, rng = state.rng, n = list.length;
    const total = map.cols * map.rows;
    const minDist = new Float64Array(total).fill(Infinity);
    const chosen = [];
    for (let k = 0; k < n; k++) {
      let pick;
      if (k === 0) {
        pick = (rng() * total) | 0;
      } else {
        const last = chosen[chosen.length - 1];
        const dist = bfsDistances(map, last % map.cols, (last / map.cols) | 0);
        let best = -1;
        for (let i = 0; i < total; i++) {
          if (dist[i] < minDist[i]) minDist[i] = dist[i];
          if (minDist[i] !== Infinity && (chosenSetHas(chosen, i) === false) && minDist[i] > best) best = minDist[i];
        }
        const cand = [];
        for (let i = 0; i < total; i++) {
          if (chosenSetHas(chosen, i)) continue;
          if (minDist[i] >= best - 2) cand.push(i);
        }
        pick = cand.length ? cand[(rng() * cand.length) | 0] : (rng() * total) | 0;
      }
      chosen.push(pick);
    }
    for (let k = 0; k < n; k++) {
      const t = list[k];
      const cx = chosen[k] % map.cols, cy = (chosen[k] / map.cols) | 0;
      t.x = cx * CELL + CELL / 2 + (rng() * 8 - 4);
      t.y = cy * CELL + CELL / 2 + (rng() * 8 - 4);
      t.angle = rng() * TAU;
    }
  }
  function chosenSetHas(arr, v) { return arr.indexOf(v) >= 0; }

  function bfsDistances(map, sx, sy) {
    const cols = map.cols, rows = map.rows;
    const dist = new Float64Array(cols * rows).fill(Infinity);
    const queue = [sy * cols + sx];
    dist[queue[0]] = 0;
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head], cx = cur % cols, cy = (cur / cols) | 0;
      for (let d = 0; d < 4; d++) {
        if (!cellOpen(map, cx, cy, d)) continue;
        const ni = (cy + DIRS[d][1]) * cols + (cx + DIRS[d][0]);
        if (dist[ni] === Infinity) { dist[ni] = dist[cur] + 1; queue.push(ni); }
      }
    }
    return dist;
  }

  function spawnAll(state) {
    const tanks = state.tanks;
    for (const t of tanks) resetTankForSpawn(state, t);
    placeSpawns(state, tanks);
  }

  function resetRound(state) {
    state.map = buildRoundMap(state.config.seed, state.config.cols, state.config.rows, state.round, state.config.maze);
    state.bullets = []; state.beams = []; state.items = []; state.itemTimer = 1.0;
    state.roundTime = 0; state.phase = 'playing'; state.phaseTimer = 0; state.sudden = null; state.soloTimer = 0;
    setupZone(state);
    spawnAll(state);
  }

  function respawnTank(state, t) {
    const map = state.map, rng = state.rng;
    const total = map.cols * map.rows;
    const minDist = new Float64Array(total).fill(Infinity);
    for (const e of state.tanks) {
      if (e === t || !e.alive) continue;
      const d = bfsDistances(map, clamp(Math.floor(e.x / CELL), 0, map.cols - 1), clamp(Math.floor(e.y / CELL), 0, map.rows - 1));
      for (let i = 0; i < total; i++) if (d[i] < minDist[i]) minDist[i] = d[i];
    }
    // 已经变成熔岩的格子不能当复活点
    const open = (i) => !inZone(state, (i % map.cols) * CELL + CELL / 2, ((i / map.cols) | 0) * CELL + CELL / 2);
    let best = -1;
    for (let i = 0; i < total; i++) if (open(i) && minDist[i] !== Infinity && minDist[i] > best) best = minDist[i];
    const cand = [];
    for (let i = 0; i < total; i++) if (open(i) && (minDist[i] >= best - 2 || best <= 0)) cand.push(i);
    const pick = cand.length ? cand[(rng() * cand.length) | 0] : (rng() * total) | 0;
    const cx = pick % map.cols, cy = (pick / map.cols) | 0;
    resetTankForSpawn(state, t);
    t.x = cx * CELL + CELL / 2 + (rng() * 8 - 4);
    t.y = cy * CELL + CELL / 2 + (rng() * 8 - 4);
    t.angle = rng() * TAU;
    state.events.push({ type: 'spawn', tankId: t.id, x: t.x, y: t.y });
  }

  // ---------------------------------------------------------------- 主循环
  function step(state, actions) {
    if (state.over) { state.events.length = 0; return; }
    state.events.length = 0;
    state.tick++;
    state.time = state.tick * DT;
    const tanks = state.tanks, playing = state.phase === 'playing';
    let i, t;

    for (i = 0; i < tanks.length; i++) {
      t = tanks[i];
      if (t.flash > 0) t.flash -= DT;
      if (!t.alive) continue;
      if (t.cooldown > 0) t.cooldown = Math.max(0, t.cooldown - DT);
      if (t.protect > 0) t.protect = Math.max(0, t.protect - DT);
      for (const k in t.effects) { t.effects[k] -= DT; if (t.effects[k] <= 0) delete t.effects[k]; }
    }

    updateItems(state);

    if (playing) {
      for (i = 0; i < tanks.length; i++) {
        t = tanks[i];
        if (!t.alive) continue;
        let a = getAction(actions, t, i);
        if (t.disabled) a = NO_ACTION;
        t.move = clamp(a.move, -1, 1); t.turn = clamp(a.turn, -1, 1); t.fire = !!a.fire;
        const px = t.x, py = t.y;
        const boost = t.effects.speed ? true : false;
        t.angle = normAngle(t.angle + t.turn * PHYS.turnSpeed * (boost ? 1.35 : 1) * DT);
        const sp = t.move * PHYS.tankSpeed * (t.move < 0 ? PHYS.reverseFactor : 1) * (boost ? 1.55 : 1);
        t.blocked = false;
        if (sp !== 0) {
          const res = resolveCircle(state.map, t.x + Math.cos(t.angle) * sp * DT, t.y + Math.sin(t.angle) * sp * DT, PHYS.tankRadius);
          if (res.hit) t.blocked = true;
          t.x = res.x; t.y = res.y;
        }
        t.vx = (t.x - px) / DT; t.vy = (t.y - py) / DT;
      }
      separateTanks(state);
      for (i = 0; i < tanks.length; i++) {
        t = tanks[i];
        if (t.alive && t.fire && t.cooldown <= 0) fire(state, t);
      }
    }

    updateBullets(state);
    updateBeams(state);
    pickupItems(state);
    updateZone(state);
    updateIdle(state);
    updateLifecycle(state);
  }

  function getAction(actions, t, i) {
    const a = actions ? (Array.isArray(actions) ? actions[i] : actions[t.id]) : null;
    if (!a) return NO_ACTION;
    return { move: num(a.move), turn: num(a.turn), fire: !!a.fire };
  }

  function separateTanks(state) {
    const tanks = state.tanks, min = PHYS.tankRadius * 2;
    // 迭代分离：只推一轮时，后处理的坦克会再次挤动先前处理过的坦克，拥挤时留下明显重叠。
    // 最多 4 轮，全部配对间距达标或位移收敛即提前结束；每轮之后重新处理墙约束。
    for (let iter = 0; iter < 4; iter++) {
      let moved = false, overlaps = 0;
      for (let i = 0; i < tanks.length; i++) {
        const a = tanks[i];
        if (!a.alive) continue;
        for (let j = i + 1; j < tanks.length; j++) {
          const b = tanks[j];
          if (!b.alive) continue;
          const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
          if (d2 >= min * min) continue;
          overlaps++;
          let d = Math.sqrt(d2), nx = 1, ny = 0;
          if (d > 1e-6) { nx = dx / d; ny = dy / d; } else {
            // 完全重合：水平方向推不开（每轮只 -0.01 的增量永远追不上 14px），
            // 用按编号确定的斜向法线，4 辆车能在几轮内散开且结果可复现
            d = 0;
            const ang = ((a.id * 2.399963 + b.id * 1.732051) % (Math.PI * 2));
            nx = Math.cos(ang); ny = Math.sin(ang);
          }
          const push = (min - d) / 2 + 0.01;
          a.x -= nx * push; a.y -= ny * push; b.x += nx * push; b.y += ny * push;
          moved = true;
        }
      }
      if (!moved) break;
      for (const t of tanks) {
        if (!t.alive) continue;
        const r = resolveCircle(state.map, t.x, t.y, PHYS.tankRadius);
        if (r.hit) t.blocked = true;
        t.x = r.x; t.y = r.y;
      }
      if (!overlaps) break;
    }
  }

  function countBullets(state, ownerId) {
    let n = 0;
    for (const b of state.bullets) if (b.owner === ownerId) n++;
    return n;
  }

  function fire(state, t) {
    const fx = t.effects;
    const kind = fx.laser ? 'laser' : fx.homing ? 'missile' : 'bullet';
    const cd = kind === 'laser' ? 1.0 : fx.rapid ? 0.12 : PHYS.fireCooldown;
    const offsets = fx.spread ? [-0.28, 0, 0.28] : [0];
    if (kind !== 'laser') {
      const slots = (fx.rapid ? 6 : PHYS.maxBullets) - countBullets(state, t.id);
      if (slots <= 0) return;
      t.cooldown = cd; t.protect = 0; t.shots++;
      const order = offsets.length === 3 ? [1, 0, 2] : [0];
      let fired = 0;
      for (let k = 0; k < order.length && fired < slots; k++, fired++) spawnShot(state, t, offsets[order[k]], kind);
    } else {
      t.cooldown = cd; t.protect = 0; t.shots++;
      for (let k = 0; k < offsets.length; k++) fireLaser(state, t, t.angle + offsets[k]);
    }
    state.events.push({ type: 'shot', tankId: t.id, x: t.x, y: t.y, angle: t.angle, kind });
  }

  function muzzle(map, t, ang, r) {
    let mx = t.x + Math.cos(ang) * (PHYS.tankRadius + r + 1), my = t.y + Math.sin(ang) * (PHYS.tankRadius + r + 1);
    if (circleHitsWall(map, mx, my, r)) { mx = t.x; my = t.y; }
    return { x: mx, y: my };
  }

  function spawnShot(state, t, offset, kind) {
    const fx = t.effects;
    const ang = t.angle + offset;
    const big = kind === 'bullet' && !!fx.big;
    const ghost = kind === 'bullet' && !!fx.ghost;
    const r = kind === 'missile' ? 2 : big ? 3.5 : PHYS.bulletRadius;
    const m = muzzle(state.map, t, ang, r);
    const maxBounces = kind === 'missile' ? 5 : fx.bounce ? 8 : big ? 4 : PHYS.bulletBounces;
    state.bullets.push({
      id: state.nextId++, owner: t.id, kind,
      x: m.x, y: m.y, angle: ang,
      speed: kind === 'missile' ? 80 : PHYS.bulletSpeed,
      r, big, ghost, pierce: big, hitIds: big ? [] : null,
      age: 0, bounces: 0, maxBounces,
      life: kind === 'missile' ? 7 : ghost ? 1.5 : fx.bounce ? 12 : PHYS.bulletLife,
    });
  }

  function fireLaser(state, t, ang) {
    const m = muzzle(state.map, t, ang, 1);
    const path = tracePath(state.map, m.x, m.y, ang, 4, 1600, false);
    const pts = path.points;
    const victims = [];
    let s = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const len = Math.sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y));
      for (const e of state.tanks) {
        if (!e.alive || victims.indexOf(e) >= 0) continue;
        const c = segPointDist(a.x, a.y, b.x, b.y, e.x, e.y);
        if (c.d >= PHYS.tankRadius + 1) continue;
        if (e === t && s + c.t * len < PHYS.tankRadius * 2) continue; // 刚出膛的一段不会打到自己
        victims.push(e);
      }
      s += len;
    }
    state.beams.push({ owner: t.id, color: t.color, points: pts, ttl: 0.3, maxTtl: 0.3 });
    for (const e of victims) {
      if (e !== t) t.hits++;
      hurt(state, e, t, 'laser');
    }
  }

  function steerMissile(state, b) {
    let best = null, bd = CELL * 6;
    for (const t of state.tanks) {
      if (!t.alive || t.id === b.owner) continue;
      const dx = t.x - b.x, dy = t.y - b.y, d = Math.sqrt(dx * dx + dy * dy);
      if (d < bd && lineOfSight(state.map, b.x, b.y, t.x, t.y)) { best = t; bd = d; }
    }
    if (!best) return;
    const want = Math.atan2(best.y - b.y, best.x - b.x);
    b.angle = normAngle(b.angle + clamp(angleDiff(b.angle, want), -2.6 * DT, 2.6 * DT));
  }

  function updateBullets(state) {
    const map = state.map, tanks = state.tanks;
    for (let i = state.bullets.length - 1; i >= 0; i--) {
      const b = state.bullets[i];
      b.age += DT;
      if (b.age >= b.life) {
        state.bullets.splice(i, 1);
        state.events.push({ type: 'poof', x: b.x, y: b.y });
        continue;
      }
      if (b.kind === 'missile') steerMissile(state, b);
      const ox = b.x, oy = b.y;
      let vx = Math.cos(b.angle), vy = Math.sin(b.angle);   // 反弹时方向会变，扫掠循环内更新
      let nx = b.x + vx * b.speed * DT, ny = b.y + vy * b.speed * DT;
      let dead = false;
      if (b.ghost) {
        if (nx < -b.r || ny < -b.r || nx > map.width + b.r || ny > map.height + b.r) dead = true;
      } else {
        // 扫掠碰撞：求本 tick 内与（按半径膨胀的）墙体最早的接触点，在接触点反射后
        // 用剩余位移继续走。墙厚只有 4px，旧实现“先移动再推出”会被最短出口推到墙背面，
        // 造成隔墙伤害；扫掠后子弹永远停在入射面一侧。
        // 若子弹圆心已经在墙里（爆炸/拆墙瞬间的极端情况），先推出再扫掠：
        // 否则 castBullet 跳过它、子弹会直接穿过整面墙，扫掠后的兜底也看不到它。
        if (circleHitsWall(map, b.x, b.y, b.r)) {
          const res = resolveCircle(map, b.x, b.y, b.r);
          b.x = res.x; b.y = res.y;
        }
        let remain = b.speed * DT;
        let guard = 0;
        while (remain > 0.001 && !dead && guard++ < 4) {
          const c = castBullet(map, b.x, b.y, vx, vy, remain, b.r);
          if (!c) { b.x += vx * remain; b.y += vy * remain; remain = 0; break; }
          b.x = c.x; b.y = c.y;
          remain -= c.t;
          b.bounces++;
          if (b.bounces > b.maxBounces) {
            dead = true;
            state.events.push({ type: 'poof', x: c.x, y: c.y });
            break;
          }
          const dot = vx * c.nx + vy * c.ny;
          b.angle = Math.atan2(vy - 2 * dot * c.ny, vx - 2 * dot * c.nx);
          state.events.push({ type: 'bounce', x: c.x, y: c.y });
          // 反射后更新方向；起点贴墙会让下一次求交立即命中同一面墙：沿法线退开一点点
          vx = Math.cos(b.angle); vy = Math.sin(b.angle);
          b.x = c.x + c.nx * 0.02; b.y = c.y + c.ny * 0.02;
        }
        // 兜底：极端情况（如炮口被墙盖住、出生在膨胀区内）退回推出逻辑，保证圆不嵌墙
        if (!dead && circleHitsWall(map, b.x, b.y, b.r)) {
          const res = resolveCircle(map, b.x, b.y, b.r);
          b.x = res.x; b.y = res.y;
          if (res.hit) {
            b.bounces++;
            if (b.bounces > b.maxBounces) {
              dead = true;
              state.events.push({ type: 'poof', x: b.x, y: b.y });
            }
          }
        }
        nx = b.x; ny = b.y;   // 命中检测段使用扫掠后的真实位置
      }
      if (dead) { state.bullets.splice(i, 1); continue; }
      b.x = nx; b.y = ny;

      // 命中坦克（取弹道上最近的一辆）
      let victim = null, bestT = Infinity;
      for (const e of tanks) {
        if (!e.alive) continue;
        if (e.id === b.owner && b.age < PHYS.selfHitGrace) continue;
        if (b.hitIds && b.hitIds.indexOf(e.id) >= 0) continue;
        if (e.protect > 0) continue;
        const c = segPointDist(ox, oy, nx, ny, e.x, e.y);
        if (c.d < PHYS.tankRadius + b.r && c.t < bestT) { victim = e; bestT = c.t; }
      }
      if (victim) {
        const attacker = state.byId[b.owner];
        if (attacker && attacker !== victim) attacker.hits++;
        hurt(state, victim, attacker, b.kind === 'missile' ? 'missile' : b.big ? 'big' : 'bullet');
        if (b.pierce) {
          b.hitIds.push(victim.id);
        } else {
          state.bullets.splice(i, 1);
        }
      }
    }
  }

  function hurt(state, victim, attacker, kind) {
    if (!victim.alive || victim.protect > 0) return false;
    if (victim.effects.shield) {
      delete victim.effects.shield;
      state.events.push({ type: 'shield', tankId: victim.id, x: victim.x, y: victim.y });
      return false;
    }
    victim.hp -= 1; victim.flash = 0.2;
    if (attacker && attacker !== victim) attacker.damageDealt++;
    state.events.push({ type: 'hit', tankId: victim.id, attackerId: attacker ? attacker.id : 0, x: victim.x, y: victim.y, kind, color: victim.color });
    if (victim.hp <= 0) kill(state, victim, attacker, kind);
    return true;
  }

  function kill(state, victim, attacker, kind) {
    victim.alive = false; victim.hp = 0; victim.deaths++; victim.respawn = PHYS.respawnDelay;
    victim.effects = {}; victim.move = victim.turn = 0; victim.fire = false;
    // 熔岩、罚站、决胜时刻掉血造成的死亡不算自灭，也没有人拿到击杀
    const noKiller = kind === 'zone' || kind === 'idle' || kind === 'sudden';
    const self = !noKiller && (!attacker || attacker === victim);
    if (self) victim.selfKills++; else if (attacker && attacker !== victim) attacker.kills++;
    state.events.push({
      type: 'kill', killerId: self ? victim.id : (attacker ? attacker.id : null), victimId: victim.id,
      killerName: self || noKiller ? victim.name : attacker.name, victimName: victim.name,
      killerColor: self || noKiller ? victim.color : attacker.color, victimColor: victim.color,
      self, kind: kind || 'bullet', x: victim.x, y: victim.y,
    });
    state.events.push({ type: 'explode', x: victim.x, y: victim.y, color: victim.color });
  }

  function updateBeams(state) {
    for (let i = state.beams.length - 1; i >= 0; i--) {
      const bm = state.beams[i];
      bm.ttl -= DT;
      if (bm.ttl <= 0) state.beams.splice(i, 1);
    }
  }

  // ---------------------------------------------------------------- 道具
  function updateItems(state) {
    if (!state.config.items || state.phase !== 'playing') return;
    for (let i = state.items.length - 1; i >= 0; i--) {
      const it = state.items[i];
      it.ttl -= DT;
      if (it.ttl <= 0) {
        state.items.splice(i, 1);
        state.events.push({ type: 'itemExpire', x: it.x, y: it.y, item: it.type });
      }
    }
    let alive = 0;
    for (const t of state.tanks) if (t.alive) alive++;
    const maxItems = clamp(Math.round(alive / 3), 2, 6);
    state.itemTimer -= DT;
    if (state.itemTimer <= 0) {
      state.itemTimer = 3.0;
      if (state.items.length < maxItems) spawnItem(state);
    }
  }

  function spawnItem(state) {
    const map = state.map, rng = state.rng;
    for (let attempt = 0; attempt < 120; attempt++) {
      const cx = (rng() * map.cols) | 0, cy = (rng() * map.rows) | 0;
      if (inZone(state, cx * CELL + CELL / 2, cy * CELL + CELL / 2)) continue;   // 熔岩里不刷道具
      // 前 40 次要求远离任何坦克（3.5 格）；之后放宽到 1 格，绝不允许直接刷在坦克脚下被白捡。
      // 最后 20 次只保证不在熔岩/不与已有道具重叠：小图挤上百辆坦克时，否则这一轮会完全不刷道具。
      const needFar = CELL * (attempt < 40 ? 3.5 : attempt < 100 ? 1 : 0);
      let ok = true;
      for (const it of state.items) if (it.cx === cx && it.cy === cy) { ok = false; break; }
      if (!ok) continue;
      for (const t of state.tanks) {
        if (!t.alive) continue;
        const dx = t.x - (cx * CELL + CELL / 2), dy = t.y - (cy * CELL + CELL / 2);
        if (dx * dx + dy * dy < needFar * needFar) { ok = false; break; }
      }
      if (!ok) continue;
      let roll = rng() * ITEM_TOTAL_WEIGHT, type = ITEM_KEYS[0];
      for (const k of ITEM_KEYS) { roll -= ITEM_TYPES[k].weight; if (roll <= 0) { type = k; break; } }
      const it = { id: state.nextId++, type, cx, cy, x: cx * CELL + CELL / 2, y: cy * CELL + CELL / 2, ttl: 25, maxTtl: 25 };
      state.items.push(it);
      state.events.push({ type: 'itemSpawn', itemId: it.id, item: type, x: it.x, y: it.y });
      return;
    }
  }

  function pickupItems(state) {
    if (!state.config.items) return;
    const reach = (PHYS.tankRadius + 6) * (PHYS.tankRadius + 6);
    for (const t of state.tanks) {
      if (!t.alive) continue;
      for (let i = state.items.length - 1; i >= 0; i--) {
        const it = state.items[i];
        const dx = t.x - it.x, dy = t.y - it.y;
        if (dx * dx + dy * dy > reach) continue;
        state.items.splice(i, 1);
        applyItem(state, t, it.type);
        t.items++;
        state.events.push({ type: 'pickup', tankId: t.id, tankName: t.name, color: t.color, item: it.type, x: it.x, y: it.y });
      }
    }
  }

  function applyItem(state, t, type) {
    if (type === 'repair') {
      t.hp = Math.min(PHYS.maxHp, t.hp + 2);
      return;
    }
    const def = ITEM_TYPES[type];
    if (!def) return;
    t.effects[type] = def.duration;
  }

  // ---------------------------------------------------------------- 回合 / 结算
  // 熔岩圈计时（两种模式共用）：按各自的计时基准逐圈向里收缩
  function tickZone(state) {
    const z = state.zone;
    if (!z || z.level >= z.maxLevel || zoneClock(state) < z.startAt) return;
    z.timer += DT;
    while (z.timer >= z.interval && z.level < z.maxLevel) {
      z.timer -= z.interval; z.level++;
      state.events.push({ type: 'zone', level: z.level });
      // 被熔岩吞没的道具直接消失
      for (let i = state.items.length - 1; i >= 0; i--) {
        const it = state.items[i];
        if (inZone(state, it.x, it.y)) { state.events.push({ type: 'poof', x: it.x, y: it.y }); state.items.splice(i, 1); }
      }
      // 淘汰赛 / 无限积分：熔岩收完，进入决胜时刻（限时混战不拆墙——那里靠复活和击杀计分）
      if (state.mode !== 'arena' && z.level >= z.maxLevel) startSuddenDeath(state);
    }
  }

  // 决胜时刻：迷宫内部隔墙全部消失，回合不再受时限约束（改为最多再进行 SUDDEN_TIME 秒）
  function startSuddenDeath(state) {
    openWalls(state.map);
    state.sudden = { left: SUDDEN_TIME, nextDrain: SUDDEN_DRAIN };
    state.events.push({ type: 'wallsOpen' });
  }

  // 决胜时刻掉血：所有存活坦克各失去 1 点生命（护盾和出生保护都挡不住）。
  // - 正常情况：逐辆结算，场上只剩一人时立刻停手；
  // - 破局：如果所有人都会在这一轮一起耗尽生命（大家都只剩 1 点），
  //   就按战功留下一个人（击杀多的 → 伤害多的 → 阵亡少的 → 编号小的），其余人照常倒下。
  //   这样胜负由战功决定，而不是由坦克编号随机决出，也不会出现“谁也不死”的死循环
  function drainSudden(state) {
    const alive = state.tanks.filter(t => t.alive);
    if (alive.length <= 1) { state.events.push({ type: 'suddenDrain', kept: false, lastStand: false }); return; }
    if (alive.every(t => t.hp <= 1)) {
      const ranked = alive.slice().sort((a, b) =>
        (b.kills - a.kills) || (b.damageDealt - a.damageDealt) || (a.deaths - b.deaths) || (a.id - b.id));
      const stay = ranked[0];
      for (const t of alive) {
        if (t === stay) continue;
        t.hp = 0; t.flash = 0.2;
        state.events.push({ type: 'hit', tankId: t.id, attackerId: 0, x: t.x, y: t.y, kind: 'sudden', color: t.color });
        kill(state, t, null, 'sudden');
      }
      state.events.push({ type: 'suddenDrain', kept: false, lastStand: true, stayId: stay.id, stayName: stay.name });
      return;
    }
    for (const t of alive) {
      if (countAlive(state) <= 1) break;
      t.hp -= 1; t.flash = 0.2;
      state.events.push({ type: 'hit', tankId: t.id, attackerId: 0, x: t.x, y: t.y, kind: 'sudden', color: t.color });
      if (t.hp <= 0) kill(state, t, null, 'sudden');
    }
    state.events.push({ type: 'suddenDrain', kept: false, lastStand: false });
  }

  function countAlive(state) {
    let n = 0;
    for (const t of state.tanks) if (t.alive) n++;
    return n;
  }

  // 淘汰赛一回合结束：唯一幸存者 wins +1（每 1 次 +1 分，见 scoreOf）
  function endRound(state) {
    const survivors = state.tanks.filter(t => t.alive);
    const winner = survivors.length === 1 ? survivors[0] : null;
    if (winner) winner.wins++;
    state.phase = 'roundEnd';
    state.phaseTimer = 2.5;
    state.events.push({ type: 'roundEnd', round: state.round, winnerId: winner ? winner.id : null, survivors: survivors.map(t => t.id), timeout: !winner && survivors.length > 1 });
  }

  function updateLifecycle(state) {
    const cfg = state.config;
    let alive = 0, last = null;
    for (const t of state.tanks) if (t.alive) { alive++; last = t; }
    if (state.phase === 'playing') tickZone(state);

    // 限时混战：阵亡 3 秒后复活，打满时长结束，得分 = 击杀 - 阵亡
    if (state.mode === 'arena') {
      if (state.phase === 'playing') {
        for (const t of state.tanks) {
          if (t.alive) continue;
          t.respawn -= DT;
          if (t.respawn <= 0) respawnTank(state, t);
        }
        if (state.time >= cfg.duration) finish(state, 'time');
      }
      return;
    }

    // 无限积分：击杀 +1 分，阵亡不复活；场上仅剩 1 人并保持 soloHold 秒才结束本局，
    // 结束后 2.5 秒自动开下一局（地图随回合号重新生成），有分数上限时到达即整场结束
    if (state.mode === 'score') {
      if (state.phase === 'over') return;
      if (state.phase === 'playing') {
        state.roundTime += DT;
        if (state.sudden) {
          const s = state.sudden;
          s.left = Math.max(0, s.left - DT); s.nextDrain -= DT;
          while (s.nextDrain <= 0 && state.phase === 'playing') { s.nextDrain += SUDDEN_DRAIN; drainSudden(state); }
        }
        if (countAlive(state) <= 1) {
          state.soloTimer += DT;
          if (state.soloTimer >= cfg.soloHold) endRound(state);
        } else state.soloTimer = 0;
      } else if (state.phase === 'roundEnd') {
        state.phaseTimer -= DT;
        if (state.phaseTimer <= 0) {
          state.round++;
          resetRound(state);
          state.events.push({ type: 'roundStart', round: state.round });
        }
      }
      if (cfg.scoreCap > 0) {
        for (const t of state.tanks) {
          if (scoreOf(state, t) >= cfg.scoreCap) { finish(state, 'score'); break; }
        }
      }
      return;
    }

    // 淘汰赛：阵亡不复活，每击毁一辆 +1 分，活到最后再 +1 分；只剩一人或时间到则本回合结束
    if (state.phase === 'playing') {
      const s = state.sudden;
      if (s) {
        // 决胜时刻：不按回合时限结束，而是每 SUDDEN_DRAIN 秒全场掉血，最多再进行 SUDDEN_TIME 秒
        s.left -= DT; s.nextDrain -= DT;
        while (s.nextDrain <= 0 && state.phase === 'playing') { s.nextDrain += SUDDEN_DRAIN; drainSudden(state); }
        if (state.phase === 'playing' && (countAlive(state) <= 1 || s.left <= 0)) endRound(state);
      } else {
        state.roundTime += DT;
        if (alive <= 1 || state.roundTime >= cfg.roundTime) endRound(state);
      }
    } else if (state.phase === 'roundEnd') {
      state.phaseTimer -= DT;
      if (state.phaseTimer <= 0) {
        if (state.round >= cfg.rounds) finish(state, 'rounds');
        else {
          state.round++;
          resetRound(state);
          state.events.push({ type: 'roundStart', round: state.round });
        }
      }
    }
  }

  // 得分：限时混战 = 击杀 - 阵亡；淘汰赛 / 无限积分 = 击杀 + WIN_BONUS × 活到最后（回合/局）次数
  const WIN_BONUS = 1;
  function scoreOf(state, t) {
    if (state.mode === 'arena') return t.kills - t.deaths;
    const bonus = state.config && state.config.winBonus != null ? state.config.winBonus : WIN_BONUS;
    return t.kills + bonus * t.wins;
  }

  function getStandings(state) {
    const list = state.tanks.map(t => ({
      id: t.id, name: t.name, author: t.author, color: t.color,
      kills: t.kills, deaths: t.deaths, selfKills: t.selfKills, score: scoreOf(state, t), wins: t.wins,
      hp: t.hp, alive: t.alive, damageDealt: t.damageDealt, items: t.items, shots: t.shots, hits: t.hits,
      disabled: t.disabled, disabledReason: t.disabledReason,
    }));
    list.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (state.mode !== 'arena' && b.wins !== a.wins) return b.wins - a.wins;
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.damageDealt !== a.damageDealt) return b.damageDealt - a.damageDealt;
      if (a.deaths !== b.deaths) return a.deaths - b.deaths;
      return a.id - b.id;
    });
    list.forEach((s, i) => { s.rank = i + 1; });
    return list;
  }

  function finish(state, reason) {
    state.over = true;
    state.endReason = reason;
    state.phase = 'over';
    const standings = getStandings(state);   // 只排一次序：以前这里调用两次 getStandings
    state.result = { reason, standings, winnerId: standings[0] ? standings[0].id : null, tick: state.tick, time: state.time };
    state.events.push({ type: 'matchEnd', reason });
  }

  // ---------------------------------------------------------------- 观测视图（给策略看的数据）
  function getView(state, tankId) {
    const t = state.byId[tankId];
    if (!t) return null;
    const map = state.map, cfg = state.config;
    const enemies = [];
    for (const e of state.tanks) {
      if (e === t || !e.alive) continue;
      if (e.effects.cloak) continue;
      enemies.push({
        id: e.id, name: e.name, x: e.x, y: e.y, angle: e.angle, hp: e.hp, maxHp: PHYS.maxHp,
        vx: e.vx, vy: e.vy, shield: !!e.effects.shield, protected: e.protect > 0,
        effects: Object.keys(e.effects), color: e.color, idle: e.idle,
      });
    }
    const bullets = state.bullets.map(b => ({
      id: b.id, owner: b.owner, x: b.x, y: b.y, angle: b.angle, speed: b.speed,
      vx: Math.cos(b.angle) * b.speed, vy: Math.sin(b.angle) * b.speed,
      r: b.r, kind: b.big ? 'big' : b.kind, ghost: b.ghost, bounces: b.maxBounces - b.bounces, age: b.age, life: b.life,
    }));
    const items = state.items.map(it => ({ type: it.type, x: it.x, y: it.y, cx: it.cx, cy: it.cy, ttl: it.ttl }));
    const beams = state.beams.map(bm => ({ owner: bm.owner, color: bm.color, points: bm.points.map(p => ({ x: p.x, y: p.y })), ttl: bm.ttl, maxTtl: bm.maxTtl }));
    const boost = !!t.effects.speed;
    const z = state.zone;
    return {
      me: {
        id: t.id, name: t.name, x: t.x, y: t.y, angle: t.angle, hp: t.hp, maxHp: PHYS.maxHp,
        cooldown: t.cooldown, bullets: countBullets(state, t.id), maxBullets: t.effects.rapid ? 6 : PHYS.maxBullets,
        cell: { cx: clamp(Math.floor(t.x / CELL), 0, map.cols - 1), cy: clamp(Math.floor(t.y / CELL), 0, map.rows - 1) },
        effects: Object.keys(t.effects).map(k => ({ type: k, remaining: t.effects[k] })),
        shield: !!t.effects.shield, cloaked: !!t.effects.cloak, protected: t.protect > 0,
        speed: PHYS.tankSpeed * (boost ? 1.55 : 1), turnSpeed: PHYS.turnSpeed * (boost ? 1.35 : 1),
        move: t.move, turn: t.turn, blocked: t.blocked, inLava: inZone(state, t.x, t.y),
        // 罚站计时：idle 为原地不动的秒数；idleLeft 是距第一次掉血还有多少秒（满 8 秒开始累计，2 秒后见血）；
        // (anchorX, anchorY) 是判定“原地”的锚点，离开它 api.physics.idleRadius 像素才算动过
        idle: t.idle, idleLeft: Math.max(0, PHYS.idleBurn + PHYS.idlePeriod - t.idle), anchorX: t.ax, anchorY: t.ay,
        kills: t.kills, deaths: t.deaths, score: scoreOf(state, t),
      },
      world: {
        tick: state.tick, time: state.time, dt: DT, mode: state.mode, phase: state.phase,
        respawn: state.mode === 'arena',      // 限时混战阵亡后会复活；淘汰赛不会
        // 限时混战：距整局结束的秒数；淘汰赛：距本回合时限的秒数（决胜时刻期间是距决胜时限的秒数）
        timeLeft: state.sudden ? Math.max(0, state.sudden.left) : state.mode === 'arena' ? Math.max(0, cfg.duration - state.time) : Math.max(0, cfg.roundTime - state.roundTime),
        round: state.round, rounds: cfg.rounds,
        cols: map.cols, rows: map.rows, cellSize: CELL, width: map.width, height: map.height,
        // 迷宫内部隔墙是否已经全部消失（决胜时刻）；消失后 api.map / api.canMove / api.lineOfSight 等立即按新地图计算
        wallsOpen: !!map.open,
        // 决胜时刻（淘汰赛且开启熔岩蔓延时，熔岩收完之后出现；否则为 null）：
        // left 是决胜时限的剩余秒数，nextDrain 是距下一次全场掉血的秒数，每 drainEvery 秒所有存活坦克失去 1 点生命
        sudden: state.sudden ? { left: state.sudden.left, total: SUDDEN_TIME, drainEvery: SUDDEN_DRAIN, nextDrain: state.sudden.nextDrain } : null,
        // 熔岩圈（关闭熔岩蔓延时为 null）：安全区是格子矩形 [x0..x1] × [y0..y1]（含端点），其余格子都是熔岩
        zone: z ? {
          level: z.level, maxLevel: z.maxLevel, interval: z.interval, burn: ZONE_BURN, cool: ZONE_COOL,
          nextIn: zoneNextIn(state),
          x0: z.level, y0: z.level, x1: map.cols - 1 - z.level, y1: map.rows - 1 - z.level,
        } : null,
      },
      enemies, bullets, items, beams,
      // 隐身敌人的血量不能通过排行榜泄露（否则“隐身”形同虚设）：只打码 hp，战绩（含 alive）仍公开
      standings: state.tanks.map(o => ({
        id: o.id, name: o.name, author: o.author, kills: o.kills, deaths: o.deaths, score: scoreOf(state, o),
        hp: (o === t || !o.effects.cloak) ? o.hp : null, alive: o.alive,
      })),
    };
  }

  // ---------------------------------------------------------------- 导出
  return {
    version: '1.2.0',
    CELL, WALL_T, TICK_RATE, DT, MAX_TANKS, PHYS, MAP_SIZES, ITEM_TYPES, WIN_BONUS, SUDDEN_TIME, SUDDEN_DRAIN,
    createMatch, step, getView, getStandings, get scoreOf() { return scoreOf; }, finish, buildMap, makeRng, hashSeed, deriveSeed, roundMapSeed, buildRoundMap, zoneNextIn, openWalls,
    helpers: { clamp, normAngle, angleDiff, resolveCircle, circleHitsWall, castRay, castBullet, tracePath, lineOfSight, segPointDist, cellOpen, wallsNear, bfsDistances, openWalls },
  };
}

if (typeof module === 'object' && module.exports) module.exports = createTankEngine;
if (typeof globalThis !== 'undefined') globalThis.createTankEngine = createTankEngine;
