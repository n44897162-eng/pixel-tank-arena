/**
 * brains.js —— 策略沙箱：每辆坦克一个 Web Worker，策略在其中运行
 *
 * 隔离与保护：
 *   - 策略代码编译、运行全部在 Worker 里，报错/死循环不影响主页面；
 *   - 每次 onTick 有硬超时（默认 150ms），超时则终止 Worker 并永久停用该坦克的策略；
 *   - onTick 抛错会被捕获并计数，错误过多同样停用；
 *   - 浏览器不支持 Worker 时自动降级为主线程直跑（无超时保护）。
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
  // 引擎与运行时都是自包含的函数声明，直接 stringify 后拼进 worker 脚本（Blob URL，file:// 下也可用）
  let _blobUrl = null;
  function workerUrl() {
    if (_blobUrl) return _blobUrl;
    const src =
      '"use strict";\n' +
      'const createTankEngine = (' + createTankEngine.toString() + ');\n' +
      'const createTankRuntime = (' + createTankRuntime.toString() + ');\n' +
      'const E = createTankEngine();\n' +
      'const R = createTankRuntime();\n' +
      'R.useEngine(E);\n' +
      'let ctx = null, api = null, lib = null, stub = null, cfg = null;\n' +
      // 策略代码与本脚本共用这个 worker 的全局作用域：先堵住联网、存储、再开线程的入口
      'for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "Worker", "SharedWorker", "indexedDB", "caches"]) {\n' +
      '  try { self[k] = function () { throw new Error("策略沙箱禁止访问网络或存储：" + k); }; } catch (e) { /* ignore */ }\n' +
      '}\n' +
      'function mapForRound(round) {\n' +
      '  return E.buildRoundMap(cfg.matchSeed, cfg.cols, cfg.rows, round || 1, cfg.maze);\n' +
      '}\n' +
      'function callStart() {\n' +
      '  if (!lib || !lib.onStart) return;\n' +
      '  try { lib.onStart(api); } catch (e) { self.postMessage({ t: "error", message: "onStart: " + (e && e.message || e) }); }\n' +
      '}\n' +
      'self.onmessage = function (ev) {\n' +
      '  const m = ev.data;\n' +
      '  try {\n' +
      '    if (m.t === "init") {\n' +
      '      cfg = m;\n' +
      '      ctx = R.createContext({ map: mapForRound(m.round || 1), physics: E.PHYS, helpers: E.helpers, seed: m.brainSeed || 1, dt: E.DT, debug: false });\n' +
      '      api = R.createApi(ctx);\n' +
      '      stub = R.makeConsoleStub(ctx);\n' +
      '      const res = R.compile(m.code, function (s) { return new Function("console", s)(stub); });\n' +
      '      if (!res.ok) { self.postMessage({ t: "fatal", message: res.error }); return; }\n' +
      '      lib = { onTick: res.onTick, onStart: res.onStart };\n' +
      '      self.postMessage({ t: "ready" });\n' +
      '      callStart();\n' +
      '    } else if (m.t === "round") {\n' +
      '      if (ctx) { R.setMap(ctx, mapForRound(m.round)); ctx.debug.length = 0; }\n' +
      '      callStart();\n' +
      '    } else if (m.t === "tick") {\n' +
      '      if (!lib) { self.postMessage({ t: "action", action: null, debug: [], logs: [] }); return; }\n' +
      '      ctx.debugOn = !!m.debug;\n' +
      '      R.prepareTick(ctx, m.view.me, m.view.world);\n' +
      '      const world = R.buildWorld(ctx, m.view);\n' +
      '      let action = null, err = null;\n' +
      '      try { action = lib.onTick(m.view.me, world, api) || null; }\n' +
      '      catch (e) { err = String((e && e.message) || e); }\n' +
      '      self.postMessage({ t: "action", action: action, err: err,\n' +
      '        debug: ctx.debugOn ? ctx.debug.slice(0, 200) : [], logs: ctx.logs.slice(-8) });\n' +
      '    }\n' +
      '  } catch (e) {\n' +
      '    self.postMessage({ t: "fatal", message: String((e && e.message) || e) });\n' +
      '  }\n' +
      '};\n';
    _blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    return _blobUrl;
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
      if (m.t === 'ready') {
        clearTimeout(this.initTimer);
        this.status = '就绪';
        this._readyResolve();
      } else if (m.t === 'fatal') {
        this.fail('策略加载失败：' + m.message);
      } else if (m.t === 'error') {
        this.errors++;
        this.error = m.message;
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
      return new Promise((resolve) => {
        this.pending = { resolve };
        this.timer = setTimeout(() => {
          this.timeouts++;
          this.timeoutStreak++;
          const p = this.pending;
          this.pending = null;
          // 标签页在后台时定时器会被浏览器节流，一到 150ms 就杀策略会误伤整场；
          // 另外偶发的一次卡顿也不该直接停用，连续 3 次（约 450ms）才算死循环。
          if (p && (this.timeoutStreak < 3 || (typeof document !== 'undefined' && document.hidden))) {
            p.resolve(null);
            return;
          }
          if (p) p.resolve(null);
          this.fail('onTick 连续超时 ' + THINK_TIMEOUT + 'ms × 3（疑似死循环或计算量过大），策略已终止');
        }, THINK_TIMEOUT);
        this.worker.postMessage({ t: 'tick', view, debug: !!debug });
      });
    }

    _settle(m) {
      if (!this.pending) return;
      clearTimeout(this.timer);
      const p = this.pending;
      this.pending = null;
      if (m.err) {
        this.errors++;
        this.error = m.err;
        if (this.errors >= MAX_ERRORS) { this.fail('策略错误过多（' + this.errors + ' 次），已停用'); p.resolve(null); return; }
      }
      this.lastAction = m.action;
      this.lastDebug = m.debug || [];
      this.lastLogs = m.logs || [];
      this.timeoutStreak = 0;
      p.resolve(m.action);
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

  /**
   * 为一场对局创建全部大脑。
   * cfgs: [{ name, code, brainSeed }]，顺序与 state.tanks 一致
   */
  function createBrains(cfgs, matchInfo, opts) {
    // 坦克很多时不再一人开一个 Worker（几百个线程反而会拖死浏览器），改为全部在主线程跑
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

  window.TankBrains = { createBrains, setEngine, THINK_TIMEOUT, BrainWorker, BrainLocal };
})();
