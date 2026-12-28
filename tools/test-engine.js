/**
 * test-engine.js —— 引擎自检：迷宫连通性、碰撞不变量、事件一致性、确定性、性能
 * 用法：node tools/test-engine.js
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const createTankEngine = require(path.join(__dirname, '..', 'js', 'engine.js'));
const E = createTankEngine();

let failures = 0;
function check(cond, msg) {
  if (!cond) { failures++; console.log('  ✗ ' + msg); }
}

// 1) 迷宫连通性 + 墙体数量统计
console.log('[1] 迷宫连通性（每种尺寸 300 张随机地图）');
for (const key of Object.keys(E.MAP_SIZES)) {
  const { cols, rows } = E.MAP_SIZES[key];
  let wallSum = 0, minWalls = Infinity, maxWalls = 0;
  for (let s = 0; s < 300; s++) {
    const map = E.buildMap(cols, rows, E.hashSeed('conn-' + key + '-' + s));
    const d = E.helpers.bfsDistances(map, 0, 0);
    let unreachable = 0;
    for (let i = 0; i < d.length; i++) if (d[i] === Infinity) unreachable++;
    check(unreachable === 0, `${key} seed ${s}: ${unreachable} 个格子不可达`);
    const internal = map.walls.length - 4;
    wallSum += internal; minWalls = Math.min(minWalls, internal); maxWalls = Math.max(maxWalls, internal);
    // 每个格子的墙必须都能在 buckets 中找到
    for (const w of map.walls) {
      const bx = Math.floor((w.x + w.w / 2) / map.cellSize) + 1, by = Math.floor((w.y + w.h / 2) / map.cellSize) + 1;
      check(map.buckets[by * map.gw + bx].indexOf(w) >= 0, '墙体未登记到空间索引');
    }
  }
  const possible = (cols - 1) * rows + cols * (rows - 1);
  console.log(`  ${key} (${cols}x${rows}) 内墙数量 平均 ${(wallSum / 300).toFixed(0)} / 最多 ${possible}，范围 ${minWalls}~${maxWalls}`);
}

// 2) 随机机器人对战：不变量检查
console.log('[2] 随机策略对战不变量（限时混战 20 辆 + 淘汰赛 8 辆 + 关闭熔岩的限时混战）');
function runRandomMatch(mode, n, seed, ticks, opts) {
  const tanks = [];
  for (let i = 0; i < n; i++) tanks.push({ name: 'R' + (i + 1) });
  const state = E.createMatch({ seed, mapSize: n > 10 ? 'large' : 'medium', mode, duration: ticks / 30, rounds: 3, roundTime: 20, lava: !opts || opts.lava !== false, tanks });
  const rng = E.makeRng(seed ^ 0xabcdef);
  let killEvents = 0, lavaDeaths = 0, idleDeaths = 0, suddenDeaths = 0, shotEvents = 0, pickupEvents = 0, maxBullets = 0, wallViolations = 0, nanCount = 0;
  for (let k = 0; k < ticks && !state.over; k++) {
    const actions = state.tanks.map(() => ({ move: rng() < 0.85 ? 1 : -1, turn: (rng() - 0.5) * 2, fire: rng() < 0.3 }));
    E.step(state, actions);
    for (const ev of state.events) {
      if (ev.type === 'kill') { killEvents++; if (ev.kind === 'zone') lavaDeaths++; if (ev.kind === 'idle') idleDeaths++; if (ev.kind === 'sudden') suddenDeaths++; }
      if (ev.type === 'shot') shotEvents++;
      if (ev.type === 'pickup') pickupEvents++;
    }
    maxBullets = Math.max(maxBullets, state.bullets.length);
    for (const t of state.tanks) {
      if (!isFinite(t.x) || !isFinite(t.y) || !isFinite(t.angle)) nanCount++;
      if (t.alive && E.helpers.circleHitsWall(state.map, t.x, t.y, E.PHYS.tankRadius - 0.05)) wallViolations++;
    }
    for (const b of state.bullets) {
      if (!b.ghost && (b.x < -6 || b.y < -6 || b.x > state.map.width + 6 || b.y > state.map.height + 6)) wallViolations++;
      check(b.bounces <= b.maxBounces, '子弹反弹次数超过上限');
    }
  }
  const deaths = state.tanks.reduce((s, t) => s + t.deaths, 0);
  const kills = state.tanks.reduce((s, t) => s + t.kills + t.selfKills, 0);
  check(deaths === kills + lavaDeaths + idleDeaths + suddenDeaths, `击杀数 ${kills} + 熔岩死亡 ${lavaDeaths} + 罚站死亡 ${idleDeaths} + 决胜掉血死亡 ${suddenDeaths} ≠ 阵亡数 ${deaths}`);
  check(deaths === killEvents, `阵亡数 ${deaths} ≠ kill 事件数 ${killEvents}`);
  check(nanCount === 0, `出现 NaN/Infinity 坐标 ${nanCount} 次`);
  check(wallViolations === 0, `穿墙 ${wallViolations} 次`);
  if (mode === 'survival') check(state.over, '淘汰赛应在回合数用完后结束');
  if (opts && opts.lava === false) check(lavaDeaths === 0 && state.zone === null, '关闭熔岩蔓延后不应出现熔岩');
  return { state, killEvents, lavaDeaths, idleDeaths, suddenDeaths, shotEvents, pickupEvents, maxBullets };
}
for (const [mode, n, ticks, opts] of [['arena', 20, 30 * 120, {}], ['survival', 8, 30 * 400, {}], ['arena', 2, 30 * 180, { lava: false }]]) {
  const t0 = performance.now();
  let totalKills = 0, totalShots = 0, totalLava = 0, totalIdle = 0;
  const RUNS = 5;
  for (let r = 0; r < RUNS; r++) {
    const res = runRandomMatch(mode, n, 1000 + r, ticks, opts);
    totalKills += res.killEvents; totalShots += res.shotEvents; totalLava += res.lavaDeaths; totalIdle += res.idleDeaths;
    if (r === 0) console.log(`  ${mode} ${n} 辆${opts.lava === false ? '（无熔岩）' : ''}：${res.state.tick} ticks，阵亡 ${res.killEvents}（其中熔岩烧死 ${res.lavaDeaths}、罚站烧死 ${res.idleDeaths}、决胜掉血 ${res.suddenDeaths}），射击 ${res.shotEvents}，拾取 ${res.pickupEvents}，子弹峰值 ${res.maxBullets}` + (res.state.over ? `，结束原因 ${res.state.endReason}` : ''));
  }
  console.log(`  → ${RUNS} 局平均阵亡 ${(totalKills / RUNS).toFixed(1)}（熔岩 ${(totalLava / RUNS).toFixed(1)}、罚站 ${(totalIdle / RUNS).toFixed(1)}），耗时 ${(performance.now() - t0).toFixed(0)} ms`);
}

// 3) 确定性
console.log('[3] 确定性（相同种子 + 相同动作 → 完全相同的结果）');
function fingerprint(state) {
  let h = 2166136261;
  const mix = (v) => { h ^= Math.round(v * 1000) & 0xffffffff; h = Math.imul(h, 16777619); };
  for (const t of state.tanks) { mix(t.x); mix(t.y); mix(t.angle); mix(t.kills); mix(t.deaths); mix(t.hp); }
  mix(state.bullets.length); mix(state.items.length);
  return (h >>> 0).toString(16);
}
const fps = [];
for (let run = 0; run < 2; run++) {
  const rng = E.makeRng(7);
  const state = E.createMatch({ seed: 'demo-seed', mapSize: 'medium', duration: 60, tanks: Array.from({ length: 12 }, (_, i) => ({ name: 'T' + i })) });
  for (let k = 0; k < 1800; k++) {
    E.step(state, state.tanks.map(() => ({ move: 1, turn: rng() - 0.5, fire: rng() < 0.2 })));
  }
  fps.push(fingerprint(state));
}
check(fps[0] === fps[1], `两次运行结果不一致: ${fps[0]} vs ${fps[1]}`);
console.log('  指纹 ' + fps.join(' / '));

// 4) 视图数据完整性
console.log('[4] getView 视图字段');
{
  const state = E.createMatch({ seed: 5, tanks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
  const view = E.getView(state, 1);
  check(view.me.id === 1 && view.enemies.length === 2 && view.world.cols === 25, '视图基础字段错误');
  check(view.enemies.every(e => typeof e.x === 'number' && typeof e.angle === 'number'), '敌人字段缺失');
  E.step(state, [{ move: 1, turn: 1, fire: true }, null, null]);
  const v2 = E.getView(state, 1);
  check(v2.bullets.length === 1 && v2.bullets[0].owner === 1 && v2.bullets[0].bounces === E.PHYS.bulletBounces, '开火后视图应包含 1 发自己的子弹');
}

// 5) 纯引擎性能
console.log('[5] 性能（无策略开销）');
{
  const state = E.createMatch({ seed: 3, mapSize: 'large', duration: 100000, tanks: Array.from({ length: 20 }, (_, i) => ({ name: 'T' + i })) });
  const rng = E.makeRng(1);
  const t0 = performance.now();
  const N = 3000;
  for (let k = 0; k < N; k++) E.step(state, state.tanks.map(() => ({ move: 1, turn: rng() - 0.5, fire: rng() < 0.5 })));
  const ms = performance.now() - t0;
  console.log(`  ${N} ticks / ${ms.toFixed(0)} ms → ${(ms / N).toFixed(3)} ms/tick（${(N / ms * 1000 / 30).toFixed(0)} 倍实时）`);
}

// 6) 策略沙箱拿到的地图必须与对局地图完全一致（每一回合）
console.log('[6] 沙箱地图一致性（buildRoundMap 与对局地图逐回合比对）');
{
  const wallsOf = (map) => JSON.stringify(map.walls) + '|' + JSON.stringify(map.v) + '|' + JSON.stringify(map.h);
  let compared = 0;
  const verify = (state, label) => {
    const cfg = state.config;
    const sandboxMap = E.buildRoundMap(cfg.seed, cfg.cols, cfg.rows, state.round, cfg.maze);
    compared++;
    check(wallsOf(sandboxMap) === wallsOf(state.map), `${label} 第 ${state.round} 回合：沙箱地图与对局地图不一致`);
  };
  for (const mapSize of Object.keys(E.MAP_SIZES)) {
    const state = E.createMatch({ seed: 'sandbox-' + mapSize, mapSize, mode: 'arena', duration: 60, tanks: [{ name: 'A' }, { name: 'B' }] });
    verify(state, mapSize);
  }
  const state = E.createMatch({ seed: 77, mapSize: 'medium', mode: 'survival', rounds: 4, roundTime: 10, tanks: Array.from({ length: 8 }, (_, i) => ({ name: 'S' + i })) });
  const rng = E.makeRng(9);
  for (let k = 0; k < 30 * 60 && !state.over; k++) {
    E.step(state, state.tanks.map(() => ({ move: 1, turn: rng() - 0.5, fire: rng() < 0.3 })));
    if (state.events.some(ev => ev.type === 'roundStart')) verify(state, 'survival');
  }
  check(state.round === 4, `生存赛应进行到第 4 回合，实际 ${state.round}`);
  console.log(`  共比对 ${compared} 张地图`);
}

// 7) 熔岩圈：可在设置里开关（两种模式都有），按时间逐圈收缩，烧死人不记击杀
console.log('[7] 熔岩圈（独立开关，两种模式通用）');
{
  const off = E.createMatch({ seed: 11, lava: false, tanks: [{ name: 'A' }] });
  check(off.zone === null && E.getView(off, 1).world.zone === null, '关闭熔岩蔓延后不应有熔岩圈');
  const offS = E.createMatch({ seed: 11, mode: 'survival', lava: false, tanks: [{ name: 'A' }] });
  check(offS.zone === null, '淘汰赛关闭熔岩蔓延后不应有熔岩圈');
  // 限时混战按整局时长排熔岩：120 秒的对局，第 1 圈在 36 秒；
  // 但只收到剩余面积不小于地图 42% 为止（中图 3 圈 → 19×9），因为坦克会复活，不必挤到最后
  const arena = E.createMatch({ seed: 11, duration: 120, tanks: [{ name: 'A' }, { name: 'B' }] });
  const left = (arena.map.cols - 2 * arena.zone.maxLevel) * (arena.map.rows - 2 * arena.zone.maxLevel);
  check(arena.zone && arena.zone.maxLevel === 3 && Math.abs(arena.zone.startAt - 36) < 1e-6 && left >= 0.42 * arena.map.cols * arena.map.rows,
    `120 秒限时混战应有 3 圈熔岩（剩余面积 ${left}）且第 1 圈在 36 秒，实际 ${arena.zone && arena.zone.maxLevel} 圈 / ${arena.zone && arena.zone.startAt}`);
  let arenaRing = 0;
  // 测试里被钉住不动的坦克清掉罚站计时，免得先被罚站规则淘汰
  const noIdle = st => { for (const t of st.tanks) t.idle = 0; };
  for (let k = 0; k < 30 * 36 - 1; k++) { noIdle(arena); E.step(arena, null); }
  check(arena.zone.level === 0, `35.97 秒时熔岩还不该涌入，实际已收 ${arena.zone.level} 圈`);
  for (let k = 0; k < 2; k++) { noIdle(arena); E.step(arena, null); arenaRing = arena.zone.level; }
  check(arenaRing === 1 && Math.abs(arena.time - 36) < 0.04, `36 秒时应涌入第 1 圈，实际 ${arenaRing} 圈 @ ${arena.time.toFixed(2)}s`);
  // 35 秒回合：30% 时刻涌入第 1 圈，之后每圈至少 3.5 秒；20 秒的短回合则少收几圈（保证每圈至少 3.5 秒）
  const short = E.createMatch({ seed: 21, mode: 'survival', rounds: 1, roundTime: 20, tanks: [{ name: 'A' }] });
  check(short.zone.maxLevel === 3 && short.zone.interval >= 3.5, `20 秒短回合应只收 3 圈，实际 ${short.zone.maxLevel} 圈、间隔 ${short.zone.interval.toFixed(2)}s`);
  const state = E.createMatch({ seed: 21, mode: 'survival', rounds: 1, roundTime: 35, tanks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] });
  const z = state.zone;
  check(z.maxLevel === 6, `中图 25×15 应有 6 圈熔岩，实际 ${z.maxLevel}`);
  // 把 A 钉死在左上角格子 (0,0)：第一圈涌入后应被烧毁，且没有人拿到击杀；其余坦克钉在中心安全区
  const a = state.tanks[0];
  a.x = E.CELL / 2; a.y = E.CELL / 2;
  const pin = [[11, 7], [9, 7], [13, 7]];
  for (let i = 1; i < state.tanks.length; i++) { state.tanks[i].x = (pin[i - 1][0] + 0.5) * E.CELL; state.tanks[i].y = (pin[i - 1][1] + 0.5) * E.CELL; }
  let level = 0, zoneEvents = 0, badOrder = 0, itemsInLava = 0, viewMismatch = 0, aDeathKind = '', crampedIdle = 0;
  const levelAt = {};
  for (let k = 0; k < 30 * 40 && !state.over; k++) {
    // 钉在安全区的坦克：熔岩圈还没压到地图 40% 以前不参与罚站规则；第 4 圈起安全区不足 40%，罚站规则应自动暂停
    if (state.zone.level < 4) for (let i = 1; i < state.tanks.length; i++) state.tanks[i].idle = 0;
    E.step(state, [{ move: 0, turn: 0, fire: false }, null, null, null]);
    if (state.zone.level >= 4) for (let i = 1; i < state.tanks.length; i++) crampedIdle = Math.max(crampedIdle, state.tanks[i].idle);
    // 第 6 圈熔岩收完后进入决胜时刻，全场会掉血（见 [12]）：这里只考察熔岩圈本身，把生命补满
    for (let i = 1; i < state.tanks.length; i++) state.tanks[i].hp = 3;
    for (const ev of state.events) if (ev.type === 'kill' && ev.victimId === a.id) aDeathKind = ev.kind;
    if (state.zone.level !== level) {
      if (state.zone.level !== level + 1) badOrder++;
      level = state.zone.level; levelAt[level] = state.roundTime;
      zoneEvents += state.events.filter(ev => ev.type === 'zone').length;
    }
    const vz = E.getView(state, 1).world.zone;
    for (const it of state.items) if (it.cx < vz.x0 || it.cx > vz.x1 || it.cy < vz.y0 || it.cy > vz.y1) itemsInLava++;
    // 视图里的安全区矩形必须与引擎判定一致
    for (let i = 0; i < 20; i++) {
      const x = Math.random() * state.map.width, y = Math.random() * state.map.height;
      const cx = Math.floor(x / E.CELL), cy = Math.floor(y / E.CELL);
      const expect = level > 0 && (cx < vz.x0 || cx > vz.x1 || cy < vz.y0 || cy > vz.y1);
      a.x = x; a.y = y;
      if (E.getView(state, 1).me.inLava !== expect) viewMismatch++;
    }
    a.x = E.CELL / 2; a.y = E.CELL / 2;
  }
  check(badOrder === 0, `熔岩圈应一圈一圈向里推进，异常 ${badOrder} 次`);
  check(state.zone.level === 6 && crampedIdle < 0.1 && state.tanks.slice(1).every(t => t.hp === 3), `安全区不足地图 40% 时罚站规则应暂停，实际最长罚站计时 ${crampedIdle.toFixed(2)}s`);
  check(zoneEvents === 6, `应推送 6 次 zone 事件，实际 ${zoneEvents}`);
  check(levelAt[1] >= 10.5 && levelAt[1] < 10.6 && levelAt[6] >= 27.99 && levelAt[6] < 28.1, `收缩时间点不对：第 1 圈 ${levelAt[1] && levelAt[1].toFixed(2)}s，第 6 圈 ${levelAt[6] && levelAt[6].toFixed(2)}s（应为 10.5s / 28s）`);
  check(a.deaths === 1 && a.selfKills === 0 && aDeathKind === 'zone', `A 应被熔岩烧死且不算自灭：阵亡 ${a.deaths}，自灭 ${a.selfKills}，死因 ${aDeathKind}`);
  check(state.tanks.every(t => t.kills === 0), '被熔岩烧死不应给任何人记击杀');
  check(itemsInLava === 0, `熔岩里刷出了道具 ${itemsInLava} 次`);
  check(viewMismatch === 0, `me.inLava 与安全区矩形不一致 ${viewMismatch} 次`);
  console.log(`  第 1 圈 ${levelAt[1].toFixed(2)}s，第 6 圈 ${levelAt[6].toFixed(2)}s 收完，A 于 ${aDeathKind === 'zone' ? '圈内' : '圈外'}阵亡，最终 ${level} 圈；限时混战 36s 涌入第 1 圈`);
}

// 8) 罚站规则：原地不动（含原地抖动）满 8 秒开始掉血；走动不受影响；烧毁不算自灭
console.log('[8] 罚站规则');
{
  const state = E.createMatch({ seed: 31, lava: false, duration: 30, tanks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
  const [a, b, c] = state.tanks;
  a.x = 5.5 * E.CELL; a.y = 7.5 * E.CELL;       // A 原地打转
  b.x = 20.5 * E.CELL; b.y = 7.5 * E.CELL;      // B 原地来回抖动（前进 3 tick、倒车 5 tick，净位移为 0）
  a.angle = 0; b.angle = 0;
  let prevA = a.hp, prevB = b.hp, prevC = c.hp;
  const hitTimes = { a: [], b: [] }, idleLefts = {};
  let warnA = 0, warnB = 0, cHits = 0, aRespawn = 0, aDeath = null, bDeath = null;
  for (let k = 0; k < 30 * 30 && !state.over; k++) {
    const phase = k % 8;
    E.step(state, [{ move: 0, turn: 0.5, fire: false }, { move: phase < 3 ? 1 : -1, turn: 0, fire: false }, { move: 1, turn: c.blocked ? 1 : 0.12, fire: false }]);
    if (a.alive && a.deaths === 0 && a.hp < prevA) hitTimes.a.push(state.time);
    if (b.alive && b.deaths === 0 && b.hp < prevB) hitTimes.b.push(state.time);
    prevA = a.hp; prevB = b.hp;
    for (const ev of state.events) {
      if (ev.type === 'idleWarn') { if (ev.tankId === a.id) warnA++; if (ev.tankId === b.id) warnB++; }
      if (ev.type === 'hit' && ev.kind === 'idle' && ev.tankId === c.id) cHits++;
      if (ev.type === 'kill' && ev.kind === 'idle') { if (ev.victimId === a.id) aDeath = state.time; if (ev.victimId === b.id) bDeath = state.time; }
      if (ev.type === 'spawn' && ev.tankId === a.id) { aRespawn++; check(a.idle === 0 && a.hp === 3, '复活后罚站计时应清零'); }
    }
    if ([0, 150, 240].indexOf(k) >= 0) idleLefts[k] = E.getView(state, a.id).me.idleLeft;
  }
  const near = (arr, want) => arr.length === want.length && arr.every((v, i) => Math.abs(v - want[i]) < 0.04);
  check(near(hitTimes.a, [10, 12]), `A 应从 10 秒起每 2 秒掉 1 点血（第 3 次即阵亡），实际 ${hitTimes.a.map(v => v.toFixed(2)).join('/')}`);
  check(near(hitTimes.b, [10, 12]), `原地抖动的 B 同样应在 10/12 秒掉血，实际 ${hitTimes.b.map(v => v.toFixed(2)).join('/')}`);
  check(warnA === 2 && warnB === 2, `A/B 每条命应各收到 1 次罚站警告（共 2 条命），实际 ${warnA}/${warnB}`);
  check(aDeath !== null && Math.abs(aDeath - 14) < 0.04 && bDeath !== null, `A 应在 14 秒被罚站烧毁，实际 ${aDeath}`);
  check(a.selfKills === 0 && state.tanks.every(t => t.kills === 0), '罚站烧毁不算自灭，也不给任何人记击杀');
  check(cHits === 0 && c.deaths === 0, `一直在走的 C 不应被罚站规则伤害，受击 ${cHits} 次`);
  check(aRespawn === 1 && a.alive, `限时混战中 A 被烧毁后应复活，复活 ${aRespawn} 次`);
  check(Math.abs(idleLefts[0] - 10) < 0.04 && Math.abs(idleLefts[150] - 5) < 0.04 && Math.abs(idleLefts[240] - 2) < 0.04, `me.idleLeft 应为 10 → 5 → 2（距第一次掉血），实际 ${JSON.stringify(idleLefts)}`);
  check(c.idle < 3, `走动的坦克 idle 应很短，实际 ${c.idle.toFixed(2)}s`);
  console.log(`  A/B 在 ${hitTimes.a.map(v => v.toFixed(0)).join('/')} 秒掉血并于 ${aDeath && aDeath.toFixed(0)} 秒烧毁；C 全程移动，受罚 0 次，最长静止 ${c.idle.toFixed(2)}s`);
}

// 9) 淘汰赛计分：阵亡不复活，每击毁一辆 +1 分（跨回合累计）
console.log('[9] 淘汰赛计分');
{
  const state = E.createMatch({ seed: 41, mode: 'survival', rounds: 2, roundTime: 20, lava: false, tanks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
  const [a, b, c] = state.tanks;
  let spawnEvents = 0, killsByA = 0, idleDeaths = 0;
  for (let k = 0; k < 30 * 90 && !state.over; k++) {
    // 把 A 挪到 B 身边（同一格内，不会有墙挡着）贴脸开火；B、C 原地不动
    const hunting = state.phase === 'playing' && b.alive && !E.getView(state, b.id).me.protected;
    if (hunting) {
      // 把 B 挪到所在格子的一侧，A 贴在另一侧朝 B 开火（同一格内，中间不会有墙）
      const cx = Math.floor(b.x / E.CELL), cy = Math.floor(b.y / E.CELL);
      b.x = cx * E.CELL + 23; b.y = cy * E.CELL + 16;
      a.x = cx * E.CELL + 9; a.y = b.y; a.angle = 0; a.hasAnchor = true; a.ax = a.x; a.ay = a.y;
    }
    E.step(state, [{ move: 0, turn: 0, fire: hunting }, { move: 0, turn: 0, fire: false }, { move: 0, turn: 0, fire: false }]);
    a.idle = 0;                     // A 是测试里被“摆拍”的坦克：不参与罚站规则，否则它自己也会被烧死
    for (const ev of state.events) {
      if (ev.type === 'spawn') spawnEvents++;
      if (ev.type === 'kill') { if (ev.killerId === a.id) killsByA++; if (ev.kind === 'idle') idleDeaths++; }
    }
  }
  const st = E.getStandings(state);
  check(state.over, '淘汰赛应在回合打完后结束');
  check(spawnEvents === 0, `淘汰赛中阵亡的坦克不应复活，出现 ${spawnEvents} 次复活`);
  check(st.every(s => s.score === s.kills + 1 * s.wins), '淘汰赛得分应等于击杀数 + 1 × 活到最后的回合数');
  const scoreA = st.find(x => x.id === a.id).score;
  check(killsByA === 2 && a.wins === 2 && scoreA === 4, `A 两个回合各击毁 B 一次并活到最后应得 2 + 1×2 = 4 分，实际击毁 ${killsByA} 次、获胜 ${a.wins} 回合、得分 ${scoreA}`);
  check(b.deaths === 2 && c.kills === 0, `B 应两次被 A 击毁，C 一辆都没击毁，实际 B 阵亡 ${b.deaths}、C 击杀 ${c.kills}`);
  check(st[0].id === a.id && st[0].rank === 1, '击毁数最多的 A 应排第一');
  console.log(`  得分 ${st.map(s => s.name + ':' + s.score).join(' ')}（A 击毁 ${killsByA} 次、获胜 ${a.wins} 回合，C 被罚站淘汰 ${idleDeaths} 次），全程无复活`);
}

// 10) 换回合换迷宫后，策略 api 必须按新迷宫计算（canMove / findPath / lineOfSight 不能再用上一回合的墙）
console.log('[10] 换图后 api 使用新迷宫');
{
  const R = require(path.join(__dirname, '..', 'js', 'runtime.js'))();
  const cols = E.MAP_SIZES.medium.cols, rows = E.MAP_SIZES.medium.rows;
  let mismatches = 0, staleWalls = 0, paths = 0;
  for (const round of [2, 3, 4]) {
    const mapA = E.buildRoundMap(4242, cols, rows, round - 1), mapB = E.buildRoundMap(4242, cols, rows, round);
    const ctx = R.createContext({ map: mapA, physics: E.PHYS, helpers: E.helpers, seed: 7, dt: 1 / 30 });
    const api = R.createApi(ctx);
    R.setMap(ctx, mapB);
    for (let cy = 0; cy < rows; cy++) for (let cx = 0; cx < cols; cx++) for (let dir = 0; dir < 4; dir++) {
      if (api.canMove(cx, cy, dir) !== E.helpers.cellOpen(mapB, cx, cy, dir)) mismatches++;
      if (api.canMove(cx, cy, dir) !== E.helpers.cellOpen(mapA, cx, cy, dir)) staleWalls++;
    }
    // 策略拿到的墙是副本（防止策略改写引擎地图），所以比内容而不是比引用，
    // 同时验证“副本”这件事本身：改副本不能影响引擎地图
    const wallsSame = api.map.walls.length === mapB.walls.length &&
      api.map.walls.every((w, i) => w.x === mapB.walls[i].x && w.y === mapB.walls[i].y && w.w === mapB.walls[i].w && w.h === mapB.walls[i].h);
    check(wallsSame, '第 ' + round + ' 回合：api.map.walls 应是新迷宫的墙');
    check(api.map.walls !== mapB.walls, '第 ' + round + ' 回合：api.map.walls 不应与引擎地图共用数组（策略可写会污染引擎）');
    // 在新迷宫里任意取两点寻路：路径上每一步都必须在新迷宫里是通的
    for (let k = 0; k < 40; k++) {
      const x1 = ((k * 7) % cols) * E.CELL + 16, y1 = ((k * 5) % rows) * E.CELL + 16;
      const x2 = ((k * 11 + 3) % cols) * E.CELL + 16, y2 = ((k * 3 + 1) % rows) * E.CELL + 16;
      const path = api.findPath(x1, y1, x2, y2);
      if (!path || !path.length) continue;
      paths++;
      let px = Math.floor(x1 / E.CELL), py = Math.floor(y1 / E.CELL);
      for (const wp of path) {
        const gx = wp.cx, gy = wp.cy;
        // 相邻格之间必须有路（拉直后的途经点可能隔了好几格，这里只检查它不是墙所在的“封闭格”）
        if (gx < 0 || gx >= cols || gy < 0 || gy >= rows) { check(false, '路径途经点越界'); break; }
        // 用新迷宫做一次 BFS，确认途经点可达
        const d = E.helpers.bfsDistances(mapB, px, py);
        if (d[gy * cols + gx] === Infinity) { check(false, '路径途经点在新迷宫里不可达'); break; }
        px = gx; py = gy;
      }
    }
  }
  check(mismatches === 0, '换图后 api.canMove 与新迷宫不符 ' + mismatches + ' 处');
  console.log('  3 次换图共 ' + paths + ' 条路径，canMove 与新迷宫全部一致' + (staleWalls ? '（与旧迷宫有 ' + staleWalls + ' 处不同，说明确实是新地图）' : ''));
}

// 11) 寻路与熔岩：有不踩熔岩的路就绝不踩；driveTo 的目标在熔岩里时改写到最近的安全格
console.log('[11] 寻路避开熔岩');
{
  const R = require(path.join(__dirname, '..', 'js', 'runtime.js'))();
  const state = E.createMatch({ seed: 4242, mapSize: 'medium', mode: 'arena', duration: 120, lava: true, tanks: [{ name: 'a' }, { name: 'b' }] });
  // 直接把熔岩圈推进到最终一圈（限时混战收 3 圈），再把坦克摆在安全区里
  state.zone.level = state.zone.maxLevel; state.zone.timer = 0;
  const t = state.tanks[0];
  const safeCell = (cx, cy) => ({ x: cx * E.CELL + 16, y: cy * E.CELL + 16 });
  const inSafe = (cx, cy) => cx >= state.zone.level && cy >= state.zone.level && cx < state.config.cols - state.zone.level && cy < state.config.rows - state.zone.level;
  const ctx = R.createContext({ map: state.map, physics: E.PHYS, helpers: E.helpers, seed: 7, dt: 1 / 30 });
  const api = R.createApi(ctx);
  let throughLava = 0, tested = 0;
  for (let k = 0; k < 120; k++) {
    const a = [3 + (k * 5) % 19, 3 + (k * 7) % 9], b = [3 + (k * 11 + 4) % 19, 3 + (k * 3 + 2) % 9];
    if (!inSafe(a[0], a[1]) || !inSafe(b[0], b[1])) continue;
    const p = safeCell(a[0], a[1]), q = safeCell(b[0], b[1]);
    R.prepareTick(ctx, { x: p.x, y: p.y, angle: 0, speed: E.PHYS.tankSpeed, move: 0 }, R.buildWorld(ctx, E.getView(state, t.id)));
    ctx.me = { x: p.x, y: p.y, angle: 0, speed: E.PHYS.tankSpeed, turnSpeed: E.PHYS.turnSpeed, idleLeft: 99, anchorX: null };
    const path = api.findPath(p.x, p.y, q.x, q.y);
    if (!path) continue;
    tested++;
    for (const wp of path) if (!inSafe(wp.cx, wp.cy)) throughLava++;
  }
  check(throughLava === 0, '安全区内的两点之间寻路不应经过熔岩，实际经过 ' + throughLava + ' 个熔岩格');
  console.log('  安全区内 ' + tested + ' 条路径，经过熔岩的途经点 ' + throughLava + ' 个');
  // 目标在熔岩里：driveTo 应该把目标改写到离它最近的安全格，而不是一头扎进去
  let fixed = 0, tried = 0;
  for (let k = 0; k < 40; k++) {
    const p = safeCell(3 + k % 19, 3 + (k * 3) % 9);
    ctx.me = { x: p.x, y: p.y, angle: 0, speed: E.PHYS.tankSpeed, turnSpeed: E.PHYS.turnSpeed, idleLeft: 99, anchorX: null };
    ctx.world = R.buildWorld(ctx, E.getView(state, t.id));
    const cmd = api.driveTo(1 * E.CELL + 16, 7 * E.CELL + 16);      // 格 (1,7)：最外圈，已经在熔岩里
    tried++;
    // 这一步走过去以后不能落在熔岩里：用 simulate 看一眼
    const sim = api.simulate({ move: cmd.move, turn: 0 }, 0.3);
    if (!api.inLava(sim.x, sim.y)) fixed++;
  }
  check(fixed === tried, 'driveTo 朝熔岩里的目标走时不应走进熔岩，实际 ' + (tried - fixed) + ' 次走进去');
  console.log('  朝熔岩里的目标走 ' + tried + ' 次，走进熔岩 ' + (tried - fixed) + ' 次');
}

// 12) 决胜时刻：淘汰赛且开启熔岩蔓延时，最后一圈熔岩涌入的瞬间内部隔墙全部消失，回合不再受时限约束，
//     改为每 5 秒全场掉 1 点血，直到只剩一人（唯一幸存者 +1 分）。关闭熔岩蔓延则不会出现
console.log('[12] 决胜时刻（熔岩收完 → 隔墙消失 → 决出胜者）');
{
  const R = require(path.join(__dirname, '..', 'js', 'runtime.js'))();
  R.useEngine(E);
  const pin = [[11, 7], [9, 7], [13, 7]];
  const state = E.createMatch({ seed: 21, mode: 'survival', rounds: 2, roundTime: 35, lava: true, tanks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] });
  const wallsBefore = state.map.walls.length;
  // 模拟浏览器 Worker：沙箱里的地图是引擎地图的副本（经过结构化克隆），隔墙消失时必须由运行时自己拆开
  const copyOf = (m) => JSON.parse(JSON.stringify({ cols: m.cols, rows: m.rows, cellSize: m.cellSize, wallThickness: m.wallThickness, width: m.width, height: m.height, v: Array.from(m.v), h: Array.from(m.h), walls: m.walls, seed: m.seed }));
  const probe = copyOf(state.map);
  E.openWalls(probe); E.openWalls(probe);       // 重复调用不应出错
  check(probe.walls.length === 4, 'openWalls 之后应只剩 4 面边界墙');
  const ctx = R.createContext({ map: copyOf(state.map), physics: E.PHYS, helpers: E.helpers, seed: 7, dt: 1 / 30 });
  const api = R.createApi(ctx);
  const cloneWasClosed = ctx.map.walls.length === wallsBefore && ctx.map.open !== true;
  for (let i = 0; i < state.tanks.length; i++) {
    const t = state.tanks[i];
    t.x = (pin[i][0] + 0.5) * E.CELL; t.y = (pin[i][1] + 0.5) * E.CELL;
  }
  let wallsOpenAt = null, wallsAtOpen = 0, wallsCleared = false, drainTimes = [], suddenDeaths = 0, endEv = null, mismatches = 0, wrongPhase = 0, timeLeftAfter = null, suddenView = null;
  for (let k = 0; k < 30 * 60 && state.round === 1 && !state.over; k++) {
    E.step(state, null);
    for (const t of state.tanks) t.idle = 0;          // 钉住不动的坦克不参与罚站规则
    for (const ev of state.events) {
      if (ev.type === 'wallsOpen') { wallsOpenAt = state.time; wallsAtOpen = state.map.walls.length; wallsCleared = state.map.open === true && Array.from(state.map.v).every(x => x === 0) && Array.from(state.map.h).every(x => x === 0) && state.map.walls.slice(4).length === 0; }   // 决胜时刻里 roundTime 不再增长，改用整局时间
      if (ev.type === 'suddenDrain') drainTimes.push(state.time);
      if (ev.type === 'kill' && ev.kind === 'sudden') suddenDeaths++;
      if (ev.type === 'roundEnd') endEv = ev;
    }
    const view = E.getView(state, 1);
    if (state.sudden) {
      if (timeLeftAfter == null) { timeLeftAfter = view.world.timeLeft; suddenView = view.world.sudden; }
      // 隔墙消失后：api 必须按“没有内墙”的地图计算
      R.prepareTick(ctx, view.me, view.world);
      if (ctx.map.walls.length !== 4 || ctx.map.walls.some(w => w.x > 0 && w.y > 0 && w.x + w.w < state.map.width && w.y + w.h < state.map.height)) mismatches++;
      for (let cy = 0; cy < state.map.rows; cy++) for (let cx = 0; cx < state.map.cols; cx++) for (let dir = 0; dir < 4; dir++) {
        if (api.canMove(cx, cy, dir) !== E.helpers.cellOpen(state.map, cx, cy, dir)) mismatches++;
      }
      if (!view.world.wallsOpen) wrongPhase++;
    } else if (state.zone.level === state.zone.maxLevel) wrongPhase++;
  }
  const lastRing = 28;      // 35 秒回合：第 1 圈在 10.5 秒，第 6 圈在 28 秒
  check(wallsBefore > 4, `开局迷宫应有内墙，实际 ${wallsBefore} 面`);
  check(cloneWasClosed, '沙箱拿到的是未拆墙的迷宫副本');
  check(wallsOpenAt !== null && Math.abs(wallsOpenAt - lastRing) < 0.1, `最后一圈熔岩涌入时应触发隔墙消失，实际 ${wallsOpenAt && wallsOpenAt.toFixed(2)}s（最后一圈在 ${lastRing.toFixed(2)}s）`);
  check(wallsAtOpen === 4, `隔墙消失的那一刻地图应只剩 4 面边界墙，实际 ${wallsAtOpen} 面`);
  check(wallsCleared, '隔墙消失后 v / h 墙数组应全部为 0（只剩边界墙）');
  check(suddenDeaths === 2 && state.tanks.every(t => t.kills === 0 && t.selfKills === 0), `三次掉血后应淘汰 2 辆且无人记击杀，实际淘汰 ${suddenDeaths} 辆`);
  // 三辆坦克生命同时耗尽：按“战功”留下一个（击杀 → 伤害 → 阵亡少 → 编号小），这里战功全相同 → 编号最小的 A 胜出
  check(endEv && endEv.winnerId === state.tanks[0].id, `生命同时耗尽时应由战功最高的坦克胜出，实际 winnerId = ${endEv && endEv.winnerId}`);
  check(state.tanks[0].wins === 1 && E.getStandings(state).find(s => s.id === state.tanks[0].id).score === 1, '决胜胜者应 +1 分');
  check(drainTimes.length === 3 && drainTimes.every((v, i) => Math.abs(v - (lastRing + 5 * (i + 1))) < 0.1), `应每 5 秒掉一次血（${lastRing + 5}/${lastRing + 10}/${lastRing + 15} 秒），实际 ${drainTimes.map(v => v.toFixed(2)).join('/')}`);
  check(timeLeftAfter !== null && Math.abs(timeLeftAfter - 45) < 0.04, `决胜时刻的 world.timeLeft 应是决胜时限的剩余秒数（约 45），实际 ${timeLeftAfter && timeLeftAfter.toFixed(2)}`);
  check(suddenView && suddenView.total === 45 && suddenView.drainEvery === 5, 'world.sudden 应给出决胜时限与掉血间隔');
  check(mismatches === 0, `隔墙消失后沙箱 api 与新地图不符 ${mismatches} 处`);
  check(wrongPhase === 0, `world.wallsOpen / world.sudden 与引擎状态不一致 ${wrongPhase} 次`);
  // 第二回合：新迷宫的内墙恢复，决胜时刻标记清空
  for (let k = 0; k < 30 * 5 && state.round === 1 && !state.over; k++) E.step(state, null);
  const v2 = E.getView(state, 1);
  check(state.round === 2 && state.sudden === null && state.map.walls.length > 4 && v2.world.wallsOpen === false && v2.world.sudden === null, '进入下一回合后应换回带内墙的新迷宫');
  // 关闭熔岩蔓延的淘汰赛：永远不会进入决胜时刻
  const off = E.createMatch({ seed: 21, mode: 'survival', rounds: 1, roundTime: 20, lava: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  let offOpen = false;
  for (let k = 0; k < 30 * 25 && !off.over; k++) {
    E.step(off, null);
    for (const t of off.tanks) t.idle = 0;
    if (off.sudden || off.map.open) offOpen = true;
  }
  check(!offOpen && off.over, '关闭熔岩蔓延时淘汰赛不应出现决胜时刻');
  console.log(`  第 ${lastRing.toFixed(1)} 秒熔岩收完，内墙 ${wallsBefore - 4} 面全部消失；之后每 5 秒全场掉血，${drainTimes.length} 次后决出胜者；沙箱地图同步正常`);
}

// 13) 无限积分模式：击杀 +1、独存 5 秒才结束本局、自动下一局、可选分数上限
console.log('[13] 无限积分模式规则');
{
  const mk = (cap) => E.createMatch({ mode: 'score', mapSize: 'medium', seed: 77, roundTime: 20, scoreCap: cap, tanks: [{ name: 'A' }, { name: 'B' }] });
  const run = (s, sec) => { for (let i = 0; i < Math.round(sec * E.TICK_RATE); i++) E.step(s, null); };
  const s = mk(0);
  check(s.mode === 'score' && s.config.winBonus === 1 && s.config.soloHold === 5, '无限积分：胜利 +1 分、独存判定 5 秒');
  run(s, 1);
  check(s.phase === 'playing', '无限积分：开局 1 秒仍在进行');
  s.tanks[1].alive = false; s.tanks[1].hp = 0;     // 模拟 B 阵亡
  run(s, 4.5);
  check(s.phase === 'playing', `无限积分：独存 4.5 秒还不该结束（实际 ${s.phase}）`);
  run(s, 0.8);
  check(s.phase === 'roundEnd' && s.tanks[0].wins === 1 && E.scoreOf(s, s.tanks[0]) === 1, '无限积分：独存 5 秒结束本局，幸存者 +1 分');
  const wallsSig = JSON.stringify(s.map.walls.slice(4, 7));   // 前 4 面是固定的边界墙
  run(s, 2.6);
  check(s.round === 2 && s.phase === 'playing' && s.soloTimer === 0, '无限积分：2.5 秒后自动开下一局');
  check(JSON.stringify(s.map.walls.slice(4, 7)) !== wallsSig, '无限积分：下一局地图重新生成');
  const c = mk(1);
  c.tanks[1].alive = false; c.tanks[1].hp = 0;
  run(c, 5.2);
  check(c.phase === 'over' && c.endReason === 'score' && c.result.standings[0].score === 1, '无限积分：到达分数上限后整场结束');
  const v = E.createMatch({ mode: 'survival', mapSize: 'medium', seed: 5, rounds: 1, roundTime: 30, tanks: [{ name: 'A' }, { name: 'B' }] });
  v.tanks[1].alive = false; v.tanks[1].hp = 0;
  E.step(v, null);
  check(v.phase === 'roundEnd' && E.scoreOf(v, v.tanks[0]) === 1, '淘汰赛规则未被改动（独存立即结束、+1 分）');

  // 无限积分的决胜时刻：没有 45 秒上限，靠每 5 秒掉血 + 独存 5 秒收敛
  const sd = E.createMatch({ mode: 'score', mapSize: 'medium', seed: 88, roundTime: 20, lava: true, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  sd.zone.level = sd.zone.maxLevel - 1; sd.zone.timer = sd.zone.interval; sd.roundTime = sd.zone.startAt;
  E.step(sd, null);
  check(!!sd.sudden && sd.map.open, `无限积分：熔岩收完应进入决胜时刻（sudden=${!!sd.sudden}, open=${sd.map.open}）`);
  sd.sudden.left = 0.05;
  run(sd, 2);
  check(sd.phase === 'playing' && sd.sudden.left === 0, `无限积分：决胜时刻超过 45 秒也不结束，直到只剩 1 人（实际 ${sd.phase}, left=${sd.sudden.left}）`);
  sd.tanks[1].alive = false; sd.tanks[1].hp = 0;
  run(sd, 5.2);
  check(sd.phase === 'roundEnd', `无限积分：独存 5 秒后才结束本局（实际 ${sd.phase}）`);
  console.log('  击杀 +1、独存 5 秒结算、自动下一局与分数上限都正常，淘汰赛行为不变；决胜时刻无 45 秒上限');
}

// 14) 子弹不得穿越内墙（隔墙伤害回归）
console.log('[14] 子弹扫掠碰撞（4px 薄墙能挡住普通弹，不再被推到墙背面）');
{
  // 摆位：A(116.5,16) 朝右，墙 {x:126,y:-2,w:4,h:36}，B(137,16) 在墙后
  const st = E.createMatch({ seed: 1, mapSize: 'medium', mode: 'arena', duration: 60, lava: false, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  const wall = st.map.walls.find((w) => Math.abs(w.x - 126) < 1 && w.w === 4 && w.y <= 16 && w.y + w.h >= 16);
  check(!!wall, '测试地图应含 x=126 的竖直内墙（摆位依赖它）');
  if (wall) {
    const A = st.tanks[0], B = st.tanks[1];
    A.x = 116.5; A.y = 16; A.angle = 0; A.protect = 0; A.cooldown = 0;
    B.x = 137; B.y = 16; B.angle = Math.PI;
    let bouncedAt = null, hitB = false;
    for (let k = 0; k < 6 && !hitB; k++) {
      E.step(st, [{ move: 0, turn: 0, fire: k === 0 }, { move: 0, turn: 0, fire: false }]);
      for (const ev of st.events) {
        if (ev.type === 'bounce' && bouncedAt === null) bouncedAt = ev.x;
        if (ev.type === 'hit' && ev.tankId === B.id) hitB = true;
      }
    }
    check(!hitB && B.hp === 3, `隔墙伤害仍存在：B 被墙后的子弹命中（hp=${B.hp}）`);
    check(bouncedAt !== null && bouncedAt < wall.x, `子弹应在墙面 x=${wall.x} 之前反弹，实际 ${bouncedAt && bouncedAt.toFixed(1)}`);
    console.log(`  反弹位置 x=${bouncedAt && bouncedAt.toFixed(1)}，墙后目标 hp=${B.hp} ✓`);
  }
}

// 15) 车体分离：拥挤对局中任意两辆存活坦克间距不得低于 2×半径 − 0.5px 容差
console.log('[15] 车体分离（多轮迭代，密集时不再叠车）');
{
  const state = E.createMatch({ seed: 1, mapSize: 'medium', mode: 'arena', duration: 30, lava: false, items: false,
    tanks: Array.from({ length: 80 }, (_, i) => ({ name: 'T' + i })) });
  const rng = E.makeRng(2);
  let minDist = Infinity;
  for (let k = 0; k < 600 && !state.over; k++) {
    E.step(state, state.tanks.map(() => ({ move: rng() < 0.85 ? 1 : -1, turn: (rng() - 0.5) * 2, fire: false })));
    for (const t of state.tanks) if (t.alive) t.idle = 0;
    for (let i = 0; i < state.tanks.length; i++) {
      const a = state.tanks[i];
      if (!a.alive) continue;
      for (let j = i + 1; j < state.tanks.length; j++) {
        const b = state.tanks[j];
        if (!b.alive) continue;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        if (d < minDist) minDist = d;
      }
    }
  }
  const need = E.PHYS.tankRadius * 2;
  check(minDist >= need - 0.5, `坦克中心距最低 ${minDist.toFixed(2)}px，低于要求的 ${need}px（容差 0.5px）`);
  console.log(`  80 辆 600 tick 最小中心距 ${minDist.toFixed(2)}px（要求 ≥ ${(need - 0.5).toFixed(1)}px）✓`);

  // 8 辆完全重合（同一点）：确定性轮转方向应让它们在约 0.3 秒内散开
  const ov = E.createMatch({ seed: 3, mapSize: 'medium', mode: 'arena', duration: 30, lava: false, items: false,
    tanks: Array.from({ length: 8 }, (_, i) => ({ name: 'O' + i })) });
  E.openWalls(ov.map);   // 排除墙体阻挡，只测车体分离本身
  const ox = ov.map.width / 2, oy = ov.map.height / 2;
  for (const t of ov.tanks) { t.x = ox; t.y = oy; t.hasAnchor = false; }
  for (let k = 0; k < 10; k++) {
    E.step(ov, ov.tanks.map(() => ({ move: 0, turn: 0, fire: false })));
    for (const t of ov.tanks) t.idle = 0;
  }
  let minOverlap = Infinity;
  for (let i = 0; i < ov.tanks.length; i++) for (let j = i + 1; j < ov.tanks.length; j++) {
    const d = Math.hypot(ov.tanks[j].x - ov.tanks[i].x, ov.tanks[j].y - ov.tanks[i].y);
    if (d < minOverlap) minOverlap = d;
  }
  check(minOverlap >= need - 0.5, `8 辆同点坦克 10 tick 后最小中心距 ${minOverlap.toFixed(2)}px，低于 ${need}px`);
  console.log(`  8 辆完全重合 10 tick 后最小中心距 ${minOverlap.toFixed(2)}px ✓`);
}

// 16) 回合结束后的在途子弹（设计机制，留档）：roundEnd 的 2.5 秒里子弹继续飞行并正常结算
console.log('[16] 回合末在途子弹（设计机制：先颁奖、子弹继续飞、伤害照常计分）');
{
  const st = E.createMatch({ seed: 42, mapSize: 'medium', mode: 'survival', rounds: 1, roundTime: 60, lava: false, items: false,
    tanks: [{ name: 'A' }, { name: 'B' }] });
  const A = st.tanks[0], B = st.tanks[1];
  // 摆好一条通路：A 朝右开火打 B（不依赖随机地图里有没有直线走廊，直接用 castBullet 验证子弹在飞）
  A.protect = 0; B.protect = 0;
  // 让回合立刻结束（B 阵亡会触发 endRound，但我们需要子弹在场——改用时间到触发 endRound）
  A.x = st.map.width / 2; A.y = st.map.height / 2;
  B.x = st.map.width / 2 - 40; B.y = st.map.height / 2; B.angle = 0;   // A 在 B 的正右侧，B 朝右打 A
  // 先开一枪（B 打 A），再把回合时间拨到结束
  E.step(st, [null, { move: 0, turn: 0, fire: true }]);
  check(st.bullets.length > 0, '回合结束前应有一颗在途子弹');
  const bulletsAtEnd = st.bullets.length;
  st.roundTime = st.config.roundTime;   // 时间到 → endRound
  E.step(st, [null, null]);
  check(st.phase === 'roundEnd', '回合应进入 roundEnd（等待下一回合的 2.5 秒）');
  check(st.tanks.filter((t) => t.alive).length === 2, '回合结束时无人阵亡（时间到结束，没有胜者加分）');
  // roundEnd 期间继续推进：子弹继续飞、可能命中
  let settled = false;
  for (let k = 0; k < 80 && !settled; k++) {
    E.step(st, [null, null]);
    if (st.events.some((ev) => ev.type === 'hit' || ev.type === 'poof')) settled = true;
    if (st.phase !== 'roundEnd') break;
  }
  check(settled, 'roundEnd 期间子弹应继续飞行并结算（hit 或消失）');
  console.log(`  子弹 ${bulletsAtEnd} 颗在颁奖后继续飞行并结算 ✓`);
}

// 17) getView 不得按引用暴露引擎的 beams[].points（策略改视图不能污染引擎状态）
console.log('[17] getView 复制 beams[].points（策略不能改到引擎激光束数据）');
{
  const st = E.createMatch({ seed: 11, mapSize: 'medium', mode: 'arena', duration: 30, lava: false, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  const A = st.tanks[0];
  A.effects.laser = 5; A.cooldown = 0; A.protect = 0;
  E.step(st, [{ move: 0, turn: 0, fire: true }, null]);
  check(st.beams.length > 0, '激光开火后引擎应产生 beam');
  const view = E.getView(st, A.id);
  check(view.beams.length === st.beams.length && view.beams[0].points.length > 0, '视图应包含激光束与采样点');
  check(view.beams[0].points !== st.beams[0].points && view.beams[0].points[0] !== st.beams[0].points[0], '视图的 beams[].points 必须是副本');
  const before = st.beams[0].points[0].x;
  view.beams[0].points[0].x += 999;
  view.beams[0].points.push({ x: -1, y: -1 });
  check(st.beams[0].points[0].x === before && st.beams[0].points.length === view.beams[0].points.length - 1, '修改视图不应改到引擎的 beams[].points');
  console.log(`  beams=${view.beams.length}，points=${view.beams[0].points.length}，视图与引擎已隔离 ✓`);
}

// 18) 策略沙箱：vm 宿主逃逸防护 + 正常策略可运行 + 超时保护
console.log('[18] 策略沙箱（vm 宿主逃逸防护、正常策略、超时）');
{
  const bots = require(path.join(__dirname, 'net', 'bots.js'));
  const st = E.createMatch({ seed: 12, mapSize: 'medium', mode: 'arena', duration: 30, lava: false, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  const view = E.getView(st, 1);
  const hunter = bots.loadStrategyFile(path.join(__dirname, '..', 'strategies', 'hunter.js'));
  check(hunter.name === '猎手' && hunter.code.length > 100, '内置策略应能安全加载');
  const good = bots.createBot(hunter, st.map, 7, { timeout: 150 });
  good.onStart();
  const act = good.think(view);
  check(act && typeof act.move === 'number' && typeof act.turn === 'number' && typeof act.fire === 'boolean', '正常策略应返回合法动作');
  check(good.stats.errors === 0 && good.stats.timeouts === 0, `正常策略不应报错/超时（${good.stats.lastError}）`);

  const evilCode = 'function onTick(me, world, api) { const p = api.constructor.constructor("return process")(); throw new Error("ESCAPED pid=" + p.pid); }';
  const evil = bots.createBot({ name: 'evil', author: '', code: evilCode }, st.map, 1, { timeout: 150 });
  evil.think(view);
  check(evil.stats.errors > 0 && !/ESCAPED/.test(evil.stats.lastError), `api 构造器逃逸应被拦截：${evil.stats.lastError}`);
  check(/Code generation from strings disallowed/i.test(evil.stats.lastError), `应因禁用字符串代码生成而失败：${evil.stats.lastError}`);

  const evil2 = bots.createBot({ name: 'evil2', author: '', code: 'function onTick(me, world, api) { throw new Error("ESCAPED " + me.constructor.constructor("return process")().pid + "/" + world.constructor.constructor("return process")().pid); }' }, st.map, 1, { timeout: 150 });
  evil2.think(view);
  check(evil2.stats.errors > 0 && !/ESCAPED/.test(evil2.stats.lastError), `me/world 构造器逃逸应被拦截：${evil2.stats.lastError}`);

  const tmp1 = path.join(os.tmpdir(), 'pta-evil-top-' + process.pid + '-' + Date.now() + '.js');
  fs.writeFileSync(tmp1, 'const p = this.constructor.constructor("return process")();\nTankArena.builtin({ name: "x" }, function () { function onTick() { return null; } });\n');
  let topErr = '';
  try { bots.loadStrategyFile(tmp1); } catch (e) { topErr = e.message; }
  try { fs.unlinkSync(tmp1); } catch (e) { /* 忽略 */ }
  check(!!topErr && !/ESCAPED/.test(topErr) && /Code generation from strings disallowed/i.test(topErr), `builtin 顶层 this 逃逸应被拦截：${topErr}`);

  const tmp2 = path.join(os.tmpdir(), 'pta-evil-top2-' + process.pid + '-' + Date.now() + '.js');
  fs.writeFileSync(tmp2, 'const p = TankArena.builtin.constructor("return process")();\nTankArena.builtin({ name: "x" }, function () { function onTick() { return null; } });\n');
  let topErr2 = '';
  try { bots.loadStrategyFile(tmp2); } catch (e) { topErr2 = e.message; }
  try { fs.unlinkSync(tmp2); } catch (e) { /* 忽略 */ }
  check(!!topErr2 && !/ESCAPED/.test(topErr2) && /Code generation from strings disallowed/i.test(topErr2), `builtin 顶层 TankArena.builtin 逃逸应被拦截：${topErr2}`);

  const loop = bots.createBot({ name: 'loop', author: '', code: 'function onTick() { while (true) {} }' }, st.map, 1, { timeout: 80 });
  const t0 = performance.now();
  const loopAct = loop.think(view);
  const loopMs = performance.now() - t0;
  check(loopAct === null && loop.stats.timeouts > 0 && loopMs < 1000, `死循环应被超时终止（${loopMs.toFixed(0)}ms，timeouts=${loop.stats.timeouts}）`);
  console.log(`  正常策略动作合法，逃逸尝试全部被拦截，死循环 ${loopMs.toFixed(0)}ms 超时终止 ✓`);
}

// 19) 对局结束后再调用 step 不应重复保留上一 tick 的事件
console.log('[19] 对局结束后 step 清空事件（避免重复广播 matchEnd）');
{
  const st = E.createMatch({ seed: 13, mapSize: 'small', mode: 'arena', duration: 30, lava: false, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  E.step(st, [null, null]);
  E.finish(st, 'manual');
  check(st.over && st.events.some((ev) => ev.type === 'matchEnd'), 'finish 后应有 matchEnd 事件');
  E.step(st, [null, null]);
  check(st.events.length === 0, `state.over 后 step 应清空 events，实际 ${st.events.length} 条`);
  console.log('  state.over 后 step 清空 events ✓');
}

console.log(failures ? `\n共 ${failures} 项失败` : '\n全部通过 ✓');
process.exit(failures ? 1 : 0);
