#!/usr/bin/env node
// RULES.md 与代码的一致性自检：
//   1. 文档里写的数字/规则阈值必须等于引擎常量与真实行为；
//   2. 文档里列的字段名必须真的出现在 me / world / enemies / bullets / items / zone / standings 上；
//   3. 文档里用到的 api 必须存在，代码里有的 api 也必须在文档里介绍；
//   4. 文档里的示例策略必须能编译、能跑完一局且不报错。
// 用法：node tools/test-docs.js
'use strict';

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const E = require(path.join(ROOT, 'js', 'engine.js'))();
const R = require(path.join(ROOT, 'js', 'runtime.js'))();

const doc = fs.readFileSync(path.join(ROOT, 'RULES.md'), 'utf8').replace(/\r\n/g, '\n');
const plain = doc.replace(/\*\*/g, '');
let failed = 0;
function check(ok, msg) {
  if (!ok) { failed++; console.log('  ✗ ' + msg); }
}
function has(text, label) { check(plain.includes(text), 'RULES.md 应包含：' + (label || text)); }
function no(text, label) { check(!plain.includes(text), 'RULES.md 不应再包含：' + (label || text)); }

// ---------------------------------------------------------------- 1. 表格
const rows = [];
for (const line of doc.split('\n')) {
  if (!line.startsWith('|')) continue;
  const cells = line.split('|').slice(1, -1).map(s => s.trim());
  if (cells.length < 2 || /^-+$/.test(cells[0])) continue;
  rows.push(cells);
}
function row(label, must) {
  const r = rows.find(c => c[0].includes(label));
  check(!!r, `表格里应有“${label}”这一行`);
  if (!r) return;
  for (const m of [].concat(must)) check(r.join(' ').includes(m), `“${label}”一行应包含 ${m}，实际：${r.join(' | ')}`);
}

console.log('[1] 数字与阈值（必须等于引擎常量）');
const P = E.PHYS;
row('模拟频率', '30 tick/秒');
row('生命', String(P.maxHp));
row('半径', String(P.tankRadius));
row('前进速度', String(P.tankSpeed));
row('倒车速度', String(P.reverseFactor * 100));
row('转向速度', String(P.turnSpeed));
row('出生保护', String(P.spawnProtect));
row('阵亡后复活', String(P.respawnDelay));
row('射击冷却', [String(P.fireCooldown), '0.12']);
row('同时在场的子弹', String(P.maxBullets));
row('子弹速度', String(P.bulletSpeed));
row('子弹半径', String(P.bulletRadius));
row('子弹存活', [String(P.bulletLife), '1.5', '12']);
row('撞墙反弹', [String(P.bulletBounces), '8', '4']);
row('自伤保护', String(P.selfHitGrace));
has('≤ 13 像素');
row('报错上限', '150 次');
row('单次 onTick 时间预算', '150 毫秒');

has('一格 32 像素'); has('小 19×11、中 25×15、大 31×19'); has('墙体厚 4 像素');
check(E.MAX_TANKS === 300 && new RegExp('2～' + E.MAX_TANKS + ' 辆').test(doc), `文档应写明最多 ${E.MAX_TANKS} 辆`);
has(`离开锚点 ${P.idleRadius} 像素`);
has(`原地不动满 ${P.idleWarn} 秒`);
has(`满 ${P.idleBurn} 秒开始累计`);
has(`第一次扣血发生在第 ${P.idleBurn + P.idlePeriod} 秒`);
has(`每 ${P.idlePeriod} 秒失去 1 点生命`);
has(`安全区面积不足地图 40%`);
has(`不足地图 42%`);
has(`每 ${E.SUDDEN_DRAIN} 秒失去`);
has(`最多再进行 ${E.SUDDEN_TIME} 秒`);
check(E.WIN_BONUS === 1 && doc.includes('额外 +1') && doc.includes('+ 1 × 回合胜'), '文档应写明回合胜 +1 分');
has('每 3 秒尝试生成一个');
has('道具存活 25 秒');
has('min(6, max(2, round(存活坦克数 / 3)))');
has('每 1.5 秒失去 1 点生命');
has('余温按 0.5/秒冷却');
has('第 1 圈在 `rt × 30%` 时刻');
has('最后一圈在 `rt × 80%` 时刻');
has('每圈间隔 ≥ 3.5 秒');

