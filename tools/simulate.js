#!/usr/bin/env node
/**
 * simulate.js —— 无头对战模拟器（不需要浏览器，用来批量评测策略）
 *
 * 用法：
 *   node tools/simulate.js                               # strategies/ 目录下所有内置策略各 1 辆，打 3 局
 *   node tools/simulate.js strategies/hunter.js "strategies/rookie.js*3" --matches 10
 *   node tools/simulate.js my-strategy.js --time 120 --map large --seed 7
 *   node tools/simulate.js strategies/hunter.js --code "my code in a plain .js file"
 *
 * 选项：
 *   --matches N      局数（默认 3）
 *   --time 秒        限时混战时长（默认 180）
 *   --mode MODE      arena（限时混战：计时、阵亡后复活、得分 = 击杀 − 阵亡，默认）
 *                   | survival（淘汰赛：阵亡不复活、每击毁一辆 +1 分）
 *   --rounds N       淘汰赛回合数（默认 5）
 *   --round-time 秒  淘汰赛单回合时限（默认 60）
 *   --map SIZE       small | medium | large（默认 medium）
 *   --seed N         基础种子，第 k 局使用 seed+k-1（默认 1）
 *   --no-items       关闭道具
 *   --no-lava        关闭熔岩蔓延（默认开启，两种模式都可以用）
 *   --timeout 毫秒   单次 onTick 超时（默认 150，与游戏里一致），超时的那一 tick 视为无动作
 *   --fast           快速模式：不做 vm 隔离与超时保护（速度快数倍；策略若写死循环会卡住本工具）
 *   --debug          开启 api.debug（配合 --dump-debug 输出某辆坦克的调试绘图，一般用不到）
 *   --json           以 JSON 输出汇总结果
 *   --quiet          不输出每一局的明细
 *
 * 策略文件格式（两种都支持）：
 *   A. 纯代码文件：直接就是 onTick 的代码（文件名作为策略名，可用 // @name 名称 指定）
 *   B. TankArena.builtin({ name, author, desc }, function () { ...代码... })
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const createTankEngine = require(path.join(__dirname, '..', 'js', 'engine.js'));
const createTankRuntime = require(path.join(__dirname, '..', 'js', 'runtime.js'));
const E = createTankEngine();
const R = createTankRuntime();
R.useEngine(E);

// ------------------------------------------------------------------ 参数
function parseArgs(argv) {
  const opts = { entries: [], matches: 3, time: 180, mode: 'arena', rounds: 5, roundTime: 60, map: 'medium', seed: 1, items: true, lava: true, timeout: 150, json: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--matches') opts.matches = Math.max(1, parseInt(next(), 10) || 1);
    else if (a === '--time') opts.time = parseFloat(next()) || 180;
    else if (a === '--mode') opts.mode = next() === 'survival' ? 'survival' : 'arena';
    else if (a === '--rounds') opts.rounds = parseInt(next(), 10) || 5;
    else if (a === '--round-time') opts.roundTime = parseFloat(next()) || 60;
    else if (a === '--map') opts.map = next();
    else if (a === '--seed') opts.seed = parseInt(next(), 10) || 1;
    else if (a === '--no-items') opts.items = false;
    else if (a === '--no-lava') opts.lava = false;
    else if (a === '--timeout') opts.timeout = parseFloat(next()) || 150;
    else if (a === '--fast') opts.fast = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--all') addEntry(opts, path.join(__dirname, '..', 'strategies'), 1, true);
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else if (a.startsWith('--')) { console.error('未知选项: ' + a); process.exit(2); }
    else {
      const m = a.match(/^(.*)\*(\d+)$/);
      if (m) addEntry(opts, m[1], parseInt(m[2], 10), false);
      else addEntry(opts, a, 1, false);
    }
  }
  if (!opts.entries.length) addEntry(opts, path.join(__dirname, '..', 'strategies'), 1, true);
  return opts;
}

function printHelp() {
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
}

// 把文件或目录展开成参赛名单（每项一辆坦克）
function addEntry(opts, target, count, isDir) {
  let stat;
  try { stat = fs.statSync(target); } catch (e) { console.error('找不到文件: ' + target); process.exit(2); }
  if (stat.isDirectory()) {
    const files = fs.readdirSync(target).filter((f) => f.endsWith('.js')).sort();
    for (const f of files) addEntry(opts, path.join(target, f), count, false);
    return;
  }
  const entry = loadStrategyFile(target);
  for (let i = 0; i < count; i++) opts.entries.push(entry);
}

function loadStrategyFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const base = path.basename(file, '.js');
  if (/TankArena\s*\.\s*(builtin|register)\s*\(/.test(source)) {
    let captured = null;
    const sandbox = {
      TankArena: {
        builtin(meta, fn) { captured = { meta: meta || {}, code: R.fnBody(fn) }; },
        register(meta, fn) { captured = { meta: meta || {}, code: R.fnBody(fn) }; },
      },
    };
    try {
      vm.runInNewContext(source, sandbox, { filename: file, timeout: 2000 });
    } catch (e) {
      console.error(`加载 ${file} 失败: ${e.message}`);
      process.exit(2);
    }
    if (!captured) { console.error(`${file} 中没有找到 TankArena.builtin(...)`); process.exit(2); }
    const m = captured.meta;
    return { name: m.name || base, author: m.author || '', desc: m.desc || '', code: captured.code, file };
  }
  const nameMatch = source.match(/\/\/\s*@name\s*:?\s*(.+)/);
  const authorMatch = source.match(/\/\/\s*@author\s*:?\s*(.+)/);
  return { name: nameMatch ? nameMatch[1].trim() : base, author: authorMatch ? authorMatch[1].trim() : '', desc: '', code: source, file };
}

// ------------------------------------------------------------------ 策略大脑（vm 隔离 + 超时）
function makeBrain(entry, map, seed, opts) {
  const ctx = R.createContext({ map, physics: E.PHYS, helpers: E.helpers, seed, dt: E.DT, debug: !!opts.debug });
  const api = R.createApi(ctx);
  const logs = [];
  const stub = R.makeConsoleStub(ctx);
  const stats = { errors: 0, timeouts: 0, calls: 0, totalMs: 0, maxMs: 0, firstErrors: [] };
  const context = vm.createContext({ __console: stub, __lib: null, __me: null, __world: null, __api: api, __out: null });
  let lib = null, callScript = null;
  if (opts.fast) {
    // 快速模式：直接 new Function，无超时保护
    try {
      lib = new Function('console', R.wrapSource(entry.code))(stub);
      if (!lib || typeof lib.onTick !== 'function') { stats.errors++; stats.firstErrors.push('没有找到 onTick 函数'); lib = null; }
    } catch (e) {
      stats.errors++; stats.firstErrors.push('语法/加载错误: ' + e.message);
    }
  } else {
    try {
      const loader = new vm.Script('(function(console){' + R.wrapSource(entry.code) + '\n})', { filename: entry.name + '.js' });
      lib = loader.runInContext(context, { timeout: 1000 })(stub);
      if (!lib || typeof lib.onTick !== 'function') { stats.errors++; stats.firstErrors.push('没有找到 onTick 函数'); lib = null; }
      else {
        context.__lib = { onTick: lib.onTick, onStart: lib.onStart };
        callScript = new vm.Script('__out = __lib.onTick(__me, __world, __api)', { filename: entry.name + '.tick.js' });
      }
    } catch (e) {
      stats.errors++;
      stats.firstErrors.push('语法/加载错误: ' + e.message);
    }
  }
  return {
    stats,
    logs,
    entry,
    onStart() {
      if (!lib || !lib.onStart) return;
      try {
        if (opts.fast) lib.onStart(api);
        else { context.__me = null; context.__world = null; new vm.Script('__lib.onStart && __lib.onStart(__api)').runInContext(context, { timeout: Math.max(opts.timeout, 200) }); }
      } catch (e) { stats.errors++; if (stats.firstErrors.length < 3) stats.firstErrors.push('onStart: ' + e.message); }
    },
    resetMap(newMap) { R.setMap(ctx, newMap); },
    think(view) {
      if (!lib) return null;
      R.prepareTick(ctx, view.me, view.world);
      const world = R.buildWorld(ctx, view);
      if (opts.fast) {
        const t0 = performance.now();
        try { return lib.onTick(view.me, world, api); }
        catch (e) { stats.errors++; if (stats.firstErrors.length < 3) stats.firstErrors.push(e.message); return null; }
        finally { const ms = performance.now() - t0; stats.calls++; stats.totalMs += ms; if (ms > stats.maxMs) stats.maxMs = ms; }
      }
      context.__me = view.me; context.__world = world;
      const t0 = performance.now();
      try {
        callScript.runInContext(context, { timeout: opts.timeout });
      } catch (e) {
        if (/timed out/i.test(String(e && e.message))) stats.timeouts++; else { stats.errors++; if (stats.firstErrors.length < 3) stats.firstErrors.push(e.message); }
        return null;
      } finally {
        const ms = performance.now() - t0;
        stats.calls++; stats.totalMs += ms; if (ms > stats.maxMs) stats.maxMs = ms;
      }
      return context.__out;
    },
  };
}

// ------------------------------------------------------------------ 对局
function runMatch(entries, opts, seed) {
  const state = E.createMatch({
    seed, mapSize: opts.map, mode: opts.mode, duration: opts.time, rounds: opts.rounds, roundTime: opts.roundTime, items: opts.items, lava: opts.lava,
    tanks: entries.map((e, i) => ({ name: e.name, author: e.author })),
  });
  const brains = entries.map((e, i) => makeBrain(e, state.map, (E.hashSeed('brain') ^ seed ^ ((i + 1) * 0x9e3779b9)) >>> 0, opts));
  for (const b of brains) b.onStart();
  const env = state.tanks.map(() => ({ lava: 0, idle: 0, sudden: 0 }));
  while (!state.over) {
    const actions = new Array(state.tanks.length);
    for (let i = 0; i < state.tanks.length; i++) {
      const t = state.tanks[i];
      actions[i] = brains[i].think(E.getView(state, t.id));
    }
    E.step(state, actions);
    for (const ev of state.events) {
      if (ev.type === 'kill' && (ev.kind === 'zone' || ev.kind === 'idle' || ev.kind === 'sudden')) { const slot = env[state.tanks.findIndex((t) => t.id === ev.victimId)]; slot[ev.kind === 'zone' ? 'lava' : ev.kind === 'idle' ? 'idle' : 'sudden']++; }
      if (ev.type === 'roundStart') { for (const b of brains) { b.resetMap(state.map); b.onStart(); } }
    }
  }
  return { state, standings: state.result.standings, brains, env };
}

// ------------------------------------------------------------------ 汇总输出
function pad(str, width, right) {
  str = String(str);
  // 中文按 2 个字符宽度计算
  let w = 0;
  for (const ch of str) w += ch.charCodeAt(0) > 255 ? 2 : 1;
  if (w >= width) return str;
  const sp = ' '.repeat(width - w);
  return right ? sp + str : str + sp;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const entries = opts.entries.slice(0, E.MAX_TANKS);
  if (entries.length < 2) { console.error('至少需要 2 辆坦克'); process.exit(2); }
  const agg = new Map(); // name -> stats
  const matchResults = [];
  const t0 = performance.now();
  for (let m = 0; m < opts.matches; m++) {
    const seed = opts.seed + m;
    const { standings, brains, state, env } = runMatch(entries, opts, seed);
    matchResults.push({ seed, standings });
    standings.forEach((s) => {
      const key = s.name;
      if (!agg.has(key)) agg.set(key, { name: key, author: s.author, tanks: 0, score: 0, kills: 0, deaths: 0, selfKills: 0, first: 0, damage: 0, shots: 0, hits: 0, items: 0, wins: 0, lava: 0, idle: 0, sudden: 0, errors: 0, timeouts: 0, totalMs: 0, calls: 0, maxMs: 0, firstErrors: [] });
      const a = agg.get(key);
      a.tanks++;
      a.score += s.score; a.kills += s.kills; a.deaths += s.deaths; a.selfKills += s.selfKills; a.damage += s.damageDealt; a.shots += s.shots; a.hits += s.hits; a.items += s.items; a.wins += s.wins; a.lava += env[s.id - 1].lava; a.idle += env[s.id - 1].idle; a.sudden += env[s.id - 1].sudden;
      if (s.rank === 1 && (standings.length < 2 || standings[0].score !== standings[1].score)) a.first++;
    });
    // 统计按策略去重（同一文件多辆时只算一次）
    const seen = new Set();
    brains.forEach((b, i) => {
      const key = entries[i].name;
      const a = agg.get(key);
      if (seen.has(key)) return;
      seen.add(key);
      a.errors += b.stats.errors; a.timeouts += b.stats.timeouts; a.totalMs += b.stats.totalMs; a.calls += b.stats.calls; a.maxMs = Math.max(a.maxMs, b.stats.maxMs);
      for (const e of b.stats.firstErrors) if (a.firstErrors.length < 3 && a.firstErrors.indexOf(e) < 0) a.firstErrors.push(e);
    });
    if (!opts.quiet && !opts.json) {
      console.log(`第 ${m + 1} 局（种子 ${seed}，${state.tick} ticks，${state.time.toFixed(1)}s）：` + standings.slice(0, 5).map((s) => `${s.rank}.${s.name} ${s.score >= 0 ? '+' : ''}${s.score}(${s.kills}杀/${s.deaths}亡)`).join('  ') + (standings.length > 5 ? '  …' : ''));
    }
  }
  const rows = [...agg.values()].map((a) => ({
    name: a.name, author: a.author, tanks: a.tanks / opts.matches,
    avgScore: a.score / a.tanks, avgKills: a.kills / a.tanks, avgDeaths: a.deaths / a.tanks, firstRate: a.first / a.tanks,
    accuracy: a.shots ? a.hits / a.shots : 0, avgItems: a.items / a.tanks, avgLava: a.lava / a.tanks, avgIdle: a.idle / a.tanks, avgSudden: a.sudden / a.tanks, avgWins: a.wins / a.tanks,
    errors: a.errors, timeouts: a.timeouts, avgMs: a.calls ? a.totalMs / a.calls : 0, maxMs: a.maxMs, firstErrors: a.firstErrors,
  }));
  rows.sort((x, y) => y.avgScore - x.avgScore || y.avgKills - x.avgKills);

  if (opts.json) { console.log(JSON.stringify({ options: { ...opts, entries: undefined }, matches: matchResults, summary: rows }, null, 2)); return; }

  console.log(`\n地图 ${opts.map} · ${opts.mode === 'arena' ? `限时混战 ${opts.time}s` : `淘汰赛 ${opts.rounds} 回合 × ${opts.roundTime}s`} · ${entries.length} 辆坦克 · ${opts.matches} 局 · 道具${opts.items ? '开' : '关'} · 熔岩${opts.lava ? '开' : '关'} · 耗时 ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  console.log(pad('名次', 5) + pad('策略', 22) + pad('场均得分', 10, true) + pad('击杀/局', 9, true) + pad('阵亡/局', 9, true) + pad('熔岩/罚站/决胜', 15, true) + pad('回合胜', 8, true) + pad('第1名', 8, true) + pad('命中率', 8, true) + pad('道具/局', 9, true) + pad('错误', 6, true) + pad('超时', 6, true) + pad('思考ms', 9, true));
  rows.forEach((r, i) => {
    console.log(pad(i + 1, 5) + pad(r.name + (r.author ? ` (${r.author})` : ''), 22) + pad(r.avgScore.toFixed(2), 10, true) + pad(r.avgKills.toFixed(2), 9, true) + pad(r.avgDeaths.toFixed(2), 9, true) + pad(r.avgLava.toFixed(1) + '/' + r.avgIdle.toFixed(1) + '/' + r.avgSudden.toFixed(1), 15, true) + pad(r.avgWins.toFixed(1), 8, true) + pad((r.firstRate * 100).toFixed(0) + '%', 8, true) + pad((r.accuracy * 100).toFixed(0) + '%', 8, true) + pad(r.avgItems.toFixed(1), 9, true) + pad(r.errors, 6, true) + pad(r.timeouts, 6, true) + pad(r.avgMs.toFixed(2), 9, true));
    if (r.firstErrors.length) console.log('      ⚠ ' + r.firstErrors.join(' | '));
  });
}

main();
