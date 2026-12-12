/**
 * bots.js —— 服务器端的“内置策略机器人”（联机房间里空位/掉线玩家由它接管）
 *
 * 和浏览器里的沙箱等价：策略代码跑在 vm 上下文里，有超时保护；
 * 只暴露 game API（api.*），看不到房间、网络和文件系统。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..', '..');
const createTankEngine = require(path.join(ROOT, 'js', 'engine.js'));
const createTankRuntime = require(path.join(ROOT, 'js', 'runtime.js'));

let R = null;
function runtime() {
  if (!R) { R = createTankRuntime(); R.useEngine(createTankEngine()); }
  return R;
}

// 读取一个策略文件（支持 TankArena.builtin(...) 与纯代码两种格式，与 simulate.js 一致）
function loadStrategyFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const base = path.basename(file, '.js');
  const r = runtime();
  if (/TankArena\s*\.\s*(builtin|register)\s*\(/.test(source)) {
    let captured = null;
    const sandbox = {
      TankArena: {
        builtin(meta, fn) { captured = { meta: meta || {}, code: r.fnBody(fn) }; },
        register(meta, fn) { captured = { meta: meta || {}, code: r.fnBody(fn) }; },
      },
    };
    try {
      vm.runInNewContext(source, sandbox, { filename: file, timeout: 2000 });
    } catch (e) {
      throw new Error('加载策略失败 ' + file + ': ' + e.message);
    }
    if (!captured) throw new Error(file + ' 里没有 TankArena.builtin(...)');
    const m = captured.meta;
    return { id: base, name: m.name || base, author: m.author || '', desc: m.desc || '', code: captured.code, file };
  }
  const nameMatch = source.match(/\/\/\s*@name\s*:?\s*(.+)/);
  const authorMatch = source.match(/\/\/\s*@author\s*:?\s*(.+)/);
  return { id: base, name: nameMatch ? nameMatch[1].trim() : base, author: authorMatch ? authorMatch[1].trim() : '', desc: '', code: source, file };
}

// 读取 strategies/ 目录下的全部内置策略（服务器启动时加载一次）
function loadBuiltins(dir) {
  const root = dir || path.join(ROOT, 'strategies');
  const out = [];
  for (const f of fs.readdirSync(root).sort()) {
    if (!f.endsWith('.js')) continue;
    try { out.push(loadStrategyFile(path.join(root, f))); } catch (e) { console.warn('[bots] ' + e.message); }
  }
  return out;
}

const E = createTankEngine();

// 创建一个机器人：vm 隔离 + 单 tick 超时；返回 { name, think(view), resetMap(map), onStart(), errors, timeouts, lastError }
function createBot(entry, map, seed, opts) {
  const o = opts || {};
  const r = runtime();
  const ctx = r.createContext({ map, physics: E.PHYS, helpers: E.helpers, seed, dt: E.DT, debug: false });
  const api = r.createApi(ctx);
  const logs = [];
  const stub = r.makeConsoleStub ? r.makeConsoleStub(ctx) : { log() {}, warn() {}, error() {} };
  const stats = { errors: 0, timeouts: 0, lastError: '' };
  const context = vm.createContext({ __console: stub, __lib: null, __me: null, __world: null, __api: api, __out: null });
  let lib = null, callScript = null;
  try {
    const loader = new vm.Script('(function(console){' + r.wrapSource(entry.code) + '\n})', { filename: entry.name + '.js' });
    lib = loader.runInContext(context, { timeout: 1000 })(stub);
    if (!lib || typeof lib.onTick !== 'function') throw new Error('没有找到 onTick 函数');
    context.__lib = { onTick: lib.onTick, onStart: lib.onStart };
    callScript = new vm.Script('__out = __lib.onTick(__me, __world, __api)', { filename: entry.name + '.tick.js' });
  } catch (e) {
    stats.errors++;
    stats.lastError = '加载错误: ' + e.message;
    lib = null;
  }
  const bot = {
    name: entry.name,
    author: entry.author,
    stats,
    onStart() {
      if (!lib || !lib.onStart) return;
      try {
        context.__me = null; context.__world = null;
        new vm.Script('__lib.onStart && __lib.onStart(__api)').runInContext(context, { timeout: Math.max(o.timeout || 150, 200) });
      } catch (e) { stats.errors++; stats.lastError = 'onStart: ' + e.message; }
    },
    resetMap(newMap) { r.setMap(ctx, newMap); },
    think(view) {
      if (!lib || !view) return null;
      r.prepareTick(ctx, view.me, view.world);
      const world = r.buildWorld(ctx, view);
      context.__me = view.me; context.__world = world;
      try {
        callScript.runInContext(context, { timeout: o.timeout || 150 });
      } catch (e) {
        if (/timed out/i.test(String(e && e.message))) stats.timeouts++;
        else { stats.errors++; stats.lastError = e.message; }
        return null;
      }
      const out = context.__out;
      // 机器人也只允许合法动作，避免策略返回奇怪的东西把状态搞坏
      if (!out || typeof out !== 'object') return null;
      const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
      return { move: Math.max(-1, Math.min(1, num(out.move))), turn: Math.max(-1, Math.min(1, num(out.turn))), fire: !!out.fire };
    },
  };
  return bot;
}

module.exports = { loadStrategyFile, loadBuiltins, createBot };