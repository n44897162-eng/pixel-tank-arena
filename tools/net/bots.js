/**
 * bots.js —— 服务器端的“内置策略机器人”（联机房间里空位/掉线玩家由它接管）
 *
 * 策略代码跑在 tools/net/sandbox.js 提供的加固 vm 上下文里：宿主不向上下文传任何对象/函数，
 * 只传 JSON 字符串；上下文禁用 eval / new Function 与 wasm，并有单 tick 超时保护。
 * 注意：vm 不是 OS 级安全边界，不可信策略仍应放在独立进程/容器中运行（见 RULES.md 第 9 节）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const createTankEngine = require(path.join(ROOT, 'js', 'engine.js'));
const { loadStrategyFile: loadSandboxStrategy, createVmStrategy } = require('./sandbox');

const E = createTankEngine();

// 读取一个策略文件（支持 TankArena.builtin(...) 与纯代码两种格式，与 simulate.js 一致）
function loadStrategyFile(file) {
  try {
    return loadSandboxStrategy(file);
  } catch (e) {
    throw new Error('加载策略失败 ' + file + ': ' + (e && e.message ? e.message : e));
  }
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

// 创建一个机器人：加固 vm 隔离 + 单 tick 超时；返回 { name, think(view), resetMap(map), onStart(), errors, timeouts, lastError }
function createBot(entry, map, seed, opts) {
  const o = opts || {};
  const sb = createVmStrategy(entry, map, seed, { timeout: o.timeout || 150, debug: false });
  const stats = { errors: 0, timeouts: 0, lastError: '' };
  if (sb.loadError) {
    stats.errors++;
    stats.lastError = '加载错误: ' + sb.loadError;
  }
  const bot = {
    name: entry.name,
    author: entry.author,
    stats,
    onStart() {
      if (!sb.loaded) return;
      const r = sb.onStart();
      if (r.error) { stats.errors++; stats.lastError = 'onStart: ' + r.error; }
    },
    resetMap(newMap) {
      const r = sb.resetMap(newMap);
      if (r.error) { stats.errors++; stats.lastError = 'resetMap: ' + r.error; }
    },
    think(view) {
      if (!sb.loaded || !view) return null;
      const r = sb.think(view);
      if (r.timeout) stats.timeouts++;
      else if (r.error) { stats.errors++; stats.lastError = r.error; }
      const out = r.action;
      // 机器人也只允许合法动作，避免策略返回奇怪的东西把状态搞坏
      if (!out || typeof out !== 'object') return null;
      const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
      return { move: Math.max(-1, Math.min(1, num(out.move))), turn: Math.max(-1, Math.min(1, num(out.turn))), fire: !!out.fire };
    },
    dispose() { sb.dispose(); },
  };
  return bot;
}

module.exports = { loadStrategyFile, loadBuiltins, createBot };