// 道具表：类型名、持续秒数
for (const [k, def] of Object.entries(E.ITEM_TYPES)) {
  const r = rows.find(c => c[0] === '`' + k + '`');
  check(!!r, `道具表应有 ${k} 一行`);
  if (!r) continue;
  if (def.duration > 0) check(r[3].includes(String(def.duration) + ' 秒'), `道具 ${k} 的持续时间应为 ${def.duration} 秒，实际：${r[3]}`);
  else check(/立即/.test(r[3]), `道具 ${k} 应为“立即”生效`);
}

// ---------------------------------------------------------------- 2. 字段
console.log('[2] 字段名（必须真的出现在视图对象上）');
const state = E.createMatch({
  seed: 9, mapSize: 'medium', mode: 'arena', duration: 120, lava: true, items: true,
  tanks: Array.from({ length: 6 }, (_, i) => ({ name: 'T' + i })),
});
let view = null;
for (let k = 0; k < 30 * 90 && !state.over; k++) {
  const acts = state.tanks.map((t, i) => (t.alive ? { move: i % 2 ? 0.6 : -0.4, turn: (i % 3 - 1) * 0.5, fire: (k + i) % 13 === 0 } : null));
  E.step(state, acts);
  for (const t of state.tanks) t.idle = 0;
  view = E.getView(state, 1);
  if (view.items.length && view.bullets.length && state.time > 25) break;
}
const ctx = R.createContext({ map: state.map, physics: E.PHYS, helpers: E.helpers, seed: 1, dt: 1 / 30 });
const api = R.createApi(ctx);
const world = R.buildWorld(ctx, view);
R.prepareTick(ctx, view.me, world);

