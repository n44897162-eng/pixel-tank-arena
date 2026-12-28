/**
 * brains.js —— 策略沙箱：每辆坦克一个 Web Worker，策略在其中运行
 *
 * 隔离与保护：
 *   - 策略代码编译、运行全部在 Worker 里，报错/死循环不影响主页面；
 *   - 每次 onTick 有硬超时（默认 150ms），超时则终止 Worker 并永久停用该坦克的策略；
 *   - onTick 抛错会被捕获并计数，错误过多同样停用；
 *   - 1–80 辆坦克默认全部使用 Worker；只有浏览器不支持 Worker 或 Worker 创建失败时才降级为主线程直跑
 *     （无沙箱、无超时保护，见 RULES.md 第 9 节）；超过 80 辆改用简易 AI（不执行策略代码）。
 *
 * 数据流（每个模拟 tick）：
 *   主线程 → worker: { t:'tick', view, debug }        view = engine.getView(...)
 *   worker  → 主线程: { t:'action', action, err, debug, logs }
 */
'use strict';

(function () {
  const R = createTankRuntime();
  const THINK_TIMEOUT = 150;      // 单次 onTick 超时（毫秒）
  const INIT_TIMEOUT = 5000;      // 编译+初始化超时
  const MAX_ERRORS = 150;         // 累计报错上限，超过则停用

  // ---------------------------------------------------------- Worker 源码
  // 引擎与运行时都是自包含的函数声明，直接 stringify 后拼进 worker 脚本（Blob URL，file:// 下也可用）。
  // 整个 worker 逻辑包在 IIFE 里：策略代码用 new Function 在全局作用域执行，看不到闭包里的 ctx/api/lib。
  let _blobUrl = null;
  function workerUrl() {
    if (_blobUrl) return _blobUrl;
    const src =
      '"use strict";\n' +
      '(function () {\n' +
      'const createTankEngine = (' + createTankEngine.toString() + ');\n' +
      'const createTankRuntime = (' + createTankRuntime.toString() + ');\n' +
      'const E = createTankEngine();\n' +
      'const R = createTankRuntime();\n' +
      'R.useEngine(E);\n' +
      'let ctx = null, api = null, lib = null, stub = null, cfg = null;\n' +
      'const __post = self.postMessage.bind(self);\n' +
      'try { Object.defineProperty(self, "postMessage", { value: __post, writable: false, configurable: false }); } catch (e) { /* ignore */ }\n' +
      // 策略代码与本脚本共用这个 worker 的全局作用域：先堵住联网、存储、再开线程的入口（self 与原型都覆盖）
      'const __blocked = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "Worker", "SharedWorker", "indexedDB", "caches", "BroadcastChannel", "WebTransport", "RTCPeerConnection", "navigator"];\n' +
      'for (const k of __blocked) {\n' +
      '  const deny = function () { throw new Error("策略沙箱禁止访问网络或存储：" + k); };\n' +
      '  try { Object.defineProperty(self, k, { value: deny, writable: false, configurable: false }); } catch (e) { try { self[k] = deny; } catch (e2) { /* ignore */ } }\n' +
      '  let p = Object.getPrototypeOf(self);\n' +
      '  while (p && p !== Object.prototype) {\n' +
      '    try { Object.defineProperty(p, k, { value: deny, writable: false, configurable: false }); } catch (e) { try { p[k] = deny; } catch (e2) { /* ignore */ } }\n' +
      '    p = Object.getPrototypeOf(p);\n' +
      '  }\n' +
      '}\n' +
      'function mapForRound(round) {\n' +
      '  return E.buildRoundMap(cfg.matchSeed, cfg.cols, cfg.rows, round || 1, cfg.maze);\n' +
      '}\n' +
      'function callStart() {\n' +
      '  if (!lib || !lib.onStart) return;\n' +
      '  try { lib.onStart(api); } catch (e) { __post({ t: "error", message: "onStart: " + (e && e.message || e) }); }\n' +
      '}\n' +
      'function __onMsg(ev) {\n' +
      '  const m = ev && ev.data;\n' +
      '  if (!m || typeof m !== "object") return;\n' +
      '  try {\n' +
      '    if (m.t === "init") {\n' +
      '      cfg = m;\n' +
      '      ctx = R.createContext({ map: mapForRound(m.round || 1), physics: E.PHYS, helpers: E.helpers, seed: m.brainSeed || 1, dt: E.DT, debug: false });\n' +
      '      api = R.createApi(ctx);\n' +
      '      stub = R.makeConsoleStub(ctx);\n' +
      '      const res = R.compile(m.code, function (s) { return new Function("console", s)(stub); });\n' +
      '      if (!res.ok) { __post({ t: "fatal", message: res.error }); return; }\n' +
      '      lib = { onTick: res.onTick, onStart: res.onStart };\n' +
      '      __post({ t: "ready" });\n' +
      '      callStart();\n' +
      '    } else if (m.t === "round") {\n' +
      '      if (ctx) { R.setMap(ctx, mapForRound(m.round)); ctx.debug.length = 0; }\n' +
      '      callStart();\n' +
      '    } else if (m.t === "check") {\n' +
      '      // 策略检查/导入：只在 Worker 里编译执行，第三方文件的顶层代码冻不住页面\n' +
      '      if (m.builtin) {\n' +
      '        // 注册式文件顶层是 TankArena.builtin(...)，不是策略函数体：先收集再检查，不能先走 R.compile\n' +
      '        let captured = null;\n' +
      '        const collector = { builtin(meta, fn) { captured = { meta: meta || {}, code: R.fnBody(fn) }; },\n' +
      '          register(meta, fn) { captured = { meta: meta || {}, code: R.fnBody(fn) }; } };\n' +
      '        try {\n' +
      '          new Function("TankArena", "module", "exports", "require", "window", "global", "document",\n' +
      '            \'"use strict";\\n\' + m.code)(collector, undefined, undefined, undefined, undefined, undefined);\n' +
      '        } catch (e) {\n' +
      '          __post({ t: "checkResult", id: m.id, ok: false, error: String((e && e.message) || e) });\n' +
      '          return;\n' +
      '        }\n' +
      '        if (!captured) { __post({ t: "checkResult", id: m.id, ok: false, error: "文件中没有 TankArena.builtin(...) 调用" }); return; }\n' +
      '        __post({ t: "checkResult", id: m.id, ok: true, meta: captured.meta, code: captured.code });\n' +
      '        return;\n' +
      '      }\n' +
      '      const res = R.compile(m.code, function (s) { return new Function("console", s)(R.makeConsoleStub(null)); });\n' +
      '      if (!res.ok) { __post({ t: "checkResult", id: m.id, ok: false, error: res.error }); return; }\n' +
      '      __post({ t: "checkResult", id: m.id, ok: true });\n' +
      '    } else if (m.t === "tick") {\n' +
      '      if (!lib) { __post({ t: "action", seq: m.seq, action: null, debug: [], logs: [] }); return; }\n' +
      '      ctx.debugOn = !!m.debug;\n' +
      '      R.prepareTick(ctx, m.view.me, m.view.world);\n' +
      '      const world = R.buildWorld(ctx, m.view);\n' +
      '      let action = null, err = null;\n' +
      '      try { action = lib.onTick(m.view.me, world, api) || null; }\n' +
      '      catch (e) { err = String((e && e.message) || e); }\n' +
      '      __post({ t: "action", seq: m.seq, action: action, err: err,\n' +
      '        debug: ctx.debugOn ? ctx.debug.slice(0, 200) : [], logs: ctx.logs.slice(-8).map(function (x) { return String(x).slice(0, 500); }) });\n' +
      '    }\n' +
      '  } catch (e) {\n' +
      '    __post({ t: "fatal", message: String((e && e.message) || e) });\n' +
      '  }\n' +
      '}\n' +
      'self.addEventListener("message", __onMsg);\n' +
      'try { Object.defineProperty(self, "onmessage", { value: null, writable: false, configurable: false }); } catch (e) { try { self.onmessage = null; } catch (e2) { /* ignore */ } }\n' +
      '})();\n';
    _blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    return _blobUrl;
  }

  // ---------------------------------------------------------- 主线程侧消息校验
  // Worker 与主页面共享策略代码：即使策略篡改 Worker 消息，主线程也只接受合法形状/上限内的数据
  function sanitizeAction(a) {
    if (!a || typeof a !== 'object') return null;
    const move = Number(a.move), turn = Number(a.turn);
    return {
      move: Number.isFinite(move) ? Math.max(-1, Math.min(1, move)) : 0,
      turn: Number.isFinite(turn) ? Math.max(-1, Math.min(1, turn)) : 0,
      fire: !!a.fire,
    };
  }
  function sanitizeDebug(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const str = (v, n) => String(v == null ? '' : v).slice(0, n || 80);
    for (const d of list.slice(0, 200)) {
      if (!d || typeof d !== 'object') continue;
      const t = String(d.t || '');
      if (t === 'line') out.push({ t, x1: num(d.x1), y1: num(d.y1), x2: num(d.x2), y2: num(d.y2), c: str(d.c, 32) });
      else if (t === 'circle') out.push({ t, x: num(d.x), y: num(d.y), r: num(d.r), c: str(d.c, 32) });
      else if (t === 'rect') out.push({ t, x: num(d.x), y: num(d.y), w: num(d.w), h: num(d.h), c: str(d.c, 32) });
      else if (t === 'point') out.push({ t, x: num(d.x), y: num(d.y), c: str(d.c, 32) });
      else if (t === 'text') out.push({ t, x: num(d.x), y: num(d.y), s: str(d.s, 120), c: str(d.c, 32) });
      else if (t === 'path') {
        const pts = Array.isArray(d.pts) ? d.pts.slice(0, 200).map((p) => ({ x: num(p && p.x), y: num(p && p.y) })) : [];
        out.push({ t, pts, c: str(d.c, 32) });
      }
    }
    return out;
  }
  function sanitizeLogs(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(-8).map((x) => String(x == null ? '' : x).slice(0, 500));
  }

  // ---------------------------------------------------------- Worker 版大脑
  class BrainWorker {
    constructor(cfg) {
      this.name = cfg.name;
      this.status = '初始化';   // 初始化 | 就绪 | 已停用
      this.error = '';
      this.errors = 0;
      this.timeouts = 0;
      this.timeoutStreak = 0;
      this.lastAction = null;
      this.lastDebug = [];
      this.lastLogs = [];
      this.dead = false;
      this.pending = null;
      this.nextSeq = 1;      // tick 请求序号：超时后迟到的旧响应必须与当前请求对得上才生效
      this.timer = 0;
      this.worker = new Worker(workerUrl());
      this.worker.onmessage = (ev) => this._onMessage(ev.data);
      this.worker.onerror = (e) => this.fail('Worker 异常: ' + (e.message || '未知错误'));
      this.readyPromise = new Promise((resolve) => { this._readyResolve = resolve; });
      this.initTimer = setTimeout(() => { if (this.status === '初始化') this.fail('策略初始化超时（编译超过 5 秒）'); }, INIT_TIMEOUT);
      this.worker.postMessage({
        t: 'init', code: cfg.code, matchSeed: cfg.matchSeed, cols: cfg.cols, rows: cfg.rows,
        maze: cfg.maze || null, round: cfg.round || 1, brainSeed: cfg.brainSeed || 1,
      });
    }

    _onMessage(m) {
      if (!m || typeof m !== 'object') return;
      if (m.t === 'ready') {
        clearTimeout(this.initTimer);
        this.status = '就绪';
        this._readyResolve();
      } else if (m.t === 'fatal') {
        this.fail('策略加载失败：' + String(m.message == null ? '' : m.message).slice(0, 500));
      } else if (m.t === 'error') {
        this.errors++;
        this.error = String(m.message == null ? '' : m.message).slice(0, 500);
        if (this.errors >= MAX_ERRORS) this.fail('策略错误过多（' + this.errors + ' 次），已停用');
      } else if (m.t === 'action') {
        this._settle(m);
      }
    }

    fail(message) {
      if (this.dead) return;
      this.dead = true;
      this.status = '已停用';
      this.error = message;
      clearTimeout(this.initTimer);
      clearTimeout(this.timer);
      try { this.worker.terminate(); } catch (e) { /* ignore */ }
      this.worker = null;
      if (this.pending) { const p = this.pending; this.pending = null; p.resolve(null); }
      this._readyResolve();
    }

    /** 发送一个 tick 的观测，返回 Promise<action|null> */
    think(view, debug) {
      if (this.dead || this.status !== '就绪') return Promise.resolve(null);
      const seq = this.nextSeq++;
      return new Promise((resolve) => {
        this.pending = { resolve, seq };
        this.timer = setTimeout(() => {
          this.timeouts++;
          this.timeoutStreak++;
          const p = this.pending;
          this.pending = null;
          this.timer = 0;
          // 标签页在后台时定时器会被浏览器节流，一到 150ms 就杀策略会误伤整场；
          // 另外偶发的一次卡顿也不该直接停用，连续 3 次（约 450ms）才算死循环。
          if (p && (this.timeoutStreak < 3 || (typeof document !== 'undefined' && document.hidden))) {
            p.resolve(null);
            return;
          }
          if (p) p.resolve(null);
          this.fail('onTick 连续超时 ' + THINK_TIMEOUT + 'ms × 3（疑似死循环或计算量过大），策略已终止');
        }, THINK_TIMEOUT);
        this.worker.postMessage({ t: 'tick', seq, view, debug: !!debug });
      });
    }

    _settle(m) {
      // 响应必须对应当前未完成的请求：超时后迟到的旧响应直接丢弃，
      // 否则旧帧的动作会用到新帧的游戏状态上，还会把连续超时计数错误清零
      if (!this.pending || m.seq !== this.pending.seq) return;
      clearTimeout(this.timer);
      this.timer = 0;
      const p = this.pending;
      this.pending = null;
      const err = m.err ? String(m.err).slice(0, 500) : '';
      if (err) {
        this.errors++;
        this.error = err;
        if (this.errors >= MAX_ERRORS) { this.fail('策略错误过多（' + this.errors + ' 次），已停用'); p.resolve(null); return; }
      }
      const action = sanitizeAction(m.action);
      this.lastAction = action;
      this.lastDebug = sanitizeDebug(m.debug);
      this.lastLogs = sanitizeLogs(m.logs);
      this.timeoutStreak = 0;
      p.resolve(action);
    }

    newRound(round) {
      if (!this.dead && this.worker) this.worker.postMessage({ t: 'round', round });
    }

    dispose() {
      clearTimeout(this.initTimer);
      clearTimeout(this.timer);
      if (this.worker) { try { this.worker.terminate(); } catch (e) { /* ignore */ } this.worker = null; }
      this.dead = true;
      if (this.pending) { const p = this.pending; this.pending = null; p.resolve(null); }
    }
  }

  // ---------------------------------------------------------- 主线程降级版大脑
  class BrainLocal {
    constructor(cfg) {
      this.name = cfg.name;
      this.status = '就绪';
      this.error = '';
      this.errors = 0;
      this.timeouts = 0;
      this.timeoutStreak = 0;
      this.lastAction = null;
      this.lastDebug = [];
      this.lastLogs = [];
      this.dead = false;
      const ctx = R.createContext({ map: buildLocalMap(cfg), physics: ENGINE.PHYS, helpers: ENGINE.helpers, seed: cfg.brainSeed || 1, dt: ENGINE.DT, debug: false });
      this.ctx = ctx;
      this.api = R.createApi(ctx);
      const res = R.compile(cfg.code);
      if (!res.ok) { this.dead = true; this.status = '已停用'; this.error = res.error; this.lib = null; }
      else { this.lib = res; try { if (res.onStart) res.onStart(this.api); } catch (e) { this.error = 'onStart: ' + e.message; } }
    }

    think(view, debug) {
      if (this.dead || !this.lib) return null;
      this.ctx.debugOn = !!debug;
      R.prepareTick(this.ctx, view.me, view.world);
      const world = R.buildWorld(this.ctx, view);
      try {
        this.lastAction = this.lib.onTick(view.me, world, this.api) || null;
      } catch (e) {
        this.errors++;
        this.error = String((e && e.message) || e);
        if (this.errors >= MAX_ERRORS) { this.dead = true; this.status = '已停用'; this.error += '（错误过多，已停用）'; }
        this.lastAction = null;
      }
      this.lastDebug = debug ? this.ctx.debug.slice(0, 200) : [];
      this.lastLogs = this.ctx.logs.slice(-8);
      return this.lastAction;
    }

    newRound(round) {
      if (this.dead || !this.lib) return;
      R.setMap(this.ctx, buildLocalMap({ cols: this.mapCfg.cols, rows: this.mapCfg.rows, matchSeed: this.mapCfg.matchSeed, maze: this.mapCfg.maze, round }));
      this.ctx.debug.length = 0;
      try { if (this.lib.onStart) this.lib.onStart(this.api); } catch (e) { this.error = 'onStart: ' + e.message; }
    }

    dispose() { this.dead = true; }
  }

  let ENGINE = null;   // 主线程引擎实例（降级模式用），由 setEngine 注入
  function setEngine(engine) { ENGINE = engine; R.useEngine(engine); }
  function buildLocalMap(cfg) {
    return ENGINE.buildRoundMap(cfg.matchSeed, cfg.cols, cfg.rows, cfg.round || 1, cfg.maze);
  }

  // ---------------------------------------------------------- 策略检查 Worker
  // 编辑器「检查」与文件导入共用：编译/执行都在独立线程，带硬超时。
  // 每次检查用完即弃（terminate），第三方代码不可能留下后台任务。
  const CHECK_TIMEOUT = 2000;
  function createCheck() {
    if (typeof Worker === 'undefined') return null;
    const worker = new Worker(workerUrl());
    let id = 0;
    const jobs = new Map();
    worker.onmessage = (ev) => {
      const m = ev && ev.data;
      if (!m || typeof m !== 'object' || m.t !== 'checkResult') return;
      const job = jobs.get(m.id);
      if (!job) return;
      clearTimeout(job.timer);
      jobs.delete(m.id);
      if (m.ok) {
        const rawMeta = m.meta && typeof m.meta === 'object' ? m.meta : {};
        const meta = {
          name: String(rawMeta.name == null ? '' : rawMeta.name).slice(0, 80),
          author: String(rawMeta.author == null ? '' : rawMeta.author).slice(0, 80),
          desc: String(rawMeta.desc == null ? '' : rawMeta.desc).slice(0, 400),
        };
        job.resolve({ ok: true, meta, code: typeof m.code === 'string' ? m.code : undefined });
      } else {
        job.resolve({ ok: false, error: String(m.error == null ? '检查失败' : m.error).slice(0, 500) });
      }
    };
    worker.onerror = () => {
      for (const [, job] of jobs) { clearTimeout(job.timer); job.resolve({ ok: false, error: '检查线程异常终止' }); }
      jobs.clear();
    };
    const run = (payload) => new Promise((resolve) => {
      const mid = ++id;
      const timer = setTimeout(() => {
        jobs.delete(mid);
        resolve({ ok: false, error: '检查超时（' + (CHECK_TIMEOUT / 1000) + ' 秒）：代码里可能有死循环' });
      }, CHECK_TIMEOUT);
      jobs.set(mid, { resolve, timer });
      worker.postMessage(Object.assign({ t: 'check', id: mid }, payload));
    });
    return {
      /** 编译一段策略代码（不执行注册式包装），返回 Promise<{ok, error?}> */
      compile(code) { return run({ code, builtin: false }); },
      /** 执行 TankArena.builtin(...) 包装文件并取回策略体，返回 Promise<{ok, meta, code}> */
      runBuiltin(text) { return run({ code: text, builtin: true }); },
      dispose() { try { worker.terminate(); } catch (e) { /* ignore */ } },
    };
  }

  /**
   * 为一场对局创建全部大脑。
   * cfgs: [{ name, code, brainSeed }]，顺序与 state.tanks 一致
   */
  function createBrains(cfgs, matchInfo, opts) {
    // 1–80 辆默认全部使用 Worker（每辆坦克独立沙箱 + 超时）；超过 80 辆由 app.js 改用简易 AI。
    // forceLocal 仅保留给特殊环境/测试显式降级（主线程直跑没有沙箱与超时保护）。
    const useWorker = typeof Worker !== 'undefined' && !(opts && opts.forceLocal);
    return cfgs.map((c, i) => {
      const full = Object.assign({}, c, matchInfo, { round: matchInfo.round || 1 });
      try {
        if (useWorker) return new BrainWorker(full);
      } catch (e) { /* Worker 创建失败 → 降级 */ }
      const local = new BrainLocal(full);
      local.mapCfg = { cols: matchInfo.cols, rows: matchInfo.rows, matchSeed: matchInfo.matchSeed, maze: matchInfo.maze };
      return local;
    });
  }

  window.TankBrains = { createBrains, setEngine, THINK_TIMEOUT, BrainWorker, BrainLocal, createCheck };

  // runtime.compile 的异步包装：优先走检查 Worker（可超时、不冻页面），
  // Worker 不可用时退回主线程同步编译（与旧行为一致）。
  // 注意：createTankRuntime() 每次调用返回独立实例，所以这里不能挂在自用实例上，
  // 必须放到原型可达的公共位置，让 app.js 等其他实例也能拿到。
  function compileAsync(code) {
    const c = createCheck();
    if (!c) return Promise.resolve(R.compile(code));
    return c.compile(code).then((r) => { c.dispose(); return r; }, () => ({ ok: false, error: '检查线程异常' }));
  }
  R.compileAsync = compileAsync;
  window.TankBrains.compileAsync = compileAsync;
})();
