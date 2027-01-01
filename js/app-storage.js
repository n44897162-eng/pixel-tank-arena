/**
 * app-storage.js —— 共享命名空间、工具函数、全局引擎/渲染器实例与本地存储持久化
 */
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // 轻提示：不打断操作，片刻后自动消失（kind 为 'ok' / 'err' 时换个边框色）
  function toast(msg, kind) {
    let host = document.getElementById('toastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toastHost';
      document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.classList.add('out'), 2400);
    setTimeout(() => el.remove(), 2900);
  }

  function download(filename, content, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: type || 'text/plain' }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function newId() { return 'c' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function fmtTime(t) {
    // 快照缺失时 st.time 可能是 undefined：直接 toFixed 会显示 "0NaN"，列宽也会错位
    const v = Number.isFinite(t) ? Math.max(0, t) : 0;
    if (v >= 600) { const m = Math.floor(v / 60); return m + ':' + (v - m * 60).toFixed(1).padStart(4, '0'); }
    const s = v.toFixed(1);
    return (s.length < 5 ? '0'.repeat(5 - s.length) : '') + s + 's';
  }

  // 只在内容真的变了的时候才写 DOM（对战页每秒要刷新好几次 HUD，整块重建 innerHTML 既费 CPU 又会打断点击/hover）
  function setText(el, v) { if (el.__v !== v) { el.__v = v; el.textContent = v; } }
  function setHtml(el, v) { if (el.__v !== v) { el.__v = v; el.innerHTML = v; } }
  function setStyle(el, prop, v) { const k = '__s_' + prop; if (el[k] !== v) { el[k] = v; el.style[prop] = v; } }

  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) {
      try { localStorage.setItem(k, JSON.stringify(v)); return true; }
      catch (e) { LS.warnOnce(); return false; }   // 配额满/隐私模式：调用方要能感知失败
    },
    _warned: false,
    warnOnce() {
      if (LS._warned) return;
      LS._warned = true;
      setTimeout(() => toast('⚠ 浏览器本地存储不可用（配额满或隐私模式）：策略和设置本次不会保存', 'err'), 300);
    },
  };

  // ---------------------------------------------------------- 全局实例
  const engine = createTankEngine();
  const R = createTankRuntime();
  const sprites = createTankSprites();
  const renderer = createTankRenderer({ canvas: $('gameCanvas'), sprites, engine });
  TankBrains.setEngine(engine);
  // compileAsync 由 brains.js 提供，挂在 TankBrains 上（runtime 实例彼此独立，不能靠实例属性传递）
  R.compileAsync = TankBrains.compileAsync;

  // 共享内部命名空间：window.__TankApp 与 window.__PTA 指向同一对象，兼容 net.js / mobile.js
  const App = (window.__TankApp = window.__PTA = window.__PTA || {});
  Object.assign(App, {
    builtins: [],       // {id, name, author, desc, code}
    customs: [],        // {id, name, author, desc, code, updatedAt}
    settings: null,
    roster: [],
    battle: null,
    editor: { id: null, token: 0 },   // token：每次保存自增，用来丢弃“编译期间用户已改主意”的过期结果
    importing: false,                 // 导入进行中（防连续选文件导致同一策略被 push 两次）
    hudTimer: 0,
    pointer: { cx: 0, cy: 0, inside: false, down: false, throttle: null },   // 人机对战：鼠标输入（客户区坐标 + 左键状态）
    renderer,           // 调试入口：控制台里可查 transform / 小地图状态
  });

  // ---------------------------------------------------------- 默认配置与策略工具
  const DEFAULT_SETTINGS = {
    mapSize: 'medium', mode: 'arena', duration: 180, rounds: 5, roundTime: 60,
    items: true, lava: true, lavaSpeed: 1, tankCount: 6, tankCap: 40,
    showNames: true, seed: '', speed: 1, fillPool: null,
  };
  const DEFAULT_ROSTER = ['b:猎手', 'b:疯狗', 'b:狙击手', 'b:哨兵', 'b:新兵', 'random'];

  function allStrategies() { return App.builtins.concat(App.customs); }
  function findStrategy(id) { return allStrategies().find((s) => s.id === id) || null; }

  function paletteColor(i) {
    const n = Number(i);
    const idx = Number.isFinite(n) ? ((Math.trunc(n) % 20) + 20) % 20 : 0;
    return (sprites.PALETTE[idx] || sprites.PALETTE[0]).main;
  }

  // 得分：限时混战 = 击杀 − 阵亡；淘汰赛 = 击杀 + 1 × 回合胜；无限积分 = 击杀 + 1 × 局胜（与引擎 scoreOf 一致）
  function scoreOf(st, t) {
    if (st.mode === 'arena') return t.kills - t.deaths;
    const bonus = (st.config && st.config.winBonus != null) ? st.config.winBonus : engine.WIN_BONUS;
    return t.kills + bonus * (t.wins || 0);
  }

  function fmtScore(v) {
    // 联机结算来自服务器，老版本/字段缺失时可能是 undefined，不能显示成 "+undefined"
    const n = Number.isFinite(+v) ? +v : 0;
    return (n >= 0 ? '+' : '') + n;
  }

  // 坦克数量：2（1v1）到上限（默认 40，可在大厅里改）
  function setTankCount(n, cap) {
    const hi = Math.max(2, Math.min(engine.MAX_TANKS, Math.round(+cap || engine.MAX_TANKS)));
    n = Math.round(+n || 0);
    if (!isFinite(n)) n = 6;
    return Math.max(2, Math.min(hi, n));
  }

  function isHuman() { return App.settings.mode === 'human'; }

  // 编队占几个格子：人机对战里第一个位置固定是真人。
  // 上限按 MAX_TANKS 夹住（真人也算一辆）：超过时 engine.createMatch 会截断坦克，
  // 而 brains 是按完整 cfgs 建的，两边下标一旦错位，策略就会套到别的坦克身上。
  function slotsNeeded() {
    const total = Math.max(2, Math.min(engine.MAX_TANKS, App.settings.tankCount));
    return Math.max(1, total - (isHuman() ? 1 : 0));
  }

  function syncRosterLength() {
    const n = slotsNeeded();
    while (App.roster.length < n) App.roster.push('random');
    App.roster.length = n;
    // 清理已删除策略的引用
    for (let i = 0; i < App.roster.length; i++) {
      const id = App.roster[i];
      if (id !== 'random' && !findStrategy(id)) App.roster[i] = 'random';
    }
  }

  function saveCustoms() {
    const okSave = LS.set('pta.customs.v1', App.customs);
    if (!okSave) toast('⚠ 本地存储写入失败：策略只在当前页面有效，刷新后会丢失', 'err');
    return okSave;
  }
  function saveSettings() { LS.set('pta.settings.v1', App.settings); }
  function saveRoster() { LS.set('pta.roster.v1', App.roster); }

  function loadBuiltins() {
    App.builtins.length = 0;
    for (const raw of Array.isArray(window.__builtinRaw) ? window.__builtinRaw : []) {
      App.builtins.push({
        id: 'b:' + (raw.meta.name || ('内置' + App.builtins.length)),
        name: raw.meta.name || '未命名',
        author: raw.meta.author || '',
        desc: raw.meta.desc || '',
        code: R.fnBody(raw.fn),
      });
    }
  }

  function loadSavedState() {
    const rawCustoms = LS.get('pta.customs.v1', []);
    if (Array.isArray(rawCustoms)) {
      App.customs = rawCustoms.filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && typeof c.code === 'string').map((c) => ({
        id: c.id,
        name: typeof c.name === 'string' ? c.name : '未命名',
        author: typeof c.author === 'string' ? c.author : '',
        desc: typeof c.desc === 'string' ? c.desc : '',
        code: c.code,
        updatedAt: Number.isFinite(c.updatedAt) ? c.updatedAt : 0,
      }));
    } else {
      App.customs = [];
      LS.set('pta.customs.v1', []);
    }
    const rawSettings = LS.get('pta.settings.v1', {});
    const savedSettings = rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings) ? rawSettings : {};
    App.settings = Object.assign({}, DEFAULT_SETTINGS, savedSettings);
    // 旧版本保存的设置可能越界（比如上限改小后坦克数还很大），启动时统一夹到合法范围
    App.settings.tankCap = Math.max(2, Math.min(1000000, Math.round(+App.settings.tankCap || engine.MAX_TANKS)));
    App.settings.tankCount = Math.max(2, Math.min(Math.min(App.settings.tankCap, engine.MAX_TANKS), Math.round(+App.settings.tankCount || 6)));
    App.settings.lavaSpeed = Math.max(0.5, Math.min(3, +App.settings.lavaSpeed || 1));
    if (['arena', 'survival', 'human'].indexOf(App.settings.mode) < 0) App.settings.mode = 'arena';
    App.settings.showNames = App.settings.showNames !== false;
    // 随机填充组：null = 全部策略；数组 = 只从这些 id 里挑（空数组 = 一个都没选）
    if (Array.isArray(App.settings.fillPool)) {
      App.settings.fillPool = App.settings.fillPool.filter((x) => typeof x === 'string');
    } else {
      App.settings.fillPool = null;
    }
    const rawRoster = LS.get('pta.roster.v1', null);
    if (Array.isArray(rawRoster)) {
      App.roster = rawRoster.filter((x) => typeof x === 'string');
    } else {
      App.roster = DEFAULT_ROSTER.slice();
      LS.set('pta.roster.v1', App.roster);
    }
    syncRosterLength();
  }

  App.util = { $, esc, LS, toast, download, newId, sleep, fmtTime, setText, setHtml, setStyle };
  App.core = { engine, R, sprites, renderer };
  App.storage = {
    DEFAULT_SETTINGS, DEFAULT_ROSTER,
    allStrategies, findStrategy, paletteColor, scoreOf, fmtScore,
    setTankCount, isHuman, slotsNeeded, syncRosterLength,
    saveCustoms, saveSettings, saveRoster, loadBuiltins, loadSavedState,
  };

  // 联机客户端（js/net.js）与移动端（js/mobile.js）复用单机的渲染器、事件处理与 HUD：
  // 其余对战期钩子在 js/app-battle.js 中补齐挂载。
  App.internal = Object.assign(App.internal || {}, {
    renderer, engine, paletteColor, scoreOf, fmtScore, toast, esc,
    ITEM_TYPES: engine.ITEM_TYPES,
  });
})();
