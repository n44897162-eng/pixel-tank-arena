/**
 * sandbox.js —— Node 端策略沙箱（tools/net/bots.js 与 tools/simulate.js 共用）
 *
 * 边界说明（与 RULES.md 第 9 节一致）：
 *   - 策略代码、运行时与引擎辅助函数全部在独立的 vm 上下文里执行；
 *   - 宿主不向上下文传递任何对象或函数，只通过不可配置的字符串属性传 JSON 文本，
 *     策略拿不到宿主 realm 的 Object / Function 构造器；
 *   - 上下文禁用字符串代码生成（eval / new Function）与 wasm；
 *   - 顶层加载、onStart、每次 onTick 都有超时保护。
 *   - 注意：vm 不是操作系统级安全边界；不可信策略仍应放在独立进程/容器中运行。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..', '..');
const createTankEngine = require(path.join(ROOT, 'js', 'engine.js'));
const createTankRuntime = require(path.join(ROOT, 'js', 'runtime.js'));

const HAS_DONT_CONTEXTIFY = !!(vm.constants && vm.constants.DONT_CONTEXTIFY);
const CODE_GEN = { strings: false, wasm: false };
const MAX_ACTION_JSON = 64 * 1024;
const R = createTankRuntime();

function createHardenedContext() {
  if (HAS_DONT_CONTEXTIFY) return vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: CODE_GEN });
  return vm.createContext(Object.create(null), { codeGeneration: CODE_GEN });
}

function defineData(ctx, name, value) {
  Object.defineProperty(ctx, name, { value: value == null ? '' : String(value), writable: true, configurable: false, enumerable: false });
}

function errMsg(e) {
  return String(e && e.message ? e.message : e).slice(0, 500);
}

function mapToJSON(map) {
  return JSON.stringify({
    cols: map.cols, rows: map.rows, cellSize: map.cellSize, wallThickness: map.wallThickness,
    width: map.width, height: map.height, seed: map.seed, open: !!map.open,
    v: Array.from(map.v || []), h: Array.from(map.h || []),
    walls: (map.walls || []).map((w) => ({ x: w.x, y: w.y, w: w.w, h: w.h })),
  });
}

// 读取一个策略文件（支持 TankArena.builtin(...) 与纯代码两种格式）。
// 注册式文件的顶层代码只在加固后的 vm 上下文里执行，拿不到宿主对象；纯代码文件不在这里执行。
function loadStrategyFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const base = path.basename(file, '.js');
  if (/TankArena\s*\.\s*(builtin|register)\s*\(/.test(source)) {
    const ctx = createHardenedContext();
    try {
      const boot = new vm.Script(
        '"use strict";\n' +
        'const __R = (' + createTankRuntime.toString() + ')();\n' +
        'globalThis.__captured = null;\n' +
        'globalThis.TankArena = {\n' +
        '  builtin: function (meta, fn) { __captured = { meta: meta || {}, code: __R.fnBody(fn) }; },\n' +
        '  register: function (meta, fn) { __captured = { meta: meta || {}, code: __R.fnBody(fn) }; }\n' +
        '};\n',
        { filename: 'sandbox-boot.js' }
      );
      boot.runInContext(ctx, { timeout: 1000 });
      new vm.Script(source, { filename: file }).runInContext(ctx, { timeout: 2000 });
      const json = new vm.Script('__captured ? JSON.stringify({ meta: __captured.meta, code: __captured.code }) : ""', { filename: 'sandbox-read.js' })
        .runInContext(ctx, { timeout: 1000 });
      if (!json) throw new Error('没有找到 TankArena.builtin(...)');
      const parsed = JSON.parse(json);
      const m = parsed && parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {};
      const code = parsed && typeof parsed.code === 'string' ? parsed.code : '';
      return {
        id: base,
        name: String(m.name || base).slice(0, 80),
        author: String(m.author || '').slice(0, 80),
        desc: String(m.desc || '').slice(0, 400),
        code,
        file,
      };
    } catch (e) {
      throw new Error(errMsg(e));
    }
  }
  const nameMatch = source.match(/\/\/\s*@name\s*:?\s*(.+)/);
  const authorMatch = source.match(/\/\/\s*@author\s*:?\s*(.+)/);
  return { id: base, name: nameMatch ? nameMatch[1].trim().slice(0, 80) : base, author: authorMatch ? authorMatch[1].trim().slice(0, 80) : '', desc: '', code: source, file };
}

// 创建一个 vm 策略实例：返回 { loaded, loadError, think(view), onStart(), resetMap(map), dispose() }
function createVmStrategy(entry, map, seed, opts) {
  const o = opts || {};
  const timeout = Math.max(10, Number(o.timeout) || 150);
  const debug = !!o.debug;
  const filename = String((entry && entry.name) || 'strategy') + '.js';
  const ctx = createHardenedContext();
  defineData(ctx, '__mapJson', '');
  defineData(ctx, '__viewJson', '');
  defineData(ctx, '__outJson', '');
  let loadError = null;
  let disposed = false;
  let tickScript = null;
  let startScript = null;
  let setMapScript = null;

  try {
    const boot = new vm.Script(
      '"use strict";\n' +
      'const __createTankEngine = (' + createTankEngine.toString() + ');\n' +
      'const __createTankRuntime = (' + createTankRuntime.toString() + ');\n' +
      'const __E = __createTankEngine();\n' +
      'const __R = __createTankRuntime();\n' +
      '__R.useEngine(__E);\n' +
      'let __ctx = null, __api = null, __lib = null, __stub = null;\n' +
      'function __mapFromJSON(json) {\n' +
      '  const m = JSON.parse(json);\n' +
      '  m.v = Uint8Array.from(m.v || []);\n' +
      '  m.h = Uint8Array.from(m.h || []);\n' +
      '  const gw = m.cols + 2, gh = m.rows + 2;\n' +
      '  const buckets = new Array(gw * gh);\n' +
      '  for (let i = 0; i < buckets.length; i++) buckets[i] = [];\n' +
      '  for (let i = 0; i < m.walls.length; i++) {\n' +
      '    const w = m.walls[i];\n' +
      '    const x0 = Math.max(-1, Math.floor(w.x / m.cellSize)), x1 = Math.min(m.cols, Math.floor((w.x + w.w) / m.cellSize));\n' +
      '    const y0 = Math.max(-1, Math.floor(w.y / m.cellSize)), y1 = Math.min(m.rows, Math.floor((w.y + w.h) / m.cellSize));\n' +
      '    for (let by = y0; by <= y1; by++) for (let bx = x0; bx <= x1; bx++) buckets[(by + 1) * gw + (bx + 1)].push(w);\n' +
      '  }\n' +
      '  m.buckets = buckets; m.gw = gw; m.gh = gh;\n' +
      '  return m;\n' +
      '}\n' +
      'function __init(mapJson, seed, debug) {\n' +
      '  const map = __mapFromJSON(mapJson);\n' +
      '  __ctx = __R.createContext({ map, physics: __E.PHYS, helpers: __E.helpers, seed, dt: __E.DT, debug: !!debug });\n' +
      '  __api = __R.createApi(__ctx);\n' +
      '  __stub = __R.makeConsoleStub(__ctx);\n' +
      '  return true;\n' +
      '}\n' +
      'function __setMap(mapJson) {\n' +
      '  if (!__ctx) return false;\n' +
      '  __R.setMap(__ctx, __mapFromJSON(mapJson));\n' +
      '  return true;\n' +
      '}\n',
      { filename: 'sandbox-boot.js' }
    );
    boot.runInContext(ctx, { timeout: 1000 });
    ctx.__mapJson = mapToJSON(map);
    new vm.Script('__init(__mapJson, ' + (Number(seed) || 0) + ', ' + (debug ? 'true' : 'false') + ')', { filename: 'sandbox-init.js' })
      .runInContext(ctx, { timeout: 1000 });
    const loader = new vm.Script('__lib = (function(console){' + R.wrapSource(String((entry && entry.code) || '')) + '\n})(__stub);', { filename });
    loader.runInContext(ctx, { timeout: 1000 });
    new vm.Script('(function(){ if (!__lib || typeof __lib.onTick !== "function") throw new Error("没有找到 onTick 函数"); return true; })()', { filename: filename + '.check' })
      .runInContext(ctx, { timeout: 500 });
    tickScript = new vm.Script(
      '(function(){\n' +
      '  __outJson = "";\n' +
      '  const __v = JSON.parse(__viewJson);\n' +
      '  __R.prepareTick(__ctx, __v.me, __v.world);\n' +
      '  const __w = __R.buildWorld(__ctx, __v);\n' +
      '  const __a = __lib.onTick(__v.me, __w, __api);\n' +
      '  __outJson = JSON.stringify(__a === undefined ? null : __a);\n' +
      '})()',
      { filename: filename + '.tick' }
    );
    startScript = new vm.Script('(function(){ if (__lib && typeof __lib.onStart === "function") __lib.onStart(__api); })()', { filename: filename + '.start' });
    setMapScript = new vm.Script('__setMap(__mapJson)', { filename: filename + '.map' });
  } catch (e) {
    loadError = errMsg(e);
  }

  return {
    loaded: !loadError,
    loadError,
    think(view) {
      if (disposed || loadError || !view) return { action: null, error: null, timeout: false };
      let viewJson;
      try { viewJson = JSON.stringify(view); } catch (e) { return { action: null, error: '视图序列化失败: ' + errMsg(e), timeout: false }; }
      ctx.__viewJson = viewJson;
      try {
        tickScript.runInContext(ctx, { timeout });
      } catch (e) {
        const msg = errMsg(e);
        if (/timed out/i.test(msg)) return { action: null, error: null, timeout: true };
        return { action: null, error: msg, timeout: false };
      }
      const outJson = ctx.__outJson;
      if (typeof outJson !== 'string' || !outJson) return { action: null, error: null, timeout: false };
      if (outJson.length > MAX_ACTION_JSON) return { action: null, error: '动作数据过大', timeout: false };
      try { return { action: JSON.parse(outJson), error: null, timeout: false }; }
      catch (e) { return { action: null, error: '动作序列化失败: ' + errMsg(e), timeout: false }; }
    },
    onStart() {
      if (disposed || loadError) return { error: null };
      try {
        startScript.runInContext(ctx, { timeout: Math.max(timeout, 200) });
        return { error: null };
      } catch (e) {
        return { error: errMsg(e) };
      }
    },
    resetMap(newMap) {
      if (disposed || loadError || !newMap) return { error: null };
      try {
        ctx.__mapJson = mapToJSON(newMap);
        setMapScript.runInContext(ctx, { timeout: 1000 });
        return { error: null };
      } catch (e) {
        return { error: errMsg(e) };
      }
    },
    dispose() {
      disposed = true;
    },
  };
}

module.exports = { loadStrategyFile, createVmStrategy, mapToJSON };
