/**
 * DeepSeek V4.1 Flash —— DeepSeek 编写的内置策略
 *
 * 每个 tick 的顺序：
 *   1. 熔岩/罚站：马上要被淹或原地站太久，先走开（这两条比打架重要）。
 *   2. 威胁评估：把每颗子弹的弹道（含反弹）按 tick 采样，预测未来 1 秒会不会撞上自己。
 *   3. 目标与开火：选“看得见、血少、离得近”的敌人，迭代求解相遇点，对准了才开火。
 *   4. 走位：太远就寻路接近，太近就后撤，距离合适就横向绕圈（让对手瞄不准）。
 *   5. 闪避：9 种候选动作各模拟 0.75 秒，选离所有弹道最远的那个；原意图安全就不折腾。
 *
 * 这套策略刻意做得“省电”：弹道只缓存不重复追踪，目标 6 tick 才重选一次，
 * 保证 40 辆同场时也不会把 30 tick/秒 的预算吃满。
 */
TankArena.builtin({
  name: 'DeepSeek V4.1 Flash',
  author: 'DeepSeek',
  desc: '弹道预测闪避 + 迭代预判射击 + 熔岩/罚站自保 + 性价比捡道具的稳健打法',
}, function strategy() {
  const CFG = {
    threatHorizon: 1.0,   // 只看这么多秒内的弹道
    dodgeHorizon: 0.75,   // 闪避评估向前模拟的时间
    safeMargin: 2.5,      // 弹道危险半径 = 坦克半径 + 子弹半径 + 余量
    engageRange: 9,       // 交战距离（格）
    keepRange: 3,         // 与敌人保持的最小距离（格）
    maxFlight: 1.0,       // 直射最多接受多少秒飞行
    itemMaxCells: 10,     // 最多绕多少格去拿道具
    scanEvery: 6,         // 每隔几个 tick 重选一次目标
  };
  const VALUE = { laser: 8, big: 6, shield: 7, homing: 6, rapid: 5, ghost: 5, spread: 4, speed: 4, cloak: 4, bounce: 3, repair: 0 };
  const ACTIONS = [
    { move: 1, turn: 0 }, { move: 1, turn: 1 }, { move: 1, turn: -1 },
    { move: -1, turn: 0 }, { move: -1, turn: 1 }, { move: -1, turn: -1 },
    { move: 0, turn: 0 }, { move: 0, turn: 1 }, { move: 0, turn: -1 },
  ];

  // ---------- 跨 tick 记忆 ----------
  let targetId = null;
  let nextScan = -99;
  const trailCache = new Map();     // 子弹 id → { key, time, pts }
  let wanderGoal = null, nextWander = 0;
  let unstickUntil = -1, unstickTurn = 1;
  let ME = null;

  function wrapAngle(a) {
    return ((a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  }
  function hasEffect(me, type) {
    for (const f of me.effects) {
      // 自己的 effects 是 { type, remaining }，敌人的 effects 是字符串数组
      if (typeof f === 'string' ? f === type : f.type === type) return true;
    }
    return false;
  }

  // ---------- 1. 弹道采样 ----------
  // 沿折线每 step 像素取一个点，共 ticks 个；子弹寿命不够的位置填 null
  function sampleTrail(poly, step, ticks, aliveTicks) {
    const out = [{ x: poly[0].x, y: poly[0].y }];
    let i = 0, ax = poly[0].x, ay = poly[0].y, acc = 0;
    while (out.length <= ticks && i + 1 < poly.length) {
      const bx = poly[i + 1].x, by = poly[i + 1].y;
      let remain = Math.hypot(bx - ax, by - ay);
      if (remain < 1e-6) { i++; continue; }
      const ux = (bx - ax) / remain, uy = (by - ay) / remain;
      while (out.length <= ticks) {
        const need = step - acc;
        if (remain >= need) { ax += ux * need; ay += uy * need; acc = 0; out.push({ x: ax, y: ay }); }
        else { acc += remain; ax = bx; ay = by; i++; break; }
        remain -= need;
      }
    }
    for (let k = out.length; k <= ticks; k++) out.push(null);
    for (let k = aliveTicks + 1; k <= ticks; k++) out[k] = null;
    return out;
  }

  function bulletThreat(b, world, api, ticks) {
    const dt = world.dt;
    const aliveTicks = Math.floor((b.life - b.age) / dt);
    if (aliveTicks <= 0) return null;
    const maxDist = b.speed * ticks * dt + 4;
    const key = b.kind + ':' + b.bounces + ':' + (b.ghost ? 1 : 0);
    const cached = trailCache.get(b.id);
    if (cached && cached.key === key) {
      const k = Math.round((world.time - cached.time) / dt);
      const p = cached.pts[k];
      if (p && api.dist(p.x, p.y, b.x, b.y) < 2.5) return cached.pts.slice(k);
    }
    const trace = api.traceBullet(b.x, b.y, b.angle, {
      bounces: b.bounces,
      maxDist,
      throughWalls: b.ghost,
    });
    const pts = sampleTrail(trace.points, b.speed * dt, ticks, aliveTicks);
    trailCache.set(b.id, { key, time: world.time, pts });
    return pts;
  }

  function collectThreats(me, world, api) {
    const C = world.cellSize, P = api.physics;
    const ticks = Math.round(CFG.threatHorizon / world.dt);
    const threats = [], seen = new Set();
    for (const b of world.bullets) {
      if (b.owner === me.id && b.age < P.selfHitGrace) continue;          // 刚出膛的自己的子弹不伤自己
      if (api.dist(b.x, b.y, me.x, me.y) > b.speed * CFG.threatHorizon + C) continue;   // 这段时间飞不过来
      seen.add(b.id);
      const pts = bulletThreat(b, world, api, ticks);
      if (pts) threats.push({ pts, r: b.r || P.bulletRadius || 2 });
    }
    for (const id of trailCache.keys()) if (!seen.has(id)) trailCache.delete(id);
    return { threats, ticks };
  }

  // 某个候选动作在整条弹道上的危险程度：越近越危险，越晚发生权重越低
  function dangerOf(me, api, action, threats, ticks) {
    const sim = api.simulate(action, CFG.dodgeHorizon);
    if (!sim || !sim.path || sim.path.length < 2) return 0;
    const P = api.physics;
    const n = Math.min(ticks, sim.path.length - 1);
    let danger = 0;
    for (const th of threats) {
      for (let k = 1; k <= n; k++) {
        const p = th.pts[k];
        if (!p) continue;
        const sp = sim.path[k];
        const d = Math.hypot(sp.x - p.x, sp.y - p.y);
        const safe = th.r + P.tankRadius + CFG.safeMargin;
        if (d < safe) danger += (safe - d) * (1.3 - k / n);
      }
    }
    return danger;
  }

  // ---------- 2. 选目标 ----------
  function visible(api, me, e) {
    return !e.protected && api.lineOfSight(me.x, me.y, e.x, e.y);
  }

  function pickTarget(me, world, api) {
    if (world.tick < nextScan) {
      const old = world.enemies.find((e) => e.id === targetId);
      if (old) return old;
    }
    nextScan = world.tick + CFG.scanEvery;
    let best = null, bestScore = -1e9;
    for (const e of world.enemies) {
      const cells = api.cellDistance(me.x, me.y, e.x, e.y);
      let score = 30 - cells * 2.2 - e.hp * 1.5;
      if (visible(api, me, e)) score += 12;
      if (e.id === targetId) score += 3;                     // 目标滞回，别来回换
      if (hasEffect(e, 'laser')) score += 4;                 // 激光/重炮优先打掉
      if (hasEffect(e, 'big')) score += 2;
      if (score > bestScore) { bestScore = score; best = e; }
    }
    targetId = best ? best.id : null;
    return best;
  }

  // ---------- 3. 预判射击 ----------
  function aimSolution(me, e, api) {
    const P = api.physics;
    let px = e.x, py = e.y, t = 0;
    for (let i = 0; i < 3; i++) {
      t = Math.hypot(px - me.x, py - me.y) / P.bulletSpeed;
      px = e.x + (e.vx || 0) * t;
      py = e.y + (e.vy || 0) * t;
    }
    return { x: px, y: py, t };
  }

  // 子弹会不会绕回来打到自己（反弹炮最怕这个）
  function selfHit(me, api, angle) {
    const P = api.physics;
    const bounces = hasEffect(me, 'bounce') ? 8 : hasEffect(me, 'big') ? 4 : P.bulletBounces;
    const trace = api.traceBullet(me.x, me.y, angle, { bounces, maxDist: P.bulletSpeed * 1.2 });
    let first = true;
    for (const p of trace.points) {
      const d = api.dist(p.x, p.y, me.x, me.y);
      if (first) { first = false; continue; }          // 刚出膛那一点就是自己
      if (d < P.tankRadius + 3 && d > P.bulletRadius) {
        const back = Math.abs(wrapAngle(Math.atan2(p.y - me.y, p.x - me.x) - angle));
        if (back < 2.4) return true;
      }
    }
    return false;
  }

  function tryFire(me, e, api) {
    if (!e || e.protected) return null;
    if (!api.lineOfSight(me.x, me.y, e.x, e.y)) return null;
    const sol = aimSolution(me, e, api);
    if (sol.t > CFG.maxFlight) return null;
    const P = api.physics;
    const dist = api.dist(me.x, me.y, sol.x, sol.y);
    const window = Math.atan((P.tankRadius * 0.9) / Math.max(24, dist));   // 命中窗口
    const aim = api.aimAt(sol.x, sol.y, window);
    if (!aim.aligned) return null;
    const angle = Math.atan2(sol.y - me.y, sol.x - me.x);
    if (selfHit(me, api, angle)) return null;
    return aim;
  }

  // ---------- 4. 道具 ----------
  function bestItem(me, world, api) {
    let best = null, bestGain = 0;
    for (const it of world.items) {
      const cells = api.cellDistance(me.x, me.y, it.x, it.y);
      if (cells > CFG.itemMaxCells) continue;
      let v = VALUE[it.type] || 2;
      if (it.type === 'repair') v = me.hp <= 1 ? 12 : me.hp < me.maxHp ? 6 : 0;
      if (it.type === 'shield' && hasEffect(me, 'shield')) v -= 4;
      const gain = v - cells * 0.9;
      if (gain > bestGain) { bestGain = gain; best = { x: it.x, y: it.y, cells, gain }; }
    }
    return best;
  }

  // ---------- 5. 主循环 ----------
  function onStart() {
    targetId = null; nextScan = -99;
    trailCache.clear();
    wanderGoal = null; nextWander = 0;
    unstickUntil = -1;
  }

  function onTick(me, world, api) {
    ME = me;
    const C = world.cellSize;
    const now = world.tick;

    // ① 熔岩：沿着撤离路线走，别省那点油门
    const plan = api.zonePlan();
    if (plan && plan.urgent && plan.path) {
      const go = api.goTo(plan.target.x, plan.target.y, { forward: true, throughLava: true });
      return { move: go.move, turn: go.turn, fire: false };
    }

    // ② 罚站：原地待太久会掉血，快到时先走开
    if (me.idle > 4) {
      const esc = api.leaveSpot();
      if (esc) return { move: esc.move, turn: esc.turn, fire: false };
      wanderGoal = api.randomCell(2); nextWander = now + 60;
      const go = api.goTo(wanderGoal.x, wanderGoal.y, { forward: true });
      return { move: go.move, turn: go.turn, fire: false };
    }

    // ③ 卡墙：倒车两拍脱困
    if (now < unstickUntil) return { move: -1, turn: unstickTurn, fire: false };
    if (api.stuck > 0.5) { unstickUntil = now + 14; unstickTurn = api.random() < 0.5 ? 1 : -1; }

    const e = pickTarget(me, world, api);
    let intent;

    if (!e) {
      // 没敌人：捡道具 / 去圈心集合
      const item = bestItem(me, world, api);
      if (item) intent = api.goTo(item.x, item.y, { forward: true });
      else {
        if (!wanderGoal || now > nextWander || api.dist(me.x, me.y, wanderGoal.x, wanderGoal.y) < 20) {
          wanderGoal = api.randomCell(6); nextWander = now + 90;
        }
        intent = api.goTo(wanderGoal.x, wanderGoal.y, { forward: true });
      }
      intent = { move: intent.move, turn: intent.turn, fire: false };
    } else {
      const cells = api.cellDistance(me.x, me.y, e.x, e.y);
      const seen = visible(api, me, e);
      const fire = tryFire(me, e, api);

      if (seen) {
        // 有视野：距离合适就横向绕圈（保持速度让对手难瞄），太近后撤，太远压上去
        if (cells > CFG.engageRange) intent = api.goTo(e.x, e.y);
        else if (cells < CFG.keepRange) intent = { move: -1, turn: 0 };
        else {
          const dir = (world.tick % 40) < 20 ? 1 : -1;
          intent = { move: 1, turn: dir * 0.55 };
        }
        if (fire) intent = { move: intent.move, turn: fire.turn, fire: true };
      } else {
        // 没视野：寻路过去，顺路捡道具
        const item = bestItem(me, world, api);
        const goal = item && item.gain > 3 ? item : e;
        const go = api.goTo(goal.x, goal.y, { forward: true });
        intent = { move: go.move, turn: go.turn, fire: false };
      }
    }

    // ④ 闪避：原意图不安全才接管
    const { threats, ticks } = collectThreats(me, world, api);
    if (threats.length) {
      const base = dangerOf(me, api, intent, threats, ticks);
      if (base > 0.5) {
        let best = intent, bestDanger = base;
        for (const act of ACTIONS) {
          const d = dangerOf(me, api, act, threats, ticks);
          if (d < bestDanger - 0.1) { bestDanger = d; best = act; }
        }
        intent = { move: best.move, turn: best.turn, fire: false };   // 躲弹时先别开炮
      }
    }

    // ⑤ 别顶牛：贴脸时倒车
    if (intent.move > 0) {
      for (const en of world.enemies) {
        if (api.dist(me.x, me.y, en.x, en.y) < 26 && Math.abs(api.angleDiff(me.angle, api.angleTo(me.x, me.y, en.x, en.y))) < 1.1) {
          intent.move = -0.6;
          break;
        }
      }
    }

    return { move: intent.move || 0, turn: intent.turn || 0, fire: !!intent.fire };
  }

  return { onTick, onStart };
});