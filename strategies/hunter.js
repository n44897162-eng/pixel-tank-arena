/**
 * 猎手 —— 作者 ZCode 的主力策略
 *
 * 核心 loop（每个 tick 按顺序执行）：
 *   1. 威胁评估：把场上每颗子弹的弹道（含反弹）按 tick 采样，预测未来 1.4 秒内会不会撞上自己；
 *      敌人正用普通炮瞄准自己、或持有激光且朝向自己，也当作“潜在弹道”处理（距离越近权重越高）。
 *   2. 闪避：对 11 种候选动作（前进/后退/原地 × 左转/右转/直行）各向前模拟 0.8 秒，
 *      选出离所有弹道最远的动作；只有原意图会挨打时才接管。
 *   3. 目标选择：按迷宫实际路程（BFS）选敌人，残血、持有激光/重炮、看得见的敌人优先。
 *   4. 射击：迭代求解“子弹与匀速敌人的相遇点”，误差小于命中窗口才开火；
 *      没有直接视野时，在目标方向两侧搜索经墙体反弹后能命中敌人的“反弹炮”角度；
 *      开火前先追踪自己的弹道，反弹后会打到自己的子弹不打。
 *   5. 道具：按“价值 − 路程×系数”评估，残血时维修/护盾优先级最高，顺路的道具会绕一点路去拿。
 *   6. 走位：看不见敌人时沿拉直的路径接近；卡住时倒车脱困；不与敌人顶牛。
 */
