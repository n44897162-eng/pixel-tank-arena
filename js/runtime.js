/**
 * runtime.js —— 策略运行时：编译策略代码，并为其提供 api 工具函数
 *
 * 浏览器：<script src="runtime.js"> 后得到全局函数 createTankRuntime()
 * Node  ：const createTankRuntime = require('./js/runtime.js')
 *
 * 策略代码 = 一段 JavaScript（函数体级别），需要定义：
 *   function onTick(me, world, api) { return { move, turn, fire }; }   // 必需
 *   function onStart(api) {}                                            // 可选，对局开始和每个新回合开始时调用
 *
 * 本文件同时被三种宿主使用：浏览器 Worker、浏览器主线程（降级）、Node 无头模拟器。
 */
function createTankRuntime() {
  'use strict';

  const TAU = Math.PI * 2;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const normAngle = (a) => { a = a % TAU; if (a > Math.PI) a -= TAU; else if (a < -Math.PI) a += TAU; return a; };
  const angleDiff = (from, to) => normAngle(to - from);
  const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];

  // ------------------------------------------------------------ 编译
  // 把策略代码包成函数体：console 被替换成限流转发器；末尾收集 onTick / onStart / meta
  function wrapSource(code) {
    return '"use strict";\n' + String(code) +
      '\n;return {' +
      '\n  onTick: (typeof onTick === "function") ? onTick : null,' +
      '\n  onStart: (typeof onStart === "function") ? onStart : null,' +
      '\n  meta: (typeof meta !== "undefined") ? meta : null' +
      '\n};';
  }

  // evaluator(src) 由宿主提供：new Function / vm.Script。返回 { ok, onTick, onStart, meta, error }
  function compile(code, evaluator) {
    const src = wrapSource(code);
    if (!evaluator) {
      evaluator = (s) => {
        const fn = new Function('console', s);
        return fn(makeConsoleStub(null));
      };
    }
    let lib;
    try { lib = evaluator(src); } catch (e) { return { ok: false, error: '语法/加载错误: ' + (e && e.message ? e.message : String(e)) }; }
    if (!lib || typeof lib.onTick !== 'function') return { ok: false, error: '没有找到 onTick 函数：策略必须定义 function onTick(me, world, api) {...}' };
    return { ok: true, onTick: lib.onTick, onStart: lib.onStart || null, meta: lib.meta || null };
  }

  function makeConsoleStub(ctx) {
    const forward = function () { if (ctx) pushLog(ctx, arguments); };
    return { log: forward, info: forward, warn: forward, error: forward, debug: function () {}, trace: function () {}, table: function () {} };
  }

  // 取函数源码的花括号内部，并去掉公共缩进（内置策略文件用 TankArena.builtin(meta, function () { ... }) 包裹）
  function fnBody(fn) {
    const s = String(fn);
    const i = s.indexOf('{'), j = s.lastIndexOf('}');
    if (i < 0 || j < 0) return '';
    const lines = s.slice(i + 1, j).replace(/\r\n/g, '\n').split('\n');
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    let min = Infinity;
    for (const ln of lines) if (ln.trim()) min = Math.min(min, ln.match(/^[ \t]*/)[0].length);
    if (!isFinite(min)) return '';
    return lines.map((ln) => ln.slice(min)).join('\n');
  }

  // 解析 TankArena.builtin({name, author, desc}, function () {...}) 格式的文件内容 → { ok, meta, code }
  function extractBuiltin(source, evaluator) {
    let captured = null;
    const TankArena = {
      builtin(meta, fn) { captured = { meta: meta || {}, code: fnBody(fn) }; },
      register(meta, fn) { captured = { meta: meta || {}, code: fnBody(fn) }; },
    };
    try {
      if (evaluator) evaluator(source, TankArena);
      else {
        const run = new Function('TankArena', 'module', 'exports', 'require', 'window', 'global', '"use strict";\n' + source + '\n;return true;');
        run(TankArena, undefined, undefined, undefined, undefined, undefined);
      }
    } catch (e) {
      return { ok: false, error: '文件执行失败: ' + (e && e.message ? e.message : String(e)) };
    }
    if (!captured) return { ok: false, error: '文件中没有找到 TankArena.builtin(...)' };
    return { ok: true, meta: captured.meta, code: captured.code };
  }

  // ------------------------------------------------------------ 上下文
  // 策略拿到的物理常量与墙体数组必须是副本：服务端 bots.js 直接传引擎的 PHYS 与 map 进来，
  // 原样暴露的话策略写 api.physics.tankSpeed 或 api.map.walls[i].x 会改到引擎（所有坦克一起变）。
  // 浏览器 Worker 里本来就是副本，但主线程降级模式同样会受影响，所以统一在这里拷贝。
  function clonePhysics(P) {
    const out = {};
    for (const k in P) if (Object.prototype.hasOwnProperty.call(P, k)) out[k] = P[k];
    return Object.freeze(out);
  }
  function cloneWalls(walls) {
    const out = new Array(walls.length);
    for (let i = 0; i < walls.length; i++) { const w = walls[i]; out[i] = { x: w.x, y: w.y, w: w.w, h: w.h }; }
    return Object.freeze(out);
  }
  function createContext(opts) {
    const map = opts.map;
    const ctx = {
      map,
      physics: clonePhysics(opts.physics),
      helpers: opts.helpers,
      dt: opts.dt || 1 / 30,
      debugOn: !!opts.debug,
      mapPublic: { cols: map.cols, rows: map.rows, cellSize: map.cellSize, wallThickness: map.wallThickness, width: map.width, height: map.height, walls: cloneWalls(map.walls) },
      rng: mulberry(opts.seed || 1),
      me: null, world: null,
      debug: [], logs: [], logsThisTick: 0,
      stuck: 0, lastPos: null,
      zone: null, zoneLevel: 0, zoneTarget: null, zoneUrgent: null, goWp: null, wallsOpen: false,
      fields: new Map(), fieldOrder: [],
      driveMode: 'forward',
    };
    return ctx;
  }

  // 把引擎交给运行时（可选）。决胜时刻迷宫内部隔墙全部消失时，引擎会原地修改它自己的地图对象；
  // 策略沙箱里的地图如果是这个对象的副本（浏览器 Worker），就需要用引擎的 openWalls 把副本也拆开
  let ENGINE = null;
  function useEngine(engine) { ENGINE = engine || null; }

  function mulberry(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function pushLog(ctx, args) {
    if (ctx.logsThisTick >= 6) return;
    ctx.logsThisTick++;
    const parts = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (typeof a === 'number') parts.push(Math.round(a * 1000) / 1000);
      else if (a && typeof a === 'object') { try { parts.push(JSON.stringify(a)); } catch (e) { parts.push(String(a)); } }
      else parts.push(String(a));
    }
    ctx.logs.push((ctx.world ? '[' + ctx.world.tick + '] ' : '') + parts.join(' '));
    if (ctx.logs.length > 300) ctx.logs.splice(0, ctx.logs.length - 300);
  }

  // 每个 tick 调用策略之前：更新 ctx.me / ctx.world，统计卡住时间，清空调试图形
  function prepareTick(ctx, me, world) {
    ctx.me = me; ctx.world = world;
    ctx.debug.length = 0;
    ctx.logsThisTick = 0;
    // 决胜时刻：迷宫内部隔墙全部消失。地图缓存、寻路缓存和认准的途经点全部作废
    const wallsOpen = !!world.wallsOpen;
    if (wallsOpen !== ctx.wallsOpen) {
      ctx.wallsOpen = wallsOpen;
      if (wallsOpen) {
        // 服务端 bot 的 ctx.map 就是引擎地图：引擎自己已经拆过墙了，不能再拆一次（也不能就地改）
        if (ENGINE && !ctx.map.open) ENGINE.openWalls(ctx.map);
        // 策略看到的 api.map.walls 是副本，必须同步成“只剩边界墙”，否则决胜时刻还在绕不存在的隔墙
        ctx.mapPublic.walls = cloneWalls(ctx.map.walls);
        ctx.mapPublic.open = !!ctx.map.open;
        ctx.fields.clear(); ctx.fieldOrder.length = 0;
        ctx.goWp = null; ctx.driveMode = 'forward';
      }
    }
    // 熔岩圈每收一圈，格子的通行代价就变了：所有寻路缓存作废
    const zoneLevel = world.zone ? world.zone.level : 0;
    if (zoneLevel !== ctx.zoneLevel) {
      ctx.zoneLevel = zoneLevel;
      ctx.fields.clear(); ctx.fieldOrder.length = 0;
    }
    ctx.zone = zoneLevel > 0 ? world.zone : null;
    const P = ctx.physics;
    const mv = Math.abs(me.move || 0);
    if (mv > 0.3 && ctx.lastPos) {
      const moved = Math.sqrt((me.x - ctx.lastPos.x) * (me.x - ctx.lastPos.x) + (me.y - ctx.lastPos.y) * (me.y - ctx.lastPos.y));
      const expected = mv * (me.move > 0 ? me.speed : me.speed * P.reverseFactor) * ctx.dt;
      if (moved < expected * 0.25) ctx.stuck += ctx.dt; else ctx.stuck = 0;
    } else {
      ctx.stuck = 0;
    }
    ctx.lastPos = { x: me.x, y: me.y };
  }

  // 换地图（淘汰赛每回合换新迷宫）：更新 api.map 的内容并清空寻路缓存
  function setMap(ctx, map) {
    ctx.goWp = null;
    // 原地更新旧地图对象而不是换一个新对象：createApi 里缓存了地图引用，
    // 换对象的话 canMove / lineOfSight / raycast / simulate 会一直按上一回合的旧迷宫计算。
    // 注意：服务端 bot 直接把引擎的 map 传进来（两者同一个对象）。此时不能 Object.assign——
    // 那会把引擎地图上的 v/h/walls 指向新对象，而同一回合里引擎还要继续按旧数组跑。
    // 所以：同一个对象就什么都不动；不同对象才把内容拷进去（并让 walls/v/h 换成本次的新数组）。
    if (ctx.map && ctx.map !== map) {
      // 浅拷贝会共享数组引用：必须显示地把 walls/v/h/buckets 换成本次的新数组，
      // 否则 api.canMove 读的 v/h 还是上一回合的（新回合出生点、寻路全错）。
      Object.assign(ctx.map, map);
      ctx.map.walls = map.walls;
      ctx.map.v = map.v;
      ctx.map.h = map.h;
      ctx.map.buckets = map.buckets;
      ctx.map.open = !!map.open;
    }
    ctx.map = ctx.map || map;
    const pub = ctx.mapPublic;
    pub.cols = map.cols; pub.rows = map.rows; pub.cellSize = map.cellSize; pub.wallThickness = map.wallThickness;
    pub.width = map.width; pub.height = map.height; pub.walls = cloneWalls(map.walls);
    pub.open = !!map.open;
    ctx.fields.clear(); ctx.fieldOrder.length = 0;
    ctx.stuck = 0; ctx.lastPos = null; ctx.zone = null; ctx.zoneTarget = null; ctx.zoneUrgent = null;
    ctx.wallsOpen = !!map.open;
  }

  // ------------------------------------------------------------ 寻路
  // 熔岩圈出现后，走进一个格子的代价：下一圈就会被淹到的格子相当于 EDGE_COST 个普通格子（能不贴边就不贴边），
  // 其余为 1；熔岩格相当于 LAVA_COST 个普通格子 —— 也就是“只要有一条不踩熔岩的路就绝不踩”，
  // 实在绕不过去（比如被困在即将被淹的一小块安全区里）才穿熔岩，并且挑踩熔岩格数最少的路线
  const LAVA_COST = 1000;
  const EDGE_COST = 2;

  function isLava(ctx, cx, cy) {
    const z = ctx.zone;
    return !!z && (cx < z.x0 || cx > z.x1 || cy < z.y0 || cy > z.y1);
  }

  function hasZone(ctx) { return !!(ctx.world && ctx.world.zone); }

  // 目标点落在熔岩里、而我自己还站在安全区：把目标挪到离它最近的可到达安全格中心，
  // 否则“朝敌人走”“往侧面躲”这类指令会一头扎进熔岩。返回 null 表示不需要调整。
  function safeGoal(ctx, x2, y2) {
    const z = ctx.zone, map = ctx.map, me = ctx.me;
    if (!z || z.level <= 0 || !me) return null;
    const cols = map.cols, CELL = map.cellSize;
    const gx = clamp(Math.floor(x2 / CELL), 0, cols - 1), gy = clamp(Math.floor(y2 / CELL), 0, map.rows - 1);
    if (!isLava(ctx, gx, gy)) return null;
    if (isLava(ctx, clamp(Math.floor(me.x / CELL), 0, cols - 1), clamp(Math.floor(me.y / CELL), 0, map.rows - 1))) return null;   // 我也泡在熔岩里：按原目标走
    const from = fieldTo(ctx, clamp(Math.floor(me.x / CELL), 0, cols - 1), clamp(Math.floor(me.y / CELL), 0, map.rows - 1));
    let best = null, bestKey = Infinity;
    for (let cy = z.y0; cy <= z.y1; cy++) {
      for (let cx = z.x0; cx <= z.x1; cx++) {
        const d = from[cy * cols + cx];
        if (!isFinite(d)) continue;
        const key = Math.hypot(cx - gx, cy - gy) * 4 + d;        // 离原目标最近，其次离我近
        if (key < bestKey) { bestKey = key; best = { x: cx * CELL + CELL / 2, y: cy * CELL + CELL / 2 }; }
      }
    }
    return best;
  }

  function cellCost(ctx, cx, cy) {
    const ring = floodInfo(ctx, (cx + 0.5) * ctx.map.cellSize, (cy + 0.5) * ctx.map.cellSize).ring;
    return ring === 0 ? LAVA_COST : ring === 1 ? EDGE_COST : 1;
  }

  // 带代价的最短路（Dijkstra，小顶堆），同样以目标格为源：dist[i] = 从格子 i 走到目标的加权格数
  function lavaField(ctx, gx, gy) {
    const map = ctx.map, H = ctx.helpers, cols = map.cols, n = cols * map.rows;
    const dist = new Float64Array(n).fill(Infinity);
    const cost = new Uint16Array(n);
    for (let i = 0; i < n; i++) cost[i] = cellCost(ctx, i % cols, (i / cols) | 0);
    const start = gy * cols + gx;
    dist[start] = 0;
    // 堆里每项是 [距离, 格子]；同一个格子可能被压入多次，取出时用 dist 过滤过期项
    const heap = [[0, start]];
    while (heap.length) {
      const top = heap[0], d = top[0], cur = top[1];
      heap[0] = heap[heap.length - 1]; heap.pop();
      for (let k = 0; ; ) {
        const l = k * 2 + 1, r = l + 1;
        let m = k;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === k) break;
        const t = heap[m]; heap[m] = heap[k]; heap[k] = t; k = m;
      }
      if (dist[cur] !== d) continue;
      const cx = cur % cols, cy = (cur / cols) | 0;
      const base = d + cost[cur];      // 从邻格走进 cur 的代价
      for (let dir = 0; dir < 4; dir++) {
        if (!H.cellOpen(map, cx, cy, dir)) continue;
        const ni = (cy + DIRS[dir][1]) * cols + (cx + DIRS[dir][0]);
        if (dist[ni] <= base) continue;
        dist[ni] = base;
        heap.push([base, ni]);
        for (let k = heap.length - 1; k > 0; ) {
          const p = (k - 1) >> 1;
          if (heap[p][0] <= heap[k][0]) break;
          const t = heap[p]; heap[p] = heap[k]; heap[k] = t; k = p;
        }
      }
    }
    return dist;
  }

  // 以目标格为源做 BFS，得到整张图到目标的格数距离场（带缓存）
  function fieldTo(ctx, gx, gy) {
    const map = ctx.map, key = gy * map.cols + gx;
    let f = ctx.fields.get(key);
    if (f) return f;
    f = hasZone(ctx) ? lavaField(ctx, gx, gy) : ctx.helpers.bfsDistances(map, gx, gy);
    ctx.fields.set(key, f);
    ctx.fieldOrder.push(key);
    if (ctx.fieldOrder.length > 24) ctx.fields.delete(ctx.fieldOrder.shift());
    return f;
  }

  // 某个点所在的格子会被第几圈熔岩淹掉、还有多少秒：ring=0 表示已经在熔岩里，1 表示下一圈就淹到
  // 永远淹不到（熔岩收完时仍在安全区，或没有熔岩圈）时 in = Infinity
  function floodInfo(ctx, x, y) {
    const z = ctx.world && ctx.world.zone, map = ctx.map;
    const cx = clamp(Math.floor(x / map.cellSize), 0, map.cols - 1), cy = clamp(Math.floor(y / map.cellSize), 0, map.rows - 1);
    if (!z) return { ring: Infinity, level: Infinity, in: Infinity };
    const out = Math.max(z.x0 - cx, cx - z.x1, z.y0 - cy, cy - z.y1);    // ≤ 0 表示此刻还在安全区内
    if (out <= 0 && z.level >= z.maxLevel) return { ring: Infinity, level: Infinity, in: Infinity };
    const ring = out > 0 ? 0 : 1 - out;
    return { ring, level: z.level + ring, in: ring === 0 ? 0 : z.nextIn + (ring - 1) * z.interval };
  }

  // 在“第 level 圈之后仍然安全”的格子矩形里，找从 (x, y) 出发按路程最近的一格。
  // 返回 { idx: 格子下标, d: 路程（加权格数） }；sticky 为 true 时目标带一点滞回：
  // 上一 tick 选中的目标只要还差不多近，就继续用它，避免在两个等距目标之间来回抖动
  function nearestInRect(ctx, x, y, level, sticky) {
    const map = ctx.map, cols = map.cols, rows = map.rows;
    const sx = clamp(Math.floor(x / map.cellSize), 0, cols - 1), sy = clamp(Math.floor(y / map.cellSize), 0, rows - 1);
    const from = fieldTo(ctx, sx, sy);
    const inRect = (cx, cy) => cx >= level && cx < cols - level && cy >= level && cy < rows - level;
    let best = -1, bestD = Infinity;
    for (let cy = level; cy < rows - level; cy++) {
      for (let cx = level; cx < cols - level; cx++) {
        const d = from[cy * cols + cx];
        if (d < bestD) { bestD = d; best = cy * cols + cx; }
      }
    }
    const prev = ctx.zoneTarget;
    if (sticky && prev && inRect(prev.cx, prev.cy)) {
      const pd = from[prev.cy * cols + prev.cx];
      if (isFinite(pd) && pd <= bestD + 2) { best = prev.cy * cols + prev.cx; bestD = pd; }
    }
    if (sticky) ctx.zoneTarget = best >= 0 ? { cx: best % cols, cy: (best / cols) | 0 } : null;
    return { idx: best, d: isFinite(bestD) ? bestD : Infinity };
  }

  // 两点之间坦克（半径 r）能否直线通过：不撞墙，也不穿过熔岩（起点自己所在的熔岩格除外，否则困在里面就永远出不来了）
  function pathClear(ctx, x1, y1, x2, y2, r) {
    const d = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1));
    const n = Math.max(1, Math.ceil(d / 3));
    const map = ctx.map, scx = Math.floor(x1 / map.cellSize), scy = Math.floor(y1 / map.cellSize);
    for (let k = 0; k <= n; k++) {
      const t = k / n, x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t;
      if (ctx.helpers.circleHitsWall(map, x, y, r)) return false;
      if (ctx.zone && isLava(ctx, Math.floor(x / map.cellSize), Math.floor(y / map.cellSize))) {
        if (Math.floor(x / map.cellSize) !== scx || Math.floor(y / map.cellSize) !== scy) return false;
      }
    }
    return true;
  }

  // 从当前位置出发，沿距离场下降到目标格，再做“拉直”处理，返回途经点数组（不含起点）
  function findPath(ctx, x1, y1, x2, y2, opts) {
    const fix = safeGoal(ctx, x2, y2);
    if (fix) { x2 = fix.x; y2 = fix.y; }
    const map = ctx.map, CELL = map.cellSize, P = ctx.physics;
    const cols = map.cols, rows = map.rows;
    const clampCell = (v, hi) => clamp(Math.floor(v / CELL), 0, hi - 1);
    const sx = clampCell(x1, cols), sy = clampCell(y1, rows), gx = clampCell(x2, cols), gy = clampCell(y2, rows);
    const field = fieldTo(ctx, gx, gy);
    if (field[sy * cols + sx] === Infinity) return null;
    const r = P.tankRadius + 1;
    const center = (cx, cy) => ({ x: cx * CELL + CELL / 2, y: cy * CELL + CELL / 2, cx, cy });
    if (sx === gx && sy === gy) {
      return pathClear(ctx, x1, y1, x2, y2, r) ? [{ x: x2, y: y2, cx: gx, cy: gy }] : [];
    }
    let cx = sx, cy = sy, guard = 0;
    const cells = [];
    while ((cx !== gx || cy !== gy) && guard++ < cols * rows) {
      let best = Infinity, bx = cx, by = cy;
      for (let d = 0; d < 4; d++) {
        if (!ctx.helpers.cellOpen(map, cx, cy, d)) continue;
        const nx = cx + DIRS[d][0], ny = cy + DIRS[d][1];
        const v = hasZone(ctx) ? field[ny * cols + nx] + cellCost(ctx, nx, ny) : field[ny * cols + nx];
        if (v < best) { best = v; bx = nx; by = ny; }
      }
      if (best === Infinity) return null;
      cx = bx; cy = by;
      cells.push(center(cx, cy));
    }
    // 终点：如果目标点本身能从目标格中心直线到达，就用目标点代替格中心
    const last = cells[cells.length - 1];
    if ((x2 !== last.x || y2 !== last.y) && pathClear(ctx, last.x, last.y, x2, y2, r)) cells[cells.length - 1] = { x: x2, y: y2, cx: gx, cy: gy };
    if (opts && opts.smooth === false) return cells;

    // 拉直：从当前位置贪心地跳到最远的可直接到达的途经点
    const out = [];
    let px = x1, py = y1, i = 0;
    while (i < cells.length) {
      let j = Math.min(cells.length - 1, i + 16);
      while (j > i && !pathClear(ctx, px, py, cells[j].x, cells[j].y, r)) j--;
      out.push(cells[j]);
      px = cells[j].x; py = cells[j].y;
      i = j + 1;
    }
    return out;
  }

  // ------------------------------------------------------------ api
  function createApi(ctx) {
    const map = ctx.map, P = ctx.physics, H = ctx.helpers, CELL = map.cellSize;
    const clampCell = (v, hi) => clamp(Math.floor(v / CELL), 0, hi - 1);
    const debug = {
      line(x1, y1, x2, y2, color) { if (ctx.debugOn && ctx.debug.length < 400) ctx.debug.push({ t: 'line', x1, y1, x2, y2, c: color || '#fff' }); },
      circle(x, y, r, color) { if (ctx.debugOn && ctx.debug.length < 400) ctx.debug.push({ t: 'circle', x, y, r, c: color || '#fff' }); },
      rect(x, y, w, h, color) { if (ctx.debugOn && ctx.debug.length < 400) ctx.debug.push({ t: 'rect', x, y, w, h, c: color || '#fff' }); },
      point(x, y, color) { if (ctx.debugOn && ctx.debug.length < 400) ctx.debug.push({ t: 'point', x, y, c: color || '#fff' }); },
      path(points, color) { if (ctx.debugOn && points && points.length > 1 && ctx.debug.length < 400) ctx.debug.push({ t: 'path', pts: points.map((p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p.x, y: p.y })), c: color || '#fff' }); },
      text(x, y, str, color) { if (ctx.debugOn && ctx.debug.length < 400) ctx.debug.push({ t: 'text', x, y, s: String(str), c: color || '#fff' }); },
      clear() { ctx.debug.length = 0; },
    };
    const api = {
      map: ctx.mapPublic,
      physics: P,
      debug,
      log() { pushLog(ctx, arguments); },

      random: () => ctx.rng(),
      clamp, normalizeAngle: normAngle, angleDiff,
      dist: (x1, y1, x2, y2) => Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1)),
      angleTo: (x1, y1, x2, y2) => Math.atan2(y2 - y1, x2 - x1),
      segPointDist: (x1, y1, x2, y2, px, py) => H.segPointDist(x1, y1, x2, y2, px, py).d,

      cellAt: (x, y) => ({ cx: clampCell(x, map.cols), cy: clampCell(y, map.rows) }),
      cellCenter: (cx, cy) => ({ x: cx * CELL + CELL / 2, y: cy * CELL + CELL / 2 }),
      inBounds: (cx, cy) => cx >= 0 && cy >= 0 && cx < map.cols && cy < map.rows,
      canMove: (cx, cy, dir) => H.cellOpen(map, cx, cy, dir),
      neighbors(cx, cy) {
        const out = [];
        for (let d = 0; d < 4; d++) if (H.cellOpen(map, cx, cy, d)) out.push({ cx: cx + DIRS[d][0], cy: cy + DIRS[d][1], dir: d });
        return out;
      },

      lineOfSight: (x1, y1, x2, y2) => H.lineOfSight(map, x1, y1, x2, y2),
      raycast(x, y, angle, maxDist) {
        const hit = H.castRay(map, x, y, Math.cos(angle), Math.sin(angle), maxDist || 2000);
        return hit ? { x: hit.x, y: hit.y, dist: hit.t, nx: hit.nx, ny: hit.ny } : null;
      },
      traceBullet(x, y, angle, opts) {
        opts = opts || {};
        return H.tracePath(map, x, y, angle, opts.bounces != null ? opts.bounces : P.bulletBounces, opts.maxDist || 2000, !!opts.throughWalls);
      },
      wallAt: (x, y, r) => H.circleHitsWall(map, x, y, r == null ? P.tankRadius : r),

      findPath: (x1, y1, x2, y2, opts) => findPath(ctx, x1, y1, x2, y2, opts),
      cellDistance(x1, y1, x2, y2) {
        const f = fieldTo(ctx, clampCell(x2, map.cols), clampCell(y2, map.rows));
        return f[clampCell(y1, map.rows) * map.cols + clampCell(x1, map.cols)];
      },
      reachable: (x1, y1, x2, y2) => isFinite(api.cellDistance(x1, y1, x2, y2)),

      // 熔岩圈（关闭熔岩蔓延时 inLava 恒为 false、zoneFloodIn 恒为 Infinity、zonePlan 恒为 null）：
      // inLava 判断某个点是否在熔岩里；zoneFloodIn 返回某个点所在的格子还有多少秒被淹（已在熔岩里 = 0，永远淹不到 = Infinity）；
      // safePoint 返回按路程最近的、当前没被淹的格子中心
      inLava: (x, y) => isLava(ctx, clampCell(x, map.cols), clampCell(y, map.rows)),
      zoneFloodIn: (x, y) => floodInfo(ctx, x, y).in,
      safePoint(x, y) {
        const z = ctx.zone;
        if (!z) return { x, y };
        const pick = nearestInRect(ctx, x, y, z.level, false);
        return api.cellCenter(pick.idx % map.cols, (pick.idx / map.cols) | 0);
      },
      // 撤离建议：目标（target，最终安全区里离我最近的格子）、路线（path，途经点数组）、走过去大约要多久（eta）、
      // 脚下这格还有多少秒被淹（in）。urgent 为 true 表示“已经泡在熔岩里”或“再不走就来不及在脚下被淹之前撤到安全区”，
      // 策略应当立刻沿 path 前进。建议写法：
      //   const plan = api.zonePlan();
      //   if (plan && plan.urgent) { const wp = plan.path[0]; return api.driveTo(wp.x, wp.y); }
      zonePlan() {
        const me = ctx.me, z = ctx.world && ctx.world.zone;
        if (!me || !z) return null;
        const fi = floodInfo(ctx, me.x, me.y);
        if (!isFinite(fi.in)) return null;                  // 熔岩全部收完也淹不到我：已经在最终安全区里
        const pick = nearestInRect(ctx, me.x, me.y, z.maxLevel, true);
        const tx = pick.idx % map.cols, ty = (pick.idx / map.cols) | 0;
        const target = api.cellCenter(tx, ty);
        const path = findPath(ctx, me.x, me.y, target.x, target.y) || [Object.assign({ cx: tx, cy: ty }, target)];
        let len = 0, turns = 0, px = me.x, py = me.y, pa = null;
        for (const p of path) {
          const a = Math.atan2(p.y - py, p.x - px);
          if (pa != null && Math.abs(angleDiff(pa, a)) > 0.5) turns++;
          len += Math.hypot(p.x - px, p.y - py);
          px = p.x; py = p.y; pa = a;
        }
        const eta = (len / me.speed + turns * 0.25) * 1.25;     // 留一点余量：贴着墙走会比直线慢
        // “该撤了”带滞回：一旦开始撤，要退到离熔岩还有两圈以上的格子里才解除，
        // 否则坦克刚踏进安全格就会停下来，下一 tick 又发现来不及，在格子边界来回抖动
        let urgent;
        if (fi.ring === 0 || eta + 0.8 >= fi.in) { ctx.zoneUrgent = z.level; urgent = true; }
        else if (fi.ring >= 2 || ctx.zoneUrgent !== z.level) { ctx.zoneUrgent = null; urgent = false; }
        else urgent = true;
        return { level: z.level, maxLevel: z.maxLevel, nextIn: z.nextIn, rings: fi.ring, in: fi.in, eta, target: Object.assign({ cx: tx, cy: ty }, target), path, urgent };
      },
      // 现在绕去 (x, y) 这个点（比如捡道具），之后还来不来得及再撤到最终安全区
      zoneViable(x, y) {
        const me = ctx.me, z = ctx.world && ctx.world.zone;
        if (!me || !z) return true;
        const fi = floodInfo(ctx, x, y);
        if (!isFinite(fi.in)) return true;
        const perCell = map.cellSize / me.speed;        // 走一个格子大约要多久
        const t1 = api.cellDistance(me.x, me.y, x, y) * perCell;
        const t2 = nearestInRect(ctx, x, y, z.maxLevel, false).d * perCell;
        return t1 + t2 + 1.5 < fi.in;
      },
      // 随机挑一个没被熔岩淹、能走到、而且去了之后还来得及撤回安全区的格子中心；minDist 为离自己至少多少格
      randomCell(minDist) {
        const me = ctx.me;
        if (minDist == null) minDist = 3;
        const from = fieldTo(ctx, clampCell(me.x, map.cols), clampCell(me.y, map.rows));
        let fallback = null;
        for (let i = 0; i < 24; i++) {
          const cx = (ctx.rng() * map.cols) | 0, cy = (ctx.rng() * map.rows) | 0;
          if (isLava(ctx, cx, cy)) continue;
          const d = from[cy * map.cols + cx];
          if (!isFinite(d)) continue;
          const c = api.cellCenter(cx, cy);
          if (floodInfo(ctx, c.x, c.y).in < d * 0.7 + 2) continue;
          if (d >= minDist) return c;
          if (!fallback) fallback = c;
        }
        return fallback || api.cellCenter(clampCell(me.x, map.cols), clampCell(me.y, map.rows));
      },

      // 沿迷宫路径朝目标走一步（= findPath + 朝下一个途经点 driveTo）。到达附近（默认 6 像素内）、
      // 走不到、或者目标已被熔岩淹没时 arrived 为 true（move/turn 为 0），这时应该换一个目标。
      // 这是最省事的“绕过迷宫走位”方法：绕开罚站规则、换防、追击、熔岩圈紧急撤离都可以直接用它。
      // opts.forward: true 表示只前进不倒车（先原地转到位再直着开），适合“必须离开原地”的走位
      goTo(x, y, opts) {
        const me = ctx.me;
        const arrive = opts && opts.arrive != null ? opts.arrive : 6;
        if (api.dist(me.x, me.y, x, y) < arrive) { ctx.goWp = null; return { move: 0, turn: 0, arrived: true, path: null, wp: null }; }
        const path = api.findPath(me.x, me.y, x, y);
        // 走不到，或者目标在熔岩里、findPath 把终点改写成了脚下这格：都算“到了”，
        // 让调用方换一个目标（否则会对着走不到的目标一直返回 move 0，被罚站规则烧死）
        if (!path || !path.length || api.dist(me.x, me.y, path[path.length - 1].x, path[path.length - 1].y) < arrive) {
          ctx.goWp = null;
          return { move: 0, turn: 0, arrived: true, path: path || null, wp: null };
        }
        // 途经点带一点“粘性”：认准一个途经点一直开到它附近再换下一个。
        // 每 tick 重新按距离挑途经点的话，坦克刚好停在两个点中间时目标会来回翻转，原地打转
        let wp = ctx.goWp;
        const near = (p) => api.dist(me.x, me.y, p.x, p.y) < 7;
        if (!wp || near(wp) || !path.some((p) => api.dist(p.x, p.y, wp.x, wp.y) < 8)) wp = path.find((p) => !near(p)) || path[path.length - 1];
        ctx.goWp = wp;
        // 路径是 findPath 算出来的：它决定穿一段熔岩（绕不过去）时就照着走，不再把途经点挪开
        const cmd = api.driveTo(wp.x, wp.y, { throughLava: true, forward: !!(opts && opts.forward) });
        return { move: cmd.move, turn: cmd.turn, arrived: false, path, wp };
      },

      // 罚站规则的自保动作：me.idleLeft 不足 2 秒（再原地不动就要掉血）时，从 16 个方向里挑一个
      // “转过去 + 直线开出去”最快能离开锚点（me.anchorX/anchorY）足够远的方向，
      // 返回 { move, turn }：先原地转，对准后直线开。没有哪个方向走得开（或熔岩把安全区压得很小、
      // 罚站规则暂停中）时返回 null。需要离开锚点多远见 api.physics.idleRadius。
      leaveSpot() {
        const me = ctx.me;
        if (!me || me.idleLeft == null || me.idleLeft > 2 || me.anchorX == null) return null;
        const ts = me.turnSpeed || P.turnSpeed, need = P.idleRadius + 3, reach = need + P.tankRadius + 6;
        const here = api.dist(me.anchorX, me.anchorY, me.x, me.y);
        let best = null, bestKey = Infinity;
        for (let k = 0; k < 16; k++) {
          const a = k * Math.PI / 8, turnT = Math.abs(api.angleDiff(me.angle, a)) / ts;
          const hit = api.raycast(me.x, me.y, a, reach);
          let room = (hit ? hit.dist : reach) - P.tankRadius * 1.3;      // 这个方向车身中心还能走多远
          // 我不在熔岩里时，只在不踩进熔岩的范围内挑（困在熔岩里时不受限制，怎么近怎么出来）
          if (ctx.zone && !api.inLava(me.x, me.y)) {
            for (let s = 3; s <= room; s += 3) {
              if (isLava(ctx, Math.floor((me.x + Math.cos(a) * s) / map.cellSize), Math.floor((me.y + Math.sin(a) * s) / map.cellSize))) { room = s - 3; break; }
            }
          }
          // 沿这个方向开多远才算离开了锚点；开到头都不够远的方向只能当作“先挪一挪”的备选
          let travel = 0, away = 0, ok = false;
          for (; travel <= room; travel += 3) {
            away = api.dist(me.anchorX, me.anchorY, me.x + Math.cos(a) * travel, me.y + Math.sin(a) * travel);
            if (travel > 0 && away >= need) { ok = true; break; }
          }
          if (!ok) { travel = room; if (travel < 10 || away < here + 5) continue; }
          const time = turnT + travel / me.speed;
          const key = (ok ? 0 : 1000) + time;                 // 能一步离开的方向优先，其中越快越好
          if (key < bestKey) { bestKey = key; best = a; }
        }
        if (best == null) return null;
        const diff = api.angleDiff(me.angle, best);
        return { move: Math.abs(diff) < 0.1 ? 1 : 0, turn: clamp(diff / (ts * ctx.dt), -1, 1), angle: best };
      },

      simulate(action, seconds) {
        const me = ctx.me, dt = ctx.dt;
        const n = Math.max(1, Math.min(120, Math.round((seconds == null ? 0.5 : seconds) / dt)));
        const mv = clamp(num(action && action.move), -1, 1), tn = clamp(num(action && action.turn), -1, 1);
        let x = me.x, y = me.y, a = me.angle, blocked = false;
        const sp = mv * (mv < 0 ? me.speed * P.reverseFactor : me.speed);
        const path = [{ x, y }];
        for (let i = 0; i < n; i++) {
          a = normAngle(a + tn * me.turnSpeed * dt);
          if (sp !== 0) {
            const r = H.resolveCircle(map, x + Math.cos(a) * sp * dt, y + Math.sin(a) * sp * dt, P.tankRadius);
            if (r.hit) blocked = true;
            x = r.x; y = r.y;
          }
          path.push({ x, y });
        }
        return { x, y, angle: a, path, blocked };
      },

      // opts.throughLava: true 表示“这段路是寻路算出来的，途经点在熔岩里也照走”（默认会改写成最近的安全格）
      driveTo(x, y, opts) {
        const me = ctx.me, dt = ctx.dt;
        if (!opts || !opts.throughLava) {
          const fix = safeGoal(ctx, x, y);
          if (fix) { x = fix.x; y = fix.y; }
        }
        const dx = x - me.x, dy = y - me.y, d = Math.sqrt(dx * dx + dy * dy);
        const arrive = opts && opts.arrive != null ? opts.arrive : 3;
        if (d <= arrive) { ctx.driveMode = 'forward'; return { move: 0, turn: 0, arrived: true, distance: d, angleDiff: 0 }; }
        const ts = me.turnSpeed || P.turnSpeed;
        const target = Math.atan2(dy, dx);
        const fwd = angleDiff(me.angle, target);
        const bwd = angleDiff(me.angle + Math.PI, target);
        const ease = err => Math.max(0.3, 1 - Math.abs(err) * 0.8);
        if (opts && opts.forward) {     // 只前进：先原地转到大体对准（误差 0.4 弧度内），再直着开
          return { move: Math.abs(fwd) < 0.4 ? Math.max(0.5, ease(fwd)) : 0, turn: clamp(fwd / (ts * dt), -1, 1), arrived: false, distance: d, angleDiff: fwd };
        }
        // 滞回：目标在侧面时不在前进/倒车之间来回抖动
        if (ctx.driveMode === 'forward' && Math.abs(fwd) > Math.PI / 2 + 0.25) ctx.driveMode = 'reverse';
        else if (ctx.driveMode === 'reverse' && Math.abs(fwd) < Math.PI / 2 - 0.25) ctx.driveMode = 'forward';
        // 要转的角度越大越放慢：边转边走画出的弧半径 = 速度 ÷ 转速，全速时 15 像素，
        // 在一格宽的走廊里会蹭墙卡住；放慢后弧半径只有几像素，能顺着走廊拐过去
        if (ctx.driveMode === 'forward') return { move: ease(fwd), turn: clamp(fwd / (ts * dt), -1, 1), arrived: false, distance: d, angleDiff: fwd };
        return { move: -ease(bwd), turn: clamp(bwd / (ts * dt), -1, 1), arrived: false, distance: d, angleDiff: bwd };
      },

      aimAt(x, y, tolerance) {
        const me = ctx.me;
        const diff = angleDiff(me.angle, Math.atan2(y - me.y, x - me.x));
        return { turn: clamp(diff / ((me.turnSpeed || P.turnSpeed) * ctx.dt), -1, 1), aligned: Math.abs(diff) <= (tolerance == null ? 0.04 : tolerance), angleDiff: diff };
      },
    };
    Object.defineProperty(api, 'stuck', { enumerable: true, get: () => ctx.stuck });
    return api;
  }

  // 组装传给 onTick 的 world 对象（静态地图信息 + 本 tick 的动态观测）
  function buildWorld(ctx, view) {
    const w = view.world;
    return {
      tick: w.tick, time: w.time, dt: w.dt, timeLeft: w.timeLeft, mode: w.mode, phase: w.phase, respawn: w.respawn, round: w.round, rounds: w.rounds,
      cols: w.cols, rows: w.rows, cellSize: w.cellSize, width: w.width, height: w.height,
      zone: w.zone || null, sudden: w.sudden || null,
      wallsOpen: !!w.wallsOpen,
      map: ctx.mapPublic, enemies: view.enemies, bullets: view.bullets, items: view.items, beams: view.beams, standings: view.standings,
    };
  }

  return { wrapSource, compile, extractBuiltin, createContext, prepareTick, createApi, buildWorld, fnBody, setMap, useEngine, makeConsoleStub };
}

if (typeof module === 'object' && module.exports) module.exports = createTankRuntime;
if (typeof globalThis !== 'undefined') globalThis.createTankRuntime = createTankRuntime;