function section(from, to) {
  const lines = doc.split('\n');
  const a = lines.findIndex(l => l.startsWith(from));
  const b = to ? lines.findIndex((l, i) => i > a && l.startsWith(to)) : lines.length;
  return lines.slice(a < 0 ? 0 : a, b < 0 ? lines.length : b);
}
function tableFields(heading, stopHeading) {
  const out = [];
  const add = (tok) => {
    for (const f of tok.split(',').map(x => x.trim())) if (/^[A-Za-z_][\w]*$/.test(f) && !out.includes(f)) out.push(f);
  };
  for (const line of section(heading, stopHeading)) {
    if (line.startsWith('|')) {
      const m = line.match(/^\|\s*`([A-Za-z][\w, ]*)`/);
      if (m) add(m[1]);
    } else if (/^[-*] `/.test(line)) {
      for (const m of line.matchAll(/`([A-Za-z][\w, ]*)`/g)) add(m[1]);
    } else if (/^\{ \w+/.test(line)) {
      const body = line.replace(/^\{|\}$/g, '').replace(/\[[^\]]*\]/g, '');   // 去掉 effects: [{...}] 这类嵌套
      for (const part of body.split(',')) {
        const m = part.trim().match(/^([A-Za-z_]\w*)/);
        if (m) add(m[1]);
      }
    }
  }
  return out;
}
function checkFields(list, obj, label) {
  const missing = list.filter(f => !(f in obj));
  check(missing.length === 0, `${label} 上缺少字段：${missing.join(', ')}（文档里有、代码里没有）`);
  return list;
}
const meFields = checkFields(tableFields('### 5.1', '### 5.2'), view.me, 'me');
const worldFields = checkFields(tableFields('### 5.2', '#### 5.2.1'), world, 'world');
const zoneFields = checkFields(tableFields('#### 5.2.1', '### 5.3'), world.zone, 'world.zone');
const enemyFields = checkFields(tableFields('### 5.3', '### 5.4'), view.enemies[0] || { x: 0 }, 'world.enemies[0]');
const bulletFields = checkFields(tableFields('### 5.4', '### 5.5'), view.bullets[0] || { x: 0 }, 'world.bullets[0]');
const itemFields = checkFields(tableFields('### 5.5', '### 5.6'), view.items[0] || { x: 0 }, 'world.items[0]');
const standFields = checkFields(tableFields('### 5.6', '## 6.'), E.getStandings(state)[0], 'world.standings[0]');
check(meFields.length >= 20, 'me 字段表看起来太短：' + meFields.length);
check(worldFields.length >= 20, 'world 字段表看起来太短：' + worldFields.length);
check(zoneFields.length >= 9, 'world.zone 字段表看起来太短：' + zoneFields.length);
check(enemyFields.length >= 10, 'world.enemies 字段表看起来太短：' + enemyFields.length);
check(bulletFields.length >= 10, 'world.bullets 字段表看起来太短：' + bulletFields.length);
check(itemFields.length >= 6, 'world.items 字段表看起来太短：' + itemFields.length);
// world.standings 是给策略看的“战况摘要”（id/name/author/kills/deaths/score/hp/alive），
// 不是结算页的完整排行；下限按摘要字段数算
check(standFields.length >= 5, 'world.standings 字段表看起来太短：' + standFields.length);

// ---------------------------------------------------------------- 3. api
console.log('[3] api 名称（文档与代码双向一致）');
const apiFns = Object.keys(api).filter(k => typeof api[k] === 'function');
const apiProps = Object.keys(api).filter(k => typeof api[k] !== 'function');
const mentioned = new Set();
for (const m of doc.matchAll(/api\.([A-Za-z_][\w]*)/g)) mentioned.add(m[1]);
const notImplemented = [...mentioned].filter(n => !apiFns.includes(n) && !apiProps.includes(n));
check(notImplemented.length === 0, '文档里写了但代码里没有的 api：' + notImplemented.join(', '));
const undocumented = apiFns.filter(n => !mentioned.has(n));
check(undocumented.length === 0, '代码里有但文档没介绍的 api：' + undocumented.join(', '));
for (const p of apiProps) check(mentioned.has(p), '文档里应介绍 api.' + p);

// ---------------------------------------------------------------- 4. 熔岩圈节奏
console.log('[4] 熔岩圈节奏（30%/80%、每圈 ≥ 3.5 秒、限时混战 42% 面积下限）');
for (const mapSize of ['small', 'medium', 'large']) {
  const size = E.MAP_SIZES[mapSize];
  for (const rt of [20, 30, 60, 90]) {
    const st = E.createMatch({ seed: 3, mapSize, mode: 'survival', rounds: 1, roundTime: rt, lava: true, items: false, tanks: [{ name: 'A' }, { name: 'B' } ] });
    const z = st.zone;
    const last = z.startAt + z.interval * (z.maxLevel - 1);
    const tol = 1e-9;
    check(Math.abs(z.startAt - rt * 0.3) < tol, `${mapSize}/${rt}s：第 1 圈应在 ${rt * 0.3}s，实际 ${z.startAt}`);
    check(z.maxLevel < 2 || Math.abs(last - rt * 0.8) < tol, `${mapSize}/${rt}s：最后一圈应在 ${rt * 0.8}s，实际 ${last}`);
    check(z.maxLevel < 2 || z.interval >= 3.5 - tol, `${mapSize}/${rt}s：每圈间隔应 ≥ 3.5s，实际 ${z.interval}`);
    check((size.cols - 2 * z.maxLevel) * (size.rows - 2 * z.maxLevel) >= 9, `${mapSize}/${rt}s：最终安全区不能小于 3×3`);
  }
}
{
  const st = E.createMatch({ seed: 3, mapSize: 'medium', mode: 'arena', duration: 180, lava: true, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  const z = st.zone, size = E.MAP_SIZES.medium;
  const area = (size.cols - 2 * z.maxLevel) * (size.rows - 2 * z.maxLevel) / (size.cols * size.rows);
  check(area >= 0.42, `限时混战最终安全区应 ≥ 42%，实际 ${(area * 100).toFixed(1)}%`);
  check(Math.abs(z.startAt + z.interval * (z.maxLevel - 1) - 180 * 0.8) < 1e-9, '限时混战最后一圈也应在 80% 时刻');
}
{
  const st = E.createMatch({ seed: 3, mapSize: 'medium', mode: 'survival', rounds: 1, roundTime: 60, lava: true, items: false, tanks: [{ name: 'A' }, { name: 'B' }] });
  const z = st.zone;
  check(z.maxLevel === 6 && 25 - 12 === 13 && 15 - 12 === 3, `中图 60 秒淘汰赛应收到中心 13×3，实际 maxLevel=${z.maxLevel}`);
}

// ---------------------------------------------------------------- 5. 文档示例
console.log('[5] 示例策略（编译 + 实跑一局）');
const blocks = [...doc.matchAll(/```js\r?\n([\s\S]*?)```/g)].map(m => m[1]);
const examples = blocks.filter(b => b.includes('function onTick') && !b.includes('...') && !b.includes('TankArena.builtin'));
check(examples.length >= 1, '文档里应至少有一个可完整运行的示例策略');
for (let n = 0; n < examples.length; n++) {
  let compiled;
  try { compiled = R.compile(examples[n], s => new Function('console', s)({ log() {}, info() {}, warn() {}, error() {} })); }
  catch (err) { check(false, `示例 ${n + 1} 编译失败：${err.message}`); continue; }
  check(compiled.ok, `示例 ${n + 1} 编译失败：${compiled.error}`);
  if (!compiled.ok) continue;
  const st = E.createMatch({ seed: 4, mapSize: 'medium', mode: 'survival', rounds: 2, roundTime: 30, lava: true, items: true,
    tanks: [{ name: 'ex' }, { name: 'b1' }, { name: 'b2' }, { name: 'b3' }] });
  const t = st.tanks[0];
  const c = R.createContext({ map: st.map, physics: E.PHYS, helpers: E.helpers, seed: 1, dt: 1 / 30 });
  const a = R.createApi(c);
  if (compiled.onStart) compiled.onStart(a);
  let errors = 0, bad = 0, ticks = 0;
  for (let k = 0; k < 30 * 62 && !st.over; k++) {
    if (st.events.some(e => e.type === 'roundStart')) {
      if (st.round > 1) R.setMap(c, st.map);
      if (compiled.onStart) { try { compiled.onStart(a); } catch (err) { errors++; } }
    }
    const v = E.getView(st, t.id);
    R.prepareTick(c, v.me, R.buildWorld(c, v));
    let act = null;
    try { act = compiled.onTick(v.me, R.buildWorld(c, v), a); } catch (err) { errors++; }
    ticks++;
    if (act) {
      const mv = Number(act.move), tn = Number(act.turn);
      if (!(mv >= -1 && mv <= 1) || !(tn >= -1 && tn <= 1)) bad++;
    }
    const acts = [act, null, null, null];
    E.step(st, acts);
    for (const x of st.tanks) x.idle = 0;
  }
  check(errors === 0, `示例 ${n + 1} 运行时报错 ${errors} 次`);
  check(bad === 0, `示例 ${n + 1} 的动作超出 -1～1 范围 ${bad} 次`);
  check(ticks > 600, `示例 ${n + 1} 只跑了 ${ticks} tick`);
  console.log(`  示例 ${n + 1}：${ticks} tick，报错 ${errors}，越界 ${bad} ✓`);
}

// ---------------------------------------------------------------- 结果
console.log(failed === 0 ? '\nRULES.md 与代码一致，示例全部通过 ✓' : `\n共 ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);