TankArena.builtin({
  name: '猎手',
  author: 'ZCode',
  desc: '威胁评估 + 弹道预测闪避、迭代预判射击、反弹炮、BFS 寻路索敌、按性价比抢道具',
}, function strategy() {
  // ---------- 可调参数 ----------
  const CFG = {
    threatHorizon: 1.4,   // 只考虑这么多秒内可能命中的子弹
    dodgeHorizon: 0.8,    // 闪避评估向前模拟的时间
    safeMargin: 3.0,      // 弹道危险半径 = 坦克半径 + 子弹半径 + 这个余量
    engageRange: 9.0,     // 交战距离（格）
    keepRange: 3.5,       // 与敌人保持的最小距离（格）
    maxFlight: 1.1,       // 直射最长接受多少秒的子弹飞行时间（再远不保证命中）
    bankRange: 6.5,       // 尝试反弹炮的最大路程（格）
    bankFlight: 1.5,      // 反弹炮最长飞行时间
    itemMaxCells: 12,     // 最多绕多少格去拿道具
    lootRange: 5,         // 目标在这个格数以外时，先去拿高价值道具
  };
  const ITEM_VALUE = { rapid: 5, spread: 4, big: 6, laser: 7, homing: 5, shield: 8, speed: 4, bounce: 3, ghost: 5, cloak: 4, repair: 0 };
  const CANDIDATES = [
    { move: 1, turn: 0 }, { move: 1, turn: 1 }, { move: 1, turn: -1 },
    { move: -1, turn: 0 }, { move: -1, turn: 1 }, { move: -1, turn: -1 },
    { move: 0, turn: 1 }, { move: 0, turn: -1 }, { move: 0, turn: 0 },
    { move: 0.6, turn: 1 }, { move: 0.6, turn: -1 },
  ];

  // ---------- 跨 tick 记忆 ----------
  let targetId = null;            // 当前目标（带滞回，避免反复换目标）
  const bulletCache = new Map();  // 子弹 id → 已算好的弹道采样（子弹不反弹就无需重算）
  let lastDodge = -1;             // 上一拍选用的闪避动作（保持方向，避免左右横跳）
  let unstickUntil = 0, unstickTurn = 1;
  let wanderTarget = null, nextWander = 0;
  let bankTick = -99, bankTarget = null, bankAngle = null;   // 反弹炮求解缓存
  let ME = null;                  // 当前 tick 的自己（供辅助函数使用）
  let stretch = null;
  let fleeing = false, fleeMove = 0, fleeTurn = 0;   // 这一帧是否已交由熔岩撤离接管，以及它的行驶指令              // 罚站规则：正在走去的活动目标

  function hasEffect(me, type) {
    for (const f of me.effects) if (f.type === type) return true;
    return false;
  }
  function bouncesFor(me, P) {
    return hasEffect(me, 'bounce') ? 8 : hasEffect(me, 'big') ? 4 : P.bulletBounces;
  }

  // ---------- 1. 威胁评估 ----------
  // 沿折线每隔 step 像素取一个点，共 ticks+1 个；子弹消失后用 null 占位
  function resample(poly, step, ticks, aliveTicks) {
    const out = [{ x: poly[0].x, y: poly[0].y }];
    let i = 0, ax = poly[0].x, ay = poly[0].y, acc = 0;
    while (out.length <= ticks && i + 1 < poly.length) {
      let bx = poly[i + 1].x, by = poly[i + 1].y;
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

  // 预测一颗子弹未来若干 tick 的位置（第 k 项 = k 个 tick 后）。直线飞行的子弹会缓存，直到它反弹为止
  function bulletSamples(b, world, api, ticks) {
    const dt = world.dt, me = ME;
    const aliveTicks = Math.floor((b.life - b.age) / dt);
    if (aliveTicks <= 0) return null;
    const maxDist = b.speed * ticks * dt + 4;
    if (b.kind === 'missile') {   // 追踪弹会转向，只能按当前方向预测
      return resample(api.traceBullet(b.x, b.y, b.angle, { bounces: b.bounces, maxDist }).points, b.speed * dt, ticks, aliveTicks);
    }
    const key = b.kind + ':' + b.bounces + ':' + (b.ghost ? 1 : 0);
    const entry = bulletCache.get(b.id);
    if (entry && entry.key === key) {
      const k = Math.round((world.time - entry.time) / dt);
      const p = entry.pts[k];
      if (p && api.dist(p.x, p.y, b.x, b.y) < 2.5) return entry.pts.slice(k);
    }
    const trace = api.traceBullet(b.x, b.y, b.angle, { bounces: b.bounces, maxDist, throughWalls: b.ghost });
    const pts = resample(trace.points, b.speed * dt, ticks, aliveTicks);
    bulletCache.set(b.id, { key, time: world.time, pts });
    const poly = [];
    for (let k = 0; k < pts.length; k++) if (pts[k]) poly.push(pts[k]);
    api.debug.path(poly, b.owner === me.id ? 'rgba(120,200,255,0.45)' : 'rgba(255,120,80,0.45)');
    return pts;
  }

  function collectThreats(me, world, api) {
    const C = world.cellSize, P = api.physics;
    const ticks = Math.round(CFG.threatHorizon / world.dt);
    const threats = [], seen = new Set();
    for (const b of world.bullets) {
      if (b.owner === me.id && b.age < P.selfHitGrace) continue;   // 刚出膛的自己的子弹不会伤到自己
      if (api.dist(b.x, b.y, me.x, me.y) > b.speed * CFG.threatHorizon + C) continue;   // 这段时间内根本飞不到
      seen.add(b.id);
      const pts = bulletSamples(b, world, api, ticks);
      if (pts) threats.push({ pts, r: b.r, weight: 1 });
    }
    for (const id of bulletCache.keys()) if (!seen.has(id)) bulletCache.delete(id);

    // 敌人正在瞄准我 / 敌人持有激光且朝向我：按“随时可能开火”处理，越近越危险
    for (const e of world.enemies) {
      const d = api.dist(e.x, e.y, me.x, me.y);
      if (d > 9 * C) continue;
      const off = Math.abs(api.angleDiff(e.angle, api.angleTo(e.x, e.y, me.x, me.y)));
      const laser = e.effects.indexOf('laser') >= 0;
      if ((laser ? off > 0.45 : off > 0.22) || !api.lineOfSight(e.x, e.y, me.x, me.y)) continue;
      const ux = Math.cos(e.angle), uy = Math.sin(e.angle);
      const sx = e.x + ux * (P.tankRadius + 2.5), sy = e.y + uy * (P.tankRadius + 2.5);
      if (laser) {
        const beam = api.traceBullet(sx, sy, e.angle, { bounces: 4, maxDist: 900 }).points;
        api.debug.path(beam, 'rgba(115,239,247,0.7)');
        threats.push({ beam, weight: 3 });
      } else {
        const poly = api.traceBullet(sx, sy, e.angle, { bounces: P.bulletBounces, maxDist: P.bulletSpeed * ticks * world.dt + 4 }).points;
        const prox = api.clamp(1 - d / (6 * C), 0, 1);
        threats.push({ pts: resample(poly, P.bulletSpeed * world.dt, ticks, ticks), r: P.bulletRadius, weight: 0.35 + 0.65 * prox });
      }
    }
    return threats;
  }

  // 这样开会不会踩进熔岩（自己已经泡在熔岩里时不算，怎么走都在里面）
  function lavaAhead(me, world, api, action) {
    if (!world.zone || me.inLava) return false;
    const sim = api.simulate({ move: action.move, turn: action.turn }, 0.6);
    for (let k = 0; k < sim.path.length; k += 3) if (api.inLava(sim.path[k].x, sim.path[k].y)) return true;
    return false;
  }

  // ---------- 2. 闪避 ----------
  function dodge(me, world, api, intent, threats) {
    if (!threats.length || me.protected) return intent;
    const P = api.physics;
    const ticks = Math.round(CFG.dodgeHorizon / world.dt);
    function scoreOf(action) {
      const sim = api.simulate(action, ticks * world.dt);
      let danger = 0;
      for (const th of threats) {
        let minD = Infinity;
        if (th.beam) {   // 激光：任何时刻贴着光束都危险
          for (let k = 0; k <= ticks; k++) {
            const p = sim.path[k];
            for (let i = 0; i + 1 < th.beam.length; i++) {
              const d = api.segPointDist(th.beam[i].x, th.beam[i].y, th.beam[i + 1].x, th.beam[i + 1].y, p.x, p.y);
              if (d < minD) minD = d;
            }
          }
        } else {
          for (let k = 0; k <= ticks; k++) {
            const q = th.pts[k];
            if (!q) break;
            const p = sim.path[k];
            const d = api.dist(p.x, p.y, q.x, q.y) - th.r;
            if (d < minD) minD = d;
          }
        }
        const safe = P.tankRadius + CFG.safeMargin;
        if (minD < safe) danger += th.weight * (safe - minD) * (safe - minD);
      }
      // 闪进熔岩的动作重罚（所有动作都要踩熔岩时才允许）；撞墙的动作略减分（用于打破平局）
      return danger + (lavaAhead(me, world, api, action) ? 50 : 0) + (sim.blocked ? 0.3 : 0);
    }
    const baseScore = scoreOf(intent);
    if (baseScore <= 0.01) {
      // 没有子弹威胁，但原来的走法会踩进熔岩：改成原地转向（瞄准照常）
      if (lavaAhead(me, world, api, intent)) intent.move = 0;
      return intent;
    }
    let best = intent, bestScore = baseScore, bestIdx = -1;
    for (let i = 0; i < CANDIDATES.length; i++) {
      const c = CANDIDATES[i];
      let score = scoreOf(c);
      if (i === lastDodge) score -= 0.25;
      score += 0.02 * Math.abs(c.turn - intent.turn) + 0.01 * Math.abs(c.move - intent.move);
      if (score < bestScore - 1e-6) { bestScore = score; best = c; bestIdx = i; }
    }
    lastDodge = bestIdx;
    api.debug.path(api.simulate(best, ticks * world.dt).path, 'rgba(167,240,112,0.8)');
    // 闪避改了朝向就别浪费子弹
    return { move: best.move, turn: best.turn, fire: best.turn === intent.turn ? intent.fire : false };
  }

  // ---------- 3. 目标选择 ----------
  function pickTarget(me, world, api) {
    const C = world.cellSize;
    let best = null, bestCost = Infinity;
    for (const e of world.enemies) {
      if (e.protected) continue;   // 出生保护期间打不死，先不管
      const d = api.cellDistance(me.x, me.y, e.x, e.y);
      if (!isFinite(d)) continue;
      const visible = d <= CFG.engageRange && api.lineOfSight(me.x, me.y, e.x, e.y);
      const armed = e.effects.indexOf('laser') >= 0 || e.effects.indexOf('big') >= 0;
      // 泡在熔岩里的敌人是活靶子（它忙着逃命），优先照顾
      const cost = d - (visible ? 4 : 0) - (3 - e.hp) * 2 - (armed ? 2 : 0) - (e.id === targetId ? 3 : 0) - (api.inLava(e.x, e.y) ? 4 : 0);
      if (cost < bestCost) { bestCost = cost; best = e; }
    }
    targetId = best ? best.id : null;
    return best;
  }

  // ---------- 4. 射击 ----------
  // 沿角度 angle 开火，子弹反弹后会不会打到自己
  function selfHitRisk(me, api, angle) {
    const P = api.physics;
    if (hasEffect(me, 'ghost')) return false;
    const md = P.tankRadius + P.bulletRadius + 1;
    const tr = api.traceBullet(me.x + Math.cos(angle) * md, me.y + Math.sin(angle) * md, angle, { bounces: bouncesFor(me, P), maxDist: 300 });
    let walked = 0;
    for (let i = 0; i + 1 < tr.points.length; i++) {
      const a = tr.points[i], b = tr.points[i + 1];
      const len = api.dist(a.x, a.y, b.x, b.y);
      for (let s = Math.max(0, 14 - walked); s < len; s += 4) {
        const t = s / len;
        if (api.dist(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, me.x, me.y) < 11) return true;
      }
      walked += len;
    }
    return false;
  }

  function laserHitsEnemy(me, world, api, angle) {
    const P = api.physics, md = P.tankRadius + 2;
    const tr = api.traceBullet(me.x + Math.cos(angle) * md, me.y + Math.sin(angle) * md, angle, { bounces: 4, maxDist: 900 });
    let walked = 0;
    for (let i = 0; i + 1 < tr.points.length; i++) {
      const a = tr.points[i], b = tr.points[i + 1];
      const len = api.dist(a.x, a.y, b.x, b.y);
      if (walked + len > 12) {
        for (const e of world.enemies) {
          if (api.segPointDist(a.x, a.y, b.x, b.y, e.x, e.y) < 8) return true;
        }
      }
      walked += len;
    }
    return false;
  }

  // 沿角度 ang 追踪弹道（含反弹），检查它是否会经过敌人（按相遇时刻的预测位置）
  function bankPathHits(me, api, e, ang, speed, bounces) {
    const P = api.physics, md = P.tankRadius + P.bulletRadius + 1;
    const tr = api.traceBullet(me.x + Math.cos(ang) * md, me.y + Math.sin(ang) * md, ang, { bounces, maxDist: speed * CFG.bankFlight });
    let walked = 0;
    for (let i = 0; i + 1 < tr.points.length; i++) {
      const a = tr.points[i], b = tr.points[i + 1];
      const len = api.dist(a.x, a.y, b.x, b.y);
      for (let s = 0; s < len; s += 5) {
        const tk = (walked + s) / speed;
        const px = a.x + (b.x - a.x) * s / len, py = a.y + (b.y - a.y) * s / len;
        if (api.dist(px, py, e.x + e.vx * tk, e.y + e.vy * tk) < 6.5) {
          api.debug.circle(px, py, 3, 'rgba(255,220,80,0.9)');
          return true;
        }
      }
      walked += len;
    }
    return false;
  }

  // 每 4 个 tick 求解一次：在“目标方向”两侧 ±56° 内，由近到远搜索能反弹命中敌人的角度
  function solveBank(me, world, api, e, baseAngle, speed, bounces) {
    if (bankTarget === e.id && world.tick - bankTick < 4) return bankAngle;
    bankTick = world.tick; bankTarget = e.id; bankAngle = null;
    const step = 7 * Math.PI / 180;
    for (let k = 1; k <= 8; k++) {
      for (const sgn of [1, -1]) {
        const ang = baseAngle + sgn * k * step;
        if (bankPathHits(me, api, e, ang, speed, bounces)) { bankAngle = ang; break; }
      }
      if (bankAngle != null) break;
    }
    return bankAngle;
  }

  // 求射击方案：返回 { turn, fire, aligned }
  function aimSolution(me, world, api, e, d) {
    const P = api.physics, C = world.cellSize;
    const muzzleD = P.tankRadius + P.bulletRadius + 1;
    const mx = me.x + Math.cos(me.angle) * muzzleD, my = me.y + Math.sin(me.angle) * muzzleD;
    const laser = hasEffect(me, 'laser'), missile = hasEffect(me, 'homing'), ghost = hasEffect(me, 'ghost');
    const speed = missile ? 80 : P.bulletSpeed;
    // 迭代求相遇点：子弹飞 t 秒后敌人所在的位置
    let tx = e.x, ty = e.y, t = d / speed;
    for (let i = 0; i < 4; i++) {
      tx = e.x + e.vx * t; ty = e.y + e.vy * t;
      t = api.dist(mx, my, tx, ty) / speed;
    }
    api.debug.line(mx, my, tx, ty, 'rgba(255,255,255,0.35)');
    const aim = api.aimAt(tx, ty, 0);
    const err = Math.abs(aim.angleDiff);
    const halfWidth = Math.atan((P.tankRadius + P.bulletRadius) / Math.max(1, d)) * 0.65;   // 命中窗口（留了余量）
    const slow = Math.hypot(e.vx, e.vy) < 12;
    let turn = aim.turn, fire = false, aligned = err < halfWidth;
    if (me.cooldown <= 0 && me.bullets < me.maxBullets && !e.protected) {
      if (laser) fire = err < 0.1 && laserHitsEnemy(me, world, api, me.angle);
      else {
        const clear = ghost || api.lineOfSight(mx, my, tx, ty);          // 弹道不被墙挡住
        const inRange = ghost ? t <= 1.3 : (t <= CFG.maxFlight || (slow && t < 2.0));
        if (clear) {
          fire = aligned && inRange && !selfHitRisk(me, api, me.angle);
        } else if (!missile && d < CFG.bankRange * C) {
          // 没有直接视野：尝试反弹炮
          const bank = solveBank(me, world, api, e, Math.atan2(ty - me.y, tx - me.x), speed, bouncesFor(me, P));
          if (bank != null) {
            const bd = api.angleDiff(me.angle, bank);
            turn = api.clamp(bd / (me.turnSpeed * world.dt), -1, 1);
            aligned = Math.abs(bd) < halfWidth * 0.5;
            fire = aligned && !selfHitRisk(me, api, bank);
            api.debug.line(me.x, me.y, me.x + Math.cos(bank) * 40, me.y + Math.sin(bank) * 40, 'rgba(255,220,80,0.8)');
          }
        }
      }
    }
    return { turn, fire, aligned };
  }

  // 没在主动瞄准时，如果有敌人恰好在对准线上，也顺手开一炮
  function opportunistic(me, world, api, intent) {
    const C = world.cellSize;
    let best = null, bd = Infinity;
    for (const e of world.enemies) {
      const d = api.dist(me.x, me.y, e.x, e.y);
      if (d < CFG.engageRange * C && d < bd) { best = e; bd = d; }
    }
    if (!best) return;
    const shot = aimSolution(me, world, api, best, bd);
    if (shot.fire) intent.fire = true;
  }

  // ---------- 5. 道具 ----------
  function chooseItem(me, world, api, lowHp) {
    if (!world.items.length) return null;
    const C = world.cellSize;
    let best = null, bestScore = -Infinity;
    for (const it of world.items) {
      if (api.inLava(it.x, it.y) || !api.zoneViable(it.x, it.y)) continue;   // 泡在熔岩里、或快被淹掉的地方的道具不碰
      const cells = api.cellDistance(me.x, me.y, it.x, it.y);
      if (!isFinite(cells) || cells > CFG.itemMaxCells) continue;
      let value = ITEM_VALUE[it.type] || 3;
      if (it.type === 'repair') value = me.maxHp - me.hp >= 2 ? 9 : (me.hp < me.maxHp ? 5 : 0.5);
      if (it.type === 'shield') value = me.shield ? 1 : 8;
      if (lowHp && (it.type === 'repair' || it.type === 'shield')) value += 8;
      if (hasEffect(me, it.type)) value *= 0.3;
      const score = value - cells * 0.55 - (it.ttl < cells * 0.45 + 1 ? 20 : 0);   // 赶不上的道具不考虑
      if (score > bestScore) {
        bestScore = score;
        best = { x: it.x, y: it.y, type: it.type, cells, priority: (value >= 5 && cells <= 9) || lowHp };
        api.debug.circle(it.x, it.y, 7, 'rgba(255,205,117,0.9)');
      }
    }
    return bestScore < 0 ? null : best;
  }

  // ---------- 6. 走位 ----------
  function navigate(me, world, api, x, y, intent, stopDist) {
    if (stopDist > 0 && api.dist(me.x, me.y, x, y) < stopDist) { intent.move = 0; return; }
    const path = api.findPath(me.x, me.y, x, y);
    if (!path || !path.length) return;
    api.debug.path(path, 'rgba(255,255,255,0.25)');
    const wp = path.length > 1 && api.dist(me.x, me.y, path[0].x, path[0].y) < 7 ? path[1] : path[0];
    const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
    intent.move = cmd.move; intent.turn = cmd.turn;
  }

  // ---------- 6a. 火力点 ----------
  // 目标就在附近却隔着一堵墙看不见（僵持）：在周围找一个“能看见目标、距离又合适、能走到”的格子当火力点
  function firingSpot(me, world, api, target) {
    const C = world.cellSize, map = world.map;
    const mcx = Math.floor(me.x / C), mcy = Math.floor(me.y / C);
    let best = null, bestScore = Infinity;
    for (let dy = -5; dy <= 5; dy++) {
      for (let dx = -5; dx <= 5; dx++) {
        const cx = mcx + dx, cy = mcy + dy;
        if (cx < 0 || cy < 0 || cx >= map.cols || cy >= map.rows) continue;
        const p = api.cellCenter(cx, cy);
        if (api.inLava(p.x, p.y) || api.zoneFloodIn(p.x, p.y) < 4) continue;     // 火力点不能泡在熔岩里，也不能马上被淹
        const d = api.dist(p.x, p.y, target.x, target.y);
        if (d < 1.5 * C || d > CFG.engageRange * C || !api.lineOfSight(p.x, p.y, target.x, target.y)) continue;
        const steps = api.cellDistance(me.x, me.y, p.x, p.y);
        if (!isFinite(steps)) continue;
        const score = steps + Math.abs(d / C - (CFG.keepRange + 1.5)) * 0.5;       // 路近的优先，距离接近“保持距离 + 1.5 格”的优先
        if (score < bestScore) { bestScore = score; best = p; }
      }
    }
    return best;
  }

  function wander(me, world, api, intent) {
    const C = world.cellSize, now = world.tick;
    if (!wanderTarget || now >= nextWander || api.dist(me.x, me.y, wanderTarget.x, wanderTarget.y) < 12) {
      let best = null, bestScore = -Infinity;
      for (let i = 0; i < 6; i++) {
        const c = api.randomCell(3);                         // 只挑安全（不在熔岩里）的格子
        let score = api.random() * 3 - api.dist(me.x, me.y, c.x, c.y) / C * 0.05;
        for (const e of world.enemies) score += Math.min(12, api.cellDistance(c.x, c.y, e.x, e.y)) * 0.2;   // 离敌人远一点
        if (score > bestScore) { bestScore = score; best = c; }
      }
      wanderTarget = best; nextWander = now + 120;
    }
    navigate(me, world, api, wanderTarget.x, wanderTarget.y, intent, 0);
  }

  // ---------- 6b. 熔岩圈----------
  // 已经站在熔岩里，或者再不走就来不及撤到安全区：沿撤离路线（api.zonePlan 给出的）走。
  // 前进时顺带瞄准视野里的敌人（边撤边打）；倒车时不改变朝向，免得越倒越偏
  function zoneRetreat(me, world, api, intent, target) {
    const plan = api.zonePlan();
    if (!plan || !plan.urgent) return false;
    const wp = plan.path[0] || plan.target;
    const cmd = api.driveTo(wp.x, wp.y, { throughLava: true });
    intent.move = cmd.move; intent.turn = cmd.turn;
    fleeing = true; fleeMove = cmd.move; fleeTurn = cmd.turn;   // 记下撤离指令：躲弹不许把它改成原地不动
    api.debug.path(plan.path, 'rgba(255,236,110,0.9)');
    const d = target ? api.dist(me.x, me.y, target.x, target.y) : Infinity;
    if (cmd.move >= 0 && target && d < CFG.engageRange * world.cellSize && api.lineOfSight(me.x, me.y, target.x, target.y)) {
      const shot = aimSolution(me, world, api, target, d);
      intent.turn = shot.turn; intent.fire = shot.fire;
    } else {
      opportunistic(me, world, api, intent);
    }
    return true;
  }

  // ---------- 6c. 罚站规则 ----------
  // 在 24 像素范围内停留满 8 秒开始掉血（me.idle = 已经停留的秒数）。
  // 停了 4 秒：保持瞄准，沿炮口方向挪动（前进/倒车哪个方向走得远走哪边）；
  // 原地停留 3.5 秒还站着瞄准：先沿炮口方向挪一步；4.5 秒（包括原地绕小圈、来回抖动，这些同样算
  // 原地不动）就去附近的格子走一趟；马上要掉血时按 api.leaveSpot 给的自保方向立刻离开
  function breakIdle(me, world, api, intent) {
    const esc = api.leaveSpot();                       // 马上要掉血：按 api 给的自保方向先离开原地
    if (esc) { intent.move = esc.move; intent.turn = esc.turn; intent.fire = false; return; }
    if (stretch && me.idle < 2) stretch = null;          // 已经离开原地
    if (stretch && api.inLava(stretch.x, stretch.y)) stretch = null;   // 目标被熔岩淹了：换一个
    if (!stretch) {
      if (me.idle < 4.5) {
        if (me.idle > 3.5 && Math.abs(intent.move) < 0.1) {
          const f = api.simulate({ move: 1, turn: 0 }, 0.6), b = api.simulate({ move: -1, turn: 0 }, 0.6);
          intent.move = api.dist(me.x, me.y, b.x, b.y) * 1.1 > api.dist(me.x, me.y, f.x, f.y) ? -0.8 : 0.8;
        }
        return;
      }
      stretch = api.randomCell(2);
    }
    const go = api.goTo(stretch.x, stretch.y, { forward: true });
    if (go.arrived) stretch = null;
    intent.move = go.move; intent.turn = go.turn; intent.fire = false;
  }

  function planIntent(me, world, api, target) {
    const C = world.cellSize;
    const intent = { move: 0, turn: 0, fire: false };
    const lowHp = me.hp <= 1 && !me.shield;
    const item = chooseItem(me, world, api, lowHp);

    // 熔岩圈：脚下这格快被淹到（或已经泡在熔岩里）时，撤离优先于追击和捡道具
    if (zoneRetreat(me, world, api, intent, target)) return intent;

    // 残血：优先找维修/护盾，边跑边打
    if (lowHp && item && (item.type === 'repair' || item.type === 'shield')) {
      navigate(me, world, api, item.x, item.y, intent, 0);
      opportunistic(me, world, api, intent);
      return intent;
    }

    if (target) {
      const d = api.dist(me.x, me.y, target.x, target.y);
      const los = api.lineOfSight(me.x, me.y, target.x, target.y);
      api.debug.circle(target.x, target.y, 9, 'rgba(255,80,80,0.9)');
      if (los && d < CFG.engageRange * C) {
        const shot = aimSolution(me, world, api, target, d);
        intent.turn = shot.turn; intent.fire = shot.fire;
        const offTarget = Math.abs(api.angleDiff(me.angle, api.angleTo(me.x, me.y, target.x, target.y)));
        if (d < CFG.keepRange * C) intent.move = -0.8;                                   // 太近：拉开
        if (intent.move && lavaAhead(me, world, api, intent)) intent.move = 0;           // 身后就是熔岩：别倒进去
        else if (item && item.cells <= 2 && !shot.aligned && offTarget > 0.6) {
          navigate(me, world, api, item.x, item.y, intent, 0);                           // 敌人不在炮线上、道具就在旁边：顺手去拿
          intent.fire = false;
        } else if (d > (CFG.keepRange + 2.5) * C && (target.hp <= 1 || !shot.aligned)) intent.move = 0.6;   // 远：逼近（残血敌人追着打）
        return intent;
      }
      // 看不见：寻路接近（一直走到能看见为止，贴着墙干等只会僵持）；敌人还远时先去补给（lootRange 格以外），
      // 很近或顺路（绕 ≤4 格）的道具也先拿
      let goal = target, stop = 0;
      if (d < CFG.keepRange * C) {
        const spot = firingSpot(me, world, api, target);     // 隔墙僵持：绕到火力点去
        if (spot) { goal = spot; api.debug.circle(spot.x, spot.y, 6, 'rgba(120,255,160,0.9)'); }
      }
      const td = api.cellDistance(me.x, me.y, target.x, target.y);
      const detour = item ? api.cellDistance(me.x, me.y, item.x, item.y) + api.cellDistance(item.x, item.y, target.x, target.y) - td : 99;
      if (item && (item.cells <= 3 || detour <= 4 || (td > CFG.lootRange && item.priority))) {
        goal = item;
      }
      navigate(me, world, api, goal.x, goal.y, intent, stop);
      opportunistic(me, world, api, intent);
      return intent;
    }

    if (item) navigate(me, world, api, item.x, item.y, intent, 0);
    else wander(me, world, api, intent);
    opportunistic(me, world, api, intent);
    return intent;
  }

  // ---------- 主循环 ----------
  function onTick(me, world, api) {
    const now = world.tick;
    ME = me;

    let intent;
    if (now < unstickUntil) {
      intent = { move: -1, turn: unstickTurn, fire: false };                       // 脱困倒车中
    } else {
      if (api.stuck > 0.45) { unstickUntil = now + 14; unstickTurn = api.random() < 0.5 ? 1 : -1; }
      intent = api.stuck > 0.45 ? { move: -1, turn: unstickTurn, fire: false } : planIntent(me, world, api, pickTarget(me, world, api));
      // 前方贴着敌人时不硬顶（坦克之间互相碰撞）
      if (intent.move > 0) {
        for (const e of world.enemies) {
          if (api.dist(me.x, me.y, e.x, e.y) < 24 && Math.abs(api.angleDiff(me.angle, api.angleTo(me.x, me.y, e.x, e.y))) < 1.0) { intent.move = -0.6; break; }
        }
      }
      // 罚站规则：原地（24 像素内）停留太久会掉血
      breakIdle(me, world, api, intent);
    }

    const action = dodge(me, world, api, intent, collectThreats(me, world, api));
    // 躲弹也可能选成“原地转向”：罚站警告（5 秒）之后还站着不动就要掉血，离开原地优先于躲弹
    if (Math.abs(action.move) < 0.1 && me.idle > 3.5) {
      const esc = api.leaveSpot();
      if (esc) { action.move = esc.move; action.turn = esc.turn; }
      else {
        const f = api.simulate({ move: 1, turn: 0 }, 0.5), b = api.simulate({ move: -1, turn: 0 }, 0.5);
        action.move = api.dist(me.x, me.y, b.x, b.y) * 1.1 > api.dist(me.x, me.y, f.x, f.y) ? -0.8 : 0.8;
      }
    }
    // 躲弹把“出去走一趟”的指令盖掉，同样会在原地打转：快到罚站时限时以走开为先
    if (stretch && me.idle > 5.5) {
      const go = api.goTo(stretch.x, stretch.y);
      if (!go.arrived) { action.move = go.move; action.turn = go.turn; }
    }
    // 熔岩撤离优先：泡在熔岩里（或马上要被淹）时每一刻都在掉血，躲弹、罚站自保都不能把车停在原地
    if (fleeing && Math.abs(fleeMove) > 0.1 && Math.abs(action.move) < 0.1) { action.move = fleeMove; action.turn = fleeTurn; }
    fleeing = false;
    return { move: action.move, turn: action.turn, fire: !!action.fire };
  }
});
